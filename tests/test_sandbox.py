"""The script sandbox's contract (platform design §232). Each confinement check pairs a target the engine itself
reaches with the sandboxed child failing to reach it, so a missing file or a missing internet connection cannot pass."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

import raqs.sandbox as sandbox
from raqs.contracts import Refusal
from raqs.sandbox import DARWIN_LAUNCHER, profile, run_python

linux = pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Linux backend only")

ATTEMPT = """
import json, sys
def attempt(action):
    try:
        action()
        return "ok"
    except BaseException as error:
        return f"{type(error).__name__}: {error}"
"""


def sandboxed(tmp_path: Path, code: str, *arguments: str, seconds: int = 10, cancelled=lambda: False) -> str:
    """Run `code` in a fresh run directory and return its standard output."""
    work = tmp_path / "run"
    work.mkdir(exist_ok=True)
    (work / "probe.py").write_text(ATTEMPT + code)
    run_python(work, work / "probe.py", list(arguments), "", seconds, cancelled, "probe_failed")
    return (work / "stdout.txt").read_text()


def test_the_network_is_closed_even_to_the_hosts_own_listener(tmp_path):
    with socket.create_server(("127.0.0.1", 0)) as listener:
        port = listener.getsockname()[1]
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
        out = sandboxed(tmp_path, f"import socket\nprint(attempt(lambda: socket.create_connection(('127.0.0.1', {port}), timeout=2)))")
    assert out.strip() != "ok"
    assert any(refusal in out for refusal in ("Operation not permitted", "Connection refused", "Network is unreachable")), out


def test_the_engines_own_source_is_not_readable(tmp_path):
    source = str(Path(sandbox.__file__).resolve())
    assert "def run_python" in Path(source).read_text()
    out = sandboxed(tmp_path, f"print(attempt(lambda: open({source!r}).read()))")
    assert out.startswith(("PermissionError", "FileNotFoundError")), out


def test_the_run_directory_is_writable_and_the_scientific_stack_imports(tmp_path):
    out = sandboxed(tmp_path, "import numpy, pandas\nopen('made.txt', 'w').write('x')\nprint(json.dumps([sys.argv[1:], numpy.__name__, pandas.__name__]))", "a", "b c")
    assert json.loads(out) == [["a", "b c"], "numpy", "pandas"]
    assert (tmp_path / "run" / "made.txt").read_text() == "x"


@linux
def test_on_linux_nothing_outside_the_allowlist_is_readable_or_writable(tmp_path):
    planted = tmp_path / "planted.txt"
    planted.write_text("secret")
    with tempfile.NamedTemporaryFile("w", dir="/tmp", suffix=".txt", delete=False) as handle:
        handle.write("host tmp")
    host_tmp = Path(handle.name)
    # A sibling of the run sits in the child's private /tmp: the write may land there, but never on the host.
    sibling = tmp_path / "escaped.txt"
    escaped = Path(sandbox.__file__).resolve().parent / f"raqs-sandbox-{os.getpid()}.txt"
    home = Path.home() / f"raqs-sandbox-{os.getpid()}.txt"
    try:
        assert planted.read_text() == "secret" and host_tmp.read_text() == "host tmp"
        out = sandboxed(tmp_path, f"""
