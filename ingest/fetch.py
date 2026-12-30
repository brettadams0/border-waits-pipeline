"""Downloads a source and keeps its body and response headers."""
import json
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

USER_AGENT = "border-waits-pipeline (+https://github.com/brettadams0/border-waits-pipeline)"
SOURCES = {
    "cbsa": ("https://www.cbsa-asfc.gc.ca/bwt-taf/bwt-eng.csv", "cbsa-bwt-eng.csv"),
    "cbp": ("https://bwt.cbp.gov/xml/bwt.xml", "cbp-bwt.xml"),
}
FIXTURES = Path(__file__).resolve().parent.parent / "fixtures"
# A transient failure is retried; anything else (a 404, a 403) is the feed telling us something and fails at once.
RETRY_STATUS = {429, 500, 502, 503, 504}
ATTEMPTS = 3
BACKOFF = (5, 20)   # seconds before the 2nd and 3rd attempt
MAX_WAIT = 60       # the longest a Retry-After header is honoured


def _retry_after(headers):
    try:
        return max(0, int((headers or {}).get("Retry-After", "")))
    except (TypeError, ValueError):
        return None  # absent, or an HTTP date: use the backoff


def fetch(url, timeout=60, opener=urllib.request.urlopen, sleep=time.sleep):
    """Returns (body, headers). At most ATTEMPTS requests, so a run fails within about five minutes per source."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(ATTEMPTS):
        try:
            with opener(req, timeout=timeout) as resp:
                return resp.read(), dict(resp.headers.items())
        except Exception as e:
            if isinstance(e, urllib.error.HTTPError):
                transient, wait = e.code in RETRY_STATUS, _retry_after(e.headers)
            else:
                transient, wait = isinstance(e, (urllib.error.URLError, TimeoutError, ConnectionError)), None
            if not transient or attempt == ATTEMPTS - 1:
                e.attempts = attempt + 1   # for the failure line in get()
                raise
        sleep(min(BACKOFF[attempt] if wait is None else wait, MAX_WAIT))


def _describe(e):
    """The error in a few words on one line, without the address it was fetching."""
    if isinstance(e, urllib.error.HTTPError):
        return f"HTTPError({e.code})"
    detail = e.reason if isinstance(e, urllib.error.URLError) else e
    detail = re.sub(r"https?://\S+", "<url>", " ".join(str(detail).split()))
    return f"{type(e).__name__}({detail[:120]})"


def get(source, raw_dir, fixtures=False, opener=None, sleep=time.sleep, clock=time.monotonic):
    """Returns the body; saves body and headers under raw_dir for the workflow artifact.

    When the feed can't be fetched, one line on stderr says which one, after how many attempts and how
    long, and the error is raised again: the run stops there and stores nothing."""
    url, name = SOURCES[source]
    if fixtures:
        body, headers = (FIXTURES / name).read_bytes(), {"x-fixture": name}
    else:
        start = clock()
        try:
            body, headers = fetch(url, opener=opener or urllib.request.urlopen, sleep=sleep)
        except Exception as e:
            e.source = source
            print(f"fetch failed: source={source} attempts={getattr(e, 'attempts', 1)} "
                  f"elapsed={clock() - start:.1f}s error={_describe(e)}", file=sys.stderr, flush=True)
            raise
    raw_dir = Path(raw_dir)
    raw_dir.mkdir(parents=True, exist_ok=True)
    (raw_dir / name).write_bytes(body)
    (raw_dir / f"{name}.headers.json").write_text(json.dumps({"url": url, **headers}, indent=1))
    return body
