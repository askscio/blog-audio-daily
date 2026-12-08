// Which posts to convert, from the command line:
//   slug or Webflow item ID      my-post   65f0c0ffee0123456789abcd
//   blog URL                     https://www.glean.com/blog/my-post   (last path segment)
//   @file                        one target per line; blank lines and # comments ignored

import fs from "node:fs";

export function normalizeTarget(raw) {
  const t = String(raw || "").trim();
  if (!/^https?:\/\//i.test(t)) return t;
  try {
    const parts = new URL(t).pathname.split("/").filter(Boolean);
    return decodeURIComponent(parts[parts.length - 1] || "");
  } catch {
    return t;
  }
}

export function parseTargets(args, readFile = (f) => fs.readFileSync(f, "utf8")) {
  const out = [];
  for (const arg of args) {
    if (arg.startsWith("@")) {
      for (const line of readFile(arg.slice(1)).split(/\r?\n/)) {
        const t = line.replace(/#.*/, "").trim();
        if (t) out.push(normalizeTarget(t));
      }
    } else {
      out.push(normalizeTarget(arg));
    }
  }
  return [...new Set(out.filter(Boolean))];
}
