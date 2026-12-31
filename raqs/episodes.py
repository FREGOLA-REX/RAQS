"""Earlier parts of a conversation, kept when the user restarts it (platform design §70): each part's topic and its
transcript (the user's words and the answers, without tool traffic), and whether it is the part that went off track.
The Studio derives the parts and writes them here at a restart; the retrieval core finds them for lookup, within the
conversation they belong to."""

from __future__ import annotations

import time

from raqs.contracts import Refusal, digest
from raqs.retrieval import Chunk, Document, text_sha


def _projection_key(conversation: str, owner_uid: str | None = None) -> str:
    uid = (owner_uid or "").strip()
    return f"uid:{uid}" if uid else conversation


def _parts_digest(parts: list[dict]) -> str:
    normalized = [
        {
            "id": str(part["id"]),
            "topic": str(part["topic"])[:200],
            "text": str(part["text"]),
            "wrong": bool(part.get("wrong")),
            "complete": bool(part.get("complete")),
            "origin": part.get("origin") if part.get("origin") in ("restart", "compaction") else "restart",
        }
        for part in parts
    ]
    return digest(normalized)[:32]


def ensure_tables(store) -> None:
    store.db.executescript(
        """
        CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, conversation TEXT NOT NULL, part TEXT NOT NULL, topic TEXT NOT NULL,
          text TEXT NOT NULL, wrong INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL);
        CREATE INDEX IF NOT EXISTS episodes_by_conversation ON episodes(conversation);
        CREATE TABLE IF NOT EXISTS episode_projections (
          projection_key TEXT PRIMARY KEY,
          conversation TEXT NOT NULL,
          owner_uid TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL DEFAULT 0,
          content_digest TEXT NOT NULL DEFAULT '',
          updated REAL NOT NULL
        );
        """
    )
    columns = {row["name"] for row in store.db.execute("PRAGMA table_info(episodes)")}
    if "complete" not in columns:
        store.db.execute("ALTER TABLE episodes ADD COLUMN complete INTEGER NOT NULL DEFAULT 0")
    if "origin" not in columns:
        store.db.execute("ALTER TABLE episodes ADD COLUMN origin TEXT NOT NULL DEFAULT 'restart'")
    if "projection_key" not in columns:
        store.db.execute("ALTER TABLE episodes ADD COLUMN projection_key TEXT NOT NULL DEFAULT ''")
    store.db.execute("UPDATE episodes SET projection_key = conversation WHERE projection_key = ''")
    store.db.execute("CREATE INDEX IF NOT EXISTS episodes_by_projection ON episodes(projection_key)")
    legacy = store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='episode_sync_state'").fetchone()
    if legacy is not None:
        store.db.execute(
            """
            INSERT OR IGNORE INTO episode_projections(projection_key, conversation, owner_uid, revision, content_digest, updated)
            SELECT conversation, conversation, '', revision, '', updated FROM episode_sync_state
            """
        )
    store.db.commit()


