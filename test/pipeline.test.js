import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { baseline, runDaily, previewSpeech, formatSummary } from "../src/pipeline.js";
import { loadManifest } from "../src/manifest.js";
import { dueForReview } from "../src/review.js";
import { fakeServices, hostOf, installFetch, item, PREFIX, tempDir, testConfig, writeDictionary } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

/** Every storage call must stay inside the folder, and nothing may DELETE. */
function assertSafeCalls(calls) {
  for (const c of calls) {
    assert.notEqual(c.method, "DELETE", c.url);
    if (hostOf(c) === "storage.googleapis.com") {
      assert.ok(c.url.includes("/b/glean-assets/"), c.url);
      if (c.method === "POST") assert.ok(c.url.endsWith("ifGenerationMatch=0"), c.url);
      if (c.method === "GET") assert.ok(decodeURIComponent(c.url).includes(`/o/${PREFIX}`), c.url);
      assert.ok(["GET", "POST"].includes(c.method), c.url);
    }
  }
}

test("AUTO_BASELINE=false: refuses to run before a baseline exists", async () => {
  const cfg = testConfig(tempDir(), { AUTO_BASELINE: "false" });
  await withServices({ items: [item(1)] }, async (net) => {
    await assert.rejects(runDaily(cfg), /No baseline/);
    assert.equal(net.calls.length, 0);
  });
});

test("no state: the first run records live posts as done; only recent posts without audio stay due", async () => {
  const cfg = testConfig(tempDir(), { AUTO_CONVERT_MAX_AGE_DAYS: "7" });
  const linked = "https://assets.glean.com/marketing/Blog%20Audios/post-2-abc.mp3";
  const now = new Date().toISOString();
  const state = {
    items: [
      // Old, no audio, republished just now (a bulk republish): recorded as done.
      item(1, { publishedOn: "2020-01-01T00:00:00.000Z", lastPublished: now }),
      item(2, { publishedOn: "2020-01-02T00:00:00.000Z", audioUrl: linked }), // has audio: done
      item(3, { publishedOn: new Date(Date.now() - 60 * 60 * 1000).toISOString() }), // published 1 hour ago, no audio: due
    ],
  };
  await withServices(state, async () => {
    // review (automation step 1) and plan show what the automatic baseline leaves due, and save nothing.
    assert.deepEqual((await dueForReview(cfg)).map((d) => d.slug), ["post-3"]);
    const plan = await runDaily(cfg, { dryRun: true });
    assert.equal(plan.autoBaseline.recorded, 2);
    assert.equal(plan.totals.wouldConvert, 1);
    assert.match(formatSummary(plan), /BASELINE: no state found, so the next run records 2 of 3 live posts as done/);
    assert.equal(loadManifest(cfg.dirs.state), null);
    assert.equal(state.tts.length, 0);

    const run = await runDaily(cfg);
    assert.deepEqual(run.autoBaseline, { livePosts: 3, recorded: 2, keptConverted: 0, leftForDaily: 1, skipped: 0, windowDays: 7 });
    assert.equal(run.totals.uploaded, 1);
    assert.equal(state.tts.length, 1, "only the recent post is voiced");
    assert.match(formatSummary(run), /BASELINE: no state found, so recorded 2 of 3 live posts as done .*1 without audio published in the last 7 days stay due/);
    assert.ok(loadManifest(cfg.dirs.state).baselineAt);
    assert.ok(run.reportFile, "the automatic baseline is reported in a run file");

    const again = await runDaily(cfg);
    assert.equal(again.autoBaseline, undefined);
    assert.equal(again.totals.unchanged, 3);
    assert.equal(state.tts.length, 1);
  });
});

test("baseline reads Webflow only and records live posts", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1), item(2), item(3, { draft: true }), item(4, { html: "<p>Hi.</p>" })] };
  await withServices(state, async (net) => {
    const r = await baseline(cfg);
    assert.equal(r.livePosts, 3);
    assert.equal(r.recorded, 2);
    assert.equal(r.skipped.length, 1);
    assert.ok(net.calls.every((c) => hostOf(c) === "api.webflow.com" && c.method === "GET"));
    await assert.rejects(baseline(cfg), /already exists/);
  });
});

