"""Grouped adoption is one domain transaction, including the organization placement."""

import pytest
from conftest import create

from raqs.contracts import AssetContent, Refusal
from raqs.organization import ROOT, current, mounted, node_view
from raqs.skill_scripts import run_script
from raqs.skills import read_skill


def test_prepared_edit_reuses_its_replacement_on_replay_and_rejects_another_edit(app):
    asset = AssetContent(kind="skill", name="Cost Checks", scope="Check transaction costs", content={"instructions": "Read the original fee schedule."})
    original = app.assets.propose_build("prepare-original", "skill-cost-checks", asset, {}, "Preserve the fee check", parent_version=None)
    updated = asset.model_copy(update={"name": "Fee Schedule Checks"})
    previous = original["proposal_id"]
    edit = {"parent_version": None, "supersedes": previous}

    with pytest.raises(Refusal, match="proposal_target"):
        app.assets.propose_build("prepare-wrong-target", "skill-other-checks", updated, {}, "Edit", **edit)
    assert app.assets.proposal(previous)["state"] == "draft"

    prepared = app.assets.propose_build("prepare-edit", "skill-cost-checks", updated, {"editedFrom": previous}, "Edit", **edit)
    repeated = app.assets.propose_build("prepare-edit", "skill-cost-checks", updated, {"editedFrom": previous}, "Edit", **edit)
    assert repeated == prepared
    with pytest.raises(Refusal, match="proposal_terminal"):
        app.assets.propose_build("prepare-other-edit", "skill-cost-checks", asset, {}, "Another edit", **edit)
    assert app.assets.proposal(previous)["state"] == "superseded"
    assert app.assets.proposal(prepared["proposal_id"])["state"] == "draft"


def test_skill_body_edit_keeps_parent_files_in_the_trial_and_adopted_version(app):
    asset = AssetContent(kind="skill", name="Fee Checks", scope="Check costs", content={
        "instructions": "Read the fee schedule.",
        "references": [{"path": "fees.md", "text": "Minimum commission: CNY 5.\n"}],
        "scripts": [{"path": "fees.py", "text": "print(5)\n"}],
    })
    identity = "skill-fee-checks"
    parent = app.assets.seed(identity, asset)["version"]
    draft = asset.model_copy(update={"content": {"instructions": "Check the fee schedule and reconcile it to the order."}})
    proposed = app.assets.propose_build("fee-check", identity, draft, {}, "Reconcile costs", parent_version=parent)

    edited = draft.model_copy(update={"content": {"instructions": "Read references/fees.md before reconciling the order."}})
    kwargs = {"parent_version": parent, "supersedes": proposed["proposal_id"]}
    replacement = app.assets.propose_build("fee-edit", identity, edited, {}, "Cite the fee schedule", **kwargs)
    assert app.assets.propose_build("fee-edit", identity, edited, {}, "Cite the fee schedule", **kwargs) == replacement
    ref = f"{identity}@{replacement['candidate_version']}"
    trial = app.assets.trial([replacement["proposal_id"]], {identity: parent})
    assert read_skill(app.assets, ref, "references/fees.md", proposal_id=trial)["text"] == "Minimum commission: CNY 5.\n"
    assert app.assets.resolve_trial(ref, trial)["asset"]["content"]["scripts"] == asset.content["scripts"]

    assert app.assets.active(identity)["version"] == parent
    review = app.assets.record_review(replacement["proposal_id"], "reviewer", [{"aspect": "cost audit", "verdict": "pass"}], True)
    app.decide_together([{"proposal_id": replacement["proposal_id"], "review_ref": review}])
    adopted = app.assets.active(identity)
    assert adopted["version"] == replacement["candidate_version"]
    assert adopted["asset"]["content"] == {**asset.content, **edited.content}

    cleared = edited.model_copy(update={"content": {**edited.content, "references": []}})
    removal = app.assets.propose_build("fee-remove", identity, cleared, {}, "Remove the outdated fee table", parent_version=adopted["version"])
    content = app.assets.proposal(removal["proposal_id"])["body"]["asset"]["content"]
    assert content["references"] == [] and content["scripts"] == asset.content["scripts"]


