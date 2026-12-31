"""Opt-in warm fork-zygote for isolated `raqs.qlib_worker` numerical runs (v1.2 §1.3 / EXP-R1-03 & EXP-R2-06).

Pre-imports strictly single-threaded, zero-pandas/zero-pyarrow numerical stacks once in a clean daemon
process (`threading.active_count() == 1`, `"pandas" not in sys.modules`, `"pyarrow" not in sys.modules`),
then forks a 100% isolated OS worker process per numerical job with:
  - explicit `owner / run_id` tagged FD allowlist & `FD_CLOEXEC` verification (`fd-audit.<run_id>.json`);
  - per-run `RunCleanupRegistry(run_id)` without ever calling global `atexit._clear()`;
  - independent process group (`os.setsid()`), RNG entropy reset, isolated `os.environ`, `wall_seconds` timeout,
    cancellation forwarding, and deterministic Cold fallback on transport / zygote failure.

Never enabled unless `RAQS_QLIB_ZYGOTE_SOCK` is explicitly set in the caller's environment.
"""

from __future__ import annotations

import atexit
import fcntl
import json
import logging
import os
import random
import selectors
import signal
import socket
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Callable

from raqs.contracts import Refusal

for _blas_var in (
    "VECLIB_MAXIMUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_blas_var, "1")

log = logging.getLogger(__name__)

EXIT_FD_VIOLATION = 86
EXIT_CLOEXEC_VIOLATION = 87

_ZYGOTE_PID: int | None = None


def list_open_fds() -> set[int]:
    """Return all currently open numeric file descriptors in this process.

    Verifies each entry with `fcntl.F_GETFD` after directory listing closes so macOS/Linux
    transient `opendir` FDs are never misreported as open descriptors.
    """
    candidates: set[int] = set()
    for fd_dir in ("/dev/fd", "/proc/self/fd"):
        try:
            candidates = {int(name) for name in os.listdir(fd_dir) if name.isdigit()}
            break
        except OSError:
            continue
    if not candidates:
        return {0, 1, 2}
    still_open: set[int] = set()
    for fd in candidates:
        try:
            fcntl.fcntl(fd, fcntl.F_GETFD)
            still_open.add(fd)
        except OSError:
            pass
    return still_open


def has_fd_cloexec(fd: int) -> bool:
    """True when `FD_CLOEXEC` is set on `fd`."""
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFD)
        return bool(flags & fcntl.FD_CLOEXEC)
    except OSError:
        return False


def audit_child_fds(
    run_id: str,
    allowed_entries: list[dict],
    *,
    zygote_pid: int,
    audit_path: Path | None = None,
) -> dict:
    """Audit all open descriptors in a forked child against `{0, 1, 2} ∪ registered_ipc_fds(owner, run_id)`.

    Fails closed on any unregistered FD or any registered IPC FD missing `FD_CLOEXEC`.
    """
    open_fds = sorted(list_open_fds())
    registered_by_fd = {int(entry["fd"]): dict(entry) for entry in allowed_entries}
    allow_set = {0, 1, 2} | set(registered_by_fd.keys())
    unregistered = sorted(fd for fd in open_fds if fd not in allow_set)

    verified_entries: list[dict] = []
    missing_cloexec: list[int] = []
    for fd, meta in sorted(registered_by_fd.items()):
        cloexec = has_fd_cloexec(fd)
        entry = {
            "fd": fd,
            "owner": str(meta.get("owner") or "qlib_zygote.worker"),
            "run_id": str(meta.get("run_id") or run_id),
            "purpose": str(meta.get("purpose") or "ipc"),
            "direction": str(meta.get("direction") or "child->parent"),
            "creator": str(meta.get("creator") or "zygote_parent.spawn_job"),
            "fd_cloexec": cloexec,
            "expected_close_stage": str(meta.get("expected_close_stage") or "post_reply"),
        }
        verified_entries.append(entry)
        if not cloexec:
            missing_cloexec.append(fd)

    if unregistered:
        status = "VIOLATION_UNREGISTERED_FD"
    elif missing_cloexec:
        status = "VIOLATION_MISSING_CLOEXEC"
    else:
        status = "PASS"

    report = {
        "schema_version": "fd-audit.v1",
        "run_id": run_id,
        "zygote_pid": zygote_pid,
        "child_pid": os.getpid(),
        "status": status,
        "open_fds": open_fds,
        "allowed_fds": verified_entries,
        "unregistered_fds": unregistered,
        "missing_cloexec_fds": missing_cloexec,
    }
    if audit_path is not None:
        audit_path.parent.mkdir(parents=True, exist_ok=True)
        audit_path.write_text(json.dumps(report, indent=2, sort_keys=True), encoding="utf-8")
    return report


