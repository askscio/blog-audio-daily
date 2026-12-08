// Pronunciation dictionary (config/pronunciations.json): one file, two kinds of fix.
//
//   "say"         Plain-text replacement in the text sent to ElevenLabs
//                 ("SaaS" -> "sass"). Works with every model. Applied here, so
//                 transcripts show it and tests cover it.
//   "ipa"/"cmu"   Exact phonetic pronunciation. Sent to ElevenLabs as phoneme
//                 rules in a pronunciation dictionary that the job creates and
//                 updates itself (eleven-dictionary.js). ElevenLabs applies phoneme
//                 rules only with PHONEME_MODELS; other models skip them, so with
//                 another model the entry's "say" is used instead (and an entry
//                 without "say" is an error, never a silent mispronunciation).
//
// Matching rules (both kinds):
//   - whole words only: "RAG" matches "RAG" and "RAG's", not "drag" or "RAGE"
//   - case-sensitive unless matchCase is false
//   - spaces in a term match any whitespace ("Glean  Tau" across a line break)
//   - "say": longest match wins ("Glean Tau" before "Tau"), and replaced text is
//     never scanned again, so one entry cannot rewrite another entry's output
// The article itself is never changed.

import fs from "node:fs";

// From the ElevenLabs pronunciation dictionary guide: "phoneme tags only work with
// eleven_v4, eleven_v4_turbo, eleven_flash_v2 and eleven_v3 models".
export const PHONEME_MODELS = new Set(["eleven_v4", "eleven_v4_turbo", "eleven_flash_v2", "eleven_v3"]);
export const supportsPhonemes = (modelId) => PHONEME_MODELS.has(modelId);

const ENTRY_KEYS = new Set(["term", "say", "ipa", "cmu", "matchCase", "plural", "note"]);
const FILE_KEYS = new Set(["_help", "terms", "spokenCorrectly"]);
const BOUNDARY_BEFORE = "(?<![\\p{L}\\p{N}])";
const BOUNDARY_AFTER = "(?![\\p{L}\\p{N}])";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const str = (v) => (typeof v === "string" ? v.trim() : "");

/** Regex source for one character, matching both cases when asked. */
function charPattern(ch, matchCase) {
  if (/\s/u.test(ch)) return "\\s+";
  const lower = ch.toLowerCase();
  const upper = ch.toUpperCase();
  if (matchCase || lower === upper || [...lower].length !== 1 || [...upper].length !== 1) return escapeRe(ch);
  return `[${lower}${upper}]`;
}

function termPattern(term, matchCase) {
  return [...term.replace(/\s+/gu, " ")].map((ch) => charPattern(ch, matchCase)).join("").replace(/(\\s\+)+/g, "\\s+");
}

/** "phoneme", "alias", or null (unusable with this model). */
function entryMode(e, phonemes) {
  if (phonemes && (str(e.ipa) || str(e.cmu))) return "phoneme";
  if (str(e.say)) return "alias";
  return null;
}

/**
 * Validate a parsed dictionary. Returns a list of problems (empty if valid).
 * modelId: the ElevenLabs model in use; decides whether ipa/cmu entries can work.
 */
