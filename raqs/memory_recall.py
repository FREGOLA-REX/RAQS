"""Authorized memory recall, search, snapshots, `policy_epoch`-cached withdrawal state, and `MemoryAdapter`
(extracted from `raqs/memory.py` by change reason)."""

from __future__ import annotations

import copy
import json
import statistics
import time
from typing import Literal

from raqs.assets import HEADLINE_CHARS, LEGACY_MEMORY_KIND, USERCARD
from raqs.contracts import Refusal, digest
from raqs.memory_ledger import (
    _bucket_fingerprint,
    card_line_content_digest,
    groups_of,
    memory_content_digest,
)
from raqs.memory_qualification import qualification, validity

BUDGET = 1500
INDEX_BUDGET = 600
# Method entries (platform design §55): how a kind of work is split, handed along or checked back, in terms of roles.
# Read only by turns that hand work on, from their own budget.
METHOD_SCOPES = ("organization", "project")
METHOD_BUDGET = 1200
METHOD_INDEX_BUDGET = 400
# A method entry's role condition (§304): at most three role phrases, each short.
REQUIRES = 3
REQUIRES_CHARS = 80
# Always shown: the latest decisions and pitfalls of the project, and of all the user's research.
PINNED = 3


def unmet(requires: list[str], roles: list[tuple[str, ...]]) -> list[str]:
    """The role phrases of a method entry (platform design §304, RSI reader §7.6) that no role among `roles` (what each
    of the caller's direct members owns) meets. A phrase is met by a role that shares one of its words, or two adjacent
    Chinese characters, as the retrieval core splits them; a phrase with neither is met. It leans to met: a false miss
    hides an entry that would help, a false meet only shows one, as recall did before the condition."""
    from raqs.retrieval import normalise, terms

    texts = [normalise(" ".join(owns)) for owns in roles]
    missing = []
    for phrase in requires:
        latin, cjk = terms(phrase)
        words = set(latin) | {run[index : index + 2] for run in cjk for index in range(max(1, len(run) - 1))}
        if words and not any(word in text for text in texts for word in words):
            missing.append(phrase)
    return missing


def headline(text: str) -> str:
    """An entry's index line: its first sentence, within the headline limit."""
    first = text.split(". ")[0].strip()
    first = first if first.endswith(".") or len(first) == len(text.strip()) else f"{first}."
    return first if len(first) <= HEADLINE_CHARS else f"{first[: HEADLINE_CHARS - 1].rstrip()}…"


