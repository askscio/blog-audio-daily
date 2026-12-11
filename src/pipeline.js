// The daily pipeline:
//   Webflow live posts -> narration + hash -> new/changed? -> ElevenLabs -> MP3
//   -> create-only upload to gs://glean-assets/marketing/Blog Audios/ -> manifest
//   -> (optional) Webflow audio link.
//
// Spend guards: MAX_POSTS_PER_RUN, MAX_CHARS_PER_RUN, MAX_POSTS_PER_DAY,
// MAX_CHARS_PER_DAY (across all runs of the day), MAX_POST_CHARS. Posts over the
// limits are deferred to the next run (or the next day), newest first.

import fs from "node:fs";
import path from "node:path";
import { listLivePosts, patchLiveAudioUrl, confirmLiveAudioUrl } from "./webflow.js";
import { analyzePost, classify, sameText } from "./detect.js";
import { synthesize, ttsChunk } from "./tts.js";
import { loadDictionary } from "./pronounce.js";
import { ensureElevenDictionary, dictionaryStatus } from "./eleven-dictionary.js";
import { objectExists, uploadObject } from "./gcs.js";
import { SignInNeededError } from "./token.js";
import {
  loadManifest,
  newManifest,
  saveManifest,
  recordItem,
  acquireLock,
  loadDailySpend,
  saveDailySpend,
  loadReviews,
  localDay,
  loadSignInNotice,
  saveSignInNotice,
  loadWaitingUploads,
  saveWaitingUploads,
} from "./manifest.js";
import { encodeObjectPath } from "./utils.js";

export function publicUrlFor(cfg, object) {
  return `${cfg.gcs.publicBaseUrl}/${encodeObjectPath(object)}`;
}

export const matchesAny = (post, only) => only.some((o) => o === post.id || o === post.slug);

export const dictionaryFor = (cfg) => loadDictionary(cfg.pronunciationsFile, { modelId: cfg.eleven.modelId });

/**
 * Sync the ElevenLabs dictionary at most once, and only when audio is about to be
 * generated. If it fails, nothing is voiced (wrong pronunciations are not shipped).
 */
function lazyElevenDictionary(cfg, dictionary) {
  const box = { promise: null, result: null, error: null };
  box.get = () =>
    (box.promise ??= ensureElevenDictionary(cfg, dictionary).then(
      (r) => (box.result = r),
      (err) => {
        box.error = err;
        throw new Error(`ElevenLabs pronunciation dictionary sync failed, so this post was not voiced: ${err.message}`);
      }
    ));
  return box;
}

/**
 * Record current posts as "already narrated". No ElevenLabs, no bucket.
 *   withAudioOnly  record only posts that already have an audio link in Webflow;
 *                  the rest stay "new" and the daily run works through them
 *                  (within the run limits, newest first).
 * Posts converted by hand before the baseline keep their entries; with --replace,
 * posts this job uploaded for the current text keep theirs too.
 *   keepRecentWithoutAudioMs  also leave posts without audio whose publication date is within
 *                  this window (automatic baseline: posts caught mid-handover still get audio).
 *   save           false: build it without writing state (plan / dry run).
 */
