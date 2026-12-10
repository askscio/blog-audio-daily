// macOS notification for what only the user can fix (an expired Google sign-in).
// Local only: nothing is sent anywhere. NOTIFY=false turns it off; other platforms are skipped.
// macOS shows it as coming from "Script Editor" (osascript); its style (banner or alert) is set
// in System Settings > Notifications > Script Editor.

import { execFile } from "node:child_process";

const SCRIPT = [
  "on run argv",
  'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name "Glass"',
  "end run",
];

/** Show one notification. Resolves true if osascript accepted it; never throws. */
export function macNotify({ title, subtitle = "", message }, { enabled = true } = {}) {
  if (!enabled || process.platform !== "darwin") return Promise.resolve(false);
  const args = [...SCRIPT.flatMap((line) => ["-e", line]), String(message), String(title), String(subtitle)];
  return new Promise((resolve) => execFile("osascript", args, { timeout: 10_000 }, (err) => resolve(!err)));
}

/** The once-a-day "please sign in" reminder of a run (report.signIn.firstToday). */
export function signInNotification(report) {
  const s = report.signIn;
  const account = s.account || "<you>@glean.com";
  return {
    title: "Blog audio",
    subtitle: "Google sign-in needed",
    message: `${s.waiting} post(s) voiced and waiting to upload. In Terminal run: gcloud auth login ${account}, then click Run now.`,
  };
}
