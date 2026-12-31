"""The agent organization: one versioned asset, the user's edits in force at once, recall scoped to mounts."""

import pytest

from raqs.contracts import AssetContent, Refusal
from raqs.organization import (
    BUILDER,
    ROOT,
    Handoff,
    Node,
    Role,
    Tree,
    cards,
    current,
    edit,
    mounted,
    node_view,
    set_model,
    set_role,
    view,
)


def adopt(app, asset_id, kind, name, content, scope="Testing"):
    return app.assets.seed(asset_id, AssetContent(kind=kind, name=name, scope=scope, content=content))


def agent(app, asset_id, name, capabilities=()):
    content = {"capabilities": list(capabilities), "card": {"summary": name, "tags": []}, "samples": ["a", "b"]}
    found = adopt(app, asset_id, "agent", name, content)
    app.assets.write_playbook(asset_id, name, "Read reports carefully and cite pages for every claim you make." * 2, "Installed for the test")
    set_role(app.assets, asset_id, Role(owns=("Reading",), notOwns=("Trading",)), "Installed for the test")
    return found


def test_the_first_tree_puts_every_agent_under_the_root_and_the_root_mounts_every_skill(app):
    adopt(app, "method-reversal", "skill", "Short-term reversal", {"instructions": "Use the negative five-day return as a reversal signal."})
    adopt(app, "skill-costs", "skill", "A-share costs", {"instructions": "Stamp duty is charged on sells only."})
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    assert tree.nodes[ROOT].mount_all and tree.nodes[BUILDER].parent == ROOT
    assert tree.nodes["agent-reader"].parent == ROOT and tree.nodes["agent-reader"].mounts == (), "skills are mounted when an agent is published or a skill placed"
    assert {item["id"] for item in mounted(app.assets, ROOT)} == {"method-reversal", "skill-costs"}, "the root mounts every adopted skill"
    assert mounted(app.assets, "agent-reader") == []


def test_a_user_edit_is_in_force_at_once_and_recall_follows_the_mounts(app):
    adopt(app, "method-reversal", "skill", "Short-term reversal", {"instructions": "Use the negative five-day return as a reversal signal."})
    adopt(app, "skill-costs", "skill", "A-share reversal costs", {"instructions": "Reversal turnover makes stamp duty matter."})
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    nodes = dict(tree.nodes)
    nodes[ROOT] = Node(mount_all=True, excluded=("skill-costs",))
    nodes["agent-reader"] = Node(parent=ROOT, mounts=("skill-costs",))
    edited = edit(app.assets, Tree(nodes=nodes), version, "Mount the cost note on the reader only")
    assert [item["ref"].split("@")[0] for item in app.assets.recall("reversal costs", ("method", "skill"), 5, frozenset(item["id"] for item in mounted(app.assets, ROOT)))] == ["method-reversal"]
    assert [item["ref"].split("@")[0] for item in app.assets.recall("reversal costs", ("method", "skill"), 5, frozenset(item["id"] for item in mounted(app.assets, "agent-reader")))] == ["skill-costs"]
    history = app.assets.history("organization")
    assert history["active"] == edited["version"] and history["versions"][0]["source"] == "user", "the history says the user made it"
    assert history["versions"][0]["reason"] == "Mount the cost note on the reader only", "and why"
    [reader] = [node for node in view(app.assets)["nodes"] if node["id"] == "agent-reader"]
    origin = next(item["origin"] for item in reader["mounts"] if item["id"] == "skill-costs")
    assert origin["by"] == "you" and origin["reason"] == "Mount the cost note on the reader only", "the agent says who put the skill on it and why"
    with pytest.raises(Refusal, match="asset_stale"):
        edit(app.assets, Tree(nodes=nodes), version, "A second tab with the old version")


