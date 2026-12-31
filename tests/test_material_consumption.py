from conftest import admit

from raqs.contracts import AssetContent, TaskRequest


def test_large_method_selection_and_metadata_reads_are_not_substantive_material_consumption(app, research_request):
    instructions = "Inspect source timing and separate each stage's actual metrics and missing evidence. " * 300
    asset = app.assets.seed("long-method", AssetContent(kind="skill", name="Detailed research method", scope="Contract integration", content={"instructions": instructions}))
    request = TaskRequest.model_validate(research_request.model_dump() | {"asset_ids": ["long-method"]})
    study = admit(app, request)
    task, ctx = study.id, study.context()
    projected = app.studies.brief(task)["bound_assets"][0]
    assert projected["representation"] == "selection_summary_only"
    assert len(projected["content"].get("instructions", "")) == 0
    ref = projected["content_ref"]

    def consumed():
        return [e for e in app.store.events(task) if e["kind"] == "asset_consumed"]

    for arguments in [{"section": "overview"}, {"section": "/_asset_origin/version"},
                      {"section": "/instruction_parts/0/character_start"}, {"section": "instruction_parts", "offset": 999, "limit": 1}]:
        app.registry.call("artifact.read", {"artifact_id": ref, **arguments}, ctx)
    assert not consumed()
    result = app.registry.call("artifact.read", {"artifact_id": ref, "section": "instruction_parts", "offset": 1, "limit": 1}, ctx)
    assert result["content"][0]["text"] == instructions[4000:8000]
    assert consumed()[-1]["body"]["version"] == asset["version"]
    assert ctx.evidence(result["evidence_ref"]) == result["content"]


def test_json_discovery_does_not_consume_material_and_text_pages_record_the_content_selector(app, research_request):
    # Visible escaping makes the serialized material large; the selector still identifies one exact text part.
    instructions = "Inspect timing and report evidence limits. " + "\\" * 6500
    asset = app.assets.seed("reader-method", AssetContent(kind="skill", name="Reader contract", scope="Contract integration", content={"instructions": instructions}))
    study = admit(app, TaskRequest.model_validate(research_request.model_dump() | {"asset_ids": [asset["id"]]}))
    ctx = study.context()
    ref = app.studies.brief(study.id)["bound_assets"][0]["content_ref"]
    for section in ["all", "/_asset_origin", "/instruction_parts/0/text"]:
        page = app.registry.call("artifact.read", {"artifact_id": ref, "section": section, "representation": "json_text", "max_chars": 300}, ctx)
        assert page["material_read"] is False
    assert not [event for event in app.store.events(study.id) if event["kind"] == "asset_consumed"]
    page = app.registry.call("artifact.read", {"artifact_id": ref, "section": "/instruction_parts/0/text", "max_chars": 300}, ctx)
    assert page["content"] == instructions[:300] and page["next_offset"] == 300
    event = [event for event in app.store.events(study.id) if event["kind"] == "asset_consumed"][-1]["body"]
    assert event["version"] == asset["version"] and event["section"] == "/instruction_parts/0/text"
    assert (event["offset"], event["offset_unit"], event["returned_chars"], event["next_offset"]) == (0, "characters", 300, 300)
    next_page = app.registry.call("artifact.read", {"artifact_id": ref, "section": page["section"], "offset": page["next_offset"], "max_chars": 300}, ctx)
    event = [event for event in app.store.events(study.id) if event["kind"] == "asset_consumed"][-1]["body"]
    assert next_page["content"] == instructions[300:600] and event["offset"] == 300
    assert app.store.task(study.id)["experiments"] == 0
