"""Custom methods for the layers of a strategy (platform design §53): a method's form is checked when it is registered in
a study; a candidate's layer names it; every backtest that uses it runs it twice from the exact code that came with the
run, and refuses it when the two disagree or an answer breaks its layer's form or bounds. Part (a): combination and
portfolio."""

import json

import pytest
from conftest import admit

from raqs.contracts import Candidate, CompositionSpec, ExecutionSpec, PortfolioSpec, Refusal

INVERSE_VOLATILITY = '''
def weights(features, history, parameters):
    import numpy as np
    ic = np.array([row["ic"] for row in history])
    return list(1 / (ic.std(axis=0) + parameters.get("floor", 1e-6)))
'''


def candidate(method, **extra):
    composition = CompositionSpec(kind="custom", method=method, lookback=10, min_observations=5, refit_every=5, **extra)
    return Candidate(name="custom weights", expression="$close/Ref($close,5)-1", extra_features=("Mean($volume,5)/Mean($volume,20)",), top_k=2, composition=composition).model_dump(mode="json")


def register(study, code, **extra):
    return study.call("method.custom", {"layer": "composition", "code": code, "description": "Weights each factor by the inverse of its IC volatility.", **extra})


def test_a_custom_combination_is_registered_run_twice_and_replayed_from_its_exact_code(app, research_request):
    study = admit(app, research_request)
    registered = register(study, INVERSE_VOLATILITY, parameters={"floor": 1e-4})
    assert registered["layer"] == "composition" and len(registered["smoke"]["answer"]) == 2, "its form was checked on made-up input"
    method = registered["method_id"]
    result = study.call("backtest.run", {"candidate": candidate(method, parameters={"floor": 1e-4})})
    receipt = app.store.artifact(result["artifact_id"], task_id=study.id)
    assert receipt["composition"]["method"] == method and receipt["composition"]["refits"] > 0
    fitted = [trace for trace in receipt["factors"]["composition_weights"] if trace["status"] == "fitted"]
    assert fitted and all(trace["kind"] == "custom" and trace["method"] == method for trace in fitted)
    assert all(abs(sum(abs(weight) for weight in trace["weights"]) - 1) < 1e-9 for trace in fitted), "the host scales the weights"
    # The run carries the exact code, so its identity covers it, and running it again is the same run.
    run = app.store.db.execute("SELECT id FROM runs WHERE artifact_id=?", (result["artifact_id"],)).fetchone()["id"]
    request = json.loads(next((app.store.root / "jobs" / run).glob("attempt-*/request.json")).read_text())
    assert request["custom_methods"][method]["code"] == INVERSE_VOLATILITY
    assert study.call("backtest.run", {"candidate": candidate(method, parameters={"floor": 1e-4})})["cached"] is True


def test_a_custom_method_is_refused_when_its_form_or_its_answers_are_wrong(app, research_request):
    study = admit(app, research_request)
    with pytest.raises(Refusal, match="custom_method_code"):
        register(study, "def weights(features, history, parameters)\n    return [1, 1]")
    with pytest.raises(Refusal, match="custom_method_failed"):
        register(study, "def compute(features, history, parameters):\n    return [1, 1]\n")
    with pytest.raises(Refusal, match="custom_method_output.*one finite number per feature"):
        register(study, "def weights(features, history, parameters):\n    return [1.0]\n")
    # Two executions that disagree: the same input must give the same answer.
    with pytest.raises(Refusal, match="custom_method_unstable"):
        register(study, "import random\ndef weights(features, history, parameters):\n    return [random.random() + 0.1, random.random() + 0.1]\n")
    # A negative weight where weights are nonnegative breaks the layer's bounds in the run.
    negative = register(study, "def weights(features, history, parameters):\n    return [1.0, -0.5]\n")["method_id"]
    with pytest.raises(Refusal, match="composition_bounds"):
        study.call("backtest.run", {"candidate": candidate(negative)})


