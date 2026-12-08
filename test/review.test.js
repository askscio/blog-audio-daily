import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { baseline, runDaily, formatSummary } from "../src/pipeline.js";
import { dueForReview, markReviewed } from "../src/review.js";
import { addEntries, markOk } from "../src/dictionary-edit.js";
import { loadManifest, saveManifest } from "../src/manifest.js";
import { fakeServices, installFetch, item, tempDir, testConfig, writeDictionary } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

const saas = (n, extra = "") =>
  item(n, { html: `<h2>Why SaaS</h2><p>${"Our SaaS platform connects every app your team uses. ".repeat(3)}${extra}</p>` });

function setup(extra = {}) {
  const dir = tempDir();
  const file = writeDictionary(dir, []);
  const cfg = testConfig(dir, { PRONUNCIATIONS_FILE: file, REVIEW_BEFORE_CONVERT: "true", ...extra });
  return { cfg, file };
}

test("review gate: a due post waits until its words are handled and the review is recorded", async () => {
  const { cfg, file } = setup();
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(saas(1));

    const held = await runDaily(cfg);
    assert.deepEqual(held.results.map((r) => [r.slug, r.status]), [["post-1", "needs-review"]]);
    assert.equal(state.tts.length, 0, "nothing is spent while waiting");
    assert.match(formatSummary(held), /held for pronunciation review 1/);

    const due = await dueForReview(cfg);
    assert.deepEqual(due.map((d) => [d.slug, d.kind, d.pendingTerms.map((t) => t.term)]), [["post-1", "new", ["SaaS"]]]);
    assert.match(due[0].text, /Our SaaS platform/);

    // Only the unusual word gets an entry; the review records what was left as written.
    addEntries(file, [{ term: "SaaS", say: "sass", note: "added by test" }]);
    assert.deepEqual((await markReviewed(cfg, ["post-1"])).map((r) => [r.status, r.saidAsWritten]), [["reviewed", []]]);
    assert.equal((await dueForReview(cfg)).length, 0);

    const run = await runDaily(cfg);
    assert.deepEqual(run.results.map((r) => r.status), ["uploaded"]);
    assert.match(state.tts[0], /sass platform/);
  });
});

test("review gate: an edit after the review needs a new review; convert --no-review skips the gate", async () => {
  const { cfg, file } = setup();
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(saas(1));
    const [r] = await markReviewed(cfg, ["post-1"]);
    assert.deepEqual([r.status, r.saidAsWritten], ["reviewed", ["SaaS"]], "no entry needed: still reviewed");
    state.items[0] = saas(1, "Now with more connectors.");
    assert.equal((await runDaily(cfg, { dryRun: true })).results[0].status, "needs-review");

    const forced = await runDaily(cfg, { only: ["post-1"], force: true, skipReview: true });
    assert.deepEqual(forced.results.map((r) => r.status), ["uploaded"]);
  });
});

test("dictionary add/ok: add-only, validated, refuses duplicates, keeps one line per entry", () => {
  const { cfg, file } = setup();
  const opts = { modelId: cfg.eleven.modelId };
  addEntries(file, [{ term: "Okta", ipa: "/ˈɒktə/", say: "octa" }], opts);
  assert.throws(() => addEntries(file, [{ term: "okta", say: "ok ta" }], opts), /already has an entry/);
  assert.throws(() => addEntries(file, [{ term: "Jira" }], opts), /would be invalid/);
  assert.throws(() => markOk(file, ["Okta"], opts), /already has an entry/);
  assert.deepEqual(markOk(file, ["AI", "API"], opts), ["AI", "API"]);
  assert.deepEqual(markOk(file, ["ai"], opts), [], "already ok: nothing changes");
  assert.throws(() => addEntries(file, [{ term: "AI", say: "A I" }], opts), /spokenCorrectly/);

  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /\n {4}\{ "term": "Okta", "ipa": "\/ˈɒktə\/", "say": "octa" \}\n/);
  const data = JSON.parse(text);
  assert.deepEqual(data.terms.map((e) => e.term), ["Okta"]);
  assert.deepEqual(data.spokenCorrectly, ["AI", "API"]);
});

test("entries from before textHash: a real run backfills it, then dictionary edits do not re-voice", async () => {
  const { cfg, file } = setup({ REVIEW_BEFORE_CONVERT: "false" });
  const state = { items: [saas(1)] };
  await withServices(state, async () => {
    await baseline(cfg);
    const m = loadManifest(cfg.dirs.state);
    delete m.items[state.items[0].id].textHash;
    saveManifest(cfg.dirs.state, m);

    await runDaily(cfg);
    assert.ok(loadManifest(cfg.dirs.state).items[state.items[0].id].textHash, "backfilled");

    addEntries(file, [{ term: "SaaS", say: "sass" }]);
    const r = await runDaily(cfg);
    assert.equal(r.totals.unchanged, 1);
    assert.equal(state.tts.length, 0);
  });
});

test("baseline --replace keeps posts this job uploaded", async () => {
  const { cfg } = setup({ REVIEW_BEFORE_CONVERT: "false" });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items.push(item(1), item(2));
    await runDaily(cfg);
    const r = await baseline(cfg, { replace: true });
    assert.equal(r.keptConverted, 2);
    const items = Object.values(loadManifest(cfg.dirs.state).items);
    assert.deepEqual(items.map((i) => i.status), ["uploaded", "uploaded"]);
    assert.ok(items.every((i) => i.textHash));
  });
});
