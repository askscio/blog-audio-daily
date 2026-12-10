// Slack messages: one after every run (what it checked and found, and the result), and one summary a day.
// Local only: this file builds text, writes runs/slack-message.md and runs/slack-daily.md, and keeps
// the Slack state (state/slack-cursor.json, state/slack-daily.json, state/run-errors.jsonl). The
// Glean automations post the text and read commands (see docs/automation-instructions.md); nothing
// here talks to Slack.
// Formatting is Markdown (**bold**, `code`): Glean's Slack tool converts it for Slack.

import fs from "node:fs";
import path from "node:path";

export const SLACK_FILE = "slack-message.md";
export const DAILY_SLACK_FILE = "slack-daily.md";

// Long lists: show at most this many posts per section; the JSON reports have them all.
const MAX_PER_SECTION = 15;
// When the Slack commands automation reads the canvas (its schedule: */15 * * * *).
const LIST_CHECKS = "The list is checked every 15 minutes, whenever the Mac that runs the job is awake.";
const DEFAULT_BLOG = "https://www.glean.com/blog/";

// ElevenLabs bills about 0.22 credits per character on this account (eleven_v4); estimates only.
export const CREDITS_PER_CHAR = 0.22;
export const CANVAS_TITLE = "Blog posts without audio";

const num = (n) => Number(n || 0).toLocaleString("en-US");
const plural = (n, word) => `${num(n)} ${word}${n === 1 ? "" : "s"}`;

function minutes(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} min`;
}

/** "11 Dec, 10:00 IST" (the Mac's time zone). */
export function slackTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || "");
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" });
}

// A dropped connection, most often because the Mac went to sleep during the run.
const NETWORK_RE = /terminated|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed/i;
const explain = (msg) => (NETWORK_RE.test(String(msg)) ? `${msg} (the network connection dropped; usually the Mac was asleep)` : String(msg));

const GOT_AUDIO = new Set(["uploaded", "already-in-bucket"]);
const WAITING = new Set(["deferred", "needs-review", "waiting-for-sign-in", "saved-locally", "local-exists"]);

function waitReason(r) {
  if (r.status === "deferred") return /daily limit/.test(r.reason || "") ? "the daily limit is reached; it gets audio after midnight" : "the run limit is reached; it gets audio in the next run";
  if (r.status === "needs-review") return "waiting for its word check (pronunciation); the next run does it";
  if (r.status === "waiting-for-sign-in") return "audio made; it uploads after the Google sign-in";
  return "audio saved on the Mac only (a test; not uploaded)";
}

function cost(r) {
  if (r.status === "already-in-bucket") return "no new credits (the MP3 was already in the audio folder)";
  if (r.reusedLocalMp3) return "no new credits (MP3 made earlier)";
  return r.creditsUsed ? `${num(r.creditsUsed)} credits` : null;
}

// One post: bold title, then labelled lines ("Post:", "Audio:", ...).
function postItem(r, blogUrl, details) {
  return [`• **${r.title || r.slug}**`, `   Post: ${blogUrl}${r.slug}`, ...details.filter(Boolean).map((d) => `   ${d}`)];
}

function gotAudioItem(r, blogUrl, when = null) {
  const words = r.pronunciations ? Object.entries(r.pronunciations).map(([w, n]) => (n > 1 ? `${w} x${n}` : w)).join(", ") : "";
  const length = [r.chars ? `${num(r.chars)} characters` : null, minutes(r.durationSeconds)].filter(Boolean).join(", ");
  return postItem(r, blogUrl, [
    r.url ? `Audio: ${r.url}` : null,
    length ? `Length: ${length}` : null,
    cost(r) ? `Cost: ${cost(r)}` : null,
    words ? `Dictionary words: ${words}` : null,
    when,
  ]);
}

function signInItem(s) {
  const command = `gcloud auth login ${s.account || "<you>@glean.com"}`;
  return [
    `• **Google sign-in needed.** ${plural(s.waiting, "post")} ${s.waiting === 1 ? "has" : "have"} audio made but not uploaded. On the Mac, run \`${command}\` in Terminal, then post \`run\` here. They upload with no new credits.`,
  ];
}

