from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from conftest import create

from raqs.audit import reconcile
from raqs.contracts import Candidate, ExecutionSpec, Protocol, TaskRequest, UniverseSpec
from raqs.exchange import build_exchange
from raqs.limits import a_share_rate, limit_flags


def test_a_share_limits_follow_board_status_and_date():
    assert a_share_rate("SH600000", "2024-01-02", False) == 0.10
    assert a_share_rate("SH600000", "2024-01-02", True) == 0.05
    assert a_share_rate("SH600000", "2025-07-07", True) == 0.10
    assert a_share_rate("SZ300750", "2020-08-21", False) == 0.10 and a_share_rate("SZ300750", "2020-08-24", False) == 0.20
    assert a_share_rate("SH688981", "2019-07-22", True) == 0.20
    assert a_share_rate("BJ830799", "2024-01-02", False) == 0.30


def test_qlib_order_rates_do_not_carry_into_the_next_cash_reserve(monkeypatch):
    from qlib.backtest.exchange import Exchange

    base = 0.001, 0.002

    def initialize(exchange, *, open_cost, close_cost):
        exchange.open_cost, exchange.close_cost = open_cost, close_cost

    def native_deal(exchange, order, **_kwargs):
        if order.stock_id == "FAILED":
            raise ValueError("order could not be priced")
        return exchange.open_cost, exchange.close_cost

    monkeypatch.setattr(Exchange, "__init__", initialize)
    monkeypatch.setattr(Exchange, "deal_order", native_deal)
    protocol = Protocol(search_start="2024-01-02", search_end="2024-01-03", accept_start="2024-01-04", accept_end="2024-01-05", slippage_bps=0)
    exchange = build_exchange(
        Candidate(name="Rates", expression="$close"),
        protocol,
        pd.DataFrame(columns=["date", "instrument"]),
        None,
        slippage=lambda _day, code: 0 if code == "NORMAL" else 200,
        open_cost=base[0],
        close_cost=base[1],
    )
    start = pd.Timestamp("2024-01-02")
    assert exchange.deal_order(SimpleNamespace(start_time=start, stock_id="EXPENSIVE")) == pytest.approx((0.021, 0.022))
    assert (exchange.open_cost, exchange.close_cost) == base
    with pytest.raises(ValueError, match="order could not be priced"):
        exchange.deal_order(SimpleNamespace(start_time=start, stock_id="FAILED"))
    assert (exchange.open_cost, exchange.close_cost) == base
    assert exchange.deal_order(SimpleNamespace(start_time=start, stock_id="NORMAL")) == base


def test_a_bonus_issue_going_ex_is_no_limit_move():
    """Ten bonus shares for ten: the traded price halves overnight and the factor doubles. The exchange's reference
    price is the close ex-rights, so neither limit binds (finding 107); a real limit-down on the next day still does."""
    protocol = Protocol(search_start="2024-01-02", search_end="2024-01-04", accept_start="2024-01-05", accept_end="2024-01-08", price_limits="a_share")
    frame = pd.DataFrame(
        [
            {"date": "2024-01-02", "instrument": "SH600000", "open": 10.0, "close": 10.0, "factor": 1.0},
            {"date": "2024-01-03", "instrument": "SH600000", "open": 10.0, "close": 10.0, "factor": 2.0},
            {"date": "2024-01-04", "instrument": "SH600000", "open": 9.0, "close": 9.0, "factor": 2.0},
        ]
    )
    flags = limit_flags(frame, protocol).set_index(["date", "instrument"])
    ex = flags.loc[("2024-01-03", "SH600000")]
    assert ex.limit_down == pytest.approx(4.5) and ex.limit_up == pytest.approx(5.5)
    assert not ex.limit_sell and not ex.limit_buy, "the traded 5.00 is the reference price itself"
    assert flags.loc[("2024-01-04", "SH600000")].limit_sell, "4.50 traded is 10% under the 5.00 close"


