"""Memory on the asset plane (platform design §39.1): the UserCard and memory entries, each read where it belongs."""

import json
import time
from types import SimpleNamespace

import pytest

from raqs.app import App
from raqs.assets import LEGACY_MEMORY_KIND, USERCARD
from raqs.capabilities.workspace import read_asset
from raqs.contracts import Refusal, canonical, digest
from raqs.memory import MemoryEntry
from raqs.organization import ROOT
from raqs.projects import ProjectSpec
from raqs.work_facts import WorkFact


def save(app, scope, kind, text, owner="", **extra):
    return app.memory.save(MemoryEntry(scope=scope, owner=owner, kind=kind, text=text, **extra))


def texts(found):
    return [card["text"] for card in found["memories"]]


def test_upgrading_memory_kind_preserves_exact_history_read_scope_and_withdrawal(app):
    project = app.projects.create(ProjectSpec(name="Archived audit"))
    identity = "knowledge-archived-audit"
    body = {
        "kind": LEGACY_MEMORY_KIND,
        "name": "Accounting rule for archived audit",
        "scope": "Archived audit project",
        "content": {
            "text": "Use the broker's settlement dates in this reconciliation.",
            "type": "decision",
            "reader": {"scope": "project", "owner": project["id"]},
            "said": {"conversation": "archived", "entry": 42},
        },
    }
    old = digest(body)
    proposal = {"asset": body, "rationale": "Original settlement decision"}
    with app.store.transaction():
        app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", (identity, old, canonical(body), None, 1, 1))
        app.store.db.execute("INSERT INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)", ("proposal-original", "user", identity, None, canonical(proposal), "[]", "adopted", None, 1))
        app.store.db.execute("INSERT INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)", ("proposal-unreviewed", "user", identity, old, canonical(proposal), "[]", "draft", None, 2))
    previous_catalog = app.assets.trial([], {})
    scopes = [("project", project["id"])]
    previous = app.memory.read(identity, scopes, previous_catalog)
    app.work_facts.record([WorkFact(kind="read", root="old-root", user_conversation="42", conversation="42", node=ROOT, asset_id=identity, version=old)])
    migrated = App(app.store.root, app.settings)
    try:
        current = migrated.memory.read(identity, scopes)
        assert current["version"] != old
        assert current["content_digest"] == previous["content_digest"]
        assert migrated.memory.read(identity, scopes, previous_catalog)["version"] == old
        assert migrated.memory.search("broker settlement dates", scopes)[0]["version"] == current["version"]
        with pytest.raises(Refusal, match="memory_scope"):
            migrated.memory.read(identity, [("agent", ROOT)])
        with pytest.raises(Refusal, match="memory_access"):
            read_asset(SimpleNamespace(assets=migrated.assets), f"{identity}@{old}")
        history = migrated.assets.history(identity)
        assert [version["version"] for version in history["versions"]] == [current["version"], old]
        assert history["versions"][0]["parent"] == old
        assert history["versions"][1]["asset"] == {**body, "kind": "memory_entry"}
        fact = migrated.work_facts.matrix(["42"])["assets"][0]
        assert (fact["kind"], fact["version"]) == ("memory_entry", old)
        assert migrated.assets.proposal("proposal-unreviewed")["state"] == "superseded"
        assert migrated.assets.lineage(identity)["versions"][0]["version"] == old
        migrated.assets.migrate_memory_kind()
        assert migrated.assets.history(identity) == history

        migrated.memory.forget(identity, scopes)
        assert migrated.memory.search("broker settlement dates", scopes) == []
        assert any(item["id"] == identity for item in migrated.memory.withdrawn_entries(scopes))
        with pytest.raises(Refusal, match="memory_withdrawn"):
            migrated.rollback(identity, old, "Try to restore the pre-upgrade version")
    finally:
        migrated.close()


