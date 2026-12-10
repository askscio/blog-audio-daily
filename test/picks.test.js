import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { baseline, runDaily, inventory, formatSummary } from "../src/pipeline.js";
import { loadManifest } from "../src/manifest.js";
import { normalizeTarget, parseTargets } from "../src/targets.js";
import { fakeServices, hostOf, installFetch, item, tempDir, testConfig } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

const pick = (cfg, only, extra = {}) => runDaily(cfg, { only, force: true, allowNoBaseline: true, ...extra });

test("targets: slugs, blog URLs and @file lists", () => {
  assert.equal(normalizeTarget("https://www.glean.com/blog/my-post/"), "my-post");
  assert.equal(normalizeTarget("https://www.glean.com/blog/my-post?utm_source=x#top"), "my-post");
  assert.equal(normalizeTarget(" my-post "), "my-post");
  const files = { "picks.txt": "post-2\n# a comment\n\nhttps://www.glean.com/blog/post-3  # third\n" };
  assert.deepEqual(parseTargets(["post-1", "@picks.txt", "post-1"], (f) => files[f]), ["post-1", "post-2", "post-3"]);
});

test("convert picks: runs in the given order", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1), item(2), item(3)] };
  await withServices(state, async () => {
    await baseline(cfg);
    const r = await pick(cfg, ["post-3", "post-1"]);
    assert.deepEqual(r.results.map((x) => [x.slug, x.status]), [["post-3", "uploaded"], ["post-1", "uploaded"]]);
  });
});

test("convert picks: --no-limit (Slack) converts past the per-run limit; normal picks stop at it", async () => {
  const items = Array.from({ length: 7 }, (_, i) => item(i + 1));
  const slugs = items.map((_, i) => `post-${i + 1}`);
  const cfg = testConfig(tempDir(), { MAX_POSTS_PER_RUN: "5" });
  await withServices({ items }, async () => {
    await baseline(cfg);
    const limited = await pick(cfg, slugs, { dryRun: true });
    assert.equal(limited.results.filter((x) => x.status === "would-convert").length, 5);
    assert.equal(limited.results.filter((x) => x.status === "deferred").length, 2);
    const all = await pick(cfg, slugs, { noRunLimit: true });
    assert.deepEqual(all.results.map((x) => x.status), Array(7).fill("uploaded"));
  });
  const daily = testConfig(tempDir(), { MAX_POSTS_PER_RUN: "2" });
  const later = { items: [item(1)] };
  await withServices(later, async () => {
    await baseline(daily);
    later.items.push(item(2), item(3), item(4));
    const r = await runDaily(daily, { noRunLimit: true });
    const count = (s) => r.results.filter((x) => x.status === s).length;
    assert.deepEqual([count("uploaded"), count("deferred")], [2, 1], "the scheduled run keeps its run limit");
  });
});

test("convert picks: one unknown target stops everything before any spend", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1), item(2)] };
  await withServices(state, async () => {
    await assert.rejects(pick(cfg, ["post-2", "no-such-post"]), /No live post matches: no-such-post \(nothing was converted\)/);
    assert.equal(state.tts.length, 0);
    assert.equal(state.bucket.size, 0);
  });
});

test("convert --local: MP3 in out/ only; later convert uploads it without paying again", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1)] };
  await withServices(state, async (net) => {
    const local = await pick(cfg, ["post-1"], { localOnly: true });
    assert.equal(local.results[0].status, "saved-locally");
    assert.ok(fs.existsSync(local.results[0].file));
    assert.ok(net.calls.every((c) => hostOf(c) !== "storage.googleapis.com"), "no bucket calls");
    assert.equal(loadManifest(cfg.dirs.state), null, "no state change");
    assert.equal(state.tts.length, 1);
    assert.match(formatSummary(local), /^LOCAL/);

    const again = await pick(cfg, ["post-1"], { localOnly: true });
    assert.equal(again.results[0].status, "local-exists");
    assert.equal(state.tts.length, 1);

    const plan = await pick(cfg, ["post-1"], { dryRun: true });
    assert.equal(plan.results[0].status, "would-reuse-local");
    assert.equal(plan.totals.charsBudgetUsed, 0);

    const real = await pick(cfg, ["post-1"]);
    assert.equal(real.results[0].status, "uploaded");
    assert.equal(real.results[0].reusedLocalMp3, true);
    assert.equal(state.tts.length, 1, "no second ElevenLabs call");
    assert.equal(state.bucket.size, 1);
  });
});

