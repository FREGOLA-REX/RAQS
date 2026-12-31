"""Limits relative to the measurement's benchmark (platform design §64): ex-ante tracking error and beta from the joint
risk model of the stocks and the benchmark, and active industry and size weights against the equal-weight universe."""

import numpy as np
import pandas as pd
import pytest
from conftest import create

from raqs.allocation import allocate, benchmark_figures, constraint_values, solve_weights, validate_allocation
from raqs.audit import reconcile
from raqs.contracts import (
    Candidate,
    PortfolioConstraints,
    PortfolioSpec,
    Protocol,
    Refusal,
    TaskRequest,
    UniverseSpec,
)
from raqs.data import simulated_market
from raqs.risk import covariance


class Account:
    """An empty account: the first rebalance of a run."""

    def get_stock_amount_dict(self):
        return {}

    def get_cash(self):
        return 1_000_000.0

    def get_stock_price(self, code):
        return None


class Exchange:
    def __init__(self, frame, day):
        self.opens = frame[frame.date == day].set_index("instrument")["open"]

    def get_deal_price(self, code, start, end, direction=1):
        return float(self.opens[code])

    def is_stock_tradable(self, code, start, end):
        return True


def market(caps=True, seed=64):
    frame, _ = simulated_market(seed, assets=8, days=140)
    codes = sorted(frame.instrument.unique())
    rng = np.random.default_rng(seed)
    size = dict(zip(codes, rng.lognormal(23, 1.0, len(codes))))
    pool = frame[["date", "instrument"]].copy()
    pool["eligible"] = True
    pool["industry"] = pool.instrument.map({code: "A" if i % 2 else "B" for i, code in enumerate(codes)})
    if caps:
        pool["market_cap"] = pool.instrument.map(size)
    return frame, pool, codes


def run(portfolio, caps=True, custom=None, benchmark=None, top=6, pick=None):
    frame, pool, codes = market(caps)
    dates = sorted(frame.date.unique())
    day = dates[100]
    protocol = Protocol(train_end=dates[20], search_start=dates[21], search_end=dates[110], accept_start=dates[111], accept_end=dates[-1], max_weight=0.4, benchmark=benchmark)
    candidate = Candidate(name="benchmark limits", expression="$close", top_k=top, portfolio=PortfolioSpec(**{"kind": "min_variance", "min_investment": 0.9, "max_investment": 0.95, **portfolio}))
    scores = pd.Series({code: float(len(codes) - i) for i, code in enumerate(codes)})
    selected = pick or codes[:top]
    return allocate(scores, selected, Account(), Exchange(frame, day), pd.Timestamp(day), pd.Timestamp(day), frame, pool, candidate, protocol, custom)


CUSTOM = {"kind": "custom", "method": "art-" + "0" * 24, "min_investment": 0.8}
even = lambda call: {code: 0.95 / len(call["selected"]) for code in call["selected"]}  # noqa: E731


def test_a_binding_tracking_error_limit_moves_the_portfolio_toward_the_benchmark_and_holds_ex_ante():
    _, free = run({"max_tracking_error": 1.0})
    assert free["benchmark_basis"] == "equal_weight_universe"
    # Holding the six names evenly is possible and tracks the universe more closely than minimum variance does.
    _, spread = run({**CUSTOM, "max_tracking_error": 1.0}, custom=even)
    assert spread["ex_ante_tracking_error"] < free["ex_ante_tracking_error"]
    limit = round((spread["ex_ante_tracking_error"] + free["ex_ante_tracking_error"]) / 2, 4)
    with pytest.raises(Refusal, match=r"The least tracking error the selected stocks reach within the other bounds is \d+\.\d+%, above max_tracking_error 0\.0001: widen the selection \(top_k\)"):
        run({"max_tracking_error": 0.0001})
    weights, held = run({"max_tracking_error": limit})
    assert held["status"] == "optimal"
    assert held["ex_ante_tracking_error"] <= limit + 1e-5
    assert held["ex_ante_tracking_error"] == pytest.approx(limit, rel=1e-3), "the limit binds"
    # Closer to the benchmark: more names, evener weights than minimum variance alone.
    assert held["daily_variance"] >= free["daily_variance"] - 1e-12