def test_the_tree_refuses_cycles_unknown_agents_and_non_skill_mounts(app):
    agent(app, "agent-reader", "Report reader")
    agent(app, "agent-writer", "Report writer")
    tree, version = current(app.assets)
    with pytest.raises(ValueError, match="itself"):
        Tree(nodes={**tree.nodes, "agent-reader": Node(parent="agent-writer"), "agent-writer": Node(parent="agent-reader")})
    with pytest.raises(Refusal, match="organization_node"):
        edit(app.assets, Tree(nodes={**tree.nodes, "agent-ghost": Node(parent=ROOT)}), version, "Unknown")
    with pytest.raises(Refusal, match="organization_mount"):
        edit(app.assets, Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, mounts=("agent-writer",))}), version, "An agent is not a skill")
    with pytest.raises(ValueError, match="Only the root"):
        Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, mount_all=True)})


def test_mount_origin_tracks_reactivation_of_identical_content_and_rolls_back_atomically(app):
    adopt(app, "skill-costs", "skill", "Costs", {"instructions": "Check costs."})
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    mounted_tree = Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, mounts=("skill-costs",))})
    first = edit(app.assets, mounted_tree, version, "First mount")

    def origin():
        node = next(node for node in view(app.assets)["nodes"] if node["id"] == "agent-reader")
        return node["mounts"][0]["origin"]

    first_at = origin()["at"]
    for _ in range(2):
        removed = edit(app.assets, tree, first["version"], "Remove")
        restored = edit(app.assets, mounted_tree, removed["version"], "Restore")
        assert restored["version"] == first["version"], "content identity is reused"
        assert origin()["reason"] == "Restore" and origin()["at"] > first_at
        first_at = origin()["at"]
    removed = edit(app.assets, tree, first["version"], "Remove")
    app.assets.rollback("organization", first["version"], "Restore the organization")
    assert origin()["reason"] == "Restore the organization"
    before = app.store.events("operator")
    with pytest.raises(RuntimeError, match="abort outer operation"):
        with app.store.transaction():
            edit(app.assets, tree, first["version"], "Must not survive")
            raise RuntimeError("abort outer operation")
    assert current(app.assets)[1] == first["version"]
    assert app.store.events("operator") == before


def test_a_retired_agent_leaves_and_its_children_move_up(app):
    agent(app, "agent-reader", "Report reader")
    agent(app, "agent-helper", "Helper")
    tree, version = current(app.assets)
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-helper": Node(parent="agent-reader")}), version, "Helper works for the reader")
    app.assets.retire("agent-reader", "No longer needed")
    tree, _ = current(app.assets)
    assert "agent-reader" not in tree.nodes and tree.nodes["agent-helper"].parent == ROOT
    shown = view(app.assets)
    assert {node["id"] for node in shown["nodes"]} == {ROOT, BUILDER, "agent-helper"} and shown["nodes"][0]["name"] == "Research Assistant"


def test_the_organization_reaches_six_levels_below_the_research_assistant(app):
    keys = [f"agent-l{level}" for level in range(1, 8)]
    for key in keys:
        agent(app, key, key, capabilities=["delegate"])
    tree, version = current(app.assets)
    # Four levels: a coordinator, its lead, a reader under it and a helper under the reader.
    four = {**tree.nodes, **{key: Node(parent=keys[index - 1] if index else ROOT) for index, key in enumerate(keys[:4])}}
    edit(app.assets, Tree(nodes=four), version, "A deeper research line")
    shown = view(app.assets)
    assert shown["max_depth"] == 6 and next(node for node in shown["nodes"] if node["id"] == "agent-l4")["parent"] == "agent-l3"
    # Seven levels is past the limit, and the refusal changes nothing.
    tree, version = current(app.assets)
    seven = {**tree.nodes, **{key: Node(parent=keys[index - 1] if index else ROOT) for index, key in enumerate(keys)}}
    with pytest.raises(Refusal, match="organization_depth"):
        edit(app.assets, Tree(nodes=seven), version, "Too deep")
    assert current(app.assets)[1] == version