def test_limits_use_the_previous_session_close_as_traded_and_round_to_the_fen():
    protocol = Protocol(search_start="2024-01-02", search_end="2024-01-03", accept_start="2024-01-04", accept_end="2024-01-05", price_limits="a_share")
    frame = pd.DataFrame(
        [
            {"date": "2024-01-02", "instrument": "SH600000", "open": 9.90, "close": 10.01, "factor": 1.0},
            {"date": "2024-01-03", "instrument": "SH600000", "open": 11.01, "close": 11.01, "factor": 1.0},
            # Adjusted prices: a factor of 2 doubles them; limits read the traded prices.
            {"date": "2024-01-02", "instrument": "SZ300750", "open": 200.0, "close": 200.0, "factor": 2.0},
            {"date": "2024-01-03", "instrument": "SZ300750", "open": 230.0, "close": 230.0, "factor": 2.0},
        ]
    )
    flags = limit_flags(frame, protocol).set_index(["date", "instrument"])
    main = flags.loc[("2024-01-03", "SH600000")]
    assert main.limit_up == pytest.approx(11.01) and main.limit_buy and not main.limit_sell, "10.01 x 1.1 = 11.011 rounds to 11.01, the open"
    wide = flags.loc[("2024-01-03", "SZ300750")]
    assert wide.limit_up == pytest.approx(120.0) and not wide.limit_buy, "a 15% gap on ChiNext is within its 20% limit"
    assert not flags.loc[("2024-01-02", "SH600000")].limit_buy, "no previous close, no limit"
    minute = pd.DataFrame(
        [
            {"date": "2024-01-02T14:55:00", "instrument": "SH600000", "open": 10.0, "close": 10.0},
            {"date": "2024-01-03T09:30:00", "instrument": "SH600000", "open": 10.6, "close": 10.9},
            {"date": "2024-01-03T09:35:00", "instrument": "SH600000", "open": 11.0, "close": 11.0},
        ]
    )
    bars = limit_flags(minute, protocol).set_index(["date", "instrument"])
    assert not bars.loc[("2024-01-03T09:30:00", "SH600000")].limit_buy and bars.loc[("2024-01-03T09:35:00", "SH600000")].limit_buy, "intraday bars use the previous session's close"


def limit_case(app, market, name, rule, engine="qlib"):
    """Every price flat except one name that jumps 5% at a close, ranking first, then opens 15% higher the next day."""
    frame = app.datasets.frame(market["id"])
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    frame = frame[frame.instrument.isin(codes[:3])].copy()
    rng = np.random.default_rng(3)
    for index, code in enumerate(codes[:3]):
        rows = frame.instrument == code
        # The jumping name drifts down until its jump, so it is never held before it.
        drift = -0.002 if index == 0 else 0.0
        path = (10.0 + index) * np.exp(np.cumsum(rng.normal(drift, 0.0005, rows.sum())))
        for column in ("open", "high", "low", "close"):
            frame.loc[rows, column] = path
    frame["instrument"] = frame.instrument.replace({codes[0]: name})
    jump = dates[40]
    after = dates[dates.index(jump) + 1]
    target = frame.instrument == name
    frame.loc[target & (frame.date == jump), ["close", "high"]] *= 1.05
    frame.loc[target & (frame.date > jump), ["open", "high", "low", "close"]] *= 1.05 * 1.15
    frame = frame.drop(columns=[column for column in frame.columns if column not in {"date", "instrument", "open", "high", "low", "close", "volume", "available_at"}])
    meta = app.datasets.register(frame, {"name": "Limit gap case", "kind": "simulated", "limitations": ["Constructed gap; tests execution rules"]})
    protocol = Protocol(search_start=dates[20], search_end=dates[60], accept_start=dates[61], accept_end=dates[-1], price_limits=rule, execution=ExecutionSpec(engine=engine))
    task = create(app, TaskRequest(objective="Price limits, not gain", dataset=meta["id"], protocol=protocol))
    candidate = Candidate(name="one-bar momentum", expression="$close/Ref($close,1)-1", top_k=1)
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])
    return receipt, after


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_buy_at_limit_up_does_not_fill_in_either_engine_and_the_audit_checks_it(app, market, engine):
    receipt, after = limit_case(app, market, "SH600000", "flat", engine)
    assert not [fill for fill in receipt["orders"] if fill["date"] == after and fill["instrument"] == "SH600000" and fill["side"] == "buy"], "the opening gap is at limit-up"
    assert receipt["execution"]["price_limits"]["rule"] == "flat"
    audit = reconcile(receipt, app.datasets)
    assert audit["checks"]["price_limits"] and audit["numeric_checks_passed"], {key: value for key, value in audit["checks"].items() if value is not True}
    wide, after = limit_case(app, market, "SZ300750", "a_share", engine)
    assert [fill for fill in wide["orders"] if fill["date"] == after and fill["instrument"] == "SZ300750" and fill["side"] == "buy"], "ChiNext allows 20%"
    tampered = {**receipt, "orders": [*receipt["orders"], {**receipt["orders"][0], "date": after, "instrument": "SH600000", "side": "buy"}]}
    assert not reconcile(tampered, app.datasets)["checks"]["price_limits"]


