#!/usr/bin/env node
// blog-audio-daily CLI. Run `node src/cli.js help`.

import { loadEnvFile, loadConfig, requireConfig, ConfigError } from "./config.js";
import { listLivePosts } from "./webflow.js";
import { analyzePost, classify } from "./detect.js";
import { loadManifest } from "./manifest.js";
import { PHONEME_MODELS } from "./pronounce.js";
import { findTermCandidates } from "./terms.js";
import { dictionaryStatus, ensureElevenDictionary, DICTIONARY_NAME } from "./eleven-dictionary.js";
import { baseline, runDaily, formatSummary, publicUrlFor, previewSpeech, dictionaryFor, inventory } from "./pipeline.js";
import { parseTargets } from "./targets.js";
import { relinkLegacy, revertRelink, formatRelink } from "./relink.js";
import { dueForReview, markReviewed } from "./review.js";
import { addEntries, markOk } from "./dictionary-edit.js";
import { macNotify, signInNotification } from "./notify.js";
import {
  formatSlack, writeSlackMessage, readSlackCursor, setSlackCursor, claimSlackCommand, formatCanvas, CANVAS_TITLE, parseCanvasRead, splitParts,
  formatDaily, withoutAudio, dailyDue, markDailySent, recordRunError, readRunErrors, readRunReports, DAILY_SLACK_FILE,
} from "./slack.js";
import fs from "node:fs";
import path from "node:path";

// runs/slack-message.md: what the automation posts to Slack after this command ("" = nothing).
// Cleared first, so a command that stops early never leaves an older message behind.
const clearSlack = (cfg) => writeSlackMessage(cfg.dirs.runs, "");
const saveSlack = (cfg, report, opts = {}) =>
  writeSlackMessage(cfg.dirs.runs, formatSlack(report, { blogUrl: cfg.blogUrl, canvasUrl: cfg.slackCanvasUrl, ...opts }));

// First run of the day that needs a Google sign-in: also show a macOS notification.
async function notifySignIn(cfg, report) {
  if (!report.signIn?.firstToday) return;
  const sent = await macNotify(signInNotification(report), { enabled: cfg.notify });
  if (sent) console.log("  (macOS notification shown)");
}

