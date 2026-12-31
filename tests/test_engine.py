import json

import numpy as np
import pytest
from conftest import admit, create

from raqs.contracts import Candidate, Refusal

pytestmark = pytest.mark.engine


def result(app, research_request, candidate):
    task = create(app, research_request)
    response = app.engine.run(task, research_request.dataset, research_request.protocol, candidate)
    return task, response, app.store.artifact(response["artifact_id"], task_id=task)


def test_native_qlib_accounting_prices_and_fees(app, research_request, candidate):
    from raqs.audit import reconcile

    task, response, output = result(app, research_request, candidate)
    assert output["versions"]["qlib"]
    assert output["source"]["kind"] == "simulated"
    assert output["orders"]
    frame = app.datasets.frame(research_request.dataset).set_index(["date", "instrument"])
    traded_value = 0
    for order in output["orders"]:
        observation = frame.loc[(order["date"], order["instrument"])]
        assert order["price"] == pytest.approx(observation.open, rel=2e-6)
        assert order["quantity"] <= observation.volume * 0.05 + 1e-3
        traded_value += order["price"] * order["quantity"]
    fees = traded_value * (research_request.protocol.fee_bps + research_request.protocol.slippage_bps) / 10000
    assert output["metrics"]["total_execution_cost"] == pytest.approx(fees, rel=1e-5)
    checked = reconcile(output, app.datasets)
    parts = checked["recomputed"]["cash_cost_components"]
    assert sum(parts.values()) == pytest.approx(sum(order["fee"] for order in output["orders"]), rel=1e-8)
    assert parts["commission"] == pytest.approx(traded_value * research_request.protocol.fee_bps / 10000)
    assert parts["cash_slippage_charge"] == pytest.approx(traded_value * research_request.protocol.slippage_bps / 10000)
    assert output["metrics"]["net_return"] == pytest.approx(
        output["daily"][-1]["account"] / research_request.protocol.initial_cash - 1
    )
    cached = app.engine.run(task, research_request.dataset, research_request.protocol, candidate)
    assert cached["cached"] and cached["artifact_id"] == response["artifact_id"]
    assert cached["execution"] == response["execution"]
    assert cached["benchmark"] == response["benchmark"]
    assert output["risk_audit"]["compliant"]
    previous = research_request.protocol.initial_cash
    observed_turnover = 0.0
    for day in output["daily"]:
        notional = sum(order["price"] * order["quantity"] for order in output["orders"] if order["date"] == day["date"])
        observed_turnover += notional / previous
        previous = day["account"]
    assert output["metrics"]["turnover"] == pytest.approx(observed_turnover, rel=1e-5)
    assert "not divided by two" in output["units"]["turnover"]


def test_sparse_qualifying_signals_do_not_concentrate_cash_above_per_name_cap(app, research_request):
    spec = Candidate(
        name="sparse-positive",
        expression="Ref($close,1)/Ref($close,6)-1",
        top_k=4,
        rebalance_every=5,
        min_signal=0,
    )
    _, response, output = result(app, research_request, spec)
    assert output["orders"]
    assert response["risk_audit"]["compliant"]
    assert output["risk_audit"]["maximum_open_weight"] <= research_request.protocol.max_weight + 1e-6
    assert output["benchmark"] == {"requested": None, "effective": "equal_weight_universe", "basis": "equal_weight_eligible_universe"}


def test_unfillable_risk_reduction_is_reported_as_forced_and_does_not_disqualify(app, research_request):
    """A cap breach the market left no volume to trade away is listed with its cause; it is not the strategy's
    breach, so the run stays feasible and can be selected (platform design §36.10, definition 11)."""
    frame = app.datasets.frame(research_request.dataset)
    dates = sorted(frame.date.unique())
    gap = dates[dates.index(research_request.protocol.search_start) + 5]
    frame.loc[frame.date >= gap, ["open", "high", "low", "close"]] *= 1.2
    frame.loc[frame.date >= gap, "volume"] = 1
    source = {
        **app.datasets.metadata(research_request.dataset)["source"],
        "stress": "Opening gap followed by unfillable volume; mechanical risk test, not market evidence",
    }
    metadata = app.datasets.register(frame, source)
    request = research_request.model_copy(
        update={
            "dataset": metadata["id"],
            "protocol": research_request.protocol.model_copy(update={"limit_threshold": None}),
        }
    )
    candidate = Candidate(name="constant-allocation-risk-test", expression="$close/$close", top_k=2)
    _, response, output = result(app, request, candidate)
    risk = output["risk_audit"]
    assert risk["breaches"] and all(b["date"] >= gap for b in risk["breaches"])
    assert all(b["forced"] and b["cause"] in {"no trading at that bar", "the sale filled only in part"} for b in risk["breaches"]), risk["breaches"][:3]
    assert response["risk_audit"]["compliant"] and risk["forced_breaches"] == len(risk["breaches"])
    context = admit(app, request).context()
    search = app.registry.call(
        "optimize.search",
        {
            "expression_template": "$close/$close+{offset}",
            "parameters": {"offset": [0]},
            "candidate": {"top_k": 2},
            "max_candidates": 1,
        },
        context,
    )
    assert search["candidates"][0]["risk_audit"]["compliant"]
    assert search["best_run_id"] == search["candidates"][0]["run_id"]
    assert search["candidates"][0]["artifact_id"]


