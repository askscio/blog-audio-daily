// Cloud Storage: create-only uploads into ONE folder. Nothing else.
//
// - The only write is uploadObject(), sent with ifGenerationMatch=0: Google
//   creates the object only if no object with that name exists. It never overwrites.
// - Nothing here removes, moves, copies or edits an existing object;
//   scripts/check-no-delete.mjs fails `npm test` if such a call appears.
// - Every object name is checked against ALLOWED_PREFIX before any request.
// - The token is downscoped (src/token.js), so Google also refuses deletes and
//   anything outside the folder.

import crypto from "node:crypto";
import { ALLOWED_BUCKET, ALLOWED_PREFIX } from "./config.js";
import { getGcsToken } from "./token.js";
import { upstreamError } from "./utils.js";

const OBJECTS_API = `https://storage.googleapis.com/storage/v1/b/${ALLOWED_BUCKET}/o`;
const UPLOAD_API = `https://storage.googleapis.com/upload/storage/v1/b/${ALLOWED_BUCKET}/o`;
const FILE_RE = /^[a-z0-9][a-z0-9-]{0,180}\.mp3$/;

/** Throws unless `name` is a lowercase .mp3 directly inside the allowed folder. */
export function assertAllowedObject(name) {
  if (typeof name !== "string" || !name.startsWith(ALLOWED_PREFIX)) {
    throw new Error(`Refusing object outside "${ALLOWED_PREFIX}": ${name}`);
  }
  const file = name.slice(ALLOWED_PREFIX.length);
  if (!FILE_RE.test(file)) {
    throw new Error(`Refusing object name (must be a lowercase .mp3 directly in the folder): ${name}`);
  }
  return name;
}

/** Object metadata if it exists, else null. Read-only. */
export async function objectExists(cfg, name) {
  assertAllowedObject(name);
  const token = await getGcsToken(cfg);
  const res = await fetch(`${OBJECTS_API}/${encodeURIComponent(name)}?fields=name,size,md5Hash,generation`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await upstreamError("GCS", "check object", res);
  return res.json();
}

/** Create-only upload. Returns { created: false } if the object already exists. */
export async function uploadObject(cfg, name, bytes) {
  assertAllowedObject(name);
  const token = await getGcsToken(cfg);

  const boundary = `gcsb-${crypto.randomBytes(12).toString("hex")}`;
  const metadata = JSON.stringify({
    name,
    contentType: "audio/mpeg",
    // Names include a content hash, so a file's bytes never change.
    cacheControl: "public, max-age=31536000, immutable",
  });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: audio/mpeg\r\n\r\n`
    ),
    Buffer.from(bytes),
    Buffer.from(`\r\n--${boundary}--`),
  ]);

  const res = await fetch(`${UPLOAD_API}?uploadType=multipart&ifGenerationMatch=0`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (res.status === 412) return { created: false, reason: "already-exists" };
  if (!res.ok) throw await upstreamError("GCS", "upload", res);

  const meta = await res.json();
  const md5 = crypto.createHash("md5").update(bytes).digest("base64");
  if (meta.md5Hash && meta.md5Hash !== md5) {
    throw new Error(`Uploaded ${name} but its checksum does not match the local file`);
  }
  return { created: true, generation: meta.generation, size: Number(meta.size) || bytes.length };
}
