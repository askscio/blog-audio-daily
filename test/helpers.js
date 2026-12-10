// Test helpers: offline fakes for Webflow, ElevenLabs and Cloud Storage.
// installFetch() makes ANY unexpected network call throw, so tests prove which
// services are touched and how.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";

export const COLLECTION = "c".repeat(24);
export const PREFIX = "marketing/Blog Audios/";

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "blog-audio-test-"));
}

/** Write a pronunciation dictionary file and return its path. */
export function writeDictionary(dir, terms, extra = {}) {
  const file = path.join(dir, `pronunciations-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({ terms, ...extra }));
  return file;
}

export function testConfig(dir, extra = {}) {
  const env = {
    PRONUNCIATIONS_FILE: writeDictionary(dir, []),
    WEBFLOW_API_TOKEN: "wf-secret-value",
    WEBFLOW_COLLECTION_ID: COLLECTION,
    ELEVENLABS_API_KEY: "el-secret-value",
    ELEVENLABS_VOICE_ID: "voice123",
    GCS_ACCESS_TOKEN: "test-downscoped-token",
    STATE_DIR: path.join(dir, "state"),
    OUT_DIR: path.join(dir, "out"),
    RUNS_DIR: path.join(dir, "runs"),
    // Most tests are about converting; review.test.js turns the review gate on.
    REVIEW_BEFORE_CONVERT: "false",
    NOTIFY: "false",
    WEBFLOW_CONFIRM_WAIT_MS: "0",
    // Fixture posts are dated 2026-11; eligibility.test.js tests the real 7-day rule.
    AUTO_CONVERT_MAX_AGE_DAYS: "36500",
    ...extra,
  };
  const { cfg, problems } = loadConfig(env, { need: "all" });
  if (problems.length) throw new Error(problems.join("; "));
  return cfg;
}

const sentence = (n) => `Post ${n} explains how enterprise search helps teams find answers faster. `;

export function item(n, { slug, html, draft = false, archived = false, lastPublished, publishedOn, audioUrl = "" } = {}) {
  const day = `2026-11-${String(n).padStart(2, "0")}T00:00:00.000Z`;
  return {
    id: n.toString(16).padStart(24, "0"),
    isDraft: draft,
    isArchived: archived,
    lastPublished: lastPublished || day,
    fieldData: {
      name: `Post ${n}`,
      slug: slug || `post-${n}`,
      article: html || `<h2>Heading ${n}</h2><p>${sentence(n).repeat(4)}</p>`,
      "testing-audio-link": audioUrl,
      // The post's own date; stays the same when the post is republished.
      "publication-date": publishedOn || day,
    },
  };
}

function parseMultipart(body, contentType) {
  const boundary = contentType.match(/boundary=(.+)$/)[1];
  const buf = Buffer.from(body);
  const sep = Buffer.from(`--${boundary}`);
  const parts = [];
  let idx = buf.indexOf(sep);
  while (idx !== -1) {
    const next = buf.indexOf(sep, idx + sep.length);
    if (next === -1) break;
    parts.push(buf.subarray(idx + sep.length, next));
    idx = next;
  }
  const content = (p) => p.subarray(p.indexOf("\r\n\r\n") + 4, p.length - 2);
  return { metadata: JSON.parse(content(parts[0]).toString()), data: content(parts[1]) };
}

/**
 * Fake services. state.items: Webflow items. state.bucket: Map(name -> Buffer).
 * state.failUploads: number of uploads to fail with HTTP 500.
 */
export function fakeServices(state) {
  state.bucket ??= new Map();
  state.failUploads ??= 0;
  state.tts ??= [];
  state.ttsBodies ??= [];
  state.patches ??= [];
  // Single-item views: PATCH .../live updates both, unless the id is in state.liveLag
  // (Webflow returned 200 but left the live item unchanged, seen 2026-12-07).
  // state.stagedEdits[id]: other unpublished edits on the staged item.
  state.live ??= {};
  state.staged ??= {};
  state.publishes ??= [];
  state.dicts ??= new Map(); // ElevenLabs pronunciation dictionaries: id -> { id, name, description, archived, versions }
  state.dictCalls ??= [];
  return async (call) => {
    const u = new URL(call.url);

    // START: ElevenLabs pronunciation dictionaries
    const DICT = "/v1/pronunciation-dictionaries";
    if (u.origin === "https://api.elevenlabs.io" && u.pathname.startsWith(DICT)) {
      const rest = u.pathname.slice(DICT.length);
      state.dictCalls.push(`${call.method} ${rest || "/"}`);
      if (state.failDictionary) return new Response("dictionary backend error", { status: 500 });
      const latest = (d) => d.versions[d.versions.length - 1];
      const meta = (d) => ({
        id: d.id,
        name: d.name,
        description: d.description,
        latest_version_id: latest(d).version_id,
        latest_version_rules_num: latest(d).rules.length,
        archived_time_unix: d.archived ? 1 : null,
      });
      if (call.method === "GET" && rest === "") {
        return Response.json({ pronunciation_dictionaries: [...state.dicts.values()].map(meta), has_more: false, next_cursor: null });
      }
      if (call.method === "POST" && rest === "/add-from-rules") {
        const body = JSON.parse(call.body);
        const id = `dict${state.dicts.size + 1}`;
        state.dicts.set(id, { id, name: body.name, description: body.description, access: body.workspace_access, versions: [{ version_id: `${id}-v1`, rules: body.rules }] });
        return Response.json({ id, name: body.name, version_id: `${id}-v1`, version_rules_num: body.rules.length });
      }
      const get = rest.match(/^\/([^/]+)$/);
      if (call.method === "GET" && get) {
        const d = state.dicts.get(decodeURIComponent(get[1]));
        return d ? Response.json({ ...meta(d), rules: latest(d).rules }) : new Response("not found", { status: 404 });
      }
      const set = rest.match(/^\/([^/]+)\/set-rules$/);
      if (call.method === "POST" && set) {
        const d = state.dicts.get(decodeURIComponent(set[1]));
        if (!d) return new Response("not found", { status: 404 });
        const version_id = `${d.id}-v${d.versions.length + 1}`;
        d.versions.push({ version_id, rules: JSON.parse(call.body).rules });
        return Response.json({ id: d.id, version_id, version_rules_num: latest(d).rules.length });
      }
      return undefined;
    }
    // END: ElevenLabs pronunciation dictionaries

    if (u.origin === "https://api.webflow.com") {
      if (call.method === "GET" && u.pathname === `/v2/collections/${COLLECTION}/items/live`) {
        const offset = Number(u.searchParams.get("offset") || 0);
        const limit = Number(u.searchParams.get("limit") || 100);
        return Response.json({
          items: state.items.slice(offset, offset + limit),
          pagination: { total: state.items.length, offset, limit },
        });
      }
      const one = u.pathname.match(new RegExp(`^/v2/collections/${COLLECTION}/items/([a-f0-9]{24})(/live)?$`));
      if (call.method === "PATCH" && one?.[2]) {
        const id = one[1];
        const body = JSON.parse(call.body);
        state.patches.push({ id, body });
        state.staged[id] = { ...state.staged[id], ...body.fieldData };
        if (!state.liveLag?.has(id)) state.live[id] = { ...state.live[id], ...body.fieldData };
        return Response.json({ id });
      }
      if (call.method === "GET" && one) {
        const id = one[1];
        const it = state.items.find((i) => i.id === id);
        if (!it) return new Response("not found", { status: 404 });
        const over = one[2] ? state.live[id] : { ...state.live[id], ...state.stagedEdits?.[id], ...state.staged[id] };
        return Response.json({ ...it, fieldData: { ...it.fieldData, ...over } });
      }
      if (call.method === "POST" && u.pathname === `/v2/collections/${COLLECTION}/items/publish`) {
        const { itemIds } = JSON.parse(call.body);
        state.publishes.push(itemIds);
        for (const id of itemIds) state.live[id] = { ...state.live[id], ...state.stagedEdits?.[id], ...state.staged[id] };
        return Response.json({ publishedItemIds: itemIds, errors: [] }, { status: 202 });
      }
    }

    if (call.method === "POST" && u.origin === "https://api.elevenlabs.io" && u.pathname === "/v1/text-to-speech/voice123") {
      const body = JSON.parse(call.body);
      const { text } = body;
      state.tts.push(text);
      state.ttsBodies.push(body);
      return new Response(Buffer.from(`MP3(${text.length})`), { headers: { "character-cost": String(text.length) } });
    }

    if (u.origin === "https://storage.googleapis.com") {
      const objPrefix = "/storage/v1/b/glean-assets/o/";
      if (call.method === "GET" && u.pathname.startsWith(objPrefix)) {
        const name = decodeURIComponent(u.pathname.slice(objPrefix.length));
        const data = state.bucket.get(name);
        return data ? Response.json({ name, size: String(data.length) }) : new Response("Not Found", { status: 404 });
      }
      if (call.method === "POST" && u.pathname === "/upload/storage/v1/b/glean-assets/o") {
        if (state.failUploads > 0) {
          state.failUploads -= 1;
          return new Response("backend error", { status: 500 });
        }
        const { metadata, data } = parseMultipart(call.body, call.headers["content-type"]);
        if (u.searchParams.get("ifGenerationMatch") === "0" && state.bucket.has(metadata.name)) {
          return new Response("Precondition Failed", { status: 412 });
        }
        state.bucket.set(metadata.name, Buffer.from(data));
        return Response.json({
          name: metadata.name,
          generation: "1",
          size: String(data.length),
          md5Hash: crypto.createHash("md5").update(data).digest("base64"),
        });
      }
    }
    return undefined; // unexpected -> installFetch throws
  };
}

export function installFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: String(init.method || "GET").toUpperCase(),
      headers: init.headers || {},
      body: init.body,
    };
    calls.push(call);
    const res = await handler(call);
    if (!res) throw new Error(`Unexpected network call: ${call.method} ${call.url}`);
    return res;
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

export const hostOf = (call) => new URL(call.url).host;
