"""What replaying a learned candidate showed before the user decides (platform design §39.4, §40.3).

RAQS keeps no task set for learned assets (the paired blind comparison was withdrawn), so a few bounded replays are the
evidence before adoption. From captured work, only the step where the cause arose and what follows it run again, in a
sandbox, once with the version in use and once with the candidate, and a judge on learning's evaluator reads the two
answers blind:
- **source:** on each piece of work the candidate was learned from, did the diagnosed shortfall go away;
- **held_out:** on a piece of work of the same problem the study never read;
- **protection:** on work that went well with the same assets, did the candidate make anything worse.
Each replay says nothing beyond its own piece of work, and the card says so. One that cannot isolate the step records why
instead of a verdict. The studio runs replays; the engine keeps them.
"""

from __future__ import annotations

import json
import time
from typing import Literal

from pydantic import Field, model_validator

from raqs.contracts import Refusal, Value

TEXT = 6000
# What each role's verdicts are, and the order the card lists them in.
VERDICTS = {
    "source": {"corrected", "not_corrected", "undetermined", "not_replayed"},
    "held_out": {"corrected", "not_corrected", "undetermined", "not_replayed"},
    "protection": {"kept", "regressed", "undetermined", "not_replayed"},
}
ORDER = ("source", "held_out", "protection")


class Replay(Value):
    role: Literal["source", "held_out", "protection"] = "source"
    # The captured work it ran on.
    capture: str | None = Field(default=None, max_length=80)
    status: Literal["corrected", "not_corrected", "undetermined", "not_replayed", "kept", "regressed"]
    method: Literal["paired-assembly-v2", "organization-text-v1"] | None = None
    # What was run again, in the reader's words, and the judge's reasons (or why nothing could be replayed).
    scope: str = Field(min_length=1, max_length=600)
    reasons: str = Field(min_length=1, max_length=2000)
    # The answer the work gave and the one the replay gave, bounded, for reading on the card.
    before: str | None = Field(default=None, max_length=TEXT)
    after: str | None = Field(default=None, max_length=TEXT)
    # Whether the candidate's answer showed the change its diagnosis predicted (platform design §216): read beside the
    # verdict, never deciding it.
    predicted: Literal["yes", "no", "unclear"] | None = None
    # On work that went well, whether that work had the situation the change is for (platform design §217): read apart
    # from the comparison, beside its verdict and never deciding it.
    applies: Literal["yes", "no", "unclear"] | None = None

    @model_validator(mode="after")
    def verdict_of_role(self):
        if self.status not in VERDICTS[self.role]:
            raise ValueError(f"A {self.role} replay is one of {', '.join(sorted(VERDICTS[self.role]))}")
        return self


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS candidate_replays (
      proposal TEXT NOT NULL, role TEXT NOT NULL, capture TEXT NOT NULL, artifact TEXT NOT NULL, status TEXT NOT NULL,
      created REAL NOT NULL, PRIMARY KEY (proposal, role, capture));
    """)
    # Replays kept before a candidate had several: each was the one replay on the work it came from.
    if store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_replays'").fetchone():
        store.db.execute("INSERT OR IGNORE INTO candidate_replays SELECT proposal, 'source', '', artifact, status, created FROM proposal_replays")
        store.db.execute("DROP TABLE proposal_replays")
    store.db.commit()


class Replays:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def record(self, proposal_id: str, replay: Replay) -> dict:
        """Keep one replay of a candidate, once per role and piece of work (a revision is a new candidate)."""
        row = self.store.db.execute("SELECT id FROM proposals WHERE id=?", (proposal_id,)).fetchone()
        if row is None:
            raise Refusal("proposal_missing", proposal_id)
        artifact = self.store.put({"proposal": proposal_id, **replay.model_dump()}, kind="replay", scope="shared")
        self.store.db.execute(
            "INSERT OR REPLACE INTO candidate_replays VALUES(?,?,?,?,?,?)",
            (proposal_id, replay.role, replay.capture or "", artifact, replay.status, time.time()),
        )
        self.store.db.commit()
        return {"artifact_id": artifact, **replay.model_dump()}

    def of(self, proposal_id: str) -> list[dict]:
        rows = self.store.db.execute("SELECT role, artifact, created FROM candidate_replays WHERE proposal=?", (proposal_id,)).fetchall()
        ordered = sorted(rows, key=lambda row: (ORDER.index(row["role"]), row["created"]))
        return [{**self.store.artifact(row["artifact"]), "artifact_id": row["artifact"]} for row in ordered]

    def annotate(self, items: list[dict]) -> list[dict]:
        rows = self.store.db.execute("SELECT proposal, role, artifact, created FROM candidate_replays").fetchall()
        found: dict[str, list] = {}
        for row in sorted(rows, key=lambda row: (ORDER.index(row["role"]), row["created"])):
            found.setdefault(row["proposal"], []).append({**self.store.artifact(row["artifact"]), "artifact_id": row["artifact"]})
        return [{**item, "replays": found.get(item["id"], [])} for item in items]


def experience(store, artifact_id: str) -> dict:
    """A captured stretch of work, for the host's own reading (the replay starts from it)."""
    if store.artifact_meta(artifact_id)["kind"] != "experience_transcript":
        raise Refusal("experience_kind", "Not captured work")
    return json.loads(json.dumps(store.artifact(artifact_id)))