def test_valid_no_trade_result_is_not_an_engine_failure(app, research_request, candidate):
    _, _, original = result(app, research_request, candidate)
    _, _, output = result(app, research_request, candidate.model_copy(update={"min_signal": 1e6}))
    assert output["orders"] == []
    assert output["metrics"]["net_return"] == pytest.approx(0)
    assert output["metrics"]["total_execution_cost"] == 0
    for metric in ("ic", "rank_ic", "icir", "ic_days", "label_pairs"):
        assert output["metrics"][metric] == original["metrics"][metric]
    assert output["factor_evaluation"]["portfolio_filter_applied"] is False


def test_the_portfolio_forms_on_the_first_session_it_can_act_whatever_the_schedule(app, research_request):
    """Formation (platform design §36.13, definition 33): a window that opens before the signal's lookback is complete,
    or between scheduled dates, does not leave the account in cash until the next scheduled rebalance. Every cycle
    offset forms on the same session, and the schedule sets the rebalances after it, so offsets differ only in phase."""
    from raqs.contracts import RebalanceSpec

    days = sorted(app.datasets.frame(research_request.dataset).date.unique())
    search = days[days.index(research_request.protocol.search_start):days.index(research_request.protocol.search_end) + 1]

    def run(expression, offset):
        spec = Candidate(name=f"formation-{offset}", expression=expression, top_k=2, rebalance=RebalanceSpec(unit="session", every=10, session_offset=offset))
        _, _, output = result(app, research_request, spec)
        traded = [day["date"] for day in output["daily"] if (day.get("turnover") or 0) > 0]
        return output["execution"]["rebalance_dates"], traded[0]

    # A 30-session lookback has no signal on the bar before the first search session, only from the next one.
    late = "$close/Ref($close,30)-1"
    for offset in (0, 5):
        dates, first = run(late, offset)
        assert first == dates[0] == search[1], "formation on the first session whose decision has a signal"
        assert dates[1:] == [day for index, day in enumerate(search) if index > 1 and (index - offset) % 10 == 0], "then the cycle"
    # With a signal from the start, a later cycle start still forms on the first session.
    dates, first = run("$close/Ref($close,5)-1", 5)
    assert first == dates[0] == search[0] and dates[1] == search[5]
    # The measurement's first formation holds a rule back until then, so rules with different lookbacks start together.
    held = research_request.model_copy(update={"protocol": research_request.protocol.model_copy(update={"first_formation": search[1]})})
    _, _, output = result(app, held, Candidate(name="held", expression="$close/Ref($close,5)-1", top_k=2, rebalance=RebalanceSpec(unit="session", every=10)))
    traded = [day["date"] for day in output["daily"] if (day.get("turnover") or 0) > 0]
    assert traded[0] == output["execution"]["rebalance_dates"][0] == search[1], "formed on the first formation session, as the 30-session rule did"


def test_records_with_the_retired_initialize_option_still_read_and_keep_their_configuration():
    from raqs.contracts import RebalanceSpec
    from raqs.strategies import configuration

    stored = {"unit": "session", "every": 10, "session_offset": 3, "initialize": False}
    assert RebalanceSpec.model_validate(stored) == RebalanceSpec(unit="session", every=10, session_offset=3)
    body = {"name": "x", "expression": "$close", "top_k": 5}
    assert configuration({**body, "rebalance": stored}) == configuration({**body, "rebalance": {**stored, "initialize": True}})


def test_account_audit_reconciles_all_raw_rows_and_detects_interior_or_fill_corruption(
    app, research_request, candidate
):
    import copy

    from raqs.context import WorkspaceContext

    task, response, output = result(app, research_request, candidate)
    ctx = app.studies.context(task)
    audit = app.registry.call("account.audit", {"artifact_id": response["artifact_id"]}, ctx)
    assert audit["numeric_checks_passed"]
    # Named by its run, the same receipt is audited (C1 on r47: the run id read as unknown and the account as unreconciled).
    by_run = app.registry.call("account.audit", {"artifact_id": response["run_id"]}, ctx)
    assert by_run["numeric_checks_passed"] and by_run["input_sha256"] == audit["input_sha256"]
    with pytest.raises(Refusal, match="not a completed run of this study; name a backtest by its artifact_id"):
        app.registry.call("account.audit", {"artifact_id": "run-" + "0" * 24}, ctx)
    assert audit["coverage"]["daily_rows"] == len(output["daily"])
    assert audit["coverage"]["fills"] == len(output["orders"])
    assert audit["constraints_compliant"]
    for period in audit["annual_cash_charges"]["periods"]:
        fills = [order for order in output["orders"] if order["date"].startswith(period["year"])]
        assert period["fills"] == len(fills)
        for side, totals in period["by_side"].items():
            side_fills = [fill for fill in fills if fill["side"] == side]
            assert totals["fills"] == len(side_fills)
            assert totals["filled_notional"] == pytest.approx(sum(fill["quantity"] * fill["price"] for fill in side_fills))
        assert period["recorded_total"] == pytest.approx(sum(order["fee"] for order in fills))
        assert period["modeled_total"] == pytest.approx(period["recorded_total"])
        assert period["aggregate_residual"] == pytest.approx(0)
        assert period["sum_daily_charge_rate"] == pytest.approx(sum(row["cost"] for row in output["daily"] if row["date"].startswith(period["year"])))
    workspace = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    workspace_audit = app.registry.call("account.audit", {"artifact_id": response["run_id"]}, workspace)
    assert workspace_audit["annual_cash_charges"] == audit["annual_cash_charges"]
    assert workspace_audit["input_sha256"] == audit["input_sha256"]
    assert app.store.artifact_meta(workspace_audit["artifact_id"])["task_id"] is None
    sealed = app.store.put(output, kind="backtest", scope="accept", task_id=task)
    with pytest.raises(Refusal, match="A final evaluation is not search feedback"):
        app.registry.call("account.audit", {"artifact_id": sealed}, workspace)
    wrong_day = copy.deepcopy(output)
    wrong_day["daily"][5]["account"] += 100
    wrong_fill = copy.deepcopy(output)
    wrong_fill["orders"][0]["price"] *= 1.02
    wrong_fees = copy.deepcopy(output)
    wrong_fees["orders"][0]["fee"] += 1
    wrong_fees["orders"][1]["fee"] -= 1
    for altered, expected_check in ((wrong_day, "account_returns"), (wrong_fill, "open_fill_prices"), (wrong_fees, "per_fill_fees")):
        ref = app.store.put(altered, kind="backtest", task_id=task)
        checked = app.registry.call("account.audit", {"artifact_id": ref}, ctx)
        assert not checked["numeric_checks_passed"]
        assert checked["checks"][expected_check] is False
        if altered is wrong_fees:
            assert checked["checks"]["total_execution_cost"], "offsetting errors leave the aggregate unchanged"
            assert checked["cash_charge_reconciliation"]["mismatched_fills"] == 2
            assert checked["cash_charge_reconciliation"]["maximum_absolute_fill_residual"] == pytest.approx(1)
    historical = copy.deepcopy(output)
    for fill in historical["orders"]:
        del fill["fee"]
    ref = app.store.put(historical, kind="backtest", task_id=task)
    incomplete = app.registry.call("account.audit", {"artifact_id": ref}, ctx)
    assert incomplete["checks"]["per_fill_fees"] is None, "unrecorded fill charges cannot be declared verified"
    assert incomplete["cash_charge_reconciliation"]["checked_fills"] == 0
    assert all(period["recorded_total"] is None and period["aggregate_residual"] is None
               for period in incomplete["annual_cash_charges"]["periods"] if period["fills"])


