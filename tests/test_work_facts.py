"""Work facts: each kept once, counted by root request, and read back as the host's facts beside captured work."""

from raqs.work_facts import WorkFact


def fact(kind, root="7/turn-1", conversation="7", node="research-assistant", **extra):
    return WorkFact(kind=kind, root=root, user_conversation="7", conversation=conversation, node=node, **extra)


def test_unknown_and_unjudged_work_prevents_a_transfer_suggestion(app):
    facts = app.work_facts
    for index in range(3):
        root = f"7/{index}"
        facts.record([fact("read", root=root, asset_id="skill-check", version="v1")])
        facts.judge(root, ["7"], [{"asset_id": "skill-check", "version": "v1", "verdict": "effective", "reasons": "Observed helpful"}])
    assert facts.of_asset("skill-check", "v1")["may_try_elsewhere"]
    facts.record([fact("read", root="7/missing", asset_id="skill-check", version="v1")])
    missing = facts.of_asset("skill-check", "v1")
    assert missing["observations"]["unjudged"] == 1 and not missing["may_try_elsewhere"]
    facts.judge("7/missing", ["7"], [{"asset_id": "skill-check", "version": "v1", "verdict": "unknown", "reasons": "The outcome does not establish an effect"}])
    unknown = facts.of_asset("skill-check", "v1")
    assert unknown["observations"]["unjudged"] == 0 and unknown["observations"]["unknown"] == 1
    assert not unknown["may_try_elsewhere"]


def test_facts_are_kept_once_and_counted_by_the_requests_they_served(app):
    facts = app.work_facts
    listed = fact("listed", asset_id="skill-costs", version="v1", detail={"relevant": True})
    assert facts.record([listed, listed, fact("read", asset_id="skill-costs", version="v1", detail={"part": "SKILL.md"})]) == 2, "the catalog shown on every step of a turn is one fact"
    assert facts.record([listed]) == 0, "a retried write adds nothing"
    facts.record([fact("listed", root="7/turn-2", asset_id="skill-costs", version="v1"), fact("listed", root="7/turn-2", asset_id="skill-costs", version="v2")])
    assert facts.of_asset("skill-costs", "v1")["roots"] == {"loaded": 0, "listed": 2, "read": 1}, "two turns showed version 1, one read it"
    assert facts.of_asset("skill-costs")["roots"]["listed"] == 2 and facts.of_asset("skill-costs", "v2")["roots"]["listed"] == 1
    assert facts.of_asset("skill-costs", "v1")["recent_roots"][0] == "7/turn-2"


def test_captured_work_reads_its_facts_per_node_and_its_handoffs(app):
    facts = app.work_facts
    facts.record([
        fact("loaded", asset_id="agent-reader", version="a1", node="agent-reader", conversation="9", agent_version="a1"),
        fact("listed", asset_id="skill-pages", version="s1", node="agent-reader", conversation="9", detail={"relevant": True, "mount_sources": ["direct", "plugin-research-kit"]}),
        fact("dispatched", asset_id="organization", version="o3", detail={"unit": "u1", "unit_conversation": "9", "to": "agent-reader", "agent_version": "a1"}),
        fact("returned", conversation="7", detail={"unit": "u1", "unit_conversation": "9", "status": "done"}),
        fact("read", asset_id="skill-other", version="x1", conversation="12"),
    ])
    alone = facts.matrix(["9"])
    assert [item["kind"] for item in alone["handoffs"]] == ["dispatched", "returned"], "the unit captured alone keeps the handoff into it and back"
    assert [item["asset"] for item in alone["assets"]] == ["agent-reader", "skill-pages"]
    matrix = facts.matrix(["7", "9"])
    assert [(item["node"], item["asset"], item["loaded"], item["listed"], item["read"], item["relevant"]) for item in matrix["assets"]] == [
        ("agent-reader", "agent-reader", 1, 0, 0, 0),
        ("agent-reader", "skill-pages", 0, 1, 0, 1),
    ], "the reader had its instructions loaded and was shown the page skill, which it never read"
    assert "mount_sources" not in matrix["assets"][0]
    assert matrix["assets"][1]["mount_sources"] == {"listed": ["direct", "plugin-research-kit"]}
    assert [(item["kind"], item["detail"]["unit"], item["version"]) for item in matrix["handoffs"]] == [("dispatched", "u1", "o3"), ("returned", "u1", None)], "handed over under organization version o3"
    assert all(item["asset"] != "skill-other" for item in matrix["assets"]), "only the conversations the capture covers"
    assert facts.matrix([]) == {"assets": [], "handoffs": [], "misses": [], "limits": matrix["limits"]}


