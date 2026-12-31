"""The aggregated A-share connector: index membership at the time, trading status and ST flags as attributes, a
second source filling prices and cross-checking closes, and a snapshot whose universe filters work. No network: the
sources are stand-ins with BaoStock's and AKShare's shapes."""

import importlib.util
import socket
import threading
import time

import pandas as pd
import pytest

from raqs.contracts import Refusal, UniverseSpec
from raqs.market_data import fetch_market
from raqs.universe import select

DAYS = [day.strftime("%Y-%m-%d") for day in pd.bdate_range("2024-01-02", "2024-03-29")]


def price(name, day):
    return 10 + int(name[-1]) + DAYS.index(day) * 0.01


class Source:
    """BaoStock's answers for four stocks: SH600003 joins the index in February, SH600002 leaves it, SH600001 is
    suspended one day and becomes ST in March, and BaoStock has no bars for SZ000004."""

    version = "test"

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def trade_days(self, start, end):
        return [day for day in DAYS if start <= day <= end]

    def members(self, index, day):
        return {"SH600001", "SH600002", "SZ000004"} if day < "2024-02-01" else {"SH600001", "SH600003", "SZ000004"}

    def daily(self, name, start, end):
        if name == "SZ000004":
            return pd.DataFrame()
        rows = []
        for day in self.trade_days(start, end):
            suspended = name == "SH600001" and day == "2024-01-10"
            close = price(name, day)
            rows.append(
                {
                    "date": day,
                    "code": name,
                    "open": f"{close:.4f}",
                    "high": f"{close + 0.1:.4f}",
                    "low": f"{close - 0.1:.4f}",
                    "close": f"{close:.4f}",
                    "volume": "0" if suspended else "1000000",
                    "amount": "0" if suspended else f"{close * 1e6:.2f}",
                    "turn": "" if suspended else "0.5",
                    "tradestatus": "0" if suspended else "1",
                    "isST": "1" if name == "SH600001" and day >= "2024-03-01" else "0",
                }
            )
        return pd.DataFrame(rows)

    def industries(self):
        return {"SH600001": "J66 Banking", "SH600002": "C39 Electronics", "SH600003": "C39 Electronics", "SZ000004": "K70 Real estate"}

    def adjust_factors(self, name, start, end):
        return [["2024-01-02", 1.0]]


def second_factors(name):
    """AKShare's factors for a name it prices: none in the period, so its prices are their own adjusted prices."""
    return [["2024-01-02", 1.0]]


def second_source(name, start, end):
    days = [day for day in DAYS if start <= day <= end]
    return pd.DataFrame({"date": days, "open": [price(name, d) for d in days], "high": [price(name, d) + 0.1 for d in days], "low": [price(name, d) - 0.1 for d in days], "close": [price(name, d) for d in days], "volume": 1e6})


def test_an_index_snapshot_carries_membership_status_and_its_provenance(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Source, fallback=second_source, fallback_factors=second_factors)
    assert set(frame.instrument) == {"SH600001", "SH600002", "SH600003", "SZ000004"}
    assert source["sources"]["prices"] == {"baostock": 3, "akshare": 1}, "the second source fills what the first lacks"
    assert source["point_in_time_universe"] and source["cross_check"]["agreement"] == 1.0 and source["cross_check"]["instruments_checked"] == 3
    # The index is named as researchers name it, not by BaoStock's code (finding 98).
    assert source["name"] == "A-share daily (CSI 300) · BaoStock + AKShare" and source["index_name"] == "CSI 300"
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    records = app.datasets.attributes(meta["id"])
    pool = select(app.datasets.frame(meta["id"]), records, UniverseSpec(require_member=True, exclude_st=True, require_tradable=True), "cn")
    eligible = pool.pivot(index="date", columns="instrument", values="eligible")
    assert not eligible.loc["2024-01-15", "SH600003"] and eligible.loc["2024-02-15", "SH600003"], "joins at the next sample"
    assert eligible.loc["2024-01-15", "SH600002"] and not eligible.loc["2024-02-15", "SH600002"], "leaves at the next sample"
    assert not eligible.loc["2024-01-10", "SH600001"] and eligible.loc["2024-01-11", "SH600001"], "a suspended day is not tradable"
    assert not eligible.loc["2024-03-05", "SH600001"], "an ST stock is excluded"
    caps = [r for r in records if r["field"] == "market_cap" and r["instrument"] == "SH600002"]
    assert caps and caps[0]["value"] == pytest.approx(1e6 * 100 / 0.5 * price("SH600002", DAYS[0]))
    # P0-RAQS-02: current CSRC industry must NOT be back-stamped into historical attributes at days[0];
    # it stays descriptive-only in source["current_classifications"]["industry"] with pit_eligible=False.
    assert not any(r["field"] == "industry" for r in records)
    assert set(source["current_classifications"]["industry"].values()) >= {"J66 Banking", "C39 Electronics"}
    assert meta["quality"]["field_pit"]["industry"]["pit_eligible"] is False
    assert meta["quality"]["field_pit"]["industry"]["pit_grade"] == "current_only"