test("run converts only new and changed posts, uploads create-only", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1), item(2)] };
  await withServices(state, async (net) => {
    await baseline(cfg);
    state.items[1] = item(2, { html: "<h2>Updated</h2><p>" + "This post was rewritten with new information. ".repeat(4) + "</p>" });
    state.items.push(item(3));

    const report = await runDaily(cfg);
    const bySlug = Object.fromEntries(report.results.map((r) => [r.slug, r]));
    assert.equal(report.totals.unchanged, 1);
    assert.equal(bySlug["post-2"].kind, "changed");
    assert.equal(bySlug["post-2"].status, "uploaded");
    assert.equal(bySlug["post-3"].kind, "new");
    assert.equal(bySlug["post-3"].status, "uploaded");
    assert.equal(bySlug["post-1"], undefined);
    assert.equal(state.tts.length, 2);
    assert.equal(state.bucket.size, 2);
    for (const name of state.bucket.keys()) assert.match(name, /^marketing\/Blog Audios\/post-[23]-[0-9a-f]{12}\.mp3$/);
    assert.equal(state.patches.length, 0, "writeback is off by default");
    assertSafeCalls(net.calls);

    const manifest = loadManifest(cfg.dirs.state);
    assert.equal(manifest.items[item(2).id].status, "uploaded");
    assert.ok(manifest.items[item(2).id].previous, "keeps the previous hash");
    assert.ok(fs.existsSync(report.reportFile));

    // Next run: nothing changed, nothing spent.
    const again = await runDaily(cfg);
    assert.equal(again.totals.unchanged, 3);
    assert.equal(again.results.length, 0);
    assert.equal(state.tts.length, 2);
  });
});

test("formatting-only edits spend nothing", async () => {
  const cfg = testConfig(tempDir());
  const text = "Glean connects every app your company uses so answers are easy to find. ".repeat(3);
  const state = { items: [item(1, { html: `<p>${text}</p>` })] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items[0] = item(1, { html: `<p><em>${text.slice(0, 5)}</em>${text.slice(5)}</p><figure><img src="a.png"></figure>` });
    const report = await runDaily(cfg);
    assert.equal(report.totals.unchanged, 1);
    assert.equal(state.tts.length, 0);
  });
});

test("run limits defer extra posts to the next run, newest first", async () => {
  const cfg = testConfig(tempDir(), { MAX_POSTS_PER_RUN: "1" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(5), item(9));
    const first = await runDaily(cfg);
    assert.deepEqual(first.results.map((r) => [r.slug, r.status]), [["post-9", "uploaded"], ["post-5", "deferred"]]);
    const second = await runDaily(cfg);
    assert.deepEqual(second.results.map((r) => [r.slug, r.status]), [["post-5", "uploaded"]]);
  });
});

test("the report lists live posts still without audio after the run, newest first", async () => {
  const cfg = testConfig(tempDir(), { MAX_POSTS_PER_RUN: "1" });
  const linked = "https://assets.glean.com/marketing/Blog%20Audios/post-2-abc.mp3";
  const state = { items: [item(1), item(2, { audioUrl: linked })] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(5), item(9));
    const report = await runDaily(cfg);
    assert.deepEqual(report.results.map((r) => [r.slug, r.status]), [["post-9", "uploaded"], ["post-5", "deferred"]]);
    // post-9 got audio in this run, post-2 already had it.
    assert.deepEqual(report.withoutAudio.map((r) => [r.slug, r.published.slice(0, 10), r.audio]), [
      ["post-5", "2026-11-05", "none"],
      ["post-1", "2026-11-01", "none"],
    ]);
    assert.ok(report.withoutAudio.every((r) => r.title && r.chars > 0));
    // Hand-picked conversions list every live post too, not only the picked ones.
    const picked = await runDaily(cfg, { only: ["post-5"] });
    assert.deepEqual(picked.withoutAudio.map((r) => r.slug), ["post-1"]);
  });
});

test("dry run: no ElevenLabs, no bucket, no state change", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [] };
  await withServices(state, async (net) => {
    await baseline(cfg);
    const before = fs.readFileSync(path.join(cfg.dirs.state, "manifest.json"), "utf8");
    state.items.push(item(1));
    const report = await runDaily(cfg, { dryRun: true });
    assert.equal(report.results[0].status, "would-convert");
    assert.ok(report.totals.charsBudgetUsed > 0);
    assert.ok(net.calls.every((c) => hostOf(c) === "api.webflow.com" && c.method === "GET"));
    assert.equal(fs.readFileSync(path.join(cfg.dirs.state, "manifest.json"), "utf8"), before);
  });
});