def test_configuration_and_refusals_do_not_count_as_use(app):
    facts = app.work_facts
    facts.record([
        fact("configured", asset_id="skill-unshown", version="s1", detail={"mount_sources": ["direct"]}),
        fact("refused", detail={"tool": "skill_read", "requested": "skill-elsewhere", "reason": "skill_not_mounted"}),
        fact("called", version="connector-v1", detail={"connector": "mcp-policy", "status": "returned", "tool": "fetch"}),
    ])
    matrix = facts.matrix(["7"], "7/turn-1")
    [entry] = matrix["assets"]
    assert entry["configured"] == 1 and entry["listed"] == entry["read"] == 0
    assert [access["kind"] for access in matrix["access"]] == ["refused", "called"]
    result = facts.judge("7/turn-1", ["7"], [{"asset_id": "skill-unshown", "version": "s1", "verdict": "effective"}])
    assert result["kept"] == 0
    assert result["refused"][0]["why"] == "it was never read or loaded in this work"


def test_an_agents_record_counts_requests_once_whatever_its_copies_and_its_work_units_and_says_how_they_came_back(app):
    facts = app.work_facts
    now = __import__("time").time()
    turn = "7/turn-1"
    # The Research Assistant works on one turn and hands two studies to copies of itself and a review to the reviewer.
    facts.record([
        fact("loaded", root=turn, asset_id="research-assistant", version="r1"),
        fact("dispatched", root=turn, detail={"unit": "u1", "unit_conversation": "8", "to": "research-assistant", "mode": "research"}),
        fact("dispatched", root=turn, detail={"unit": "u2", "unit_conversation": "9", "to": "research-assistant", "mode": "research"}),
        fact("dispatched", root=turn, detail={"unit": "u3", "unit_conversation": "10", "to": "agent-reviewer", "mode": "agent", "agent_version": "v2"}),
        fact("returned", root=turn, detail={"unit": "u1", "unit_conversation": "8", "status": "done"}),
        fact("returned", root=turn, detail={"unit": "u2", "unit_conversation": "9", "status": "blocked"}),
        fact("loaded", root="7/turn-2", node="agent-reviewer", conversation="11", asset_id="agent-reviewer", version="v2", agent_version="v2"),
        fact("dispatched", root="7/turn-2", detail={"unit": "u4", "unit_conversation": "12", "to": "agent-reviewer", "mode": "agent", "agent_version": "v2"}),
        fact("returned", root="7/turn-2", detail={"unit": "u4", "unit_conversation": "12", "status": "failed"}),
        fact("dispatched", root="7/turn-3", detail={"unit": "u5", "unit_conversation": "13", "to": "agent-reviewer", "mode": "agent"}),
        fact("returned", root="7/turn-3", detail={"unit": "u5", "unit_conversation": "13", "status": "waiting_input"}),
    ])
    record = facts.activity(14, now=now)
    assistant, reviewer = record["nodes"]["research-assistant"], record["nodes"]["agent-reviewer"]
    assert assistant["requests"] == 3 and assistant["outcomes"] == {"done": 1, "partial": 1, "ended": 0}, "two copies in one turn are one request; their results both count; handing work out is taking part"
    assert assistant["units"] == 2, "the two copies are two work units handed to it"
    assert reviewer["requests"] == 3 and reviewer["units"] == 3 and reviewer["outcomes"] == {"done": 0, "partial": 0, "ended": 1}, "a question back is not an end"
    assert reviewer["working"] == 2, "handed work with nothing back yet, and work waiting on a question, are under way"
    assert reviewer["versions"] == {"v2": 2} and len(record["days"]) == 14 and sum(reviewer["daily"]) == 3 and sum(reviewer["daily_units"]) == 3
    later = facts.activity(14, now=now + 7 * 3600)
    assert later["nodes"]["agent-reviewer"]["working"] == 0, "silence older than the working window is not called working"
    assert facts.activity(1, now=now + 3 * 86400)["nodes"] == {}, "only the days asked for"


