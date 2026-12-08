import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compileDictionary, loadDictionary, validateDictionary, EMPTY_DICTIONARY } from "../src/pronounce.js";
import { findTermCandidates, isCandidate } from "../src/terms.js";
import { analyzePost } from "../src/detect.js";
import { ROOT } from "../src/config.js";
import { tempDir, writeDictionary } from "./helpers.js";

const dict = (terms, extra) => {
  const data = { terms, ...extra };
  assert.deepEqual(validateDictionary(data), []);
  return compileDictionary(data);
};
const say = (terms, text) => dict(terms).apply(text).text;

test("whole words only, case-sensitive by default, possessives kept", () => {
  const terms = [{ term: "GCP", say: "G C P" }];
  assert.equal(say(terms, "GCP, gcp, GCPs, XGCP, GCP2 and GCP's console."), "G C P, gcp, GCPs, XGCP, GCP2 and G C P's console.");
});

test("matchCase false matches any capitalisation", () => {
  assert.equal(say([{ term: "Glean", say: "Gleen", matchCase: false }], "glean GLEAN Glean Gleaned"), "Gleen Gleen Gleen Gleaned");
});

test("longest match wins and spaces match any whitespace", () => {
  const terms = [{ term: "Tau", say: "taw" }, { term: "Glean Tau", say: "Glean tow" }];
  assert.equal(say(terms, "Glean Tau and Tau. Glean\n  Tau again."), "Glean tow and taw. Glean tow again.");
});

test("replaced text is never replaced again", () => {
  const terms = [{ term: "K8s", say: "Kubernetes" }, { term: "Kubernetes", say: "koo ber net eez" }];
  assert.equal(say(terms, "K8s, also called Kubernetes."), "Kubernetes, also called koo ber net eez.");
});

test("plurals: true appends s, or a custom spoken plural", () => {
  assert.equal(say([{ term: "LLM", say: "L L M", plural: true }], "One LLM, many LLMs."), "One L L M, many L L Ms.");
  assert.equal(say([{ term: "API", say: "A P I", plural: "A P I's" }], "APIs and an API"), "A P I's and an A P I");
  assert.equal(say([{ term: "LLM", say: "L L M" }], "LLMs"), "LLMs", "no plural unless asked");
});

test("terms with punctuation", () => {
  const terms = [
    { term: "C++", say: "C plus plus" },
    { term: "Q&A", say: "Q and A" },
    { term: "Node.js", say: "node J S" },
  ];
  assert.equal(say(terms, "Use C++ in a Q&A about Node.js."), "Use C plus plus in a Q and A about node J S.");
});

test("hits count each replacement", () => {
  const d = dict([{ term: "SaaS", say: "sass" }, { term: "OAuth", say: "oh auth" }]);
  const r = d.applyToBlocks([{ type: "heading", text: "SaaS apps." }, { type: "text", text: "SaaS needs OAuth." }]);
  assert.deepEqual(r.hits, { SaaS: 2, OAuth: 1 });
  assert.deepEqual(r.blocks, [{ type: "heading", text: "sass apps." }, { type: "text", text: "sass needs oh auth." }]);
  assert.equal(d.sayFor("OAuth"), "oh auth");
});

test("the shipped dictionary is valid and handles abbreviations", () => {
  const d = loadDictionary(path.join(ROOT, "config", "pronunciations.json"));
  assert.ok(d.size > 0);
  assert.equal(d.apply("Glean vs. Copilot vs Slack, e.g. for SaaS.").text, "Glean versus Copilot versus Slack, for example for sass.");
});