def test_scopes_stay_apart_and_recall_keeps_to_what_matters(app):
    line = app.projects.create(ProjectSpec(name="Momentum line"))
    other = app.projects.create(ProjectSpec(name="Value line"))
    save(app, "user", "preference", "Always report turnover alongside returns")
    save(app, "project", "decision", "Momentum does not work in this project; do not test it again", owner=line["id"])
    save(app, "project", "pitfall", "The value data before 2015 has gaps", owner=other["id"])
    save(app, "agent", "fact", "Broker PDFs from this desk put tables at the end", owner=ROOT)
    save(app, "organization", "fact", "A-share sell stamp duty was 10 bps before 2023-08-28", applies="A-share backtests")
    found = app.memory.recall("Try a 12-month momentum factor", [("user", ""), ("project", line["id"]), ("agent", ROOT)])
    shown = texts(found)
    assert shown[0] == "Always report turnover alongside returns", "the UserCard is read every turn"
    assert "Momentum does not work in this project; do not test it again" in shown, "the project's decision is pinned"
    assert not any("value data" in text for text in shown) and not any("value data" in line["headline"] for line in found["index"]), "another project's memory stays there"
    assert not any("Broker PDFs" in text for text in shown), "an unrelated entry is not shown in full"
    assert any("Broker PDFs" in line["headline"] for line in found["index"]), "it is listed in the index, to read on demand"
    assert any("stamp duty" in line["headline"] for line in found["index"]), "what holds for all research is read by every agent"
    outside = app.memory.recall("Try a 12-month momentum factor", [("user", ""), ("agent", ROOT)])
    assert "Momentum does not work in this project; do not test it again" not in texts(outside), "outside the project its decisions are not read"
    duty = app.memory.recall("stamp duty on A-share sells", [("agent", "agent-builder")])
    assert [card["applies"] for card in duty["memories"]] == ["A-share backtests"], "the entry is shown with where it holds"
    assert not any(card["scope"] == "user" for card in duty["memories"]), "a conversation that does not read the user scope gets no UserCard"


def test_the_usercard_holds_only_what_is_about_the_user_within_its_limits(app):
    with pytest.raises(Refusal, match="memory_kind"):
        save(app, "user", "decision", "Never test momentum again")
    with pytest.raises(Refusal, match="memory_kind"):
        save(app, "project", "preference", "Prefers charts", owner=app.projects.create(ProjectSpec(name="P"))["id"])
    with pytest.raises(Refusal, match="memory_scope"):
        save(app, "organization", "fact", "Owned by someone", owner=ROOT)
    lines = [save(app, "user", "fact", f"Fact {index} about the user's setup {'x' * 70}")["id"] for index in range(12)]
    with pytest.raises(Refusal, match="usercard_full"):
        save(app, "user", "fact", "A thirteenth line")
    with pytest.raises(Refusal, match="usercard_full"):
        for line in lines[:6]:
            save(app, "user", "fact", f"A long fact about the user {'y' * 260}", replaces=line)
    card = app.assets.active(USERCARD)
    assert len(card["asset"]["content"]["lines"]) == 12 and app.assets.lineage(USERCARD)["versions"][-1]["origin"]["kind"] == "user"