def test_a_custom_method_is_used_only_in_the_study_it_was_written_in_until_a_strategy_naming_it_is_adopted(app, research_request):
    first = admit(app, research_request)
    method = register(first, INVERSE_VOLATILITY)["method_id"]
    other = admit(app, research_request)
    with pytest.raises(Refusal, match="custom_method_scope"):
        other.call("backtest.run", {"candidate": candidate(method)})
    with pytest.raises(Refusal, match="custom_method_missing"):
        other.call("backtest.run", {"candidate": candidate("art-" + "0" * 24)})
    # Adopting a strategy adopts the methods it names: automatic research's rounds and comparisons are other studies,
    # and run the strategy in use as it is (finding 86).
    from raqs.contracts import AssetContent

    app.assets.seed("strategy-custom-weights", AssetContent(kind="strategy", name="Custom weights", scope="daily", content=candidate(method)))
    result = other.call("backtest.run", {"candidate": candidate(method)})
    run = app.store.db.execute("SELECT id FROM runs WHERE artifact_id=?", (result["artifact_id"],)).fetchone()["id"]
    request = json.loads(next((app.store.root / "jobs" / run).glob("attempt-*/request.json")).read_text())
    assert request["custom_methods"][method]["code"] == INVERSE_VOLATILITY, "the code as written in its own study"


def test_a_composition_without_a_custom_method_serializes_as_before():
    # Stored runs, tracking matches and digests of earlier candidates stay the same (§53).
    assert set(CompositionSpec(kind="ic").model_dump()) == {"kind", "weights", "lookback", "min_observations", "refit_every", "nonnegative", "max_weight", "max_gross", "covariance", "regularization", "no_direction_policy"}
    with pytest.raises(ValueError, match="names its registered method"):
        CompositionSpec(kind="custom")
    with pytest.raises(ValueError, match="Parameters go to a custom method only"):
        CompositionSpec(kind="ic", parameters={"x": 1})


# Holdings sized by inverse volatility among the selected stocks, at a declared investment, each capped and the excess
# spread over the rest. It fails (and so refuses the run) if its history reaches the decision day.
INVERSE_VOLATILITY_HOLDINGS = '''
def target_weights(date, codes, scores, selected, holdings, frozen, history, industries, bounds, parameters):
    import numpy as np
    assert history and history[-1]["date"] < date, "nothing on or after the decision day"
    returns = np.array([row["returns"] for row in history])
    volatility = returns.std(axis=0) + 1e-9
    pool = {code: 1 / volatility[codes.index(code)] for code in selected if code not in frozen}
    remaining = parameters.get("invest", 0.9) - sum(holdings.get(code, 0) for code in frozen)
    weights = {}
    while pool:
        total = sum(pool.values())
        over = [code for code, value in pool.items() if remaining * value / total > bounds["max_weight"]]
        if not over:
            weights.update({code: remaining * value / total for code, value in pool.items()})
            break
        for code in over:
            weights[code] = bounds["max_weight"]
            remaining -= bounds["max_weight"]
            pool.pop(code)
    return weights
'''


def holdings_candidate(method, **extra):
    portfolio = PortfolioSpec(kind="custom", method=method, parameters={"invest": 0.9}, risk_window=30, min_observations=10, **extra)
    return Candidate(name="inverse volatility holdings", expression="$close/Ref($close,5)-1", top_k=4, portfolio=portfolio).model_dump(mode="json")


def register_holdings(study, code):
    return study.call("method.custom", {"layer": "portfolio", "code": code, "description": "Sizes the selected stocks by inverse volatility at a declared investment, capped per stock."})