def test_exact_mounted_versions_survive_an_update_and_retirement(app):
    original = adopt(app, "skill-pages", "skill", "Page Evidence", {"instructions": "Original page checking method."})
    ref = f"skill-pages@{original['version']}"
    revised = AssetContent(kind="skill", name="Page Evidence", scope="Testing", content={"instructions": "New checking method."})
    app.assets.edit_by_user("skill-pages", revised, original["version"], "Updated for future work")
    assert cards(app.assets, [ref])[0]["ref"] == ref
    assert cards(app.assets, ["skill-pages"])[0]["ref"] != ref
    assert app.assets.recall("Original", ("skill",), ids=frozenset([ref]))[0]["ref"] == ref
    app.assets.retire("skill-pages", "Retire for future work")
    assert cards(app.assets, [ref])[0]["ref"] == ref
    assert app.assets.recall("Original", ("skill",), ids=frozenset([ref]))[0]["ref"] == ref


def test_a_retired_skill_taken_off_the_root_does_not_block_later_edits(app):
    adopt(app, "skill-costs", "skill", "A-share costs", {"instructions": "Stamp duty is charged on sells only."})
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    edited = edit(app.assets, Tree(nodes={**tree.nodes, ROOT: Node(mount_all=True, excluded=("skill-costs",))}), version, "Not on the root")
    app.assets.retire("skill-costs", "No longer needed")
    tree, version = current(app.assets)
    assert tree.nodes[ROOT].excluded == () and version == edited["version"]
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-reader": Node(parent=BUILDER)}), version, "A later edit still works")


def test_connectors_mount_per_agent_and_turn_their_tools_off_where_they_are_not(app):
    agent(app, "agent-reader", "Report reader")
    assert {item["id"] for item in node_view(app.assets, ROOT)["connectors"]} == {"simulated-market", "a-share-market", "ths-market", "web"}
    assert node_view(app.assets, "agent-reader")["tools_off"] == ["data.fetch", "data.prepare_example", "data.refresh", "web.read", "web.search"], "an agent without data capability starts with none"
    tree, version = current(app.assets)
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, connectors=("a-share-market",))}), version, "The reader may download market data")
    assert node_view(app.assets, "agent-reader")["tools_off"] == ["data.prepare_example", "web.read", "web.search"]
    with pytest.raises(ValueError, match="unknown connectors"):
        Tree(nodes={**tree.nodes, "agent-reader": Node(parent=ROOT, connectors=("bloomberg",))})


def test_the_user_sets_an_agents_model_as_a_new_version_and_can_return_it_to_the_default(app):
    agent(app, "agent-reader", "Report Reader")
    before = app.assets.active("agent-reader")["version"]
    chosen = {"provider": "codex", "modelId": "gpt-5-pro", "thinking": "high"}
    set_model(app.assets, "agent-reader", chosen)
    after = app.assets.active("agent-reader")
    assert after["version"] != before and after["asset"]["content"]["model"] == chosen
    assert app.assets.history("agent-reader")["versions"][0]["source"] == "user", "the history says the user made it"
    set_model(app.assets, "agent-reader", None)
    assert "model" not in app.assets.active("agent-reader")["asset"]["content"]
    adopt(app, "skill-x", "skill", "Some Skill", {"instructions": "Do x."})
    with pytest.raises(Refusal, match="agent_kind"):
        set_model(app.assets, "skill-x", chosen)


