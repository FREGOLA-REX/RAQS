"""Study lifecycle owned by the engine: admission identity, grants, idempotent calls, stops and the answer.

The agent plane runs the model loop and its plans (studio tests); these tests pin the facts the engine keeps.
"""

import json

import pytest
from conftest import RUNTIME, admit

from raqs.app import App
from raqs.contracts import AssetContent, LearningRequest, Refusal, Settings
from raqs.data import simulated_market


def events(app, study_id, kind=None):
    return [e for e in app.store.events(study_id) if kind is None or e["kind"] == kind]


def test_execution_record_distinguishes_slots_cache_rejections_and_recorded_search_time(app, research_request):
    study = admit(app, research_request)

    def run(key, split="search"):
        app.store.db.execute("INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,status,created,purpose) VALUES(?,?,?,?,?,?,?,?,?)", (key, study.id, "{}", "{}", research_request.dataset, split, "completed", 0, "backtest"))

    def event(kind, at, **body):
        app.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (study.id, kind, json.dumps(body), at))

    run("run-first")
    run("run-second")
    run("run-sealed", "accept")
    event("tool_started", 1, call_id="refused", tool="backtest.run", arguments={"private_input": "not exposed"})
    event("experiment_reserved", 1.1, call_id="refused")
    event("tool_error", 2, call_id="refused", tool="backtest.run", code="rebalance_definition", detail="Conflicting schedule")
    event("experiment_started", 3, run_id="run-first", split="search")
    event("experiment_completed", 5, run_id="run-first", split="search")
    event("tool_result", 5.1, call_id="first", tool="backtest.run", result={"run_id": "run-first", "cached": False, "metrics": {"private_stat": "not exposed"}})
    event("tool_started", 6, call_id="cached", tool="backtest.run")
    event("tool_result", 6.1, call_id="cached", tool="backtest.run", result={"run_id": "run-first", "cached": True})
    event("experiment_started", 7, run_id="run-second", split="search")
    event("experiment_completed", 10, run_id="run-second", split="search")
    event("experiment_started", 11, run_id="run-sealed", split="accept")
    event("experiment_completed", 1000, run_id="run-sealed", split="accept")
    app.store.db.commit()
    result = app.studies.execution_record(study.id)
    assert result["timing_complete"] and result["recorded_interval_seconds"] == 5
    assert len(result["attempts"]) == 2
    calls = {call["call_id"]: call for call in result["calls"]}
    assert calls["refused"]["code"] == "rebalance_definition" and calls["refused"]["consumed_slot"]
    assert calls["cached"]["cached"] and not calls["first"]["cached"]
    assert "not exposed" not in json.dumps(result) and "run-sealed" not in json.dumps(result)
    run("run-old-without-timing")
    app.store.db.commit()
    unknown = app.studies.execution_record(study.id)
    assert not unknown["timing_complete"] and unknown["recorded_interval_seconds"] is None
    assert unknown["unrecorded_runs"] == ["run-old-without-timing"]


def test_a_study_call_records_its_result_and_a_replay_returns_it(app, research_request):
    study = admit(app, research_request)
    first = study.call("data.describe", call_id="unit/1")
    again = study.call("data.describe", call_id="unit/1")
    assert again == json.loads(json.dumps(first))
    assert len(events(app, study.id, "tool_started")) == 1
    assert first["source"]["kind"] == "simulated"


def test_a_refused_call_is_recorded_and_replays_as_the_same_refusal(app, research_request):
    study = admit(app, research_request)
    sealed_end = research_request.protocol.accept_end
    for _ in range(2):
        with pytest.raises(Refusal, match="sealed_evidence"):
            study.call("data.sample", {"end": sealed_end}, call_id="unit/sealed")
    assert len(events(app, study.id, "tool_started")) == 1
    assert [e["body"]["code"] for e in events(app, study.id, "tool_error")] == ["sealed_evidence"]


