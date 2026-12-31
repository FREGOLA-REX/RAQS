"""Safe single-threaded macOS fork-zygote for `raqs.custom_methods` and `raqs.custom` sandboxed runners
(RAQS-PERF-ARCH-02).

Preserves ALL 9 security and isolation layers 1:1 with cold `sandbox_session`:
  1. Strictly single-threaded pre-fork daemon (`threading.active_count() == 1`, `pyarrow` blocked via
     `sys.modules["pyarrow"] = None`, single-thread BLAS/OMP/NumExpr; explicit fail-closed `if ... raise`,
     NEVER `assert`).
  2. Never loads or executes user `method.py` inside the zygote — every `MethodSession` worker is a fresh
     forked OS process (`os.setsid()`), and inside `runner.py` every single call still forks a fresh
     Seatbelt-confined COW grandchild.
  3. Explicit FD allowlist audit after fork: closes every inherited daemon/socket/sentinel/status FD and
     verifies `list_open_fds() <= {0, 1, 2}` (fails closed with `EXIT_FD_VIOLATION=86`).
  4. Clean `os.environ` reset to the exact sandbox environment + `os.chdir(work)` + fresh RNG entropy.
  5. Exact `RLIMIT_CPU` and `RLIMIT_FSIZE` enforcement applied per forked worker.
  6. Exact per-run `RunCleanupRegistry(run_id)` without ever calling global `atexit._clear()`.
  7. Exact macOS Seatbelt `(deny default)` profile (`RAQS_CHILD_SANDBOX_PROFILE`) denying external log dirs
     and the zygote socket dir, enforced inside every per-call forked child before reading user code.
  8. Exact `DARWIN_MAX_RSS` (`_guard_memory`) monitoring, cancellation, wall timeout, and process-group
     `SIGTERM -> SIGKILL` teardown (`os.killpg`).
  9. Deterministic Cold fallback when disabled (`RAQS_CUSTOM_METHOD_ZYGOTE=0`), non-darwin (Linux `bwrap`),
     or on any transport error, plus kernel parent-death sentinel pipe guaranteeing zero orphan daemons.
"""

from __future__ import annotations

import atexit
import fcntl
import json
import os
import selectors
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path

from raqs.contracts import Refusal
from raqs.qlib_zygote import _terminate_worker_pgroup

_DISABLED_VALUES = frozenset({"0", "false", "off", "no"})


def custom_method_zygote_enabled() -> bool:
    """Enabled by default on macOS (`darwin`) unless `RAQS_CUSTOM_METHOD_ZYGOTE=0`; never used on Linux (`bwrap`)."""
    if sys.platform != "darwin":
        return False
    raw = os.environ.get("RAQS_CUSTOM_METHOD_ZYGOTE", "1").strip().lower()
    return raw not in _DISABLED_VALUES


def ensure_custom_zygote_prefork_clean() -> None:
    """Fail-closed pre-fork runtime guard (explicit `if ... raise`, NEVER `assert`)."""
    if sys.modules.get("pyarrow") is not None:
        raise RuntimeError("custom_method_zygote must block pyarrow before fork")
    active = threading.active_count()
    if active != 1:
        raise RuntimeError(f"custom_method_zygote must remain single-threaded before fork, got {active} threads")


def _set_cloexec(fd: int, cloexec: bool) -> None:
    flags = fcntl.fcntl(fd, fcntl.F_GETFD)
    if cloexec:
        fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
    else:
        fcntl.fcntl(fd, fcntl.F_SETFD, flags & ~fcntl.FD_CLOEXEC)


def _format_exit_status(code: int | None) -> str:
    if code is None:
        return "it closed its output but is still running"
    if code >= 0:
        return f"exit {code}"
    number = -code
    if number == getattr(signal, "SIGXCPU", None):
        return "it reached its CPU time limit (SIGXCPU)"
    if number == signal.SIGKILL:
        return "it was killed (SIGKILL), as when memory runs out"
    try:
        return f"it was ended by {signal.Signals(number).name}"
    except ValueError:
        return f"it was ended by signal {number}"


class _PidHandle:
    """Minimal Popen-compatible handle exposing `.pid` for `raqs.sandbox._guard_memory`."""

    __slots__ = ("pid",)

    def __init__(self, pid: int) -> None:
        self.pid = int(pid)


