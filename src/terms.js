// Find words that may need a pronunciation entry: acronyms, mixed-case names,
// words with digits or symbols ("SaaS", "OpenAI", "M365", "C++", "Node.js").
// A heuristic list to REVIEW, not a verdict. Terms already in the dictionary
// (or listed in spokenCorrectly) are left out.

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}.+&'’/-]*[\p{L}\p{N}+]|[\p{L}\p{N}]/gu;

export function isCandidate(token) {
  if (/^\p{N}+([.,/-]\p{N}+)*$/u.test(token)) return false; // plain numbers and dates
  const upper = (token.match(/\p{Lu}/gu) || []).length;
  const letters = (token.match(/\p{L}/gu) || []).length;
  if (letters === 0) return false;
  if (upper >= 2) return true; // GCP, SaaS, OpenAI, SharePoint
  if (/\p{N}/u.test(token)) return true; // M365, GPT4o, 2FA
  if (/[\p{L}\p{N}][.+&/][\p{L}\p{N}+]|\+$/u.test(token)) return true; // Node.js, Q&A, C++, e.g
  return false;
}

/**
 * posts: [{ slug, narration }]. Returns [{ term, count, posts, example }] by count.
 */
export function findTermCandidates(posts, dictionary) {
  const found = new Map();
  for (const post of posts) {
    for (const m of post.narration.matchAll(TOKEN_RE)) {
      const token = m[0].replace(/['’]s$/u, "");
      // "e.g." is tokenised as "e.g", so also check with the trailing dot.
      if (!isCandidate(token) || dictionary.isKnown(token) || dictionary.isKnown(`${token}.`)) continue;
      let entry = found.get(token);
      if (!entry) {
        const start = Math.max(0, m.index - 40);
        entry = { term: token, count: 0, posts: new Set(), example: post.narration.slice(start, m.index + token.length + 40).replace(/\s+/g, " ").trim() };
        found.set(token, entry);
      }
      entry.count += 1;
      entry.posts.add(post.slug);
    }
  }
  return [...found.values()]
    .map((e) => ({ ...e, posts: e.posts.size }))
    .sort((a, b) => b.posts - a.posts || b.count - a.count || a.term.localeCompare(b.term));
}