def test_cx_ra_x3_key_and_resume_unit_conversation_identity_and_monotone_runs(app):
    """CX-RA-X3-KEY & CX-RA-X3-RESUME:
    - Same local unit names (u1/u2) in distinct parent conversations under the same root MUST stay distinct (5 running -> 3 running -> 0).
    - Legacy rows lacking unit_conversation stay isolated per parent conversation.
    - Follow-up continuation (`run` monotone) transitions done -> working -> done without inflating total `units` or letting a stale older-run return overwrite newer progress.
    """
    facts = app.work_facts
    now = __import__("time").time()
    root = "2/turn-1"

    # 1. Nested tree under ONE root: parent(conv 2) dispatches u1(team=conv 10) & u2(coord=conv 20);
    #    team(conv 10) dispatches u1(memberA=conv 11) & u2(memberB=conv 12); coord(conv 20) dispatches u1(reader=conv 21).
    facts.record([
        fact("dispatched", root=root, conversation="2", detail={"unit": "u1", "unit_conversation": "10", "to": "research-assistant", "run": 100}),
        fact("dispatched", root=root, conversation="2", detail={"unit": "u2", "unit_conversation": "20", "to": "research-assistant", "run": 101}),
        fact("dispatched", root=root, conversation="10", detail={"unit": "u1", "unit_conversation": "11", "to": "research-assistant", "run": 102}),
        fact("dispatched", root=root, conversation="10", detail={"unit": "u2", "unit_conversation": "12", "to": "research-assistant", "run": 103}),
        fact("dispatched", root=root, conversation="20", detail={"unit": "u1", "unit_conversation": "21", "to": "research-assistant", "run": 104}),
    ])
    ra = facts.activity(14, now=now)["nodes"]["research-assistant"]
    assert ra["units"] == 5 and ra["working"] == 5 and ra["outcomes"] == {"done": 0, "partial": 0, "ended": 0}

    # Discard ONLY coordinator(conv 20) & its reader(conv 21): team(10) + memberA(11) + memberB(12) MUST remain working=3!
    facts.record([
        fact("returned", root=root, conversation="2", detail={"unit": "u2", "unit_conversation": "20", "status": "discarded", "run": 101}),
        fact("returned", root=root, conversation="20", detail={"unit": "u1", "unit_conversation": "21", "status": "stopped", "run": 104}),
    ])
    ra2 = facts.activity(14, now=now)["nodes"]["research-assistant"]
    assert ra2["units"] == 5 and ra2["working"] == 3 and ra2["outcomes"] == {"done": 0, "partial": 0, "ended": 2}

    # Cancel remaining team branch -> working=0, ended=5
    facts.record([
        fact("returned", root=root, conversation="10", detail={"unit": "u1", "unit_conversation": "11", "status": "stopped", "run": 102}),
        fact("returned", root=root, conversation="10", detail={"unit": "u2", "unit_conversation": "12", "status": "stopped", "run": 103}),
        fact("returned", root=root, conversation="2", detail={"unit": "u1", "unit_conversation": "10", "status": "stopped", "run": 100}),
    ])
    ra3 = facts.activity(14, now=now)["nodes"]["research-assistant"]
    assert ra3["units"] == 5 and ra3["working"] == 0 and ra3["outcomes"] == {"done": 0, "partial": 0, "ended": 5}

    # 2. Follow-up continuation on completed agent-reader unit (conv 50): done -> continued working=1 (still units=1!) -> stale run=200 ignored -> done!
    facts.record([
        fact("dispatched", root="5/turn-1", conversation="5", detail={"unit": "u1", "unit_conversation": "50", "to": "agent-reader", "run": 200}),
        fact("returned", root="5/turn-1", conversation="5", detail={"unit": "u1", "unit_conversation": "50", "status": "done", "run": 200}),
    ])
    r1 = facts.activity(14, now=now)["nodes"]["agent-reader"]
    assert r1["units"] == 1 and r1["working"] == 0 and r1["outcomes"]["done"] == 1

    facts.record([
        fact("dispatched", root="5/turn-2", conversation="5", detail={"unit": "u1", "unit_conversation": "50", "to": "agent-reader", "run": 250, "continued": True}),
    ])
    r2 = facts.activity(14, now=now)["nodes"]["agent-reader"]
    assert r2["units"] == 1 and r2["working"] == 1 and r2["outcomes"]["done"] == 0

    # Stale older-run return (run=200) arriving late MUST NOT overwrite active run=250!
    facts.record([
        fact("returned", root="5/turn-1", conversation="5", detail={"unit": "u1", "unit_conversation": "50", "status": "stopped", "run": 200}),
    ])
    r2_stale = facts.activity(14, now=now)["nodes"]["agent-reader"]
    assert r2_stale["units"] == 1 and r2_stale["working"] == 1 and r2_stale["outcomes"]["done"] == 0

    facts.record([
        fact("returned", root="5/turn-2", conversation="5", detail={"unit": "u1", "unit_conversation": "50", "status": "done", "run": 250}),
    ])
    r3 = facts.activity(14, now=now)["nodes"]["agent-reader"]
    assert r3["units"] == 1 and r3["working"] == 0 and r3["outcomes"]["done"] == 1

    # 3. Legacy rows lacking unit_conversation stay isolated across distinct parent conversations under the same root
    facts.record([
        fact("dispatched", root="9/turn-1", conversation="9", detail={"unit": "u1", "to": "legacy-agent"}),
        fact("dispatched", root="9/turn-1", conversation="99", detail={"unit": "u1", "to": "legacy-agent"}),
        fact("returned", root="9/turn-1", conversation="99", detail={"unit": "u1", "status": "done"}),
    ])
    leg = facts.activity(14, now=now)["nodes"]["legacy-agent"]
    assert leg["units"] == 2 and leg["working"] == 1 and leg["outcomes"]["done"] == 1

    # 4. Cross-DB numeric unit_conversation / run reuse stays isolated when unit_uid is present
    facts.record([
        fact("dispatched", root="1/db-a", conversation="1", detail={"unit": "u1", "unit_conversation": "2", "unit_uid": "uid-db-a", "to": "cross-db-agent", "run": 6}),
        fact("returned", root="1/db-a", conversation="1", detail={"unit": "u1", "unit_conversation": "2", "unit_uid": "uid-db-a", "status": "stopped", "run": 6}),
        fact("dispatched", root="1/db-b", conversation="1", detail={"unit": "u1", "unit_conversation": "2", "unit_uid": "uid-db-b", "to": "cross-db-agent", "run": 1}),
    ])
    cdb = facts.activity(14, now=now)["nodes"]["cross-db-agent"]
    assert cdb["units"] == 2 and cdb["working"] == 1 and cdb["outcomes"]["ended"] == 1


