"""Cancellable child processes for isolated numerical engines."""

from __future__ import annotations

import json
import os
import selectors
import signal
import subprocess
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Callable, Iterable

from raqs.contracts import Refusal


def compute_workers() -> int:
    """Numerical children this engine runs at once: RAQS_COMPUTE_WORKERS, or half the machine's cores."""
    configured = os.environ.get("RAQS_COMPUTE_WORKERS", "").strip()
    if configured.isdigit() and int(configured) > 0:
        return int(configured)
    return max(1, (os.cpu_count() or 2) // 2)


# Experiments a study starts together, and custom methods, queue for a slot instead of each taking a core: four
# studies' parallel backtests once drove a 10-core machine to a load of 218, and nothing else on it answered.
_SLOTS = threading.BoundedSemaphore(compute_workers())
_ACTIVITY_LOCK = threading.Lock()
_ACTIVE = 0


def computing() -> bool:
    """Live numerical work holding or waiting for this process's slots, not historical run status."""
    with _ACTIVITY_LOCK:
        return _ACTIVE > 0


@contextmanager
def compute_slot(cancelled: Callable[[], bool]):
    """Hold one of the engine's compute slots for a numerical child. Waiting for it does not count against the
    child's own time limit; a stop ends the wait."""
    global _ACTIVE
    with _ACTIVITY_LOCK:
        _ACTIVE += 1
    acquired = False
    try:
        while not _SLOTS.acquire(timeout=0.2):
            if cancelled():
                raise Refusal("cancelled", "Task stop requested")
        acquired = True
        yield
    finally:
        if acquired:
            _SLOTS.release()
        with _ACTIVITY_LOCK:
            _ACTIVE -= 1


def _signal(child, number) -> None:
    # A child that ended since it was polled is already stopping: its group is gone, or (macOS) its leader is a zombie
    # not yet reaped, which answers EPERM.
    try:
        os.killpg(child.pid, number)
    except (ProcessLookupError, PermissionError):
        pass


def ended(child, signal_status: bool = False) -> str:
    """How a child that stopped answering ended: its exit code, or the signal that ended it. With `signal_status`
    the child is a monitor (Linux bwrap) that reports its own child's ending signal N as exit status 128 + N."""
    try:
        code = child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        return "it closed its output but is still running"
    if signal_status and code is not None and 128 < code < 128 + signal.NSIG:
        code = 128 - code
    if code is None or code >= 0:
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


def _pgrp_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return False


def _stop(child) -> None:
    if getattr(child, "_raqs_pgrp_stopped", False):
        return
    # Always signal the process group — even if the session leader already exited — so detached grandchildren
    # in the start_new_session=True group cannot outlive the run (W3-RQ9-P2-03).
    if child.poll() is None:
        _signal(child, signal.SIGTERM)
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            _signal(child, signal.SIGKILL)
            child.wait()
    if _pgrp_alive(child.pid):
        _signal(child, signal.SIGTERM)
        deadline = time.monotonic() + 0.5
        while _pgrp_alive(child.pid) and time.monotonic() < deadline:
            time.sleep(0.02)
        if _pgrp_alive(child.pid):
            _signal(child, signal.SIGKILL)
    child._raqs_pgrp_stopped = True


def process(
    args: list[str],
    payload: str,
    timeout: float,
    cancelled: Callable[[], bool],
    cwd: Path,
    stdout: Path,
    stderr: Path,
    env: dict | None = None,
    signal_status: bool = False,
    guard: Callable[[subprocess.Popen], None] | None = None,
) -> float:
    started = time.monotonic()
    payload_bytes = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
    with stdout.open("wb") as out, stderr.open("wb") as err:
        child = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=out,
            stderr=err,
            cwd=cwd,
            start_new_session=True,
            env=env,
            bufsize=0,
        )
        selector = selectors.DefaultSelector()
        stdin_open = True
        offset = 0
        try:
            if not payload_bytes:
                try:
                    child.stdin.close()
                except OSError:
                    pass
                stdin_open = False
            else:
                os.set_blocking(child.stdin.fileno(), False)
                selector.register(child.stdin, selectors.EVENT_WRITE)

            while child.poll() is None or stdin_open:
                if guard:
                    guard(child)
                if cancelled():
                    raise Refusal("cancelled", "Task stop requested")
                remaining = timeout - (time.monotonic() - started)
                if remaining <= 0:
                    raise Refusal("runtime_timeout", f"Exceeded {timeout:g} seconds")
                if stdin_open:
                    if child.poll() is not None:
                        try:
                            selector.unregister(child.stdin)
                        except (KeyError, ValueError):
                            pass
                        try:
                            child.stdin.close()
                        except OSError:
                            pass
                        stdin_open = False
                        continue
                    events = selector.select(timeout=min(0.05, remaining))
                    if events:
                        try:
                            written = os.write(child.stdin.fileno(), payload_bytes[offset : offset + 65536])
                            if written > 0:
                                offset += written
                        except BlockingIOError:
                            pass
                        except (BrokenPipeError, OSError):
                            offset = len(payload_bytes)
                        if offset >= len(payload_bytes):
                            try:
                                selector.unregister(child.stdin)
                            except (KeyError, ValueError):
                                pass
                            try:
                                child.stdin.close()
                            except OSError:
                                pass
                            stdin_open = False
                else:
                    time.sleep(min(0.05, remaining))
            if child.returncode:
                raise Refusal("process_failed", f"Child ended: {ended(child, signal_status)}")
        finally:
            try:
                selector.close()
            except Exception:
                pass
            if stdin_open and child.stdin is not None:
                try:
                    child.stdin.close()
                except OSError:
                    pass
            _stop(child)
    return time.monotonic() - started


