"""Real A-share daily or minute data from free public sources, aggregated into one snapshot.

BaoStock supplies raw daily bars, each day's trading status and ST flag, point-in-time index membership, the
industry classification and back-adjustment factors. AKShare (Tencent history) fills prices BaoStock cannot supply
and cross-checks a sample of BaoStock's closes. Minute snapshots take their bars from BaoStock's 5- to 60-minute
history and check each session's last close against its daily close; status, membership and the other attributes stay
daily. The snapshot records which source supplied what and how well the sources agreed, so a reader can judge the
data before trusting a result built on it."""

from __future__ import annotations

import os
import random
import select
import socket
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from raqs.contracts import MarketClock, Refusal
from raqs.data import normalize_volume

# The indexes BaoStock lists members of, by its code: its query, and the index as researchers name it. sz50 is the
# Shanghai exchange's SSE 50, whatever its code suggests (finding 98).
INDEXES = {
    "hs300": ("query_hs300_stocks", "CSI 300"),
    "zz500": ("query_zz500_stocks", "CSI 500"),
    "sz50": ("query_sz50_stocks", "SSE 50"),
}
INDEX_CODES = ", ".join(f"{code} ({name})" for code, (_, name) in INDEXES.items())

# Downloads under way in this process, for pages to show while they run (platform design §229): each with what it is,
# its stage and how far that stage has got. A download reports on the thread that runs it.
_RUNNING: dict[str, dict] = {}
_LOCK = threading.Lock()
_CURRENT = threading.local()


@contextmanager
def operation(kind: str, subject: dict):
    """One download, listed while it runs and removed when it ends, however it ends."""
    entry = {"id": uuid.uuid4().hex[:12], "kind": kind, **subject, "stage": "starting", "done": 0, "total": 0, "started": time.time()}
    with _LOCK:
        _RUNNING[entry["id"]] = entry
    _CURRENT.entry = entry
    try:
        yield entry
    finally:
        _CURRENT.entry = None
        with _LOCK:
            _RUNNING.pop(entry["id"], None)


def _report(stage: str, done: int = 0, total: int = 0) -> None:
    entry = getattr(_CURRENT, "entry", None)
    if entry is not None:
        with _LOCK:
            entry.update(stage=stage, done=done, total=total)


def operations() -> list[dict]:
    """The downloads under way, oldest first."""
    with _LOCK:
        return sorted((dict(entry) for entry in _RUNNING.values()), key=lambda entry: entry["started"])


def index_name(code: str | None) -> str | None:
    """An index as researchers name it, from BaoStock's code."""
    return INDEXES[code][1] if code in INDEXES else None


def source_view(source: dict) -> dict:
    """A snapshot's source as agents read it: per-instrument adjustment factors are read on demand, and the index is
    named, for snapshots taken before the name was kept too."""
    name = index_name(source.get("index"))
    return {key: value for key, value in source.items() if key != "adjustment_factors"} | ({"index_name": name} if name else {})
DAILY_FIELDS = (
    "date,code,open,high,low,close,volume,amount,turn,pctChg,"
    "tradestatus,isST,peTTM,pbMRQ,psTTM,pcfNcfTTM"
)
# Mapping from raw BaoStock daily columns -> canonical panel.csv extended numeric columns.
DAILY_EXTRA_COLUMNS: tuple[tuple[str, str], ...] = (
    ("amount", "amount"),
    ("turn", "turn"),
    ("pctChg", "pct_chg"),
    ("peTTM", "pe_ttm"),
    ("pbMRQ", "pb_mrq"),
    ("psTTM", "ps_ttm"),
    ("pcfNcfTTM", "pcf_ncf_ttm"),
)
DAILY_EXTRA_CANONICAL: tuple[str, ...] = tuple(dst for _, dst in DAILY_EXTRA_COLUMNS)
# Codex #1/#2 structured metadata for extended panel columns (unit, currency, missing_policy, formula_version).
DAILY_COLUMN_PIT: dict[str, dict[str, Any]] = {
    "amount": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "unit": "CNY_yuan",
        "currency": "CNY",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "provider_raw_v1",
        "provider_field_names": ["amount", "turnover"],
        "back_adjust": "invariant",
    },
    "turn": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "unit": "percent",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "provider_raw_v1",
        "provider_field_names": ["turn"],
        "back_adjust": "invariant",
    },
    "pct_chg": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "unit": "percent",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "provider_raw_v1",
        "provider_field_names": ["pctChg"],
        "back_adjust": "invariant",
    },
    "pe_ttm": {
        "pit_grade": "pit_proxy",
        "pit_eligible": True,
        "valuation_origin": "provider_raw",
        "unit": "ratio",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "baostock.provider_raw.v1",
        "provider_field_names": ["peTTM"],
        "back_adjust": "invariant",
    },
    "pb_mrq": {
        "pit_grade": "pit_proxy",
        "pit_eligible": True,
        "valuation_origin": "provider_raw",
        "unit": "ratio",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "baostock.provider_raw.v1",
        "provider_field_names": ["pbMRQ"],
        "back_adjust": "invariant",
    },
    "ps_ttm": {
        "pit_grade": "pit_proxy",
        "pit_eligible": True,
        "valuation_origin": "provider_raw",
        "unit": "ratio",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "baostock.provider_raw.v1",
        "provider_field_names": ["psTTM"],
        "back_adjust": "invariant",
    },
    "pcf_ncf_ttm": {
        "pit_grade": "pit_proxy",
        "pit_eligible": True,
        "valuation_origin": "provider_raw",
        "unit": "ratio",
        "currency": "none",
        "missing_policy": "nan_allowed_no_ffill",
        "formula_version": "baostock.provider_raw.v1",
        "provider_field_names": ["pcfNcfTTM"],
        "back_adjust": "invariant",
    },
}
MINUTE_FREQUENCIES = ("5", "15", "30", "60")
# Closes that differ by more than this between sources count as disagreeing.
AGREEMENT_TOLERANCE = 0.005


def _parse_baostock_binary_flag(raw: Any) -> bool | None:
    """Strictly parse BaoStock binary flags (1/1.0/'1'/'1.0' -> True, 0/0.0/'0'/'0.0' -> False); missing/malformed -> None (fail-closed, DF-01)."""
    if raw is None or isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float, np.number)):
        val = float(raw)
        if not np.isfinite(val):
            return None
        if val == 1.0:
            return True
        if val == 0.0:
            return False
        return None
    try:
        if not isinstance(raw, str) and bool(pd.isna(raw)):
            return None
    except (TypeError, ValueError):
        pass
    text = str(raw).strip()
    if text in {"1", "1.0"}:
        return True
    if text in {"0", "0.0"}:
        return False
    return None


def instrument(code: str) -> str:
    """BaoStock's sh.600000 or sh600000 as the platform's SH600000."""
    compact = code.replace(".", "").lower()
    if len(compact) != 8 or compact[:2] not in {"sh", "sz"} or not compact[2:].isdigit():
        raise Refusal("market_symbol", f"{code}: use exchange-prefixed codes such as sh600000")
    return compact.upper()


def bao_code(name: str) -> str:
    return f"{name[:2].lower()}.{name[2:]}"


# A read from BaoStock's server that waits this long is a stalled connection, not a slow reply (§234).
READ_TIMEOUT_S = 60
CONNECT_TIMEOUT_S = 15
CANCEL_POLL_S = 0.25
AKSHARE_TIMEOUT_S = 20.0
# Default overall wall-clock cap for a single market data download (INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT).
DEFAULT_FETCH_TIMEOUT_S = 300.0


def _resolve_fetch_timeout(timeout_seconds: float | None) -> float | None:
    if timeout_seconds is not None:
        val = float(timeout_seconds)
        return val if val > 0 else None
    raw = os.environ.get("RAQS_MARKET_FETCH_TIMEOUT_S")
    if raw is not None and raw.strip():
        try:
            val = float(raw)
            return val if val > 0 else None
        except ValueError:
            pass
    return DEFAULT_FETCH_TIMEOUT_S


def _progress_note(stage_fallback: str = "download") -> str:
    entry = getattr(_CURRENT, "entry", None)
    if not isinstance(entry, dict):
        return f"stage={stage_fallback}"
    stage = entry.get("stage") or stage_fallback
    done = entry.get("done", 0)
    total = entry.get("total", 0)
    return f"stage={stage}, progress={done}/{total}" if total else f"stage={stage}"


def _raise_if_aborted(
    cancelled: Callable[[], bool] | None,
    deadline: float | None,
    *,
    stage: str = "download",
    total_timeout: float | None = None,
) -> None:
    if cancelled is not None and cancelled():
        raise Refusal(
            "cancelled",
            f"Market data download was cancelled ({_progress_note(stage)}). The connection was closed cleanly; retry safely when ready.",
        )
    if deadline is not None and time.monotonic() >= deadline:
        budget_txt = f"{total_timeout:g}s" if total_timeout is not None else "the bounded limit"
        raise Refusal(
            "market_data_timeout",
            f"Market data download exceeded its bounded timeout ({budget_txt}) at {_progress_note(stage)}. "
            "Narrow the date range, pass explicit memberships (or specific symbols), or retry later.",
        )


def _sleep_cancellable(seconds: float, cancelled: Callable[[], bool] | None, deadline: float | None, *, stage: str = "pace", total_timeout: float | None = None) -> None:
    end = time.monotonic() + max(0.0, float(seconds))
    while True:
        _raise_if_aborted(cancelled, deadline, stage=stage, total_timeout=total_timeout)
        remaining = end - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(CANCEL_POLL_S, remaining))


_ORIG_CREATE_CONNECTION = socket.create_connection


def _connect_cancellable(
    host: str,
    port: int,
    *,
    connect_timeout: float,
    cancelled: Callable[[], bool] | None = None,
    deadline: float | None = None,
) -> socket.socket:
    """Non-blocking TCP connect polled in short slices so Abort wakes within <= 0.5s even on a SYN blackhole."""
    now = time.monotonic()
    effective_timeout = float(connect_timeout)
    if deadline is not None:
        effective_timeout = min(effective_timeout, max(0.0, deadline - now))
    if effective_timeout <= 0:
        raise TimeoutError("connecting timed out")
    import errno

    connect_end = now + effective_timeout
    infos = _run_bounded_io(
        lambda: socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM),
        timeout_s=effective_timeout,
        cancelled=cancelled,
        deadline=connect_end if deadline is None else min(connect_end, deadline),
        label="dns_lookup",
    )
    last_err: OSError | None = None
    for family, socktype, proto, _, sockaddr in infos:
        if cancelled is not None and cancelled():
            raise Refusal("cancelled", "Market data connection cancelled before handshake")
        sock = socket.socket(family, socktype, proto)
        try:
            sock.setblocking(False)
            err = sock.connect_ex(sockaddr)
            if err == 0:
                sock.setblocking(True)
                return sock
            if err not in (errno.EINPROGRESS, errno.EWOULDBLOCK, errno.EALREADY):
                sock.close()
                last_err = OSError(err, os.strerror(err))
                continue
            while True:
                if cancelled is not None and cancelled():
                    sock.close()
                    raise Refusal("cancelled", "Market data connection cancelled during connect")
                rem = connect_end - time.monotonic()
                if deadline is not None:
                    rem = min(rem, deadline - time.monotonic())
                if rem <= 0:
                    sock.close()
                    raise TimeoutError(f"connecting timed out after {effective_timeout:g} s")
                _, writable, _ = select.select([], [sock], [], min(CANCEL_POLL_S, rem))
                if writable:
                    so_err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                    if so_err == 0:
                        sock.setblocking(True)
                        return sock
                    sock.close()
                    last_err = OSError(so_err, os.strerror(so_err))
                    break
        except (Refusal, TimeoutError):
            raise
        except OSError as error:
            try:
                sock.close()
            except OSError:
                pass
            last_err = error
    if last_err is not None:
        raise last_err
    raise OSError(f"Unable to connect to {host}:{port}")


def _run_bounded_io(
    fn: Callable[[], Any],
    *,
    timeout_s: float,
    cancelled: Callable[[], bool] | None = None,
    deadline: float | None = None,
    label: str = "external market source",
    total_timeout: float | None = None,
) -> Any:
    """Execute a blocking third-party HTTP/network call in a daemon thread with bounded timeout & fast cancel wake."""
    _raise_if_aborted(cancelled, deadline, stage=label, total_timeout=total_timeout)
    now = time.monotonic()
    effective = float(timeout_s)
    if deadline is not None:
        effective = min(effective, max(0.0, deadline - now))
    if effective <= 0:
        _raise_if_aborted(cancelled, deadline, stage=label, total_timeout=total_timeout)
        raise Refusal("market_data_timeout", f"{label} timed out")
    done = threading.Event()
    box: dict[str, Any] = {}

    def _worker() -> None:
        try:
            box["value"] = fn()
        except BaseException as exc:  # noqa: BLE001
            box["error"] = exc
        finally:
            done.set()

    threading.Thread(target=_worker, daemon=True, name="raqs-market-io").start()
    end = now + effective
    while not done.is_set():
        _raise_if_aborted(cancelled, deadline, stage=label, total_timeout=total_timeout)
        rem = end - time.monotonic()
        if rem <= 0:
            raise Refusal("market_data_timeout", f"{label} timed out after {effective:g}s")
        done.wait(timeout=min(CANCEL_POLL_S, rem))
    if "error" in box:
        raise box["error"]
    return box.get("value")


_BAOSTOCK_GLOBAL_LOCK = threading.RLock()


def _acquire_baostock_lock(
    cancelled: Callable[[], bool] | None,
    deadline: float | None,
    total_timeout: float | None,
    stage: str = "baostock",
) -> None:
    """Acquire the process-global BaoStock SocketUtil/default_socket lock without blocking cancellation."""
    while not _BAOSTOCK_GLOBAL_LOCK.acquire(timeout=CANCEL_POLL_S):
        _raise_if_aborted(cancelled, deadline, stage=stage, total_timeout=total_timeout)