def test_frequency_is_actually_consumed_and_fees_affect_results(app, research_request, candidate):
    _, _, slower = result(app, research_request, candidate.model_copy(update={"rebalance_every": 5}))
    days = [r["date"] for r in slower["daily"]]
    assert all(days.index(order["date"]) % 5 == 0 for order in slower["orders"])
    _, _, costly = result(
        app,
        research_request.model_copy(
            update={"protocol": research_request.protocol.model_copy(update={"fee_bps": 50})}
        ),
        candidate,
    )
    _, _, free = result(
        app,
        research_request.model_copy(
            update={
                "protocol": research_request.protocol.model_copy(update={"fee_bps": 0, "slippage_bps": 0})
            }
        ),
        candidate,
    )
    assert costly["metrics"]["total_execution_cost"] > free["metrics"]["total_execution_cost"]
    assert costly["metrics"]["net_return"] < free["metrics"]["net_return"]


def test_future_window_changes_do_not_change_search_results(app, research_request, candidate):
    _, _, before = result(app, research_request, candidate)
    frame = app.datasets.frame(research_request.dataset)
    future = frame.date >= research_request.protocol.accept_start
    frame.loc[future, ["open", "high", "low", "close"]] *= 3
    source = app.datasets.metadata(research_request.dataset)["source"]
    changed = app.datasets.register(frame, source)
    _, _, after = result(app, research_request.model_copy(update={"dataset": changed["id"]}), candidate)
    assert before["orders"] == after["orders"]
    assert before["metrics"] == after["metrics"]


def test_ridge_training_is_purged_and_reproducible(app, research_request, candidate):
    spec = candidate.model_copy(
        update={"model": "ridge", "extra_features": ("Mean($volume,5)/Mean($volume,20)",)}
    )
    _, _, output = result(app, research_request, spec)
    assert output["training"]["training_rows"] >= 20
    assert (
        output["training"]["training_signal_cutoff"]
        < research_request.protocol.train_end
        < research_request.protocol.search_start
    )
    assert all(np.isfinite(output["training"]["coefficients"]))


def test_future_expression_fails_before_engine_run(app, research_request):
    task = create(app, research_request)
    with pytest.raises(Refusal, match="expression_window|expression_future"):
        app.engine.run(
            task,
            research_request.dataset,
            research_request.protocol,
            Candidate(name="bad", expression="Ref($close,-1)"),
        )
    assert app.store.db.execute("SELECT count(*) FROM runs").fetchone()[0] == 0


def test_an_experiment_may_run_as_long_as_its_study_wall_budget(app, research_request, monkeypatch):
    import raqs.backtest as backtest

    request = research_request.model_copy(update={"budget": research_request.budget.model_copy(update={"wall_seconds": 1234})})
    task = create(app, request)
    limits = []

    def bounded(args, payload, timeout, *rest, **options):
        limits.append(timeout)
        raise Refusal("runtime_timeout", f"Exceeded {timeout:g} seconds")

    monkeypatch.setattr(backtest, "process", bounded)
    with pytest.raises(Refusal, match="runtime_timeout"):
        app.engine.run(task, request.dataset, request.protocol, Candidate(name="momentum", expression="$close/Ref($close,5)-1"))
    assert limits == [1234]