class RunCleanupRegistry:
    """Per-run LIFO cleanup registry for forked workers (replaces global `atexit._clear()`, EXP-R2-06)."""

    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        self._items: list[tuple[str, Callable[[], None]]] = []
        self._executed = 0
        self._errors: list[dict[str, str]] = []
        self._closed = False

    def register(self, name: str, fn: Callable[[], None]) -> None:
        self._items.append((name, fn))

    def run_all(self) -> dict:
        if self._closed:
            return self.summary()
        self._closed = True
        total = len(self._items)
        while self._items:
            name, fn = self._items.pop()
            try:
                fn()
            except BaseException as exc:  # noqa: BLE001
                self._errors.append({"name": name, "error": f"{type(exc).__name__}: {exc}"})
            finally:
                self._executed += 1
        return {
            "run_id": self.run_id,
            "registered": total,
            "executed": self._executed,
            "remaining": len(self._items),
            "errors": list(self._errors),
        }

    def summary(self) -> dict:
        return {
            "run_id": self.run_id,
            "registered": self._executed + len(self._items),
            "executed": self._executed,
            "remaining": len(self._items),
            "errors": list(self._errors),
        }


class ZygoteTransportError(RuntimeError):
    """Raised when the zygote UDS is unreachable or the zygote daemon dies mid-flight (triggers Cold fallback)."""


def _signal_name(sig: int) -> str:
    try:
        return signal.Signals(sig).name
    except ValueError:
        return f"SIG{sig}"


def ensure_prefork_clean_runtime(owner: str) -> None:
    """Single authoritative pre-fork runtime invariant guard shared by `qlib_zygote` and `engine_zygote`.

    Uses explicit `if ...: raise RuntimeError(...)` (NEVER `assert`) so `python -O` cannot strip the
    fail-closed guard (RAQS-V11-ZYGOTE-ASSERT-FAILOPEN).
    """
    if "pandas" in sys.modules or "pyarrow" in sys.modules:
        raise RuntimeError(
            f"{owner} must defer pandas/pyarrow imports until post-fork "
            f"(pandas={'pandas' in sys.modules}, pyarrow={'pyarrow' in sys.modules})"
        )
    active_threads = threading.active_count()
    if active_threads != 1:
        raise RuntimeError(
            f"{owner} must remain single-threaded before fork, got {active_threads} active threads"
        )


def _pid_or_pgroup_alive(pid: int) -> bool:
    for probe in (os.killpg, os.kill):
        try:
            probe(pid, 0)
            return True
        except ProcessLookupError:
            continue
        except PermissionError:
            return True
    return False


def _terminate_worker_pgroup(
    pid: int,
    *,
    grace_s: float = 0.5,
    reap_fn: Callable[[], None] | None = None,
    is_active_fn: Callable[[], bool] | None = None,
) -> None:
    """Terminate an isolated worker process group with `SIGTERM -> SIGKILL` escalation and wait until
    the process group is confirmed dead (eliminates orphan double-write races on zygote SIGKILL or
    cancel_pid, RAQS-V11-Q-P1-02)."""
    if pid <= 1:
        return

    def _still_alive() -> bool:
        if reap_fn is not None:
            reap_fn()
        if is_active_fn is not None and not is_active_fn():
            return _pid_or_pgroup_alive(pid)
        return _pid_or_pgroup_alive(pid)

    def _send(sig: int) -> None:
        for fn in (os.killpg, os.kill):
            try:
                fn(pid, sig)
            except (ProcessLookupError, PermissionError):
                pass

    if not _still_alive():
        return
    _send(signal.SIGTERM)
    deadline = time.monotonic() + max(0.05, float(grace_s))
    while time.monotonic() < deadline:
        if not _still_alive():
            return
        time.sleep(0.015)

    _send(signal.SIGKILL)
    kill_deadline = time.monotonic() + 2.0
    while time.monotonic() < kill_deadline:
        if not _still_alive():
            return
        time.sleep(0.015)


