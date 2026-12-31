"""The Market view's reads (platform design §186): bars in both price bases with each session's state as known at its
close; a run's holdings and its trades in one symbol, read from the receipt, with P&L per holding period that adds up to
the account's change; a symbol, run or holding that is not there is refused, and a sealed acceptance run's receipt is not
read."""

import json

import pandas as pd
import pytest
from test_workspace import call

from raqs.contracts import Refusal
from raqs.data import simulated_market


def split_dataset(app):
    """Six simulated names over 100 sessions; SIM0003 splits 2:1 at session 45 (stored prices halve, factor 2), and its
    membership and tradability are recorded as dated events."""
    frame, source = simulated_market(seed=71, assets=6, days=100)
    dates = sorted(frame.date.unique())
    split = dates[45]
    after = (frame.instrument == "SIM0003") & (frame.date >= split)
    stored = frame.copy()
    stored.loc[after, ["open", "high", "low", "close"]] /= 2
    stored.loc[after, "volume"] *= 2
    def stamp(day):
        return f"{day}T00:00:00+08:00"

    attributes = [
        {"instrument": "SIM0003", "field": "member", "value": True, "effective_at": stamp(dates[0]), "available_at": stamp(dates[0])},
        {"instrument": "SIM0003", "field": "member", "value": False, "effective_at": stamp(dates[50]), "available_at": stamp(dates[50])},
        {"instrument": "SIM0003", "field": "tradable", "value": False, "effective_at": stamp(dates[60]), "available_at": stamp(dates[60])},
        {"instrument": "SIM0003", "field": "tradable", "value": True, "effective_at": stamp(dates[61]), "available_at": stamp(dates[61])},
    ]
    meta = app.datasets.register(stored, {**source, "name": "split", "adjustment_factors": {"SIM0003": [[split, 2.0]]}}, attributes=pd.DataFrame(attributes), attributes_source={"name": "test events", "kind": "simulated"})
    return meta["id"], dates


def receipt_run(app, dataset, dates, *, split="track", scope="track"):
    """A run's receipt as the engine keeps one, written by hand so every figure is known: 1,000 cash; SIM0003 bought at
    session 44 and sold at 47 across its split; SIM0001 bought at 44, added to at 47 and still held at 48."""
    d = dates[44:49]
    orders = [
        {"date": d[0], "instrument": "SIM0003", "side": "buy", "price": 50.0, "quantity": 4.0, "notional": 200.0, "fee": 1.0},
        {"date": d[0], "instrument": "SIM0001", "side": "buy", "price": 20.0, "quantity": 10.0, "notional": 200.0, "fee": 1.0},
        {"date": d[3], "instrument": "SIM0003", "side": "sell", "price": 55.0, "quantity": 4.0, "notional": 220.0, "fee": 1.0},
        {"date": d[3], "instrument": "SIM0001", "side": "buy", "price": 22.0, "quantity": 5.0, "notional": 110.0, "fee": 0.5},
    ]
    holdings = {
        d[0]: {"SIM0003": (4.0, 50.0), "SIM0001": (10.0, 20.0)},
        d[1]: {"SIM0003": (4.0, 52.0), "SIM0001": (10.0, 21.0)},
        d[2]: {"SIM0003": (4.0, 54.0), "SIM0001": (10.0, 21.5)},
        d[3]: {"SIM0001": (15.0, 22.0)},
        d[4]: {"SIM0001": (15.0, 23.0)},
    }
    cash, daily, positions = 1000.0, [], []
    for day in d:
        cash += sum((order["notional"] if order["side"] == "sell" else -order["notional"]) - order["fee"] for order in orders if order["date"] == day)
        value = sum(amount * price for amount, price in holdings[day].values())
        daily.append({"date": day, "account": cash + value, "cash": cash, "value": value})
        positions.append({"date": day, "stocks": {code: {"amount": amount, "price": price, "weight": amount * price / (cash + value)} for code, (amount, price) in holdings[day].items()}})
    # The intent behind the orders (§187): one scheduled rebalance on the first session and one on the fourth; the
    # fourth's SIM0001 add filled only partly, and an extra order on the fifth had no decision.
    decisions = [
        {"date": d[0], "previous_quantities": {}, "target_quantities": {"SIM0003": 4.0, "SIM0001": 10.0}, "target_weights": {"SIM0003": 0.2, "SIM0001": 0.2}, "untradable_positions": []},
        {"date": d[3], "previous_quantities": {"SIM0003": 4.0, "SIM0001": 10.0}, "target_quantities": {"SIM0001": 16.0}, "target_weights": {"SIM0001": 0.35}, "untradable_positions": []},
    ]
    executions = [
        {"date": order["date"], "instrument": order["instrument"], "side": order["side"], "requested_quantity": 6.0 if (order["date"], order["instrument"]) == (d[3], "SIM0001") else order["quantity"], "filled_quantity": order["quantity"], "unfilled_quantity": 1.0 if (order["date"], order["instrument"]) == (d[3], "SIM0001") else 0.0, "notional": order["notional"], "execution_cost": order["fee"]}
        for order in orders
    ] + [{"date": d[4], "instrument": "SIM0002", "side": "buy", "requested_quantity": 1.0, "filled_quantity": 0.0, "unfilled_quantity": 1.0, "unfilled_reason": "limit up", "notional": 0.0, "execution_cost": 0.0}]
    industries = [{"date": day, "instrument": code, "industry": "Banks" if code == "SIM0001" else "Mining"} for day in d for code in holdings[day]]
    for row, day in zip(daily, d):
        row["turnover"] = 0.4 if day in (d[0], d[3]) else 0.0
    artifact = app.store.put({"dataset": dataset, "protocol": {"initial_cash": 1000.0}, "orders": orders, "positions": positions, "daily": daily, "allocation_decisions": decisions, "execution_orders": executions, "holding_attributes": industries}, kind="backtest", scope=scope)
    run = f"run-market-{split}"
    app.store.db.execute(
        "INSERT INTO runs (id, task_id, candidate, protocol, dataset, split, status, artifact_id, created, purpose) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (run, "study-market", "{}", "{}", dataset, split, "completed", artifact, 1.0, "backtest"),
    )
    app.store.db.commit()
    return run, d, daily


