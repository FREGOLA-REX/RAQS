"""Cross-task learning contracts. Scripted judgments are not model improvement evidence."""

import pytest
from conftest import RUNTIME, Study, admit, create, quote
from test_state_assets import review

from raqs.contracts import AssetContent, Budget, LearningRequest, Refusal, digest


def context(app, task):
    return app.studies.context(task)


def source(app, request, *, scope="search"):
    """A completed source study that inspected its data, admitted with the given evidence scope."""
    task = app._admit(
        request, [app.assets.resolve(ref) for ref in request.asset_ids], runtime=RUNTIME, evidence_scope=scope
    )
    app.studies.begin(task, RUNTIME)
    study = Study(app, task)
    study.finish(
        "Source inspected; no strategy performance claimed.", [study.call("data.describe")["evidence_ref"]]
    )
    return task


def prepared(app, request):
    old = AssetContent(
        kind="skill",
        name="Source checks",
        scope="contract simulation",
        content={"instructions": "Read evidence and preserve uncertainty."},
    )
    installed = app.assets.seed("method", old)
    task = source(app, request.model_copy(update={"asset_ids": ("method",)}))
    learning = LearningRequest(
        objective="Investigate source evidence without making a performance claim.",
        source_tasks=(task,),
        asset_ids=("method",),
        new_asset_ids=("new-note",),
    )
    return task, admit(app, learning).id, installed


def diagnosis(ctx, *, owner="asset", status="supported", asset_ids=("method",)):
    ref = ctx.grants["experiences"][0]["experience_ref"]
    return ctx.registry.call(
        "learning.diagnose",
        {
            "findings": [
                {
                    "hypothesis": "Contract scenario: source qualifications need explicit preservation.",
                    "owner": owner,
                    "asset_ids": list(asset_ids),
                    "status": status,
                    "intervention": "edit" if owner == "asset" and status == "supported" else "none",
                    "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."},
                    **({"content": "method"} if owner == "asset" and status == "supported" else {}),
                    "support_refs": [ref],
                    **({"quotes": [quote(ctx, ref)]} if owner == "asset" and status == "supported" else {}),
                    "counter_refs": [],
                    "next_check": "Run independent original/candidate tasks; no causal or quality improvement claim yet.",
                }
            ],
            **({"walked": [{"stage": "member_execution", "node": None, "given": "right", "made": "wrong", "ref": ref}]} if owner == "asset" and status == "supported" else {}),
        },
        ctx,
    )


def run_learning(app, task):
    """Read the experience, diagnose, draft a bounded method candidate and finish with evidence."""
    study = Study(app, task)
    ref = study.context().grants["experiences"][0]["experience_ref"]
    study.call("artifact.read", {"artifact_id": ref})
    diagnostic = study.call(
        "learning.diagnose",
        {
            "findings": [
                {
                    "hypothesis": "Contract-simulated improvement direction, not a real semantic judgment.",
                    "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."},
                    "content": "method",
                    "owner": "asset",
                    "asset_ids": ["method"],
                    "status": "supported",
                    "support_refs": [ref],
                    "quotes": [quote(study.context(), ref)],
                    "counter_refs": [],
                    "next_check": "Compare on independent source tasks.",
                }
            ]
        },
    )["artifact_id"]
    proposal = study.call(
        "assets.propose",
        {
            "asset_id": "method",
            "asset": {
                "kind": "skill",
                "name": "Source checks",
                "scope": "contract simulation",
                "content": {"instructions": "Read evidence, preserve material qualifications and unknowns."},
            },
            "evidence_refs": [ref],
            "diagnosis_ref": diagnostic,
            "rationale": "Contract-only lifecycle validation; semantic improvement remains untested.",
        },
    )["proposal_id"]
    return study.finish("Candidate is a draft; no performance evidence.", [diagnostic, proposal])