def test_named_symbols_need_no_index_and_a_universe_is_required():
    frame, source, attributes, _ = fetch_market("2024-01-02", "2024-01-31", symbols=["sh600001"], client=Source, fallback=second_source, fallback_factors=second_factors)
    assert set(frame.instrument) == {"SH600001"} and not source["point_in_time_universe"]
    assert not any(r["field"] == "member" for r in attributes.to_dict("records"))
    with pytest.raises(Refusal, match="market_universe"):
        fetch_market("2024-01-02", "2024-01-31", client=Source, fallback=second_source, fallback_factors=second_factors)
    with pytest.raises(Refusal, match="market_symbol"):
        fetch_market("2024-01-02", "2024-01-31", symbols=["600001"], client=Source, fallback=second_source, fallback_factors=second_factors)


class GappySource(Source):
    """BaoStock leaving one bar's volume empty, as it does for some newer index members."""

    def daily(self, name, start, end):
        rows = super().daily(name, start, end)
        if name == "SH600002" and not rows.empty:
            rows.loc[rows.date == "2024-01-16", "volume"] = ""
        return rows


def test_a_bar_a_source_left_incomplete_is_left_out_and_counted(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=GappySource, fallback=second_source, fallback_factors=second_factors)
    assert not ((frame.instrument == "SH600002") & (frame.date == "2024-01-16")).any()
    assert source["request"] == {"start": "2024-01-02", "end": "2024-03-29", "index": "hs300", "symbols": [], "frequency": "day", "memberships": ["sz50", "zz500"]}, "the specification is kept for a later refresh"
    assert source["incomplete_bars"] == {"SH600002": 1} and any("left incomplete" in text for text in source["limitations"])
    app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)


class MinuteSource(Source):
    """BaoStock's 5-minute answers: two sessions of 48 bars, each stamped at its end, the last close the daily close."""

    def minutes(self, name, start, end, frequency):
        if name == "SH600002":
            return pd.DataFrame()
        rows = []
        for day in self.trade_days(start, end)[:2]:
            stamps = [*pd.date_range(f"{day} 09:35", f"{day} 11:30", freq="5min"), *pd.date_range(f"{day} 13:05", f"{day} 15:00", freq="5min")]
            for index, stamp in enumerate(stamps):
                close = price(name, day) if index == len(stamps) - 1 else price(name, day) - 0.05
                rows.append({"date": day, "time": stamp.strftime("%Y%m%d%H%M%S000"), "open": f"{close:.4f}", "high": f"{close + 0.01:.4f}", "low": f"{close - 0.01:.4f}", "close": f"{close:.4f}", "volume": "10000", "amount": f"{close * 1e4:.2f}"})
        return pd.DataFrame(rows)


