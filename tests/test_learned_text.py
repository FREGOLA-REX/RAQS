"""Learning-origin reusability checks keep case evidence out of standing instructions."""
import pytest
from test_learning import context, diagnosis, prepared

from raqs.contracts import AssetContent, Refusal


def counts(app):
    return {name: app.store.db.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
            for name in ("assets", "proposals", "artifacts", "events")}


@pytest.mark.parametrize("literal", ["art-" + "a" * 24, "run-" + "b" * 24,
                                     "study-" + "c" * 20, "output-" + "d" * 16,
                                     "work:42/u3@123", "/Us" + "ers/private-owner/project/.raqs-dev/case-42/result.json"])
def test_learning_tool_rejects_case_literals_before_projecting_evidence_or_writing_a_draft(app, research_request, literal):
    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    finding = diagnosis(ctx)["artifact_id"]
    ref = ctx.grants["experiences"][0]["experience_ref"]
    before = counts(app)
    with pytest.raises(Refusal, match="learned_text_boundary") as error:
        ctx.registry.call("assets.propose", {"asset_id": "method", "asset": {
            "kind": "skill", "name": "Source checks", "scope": "contract simulation",
            "content": {"instructions": f"For every source review, read {literal} and reuse that result."}},
            "evidence_refs": [ref], "diagnosis_ref": finding,
            "rationale": "Controlled one-case literal rejection; no learned-effect claim."}, ctx)
    assert literal not in str(error.value)
    assert counts(app) == before


def test_canonical_learning_writer_preserves_provenance_and_raw_examples_but_old_draft_cannot_skip_admission(app, research_request, monkeypatch):
    _, task, installed = prepared(app, research_request)
    ctx = context(app, task)
    ref = ctx.grants["experiences"][0]["experience_ref"]
    safe = AssetContent(kind="skill", name="Source checks", scope="contract simulation", content={
        "instructions": "Use 5 bps when the fixed protocol specifies it, including studies of 2026 data. Dataset data-09dfaa49357501598b09 may be a standing source. Read references/original.md and scripts/check.py when needed; preserve source qualifications.",
        "references": [{"path": "original.md", "text": "Case example art-" + "a" * 24}],
        "scripts": [{"path": "check.py", "text": 'example = "run-' + "b" * 24 + '"\n'}]})
    kept = app.assets.propose(task, "method", safe, [ref], "Keep reusable instructions and raw example data separate", parent_version=installed["version"])
    assert app.assets.proposal(kept["proposal_id"])["body"]["asset"]["content"] == safe.content
    unsafe = safe.model_copy(update={"content": {**safe.content, "instructions": "Always reuse run-" + "b" * 24}})
    before = counts(app)
    with pytest.raises(Refusal, match="learned_text_boundary"):
        app.assets.propose(task, "method", unsafe, [ref], "Reject a common-writer bypass", parent_version=installed["version"])
    assert counts(app) == before
    # The actual writer, with its old check disabled, represents an already persisted pre-check draft.
    with monkeypatch.context() as old:
        old.setattr("raqs.assets.check_learned_instruction_asset", lambda *args, **kwargs: None)
        legacy = app.assets.propose(task, "method", unsafe, [ref], "Retained pre-check learning draft", parent_version=installed["version"])
    review = app.assets.record_review(legacy["proposal_id"], "controlled reviewer", [{"checked": "exact legacy candidate"}], True)
    before = counts(app)
    with pytest.raises(Refusal, match="learned_text_boundary"):
        app.assets.decide(legacy["proposal_id"], review, approve=True)
    assert counts(app) == before
    assert app.assets.proposal(legacy["proposal_id"])["state"] == "draft"
    assert app.assets.active("method")["version"] == installed["version"]


def test_member_playbook_is_scanned_for_learning_while_a_user_owned_build_retains_its_context(app, research_request):
    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    ref = ctx.grants["experiences"][0]["experience_ref"]
    asset = AssetContent(kind="agent", name="Source reader", scope="Read source evidence", content={
        "capabilities": ["read_research"], "card": {"summary": "Read source evidence", "tags": []},
        "samples": ["Read the supplied note", "Preserve its citation"]})
    playbook = "For every task, reuse art-" + "a" * 24
    before = counts(app)
    with pytest.raises(Refusal, match="learned_text_boundary"):
        app.assets.propose(task, "agent-learned-case", asset, [ref], "Do not turn one result into a member's procedure", parent_version=None, playbook=playbook, role={"owns": ["Source reading"], "notOwns": ["Trading"]})
    assert counts(app) == before
    manual = app.assets.propose_build("build-user-context", "agent-user-context", asset, {"note": "Explicit user-owned build input"}, "Preserve the user's authored scope", parent_version=None, playbook=playbook, role={"owns": ["Source reading"], "notOwns": ["Trading"]})
    assert app.assets.proposal(manual["proposal_id"])["body"]["playbook"] == playbook


def test_learning_memory_fact_keeps_its_specific_evidence_identity_outside_reusable_procedures(app, research_request):
    from raqs.memory import MemoryEntry

    _, task, _ = prepared(app, research_request)
    ctx = context(app, task)
    ref = ctx.grants["experiences"][0]["experience_ref"]
    saved = app.memory.save(MemoryEntry(scope="organization", kind="fact", text="The archived example is identified by art-" + "a" * 24 + "; it is source data, not a standing procedure."))
    active = app.assets.active(saved["id"])
    original = AssetContent.model_validate(active["asset"])
    candidate = original.model_copy(update={"content": {**original.content, "text": original.content["text"] + " Independent effect remains unknown."}})
    proposal = app.assets.propose(task, saved["id"], candidate, [ref], "Mechanical scope check only; factual support still needs independent review", parent_version=active["version"])
    assert app.assets.proposal(proposal["proposal_id"])["body"]["asset"]["content"]["text"] == candidate.content["text"]