class _MemoryRecallMixin:
    def _entry(self, memory_id: str, proposal_id: str | None = None) -> dict:
        try:
            catalog = self.assets.read_view(proposal_id) if proposal_id else self.assets
            item = catalog.active(memory_id)
        except Refusal as error:
            if error.code == "asset_missing":
                raise Refusal("memory_missing", f"{memory_id} is not a current memory") from error
            raise
        if item["asset"]["kind"] != "memory_entry":
            raise Refusal("memory_missing", f"{memory_id} is not a current memory")
        return self._row(item, at=catalog.at if proposal_id else None)

    @staticmethod
    def _row(item: dict, *, at: float | None = None) -> dict:
        asset = item["asset"]
        content = asset["content"]
        qual = qualification(content)
        requires = content.get("requires", [])
        return {
            "id": item["id"],
            "version": item["version"],
            "content_digest": memory_content_digest(content["type"], content["text"], asset["scope"], qual, requires),
            "created": item["created"] if item["created"] is not None else (at if at is not None else time.time()),
            "headline": asset["name"],
            "applies": asset["scope"],
            "text": content["text"],
            "kind": content["type"],
            "reader": content["reader"],
            "conflict": content.get("conflict"),
            "requires": requires,
            **qual,
            "validity": validity(content, at if at is not None else time.time()),
        }

    def _about(self, text: str, rows: list[dict], *, thorough: bool = True, snapshot: bool = False) -> dict[str, int]:
        """How much each of `rows` is about `text`, as the retrieval core ranks them (§69 step 3): its headline, where it
        holds and its text; 0 for one that matches no path. A learned entry in a replay is its own document."""
        if not rows:
            return {}
        adapter = MemoryAdapter(self, rows if snapshot else None)
        limit = max(30, len(rows))
        if snapshot:
            order, _ = self.app.retrieval.ranked_snapshot(adapter, text, thorough=thorough, limit=limit)
        else:
            order, _ = self.app.retrieval.ranked(adapter, text, {row["id"] for row in rows}, thorough=thorough, limit=limit)
        return {key: len(order) - position for position, key in enumerate(order)}

    def _about_scored(self, text: str, rows: list[dict], *, thorough: bool = True, snapshot: bool = False, embed_missing: int = 0) -> tuple[dict[str, float], dict]:
        """Like `_about`, but preserves continuous per-document scores and retrieval diagnostics (`paths`, `weak`)
        directly from `Retrieval.search` so adaptive relevance gating avoids brittle hard thresholds."""
        if not rows or not text.strip():
            return {}, {"mode": getattr(self.app.retrieval, "mode", "lexical"), "paths": {}, "weak": False}
        adapter = MemoryAdapter(self, rows if snapshot else None)
        limit = max(30, len(rows) * 2)
        if snapshot:
            import sqlite3
            from contextlib import closing

            from raqs.retrieval import Retrieval

            with closing(sqlite3.connect(":memory:")) as index:
                index.row_factory = sqlite3.Row
                snap = Retrieval(self.store, embedder=self.app.retrieval.embedder, reranker=self.app.retrieval.reranker, mode=self.app.retrieval.mode, _index=index)
                snap.refresh(adapter)
                found = snap.search((adapter.kind,), text, {row["id"] for row in rows}, limit=limit, rerank=thorough, cold=thorough, embed_missing=embed_missing)
        else:
            self.app.retrieval.refresh(adapter)
            found = self.app.retrieval.search((adapter.kind,), text, {row["id"] for row in rows}, limit=limit, rerank=thorough, cold=thorough, embed_missing=embed_missing)
        scores: dict[str, float] = {}
        for match in found["matches"]:
            doc = match["doc"]
            val = float(match["score"])
            if doc not in scores or val > scores[doc]:
                scores[doc] = val
        return scores, {"mode": found.get("mode", "lexical"), "paths": found.get("paths", {}), "weak": bool(found.get("weak", False))}

    @staticmethod
    def _adaptive_relevant(scores: dict[str, float], meta: dict) -> set[str]:
        """Data-grounded adaptive relative-cliff gate (zero brittle absolute cutoff):
        - Listwise cosine reranker (`Jina-v3.5-MLX`): keep candidates standing cleanly above BOTH zero and the query's
          own shortlist median (`score > max(0.08, median + 0.16)`) and within the relative peak cliff (`score >= 0.35 * top`).
        - Calibrated logit reranker: keep candidates above `WEAK_LOGIT (-1.5)` and within `2.5` logits of peak.
        - Lexical / non-reranked fallback: keep all positive matches (`score > 0`) unless flagged `weak` in hybrid mode."""
        if not scores:
            return set()
        paths = meta.get("paths") or {}
        if paths.get("rerank") == "ok":
            ordered = sorted(scores.values())
            top = ordered[-1]
            if "confidence" in paths:
                # In listwise cosine, irrelevant background clusters <= 0.02. Cap the estimated background floor at 0.02
                # (and require >= 4 candidates) so a small or all-relevant shortlist (e.g. [0.80] or [0.80, 0.78]) never
                # mistakes high-scoring true hits for background noise and filters itself out.
                if len(ordered) >= 4:
                    lower = ordered[: len(ordered) // 2]
                    bg = min(statistics.median(lower), 0.02)
                else:
                    bg = -0.06
                floor = max(0.12, bg + 0.16)
                cliff = top * 0.35
                return {doc for doc, val in scores.items() if val > floor and val >= cliff}
            return {doc for doc, val in scores.items() if val > -1.5 and val >= top - 2.5}
        # Without a reranker (lexical-only or reranker unavailable), avoid the naive surface-word `weak` flag
        # (which falsely triggers on cross-lingual Chinese->English queries and conversational words like "located").
        return {doc for doc, val in scores.items() if val > 0}

    def readable(self, scopes: list[tuple[str, str]], proposal_id: str | None = None) -> set[tuple[str, str]]:
        """What `scopes` read: themselves, all research, and for an agent every group it is in, its own and each one
        above it below the root, as the organization in force places it (or a trial's, §304)."""
        readable = {tuple(scope) for scope in scopes} | {("organization", "")}
        agents = [owner for scope, owner in readable if scope == "agent"]
        if agents:
            from raqs.organization import current

            tree, _ = current(self.assets, proposal_id)
            for node in agents:
                readable |= {("subtree", group) for group in groups_of(tree, node)}
        return readable

    def _entries(self, scopes: list[tuple[str, str]], proposal_id: str | None = None) -> list[dict]:
        """The entries in force that `scopes` read, newest first; every agent reads those of all research and of its
        groups. A trial (`proposal_id`: one candidate, or a trial configuration, §302) reads each entry it holds in place of
        the one in force: a learned entry as if it were adopted now, an earlier version, or none; nothing is installed."""
        readable = self.readable(scopes, proposal_id)
        catalog = self.assets.read_view(proposal_id)
        rows = [
            self._row(item, at=catalog.at)
            for item in catalog.catalog("memory_entry")
        ]
        return sorted((row for row in rows if (row["reader"]["scope"], row["reader"]["owner"]) in readable), key=lambda row: -row["created"])

    def read(self, memory_id: str, scopes: list[tuple[str, str]], proposal_id: str | None = None) -> dict:
        """One entry in full, when the asking conversation reads its scope; in a trial, the entry as the trial holds it."""
        entry = self._entry(memory_id, proposal_id)
        if (entry["reader"]["scope"], entry["reader"]["owner"]) not in self.readable(scopes, proposal_id):
            raise Refusal("memory_scope", "That entry is not one this conversation reads")
        return {key: entry[key] for key in ("id", "version", "content_digest", "headline", "applies", "text", "kind", "validity")} | qualification(entry) | {"scope": entry["reader"]["scope"], "owner": entry["reader"]["owner"]}

    def search(self, text: str, scopes: list[tuple[str, str]], limit: int = 8, proposal_id: str | None = None, methods: bool = False) -> list[dict]:
        """The entries `scopes` read that `text` is about, best first, as index lines to read in full with `read`: what an
        agent looks up in its memory mid-work, when the request's recall did not bring it (platform design §63.2). Scored
        as recall scores; method entries only for a turn that hands work on, as in recall."""
        rows = [row for row in self._entries(scopes, proposal_id) if row["validity"] == "current" and (methods or row["kind"] != "method")]
        scores = self._about(text, rows, snapshot=bool(proposal_id))
        found = sorted((row for row in rows if scores.get(row["id"], 0) > 0), key=lambda row: (-scores[row["id"]], -row["created"]))[:limit]
        return [{"id": row["id"], "scope": row["reader"]["scope"], "owner": row["reader"]["owner"], "kind": row["kind"], "headline": row["headline"], "version": row["version"], "content_digest": row["content_digest"], **qualification(row), "validity": row["validity"]} for row in found]

    def list_entries(
        self,
        scopes: list[tuple[str, str]],
        *,
        scope: str | None = None,
        kind: str | None = None,
        include_expired: bool = False,
        limit: int = 40,
        proposal_id: str | None = None,
        methods: bool = False,
    ) -> list[dict]:
        """Browse authorized memories in scope order (`memory_list`), optionally filtered by scope/kind and
        optionally including expired/not-yet-valid entries with explicit validity tags."""
        out: list[dict] = []
        scope_set = {tuple(item) for item in scopes}
        if ("user", "") in scope_set and (scope is None or scope == "user"):
            card = self.card(proposal_id)
            for line in card["lines"]:
                if kind is not None and line["type"] != kind:
                    continue
                out.append(
                    {
                        "id": line["id"],
                        "scope": "user",
                        "owner": "",
                        "kind": line["type"],
                        "headline": headline(line["text"]),
                        "version": card["version"],
                        "content_digest": card_line_content_digest(line["type"], line["text"]),
                        "validity": "current",
                    }
                )
        for row in self._entries(scopes, proposal_id):
            if not include_expired and row["validity"] != "current":
                continue
            if not methods and row["kind"] == "method":
                continue
            if scope is not None and row["reader"]["scope"] != scope:
                continue
            if kind is not None and row["kind"] != kind:
                continue
            out.append(
                {
                    "id": row["id"],
                    "scope": row["reader"]["scope"],
                    "owner": row["reader"]["owner"],
                    "kind": row["kind"],
                    "headline": row["headline"],
                    "version": row["version"],
                    "content_digest": row["content_digest"],
                    **qualification(row),
                    "validity": row["validity"],
                }
            )
        return out[: max(1, min(limit, 100))]

    def authorized_snapshot(
        self,
        scopes: list[tuple[str, str]],
        *,
        include_expired: bool = False,
        limit: int = 200,
        proposal_id: str | None = None,
        methods: bool = False,
    ) -> dict:
        """Atomic single-RPC, single-transaction authorized snapshot of the caller's readable UserCard and
        `memory_entry` records. Guarantees consistent point-in-time reads across concurrent SQLite connections and
        zero cross-project/unauthorized memory records ever crossing the wire."""
        scope_set = {tuple(item) for item in scopes}
        cap = max(1, min(limit, 500))
        with self.store.transaction():
            if ("user", "") in scope_set:
                card_raw = self.card(proposal_id)
                card = {
                    "version": card_raw["version"],
                    "lines": [
                        {
                            "id": line["id"],
                            "type": line["type"],
                            "text": line["text"],
                            "content_digest": card_line_content_digest(line["type"], line["text"]),
                        }
                        for line in card_raw["lines"]
                    ],
                }
            else:
                card = {"version": None, "lines": []}

            all_entries = self._entries(scopes, proposal_id)
            entries: list[dict] = []
            by_bucket: dict[tuple[str, str], list[dict]] = {}
            for row in all_entries:
                if row["validity"] == "current" and row["kind"] != "method":
                    bkey = (row["reader"]["scope"], row["reader"]["owner"])
                    by_bucket.setdefault(bkey, []).append(
                        {"id": row["id"], "v": row["version"], "cd": row["content_digest"]}
                    )
                if not include_expired and row["validity"] != "current":
                    continue
                if not methods and row["kind"] == "method":
                    continue
                if len(entries) < cap:
                    entries.append(
                        {
                            "id": row["id"],
                            "scope": row["reader"]["scope"],
                            "owner": row["reader"]["owner"],
                            "kind": row["kind"],
                            "text": row["text"],
                            "headline": row["headline"],
                            "applies": row["applies"],
                            "version": row["version"],
                            "content_digest": row["content_digest"],
                            **qualification(row),
                            "validity": row["validity"],
                        }
                    )

            if ("user", "") in scope_set:
                by_bucket[("user", "")] = [
                    {"id": line["id"], "cd": line["content_digest"]} for line in card["lines"]
                ]
            bucket_versions = {
                f"{scope}:{owner}": _bucket_fingerprint(scope, owner, by_bucket.get((scope, owner), []))
                for scope, owner in sorted(self.readable(scopes, proposal_id))
            }
            snapshot_version = digest(bucket_versions)[:24]
        return {
            "card": card,
            "entries": entries,
            "snapshot_version": snapshot_version,
            "bucket_versions": bucket_versions,
        }

    def withdrawn_state(self, scopes: list[tuple[str, str]], *, include_active: bool = False) -> dict:
        """Return version- and read-scope-aware sanitization state for `scopes`:
        - `current_readable`: active memories & UserCard lines currently readable by `scopes`, keyed by ID with
          `version`, `content_digest`, `scope`, and `owner`.
        - `entries`: retired memories, superseded historical content versions of active memories (where
          `hist_cd != active_cd`, catching e.g. `2% -> 3% -> take back to 2%` while preserving clean metadata-only
          edits), retired/superseded UserCard lines, and (when `include_active=True`) currently active entries.
        - `had_content_change_ids`: active readable IDs that have >=1 superseded historical content version, so
          legacy exposure records storing bare IDs without `content_digest` can fail closed.
        Backed by the SQLite `policy_epoch` counter (bumped atomically by `assets` triggers) so unchanged turns
        incur zero `assets` table scans while any asset mutation invalidates immediately."""
        epoch = self._policy_epoch()
        cache_key = (epoch, tuple(sorted({(str(s), str(o)) for s, o in scopes})), bool(include_active))
        cached = self._withdrawn_cache.get(cache_key)
        if cached is not None:
            return copy.deepcopy(cached)
        readable = self.readable(scopes)
        scope_set = {tuple(item) for item in scopes}
        active_rows = self._entries(scopes)
        active_by_id = {row["id"]: row for row in active_rows}
        active_texts = {row["text"] for row in active_rows}
        active_headlines = {row["headline"] for row in active_rows}
        card = self.card() if ("user", "") in scope_set else {"version": "", "lines": []}
        active_card_by_id: dict[str, dict] = {}
        active_card_texts: set[str] = set()
        for line in card["lines"]:
            line_id = str(line["id"])
            line_text = str(line["text"])
            active_card_texts.add(line_text)
            active_card_by_id[line_id] = {
                "version": card["version"],
                "content_digest": card_line_content_digest(str(line.get("type") or ""), line_text),
                "scope": "user",
                "owner": "",
            }
        all_active_texts = active_texts | active_card_texts
        all_active_headlines = active_headlines | {headline(t) for t in active_card_texts}

        current_readable: dict[str, dict] = dict(active_card_by_id)
        for row in active_rows:
            current_readable[row["id"]] = {
                "version": row["version"],
                "content_digest": row["content_digest"],
                "scope": row["reader"]["scope"],
                "owner": row["reader"]["owner"],
            }

        out: list[dict] = []
        seen_keys: set[tuple[str, str]] = set()
        had_content_change_ids: set[str] = set()

        # 1. Historical memory_entry versions: retired assets AND superseded content versions of active assets.
        hist_rows = self.store.db.execute(
            """
            SELECT a.id, a.version, a.body, a.created
            FROM assets a
            WHERE a.active = 0
              AND json_extract(a.body, '$.kind') IN ('memory_entry', ?)
            ORDER BY a.created DESC
            """,
            (LEGACY_MEMORY_KIND,),
        ).fetchall()
        for row in hist_rows:
            mem_id = row["id"]
            body = json.loads(row["body"])
            content = body.get("content") or {}
            reader = content.get("reader") or {}
            active_row = active_by_id.get(mem_id)
            if (reader.get("scope"), reader.get("owner", "")) not in readable:
                continue
            text = str(content.get("text") or "")
            name = str(body.get("name") or "")
            hist_cd = memory_content_digest(
                str(content.get("type") or ""),
                text,
                str(body.get("scope") or ""),
                qualification(content),
                content.get("requires", []),
            )
            if active_row is not None:
                # Active memory: metadata-only history (identical content_digest) is clean and NOT withdrawn.
                if hist_cd == active_row["content_digest"]:
                    continue
                had_content_change_ids.add(mem_id)
            key = (mem_id, hist_cd)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            out.append(
                {
                    "id": mem_id,
                    "version": row["version"],
                    "content_digest": hist_cd,
                    "text": "" if text in all_active_texts else text,
                    "headline": "" if name in all_active_headlines else name,
                    "active": False,
                }
            )

        # 2. Historical UserCard lines: withdrawn lines AND superseded content versions of active lines.
        if ("user", "") in scope_set:
            card_history = self.store.db.execute(
                "SELECT version, body FROM assets WHERE id=? AND active=0 ORDER BY created DESC",
                (USERCARD,),
            ).fetchall()
            for row in card_history:
                body = json.loads(row["body"])
                for line in (body.get("content") or {}).get("lines") or []:
                    line_id = str(line.get("id") or "")
                    if not line_id:
                        continue
                    text = str(line.get("text") or "")
                    hist_cd = card_line_content_digest(str(line.get("type") or ""), text)
                    active_line = active_card_by_id.get(line_id)
                    if active_line is not None:
                        if hist_cd == active_line["content_digest"]:
                            continue
                        had_content_change_ids.add(line_id)
                    key = (line_id, hist_cd)
                    if key in seen_keys:
                        continue
                    seen_keys.add(key)
                    head = headline(text)
                    out.append(
                        {
                            "id": line_id,
                            "version": row["version"],
                            "content_digest": hist_cd,
                            "text": "" if text in all_active_texts else text,
                            "headline": "" if head in all_active_headlines else head,
                            "active": False,
                        }
                    )

        # 3. Optionally include currently active memories (when memory_recall is switched off mid-conversation).
        if include_active:
            if ("user", "") in scope_set:
                for line in card["lines"]:
                    line_id = str(line["id"])
                    text = str(line["text"])
                    cd = active_card_by_id[line_id]["content_digest"]
                    key = (line_id, cd)
                    if key in seen_keys:
                        continue
                    seen_keys.add(key)
                    out.append(
                        {
                            "id": line_id,
                            "version": card["version"],
                            "content_digest": cd,
                            "text": text,
                            "headline": headline(text),
                            "active": True,
                        }
                    )
            for row in active_rows:
                mem_id = row["id"]
                cd = row["content_digest"]
                key = (mem_id, cd)
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                out.append(
                    {
                        "id": mem_id,
                        "version": row["version"],
                        "content_digest": cd,
                        "text": row["text"],
                        "headline": row["headline"],
                        "active": True,
                    }
                )

        result = {
            "entries": out,
            "current_readable": current_readable,
            "had_content_change_ids": sorted(had_content_change_ids),
        }
        if len(self._withdrawn_cache) >= 64:
            self._withdrawn_cache = {k: v for k, v in self._withdrawn_cache.items() if k[0] == epoch}
            if len(self._withdrawn_cache) >= 64:
                self._withdrawn_cache.clear()
        self._withdrawn_cache[cache_key] = copy.deepcopy(result)
        return result

    def withdrawn_entries(self, scopes: list[tuple[str, str]], *, include_active: bool = False) -> list[dict]:
        """Return withdrawn/retired memories and superseded historical content versions readable by `scopes`."""
        return self.withdrawn_state(scopes, include_active=include_active)["entries"]

    @staticmethod
    def _build_recall_index(displaced_pinned: list[dict], remaining_others: list[dict]) -> list[dict]:
        """Compact 1-line index shared across adaptive & baseline recall: displaced pinned guardrails ALWAYS come
        first so critical decisions/pitfalls never vanish when full-text budget fills, followed by remaining entries."""
        index, idx_used = [], 0
        seen: set[str] = set()
        for row in [*displaced_pinned, *remaining_others]:
            if row["id"] in seen:
                continue
            seen.add(row["id"])
            size = len(row["headline"]) + 30 + len(json.dumps(qualification(row)))
            if idx_used + size > INDEX_BUDGET:
                break
            index.append(
                {
                    "id": row["id"],
                    "scope": row["reader"]["scope"],
                    "owner": row["reader"]["owner"],
                    "kind": row["kind"],
                    "headline": row["headline"],
                    "version": row["version"],
                    "content_digest": row["content_digest"],
                    **qualification(row),
                    "validity": row["validity"],
                }
            )
            idx_used += size
        return index

    def recall(
        self,
        text: str,
        scopes: list[tuple[str, str]],
        budget: int = BUDGET,
        proposal_id: str | None = None,
        methods: bool = False,
        strategy: Literal["baseline", "adaptive"] = "baseline",
    ) -> dict:
        """What a turn reads: the UserCard whole; the latest decisions and pitfalls of the project and of all research,
        then the entries `text` is about, in full within `budget` characters; and an index line for each other entry,
        within its own budget. A turn that hands work on (`methods`) also reads the method entries its text is about,
        from their own budget, with an index of the rest. Each card carries its version, for the facts of what was shown.
        Under `strategy="adaptive"`, uses reranked continuous scores with a relative-cliff gate and reserves dedicated
        budget for high-relevance matches so pinned entries never starve turn-critical memories and dense noise does
        not flood full-text context."""
        card = self.card(proposal_id)
        user = [{"id": line["id"], "scope": "user", "kind": line["type"], "text": line["text"], "asset_id": USERCARD, "version": card["version"], "content_digest": card_line_content_digest(line["type"], line["text"])} for line in card["lines"]] if ("user", "") in {tuple(scope) for scope in scopes} else []
        every = [row for row in self._entries(scopes, proposal_id) if row["validity"] == "current"]
        rows = [row for row in every if row["kind"] != "method"]
        method_rows = [row for row in every if row["kind"] == "method"] if methods else []
        pinned_project = [row for row in rows if row["reader"]["scope"] == "project" and row["kind"] in ("decision", "pitfall")][:PINNED]
        pinned_subtree = [row for row in rows if row["reader"]["scope"] == "subtree" and row["kind"] in ("decision", "pitfall")][:PINNED]
        pinned_org = [row for row in rows if row["reader"]["scope"] == "organization" and row["kind"] in ("decision", "pitfall")][:PINNED]
        pinned = [*pinned_project, *pinned_subtree, *pinned_org]

        if strategy == "adaptive":
            # Score ONLY non-method `rows` for the main memory gate so excluded or separate-budget `method` entries
            # can never distort the relative-cliff top score.
            raw_scores, meta = self._about_scored(text, rows, thorough=True, snapshot=bool(proposal_id), embed_missing=16)
            relevant_ids = self._adaptive_relevant(raw_scores, meta)

            def score(row):
                return raw_scores.get(row["id"], float("-inf"))

            def row_size(row):
                return len(row["text"]) + len(row["applies"]) + 40 + len(json.dumps(qualification(row)))
            pinned_ids = {row["id"] for row in pinned}
            # Interleave pinned scopes (project -> subtree -> org) so no single scope monopolizes pinned slots.
            interleaved_pinned: list[dict] = []
            for idx in range(PINNED):
                for group in (pinned_project, pinned_subtree, pinned_org):
                    if idx < len(group):
                        interleaved_pinned.append(group[idx])

            relevant_non_pinned = sorted(
                (row for row in rows if row["id"] in relevant_ids and row["id"] not in pinned_ids),
                key=lambda row: (-score(row), -row["created"]),
            )
            relevant_pinned = sorted(
                (row for row in interleaved_pinned if row["id"] in relevant_ids),
                key=lambda row: (-score(row), -row["created"]),
            )
            other_pinned = [row for row in interleaved_pinned if row["id"] not in relevant_ids]

            chosen, used, chosen_ids = [], 0, set()
            # 1. Directly relevant turn matches (pinned-and-relevant first, then non-pinned relevant) get first claim
            #    up to 60% of budget so 7-9 unrelated pinned entries can never starve turn-critical memories.
            rel_cap = int(budget * 0.60)
            rel_used = 0
            overflow_relevant: list[dict] = []
            for row in [*relevant_pinned, *relevant_non_pinned]:
                size = row_size(row)
                if rel_used + size <= rel_cap and used + size <= budget:
                    chosen.append(row)
                    chosen_ids.add(row["id"])
                    used += size
                    rel_used += size
                else:
                    overflow_relevant.append(row)

            # 2. Fill remaining budget with interleaved newest pinned guardrails.
            displaced_pinned: list[dict] = []
            for row in other_pinned:
                if row["id"] in chosen_ids:
                    continue
                size = row_size(row)
                if used + size <= budget:
                    chosen.append(row)
                    chosen_ids.add(row["id"])
                    used += size
                else:
                    displaced_pinned.append(row)

            # 3. Any remaining budget ONLY admits overflow relevant entries (NEVER sub-cliff dense noise!).
            for row in overflow_relevant:
                if row["id"] in chosen_ids:
                    continue
                size = row_size(row)
                if used + size <= budget:
                    chosen.append(row)
                    chosen_ids.add(row["id"])
                    used += size

            # 4. Compact 1-line Index: displaced pinned entries first so guardrails remain 1-click visible,
            #    then remaining non-shown entries ordered by rerank score.
            displaced_ids = {row["id"] for row in displaced_pinned}
            remaining_others = sorted(
                (row for row in rows if row["id"] not in chosen_ids and row["id"] not in displaced_ids),
                key=lambda row: (-score(row), -row["created"]),
            )
            index = self._build_recall_index(displaced_pinned, remaining_others)

            entries = [{"id": row["id"], "scope": row["reader"]["scope"], "owner": row["reader"]["owner"], "kind": row["kind"], "text": row["text"], "applies": row["applies"], "asset_id": row["id"], "version": row["version"], "content_digest": row["content_digest"], **qualification(row), "validity": row["validity"], **({"conflict": row["conflict"]} if row["conflict"] else {})} for row in chosen]
            noise_suppressed = sum(1 for row in rows if row["id"] not in pinned_ids and row["id"] in raw_scores and row["id"] not in relevant_ids)
            recalled = {
                "memories": [*user, *entries],
                "index": index,
                "diagnostics": {
                    "strategy": "adaptive",
                    "reranked": meta.get("paths", {}).get("rerank") == "ok",
                    "relevant_count": len(relevant_ids & {row["id"] for row in rows}),
                    "noise_suppressed": noise_suppressed,
                    "paths": meta.get("paths", {}),
                },
            }
            if methods:
                if method_rows:
                    method_raw, method_meta = self._about_scored(text, method_rows, thorough=True, snapshot=bool(proposal_id), embed_missing=16)
                    method_rel = self._adaptive_relevant(method_raw, method_meta)

                    def method_score(row):
                        return method_raw[row["id"]] if row["id"] in method_rel else 0.0
                else:

                    def method_score(_row):
                        return 0.0
                recalled |= self._methods(method_rows, method_score, self._lacking(scopes, method_rows, proposal_id))
            return recalled

        # Baseline strategy: quick recall (no reranker, no cold model load), pinned first, then positive matches.
        # Displaced pinned entries fall into `index` FIRST instead of vanishing when full-text budget fills.
        scores = self._about(text, rows, thorough=False, snapshot=bool(proposal_id))

        def score(row):
            return scores.get(row["id"], 0)

        pinned_ids = {row["id"] for row in pinned}
        scored = sorted((row for row in rows if row["id"] not in pinned_ids), key=lambda row: (-score(row), -row["created"]))
        chosen, used, chosen_ids = [], 0, set()
        displaced_pinned: list[dict] = []
        budget_full = False
        for row in pinned:
            size = len(row["text"]) + len(row["applies"]) + 40 + len(json.dumps(qualification(row)))
            if not budget_full and used + size <= budget:
                chosen.append(row)
                chosen_ids.add(row["id"])
                used += size
            else:
                budget_full = True
                displaced_pinned.append(row)
        if not budget_full:
            for row in (item for item in scored if score(item) > 0):
                size = len(row["text"]) + len(row["applies"]) + 40 + len(json.dumps(qualification(row)))
                if used + size > budget:
                    break
                chosen.append(row)
                chosen_ids.add(row["id"])
                used += size
        remaining_others = [row for row in scored if row["id"] not in chosen_ids]
        index = self._build_recall_index(displaced_pinned, remaining_others)
        entries = [{"id": row["id"], "scope": row["reader"]["scope"], "owner": row["reader"]["owner"], "kind": row["kind"], "text": row["text"], "applies": row["applies"], "asset_id": row["id"], "version": row["version"], "content_digest": row["content_digest"], **qualification(row), "validity": row["validity"], **({"conflict": row["conflict"]} if row["conflict"] else {})} for row in chosen]
        recalled = {"memories": [*user, *entries], "index": index}
        if methods:
            method_scores = self._about(text, method_rows, thorough=False, snapshot=bool(proposal_id)) if method_rows else {}
            recalled |= self._methods(method_rows, lambda row: method_scores.get(row["id"], 0), self._lacking(scopes, method_rows, proposal_id))
        return recalled

    def _lacking(self, scopes: list[tuple[str, str]], rows: list[dict], proposal_id: str | None) -> dict[str, list[str]]:
        """For each method entry that depends on roles, the ones none of the caller's direct members has under the
        organization in force or the trial's (platform design §304); an entry whose roles are all there is left out."""
        callers = [owner for scope, owner in scopes if scope == "agent"]
        if not callers or not any(row["requires"] for row in rows):
            return {}
        from raqs.organization import current

        tree, _ = current(self.assets, proposal_id)
        roles = [node.role.owns for node in tree.nodes.values() if node.parent in callers and node.role is not None]
        lacking = {row["id"]: unmet(row["requires"], roles) for row in rows if row["requires"]}
        return {identity: phrases for identity, phrases in lacking.items() if phrases}

    @staticmethod
    def _methods(rows: list[dict], score, lacking: dict[str, list[str]]) -> dict:
        """The method entries a turn that hands work on reads: those its text is about in full, the rest as an index. An
        entry whose roles the caller's members lack is only listed, with what is missing (§304)."""
        scored = sorted(rows, key=lambda row: (-score(row), -row["created"]))
        chosen, used = [], 0
        for row in (row for row in scored if score(row) > 0 and row["id"] not in lacking):
            size = len(row["text"]) + 40 + len(json.dumps(qualification(row)))
            if used + size > METHOD_BUDGET:
                break
            chosen.append(row)
            used += size
        shown = {row["id"] for row in chosen}
        index, used = [], 0
        for row in scored:
            if row["id"] in shown:
                continue
            if used + len(row["headline"]) + 30 + len(json.dumps(qualification(row))) > METHOD_INDEX_BUDGET:
                break
            index.append({"id": row["id"], "scope": row["reader"]["scope"], "owner": row["reader"]["owner"], "headline": row["headline"], "version": row["version"], "content_digest": row["content_digest"], **qualification(row), "validity": row["validity"], **({"lacks": lacking[row["id"]]} if row["id"] in lacking else {})})
            used += len(row["headline"]) + 30 + len(json.dumps(qualification(row)))
        return {"methods": [{"id": row["id"], "scope": row["reader"]["scope"], "owner": row["reader"]["owner"], "text": row["text"], "version": row["version"], "content_digest": row["content_digest"], **qualification(row), "validity": row["validity"]} for row in chosen], "method_index": index}


class MemoryAdapter:
    """Memory entries from the live catalog or from a replay's private corpus."""

    kind = "memory"

    def __init__(self, memory, snapshot=None):
        self.memory = memory
        self.snapshot = {row["id"]: row for row in snapshot} if snapshot is not None else None

    def versions(self):
        if self.snapshot is not None:
            return {key: row["version"] for key, row in self.snapshot.items()}
        return {item["id"]: item["version"] for item in self.memory.assets.catalog("memory_entry")}

    def document(self, document_id):
        from raqs.retrieval import Chunk, Document

        row = self.snapshot[document_id] if self.snapshot is not None else self.memory._row(self.memory.assets.active(document_id))
        chunks = (Chunk("title", row["headline"], {"entry": row["id"]}), Chunk("summary", row["applies"] or "", {"entry": row["id"]}), Chunk("text", row["text"], {"entry": row["id"]}))
        return Document("memory", document_id, row["version"], row["headline"], chunks, row["created"])
