"""Tonghuashun as a market data source (platform design §190 stage 1): bars from Tonghuashun; BaoStock's status,
membership and adjustment factors; each source's closes and corporate actions checking the other's; and the user's
key used for one call and never kept. No network: the sources are stand-ins with the shapes the live
probe recorded (research/live_drivers/fuyao-probe.py)."""

import io
import json
import urllib.error

import pandas as pd
import pytest
from test_market_data import DAYS, Source, price, second_factors, second_source
from test_organization import agent

from raqs.context import WorkspaceContext
from raqs.contracts import Refusal
from raqs.data_sources import data_sources
from raqs.market_data import Tonghuashun, back_factors, fetch_market, price_source, refresh_market
from raqs.organization import ROOT, Node, Tree, current, edit, node_view

KEY = "test-key-never-shown"


class Quotes:
    """Tonghuashun's answers: SH600001 pays 0.50 cash on 2024-02-01 and gives 3 bonus shares per 10 on 2024-03-01, a
    rights issue (no amount) on 2024-03-15; SH600002's history starts after its first event; nothing for SH600003 or
    SZ000004, which BaoStock lacks too."""

    version = "stand-in"

    def history(self, name, start, end):
        if name in ("SH600003", "SZ000004"):
            return pd.DataFrame(columns=["date", "open", "high", "low", "close", "volume", "amount"])
        days = [day for day in DAYS if start <= day <= end and (name != "SH600002" or day >= "2024-01-10")]
        closes = [price(name, day) for day in days]
        return pd.DataFrame({"date": days, "open": closes, "high": [c + 0.1 for c in closes], "low": [c - 0.1 for c in closes], "close": closes, "volume": 1e6, "amount": [c * 1e6 for c in closes]})

    def events(self, name, end):
        return {
            "SH600001": [("2024-02-01", 0.5, 0.0), ("2024-03-01", 0.0, 0.3), ("2024-03-15", 0.0, 0.0)],
            "SH600002": [("2024-01-05", 0.2, 0.0)],
        }.get(name, [])


def test_factors_grow_by_the_close_over_the_rounded_ex_reference_price_and_unpriced_events_are_named():
    closes = pd.Series([10.0, 10.2, 9.8, 13.0], index=["2024-01-30", "2024-01-31", "2024-02-01", "2024-02-29"])
    history, skipped = back_factors(closes, [("2024-02-01", 0.333, 0.0), ("2024-03-01", 0.1, 0.0), ("2024-03-01", 0.0, 0.3), ("2024-03-15", 0.0, 0.0), ("2024-01-02", 0.1, 0.0)])
    # 2024-02-01: (10.2 - 0.333) = 9.867, rounded to the fen 9.87; 2024-03-01: both events on the day, (13.0 - 0.1) / 1.3.
    assert history[0] == ["2024-02-01", pytest.approx(10.2 / 9.87)]
    assert history[1] == ["2024-03-01", pytest.approx(10.2 / 9.87 * 13.0 / 9.92)]
    assert skipped == ["2024-01-02", "2024-03-15"], "no close before it, and no amount (a rights issue)"


class Bao(Source):
    """BaoStock's factors: SH600001's cash dividend on 2024-02-01 as Tonghuashun's events imply it, and no bonus step on
    2024-03-01, which the check reports."""

    def adjust_factors(self, name, start, end):
        if name == "SH600001":
            before = price(name, "2024-01-31")
            return [["2024-01-02", 1.0], ["2024-02-01", before / round(before - 0.5, 2)]]
        return super().adjust_factors(name, start, end)