@pytest.mark.parametrize("engine", ["auto", "cerebro"])
def test_a_custom_portfolio_is_asked_at_each_rebalance_with_what_was_known_and_held_to_the_bounds(app, research_request, engine):
    request = research_request.model_copy(update={"protocol": research_request.protocol.model_copy(update={"execution": ExecutionSpec(engine=engine)})})
    study = admit(app, request)
    registered = register_holdings(study, INVERSE_VOLATILITY_HOLDINGS)
    assert registered["layer"] == "portfolio" and abs(sum(registered["smoke"]["answer"].values()) - 0.9) < 1e-9, "its form was checked on made-up input"
    method = registered["method_id"]
    result = study.call("backtest.run", {"candidate": holdings_candidate(method)})
    receipt = app.store.artifact(result["artifact_id"], task_id=study.id)
    from raqs.strategies import construction

    assert "allocates among the top 4" in construction(receipt["candidate"])
    answered = [row for row in receipt["allocation_decisions"] if (row.get("optimization") or {}).get("status") == "answered"]
    assert answered and receipt["orders"], "the method sized the holdings, and they traded"
    for row in answered:
        targets = row["target_weights"]
        assert row["optimization"]["custom_method"] == method and row["optimization"]["history_end"] < row["date"]
        assert abs(sum(targets.values()) - 0.9) < 1e-6 and max(targets.values()) <= 0.25 + 1e-9, "at the declared investment, under the cap"
        assert len(targets) <= 4
    assert not any(breach["constraint"] == "optimizer_status" for breach in receipt["risk_audit"]["breaches"]), "an answered rebalance is not an optimizer failure"
    assert study.call("backtest.run", {"candidate": holdings_candidate(method)})["cached"] is True, "the same code, the same run"


def test_a_custom_portfolio_that_breaks_its_bounds_or_its_layer_refuses_the_run_instead_of_holding(app, research_request):
    study = admit(app, research_request)
    # One name at the whole investment is above the made-up input's cap, so its form check refuses it.
    with pytest.raises(Refusal, match="custom_method_bounds.*per-stock cap"):
        register_holdings(study, "def target_weights(date, codes, scores, selected, holdings, frozen, history, industries, bounds, parameters):\n    return {code: 0.9 for code in selected[:1]}\n")
    # Two names at 0.45 each pass that check, and break the run's cap of 0.25: a defect of the method, never "infeasible, hold".
    heavy = register_holdings(study, "def target_weights(date, codes, scores, selected, holdings, frozen, history, industries, bounds, parameters):\n    return {code: 0.45 for code in selected[:2]}\n")["method_id"]
    with pytest.raises(Refusal, match="custom_method_bounds"):
        study.call("backtest.run", {"candidate": holdings_candidate(heavy)})
    with pytest.raises(Refusal, match="custom_method_bounds"):
        study.call("backtest.run", {"candidate": holdings_candidate(heavy, infeasible_policy="hold")})
    # A combination method named in the portfolio layer.
    weights = register(study, INVERSE_VOLATILITY)["method_id"]
    with pytest.raises(Refusal, match="custom_method_layer"):
        study.call("backtest.run", {"candidate": holdings_candidate(weights)})
    # A form error is caught on registration: a list where a weight per code is due.
    with pytest.raises(Refusal, match="custom_method_output"):
        register_holdings(study, "def target_weights(date, codes, scores, selected, holdings, frozen, history, industries, bounds, parameters):\n    return [0.45, 0.45]\n")


def test_a_portfolio_without_a_custom_method_serializes_as_before():
    assert "method" not in PortfolioSpec(kind="min_variance").model_dump() and "parameters" not in PortfolioSpec().model_dump()
    with pytest.raises(ValueError, match="no return forecast"):
        PortfolioSpec(kind="custom", method="art-" + "0" * 24, target_return=0.001)
    with pytest.raises(ValueError, match="belong to the optimizers"):
        PortfolioSpec(kind="custom", method="art-" + "0" * 24, covariance="sample")


# Part (b). A cross-sectional rank written as a custom step: the same numbers as the built-in rank step.
CUSTOM_RANK = '''
def process(date, feature, codes, values, industries, market_caps, parameters):
    import pandas as pd
    assert len(values) == len(codes)
    return list(pd.Series(values).rank(method="average", pct=True) - 0.5)
'''

# The stocks named in the parameters, among those the day's universe holds; it fails if its bars reach past the day.
NAMED_STOCKS = '''
def keep(date, codes, attributes, history, parameters):
    assert history and history[-1]["date"] == date and all(row["date"] <= date for row in history), "bars through the day's close only"
    assert all(len(row["close"]) == len(codes) for row in history)
    return [code for code in codes if code in parameters["stocks"]]
'''