def test_replacing_and_withdrawing_keep_history_and_saving_twice_is_once(app):
    first = save(app, "user", "preference", "Use 5 bps commission")
    assert save(app, "user", "preference", "Use  5 bps commission")["unchanged"]
    second = save(app, "user", "preference", "Use 3 bps commission", replaces=first["id"])
    assert second["id"] == first["id"] and texts(app.memory.recall("commission", [("user", "")])) == ["Use 3 bps commission"]
    app.memory.forget(first["id"])
    assert texts(app.memory.recall("commission", [("user", "")])) == []
    with pytest.raises(Refusal, match="memory_missing"):
        app.memory.forget(first["id"])
    assert len(app.assets.history(USERCARD)["versions"]) == 3, "each change is a version of the card"

    entry = save(app, "agent", "fact", "Reports from this desk put tables at the end", owner=ROOT)
    assert save(app, "agent", "fact", "Reports from this desk put tables at the end", owner=ROOT)["unchanged"]
    newer = save(app, "agent", "fact", "Reports from this desk put tables in an appendix", owner=ROOT, replaces=entry["id"])
    assert newer["id"] == entry["id"] and len(app.assets.history(entry["id"])["versions"]) == 2
    with pytest.raises(Refusal, match="memory_scope"):
        save(app, "organization", "fact", "Moved to all research", replaces=entry["id"])
    with pytest.raises(Refusal, match="memory_scope"):
        app.memory.forget(entry["id"], [("user", ""), ("agent", "agent-builder")])
    app.memory.forget(entry["id"], [("agent", ROOT)])
    assert app.assets.history(entry["id"])["active"] is None, "withdrawn is retired, its versions kept"
    with pytest.raises(Refusal, match="memory_scope"):
        save(app, "project", "decision", "No project given")
    with pytest.raises(Refusal, match="memory_scope"):
        save(app, "agent", "fact", "No such agent", owner="agent-nobody")


def test_recall_keeps_to_its_budgets_and_reading_needs_the_scope(app):
    ids = [save(app, "agent", "fact", f"Fact {index} about momentum signals and their turnover, written at length. " * 4, owner=ROOT)["id"] for index in range(30)]
    found = app.memory.recall("momentum turnover", [("agent", ROOT)], budget=1500)
    full = [card for card in found["memories"] if card["scope"] != "user"]
    assert full and sum(len(card["text"]) + len(card["applies"]) + 40 for card in full) <= 1500
    assert found["index"] and sum(len(line["headline"]) + 30 for line in found["index"]) <= 600
    assert {card["id"] for card in full}.isdisjoint(line["id"] for line in found["index"]), "an entry is shown in full or listed, not both"
    assert all(len(line["headline"]) <= 120 for line in found["index"])
    read = app.memory.read(ids[-1], [("agent", ROOT)])
    assert read["text"].startswith("Fact 29") and read["version"]
    with pytest.raises(Refusal, match="memory_scope"):
        app.memory.read(ids[-1], [("agent", "agent-builder")])


def test_the_earlier_memory_table_moves_onto_the_asset_plane_once(app):
    project = app.projects.create(ProjectSpec(name="Reversal line"))
    app.store.db.executescript("""
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
      source TEXT NOT NULL, created REAL NOT NULL, superseded_by TEXT, superseded REAL);
    """)
    rows = [
        ("mem-aaaaaaaaaa", "user", "", "preference", "Always report turnover", {"conversation": "c1"}, None),
        ("mem-bbbbbbbbbb", "user", "", "pitfall", "Data before 2005 is unreliable", {"conversation": "c1"}, None),
        ("mem-cccccccccc", "project", project["id"], "decision", "Momentum is ruled out here", {"conversation": "c2"}, None),
        ("mem-dddddddddd", "agent", ROOT, "fact", "Tables are at the end of these reports", {}, None),
        ("mem-eeeeeeeeee", "user", "", "preference", "Use 5 bps", {}, "mem-ffffffffff"),
    ]
    for index, (key, scope, owner, kind, text, source, superseded) in enumerate(rows):
        app.store.db.execute("INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,NULL)", (key, scope, owner, kind, text, json.dumps(source), time.time() + index, superseded))
    app.store.db.commit()
    assert app.memory.migrate() == 4, "withdrawn and replaced entries stay behind"
    assert app.memory.migrate() == 0, "running it again changes nothing"
    assert [line["text"] for line in app.memory.card()["lines"]] == ["Always report turnover"]
    pitfall = app.memory.read("memory-bbbbbbbbbb", [])
    assert pitfall["scope"] == "organization", "a pitfall saved about the user holds for all research"
    decision = app.memory.read("memory-cccccccccc", [("project", project["id"])])
    assert decision["kind"] == "decision" and decision["text"] == "Momentum is ruled out here"
    assert app.assets.lineage("memory-dddddddddd")["versions"][0]["origin"]["kind"] == "migration"
    assert app.assets.lineage(USERCARD)["versions"][0]["origin"]["kind"] == "migration"


