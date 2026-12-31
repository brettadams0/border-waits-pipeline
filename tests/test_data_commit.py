"""D12: the run's snapshots are stored before dbt or the export can fail (scripts/commit-data.sh).

A bare repository stands in for GitHub's `data` branch and a shallow clone for the workflow's checkout,
so the ordering the workflow relies on is exercised without dispatching it.
"""
import os
import shutil
import stat
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from ingest import __main__ as cli

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "commit-data.sh"
ID = ["-c", "user.name=test", "-c", "user.email=test@example.test"]


def _script_cmd(*args):
    cmd = [str(SCRIPT), *args]
    if os.name == "nt":
        git_exe = shutil.which("git")
        bash = Path(git_exe).resolve().parent.parent / "bin" / "bash.exe" if git_exe else None
        return [str(bash) if bash and bash.exists() else "bash", *cmd]
    return cmd


def git(cwd, *args):
    return subprocess.run(["git", *ID, *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def commit_data(checkout, run_id, stage, *paths):
    return subprocess.run(_script_cmd(stage, *paths), cwd=checkout.parent, capture_output=True, text=True,
                          env={**os.environ, "RUN_ID": run_id, "DATASTORE": str(checkout)})


@pytest.fixture
def data_branch(tmp_path):
    """origin with a `data` branch that holds one earlier good export, and the workflow's shallow checkout of it."""
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "data", str(origin)], check=True)
    seed = tmp_path / "seed"
    git(tmp_path, "clone", "-q", str(origin), str(seed))
    (seed / "published" / "data" / "v1").mkdir(parents=True)
    (seed / "published" / "data" / "v1" / "manifest.json").write_text('{"run_id": "last-good"}')
    (seed / "published" / "data" / "v1" / "fct.old.parquet").write_text("old")
    git(seed, "add", "-A")
    git(seed, "commit", "-q", "-m", "publish last-good")
    git(seed, "push", "-q", "origin", "HEAD:data")
    checkout = tmp_path / "datastore"
    git(tmp_path, "clone", "-q", "--depth", "1", "--branch", "data", origin.as_uri(), str(checkout))
    return origin, checkout


def remote_files(origin):
    return set(git(origin, "ls-tree", "-r", "--name-only", "data").splitlines())


def ingest(checkout, run_id, fetched_at):
    assert cli.main(["--run-id", run_id, "--fixtures", "--datastore", str(checkout),
                     "--raw-dir", str(checkout.parent / "raw"), "--fetched-at", fetched_at]) == 0


def test_snapshots_survive_a_failed_build_and_published_stays_last_good(data_branch):
    origin, checkout = data_branch
    ingest(checkout, "5-1", "2026-10-27T17:26:20Z")
    r = commit_data(checkout, "5-1", "ingest", "snapshots", "raw", "history")     # history/ does not exist yet: skipped, not an error
    assert r.returncode == 0, r.stderr
    # the build now fails part-way: a half-written export and a stray file are lying in the checkout
    (checkout / "published" / "data" / "v1" / "manifest.json").write_text('{"run_id": "5-1, half written"}')
    (checkout / "published" / "data" / "v1" / "fct.new.parquet").write_text("partial")
    (checkout / "bwt.duckdb.tmp").write_text("scratch")
    stored = remote_files(origin)
    assert {"snapshots/source=cbsa/date=2026-10-27/172620.parquet", "snapshots/source=cbp/date=2026-10-27/172620.parquet",
            "raw/source=cbsa/date=2026-10-27/172620.csv.gz"} <= stored
    assert "published/data/v1/fct.new.parquet" not in stored and "bwt.duckdb.tmp" not in stored
    assert git(origin, "show", "data:published/data/v1/manifest.json") == '{"run_id": "last-good"}'
    assert git(origin, "log", "-1", "--format=%s", "data") == "ingest 5-1"


