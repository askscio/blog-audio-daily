// Cloud Storage access token for the job.
//
// Always a DOWNSCOPED token (config/gcs-access-boundary.json): Google limits it
// to read, list and create inside gs://glean-assets/marketing/Blog Audios/.
// It cannot delete, overwrite, or touch any other folder or bucket.

import { execFile } from "node:child_process";
import path from "node:path";
import { ROOT } from "./config.js";

let cached = null; // { token, expiresAtMs }

function mintDownscopedToken() {
  return new Promise((resolve, reject) => {
    execFile(
      "bash",
      [path.join(ROOT, "scripts", "gcs-downscoped-token.sh")],
      { timeout: 60_000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`Could not get a downscoped GCS token: ${String(stderr || err.message).trim().slice(0, 300)}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("Downscoped token script returned invalid JSON"));
        }
      }
    );
  });
}

export async function getGcsToken(cfg, { now = Date.now } = {}) {
  if (cfg.gcs.accessToken) return cfg.gcs.accessToken;
  if (cached && now() < cached.expiresAtMs - 5 * 60_000) return cached.token;
  const { access_token: token, expires_at: expiresAt } = await mintDownscopedToken();
  if (!token) throw new Error("Downscoped token script returned no token");
  cached = { token, expiresAtMs: Number(expiresAt) * 1000 };
  return token;
}

export function _resetTokenCache() {
  cached = null;
}
