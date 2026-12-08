import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAllowedObject, objectExists, uploadObject } from "../src/gcs.js";
import { fakeServices, installFetch, tempDir, testConfig } from "./helpers.js";

const OK_NAME = "marketing/Blog Audios/post-1-0123456789ab.mp3";

test("only lowercase .mp3 files directly inside the folder are allowed", () => {
  assert.equal(assertAllowedObject(OK_NAME), OK_NAME);
  for (const bad of [
    "marketing/other/post.mp3",
    "marketing/Blog Audios/sub/post.mp3",
    "marketing/Blog Audios/../post.mp3",
    "marketing/Blog Audios/Post.mp3",
    "marketing/Blog Audios/post.wav",
    "marketing/Blog Audios/",
    "post.mp3",
    "marketing/Blog Audios",
  ]) {
    assert.throws(() => assertAllowedObject(bad), /Refusing/, bad);
  }
});

test("refuses outside the folder before any network call", async () => {
  const net = installFetch(() => undefined);
  try {
    const cfg = testConfig(tempDir());
    await assert.rejects(uploadObject(cfg, "marketing/other/x.mp3", Buffer.from("x")), /Refusing/);
    await assert.rejects(objectExists(cfg, "marketing/Blog Audios/sub/x.mp3"), /Refusing/);
    assert.equal(net.calls.length, 0);
  } finally {
    net.restore();
  }
});

test("upload is a create-only POST (ifGenerationMatch=0) to glean-assets", async () => {
  const state = { items: [] };
  const net = installFetch(fakeServices(state));
  try {
    const cfg = testConfig(tempDir());
    const first = await uploadObject(cfg, OK_NAME, Buffer.from("audio"));
    assert.equal(first.created, true);
    const call = net.calls[0];
    assert.equal(call.method, "POST");
    assert.equal(call.url, "https://storage.googleapis.com/upload/storage/v1/b/glean-assets/o?uploadType=multipart&ifGenerationMatch=0");
    assert.equal(call.headers.authorization, "Bearer test-downscoped-token");

    // Same name again: Google refuses (412), nothing is overwritten.
    const second = await uploadObject(cfg, OK_NAME, Buffer.from("different audio"));
    assert.deepEqual(second, { created: false, reason: "already-exists" });
    assert.equal(state.bucket.get(OK_NAME).toString(), "audio");
  } finally {
    net.restore();
  }
});

test("objectExists is a read-only GET; 404 means missing", async () => {
  const state = { items: [], bucket: new Map([[OK_NAME, Buffer.from("a")]]) };
  const net = installFetch(fakeServices(state));
  try {
    const cfg = testConfig(tempDir());
    assert.equal((await objectExists(cfg, OK_NAME)).name, OK_NAME);
    assert.equal(await objectExists(cfg, "marketing/Blog Audios/missing-0123456789ab.mp3"), null);
    assert.ok(net.calls.every((c) => c.method === "GET"));
  } finally {
    net.restore();
  }
});
