"""The test session's checks of the layers r25 added to custom methods (platform design §53, parts c–e: transforms and
model, costs, objective), beside the owner's tests in test_custom_methods.py:
- a fitted method sees exactly the training rows the host records, none whose target had not matured;
- each layer's run, executed again from scratch rather than answered from the cache, gives the same numbers;
- an objective term computed from the daily account agrees with the built-in metric it restates;
- custom costs of zero leave a run as it is without them;
- tracking an adopted strategy with a custom model replays the model as it was.
CUSTOM_LAYERS_OUT, when it names a directory, receives what each check read, for reading beside the assertions."""

import json
import os
from pathlib import Path

import pytest
from conftest import admit
from test_custom_method_replay import data, executed_again  # noqa: F401 (data is a fixture)
from test_workspace import call

from raqs.contracts import Candidate, Protocol, TaskRequest

# Least squares with an intercept, which also keeps what its fit was given.
RECORDING_OLS = '''
def fit(dates, codes, features, X, y, weights, parameters):
    import numpy as np
    assert len(dates) == len(codes) == len(X) == len(y), "one target per training row"
    design = np.column_stack([np.ones(len(X)), np.array(X)])
    coef = np.linalg.lstsq(design, np.array(y), rcond=None)[0].tolist()
    return {"coef": coef, "rows": len(X), "first": min(dates)[:10], "last": max(dates)[:10]}

def predict(state, date, codes, features, X, parameters):
    import numpy as np
    coef = np.array(state["coef"])
    return list(coef[0] + np.array(X) @ coef[1:])
'''

# Scales each feature by its training spread; it keeps what its fit was given.
SCALING = '''
def fit(dates, codes, features, X, parameters):
    import numpy as np
    spread = np.array(X).std(axis=0)
    return {"spread": [float(s) if s > 0 else 1.0 for s in spread], "rows": len(X), "first": min(dates)[:10], "last": max(dates)[:10]}

def transform(state, date, codes, features, X, parameters):
    import numpy as np
    return (np.array(X) / np.array(state["spread"])).tolist()
'''

# The run's net growth from its daily account, as the built-in net return states it.
NET_GROWTH = '''
def score(daily, metrics, parameters):
    import numpy as np
    return float(np.prod([1 + (row["net_return"] or 0) for row in daily]) - 1)
'''

ZERO_COST = '''
def cost(date, code, side, quantity, price, value, bar_volume, parameters):
    return 0.0
'''

FLAT_COST = '''
def cost(date, code, side, quantity, price, value, bar_volume, parameters):
    return value * parameters["bps"] / 10000
'''

OUT = os.environ.get("CUSTOM_LAYERS_OUT")


def keep(name, value):
    if OUT:
        Path(OUT).mkdir(parents=True, exist_ok=True)
        (Path(OUT) / f"{name}.json").write_text(json.dumps(value, indent=1, default=str))


def fit_facts(receipt, state):
    return [{key: fit[key] for key in ("fit_id", "decision_date", "training_rows", "training_signal_start", "training_signal_cutoff", "fit_cutoff")} | {"given": state(fit)} for fit in receipt["factors"]["model_fits"]]


LEARNED = {"name": "learned", "expression": "$close/Ref($close,5)-1", "extra_features": ["Mean($volume,5)/Mean($volume,20)"], "top_k": 2, "model": "regression"}


def predictions(receipt, horizon):
    return {(row["date"], row["instrument"]): row["predictions"]["h" + str(horizon)] for row in receipt["factors"]["predictions"]}


def same_run(before, after):
    assert after["metrics"] == before["metrics"]
    assert [row["account"] for row in after["daily"]] == [row["account"] for row in before["daily"]]
    assert [(order["instrument"], order["fee"]) for order in after["orders"]] == [(order["instrument"], order["fee"]) for order in before["orders"]]


