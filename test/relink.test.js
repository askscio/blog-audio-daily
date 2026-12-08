import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { assetsUrlFor, checkSameFile, relinkLegacy, revertRelink } from "../src/relink.js";
import { fakeServices, installFetch, item, tempDir, testConfig } from "./helpers.js";

const OLD = "https://storage.googleapis.com/glean-assets/marketing/Blog%20Audios/voice-tools-1784938622584.mp3";
const NEW = "https://assets.glean.com/marketing/Blog%20Audios/voice-tools-1784938622584.mp3";

const sameFile = async (url) => ({ status: 200, type: "audio/mpeg", length: 1000, url });

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

test("assetsUrlFor: only files directly in the Blog Audios folder", () => {
  const cfg = testConfig(tempDir());
  assert.equal(assetsUrlFor(cfg, OLD), NEW);
  assert.equal(assetsUrlFor(cfg, OLD.replace("storage.googleapis.com", "storage.cloud.google.com")), NEW);
  for (const url of [
    NEW,
    "https://storage.googleapis.com/glean-web-assets-upload-test/marketing/Blog%20Audios/x.mp3",
    "https://storage.googleapis.com/glean-assets/marketing/Other/x.mp3",
    "https://storage.googleapis.com/glean-assets/marketing/Blog%20Audios/sub/x.mp3",
    "https://storage.googleapis.com/glean-assets/marketing/Blog%20Audios/x.mp3?x=1",
    "https://storage.googleapis.com/glean-assets/marketing/Blog%20Audios/x.wav",
    null,
  ]) {
    assert.equal(assetsUrlFor(cfg, url), null, String(url));
  }
});

test("checkSameFile: needs 200, audio, and the same size", async () => {
  assert.equal((await checkSameFile(OLD, NEW, sameFile)).ok, true);
  const notFound = async (u) => (u === NEW ? { status: 404, type: "text/html", length: 10 } : sameFile(u));
  assert.match((await checkSameFile(OLD, NEW, notFound)).reason, /HTTP 404/);
  const notAudio = async (u) => (u === NEW ? { status: 200, type: "text/html", length: 1000 } : sameFile(u));
  assert.match((await checkSameFile(OLD, NEW, notAudio)).reason, /not audio/);
  const bigger = async (u) => (u === NEW ? { status: 200, type: "audio/mpeg", length: 2000 } : sameFile(u));
  assert.match((await checkSameFile(OLD, NEW, bigger)).reason, /size differs/);
  const offline = async () => { throw new Error("network down"); };
  assert.match((await checkSameFile(OLD, NEW, offline)).reason, /check failed/);
});

function fixture() {
  return {
    items: [
      item(1, { audioUrl: OLD }),
      item(2, { audioUrl: NEW.replace("voice-tools", "other") }),
      item(3),
      item(4, { audioUrl: "https://storage.googleapis.com/glean-web-assets-upload-test/x.mp3" }),
      item(5, { audioUrl: OLD.replace("voice-tools", "broken") }),
    ],
  };
}
const head = async (url) => (url.includes("broken") && url.startsWith("https://assets") ? { status: 404, type: "", length: null } : sameFile(url));

test("relink dry run: reports, writes nothing", async () => {
  const cfg = testConfig(tempDir());
  const state = fixture();
  await withServices(state, async () => {
    const r = await relinkLegacy(cfg, { head });
    assert.deepEqual(r.counts, { withLink: 4, alreadyAssets: 1, otherLinks: 1, legacy: 2 });
    const by = Object.fromEntries(r.rows.map((x) => [x.slug, x]));
    assert.equal(by["post-1"].status, "would-change");
    assert.equal(by["post-1"].to, NEW);
    assert.equal(by["post-4"].status, "skipped");
    assert.equal(by["post-5"].status, "skipped");
    assert.equal(state.patches.length, 0);
    assert.ok(r.reportFile.endsWith("-dry.json"));
  });
});

test("relink --apply: writes only the Audio Link of checked posts; revert restores it", async () => {
  const cfg = testConfig(tempDir());
  const state = fixture();
  await withServices(state, async () => {
    const r = await relinkLegacy(cfg, { apply: true, head });
    assert.deepEqual(state.patches, [{ id: item(1).id, body: { fieldData: { "testing-audio-link": NEW } } }]);
    const saved = JSON.parse(fs.readFileSync(r.reportFile, "utf8"));
    assert.deepEqual(saved.rows.filter((x) => x.status === "changed").map((x) => [x.slug, x.from, x.to]), [["post-1", OLD, NEW]]);

    // Revert: only where the post still has the new link.
    state.items[0].fieldData["testing-audio-link"] = NEW;
    const dry = await revertRelink(cfg, r.reportFile);
    assert.equal(dry.rows[0].status, "would-change");
    assert.equal(state.patches.length, 1);
    const back = await revertRelink(cfg, r.reportFile, { apply: true });
    assert.equal(back.rows[0].status, "changed");
    assert.deepEqual(state.patches[1], { id: item(1).id, body: { fieldData: { "testing-audio-link": OLD } } });

    state.items[0].fieldData["testing-audio-link"] = "https://assets.glean.com/marketing/Blog%20Audios/newer.mp3";
    const later = await revertRelink(cfg, r.reportFile, { apply: true });
    assert.equal(later.rows[0].status, "skipped");
    assert.equal(state.patches.length, 2);
  });
});

test("relink with targets touches only those posts", async () => {
  const cfg = testConfig(tempDir());
  const state = fixture();
  await withServices(state, async () => {
    const r = await relinkLegacy(cfg, { apply: true, only: ["post-5"], head });
    assert.deepEqual(r.rows.map((x) => [x.slug, x.status]), [["post-5", "skipped"]]);
    assert.equal(state.patches.length, 0);
  });
});
