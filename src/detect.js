// Change detection.
//
// A post "changed" when its narration text changed. HTML formatting, images,
// embeds and component tokens are stripped by narration.js first, so edits that
// would not change the audio do not trigger a conversion (and spend no credits).
//
// Two hashes:
//   textHash  the WRITTEN narration. "Changed" means this changed (default), so a
//             dictionary edit does not re-voice posts that already have audio.
//   hash      the SPOKEN text (after the dictionary's "say" entries) plus the phoneme
//             rules it uses. It names the MP3, so audio made with a newer dictionary
//             gets a new file. REVOICE_ON_DICTIONARY_CHANGE=true compares this instead.
// Manifest entries from before textHash existed fall back to comparing hash.
//
// The spoken hash is part of the MP3 filename: <slug>-<hash>.mp3. Same audio ->
// same name, so an upload can never collide with a different version, and the
// bucket itself records which versions exist.

import { htmlToBlocks, detectRepetition } from "./narration.js";
import { ALLOWED_PREFIX } from "./config.js";
import { sha256Hex, safeSlug } from "./utils.js";
import { EMPTY_DICTIONARY } from "./pronounce.js";

// Bump to regenerate every post (for example after changing the voice on purpose).
export const HASH_VERSION = 1;
export const MIN_NARRATION_CHARS = 50;

export function contentHash(narration) {
  return sha256Hex(`v${HASH_VERSION}\n${narration}`).slice(0, 12);
}

export function objectNameFor(post, hash) {
  return `${ALLOWED_PREFIX}${safeSlug(post.slug, post.id)}-${hash}.mp3`;
}

/**
 * Extract narration, apply the pronunciation dictionary, compute hash + object name.
 * Pure; no network.
 *   narration  the written text (what readers see)
 *   spoken     the text sent to ElevenLabs; blocks/chars/hash describe this
 */
export function analyzePost(post, dictionary = EMPTY_DICTIONARY) {
  const base = {
    id: post.id,
    slug: post.slug,
    title: post.title,
    audioUrl: post.audioUrl,
    lastPublished: post.lastPublished,
    publishedOn: post.publishedOn ?? null,
  };
  if (!post.bodyHtml) return { ...base, error: "article body field is empty" };
  const blocks = htmlToBlocks(post.bodyHtml);
  const narration = blocks.map((b) => b.text).join("\n\n");
  if (narration.length < MIN_NARRATION_CHARS) {
    return { ...base, error: `narration too short (${narration.length} characters)` };
  }
  const said = dictionary.applyToBlocks(blocks);
  const spoken = said.blocks.map((b) => b.text).join("\n\n");
  const phonemes = dictionary.phonemeHits(spoken);
  const hash = contentHash(spoken + dictionary.phonemeSignature(phonemes));
  return {
    ...base,
    blocks: said.blocks,
    narration,
    spoken,
    chars: spoken.length,
    hash,
    textHash: contentHash(narration),
    object: objectNameFor(post, hash),
    pronunciations: { ...said.hits, ...phonemes },
    warnings: detectRepetition(narration),
  };
}

/** "new" (never seen), "changed" (text differs from the manifest), or "unchanged". */
export function classify(analysis, manifest, opts = {}) {
  const previous = manifest?.items?.[analysis.id];
  if (!previous) return "new";
  return sameText(previous, analysis, opts) ? "unchanged" : "changed";
}

/** Is a manifest entry for the same text as this analysis? (see the two hashes above) */
export function sameText(previous, analysis, { revoiceOnDictionaryChange = false } = {}) {
  if (!revoiceOnDictionaryChange && previous.textHash) return previous.textHash === analysis.textHash;
  return previous.hash === analysis.hash;
}