test("validation catches mistakes", () => {
  const problems = (terms) => validateDictionary({ terms });
  assert.match(problems([{ term: "SaaS", say: "sass" }, { term: "SaaS", say: "saas" }]).join(), /duplicate/);
  assert.match(problems([{ term: "Glean", say: "a" }, { term: "glean", say: "b", matchCase: false }]).join(), /duplicate/);
  assert.deepEqual(problems([{ term: "Glean", say: "a" }, { term: "GLEAN", say: "b" }]), [], "different case is fine when both match case");
  assert.match(problems([{ term: "SaaS", say: "sass", matchcase: false }]).join(), /unknown key "matchcase"/);
  assert.match(problems([{ term: "SaaS", say: " " }]).join(), /"say" is empty/);
  assert.match(problems([{ term: "", say: "x" }]).join(), /"term" is empty/);
  assert.match(problems([{ term: "SaaS", say: "[laughs] sass" }]).join(), /plain words/);
  assert.match(problems([{ term: "SaaS", say: "SaaS" }]).join(), /same as/);
  assert.match(problems([{ term: "SaaS", say: "sass", plural: 3 }]).join(), /plural/);
  assert.match(problems([{ term: "...", say: "dots" }]).join(), /letter or digit/);
  assert.match(validateDictionary([]).join(), /JSON object/);
  assert.match(validateDictionary({ term: [] }).join(), /unknown top-level key "term"/);
});

test("loadDictionary: missing file is empty; broken file throws", () => {
  const dir = tempDir();
  assert.equal(loadDictionary(path.join(dir, "nope.json")).size, 0);
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => loadDictionary(bad), /not valid JSON/);
  assert.throws(() => loadDictionary(writeDictionary(dir, [{ term: "SaaS" }])), /needs "say" \(plain words\) or "ipa"\/"cmu"/);
});

// START: phoneme (ipa/cmu) entries
const PHONEME_MODEL = { modelId: "eleven_v3" };
const DEFAULT_MODEL = { modelId: "eleven_multilingual_v2" }; // a model that ignores phonemes
const tomato = { term: "tomato", ipa: "/təˈmeɪtoʊ/", matchCase: false };

test("eleven_v4 and eleven_v4_turbo support phoneme rules", () => {
  for (const modelId of ["eleven_v4", "eleven_v4_turbo"]) {
    assert.deepEqual(validateDictionary({ terms: [tomato] }, { modelId }), [], modelId);
    assert.equal(compileDictionary({ terms: [tomato] }, { modelId }).phonemeRules.length, 1, modelId);
  }
});

test("ipa entries become ElevenLabs phoneme rules on models that support them", () => {
  const data = { terms: [tomato, { term: "SaaS", say: "sass" }, { term: "Glean Tau", cmu: "G L IY1 N T AW1" }] };
  assert.deepEqual(validateDictionary(data, PHONEME_MODEL), []);
  const d = compileDictionary(data, PHONEME_MODEL);
  assert.equal(d.phonemesEnabled, true);
  assert.equal(d.apply("A Tomato and SaaS.").text, "A Tomato and sass.", "phoneme terms stay as written");
  assert.deepEqual(d.phonemeHits("A Tomato, two tomato and a Glean Tau."), { tomato: 2, "Glean Tau": 1 });
  assert.deepEqual(d.phonemeRules, [
    { string_to_replace: "Glean Tau", type: "phoneme", phoneme: "G L IY1 N T AW1", alphabet: "cmu", case_sensitive: true, word_boundaries: true },
    { string_to_replace: "tomato", type: "phoneme", phoneme: "/təˈmeɪtoʊ/", alphabet: "ipa", case_sensitive: false, word_boundaries: true },
  ]);
  assert.match(d.describe("tomato"), /ipa \/təˈmeɪtoʊ\/ \(ElevenLabs phoneme rule\)/);
});

test("on models that ignore phonemes, ipa entries use their say fallback", () => {
  const data = { terms: [{ ...tomato, say: "tuh may toe" }] };
  assert.deepEqual(validateDictionary(data, DEFAULT_MODEL), []);
  const d = compileDictionary(data, DEFAULT_MODEL);
  assert.equal(d.phonemeRules.length, 0);
  assert.equal(d.fallbacks, 1);
  assert.equal(d.apply("Tomato soup").text, "tuh may toe soup");
});

