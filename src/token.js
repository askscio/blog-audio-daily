// Cloud Storage access token for the job.
//
// Always a DOWNSCOPED token (config/gcs-access-boundary.json): Google limits it
// to read, list and create inside gs://glean-assets/marketing/Blog Audios/.
// It cannot delete, overwrite, or touch any other folder or bucket.

import { execFile } from "node:child_process";
import path from "node:path";
import { ROOT } from "./config.js";

let cached = null; // { token, expiresAtMs }
let signInFailure = null; // { err, atMs }: do not re-run the script for every post of a run

// The gcloud sign-in expired or is missing (Glean ends gcloud sign-ins after 18 hours). Only the
// user can fix it, with `gcloud auth login` in their own Terminal; runs voice posts anyway and
// upload them once the sign-in works again.
export class SignInNeededError extends Error {
  constructor(message, account) {
    super(message);
    this.name = "SignInNeededError";
    this.code = "GCS_SIGN_IN";
    this.account = account || null;
  }
}

const SIGN_IN_RE = /not usable|no gcloud account|Reauthentication|gcloud auth login/i;
const SIGN_IN_RETRY_MS = 5 * 60_000;

export function tokenError(text) {
  const full = String(text || "").trim();
  const message = full.slice(0, 300);
  if (SIGN_IN_RE.test(full)) {
    const account = full.match(/gcloud auth login (\S+@[\w.-]*\w)/)?.[1];
    return new SignInNeededError(`Google sign-in needed for uploads: ${message}`, account);
  }
  return new Error(`Could not get a downscoped GCS token: ${message}`);
}

function mintDownscopedToken(cfg) {
  const script = cfg.gcs.tokenScript || path.join(ROOT, "scripts", "gcs-downscoped-token.sh");
  return new Promise((resolve, reject) => {
    execFile("bash", [script], { timeout: 60_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        reject(tokenError(stderr || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("Downscoped token script returned invalid JSON"));
      }
    });
  });
}

export async function getGcsToken(cfg, { now = Date.now } = {}) {
  if (cfg.gcs.accessToken) return cfg.gcs.accessToken;
  if (cached && now() < cached.expiresAtMs - 5 * 60_000) return cached.token;
  if (signInFailure && now() - signInFailure.atMs < SIGN_IN_RETRY_MS) throw signInFailure.err;
  let minted;
  try {
    minted = await mintDownscopedToken(cfg);
  } catch (err) {
    if (err instanceof SignInNeededError) signInFailure = { err, atMs: now() };
    throw err;
  }
  signInFailure = null;
  const { access_token: token, expires_at: expiresAt } = minted;
  if (!token) throw new Error("Downscoped token script returned no token");
  cached = { token, expiresAtMs: Number(expiresAt) * 1000 };
  return token;
}

export function _resetTokenCache() {
  cached = null;
  signInFailure = null;
}