def test_routing_and_handoffs_say_how_agents_work_together_and_are_versioned_with_the_tree(app):
    agent(app, "agent-lead", "Review lead", capabilities=["delegate"])
    agent(app, "agent-reader", "Report reader")
    tree, version = current(app.assets)
    nodes = {
        **tree.nodes,
        ROOT: tree.nodes[ROOT].model_copy(update={"routing": "Hand report reading to the review lead."}),
        "agent-lead": tree.nodes["agent-lead"].model_copy(update={"routing": "Give each reader one report; ask for coverage."}),
        "agent-reader": tree.nodes["agent-reader"].model_copy(update={"parent": "agent-lead", "handoff": Handoff(brief="The report id and the pages to read.", returns="Each claim with its page, and how many claims were checked out of how many.")}),
    }
    edited = edit(app.assets, Tree(nodes=nodes), version, "Say how reading is handed and reported")
    lead = node_view(app.assets, "agent-lead")
    assert lead["version"] == edited["version"] and lead["hands_work"] and lead["routing"] == "Give each reader one report; ask for coverage."
    assert lead["role"] == {"owns": ["Reading"], "notOwns": ["Trading"]} and lead["in_structure"]
    assert lead["reports"] == [{"id": "agent-reader", "name": "Report reader", "role": {"owns": ["Reading"], "notOwns": ["Trading"]}, "handoff": {"brief": "The report id and the pages to read.", "returns": "Each claim with its page, and how many claims were checked out of how many."}}], "a dispatcher sees what each report owns and leaves to others"
    reader = node_view(app.assets, "agent-reader")
    assert not reader["hands_work"] and reader["routing"] == "" and reader["reports"] == []
    shown = {node["id"]: node for node in view(app.assets)["nodes"]}
    assert shown["agent-reader"]["handoff"]["returns"].startswith("Each claim")
    assert shown[ROOT]["routes"] and "routing" not in shown[ROOT], "the routing is the agents' to read; the product shows only that there is one"
    assert app.assets.history("organization")["versions"][0]["reason"] == "Say how reading is handed and reported"

    # Only an agent that hands work keeps routing; nothing hands work to the root; the text is bounded.
    with pytest.raises(Refusal, match="organization_routing"):
        edit(app.assets, Tree(nodes={**nodes, "agent-reader": nodes["agent-reader"].model_copy(update={"routing": "Delegate the hard parts."})}), edited["version"], "A reader has no one to hand work to")
    with pytest.raises(Refusal, match="organization_routing"):
        edit(app.assets, Tree(nodes={**nodes, BUILDER: Node(parent=ROOT, routing="Build carefully.")}), edited["version"], "Agent Builder hands no work")
    with pytest.raises(ValueError, match="no handoff leads to it"):
        Tree(nodes={**nodes, ROOT: nodes[ROOT].model_copy(update={"handoff": Handoff(brief="Anything")})})
    with pytest.raises(ValueError, match="handed no work"):
        Tree(nodes={**nodes, BUILDER: Node(parent=ROOT, handoff=Handoff(returns="An agent"))})
    with pytest.raises(ValueError, match="at most 2000"):
        Node(parent=ROOT, routing="x" * 2001)
    # A version stored before routing replaced rules reads its rules as routing.
    assert Node.model_validate({"parent": ROOT, "rules": "Hand costs to the checker."}).routing == "Hand costs to the checker."

    # A new version of the lead that no longer delegates drops its routing from the tree in force, so later edits work.
    content = app.assets.active("agent-lead")["asset"]["content"] | {"capabilities": []}
    app.assets.edit_by_user("agent-lead", AssetContent(kind="agent", name="Review lead", scope="Testing", content=content), app.assets.active("agent-lead")["version"], "No longer delegates")
    tree, version = current(app.assets)
    assert tree.nodes["agent-lead"].routing == "" and tree.nodes["agent-reader"].handoff is not None
    edit(app.assets, tree, version, "A later edit still works")