def test_without_a_named_benchmark_the_eligible_universe_is_the_benchmark(app, research_request):
    from raqs.universe import equal_weight_returns, select

    _, _, receipt = result(app, research_request, Candidate(name="momentum", expression="$close/Ref($close,5)-1", top_k=2))
    assert receipt["benchmark"] == {"requested": None, "effective": "equal_weight_universe", "basis": "equal_weight_eligible_universe"}
    frame = app.datasets.frame(research_request.dataset)
    pool = select(frame, app.datasets.pit_attributes(research_request.dataset), research_request.protocol.universe, research_request.protocol.region, boundary="close", metadata=app.datasets.metadata(research_request.dataset))
    expected = equal_weight_returns(frame, pool)
    measured = [(row["date"][:10], row["bench"]) for row in receipt["daily"][1:8]]
    assert all(value == pytest.approx(expected[day], abs=1e-9) for day, value in measured), measured
    assert receipt["metrics"]["information_ratio"] is not None


def test_a_split_reads_as_continuous_adjusted_prices_and_trades_in_whole_traded_lots(app, research_request):
    """One stock splits 2:1 inside the search period: stored prices halve and volume doubles, with factor 2 recorded.
    Studies read the original continuous series; the strategy's result barely moves; lots stay whole in traded shares."""
    from raqs.audit import reconcile
    from raqs.contracts import Protocol, TaskRequest
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=71, assets=6, days=100)
    dates = sorted(frame.date.unique())
    split = dates[45]
    after = (frame.instrument == "SIM0003") & (frame.date >= split)
    stored = frame.copy()
    stored.loc[after, ["open", "high", "low", "close"]] /= 2
    stored.loc[after, "volume"] *= 2
    original = app.datasets.register(frame, source)
    adjusted = app.datasets.register(stored, {**source, "name": "split", "adjustment_factors": {"SIM0003": [[split, 2.0]]}})
    read = app.datasets.frame(adjusted["id"])
    assert read.loc[read.instrument == "SIM0003", "close"].to_numpy() == pytest.approx(frame.loc[frame.instrument == "SIM0003", "close"].to_numpy())
    assert set(read.loc[(read.instrument == "SIM0003") & (read.date >= split), "factor"]) == {2.0}
    assert set(read.loc[(read.instrument != "SIM0003") | (read.date < split), "factor"]) == {1.0}

    def run(meta):
        request = research_request.model_copy(update={"dataset": meta["id"]})
        task = create(app, request)
        response = app.engine.run(task, request.dataset, request.protocol, Candidate(name="momentum", expression="$close/Ref($close,5)-1", top_k=3))
        return app.store.artifact(response["artifact_id"], task_id=task)

    base, split_run = run(original), run(adjusted)
    assert split_run["metrics"]["net_return"] == pytest.approx(base["metrics"]["net_return"], abs=0.005), "a split does not change the strategy"
    assert reconcile(split_run, app.datasets)["checks"]["trade_units"], "lots are whole in traded shares"
    # The native engine (close fills, price slippage, minute bars) trades adjusted data in traded-share lots too.
    native = Protocol(**{**research_request.protocol.model_dump(), "execution": {"price": "next_close"}})
    closes = []
    for meta in (original, adjusted):
        request = TaskRequest(objective=research_request.objective, dataset=meta["id"], protocol=native)
        task = create(app, request)
        # Holding every name keeps rebalancing the split name after its split.
        response = app.engine.run(task, request.dataset, request.protocol, Candidate(name="all names", expression="$close/Ref($close,5)-1", top_k=6))
        closes.append(app.store.artifact(response["artifact_id"], task_id=task))
    assert closes[0]["engine"]["name"] == "cerebro" and closes[1]["metrics"]["net_return"] == pytest.approx(closes[0]["metrics"]["net_return"], abs=0.005)
    audit = reconcile(closes[1], app.datasets)
    assert audit["checks"]["trade_units"] and audit["checks"]["per_fill_fees"], [e for e in audit["exceptions"] if e["check"] in {"trade_units", "per_fill_fees"}]
    assert any(fill["instrument"] == "SIM0003" and fill["date"] >= split for fill in closes[1]["orders"]), "the split name traded after its split"



def test_cash_components_reconcile_sell_tax_and_a_binding_minimum_charge(app, research_request, candidate):
    from raqs.audit import reconcile

    protocol = research_request.protocol.model_copy(update={"min_fee": 200.0, "sell_tax_bps": 10.0})
    _, _, receipt = result(app, research_request.model_copy(update={"protocol": protocol}), candidate)
    checked = reconcile(receipt, app.datasets)
    parts = checked["recomputed"]["cash_cost_components"]
    sold = sum(order["price"] * order["quantity"] for order in receipt["orders"] if order["side"] == "sell")
    assert sold > 0 and parts["sell_tax"] == pytest.approx(sold * 0.001)
    assert parts["minimum_charge_top_up"] > 0
    assert sum(parts.values()) == pytest.approx(sum(order["fee"] for order in receipt["orders"]), rel=1e-8)
    assert checked["numeric_checks_passed"]