test("MP3 already in the bucket: no ElevenLabs call", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1));
    const plan = await runDaily(cfg, { dryRun: true });
    state.bucket.set(plan.results[0].object, Buffer.from("existing"));
    const report = await runDaily(cfg);
    assert.equal(report.results[0].status, "already-in-bucket");
    assert.equal(state.tts.length, 0);
    assert.equal(state.bucket.get(plan.results[0].object).toString(), "existing");
  });
});

test("failed upload keeps the MP3; next run uploads it without paying again", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [], failUploads: 1 };
  await withServices(state, async (net) => {
    await baseline(cfg);
    state.items.push(item(1));
    const first = await runDaily(cfg);
    assert.equal(first.results[0].status, "failed");
    assert.equal(state.tts.length, 1);
    assert.equal(fs.readdirSync(cfg.dirs.out).length, 1);

    const second = await runDaily(cfg);
    assert.equal(second.results[0].status, "uploaded");
    assert.equal(second.results[0].reusedLocalMp3, true);
    assert.equal(state.tts.length, 1, "no second ElevenLabs call");
    assertSafeCalls(net.calls);
  });
});

test("too-long posts are skipped before any spend", async () => {
  const cfg = testConfig(tempDir(), { MAX_POST_CHARS: "100" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1));
    const report = await runDaily(cfg);
    assert.equal(report.results[0].status, "skipped");
    assert.equal(state.tts.length, 0);
  });
});

test("writeback on: sets only the audio field to the public URL", async () => {
  const cfg = testConfig(tempDir(), { WEBFLOW_WRITEBACK: "true" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1));
    const report = await runDaily(cfg);
    assert.equal(report.results[0].webflowUpdated, true);
    assert.equal(state.patches.length, 1);
    const url = state.patches[0].body.fieldData["testing-audio-link"];
    assert.match(url, /^https:\/\/assets\.glean\.com\/marketing\/Blog%20Audios\/post-1-[0-9a-f]{12}\.mp3$/);
    assert.deepEqual(Object.keys(state.patches[0].body.fieldData), ["testing-audio-link"]);
  });
});

test("edited old post with audio: new MP3 and the Audio Link is replaced; republish without text change does nothing", async () => {
  const cfg = testConfig(tempDir(), { WEBFLOW_WRITEBACK: "true" });
  const oldLink = "https://assets.glean.com/marketing/Blog%20Audios/post-1-1784938622584.mp3";
  const state = { items: [item(1, { audioUrl: oldLink })] };
  await withServices(state, async (net) => {
    await baseline(cfg);

    state.items[0] = item(1, { audioUrl: oldLink, lastPublished: "2026-12-09T00:00:00.000Z" });
    const republished = await runDaily(cfg);
    assert.equal(republished.totals.unchanged, 1);
    assert.equal(state.tts.length, 0);

    const edited = `<h2>Updated</h2><p>${"This paragraph was rewritten with new facts for readers. ".repeat(4)}</p>`;
    state.items[0] = item(1, { audioUrl: oldLink, html: edited });
    const run = await runDaily(cfg);
    assert.equal(run.totals.changed, 1);
    assert.equal(run.results[0].status, "uploaded");
    assert.equal(state.tts.length, 1);
    const newLink = state.patches[0].body.fieldData["testing-audio-link"];
    assert.notEqual(newLink, oldLink);
    assert.match(newLink, /^https:\/\/assets\.glean\.com\/marketing\/Blog%20Audios\/post-1-[0-9a-f]{12}\.mp3$/);
    assert.ok(net.calls.every((c) => c.method !== "DELETE"), "old MP3 is never deleted");
  });
});

