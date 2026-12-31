"""What became of adopted learned changes: one reflection each, read by later learning studies (platform design §39.5)."""

import time

import pytest

from raqs.contracts import AssetContent, Refusal, canonical
from raqs.outcomes import Outcome


def proposal(app, key, kind="skill", asset_id="skill-x"):
    asset = AssetContent(kind=kind, name="Coverage", scope="checking claims", content={"instructions": "Say what you checked."})
    app.store.db.execute(
        "INSERT INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)",
        (key, "study-1", asset_id, None, canonical({"asset": asset.model_dump(), "rationale": "r"}), canonical([]), "adopted", "review", time.time()),
    )
    app.store.db.commit()


def outcome(key, verdict="effective", kind="skill"):
    return Outcome(proposal=key, asset_id="skill-x", kind=kind, change="content", problem="correction", verdict=verdict, reasons="Used in five turns, judged effective each time.", observed={"judged": {"effective": 5}})


def test_a_change_is_looked_back_on_once_and_later_learning_reads_the_relevant_ones(app):
    proposal(app, "proposal-a")
    proposal(app, "proposal-b", kind="organization", asset_id="organization")
    first = app.outcomes.record(outcome("proposal-a"))
    app.outcomes.record(outcome("proposal-a", verdict="harmful"))
    assert app.outcomes.of(["proposal-a"])["proposal-a"]["verdict"] == "effective", "the first reflection stands"
    app.outcomes.record(outcome("proposal-b", verdict="harmful", kind="organization"))
    assert [item["proposal"] for item in app.outcomes.relevant({"skill"})] == ["proposal-a"]
    assert {item["proposal"] for item in app.outcomes.relevant({"skill", "organization"})} == {"proposal-a", "proposal-b"}
    assert first["observed"] == {"judged": {"effective": 5}}
    with pytest.raises(Refusal, match="proposal_missing"):
        app.outcomes.record(outcome("proposal-none"))
    with pytest.raises(ValueError):
        Outcome(proposal="proposal-a", asset_id="skill-x", kind="skill", change="teamwork", problem="x", verdict="effective", reasons="y")
