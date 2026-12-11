// Local state: the last known narration hash per post (state/manifest.json).
//
// The baseline records current posts, so the first daily run does not convert
// the whole archive. After that, each run compares hashes against it.
// baselineAt is null while only hand-picked conversions are recorded (convert
// before baseline); the baseline then keeps those entries.
// The bucket stays the source of truth for which MP3s exist: if the manifest
// is lost, re-run the baseline.

import fs from "node:fs";
import path from "node:path";

const FILE = "manifest.json";
const LOCK = "run.lock";
const STALE_LOCK_MS = 6 * 60 * 60 * 1000;

export function manifestPath(dir) {
  return path.join(dir, FILE);
}

export function newManifest(now = new Date().toISOString(), { baseline = true } = {}) {
  return { version: 1, baselineAt: baseline ? now : null, updatedAt: now, items: {} };
}

export function loadManifest(dir) {
  const file = manifestPath(dir);
  if (!fs.existsSync(file)) return null;
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  if (m?.version !== 1 || typeof m.items !== "object" || m.items === null) {
    throw new Error(`Unrecognised manifest format: ${file}`);
  }
  return m;
}

/** Atomic write (temp file + rename), so a crash never leaves half a manifest. */
export function saveManifest(dir, manifest) {
  fs.mkdirSync(dir, { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  const file = manifestPath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function recordItem(manifest, analysis, status) {
  const previous = manifest.items[analysis.id];
  manifest.items[analysis.id] = {
    slug: analysis.slug,
    hash: analysis.hash,
    textHash: analysis.textHash,
    object: analysis.object,
    status,
    at: new Date().toISOString(),
    ...(previous && previous.hash !== analysis.hash ? { previous: { hash: previous.hash, object: previous.object } } : {}),
  };
}

// START: daily spend (MAX_POSTS_PER_DAY / MAX_CHARS_PER_DAY across all runs of one local day)
const SPEND = "daily-spend.json";

export function localDay(now = new Date()) {
  return now.toLocaleDateString("en-CA"); // YYYY-MM-DD in the machine's time zone
}

export function loadDailySpend(dir, day = localDay()) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, SPEND), "utf8"));
    if (s?.date === day) return { date: day, posts: Number(s.posts) || 0, chars: Number(s.chars) || 0 };
  } catch {
    // missing or unreadable: start the day at zero
  }
  return { date: day, posts: 0, chars: 0 };
}

export function saveDailySpend(dir, spend) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SPEND);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(spend)}\n`);
  fs.renameSync(tmp, file);
}
// END: daily spend

// START: sign-in reminder (state/sign-in-notice.json: the local day the "please sign in" line was shown)
const SIGN_IN_NOTICE = "sign-in-notice.json";

export function loadSignInNotice(dir) {
  try {
    const n = JSON.parse(fs.readFileSync(path.join(dir, SIGN_IN_NOTICE), "utf8"));
    return n && typeof n === "object" ? n : null;
  } catch {
    return null;
  }
}

export function saveSignInNotice(dir, notice) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SIGN_IN_NOTICE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(notice)}\n`);
  fs.renameSync(tmp, file);
}
// END: sign-in reminder

// START: uploads waiting for sign-in (state/waiting-upload.json: post id -> { slug, textHash, at })
// Posts voiced while the Google sign-in had expired. Their MP3 waits in out/; the first run after
// sign-in uploads it and writes the Webflow link, whatever the post's age or the day's limits
// (it costs no credits).
const WAITING_UPLOAD = "waiting-upload.json";

export function loadWaitingUploads(dir) {
  try {
    const w = JSON.parse(fs.readFileSync(path.join(dir, WAITING_UPLOAD), "utf8"));
    return w && typeof w === "object" && !Array.isArray(w) ? w : {};
  } catch {
    return {};
  }
}

export function saveWaitingUploads(dir, waiting) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, WAITING_UPLOAD);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(waiting, null, 2)}\n`);
  fs.renameSync(tmp, file);
}
// END: uploads waiting for sign-in

// START: pronunciation reviews (state/reviews.json: post id -> textHash reviewed)
const REVIEWS = "reviews.json";

export function loadReviews(dir) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(dir, REVIEWS), "utf8"));
    return r && typeof r === "object" && !Array.isArray(r) ? r : {};
  } catch {
    return {};
  }
}

export function saveReviews(dir, reviews) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, REVIEWS);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(reviews, null, 2)}\n`);
  fs.renameSync(tmp, file);
}
// END: pronunciation reviews

// START: run lock (one run at a time, e.g. a catch-up run overlapping a scheduled one)
export function acquireLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LOCK);
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age < STALE_LOCK_MS) throw new Error(`Another run is in progress (${file}). If it is not, remove that file.`);
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), replacedStale: true }));
  }
  return () => fs.rmSync(file, { force: true });
}
// END: run lock
