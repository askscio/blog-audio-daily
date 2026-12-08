// HTML -> clean narration text, and splitting it into TTS-sized chunks.
// Copied unchanged from the old blog-audio app (askscio/blog-audio, lib/narration.js). Every rule
// exists because it was found in real Glean blog content; check the archive
// before removing one.


import { parse } from "node-html-parser";

// Tag names that indicate a block of text is really pasted markup
// (Finsweet-richtext tables, styled divs, embed fragments) — markup never
// belongs in narration, wherever it appears in the block.
// Webflow/Finsweet rich-text component placeholders: {{richtext-cta-component}},
// {{richtext-banner-component}}, {{...inlineStylesToDebug}} etc. These are
// swapped for real components in the browser, so to the API they are literal
// text — and must never be narrated.
const COMPONENT_TOKEN = /\{\{[^}]{0,120}\}\}/g;

// Invisible characters Webflow leaves behind: zero-width joiner/space, BOM,
// soft hyphen, bidi marks. An "empty" paragraph often contains only a ZWJ,
// which would otherwise survive as a stray spoken fragment.
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/g;

// Square brackets are interpreted by eleven_v3 as AUDIO TAGS — performance
// instructions ([whispers], [excited]) rather than words to speak — so any
// bracketed prose in an article can silently change the delivery. Converting
// them to parentheses keeps the meaning ("[Type] — [Audience]") while making
// tag interpretation impossible on any model.
const SQUARE_BRACKETS = /[\[\]]/g;

// Decorative emoji/pictographs — skipped rather than voiced.
const EMOJI =
  /[\u{1F300}-\u{1FAFF}\u{1F000}-\u{1F2FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{20E3}]/gu;

const MARKUP_FRAGMENT =
  /<\/?(table|thead|tbody|tfoot|tr|td|th|div|span|section|article|style|script|iframe|figure|figcaption|img|video|audio|form|button|svg|nav|aside)\b/i;

export function htmlToBlocks(html) {
  const root = parse(html);

  // Pass 1 — demolition: elements that should never be narrated.
  root
    .querySelectorAll(
      "img, figure, figcaption, iframe, script, style, table, form, video, audio, pre, svg, button, nav, aside, noscript"
    )
    .forEach((n) => n.remove());

  // Site-specific junk removal — add selectors as you discover them
  // in /narration dry runs, e.g.:
  // root.querySelectorAll(".cta, .related-posts, .newsletter-signup").forEach((n) => n.remove());

  // Pass 2 — harvest: only genuine prose blocks.
  const parts = [];
  root.querySelectorAll("h1, h2, h3, h4, p, li, blockquote").forEach((el) => {
    const isHeading = /^h[1-4]$/i.test(el.rawTagName || "");
    if (el.querySelector("p, li, h1, h2, h3, h4")) return; // avoid nested duplicates

    const text = el.text
      .replace(/\u00a0/g, " ") // non-breaking spaces -> normal spaces
      .replace(INVISIBLE, "") // zero-width joiners/spaces, BOM, soft hyphens
      .replace(COMPONENT_TOKEN, " ") // {{richtext-cta-component}} etc.
      .replace(EMOJI, " ") // decorative pictographs
      .replace(/\s+/g, " ")
      .trim();
    // Drop blocks with no pronounceable content (e.g. a paragraph that held
    // only a zero-width joiner, an emoji, or a component token).
    if (!/[\p{L}\p{N}]/u.test(text)) return;

    // Raw HTML pasted AS TEXT (Finsweet richtext etc.): whole-block markup.
    if (text.startsWith("<") && /<\/[a-z]/i.test(text)) return;

    // Markup FRAGMENTS anywhere in the block — catches pasted HTML that
    // Webflow split across multiple paragraphs (partial tags, table rows).
    if (MARKUP_FRAGMENT.test(text)) return;

    // Blocks that are only a bare URL — nothing to narrate.
    if (/^(https?:\/\/|www\.)\S+$/i.test(text)) return;

    // Strip parenthetical URLs inside sentences: "our guide (https://...)".
    const cleaned = text
      .replace(/\s*\((?:https?:\/\/|www\.)[^)]*\)/gi, "")
      .replace(SQUARE_BRACKETS, (m) => (m === "[" ? "(" : ")"))
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) return;

    // Force sentence-ending punctuation so TTS pauses between blocks.
    const spoken = /[.!?:;]$/.test(cleaned) ? cleaned : cleaned + ".";
    parts.push({ type: isHeading ? "heading" : "text", text: spoken });
  });

  return parts;
}

/** Narration text (blocks joined by blank lines). */
export function htmlToNarration(html) {
  return htmlToBlocks(html)
    .map((b) => b.text)
    .join("\n\n");
}

