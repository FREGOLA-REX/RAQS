import copy

import pytest
from conftest import create

from raqs.contracts import Refusal
from raqs.performance import analyze, drawdowns
from raqs.trades import ledger


@pytest.fixture
def scaled_trade():
    fills = [
        {"date": "2024-01-02", "side": "buy", "quantity": 10, "price": 10, "fee": 1},
        {"date": "2024-01-03", "side": "buy", "quantity": 10, "price": 12, "fee": 1},
        {"date": "2024-01-04", "side": "sell", "quantity": 15, "price": 14, "fee": 2},
        {"date": "2024-01-05", "side": "sell", "quantity": 5, "price": 16, "fee": 1},
    ]
    for index, fill in enumerate(fills):
        fill.update(instrument="TEST", execution_sequence=index)
    observations = [(899, 10, 11), (778, 20, 13), (986, 5, 15), (1065, 0, 16)]
    daily, positions, previous, total_cost = [], [], 1000, 0
    for fill, (cash, quantity, close) in zip(fills, observations):
        account = cash + quantity * close
        total_cost += fill["fee"]
        daily.append({"date": fill["date"], "account": account, "cash": cash, "value": quantity * close,
                      "return": (account - previous + fill["fee"]) / previous,
                      "cost": fill["fee"] / previous, "total_cost": total_cost, "bench": 0.001})
        positions.append({"date": fill["date"], "stocks": {"TEST": {"amount": quantity, "price": close}} if quantity else {}})
        previous = account
    return {"daily": daily, "positions": positions, "orders": fills,
            "protocol": {"initial_cash": 1000, "fee_bps": 0, "slippage_bps": 0, "min_fee": 0},
            "metrics": {"total_execution_cost": 5}, "benchmark": {"requested": None, "effective": "TEST"}}


def test_fifo_scale_in_partial_exit_and_full_closure_reconcile(scaled_trade):
    result = ledger(scaled_trade)
    assert result["reconciliation"]["passed"]
    assert len(result["trades"]) == 1 and len(result["lot_matches"]) == 3
    trade = result["trades"][0]
    assert trade["status"] == "closed" and trade["open_quantity"] == 0
    assert trade["net_pnl"] == pytest.approx(65)
    assert trade["gross_pnl"] == pytest.approx(70)
    assert trade["fees"] == 5
    assert trade["average_entry_price"] == 11
    assert trade["average_exit_price"] == 14.5
    assert trade["holding_bars"] == 3
    assert result["lot_matches"][0]["quantity"] == 10
    assert result["lot_matches"][0]["net_pnl"] == pytest.approx(40 - 1 - 4 / 3)
    assert result["summary"]["closed_trades"] == 1
    assert result["summary"]["winning_trades"] == 1
    assert result["summary"]["profit_factor"] is None


def test_open_episode_keeps_partial_realization_and_remaining_entry_fees(scaled_trade):
    receipt = copy.deepcopy(scaled_trade)
    for key in ("daily", "positions", "orders"):
        receipt[key] = receipt[key][:3]
    receipt["metrics"]["total_execution_cost"] = 4
    result = ledger(receipt)
    trade = result["trades"][0]
    assert result["reconciliation"]["passed"]
    assert trade["status"] == "open" and trade["open_quantity"] == 5
    assert trade["realized_net_pnl"] == pytest.approx(46.5)
    assert trade["unrealized_net_pnl"] == pytest.approx(14.5)
    assert trade["net_pnl"] == pytest.approx(61)
    assert result["summary"]["win_rate"] is None
    assert result["summary"]["closed_net_pnl"] == 0
    assert result["summary"]["open_net_pnl"] == pytest.approx(61)


def test_interior_cash_corruption_and_unordered_opposing_fills_fail(scaled_trade):
    receipt = copy.deepcopy(scaled_trade)
    receipt["daily"][1]["cash"] += 3
    with pytest.raises(Refusal, match="trade_reconciliation"):
        analyze(receipt)
    receipt = copy.deepcopy(scaled_trade)
    receipt["orders"][1]["date"] = receipt["orders"][2]["date"]
    for fill in receipt["orders"]:
        fill.pop("execution_sequence")
    with pytest.raises(Refusal, match="trade_ordering"):
        ledger(receipt)


def test_performance_definitions_benchmark_and_config_have_real_effect(scaled_trade):
    base = analyze(scaled_trade)
    changed = analyze(scaled_trade, {"annualization": 365, "rolling_window": 3, "risk_free_annual": 0.1})
    assert base["trade_summary"]["total_net_pnl"] == 65
    assert base["relative"]["status"] == "reference_only"
    assert base["relative"]["beta"] is None
    assert all(r["sharpe"] is None for r in base["rolling"])
    assert changed["rolling"][-1]["sharpe"] is not None
    assert changed["risk"]["annual_volatility"] / base["risk"]["annual_volatility"] == pytest.approx((365 / 252) ** 0.5)
    assert base["execution_history_status"] == "unavailable_in_legacy_receipt"
    assert base["execution_orders"] == []
    receipt = copy.deepcopy(scaled_trade)
    previous = 1000
    for row in receipt["daily"]:
        row["bench"] = row["account"] / previous - 1
        previous = row["account"]
    receipt["benchmark"]["requested"] = "TEST"
    relative = analyze(receipt)["relative"]
    assert relative["beta"] == pytest.approx(1)
    assert relative["annual_alpha"] == pytest.approx(0)
    assert relative["relative_wealth_return"] == pytest.approx(0)


def test_drawdown_initial_capital_recovery_and_unrecovered_episodes():
    rows = [{"date": f"2024-01-0{i+1}", "account": value} for i, value in enumerate([90, 80, 100, 110, 105])]
    result = drawdowns(rows, 100)
    assert len(result) == 2
    assert result[0]["peak_date"] is None
    assert result[0]["depth"] == pytest.approx(-0.2)
    assert result[0]["underwater_bars"] == 2
    assert result[0]["recovery_date"] == "2024-01-03"
    assert result[0]["recovery_bars"] == 1
    assert result[1]["status"] == "unrecovered"
    assert result[1]["recovery_date"] is None


@pytest.mark.engine
def test_native_order_results_fees_partial_fills_and_fifo_account(app, research_request):
    from raqs.contracts import Candidate

    frame = app.datasets.frame(research_request.dataset)
    frame["volume"] = 2000
    meta = app.datasets.register(frame, {**app.datasets.metadata(research_request.dataset)["source"],
                                          "stress": "Small volume to verify native partial executions"})
    request = research_request.model_copy(update={"dataset": meta["id"]})
    task = create(app, request)
    response = app.engine.run(task, meta["id"], request.protocol, Candidate(name="partial", expression="$close/$close", top_k=2))
    receipt = app.store.artifact(response["artifact_id"])
    assert receipt["execution_orders"] and receipt["allocation_decisions"]
    assert any(r["status"] == "partial" for r in receipt["execution_orders"])
    assert all(r["filled_quantity"] <= r["requested_quantity"] + 1e-5 for r in receipt["execution_orders"])
    assert sum(r["fee"] for r in receipt["orders"]) == pytest.approx(receipt["metrics"]["total_execution_cost"])
    assert all(r["fee_basis"] == "native_combined_execution_cost" for r in receipt["orders"])
    report = analyze(receipt)
    assert report["reconciliation"]["passed"]
    assert report["execution_history_status"] == "native"
    assert report["risk"]["sharpe"] == pytest.approx(receipt["metrics"]["sharpe"])
