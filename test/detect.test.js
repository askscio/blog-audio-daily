import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzePost, classify, contentHash, objectNameFor } from "../src/detect.js";
import { htmlToBlocks } from "../src/narration.js";
import { assertAllowedObject } from "../src/gcs.js";

const long = "Enterprise search helps every team find answers in seconds, not hours. ";
const post = (html, extra = {}) => ({ id: "a".repeat(24), slug: "my-post", title: "My post", bodyHtml: html, ...extra });

test("narration drops non-spoken content and keeps prose", () => {
  const blocks = htmlToBlocks(
    `<h2>Why it matters</h2><figure><img src="x.png"><figcaption>Caption</figcaption></figure>` +
      `<p>{{richtext-cta-component}}</p><p>\u200d</p><p>See [our guide] (https://example.com)</p>`
  );
  assert.deepEqual(blocks, [
    { type: "heading", text: "Why it matters." },
    { type: "text", text: "See (our guide)." },
  ]);
});

test("formatting-only edits keep the same hash; text edits change it", () => {
  const a = analyzePost(post(`<p>${long}</p>`));
  const formatted = analyzePost(post(`<p><strong>${long.slice(0, 17)}</strong>${long.slice(17)}</p><img src="new.png">`));
  const edited = analyzePost(post(`<p>${long.replace("seconds", "moments")}</p>`));
  assert.equal(a.hash, formatted.hash);
  assert.notEqual(a.hash, edited.hash);
  assert.equal(a.hash, contentHash(a.narration));
  assert.match(a.hash, /^[0-9a-f]{12}$/);
});

test("object names are lowercase .mp3 files directly in the allowed folder", () => {
  const name = objectNameFor({ id: "a".repeat(24), slug: "Hello World!! 2026" }, "0123456789ab");
  assert.equal(name, "marketing/Blog Audios/hello-world-2026-0123456789ab.mp3");
  assert.equal(assertAllowedObject(name), name);
  const fallback = objectNameFor({ id: "ab".repeat(12), slug: "!!!" }, "0123456789ab");
  assert.equal(fallback, `marketing/Blog Audios/${"ab".repeat(12)}-0123456789ab.mp3`);
});

test("short or empty posts are reported, not converted", () => {
  assert.match(analyzePost(post("")).error, /empty/);
  assert.match(analyzePost(post("<p>Too short.</p>")).error, /too short/);
});

test("classify: new, unchanged, changed", () => {
  const a = analyzePost(post(`<p>${long}</p>`));
  assert.equal(classify(a, null), "new");
  assert.equal(classify(a, { items: { [a.id]: { hash: a.hash } } }), "unchanged");
  assert.equal(classify(a, { items: { [a.id]: { hash: "000000000000" } } }), "changed");
});
