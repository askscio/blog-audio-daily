// Webflow Data API v2: read live blog posts, and (only if WEBFLOW_WRITEBACK=true)
// write the audio URL onto a live post. Adapted from the old blog-audio app (askscio/blog-audio).
//
// Every item ID is validated (24 hex characters) before it goes into a URL, so a
// crafted value can never be path-normalised into another collection.

import { upstreamError, sleep } from "./utils.js";

const API = "https://api.webflow.com/v2";
export const WEBFLOW_ID_RE = /^[a-f0-9]{24}$/i;
const MAX_PAGES = 20; // 100 items per page -> hard cap of 2,000 posts

export function isWebflowId(id) {
  return typeof id === "string" && WEBFLOW_ID_RE.test(id);
}

export function assertWebflowId(id, label = "item id") {
  if (!isWebflowId(id)) throw new Error(`Invalid ${label}: expected a 24-character Webflow ID`);
  return id;
}

const authHeaders = (cfg) => ({ authorization: `Bearer ${cfg.webflow.token}`, accept: "application/json" });

async function webflowJson(url, init, action) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, init);
    if (res.status === 429 && attempt < 3) {
      const wait = Number(res.headers.get("retry-after")) || 5 * 2 ** attempt;
      await sleep(Math.min(60, wait) * 1000);
      continue;
    }
    if (!res.ok) throw await upstreamError("Webflow", action, res);
    return res.json();
  }
}

/** Normalise a Webflow item into the fields this job uses. */
export function toPost(item, cfg) {
  const f = item.fieldData || {};
  return {
    id: item.id,
    slug: f.slug || item.id,
    title: f.name || "",
    bodyHtml: f[cfg.webflow.bodyField] || "",
    audioUrl: f[cfg.webflow.audioUrlField] || null,
    isDraft: Boolean(item.isDraft),
    isArchived: Boolean(item.isArchived),
    lastPublished: item.lastPublished || null,
    lastUpdated: item.lastUpdated || null,
    publishedOn: (cfg.webflow.publicationDateField && f[cfg.webflow.publicationDateField]) || null,
  };
}

/** Every LIVE (published, not draft, not archived) post in the configured collection. */
export async function listLivePosts(cfg) {
  const collectionId = assertWebflowId(cfg.webflow.collectionId, "WEBFLOW_COLLECTION_ID");
  const items = [];
  const limit = 100;
  let offset = 0;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await webflowJson(
      `${API}/collections/${collectionId}/items/live?limit=${limit}&offset=${offset}`,
      { headers: authHeaders(cfg) },
      "list live items"
    );
    const batch = data.items || [];
    items.push(...batch);
    total = data.pagination?.total ?? items.length;
    offset += limit;
    if (offset >= total || batch.length === 0) break;
  }
  if (items.length < total) {
    throw new Error(`Webflow returned ${items.length} of ${total} posts. Raise MAX_PAGES in src/webflow.js.`);
  }
  return items.map((item) => toPost(item, cfg)).filter((p) => isWebflowId(p.id) && !p.isDraft && !p.isArchived);
}

/** One item: the staged (saved) version, or the live one. */
export async function getItem(cfg, itemId, { live = false } = {}) {
  assertWebflowId(itemId);
  const collectionId = assertWebflowId(cfg.webflow.collectionId, "WEBFLOW_COLLECTION_ID");
  return webflowJson(`${API}/collections/${collectionId}/items/${itemId}${live ? "/live" : ""}`, { headers: authHeaders(cfg) }, "read item");
}

async function publishItem(cfg, itemId) {
  assertWebflowId(itemId);
  const collectionId = assertWebflowId(cfg.webflow.collectionId, "WEBFLOW_COLLECTION_ID");
  const res = await webflowJson(
    `${API}/collections/${collectionId}/items/publish`,
    { method: "POST", headers: { ...authHeaders(cfg), "content-type": "application/json" }, body: JSON.stringify({ itemIds: [itemId] }) },
    "publish item"
  );
  if (res?.errors?.length) throw new Error(`Webflow publish item: ${JSON.stringify(res.errors).slice(0, 300)}`);
}

const same = (x, y) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);

/**
 * PATCH .../live can return 200 and leave the live item unchanged (2 of 5 posts on
 * 2026-12-07). Confirm the link is live. If not, and the saved item differs from the live
 * one ONLY in the audio field, publish the saved item. Other unpublished edits are never
 * published: the post is reported instead.
 * Returns { status: "live" | "published" | "not-live", reason? }.
 */
export async function confirmLiveAudioUrl(cfg, itemId, audioUrl, { checks = 3 } = {}) {
  const field = cfg.webflow.audioUrlField;
  const wait = () => sleep(cfg.webflow.confirmWaitMs ?? 5000);
  const isLive = async () => (await getItem(cfg, itemId, { live: true })).fieldData?.[field] === audioUrl;
  const poll = async (n) => {
    for (let i = 0; i < n; i++) {
      if (await isLive()) return true;
      if (i < n - 1) await wait();
    }
    return false;
  };
  if (await poll(checks)) return { status: "live" };
  const staged = (await getItem(cfg, itemId)).fieldData || {};
  const live = (await getItem(cfg, itemId, { live: true })).fieldData || {};
  if (staged[field] !== audioUrl) return { status: "not-live", reason: "the saved post does not have the new link" };
  const other = [...new Set([...Object.keys(staged), ...Object.keys(live)])].filter((k) => k !== field && !same(staged[k], live[k]));
  if (other.length) {
    return { status: "not-live", reason: `link saved but not live; not published because the post has other unpublished edits (${other.join(", ")})` };
  }
  await publishItem(cfg, itemId);
  return (await poll(checks * 2)) ? { status: "published" } : { status: "not-live", reason: "published the post, but the live item still has no link" };
}

/** Set ONLY the audio URL field on the live item. The job's only CMS write; off by default. */
export async function patchLiveAudioUrl(cfg, itemId, audioUrl) {
  assertWebflowId(itemId);
  const collectionId = assertWebflowId(cfg.webflow.collectionId, "WEBFLOW_COLLECTION_ID");
  if (!/^https:\/\//.test(audioUrl)) throw new Error("Audio URL must start with https://");
  await webflowJson(
    `${API}/collections/${collectionId}/items/${itemId}/live`,
    {
      method: "PATCH",
      headers: { ...authHeaders(cfg), "content-type": "application/json" },
      body: JSON.stringify({ fieldData: { [cfg.webflow.audioUrlField]: audioUrl } }),
    },
    "update live item"
  );
}