def test_a_custom_model_sees_exactly_the_matured_training_rows_and_its_rerun_gives_the_same_predictions(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "model", "code": RECORDING_OLS, "description": "Least squares with an intercept."})["method_id"]
    candidate = {**LEARNED, "regression": {"algorithm": "custom", "method": method, "refit_every": 10}}
    first = study.call("backtest.run", {"candidate": candidate})
    before, after = executed_again(app, study, candidate, first)
    fits = before["factors"]["model_fits"]
    assert len(fits) > 1
    for fit in fits:
        given = fit["model"]["estimators"][0]["state"]
        assert (given["rows"], given["first"], given["last"]) == (fit["training_rows"], fit["training_signal_start"][:10], fit["training_signal_cutoff"][:10]), fit["fit_id"]
        assert given["last"] < fit["fit_cutoff"][:10], "no row whose target matures after the fit"
    keep("model", {"fits": fit_facts(before, lambda fit: {k: v for k, v in fit["model"]["estimators"][0]["state"].items() if k != "coef"}), "metrics": before["metrics"], "orders": len(before["orders"])})
    same_run(before, after)
    assert predictions(after, research_request.protocol.horizon) == predictions(before, research_request.protocol.horizon)
    # And the built-in least squares, on the same rows, predicts the same.
    built_in = app.store.artifact(study.call("backtest.run", {"candidate": {**LEARNED, "regression": {"algorithm": "ols", "refit_every": 10}}})["artifact_id"], task_id=study.id)
    ours, theirs = predictions(after, research_request.protocol.horizon), predictions(built_in, research_request.protocol.horizon)
    assert ours.keys() == theirs.keys() and all(abs(ours[key] - theirs[key]) < 1e-9 for key in ours)


def test_a_custom_transform_is_fitted_on_the_training_rows_only_and_its_rerun_gives_the_same_numbers(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "transform", "code": SCALING, "description": "Scales each feature by its training spread."})["method_id"]
    candidate = {**LEARNED, "regression": {"algorithm": "ols", "refit_every": 10}, "transforms": [{"kind": "custom", "method": method}]}
    before, after = executed_again(app, study, candidate, study.call("backtest.run", {"candidate": candidate}))
    for fit in before["factors"]["model_fits"]:
        [step] = [item for item in fit["transforms"] if item["kind"] == "custom"]
        given = step["state"]
        assert (given["rows"], given["first"], given["last"]) == (fit["training_rows"], fit["training_signal_start"][:10], fit["training_signal_cutoff"][:10]), fit["fit_id"]
    same_run(before, after)
    assert predictions(after, research_request.protocol.horizon) == predictions(before, research_request.protocol.horizon)


