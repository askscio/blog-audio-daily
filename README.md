# Blog audio

Adds narrated audio to glean.com blog posts. Every 30 minutes a Glean automation (Glean
desktop app on a Mac):

1. finds live Webflow posts that are **new**, whose **written text changed**, or that were
   **republished without audio**;
2. reviews each one's **unusual words** (not said the way they are written) and adds them to
   the pronunciation dictionary **before** any audio is made, so no credits go on audio that
   must be redone;
3. narrates it with ElevenLabs (`eleven_v4`), uploads the MP3 to
   `gs://glean-assets/marketing/Blog Audios/`, and writes
   `https://assets.glean.com/marketing/Blog%20Audios/<file>` into the post's **Audio Link**.

Nothing in the bucket is ever deleted, moved or overwritten, and nothing outside that folder
is touched. Older posts are converted by hand with the same commands.

- **Handover, setup from scratch, and recreating the automation:** [docs/HANDOVER.md](docs/HANDOVER.md)
- **The automation's exact instructions:** [docs/automation-instructions.md](docs/automation-instructions.md)
- **Rules for AI agents working in this folder:** [AGENTS.md](AGENTS.md)

## How it works

```mermaid
flowchart LR
    A[Webflow: live posts] --> B[Narration text]
    B --> C{Due? new / text changed / republished without audio}
    C -- no --> Z[Skip: no credits]
    C -- yes --> R{Words reviewed?}
    R -- no --> H[Held: needs-review]
    R -- yes --> L{Within run and daily limits?}
    L -- no --> W[Deferred to next run or day]
    L -- yes --> P[Apply pronunciation dictionary]
    P --> T[ElevenLabs TTS]
    T --> O[Copy in out/]
    O --> U[Create-only upload]
    U --> M[state/manifest.json]
    M --> K[Webflow Audio Link, live]
    K --> V{Live page has it?}
    V -- no, only the link differs --> X[Publish the post]
    V -- no, other edits pending --> N[Report WEBFLOW LINK NOT LIVE]
```

- **What counts as a change:** the written narration text (`textHash`). Formatting, images,
  embeds and `{{component}}` tokens are stripped first (rules in `src/narration.js`), so edits
  that would not change the audio cost nothing. Dictionary edits do not re-voice posts that
  already have audio (`REVOICE_ON_DICTIONARY_CHANGE=false`).
- **Republished posts:** a post published again without a text change gets audio only if it
  has none (`AUDIO_FOR_REPUBLISHED=true`).
