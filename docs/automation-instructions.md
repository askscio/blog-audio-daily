# Glean automation: settings and instructions

Copy of the live automation, read from Glean on 2026-12-08. Use it to recreate the automation
on another Mac (see [HANDOVER.md](HANDOVER.md), "Set it up"). If you change the automation in
Glean, update this file too.

| Setting | Value |
|---|---|
| Name | Blog audio: new & changed posts (every 2 hours) |
| Folder (repository) | the clone of this repository |
| Schedule | `0 */2 * * *` (every 2 hours, on the hour; changed from every 30 minutes on 2026-12-08). Run it by hand any time with "Run now" |
| Timezone | Asia/Kolkata |
| Access | Full access (headless runs cannot answer approval prompts; the upload needs gcloud to write `~/.config/gcloud`) |
| Missed runs | Run one catch-up run |
| Memory | Off |
| Mode | Standalone |
| Status | Active |

## Instructions (paste exactly)

```text
Blog audio job for this project folder (every 2 hours). Before any post is voiced, add its unusual words to the pronunciation dictionary, so no credits are spent on audio that must be redone.

1. Run: node src/cli.js review --json
   It lists posts that need audio (new, text changed, or republished without audio) and have not had a pronunciation review. Old posts that will not be converted (published more than 7 days ago, no audio) are already left out. If the list is empty, go to step 4.
2. For each listed post, newest first (all of them; there is no limit on word checks, only on conversions):
   a. Read its "text" and its "pendingTerms" (words a heuristic flagged; it misses plain names, so read the whole text).
   b. Find the unusual words: words a standard English voice would NOT say the way they are written. Examples: an acronym said as a word (RAG -> "rag"), a brand or product with an unusual pronunciation (NVIDIA), a non-English name, a term with symbols or punctuation (Glean:GO).
      Skip everything said as written: ordinary words, acronyms spelled letter by letter (AI, API, CRM), and names read as spelled. Do not add these anywhere.
      For each unusual word not already in config/pronunciations.json, run:
        node src/cli.js dictionary add '{"term":"<as written>","ipa":"/<IPA>/","say":"<plain-words fallback>","note":"added by automation for <slug>"}'
      Use only "say" (no ipa) for terms with symbols or punctuation, such as "Glean:GO" -> "Glean Go". Never change or remove existing entries. If an add is refused, fix the entry and retry once.
   c. Run: node src/cli.js review --done <slug>
3. Run: npm run dictionary
   If it reports a problem, report it and stop without converting.
4. Run exactly: bash scripts/daily.sh
5. Report: each post reviewed and every entry added (term -> ipa / say), then the summary daily.sh prints (uploaded, held for review, deferred, skipped, failed, credits, today) and the run report path. If nothing was due and nothing was uploaded, reply with one line. If the summary has a SIGN-IN NEEDED line, start your report with it. If it only says "still waiting for Google sign-in" (the reminder was already shown today) and nothing was reviewed, added or uploaded, reply with one line.

Rules:
- The only file you may change is config/pronunciations.json, and only with `node src/cli.js dictionary add`. Do not edit code, .env, or files in state/ or runs/ by hand.
- Do not run any other command that touches Cloud Storage, ElevenLabs or Webflow (no say, convert, relink, baseline, dictionary --sync). Never run gcloud or gsutil yourself.
- Never delete, move or overwrite anything, in the bucket or in this folder.
- If a command fails, report the error and stop. Do not work around it.
```

## Notes

- Last changed 2026-12-09: sign-in reminder once a day (step 5). Before that (2026-12-08): no
  limit on word checks (limits apply to conversions only), old posts left out of the word
  check, label "every 2 hours".
- Replacing the instructions of an existing automation can switch it to **paused**. After any
  edit, check that the status is still **active**.
- The automation reviews words itself (steps 1 to 3), so posts are not held as `needs-review`
  for long. Posts converted by hand in chat follow the same review steps (README,
  "Convert posts by hand").