def test_a_platform_service_that_served_a_request_took_part_in_it(app):
    facts = app.work_facts
    now = __import__("time").time()
    # The Planner made the Research Assistant's plan in one request; what it read is recorded at the assistant's site.
    facts.record([
        fact("loaded", root="7/turn-1", asset_id="playbook-agent-planner", version="p1", detail={"service": "agent-planner"}),
        fact("loaded", root="7/turn-1", asset_id="organization", version="o1", detail={"routing": False, "handoffs": 0, "service": "agent-planner"}),
        fact("loaded", root="7/turn-2", asset_id="research-assistant", version="r1"),
    ])
    nodes = facts.activity(14, now=now)["nodes"]
    assert nodes["agent-planner"]["requests"] == 1 and nodes["agent-planner"]["units"] == 0, "the one request it planned for"
    assert nodes["research-assistant"]["requests"] == 2


def test_a_look_up_that_served_nothing_is_kept_once_read_with_its_work_and_listed_by_age(app):
    facts = app.work_facts
    miss = fact("missed", detail={"tool": "find", "query": "export a factor tear sheet to PDF", "kinds": ["tool", "skill", "agent"]})
    assert facts.record([miss, miss]) == 1, "the same look-up in one turn is one miss"
    facts.record([fact("read", asset_id="skill-costs", version="v1")])
    matrix = facts.matrix(["7"])
    assert matrix["misses"] == [{"node": "research-assistant", "conversation": "7", "tool": "find", "query": "export a factor tear sheet to PDF", "kinds": ["tool", "skill", "agent"]}]
    assert [entry["asset"] for entry in matrix["assets"]] == ["skill-costs"], "a miss counts toward no asset"
    listed = facts.misses(14)
    assert listed[0]["key"] == facts.misses(14)[0]["key"], "a stable fact key survives repeated reads and admission retries"
    assert [(item["query"], item["root"], item["user_conversation"]) for item in listed] == [("export a factor tear sheet to PDF", "7/turn-1", "7")]
    assert facts.misses(14, now=listed[0]["at"] + 15 * 86400) == [], "older than the window"
    assert app.work_facts.activity()["nodes"]["research-assistant"]["requests"] == 1


