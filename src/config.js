// Configuration from environment variables (plus an optional .env file).
// Problems are reported by variable NAME only; values are never printed.

import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// START: hard limits
// Code, not config: the job can only ever read or write objects directly inside
// this folder. Changing them needs a code change and review, not an env var.
export const ALLOWED_BUCKET = "glean-assets";
export const ALLOWED_PREFIX = "marketing/Blog Audios/";
// SRE: audio links go through assets.glean.com, never storage.googleapis.com.
export const ALLOWED_PUBLIC_BASE_URL = "https://assets.glean.com";
// END: hard limits

export const DEFAULTS = {
  GCS_BUCKET: ALLOWED_BUCKET,
  GCS_PREFIX: ALLOWED_PREFIX.slice(0, -1),
  PUBLIC_BASE_URL: ALLOWED_PUBLIC_BASE_URL,
  BODY_FIELD: "article",
  AUDIO_URL_FIELD: "testing-audio-link", // Webflow field "Audio Link" (the slug really is testing-audio-link)
  PUBLICATION_DATE_FIELD: "publication-date", // the post's own date (lastPublished changes on every write)
  WEBFLOW_CONFIRM_WAIT_MS: "5000", // pause between checks that a written link is live
  WEBFLOW_WRITEBACK: "false",
  ELEVENLABS_MODEL_ID: "eleven_v4",
  ELEVENLABS_VOICE_SETTINGS: '{"stability":0.75,"similarity_boost":0.85,"style":0}',
  MAX_POSTS_PER_RUN: "5",
  MAX_CHARS_PER_RUN: "150000",
  // Across all runs in one (local) day, so a frequent schedule cannot multiply spend.
  MAX_POSTS_PER_DAY: "10",
  MAX_CHARS_PER_DAY: "300000",
  MAX_POST_CHARS: "50000",
  // A post published again without a text change, that still has no audio, gets audio.
  AUDIO_FOR_REPUBLISHED: "true",
  // Decided before any word check or spend: new and republished posts get audio automatically
  // only if their publication date is within this many days, so a bulk republish of old posts
  // costs nothing. A post with audio whose text changed is re-voiced at any age. Posts
  // converted by hand always qualify.
  AUTO_CONVERT_MAX_AGE_DAYS: "7",
  // A post is voiced only after its words were reviewed for pronunciation
  // (`review` + `dictionary add` for unusual words + `review --done`).
  REVIEW_BEFORE_CONVERT: "true",
  // false: dictionary edits apply to posts voiced from now on; existing audio is kept.
  // true: posts that contain an edited term are re-voiced (within the limits).
  REVOICE_ON_DICTIONARY_CHANGE: "false",
  // No state/ (new owner or new Mac): the first run records every live post as done instead
  // of refusing to start. false: refuse until `npm run baseline` was run.
  AUTO_BASELINE: "true",
  // macOS notification the first time a day a post waits for Google sign-in (local only).
  NOTIFY: "true",
  // Links to the posts in the Slack messages (runs/slack-message.md, runs/slack-daily.md).
  BLOG_URL: "https://www.glean.com/blog/",
  // Daily Slack summary: made by the first scheduled run at or after this hour (local time, 0-23).
  SLACK_DAILY_HOUR: "10",
  // The Slack canvas "Blog posts without audio" (tick to convert), linked in the messages.
  SLACK_CANVAS_URL: "https://askscio.slack.com/docs/TGLEMJFFG/F0CRF50T74J",
  // Run message: "published in the last N days without audio", and how many posts without audio
  // it lists (newest first; all are in the canvas). A Slack message holds about 40,000 characters.
  SLACK_RECENT_DAYS: "30",
  SLACK_LIST_MAX: "50",
  PRONUNCIATIONS_FILE: "config/pronunciations.json",
  STATE_DIR: "state",
  OUT_DIR: "out",
  RUNS_DIR: "runs",
};