def test_a_stale_member_rolls_back_every_adoption_and_mount_then_a_fresh_group_commits(app, research_request):
    task = create(app, research_request)
    ref = app.store.put({"finding": "A synthetic contract observation"}, kind="observation", task_id=task)
    old = AssetContent(kind="skill", name="Existing Method", scope="Contract testing", content={"instructions": "Read the original evidence."})
    original = app.assets.seed("existing", old)
    new = AssetContent(kind="skill", name="New Method", scope="Contract testing", content={"instructions": "Keep the original evidence available."})
    update = old.model_copy(update={"content": {"instructions": "Read and retain evidence and its limitations."}})
    first = app.assets.propose(task, "new-method", new, [ref], "New method", parent_version=None)
    second = app.assets.propose(task, "existing", update, [ref], "Improve method", parent_version=original["version"])

    def decision(proposal, mounts=()):
        review = app.assets.record_review(proposal["proposal_id"], "independent contract reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
        return {"proposal_id": proposal["proposal_id"], "review_ref": review, "mount_on": list(mounts)}

    group = [decision(first, (ROOT,)), decision(second)]
    _, organization_before = current(app.assets)
    concurrent = app.assets.edit_by_user("existing", old.model_copy(update={"content": {"instructions": "A concurrent user correction."}}), original["version"], "User correction")
    with pytest.raises(Refusal, match="asset_stale"):
        app.decide_together(group)
    assert [app.assets.proposal(item["proposal_id"])["state"] for item in group] == ["draft", "draft"]
    with pytest.raises(Refusal, match="asset_missing"):
        app.assets.active("new-method")
    assert current(app.assets)[1] == organization_before
    assert app.assets.active("existing")["version"] == concurrent["version"]

    fresh = app.assets.propose(task, "existing", update, [ref], "Improve the current method", parent_version=concurrent["version"])
    result = app.decide_together([group[0], decision(fresh)])
    assert all(item["state"] == "adopted" for item in result["decisions"])
    assert "new-method" in {item["id"] for item in mounted(app.assets, ROOT)}
    assert app.assets.active("existing")["asset"]["content"]["instructions"] == update.content["instructions"]


def test_a_trial_reads_and_runs_the_whole_candidate_package_without_installing_it(app, research_request):
    task = create(app, research_request)
    old = AssetContent(kind="skill", name="Report Checks", scope="Check a report", content={"instructions": "Keep original claims."})
    installed = app.assets.seed("report-checks", old)
    asset = old.model_copy(update={"content": {
        "instructions": "Read references/coverage.txt and use scripts/check.py.",
        "references": [{"path": "coverage.txt", "text": "State checked and unchecked claims."}],
        "scripts": [{"path": "check.py", "text": "from pathlib import Path\nimport sys\nsys.stdout.write((Path(__file__).parents[1] / 'references/coverage.txt').read_text())\n"}],
    }})
    evidence = app.store.put({"finding": "Coverage was omitted"}, kind="observation", task_id=task)
    proposed = app.assets.propose(task, "report-checks", asset, [evidence], "Keep coverage", parent_version=installed["version"])
    ref = f"report-checks@{proposed['candidate_version']}"
    assert read_skill(app.assets, ref, "references/coverage.txt", proposal_id=proposed["proposal_id"])["text"] == "State checked and unchecked claims."
    helper = run_script(app.assets.resolve_trial(ref, proposed["proposal_id"]), "check.py", [], "")
    assert helper["output"] == "State checked and unchecked claims." and not helper["evidence"]
    with pytest.raises(Refusal):
        app.assets.resolve(ref)
    assert app.assets.active("report-checks")["version"] == installed["version"]
    assert app.assets.proposal(proposed["proposal_id"])["state"] == "draft"


def test_trial_keeps_the_skill_catalog_and_reads_bound_to_the_same_versions(app):
    old = AssetContent(kind="skill", name="Fee Checks", scope="Audit study fees", content={"instructions": "Check the original fees."})
    first = app.assets.seed("skill-fee-checks", old)
    ref = f"skill-fee-checks@{first['version']}"
    memory = dict(scope="organization", owner="", kind="fact", text="The round-trip fee is one basis point.", source={"conversation": "test"})
    from raqs.memory import MemoryEntry

    saved = app.memory.save(MemoryEntry.model_validate(memory))
    trial = app.assets.trial([], {"skill-fee-checks": first["version"]})
    snapshot = node_view(app.assets, ROOT, trial)

    new = old.model_copy(update={"content": {"instructions": "Check the new fees."}})
    updated = app.assets.edit_by_user("skill-fee-checks", new, first["version"], "New fee terms")
    app.assets.seed("skill-new", old)
    app.memory.save(MemoryEntry.model_validate({**memory, "text": "The latest fee is different."}))

    assert node_view(app.assets, ROOT, trial) == snapshot
    assert ref in [item["ref"] for item in snapshot["mounts"]]
    assert read_skill(app.assets, "skill-fee-checks", proposal_id=trial)["text"] == old.content["instructions"]
    for denied in (f"skill-fee-checks@{updated['version']}", "skill-new"):
        with pytest.raises(Refusal, match="trial_scope_miss"):
            read_skill(app.assets, denied, proposal_id=trial)
    assert [entry["id"] for entry in app.memory._entries([("organization", "")], trial)] == [saved["id"]]