def test_a_minute_snapshot_labels_bars_at_their_start_and_checks_sessions_against_daily_closes(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-01-03", symbols=["SH600001", "SH600002"], frequency="5", client=MinuteSource, fallback=second_source, fallback_factors=second_factors)
    bars = frame[frame.instrument == "SH600001"].sort_values("date")
    assert len(bars) == 96 and bars.date.iloc[0] == "2024-01-02T09:30:00" and bars.available_at.iloc[0] == "2024-01-02T09:35:00+08:00"
    assert "2024-01-02T11:30:00" not in set(bars.date) and "2024-01-02T13:00:00" in set(bars.date), "the lunch break has no bar"
    assert source["missing_instruments"] == ["SH600002"], "daily bars do not stand in for missing minute bars"
    assert source["clock"]["timeframe"] == "minute" and source["clock"]["compression"] == 5
    assert source["cross_check"]["sessions_compared"] == 2 and source["cross_check"]["agreement"] == 1.0
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    assert len(meta["dates"]) == 96 and meta["source"]["clock"]["compression"] == 5
    with pytest.raises(Refusal, match="market_frequency"):
        fetch_market("2024-01-02", "2024-01-03", symbols=["SH600001"], frequency="1", client=MinuteSource)


def test_a_snapshot_taken_before_indexes_were_named_reads_with_its_index_named(app):
    """BaoStock's code sz50 made agents doubt the data was the SSE 50 (finding 98)."""
    from test_workspace import call

    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-01-31", index="sz50", client=Source, fallback=second_source, fallback_factors=second_factors)
    earlier = {key: value for key, value in source.items() if key != "index_name"} | {"name": "A-share daily (SZ50) · BaoStock + AKShare"}
    meta = app.datasets.register(frame, earlier, attributes=attributes, attributes_source=attributes_source)
    [listed] = [item for item in call(app, "workspace.overview", {})["datasets"] if item["id"] == meta["id"]]
    assert listed["source"]["index"] == "sz50" and listed["source"]["index_name"] == "SSE 50"
    assert "adjustment_factors" not in listed["source"]


class Answer:
    """One BaoStock result set."""

    def __init__(self, code, message, rows=(), fields=()):
        self.error_code, self.error_msg, self.fields, self._rows = code, message, list(fields), list(rows)

    def next(self):
        return bool(self._rows)

    def get_row_data(self):
        return self._rows.pop(0)


def test_a_session_baostock_ended_is_opened_again_once_and_a_source_that_keeps_refusing_is_reported_as_the_sources():
    """A refresh met "用户未登录" after a successful login (2026-10-24): the session had ended between calls."""
    from raqs.market_data import BaoStock

    calls = {"login": 0, "query": 0}

    class Ended:
        def login(self):
            calls["login"] += 1
            return Answer("0", "success")

        def query_trade_dates(self, start_date, end_date):
            calls["query"] += 1
            return Answer("10001001", "用户未登录") if calls["query"] == 1 else Answer("0", "success", [["2026-10-23", "1"]], ["calendar_date", "is_trading_day"])

    client = BaoStock.__new__(BaoStock)
    client.bs = Ended()
    assert client.trade_days("2026-10-23", "2026-10-23") == ["2026-10-23"]
    assert calls == {"login": 1, "query": 2}

    class Down(Ended):
        def query_trade_dates(self, start_date, end_date):
            return Answer("10001001", "用户未登录")

    client.bs = Down()
    with pytest.raises(Refusal, match="the source is busy or down. Try again later; there is no login to do on the user's side"):
        client.trade_days("2026-10-23", "2026-10-23")


@pytest.fixture
def baostock_server():
    """A local server in BaoStock's place that reads one request, then closes the connection or never answers."""
    listener = socket.create_server(("127.0.0.1", 0))
    held: list[socket.socket] = []

    def serve(close: bool) -> socket.socket:
        def accept() -> None:
            connection, _ = listener.accept()
            connection.recv(8192)
            if close:
                connection.close()
            else:
                held.append(connection)

        threading.Thread(target=accept, daemon=True).start()
        return socket.create_connection(listener.getsockname())

    yield serve
    for connection in held:
        connection.close()
    listener.close()


@pytest.mark.parametrize("close", [True, False], ids=["closed", "stalled"])
def test_baostock_link_bounds_closed_and_stalled_reads(baostock_server, monkeypatch, close):
    """§234: BaoStockLink itself bounds closed and stalled sockets even when optional baostock is not installed."""
    from raqs import market_data

    monkeypatch.setattr(market_data, "READ_TIMEOUT_S", 0.3)
    link = market_data.BaoStockLink(baostock_server(close))
    started = time.monotonic()
    link.send(b"request")
    with pytest.raises((ConnectionError, TimeoutError)):
        link.recv(8192)
    assert time.monotonic() - started < 1
    assert link.failure == ("the server closed the connection" if close else "no reply within 0.3 s")
    link.close()


@pytest.mark.skipif(importlib.util.find_spec("baostock") is None, reason="public-data extra (baostock) not installed")
@pytest.mark.parametrize("close", [True, False], ids=["closed", "stalled"])
def test_baostock_gives_no_reply_on_a_closed_or_stalled_connection_instead_of_waiting_forever(baostock_server, monkeypatch, close):
    """T3's download (2026-11-16): a closed connection spun at full CPU for 3 h, a stalled one blocked; §234."""
    import baostock.common.context as context
    from baostock.util import socketutil

    from raqs import market_data

    monkeypatch.setattr(market_data, "READ_TIMEOUT_S", 0.3)
    link = market_data.BaoStockLink(baostock_server(close))
    monkeypatch.setattr(context, "default_socket", link, raising=False)
    started = time.monotonic()
    assert socketutil.send_msg("request") is None, "BaoStock's own reader turns the failed read into no reply"
    assert time.monotonic() - started < 1
    assert link.failure == ("the server closed the connection" if close else "no reply within 0.3 s")
    link.close()


class Paged:
    """A BaoStock result whose later page is lost: BaoStock's next() then ends the rows with no error code."""

    def __init__(self, link, lose):
        self.error_code, self.error_msg, self.fields = "0", "success", ["calendar_date", "is_trading_day"]
        self._rows, self._link, self._lose = [["2026-10-22", "1"], ["2026-10-23", "1"]], link, lose

    def next(self):
        if self._lose and len(self._rows) == 1:
            self._link.failure = "no reply within 60 s"
            return False
        return bool(self._rows)

    def get_row_data(self):
        return self._rows.pop(0)


class Connection:
    def settimeout(self, seconds):
        self.timeout = seconds


def test_a_page_lost_mid_query_is_asked_again_after_a_new_login_and_never_returned_short(monkeypatch):
    """§234: a failed later page reads as the end of the rows, so the link's failure decides, not the error code."""
    from types import SimpleNamespace

    from raqs.market_data import READ_TIMEOUT_S, BaoStock

    context = SimpleNamespace(default_socket=None)
    losses = [True, False]
    calls = {"login": 0}

    class Server:
        def login(self):
            calls["login"] += 1
            context.default_socket = Connection()
            return Answer("0", "success")

        def query_trade_dates(self, start_date, end_date):
            return Paged(client.link, losses.pop(0))

    client = BaoStock.__new__(BaoStock)
    client.bs, client.context = Server(), context
    client._login()
    assert context.default_socket is client.link and client.link._connection.timeout == READ_TIMEOUT_S
    assert client.trade_days("2026-10-22", "2026-10-23") == ["2026-10-22", "2026-10-23"]
    assert calls == {"login": 2}, "one new login, then every row"

    losses[:] = [True, True]
    with pytest.raises(Refusal, match=r"BaoStock stopped answering \(no reply within 60 s\), and a new login did not help"):
        client.trade_days("2026-10-22", "2026-10-23")
    assert calls == {"login": 3}, "one new login, no more"


@pytest.mark.parametrize("mode", ["stalled_handshake", "closed_handshake", "connect_timeout"])
def test_baostock_login_bounds_connect_and_handshake_and_restores_socketutil(monkeypatch, mode):
    """§234 next fix: login's own connect and handshake are bounded via SocketUtil.connect without changing the
    process-wide default socket timeout, and __exit__ closes a failed link instead of stalling in logout()."""
    from types import SimpleNamespace

    from raqs import market_data
    from raqs.market_data import BaoStock

    monkeypatch.setattr(market_data, "READ_TIMEOUT_S", 0.25)
    before_default_timeout = socket.getdefaulttimeout()

    listener = socket.create_server(("127.0.0.1", 0))
    host, port = listener.getsockname()
    held: list[socket.socket] = []

    def accept_once():
        try:
            conn, _ = listener.accept()
            conn.recv(8192)
            if mode == "closed_handshake":
                conn.close()
            else:
                held.append(conn)
        except OSError:
            pass

    if mode != "connect_timeout":
        threading.Thread(target=accept_once, daemon=True).start()
    else:
        def fake_create_connection(address, timeout=None):
            assert address == (host, port) and timeout == 0.25
            raise TimeoutError("timed out")

        monkeypatch.setattr(market_data.socket, "create_connection", fake_create_connection)

    context = SimpleNamespace(default_socket=None)
    cons = SimpleNamespace(BAOSTOCK_SERVER_IP=host, BAOSTOCK_VIP_SERVER_IP=host, BAOSTOCK_SERVER_PORT=port)

    class FakeSocketUtil:
        def connect(self, api_key="0"):
            raise AssertionError("unbounded original connect must be replaced during _login")

    original_connect = FakeSocketUtil.connect
    socketutil = SimpleNamespace(SocketUtil=FakeSocketUtil)
    logout_called = False

    class FakeBS:
        def login(self):
            FakeSocketUtil().connect("0")
            if context.default_socket is None:
                return Answer("10002007", "网络接收错误。")
            try:
                context.default_socket.send(b"login\n")
                context.default_socket.recv(8192)
            except (TimeoutError, ConnectionError, OSError):
                return Answer("10002007", "网络接收错误。")
            return Answer("0", "success")

        def logout(self):
            nonlocal logout_called
            logout_called = True

    client = BaoStock.__new__(BaoStock)
    client.bs, client.context, client.cons, client.socketutil = FakeBS(), context, cons, socketutil
    try:
        started = time.monotonic()
        res = client._login()
        elapsed = time.monotonic() - started
        assert res.error_code != "0"
        assert elapsed < 1.0
        assert FakeSocketUtil.connect is original_connect, "original connect restored in finally"
        assert socket.getdefaulttimeout() == before_default_timeout, "process-wide default socket timeout untouched"
        if mode == "connect_timeout":
            assert client._failure() == "connecting timed out after 0.25 s"
            assert context.default_socket is None
        elif mode == "closed_handshake":
            assert client._failure() == "the server closed the connection"
        else:
            assert client._failure() == "no reply within 0.25 s"
        # Exiting after a socket failure closes the link immediately rather than calling logout() on a dead socket.
        client.__exit__(None, None, None)
        assert not logout_called
        assert context.default_socket is None
    finally:
        for conn in held:
            conn.close()
        listener.close()


class HaltedSource(Source):
    """BaoStock on a suspended session: no prices, status 0 (S1 on r51: SH600150's suspensions read as incomplete bars)."""

    def daily(self, name, start, end):
        rows = super().daily(name, start, end)
        if name == "SH600002" and not rows.empty:
            halted = rows.date.isin(["2024-01-16", "2024-01-17"])
            rows.loc[halted, ["open", "high", "low", "close", "volume", "amount", "turn"]] = ""
            rows.loc[halted, "tradestatus"] = "0"
        return rows


def test_source_suspensions_keep_provenance_and_read_as_nontradable_not_missing(app):
    from raqs.capabilities.workspace import membership_on
    from raqs.context import WorkspaceContext
    from raqs.evidence import read_dataset

    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=HaltedSource, fallback=second_source, fallback_factors=second_factors)
    assert "SH600002" not in source["incomplete_bars"], "the exchange's halt is no gap in the source"
    assert source["suspended_sessions"]["SH600002"] == 2 and any("did not trade (suspended" in text for text in source["limitations"])
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    coverage = {item["instrument"]: item for item in read_dataset(app.datasets, meta["id"], "2024-03-29")["coverage"]["instruments"]}
    assert coverage["SH600002"]["untradable_dates"] == ["2024-01-16", "2024-01-17"] and "2024-01-16" not in coverage["SH600002"]["missing_dates"]
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    rows, _ = membership_on(ctx, meta["id"], meta, ["2024-01-16"])
    assert "SH600002" in rows[0].get("untradable", []) and "SH600002" not in rows[0]["missing_bars"]