export const REQUIRED = {
  WEBFLOW_API_TOKEN: "Webflow site API token (CMS read; CMS write only if WEBFLOW_WRITEBACK=true)",
  WEBFLOW_COLLECTION_ID: "Blog Posts collection ID (24 hex characters)",
  ELEVENLABS_API_KEY: "ElevenLabs API key",
  ELEVENLABS_VOICE_ID: "ElevenLabs voice ID (keep fixed so the archive sounds like one narrator)",
};

// "read": Webflow only (transcript, baseline, plan). "all": also ElevenLabs (run, convert).
const NEEDS = {
  read: ["WEBFLOW_API_TOKEN", "WEBFLOW_COLLECTION_ID"],
  all: Object.keys(REQUIRED),
};

export class ConfigError extends Error {}

/** Load KEY=VALUE pairs from .env without overriding variables that are already set. */
export function loadEnvFile(file = path.join(ROOT, ".env"), target = process.env) {
  if (!fs.existsSync(file)) return false;
  const parsed = parseEnv(fs.readFileSync(file, "utf8"));
  for (const [key, value] of Object.entries(parsed)) {
    if (target[key] === undefined) target[key] = value;
  }
  return true;
}

function positiveInt(name, raw, problems) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    problems.push(`${name} must be a positive whole number`);
    return null;
  }
  return n;
}

function hourOfDay(name, raw, problems) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 23) {
    problems.push(`${name} must be a whole hour from 0 to 23`);
    return null;
  }
  return n;
}

