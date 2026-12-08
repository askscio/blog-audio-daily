# Handover: blog audio

This is the guide for whoever runs the blog audio job next. It explains what the job does,
who owns which piece, how to set it up on a new Mac, how to recreate the Glean automation,
and how to run and fix it day to day. The [README](../README.md) is the reference for every
command and setting.

## 1. What it does

Every 30 minutes a Glean automation on a Mac:

1. lists live glean.com blog posts (Webflow) that are new, whose written text changed, or that
   were republished without audio;
2. for each, reads the text and adds its **unusual words** (not said the way they are written)
   to [`config/pronunciations.json`](../config/pronunciations.json), then marks the post
   reviewed;
3. runs `bash scripts/daily.sh`: narration with ElevenLabs `eleven_v4`, create-only upload to
   `gs://glean-assets/marketing/Blog Audios/`, and the link
   `https://assets.glean.com/marketing/Blog%20Audios/<file>` written into the post's
   **Audio Link** field, then a check that the live page has it.

Older posts are converted by hand, in chat or with the CLI (section 7).

### Status on 2026-12-08

| Item | State |
|---|---|
| Automation | Active: "Blog audio: new & changed posts (every 30 min)" |
| Live posts | 353, of which 107 have audio (Audio Link set) |
| Recent posts (Jul 29 to Nov 30, 2026) | All 35 that had no audio were converted on 2026-12-07/08 (about 72,000 credits) |
| Older posts without audio | 246, about 1.86 million characters (roughly 410,000 credits). Convert by hand if wanted |
| Pronunciation dictionary | 48 entries: 40 `say` only, 8 with `ipa` (phoneme rules in the ElevenLabs dictionary "Glean blog audio") |
| Old storage.googleapis.com links | All 66 moved to assets.glean.com on 2026-12-07 (`relink`) |
| Tests | `npm test` 92/92, `npm run check` OK |

## 2. Systems, access and owners