EX_DATE = "2024-02-01"


def bonus_source(name, start, end):
    """AKShare's raw bars for SZ000004 with a ten-for-ten bonus going ex on 1 February: the traded price halves."""
    bars = second_source(name, start, end)
    after = bars.date >= EX_DATE
    for column in ("open", "high", "low", "close"):
        bars.loc[after, column] = bars.loc[after, column] / 2
    return bars


def test_a_name_priced_from_the_fallback_is_adjusted_from_the_same_source(app):
    """Platform design §221: factors came only with BaoStock's rows, so a name AKShare priced kept factor 1 and a bonus
    read as a 50% loss. It takes AKShare's own factors, and its adjusted return across the ex-date is the market's."""
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Source, fallback=bonus_source, fallback_factors=lambda name: [["1991-04-03", 1.0], [EX_DATE, 2.0], ["2024-07-01", 2.2]])
    assert source["adjustment_factors"]["SZ000004"] == [["1991-04-03", 1.0], [EX_DATE, 2.0]], "an event after the period is not kept"
    assert "unadjusted_instruments" not in source
    assert any("take AKShare's (Sina's) adjustment factors" in line and "SZ000004" in line for line in source["limitations"])
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    read = app.datasets.frame(meta["id"]).set_index(["date", "instrument"]).close
    before, on = DAYS[DAYS.index(EX_DATE) - 1], EX_DATE
    # The oracle: the raw closes either side, with the bonus put back by hand.
    raw_before, raw_on = price("SZ000004", before), price("SZ000004", on) / 2
    assert read[(on, "SZ000004")] / read[(before, "SZ000004")] - 1 == pytest.approx(raw_on * 2 / raw_before - 1)
    assert abs(read[(on, "SZ000004")] / read[(before, "SZ000004")] - 1) < 0.01, "no spurious halving"