def _agent(app, asset_id, name, capabilities=()):
    from raqs.contracts import AssetContent
    from raqs.organization import Role, set_role

    app.assets.seed(asset_id, AssetContent(kind="agent", name=name, scope="Testing", content={"capabilities": list(capabilities), "card": {"summary": name, "tags": []}, "samples": ["a", "b"]}))
    app.assets.write_playbook(asset_id, name, "Read reports carefully and cite pages for every claim you make." * 2, "Installed for the test")
    set_role(app.assets, asset_id, Role(owns=("Reading",), notOwns=("Trading",)), "Installed for the test")


def _place(app, **parents):
    from raqs.organization import Tree, current, edit

    tree, version = current(app.assets)
    nodes = {**tree.nodes, **{name: tree.nodes[name].model_copy(update={"parent": parent}) for name, parent in parents.items()}}
    return edit(app.assets, Tree(nodes=nodes), version, "Arrange the test organization")


def _events(app, kind):
    return [dict(row) for row in app.store.db.execute("SELECT kind, entry, detail FROM memory_events WHERE kind=? ORDER BY id", (kind,))]


POINT = "Check that SSE 50 membership is point-in-time before using its history"


def test_a_groups_entries_are_read_by_the_agent_and_everyone_under_it_now_and_later(app):
    _agent(app, "agent-lead", "Factor Lead", ["delegate"])
    _agent(app, "agent-reader", "Report Reader")
    _agent(app, "agent-checker", "Data Checker")
    _place(app, **{"agent-reader": "agent-lead"})
    saved = save(app, "subtree", "pitfall", POINT, owner="agent-lead")
    reads = lambda node: POINT in texts(app.memory.recall("SSE 50 membership history", [("agent", node)]))  # noqa: E731
    assert reads("agent-lead") and reads("agent-reader"), "the lead and those under it read their group's entry"
    assert not reads("agent-checker") and not reads(ROOT), "a sibling and the agent above do not"
    with pytest.raises(Refusal, match="not one this conversation reads"):
        app.memory.read(saved["id"], [("agent", "agent-checker")])
    assert app.memory.read(saved["id"], [("agent", "agent-reader")])["owner"] == "agent-lead"
    # A member added later reads it too.
    _agent(app, "agent-new", "New Reader")
    _place(app, **{"agent-new": "agent-lead"})
    assert reads("agent-new")
    with pytest.raises(Refusal, match="group is everyone"):
        save(app, "subtree", "fact", "Everyone reads this", owner=ROOT)
    assert [json.loads(event["detail"]) for event in _events(app, "saved") if event["entry"] == saved["id"]] == [{"scope": "subtree", "owner": "agent-lead"}], "the Maintainer hears of it"