def test_market_impact_charges_participation_squared_and_the_audit_recomputes_it(app, research_request):
    from raqs.audit import reconcile

    candidate = Candidate(name="momentum", expression="$close/Ref($close,5)-1", top_k=3)

    def run(impact):
        protocol = research_request.protocol.model_copy(update={"execution": research_request.protocol.execution.model_copy(update={"impact_cost": impact})})
        request = research_request.model_copy(update={"protocol": protocol})
        task = create(app, request)
        response = app.engine.run(task, request.dataset, request.protocol, candidate)
        return app.store.artifact(response["artifact_id"], task_id=task)

    flat, impacted = run(0.0), run(5.0)
    assert impacted["metrics"]["total_execution_cost"] > flat["metrics"]["total_execution_cost"], "impact adds to the cost"
    assert impacted["execution"]["impact_cost"] == 5.0
    audited = reconcile(impacted, app.datasets)
    assert audited["checks"]["per_fill_fees"], "the audit recomputes every fill's impact"
    assert audited["recomputed"]["cash_cost_components"]["market_impact"] > 0
    assert sum(audited["recomputed"]["cash_cost_components"].values()) == pytest.approx(impacted["metrics"]["total_execution_cost"], rel=1e-8)
    # The bar-by-bar engine (here for next-close fills) charges the same impact per instrument.
    for price in ("next_close",):
        execution = research_request.protocol.execution.model_copy(update={"price": price})
        base = research_request.protocol.model_copy(update={"execution": execution})
        costs = []
        for impact in (0.0, 5.0):
            protocol = base.model_copy(update={"execution": execution.model_copy(update={"impact_cost": impact})})
            request = research_request.model_copy(update={"protocol": protocol})
            task = create(app, request)
            receipt = app.store.artifact(app.engine.run(task, request.dataset, request.protocol, candidate)["artifact_id"], task_id=task)
            assert reconcile(receipt, app.datasets)["checks"]["per_fill_fees"]
            costs.append(receipt["metrics"]["total_execution_cost"])
        assert costs[1] > costs[0]


def test_a_full_sell_after_a_dividend_may_carry_its_odd_lot(app, research_request):
    """Every stock pays a cash dividend mid-period: adjusted holdings then stand for fractional traded shares, and a
    sell that closes a holding includes that odd lot, as exchange rules allow; other trades stay in whole lots."""
    from raqs.audit import reconcile
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=71, assets=6, days=100)
    dates = sorted(frame.date.unique())
    payout = dates[45]
    meta = app.datasets.register(frame, {**source, "name": "dividend", "adjustment_factors": {name: [[payout, 1.0137]] for name in frame.instrument.unique()}})
    request = research_request.model_copy(update={"dataset": meta["id"]})
    task = create(app, request)
    response = app.engine.run(task, request.dataset, request.protocol, Candidate(name="momentum", expression="$close/Ref($close,5)-1", top_k=3))
    receipt = app.store.artifact(response["artifact_id"], task_id=task)
    odd = [o for o in receipt["orders"] if o["date"] >= payout and abs(o["quantity"] * 1.0137 / 100 - round(o["quantity"] * 1.0137 / 100)) > 1e-3]
    assert odd and all(o["side"] == "sell" for o in odd), "only closing sells carry odd lots"
    audit = reconcile(receipt, app.datasets)
    assert audit["checks"]["trade_units"] and not [e for e in audit["exceptions"] if e["check"] == "trade_units"]
    # A buy off its lot is reported as the exact fill and the rule it broke, not only as a failed check.
    import copy

    tampered = copy.deepcopy(receipt)
    buy = next(o for o in tampered["orders"] if o["side"] == "buy")
    buy["quantity"] += 0.5
    failed = reconcile(tampered, app.datasets)
    assert not failed["checks"]["trade_units"]
    assert any(e["check"] == "trade_units" and e["date"] == buy["date"] and e["instrument"] == buy["instrument"] for e in failed["exceptions"])


def test_figures_read_a_light_copy_of_a_receipt_without_its_large_tables(app):
    from raqs.store import HEAVY

    receipt = {"metrics": {"net_return": 0.1}, "daily": [{"date": "2024-01-02", "account": 1.0}], "factors": {"daily": list(range(1000))}, "positions": [1, 2, 3]}
    key = app.store.put(receipt, kind="backtest", task_id="study-x")
    light = app.store.artifact_light(key, task_id="study-x")
    assert light == {"metrics": {"net_return": 0.1}, "daily": [{"date": "2024-01-02", "account": 1.0}]}, "every large table is left out"
    kept = app.store.root / "artifacts" / "light" / f"{key}.json"
    assert kept.exists() and app.store.artifact_light(key, task_id="study-x") == light, "kept once and read again"
    kept.write_text('{"sha256": "other", "without": %s, "body": {"metrics": {}}}' % list(HEAVY).__repr__().replace("'", '"'))
    assert app.store.artifact_light(key, task_id="study-x") == light, "a copy of another artifact is not used"
    with pytest.raises(Refusal, match="artifact_owner"):
        app.store.artifact_light(key, task_id="study-y")
    sealed = app.store.put(receipt, kind="backtest", task_id="study-x", scope="accept")
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.store.artifact_light(sealed)
    assert app.store.artifact_light(sealed, acceptance=True)["metrics"] == {"net_return": 0.1}


