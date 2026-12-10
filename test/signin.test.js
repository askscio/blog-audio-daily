import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { baseline, runDaily, formatSummary } from "../src/pipeline.js";
import { loadManifest } from "../src/manifest.js";
import { getGcsToken, tokenError, SignInNeededError, _resetTokenCache } from "../src/token.js";
import { macNotify, signInNotification } from "../src/notify.js";
import { fakeServices, installFetch, item, tempDir, testConfig } from "./helpers.js";

async function withServices(state, fn) {
  const net = installFetch(fakeServices(state));
  try {
    return await fn(net);
  } finally {
    net.restore();
  }
}

const EXPIRED =
  "gcs-downscoped-token: gcloud login for writer@glean.com is not usable (ERROR: (gcloud.auth.print-access-token) " +
  "There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during non-interactive execution.). " +
  "Run in your own terminal: gcloud auth login writer@glean.com";

function failingTokenScript(dir, message) {
  const file = path.join(dir, "token.sh");
  fs.writeFileSync(file, `echo ${JSON.stringify(message)} >&2\nexit 1\n`);
  return file;
}

test("token errors: an expired or missing gcloud sign-in is told apart from other failures", async () => {
  const expired = tokenError(EXPIRED);
  assert.ok(expired instanceof SignInNeededError);
  assert.equal(expired.code, "GCS_SIGN_IN");
  assert.equal(expired.account, "writer@glean.com");
  assert.ok(tokenError("gcs-downscoped-token: no gcloud account. Run: gcloud auth login <you>@glean.com") instanceof SignInNeededError);
  const other = tokenError("gcs-downscoped-token: gcloud not found (set GCLOUD_BIN)");
  assert.ok(!(other instanceof SignInNeededError));
  assert.match(other.message, /^Could not get a downscoped GCS token: .*gcloud not found/);

  _resetTokenCache();
  const dir = tempDir();
  const cfg = testConfig(dir, { GCS_ACCESS_TOKEN: "", GCS_TOKEN_SCRIPT: failingTokenScript(dir, EXPIRED) });
  await assert.rejects(getGcsToken(cfg), (err) => err instanceof SignInNeededError && err.account === "writer@glean.com");
  _resetTokenCache();
});

test("sign-in expired: the post is voiced once, waits in out/, one reminder a day, uploads after sign-in", async () => {
  _resetTokenCache();
  const dir = tempDir();
  const cfg = testConfig(dir, { GCS_ACCESS_TOKEN: "", GCS_TOKEN_SCRIPT: failingTokenScript(dir, EXPIRED) });
  const state = { items: [] };
  await withServices(state, async () => {
    await baseline(cfg);
    state.items = [item(1)];

    const first = await runDaily(cfg);
    assert.deepEqual(first.results.map((r) => [r.slug, r.status]), [["post-1", "waiting-for-sign-in"]]);
    assert.equal(first.totals.failed, 0, "not a failure: the automation reports a sign-in request, not an error");
    assert.equal(first.totals.waitingForSignIn, 1);
    assert.equal(state.tts.length > 0, true, "voiced while signed out");
    const ttsCalls = state.tts.length;
    assert.ok(fs.existsSync(first.results[0].file), "MP3 kept in out/");
    assert.equal(loadManifest(cfg.dirs.state).items[state.items[0].id], undefined, "still due");
    assert.deepEqual(first.signIn, { account: "writer@glean.com", waiting: 1, firstToday: true, remindedAt: null });
    assert.match(formatSummary(first), /SIGN-IN NEEDED: .*18 hours.*Run in Terminal: gcloud auth login writer@glean\.com/);
    assert.match(formatSummary(first), /uploaded 0 \| waiting for sign-in 1 \|/);
    assert.deepEqual(signInNotification(first), {
      title: "Blog audio",
      subtitle: "Google sign-in needed",
      message: "1 post(s) voiced and waiting to upload. In Terminal run: gcloud auth login writer@glean.com, then click Run now.",
    });
    assert.equal(await macNotify(signInNotification(first), { enabled: cfg.notify }), false, "tests never show notifications");

    const second = await runDaily(cfg);
    assert.equal(state.tts.length, ttsCalls, "no new credits: the MP3 in out/ is reused");
    assert.equal(second.results[0].status, "waiting-for-sign-in");
    assert.equal(second.results[0].creditsUsed, 0);
    assert.equal(second.signIn.firstToday, false);
    assert.doesNotMatch(formatSummary(second), /SIGN-IN NEEDED/);
    assert.match(formatSummary(second), /still waiting for Google sign-in: 1 post\(s\) .*reminder already shown today at \d\d:\d\d/);

    // The user signs in.
    cfg.gcs.accessToken = "test-downscoped-token";
    const third = await runDaily(cfg);
    assert.deepEqual(third.results.map((r) => [r.slug, r.status, r.reusedLocalMp3]), [["post-1", "uploaded", true]]);
    assert.equal(state.tts.length, ttsCalls);
    assert.equal(third.signIn, undefined);
    assert.equal(loadManifest(cfg.dirs.state).items[state.items[0].id].status, "uploaded");
  });
  _resetTokenCache();
});