class Session:
    """A child that answers bounded JSON lines one at a time, kept open across requests: a reply is checked before the
    next input becomes visible to the child. Nonblocking pipes keep cancellation and the deadline effective while either
    side waits."""

    def __init__(self, args: list[str], timeout: float, cancelled: Callable[[], bool], cwd: Path, stdout: Path, stderr: Path, env: dict | None = None,
                 signal_status: bool = False, guard: Callable[[subprocess.Popen], None] | None = None):
        self.guard = guard
        self.started, self.timeout, self.cancelled, self.signal_status = time.monotonic(), timeout, cancelled, signal_status
        self.out, self.err = stdout.open("wb"), stderr.open("wb")
        self.child = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.err, cwd=cwd, start_new_session=True, env=env, bufsize=0)
        os.set_blocking(self.child.stdin.fileno(), False)
        os.set_blocking(self.child.stdout.fileno(), False)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.child.stdout, selectors.EVENT_READ)
        self.pending = b""

    def check(self) -> None:
        if self.guard:
            self.guard(self.child)
        if self.cancelled():
            raise Refusal("cancelled", "Task stop requested")
        if time.monotonic() - self.started > self.timeout:
            raise Refusal("runtime_timeout", f"Exceeded {self.timeout:g} seconds")

    def ask(self, request: dict) -> dict:
        child = self.child
        message = memoryview((json.dumps(request, allow_nan=False) + "\n").encode())
        self.selector.register(child.stdin, selectors.EVENT_WRITE)
        try:
            while message or b"\n" not in self.pending:
                self.check()
                for event, _ in self.selector.select(0.1):
                    if event.fileobj is child.stdin:
                        try:
                            message = message[os.write(child.stdin.fileno(), message[:65536]):]
                        except BrokenPipeError as error:
                            raise Refusal("process_failed", "Child stopped reading its input") from error
                        if not message:
                            self.selector.unregister(child.stdin)
                    else:
                        data = os.read(child.stdout.fileno(), 65536)
                        if not data:
                            raise Refusal("process_failed", f"Child ended before returning a result: {ended(child, self.signal_status)}")
                        self.out.write(data)
                        self.pending += data
                        if len(self.pending) > 64 * 1024 * 1024:
                            raise Refusal("process_output", "One method response exceeds 64 MiB")
        finally:
            if child.stdin in self.selector.get_map():
                self.selector.unregister(child.stdin)
        line, self.pending = self.pending.split(b"\n", 1)
        try:
            result = json.loads(line)
        except (ValueError, UnicodeError) as error:
            raise Refusal("process_output", "Child returned an invalid JSON response") from error
        if not isinstance(result, dict) or self.pending:
            raise Refusal("process_output", "One object response is required for each input")
        return result

    def finish(self) -> float:
        """End the child's input and wait for it to exit cleanly."""
        self.child.stdin.close()
        while self.child.poll() is None:
            self.check()
            time.sleep(0.05)
        if self.child.returncode:
            raise Refusal("process_failed", f"Child ended: {ended(self.child, self.signal_status)}")
        return time.monotonic() - self.started

    def close(self) -> None:
        _stop(self.child)
        self.selector.close()
        for stream in (self.child.stdin, self.child.stdout, self.out, self.err):
            if not stream.closed:
                stream.close()


def exchange(args: list[str], requests: Iterable[dict], receive: Callable[[dict], None], timeout: float,
             cancelled: Callable[[], bool], cwd: Path, stdout: Path, stderr: Path, env: dict | None = None,
             signal_status: bool = False, guard: Callable[[subprocess.Popen], None] | None = None) -> float:
    """Exchange bounded JSON lines with a child, one request at a time, through a `Session`."""
    session = Session(args, timeout, cancelled, cwd, stdout, stderr, env, signal_status, guard)
    try:
        for request in requests:
            session.check()
            receive(session.ask(request))
        return session.finish()
    finally:
        session.close()
