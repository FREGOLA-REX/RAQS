"""A custom composition method run again (platform design §53, part (a), the test session's check of results): the same
code on the same data gives the same numbers when the run really executes again, not from its cache; tracking an
adopted strategy replays the method as it was; automatic research on that strategy, which §53 says replays it as is,
can run the version in use; a next version with a custom method of its own is compared with that version in use; and a
custom processing step and a custom universe (part (b)) also give the same numbers when their runs execute again."""

import pytest
from conftest import admit
from test_custom_methods import CUSTOM_RANK, NAMED_STOCKS
from test_strategy_rules import market
from test_tracking import downloaded, source_with
from test_workspace import call

from raqs.contracts import Candidate, CompositionSpec, Protocol, TaskRequest

INVERSE_VOLATILITY = '''
def weights(features, history, parameters):
    import numpy as np
    ic = np.array([row["ic"] for row in history])
    return list(1 / (ic.std(axis=0) + parameters.get("floor", 1e-6)))
'''
SMALL = {"experiments": 20, "round_experiments": 4, "patience": 2}


def candidate(method, floor=1e-4):
    composition = CompositionSpec(kind="custom", method=method, lookback=10, min_observations=5, refit_every=5, parameters={"floor": floor})
    return Candidate(name="custom weights", expression="$close/Ref($close,5)-1", extra_features=("Mean($volume,5)/Mean($volume,20)",), top_k=2, composition=composition)


def register(study, floor=1e-4):
    return study.call("method.custom", {"layer": "composition", "code": INVERSE_VOLATILITY, "description": "Weights each factor by the inverse of its IC volatility, floored.", "parameters": {"floor": floor}})["method_id"]


def fitted(receipt):
    return [(trace["date"], trace["weights"]) for trace in receipt["factors"]["composition_weights"] if trace["status"] == "fitted"]


def test_the_same_code_run_again_from_scratch_gives_the_same_numbers(app, research_request):
    study = admit(app, research_request)
    method = register(study)
    first = study.call("backtest.run", {"candidate": candidate(method).model_dump(mode="json")})
    before = app.store.artifact(first["artifact_id"], task_id=study.id)
    # The cache answers a run already completed; this one must execute again, from the code that travels with it.
    app.store.db.execute("UPDATE runs SET status='failed' WHERE id=?", (first["run_id"],))
    app.store.db.commit()
    again = study.call("backtest.run", {"candidate": candidate(method).model_dump(mode="json")})
    assert again["cached"] is False and again["run_id"] == first["run_id"], "the same run, executed again"
    after = app.store.artifact(again["artifact_id"], task_id=study.id)
    assert fitted(before) and fitted(after) == fitted(before), "the same weights on the same refit dates"
    assert [row["account"] for row in after["daily"]] == [row["account"] for row in before["daily"]], "the same account, day by day"
    assert after["metrics"] == before["metrics"]


def executed_again(app, study, candidate_json, first):
    """The same run executed again, not answered from the cache, and its receipt beside the first one's."""
    app.store.db.execute("UPDATE runs SET status='failed' WHERE id=?", (first["run_id"],))
    app.store.db.commit()
    again = study.call("backtest.run", {"candidate": candidate_json})
    assert again["cached"] is False and again["run_id"] == first["run_id"]
    return app.store.artifact(first["artifact_id"], task_id=study.id), app.store.artifact(again["artifact_id"], task_id=study.id)


def test_a_custom_rank_step_run_again_from_scratch_gives_the_built_in_rank_s_numbers(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "processing", "code": CUSTOM_RANK, "description": "Ranks each day's cross-section to the -0.5 to 0.5 range."})["method_id"]
    base = {"name": "ranked", "expression": "$close/Ref($close,5)-1", "top_k": 2}
    reference = app.store.artifact(study.call("backtest.run", {"candidate": {**base, "processing": [{"kind": "rank"}]}})["artifact_id"], task_id=study.id)
    custom = {**base, "processing": [{"kind": "custom", "method": method}]}
    before, after = executed_again(app, study, custom, study.call("backtest.run", {"candidate": custom}))
    assert after["metrics"] == before["metrics"] and [row["account"] for row in after["daily"]] == [row["account"] for row in before["daily"]]
    assert after["metrics"]["net_return"] == pytest.approx(reference["metrics"]["net_return"], abs=1e-12), "and the built-in rank's"
    assert [order["instrument"] for order in after["orders"]] == [order["instrument"] for order in reference["orders"]]


