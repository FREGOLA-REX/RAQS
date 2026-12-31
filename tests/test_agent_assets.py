"""Agents share the asset lifecycle: a build proposes, an independent review receipts the exact candidate, the user
adopts, rolls back and retires; studies never bind an agent; recall ranks the assets a text is about."""

import pytest
from conftest import create

from raqs.contracts import AssetContent, Refusal, digest

INSTRUCTIONS = (
    "You read broker reports section by section and turn every claim into a testable hypothesis with its page, "
    "the data it needs and the result that would refute it."
)


def agent(name="Report reader", **extra):
    return AssetContent(
        kind="agent",
        name=name,
        scope="Reads broker reports into testable hypotheses with page citations.",
        content={
            "capabilities": ["research"],
            "card": {"summary": "Reads broker reports into testable hypotheses.", "tags": ["reports"]},
            "samples": ["Read the uploaded report.", "Which claims can be tested on daily data?"],
            **extra,
        },
    )


def method(app, asset_id="method-ic", name="IC-weighted composition", instructions="Weight factors by trailing IC; refit monthly."):
    return app.assets.seed(asset_id, AssetContent(kind="skill", name=name, scope="factor composition", content={"instructions": instructions}))


def adopt(app, proposal, passed=True):
    ref = app.assets.record_review(proposal["proposal_id"], "judge codex/gpt-5-pro", [{"task": "sample", "passed": passed, "reasons": "checked"}], passed)
    return app.assets.decide(proposal["proposal_id"], ref, approve=True)


def playbook(app, node="agent-x"):
    found = app.assets.catalog("playbook")
    return next((item["asset"]["content"]["instructions"] for item in found if item["id"] == f"playbook-{node}"), None)


def test_an_agent_definition_is_checked_and_lists_no_skills(app):
    bound = method(app)
    with pytest.raises(Refusal, match="asset_content"):
        app.assets.propose_build("build-1", "agent-x", agent(instructions=INSTRUCTIONS), {"brief": {}}, "Build", parent_version=None)
    with pytest.raises(Refusal, match="asset_binding"):
        app.assets.propose_build("build-1", "agent-x", agent(assets=[f"method-ic@{bound['version']}"]), {"brief": {}}, "Build", parent_version=None)
    with pytest.raises(Refusal, match="playbook_build"):
        app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None, playbook=" ")
    proposal = app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {"deliverable": "hypotheses"}}, "Build", parent_version=None, playbook=INSTRUCTIONS)
    assert proposal["state"] == "draft" and proposal["candidate_version"] == digest(agent())
    assert app.assets.proposal(proposal["proposal_id"])["task_id"] == "build-1"
    assert playbook(app) is None, "nothing is in force before the user adopts it"


def test_a_build_is_adopted_on_a_passing_review_then_improved_rolled_back_and_retired(app):
    first = app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None, playbook=INSTRUCTIONS)
    failed = app.assets.record_review(first["proposal_id"], "judge", [{"task": "sample", "passed": False}], False)
    with pytest.raises(Refusal, match="review_failed"):
        app.assets.decide(first["proposal_id"], failed, approve=True)
    v1 = adopt(app, first)["version"]
    assert [item["id"] for item in app.assets.catalog("agent")] == ["agent-x"]
    assert app.assets.catalog("method") == []
    assert playbook(app) == INSTRUCTIONS, "adopting the definition sets the build's instructions as its Playbook"
    assert app.assets.lineage("playbook-agent-x")["versions"][0]["origin"] == {"kind": "build", "ref": "build-1"}

    improved = agent(name="Report reader v2")
    with pytest.raises(Refusal, match="asset_stale"):
        app.assets.propose_build("build-2", "agent-x", improved, {"brief": {}}, "Improve", parent_version=None, playbook=INSTRUCTIONS + " Quote the source sentence.")
    second = app.assets.propose_build("build-2", "agent-x", improved, {"brief": {}}, "Improve", parent_version=v1, playbook=INSTRUCTIONS + " Quote the source sentence.")
    v2 = adopt(app, second)["version"]
    history = app.assets.history("agent-x")
    assert history["active"] == v2 and [item["version"] for item in history["versions"]] == [v2, v1]
    assert playbook(app).endswith("Quote the source sentence.") and len(app.assets.history("playbook-agent-x")["versions"]) == 2

    app.assets.rollback("agent-x", v1, "The new version quoted too much")
    assert app.assets.history("agent-x")["active"] == v1
    app.assets.retire("agent-x", "No longer needed")
    assert app.assets.catalog("agent") == [] and app.assets.history("agent-x")["active"] is None
    assert playbook(app) is None, "a retired agent's Playbook leaves use with it"
    app.assets.rollback("agent-x", v2, "Needed again")
    assert app.assets.catalog("agent")[0]["version"] == v2
    assert playbook(app).endswith("Quote the source sentence."), "and comes back with it"