test("ipa-only entry on a model that ignores phonemes is an error, not a silent skip", () => {
  const problems = validateDictionary({ terms: [tomato] }, DEFAULT_MODEL).join();
  assert.match(problems, /ignores phoneme rules/);
  assert.match(problems, /eleven_v3/);
});

test("phoneme validation", () => {
  const problems = (e) => validateDictionary({ terms: [e] }, PHONEME_MODEL).join();
  assert.match(problems({ term: "x1", ipa: "/a/", cmu: "AH0" }), /not both/);
  assert.match(problems({ term: "LLM", ipa: "/a/", plural: true }), /plural/);
  assert.match(problems({ term: "x1", ipa: " " }), /"ipa" is empty/);
  assert.match(problems({ term: "x1", ipa: "<phoneme>" }), /< or >/);
});

test("hash includes the phoneme rules a post uses (and only those)", () => {
  const post = (text) => ({ id: "a".repeat(24), slug: "p", title: "P", bodyHtml: `<p>${text.repeat(3)}</p>` });
  const withTerm = post("We grow every tomato in our enterprise search garden. ");
  const without = post("We grow every pepper in our enterprise search garden. ");
  const none = compileDictionary({ terms: [] }, PHONEME_MODEL);
  const v1 = compileDictionary({ terms: [tomato] }, PHONEME_MODEL);
  const v2 = compileDictionary({ terms: [{ ...tomato, ipa: "/təˈmɑːtəʊ/" }] }, PHONEME_MODEL);

  assert.equal(analyzePost(without, none).hash, analyzePost(without, v1).hash, "unaffected post keeps its hash");
  const h0 = analyzePost(withTerm, none).hash;
  const h1 = analyzePost(withTerm, v1).hash;
  const h2 = analyzePost(withTerm, v2).hash;
  assert.notEqual(h0, h1);
  assert.notEqual(h1, h2, "changing the ipa re-voices the post");
  assert.equal(analyzePost(withTerm, v1).spoken, analyzePost(withTerm, none).spoken, "text sent is unchanged");
  assert.deepEqual(analyzePost(withTerm, v1).pronunciations, { tomato: 3 });
});
// END: phoneme (ipa/cmu) entries

test("analyzePost: hash follows the SPOKEN text; written text is kept", () => {
  const html = "<p>" + "Our SaaS platform helps teams find answers fast. ".repeat(3) + "</p>";
  const post = { id: "a".repeat(24), slug: "p", title: "P", bodyHtml: html };
  const plain = analyzePost(post);
  const voiced = analyzePost(post, dict([{ term: "SaaS", say: "sass" }]));
  assert.equal(plain.narration, voiced.narration);
  assert.match(voiced.narration, /SaaS/);
  assert.doesNotMatch(voiced.spoken, /SaaS/);
  assert.equal(voiced.blocks[0].text.includes("sass"), true);
  assert.notEqual(plain.hash, voiced.hash);
  assert.deepEqual(voiced.pronunciations, { SaaS: 3 });
  assert.deepEqual(analyzePost(post, EMPTY_DICTIONARY).hash, plain.hash);
});

test("term candidates: acronyms, mixed case, digits, symbols; skips known and plain words", () => {
  for (const t of ["SaaS", "OpenAI", "M365", "C++", "Node.js", "Q&A", "GPT-4o", "e.g"]) assert.ok(isCandidate(t), t);
  for (const t of ["Glean", "search", "2026", "10.5", "real-time", "don't", "I"]) assert.ok(!isCandidate(t), t);

  const d = dict([{ term: "SaaS", say: "sass" }, { term: "e.g.", say: "for example" }], { spokenCorrectly: ["AI"] });
  const found = findTermCandidates(
    [
      { slug: "a", narration: "Our SaaS uses OpenAI and AI, e.g. in M365. OpenAI's models help." },
      { slug: "b", narration: "OpenAI works with C++ in 2026." },
    ],
    d
  );
  assert.deepEqual(found.map((c) => [c.term, c.posts, c.count]), [["OpenAI", 2, 3], ["C++", 1, 1], ["M365", 1, 1]]);
  assert.match(found[0].example, /OpenAI/);
});
