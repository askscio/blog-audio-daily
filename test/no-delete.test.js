import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../src/config.js";
import { tempDir } from "./helpers.js";

const check = (root) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-no-delete.mjs"), root], { encoding: "utf8" });

test("the project passes the static no-delete check", () => {
  const r = check(ROOT);
  assert.equal(r.status, 0, r.stderr);
});

function copyProject() {
  const dir = tempDir();
  for (const rel of ["src", "config", "scripts"]) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  return dir;
}

test("fails if code adds a DELETE call", () => {
  const dir = copyProject();
  fs.writeFileSync(path.join(dir, "src", "oops.js"), 'await fetch(url, { method: "DELETE" });\n');
  const r = check(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP DELETE/);
});

test("fails if the upload stops being create-only", () => {
  const dir = copyProject();
  const file = path.join(dir, "src", "gcs.js");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("ifGenerationMatch=0", "x=1"));
  assert.equal(check(dir).status, 1);
});

test("fails if the access boundary is widened", () => {
  for (const widen of [
    (b) => b.accessBoundary.accessBoundaryRules[0].availablePermissions.push("inRole:roles/storage.objectAdmin"),
    (b) => delete b.accessBoundary.accessBoundaryRules[0].availabilityCondition,
    (b) => (b.accessBoundary.accessBoundaryRules[0].availableResource = "//storage.googleapis.com/projects/_/buckets/other"),
  ]) {
    const dir = copyProject();
    const file = path.join(dir, "config", "gcs-access-boundary.json");
    const boundary = JSON.parse(fs.readFileSync(file, "utf8"));
    widen(boundary);
    fs.writeFileSync(file, JSON.stringify(boundary));
    assert.equal(check(dir).status, 1);
  }
});

test("token script refuses a widened boundary before contacting Google", () => {
  const dir = tempDir();
  const file = path.join(dir, "boundary.json");
  const boundary = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "gcs-access-boundary.json"), "utf8"));
  boundary.accessBoundary.accessBoundaryRules[0].availablePermissions.push("inRole:roles/storage.objectAdmin");
  fs.writeFileSync(file, JSON.stringify(boundary));
  const r = spawnSync("bash", [path.join(ROOT, "scripts", "gcs-downscoped-token.sh")], {
    encoding: "utf8",
    env: { ...process.env, GCS_BOUNDARY_FILE: file, GCS_SOURCE_TOKEN: "unused", PATH: process.env.PATH },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing/);
});