def test_an_interrupted_call_is_not_its_outcome_and_reuses_its_reservation(app, research_request, candidate):
    study = admit(app, research_request)
    flags = iter([True])

    def interrupt_once():
        return next(flags, False)

    with pytest.raises(Refusal, match="cancelled"):
        app.studies.call(
            study.id, "backtest.run", {"candidate": candidate.model_dump(mode="json")}, "unit/run", {}, interrupt_once
        )
    assert [e["kind"] for e in events(app, study.id) if e["kind"].startswith("tool_")] == [
        "tool_started",
        "tool_interrupted",
    ]
    result = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")}, call_id="unit/run")
    assert result["artifact_id"]
    assert study.task["experiments"] == 1, "the replay keeps the original reservation"


def test_sealed_evidence_is_refused_to_every_reader(app, research_request):
    sealed = app.store.put({"secret_result": "UNSEEN_FINAL_VALUE"}, kind="evaluation", scope="accept")
    study = admit(app, research_request)
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.call("data.sample", {"end": research_request.protocol.accept_end})
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.call("artifact.read", {"artifact_id": sealed, "section": "all"})
    assert "UNSEEN_FINAL_VALUE" not in json.dumps(app.store.events(study.id))


def test_the_answer_needs_real_evidence_and_commits_once(app, research_request):
    study = admit(app, research_request)
    with pytest.raises(Refusal, match="answer_evidence"):
        study.finish("No evidence", [])
    with pytest.raises(Refusal, match="unknown_artifact"):
        study.finish("Invented evidence", ["art-000000000000000000000000"])
    described = study.call("data.describe")
    record = study.finish("Source inspected; no performance claim.", [described["evidence_ref"]])
    assert record["state"] == "completed"
    assert record["answer"]["evidence_refs"] == [research_request.dataset]
    assert study.call("data.describe")["dataset"] == research_request.dataset
    with pytest.raises(Refusal, match="study_not_running"):
        study.call("backtest.run", {})
    assert app.store.task(study.id)["state"] == "completed"
    with pytest.raises(Refusal, match="task_terminal"):
        study.finish("again", [described["evidence_ref"]])


@pytest.mark.parametrize("ending", ["completed", "cancelled", "failed", "budget_exhausted"])
def test_finished_inspection_preserves_grants_cancellation_and_execution_finality(app, research_request, candidate, ending):
    study = admit(app, research_request)
    receipt = study.call("data.describe")
    own = app.store.put({"observation": "Owned existing evidence"}, kind="inspection_fixture", task_id=study.id)
    other = admit(app, research_request)
    foreign = app.store.put({"observation": "Other task"}, kind="inspection_fixture", task_id=other.id)
    sealed = app.store.put({"observation": "Reserved"}, kind="inspection_fixture", scope="accept", task_id=study.id)
    if ending == "completed":
        study.finish("Inspected.", [receipt["evidence_ref"]])
    else:
        app.studies.stop(study.id, ending, "Controlled lifecycle boundary")
    assert study.call("artifact.read", {"artifact_id": own, "section": "observation"})["content"] == "Owned existing evidence"
    for ref, code in [(foreign, "artifact_owner"), (sealed, "sealed_evidence")]:
        with pytest.raises(Refusal, match=code):
            study.call("artifact.read", {"artifact_id": ref})
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.call("data.sample", {"end": research_request.protocol.accept_end})
    with pytest.raises(Refusal, match="cancelled"):
        app.studies.call(study.id, "data.describe", {}, "cancelled-read", {}, cancelled=lambda: True)
    with pytest.raises(Refusal, match="study_not_running"):
        study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    for tool in ["factor.analyze", "research.define", "assets.propose"]:
        with pytest.raises(Refusal, match="study_not_running"):
            study.call(tool, {})
    assert app.store.task(study.id)["state"] == ending
    assert app.store.task(study.id)["experiments"] == 0
    if ending == "completed":
        report = {"verdict": "Existing inputs inspected.", "findings": ["No experiment ran."], "limitations": [], "next_steps": []}
        before = app.store.task(study.id)["answer"]
        for ref, code in [(foreign, "artifact_owner"), (sealed, "sealed_evidence")]:
            with pytest.raises(Refusal, match=code):
                app.studies.revise_report(study.id, report, "Invalid evidence must not be attached.", [ref])
            assert app.store.task(study.id)["answer"] == before
        app.studies.revise_report(study.id, report, "Attach inspected original evidence.", [own, own, f"{own}:observation"])
        audit = app.studies.report(study.id)["audit"]
        assert audit["evidence_refs"] == [receipt["evidence_ref"], own, f"{own}:observation"]
        assert audit["evidence_sources"] == [{"id": own, "kind": "inspection_fixture", "created": app.store.artifact_meta(own)["created"]}]


