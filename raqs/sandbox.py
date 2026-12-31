"""The local sandbox for Python the user or a skill brings: custom factor methods and skill scripts.

A run happens in its own directory, with no network, writes only in that directory and a CPU-time limit (platform
design §232). Code that needs more (the network, the user's files, the engine's data beyond what it was given) is
refused by the sandbox, not by convention. Each system has its own backend, and code never runs unsandboxed:

- macOS: the trusted Python launcher applies the Seatbelt profile before loading the script.
- Linux: `bwrap` (bubblewrap) with an allowlist: an empty read-only root holding only /usr, the interpreter and the
  run directory, private /proc, /dev and /tmp, and new namespaces for the network, processes and IPC.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterable
from pathlib import Path

from raqs.contracts import Refusal
from raqs.process import Session, process

# Every script starts through this launcher, so CPU, file-size, and Linux address-space limits are set in one place on both systems.
# Soft below hard: at the soft limit both systems send SIGXCPU, while Linux kills with SIGKILL at once when equal.
DEFAULT_SANDBOX_FSIZE_BYTES = 16 * 1024 * 1024
DEFAULT_LINUX_MEMORY_MB = 2048

LAUNCHER = (
    "import os, resource, runpy, sys\n"
    "seconds = int(sys.argv[1])\n"
    "_cur_soft, _cur_hard = resource.getrlimit(resource.RLIMIT_CPU)\n"
    "_soft = seconds if _cur_soft == resource.RLIM_INFINITY else min(seconds, _cur_soft)\n"
    "_hard = (seconds + 1) if _cur_hard == resource.RLIM_INFINITY else min(seconds + 1, _cur_hard)\n"
    "resource.setrlimit(resource.RLIMIT_CPU, (min(_soft, _hard), _hard))\n"
    f"fsize_bytes = int(os.environ.pop('RAQS_SANDBOX_FSIZE_BYTES', '{DEFAULT_SANDBOX_FSIZE_BYTES}') or '{DEFAULT_SANDBOX_FSIZE_BYTES}')\n"
    "if fsize_bytes > 0:\n"
    "    try:\n"
    "        resource.setrlimit(resource.RLIMIT_FSIZE, (fsize_bytes, fsize_bytes))\n"
    "    except (ValueError, OSError):\n"
    "        pass\n"
    "mem_bytes = int(os.environ.pop('RAQS_SANDBOX_MEM_BYTES', '0') or '0')\n"
    "if sys.platform.startswith('linux') and mem_bytes > 0:\n"
    "    try:\n"
    "        resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, mem_bytes))\n"
    "    except (ValueError, OSError):\n"
    "        pass\n"
    "script = sys.argv[2]\n"
    "sys.argv = [script, *sys.argv[3:]]\n"
    "runpy.run_path(script, run_name='__main__')\n"
)

# Apply the policy after dyld loads the trusted interpreter. Inheriting a narrow file profile during
# exec fails on current macOS before Python can start. No submitted code is loaded until this succeeds.
DARWIN_LAUNCHER = (
    "import ctypes, sys\n"
    "lib = ctypes.CDLL('/usr/lib/libsandbox.dylib')\n"
    "lib.sandbox_init.argtypes = (ctypes.c_char_p, ctypes.c_uint64, ctypes.POINTER(ctypes.c_char_p))\n"
    "error = ctypes.c_char_p()\n"
    "if lib.sandbox_init(sys.argv.pop(1).encode(), 0, ctypes.byref(error)) != 0:\n"
    "    raise SystemExit('Cannot apply sandbox profile: ' + repr(error.value))\n"
) + LAUNCHER

DARWIN_MAX_RSS = 2 * 1024 ** 3
_BWRAP: str | None = None


def posix_cpu_wrapper(cpu_seconds: int, argv: list[str], *, shell: str = "/bin/sh") -> list[str]:
    """Build a strictly POSIX `/bin/sh` & `/bin/dash`-safe command enforcing soft `RLIMIT_CPU`
    below hard (`secs + 1`) so Linux delivers `SIGXCPU` cleanly before `SIGKILL` and nested
    `setrlimit` calls never attempt to raise the hard limit, while preserving arbitrary spaces
    and metacharacters in `argv` via positional parameters."""
    secs = max(1, int(cpu_seconds))
    return [
        shell,
        "-c",
        's="$1"; h="$2"; shift 2; ulimit -H -t "$h" 2>/dev/null || true; ulimit -S -t "$s"; exec "$@"',
        "raqs-cpu-guard",
        str(secs),
        str(secs + 1),
        *argv,
    ]


def profile(work: Path, *, writable: bool = True, denied_paths: Iterable[Path] = ()) -> str:
    """Strict `(deny default)` macOS Seatbelt profile: reads only the interpreter/system runtime and `work`,
    denies all network/fork/exec/outside paths and host metadata probing (W3-RQ6-P0-01 / W3-RQ7-P1-03),
    and allows writes inside `work` only when `writable=True`."""

    def quote(path: Path) -> str:
        return str(path).replace("\\", "\\\\").replace('"', '\\"')

    def ancestor_literals(paths: Iterable[Path], *, forbidden: set[Path]) -> list[str]:
        found: set[Path] = set()
        for raw in paths:
            cur = raw
            while True:
                if cur not in forbidden:
                    found.add(cur)
                if cur.parent == cur:
                    break
                cur = cur.parent
        return sorted(str(p) for p in found)

    runtime = {str(Path(prefix).resolve()) for prefix in (sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix)}
    runtime.update(("/System/Library", "/usr/lib", "/usr/share/zoneinfo", "/private/var/db/timezone", "/Library/Frameworks"))
    # Narrow Homebrew reads strictly to runtime library/framework/Cellar package paths — never /opt/homebrew/var or /opt/homebrew/etc (W3-RQ9-P0-02).
    for brew_sub in ("/opt/homebrew/lib", "/opt/homebrew/opt", "/opt/homebrew/Frameworks", "/opt/homebrew/Cellar"):
        if Path(brew_sub).exists():
            runtime.add(brew_sub)
    # Include resolved Cellar targets of any runtime prefix symlinks (e.g. Homebrew python) without opening /opt/homebrew/var|etc.
    for prefix in (sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix):
        resolved_p = Path(prefix).resolve()
        if str(resolved_p).startswith("/opt/homebrew/Cellar/"):
            runtime.add(str(resolved_p))
    resolved_runtime = sorted(runtime)
    readable = "".join(f'(allow file-read* (subpath "{quote(Path(path))}"))' for path in resolved_runtime)
    runtime_meta = "".join(f'(allow file-read-metadata (subpath "{quote(Path(path))}"))' for path in resolved_runtime)
    resolved_work_path = work.resolve()
    resolved_work = quote(resolved_work_path)
    resolved_parent = quote(resolved_work_path.parent)
    alias_path = work.parent.resolve() / work.name
    alias_rule = (
        f'(allow file-read-metadata (literal "{quote(alias_path)}"))'
        f'(allow file-read* (literal "{quote(alias_path)}"))'
        if alias_path != resolved_work_path
        else ""
    )
    resolved_denied = {Path(p).resolve() for p in denied_paths}
    # Explicitly exclude user home directories, /Users, and work.parent from ancestor metadata literals (W3-RQ7-P1-03 / W3-RQ8-P2-01).
    forbidden_ancestors = set(resolved_denied) | {resolved_work_path.parent, alias_path.parent}
    try:
        home_resolved = Path.home().resolve()
        forbidden_ancestors.add(home_resolved)
        if home_resolved.parent != home_resolved:
            forbidden_ancestors.add(home_resolved.parent)
        home_raw = Path(os.path.expanduser("~"))
        forbidden_ancestors.add(home_raw)
        if home_raw.parent != home_raw:
            forbidden_ancestors.add(home_raw.parent)
    except Exception:
        pass
    # Only include system/runtime ancestor literals; never grant (subpath "/Users"), work.parent metadata, or global (allow file-read-metadata).
    meta_roots = [
        Path("/dev"),
        Path("/tmp"),
        Path("/private/tmp"),
        Path("/var"),
        Path("/private/var"),
        Path("/usr"),
        Path("/System"),
        Path("/Library"),
    ]
    for rp in resolved_runtime:
        p = Path(rp)
        # Skip ancestor literals above home when venv sits under the user home tree so os.stat("~") fails EPERM.
        if not any(part == "Users" for part in p.parts[:2]):
            meta_roots.append(p.parent)
        else:
            # Allow only strict non-home parent literals inside the repo/venv itself if needed for realpath inside subpath.
            cur = p.parent
            while cur != cur.parent and cur not in forbidden_ancestors:
                if not str(cur).startswith("/Users") or len(cur.parts) > 3:
                    meta_roots.append(cur)
                cur = cur.parent
    anc_meta = "".join(
        f'(allow file-read-metadata (literal "{quote(Path(lit))}"))'
        for lit in ancestor_literals(meta_roots, forbidden=forbidden_ancestors)
    )
    write_rule = f'(allow file-write* (subpath "{resolved_work}"))' if writable else ""
    # Emit deny_rules AFTER all allow rules (Apple SBPL is last-match-wins: W3-RQ9-P0-02) covering metadata, read, and write.
    deny_rules = "".join(
        f'(deny file-read-metadata (subpath "{quote(p)}"))'
        f'(deny file-read* (subpath "{quote(p)}"))'
        f'(deny file-write* (subpath "{quote(p)}"))'
        for p in sorted(resolved_denied)
    )
    safe_sysctls = (
        '(sysctl-name "hw.ncpu")'
        '(sysctl-name "hw.activecpu")'
        '(sysctl-name "hw.physicalcpu")'
        '(sysctl-name "hw.physicalcpu_max")'
        '(sysctl-name "hw.logicalcpu")'
        '(sysctl-name "hw.logicalcpu_max")'
        '(sysctl-name "hw.memsize")'
        '(sysctl-name "hw.pagesize")'
        '(sysctl-name "hw.byteorder")'
        '(sysctl-name "hw.machine")'
        '(sysctl-name "hw.cputype")'
        '(sysctl-name "hw.cpusubtype")'
        '(sysctl-name "hw.cpu64bit_capable")'
        '(sysctl-name "hw.cachelinesize")'
        '(sysctl-name "hw.l1icachesize")'
        '(sysctl-name "hw.l1dcachesize")'
        '(sysctl-name "hw.l2cachesize")'
        '(sysctl-name "hw.l3cachesize")'
        '(sysctl-name "hw.perflevel0.physicalcpu")'
        '(sysctl-name "hw.perflevel0.logicalcpu")'
        '(sysctl-name "hw.perflevel1.physicalcpu")'
        '(sysctl-name "hw.perflevel1.logicalcpu")'
        '(sysctl-name "kern.osrelease")'
        '(sysctl-name "kern.ostype")'
        '(sysctl-name "kern.osversion")'
        '(sysctl-name "kern.osproductversion")'
        '(sysctl-name "kern.version")'
        '(sysctl-name "kern.hostname")'
        '(sysctl-name "kern.argmax")'
        '(sysctl-name "kern.maxfilesperproc")'
        '(sysctl-name "kern.clockrate")'
        '(sysctl-name "kern.boottime")'
        '(sysctl-name "vm.page_size")'
        '(sysctl-name-prefix "hw.optional.")'
        '(sysctl-name-prefix "machdep.cpu.")'
    )
    return (
        "(version 1)(deny default)"
        f"(deny sysctl-read)(allow sysctl-read {safe_sysctls})"
        "(deny process-info*)"
        f"{anc_meta}"
        '(allow file-read-metadata (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/tty"))'
        # Deny metadata probing of work.parent (including st_nlink) & siblings (W3-RQ6-P0-01 / W3-RQ8-P2-01).
        f'(deny file-read-metadata (subpath "{resolved_parent}"))'
        f'(allow file-read-metadata (subpath "{resolved_work}"))'
        f"{alias_rule}"
        f"{runtime_meta}"
        "(allow signal (target self))"
        "(allow process-info-pidinfo (target self))"
        "(allow process-info-setcontrol (target self))"
        '(allow file-ioctl (literal "/dev/null") (literal "/dev/tty"))'
        f'{readable}(allow file-read* (subpath "{resolved_work}"))'
        f"{write_rule}"
        '(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))'
        '(allow file-write-data (literal "/dev/null"))'
        f"{deny_rules}"
    )


def _symlinks(path: str) -> list[tuple[str, str]]:
    """Every symbolic link met while resolving `path`, as (target, link), in the order they are met."""
    found: list[tuple[str, str]] = []
    pending = list(Path(os.path.abspath(path)).parts[1:])
    current = "/"
    while pending and len(found) < 40:
        part = pending.pop(0)
        if part == "..":
            current = os.path.dirname(current)
            continue
        candidate = os.path.join(current, part)
        if os.path.islink(candidate):
            target = os.readlink(candidate)
            found.append((target, candidate))
            if os.path.isabs(target):
                current = "/"
            pending = [piece for piece in Path(target).parts if piece != "/"] + pending
        else:
            current = candidate
    return found


def bwrap_arguments(work: Path, *, writable: bool = True) -> list[str]:
    """The `bwrap` options that confine a child to `work`, with only /usr and the interpreter readable beside it."""
    # The private /proc, /dev and /tmp come first, so a tree mounted later under one of them (a venv in /tmp) stays visible.
    # Unshare PID/IPC/net/UTS/cgroup and drop all capabilities so detached grandchildren cannot survive or share host/sibling IPC (W3-RQ9-P2-03).
    args = ["--unshare-all", "--unshare-pid", "--unshare-ipc", "--unshare-net", "--cap-drop", "ALL",
            "--die-with-parent", "--new-session", "--tmpfs", "/", "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/dev/shm", "--tmpfs", "/tmp", "--ro-bind", "/usr", "/usr"]
    links: dict[str, str] = {}
    for name in ("bin", "sbin", "lib", "lib32", "lib64"):
        top = Path("/") / name
        if top.is_symlink():
            links[str(top)] = os.readlink(top)
        elif top.is_dir():
            args += ["--ro-bind", str(top), str(top)]
    prefixes = (sys.prefix, sys.exec_prefix, sys.base_prefix, sys.base_exec_prefix)
    binds = sorted({os.path.realpath(prefix) for prefix in prefixes})
    for bind in binds:
        args += ["--ro-bind", bind, bind]

    def inside(path: str) -> bool:
        return path.startswith("/usr/") or any(path.startswith(bind + "/") for bind in binds)

    # A link inside a mounted tree is already there; one outside it (uv links cpython-3.12-… to cpython-3.12.16-…)
    # is recreated so the interpreter's own paths still resolve.
    for path in (sys.executable, *prefixes):
        for target, link in _symlinks(path):
            if not inside(link):
                links.setdefault(link, target)
    for link, target in links.items():
        args += ["--symlink", target, link]
    # The run directory at its real path and, when reached through a link, at the path callers name in arguments.
    given, real = os.path.abspath(work), os.path.realpath(work)
    bind_flag = "--bind" if writable else "--ro-bind"
    for run in dict.fromkeys((real, given)):
        args += [bind_flag, real, run]
    return args + ["--chdir", given, "--remount-ro", "/", *([] if writable else ["--remount-ro", "/tmp", "--remount-ro", "/dev/shm", "--remount-ro", "/dev"])]


def _bwrap() -> str:
    """The `bwrap` command, once it has started the sandboxed interpreter here. A working one is kept for the engine
    process; a failure is checked again on the next run, so a fixed host needs no restart."""
    global _BWRAP
    if _BWRAP:
        return _BWRAP
    command = shutil.which("bwrap")
    if not command:
        raise Refusal("sandbox_unavailable", "This code runs only inside the local sandbox; on Linux it needs bubblewrap (install the bwrap command)")
    work = Path(tempfile.mkdtemp(prefix="raqs-sandbox-probe-")).resolve()
    try:
        probe = subprocess.run([command, *bwrap_arguments(work), sys.executable, "-I", "-B", "-c", "pass"], capture_output=True, text=True, timeout=30,
                               cwd=work, env=_environment(work))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Refusal("sandbox_unavailable", f"bubblewrap could not start a sandbox: {error}") from error
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if probe.returncode:
        reason = probe.stderr.strip()[-500:] or f"exit {probe.returncode}"
        raise Refusal("sandbox_unavailable", f"bubblewrap could not start a sandbox: {reason}. If unprivileged user namespaces are blocked (Ubuntu 23.10 "
                      "and later restrict them through AppArmor), install an AppArmor profile for bwrap or set kernel.apparmor_restrict_unprivileged_userns=0")
    _BWRAP = command
    return command


def _environment(work: Path, *, fsize_bytes: int = DEFAULT_SANDBOX_FSIZE_BYTES) -> dict[str, str]:
    env = {"PATH": "/usr/bin:/bin", "HOME": str(work), "OMP_NUM_THREADS": "1", "PYTHONDONTWRITEBYTECODE": "1"}
    if fsize_bytes != DEFAULT_SANDBOX_FSIZE_BYTES:
        env["RAQS_SANDBOX_FSIZE_BYTES"] = str(int(fsize_bytes))
    return env


def read_bounded_head(path: Path, max_bytes: int = 65536) -> tuple[str, bool]:
    """Read at most `max_bytes` from the start of `path` without loading unbounded child output into memory."""
    if not path.is_file():
        return "", False
    with path.open("rb") as fh:
        raw = fh.read(max_bytes + 1)
    truncated = len(raw) > max_bytes
    return raw[:max_bytes].decode("utf-8", errors="replace"), truncated


def read_bounded_tail(path: Path, max_bytes: int = 65536) -> str:
    """Read at most the final `max_bytes` of `path` safely (prevents parent OOM on flooded stderr/stdout)."""
    if not path.is_file():
        return ""
    size = path.stat().st_size
    with path.open("rb") as fh:
        if size > max_bytes:
            fh.seek(size - max_bytes)
        raw = fh.read(max_bytes)
    return raw.decode("utf-8", errors="replace")


def sandboxed_command(
    work: Path,
    script: Path,
    arguments: list[str],
    *,
    cpu_seconds: int,
    memory_mb: int = 0,
    writable: bool = True,
    fsize_bytes: int = DEFAULT_SANDBOX_FSIZE_BYTES,
    defer_darwin_sandbox: bool = False,
    denied_paths: Iterable[Path] = (),
) -> tuple[list[str], dict[str, str], bool]:
    """Single authoritative OS sandbox launcher shared by custom methods, skill scripts, and executable verifiers."""
    mem_bytes = max(0, int(memory_mb)) * 1024 * 1024
    env = _environment(work, fsize_bytes=fsize_bytes)
    if defer_darwin_sandbox:
        # Per-call forked runners keep BLAS/NumExpr single-threaded so POSIX fork() stays deadlock-free.
        env = {
            **env,
            "OPENBLAS_NUM_THREADS": "1",
            "VECLIB_MAXIMUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "NUMEXPR_NUM_THREADS": "1",
        }
    command = [sys.executable, "-I", "-B", "-c", LAUNCHER, str(cpu_seconds), str(script), *arguments]
    if sys.platform == "darwin":
        sb_profile = profile(work, writable=writable, denied_paths=denied_paths)
        if defer_darwin_sandbox:
            # Trusted preloader parent forks per-call COW children that apply Seatbelt before touching any user code (W3-RQ3-P1-01).
            env = {**env, "RAQS_CHILD_SANDBOX_PROFILE": sb_profile}
            return command, env, False
        return (
            [
                sys.executable,
                "-I",
                "-B",
                "-c",
                DARWIN_LAUNCHER,
                sb_profile,
                str(cpu_seconds),
                str(script),
                *arguments,
            ],
            env,
            False,
        )
    if sys.platform.startswith("linux"):
        if mem_bytes > 0:
            env = {**env, "RAQS_SANDBOX_MEM_BYTES": str(mem_bytes)}
        return [_bwrap(), *bwrap_arguments(work, writable=writable), *posix_cpu_wrapper(cpu_seconds, command)], env, True
    raise Refusal("sandbox_unavailable", "This code runs only inside the local sandbox: macOS Seatbelt or Linux bubblewrap")


def _sandboxed(
    work: Path,
    script: Path,
    arguments: list[str],
    seconds: int,
    *,
    writable: bool = True,
    memory_mb: int = DEFAULT_LINUX_MEMORY_MB,
    defer_darwin_sandbox: bool = False,
    denied_paths: Iterable[Path] = (),
) -> tuple[list[str], dict[str, str], bool]:
    """The command and environment that run `script` with the sandboxed interpreter, confined to `work`, and whether
    the command reports a child's ending signal N as exit status 128 + N (bwrap stays as the child's monitor)."""
    return sandboxed_command(
        work,
        script,
        arguments,
        cpu_seconds=seconds,
        memory_mb=memory_mb,
        writable=writable,
        defer_darwin_sandbox=defer_darwin_sandbox,
        denied_paths=denied_paths,
    )


_CHILD_RSS_SCAN_INTERVAL = 0.25
_CHILD_RSS_SCAN_LOCK = threading.Lock()
_CHILD_RSS_LAST_SCAN: dict[int, float] = {}


def _guard_memory(child: subprocess.Popen) -> None:
    """macOS does not enforce a smaller RLIMIT_AS. Watch isolated children (and any forked workers) from the engine."""
    if sys.platform != "darwin":
        return
    import psutil

    now = time.monotonic()
    pid = child.pid
    with _CHILD_RSS_SCAN_LOCK:
        last_scan = _CHILD_RSS_LAST_SCAN.get(pid, -1.0)
        scan_children = last_scan < 0.0 or (now - last_scan) >= _CHILD_RSS_SCAN_INTERVAL
        if scan_children:
            _CHILD_RSS_LAST_SCAN[pid] = now
            if len(_CHILD_RSS_LAST_SCAN) > 256:
                stale = [k for k, ts in _CHILD_RSS_LAST_SCAN.items() if now - ts > 60.0]
                for k in stale:
                    _CHILD_RSS_LAST_SCAN.pop(k, None)
    try:
        proc = psutil.Process(pid)
        rss = proc.memory_info().rss
        if scan_children:
            for sub in proc.children(recursive=True):
                try:
                    rss += sub.memory_info().rss
                except psutil.NoSuchProcess:
                    continue
    except psutil.NoSuchProcess:
        with _CHILD_RSS_SCAN_LOCK:
            _CHILD_RSS_LAST_SCAN.pop(pid, None)
        return
    if rss > DARWIN_MAX_RSS:
        raise Refusal("sandbox_memory", "The isolated Python process exceeded its resident memory allowance")


_EXTERNAL_LOG_LOCK = threading.Lock()
_EXTERNAL_LOG_DIRS: dict[Path, Path] = {}


def log_paths(work: Path, *, external: bool = False, create: bool = True) -> tuple[Path, Path]:
    """Return `(stdout_path, stderr_path)` — placed in an unguessable per-run random directory outside `work`
    when `external=True` so child code can never compute or stat sibling `<work>.stderr.txt` (W3-RQ6-P0-01)."""
    if external:
        key = work.resolve()
        with _EXTERNAL_LOG_LOCK:
            log_dir = _EXTERNAL_LOG_DIRS.get(key)
            if log_dir is None:
                if not create:
                    return work / "stdout.txt", work / "stderr.txt"
                log_dir = Path(tempfile.mkdtemp(prefix="raqs-sblog-")).resolve()
                _EXTERNAL_LOG_DIRS[key] = log_dir
        return log_dir / "stdout.txt", log_dir / "stderr.txt"
    return work / "stdout.txt", work / "stderr.txt"


def cleanup_external_logs(work: Path) -> None:
    """Remove per-run external log directory (and any legacy sibling log files) created outside `work`."""
    key = work.resolve()
    with _EXTERNAL_LOG_LOCK:
        log_dir = _EXTERNAL_LOG_DIRS.pop(key, None)
    if log_dir is not None:
        shutil.rmtree(log_dir, ignore_errors=True)
    for legacy in (work.parent / f"{work.name}.stdout.txt", work.parent / f"{work.name}.stderr.txt"):
        try:
            legacy.unlink(missing_ok=True)
        except OSError:
            pass


def run_python(work: Path, script: Path, arguments: list[str], stdin: str, seconds: int, cancelled: Callable[[], bool], failure: str,
               *, requests: Iterable[dict] | None = None, receive: Callable[[dict], None] | None = None, writable: bool = True, defer_darwin_sandbox: bool = False) -> None:
    """Run `script` with the sandboxed interpreter within `seconds` of CPU time; a failure raises `failure` with the
    end of its error output."""
    use_external_logs = (not writable) or defer_darwin_sandbox
    out_path, err_path = log_paths(work, external=use_external_logs)
    denied = (err_path.parent,) if use_external_logs else ()
    try:
        if requests is None:
            args, env, signal_status = _sandboxed(work, script, arguments, seconds, writable=writable, defer_darwin_sandbox=defer_darwin_sandbox, denied_paths=denied)
            process(args, stdin, seconds + 5, cancelled, work, out_path, err_path, env=env, signal_status=signal_status, guard=_guard_memory)
        else:
            if receive is None:
                raise ValueError("Streaming input requires a result reader")
            session = sandbox_session(
                work,
                script,
                arguments,
                seconds,
                cancelled,
                writable=writable,
                defer_darwin_sandbox=defer_darwin_sandbox,
            )
            try:
                for request in requests:
                    session.check()
                    receive(session.ask(request))
                session.finish()
            finally:
                session.close()
    except Refusal as error:
        if error.code != "process_failed":
            raise
        raise failed(work, error, failure) from error
    finally:
        if use_external_logs:
            cleanup_external_logs(work)


def failed(work: Path, error: Refusal, failure: str) -> Refusal:
    """A sandboxed process that failed, as `failure` with the end of its error output."""
    _, ext_err = log_paths(work, external=True, create=False)
    err_path = ext_err if ext_err.is_file() else (work / "stderr.txt")
    tail = read_bounded_tail(err_path, 65536).strip().splitlines()[-12:]
    return Refusal(failure, "\n".join(tail)[-2000:] or error.detail)


def sandbox_session(work: Path, script: Path, arguments: list[str], seconds: int, cancelled: Callable[[], bool], *, writable: bool = True, defer_darwin_sandbox: bool = False) -> Session:
    """`script` in the sandbox within `seconds` of CPU time, kept open to answer one JSON line at a time
    (raqs.process.Session)."""
    use_external_logs = (not writable) or defer_darwin_sandbox
    out_path, err_path = log_paths(work, external=use_external_logs)
    denied = (err_path.parent,) if use_external_logs else ()
    if defer_darwin_sandbox and sys.platform == "darwin":
        from raqs.custom_method_zygote import spawn_custom_method_session

        z_env = {
            **_environment(work),
            "OPENBLAS_NUM_THREADS": "1",
            "VECLIB_MAXIMUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "NUMEXPR_NUM_THREADS": "1",
        }
        z_session = spawn_custom_method_session(
            work,
            script,
            arguments,
            seconds,
            cancelled,
            out_path,
            err_path,
            env=z_env,
            fsize_bytes=DEFAULT_SANDBOX_FSIZE_BYTES,
            writable=writable,
            denied_paths=denied,
            guard=_guard_memory,
        )
        if z_session is not None:
            return z_session
    args, env, signal_status = _sandboxed(work, script, arguments, seconds, writable=writable, defer_darwin_sandbox=defer_darwin_sandbox, denied_paths=denied)
    return Session(args, seconds + 5, cancelled, work, out_path, err_path, env=env, signal_status=signal_status, guard=_guard_memory)
