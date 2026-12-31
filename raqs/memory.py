"""What agents remember and what the user is like (platform design §39.1): memory entries and the UserCard, both assets.

The UserCard is one asset: the user's standing preferences and facts about them, a few lines read every turn by every
agent and unit, changed only from the user's own words. A memory entry is an asset of its own: a fact, decision,
pitfall, lesson or method, with where it holds and who may read it (every agent, one project's work, a group, or one agent and the
units that run as it). A group is an agent and every agent under it, now and later (platform design §49.9): an agent reads
its own entries and those of every group it is in, as the organization in force places it, and when an agent leaves the
structure its group's entries fall back to the group above it. The user's lasting statements become entries at once, without review; learning proposes entries for
one agent like any other candidate. Each turn reads the UserCard, the few entries that matter now in full within a
budget, and an index of the rest, which the agent can read on demand. Replacing an entry is its next version and
withdrawing it retires it, so its history stays. Research results live in reports and measurement defaults in project
settings, not here.
"""

from __future__ import annotations

import json
import time
import uuid
from typing import Literal

from pydantic import Field, field_validator

from raqs.assets import (
    APPLIES_CHARS,
    USERCARD,
    USERCARD_CHARS,
    USERCARD_LINES,
    recall_terms,
)
from raqs.assets import (
    HEADLINE_CHARS as HEADLINE_CHARS,
)
from raqs.assets import (
    LEGACY_MEMORY_KIND as LEGACY_MEMORY_KIND,
)
from raqs.assets import (
    STOPWORDS as STOPWORDS,
)
from raqs.assets import (
    stored_asset_view as stored_asset_view,
)
from raqs.contracts import AssetContent, Refusal, digest
from raqs.instruction_text import check_instruction_text
from raqs.memory_ledger import (
    _bucket_fingerprint as _bucket_fingerprint,
)
from raqs.memory_ledger import (
    _ensure_policy_epoch_triggers as _ensure_policy_epoch_triggers,
)
from raqs.memory_ledger import (
    _hmac_hex,
    _MemoryLedgerMixin,
    _workspace_hmac_key,
    applies_of,
    card_line_content_digest,
    ensure_tables,
    groups_of,
    memory_content_digest,
)
from raqs.memory_ledger import (
    _hmac_list as _hmac_list,
)
from raqs.memory_ledger import (
    _script_flags as _script_flags,
)
from raqs.memory_qualification import MemoryQualification, qualification
from raqs.memory_recall import (
    BUDGET as BUDGET,
)
from raqs.memory_recall import (
    INDEX_BUDGET as INDEX_BUDGET,
)
from raqs.memory_recall import (
    METHOD_BUDGET as METHOD_BUDGET,
)
from raqs.memory_recall import (
    METHOD_INDEX_BUDGET as METHOD_INDEX_BUDGET,
)
from raqs.memory_recall import (
    METHOD_SCOPES,
    REQUIRES,
    REQUIRES_CHARS,
    MemoryAdapter,
    _MemoryRecallMixin,
    headline,
)
from raqs.memory_recall import (
    PINNED as PINNED,
)
from raqs.memory_recall import (
    unmet as unmet,
)

Scope = Literal["user", "organization", "project", "agent", "subtree"]
Kind = Literal["preference", "fact", "decision", "pitfall", "lesson", "method"]

__all__ = [
    "BUDGET",
    "HEADLINE_CHARS",
    "INDEX_BUDGET",
    "LEGACY_MEMORY_KIND",
    "METHOD_BUDGET",
    "METHOD_INDEX_BUDGET",
    "METHOD_SCOPES",
    "PINNED",
    "REQUIRES",
    "REQUIRES_CHARS",
    "USERCARD",
    "USERCARD_CHARS",
    "USERCARD_LINES",
    "Kind",
    "Memory",
    "MemoryAdapter",
    "MemoryEntry",
    "Scope",
    "applies_of",
    "card_line_content_digest",
    "ensure_tables",
    "fitted",
    "groups_left",
    "groups_of",
    "headline",
    "memory_content_digest",
    "method_check",
    "named_agent",
    "queue",
    "unmet",
]


