import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatSlack, writeSlackMessage, SLACK_FILE, DAILY_SLACK_FILE, readSlackCursor, setSlackCursor, claimSlackCommand, formatCanvas, checkedSlugs, parseCanvasRead, splitParts,
  formatDaily, dailyDue, markDailySent, recordRunError, readRunErrors, readRunReports, withoutAudio, formatStopped,
} from "../src/slack.js";

const CANVAS = "https://askscio.slack.com/docs/TGLEMJFFG/F0CRF50T74J";

const base = (extra = {}) => ({
  startedAt: "2026-12-10T16:30:00.000Z",
  dryRun: false,
  localOnly: false,
  totals: { livePosts: 365, forced: 0, creditsUsed: 0 },
  results: [],
  today: { posts: 1, maxPosts: 10, chars: 2047, maxChars: 300000 },
  maxAgeDays: 7,
  ...extra,
});

const mcp = {
  slug: "introducing-glean-mcp-gateway",
  title: "Introducing Glean MCP Gateway",
  status: "uploaded",
  chars: 9304,
  creditsUsed: 2047,
  durationSeconds: 612,
  url: "https://assets.glean.com/marketing/Blog%20Audios/introducing-glean-mcp-gateway-ee63c64aa1b3.mp3",
  pronunciations: { OAuth: 3, IdP: 1 },
};

// The message contains these lines, one after the other.
const has = (text, ...lines) => assert.ok(text.includes(lines.join("\n")), `missing:\n${lines.join("\n")}\n--- in:\n${text}`);
const post = (slug) => `https://www.glean.com/blog/${slug}`;

test("slack: every check gets a message, also when nothing was found", () => {
  const text = formatSlack(base({ totals: { livePosts: 365, new: 0, changed: 0, forced: 0, creditsUsed: 0 }, today: { posts: 0, maxPosts: 10, chars: 0, maxChars: 300000 } }));
  assert.equal(
    text.replace(/ · .*\n/, " · TIME\n"),
    [
      "**🎧 Blog audio: check** · TIME",
      "🔍 Checked 365 live posts: nothing new or changed",
      "✅ Converted: 0  ·  ⏳ Waiting: 0  ·  ⚠️ Problems: 0",
      "📊 Today: 0 of 10 posts, 0 of 300,000 credits",
      "",
      "**✅ Converted in this run (0)**",
      "None.",
    ].join("\n"),
  );

  const busy = formatSlack(
    base({
      totals: { livePosts: 365, new: 2, changed: 1, notEligible: 1, forced: 0 },
      signIn: { account: "writer@glean.com", waiting: 1 },
      results: [
        { slug: "p", title: "P", status: "waiting-for-sign-in", chars: 100, creditsUsed: 22 },
        { slug: "d", title: "D", status: "deferred", reason: "run limit reached; picked up by the next run" },
        { slug: "f", title: "F", status: "failed", error: "ElevenLabs 401" },
      ],
      notEligible: [{ slug: "old", title: "Old" }],
    }),
  );
  has(busy, "🔍 Checked 365 live posts: 2 new posts, 1 changed post, 1 old post edited or published again", "✅ Converted: 0  ·  ⏳ Waiting: 2  ·  ⚠️ Problems: 2");
  has(busy, "**⚠️ Problems (2)**", "• **Google sign-in needed.** 1 post has audio made but not uploaded. On the Mac, run `gcloud auth login writer@glean.com` in Terminal, then post `run` here. They upload with no new credits.", `• [F](${post("f")}): ElevenLabs 401. The next run tries again.`);
  has(busy, "**⏳ Waiting (2)**", `• [P](${post("p")}): audio made; it uploads after the Google sign-in`, `• [D](${post("d")}): the run limit is reached; it gets audio in the next run`);
  assert.ok(busy.endsWith(["**🗂️ Old posts edited, not converted automatically (1)**", "Published more than 7 days ago, so they get no audio automatically. Post `convert` with a link to convert one.", `• [Old](${post("old")})`].join("\n")), busy);
});