def test_a_custom_universe_run_again_from_scratch_gives_the_same_numbers(app, research_request):
    study = admit(app, research_request)
    method = study.call("method.custom", {"layer": "universe", "code": NAMED_STOCKS, "description": "Keeps the stocks named in its parameters.", "parameters": {"stocks": ["A", "B"]}})["method_id"]
    narrowed = Candidate(name="named stocks", expression="$close/Ref($close,5)-1", top_k=2, universe={"method": method, "parameters": {"stocks": ["SIM0000", "SIM0001", "SIM0002"]}, "lookback": 10}).model_dump(mode="json")
    before, after = executed_again(app, study, narrowed, study.call("backtest.run", {"candidate": narrowed}))
    assert after["metrics"] == before["metrics"] and [order["instrument"] for order in after["orders"]] == [order["instrument"] for order in before["orders"]]
    assert {order["instrument"] for order in after["orders"]} <= {"SIM0000", "SIM0001", "SIM0002"}


@pytest.fixture
def data(app, monkeypatch):
    frame, dates = market(days=360)
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)

    def refresh(through=dates[-1]):
        return call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})

    return {"old": old, "dates": dates, "refresh": refresh}


def adopted(app, data):
    """A strategy with a custom composition, researched on the earlier download and adopted, then newer data in."""
    kept = data["old"]["dates"]
    request = TaskRequest(objective="Measure two factors weighted by inverse IC volatility after costs.", dataset=data["old"]["id"], protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1]))
    study = admit(app, request)
    method = register(study)
    run = study.call("backtest.run", {"candidate": candidate(method).model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id, "name": "Inverse IC volatility"})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    data["refresh"]()
    return saved["asset_id"], method


@pytest.mark.engine
def test_tracking_replays_an_adopted_custom_composition_as_it_was(app, data):
    strategy, method = adopted(app, data)
    status = app.tracking.update(strategy)
    assert not status["stale"]
    record = status["record"]
    receipt = app.store.artifact(record["artifact_id"]) if record.get("artifact_id") else None
    if receipt is not None:
        assert all(trace["method"] == method for trace in receipt["factors"]["composition_weights"] if trace["status"] == "fitted")
    assert record["window"][1] == data["dates"][-1], "measured through the newest data"


@pytest.mark.engine
def test_automatic_research_can_run_the_version_in_use_of_a_custom_composition(app, data):
    strategy, _method = adopted(app, data)
    app.improvement.start(strategy, settings=SMALL)
    round_id = app.improvement.claim(strategy)["id"]
    drafted = call(app, "study.draft", {"objective": "Find a better version.", "round": round_id})
    request = TaskRequest.model_validate(drafted["request"])
    study = admit(app, request)
    # The round starts from the version in use, whose composition is the method written in the original study.
    start = study.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    assert start["artifact_id"]


@pytest.mark.engine
def test_a_next_version_with_its_own_custom_method_is_compared_with_a_custom_version_in_use(app, data):
    strategy, in_use = adopted(app, data)
    drafted = call(app, "study.draft", {"objective": "Does a higher floor on the weights do better?", "auto_fields": [], "asset_ids": [strategy]})
    study = admit(app, TaskRequest.model_validate(drafted["request"]))
    # The version in use, measured in this study: its method was written in the study it came from.
    baseline = study.call("backtest.run", {"candidate": candidate(in_use).model_dump(mode="json")})
    # The next version: the same code registered here with a higher floor, a method of this study.
    mine = register(study, floor=1e-2)
    chosen = study.call("backtest.run", {"candidate": candidate(mine, floor=1e-2).model_dump(mode="json")})
    app.studies.finish(study.id, "Searched.", [chosen["artifact_id"]], [], chosen["run_id"], {"verdict": "A higher floor.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    [listed] = [item for item in app.assets.proposals("draft") if item["id"] == saved["proposal_id"]]
    comparison = app.strategy_rules.annotate([listed])[0]["comparison"]
    assert comparison["current"], comparison
    assert comparison["search"]["in_use"]["run"] == baseline["run_id"] and comparison["search"]["candidate"]["run"] == chosen["run_id"]
    assert comparison["test"]["in_use"]["run"] and comparison["test"]["candidate"]["run"], "both measured on the test, each with its own method"
    again = app.strategy_rules.compare(saved["proposal_id"])
    assert again["test"]["in_use"]["run"] and again["test"]["candidate"]["run"]
