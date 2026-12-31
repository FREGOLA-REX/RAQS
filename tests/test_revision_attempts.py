"""Revision readiness is derived from real Study admission even when no replacement candidate was produced."""
from conftest import admit
from test_learning_loop import experience, lesson
from test_workspace import call

from raqs.contracts import LearningRequest


def test_completed_empty_revision_remains_attempted_without_counting_as_a_replacement(app):
    ref = experience(app)
    _, propose = lesson(app, ref)
    proposal = propose()["proposal_id"]
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": False, "attempted": False}
    draft = call(app, "learning.draft", {"objective": "Recheck this candidate without assuming a new edit is warranted.", "feedback_refs": [ref], "revises": [proposal]})
    study = admit(app, LearningRequest.model_validate(draft["request"]))
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": True, "attempted": True}
    diagnosis = study.call("learning.diagnose", {"findings": [{"hypothesis": "This controlled input establishes no further authorized edit.", "owner": "unknown", "status": "unresolved", "asset_ids": [], "intervention": "none", "support_refs": [ref], "next_check": "Retain the candidate and collect additional evidence."}]})
    study.finish("No additional change established in controlled input.", [ref, diagnosis["artifact_id"]])
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": False, "attempted": True}
    assert app.assets.proposal(proposal)["state"] == "draft"


def test_failed_revision_is_an_attempt_while_mentions_in_other_requests_are_not(app):
    ref = experience(app)
    _, propose = lesson(app, ref)
    proposal = propose()["proposal_id"]
    mention = admit(app, LearningRequest(objective=f"Read historical evidence mentioning {proposal}; no revision is requested.", feedback_refs=(ref,)))
    assert app.assets.proposals("draft")[0]["revision"]["attempted"] is False
    app.studies.stop(mention.id, "cancelled", "Controlled non-revising study is not needed.")
    draft = call(app, "learning.draft", {"objective": "Revise the retained candidate.", "feedback_refs": [ref], "revises": [proposal]})
    revision = admit(app, LearningRequest.model_validate(draft["request"]))
    app.studies.stop(revision.id, "failed", "Controlled unavailable model; no replacement candidate was submitted.")
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": False, "attempted": True}