export async function baseline(cfg, { replace = false, withAudioOnly = false, keepRecentWithoutAudioMs = 0, save = true, now = Date.now() } = {}) {
  const existing = loadManifest(cfg.dirs.state);
  if (existing?.baselineAt && !replace) {
    throw new Error(
      "A baseline already exists (state/manifest.json). Use --replace to rebuild it; " +
        "posts changed since the last run would then be skipped."
    );
  }
  const dictionary = dictionaryFor(cfg);
  const posts = await listLivePosts(cfg);
  const manifest = newManifest();
  const kept = existing && !existing.baselineAt ? existing.items : {};
  const previous = replace && existing?.baselineAt ? existing.items : {};
  const skipped = [];
  let keptConverted = 0;
  let leftForDaily = 0;
  for (const post of posts) {
    const a = analyzePost(post, dictionary);
    if (a.error) {
      skipped.push({ id: a.id, slug: a.slug, reason: a.error });
    } else if (kept[a.id] || (IN_BUCKET.has(previous[a.id]?.status) && previous[a.id].hash === a.hash)) {
      const prev = kept[a.id] || previous[a.id];
      manifest.items[a.id] = prev.hash === a.hash && !prev.textHash ? { ...prev, textHash: a.textHash } : prev;
      keptConverted += 1;
    } else if (!a.audioUrl && (withAudioOnly || (keepRecentWithoutAudioMs && Date.parse(a.publishedOn || "") >= now - keepRecentWithoutAudioMs))) {
      leftForDaily += 1;
    } else {
      recordItem(manifest, a, "baseline");
    }
  }
  if (save) saveManifest(cfg.dirs.state, manifest);
  return { livePosts: posts.length, recorded: Object.keys(manifest.items).length, keptConverted, leftForDaily, skipped, manifest };
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Automatic baseline (no state/): posts without audio that still qualify for audio
// (publication date within AUTO_CONVERT_MAX_AGE_DAYS) stay due.
export const autoBaselineWindowMs = (cfg) => cfg.autoConvertMaxAgeDays * DAY_MS;

const IN_BUCKET = new Set(["uploaded", "found-in-bucket"]);
// processPost results after which the MP3 is in the bucket.
const GOT_AUDIO_STATUSES = new Set(["uploaded", "already-in-bucket"]);

/**
 * Published again after the job last recorded it, with the same text, and still no
 * audio (no Webflow link, not uploaded by this job). AUDIO_FOR_REPUBLISHED=true
 * gives these posts audio. Writing the link updates lastPublished, but the post
 * then has a link, so this never loops.
 */
export function republishedWithoutAudio(a, manifest, cfg = {}) {
  if (a.audioUrl) return false;
  const m = manifest?.items?.[a.id];
  if (!m || !sameText(m, a, cfg) || IN_BUCKET.has(m.status)) return false;
  const published = Date.parse(a.lastPublished || "");
  const recorded = Date.parse(m.at || "");
  return Number.isFinite(published) && Number.isFinite(recorded) && published > recorded;
}

/** Why a post is due for audio: "new" | "changed" | "republished" | "forced", or null. */
export function dueKind(cfg, a, manifest, { only = null, force = false } = {}) {
  if (force) return "forced";
  const kind = classify(a, manifest, cfg);
  if (kind !== "unchanged") return kind;
  if (cfg.audioForRepublished && !only?.length && republishedWithoutAudio(a, manifest, cfg)) return "republished";
  return null;
}

/**
 * Should a due post get audio automatically? Decided before any word check or spend, so a
 * bulk (re)publish of old posts costs nothing:
 *   forced       always (converted by hand)
 *   changed      if the post already has audio (any age), else like new
 *   new / republished  if its publication date is within AUTO_CONVERT_MAX_AGE_DAYS
 * Returns null when it qualifies, else the reason it does not.
 */
export function notEligibleReason(cfg, a, kind, manifest, now = Date.now()) {
  if (kind === "forced") return null;
  if (kind === "changed" && (a.audioUrl || IN_BUCKET.has(manifest?.items?.[a.id]?.status))) return null;
  const published = Date.parse(a.publishedOn || "");
  if (Number.isFinite(published) && published >= now - cfg.autoConvertMaxAgeDays * DAY_MS) return null;
  return a.publishedOn
    ? `published ${String(a.publishedOn).slice(0, 10)}, more than ${cfg.autoConvertMaxAgeDays} days ago`
    : "no publication date";
}

/**
 * Audio status of a post (local information only; the bucket is not read):
 *   linked        Webflow audio link points at the Blog Audios folder
 *   other-link    Webflow has an audio link elsewhere (check it plays)
 *   uploaded      this job uploaded the MP3 for the current text; no Webflow link yet
 *   local         an MP3 for the current text is in out/ (convert --local), not uploaded
 *   none          no audio
 */
export function audioStatus(cfg, a, manifest) {
  if (a.audioUrl) {
    // The archive links the folder both through the CDN and directly on storage.googleapis.com.
    const folder = encodeObjectPath(cfg.gcs.prefix);
    const ours = [`${cfg.gcs.publicBaseUrl}/${folder}`, `https://storage.googleapis.com/${cfg.gcs.bucket}/${folder}`];
    return ours.some((p) => a.audioUrl.startsWith(p)) ? "linked" : "other-link";
  }
  const m = manifest?.items?.[a.id];
  if (m && sameText(m, a, cfg) && IN_BUCKET.has(m.status)) return "uploaded";
  if (fs.existsSync(path.join(cfg.dirs.out, path.basename(a.object)))) return "local";
  return "none";
}

/** Every live post with audio status, size and state. Webflow read only. */
export async function inventory(cfg, { search = [] } = {}) {
  const dictionary = dictionaryFor(cfg);
  const manifest = loadManifest(cfg.dirs.state);
  const terms = search.map((s) => s.toLowerCase());
  const rows = [];
  for (const post of await listLivePosts(cfg)) {
    const a = analyzePost(post, dictionary);
    if (terms.length && !terms.some((t) => `${a.slug} ${a.title}`.toLowerCase().includes(t))) continue;
    if (a.error) {
      rows.push({ slug: a.slug, title: a.title, published: a.publishedOn || a.lastPublished, audio: post.audioUrl ? "other-link" : "none", state: "skipped", reason: a.error, chars: 0 });
      continue;
    }
    rows.push({
      slug: a.slug,
      title: a.title,
      // The post's own date; lastPublished changes on every write (e.g. relinking).
      published: a.publishedOn || a.lastPublished,
      chars: a.chars,
      audio: audioStatus(cfg, a, manifest),
      state: manifest?.baselineAt || manifest?.items?.[a.id] ? classify(a, manifest, cfg) : "no-baseline",
    });
  }
  rows.sort((x, y) => String(y.published || "").localeCompare(String(x.published || "")));
  const count = (s) => rows.filter((r) => r.audio === s).length;
  const missing = rows.filter((r) => (r.audio === "none" || r.audio === "local") && r.state !== "skipped");
  return {
    rows,
    totals: {
      posts: rows.length,
      linked: count("linked"),
      otherLink: count("other-link"),
      uploaded: count("uploaded"),
      local: count("local"),
      none: count("none"),
      missingChars: missing.reduce((n, r) => n + r.chars, 0),
    },
  };
}

/**
 * Daily run.
 *   dryRun       plan only: no ElevenLabs, no upload, no state changes.
 *   checkBucket  look up each candidate's MP3 in the bucket first (read-only).
 *   only         restrict to these post IDs or slugs (converted in this order).
 *                Every one must match a live post, or nothing runs.
 *   force        treat matching posts as changed (convert).
 *   localOnly    save MP3s in out/ only: no bucket, no upload, no state change,
 *                no Webflow write. A later convert/run uploads them without paying again.
 *   skipReview   convert even if the post's words were not reviewed (convert --no-review).
 */
export async function runDaily(cfg, opts = {}) {
  const { dryRun = false, only = null, force = false, allowNoBaseline = false, localOnly = false, skipReview = false, now = Date.now() } = opts;
  // Hand-picked conversions only (convert --no-limit, used by Slack): no per-run post/character limit.
  const noRunLimit = Boolean(opts.noRunLimit && only?.length);
  const checkBucket = localOnly ? false : (opts.checkBucket ?? !dryRun);
  const startedAt = new Date().toISOString();

  let manifest = loadManifest(cfg.dirs.state);
  const needsBaseline = !manifest?.baselineAt && !allowNoBaseline;
  if (needsBaseline && !cfg.autoBaseline) {
    throw new Error("No baseline yet. Run `npm run baseline` first, so the first run does not convert every existing post.");
  }
  manifest ??= newManifest(startedAt, { baseline: false });
  // A broken dictionary stops the run before anything is spent.
  const dictionary = dictionaryFor(cfg);
  const eleven = lazyElevenDictionary(cfg, dictionary);

  const release = dryRun ? () => {} : acquireLock(cfg.dirs.state);
  try {
    // START: automatic baseline
    // No state/ (new owner, new Mac, lost folder): record every live post as done first, so
    // nothing existing is voiced. Kept: posts converted by hand, and posts without audio
    // published in the last 2 days. A dry run only shows what would happen.
    let autoBaseline = null;
    if (needsBaseline) {
      autoBaseline = await baseline(cfg, { keepRecentWithoutAudioMs: autoBaselineWindowMs(cfg), save: !dryRun, now });
      manifest = autoBaseline.manifest;
    }
    // END: automatic baseline
    const allPosts = await listLivePosts(cfg);
    let posts = allPosts;
    if (only?.length) {
      const unknown = only.filter((o) => !posts.some((p) => matchesAny(p, [o])));
      if (unknown.length) throw new Error(`No live post matches: ${unknown.join(", ")} (nothing was converted)`);
      const order = (p) => only.findIndex((o) => matchesAny(p, [o]));
      posts = posts.filter((p) => matchesAny(p, only)).sort((x, y) => order(x) - order(y));
    }

    const totals = { livePosts: posts.length, unchanged: 0, changed: 0, new: 0, republished: 0, forced: 0, upload: 0, notEligible: 0 };
    const results = [];
    const candidates = [];
    const notEligible = [];
    let backfilled = 0;
    const analyzed = new Map();
    // Voiced while signed out, MP3 still in out/ for this text: upload it, whatever its age or the
    // day's limits (no credits).
    const waitingUploads = loadWaitingUploads(cfg.dirs.state);
    const readyToUpload = (a) =>
      waitingUploads[a.id]?.textHash === a.textHash && fs.existsSync(path.join(cfg.dirs.out, path.basename(a.object)));
    for (const post of posts) {
      const a = analyzePost(post, dictionary);
      analyzed.set(post, a);
      if (a.error) {
        results.push({ id: a.id, slug: a.slug, status: "skipped", reason: a.error });
        continue;
      }
      let kind = dueKind(cfg, a, manifest, { only, force }) ?? "unchanged";
      // Voiced while signed out but recorded as done (e.g. an old post converted by hand): upload it.
      if (kind === "unchanged" && readyToUpload(a)) kind = "upload";
      // Old posts (re)published: no word check, no audio. Recorded, so each counts once per (re)publish.
      const reason = kind !== "unchanged" && !readyToUpload(a) && notEligibleReason(cfg, a, kind, manifest, now);
      if (reason) {
        totals.notEligible += 1;
        notEligible.push({ a, kind, reason });
        continue;
      }
      totals[kind] += 1;
      if (kind !== "unchanged") candidates.push({ a, kind });
      // START: backfill textHash on entries recorded before it existed (same spoken text)
      const m = manifest.items[a.id];
      if (kind === "unchanged" && m && !m.textHash && m.hash === a.hash) {
        m.textHash = a.textHash;
        backfilled += 1;
      }
      // END: backfill textHash
    }
    if (!dryRun && !localOnly) for (const { a } of notEligible) recordItem(manifest, a, "not-eligible");
    if ((backfilled || notEligible.length) && !dryRun && !localOnly) saveManifest(cfg.dirs.state, manifest);
    // Hand-picked posts keep the given order; the daily run takes the newest first.
    if (!only?.length) candidates.sort((x, y) => String(y.a.lastPublished || "").localeCompare(String(x.a.lastPublished || "")));

    const spend = { posts: 0, chars: 0 };
    // Hand-picked conversions count toward the day but are limited only per run.
    const day = loadDailySpend(cfg.dirs.state);
    const enforceDaily = !only?.length;
    const reviews = loadReviews(cfg.dirs.state);
    for (const { a, kind } of candidates) {
      const row = { id: a.id, slug: a.slug, title: a.title, kind, chars: a.chars, hash: a.hash, object: a.object };
      if (Object.keys(a.pronunciations).length) row.pronunciations = a.pronunciations;
      if (a.chars > cfg.limits.maxPostChars) {
        results.push({ ...row, status: "skipped", reason: `longer than MAX_POST_CHARS (${cfg.limits.maxPostChars})` });
        continue;
      }
      // MP3 already made while signed out: no review, no limits (no credits).
      const free = readyToUpload(a);
      // Pronunciation first: held (no spend) until `review --done` for this text.
      if (cfg.reviewBeforeConvert && !skipReview && !free && reviews[a.id]?.textHash !== a.textHash) {
        results.push({ ...row, status: "needs-review", reason: "waiting for pronunciation review (node src/cli.js review)" });
        continue;
      }
      if (
        enforceDaily &&
        !free &&
        (day.posts + spend.posts >= cfg.limits.maxPostsPerDay || day.chars + spend.chars + a.chars > cfg.limits.maxCharsPerDay)
      ) {
        results.push({ ...row, status: "deferred", reason: "daily limit reached (MAX_POSTS_PER_DAY / MAX_CHARS_PER_DAY); picked up tomorrow" });
        continue;
      }
      if (!noRunLimit && !free && (spend.posts >= cfg.limits.maxPostsPerRun || spend.chars + a.chars > cfg.limits.maxCharsPerRun)) {
        results.push({ ...row, status: "deferred", reason: "run limit reached; picked up by the next run" });
        continue;
      }
      const before = { posts: spend.posts, chars: spend.chars };
      try {
        const result = await processPost(cfg, a, { dryRun, checkBucket, manifest, spend, eleven, localOnly });
        results.push({ ...row, ...result });
        // START: remember uploads waiting for sign-in; forget them once uploaded
        if (!dryRun && !localOnly) {
          if (result.status === "waiting-for-sign-in" && waitingUploads[a.id]?.textHash !== a.textHash) {
            waitingUploads[a.id] = { slug: a.slug, textHash: a.textHash, at: new Date(now).toISOString() };
            saveWaitingUploads(cfg.dirs.state, waitingUploads);
          } else if (GOT_AUDIO_STATUSES.has(result.status) && waitingUploads[a.id]) {
            delete waitingUploads[a.id];
            saveWaitingUploads(cfg.dirs.state, waitingUploads);
          }
        }
        // END: remember uploads waiting for sign-in
      } catch (err) {
        results.push({ ...row, status: "failed", error: err.message });
      } finally {
        if (!dryRun && (spend.posts !== before.posts || spend.chars !== before.chars)) {
          day.posts += spend.posts - before.posts;
          day.chars += spend.chars - before.chars;
          saveDailySpend(cfg.dirs.state, day);
        }
      }
    }

    const elevenDictionary = eleven.result
      ? { status: eleven.result.action, rules: eleven.result.rules, id: eleven.result.id, versionId: eleven.result.versionId }
      : eleven.error
        ? { status: "sync-failed", error: eleven.error.message }
        : dictionaryStatus(cfg, dictionary);
    const report = summarize({ startedAt, dryRun, checkBucket, localOnly, totals, results, spend, elevenDictionary });
    report.today = { posts: day.posts, chars: day.chars, maxPosts: cfg.limits.maxPostsPerDay, maxChars: cfg.limits.maxCharsPerDay };
    report.maxAgeDays = cfg.autoConvertMaxAgeDays;
    // START: one "please sign in" reminder per local day (later runs that day print a short line)
    const waiting = results.filter((r) => r.status === "waiting-for-sign-in");
    if (waiting.length) {
      const notice = loadSignInNotice(cfg.dirs.state);
      const today = localDay(new Date(now));
      const firstToday = notice?.date !== today;
      const account = waiting.find((r) => r.account)?.account || notice?.account || null;
      if (firstToday) saveSignInNotice(cfg.dirs.state, { date: today, at: new Date(now).toISOString(), account });
      report.signIn = { account, waiting: waiting.length, firstToday, remindedAt: firstToday ? null : notice.at };
    }
    // END: sign-in reminder
    if (notEligible.length) {
      report.notEligible = notEligible.map(({ a, kind, reason }) => ({ id: a.id, slug: a.slug, title: a.title, kind, chars: a.chars, reason }));
    }
    if (autoBaseline) {
      const { livePosts, recorded, keptConverted, leftForDaily } = autoBaseline;
      report.autoBaseline = { livePosts, recorded, keptConverted, leftForDaily, skipped: autoBaseline.skipped.length, windowDays: cfg.autoConvertMaxAgeDays };
    }
    // START: live posts still without audio after this run (Slack message), newest first
    const gotNow = new Set(results.filter((r) => r.status === "uploaded" || r.status === "already-in-bucket").map((r) => r.slug));
    report.withoutAudio = allPosts
      .map((p) => analyzed.get(p) ?? analyzePost(p, dictionary))
      .filter((a) => !a.error && !gotNow.has(a.slug))
      .map((a) => ({ slug: a.slug, title: a.title, published: a.publishedOn || a.lastPublished, chars: a.chars, audio: audioStatus(cfg, a, manifest) }))
      .filter((r) => r.audio === "none" || r.audio === "local")
      .sort((x, y) => String(y.published || "").localeCompare(String(x.published || "")));
    // END: live posts still without audio
    // Frequent runs: no report file when there was nothing to do (the summary still prints).
    if (dryRun || results.length || autoBaseline || notEligible.length) writeReport(cfg.dirs.runs, report);
    return report;
  } finally {
    release();
  }
}

async function processPost(cfg, a, { dryRun, checkBucket, manifest, spend, eleven, localOnly }) {
  const url = publicUrlFor(cfg, a.object);
  const localFile = path.join(cfg.dirs.out, path.basename(a.object));
  // Google sign-in expired (18-hour policy): voice the post anyway and keep the MP3 in out/;
  // a later run uploads it with no new credits once the user has signed in.
  let signIn = null;

  if (checkBucket) {
    let exists = false;
    try {
      exists = await objectExists(cfg, a.object);
    } catch (err) {
      if (!(err instanceof SignInNeededError) || dryRun) throw err;
      signIn = err;
    }
    if (exists) {
      if (dryRun) return { status: "already-in-bucket", url };
      recordItem(manifest, a, "found-in-bucket");
      saveManifest(cfg.dirs.state, manifest);
      return { status: "already-in-bucket", url, ...(await maybeWriteback(cfg, a, url)) };
    }
  }

  if (dryRun) {
    if (fs.existsSync(localFile)) return { status: "would-reuse-local", file: localFile, url };
    spend.posts += 1;
    spend.chars += a.chars;
    return { status: "would-convert", estimatedCredits: a.chars, url };
  }

  if (localOnly) {
    if (fs.existsSync(localFile)) return { status: "local-exists", file: localFile };
    const sync = await eleven.get();
    spend.posts += 1;
    const synth = await synthesize(cfg, a.blocks, { onSpend: (chars) => (spend.chars += chars), dictionaryLocator: sync?.locator });
    fs.mkdirSync(cfg.dirs.out, { recursive: true });
    fs.writeFileSync(`${localFile}.tmp`, synth.mp3);
    fs.renameSync(`${localFile}.tmp`, localFile);
    return {
      status: "saved-locally",
      file: localFile,
      creditsUsed: synth.creditsUsed,
      chunks: synth.chunks,
      durationSeconds: synth.durationSeconds,
      warnings: a.warnings?.length ? a.warnings : undefined,
    };
  }

  // Reuse a local MP3 (convert --local, or an earlier run whose upload failed): its credits are already spent.
  let bytes;
  let synth = null;
  if (fs.existsSync(localFile)) {
    bytes = fs.readFileSync(localFile);
  } else {
    const sync = await eleven.get();
    spend.posts += 1;
    synth = await synthesize(cfg, a.blocks, { onSpend: (chars) => (spend.chars += chars), dictionaryLocator: sync?.locator });
    bytes = synth.mp3;
    fs.mkdirSync(cfg.dirs.out, { recursive: true });
    fs.writeFileSync(`${localFile}.tmp`, bytes);
    fs.renameSync(`${localFile}.tmp`, localFile);
  }

  let upload = null;
  if (!signIn) {
    try {
      upload = await uploadObject(cfg, a.object, bytes);
    } catch (err) {
      if (!(err instanceof SignInNeededError)) throw err;
      signIn = err;
    }
  }
  if (signIn) {
    // Not recorded in the manifest: the post stays due, and the next run uploads this MP3.
    return {
      status: "waiting-for-sign-in",
      reason: "voiced; the MP3 waits in out/ and uploads after Google sign-in",
      file: localFile,
      account: signIn.account,
      reusedLocalMp3: !synth,
      creditsUsed: synth?.creditsUsed ?? 0,
      chunks: synth?.chunks,
      durationSeconds: synth?.durationSeconds,
      warnings: a.warnings?.length ? a.warnings : undefined,
    };
  }
  recordItem(manifest, a, upload.created ? "uploaded" : "found-in-bucket");
  saveManifest(cfg.dirs.state, manifest);

  return {
    status: upload.created ? "uploaded" : "already-in-bucket",
    url,
    reusedLocalMp3: !synth,
    creditsUsed: synth?.creditsUsed ?? 0,
    chunks: synth?.chunks,
    mp3Bytes: bytes.length,
    durationSeconds: synth?.durationSeconds,
    warnings: a.warnings?.length ? a.warnings : undefined,
    ...(await maybeWriteback(cfg, a, url)),
  };
}

export const MAX_PREVIEW_CHARS = 500;

/**
 * Hear a phrase with the dictionary applied. Writes out/previews/preview-<time>.mp3.
 * Costs ElevenLabs credits (one per character). Never uploads.
 */
export async function previewSpeech(cfg, text) {
  const written = String(text || "").replace(/\s+/g, " ").trim();
  if (!written) throw new Error("Nothing to say.");
  if (written.length > MAX_PREVIEW_CHARS) throw new Error(`Preview text is limited to ${MAX_PREVIEW_CHARS} characters.`);
  const dictionary = dictionaryFor(cfg);
  const { text: spoken, hits } = dictionary.apply(written);
  const phonemes = dictionary.phonemeHits(spoken);
  Object.assign(hits, phonemes);
  // Sync (and attach) the ElevenLabs dictionary only when a phoneme rule is in the phrase.
  const sync = Object.keys(phonemes).length ? await ensureElevenDictionary(cfg, dictionary) : null;
  const { audio, characterCost } = await ttsChunk(cfg, spoken, { dictionaryLocator: sync?.locator });
  const dir = path.join(cfg.dirs.out, "previews");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `preview-${new Date().toISOString().replace(/[:.]/g, "-")}.mp3`);
  fs.writeFileSync(file, audio);
  return { file, written, spoken, hits, dictionary, creditsUsed: characterCost || spoken.length };
}