def test_beta_bounds_hold_ex_ante():
    _, free = run({"beta_min": -2.0})
    _, spread = run({**CUSTOM, "beta_min": -2.0}, custom=even)
    low, high = round(spread["ex_ante_beta"] - 0.01, 3), round(spread["ex_ante_beta"] + 0.01, 3)
    assert free["ex_ante_beta"] < low, "minimum variance alone runs a lower beta, so the bound binds"
    _, held = run({"beta_min": low, "beta_max": high})
    assert low - 1e-6 <= held["ex_ante_beta"] <= high + 1e-6


def test_active_industry_and_size_limits_hold_against_the_equal_weight_universe():
    _, held = run({"active_industry_max": 0.03, "active_size_max": 0.05})
    assert held["status"] == "optimal"
    assert all(abs(gap) <= 0.03 + 1e-6 for gap in held["active_industry_weights"].values())
    assert set(held["active_industry_weights"]) == {"A", "B"}
    assert abs(held["active_size_exposure"]) <= 0.05 + 1e-6
    with pytest.raises(Refusal, match="market caps") as refused:
        run({"active_size_max": 0.05}, caps=False)
    assert refused.value.code == "allocation_size"
    # Two selected stocks, both in B: industry A holds half the benchmark and none of them.
    with pytest.raises(Refusal, match=r"No selected stock is in A \(50% of the benchmark\).*widen the selection \(top_k\)") as refused:
        run({"active_industry_max": 0.1, "min_investment": 0.5, "max_investment": 0.6}, pick=["SIM0000", "SIM0002"])
    assert refused.value.code == "allocation_infeasible"


def test_a_custom_methods_answer_is_held_to_the_benchmark_limits():
    concentrated = lambda call: {code: 0.3 for code in call["selected"][:3]}  # noqa: E731
    with pytest.raises(Refusal, match="tracking error") as refused:
        run({"kind": "custom", "method": "art-" + "0" * 24, "max_tracking_error": 0.0001, "min_investment": 0.8}, custom=lambda call: (call["bounds"]["max_tracking_error"] == 0.0001 or pytest.fail("not told the limit")) and concentrated(call))
    assert refused.value.code == "custom_method_bounds", "the method's defect, never an allocation the market made infeasible"
    weights, answered = run({"kind": "custom", "method": "art-" + "0" * 24, "max_tracking_error": 1.0, "min_investment": 0.8}, custom=concentrated)
    assert answered["ex_ante_tracking_error"] > 0 and sum(weights.values()) == pytest.approx(0.9)


def test_a_replica_of_the_universe_tracks_it_exactly_under_every_risk_model_and_active_variance_is_never_negative():
    # Estimated as one more series, a shrunk estimate gave the universe's own replica an ex-ante tracking error of 11%:
    # the equal-weight universe is its weights, and an index instrument is the series estimated with the stocks.
    rng = np.random.default_rng(5)
    returns = rng.normal(0, 0.01, (40, 5))
    universe = np.full(5, 0.2)
    for kind in ("sample", "ledoit_wolf", "oas", "ewma", "factor_pca"):
        sigma, _ = covariance(returns, kind, 1e-6, "test")
        replica = {"covariance": sigma @ universe, "variance": float(universe @ sigma @ universe), "annualization": 252}
        assert benchmark_figures(universe, sigma, replica, [None] * 5)["ex_ante_tracking_error"] < 1e-6, kind
        assert benchmark_figures(universe, sigma, replica, [None] * 5)["ex_ante_beta"] == pytest.approx(1.0)
        joint, _ = covariance(np.c_[returns, returns.mean(axis=1) + rng.normal(0, 0.001, 40)], kind, 1e-6, "test")
        index = {"covariance": joint[:5, 5], "variance": float(joint[5, 5]), "annualization": 252}
        for weights in (universe, np.eye(5)[0], np.zeros(5)):
            assert benchmark_figures(weights, joint[:5, :5], index, [None] * 5)["ex_ante_tracking_error"] >= 0


def test_holding_the_whole_universe_evenly_tracks_it_in_a_run():
    whole = lambda call: {code: 1 / 8 for code in call["selected"]}  # noqa: E731
    weights, held = run({**CUSTOM, "max_investment": 1.0, "max_tracking_error": 1.0, "beta_min": -2.0}, custom=whole, top=8)
    assert sum(weights.values()) == pytest.approx(1.0)
    assert held["ex_ante_tracking_error"] < 1e-4 and held["ex_ante_beta"] == pytest.approx(1.0, abs=1e-4)