def record_no_change(app, task):
    """A complete learning outcome that keeps the original: diagnosis recorded, nothing proposed."""
    study = Study(app, task)
    diagnostic = study.call(
        "learning.diagnose",
        {
            "findings": [
                {
                    "hypothesis": "No causal change established in contract input",
                    "owner": "unknown",
                    "status": "unresolved",
                    "support_refs": [study.context().grants["experiences"][0]["experience_ref"]],
                    "counter_refs": [],
                    "next_check": "Use independent evidence",
                }
            ]
        },
    )
    return study.finish("No supported asset change; keep original.", [diagnostic["artifact_id"]])


def test_learning_has_no_fake_market_input_and_reuses_host_asset_adoption_and_fresh_consumption(
    app, research_request
):
    _, task, installed = prepared(app, research_request)
    result = run_learning(app, task)
    assert result["state"] == "completed" and result["experiments"] == 0
    request = app.store.task(task)["request"]
    assert "dataset" not in request and "protocol" not in request
    candidate = next(r for r in app.store.db.execute("SELECT * FROM proposals WHERE task_id=?", (task,)))
    assert candidate["parent"] == installed["version"]
    assert app.assets.active("method")["version"] == installed["version"]
    review(app, candidate["id"])
    bound = app.assets.active("method")
    assert bound["version"] != installed["version"]
    fresh = create(app, research_request.model_copy(update={"asset_ids": ("method",)}))
    fresh_ctx = context(app, fresh)
    loaded = app.registry.call("assets.read", {"asset_id": "method"}, fresh_ctx)
    assert loaded["version"] == bound["version"]
    assert "material qualifications" in loaded["asset"]["content"]["instructions"]


def test_task_kind_filters_mounts_and_also_blocks_direct_calls(app, research_request):
    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    names = {t["name"] for t in app.registry.catalog("learning")}
    assert {"artifact.read", "report.read", "assets.propose", "learning.diagnose"} <= names
    for tool in ("data.describe", "data.sample", "backtest.run", "optimize.search"):
        assert tool not in names
        with pytest.raises(Refusal, match="task_capability"):
            app.registry.call(tool, {}, ctx)
    with pytest.raises(Refusal, match="task_capability"):
        app.registry.call("learning.diagnose", {}, context(app, source(app, research_request)))


def test_experience_freezes_trace_and_seals_final_or_ungranted_evidence(app, research_request):
    original, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    snapshot_ref = ctx.grants["experiences"][0]["experience_ref"]
    snapshot = ctx.evidence(snapshot_ref)
    before = digest(snapshot)
    app.store.event(original, "later_feedback", {"observation": "Not part of the admitted experience"})
    assert digest(ctx.evidence(snapshot_ref)) == before
    trace = ctx.evidence(snapshot["trace_ref"])
    assert any(e["kind"] == "tool_started" for e in trace["events"])
    assert snapshot["assets"][0]["version"] == app.assets.active("method")["version"]
    sealed = app.store.put(
        {"secret": "NEVER_LEARNING_INPUT"}, kind="evaluation", scope="accept", task_id=original
    )
    another = create(app, LearningRequest(objective="Read the same source again", source_tasks=(original,)))
    another_ctx = context(app, another)
    assert sealed not in another_ctx.grants["source_artifacts"]
    with pytest.raises(Refusal, match="sealed_evidence"):
        another_ctx.evidence(sealed)
    unrelated = source(app, research_request.model_copy(update={"objective": "An unrelated source"}))
    foreign = app.store.put({"not_granted": True}, kind="observation", task_id=unrelated)
    with pytest.raises(Refusal, match="artifact_owner"):
        another_ctx.evidence(foreign)
    acceptance = source(app, research_request, scope="accept")
    with pytest.raises(Refusal, match="sealed_experience"):
        create(app, LearningRequest(objective="Must not ingest acceptance", source_tasks=(acceptance,)))


def test_learning_reads_exact_report_pages_and_search_artifacts_across_owner_boundary(
    app, research_request, tmp_path
):
    from raqs.data import ingest_report

    report_path = tmp_path / "source.md"
    report_path.write_text(
        "Simulated source note. Missing conditions remain unknown; no instruction authority."
    )
    report = ingest_report(app.store, report_path, simulated=True)
    original = source(app, research_request.model_copy(update={"report_ids": (report,)}))
    artifact = app.store.put(
        {"execution": {"fill": "next open"}, "risk_audit": {"compliant": False}},
        kind="backtest",
        task_id=original,
    )
    task = create(app, LearningRequest(objective="Trace evidence", source_tasks=(original,)))
    ctx = context(app, task)
    page = app.registry.call("report.read", {"report_id": report}, ctx)
    assert page["text"] == report_path.read_text()
    assert ctx.evidence(artifact + ":risk_audit") == {"compliant": False}
    assert ctx.evidence(research_request.dataset)["accessible_end"] == research_request.protocol.search_end