export function validateDictionary(data, { modelId } = {}) {
  const problems = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return ["must be a JSON object with a \"terms\" array"];
  for (const key of Object.keys(data)) if (!FILE_KEYS.has(key)) problems.push(`unknown top-level key "${key}"`);
  if (!Array.isArray(data.terms)) return [...problems, "\"terms\" must be an array"];
  if (data.spokenCorrectly !== undefined && !Array.isArray(data.spokenCorrectly)) problems.push("\"spokenCorrectly\" must be an array");

  const phonemes = supportsPhonemes(modelId);
  const seen = new Map();
  data.terms.forEach((e, i) => {
    const where = `terms[${i}]${e && typeof e.term === "string" ? ` "${e.term}"` : ""}`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return problems.push(`${where}: must be an object`);
    for (const key of Object.keys(e)) if (!ENTRY_KEYS.has(key)) problems.push(`${where}: unknown key "${key}"`);
    const term = str(e.term);
    const say = str(e.say);
    const phoneme = str(e.ipa) || str(e.cmu);

    if (!term) problems.push(`${where}: "term" is empty`);
    if (term.length > 80) problems.push(`${where}: "term" is longer than 80 characters`);
    if (term && !/[\p{L}\p{N}]/u.test(term)) problems.push(`${where}: "term" needs at least one letter or digit`);

    for (const key of ["say", "ipa", "cmu"]) {
      if (e[key] !== undefined && !str(e[key])) problems.push(`${where}: "${key}" is empty`);
    }
    if (!say && !phoneme && e.say === undefined && e.ipa === undefined && e.cmu === undefined) {
      problems.push(`${where}: needs "say" (plain words) or "ipa"/"cmu" (phonetic)`);
    }
    if (str(e.ipa) && str(e.cmu)) problems.push(`${where}: use "ipa" or "cmu", not both`);
    if (say.length > 200) problems.push(`${where}: "say" is longer than 200 characters`);
    if (phoneme.length > 200) problems.push(`${where}: phonetic spelling is longer than 200 characters`);
    if (/[<>[\]{}]/.test(say)) problems.push(`${where}: "say" must be plain words (no < > [ ] { })`);
    if (/[<>]/.test(phoneme)) problems.push(`${where}: phonetic spelling must not contain < or >`);
    if (term && say && term === say) problems.push(`${where}: "say" is the same as "term"`);
    if (e.matchCase !== undefined && typeof e.matchCase !== "boolean") problems.push(`${where}: "matchCase" must be true or false`);
    if (e.plural !== undefined && typeof e.plural !== "boolean" && !str(e.plural)) {
      problems.push(`${where}: "plural" must be true, false, or the spoken plural`);
    }
    if (phoneme && e.plural !== undefined && e.plural !== false) {
      problems.push(`${where}: "plural" works only with "say"; add the plural as its own entry`);
    }
    if (phoneme && !say && !phonemes) {
      problems.push(
        `${where}: has only "${str(e.ipa) ? "ipa" : "cmu"}", but model ${modelId || "(default)"} ignores phoneme rules ` +
          `(they work only with ${[...PHONEME_MODELS].join(", ")}). Add "say" as a fallback, or change ELEVENLABS_MODEL_ID.`
      );
    }

    const key = term.replace(/\s+/g, " ").toLowerCase();
    if (term && seen.has(key)) {
      const other = seen.get(key);
      if (e.matchCase === false || other.matchCase === false || other.term === term) {
        problems.push(`${where}: duplicate of terms[${other.index}]`);
      }
    }
    if (term) seen.set(key, { index: i, term, matchCase: e.matchCase });
  });
  return problems;
}