class MemoryEntry(MemoryQualification):
    scope: Scope
    owner: str = Field(default="", max_length=120, description="The project or agent node; empty for the user and for all research")
    kind: Kind
    text: str = Field(min_length=3, max_length=500)
    # Where it holds, when narrower than its scope (an entry's applicability, written with its content).
    applies: str = Field(default="", max_length=APPLIES_CHARS)
    source: dict = Field(default_factory=dict, description="Where it was said: conversation and call")
    replaces: str | None = None
    # A method entry's role condition (platform design §304, RSI reader §7.6): the roles it depends on, in role terms.
    requires: tuple[str, ...] = Field(default=(), max_length=REQUIRES)

    @field_validator("text", "applies")
    @classmethod
    def instruction_boundary(cls, value: str) -> str:
        # Inspect before whitespace normalization can hide a role header or discard control characters.
        check_instruction_text(value, "memory.entry")
        return value

    @field_validator("requires")
    @classmethod
    def role_phrases(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        for phrase in value:
            check_instruction_text(phrase, "memory.entry")
            if not 3 <= len(phrase.strip()) <= REQUIRES_CHARS:
                raise ValueError(f"Each role a method entry depends on is a phrase of 3 to {REQUIRES_CHARS} characters")
        return tuple(phrase.strip() for phrase in value)


def named_agent(assets, text: str) -> str | None:
    """The first roster agent `text` names, by name or id: a method entry says what work needs in terms of roles, so
    retiring, moving or adding a member changes the plan, never the entry (§49.13, §55)."""
    import re

    from raqs.organization import BUILT_IN

    rows = assets.store.db.execute("SELECT id, body FROM assets WHERE active=1 AND json_extract(body, '$.kind')='agent'").fetchall()
    agents = {**BUILT_IN, **{row["id"]: json.loads(row["body"])["name"] for row in rows}}
    lowered = text.lower()
    for identity, name in agents.items():
        if identity.lower() in lowered or re.search(rf"(?<![\w-]){re.escape(name.lower())}(?![\w-])", lowered):
            return f"{name} ({identity})"
    return None


def method_check(assets, text: str, scope: str, requires: tuple[str, ...] | list[str] = ()) -> None:
    """A method entry holds for all research or one project and names no agent (platform design §55), in its text or in
    the roles it depends on (§304)."""
    if scope not in METHOD_SCOPES:
        raise Refusal("method_scope", "A method entry holds for all research or one project; what one agent should do belongs in its own Playbook or memory")
    for words in (text, *requires):
        named = named_agent(assets, words)
        if named:
            raise Refusal("method_names_agent", f"A method entry says what the work needs in terms of roles, not who does it; it names {named}")


def fitted(lines: list[dict], *, allow_evict: bool = False) -> list[dict]:
    """Enforce the UserCard's line and character limits.
    By default (`allow_evict=False`), exceeding capacity raises `Refusal('usercard_full')` rather than silently
    evicting older preferences (which previously caused Turn 1 preferences to look withdrawn and taint history).
    Only legacy `migrate()` passes `allow_evict=True`."""
    kept = list(lines)
    over_lines = len(kept) > USERCARD_LINES
    over_chars = sum(len(line["text"]) for line in kept) > USERCARD_CHARS
    if over_lines or over_chars:
        if not allow_evict:
            raise Refusal(
                "usercard_full",
                f"UserCard is at capacity ({len(kept)}/{USERCARD_LINES} lines, {sum(len(line['text']) for line in kept)}/{USERCARD_CHARS} chars); explicitly replace or forget an existing preference instead of silently evicting older lines",
            )
        while len(kept) > USERCARD_LINES or sum(len(line["text"]) for line in kept) > USERCARD_CHARS:
            kept.pop(0)
    return kept


def queue(store, kind: str, entry: str, detail: dict) -> None:
    """An event for the Memory Maintainer: an entry saved for fewer readers than all research, a group's entries
    fallen back, or (from learning) an entry that did not reach an agent that needed it."""
    ensure_tables(store)
    store.db.execute("INSERT INTO memory_events(kind, entry, detail, created) VALUES(?,?,?,?)", (kind, entry, json.dumps(detail, sort_keys=True), time.time()))
    store._commit()


def groups_left(assets, before, after, reason: str) -> list[dict]:
    """When agents leave the structure (taken out or retired), their groups' entries fall back to the nearest group
    above that is still there, or to all research, as each entry's next version saying why; each goes to the Memory
    Maintainer to review. A move keeps a group: its readers follow the structure."""
    from raqs.organization import ROOT, in_structure

    gone = {name for name in before.nodes if name != ROOT and in_structure(before, name) and not (name in after.nodes and in_structure(after, name))}
    if not gone:
        return []
    moved = []
    for item in assets.catalog("memory_entry"):
        content = item["asset"]["content"]
        reader = content["reader"]
        if reader["scope"] != "subtree" or reader["owner"] not in gone:
            continue
        above = before.nodes[reader["owner"]].parent
        while above is not None and above != ROOT and not (above in after.nodes and in_structure(after, above)):
            above = before.nodes[above].parent if above in before.nodes else None
        scope, owner = ("subtree", above) if above not in (None, ROOT) else ("organization", "")
        was = applies_of(assets, "subtree", reader["owner"])
        asset = AssetContent.model_validate({**item["asset"], "scope": applies_of(assets, scope, owner) if item["asset"]["scope"] == was else item["asset"]["scope"], "content": {**content, "reader": {"scope": scope, "owner": owner}}})
        written = assets.edit_by_user(item["id"], asset, item["version"], f"Its group left the structure ({reason}); it falls back to {'all research' if scope == 'organization' else applies_of(assets, scope, owner)}", source="platform")
        queue(assets.store, "fell_back", item["id"], {"from": reader["owner"], "to": owner or "organization", "version": written["version"]})
        moved.append({"id": item["id"], "to": {"scope": scope, "owner": owner}})
    return moved


class Memory(_MemoryLedgerMixin, _MemoryRecallMixin):
    def __init__(self, app):
        self.app, self.store, self.assets = app, app.store, app.assets
        ensure_tables(self.store)
        self._withdrawn_cache: dict[tuple[int, tuple[tuple[str, str], ...], bool], dict] = {}

    # ---- the UserCard

    def card(self, proposal_id: str | None = None) -> dict:
        """The UserCard in force: its version and lines (none yet: no version, no lines)."""
        try:
            item = (self.assets.read_view(proposal_id) if proposal_id else self.assets).active(USERCARD)
        except Refusal as error:
            if error.code != "asset_missing":
                raise
            return {"version": None, "lines": []}
        return {"version": item["version"], "lines": item["asset"]["content"]["lines"]}

    def _write_card(self, change, reason: str, source: str = "user") -> dict:
        """Apply `change` to the card's lines and write the next version; a concurrent write is read again once."""
        for attempt in range(2):
            card = self.card()
            lines = change([dict(line) for line in card["lines"]])
            asset = AssetContent(kind="usercard", name="UserCard", scope="The user's standing preferences and facts about them", content={"lines": lines})
            try:
                return self.assets.edit_by_user(USERCARD, asset, card["version"], reason, source=source)
            except Refusal as error:
                if error.code != "asset_stale" or attempt:
                    raise
        raise AssertionError("unreachable")

    # ---- saving and withdrawing what the user said

    def _owner(self, entry: MemoryEntry) -> None:
        if entry.scope == "user" and qualification(entry.model_dump()):
            raise Refusal("memory_qualification", "Validity and declared confidence qualify memory entries, not UserCard statements")
        if entry.scope in ("user", "organization") and entry.owner:
            raise Refusal("memory_scope", "What is about the user, or holds for all their research, belongs to no project or agent")
        if entry.scope == "user" and entry.kind not in ("preference", "fact"):
            raise Refusal("memory_kind", "The UserCard holds preferences and facts about the user; a decision or pitfall of the research holds for all research (scope organization) or a project")
        if entry.scope != "user" and entry.kind == "preference":
            raise Refusal("memory_kind", "A preference is about the user: save it with scope user")
        if entry.kind == "method":
            method_check(self.assets, entry.text, entry.scope, entry.requires)
        elif entry.requires:
            raise Refusal("memory_requires", "Only a method entry depends on roles")
        if entry.scope == "project":
            if not entry.owner or self.app.projects.get(entry.owner)["state"] != "active":
                raise Refusal("memory_scope", "Project memory needs the active project it belongs to")
        if entry.scope in ("agent", "subtree"):
            from raqs.organization import ROOT, current, in_structure

            tree, _ = current(self.assets)
            if entry.owner not in tree.nodes:
                raise Refusal("memory_scope", f"No agent {entry.owner} in the organization")
            if entry.scope == "subtree" and entry.owner == ROOT:
                raise Refusal("memory_scope", "The Research Assistant's group is everyone: save it for all research (scope organization)")
            if entry.scope == "subtree" and not in_structure(tree, entry.owner):
                raise Refusal("memory_scope", f"{entry.owner} is out of the structure, so it has no group")

    def save(self, entry: MemoryEntry) -> dict:
        """Keep one lasting statement of the user's: a line of the UserCard, or a memory entry in force at once.
        Replacing an entry of the same scope makes it its next version; the same text again changes nothing.
        Assets, provenance ledger, and maintenance events update atomically in one transaction; retrieval indexes
        derive strictly after commit."""
        ensure_tables(self.store)
        self._owner(entry)
        if self._backfill_requires_confirmation(entry):
            raise Refusal(
                "memory_confirmation_required",
                "Backfilled organization/group rules, updates to existing memories, and scope-limited candidates require confirmation via propose before taking effect",
            )
        text = " ".join(entry.text.split())
        text_norm = text.lower()
        quote_norm = " ".join(str(entry.source.get("quote") or "").split()).lower()
        quote_span = self._parse_quote_span(entry.source)
        backfill_key = self._backfill_source_key(entry)
        said = f"Said in conversation {entry.source.get('conversation', '?')}"

        if entry.scope == "user":
            if entry.replaces is not None and not entry.replaces.startswith("u-"):
                raise Refusal("memory_scope", "A memory is replaced within its own scope")
            with self.store.transaction():
                self._enforce_backfill_conversation_mode(entry)
                if not entry.source.get("user_reconfirmed"):
                    prev_forgot = self._is_direct_save_withdrawn("user", "", text_norm)
                    if prev_forgot is not None:
                        if backfill_key is not None:
                            return {"id": prev_forgot, "skipped": "source_withdrawn"}
                        raise Refusal(
                            "memory_withdrawn",
                            f"This preference matches previously forgotten memory {prev_forgot}; pass source.user_reconfirmed=True to re-authorize explicitly",
                        )
                if backfill_key is not None:
                    ledger_hit = self._backfill_ledger_check(
                        backfill_key,
                        entry.scope,
                        entry.owner,
                        entry.kind,
                        text_norm,
                        quote_norm,
                        quote_span=quote_span,
                    )
                    if ledger_hit is not None:
                        return ledger_hit
                    live_card = self.card()
                    if not entry.replaces:
                        existing_line = next((line for line in live_card["lines"] if line["text"] == text), None)
                        if existing_line is not None:
                            self._backfill_ledger_record(
                                backfill_key,
                                entry.scope,
                                entry.owner,
                                entry.kind,
                                text_norm,
                                existing_line["id"],
                                quote_norm=quote_norm,
                                quote_span=quote_span,
                            )
                            return {
                                "id": existing_line["id"],
                                "version": live_card["version"],
                                "content_digest": card_line_content_digest(existing_line["type"], text),
                                "unchanged": True,
                            }
                        self._enforce_backfill_live_bucket_admission(
                            entry,
                            text,
                            [str(line.get("text") or "") for line in live_card["lines"]],
                        )
                found = {"id": entry.replaces or f"u-{uuid.uuid4().hex[:8]}"}

                def change(lines):
                    if any(line["text"] == text for line in lines) and not entry.replaces:
                        existing_line = next(line for line in lines if line["text"] == text)
                        found["unchanged"] = existing_line["id"]
                        found["unchanged_type"] = existing_line["type"]
                        return lines
                    line = {"id": found["id"], "type": entry.kind, "text": text, "said": entry.source}
                    if entry.replaces:
                        if not any(item["id"] == entry.replaces for item in lines):
                            raise Refusal("memory_missing", f"{entry.replaces} is not a current memory")
                        return fitted([line if item["id"] == entry.replaces else item for item in lines], allow_evict=False)
                    return fitted([*lines, line], allow_evict=False)

                written = self._write_card(change, said)
                if "unchanged" in found:
                    if backfill_key is not None:
                        self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, found["unchanged"], quote_norm=quote_norm, quote_span=quote_span)
                    return {
                        "id": found["unchanged"],
                        "version": written["version"],
                        "content_digest": card_line_content_digest(found["unchanged_type"], text),
                        "unchanged": True,
                    }
                if backfill_key is not None:
                    self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, found["id"], quote_norm=quote_norm, quote_span=quote_span)
                card_digest = card_line_content_digest(entry.kind, text)
                receipt_id = None
                src_conv = str(entry.source.get("conversation") or "").strip()
                src_root = str(entry.source.get("root") or "").strip()
                if src_conv and src_root:
                    receipt_id = self._record_exposure_receipt(
                        conversation=src_conv,
                        root=src_root,
                        memory_id=found["id"],
                        asset_id=USERCARD,
                        version=written["version"],
                        content_digest=card_digest,
                        text=text,
                    )
                return {
                    "id": found["id"],
                    "version": written["version"],
                    "content_digest": card_digest,
                    **({"receipt_id": receipt_id} if receipt_id is not None else {}),
                    **({"replaced": entry.replaces} if entry.replaces else {}),
                }

        asset = AssetContent(
            kind="memory_entry",
            name=headline(text),
            scope=entry.applies.strip() or self._applies(entry),
            content={"text": text, "type": entry.kind, "reader": {"scope": entry.scope, "owner": entry.owner}, "said": entry.source, **qualification(entry.model_dump()), **({"requires": list(entry.requires)} if entry.requires else {})},
        )
        entry_digest = memory_content_digest(entry.kind, text, asset.scope, qualification(entry.model_dump()), entry.requires)
        mutated = False
        with self.store.transaction():
            self._enforce_backfill_conversation_mode(entry)
            if not entry.source.get("user_reconfirmed"):
                prev_forgot = self._is_direct_save_withdrawn(entry.scope, entry.owner, text_norm)
                if prev_forgot is not None:
                    if backfill_key is not None:
                        return {"id": prev_forgot, "skipped": "source_withdrawn"}
                    raise Refusal(
                        "memory_withdrawn",
                        f"This memory matches previously forgotten entry {prev_forgot}; pass source.user_reconfirmed=True to re-authorize explicitly",
                    )
            if backfill_key is not None:
                ledger_hit = self._backfill_ledger_check(
                    backfill_key,
                    entry.scope,
                    entry.owner,
                    entry.kind,
                    text_norm,
                    quote_norm,
                    quote_span=quote_span,
                )
                if ledger_hit is not None:
                    return ledger_hit
            src_conv = str(entry.source.get("conversation") or "").strip()
            src_root = str(entry.source.get("root") or "").strip()
            if entry.replaces:
                old = self._entry(entry.replaces)
                if (old["reader"]["scope"], old["reader"]["owner"]) != (entry.scope, entry.owner):
                    raise Refusal("memory_scope", "A memory is replaced within its own scope")
                written = self.assets.edit_by_user(entry.replaces, asset, old["version"], said)
                if backfill_key is not None:
                    self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, entry.replaces, quote_norm=quote_norm, quote_span=quote_span)
                receipt_id = (
                    self._record_exposure_receipt(
                        conversation=src_conv,
                        root=src_root,
                        memory_id=entry.replaces,
                        asset_id=entry.replaces,
                        version=written["version"],
                        content_digest=entry_digest,
                        text=text,
                    )
                    if src_conv and src_root
                    else None
                )
                mutated = True
                result = {
                    "id": entry.replaces,
                    "version": written["version"],
                    "content_digest": entry_digest,
                    **({"receipt_id": receipt_id} if receipt_id is not None else {}),
                    "replaced": entry.replaces,
                }
            else:
                live_bucket_entries = [
                    item
                    for item in self._entries([(entry.scope, entry.owner)])
                    if (item["reader"]["scope"], item["reader"]["owner"]) == (entry.scope, entry.owner)
                ]
                existing_match = next(
                    (item for item in live_bucket_entries if item["text"] == text and qualification(item) == qualification(entry.model_dump())),
                    None,
                )
                if existing_match is not None:
                    if backfill_key is not None:
                        self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, existing_match["id"], quote_norm=quote_norm, quote_span=quote_span)
                    return {
                        "id": existing_match["id"],
                        "version": existing_match["version"],
                        "content_digest": existing_match["content_digest"],
                        "unchanged": True,
                    }
                if backfill_key is not None:
                    self._enforce_backfill_live_bucket_admission(
                        entry,
                        text,
                        [item["text"] for item in live_bucket_entries if item["validity"] == "current"],
                    )
                memory_id = "memory-" + uuid.uuid4().hex[:10]
                written = self.assets.edit_by_user(memory_id, asset, None, said)
                if backfill_key is not None:
                    self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, memory_id, quote_norm=quote_norm, quote_span=quote_span)
                receipt_id = (
                    self._record_exposure_receipt(
                        conversation=src_conv,
                        root=src_root,
                        memory_id=memory_id,
                        asset_id=memory_id,
                        version=written["version"],
                        content_digest=entry_digest,
                        text=text,
                    )
                    if src_conv and src_root
                    else None
                )
                # Who else should read it is the Memory Maintainer's to decide; all research is as wide as it goes.
                if entry.scope != "organization":
                    queue(self.store, "saved", memory_id, {"scope": entry.scope, "owner": entry.owner})
                mutated = True
                result = {
                    "id": memory_id,
                    "version": written["version"],
                    "content_digest": entry_digest,
                    **({"receipt_id": receipt_id} if receipt_id is not None else {}),
                }
        if mutated:
            self._sync_index()
        return result

    def propose_backfill(self, entry: MemoryEntry, reason: str) -> dict:
        """Submit a high-blast-radius backfill candidate (organization rule, rule update/replacement, or
        user-narrowed scope candidate) into the engine's unified proposal queue for explicit user confirmation.
        Leaves active assets, recall, and retrieval index completely untouched until confirmed via `app.decide`."""
        ensure_tables(self.store)
        self._owner(entry)
        reason_clean = reason.strip()[:600]
        if not reason_clean:
            raise Refusal("memory_reason", "Say why this memory change needs confirmation")
        backfill_key = self._backfill_source_key(entry)
        if backfill_key is None:
            raise Refusal("memory_backfill", "A backfill confirmation proposal requires origin='memory_backfill' and source_key")
        text = " ".join(entry.text.split())
        text_norm = text.lower()
        quote_norm = " ".join(str(entry.source.get("quote") or "").split()).lower()
        quote_span = self._parse_quote_span(entry.source)

        with self.store.transaction():
            self._enforce_backfill_conversation_mode(entry)
            if not entry.source.get("user_reconfirmed"):
                prev_forgot = self._is_direct_save_withdrawn(
                    "user" if entry.scope == "user" else entry.scope,
                    "" if entry.scope == "user" else entry.owner,
                    text_norm,
                )
                if prev_forgot is not None:
                    return {"id": prev_forgot, "skipped": "source_withdrawn"}
            ledger_hit = self._backfill_ledger_check(
                backfill_key,
                entry.scope,
                entry.owner,
                entry.kind,
                text_norm,
                quote_norm,
                quote_span=quote_span,
                allow_ambiguous=True,
            )
            if ledger_hit is not None:
                return ledger_hit

            if entry.scope == "user":
                if entry.replaces is not None and not entry.replaces.startswith("u-"):
                    raise Refusal("memory_scope", "A memory is replaced within its own scope")
                card = self.card()
                lines = [dict(line) for line in card["lines"]]
                if not entry.replaces:
                    existing_line = next((line for line in lines if line["text"] == text), None)
                    if existing_line is not None:
                        self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, existing_line["id"], quote_norm=quote_norm, quote_span=quote_span)
                        return {"id": existing_line["id"], "unchanged": True}
                line_id = entry.replaces or ("u-" + digest({"origin": "memory_backfill", "source_key": backfill_key, "kind": entry.kind, "text": text_norm})[:8])
                new_line = {"id": line_id, "type": entry.kind, "text": text, "said": entry.source}
                if entry.replaces:
                    if not any(item["id"] == entry.replaces for item in lines):
                        raise Refusal("memory_missing", f"{entry.replaces} is not a current memory")
                    next_lines = [new_line if item["id"] == entry.replaces else item for item in lines]
                else:
                    next_lines = fitted([*lines, new_line])
                asset_id = USERCARD
                parent_version = card["version"]
                asset = AssetContent(kind="usercard", name="UserCard", scope="The user's standing preferences and facts about them", content={"lines": next_lines})
            else:
                if entry.replaces:
                    old = self._entry(entry.replaces)
                    if (old["reader"]["scope"], old["reader"]["owner"]) != (entry.scope, entry.owner):
                        raise Refusal("memory_scope", "A memory is replaced within its own scope")
                    asset_id = entry.replaces
                    parent_version = old["version"]
                else:
                    existing_match = next(
                        (item for item in self._entries([(entry.scope, entry.owner)]) if item["text"] == text and qualification(item) == qualification(entry.model_dump())),
                        None,
                    )
                    if existing_match is not None:
                        self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, existing_match["id"], quote_norm=quote_norm, quote_span=quote_span)
                        return {"id": existing_match["id"], "unchanged": True}
                    asset_id = "memory-" + digest({"origin": "memory_backfill", "source_key": backfill_key, "scope": entry.scope, "owner": entry.owner, "kind": entry.kind, "text": text_norm})[:10]
                    parent_version = None
                asset = AssetContent(
                    kind="memory_entry",
                    name=headline(text),
                    scope=entry.applies.strip() or self._applies(entry),
                    content={"text": text, "type": entry.kind, "reader": {"scope": entry.scope, "owner": entry.owner}, "said": entry.source, **qualification(entry.model_dump()), **({"requires": list(entry.requires)} if entry.requires else {})},
                )

            target_id = line_id if entry.scope == "user" else asset_id
            task_id = "backfill-" + digest({"source_key": backfill_key, "asset_id": asset_id, "target_id": target_id})[:16]
            evidence_ref = self.store.put(
                {
                    "origin": "memory_backfill",
                    "conversation": entry.source.get("conversation"),
                    "source": entry.source,
                    "source_key": backfill_key,
                    "scope": entry.scope,
                    "owner": entry.owner,
                    "kind": entry.kind,
                    "text": text,
                    "text_norm": text_norm,
                    "target_id": target_id,
                    "replaces": entry.replaces,
                    "reason": reason_clean,
                },
                kind="memory_backfill",
                scope="search",
                task_id=task_id,
            )
            proposed = self.assets.propose(task_id, asset_id, asset, [evidence_ref], reason_clean, parent_version=parent_version)
            if proposed["state"] == "rejected":
                self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, target_id, withdrawn_at=time.time(), quote_norm=quote_norm, quote_span=quote_span)
                return {"id": target_id, "skipped": "source_withdrawn"}
            if proposed["state"] == "adopted":
                self._backfill_ledger_record(backfill_key, entry.scope, entry.owner, entry.kind, text_norm, target_id, quote_norm=quote_norm, quote_span=quote_span)
                return {"id": target_id, "unchanged": True}
            has_review = any(e["kind"] == "proposal_review" and e["body"].get("passed") for e in self.store.events(proposed["proposal_id"]))
            if not has_review:
                self.assets.record_review(
                    proposed["proposal_id"],
                    "memory_backfill",
                    [{"aspect": "confirmation", "verdict": "awaiting_user_confirmation", "reasons": reason_clean}],
                    True,
                )
            return {
                "proposal_id": proposed["proposal_id"],
                "asset_id": asset_id,
                "parent_version": parent_version,
                "candidate_version": proposed["candidate_version"],
                "state": proposed["state"],
                "pending_confirmation": True,
            }

    def _backfill_proposal_delta(self, proposal: dict) -> dict | None:
        """Identify the exact single `(source_key, scope, owner, kind, text_norm, target_id)` introduced by a
        confirmation-gated backfill proposal, NEVER matching unrelated prior UserCard lines or earlier versions."""
        asset = proposal["body"]["asset"]
        kind = asset.get("kind")
        # 1. Authoritative path: read the `memory_backfill` evidence artifact stored in `proposal["refs"]`.
        for ref in proposal.get("refs") or []:
            try:
                meta = self.store.artifact_meta(ref)
                if meta.get("kind") != "memory_backfill":
                    continue
                body = self.store.artifact(ref)
            except Exception:
                continue
            if not isinstance(body, dict) or body.get("origin") != "memory_backfill":
                continue
            src = body.get("source") if isinstance(body.get("source"), dict) else {}
            source_key = body.get("source_key") or src.get("source_key")
            if not isinstance(source_key, str) or not source_key.strip():
                continue
            scope = str(body.get("scope") or ("user" if kind == "usercard" else ""))
            owner = str(body.get("owner") or "")
            entry_kind = str(body.get("kind") or ("preference" if kind == "usercard" else ""))
            text_norm = str(body.get("text_norm") or " ".join(str(body.get("text") or "").split()).lower())
            target_id = str(body.get("target_id") or "")
            if not target_id:
                if kind == "usercard":
                    lines = (asset.get("content") or {}).get("lines") or []
                    matched = next(
                        (
                            line
                            for line in lines
                            if (line.get("said") or {}).get("origin") == "memory_backfill"
                            and (line.get("said") or {}).get("source_key") == source_key.strip()
                            and " ".join(str(line.get("text") or "").split()).lower() == text_norm
                        ),
                        None,
                    )
                    target_id = str(matched.get("id")) if matched and matched.get("id") else USERCARD
                else:
                    target_id = proposal["asset_id"]
            raw_text = str(body.get("text") or "")
            return {
                "source_key": source_key.strip(),
                "scope": scope,
                "owner": owner,
                "kind": entry_kind,
                "text": raw_text,
                "text_norm": text_norm,
                "target_id": target_id,
                "source": src,
            }

        # 2. Fallback for any proposal lacking an evidence artifact: diff against parent so unrelated lines are skipped.
        if kind == "memory_entry":
            content = asset.get("content") or {}
            said = content.get("said") or {}
            source_key = said.get("source_key") if said.get("origin") == "memory_backfill" else None
            if not isinstance(source_key, str) or not source_key.strip():
                return None
            reader = content.get("reader") or {}
            raw_text = str(content.get("text") or "")
            return {
                "source_key": source_key.strip(),
                "scope": str(reader.get("scope") or ""),
                "owner": str(reader.get("owner") or ""),
                "kind": str(content.get("type") or ""),
                "text": raw_text,
                "text_norm": " ".join(raw_text.split()).lower(),
                "target_id": proposal["asset_id"],
                "source": said,
            }
        if kind == "usercard":
            parent_lines: dict[str, dict] = {}
            if proposal.get("parent"):
                try:
                    parent_item = self.assets.resolve(f"{USERCARD}@{proposal['parent']}")
                    for line in (parent_item["asset"].get("content") or {}).get("lines") or []:
                        if isinstance(line, dict) and line.get("id"):
                            parent_lines[str(line["id"])] = line
                except Exception:
                    pass
            for line in (asset.get("content") or {}).get("lines") or []:
                if not isinstance(line, dict):
                    continue
                lid = str(line.get("id") or "")
                prev = parent_lines.get(lid)
                if prev is not None and prev == line:
                    continue
                said = line.get("said") or {}
                if said.get("origin") != "memory_backfill":
                    continue
                source_key = said.get("source_key")
                if not isinstance(source_key, str) or not source_key.strip():
                    continue
                raw_text = str(line.get("text") or "")
                return {
                    "source_key": source_key.strip(),
                    "scope": "user",
                    "owner": "",
                    "kind": str(line.get("type") or "preference"),
                    "text": raw_text,
                    "text_norm": " ".join(raw_text.split()).lower(),
                    "target_id": lid or USERCARD,
                    "source": said,
                }
        return None

    def sync_backfill_proposal_decision(self, proposal: dict, *, approve: bool, version: str | None = None) -> int | None:
        """Called atomically inside `app.decide()` transaction to synchronize ONLY this proposal's backfill ledger
        delta, durable exposure receipt, & maintenance events without touching unrelated UserCard lines or earlier versions."""
        asset = proposal["body"]["asset"]
        delta = self._backfill_proposal_delta(proposal)
        receipt_id = None
        if delta is not None:
            src = delta.get("source") if isinstance(delta.get("source"), dict) else {}
            quote_norm = " ".join(str(src.get("quote") or "").split()).lower()
            quote_span = self._parse_quote_span(src)
            self._backfill_ledger_record(
                delta["source_key"],
                delta["scope"],
                delta["owner"],
                delta["kind"],
                delta["text_norm"],
                delta["target_id"],
                withdrawn_at=None if approve else time.time(),
                quote_norm=quote_norm,
                quote_span=quote_span,
            )
            if not approve:
                content = asset.get("content") or {}
                if asset.get("kind") == "usercard":
                    cd = card_line_content_digest(delta["kind"], delta.get("text") or "")
                else:
                    cd = memory_content_digest(
                        str(content.get("type") or delta["kind"]),
                        str(content.get("text") or delta.get("text") or ""),
                        str(asset.get("scope") or ""),
                        qualification(content),
                        content.get("requires", []),
                    )
                key = _workspace_hmac_key(self.store)
                text_hmac = _hmac_hex(key, "text", delta["text_norm"]) if delta.get("text_norm") else ""
                self._record_withdrawal(
                    delta["target_id"],
                    cd,
                    "proposal_declined",
                    version=digest(AssetContent.model_validate(asset)),
                    text_hmac=text_hmac,
                    scope=str(delta.get("scope") or ""),
                    owner=str(delta.get("owner") or ""),
                )
            if approve:
                src = delta.get("source") if isinstance(delta.get("source"), dict) else {}
                src_conv = str(src.get("conversation") or "").strip()
                src_root = str(src.get("root") or "").strip()
                if src_conv and src_root:
                    content = asset.get("content") or {}
                    if asset.get("kind") == "usercard":
                        cd = card_line_content_digest(delta["kind"], delta.get("text") or "")
                    else:
                        cd = memory_content_digest(
                            str(content.get("type") or delta["kind"]),
                            str(content.get("text") or delta.get("text") or ""),
                            str(asset.get("scope") or ""),
                            qualification(content),
                            content.get("requires", []),
                        )
                    receipt_id = self._record_exposure_receipt(
                        conversation=src_conv,
                        root=src_root,
                        memory_id=delta["target_id"],
                        asset_id=proposal["asset_id"],
                        version=version,
                        content_digest=cd,
                        text=delta.get("text") or str(content.get("text") or ""),
                    )
        elif not approve and asset.get("kind") == "memory_entry":
            # Also record proposal_declined tombstones on non-backfill memory_entry declines (W3-RQ2-P2-04).
            content = asset.get("content") or {}
            reader = content.get("reader") or {}
            text_norm = " ".join(str(content.get("text") or "").split()).lower()
            key = _workspace_hmac_key(self.store)
            text_hmac = _hmac_hex(key, "text", text_norm) if text_norm else ""
            cd = memory_content_digest(
                str(content.get("type") or ""),
                str(content.get("text") or ""),
                str(asset.get("scope") or ""),
                qualification(content),
                content.get("requires", []),
            )
            self._record_withdrawal(
                proposal["asset_id"],
                cd,
                "proposal_declined",
                version=digest(AssetContent.model_validate(asset)),
                text_hmac=text_hmac,
                scope=str(reader.get("scope") or ""),
                owner=str(reader.get("owner") or ""),
            )
        if approve and asset.get("kind") == "memory_entry" and proposal.get("parent") is None:
            reader = (asset.get("content") or {}).get("reader") or {}
            scope, owner = str(reader.get("scope") or ""), str(reader.get("owner") or "")
            if scope and scope != "organization":
                queue(self.store, "saved", proposal["asset_id"], {"scope": scope, "owner": owner})
        return receipt_id

    def sync_backfill_proposal_take_back(self, proposal: dict) -> None:
        """Called atomically inside `app.take_back()` transaction so taking back an adopted memory proposal tombstones
        the taken-back version and marks ONLY this proposal's `(source_key, target_id)` delta withdrawn — never
        withdrawing still-valid prior versions or unrelated UserCard lines restored by the take-back."""
        asset = proposal["body"]["asset"]
        prop_version = digest(AssetContent.model_validate(asset))
        delta = self._backfill_proposal_delta(proposal)
        if delta is not None:
            src = delta.get("source") if isinstance(delta.get("source"), dict) else {}
            quote_norm = " ".join(str(src.get("quote") or "").split()).lower()
            quote_span = self._parse_quote_span(src)
            self._backfill_ledger_mark_source_withdrawn(delta["source_key"], delta["target_id"])
            self._backfill_ledger_record(
                delta["source_key"],
                delta["scope"],
                delta["owner"],
                delta["kind"],
                delta["text_norm"],
                delta["target_id"],
                withdrawn_at=time.time(),
                quote_norm=quote_norm,
                quote_span=quote_span,
            )
            content = asset.get("content") or {}
            if asset.get("kind") == "usercard":
                cd = card_line_content_digest(delta["kind"], delta.get("text") or "")
            else:
                cd = memory_content_digest(
                    str(content.get("type") or delta["kind"]),
                    str(content.get("text") or delta.get("text") or ""),
                    str(asset.get("scope") or ""),
                    qualification(content),
                    content.get("requires", []),
                )
            key = _workspace_hmac_key(self.store)
            text_hmac = _hmac_hex(key, "text", delta["text_norm"]) if delta.get("text_norm") else ""
            self._record_withdrawal(
                delta["target_id"],
                cd,
                "proposal_taken_back",
                version=prop_version,
                text_hmac=text_hmac,
                scope=str(delta.get("scope") or ""),
                owner=str(delta.get("owner") or ""),
            )
        elif asset.get("kind") == "memory_entry":
            content = asset.get("content") or {}
            reader = content.get("reader") or {}
            text_norm = " ".join(str(content.get("text") or "").split()).lower()
            key = _workspace_hmac_key(self.store)
            text_hmac = _hmac_hex(key, "text", text_norm) if text_norm else ""
            cd = memory_content_digest(
                str(content.get("type") or ""),
                str(content.get("text") or ""),
                str(asset.get("scope") or ""),
                qualification(content),
                content.get("requires", []),
            )
            self._record_withdrawal(
                proposal["asset_id"],
                cd,
                "proposal_taken_back",
                version=prop_version,
                text_hmac=text_hmac,
                scope=str(reader.get("scope") or ""),
                owner=str(reader.get("owner") or ""),
            )

    def _sync_index(self) -> None:
        """Keep the memory retrieval index current right after a write and embed small pending batches when idle,
        eliminating the 15s cold-vector blind spot on freshly saved memories."""
        from raqs.process import computing

        retrieval = getattr(self.app, "retrieval", None)
        if retrieval is None:
            return
        retrieval.refresh(MemoryAdapter(self))
        embedder = retrieval.embedder
        if retrieval.mode != "lexical" and embedder is not None and not (embedder.unavailable and not embedder.loaded) and not computing():
            retrieval.embed_pending(16)

    def _purge_index(self, memory_id: str) -> None:
        """Hard penetration: immediately purge a withdrawn/retired memory from `memory` and any legacy `asset` /
        `asset_hints` retrieval rows (plus FTS5 b-tree rebuild) so zero ghost chunks, vectors, or FTS5 hits survive."""
        retrieval = getattr(self.app, "retrieval", None)
        if retrieval is None:
            return
        retrieval.remove("memory", memory_id)
        for kind in ("asset", "asset_hints"):
            rows = retrieval.db.execute(
                "SELECT id FROM retrieval_docs WHERE kind=? AND (id=? OR id LIKE ?)",
                (kind, memory_id, f"{memory_id}@%"),
            ).fetchall()
            for row in rows:
                retrieval.remove(kind, row["id"])
        retrieval.rebuild_fts()

    def _applies(self, entry: MemoryEntry) -> str:
        return applies_of(self.assets, entry.scope, entry.owner, self.app.projects)

    def _record_constituent_withdrawals(
        self,
        entry_id: str,
        content: dict,
        reason: str,
        *,
        version: str = "",
        change_id: int | None = None,
        granularity: Literal["entity", "retire", "version"] = "entity",
    ) -> None:
        """Propagate withdrawal tombstones to all merged constituent entries so rolling back a merged constituent
        can never resurrect a forgotten/retired merged memory (W3-RQ-MEM-01)."""
        sources = content.get("sources")
        if not isinstance(sources, list) or not sources:
            return
        key = _workspace_hmac_key(self.store)
        seen: set[str] = {entry_id}
        for src in sources:
            if not isinstance(src, dict):
                continue
            cid = str(src.get("entry") or "").strip()
            if not cid or cid in seen:
                continue
            seen.add(cid)
            c_text_norm = " ".join(str(src.get("text") or "").split()).lower()
            c_hmac = _hmac_hex(key, "text", c_text_norm) if c_text_norm else ""
            self._backfill_ledger_mark_withdrawn(cid, change_id=change_id)
            self._record_withdrawal(
                cid,
                "*",
                reason,
                version=version,
                change_id=change_id,
                granularity=granularity,
                text_hmac=c_hmac,
                scope=str(src.get("scope") or ""),
                owner=str(src.get("owner") or ""),
            )

    def forget(self, memory_id: str, scopes: list[tuple[str, str]] | None = None) -> dict:
        """Withdraw an entry the user took back; its history keeps it. `scopes` are those the asking conversation
        reads: nothing outside them can be withdrawn from there."""
        ensure_tables(self.store)
        key = _workspace_hmac_key(self.store)
        if memory_id.startswith("u-"):
            if scopes is not None and ("user", "") not in {tuple(scope) for scope in scopes}:
                raise Refusal("memory_scope", "That memory is not one this conversation reads")
            with self.store.transaction():
                target_line = next((line for line in self.card()["lines"] if line["id"] == memory_id), None)
                if target_line is None:
                    raise Refusal("memory_missing", f"{memory_id} is not a current memory")
                text_norm = " ".join(str(target_line.get("text") or "").split()).lower()
                text_hmac = _hmac_hex(key, "text", text_norm)
                self._write_card(lambda lines: [line for line in lines if line["id"] != memory_id], "The user took it back")
                self._backfill_ledger_mark_withdrawn(memory_id)
                self._record_withdrawal(
                    memory_id,
                    "*",
                    "user_forget",
                    granularity="entity",
                    text_hmac=text_hmac,
                    scope="user",
                    owner="",
                )
            return {"id": memory_id, "withdrawn": True}
        with self.store.transaction():
            entry = self._entry(memory_id)
            active_content = self.assets.active(memory_id)["asset"].get("content") or {}
            if scopes is not None and (entry["reader"]["scope"], entry["reader"]["owner"]) not in self.readable(scopes):
                raise Refusal("memory_scope", "That memory is not one this conversation reads")
            text_norm = " ".join(str(entry.get("text") or "").split()).lower()
            text_hmac = _hmac_hex(key, "text", text_norm)
            self.assets.retire(memory_id, "The user took it back")
            self._backfill_ledger_mark_withdrawn(memory_id)
            self._record_withdrawal(
                memory_id,
                "*",
                "user_forget",
                version=entry["version"],
                granularity="entity",
                text_hmac=text_hmac,
                scope=str(entry["reader"]["scope"]),
                owner=str(entry["reader"]["owner"]),
            )
            self._record_constituent_withdrawals(
                memory_id,
                active_content,
                "user_forget",
                version=entry["version"],
                granularity="entity",
            )
        self._purge_index(memory_id)
        return {"id": memory_id, "withdrawn": True}

    # ---- the Memory Maintainer's work (platform design §49.9)
    #
    # The Maintainer decides who reads an entry; these operations hold it to the evidence. Evidence is the platform's
    # own records, never prose: other entries (the same point held by other agents) and memory events (a fallback, or
    # from learning an entry that did not reach an agent that needed it). Each operation is one change, recorded with
    # its reason and evidence, that the user can take back whole.

    def events(self, pending: bool = True, limit: int = 50) -> list[dict]:
        ensure_tables(self.store)
        rows = self.store.db.execute(f"SELECT * FROM memory_events {'WHERE handled IS NULL' if pending else ''} ORDER BY id LIMIT ?", (limit,))
        return [{"id": row["id"], "kind": row["kind"], "entry": row["entry"], "detail": json.loads(row["detail"]), "created": row["created"], "handled": row["handled"], "outcome": row["outcome"]} for row in rows]

    def handle(self, event_ids: list[int], outcome: str) -> dict:
        """Events the Maintainer has dealt with, and what it decided, in a sentence."""
        ensure_tables(self.store)
        if not outcome.strip():
            raise Refusal("memory_event", "Say what was decided")
        for event_id in event_ids:
            row = self.store.db.execute("SELECT handled FROM memory_events WHERE id=?", (event_id,)).fetchone()
            if row is None:
                raise Refusal("memory_event", f"No memory event {event_id}")
        self.store.db.executemany("UPDATE memory_events SET handled=?, outcome=? WHERE id=? AND handled IS NULL", [(time.time(), outcome.strip()[:600], event_id) for event_id in event_ids])
        self.store._commit()
        return {"handled": list(event_ids)}

    def all_entries(self) -> list[dict]:
        """Every entry in force with who reads it and where it was said, newest first: what the Maintainer and the
        memory page read."""
        rows = []
        for item in self.assets.catalog("memory_entry"):
            content = item["asset"]["content"]
            rows.append({**self._row(item), "said": content.get("said", {}), "sources": content.get("sources", []), "conflict": content.get("conflict")})
        return sorted(rows, key=lambda row: -row["created"])

    def similar(self, memory_id: str, limit: int = 5) -> list[dict]:
        """Entries held for other readers that share the most terms with this one: where the same point may be held
        twice, for the Maintainer to read and decide."""
        entry = self._entry(memory_id)
        terms = recall_terms(f"{entry['headline']} {entry['text']}")
        mine = (entry["reader"]["scope"], entry["reader"]["owner"])
        scored = []
        for row in self.all_entries():
            if row["id"] == memory_id or (row["reader"]["scope"], row["reader"]["owner"]) == mine:
                continue
            shared = len(terms & recall_terms(f"{row['headline']} {row['text']}"))
            if shared >= 2:
                scored.append((shared, row))
        scored.sort(key=lambda item: (-item[0], -item[1]["created"]))
        return [{**row, "shared_terms": shared} for shared, row in scored[:limit]]

    def unreadable(self, text: str, node: str, project: str | None = None, limit: int = 5) -> list[dict]:
        """Entries that bear on `text` but that `node`, working in `project`, cannot read: what learning looks through
        for an entry that did not reach an agent that needed it (platform design §49.9). Another project's entries are
        among them; whether one should reach further is the Memory Maintainer's to decide."""
        readable = self.readable([("user", ""), ("agent", node), *([("project", project)] if project else [])])
        rows = [row for row in self.all_entries() if row["validity"] == "current" and (row["reader"]["scope"], row["reader"]["owner"]) not in readable]
        scores = self._about(text, rows)
        scored = [(scores[row["id"]], row) for row in rows if scores.get(row["id"], 0) > 0]
        scored.sort(key=lambda item: (-item[0], -item[1]["created"]))
        return [row for _, row in scored[:limit]]

    def uses(self, memory_id: str) -> list[dict]:
        """Where an entry was shown, listed or read: by which agent, in how many requests, and when last."""
        rows = self.store.db.execute(
            "SELECT node, kind, COUNT(DISTINCT root) AS requests, MAX(at) AS last FROM work_facts WHERE asset_id=? GROUP BY node, kind ORDER BY node, kind",
            (memory_id,),
        )
        return [dict(row) for row in rows]

    def changes(self, limit: int = 100) -> list[dict]:
        """The Maintainer's changes, newest first, each entry with what it said before the change, so an entry a merge
        retired still reads as itself."""
        ensure_tables(self.store)
        rows = self.store.db.execute("SELECT * FROM memory_changes ORDER BY id DESC LIMIT ?", (limit,)).fetchall()

        def said(item: dict) -> dict:
            version = item["before"] or item["after"]
            row = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (item["id"], version)).fetchone() if version else None
            return {**item, "headline": json.loads(row["body"])["name"] if row else None}

        return [{"id": row["id"], "kind": row["kind"], "reason": row["reason"], "evidence": json.loads(row["evidence"]), "entries": [said(item) for item in json.loads(row["entries"])], "created": row["created"], "taken_back": row["taken_back"]} for row in rows]

    def _members(self, tree, evidence: list[str]) -> tuple[set[str], set[str]]:
        """The agents and projects the evidence shows the point held by or needed in: an entry's owner, an event's
        agent. Evidence that is not a record of the platform's is refused."""
        nodes, projects = set(), set()
        for ref in evidence:
            if ref.startswith("event-"):
                ensure_tables(self.store)
                row = self.store.db.execute("SELECT kind, entry, detail FROM memory_events WHERE id=?", (ref.removeprefix("event-"),)).fetchone() if ref.removeprefix("event-").isdigit() else None
                if row is None:
                    raise Refusal("memory_evidence", f"No memory event {ref}")
                detail = json.loads(row["detail"])
                if detail.get("node"):
                    nodes.add(detail["node"])
                continue
            reader = self._entry_any(ref)["reader"]
            if reader["scope"] in ("agent", "subtree"):
                nodes.add(reader["owner"])
            elif reader["scope"] == "project":
                projects.add(reader["owner"])
        return nodes, projects

    def _entry_any(self, memory_id: str) -> dict:
        """An entry in force, or retired since (a merge's sources are)."""
        try:
            return self._entry(memory_id)
        except Refusal:
            history = self.assets.history(memory_id) if self.store.db.execute("SELECT 1 FROM assets WHERE id=?", (memory_id,)).fetchone() else None
            if not history or history["versions"][0]["asset"]["kind"] != "memory_entry":
                raise Refusal("memory_evidence", f"{memory_id} is not a memory entry") from None
            latest = history["versions"][0]
            return self._row({"id": memory_id, "version": latest["version"], "created": latest["created"], "asset": latest["asset"]})

    @staticmethod
    def _covers(tree, outer: tuple[str, str], inner: tuple[str, str]) -> bool:
        """Whether every agent that reads `inner` reads `outer`."""
        if outer == inner or outer[0] == "organization":
            return True
        if inner[0] == "project" or outer[0] in ("project", "agent"):
            return False
        return outer[1] in groups_of(tree, inner[1])

    def _widening(self, tree, target: tuple[str, str], nodes: set[str], projects: set[str]) -> None:
        """The evidence a wider reach needs: two agents inside the new group; for all research, agents from two
        top-level groups, or the point held in two projects."""
        from raqs.organization import ROOT

        if target[0] == "subtree":
            inside = {node for node in nodes if target[1] in groups_of(tree, node)}
            if len(inside) < 2:
                raise Refusal("memory_evidence", f"Widening to a group needs the point held by or needed in at least two agents of that group; the evidence shows {len(inside)}")
        elif target[0] == "organization":
            tops = {(groups_of(tree, node) or [ROOT])[-1] for node in nodes if node in tree.nodes}
            if len(tops) < 2 and len(projects) < 2:
                raise Refusal("memory_evidence", "Widening to all research needs the point held by or needed in agents of at least two top-level groups, or in two projects")

    def _change(self, kind: str, reason: str, evidence: list[str], writes: list[tuple[str, str | None, str | None]]) -> dict:
        """Record one change: for each entry, the version before and after (None after: retired)."""
        ensure_tables(self.store)
        entries = [{"id": memory_id, "before": before, "after": after} for memory_id, before, after in writes]
        cursor = self.store.db.execute("INSERT INTO memory_changes(kind, reason, evidence, entries, created) VALUES(?,?,?,?,?)", (kind, reason, json.dumps(evidence), json.dumps(entries), time.time()))
        self.store._commit()
        return {"change": cursor.lastrowid, "kind": kind, "entries": entries}

    @staticmethod
    def _dry(kind: str, entries: list[tuple[str, str]]) -> dict:
        """A change checked and not written (the Maintainer in shadow, platform design §61.7): every check ran, refusals
        included, and nothing changed, so there is no change id and no version after."""
        return {"change": None, "kind": kind, "entries": [{"id": memory_id, "before": before, "after": None} for memory_id, before in entries], "dry_run": True}

    def _write(
        self,
        entry: dict,
        reader: tuple[str, str],
        text: str | None,
        extra: dict,
        reason: str,
        *,
        reset_applies: bool = False,
    ) -> str:
        item = self.assets.active(entry["id"])
        content = {**item["asset"]["content"], **extra, "reader": {"scope": reader[0], "owner": reader[1]}, **({"text": text} if text else {})}
        was = applies_of(self.assets, entry["reader"]["scope"], entry["reader"]["owner"], self.app.projects)
        applies = applies_of(self.assets, reader[0], reader[1], self.app.projects) if (reset_applies or item["asset"]["scope"] == was) else item["asset"]["scope"]
        asset = AssetContent.model_validate({**item["asset"], "name": headline(content["text"]), "scope": applies, "content": content})
        return self.assets.edit_by_user(entry["id"], asset, item["version"], reason, source="maintainer")["version"]

    def rescope(self, memory_id: str, scope: str, owner: str, reason: str, evidence: list[str], dry_run: bool = False) -> dict:
        """Widen an entry to a group or all research on the evidence, or narrow it inside its readers."""
        from raqs.organization import current

        ensure_tables(self.store)
        if not reason.strip():
            raise Refusal("memory_reason", "Say why")
        if scope == "user":
            raise Refusal("memory_scope", "Only the user's own words go on the UserCard")
        entry, (tree, _) = self._entry(memory_id), current(self.assets)
        now, target = (entry["reader"]["scope"], entry["reader"]["owner"]), (scope, owner)
        self._owner(MemoryEntry(scope=scope, owner=owner, kind="fact", text="placeholder"))
        if entry["kind"] == "method" and scope not in METHOD_SCOPES:
            raise Refusal("method_scope", "A method entry holds for all research or one project")
        if now == target:
            raise Refusal("memory_scope", "It already has those readers")
        text_norm = " ".join(str(entry.get("text") or "").split()).lower()
        withdrawn_target = self._is_direct_save_withdrawn(scope, owner, text_norm)
        if withdrawn_target is not None:
            raise Refusal(
                "memory_withdrawn",
                f"Cannot rescope {memory_id} into ({scope}, {owner}): matches previously withdrawn memory {withdrawn_target}",
            )
        if self._covers(tree, target, now):
            nodes, projects = self._members(tree, evidence)
            if now[0] in ("agent", "subtree"):
                nodes.add(now[1])
            elif now[0] == "project":
                projects.add(now[1])
            self._widening(tree, target, nodes, projects)
            kind = "widen"
        elif self._covers(tree, now, target) or now[0] == "organization":
            kind = "narrow"
        else:
            raise Refusal("memory_scope", "A change of readers either widens the entry to readers that include its current ones, or narrows it inside them")
        if dry_run:
            return self._dry(kind, [(memory_id, entry["version"])])
        with self.store.transaction():
            after = self._write(entry, target, None, {}, reason)
            recorded = self._change(kind, reason, evidence, [(memory_id, entry["version"], after)])
        self._sync_index()
        return recorded

    def merge(
        self,
        memory_ids: list[str],
        scope: str,
        owner: str,
        text: str | None,
        reason: str,
        dry_run: bool = False,
        *,
        expected_versions: dict[str, str] | None = None,
    ) -> dict:
        """The same point held by several agents becomes one entry at the smallest reach covering them all, with every
        source kept across successive merges; the others retire into it, and ledger ownership moves reversibly in the
        same transaction.

        When folding narrower duplicate(s) into an existing entry that already covers the target scope, the engine
        strictly preserves the existing broader entry's text, kind, and applies—only migrating lineage/sources and
        retiring duplicates (altering broader-scope wording requires an explicit confirmed proposal)."""
        from raqs.organization import current

        ensure_tables(self.store)
        unique_ids = list(dict.fromkeys(memory_ids))
        if len(unique_ids) < 2:
            raise Refusal("memory_merge", "A merge takes two entries or more")
        if not reason.strip():
            raise Refusal("memory_reason", "Say what the merged entry says and why")
        if scope == "user":
            raise Refusal("memory_scope", "Only the user's own words go on the UserCard")
        norm_text = " ".join((text or "").split())
        target = (scope, owner)

        with self.store.transaction():
            tree, _ = current(self.assets)
            entries = [self._entry(memory_id) for memory_id in unique_ids]
            by_id = {entry["id"]: entry for entry in entries}
            if not dry_run:
                if not isinstance(expected_versions, dict) or set(expected_versions.keys()) != set(unique_ids):
                    raise Refusal(
                        "memory_version_conflict",
                        "Merge requires complete expected_versions covering every input memory entry",
                    )
            if expected_versions is not None:
                for mid, expected_ver in expected_versions.items():
                    current_entry = by_id.get(mid)
                    if current_entry is None or current_entry["version"] != expected_ver:
                        raise Refusal("memory_version_conflict", f"{mid} changed before merge committed")
            if any(qualification(entry) != qualification(entries[0]) for entry in entries[1:]):
                raise Refusal("memory_qualification", "Merge entries only when their validity and declared confidence qualifications agree; keep differently qualified entries separate")
            for entry in entries:
                if not self._covers(tree, target, (entry["reader"]["scope"], entry["reader"]["owner"])):
                    raise Refusal("memory_scope", f"{entry['id']} has readers outside the merged entry's")
                self.validate_version_activation(entry["id"], entry["version"])
            nodes, projects = self._members(tree, [entry["id"] for entry in entries])
            covering = [e for e in entries if self._covers(tree, (e["reader"]["scope"], e["reader"]["owner"]), target)]
            if covering:
                # Whenever any input already covers `target` (folding narrower duplicates OR deduplicating entries
                # already at/above `target`, including organization-to-organization merges), strictly preserve a
                # selected covering entry's exact text, kind, and applies—never silently invent novel wording!
                first = next((e for e in covering if (e["reader"]["scope"], e["reader"]["owner"]) == target), covering[0])
                if norm_text:
                    matched_covering = next((e for e in covering if " ".join(e["text"].split()) == norm_text), None)
                    if matched_covering is None:
                        raise Refusal(
                            "memory_merge_rewrite",
                            "Merging into an existing scope preserves a selected covering entry's exact text, kind, and applies; omit text (or match one covering entry's exact wording) to deduplicate and migrate sources, or propose a version change for user confirmation",
                        )
                    first = matched_covering
                final_text: str | None = None
                check_text = first["text"]
                reset_applies = False
            else:
                if text is None or not norm_text:
                    raise Refusal("memory_reason", "Say what the merged entry says and why")
                self._widening(tree, target, nodes, projects)
                first = entries[0]
                final_text = norm_text
                # Validate the original request before flattened whitespace can hide a role header.
                check_text = text
                reset_applies = (first["reader"]["scope"], first["reader"]["owner"]) != target
            self._owner(MemoryEntry(scope=scope, owner=owner, kind=first["kind"], text=check_text))
            merged_text_norm = " ".join(str(check_text or "").split()).lower()
            withdrawn_merged = self._is_direct_save_withdrawn(scope, owner, merged_text_norm)
            if withdrawn_merged is not None:
                raise Refusal(
                    "memory_withdrawn",
                    f"Cannot merge into ({scope}, {owner}): matches previously withdrawn memory {withdrawn_merged}",
                )
            if dry_run:
                return self._dry("merge", [(entry["id"], entry["version"]) for entry in entries])

            rest = [e for e in entries if e["id"] != first["id"]]
            ordered_entries = [first, *rest]
            # Flatten ALL prior `sources` across successive merges losslessly (never truncating past 20),
            # preserving each constituent's own wording, kind, scope, and content_digest so lineage is strictly
            # distinguished from active text/scope support.
            sources: list[dict] = []
            seen_source_entries: set[str] = set()
            for entry in ordered_entries:
                active_content = self.assets.active(entry["id"])["asset"]["content"]
                existing_sources = active_content.get("sources")
                if isinstance(existing_sources, list) and existing_sources:
                    for src in existing_sources:
                        src_entry = src.get("entry") if isinstance(src, dict) else None
                        if isinstance(src_entry, str):
                            if src_entry in seen_source_entries:
                                continue
                            seen_source_entries.add(src_entry)
                        sources.append(src)
                else:
                    if entry["id"] not in seen_source_entries:
                        seen_source_entries.add(entry["id"])
                        sources.append(
                            {
                                "entry": entry["id"],
                                "owner": entry["reader"]["owner"],
                                "scope": entry["reader"]["scope"],
                                "kind": entry["kind"],
                                "text": entry["text"],
                                "applies": entry["applies"],
                                "requires": entry["requires"],
                                "qualifications": qualification(entry),
                                "content_digest": entry["content_digest"],
                                "said": active_content.get("said", {}),
                            }
                        )
            applied_scope = applies_of(self.assets, *target, self.app.projects) if reset_applies else first["applies"]
            requirement = self._requirement(
                kind=first["kind"], text=check_text, applies=applied_scope, reader=target,
                requires=first["requires"], qualifications=qualification(first),
            )
            support = [
                src for src in sources
                if isinstance(src, dict) and self._source_provably_endorses_requirement(src, requirement)
            ]
            after = self._write(
                first,
                target,
                final_text,
                {"sources": sources, "support": support, "merge_mode": "covering" if covering else "widened"},
                reason,
                reset_applies=reset_applies,
            )
            writes = [(first["id"], first["version"], after)]
            for entry in rest:
                self.assets.retire(entry["id"], f"Merged into {first['id']}: {reason}")
                writes.append((entry["id"], entry["version"], None))
            recorded = self._change("merge", reason, [entry["id"] for entry in ordered_entries], writes)
            change_id = recorded["change"]
            for entry in rest:
                moved_rows = self.store.db.execute(
                    "SELECT id, entry_id FROM memory_backfill_ledger WHERE entry_id=? AND withdrawn_at IS NULL",
                    (entry["id"],),
                ).fetchall()
                for ledger_row in moved_rows:
                    self.store.db.execute(
                        "INSERT INTO memory_backfill_ledger_moves(change_id, ledger_id, prev_entry_id, next_entry_id) VALUES(?,?,?,?)",
                        (change_id, ledger_row["id"], ledger_row["entry_id"], first["id"]),
                    )
                    self.store.db.execute(
                        "UPDATE memory_backfill_ledger SET entry_id=? WHERE id=?",
                        (first["id"], ledger_row["id"]),
                    )
        for entry in rest:
            self._purge_index(entry["id"])
        self._sync_index()
        return recorded

    def mark_conflict(self, first: str, second: str, note: str, dry_run: bool = False) -> dict:
        """Two entries that say different things where their readers overlap: each says so, and the narrower one is the
        one to follow until it is settled."""
        ensure_tables(self.store)
        if not note.strip():
            raise Refusal("memory_reason", "Say where they disagree")
        a, b = self._entry(first), self._entry(second)
        if dry_run:
            return self._dry("conflict", [(a["id"], a["version"]), (b["id"], b["version"])])
        with self.store.transaction():
            writes = []
            for entry, other in ((a, b), (b, a)):
                after = self._write(entry, (entry["reader"]["scope"], entry["reader"]["owner"]), None, {"conflict": {"with": other["id"], "note": note.strip()[:300]}}, f"Conflicts with {other['id']}: {note}")
                writes.append((entry["id"], entry["version"], after))
            recorded = self._change("conflict", note, [first, second], writes)
        self._sync_index()
        return recorded

    def retire_entry(self, memory_id: str, reason: str, evidence: list[str], dry_run: bool = False) -> dict:
        ensure_tables(self.store)
        if not reason.strip():
            raise Refusal("memory_reason", "Say why")
        entry = self._entry(memory_id)
        if dry_run:
            return self._dry("retire", [(memory_id, entry["version"])])
        with self.store.transaction():
            active_content = self.assets.active(memory_id)["asset"].get("content") or {}
            self.assets.retire(memory_id, reason)
            recorded = self._change("retire", reason, evidence, [(memory_id, entry["version"], None)])
            self._backfill_ledger_mark_withdrawn(memory_id, change_id=recorded["change"])
            key = _workspace_hmac_key(self.store)
            text_norm = " ".join(str(entry.get("text") or "").split()).lower()
            self._record_withdrawal(
                memory_id,
                "*",
                "maintainer_retire",
                version=entry["version"],
                change_id=recorded["change"],
                granularity="retire",
                text_hmac=_hmac_hex(key, "text", text_norm) if text_norm else "",
                scope=str(entry["reader"]["scope"]),
                owner=str(entry["reader"]["owner"]),
            )
            self._record_constituent_withdrawals(
                memory_id,
                active_content,
                "maintainer_retire",
                version=entry["version"],
                change_id=recorded["change"],
                granularity="retire",
            )
        self._purge_index(memory_id)
        return recorded

    def take_back(self, change_id: int, reason: str) -> dict:
        """One change undone as a whole: each entry back to the version before it, while it is still what the change
        left. Validates every reactivated version through the unified Memory activation guard so source-invalidated
        or withdrawn constituents are never resurrected; for merges, computes each member's lawful state independently
        (restoring valid members and retiring invalidated ones) and migrates ledger ownership back in one commit."""
        ensure_tables(self.store)
        kept_retired: list[str] = []
        purged_ids: list[str] = []
        with self.store.transaction():
            row = self.store.db.execute("SELECT * FROM memory_changes WHERE id=?", (change_id,)).fetchone()
            if row is None:
                raise Refusal("memory_change", f"No memory change {change_id}")
            if row["taken_back"]:
                raise Refusal("memory_change", "That change was already taken back")
            entries = json.loads(row["entries"])
            for item in entries:
                active = self.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (item["id"],)).fetchone()
                if (active[0] if active else None) != item["after"]:
                    raise Refusal("change_overwritten", f"{item['id']} changed after this change, so it cannot be taken back alone")

            if row["kind"] == "merge":
                _, kept_retired, purged_ids, _ = self._unwind_merge_in_tx(change_id, entries, f"Taken back: {reason}")
            else:
                exempt = change_id if row["kind"] == "retire" else None
                for item in entries:
                    self.validate_version_activation(item["id"], item["before"], exempt_change_id=exempt)
                for item in entries:
                    self.assets.rollback(item["id"], item["before"], f"Taken back: {reason}")
                if row["kind"] == "retire":
                    self.store.db.execute(
                        "UPDATE memory_backfill_ledger SET withdrawn_at=NULL, withdrawn_change_id=NULL WHERE withdrawn_change_id=?",
                        (change_id,),
                    )
                    self.store.db.execute(
                        "DELETE FROM memory_withdrawals WHERE withdrawn_change_id=?",
                        (change_id,),
                    )
                self.store.db.execute("UPDATE memory_changes SET taken_back=? WHERE id=?", (time.time(), change_id))
        for mem_id in purged_ids:
            self._purge_index(mem_id)
        self._sync_index()
        return {"change": change_id, "taken_back": True, **({"kept_retired": kept_retired} if kept_retired else {})}

    # ---- the earlier memory table

    def migrate(self) -> int:
        """Memory rows from before it moved onto the asset plane become UserCard lines and memory entries, oldest
        first, keeping where they were said; a decision or pitfall saved about the user holds for all research. The
        table is dropped when done, so running it again changes nothing."""
        if not self.store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").fetchone():
            return 0
        rows = self.store.db.execute("SELECT * FROM memories WHERE superseded_by IS NULL ORDER BY created").fetchall()
        moved = 0
        for row in rows:
            scope, kind = row["scope"], row["kind"]
            if scope == "user" and kind in ("decision", "pitfall"):
                scope = "organization"
            if scope != "user" and kind == "preference":
                kind = "fact"
            source = json.loads(row["source"] or "{}")
            text = " ".join(row["text"].split())
            if scope == "user":
                line = {"id": f"u-{uuid.uuid4().hex[:8]}", "type": kind, "text": text[:300], "said": source}
                if not any(item["text"] == line["text"] for item in self.card()["lines"]):
                    self._write_card(lambda lines, line=line: fitted([*lines, line], allow_evict=True), "Memory moved to the UserCard", source="migration")
            else:
                asset = AssetContent(
                    kind="memory_entry",
                    name=headline(text),
                    scope=self._applies(MemoryEntry(scope=scope, owner=row["owner"], kind=kind, text=text)) if scope != "project" or self._project_active(row["owner"]) else "Work in a project",
                    content={"text": text, "type": kind, "reader": {"scope": scope, "owner": row["owner"]}, "said": source},
                )
                self.assets.edit_by_user("memory-" + row["id"].removeprefix("mem-"), asset, None, "Memory moved to memory entries", source="migration")
            moved += 1
        self.store.db.execute("DROP TABLE memories")
        self.store.db.commit()
        return moved

    def _project_active(self, project: str) -> bool:
        try:
            return self.app.projects.get(project)["state"] == "active"
        except Refusal:
            return False
