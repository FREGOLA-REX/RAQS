"""The existing Episode store retains complete source; old bounded rows stay labelled, not rewritten."""

import pytest

from raqs.contracts import Refusal
from raqs.episodes import Episodes
from raqs.service import EpisodePart


def test_episode_preserves_complete_long_text_and_service_contract(app):
    text = "original line\n" * 6000 + "TAIL"
    part = EpisodePart(id="e1", topic="A retained source", text=text, complete=True)
    episodes = Episodes(app.store)
    episodes.sync("one", [part.model_dump()])
    assert episodes.read("one", "e1")["text"] == text
    assert episodes.read("one", "e1")["complete"] is True
    with pytest.raises(Refusal, match="episode"):
        episodes.read("two", "e1")


def test_old_schema_migrates_without_inventing_completeness_or_changing_text(app):
    app.store.db.executescript("""
    DROP TABLE IF EXISTS episodes;
    CREATE TABLE episodes(id TEXT PRIMARY KEY, conversation TEXT NOT NULL, part TEXT NOT NULL, topic TEXT NOT NULL,
      text TEXT NOT NULL, wrong INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL);
    INSERT INTO episodes VALUES('old/e1','old','e1','Legacy','Known bounded source',0,1);
    """)
    episodes = Episodes(app.store)
    row = episodes.read("old", "e1")
    assert row["text"] == "Known bounded source"
    assert row["complete"] is False
    assert row["origin"] == "restart"
    episodes.sync("new", [{"id": "e1", "topic": "New", "text": "Full new source", "complete": True, "origin": "compaction"}])
    assert episodes.read("old", "e1") == row
    assert episodes.read("new", "e1")["origin"] == "compaction"
    found = episodes.search(app.retrieval, "new", "Full new source")
    assert found["parts"][0]["id"] == "e1"
    assert found["parts"][0]["origin"] == "compaction"
    assert "wrong" not in found["parts"][0]
