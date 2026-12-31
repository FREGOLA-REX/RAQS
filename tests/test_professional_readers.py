import pytest
from conftest import admit

from raqs.candidates import active_definition
from raqs.contracts import Candidate, Refusal, RegressionSpec
from raqs.strategies import configuration


def test_report_keeps_explicit_universe_inclusions_and_exclusions(app, research_request):
    from raqs.contracts import UniverseSpec

    protocol = research_request.protocol.model_copy(update={"universe": UniverseSpec(symbols=("SIM0001", "SIM0002"), exclude_symbols=("SIM0002",))})
    study = admit(app, research_request.model_copy(update={"protocol": protocol}))
    shown = app.studies.report(study.id)["setup"]["universe"]
    assert shown == ["Selected instruments (2): SIM0001, SIM0002", "Excluded instruments (1): SIM0002"]
    assert app.store.task(study.id)["experiments"] == 0


def test_active_method_view_replays_the_exact_definition_without_inactive_optimizer_defaults(app, research_request):
    candidates = [Candidate(name="factor", expression="$close"),
                  Candidate(name="legacy ridge", expression="$close", model="ridge", ridge_alpha=0.1),
                  Candidate(name="quantile", expression="$close", model="regression", regression=RegressionSpec(algorithm="lightgbm", loss="quantile", quantile=0.6, target_horizons=(1, 5))),
                  Candidate(name="optimized", expression="$close", portfolio={"kind": "min_variance", "industry_max": {"A": 0.3}})]
    for original in candidates:
        shown = active_definition(original)
        assert configuration(shown) == configuration(original.model_dump())
        if original.portfolio.kind == "top_k":
            assert shown["portfolio"] == {"kind": "top_k"}
    study = admit(app, research_request.model_copy(update={"initial_candidate": candidates[2], "candidate_policy": "fixed"}))
    ctx = study.context()
    delivered = app.studies.brief(study.id)
    assert delivered["request"]["initial_candidate"]["portfolio"] == {"kind": "top_k"}
    from raqs.candidates import resolve

    assert resolve(ctx, candidate_ref=delivered["baseline_candidate_ref"]) == candidates[2]


def test_large_dictionary_has_actionable_nested_paths_and_adaptive_pages_keep_exact_ranges(app, research_request):
    study = admit(app, research_request)
    task, ctx = study.id, study.context()
    rows = [{"date": str(i), "text": "a" * 1500} for i in range(30)]
    ref = app.store.put({"nested": {"summary": {"observations": 30}, "rows": rows}}, kind="reader_contract", task_id=task)
    # Too large to show whole, it comes back as its parts with their sizes (finding 159), not as a refusal.
    outline = app.registry.call("artifact.read", {"artifact_id": ref, "section": "nested", "limit": 2}, ctx)
    parts = {part["section"]: part for part in outline["parts"]}
    assert set(parts) == {"/nested/summary", "/nested/rows"} and parts["/nested/rows"]["items"] == 30
    result = app.registry.call("artifact.read", {"artifact_id": ref, "section": "/nested/rows", "limit": 30}, ctx)
    assert 0 < result["returned_items"] < 30
    assert ctx.evidence(result["evidence_ref"]) == result["content"]
    remainder = app.registry.call("artifact.read", {"artifact_id": ref, "section": "/nested/rows", "offset": result["next_offset"], "limit": 30}, ctx)
    assert remainder["content"][0] == rows[result["returned_items"]]


def test_artifact_text_pages_reconstruct_exact_escaped_unicode_and_keep_the_source_identity(app, research_request):
    from raqs.contracts import canonical

    study = admit(app, research_request)
    ctx = study.context()
    original = ('Quoted "source"\\\n😀\x01' * 6000) + "DECISIVE_LATE_PASSAGE"
    ref = app.store.put({"body": original}, kind="reader_contract", task_id=study.id)
    offset, restored, pages = 0, "", 0
    while True:
        page = app.registry.call("artifact.read", {"artifact_id": ref, "section": "body", "offset": offset}, ctx)
        assert len(canonical(page).encode("utf-16-le")) // 2 <= 14000
        assert ctx.evidence(page["evidence_ref"]) == original
        restored += page["content"]
        pages += 1
        if page["next_offset"] is None:
            break
        assert page["next_offset"] > offset
        offset = page["next_offset"]
    assert pages > 3 and restored == original
    assert app.store.task(study.id)["experiments"] == 0


