// Pronunciation review: a post is voiced only after its words were checked.
//
//   review                 posts due for audio whose current text is not reviewed,
//                          with the words the term finder flags (pendingTerms)
//   dictionary add         add only UNUSUAL words: ones not said the way they are
//                          written (dictionary-edit.js). Words said as written get
//                          no entry, so the dictionary stays small.
//   review --done <post>   record the review (and which flagged words got no entry)
//
// Reviewing before the first conversion avoids paying twice (voice, hear a wrong
// word, fix, voice again).
// Reviews are stored per post as the hash of its written text (state/reviews.json),
// so an edit to the post needs a new review. The term finder misses plain
// capitalised names ("Grok", "Okta"), so reviewers also read the text.

import { listLivePosts } from "./webflow.js";
import { analyzePost } from "./detect.js";
import { findTermCandidates } from "./terms.js";
import { loadManifest, loadReviews, saveReviews } from "./manifest.js";
import { dictionaryFor, dueKind, matchesAny, baseline, autoBaselineWindowMs, notEligibleReason } from "./pipeline.js";

export function pendingTerms(a, dictionary) {
  return findTermCandidates([{ slug: a.slug, narration: a.narration }], dictionary).map(({ term, count, example }) => ({ term, count, example }));
}

/**
 * Posts due for audio (or the given targets) not yet reviewed for their current text. Webflow read
 * only. Old posts that will not be converted automatically (AUTO_CONVERT_MAX_AGE_DAYS) are left out.
 */
export async function dueForReview(cfg, { only = null, now = Date.now() } = {}) {
  const dictionary = dictionaryFor(cfg);
  let manifest = loadManifest(cfg.dirs.state);
  // No state yet: list what the first run's automatic baseline leaves due (nothing is saved).
  if (!manifest?.baselineAt && cfg.autoBaseline) {
    manifest = (await baseline(cfg, { keepRecentWithoutAudioMs: autoBaselineWindowMs(cfg), save: false, now })).manifest;
  }
  const reviews = loadReviews(cfg.dirs.state);
  const posts = await listLivePosts(cfg);
  if (only?.length) {
    const unknown = only.filter((o) => !posts.some((p) => matchesAny(p, [o])));
    if (unknown.length) throw new Error(`No live post matches: ${unknown.join(", ")}`);
  }
  const due = [];
  for (const post of posts) {
    if (only?.length && !matchesAny(post, only)) continue;
    const a = analyzePost(post, dictionary);
    if (a.error) continue;
    const kind = only?.length ? "picked" : manifest ? dueKind(cfg, a, manifest) : null;
    if (!kind || reviews[a.id]?.textHash === a.textHash) continue;
    if (kind !== "picked" && notEligibleReason(cfg, a, kind, manifest, now)) continue;
    due.push({
      id: a.id,
      slug: a.slug,
      title: a.title,
      kind,
      chars: a.chars,
      lastPublished: a.lastPublished,
      pendingTerms: pendingTerms(a, dictionary),
      text: a.narration,
    });
  }
  return due.sort((x, y) => String(y.lastPublished || "").localeCompare(String(x.lastPublished || "")));
}

/** Record the review of each target's current text, with the flagged words left without an entry. */
export async function markReviewed(cfg, targets, { by = "cli" } = {}) {
  const dictionary = dictionaryFor(cfg);
  const posts = await listLivePosts(cfg);
  const reviews = loadReviews(cfg.dirs.state);
  const results = [];
  for (const target of targets) {
    const post = posts.find((p) => matchesAny(p, [target]));
    if (!post) {
      results.push({ target, status: "not-found" });
      continue;
    }
    const a = analyzePost(post, dictionary);
    if (a.error) {
      results.push({ target, slug: a.slug, status: "skipped", reason: a.error });
      continue;
    }
    const saidAsWritten = pendingTerms(a, dictionary).map((p) => p.term);
    reviews[a.id] = { slug: a.slug, textHash: a.textHash, at: new Date().toISOString(), by, saidAsWritten };
    results.push({ target, slug: a.slug, status: "reviewed", saidAsWritten });
  }
  if (results.some((r) => r.status === "reviewed")) saveReviews(cfg.dirs.state, reviews);
  return results;
}
