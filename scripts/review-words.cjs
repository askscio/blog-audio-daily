// Pronunciation review helper (offline). For each post in a `review --json` file, lists the
// words the term finder flagged, plus capitalised words mid-sentence (names and brands the
// finder misses). Words already in config/pronunciations.json are left out.
//
//   node src/cli.js review --json <slugs...> > out/review.json
//   node scripts/review-words.cjs out/review.json
//   node scripts/review-context.cjs out/review.json <word...>   # see each word in context
//
// Run from the project root.
const fs = require("fs");
const due = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const dict = JSON.parse(fs.readFileSync("config/pronunciations.json", "utf8"));
const known = new Set([...dict.terms.map((t) => t.term.toLowerCase()), ...(dict.spokenCorrectly || []).map((s) => s.toLowerCase())]);
for (const p of due) {
  console.log(`\n## ${p.slug} [${p.kind}] ${p.chars} chars`);
  console.log("flagged:", p.pendingTerms.map((t) => `${t.term}(${t.count})`).join(", ") || "none");
  const flagged = new Set(p.pendingTerms.map((t) => t.term));
  const caps = {};
  const re = /(?<![.!?:]\s)(?<!^)(?<!\n)\b([A-Z][a-z][A-Za-z\u2019'-]*)\b/g;
  for (const m of p.text.matchAll(re)) {
    const w = m[1];
    if (!flagged.has(w) && !known.has(w.toLowerCase())) caps[w] = (caps[w] || 0) + 1;
  }
  console.log("capitalised mid-sentence:", Object.entries(caps).sort((a, b) => b[1] - a[1]).map(([w, c]) => `${w}(${c})`).join(", "));
}
