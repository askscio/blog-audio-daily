import crypto from "node:crypto";

export function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/**
 * Object-name-safe slug: lowercase letters, digits and hyphens only, so the
 * object name can never leave the folder or carry URL-significant characters.
 * (From the old blog-audio app, askscio/blog-audio.)
 */
export function safeSlug(slug, fallback) {
  const s = String(slug || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/g, "");
  return s || String(fallback || "post").toLowerCase();
}

/** "marketing/Blog Audios/x.mp3" -> "marketing/Blog%20Audios/x.mp3" (for public URLs). */
export function encodeObjectPath(name) {
  return name.split("/").map(encodeURIComponent).join("/");
}

/** Error for a failed upstream call. Includes a short slice of the response body. */
export async function upstreamError(service, action, res) {
  let detail = "";
  try {
    detail = (await res.text()).replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    // body unreadable: the status code is enough
  }
  const err = new Error(`${service} ${action} failed (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);
  err.status = res.status;
  return err;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