def test_an_agent_out_of_the_structure_keeps_its_node_and_no_one_hands_it_work(app):
    agent(app, "agent-lead", "Review lead", capabilities=["delegate"])
    agent(app, "agent-reader", "Report reader")
    agent(app, "agent-checker", "Data checker")
    tree, version = current(app.assets)
    nodes = {**tree.nodes, "agent-checker": tree.nodes["agent-checker"].model_copy(update={"parent": None, "mounts": ()})}
    edit(app.assets, Tree(nodes=nodes), version, "Take the checker out of the structure")
    tree, version = current(app.assets)
    assert tree.nodes["agent-checker"].parent is None and tree.nodes["agent-checker"].role == Role(owns=("Reading",), notOwns=("Trading",)), "it keeps its node and its role"
    checker = node_view(app.assets, "agent-checker")
    assert not checker["in_structure"] and checker["role"]["owns"] == ["Reading"], "the user can still talk to it: its node is there"
    assert "agent-checker" not in {item["id"] for item in node_view(app.assets, ROOT)["reports"]}, "no one hands it work"
    shown = [node["id"] for node in view(app.assets)["nodes"]]
    assert shown[-1] == "agent-checker" and not view(app.assets)["nodes"][-1]["in_structure"], "listed after the structure"
    with pytest.raises(ValueError, match="no handoff leads to it"):
        Tree(nodes={**tree.nodes, "agent-checker": tree.nodes["agent-checker"].model_copy(update={"handoff": Handoff(brief="x")})})
    with pytest.raises(ValueError, match="which is out of the structure"):
        Tree(nodes={**tree.nodes, "agent-reader": tree.nodes["agent-reader"].model_copy(update={"parent": "agent-checker"})})
    with pytest.raises(ValueError, match="Agent Builder stays in the structure"):
        Tree(nodes={**tree.nodes, BUILDER: Node()})
    with pytest.raises(ValueError, match="role is the platform's"):
        Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"role": Role(owns=("x",), notOwns=("y",))})})
    # A newly adopted agent still joins under the root; the one taken out stays out.
    agent(app, "agent-new", "New reader")
    tree, _ = current(app.assets)
    assert tree.nodes["agent-new"].parent == ROOT and tree.nodes["agent-checker"].parent is None
    # Bringing it back is an edit like any other.
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-checker": tree.nodes["agent-checker"].model_copy(update={"parent": "agent-lead"})}), current(app.assets)[1], "Bring the checker back under the lead")
    assert "agent-checker" in {item["id"] for item in node_view(app.assets, "agent-lead")["reports"]}


def test_a_platform_service_joins_outside_the_structure_and_stays_there(app):
    agent(app, "agent-planner", "Planner", capabilities=["read_research"])
    adopt(app, "skill-costs", "skill", "A-share costs", {"instructions": "Stamp duty is charged on sells only."})
    tree, version = current(app.assets)
    assert tree.nodes["agent-planner"].parent is None, "the Planner is no one's report"
    assert "agent-planner" not in {item["id"] for item in node_view(app.assets, ROOT)["reports"]}, "so no one hands it work"
    [shown] = [node for node in view(app.assets)["nodes"] if node["id"] == "agent-planner"]
    assert shown["serves"] and not shown["in_structure"] and not shown["built_in"]
    with pytest.raises(ValueError, match="serves every agent from outside the structure"):
        Tree(nodes={**tree.nodes, "agent-planner": Node(parent=ROOT)})
    with pytest.raises(ValueError, match="nothing mounted"):
        Tree(nodes={**tree.nodes, "agent-planner": Node(mounts=("skill-costs",))})


def _stored(app, asset_id, asset):
    """Write a version as an earlier release stored it, without today's checks."""
    from raqs.contracts import canonical, digest

    app.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (asset_id,))
    app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", (asset_id, digest(asset), canonical(asset), None, 1, 0.0))
    app.store.db.commit()


