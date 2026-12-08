#!/usr/bin/env bash
# Prints a downscoped Cloud Storage token as JSON: {"access_token": "...", "expires_at": <epoch seconds>}
#
# The token is limited by config/gcs-access-boundary.json (a Google Credential Access
# Boundary). Google enforces the limit: whatever your own account can do, this token
# can only read, list, and create (upload) objects inside
# gs://glean-assets/marketing/Blog Audios/. Every other folder and bucket is denied.
# It cannot delete, and therefore cannot overwrite an existing object either.
#
# Source credential, in order:
#   GCS_SOURCE_TOKEN    an access token (CI: from keyless GitHub sign-in)
#   GCS_SOURCE_ACCOUNT  a gcloud account signed in on this machine
#   otherwise           the active gcloud account (whoever ran `gcloud auth login`)
#
# Env overrides: GCS_SOURCE_TOKEN, GCS_SOURCE_ACCOUNT, GCS_BOUNDARY_FILE, GCLOUD_BIN
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BOUNDARY_FILE="${GCS_BOUNDARY_FILE:-$ROOT/config/gcs-access-boundary.json}"
SOURCE_CONFIG="${GCS_SOURCE_CLOUDSDK_CONFIG:-$HOME/.config/gcloud}"

die() { echo "gcs-downscoped-token: $*" >&2; exit 1; }
command -v jq >/dev/null || die "jq is required"
command -v curl >/dev/null || die "curl is required"
[[ -f "$BOUNDARY_FILE" ]] || die "boundary file not found: $BOUNDARY_FILE"

# START: refuse a widened boundary (only read/list + create, only glean-assets)
jq -e '
  (.accessBoundary.accessBoundaryRules | length > 0) and
  all(.accessBoundary.accessBoundaryRules[];
    .availableResource == "//storage.googleapis.com/projects/_/buckets/glean-assets" and
    (.availablePermissions - ["inRole:roles/storage.objectViewer", "inRole:roles/storage.objectCreator"] | length == 0) and
    ((.availabilityCondition.expression // "") | contains("objects/marketing/Blog Audios/")))
' "$BOUNDARY_FILE" >/dev/null || die "boundary file allows more than read/list/create in marketing/Blog Audios/; refusing"
# END: refuse a widened boundary

# START: source token (never from an existing downscoped token)
if [[ -n "${GCS_SOURCE_TOKEN:-}" ]]; then
  SRC="$GCS_SOURCE_TOKEN"
else
  GCLOUD="${GCLOUD_BIN:-}"
  if [[ -z "$GCLOUD" ]]; then
    for c in "$HOME/google-cloud-sdk/bin/gcloud" /opt/homebrew/bin/gcloud /usr/local/bin/gcloud; do
      [[ -x "$c" ]] && { GCLOUD="$c"; break; }
    done
  fi
  [[ -n "$GCLOUD" && -x "$GCLOUD" ]] || die "gcloud not found (set GCLOUD_BIN)"
  gc() { env -u CLOUDSDK_AUTH_ACCESS_TOKEN -u CLOUDSDK_AUTH_ACCESS_TOKEN_FILE CLOUDSDK_CONFIG="$SOURCE_CONFIG" "$GCLOUD" "$@"; }
  ACCOUNT="${GCS_SOURCE_ACCOUNT:-$(gc config get account 2>/dev/null || true)}"
  [[ -n "$ACCOUNT" ]] || die "no gcloud account. Run: gcloud auth login <you>@glean.com"
  # gcloud's stderr never contains the token; keep its first error line (e.g. "Reauthentication failed").
  ERRF="$(mktemp)"
  if ! SRC="$(gc auth print-access-token "$ACCOUNT" 2>"$ERRF")"; then
    WHY="$(grep -m1 -E 'ERROR|Reauth' "$ERRF" | cut -c1-200)"; rm -f "$ERRF"
    die "gcloud login for $ACCOUNT is not usable${WHY:+ ($WHY)}. Run in your own terminal: gcloud auth login $ACCOUNT"
  fi
  rm -f "$ERRF"
fi
EXPIRES_IN="$(curl -s --data-urlencode "access_token=$SRC" https://oauth2.googleapis.com/tokeninfo | jq -r '.expires_in // 0' 2>/dev/null || echo 0)"
[[ "$EXPIRES_IN" =~ ^[0-9]+$ ]] || EXPIRES_IN=0
# END: source token

# START: exchange for a downscoped token (Google STS)
RESP="$(curl -s -X POST https://sts.googleapis.com/v1/token \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:token-exchange" \
  --data-urlencode "subject_token_type=urn:ietf:params:oauth:token-type:access_token" \
  --data-urlencode "requested_token_type=urn:ietf:params:oauth:token-type:access_token" \
  --data-urlencode "subject_token=$SRC" \
  --data-urlencode "options=$(jq -c . "$BOUNDARY_FILE")")"
TOKEN="$(jq -r '.access_token // empty' <<<"$RESP")"
[[ -n "$TOKEN" ]] || die "token exchange failed: $(jq -c '{error, error_description}' <<<"$RESP")"
# END: exchange

jq -n --arg t "$TOKEN" --argjson e "$(( $(date +%s) + EXPIRES_IN ))" '{access_token: $t, expires_at: $e}'