async function maybeWriteback(cfg, a, url) {
  if (!cfg.webflow.writeback || a.audioUrl === url) return { webflowUpdated: false };
  try {
    await patchLiveAudioUrl(cfg, a.id, url);
    const live = await confirmLiveAudioUrl(cfg, a.id, url);
    if (live.status === "not-live") return { webflowUpdated: false, webflowError: live.reason };
    return live.status === "published" ? { webflowUpdated: true, webflowPublished: true } : { webflowUpdated: true };
  } catch (err) {
    return { webflowUpdated: false, webflowError: err.message };
  }
}

function summarize({ startedAt, dryRun, checkBucket, localOnly, totals, results, spend, elevenDictionary }) {
  const count = (status) => results.filter((r) => r.status === status).length;
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    dryRun,
    localOnly,
    checkBucket,
    totals: {
      ...totals,
      uploaded: count("uploaded"),
      waitingForSignIn: count("waiting-for-sign-in"),
      savedLocally: count("saved-locally") + count("local-exists"),
      alreadyInBucket: count("already-in-bucket"),
      wouldConvert: count("would-convert"),
      wouldReuseLocal: count("would-reuse-local"),
      needsReview: count("needs-review"),
      deferred: count("deferred"),
      skipped: count("skipped"),
      failed: count("failed"),
      creditsUsed: results.reduce((n, r) => n + (r.creditsUsed || 0), 0),
      charsBudgetUsed: spend.chars,
    },
    elevenDictionary,
    results,
  };
}

