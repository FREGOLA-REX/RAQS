"""Build publication uses the exact composite base and commits its configuration once."""

import pytest
from test_agent_assets import INSTRUCTIONS, agent

from raqs.builds import configuration, search_catalog
from raqs.contracts import AssetContent, Refusal
from raqs.memory import MemoryEntry
from raqs.organization import ROOT, Role, Tree, current, edit, mounted, node_view, set_role
from raqs.skills import read_skill

ROLE = {"owns": ["Read the supplied evidence"], "notOwns": ["Trading"]}


def first(app):
    proposal = app.assets.propose_build("build-initial", "agent-build", agent(), {}, "Initial build", parent_version=None, playbook=INSTRUCTIONS, role=ROLE)
    review = app.assets.record_review(proposal["proposal_id"], "controlled judge", [{"passed":True,"checked":"original"}], True)
    return app.decide(proposal["proposal_id"], review, True)["version"]


@pytest.mark.parametrize("changed", ["playbook", "node"])
def test_a_build_cannot_overwrite_an_independently_changed_part_of_its_base(app, changed):
    version = first(app)
    candidate = app.assets.propose_build("build-improve", "agent-build", agent(), {}, "Improve working instructions", parent_version=version, playbook=INSTRUCTIONS+" Quote the original sentence.", role=ROLE)
    review = app.assets.record_review(candidate["proposal_id"], "controlled judge", [{"passed":True,"checked":"original"}], True)
    if changed == "playbook":
        app.assets.write_playbook("agent-build", "Report reader", INSTRUCTIONS+" Independently revised by the user.", "User revision")
    else:
        set_role(app.assets, "agent-build", Role(owns=("Independent responsibility",),notOwns=("Trading",)), "User changed the role")
    before = {item["id"]:item["version"] for item in app.assets.list()}
    with pytest.raises(Refusal, match="build_stale"):
        app.decide(candidate["proposal_id"], review, True)
    assert {item["id"]:item["version"] for item in app.assets.list()} == before
    assert app.assets.proposal(candidate["proposal_id"])["state"] == "draft"


def request(app, identity="agent-published", operation="build-publish-r1"):
    base = app.assets.build_basis(identity)
    definition = agent("Published reader")
    return dict(build_id=operation,asset_id=identity,asset=definition,record={"revision":1,"trial":"controlled-originals"},rationale="Publish the tested reader",parent_version=base["agent"],basis=base,mounts=[],playbook=INSTRUCTIONS,role=ROLE,reviewer="controlled smoke judge",findings=[{"task":task,"passed":True,"reasons":"Original task and result checked"} for task in definition.content["samples"]])


def test_publication_retry_returns_its_recorded_result_without_overwriting_later_edits(app):
    given = request(app)
    result = app.publish_build(**given)
    app.assets.write_playbook(given["asset_id"], given["asset"].name, INSTRUCTIONS+" A later user edit must survive a lost-ack retry.", "Later user edit")
    before = {item["id"]:item["version"] for item in app.assets.list()}
    events = len(app.store.events(result["proposal_id"]))
    assert app.publish_build(**given) == result
    assert {item["id"]:item["version"] for item in app.assets.list()} == before
    assert len(app.store.events(result["proposal_id"])) == events
    with pytest.raises(Refusal, match="build_operation"):
        app.publish_build(**{**given,"playbook":INSTRUCTIONS+" Different input under the same operation."})