function sectionWriter(lines) {
  return (title, items) => {
    if (!items.length) return;
    lines.push("", `**${title} (${items.length})**`);
    for (const item of items.slice(0, MAX_PER_SECTION)) lines.push(...item);
    if (items.length > MAX_PER_SECTION) lines.push(`… and ${items.length - MAX_PER_SECTION} more (see the reports on the Mac)`);
  };
}

// Old posts edited or published again: a short list (they are all in the canvas list anyway).
const MAX_OLD = 5;
function notConverted(lines, list, { blogUrl, canvasUrl, maxAgeDays }) {
  if (!list.length) return;
  const where = canvasUrl ? `tick it in the list (${canvasUrl}) or post \`convert\` with its link` : "post `convert` with its link";
  lines.push(
    "",
    `**Not converted automatically (${list.length})**`,
    `Old posts (published more than ${maxAgeDays} days ago) that were edited or published again. They get no audio automatically. To give one audio, ${where}.`,
  );
  for (const r of list.slice(0, MAX_OLD)) lines.push(`• ${r.title ? `${r.title}: ` : ""}${blogUrl}${r.slug}`);
  if (list.length > MAX_OLD) lines.push(`… and ${list.length - MAX_OLD} more`);
}

/** What a run found: "1 new post, 2 old posts edited or published again" (scheduled runs and plans). */
function foundText(t) {
  const found = [
    t.new ? plural(t.new, "new post") : null,
    t.changed ? plural(t.changed, "changed post") : null,
    t.republished ? `${plural(t.republished, "post")} published again without audio` : null,
    t.notEligible ? `${plural(t.notEligible, "old post")} edited or published again` : null,
  ].filter(Boolean);
  return found.length ? found.join(", ") : "nothing new or changed";
}

// START: run message helpers
// Markdown links: Glean turns them into Slack links, so the long URLs stay hidden.
const link = (text, url) => `[${String(text).replace(/[[\]|<>]/g, "").replace(/\s+/g, " ").trim()}](${url})`;
const postLink = (r, blogUrl) => link(r.title || r.slug, `${blogUrl}${r.slug}`);

function runSection(lines, title, items, max = MAX_PER_SECTION) {
  if (!items.length) return;
  lines.push("", `**${title} (${items.length})**`);
  for (const item of items.slice(0, max)) lines.push(...item);
  if (items.length > max) lines.push(`…and ${num(items.length - max)} more (see the reports on the Mac)`);
}

function convertedItem(r, blogUrl) {
  const words = r.pronunciations ? Object.entries(r.pronunciations).map(([w, n]) => (n > 1 ? `${w} ×${n}` : w)).join(", ") : "";
  const facts = [r.url ? `🎧 ${link("Listen", r.url)}` : null, minutes(r.durationSeconds), r.chars ? `${num(r.chars)} characters` : null, cost(r)].filter(Boolean);
  return [`• ${postLink(r, blogUrl)}`, facts.length ? `   ${facts.join(" · ")}` : null, words ? `   Dictionary words: ${words}` : null].filter(Boolean);
}

// Old posts edited or published again in this run (no automatic audio).
function oldEdited(lines, list, { blogUrl, canvasUrl, maxAgeDays }) {
  if (!list.length) return;
  const how = canvasUrl ? "Tick them in the list to convert them." : "Post `convert` with a link to convert one.";
  lines.push("", `**🗂️ Old posts edited, not converted automatically (${list.length})**`, `Published more than ${maxAgeDays} days ago, so they get no audio automatically. ${how}`);
  for (const r of list.slice(0, MAX_OLD)) lines.push(`• ${postLink(r, blogUrl)}`);
  if (list.length > MAX_OLD) lines.push(`…and ${num(list.length - MAX_OLD)} more`);
}
// END: run message helpers

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// "4 Sep 2026" (the post's date, as stored: UTC).
const shortDate = (iso) => {
  const d = new Date(iso || "");
  return Number.isNaN(d.getTime()) ? "date unknown" : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};
