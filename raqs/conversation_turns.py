"""The user's own conversations by what was said in them (platform design §171): each request's words and the answer
that closed it, without tool traffic, as the Studio read the conversation at its last change. The retrieval core ranks
them for the user's history search only; no agent tool searches this kind."""

from __future__ import annotations

from raqs.retrieval import Chunk, Document, text_sha

KIND = "turn"
PIECE = 1500
EXCERPT = 300


def ensure_tables(store) -> None:
    store.db.executescript(
        """
        CREATE TABLE IF NOT EXISTS conversation_turns(id TEXT PRIMARY KEY, conversation TEXT NOT NULL, root TEXT NOT NULL,
          entry TEXT NOT NULL, answer_entry TEXT, said TEXT NOT NULL, answer TEXT NOT NULL, at REAL NOT NULL);
        CREATE INDEX IF NOT EXISTS conversation_turns_by_conversation ON conversation_turns(conversation);
        CREATE TABLE IF NOT EXISTS conversation_turns_taken(conversation TEXT PRIMARY KEY, updated REAL NOT NULL);
        """
    )
    store.db.commit()


class ConversationTurns:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def taken(self) -> dict[str, float]:
        """Each conversation held, by the `updated` time it was read at."""
        return {row["conversation"]: row["updated"] for row in self.store.db.execute("SELECT conversation, updated FROM conversation_turns_taken")}

    def sync(self, conversation: str, updated: float, turns: list[dict]) -> dict:
        """A conversation's requests as it reads now, replacing what was held of it."""
        with self.store.transaction():
            self.store.db.execute("DELETE FROM conversation_turns WHERE conversation=?", (conversation,))
            for turn in turns:
                self.store.db.execute(
                    "INSERT INTO conversation_turns(id, conversation, root, entry, answer_entry, said, answer, at) VALUES(?,?,?,?,?,?,?,?)",
                    (f"{conversation}/{turn['entry']}", conversation, turn["root"], turn["entry"], turn.get("answer_entry"), turn["said"], turn["answer"], turn["at"]),
                )
            self.store.db.execute("INSERT OR REPLACE INTO conversation_turns_taken(conversation, updated) VALUES(?,?)", (conversation, updated))
        return {"conversation": conversation, "turns": len(turns)}

    def remove(self, conversation: str) -> dict:
        with self.store.transaction():
            self.store.db.execute("DELETE FROM conversation_turns WHERE conversation=?", (conversation,))
            self.store.db.execute("DELETE FROM conversation_turns_taken WHERE conversation=?", (conversation,))
        return {"removed": conversation}

    def search(self, retrieval, query: str, conversations: list[str] | None = None, limit: int = 20) -> dict:
        """The requests `query` is about, best first, each once: where it sits, the user's words and the passage that
        matched; with how the ranking ran."""
        rows = {row["id"]: row for row in self.store.db.execute("SELECT id, conversation, entry, answer_entry, said, at FROM conversation_turns")}
        allowed = {key for key, row in rows.items() if conversations is None or row["conversation"] in conversations}
        if not allowed:
            return {"turns": [], "mode": retrieval.mode, "paths": {"lexical": "nothing in reach"}, "degraded": False}
        order, found = retrieval.ranked(TurnAdapter(self.store), query, allowed, limit=max(30, limit * 3))
        passage = {}
        for match in found["matches"]:
            passage.setdefault(match["doc"], match)
        turns = []
        for key in order[:limit]:
            row, match = rows.get(key), passage.get(key)
            if row is None or match is None:
                continue
            turns.append({
                "conversation": row["conversation"],
                "entry": row["entry"],
                "answer_entry": row["answer_entry"],
                "said": row["said"][:EXCERPT],
                "matched": {"in": "said" if match["field"] == "title" else "answer", "text": match["text"][:EXCERPT]},
                "at": row["at"],
            })
        return {"turns": turns, "mode": found.get("mode", retrieval.mode), "paths": found.get("paths", {}), "degraded": found.get("degraded", False), **({"weak": True} if found.get("weak") else {})}


class TurnAdapter:
    """Requests for the retrieval core: the user's words as the title, the answer in pieces, each placed by its entry."""

    kind = KIND

    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def versions(self):
        return {row["id"]: text_sha(row["said"] + "\n" + row["answer"])[:16] for row in self.store.db.execute("SELECT id, said, answer FROM conversation_turns")}

    def document(self, document_id):
        row = self.store.db.execute("SELECT * FROM conversation_turns WHERE id=?", (document_id,)).fetchone()
        answer = row["answer"]
        place = {"conversation": row["conversation"], "entry": row["entry"]}
        pieces = [answer[index : index + PIECE] for index in range(0, len(answer), PIECE)]
        chunks = (
            Chunk("title", row["said"], place),
            *(Chunk("text", piece, {**place, "answer_entry": row["answer_entry"], "offset": index * PIECE}) for index, piece in enumerate(pieces)),
        )
        return Document(KIND, document_id, text_sha(row["said"] + "\n" + answer)[:16], row["said"][:200], chunks, row["at"])
