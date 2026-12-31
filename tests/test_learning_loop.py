"""Learning from captured agent work: a transcript is learning input, the learning draft checks what it may change,
a learning study reads the transcript, diagnoses and proposes, and the proposal is listed for review."""

import time

import pytest
from conftest import admit, create
from test_workspace import call

from raqs.contracts import AssetContent, LearningRequest, Refusal, canonical, digest

TRANSCRIPT = {
    "conversation": {"title": "Residual momentum", "process": "USER: build residual momentum\nTOOL CALL factor_custom ...", "answer": "Three configurations lost money after costs."},
    "lesson_material": "The draft defaulted to 12 experiments and default costs; the agent had to correct both before starting.",
}


def experience(app):
    return app.store.put({"source": {"conversation": "1"}, "transcript": TRANSCRIPT}, kind="experience_transcript", scope="shared")


def test_the_learning_draft_checks_sources_targets_and_new_identities(app, research_request):
    ref = experience(app)
    drafted = call(app, "learning.draft", {"objective": "Learn what to check before custom-factor studies.", "feedback_refs": [ref], "new_asset_ids": ["custom-factor-checks"]})
    assert LearningRequest.model_validate(drafted["request"]).feedback_refs == (ref,)
    with pytest.raises(Refusal, match="learning_request"):
        call(app, "learning.draft", {"objective": "Nothing to learn from."})
    running = create(app, research_request)
    with pytest.raises(Refusal, match="experience_unfinished"):
        call(app, "learning.draft", {"objective": "Too early.", "source_tasks": [running]})
    app.assets.seed("custom-factor-checks", AssetContent(kind="skill", name="Checks", scope="custom factors", content={"instructions": "Check budgets."}))
    with pytest.raises(Refusal, match="asset_exists"):
        call(app, "learning.draft", {"objective": "Clash.", "feedback_refs": [ref], "new_asset_ids": ["custom-factor-checks"]})