test("slack: every run lists posts still without audio, and says why recent ones have none", () => {
  const days = (n) => new Date(Date.parse("2026-12-10T16:30:00.000Z") - n * 24 * 60 * 60 * 1000).toISOString();
  const withoutAudio = [
    { slug: "new", title: "New", published: days(1), chars: 1000, audio: "none" },
    { slug: "ten", title: "Ten", published: days(10), chars: 2000, audio: "none" },
    { slug: "set", title: "Set", published: days(3), chars: 100, audio: "none" },
    { slug: "old1", title: "Old 1", published: "2026-09-04T00:00:00.000Z", chars: 9000, audio: "none" },
    { slug: "old2", title: "Old 2", published: "2025-01-02T00:00:00.000Z", chars: 500, audio: "none" },
  ];
  const text = formatSlack(
    base({ withoutAudio, results: [mcp, { slug: "new", title: "New", status: "deferred", reason: "daily limit reached" }] }),
    { canvasUrl: CANVAS, listMax: 4 },
  );
  has(text, `📋 Without audio: **5 posts** (3 from the last 30 days) · [open the list](${CANVAS})`, "📊 Today: 1 of 10 posts, 2,047 of 300,000 credits");
  has(
    text,
    "**✅ Converted in this run (1)**",
    `• [Introducing Glean MCP Gateway](${post("introducing-glean-mcp-gateway")})`,
    "   🎧 [Listen](https://assets.glean.com/marketing/Blog%20Audios/introducing-glean-mcp-gateway-ee63c64aa1b3.mp3) · 10:12 min · 9,304 characters · 2,047 credits",
    "   Dictionary words: OAuth ×3, IdP",
  );
  has(
    text,
    "**🆕 Published in the last 30 days without audio (3)**",
    `• [New](${post("new")}) · published 9 Dec 2026`,
    "   Why: the daily limit is reached; it gets audio after midnight",
    `• [Ten](${post("ten")}) · published 30 Nov 2026`,
    "   Why: published more than 7 days ago, so it is not converted automatically; tick it in the list to convert it",
    `• [Set](${post("set")}) · published 7 Dec 2026`,
    "   Why: recorded as done without audio (for example when the job was set up); tick it in the list to convert it",
  );
  assert.ok(
    text.endsWith([
      "**📋 Still without audio: 5 posts**",
      `👉 **[Open the list to convert posts](${CANVAS})**: tick a post to give it audio. The list is checked every 15 minutes, whenever the Mac that runs the job is awake.`,
      "Newest 4:",
      `• [New](${post("new")}) · 9 Dec 2026 · ~220 credits`,
      `• [Ten](${post("ten")}) · 30 Nov 2026 · ~440 credits`,
      `• [Set](${post("set")}) · 7 Dec 2026 · ~22 credits`,
      `• [Old 1](${post("old1")}) · 4 Sep 2026 · ~1,980 credits`,
      "…and 1 more in the list. About 2,772 credits to convert all 5.",
    ].join("\n")),
    text,
  );

  // Default: the newest 5. Link text loses characters that would break the link.
  const many = Array.from({ length: 7 }, (_, i) => ({ slug: `p${i}`, title: i ? `P${i}` : "A [beta] | test", published: "2026-01-01T00:00:00.000Z", chars: 100, audio: "none" }));
  const five = formatSlack(base({ withoutAudio: many }), { canvasUrl: CANVAS });
  has(five, "Newest 5:", `• [A beta test](${post("p0")}) · 1 Jan 2026 · ~22 credits`);
  assert.ok(five.endsWith(`• [P4](${post("p4")}) · 1 Jan 2026 · ~22 credits\n…and 2 more in the list. About 154 credits to convert all 7.`), five);

  const none = formatSlack(base({ withoutAudio: [withoutAudio[3]] }));
  has(none, "**🆕 Published in the last 30 days without audio (0)**", "None. Every post from the last 30 days has audio.");
  assert.ok(none.endsWith(["**📋 Still without audio: 1 post**", "To convert one, post `convert` with its link.", "Newest 1:", `• [Old 1](${post("old1")}) · 4 Sep 2026 · ~1,980 credits`, "About 1,980 credits to convert it."].join("\n")), none);
  assert.ok(formatSlack(base({ withoutAudio: [] })).endsWith("**📋 Still without audio: 0 posts**\nNone. Every live post has audio."));
  assert.doesNotMatch(formatSlack(base({ dryRun: true, withoutAudio })), /Converted in this run/);
});

