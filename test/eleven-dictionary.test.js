import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compileDictionary } from "../src/pronounce.js";
import { ensureElevenDictionary, dictionaryStatus, DICTIONARY_NAME, MANAGED_MARKER } from "../src/eleven-dictionary.js";
import { fakeServices, installFetch, tempDir, testConfig } from "./helpers.js";

const MODEL = { modelId: "eleven_v3" };
const dict = (terms) => compileDictionary({ terms }, MODEL);
const tomato = { term: "tomato", ipa: "/təˈmeɪtoʊ/", matchCase: false };
const potato = { term: "potato", ipa: "/pəˈteɪtoʊ/" };

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

test("no phoneme entries: nothing is created, no network", async () => {
  const cfg = testConfig(tempDir());
  await withServices({ items: [] }, async (net) => {
    assert.equal(await ensureElevenDictionary(cfg, dict([{ term: "SaaS", say: "sass" }])), null);
    assert.equal(net.calls.length, 0);
    assert.equal(dictionaryStatus(cfg, dict([])).status, "unused");
  });
});

test("first sync creates the dictionary; later syncs with the same rules make no calls", async () => {
  const cfg = testConfig(tempDir(), { ELEVENLABS_MODEL_ID: "eleven_v3", ELEVENLABS_DICTIONARY_ACCESS: "viewer" });
  const state = { items: [] };
  await withServices(state, async (net) => {
    assert.equal(dictionaryStatus(cfg, dict([tomato])).status, "needs-sync");
    const r = await ensureElevenDictionary(cfg, dict([tomato]));
    assert.equal(r.action, "created");
    assert.deepEqual(r.locator, { pronunciation_dictionary_id: "dict1", version_id: "dict1-v1" });
    assert.deepEqual(state.dictCalls, ["GET /", "POST /add-from-rules"]);

    const created = state.dicts.get("dict1");
    assert.equal(created.name, DICTIONARY_NAME);
    assert.match(created.description, new RegExp(MANAGED_MARKER));
    assert.equal(created.access, "viewer");
    assert.deepEqual(created.versions[0].rules, [
      { string_to_replace: "tomato", type: "phoneme", phoneme: "/təˈmeɪtoʊ/", alphabet: "ipa", case_sensitive: false, word_boundaries: true },
    ]);
    assert.ok(net.calls.every((c) => c.headers["xi-api-key"] === "el-secret-value"));

    const before = net.calls.length;
    const again = await ensureElevenDictionary(cfg, dict([tomato]));
    assert.equal(again.action, "unchanged");
    assert.equal(net.calls.length, before);
    assert.equal(dictionaryStatus(cfg, dict([tomato])).status, "up-to-date");
  });
});

test("changed entries replace the rules on the same dictionary (new version)", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [] };
  await withServices(state, async () => {
    await ensureElevenDictionary(cfg, dict([tomato]));
    const r = await ensureElevenDictionary(cfg, dict([tomato, potato]));
    assert.equal(r.action, "updated");
    assert.equal(r.id, "dict1");
    assert.equal(r.versionId, "dict1-v2");
    assert.equal(state.dicts.size, 1);
    assert.equal(state.dicts.get("dict1").versions[1].rules.length, 2);
  });
});

test("lost state: finds its own dictionary again instead of creating a duplicate", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [] };
  await withServices(state, async () => {
    await ensureElevenDictionary(cfg, dict([tomato]));
    fs.rmSync(path.join(cfg.dirs.state, "elevenlabs-dictionary.json"));

    const same = await ensureElevenDictionary(cfg, dict([tomato]));
    assert.equal(same.action, "reused");
    assert.equal(same.versionId, "dict1-v1", "same rules: no new version");

    fs.rmSync(path.join(cfg.dirs.state, "elevenlabs-dictionary.json"));
    const changed = await ensureElevenDictionary(cfg, dict([potato]));
    assert.equal(changed.action, "updated");
    assert.equal(state.dicts.size, 1);
  });
});

test("never touches a dictionary it does not manage", async () => {
  const cfg = testConfig(tempDir());
  const theirs = { id: "theirs", name: DICTIONARY_NAME, description: "made by hand", versions: [{ version_id: "t1", rules: [] }] };
  const state = { items: [], dicts: new Map([["theirs", theirs]]) };
  await withServices(state, async () => {
    const r = await ensureElevenDictionary(cfg, dict([tomato]));
    assert.equal(r.action, "created");
    assert.notEqual(r.id, "theirs");
    assert.equal(theirs.versions.length, 1, "hand-made dictionary unchanged");
    assert.ok(!state.dictCalls.includes("POST /theirs/set-rules"));
  });
});

test("saved dictionary gone (404): creates a new one", async () => {
  const cfg = testConfig(tempDir());
  const state = { items: [] };
  await withServices(state, async () => {
    await ensureElevenDictionary(cfg, dict([tomato]));
    state.dicts.clear();
    const r = await ensureElevenDictionary(cfg, dict([potato]));
    assert.equal(r.action, "created");
  });
});

test("API errors surface with status, without the API key", async () => {
  const cfg = testConfig(tempDir());
  await withServices({ items: [], failDictionary: true }, async () => {
    await assert.rejects(ensureElevenDictionary(cfg, dict([tomato])), (err) => {
      assert.match(err.message, /HTTP 500/);
      assert.ok(!err.message.includes("el-secret-value"));
      return true;
    });
  });
});
