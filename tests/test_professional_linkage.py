
import numpy as np
import pytest
from conftest import admit, create

from raqs.contracts import Candidate, PortfolioConstraints, Protocol, Refusal, TaskRequest, UniverseSpec
from raqs.data import simulated_research_market


def declared_context(app, *, assets=12, days=160, budget=8, candidate=None, constraints=None):
    frame, source, attributes, attribute_source = simulated_research_market(719, assets=assets, days=days)
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attribute_source)
    dates = sorted(frame.date.unique())
    protocol = Protocol(train_end=dates[days // 2 - 1], search_start=dates[days // 2], search_end=dates[days * 3 // 4 - 1],
                        accept_start=dates[days * 3 // 4], accept_end=dates[-1], universe=UniverseSpec(require_member=True),
                        portfolio_constraints=constraints)
    request = TaskRequest(objective="Professional mechanism and cross-module linkage; no economic benchmark", dataset=meta["id"], protocol=protocol,
                          initial_candidate=candidate, budget={"experiments": budget, "turns": 48, "wall_seconds": 1200})
    return admit(app, request).context()


def test_tpe_feedback_checkpoint_resume_and_rfc_pointer_share_existing_owners(app, research_request):
    from raqs.optimization import search

    study = admit(app, research_request)
    task, ctx = study.id, study.context()
    calls = []

    def runner(context, spec, purpose):
        if len(calls) == 2 and not getattr(context, "resumed", False):
            raise Refusal("paused", "Explicit interruption after two completed attempts")
        candidate = Candidate.model_validate(spec)
        context.reserve_experiment()
        value = candidate.regression.alpha
        calls.append(value)
        ref = app.store.put({"metrics": {"net_return": -(value - 0.3) ** 2}, "a/b~c": [1, {"used": value}]}, kind="mechanism", task_id=task)
        return {"run_id": f"run-contract-{len(calls)}", "artifact_id": ref, "metrics": {"net_return": -(value - 0.3) ** 2}}

    kwargs = {"expression_template": "$close", "parameters": {"regression.alpha": [0, 0.1, 0.3, 1, 3, 10]},
              "candidate": {"model": "regression", "regression": {"algorithm": "ridge"}}, "algorithm": "tpe", "max_candidates": 5, "seed": 9,
              "runner": runner}
    with pytest.raises(Refusal, match="paused"):
        search(ctx, **kwargs)
    assert len(calls) == 2
    ctx.resumed = True
    result = search(ctx, **kwargs)
    body = ctx.evidence(result["artifact_id"])
    assert len(calls) == 5 and len(set(calls)) == 5
    assert sum(t["state"] == "COMPLETE" for t in body["sampler_trials"]) == 5
    assert any(t["state"] == "FAIL" for t in body["sampler_trials"])
    assert all(t["value"] == pytest.approx(-(t["parameters"]["regression.alpha"] - 0.3) ** 2) for t in body["sampler_trials"] if t["state"] == "COMPLETE")
    assert search(ctx, **kwargs)["cached_search"] and len(calls) == 5
    ref = body["results"][0]["artifact_id"]
    assert ctx.evidence(ref + ":/a~1b~0c/1/used") == calls[0]
    with pytest.raises(Refusal, match="evidence_reference") as refused:
        ctx.evidence(ref + ":/a~1b~0c/9")
    assert ref in str(refused.value) and "/a~1b~0c/9 does not exist" in str(refused.value), "it names the record and where the pointer stopped"
    foreign = app.store.put({"secret": "another task"}, kind="mechanism", task_id=create(app, research_request))
    with pytest.raises(Refusal):
        ctx.evidence(foreign + ":/secret")


@pytest.mark.engine
def test_full_qlib_alpha158_recipe_is_really_fitted_through_a_candidate_reference(app):
    from raqs.capabilities.experiments import run
    from raqs.recipes import build

    ctx = declared_context(app)
    recipe = build(ctx, "qlib_alpha158_ohlcv")
    assert recipe["feature_count"] == 157
    result = run(ctx, candidate_ref=recipe["candidate_ref"], purpose="factor", overrides={
        "name": "Alpha158 OHLCV / PCA / Ridge", "model": "regression", "transforms": [{"kind": "pca", "components": 5}],
        "regression": {"algorithm": "ridge", "alpha": 0.1, "target_horizons": [1, 5]},
    })
    receipt = ctx.evidence(result["artifact_id"])
    assert len(receipt["compiled_expressions"]) == 157
    fit = receipt["factors"]["model_fits"][0]
    assert fit["transforms"][0]["training_rank"] >= 5 and len(fit["feature_names"]) == 5
    assert receipt["metrics"]["mse"] >= 0 and receipt["metrics"]["ic_days"] > 0
    assert len(receipt["factors"]["panel"][0]["raw_features"]) == 157
    assert len(receipt["factors"]["predictions"][0]["predictions"]) == 2


@pytest.mark.engine
def test_native_optimizer_obeys_global_envelope_and_exposes_infeasible_actual_accounts(app):
    from raqs.audit import reconcile
    from raqs.capabilities.experiments import run
    from raqs.objectives import evaluate

    ctx = declared_context(app, days=100, constraints=PortfolioConstraints(min_investment=0.45, max_investment=0.65))
    candidate = {"name": "global capped min variance", "expression": "$close/Ref($close,5)-1", "top_k": 4,
                 "portfolio": {"kind": "min_variance", "min_investment": 0.45, "max_investment": 0.95, "risk_window": 30, "min_observations": 20}}
    result = run(ctx, candidate)
    receipt = ctx.evidence(result["artifact_id"])
    assert receipt["allocation_decisions"] and receipt["orders"]
    solved = [r["optimization"] for r in receipt["allocation_decisions"] if r.get("optimization", {}).get("status") == "optimal"]
    assert solved and all(sum(r["target_weights"].values()) <= 0.65 + 1e-6 for r in receipt["allocation_decisions"] if r.get("optimization", {}).get("status") == "optimal")
    assert reconcile(receipt, app.datasets)["numeric_checks_passed"]
    candidate["name"], candidate["top_k"] = "cannot fund one capped asset", 1
    candidate["portfolio"]["min_investment"] = 0.8
    failed = run(ctx, candidate)
    bad = ctx.evidence(failed["artifact_id"])
    assert not bad["orders"] and not bad["risk_audit"]["compliant"]
    assert all(r["optimization"]["status"] == "infeasible" for r in bad["allocation_decisions"])
    assert not evaluate(ctx.request, bad["metrics"], bad["risk_audit"])["feasible"]


@pytest.mark.engine
def test_standard_allocation_applies_common_budget_and_rejects_unsupported_bounds_before_spending(app):
    from raqs.audit import reconcile
    from raqs.capabilities.experiments import run

    ctx = declared_context(app, days=100, constraints=PortfolioConstraints(min_investment=0.4, max_investment=0.6))
    result = run(ctx, {"name": "capped standard allocation", "expression": "$close/Ref($close,5)-1", "top_k": 4})
    receipt = ctx.evidence(result["artifact_id"])
    assert receipt["orders"] and receipt["risk_audit"]["compliant"]
    assert all(sum(row["target_weights"].values()) <= 0.6 + 1e-8 for row in receipt["allocation_decisions"])
    assert reconcile(receipt, app.datasets)["constraints_compliant"]
    for constraints, code in [(PortfolioConstraints(industry_max={"A": 0.4}), "allocation_method"),
                              (PortfolioConstraints(min_investment=0.8), "allocation_feasibility")]:
        other = declared_context(app, days=100, constraints=constraints)
        with pytest.raises(Refusal, match=code):
            run(other, {"name": "unsupported standard conditions", "expression": "$close", "top_k": 2})
        assert other.store.task(other.task_id)["experiments"] == 0


@pytest.mark.engine
def test_native_costed_groups_have_separate_accounts_and_reconcile_with_same_fills(app):
    from raqs.audit import reconcile
    from raqs.group_portfolios import run
    from raqs.performance import analyze

    ctx = declared_context(app, assets=10, days=100, budget=2)
    result = run(ctx, {"name": "quantile signal", "expression": "$close/Ref($close,5)-1"}, groups=2)
    body = ctx.evidence(result["artifact_id"])
    receipts = [ctx.evidence(r["artifact_id"]) for r in body["results"]]
    assert receipts[0]["factors"] == receipts[1]["factors"]
    for number, receipt in enumerate(receipts, 1):
        assert receipt["purpose"] == "group" and receipt["group_selection"] == {"groups": 2, "group": number}
        assert receipt["orders"] and receipt["metrics"]["total_execution_cost"] > 0
        assert reconcile(receipt, app.datasets)["numeric_checks_passed"]
        assert analyze(receipt)["reconciliation"]["passed"]
    assert ctx.store.task(ctx.task_id)["experiments"] == 2
    assert run(ctx, {"name": "quantile signal", "expression": "$close/Ref($close,5)-1"}, groups=2)["artifact_id"] == result["artifact_id"]
    assert ctx.store.task(ctx.task_id)["experiments"] == 2
    first_buys = [{r["instrument"] for r in receipt["orders"] if r["side"] == "buy" and r["date"] == receipt["daily"][0]["date"]} for receipt in receipts]
    assert first_buys[0] and first_buys[1] and not first_buys[0] & first_buys[1]
    np.testing.assert_allclose([body["daily"][i]["net_value"] for i in range(len(receipts[0]["daily"]))],
                               [r["account"] / ctx.request.protocol.initial_cash for r in receipts[0]["daily"]])


@pytest.mark.engine
def test_a_holding_without_an_opening_quote_is_frozen_at_its_last_price_and_the_rest_is_allocated(app):
    """Finding 114: a held stock with no bar at a rebalance's open (suspended, a source gap) made the optimizer refuse
    the whole rebalance, so nothing traded and the drifted book read as the strategy's breach."""
    from raqs.capabilities.experiments import run

    def context(frame, source, attributes, attribute_source, constraints):
        meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attribute_source)
        dates = sorted(frame.date.unique())
        days = len(dates)
        protocol = Protocol(train_end=dates[days // 2 - 1], search_start=dates[days // 2], search_end=dates[days * 3 // 4 - 1],
                            accept_start=dates[days * 3 // 4], accept_end=dates[-1], universe=UniverseSpec(require_member=True), portfolio_constraints=constraints)
        request = TaskRequest(objective="A holding without a quote at a rebalance; no economic benchmark", dataset=meta["id"], protocol=protocol, budget={"experiments": 2, "turns": 48, "wall_seconds": 1200})
        return admit(app, request).context()

    candidate = {"name": "min variance", "expression": "$close/Ref($close,5)-1", "top_k": 4, "rebalance_every": 5,
                 "portfolio": {"kind": "min_variance", "min_investment": 0.45, "max_investment": 0.95, "risk_window": 30, "min_observations": 20}}
    frame, source, attributes, attribute_source = simulated_research_market(719, assets=12, days=100)
    first = context(frame, source, attributes, attribute_source, PortfolioConstraints(min_investment=0.45, max_investment=0.95))
    receipt = first.evidence(run(first, candidate)["artifact_id"])
    decisions = [row for row in receipt["allocation_decisions"] if row.get("optimization", {}).get("status") == "optimal"]
    # A rebalance after the first, and a stock the account held going into it.
    day = next(row for row in decisions[1:] if row["previous_quantities"])
    gone = max(day["previous_quantities"], key=day["previous_quantities"].get)
    gapped = frame[~((frame.instrument == gone) & (frame.date == day["date"]))].reset_index(drop=True)
    second = context(gapped, {**source, "name": f"{source.get('name', 'market')} without one bar"}, attributes, attribute_source, PortfolioConstraints(min_investment=0.45, max_investment=0.95))
    again = second.evidence(run(second, candidate)["artifact_id"])
    decided = next(row for row in again["allocation_decisions"] if row["date"] == day["date"])
    assert decided["optimization"]["status"] == "optimal", decided["optimization"]
    assert gone in decided["optimization"]["frozen_untradable_assets"], "held at its last price, outside the optimization"
    previous = decided["optimization"]["previous_open_weights"][gone]
    assert decided["target_weights"][gone] == pytest.approx(previous, abs=1e-6), "it keeps its weight"
    assert any(row["date"] == day["date"] and row["instrument"] != gone for row in again["orders"]), "the rest of the book trades"