test("slack: a post that got audio gets labelled lines; waiting posts say why", () => {
  const text = formatSlack(
    base({
      totals: { livePosts: 365, forced: 0, creditsUsed: 2047 },
      results: [mcp, { slug: "next-one", title: "Next one", status: "deferred", reason: "run limit reached; picked up by the next run" }],
      notEligible: [{ slug: "old", title: "Old" }],
    }),
    { canvasUrl: CANVAS },
  );
  has(
    text,
    "🔍 Checked 365 live posts: nothing new or changed",
    "✅ Converted: 1  ·  ⏳ Waiting: 1  ·  ⚠️ Problems: 0",
    "📊 This run: 2,047 credits · Today: 1 of 10 posts, 2,047 of 300,000 credits",
  );
  has(text, "**⏳ Waiting (1)**", `• [Next one](${post("next-one")}): the run limit is reached; it gets audio in the next run`);
  has(text, "**🗂️ Old posts edited, not converted automatically (1)**", "Published more than 7 days ago, so they get no audio automatically. Tick them in the list to convert them.");
  assert.doesNotMatch(text, /storage\.googleapis\.com/);
});

test("slack: by-hand conversions always report; Webflow link problems and failures are under Problems", () => {
  const text = formatSlack(
    base({
      totals: { livePosts: 365, forced: 2 },
      results: [
        { slug: "a", title: "A", status: "uploaded", chars: 10, creditsUsed: 3, url: "https://assets.glean.com/x.mp3", webflowError: "409 conflict" },
        { slug: "b", title: "B", status: "failed", error: "terminated" },
      ],
    }),
  );
  assert.match(text, /^\*\*🎧 Blog audio: converted by hand\*\* · .*\n/);
  has(text, "🔍 Picked by hand: 2 posts", "✅ Converted: 1  ·  ⏳ Waiting: 0  ·  ⚠️ Problems: 2");
  has(
    text,
    "**⚠️ Problems (2)**",
    `• [B](${post("b")}): terminated (the network connection dropped; usually the Mac was asleep). The next run tries again.`,
    `• [A](${post("a")}): the Audio Link is NOT set in Webflow (409 conflict). Audio: [Listen](https://assets.glean.com/x.mp3)`,
  );
});

test("slack: the daily limit is called out; plans show the estimate and old posts; stopped runs get a message", () => {
  const full = formatSlack(base({ today: { posts: 10, maxPosts: 10, chars: 5000, maxChars: 300000 } }));
  has(full, "📊 Today: 10 of 10 posts, 5,000 of 300,000 credits (the daily limit is reached: new posts wait until midnight)");

  const stopped = formatStopped({ command: "run", error: "terminated" });
  assert.match(stopped, /^\*\*🎧 Blog audio: check\*\* · .*\n/);
  has(stopped, "⚠️ Stopped before it finished: terminated (the network connection dropped; usually the Mac was asleep)", "Nothing was recorded for this run. The next run tries again; nothing to do unless this repeats.");
  assert.ok(formatStopped({ command: "run", error: "Another run is in progress (state/run.lock). If it is not, remove that file." }).endsWith("\n⏸️ Not run: another run was still going. The next run checks again."));
  assert.match(formatStopped({ command: "convert", error: "x" }), /^\*\*🎧 Blog audio: converted by hand\*\*/);

  const plan = formatSlack(
    base({ dryRun: true, results: [{ slug: "new", title: "New", status: "would-convert", chars: 10000 }], notEligible: [{ slug: "old", title: "" }] }),
    { canvasUrl: CANVAS },
  );
  assert.match(plan, /^\*\*🎧 Blog audio: plan \(nothing spent\)\*\* · .*\n/);
  has(plan, "🔍 Checked 365 live posts: nothing new or changed", "🔎 Would convert: 1  ·  ⏳ Waiting: 0  ·  ⚠️ Problems: 0");
  has(plan, "**🔎 Would get audio (1)**", `• [New](${post("new")}) · 10,000 characters, about 2,200 credits`);
  assert.ok(plan.endsWith(`• [old](${post("old")})`), "no title: the slug is the link text");
  assert.doesNotMatch(plan, /Converted/);
});

