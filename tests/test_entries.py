"""Entries of a Playbook, a routing or a handoff, and taking one adopted change back (platform design §44.4)."""

import pytest
from test_learning_layers import _joint_pair

from raqs import entries
from raqs.contracts import Refusal
from raqs.organization import ROOT, Tree, current, edit

TEXT = "Read reports carefully.\n\nCite the page of every claim.\n \n  Say what you did not read.  "


def test_edits_change_only_the_entries_they_name():
    assert entries.split(TEXT) == ["Read reports carefully.", "Cite the page of every claim.", "Say what you did not read."]
    edited = entries.apply(
        TEXT,
        [
            {"op": "add", "after": 0, "text": "Answer the question first."},
            {"op": "revise", "entry": 2, "text": "Cite the page and section of every claim."},
            {"op": "delete", "entry": 3},
            {"op": "add", "after": 3, "text": "Name what you left out."},
        ],
        1000,
        "the Playbook",
    )
    assert edited == "Answer the question first.\n\nRead reports carefully.\n\nCite the page and section of every claim.\n\nName what you left out."
    for edits, message in (
        ([{"op": "revise", "entry": 4, "text": "x"}], "has entries 1 to 3"),
        ([{"op": "add", "after": 4, "text": "x"}], "it has 3"),
        # A stray entry beside a valid after is named, not read as a wrong position (G2-direct on r43).
        ([{"op": "add", "entry": 1, "after": 1, "text": "x"}], "placed by after alone.*leave out entry"),
        ([{"op": "delete", "entry": 1}, {"op": "revise", "entry": 1, "text": "x"}], "named twice"),
        ([{"op": "add", "after": 1, "text": "One point.\n\nAnother point."}], "one paragraph"),
        ([{"op": "revise", "entry": 1, "text": " Read reports carefully. "}], "already says"),
        ([{"op": "add", "after": 3, "text": "Read reports carefully."}], "already has the entry"),
        ([{"op": "add", "after": 3, "text": "x" * 1000}], "over its 1000"),
        ([{"op": "delete", "entry": 1, "text": "x"}], "takes no text"),
        ([{"op": "move", "entry": 1}], "An edit of the Playbook is"),
        ("Rewrite it all.", "a list of edits"),
        ([], "a list of edits"),
    ):
        with pytest.raises(Refusal, match=message):
            entries.apply(TEXT, edits, 1000, "the Playbook")
    assert entries.apply("", [{"op": "add", "after": 0, "text": "Answer first."}], 100, "it") == "Answer first.", "a first Playbook is its added entries"


def test_a_change_is_taken_back_on_the_version_in_use_while_what_it_wrote_is_there():
    first = "Read reports carefully.\n\nCite the page of every claim."
    adopted = entries.apply(first, [{"op": "revise", "entry": 1, "text": "Read whole reports carefully."}, {"op": "add", "after": 2, "text": "Answer first."}], 4000, "it")
    later = entries.apply(adopted, [{"op": "add", "after": 3, "text": "Say what you did not read."}], 4000, "it")
    assert [change["op"] for change in entries.changes(first, adopted)] == ["revise", "add"]
    assert entries.take_back(later, first, adopted, "it") == "Read reports carefully.\n\nCite the page of every claim.\n\nSay what you did not read.", "the later entry stays"
    assert entries.take_back(adopted, first, adopted, "it") == first
    rewritten = entries.apply(later, [{"op": "revise", "entry": 3, "text": "Answer the question first."}], 4000, "it")
    with pytest.raises(Refusal, match='change_overwritten.*"Answer first\\."'):
        entries.take_back(rewritten, first, adopted, "it")
    # A deleted entry comes back after the one that preceded it, ahead of what was added there since.
    removed = entries.apply("A.\n\nB.\n\nC.", [{"op": "delete", "entry": 2}], 100, "it")
    since = entries.apply(removed, [{"op": "add", "after": 1, "text": "D."}], 100, "it")
    assert entries.take_back(since, "A.\n\nB.\n\nC.", removed, "it") == "A.\n\nB.\n\nD.\n\nC."
    assert entries.take_back("C.", "A.\n\nB.\n\nC.", "C.", "it") == "A.\n\nB.\n\nC.", "a first entry goes back first, the one after it after it"


