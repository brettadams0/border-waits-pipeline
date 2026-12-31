#!/usr/bin/env bash
# Commits the named paths of the data-branch checkout and pushes them.
#
#   scripts/commit-data.sh ingest snapshots raw history   # right after ingest: this run's readings are durable
#   scripts/commit-data.sh publish published              # after a successful export: the new last-good site data
#
# Only the paths given are staged, never the whole tree, so a half-written export or a stray file can't ride
# along with the snapshots. The two stages are separate commits on purpose: when dbt or the export fails after
# ingest, the snapshots are already stored and published/ still holds the last good export.
#
# publish never replaces a newer export with an older one: when the branch already holds a manifest with a later
# generated_at, it is kept and this one is dropped with a warning. The deploy job makes the same check.
set -euo pipefail
stage=${1:?usage: commit-data.sh <stage> <path>...}; shift
cd "${DATASTORE:-datastore}"
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

manifest=published/data/v1/manifest.json

# Compares FETCH_HEAD:$manifest against $1 (a working-tree file path or git rev:path).
# Returns 0 when this publish should proceed, or 10 when the data branch already holds a newer valid export.
check_remote_manifest() {
  local ours_source=$1
  # A data branch with no published manifest yet is a normal first publish.
  if ! git cat-file -e "FETCH_HEAD:$manifest" 2>/dev/null; then
    return 0
  fi
  local ours_json
  if [[ "$ours_source" == *:* ]]; then
    ours_json=$(git show "$ours_source")
  else
    ours_json=$(cat "$ours_source")
  fi

  local rc=0 msg=""
  msg=$(git show "FETCH_HEAD:$manifest" | OURS_JSON="$ours_json" python3 -c '
import json, os, re, sys
from datetime import datetime, timedelta, timezone

def parse_utc(v):
    if not isinstance(v, str) or not v.strip():
        raise ValueError("missing")
    s = re.sub(r"([+-]\d\d)$", r"\1:00", v.strip())
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError("no timezone")
    return dt.astimezone(timezone.utc)

def read_generated_at(raw):
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("not an object")
    val = data.get("generated_at")
    return val, parse_utc(val)

try:
    theirs_raw, theirs_dt = read_generated_at(sys.stdin.read())
except Exception as e:
    print(f"::warning::publish: remote manifest has an invalid generated_at ({e}); carrying on")
    sys.exit(0)

now = datetime.now(timezone.utc)
if theirs_dt > now + timedelta(minutes=10):
    print(f"::warning::publish: remote manifest generated_at ({theirs_raw}) is more than 10 minutes in the future; carrying on")
    sys.exit(0)

try:
    ours_raw, ours_dt = read_generated_at(os.environ["OURS_JSON"])
except Exception as e:
    print(f"::warning::publish: local manifest has an invalid generated_at ({e}); carrying on")
    sys.exit(0)

if theirs_dt > ours_dt:
    print(f"::warning::publish: the data branch already has a newer export ({theirs_raw}, this one is {ours_raw}); keeping it")
    sys.exit(10)
') || rc=$?
  if [ -n "$msg" ]; then
    echo "$msg"
  fi
  return "$rc"
}

if [ "$stage" = publish ] && [ -f "$manifest" ]; then
  git fetch -q origin data
  rc=0; check_remote_manifest "$manifest" || rc=$?
  if [ "$rc" -eq 10 ]; then exit 0; fi
  if [ "$rc" -ne 0 ]; then exit "$rc"; fi
fi

for path in "$@"; do
  if [ -e "$path" ] || git ls-files --error-unmatch -- "$path" >/dev/null 2>&1; then git add -A -- "$path"; fi
done
if git diff --cached --quiet; then echo "$stage: nothing to commit"; exit 0; fi
git commit -q -m "$stage ${RUN_ID:?RUN_ID is not set}"

# Runs are serialized (concurrency: pipeline), so a rejected push means something else wrote the branch:
# fetch again, re-check publish freshness before rebasing, and replay this commit on top of origin/data.
# Snapshot files are named by fetch time and never collide; published/ is replaced whole by the later commit.
for attempt in 1 2 3; do
  if git push -q origin HEAD:data; then echo "$stage: pushed $(git rev-parse --short HEAD)"; exit 0; fi
  echo "$stage: push rejected (attempt $attempt), rebasing on origin/data" >&2
  git fetch -q origin data
  if [ "$stage" = publish ] && git cat-file -e "HEAD:$manifest" 2>/dev/null; then
    rc=0; check_remote_manifest "HEAD:$manifest" || rc=$?
    if [ "$rc" -eq 10 ]; then
      git reset -q --hard FETCH_HEAD
      exit 0
    fi
    if [ "$rc" -ne 0 ]; then exit "$rc"; fi
  fi
  our_commit=$(git rev-parse HEAD)
  if ! git rebase -q FETCH_HEAD; then
    if [ "$stage" = publish ]; then
      git rebase --abort
      git reset -q --hard FETCH_HEAD
      for path in "$@"; do
        git rm -rfq --ignore-unmatch -- "$path"
        if git cat-file -e "$our_commit:$path" 2>/dev/null; then
          git checkout "$our_commit" -- "$path"
        fi
      done
      if git diff --cached --quiet; then echo "$stage: nothing to commit"; exit 0; fi
      git commit -q -m "$stage ${RUN_ID:?RUN_ID is not set}"
    else
      exit 1
    fi
  fi
done
echo "$stage: could not push to the data branch" >&2
exit 1