import os
print(json.dumps({{
    "planted": attempt(lambda: open({str(planted)!r}).read()),
    "host_tmp": attempt(lambda: open({str(host_tmp)!r}).read()),
    "passwd": attempt(lambda: open('/etc/passwd').read()),
    "write_sibling": attempt(lambda: open({str(sibling)!r}, 'w').write('x')),
    "write_outside": attempt(lambda: open({str(escaped)!r}, 'w').write('x')),
    "write_home": attempt(lambda: open({str(home)!r}, 'w').write('x')),
    "write_usr": attempt(lambda: open('/usr/raqs-escape', 'w').write('x')),
    "processes": sorted(int(name) for name in os.listdir('/proc') if name.isdigit()),
}}))""")
        seen = json.loads(out)
        for key in ("planted", "host_tmp", "passwd", "write_outside", "write_home", "write_usr"):
            assert seen[key] != "ok" and seen[key].split(":")[0] in ("FileNotFoundError", "PermissionError", "OSError"), (key, seen[key])
        assert not sibling.exists() and not escaped.exists() and not home.exists() and not Path("/usr/raqs-escape").exists()
        # Its own process space: bwrap's init and the interpreter, nothing of the engine's.
        assert os.getpid() not in seen["processes"] and len(seen["processes"]) <= 3, seen["processes"]
    finally:
        host_tmp.unlink(missing_ok=True)


def test_a_run_directory_reached_through_a_link_works_by_the_name_the_caller_gives(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real)
    (link / "probe.py").write_text("import sys\ntext = open(sys.argv[1] + '/data.txt').read()\nopen(sys.argv[1] + '/copy.txt', 'w').write(text)\nprint(text)")
    (link / "data.txt").write_text("through the link")
    run_python(link, link / "probe.py", [str(link)], "", 10, lambda: False, "probe_failed")
    assert (real / "stdout.txt").read_text().strip() == "through the link"
    assert (real / "copy.txt").read_text() == "through the link"


def test_the_cpu_limit_ends_the_child_with_sigxcpu(tmp_path):
    started = time.monotonic()
    with pytest.raises(Refusal, match=r"probe_failed: Child ended: it reached its CPU time limit \(SIGXCPU\)"):
        sandboxed(tmp_path, "while True:\n    pass\n", seconds=1)
    assert time.monotonic() - started < 5


def test_an_exit_code_is_reported_as_it_is(tmp_path):
    with pytest.raises(Refusal, match=r"probe_failed: Child ended: exit 3"):
        sandboxed(tmp_path, "sys.exit(3)")
    # On Linux, bwrap's 128 + N reads as signal N, a real-time signal without a name included.
    expected = r"it was ended by signal 42" if sys.platform.startswith("linux") else r"exit 170"
    with pytest.raises(Refusal, match=rf"probe_failed: Child ended: {expected}"):
        sandboxed(tmp_path, "sys.exit(170)")


@linux
def test_trees_mounted_under_tmp_are_not_hidden_by_the_private_tmp(tmp_path):
    args = sandbox.bwrap_arguments(tmp_path)
    tmp = next(index for index in range(len(args) - 1) if args[index:index + 2] == ["--tmpfs", "/tmp"])
    binds = [index for index, arg in enumerate(args) if arg in ("--ro-bind", "--bind", "--symlink")]
    assert binds and tmp < min(binds)
    run = str(tmp_path.resolve())
    assert args[-7:] == ["--bind", run, run, "--chdir", run, "--remount-ro", "/"]


def test_a_cancelled_run_leaves_no_process(tmp_path):
    stop = threading.Event()
    threading.Timer(1.0, stop.set).start()
    work = tmp_path / "run"
    with pytest.raises(Refusal, match="cancelled"):
        sandboxed(tmp_path, "import time\ntime.sleep(60)", seconds=30, cancelled=stop.is_set)
    for _ in range(20):
        found = subprocess.run(["pgrep", "-f", str(work)], capture_output=True, text=True)
        if found.returncode == 1:
            break
        time.sleep(0.1)
    assert found.returncode == 1, found.stdout


def test_a_missing_or_failing_bwrap_refuses_and_runs_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox.sys, "platform", "linux")
    monkeypatch.setattr(sandbox, "_BWRAP", None)
    marker = tmp_path / "ran.txt"
    code = f"open({str(marker)!r}, 'w').write('ran')"
    monkeypatch.setattr(sandbox.shutil, "which", lambda name: None)
    with pytest.raises(Refusal, match="sandbox_unavailable: .*needs bubblewrap"):
        sandboxed(tmp_path, code)
    fake = tmp_path / "bwrap"
    fake.write_text("#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n")
    fake.chmod(0o755)
    monkeypatch.setattr(sandbox.shutil, "which", lambda name: str(fake))
    with pytest.raises(Refusal, match="sandbox_unavailable: bubblewrap could not start a sandbox: bwrap: setting up uid map: Permission denied.*AppArmor"):
        sandboxed(tmp_path, code)
    assert sandbox._BWRAP is None and not marker.exists()


def test_other_systems_refuse(tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox.sys, "platform", "win32")
    with pytest.raises(Refusal, match="sandbox_unavailable"):
        sandboxed(tmp_path, "print('ran')")


def test_macos_keeps_its_profile_with_the_launcher_in_front(tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox.sys, "platform", "darwin")
    args, env, signal_status = sandbox._sandboxed(tmp_path, tmp_path / "s.py", ["x"], 7)
    assert args == [sys.executable, "-I", "-B", "-c", DARWIN_LAUNCHER, profile(tmp_path), "7", str(tmp_path / "s.py"), "x"]
    assert env == {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "OMP_NUM_THREADS": "1", "PYTHONDONTWRITEBYTECODE": "1"} and signal_status is False

@pytest.mark.skipif(sys.platform != "darwin", reason="macOS policy and monitor")
def test_macos_confines_reads_to_the_run_and_runtime(tmp_path):
    sibling = tmp_path / "outside.txt"
    sibling.write_text("fixture")
    assert sibling.read_text() == "fixture"
    out = sandboxed(tmp_path, "print(attempt(lambda: open(sys.argv[1]).read()))", str(sibling))
    assert out.startswith("PermissionError"), out
    child = sandboxed(tmp_path, "import subprocess\nprint(attempt(lambda: subprocess.run(['/usr/bin/true'], check=True)))")
    assert child.startswith(("PermissionError", "OSError")), child


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS resident-memory monitor")
def test_macos_stops_an_isolated_process_past_its_memory_allowance(tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox, "DARWIN_MAX_RSS", 4 * 1024 ** 2)
    with pytest.raises(Refusal, match="sandbox_memory"):
        sandboxed(tmp_path, "import time\nblock = bytearray(8 * 1024**2)\ntime.sleep(2)")