- **Review gate:** a due post is held as `needs-review` (nothing spent) until its words were
  reviewed (`REVIEW_BEFORE_CONVERT=true`). See [Pronunciation review](#pronunciation-review-before-converting).
- **File names:** `marketing/Blog Audios/<slug>-<hash>.mp3`, where the hash is of the spoken
  text. A new version of a post gets a new file; old files stay.
- **Baseline:** `npm run baseline` records every current post as done, so the first run does
  not regenerate the archive. Runs refuse to start without it.
- **Spend guards:** per run at most `MAX_POSTS_PER_RUN` (5) posts and `MAX_CHARS_PER_RUN`
  (150,000 characters). Per local day, across all runs, at most `MAX_POSTS_PER_DAY` (10) posts
  and `MAX_CHARS_PER_DAY` (300,000) billed credits, kept in `state/daily-spend.json`. Extra
  posts wait, newest first. Hand-picked `convert` ignores the daily limits but counts toward
  them. Posts over `MAX_POST_CHARS` (50,000) are skipped. `eleven_v4` bills about 0.22 credits
  per character.
- **No double spending:** each MP3 is saved in `out/` before upload. If the upload fails, the
  next run uploads that file without calling ElevenLabs again.
- **Webflow link** (`WEBFLOW_WRITEBACK=true` in production; code default `false`): only the
  Audio Link field (slug `testing-audio-link`) is written, on the live item. Webflow
  sometimes accepts the live write without publishing it, so the job then checks the live
  item. If the saved post differs from the live one only in the Audio Link, it publishes that
  post; if it has other unpublished edits, it publishes nothing and the summary shows
  `WEBFLOW LINK NOT LIVE`.
- **Link host:** SRE requires `https://assets.glean.com`; any other `PUBLIC_BASE_URL`
  (including storage.googleapis.com) is rejected.
- **Quiet runs:** a run with nothing to do only reads Webflow and writes no report file.

## Commands

| Command | Calls | Spends credits |
|---|---|---|
| `npm test` | nothing (offline fakes) | no |
| `npm run check` | nothing | no |
| `npm run posts -- [--missing] [text]` | Webflow (read) | no |
| `npm run transcript -- <slug> [--written]` | Webflow (read) | no |
| `npm run terms` | Webflow (read) | no |
| `npm run review -- [--json] [targets]` | Webflow (read) | no |
| `node src/cli.js review --done <targets>` | writes `state/reviews.json` | no |
| `node src/cli.js dictionary add '<json>'...` | writes `config/pronunciations.json` (add-only) | no |
| `node src/cli.js dictionary ok <term>...` | writes `config/pronunciations.json` | no |
| `npm run dictionary` | nothing | no |
| `node src/cli.js dictionary --sync` | ElevenLabs dictionary (create/update, no audio) | no |
| `node src/cli.js say "<text>"` | ElevenLabs (MP3 in `out/previews/`, no upload) | **yes**, a few (max 500 characters) |
| `npm run baseline` | Webflow (read) | no |
| `npm run plan` | Webflow (read) | no |
| `node src/cli.js plan --check-bucket` | Webflow + folder (read) | no |
| `node src/cli.js convert <targets> --dry-run` | Webflow (read) | no (shows the cost) |
| `node src/cli.js convert <targets> --local` | Webflow, ElevenLabs (MP3s in `out/`, no upload) | **yes** |
| `node src/cli.js convert <targets>` | Webflow, ElevenLabs, folder, Webflow write | **yes** (free for MP3s already in `out/`) |
| `npm run daily` (`scripts/daily.sh`) | Webflow, ElevenLabs, folder, Webflow write | **yes** |
| `npm run relink -- [--apply]` | Webflow (read; **write** with `--apply`), public HEAD requests | no |
| `node scripts/review-words.cjs <review.json>` | nothing | no |
| `node scripts/review-context.cjs <review.json> <word...>` | nothing | no |

Targets are slugs, Webflow item IDs, blog URLs, or `@file` (one per line, `#` comments).
Runs with something to do write `runs/<timestamp>.json` (`-dry.json` for dry runs);
`daily.sh` also appends to `logs/daily-<date>.log`.

## Pronunciation

Some terms are said differently than they are written. List them in one file,
[`config/pronunciations.json`](config/pronunciations.json). The blog post is never changed.
Each entry is one of two kinds:

- **`say`** (plain words): replaced in the text sent to ElevenLabs. Works with every model and
  is deterministic, so most entries use it.
- **`ipa` or `cmu`** (phonetic): sent to ElevenLabs as a phoneme rule in an ElevenLabs
  pronunciation dictionary that the job **creates and updates by itself** (below). Works with
  `eleven_v4` and `eleven_v4_turbo` (also `eleven_flash_v2`, `eleven_v3`). Other models ignore
  phoneme rules; there the entry's optional `say` is used, and an entry without `say` is an
  error, never a silent mispronunciation.

```json
{ "term": "SaaS", "say": "sass" },
{ "term": "B2B", "say": "B to B", "note": "business-to-business" },
{ "term": "LLM", "say": "L L M", "plural": true },
{ "term": "nginx", "say": "engine x", "matchCase": false, "note": "also NGINX, Nginx" },
{ "term": "tomato", "ipa": "/təˈmeɪtoʊ/", "say": "tuh may toe", "matchCase": false }
```

| Field | Meaning |
|---|---|
| `term` | As written in posts. Whole words only: `GCP` matches `GCP` and `GCP's`, not `GCPs` or `XGCP`. Spaces match any whitespace. |
| `say` | Plain words the voice reads correctly. Letters with spaces (`G C P`), sounds as words (`oh auth`). No `[ ] < > { }`. |
| `ipa` / `cmu` | Phonetic spelling (IPA like `/təˈmeɪtoʊ/`, or CMU like `T AH0 M EY1 T OW2`). One of the two. `say` is an optional fallback for other models. |
| `matchCase` | Default `true`. `false` also matches `glean`, `GLEAN`, and so on. |
| `plural` | `say` entries only. `true` also matches `LLMs` and says `L L Ms`; or give the spoken plural as text. For `ipa`/`cmu`, add the plural as its own entry. |
| `note` | Optional comment (who added it, for which post). |

Longest match wins (`Glean Tau` before `Tau`), and replaced text is never replaced again.
Phoneme rules apply to the text after `say` replacements. Case-sensitive entries such as `IT`
also match `IT'S`, so check all-caps headings before adding one.

### Pronunciation review before converting

With `REVIEW_BEFORE_CONVERT=true` (default) a due post is held until its words were reviewed.

1. `npm run review` lists the waiting posts, newest first, with the words the term finder
   flags (`--json` adds the full text). The finder misses plain names such as "Grok", so
   also read the text, or use `node scripts/review-words.cjs <review.json>`, which adds
   capitalised words mid-sentence (names and brands).
2. Add entries **only for unusual words: ones not said the way they are written** (an
   acronym said as a word, a brand with an odd pronunciation, a non-English name, a number
   with a unit or range, a term with symbols):
   `node src/cli.js dictionary add '{"term":"APAC","say":"Ay-pac","note":"added for <slug>"}'`.
   Words said as written (ordinary words, acronyms spelled out like AI or API) get nothing.
   `dictionary add` only adds (never changes or removes an entry) and validates the whole
   file before saving.
3. `node src/cli.js review --done <slug>` records the review, with the flagged words left as
   written. Reviews are kept per text (`state/reviews.json`), so an edit to the post needs a
   new review.
4. The next run (or `convert`) voices it. `convert --no-review` skips the check.

Run `review --done` and `convert` one after the other, never at the same time: `convert`
reads the reviews when it starts.

Optional: `dictionary ok <term>` hides a word from the `terms`/`review` lists
(`spokenCorrectly`); it is not sent to ElevenLabs.

### ElevenLabs pronunciation dictionary (automatic)

Nobody creates it by hand. When an `ipa`/`cmu` entry is in use, the job:

1. creates a dictionary named **"Glean blog audio"** from the rules on the first conversion
   (`POST /v1/pronunciation-dictionaries/add-from-rules`);
2. replaces its rules whenever those entries change (`POST .../{id}/set-rules`, a new version);
3. pins that exact version on every text-to-speech request (`pronunciation_dictionary_locators`).

The id and version are kept in `state/elevenlabs-dictionary.json`. If that file is lost (new
machine, CI), the job finds its dictionary again by name and the "Managed by blog-audio-daily"
marker in its description, so no duplicates. It only ever changes dictionaries carrying that
marker, and never removes one. Edit the JSON file, not the dictionary in ElevenLabs: changes
made there are replaced on the next sync. Sync happens only right before audio is generated
(`run`, `convert`, `say`). If it fails, nothing is voiced and the posts are retried next run.

### Model

`ELEVENLABS_MODEL_ID=eleven_v4` (default): up to 100,000 characters per request, so every post
within `MAX_POST_CHARS` is one request. `eleven_v4_turbo` also works; the job splits turbo
posts at section headings into requests of about 3,900 characters. Changing the model changes
the narrator's sound for newly voiced posts; old MP3s are not regenerated.

## Convert posts by hand (older posts, tests)

```sh
npm run posts -- --missing                         # posts without audio, newest first, with length
node src/cli.js review --json <slugs> > out/review.json
node scripts/review-words.cjs out/review.json      # words to check
node scripts/review-context.cjs out/review.json <word...>
node src/cli.js dictionary add '<json>' ...        # unusual words only
node src/cli.js convert <slugs> --dry-run          # cost + dictionary hits
node src/cli.js review --done <slugs>              # then, separately:
source scripts/safe-shell.sh && node src/cli.js convert <up to 5 slugs>
```

- Targets run in the order given. If any target matches no live post, nothing runs.
- The run limits apply (5 posts, 150,000 characters). Convert bigger lists in batches of 5.
- `--local` makes the MP3s in `out/` without uploading; a later `convert` uploads the same
  files free.
- Audio status in `posts`: `linked` (Webflow link to the Blog Audios folder), `other-link`
  (a link elsewhere), `uploaded` (uploaded, Webflow not linked yet), `local` (`--local` MP3
  only), `none`.

## Bucket safety

Three layers, all limited to `gs://glean-assets/marketing/Blog Audios/`:

| Layer | Where | Enforced by |
|---|---|---|
| Downscoped token: read, list and create only, in that folder only | [`config/gcs-access-boundary.json`](config/gcs-access-boundary.json), `scripts/gcs-downscoped-token.sh` | Google |
| Create-only upload (`ifGenerationMatch=0`), name must be `<folder>/<lowercase>.mp3` | `src/gcs.js` | code |
| Static check: fails on any delete/move/rewrite call or a widened boundary | `scripts/check-no-delete.mjs` (in `npm test`) | tests |

Overwriting needs delete permission, so the token cannot overwrite either. Your own gcloud
account keeps its normal rights outside the job. The bucket also has 7-day soft delete.

### No-delete terminal

```sh
source scripts/safe-shell.sh   # prompt shows [gcs-safe]
gcs_safe_status                # confirms the folder is reachable
gcs_safe_off                   # back to your normal gcloud login
```

While it is on, every `gcloud` command in that terminal (and every script it starts) uses the
downscoped token. A guard also refuses `gcloud storage rm/mv` and similar delete commands, and
any `gs://` path outside the folder, before they run. `gsutil` is disabled.

List with a wildcard: `gcloud storage ls "gs://glean-assets/marketing/Blog Audios/*"`.
A bare folder path (`.../Blog Audios/`) prints nothing, because gcloud first checks outside the
folder, which the token denies.

## Old storage.googleapis.com links

`npm run relink` (report only) and `npm run relink -- --apply` changed old
storage.googleapis.com Audio Links to the same file on assets.glean.com (done 2026-12-07). Each
file is checked first (HTTP 200, audio, same size); only the Audio Link is written; the old
values are saved in `runs/relink-*.json`, and `node src/cli.js relink --revert <file> --apply`
puts them back.

## Where it runs

- **Glean automation on a Mac** (current): "Blog audio: new & changed posts (every 30 min)",
  `*/30 * * * *` Asia/Kolkata. It reviews words for due posts, then runs
  `bash scripts/daily.sh`. Runs only while the Glean app is open and the Mac is awake; a
  missed run happens when it opens again. How to recreate it: [docs/HANDOVER.md](docs/HANDOVER.md).
- **No on-publish trigger:** Webflow webhooks need a public HTTPS endpoint, which a Mac does
  not have. The 30-minute schedule is the substitute.
- **GitHub Actions** (`.github/workflows/daily.yml`): optional, inactive until keyless sign-in
  (Workload Identity Federation) is set up. Never run it alongside the Mac automation.

## Files

| Path | Purpose |
|---|---|
| `src/cli.js` | Commands (`node src/cli.js help`) |
| `src/pipeline.js` | Run, convert, baseline, post list, limits, report and summary |
| `src/review.js` | Pronunciation review gate (`review`, `review --done`) |
| `src/dictionary-edit.js` | `dictionary add` / `dictionary ok` (add-only, validated) |
| `src/pronounce.js` | Pronunciation dictionary: validate, match, replace, phoneme rules |
| `src/eleven-dictionary.js` | Creates/updates the ElevenLabs pronunciation dictionary |
| `src/terms.js` | Finds words that may need an entry |
| `src/detect.js` | Text and spoken hashes, file name, new/changed/unchanged |
| `src/narration.js` | HTML to narration text (from askscio/blog-audio) |
| `src/tts.js` | ElevenLabs text to speech |
| `src/webflow.js` | Webflow read, Audio Link write, live check and publish |
| `src/gcs.js` | Create-only upload, read-only existence check |
| `src/token.js` | Downscoped Cloud Storage token |
| `src/manifest.js` | `state/manifest.json`, run lock |
| `src/relink.js` | One-off storage.googleapis.com → assets.glean.com link fix |
| `src/targets.js`, `src/utils.js`, `src/config.js` | Target parsing, helpers, configuration and hard limits |
| `config/pronunciations.json` | The pronunciation dictionary (committed) |
| `config/gcs-access-boundary.json` | The folder-only, no-delete token boundary |
| `scripts/daily.sh` | Entry point for the automation |
| `scripts/safe-shell.sh`, `scripts/gcs-downscoped-token.sh` | No-delete gcloud session and token |
| `scripts/check-no-delete.mjs` | Static safety check (part of `npm test`) |
| `scripts/review-words.cjs`, `scripts/review-context.cjs` | Offline helpers for the word review |
| `state/` | Manifest, reviews, daily spend, ElevenLabs dictionary id (gitignored; hand it over) |
| `out/`, `runs/`, `logs/`, `.gcloud-safe/` | MP3 copies, run reports, logs, safe gcloud config (gitignored) |