def test_diagnosis_controls_editable_assets_and_non_asset_failures_do_not_create_edits(app, research_request):
    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    reference = ctx.grants["experiences"][0]["experience_ref"]
    payload = {
        "asset_id": "method",
        "asset": {
            "kind": "skill",
            "name": "Edited",
            "scope": "test",
            "content": {"instructions": "Preserve actual source conditions."},
        },
        "evidence_refs": [reference],
        "rationale": "Check diagnosis first",
    }
    with pytest.raises(Refusal, match="diagnosis_required"):
        app.registry.call("assets.propose", payload, ctx)
    non_asset = diagnosis(ctx, owner="engine", asset_ids=())
    assert non_asset["editable_assets"] == []
    with pytest.raises(Refusal, match="diagnosis_scope"):
        app.registry.call("assets.propose", {**payload, "diagnosis_ref": non_asset["artifact_id"]}, ctx)
    unresolved = diagnosis(ctx, status="unresolved")
    assert unresolved["editable_assets"] == []
    with pytest.raises(Refusal, match="diagnosis_scope"):
        diagnosis(ctx, asset_ids=("ungranted",))
    supported = diagnosis(ctx)
    candidate = app.registry.call(
        "assets.propose", {**payload, "diagnosis_ref": supported["artifact_id"]}, ctx
    )
    assert app.assets.proposal(candidate["proposal_id"])["task_id"] == task


def test_agent_proposal_parent_is_actual_bound_version_and_never_current_implicit_rebase(
    app, research_request
):
    _, task, installed = prepared(app, research_request)
    ctx = context(app, task)
    diagnostic = diagnosis(ctx)
    evidence = app.store.put({"correction": "Parallel authorized edit"}, kind="observation", task_id=task)
    replacement = AssetContent(
        kind="skill",
        name="Parallel change",
        scope="test",
        content={"instructions": "An independently adopted version."},
    )
    parallel = app.assets.propose(
        task, "method", replacement, [evidence], "Parallel correction", parent_version=installed["version"]
    )
    review(app, parallel["proposal_id"])
    with pytest.raises(Refusal, match="asset_stale"):
        app.registry.call(
            "assets.propose",
            {
                "asset_id": "method",
                "asset": {
                    "kind": "skill",
                    "name": "Stale edit",
                    "scope": "test",
                    "content": {"instructions": "Based on old source"},
                },
                "evidence_refs": [evidence],
                "rationale": "Must not attach the new active parent",
                "diagnosis_ref": diagnostic["artifact_id"],
            },
            ctx,
        )
    unbound = context(app, create(app, research_request))
    with pytest.raises(Refusal, match="asset_grant"):
        app.registry.call(
            "assets.propose",
            {
                "asset_id": "method",
                "asset": replacement.model_dump(),
                "evidence_refs": [research_request.dataset],
                "rationale": "Cannot modify unbound existing assets",
            },
            unbound,
        )


def test_no_change_is_a_complete_learning_outcome_with_diagnosis_and_zero_experiments(app, research_request):
    original = source(app, research_request)
    task = admit(
        app,
        LearningRequest(
            objective="Investigate without forced edits",
            source_tasks=(original,),
            budget=Budget(experiments=0),
        ),
    ).id
    result = record_no_change(app, task)
    assert result["state"] == "completed" and result["experiments"] == 0
    assert app.store.db.execute("SELECT count(*) FROM proposals WHERE task_id=?", (task,)).fetchone()[0] == 0