const HELP = `Usage: node src/cli.js <command> [options]

  check                     Validate configuration and pronunciation dictionary (no network)
  transcript <id|slug> [--written]
                            Show the text that will be spoken (after the pronunciation
                            dictionary), replacements, hash and MP3 name (Webflow read only).
                            --written shows the text as written instead
  terms [--all]             List words that may need a pronunciation entry (Webflow read only)
  say "<text>"              Hear a phrase with the dictionary applied: saves an MP3 in
                            out/previews/ (costs ~1 credit per character, max 500; no upload)
  dictionary [--sync]       Show how each entry is applied and whether the ElevenLabs
                            dictionary is up to date (no network). --sync creates/updates it
                            now (ElevenLabs write, no audio). Runs also sync it automatically.
  dictionary add '<json>'...
                            Add entries for unusual words (not said as written), e.g.
                            '{"term":"NVIDIA","ipa":"/ɛnˈvɪdiə/","say":"en vidia"}'.
                            Never changes existing entries; the file is validated first
  dictionary ok <term>...   Optional: hide words from the terms/review lists (spokenCorrectly;
                            not sent to ElevenLabs)
  review [--json] [targets...]
                            Posts due for audio that wait for a pronunciation review, with
                            the words flagged in each (Webflow read only). --json adds the text
  review --done <targets...>
                            Record the review; the post is voiced on the next run
  posts [--missing] [--all] [text...]
                            List live posts, newest publication date first: audio status,
                            length (characters), state
                            (Webflow read only). --missing: only posts without audio.
                            text: only posts whose slug or title contains it
  relink [--apply] [targets...]
                            Change old storage.googleapis.com Audio Links to the same file on
                            assets.glean.com. Checks each file first. Without --apply: report only.
                            With --apply: writes the Audio Link field in Webflow (live).
  relink --revert <runs/relink-....json> [--apply]
                            Put back the old links from a relink report
  baseline [--replace] [--with-audio-only]
                            Record current posts as narrated (Webflow read only).
                            --with-audio-only: skip posts without an audio link, so the
                            daily run converts them over time (within the run limits)
  plan [--check-bucket]     Show what the next run would convert. No ElevenLabs, no upload.
                            --check-bucket also looks up each MP3 in the folder (read only)
  run [--dry-run] [--full-message]
                            Daily run: convert new/changed posts and upload them
                            (run, convert and plan also write runs/slack-message.md, the
                            text the automation posts to Slack. run: only when a post got
                            audio, unless --full-message; convert and plan: always)
  slack-canvas [--write] [<slug to keep ticked>...]
                            The Slack canvas "Blog posts without audio" (checklist, newest
                            first; Webflow read only). Slugs given stay ticked. --write saves
                            it as out/slack-canvas/part-N.md and prints the paths
  slack-canvas --parse <file>
                            Ticked slugs and section IDs from a saved slack_read_canvas result
  slack-preview [report.json] [--full]
                            Show the Slack message for a saved run report (offline)
  slack-daily [--preview]   The once-a-day Slack summary (runs/slack-daily.md; Webflow read
                            only). Made on the first call after SLACK_DAILY_HOUR each day,
                            else the file is empty. --preview: show it now, change nothing
  slack-cursor [--set <ts> | --claim <ts>]
                            Last Slack command message handled (state/slack-cursor.json);
                            --set moves it forward only; --claim takes one command message
                            (once only, even if two runs overlap) and moves the cursor
  convert <targets...> [--dry-run | --local] [--no-review] [--no-limit]
                            --no-limit: no per-run limit (5 posts, 150,000 characters) for
                            these targets (Slack conversions). Daily totals still count them
                            Convert hand-picked posts now, even if unchanged, in the order
                            given. Targets: slugs, item IDs, blog URLs, or @file (one per
                            line, # comments). Unknown targets stop it before any spend.
                            --dry-run: cost only. --local: MP3s in out/ only (credits, but
                            no bucket/gcloud, no upload); a later convert uploads them free.
                            --no-review: skip the pronunciation review check

Uploads go only to gs://glean-assets/marketing/Blog Audios/ (create-only, never delete).
Pronunciations: config/pronunciations.json (see README).`;

function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  return {
    command,
    flags: new Set(rest.filter((a) => a.startsWith("--"))),
    args: rest.filter((a) => !a.startsWith("--")),
  };
}

function exitCodeFor(report) {
  return report.totals.failed > 0 ? 1 : 0;
}

function describeHits(dictionary, hits) {
  return Object.entries(hits).map(([term, n]) => `  ${term} -> ${dictionary.describe(term)}${n > 1 ? ` (x${n})` : ""}`);
}

function describeDictionary(cfg, d) {
  const lines = [
    `Pronunciation dictionary OK: ${d.size} terms (${d.aliasCount} replaced in text${d.phonemeCount ? `, ${d.phonemeCount} phoneme rules via ElevenLabs` : ""}).`,
  ];
  if (d.fallbacks) {
    lines.push(
      `  ${d.fallbacks} ipa/cmu entries use their "say" fallback: model ${cfg.eleven.modelId} ignores phoneme rules ` +
        `(they work with ${[...PHONEME_MODELS].join(", ")}).`
    );
  }
  return lines.join("\n");
}