def test_a_tonghuashun_snapshot_takes_its_bars_there_and_the_rest_from_baostock_and_each_checks_the_other():
    frame, source, attributes, _ = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Bao, fallback=second_source, fallback_factors=second_factors, prices=Quotes)
    assert source["sources"]["prices"] == {"tonghuashun": 2, "baostock": 1, "akshare": 1}, "BaoStock stands in where Tonghuashun has nothing, AKShare where neither has"
    assert source["name"] == "A-share daily (CSI 300) · Tonghuashun + BaoStock" and source["request"]["source"] == "ths-market"
    assert source["library_versions"]["tonghuashun"] == "stand-in" and source["sources"]["corporate_actions"].startswith("BaoStock")
    assert source["adjustment_factors"]["SH600001"] == Bao().adjust_factors("SH600001", "", ""), "the factors are BaoStock's, complete with rights issues"
    assert set(frame[frame.instrument == "SH600001"].date) == {day for day in DAYS if day >= "2024-01-02"}, "bars from the period only"
    # Tonghuashun's closes against BaoStock's, on the names Tonghuashun priced.
    check = source["cross_check"]
    assert check["against"] == "BaoStock daily closes" and check["instruments_checked"] == 2 and check["agreement"] == 1.0
    # Its events against BaoStock's factor steps: the dividend agrees, the bonus BaoStock lacks does not, and an event
    # with no amount (a rights issue) or no close before it is unchecked.
    actions = check["corporate_actions"]
    assert actions["events_compared"] == 2 and actions["agreement"] == 0.5
    assert [(item["instrument"], item["date"], item["baostock"]) for item in actions["differ"]] == [("SH600001", "2024-03-01", None)]
    assert actions["unchecked"] == [{"instrument": "SH600001", "date": "2024-03-15"}, {"instrument": "SH600002", "date": "2024-01-05"}]
    assert {"tradable", "st", "member", "market_cap"} <= set(attributes.field), "status and membership stay BaoStock's"
    assert any(line.startswith("Tonghuashun has no bars for 2 stocks (SH600003, SZ000004)") for line in source["limitations"])
    with pytest.raises(Refusal, match="market_frequency"):
        fetch_market("2024-01-02", "2024-01-03", symbols=["SH600001"], frequency="5", client=Source, prices=Quotes)


