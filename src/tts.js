// ElevenLabs text-to-speech. Adapted from the old blog-audio app (askscio/blog-audio).
//
// ONE model narrates every post (default eleven_v4), so the archive sounds like
// one narrator. Posts longer than one request are split at section headings
// (narration.js chunkBlocks) and the MP3 parts are joined. With eleven_v4
// (100,000 characters per request) every post within MAX_POST_CHARS is one request.
//
// Requests are sequential and never retried: every successful request is billed.

import { chunkBlocks } from "./narration.js";
import { concatBytes, upstreamError } from "./utils.js";

export const OUTPUT_FORMAT = "mp3_44100_128";
export const BITRATE_BPS = 128_000;

// maxChars: per-request character limits from https://elevenlabs.io/docs/overview/models
// ("Character limits" table). textContext: whether previous_text/next_text are sent.
// eleven_v4_turbo has no published limit there, so it uses CONSERVATIVE.
// eleven_v4 is false only because it is unverified; posts fit in one request anyway.
export const MODEL_CAPABILITIES = {
  eleven_v4: { maxChars: 100000, textContext: false },
  eleven_v3: { maxChars: 5000, textContext: false },
  eleven_multilingual_v2: { maxChars: 10000, textContext: true },
  eleven_turbo_v2_5: { maxChars: 40000, textContext: true },
  eleven_flash_v2_5: { maxChars: 40000, textContext: true },
  eleven_turbo_v2: { maxChars: 30000, textContext: true },
  eleven_flash_v2: { maxChars: 30000, textContext: true },
};
const CONSERVATIVE = { maxChars: 4000, textContext: false };

export function modelCapabilities(modelId) {
  return MODEL_CAPABILITIES[modelId] || CONSERVATIVE;
}

/** Usable chunk size: the model's limit with 3% headroom. */
export function chunkLimitFor(modelId) {
  return Math.floor(modelCapabilities(modelId).maxChars * 0.97);
}

export function supportsTextContext(modelId) {
  return modelCapabilities(modelId).textContext;
}

/**
 * One TTS request. Surrounding TEXT (never prior audio) is sent as context.
 * context.dictionaryLocator: { pronunciation_dictionary_id, version_id } for phoneme rules.
 */
export async function ttsChunk(cfg, text, context = {}) {
  const { apiKey, voiceId, modelId, voiceSettings } = cfg.eleven;
  const body = {
    text,
    model_id: modelId,
    apply_text_normalization: "on", // speak numbers, dates and currency properly
    voice_settings: voiceSettings,
  };
  if (supportsTextContext(modelId)) {
    if (context.prevText) body.previous_text = context.prevText;
    if (context.nextText) body.next_text = context.nextText;
  }
  if (context.dictionaryLocator) body.pronunciation_dictionary_locators = [context.dictionaryLocator];
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`,
    {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/mpeg" },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) throw await upstreamError("ElevenLabs", "text-to-speech", res);
  return {
    audio: new Uint8Array(await res.arrayBuffer()),
    characterCost: Number(res.headers.get("character-cost")) || 0,
  };
}

/**
 * Narrate a post's blocks into one MP3.
 * `onSpend(chars)` is called after each billed request, so callers can count
 * spend even if a later step fails.
 */
export async function synthesize(cfg, blocks, { onSpend = () => {}, dictionaryLocator = null } = {}) {
  const modelId = cfg.eleven.modelId;
  const parts = chunkBlocks(blocks, chunkLimitFor(modelId));
  const texts = parts.map((p) => p.text);
  const audio = [];
  let creditsUsed = 0;
  for (let i = 0; i < texts.length; i++) {
    const { audio: chunk, characterCost } = await ttsChunk(cfg, texts[i], {
      prevText: i > 0 ? texts[i - 1].slice(-500) : null,
      nextText: i < texts.length - 1 ? texts[i + 1].slice(0, 500) : null,
      dictionaryLocator,
    });
    audio.push(chunk);
    const cost = characterCost || texts[i].length;
    creditsUsed += cost;
    onSpend(cost);
  }
  const mp3 = concatBytes(audio);
  return {
    mp3,
    modelId,
    chunks: texts.length,
    seamsAtHeadings: parts.slice(1).filter((p) => p.startsAtHeading).length,
    creditsUsed,
    durationSeconds: Math.round((mp3.length * 8) / BITRATE_BPS),
  };
}