async function main() {
  loadEnvFile();
  const { command, flags, args } = parseArgs(process.argv.slice(2));

  switch (command) {
    case "check": {
      const { cfg, problems } = loadConfig(process.env, { need: "all" });
      try {
        console.log(describeDictionary(cfg, dictionaryFor(cfg)));
      } catch (err) {
        problems.push(err.message);
      }
      if (problems.length) {
        console.log(`Configuration problems:\n  - ${problems.join("\n  - ")}`);
        return 2;
      }
      console.log("Configuration OK. Uploads are limited to gs://glean-assets/marketing/Blog Audios/.");
      return 0;
    }

    case "transcript": {
      const target = parseTargets(args.slice(0, 1))[0];
      if (!target) throw new ConfigError("Usage: transcript <post id, slug or blog URL> [--written]");
      const cfg = requireConfig(process.env, { need: "read" });
      const dictionary = dictionaryFor(cfg);
      const post = (await listLivePosts(cfg)).find((p) => p.id === target || p.slug === target);
      if (!post) throw new Error(`No live post matches: ${target}`);
      const a = analyzePost(post, dictionary);
      if (a.error) throw new Error(`${post.slug}: ${a.error}`);
      console.log(flags.has("--written") ? a.narration : a.spoken);
      console.log(`\n---\n${flags.has("--written") ? "WRITTEN text (as on the blog)" : "SPOKEN text (sent to ElevenLabs)"}`);
      console.log(`slug ${a.slug} | ${a.chars.toLocaleString()} chars | hash ${a.hash} | ${classify(a, loadManifest(cfg.dirs.state), cfg)}`);
      console.log(`mp3  ${a.object}\nurl  ${publicUrlFor(cfg, a.object)}`);
      const hits = describeHits(dictionary, a.pronunciations);
      console.log(hits.length ? `pronunciations:\n${hits.join("\n")}` : "pronunciations: none in this post");
      if (a.warnings.length) console.log(`warnings ${JSON.stringify(a.warnings)}`);
      return 0;
    }

    case "terms": {
      const cfg = requireConfig(process.env, { need: "read" });
      const dictionary = dictionaryFor(cfg);
      const posts = [];
      for (const post of await listLivePosts(cfg)) {
        const a = analyzePost(post);
        if (!a.error) posts.push({ slug: a.slug, narration: a.narration });
      }
      const found = findTermCandidates(posts, dictionary);
      const shown = flags.has("--all") ? found : found.slice(0, 60);
      console.log(`Words that may need a pronunciation entry (${found.length} found in ${posts.length} posts; ${dictionary.size} already in the dictionary):\n`);
      for (const c of shown) console.log(`  ${c.term.padEnd(22)} ${String(c.posts).padStart(4)} posts ${String(c.count).padStart(5)}x   "${c.example}"`);
      if (shown.length < found.length) console.log(`\n  ... ${found.length - shown.length} more (--all)`);
      console.log(
        "\nFor each one the voice would get wrong, add an entry to config/pronunciations.json." +
          '\nFor ones it says correctly, add them to "spokenCorrectly" to hide them here.' +
          '\nNot sure? Hear it: node src/cli.js say "<sentence with the word>"'
      );
      return 0;
    }

    case "say": {
      const text = args.join(" ");
      if (!text.trim()) throw new ConfigError('Usage: say "<text>"');
      const cfg = requireConfig(process.env, { need: "all" });
      const r = await previewSpeech(cfg, text);
      console.log(`written: ${r.written}\nspoken:  ${r.spoken}`);
      const hits = describeHits(r.dictionary, r.hits);
      if (hits.length) console.log(`pronunciations:\n${hits.join("\n")}`);
      console.log(`saved:   ${r.file}\ncredits: ${r.creditsUsed}`);
      return 0;
    }

    case "dictionary": {
      // START: add-only edits (review step)
      if (args[0] === "add" || args[0] === "ok") {
        const { cfg } = loadConfig(process.env, { need: "read" });
        const opts = { modelId: cfg.eleven.modelId };
        if (args[0] === "add") {
          if (args.length < 2) throw new ConfigError(`Usage: dictionary add '{"term":"...","ipa":"/.../","say":"..."}'...`);
          const entries = args.slice(1).map((s) => {
            try {
              return JSON.parse(s);
            } catch {
              throw new ConfigError(`Not valid JSON: ${s}`);
            }
          });
          const added = addEntries(cfg.pronunciationsFile, entries, opts);
          console.log(`Added ${added.length}: ${added.join(", ")}`);
        } else {
          if (args.length < 2) throw new ConfigError("Usage: dictionary ok <term>...");
          const added = markOk(cfg.pronunciationsFile, args.slice(1), opts);
          console.log(added.length ? `Marked spokenCorrectly: ${added.join(", ")}` : "Already marked; nothing changed.");
        }
        dictionaryFor(cfg); // re-load: throws if the saved file is broken
        return 0;
      }
      // END: add-only edits
      const sync = flags.has("--sync");
      const { cfg, problems } = loadConfig(process.env, { need: sync ? "all" : "read" });
      const dictionary = dictionaryFor(cfg); // throws on a broken file
      console.log(describeDictionary(cfg, dictionary));
      if (!dictionary.phonemeCount) {
        console.log("ElevenLabs dictionary: not needed (no ipa/cmu entries in use). Nothing is created in ElevenLabs.");
        return 0;
      }
      for (const rule of dictionary.phonemeRules) {
        console.log(`  ${rule.string_to_replace} -> ${rule.alphabet} ${rule.phoneme}${rule.case_sensitive ? "" : " (any case)"}`);
      }
      if (sync) {
        if (problems.length) throw new ConfigError(`Configuration problems:\n  - ${problems.join("\n  - ")}`);
        const r = await ensureElevenDictionary(cfg, dictionary);
        console.log(`ElevenLabs dictionary "${DICTIONARY_NAME}": ${r.action} | id ${r.id} | version ${r.versionId} | ${r.rules} rules`);
        return 0;
      }
      const s = dictionaryStatus(cfg, dictionary);
      console.log(
        s.status === "up-to-date"
          ? `ElevenLabs dictionary "${DICTIONARY_NAME}": up to date | id ${s.id} | version ${s.versionId}`
          : `ElevenLabs dictionary "${DICTIONARY_NAME}": ${s.id ? "out of date" : "not created yet"}. ` +
              "It syncs automatically before the next conversion, or now with --sync."
      );
      return 0;
    }

    case "posts": {
      const cfg = requireConfig(process.env, { need: "read" });
      const { rows, totals: t } = await inventory(cfg, { search: args });
      const list = flags.has("--missing") ? rows.filter((r) => (r.audio === "none" || r.audio === "local") && r.state !== "skipped") : rows;
      const shown = flags.has("--all") ? list : list.slice(0, 50);
      console.log(
        `${t.posts} live posts | audio: linked ${t.linked}, other link ${t.otherLink}, uploaded (no link) ${t.uploaded}, ` +
          `local only ${t.local}, none ${t.none} | ${t.missingChars.toLocaleString()} characters to voice every post without audio\n`
      );
      console.log(`  ${"slug".padEnd(48)} ${"chars".padStart(7)}  ${"audio".padEnd(10)} ${"state".padEnd(11)} published`);
      for (const r of shown) {
        console.log(
          `  ${r.slug.padEnd(48)} ${r.chars.toLocaleString().padStart(7)}  ${r.audio.padEnd(10)} ${r.state.padEnd(11)} ${String(r.published || "").slice(0, 10)}${r.reason ? `  (${r.reason})` : ""}`
        );
      }
      if (shown.length < list.length) console.log(`\n  ... ${list.length - shown.length} more (--all)`);
      console.log("\nTest a few: node src/cli.js convert <slug> <slug> --local   (MP3s in out/, nothing uploaded)");
      return 0;
    }

    case "relink": {
      const cfg = requireConfig(process.env, { need: "read" });
      const apply = flags.has("--apply");
      if (flags.has("--revert")) {
        if (!args[0]) throw new ConfigError("Usage: relink --revert <runs/relink-....json> [--apply]");
        const report = await revertRelink(cfg, args[0], { apply });
        console.log(formatRelink(report));
        return report.rows.some((r) => r.status === "failed") ? 1 : 0;
      }
      const report = await relinkLegacy(cfg, { apply, only: parseTargets(args) });
      console.log(formatRelink(report));
      if (!apply && report.rows.some((r) => r.status === "would-change")) console.log("\nNothing was changed. Add --apply to write these links to Webflow.");
      return report.rows.some((r) => r.status === "failed") ? 1 : 0;
    }

    case "baseline": {
      const cfg = requireConfig(process.env, { need: "read" });
      const r = await baseline(cfg, { replace: flags.has("--replace"), withAudioOnly: flags.has("--with-audio-only") });
      console.log(`Baseline saved: ${r.recorded} of ${r.livePosts} live posts recorded as already narrated.`);
      if (r.keptConverted) console.log(`  kept ${r.keptConverted} posts converted earlier with \`convert\``);
      if (r.leftForDaily) console.log(`  left ${r.leftForDaily} posts without audio for the daily run (npm run plan shows them)`);
      for (const s of r.skipped) console.log(`  - skipped ${s.slug}: ${s.reason}`);
      return 0;
    }

    case "plan": {
      const cfg = requireConfig(process.env, { need: "read" });
      clearSlack(cfg);
      const report = await runDaily(cfg, { dryRun: true, checkBucket: flags.has("--check-bucket") });
      console.log(formatSummary(report));
      saveSlack(cfg, report);
      return 0;
    }

    case "run": {
      const dryRun = flags.has("--dry-run");
      const cfg = requireConfig(process.env, { need: dryRun ? "read" : "all" });
      clearSlack(cfg);
      const report = await runDaily(cfg, { dryRun, checkBucket: !dryRun });
      console.log(formatSummary(report));
      // Scheduled runs: a Slack message only when a post got audio. --full-message (a `run`
      // command from Slack): the whole result, also when nothing happened.
      saveSlack(cfg, report, { full: flags.has("--full-message") });
      await notifySignIn(cfg, report);
      return exitCodeFor(report);
    }

    case "review": {
      const cfg = requireConfig(process.env, { need: "read" });
      const targets = parseTargets(args);
      if (flags.has("--done")) {
        if (!targets.length) throw new ConfigError("Usage: review --done <slug|id|blog URL>...");
        const results = await markReviewed(cfg, targets, { by: process.env.REVIEWED_BY || "cli" });
        for (const r of results) {
          const detail = r.saidAsWritten?.length ? ` (said as written, no entry: ${r.saidAsWritten.join(", ")})` : r.reason ? `: ${r.reason}` : "";
          console.log(`  [${r.status}] ${r.slug || r.target}${detail}`);
        }
        return results.every((r) => r.status === "reviewed") ? 0 : 1;
      }
      const due = await dueForReview(cfg, { only: targets.length ? targets : null });
      if (flags.has("--json")) {
        console.log(JSON.stringify(due, null, 2));
        return 0;
      }
      if (!due.length) {
        console.log("Nothing waits for a pronunciation review.");
        return 0;
      }
      console.log(`${due.length} post(s) wait for a pronunciation review (newest first):\n`);
      for (const p of due) {
        console.log(`  ${p.slug} [${p.kind}] ${p.chars.toLocaleString()} chars`);
        if (!p.pendingTerms.length) console.log("    flagged words: none (still read the text for names)");
        for (const t of p.pendingTerms) console.log(`    ${t.term.padEnd(20)} ${String(t.count).padStart(3)}x  "${t.example}"`);
      }
      console.log("\nAdd only unusual words (not said the way they are written): `dictionary add '<json>'`.");
      console.log("Words said as written need nothing. Then `review --done <slug>`.");
      console.log("Read the full text with `transcript <slug> --written` (the finder misses plain names like Grok).");
      return 0;
    }

    case "convert": {
      const targets = parseTargets(args);
      if (!targets.length) throw new ConfigError("Usage: convert <slug|id|blog URL|@file>... [--dry-run | --local]");
      const dryRun = flags.has("--dry-run");
      const localOnly = flags.has("--local");
      if (dryRun && localOnly) throw new ConfigError("Use --dry-run or --local, not both");
      const cfg = requireConfig(process.env, { need: dryRun ? "read" : "all" });
      const skipReview = flags.has("--no-review");
      // --no-limit (Slack conversions): no per-run post/character limit for these targets.
      const noRunLimit = flags.has("--no-limit");
      clearSlack(cfg);
      const report = await runDaily(cfg, { dryRun, localOnly, checkBucket: !dryRun && !localOnly, only: targets, force: true, allowNoBaseline: true, skipReview, noRunLimit });
      console.log(formatSummary(report));
      saveSlack(cfg, report);
      await notifySignIn(cfg, report);
      if (report.totals.needsReview) {
        console.log("\nSome posts wait for a pronunciation review: `node src/cli.js review <slug>`, then `review --done <slug>`");
        console.log("(or convert with --no-review).");
      }
      if (report.totals.deferred) {
        console.log("\nSome posts were deferred by the run limits. Convert fewer at a time, or raise them for this command,");
        console.log("e.g. MAX_POSTS_PER_RUN=10 MAX_CHARS_PER_RUN=300000 node src/cli.js convert ...");
      }
      if (localOnly && report.totals.savedLocally) {
        console.log("\nListen to the MP3s above. Happy: run the same convert without --local to upload them (no new credits).");
        console.log("Not happy: fix config/pronunciations.json (new text -> new file), or delete the MP3 from out/ to redo it.");
      }
      return exitCodeFor(report);
    }

    case "slack-canvas": {
      // The Slack canvas listing posts without audio (checklist). See docs/slack-canvas.md.
      if (flags.has("--title")) {
        console.log(CANVAS_TITLE);
        return 0;
      }
      if (flags.has("--parse")) {
        // Offline: a saved slack_read_canvas result -> {"ticked":[slugs],"items":n,"sections":[ids]}.
        const { cfg } = loadConfig(process.env, { need: "read" });
        if (!args[0]) throw new ConfigError("Usage: slack-canvas --parse <file with the slack_read_canvas output>");
        const r = parseCanvasRead(fs.readFileSync(args[0], "utf8"), { blogUrl: cfg.blogUrl });
        console.log(JSON.stringify({ ticked: r.ticked, items: r.items, sections: r.sections }));
        return 0;
      }
      // Webflow read only. Slugs given stay ticked.
      const cfg = requireConfig(process.env, { need: "read" });
      const { rows } = await inventory(cfg);
      const markdown = formatCanvas(rows, { blogUrl: cfg.blogUrl, keep: args });
      if (!flags.has("--write")) {
        console.log(markdown);
        return 0;
      }
      // --write: out/slack-canvas/part-N.md (under 30 KB each, for tool reads); prints the paths.
      const dir = path.join(cfg.dirs.out, "slack-canvas");
      fs.mkdirSync(dir, { recursive: true });
      for (const old of fs.readdirSync(dir)) if (/^part-\d+\.md$/.test(old)) fs.rmSync(path.join(dir, old));
      splitParts(markdown).forEach((part, i) => {
        const file = path.join(dir, `part-${i + 1}.md`);
        fs.writeFileSync(file, `${part}\n`);
        console.log(path.relative(process.cwd(), file));
      });
      return 0;
    }

    case "slack-cursor": {
      // Last Slack channel message handled by the Slack commands automation (state/ only).
      const { cfg } = loadConfig(process.env, { need: "read" });
      if (flags.has("--claim")) {
        const ts = args[0];
        if (!ts) throw new ConfigError("Usage: slack-cursor --claim <Slack message TS>");
        console.log(claimSlackCommand(cfg.dirs.state, ts) ? `claimed ${ts}` : `already handled ${ts} (another run took it): skip it`);
        return 0;
      }
      if (flags.has("--set")) {
        const ts = args[0];
        if (!ts) throw new ConfigError("Usage: slack-cursor --set <Slack message TS>");
        const r = setSlackCursor(cfg.dirs.state, ts);
        console.log(r.moved ? `slack cursor set to ${r.ts}` : `slack cursor kept at ${r.ts} (already at or past ${ts})`);
        return 0;
      }
      console.log(readSlackCursor(cfg.dirs.state) || "none");
      return 0;
    }

    case "slack-preview": {
      // Offline: the Slack message for a saved report (default: the newest real run).
      const { cfg } = loadConfig(process.env, { need: "read" });
      let file = args[0];
      if (!file) {
        const names = fs.existsSync(cfg.dirs.runs) ? fs.readdirSync(cfg.dirs.runs).filter((n) => /^\d{4}-.*Z\.json$/.test(n)).sort() : [];
        if (!names.length) throw new ConfigError(`No run reports in ${cfg.dirs.runs}`);
        file = path.join(cfg.dirs.runs, names[names.length - 1]);
      }
      const text = formatSlack(JSON.parse(fs.readFileSync(file, "utf8")), { blogUrl: cfg.blogUrl, canvasUrl: cfg.slackCanvasUrl, full: flags.has("--full") });
      console.log(`(${file})\n`);
      console.log(text || "(no message: no post got audio in this run; it goes into the daily summary)");
      return 0;
    }

    case "slack-daily": {
      // The once-a-day Slack summary, runs/slack-daily.md (empty when not due). Webflow read only.
      // Due on the first call at or after SLACK_DAILY_HOUR each day; --preview: show it now, change nothing.
      const cfg = requireConfig(process.env, { need: "read" });
      const preview = flags.has("--preview");
      const now = new Date();
      const d = dailyDue(cfg.dirs.state, { hour: cfg.slackDailyHour, now });
      if (!preview) writeSlackMessage(cfg.dirs.runs, "", DAILY_SLACK_FILE);
      if (!d.due && !preview) {
        console.log(`Daily summary not due (last one ${d.last || "never"}; the next one comes with the first run after ${cfg.slackDailyHour}:00).`);
        return 0;
      }
      let missing = null;
      let missingError = null;
      try {
        missing = withoutAudio((await inventory(cfg)).rows).length;
      } catch (err) {
        missingError = `Webflow read failed: ${err.message}`;
      }
      const text = formatDaily({
        reports: readRunReports(cfg.dirs.runs, d.since),
        errors: readRunErrors(cfg.dirs.state, d.since),
        since: d.since,
        until: now.toISOString(),
        missing,
        missingError,
        blogUrl: cfg.blogUrl,
        canvasUrl: cfg.slackCanvasUrl,
        maxAgeDays: cfg.autoConvertMaxAgeDays,
      });
      if (!preview) {
        writeSlackMessage(cfg.dirs.runs, text, DAILY_SLACK_FILE);
        markDailySent(cfg.dirs.state, now);
      }
      console.log(text);
      return 0;
    }

    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;

    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`Error: ${err.message}`);
    // A run or conversion that stopped with no report goes into the daily Slack summary.
    const [command, ...rest] = process.argv.slice(2);
    const counts = ["run", "convert"].includes(command) && !rest.includes("--dry-run") && !(err instanceof ConfigError) && !/^Another run is in progress/.test(err.message);
    if (counts) {
      try {
        recordRunError(loadConfig(process.env, { need: "read" }).cfg.dirs.state, { command, error: err.message });
      } catch {}
    }
    process.exit(err instanceof ConfigError ? 2 : 1);
  }
);