def test_one_migration_moves_roles_and_instructions_and_splits_rules_into_routing_and_playbooks(app):
    from raqs.organization import migrate

    agent(app, "agent-fees", "Fee Checker")
    # Stored as earlier releases kept them: a lead from before Playbooks, with its instructions and role in its
    # definition; a checker with its role there; the tree's rules.
    lead = {"kind": "agent", "name": "Review lead", "scope": "Testing", "content": {"role": {"owns": ["Leading reviews"], "notOwns": ["Trading"]}, "instructions": "Lead each review and keep its claims sourced.", "capabilities": ["delegate"], "card": {"summary": "Review lead", "tags": []}, "samples": ["a", "b"]}}
    _stored(app, "agent-lead", lead)
    fees = {"kind": "agent", "name": "Fee Checker", "scope": "Testing", "content": {"role": {"owns": ["Checking fees"], "notOwns": ["Pricing"]}, "capabilities": [], "card": {"summary": "Fee Checker", "tags": []}, "samples": ["a", "b"]}}
    _stored(app, "agent-fees", fees)
    tree, _ = current(app.assets)
    raw = {name: {**node.model_dump(mode="json"), "role": None} for name, node in tree.nodes.items()}
    for node in raw.values():
        node["rules"] = node.pop("routing")
    raw[ROOT]["rules"] = "Send cost questions to Fee Checker. Combine the answers yourself and say what was checked."
    raw["agent-lead"]["rules"] = "Ask the user before starting a study.\n成本问题交给 agent-fees。"
    _stored(app, "organization", {"kind": "organization", "name": "Agent organization", "scope": "Who hands work to whom", "content": {"nodes": raw}})

    done = migrate(app.assets)
    assert done == {"definitions": ["agent-fees", "agent-lead"], "rules": sorted([ROOT, "agent-lead"])}
    tree, _ = current(app.assets)
    assert tree.nodes[ROOT].routing == "Send cost questions to Fee Checker."
    assert tree.nodes["agent-lead"].routing == "成本问题交给 agent-fees。"
    assistant = app.assets.active("playbook-research-assistant")["asset"]["content"]["instructions"]
    assert assistant.endswith("- Combine the answers yourself and say what was checked."), "the rest is the Research Assistant's own practice"
    playbook = app.assets.active("playbook-agent-lead")["asset"]["content"]["instructions"]
    assert playbook.startswith("Lead each review and keep its claims sourced.") and playbook.endswith("- Ask the user before starting a study."), "its instructions, then what moved from its rules, in one Playbook"
    assert len(app.assets.history("playbook-agent-lead")["versions"]) == 1, "written once"
    assert tree.nodes["agent-lead"].role == Role(owns=("Leading reviews",), notOwns=("Trading",)) and tree.nodes["agent-fees"].role == Role(owns=("Checking fees",), notOwns=("Pricing",)), "roles are the nodes'"
    for agent_id in ("agent-lead", "agent-fees"):
        assert not {"instructions", "assets", "role"} & set(app.assets.active(agent_id)["asset"]["content"])
    assert "rules" not in app.assets.active("organization")["asset"]["content"]["nodes"][ROOT]
    assert app.assets.history("organization")["versions"][0]["source"] == "migration"
    assert migrate(app.assets) == {}, "running it again changes nothing"


def test_a_role_the_platform_ships_follows_the_platform_until_someone_else_changes_it(app):
    from raqs.organization import role_author

    shipped = Role(owns=("Running each round",), notOwns=("Trading",))
    newer = Role(owns=("Running each round of automatic research",), notOwns=("Trading",))
    # An agent the platform ships into a new workspace: no version of the organization yet, no role on its node.
    adopt(app, "agent-runner", "agent", "Round Runner", {"capabilities": [], "card": {"summary": "Round Runner", "tags": []}, "samples": ["a", "b"]})
    assert current(app.assets)[1] is None
    assert role_author(app.assets, "agent-runner") is None
    assert set_role(app.assets, "agent-runner", shipped, "Shipped", source="platform") and role_author(app.assets, "agent-runner") == "platform"
    assert set_role(app.assets, "agent-runner", newer, "Updated", source="platform"), "the platform's own role follows the platform"
    assert current(app.assets)[0].nodes["agent-runner"].role == newer
    yours = Role(owns=("Running rounds my way",), notOwns=("Trading",))
    set_role(app.assets, "agent-runner", yours, "Mine")
    assert role_author(app.assets, "agent-runner") == "user"
    assert set_role(app.assets, "agent-runner", shipped, "Again", source="platform") is None and current(app.assets)[0].nodes["agent-runner"].role == yours, "the user's role stands"