test("automatic baseline keeps posts converted by hand before it", async () => {
  const cfg = testConfig(tempDir(), { AUTO_CONVERT_MAX_AGE_DAYS: "7" });
  const state = { items: [item(1, { publishedOn: "2020-01-01T00:00:00.000Z" }), item(2, { publishedOn: "2020-01-02T00:00:00.000Z" })] };
  await withServices(state, async () => {
    await pick(cfg, ["post-1"]);
    const daily = await runDaily(cfg);
    assert.equal(daily.autoBaseline.keptConverted, 1);
    assert.equal(daily.totals.unchanged, 2);
    assert.equal(loadManifest(cfg.dirs.state).items[item(1).id].status, "uploaded");
    assert.equal(state.tts.length, 1, "nothing voiced again");
  });
});

test("convert before the baseline: baseline keeps those posts; with AUTO_BASELINE=false the daily run needs it", async () => {
  const cfg = testConfig(tempDir(), { AUTO_BASELINE: "false" });
  const state = { items: [item(1), item(2)] };
  await withServices(state, async () => {
    await pick(cfg, ["post-1"]);
    await assert.rejects(runDaily(cfg), /No baseline/);
    const b = await baseline(cfg);
    assert.equal(b.keptConverted, 1);
    assert.equal(b.recorded, 2);
    assert.equal(loadManifest(cfg.dirs.state).items[item(1).id].status, "uploaded");
    const daily = await runDaily(cfg);
    assert.equal(daily.totals.unchanged, 2);
    await assert.rejects(baseline(cfg), /already exists/);
  });
});

test("baseline --with-audio-only: posts without audio are left for the daily run", async () => {
  const cfg = testConfig(tempDir());
  const linked = "https://assets.glean.com/marketing/Blog%20Audios/1700000000000.mp3";
  const state = { items: [item(1, { audioUrl: linked }), item(2)] };
  await withServices(state, async () => {
    const b = await baseline(cfg, { withAudioOnly: true });
    assert.equal(b.recorded, 1);
    assert.equal(b.leftForDaily, 1);
    const plan = await runDaily(cfg, { dryRun: true });
    assert.deepEqual(plan.results.map((r) => [r.slug, r.kind, r.status]), [["post-2", "new", "would-convert"]]);
  });
});

test("inventory: audio status per post, totals, search", async () => {
  const cfg = testConfig(tempDir());
  const state = {
    items: [
      item(1, { audioUrl: "https://assets.glean.com/marketing/Blog%20Audios/1700000000000.mp3" }),
      item(2, { audioUrl: "https://storage.googleapis.com/glean-web-assets-upload-test/x.mp3" }),
      item(3),
      item(4),
      item(5),
      item(6, { html: "<p>Too short.</p>" }),
      item(7, { audioUrl: "https://storage.googleapis.com/glean-assets/marketing/Blog%20Audios/1700000000001.mp3" }),
    ],
  };
  await withServices(state, async (net) => {
    await pick(cfg, ["post-4"], { localOnly: true });
    await pick(cfg, ["post-5"]);
    const calls = net.calls.length;
    const { rows, totals } = await inventory(cfg);
    const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
    assert.equal(bySlug["post-1"].audio, "linked");
    assert.equal(bySlug["post-2"].audio, "other-link");
    assert.equal(bySlug["post-3"].audio, "none");
    assert.equal(bySlug["post-4"].audio, "local");
    assert.equal(bySlug["post-5"].audio, "uploaded");
    assert.equal(bySlug["post-6"].state, "skipped");
    assert.equal(bySlug["post-7"].audio, "linked", "direct storage.googleapis.com link to the folder");
    assert.equal(totals.linked, 2);
    assert.deepEqual(rows.map((r) => r.slug).slice(0, 2), ["post-7", "post-6"], "newest first");
    assert.equal(totals.missingChars, bySlug["post-3"].chars + bySlug["post-4"].chars);
    assert.ok(net.calls.slice(calls).every((c) => hostOf(c) === "api.webflow.com" && c.method === "GET"), "Webflow read only");

    const found = await inventory(cfg, { search: ["POST 3"] });
    assert.deepEqual(found.rows.map((r) => r.slug), ["post-3"]);
  });
});

test("summary lists at most 20 posts per status", () => {
  const results = Array.from({ length: 25 }, (_, i) => ({ slug: `p${i}`, status: "deferred", reason: "run limit" }));
  const report = {
    startedAt: "2026-12-07T00:00:00.000Z",
    dryRun: true,
    totals: { livePosts: 25, unchanged: 0, changed: 0, new: 25, wouldConvert: 0, charsBudgetUsed: 0, alreadyInBucket: 0, deferred: 25, skipped: 0 },
    results,
  };
  const out = formatSummary(report);
  assert.equal(out.split("\n").filter((l) => l.includes("[deferred] p")).length, 20);
  assert.match(out, /\.\.\. 5 more \[deferred\]/);
});