test("slack daily: one summary of every run since the last one, each part labelled", () => {
  const first = base({
    startedAt: "2026-12-10T06:30:00.000Z",
    totals: { forced: 0, creditsUsed: 2047 },
    results: [mcp, { slug: "a", title: "A", status: "deferred", reason: "daily limit reached (MAX_POSTS_PER_DAY / MAX_CHARS_PER_DAY); picked up tomorrow" }, { slug: "w", title: "W", status: "deferred", reason: "daily limit reached" }],
    notEligible: [{ slug: "old", title: "Old" }, { slug: "a", title: "A" }],
  });
  const second = base({
    startedAt: "2026-12-10T12:00:00.000Z",
    totals: { forced: 1, creditsUsed: 500 },
    results: [{ slug: "a", title: "A", status: "uploaded", chars: 2000, creditsUsed: 500, url: "https://assets.glean.com/a.mp3" }, { slug: "c", title: "C", status: "failed", error: "ElevenLabs 500" }],
    signIn: { account: "writer@glean.com", waiting: 2 },
  });
  const plan = base({ startedAt: "2026-12-10T13:00:00.000Z", dryRun: true, results: [{ slug: "z", status: "would-convert", chars: 1 }] });
  const text = formatDaily({
    reports: [second, plan, first],
    errors: [{ at: "2026-12-10T20:44:25.000Z", command: "run", error: "terminated" }],
    since: "2026-12-10T04:30:00.000Z",
    until: "2026-12-11T04:30:00.000Z",
    missing: 256,
    canvasUrl: CANVAS,
  });
  assert.match(text, /^\*\*Blog audio: daily summary\*\* · .+ to .+\n/);
  assert.match(text, /\*\*Got audio \(2\)\*\*\n• \*\*Introducing Glean MCP Gateway\*\*\n[\s\S]*?\n {3}When: .+, scheduled run\n• \*\*A\*\*\n {3}Post: https:\/\/www\.glean\.com\/blog\/a\n {3}Audio: https:\/\/assets\.glean\.com\/a\.mp3\n[\s\S]*?\n {3}When: .+, converted by hand\n/);
  assert.match(text, /\*\*Problems \(3\)\*\*\n• \*\*Google sign-in needed\.\*\* 2 posts have audio made but not uploaded\. On the Mac, run `gcloud auth login writer@glean\.com` in Terminal/);
  assert.match(text, /• \*\*C\*\*\n {3}Post: https:\/\/www\.glean\.com\/blog\/c\n {3}Error: ElevenLabs 500/);
  assert.match(text, /• \*\*A run stopped\*\* at .+: terminated \(the network connection dropped; usually the Mac was asleep\)\n {3}Nothing to do unless this repeats/);
  assert.match(text, /\*\*Waiting \(1\)\*\*\n• \*\*W\*\*\n {3}Post: https:\/\/www\.glean\.com\/blog\/w\n {3}Why: the daily limit is reached; it gets audio after midnight/);
  assert.match(text, /\*\*Not converted automatically \(1\)\*\*\nOld posts .*\n• Old: https:\/\/www\.glean\.com\/blog\/old\n/, "A got audio later, so it is not listed as old");
  const many = formatDaily({ reports: [base({ notEligible: Array.from({ length: 8 }, (_, i) => ({ slug: `o${i}`, title: `O${i}` })) })], since: "x", until: "y", missing: 1 });
  assert.match(many, /• O4: https:\/\/www\.glean\.com\/blog\/o4\n… and 3 more\n/);
  assert.match(text, /\*\*Totals\*\*\n• Credits used: 2,547\n• Posts without audio: 256\. To give one audio, tick it in the list: https:\/\/askscio\.slack\.com\/docs\/TGLEMJFFG\/F0CRF50T74J$/);
  assert.doesNotMatch(text, /blog\/z/, "plans are left out");
});

test("slack daily: a quiet day still says so, and says when Webflow could not be read", () => {
  const text = formatDaily({ since: "2026-12-10T04:30:00.000Z", until: "2026-12-11T04:30:00.000Z", missingError: "Webflow read failed: 503" });
  assert.match(text, /\n\nAll quiet: no new or changed posts, and no problems\.\n\n\*\*Totals\*\*\n• Credits used: 0\n• Posts without audio: unknown \(Webflow read failed: 503\)\.$/);
});