/** Compile a validated dictionary for one model. */
export function compileDictionary(data, { modelId } = {}) {
  const phonemes = supportsPhonemes(modelId);
  const aliases = [];
  const phonemeEntries = [];
  let fallbacks = 0;

  for (const e of data?.terms || []) {
    const term = str(e.term);
    const matchCase = e.matchCase !== false;
    const core = termPattern(term, matchCase);
    const mode = entryMode(e, phonemes);
    if (mode === "phoneme") {
      const alphabet = str(e.ipa) ? "ipa" : "cmu";
      phonemeEntries.push({ term, alphabet, phoneme: str(e.ipa) || str(e.cmu), matchCase, re: new RegExp(`${BOUNDARY_BEFORE}${core}${BOUNDARY_AFTER}`, "gu") });
    } else if (mode === "alias") {
      if (str(e.ipa) || str(e.cmu)) fallbacks += 1;
      const say = str(e.say);
      const plural = e.plural === true ? `${say}s` : str(e.plural) || null;
      aliases.push({ term, say, plural, re: new RegExp(`${BOUNDARY_BEFORE}${core}${plural ? "(s)?" : ""}${BOUNDARY_AFTER}`, "gu") });
    }
  }

  /** Apply "say" replacements to one string. Returns { text, hits: { term: count } }. */
  function apply(text) {
    const spans = [];
    for (const e of aliases) {
      for (const m of text.matchAll(e.re)) {
        spans.push({ start: m.index, end: m.index + m[0].length, out: m[1] ? e.plural : e.say, term: e.term });
      }
    }
    if (!spans.length) return { text, hits: {} };
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const hits = {};
    let out = "";
    let pos = 0;
    for (const s of spans) {
      if (s.start < pos) continue; // overlaps a longer, earlier match
      out += text.slice(pos, s.start) + s.out;
      pos = s.end;
      hits[s.term] = (hits[s.term] || 0) + 1;
    }
    return { text: out + text.slice(pos), hits };
  }

  /** Apply to narration blocks (keeps block types). */
  function applyToBlocks(blocks) {
    const hits = {};
    const spoken = blocks.map((b) => {
      const r = apply(b.text);
      for (const [t, n] of Object.entries(r.hits)) hits[t] = (hits[t] || 0) + n;
      return { ...b, text: r.text };
    });
    return { blocks: spoken, hits };
  }

  /** Phoneme terms found in the text that is sent to ElevenLabs. */
  function phonemeHits(text) {
    const hits = {};
    for (const e of phonemeEntries) {
      const n = [...text.matchAll(e.re)].length;
      if (n) hits[e.term] = n;
    }
    return hits;
  }

  /** Stable description of the phoneme rules a post uses (part of its hash). */
  function phonemeSignature(hits) {
    const used = phonemeEntries.filter((e) => hits[e.term]);
    if (!used.length) return "";
    return `\n\n#phonemes\n${used.map((e) => `${e.term}\t${e.alphabet}\t${e.phoneme}\t${e.matchCase}`).sort().join("\n")}`;
  }

  // Rules for the ElevenLabs dictionary, longest term first.
  const phonemeRules = [...phonemeEntries]
    .sort((a, b) => b.term.length - a.term.length || a.term.localeCompare(b.term))
    .map((e) => ({
      string_to_replace: e.term,
      type: "phoneme",
      phoneme: e.phoneme,
      alphabet: e.alphabet,
      case_sensitive: e.matchCase,
      word_boundaries: true,
    }));

  const descriptions = new Map([
    ...aliases.map((e) => [e.term, e.say]),
    ...phonemeEntries.map((e) => [e.term, `${e.alphabet} ${e.phoneme} (ElevenLabs phoneme rule)`]),
  ]);
  const sayByTerm = new Map(aliases.map((e) => [e.term, e.say]));
  const known = new Set([
    ...(data?.terms || []).map((e) => str(e.term).toLowerCase()),
    ...(data?.spokenCorrectly || []).map((t) => String(t).trim().toLowerCase()),
  ]);

  return {
    size: aliases.length + phonemeEntries.length,
    aliasCount: aliases.length,
    phonemeCount: phonemeEntries.length,
    fallbacks, // ipa/cmu entries spoken via "say" because the model ignores phonemes
    phonemesEnabled: phonemes,
    phonemeRules,
    apply,
    applyToBlocks,
    phonemeHits,
    phonemeSignature,
    describe: (term) => descriptions.get(term),
    sayFor: (term) => sayByTerm.get(term),
    isKnown: (token) => known.has(token.toLowerCase()),
  };
}

export const EMPTY_DICTIONARY = compileDictionary({ terms: [] });

/** Read, validate and compile a dictionary file for a model. Throws listing every problem. */
export function loadDictionary(file, { modelId } = {}) {
  if (!file || !fs.existsSync(file)) return EMPTY_DICTIONARY;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Pronunciation dictionary is not valid JSON (${file}): ${err.message}`);
  }
  const problems = validateDictionary(data, { modelId });
  if (problems.length) throw new Error(`Pronunciation dictionary problems (${file}):\n  - ${problems.join("\n  - ")}`);
  return compileDictionary(data, { modelId });
}
