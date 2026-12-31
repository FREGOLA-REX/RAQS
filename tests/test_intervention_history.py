"""Prior diagnosis annotations are explicit frozen evidence grants, never implicit task/data access."""
import pytest
from conftest import admit

from raqs.contracts import LearningRequest, Refusal


def test_prior_diagnosis_requires_an_explicit_history_grant_and_stays_read_only(app):
    capture = app.store.put({"source": {"conversation": "controlled-source"}, "transcript": {"process": "Read the controlled source.", "answer": "Scope remains unknown."}}, kind="experience_transcript", scope="shared")
    previous = admit(app, LearningRequest(objective="Examine the controlled source without a preferred change.", feedback_refs=(capture,)))
    diagnosis = previous.call("learning.diagnose", {"findings": [{"hypothesis": "The source is insufficient to justify an asset change.", "owner": "execution", "asset_ids": [], "status": "unresolved", "intervention": "none", "support_refs": [capture], "next_check": "Keep uncertainty explicit."}]})
    previous.finish("No change justified.", [diagnosis["artifact_id"]])
    no_history = admit(app, LearningRequest(objective="Examine another occurrence from its source.", feedback_refs=(capture,)))
    with pytest.raises(Refusal, match="artifact_owner"):
        no_history.call("artifact.read", {"artifact_id": diagnosis["artifact_id"], "section": "findings"})
    with_history = admit(app, LearningRequest(objective="Examine this source with explicitly provided prior diagnostic history, not another independent task.", feedback_refs=(capture, diagnosis["artifact_id"])))
    seen = with_history.call("artifact.read", {"artifact_id": diagnosis["artifact_id"], "section": "findings"})
    assert seen["content"][0]["intervention"] == "none"
    assert seen["content"][0]["status"] == "unresolved"
    assert app.store.artifact_meta(diagnosis["artifact_id"])["task_id"] == previous.id
    assert app.store.task(previous.id)["state"] == "completed", "a grant does not reopen or mutate prior work"