def test_what_else_the_user_stated_that_reached_the_same_agent_is_named_with_how_it_reached_it(app):
    """§214.2: a learned change that shared its work with what the user stated was not seen to work alone."""
    from raqs.contracts import AssetContent

    def entry(asset_id, text, said):
        content = {"text": text, "type": "decision", "reader": {"scope": "organization", "owner": ""}, **({"said": {"conversation": "7", "call": "c1"}} if said else {})}
        return app.assets.seed(asset_id, AssetContent.model_validate({"kind": "memory_entry", "name": text, "scope": "Cost reviews", "content": content}))["version"]

    stated = entry("memory-stated", "Every cost review ends with per-side rates.", True)
    learned = entry("memory-learned", "Reviews state the window of every comparison.", False)
    shown = entry("memory-shown", "Cost reviews quote the broker's minimum.", True)
    facts = app.work_facts
    use = dict(asset_id="playbook-agent-reviewer", version="p2")
    facts.record([
        fact("loaded", node="agent-reviewer", **use),
        fact("loaded", node="agent-reviewer", asset_id="usercard", version="u1"),
        fact("read", node="agent-reviewer", asset_id="memory-stated", version=stated),
        fact("read", node="agent-reviewer", asset_id="memory-learned", version=learned),
        fact("listed", node="agent-reviewer", asset_id="memory-shown", version=shown),
        fact("read", node="research-assistant", asset_id="memory-stated", version=stated),
        fact("loaded", root="7/turn-2", node="agent-reviewer", **use),
        fact("read", root="7/turn-2", node="agent-reviewer", asset_id="memory-stated", version=stated, detail={"handed": True}),
    ])
    carriers = {item["asset_id"]: item for item in facts.of_asset("playbook-agent-reviewer", "p2")["carriers"]}
    assert set(carriers) == {"usercard", "memory-stated"}, "what the user stated and the same agent used; not a learned entry, not one only listed"
    assert {key: carriers["memory-stated"][key] for key in ("read", "handed", "roots")} == {"read": 2, "handed": 1, "roots": 2}, "another agent's read is not this agent's"
    assert (carriers["usercard"]["loaded"], carriers["usercard"]["roots"]) == (1, 1)
    assert facts.of_asset("playbook-agent-reviewer", "p1")["carriers"] == [], "another version served no work"