def test_dispatch_projection_surfaces_ungated_descendants_and_respects_gate_reports(app):
    from raqs.organization import take_back

    agent(app, "agent-lead", "Review lead", capabilities=["delegate"])
    agent(app, "agent-auditor", "Fee auditor")
    agent(app, "agent-planner", "Planner", capabilities=["read_research"])
    tree, version = current(app.assets)

    # 3-level tree: ROOT -> agent-lead (ungated) -> agent-auditor.
    handoff = Handoff(brief="Audit all fee rates.", returns="Checked fee table.")
    ungated_nodes = {
        **tree.nodes,
        "agent-auditor": tree.nodes["agent-auditor"].model_copy(update={"parent": "agent-lead", "handoff": handoff}),
    }
    ungated_tree = Tree(nodes=ungated_nodes)
    edited = edit(app.assets, ungated_tree, version, "Place auditor under review lead")

    root_view = node_view(app.assets, ROOT)
    assert [item["id"] for item in root_view["reports"]] == [BUILDER, "agent-lead"]
    assert root_view["gated"] == []
    by_id = {item["id"]: item for item in root_view["dispatchable"]}
    assert set(by_id) == {"agent-lead", "agent-auditor"}, "BUILDER and platform services are never dispatchable"
    assert by_id["agent-lead"] == {
        "id": "agent-lead",
        "name": "Review lead",
        "parent": ROOT,
        "depth": 1,
        "direct": True,
        "path": [ROOT, "agent-lead"],
        "role": {"owns": ["Reading"], "notOwns": ["Trading"]},
        "handoff": None,
        "hands_work": True,
        "gate_reports": False,
    }
    assert by_id["agent-auditor"] == {
        "id": "agent-auditor",
        "name": "Fee auditor",
        "parent": "agent-lead",
        "depth": 2,
        "direct": False,
        "path": [ROOT, "agent-lead", "agent-auditor"],
        "role": {"owns": ["Reading"], "notOwns": ["Trading"]},
        "handoff": {"brief": "Audit all fee rates.", "returns": "Checked fee table."},
        "hands_work": False,
        "gate_reports": False,
    }

    # Setting gate_reports=True on agent-lead keeps agent-lead dispatchable and moves agent-auditor into gated.
    gated_tree = Tree(nodes={**ungated_nodes, "agent-lead": ungated_nodes["agent-lead"].model_copy(update={"gate_reports": True})})
    gated_edit = edit(app.assets, gated_tree, edited["version"], "Gate auditor reports through review lead")
    root_gated = node_view(app.assets, ROOT)
    assert [item["id"] for item in root_gated["dispatchable"]] == ["agent-lead"]
    assert root_gated["dispatchable"][0]["gate_reports"] is True
    assert root_gated["gated"] == [{
        "id": "agent-auditor",
        "name": "Fee auditor",
        "parent": "agent-lead",
        "via": "agent-lead",
        "via_name": "Review lead",
        "path": [ROOT, "agent-lead", "agent-auditor"],
    }]
    shown = {node["id"]: node for node in view(app.assets)["nodes"]}
    assert shown["agent-lead"]["gate_reports"] is True and shown["agent-auditor"]["gate_reports"] is False

    # take_back cleanly reverts gate_reports while preserving unrelated later changes, and refuses if overwritten.
    with_note = Tree(nodes={**gated_tree.nodes, ROOT: gated_tree.nodes[ROOT].model_copy(update={"routing": "Route via lead when needed."})})
    after_note = edit(app.assets, with_note, gated_edit["version"], "Add root routing note")
    assert after_note["version"] != gated_edit["version"]
    take_back(app.assets, ungated_tree, gated_tree, "Revert report gate on review lead")
    reverted, reverted_version = current(app.assets)
    assert reverted.nodes["agent-lead"].gate_reports is False
    assert reverted.nodes[ROOT].routing == "Route via lead when needed."
    with pytest.raises(Refusal, match="change_overwritten"):
        take_back(app.assets, ungated_tree, gated_tree, "Cannot take back an already reverted report gate")

    # Nested 4-level tree: ROOT -> l1 (ungated) -> l2 (gated) -> l3 -> l4.
    for key, label, caps in (
        ("agent-l1", "Level 1 Lead", ["delegate"]),
        ("agent-l2", "Level 2 Manager", ["delegate"]),
        ("agent-l3", "Level 3 Specialist", ["delegate"]),
        ("agent-l4", "Level 4 Checker", []),
    ):
        agent(app, key, label, capabilities=caps)
    tree, version = current(app.assets)
    nested = Tree(nodes={
        **tree.nodes,
        "agent-l1": tree.nodes["agent-l1"].model_copy(update={"parent": ROOT, "gate_reports": False}),
        "agent-l2": tree.nodes["agent-l2"].model_copy(update={"parent": "agent-l1", "gate_reports": True}),
        "agent-l3": tree.nodes["agent-l3"].model_copy(update={"parent": "agent-l2"}),
        "agent-l4": tree.nodes["agent-l4"].model_copy(update={"parent": "agent-l3"}),
    })
    nested_edit = edit(app.assets, nested, version, "Set up four-level partially gated tree")

    root_nested = node_view(app.assets, ROOT)
    dispatch_by_id = {item["id"]: item for item in root_nested["dispatchable"]}
    assert "agent-l1" in dispatch_by_id and dispatch_by_id["agent-l1"]["depth"] == 1 and dispatch_by_id["agent-l1"]["direct"] is True
    assert "agent-l2" in dispatch_by_id and dispatch_by_id["agent-l2"]["depth"] == 2 and dispatch_by_id["agent-l2"]["direct"] is False
    assert "agent-l3" not in dispatch_by_id and "agent-l4" not in dispatch_by_id
    assert root_nested["gated"] == [
        {
            "id": "agent-l3",
            "name": "Level 3 Specialist",
            "parent": "agent-l2",
            "via": "agent-l2",
            "via_name": "Level 2 Manager",
            "path": [ROOT, "agent-l1", "agent-l2", "agent-l3"],
        },
        {
            "id": "agent-l4",
            "name": "Level 4 Checker",
            "parent": "agent-l3",
            "via": "agent-l2",
            "via_name": "Level 2 Manager",
            "path": [ROOT, "agent-l1", "agent-l2", "agent-l3", "agent-l4"],
        },
    ]

    # Non-ROOT node_view: ONLY direct children, never grandchildren, and gated is always empty.
    l1_view = node_view(app.assets, "agent-l1")
    assert [item["id"] for item in l1_view["dispatchable"]] == ["agent-l2"]
    assert l1_view["dispatchable"][0]["depth"] == 1 and l1_view["dispatchable"][0]["direct"] is True
    assert l1_view["dispatchable"][0]["path"] == ["agent-l1", "agent-l2"]
    assert l1_view["gated"] == []

    # Validation: ROOT cannot gate reports; non-delegating nodes and Agent Builder cannot gate reports.
    with pytest.raises(ValueError, match="root and cannot gate reports"):
        Tree(nodes={**nested.nodes, ROOT: nested.nodes[ROOT].model_copy(update={"gate_reports": True})})
    with pytest.raises(Refusal, match="organization_gate"):
        edit(app.assets, Tree(nodes={**nested.nodes, "agent-l4": nested.nodes["agent-l4"].model_copy(update={"gate_reports": True})}), nested_edit["version"], "Leaf cannot gate")
    with pytest.raises(Refusal, match="organization_gate"):
        edit(app.assets, Tree(nodes={**nested.nodes, BUILDER: nested.nodes[BUILDER].model_copy(update={"gate_reports": True})}), nested_edit["version"], "Builder cannot gate")

    # Dropping delegate capability from a gating node clears gate_reports in current() so later edits still succeed.
    l2_content = app.assets.active("agent-l2")["asset"]["content"] | {"capabilities": []}
    app.assets.edit_by_user("agent-l2", AssetContent(kind="agent", name="Level 2 Manager", scope="Testing", content=l2_content), app.assets.active("agent-l2")["version"], "Removed delegation")
    cleared_tree, cleared_version = current(app.assets)
    assert cleared_tree.nodes["agent-l2"].gate_reports is False
    edit(app.assets, cleared_tree, cleared_version, "Later edit succeeds after gate cleared")

