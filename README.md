# Blog audio

Adds narrated audio to glean.com blog posts. Every 2 hours a Glean automation (Glean
desktop app on a Mac):

1. finds live Webflow posts that are **new**, whose **written text changed**, or that were
   **republished without audio**, and keeps only those that should get audio: a **publication
   date within the last 7 days**, or a text change on a post that **already has audio**. Old
   posts that someone bulk-publishes get no word check and no audio;
2. reviews each one's **unusual words** (not said the way they are written) and adds them to
   the pronunciation dictionary **before** any audio is made, so no credits go on audio that
   must be redone (no limit on word checks; the limits below apply to conversions only);
3. narrates it with ElevenLabs (`eleven_v4`), uploads the MP3 to
   `gs://glean-assets/marketing/Blog Audios/`, and writes
   `https://assets.glean.com/marketing/Blog%20Audios/<file>` into the post's **Audio Link**.

Nothing in the bucket is ever deleted, moved or overwritten, and nothing outside that folder
is touched. Older posts are converted by hand with the same commands.

Each run with something to report posts the details to the Slack channel
`#glean-blog-readouts-automation`, and posts can be converted from there (see [Slack](#slack)).

- **Handover for a new owner (plain language, with the prompt to paste into Glean):** [docs/HANDOVER.md](docs/HANDOVER.md)
- **The automation's exact instructions:** [docs/automation-instructions.md](docs/automation-instructions.md)
- **Rules for AI agents working in this folder:** [AGENTS.md](AGENTS.md)

## How it works

```mermaid
flowchart LR
    A[Webflow: live posts] --> B[Narration text]
    B --> C{Due? new / text changed / republished without audio}
    C -- no --> Z[Skip: no credits]
    C -- yes --> E{Published in the last 7 days, or has audio and the text changed?}
    E -- no --> Y[Old post: recorded as done, no word check, no audio]
    E -- yes --> R{Words reviewed?}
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
- **Which posts get audio automatically** (decided before any word check or spend, by the
  post's own **Publication Date** field, not the date it was last published):
  - new posts, and posts republished without audio (`AUDIO_FOR_REPUBLISHED=true`): only if the
    publication date is within `AUTO_CONVERT_MAX_AGE_DAYS` (7) days;
  - a post whose text changed: if it already has audio (any age), else as above;
  - hand-picked `convert`: always.

  Others (old posts published for the first time, republished or edited in bulk) are counted
  as "old posts not converted", recorded as done, and listed in the run report; they show up
  again only if they are published again. A post first published with an old publication date
  (back-dated) also needs converting by hand.
- **Review gate:** a due post is held as `needs-review` (nothing spent) until its words were
  reviewed (`REVIEW_BEFORE_CONVERT=true`). See [Pronunciation review](#pronunciation-review-before-converting).
- **File names:** `marketing/Blog Audios/<slug>-<hash>.mp3`, where the hash is of the spoken
  text. A new version of a post gets a new file; old files stay.
- **Baseline:** the list of posts already handled (`state/manifest.json`). With no state (new
  owner, new Mac), the first run creates it automatically (`AUTO_BASELINE=true`): every live
  post is recorded as done, except posts without audio whose publication date is within
  `AUTO_CONVERT_MAX_AGE_DAYS` (7 days), which stay due. `plan` and `review` show this without saving anything. `npm run baseline` does
  the same by hand; `AUTO_BASELINE=false` makes runs refuse until it was run.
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
| `node src/cli.js slack-preview [report.json]` | nothing (shows the Slack message of a saved run) | no |
| `node src/cli.js slack-daily [--preview]` | Webflow (read); writes `runs/slack-daily.md`, `state/slack-daily.json` (not with `--preview`) | no |
| `node src/cli.js slack-cursor [--set <ts> \| --claim <ts>]` | writes `state/slack-cursor.json`, `state/slack-claims/` | no |
| `node src/cli.js slack-canvas [--write] [<slug to keep ticked>...]` | Webflow (read); `--write` saves `out/slack-canvas/part-N.md` | no |
| `node src/cli.js slack-canvas --parse <file>` | nothing (ticked slugs from a saved canvas read) | no |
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

Every post live on 2026-12-08 (365) had its words checked once and is recorded as reviewed
(`state/reviews.json`), with their unusual words in the dictionary. Converting one of them
needs no new word check unless its text changed since; `review` lists only what is left.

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
  `--no-limit` lifts them for the targets given; Slack conversions use it (no cap on how many).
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

- **Glean automation on a Mac** (current): "Blog audio: new & changed posts (every 2 hours)",
  `0 */2 * * *` Asia/Kolkata ("Run now" in Glean runs it at once). It reviews words for due posts, then runs
  `bash scripts/daily.sh`. Runs only while the Glean app is open and the Mac is awake; a
  missed run happens when it opens again. How to recreate it: [docs/HANDOVER.md](docs/HANDOVER.md).
- **Slack commands:** a second automation, "Blog audio: Slack commands (every 15 min)",
  `*/15 * * * *` Asia/Kolkata, reads the Slack channel for commands (see [Slack](#slack)).
- **No on-publish trigger:** Webflow webhooks need a public HTTPS endpoint, which a Mac does
  not have. The 2-hour schedule, plus "Run now" or a Slack `run`, is the substitute.

## Slack

Channel `#glean-blog-readouts-automation` (private, ID `C0CR8L15XGT`). Both automations use
Glean's Slack tools; the **Glean** bot posts. Setup and IDs: [docs/automation-instructions.md](docs/automation-instructions.md).

- **After every run** the 2-hour automation posts `runs/slack-message.md`.
  - **Summary** (emoji lines): what it checked and found; Converted, Waiting and Problems
    counts; posts without audio, with a link to the list; credits this run and today.
  - **Converted in this run:** each post as a link, then Listen (the MP3), length,
    characters, cost and dictionary words; or "None."
  - **Problems, Waiting, Skipped, Old posts edited**, when there are any (one line per post).
  - **Published in the last `SLACK_RECENT_DAYS` (30) days without audio:** each with Why.
  - **Still without audio:** a bold "Open the list to convert posts" link (the canvas),
    then the newest `SLACK_LIST_MAX` (5) posts with date and cost, and "…and N more".

  Post titles are Markdown links (`[title](url)`), which Glean turns into Slack links, so
  the long URLs stay hidden. The message is about 2,000 characters.

  `run`, `convert` and `plan` write that file; a run that stops with an error writes a short
  "stopped" message instead; `daily.sh` empties it first. The automations post it with the
  POST block in [docs/slack-post.md](docs/slack-post.md) (codemode), so it is never retyped.
  Preview: `node src/cli.js slack-preview`.
- **Once a day** (the first scheduled run at or after `SLACK_DAILY_HOUR`, 10:00) it also posts
  `runs/slack-daily.md` from `node src/cli.js slack-daily`: every run since the last summary,
  in labelled sections: Got audio, Problems (failed posts, Webflow link problems, Google
  sign-in, runs that stopped with an error, from `state/run-errors.jsonl`), Waiting, Skipped,
  Not converted automatically (old posts edited or published again), and Totals (credits
  used, posts without audio, the list link). A quiet day says "All quiet". Preview:
  `node src/cli.js slack-daily --preview` (changes nothing).
- **Commands** (posted as a plain channel message, not in a thread; only from the owner's Slack
  user ID; checked every 15 minutes, all day):

  | Message | Does | Credits |
  |---|---|---|
  | `plan` | shows what the next run would convert | no |
  | `run` | the 2-hour job now (word check, then `daily.sh`) | yes, if posts are due |
  | `convert <link or slug> ...` | any number of posts by hand (`convert --no-limit`), same steps as "Convert posts by hand" | **yes** |
  | `list` | rebuilds the canvas below and posts its link | no |

  Each command is claimed once (`slack-cursor --claim`, one file per message in
  `state/slack-claims/`), so an overlapping "Run now" never handles it twice. The reply starts
  with "Re: `<command>`". `convert` counts toward the daily limits.
- **Canvas "Blog posts without audio"** (`F0CRF50T74J`,
  https://askscio.slack.com/docs/TGLEMJFFG/F0CRF50T74J): every live post without audio, newest
  first, with its date, length and estimated credits, and a tick box. Ticking a box is the
  "convert" button (Slack messages from Glean can't have real buttons). The Slack commands
  automation checks the list every 15 minutes, all day (while the Mac is awake). It converts
  every ticked post (no limit), posts
  "Re: posts ticked in the list" with the result, and rebuilds the list. Ticked posts count
  toward the daily limits; a big batch fills the day, and new posts then wait until midnight.
  How it reads and rebuilds the canvas: [docs/slack-canvas.md](docs/slack-canvas.md).
- **GitHub Actions** (`.github/workflows/daily.yml`): optional, inactive until keyless sign-in
  (Workload Identity Federation) is set up. Never run it alongside the Mac automation. See
  [GitHub Actions (optional)](#github-actions-optional).

## Setup (developers)

Prerequisites: macOS, Node.js 22+ (tested on 24), `jq`, `curl`, `git`, the Google Cloud SDK
(found in `~/google-cloud-sdk/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, or `GCLOUD_BIN`),
and the Glean desktop app for the automation.

```sh
git clone https://github.com/askscio/blog-audio-daily.git && cd blog-audio-daily
npm ci
cp .env.example .env && open -e .env    # paste the 4 keys from the team password manager
gcloud auth login <you>@glean.com       # in your own terminal (browser sign-in)
npm test && npm run check
source scripts/safe-shell.sh && gcs_safe_status && gcs_safe_off   # expect "list ... allowed"
npm run plan                            # with no state: shows the automatic baseline
```

Then create the automation exactly as in
[docs/automation-instructions.md](docs/automation-instructions.md) (AGENTS.md, "Recreating
the Glean automation", lists the checks). Only one copy may be active.

Access the job needs: a Webflow site token with CMS read and write; a team ElevenLabs key
(text to speech, pronunciation dictionaries) and the fixed voice ID; a glean.com Google account
with `roles/storage.objectViewer` and `roles/storage.objectCreator` on
`gs://glean-assets/marketing/Blog Audios/` (the downscoped token never adds access).

## State

`state/` is gitignored and local to the Mac that runs the job. It does not need to be handed
over: with no state, the first run rebuilds the baseline from Webflow (above), and every real
run checks the bucket before voicing, so an MP3 that already exists for the same text is
linked, not paid for again.

| File | Holds | If missing |
|---|---|---|
| `manifest.json` | Each post's text hash, MP3 name and status | Automatic baseline on the next run. Posts edited but not yet re-voiced at that moment are treated as done |
| `reviews.json` | Pronunciation reviews per post text | Due posts are reviewed again |
| `daily-spend.json` | Today's posts and credits | Today's tally restarts at 0 |
| `elevenlabs-dictionary.json` | ElevenLabs dictionary id and version | Found again by name in the same ElevenLabs account; created in a new one |
| `run.lock` | Present only during a run | Replaced automatically if older than 6 hours |
| `sign-in-notice.json` | Day the sign-in reminder was last shown | The reminder is shown again on the next waiting run |
| `waiting-upload.json` | Posts voiced while the sign-in had expired (MP3 in `out/`) | Waiting posts that are new and at most 7 days old still upload; older ones and hand-picked ones need `convert <slug>` (reuses the MP3, no credits) |
| `slack-cursor.json`, `slack-claims/` | Last Slack channel message handled; one file per command taken | The Slack commands automation skips commands ("Slack cursor not set") until `slack-cursor --set <ts>` |
| `slack-daily.json`, `run-errors.jsonl` | When the last daily Slack summary was made; runs that stopped with an error | The next summary covers the last 24 hours; no stopped runs are listed |

The old Audio Links from the 2026-12-07 relink are in `runs/relink-2026-12-07T21-13-18-342Z.json`
and `runs/relink-2026-12-07T21-14-05-604Z.json` on the original Mac (for `relink --revert`).

State is not committed to git on purpose: the automation would have to push to GitHub on
every run (unattended writes, conflicts with branch protection and with a second copy), and
the automatic baseline plus the bucket check make it unnecessary.

## Troubleshooting (technical)

| Symptom | Cause | Fix |
|---|---|---|
| `SIGN-IN NEEDED` / `waiting for sign-in N` | Glean ends gcloud sign-ins after 18 hours (security policy; it cannot be extended). The run voices due posts anyway (also hand-picked and Slack conversions), keeps the MP3s in `out/`, records them in `state/waiting-upload.json`, and shows the reminder once per local day (`state/sign-in-notice.json`), also as a macOS notification (`NOTIFY=true`, via osascript, shown as "Script Editor"); later runs print one short line | `gcloud auth login <you>@glean.com` in your own terminal. The next run (or "Run now", or `run` in Slack) uploads every waiting MP3 and writes its Webflow Audio Link, with no new credits, whatever the post's age or the day's limits (summary: `upload after sign-in N`) |
| `Unable to create private file ... credentials.db` | Sandbox blocks writes to `~/.config/gcloud` | The automation needs Full access; in chat, allow write access to `~/.config/gcloud` |
| `could not write config file .git/config: Operation not permitted` | Sandbox protects `.git/config` | Run that git command with escalated permission |
| Posts stay `needs-review` | Automation paused, or its review step failed | Check the automation is active; review by hand |
| `old posts not converted N` | New/republished/edited posts whose Publication Date is more than `AUTO_CONVERT_MAX_AGE_DAYS` ago and have no audio (listed under `notEligible` in the run report) | Expected after a bulk republish. Convert by hand if wanted |
| `deferred ... daily limit reached` | `MAX_POSTS_PER_DAY` / `MAX_CHARS_PER_DAY` reached (hand-picked posts count) | Wait for local midnight, or raise the limit in `.env` |
| `WEBFLOW LINK NOT LIVE: ... other unpublished edits` | The post has someone's unpublished edits | Link is saved; publish the post in Webflow when the editor agrees |
| `WEBFLOW LINK NOT LIVE: published the post, but ...` | Webflow slow to publish | Check the page later; publish in Webflow if still missing |
| `Another run is in progress (state/run.lock)` | A run is active, or one crashed | Wait; a lock older than 6 hours is replaced |
| `Configuration problems: ...` | Missing or invalid `.env` value | Fix the named variable (`npm run check`) |
| `sync-failed` | ElevenLabs dictionary update failed | Nothing was voiced; retried next run |
| ElevenLabs 401 / quota | Key revoked or credits used up | Replace the key or add credits; failed posts retry |

## GitHub Actions (optional)

`.github/workflows/daily.yml` can replace the Mac. It is inactive. To use it:

1. A Google Cloud project admin creates a Workload Identity Pool and a GitHub OIDC provider
   restricted to this repository (`attribute.repository == "askscio/blog-audio-daily"`).
2. The bucket owner grants that principal set `roles/storage.objectViewer` and
   `roles/storage.objectCreator` with an IAM condition on
   `resource.name.startsWith("projects/_/buckets/glean-assets/objects/marketing/Blog Audios/")`.
3. Repository variables: `GCP_WORKLOAD_IDENTITY_PROVIDER`, `WEBFLOW_COLLECTION_ID`,
   `ELEVENLABS_VOICE_ID`, `WEBFLOW_WRITEBACK=true`, `REVIEW_BEFORE_CONVERT=false` (nobody
   reviews words in CI). Secrets: `WEBFLOW_API_TOKEN`, `ELEVENLABS_API_KEY`.
4. Run it by hand with `mode: plan`, then `mode: run`, then uncomment the schedule. State lives
   in the Actions cache; the first run creates the baseline automatically.
5. Pause the Glean automation. Never run both.

Not yet tested: whether Google's token downscoping accepts federated GitHub tokens.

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
| `src/token.js` | Downscoped Cloud Storage token; expired sign-in detection |
| `src/slack.js` | Slack messages (after a run with new audio, daily summary), command cursor and claims, canvas checklist (no Slack calls) |
| `src/notify.js` | macOS notification for the daily sign-in reminder |
| `src/manifest.js` | `state/manifest.json`, run lock |
| `src/relink.js` | One-off storage.googleapis.com → assets.glean.com link fix |
| `src/targets.js`, `src/utils.js`, `src/config.js` | Target parsing, helpers, configuration and hard limits |
| `config/pronunciations.json` | The pronunciation dictionary (committed) |
| `config/gcs-access-boundary.json` | The folder-only, no-delete token boundary |
| `scripts/daily.sh` | Entry point for the automation |
| `scripts/safe-shell.sh`, `scripts/gcs-downscoped-token.sh` | No-delete gcloud session and token |
| `scripts/check-no-delete.mjs` | Static safety check (part of `npm test`) |
| `scripts/review-words.cjs`, `scripts/review-context.cjs` | Offline helpers for the word review |
| `state/` | Manifest, reviews, daily spend, ElevenLabs dictionary id (gitignored; rebuilt automatically if missing) |
| `out/`, `runs/`, `logs/`, `.gcloud-safe/` | MP3 copies, run reports, logs, safe gcloud config (gitignored) |