def test_publication_is_atomic_with_exact_mounts_and_preserves_other_nodes(app, monkeypatch):
    import raqs.organization as organization

    skill = app.assets.seed("skill-build", AssetContent(kind="skill",name="Build method",scope="Read controlled evidence",content={"instructions":"Read the original evidence before describing it."}))
    tree, version = current(app.assets)
    edit(app.assets,Tree(nodes={**tree.nodes,ROOT:tree.nodes[ROOT].model_copy(update={"routing":"Unrelated root routing"})}),version,"Separate change")
    given = {**request(app),"mounts":[f"skill-build@{skill['version']}"]}
    real = organization.edit
    def fail(*args, **kwargs):
        if "agent-published" in args[1].nodes:
            raise RuntimeError("controlled binding failure")
        return real(*args, **kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(organization,"edit",fail)
        with pytest.raises(RuntimeError,match="binding failure"):
            app.publish_build(**given)
    assert not any(item["id"] in {"agent-published","playbook-agent-published"} for item in app.assets.list())
    assert app.assets.proposals() == []
    app.publish_build(**given)
    tree, _ = current(app.assets)
    assert tree.nodes["agent-published"].mounts == ("skill-build",)
    assert tree.nodes[ROOT].routing == "Unrelated root routing"


def test_a_tested_dependency_cannot_drift_before_publication(app):
    skill = AssetContent(kind="skill",name="Build method",scope="Read controlled evidence",content={"instructions":"Read the original evidence before describing it."})
    written = app.assets.seed("skill-build",skill)
    given = {**request(app),"mounts":[f"skill-build@{written['version']}"]}
    app.assets.edit_by_user("skill-build",skill.model_copy(update={"content":{"instructions":"A different method after the test."}}),written["version"],"Changed after validation")
    with pytest.raises(Refusal,match="build_dependency"):
        app.publish_build(**given)
    assert not any(item["id"] == "agent-published" for item in app.assets.list())


def test_a_catalogued_plugin_expands_in_the_trial_and_attaches_without_connector_grants(app):
    import json

    from test_packages import archive

    from raqs.packages import inspect_plugin, install_plugin

    files = {
        ".claude-plugin/plugin.json": json.dumps({
            "name": "commission-review", "description": "Minimum commission evidence review",
            "mcpServers": {"records": {"command": "records-tool", "description": "External broker records"}},
        }),
        "skills/minimum/SKILL.md": "---\nname: Minimum charges\ndescription: Audit modeled minimum commissions\n---\n\nRead the saved original fee table.\n",
    }
    installed = install_plugin(app.assets, "review.zip", archive(files))
    plugin = installed["id"]
    [card] = search_catalog(app.assets, None, "minimum commission evidence", {"plugin"}, 8)["items"]
    inspected = inspect_plugin(app.assets, card["ref"])
    assert inspected["ref"].startswith(plugin + "@")
    [skill] = inspected["components"]
    given = {**request(app), "mounts": [card["ref"]]}
    trial = configuration(app.assets, given["asset_id"], given["basis"], given["mounts"], freeze=True)
    assert trial["mounts"] == [skill["active_ref"]]
    [frozen_mount] = node_view(app.assets, given["asset_id"], trial["trial_id"])["mounts"]
    assert frozen_mount["ref"] == skill["active_ref"]
    with pytest.raises(Refusal, match="organization_node"):
        node_view(app.assets, given["asset_id"])
    assert read_skill(app.assets, skill["active_ref"], proposal_id=trial["trial_id"])["text"].strip() == "Read the saved original fee table."
    result = app.publish_build(**{**given, "record": {"trial_id": trial["trial_id"]}})
    assert result["mounts"] == [card["ref"]]
    basis = app.assets.build_basis(given["asset_id"])
    assert basis["plugins"] == [card["ref"]] and basis["skills"][0]["sources"] == [f"plugin:{plugin}"]
    assert inspected["connectors"][0]["id"] not in basis["node"]["connectors"]
    assert inspect_plugin(app.assets, card["ref"])["attached_nodes"] == [given["asset_id"]]


def test_build_snapshot_freezes_selected_mounts_and_readable_memory(app):
    first(app)
    identity = "agent-build"
    original = AssetContent(kind="skill", name="Original disclosure", scope="Checking disclosures",
                            content={"instructions": "Read the original disclosure."})
    skill = app.assets.seed("skill-disclosure", original)
    app.assets.seed("skill-other", original.model_copy(update={"name": "Other procedure"}))
    ref = f"skill-disclosure@{skill['version']}"
    base = app.assets.build_basis(identity)
    live_before = mounted(app.assets, identity)
    saved = app.memory.save(MemoryEntry(scope="agent", owner=identity, kind="fact",
                                        text="Original audit convention.", source={"conversation": "test"}))
    trial = configuration(app.assets, identity, base, [ref], freeze=True)
    assert trial["mounts"] == [ref]
    assert [item["ref"] for item in mounted(app.assets, identity, trial["trial_id"])] == [ref]
    assert mounted(app.assets, identity) == live_before
    with pytest.raises(Refusal, match="trial_scope_miss"):
        read_skill(app.assets, "skill-other", proposal_id=trial["trial_id"])
    app.memory.save(MemoryEntry(scope="agent", owner=ROOT, kind="fact",
                                text="A convention for another Agent.", source={"conversation": "test"}))
    configuration(app.assets, identity, base, [ref], trial_id=trial["trial_id"])
    latest = app.memory.save(MemoryEntry(scope="agent", owner=identity, kind="fact",
                                         text="Newly approved audit convention.", source={"conversation": "test"}))
    assert [row["id"] for row in app.memory._entries([("agent", identity)], trial["trial_id"])] == [saved["id"]]
    with pytest.raises(Refusal, match=f"build_stale: .*{latest['id']}"):
        configuration(app.assets, identity, base, [ref], trial_id=trial["trial_id"])
    with pytest.raises(Refusal, match="build_trial"):
        configuration(app.assets, identity, base, [], trial_id=trial["trial_id"])

    revised = original.model_copy(update={"content": {"instructions": "Read the newer disclosure."}})
    new = app.assets.edit_by_user("skill-disclosure", revised, skill["version"], "Update the source")
    assert read_skill(app.assets, ref, proposal_id=trial["trial_id"])["text"] == original.content["instructions"]
    with pytest.raises(Refusal, match=f"build_dependency: .*{ref}.*{new['version']}"):
        configuration(app.assets, identity, base, [ref], trial_id=trial["trial_id"])


def test_explicit_plugin_detach_is_frozen_and_preserves_the_other_mount_source(app):
    from test_packages import archive

    from raqs.packages import inspect_plugin, install_plugin

    installed = install_plugin(app.assets, "charges.zip", archive({
        ".claude-plugin/plugin.json": '{"name":"charges"}',
        "skills/retained/SKILL.md": "---\nname: Retained\ndescription: Read the continuing audit rule\n---\n\nRead the retained evidence.\n",
        "skills/removed/SKILL.md": "---\nname: Removed\ndescription: Read the superseded audit rule\n---\n\nRead the other evidence.\n",
    }))
    package = inspect_plugin(app.assets, installed["id"])
    retained, removed = [next(card for card in package["components"] if card["name"] == name) for name in ("Retained", "Removed")]
    app.publish_build(**{**request(app), "mounts": [retained["active_ref"], package["ref"]]})
    given = request(app, operation="build-detach")
    identity, basis = given["asset_id"], given["basis"]
    mounts, detach = [retained["active_ref"]], [installed["id"]]
    assert [card["sources"] for card in mounted(app.assets, identity) if card["ref"] == mounts[0]] == [["direct", f"plugin:{detach[0]}"]]
    with pytest.raises(Refusal, match="absent from the retained target"):
        configuration(app.assets, identity, basis, mounts, mounts_remove=["plugin-missing"], freeze=True)
    with pytest.raises(Refusal, match="cannot also be selected"):
        configuration(app.assets, identity, basis, [*mounts, package["ref"]], mounts_remove=detach, freeze=True)
    active_trial = configuration(app.assets, identity, basis, mounts, freeze=True)["trial_id"]
    given.update(mounts=mounts, mounts_remove=detach)
    with pytest.raises(Refusal, match="needs a trial"):
        app.publish_build(**given)
    with pytest.raises(Refusal, match="different Agent configuration"):
        app.publish_build(**{**given, "record": {"trial_id": active_trial}})

    trial = configuration(app.assets, identity, basis, mounts, mounts_remove=detach, freeze=True)
    assert trial["mounts"] == mounts
    [skill] = mounted(app.assets, identity, trial["trial_id"])
    assert skill["sources"] == ["direct"]
    assert read_skill(app.assets, mounts[0], proposal_id=trial["trial_id"])["text"].strip() == "Read the retained evidence."
    with pytest.raises(Refusal, match="trial_scope_miss"):
        read_skill(app.assets, removed["active_ref"], proposal_id=trial["trial_id"])
    assert len(mounted(app.assets, identity)) == 2

    given["record"] = {"trial_id": trial["trial_id"]}
    published = app.publish_build(**given)
    assert app.publish_build(**given) == published
    assert published["mounts_remove"] == detach
    assert published["version"] == basis["agent"] and published["playbook"] == basis["playbook"]
    assert mounted(app.assets, identity) == [skill]
    assert inspect_plugin(app.assets, package["ref"])["attached_nodes"] == []
    assert app.assets.resolve(removed["active_ref"])["version"] == removed["active_ref"].split("@")[1]


def test_comparison_trials_share_the_catalog_and_validity_time_across_live_edits(app):
    rule = AssetContent(kind="skill", name="Frozen cost schedule", scope="Audit recorded fees",
                        content={"instructions": "Read the original schedule."})
    original = app.assets.seed("skill-comparison-costs", rule)
    baseline = app.assets.trial([], {})
    before = app.assets.trial([], {}, baseline=baseline)
    updated = app.assets.edit_by_user("skill-comparison-costs", rule.model_copy(update={
        "content": {"instructions": "Read the corrected schedule."},
    }), original["version"], "Fix a recorded charge condition")
    added = app.memory.save(MemoryEntry(scope="organization", kind="fact",
                                       text="A convention added after the comparison began.", source={"conversation": "test"}))
    after = app.assets.trial([], {"skill-comparison-costs": updated["version"]}, baseline=baseline)
    assert app.assets.trial_record(before)["at"] == app.assets.trial_record(after)["at"] == app.assets.trial_record(baseline)["at"]
    assert app.assets.trial_record(before)["baseline"] == app.assets.trial_record(after)["baseline"] == baseline
    assert app.assets.resolve_trial("skill-comparison-costs", before)["version"] == original["version"]
    assert app.assets.resolve_trial("skill-comparison-costs", after)["version"] == updated["version"]
    for arm in (before, after):
        with pytest.raises(Refusal, match="trial_scope_miss"):
            app.assets.resolve_trial(added["id"], arm)
    fork = app.assets.trial([], {}, baseline=after)
    assert app.assets.trial_record(fork)["at"] == app.assets.trial_record(baseline)["at"]
    assert app.assets.resolve_trial("skill-comparison-costs", fork)["version"] == updated["version"]
    with pytest.raises(Refusal, match="trial_scope_miss"):
        app.assets.resolve_trial(added["id"], fork)


def test_conversation_build_review_binds_its_trial_and_rechecks_readable_memory(app):
    identity = "agent-proposal-snapshot"
    base = app.assets.build_basis(identity)
    candidate = app.assets.propose_build("build-proposal-snapshot", identity, agent(), {}, "Build from the conversation",
                                         parent_version=None, playbook=INSTRUCTIONS, role=ROLE, basis=base, mounts=[])
    proposal = candidate["proposal_id"]
    findings = [{"passed": True, "checked": "candidate and exact assembly"}]
    unrelated = app.assets.trial([], {})
    with pytest.raises(Refusal, match="must reference this exact candidate"):
        app.assets.record_review(proposal, "reviewer", findings, True, trial_id=unrelated)
    trial = configuration(app.assets, identity, base, [], freeze=True, proposal_id=proposal)["trial_id"]
    assert node_view(app.assets, identity, trial)["role"] == ROLE
    assert app.assets.resolve_trial(identity, trial)["version"] == candidate["candidate_version"]
    old_review = app.assets.record_review(proposal, "reviewer", findings, True, trial_id=trial)
    assert app.store.artifact(old_review, acceptance=True)["trial_id"] == trial
    app.memory.save(MemoryEntry(scope="organization", kind="fact",
                                text="An applicable reporting convention arrived after the trial.", source={"conversation": "test"}))
    with pytest.raises(Refusal, match="readable memory changed"):
        app.decide(proposal, old_review, True)
    assert app.assets.proposal(proposal)["state"] == "draft"
    fresh = configuration(app.assets, identity, base, [], freeze=True, proposal_id=proposal)["trial_id"]
    review = app.assets.record_review(proposal, "reviewer", findings, True, trial_id=fresh)
    assert app.decide(proposal, review, True)["state"] == "adopted"