class BaoStockLink:
    """BaoStock's connection with every read bounded and cancellable (§234 / INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT).

    BaoStock reads until its end marker and checks neither for a closed connection, which then spins, nor for a stalled
    one, which blocks. Here each read polls in short slices (`CANCEL_POLL_S`) up to `READ_TIMEOUT_S` (and any outer
    fetch `deadline`), waking immediately on `cancelled()` and closing the socket so Abort completes in <= 1s.
    """

    def __init__(
        self,
        connection: Any,
        *,
        cancelled: Callable[[], bool] | None = None,
        deadline: float | None = None,
        read_timeout: float | None = None,
        total_timeout: float | None = None,
    ) -> None:
        self._read_timeout = read_timeout
        self._cancelled = cancelled
        self._deadline = deadline
        self._total_timeout = total_timeout
        self._connection = connection
        self.failure: str | None = None
        self.was_cancelled: bool = False
        self.timed_out: bool = False
        try:
            limit = float(READ_TIMEOUT_S if read_timeout is None else read_timeout)
            connection.settimeout(limit)
        except Exception:
            pass

    def _abort_check(self) -> None:
        if self._cancelled is not None and self._cancelled():
            self.was_cancelled = True
            self.failure = "cancelled"
            self.close()
            raise Refusal("cancelled", "Market data download was cancelled")
        if self._deadline is not None and time.monotonic() >= self._deadline:
            self.timed_out = True
            self.failure = f"exceeded bounded timeout ({self._total_timeout:g}s)" if self._total_timeout else "exceeded bounded timeout"
            self.close()
            raise TimeoutError(self.failure)

    def send(self, data: bytes) -> int:
        self._abort_check()
        try:
            limit = float(READ_TIMEOUT_S if self._read_timeout is None else self._read_timeout)
            if self._deadline is not None:
                limit = min(limit, max(0.05, self._deadline - time.monotonic()))
            self._connection.settimeout(limit)
            return self._connection.send(data)
        except OSError as error:
            self.failure = f"sending failed: {error}"
            raise

    def recv(self, size: int) -> bytes:
        read_limit = float(READ_TIMEOUT_S if self._read_timeout is None else self._read_timeout)
        read_deadline = time.monotonic() + read_limit
        while True:
            self._abort_check()
            now = time.monotonic()
            rem_read = read_deadline - now
            if rem_read <= 0:
                self.failure = f"no reply within {read_limit:g} s"
                raise TimeoutError(self.failure)
            rem = rem_read
            if self._deadline is not None:
                rem_total = self._deadline - now
                if rem_total <= 0:
                    self.timed_out = True
                    self.failure = f"exceeded bounded timeout ({self._total_timeout:g}s)" if self._total_timeout else "exceeded bounded timeout"
                    self.close()
                    raise TimeoutError(self.failure)
                rem = min(rem, rem_total)
            slice_s = min(CANCEL_POLL_S, rem) if (self._cancelled is not None or self._deadline is not None) else rem
            try:
                self._connection.settimeout(max(0.01, slice_s))
                data = self._connection.recv(size)
            except TimeoutError:
                if self._cancelled is None and self._deadline is None:
                    self.failure = f"no reply within {read_limit:g} s"
                    raise
                continue
            except OSError as error:
                self.failure = f"reading failed: {error}"
                raise
            if not data:
                self.failure = "the server closed the connection"
                raise ConnectionError(self.failure)
            return data

    def close(self) -> None:
        try:
            self._connection.close()
        except OSError:
            pass


