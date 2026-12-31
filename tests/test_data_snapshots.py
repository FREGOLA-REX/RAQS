"""Snapshots of one dataset (candidate finding 90): a refresh supersedes the snapshot it extends, the overview says so
on the older one and lists the current one first, and a draft on the older one is told a newer one exists."""

from test_strategy_rules import market
from test_tracking import downloaded, source_with
from test_workspace import call


def test_an_older_snapshot_says_which_one_is_current_and_a_draft_on_it_is_told(app, monkeypatch):
    frame, dates = market(days=200)
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)
    newer = call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})["id"]
    listed = call(app, "workspace.overview", {})["datasets"]
    current = next(item for item in listed if item["id"] == newer)
    older = next(item for item in listed if item["id"] == old["id"])
    assert older["newer_snapshot"] == {"id": newer, "end": dates[-1]} and "newer_snapshot" not in current
    assert listed.index(current) < listed.index(older), "the current snapshot first"
    draft = call(app, "study.draft", {"objective": "Does momentum work?", "dataset": old["id"], "auto_fields": []})
    assert newer in draft["data_note"] and dates[-1] in draft["data_note"]
    assert "data_note" not in call(app, "study.draft", {"objective": "Does momentum work?", "dataset": newer, "auto_fields": []})