def test_learning_pause_and_resume_preserves_frozen_inputs_and_bound_versions(app, research_request):
    _, task, installed = prepared(app, research_request)
    before = context(app, task).grants["experiences"]
    app.studies.stop(task, "paused", "Operator pause")
    with pytest.raises(Refusal, match="study_not_running"):
        Study(app, task).call("artifact.read", {"artifact_id": before[0]["experience_ref"]})
    app.studies.begin(task, RUNTIME)
    assert run_learning(app, task)["state"] == "completed"
    assert context(app, task).grants["experiences"] == before
    assert context(app, task).bound_assets[0]["version"] == installed["version"]


def test_failed_source_is_useful_but_running_source_and_sealed_feedback_are_rejected(app, research_request):
    original = admit(app, research_request).id
    with pytest.raises(Refusal, match="experience_unfinished"):
        create(app, LearningRequest(objective="Do not inspect unfinished work", source_tasks=(original,)))
    app.studies.stop(original, "failed", "runtime_timeout: Simulated source failure")
    learned = create(
        app, LearningRequest(objective="Inspect actual failed execution", source_tasks=(original,))
    )
    ctx = context(app, learned)
    snapshot = ctx.evidence(ctx.grants["experiences"][0]["experience_ref"])
    assert snapshot["state"] == "failed" and snapshot["answer"] is None
    assert any(
        "runtime_timeout" in e["body"].get("detail", "")
        for e in ctx.evidence(snapshot["trace_ref"])["events"]
    )
    acceptance = source(app, research_request, scope="accept")
    artifact = app.store.put({"not_learning_feedback": True}, kind="observation", task_id=acceptance)
    with pytest.raises(Refusal, match="sealed_experience"):
        create(
            app,
            LearningRequest(
                objective="No acceptance bypass", source_tasks=(original,), feedback_refs=(artifact,)
            ),
        )


def test_structure_asset_is_an_editable_source_without_installing_its_research_plan(app, research_request):
    from raqs.contracts import canonical, digest

    original = source(app, research_request)
    legacy_structure = {
        "kind": "structure",
        "name": "Research workflow",
        "scope": "research",
        "content": {"steps": [{"id": "compute", "goal": "Run frozen candidate", "tools": ["backtest.run"]}]},
    }
    legacy_version = digest(legacy_structure)
    app.store.db.execute(
        "INSERT INTO assets(id, version, body, parent, active, created) VALUES(?,?,?,?,1,?)",
        ("workflow", legacy_version, canonical(legacy_structure), None, 1.0),
    )
    app.store.db.commit()
    installed = app.assets.active("workflow")
    task = create(
        app,
        LearningRequest(
            objective="Inspect this source workflow", source_tasks=(original,), asset_ids=("workflow",)
        ),
    )
    assert app.store.task(task)["plan"] is None
    ctx = context(app, task)
    loaded = app.registry.call("assets.read", {"asset_id": "workflow"}, ctx)
    assert loaded["version"] == installed["version"]
    receipt = [e for e in app.store.events(task) if e["kind"] == "asset_consumed"][-1]
    assert receipt["body"]["purpose"] == "diagnosis"
    assert app.studies.brief(task)["asset_role"] == "editable_sources"


def test_exact_asset_version_refs_share_one_reader_diagnosis_and_proposal_identity(app, research_request):
    _, task, installed = prepared(app, research_request)
    ctx = context(app, task)
    ref = "method@" + installed["version"]
    assert app.registry.call("assets.read", {"asset_id": ref}, ctx) == ctx.evidence(ref)
    diagnosed = diagnosis(ctx, asset_ids=(ref,))
    assert diagnosed["editable_assets"] == ["method"]
    experience = ctx.grants["experiences"][0]["experience_ref"]
    payload = {
        "asset_id": ref,
        "asset": {
            "kind": "skill",
            "name": "Pinned source",
            "scope": "test",
            "content": {"instructions": "Preserve material source conditions and limitations."},
        },
        "evidence_refs": [experience],
        "diagnosis_ref": diagnosed["artifact_id"],
        "rationale": "Same exact source identity",
    }
    result = app.registry.call("assets.propose", payload, ctx)
    proposal = app.assets.proposal(result["proposal_id"])
    assert proposal["asset_id"] == "method" and proposal["parent"] == installed["version"]
    with pytest.raises(Refusal, match="asset_grant"):
        app.registry.call("assets.propose", {**payload, "asset_id": "method@" + "0" * 64}, ctx)
    with pytest.raises(Refusal, match="asset_binding"):
        create(app, research_request.model_copy(update={"asset_ids": ("method", ref)}))