test("writeback: a live write that did not apply is published, only if nothing else is unpublished", async () => {
  const cfg = testConfig(tempDir(), { WEBFLOW_WRITEBACK: "true" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1), item(2));
    const [id1, id2] = state.items.map((i) => i.id);
    state.liveLag = new Set([id1, id2]);
    state.stagedEdits = { [id2]: { name: "Edited title, not published yet" } };
    const r = await runDaily(cfg);
    const by = Object.fromEntries(r.results.map((x) => [x.id, x]));
    assert.equal(by[id1].webflowUpdated, true);
    assert.equal(by[id1].webflowPublished, true);
    assert.equal(by[id2].webflowUpdated, false);
    assert.match(by[id2].webflowError, /other unpublished edits \(name\)/);
    assert.deepEqual(state.publishes, [[id1]], "never publishes someone else's edits");
    const text = formatSummary(r);
    assert.match(text, /WEBFLOW LINK NOT LIVE/);
    assert.match(text, /WEBFLOW: 1 post\(s\) uploaded but the Audio Link is not live/);
  });
});

const saasPost = (n) =>
  item(n, { html: `<h2>Why SaaS</h2><p>${"Our SaaS platform connects every app your team uses. ".repeat(3)}</p>` });

test("pronunciations: ElevenLabs gets the spoken form; report lists replacements", async () => {
  const dir = tempDir();
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: writeDictionary(dir, [{ term: "SaaS", say: "sass" }]) });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(saasPost(1));
    const report = await runDaily(cfg);
    assert.equal(report.results[0].status, "uploaded");
    assert.deepEqual(report.results[0].pronunciations, { SaaS: 4 });
    assert.match(state.tts[0], /Why sass\./);
    assert.doesNotMatch(state.tts[0], /SaaS/);
  });
});

test("dictionary edits do not re-voice existing audio by default", async () => {
  const dir = tempDir();
  const file = writeDictionary(dir, []);
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: file });
  const state = { items: [saasPost(1), item(2)] };
  await withServices(state, async () => {
    await baseline(cfg);
    fs.writeFileSync(file, JSON.stringify({ terms: [{ term: "SaaS", say: "sass" }] }));
    const plan = await runDaily(cfg, { dryRun: true });
    assert.equal(plan.totals.unchanged, 2);
    assert.equal(plan.results.length, 0);
  });
});

test("REVOICE_ON_DICTIONARY_CHANGE=true: an entry re-voices only posts that contain the term", async () => {
  const dir = tempDir();
  const file = writeDictionary(dir, []);
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: file, REVOICE_ON_DICTIONARY_CHANGE: "true" });
  const state = { items: [saasPost(1), item(2)] };
  await withServices(state, async () => {
    await baseline(cfg);
    fs.writeFileSync(file, JSON.stringify({ terms: [{ term: "SaaS", say: "sass" }] }));
    const plan = await runDaily(cfg, { dryRun: true });
    assert.equal(plan.totals.unchanged, 1);
    assert.deepEqual(plan.results.map((r) => [r.slug, r.kind, r.status]), [["post-1", "changed", "would-convert"]]);
  });
});

test("a broken dictionary stops the run before any network call", async () => {
  const dir = tempDir();
  const file = writeDictionary(dir, []);
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: file });
  await withServices({ items: [item(1)] }, async (net) => {
    await baseline(cfg);
    fs.writeFileSync(file, JSON.stringify({ terms: [{ term: "SaaS" }] }));
    const before = net.calls.length;
    await assert.rejects(runDaily(cfg), /Pronunciation dictionary problems/);
    assert.equal(net.calls.length, before);
  });
});

test("say: preview MP3 is saved locally, never uploaded", async () => {
  const dir = tempDir();
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: writeDictionary(dir, [{ term: "SaaS", say: "sass" }]) });
  const state = { items: [] };
  await withServices(state, async (net) => {
    const r = await previewSpeech(cfg, "Our  SaaS app");
    assert.equal(r.spoken, "Our sass app");
    assert.deepEqual(state.tts, ["Our sass app"]);
    assert.ok(fs.existsSync(r.file));
    assert.equal(path.dirname(r.file), path.join(cfg.dirs.out, "previews"));
    assert.ok(net.calls.every((c) => hostOf(c) === "api.elevenlabs.io"));
    await assert.rejects(previewSpeech(cfg, "x".repeat(501)), /limited to 500/);
    assert.equal(state.tts.length, 1);
  });
});

// START: ElevenLabs phoneme dictionary in runs
const tomatoPost = (n) => item(n, { html: `<p>${"Every tomato in this enterprise search garden grows fast. ".repeat(3)}</p>` });
const phonemeCfg = (dir, terms = [{ term: "tomato", ipa: "/təˈmeɪtoʊ/", matchCase: false }]) =>
  testConfig(dir, { ELEVENLABS_MODEL_ID: "eleven_v3", PRONUNCIATIONS_FILE: writeDictionary(dir, terms) });

