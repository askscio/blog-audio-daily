import { test } from "node:test";
import assert from "node:assert/strict";
import { baseline, runDaily, formatSummary, notEligibleReason } from "../src/pipeline.js";
import { loadManifest } from "../src/manifest.js";
import { dueForReview } from "../src/review.js";
import { fakeServices, installFetch, item, tempDir, testConfig } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

const DAY = 24 * 60 * 60 * 1000;
const OLD = "2024-09-17T00:00:00.000Z";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();
const LINK = "https://assets.glean.com/marketing/Blog%20Audios/post-1-1784938622584.mp3";
const rewritten = `<h2>Updated</h2><p>${"This paragraph was rewritten with different words for the audio. ".repeat(6)}</p>`;

test("bulk (re)publish of old posts: no word check, no audio, each counted once", async () => {
  const cfg = testConfig(tempDir(), { AUTO_CONVERT_MAX_AGE_DAYS: "7", REVIEW_BEFORE_CONVERT: "true" });
  const state = { items: [item(1, { publishedOn: OLD }), item(2, { publishedOn: OLD, audioUrl: LINK })] };
  await withServices(state, async () => {
    await baseline(cfg);
    // Someone bulk-publishes old items, and a real new post goes out at the same time.
    await sleep(5);
    const published = new Date().toISOString();
    await sleep(5);
    state.items = [
      item(1, { publishedOn: OLD, lastPublished: published }), // republished, no audio
      item(2, { publishedOn: OLD, audioUrl: LINK, lastPublished: published }), // republished, has audio
      item(3, { publishedOn: OLD, lastPublished: published }), // an old post published for the first time
      item(4, { publishedOn: daysAgo(1), lastPublished: published }), // new post
    ];

    assert.deepEqual((await dueForReview(cfg)).map((d) => d.slug), ["post-4"], "words are checked only for the new post");

    const plan = await runDaily(cfg, { dryRun: true });
    assert.equal(plan.totals.notEligible, 2);
    assert.deepEqual(plan.results.map((r) => [r.slug, r.status]), [["post-4", "needs-review"]]);
    assert.match(formatSummary(plan), /old posts not converted 2 \(.*more than 7 days ago.*would be recorded as done/);

    const run = await runDaily(cfg);
    assert.deepEqual(run.notEligible.map((r) => [r.slug, r.kind]).sort(), [["post-1", "republished"], ["post-3", "new"]]);
    assert.match(run.notEligible[0].reason, /^published 2024-09-17, more than 7 days ago$/);
    assert.equal(state.tts.length, 0);
    assert.equal(loadManifest(cfg.dirs.state).items[state.items[2].id].status, "not-eligible");
    assert.ok(run.reportFile);

    const again = await runDaily(cfg);
    assert.equal(again.totals.notEligible, 0, "recorded: not counted again until the next republish");
    assert.deepEqual(again.results.map((r) => [r.slug, r.status]), [["post-4", "needs-review"]]);
  });
});

test("text changed: re-voiced if the post has audio (any age); an old post without audio is not", async () => {
  const cfg = testConfig(tempDir(), { AUTO_CONVERT_MAX_AGE_DAYS: "7" });
  const state = { items: [item(1, { publishedOn: OLD, audioUrl: LINK }), item(2, { publishedOn: OLD })] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items = [item(1, { publishedOn: OLD, audioUrl: LINK, html: rewritten }), item(2, { publishedOn: OLD, html: rewritten })];
    const r = await runDaily(cfg);
    assert.deepEqual(r.results.map((x) => [x.slug, x.kind, x.status]), [["post-1", "changed", "uploaded"]]);
    assert.deepEqual(r.notEligible.map((x) => [x.slug, x.kind]), [["post-2", "changed"]]);
    assert.equal(state.tts.length, 1);
  });
});

test("recent posts qualify; hand-picked old posts always convert", async () => {
  const cfg = testConfig(tempDir(), { AUTO_CONVERT_MAX_AGE_DAYS: "7" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items = [item(1, { publishedOn: daysAgo(6) }), item(2, { publishedOn: daysAgo(8) })];
    const r = await runDaily(cfg);
    assert.deepEqual(r.results.map((x) => [x.slug, x.status]), [["post-1", "uploaded"]]);
    assert.equal(r.totals.notEligible, 1);

    const picked = await runDaily(cfg, { only: ["post-2"], force: true });
    assert.deepEqual(picked.results.map((x) => [x.slug, x.kind, x.status]), [["post-2", "forced", "uploaded"]]);
    assert.equal(state.tts.length, 2);
  });
});

test("notEligibleReason: missing publication date does not qualify; forced always does", () => {
  const cfg = { autoConvertMaxAgeDays: 7 };
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const a = (publishedOn, extra = {}) => ({ id: "x", publishedOn, ...extra });
  assert.equal(notEligibleReason(cfg, a("2026-12-02T00:00:00.000Z"), "new", null, now), null);
  assert.equal(notEligibleReason(cfg, a("2026-11-30T00:00:00.000Z"), "new", null, now), "published 2026-11-30, more than 7 days ago");
  assert.equal(notEligibleReason(cfg, a(null), "republished", null, now), "no publication date");
  assert.equal(notEligibleReason(cfg, a(null), "forced", null, now), null);
  assert.equal(notEligibleReason(cfg, a(OLD, { audioUrl: LINK }), "changed", null, now), null);
  const uploaded = { items: { x: { status: "uploaded" } } };
  assert.equal(notEligibleReason(cfg, a(OLD), "changed", uploaded, now), null, "uploaded by this job counts as audio");
  assert.match(notEligibleReason(cfg, a(OLD), "changed", null, now), /more than 7 days ago/);
});