def test_a_definition_from_before_playbooks_moves_its_instructions_skills_and_role_once(app):
    import json
    import time

    from raqs.organization import Role, current, migrate

    skill = method(app)
    role = {"owns": ["Reading reports"], "notOwns": ["Trading"]}
    old = {"kind": "agent", "name": "Old reader", "scope": "Reads", "content": {**agent().content, "role": role, "instructions": INSTRUCTIONS, "assets": [f"method-ic@{skill['version']}"]}}
    app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("agent-old", digest(old), json.dumps(old, sort_keys=True, separators=(",", ":"), ensure_ascii=False), None, 1, time.time()))
    app.store.db.commit()
    assert app.assets.active("agent-old")["version"] == digest(old), "the fixture is a stored version from before"
    assert migrate(app.assets)["definitions"] == ["agent-old"]
    assert migrate(app.assets) == {}, "running it again changes nothing"
    definition = app.assets.active("agent-old")["asset"]["content"]
    assert not {"instructions", "assets", "role"} & set(definition), "the definition says who the agent is and what it may do"
    assert playbook(app, "agent-old") == INSTRUCTIONS, "word for word"
    node = current(app.assets)[0].nodes["agent-old"]
    assert node.mounts == ("method-ic",) and node.role == Role(owns=("Reading reports",), notOwns=("Trading",)), "its listed skills and its role are its node's"
    assert {item["origin"]["kind"] for item in app.assets.lineage("playbook-agent-old")["versions"]} == {"migration"}
    assert len(app.assets.history("agent-old")["versions"]) == 2, "the definition is written once"

    app.assets.write_playbook("agent-old", "Old reader", "Different instructions for the test of rolling back.", "Changed")
    app.assets.rollback("agent-old", digest(old), "Back to the original")
    assert not {"instructions", "assets", "role"} & set(app.assets.active("agent-old")["asset"]["content"]), "an earlier definition comes back without what moved"
    assert current(app.assets)[0].nodes["agent-old"].role.owns == ("Reading reports",), "the node keeps its role"
    assert playbook(app, "agent-old") == INSTRUCTIONS, "its instructions come back as the Playbook"


def test_a_build_brings_the_agents_role_which_adoption_puts_on_its_node(app):
    from raqs.organization import Role, current

    role = {"owns": ["Read reports and extract hypotheses"], "notOwns": ["Running backtests"]}
    with pytest.raises(Refusal, match="role_build"):
        app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None, playbook=INSTRUCTIONS, role={"owns": []})
    first = app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None, playbook=INSTRUCTIONS, role=role)
    review = app.assets.record_review(first["proposal_id"], "judge", [{"task": "sample", "passed": True}], True)
    version = app.decide(first["proposal_id"], review, True)["version"]
    assert current(app.assets)[0].nodes["agent-x"].role == Role(owns=("Read reports and extract hypotheses",), notOwns=("Running backtests",))
    with pytest.raises(Refusal, match="asset_unchanged"):
        app.assets.propose_build("build-2", "agent-x", agent(), {"brief": {}}, "Again", parent_version=version, playbook=INSTRUCTIONS, role=role)
    # A new role alone is an improvement: the definition and the Playbook stay.
    wider = {**role, "owns": [*role["owns"], "Summarizing a report's claims"]}
    second = app.assets.propose_build("build-2", "agent-x", agent(), {"brief": {}}, "Wider", parent_version=version, playbook=INSTRUCTIONS, role=wider)
    app.decide(second["proposal_id"], app.assets.record_review(second["proposal_id"], "judge", [{"task": "sample", "passed": True}], True), True)
    assert current(app.assets)[0].nodes["agent-x"].role.owns[-1] == "Summarizing a report's claims"