def test_a_learning_answer_must_cite_its_diagnosis(app, research_request):
    source = admit(app, research_request)
    source.finish("Inspected.", [source.call("data.describe")["evidence_ref"]])
    learning = admit(app, LearningRequest(objective="Diagnose the inspection.", source_tasks=(source.id,)))
    experience = learning.context().grants["experiences"][0]["experience_ref"]
    with pytest.raises(Refusal, match="diagnosis_required"):
        learning.finish("No diagnosis recorded", [experience])


def test_stops_pause_or_end_work_and_resume_needs_the_admitted_runtime(app, research_request):
    study = admit(app, research_request)
    app.studies.stop(study.id, "paused", "User paused")
    with pytest.raises(Refusal, match="study_not_running"):
        study.call("data.describe")
    with pytest.raises(Refusal, match="runtime_changed"):
        app.studies.begin(study.id, {**RUNTIME, "model": "another"})
    app.studies.begin(study.id, RUNTIME)
    assert study.call("data.describe")["dataset"] == research_request.dataset
    app.studies.stop(study.id, "cancelled", "User cancelled")
    with pytest.raises(Refusal, match="task_terminal"):
        app.studies.begin(study.id, RUNTIME)


def test_admission_identity_is_immutable(app, research_request):
    study = admit(app, research_request, study_id="study-identity01")
    assert app.create(research_request, runtime=RUNTIME, task_id=study.id) == study.id
    with pytest.raises(Refusal, match="task_identity_conflict"):
        app.create(research_request, runtime={**RUNTIME, "model": "another"}, task_id=study.id)
    changed = research_request.model_copy(update={"objective": "Another question"})
    with pytest.raises(Refusal, match="task_identity_conflict"):
        app.create(changed, runtime=RUNTIME, task_id=study.id)


def test_feature_grants_are_fixed_at_admission(app, research_request):
    study = admit(app, research_request)
    app.registry.enabled = frozenset({"research"})
    with pytest.raises(Refusal, match="task_grants_changed"):
        study.call("data.describe")


def test_studies_pin_asset_versions_at_admission(app, research_request):
    asset = AssetContent(
        kind="skill", name="Method", scope="daily", content={"instructions": "Inspect actual costs."}
    )
    old = app.assets.seed("method", asset)
    study = admit(app, research_request.model_copy(update={"asset_ids": ("method",)}))
    changed = AssetContent(kind="skill", name="Method", scope="daily", content={"instructions": "Inspect actual costs and turnover."})
    app.assets.edit_by_user("method", changed, old["version"], "Also turnover")
    assert app.assets.active("method")["version"] != old["version"]
    bound = app.studies.brief(study.id)["bound_assets"][0]
    assert bound["version"] == old["version"]
    assert bound["content"]["instructions"] == "Inspect actual costs."


def test_a_structure_asset_is_retired_on_write(app, research_request):
    with pytest.raises(Refusal, match="asset_kind_retired"):
        structure = AssetContent(
            kind="structure",
            name="source first",
            scope="daily research",
            content={
                "steps": [{"id": "source", "goal": "Inspect dataset before deciding", "tools": ["data.describe"]}]
            },
        )
        app.assets.seed("structure", structure)