def test_when_an_agent_leaves_the_structure_its_groups_entries_fall_back_to_the_group_above(app):
    from raqs.organization import Tree, current, edit

    _agent(app, "agent-lead", "Factor Lead", ["delegate"])
    _agent(app, "agent-sub", "Momentum Lead", ["delegate"])
    _agent(app, "agent-reader", "Report Reader")
    _place(app, **{"agent-sub": "agent-lead", "agent-reader": "agent-sub"})
    inner = save(app, "subtree", "pitfall", POINT, owner="agent-sub")
    outer = save(app, "subtree", "decision", "Compare signals only on the same rebalancing days", owner="agent-lead")
    # Moving a group keeps it: its readers follow the structure.
    _place(app, **{"agent-sub": ROOT})
    assert app.memory.read(inner["id"], [("agent", "agent-reader")])["owner"] == "agent-sub"
    _place(app, **{"agent-sub": "agent-lead"})
    # Retiring the sub-lead: its reader moves up to the lead, and its group's entry falls back to the lead's group.
    app.assets.retire("agent-sub", "Not needed now")
    moved = app.memory.read(inner["id"], [("agent", "agent-reader")])
    assert moved["owner"] == "agent-lead" and moved["scope"] == "subtree", "the nearest group still there"
    assert moved["applies"] == "The work of Factor Lead's group", "its default reach is said again"
    history = app.assets.history(inner["id"])
    assert history["versions"][0]["source"] == "platform" and "falls back" in history["versions"][0]["reason"]
    # Taking the lead out of the structure: its group's entries fall back to all research.
    tree, version = current(app.assets)
    nodes = {**tree.nodes, "agent-lead": tree.nodes["agent-lead"].model_copy(update={"parent": None}), "agent-reader": tree.nodes["agent-reader"].model_copy(update={"parent": ROOT})}
    edit(app.assets, Tree(nodes=nodes), version, "Take the lead out")
    for entry in (inner, outer):
        assert app.memory.read(entry["id"], [("agent", "agent-reader")])["scope"] == "organization"
    assert {event["entry"] for event in _events(app, "fell_back")} == {inner["id"], outer["id"]}, "each fallback goes to the Maintainer"


def test_the_maintainer_widens_merges_and_narrows_only_on_the_platforms_evidence_and_each_change_can_be_taken_back(app):
    _agent(app, "agent-lead", "Factor Lead", ["delegate"])
    _agent(app, "agent-reader", "Report Reader")
    _agent(app, "agent-second", "Second Reader")
    _agent(app, "agent-checker", "Data Checker")
    _place(app, **{"agent-reader": "agent-lead", "agent-second": "agent-lead"})
    mine = save(app, "agent", "lesson", POINT, owner="agent-reader")
    # One agent's lesson is not evidence enough for its group.
    with pytest.raises(Refusal, match="at least two agents of that group; the evidence shows 1"):
        app.memory.rescope(mine["id"], "subtree", "agent-lead", "Readers need it", [])
    # A second reader under the same lead holds the same point: the group may read it, and no further without more.
    theirs = save(app, "agent", "lesson", "Membership must be point-in-time before SSE 50 history is used", owner="agent-second")
    assert [row["id"] for row in app.memory.similar(mine["id"])] == [theirs["id"]], "the same point held by another agent is found"
    with pytest.raises(Refusal, match="two top-level groups"):
        app.memory.rescope(mine["id"], "organization", "", "Everyone needs it", [theirs["id"]])
    with pytest.raises(Refusal, match="not a memory entry"):
        app.memory.rescope(mine["id"], "subtree", "agent-lead", "Readers need it", ["the reader said so"])
    merged = app.memory.merge(
        [mine["id"], theirs["id"]],
        "subtree",
        "agent-lead",
        POINT,
        "Two readers of the lead's group hold the same point",
        expected_versions={mine["id"]: mine["version"], theirs["id"]: theirs["version"]},
    )
    reads = lambda node: POINT in texts(app.memory.recall("SSE 50 membership history", [("agent", node)]))  # noqa: E731
    assert reads("agent-lead") and reads("agent-reader") and reads("agent-second") and not reads("agent-checker")
    kept = app.memory.read(mine["id"], [("agent", "agent-lead")])
    assert kept["owner"] == "agent-lead" and app.assets.history(mine["id"])["versions"][0]["source"] == "maintainer"
    assert [source["entry"] for source in next(row for row in app.memory.all_entries() if row["id"] == mine["id"])["sources"]] == [mine["id"], theirs["id"]], "every source kept"
    with pytest.raises(Refusal, match="memory_missing"):
        app.memory.read(theirs["id"], [("agent", "agent-second")])
    # A narrowing stays inside the current readers; the UserCard is the user's alone.
    with pytest.raises(Refusal, match="UserCard"):
        app.memory.rescope(mine["id"], "user", "", "About the user", [])
    narrowed = app.memory.rescope(mine["id"], "agent", "agent-reader", "Only the first reader works on SSE 50 history now", [])
    assert narrowed["kind"] == "narrow" and not reads("agent-second")
    # Taking back is whole and in order: the narrowing first, then the merge restores both entries as they were.
    with pytest.raises(Refusal, match="changed after this change"):
        app.memory.take_back(merged["change"], "Wrong merge")
    app.memory.take_back(narrowed["change"], "Keep the group")
    app.memory.take_back(merged["change"], "Wrong merge")
    assert app.memory.read(mine["id"], [("agent", "agent-reader")])["owner"] == "agent-reader"
    assert app.memory.read(theirs["id"], [("agent", "agent-second")])["text"].startswith("Membership must be")
    assert [change["kind"] for change in app.memory.changes()] == ["narrow", "merge"] and all(change["taken_back"] for change in app.memory.changes())
    assert [item["headline"] for item in app.memory.changes()[1]["entries"]] == [POINT, "Membership must be point-in-time before SSE 50 history is used"], "each entry reads as it was before the change"


