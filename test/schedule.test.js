import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { baseline, runDaily, formatSummary } from "../src/pipeline.js";
import { loadDailySpend, localDay } from "../src/manifest.js";
import { fakeServices, installFetch, item, tempDir, testConfig } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

const later = () => new Date(Date.now() + 60_000).toISOString();
const LINK = "https://assets.glean.com/marketing/Blog%20Audios/post-1-1784938622584.mp3";

test("republished without audio: gets audio once; posts with audio and hand-picked runs are not affected", async () => {
  const cfg = testConfig(tempDir(), { WEBFLOW_WRITEBACK: "true" });
  const state = { items: [item(1), item(2, { audioUrl: LINK })] };
  await withServices(state, async () => {
    await baseline(cfg);
    assert.equal((await runDaily(cfg)).totals.unchanged, 2, "nothing published since the baseline");

    state.items = [item(1, { lastPublished: later() }), item(2, { audioUrl: LINK, lastPublished: later() })];
    const r = await runDaily(cfg);
    assert.equal(r.totals.republished, 1);
    assert.deepEqual(r.results.map((x) => [x.slug, x.kind, x.status]), [["post-1", "republished", "uploaded"]]);
    assert.equal(state.tts.length, 1);
    assert.match(formatSummary(r), /republished without audio 1/);

    // The fake Webflow does not store the link; the manifest still stops a second conversion.
    const again = await runDaily(cfg);
    assert.equal(again.totals.republished, 0);
    assert.equal(state.tts.length, 1);
  });
});

test("AUDIO_FOR_REPUBLISHED=false: republishing without a text change does nothing", async () => {
  const cfg = testConfig(tempDir(), { AUDIO_FOR_REPUBLISHED: "false" });
  const state = { items: [item(1)] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items = [item(1, { lastPublished: later() })];
    const r = await runDaily(cfg);
    assert.equal(r.totals.unchanged, 1);
    assert.equal(state.tts.length, 0);
  });
});

test("daily limits hold across runs; the next day continues", async () => {
  const cfg = testConfig(tempDir(), { MAX_POSTS_PER_DAY: "1" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1), item(2));
    const first = await runDaily(cfg);
    assert.deepEqual(first.results.map((x) => x.status).sort(), ["deferred", "uploaded"]);
    assert.match(first.results.find((x) => x.status === "deferred").reason, /daily limit/);
    assert.equal(loadDailySpend(cfg.dirs.state).posts, 1);

    const second = await runDaily(cfg);
    assert.deepEqual(second.results.map((x) => x.status), ["deferred"]);
    assert.equal(state.tts.length, 1, "same day: no more spend");

    const file = path.join(cfg.dirs.state, "daily-spend.json");
    fs.writeFileSync(file, JSON.stringify({ date: "2000-01-01", posts: 1, chars: 999 }));
    assert.equal(loadDailySpend(cfg.dirs.state).posts, 0, "a new day starts at zero");
    const nextDay = await runDaily(cfg);
    assert.deepEqual(nextDay.results.map((x) => x.status), ["uploaded"]);
    assert.equal(loadDailySpend(cfg.dirs.state).date, localDay());
  });
});

test("hand-picked convert ignores the daily limit but counts toward it", async () => {
  const cfg = testConfig(tempDir(), { MAX_POSTS_PER_DAY: "1" });
  const state = { items: [item(1), item(2)] };
  await withServices(state, async () => {
    await baseline(cfg);
    const r = await runDaily(cfg, { only: ["post-1", "post-2"], force: true });
    assert.deepEqual(r.results.map((x) => x.status), ["uploaded", "uploaded"]);
    assert.equal(loadDailySpend(cfg.dirs.state).posts, 2);
  });
});

test("a run with nothing to do writes no report file; a plan still does", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1)] };
  await withServices(state, async () => {
    await baseline(cfg);
    const idle = await runDaily(cfg);
    assert.equal(idle.reportFile, undefined);
    assert.match(formatSummary(idle), /report: none \(nothing to do\)/);
    assert.equal(fs.existsSync(cfg.dirs.runs) ? fs.readdirSync(cfg.dirs.runs).length : 0, 0);
    const plan = await runDaily(cfg, { dryRun: true });
    assert.ok(fs.existsSync(plan.reportFile));
  });
});