def test_a_custom_processing_step_gives_what_the_built_in_step_it_rewrites_gives(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "processing", "code": CUSTOM_RANK, "description": "Ranks each day's cross-section to the -0.5 to 0.5 range."})["method_id"]
    base = {"name": "ranked", "expression": "$close/Ref($close,5)-1", "top_k": 2}
    built_in = study.call("backtest.run", {"candidate": {**base, "processing": [{"kind": "rank"}]}})
    custom = study.call("backtest.run", {"candidate": {**base, "processing": [{"kind": "custom", "method": method}]}})
    receipt = app.store.artifact(custom["artifact_id"], task_id=study.id)
    reference = app.store.artifact(built_in["artifact_id"], task_id=study.id)
    traces = [trace for trace in receipt["factors"]["processing"] if trace.get("method") == method]
    assert traces and all(trace["kept"] == trace["observations"] for trace in traces), "asked each day, every stock kept"
    assert receipt["metrics"]["net_return"] == pytest.approx(reference["metrics"]["net_return"], abs=1e-12)
    assert [order["instrument"] for order in receipt["orders"]] == [order["instrument"] for order in reference["orders"]], "the same trades"
    with pytest.raises(Refusal, match="custom_method_output.*one finite number or null per stock"):
        study.call("method.custom", {"layer": "processing", "code": "def process(date, feature, codes, values, industries, market_caps, parameters):\n    return values[:1]\n", "description": "Wrong length."})


def test_a_custom_universe_narrows_the_stocks_a_strategy_considers_and_nothing_else(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "universe", "code": NAMED_STOCKS, "description": "Keeps the stocks named in its parameters.", "parameters": {"stocks": ["A", "B"]}})["method_id"]
    kept = ["SIM0000", "SIM0001", "SIM0002"]
    narrowed = Candidate(name="named stocks", expression="$close/Ref($close,5)-1", top_k=2, universe={"method": method, "parameters": {"stocks": kept}, "lookback": 10})
    result = study.call("backtest.run", {"candidate": narrowed.model_dump(mode="json")})
    receipt = app.store.artifact(result["artifact_id"], task_id=study.id)
    traded = {order["instrument"] for order in receipt["orders"]}
    assert traded and traded <= set(kept), traded
    assert study.call("backtest.run", {"candidate": narrowed.model_dump(mode="json")})["cached"] is True
    # The measurement is the protocol's: the same daily benchmark as a run without a universe of its own (§53).
    plain = app.store.artifact(study.call("backtest.run", {"candidate": narrowed.model_copy(update={"universe": None}).model_dump(mode="json")})["artifact_id"], task_id=study.id)
    receipt_bench = [(row["date"], row["bench"]) for row in receipt["daily"]]
    plain_bench = [(row["date"], row["bench"]) for row in plain["daily"]]
    assert receipt_bench and all(val is not None for _, val in receipt_bench), "daily benchmark series must be populated"
    assert [d for d, _ in receipt_bench] == [d for d, _ in plain_bench]
    for (day, a), (_, b) in zip(receipt_bench, plain_bench):
        assert a == pytest.approx(b, abs=1e-12), f"custom candidate.universe drifted frozen benchmark on {day}: {a} vs {b}"
    with pytest.raises(Refusal, match="custom_method_bounds.*outside the day's universe"):
        study.call("method.custom", {"layer": "universe", "code": "def keep(date, codes, attributes, history, parameters):\n    return codes + ['ZZZ']\n", "description": "Adds a stock."})
    assert "universe" not in Candidate(name="x", expression="$close").model_dump(), "serializes as before without one"
    from raqs.strategies import construction

    assert construction(narrowed.model_dump(mode="json")).startswith("among the stocks a custom method written in the study keeps each day; ")


# Part (c), fitted methods. Ordinary least squares with an intercept, on the rows the host standardized: the same
# predictions as the built-in OLS.
CUSTOM_OLS = '''
def fit(dates, codes, features, X, y, weights, parameters):
    import numpy as np
    design = np.column_stack([np.ones(len(X)), np.array(X)])
    return {"coef": np.linalg.lstsq(design, np.array(y), rcond=None)[0].tolist()}

def predict(state, date, codes, features, X, parameters):
    import numpy as np
    coef = np.array(state["coef"])
    return list(coef[0] + np.array(X) @ coef[1:])
'''