def test_a_study_learns_from_a_transcript_and_its_candidate_waits_for_review(app):
    ref = experience(app)
    request = LearningRequest(objective="Learn what to check before custom-factor studies.", feedback_refs=(ref,), new_asset_ids=("custom-factor-checks",))
    study = admit(app, request)
    read = study.call("artifact.read", {"artifact_id": ref})
    assert "lesson_material" in str(read)
    diagnosis = study.call(
        "learning.diagnose",
        {"findings": [{"hypothesis": "Study drafts need an explicit budget and cost check before a custom-factor study starts.", "owner": "asset", "asset_ids": ["custom-factor-checks"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "Confirm the next custom-factor draft states its budget and costs."}]},
    )
    proposed = study.call(
        "assets.propose",
        {
            "asset_id": "custom-factor-checks",
            "asset": {"kind": "skill", "name": "Custom-factor study checks", "scope": "custom factors before a study", "content": {"instructions": "Before starting a study on a derived dataset, confirm the experiment budget and the cost model in the draft."}},
            "evidence_refs": [ref],
            "rationale": "The captured work had to correct a default budget and default costs.",
            "diagnosis_ref": diagnosis["artifact_id"],
            "placement": {"nodes": ["research-assistant"], "reason": "Every study draft passes through the Research Assistant."},
        },
    )
    listed = app.assets.proposals("draft")
    assert [item["id"] for item in listed] == [proposed["proposal_id"]]
    assert listed[0]["parent"] is None and listed[0]["asset"]["name"] == "Custom-factor study checks"
    assert listed[0]["source"] == study.id
    sources = {app.store.artifact(item)["source_ref"] for item in listed[0]["refs"]}
    assert sources == {ref, diagnosis["artifact_id"]}, "the candidate cites the transcript and its diagnosis"
    assert app.assets.list() == [], "nothing is in use before review and adoption"


def test_a_review_is_listed_with_its_proposal_and_its_receipt_adopts_it(app):
    ref = experience(app)
    proposal = app.assets.propose_build("build-x", "custom-factor-checks", AssetContent(kind="skill", name="Checks", scope="custom factors", content={"instructions": "Confirm budget and costs."}), {"note": "from a transcript"}, "Lesson", parent_version=None)
    receipt = app.assets.record_review(proposal["proposal_id"], "independent reviewer", [{"aspect": "evidence", "verdict": "supported"}], True)
    listed = app.assets.proposals("draft")[0]
    assert listed["reviews"] == [{"artifact_id": receipt, "reviewer": "independent reviewer", "passed": True, "findings": [{"aspect": "evidence", "verdict": "supported"}]}]
    assert app.assets.decide(proposal["proposal_id"], receipt, approve=True)["state"] == "adopted"
    assert app.assets.proposals("adopted")[0]["id"] == proposal["proposal_id"]
    assert ref


def learn(study, ref, instructions, carries=(), dropped=()):
    diagnosis = study.call(
        "learning.diagnose",
        {"findings": [{"hypothesis": "Study drafts need an explicit budget and cost check.", "owner": "asset", "asset_ids": ["custom-factor-checks"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "Confirm the next draft states its budget and costs.", "carries": list(carries)}], "dropped": list(dropped)},
    )
    return study.call(
        "assets.propose",
        {"asset_id": "custom-factor-checks", "asset": {"kind": "skill", "name": "Custom-factor study checks", "scope": "custom factors before a study", "content": {"instructions": instructions}}, "evidence_refs": [ref], "rationale": "The captured work corrected a default budget and default costs.", "diagnosis_ref": diagnosis["artifact_id"], "placement": {"nodes": ["research-assistant"], "reason": "Every study draft passes through the Research Assistant."}},
    )


def test_a_candidate_is_revised_from_its_review_and_the_revision_replaces_it(app):
    ref = experience(app)
    first = learn(admit(app, LearningRequest(objective="Learn checks.", feedback_refs=(ref,), new_asset_ids=("custom-factor-checks",))), ref, "Before any study, run every diagnostic, a costed backtest and a full account audit for each rule.")
    app.assets.record_review(first["proposal_id"], "test reviewer", [{"aspect": "risk", "verdict": "fail", "reasons": "Adds work the user did not ask for."}], False)
    [listed] = call(app, "learning.candidates")["candidates"]
    assert listed["proposal_id"] == first["proposal_id"] and listed["review"]["passed"] is False

    drafted = call(app, "learning.draft", {"objective": "Revise the checks per the review.", "feedback_refs": [ref], "revises": [first["proposal_id"]]})
    request = LearningRequest.model_validate(drafted["request"])
    assert request.new_asset_ids == ("custom-factor-checks",), "a new identity under revision stays a new identity"
    reviser = admit(app, request)
    [revising] = app.studies.brief(reviser.id)["revising"]
    assert revising["asset"]["content"]["instructions"].startswith("Before any study") and revising["reviews"][0]["findings"][0]["aspect"] == "risk"
    # The diagnosis the draft answered comes with it, so the revision keeps what it taught (finding 92).
    assert app.store.artifact_meta(revising["diagnosis"]["artifact_id"])["kind"] == "diagnosis"
    assert [finding["hypothesis"] for finding in revising["diagnosis"]["supported"]] == ["Study drafts need an explicit budget and cost check."]

    # The revision keeps the draft's supported finding, by its id, or says with evidence why it no longer holds: one that
    # passes over it is refused (a revision on r40 dropped a draft's cost-handoff practice and failed review twice).
    kept = revising["diagnosis"]["supported"][0]["id"]
    assert kept == f"{first['proposal_id']}#1"
    with pytest.raises(Refusal, match=f"(?i)keep {kept}"):
        learn(reviser, ref, "Confirm the budget.")
    with pytest.raises(Refusal, match="not evidence of this study"):
        learn(reviser, ref, "Confirm the budget.", dropped=[{"id": kept, "why": "The user withdrew the budget requirement in a later turn.", "ref": "art-" + "0" * 24}])
    second = learn(reviser, ref, "Before starting a study on a derived dataset, confirm the budget and the cost model the user asked for.", carries=[kept])
    assert app.studies.thread(reviser.id) == [reviser.id], "a learning study's revises names candidates, not a report version"
    assert app.studies.report(reviser.id)["kind"] == "learning"
    assert [item["proposal_id"] for item in call(app, "learning.candidates")["candidates"]] == [second["proposal_id"]]
    assert [item["id"] for item in app.assets.proposals("superseded")] == [first["proposal_id"]]
    with pytest.raises(Refusal, match="proposal_state"):
        call(app, "learning.draft", {"objective": "Revise again.", "feedback_refs": [ref], "revises": [first["proposal_id"]]})


def test_a_reviewer_reads_the_end_of_long_evidence_where_the_users_correction_is():
    from raqs.service import bounded

    transcript = "USER: draft a study\nAGENT: " + "drafted with defaults. " * 2000 + "\nUSER: confirm costs and budget with me before drafting from now on"
    shown = bounded(transcript, 20000)
    assert len(shown) < 20200 and shown.startswith("USER: draft a study")
    assert shown.endswith("confirm costs and budget with me before drafting from now on"), "the latest turn survives shortening"
    assert "characters omitted here" in shown
    assert bounded("short", 20000) == "short"


def lesson(app, ref, asset_id="custom-factor-checks", **extra):
    """A learning study diagnoses the captured work and proposes a skill under `asset_id`."""
    study = admit(app, LearningRequest(objective="Learn what to check before custom-factor studies.", feedback_refs=(ref,), new_asset_ids=(asset_id,)))
    diagnosis = study.call(
        "learning.diagnose",
        {"findings": [{"hypothesis": "Custom-factor drafts need budget and costs confirmed.", "owner": "asset", "asset_ids": [asset_id], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next draft states both."}]},
    )
    return study, lambda **more: study.call(
        "assets.propose",
        {
            "asset_id": asset_id,
            "asset": {"kind": "skill", "name": "Custom factor study checks", "scope": "custom factor studies before they start: budget and costs", "content": {"instructions": "Before starting a custom factor study, confirm the experiment budget and the cost model."}},
            "evidence_refs": [ref],
            "rationale": "The captured work had to correct a default budget and default costs.",
            "diagnosis_ref": diagnosis["artifact_id"],
            "placement": {"nodes": ["research-assistant"], "reason": "Every study draft passes through the Research Assistant."},
            **extra,
            **more,
        },
    )


def test_a_learned_skill_that_duplicates_an_adopted_one_improves_it_or_says_how_it_differs(app):
    ref = experience(app)
    app.assets.seed("factor-study-checks", AssetContent(kind="skill", name="Factor study checks", scope="custom factor studies before they start: budget, costs and windows", content={"instructions": "Confirm budget, costs and windows."}))
    drafted = call(app, "learning.draft", {"objective": "Learn what to check before custom factor studies start.", "feedback_refs": [ref], "new_asset_ids": ["custom-factor-checks"]})
    assert [item["id"] for item in drafted["related"]] == ["factor-study-checks"], "drafting points at the skill the lesson may improve"
    _, propose = lesson(app, ref)
    with pytest.raises(Refusal, match="similar_asset") as refused:
        propose()
    assert "factor-study-checks" in str(refused.value)
    proposed = propose(distinct_from=["factor-study-checks"], rationale="Unlike Factor study checks, this asks the user before drafting rather than checking afterwards.")
    listed = app.assets.proposals("draft")[0]
    assert listed["id"] == proposed["proposal_id"] and listed["distinct_from"] == [{"id": "factor-study-checks", "name": "Factor study checks", "adopted": True}]
    assert listed["learned_from"] == [{"conversation": "1", "title": ""}], "the user sees which work it was learned from"


def test_a_second_candidate_for_a_waiting_identity_is_a_revision_of_it(app):
    ref = experience(app)
    _, first = lesson(app, ref)
    waiting = first()["proposal_id"]
    _, second = lesson(app, ref)
    with pytest.raises(Refusal, match="proposal_pending"):
        second()
    with pytest.raises(Refusal, match="proposal_pending"):
        call(app, "learning.draft", {"objective": "Learn it again.", "feedback_refs": [ref], "new_asset_ids": ["custom-factor-checks"]})
    revision = call(app, "learning.draft", {"objective": "Revise the waiting candidate.", "feedback_refs": [ref], "revises": [waiting]})
    assert revision["request"]["revises"] == [waiting]


def test_a_candidate_says_which_revision_it_is_and_whether_one_is_being_made(app):
    ref = experience(app)
    _, first = lesson(app, ref)
    waiting = first()["proposal_id"]
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": False, "attempted": False}
    request = LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Revise it per its review.", "feedback_refs": [ref], "revises": [waiting]})["request"])
    revising = admit(app, request)
    assert app.assets.proposals("draft")[0]["revision"] == {"round": 0, "running": True, "attempted": True}, "a revision is being made"
    diagnosis = revising.call("learning.diagnose", {"findings": [{"hypothesis": "Drafts need budget and costs confirmed.", "owner": "asset", "asset_ids": ["custom-factor-checks"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next draft states both.", "carries": [f"{waiting}#1"]}]})
    revising.call("assets.propose", {"asset_id": "custom-factor-checks", "asset": {"kind": "skill", "name": "Custom factor study checks", "scope": "custom factor studies before they start: budget and costs", "content": {"instructions": "Before a custom factor study starts, confirm its experiment budget and cost model with the user."}}, "evidence_refs": [ref], "rationale": "Clearer wording after the platform's notes.", "diagnosis_ref": diagnosis["artifact_id"]})
    revised = app.assets.proposals("draft")
    assert len(revised) == 1 and revised[0]["revision"]["round"] == 1, "the revision replaces the draft and is round one"


def test_a_draft_of_an_asset_the_study_leaves_alone_keeps_waiting_with_what_it_holds(app):
    # G2-direct: a study listed the waiting draft of an asset every study binds, and proposed for another asset: it was
    # made to account for that draft's findings, and its new candidate counted as the draft's next revision round.
    ref = experience(app)
    _, first = lesson(app, ref)
    waiting = first()["proposal_id"]
    request = LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Learn the data checks.", "feedback_refs": [ref], "revises": [waiting], "new_asset_ids": ["data-validation-checks"]})["request"])
    study = admit(app, request)
    finding = {"hypothesis": "Comparisons need a complete data check first.", "owner": "asset", "asset_ids": ["data-validation-checks"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next comparison checks its data first."}
    diagnosis = study.call("learning.diagnose", {"findings": [finding]})
    assert diagnosis["editable_assets"] == ["data-validation-checks"], "no finding of the draft it leaves alone is asked for"
    with pytest.raises(Refusal, match="not a supported finding of a draft this study revises"):
        study.call("learning.diagnose", {"findings": [{**finding, "carries": [f"{waiting}#9"]}]})
    study.call("assets.propose", {"asset_id": "data-validation-checks", "asset": {"kind": "skill", "name": "Data checks before a comparison", "scope": "rule comparisons before they start: coverage, missing bars, membership", "content": {"instructions": "Before comparing rules, check the data's coverage, missing bars and point-in-time membership over the whole period."}}, "evidence_refs": [ref], "rationale": "The captured work compared rules on data it had checked only in part.", "diagnosis_ref": diagnosis["artifact_id"], "placement": {"nodes": ["research-assistant"], "reason": "The Research Assistant runs the comparisons."}})
    drafts = {item["asset_id"]: item for item in app.assets.proposals("draft")}
    assert drafts["custom-factor-checks"]["id"] == waiting, "the draft it left alone keeps waiting"
    assert drafts["data-validation-checks"]["revision"]["round"] == 0, "a new asset's first candidate, not that draft's next round"
    # Editing the draft's own asset still answers for each of its supported findings.
    with pytest.raises(Refusal, match=f"(?i)keep {waiting}#1"):
        study.call("learning.diagnose", {"findings": [{**finding, "asset_ids": ["custom-factor-checks"]}]})


def test_an_assets_lineage_says_where_each_version_came_from_and_what_became_of_each_candidate(app):
    ref = experience(app)
    _, first = lesson(app, ref)
    draft = first()["proposal_id"]
    assert app.assets.proposals("draft")[0]["standing"] == "preparing", "being checked"
    app.assets.record_review(draft, "test reviewer", [{"aspect": "concreteness", "verdict": "fail", "reasons": "Names no check."}], False)
    assert app.assets.proposals("draft")[0]["standing"] == "not_offered"
    revising = admit(app, LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Refine it per its review.", "feedback_refs": [ref], "revises": [draft]})["request"]))
    assert app.assets.proposals("draft")[0]["standing"] == "preparing", "a refinement is under way"
    diagnosis = revising.call("learning.diagnose", {"findings": [{"hypothesis": "Drafts need budget and costs confirmed.", "owner": "asset", "asset_ids": ["custom-factor-checks"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "method", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next draft states both.", "carries": [f"{draft}#1"]}]})
    second = revising.call("assets.propose", {"asset_id": "custom-factor-checks", "asset": {"kind": "skill", "name": "Custom factor study checks", "scope": "custom factor studies before they start: budget and costs", "content": {"instructions": "Before a custom factor study starts, confirm its experiment budget and cost model with the user."}}, "evidence_refs": [ref], "rationale": "Names both checks.", "diagnosis_ref": diagnosis["artifact_id"]})["proposal_id"]
    receipt = app.assets.record_review(second, "test reviewer", [{"aspect": "concreteness", "verdict": "pass"}], True)
    assert app.assets.proposals("draft")[0]["standing"] == "waiting"
    app.assets.decide(second, receipt, approve=True)
    learned = app.assets.active("custom-factor-checks")
    edited = AssetContent.model_validate({**learned["asset"], "content": {"instructions": "Confirm the experiment budget and the cost model with the user first."}})
    app.assets.edit_by_user("custom-factor-checks", edited, learned["version"], "Shorter")
    app.assets.rollback("custom-factor-checks", learned["version"], "Back to the learned wording")
    app.assets.retire("custom-factor-checks", "No longer needed")

    lineage = app.assets.lineage("custom-factor-checks")
    assert (lineage["name"], lineage["kind"], lineage["active"]) == ("Custom factor study checks", "skill", None)
    assert [(item["origin"]["kind"], item["parent"]) for item in lineage["versions"]] == [("learning", None), ("user", learned["version"])]
    assert [(item["id"], item["state"], item["round"], item["superseded_by"]) for item in lineage["candidates"]] == [(draft, "replaced", 0, second), (second, "adopted", 1, None)]
    assert lineage["candidates"][1]["version"] == learned["version"], "the adopted candidate is the first version"
    assert [item["sources"] for item in lineage["candidates"]] == [["conversation:1"], ["conversation:1"]]
    assert [(item["kind"], item["ref"]) for item in lineage["sources"]] == [("conversation", "1")]
    assert [(item["kind"], item["version"]) for item in lineage["events"]] == [("rollback", learned["version"]), ("retire", learned["version"])]
    assert not any("reviews" in item or "review" in item for item in lineage["candidates"]), "the platform's checks stay its own"


def test_a_platform_skills_lineage_is_its_installed_version(app):
    app.assets.seed("factor-study-checks", AssetContent(kind="skill", name="Factor study checks", scope="custom factor studies", content={"instructions": "Confirm budget and costs."}))
    lineage = app.assets.lineage("factor-study-checks")
    assert [item["origin"] for item in lineage["versions"]] == [{"kind": "seed", "ref": None}] and lineage["candidates"] == [] and lineage["sources"] == []
    with pytest.raises(Refusal, match="asset_missing"):
        app.assets.lineage("no-such-skill")


def test_returning_to_an_earlier_skill_form_brings_back_its_package_and_is_on_the_lineage(app):
    # Pre-migration legacy rows stored directly in SQLite before "method" was retired on write.
    older = {"kind": "method", "name": "Cost checks", "scope": "studies on real data", "content": {"instructions": "Note the costs."}}
    legacy = {"kind": "method", "name": "Cost checks", "scope": "studies on real data", "content": {"instructions": "State the cost model.", "references": []}}
    # Stored as they were before skills were packages: two versions, the later one in use.
    app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("cost-checks", digest(older), canonical(older), None, 0, time.time() - 20))
    app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("cost-checks", digest(legacy), canonical(legacy), digest(older), 1, time.time() - 10))
    app.store.db.commit()
    app.assets.migrate_skills()
    package = app.assets.active("cost-checks")
    assert package["asset"] == {"kind": "skill", "name": "Cost checks", "scope": "studies on real data", "content": {"instructions": "State the cost model."}}
    with pytest.raises(Refusal, match="asset_unchanged"):
        app.assets.rollback("cost-checks", digest(legacy), "Back")
    with pytest.raises(Refusal, match="asset_unchanged"):
        app.assets.rollback("cost-checks", package["version"], "Back")
    edited = AssetContent(kind="skill", name="Cost checks", scope="studies on real data", content={"instructions": "State the cost model and the fee schedule."})
    app.assets.edit_by_user("cost-checks", edited, package["version"], "More precise")
    app.assets.rollback("cost-checks", digest(legacy), "Back to the earlier wording")
    assert app.assets.active("cost-checks")["version"] == package["version"], "the earlier form comes back as the version holding its package"
    app.assets.rollback("cost-checks", digest(older), "Back to the first wording")
    carried = app.assets.active("cost-checks")
    assert carried["asset"]["content"] == {"instructions": "Note the costs."} and carried["parent"] == digest(older), "one with no package yet is carried over at once"
    lineage = app.assets.lineage("cost-checks")
    assert [item["origin"]["kind"] for item in lineage["versions"]] == ["seed", "seed", "migration", "user", "migration"]
    assert [(item["kind"], item["version"]) for item in lineage["events"]] == [("rollback", package["version"]), ("rollback", digest(older))]


def test_adopting_a_candidate_equal_to_an_earlier_version_brings_that_version_back(app):
    first = AssetContent(kind="skill", name="Cost checks", scope="studies on real data", content={"instructions": "State the cost model."})
    second = AssetContent(kind="skill", name="Cost checks", scope="studies on real data", content={"instructions": "State the fee schedule."})
    app.assets.seed("cost-checks", first)

    def adopt(asset, parent):
        proposed = app.assets.propose_build("build-x", "cost-checks", asset, {"note": "rebuilt"}, "Rebuilt", parent_version=parent)
        receipt = app.assets.record_review(proposed["proposal_id"], "test reviewer", [{"aspect": "quality", "verdict": "pass"}], True)
        return app.assets.decide(proposed["proposal_id"], receipt, approve=True)["version"]

    adopt(second, digest(first))
    assert adopt(first, digest(second)) == digest(first) == app.assets.active("cost-checks")["version"]
    lineage = app.assets.lineage("cost-checks")
    assert len(lineage["versions"]) == 2 and lineage["events"][-1] == {
        "kind": "rollback",
        "version": digest(first),
        "at": lineage["candidates"][-1]["activated_at"],
    }
    assert lineage["candidates"][-1]["activated_at"] == lineage["activations"][-1]["at"]


def test_adopting_a_new_skill_places_it_on_the_chosen_agents_and_a_wrong_place_decides_nothing(app):
    from raqs.organization import ROOT, current, mounted

    ref = experience(app)
    reader = {"capabilities": [], "card": {"summary": "Report reader", "tags": []}, "samples": ["a", "b"]}
    app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=reader))
    _, propose = lesson(app, ref)
    proposal = propose()["proposal_id"]
    review = app.assets.record_review(proposal, "test reviewer", [{"aspect": "accuracy", "verdict": "fine"}], True)
    with pytest.raises(Refusal, match="decision_mount"):
        app.decide(proposal, review, True, ("agent-missing",))
    with pytest.raises(Refusal, match="decision_mount"):
        app.decide(proposal, review, False, ("agent-reader",))
    assert app.assets.proposal(proposal)["state"] == "draft", "a refused place leaves the candidate undecided"
    app.decide(proposal, review, True, ("agent-reader",))
    tree, _ = current(app.assets)
    assert tree.nodes["agent-reader"].mounts == ("custom-factor-checks",) and app.assets.active("custom-factor-checks")
    assert "custom-factor-checks" in tree.nodes[ROOT].excluded and "custom-factor-checks" not in {item["id"] for item in mounted(app.assets, ROOT)}, "placed on the reader alone, not on every agent through the root"
    latest = app.assets.history("organization")["versions"][0]
    assert latest["source"] == "user" and latest["reason"] == "Mounted Custom factor study checks on adopting it", "the user's act, with its reason"


def test_learning_improves_an_agents_playbook_and_places_each_kind_of_content_where_it_belongs(app, research_request):
    ref = experience(app)
    reader = {"capabilities": ["research"], "card": {"summary": "Report reader", "tags": []}, "samples": ["a", "b"]}
    seeded = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=reader))
    playbook = app.assets.write_playbook("agent-reader", "Report reader", "Read reports carefully and cite pages for every claim you make.", "Installed for the test")
    with pytest.raises(Refusal, match="asset_binding"):
        admit(app, research_request.model_copy(update={"asset_ids": (f"playbook-agent-reader@{playbook['version']}",)}))
    study = admit(app, LearningRequest(objective="Learn how the reader should hand back its checks.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{seeded['version']}", f"playbook-agent-reader@{playbook['version']}"), new_asset_ids=("memory-coverage", "playbook-research-assistant")))
    diagnosis = study.call(
        "learning.diagnose",
        {"findings": [
            {"hypothesis": "The reader's instructions omit the checked coverage.", "owner": "asset", "asset_ids": ["playbook-agent-reader"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "practice", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next report states what was checked."},
            {"hypothesis": "The reader missed that every report puts its tables at the end.", "owner": "asset", "asset_ids": ["memory-coverage"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": "fact", "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "The next reading finds the tables."},
        ]},
    )
    with pytest.raises(Refusal, match="Say what the content to change is"):
        study.call("learning.diagnose", {"findings": [{"hypothesis": "No content kind.", "owner": "asset", "asset_ids": ["playbook-agent-reader"], "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "support_refs": [ref], "quotes": [{"ref": ref, "text": "Three configurations lost money after costs."}], "next_check": "x"}]})

    def propose(asset_id, asset):
        return study.call("assets.propose", {"asset_id": asset_id, "asset": asset, "evidence_refs": [ref], "rationale": "Its last report did not say what it had checked.", "diagnosis_ref": diagnosis["artifact_id"]})

    better = {"kind": "playbook", "name": "Report reader", "scope": "Working instructions of Report reader", "content": {"instructions": "Read reports carefully and cite pages for every claim you make. When you hand back a check, say what you checked and what you did not."}}
    with pytest.raises(Refusal, match="(?:tool_arguments|asset_kind)"):
        propose("agent-reader", {"kind": "agent", "name": "Report reader", "scope": "Testing", "content": {**reader, "capabilities": ["research", "files"]}})
    with pytest.raises(Refusal, match="placement_kind"):
        propose("playbook-agent-reader", {"kind": "skill", "name": "Coverage", "scope": "checks", "content": {"instructions": "Say what you checked."}})
    # A Playbook changes by its entries (platform design §44.4): the whole text is not proposed.
    with pytest.raises(Refusal, match="(?:tool_arguments|entry_edit)"):
        propose("playbook-agent-reader", better)

    def entries(agent, edits):
        return study.call("playbook.propose", {"agent": agent, "edits": edits, "evidence_refs": [ref], "rationale": "Its last report did not say what it had checked.", "diagnosis_ref": diagnosis["artifact_id"]})

    added = {"op": "add", "after": 1, "text": "When you hand back a check, say what you checked and what you did not."}
    with pytest.raises(Refusal, match="diagnosis_scope"):
        entries("research-assistant", [{**added, "after": 0}])
    assert study.call("assets.read", {"asset_id": "playbook-agent-reader"})["entries"] == {"instructions": [{"entry": 1, "text": "Read reports carefully and cite pages for every claim you make."}]}
    proposed = entries("agent-reader", [added])
    assert app.assets.proposal(proposed["proposal_id"])["parent"] == playbook["version"], "the next version of the Playbook it improves"
    assert app.assets.proposal(proposed["proposal_id"])["body"]["asset"] == better | {"content": {"instructions": "Read reports carefully and cite pages for every claim you make.\n\nWhen you hand back a check, say what you checked and what you did not."}}
    fact = {"kind": "memory_entry", "name": "Broker reports put their tables at the end.", "scope": "Broker reports read by the reader", "content": {"text": "Broker reports from this desk put their tables at the end, after the text.", "type": "fact", "reader": {"scope": "agent", "owner": "agent-reader"}}}
    with pytest.raises(Refusal, match="placement_kind"):
        propose("memory-coverage", {"kind": "skill", "name": "Tables", "scope": "reading reports", "content": {"instructions": "Look for tables at the end."}})
    with pytest.raises(Refusal, match="entry_source"):
        propose("memory-coverage", {**fact, "content": {**fact["content"], "said": {"conversation": "1"}}})
    with pytest.raises(Refusal, match="agent_boundary"):
        propose("memory-coverage", {**fact, "content": {**fact["content"], "reader": {"scope": "agent", "owner": "agent-builder"}}})
    # A method entry is for all research or a project and names no agent (platform design §55).
    method = {**fact, "content": {**fact["content"], "type": "method", "text": "When a report is read for claims: split it by section and hand each part's page range along.", "requires": []}}
    with pytest.raises(Refusal, match="method_scope"):
        propose("memory-coverage", method)
    with pytest.raises(Refusal, match="method_names_agent"):
        propose("memory-coverage", {**method, "content": {**method["content"], "reader": {"scope": "organization", "owner": ""}, "text": "When a report is read for claims: agent-reader splits it by section."}})
    learned = propose("memory-coverage", fact)
    assert app.assets.proposal(learned["proposal_id"])["parent"] is None, "a new entry of what the reader knows"