def test_artifact_json_text_recovers_wide_unknown_parts_without_creating_material_consumption():
    import json

    from raqs.capabilities.evidence import present_artifact
    from raqs.contracts import canonical

    original = {f'field-{index}-"\\': index for index in range(4000)} | {"nested": {"text": "late " * 20000}}
    consumed = []
    offset, restored = 0, ""
    while True:
        page = present_artifact("art-source", original, "all", offset=offset, representation="json_text", record_material=lambda value, selector, page=None: consumed.append((value, selector)))
        assert len(canonical(page).encode("utf-16-le")) // 2 <= 14000
        assert page["representation"] == "json_text" and page["material_read"] is False
        restored += page["content"]
        if page["next_offset"] is None:
            break
        assert page["next_offset"] > offset
        offset = page["next_offset"]
    assert json.loads(restored) == original
    assert consumed == [], "discovery text cannot promote metadata into a substantive asset-read receipt"


def test_long_primitive_artifacts_and_string_rows_have_real_cursors():
    from raqs.capabilities.evidence import present_artifact

    text = "A long original. " * 3000
    primitive = present_artifact("art-text", text, "all", max_chars=1000)
    assert primitive["content"] == text[:primitive["next_offset"]]
    projections = []
    rows = {"rows": ["earlier row", text, "next row"]}
    row = present_artifact("art-row", rows, "rows", offset=1, limit=1, max_chars=1000, record_material=lambda value, selector, page=None: projections.append(page))
    assert row["section"] == "/rows/1" and row["next_row_offset"] == 2
    assert projections[0]["offset"] == 0 and projections[0]["offset_unit"] == "characters"
    rest = present_artifact("art-row", rows, row["section"], offset=row["next_offset"], max_chars=1000)
    assert row["content"] + rest["content"] == text[:rest["next_offset"]]
    consumed = []
    alias = present_artifact("art-material", {"nested": {"text": "Actual instruction text."}}, "text", record_material=lambda value, selector, page=None: consumed.append((value, selector)))
    assert alias["section"] == "/nested/text"
    assert consumed == [("Actual instruction text.", "/nested/text")]


def test_workspace_json_discovery_keeps_trace_and_dataset_boundaries(app, market):
    import json

    from raqs.context import WorkspaceContext
    from raqs.contracts import canonical

    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    original = {f"unlisted-{index}": index for index in range(1800)} | {"body": 'Quoted "\\\n😀' * 5000}
    ref = app.store.put(original, kind="reader_contract", scope="shared")
    offset, restored = 0, ""
    while True:
        page = app.registry.call("artifact.read", {"artifact_id": ref, "section": "all", "representation": "json_text", "offset": offset}, ctx)
        assert len(canonical(page).encode("utf-16-le")) // 2 <= 14000
        restored += page["content"]
        if page["next_offset"] is None:
            break
        offset = page["next_offset"]
    assert json.loads(restored) == original
    trace = app.store.put({"private_trace": original}, kind="experience_trace", scope="shared")
    with pytest.raises(Refusal, match="artifact_scope"):
        app.registry.call("artifact.read", {"artifact_id": trace, "section": "all", "representation": "json_text"}, ctx)
    metadata = app.registry.call("artifact.read", {"artifact_id": market["id"], "section": "all", "representation": "json_text"}, ctx)
    assert metadata["total"] == len(canonical(app.datasets.metadata(market["id"])))
    with pytest.raises(Refusal, match="artifact_section"):
        app.registry.call("artifact.read", {"artifact_id": market["id"], "section": "prices", "representation": "json_text"}, ctx)


def test_nonmean_forecasts_need_an_explicit_proxy_for_mean_variance_utility(research_request):
    from raqs.allocation import validate_allocation

    candidate = Candidate(name="quantile utility", expression="$close", model="regression",
                          regression={"algorithm": "quantile", "quantile": 0.6},
                          portfolio={"kind": "mean_variance"})
    with pytest.raises(Refusal, match="allocation_forecast_kind"):
        validate_allocation(candidate, research_request.protocol)
    proxy = Candidate.model_validate(candidate.model_dump() | {"portfolio": {"kind": "mean_variance", "expected_return_scale": 0.01}})
    validate_allocation(proxy, research_request.protocol)
