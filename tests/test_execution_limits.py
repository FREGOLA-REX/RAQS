import copy
import math

import numpy as np
import pandas as pd
import pytest
from conftest import create

from raqs.audit import reconcile
from raqs.contracts import Candidate, PortfolioConstraints, Protocol, Refusal, TaskRequest, UniverseSpec
from raqs.data import simulated_market


def execution_case(app, volume, gap=False):
    frame, source = simulated_market(778, assets=4, days=12)
    dates = sorted(frame.date.unique())
    for i, code in enumerate(sorted(frame.instrument.unique())):
        frame.loc[frame.instrument == code, ["open", "high", "low", "close"]] = (i + 1) * 10
    frame["volume"] = 1000000
    frame.loc[(frame.date == dates[4]) & (frame.instrument == "SIM0000"), "volume"] = volume
    if gap:
        frame.loc[(frame.date >= dates[4]) & (frame.instrument == "SIM0000"), ["open", "high", "low", "close"]] *= 2
    attrs = []
    for i, code in enumerate(sorted(frame.instrument.unique())):
        for field, value in [("member", True), ("research_score", 4.0 - i)]:
            attrs.append({"instrument": code, "field": field, "value": value,
                          "effective_at": dates[0] + "T00:00:00+08:00", "available_at": dates[0] + "T00:00:00+08:00"})
        attrs.append({"instrument": code, "field": "research_score", "value": float(i + 1),
                      "effective_at": dates[3] + "T15:00:00+08:00", "available_at": dates[3] + "T15:00:00+08:00"})
    meta = app.datasets.register(frame, {**source, "mechanism": "Known inventory replacement isolates execution limits; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "PIT signal switching contract"})
    protocol = Protocol(train_end=dates[1], search_start=dates[2], search_end=dates[8], accept_start=dates[9], accept_end=dates[-1],
                        initial_cash=10000, trade_unit=1, min_fee=3, max_weight=0.35,
                        universe=UniverseSpec(require_member=True),
                        portfolio_constraints=PortfolioConstraints(min_investment=0.4, max_investment=0.6))
    candidate = Candidate(name="inventory replacement", expression="$research_score", top_k=2)
    task = create(app, TaskRequest(objective="Native execution constraints, not performance selection", dataset=meta["id"], protocol=protocol))
    result = app.engine.run(task, meta["id"], protocol, candidate)
    return app.store.artifact(result["artifact_id"]), dates


@pytest.mark.engine
@pytest.mark.parametrize("volume", [0, 200])
def test_zero_or_partial_native_exit_cannot_fund_excess_new_exposure(app, volume, monkeypatch):
    from raqs.performance import analyze

    receipt, dates = execution_case(app, volume)
    failed_day = dates[4]
    sale = next(row for row in receipt["execution_orders"] if row["date"] == failed_day and row["instrument"] == "SIM0000" and row["side"] == "sell")
    assert sale["filled_quantity"] == (0 if volume == 0 else 10)
    limits = [row for row in receipt["execution_orders"] if row["date"] == failed_day and row.get("host_limit_adjustment")]
    assert limits and all(row["routed_quantity"] < row["requested_quantity"] for row in limits)
    assert all(row["execution_quote_context"]["day_open_equity"] > 0 for row in limits)
    assert receipt["risk_audit"]["compliant"]
    day = next(row for row in receipt["allocation_audit"]["observations"] if row["date"] == failed_day)
    assert 0.4 <= day["investment"] <= 0.6 + 1e-8
    assert analyze(receipt)["reconciliation"]["passed"]
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"] and audit["constraints_compliant"]
    # Canonical JSON key order and summation order can change the last bit;
    # numerical consistency tolerates roundoff, while material corruption does not.
    nearly = copy.deepcopy(receipt)
    value = nearly["allocation_audit"]["observations"][0]["investment"]
    nearly["allocation_audit"]["observations"][0]["investment"] = float(np.nextafter(value, np.inf))
    assert reconcile(nearly, app.datasets)["checks"]["portfolio_constraint_receipt_matches"]
    nearly["allocation_audit"]["observations"][0]["investment"] += 0.05
    assert not reconcile(nearly, app.datasets)["checks"]["portfolio_constraint_receipt_matches"]
    from test_learning import context

    owner = app.store.db.execute("SELECT id,task_id,artifact_id FROM runs ORDER BY created DESC LIMIT 1").fetchone()
    ctx = context(app, owner["task_id"])
    projection = app.registry.call("backtest.analyze", {"artifact_id": owner["artifact_id"]}, ctx)
    # The agent reads the figures the report page shows, from the same function.
    from raqs.cohorts import evidence, lead

    full = ctx.evidence(owner["artifact_id"])
    assert projection["evidence"] == evidence(full)
    gross = np.array([row["return"] for row in full["daily"]])
    assert projection["gross_risk"]["annual_volatility"] == pytest.approx(gross.std(ddof=1) * math.sqrt(252))
    for period in ctx.evidence(projection["artifact_id"])["periods"]:
        actual = [row["return"] for row in full["daily"] if period["start"] <= row["date"] <= period["end"]]
        assert period["gross_return"] == pytest.approx(math.prod(1 + sample for sample in actual) - 1)
    analyzed = app.registry.call("backtest.analyze", {"artifact_id": owner["artifact_id"], "against": owner["artifact_id"]}, ctx)
    compared = analyzed["against"]
    assert compared == {"artifact_id": owner["artifact_id"], "net_return": lead(full, full, "net_return"), "sharpe": lead(full, full, "sharpe")}
    # The lead is kept where a report can cite it, beside the run it was computed from.
    kept = ctx.evidence(analyzed["findings_ref"])
    assert kept["against"] == compared and kept["evidence"] == projection["evidence"] and kept["source"] == owner["artifact_id"]
    with pytest.raises(Refusal):
        app.registry.call("backtest.analyze", {"artifact_id": projection["artifact_id"], "against": owner["artifact_id"]}, ctx)
    # A period explained stock by stock: holdings and charges add up to the change in equity.
    days = [row["date"] for row in full["daily"]]
    period = app.registry.call("backtest.analyze", {"artifact_id": owner["artifact_id"], "episode": {"start": days[1], "end": days[-1]}}, ctx)["episode"]
    assert abs(period["unexplained"]) < 1e-6 and period["holdings"]
    assert abs(sum(row["pnl"] for row in period["holdings"]) + period["charges"] - period["change"]) < 1e-6
    # Beside what the market did over the same sessions.
    market = math.prod(1 + row["bench"] for row in full["daily"][2:]) - 1
    assert period["benchmark_return"] == pytest.approx(market)
    assert period["relative_return"] == pytest.approx((1 + period["change_share"]) / (1 + market) - 1)
    with pytest.raises(Refusal):
        app.registry.call("backtest.analyze", {"artifact_id": owner["artifact_id"], "episode": {"start": days[-1], "end": days[1]}}, ctx)
    selected = app.registry.call("backtest.analyze", {"artifact_id": projection["artifact_id"], "query": {
        "section": "execution_orders", "status": "unfilled" if volume == 0 else "partial",
        "date_from": failed_day, "date_to": failed_day}}, ctx)
    assert selected["value"] and selected["total"] >= len(selected["value"])
    for reference, row in zip(selected["source_rows"], selected["value"]):
        assert ctx.evidence(reference) == row and row["date"] == failed_day
    # Follow the returned saved-analysis reference for table reads: no expensive
    # recalculation, and precisely the same original rows and source identities.
    assert f"artifact_id={projection['artifact_id']}" in projection["reading"]
    import raqs.performance

    with monkeypatch.context() as patch:
        def unexpected_recalculation(*args, **kwargs):
            raise AssertionError("Saved analysis table reads must not recompute performance")

        patch.setattr(raqs.performance, "project", unexpected_recalculation)
        saved = app.registry.call("backtest.analyze", {"artifact_id": projection["artifact_id"], "query": {
            "section": "execution_orders", "status": "unfilled" if volume == 0 else "partial",
            "date_from": failed_day, "date_to": failed_day}}, ctx)
    assert saved["value"] == selected["value"] and saved["source_rows"] == selected["source_rows"]
    from raqs.candidates import active_definition

    cached = app.engine.run(owner["task_id"], receipt["dataset"], Protocol.model_validate(receipt["protocol"]),
                            Candidate.model_validate(active_definition(receipt["candidate"])))
    assert cached["cached"] and cached["run_id"] == owner["id"]


@pytest.mark.engine
def test_an_unavoidable_breach_stays_forced_and_not_increased_while_the_rest_of_the_book_trades(app):
    receipt, dates = execution_case(app, 0, gap=True)
    positions = next(row for row in receipt["positions"] if row["date"] == dates[4])
    before = next(row for row in receipt["positions"] if row["date"] == dates[3])
    assert "SIM0000" in positions["stocks"]
    assert positions["stocks"]["SIM0000"]["amount"] == before["stocks"]["SIM0000"]["amount"], "nothing is added to it"
    # The stuck holding is not the other buys' to cure: they go ahead within their own bounds (finding 106).
    bought = [row for row in receipt["orders"] if row["date"] == dates[4] and row["side"] == "buy"]
    assert bought and all(row["instrument"] != "SIM0000" for row in bought)
    day = next(row for row in receipt["allocation_audit"]["observations"] if row["date"] == dates[4])
    assert day["investment"] <= 0.6 + 1e-8
    risk = receipt["risk_audit"]
    breach = next(b for b in risk["breaches"] if b["date"] == dates[4] and b["instrument"] == "SIM0000")
    assert breach["constraint"] == "max_weight" and breach["forced"] and breach["cause"] == "no trading at that bar"
    assert risk["weight_compliant"] and risk["compliant"] and risk["forced_breaches"] >= 1
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"] and audit["constraints_compliant"]


@pytest.mark.engine
def test_a_held_stock_without_a_bar_counts_in_its_last_known_industry_in_the_allocation_audit(app):
    """Report-quality round 9, finding 69: a held stock with no bar on a rebalance day has no row in that day's pool. The
    audit marks it at its carried price and counts it in its last known industry, instead of failing the whole run."""
    frame, source = simulated_market(778, assets=4, days=12)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    frame["volume"] = 1000000
    # The best-ranked stock, held from the first rebalance, has no bar on the fifth day.
    frame = frame[~((frame.date == dates[4]) & (frame.instrument == codes[0]))].reset_index(drop=True)
    stamp = dates[0] + "T00:00:00+08:00"
    attrs = [
        {"instrument": code, "field": field, "value": value, "effective_at": stamp, "available_at": stamp}
        for i, code in enumerate(codes)
        for field, value in [("member", True), ("research_score", 4.0 - i), ("industry", "A" if i < 2 else "B")]
    ]
    meta = app.datasets.register(frame, {**source, "mechanism": "A suspended holding under portfolio constraints; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Suspension contract"})
    protocol = Protocol(train_end=dates[1], search_start=dates[2], search_end=dates[8], accept_start=dates[9], accept_end=dates[-1],
                        initial_cash=100000, trade_unit=1, min_fee=3, max_weight=0.5,
                        universe=UniverseSpec(require_member=True),
                        portfolio_constraints=PortfolioConstraints(min_investment=0.5, max_investment=1.0))
    candidate = Candidate(name="held through a suspension", expression="$research_score", top_k=2)
    task = create(app, TaskRequest(objective="Audit a holding with no bar", dataset=meta["id"], protocol=protocol))
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])
    held = next(row for row in receipt["positions"] if row["date"] == dates[4])
    assert codes[0] in held["stocks"], "the suspended stock is still held that day"
    day = next(row for row in receipt["allocation_audit"]["observations"] if row["date"] == dates[4])
    assert set(day["industry_weights"]) == {"A"} and day["industry_weights"]["A"] == pytest.approx(day["investment"]), "both holdings count in industry A, the suspended one by its last label"
    assert reconcile(receipt, app.datasets)["checks"]["portfolio_constraint_receipt_matches"]