class ZygoteBackedSession:
    """Drop-in `raqs.process.Session` backed by a freshly forked OS process from the single-threaded zygote."""

    def __init__(
        self,
        pid: int,
        stdin_w: int,
        stdout_r: int,
        status_r: int,
        timeout: float,
        cancelled: Callable[[], bool],
        stdout_path: Path,
        stderr_path: Path,
        *,
        guard: Callable[[object], None] | None = None,
    ) -> None:
        self.pid = int(pid)
        self._handle = _PidHandle(self.pid)
        self.guard = guard
        self.started = time.monotonic()
        self.timeout = float(timeout)
        self.cancelled = cancelled
        self.out = stdout_path.open("wb")
        self.err_path = stderr_path
        self._stdin_fd: int | None = int(stdin_w)
        self._stdout_fd: int | None = int(stdout_r)
        self._status_fd: int | None = int(status_r)
        os.set_blocking(self._stdin_fd, False)
        os.set_blocking(self._stdout_fd, False)
        os.set_blocking(self._status_fd, False)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self._stdout_fd, selectors.EVENT_READ, "stdout")
        self.pending = b""
        self._status_buf = b""
        self._returncode: int | None = None
        self._stopped = False

    def _poll_returncode(self) -> int | None:
        if self._returncode is not None or self._status_fd is None:
            return self._returncode
        while True:
            try:
                chunk = os.read(self._status_fd, 256)
            except BlockingIOError:
                break
            except OSError:
                try:
                    os.close(self._status_fd)
                except OSError:
                    pass
                self._status_fd = None
                self._returncode = 1
                break
            if not chunk:
                # EOF without a complete status line (e.g. daemon crash/OOM): fail closed immediately
                # instead of busy-spinning or hanging until wall timeout (V15-PRE-Q02).
                try:
                    os.close(self._status_fd)
                except OSError:
                    pass
                self._status_fd = None
                raw = self._status_buf.strip()
                if raw:
                    try:
                        self._returncode = int(json.loads(raw.decode("utf-8"))["returncode"])
                    except Exception:
                        self._returncode = 1
                else:
                    self._returncode = 1
                break
            self._status_buf += chunk
            if b"\n" in self._status_buf:
                line, _ = self._status_buf.split(b"\n", 1)
                try:
                    self._returncode = int(json.loads(line.decode("utf-8"))["returncode"])
                except Exception:
                    self._returncode = 1
                try:
                    os.close(self._status_fd)
                except OSError:
                    pass
                self._status_fd = None
                break
        return self._returncode

    def _wait_returncode(self, wait_seconds: float = 2.0) -> int | None:
        rc = self._poll_returncode()
        if rc is not None or self._status_fd is None:
            return rc
        deadline = time.monotonic() + max(0.05, float(wait_seconds))
        sel = selectors.DefaultSelector()
        try:
            sel.register(self._status_fd, selectors.EVENT_READ)
            while self._returncode is None and self._status_fd is not None and time.monotonic() < deadline:
                rem = max(0.01, deadline - time.monotonic())
                if sel.select(min(0.05, rem)):
                    self._poll_returncode()
                    if self._returncode is not None or self._status_fd is None:
                        break
        finally:
            sel.close()
        return self._returncode

    def check(self) -> None:
        if self.guard:
            self.guard(self._handle)
        if self.cancelled():
            raise Refusal("cancelled", "Task stop requested")
        if time.monotonic() - self.started > self.timeout:
            raise Refusal("runtime_timeout", f"Exceeded {self.timeout:g} seconds")

    def ask(self, request: dict) -> dict:
        if self._stdin_fd is None or self._stdout_fd is None:
            raise Refusal("process_failed", "Zygote session is already closed")
        message = memoryview((json.dumps(request, allow_nan=False) + "\n").encode("utf-8"))
        self.selector.register(self._stdin_fd, selectors.EVENT_WRITE, "stdin")
        try:
            while message or b"\n" not in self.pending:
                self.check()
                for key, _ in self.selector.select(0.1):
                    if key.data == "stdin":
                        try:
                            written = os.write(self._stdin_fd, message[:65536])
                            message = message[written:]
                        except BrokenPipeError as error:
                            raise Refusal("process_failed", "Child stopped reading its input") from error
                        if not message:
                            self.selector.unregister(self._stdin_fd)
                    else:
                        try:
                            data = os.read(self._stdout_fd, 65536)
                        except BlockingIOError:
                            continue
                        if not data:
                            rc = self._wait_returncode(2.0)
                            raise Refusal(
                                "process_failed",
                                f"Child ended before returning a result: {_format_exit_status(rc)}",
                            )
                        self.out.write(data)
                        self.pending += data
                        if len(self.pending) > 64 * 1024 * 1024:
                            raise Refusal("process_output", "One method response exceeds 64 MiB")
        finally:
            if self._stdin_fd is not None and self._stdin_fd in self.selector.get_map():
                self.selector.unregister(self._stdin_fd)
        line, self.pending = self.pending.split(b"\n", 1)
        try:
            result = json.loads(line)
        except (ValueError, UnicodeError) as error:
            raise Refusal("process_output", "Child returned an invalid JSON response") from error
        if not isinstance(result, dict) or self.pending:
            raise Refusal("process_output", "One object response is required for each input")
        return result

    def finish(self) -> float:
        if self._stdin_fd is not None:
            try:
                os.close(self._stdin_fd)
            except OSError:
                pass
            self._stdin_fd = None
        while self._poll_returncode() is None:
            self.check()
            time.sleep(0.02)
        if self._returncode:
            raise Refusal("process_failed", f"Child ended: {_format_exit_status(self._returncode)}")
        return time.monotonic() - self.started

    def close(self) -> None:
        if not self._stopped:
            self._stopped = True
            if self._stdin_fd is not None:
                try:
                    os.close(self._stdin_fd)
                except OSError:
                    pass
                self._stdin_fd = None
            # Wait briefly via selectors for natural EOF exit (~1ms) before falling back to SIGTERM/SIGKILL.
            if self._wait_returncode(0.08) is None:
                _terminate_worker_pgroup(self.pid, grace_s=0.3)
        try:
            self.selector.close()
        except Exception:
            pass
        for attr in ("_stdout_fd", "_status_fd"):
            fd = getattr(self, attr)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
                setattr(self, attr, None)
        if not self.out.closed:
            self.out.close()