def test_the_key_is_needed_for_the_source_and_never_shown(monkeypatch):
    with pytest.raises(Refusal, match="data_key"):
        price_source("ths-market", {})
    with pytest.raises(Refusal, match="market_source"):
        price_source("bloomberg", {"ths-market": KEY})
    assert price_source("a-share-market", {"ths-market": KEY}) is None and price_source(None, {}) is None
    quotes = price_source("ths-market", {"ths-market": KEY})()
    assert KEY not in repr(quotes)
    seen = []

    def refuse(request, timeout):
        seen.append(request.get_header("X-api-key"))
        raise urllib.error.HTTPError(request.full_url, 401, "Unauthorized", {}, io.BytesIO(b""))

    monkeypatch.setattr("urllib.request.urlopen", refuse)
    with pytest.raises(Refusal) as refused:
        quotes.history("SH600001", "2024-01-02", "2024-01-31")
    assert refused.value.code == "market_key" and KEY not in str(refused.value.detail) and seen == [KEY], "sent to Tonghuashun only, in its header"

    class Answer(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

    # A delisted stock is unknown there: no bars, not a failed download.
    monkeypatch.setattr("raqs.market_data.TONGHUASHUN_PACE", 0)
    monkeypatch.setattr("urllib.request.urlopen", lambda request, timeout: Answer(json.dumps({"code": 40002, "message": "Parameter value out of range: Unknown thscode: 600837.SH", "data": None}).encode()))
    with pytest.raises(Refusal, match="market_source"):
        Tonghuashun(KEY).history("SH600837", "2024-01-02", "2024-01-31")
    monkeypatch.setattr("urllib.request.urlopen", lambda request, timeout: Answer(json.dumps({"code": 40002, "message": "Unknown thscode: 600837.SH", "data": None}).encode()))
    assert Tonghuashun(KEY).history("SH600837", "2024-01-02", "2024-01-31").empty
    monkeypatch.setattr("urllib.request.urlopen", lambda request, timeout: Answer(json.dumps({"code": 40004, "message": "No adjustment events for thscode=688981.SH", "data": None}).encode()))
    assert Tonghuashun(KEY).events("SH688981", "2024-03-29") == [], "a stock that never paid out"
    monkeypatch.setattr("urllib.request.urlopen", lambda request, timeout: Answer(json.dumps({"code": 40001, "message": "quota exceeded", "data": None}).encode()))
    with pytest.raises(Refusal, match="quota exceeded"):
        Tonghuashun(KEY).events("SH600001", "2024-03-29")
    monkeypatch.setattr("raqs.market_data.TONGHUASHUN_PACE", 0)
    item = {"date_ms": 1704211200000, "open_price": 10.0, "high_price": 10.5, "low_price": 9.9, "close_price": 10.2, "volume": 12345.0, "turnover": 125000.0}
    monkeypatch.setattr("urllib.request.urlopen", lambda request, timeout: Answer(json.dumps({"code": 0, "message": "success", "data": {"item": [item]}}).encode()))
    bars = Tonghuashun(KEY).history("SH600001", "2024-01-02", "2024-01-02")
    assert bars.to_dict("records") == [{"date": "2024-01-03", "open": 10.0, "high": 10.5, "low": 9.9, "close": 10.2, "volume": 12345.0, "amount": 125000.0}], "Shanghai's day of the millisecond stamp"


def test_a_tonghuashun_snapshot_refreshes_from_tonghuashun_with_the_key_of_that_call(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-02-29", symbols=["SH600001"], client=Source, fallback=second_source, fallback_factors=second_factors, prices=Quotes)
    old = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    asked = []

    def fetch(start, end, **options):
        asked.append(options.get("prices"))
        return fetch_market(start, end, index=options["index"], symbols=options["symbols"], client=Source, fallback=second_source, fallback_factors=second_factors, prices=Quotes)

    with pytest.raises(Refusal, match="data_key"):
        refresh_market(app.datasets, old["id"], "2024-03-29", fetch=fetch)
    assert asked == []
    newer = refresh_market(app.datasets, old["id"], "2024-03-29", fetch=fetch, secrets={"ths-market": KEY})
    assert asked[0] is not None and newer["source"]["request"]["source"] == "ths-market"
    assert KEY not in json.dumps(app.datasets.metadata(newer["id"])), "the key is in no snapshot"
    context = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app, secrets={"ths-market": KEY})
    assert KEY not in repr(context)


def test_tonghuashun_snapshots_are_listed_under_their_own_connector_and_mounting_it_gives_the_download_tools(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-02-29", symbols=["SH600001"], client=Source, fallback=second_source, fallback_factors=second_factors, prices=Quotes)
    ths = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-02-29", symbols=["SH600001"], client=Source, fallback=second_source, fallback_factors=second_factors)
    bao = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    listed = {item["id"]: item for item in data_sources(app.datasets, app.assets)["sources"]}
    assert [row["root"] for row in listed["ths-market"]["families"]] == [ths["id"]] and listed["ths-market"]["plugin"] == "plugin-tonghuashun-financial-data"
    assert [row["root"] for row in listed["a-share-market"]["families"]] == [bao["id"]]
    assert listed["ths-market"]["status"] == "needs_key", "Studio, which holds the key, says when it is set"
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, connectors=("ths-market",))}), version, "The reader may download from Tonghuashun")
    assert node_view(app.assets, "agent-reader")["tools_off"] == ["data.prepare_example", "web.read", "web.search"], "a tool is on when any mounted connector names it"


class BaoWithout(Bao):
    """BaoStock has no rows for SH600001 either: Tonghuashun alone prices it."""

    def daily(self, name, start, end):
        return pd.DataFrame() if name == "SH600001" else super().daily(name, start, end)


def test_a_name_only_tonghuashun_prices_is_adjusted_by_its_own_events_and_not_counted_as_checked():
    """Platform design §221: with no BaoStock rows a Tonghuashun-priced name had no factors. Its own dividend and bonus
    events adjust it; nothing independent checks them, so they are not counted as agreeing with themselves."""
    frame, source, attributes, _ = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=BaoWithout, fallback=second_source, fallback_factors=second_factors, prices=Quotes)
    closes = Quotes().history("SH600001", "2023-12-02", "2024-03-29").set_index("date").close
    derived, skipped = back_factors(closes, Quotes().events("SH600001", "2024-03-29"))
    assert source["adjustment_factors"]["SH600001"] == derived and skipped == ["2024-03-15"]
    actions = source["cross_check"]["corporate_actions"]
    assert actions["events_compared"] == 0 and not actions["differ"], "SH600002's one event has no close before it; SH600001 is not checked against itself"
    assert any("priced by Tonghuashun, they take factors derived from its own dividend and bonus events, which nothing checks; 1 rights issue among them has no amount and is not adjusted" in line for line in source["limitations"])
