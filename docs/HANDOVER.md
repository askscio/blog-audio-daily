# Blog audio: handover guide

This guide is for the person taking over the blog audio job. You do not need to be a
developer: Glean does the technical steps, and this guide tells you what to ask it.

> **Quick start:** check [Before you start](#before-you-start), then paste
> [the prompt](#the-prompt-to-paste) into a new chat in the Glean desktop app.

## What the job does

Every blog post on glean.com can have a "Listen to this article" audio version. This job makes
those audio files for you:

- Every 2 hours, Glean checks the blog for posts that are **new**, whose **text changed**,
  or that were **published again without audio**.
- Before making audio, it checks the post for **unusual words**: words a voice would say wrong,
  such as "APAC" or a person's name. It adds those to a pronunciation list so the voice gets
  them right the first time.
- It then makes the audio with ElevenLabs, saves the MP3 file, and adds the audio link to the
  post in Webflow, so the player appears on the blog.

Only posts published in the **last 7 days** get audio automatically (by the post's
Publication Date in Webflow). If someone republishes a lot of old posts at once, the job
leaves them alone: no word checks, no cost. A post that already has audio and whose text is
edited gets fresh audio. Older posts without audio are not done automatically; you can ask
Glean to convert them whenever you like (see "Everyday use"). Their unusual words are already
in the pronunciation list (all 365 posts were checked on 8 December 2026).

## Before you start

You need:

| What | Where to get it |
|---|---|
| A Mac with the Glean desktop app, signed in | Your IT setup |
| Access to the GitHub repository `askscio/blog-audio-daily` | Ask the previous owner (Abhi Nair) or a GitHub admin of `askscio` |
| Your glean.com Google account allowed to read and upload files in the "Blog Audios" folder of the `glean-assets` storage bucket | Ask the bucket owner or SRE. They know it as `gs://glean-assets/marketing/Blog Audios/` |
| Four keys: Webflow API token, Webflow collection ID, ElevenLabs API key, ElevenLabs voice ID | The team password manager. Never paste them into a chat, email or document |
| The previous owner's automation **paused** | Ask them to pause it the day you set yours up. Two running at once would make (and pay for) every audio file twice |

The job only runs while your Mac is awake and the Glean app is open. If the Mac was asleep,
it catches up when it wakes.

## Set it up (about 20 minutes)

1. Open the Glean desktop app and start a **new chat**.
2. Copy the prompt below, paste it into the chat, and send it.
3. Glean will work through the steps and stop when it needs you. It will ask you to:
   - choose the new folder in a folder window;
   - paste the four keys into a file it opens for you (in TextEdit), then save and close it;
   - copy one or two sign-in commands into the **Terminal** app and sign in in your browser.
4. At the end, Glean creates the automation, runs it once, and shows you the result.
5. For Slack (optional): in **#glean-blog-readouts-automation**, type `/invite @Glean`. Then ask
   Glean: "Set up the Slack commands automation from docs/automation-instructions.md with my
   Slack user ID." It will show you a link to connect Slack once.
6. Daily sign-in reminder (optional): ask Glean: "Set up the sign-in reminder automation from
   docs/automation-instructions.md for my account." Every day at 10 pm you get a Slack message
   from the Glean bot (and a Mac notification) asking you to run `gcloud auth login`.

### The prompt to paste

```text
I'm taking over the blog audio job (glean.com blog posts -> narrated MP3s). Set it up on this Mac and create its automation. Go one step at a time, explain each step in plain words, and stop when you need me.

1. Clone https://github.com/askscio/blog-audio-daily into ~/blog-audio-daily and switch this chat's working folder to it (I'll pick the folder in the window). If GitHub sign-in is needed, give me the exact command to run in Terminal.
2. Check that Node.js 22 or later, jq and the Google Cloud SDK (gcloud) are installed. If something is missing, tell me what and why, then install it.
3. Run npm ci. Copy .env.example to .env and open .env in TextEdit so I can paste the 4 keys from the password manager myself. Never ask me for the keys in chat and never print them. Wait until I say they're saved.
4. Give me the exact gcloud sign-in command to run in Terminal with my glean.com account. Wait until I say it's done.
5. Follow "Recreating the Glean automation" in AGENTS.md: run the checks, tell me in plain words what passed and what I need to fix, then create the automation exactly as in docs/automation-instructions.md.
6. Run the automation once and show me the result.
```

You do not need any files from the previous owner. When the job starts with no history, its
first run treats every post already on the blog as done (no audio is made for them), and
handles new posts from then on. Posts published in the last 7 days without audio still get it.

## Everyday use

You do not have to do anything for new posts. To see what happened, look in the Slack channel
**#glean-blog-readouts-automation**. Glean posts there:

- **After every check (every 2 hours):** one message with:
  - what it checked and found;
  - the posts it converted, each with its link, audio link, length and cost (or "None.");
  - posts published in the last 30 days that have no audio, and why;
  - the posts still without audio: a link to the full list (tick a post there to give it
    audio), and the newest 5.
- **Once a day, around 10:00:** a summary with clear sections: posts that got audio, problems
  (and what to do about them), posts waiting, old posts that were not converted, and the totals.

You can also open **Automations** in the Glean app and look at the latest runs.

**From Slack:** post one of these as a normal message in that channel (not in a thread).
Glean checks every 15 minutes, all day, and replies with "Re: ...":

| Post | What happens |
|---|---|
| `plan` | Shows what would get audio next. Free |
| `run` | Runs the job now, instead of waiting up to 2 hours |
| `convert <post link>` | Makes audio for those posts (any number of links). Costs credits |
| `list` | Refreshes the list of posts without audio and posts its link. Free |

Only the owner's messages count (set in the automation's instructions).

**The list of posts without audio:** the Slack canvas **Blog posts without audio**
(https://askscio.slack.com/docs/TGLEMJFFG/F0CRF50T74J) shows every post that has no audio yet,
newest first, with its length and about how many credits it costs. Tick the box next to a post to
give it audio, as many as you like. Glean checks the list every 15 minutes, all day (while the
Mac that runs the job is awake). It converts them, posts the result in the channel, and updates
the list. Ticked posts count toward the day's totals: a
big batch can fill the day, and then new posts wait until midnight.

Things you can ask Glean, in a chat opened on the `blog-audio-daily` folder:

| You want to | Ask Glean |
|---|---|
| Get audio for a new post now, without waiting up to 2 hours | Open **Automations**, pick "Blog audio", and click **Run now**. Or ask: "Run the blog audio automation now." |
| See which posts have no audio | "Show me the blog posts without audio, newest first, with their length and cost." |
| Convert older posts | "Convert these posts: <post link or slug>, <post link or slug>. Check their unusual words first." |
| Fix a word the voice says wrong | "In <post link>, the voice says '<word>' wrong. It should sound like '<how it sounds>'. Add it to the pronunciation list and make the audio again." |
| Check that the job is healthy | "Check the blog audio automation: is it active, when did it last run, and did anything fail?" |
| Hear how a word will sound | "Make a short preview of this sentence: '<sentence>'." |

Making audio costs ElevenLabs credits, so Glean shows you the cost before converting posts you
asked for. Fixing a word only changes audio made from then on, unless you ask it to make that
post's audio again.

## Costs and limits

- A post costs about 500 to 5,000 ElevenLabs credits, depending on its length (about 0.22
  credits per character of text). The 35 posts converted in December 2026 averaged about 2,000.
- The job makes at most **5 posts per run** and **10 posts or 300,000 credits per day**.
  Anything over that waits for the next run or the next day.
- Posts you ask Glean to convert by hand count toward the daily limit. After a large batch,
  new posts that day wait until midnight (your Mac's time).
- Editing a post's text in Webflow gives it new audio on the next run, which costs credits.
  Changing only formatting or images costs nothing.

## When something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| A Mac notification "Blog audio: Google sign-in needed" (once a day at most), or "SIGN-IN NEEDED" in a run | Glean's security policy ends your Google sign-in after 18 hours. The audio is still made and kept on the Mac; it just can't be uploaded yet | Open Terminal and run `gcloud auth login <you>@glean.com` and sign in in your browser. The next run (every 2 hours), or **Run now** on the automation, or `run` in the Slack channel, uploads the waiting audio and adds its link in Webflow, with no new cost. This also works for posts converted by hand and for old posts, and the day's limits do not hold it back. The notification comes from "Script Editor": to make it stay on screen until you close it, set Script Editor to **Alerts** in System Settings > Notifications |
| "WEBFLOW LINK NOT LIVE ... other unpublished edits" | Someone is editing that post in Webflow and has not published yet, so the job did not publish their changes | The audio link is saved. It appears when the post is published in Webflow |
| "deferred ... daily limit reached" | The day's limit is used up | Nothing. It continues after midnight |
| "old posts not converted", or a post you expected has no audio | Its Publication Date in Webflow is more than 7 days ago (for example an old post republished, or a new post with a back-dated date) | Ask Glean: "Convert <post link>." |
| "held for pronunciation review" for a long time | The automation is paused or its word check failed | Ask Glean: "Check the blog audio automation and fix it." |
| The automation shows **paused** | Editing an automation can pause it | Set it back to active in Automations |
| Anything else | | Ask Glean in the `blog-audio-daily` chat: "The blog audio run failed with: <paste the message>. What should I do?" |

## Who owns what

| Part | Owner |
|---|---|
| The code, the automation, Webflow fields | Website team (previous owner: Abhi Nair) |
| ElevenLabs account and credits | Marketing / website team |
| The storage bucket and assets.glean.com | Another team (bucket owner) and SRE |

## For developers

Commands, settings, safety rules and technical troubleshooting are in the
[README](../README.md). Rules for AI agents are in [AGENTS.md](../AGENTS.md), and the
automation's exact settings and instructions are in
[automation-instructions.md](automation-instructions.md).