const creditsFor = (chars) => Math.round((chars || 0) * CREDITS_PER_CHAR);

// Why a recently published post has no audio yet.
function missingReason(r, result, { ageDays, maxAgeDays }) {
  if (result?.status === "failed") return `the conversion failed: ${explain(result.error)}. The next run tries again.`;
  if (result?.status === "skipped") return result.reason;
  if (result && WAITING.has(result.status)) return waitReason(result);
  if (result?.status === "would-convert" || result?.status === "would-reuse-local") return "due: the next run gives it audio";
  if (r.audio === "local") return "audio was made on the Mac but not uploaded; post `convert` with its link to upload it";
  if (ageDays > maxAgeDays) return `published more than ${maxAgeDays} days ago, so it is not converted automatically; tick it in the list to convert it`;
  return "recorded as done without audio (for example when the job was set up); tick it in the list to convert it";
}

// Live posts still without audio after the run: recent ones with the reason, then the list.
function withoutAudioSections(lines, report, { blogUrl, canvasUrl, recentDays, listMax }) {
  const list = report.withoutAudio;
  const at = Date.parse(report.startedAt) || Date.now();
  const maxAgeDays = report.maxAgeDays ?? 7;
  const ageDays = (r) => (at - Date.parse(r.published || "")) / DAY_MS;
  const resultOf = new Map((report.results || []).map((r) => [r.slug, r]));

  const recent = list.filter((r) => ageDays(r) <= recentDays);
  lines.push("", `**🆕 Published in the last ${recentDays} days without audio (${recent.length})**`);
  if (!recent.length) lines.push(`None. Every post from the last ${recentDays} days has audio.`);
  for (const r of recent.slice(0, listMax)) {
    lines.push(`• ${postLink(r, blogUrl)} · published ${shortDate(r.published)}`, `   Why: ${missingReason(r, resultOf.get(r.slug), { ageDays: ageDays(r), maxAgeDays })}`);
  }
  if (recent.length > listMax) lines.push(`…and ${num(recent.length - listMax)} more in the list`);

  lines.push("", `**📋 Still without audio: ${plural(list.length, "post")}**`);
  if (!list.length) return lines.push("None. Every live post has audio.");
  if (canvasUrl) lines.push(`👉 **${link("Open the list to convert posts", canvasUrl)}**: tick a post to give it audio. ${LIST_CHECKS}`);
  else lines.push("To convert one, post `convert` with its link.");
  const shown = list.slice(0, listMax);
  lines.push(`Newest ${shown.length}:`);
  for (const r of shown) lines.push(`• ${postLink(r, blogUrl)} · ${shortDate(r.published)} · ~${num(creditsFor(r.chars))} credits`);
  const total = num(list.reduce((n, r) => n + creditsFor(r.chars), 0));
  lines.push(list.length > shown.length ? `…and ${num(list.length - shown.length)} more in the list. About ${total} credits to convert all ${num(list.length)}.` : `About ${total} credits to convert ${list.length === 1 ? "it" : "them all"}.`);
}

/**
 * The Slack text for one run: posted after every run (check, plan, conversion). A summary first
 * (what it checked, counts, posts without audio with the list link, credits), then the details:
 * what this run converted, problems, waiting, skipped, recently published posts without audio
 * (and why), and the newest posts still without audio, with the list link.
 */
