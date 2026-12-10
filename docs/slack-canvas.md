# Slack canvas: tick a post to give it audio

The canvas **Blog posts without audio** (`F0CRF50T74J`,
https://askscio.slack.com/docs/TGLEMJFFG/F0CRF50T74J) lists every live English blog post that has no
audio, newest first, as a checklist. Ticking a box is the "convert" button: Slack messages from Glean
can't have real buttons, because those need a custom Slack app.

The **Slack commands** automation (every 15 minutes, 9:00 to 21:45 IST) does the following:

1. Reads the canvas.
2. Converts every ticked post (`convert --no-limit`: no cap on how many).
3. Posts the result in `#glean-blog-readouts-automation`.
4. Rebuilds the list: converted posts drop off, and ticks are cleared.

The `list` command in the channel rebuilds the canvas and posts its link.

Costs: ticked posts still count toward the daily totals (`MAX_POSTS_PER_DAY`,
`MAX_CHARS_PER_DAY`). A big batch can fill the day, and new posts then wait until local midnight.
The 50,000-character cap per post still applies.

## Why scripts (codemode)

A canvas read returns about 100 KB, because the list comes back twice. Tool results over 50 KB are cut
off and saved to a temp file, even inside codemode, and file reads also stop at 50 KB. So:

- `node src/cli.js slack-canvas --parse <file>` turns a saved read into one short line:
  `{"ticked":[slugs],"items":n,"sections":[ids]}`.
- `node src/cli.js slack-canvas --write [slugs to keep ticked]` saves the list as
  `out/slack-canvas/part-N.md` (under 30 KB each) and prints the paths.

The automation runs the two blocks below with the `codemode` tool, so the list never enters the
model's context. If `server_id` is rejected, find `slack_read_canvas` with
`glean_find_skills_and_tools` and use the `server_id` it returns (the same server has
`slack_update_canvas`).

## READ

Prints `{"ticked":[...],"items":n,"sections":[...]}`.

```js
const SERVER = "837e27ebab804145a7858aec9133b1ed", CANVAS = "F0CRF50T74J";
const r = String(await tools.glean_run_tool({ server_id: SERVER, tool_name: "slack_read_canvas", arguments: { canvas_id: CANVAS }, _user_goal: "Blog audio: read the Slack canvas" }));
let file = (r.match(/saved to: (\S+\.log)/) || [])[1];
if (!file) { file = `/tmp/blog-audio-canvas-${Date.now()}.txt`; await tools.write({ path: file, content: r }); }
const p = await tools.bash({ command: `node src/cli.js slack-canvas --parse '${file}'`, timeout: 60 });
return p.exit_code === 0 ? p.output.trim().split("\n").pop() : `READ failed: ${p.output.slice(-500)}`;
```

## REFRESH

Put the slugs this run converted or tried in `handled` (they are unticked). Everything else ticked
right now stays ticked for the next run.

```js
const handled = [];
const SERVER = "837e27ebab804145a7858aec9133b1ed", CANVAS = "F0CRF50T74J", goal = "Blog audio: refresh the Slack canvas";
const r = String(await tools.glean_run_tool({ server_id: SERVER, tool_name: "slack_read_canvas", arguments: { canvas_id: CANVAS }, _user_goal: goal }));
let file = (r.match(/saved to: (\S+\.log)/) || [])[1];
if (!file) { file = `/tmp/blog-audio-canvas-${Date.now()}.txt`; await tools.write({ path: file, content: r }); }
const p = await tools.bash({ command: `node src/cli.js slack-canvas --parse '${file}'`, timeout: 60 });
if (p.exit_code !== 0) return `REFRESH failed (read): ${p.output.slice(-500)}`;
const { ticked, sections } = JSON.parse(p.output.trim().split("\n").pop());
const keep = ticked.filter((s) => !handled.includes(s));
const w = await tools.bash({ command: `node src/cli.js slack-canvas --write ${keep.join(" ")}`, timeout: 180 });
if (w.exit_code !== 0) return `REFRESH failed (list): ${w.output.slice(-500)}`;
let content = "";
for (const part of w.output.trim().split("\n").filter((l) => l.endsWith(".md"))) content += await tools.read({ path: part });
const ops = sections.slice(1).map((id) => ({ edit_type: "delete", section_id: id }));
ops.push({ edit_type: "append", section_id: sections[0], content: content.trim() });
const u = String(await tools.glean_run_tool({ server_id: SERVER, tool_name: "slack_update_canvas", arguments: { canvas_id: CANVAS, sections: ops }, _user_goal: goal }));
if (!/canvas_url|saved to:/.test(u)) return `REFRESH failed (update): ${u.slice(0, 500)}`;
return `Canvas updated: ${(content.match(/^- \[[ x]\] /gm) || []).length} posts listed. Kept ticked: ${keep.length ? keep.join(", ") : "none"}.`;
```

## If the canvas is lost

Run `node src/cli.js slack-canvas --write`, then create a new canvas with `slack_create_canvas`.
Use the title from `slack-canvas --title` and the joined parts as the content. Then replace
`F0CRF50T74J` here, in `docs/automation-instructions.md`, and in the Slack commands automation.
