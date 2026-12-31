"""A feed that times out: which one, for how long, and nothing stored (python -m ingest, with a fake clock)."""
import json
import re
import urllib.error
from pathlib import Path

import pytest

from export import recover
from ingest import __main__ as cli
from ingest import fetch

FIX = Path(__file__).resolve().parent.parent / "fixtures"
TIMEOUT = 60


class Response:
    headers = {"Last-Modified": "Tue, 27 Oct 2026 17:20:00 GMT"}

    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self.body


class Network:
    """Feeds named in `down` time out after TIMEOUT s of a clock that only the fetches and the backoff move."""

    def __init__(self):
        self.down, self.asked, self.now = set(), [], 0.0

    def open(self, req, timeout):
        source = next(s for s, (url, _) in fetch.SOURCES.items() if url == req.full_url)
        self.asked.append(source)
        if source in self.down:
            self.now += timeout
            raise urllib.error.URLError(TimeoutError("timed out"))
        self.now += 1
        return Response((FIX / fetch.SOURCES[source][1]).read_bytes())

    def sleep(self, seconds):
        self.now += seconds


@pytest.fixture
def network(monkeypatch, tmp_path):
    net, real = Network(), fetch.get
    monkeypatch.setattr(fetch, "get", lambda s, raw, fixtures=False: real(s, raw, fixtures, net.open, net.sleep, lambda: net.now))
    monkeypatch.setattr(cli, "write_run", lambda *a: pytest.fail("a failed ingest must not write a snapshot"))
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "github-output"))
    return net


def ingest(tmp_path):
    return cli.main(["--run-id", "7-1", "--datastore", str(tmp_path / "datastore"), "--raw-dir", str(tmp_path / "raw"),
                     "--fetched-at", "2026-10-27T17:26:20Z"])


def failure_line(capsys):
    lines = capsys.readouterr().err.splitlines()
    assert len(lines) == 1, lines
    m = re.fullmatch(r"fetch failed: source=(\w+) attempts=(\d+) elapsed=([\d.]+)s error=(.+)", lines[0])
    assert m, lines[0]
    return m[1], int(m[2]), float(m[3]), m[4]


def test_cbsa_times_out(network, tmp_path, capsys):
    network.down = {"cbsa"}
    with pytest.raises(urllib.error.URLError):
        ingest(tmp_path)
    assert network.asked == ["cbsa"] * 3                       # CBP is never asked
    assert failure_line(capsys) == ("cbsa", 3, 3 * TIMEOUT + sum(fetch.BACKOFF), "URLError(timed out)")
    assert not (tmp_path / "raw").exists() and not (tmp_path / "datastore").exists()
    assert (tmp_path / "github-output").read_text() == "failed_source=cbsa\n"


def test_cbp_times_out_after_cbsa_arrived(network, tmp_path, capsys):
    network.down = {"cbp"}
    with pytest.raises(urllib.error.URLError):
        ingest(tmp_path)
    assert network.asked == ["cbsa"] + ["cbp"] * 3
    # CBP's own time, without the second CBSA took
    assert failure_line(capsys) == ("cbp", 3, 3 * TIMEOUT + sum(fetch.BACKOFF), "URLError(timed out)")
    # what did arrive is kept for the workflow artifact, and only there
    assert sorted(p.name for p in (tmp_path / "raw").iterdir()) == ["cbsa-bwt-eng.csv", "cbsa-bwt-eng.csv.headers.json"]
    assert (tmp_path / "raw" / "cbsa-bwt-eng.csv").read_bytes() == (FIX / "cbsa-bwt-eng.csv").read_bytes()
    assert not (tmp_path / "datastore").exists()
    assert (tmp_path / "github-output").read_text() == "failed_source=cbp\n"


def test_an_http_error_is_named_by_its_status_and_not_retried(capsys, tmp_path):
    def forbidden(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, None)
    with pytest.raises(urllib.error.HTTPError):
        fetch.get("cbp", tmp_path / "raw", opener=forbidden, sleep=lambda s: None, clock=lambda: 0.0)
    assert failure_line(capsys) == ("cbp", 1, 0.0, "HTTPError(403)")


def test_the_failure_line_stays_on_one_line_and_leaves_out_the_address(capsys, tmp_path):
    def broken(req, timeout):
        raise ConnectionResetError(f"reset by\npeer at {req.full_url} " + "x" * 500)
    with pytest.raises(ConnectionResetError):
        fetch.get("cbsa", tmp_path / "raw", opener=broken, sleep=lambda s: None, clock=lambda: 0.0)
    _, attempts, _, error = failure_line(capsys)
    assert attempts == 3 and error.startswith("ConnectionResetError(reset by peer at <url>") and len(error) < 160


@pytest.mark.parametrize("step", ["Ingest", "Ingest (cbsa)", "Ingest (cbp)"])
def test_the_recovery_site_says_collection_failed_and_which_feed(step, tmp_path):
    (tmp_path / "published").mkdir()
    recover.recover(tmp_path / "published", tmp_path / "public", "7-1", step, now="2026-10-27T18:00:00Z")
    status = json.loads((tmp_path / "public" / "data" / "v1" / "status.json").read_text())
    assert status["failed_step"] == step and status["failed_stage"] == "collect" and status["collected"] is False