# A transform that changes nothing; it fails if a day's call carries more than one day.
IDENTITY = '''
def fit(dates, codes, features, X, parameters):
    return {"width": len(X[0])}

def transform(state, date, codes, features, X, parameters):
    assert isinstance(date, str) and len(X) == len(codes) == len(set(codes)), "one day's rows"
    return [list(row) for row in X]
'''


def test_a_custom_model_is_fitted_on_the_training_rows_and_predicts_what_the_built_in_model_it_rewrites_predicts(app, research_request):
    study = admit(app, research_request)
    registered = study.call("method.custom", {"layer": "model", "code": CUSTOM_OLS, "description": "Least squares with an intercept."})
    assert registered["functions"] == ["fit", "predict"] and len(registered["smoke"]["answer"]["applied"]) == 3, "fitted on made-up rows, then applied"
    method = registered["method_id"]
    base = {"name": "learned", "expression": "$close/Ref($close,5)-1", "extra_features": ["Mean($volume,5)/Mean($volume,20)"], "top_k": 2, "model": "regression"}
    built_in = app.store.artifact(study.call("backtest.run", {"candidate": {**base, "regression": {"algorithm": "ols", "refit_every": 10}}})["artifact_id"], task_id=study.id)
    custom = app.store.artifact(study.call("backtest.run", {"candidate": {**base, "regression": {"algorithm": "custom", "method": method, "refit_every": 10}}})["artifact_id"], task_id=study.id)
    fits = custom["factors"]["model_fits"]
    assert len(fits) == len(built_in["factors"]["model_fits"]) > 1 and all(fit["model"]["method"] == method for fit in fits), "refitted on the same schedule"
    ours = {(row["date"], row["instrument"]): row["predictions"]["h" + str(research_request.protocol.horizon)] for row in custom["factors"]["predictions"]}
    theirs = {(row["date"], row["instrument"]): row["predictions"]["h" + str(research_request.protocol.horizon)] for row in built_in["factors"]["predictions"]}
    assert ours.keys() == theirs.keys() and all(abs(ours[key] - theirs[key]) < 1e-9 for key in ours)
    assert [order["instrument"] for order in custom["orders"]] == [order["instrument"] for order in built_in["orders"]]
    with pytest.raises(Refusal, match="custom_method_failed.*must define fit and predict|custom_method_failed.*must define predict"):
        study.call("method.custom", {"layer": "model", "code": "def fit(dates, codes, features, X, y, weights, parameters):\n    return {}\n", "description": "No predict."})


def test_a_custom_transform_is_applied_one_day_at_a_time_and_an_identity_changes_nothing(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "transform", "code": IDENTITY, "description": "Leaves the features as they are."})["method_id"]
    base = {"name": "single", "expression": "$close/Ref($close,5)-1", "top_k": 2}
    plain = app.store.artifact(study.call("backtest.run", {"candidate": base})["artifact_id"], task_id=study.id)
    identity = app.store.artifact(study.call("backtest.run", {"candidate": {**base, "transforms": [{"kind": "custom", "method": method}]}})["artifact_id"], task_id=study.id)
    assert identity["factors"]["model_fits"][0]["transforms"][0]["kind"] == "custom"
    assert identity["metrics"]["net_return"] == pytest.approx(plain["metrics"]["net_return"], abs=1e-12)
    assert [order["instrument"] for order in identity["orders"]] == [order["instrument"] for order in plain["orders"]]
    with pytest.raises(Refusal, match="custom_method_output.*one row of finite outputs per input row"):
        study.call("method.custom", {"layer": "transform", "code": "def fit(dates, codes, features, X, parameters):\n    return {}\n\ndef transform(state, date, codes, features, X, parameters):\n    return [[1.0]]\n", "description": "One row for three."})


def test_a_fitted_custom_method_keeps_its_state_not_its_sessions_and_its_forecast_is_not_a_mean_return():
    import pickle

    from raqs.contracts import RegressionSpec
    from raqs.estimators import CustomModel

    spec = RegressionSpec(algorithm="custom", method="art-" + "0" * 24)
    model = CustomModel(spec, lambda *_: {"coef": [0.0]})
    model.state, model.features = {"coef": [0.0]}, ["a"]
    restored = pickle.loads(pickle.dumps(model))
    assert restored.state == {"coef": [0.0]} and not hasattr(restored, "custom")
    assert spec.forecast_kind == "custom_forecast" and "method" not in RegressionSpec().model_dump()


