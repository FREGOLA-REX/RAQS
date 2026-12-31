import pytest
from conftest import admit, create

from raqs.contracts import Refusal
from raqs.expressions import compile_expression, validate


def test_paper_fields_bind_to_qlib_without_changing_the_formula():
    original = "(close-open)/((high-low)+.001)"
    validate(original)
    assert compile_expression(original) == "($close-$open)/(($high-$low)+.001)"
    assert compile_expression("$close / Ref(close, 5)") == "$close / Ref($close, 5)"
    with pytest.raises(Refusal):
        validate("Ref(close,-1)")


def test_stop_and_terminal_commit_are_atomic(app, research_request):
    task = admit(app, research_request).id
    app.store.update_task(task, stop=1)
    with pytest.raises(Refusal, match="cancelled"):
        app.store.finish_task(task, {"summary": "too late"}, [])
    app.store.update_task(task, stop=0)
    app.store.finish_task(task, {"summary": "finished before stop"}, [])
    assert app.studies.stop(task, "cancelled", "Too late")["state"] == "completed"


def test_evidence_reader_resolves_granted_dataset_assets_and_sealed_refusal(app, research_request):
    from raqs.contracts import AssetContent

    asset = app.assets.seed(
        "m", AssetContent(kind="skill", name="m", scope="daily", content={"instructions": "Check source"})
    )
    ctx = admit(app, research_request.model_copy(update={"asset_ids": ("m",)})).context()
    assert ctx.evidence(research_request.dataset)["accessible_end"] == research_request.protocol.search_end
    assert ctx.evidence("m")["version"] == asset["version"]
    sealed = app.store.put({"final": 77}, kind="evaluation", scope="accept")
    with pytest.raises(Refusal, match="sealed_evidence"):
        ctx.evidence(sealed)


def test_canonical_artifact_sections_and_report_pages_share_grant_checks(app, research_request, tmp_path):
    from raqs.data import ingest_report

    path = tmp_path / "source.md"
    path.write_text("Original hypothesis and explicitly unknown conditions")
    report = ingest_report(app.store, path, simulated=True)
    request = research_request.model_copy(update={"report_ids": (report,)})
    study = admit(app, request)
    task, ctx = study.id, study.context()
    artifact = app.store.put(
        {"metrics": {"net": 0.01}, "daily": [{"account": 101}]}, kind="backtest", task_id=task
    )
    result = app.registry.call("artifact.read", {"artifact_id": artifact, "section": "daily"}, ctx)
    assert result["evidence_ref"] == artifact + ":daily"
    assert ctx.evidence(result["evidence_ref"]) == [{"account": 101}]
    page = app.registry.call("report.read", {"report_id": report}, ctx)
    assert ctx.evidence(page["evidence_ref"])["text"] == path.read_text()
    foreign = tmp_path / "foreign.md"
    foreign.write_text("Not granted")
    foreign_ref = ingest_report(app.store, foreign)
    with pytest.raises(Refusal, match="report_grant"):
        app.registry.call("artifact.read", {"artifact_id": foreign_ref, "section": "all"}, ctx)


def test_default_artifact_reader_discovers_actual_fields_without_loading_large_tables(app, research_request):
    task = create(app, research_request)
    artifact = app.store.put(
        {
            "candidate": {"expression": "$close/Ref($close,5)-1"},
            "execution": {"signal": "prior close", "fill": "next open"},
            "benchmark": {"effective": "SIM0000", "basis": "first_dataset_symbol_fallback"},
            "orders": [{"quantity": 100, "price": 10}] * 5000,
        },
        kind="backtest",
        task_id=task,
    )
    ctx = app.studies.context(task)
    overview = app.registry.call("artifact.read", {"artifact_id": artifact}, ctx)
    assert set(overview["available_sections"]) == {"candidate", "execution", "benchmark", "orders"}
    assert overview["content"]["candidate"]["expression"] == "$close/Ref($close,5)-1"
    assert "orders" not in overview["content"]
    page = app.registry.call("artifact.read", {"artifact_id": artifact, "section": "orders", "limit": 3}, ctx)
    assert len(page["content"]) == 3 and page["total"] == 5000


def test_nested_candidate_and_strategy_schemas_keep_local_reference_scope(app):
    import jsonschema

    from raqs.assets import check_content
    from raqs.contracts import AssetContent, Candidate
    from raqs.tools import object_schema

    candidate = {
        "name": "typed study",
        "expression": "$close",
        "processing": [{"kind": "neutralize", "fields": ["industry"]}, {"kind": "zscore"}],
    }
    schemas = {t["name"]: t["parameters"] for t in app.registry.catalog()}
    for name in ("factor.analyze", "backtest.run"):
        jsonschema.validate({"candidate": candidate}, schemas[name])
        with pytest.raises(jsonschema.ValidationError):
            jsonschema.validate({"candidate": {**candidate, "processing": [{}]}}, schemas[name])
    asset = AssetContent(kind="strategy", name="typed", scope="contract only", content=candidate)
    check_content(asset)
    jsonschema.validate(
        {
            "asset_id": "typed",
            "asset": asset.model_dump(),
            "evidence_refs": ["art-source"],
            "rationale": "contract",
        },
        schemas["assets.propose"],
    )
    schema = object_schema({"candidate/one~field": Candidate.model_json_schema()}, ("candidate/one~field",))
    jsonschema.validate({"candidate/one~field": candidate}, schema)