/** Build the config object. Returns { cfg, problems }. */
export function loadConfig(env = process.env, { need = "all", root = ROOT } = {}) {
  const get = (key) => {
    const v = env[key];
    return v === undefined || String(v).trim() === "" ? DEFAULTS[key] : String(v).trim();
  };
  const problems = [];

  for (const key of NEEDS[need] || NEEDS.all) {
    if (!get(key)) problems.push(`${key} is missing: ${REQUIRED[key]}`);
  }

  const collectionId = get("WEBFLOW_COLLECTION_ID");
  if (collectionId && !/^[a-f0-9]{24}$/i.test(collectionId)) {
    problems.push("WEBFLOW_COLLECTION_ID must be 24 hex characters");
  }

  const bucket = get("GCS_BUCKET");
  if (bucket !== ALLOWED_BUCKET) {
    problems.push(`GCS_BUCKET must be "${ALLOWED_BUCKET}" (the job cannot use any other bucket)`);
  }
  const prefix = String(get("GCS_PREFIX") || "").replace(/^\/+|\/+$/g, "");
  if (`${prefix}/` !== ALLOWED_PREFIX) {
    problems.push(`GCS_PREFIX must be "${DEFAULTS.GCS_PREFIX}" (the job cannot use any other folder)`);
  }

  const publicBaseUrl = String(get("PUBLIC_BASE_URL") || "").replace(/\/+$/, "");
  if (publicBaseUrl !== ALLOWED_PUBLIC_BASE_URL) {
    problems.push(`PUBLIC_BASE_URL must be ${ALLOWED_PUBLIC_BASE_URL} (SRE: audio links use assets.glean.com, not storage.googleapis.com)`);
  }

  let voiceSettings = null;
  try {
    voiceSettings = JSON.parse(get("ELEVENLABS_VOICE_SETTINGS"));
    if (!voiceSettings || typeof voiceSettings !== "object" || Array.isArray(voiceSettings)) throw new Error();
  } catch {
    voiceSettings = null;
    problems.push("ELEVENLABS_VOICE_SETTINGS must be a JSON object");
  }

  // Who in the ElevenLabs workspace can see the auto-created pronunciation dictionary.
  // Empty = ElevenLabs default (no workspace access).
  const dictionaryAccess = String(env.ELEVENLABS_DICTIONARY_ACCESS || "").trim().toLowerCase();
  if (dictionaryAccess && !["admin", "editor", "commenter", "viewer"].includes(dictionaryAccess)) {
    problems.push("ELEVENLABS_DICTIONARY_ACCESS must be admin, editor, commenter or viewer (or empty)");
  }

  const writeback = String(get("WEBFLOW_WRITEBACK")).toLowerCase();
  if (!["true", "false"].includes(writeback)) problems.push("WEBFLOW_WRITEBACK must be true or false");
  const bool = (key) => {
    const v = String(get(key)).toLowerCase();
    if (!["true", "false"].includes(v)) problems.push(`${key} must be true or false`);
    return v === "true";
  };

  const dir = (key) => path.resolve(root, get(key));

  const cfg = {
    webflow: {
      token: get("WEBFLOW_API_TOKEN") || "",
      collectionId: collectionId || "",
      bodyField: get("BODY_FIELD"),
      audioUrlField: get("AUDIO_URL_FIELD"),
      publicationDateField: get("PUBLICATION_DATE_FIELD"),
      confirmWaitMs: (() => {
        const n = Number(get("WEBFLOW_CONFIRM_WAIT_MS"));
        if (!Number.isInteger(n) || n < 0 || n > 60000) problems.push("WEBFLOW_CONFIRM_WAIT_MS must be 0 to 60000");
        return n;
      })(),
      writeback: writeback === "true",
    },
    audioForRepublished: bool("AUDIO_FOR_REPUBLISHED"),
    autoConvertMaxAgeDays: positiveInt("AUTO_CONVERT_MAX_AGE_DAYS", get("AUTO_CONVERT_MAX_AGE_DAYS"), problems),
    reviewBeforeConvert: bool("REVIEW_BEFORE_CONVERT"),
    revoiceOnDictionaryChange: bool("REVOICE_ON_DICTIONARY_CHANGE"),
    autoBaseline: bool("AUTO_BASELINE"),
    notify: bool("NOTIFY"),
    blogUrl: get("BLOG_URL").replace(/\/*$/, "/"),
    slackDailyHour: hourOfDay("SLACK_DAILY_HOUR", get("SLACK_DAILY_HOUR"), problems),
    slackCanvasUrl: get("SLACK_CANVAS_URL") || "",
    slackRecentDays: positiveInt("SLACK_RECENT_DAYS", get("SLACK_RECENT_DAYS"), problems),
    slackListMax: positiveInt("SLACK_LIST_MAX", get("SLACK_LIST_MAX"), problems),
    eleven: {
      apiKey: get("ELEVENLABS_API_KEY") || "",
      voiceId: get("ELEVENLABS_VOICE_ID") || "",
      modelId: get("ELEVENLABS_MODEL_ID"),
      voiceSettings,
      dictionaryAccess,
    },
    gcs: {
      bucket: ALLOWED_BUCKET,
      prefix: ALLOWED_PREFIX,
      publicBaseUrl,
      // Pre-made downscoped token (tests, or CI that downscopes itself). Normally empty:
      // the job then mints one with scripts/gcs-downscoped-token.sh.
      accessToken: env.GCS_ACCESS_TOKEN || "",
      // Tests only: another token script in place of scripts/gcs-downscoped-token.sh.
      tokenScript: env.GCS_TOKEN_SCRIPT || "",
    },
    limits: {
      maxPostsPerRun: positiveInt("MAX_POSTS_PER_RUN", get("MAX_POSTS_PER_RUN"), problems),
      maxCharsPerRun: positiveInt("MAX_CHARS_PER_RUN", get("MAX_CHARS_PER_RUN"), problems),
      maxPostsPerDay: positiveInt("MAX_POSTS_PER_DAY", get("MAX_POSTS_PER_DAY"), problems),
      maxCharsPerDay: positiveInt("MAX_CHARS_PER_DAY", get("MAX_CHARS_PER_DAY"), problems),
      maxPostChars: positiveInt("MAX_POST_CHARS", get("MAX_POST_CHARS"), problems),
    },
    dirs: { state: dir("STATE_DIR"), out: dir("OUT_DIR"), runs: dir("RUNS_DIR") },
    pronunciationsFile: dir("PRONUNCIATIONS_FILE"),
  };
  return { cfg, problems };
}

/** loadConfig, but throws a ConfigError listing every problem. */
export function requireConfig(env = process.env, opts = {}) {
  const { cfg, problems } = loadConfig(env, opts);
  if (problems.length) {
    throw new ConfigError(`Configuration problems:\n  - ${problems.join("\n  - ")}`);
  }
  return cfg;
}