def test_a_name_no_source_can_adjust_is_listed_and_the_measurement_names_it(app, research_request):
    def outage(name):
        raise ConnectionError("Sina is unreachable")

    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Source, fallback=bonus_source, fallback_factors=outage)
    assert source["unadjusted_instruments"] == ["SZ000004"]
    assert any("No source gave adjustment factors for 1 stock (SZ000004)" in line for line in source["limitations"])
    from raqs.research import measurement

    stated = measurement(research_request, source)
    assert "These names have no adjustment factors and are as traded" in stated["prices"] and "SZ000004" in stated["prices"]
    assert "dividend tax by holding period" in stated["prices"]


def test_a_download_shows_its_stage_and_count_while_it_runs_and_leaves_the_list_when_it_ends():
    """§229: a page reads the downloads under way, with the stage each has reached; the list is empty once each ends,
    however it ends."""
    from raqs.market_data import operation, operations

    seen = []

    class Watched(Source):
        def members(self, index, day):
            seen.append(("membership", [(entry["stage"], entry["done"], entry["total"]) for entry in operations()]))
            return super().members(index, day)

        def daily(self, name, start, end):
            seen.append(("prices", [(entry["stage"], entry["done"], entry["total"]) for entry in operations()]))
            return super().daily(name, start, end)

    with operation("fetch", {"index": "sz50", "start": "2024-01-02", "end": "2024-03-29"}) as entry:
        assert [item["id"] for item in operations()] == [entry["id"]] and operations()[0]["index"] == "sz50"
        fetch_market("2024-01-02", "2024-03-29", index="sz50", memberships=[], client=Watched, fallback=second_source, fallback_factors=second_factors)
    # Three months of membership samples for the one index, then the four stocks, each counted as it starts.
    assert [state for stage, state in seen if stage == "membership"] == [[("membership", step, 3)] for step in range(3)]
    assert [state for stage, state in seen if stage == "prices"] == [[("prices", step, 4)] for step in range(4)]
    assert operations() == []
    with pytest.raises(Refusal), operation("refresh", {"dataset": "data-x"}):
        assert len(operations()) == 1
        fetch_market("2024-01-02", "2024-01-31", client=Source)
    assert operations() == [], "a failed download leaves the list too"
    # Outside any operation a download reports nothing, as fakes passed to refresh_market do.
    fetch_market("2024-01-02", "2024-01-31", symbols=["sh600001"], client=Source, fallback=second_source, fallback_factors=second_factors)
    assert operations() == []