function writeReport(dir, report) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = report.startedAt.replace(/[:.]/g, "-");
  const file = path.join(dir, `${stamp}${report.dryRun ? "-dry" : ""}.json`);
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  report.reportFile = file;
}

export function formatHits(hits) {
  return Object.entries(hits).map(([term, n]) => `${term}${n > 1 ? ` x${n}` : ""}`).join(", ");
}

// Long backlogs: print at most this many lines per status; the JSON report has them all.
const MAX_LINES_PER_STATUS = 20;

export function formatSummary(report) {
  const t = report.totals;
  const mode = report.dryRun ? "PLAN (dry run)" : report.localOnly ? "LOCAL (MP3s in out/, nothing uploaded)" : "RUN";
  const held = t.needsReview ? ` | held for pronunciation review ${t.needsReview}` : "";
  const s = report.signIn;
  const signInCommand = `gcloud auth login ${s?.account || "<you>@glean.com"}`;
  const lines = [
    `${mode} ${report.startedAt}`,
    ...(s
      ? [
          s.firstToday
            ? `  SIGN-IN NEEDED: the Google sign-in for uploads has expired (Glean ends gcloud sign-ins after 18 hours). ` +
              `${s.waiting} post(s) are voiced and wait to upload. Run in Terminal: ${signInCommand}, then "Run now" (or wait for the next run).`
            : `  still waiting for Google sign-in: ${s.waiting} post(s) voiced, not uploaded yet ` +
              `(reminder already shown today${s.remindedAt ? ` at ${new Date(s.remindedAt).toTimeString().slice(0, 5)}` : ""}; ${signInCommand})`,
        ]
      : []),
    ...(report.autoBaseline
      ? [
          `  BASELINE: no state found, so ${report.dryRun ? "the next run records" : "recorded"} ${report.autoBaseline.recorded} of ${report.autoBaseline.livePosts} live posts as done (no audio made for them)` +
            (report.autoBaseline.leftForDaily
              ? `; ${report.autoBaseline.leftForDaily} without audio published in the last ${report.autoBaseline.windowDays ?? "few"} days stay due`
              : ""),
        ]
      : []),
    `  live posts ${t.livePosts} | unchanged ${t.unchanged} | changed ${t.changed} | new ${t.new}${t.republished ? ` | republished without audio ${t.republished}` : ""}${t.forced ? ` | forced ${t.forced}` : ""}${t.upload ? ` | upload after sign-in ${t.upload}` : ""}`,
    ...(t.notEligible
      ? [
          `  old posts not converted ${t.notEligible} (new, republished or edited, but published more than ${report.maxAgeDays ?? "?"} days ago and no audio; ` +
            `${report.dryRun ? "they would be recorded as done" : "recorded as done"}; convert by hand if wanted)`,
        ]
      : []),
    report.dryRun
      ? `  would convert ${t.wouldConvert} (~${t.charsBudgetUsed.toLocaleString()} characters)${t.wouldReuseLocal ? ` | would upload local MP3 ${t.wouldReuseLocal}` : ""} | already in bucket ${t.alreadyInBucket}${held} | deferred ${t.deferred} | skipped ${t.skipped}`
      : report.localOnly
        ? `  saved locally ${t.savedLocally}${held} | deferred ${t.deferred} | skipped ${t.skipped} | failed ${t.failed} | credits ${t.creditsUsed.toLocaleString()}`
        : `  uploaded ${t.uploaded}${t.waitingForSignIn ? ` | waiting for sign-in ${t.waitingForSignIn}` : ""} | already in bucket ${t.alreadyInBucket}${held} | deferred ${t.deferred} | skipped ${t.skipped} | failed ${t.failed} | credits ${t.creditsUsed.toLocaleString()}`,
  ];
  const d = report.elevenDictionary;
  if (d && d.status !== "unused") {
    const label = { "needs-sync": "will sync before the first conversion", "sync-failed": `sync failed: ${d.error}` }[d.status] || d.status;
    lines.push(`  ElevenLabs dictionary: ${d.rules ?? "?"} phoneme rules, ${label}${d.versionId ? ` (version ${d.versionId})` : ""}`);
  }
  const shown = {};
  const hidden = {};
  for (const r of report.results) {
    shown[r.status] = (shown[r.status] || 0) + 1;
    if (shown[r.status] > MAX_LINES_PER_STATUS) {
      hidden[r.status] = (hidden[r.status] || 0) + 1;
      continue;
    }
    const detail = r.error || r.reason || r.file || r.url || "";
    lines.push(`  - [${r.status}] ${r.slug}${r.chars ? ` (${r.chars.toLocaleString()} chars)` : ""}${detail ? `: ${detail}` : ""}`);
    if (r.pronunciations) lines.push(`      dictionary: ${formatHits(r.pronunciations)}`);
    if (r.webflowError) lines.push(`      WEBFLOW LINK NOT LIVE: ${r.webflowError}`);
    if (r.webflowPublished) lines.push("      Webflow: the live write did not apply; published the post (only the Audio Link differed)");
  }
  const notLinked = report.results.filter((r) => r.webflowError).length;
  if (notLinked) lines.push(`  WEBFLOW: ${notLinked} post(s) uploaded but the Audio Link is not live (see above)`);
  for (const [status, n] of Object.entries(hidden)) lines.push(`  ... ${n} more [${status}] (see the report file)`);
  // The tally is billed credits (ElevenLabs character-cost); the next post is estimated by its characters.
  if (report.today) lines.push(`  today: ${report.today.posts}/${report.today.maxPosts} posts, ${report.today.chars.toLocaleString()}/${report.today.maxChars.toLocaleString()} credits`);
  lines.push(report.reportFile ? `  report: ${report.reportFile}` : "  report: none (nothing to do)");
  return lines.join("\n");
}