def _adopt(app, *proposals):
    reviews = [app.assets.record_review(key, "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True) for key in proposals]
    app.decide_together([{"proposal_id": key, "review_ref": review} for key, review in zip(proposals, reviews, strict=True)])


def test_a_joint_pair_is_taken_back_together_and_the_users_later_changes_stay(app):
    playbook, member, group = _joint_pair(app)
    _adopt(app, member["proposal_id"], group["proposal_id"])
    learned = app.assets.active("playbook-agent-reader")["asset"]["content"]["instructions"]
    assert learned == "Read reports carefully and cite pages for every claim you make.\n\nHand back how many claims you checked out of how many."
    # The user's own changes after the adoption: a line of the Playbook and the Research Assistant's routing.
    app.assets.write_playbook("agent-reader", "Report reader", learned + "\n\nKeep answers short.", "The user's own line")
    tree, version = current(app.assets)
    assert tree.nodes["agent-reader"].handoff.returns == "How many claims you checked out of how many."
    edit(app.assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"routing": "Send cost questions to the reader."})}), version, "The user's routing")
    assert app.take_back(member["proposal_id"], "The answers got longer, not better") == ["playbook-agent-reader", "organization"]
    assert app.assets.active("playbook-agent-reader")["asset"]["content"]["instructions"] == "Read reports carefully and cite pages for every claim you make.\n\nKeep answers short."
    tree = current(app.assets)[0]
    assert tree.nodes["agent-reader"].handoff is None and tree.nodes[ROOT].routing == "Send cost questions to the reader.", "the line gets back no handoff; the user's routing stays"
    listed = {item["id"]: item for item in app.assets.proposals("adopted")}
    assert listed[member["proposal_id"]]["taken_back"]["reason"] == "The answers got longer, not better"
    assert listed[group["proposal_id"]]["taken_back"]["reason"] == "Taken back with its pair: The answers got longer, not better"
    with pytest.raises(Refusal, match="take_back_done"):
        app.take_back(group["proposal_id"], "Again")


def test_a_change_still_in_use_as_adopted_gives_way_to_the_version_before_it(app):
    playbook, member, group = _joint_pair(app)
    organization = app.assets.active("organization")["version"]
    with pytest.raises(Refusal, match="take_back_state"):
        app.take_back(member["proposal_id"], "Not adopted yet")
    _adopt(app, member["proposal_id"], group["proposal_id"])
    assert app.take_back(group["proposal_id"], "Did not hold") == ["organization", "playbook-agent-reader"]
    assert app.assets.active("playbook-agent-reader")["version"] == playbook["version"] and app.assets.active("organization")["version"] == organization


def test_a_change_rewritten_since_is_not_taken_back_and_nothing_moves(app):
    _, member, group = _joint_pair(app)
    _adopt(app, member["proposal_id"], group["proposal_id"])
    rewritten = app.assets.write_playbook("agent-reader", "Report reader", "Read reports carefully and cite pages for every claim you make.\n\nHand back your coverage as checked out of total.", "The user rewrote the coverage line")
    organization = app.assets.active("organization")["version"]
    with pytest.raises(Refusal, match="change_overwritten"):
        app.take_back(group["proposal_id"], "Did not hold")
    assert app.assets.active("playbook-agent-reader")["version"] == rewritten["version"] and app.assets.active("organization")["version"] == organization
    assert "taken_back" not in {item["id"]: item for item in app.assets.proposals("adopted")}[group["proposal_id"]], "the pair goes back together or not at all"


def test_the_take_back_route_names_what_went_back_and_refuses_twice(app, tmp_path):
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    _, member, group = _joint_pair(app)
    _adopt(app, member["proposal_id"], group["proposal_id"])
    with TestClient(create_service(tmp_path, app.settings)) as client:
        route = f"/v1/assets/proposals/{member['proposal_id']}/take-back"
        assert client.post(route, json={"reason": ""}).status_code == 422
        taken = client.post(route, json={"reason": "It did not hold"})
        assert taken.status_code == 200, taken.text
        assert taken.json() == {"taken_back": ["playbook-agent-reader", "organization"]}
        again = client.post(route, json={"reason": "Again"})
        assert again.status_code == 422 and again.json()["code"] == "take_back_done", again.text


def test_a_playbook_is_one_per_agent_so_another_agents_reads_as_no_duplicate(app):
    # Seen in the real-model chain of 10-24 (platform design §44.7): the Research Assistant's first Playbook was refused
    # as "much the same ground" as the Factor Research Lead's, by name alone.
    from raqs.contracts import AssetContent

    app.assets.write_playbook("agent-reader", "Report reader", "Read reports carefully.", "Installed for the test")
    first = AssetContent(kind="playbook", name="Research Assistant", scope="Working instructions of Research Assistant", content={"instructions": "Answer first."})
    assert app.assets.similar(first, "playbook-research-assistant") == []
    skill = AssetContent(kind="skill", name="Report reading", scope="Working instructions for reading reports", content={"instructions": "Read reports."})
    assert app.assets.similar(skill, "skill-reading") == [], "other kinds are compared as before (no skill to compare with here)"