# Part (e). Net growth less a share of the deepest fall, from the run's daily net returns.
PENALIZED_GROWTH = '''
def score(daily, metrics, parameters):
    import numpy as np
    nav = np.cumprod([1 + (row["net_return"] or 0) for row in daily])
    return float(nav[-1] - 1 + parameters.get("penalty", 0.5) * (nav / np.maximum.accumulate(nav) - 1).min())
'''


def test_a_custom_objective_term_is_fixed_before_the_first_result_and_scored_on_every_run(app, research_request):
    import numpy as np

    study = admit(app, research_request.model_copy(update={"auto_fields": ("objective_function",)}))
    registered = study.call("method.custom", {"layer": "objective", "code": PENALIZED_GROWTH, "description": "Net growth less half the deepest fall.", "parameters": {"penalty": 0.5}})
    method = registered["method_id"]
    with pytest.raises(Refusal, match="research_definition_required"):
        study.call("backtest.run", {"candidate": Candidate(name="early", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")})
    terms = [{"metric": "sharpe", "weight": 0.5}, {"kind": "custom", "method": method, "parameters": {"penalty": 0.5}, "weight": 1}]
    study.call("research.define", {"objective_function": {"terms": terms}, "rationale": "Growth matters, but not at any fall.", "evidence_refs": [method]})
    result = study.call("backtest.run", {"candidate": Candidate(name="scored", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")})
    receipt = app.store.artifact(result["artifact_id"], task_id=study.id)
    nav = np.cumprod([1 + ((row["return"] or 0) - (row["cost"] or 0)) for row in receipt["daily"]])
    expected = nav[-1] - 1 + 0.5 * (nav / np.maximum.accumulate(nav) - 1).min()
    assert receipt["metrics"][f"custom:{method}"] == pytest.approx(expected, abs=1e-12)
    custom_term = next(term for term in result["objective"]["terms"] if term["metric"] == f"custom:{method}")
    assert custom_term["raw"] == receipt["metrics"][f"custom:{method}"] and result["objective"]["value"] is not None
    with pytest.raises(Refusal, match="custom_method_output.*one finite number"):
        study.call("method.custom", {"layer": "objective", "code": "def score(daily, metrics, parameters):\n    return [1]\n", "description": "Not a number."})


# Part (d). A flat charge on each order's value.
FLAT_COST = '''
def cost(date, code, side, quantity, price, value, bar_volume, parameters):
    assert value > 0 and side in ("buy", "sell") and bar_volume is not None, "the order as it is dealt"
    return value * parameters["bps"] / 10000
'''


@pytest.mark.parametrize("engine", ["auto", "cerebro"])
def test_custom_costs_are_fixed_before_the_first_result_and_add_to_the_declared_costs_order_by_order(app, research_request, engine):
    protocol = research_request.protocol.model_copy(update={"execution": ExecutionSpec(engine=engine)})
    study = admit(app, research_request.model_copy(update={"auto_fields": ("custom_costs",), "protocol": protocol}))
    method = study.call("method.custom", {"layer": "costs", "code": FLAT_COST, "description": "A flat charge on each order's value.", "parameters": {"bps": 10}})["method_id"]
    candidate = Candidate(name="charged", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")
    with pytest.raises(Refusal, match="research_definition_required"):
        study.call("backtest.run", {"candidate": candidate})
    study.call("research.define", {"protocol_updates": {"custom_costs": {"method": method, "parameters": {"bps": 10}}}, "rationale": "Borrow and impact the fees leave out.", "evidence_refs": [method]})
    receipt = app.store.artifact(study.call("backtest.run", {"candidate": candidate})["artifact_id"], task_id=study.id)
    declared = (protocol.fee_bps + protocol.slippage_bps) / 10000
    assert receipt["orders"] and all(order["fee"] == pytest.approx(order["notional"] * (declared + 0.001), rel=1e-9) for order in receipt["orders"]), "the declared costs and the model's, on every fill"
    assert receipt["protocol"]["custom_costs"]["method"] == method
    assert all(order["custom_cost"] == pytest.approx(order["notional"] * 0.001, rel=1e-9) for order in receipt["orders"]), "each fill keeps the model's part"
    # The account audit checks the declared costs exactly and counts the model's part apart.
    from raqs.audit import reconcile

    audit = reconcile(receipt, app.datasets)
    assert audit["checks"]["per_fill_fees"] is True and audit["checks"]["total_execution_cost"] is True, audit["exceptions"][:3]
    with pytest.raises(Refusal, match="custom_method_output.*zero or more"):
        study.call("method.custom", {"layer": "costs", "code": "def cost(date, code, side, quantity, price, value, bar_volume, parameters):\n    return -1.0\n", "description": "A rebate."})


def test_custom_costs_are_set_only_where_the_study_left_them_open():
    from raqs.contracts import Protocol

    plain = Protocol(search_start="2024-01-02", search_end="2024-02-01", accept_start="2024-02-02", accept_end="2024-03-01")
    assert "custom_costs" not in plain.model_dump(), "a measurement without them serializes as before"


def test_a_measurement_method_follows_a_strategy_adopted_from_its_study_and_nothing_else(app, research_request):
    # A strategy in use is measured as it was measured (finding 86, for the measurement): a later study of it may name
    # the custom costs its study froze; a study naming another study's unadopted costs is refused.
    from test_workspace import call

    from raqs.contracts import TaskRequest

    candidate = Candidate(name="charged", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")
    source = admit(app, research_request.model_copy(update={"auto_fields": ("custom_costs",)}))
    method = source.call("method.custom", {"layer": "costs", "code": FLAT_COST, "description": "A flat charge on each order's value.", "parameters": {"bps": 10}})["method_id"]
    costs = {"method": method, "parameters": {"bps": 10}}
    source.call("research.define", {"protocol_updates": {"custom_costs": costs}, "rationale": "Borrow and impact the fees leave out.", "evidence_refs": [method]})
    run = source.call("backtest.run", {"candidate": candidate})
    later = TaskRequest.model_validate(research_request.model_dump() | {"protocol": research_request.protocol.model_dump() | {"custom_costs": costs}})
    with pytest.raises(Refusal, match="custom_method_scope"):
        admit(app, later).call("backtest.run", {"candidate": candidate})
    app.studies.finish(source.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": source.id, "name": "Charged momentum"})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    measured = app.store.artifact(admit(app, later).call("backtest.run", {"candidate": candidate})["artifact_id"])
    assert measured["protocol"]["custom_costs"]["method"] == method and all(order["fee"] > order["notional"] * 0.0016 for order in measured["orders"])


# Reuse beyond the study (platform design §53, identity point 3; §27.4): a plugin's method, and a study's adopted one.
def test_a_plugin_brings_a_method_checked_at_install_that_any_study_can_name_until_it_is_uninstalled(app, research_request):
    from test_packages import archive

    from raqs.method_catalog import installed_methods
    from raqs.packages import install_plugin, plugins, preview_plugin, uninstall_plugin

    manifest = {"name": "Weighting methods", "description": "IC-volatility weighting", "methods": [{"path": "methods/inverse_vol.py", "layer": "composition", "name": "Inverse IC volatility", "description": "Weights each factor by the inverse of its IC volatility, when factors differ in how steady their IC is.", "parameters": {"floor": 0.2}}]}
    data = archive({"plugin.json": json.dumps(manifest), "methods/inverse_vol.py": INVERSE_VOLATILITY})
    shown = preview_plugin(app.assets, "weights.zip", data)
    assert shown["methods"][0]["layer"] == "composition" and shown["methods"][0]["code"] == INVERSE_VOLATILITY and app.assets.list() == [], "the preview shows the code and changes nothing"
    assert shown["methods"][0]["parameters"] == {"floor": 0.2}, "and the parameters it declares"
    method = install_plugin(app.assets, "weights.zip", data)["methods"][0]["method_id"]
    assert [(row["method_id"], row["layer"]) for row in installed_methods(app.assets)] == [(method, "composition")]
    assert admit(app, research_request).call("backtest.run", {"candidate": candidate(method)})["artifact_id"], "any study names it"
    broken = archive({"plugin.json": json.dumps({"name": "Broken", "methods": [{"path": "m.py", "layer": "composition", "description": "One weight for two factors."}]}), "m.py": "def weights(features, history, parameters):\n    return [1.0]\n"})
    with pytest.raises(Refusal, match="custom_method_output"):
        install_plugin(app.assets, "broken.zip", broken)
    assert [item["name"] for item in plugins(app.assets)] == ["Weighting methods"], "a method that fails its check refuses the whole plugin"
    uninstall_plugin(app.assets, plugins(app.assets)[0]["id"])
    with pytest.raises(Refusal, match="custom_method_scope"):
        admit(app, research_request).call("backtest.run", {"candidate": candidate(method)})


def test_a_study_proposes_its_method_for_every_study_and_once_adopted_another_study_names_it(app, research_request):
    study = admit(app, research_request)
    own = register(study, INVERSE_VOLATILITY)["method_id"]
    saved = study.call("method.save", {"method_id": own, "name": "Inverse IC volatility", "why": "Steadier factors weigh more; it ran in this study's backtests."})
    other = admit(app, research_request)
    with pytest.raises(Refusal, match="custom_method_scope"):
        other.call("backtest.run", {"candidate": candidate(saved["method_id"])})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "content", "verdict": "self-contained"}], True), approve=True)
    assert other.call("backtest.run", {"candidate": candidate(saved["method_id"])})["artifact_id"], "adopted, it serves every study"


def test_ra_v2_02_custom_universe_keeps_frozen_benchmark_invariant_on_qlib_and_cerebro(app, market):
    """RA-V2-02 (MCA-BA-R1 / Q-RAQS-BA-02): narrowing candidate.universe must never mutate the frozen protocol equal-weight benchmark on either Qlib or Cerebro."""
    from raqs.contracts import Protocol, TaskRequest

    dates = market["dates"]
    codes = market["instruments"]
    kept = codes[:3]
    for label, execution in (("qlib", {}), ("cerebro", {"price": "next_close"})):
        protocol = Protocol(
            train_end=dates[29],
            search_start=dates[30],
            search_end=dates[79],
            accept_start=dates[80],
            accept_end=dates[-1],
            benchmark=None,
            execution=execution,
        )
        study = admit(app, TaskRequest(objective=f"Benchmark invariance ({label})", dataset=market["id"], protocol=protocol))
        method = study.call(
            "method.custom",
            {"layer": "universe", "code": NAMED_STOCKS, "description": "Keep named subset.", "parameters": {"stocks": kept}},
        )["method_id"]
        narrowed = Candidate(
            name=f"narrow-{label}",
            expression="$close/Ref($close,5)-1",
            top_k=2,
            universe={"method": method, "parameters": {"stocks": kept}, "lookback": 10},
        )
        narrow_receipt = app.store.artifact(study.call("backtest.run", {"candidate": narrowed.model_dump(mode="json")})["artifact_id"], task_id=study.id)
        plain_receipt = app.store.artifact(
            study.call("backtest.run", {"candidate": narrowed.model_copy(update={"universe": None}).model_dump(mode="json")})["artifact_id"],
            task_id=study.id,
        )
        assert {o["instrument"] for o in narrow_receipt["orders"]} <= set(kept)
        narrow_bench = [(row["date"], row["bench"]) for row in narrow_receipt["daily"]]
        plain_bench = [(row["date"], row["bench"]) for row in plain_receipt["daily"]]
        assert narrow_bench and all(val is not None for _, val in narrow_bench), f"{label}: missing daily bench"
        assert [d for d, _ in narrow_bench] == [d for d, _ in plain_bench]
        max_diff = max(abs(a - b) for (_, a), (_, b) in zip(narrow_bench, plain_bench))
        assert max_diff < 1e-12, f"{label}: frozen benchmark drifted by {max_diff:.6f} under candidate.universe"