def trim_case(app):
    """Two names held at a 0.3 cap. The first pays a dividend (its factor steps, so the shares held are no longer whole
    lots in the new terms, as on real data) and then rises within the daily limit, so each rebalance trims it while the
    second needs buying back up to its target (finding 106)."""
    frame, source = simulated_market(779, assets=3, days=12)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    frame[["open", "high", "low", "close"]] = 10.0
    frame["volume"] = 1000000
    first = frame.instrument == codes[0]
    frame["factor"] = 1.0
    frame.loc[first & (frame.date >= dates[3]), "factor"] = 1.37
    for day, price in zip(dates[4:7], (10.9, 11.85, 12.9)):
        frame.loc[first & (frame.date >= day), ["open", "high", "low", "close"]] = price
    attrs = [
        {"instrument": code, "field": field, "value": value, "effective_at": dates[0] + "T00:00:00+08:00", "available_at": dates[0] + "T00:00:00+08:00"}
        for i, code in enumerate(codes)
        for field, value in [("member", True), ("research_score", 3.0 - i)]
    ]
    meta = app.datasets.register(frame, {**source, "mechanism": "A capped holding trimmed after a dividend and a rise; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Fixed scores"})
    protocol = Protocol(train_end=dates[1], search_start=dates[2], search_end=dates[8], accept_start=dates[9], accept_end=dates[-1],
                        initial_cash=100000, trade_unit=100, min_fee=0, max_weight=0.3,
                        universe=UniverseSpec(require_member=True),
                        portfolio_constraints=PortfolioConstraints(min_investment=0.4, max_investment=0.6))
    candidate = Candidate(name="capped pair", expression="$research_score", top_k=2)
    task = create(app, TaskRequest(objective="Execution at a weight cap, not performance selection", dataset=meta["id"], protocol=protocol))
    result = app.engine.run(task, meta["id"], protocol, candidate)
    return app.store.artifact(result["artifact_id"]), dates, codes