export function chunkText(text, maxLen = 8000) {
  const paragraphs = text.split(/\n\n+/).filter((p) => p.trim());
  const total = paragraphs.reduce((n, p) => n + p.length + 2, 0);

  // If it fits in one request, never split — a single generation has no seams.
  if (total <= maxLen) return [text.trim()].filter(Boolean);

  // Balance chunks instead of greedily filling to the cap. Greedy filling
  // leaves a tiny orphan tail (e.g. 4500 + 300 chars), and short chunks are
  // where voice models sound most unlike their neighbours. Aiming at
  // total/chunkCount keeps every chunk a similar, substantial size.
  const chunkCount = Math.ceil(total / maxLen);
  const target = Math.ceil(total / chunkCount);

  const chunks = [];
  let current = "";
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const p of paragraphs) {
    if (p.length > maxLen) {
      // A single paragraph longer than one request: split on sentence ends.
      flush();
      let rest = p;
      while (rest.length > maxLen) {
        // Prefer a sentence boundary; `cut` is the index of the "." so the
        // slice must end at cut + 1 — hence search within maxLen - 1.
        let cut = rest.lastIndexOf(". ", maxLen - 1);
        let piece;
        if (cut >= maxLen * 0.5) {
          piece = rest.slice(0, cut + 1); // include the period
          rest = rest.slice(cut + 1);
        } else {
          // No usable sentence break: cut at the last space before the cap so
          // we never split a word, and never exceed maxLen.
          let space = rest.lastIndexOf(" ", maxLen);
          if (space <= 0) space = maxLen;
          piece = rest.slice(0, space);
          rest = rest.slice(space);
        }
        chunks.push(piece.trim());
        rest = rest.trim();
      }
      current = rest;
      continue;
    }
    const candidate = current ? current + "\n\n" + p : p;
    // Close the chunk once it passes the balanced target (or would exceed the
    // hard cap), so paragraph boundaries stay the only cut points.
    if (current && (candidate.length > maxLen || current.length >= target)) {
      flush();
      current = p;
    } else {
      current = candidate;
    }
  }
  flush();
  return chunks;
}

/**
 * Detect repeated content in narration text.
 *
 * If audio repeats itself, the cause is almost always one of:
 *   1. the source article genuinely contains the text twice, or
 *   2. extraction harvested the same block twice.
 * Both show up here, BEFORE any credits are spent. If this returns nothing
 * and the audio still repeats, the duplication happened at the TTS stage.
 */
export function detectRepetition(text) {
  const findings = [];

  // 1. Identical blocks (paragraph/heading repeated verbatim).
  const blocks = text.split(/\n\n+/).map((b) => b.trim()).filter((b) => b.length > 40);
  const seen = new Map();
  for (const b of blocks) {
    const key = b.toLowerCase().replace(/\s+/g, " ");
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  for (const [key, count] of seen) {
    if (count > 1) {
      findings.push({ kind: "duplicate-block", count, snippet: key.slice(0, 90) });
    }
  }

  // 2. A long passage appearing twice (catches whole-article duplication even
  //    when block boundaries differ).
  const flat = text.toLowerCase().replace(/\s+/g, " ");
  // Probe scales with the text so short posts are checked too.
  const probeLen = Math.max(40, Math.min(120, Math.floor(flat.length / 4)));
  if (flat.length > probeLen * 2) {
    const probe = flat.slice(0, probeLen); // opening of the article
    if (flat.indexOf(probe, probeLen) !== -1) {
      findings.push({ kind: "article-restarts", count: 2, snippet: probe.slice(0, 90) });
    }
    const mid = flat.slice(Math.floor(flat.length / 2), Math.floor(flat.length / 2) + probeLen);
    const first = flat.indexOf(mid);
    if (first !== -1 && flat.indexOf(mid, first + probeLen) !== -1) {
      findings.push({ kind: "duplicate-passage", count: 2, snippet: mid.slice(0, 90) });
    }
  }

  return findings;
}

/**
 * Split blocks into chunks, preferring SECTION HEADINGS as the cut points.
 *
 * Why this matters for quality: when a long post must be split, the audible
 * artefact is the voice resetting its tone at the boundary. If that boundary
 * sits at a heading, the reset is what a human narrator does anyway — pause,
 * new section, fresh energy — so it reads as intentional instead of as a
 * glitch. Cutting mid-section is what sounds wrong.
 *
 * Returns [{ text, startsAtHeading }] so callers can report seam quality.
 */
export function chunkBlocks(blocks, maxLen) {
  const totalLen = blocks.reduce((n, b) => n + b.text.length + 2, 0);
  if (totalLen <= maxLen) {
    return [{ text: blocks.map((b) => b.text).join("\n\n"), startsAtHeading: true }];
  }

  const chunkCount = Math.ceil(totalLen / maxLen);
  const target = Math.ceil(totalLen / chunkCount);

  const chunks = [];
  let current = [];
  let currentLen = 0;
  let startsAtHeading = blocks[0]?.type === "heading";

  const flush = (nextIsHeading) => {
    if (current.length) {
      chunks.push({ text: current.map((b) => b.text).join("\n\n"), startsAtHeading });
    }
    current = [];
    currentLen = 0;
    startsAtHeading = Boolean(nextIsHeading);
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const blockLen = block.text.length + 2;

    // A single block bigger than the cap: fall back to sentence splitting.
    if (blockLen > maxLen) {
      flush(false);
      for (const piece of chunkText(block.text, maxLen)) {
        chunks.push({ text: piece, startsAtHeading: false });
      }
      startsAtHeading = blocks[i + 1]?.type === "heading";
      continue;
    }

    const wouldExceed = currentLen + blockLen > maxLen;
    // Past the balanced target and a new section starts here -> ideal cut.
    const idealCut = currentLen >= target * 0.6 && block.type === "heading";

    if (current.length && (wouldExceed || idealCut)) flush(block.type === "heading");

    current.push(block);
    currentLen += blockLen;
  }
  flush(false);
  return chunks;
}