export function formatSlack(report, { blogUrl = DEFAULT_BLOG, canvasUrl = "", recentDays = 30, listMax = 5 } = {}) {
  const t = report.totals || {};
  const results = report.results || [];
  const forced = t.forced > 0;
  const by = (...statuses) => results.filter((r) => statuses.includes(r.status));
  const got = results.filter((r) => GOT_AUDIO.has(r.status));
  const waiting = results.filter((r) => WAITING.has(r.status));
  const would = by("would-convert", "would-reuse-local");
  const skipped = by("skipped");
  const problems = [
    ...(report.signIn ? [signInItem(report.signIn)] : []),
    ...by("failed").map((r) => [`• ${postLink(r, blogUrl)}: ${explain(r.error)}. The next run tries again.`]),
    ...got.filter((r) => r.webflowError).map((r) => [`• ${postLink(r, blogUrl)}: the Audio Link is NOT set in Webflow (${r.webflowError}).${r.url ? ` Audio: ${link("Listen", r.url)}` : ""}`]),
    ...(report.elevenDictionary?.status === "sync-failed" ? [[`• ElevenLabs dictionary sync failed: ${report.elevenDictionary.error}`]] : []),
  ];
  const list = report.withoutAudio;

  // START: summary
  const kind = report.dryRun ? "plan (nothing spent)" : report.localOnly ? "test on the Mac (nothing uploaded)" : forced ? "converted by hand" : "check";
  const lines = [`**🎧 Blog audio: ${kind}** · ${slackTime(report.startedAt)}`];
  lines.push(forced ? `🔍 Picked by hand: ${plural(t.forced, "post")}` : `🔍 Checked ${num(t.livePosts)} live posts: ${foundText(t)}`);
  const counts = [report.dryRun ? `🔎 Would convert: ${num(would.length)}` : `✅ Converted: ${num(got.length)}`, `⏳ Waiting: ${num(waiting.length)}`, `⚠️ Problems: ${num(problems.length)}`];
  if (skipped.length) counts.push(`⏭️ Skipped: ${num(skipped.length)}`);
  lines.push(counts.join("  ·  "));
  if (list) {
    const at = Date.parse(report.startedAt) || Date.now();
    const recent = list.filter((r) => (at - Date.parse(r.published || "")) / DAY_MS <= recentDays).length;
    lines.push(`📋 Without audio: **${plural(list.length, "post")}** (${num(recent)} from the last ${recentDays} days)${canvasUrl ? ` · ${link("open the list", canvasUrl)}` : ""}`);
  }
  const d = report.today;
  const spend = [t.creditsUsed ? `This run: ${num(t.creditsUsed)} credits` : null, d ? `Today: ${d.posts} of ${d.maxPosts} posts, ${num(d.chars)} of ${num(d.maxChars)} credits` : null].filter(Boolean);
  const limitReached = d && (d.posts >= d.maxPosts || d.chars >= d.maxChars);
  if (spend.length) lines.push(`📊 ${spend.join(" · ")}${limitReached ? " (the daily limit is reached: new posts wait until midnight)" : ""}`);
  if (report.autoBaseline) {
    const b = report.autoBaseline;
    lines.push("", `First run on this Mac: recorded ${num(b.recorded)} of ${num(b.livePosts)} live posts as done (no audio made for them).`);
  }
  // END: summary

  if (!report.dryRun) {
    lines.push("", `**✅ Converted in this run (${got.length})**`);
    if (!got.length) lines.push("None.");
    for (const r of got) lines.push(...convertedItem(r, blogUrl));
  }
  runSection(lines, "⚠️ Problems", problems);
  runSection(lines, "🔎 Would get audio", would.map((r) => [
    `• ${postLink(r, blogUrl)} · ${r.status === "would-reuse-local" ? "no new credits (MP3 already made)" : `${num(r.chars)} characters, about ${num(creditsFor(r.chars))} credits`}`,
  ]));
  runSection(lines, "⏳ Waiting", waiting.map((r) => [`• ${postLink(r, blogUrl)}: ${waitReason(r)}`]));
  runSection(lines, "⏭️ Skipped", skipped.map((r) => [`• ${postLink(r, blogUrl)}: ${r.reason}`]));
  oldEdited(lines, report.notEligible || [], { blogUrl, canvasUrl, maxAgeDays: report.maxAgeDays ?? 7 });
  if (list) withoutAudioSections(lines, report, { blogUrl, canvasUrl, recentDays, listMax });
  return lines.join("\n");
}

