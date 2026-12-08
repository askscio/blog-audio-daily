# Turns THIS terminal into a no-delete session for Cloud Storage.
#
#   source scripts/safe-shell.sh     # turn on (zsh or bash)
#   gcs_safe_status                  # show what the session can do
#   gcs_safe_off                     # turn off (or just close the terminal)
#
# Layers:
#   1. gcloud authenticates with a downscoped token (config/gcs-access-boundary.json).
#      Google enforces it: read, list, and upload new files ONLY inside
#      gs://glean-assets/marketing/Blog Audios/. No delete (so no overwrite either).
#      Every other folder and bucket is denied. Saved logins and --account are ignored.
#   2. gcloud uses a project-local config dir (.gcloud-safe/), so global settings are untouched.
#   3. A guard refuses delete-type commands and any gs:// path outside that folder before they run.
# Every process started from this terminal (scripts, node) inherits layers 1 and 2.

if [ -n "${ZSH_VERSION:-}" ]; then eval '_gs_src="${(%):-%x}"'; else _gs_src="${BASH_SOURCE[0]}"; fi
GCS_SAFE_ROOT="$(cd "$(dirname "$_gs_src")/.." && pwd)"; unset _gs_src
export GCS_SAFE_ROOT

GCS_SAFE_FOLDER="gs://glean-assets/marketing/Blog Audios/"
GCS_SAFE_GCLOUD=""
for _c in "$HOME/google-cloud-sdk/bin/gcloud" /opt/homebrew/bin/gcloud /usr/local/bin/gcloud; do
  [ -x "$_c" ] && { GCS_SAFE_GCLOUD="$_c"; break; }
done; unset _c

gcs_safe_refresh() {
  local json
  json="$(bash "$GCS_SAFE_ROOT/scripts/gcs-downscoped-token.sh")" || { echo "gcs-safe: could not get a downscoped token" >&2; return 1; }
  export CLOUDSDK_AUTH_ACCESS_TOKEN="$(printf '%s' "$json" | jq -r .access_token)"
  export GCS_SAFE_EXPIRES_AT="$(printf '%s' "$json" | jq -r .expires_at)"
}

gcloud() {
  # START: guard (layer 3)
  case " $* " in
    *" storage rm "*|*" storage mv "*|*" buckets delete "*|*" managed-folders delete "*|\
    *" folders delete "*|*" delete-objects "*|*"--delete-unmatched-destination-objects"*)
      echo "gcs-safe: blocked delete command: gcloud $*" >&2
      echo "gcs-safe: this terminal cannot delete Cloud Storage objects." >&2
      return 1 ;;
  esac
  local _a
  for _a in "$@"; do
    case "$_a" in
      "$GCS_SAFE_FOLDER"*) ;;
      gs://*)
        echo "gcs-safe: blocked path outside the allowed folder: $_a" >&2
        echo "gcs-safe: only $GCS_SAFE_FOLDER is allowed." >&2
        return 1 ;;
    esac
  done
  # END: guard
  if [ "$(date +%s)" -ge "$(( ${GCS_SAFE_EXPIRES_AT:-0} - 300 ))" ]; then gcs_safe_refresh || return 1; fi
  command "$GCS_SAFE_GCLOUD" "$@"
}
gsutil() { echo "gcs-safe: gsutil is disabled in this terminal; use gcloud storage" >&2; return 1; }

gcs_safe_status() {
  if [ "$(date +%s)" -ge "$(( ${GCS_SAFE_EXPIRES_AT:-0} - 300 ))" ]; then
    gcs_safe_refresh || { echo "gcs-safe: no valid token; gcloud is blocked until this works" >&2; return 1; }
  fi
  echo "gcs-safe: ON. Token valid ~$(( (GCS_SAFE_EXPIRES_AT - $(date +%s)) / 60 )) min (auto-refreshes)."
  # Checks the allowed folder only; never sends a request outside it.
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -G -H "Authorization: Bearer $CLOUDSDK_AUTH_ACCESS_TOKEN" \
    "https://storage.googleapis.com/storage/v1/b/glean-assets/o" --data-urlencode "prefix=marketing/Blog Audios/" --data-urlencode "maxResults=1")"
  echo "  list $GCS_SAFE_FOLDER: $([ "$code" = 200 ] && echo allowed || echo "failed ($code)")"
  echo "  boundary: $(jq -r '.accessBoundary.accessBoundaryRules[0].availablePermissions | join(", ")' "$GCS_SAFE_ROOT/config/gcs-access-boundary.json") (no delete), folder-only condition"
}

gcs_safe_off() {
  unset -f gcloud gsutil gcs_safe_refresh gcs_safe_status gcs_safe_off
  unset CLOUDSDK_AUTH_ACCESS_TOKEN GCS_SAFE_EXPIRES_AT CLOUDSDK_CONFIG GCS_SAFE_GCLOUD GCS_SAFE_ROOT GCS_SAFE_FOLDER
  if [ -n "${ZSH_VERSION:-}" ]; then PROMPT="${PROMPT#\[gcs-safe\] }"; else PS1="${PS1#\[gcs-safe\] }"; fi
  echo "gcs-safe: OFF. gcloud uses your normal login again."
}

if [ -z "$GCS_SAFE_GCLOUD" ]; then
  echo "gcs-safe: gcloud not found" >&2
elif gcs_safe_refresh; then
  mkdir -p "$GCS_SAFE_ROOT/.gcloud-safe/config"
  export CLOUDSDK_CONFIG="$GCS_SAFE_ROOT/.gcloud-safe/config"
  if [ -n "${ZSH_VERSION:-}" ]; then
    case "$PROMPT" in "[gcs-safe] "*) ;; *) PROMPT="[gcs-safe] $PROMPT" ;; esac
  else
    case "$PS1" in "[gcs-safe] "*) ;; *) PS1="[gcs-safe] $PS1" ;; esac
  fi
  echo "gcs-safe: ON. This terminal can only read, list, and upload in $GCS_SAFE_FOLDER. It cannot delete."
else
  echo "gcs-safe: NOT enabled. gcloud stays blocked in this terminal (fail-closed). Fix the error, or run gcs_safe_off." >&2
fi
