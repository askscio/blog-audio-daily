// Pronunciation review helper (offline): shows up to 2 places each word appears in a
// `review --json` file, so you can tell how it is used (e.g. "IT" the department vs "IT'S").
//
//   node scripts/review-context.cjs out/review.json IT PO Zhou
const fs = require("fs");
const due = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const words = process.argv.slice(3);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\&/]/g, "\\$&");
for (const w of words) {
  let shown = 0;
  for (const p of due) {
    const re = new RegExp(`(^|[^A-Za-z0-9])${esc(w)}(?![A-Za-z0-9])`, "g");
    let m;
    while ((m = re.exec(p.text)) && shown < 2) {
      shown++;
      console.log(`${w.padEnd(16)} ${p.slug.slice(0, 22).padEnd(22)} …${p.text.slice(Math.max(0, m.index - 55), m.index + 65).replace(/\n/g, " ")}…`);
    }
  }
}