/** The message for a run or conversion that stopped before it finished (no report). */
export function formatStopped({ command = "run", error, at = new Date().toISOString() }) {
  const kind = command === "convert" ? "converted by hand" : "check";
  const head = `**🎧 Blog audio: ${kind}** · ${slackTime(at)}`;
  if (/^Another run is in progress/.test(String(error))) {
    return [head, "⏸️ Not run: another run was still going. The next run checks again."].join("\n");
  }
  return [
    head,
    `⚠️ Stopped before it finished: ${explain(error)}`,
    "Nothing was recorded for this run. The next run tries again; nothing to do unless this repeats.",
  ].join("\n");
}

/** Live posts without audio (what the canvas lists). */
export function withoutAudio(rows) {
  return rows.filter((r) => (r.audio === "none" || r.audio === "local") && r.state !== "skipped");
}

/**
 * The once-a-day summary of every run since the last one: posts that got audio, problems
 * (including runs that stopped: state/run-errors.jsonl), posts waiting, old posts passed over,
 * and totals. `reports`: run reports (plans are ignored), any order.
 */
export function formatDaily({ reports = [], errors = [], since, until, missing = null, missingError = null, blogUrl = DEFAULT_BLOG, canvasUrl = "", maxAgeDays = 7 } = {}) {
  const runs = reports.filter((r) => !r.dryRun).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  const got = new Map();
  const latest = new Map();
  const old = new Map();
  let credits = 0;
  for (const rep of runs) {
    credits += rep.totals?.creditsUsed || 0;
    const how = rep.totals?.forced > 0 ? "converted by hand" : "scheduled run";
    for (const r of rep.results || []) {
      if (GOT_AUDIO.has(r.status)) got.set(r.slug, { ...r, when: `When: ${slackTime(rep.startedAt)}, ${how}` });
      else latest.set(r.slug, r);
    }
    for (const r of rep.notEligible || []) old.set(r.slug, r);
  }
  for (const slug of got.keys()) {
    latest.delete(slug);
    old.delete(slug);
  }
  const still = [...latest.values()];
  const last = runs[runs.length - 1];

  const lines = [`**Blog audio: daily summary** · ${slackTime(since)} to ${slackTime(until)}`];
  const section = sectionWriter(lines);
  const gotList = [...got.values()];
  section("Got audio", gotList.map((r) => gotAudioItem(r, blogUrl, r.when)));
  const problems = [
    ...(last?.signIn ? [signInItem(last.signIn)] : []),
    ...still.filter((r) => r.status === "failed").map((r) => postItem(r, blogUrl, [`Error: ${explain(r.error)}`, "The next run tries again."])),
    ...gotList.filter((r) => r.webflowError).map((r) => postItem(r, blogUrl, [`The Audio Link is NOT set in Webflow: ${r.webflowError}`, `Audio: ${r.url}`])),
    ...errors.map((e) => [`• **A ${e.command === "convert" ? "conversion" : "run"} stopped** at ${slackTime(e.at)}: ${explain(e.error)}`, "   Nothing to do unless this repeats: the next run tries again."]),
    ...(last?.elevenDictionary?.status === "sync-failed" ? [[`• ElevenLabs dictionary sync failed: ${last.elevenDictionary.error}`]] : []),
  ];
  section("Problems", problems);
  section("Waiting", still.filter((r) => WAITING.has(r.status)).map((r) => postItem(r, blogUrl, [`Why: ${waitReason(r)}`])));
  section("Skipped", still.filter((r) => r.status === "skipped").map((r) => postItem(r, blogUrl, [`Why: ${r.reason}`])));
  notConverted(lines, [...old.values()], { blogUrl, canvasUrl, maxAgeDays });
  if (lines.length === 1) lines.push("", "All quiet: no new or changed posts, and no problems.");

  const list = canvasUrl ? ` To give one audio, tick it in the list: ${canvasUrl}` : "";
  lines.push(
    "",
    "**Totals**",
    `• Credits used: ${num(credits)}`,
    missing != null ? `• Posts without audio: ${num(missing)}.${list}` : `• Posts without audio: unknown (${missingError || "Webflow was not read"}).${list}`,
  );
  return lines.join("\n");
}

