import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, loadEnvFile } from "../src/config.js";
import { chunkLimitFor } from "../src/tts.js";
import { supportsPhonemes } from "../src/pronounce.js";
import { COLLECTION, tempDir } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";

const base = {
  WEBFLOW_API_TOKEN: "wf-secret-value",
  WEBFLOW_COLLECTION_ID: COLLECTION,
  ELEVENLABS_API_KEY: "el-secret-value",
  ELEVENLABS_VOICE_ID: "voice123",
};

test("defaults are valid and point at the one allowed folder", () => {
  const { cfg, problems } = loadConfig(base);
  assert.deepEqual(problems, []);
  assert.equal(cfg.gcs.bucket, "glean-assets");
  assert.equal(cfg.gcs.prefix, "marketing/Blog Audios/");
  assert.equal(cfg.webflow.writeback, false);
  assert.equal(cfg.limits.maxPostsPerRun, 5);
});

test("default model is eleven_v4: phoneme rules on, one request per post", () => {
  const { cfg } = loadConfig(base);
  assert.equal(cfg.eleven.modelId, "eleven_v4");
  assert.equal(supportsPhonemes(cfg.eleven.modelId), true);
  assert.ok(chunkLimitFor("eleven_v4") > cfg.limits.maxPostChars, "any allowed post fits one request");
  assert.equal(chunkLimitFor("eleven_v4_turbo"), 3880, "turbo: no published limit, conservative chunks");
});

test("rejects any other bucket or folder, including subfolders", () => {
  for (const [key, value] of [
    ["GCS_BUCKET", "glean-web-assets"],
    ["GCS_PREFIX", "marketing"],
    ["GCS_PREFIX", "marketing/Blog Audios/test"],
    ["GCS_PREFIX", "marketing/Other"],
  ]) {
    const { problems } = loadConfig({ ...base, [key]: value });
    assert.ok(problems.some((p) => p.startsWith(key)), `${key}=${value} should be rejected`);
  }
  assert.deepEqual(loadConfig({ ...base, GCS_PREFIX: "/marketing/Blog Audios/" }).problems, []);
});

test("audio links always use assets.glean.com (SRE), never storage.googleapis.com", () => {
  assert.equal(loadConfig(base).cfg.gcs.publicBaseUrl, "https://assets.glean.com");
  assert.deepEqual(loadConfig({ ...base, PUBLIC_BASE_URL: "https://assets.glean.com/" }).problems, []);
  for (const value of ["https://storage.googleapis.com/glean-assets", "https://storage.googleapis.com", "http://assets.glean.com", "https://assets.glean.com.evil.example"]) {
    const { problems } = loadConfig({ ...base, PUBLIC_BASE_URL: value });
    assert.ok(problems.some((p) => p.startsWith("PUBLIC_BASE_URL")), `${value} should be rejected`);
  }
});

test("problems name variables, never secret values", () => {
  const { problems } = loadConfig({ ...base, WEBFLOW_COLLECTION_ID: "bad", MAX_POSTS_PER_RUN: "0" });
  assert.ok(problems.length >= 2);
  assert.ok(!problems.join(" ").includes("wf-secret-value"));
  assert.ok(!problems.join(" ").includes("el-secret-value"));
});

test("read mode needs only Webflow variables", () => {
  const { problems } = loadConfig({ WEBFLOW_API_TOKEN: "x", WEBFLOW_COLLECTION_ID: COLLECTION }, { need: "read" });
  assert.deepEqual(problems, []);
  assert.ok(loadConfig({ WEBFLOW_API_TOKEN: "x", WEBFLOW_COLLECTION_ID: COLLECTION }).problems.length > 0);
});

test(".env never overrides variables already set", () => {
  const dir = tempDir();
  const file = path.join(dir, ".env");
  fs.writeFileSync(file, "A=from-file\nB=from-file\n");
  const target = { A: "from-env" };
  loadEnvFile(file, target);
  assert.deepEqual(target, { A: "from-env", B: "from-file" });
});