def test_a_refresh_carries_past_membership_samples_that_still_agree_and_asks_the_rest(app):
    """§230: a refresh downloads the whole history again, but a month's index membership is history. The earlier
    snapshot's samples are carried once the latest of each index, asked again, agrees; the snapshot is the same as a
    full download, says what it carried, and a source that rewrote a past month is asked in full."""
    from functools import partial

    from raqs.market_data import carried_membership, refresh_market

    asked = []

    class Counting(Source):
        def members(self, index, day):
            asked.append((index, day))
            return super().members(index, day)

    def fetch_with(client):
        return partial(fetch_market, client=client, fallback=second_source, fallback_factors=second_factors)

    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-02-29", index="hs300", client=Source, fallback=second_source, fallback_factors=second_factors)
    old = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    known = carried_membership(app.datasets.attributes(old["id"]), app.datasets.metadata(old["id"])["dates"], "hs300", ["sz50", "zz500"])
    assert {day: sorted(members) for day, members in known["hs300"]["days"].items()} == {"2024-01-02": ["SH600001", "SH600002", "SZ000004"], "2024-02-01": ["SH600001", "SH600003", "SZ000004"]}
    assert known["hs300"]["scope"] is None and known["sz50"]["scope"] == {"SH600001", "SH600002", "SH600003", "SZ000004"}

    newer = refresh_market(app.datasets, old["id"], "2024-03-29", fetch=fetch_with(Counting))
    # Each of three indexes: February asked again to check, March asked; January carried.
    assert sorted(asked) == sorted((code, day) for code in ("hs300", "sz50", "zz500") for day in ("2024-02-01", "2024-03-01"))
    carried = app.datasets.metadata(newer["id"])["source"]["membership_carried"]
    assert carried == {code: {"samples": 2, "of": 3} for code in ("hs300", "sz50", "zz500")}
    full = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Source, fallback=second_source, fallback_factors=second_factors)[2]
    def member(rows):
        return sorted((row["instrument"], row["field"], bool(row["value"]), pd.Timestamp(row["effective_at"]).tz_convert("Asia/Shanghai").date().isoformat()) for row in rows if str(row["field"]).startswith("member"))

    assert member(app.datasets.attributes(newer["id"])) == member(full.to_dict("records")), "the same membership as a full download"

    class Rewritten(Counting):
        def members(self, index, day):
            members = super().members(index, day)
            return members - {"SZ000004"} if day == "2024-02-01" else members

    asked.clear()
    rewritten = refresh_market(app.datasets, old["id"], "2024-03-29", fetch=fetch_with(Rewritten))
    assert len([item for item in asked if item[0] == "hs300"]) == 1 + 3, "the check, then every sample asked again"
    assert "membership_carried" not in app.datasets.metadata(rewritten["id"])["source"] or "hs300" not in app.datasets.metadata(rewritten["id"])["source"]["membership_carried"]


