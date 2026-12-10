#!/usr/bin/env bash
# Daily entry point (Glean automation, cron, or by hand).
#   bash scripts/daily.sh            # convert new/changed posts and upload
#   bash scripts/daily.sh --dry-run  # plan only: no ElevenLabs, no upload
# Output is appended to logs/daily-YYYY-MM-DD.log. Exit code 1 if any post failed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# The automation posts runs/slack-message.md to Slack after this script. Empty it first, so a
# run that stops before the summary never posts an older message again.
mkdir -p runs && : > runs/slack-message.md

# START: find node (automations may not load your shell PATH)
NODE="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE" ]]; then
  for c in "$HOME"/.nvm/versions/node/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    [[ -x "$c" ]] && NODE="$c"
  done
fi
[[ -n "$NODE" ]] || { echo "daily.sh: node not found" >&2; exit 1; }
# END: find node

[[ -d node_modules/node-html-parser ]] || { echo "daily.sh: run 'npm install' first" >&2; exit 1; }

mkdir -p logs
LOG="logs/daily-$(date +%Y-%m-%d).log"
echo "=== $(date '+%Y-%m-%dT%H:%M:%S%z') daily.sh $*" >> "$LOG"

set +e
"$NODE" src/cli.js run "$@" 2>&1 | tee -a "$LOG"
code=${PIPESTATUS[0]}
set -e
exit "$code"
