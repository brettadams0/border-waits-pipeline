"""How the last 7 days of scheduled starts went: failed starts counted apart from starts that never happened.

`cadence` counts the runs that stored readings. That leaves two different problems looking the same: a run
that started and failed (a feed timed out), and a start GitHub never made. Only the workflow's complete run
history can tell them apart, so that is the only source here. When the history is missing or incomplete the
counts are None ("unknown"), never a guess. pipeline.yml saves the history and passes it as --actions-runs.
"""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

CRON_MINUTES = (17, 47)   # pipeline.yml's schedule; tests/test_starts.py checks that the two agree
DAYS = 7
FAILED = {"failure", "timed_out", "startup_failure"}
UNKNOWN = {"days": DAYS, "scheduled": None, "started": None, "started_by_schedule": None, "failed": None, "missing": None}


def _time(s):
    if not isinstance(s, str) or not s.strip():
        raise ValueError("missing timestamp")
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError("timestamp has no timezone")
    return dt.astimezone(timezone.utc)


def _valid_run(r):
    if not isinstance(r, dict):
        raise TypeError("run must be an object")
    rid = r["id"]
    if not isinstance(rid, int) or isinstance(rid, bool) or rid <= 0:
        raise TypeError("run.id must be a positive integer")
    event = r["event"]
    if not isinstance(event, str) or not event.strip():
        raise TypeError("run.event must be a non-empty string")
    conclusion = r["conclusion"]
    if conclusion is not None and (not isinstance(conclusion, str) or not conclusion.strip()):
        raise TypeError("run.conclusion must be null or a non-empty string")
    return rid, event, conclusion, _time(r["created_at"])


def slots(start, end):
    """The number of cron times in (start, end]."""
    hour, n = start.replace(minute=0, second=0, microsecond=0), 0
    while hour <= end:
        n += sum(start < hour + timedelta(minutes=m) <= end for m in CRON_MINUTES)
        hour += timedelta(hours=1)
    return n


def count(history, now):
    """history: {"total_count": n, "workflow_runs": [...]}, every run of the workflow in the window.

    `failed` runs started and didn't finish well, whatever started them; one that failed after its readings were
    stored is in the cadence too. `missing` is the scheduled times less the runs the schedule started, so the
    backup trigger's runs don't hide what GitHub dropped. A start is often late, so the newest may still arrive."""
    end = _time(now)
    start = end - timedelta(days=DAYS)
    try:
        if not isinstance(history, dict):
            return dict(UNKNOWN)
        total = history["total_count"]
        raw_runs = history["workflow_runs"]
        if not isinstance(total, int) or isinstance(total, bool) or not isinstance(raw_runs, list):
            return dict(UNKNOWN)
        runs = {}
        for r in raw_runs:
            rid, event, conclusion, created_at = _valid_run(r)
            if rid in runs:
                return dict(UNKNOWN)  # duplicate id: a page came twice
            runs[rid] = (event, conclusion, created_at)
        if not runs or len(runs) != total:
            return dict(UNKNOWN)      # a page is missing: these counts would be too low
        window = [row for row in runs.values() if start < row[2] <= end]
        by_schedule = sum(event == "schedule" for event, _, _ in window)
        failed = sum(conclusion in FAILED for _, conclusion, _ in window)
    except (KeyError, TypeError, ValueError, AttributeError):
        return dict(UNKNOWN)
    scheduled = slots(start, end)
    return {"days": DAYS, "scheduled": scheduled, "started": len(window), "started_by_schedule": by_schedule,
            "failed": failed, "missing": max(0, scheduled - by_schedule)}


def read(path, now):
    """The counts from a saved run history, or unknown when there isn't a readable one."""
    try:
        return count(json.loads(Path(path).read_text(encoding="utf-8")), now)
    except (OSError, ValueError, TypeError):
        return dict(UNKNOWN)


def line(starts, stored):
    """One line for the run log."""
    def w(key):
        return "unknown" if starts[key] is None else starts[key]
    return (f"last {starts['days']} days: {stored} runs stored readings; {w('started')} started, {w('failed')} of them failed; "
            f"{w('missing')} of {w('scheduled')} scheduled starts missing")