def test_a_retried_run_adds_its_own_snapshots_and_publish_replaces_the_export(data_branch):
    origin, checkout = data_branch
    ingest(checkout, "5-1", "2026-10-27T17:26:20Z")
    assert commit_data(checkout, "5-1", "ingest", "snapshots", "raw", "history").returncode == 0
    ingest(checkout, "5-2", "2026-10-27T17:41:03Z")                                # the re-run fetches again, a little later
    assert commit_data(checkout, "5-2", "ingest", "snapshots", "raw", "history").returncode == 0
    again = commit_data(checkout, "5-2", "ingest", "snapshots", "raw", "history")  # nothing new: no empty commit, no failure
    assert again.returncode == 0 and "nothing to commit" in again.stdout
    files = remote_files(origin)
    assert sum(1 for f in files if f.startswith("snapshots/")) == 4                # both attempts kept; dbt folds repeats of one update into one row
    # the export succeeds this time: published/ is replaced whole, old generation files go
    v1 = checkout / "published" / "data" / "v1"
    (v1 / "fct.old.parquet").unlink()
    (v1 / "manifest.json").write_text('{"run_id": "5-2"}')
    (v1 / "fct.new.parquet").write_text("new")
    assert commit_data(checkout, "5-2", "publish", "published").returncode == 0
    files = remote_files(origin)
    assert "published/data/v1/fct.new.parquet" in files and "published/data/v1/fct.old.parquet" not in files
    assert [s for s in git(origin, "log", "--format=%s", "data").splitlines()] == ["publish 5-2", "ingest 5-2", "ingest 5-1", "publish last-good"]


def test_a_conflicting_push_is_replayed_not_overwritten(data_branch, tmp_path):
    origin, checkout = data_branch
    other = tmp_path / "other"
    git(tmp_path, "clone", "-q", str(origin), str(other))
    (other / "snapshots" / "source=cbsa" / "date=2026-10-27").mkdir(parents=True)
    (other / "snapshots" / "source=cbsa" / "date=2026-10-27" / "160000.parquet").write_text("someone else's run")
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", "ingest 4-1")
    git(other, "push", "-q", "origin", "HEAD:data")
    ingest(checkout, "5-1", "2026-10-27T17:26:20Z")
    r = commit_data(checkout, "5-1", "ingest", "snapshots", "raw", "history")
    assert r.returncode == 0 and "rebasing" in r.stderr, r.stderr
    files = remote_files(origin)
    assert "snapshots/source=cbsa/date=2026-10-27/160000.parquet" in files and "snapshots/source=cbsa/date=2026-10-27/172620.parquet" in files


def test_publish_keeps_a_newer_export(data_branch, tmp_path):
    """An old run that is re-run late must not put its export over a newer one."""
    origin, checkout = data_branch
    manifest = "published/data/v1/manifest.json"
    other = tmp_path / "other"
    git(tmp_path, "clone", "-q", str(origin), str(other))
    (other / manifest).write_text('{"run_id": "6-1", "generated_at": "2026-10-27T18:00:00Z"}')
    git(other, "commit", "-q", "-am", "publish 6-1")
    git(other, "push", "-q", "origin", "HEAD:data")
    (checkout / manifest).write_text('{"run_id": "5-1", "generated_at": "2026-10-27T17:30:00Z"}')
    old = commit_data(checkout, "5-1", "publish", "published")
    assert old.returncode == 0 and "already has a newer export (2026-10-27T18:00:00Z" in old.stdout, old.stderr
    assert '"6-1"' in git(origin, "show", f"data:{manifest}")
    # a newer export from the same checkout still goes in
    git(checkout, "fetch", "-q", "origin", "data")
    git(checkout, "reset", "-q", "--hard", "FETCH_HEAD")
    (checkout / manifest).write_text('{"run_id": "7-1", "generated_at": "2026-10-27T18:30:00Z"}')
    assert commit_data(checkout, "7-1", "publish", "published").returncode == 0
    assert '"7-1"' in git(origin, "show", f"data:{manifest}")


def test_run_id_is_required(data_branch):
    origin, checkout = data_branch
    ingest(checkout, "5-1", "2026-10-27T17:26:20Z")
    env = {k: v for k, v in os.environ.items() if k != "RUN_ID"}
    r = subprocess.run(_script_cmd("ingest", "snapshots"), cwd=checkout.parent, capture_output=True, text=True, env={**env, "DATASTORE": str(checkout)})
    assert r.returncode != 0 and "snapshots/source=cbsa/date=2026-10-27/172620.parquet" not in remote_files(origin)