def test_a_new_member_is_placed_under_the_agent_whose_work_it_takes_with_what_the_user_grants(app):
    """Platform design §49.13: a new member goes under one agent that hands work, reads skills that agent reads and asks
    for nothing that agent may not do; the user may grant fewer capabilities, which adopts the narrower candidate on
    their receipt. member.propose in a learning study authorizes it (test_learning_layers); this is the asset plane."""
    from raqs.organization import current

    method(app)
    adopt(app, app.assets.propose_build("build-lead", "agent-lead", agent("Factor lead", capabilities=["delegate", "read_research", "research"]), {"brief": {}}, "Build", parent_version=None, playbook=INSTRUCTIONS))
    from raqs.organization import edit

    tree, version = current(app.assets)
    edit(app.assets, tree.model_copy(update={"nodes": {**tree.nodes, "agent-lead": tree.nodes["agent-lead"].model_copy(update={"mounts": ("method-ic",)})}}), version, "The lead reads the IC method")
    role = {"owns": ["Checking a factor's rank IC before it is used"], "notOwns": ["Building strategies"]}
    evidence = app.store.put({"note": "the learning study's evidence"}, kind="evidence_projection", task_id="study-member")
    placement = {"nodes": ["agent-lead"], "mounts": ["method-ic"], "reason": "Factor lead handed this check out without the IC method's horizon"}

    def member(capabilities=("read_research", "research"), where=placement):
        return app.assets.propose("study-member", "agent-ic", agent("IC checker", capabilities=list(capabilities)), [evidence], "A missing member", parent_version=None, playbook=INSTRUCTIONS, role=role, placement=where)

    with pytest.raises(Refusal, match="member_capabilities"):
        member(("files", "research"))
    with pytest.raises(Refusal, match="member_place"):
        member(where={**placement, "nodes": ["agent-builder"]})
    method(app, "method-other", "Other method")
    with pytest.raises(Refusal, match="member_place.*not skills Factor lead reads"):
        member(where={**placement, "mounts": ["method-other"]})
    proposal = member()
    listed = next(item for item in app.assets.proposals() if item["id"] == proposal["proposal_id"])
    assert (listed["placement"], listed["playbook"], listed["role"]) == (placement, INSTRUCTIONS, role)
    review = app.assets.record_review(proposal["proposal_id"], "independent reviewer", [{"aspect": "role", "verdict": "pass", "reasons": "Distinct from the roster"}], True)
    with pytest.raises(Refusal, match="decision_grant"):
        app.decide(proposal["proposal_id"], review, True, grant=("files",))
    app.decide(proposal["proposal_id"], review, True, grant=("research",))
    node = current(app.assets)[0].nodes["agent-ic"]
    assert (node.parent, node.mounts, node.role.owns) == ("agent-lead", ("method-ic",), tuple(role["owns"]))
    assert app.assets.active("agent-ic")["asset"]["content"]["capabilities"] == ["research"]
    assert playbook(app, "agent-ic") == INSTRUCTIONS
    assert [item["id"] for item in app.assets.proposals("superseded")] == [proposal["proposal_id"]]
    adopted = next(item for item in app.assets.proposals("adopted") if item["asset_id"] == "agent-ic")
    assert adopted["reviews"][-1]["reviewer"] == "the user" and adopted["source"] == "study-member"


def test_a_study_never_binds_an_agent(app, research_request):
    proposal = app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None)
    adopt(app, proposal)
    with pytest.raises(Refusal, match="asset_binding"):
        create(app, research_request.model_copy(update={"asset_ids": ("agent-x",)}))


def test_recall_ranks_the_assets_a_text_is_about_and_returns_cards(app):
    method(app)
    method(app, "method-reversal", "短期反转因子构造", "用过去五日收益的相反数作为反转信号，并控制换手率。")
    app.assets.seed("skill-costs", AssetContent(kind="skill", name="A-share trading costs", scope="execution", content={"instructions": "Stamp duty applies on sells."}))
    adopt(app, app.assets.propose_build("build-1", "agent-x", agent(), {"brief": {}}, "Build", parent_version=None, playbook=INSTRUCTIONS))

    ranked = app.assets.recall("How should I combine factors with IC weights?", ("method", "skill", "strategy"))
    assert [item["name"] for item in ranked][:1] == ["IC-weighted composition"]
    assert ranked[0]["ref"].startswith("method-ic@") and ranked[0]["summary"] == "Weight factors by trailing IC; refit monthly."
    assert [item["name"] for item in app.assets.recall("想研究一下反转因子在高换手股票上的表现", ("method", "skill"))] == ["短期反转因子构造"]
    assert app.assets.recall("report reader", ("method", "skill", "strategy")) == []
    assert app.assets.recall("", ("method",)) == []
