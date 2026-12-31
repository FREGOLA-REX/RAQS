"""Distinct declared round quotas, driven through the real admission/tool path with nonempty call identities."""
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Barrier, Event

import pytest
from conftest import admit
from test_improvement import SMALL, adopted
from test_improvement import data as data
from test_workspace import call

from raqs.app import App
from raqs.contracts import Refusal, TaskRequest
from raqs.store import Store


def round_study(app, data, candidate):
    strategy = adopted(app, data, candidate)
    app.improvement.start(strategy, settings=SMALL)
    round_ = app.improvement.claim(strategy)
    request = TaskRequest.model_validate(call(app, "study.draft", {"objective": "Check the existing separate round quotas.", "round": round_["id"]})["request"])
    assert request.budget.experiments == 6
    return admit(app, request), request.initial_candidate


@pytest.mark.engine
def test_a_fifth_valid_backtest_cannot_borrow_a_screening_slot(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")})
    for interval in (2, 3, 4):
        variant = initial.model_copy(update={"name": f"Controlled cadence {interval}", "rebalance_every": interval})
        study.call("backtest.run", {"candidate": variant.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 4
    variant = initial.model_copy(update={"name": "Controlled fifth backtest", "rebalance_every": 7})
    with pytest.raises(Refusal) as error:
        study.call("backtest.run", {"candidate": variant.model_dump(mode="json")})
    assert error.value.code == "round_experiment_budget"
    assert app.store.task(study.id)["experiments"] == 4
    study.call("factor.analyze", {"candidate": initial.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 5


@pytest.mark.engine
def test_a_third_diagnostic_cannot_borrow_a_backtest_slot(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")})
    for lookback in (2, 3):
        variant = initial.model_copy(update={"name": f"Controlled signal {lookback}", "expression": f"$close / Ref($close,{lookback}) - 1"})
        study.call("factor.analyze", {"candidate": variant.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 3
    variant = initial.model_copy(update={"name": "Controlled third diagnostic", "expression": "$close / Ref($close,4) - 1"})
    with pytest.raises(Refusal) as error:
        study.call("factor.analyze", {"candidate": variant.model_dump(mode="json")})
    assert error.value.code == "round_experiment_budget"
    assert app.store.task(study.id)["experiments"] == 3
    variant = initial.model_copy(update={"name": "Remaining legal backtest", "rebalance_every": 7})
    study.call("backtest.run", {"candidate": variant.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 4


@pytest.mark.engine
def test_one_optimization_tool_call_counts_each_trial_and_reuses_its_completed_result(app, research_request, candidate):
    study = admit(app, research_request)
    arguments = {"expression_template": "$close / Ref($close,{n}) - 1", "parameters": {"n": [2, 3, 4]}, "candidate": candidate.model_dump(mode="json"), "max_candidates": 3}
    first = study.call("optimize.search", arguments, call_id="batch/search")
    assert first["candidate_count"] == 3
    assert app.store.task(study.id)["experiments"] == 3
    study.call("optimize.search", arguments, call_id="batch/search")
    assert app.store.task(study.id)["experiments"] == 3


@pytest.mark.engine
def test_one_group_tool_call_counts_each_account_and_reuses_its_checkpoint(app, research_request, candidate):
    study = admit(app, research_request)
    arguments = {"candidate": candidate.model_dump(mode="json"), "groups": 3}
    study.call("factor.portfolios", arguments, call_id="batch/groups")
    assert app.store.task(study.id)["experiments"] == 3
    study.call("factor.portfolios", arguments, call_id="batch/groups-again")
    assert app.store.task(study.id)["experiments"] == 3


@pytest.mark.engine
@pytest.mark.parametrize("kind", ["groups", "search"])
def test_interrupted_batch_keeps_completed_items_and_reservations_across_call_ids(app, research_request, candidate, monkeypatch, kind):
    study = admit(app, research_request)
    original = app.engine.run
    admitted = 0
    interrupted = False

    def worker(*args, **kwargs):
        nonlocal admitted, interrupted
        admitted += 1
        if admitted == 2 and not interrupted:
            interrupted = True
            raise Refusal("cancelled", "Controlled interruption after numerical reservation")
        return original(*args, **kwargs)

    monkeypatch.setattr(app.engine, "run", worker)
    if kind == "groups":
        tool = "factor.portfolios"
        arguments = {"candidate": candidate.model_dump(mode="json"), "groups": 3}
    else:
        tool = "optimize.search"
        arguments = {"expression_template": "$close / Ref($close,{n}) - 1", "parameters": {"n": [2, 3, 4]}, "candidate": candidate.model_dump(mode="json"), "max_candidates": 3}
    with pytest.raises(Refusal, match="Controlled interruption"):
        study.call(tool, arguments, call_id=f"partial/{kind}")
    assert study.task["experiments"] == 2
    kept = {r["id"] for r in app.store.db.execute("SELECT id FROM runs WHERE task_id=? AND status='completed'", (study.id,))}
    assert len(kept) == 1
    study.call(tool, arguments, call_id=f"continued/{kind}")
    after = {r["id"] for r in app.store.db.execute("SELECT id FROM runs WHERE task_id=? AND status='completed'", (study.id,))}
    assert kept <= after and len(after) == 3
    assert study.task["experiments"] == 3, "the resumed second item keeps its first reservation"


@pytest.mark.engine
def test_independent_connections_cannot_both_take_the_last_backtest_slot(app, data, candidate):
    study, _ = round_study(app, data, candidate)
    ctx = study.context()
    for number in range(3):
        replace(ctx, call_id=f"admitted/{number}").reserve_experiment("backtest")
    barrier = Barrier(2)

    def compete(number):
        store = Store(app.store.root)
        try:
            local = replace(ctx, store=store, call_id=f"concurrent/{number}")
            barrier.wait(timeout=10)
            try:
                local.reserve_experiment("backtest")
                return "admitted"
            except Refusal as error:
                return error.code
        finally:
            store.db.close()

    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(workers.map(compete, (1, 2)))
    assert sorted(results) == ["admitted", "round_experiment_budget"]
    assert study.task["experiments"] == 4


@pytest.mark.engine
def test_static_refusal_is_free_but_admitted_worker_failure_remains_charged(app, research_request, candidate, monkeypatch):
    study = admit(app, research_request)
    invalid = candidate.model_copy(update={"expression": "$unknown / Ref($unknown,2)"})
    with pytest.raises(Refusal):
        study.call("backtest.run", {"candidate": invalid.model_dump(mode="json")}, call_id="static/refusal")
    # More holdings than the data has is a static fact of the data, refused before admission (§221).
    too_many = candidate.model_copy(update={"top_k": 200})
    with pytest.raises(Refusal, match="top_k 200 is more than"):
        study.call("backtest.run", {"candidate": too_many.model_dump(mode="json")}, call_id="static/holdings")
    assert study.task["experiments"] == 0

    def crashed(*args, **kwargs):
        raise Refusal("engine_failed", "the numerical worker stopped")

    monkeypatch.setattr(app.engine, "run", crashed)
    for _ in range(2):
        with pytest.raises(Refusal, match="the numerical worker stopped"):
            study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")}, call_id="worker/failure")
    assert study.task["experiments"] == 1


@pytest.mark.engine
def test_legacy_direct_tool_proof_is_read_without_rewriting_its_reservation(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")}, call_id="legacy/direct")
    record = app.store.db.execute("SELECT seq FROM events WHERE task_id=? AND kind='experiment_reserved'", (study.id,)).fetchone()
    legacy = json.dumps({"call_id": "legacy/direct"})
    app.store.db.execute("UPDATE events SET body=? WHERE seq=?", (legacy, record["seq"]))
    app.store.db.commit()
    for lookback in (2, 3):
        variant = initial.model_copy(update={"expression": f"$close / Ref($close,{lookback}) - 1"})
        study.call("factor.analyze", {"candidate": variant.model_dump(mode="json")})
    assert study.task["experiments"] == 3
    assert app.store.db.execute("SELECT body FROM events WHERE seq=?", (record["seq"],)).fetchone()["body"] == legacy


@pytest.mark.engine
def test_historical_total_only_round_keeps_its_declared_pool(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    row = app.store.db.execute("SELECT parent FROM improvement_rounds WHERE id=?", (study.task["request"]["round"],)).fetchone()
    parent = json.loads(row["parent"])
    del parent["budget"]["backtests"], parent["budget"]["screening"]
    app.store.db.execute("UPDATE improvement_rounds SET parent=? WHERE id=?", (json.dumps(parent), study.task["request"]["round"]))
    app.store.db.commit()  # Controlled historical-contract fixture, before its first measurement.
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")})
    for number in range(2, 6):
        variant = initial.model_copy(update={"name": f"Legacy total pool {number}", "rebalance_every": number})
        study.call("backtest.run", {"candidate": variant.model_dump(mode="json")})
    assert study.task["experiments"] == 5


@pytest.mark.engine
def test_search_stops_at_its_category_limit_without_inventing_unadmitted_failures(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")})
    result = study.call("optimize.search", {"expression_template": "$close / Ref($close,{n}) - 1", "parameters": {"n": [2, 3, 4, 6, 7]}, "candidate": initial.model_dump(mode="json"), "max_candidates": 5}, call_id="bounded/search")
    assert result["candidate_count"] == 3 and result["stop_reason"] == "numerical_experiment_budget"
    assert all("error" not in item for item in app.store.artifact(result["artifact_id"])["results"])
    assert study.task["experiments"] == 4
    study.call("factor.analyze", {"candidate": initial.model_dump(mode="json")})
    assert study.task["experiments"] == 5


@pytest.mark.engine
def test_group_preflight_cannot_borrow_the_backtest_pool(app, data, candidate):
    study, initial = round_study(app, data, candidate)
    study.call("backtest.run", {"candidate": initial.model_dump(mode="json")})
    with pytest.raises(Refusal) as error:
        study.call("factor.portfolios", {"candidate": initial.model_dump(mode="json"), "groups": 3})
    assert error.value.code == "round_experiment_budget"
    assert study.task["experiments"] == 1
    assert app.store.db.execute("SELECT count(*) AS n FROM runs WHERE task_id=?", (study.id,)).fetchone()["n"] == 1


def test_a_recovered_item_cannot_change_category(app, research_request):
    study = admit(app, research_request)
    first = replace(study.context(), call_id="outer/one", measurement="stable-item")
    first.reserve_experiment("backtest")
    replace(first, call_id="outer/recovery").reserve_experiment("backtest")
    with pytest.raises(Refusal) as error:
        replace(first, call_id="outer/another").reserve_experiment("screening")
    assert error.value.code == "experiment_identity"
    assert study.task["experiments"] == 1


@pytest.mark.engine
def test_unknown_legacy_usage_is_not_guessed_or_rewritten(app, data, candidate):
    study, _ = round_study(app, data, candidate)
    previous = replace(study.context(), call_id="legacy/unknown")
    previous.reserve_experiment("backtest")
    row = app.store.db.execute("SELECT seq FROM events WHERE task_id=? AND kind='experiment_reserved'", (study.id,)).fetchone()
    legacy = json.dumps({"call_id": "legacy/unknown"})
    app.store.db.execute("UPDATE events SET body=? WHERE seq=?", (legacy, row["seq"]))
    app.store.db.commit()  # A real legacy slot with no canonical direct-tool proof; not a guessed category.
    previous.reserve_experiment("backtest")  # Its admitted exact call can finish.
    with pytest.raises(Refusal) as error:
        replace(previous, call_id="new/permission").reserve_experiment("screening")
    assert error.value.code == "round_budget_unclassified"
    assert study.task["experiments"] == 1
    assert app.store.db.execute("SELECT body FROM events WHERE seq=?", (row["seq"],)).fetchone()["body"] == legacy


@pytest.mark.engine
@pytest.mark.parametrize("kind", ["groups", "search"])
def test_last_admitted_slot_can_finish_after_the_total_pool_is_full(app, research_request, candidate, monkeypatch, kind):
    request = research_request.model_copy(update={"budget": research_request.budget.model_copy(update={"experiments": 3})})
    study = admit(app, request)
    original, calls = app.engine.run, 0

    def worker(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 3:
            raise Refusal("cancelled", "Controlled last-slot interruption")
        return original(*args, **kwargs)

    monkeypatch.setattr(app.engine, "run", worker)
    if kind == "groups":
        tool = "factor.portfolios"
        arguments = {"candidate": candidate.model_dump(mode="json"), "groups": 3}
    else:
        tool = "optimize.search"
        arguments = {"expression_template": "$close / Ref($close,{n}) - 1", "parameters": {"n": [2, 3, 4]}, "candidate": candidate.model_dump(mode="json"), "max_candidates": 3}
    with pytest.raises(Refusal, match="last-slot"):
        study.call(tool, arguments, call_id=f"last-slot/{kind}")
    assert study.task["experiments"] == 3
    study.call(tool, arguments, call_id=f"last-slot-recovery/{kind}")
    assert study.task["experiments"] == 3
    assert app.store.db.execute("SELECT count(*) AS n FROM runs WHERE task_id=? AND status='completed'", (study.id,)).fetchone()["n"] == 3


@pytest.mark.engine
@pytest.mark.parametrize("interruption", ["cancelled", "paused"])
def test_interrupted_call_identity_cannot_turn_one_reservation_into_another_measurement(app, research_request, candidate, monkeypatch, interruption):
    study = admit(app, research_request)
    original, first = app.engine.run, True

    def worker(*args, **kwargs):
        nonlocal first
        result = original(*args, **kwargs)
        if first:
            first = False
            raise Refusal(interruption, "Controlled response lost after the first measurement completed")
        return result

    monkeypatch.setattr(app.engine, "run", worker)
    initial = candidate.model_dump(mode="json")
    with pytest.raises(Refusal, match="Controlled response lost"):
        study.call("backtest.run", {"candidate": initial}, call_id="direct/recovery")
    changed = candidate.model_copy(update={"rebalance_every": 7}).model_dump(mode="json")
    for name, arguments in [("backtest.run", {"candidate": changed}), ("factor.analyze", {"candidate": initial})]:
        with pytest.raises(Refusal) as error:
            study.call(name, arguments, call_id="direct/recovery")
        assert error.value.code == "call_identity"
    assert study.task["experiments"] == 1
    assert app.store.db.execute("SELECT count(*) AS n FROM runs WHERE task_id=?", (study.id,)).fetchone()["n"] == 1
    assert len([e for e in app.store.events(study.id) if e["kind"] == "tool_started"]) == 1
    assert not [e for e in app.store.events(study.id) if e["kind"] == "tool_error"]
    reordered = {"candidate": dict(reversed(list(initial.items())))}
    result = app.studies.call(study.id, "backtest.run", reordered, "direct/recovery", {"different_origin": True})
    assert result["run_id"] and study.task["experiments"] == 1
    study.call("backtest.run", {"candidate": changed}, call_id="direct/new-measurement")
    assert study.task["experiments"] == 2


@pytest.mark.engine
def test_mixed_legacy_starts_do_not_prove_a_single_category_slot(app, data, candidate):
    study, _ = round_study(app, data, candidate)
    app.store.event(study.id, "tool_started", {"call_id": "legacy/mixed", "tool": "backtest.run", "arguments": {"candidate": {}}})
    previous = replace(study.context(), call_id="legacy/mixed")
    previous.reserve_experiment("backtest")
    row = app.store.db.execute("SELECT seq FROM events WHERE task_id=? AND kind='experiment_reserved'", (study.id,)).fetchone()
    legacy = json.dumps({"call_id": "legacy/mixed"})
    app.store.db.execute("UPDATE events SET body=? WHERE seq=?", (legacy, row["seq"]))
    app.store.db.commit()
    app.store.event(study.id, "tool_started", {"call_id": "legacy/mixed", "tool": "optimize.search", "arguments": {"parameters": {}}})
    with pytest.raises(Refusal) as error:
        replace(previous, call_id="fresh/category").reserve_experiment("screening")
    assert error.value.code == "round_budget_unclassified"
    assert study.task["experiments"] == 1


def test_two_connections_cannot_bind_one_unfinished_call_to_different_inputs(app, research_request):
    study = admit(app, research_request)
    barrier, entered, refused, release = Barrier(2), Event(), Event(), Event()

    def request(limit):
        local = App(app.store.root, app.settings, migrate=False)
        original = local.registry.call

        def held(name, arguments, context):
            entered.set()
            if not release.wait(timeout=15):
                raise RuntimeError("Controlled first operation was not released")
            return original(name, arguments, context)

        local.registry.call = held
        try:
            barrier.wait(timeout=15)
            try:
                local.studies.call(study.id, "data.sample", {"limit": limit}, "shared/unfinished", {})
                return "completed"
            except Refusal as error:
                refused.set()
                return error.code
        finally:
            local.close()

    with ThreadPoolExecutor(max_workers=2) as workers:
        futures = [workers.submit(request, limit) for limit in (1, 2)]
        try:
            assert entered.wait(timeout=15)
            assert refused.wait(timeout=15), "the conflicting second input must be rejected while the first is in flight"
        finally:
            release.set()
        results = [future.result(timeout=15) for future in futures]
    assert sorted(results) == ["call_identity", "completed"]
    assert len([e for e in app.store.events(study.id) if e["kind"] == "tool_started"]) == 1
    assert not [e for e in app.store.events(study.id) if e["kind"] == "tool_error"]


@pytest.mark.engine
def test_tpe_finishes_its_admitted_last_point_before_sampling_another(app, research_request, candidate, monkeypatch):
    import optuna

    request = research_request.model_copy(update={"budget": research_request.budget.model_copy(update={"experiments": 3})})
    study = admit(app, request)
    original, executions = app.engine.run, []

    def worker(*args, **kwargs):
        executions.append(args[3].model_dump(mode="json"))
        if len(executions) == 3:
            raise Refusal("paused", "Controlled TPE last-slot interruption")
        return original(*args, **kwargs)

    monkeypatch.setattr(app.engine, "run", worker)
    choices = [2, 3, 4, 6, 7]
    arguments = {"expression_template": "$close / Ref($close,{n}) - 1", "parameters": {"n": choices}, "candidate": candidate.model_dump(mode="json"), "algorithm": "tpe", "max_candidates": 3, "seed": 9}
    with pytest.raises(Refusal, match="TPE last-slot"):
        study.call("optimize.search", arguments, call_id="tpe/last-slot")
    checkpoint = next(e["body"] for e in reversed(app.store.events(study.id)) if e["kind"] == "optimization_checkpoint")
    body = app.store.artifact(checkpoint["artifact_id"])
    used = {trial["parameters"]["n"] for trial in body["sampler_trials"] if "n" in trial["parameters"]}
    different = next(value for value in choices if value not in used)
    # A sampler is free to suggest an unseen point. That must not displace an already admitted unfinished point.
    monkeypatch.setattr(optuna.samplers.TPESampler, "sample_independent", lambda *_args, **_kwargs: different)
    result = study.call("optimize.search", arguments, call_id="tpe/recovered-slot")
    assert result["candidate_count"] == 3
    assert len(executions) == 4 and executions[2] == executions[3]
    assert study.task["experiments"] == 3