def test_market_receipt_projection_caches_without_factors_and_enforces_scope(app):
    receipt = {
        "dataset": "data-demo",
        "protocol": {"initial_cash": 1_000_000.0},
        "daily": [{"date": "2024-01-02", "account": 1_000_000.0, "cash": 200_000.0, "turnover": 0.5}],
        "positions": [{"date": "2024-01-02", "stocks": {"SH600000": {"amount": 100.0, "price": 8000.0, "weight": 0.8}}}],
        "orders": [{"date": "2024-01-02", "instrument": "SH600000", "side": "buy", "price": 8000.0, "quantity": 100.0, "notional": 800_000.0, "fee": 200.0}],
        "allocation_decisions": [{"date": "2024-01-02", "previous_quantities": {}, "target_quantities": {"SH600000": 100.0}, "target_weights": {"SH600000": 0.8}, "untradable_positions": [], "extra_unused": "drop"}],
        "execution_orders": [{"date": "2024-01-02", "instrument": "SH600000", "side": "buy", "requested_quantity": 100.0, "filled_quantity": 100.0, "unfilled_quantity": 0.0, "unfilled_reason": None, "notional": 800_000.0, "execution_cost": 200.0, "extra_unused": "drop"}],
        "holding_attributes": [{"date": "2024-01-02", "instrument": "SH600000", "industry": "Banks", "extra": 1}],
        "factors": {"panel": [{"date": "2024-01-02", "values": list(range(500))}]},
    }
    key = app.store.put(receipt, kind="backtest", task_id="study-m")
    app.store.create_task({"goal": "market projection test"}, {}, task_id="study-m")
    app.store.db.execute(
        "INSERT INTO runs(id, task_id, candidate, protocol, dataset, split, status, artifact_id, created) VALUES(?,?,?,?,?,?,?,?,?)",
        ("run-market-proj", "study-m", "cand", "proto", "data-demo", "track", "completed", key, 1.0),
    )
    app.store.db.commit()

    exp1 = app.market.exposure("run-market-proj")
    assert exp1["industries"]["names"] == ["Banks"]
    cache = app.store.root / "artifacts" / "market" / f"{key}.json"
    assert cache.exists()
    cached_text = cache.read_text(encoding="utf-8")
    assert '"factors"' not in cached_text, "large factor panel must not be copied into the market projection"

    # Fresh Market instance reads straight from the disk projection with identical results.
    from raqs.market import Market

    fresh = Market(app.store, app.datasets)
    assert fresh.exposure("run-market-proj") == exp1
    assert fresh.holdings("run-market-proj")["symbols"][0]["symbol"] == "SH600000"
    assert len(fresh.rebalances("run-market-proj")["rebalances"]) == 1

    # Stale or wrong-hash cache file is ignored and regenerated from the authoritative artifact.
    cache.write_text('{"sha256": "wrong", "version": "v1", "body": {"daily": []}}', encoding="utf-8")
    fresh2 = Market(app.store, app.datasets)
    assert fresh2.exposure("run-market-proj") == exp1

    # Sealed acceptance runs remain refused before any cache read.
    sealed = app.store.put(receipt, kind="backtest", task_id="study-m", scope="accept")
    app.store.db.execute(
        "INSERT INTO runs(id, task_id, candidate, protocol, dataset, split, status, artifact_id, created) VALUES(?,?,?,?,?,?,?,?,?)",
        ("run-market-sealed", "study-m", "cand", "proto", "data-demo", "accept", "completed", sealed, 2.0),
    )
    app.store.db.commit()
    with pytest.raises(Refusal, match="sealed_evidence"):
        fresh2.exposure("run-market-sealed")


def _as_earlier_code(app, run_id):
    """The same measurement as an earlier version of the code recorded it: a run identity includes the code version,
    so the earlier one, and what the factor library read from it, carry another id."""
    earlier = f"{run_id}-earlier-code"
    with app.store.transaction():
        app.store.db.execute("UPDATE runs SET id=? WHERE id=?", (earlier, run_id))
        app.store.db.execute("UPDATE factor_runs SET run=? WHERE run=?", (earlier, run_id))
    return earlier


def test_a_measurement_repeated_with_identical_numbers_confirms_the_earlier_run_and_is_no_new_look(app, research_request, candidate):
    """Run again under another version of the code, a measurement whose numbers equal the earlier run's shows nothing
    new: it confirms that run, is not counted as a look at the test's days and records nothing in the factor library;
    different numbers are a new look (platform design §173)."""
    task = create(app, research_request)
    protocol = research_request.protocol
    window = (protocol.accept_start, protocol.accept_end)
    def looks():
        return [item["run_id"] for item in app.studies.holdout_uses(research_request.dataset, window, titled=False)]

    first = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (first["run_id"],)).fetchone()["look"] == "selection", "a first measurement is a look"
    earlier = _as_earlier_code(app, first["run_id"])
    again = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    assert again["run_id"] == first["run_id"] and not again.get("cached")
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (again["run_id"],)).fetchone()["look"] == "confirmation"
    completed = [json.loads(row["body"]) for row in app.store.db.execute("SELECT body FROM events WHERE kind='experiment_completed' AND task_id=? ORDER BY rowid", (task,))]
    assert completed[-1]["confirms"] == earlier, "the confirmation names the run it reproduces"
    assert looks() == [earlier], "the earlier run is the look; its confirmation is not another"
    assert app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)["cached"], "a repeat under the same code is the cached run, as before"
    # A search run confirmed records nothing new in the factor library.
    searched = app.engine.run(task, research_request.dataset, protocol, candidate)
    _as_earlier_code(app, searched["run_id"])
    confirmed = app.engine.run(task, research_request.dataset, protocol, candidate)
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (confirmed["run_id"],)).fetchone()["look"] == "confirmation"
    assert json.loads(app.store.db.execute("SELECT factors FROM factor_runs WHERE run=?", (confirmed["run_id"],)).fetchone()["factors"]) == []


