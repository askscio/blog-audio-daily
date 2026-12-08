// Add-only edits to config/pronunciations.json (used by the review step).
//   addEntries  new { term, say | ipa | cmu, ... } entries
//   markOk      terms checked that need no entry (spokenCorrectly)
// Existing entries are never changed or removed. The whole file is validated
// before it is written, so a bad entry is refused, not saved.

import fs from "node:fs";
import { validateDictionary } from "./pronounce.js";

const key = (term) => String(term).trim().replace(/\s+/g, " ").toLowerCase();

function read(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  data.terms ??= [];
  data.spokenCorrectly ??= [];
  return data;
}

function write(file, data, modelId) {
  const problems = validateDictionary(data, { modelId });
  if (problems.length) throw new Error(`Not saved; the dictionary would be invalid:\n  - ${problems.join("\n  - ")}`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, formatDictionary(data));
  fs.renameSync(tmp, file);
}

/** Add entries. Refuses terms that already have an entry or are marked ok. */
export function addEntries(file, entries, { modelId } = {}) {
  const data = read(file);
  const has = new Set(data.terms.map((e) => key(e.term)));
  const ok = new Set(data.spokenCorrectly.map(key));
  const problems = [];
  for (const e of entries) {
    if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.term !== "string") {
      problems.push(`not an entry object with a "term": ${JSON.stringify(e)}`);
      continue;
    }
    if (has.has(key(e.term))) problems.push(`"${e.term}" already has an entry (existing entries are not changed here)`);
    else if (ok.has(key(e.term))) problems.push(`"${e.term}" is already marked spokenCorrectly`);
    has.add(key(e.term));
  }
  if (problems.length) throw new Error(`Nothing added:\n  - ${problems.join("\n  - ")}`);
  data.terms.push(...entries);
  write(file, data, modelId);
  return entries.map((e) => e.term);
}

/** Mark terms as needing no entry. Already-ok terms are skipped; terms with an entry are refused. */
export function markOk(file, terms, { modelId } = {}) {
  const data = read(file);
  const has = new Set(data.terms.map((e) => key(e.term)));
  const ok = new Set(data.spokenCorrectly.map(key));
  const conflicts = terms.filter((t) => has.has(key(t)));
  if (conflicts.length) throw new Error(`Nothing marked: ${conflicts.map((t) => `"${t}"`).join(", ")} already ha${conflicts.length > 1 ? "ve entries" : "s an entry"}`);
  const added = [];
  for (const t of terms) {
    const term = String(t).trim();
    if (!term || ok.has(key(term))) continue;
    ok.add(key(term));
    added.push(term);
  }
  if (added.length) {
    data.spokenCorrectly.push(...added);
    write(file, data, modelId);
  }
  return added;
}

// START: formatter (one line per entry, like the hand-written file)
export function formatDictionary(data) {
  const str = JSON.stringify;
  const entry = (e) => `{ ${Object.entries(e).map(([k, v]) => `${str(k)}: ${str(v)}`).join(", ")} }`;
  const parts = [];
  if (data._help !== undefined) {
    parts.push(Array.isArray(data._help) ? `  "_help": [\n${data._help.map((l) => `    ${str(l)}`).join(",\n")}\n  ]` : `  "_help": ${str(data._help)}`);
  }
  parts.push(data.terms.length ? `  "terms": [\n${data.terms.map((e) => `    ${entry(e)}`).join(",\n")}\n  ]` : `  "terms": []`);
  const ok = data.spokenCorrectly || [];
  const rows = [];
  let row = "";
  for (const t of ok.map((t) => str(t))) {
    if (row && row.length + t.length + 2 > 96) {
      rows.push(row);
      row = "";
    }
    row += row ? `, ${t}` : t;
  }
  if (row) rows.push(row);
  parts.push(rows.length ? `  "spokenCorrectly": [\n${rows.map((r) => `    ${r}`).join(",\n")}\n  ]` : `  "spokenCorrectly": []`);
  return `{\n${parts.join(",\n")}\n}\n`;
}
// END: formatter
