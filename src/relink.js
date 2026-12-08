// Correct old Webflow Audio Links (SRE request): links to the Blog Audios folder on
// storage.googleapis.com are changed to the same file on assets.glean.com.
//
// Dry run by default. A link changes only after checking that the assets.glean.com
// URL serves the same file (HTTP 200, audio content type, same size as the old URL).
// Only the Audio Link field is written. Every change is saved with its old value in
// runs/relink-*.json; `relink --revert <file>` puts the old values back.

import fs from "node:fs";
import path from "node:path";
import { listLivePosts, patchLiveAudioUrl } from "./webflow.js";
import { encodeObjectPath } from "./utils.js";

const CHECK_CONCURRENCY = 6;

export function legacyFolderPrefixes(cfg) {
  const folder = encodeObjectPath(cfg.gcs.prefix);
  return [
    `https://storage.googleapis.com/${cfg.gcs.bucket}/${folder}`,
    `https://storage.cloud.google.com/${cfg.gcs.bucket}/${folder}`,
  ];
}

/** The assets.glean.com URL for an old folder link, or null if the link is not one. */
export function assetsUrlFor(cfg, url) {
  if (typeof url !== "string") return null;
  for (const prefix of legacyFolderPrefixes(cfg)) {
    if (!url.startsWith(prefix)) continue;
    const file = url.slice(prefix.length);
    if (!file || /[/?#]/.test(file) || !/\.mp3$/i.test(file)) return null;
    return `${cfg.gcs.publicBaseUrl}/${encodeObjectPath(cfg.gcs.prefix)}${file}`;
  }
  return null;
}

export async function headInfo(url) {
  const res = await fetch(url, { method: "HEAD", redirect: "follow" });
  return {
    status: res.status,
    type: res.headers.get("content-type") || "",
    length: Number(res.headers.get("content-length")) || null,
  };
}

/** Does newUrl serve the same file as oldUrl? */
export async function checkSameFile(oldUrl, newUrl, head = headInfo) {
  let o;
  let n;
  try {
    [o, n] = await Promise.all([head(oldUrl), head(newUrl)]);
  } catch (err) {
    return { ok: false, reason: `check failed: ${err.message}` };
  }
  if (n.status !== 200) return { ok: false, reason: `assets.glean.com returned HTTP ${n.status}` };
  if (!/^audio\//i.test(n.type)) return { ok: false, reason: `assets.glean.com content type is "${n.type || "missing"}", not audio` };
  if (o.status === 200 && o.length && n.length && o.length !== n.length) {
    return { ok: false, reason: `size differs (old ${o.length} bytes, new ${n.length} bytes)` };
  }
  return { ok: true, bytes: n.length, oldStatus: o.status };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

function saveReport(cfg, report) {
  fs.mkdirSync(cfg.dirs.runs, { recursive: true });
  const stamp = report.startedAt.replace(/[:.]/g, "-");
  const file = path.join(cfg.dirs.runs, `relink-${stamp}${report.apply ? "" : "-dry"}${report.revertOf ? "-revert" : ""}.json`);
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  report.reportFile = file;
}

/** Find old storage.googleapis.com links, check them, and (with apply) change them. */
export async function relinkLegacy(cfg, { apply = false, only = null, head = headInfo } = {}) {
  const startedAt = new Date().toISOString();
  const posts = (await listLivePosts(cfg)).filter((p) => p.audioUrl);
  const assetsPrefix = `${cfg.gcs.publicBaseUrl}/`;
  const counts = { withLink: posts.length, alreadyAssets: 0, otherLinks: 0, legacy: 0 };
  const candidates = [];
  const rows = [];
  for (const p of posts) {
    if (only?.length && !only.some((o) => o === p.id || o === p.slug)) continue;
    const to = assetsUrlFor(cfg, p.audioUrl);
    if (to) {
      counts.legacy += 1;
      candidates.push({ id: p.id, slug: p.slug, from: p.audioUrl, to });
    } else if (p.audioUrl.startsWith(assetsPrefix)) {
      counts.alreadyAssets += 1;
    } else {
      counts.otherLinks += 1;
      rows.push({ id: p.id, slug: p.slug, from: p.audioUrl, status: "skipped", reason: "not a Blog Audios storage.googleapis.com link; left as is" });
    }
  }

  const checks = await mapLimit(candidates, CHECK_CONCURRENCY, (c) => checkSameFile(c.from, c.to, head));
  for (const [i, c] of candidates.entries()) {
    const check = checks[i];
    if (!check.ok) {
      rows.push({ ...c, status: "skipped", reason: check.reason });
      continue;
    }
    if (!apply) {
      rows.push({ ...c, status: "would-change", bytes: check.bytes });
      continue;
    }
    try {
      await patchLiveAudioUrl(cfg, c.id, c.to);
      rows.push({ ...c, status: "changed", bytes: check.bytes, at: new Date().toISOString() });
    } catch (err) {
      rows.push({ ...c, status: "failed", error: err.message });
    }
  }

  const report = { startedAt, finishedAt: new Date().toISOString(), apply, counts, rows };
  saveReport(cfg, report);
  return report;
}

/** Undo a relink run: put back the old link wherever the post still has the new one. */
export async function revertRelink(cfg, reportFile, { apply = false } = {}) {
  const startedAt = new Date().toISOString();
  const source = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  const changed = (source.rows || []).filter((r) => r.status === "changed");
  const live = new Map((await listLivePosts(cfg)).map((p) => [p.id, p]));
  const rows = [];
  for (const r of changed) {
    const current = live.get(r.id)?.audioUrl || null;
    const base = { id: r.id, slug: r.slug, from: r.to, to: r.from };
    if (current !== r.to) {
      rows.push({ ...base, status: "skipped", reason: "link was changed again since; left as is" });
    } else if (!apply) {
      rows.push({ ...base, status: "would-change" });
    } else {
      try {
        await patchLiveAudioUrl(cfg, r.id, r.from);
        rows.push({ ...base, status: "changed", at: new Date().toISOString() });
      } catch (err) {
        rows.push({ ...base, status: "failed", error: err.message });
      }
    }
  }
  const report = { startedAt, finishedAt: new Date().toISOString(), apply, revertOf: reportFile, counts: { inReport: changed.length }, rows };
  saveReport(cfg, report);
  return report;
}

export function formatRelink(report, maxPerStatus = 20) {
  const by = (s) => report.rows.filter((r) => r.status === s);
  const c = report.counts;
  const head = report.revertOf
    ? `REVERT ${report.apply ? "" : "(dry run) "}of ${report.revertOf}`
    : `RELINK ${report.apply ? "" : "(dry run) "}${report.startedAt}\n  posts with an audio link ${c.withLink} | already assets.glean.com ${c.alreadyAssets} | storage.googleapis.com ${c.legacy} | other ${c.otherLinks}`;
  const lines = [head];
  lines.push(`  ${report.apply ? "changed" : "would change"} ${by(report.apply ? "changed" : "would-change").length} | skipped ${by("skipped").length} | failed ${by("failed").length}`);
  for (const status of ["failed", "skipped", report.apply ? "changed" : "would-change"]) {
    const list = by(status);
    for (const r of list.slice(0, maxPerStatus)) {
      lines.push(`  - [${status}] ${r.slug}${r.error || r.reason ? `: ${r.error || r.reason}` : ` -> ${r.to}`}`);
    }
    if (list.length > maxPerStatus) lines.push(`  ... ${list.length - maxPerStatus} more [${status}] (see the report file)`);
  }
  lines.push(`  report: ${report.reportFile}`);
  return lines.join("\n");
}