def _send_framed_with_fds(sock: socket.socket, payload: bytes, fds: list[int]) -> None:
    framed = struct.pack(">I", len(payload)) + payload
    first = framed[:4096]
    socket.send_fds(sock, [first], fds)
    if len(framed) > len(first):
        sock.sendall(framed[len(first) :])


def _recv_framed_with_fds(conn: socket.socket, max_fds: int = 8) -> tuple[bytes, list[int]]:
    chunk, fds, _flags, _addr = socket.recv_fds(conn, 65536, max_fds)
    if not chunk:
        return b"", list(fds)
    buf = bytearray(chunk)
    while len(buf) < 4:
        more = conn.recv(4 - len(buf))
        if not more:
            return b"", list(fds)
        buf.extend(more)
    total_len = struct.unpack(">I", bytes(buf[:4]))[0]
    if total_len > 4 * 1024 * 1024:
        raise ValueError("zygote spawn frame exceeds 4 MiB")
    need = 4 + total_len
    while len(buf) < need:
        more = conn.recv(min(65536, need - len(buf)))
        if not more:
            break
        buf.extend(more)
    return bytes(buf[4:need]), list(fds)


class _CustomMethodZygoteClient:
    """Lazy per-process client managing one single-threaded macOS custom-method fork-zygote daemon."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._owner_pid: int | None = None
        self._proc: subprocess.Popen | None = None
        self._sock_dir: Path | None = None
        self._sock_path: Path | None = None
        self._parent_alive_w: int | None = None
        self._daemon_pid: int | None = None
        self._atexit_registered = False

    def _reset_local_after_fork(self) -> None:
        # A forked descendant must never reuse its parent's daemon or sentinel pipe.
        self._proc = None
        self._sock_dir = None
        self._sock_path = None
        self._parent_alive_w = None
        self._daemon_pid = None
        self._owner_pid = os.getpid()

    def _shutdown_locked(self) -> None:
        if self._owner_pid != os.getpid():
            return
        if self._parent_alive_w is not None:
            try:
                os.close(self._parent_alive_w)
            except OSError:
                pass
            self._parent_alive_w = None
        if self._proc is not None:
            try:
                self._proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                try:
                    self._proc.terminate()
                    self._proc.wait(timeout=1.0)
                except Exception:
                    try:
                        self._proc.kill()
                    except Exception:
                        pass
            self._proc = None
        if self._sock_dir is not None:
            shutil.rmtree(self._sock_dir, ignore_errors=True)
            self._sock_dir = None
        self._sock_path = None
        self._daemon_pid = None

    def shutdown(self) -> None:
        with self._lock:
            self._shutdown_locked()

    def _ping_sock(self, sock_path: Path) -> int | None:
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
                cli.settimeout(2.0)
                cli.connect(str(sock_path))
                _send_framed_with_fds(cli, json.dumps({"action": "ping"}).encode("utf-8"), [])
                raw = cli.recv(4096)
                if not raw:
                    return None
                info = json.loads(raw.decode("utf-8").splitlines()[0])
                if info.get("ok"):
                    return int(info["pid"])
        except Exception:
            return None
        return None

    def _ensure_daemon_locked(self) -> tuple[Path, Path]:
        cur_pid = os.getpid()
        if self._owner_pid != cur_pid:
            self._reset_local_after_fork()

        ext_sock = os.environ.get("RAQS_CUSTOM_METHOD_ZYGOTE_SOCK", "").strip()
        if ext_sock:
            sp = Path(ext_sock).resolve()
            if self._ping_sock(sp) is not None:
                return sp, sp.parent
            raise OSError(f"External custom-method zygote socket unreachable: {sp}")

        if self._proc is not None and self._proc.poll() is None and self._sock_path is not None and self._sock_dir is not None:
            return self._sock_path, self._sock_dir

        self._shutdown_locked()
        sock_dir = Path(tempfile.mkdtemp(prefix="raqs-cmz-")).resolve()
        os.chmod(sock_dir, 0o700)
        sock_path = sock_dir / "z.sock"
        parent_r, parent_w = os.pipe()
        _set_cloexec(parent_w, True)
        _set_cloexec(parent_r, False)

        # Launch standalone isolated daemon (`-I -B _cmz_daemon.py`) so `sys.modules` contains ZERO
        # `raqs.*`/`pydantic` modules — matching cold `runner.py` 1:1 and halving `_build_verifier()` overhead.
        # Redirect daemon stderr to a private 0o600 log file inside `sock_dir` (never a closed PIPE) so
        # any runtime stderr write from the daemon can never trigger SIGPIPE (V15-PRE-03).
        daemon_script = str((Path(__file__).resolve().parent / "_cmz_daemon.py").resolve())
        daemon_err_path = sock_dir / "daemon.err"
        err_fd = os.open(str(daemon_err_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": str(sock_dir),
            "PYTHONDONTWRITEBYTECODE": "1",
            "VECLIB_MAXIMUM_THREADS": "1",
            "OPENBLAS_NUM_THREADS": "1",
            "OMP_NUM_THREADS": "1",
            "MKL_NUM_THREADS": "1",
            "NUMEXPR_NUM_THREADS": "1",
        }
        try:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    daemon_script,
                    "--sock",
                    str(sock_path),
                    "--parent-fd",
                    str(parent_r),
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=err_fd,
                pass_fds=(parent_r,),
                start_new_session=True,
                env=env,
            )
        except Exception:
            os.close(err_fd)
            os.close(parent_r)
            os.close(parent_w)
            shutil.rmtree(sock_dir, ignore_errors=True)
            raise
        os.close(err_fd)
        os.close(parent_r)

        self._owner_pid = cur_pid
        self._proc = proc
        self._sock_dir = sock_dir
        self._sock_path = sock_path
        self._parent_alive_w = parent_w
        if not self._atexit_registered:
            atexit.register(self.shutdown)
            self._atexit_registered = True

        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                err_txt = ""
                try:
                    if daemon_err_path.is_file():
                        err_txt = daemon_err_path.read_text(encoding="utf-8", errors="replace")[-1000:]
                except Exception:
                    pass
                self._shutdown_locked()
                raise RuntimeError(f"custom_method_zygote failed to start (exit {proc.returncode}): {err_txt}")
            if sock_path.exists():
                dpid = self._ping_sock(sock_path)
                if dpid is not None:
                    self._daemon_pid = dpid
                    return sock_path, sock_dir
            time.sleep(0.02)

        self._shutdown_locked()
        raise TimeoutError("custom_method_zygote did not become ready within 20s")

    def spawn_session(
        self,
        *,
        work: Path,
        script: Path,
        arguments: list[str],
        seconds: int,
        cancelled: Callable[[], bool],
        out_path: Path,
        err_path: Path,
        env: dict[str, str],
        fsize_bytes: int,
        writable: bool,
        denied_paths: tuple[Path, ...],
        guard: Callable[[object], None] | None,
    ) -> ZygoteBackedSession:
        from raqs.sandbox import profile

        with self._lock:
            sock_path, sock_dir = self._ensure_daemon_locked()

        sb_profile = profile(work, writable=writable, denied_paths=(*denied_paths, sock_dir))
        child_env = {**env, "RAQS_CHILD_SANDBOX_PROFILE": sb_profile}
        run_id = f"cmz-{uuid.uuid4().hex[:12]}"

        stdin_r, stdin_w = os.pipe()
        stdout_r, stdout_w = os.pipe()
        status_r, status_w = os.pipe()
        err_fd = os.open(str(err_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        for fd in (stdin_r, stdin_w, stdout_r, stdout_w, status_r, status_w, err_fd):
            _set_cloexec(fd, True)

        req = {
            "action": "spawn",
            "run_id": run_id,
            "work": str(work.resolve()),
            "script": str(script.resolve()),
            "arguments": list(arguments),
            "seconds": int(seconds),
            "fsize_bytes": int(fsize_bytes),
            "env": child_env,
        }
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
                cli.settimeout(10.0)
                cli.connect(str(sock_path))
                _send_framed_with_fds(
                    cli,
                    json.dumps(req).encode("utf-8"),
                    [stdin_r, stdout_w, err_fd, status_w],
                )
                reply_raw = b""
                while b"\n" not in reply_raw:
                    chunk = cli.recv(4096)
                    if not chunk:
                        break
                    reply_raw += chunk
            if not reply_raw:
                raise OSError("Empty spawn reply from custom_method_zygote")
            reply = json.loads(reply_raw.decode("utf-8").splitlines()[0])
            if not reply.get("ok"):
                raise RuntimeError(str(reply.get("error") or "custom_method_zygote spawn refused"))
            child_pid = int(reply["pid"])
        except Exception:
            for fd in (stdin_r, stdin_w, stdout_r, stdout_w, status_r, status_w, err_fd):
                try:
                    os.close(fd)
                except OSError:
                    pass
            raise
        # Parent closes child-side FDs; keeps (stdin_w, stdout_r, status_r) inside ZygoteBackedSession.
        for fd in (stdin_r, stdout_w, err_fd, status_w):
            try:
                os.close(fd)
            except OSError:
                pass
        return ZygoteBackedSession(
            child_pid,
            stdin_w,
            stdout_r,
            status_r,
            seconds + 5,
            cancelled,
            out_path,
            err_path,
            guard=guard,
        )


_CLIENT = _CustomMethodZygoteClient()


def spawn_custom_method_session(
    work: Path,
    script: Path,
    arguments: list[str],
    seconds: int,
    cancelled: Callable[[], bool],
    out_path: Path,
    err_path: Path,
    *,
    env: dict[str, str],
    fsize_bytes: int,
    writable: bool = False,
    denied_paths: tuple[Path, ...] = (),
    guard: Callable[[object], None] | None = None,
) -> ZygoteBackedSession | None:
    """Attempt to spawn a sandboxed runner session via the safe single-threaded macOS fork-zygote.

    Returns `None` when disabled or unavailable so callers deterministically fall back to cold spawn.
    """
    if not custom_method_zygote_enabled():
        return None
    try:
        return _CLIENT.spawn_session(
            work=work,
            script=script,
            arguments=arguments,
            seconds=seconds,
            cancelled=cancelled,
            out_path=out_path,
            err_path=err_path,
            env=env,
            fsize_bytes=fsize_bytes,
            writable=writable,
            denied_paths=denied_paths,
            guard=guard,
        )
    except Exception:
        return None


def shutdown_custom_method_zygote() -> None:
    """Cleanly stop the process-local custom-method zygote daemon if running."""
    _CLIENT.shutdown()


if __name__ == "__main__":
    from raqs._cmz_daemon import main

    raise SystemExit(main())
