# Posting the Slack messages (codemode)

After every run, the message in `runs/slack-message.md` lists:

- what the run converted;
- posts published in the last `SLACK_RECENT_DAYS` (30) days without audio, and why;
- the posts still without audio: the newest `SLACK_LIST_MAX` (50), then "… and N more", with the
  canvas link.

It is about 10,000 characters, and a Slack message holds about 40,000. The automations post it
with the POST block below, run with the `codemode` tool, so the text goes from the file to Slack
exactly as written and never has to be retyped.

It posts with Glean's `send_slack_message_to_a_channel` (the **Glean** bot) to
`#glean-blog-readouts-automation` (`C0CR8L15XGT`). If `server_id` is rejected, find
`send_slack_message_to_a_channel` with `glean_find_skills_and_tools` and use the `server_id` it
returns.

## POST

Set the three values at the top, then run it as written:

- `prefix`: a first line, for example ``Re: `plan` `` (Slack commands); `""` for the 2-hour job.
- `wordsAdded`: `"Words added: <term> -> <say>, ..."` if you added dictionary entries; else `""`.
- `files`: the files to post, in order, one message each. Empty files are not posted.

It returns one line per file: `posted`, `empty, not posted`, or `FAILED: <error>`.

```js
const prefix = "";
const wordsAdded = "";
const files = ["runs/slack-message.md", "runs/slack-daily.md"];
const SERVER = "cdc6e48fccf245368d7a36d434a3b73e", CHANNEL = "C0CR8L15XGT";
const out = [];
for (const [i, file] of files.entries()) {
  let text = "";
  try { text = String(await tools.read({ path: file })).trim(); } catch {}
  if (!text) { out.push(`${file}: empty, not posted`); continue; }
  if (i === 0 && prefix) text = `${prefix}\n${text}`;
  if (i === 0 && wordsAdded) text += `\n\n${wordsAdded}`;
  let r = "";
  for (let attempt = 1; attempt <= 2 && !/resultURL/.test(r); attempt++) {
    try {
      r = String(await tools.glean_run_tool({ server_id: SERVER, tool_name: "send_slack_message_to_a_channel", arguments: { channelId: CHANNEL, message: text }, _user_goal: "Blog audio: post the run message to Slack" }));
    } catch (e) { r = `error: ${e.message}`; }
  }
  out.push(`${file}: ${/resultURL/.test(r) ? "posted" : `FAILED: ${r.slice(0, 300)}`}`);
}
return out.join("\n");
```