test("slack daily: due once a day at or after the hour (local time)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-daily-"));
  const at = (day, hour, min = 0) => new Date(2026, 11, day, hour, min);
  assert.equal(dailyDue(dir, { hour: 10, now: at(11, 9, 59) }).due, false, "before the hour");
  const d = dailyDue(dir, { hour: 10, now: at(11, 10, 5) });
  assert.equal(d.due, true);
  assert.equal(d.since, new Date(at(11, 10, 5).getTime() - 24 * 3600 * 1000).toISOString(), "first summary: the last 24 hours");
  markDailySent(dir, at(11, 10, 5));
  assert.equal(dailyDue(dir, { hour: 10, now: at(11, 22) }).due, false, "once a day");
  const next = dailyDue(dir, { hour: 10, now: at(12, 12) });
  assert.equal(next.due, true);
  assert.equal(next.since, at(11, 10, 5).toISOString(), "from the last summary");
  assert.equal(dailyDue(dir, { hour: 10, now: at(12, 8) }).due, false);
});

test("slack daily: run errors and run reports since a time; plans and relink files left out", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "slack-state-"));
  assert.deepEqual(readRunErrors(state), []);
  recordRunError(state, { command: "run", error: "terminated", at: "2026-12-10T20:44:25.000Z" });
  recordRunError(state, { command: "convert", error: "x".repeat(900), at: "2026-12-11T05:00:00.000Z" });
  const errs = readRunErrors(state, "2026-12-11T00:00:00.000Z");
  assert.equal(errs.length, 1);
  assert.equal(errs[0].command, "convert");
  assert.equal(errs[0].error.length, 500);

  const runs = fs.mkdtempSync(path.join(os.tmpdir(), "slack-runs-"));
  const put = (name, startedAt, extra = {}) => fs.writeFileSync(path.join(runs, name), JSON.stringify({ startedAt, ...extra }));
  put("2026-12-10T06-30-00-000Z.json", "2026-12-10T06:30:00.000Z");
  put("2026-12-10T12-00-00-000Z.json", "2026-12-10T12:00:00.000Z");
  put("2026-12-10T13-00-00-000Z-dry.json", "2026-12-10T13:00:00.000Z", { dryRun: true });
  put("relink-2026-12-10T14-00-00-000Z.json", "2026-12-10T14:00:00.000Z");
  assert.deepEqual(readRunReports(runs, "2026-12-10T07:00:00.000Z").map((r) => r.startedAt), ["2026-12-10T12:00:00.000Z"]);
  assert.equal(readRunReports(path.join(runs, "missing")).length, 0);
});

test("slack: command cursor starts empty, only moves forward, rejects bad timestamps", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-cursor-"));
  assert.equal(readSlackCursor(dir), null);
  assert.deepEqual(setSlackCursor(dir, "1796927173.218489"), { ts: "1796927173.218489", moved: true });
  assert.deepEqual(setSlackCursor(dir, "1796920000.000100"), { ts: "1796927173.218489", moved: false }, "never back");
  assert.deepEqual(setSlackCursor(dir, "1796927999.000001"), { ts: "1796927999.000001", moved: true });
  assert.equal(readSlackCursor(dir), "1796927999.000001");
  assert.throws(() => setSlackCursor(dir, "now"), /Not a Slack message timestamp/);
  assert.throws(() => setSlackCursor(dir, "1796927999"), /Not a Slack message timestamp/);
});

test("slack: a command is claimed once, even by overlapping runs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-claim-"));
  assert.equal(claimSlackCommand(dir, "1796927736.378499"), true);
  assert.equal(claimSlackCommand(dir, "1796927736.378499"), false, "second run skips it");
  assert.equal(readSlackCursor(dir), "1796927736.378499");
  setSlackCursor(dir, "1796927999.000001");
  assert.equal(claimSlackCommand(dir, "1796927736.378499"), false, "still handled after the cursor moved on");
  assert.equal(readSlackCursor(dir), "1796927999.000001", "an older claim never moves the cursor back");
  assert.throws(() => claimSlackCommand(dir, "x"), /Not a Slack message timestamp/);
});