def test_bars_come_in_both_bases_with_each_sessions_state_as_known_at_its_close(app):
    dataset, dates = split_dataset(app)
    bars = app.market.bars(dataset, "SIM0003")
    by_day = {bar["date"]: bar for bar in bars["bars"]}
    assert len(by_day) == 100 and "adjusted" in bars["basis"]
    before, after = by_day[dates[44]], by_day[dates[46]]
    assert before["factor"] == 1.0 and after["factor"] == 2.0
    for bar in (before, after):
        assert bar["adjusted"]["close"] == pytest.approx(bar["traded"]["close"] * bar["factor"]), "traded = adjusted ÷ factor"
    assert after["traded"]["close"] < after["adjusted"]["close"], "after the split the quoted price is half the continuous one"
    assert [by_day[dates[i]]["member"] for i in (0, 49, 50)] == [True, True, False]
    assert [by_day[dates[i]]["tradable"] for i in (59, 60, 61)] == [None, False, True], "unknown before any event, then as recorded"
    assert by_day[dates[10]]["st"] is None
    window = app.market.bars(dataset, "SIM0003", start=dates[10], end=dates[19])
    assert [bar["date"] for bar in window["bars"]] == list(dates[10:20])
    with pytest.raises(Refusal, match="market_symbol"):
        app.market.bars(dataset, "SIM9999")


def test_holdings_add_up_to_the_accounts_change_and_trades_come_in_both_bases(app):
    dataset, dates = split_dataset(app)
    run, d, daily = receipt_run(app, dataset, dates)
    held = app.market.holdings(run)
    assert (held["split"], held["window"], held["start_equity"]) == ("track", [d[0], d[-1]], 1000.0)
    rows = {row["symbol"]: row for row in held["symbols"]}
    assert rows["SIM0003"]["days_held"] == 3 and rows["SIM0003"]["periods"] == 1
    assert rows["SIM0003"]["pnl"] == pytest.approx(220.0 - 200.0 - 2.0), "sold for 220, bought for 200, 2 in fees"
    assert rows["SIM0001"]["pnl"] == pytest.approx(15 * 23.0 - 200.0 - 110.0 - 1.5), "still held: its value at the window's end"
    assert sum(row["pnl"] for row in held["symbols"]) == pytest.approx(daily[-1]["account"] - 1000.0), "every symbol together is the account's change"
    one = app.market.holding(run, "SIM0003")
    assert [period["entry"] for period in one["periods"]] == [d[0]] and one["periods"][0]["exit"] == d[3]
    assert one["periods"][0]["fills"] == [d[0], d[3]]
    sold = next(fill for fill in one["fills"] if fill["side"] == "sell")
    assert sold["adjusted"] == {"price": 55.0, "quantity": 4.0}
    assert sold["traded"] == {"price": pytest.approx(27.5), "quantity": pytest.approx(8.0)}, "after the split: half the price, twice the shares"
    bought = next(fill for fill in one["fills"] if fill["side"] == "buy")
    assert bought["traded"] == {"price": pytest.approx(50.0), "quantity": pytest.approx(4.0)}, "before it, the bases agree"
    assert [weight["date"] for weight in one["weights"]] == list(d[:3])
    still = app.market.holding(run, "SIM0001")
    assert still["periods"][0]["exit"] is None and len(still["periods"][0]["fills"]) == 2