def test_a_measurement_repeated_with_different_numbers_is_a_new_look(app, research_request, candidate):
    task = create(app, research_request)
    protocol = research_request.protocol
    window = (protocol.accept_start, protocol.accept_end)
    first = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    earlier = _as_earlier_code(app, first["run_id"])
    # What the earlier code measured differed: its record says so.
    body = app.store.artifact(first["artifact_id"], task_id=task)
    changed = app.store.put({**body, "metrics": {**body["metrics"], "net_return": (body["metrics"].get("net_return") or 0) + 0.01}}, kind="backtest", scope="track", task_id=task)
    with app.store.transaction():
        app.store.db.execute("UPDATE runs SET artifact_id=? WHERE id=?", (changed, earlier))
    again = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (again["run_id"],)).fetchone()["look"] == "selection"
    assert sorted(item["run_id"] for item in app.studies.holdout_uses(research_request.dataset, window, titled=False)) == sorted([earlier, again["run_id"]])


def test_repeats_recorded_before_confirmations_are_classed_once_and_runs_are_never_changed(app, research_request, candidate):
    """Identical repeats made before the engine recorded confirmations are classed as such at start (§173.1): the first
    run of a measurement stays the look, a repeat with other numbers stays a look, and nothing but the class changes."""
    task = create(app, research_request)
    protocol = research_request.protocol
    window = (protocol.accept_start, protocol.accept_end)
    first = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    earlier = _as_earlier_code(app, first["run_id"])
    again = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=window)
    # As the engine recorded it before §173: a repeat counted as a look.
    with app.store.transaction():
        app.store.db.execute("UPDATE runs SET look='selection' WHERE id=?", (again["run_id"],))
    before = {row["id"]: (row["artifact_id"], row["status"]) for row in app.store.db.execute("SELECT id, artifact_id, status FROM runs")}
    # A store from before §173: the backfill has not run on it.
    with app.store.transaction():
        app.store.db.execute("DELETE FROM migrations WHERE name='confirmations_classed'")
    assert app.studies.class_confirmations() == 1
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (again["run_id"],)).fetchone()["look"] == "confirmation"
    assert app.store.db.execute("SELECT look FROM runs WHERE id=?", (earlier,)).fetchone()["look"] == "selection", "the first run stays the look"
    assert {row["id"]: (row["artifact_id"], row["status"]) for row in app.store.db.execute("SELECT id, artifact_id, status FROM runs")} == before, "runs are only reclassed"
    # Once: a later start reads no receipt (B07b: re-reading them took 54 seconds of every start on a rich root).
    read, app.store.artifact = app.store.artifact, lambda *args, **kwargs: pytest.fail("a later start read a receipt")
    try:
        assert app.studies.class_confirmations() == 0, "once"
    finally:
        app.store.artifact = read
    assert [item["run_id"] for item in app.studies.holdout_uses(research_request.dataset, window, titled=False)] == [earlier]


@pytest.mark.engine
def test_b2_audit_three_split_reconcile_internal_and_sealed_accept_isolation(app, research_request, candidate):
    """reconcile() stays strictly split=='search'; reconcile_internal() covers search/accept/track
    with parameterized through_date and auto-attaches deterministic proof on accept & track runs."""
    from raqs.audit import reconcile, reconcile_internal
    from raqs.contracts import Refusal

    task = create(app, research_request)
    protocol = research_request.protocol
    search_run = app.engine.run(task, research_request.dataset, protocol, candidate, split="search")
    accept_run = app.engine.run(task, research_request.dataset, protocol, candidate, split="accept")
    track_window = (protocol.search_start, protocol.accept_end)
    track_run = app.engine.run(task, research_request.dataset, protocol, candidate, split="track", window=track_window, look="monitoring")

    search_receipt = app.store.artifact(search_run["artifact_id"], task_id=task)
    accept_receipt = app.store.artifact(accept_run["artifact_id"], task_id=task, acceptance=True)
    track_receipt = app.store.artifact(track_run["artifact_id"], task_id=task)

    # Agent-side public reconcile() MUST still refuse accept & track (zero sealed leakage!)
    with pytest.raises(Refusal, match="audit_scope"):
        reconcile(accept_receipt, app.datasets)
    with pytest.raises(Refusal, match="audit_scope"):
        reconcile(track_receipt, app.datasets)

    # Engine-internal reconciliation succeeds on all 3 splits with <=1e-6 residuals
    for split_name, rec, expected_through in (
        ("search", search_receipt, protocol.search_end),
        ("accept", accept_receipt, protocol.accept_end),
        ("track", track_receipt, protocol.accept_end),
    ):
        aud = reconcile_internal(rec, app.datasets)
        assert aud["numeric_checks_passed"], (split_name, aud["checks"], aud["exceptions"])
        assert aud["ledger_reconciliation"]["through_date"] == expected_through
        assert aud["ledger_reconciliation"]["max_cash_residual"] <= 1e-6
        assert aud["ledger_reconciliation"]["max_position_residual"] <= 1e-6

    # Auto-attached internal_reconciliation proof on accept & track runs
    for rec in (accept_receipt, track_receipt):
        proof = rec.get("internal_reconciliation")
        assert proof is not None and proof["numeric_checks_passed"] is True
        assert proof["max_cash_residual"] <= 1e-6 and proof["max_position_residual"] <= 1e-6