test("phoneme entries: dictionary is created once and pinned on every TTS request", async () => {
  const cfg = phonemeCfg(tempDir());
  const state = { items: [] };
  await withServices(state, async (net) => {
    await baseline(cfg);
    state.items.push(tomatoPost(1), tomatoPost(2));
    const report = await runDaily(cfg);
    assert.deepEqual(report.results.map((r) => r.status), ["uploaded", "uploaded"]);
    assert.equal(state.dictCalls.filter((c) => c === "POST /add-from-rules").length, 1);
    assert.equal(state.ttsBodies.length, 2);
    for (const body of state.ttsBodies) {
      assert.deepEqual(body.pronunciation_dictionary_locators, [{ pronunciation_dictionary_id: "dict1", version_id: "dict1-v1" }]);
      assert.match(body.text, /tomato/, "text keeps the written word; ElevenLabs applies the phoneme");
    }
    assert.equal(report.elevenDictionary.status, "created");
    assert.deepEqual(report.results[0].pronunciations, { tomato: 3 });
    assertSafeCalls(net.calls);
  });
});

test("plan never contacts ElevenLabs, even when the dictionary needs a sync", async () => {
  const cfg = phonemeCfg(tempDir());
  const state = { items: [] };
  await withServices(state, async (net) => {
    await baseline(cfg);
    state.items.push(tomatoPost(1));
    const plan = await runDaily(cfg, { dryRun: true });
    assert.equal(plan.elevenDictionary.status, "needs-sync");
    assert.ok(net.calls.every((c) => hostOf(c) === "api.webflow.com"));
  });
});

test("dictionary sync failure: nothing is voiced, posts are retried next run", async () => {
  const cfg = phonemeCfg(tempDir());
  const state = { items: [], failDictionary: true };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(tomatoPost(1), tomatoPost(2));
    const report = await runDaily(cfg);
    assert.deepEqual(report.results.map((r) => r.status), ["failed", "failed"]);
    assert.match(report.results[0].error, /dictionary sync failed/);
    assert.equal(state.tts.length, 0, "no credits spent");
    assert.equal(state.dictCalls.length, 1, "sync attempted once per run");
    assert.equal(report.elevenDictionary.status, "sync-failed");

    state.failDictionary = false;
    const next = await runDaily(cfg);
    assert.deepEqual(next.results.map((r) => r.status), ["uploaded", "uploaded"]);
  });
});

test("no phoneme entries: no dictionary calls and no locator", async () => {
  const dir = tempDir();
  const cfg = testConfig(dir, { ELEVENLABS_MODEL_ID: "eleven_v3", PRONUNCIATIONS_FILE: writeDictionary(dir, [{ term: "SaaS", say: "sass" }]) });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(saasPost(1));
    await runDaily(cfg);
    assert.equal(state.dictCalls.length, 0);
    assert.equal(state.ttsBodies[0].pronunciation_dictionary_locators, undefined);
  });
});

test("say: attaches the dictionary only when a phoneme term is in the phrase", async () => {
  const cfg = phonemeCfg(tempDir());
  const state = { items: [] };
  await withServices(state, async () => {
    await previewSpeech(cfg, "Plain words only");
    assert.equal(state.dictCalls.length, 0);
    assert.equal(state.ttsBodies[0].pronunciation_dictionary_locators, undefined);
    const r = await previewSpeech(cfg, "A ripe Tomato");
    assert.deepEqual(r.hits, { tomato: 1 });
    assert.deepEqual(state.ttsBodies[1].pronunciation_dictionary_locators, [{ pronunciation_dictionary_id: "dict1", version_id: "dict1-v1" }]);
  });
});
// END: ElevenLabs phoneme dictionary in runs

test("convert one post even if unchanged; refuses unknown posts", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [item(1), item(2)] };
  await withServices(state, async () => {
    await baseline(cfg);
    const report = await runDaily(cfg, { only: ["post-2"], force: true });
    assert.deepEqual(report.results.map((r) => [r.slug, r.status]), [["post-2", "uploaded"]]);
    await assert.rejects(runDaily(cfg, { only: ["nope"], force: true }), /No live post matches/);
  });
});