def test_the_optimizer_solves_an_analytic_tracking_error_case():
    # Two stocks; the benchmark is half of each. Their weights summing to one, active variance is (w1 - 0.5)^2 * var(r1 - r2).
    sigma = np.array([[0.0004, 0.0001], [0.0001, 0.0001]])
    c = sigma @ np.array([0.5, 0.5])
    var_b = float(np.array([0.5, 0.5]) @ sigma @ np.array([0.5, 0.5]))
    benchmark = {"covariance": c, "variance": var_b, "annualization": 252}
    spec = PortfolioSpec(kind="min_variance", min_investment=1.0, max_investment=1.0, max_tracking_error=0.02)
    weights, _ = solve_weights(np.zeros(2), sigma, np.zeros(2), [None, None], {0, 1}, set(), spec, 1.0, benchmark)
    spread = 0.0004 + 0.0001 - 2 * 0.0001
    assert abs(weights[0] - 0.5) == pytest.approx(0.02 / np.sqrt(252 * spread), rel=1e-3), "minimum variance leans to the quieter stock as far as the limit allows"


def test_the_vocabulary_serializes_away_unset_merges_to_the_tighter_and_is_refused_where_it_cannot_hold():
    assert not {"max_tracking_error", "beta_min", "active_size_max"} & set(PortfolioConstraints().model_dump())
    assert "max_tracking_error" not in PortfolioSpec(kind="min_variance").model_dump()
    with pytest.raises(ValueError, match="optimizer"):
        PortfolioSpec(max_tracking_error=0.04)
    with pytest.raises(ValueError, match="beta_min exceeds beta_max"):
        PortfolioConstraints(beta_min=1.2, beta_max=1.0)
    frame, _, _ = market()
    dates = sorted(frame.date.unique())
    protocol = Protocol(train_end=dates[20], search_start=dates[21], search_end=dates[110], accept_start=dates[111], accept_end=dates[-1],
                        portfolio_constraints=PortfolioConstraints(max_tracking_error=0.05, beta_min=0.8, active_industry_max=0.04))
    candidate = Candidate(name="tighter", expression="$close", portfolio=PortfolioSpec(kind="min_variance", max_tracking_error=0.03, beta_min=0.7, active_industry_max=0.06))
    merged = constraint_values(candidate, protocol)
    assert (merged["max_tracking_error"], merged["beta_min"], merged["active_industry_max"]) == (0.03, 0.8, 0.04)
    with pytest.raises(Refusal, match="composition is not in the data") as refused:
        validate_allocation(candidate, protocol.model_copy(update={"benchmark": "SH000016"}))
    assert refused.value.code == "allocation_benchmark"
    with pytest.raises(Refusal, match="constrained portfolio optimizer"):
        validate_allocation(Candidate(name="top", expression="$close"), protocol)


def benchmark_run(app, cash=1_000_000, unit=1):
    frame, source = simulated_market(781, assets=8, days=90)
    frame["volume"] = 10_000_000
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    stamp = dates[0] + "T00:00:00+08:00"
    attrs = [
        {"instrument": code, "field": field, "value": value, "effective_at": stamp, "available_at": stamp}
        for i, code in enumerate(codes)
        for field, value in [("member", True), ("industry", "A" if i % 2 else "B"), ("market_cap", float(1e10 * (i + 1)))]
    ]
    meta = app.datasets.register(frame, {**source, "mechanism": "Benchmark-relative limits on a simulated universe; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Benchmark limits"})
    protocol = Protocol(train_end=dates[30], search_start=dates[31], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1],
                        initial_cash=cash, trade_unit=unit, max_weight=0.4, universe=UniverseSpec(require_member=True))
    candidate = Candidate(name="near the universe", expression="$close/Ref($close,5)-1", top_k=6, rebalance_every=5,
                          portfolio=PortfolioSpec(kind="min_variance", min_investment=0.9, max_investment=0.95, max_tracking_error=0.08))
    task = create(app, TaskRequest(objective="Benchmark-relative limits", dataset=meta["id"], protocol=protocol))
    return app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])


def test_a_small_account_is_told_its_book_held_less_than_the_optimizer_targeted(app):
    # Whole lots of 100 shares on 20,000 of cash: the book cannot hold its targets, and the run says so.
    small = benchmark_run(app, cash=20_000, unit=100)
    note = next((line for line in small["limitations"] if line.startswith("Benchmark limits hold the optimizer's targets ex ante")), None)
    assert note and "of equity on average against" in note and "a larger account or fewer names" in note, small["limitations"]
    ample = benchmark_run(app)
    assert not any(line.startswith("Benchmark limits hold") for line in ample["limitations"]), "held as targeted, nothing to say"


