"""What became of what learning changed (platform design §39.5, Harness²): one reflection per adopted learned change.

After a change the user adopted has been used in enough work, learning's evaluator looks back once: did it help, harm,
do nothing, or both; what kind of problem it was for and what kind of change it was. The reflections are the learning
outcomes record: a learning study reads the relevant ones as evidence of which changes worked for which problems. It is
not a strategy learning edits; a harmful reflection is shown to the user as a reason to roll back, and the user decides.
"""

from __future__ import annotations

import json
import time
from typing import Literal

from pydantic import Field

from raqs.contracts import Refusal, Value


class Outcome(Value):
    proposal: str = Field(min_length=1, max_length=80)
    asset_id: str = Field(min_length=1, max_length=120)
    kind: str = Field(min_length=1, max_length=40)
    # What was changed: the content itself, where it lives or who reads it, who gets which work, or the structure.
    change: Literal["content", "placement", "access", "routing", "structure"]
    # What it was for: the kind of signal its study learned from.
    problem: str = Field(min_length=1, max_length=40)
    # shared: what the user stated carried the same practice to the same agent, so the change was not seen to work
    # alone (platform design §214.2): neither effective nor without effect.
    verdict: Literal["effective", "harmful", "no_effect", "mixed", "shared"]
    reasons: str = Field(min_length=1, max_length=1500)
    # What it was judged on: usage verdicts by kind since adoption, how long it had been in use, and what else the user
    # stated reached the same agent in that work (`carriers`, the host's facts).
    observed: dict = Field(default_factory=dict)


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS learning_outcomes (
      proposal TEXT PRIMARY KEY, asset_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created REAL NOT NULL);
    """)
    store.db.commit()


class Outcomes:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def record(self, outcome: Outcome) -> dict:
        """Keep the one reflection of an adopted change; it is not written twice."""
        if self.store.db.execute("SELECT state FROM proposals WHERE id=?", (outcome.proposal,)).fetchone() is None:
            raise Refusal("proposal_missing", outcome.proposal)
        body = outcome.model_dump()
        self.store.db.execute("INSERT OR IGNORE INTO learning_outcomes VALUES(?,?,?,?,?)", (outcome.proposal, outcome.asset_id, outcome.kind, json.dumps(body, sort_keys=True), time.time()))
        self.store.db.commit()
        return body

    def of(self, proposals: list[str]) -> dict[str, dict]:
        if not proposals:
            return {}
        marks = ",".join("?" * len(proposals))
        return {row["proposal"]: json.loads(row["body"]) for row in self.store.db.execute(f"SELECT proposal, body FROM learning_outcomes WHERE proposal IN ({marks})", proposals)}

    def relevant(self, kinds: set[str], limit: int = 10) -> list[dict]:
        """The latest reflections on changes of these kinds: what a learning study reads before it proposes."""
        rows = self.store.db.execute("SELECT kind, body FROM learning_outcomes ORDER BY created DESC").fetchall()
        return [json.loads(row["body"]) for row in rows if row["kind"] in kinds][:limit]
