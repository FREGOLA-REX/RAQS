"""Opt-in warm fork-zygote for local Studio engine test runs (RAQS-TEST-SPEED-P3).

Pre-imports heavy numerical/HTTP stacks once in a single-threaded process (zero threads, zero open
DB connections, zero event loops prior to fork) and forks a 100% isolated real OS engine process
per test request with its own PID, SQLite database, private Unix socket, log file, and parent-exit
watchdog. Never enabled unless ``RAQS_ENGINE_ZYGOTE_SOCK`` is explicitly set by a test harness.
"""

from __future__ import annotations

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

sys.dont_write_bytecode = True
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
for _blas_var in (
    "VECLIB_MAXIMUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_blas_var, "1")

# Pre-import strictly single-threaded stacks before fork (ZERO pandas/pyarrow import pre-fork so ZERO C++ worker
# threads exist before os.fork() AND post-fork pandas 3.0 + PyArrow StringDtype parity is 100% exact: W3-RQ9-P1-04).
import fastapi  # noqa: E402, F401
import httpx  # noqa: E402, F401
import numpy  # noqa: E402, F401
import pydantic  # noqa: E402, F401
import scipy  # noqa: E402, F401
import uvicorn  # noqa: E402

import raqs.assets  # noqa: E402, F401
import raqs.contracts  # noqa: E402, F401
import raqs.process  # noqa: E402, F401
import raqs.provenance  # noqa: E402, F401
import raqs.sandbox  # noqa: E402, F401
import raqs.store  # noqa: E402, F401
import raqs.tools  # noqa: E402, F401
from raqs.qlib_zygote import ensure_prefork_clean_runtime  # noqa: E402

ensure_prefork_clean_runtime("engine_zygote")

from raqs.contracts import Settings  # noqa: E402


def _run_forked_engine(req: dict) -> int:
    """Execute one isolated real engine inside the forked child process."""
    log_path = Path(req["log"])
    log_path.parent.mkdir(parents=True, exist_ok=True)
    devnull_fd = os.open(os.devnull, os.O_RDONLY)
    log_fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    os.dup2(devnull_fd, 0)
    os.dup2(log_fd, 1)
    os.dup2(log_fd, 2)
    if devnull_fd > 2:
        os.close(devnull_fd)
    if log_fd > 2:
        os.close(log_fd)
    sys.stdout = open(1, "w", buffering=1, closefd=False)
    sys.stderr = open(2, "w", buffering=1, closefd=False)
    try:
        # Ensure complete RNG isolation across forked children.
        random.seed()
        numpy.random.seed(None)
        req_env = req.get("env")
        if isinstance(req_env, dict):
            os.environ.clear()
            for k, v in req_env.items():
                if isinstance(k, str) and isinstance(v, str):
                    os.environ[k] = v
        os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
        sys.dont_write_bytecode = True
        # Re-initialize raqs.process compute slots & locks post-fork so per-child RAQS_COMPUTE_WORKERS
        # applies cleanly and zero pre-fork synchronization state is shared (W3-RQ8-P2-02).
        import raqs.process as _raqs_proc
        _raqs_proc._SLOTS = threading.BoundedSemaphore(_raqs_proc.compute_workers())
        _raqs_proc._ACTIVITY_LOCK = threading.Lock()
        _raqs_proc._ACTIVE = 0
        if req.get("cwd"):
            os.chdir(req["cwd"])
        logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s", force=True)
        # Import pandas/pyarrow & create_service post-fork so all pandas.* modules observe real PyArrow parity (W3-RQ9-P1-04).
        from raqs.service import create_service

        profile = req.get("profile")
        settings = Settings.model_validate_json(Path(profile).read_text()) if profile else Settings()
        root = Path(req["root"]).resolve()
        sock_path = Path(req["socket"]).resolve()
        sock_path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(sock_path.parent, 0o700)
        if sock_path.exists():
            sock_path.unlink()
        parent_pid = int(req.get("parent_pid") or 0)
        if parent_pid > 1:
            def _watch_caller():
                while True:
                    time.sleep(2)
                    try:
                        os.kill(parent_pid, 0)
                    except ProcessLookupError:
                        os.kill(os.getpid(), signal.SIGTERM)
                        return
                    except PermissionError:
                        continue

            threading.Thread(target=_watch_caller, daemon=True, name="caller-watch").start()
        uvicorn.run(create_service(root, settings), uds=str(sock_path), log_level="warning", workers=1)
        return 0
    except BaseException:
        traceback.print_exc(file=sys.stderr)
        sys.stderr.flush()
        return 1


def _signal_name(sig: int) -> str:
    try:
        return signal.Signals(sig).name
    except ValueError:
        return f"SIG{sig}"


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        sys.stderr.write("usage: python -B -m raqs.engine_zygote <socket_path>\n")
        return 2
    sock_path = Path(args[0]).resolve()
    sock_path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(sock_path.parent, 0o700)
    if sock_path.exists():
        sock_path.unlink()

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

    active: dict[int, socket.socket] = {}

    def _reap_children():
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return
            if pid <= 0:
                return
            client = active.pop(pid, None)
            if client is None:
                continue
            code = os.waitstatus_to_exitcode(status)
            if os.WIFSIGNALED(status):
                payload = {"exit": True, "code": None, "signal": _signal_name(os.WTERMSIG(status))}
            else:
                payload = {"exit": True, "code": code, "signal": None}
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
                            while b"\n" not in buf and len(buf) < 524288:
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
                        except Exception as exc:
                            try:
                                conn.sendall((json.dumps({"error": str(exc)}) + "\n").encode("utf-8"))
                            except OSError:
                                pass
                            conn.close()
                            continue

                        try:
                            ensure_prefork_clean_runtime("engine_zygote")
                        except RuntimeError as prefork_err:
                            try:
                                conn.sendall((json.dumps({"error": str(prefork_err)}) + "\n").encode("utf-8"))
                            except OSError:
                                pass
                            conn.close()
                            continue

                        sys.stdout.flush()
                        sys.stderr.flush()
                        pid = os.fork()
                        if pid == 0:
                            # Child: detach all parent descriptors (including any stray FDs > 2) and signals, then run the real engine.
                            signal.set_wakeup_fd(-1)
                            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
                            signal.signal(signal.SIGTERM, signal.SIG_DFL)
                            signal.signal(signal.SIGINT, signal.SIG_DFL)
                            try:
                                sel.close()
                            except Exception:
                                pass
                            for sock_obj in (server, conn, *active.values()):
                                try:
                                    sock_obj.close()
                                except Exception:
                                    pass
                            for fd in (pipe_r, pipe_w):
                                try:
                                    os.close(fd)
                                except Exception:
                                    pass
                            _closed_fast = False
                            for _fd_dir in ("/dev/fd", "/proc/self/fd"):
                                try:
                                    for _name in os.listdir(_fd_dir):
                                        if _name.isdigit() and int(_name) > 2:
                                            try:
                                                os.close(int(_name))
                                            except OSError:
                                                pass
                                    _closed_fast = True
                                    break
                                except OSError:
                                    continue
                            if not _closed_fast:
                                try:
                                    _max_fd = min(max(os.sysconf("SC_OPEN_MAX"), 1024), 65536)
                                except Exception:
                                    _max_fd = 4096
                                os.closerange(3, _max_fd)
                            os._exit(_run_forked_engine(req))
                        else:
                            conn.settimeout(5.0)
                            try:
                                conn.sendall((json.dumps({"pid": pid}) + "\n").encode("utf-8"))
                                active[pid] = conn
                            except OSError:
                                try:
                                    conn.close()
                                except OSError:
                                    pass
                                try:
                                    os.kill(pid, signal.SIGTERM)
                                except OSError:
                                    pass
            _reap_children()
    finally:
        for pid, conn in list(active.items()):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                conn.close()
            except OSError:
                pass
        deadline = time.monotonic() + 2.0
        while active and time.monotonic() < deadline:
            _reap_children()
            if active:
                time.sleep(0.05)
        for pid in list(active):
            try:
                os.kill(pid, signal.SIGKILL)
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
            except Exception:
                pass
        try:
            if sock_path.exists():
                sock_path.unlink()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