| System | What the job needs | Who owns it / where to get it |
|---|---|---|
| Webflow, glean.com site, collection "Blog Posts" | Site API token with **CMS read and write**; the collection ID. Fields used: `article` (body), `testing-audio-link` ("Audio Link"), `publication-date`, `name`, `slug` | Website team (owner of the code and Webflow). The blog template already plays the file in Audio Link |
| ElevenLabs | Team-owned API key with text to speech and pronunciation dictionaries; the narrator **voice ID** (keep it fixed) | Marketing / website team account. Credits are billed here |
| Google Cloud Storage, bucket `glean-assets` | A glean.com Google account with `roles/storage.objectViewer` and `roles/storage.objectCreator` on `marketing/Blog Audios/` | The bucket belongs to another team. Ask the bucket owner or SRE. The job never needs more than this |
| assets.glean.com | Serves the same files as the bucket folder | SRE. They require assets.glean.com links, never storage.googleapis.com |
| Glean desktop app | Automations, plus chat for hand conversions | Each owner's own app and login |
| GitHub | The code: [`askscio/blog-audio-daily`](https://github.com/askscio/blog-audio-daily) (private, created 2026-12-08) | `askscio` org. The old Vercel app is `askscio/blog-audio`; this job reuses its narration rules |

Keys live only in `.env` (gitignored) and the team password manager. Never put them in git,
chat, tickets or docs.

## 3. How the pieces fit

```mermaid
flowchart LR
    G[Glean automation every 30 min] --> R[review --json]
    R --> D[dictionary add: unusual words]
    D --> RD[review --done]
    RD --> S[scripts/daily.sh]
    S --> W[(Webflow live posts)]
    S --> E[ElevenLabs eleven_v4]
    S --> B[(gs://glean-assets/marketing/Blog Audios/)]
    S --> L[Webflow Audio Link]
    B --> A[assets.glean.com]
    A --> P[glean.com/blog player]
```

Local state, in `state/` (gitignored, needed by every run):

| File | Holds | If lost |
|---|---|---|
| `manifest.json` | Every post's text hash, MP3 name and status | Runs refuse to start. `npm run baseline` rebuilds it, but posts changed since the last run are then treated as done |
| `reviews.json` | Pronunciation reviews per post text | Due posts are held as `needs-review` until reviewed again |
| `daily-spend.json` | Today's posts and credits (daily limits) | Today's tally restarts at 0 |
| `elevenlabs-dictionary.json` | ElevenLabs dictionary id and version | Found again by name ("Glean blog audio"), no duplicate |
| `run.lock` | Present only during a run | Replaced automatically if older than 6 hours |

Also keep `runs/relink-2026-12-07T21-13-18-342Z.json` and
`runs/relink-2026-12-07T21-14-05-604Z.json`: they hold the old Audio Links from the relink,
which `relink --revert` can restore.

## 4. Handing over (current owner)

1. Give the new owner access to `askscio/blog-audio-daily` (section 10).
2. Put the four keys (`WEBFLOW_API_TOKEN`, `WEBFLOW_COLLECTION_ID`, `ELEVENLABS_API_KEY`,
   `ELEVENLABS_VOICE_ID`) in the team password manager. Move them to team-owned accounts if
   they are personal.
3. Make sure the new owner's Google account has the folder access in section 2.
4. Send the new owner `state/` (all files) and the two `runs/relink-*.json` files through a
   shared drive. They hold no secrets, but they are not in git.
5. After the new owner's automation has completed one good run, **pause or delete yours**.
   Two automations would voice the same post twice: the second upload is refused (create-only),
   but its credits are already spent.

## 5. Set up a new Mac (new owner)

Prerequisites: macOS, the Glean desktop app, Node.js 22 or later (tested on 24), npm, `jq`,
`curl`, `git`, `gh`, and the Google Cloud SDK (`gcloud`; the scripts look in
`~/google-cloud-sdk/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, or set `GCLOUD_BIN`).

```sh
git clone https://github.com/askscio/blog-audio-daily.git
cd blog-audio-daily
npm ci
cp .env.example .env                  # fill in the four required values
gcloud auth login <you>@glean.com     # browser sign-in, in your own terminal
mkdir -p state runs
cp <handed-over>/state/* state/       # see section 3; or run `npm run baseline` instead
cp <handed-over>/relink-*.json runs/
npm test                              # offline, must pass
npm run check                         # configuration and safety check, no network
source scripts/safe-shell.sh && gcs_safe_status   # expect "list ... allowed"
gcs_safe_off
npm run plan                          # what the next run would do (Webflow read only)
npm run posts -- --missing | head     # posts without audio
```

No state to copy? `npm run baseline` marks every live post as done; posts without audio stay
without audio until you convert them by hand. (`npm run baseline -- --with-audio-only` leaves
them as new so every run converts some, within the daily limits: steady spend.)

First paid test, one short post:

```sh
node src/cli.js convert <short-slug> --dry-run     # cost
node src/cli.js convert <short-slug> --local       # MP3 in out/, listen to it
source scripts/safe-shell.sh && node src/cli.js convert <short-slug>   # upload + link (no new credits)
```

## 6. Recreate the Glean automation

1. In the Glean desktop app, add the cloned folder as a project (or open a chat with that
   folder as its working folder).
2. Create the automation, either in **Automations > New automation**, or by asking in a chat in
   that folder: "Create an automation with the settings and instructions in
   docs/automation-instructions.md".
3. Use exactly the settings and instructions in
   [docs/automation-instructions.md](automation-instructions.md): every 30 minutes
   (`*/30 * * * *`, Asia/Kolkata), **Full access**, missed runs: run one catch-up, memory off.
   Full access is needed because a scheduled run cannot answer approval prompts, and the
   upload needs gcloud to write `~/.config/gcloud`.
4. Run it once by hand ("Run now") and read its report: posts reviewed, entries added,
   uploaded / held / deferred / failed, credits, today's tally.
5. Check its status is **active**. Editing an automation's instructions can switch it to
   paused.

The automation only runs while the Glean app is open and the Mac is awake. A missed run happens
when the app opens again. There is no on-publish trigger (Webflow webhooks need a public HTTPS
endpoint), so a new post gets audio within about 30 minutes.

## 7. Day-to-day

**Reading a run report.** Each status in the summary:

| Status | Meaning |
|---|---|
| `uploaded` | Voiced, uploaded and linked |
| `needs-review` | Waiting for the word review; nothing spent |
| `deferred` | Run limit (5 posts / 150,000 characters) or daily limit (10 posts / 300,000 credits) reached; picked up later |
| `already-in-bucket` | The MP3 already existed; only the link was written |
| `skipped` | Longer than 50,000 characters, empty or too short |
| `failed` | See the error; the next run retries (an MP3 already made is reused, not paid again) |
| `sync-failed` | The ElevenLabs dictionary could not be updated; nothing was voiced; retried next run |

Reports are in `runs/`, logs in `logs/daily-<date>.log`.

**Converting older posts by hand.** In a Glean chat in this folder, ask for the posts without
audio (for example "show blog posts without audio as a panel I can tick"), or name them:
"convert <slug> <slug>". The assistant must follow README "Convert posts by hand": review
words, `dictionary add` for unusual words only, `convert --dry-run`, `review --done`, then
`convert` in batches of at most 5. The same works in a terminal.

- Hand-picked conversions ignore the daily limits but **count toward them**. After a large
  batch, new posts that day wait until local midnight.
- `review --done` and `convert` must run one after the other, never at the same time.

**Pronunciation.** Add entries only with `node src/cli.js dictionary add '<json>'` (add-only,
validated), only for words not said the way they are written. Most entries are `say` entries
(plain words, deterministic). Entries apply to posts voiced from now on; to fix a word in an
existing MP3, `convert` that post again (a new file; costs credits).

**Editing a post in Webflow.** A change to the text gives the post new audio on the next run
(costs credits). Formatting-only edits cost nothing.

**gcloud sign-in.** Google sessions expire. When a run fails with "gcloud login ... is not
usable (Reauthentication failed ...)", run `gcloud auth login <you>@glean.com` in your own
terminal. The next run uploads the MP3s already made, with no new credits. Never automate
this sign-in.

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `gcloud login ... is not usable` | Google session expired | `gcloud auth login <you>@glean.com` in your own terminal |
| `Unable to create private file ... credentials.db` | Sandbox blocks writes to `~/.config/gcloud` | The automation needs Full access; in chat, approve the extra write access |
| Posts stay `needs-review` | Automation paused, or its review step failed | Check the automation is active; review by hand (README) |
| `deferred ... daily limit reached` | 10 posts or 300,000 credits today, hand-picked ones included | Wait until midnight, or raise `MAX_POSTS_PER_DAY` / `MAX_CHARS_PER_DAY` in `.env` |
| `WEBFLOW LINK NOT LIVE: ... other unpublished edits` | Someone has unpublished edits on that post | The link is saved. Publish the post in Webflow once the editor agrees |
| `WEBFLOW LINK NOT LIVE: published the post, but ...` | Webflow is slow | Check the page a few minutes later; publish in Webflow if still missing |
| `Another run is in progress (state/run.lock)` | A run is still going, or one crashed | Wait. A lock older than 6 hours is replaced; remove it only if no run is active |
| `A baseline already exists` | `baseline` run twice | Nothing to do; `--replace` rebuilds it and keeps uploaded entries |
| `Configuration problems: ...` | Missing or invalid `.env` value | Fix the named variable (`npm run check`) |
| ElevenLabs 401 / quota errors | Key revoked or credits used up | Replace the key or add credits; failed posts retry next run |
| Automation shows paused after an edit | Replacing instructions pauses it | Set it to active again |

## 9. Option B: GitHub Actions (no Mac)

[`.github/workflows/daily.yml`](../.github/workflows/daily.yml) can replace the Mac. It is
inactive. To use it:

1. A Google Cloud project admin creates a Workload Identity Pool and a GitHub OIDC provider
   restricted to this repository (`attribute.repository == "askscio/blog-audio-daily"`).
2. The bucket owner grants that principal set `roles/storage.objectViewer` and
   `roles/storage.objectCreator`, with an IAM condition on
   `resource.name.startsWith("projects/_/buckets/glean-assets/objects/marketing/Blog Audios/")`.
3. Repository variables: `GCP_WORKLOAD_IDENTITY_PROVIDER`, `WEBFLOW_COLLECTION_ID`,
   `ELEVENLABS_VOICE_ID`, `WEBFLOW_WRITEBACK=true`, and `REVIEW_BEFORE_CONVERT=false` (nobody
   reviews words in CI, so with `true` every post would wait forever). Secrets:
   `WEBFLOW_API_TOKEN`, `ELEVENLABS_API_KEY`.
4. Seed the Actions cache with the Mac's `state/` (or run `baseline` first), run the workflow
   by hand with `mode: plan`, then `mode: run`, then uncomment the schedule.
5. Pause the Glean automation. Never run both.

Trade-offs: no Mac or person involved, but no word review before voicing, and state lives in
the Actions cache. Not yet tested: whether Google's token downscoping accepts federated GitHub
tokens. Check on the first manual run.

## 10. The code on GitHub

The code is in the **private** repository
[`askscio/blog-audio-daily`](https://github.com/askscio/blog-audio-daily) (pushed 2026-12-08,
branch `main`). The old Vercel app stays in `askscio/blog-audio`: separate history, and no
risk of triggering its Vercel deploys.

What goes in git: `src/`, `test/`, `scripts/`, `config/`, `docs/`, `.github/`, `README.md`,
`AGENTS.md`, `.env.example`, `.gitignore`, `package.json`, `package-lock.json`.

What stays out (already in `.gitignore`): `.env`, `state/`, `out/` (MP3 copies and review
files with post text), `runs/`, `logs/`, `.gcloud-safe/`, `node_modules/`, `*.mp3`.

How it was pushed (repeat these steps if you ever start a fresh repository):

```sh
npm test && npm run check                     # must pass
git init -b main
git add -A
git status --short                            # check: no .env, state/, out/, runs/, logs/
git grep --cached -nE "sk_[a-z0-9]{20,}|ya29\.|Bearer [A-Za-z0-9._-]{20,}" || echo "no tokens found"
git commit -m "Blog audio: narrate glean.com blog posts with ElevenLabs"
gh repo create askscio/blog-audio-daily --private --source . --remote origin --push \
  --description "New and changed glean.com blog posts -> ElevenLabs MP3 -> assets.glean.com -> Webflow Audio Link"
```

After the push:

- Add the team as collaborators. Protect `main` (pull requests, `npm test` passing).
- The automation keeps running from this folder. Runtime files are gitignored, so its runs do
  not change the git working tree.
- Change code on a branch and merge it with a pull request. The automation runs whatever is
  checked out, so after `git pull`, run `npm test` before the next scheduled run.
- Do not add repository secrets unless you choose Option B.