// START: daily summary state (state/slack-daily.json, state/run-errors.jsonl)
const DAILY_STATE = "slack-daily.json";
const ERRORS_FILE = "run-errors.jsonl";
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Due on the first call at or after `hour` (local time) each day. `since`: the last summary, or 24 hours ago. */
export function dailyDue(stateDir, { hour = 10, now = new Date() } = {}) {
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(path.join(stateDir, DAILY_STATE), "utf8")).sentAt || null;
  } catch {}
  const sentToday = last && localDay(new Date(last)) === localDay(now);
  const due = now.getHours() >= hour && !sentToday;
  return { due, last, since: last || new Date(now.getTime() - 24 * 3600 * 1000).toISOString() };
}

export function markDailySent(stateDir, now = new Date()) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, DAILY_STATE), `${JSON.stringify({ sentAt: now.toISOString() }, null, 2)}\n`);
}

/** A run or conversion that stopped with an error (no report was written). */
export function recordRunError(stateDir, { command, error, at = new Date().toISOString() }) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, ERRORS_FILE), `${JSON.stringify({ at, command, error: String(error).slice(0, 500) })}\n`);
}

export function readRunErrors(stateDir, since) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(stateDir, ERRORS_FILE), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && (!since || e.at > since));
}

/** Run reports (runs/<time>.json; plans and relink files are left out) started after `since`. */
export function readRunReports(runsDir, since) {
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir)
    .filter((n) => /^\d{4}-\d\d-\d\dT[\d-]+Z\.json$/.test(n))
    .map((n) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(runsDir, n), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((r) => r && !r.dryRun && (!since || r.startedAt > since));
}
// END: daily summary state

