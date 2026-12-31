#!/usr/bin/env bash
# Decides whether the deploy job should publish this export to GitHub Pages.
#
# Re-running only the deploy job of an old workflow run must not roll the site back to an older
# export. Compares this run's generated_at against the manifest currently on the `data` branch:
#   - 404 (no published manifest on `data` yet): deploy=true
#   - valid remote timestamp <= ours:            deploy=true
#   - valid remote timestamp > ours:             deploy=false (with warning)
#   - lookup error or invalid remote timestamp:  retry briefly, then fail with a clear message
set -euo pipefail

ours="${1:-${OURS:-}}"
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"

emit_deploy() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "deploy=$1" >> "$GITHUB_OUTPUT"
  fi
}

parse_check='
import json, sys
from datetime import datetime, timezone

def parse_utc(v):
    if not isinstance(v, str) or not v.strip():
        raise ValueError("missing timestamp")
    s = v.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError(f"timestamp has no timezone: {v!r}")
    return dt.astimezone(timezone.utc)
'

if ! OURS_VAL="$ours" python3 -c "$parse_check
import os
parse_utc(os.environ['OURS_VAL'])
" 2>/dev/null; then
  echo "deploy guard: invalid local generated_at timestamp: ${ours:-<empty>}" >&2
  exit 1
fi

body_file=$(mktemp)
err_file=$(mktemp)
trap 'rm -f "$body_file" "$err_file"' EXIT

delays_str="${DEPLOY_GUARD_RETRY_DELAYS-2 4}"
delays=()
if [ -n "$delays_str" ]; then
  read -r -a delays <<< "$delays_str"
fi
max_attempts=$(( ${#delays[@]} + 1 ))
last_err="unknown error"

for (( attempt=1; attempt<=max_attempts; attempt++ )); do
  rc=0
  gh api -H "Accept: application/vnd.github.raw+json" \
    "repos/$repo/contents/published/data/v1/manifest.json?ref=data" \
    > "$body_file" 2> "$err_file" || rc=$?

  if [ "$rc" -ne 0 ]; then
    if ERR_TEXT="$(cat "$err_file")" python3 -c '
import json, os, sys
err = os.environ.get("ERR_TEXT", "")
if "(HTTP 404)" in err:
    sys.exit(0)
try:
    data = json.loads(sys.stdin.read())
    if isinstance(data, dict) and str(data.get("status", "")) == "404":
        sys.exit(0)
except Exception:
    pass
sys.exit(1)
' < "$body_file"; then
      echo "deploy guard: no published manifest on data branch yet; deploying"
      emit_deploy true
      exit 0
    fi
    err_msg=$(tr '\r\n' ' ' < "$err_file" | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//')
    last_err="gh api exited $rc${err_msg:+ ($err_msg)}"
    echo "deploy guard: attempt $attempt/$max_attempts failed: $last_err" >&2
  else
    cmp_rc=0
    decision=$(OURS_VAL="$ours" python3 -c "$parse_check
import os
ours_dt = parse_utc(os.environ['OURS_VAL'])
raw = sys.stdin.read()
if not raw.strip():
    raise ValueError('empty response body')
data = json.loads(raw)
if not isinstance(data, dict):
    raise ValueError('manifest is not a JSON object')
theirs_raw = data.get('generated_at')
theirs_dt = parse_utc(theirs_raw)
if theirs_dt > ours_dt:
    print(f'skip {theirs_raw}')
else:
    print('deploy')
" < "$body_file" 2> "$err_file") || cmp_rc=$?

    if [ "$cmp_rc" -eq 0 ]; then
      if [ "$decision" = "deploy" ]; then
        emit_deploy true
        exit 0
      elif [[ "$decision" == skip\ * ]]; then
        theirs_raw="${decision#skip }"
        echo "::warning::not deployed: the data branch has a newer export ($theirs_raw, this one is $ours)"
        emit_deploy false
        exit 0
      fi
    fi
    err_msg=$(tr '\r\n' ' ' < "$err_file" | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//')
    last_err="invalid published manifest timestamp${err_msg:+ ($err_msg)}"
    echo "deploy guard: attempt $attempt/$max_attempts failed: $last_err" >&2
  fi

  if [ "$attempt" -lt "$max_attempts" ]; then
    delay="${delays[$((attempt - 1))]}"
    if [ "${delay:-0}" != "0" ]; then
      sleep "$delay"
    fi
  fi
done

echo "deploy guard: could not read published manifest from data branch after $max_attempts attempts: $last_err" >&2
exit 1