@pytest.mark.engine
def test_b2_cerebro_fidelity_sqrt_adv_and_cost_delay_stress_rerun(app, research_request, candidate):
    """Cerebro active-symbol reserve + tiered slippage parity with Qlib, sqrt_adv impact
    with scenario_assumption disclosure, and real-rerun 1.0x/1.5x/2.0x + +1 bar delay stress harness."""
    from raqs.audit import reconcile
    from raqs.backtest import run_cost_and_delay_stress
    from raqs.contracts import ExecutionSpec, SlippageTier

    task = create(app, research_request)
    base_proto = research_request.protocol.model_copy(
        update={
            "fee_bps": 5.0,
            "slippage_bps": 10.0,
            "min_fee": 5.0,
            "sell_tax": "flat",
            "sell_tax_bps": 10.0,
            "slippage_tiers": (SlippageTier(bps=3.0, min_adv_yuan=1e6, adv_days=10),),
            "execution": ExecutionSpec(engine="qlib", impact_model="sqrt_adv", impact_cost=0.05),
        }
    )
    cand = candidate.model_copy(update={"rebalance_every": 10, "top_k": 3})

    # Qlib vs Cerebro under tiered slippage + min_fee + sqrt_adv
    q_run = app.engine.run(task, research_request.dataset, base_proto, cand)
    c_proto = base_proto.model_copy(update={"execution": base_proto.execution.model_copy(update={"engine": "cerebro"})})
    c_run = app.engine.run(task, research_request.dataset, c_proto, cand)
    q_rec = app.store.artifact(q_run["artifact_id"], task_id=task)
    c_rec = app.store.artifact(c_run["artifact_id"], task_id=task)
    assert reconcile(q_rec, app.datasets)["numeric_checks_passed"]
    assert reconcile(c_rec, app.datasets)["numeric_checks_passed"]
    assert q_rec["execution"]["impact_model"] == "sqrt_adv"
    assert q_rec["execution"]["impact_calibration"] == "scenario_assumption"
    # Reserve on Cerebro uses active symbols (<= 2*top_k), not inflated by full universe feed count
    first_dec = c_rec["allocation_decisions"][0]
    assert first_dec["reserved_cost_budget"] < c_proto.initial_cash * 0.05

    # Real-rerun stress harness (1.0x / 1.5x / 2.0x cost with statutory sell_tax unchanged + +1 bar delay)
    stress = run_cost_and_delay_stress(
        app.engine,
        task,
        research_request.dataset,
        base_proto,
        cand,
        multipliers=(1.0, 1.5, 2.0),
        delay_bars=(0, 1),
    )
    assert stress["rerun"] is True
    assert stress["sell_tax_policy"] == "statutory_unchanged"
    assert stress["impact_calibration"] == "scenario_assumption"
    by_label = {row["label"]: row for row in stress["scenarios"]}
    assert set(by_label) == {"1x_cost_delay_0", "1.5x_cost_delay_0", "2x_cost_delay_0", "1x_cost_delay_1"}
    assert all(row["numeric_checks_passed"] is True for row in stress["scenarios"])
    assert all(row["sell_tax_bps"] == pytest.approx(10.0) for row in stress["scenarios"])
    assert by_label["1x_cost_delay_0"]["total_execution_cost"] < by_label["1.5x_cost_delay_0"]["total_execution_cost"] < by_label["2x_cost_delay_0"]["total_execution_cost"]
    assert by_label["1x_cost_delay_1"]["execution_delay_bars"] == 1
    assert by_label["1x_cost_delay_1"]["run_id"] != by_label["1x_cost_delay_0"]["run_id"]


@pytest.mark.engine
def test_b2_compute_telemetry_and_probe_template_validation(app, research_request, candidate):
    """(telemetry fields + measured_identity invariance) & §2.5 (Cause.probe_template validation)."""
    from raqs.backtest import measured_identity
    from raqs.contracts import Cause, ProbeTemplate

    task = create(app, research_request)
    ran = app.engine.run(task, research_request.dataset, research_request.protocol, candidate)
    receipt = app.store.artifact(ran["artifact_id"], task_id=task)
    tel = receipt.get("telemetry")
    assert isinstance(tel, dict)
    for k in ("provider_build_ms", "qlib_init_ms", "feature_eval_ms", "model_fit_ms", "exec_sim_ms", "audit_ms", "chart_ms", "total_ms", "peak_rss_mb", "files_written"):
        assert k in tel and tel[k] is not None and tel[k] >= 0, (k, tel)
    assert tel["files_written"] > 0 and tel["peak_rss_mb"] > 0
    perturbed = {**receipt, "telemetry": {**tel, "total_ms": tel["total_ms"] + 5000.0}}
    assert measured_identity(receipt) == measured_identity(perturbed)

    # ProbeTemplate accepted ONLY on status=='supported' and omitted from serialization when None
    tpl = ProbeTemplate(
        trigger_condition="When dataset industry is current_only",
        parameter_slots=("dataset_kind", "industry_usage"),
        positive_case="synthetic PIT dataset allows industry_rank",
        negative_case="current_only dataset refuses industry_rank",
        verifier_kind="deterministic",
        expected_invariant="pit_field_ineligible raised before consuming runs",
    )
    ok = Cause(
        hypothesis="Non-PIT industry leaked",
        owner="data",
        status="supported",
        support_refs=("art-" + "a" * 24,),
        next_check="Re-run PIT guard",
        probe_template=tpl,
    )
    assert ok.model_dump()["probe_template"]["expected_invariant"] == tpl.expected_invariant
    plain = Cause(
        hypothesis="Plain finding",
        owner="data",
        status="supported",
        support_refs=("art-" + "a" * 24,),
        next_check="Check",
    )
    assert "probe_template" not in plain.model_dump()
    with pytest.raises(ValueError, match="probe_template is allowed only on supported findings"):
        Cause(
            hypothesis="Refuted finding",
            owner="data",
            status="refuted",
            counter_refs=("art-" + "b" * 24,),
            next_check="None",
            probe_template=tpl,
        )