def side_case(app, market, engine, gap, *, leaves_universe=False):
    """Three names under a flat 9.5% limit, one-bar momentum holding one. B leads every day until A jumps 5% at a
    close; A is bought at the next open, has a flat day, and B leads again, so the open after sells A and buys B. A
    opens that day at `gap` times its last close."""
    frame = app.datasets.frame(market["id"])
    dates = sorted(frame.date.unique())
    a, b, c = sorted(frame.instrument.unique())[:3]
    frame = frame[frame.instrument.isin([a, b, c])].copy()
    steps = np.arange(len(dates))
    paths = {a: 10.0 * 0.999**steps, b: 11.0 * 1.0005**steps, c: 12.0 * 0.9995**steps}
    jump = 40
    bought, sold = dates[jump + 1], dates[jump + 2]
    paths[a][jump:] *= 1.05
    paths[a][jump + 1] = paths[a][jump]
    paths[a][jump + 2:] = paths[a][jump + 1] * gap
    for code, path in paths.items():
        rows = frame.instrument == code
        for column in ("open", "high", "low", "close"):
            frame.loc[rows, column] = path[[dates.index(day) for day in frame.loc[rows, "date"]]]
    frame = frame[["date", "instrument", "open", "high", "low", "close", "volume"]]
    attributes = None
    if leaves_universe:
        attributes = pd.DataFrame([
            {"instrument": code, "field": "member", "value": True, "effective_at": dates[0] + "T00:00:00+08:00", "available_at": dates[0] + "T00:00:00+08:00"}
            for code in (a, b, c)
        ] + [{"instrument": a, "field": "member", "value": False, "effective_at": sold + "T00:00:00+08:00", "available_at": sold + "T00:00:00+08:00"}])
    meta = app.datasets.register(frame, {"name": "Limit side case", "kind": "simulated", "limitations": ["Constructed gaps; tests execution rules"]}, attributes=attributes, attributes_source={"name": "Membership fixture", "kind": "simulated"} if leaves_universe else None)
    protocol = Protocol(search_start=dates[20], search_end=dates[60], accept_start=dates[61], accept_end=dates[-1], price_limits="flat", fee_bps=0, slippage_bps=0, execution=ExecutionSpec(engine=engine), universe=UniverseSpec(require_member=leaves_universe))
    task = create(app, TaskRequest(objective="Price limits by side, not gain", dataset=meta["id"], protocol=protocol))
    candidate = Candidate(name="one-bar momentum", expression="$close/Ref($close,1)-1", top_k=1)
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])
    return receipt, a, b, bought, sold, paths[a][jump + 2]


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_limit_blocks_one_side_so_a_holding_at_limit_up_is_sold(app, market, engine):
    """Platform design §221: Qlib made no order for a name either limit marked, so a holding opening at limit-up was
    held. A sale at limit-up fills at the limit price; only a buy is blocked there."""
    receipt, a, b, bought, sold, price = side_case(app, market, engine, 1.12)
    assert [fill["price"] for fill in receipt["orders"] if fill["instrument"] == a and fill["side"] == "buy" and fill["date"][:10] == bought[:10]], "A is bought the open after its jump"
    sale = [fill for fill in receipt["orders"] if fill["instrument"] == a and fill["side"] == "sell" and fill["date"][:10] == sold[:10]]
    assert sale and sale[0]["price"] == pytest.approx(price), "the whole holding sells at the limit-up open"
    assert [fill for fill in receipt["orders"] if fill["instrument"] == b and fill["side"] == "buy" and fill["date"][:10] == sold[:10]]


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_sale_at_limit_down_fails_and_says_why(app, market, engine):
    receipt, a, b, bought, sold, price = side_case(app, market, engine, 0.88)
    assert not [fill for fill in receipt["orders"] if fill["instrument"] == a and fill["side"] == "sell" and fill["date"][:10] == sold[:10]]
    stopped = [order for order in receipt["execution_orders"] if order["instrument"] == a and order["side"] == "sell" and order["date"][:10] == sold[:10]]
    assert stopped and stopped[0]["unfilled_reason"].startswith("Limit-down"), stopped


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_top_name_at_limit_up_keeps_its_slot_and_its_buy_fails(app, market, engine):
    """The limit at the fill bar is not known when the order is placed: the name stays selected and its buy fails,
    rather than its slot passing to the next name at the same open (§221). Cash is left, as an order placed before the
    open would leave it."""
    receipt, *_ = limit_case(app, market, "SH600000", "flat", engine)
    after = sorted({order["date"] for order in receipt["execution_orders"] if order["instrument"] == "SH600000" and order["side"] == "buy"})
    assert after, "a buy of the gapping name is placed"
    day = after[0]
    stopped = [order for order in receipt["execution_orders"] if order["date"] == day and order["instrument"] == "SH600000"]
    assert stopped[0]["unfilled_reason"].startswith("Limit-up")
    assert not [fill for fill in receipt["orders"] if fill["date"] == day and fill["side"] == "buy"], "no other name takes its slot"

def test_cerebro_can_sell_a_trading_holding_that_leaves_the_universe(app, market):
    receipt, a, _, bought, sold, _ = side_case(app, market, "cerebro", 1, leaves_universe=True)
    assert any(fill["instrument"] == a and fill["side"] == "buy" and fill["date"][:10] == bought[:10] for fill in receipt["orders"])
    assert any(fill["instrument"] == a and fill["side"] == "sell" and fill["date"][:10] == sold[:10] for fill in receipt["orders"])
    assert not any(fill["instrument"] == a and fill["side"] == "buy" and fill["date"][:10] >= sold[:10] for fill in receipt["orders"])
