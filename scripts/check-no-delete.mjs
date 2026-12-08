#!/usr/bin/env node
// Static safety check (part of `npm test`). Fails if:
//   - code could delete, move, rewrite or overwrite Cloud Storage objects
//   - src/gcs.js uploads without ifGenerationMatch=0 or uses a non-POST method
//   - config/gcs-access-boundary.json allows more than read/list/create
//     inside gs://glean-assets/marketing/Blog Audios/
//
// Usage: node scripts/check-no-delete.mjs [projectRoot]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

// scripts/safe-shell.sh is the terminal guard: it names these commands in order to block them.
const SCAN = ["src", ".github/workflows", "scripts/daily.sh", "scripts/gcs-downscoped-token.sh"];

const FORBIDDEN = [
  [/["'`]DELETE["'`]/, "HTTP DELETE method"],
  [/\bstorage\s+(rm|mv)\b/, "gcloud storage rm/mv"],
  [/\bgsutil\b.*\b(rm|mv|rsync)\b/, "gsutil rm/mv/rsync"],
  [/delete-unmatched-destination-objects/, "rsync delete flag"],
  [/\b(rewriteTo|copyTo|compose)\b/, "server-side rewrite/copy/compose"],
  [/\bbuckets\s+(delete|update)\b/, "bucket delete/update"],
  [/(add|remove)-iam-policy-binding|set-iam-policy|setIamPolicy/, "IAM change"],
];

const ALLOWED_ROLES = new Set(["inRole:roles/storage.objectViewer", "inRole:roles/storage.objectCreator"]);
const BUCKET_RESOURCE = "//storage.googleapis.com/projects/_/buckets/glean-assets";

const problems = [];

function filesUnder(rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return [abs];
  return fs.readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && /\.(m?js|sh|ya?ml)$/.test(d.name))
    .map((d) => path.join(d.parentPath ?? d.path, d.name));
}

// START: forbidden patterns
for (const file of SCAN.flatMap(filesUnder)) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, i) => {
    for (const [re, label] of FORBIDDEN) {
      if (re.test(line)) problems.push(`${path.relative(root, file)}:${i + 1}: ${label}: ${line.trim()}`);
    }
  });
}
// END: forbidden patterns

// START: upload must be create-only POST
const gcsFile = path.join(root, "src", "gcs.js");
if (!fs.existsSync(gcsFile)) {
  problems.push("src/gcs.js is missing");
} else {
  const gcs = fs.readFileSync(gcsFile, "utf8");
  if (!gcs.includes("ifGenerationMatch=0")) problems.push("src/gcs.js: upload must use ifGenerationMatch=0 (create-only)");
  for (const m of gcs.matchAll(/method:\s*["'`](\w+)["'`]/g)) {
    if (m[1] !== "POST") problems.push(`src/gcs.js: only POST (create) is allowed, found ${m[1]}`);
  }
}
// END: upload must be create-only POST

// START: access boundary
const boundaryFile = path.join(root, "config", "gcs-access-boundary.json");
try {
  const rules = JSON.parse(fs.readFileSync(boundaryFile, "utf8")).accessBoundary?.accessBoundaryRules || [];
  if (!rules.length) problems.push("gcs-access-boundary.json: no rules");
  for (const [i, rule] of rules.entries()) {
    if (rule.availableResource !== BUCKET_RESOURCE) problems.push(`boundary rule ${i}: resource must be ${BUCKET_RESOURCE}`);
    for (const p of rule.availablePermissions || []) {
      if (!ALLOWED_ROLES.has(p)) problems.push(`boundary rule ${i}: permission not allowed: ${p}`);
    }
    const expr = rule.availabilityCondition?.expression || "";
    if (!expr.includes("objects/marketing/Blog Audios/")) problems.push(`boundary rule ${i}: must be limited to marketing/Blog Audios/`);
  }
} catch (err) {
  problems.push(`gcs-access-boundary.json: ${err.message}`);
}
// END: access boundary

if (problems.length) {
  console.error(`check-no-delete: FAILED\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}
console.log("check-no-delete: OK (create-only uploads, no delete paths, boundary limited to marketing/Blog Audios/)");