class BaoStock:
    """The BaoStock calls the connector makes; tests stand in their own."""

    # BaoStock's modules holding its connection and socket helper; a stand-in `bs` has none, and nothing is wrapped (§234).
    context: Any = None
    socketutil: Any = None
    cons: Any = None
    link: BaoStockLink | None = None
    _connect_failure: str | None = None
    _cancelled: Callable[[], bool] | None = None
    _deadline: float | None = None
    _total_timeout: float | None = None
    _was_cancelled: bool = False
    _was_timed_out: bool = False

    def __init__(
        self,
        *,
        cancelled: Callable[[], bool] | None = None,
        deadline: float | None = None,
        total_timeout: float | None = None,
    ) -> None:
        self._cancelled = cancelled
        self._deadline = deadline
        self._total_timeout = total_timeout
        self._was_cancelled = False
        self._was_timed_out = False

    def _close_link(self) -> None:
        if self.link is not None:
            self.link.close()
        if self.context is not None:
            self.context.default_socket = None

    def _check_abort(self, stage: str = "baostock") -> None:
        if self._was_cancelled or (self.link is not None and self.link.was_cancelled) or (self._cancelled is not None and self._cancelled()):
            self._was_cancelled = True
            self._close_link()
            raise Refusal(
                "cancelled",
                f"Market data download was cancelled ({_progress_note(stage)}). Connection closed cleanly; retry safely when ready.",
            )
        if self._was_timed_out or (self.link is not None and self.link.timed_out) or (self._deadline is not None and time.monotonic() >= self._deadline):
            self._was_timed_out = True
            self._close_link()
            budget_txt = f"{self._total_timeout:g}s" if self._total_timeout is not None else "the bounded limit"
            raise Refusal(
                "market_data_timeout",
                f"Market data download exceeded its bounded timeout ({budget_txt}) at {_progress_note(stage)}. "
                "Narrow the date range, pass explicit memberships (or specific symbols), or retry later.",
            )

    def __enter__(self):
        import baostock
        import baostock.common.contants
        import baostock.common.context
        import baostock.util.socketutil

        self.bs = baostock
        self.context = baostock.common.context
        self.cons = baostock.common.contants
        self.socketutil = baostock.util.socketutil
        self.version = getattr(baostock, "__version__", "unknown")
        self._check_abort("login")
        # BaoStock single-session login throttle & transient retry protection (pit-engine-guard)
        login = None
        for attempt in range(3):
            self._check_abort("login")
            login = self._login()
            self._check_abort("login")
            if login.error_code == "0":
                break
            msg_l = str(getattr(login, "error_msg", "") or "").lower()
            is_transient = any(tok in msg_l for tok in ("too many", "frequent", "busy", "timeout", "socket", "rate", "10002007"))
            if not is_transient or attempt >= 2 or self._was_cancelled or self._was_timed_out:
                break
            time.sleep(min(0.5 * (attempt + 1), 1.5))
        if login is None or login.error_code != "0":
            detail = self._failure()
            reason = f"{detail} ({getattr(login, 'error_msg', '')})" if detail else str(getattr(login, "error_msg", "unknown"))
            raise Refusal("market_source", f"BaoStock is unavailable: {reason}")
        return self

    def __exit__(self, *_):
        if self._was_cancelled or self._was_timed_out or (self._cancelled is not None and self._cancelled()) or self._failure():
            self._close_link()
            return
        try:
            self.bs.logout()
        except Exception:
            self._close_link()

    def _login(self) -> Any:
        """A login whose TCP connect, login handshake and later reads are all bounded and cancellable without changing
        the process-wide default socket timeout (§234 / INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT)."""
        self._connect_failure = None
        self._check_abort("login")
        if self.socketutil is not None and self.cons is not None and self.context is not None:
            socket_cls = self.socketutil.SocketUtil
            context_mod = self.context
            cons_mod = self.cons

            def bounded_connect(_self: Any, api_key: Any = "0") -> None:
                host = cons_mod.BAOSTOCK_VIP_SERVER_IP if isinstance(api_key, str) and api_key.startswith("bs-") else cons_mod.BAOSTOCK_SERVER_IP
                port = cons_mod.BAOSTOCK_SERVER_PORT
                connect_limit = min(float(CONNECT_TIMEOUT_S), float(READ_TIMEOUT_S))
                try:
                    if (self._cancelled is None and self._deadline is None) or socket.create_connection is not _ORIG_CREATE_CONNECTION:
                        raw = socket.create_connection((host, port), timeout=connect_limit)
                    else:
                        raw = _connect_cancellable(
                            host,
                            port,
                            connect_timeout=connect_limit,
                            cancelled=self._cancelled,
                            deadline=self._deadline,
                        )
                except Refusal:
                    self.link = None
                    self._was_cancelled = True
                    self._connect_failure = "cancelled"
                    context_mod.default_socket = None
                    return
                except TimeoutError:
                    self.link = None
                    if self._deadline is not None and time.monotonic() >= self._deadline:
                        self._was_timed_out = True
                    self._connect_failure = f"connecting timed out after {connect_limit:g} s"
                    context_mod.default_socket = None
                    return
                except OSError as error:
                    self.link = None
                    self._connect_failure = f"connecting failed: {error}"
                    context_mod.default_socket = None
                    return
                self.link = BaoStockLink(raw, cancelled=self._cancelled, deadline=self._deadline, total_timeout=self._total_timeout)
                context_mod.default_socket = self.link

            _acquire_baostock_lock(self._cancelled, self._deadline, self._total_timeout, stage="login")
            try:
                original_connect = socket_cls.connect
                socket_cls.connect = bounded_connect
                try:
                    login = self.bs.login()
                finally:
                    socket_cls.connect = original_connect
                self._check_abort("login")
                if login.error_code == "0" and not isinstance(getattr(self.context, "default_socket", None), BaoStockLink) and getattr(self.context, "default_socket", None) is not None:
                    self.link = BaoStockLink(self.context.default_socket, cancelled=self._cancelled, deadline=self._deadline, total_timeout=self._total_timeout)
                    self.context.default_socket = self.link
                return login
            finally:
                _BAOSTOCK_GLOBAL_LOCK.release()

        _acquire_baostock_lock(self._cancelled, self._deadline, self._total_timeout, stage="login")
        try:
            login = self.bs.login()
            self._check_abort("login")
            if login.error_code == "0" and self.context is not None:
                self.link = BaoStockLink(self.context.default_socket, cancelled=self._cancelled, deadline=self._deadline, total_timeout=self._total_timeout)
                self.context.default_socket = self.link
            return login
        finally:
            _BAOSTOCK_GLOBAL_LOCK.release()

    def _ask(self, query: Callable[[], Any]) -> tuple[Any, list[list[str]]]:
        """One query and all its rows, read row by row with cancellation/deadline checks between pages."""
        self._check_abort()
        _acquire_baostock_lock(self._cancelled, self._deadline, self._total_timeout, stage="query")
        try:
            if self.context is not None and self.link is not None:
                self.context.default_socket = self.link
            result = query()
            self._check_abort()
            rows = []
            while result.error_code == "0" and result.next():
                self._check_abort()
                rows.append(result.get_row_data())
            self._check_abort()
            return result, rows
        finally:
            _BAOSTOCK_GLOBAL_LOCK.release()

    def _failure(self) -> str | None:
        if self._connect_failure is not None:
            return self._connect_failure
        return self.link.failure if self.link is not None else None

    def _rows(self, query: Callable[[], Any]) -> pd.DataFrame:
        self._check_abort()
        result, rows = self._ask(query)
        self._check_abort()
        # BaoStock can end a session between calls ("用户未登录", seen 2026-10-24 on a refresh), and its connection can stall
        # or close (§234): log in again, ask once more — NEVER retry if cancelled or bounded deadline expired.
        ended = result.error_code != "0" and "未登录" in str(result.error_msg)
        prior_failure = self._failure()
        if ended or prior_failure:
            self._check_abort()
            relogin = self._login()
            self._check_abort()
            if relogin.error_code == "0":
                result, rows = self._ask(query)
                self._check_abort()
            elif prior_failure and not self._failure():
                self._connect_failure = f"re-login failed: {relogin.error_msg}"
        self._check_abort()
        if failure := self._failure():
            raise Refusal("market_source", f"BaoStock stopped answering ({failure}), and a new login did not help: the source or the network to it is down. Try again later.")
        if result.error_code != "0" and "未登录" in str(result.error_msg):
            raise Refusal("market_source", "BaoStock ended the session and refused a new one (\u201c用户未登录\u201d): the source is busy or down. Try again later; there is no login to do on the user's side.")
        if result.error_code != "0":
            raise Refusal("market_source", f"BaoStock: {result.error_msg}")
        return pd.DataFrame(rows, columns=result.fields)

    def trade_days(self, start: str, end: str) -> list[str]:
        rows = self._rows(lambda: self.bs.query_trade_dates(start_date=start, end_date=end))
        return sorted(rows.loc[rows.is_trading_day == "1", "calendar_date"])

    def members(self, index: str, day: str) -> set[str]:
        rows = self._rows(lambda: getattr(self.bs, INDEXES[index][0])(date=day))
        return {instrument(code) for code in rows.code}

    def daily(self, name: str, start: str, end: str) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_history_k_data_plus(bao_code(name), DAILY_FIELDS, start_date=start, end_date=end, frequency="d", adjustflag="3"))

    def minutes(self, name: str, start: str, end: str, frequency: str) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_history_k_data_plus(bao_code(name), "date,time,open,high,low,close,volume,amount", start_date=start, end_date=end, frequency=frequency, adjustflag="3"))

    def industries(self) -> dict[str, str]:
        rows = self._rows(lambda: self.bs.query_stock_industry())
        return {instrument(code): industry for code, industry in zip(rows.code, rows.industry) if industry}

    def adjust_factors(self, name: str, start: str, end: str) -> list[list]:
        rows = self._rows(lambda: self.bs.query_adjust_factor(code=bao_code(name), start_date=start, end_date=end))
        return [[day, float(factor)] for day, factor in zip(rows.dividOperateDate, rows.backAdjustFactor)]

    def dividends(self, name: str, year: int) -> pd.DataFrame:
        """Pure dividend/bonus/transfer records for `year` (yearType='operate') to separate pure stock splits from cash dividends."""
        return self._rows(lambda: self.bs.query_dividend_data(code=bao_code(name), year=str(int(year)), yearType="operate"))

    def stock_basic(self, name: str) -> dict[str, str] | None:
        """Per-stock listing/delisting metadata via `query_stock_basic(code=...)` (~43 ms/stock, cached).
        Strictly NEVER invokes parameterless `query_stock_basic()` (full-market table hang)."""
        cache = getattr(self, "_stock_basic_cache", None)
        if cache is None:
            cache = {}
            self._stock_basic_cache = cache
        if name in cache:
            return cache[name]
        code = bao_code(name)
        rows = self._rows(lambda: self.bs.query_stock_basic(code=code))
        if rows.empty:
            cache[name] = None
            return None
        row = rows.iloc[0]
        info = {col: str(row[col]) if row[col] is not None else "" for col in rows.columns}
        cache[name] = info
        return info

    # BaoStock 8 free quarterly fundamental / performance-express / forecast tables.
    def profit(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_profit_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def growth(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_growth_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def operation(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_operation_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def balance(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_balance_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def cash_flow(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_cash_flow_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def dupont(self, name: str, year: int, quarter: int) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_dupont_data(code=bao_code(name), year=int(year), quarter=int(quarter)))

    def performance_express(self, name: str, start: str, end: str) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_performance_express_report(code=bao_code(name), start_date=start, end_date=end))

    def forecast(self, name: str, start: str, end: str) -> pd.DataFrame:
        return self._rows(lambda: self.bs.query_forecast_report(code=bao_code(name), start_date=start, end_date=end))


def akshare_daily(
    name: str,
    start: str,
    end: str,
    *,
    cancelled: Callable[[], bool] | None = None,
    deadline: float | None = None,
    total_timeout: float | None = None,
) -> pd.DataFrame:
    """Raw daily bars from AKShare's Tencent history, volume in shares (bounded timeout & cancellable)."""
    import akshare

    frame = _run_bounded_io(
        lambda: akshare.stock_zh_a_hist_tx(
            symbol=name.lower(),
            start_date=start.replace("-", ""),
            end_date=end.replace("-", ""),
            adjust="",
            timeout=int(AKSHARE_TIMEOUT_S),
        ),
        timeout_s=AKSHARE_TIMEOUT_S,
        cancelled=cancelled,
        deadline=deadline,
        label=f"AKShare daily ({name})",
        total_timeout=total_timeout,
    )
    if frame.empty:
        return frame
    frame, _ = normalize_volume(frame)
    return frame


def akshare_factors(
    name: str,
    *,
    cancelled: Callable[[], bool] | None = None,
    deadline: float | None = None,
    total_timeout: float | None = None,
) -> list[list]:
    """Back-adjustment factors from listing by AKShare (Sina's), bounded & cancellable (INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT)."""
    import akshare

    rows = _run_bounded_io(
        lambda: akshare.stock_zh_a_daily(symbol=name.lower(), adjust="hfq-factor"),
        timeout_s=AKSHARE_TIMEOUT_S,
        cancelled=cancelled,
        deadline=deadline,
        label=f"AKShare factors ({name})",
        total_timeout=total_timeout,
    )
    days = pd.to_datetime(rows.date).dt.strftime("%Y-%m-%d")
    return sorted([day, float(factor)] for day, factor in zip(days, rows.hfq_factor) if day > "1900-01-01")


# Tonghuashun's Financial Data REST API. Its own adjusted prices move cash dividends by
# an amount, not a ratio, so they cannot be read as factor times price: back-adjustment factors are derived here from
# BaoStock and cross-checked against Tonghuashun's dividend and bonus events instead.
TONGHUASHUN = "https://fuyao.aicubes.cn"
TONGHUASHUN_PACE = 0.2
TONGHUASHUN_MAX_RPS = 2.0
TONGHUASHUN_MAX_RPS_HARD_CAP = 2.0
TONGHUASHUN_BURST = 2
TONGHUASHUN_MAX_RETRIES = 5
TONGHUASHUN_BACKOFF_BASE_S = 1.5
TONGHUASHUN_BACKOFF_JITTER_S = 0.5
# Where a back-adjustment history starts asking: before any A share listed.
LISTING = "1990-01-01"

_THS_STATEMENT_PATHS = frozenset(
    {
        "/api/a-share/financials/income-statements",
        "/api/a-share/financials/balance-sheets",
        "/api/a-share/financials/cash-flow-statements",
    }
)


def ths_code(name: str) -> str:
    """The platform's SH600000 as Tonghuashun's 600000.SH."""
    return f"{name[2:]}.{name[:2]}"


def format_ths_code(code: str) -> str:
    """Normalize either RAQS `SH600519` or already-suffixed `000300.SH` / `881121.TI` / `510300.SH` to THS `thscode`."""
    text = str(code or "").strip().upper()
    if "." in text:
        return text
    if len(text) == 8 and text[:2] in {"SH", "SZ", "BJ"} and text[2:].isdigit():
        return ths_code(text)
    return text


def _millis(day: str) -> int:
    return int(pd.Timestamp(day, tz="Asia/Shanghai").timestamp() * 1000)


def _day(ms: int) -> str:
    return pd.Timestamp(ms, unit="ms", tz="UTC").tz_convert("Asia/Shanghai").strftime("%Y-%m-%d")


def _extract_ths_items(data: dict[str, Any], *keys: str) -> list[dict[str, Any]]:
    for key in keys:
        val = data.get(key)
        if isinstance(val, list):
            return val
    return []


class Tonghuashun:
    """Direct REST client for Tonghuashun Financial Data API; tests stand in their own.

    Invariants:
    - The API key goes ONLY in the `X-api-key` HTTP header; it is never logged, staged, serialized,
      repr'd, or echoed in any error message (`SEC-01 = 0`).
    - Enforces a thread-safe token bucket (`<= 2.0 rps`, `burst=2` by default; bypassed when tests set
      `TONGHUASHUN_PACE <= 0` without explicit `max_rps`).
    - Retries HTTP 429 and business code `4001` with jittered exponential backoff (honoring `Retry-After`).
    - Fails fast with ZERO retries on HTTP 401/403 and business codes `2001`/`2003` (`market_key`) and
      `1004` (`market_contract`), cleanly classifies `1002`/`1003` (`market_horizon_limit`) and
      `3001`/`3002`/`3004` (`market_unknown`), and blocks `/mcp/news` (`HTTP 405`).
    - Enforces 4-endpoint Fail-Closed PIT gates (`valuations/snapshot`, `financials/indicators`,
      `constituents/ths-stock-list`, `fund/portfolio/stock-history`).
    """

    version = "rest-v2"

    def __init__(
        self,
        key: str,
        base: str = TONGHUASHUN,
        *,
        cancelled: Callable[[], bool] | None = None,
        deadline: float | None = None,
        total_timeout: float | None = None,
        max_rps: float | None = None,
        burst: int | None = None,
        max_retries: int | None = None,
        backoff_base_s: float | None = None,
        backoff_jitter_s: float | None = None,
        _clock: Callable[[], float] | None = None,
        _sleep: Callable[[float], None] | None = None,
    ):
        self._key, self.base = key, base.rstrip("/")
        self._cancelled = cancelled
        self._deadline = deadline
        self._total_timeout = total_timeout
        self._explicit_max_rps = max_rps
        self._clock = _clock or time.monotonic
        self._sleep = _sleep
        if max_rps is not None:
            resolved_rps = float(max_rps)
            if not np.isfinite(resolved_rps) or resolved_rps <= 0.0 or resolved_rps > TONGHUASHUN_MAX_RPS_HARD_CAP:
                raise Refusal(
                    "market_contract",
                    f"Tonghuashun max_rps must be strictly in (0, {TONGHUASHUN_MAX_RPS_HARD_CAP:g}] RPS (got {max_rps!r})",
                )
        else:
            env_rps = os.environ.get("RAQS_TONGHUASHUN_MAX_RPS")
            resolved_rps = float(TONGHUASHUN_MAX_RPS)
            if env_rps and env_rps.strip():
                try:
                    parsed_rps = float(env_rps.strip())
                    if np.isfinite(parsed_rps) and parsed_rps > 0.0:
                        resolved_rps = min(parsed_rps, float(TONGHUASHUN_MAX_RPS_HARD_CAP))
                except ValueError:
                    resolved_rps = float(TONGHUASHUN_MAX_RPS)
        self._max_rps = min(float(TONGHUASHUN_MAX_RPS_HARD_CAP), max(1e-6, resolved_rps))
        self._burst = max(1, int(TONGHUASHUN_BURST if burst is None else burst))
        self._max_retries = max(0, int(TONGHUASHUN_MAX_RETRIES if max_retries is None else max_retries))
        self._backoff_base_s = max(0.0, float(TONGHUASHUN_BACKOFF_BASE_S if backoff_base_s is None else backoff_base_s))
        self._backoff_jitter_s = max(0.0, float(TONGHUASHUN_BACKOFF_JITTER_S if backoff_jitter_s is None else backoff_jitter_s))
        self._bucket_lock = threading.Lock()
        self._tokens = float(self._burst)
        self._last_refill = self._clock()
        self.stats: dict[str, int] = {
            "requests": 0,
            "retries": 0,
            "rate_limits": 0,
            "horizon_clamps": 0,
        }

    def __repr__(self) -> str:
        return f"Tonghuashun({self.base})"

    def _scrub(self, text: str) -> str:
        if self._key and self._key in text:
            return text.replace(self._key, "[REDACTED]")
        return text

    def _wait(self, seconds: float, *, stage: str) -> None:
        if seconds <= 0.0:
            return
        _raise_if_aborted(self._cancelled, self._deadline, stage=stage, total_timeout=self._total_timeout)
        if self._sleep is not None:
            self._sleep(float(seconds))
            _raise_if_aborted(self._cancelled, self._deadline, stage=stage, total_timeout=self._total_timeout)
            return
        _sleep_cancellable(seconds, self._cancelled, self._deadline, stage=stage, total_timeout=self._total_timeout)

    def _acquire_token(self) -> None:
        # Backward-compatibility for legacy offline tests that monkeypatch TONGHUASHUN_PACE = 0.
        if self._explicit_max_rps is None and self._sleep is None and TONGHUASHUN_PACE <= 0:
            return
        while True:
            _raise_if_aborted(self._cancelled, self._deadline, stage="tonghuashun", total_timeout=self._total_timeout)
            with self._bucket_lock:
                now = self._clock()
                elapsed = max(0.0, now - self._last_refill)
                self._tokens = min(float(self._burst), self._tokens + elapsed * self._max_rps)
                self._last_refill = now
                if self._tokens >= 1.0:
                    self._tokens -= 1.0
                    return
                wait_s = (1.0 - self._tokens) / self._max_rps
            self._wait(wait_s, stage="tonghuashun_rate_limit")

    def _backoff_delay(self, attempt: int, retry_after_header: str | None = None) -> float:
        if retry_after_header is not None:
            try:
                parsed = float(str(retry_after_header).strip())
                if np.isfinite(parsed) and parsed >= 0.0:
                    return min(parsed, 60.0)
            except (TypeError, ValueError):
                pass
        return self._backoff_base_s * (2.0**attempt) + (
            random.uniform(0.0, self._backoff_jitter_s) if self._backoff_jitter_s > 0.0 else 0.0
        )

    def _get(self, path: str, **params) -> dict:
        import json
        import urllib.error
        import urllib.parse
        import urllib.request

        if path.startswith("/mcp/") or path == "/mcp/news":
            raise Refusal(
                "market_source_unavailable",
                f"Tonghuashun endpoint '{path}' is unavailable on server (HTTP 405) and disabled in direct REST client",
            )
        clean_params = {k: v for k, v in params.items() if v is not None}
        if path in _THS_STATEMENT_PATHS and "limit" in clean_params and ("start" in clean_params or "end" in clean_params):
            raise Refusal(
                "market_contract",
                "Tonghuashun statement endpoints forbid combining limit with start/end (code 1004 conflict)",
            )
        query = urllib.parse.urlencode(clean_params)
        url = f"{self.base}{path}?{query}" if query else f"{self.base}{path}"

        for attempt in range(self._max_retries + 1):
            _raise_if_aborted(self._cancelled, self._deadline, stage="tonghuashun", total_timeout=self._total_timeout)
            self._acquire_token()
            req_timeout = float(READ_TIMEOUT_S)
            if self._deadline is not None:
                req_timeout = min(req_timeout, max(0.1, self._deadline - time.monotonic()))
            request = urllib.request.Request(url, headers={"X-api-key": self._key})
            self.stats["requests"] += 1
            try:
                def _fetch() -> dict:
                    with urllib.request.urlopen(request, timeout=req_timeout) as response:
                        return json.loads(response.read())

                body = _run_bounded_io(
                    _fetch,
                    timeout_s=req_timeout,
                    cancelled=self._cancelled,
                    deadline=self._deadline,
                    label="Tonghuashun",
                    total_timeout=self._total_timeout,
                )
            except Refusal:
                raise
            except urllib.error.HTTPError as error:
                if error.code in (401, 403):
                    raise Refusal(
                        "market_key",
                        "Tonghuashun refused the API key: set it again on the Data page's Tonghuashun card",
                    ) from None
                if error.code == 429:
                    self.stats["rate_limits"] += 1
                    if attempt < self._max_retries:
                        self.stats["retries"] += 1
                        retry_after = error.headers.get("Retry-After") if getattr(error, "headers", None) else None
                        self._wait(self._backoff_delay(attempt, retry_after), stage="tonghuashun_backoff")
                        continue
                    raise Refusal(
                        "market_rate_limit",
                        "Tonghuashun rate limit exceeded (HTTP 429) after retries; reduce concurrency or retry later",
                    ) from None
                raise Refusal("market_source", f"Tonghuashun answered HTTP {error.code}; try again later") from None
            except (urllib.error.URLError, TimeoutError, ValueError) as error:
                raise Refusal(
                    "market_source",
                    f"Tonghuashun is unreachable ({type(error).__name__}); try again later",
                ) from None

            code = body.get("code") if isinstance(body, dict) else None
            if code == 0:
                return body.get("data") or {}
            message = self._scrub(str((body or {}).get("message") or code))[:200]
            if code in (2001, 2003):
                raise Refusal(
                    "market_key",
                    f"Tonghuashun refused the API key (code {code}): set it again on the Data page's Tonghuashun card",
                )
            if code == 4001:
                self.stats["rate_limits"] += 1
                if attempt < self._max_retries:
                    self.stats["retries"] += 1
                    self._wait(self._backoff_delay(attempt), stage="tonghuashun_backoff")
                    continue
                raise Refusal(
                    "market_rate_limit",
                    f"Tonghuashun rate limit exceeded (code 4001) after retries: {message}",
                )
            if code in (3001, 3002, 3004) or message.startswith(("Unknown thscode", "No adjustment events")):
                raise Refusal("market_unknown", f"Tonghuashun: {message}")
            if code in (1002, 1003):
                raise Refusal("market_horizon_limit", f"Tonghuashun window limit (code {code}): {message}")
            if code == 1004:
                raise Refusal("market_contract", f"Tonghuashun parameter conflict (code 1004): {message}")
            raise Refusal("market_source", f"Tonghuashun: {message}")

        raise Refusal("market_rate_limit", "Tonghuashun rate limit retries exhausted")

    def _paginated_price_history(
        self,
        endpoint: str,
        code: str,
        start: str,
        end: str,
        *,
        max_span_years: int = 10,
        extra_params: dict[str, Any] | None = None,
    ) -> pd.DataFrame:
        rows, upper, first = [], pd.Timestamp(end), pd.Timestamp(start)
        tcode = format_ths_code(code)
        while upper >= first:
            lower = max(first, upper - pd.DateOffset(years=max_span_years) + pd.Timedelta(days=1))
            try:
                data = self._get(
                    endpoint,
                    thscode=tcode,
                    interval="1d",
                    start=_millis(lower.date().isoformat()),
                    end=_millis(upper.date().isoformat()),
                    **(extra_params or {}),
                )
                found = _extract_ths_items(data, "item", "items")
            except Refusal as refused:
                if refused.code != "market_unknown":
                    raise
                found = []
            if not found and rows:
                break
            rows = found + rows
            upper = lower - pd.Timedelta(days=1)
        rows = sorted({row["date_ms"]: row for row in rows if "date_ms" in row}.values(), key=lambda row: row["date_ms"])
        return pd.DataFrame(
            {
                "date": [_day(row["date_ms"]) for row in rows],
                **{field: pd.to_numeric([row.get(f"{field}_price") for row in rows], errors="coerce") for field in ("open", "high", "low", "close")},
                "volume": pd.to_numeric([row.get("volume") for row in rows], errors="coerce"),
                "amount": pd.to_numeric([row.get("turnover") for row in rows], errors="coerce"),
            },
            columns=["date", "open", "high", "low", "close", "volume", "amount"],
        )

    def history(self, name: str, start: str, end: str) -> pd.DataFrame:
        """Unadjusted A-share daily bars (`adjust='none'`), volume in shares, <= 10y spans."""
        return self._paginated_price_history(
            "/api/a-share/prices/historical",
            name,
            start,
            end,
            max_span_years=10,
            extra_params={"adjust": "none"},
        )

    def index_history(self, code: str, start: str, end: str) -> pd.DataFrame:
        """Historical daily bars for exchange or THS board/industry indexes (`.SH`/`.SZ`/`.TI`, <= 5y spans, `pit_verified`)."""
        df = self._paginated_price_history(
            "/api/a-share-index/prices/historical",
            code,
            start,
            end,
            max_span_years=5,
        )
        df.attrs["pit_policy"] = {"pit_grade": "pit_verified", "pit_eligible": True, "endpoint": "/api/a-share-index/prices/historical"}
        return df

    def etf_history(self, code: str, start: str, end: str) -> pd.DataFrame:
        """Historical daily bars for listed ETFs (<= 5y spans, `pit_verified`; non-ETF mutual funds return empty on 3004)."""
        df = self._paginated_price_history(
            "/api/fund/market/historical",
            code,
            start,
            end,
            max_span_years=5,
        )
        df.attrs["pit_policy"] = {"pit_grade": "pit_verified", "pit_eligible": True, "endpoint": "/api/fund/market/historical"}
        return df

    def events(self, name: str, end: str) -> list[tuple[str, float, float]]:
        """Every dividend and bonus event up to `end`: its ex-date, cash per share and bonus shares per share."""
        try:
            items = self._get("/api/a-share/corporate-actions/adjustment-factors", thscode=format_ths_code(name), to=end).get("item") or []
        except Refusal as refused:
            if refused.code != "market_unknown":
                raise
            items = []
        return sorted((_day(item["ex_date_ms"]), float(item.get("dividend_per_share") or 0), float(item.get("per_share_bonus") or 0)) for item in items)

    def _statement_history(self, endpoint: str, name: str, start: str, end: str, *, period: str = "quarterly") -> list[dict[str, Any]]:
        """Direct REST historical 3-statement fetcher (<= 10y spans, NEVER passes `limit` alongside `start`/`end`)."""
        rows, upper, first = [], pd.Timestamp(end), pd.Timestamp(start)
        tcode = format_ths_code(name)
        while upper >= first:
            lower = max(first, upper - pd.DateOffset(years=10) + pd.Timedelta(days=1))
            try:
                data = self._get(
                    endpoint,
                    thscode=tcode,
                    period=period,
                    start=_millis(lower.date().isoformat()),
                    end=_millis(upper.date().isoformat()),
                )
                found = _extract_ths_items(data, "item", "items", "statements")
            except Refusal as refused:
                if refused.code != "market_unknown":
                    raise
                found = []
            if not found and rows:
                break
            rows = found + rows
            upper = lower - pd.Timedelta(days=1)
        dedup: dict[tuple[Any, Any], dict[str, Any]] = {}
        for row in rows:
            dedup[(row.get("period_end_ms"), row.get("report_date_ms"))] = row
        return sorted(dedup.values(), key=lambda r: (r.get("period_end_ms") or 0, r.get("report_date_ms") or 0))

    def income_statements(self, name: str, start: str, end: str, *, period: str = "quarterly") -> list[dict[str, Any]]:
        return self._statement_history("/api/a-share/financials/income-statements", name, start, end, period=period)

    def balance_sheets(self, name: str, start: str, end: str, *, period: str = "quarterly") -> list[dict[str, Any]]:
        return self._statement_history("/api/a-share/financials/balance-sheets", name, start, end, period=period)

    def cash_flow_statements(self, name: str, start: str, end: str, *, period: str = "quarterly") -> list[dict[str, Any]]:
        return self._statement_history("/api/a-share/financials/cash-flow-statements", name, start, end, period=period)

    def dragon_tiger_list(self, day: str, *, board_type: str = "all") -> dict[str, Any]:
        """Dragon-Tiger List (LHB) for `day` (`YYYY-MM-DD`, trailing 1-year rolling window)."""
        try:
            return self._get("/api/a-share/special-data/dragon-tiger-list", board_type=board_type, date=str(day)[:10])
        except Refusal as refused:
            if refused.code == "market_unknown":
                return {"trade_date": str(day)[:10], "stock_items": []}
            raise

    def limit_pool(self, kind: str, day: str, *, page_size: int = 200) -> list[dict[str, Any]]:
        """Paginated Limit-Up/Down/Break pool for `day` (`kind` in `up`/`down`/`break`, trailing 1-year window)."""
        if kind not in {"up", "down", "break"}:
            raise Refusal("market_contract", f"Limit pool kind must be up, down, or break (got {kind!r})")
        endpoint = f"/api/a-share/special-data/limit-{kind}-pool"
        date_ms = _millis(str(day)[:10])
        size = max(1, min(200, int(page_size)))
        collected: list[dict[str, Any]] = []
        for page in range(1, 51):
            try:
                data = self._get(endpoint, date_ms=date_ms, page=page, size=size)
            except Refusal as refused:
                if refused.code == "market_unknown":
                    break
                raise
            items = _extract_ths_items(data, "item", "items", "list", "stock_items")
            if not items:
                break
            collected.extend(items)
            total = data.get("total")
            if len(items) < size or (isinstance(total, int) and len(collected) >= total):
                break
        return collected

    def fund_nav(self, code: str, *, nav_type: str = "both", range_str: str | None = None) -> list[dict[str, Any]]:
        try:
            data = self._get("/api/fund/performance/nav", thscode=format_ths_code(code), nav_type=nav_type, range=range_str)
            return _extract_ths_items(data, "item", "items", "nav_list")
        except Refusal as refused:
            if refused.code == "market_unknown":
                return []
            raise

    def fund_holdings_latest(self, code: str) -> dict[str, Any]:
        """Forward-only latest fund portfolio holdings with explicit `publish_date_ms` (`pit_verified`)."""
        from raqs.ths_pit import THS_ENDPOINT_PIT_POLICY

        data = self._get("/api/fund/portfolio/holdings", thscode=format_ths_code(code))
        return {
            "data": data,
            "items": _extract_ths_items(data, "holdings", "item", "items"),
            "pit_policy": dict(THS_ENDPOINT_PIT_POLICY["/api/fund/portfolio/holdings"]),
        }

    def meta_tickers_search(
        self,
        q: str,
        *,
        asset_type: str | None = None,
        exchange: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        return self._get("/api/meta/tickers/search", q=q, asset_type=asset_type, exchange=exchange, limit=limit)

    def meta_tickers_list(
        self,
        *,
        asset_type: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        return self._get("/api/meta/tickers/list", asset_type=asset_type, limit=limit, offset=offset)

    # --- 4 FAIL-CLOSED NON-PIT ENDPOINTS (blocked from historical backtest ingestion) ---
    def _non_pit_endpoint(self, endpoint: str, *, allow_descriptive: bool, **params) -> dict[str, Any]:
        from raqs.ths_pit import THS_ENDPOINT_PIT_POLICY, assert_ths_endpoint_pit_eligible

        if not allow_descriptive:
            assert_ths_endpoint_pit_eligible(endpoint)
        data = self._get(endpoint, **params)
        return {"data": data, "pit_policy": dict(THS_ENDPOINT_PIT_POLICY[endpoint])}

    def valuations_snapshot(self, codes: str | Iterable[str], *, allow_descriptive: bool = False) -> dict[str, Any]:
        """Fail-closed non-PIT endpoint (`/api/a-share/valuations/snapshot`, `current_only`, `pit_eligible=False`)."""
        joined = format_ths_code(codes) if isinstance(codes, str) else ",".join(format_ths_code(c) for c in codes)
        return self._non_pit_endpoint("/api/a-share/valuations/snapshot", allow_descriptive=allow_descriptive, thscodes=joined)

    def financials_indicators(self, code: str, report: str, *, allow_descriptive: bool = False) -> dict[str, Any]:
        """Fail-closed non-PIT endpoint (`/api/a-share/financials/indicators`, `unverified`, `pit_eligible=False`)."""
        return self._non_pit_endpoint(
            "/api/a-share/financials/indicators",
            allow_descriptive=allow_descriptive,
            thscode=format_ths_code(code),
            report=report,
        )

    def index_constituents(self, code: str, *, allow_descriptive: bool = False) -> dict[str, Any]:
        """Fail-closed non-PIT endpoint (`/api/a-share-index/constituents/ths-stock-list`, `current_only`, `pit_eligible=False`)."""
        return self._non_pit_endpoint(
            "/api/a-share-index/constituents/ths-stock-list",
            allow_descriptive=allow_descriptive,
            thscode=format_ths_code(code),
        )

    def fund_stock_history(self, code: str, *, allow_descriptive: bool = False) -> dict[str, Any]:
        """Fail-closed non-PIT endpoint (`/api/fund/portfolio/stock-history`, `unverified`, `pit_eligible=False`)."""
        return self._non_pit_endpoint(
            "/api/fund/portfolio/stock-history",
            allow_descriptive=allow_descriptive,
            thscode=format_ths_code(code),
        )


def fetch_ths_events_range(
    quotes: Any,
    days: Iterable[str],
    *,
    staging: Any | None = None,
    quality_notes: dict[str, int] | None = None,
    include_lhb: bool = True,
    include_limit_pools: bool = True,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, list[dict[str, Any]]]], int]:
    """Fetch THS trailing-1y LHB + Limit-Up/Down/Break pools across `days` with resumable staging and
    graceful 1-year rolling horizon clamping (`code 1002/1003` -> stops walking further back without failing)."""
    ordered_days = sorted({str(d)[:10] for d in days}, reverse=True)
    lhb_by_day: dict[str, dict[str, Any]] = {}
    pools_by_day: dict[str, dict[str, list[dict[str, Any]]]] = {}
    clamped_days = 0
    lhb_horizon_hit = False
    pool_horizon_hit = False

    for day in ordered_days:
        day_clamped = False
        if include_lhb and not lhb_horizon_hit and callable(getattr(quotes, "dragon_tiger_list", None)):
            cached = staging.load("ths_lhb", day) if staging is not None else None
            if cached is not None:
                lhb_by_day[day] = cached
            else:
                try:
                    payload = quotes.dragon_tiger_list(day)
                    lhb_by_day[day] = payload
                    if staging is not None and payload:
                        staging.save("ths_lhb", day, payload)
                except Refusal as refused:
                    if refused.code == "market_horizon_limit":
                        lhb_horizon_hit = True
                        day_clamped = True
                        if hasattr(quotes, "stats") and isinstance(quotes.stats, dict):
                            quotes.stats["horizon_clamps"] = quotes.stats.get("horizon_clamps", 0) + 1
                    else:
                        raise
        elif include_lhb and lhb_horizon_hit:
            day_clamped = True

        if include_limit_pools and not pool_horizon_hit and callable(getattr(quotes, "limit_pool", None)):
            cached_pools = staging.load("ths_limit_pools", day) if staging is not None else None
            if cached_pools is not None:
                pools_by_day[day] = cached_pools
            else:
                day_pools: dict[str, list[dict[str, Any]]] = {}
                try:
                    for kind in ("up", "down", "break"):
                        day_pools[kind] = quotes.limit_pool(kind, day)
                    pools_by_day[day] = day_pools
                    if staging is not None and day_pools:
                        staging.save("ths_limit_pools", day, day_pools)
                except Refusal as refused:
                    if refused.code == "market_horizon_limit":
                        pool_horizon_hit = True
                        day_clamped = True
                        if hasattr(quotes, "stats") and isinstance(quotes.stats, dict):
                            quotes.stats["horizon_clamps"] = quotes.stats.get("horizon_clamps", 0) + 1
                    else:
                        raise
        elif include_limit_pools and pool_horizon_hit:
            day_clamped = True

        if day_clamped:
            clamped_days += 1

    if quality_notes is not None and clamped_days > 0:
        quality_notes["ths_event_horizon_clamped_days"] = quality_notes.get("ths_event_horizon_clamped_days", 0) + clamped_days
    return lhb_by_day, pools_by_day, clamped_days


def back_factors(closes: pd.Series, events: Iterable[tuple[str, float, float]]) -> tuple[list[list], list[str]]:
    """Back-adjustment factors from listing, recorded as BaoStock's are: at each ex-date the factor grows by the last
    close before it over the exchange's ex-reference price, (close - cash) / (1 + bonus) rounded to the fen. Events on
    one day are taken together. An event with no earlier close, or with neither cash nor bonus (a rights issue the source
    does not price), is left out and named."""
    from decimal import ROUND_HALF_UP, Decimal

    merged: dict[str, list[float]] = {}
    for day, cash, bonus in events:
        cash_bonus = merged.setdefault(day, [0.0, 0.0])
        cash_bonus[0] += cash
        cash_bonus[1] += bonus
    days = closes.index.to_numpy(dtype=str)
    history, skipped, factor = [], [], 1.0
    for day, (cash, bonus) in sorted(merged.items()):
        position = int(np.searchsorted(days, day)) - 1
        previous = float(closes.iloc[position]) if position >= 0 else 0.0
        reference = float(Decimal(str((previous - cash) / (1 + bonus))).quantize(Decimal("0.01"), ROUND_HALF_UP)) if previous > 0 else 0.0
        if (not cash and not bonus) or reference <= 0:
            skipped.append(day)
            continue
        factor *= previous / reference
        history.append([day, factor])
    return history, skipped


def price_source(source: str | None, secrets: dict | None) -> Callable[[], Tonghuashun] | None:
    """The prices a download takes: BaoStock's (None), or Tonghuashun's with the user's key, which Studio sends with
    the call it is for."""
    if source in (None, "a-share-market"):
        return None
    if source != "ths-market":
        raise Refusal("market_source", "The source is a-share-market (BaoStock with AKShare) or ths-market (Tonghuashun)")
    key = (secrets or {}).get("ths-market")
    if not key:
        raise Refusal(
            "data_key",
            "Tonghuashun Market Data needs its API key, set on the Data page's Tonghuashun card, and the Tonghuashun Market Data connector mounted on the agent",
        )
    return lambda: Tonghuashun(key)


def minute_bars(rows: pd.DataFrame, minutes: int) -> pd.DataFrame:
    """BaoStock stamps a bar at its end; the platform labels a bar at its start and makes it available at its end."""
    end = pd.to_datetime(rows.time.str[:14], format="%Y%m%d%H%M%S")
    data: dict[str, Any] = {
        "date": (end - pd.Timedelta(minutes=minutes)).dt.strftime("%Y-%m-%dT%H:%M:%S"),
        **{column: pd.to_numeric(rows[column], errors="coerce") for column in ("open", "high", "low", "close", "volume")},
        "available_at": end.dt.tz_localize("Asia/Shanghai").map(lambda stamp: stamp.isoformat()),
    }
    if "amount" in rows.columns:
        amt = pd.to_numeric(rows["amount"], errors="coerce")
        data["amount"] = amt.where(np.isfinite(amt), np.nan)
    bars = pd.DataFrame(data)
    return bars[(bars[["open", "high", "low", "close"]] > 0).all(axis=1)]


def _session_check(frame: pd.DataFrame, closes: dict[str, dict[str, float]]) -> dict:
    """Each session's last minute close against BaoStock's daily close for that day."""
    last = frame.assign(session=frame.date.str[:10]).sort_values("date").groupby(["instrument", "session"]).close.last()
    pairs = [(value, closes[name][day]) for (name, day), value in last.items() if closes.get(name, {}).get(day)]
    differences = [abs(value / daily - 1) for value, daily in pairs]
    return {
        "against": "BaoStock daily closes",
        "instruments_checked": len({name for name, _ in last.index if name in closes}),
        "sessions_compared": len(pairs),
        "agreement": float(np.mean([difference <= AGREEMENT_TOLERANCE for difference in differences])) if differences else None,
        "max_difference": float(max(differences)) if differences else None,
        "tolerance": AGREEMENT_TOLERANCE,
    }


def _steps(history: Iterable) -> dict[str, float]:
    """Each ex-date's factor step in a factor history; a row that changes nothing is no event."""
    steps, previous = {}, 1.0
    for day, value in sorted((day[:10], float(value)) for day, value in history):
        if abs(value / previous - 1) > 1e-9:
            steps[day] = value / previous
        previous = value
    return steps


def _actions_check(factors: dict, actions: dict, start: str, end: str) -> dict:
    """BaoStock's factor steps in the period against those Tonghuashun's dividend and bonus events imply, ex-date by
    ex-date: a step only one side has, or that differs by more than the tolerance, is a disagreement."""
    compared, agreeing, differ, unchecked = 0, 0, [], []
    for name, (derived, unpriced) in sorted(actions.items()):
        ours = {day: step for day, step in _steps(factors.get(name, [])).items() if start <= day <= end}
        theirs = {day: step for day, step in _steps(derived).items() if start <= day <= end}
        unchecked += [{"instrument": name, "date": day} for day in unpriced]
        for day in sorted(set(ours) | set(theirs)):
            if day in unpriced:
                continue
            compared += 1
            gap = abs(theirs[day] / ours[day] - 1) if day in ours and day in theirs else None
            if gap is not None and gap <= AGREEMENT_TOLERANCE:
                agreeing += 1
            else:
                differ.append({"instrument": name, "date": day, "baostock": ours.get(day), "tonghuashun": theirs.get(day)})
    return {
        "against": "Tonghuashun dividend and bonus events",
        "events_compared": compared,
        "agreement": (agreeing / compared) if compared else None,
        "tolerance": AGREEMENT_TOLERANCE,
        "differ": differ[:10],
        "unchecked": unchecked[:10],
        "unchecked_count": len(unchecked),
    }


def _record(name: str, field: str, value, day: str, at: str) -> dict:
    stamp = f"{day}T{at}+08:00"
    return {"instrument": name, "field": field, "value": value, "effective_at": stamp, "available_at": stamp}


def _changes(name: str, field: str, values: Iterable[tuple[str, object]], at: str) -> list[dict]:
    """A record each time a daily state changes: the attribute's latest version stays right without one per day."""
    records, last = [], object()
    for day, value in values:
        if value != last:
            records.append(_record(name, field, value, day, at))
            last = value
    return records


def _carried(source, code: str, known: dict | None, samples: list[str]) -> dict | None:
    """An earlier snapshot's samples of one index, when the latest of them that this download also samples, asked
    again, agrees within the names they cover; otherwise none, and every sample is asked."""
    if not known:
        return None
    days = {day: members for day, members in known["days"].items() if day in samples}
    if not days:
        return None
    latest = max(days)
    scope = known.get("scope")
    asked = source.members(code, latest)
    agrees = asked == days[latest] if scope is None else asked & scope == days[latest] & scope
    # The re-checked sample is not carried: it is the answer just given.
    return {"days": {day: members for day, members in days.items() if day != latest} | {latest: asked}, "scope": scope} if agrees else None


def carried_membership(
    attributes: list[dict],
    dates: Iterable[str],
    index: str | None,
    others: Iterable[str],
    source: dict | None = None,
) -> dict[str, dict]:
    """An earlier snapshot's membership samples, rebuilt from its attribute changes on its monthly sample days: for its
    index every member (its universe is their union), for each other index only the snapshot's own names (its
    scope). Preserves the true month-start initial sample anchor when the snapshot started mid-month (CX-RA-16)."""
    days = sorted({str(day)[:10] for day in dates})
    later_months = [day for previous, day in zip(days, days[1:]) if day[:7] != previous[:7]]
    initial_day = None
    if isinstance(source, dict):
        anchor = source.get("membership_initial_anchor")
        if isinstance(anchor, dict) and isinstance(anchor.get("sample_date"), str) and anchor["sample_date"]:
            initial_day = anchor["sample_date"][:10]
    if initial_day is None and days:
        first_month = days[0][:7]
        member_field = "member" if index else (f"member_{next(iter(others))}" if others else None)
        if member_field:
            month_dates = sorted(
                {
                    _shanghai_day(record["effective_at"])
                    for record in attributes
                    if record["field"] == member_field and _shanghai_day(record["effective_at"])[:7] == first_month and _shanghai_day(record["effective_at"]) <= days[0]
                }
            )
            if month_dates:
                initial_day = month_dates[0]
        if initial_day is None:
            initial_day = days[0]
    samples = sorted({initial_day, *later_months}) if days and initial_day else []
    names = sorted({record["instrument"] for record in attributes})
    fields = {**({index: "member"} if index else {}), **{code: f"member_{code}" for code in others}}
    known = {}
    for code, field in fields.items():
        changes: dict[str, list[tuple[str, object]]] = {}
        for record in attributes:
            if record["field"] == field:
                changes.setdefault(record["instrument"], []).append((_shanghai_day(record["effective_at"]), record["value"]))
        if not changes:
            continue
        for history in changes.values():
            history.sort()
        sampled = {}
        for day in samples:
            sampled[day] = {name for name, history in changes.items() if _as_of(history, day)}
        known[code] = {"days": sampled, "scope": None if code == index else set(names)}
    return known


def _shanghai_day(stamp: str) -> str:
    """The exchange's date of a stored attribute time: a snapshot stores them in UTC, where a Shanghai midnight is the
    day before."""
    return pd.Timestamp(stamp).tz_convert("Asia/Shanghai").date().isoformat()


def _as_of(history: list[tuple[str, object]], day: str) -> bool:
    value = False
    for when, state in history:
        if when > day:
            break
        value = bool(state)
    return value


_DEFAULT_BAOSTOCK = BaoStock
_DEFAULT_AKSHARE_DAILY = akshare_daily
_DEFAULT_AKSHARE_FACTORS = akshare_factors


def fetch_market(
    start: str,
    end: str,
    *,
    index: str | None = None,
    symbols: Iterable[str] = (),
    frequency: str = "day",
    memberships: Iterable[str] | None = None,
    cross_check: int = 10,
    client: Callable[[], BaoStock] | None = None,
    fallback: Callable[[str, str, str], pd.DataFrame] | None = None,
    fallback_factors: Callable[[str], list[list]] | None = None,
    prices: Callable[[], Tonghuashun] | None = None,
    known: dict[str, dict] | None = None,
    cancelled: Callable[[], bool] | None = None,
    timeout_seconds: float | None = None,
    include_fundamentals: bool = False,
    include_ths_statements: bool = False,
    include_ths_events: bool = False,
    include_intraday_features: bool = False,
    intraday_minutes: int = 5,
    staging_root: Path | None = None,
    prior_fundamentals: dict[str, Any] | None = None,
    prior_end: str | None = None,
    fundamental_lookback_years: int = 2,
    overlap_quarters: int = 2,
    overlap_days: int = 90,
    require_calendar_cover: bool = True,
    raw_tables_out: dict[str, list[dict[str, Any]]] | None = None,
) -> tuple[pd.DataFrame, dict, pd.DataFrame, dict]:
    """Prices, attributes and their provenance for an index's members over the period, or for named symbols, as daily
    bars or as `frequency`-minute bars (5, 15, 30 or 60). The snapshot also keeps the point-in-time membership of these
    instruments in the other supported indexes (`member_<code>`), sampled as the index's own is: what a cost tier by
    index needs (platform design §68). Every one by default, a call per index a month, so a tier never sends a study
    back to fetch again or price every name alike (C1 and S1 on r52, finding 134); `memberships` narrows it.

    With `prices` (Tonghuashun, §190) the bars are Tonghuashun's. BaoStock keeps the calendar, membership, trading
    status, ST, industry, market cap and the adjustment factors: Tonghuashun's events leave rights issues unpriced and
    its bars start in 2005, so factors derived from them would miss steps. Its closes and events check each other's.

    A name BaoStock has no rows for is still adjusted (§221): from `fallback_factors` when the fallback prices it, from
    Tonghuashun's own events when Tonghuashun does; one no source can adjust is listed as unadjusted.

    `known` carries an earlier snapshot's membership samples, by index: `{"days": {day: members}, "scope": names or
    None}` (`carried_membership`). An index's samples are used only when its latest carried sample, asked again, agrees
    within its scope, and, for an index other than `index`, when that scope holds every name of this universe; the
    rest is asked as usual (platform design §230)."""
    if prices is not None and frequency != "day":
        raise Refusal("market_frequency", "Tonghuashun Market Data gives daily bars here; minute bars come from A-share Market Data")
    if frequency != "day" and frequency not in MINUTE_FREQUENCIES:
        raise Refusal("market_frequency", f"Frequency must be day or one of {', '.join(MINUTE_FREQUENCIES)} minutes")
    if include_intraday_features:
        if frequency != "day":
            raise Refusal("market_frequency", "include_intraday_features attaches daily microstructure columns onto daily bars (frequency='day')")
        if str(int(intraday_minutes)) not in MINUTE_FREQUENCIES:
            raise Refusal("intraday_frequency", f"intraday_minutes must be one of {', '.join(MINUTE_FREQUENCIES)}")
    minutes = int(frequency) if frequency != "day" else None
    if index is not None and index not in INDEXES:
        raise Refusal("market_index", f"Index must be one of {INDEX_CODES}")
    named = sorted({instrument(code) for code in symbols})
    if index is None and not named:
        raise Refusal("market_universe", f"Name an index ({INDEX_CODES}) or symbols")
    others = sorted({str(code) for code in (INDEXES if memberships is None else memberships)} - {index})
    if any(code not in INDEXES for code in others):
        raise Refusal("market_index", f"Memberships kept are of {INDEX_CODES}")
    total_timeout = _resolve_fetch_timeout(timeout_seconds)
    deadline = (time.monotonic() + total_timeout) if total_timeout is not None else None

    def _guard(stage: str) -> None:
        _raise_if_aborted(cancelled, deadline, stage=stage, total_timeout=total_timeout)

    eff_client = BaoStock if client is None else client
    eff_fallback = akshare_daily if fallback is None else fallback
    eff_fallback_factors = akshare_factors if fallback_factors is None else fallback_factors

    def _call_fallback(sym: str, s: str, e: str) -> pd.DataFrame:
        _guard("fallback_prices")
        if eff_fallback is _DEFAULT_AKSHARE_DAILY:
            return eff_fallback(sym, s, e, cancelled=cancelled, deadline=deadline, total_timeout=total_timeout)
        return eff_fallback(sym, s, e)

    def _call_fallback_factors(sym: str) -> list[list]:
        _guard("fallback_factors")
        if eff_fallback_factors is _DEFAULT_AKSHARE_FACTORS:
            return eff_fallback_factors(sym, cancelled=cancelled, deadline=deadline, total_timeout=total_timeout)
        return eff_fallback_factors(sym)

    _guard("starting")
    if (include_ths_statements or include_ths_events) and prices is None:
        raise Refusal("data_key", "Tonghuashun statements and event-pulse tables require the ths-market source (prices)")
    quotes = prices() if prices is not None else None
    if isinstance(quotes, Tonghuashun):
        quotes._cancelled = cancelled
        quotes._deadline = deadline
        quotes._total_timeout = total_timeout
    source_cm = (
        eff_client(cancelled=cancelled, deadline=deadline, total_timeout=total_timeout)
        if eff_client is _DEFAULT_BAOSTOCK
        else eff_client()
    )
    with source_cm as source:
        _report("calendar")
        _guard("calendar")
        days = source.trade_days(start, end)
        if not days:
            raise Refusal("market_calendar", f"No trading days between {start} and {end}")
        # Membership is sampled on each month's first trading day: when the requested window starts mid-month,
        # anchor the initial month to its true first trading day (when the source has calendar and constituent
        # coverage there) so mid-month windows agree with month-start snapshots without backfilling later changes
        # to the start of the month (CX-RA-16). If earlier coverage is unavailable, fall back to days[0] and
        # disclose the initial window anchor explicitly.
        asked = ([index] if index else []) + others
        later_months = [day for previous, day in zip(days, days[1:]) if day[:7] != previous[:7]]
        first_month_start = f"{days[0][:7]}-01"
        initial_sample_day = days[0]
        initial_anchor_kind = "month_first_trading_day"
        if asked and days[0] > first_month_start:
            _guard("calendar")
            month_days = source.trade_days(first_month_start, days[0])
            if month_days and month_days[0] < days[0]:
                initial_sample_day = month_days[0]
            else:
                preceding_weekdays = len(pd.bdate_range(first_month_start, days[0])) - (
                    1 if pd.Timestamp(days[0]).weekday() < 5 else 0
                )
                if preceding_weekdays >= 6:
                    initial_anchor_kind = "window_first_session_fallback"
        samples = sorted({initial_sample_day, *later_months})
        answers: dict[str, dict] = {code: {} for code in asked}
        carried: dict[str, int] = {}
        total, step = len(asked) * len(samples), 0
        for code in asked:
            _guard("membership")
            # An earlier snapshot's samples stand for this index once the latest of them, asked again, still agrees:
            # past membership is history, and a source that rewrote it is asked in full (§230).
            usable = _carried(source, code, (known or {}).get(code), samples)
            if code != index and usable:
                names = set(named).union(*answers[index].values()) if index else set(named)
                usable = usable if names <= usable["scope"] else None
            for day in samples:
                _report("membership", step, total)
                _guard("membership")
                step += 1
                if usable and day in usable["days"]:
                    answers[code][day] = usable["days"][day]
                    carried[code] = carried.get(code, 0) + 1
                else:
                    answers[code][day] = source.members(code, day)
        # If the source returned no constituents on the earlier month-start anchor (e.g. index launched mid-month),
        # never backfill days[0] membership to month-start; instead re-anchor cleanly at days[0] with explicit disclosure.
        if asked and initial_sample_day < days[0]:
            primary_codes = [index] if index else asked
            if all(not answers[code].get(initial_sample_day) for code in primary_codes):
                _guard("membership")
                fallback_answers = {code: source.members(code, days[0]) for code in asked}
                if any(fallback_answers[code] for code in primary_codes):
                    for code in asked:
                        answers[code].pop(initial_sample_day, None)
                        answers[code][days[0]] = fallback_answers[code]
                        if code in carried:
                            carried[code] = max(0, carried[code] - 1)
                            if carried[code] == 0:
                                carried.pop(code, None)
                    samples = sorted({days[0], *later_months})
                    initial_sample_day = days[0]
                    initial_anchor_kind = "window_first_session_fallback"
        members = answers[index] if index else {}
        universe = sorted(set(named).union(*members.values()))
        kept = {code: answers[code] for code in others}
        _guard("industries")
        industries = source.industries()
        frames, attributes, missing, factors, closes, incomplete, suspended, halts, actions, unknown = [], [], [], {}, {}, {}, {}, {}, {}, []
        ths_events_by_name: dict[str, list[tuple[str, float, float]]] = {}
        delisted_meta: dict[str, dict[str, Any]] = {}
        quality_notes: dict[str, int] = {
            "missing_or_malformed_tradestatus": 0,
            "missing_or_malformed_st": 0,
        }
        stock_basic_supported = callable(getattr(source, "stock_basic", None))
        # Names whose factors are not BaoStock's: from AKShare, from Tonghuashun's events, or none to be had.
        adjusted_by, unadjusted, unpriced_events = {"akshare": [], "tonghuashun": []}, [], []
        priced = {"tonghuashun": 0, "baostock": 0, "akshare": 0} if quotes is not None else {"baostock": 0, "akshare": 0}
        for step, name in enumerate(universe):
            _report("prices", step, len(universe))
            _guard("prices")
            rows = source.daily(name, start, end)
            bars = pd.DataFrame()
            states = pd.DataFrame()
            if not rows.empty:
                rows = rows.copy()
                for column in ("open", "high", "low", "close", "volume", "amount", "turn"):
                    if column in rows.columns:
                        rows[column] = pd.to_numeric(rows[column], errors="coerce")
                # Coerce and normalize optional extended BaoStock daily columns.
                present_extra_cols: list[str] = []
                for src_col, dst_col in DAILY_EXTRA_COLUMNS:
                    if src_col in rows.columns:
                        series = pd.to_numeric(rows[src_col], errors="coerce")
                        series = series.where(np.isfinite(series), np.nan)
                        rows[dst_col] = series
                        present_extra_cols.append(dst_col)
                states = rows.sort_values("date")
                # DF-01: Strict binary parsing for tradestatus and isST ('1'->True, '0'->False, else None fail-closed).
                raw_ts = states["tradestatus"].tolist() if "tradestatus" in states.columns else [None] * len(states)
                raw_st = states["isST"].tolist() if "isST" in states.columns else [None] * len(states)
                ts_flags = [_parse_baostock_binary_flag(val) for val in raw_ts]
                st_flags = [_parse_baostock_binary_flag(val) for val in raw_st]
                quality_notes["missing_or_malformed_tradestatus"] += sum(flag is None for flag in ts_flags)
                quality_notes["missing_or_malformed_st"] += sum(flag is None for flag in st_flags)
                # A confirmed suspended session ('0') is the exchange's fact, not a gap in the source;
                # missing/malformed tradestatus emits None so universe.select() fails closed (DF-01).
                halted = {day for day, flag in zip(states.date.tolist(), ts_flags) if flag is False}
                if halted:
                    suspended[name], halts[name] = len(halted), halted
                # Exchange pre-open suspension status is known before the 09:30 open; end-of-day zero volume is known
                # only at 15:00 close and must never be back-stamped to 00:00:00.
                attributes += _changes(name, "tradable", zip(states.date.tolist(), ts_flags), "00:00:00")
                attributes += _changes(name, "st", zip(states.date.tolist(), st_flags), "00:00:00")
                # Back-adjustment factors accumulate from listing: fetched before turnover-implied market_cap
                # so implied shares NEVER carry across a corporate-action/split boundary (RAQS-MARKET-CAP-FFILL-CORPORATE-ACTION).
                factors[name] = source.adjust_factors(name, LISTING, end)
                # Float market cap from turnover: liquid shares = volume / turnover rate, carried ONLY within the
                # same causal adjustment-factor regime; factor change with missing/zero turnover resets to None.
                if "turn" in states.columns:
                    import bisect

                    fac_events = sorted(
                        (str(ev[0])[:10], float(ev[1]))
                        for ev in (factors.get(name) or ())
                        if len(ev) >= 2 and np.isfinite(float(ev[1])) and float(ev[1]) > 0.0
                    )
                    fac_dates = [d for d, _ in fac_events]
                    fac_vals = [f for _, f in fac_events]
                    last_share: float | None = None
                    last_fac: float | None = None
                    mcap_active = False
                    for row in states.itertuples():
                        day_s = str(row.date)[:10]
                        pos_f = bisect.bisect_right(fac_dates, day_s) - 1
                        cur_fac = fac_vals[pos_f] if pos_f >= 0 else 1.0
                        if last_fac is not None and abs(cur_fac - last_fac) > 1e-9:
                            last_share = None
                        last_fac = cur_fac
                        turn_v = float(row.turn) if np.isfinite(row.turn) else np.nan
                        vol_v = float(row.volume) if np.isfinite(row.volume) else np.nan
                        close_v = float(row.close) if np.isfinite(row.close) else np.nan
                        if np.isfinite(turn_v) and turn_v > 0.0 and np.isfinite(vol_v) and vol_v > 0.0:
                            last_share = vol_v * 100.0 / turn_v
                        if last_share is not None and np.isfinite(last_share) and last_share > 0.0 and np.isfinite(close_v) and close_v > 0.0:
                            attributes.append(_record(name, "market_cap", float(last_share * close_v), row.date, "15:00:00"))
                            mcap_active = True
                        elif mcap_active:
                            # Explicitly clear carried-forward market_cap when factor changed with zero/missing turnover.
                            attributes.append(_record(name, "market_cap", None, row.date, "15:00:00"))
                            mcap_active = False
                keep_cols = ["date", "open", "high", "low", "close", "volume", *present_extra_cols]
                bars = states[(states[["open", "high", "low", "close"]] > 0).all(axis=1)][keep_cols]
                if quotes is not None:
                    closes[name] = dict(zip(states.date, states.close))
                if minutes:
                    closes[name] = dict(zip(states.date, states.close))
                    intraday = source.minutes(name, start, end, frequency)
                    bars = minute_bars(intraday, minutes) if not intraday.empty else pd.DataFrame()
            by = "baostock"
            if quotes is not None:
                # A month before the period gives the close before an ex-date on its first days.
                own = quotes.history(name, (pd.Timestamp(start) - pd.Timedelta(days=31)).date().isoformat(), end)
                own = own[(own[["open", "high", "low", "close"]] > 0).all(axis=1)]
                if not own.empty:
                    # Its events check BaoStock's factors: the step each implies on its ex-date in the period.
                    ev_list = quotes.events(name, end)
                    ths_events_by_name[name] = ev_list
                    derived, unpriced = back_factors(own.set_index("date").close, ev_list)
                    unpriced = [day for day in unpriced if start <= day <= end]
                    if name in factors:
                        actions[name] = (derived, unpriced)
                    else:
                        # BaoStock has no rows for it: its own events adjust it, and nothing checks them.
                        factors[name] = derived
                        adjusted_by["tonghuashun"].append(name)
                        unpriced_events += [{"instrument": name, "date": day} for day in unpriced]
                    ths_bars = own[own.date >= start].copy()
                    # Preserve BaoStock daily extra columns (turn, pct_chg, etc.) absent from THS bars (pit-engine-guard).
                    if not states.empty:
                        missing_extras = [c for c in DAILY_EXTRA_CANONICAL if c in states.columns and c not in ths_bars.columns]
                        if missing_extras:
                            ths_bars = ths_bars.merge(
                                states[["date", *missing_extras]].drop_duplicates(subset=["date"], keep="last"),
                                on="date",
                                how="left",
                            )
                    bars, by = ths_bars, "tonghuashun"
                else:
                    # BaoStock's own bars stand in, and are no check on themselves.
                    closes.pop(name, None)
                    unknown.append(name)
            if bars.empty and minutes:
                # Daily bars from another source are no substitute for minute bars.
                missing.append(name)
                continue
            if bars.empty:
                bars = _call_fallback(name, start, end)
                if bars.empty:
                    missing.append(name)
                    continue
                by = "akshare"
                try:
                    # Only what was known by the period's end, as BaoStock's are asked for.
                    factors[name] = [event for event in _call_fallback_factors(name) if event[0] <= end]
                    adjusted_by["akshare"].append(name)
                except Refusal as refused:
                    if refused.code in {"cancelled", "market_data_timeout"}:
                        raise
                    unadjusted.append(name)
                except Exception:
                    # A source outage leaves the name as traded, said so, rather than failing the whole download.
                    unadjusted.append(name)
            priced[by] += 1
            extra_bar_cols = [c for c in (("amount",) if minutes else DAILY_EXTRA_CANONICAL) if c in bars.columns]
            bars = bars.assign(instrument=name)[
                ["date", "instrument", "open", "high", "low", "close", "volume", *(["available_at"] if minutes else []), *extra_bar_cols]
            ]
            for extra_c in extra_bar_cols:
                col_num = pd.to_numeric(bars[extra_c], errors="coerce")
                bars[extra_c] = col_num.where(np.isfinite(col_num), np.nan)
            # A bar a source left incomplete (a missing price or volume) is left out and counted, not guessed.
            values = bars[["open", "high", "low", "close", "volume"]].apply(pd.to_numeric, errors="coerce")
            complete = np.isfinite(values.to_numpy(dtype=float)).all(axis=1)
            if not complete.all():
                gaps = int((~complete & ~bars.date.isin(halts.get(name, set()))).sum())
                if gaps:
                    incomplete[name] = gaps
                bars = bars[complete]
            if bars.empty:
                missing.append(name)
                continue
            frames.append(bars)
            # Q-DELIST-01: Per-stock PIT delisting metadata via `query_stock_basic(code=...)` (never parameterless).
            if stock_basic_supported:
                try:
                    _guard("stock_basic")
                    basic = source.stock_basic(name)
                except Refusal as refused:
                    if refused.code in {"cancelled", "market_data_timeout"}:
                        raise
                    basic = None
                except Exception:  # noqa: BLE001 - single-stock metadata glitch must not abort the entire snapshot
                    basic = None
                if isinstance(basic, dict):
                    out_date = str(basic.get("outDate") or "").strip()[:10]
                    if len(out_date) == 10 and out_date[4] == "-" and out_date[7] == "-" and out_date <= end:
                        bar_dates = sorted(str(d)[:10] for d in bars["date"].unique())
                        has_bar_on_out = out_date in bar_dates
                        delist_stamp_time = "15:00:00" if has_bar_on_out else "00:00:00"
                        eff_day = out_date if out_date >= days[0] else days[0]
                        if eff_day > days[0]:
                            attributes.append(_record(name, "delisted", False, days[0], "00:00:00"))
                        attributes.append(_record(name, "delisted", True, eff_day, delist_stamp_time))
                        prior_bars = bars[bars["date"].astype(str).str[:10] <= out_date].sort_values("date")
                        liq_px: float | None = None
                        if not prior_bars.empty:
                            raw_close = float(prior_bars["close"].iloc[-1])
                            if np.isfinite(raw_close) and raw_close > 0:
                                liq_px = raw_close
                                attributes.append(_record(name, "liquidation_price", liq_px, eff_day, delist_stamp_time))
                        delisted_meta[name] = {
                            "out_date": out_date,
                            "effective_date": eff_day,
                            "liquidation_price": liq_px,
                            "status": str(basic.get("status") or ""),
                        }
            # Current CSRC industry is descriptive only and must NEVER be back-stamped into historical bitemporal
            # attributes at days[0]; it is preserved in source_meta["current_classifications"].
        for name in universe:
            states = [(day, name in members[day]) for day in samples] if index else []
            attributes += _changes(name, "member", states, "00:00:00")
            for code, sampled in kept.items():
                attributes += _changes(name, f"member_{code}", [(day, name in sampled[day]) for day in samples], "00:00:00")
        if not frames:
            raise Refusal("market_empty", "No source returned prices for this universe and period")
        frame = pd.concat(frames, ignore_index=True)
        _report("cross_check")
        _guard("cross_check")
        if minutes:
            agreement = _session_check(frame, closes)
        else:
            frame["date"] = pd.to_datetime(frame.date).dt.strftime("%Y-%m-%d")
            agreement = (
                _session_check(frame, closes) | {"corporate_actions": _actions_check(factors, actions, start, end)}
                if quotes is not None
                else _cross_check(
                    frame,
                    [name for name in universe if name in factors and name not in adjusted_by["akshare"]][:cross_check],
                    start,
                    end,
                    _call_fallback,
                    cancelled=cancelled,
                    deadline=deadline,
                    total_timeout=total_timeout,
                )
            )
        # Optional BaoStock 8-table fundamentals, THS 3-statement restatement &
        # trailing-1y event pulses, and causal intraday microstructure daily features.
        fund_prov: dict[str, dict[str, Any]] = {}
        val_col_pit: dict[str, dict[str, Any]] = {}
        intraday_col_pit: dict[str, dict[str, Any]] = {}
        fund_summary: dict[str, Any] | None = None
        ths_stmt_cross_check: dict[str, Any] | None = None
        staging_summary: dict[str, Any] | None = None
        staging_cache = None
        if staging_root is not None and (
            include_fundamentals or include_ths_statements or include_ths_events or include_intraday_features
        ):
            from raqs.ths_pit import FetchStagingCache

            staging_secrets = [quotes._key] if isinstance(quotes, Tonghuashun) and getattr(quotes, "_key", None) else None
            staging_cache = FetchStagingCache(
                Path(staging_root),
                {
                    "start": start,
                    "end": end,
                    "index": index,
                    "symbols": named,
                    "frequency": frequency,
                    "source": "ths-market" if quotes is not None else "a-share-market",
                    "include_fundamentals": include_fundamentals,
                    "include_ths_statements": include_ths_statements,
                    "include_ths_events": include_ths_events,
                    "include_intraday_features": include_intraday_features,
                    **({"intraday_minutes": int(intraday_minutes)} if include_intraday_features else {}),
                },
                secret_values=staging_secrets,
            )

        cal_days_extended: list[str] | None = None
        if include_fundamentals or include_ths_statements or include_ths_events:
            start_ts = pd.Timestamp(start)
            end_ts = pd.Timestamp(end)
            fund_start_year = start_ts.year - max(1, int(fundamental_lookback_years))
            cal_start = f"{fund_start_year}-01-01"
            cal_end = (end_ts + pd.Timedelta(days=30)).date().isoformat()
            _guard("calendar")
            cal_days_extended = source.trade_days(cal_start, cal_end) or list(days)

        fund_base: list[dict[str, Any]] = []
        ths_stmt_records: list[dict[str, Any]] = []
        if include_fundamentals:
            from raqs.fundamentals import (
                build_split_factors_from_baostock,
                build_split_factors_from_ths,
                derive_causal_fundamentals,
                merge_incremental_fundamental_rows,
                normalize_baostock_fundamentals,
                normalize_instrument_code,
                project_daily_pit_valuations,
            )

            _report("fundamentals")
            _guard("fundamentals")
            priced_set = sorted(frame.instrument.unique())
            start_ts = pd.Timestamp(start)
            end_ts = pd.Timestamp(end)
            fund_start_year = start_ts.year - max(1, int(fundamental_lookback_years))
            end_quarter = (end_ts.month - 1) // 3 + 1
            all_quarters = [
                (yr, q)
                for yr in range(fund_start_year, end_ts.year + 1)
                for q in (1, 2, 3, 4)
                if (yr, q) <= (end_ts.year, end_quarter)
            ]

            prior_insts: set[str] = set()
            if prior_fundamentals:
                for rows_obj in prior_fundamentals.values():
                    if isinstance(rows_obj, pd.DataFrame) and not rows_obj.empty:
                        code_col = "code" if "code" in rows_obj.columns else ("instrument" if "instrument" in rows_obj.columns else None)
                        if code_col:
                            for raw_c in rows_obj[code_col].tolist():
                                norm_c = normalize_instrument_code(raw_c)
                                if norm_c:
                                    prior_insts.add(norm_c)
                    elif isinstance(rows_obj, Iterable):
                        for item in rows_obj:
                            if isinstance(item, dict):
                                norm_c = normalize_instrument_code(item.get("code") or item.get("instrument"))
                                if norm_c:
                                    prior_insts.add(norm_c)

            if prior_fundamentals:
                ref_ts = pd.Timestamp(prior_end) if prior_end else start_ts
                ref_q_index = ref_ts.year * 4 + ((ref_ts.month - 1) // 3)
                overlap_start_q_index = ref_q_index - max(1, int(overlap_quarters))
                overlap_quarter_list = [
                    (yr, q) for yr, q in all_quarters if (yr * 4 + (q - 1)) >= overlap_start_q_index
                ]
                overlap_event_start = (ref_ts - pd.Timedelta(days=max(1, int(overlap_days)))).date().isoformat()
            else:
                overlap_quarter_list = all_quarters
                overlap_event_start = f"{fund_start_year}-01-01"

            quarterly_methods = ("profit", "growth", "operation", "balance", "cash_flow", "dupont")
            event_methods = ("performance_express", "forecast")
            fetched_tables: dict[str, list[dict[str, Any]]] = {
                t: [] for t in (*quarterly_methods, *event_methods)
            }
            full_event_start = f"{fund_start_year}-01-01"

            for f_step, name in enumerate(priced_set):
                _report("fundamentals", f_step, len(priced_set))
                _guard("fundamentals")
                is_incremental = bool(prior_fundamentals) and (name in prior_insts)
                q_targets = overlap_quarter_list if is_incremental else all_quarters
                ev_start = overlap_event_start if is_incremental else full_event_start
                for m_name in quarterly_methods:
                    fn = getattr(source, m_name, None)
                    if not callable(fn):
                        continue
                    for yr, q in q_targets:
                        _guard("fundamentals")
                        tbl_df = fn(name, yr, q)
                        if isinstance(tbl_df, pd.DataFrame) and not tbl_df.empty:
                            fetched_tables[m_name].extend(tbl_df.to_dict("records"))
                for m_name in event_methods:
                    fn = getattr(source, m_name, None)
                    if not callable(fn):
                        continue
                    _guard("fundamentals")
                    tbl_df = fn(name, ev_start, end)
                    if isinstance(tbl_df, pd.DataFrame) and not tbl_df.empty:
                        fetched_tables[m_name].extend(tbl_df.to_dict("records"))

            merged_tables = (
                merge_incremental_fundamental_rows(prior_fundamentals, fetched_tables, quality_notes_out=quality_notes)
                if prior_fundamentals
                else merge_incremental_fundamental_rows(None, fetched_tables, quality_notes_out=quality_notes)
            )
            if raw_tables_out is not None:
                raw_tables_out.clear()
                raw_tables_out.update(merged_tables)

            fund_base, fund_notes = normalize_baostock_fundamentals(
                merged_tables,
                trading_dates=cal_days_extended or list(days),
                region="cn",
                require_calendar_cover=require_calendar_cover,
                snapshot_end=end,
            )
            for k_note, v_note in fund_notes.items():
                quality_notes[k_note] = quality_notes.get(k_note, 0) + int(v_note)

        if include_ths_statements and quotes is not None:
            from raqs.ths_pit import normalize_ths_statements

            _report("ths_statements")
            _guard("ths_statements")
            priced_set = sorted(frame.instrument.unique())
            stmt_start = f"{pd.Timestamp(start).year - max(1, int(fundamental_lookback_years))}-01-01"
            raw_ths_stmts: dict[str, list[dict[str, Any]]] = {"income": [], "balance": [], "cash_flow": []}
            stmt_methods = (
                ("income", "income_statements"),
                ("balance", "balance_sheets"),
                ("cash_flow", "cash_flow_statements"),
            )
            for s_step, name in enumerate(priced_set):
                _report("ths_statements", s_step, len(priced_set))
                _guard("ths_statements")
                for kind, m_name in stmt_methods:
                    fn = getattr(quotes, m_name, None)
                    if not callable(fn):
                        continue
                    unit_key = f"{name}_{stmt_start}_{end}"
                    cached = staging_cache.load(f"ths_{kind}", unit_key) if staging_cache is not None else None
                    if cached is not None:
                        rows_k = cached
                    else:
                        rows_k = fn(name, stmt_start, end)
                        if staging_cache is not None and rows_k:
                            staging_cache.save(f"ths_{kind}", unit_key, rows_k)
                    raw_ths_stmts[kind].extend(rows_k)
            ths_stmt_records, ths_stmt_prov, ths_stmt_cross_check, ths_stmt_notes = normalize_ths_statements(
                raw_ths_stmts,
                trading_dates=cal_days_extended or list(days),
                baostock_base_records=fund_base,
                require_calendar_cover=require_calendar_cover,
                snapshot_end=end,
            )
            for k_note, v_note in ths_stmt_notes.items():
                quality_notes[k_note] = quality_notes.get(k_note, 0) + int(v_note)
            fund_prov.update(ths_stmt_prov)

        if include_fundamentals or include_ths_statements:
            from raqs.fundamentals import (
                build_split_factors_from_baostock,
                build_split_factors_from_ths,
                derive_causal_fundamentals,
                project_daily_pit_valuations,
            )

            combined_base = fund_base + ths_stmt_records
            fund_derived, derived_prov = derive_causal_fundamentals(combined_base)
            fund_prov.update(derived_prov)
            attributes.extend(combined_base)
            attributes.extend(fund_derived)

            # FD-R2-P1-01 / P2-02 / FD-R2-Q-CASH-DIV-SHARE-INFLATION: Project the 9 dense daily PIT valuations
            # onto `panel.csv` (`frame`) using PURE stock-split/bonus factors (NEVER total-return `backAdjustFactor`).
            if not minutes and combined_base:
                priced_set = sorted(frame.instrument.unique())
                split_start_yr = pd.Timestamp(start).year - max(1, int(fundamental_lookback_years))
                split_end_yr = pd.Timestamp(end).year
                split_factors: dict[str, list[list]] = {}
                dividends_fn = getattr(source, "dividends", None)
                for name in priced_set:
                    div_rows: list[dict[str, Any]] = []
                    if callable(dividends_fn):
                        for yr in range(split_start_yr, split_end_yr + 1):
                            _guard("dividends")
                            df_div = dividends_fn(name, yr)
                            if isinstance(df_div, pd.DataFrame) and not df_div.empty:
                                div_rows.extend(df_div.to_dict("records"))
                    sp = build_split_factors_from_baostock(div_rows, through=end)
                    if not sp and name in ths_events_by_name:
                        sp = build_split_factors_from_ths(ths_events_by_name[name])
                    if sp:
                        split_factors[name] = sp
                frame, val_col_pit = project_daily_pit_valuations(
                    frame,
                    combined_base + fund_derived,
                    split_factors=split_factors,
                    region="cn",
                )
            fund_summary = {
                **({"tables": {k: len(v) for k, v in merged_tables.items()}} if include_fundamentals else {}),
                "base_records": len(fund_base),
                "ths_restatement_records": len(ths_stmt_records),
                "derived_records": len(fund_derived),
                "fields": sorted(fund_prov.keys()),
                "panel_valuation_columns": sorted(val_col_pit.keys()),
                "incremental_merged": bool(prior_fundamentals),
            }

        if include_ths_events and quotes is not None:
            from raqs.ths_pit import normalize_ths_event_pulses

            _report("ths_events")
            _guard("ths_events")
            lhb_by_day, pools_by_day, clamped_days = fetch_ths_events_range(
                quotes,
                days,
                staging=staging_cache,
                quality_notes=quality_notes,
            )
            ev_records, ev_prov, ev_notes = normalize_ths_event_pulses(
                lhb_by_day,
                pools_by_day,
                trading_dates=cal_days_extended or list(days),
                universe=sorted(frame.instrument.unique()),
                require_calendar_cover=require_calendar_cover,
                horizon_clamped_days=clamped_days,
                snapshot_end=end,
            )
            for k_note, v_note in ev_notes.items():
                if k_note != "ths_event_horizon_clamped_days":
                    quality_notes[k_note] = quality_notes.get(k_note, 0) + int(v_note)
            attributes.extend(ev_records)
            fund_prov.update(ev_prov)

        if include_intraday_features and not minutes:
            from raqs.intraday_features import attach_intraday_features

            _report("intraday_features")
            _guard("intraday_features")
            intra_m = int(intraday_minutes)
            intra_frames: list[pd.DataFrame] = []
            priced_set = sorted(frame.instrument.unique())
            minutes_fn = getattr(source, "minutes", None)
            if callable(minutes_fn):
                for i_step, name in enumerate(priced_set):
                    _report("intraday_features", i_step, len(priced_set))
                    _guard("intraday_features")
                    raw_min = minutes_fn(name, start, end, str(intra_m))
                    if isinstance(raw_min, pd.DataFrame) and not raw_min.empty:
                        mbars = minute_bars(raw_min, intra_m)
                        if not mbars.empty:
                            intra_frames.append(mbars.assign(instrument=name))
            min_all = pd.concat(intra_frames, ignore_index=True) if intra_frames else pd.DataFrame()
            frame, intraday_col_pit = attach_intraday_features(frame, min_all, minutes=intra_m)

        if staging_cache is not None:
            staging_summary = staging_cache.summary()
        version = source.version
    by = "Tonghuashun + BaoStock" if quotes is not None else f"BaoStock{'' if minutes else ' + AKShare'}"
    priced_names = sorted(frame.instrument.unique())
    # Attributes describe only what the snapshot prices.
    attributes = [record for record in attributes if record["instrument"] in set(priced_names)]
    rights = f"; {len(unpriced_events)} rights issue{'s' if len(unpriced_events) != 1 else ''} among them {'have' if len(unpriced_events) != 1 else 'has'} no amount and {'are' if len(unpriced_events) != 1 else 'is'} not adjusted" if unpriced_events else ""
    retrieved_at = pd.Timestamp.now(tz="UTC").isoformat()
    current_industries = {name: industries[name] for name in priced_names if name in industries}
    has_membership = bool(index or others)
    if has_membership:
        if initial_anchor_kind == "window_first_session_fallback":
            membership_sampling = f"first trading day of each month (initial period anchored at {initial_sample_day} due to source coverage)"
            member_cadence = "monthly_first_trading_day_with_initial_window_anchor"
        else:
            membership_sampling = "first trading day of each month"
            member_cadence = "monthly_first_trading_day"
        membership_anchor = {
            "kind": initial_anchor_kind,
            "sample_date": initial_sample_day,
            "window_start": days[0],
            "month_start": first_month_start,
        }
    else:
        membership_sampling = None
        member_cadence = None
        membership_anchor = None
    extra_panel_cols_present = [col for col in DAILY_EXTRA_CANONICAL if col in frame.columns]
    column_pit = {
        **{col: dict(DAILY_COLUMN_PIT[col]) for col in extra_panel_cols_present if col in DAILY_COLUMN_PIT},
        **{col: dict(meta_c) for col, meta_c in val_col_pit.items() if col in frame.columns},
        **{col: dict(meta_c) for col, meta_c in intraday_col_pit.items() if col in frame.columns},
    }
    has_provider_raw_valuation = any(col in extra_panel_cols_present for col in ("pe_ttm", "pb_mrq", "ps_ttm", "pcf_ncf_ttm"))
    nonzero_quality_notes = {k: v for k, v in quality_notes.items() if v > 0}
    source_meta = {
        "name": f"A-share {f'{minutes}-minute' if minutes else 'daily'} ({index_name(index) if index else 'named symbols'}) · {by}",
        "kind": "public",
        "sources": {
            "prices": priced,
            "attributes": "BaoStock",
            "cross_check": "BaoStock daily closes" if minutes or quotes is not None else "AKShare (Tencent history)",
            **({"corporate_actions": "BaoStock, checked against Tonghuashun's dividend and bonus events"} if quotes is not None else {}),
            **(
                {
                    "fundamentals": (
                        "BaoStock (8 quarterly/express/forecast tables) + Tonghuashun 3-statement restatement layer"
                        if (include_fundamentals and include_ths_statements)
                        else (
                            "BaoStock (8 quarterly/express/forecast tables)"
                            if include_fundamentals
                            else "Tonghuashun 3-statement restatement layer"
                        )
                    )
                }
                if (include_fundamentals or include_ths_statements)
                else {}
            ),
            **({"event_pulses": "Tonghuashun (trailing-1y Dragon-Tiger List & Limit-Up/Down/Break pools)"} if include_ths_events else {}),
            **({"intraday_features": f"BaoStock {int(intraday_minutes)}-minute causal microstructure aggregator (8 features)"} if include_intraday_features else {}),
        },
        **({"clock": MarketClock(timeframe="minute", compression=minutes).model_dump(mode="json")} if minutes else {}),
        "library_versions": {"baostock": version, **({"tonghuashun": quotes.version} if quotes is not None else {})},
        "retrieved_at": retrieved_at,
        # What was asked for, so the same specification can be downloaded again later.
        "request": {
            "start": start,
            "end": end,
            "index": index,
            "symbols": named,
            "frequency": frequency,
            **({"memberships": others} if others else {}),
            **({"source": "ths-market"} if quotes is not None else {}),
            **({"include_fundamentals": True} if include_fundamentals else {}),
            **({"include_ths_statements": True} if include_ths_statements else {}),
            **({"include_ths_events": True} if include_ths_events else {}),
            **({"include_intraday_features": True, "intraday_minutes": int(intraday_minutes)} if include_intraday_features else {}),
        },
        "adjustment": "raw",
        "corporate_actions": "back-adjustment factors from listing, applied when the data is read",
        "adjustment_factors": {name: factors[name] for name in priced_names if factors.get(name)},
        **({"unadjusted_instruments": sorted(set(unadjusted) & set(priced_names))} if set(unadjusted) & set(priced_names) else {}),
        "volume_unit": "shares",
        **({"column_pit": column_pit} if column_pit else {}),
        "point_in_time_universe": bool(index),
        **({"current_classifications": {"industry": current_industries}} if current_industries else {}),
        "index": index,
        "index_name": index_name(index),
        "membership_sampling": membership_sampling,
        **({"membership_initial_anchor": membership_anchor} if membership_anchor is not None else {}),
        **({"membership_carried": {code: {"samples": count, "of": len(samples)} for code, count in carried.items()}} if carried else {}),
        **({"memberships": {code: index_name(code) for code in others}} if others else {}),
        "cross_check": agreement,
        "missing_instruments": missing,
        "incomplete_bars": incomplete,
        # Sessions each stock did not trade (BaoStock pre-open tradestatus): no bar, by the exchange's record.
        "suspended_sessions": suspended,
        **({"delisted_instruments": delisted_meta} if delisted_meta else {}),
        **({"quality_notes": nonzero_quality_notes} if nonzero_quality_notes else {}),
        **({"fundamental_summary": fund_summary} if fund_summary is not None else {}),
        **({"ths_statements_cross_check": ths_stmt_cross_check} if ths_stmt_cross_check is not None else {}),
        **({"staging": staging_summary} if staging_summary is not None else {}),
        "limitations": [
            "Stored prices are as traded; studies read them back-adjusted for dividends and splits, trading in raw lots",
            "Industry is the current CSRC classification applied to the whole period, not point-in-time",
            "Market cap is float market cap implied by turnover (volume / turnover rate × close)",
            *(["Daily provider valuation ratios (pe_ttm, pb_mrq, ps_ttm, pcf_ncf_ttm) are provider_raw pit_proxy values that may reflect upstream restatements; prefer RAQS PIT formula valuations (*_pit) for strict zero-restatement studies"] if has_provider_raw_valuation else []),
            *([f"{len(delisted_meta)} delisted stock{'s' if len(delisted_meta) != 1 else ''} identified via per-stock BaoStock outDate; liquidation_price uses the final observed trading session close as a proxy"] if delisted_meta else []),
            *(["Index membership is sampled monthly; a mid-month change takes effect at the next month"] if index else ["Named symbols, not a historical universe: survivorship bias is possible"]),
            *([f"Window starts mid-month ({days[0]}); initial month membership is anchored at the month's first trading day ({initial_sample_day}) so mid-month windows agree with month-start snapshots"] if has_membership and initial_anchor_kind == "month_first_trading_day" and initial_sample_day < days[0] else []),
            *([f"Initial month membership was anchored at the window's first observed session ({initial_sample_day}) because earlier month-start coverage was unavailable"] if has_membership and initial_anchor_kind == "window_first_session_fallback" else []),
            *([f"{', '.join(index_name(code) for code in others)} membership of these stocks is kept as well, sampled monthly the same way"] if others else []),
            *([f"Membership samples of earlier months ({', '.join(f'{index_name(code)} {count} of {len(samples)}' for code, count in carried.items())}) are the earlier snapshot's: its latest sample of each, asked again, agreed"] if carried else []),
            *([f"{sum(incomplete.values())} bars the sources left incomplete (a missing price or volume) were left out, across {len(incomplete)} stocks"] if incomplete else []),
            *([f"{sum(suspended.values())} sessions on which {len(suspended)} stocks did not trade (suspended, by the exchange's status) have no bar; the attribute tradable records each span"] if suspended else []),
            *([f"Tonghuashun has no bars for {len(unknown)} stock{'' if len(unknown) == 1 else 's'} ({', '.join(unknown[:8])}{', …' if len(unknown) > 8 else ''}), delisted ones among them; their bars are BaoStock's or AKShare's"] if unknown else []),
            *(["Adjustment factors are BaoStock's; Tonghuashun's dividend and bonus events check them on each ex-date in the period, and a rights issue, which Tonghuashun gives no amount for, is listed as unchecked"] if quotes is not None else []),
            *([f"BaoStock has no rows for {_names(adjusted_by['akshare'])}: priced by AKShare, they take AKShare's (Sina's) adjustment factors"] if adjusted_by["akshare"] else []),
            *([f"BaoStock has no rows for {_names(adjusted_by['tonghuashun'])}: priced by Tonghuashun, they take factors derived from its own dividend and bonus events, which nothing checks{rights}"] if adjusted_by["tonghuashun"] else []),
            *([f"No source gave adjustment factors for {_names(sorted(set(unadjusted) & set(priced_names)))}: their prices are as traded, so a dividend or split inside the period reads as a price move"] if set(unadjusted) & set(priced_names) else []),
            f"{'Sources' if quotes is not None else 'Free public sources'}: coverage gaps and revisions are possible; check the cross-check before trusting a result",
            *(["Minute bars cover recent years only; a name or period the source lacks is listed as missing", "Trading status, ST, membership and market cap are daily: a midday suspension is not visible"] if minutes else []),
        ],
    }
    member_prov = (
        {
            "pit_grade": "sampled_periodic",
            "pit_eligible": True,
            "cadence": member_cadence,
            "initial_anchor": initial_anchor_kind,
            "initial_sample_date": initial_sample_day,
            **({"window_start": days[0]} if initial_sample_day != days[0] else {}),
            "source": "baostock",
        }
        if has_membership
        else None
    )
    attributes_meta = {
        "name": "BaoStock trading status, ST, membership, turnover-implied float market cap" + (" and PIT fundamentals" if include_fundamentals else ""),
        "kind": "public",
        "market_cap_unit": "CNY",
        "market_cap_basis": "float shares implied by turnover times close",
        "industry_classification": "CSRC (current, descriptive only)",
        "field_provenance": {
            **({"member": dict(member_prov)} if index and member_prov else {}),
            **({f"member_{code}": dict(member_prov) for code in others} if member_prov else {}),
            "tradable": {"pit_grade": "pit_verified", "pit_eligible": True, "basis": "exchange_preopen_tradestatus", "source": "baostock", "unit": "boolean", "currency": "none", "missing_policy": "fail_closed_none", "formula_version": "provider_raw_v1"},
            "st": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "baostock", "unit": "boolean", "currency": "none", "missing_policy": "fail_closed_none", "formula_version": "provider_raw_v1"},
            "market_cap": {"pit_grade": "pit_proxy", "pit_eligible": True, "basis": "turnover_implied_float_at_1500", "source": "baostock", "unit": "CNY_yuan", "currency": "CNY", "missing_policy": "ffill_within_same_adjustment_factor", "formula_version": "turnover_implied_float_v1"},
            **(
                {
                    "delisted": {"pit_grade": "pit_verified", "pit_eligible": True, "basis": "baostock_stock_basic_outDate", "source": "baostock", "unit": "boolean", "currency": "none", "missing_policy": "fail_closed_none", "formula_version": "provider_raw_v1"},
                    "liquidation_price": {"pit_grade": "pit_proxy", "pit_eligible": True, "basis": "final_trading_session_close_proxy", "source": "baostock", "unit": "CNY_per_share", "currency": "CNY", "missing_policy": "nan_allowed_no_ffill", "formula_version": "provider_raw_v1"},
                }
                if delisted_meta
                else {}
            ),
            **fund_prov,
            "industry": {"pit_grade": "current_only", "pit_eligible": False, "as_of": retrieved_at, "classification": "CSRC", "descriptive_only": True},
        },
    }
    return frame, source_meta, pd.DataFrame(attributes), attributes_meta


def _names(names: list[str]) -> str:
    """A count of stocks with the first few named."""
    return f"{len(names)} stock{'' if len(names) == 1 else 's'} ({', '.join(names[:8])}{', …' if len(names) > 8 else ''})"


def _cross_check(
    frame: pd.DataFrame,
    names: list[str],
    start: str,
    end: str,
    fallback,
    *,
    cancelled: Callable[[], bool] | None = None,
    deadline: float | None = None,
    total_timeout: float | None = None,
) -> dict:
    """How often AKShare's closes agree with BaoStock's on the same days, for a sample of instruments."""
    checked, compared, agreeing, worst = [], 0, 0, []
    for name in names:
        _raise_if_aborted(cancelled, deadline, stage="cross_check", total_timeout=total_timeout)
        try:
            other = fallback(name, start, end)
        except Refusal as refused:
            if refused.code in {"cancelled", "market_data_timeout"}:
                raise
            continue
        except Exception:  # noqa: BLE001 - an unreachable second source leaves the check unperformed, not the data wrong
            continue
        if other.empty:
            continue
        other = other.assign(date=pd.to_datetime(other.date).dt.strftime("%Y-%m-%d"))
        joined = frame[frame.instrument == name][["date", "close"]].merge(other[["date", "close"]], on="date", suffixes=("", "_other"))
        if joined.empty:
            continue
        difference = (joined.close / joined.close_other - 1).abs()
        compared += len(joined)
        agreeing += int((difference <= AGREEMENT_TOLERANCE).sum())
        checked.append(name)
        worst.append((name, float(difference.max())))
    return {
        "instruments_checked": len(checked),
        "days_compared": compared,
        "agreement": (agreeing / compared) if compared else None,
        "tolerance": AGREEMENT_TOLERANCE,
        "largest_differences": sorted(worst, key=lambda item: -item[1])[:5],
    }


def refresh_spec(meta: dict) -> dict:
    """The download specification of a snapshot: as recorded, or rebuilt from its manifest for snapshots downloaded
    before the request was recorded (its first day, its index or its instruments, its bar length)."""
    source = meta["source"]
    if source.get("kind") == "simulated":
        raise Refusal("data_refresh", "Simulated data has nothing newer; generate a new example instead")
    if source.get("derived") or source.get("derived_from"):
        raise Refusal(
            "data_refresh",
            "This dataset adds a custom factor or a resampling to a base dataset; bring the base dataset up to date, and the platform computes its custom factors again on it",
        )
    if source.get("request"):
        return dict(source["request"])
    if "retrieved_at" not in source or "membership_sampling" not in source:
        raise Refusal("data_refresh", "Only market data downloaded here can be brought up to date")
    clock = source.get("clock") or {}
    return {
        "start": meta["start"][:10],
        "end": meta["end"][:10],
        "index": source.get("index"),
        "symbols": [] if source.get("index") else meta["instruments"],
        "frequency": str(clock["compression"]) if clock.get("timeframe") == "minute" else "day",
    }


def continuity(before: pd.DataFrame, after: pd.DataFrame) -> dict:
    """Where a newer download disagrees with the earlier snapshot on the bars both cover: free sources revise history,
    and a refreshed snapshot says so rather than hiding it. Both are raw prices, as traded."""
    left = before.assign(stamp=pd.to_datetime(before.date))[["stamp", "instrument", "close"]]
    right = after.assign(stamp=pd.to_datetime(after.date))[["stamp", "instrument", "close"]]
    joined = left.merge(right, on=["stamp", "instrument"], how="left", suffixes=("", "_after"))
    both = joined.dropna(subset=["close_after"])
    change = (both.close_after / both.close - 1).abs()
    changed = both.assign(change=change)[change > AGREEMENT_TOLERANCE].sort_values("change", ascending=False)
    return {
        "compared": int(len(both)),
        "differ": int(len(changed)),
        "missing": int(joined.close_after.isna().sum()),
        "tolerance": AGREEMENT_TOLERANCE,
        "examples": [
            {"date": row.stamp.isoformat()[: 10 if row.stamp == row.stamp.normalize() else 19], "instrument": row.instrument, "before": float(row.close), "after": float(row.close_after)}
            for row in changed.head(5).itertuples()
        ],
    }


def refresh_market(
    datasets,
    key: str,
    end: str | None = None,
    *,
    fetch=None,
    secrets: dict | None = None,
    cancelled: Callable[[], bool] | None = None,
    timeout_seconds: float | None = None,
    max_visible_end: str | None = None,
) -> dict:
    """The same specification as `key` brought up to `end` (today by default): downloaded again from its first day, so
    adjustment factors and index membership agree across the whole history, and registered as a new snapshot that names
    `key` as its previous one, with where the bars both cover differ. A Tonghuashun snapshot is refreshed from
    Tonghuashun, with the key Studio sent for this call."""
    meta = datasets.metadata(key)
    spec = refresh_spec(meta)
    end = end or pd.Timestamp.now(tz="Asia/Shanghai").date().isoformat()
    if end <= meta["end"][:10]:
        reported_end = (
            min(meta["end"][:10], str(max_visible_end)[:10])
            if max_visible_end is not None
            else meta["end"][:10]
        )
        raise Refusal("data_current", f"The data already runs to {reported_end}")
    prices = price_source(spec.get("source"), secrets)
    # Past months' membership is history: the earlier snapshot's samples are carried, the latest of each asked again (§230).
    others = sorted(set(spec.get("memberships") or INDEXES) - {spec["index"]})
    known = carried_membership(datasets.attributes(key), meta.get("dates") or [], spec["index"], others, source=meta.get("source"))
    fetch_fn = fetch or fetch_market
    extra: dict[str, Any] = {}
    try:
        import inspect

        sig_params = inspect.signature(fetch_fn).parameters
        has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values())
    except (TypeError, ValueError):
        sig_params, has_varkw = {}, False
    if cancelled is not None and (has_varkw or "cancelled" in sig_params):
        extra["cancelled"] = cancelled
    if timeout_seconds is not None and (has_varkw or "timeout_seconds" in sig_params):
        extra["timeout_seconds"] = timeout_seconds
    if spec.get("include_fundamentals") and (has_varkw or "include_fundamentals" in sig_params):
        extra["include_fundamentals"] = True
    if spec.get("include_ths_statements") and (has_varkw or "include_ths_statements" in sig_params):
        extra["include_ths_statements"] = True
    if spec.get("include_ths_events") and (has_varkw or "include_ths_events" in sig_params):
        extra["include_ths_events"] = True
    if spec.get("include_intraday_features") and (has_varkw or "include_intraday_features" in sig_params):
        extra["include_intraday_features"] = True
        if spec.get("intraday_minutes") and (has_varkw or "intraday_minutes" in sig_params):
            extra["intraday_minutes"] = int(spec["intraday_minutes"])
    if (
        spec.get("include_fundamentals")
        or spec.get("include_ths_statements")
        or spec.get("include_ths_events")
        or spec.get("include_intraday_features")
    ) and (has_varkw or "staging_root" in sig_params):
        extra["staging_root"] = datasets.root.parent
    frame, source, attributes, attributes_source = fetch_fn(
        spec["start"], end, index=spec["index"], symbols=spec["symbols"], frequency=spec["frequency"],
        **({"memberships": spec["memberships"]} if spec.get("memberships") else {}), **({"prices": prices} if prices is not None else {}),
        **({"known": known} if known else {}),
        **extra,
    )
    if str(pd.to_datetime(frame.date).max())[:19] <= str(pd.to_datetime(meta["end"]))[:19]:
        raise Refusal("data_current", f"No trading day after {meta['end'][:10]} yet")
    source = {**source, "previous": key, "continuity": continuity(datasets.frame(key, adjusted=False), frame)}
    return datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
