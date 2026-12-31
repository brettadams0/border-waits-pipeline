"""Deploy guard: never deploy an older export when the manifest lookup fails, allow first deploy on 404,
retry transient read errors before failing, and only run `recovered` when a deployment actually happened.
"""
import os
import shutil
import stat
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "check-deploy.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "pipeline.yml"


def _bash():
    if os.name != "nt":
        return None
    git_exe = shutil.which("git")
    if git_exe:
        candidate = Path(git_exe).resolve().parent.parent / "bin" / "bash.exe"
        if candidate.exists():
            return str(candidate)
    return shutil.which("bash")


def _make_fake_gh(tmp_path, body_script):
    """Put a fake `gh` executable in a private bin dir ahead of PATH."""
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    gh = bindir / "gh"
    gh.write_text("#!/usr/bin/env bash\n" + body_script + "\n", encoding="utf-8", newline="\n")
    gh.chmod(gh.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return bindir


def _run_guard(tmp_path, ours, fake_gh_body):
    bindir = _make_fake_gh(tmp_path, fake_gh_body)
    out_file = tmp_path / "github_output.txt"
    out_file.write_text("", encoding="utf-8")
    env = {
        **os.environ,
        "GITHUB_REPOSITORY": "brettadams0/border-waits-pipeline",
        "GITHUB_OUTPUT": str(out_file),
        "DEPLOY_GUARD_RETRY_DELAYS": "0 0",
        "PATH": f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}",
    }
    bash = _bash()
    cmd = [bash, str(SCRIPT), ours] if bash else [str(SCRIPT), ours]
    res = subprocess.run(cmd, cwd=tmp_path, capture_output=True, text=True, env=env)
    outputs = {}
    for line in out_file.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            outputs[k] = v
    return res, outputs


def test_deploy_guard_blocks_older_export_and_allows_newer_or_equal(tmp_path):
    older_res, older_out = _run_guard(
        tmp_path,
        "2026-10-27T17:30:00Z",
        'printf \'{"generated_at": "2026-10-27T18:00:00Z"}\'',
    )
    assert older_res.returncode == 0, older_res.stderr
    assert older_out == {"deploy": "false"}
    assert "newer export" in older_res.stdout

    # timezone offset comparison: 14:30-04:00 == 18:30Z > 18:00Z
    tz_res, tz_out = _run_guard(
        tmp_path,
        "2026-10-27T18:00:00Z",
        'printf \'{"generated_at": "2026-10-27T14:30:00-04:00"}\'',
    )
    assert tz_res.returncode == 0, tz_res.stderr
    assert tz_out == {"deploy": "false"}

    same_res, same_out = _run_guard(
        tmp_path,
        "2026-10-27T18:00:00Z",
        'printf \'{"generated_at": "2026-10-27T18:00:00Z"}\'',
    )
    assert same_res.returncode == 0, same_res.stderr
    assert same_out == {"deploy": "true"}

    newer_res, newer_out = _run_guard(
        tmp_path,
        "2026-10-27T18:30:00Z",
        'printf \'{"generated_at": "2026-10-27T18:00:00Z"}\'',
    )
    assert newer_res.returncode == 0, newer_res.stderr
    assert newer_out == {"deploy": "true"}


def test_deploy_guard_allows_first_deploy_when_manifest_missing_404(tmp_path):
    calls = tmp_path / "calls.txt"
    script = f"""
echo call >> "{calls.as_posix()}"
echo '{{"message":"Not Found","status":"404"}}'
echo 'gh: Not Found (HTTP 404)' >&2
exit 1
"""
    res, out = _run_guard(tmp_path, "2026-10-27T18:00:00Z", script)
    assert res.returncode == 0, res.stderr
    assert out == {"deploy": "true"}
    assert len(calls.read_text(encoding="utf-8").splitlines()) == 1


def test_deploy_guard_retries_and_fails_when_manifest_unreadable_or_invalid(tmp_path):
    # Case 1: gh api fails with NO output at all (the old jq pipeline silently deployed on this)
    calls1 = tmp_path / "calls1.txt"
    res1, out1 = _run_guard(tmp_path, "2026-10-27T17:30:00Z", f'echo call >> "{calls1.as_posix()}"\nexit 1')
    assert res1.returncode != 0
    assert out1.get("deploy") != "true"
    assert len(calls1.read_text(encoding="utf-8").splitlines()) == 3
    assert "could not read" in res1.stderr.lower()

    # Case 2: transient 503 twice, then succeeds on 3rd attempt with a newer export
    calls2 = tmp_path / "calls2.txt"
    script2 = f"""
n=0
[ -f "{calls2.as_posix()}" ] && n=$(wc -l < "{calls2.as_posix()}")
echo call >> "{calls2.as_posix()}"
if [ "$n" -lt 2 ]; then
  echo 'gh: Service Unavailable (HTTP 503)' >&2
  exit 1
fi
printf '{{"generated_at": "2026-10-27T18:00:00Z"}}'
"""
    res2, out2 = _run_guard(tmp_path, "2026-10-27T17:30:00Z", script2)
    assert res2.returncode == 0, res2.stderr
    assert out2 == {"deploy": "false"}
    assert len(calls2.read_text(encoding="utf-8").splitlines()) == 3

    # Case 3: gh api exits 0 but returns invalid/missing timestamp
    calls3 = tmp_path / "calls3.txt"
    res3, out3 = _run_guard(
        tmp_path,
        "2026-10-27T17:30:00Z",
        f'echo call >> "{calls3.as_posix()}"\nprintf \'{{"generated_at": "not-a-timestamp"}}\'',
    )
    assert res3.returncode != 0
    assert out3.get("deploy") != "true"
    assert len(calls3.read_text(encoding="utf-8").splitlines()) == 3
    assert "timestamp" in res3.stderr.lower() or "could not read" in res3.stderr.lower()


def test_pipeline_deploy_guard_and_recovered_condition():
    wf = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    deploy = wf["jobs"]["deploy"]
    recovered = wf["jobs"]["recovered"]

    assert "deployed" in deploy.get("outputs", {}), "deploy job must expose a `deployed` output"
    deploy_steps = deploy["steps"]
    assert any(str(s.get("uses", "")).startswith("actions/checkout@") for s in deploy_steps), "deploy must checkout scripts"
    assert any("scripts/check-deploy.sh" in str(s.get("run", "")) for s in deploy_steps)
    deploy_pages = [s for s in deploy_steps if str(s.get("uses", "")).startswith("actions/deploy-pages@")]
    assert len(deploy_pages) == 1 and deploy_pages[0].get("id"), "deploy-pages step must have an id for outputs"
    assert deploy_pages[0]["id"] in str(deploy["outputs"]["deployed"])

    assert recovered["needs"] == "deploy"
    assert "needs.deploy.outputs.deployed == 'true'" in str(recovered.get("if", ""))