def test_a_conflict_is_marked_on_both_entries_and_shown_where_they_are_read(app):
    _agent(app, "agent-lead", "Factor Lead", ["delegate"])
    _agent(app, "agent-reader", "Report Reader")
    _place(app, **{"agent-reader": "agent-lead"})
    wide = save(app, "organization", "fact", "SSE 50 history before 2025 has monthly membership")
    narrow = save(app, "subtree", "fact", "SSE 50 history before 2025 has daily membership in the desk's dataset", owner="agent-lead")
    app.memory.mark_conflict(narrow["id"], wide["id"], "Monthly or daily membership before 2025")
    found = app.memory.recall("SSE 50 membership history before 2025", [("agent", "agent-reader")])
    marked = {card["id"]: card.get("conflict") for card in found["memories"]}
    assert marked[narrow["id"]]["with"] == wide["id"] and marked[wide["id"]]["with"] == narrow["id"]
    assert [event["kind"] for event in app.memory.events()] == ["saved"], "the group's entry was queued when saved; the organization's was not"
    app.memory.handle([event["id"] for event in app.memory.events()], "Marked the conflict; the group's entry stands for its readers")
    assert app.memory.events() == []


def test_learning_can_list_the_entries_that_bear_on_a_request_but_an_agent_could_not_read(app):
    _agent(app, "agent-lead", "Factor Lead", ["delegate"])
    _agent(app, "agent-reader", "Report Reader")
    _agent(app, "agent-checker", "Data Checker")
    _place(app, **{"agent-reader": "agent-lead"})
    theirs = save(app, "agent", "lesson", POINT, owner="agent-checker")
    group = save(app, "subtree", "pitfall", "SSE 50 history before 2025 has monthly membership", owner="agent-lead")
    save(app, "agent", "lesson", "Broker PDFs put tables at the end", owner="agent-checker")
    found = app.memory.unreadable("Compare momentum on SSE 50 history using point-in-time membership", "agent-reader")
    assert [row["id"] for row in found] == [theirs["id"]], "the checker's lesson bears on it and the reader cannot read it; its group's entry it can, and the unrelated one does not bear on it"
    assert group["id"] not in [row["id"] for row in app.memory.unreadable("SSE 50 membership history", "agent-reader")]



