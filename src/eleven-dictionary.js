// ElevenLabs pronunciation dictionary for the "ipa"/"cmu" entries in
// config/pronunciations.json. Fully automatic; nobody creates it by hand:
//
//   - created on first use       POST /v1/pronunciation-dictionaries/add-from-rules
//   - updated when entries change POST /v1/pronunciation-dictionaries/{id}/set-rules
//     (replaces all rules and makes a new version)
//   - every TTS request pins that exact version (pronunciation_dictionary_locators)
//
// The id and version are kept in state/elevenlabs-dictionary.json. If that file
// is lost (new machine, CI), the dictionary is found again by name + marker, so
// no duplicates pile up. Only dictionaries whose description carries
// MANAGED_MARKER are ever changed; nothing is ever removed.
// Calls happen only right before audio is generated (run, convert, say) or on
// `dictionary --sync`; plan, transcript and check never contact ElevenLabs.

import fs from "node:fs";
import path from "node:path";
import { sha256Hex, upstreamError } from "./utils.js";

const API = "https://api.elevenlabs.io/v1/pronunciation-dictionaries";
export const DICTIONARY_NAME = "Glean blog audio";
export const MANAGED_MARKER = "Managed by blog-audio-daily";
const DESCRIPTION =
  `${MANAGED_MARKER} from config/pronunciations.json. ` +
  "Edit that file, not this dictionary: changes made here are replaced on the next sync.";
const STATE_FILE = "elevenlabs-dictionary.json";
const MAX_LIST_PAGES = 20;

// START: rule comparison
function canonicalRules(rules = []) {
  return rules
    .map((r) => ({
      string_to_replace: r.string_to_replace,
      type: r.type,
      phoneme: r.phoneme ?? null,
      alias: r.alias ?? null,
      alphabet: r.alphabet ?? null,
      case_sensitive: r.case_sensitive ?? true,
      word_boundaries: r.word_boundaries ?? true,
    }))
    .map((r) => JSON.stringify(r))
    .sort();
}

export function rulesHash(rules) {
  return sha256Hex(canonicalRules(rules).join("\n")).slice(0, 16);
}
// END: rule comparison

// START: local state
const statePath = (cfg) => path.join(cfg.dirs.state, STATE_FILE);

export function readDictionaryState(cfg) {
  try {
    return JSON.parse(fs.readFileSync(statePath(cfg), "utf8"));
  } catch {
    return null;
  }
}

function writeDictionaryState(cfg, state) {
  fs.mkdirSync(cfg.dirs.state, { recursive: true });
  const file = statePath(cfg);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** What the next conversion would do. Local only; no network. */
export function dictionaryStatus(cfg, dictionary) {
  const rules = dictionary.phonemeRules;
  if (!rules.length) return { status: "unused", rules: 0 };
  const state = readDictionaryState(cfg);
  if (state?.id && state.versionId && state.rulesHash === rulesHash(rules)) {
    return { status: "up-to-date", rules: rules.length, id: state.id, versionId: state.versionId };
  }
  return { status: "needs-sync", rules: rules.length, id: state?.id };
}
// END: local state

// START: ElevenLabs API
async function api(cfg, method, url, { body, action, allow404 = false } = {}) {
  const headers = { "xi-api-key": cfg.eleven.apiKey, accept: "application/json" };
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (allow404 && res.status === 404) return null;
  if (!res.ok) throw await upstreamError("ElevenLabs", action, res);
  return res.json();
}

const isManaged = (d) => Boolean(d) && !d.archived_time_unix && String(d.description || "").includes(MANAGED_MARKER);

async function getDictionary(cfg, id) {
  return api(cfg, "GET", `${API}/${encodeURIComponent(id)}`, { action: "get pronunciation dictionary", allow404: true });
}

async function findManagedDictionary(cfg) {
  let cursor = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const qs = new URLSearchParams({ page_size: "100", include_archived: "false" });
    if (cursor) qs.set("cursor", cursor);
    const r = await api(cfg, "GET", `${API}?${qs}`, { action: "list pronunciation dictionaries" });
    const hit = (r.pronunciation_dictionaries || []).find((d) => d.name === DICTIONARY_NAME && isManaged(d));
    if (hit) return hit;
    if (!r.has_more || !r.next_cursor) return null;
    cursor = r.next_cursor;
  }
  return null;
}
// END: ElevenLabs API

/**
 * Make sure ElevenLabs has a dictionary with exactly the current phoneme rules.
 * Returns null when there are no phoneme rules (nothing to attach), otherwise
 * { locator, action: "unchanged"|"reused"|"updated"|"created", id, versionId, rules }.
 */
export async function ensureElevenDictionary(cfg, dictionary) {
  const rules = dictionary.phonemeRules;
  if (!rules.length) return null;
  const hash = rulesHash(rules);
  const state = readDictionaryState(cfg);

  let id;
  let versionId;
  let action;
  if (state?.id && state.versionId && state.rulesHash === hash) {
    ({ id, versionId } = state);
    action = "unchanged";
  } else {
    let current = state?.id ? await getDictionary(cfg, state.id) : null;
    if (!isManaged(current)) current = null;
    if (!current) {
      const found = await findManagedDictionary(cfg);
      current = found ? await getDictionary(cfg, found.id) : null;
      if (!isManaged(current)) current = null;
    }

    if (current && rulesHash(current.rules) === hash) {
      id = current.id;
      versionId = current.latest_version_id;
      action = "reused";
    } else if (current) {
      const r = await api(cfg, "POST", `${API}/${encodeURIComponent(current.id)}/set-rules`, {
        body: { rules },
        action: "update pronunciation dictionary",
      });
      id = r.id || current.id;
      versionId = r.version_id;
      action = "updated";
    } else {
      const body = { name: DICTIONARY_NAME, description: DESCRIPTION, rules };
      if (cfg.eleven.dictionaryAccess) body.workspace_access = cfg.eleven.dictionaryAccess;
      const r = await api(cfg, "POST", `${API}/add-from-rules`, { body, action: "create pronunciation dictionary" });
      id = r.id;
      versionId = r.version_id;
      action = "created";
    }
    if (!id || !versionId) throw new Error("ElevenLabs did not return a pronunciation dictionary id and version");
    writeDictionaryState(cfg, { id, versionId, rulesHash: hash, rules: rules.length, name: DICTIONARY_NAME, syncedAt: new Date().toISOString() });
  }

  return { locator: { pronunciation_dictionary_id: id, version_id: versionId }, action, id, versionId, rules: rules.length };
}
