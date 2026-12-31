"""Failed starts and missing starts are counted apart, and only from a complete run history (export/starts.py)."""
import json
import re
from pathlib import Path

import pytest
import yaml

from export import starts

ROOT = Path(__file__).resolve().parent.parent
NOW = "2026-12-20T12:30:00Z"      # seven days back is 2026-12-13T12:30:00Z: 336 cron times


def run(id, created_at, conclusion="success", event="schedule"):
    return {"id": id, "event": event, "conclusion": conclusion, "created_at": created_at}


def history(*runs, total=None):
    return {"total_count": len(runs) if total is None else total, "workflow_runs": list(runs)}


def test_a_failed_start_is_not_a_missing_one():
    h = history(run(1, "2026-12-20T09:21:00Z"),
                run(2, "2026-12-20T09:55:00Z", "failure"),
                # a gap: GitHub made no start from 10:17 to 11:47
                run(3, "2026-12-20T12:00:00Z", "timed_out", "workflow_dispatch"),
                run(4, "2026-12-20T12:20:00Z", None),                       # this run, still going
                run(5, "2026-12-13T12:30:00Z", "failure"))                  # just outside the window
    assert starts.count(h, NOW) == {"days": 7, "scheduled": 336, "started": 4, "started_by_schedule": 3,
                                    "failed": 2, "missing": 333}
    assert starts.line(starts.count(h, NOW), 1) == ("last 7 days: 1 runs stored readings; 4 started, 2 of them failed; "
                                                    "333 of 336 scheduled starts missing")


def test_a_dispatched_run_does_not_hide_a_missing_start():
    scheduled = [run(1, "2026-12-20T09:21:00Z")]
    before = starts.count(history(*scheduled), NOW)
    after = starts.count(history(*scheduled, run(2, "2026-12-20T10:00:00Z", event="workflow_dispatch")), NOW)
    assert after["missing"] == before["missing"] and after["started"] == before["started"] + 1


@pytest.mark.parametrize("bad", [
    history(run(1, "2026-12-20T09:21:00Z"), total=2),                                          # a page is missing
    history(run(1, "2026-12-20T09:21:00Z"), run(1, "2026-12-20T09:21:00Z")),                   # a page came twice
    history(),
    history({"id": 1}),
    history(run(1, None)),
    {"message": "API rate limit exceeded"},
    {"total_count": None, "workflow_runs": []},
    [], None,
])
def test_an_incomplete_history_is_unknown_not_a_count(bad, tmp_path):
    assert starts.count(bad, NOW) == starts.UNKNOWN
    p = tmp_path / "runs.json"
    p.write_text(json.dumps(bad))
    assert starts.read(p, NOW) == starts.UNKNOWN
    assert "unknown started, unknown of them failed" in starts.line(starts.read(p, NOW), 5)


def test_no_history_is_unknown(tmp_path):
    (tmp_path / "empty.json").write_text("")
    for path in (None, tmp_path / "none.json", tmp_path / "empty.json"):
        assert starts.read(path, NOW) == starts.UNKNOWN


def test_the_cron_minutes_are_the_workflows():
    crons = re.findall(r'^\s+- cron: "(\S+) \* \* \* \*"', (ROOT / ".github/workflows/pipeline.yml").read_text(), re.M)
    assert tuple(int(c) for c in crons) == starts.CRON_MINUTES


@pytest.mark.parametrize("bad", [
    history(run(1, "2026-12-20T09:21:00Z", event=None)),
    history(run(1, "2026-12-20T09:21:00Z", event=123)),
    history(run(1, "2026-12-20T09:21:00Z", event="")),
    history(run(1, "2026-12-20T09:21:00Z", conclusion=123)),
    history(run(1, "2026-12-20T09:21:00Z", conclusion=False)),
    history(run(1, "2026-12-20T09:21:00Z", conclusion="")),
    history(run(None, "2026-12-20T09:21:00Z")),
    history(run(True, "2026-12-20T09:21:00Z")),
    history(run("1", "2026-12-20T09:21:00Z")),
    history(run(0, "2026-12-20T09:21:00Z")),
    history(run(1, "2026-12-20T09:21:00Z"), total=True),
    history(run(1, "2026-12-20T09:21:00Z"), {"id": 2, "created_at": "2026-12-13T12:00:00Z"}),
    history(run(1, "2026-12-20T09:21:00Z"), run(2, "2026-12-13T12:00:00Z", event=123)),
    history(run(1, "2026-12-20T09:21:00Z"), run(2, "2026-12-13T12:00:00Z", conclusion=99)),
    history(run(1, "2026-12-20T09:21:00")),
    {"total_count": 1, "workflow_runs": [run(1, "2026-12-20T09:21:00Z"), run(1, "2026-12-20T09:21:00Z")]},
])
def test_invalid_row_fields_or_types_yield_unknown(bad):
    assert starts.count(bad, NOW) == starts.UNKNOWN


def test_run_history_step_has_short_timeout_and_never_blocks():
    wf = yaml.safe_load((ROOT / ".github/workflows/pipeline.yml").read_text(encoding="utf-8"))
    steps = [s for s in wf["jobs"]["run"]["steps"] if "Run history" in str(s.get("name", ""))]
    assert len(steps) == 1
    step = steps[0]
    assert step.get("continue-on-error") is True
    assert isinstance(step.get("timeout-minutes"), int) and 1 <= step["timeout-minutes"] <= 2
    script = str(step.get("run", ""))
    assert "pipefail" in script
    assert re.search(r"\btimeout\s+\d+", script)