def test_disabled_features_are_neither_discoverable_nor_callable(tmp_path, research_request):
    closed = App(tmp_path / "closed", Settings())
    try:
        names = {tool["name"] for tool in closed.registry.catalog()}
        assert "optimize.search" not in names and "assets.propose" not in names
        dataset = closed.datasets.register(*simulated_market(seed=71, assets=6, days=100))["id"]
        study = admit(closed, research_request.model_copy(update={"dataset": dataset}))
        with pytest.raises(Refusal, match="feature_closed"):
            study.call("optimize.search", {})
    finally:
        closed.close()


def test_the_catalog_carries_model_requirements(app):
    tools = {tool["name"]: tool for tool in app.registry.catalog("research")}
    assert tools["chart.inspect"]["requires"] == ["images"]
    assert tools["backtest.run"]["requires"] == []


def test_specialist_research_tools_load_on_demand_but_stay_core_where_they_are_the_job(app):
    research = {tool["name"]: tool["deferred"] for tool in app.registry.catalog("research")}
    assert not research["backtest.run"] and not research["factor.analyze"] and not research["research.define"]
    assert research["selection.audit"] and research["assets.propose"] and research["factor.portfolios"]
    learning = {tool["name"]: tool["deferred"] for tool in app.registry.catalog("learning")}
    assert not any(learning.values()), "a learning study proposes assets; nothing it needs is deferred"


def test_a_study_brief_states_its_measurement_from_the_protocol(app, research_request):
    from conftest import admit

    study = admit(app, research_request.model_copy(update={"protocol": research_request.protocol.model_copy(update={"horizon": 3, "fee_bps": 8})}))
    measurement = app.studies.brief(study.id)["measurement"]
    assert measurement["label"].startswith("Forward return for horizon 3: open(t+4) / open(t+1) - 1")
    assert "last 4 trading days of a split have no label" in measurement["label_window"]
    assert "charged 10 bps (fee 8 + slippage 2)" in measurement["execution"]
    assert "min(0.25, 1 / top_k)" in measurement["portfolio_top_k"]
    assert "first N-1 trading days, and after a name lists or resumes from a suspension inside it, a window is partial" in measurement["expressions"]
    assert "reaches the threshold; a name below it is never bought" in measurement["min_signal"]


def test_measurement_counts_bars_on_minute_data(research_request):
    from raqs.research import measurement

    stated = measurement(research_request, {"clock": {"timeframe": "minute", "compression": 5}})
    assert "over 5-minute bars" in stated["label"] and "the last 2 5-minute bars of a split" in stated["label_window"]
    assert "filled at the next bar's open" in stated["execution"]


def test_an_image_a_study_reads_counts_as_an_image_not_as_text(app, research_request, candidate):
    """C05 (B07a, §223): a two-year backtest's chart, 85 KB as PNG, counted as 114 KB of text against the 100 KB result
    limit and was refused every time. The image is held to its own limit; the text beside it to the text limit."""
    from raqs.studies import IMAGE_LIMIT, RESULT_LIMIT, result_size

    picture = {"artifact_id": "art-x", "image": {"data": "A" * 120_000, "mimeType": "image/png"}, "numbers": {"net_return": 0.1}}
    assert result_size(picture) < 1_000 < RESULT_LIMIT
    with pytest.raises(Refusal, match="image is too large"):
        result_size({**picture, "image": {"data": "A" * (IMAGE_LIMIT + 1)}})
    assert result_size({"text": "x" * (RESULT_LIMIT + 1)}) > RESULT_LIMIT, "text is held as before"
    study = admit(app, research_request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    shown = study.call("chart.inspect", {"artifact_id": run["artifact_id"]})
    assert shown["image"]["data"] and shown["numbers"]