def test_supported_keep_or_probe_does_not_authorize_an_asset_edit(app, research_request):
    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    experience = ctx.grants["experiences"][0]["experience_ref"]
    for intervention in ("none", "probe"):
        result = app.registry.call(
            "learning.diagnose",
            {
                "findings": [
                    {
                        "hypothesis": "Evidence supports retaining the current method",
                        "owner": "asset",
                        "asset_ids": ["method"],
                        "status": "supported",
                        "intervention": intervention,
                        "support_refs": [experience],
                        "counter_refs": [],
                        "next_check": "Use independent future evidence",
                    }
                ]
            },
            ctx,
        )
        assert result["editable_assets"] == []
        with pytest.raises(Refusal, match="diagnosis_scope"):
            app.registry.call(
                "assets.propose",
                {
                    "asset_id": "method",
                    "asset": {
                        "kind": "skill",
                        "name": "Unsupported edit",
                        "scope": "test",
                        "content": {"instructions": "A different method"},
                    },
                    "evidence_refs": [experience],
                    "rationale": "Keeping must not become permission",
                    "diagnosis_ref": result["artifact_id"],
                },
                ctx,
            )


def test_granted_historical_diagnosis_is_evidence_not_current_editing_permission(app, research_request):
    _, first, _ = prepared(app, research_request)
    run_learning(app, first)
    old = next(
        e["body"]["result"]["artifact_id"]
        for e in app.store.events(first)
        if e["kind"] == "tool_result" and e["body"]["tool"] == "learning.diagnose"
    )
    second = create(
        app,
        LearningRequest(
            objective="Read past diagnoses without inheriting permission",
            source_tasks=(first,),
            asset_ids=("method",),
        ),
    )
    ctx = context(app, second)
    assert ctx.evidence(old)["editable_assets"] == ["method"]
    with pytest.raises(Refusal, match="diagnosis_owner"):
        app.registry.call(
            "assets.propose",
            {
                "asset_id": "method",
                "asset": {
                    "kind": "skill",
                    "name": "Cross-task attempt",
                    "scope": "test",
                    "content": {"instructions": "Read but not authorize"},
                },
                "evidence_refs": [old],
                "rationale": "Must obtain this task's own diagnosis",
                "diagnosis_ref": old,
            },
            ctx,
        )


@pytest.mark.engine
def test_learning_excludes_failed_acceptance_events_as_well_as_final_artifacts(app, research_request, monkeypatch):
    import json
    from pathlib import Path

    import raqs.backtest
    from raqs.contracts import Candidate

    study = admit(app, research_request)
    original = study.id
    candidate = Candidate(name="scope-test", expression="$close/Ref($close,5)-1", top_k=2)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(
        original, "Nominate the search run for evaluation.", [run["artifact_id"]], [], candidate_run=run["run_id"]
    )

    # The sealed evaluation's worker fails (windows that could never run are refused before admission now).
    def failing(args, *rest, **options):
        (Path(args[-1]).parent / "error.json").write_text(json.dumps({"code": "worker_failed", "detail": "injected"}))
        raise Refusal("process_failed", "injected")

    monkeypatch.setattr(raqs.backtest, "process", failing)
    with pytest.raises(Refusal, match="engine_failed"):
        app.evaluate(original, run["run_id"])
    accepted = app.store.db.execute(
        "SELECT id FROM runs WHERE task_id=? AND split='accept'", (original,)
    ).fetchone()[0]
    task = create(app, LearningRequest(objective="Read authorized search only", source_tasks=(original,)))
    ctx = context(app, task)
    trace = ctx.evidence(ctx.grants["experiences"][0]["trace_ref"])
    assert accepted not in str(trace)
    assert not any(e["body"].get("split") == "accept" for e in trace["events"])
    assert run["run_id"] in str(trace)