def test_a_method_entry_holds_for_all_research_names_no_agent_and_is_read_only_where_work_is_handed_on(app):
    # Platform design §55: how a kind of work is split, handed along or checked back, in terms of roles.
    method = "When a comparison uses index members: check point-in-time membership with the member that owns data checks before any study, and hand the coverage note along with the study."
    saved = save(app, "organization", "method", method)
    with pytest.raises(Refusal, match="method_scope"):
        save(app, "agent", "method", "When a report is read: split it by section.", owner=ROOT)
    with pytest.raises(Refusal, match="method_names_agent.*Research Assistant"):
        save(app, "organization", "method", "When a report is read: the Research Assistant splits it by section.")
    scopes = [("organization", "")]
    plain = app.memory.recall("compare two index members after costs", scopes)
    assert all(item["id"] != saved["id"] for item in plain["memories"]) and all(item["id"] != saved["id"] for item in plain["index"]), "a turn that does not hand work on never sees it"
    handing = app.memory.recall("compare two index members after costs", scopes, methods=True)
    assert [item["id"] for item in handing["methods"]] == [saved["id"]] and handing["methods"][0]["version"]
    unrelated = app.memory.recall("plot yesterday's prices", scopes, methods=True)
    assert not unrelated["methods"] and [item["id"] for item in unrelated["method_index"]] == [saved["id"]], "an index line otherwise"


def test_searching_memory_finds_what_a_text_is_about_within_the_scopes_read_and_methods_only_where_work_is_handed_on(app):
    # Platform design §63.2: an agent looks its memory up mid-work, as recall scores, as index lines it reads in full.
    about = save(app, "organization", "pitfall", "SSE 50 point-in-time membership before 2015 is missing from the index data.")
    save(app, "organization", "fact", "Broker reports put their tables at the end.")
    hidden = save(app, "agent", "fact", "Point-in-time membership checks are mine to run.", owner="agent-builder")
    method = save(app, "organization", "method", "When a comparison uses index members: check point-in-time membership with the member that owns data checks first.")
    scopes = [("user", ""), ("agent", ROOT)]
    found = app.memory.search("point-in-time membership", scopes)
    ids = [line["id"] for line in found]
    assert ids[0] == about["id"] and found[0]["headline"] and found[0]["version"]
    assert hidden["id"] not in ids, "an entry outside the scopes read is never found"
    assert method["id"] not in ids, "a method entry only for a turn that hands work on"
    assert method["id"] in [line["id"] for line in app.memory.search("point-in-time membership", scopes, methods=True)]
    assert app.memory.search("yesterday's weather", scopes) == []
    assert len(app.memory.search("membership tables reports", scopes, limit=1)) == 1


def test_a_dry_run_of_each_maintainer_change_checks_as_the_change_does_and_writes_nothing(app):
    # Platform design §61.7: the Memory Maintainer in shadow runs every check, refusals included, and changes nothing.
    first = save(app, "agent", "lesson", "Broker reports put their tables at the end.", owner=ROOT)
    second = save(app, "agent", "lesson", "Tables in broker reports come at the end.", owner=ROOT)
    before = {row["id"]: row["version"] for row in app.memory.all_entries()}
    with pytest.raises(Refusal, match="memory_evidence"):
        app.memory.rescope(first["id"], "organization", "", "Everyone should read it", [], dry_run=True)
    with pytest.raises(Refusal, match="memory_reason"):
        app.memory.retire_entry(first["id"], " ", [], dry_run=True)
    checked = [
        app.memory.retire_entry(first["id"], "Only finished work", [first["id"]], dry_run=True),
        app.memory.merge([first["id"], second["id"]], "agent", ROOT, "Broker reports put their tables at the end.", "Same point", dry_run=True),
        app.memory.mark_conflict(first["id"], second["id"], "They disagree on where", dry_run=True),
    ]
    assert [(item["kind"], item["change"], item["dry_run"]) for item in checked] == [("retire", None, True), ("merge", None, True), ("conflict", None, True)]
    assert [entry["id"] for entry in checked[1]["entries"]] == [first["id"], second["id"]] and all(entry["after"] is None for entry in checked[1]["entries"])
    assert {row["id"]: row["version"] for row in app.memory.all_entries()} == before, "no entry changed"
    assert app.memory.changes() == [], "no change was recorded"
