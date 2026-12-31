"""Standalone isolated single-threaded macOS fork-zygote daemon (`python -I -B _cmz_daemon.py`).

Intentionally imports ONLY stdlib + single-threaded `numpy` + `pandas` (with `sys.modules["pyarrow"] = None`
and ZERO `raqs.*` / `pydantic` imports) so forked workers have the exact minimal `sys.modules` footprint of
cold `runner.py` while keeping `_build_verifier()` / `_verify_clean()` fast and 100% bit-equivalent.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import random
import resource
import runpy
import selectors
import signal
import socket
import struct
import sys
import threading
import time
import traceback
from pathlib import Path

EXIT_FD_VIOLATION = 86


def _list_open_fds() -> set[int]:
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


def _set_cloexec(fd: int, cloexec: bool) -> None:
    flags = fcntl.fcntl(fd, fcntl.F_GETFD)
    if cloexec:
        fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
    else:
        fcntl.fcntl(fd, fcntl.F_SETFD, flags & ~fcntl.FD_CLOEXEC)


class _RunCleanupRegistry:
    """Per-run LIFO cleanup registry (never calls global `atexit._clear()`)."""

    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        self._items: list[tuple[str, object]] = []
        self._closed = False

    def register(self, name: str, fn) -> None:
        self._items.append((name, fn))

    def run_all(self) -> None:
        if self._closed:
            return
        self._closed = True
        while self._items:
            _name, fn = self._items.pop()
            try:
                fn()
            except BaseException:
                pass


def _ensure_prefork_clean() -> None:
    """Fail-closed pre-fork invariant guard (explicit `if ... raise`, NEVER `assert`)."""
    if sys.modules.get("pyarrow") is not None:
        raise RuntimeError("custom_method_zygote must block pyarrow before fork")
    active = threading.active_count()
    if active != 1:
        raise RuntimeError(f"custom_method_zygote must stay single-threaded before fork, got {active} threads")


def _terminate_pgroup(pid: int, grace_s: float = 0.2) -> None:
    if pid <= 1:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        for fn in (os.killpg, os.kill):
            try:
                fn(pid, sig)
            except (ProcessLookupError, PermissionError):
                pass
        if sig == signal.SIGTERM:
            deadline = time.monotonic() + grace_s
            while time.monotonic() < deadline:
                try:
                    os.killpg(pid, 0)
                except (ProcessLookupError, PermissionError):
                    return
                time.sleep(0.01)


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


def _preload_stacks() -> None:
    sys.dont_write_bytecode = True
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    for var in (
        "VECLIB_MAXIMUM_THREADS",
        "OPENBLAS_NUM_THREADS",
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
    ):
        os.environ[var] = "1"
    sys.modules["pyarrow"] = None

    import ast  # noqa: F401
    import codecs  # noqa: F401
    import contextlib  # noqa: F401
    import copyreg  # noqa: F401
    import ctypes  # noqa: F401
    import gc  # noqa: F401
    import importlib.machinery  # noqa: F401
    import importlib.util  # noqa: F401
    import io  # noqa: F401
    import linecache  # noqa: F401
    import math  # noqa: F401
    import re  # noqa: F401
    import secrets  # noqa: F401
    import types  # noqa: F401

    import numpy  # noqa: F401
    import pandas  # noqa: F401

    _ensure_prefork_clean()


def _exec_forked_runner(req: dict, *, stdin_r: int, stdout_w: int, err_fd: int) -> None:
    import numpy as np

    try:
        signal.set_wakeup_fd(-1)
    except Exception:
        pass
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    try:
        os.setsid()
    except OSError:
        pass

    safe_in = os.dup(stdin_r)
    safe_out = os.dup(stdout_w)
    safe_err = os.dup(err_fd)
    while safe_in <= 2:
        nxt = os.dup(safe_in)
        os.close(safe_in)
        safe_in = nxt
    while safe_out <= 2:
        nxt = os.dup(safe_out)
        os.close(safe_out)
        safe_out = nxt
    while safe_err <= 2:
        nxt = os.dup(safe_err)
        os.close(safe_err)
        safe_err = nxt

    os.dup2(safe_in, 0)
    os.dup2(safe_out, 1)
    os.dup2(safe_err, 2)
    _set_cloexec(0, False)
    _set_cloexec(1, False)
    _set_cloexec(2, False)

    for fd in sorted(_list_open_fds()):
        if fd > 2:
            try:
                os.close(fd)
            except OSError:
                pass

    remaining = sorted(fd for fd in _list_open_fds() if fd not in {0, 1, 2})
    if remaining:
        try:
            os.write(2, f"custom_method_zygote FD violation: unexpected open FDs {remaining}\n".encode("utf-8"))
        except OSError:
            pass
        os._exit(EXIT_FD_VIOLATION)

    sys.stdin = open(0, "r", encoding="utf-8", closefd=False)
    sys.stdout = open(1, "w", encoding="utf-8", buffering=1, closefd=False)
    sys.stderr = open(2, "w", encoding="utf-8", buffering=1, closefd=False)

    cleanup = _RunCleanupRegistry(str(req.get("run_id") or f"cmz-{os.getpid()}"))
    rc = 0
    try:
        env = dict(req.get("env") or {})
        os.environ.clear()
        os.environ.update(env)
        os.chdir(str(req["work"]))

        seconds = max(1, int(req["seconds"]))
        resource.setrlimit(resource.RLIMIT_CPU, (seconds, seconds + 1))
        fsize_bytes = int(req.get("fsize_bytes") or 0)
        if fsize_bytes > 0:
            try:
                resource.setrlimit(resource.RLIMIT_FSIZE, (fsize_bytes, fsize_bytes))
            except (ValueError, OSError):
                pass

        seed_int = int.from_bytes(os.urandom(8), "little")
        random.seed(seed_int)
        np.random.seed(seed_int & 0xFFFFFFFF)

        script = str(req["script"])
        arguments = [str(a) for a in (req.get("arguments") or ())]
        sys.argv = [script, *arguments]
        runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code is None:
            rc = 0
        elif isinstance(exc.code, int):
            rc = int(exc.code)
        else:
            sys.stderr.write(str(exc.code) + "\n")
            sys.stderr.flush()
            rc = 1
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        sys.stderr.flush()
        rc = 1
    finally:
        cleanup.run_all()
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        os._exit(rc)


def serve(sock_path: Path, parent_fd: int | None) -> int:
    _preload_stacks()

    sig_r, sig_w = os.pipe()
    os.set_blocking(sig_r, False)
    os.set_blocking(sig_w, False)
    _set_cloexec(sig_r, True)
    _set_cloexec(sig_w, True)
    signal.signal(signal.SIGCHLD, lambda _signum, _frame: None)
    signal.set_wakeup_fd(sig_w, warn_on_full_buffer=False)

    if sock_path.exists():
        try:
            sock_path.unlink()
        except OSError:
            pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    os.chmod(sock_path, 0o600)
    srv.listen(64)
    srv.setblocking(False)
    _set_cloexec(srv.fileno(), True)

    sel = selectors.DefaultSelector()
    sel.register(srv, selectors.EVENT_READ, "accept")
    sel.register(sig_r, selectors.EVENT_READ, "sigchld")
    if parent_fd is not None:
        os.set_blocking(parent_fd, False)
        _set_cloexec(parent_fd, True)
        sel.register(parent_fd, selectors.EVENT_READ, "parent")

    active_children: dict[int, int] = {}

    def _reap() -> None:
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except (ChildProcessError, OSError):
                break
            if pid <= 0:
                break
            if os.WIFEXITED(status):
                rc = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                rc = -os.WTERMSIG(status)
            else:
                rc = 1
            st_fd = active_children.pop(pid, None)
            if st_fd is not None:
                try:
                    os.write(st_fd, (json.dumps({"returncode": rc}) + "\n").encode("utf-8"))
                except OSError:
                    pass
                try:
                    os.close(st_fd)
                except OSError:
                    pass

    stop = False

    def _handle_stop(_signum, _frame) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    try:
        while not stop:
            try:
                events = sel.select(timeout=0.5)
            except InterruptedError:
                _reap()
                continue
            for key, _ in events:
                if key.data == "parent":
                    try:
                        data = os.read(parent_fd, 64)  # type: ignore[arg-type]
                    except BlockingIOError:
                        continue
                    except OSError:
                        data = b""
                    if not data:
                        stop = True
                        break
                elif key.data == "sigchld":
                    try:
                        while os.read(sig_r, 1024):
                            pass
                    except BlockingIOError:
                        pass
                    _reap()
                elif key.data == "accept":
                    while True:
                        try:
                            conn, _ = srv.accept()
                        except BlockingIOError:
                            break
                        conn.settimeout(5.0)
                        fds: list[int] = []
                        try:
                            payload, fds = _recv_framed_with_fds(conn, max_fds=8)
                            if not payload:
                                continue
                            req = json.loads(payload.decode("utf-8"))
                            action = req.get("action")
                            if action == "ping":
                                conn.sendall((json.dumps({"ok": True, "pid": os.getpid()}) + "\n").encode("utf-8"))
                                continue
                            if action != "spawn" or len(fds) != 4:
                                conn.sendall(
                                    (json.dumps({"ok": False, "error": f"invalid spawn request (fds={len(fds)})"}) + "\n").encode("utf-8")
                                )
                                continue
                            _ensure_prefork_clean()
                            stdin_r, stdout_w, err_fd, status_w = fds
                            _set_cloexec(status_w, True)
                            pid = os.fork()
                            if pid == 0:
                                _exec_forked_runner(req, stdin_r=stdin_r, stdout_w=stdout_w, err_fd=err_fd)
                            active_children[pid] = status_w
                            for wfd in (stdin_r, stdout_w, err_fd):
                                try:
                                    os.close(wfd)
                                except OSError:
                                    pass
                            fds = []
                            conn.sendall((json.dumps({"ok": True, "pid": pid}) + "\n").encode("utf-8"))
                        except Exception as exc:
                            try:
                                conn.sendall((json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}) + "\n").encode("utf-8"))
                            except OSError:
                                pass
                        finally:
                            for rem_fd in fds:
                                try:
                                    os.close(rem_fd)
                                except OSError:
                                    pass
                            try:
                                conn.close()
                            except OSError:
                                pass
            _reap()
    finally:
        for pid, st_fd in list(active_children.items()):
            _terminate_pgroup(pid, grace_s=0.2)
            try:
                os.close(st_fd)
            except OSError:
                pass
        _reap()
        sel.close()
        srv.close()
        for fd in (sig_r, sig_w):
            try:
                os.close(fd)
            except OSError:
                pass
        if parent_fd is not None:
            try:
                os.close(parent_fd)
            except OSError:
                pass
        try:
            sock_path.unlink(missing_ok=True)
        except OSError:
            pass
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Isolated single-threaded macOS fork-zygote daemon")
    parser.add_argument("--sock", required=True)
    parser.add_argument("--parent-fd", type=int, default=None)
    args = parser.parse_args(argv)
    return serve(Path(args.sock), args.parent_fd)


if __name__ == "__main__":
    raise SystemExit(main())