def test_cx_ra_16_mid_month_initial_anchor_consistency_refresh_and_fallback(app):
    """CX-RA-16 (05:03 window addendum): mid-month start anchors initial month to true month-start trading day so
    Jan 2 and Jan 15 snapshots agree on Jan 16 (including related indexes and refresh carry), while insufficient
    earlier source coverage falls back to window first session without backfilling and discloses explicitly."""
    from functools import partial

    from raqs.contracts import Protocol, TaskRequest
    from raqs.market_data import refresh_market
    from raqs.research import measurement

    class MidMonthChangeSource(Source):
        """Constituent changes on 2024-01-12 (mid-month)."""

        calls: list[tuple[str, str]] = []

        def members(self, index, day):
            self.calls.append((index, day))
            return super().members(index, "2024-02-01" if day >= "2024-01-12" else "2024-01-02")

    MidMonthChangeSource.calls = []
    f_start, s_start, a_start, as_start = fetch_market(
        "2024-01-02", "2024-03-29", index="hs300", memberships=["sz50"], client=MidMonthChangeSource, fallback=second_source, fallback_factors=second_factors
    )
    m_start = app.datasets.register(f_start, s_start, attributes=a_start, attributes_source=as_start)

    MidMonthChangeSource.calls = []
    f_mid, s_mid, a_mid, as_mid = fetch_market(
        "2024-01-15", "2024-03-29", index="hs300", memberships=["sz50"], client=MidMonthChangeSource, fallback=second_source, fallback_factors=second_factors
    )
    mid_calls = list(MidMonthChangeSource.calls)
    m_mid = app.datasets.register(f_mid, s_mid, attributes=a_mid, attributes_source=as_mid)

    # Both primary index (hs300) and related index (sz50) anchor January at 2024-01-02, never 2024-01-15.
    assert sorted(mid_calls) == sorted(
        (code, day) for code in ("hs300", "sz50") for day in ("2024-01-02", "2024-02-01", "2024-03-01")
    )
    p_start = select(app.datasets.frame(m_start["id"]), app.datasets.attributes(m_start["id"]), UniverseSpec(require_member=True), "cn", metadata=m_start)
    p_mid = select(app.datasets.frame(m_mid["id"]), app.datasets.attributes(m_mid["id"]), UniverseSpec(require_member=True), "cn", metadata=m_mid)
    for check_day, expected in (
        ("2024-01-16", ["SH600001", "SH600002", "SZ000004"]),
        ("2024-02-01", ["SH600001", "SH600003", "SZ000004"]),
    ):
        assert sorted(p_start.loc[(p_start.date == check_day) & p_start.eligible, "instrument"]) == expected
        assert sorted(p_mid.loc[(p_mid.date == check_day) & p_mid.eligible, "instrument"]) == expected
    assert m_mid["quality"]["field_pit"]["member"]["initial_anchor"] == "month_first_trading_day"
    assert m_mid["quality"]["field_pit"]["member"]["initial_sample_date"] == "2024-01-02"
    assert m_mid["quality"]["field_pit"]["member"]["window_start"] == "2024-01-15"

    # Refreshing a mid-month snapshot carries the 2024-01-02 anchor seamlessly.
    f_mid_feb, s_mid_feb, a_mid_feb, as_mid_feb = fetch_market(
        "2024-01-15", "2024-02-29", index="hs300", memberships=[], client=MidMonthChangeSource, fallback=second_source, fallback_factors=second_factors
    )
    m_mid_feb = app.datasets.register(f_mid_feb, s_mid_feb, attributes=a_mid_feb, attributes_source=as_mid_feb)
    MidMonthChangeSource.calls = []
    refreshed = refresh_market(
        app.datasets,
        m_mid_feb["id"],
        "2024-03-29",
        fetch=partial(fetch_market, client=MidMonthChangeSource, fallback=second_source, fallback_factors=second_factors),
    )
    assert ("hs300", "2024-01-02") not in MidMonthChangeSource.calls, "initial month-start anchor carried on refresh"
    assert refreshed["source"]["membership_carried"]["hs300"] == {"samples": 2, "of": 3}

    # Insufficient earlier constituent coverage: empty on 2024-01-02, non-empty on 2024-01-15 -> fallback without backfill.
    class LateIndexSource(MidMonthChangeSource):
        def members(self, index, day):
            return set() if day < "2024-01-12" else super().members(index, day)

    f_fb, s_fb, a_fb, as_fb = fetch_market(
        "2024-01-15", "2024-03-29", index="hs300", memberships=[], client=LateIndexSource, fallback=second_source, fallback_factors=second_factors
    )
    m_fb = app.datasets.register(f_fb, s_fb, attributes=a_fb, attributes_source=as_fb)
    assert m_fb["source"]["membership_initial_anchor"]["kind"] == "window_first_session_fallback"
    assert m_fb["source"]["membership_initial_anchor"]["sample_date"] == "2024-01-15"
    assert m_fb["quality"]["field_pit"]["member"]["cadence"] == "monthly_first_trading_day_with_initial_window_anchor"
    assert any("2024-01-15" in line and "anchored" in line for line in m_fb["source"]["limitations"])
    # Ensure NO attribute row was backfilled to 2024-01-02.
    member_eff = [
        pd.Timestamp(r["effective_at"]).tz_convert("Asia/Shanghai").date().isoformat()
        for r in app.datasets.attributes(m_fb["id"])
        if r["field"] == "member"
    ]
    assert all(day >= "2024-01-15" for day in member_eff)
    req_fb = TaskRequest(
        dataset=m_fb["id"],
        objective="Check mid-month fallback disclosure.",
        protocol=Protocol(
            train_end=m_fb["dates"][10],
            search_start=m_fb["dates"][11],
            search_end=m_fb["dates"][30],
            accept_start=m_fb["dates"][31],
            accept_end=m_fb["dates"][-1],
            universe=UniverseSpec(require_member=True),
        ),
    )
    assert "2024-01-15" in measurement(req_fb, m_fb)["membership"]
    assert "window's first observed session" in measurement(req_fb, m_fb)["membership"]