test("slack canvas: checklist of posts without audio, newest first, ticks kept, round-trips", () => {
  const rows = [
    { slug: "new-post", title: "New [beta] *post*", published: "2026-12-01T00:00:00Z", chars: 10000, audio: "none", state: "unchanged" },
    { slug: "has-audio", title: "Has audio", published: "2026-11-30", chars: 5000, audio: "linked", state: "unchanged" },
    { slug: "made-locally", title: "Made locally", published: "2026-11-20", chars: 4000, audio: "local", state: "unchanged" },
    { slug: "broken", title: "Broken", published: "2026-11-10", chars: 0, audio: "none", state: "skipped" },
  ];
  assert.deepEqual(withoutAudio(rows).map((r) => r.slug), ["new-post", "made-locally"]);
  const md = formatCanvas(rows, { keep: ["made-locally"], now: new Date("2026-12-10T18:00:00Z") });
  assert.match(md, /^::: \{\.callout\}\n:headphones: \*\*Tick a box to give that post audio\.\*\*/);
  assert.match(md, /\*\*2 posts without audio\*\*, newest first: 10,000 characters, about 2,200 credits for all\./);
  assert.match(md, /^- \[ \] \[New \\\[beta\\\] \\\*post\\\*\]\(https:\/\/www\.glean\.com\/blog\/new-post\) · 2026-12-01 · 10,000 characters, ~2,200 credits$/m);
  assert.match(md, /^- \[x\] \[Made locally\]\(https:\/\/www\.glean\.com\/blog\/made-locally\) · 2026-11-20 · MP3 already made, no new credits$/m);
  assert.doesNotMatch(md, /has-audio|broken/);
  assert.deepEqual(checkedSlugs(md), ["made-locally"]);
});

test("slack canvas: ticked items are read back; other lines and links are ignored", () => {
  const canvas = [
    "- [x] [A](https://www.glean.com/blog/post-a) · 2026-01-01 · 1 characters",
    "* [X] [B](https://www.glean.com/blog/post-b) · x",
    "- [ ] [C](https://www.glean.com/blog/post-c)",
    "- [x] [Elsewhere](https://example.com/blog/post-d)",
    "Text mentioning - [x] [E](https://www.glean.com/blog/post-e)",
    "- [x] [A again](https://www.glean.com/blog/post-a)",
  ].join("\n");
  assert.deepEqual(checkedSlugs(canvas), ["post-a", "post-b"]);
  assert.deepEqual(checkedSlugs(""), []);
});

test("slack canvas: parse a slack_read_canvas result; split into parts under the size cap", () => {
  const result = {
    canvas_id: "F0CRF50T74J",
    markdown_content: "# Blog posts without audio\n\n* [x] [A](https://www.glean.com/blog/post-a) · 1\n* [ ] [B](https://www.glean.com/blog/post-b) · 2",
    section_id_mapping: { "temp:C:t": "# Blog posts without audio", "temp:C:c": "callout", "temp:C:l": "* [x] ..." },
  };
  const raw = `${JSON.stringify(result)}\nglean_invocation_id: abc`;
  assert.deepEqual(parseCanvasRead(raw), { canvasId: "F0CRF50T74J", ticked: ["post-a"], items: 2, sections: ["temp:C:t", "temp:C:c", "temp:C:l"] });
  assert.throws(() => parseCanvasRead("[Output truncated ...]"), /Not a slack_read_canvas result/);

  const md = Array.from({ length: 300 }, (_, i) => `- [ ] [Post ${i}](https://www.glean.com/blog/post-${i}) · ${"x".repeat(150)}`).join("\n");
  const parts = splitParts(md, 30000);
  assert.ok(parts.length >= 2);
  assert.ok(parts.every((p) => Buffer.byteLength(p) <= 30000));
  assert.equal(parts.join("\n"), md, "parts join back to the same text");
});

test("slack: writeSlackMessage writes, and clears with empty text; the daily file too", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-"));
  const file = writeSlackMessage(dir, "hello");
  assert.equal(file, path.join(dir, SLACK_FILE));
  assert.equal(fs.readFileSync(file, "utf8"), "hello\n");
  writeSlackMessage(dir, "");
  assert.equal(fs.readFileSync(file, "utf8"), "");
  assert.equal(writeSlackMessage(dir, "daily", DAILY_SLACK_FILE), path.join(dir, "slack-daily.md"));
});