def _preload_zygote_stacks() -> None:
    """Pre-import strictly single-threaded numerical stacks with ZERO pandas/pyarrow transitive import."""
    sys.dont_write_bytecode = True
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("OMP_NUM_THREADS", "1")
    os.environ.setdefault("MPLBACKEND", "Agg")

    import backtrader  # noqa: F401
    import clarabel  # noqa: F401
    import cvxpy  # noqa: F401
    import dill  # noqa: F401
    import fire  # noqa: F401
    import joblib  # noqa: F401
    import loguru  # noqa: F401
    import matplotlib  # noqa: F401

    matplotlib.use("Agg", force=True)

    import matplotlib.pyplot  # noqa: F401
    import numpy  # noqa: F401
    import pydantic  # noqa: F401
    import ruamel.yaml  # noqa: F401
    import scipy  # noqa: F401
    import scipy.cluster.hierarchy  # noqa: F401
    import scipy.optimize  # noqa: F401
    import scipy.stats  # noqa: F401
    import tqdm  # noqa: F401
    import yaml  # noqa: F401

    import raqs.contracts  # noqa: F401

    ensure_prefork_clean_runtime("qlib_zygote")


def _run_forked_job(
    req: dict,
    *,
    result_write_fd: int,
    zygote_pid: int,
) -> int:
    """Execute one isolated `raqs.qlib_worker` job (or diagnostic action) inside the forked child."""
    run_id = str(req.get("run_id") or f"run-{os.getpid()}")
    job_path = Path(req["job"]).resolve() if req.get("job") else None
    stdout_path = Path(req["stdout"]).resolve()
    stderr_path = Path(req["stderr"]).resolve()
    audit_path = (
        Path(req["fd_audit"]).resolve()
        if req.get("fd_audit")
        else (job_path.parent / f"fd-audit.{run_id}.json" if job_path is not None else stdout_path.parent / f"fd-audit.{run_id}.json")
    )

    stdout_path.parent.mkdir(parents=True, exist_ok=True)
    stderr_path.parent.mkdir(parents=True, exist_ok=True)

    devnull_fd = os.open(os.devnull, os.O_RDONLY)
    out_fd = os.open(str(stdout_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    err_fd = os.open(str(stderr_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    os.dup2(devnull_fd, 0)
    os.dup2(out_fd, 1)
    os.dup2(err_fd, 2)
    for tmp_fd in (devnull_fd, out_fd, err_fd):
        if tmp_fd > 2:
            os.close(tmp_fd)
    sys.stdout = open(1, "w", buffering=1, closefd=False)
    sys.stderr = open(2, "w", buffering=1, closefd=False)

    # Create independent session/process group so timeout/cancel kills the worker & all grandchildren.
    try:
        os.setsid()
    except OSError:
        pass

    # Post-fork explicit FD allowlist + FD_CLOEXEC verification BEFORE any business logic runs.
    allowed_entries = [
        {
            "fd": result_write_fd,
            "owner": "qlib_zygote.worker",
            "run_id": run_id,
            "purpose": "result_pipe_write",
            "direction": "child->parent",
            "creator": "zygote_parent.spawn_job",
            "expected_close_stage": "post_reply",
        }
    ]
    fd_report = audit_child_fds(run_id, allowed_entries, zygote_pid=zygote_pid, audit_path=audit_path)
    if fd_report["status"] != "PASS":
        code = EXIT_FD_VIOLATION if fd_report["status"] == "VIOLATION_UNREGISTERED_FD" else EXIT_CLOEXEC_VIOLATION
        payload = {
            "ok": False,
            "status": fd_report["status"],
            "fd_audit": str(audit_path),
            "unregistered_fds": fd_report["unregistered_fds"],
            "missing_cloexec_fds": fd_report["missing_cloexec_fds"],
        }
        try:
            os.write(result_write_fd, (json.dumps(payload) + "\n").encode("utf-8"))
        except OSError:
            pass
        try:
            os.close(result_write_fd)
        except OSError:
            pass
        sys.stderr.write(f"FD audit violation ({fd_report['status']}): {json.dumps(payload)}\n")
        sys.stderr.flush()
        return code

    registry = RunCleanupRegistry(run_id)
    terminated_by_signal = {"sig": None}

    def _on_child_term(signum, _frame):
        terminated_by_signal["sig"] = signum
        registry.run_all()
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, _on_child_term)

    exit_code = 0
    worker_meta: dict = {
        "run_id": run_id,
        "child_pid": os.getpid(),
        "zygote_pid": zygote_pid,
        "fd_audit": str(audit_path),
        "fd_audit_status": fd_report["status"],
    }
    try:
        # Complete per-job environment & entropy isolation.
        req_env = req.get("env")
        if isinstance(req_env, dict):
            os.environ.clear()
            for k, v in req_env.items():
                if isinstance(k, str) and isinstance(v, str):
                    os.environ[k] = v
        os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
        sys.dont_write_bytecode = True

        import numpy as _np

        rng_seed = req.get("rng_seed")
        if rng_seed is not None:
            random.seed(int(rng_seed))
            _np.random.seed(int(rng_seed))
        else:
            entropy = int.from_bytes(os.urandom(8), "little")
            random.seed(entropy)
            _np.random.seed(entropy & 0xFFFFFFFF)

        # Re-initialize raqs.process synchronization primitives post-fork so zero parent locks survive.
        if "raqs.process" in sys.modules:
            import raqs.process as _raqs_proc

            _raqs_proc._SLOTS = threading.BoundedSemaphore(_raqs_proc.compute_workers())
            _raqs_proc._ACTIVITY_LOCK = threading.Lock()
            _raqs_proc._ACTIVE = 0

        if req.get("cwd"):
            os.chdir(req["cwd"])

        if job_path is None:
            raise ValueError("qlib_zygote request missing 'job' path")
        sys.argv = ["raqs.qlib_worker", str(job_path)]
        from raqs import qlib_worker

        qlib_worker.main()
    except SystemExit as exc:
        if isinstance(exc.code, int):
            exit_code = exc.code
        elif exc.code is None:
            exit_code = 0
        else:
            sys.stderr.write(f"{exc.code}\n")
            exit_code = 1
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        sys.stderr.flush()
        exit_code = 1
    finally:
        cleanup_summary = registry.run_all()
        worker_meta["cleanup_registry_verified"] = cleanup_summary
        # Execute business atexit handlers registered inside THIS child (parent hooks are PID-guarded!).
        try:
            atexit._run_exitfuncs()
        except BaseException:
            traceback.print_exc(file=sys.stderr)
        try:
            os.write(result_write_fd, (json.dumps(worker_meta) + "\n").encode("utf-8"))
        except OSError:
            pass
        try:
            os.close(result_write_fd)
        except OSError:
            pass
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
    return exit_code


def query_zygote_stats(sock_path: str | Path, timeout: float = 3.0) -> dict:
    """Query live FD/job telemetry from a running `qlib_zygote` daemon."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(sock_path))
        sock.sendall(b'{"stats":true}\n')
        buf = b""
        while b"\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        return json.loads(buf.decode("utf-8").strip())
    finally:
        sock.close()


def send_zygote_control(sock_path: str | Path, payload: dict, timeout: float = 3.0) -> dict:
    """Send a short control request (`ping`, `stats`, `cancel_pid`, etc.) to `qlib_zygote`."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(str(sock_path))
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
        line = buf.split(b"\n", 1)[0].decode("utf-8").strip()
        return json.loads(line) if line else {}
    finally:
        sock.close()


def run_via_qlib_zygote(
    sock_path: str | Path,
    job: Path | None,
    timeout: float,
    cancelled: Callable[[], bool],
    cwd: Path,
    stdout: Path,
    stderr: Path,
    env: dict[str, str] | None = None,
    *,
    run_id: str | None = None,
    extra_request: dict | None = None,
) -> dict:
    """Dispatch one isolated numerical job to `qlib_zygote`, enforcing `timeout` & `cancelled`.

    Raises `ZygoteTransportError` if the zygote socket is unavailable or dies mid-flight so callers
    can deterministically fall back to Cold `process()`. Raises `Refusal` on real worker failure,
    timeout, or cancellation (identical contract to `raqs.process.process`).
    """
    started = time.monotonic()
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(5.0)
    try:
        sock.connect(str(sock_path))
    except OSError as exc:
        sock.close()
        raise ZygoteTransportError(f"qlib_zygote connect failed: {exc}") from exc

    req_payload = {
        "run_id": run_id or (job.parent.name if job is not None else f"run-{int(time.time() * 1000)}"),
        "job": str(job.resolve()) if job is not None else None,
        "cwd": str(cwd.resolve()),
        "stdout": str(stdout.resolve()),
        "stderr": str(stderr.resolve()),
        "env": dict(env) if env is not None else dict(os.environ),
        **(extra_request or {}),
    }

    child_pid: int | None = None
    buf = b""

    def _read_line(wait_s: float) -> bytes | None:
        nonlocal buf
        if b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            return line
        sock.settimeout(max(0.02, wait_s))
        try:
            chunk = sock.recv(8192)
        except TimeoutError:
            return None
        except OSError as exc:
            raise ZygoteTransportError(f"qlib_zygote recv failed: {exc}") from exc
        if not chunk:
            raise ZygoteTransportError("qlib_zygote closed UDS before reporting child exit")
        buf += chunk
        if b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            return line
        return None

    def _cancel_remote_child() -> None:
        if child_pid is None:
            return
        try:
            send_zygote_control(sock_path, {"cancel_pid": child_pid}, timeout=2.0)
        except OSError:
            pass
        # Always verify & escalate locally with SIGTERM -> SIGKILL so no orphan worker survives.
        _terminate_worker_pgroup(child_pid, grace_s=0.5)

    try:
        try:
            sock.sendall((json.dumps(req_payload) + "\n").encode("utf-8"))
        except OSError as exc:
            raise ZygoteTransportError(f"qlib_zygote send failed: {exc}") from exc

        # Wait for initial `{"pid": ...}` acknowledgement.
        ack_deadline = time.monotonic() + 5.0
        while True:
            rem = ack_deadline - time.monotonic()
            if rem <= 0:
                raise ZygoteTransportError("qlib_zygote timed out waiting for spawn ACK")
            line = _read_line(min(0.2, rem))
            if line is not None:
                msg = json.loads(line.decode("utf-8"))
                if "error" in msg:
                    raise ZygoteTransportError(f"qlib_zygote spawn error: {msg['error']}")
                child_pid = int(msg["pid"])
                break

        # Wait for final `{"exit": true, ...}` receipt while honoring `cancelled()` and `timeout`.
        while True:
            if cancelled():
                _cancel_remote_child()
                raise Refusal("cancelled", "Task stop requested")
            elapsed = time.monotonic() - started
            if elapsed > timeout:
                _cancel_remote_child()
                raise Refusal("timeout", f"Execution exceeded {timeout}s")
            line = _read_line(min(0.2, max(0.02, timeout - elapsed)))
            if line is None:
                continue
            receipt = json.loads(line.decode("utf-8"))
            if receipt.get("exit"):
                sig_name = receipt.get("signal")
                code = receipt.get("code")
                if sig_name is not None:
                    raise Refusal("process_failed", f"it was ended by {sig_name}")
                if code != 0:
                    raise Refusal("process_failed", f"exit {code}")
                return receipt
    except ZygoteTransportError:
        # Mid-flight zygote crash/SIGKILL: MUST kill & confirm exit of orphaned worker process group BEFORE
        # allowing caller to start Cold fallback into the same run directory (RAQS-V11-Q-P1-02).
        if child_pid is not None:
            _terminate_worker_pgroup(child_pid, grace_s=0.5)
        raise
    finally:
        try:
            sock.close()
        except OSError:
            pass


def main(argv: list[str] | None = None) -> int:
    global _ZYGOTE_PID
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        sys.stderr.write("usage: python -B -m raqs.qlib_zygote <socket_path>\n")
        return 2

    _preload_zygote_stacks()
    _ZYGOTE_PID = os.getpid()
    # Close any stray non-stdio FDs inherited from the launching shell/harness so the zygote starts clean.
    for stray_fd in sorted(list_open_fds() - {0, 1, 2}):
        try:
            os.close(stray_fd)
        except OSError:
            pass

    sock_path = Path(args[0]).resolve()
    sock_path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(sock_path.parent, 0o700)
    if sock_path.exists():
        sock_path.unlink()

    # PID-guarded host lifecycle cleanup: removes socket only when the zygote host itself exits,
    # never triggered inside forked children (eliminates any need for global `atexit._clear()`).
    def _host_only_cleanup():
        if os.getpid() != _ZYGOTE_PID:
            return
        try:
            if sock_path.exists():
                sock_path.unlink()
        except OSError:
            pass

    atexit.register(_host_only_cleanup)

    pipe_r, pipe_w = os.pipe()
    os.set_blocking(pipe_r, False)
    os.set_blocking(pipe_w, False)
    signal.set_wakeup_fd(pipe_w, warn_on_full_buffer=False)

    stopping = False

    def _on_stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    def _on_chld(_signum, _frame):
        pass

    signal.signal(signal.SIGTERM, _on_stop)
    signal.signal(signal.SIGINT, _on_stop)
    signal.signal(signal.SIGCHLD, _on_chld)

    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(sock_path))
    os.chmod(sock_path, 0o600)
    server.listen(128)
    server.setblocking(False)

    sel = selectors.DefaultSelector()
    sel.register(server, selectors.EVENT_READ, data="accept")
    sel.register(pipe_r, selectors.EVENT_READ, data="signal")

    # Active jobs: pid -> {"conn": socket, "res_r": int, "run_id": str}
    active: dict[int, dict] = {}
    jobs_served = 0

    def _read_pipe_json(fd: int) -> dict | None:
        chunks: list[bytes] = []
        os.set_blocking(fd, False)
        while True:
            try:
                data = os.read(fd, 65536)
                if not data:
                    break
                chunks.append(data)
            except BlockingIOError:
                break
            except OSError:
                break
        if not chunks:
            return None
        raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not raw:
            return None
        try:
            return json.loads(raw.splitlines()[-1])
        except Exception:
            return {"raw": raw[:500]}

    def _reap_children():
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return
            if pid <= 0:
                return
            entry = active.pop(pid, None)
            if entry is None:
                continue
            client = entry["conn"]
            res_r = entry["res_r"]
            worker_meta = _read_pipe_json(res_r)
            try:
                os.close(res_r)
            except OSError:
                pass
            code = os.waitstatus_to_exitcode(status)
            if os.WIFSIGNALED(status):
                payload = {
                    "exit": True,
                    "code": None,
                    "signal": _signal_name(os.WTERMSIG(status)),
                    "child_pid": pid,
                    "zygote_pid": _ZYGOTE_PID,
                    "worker_meta": worker_meta,
                }
            else:
                payload = {
                    "exit": True,
                    "code": code,
                    "signal": None,
                    "child_pid": pid,
                    "zygote_pid": _ZYGOTE_PID,
                    "worker_meta": worker_meta,
                }
            try:
                client.settimeout(2.0)
                client.sendall((json.dumps(payload) + "\n").encode("utf-8"))
            except OSError:
                pass
            finally:
                try:
                    client.close()
                except OSError:
                    pass

    direct_ppid = os.getppid()
    _explicit_ppid_raw = os.environ.pop("RAQS_ZYGOTE_PARENT_PID", "").strip()
    _explicit_ppid = (
        int(_explicit_ppid_raw)
        if _explicit_ppid_raw.isdigit() and int(_explicit_ppid_raw) > 1
        else None
    )

    def _parent_or_socket_gone() -> bool:
        if not sock_path.exists():
            return True
        if direct_ppid > 1 and os.getppid() != direct_ppid:
            return True
        if _explicit_ppid is not None:
            try:
                os.kill(_explicit_ppid, 0)
            except ProcessLookupError:
                return True
            except PermissionError:
                pass
        return False

    sys.stdout.write("READY\n")
    sys.stdout.flush()

    try:
        while not stopping:
            try:
                events = sel.select(timeout=0.25)
            except InterruptedError:
                _reap_children()
                continue
            if _parent_or_socket_gone():
                stopping = True
                break
            for key, _ in events:
                if key.data == "signal":
                    try:
                        while os.read(pipe_r, 4096):
                            pass
                    except BlockingIOError:
                        pass
                    _reap_children()
                elif key.data == "accept":
                    while True:
                        try:
                            conn, _ = server.accept()
                        except BlockingIOError:
                            break
                        conn.settimeout(5.0)
                        try:
                            buf = b""
                            while b"\n" not in buf and len(buf) < 1_048_576:
                                chunk = conn.recv(8192)
                                if not chunk:
                                    break
                                buf += chunk
                            line = buf.split(b"\n", 1)[0].decode("utf-8").strip()
                            if not line:
                                conn.close()
                                continue
                            req = json.loads(line)
                            if req.get("ping"):
                                conn.sendall(b'{"ok":true}\n')
                                conn.close()
                                continue
                            if req.get("stats"):
                                _reap_children()
                                # Exclude current transient `conn` from open_fd_count so consecutive probes compare apples to apples.
                                open_cnt = len(list_open_fds() - {conn.fileno()})
                                conn.sendall(
                                    (
                                        json.dumps(
                                            {
                                                "ok": True,
                                                "zygote_pid": _ZYGOTE_PID,
                                                "open_fd_count": open_cnt,
                                                "active_jobs": len(active),
                                                "jobs_served": jobs_served,
                                            }
                                        )
                                        + "\n"
                                    ).encode("utf-8")
                                )
                                conn.close()
                                continue
                            if req.get("cancel_pid"):
                                target_pid = int(req["cancel_pid"])
                                if target_pid in active:
                                    _terminate_worker_pgroup(
                                        target_pid,
                                        grace_s=0.5,
                                        reap_fn=_reap_children,
                                        is_active_fn=lambda _p=target_pid: _p in active,
                                    )
                                conn.sendall(b'{"ok":true}\n')
                                conn.close()
                                continue
                        except Exception as exc:
                            try:
                                conn.sendall((json.dumps({"error": str(exc)}) + "\n").encode("utf-8"))
                            except OSError:
                                pass
                            conn.close()
                            continue

                        # Verify pre-fork single-threaded & zero-pandas/pyarrow invariant via shared guard (immune to -O).
                        try:
                            ensure_prefork_clean_runtime("qlib_zygote")
                        except RuntimeError as prefork_err:
                            conn.sendall((json.dumps({"error": str(prefork_err)}) + "\n").encode("utf-8"))
                            conn.close()
                            continue

                        # Allocate per-job result pipe with explicit FD_CLOEXEC on BOTH ends.
                        res_r, res_w = os.pipe()
                        os.set_inheritable(res_r, False)
                        os.set_inheritable(res_w, False)

                        # Enumerate ONLY known daemon infrastructure FDs so child closes them explicitly
                        # while any unexpected stray FD stays visible to post-fork `audit_child_fds`.
                        daemon_fds = {server.fileno(), conn.fileno(), pipe_r, pipe_w, res_r}
                        try:
                            sel_fd = sel.fileno()
                            if isinstance(sel_fd, int) and sel_fd > 2:
                                daemon_fds.add(sel_fd)
                        except Exception:
                            pass
                        for sibling in active.values():
                            try:
                                daemon_fds.add(sibling["conn"].fileno())
                            except Exception:
                                pass
                            daemon_fds.add(sibling["res_r"])

                        sys.stdout.flush()
                        sys.stderr.flush()
                        pid = os.fork()
                        if pid == 0:
                            signal.set_wakeup_fd(-1)
                            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
                            signal.signal(signal.SIGTERM, signal.SIG_DFL)
                            signal.signal(signal.SIGINT, signal.SIG_DFL)
                            try:
                                sel.close()
                            except Exception:
                                pass
                            for fd in sorted(daemon_fds):
                                if fd > 2 and fd != res_w:
                                    try:
                                        os.close(fd)
                                    except OSError:
                                        pass
                            exit_code = _run_forked_job(
                                req,
                                result_write_fd=res_w,
                                zygote_pid=_ZYGOTE_PID,
                            )
                            os._exit(exit_code)
                        else:
                            # Parent IMMEDIATELY closes child's write end (direction separation).
                            try:
                                os.close(res_w)
                            except OSError:
                                pass
                            jobs_served += 1
                            conn.settimeout(5.0)
                            try:
                                conn.sendall((json.dumps({"pid": pid, "zygote_pid": _ZYGOTE_PID}) + "\n").encode("utf-8"))
                                active[pid] = {
                                    "conn": conn,
                                    "res_r": res_r,
                                    "run_id": str(req.get("run_id") or f"run-{pid}"),
                                }
                            except OSError:
                                try:
                                    os.close(res_r)
                                except OSError:
                                    pass
                                try:
                                    conn.close()
                                except OSError:
                                    pass
                                try:
                                    os.killpg(pid, signal.SIGKILL)
                                except OSError:
                                    pass
            _reap_children()
    finally:
        for pid, entry in list(active.items()):
            try:
                os.killpg(pid, signal.SIGTERM)
            except OSError:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
        deadline = time.monotonic() + 2.0
        while active and time.monotonic() < deadline:
            _reap_children()
            if active:
                time.sleep(0.05)
        for pid, entry in list(active.items()):
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
            try:
                os.close(entry["res_r"])
            except OSError:
                pass
            try:
                entry["conn"].close()
            except OSError:
                pass
        _reap_children()
        try:
            sel.close()
        except Exception:
            pass
        try:
            server.close()
        except Exception:
            pass
        for fd in (pipe_r, pipe_w):
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            if sock_path.exists():
                sock_path.unlink()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