@pytest.mark.engine
def test_a_trim_at_the_cap_ends_within_it_and_the_rest_of_the_book_still_buys(app):
    receipt, dates, codes = trim_case(app)
    for day in dates[4:7]:
        orders = [row for row in receipt["execution_orders"] if row["date"] == day]
        trim = next(row for row in orders if row["instrument"] == codes[0] and row["side"] == "sell")
        buy = next(row for row in orders if row["instrument"] == codes[1] and row["side"] == "buy")
        assert trim["status"] == "filled" and buy["status"] == "filled" and not buy.get("host_limit_adjustment"), (day, buy)
    risk = receipt["risk_audit"]
    assert risk["compliant"] and risk["weight_compliant"] and risk["maximum_open_weight"] <= 0.3 + 1e-9, risk["breaches"]
    allocation = receipt["allocation_audit"]
    assert allocation["compliant"], allocation["breaches"]
    assert all(row["execution_allowance"] > 0 for row in allocation["observations"])
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"] and audit["constraints_compliant"], audit["checks"]


def test_the_allowance_is_what_lots_and_the_cost_reserve_explain_and_nothing_more():
    from raqs.allocation import execution_allowance

    quotes = pd.DataFrame({"A": [20.0], "B": [5.0]}, index=["2024-01-02"])
    decision = {"target_weights": {"A": 0.5, "B": 0.3, "C": 0.0}, "lots": {"A": 100.0, "B": 100.0, "C": 100.0}, "reserved_cost_budget": 300.0}
    # A lot of A is 2,000 and of B 500; C has no target, so its lot explains nothing; the reserve held back 0.8 of 300.
    assert execution_allowance(decision, quotes, "2024-01-02", 100000) == pytest.approx((2000 + 500 + 240) / 100000)
    # A lot larger than the target itself explains no more than the target.
    assert execution_allowance({**decision, "target_weights": {"A": 0.01}}, quotes, "2024-01-02", 100000) == pytest.approx((1000 + 3) / 100000)
    # A target with no price that day was not sized: its lot explains nothing, and the day is still audited.
    assert execution_allowance({**decision, "lots": {**decision["lots"], "D": 100.0}, "target_weights": {**decision["target_weights"], "D": 0.1}}, quotes, "2024-01-02", 100000) == pytest.approx((2000 + 500 + 270) / 100000)
    # A receipt sized before lots were recorded is audited as it was.
    assert execution_allowance({"target_weights": {"A": 0.5}}, quotes, "2024-01-02", 100000) is None