def test_matrix_resolves_authoritative_asset_kinds_from_assets_table(app):
    """WorkFacts.matrix() attaches the stored authoritative kind per (asset_id, version), falling back to id or None."""
    from raqs.contracts import AssetContent
    from raqs.organization import ROOT, current, edit

    skill_v1 = app.assets.seed(
        "skill-costs",
        AssetContent(kind="skill", name="Costs", scope="Testing", content={"instructions": "Check stamp duty."}),
    )["version"]
    playbook_v1 = app.assets.write_playbook(
        "agent-reviewer",
        "Reviewer",
        "Review every cited claim carefully against its primary source.",
        "Seeded for test",
    )["version"]
    entry_v1 = app.assets.seed(
        "memory-costs",
        AssetContent(
            kind="memory_entry",
            name="Stamp duty rule",
            scope="A-share cost checks",
            content={"text": "Stamp duty applies on sells only.", "type": "fact", "reader": {"scope": "organization", "owner": ""}},
        ),
    )["version"]
    tree, org_parent = current(app.assets)
    org_v1 = edit(
        app.assets,
        tree.model_copy(update={"nodes": {**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"routing": "Keep cost checks grounded."})}}),
        org_parent,
        "Seed organization version for work facts test",
    )["version"]

    # Upgrade legacy "method" stored as "skill" via edit_by_user so exact (id, version) vs fallback can both be checked.
    app.assets.edit_by_user(
        "skill-costs",
        AssetContent(kind="skill", name="Costs", scope="Testing", content={"instructions": "Check stamp duty and fees."}),
        skill_v1,
        "Updated skill package",
    )

    # Store a historical legacy "method" version alongside an active "skill" version under the same asset id
    # to verify exact (asset_id, version) resolution takes priority over the active-version fallback.
    from raqs.contracts import canonical, digest

    legacy_body = {"kind": "method", "name": "Legacy Costs", "scope": "Testing", "content": {"instructions": "Legacy cost check."}}
    legacy_v = digest(legacy_body)
    app.store.db.execute(
        "INSERT INTO assets VALUES(?,?,?,?,?,?)",
        ("skill-legacy", legacy_v, canonical(legacy_body), None, 0, 1.0),
    )
    # Also store a distinct-kind historical row under the same asset id to verify exact (asset_id, version)
    # resolution takes priority over the active-version fallback.
    distinct_body = {"kind": "memory_entry", "name": "Legacy Note", "scope": "Testing", "content": {"text": "Historical note."}}
    distinct_v = digest(distinct_body)
    app.store.db.execute(
        "INSERT INTO assets VALUES(?,?,?,?,?,?)",
        ("skill-legacy", distinct_v, canonical(distinct_body), None, 0, 0.5),
    )
    app.store.db.commit()
    active_legacy_v = app.assets.edit_by_user(
        "skill-legacy",
        AssetContent(kind="skill", name="Legacy Costs", scope="Testing", content={"instructions": "Migrated skill package."}),
        None,
        "Migrated to skill package",
    )["version"]

    facts = app.work_facts
    facts.record([
        fact("loaded", asset_id="playbook-agent-reviewer", version=playbook_v1, node="agent-reviewer", conversation="20"),
        fact("read", asset_id="skill-costs", version=skill_v1, node="agent-reviewer", conversation="20"),
        fact("listed", asset_id="skill-costs", version=None, node="agent-reviewer", conversation="20"),
        fact("read", asset_id="skill-legacy", version=legacy_v, node="agent-reviewer", conversation="20"),
        fact("read", asset_id="skill-legacy", version=distinct_v, node="agent-reviewer", conversation="20"),
        fact("read", asset_id="skill-legacy", version=active_legacy_v, node="agent-reviewer", conversation="20"),
        fact("read", asset_id="skill-legacy", version="stale-unmatched", node="agent-reviewer", conversation="20"),
        fact("read", asset_id="memory-costs", version=entry_v1, node="agent-reviewer", conversation="20"),
        fact("loaded", asset_id="organization", version=org_v1, node="research-assistant", conversation="20"),
        fact("read", asset_id="skill-absent", version="missing-v1", node="research-assistant", conversation="20"),
        fact("loaded", asset_id=None, version=None, node="research-assistant", conversation="20"),
    ])

    by_key = {(item["asset"], item["version"]): item["kind"] for item in facts.matrix(["20"])["assets"]}
    assert by_key[("playbook-agent-reviewer", playbook_v1)] == "playbook"
    assert by_key[("skill-costs", skill_v1)] == "skill", "as_skill normalized seeded method to skill on storage"
    assert by_key[("skill-costs", None)] == "skill", "version-less fact falls back to the stored asset id"
    assert by_key[("skill-legacy", legacy_v)] == "skill", "retired historical method normalizes to canonical skill on read"
    assert by_key[("skill-legacy", distinct_v)] == "memory_entry", "exact historical (id, version) takes priority over active-version fallback"
    assert by_key[("skill-legacy", active_legacy_v)] == "skill"
    assert by_key[("skill-legacy", "stale-unmatched")] == "skill", "unmatched version falls back to active row's kind"
    assert by_key[("memory-costs", entry_v1)] == "memory_entry"
    assert by_key[("organization", org_v1)] == "organization"
    assert by_key[("skill-absent", "missing-v1")] is None
    assert by_key[(None, None)] is None