class Episodes:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def _projection(self, key: str) -> tuple[int, str]:
        row = self.store.db.execute(
            "SELECT revision, content_digest FROM episode_projections WHERE projection_key=?",
            (key,),
        ).fetchone()
        if row is None:
            return (0, "")
        return (int(row["revision"]), str(row["content_digest"] or ""))

    def _revision(self, conversation: str, owner_uid: str | None = None) -> int:
        return self._projection(_projection_key(conversation, owner_uid))[0]

    def state(self, conversation: str, owner_uid: str | None = None) -> dict:
        key = _projection_key(conversation, owner_uid)
        cur_rev, cur_digest = self._projection(key)
        cur_count = self.store.db.execute(
            "SELECT COUNT(*) FROM episodes WHERE projection_key=?",
            (key,),
        ).fetchone()[0]
        return {
            "conversation": conversation,
            "owner_uid": (owner_uid or "").strip(),
            "revision": cur_rev,
            "content_digest": cur_digest,
            "parts": int(cur_count),
            "engine_instance_id": self.store.instance_id,
        }

    def sync(
        self,
        conversation: str,
        parts: list[dict],
        revision: int | None = None,
        *,
        owner_uid: str | None = None,
    ) -> dict:
        """A conversation's parts as compaction archiving or a restart cut them, bound to durable `owner_uid`
        (when provided) and guarded by monotonic `(revision, content_digest)` idempotency:
        - Rejects older revisions (`revision < cur_rev`) without mutating state.
        - Rejects unversioned writes (`revision is None`) once a versioned projection exists (`cur_rev > 0`).
        - Treats same revision + identical `content_digest` as an idempotent no-op, and REFUSES same revision
          with differing content (`episode_conflict`)."""
        now = time.time()
        uid = (owner_uid or "").strip()
        key = _projection_key(conversation, uid)
        parts_digest = _parts_digest(parts)
        with self.store.transaction():
            cur_rev, cur_digest = self._projection(key)
            cur_count = int(
                self.store.db.execute(
                    "SELECT COUNT(*) FROM episodes WHERE projection_key=?",
                    (key,),
                ).fetchone()[0]
            )
            if cur_rev > 0 and revision is None:
                return {
                    "conversation": conversation,
                    "owner_uid": uid,
                    "parts": cur_count,
                    "revision": cur_rev,
                    "content_digest": cur_digest,
                    "engine_instance_id": self.store.instance_id,
                    "stale": True,
                    "reason": "revision_required",
                }
            if revision is not None and revision < cur_rev:
                return {
                    "conversation": conversation,
                    "owner_uid": uid,
                    "parts": cur_count,
                    "revision": cur_rev,
                    "content_digest": cur_digest,
                    "engine_instance_id": self.store.instance_id,
                    "stale": True,
                    "reason": "stale_revision",
                }
            if revision is not None and revision == cur_rev and cur_rev > 0:
                if cur_digest and parts_digest == cur_digest:
                    return {
                        "conversation": conversation,
                        "owner_uid": uid,
                        "parts": cur_count,
                        "revision": cur_rev,
                        "content_digest": cur_digest,
                        "engine_instance_id": self.store.instance_id,
                        "stale": False,
                    }
                raise Refusal(
                    "episode_conflict",
                    f"Episode projection conflict for {conversation} at revision {cur_rev}: content digest differs",
                )

            next_rev = int(revision) if revision is not None else cur_rev
            prior_content = {
                row["id"]: (row["topic"], row["text"])
                for row in self.store.db.execute(
                    "SELECT id, topic, text FROM episodes WHERE projection_key=?",
                    (key,),
                ).fetchall()
            }
            self.store.db.execute("DELETE FROM episodes WHERE projection_key=?", (key,))
            new_content: dict[str, tuple[str, str]] = {}
            for part in parts:
                origin = part.get("origin") if part.get("origin") in ("restart", "compaction") else "restart"
                ep_id = f"{key}/{part['id']}"
                topic_trimmed = part["topic"][:200]
                new_content[ep_id] = (topic_trimmed, part["text"])
                self.store.db.execute(
                    "INSERT INTO episodes(id, conversation, part, topic, text, wrong, created, complete, origin, projection_key) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (
                        ep_id,
                        conversation,
                        part["id"],
                        topic_trimmed,
                        part["text"],
                        1 if part.get("wrong") else 0,
                        now,
                        1 if part.get("complete") else 0,
                        origin,
                        key,
                    ),
                )
            self.store.db.execute(
                """
                INSERT INTO episode_projections(projection_key, conversation, owner_uid, revision, content_digest, updated)
                VALUES(?,?,?,?,?,?)
                ON CONFLICT(projection_key) DO UPDATE SET
                  conversation=excluded.conversation,
                  owner_uid=excluded.owner_uid,
                  revision=excluded.revision,
                  content_digest=excluded.content_digest,
                  updated=excluded.updated
                """,
                (key, conversation, uid, next_rev, parts_digest, now),
            )
            dirty_ids = [
                eid
                for eid, prev in prior_content.items()
                if eid not in new_content or new_content[eid] != prev
            ]
        if dirty_ids:
            from raqs.retrieval import Retrieval

            ret = Retrieval(self.store)
            with ret._transaction():
                for eid in dirty_ids:
                    ret._drop("episode", eid)
            ret.rebuild_fts()
        return {
            "conversation": conversation,
            "owner_uid": uid,
            "parts": len(parts),
            "revision": next_rev,
            "content_digest": parts_digest,
            "engine_instance_id": self.store.instance_id,
            "stale": False,
        }

    def read(
        self,
        conversation: str,
        part: str,
        *,
        min_revision: int | None = None,
        owner_uid: str | None = None,
        expected_digest: str | None = None,
    ) -> dict:
        key = _projection_key(conversation, owner_uid)
        cur_rev, cur_digest = self._projection(key)
        if min_revision is not None and cur_rev < min_revision:
            raise Refusal("episode_stale", f"Episode projection revision {cur_rev} is behind required revision {min_revision}")
        if expected_digest and cur_digest != expected_digest:
            raise Refusal("episode_stale", f"Episode projection digest mismatch for {conversation} (expected {expected_digest}, got {cur_digest or 'none'})")
        row = self.store.db.execute("SELECT * FROM episodes WHERE projection_key=? AND part=?", (key, part)).fetchone()
        if row is None:
            raise Refusal("episode", f"No earlier part {part} in this conversation")
        return {
            "id": row["part"],
            "topic": row["topic"],
            "wrong": bool(row["wrong"]),
            "text": row["text"],
            "complete": bool(row["complete"]),
            "origin": row["origin"] or "restart",
            "revision": cur_rev,
            "content_digest": cur_digest,
            "engine_instance_id": self.store.instance_id,
        }

    def search(
        self,
        retrieval,
        conversation: str,
        query: str,
        limit: int = 5,
        *,
        min_revision: int | None = None,
        owner_uid: str | None = None,
        expected_digest: str | None = None,
    ) -> dict:
        """The conversation's earlier parts `query` is about, best first, each with its topic."""
        key = _projection_key(conversation, owner_uid)
        cur_rev, cur_digest = self._projection(key)
        if (min_revision is not None and cur_rev < min_revision) or (expected_digest and cur_digest != expected_digest):
            return {
                "parts": [],
                "revision": cur_rev,
                "content_digest": cur_digest,
                "engine_instance_id": self.store.instance_id,
                "stale": True,
            }
        ids = {row["id"] for row in self.store.db.execute("SELECT id FROM episodes WHERE projection_key=?", (key,))}
        if not ids:
            return {
                "parts": [],
                "revision": cur_rev,
                "content_digest": cur_digest,
                "engine_instance_id": self.store.instance_id,
                "stale": False,
            }
        order, found = retrieval.ranked(EpisodeAdapter(self.store), query, ids, limit=max(10, limit))
        rows = {
            row["id"]: row
            for row in self.store.db.execute(
                "SELECT id, part, topic, wrong, complete, origin FROM episodes WHERE projection_key=?",
                (key,),
            )
        }
        return {
            "parts": [
                {
                    "id": rows[doc_id]["part"],
                    "topic": rows[doc_id]["topic"],
                    "complete": bool(rows[doc_id]["complete"]),
                    "origin": rows[doc_id]["origin"] or "restart",
                    **({"wrong": True} if rows[doc_id]["wrong"] else {}),
                }
                for doc_id in order[:limit]
                if doc_id in rows
            ],
            "revision": cur_rev,
            "content_digest": cur_digest,
            "engine_instance_id": self.store.instance_id,
            "stale": False,
        }


class EpisodeAdapter:
    """Earlier parts for the retrieval core: each by its id, versioned by its text."""

    kind = "episode"

    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def versions(self):
        return {row["id"]: text_sha(row["topic"] + row["text"])[:16] for row in self.store.db.execute("SELECT id, topic, text FROM episodes")}

    def document(self, document_id):
        row = self.store.db.execute("SELECT * FROM episodes WHERE id=?", (document_id,)).fetchone()
        text = row["text"]
        pieces = [text[index : index + 1500] for index in range(0, len(text), 1500)] or [""]
        chunks = (Chunk("title", row["topic"], {"part": row["part"]}), *(Chunk("text", piece, {"part": row["part"], "offset": index * 1500}) for index, piece in enumerate(pieces)))
        return Document("episode", document_id, text_sha(row["topic"] + text)[:16], row["topic"], chunks, row["created"])