def test_first_publish_succeeds_when_data_branch_has_no_manifest(tmp_path):
    """A fresh data branch with no published manifest yet must not abort the first publish."""
    origin = tmp_path / "origin.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "data", str(origin)], check=True)
    seed = tmp_path / "seed"
    git(tmp_path, "clone", "-q", str(origin), str(seed))
    (seed / "README.md").write_text("data branch\n")
    git(seed, "add", "-A")
    git(seed, "commit", "-q", "-m", "init data branch")
    git(seed, "push", "-q", "origin", "HEAD:data")
    checkout = tmp_path / "datastore"
    git(tmp_path, "clone", "-q", "--depth", "1", "--branch", "data", origin.as_uri(), str(checkout))

    v1 = checkout / "published" / "data" / "v1"
    v1.mkdir(parents=True)
    (v1 / "manifest.json").write_text('{"run_id": "1-1", "generated_at": "2026-10-27T18:00:00Z"}')
    r = commit_data(checkout, "1-1", "publish", "published")
    assert r.returncode == 0, r.stderr
    assert '"1-1"' in git(origin, "show", "data:published/data/v1/manifest.json")


def test_publish_compares_real_utc_times_and_ignores_malformed_or_far_future_remote(data_branch, tmp_path):
    """Timestamps are compared as UTC instants; malformed or >10m future remote values warn and carry on."""
    origin, checkout = data_branch
    manifest = "published/data/v1/manifest.json"
    other = tmp_path / "other"
    git(tmp_path, "clone", "-q", str(origin), str(other))

    def push_remote(run_id, generated_at):
        (other / manifest).write_text(f'{{"run_id": "{run_id}", "generated_at": "{generated_at}"}}')
        git(other, "commit", "-q", "-am", f"publish {run_id}")
        git(other, "push", "-q", "origin", "HEAD:data")

    def sync_checkout():
        git(checkout, "fetch", "-q", "origin", "data")
        git(checkout, "reset", "-q", "--hard", "FETCH_HEAD")

    # Offset comparison: 14:30-04:00 == 18:30Z > 18:00Z (text order gets this backwards)
    push_remote("offset-newer", "2026-10-27T14:30:00-04:00")
    (checkout / manifest).write_text('{"run_id": "older-z", "generated_at": "2026-10-27T18:00:00Z"}')
    r = commit_data(checkout, "older-z", "publish", "published")
    assert r.returncode == 0 and "newer export" in r.stdout, r.stderr
    assert '"offset-newer"' in git(origin, "show", f"data:{manifest}")

    # Fractional seconds: 18:00:00.5Z > 18:00:00Z (text order has '.' < 'Z')
    push_remote("frac-newer", "2026-10-27T18:00:00.5Z")
    sync_checkout()
    (checkout / manifest).write_text('{"run_id": "whole-sec", "generated_at": "2026-10-27T18:00:00Z"}')
    r = commit_data(checkout, "whole-sec", "publish", "published")
    assert r.returncode == 0 and "newer export" in r.stdout, r.stderr
    assert '"frac-newer"' in git(origin, "show", f"data:{manifest}")

    # Malformed remote value that sorts lexicographically AFTER ISO dates must not block newer exports
    push_remote("bad-remote", "zzzz-not-a-timestamp")
    sync_checkout()
    (checkout / manifest).write_text('{"run_id": "good-1", "generated_at": "2026-10-27T18:00:00Z"}')
    r = commit_data(checkout, "good-1", "publish", "published")
    assert r.returncode == 0, r.stderr
    assert "::warning::" in r.stdout
    assert '"good-1"' in git(origin, "show", f"data:{manifest}")

    # Remote timestamp > 10 minutes in the future must warn and carry on
    now = datetime.now(timezone.utc)
    far_future = (now + timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    git(other, "pull", "-q", "--rebase", "origin", "data")
    push_remote("future-bogus", far_future)
    sync_checkout()
    (checkout / manifest).write_text(f'{{"run_id": "good-2", "generated_at": "{now_iso}"}}')
    r = commit_data(checkout, "good-2", "publish", "published")
    assert r.returncode == 0, r.stderr
    assert "::warning::" in r.stdout
    assert '"good-2"' in git(origin, "show", f"data:{manifest}")

    # Remote timestamp within 10 minutes in the future is still respected
    near_future = (now + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    git(other, "pull", "-q", "--rebase", "origin", "data")
    push_remote("near-future", near_future)
    sync_checkout()
    (checkout / manifest).write_text(f'{{"run_id": "older-now", "generated_at": "{now_iso}"}}')
    r = commit_data(checkout, "older-now", "publish", "published")
    assert r.returncode == 0 and "newer export" in r.stdout, r.stderr
    assert '"near-future"' in git(origin, "show", f"data:{manifest}")


def test_rejected_push_rechecks_remote_manifest_before_rebasing(data_branch, tmp_path):
    """If a newer export lands between the initial fetch and git push, the retry must fetch, re-check, and keep it."""
    origin, checkout = data_branch
    manifest = "published/data/v1/manifest.json"
    other = tmp_path / "other"
    git(tmp_path, "clone", "-q", str(origin), str(other))
    # Set baseline data branch to 17:00Z
    (other / manifest).write_text('{"run_id": "base-1", "generated_at": "2026-10-27T17:00:00Z"}')
    git(other, "commit", "-q", "-am", "publish base-1")
    git(other, "push", "-q", "origin", "HEAD:data")
    git(checkout, "fetch", "-q", "origin", "data")
    git(checkout, "reset", "-q", "--hard", "FETCH_HEAD")

    # Stage a newer export (18:00Z) on a side ref in origin; a one-shot pre-receive hook promotes it to `data`
    # and rejects the first push, simulating a concurrent newer publish winning the race before our push.
    (other / manifest).write_text('{"run_id": "race-newer", "generated_at": "2026-10-27T18:00:00Z"}')
    git(other, "commit", "-q", "-am", "publish race-newer")
    git(other, "push", "-q", "origin", "HEAD:refs/heads/race-newer")

    flag = tmp_path / "hook-fired"
    hook = origin / "hooks" / "pre-receive"
    hook.write_text(
        "#!/usr/bin/env sh\n"
        f'if [ ! -f "{flag.as_posix()}" ]; then\n'
        f'  touch "{flag.as_posix()}"\n'
        '  unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\n'
        '  git update-ref refs/heads/data refs/heads/race-newer\n'
        '  echo "simulated concurrent newer publish" >&2\n'
        '  exit 1\n'
        'fi\n'
        'exit 0\n',
        encoding="utf-8",
        newline="\n",
    )
    hook.chmod(hook.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    (checkout / manifest).write_text('{"run_id": "race-older", "generated_at": "2026-10-27T17:30:00Z"}')
    r = commit_data(checkout, "race-older", "publish", "published")
    assert r.returncode == 0, r.stderr
    assert "newer export (2026-10-27T18:00:00Z" in r.stdout
    assert '"race-newer"' in git(origin, "show", f"data:{manifest}")

    # Symmetric case: an OLDER export (18:15Z) lands during our 18:30Z push -> retry re-checks, sees ours is newer, and wins
    git(checkout, "fetch", "-q", "origin", "data")
    git(checkout, "reset", "-q", "--hard", "FETCH_HEAD")
    git(other, "fetch", "-q", "origin", "data")
    git(other, "reset", "-q", "--hard", "FETCH_HEAD")
    (other / manifest).write_text('{"run_id": "race-mid", "generated_at": "2026-10-27T18:15:00Z"}')
    (other / "published" / "data" / "v1" / "fct.mid.parquet").write_text("mid")
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", "publish race-mid")
    git(other, "push", "-q", "origin", "HEAD:refs/heads/race-mid")

    flag2 = tmp_path / "hook-fired-2"
    hook.write_text(
        "#!/usr/bin/env sh\n"
        f'if [ ! -f "{flag2.as_posix()}" ]; then\n'
        f'  touch "{flag2.as_posix()}"\n'
        '  unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\n'
        '  git update-ref refs/heads/data refs/heads/race-mid\n'
        '  echo "simulated concurrent older publish" >&2\n'
        '  exit 1\n'
        'fi\n'
        'exit 0\n',
        encoding="utf-8",
        newline="\n",
    )
    (checkout / manifest).write_text('{"run_id": "race-newest", "generated_at": "2026-10-27T18:30:00Z"}')
    (checkout / "published" / "data" / "v1" / "fct.newest.parquet").write_text("newest")
    r2 = commit_data(checkout, "race-newest", "publish", "published")
    assert r2.returncode == 0, r2.stderr
    assert '"race-newest"' in git(origin, "show", f"data:{manifest}")
    files = remote_files(origin)
    assert "published/data/v1/fct.newest.parquet" in files
    assert "published/data/v1/fct.mid.parquet" not in files

