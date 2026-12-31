import json

import pytest
from conftest import admit, inspected

from raqs.contracts import LearningRequest, Refusal, digest
from raqs.provenance import preserve_source


def test_source_code_is_preserved_locally_but_never_exposed_as_learning_evidence(app, research_request):
    source = inspected(app, research_request).id
    admission = next(e["body"] for e in app.store.events(source) if e["kind"] == "admitted")
    key = admission["source_bundle_sha256"]
    path = app.store.root / "code" / f"{key}.json"
    body = json.loads(path.read_text())
    assert digest(body) == key
    assert digest(body["files"]) == admission["source_version"]
    assert "studies.py" in body["files"] and "uv.lock" in body["project"]
    ctx = admit(app, LearningRequest(objective="Read task interfaces, never source code", source_tasks=(source,))).context()
    snapshot = ctx.evidence(ctx.grants["experiences"][0]["experience_ref"])
    assert snapshot["available_capabilities"]
    assert "files" not in snapshot
    assert key not in ctx.grants["source_artifacts"]
    with pytest.raises(Refusal, match="unknown_artifact"):
        ctx.evidence(key)
    with pytest.raises(Refusal, match="unknown_artifact"):
        ctx.evidence(str(path))


def test_tampered_source_bundle_is_not_silently_overwritten(app):
    snapshot = preserve_source(app.store.root)
    path = app.store.root / "code" / f"{snapshot['source_bundle_sha256']}.json"
    body = json.loads(path.read_text())
    body["files"]["studies.py"] += "\n# Changed after preservation\n"
    path.write_text(json.dumps(body))
    with pytest.raises(Refusal, match="code_snapshot_changed"):
        preserve_source(app.store.root)


def test_current_learning_epoch_is_not_overwritten_by_historical_source_metadata(app, research_request):
    from raqs.contracts import canonical
    from raqs.provenance import source_version

    source = inspected(app, research_request).id
    admitted = next(e for e in app.store.events(source) if e["kind"] == "admitted")
    legacy = {
        **admitted["body"],
        "source_version": "historical-unreconstructed",
        "source_bundle_sha256": None,
        "tool_catalog": None,
    }
    app.store.db.execute("UPDATE events SET body=? WHERE seq=?", (canonical(legacy), admitted["seq"]))
    app.store.db.commit()
    ctx = admit(app, LearningRequest(objective="Preserve the distinction between then and now", source_tasks=(source,))).context()
    assert ctx.grants["source_version"] == source_version()
    experience = ctx.evidence(ctx.grants["experiences"][0]["experience_ref"])
    assert experience["source_version"] == "historical-unreconstructed"
    assert experience["available_capabilities"] is None