def test_what_is_not_there_is_refused_and_a_sealed_receipt_is_not_read(app):
    dataset, dates = split_dataset(app)
    run, _, _ = receipt_run(app, dataset, dates)
    with pytest.raises(Refusal, match="market_not_held"):
        app.market.holding(run, "SIM0005")
    with pytest.raises(Refusal, match="market_run"):
        app.market.holdings("run-nobody")
    sealed, _, _ = receipt_run(app, dataset, dates, split="accept", scope="accept")
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.market.holdings(sealed)


def test_the_service_serves_the_three_reads(app):
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    dataset, dates = split_dataset(app)
    run, d, _ = receipt_run(app, dataset, dates)
    with TestClient(create_service(app.store.root, app.settings)) as client:
        bars = client.get(f"/v1/market/{dataset}/SIM0003", params={"start": dates[40], "end": dates[49]})
        assert bars.status_code == 200 and len(bars.json()["bars"]) == 10
        assert client.get(f"/v1/runs/{run}/holdings").json()["start_equity"] == 1000.0
        one = client.get(f"/v1/runs/{run}/holdings/SIM0003").json()
        assert json.loads(json.dumps(one))["periods"][0]["exit"] == d[3]
        missing = client.get(f"/v1/runs/{run}/holdings/SIM0005")
        assert missing.status_code == 422 and missing.json()["code"] == "market_not_held"


def test_a_runs_rebalances_read_its_intent_and_fills_and_its_exposure_its_own_industries(app):
    """Platform design §187: each rebalance from the decision's previous and target holdings, with what filled; orders
    with no decision listed apart; holdings, the largest weights, cash and industries by day, as the run saw them."""
    dataset, dates = split_dataset(app)
    run, d, daily = receipt_run(app, dataset, dates)
    rows = {row["date"]: row for row in app.market.rebalances(run)["rebalances"]}
    first, fourth = rows[d[0]], rows[d[3]]
    assert [item["symbol"] for item in first["entered"]] == ["SIM0001", "SIM0003"] and first["holdings_after"] == 2
    assert first["cost"] == pytest.approx(2.0) and first["turnover"] == 0.4
    assert [item["symbol"] for item in fourth["exited"]] == ["SIM0003"] and fourth["exited"][0]["filled"] == "full"
    assert fourth["added"] == [{"symbol": "SIM0001", "notional": 110.0, "target_weight": 0.35, "filled": "partial"}], "an add that filled only partly says so"
    assert rows[d[4]]["unscheduled"] == [{"symbol": "SIM0002", "notional": 0.0, "target_weight": None, "filled": "none", "unfilled_reasons": ["limit up"]}]
    exposure = app.market.exposure(run)
    day = next(item for item in exposure["days"] if item["date"] == d[1])
    total = 4 * 52.0 + 10 * 21.0
    assert day["holdings"] == 2 and day["top_weight"] == pytest.approx(10 * 21.0 / daily[1]["account"]) and day["cash_weight"] == pytest.approx(daily[1]["cash"] / daily[1]["account"])
    industries = exposure["industries"]
    assert industries["names"] == ["Banks", "Mining"] and "current classification" in industries["basis"]
    assert sum(industries["weights"][1]) == pytest.approx(total / daily[1]["account"]), "industries share what is invested, cash apart"


def test_data_sources_list_each_connectors_snapshot_families_with_the_agents_that_use_it(app, monkeypatch):
    """Platform design §188: the built-in data connectors, each family of snapshots by its newest, read from the owners."""
    from test_tracking import earlier, source_with
    from test_tracking import market as downloaded_market

    from raqs.data_sources import data_sources

    frame, dates = downloaded_market()
    old = earlier(app, frame, dates)
    source_with(frame, monkeypatch)
    call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    split_dataset(app)
    found = {source["id"]: source for source in data_sources(app.datasets, app.assets)["sources"]}
    assert set(found) == {"simulated-market", "a-share-market", "ths-market"}
    assert found["ths-market"]["families"] == [] and found["ths-market"]["status"] == "needs_key"
    real = found["a-share-market"]
    assert real["status"] == "needs_network" and "Research Assistant" in real["agents"]
    [family] = real["families"]
    assert family["snapshots"] == 2 and family["ids"][0] == old["id"] and family["newest"]["end"] == dates[-1]
    assert family["newest"]["id"] == app.datasets.latest(old["id"])
    assert len(found["simulated-market"]["families"]) == 1 and found["simulated-market"]["status"] == "available"