def test_a_run_against_the_universe_records_its_ex_ante_figures_and_audits_active_industry_after_fills(app):
    frame, source = simulated_market(781, assets=8, days=90)
    # Ample volume, so what is held after fills is the target (a fill short of it is the investment audit's to report).
    frame["volume"] = 10_000_000
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    stamp = dates[0] + "T00:00:00+08:00"
    attrs = [
        {"instrument": code, "field": field, "value": value, "effective_at": stamp, "available_at": stamp}
        for i, code in enumerate(codes)
        for field, value in [("member", True), ("industry", "A" if i % 2 else "B"), ("market_cap", float(1e10 * (i + 1)))]
    ]
    meta = app.datasets.register(frame, {**source, "mechanism": "Benchmark-relative limits on a simulated universe; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Benchmark limits"})
    protocol = Protocol(train_end=dates[30], search_start=dates[31], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1],
                        initial_cash=1_000_000, trade_unit=1, max_weight=0.4, universe=UniverseSpec(require_member=True))
    candidate = Candidate(name="near the universe", expression="$close/Ref($close,5)-1", top_k=6, rebalance_every=5,
                          portfolio=PortfolioSpec(kind="min_variance", min_investment=0.9, max_investment=0.95, max_tracking_error=0.08, active_industry_max=0.05, active_size_max=0.5))
    task = create(app, TaskRequest(objective="Benchmark-relative limits", dataset=meta["id"], protocol=protocol))
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])
    solved = [row["optimization"] for row in receipt["allocation_decisions"] if (row.get("optimization") or {}).get("status") == "optimal"]
    assert solved and all(item["ex_ante_tracking_error"] <= 0.08 + 1e-5 and item["benchmark_basis"] == "equal_weight_universe" for item in solved)
    observed = receipt["allocation_audit"]["observations"]
    assert observed and all("active_industry_weights" in day and "active_size_exposure" in day and "ex_ante_tracking_error" in day for day in observed if day["optimizer_status"] == "optimal")
    solved_days = {day["date"] for day in observed if day["optimizer_status"] == "optimal"}
    assert not [breach for breach in receipt["allocation_audit"]["breaches"] if breach["date"] in solved_days], "held after fills as targeted"
    assert reconcile(receipt, app.datasets)["checks"]["portfolio_constraint_receipt_matches"]


def test_a_runs_result_carries_its_source_and_breaches_bounded_and_the_record_keeps_them_all():
    # On SSE 50, per-instrument adjustment factors were 40k of a run's 48k, and a run whose industry limits could not
    # hold carried 428 breaches, past the result limit, which refused the run itself (§64).
    from raqs.backtest import BREACH_PREVIEW, ResearchEngine, bounded_risk

    breaches = [{"date": f"2024-01-{day:02d}", "constraint": "active_industry" if day % 2 else "investment"} for day in range(1, 26)]
    bounded = bounded_risk({"compliant": False, "breaches": breaches})
    assert bounded["breach_count"] == 25 and len(bounded["breaches"]) == BREACH_PREVIEW
    assert bounded["breaches_by_constraint"] == {"active_industry": 13, "investment": 12} and not bounded["compliant"]
    assert bounded_risk({"compliant": True, "breaches": breaches[:2]}) == {"compliant": True, "breaches": breaches[:2], "breach_count": 2}
    result = {"dataset": "data-1", "metrics": {}, "source": {"kind": "baostock", "index": "sz50", "adjustment_factors": {"SH600000": [["2001-01-01", 1.0]]}}, "risk_audit": {"compliant": False, "breaches": breaches}}
    response = ResearchEngine._response("run-1", "art-1", result, cached=False)
    assert "adjustment_factors" not in response["source"] and response["source"]["index_name"] == "SSE 50"
    assert response["adjustment_history"] == {"evidence_ref": "data-1:/source/adjustment_factors"}
    assert response["risk_audit"]["breach_count"] == 25 and len(response["risk_audit"]["breaches"]) == BREACH_PREVIEW
    assert len(result["risk_audit"]["breaches"]) == 25, "the record itself is untouched"