const escapeMd = (s) => String(s).replace(/([\\`*_[\]])/g, "\\$1");

/** Slugs ticked in the canvas checklist ("- [x] [Title](<blogUrl><slug>) ..."). */
export function checkedSlugs(markdown, { blogUrl = DEFAULT_BLOG } = {}) {
  const base = blogUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*[-*] \\[[xX]\\] .*?\\(${base}([a-z0-9-]+)\\)`);
  const slugs = [];
  for (const line of String(markdown || "").split("\n")) {
    const m = line.match(re);
    if (m && !slugs.includes(m[1])) slugs.push(m[1]);
  }
  return slugs;
}

/**
 * Canvas body (everything below the title): one checklist item per live post without audio,
 * newest first. Ticking an item is the "convert" button; the Slack commands automation converts
 * ticked posts and then rebuilds this list. `keep`: slugs that stay ticked (ticked while a
 * conversion was running, not converted yet).
 */
export function formatCanvas(rows, { blogUrl = DEFAULT_BLOG, keep = [], now = new Date() } = {}) {
  const missing = withoutAudio(rows);
  const chars = missing.reduce((n, r) => n + (r.audio === "local" ? 0 : r.chars), 0);
  const lines = [
    "::: {.callout}",
    ":headphones: **Tick a box to give that post audio.** Glean checks this list every 15 minutes (whenever the Mac that runs the job is awake), converts every ticked post, posts the result in the blog audio Slack channel, and then updates this list. There is no limit on how many you tick. Converting costs ElevenLabs credits (about the number shown).",
    ":::",
    "",
    `**${missing.length} posts without audio**, newest first: ${num(chars)} characters, about ${num(Math.round(chars * CREDITS_PER_CHAR))} credits for all. Updated ${slackTime(now.toISOString())}.`,
    "",
  ];
  if (!missing.length) lines.push("Every live post has audio. :tada:");
  for (const r of missing) {
    const cost = r.audio === "local" ? "MP3 already made, no new credits" : `${num(r.chars)} characters, ~${num(Math.round(r.chars * CREDITS_PER_CHAR))} credits`;
    const date = String(r.published || "").slice(0, 10);
    lines.push(`- [${keep.includes(r.slug) ? "x" : " "}] [${escapeMd(r.title || r.slug)}](${blogUrl}${r.slug}) · ${date ? `${date} · ` : ""}${cost}`);
  }
  return lines.join("\n");
}

/**
 * What the automation needs from a slack_read_canvas result (the raw tool output: JSON, then a
 * "glean_invocation_id" line): the ticked slugs and the section IDs in order (title first).
 */
export function parseCanvasRead(raw, opts = {}) {
  const text = String(raw || "");
  const end = text.lastIndexOf("}");
  if (end < 0) throw new Error("Not a slack_read_canvas result (no JSON found)");
  const j = JSON.parse(text.slice(text.indexOf("{"), end + 1));
  if (typeof j.markdown_content !== "string" || !j.section_id_mapping) throw new Error("Not a slack_read_canvas result (no markdown_content / section_id_mapping)");
  const items = j.markdown_content.split("\n").filter((l) => /^\s*[-*] \[[ xX]\] /.test(l)).length;
  return { canvasId: j.canvas_id, ticked: checkedSlugs(j.markdown_content, opts), items, sections: Object.keys(j.section_id_mapping) };
}

/** Split canvas markdown at line breaks into parts of at most maxBytes (tool reads stop at 50 KB). */
export function splitParts(markdown, maxBytes = 30000) {
  const parts = [];
  let cur = "";
  for (const line of String(markdown).split("\n")) {
    const next = cur ? `${cur}\n${line}` : line;
    if (cur && Buffer.byteLength(next) > maxBytes) {
      parts.push(cur);
      cur = line;
    } else cur = next;
  }
  if (cur) parts.push(cur);
  return parts;
}

const CURSOR_FILE = "slack-cursor.json";
const TS_RE = /^\d{9,11}\.\d{1,6}$/;

/** Slack timestamp ("1796927173.218489") of the last channel message handled, or null. */
export function readSlackCursor(stateDir) {
  try {
    const ts = JSON.parse(fs.readFileSync(path.join(stateDir, CURSOR_FILE), "utf8")).ts;
    return TS_RE.test(ts) ? ts : null;
  } catch {
    return null;
  }
}

/** Move the cursor forward to ts (never back, so a command is never handled twice). */
export function setSlackCursor(stateDir, ts, now = new Date()) {
  if (!TS_RE.test(String(ts))) throw new Error(`Not a Slack message timestamp: ${ts} (expected e.g. 1796927173.218489)`);
  const current = readSlackCursor(stateDir);
  if (current && Number(current) >= Number(ts)) return { ts: current, moved: false };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, CURSOR_FILE), `${JSON.stringify({ ts: String(ts), at: now.toISOString() }, null, 2)}\n`);
  return { ts: String(ts), moved: true };
}

/**
 * Claim one command message, so only one run handles it even when two runs overlap (a
 * scheduled run and "Run now"). Atomic: one file per message in state/slack-claims/, created
 * with the "wx" flag. Also moves the cursor. Returns true if this run got it.
 */
export function claimSlackCommand(stateDir, ts, now = new Date()) {
  if (!TS_RE.test(String(ts))) throw new Error(`Not a Slack message timestamp: ${ts} (expected e.g. 1796927173.218489)`);
  const dir = path.join(stateDir, "slack-claims");
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, `${ts}.json`), `${JSON.stringify({ ts: String(ts), at: now.toISOString(), pid: process.pid })}\n`, { flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
  setSlackCursor(stateDir, ts, now);
  return true;
}

/** Write (or clear, with "") a message the automation posts: runs/slack-message.md or runs/slack-daily.md. */
export function writeSlackMessage(dir, text, name = SLACK_FILE) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text ? `${text}\n` : "");
  return file;
}