def test_a_custom_objective_term_restating_net_return_agrees_with_it_and_its_rerun_scores_the_same(app, research_request):
    study = admit(app, research_request.model_copy(update={"auto_fields": ("objective_function",)}))
    method = study.call("method.custom", {"layer": "objective", "code": NET_GROWTH, "description": "Net growth from the daily account."})["method_id"]
    study.call("research.define", {"objective_function": {"terms": [{"kind": "custom", "method": method, "weight": 1}]}, "rationale": "Net growth.", "evidence_refs": [method]})
    candidate = Candidate(name="scored", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")
    first = study.call("backtest.run", {"candidate": candidate})
    before, after = executed_again(app, study, candidate, first)
    keep("objective", {"custom": before["metrics"][f"custom:{method}"], "net_return": before["metrics"]["net_return"], "days": len(before["daily"])})
    assert before["metrics"][f"custom:{method}"] == pytest.approx(before["metrics"]["net_return"], abs=1e-9), "the daily account restates the built-in net return"
    same_run(before, after)


def test_custom_costs_of_zero_leave_a_run_as_it_is_and_a_charged_run_reruns_the_same(app, research_request):
    plain_study = admit(app, research_request)
    candidate = Candidate(name="charged", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")
    plain = app.store.artifact(plain_study.call("backtest.run", {"candidate": candidate})["artifact_id"], task_id=plain_study.id)

    zero_study = admit(app, research_request.model_copy(update={"auto_fields": ("custom_costs",)}))
    zero = zero_study.call("method.custom", {"layer": "costs", "code": ZERO_COST, "description": "No extra cost."})["method_id"]
    zero_study.call("research.define", {"protocol_updates": {"custom_costs": {"method": zero}}, "rationale": "None beyond the declared.", "evidence_refs": [zero]})
    zeroed = app.store.artifact(zero_study.call("backtest.run", {"candidate": candidate})["artifact_id"], task_id=zero_study.id)
    assert zeroed["metrics"]["net_return"] == pytest.approx(plain["metrics"]["net_return"], abs=1e-12)
    assert [(order["instrument"], order["quantity"]) for order in zeroed["orders"]] == [(order["instrument"], order["quantity"]) for order in plain["orders"]]

    charged_study = admit(app, research_request.model_copy(update={"auto_fields": ("custom_costs",)}))
    flat = charged_study.call("method.custom", {"layer": "costs", "code": FLAT_COST, "description": "A flat charge.", "parameters": {"bps": 10}})["method_id"]
    charged_study.call("research.define", {"protocol_updates": {"custom_costs": {"method": flat, "parameters": {"bps": 10}}}, "rationale": "Impact.", "evidence_refs": [flat]})
    before, after = executed_again(app, charged_study, candidate, charged_study.call("backtest.run", {"candidate": candidate}))
    same_run(before, after)
    assert after["metrics"]["net_return"] < plain["metrics"]["net_return"]


@pytest.mark.engine
def test_tracking_replays_an_adopted_custom_model_as_it_was(app, data):  # noqa: F811
    kept = data["old"]["dates"]
    request = TaskRequest(objective="Measure a learned two-feature signal after costs.", dataset=data["old"]["id"], protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1]))
    study = admit(app, request)
    method = study.call("method.custom", {"layer": "model", "code": RECORDING_OLS, "description": "Least squares with an intercept."})["method_id"]
    run = study.call("backtest.run", {"candidate": {**LEARNED, "regression": {"algorithm": "custom", "method": method, "refit_every": 10}}})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id, "name": "Learned"})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    data["refresh"]()
    status = app.tracking.update(saved["asset_id"])
    assert not status["stale"]
    record = status["record"]
    assert record["window"][1] == data["dates"][-1], "measured through the newest data"
    receipt = app.store.artifact(record["artifact_id"]) if record.get("artifact_id") else None
    assert receipt is not None, record
    keep("tracking", {"window": record["window"], "fits": fit_facts(receipt, lambda fit: {k: v for k, v in fit["model"]["estimators"][0]["state"].items() if k != "coef"}), "metrics": receipt["metrics"]})
    assert all(fit["model"]["estimators"][0]["state"]["coef"] and fit["model"]["method"] == method for fit in receipt["factors"]["model_fits"]), "the adopted model, fitted again by its own code"


def test_transform_receives_the_same_information_up_to_each_prediction_when_future_days_are_removed():
    import pandas as pd

    from raqs.contracts import Protocol
    from raqs.models import signal

    days = pd.bdate_range("2024-01-02", periods=36).strftime("%Y-%m-%d").tolist()
    frame = pd.DataFrame([
        {"date": day, "instrument": code, "open": float(i + j + 50)}
        for i, day in enumerate(days) for j, code in enumerate(("AAA", "BBB"))
    ])
    index = pd.MultiIndex.from_arrays([frame.instrument, pd.to_datetime(frame.date)], names=["instrument", "datetime"])
    features = pd.DataFrame({"sample": [float(i) for i in range(len(frame))]}, index=index)
    protocol = Protocol(train_end=days[16], search_start=days[17], search_end=days[25], accept_start=days[26], accept_end=days[-1], horizon=2)
    candidate = Candidate.model_validate({
        "name": "Identity transform", "expression": "$close", "model": "regression",
        "regression": {"algorithm": "ols"},
        "transforms": [{"kind": "custom", "method": "art-" + "0" * 24}],
    })

    def run(cutoff):
        calls = []

        def identity(_method, values, operation):
            calls.append((operation, max(values["dates"]) if operation == "fit" else values["date"]))
            return {} if operation == "fit" else values["X"]

        mask = frame.date <= cutoff
        x = features.iloc[mask.to_numpy()]
        _, predictions, _, _ = signal(x, frame[mask], pd.DataFrame(index=x.index), protocol, candidate, custom=identity)
        return calls, predictions

    full, predictions = run(days[-1])
    truncated, earlier = run(days[28])
    assert full[:len(truncated)] == truncated
    pd.testing.assert_series_equal(predictions.loc[earlier.index], earlier)
