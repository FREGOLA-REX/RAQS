"""Exact learning originals share the immutable capture identity, grant checks and paged reader."""
import pytest

from raqs.capabilities.evidence import present_artifact
from raqs.capture_views import capture_view, validate_capture
from raqs.contracts import Refusal
from raqs.evidence import overview
from raqs.store import Store


def test_original_is_stored_once_and_recovered_by_exact_pointer_across_restart(tmp_path):
    text = 'Source 📘 "quoted"\n' * 25000 + "EXACT_FINAL_PASSAGE"
    original = {"process": text, "answer": "Qualified answer.", "boundaries": [{"entry": 3, "kind": "pi.tool-result"}]}
    transcript = {"node": "research-assistant", "process": "…[earlier part omitted from this capture]…", "answer": "Qualified answer.", "_original": original}
    validate_capture(transcript)
    store = Store(tmp_path)
    ref = store.put({"transcript": transcript}, kind="experience_transcript", scope="shared")
    sha = store.artifact_meta(ref)["sha256"]
    store.close()
    store = Store(tmp_path)
    try:
        body = store.artifact(ref)
        assert store.artifact_meta(ref)["sha256"] == sha
        offset, recovered = 0, ""
        while True:
            page = present_artifact(ref, body, "/transcript/_original/process", offset=offset, max_chars=12000)
            assert page["evidence_ref"] == ref + ":/transcript/_original/process"
            recovered += page["content"]
            if page["next_offset"] is None:
                break
            offset = page["next_offset"]
        assert recovered == text
        view = capture_view(body)
        assert view["transcript"]["_original"]["original_section"] == "/transcript/_original"
        assert text not in str(view)
        assert "EXACT_FINAL_PASSAGE" not in str(overview(body))
        assert store.artifact(ref) == body, "a view never rewrites the original"
        artifact = store.root / "artifacts" / f"{ref}.json"
        artifact.write_text("{}")
        with pytest.raises(Refusal, match="artifact_changed"):
            store.artifact(ref)
    finally:
        store.close()


def test_size_limits_keep_view_and_storage_distinct_and_never_silently_drop_source():
    validate_capture({"process": "Bounded view.", "_original": {"process": "x" * 700000}})
    with pytest.raises(Refusal, match="experience_size"):
        validate_capture({"process": "x" * 600001})
    with pytest.raises(Refusal, match="experience_original_size"):
        validate_capture({"process": "Bounded view.", "_original": {"process": "x" * (32 * 1024 * 1024)}})


def test_keeping_an_original_does_not_make_a_private_artifact_readable_to_another_task(tmp_path):
    store = Store(tmp_path)
    try:
        ref = store.put({"transcript": {"_original": {"process": "Private original."}}}, kind="experience_transcript", task_id="source-study")
        with pytest.raises(Refusal, match="artifact_owner"):
            store.artifact(ref, task_id="other-study")
        assert store.artifact(ref, task_id="source-study")["transcript"]["_original"]["process"] == "Private original."
    finally:
        store.close()


def test_exact_original_selector_keeps_the_study_readers_sealed_evidence_boundary(app, research_request):
    from conftest import admit
    study = admit(app, research_request)
    sealed = app.store.put({"transcript": {"_original": {"process": "UNSEEN_CAPTURE_SOURCE"}}}, kind="experience_transcript", scope="accept")
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.call("artifact.read", {"artifact_id": sealed, "section": "/transcript/_original/process"})
    assert "UNSEEN_CAPTURE_SOURCE" not in str(app.store.events(study.id))
