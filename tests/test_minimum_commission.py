"""Commission floors are independent of slippage/tax, through the real engine entry."""

import copy
import logging
from collections import defaultdict

import pandas as pd
import pytest
from conftest import create

from raqs.audit import reconcile
from raqs.contracts import Candidate, ExecutionSpec, Protocol, Refusal, TaskRequest, UniverseSpec
from raqs.data import simulated_market


@pytest.mark.engine
@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
@pytest.mark.parametrize("initial_cash", [1000, 10000])
def test_minimum_commission_adds_to_other_execution_charges(app, engine, initial_cash):
    frame, source = simulated_market(198, assets=3, days=16)
    dates = sorted(frame.date.unique())
    frame[["open", "high", "low", "close"]] = 10.0
    frame["volume"] = 1000000
    codes = sorted(frame.instrument.unique())
    attributes = []
    for i, code in enumerate(codes):
        for day, score in [(dates[0], 3 - i), (dates[6], i + 1)]:
            stamp = day + "T15:00:00+08:00"
            attributes.append({"instrument": code, "field": "research_score", "value": float(score),
                               "effective_at": stamp, "available_at": stamp})
        stamp = dates[0] + "T00:00:00+08:00"
        attributes.append({"instrument": code, "field": "member", "value": True,
                           "effective_at": stamp, "available_at": stamp})
    dataset = app.datasets.register(
        frame, {**source, "mechanism": "Fixed prices and ranking reversal isolate commission arithmetic, not alpha"},
        attributes=pd.DataFrame(attributes), attributes_source={"kind": "simulated", "name": "Commission test membership"},
    )
    protocol = Protocol(
        train_end=dates[1], search_start=dates[2], search_end=dates[12],
        accept_start=dates[13], accept_end=dates[-1], initial_cash=initial_cash,
        fee_bps=25, slippage_bps=20, min_fee=5, sell_tax_bps=30,
        trade_unit=1, max_weight=0.7, universe=UniverseSpec(require_member=True),
        execution=ExecutionSpec(engine=engine, price="next_open"),
    )
    request = TaskRequest(objective="Check the agreed commission floor and additional charges", dataset=dataset["id"], protocol=protocol)
    study = create(app, request)
    result = app.engine.run(study, dataset["id"], protocol, Candidate(name="fixed-price switch", expression="$research_score", top_k=1))
    receipt = app.store.artifact(result["artifact_id"])
    fills = receipt["orders"]
    assert {fill["side"] for fill in fills} == {"buy", "sell"}
    commissions = [fill["notional"] * 0.0025 for fill in fills]
    assert any(value < 5 for value in commissions)
    if initial_cash == 10000:
        assert any(value > 5 for value in commissions)
    for fill in fills:
        # Stated per-order contract, independent of execution/audit implementation.
        notional = fill["quantity"] * fill["price"]
        expected = max(5, notional * 0.0025) + notional * 0.002
        if fill["side"] == "sell":
            expected += notional * 0.003
        assert fill["fee"] == pytest.approx(expected, abs=1e-8)
    assert receipt["execution"]["minimum_fee_basis"] == "commission"
    assert all(row["cash"] >= -1e-8 for row in receipt["daily"])
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"], audit["exceptions"][:3]
    assert audit["cash_charge_reconciliation"]["minimum_fee_basis"] == "commission"
    missing = copy.deepcopy(receipt)
    del missing["orders"][0]["fee"]
    assert reconcile(missing, app.datasets)["checks"]["per_fill_fees"] is None
    from raqs.trades import ledger

    with pytest.raises(Refusal, match="actual charge"):
        ledger(missing)


@pytest.mark.parametrize("cash,slippage,quantity", [(100, 10, 94), (100, 0, 95), (5, 10, 0), (4.99, 0, 0)])
def test_native_qlib_cash_quote_reserves_commission_without_charging_unfilled_orders(monkeypatch, research_request, cash, slippage, quantity):
    from qlib.backtest.decision import Order
    from qlib.backtest.exchange import Exchange
    from qlib.backtest.position import Position

    from raqs.exchange import build_exchange

    # Supply a fixed quote without loading a provider; actual Qlib volume/lot/cash
    # methods and Position remain in use. Full provider runs are covered above.
    def fixed_quote(exchange, **parameters):
        exchange.__dict__.update(parameters)
        exchange.logger = logging.getLogger("minimum-commission-test")
        exchange.trade_unit, exchange.trade_w_adj_price = 1, False
        exchange.buy_vol_limit = exchange.sell_vol_limit = None
        exchange.get_deal_price = lambda *args, **kwargs: 1.0
        exchange.get_volume = lambda *args, **kwargs: 1000000.0
        exchange.get_factor = lambda *args, **kwargs: 1.0

    monkeypatch.setattr(Exchange, "__init__", fixed_quote)
    protocol = research_request.protocol.model_copy(update={"fee_bps": 0, "min_fee": 5, "slippage_bps": slippage})
    exchange = build_exchange(
        Candidate(name="cash-bound", expression="$close"), protocol,
        pd.DataFrame(columns=["date", "instrument"]), None,
        open_cost=slippage / 10000, close_cost=slippage / 10000, min_cost=5, impact_cost=0,
    )
    day = pd.Timestamp("2026-01-05")
    order = Order("TEST", 200, Order.BUY, day, day)
    position, dealt = Position(cash=cash), defaultdict(float)
    price, value, charge = exchange._calc_trade_info_by_order(order, position, dealt)
    assert order.deal_amount == quantity and order.amount == 200
    assert price == 1 and value == quantity
    assert charge == pytest.approx(5 + value * slippage / 10000 if quantity else 0)
    assert value + charge <= cash + 1e-9
    assert position.get_cash() == cash and not dealt
    assert exchange.min_cost == 5
