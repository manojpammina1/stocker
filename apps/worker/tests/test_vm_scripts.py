"""Exercise both VM entry points using synthetic image, Git and readiness state."""

import os
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.mark.parametrize("script", ["setup_gcp_vm", "auto_update_gcp_vm"])
def test_verified_image_rollback_and_markers(tmp_path, script):
    repo = tmp_path / "stocker"
    scripts = repo / "scripts"
    source = Path(__file__).resolve().parents[3] / "scripts"
    scripts.mkdir(parents=True)
    for name in ["setup_gcp_vm", "auto_update_gcp_vm", "worker_runtime"]:
        shutil.copy(source / f"{name}.sh", scripts)
    (repo / ".env").touch()
    bin_dir = tmp_path / "commands"
    bin_dir.mkdir()
    mocks = {
        "sudo": 'case "$1" in docker) exec "$@";; tee) cat >/dev/null;; esac',
        "docker": '''
case "$1" in
 inspect) echo image-old;;
 build|tag|run) echo "$*" >> "$STOCKER_VM_HOME/events";;
esac
if [[ "$1" == "run" ]]; then
  for arg; do case "$arg" in STOCKER_GIT_SHA=*) echo "${arg#*=}" > "$STOCKER_VM_HOME/running";; esac; done
fi''',
        "curl": '''
if [[ "$*" == *expected_sha=* ]]; then
  sha="$(cat "$STOCKER_VM_HOME/running")"
  if [[ "$sha" == "$BAD_SHA" ]]; then exit 22; fi
  echo "{\"status\":\"ready\",\"git_sha\":\"$sha\"}"
else echo 127.0.0.1; fi'''.replace('echo "{"status":"ready","git_sha":"$sha"}"', """printf '{"status":"ready","git_sha":"%s"}' "$sha" """),
        "git": '''
case "$*" in
 *rev-parse*) echo "$TARGET";;
 *diff*) [[ "$DOCS" == yes ]];;
esac''',
        "timeout": 'shift; exec "$@"',
        "flock": "exit 0", "sleep": "exit 0", "caddy": "exit 0",
    }
    for name, body in mocks.items():
        executable = bin_dir / name
        executable.write_text("#!/bin/bash\n" + body + "\n")
        executable.chmod(0o755)
    old, new = "a" * 40, "b" * 40
    marker = tmp_path / ".stocker_deployed_sha"
    running = tmp_path / "running"
    marker.write_text(old)
    running.write_text(old)
    env = {**os.environ, "PATH": f"{bin_dir}:/usr/bin:/bin", "STOCKER_VM_HOME": str(tmp_path),
           "TARGET":new, "BAD_SHA":new, "DOCS":"no"}
    def run():
        return subprocess.run(["bash", scripts / f"{script}.sh"], env=env, capture_output=True, timeout=15)
    assert run().returncode != 0
    assert marker.read_text().strip() == old and running.read_text().strip() == old
    events = (tmp_path / "events").read_text()
    assert events.index("tag image-old stocker-worker:previous") < events.index("build --build-arg")
    assert "stocker-worker:previous" in events.splitlines()[-1]
    env["BAD_SHA"] = ""
    assert run().returncode == 0
    assert marker.read_text().strip() == new
    if script == "auto_update_gcp_vm":
        env.update(TARGET="c" * 40, DOCS="yes")
        assert run().returncode == 0
        assert marker.read_text().strip() == new
        assert (tmp_path / ".stocker_synced_sha").read_text().strip() == env["TARGET"]
