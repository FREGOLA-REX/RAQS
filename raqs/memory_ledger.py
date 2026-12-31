"""Workspace-scoped 256-bit HMAC zero-plaintext backfill ledger, conversation fences, exposure receipts,
withdrawal tombstones, and version reactivation guards (extracted from `raqs/memory.py` by change reason)."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import time
from typing import TYPE_CHECKING, Literal

from raqs.assets import (
    STOPWORDS,
    USERCARD,
    recall_terms,
    stored_asset_view,
)
from raqs.contracts import AssetContent, Refusal, digest
from raqs.memory_qualification import qualification

if TYPE_CHECKING:
    from raqs.memory import MemoryEntry


def _workspace_hmac_key(store) -> bytes:
    """Return (or lazily create with 0600 perms) the workspace-scoped 256-bit HMAC key used to store zero-plaintext
    fingerprints in `memory_backfill_ledger`, `memory_exposure_receipts`, and `memory_withdrawals`."""
    cached = getattr(store, "_memory_hmac_key", None)
    if isinstance(cached, bytes) and len(cached) == 32:
        return cached
    key_path = store.root / "memory_hmac.key"
    if key_path.exists():
        raw = key_path.read_bytes()
        if len(raw) >= 32:
            key = raw[:32]
            store._memory_hmac_key = key
            return key
    key = secrets.token_bytes(32)
    key_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(key_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, key)
    finally:
        os.close(fd)
    try:
        os.chmod(key_path, 0o600)
    except OSError:
        pass
    store._memory_hmac_key = key
    return key


_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\ufeff\u00ad]+")
_EDGE_PUNCT_CHARS = ".,;:!?。，；：！？\"'`~*_—–-"


def _canonical_text_norm(value: str) -> str:
    """Strip zero-width/invisible padding, collapse whitespace, lowercase, and trim outer punctuation."""
    cleaned = _ZERO_WIDTH_RE.sub("", str(value or ""))
    collapsed = " ".join(cleaned.split()).lower()
    trimmed = collapsed.strip(_EDGE_PUNCT_CHARS).strip()
    return trimmed or collapsed


def _hmac_hex(key: bytes, domain: str, value: str) -> str:
    normalized = _canonical_text_norm(value) if domain == "text" else value
    return hmac.new(key, f"{domain}\0{normalized}".encode("utf-8"), hashlib.sha256).hexdigest()


def _hmac_list(key: bytes, domain: str, values: set[str]) -> list[str]:
    return sorted({_hmac_hex(key, domain, v) for v in values if v})


def _script_flags(terms: set[str]) -> str:
    has_latin = any(any("a" <= ch <= "z" for ch in t) for t in terms)
    has_cjk = any(any("\u4e00" <= ch <= "\u9fff" for ch in t) for t in terms)
    return ("L" if has_latin else "") + ("C" if has_cjk else "")


def memory_content_digest(
    kind: str,
    text: str,
    applies: str = "",
    qual: dict | None = None,
    requires: tuple[str, ...] | list[str] = (),
) -> str:
    """Canonical digest of a memory_entry's model-visible semantics. Metadata-only edits (conflict marks,
    folding-merge lineage/sources, approval rationale) preserve this digest identically."""
    return digest(
        {
            "asset_kind": "memory_entry",
            "kind": str(kind or ""),
            "text": " ".join(str(text or "").split()),
            "applies": " ".join(str(applies or "").split()),
            "qualification": dict(qual or {}),
            "requires": list(requires or ()),
        }
    )[:24]


def card_line_content_digest(line_type: str, text: str) -> str:
    """Canonical digest of a single UserCard line's model-visible semantics."""
    return digest(
        {
            "asset_kind": "usercard_line",
            "kind": str(line_type or ""),
            "text": " ".join(str(text or "").split()),
        }
    )[:24]


def _bucket_fingerprint(scope: str, owner: str, items: list[dict]) -> str:
    return digest({"scope": scope, "owner": owner, "items": sorted(items, key=lambda item: item["id"])})[:24]


def groups_of(tree, node: str) -> list[str]:
    """The groups an agent is in: its own and each one above it below the root; none out of the structure."""
    from raqs.organization import ROOT, in_structure

    found = []
    while node in tree.nodes and node != ROOT and in_structure(tree, node):
        found.append(node)
        node = tree.nodes[node].parent
    return found


def applies_of(assets, scope: str, owner: str, projects=None) -> str:
    """Where an entry holds by default: its readers in words."""
    if scope == "organization":
        return "All research"
    if scope == "project":
        return f"Work in the project {(projects.get(owner).get('name') if projects else None) or owner}"
    from raqs.organization import BUILT_IN

    # By its latest version: an agent just retired is still named as the user knew it.
    try:
        name = BUILT_IN.get(owner) or assets.history(owner)["versions"][0]["asset"]["name"]
    except Refusal:
        name = owner
    return f"The work of {name}'s group" if scope == "subtree" else f"The work of {name}"


def _ensure_policy_epoch_triggers(store) -> None:
    if getattr(store, "_memory_policy_triggers_ready", False):
        return
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assets'").fetchone():
        return
    store.db.executescript("""
    CREATE TRIGGER IF NOT EXISTS trg_assets_policy_epoch_ins AFTER INSERT ON assets BEGIN
      UPDATE memory_policy_meta SET value = value + 1 WHERE key = 'policy_epoch';
    END;
    CREATE TRIGGER IF NOT EXISTS trg_assets_policy_epoch_upd AFTER UPDATE ON assets BEGIN
      UPDATE memory_policy_meta SET value = value + 1 WHERE key = 'policy_epoch';
    END;
    CREATE TRIGGER IF NOT EXISTS trg_assets_policy_epoch_del AFTER DELETE ON assets BEGIN
      UPDATE memory_policy_meta SET value = value + 1 WHERE key = 'policy_epoch';
    END;
    """)
    store.db.commit()
    store._memory_policy_triggers_ready = True


def ensure_tables(store) -> None:
    if getattr(store, "_memory_tables_ready", False):
        _ensure_policy_epoch_triggers(store)
        return
    if getattr(store, "_transaction_depth", 0):
        raise RuntimeError("ensure_tables() must run before opening a Store transaction")
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS memory_policy_meta (
      key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 1);
    INSERT OR IGNORE INTO memory_policy_meta(key, value) VALUES('policy_epoch', 1);
    CREATE TABLE IF NOT EXISTS memory_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, entry TEXT NOT NULL, detail TEXT NOT NULL,
      created REAL NOT NULL, handled REAL, outcome TEXT);
    CREATE TABLE IF NOT EXISTS memory_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, reason TEXT NOT NULL, evidence TEXT NOT NULL,
      entries TEXT NOT NULL, created REAL NOT NULL, taken_back REAL);
    CREATE TABLE IF NOT EXISTS memory_backfill_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT NOT NULL,
      kind TEXT NOT NULL, text_norm TEXT NOT NULL DEFAULT '', quote_norm TEXT NOT NULL DEFAULT '',
      quote_start INTEGER, quote_end INTEGER, entry_id TEXT NOT NULL,
      origin_entry_id TEXT NOT NULL DEFAULT '', created REAL NOT NULL, withdrawn_at REAL, withdrawn_change_id INTEGER,
      text_hmac TEXT NOT NULL DEFAULT '', quote_hmac TEXT NOT NULL DEFAULT '',
      term_hmacs TEXT NOT NULL DEFAULT '[]', object_hmacs TEXT NOT NULL DEFAULT '[]',
      actions_json TEXT NOT NULL DEFAULT '[]', num_hmacs TEXT NOT NULL DEFAULT '[]',
      quote_term_hmacs TEXT NOT NULL DEFAULT '[]', script_flags TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS memory_backfill_ledger_moves (
      id INTEGER PRIMARY KEY AUTOINCREMENT, change_id INTEGER NOT NULL, ledger_id INTEGER NOT NULL,
      prev_entry_id TEXT NOT NULL, next_entry_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_legacy_turns (
      legacy TEXT NOT NULL, root TEXT NOT NULL, entry_id INTEGER NOT NULL, conversation TEXT NOT NULL,
      PRIMARY KEY (legacy, root));
    CREATE TABLE IF NOT EXISTS memory_conversation_modes (
      conversation TEXT PRIMARY KEY, decisions TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      source_epoch INTEGER NOT NULL DEFAULT 0, control_seq INTEGER NOT NULL DEFAULT 0,
      decisions_seq INTEGER NOT NULL DEFAULT 0, applied_seq INTEGER NOT NULL DEFAULT 0, updated REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_conversation_fence_ops (
      conversation TEXT NOT NULL, seq INTEGER NOT NULL, op_id TEXT NOT NULL DEFAULT '',
      payload_digest TEXT NOT NULL DEFAULT '', applied_at REAL NOT NULL,
      PRIMARY KEY (conversation, seq));
    CREATE TABLE IF NOT EXISTS memory_conversation_source_invalidations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, entry_id INTEGER,
      root TEXT NOT NULL DEFAULT '', up_to_entry_id INTEGER, reason TEXT NOT NULL,
      source_epoch INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, target_id TEXT NOT NULL, content_digest TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '', granularity TEXT NOT NULL DEFAULT 'version',
      reason TEXT NOT NULL, withdrawn_change_id INTEGER,
      withdrawn_at REAL NOT NULL,
      text_hmac TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS memory_exposure_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, root TEXT NOT NULL,
      memory_id TEXT NOT NULL, asset_id TEXT NOT NULL, version TEXT,
      content_digest TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
      text_hmac TEXT NOT NULL DEFAULT '',
      created REAL NOT NULL, acknowledged_at REAL);
    CREATE INDEX IF NOT EXISTS idx_memory_backfill_source ON memory_backfill_ledger(source_key);
    CREATE INDEX IF NOT EXISTS idx_memory_backfill_entry ON memory_backfill_ledger(entry_id);
    CREATE INDEX IF NOT EXISTS idx_memory_backfill_moves_change ON memory_backfill_ledger_moves(change_id);
    CREATE INDEX IF NOT EXISTS idx_memory_source_inv_conv ON memory_conversation_source_invalidations(conversation, entry_id, root);
    CREATE INDEX IF NOT EXISTS idx_memory_withdrawals_target ON memory_withdrawals(target_id, content_digest, version);
    CREATE INDEX IF NOT EXISTS idx_memory_exposure_receipts_pending ON memory_exposure_receipts(conversation, acknowledged_at);
    """)
    cols = {row["name"] for row in store.db.execute("PRAGMA table_info(memory_backfill_ledger)")}
    if "origin_entry_id" not in cols:
        store.db.execute("ALTER TABLE memory_backfill_ledger ADD COLUMN origin_entry_id TEXT NOT NULL DEFAULT ''")
        store.db.execute("UPDATE memory_backfill_ledger SET origin_entry_id = entry_id WHERE origin_entry_id = ''")
    if "withdrawn_change_id" not in cols:
        store.db.execute("ALTER TABLE memory_backfill_ledger ADD COLUMN withdrawn_change_id INTEGER")
    if "quote_norm" not in cols:
        store.db.execute("ALTER TABLE memory_backfill_ledger ADD COLUMN quote_norm TEXT NOT NULL DEFAULT ''")
    if "quote_start" not in cols:
        store.db.execute("ALTER TABLE memory_backfill_ledger ADD COLUMN quote_start INTEGER")
    if "quote_end" not in cols:
        store.db.execute("ALTER TABLE memory_backfill_ledger ADD COLUMN quote_end INTEGER")
    for col_name, col_def in (
        ("text_hmac", "TEXT NOT NULL DEFAULT ''"),
        ("quote_hmac", "TEXT NOT NULL DEFAULT ''"),
        ("term_hmacs", "TEXT NOT NULL DEFAULT '[]'"),
        ("object_hmacs", "TEXT NOT NULL DEFAULT '[]'"),
        ("actions_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("num_hmacs", "TEXT NOT NULL DEFAULT '[]'"),
        ("quote_term_hmacs", "TEXT NOT NULL DEFAULT '[]'"),
        ("script_flags", "TEXT NOT NULL DEFAULT ''"),
    ):
        if col_name not in cols:
            store.db.execute(f"ALTER TABLE memory_backfill_ledger ADD COLUMN {col_name} {col_def}")
    store.db.execute("CREATE INDEX IF NOT EXISTS idx_memory_backfill_text_hmac ON memory_backfill_ledger(source_key, text_hmac)")

    receipt_cols = {row["name"] for row in store.db.execute("PRAGMA table_info(memory_exposure_receipts)")}
    if "text_hmac" not in receipt_cols:
        store.db.execute("ALTER TABLE memory_exposure_receipts ADD COLUMN text_hmac TEXT NOT NULL DEFAULT ''")

    mode_cols = {row["name"] for row in store.db.execute("PRAGMA table_info(memory_conversation_modes)")}
    if "source_epoch" not in mode_cols:
        store.db.execute("ALTER TABLE memory_conversation_modes ADD COLUMN source_epoch INTEGER NOT NULL DEFAULT 0")
    if "control_seq" not in mode_cols:
        store.db.execute("ALTER TABLE memory_conversation_modes ADD COLUMN control_seq INTEGER NOT NULL DEFAULT 0")
    if "decisions_seq" not in mode_cols:
        store.db.execute("ALTER TABLE memory_conversation_modes ADD COLUMN decisions_seq INTEGER NOT NULL DEFAULT 0")
        store.db.execute("UPDATE memory_conversation_modes SET decisions_seq = control_seq")
    if "applied_seq" not in mode_cols:
        store.db.execute("ALTER TABLE memory_conversation_modes ADD COLUMN applied_seq INTEGER NOT NULL DEFAULT 0")
        store.db.execute("UPDATE memory_conversation_modes SET applied_seq = control_seq")
    fence_op_cols = {row["name"] for row in store.db.execute("PRAGMA table_info(memory_conversation_fence_ops)")}
    if "op_id" not in fence_op_cols:
        store.db.execute("ALTER TABLE memory_conversation_fence_ops ADD COLUMN op_id TEXT NOT NULL DEFAULT ''")
    if "payload_digest" not in fence_op_cols:
        store.db.execute("ALTER TABLE memory_conversation_fence_ops ADD COLUMN payload_digest TEXT NOT NULL DEFAULT ''")
    withdrawal_cols = {row["name"] for row in store.db.execute("PRAGMA table_info(memory_withdrawals)")}
    if "granularity" not in withdrawal_cols:
        store.db.execute("ALTER TABLE memory_withdrawals ADD COLUMN granularity TEXT NOT NULL DEFAULT 'version'")
    for col_name, col_def in (
        ("text_hmac", "TEXT NOT NULL DEFAULT ''"),
        ("scope", "TEXT NOT NULL DEFAULT ''"),
        ("owner", "TEXT NOT NULL DEFAULT ''"),
    ):
        if col_name not in withdrawal_cols:
            store.db.execute(f"ALTER TABLE memory_withdrawals ADD COLUMN {col_name} {col_def}")
    store.db.execute("CREATE INDEX IF NOT EXISTS idx_memory_withdrawals_hmac ON memory_withdrawals(reason, text_hmac, scope, owner)")

    # Migrate any pre-HMAC plaintext rows in `memory_backfill_ledger` and `memory_exposure_receipts` into 256-bit
    # workspace HMAC digests and scrub raw plaintext columns to '' (idempotent).
    legacy_ledger = store.db.execute(
        "SELECT id, text_norm, quote_norm, text_hmac FROM memory_backfill_ledger WHERE text_norm != '' OR quote_norm != ''"
    ).fetchall()
    if legacy_ledger:
        key = _workspace_hmac_key(store)
        for row in legacy_ledger:
            tn = str(row["text_norm"] or "")
            qn = str(row["quote_norm"] or "")
            th = str(row["text_hmac"] or "") or (_hmac_hex(key, "text", tn) if tn else "")
            qh = _hmac_hex(key, "quote", qn) if qn else ""
            terms_raw = _MemoryLedgerMixin._backfill_candidate_terms(tn) if tn else set()
            objs_raw = terms_raw - _MemoryLedgerMixin._ACTION_STOPWORDS
            acts, nums = _MemoryLedgerMixin._extract_requirement_facets(tn) if tn else (set(), set())
            qterms = recall_terms(qn) if qn else set()
            store.db.execute(
                """
                UPDATE memory_backfill_ledger
                SET text_norm='', quote_norm='', text_hmac=?, quote_hmac=?,
                    term_hmacs=?, object_hmacs=?, actions_json=?, num_hmacs=?,
                    quote_term_hmacs=?, script_flags=?
                WHERE id=?
                """,
                (
                    th,
                    qh,
                    json.dumps(_hmac_list(key, "term", terms_raw)),
                    json.dumps(_hmac_list(key, "term", objs_raw)),
                    json.dumps(sorted(acts)),
                    json.dumps(_hmac_list(key, "num", nums)),
                    json.dumps(_hmac_list(key, "qterm", qterms)),
                    _script_flags(terms_raw),
                    row["id"],
                ),
            )
    legacy_receipts = store.db.execute(
        "SELECT id, text, text_hmac FROM memory_exposure_receipts WHERE text != ''"
    ).fetchall()
    if legacy_receipts:
        key = _workspace_hmac_key(store)
        for row in legacy_receipts:
            raw_text = str(row["text"] or "")
            th = str(row["text_hmac"] or "") or _hmac_hex(key, "text", " ".join(raw_text.split()).lower())
            store.db.execute(
                "UPDATE memory_exposure_receipts SET text='', text_hmac=? WHERE id=?",
                (th, row["id"]),
            )

    # Semantically lift legacy pre-granularity withdrawal rows by their action reason (idempotent across upgrades)
    # so upgraded DBs enforce the exact same entity/retirement constraints as freshly written tombstones.
    store.db.execute(
        """
        UPDATE memory_withdrawals
        SET granularity='entity', content_digest='*'
        WHERE reason IN ('user_forget', 'retired', 'retired_with_joint')
          AND (granularity != 'entity' OR content_digest != '*')
        """
    )
    store.db.execute(
        """
        UPDATE memory_withdrawals
        SET granularity='retire', content_digest='*'
        WHERE reason = 'maintainer_retire'
          AND (granularity != 'retire' OR content_digest != '*')
        """
    )
    store.db.execute(
        """
        UPDATE memory_withdrawals
        SET granularity='entity'
        WHERE content_digest='*' AND reason != 'maintainer_retire' AND granularity='version'
        """
    )
    store.db.commit()
    _ensure_policy_epoch_triggers(store)
    store._memory_tables_ready = True


class _MemoryLedgerMixin:
    def _policy_epoch(self) -> int:
        ensure_tables(self.store)
        row = self.store.db.execute("SELECT value FROM memory_policy_meta WHERE key='policy_epoch'").fetchone()
        return int(row["value"]) if row is not None else 0

    def _backfill_source_key(self, entry: MemoryEntry) -> str | None:
        if entry.source.get("origin") != "memory_backfill":
            return None
        key = entry.source.get("source_key")
        return key.strip() if isinstance(key, str) and key.strip() else None

    @staticmethod
    def _backfill_requires_confirmation(entry: MemoryEntry) -> bool:
        """Hard engine boundary: background backfill may NEVER silently activate organization/group rules,
        overwrite existing rules (`replaces`), or auto-apply candidates flagged as user-narrowed/confirmation-required."""
        if entry.source.get("origin") != "memory_backfill":
            return False
        return entry.scope in ("organization", "subtree") or entry.replaces is not None or bool(entry.source.get("requires_confirmation"))

    @staticmethod
    def _backfill_candidate_terms(text: str, extra_ignore: set[str] | None = None) -> set[str]:
        """Extract distinctive lexical/numeric terms (EN + CJK bigrams + normalized numbers) for candidate-level
        non-resurrection matching so forgetting Candidate A blocks rephrased replays of A without blocking an
        independent Candidate B extracted from the same user turn."""
        import re

        generic = STOPWORDS | {
            "use", "using", "used", "uses", "always", "never", "prefer", "prefers", "preferred", "default",
            "project", "rule", "rules", "memory", "should", "must", "need", "needs", "rephrased",
            "项目", "偏好", "默认", "使用", "统一", "规则", "记住", "以后", "后续",
        }
        if extra_ignore:
            generic = generic | extra_ignore
        lowered = text.lower()
        nums = {m.rstrip("%") for m in re.findall(r"\d+(?:\.\d+)?%?", lowered)}
        short_stop = {"in", "on", "of", "to", "at", "by", "or", "an", "as", "is", "be", "do", "no", "if", "so", "up", "we", "he", "me", "my", "us", "it"}
        short_codes = {m for m in re.findall(r"(?<![a-z0-9])[a-z]{2}(?![a-z0-9])", lowered) if m not in short_stop}
        raw = recall_terms(lowered) | nums | short_codes
        distinctive = raw - generic
        return distinctive if distinctive else (raw - STOPWORDS)

    @staticmethod
    def _quotes_overlap(qa: str, qb: str) -> bool:
        if not qa or not qb:
            return False
        if qa == qb:
            return True
        shorter, longer = (qa, qb) if len(qa) <= len(qb) else (qb, qa)
        if len(shorter) >= 4 and shorter in longer:
            return True
        ta = recall_terms(qa)
        tb = recall_terms(qb)
        denom = min(len(ta), len(tb))
        return denom > 0 and len(ta & tb) / denom >= 0.5

    def _owner_ignore_terms(self, scope: str, owner: str) -> set[str]:
        if scope != "project" or not owner:
            return set()
        try:
            name = self.app.projects.get(owner).get("name") or ""
        except Exception:
            name = ""
        return recall_terms(f"{owner} {name}")

    @staticmethod
    def _same_script_disjoint(ta: set[str], tb: set[str]) -> bool:
        """True when two requirement texts are both in the same script family (both Latin or both CJK) and share zero
        distinctive terms—meaning they express distinct requirements even if they came from one composite sentence."""
        if not ta or not tb or (ta & tb):
            return False
        fa, fb = _script_flags(ta), _script_flags(tb)
        return ("L" in fa and "L" in fb) or ("C" in fa and "C" in fb)

    @staticmethod
    def _parse_quote_span(source: dict | None) -> tuple[int, int] | None:
        if not isinstance(source, dict):
            return None
        raw = source.get("quote_span")
        if not isinstance(raw, dict):
            return None
        start, end = raw.get("start"), raw.get("end")
        if (
            isinstance(start, int)
            and not isinstance(start, bool)
            and isinstance(end, int)
            and not isinstance(end, bool)
            and 0 <= start < end
        ):
            return (start, end)
        return None

    def _same_scope_topic_overlap(self, scope: str, owner: str, text: str, live_texts: list[str]) -> bool:
        """Authoritative Engine-side same-scope topic overlap check executed inside `Memory.save()`'s SQLite
        transaction so concurrent writes between Studio snapshot and commit can NEVER silently dual-activate
        conflicting same-scope rules."""
        cand_norm = " ".join(str(text or "").split()).lower()
        extra_ignore = self._owner_ignore_terms(scope, owner)
        cand_terms = self._backfill_candidate_terms(cand_norm, extra_ignore)
        if len(cand_terms) < 2:
            return False
        for existing_text in live_texts:
            exist_norm = " ".join(str(existing_text or "").split()).lower()
            if not exist_norm or exist_norm == cand_norm:
                continue
            exist_terms = self._backfill_candidate_terms(exist_norm, extra_ignore)
            if len(exist_terms) < 2:
                continue
            shared = len(cand_terms & exist_terms)
            if shared < 2:
                continue
            union = len(cand_terms | exist_terms)
            jaccard = shared / union if union else 0.0
            min_ratio = shared / min(len(cand_terms), len(exist_terms))
            if (shared >= 3 and jaccard >= 0.4) or (shared >= 2 and jaccard >= 0.4) or (shared >= 2 and min_ratio >= 0.6):
                return True
        return False

    def _bucket_version(self, scope: str, owner: str, proposal_id: str | None = None) -> str:
        """Deterministic point-in-time fingerprint of all active memories in a single `(scope, owner)` bucket."""
        if scope == "user":
            return _bucket_fingerprint(
                "user",
                "",
                [
                    {
                        "id": str(line.get("id") or ""),
                        "cd": card_line_content_digest(str(line.get("type") or ""), str(line.get("text") or "")),
                    }
                    for line in self.card(proposal_id)["lines"]
                ],
            )
        rows = [
            row
            for row in self._entries([(scope, owner)], proposal_id)
            if (row["reader"]["scope"], row["reader"]["owner"]) == (scope, owner)
            and row["validity"] == "current"
            and row["kind"] != "method"
        ]
        return _bucket_fingerprint(
            scope,
            owner,
            [
                {
                    "id": row["id"],
                    "v": row["version"],
                    "cd": row["content_digest"],
                }
                for row in rows
            ],
        )

    def _enforce_backfill_live_bucket_admission(self, entry: MemoryEntry, text: str, live_texts: list[str]) -> None:
        """Transactional Engine admission check for direct backfill saves:
        1. Checks live same-scope topic overlap inside `BEGIN IMMEDIATE` -> `memory_confirmation_required`.
        2. Checks optional `bucket_version` CAS against live bucket fingerprint -> `memory_snapshot_stale`."""
        if self._same_scope_topic_overlap(entry.scope, entry.owner, text, live_texts):
            raise Refusal(
                "memory_confirmation_required",
                "same_scope_topic_overlap: live same-scope memory overlaps this backfill candidate and requires user confirmation",
            )
        expected_bucket_version = entry.source.get("bucket_version")
        if isinstance(expected_bucket_version, str) and expected_bucket_version.strip():
            live_bv = self._bucket_version(entry.scope, entry.owner)
            if live_bv != expected_bucket_version.strip():
                raise Refusal(
                    "memory_snapshot_stale",
                    f"Target scope bucket ({entry.scope}:{entry.owner}) changed since backfill snapshot ({expected_bucket_version.strip()} -> {live_bv}); re-verify against live snapshot",
                )

    _ACTION_STOPWORDS = frozenset(
        {
            "exclude", "excluding", "excluded", "omit", "skip", "ban", "forbid", "prohibit", "avoid",
            "report", "display", "show", "list", "highlight", "flag", "summarize", "separate", "output", "export", "track",
            "cap", "limit", "max", "maximum", "ceiling", "min", "minimum", "floor", "above",
            "format", "apply", "set", "assume", "charge", "calculate", "adopt",
            "排除", "剔除", "不要", "禁止", "过滤", "去除", "屏蔽", "不得", "纳入", "不纳",
            "报告", "列出", "展示", "汇总", "单独", "标出", "输出", "呈现", "独报",
            "上限", "不超", "超过", "最多", "封顶", "下限", "不低", "低于", "至少", "大于",
            "采用", "设为", "计算",
        }
    )

    def _classify_backfill_candidate(
        self,
        row,
        scope: str,
        owner: str,
        kind: str,
        text_norm: str,
        quote_norm: str = "",
        quote_span: tuple[int, int] | None = None,
    ) -> Literal["match", "distinct", "ambiguous"]:
        """Structured candidate identity classifier operating strictly on 256-bit workspace HMAC digests
        (zero raw plaintext persisted in `memory_backfill_ledger`), using verbatim quote spans, action polarity,
        target objects, and numeric qualifiers:
        - `match`: definite replay/rephrase of the same requirement.
        - `distinct`: provably independent requirement (e.g. '排除 ST 证券' vs '单独报告 ST 持仓').
        - `ambiguous`: shared domain keyword in the same turn/bucket without decisive action/quote separation;
          preserved as pending-decision (escalated to confirmation) rather than silently dropped as `source_withdrawn`."""
        key = _workspace_hmac_key(self.store)
        cur_text_hmac = _hmac_hex(key, "text", text_norm)
        cur_quote_hmac = _hmac_hex(key, "quote", quote_norm) if quote_norm else ""
        prev_text_hmac = str(row["text_hmac"] or "")
        prev_quote_hmac = str(row["quote_hmac"] or "")
        prev_start = row["quote_start"] if "quote_start" in row.keys() else None
        prev_end = row["quote_end"] if "quote_end" in row.keys() else None
        prev_span = (int(prev_start), int(prev_end)) if prev_start is not None and prev_end is not None else None

        if prev_text_hmac and prev_text_hmac == cur_text_hmac:
            return "match"

        extra_ignore = self._owner_ignore_terms(scope, owner)
        ignore_hmacs = {_hmac_hex(key, "term", t) for t in extra_ignore}
        ta = set(json.loads(row["term_hmacs"] or "[]")) - ignore_hmacs
        tb_raw = self._backfill_candidate_terms(text_norm, extra_ignore)
        tb = {_hmac_hex(key, "term", t) for t in tb_raw}
        denom = min(len(ta), len(tb))
        shared = ta & tb
        ratio = (len(shared) / denom) if denom > 0 else 0.0
        same_bucket = (row["scope"], row["owner"], row["kind"]) == (scope, owner, kind)

        obj_a = set(json.loads(row["object_hmacs"] or "[]")) - ignore_hmacs
        obj_b = {_hmac_hex(key, "term", t) for t in (tb_raw - self._ACTION_STOPWORDS)}
        shared_objects = obj_a & obj_b

        prev_actions = set(json.loads(row["actions_json"] or "[]"))
        prev_nums = set(json.loads(row["num_hmacs"] or "[]"))
        cur_actions, cur_nums_raw = self._extract_requirement_facets(text_norm)
        cur_nums = {_hmac_hex(key, "num", n) for n in cur_nums_raw}
        strong_pol = {"exclude", "report", "cap", "floor"}
        pol_a = prev_actions & strong_pol
        pol_b = cur_actions & strong_pol
        actions_conflict = bool(pol_a and pol_b and not (pol_a & pol_b))
        actions_agree = bool(pol_a and pol_b and (pol_a & pol_b))
        nums_conflict = bool(prev_nums and cur_nums and prev_nums != cur_nums)

        prev_q_terms = set(json.loads(row["quote_term_hmacs"] or "[]"))
        cur_q_terms = {_hmac_hex(key, "qterm", t) for t in recall_terms(quote_norm)} if quote_norm else set()

        def _hmac_quotes_overlap() -> bool:
            if not prev_quote_hmac or not cur_quote_hmac:
                return False
            if prev_quote_hmac == cur_quote_hmac:
                return True
            denom_q = min(len(prev_q_terms), len(cur_q_terms))
            return denom_q > 0 and len(prev_q_terms & cur_q_terms) / denom_q >= 0.5

        spans_known = prev_span is not None and quote_span is not None
        spans_overlap = spans_known and (min(prev_span[1], quote_span[1]) > max(prev_span[0], quote_span[0]))
        spans_disjoint = spans_known and not spans_overlap
        quotes_exact = bool(prev_quote_hmac and cur_quote_hmac and prev_quote_hmac == cur_quote_hmac)
        q_ov = _hmac_quotes_overlap()
        quotes_overlap = spans_overlap or (not spans_disjoint and q_ov)
        quotes_disjoint = spans_disjoint or (bool(prev_quote_hmac and cur_quote_hmac) and not q_ov)

        prev_scripts = str(row["script_flags"] or "")
        cur_scripts = _script_flags(tb_raw)
        same_script_disjoint = bool(
            ta
            and tb
            and not shared
            and (("L" in prev_scripts and "L" in cur_scripts) or ("C" in prev_scripts and "C" in cur_scripts))
        )

        # 1. Conflicting action polarity (e.g. `exclude` ST vs `report` ST, `cap` vs `floor`) separates independent clauses.
        if actions_conflict:
            return "ambiguous" if quotes_exact else "distinct"

        # 2. Explicitly disjoint source spans/quotes protect independent clauses in the same user turn.
        if quotes_disjoint:
            if not nums_conflict and (
                (actions_agree and len(shared_objects) >= 1)
                or (len(shared) >= 2 and ratio >= 0.50)
            ):
                return "match"
            return "distinct"

        # 3. Same action polarity + shared target object (e.g. `排除 ST 证券` vs `剔除 ST 股`, `Never include ST` vs `Exclude ST`).
        if actions_agree and len(shared_objects) >= 1 and not nums_conflict:
            return "match"

        # 4. Exact same verbatim quote in the turn.
        if quotes_exact:
            if len(shared) >= 1 and not nums_conflict:
                return "match"
            if same_bucket and not same_script_disjoint and not nums_conflict:
                return "match"
            if same_bucket and nums_conflict:
                return "ambiguous"
            return "distinct"

        # 5. Strong multi-term lexical agreement (or complete object-set match on a concise rephrase) with compatible numbers/actions.
        if not nums_conflict and (
            (len(shared) >= 2 and ratio >= 0.35)
            or (
                same_bucket
                and len(shared_objects) >= 1
                and obj_b
                and shared_objects == obj_b
            )
        ):
            return "match"

        # 6. Overlapping quote + shared object with meaningful term ratio.
        if quotes_overlap and len(shared_objects) >= 1 and ratio >= 0.25 and not nums_conflict:
            return "match"

        # 7. Insufficient evidence to prove either match or independence (e.g. same bucket + shared domain code without
        #    disjoint quotes or distinct action verbs): preserve as `ambiguous` instead of silently dropping!
        if same_bucket and len(shared_objects) >= 1:
            return "ambiguous"

        return "distinct"

    def _backfill_ledger_check(
        self,
        source_key: str,
        scope: str,
        owner: str,
        kind: str,
        text_norm: str,
        quote_norm: str = "",
        *,
        quote_span: tuple[int, int] | None = None,
        allow_ambiguous: bool = False,
    ) -> dict | None:
        source_key = self._ledger_source_key(source_key)
        key = _workspace_hmac_key(self.store)
        text_hmac = _hmac_hex(key, "text", text_norm)
        existing = self.store.db.execute(
            "SELECT entry_id FROM memory_backfill_ledger WHERE source_key=? AND scope=? AND owner=? AND kind=? AND text_hmac=? AND withdrawn_at IS NULL ORDER BY id DESC LIMIT 1",
            (source_key, scope, owner, kind, text_hmac),
        ).fetchone()
        if existing is not None:
            return {"id": existing["entry_id"], "unchanged": True}
        withdrawn_rows = self.store.db.execute(
            """
            SELECT entry_id, scope, owner, kind, text_hmac, quote_hmac,
                   term_hmacs, object_hmacs, actions_json, num_hmacs,
                   quote_term_hmacs, script_flags, quote_start, quote_end
            FROM memory_backfill_ledger
            WHERE source_key=? AND withdrawn_at IS NOT NULL
            ORDER BY id DESC
            """,
            (source_key,),
        ).fetchall()
        ambiguous_match: str | None = None
        for row in withdrawn_rows:
            verdict = self._classify_backfill_candidate(
                row,
                scope,
                owner,
                kind,
                text_norm,
                quote_norm,
                quote_span=quote_span,
            )
            if verdict == "match":
                return {"id": row["entry_id"], "skipped": "source_withdrawn"}
            if verdict == "ambiguous" and ambiguous_match is None:
                ambiguous_match = str(row["entry_id"])
        if ambiguous_match is not None and not allow_ambiguous:
            raise Refusal(
                "memory_confirmation_required",
                f"ambiguous_withdrawn_candidate: candidate shares domain terms with withdrawn memory {ambiguous_match} from the same turn; escalate to confirmation instead of silent suppression or auto-activation",
            )
        return None

    def _backfill_ledger_record(
        self,
        source_key: str,
        scope: str,
        owner: str,
        kind: str,
        text_norm: str,
        entry_id: str,
        *,
        withdrawn_at: float | None = None,
        quote_norm: str = "",
        quote_span: tuple[int, int] | None = None,
    ) -> None:
        source_key = self._ledger_source_key(source_key)
        key = _workspace_hmac_key(self.store)
        text_hmac = _hmac_hex(key, "text", text_norm)
        quote_hmac = _hmac_hex(key, "quote", quote_norm) if quote_norm else ""
        terms_raw = self._backfill_candidate_terms(text_norm, self._owner_ignore_terms(scope, owner))
        objs_raw = terms_raw - self._ACTION_STOPWORDS
        acts, nums = self._extract_requirement_facets(text_norm)
        q_terms = recall_terms(quote_norm) if quote_norm else set()
        term_hmacs_json = json.dumps(_hmac_list(key, "term", terms_raw))
        object_hmacs_json = json.dumps(_hmac_list(key, "term", objs_raw))
        actions_json = json.dumps(sorted(acts))
        num_hmacs_json = json.dumps(_hmac_list(key, "num", nums))
        quote_term_hmacs_json = json.dumps(_hmac_list(key, "qterm", q_terms))
        s_flags = _script_flags(terms_raw)
        q_start = quote_span[0] if quote_span is not None else None
        q_end = quote_span[1] if quote_span is not None else None
        existing = self.store.db.execute(
            "SELECT id, withdrawn_at, quote_hmac, quote_start, quote_end FROM memory_backfill_ledger WHERE source_key=? AND scope=? AND owner=? AND kind=? AND text_hmac=? AND entry_id=? ORDER BY id DESC LIMIT 1",
            (source_key, scope, owner, kind, text_hmac, entry_id),
        ).fetchone()
        if existing is not None:
            updates: list[str] = []
            params: list[object] = []
            if withdrawn_at is not None and existing["withdrawn_at"] is None:
                updates.append("withdrawn_at=?")
                params.append(withdrawn_at)
            if quote_hmac and not existing["quote_hmac"]:
                updates.append("quote_hmac=?")
                params.append(quote_hmac)
                updates.append("quote_term_hmacs=?")
                params.append(quote_term_hmacs_json)
            if q_start is not None and existing["quote_start"] is None:
                updates.append("quote_start=?")
                params.append(q_start)
            if q_end is not None and existing["quote_end"] is None:
                updates.append("quote_end=?")
                params.append(q_end)
            if updates:
                params.append(existing["id"])
                self.store.db.execute(f"UPDATE memory_backfill_ledger SET {', '.join(updates)} WHERE id=?", params)
                self.store._commit()
            return
        self.store.db.execute(
            """
            INSERT INTO memory_backfill_ledger(
              source_key, scope, owner, kind, text_norm, quote_norm, quote_start, quote_end,
              entry_id, origin_entry_id, created, withdrawn_at, withdrawn_change_id,
              text_hmac, quote_hmac, term_hmacs, object_hmacs, actions_json, num_hmacs, quote_term_hmacs, script_flags
            ) VALUES(?,?,?,?,'','',?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?)
            """,
            (
                source_key,
                scope,
                owner,
                kind,
                q_start,
                q_end,
                entry_id,
                entry_id,
                time.time(),
                withdrawn_at,
                text_hmac,
                quote_hmac,
                term_hmacs_json,
                object_hmacs_json,
                actions_json,
                num_hmacs_json,
                quote_term_hmacs_json,
                s_flags,
            ),
        )
        self.store._commit()

    def _backfill_ledger_mark_withdrawn(self, entry_id: str, *, change_id: int | None = None) -> None:
        self.store.db.execute(
            "UPDATE memory_backfill_ledger SET withdrawn_at=?, withdrawn_change_id=? WHERE entry_id=? AND withdrawn_at IS NULL",
            (time.time(), change_id, entry_id),
        )
        self.store._commit()

    def _backfill_ledger_mark_source_withdrawn(self, source_key: str, entry_id: str) -> None:
        """Mark only the specific `(source_key, entry_id)` backfill ledger lineage withdrawn so taking back or
        declining one proposal never revokes unrelated still-valid sources on the same asset (e.g. restored earlier
        versions of a memory entry or other lines on the UserCard)."""
        self.store.db.execute(
            "UPDATE memory_backfill_ledger SET withdrawn_at=? WHERE source_key=? AND entry_id=? AND withdrawn_at IS NULL",
            (time.time(), self._ledger_source_key(source_key), entry_id),
        )
        self.store._commit()

    @staticmethod
    def _parse_entry_int(value: object) -> int | None:
        if isinstance(value, bool) or value is None:
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, str) and value.strip().isdigit():
            return int(value.strip())
        return None

    def bind_legacy_turns(
        self, conversation: str, legacy: str, turns: list[dict], expected_engine_instance_id: str | None,
    ) -> None:
        """Associate pre-UID source identities with exact Studio-owned turns; never claim a numeric conversation."""
        ensure_tables(self.store)
        if not conversation.startswith("conv-") or not legacy.isdecimal():
            raise Refusal("memory_mode", "A legacy turn must bind a numeric key to a durable conversation")
        if expected_engine_instance_id and expected_engine_instance_id != self.store.instance_id:
            raise Refusal("engine_instance_mismatch", "Engine instance changed before binding legacy memory turns")
        purged: list[str] = []
        rolled_back = False
        with self.store.transaction():
            invalidated = False
            for turn in turns:
                root, entry = turn["root"], turn["entry_id"]
                if not root.startswith(legacy + "/") or entry < 1:
                    raise Refusal("memory_mode", "A legacy source requires its original turn")
                prior = self.store.db.execute(
                    "SELECT conversation, entry_id FROM memory_legacy_turns WHERE legacy=? AND root=?", (legacy, root),
                ).fetchone()
                if prior:
                    if prior["conversation"] != conversation or prior["entry_id"] != entry:
                        raise Refusal("memory_legacy_turn_conflict", "The legacy Memory turn has a different owner")
                    continue
                self.store.db.execute(
                    "INSERT INTO memory_legacy_turns(legacy, root, entry_id, conversation) VALUES(?,?,?,?)",
                    (legacy, root, entry, conversation),
                )
                self.store.db.execute(
                    "UPDATE memory_exposure_receipts SET conversation=? WHERE conversation=? AND root=?",
                    (conversation, legacy, root),
                )
                self.store.db.execute(
                    "UPDATE memory_backfill_ledger SET source_key=? WHERE source_key=?",
                    (f"{conversation}:{entry}:{root}", f"{legacy}:{entry}:{root}"),
                )
                invalidated = invalidated or self._is_source_invalidated(legacy, entry, root) is not None
            if invalidated:
                _, purged, rolled_back = self._retract_invalidated_backfill_assets(conversation)
        for entry_id in purged:
            self._purge_index(entry_id)
        if rolled_back:
            self._sync_index()

    def _source_conversation(self, key: str, entry_id: int | None, root: str | None) -> str:
        if not key.isdecimal() or not root or entry_id is None:
            return key
        found = self.store.db.execute(
            "SELECT conversation FROM memory_legacy_turns WHERE legacy=? AND root=? AND entry_id=?",
            (key, root, entry_id),
        ).fetchone()
        return found["conversation"] if found else key

    def _ledger_source_key(self, key: str) -> str:
        parts = key.split(":", 2)
        if len(parts) != 3 or not parts[0].isdecimal() or not parts[1].isdecimal():
            return key
        conversation, entry, root = parts
        return f"{self._source_conversation(conversation, int(entry), root)}:{entry}:{root}"

    def _is_source_invalidated(self, conversation: str, entry_id: int | None, root: str | None) -> str | None:
        """Check whether `(conversation, entry_id, root)` has been invalidated in `memory_conversation_source_invalidations`."""
        conv = conversation.strip()
        if not conv:
            return None
        root_clean = (root or "").strip()
        canonical = self._source_conversation(conv, entry_id, root_clean)
        rows = self.store.db.execute(
            """SELECT entry_id, root, up_to_entry_id, reason FROM memory_conversation_source_invalidations
            WHERE conversation=? OR (conversation=? AND root=? AND root!='') ORDER BY id DESC""",
            (canonical, conv, root_clean),
        ).fetchall()
        for row in rows:
            row_entry = row["entry_id"]
            row_root = str(row["root"] or "")
            row_up_to = row["up_to_entry_id"]
            if row_entry is None and not row_root and row_up_to is None:
                return str(row["reason"])
            if row_up_to is not None and entry_id is not None and entry_id <= int(row_up_to):
                return str(row["reason"])
            if row_entry is not None and row_root:
                if root_clean:
                    if row_root == root_clean:
                        return str(row["reason"])
                elif entry_id is not None and int(row_entry) == entry_id:
                    return str(row["reason"])
            else:
                if row_entry is not None and entry_id is not None and int(row_entry) == entry_id:
                    return str(row["reason"])
                if row_root and root_clean and row_root == root_clean:
                    return str(row["reason"])
        return None

    def _said_invalidated_reason(self, said: dict) -> str | None:
        if not isinstance(said, dict) or said.get("origin") != "memory_backfill":
            return None
        conv = str(said.get("conversation") or "").strip()
        if not conv:
            return None
        primary_entry = self._parse_entry_int(said.get("entry"))
        primary_root = str(said.get("root") or "").strip()
        reason = self._is_source_invalidated(conv, primary_entry, primary_root)
        if reason:
            return reason
        sup_roots = said.get("supporting_roots") if isinstance(said.get("supporting_roots"), dict) else {}
        for raw_sup in said.get("supporting_entries") or []:
            sup_entry = self._parse_entry_int(raw_sup)
            if sup_entry is None:
                continue
            sup_root = str(sup_roots.get(str(sup_entry)) or "").strip()
            sup_reason = self._is_source_invalidated(conv, sup_entry, sup_root or None)
            if sup_reason:
                return f"supporting:{sup_reason}"
        return None

    @staticmethod
    def _extract_requirement_facets(text: str) -> tuple[set[str], set[str]]:
        """Extract normalized action polarity classes and numeric/unit constraints from a requirement sentence."""
        import re

        lowered = " ".join(str(text or "").split()).lower()
        actions: set[str] = set()
        action_patterns: tuple[tuple[str, str], ...] = (
            ("exclude", r"(?:\b(?:exclude|excluding|excluded|omit|skip|ban|forbid|prohibit|avoid|never|without)\b|排除|剔除|不要|禁止|过滤|不纳入|去除|屏蔽|不得)"),
            ("report", r"(?:\b(?:report|display|show|list|highlight|flag|summarize|separate|output|export|track)\b|报告|列出|展示|汇总|单独|标出|输出|呈现)"),
            ("cap", r"(?:\b(?:cap|limit|max|maximum|at most|no more than|ceiling)\b|上限|不超过|最多|封顶)"),
            ("floor", r"(?:\b(?:min|minimum|at least|floor|above)\b|下限|不低于|至少|大于)"),
            ("format", r"(?:\b(?:format|table|chart|iso|date|markdown|summary table)\b|表格|格式|日期|总结表)"),
            ("use", r"(?:\b(?:use|apply|set|assume|charge|calculate|adopt)\b|使用|采用|设为|按|计算|统一)"),
        )
        for label, pattern in action_patterns:
            if re.search(pattern, lowered):
                actions.add(label)
        # Normalize numeric constraints preserving canonical unit equivalents (`%`/`percent`, `bps`/`basis points`, `万`, `m`, `k`).
        nums: set[str] = set()
        for match in re.finditer(r"(\d+(?:\.\d+)?)\s*(%|percent\b|pct\b|bps\b|bp\b|basis\s+points?\b|基点|万|亿|m\b|k\b)?", lowered):
            val = match.group(1)
            raw_unit = " ".join((match.group(2) or "").split())
            if raw_unit in ("%", "percent", "pct"):
                unit = "%"
            elif raw_unit in ("bps", "bp", "basis point", "basis points", "基点"):
                unit = "bps"
            else:
                unit = raw_unit
            nums.add(f"{val}{unit}" if unit else val)
        return actions, nums

    @staticmethod
    def _canonical_verbatim_text(text: str) -> str:
        """Lossless canonical form for provable verbatim equivalence (NFKC, whitespace collapse, ASCII case-fold,
        trailing sentence punctuation trim). Never uses bag-of-words, Jaccard, or numeric overlap heuristics."""
        import unicodedata

        norm = unicodedata.normalize("NFKC", str(text or ""))
        norm = " ".join(norm.split()).strip().rstrip(".。!！;；")
        return "".join(ch.lower() if "A" <= ch <= "Z" else ch for ch in norm)

    def _source_provably_endorses_requirement(
        self, src: dict, requirement: dict,
    ) -> bool:
        """Prove equivalence of the requirement, independently of who may read it."""
        if src.get("kind") and src["kind"] != requirement["kind"]:
            return False
        source_text = src.get("text")
        source_applies = src.get("applies")
        if not isinstance(source_text, str) or not isinstance(source_applies, str):
            # Older lineage sometimes retained only a digest. An exact match proves all content fields.
            return bool(src.get("content_digest") and src["content_digest"] == requirement["content_digest"])
        if "requires" not in src and requirement["requires"]:
            return src.get("content_digest") == requirement["content_digest"]
        if "qualifications" in src:
            if src["qualifications"] != requirement["qualifications"]:
                return False
        elif src.get("content_digest"):
            # Old members can prove their qualification using their own wording and applicability, even when
            # the merged requirement acquired a different readership label.
            if src["content_digest"] != memory_content_digest(
                src.get("kind") or requirement["kind"], source_text, source_applies,
                requirement["qualifications"], src.get("requires", []),
            ):
                return False
        elif requirement["qualifications"]:
            return False
        # A scope's generated label expresses readership, which is checked independently. Explicit
        # applicability (for example, only bond strategies) must survive even at equal readership.
        default_applies = applies_of(self.assets, str(src.get("scope") or ""), str(src.get("owner") or ""), self.app.projects)
        source_condition = "" if source_applies == default_applies else source_applies
        return (
            self._canonical_verbatim_text(source_text) == self._canonical_verbatim_text(requirement["text"])
            and self._canonical_verbatim_text(source_condition) == self._canonical_verbatim_text(requirement["condition"])
            and sorted(src.get("requires", [])) == sorted(requirement["requires"])
        )

    def _requirement(self, *, kind: str, text: str, applies: str, reader: tuple[str, str], requires, qualifications) -> dict:
        default_applies = applies_of(self.assets, *reader, self.app.projects)
        return {
            "kind": kind,
            "text": text,
            "condition": "" if applies == default_applies else applies,
            "requires": requires,
            "qualifications": qualifications,
            "content_digest": memory_content_digest(kind, text, applies, qualifications, requires),
        }

    def _has_effective_source_support(
        self,
        entry_id: str,
        content: dict,
        *,
        applies: str = "",
        exempt_change_id: int | None = None,
    ) -> tuple[bool, list[tuple[dict, str]], list[str]]:
        """Evaluate whether a `memory_entry` retains valid, un-invalidated authoritative endorsement (`support`)
        covering BOTH its current requirement wording/kind (by provable verbatim equivalence, never similarity
        heuristics) AND its current read scope (and widening threshold if widened).
        Historical lineage (`sources`) is scanned separately so every invalidated source_key is marked withdrawn.
        Returns `(has_effective_support, invalidated_sources, withdrawn_source_keys)`."""
        from raqs.organization import current

        reader = content.get("reader") or {}
        cur_scope = str(reader.get("scope") or "")
        cur_owner = str(reader.get("owner") or "")
        cur_kind = str(content.get("type") or "")
        cur_text = str(content.get("text") or "")
        merge_mode = str(content.get("merge_mode") or "")
        cur_applies = applies or str(content.get("applies") or "") or applies_of(self.assets, cur_scope, cur_owner, self.app.projects)
        requirement = self._requirement(
            kind=cur_kind, text=cur_text, applies=cur_applies, reader=(cur_scope, cur_owner),
            requires=content.get("requires", []), qualifications=qualification(content),
        )

        sources = content.get("sources")
        lineage_records: list[dict] = []
        if isinstance(sources, list) and sources:
            for src in sources:
                if isinstance(src, dict) and isinstance(src.get("said"), dict):
                    lineage_records.append(src)
        if not lineage_records and isinstance(content.get("said"), dict):
            lineage_records = [
                {
                    "entry": entry_id,
                    "scope": cur_scope,
                    "owner": cur_owner,
                    "kind": cur_kind,
                    "text": cur_text,
                    "applies": cur_applies,
                    "requires": requirement["requires"],
                    "qualifications": requirement["qualifications"],
                    "content_digest": requirement["content_digest"],
                    "said": content["said"],
                }
            ]
        if not lineage_records:
            return True, [], []

        def _check_source_validity(src: dict) -> tuple[str | None, str | None]:
            said = src["said"]
            inv = self._said_invalidated_reason(said)
            if inv:
                return inv, None
            sk = said.get("source_key")
            if isinstance(sk, str) and sk.strip():
                lrows = self.store.db.execute(
                    """
                    SELECT withdrawn_at, withdrawn_change_id FROM memory_backfill_ledger
                    WHERE source_key=? AND (entry_id=? OR origin_entry_id=?)
                    """,
                    (self._ledger_source_key(sk.strip()), entry_id, str(src.get("entry") or entry_id)),
                ).fetchall()
                if any(
                    lr["withdrawn_at"] is not None
                    and (exempt_change_id is None or lr["withdrawn_change_id"] != exempt_change_id)
                    for lr in lrows
                ):
                    return None, sk.strip()
            return None, None

        invalidated: list[tuple[dict, str]] = []
        withdrawn_keys: list[str] = []
        seen_inv_keys: set[tuple[str, str]] = set()
        for src in lineage_records:
            inv, wkey = _check_source_validity(src)
            if inv:
                dedup = (str(src.get("entry") or ""), json.dumps(src["said"], sort_keys=True))
                if dedup not in seen_inv_keys:
                    seen_inv_keys.add(dedup)
                    invalidated.append((src["said"], inv))
            elif wkey and wkey not in withdrawn_keys:
                withdrawn_keys.append(wkey)

        # When ZERO constituent sources have been invalidated or ledger-withdrawn, an already-authorized entry
        # (including a widened merge whose synthesized wording rests on all intact constituents) remains supported.
        # Once ANY constituent source is invalidated/withdrawn, survival MUST be proved strictly from remaining valid
        # `support` endorsements (exact canonical verbatim wording/kind + covering/widening scope, zero heuristics).
        if not invalidated and not withdrawn_keys:
            return True, [], []

        raw_support = content.get("support")
        support_candidates: list[dict] = (
            [src for src in raw_support if isinstance(src, dict) and isinstance(src.get("said"), dict)]
            if isinstance(raw_support, list)
            else lineage_records
        )

        valid_supporting: list[dict] = []
        for src in support_candidates:
            inv, wkey = _check_source_validity(src)
            if inv or wkey:
                continue
            if self._source_provably_endorses_requirement(src, requirement):
                valid_supporting.append(src)

        if not valid_supporting:
            return False, invalidated, withdrawn_keys

        # Check scope coverage of the valid provably-endorsing sources.
        tree, _ = current(self.assets)
        target = (cur_scope, cur_owner)
        if any(
            self._covers(tree, (str(src.get("scope") or cur_scope), str(src.get("owner") or "")), target)
            for src in valid_supporting
        ):
            return True, invalidated, withdrawn_keys

        # For widened merges (no single source covers target), verify remaining provably-endorsing valid sources STILL satisfy `_widening()`.
        if merge_mode == "widened" or (isinstance(sources, list) and len(sources) >= 2 and cur_scope in ("organization", "subtree")):
            nodes: set[str] = set()
            projects: set[str] = set()
            for src in valid_supporting:
                s_scope = str(src.get("scope") or "")
                s_owner = str(src.get("owner") or "")
                if s_scope == "project" and s_owner:
                    projects.add(s_owner)
                elif s_scope in ("agent", "subtree") and s_owner:
                    nodes.add(s_owner)
            try:
                self._widening(tree, target, nodes, projects)
                return True, invalidated, withdrawn_keys
            except Refusal:
                return False, invalidated, withdrawn_keys

        return False, invalidated, withdrawn_keys

    def _find_active_merge_change(self, mem_id: str, version: str) -> tuple[int, list[dict]] | None:
        """Locate the un-reverted `memory_changes(kind='merge')` row that produced `mem_id@version`, if any."""
        rows = self.store.db.execute(
            "SELECT id, entries FROM memory_changes WHERE kind='merge' AND taken_back IS NULL ORDER BY id DESC"
        ).fetchall()
        for row in rows:
            entries = json.loads(row["entries"])
            for item in entries:
                if item.get("id") == mem_id and item.get("after") == version:
                    # Verify all members are still at their post-merge versions (safe to unwind cleanly).
                    matches_all = True
                    for member in entries:
                        active = self.store.db.execute(
                            "SELECT version FROM assets WHERE id=? AND active=1",
                            (member["id"],),
                        ).fetchone()
                        if (active[0] if active else None) != member["after"]:
                            matches_all = False
                            break
                    if matches_all:
                        return int(row["id"]), entries
        return None

    def _unwind_merge_in_tx(self, change_id: int, entries: list[dict], reason: str) -> tuple[list[str], list[str], list[str], bool]:
        """Atomically unwind a merge inside the caller's SQLite transaction, computing every member's lawful state
        individually: valid members roll back to their pre-merge version, while source-invalidated/withdrawn members
        (whether surviving or retired!) stay/become retired without resurrecting; ledger ownership migrates back."""
        restored_ids: list[str] = []
        kept_retired: list[str] = []
        purged_ids: list[str] = []
        rolled_back_any = False

        for item in entries:
            mid = item["id"]
            before_ver = item["before"]
            after_ver = item["after"]
            if self._version_activation_block_reason(mid, before_ver) is not None:
                kept_retired.append(mid)
                if after_ver is not None:
                    # Surviving merged member whose own pre-merge version is invalidated/withdrawn: retire it cleanly!
                    self.assets.retire(mid, reason)
                    purged_ids.append(mid)
            else:
                self.assets.rollback(mid, before_ver, reason)
                restored_ids.append(mid)
                rolled_back_any = True

        moved = self.store.db.execute(
            "SELECT ledger_id, prev_entry_id FROM memory_backfill_ledger_moves WHERE change_id=? ORDER BY id DESC",
            (change_id,),
        ).fetchall()
        for move in moved:
            self.store.db.execute(
                "UPDATE memory_backfill_ledger SET entry_id=? WHERE id=?",
                (move["prev_entry_id"], move["ledger_id"]),
            )
        self.store.db.execute("UPDATE memory_changes SET taken_back=? WHERE id=?", (time.time(), change_id))
        return restored_ids, kept_retired, purged_ids, rolled_back_any

    def _retract_invalidated_backfill_assets(self, conversation: str) -> tuple[list[str], list[str], bool]:
        """Ordering-B enforcement inside the invalidation transaction: if a backfill direct write or proposal
        adoption committed BEFORE the user reverted/restarted/deleted its source turn, automatically retract
        already-effective unsupported backfill memories/UserCard lines (unwinding merges whose remaining sources
        no longer support the current wording/scope so lawful other constituents restore cleanly)."""
        retracted: list[str] = []
        purged_ids: list[str] = []
        rolled_back_any = False

        # 1. Active memory_entry assets whose provenance depends on invalidated backfill source(s).
        for item in self.assets.catalog("memory_entry"):
            mem_id = item["id"]
            content = item["asset"].get("content") or {}
            has_effective_support, inv_reasons, _ = self._has_effective_source_support(
                mem_id,
                content,
                applies=str(item["asset"].get("scope") or ""),
            )

            if not inv_reasons:
                continue

            # Always mark invalidated source_keys withdrawn in ledger.
            for said, _ in inv_reasons:
                sk = said.get("source_key")
                if isinstance(sk, str) and sk.strip():
                    self._backfill_ledger_mark_source_withdrawn(sk.strip(), mem_id)

            if has_effective_support:
                # Minimal retraction: entry STILL retains an independent valid source supporting BOTH wording & scope.
                continue

            reason_str = inv_reasons[0][1]
            # If the unsupported active version was created by an un-reverted merge, unwind that merge atomically so
            # invalidated members retire and lawful other constituents (e.g. an explicit 5 bps rule) restore cleanly!
            active_merge = self._find_active_merge_change(mem_id, item["version"])
            if active_merge is not None:
                merge_change_id, merge_entries = active_merge
                self._record_withdrawal(
                    mem_id,
                    memory_content_digest(
                        str(content.get("type") or ""),
                        str(content.get("text") or ""),
                        str(item["asset"].get("scope") or ""),
                        qualification(content),
                        content.get("requires", []),
                    ),
                    f"source_invalidated:{reason_str}",
                    version=item["version"],
                    granularity="version",
                )
                _, kept_ret, unwound_purged, unwound_rb = self._unwind_merge_in_tx(
                    merge_change_id,
                    merge_entries,
                    f"Merged source invalidated ({reason_str})",
                )
                retracted.append(mem_id)
                purged_ids.extend(unwound_purged)
                if unwound_rb:
                    rolled_back_any = True
                for k_id in kept_ret:
                    self._backfill_ledger_mark_withdrawn(k_id)
                continue

            # Check if the current active version was written by an adopted backfill proposal (supports clean rollback to parent!).
            adopted_rows = self.store.db.execute(
                "SELECT id FROM proposals WHERE asset_id=? AND state='adopted' ORDER BY created DESC",
                (mem_id,),
            ).fetchall()
            matched_proposal = None
            for row in adopted_rows:
                prop = self.assets.proposal(row["id"])
                if prop.get("review") is None:
                    continue
                if any(ev["kind"] == "proposal_taken_back" for ev in self.store.events(prop["id"])):
                    continue
                if digest(AssetContent.model_validate(prop["body"]["asset"])) == item["version"]:
                    if self._backfill_proposal_delta(prop) is not None:
                        matched_proposal = prop
                        break
            if matched_proposal is not None and (
                not matched_proposal.get("parent")
                or self._version_activation_block_reason(mem_id, matched_proposal["parent"]) is None
            ):
                self.assets.take_back(matched_proposal["id"], f"Source turn invalidated ({reason_str})")
                self.sync_backfill_proposal_take_back(matched_proposal)
                retracted.append(mem_id)
                if matched_proposal.get("parent"):
                    rolled_back_any = True
                else:
                    purged_ids.append(mem_id)
            else:
                self.assets.retire(mem_id, f"Source turn invalidated ({reason_str})")
                self._backfill_ledger_mark_withdrawn(mem_id)
                self._record_withdrawal(
                    mem_id,
                    memory_content_digest(
                        str(content.get("type") or ""),
                        str(content.get("text") or ""),
                        str(item["asset"].get("scope") or ""),
                        qualification(content),
                        content.get("requires", []),
                    ),
                    f"source_invalidated:{reason_str}",
                    version=item["version"],
                    granularity="version",
                )
                retracted.append(mem_id)
                purged_ids.append(mem_id)

        # 2. Active UserCard lines whose backfill source was invalidated.
        card = self.card()
        lines = [dict(line) for line in card["lines"]]
        invalid_line_ids: dict[str, tuple[dict, dict, str]] = {}
        for line in lines:
            said = line.get("said")
            reason = self._said_invalidated_reason(said) if isinstance(said, dict) else None
            if reason:
                invalid_line_ids[str(line["id"])] = (line, said, reason)
        if invalid_line_ids:
            # Look up any prior valid version of each replaced line in UserCard history so updates roll back cleanly
            # without disturbing unrelated lines added later (skipping any historically withdrawn/invalidated line!).
            prior_valid_by_id: dict[str, dict] = {}
            hist_rows = self.store.db.execute(
                "SELECT body FROM assets WHERE id=? AND active=0 ORDER BY created DESC",
                (USERCARD,),
            ).fetchall()
            for hrow in hist_rows:
                hbody = json.loads(hrow["body"])
                for hline in (hbody.get("content") or {}).get("lines") or []:
                    hlid = str(hline.get("id") or "")
                    if hlid not in invalid_line_ids or hlid in prior_valid_by_id:
                        continue
                    hsaid = hline.get("said")
                    if isinstance(hsaid, dict) and self._said_invalidated_reason(hsaid):
                        continue
                    hlcd = card_line_content_digest(str(hline.get("type") or ""), str(hline.get("text") or ""))
                    if self._is_withdrawn_tombstone(hlid, hlcd):
                        continue
                    prior_valid_by_id[hlid] = dict(hline)

            next_lines: list[dict] = []
            for line in lines:
                lid = str(line["id"])
                if lid not in invalid_line_ids:
                    next_lines.append(line)
                elif lid in prior_valid_by_id:
                    next_lines.append(prior_valid_by_id[lid])
            reasons_joined = ", ".join(sorted({r for _, _, r in invalid_line_ids.values()}))
            self._write_card(lambda _cur, nl=next_lines: nl, f"Source turn invalidated ({reasons_joined})")
            for lid, (line_obj, said, r_str) in invalid_line_ids.items():
                sk = said.get("source_key")
                if isinstance(sk, str) and sk.strip():
                    self._backfill_ledger_mark_source_withdrawn(sk.strip(), lid)
                else:
                    self._backfill_ledger_mark_withdrawn(lid)
                self._record_withdrawal(
                    lid,
                    card_line_content_digest(str(line_obj.get("type") or ""), str(line_obj.get("text") or "")),
                    f"source_invalidated:{r_str}",
                    granularity="version",
                )
                retracted.append(lid)

        return retracted, purged_ids, rolled_back_any

    def _record_withdrawal(
        self,
        target_id: str,
        content_digest: str,
        reason: str,
        *,
        version: str = "",
        change_id: int | None = None,
        granularity: Literal["entity", "retire", "version"] = "version",
        text_hmac: str = "",
        scope: str = "",
        owner: str = "",
    ) -> None:
        """Record a durable withdrawal fact at its exact semantic granularity inside the caller's SQLite transaction:
        - `entity`: user forget or App.retire covering ALL historical versions of `target_id` (memory entry or UserCard line ID).
        - `retire`: Maintainer `retire_entry` covering ALL historical versions against generic `App.rollback`, exemptable
          ONLY by controlled `Memory.take_back(change_id)` for that exact retirement change (which still checks sources).
        - `version`: single-version decline/take-back/source-invalidation covering only that version/content digest."""
        stored_digest = "*" if granularity in ("entity", "retire") else content_digest
        self.store.db.execute(
            """
            INSERT INTO memory_withdrawals(target_id, content_digest, version, granularity, reason, withdrawn_change_id, withdrawn_at, text_hmac, scope, owner)
            VALUES(?,?,?,?,?,?,?,?,?,?)
            """,
            (target_id, stored_digest, version or "", granularity, reason[:200], change_id, time.time(), text_hmac, scope, owner),
        )
        self.store._commit()

    def _is_direct_save_withdrawn(
        self,
        scope: str,
        owner: str,
        text_norm: str,
        *,
        exempt_change_id: int | None = None,
    ) -> str | None:
        key = _workspace_hmac_key(self.store)
        th_canon = _hmac_hex(key, "text", text_norm)
        th_legacy = hmac.new(key, f"text\0{text_norm}".encode("utf-8"), hashlib.sha256).hexdigest()
        rows = self.store.db.execute(
            """
            SELECT target_id, granularity, withdrawn_change_id FROM memory_withdrawals
            WHERE reason IN (
                'user_forget',
                'retired',
                'retired_with_joint',
                'maintainer_retire',
                'proposal_declined',
                'proposal_taken_back'
            )
              AND text_hmac != ''
              AND text_hmac IN (?, ?)
              AND (
                  (scope=? AND owner=?)
                  OR (
                      reason='user_forget'
                      AND NOT (scope IN ('project', 'study') AND scope=? AND owner != '' AND ? != '' AND owner != ?)
                  )
              )
            """,
            (th_canon, th_legacy, scope, owner, scope, owner, owner),
        ).fetchall()
        for row in rows:
            if (
                exempt_change_id is not None
                and row["granularity"] == "retire"
                and row["withdrawn_change_id"] == exempt_change_id
            ):
                continue
            return str(row["target_id"])
        return None

    def _is_withdrawn_tombstone(
        self,
        target_id: str,
        content_digest: str,
        *,
        version: str = "",
        exempt_change_id: int | None = None,
    ) -> str | None:
        rows = self.store.db.execute(
            """
            SELECT reason, granularity, withdrawn_change_id FROM memory_withdrawals
            WHERE target_id=?
              AND (granularity IN ('entity', 'retire') OR content_digest='*' OR content_digest=? OR (version != '' AND version=?))
            """,
            (target_id, content_digest, version or ""),
        ).fetchall()
        for row in rows:
            if (
                exempt_change_id is not None
                and row["granularity"] == "retire"
                and row["withdrawn_change_id"] == exempt_change_id
            ):
                continue
            return str(row["reason"] or "withdrawn")
        return None

    def _version_activation_block_reason(
        self,
        asset_id: str,
        version: str,
        *,
        exempt_change_id: int | None = None,
    ) -> tuple[str, str] | None:
        """Unified validation for reactivating any historical version of a `memory_entry` or `USERCARD`.
        Returns `(code, message)` if reactivation MUST be refused, or `None` if valid."""
        row = self.store.db.execute(
            "SELECT body FROM assets WHERE id=? AND version=?",
            (asset_id, version),
        ).fetchone()
        if row is None:
            return None
        asset = stored_asset_view(json.loads(row["body"]))
        kind = asset.get("kind")
        content = asset.get("content") or {}

        if kind == "memory_entry":
            reader = content.get("reader") or {}
            scope = str(reader.get("scope") or "")
            owner = str(reader.get("owner") or "")
            try:
                from raqs.memory import MemoryEntry

                self._owner(
                    MemoryEntry(
                        scope=scope,
                        owner=owner,
                        kind=str(content.get("type") or "fact"),
                        text=str(content.get("text") or ""),
                    )
                )
            except (Refusal, ValueError) as exc:
                return ("memory_scope", f"Cannot reactivate {asset_id}@{version[:12]}: target scope is invalid ({exc})")

            cd = memory_content_digest(
                str(content.get("type") or ""),
                str(content.get("text") or ""),
                str(asset.get("scope") or ""),
                qualification(content),
                content.get("requires", []),
            )
            tomb_reason = self._is_withdrawn_tombstone(asset_id, cd, version=version, exempt_change_id=exempt_change_id)
            if tomb_reason is not None:
                return (
                    "memory_withdrawn",
                    f"Cannot reactivate withdrawn memory {asset_id}@{version[:12]} ({tomb_reason}); state the rule explicitly to re-authorize",
                )
            # Also block resurrecting a retired merge constituent whose surviving merged entry was later withdrawn (W3-RQ-MEM-01).
            merge_rows = self.store.db.execute(
                "SELECT id, entries FROM memory_changes WHERE kind='merge' AND taken_back IS NULL"
            ).fetchall()
            for mrow in merge_rows:
                mentries = json.loads(mrow["entries"])
                retired_here = any(item.get("id") == asset_id and item.get("after") is None for item in mentries)
                if not retired_here:
                    continue
                survivor = next((item for item in mentries if item.get("after") is not None), None)
                if survivor is not None:
                    surv_tomb = self._is_withdrawn_tombstone(
                        str(survivor["id"]),
                        "*",
                        exempt_change_id=exempt_change_id,
                    )
                    if surv_tomb is not None:
                        return (
                            "memory_withdrawn",
                            f"Cannot reactivate merged constituent {asset_id}@{version[:12]}: surviving merged memory {survivor['id']} was withdrawn ({surv_tomb})",
                        )

            has_effective_support, inv_reasons, withdrawn_sources = self._has_effective_source_support(
                asset_id,
                content,
                applies=str(asset.get("scope") or ""),
                exempt_change_id=exempt_change_id,
            )
            if not has_effective_support:
                if inv_reasons:
                    return (
                        "memory_source_invalidated",
                        f"Cannot reactivate {asset_id}@{version[:12]}: originating source was invalidated ({inv_reasons[0][1]})",
                    )
                if withdrawn_sources:
                    return (
                        "memory_withdrawn",
                        f"Cannot reactivate {asset_id}@{version[:12]}: originating backfill source was withdrawn",
                    )
                return (
                    "memory_source_invalidated",
                    f"Cannot reactivate {asset_id}@{version[:12]}: no valid source supports this wording and read scope",
                )

            sources = content.get("sources")
            constituents: list[dict] = []
            if isinstance(sources, list) and sources:
                for src in sources:
                    if isinstance(src, dict) and isinstance(src.get("said"), dict):
                        constituents.append(src["said"])
            if not constituents and isinstance(content.get("said"), dict):
                constituents = [content["said"]]

            text_norm = " ".join(str(content.get("text") or "").split()).lower()
            text_hmac = _hmac_hex(_workspace_hmac_key(self.store), "text", text_norm)
            has_non_backfill_constituent = any(
                said.get("origin") != "memory_backfill" and not self._said_invalidated_reason(said)
                for said in constituents
            )
            if not has_non_backfill_constituent:
                ledger_rows = self.store.db.execute(
                    """
                    SELECT withdrawn_at, withdrawn_change_id FROM memory_backfill_ledger
                    WHERE (entry_id=? OR origin_entry_id=?) AND text_hmac=?
                    """,
                    (asset_id, asset_id, text_hmac),
                ).fetchall()
                if ledger_rows and all(
                    lr["withdrawn_at"] is not None
                    and (exempt_change_id is None or lr["withdrawn_change_id"] != exempt_change_id)
                    for lr in ledger_rows
                ):
                    return (
                        "memory_withdrawn",
                        f"Cannot reactivate {asset_id}@{version[:12]}: backfill ledger marks this memory withdrawn",
                    )
            return None

        if kind == "usercard":
            cur_card = self.card()
            cur_by_id = {
                str(line.get("id") or ""): card_line_content_digest(str(line.get("type") or ""), str(line.get("text") or ""))
                for line in cur_card["lines"]
            }
            for line in content.get("lines") or []:
                if not isinstance(line, dict):
                    continue
                lid = str(line.get("id") or "")
                lcd = card_line_content_digest(str(line.get("type") or ""), str(line.get("text") or ""))
                # Lines already active at identical content are not being reactivated.
                if cur_by_id.get(lid) == lcd:
                    continue
                tomb_reason = self._is_withdrawn_tombstone(lid, lcd, exempt_change_id=exempt_change_id)
                if tomb_reason is not None:
                    return (
                        "memory_withdrawn",
                        f"Cannot roll back UserCard to {version[:12]}: would reactivate withdrawn preference {lid} ({tomb_reason}); state the preference anew to re-authorize",
                    )
                said = line.get("said")
                if isinstance(said, dict):
                    inv = self._said_invalidated_reason(said)
                    if inv:
                        return (
                            "memory_source_invalidated",
                            f"Cannot roll back UserCard to {version[:12]}: preference {lid} comes from an invalidated source ({inv})",
                        )
                    sk = said.get("source_key")
                    if isinstance(sk, str) and sk.strip():
                        lrows = self.store.db.execute(
                            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key=? AND (entry_id=? OR origin_entry_id=?)",
                            (self._ledger_source_key(sk.strip()), lid, lid),
                        ).fetchall()
                        if any(lr["withdrawn_at"] is not None for lr in lrows):
                            return (
                                "memory_withdrawn",
                                f"Cannot roll back UserCard to {version[:12]}: preference {lid} source was withdrawn in backfill ledger",
                            )
                lrows_id = self.store.db.execute(
                    "SELECT withdrawn_at FROM memory_backfill_ledger WHERE entry_id=? OR origin_entry_id=?",
                    (lid, lid),
                ).fetchall()
                if lrows_id and all(lr["withdrawn_at"] is not None for lr in lrows_id):
                    return (
                        "memory_withdrawn",
                        f"Cannot roll back UserCard to {version[:12]}: preference {lid} was withdrawn in backfill ledger",
                    )
            return None

        return None

    def validate_version_activation(
        self,
        asset_id: str,
        version: str,
        *,
        exempt_change_id: int | None = None,
    ) -> None:
        """Raise `Refusal` if reactivating `asset_id@version` would resurrect a withdrawn/invalidated memory or invalid scope."""
        blocked = self._version_activation_block_reason(asset_id, version, exempt_change_id=exempt_change_id)
        if blocked is not None:
            raise Refusal(blocked[0], blocked[1])

    @staticmethod
    def _fence_op_digest(decisions: str | None, bump_source_epoch: bool, invalidations: list[dict]) -> str:
        norm_invs = sorted(
            [
                {
                    "entry_id": _MemoryLedgerMixin._parse_entry_int(item.get("entry_id")),
                    "root": str(item.get("root") or "").strip(),
                    "up_to_entry_id": _MemoryLedgerMixin._parse_entry_int(item.get("up_to_entry_id")),
                    "reason": str(item.get("reason") or "invalidated").strip()[:120],
                }
                for item in invalidations
                if isinstance(item, dict)
            ],
            key=lambda x: (x["entry_id"] or -1, x["root"], x["up_to_entry_id"] or -1, x["reason"]),
        )
        return digest(
            {
                "decisions": decisions,
                "bump_source_epoch": bool(bump_source_epoch),
                "invalidations": norm_invs,
            }
        )[:32]

    def set_conversation_fence(
        self,
        conversation: str,
        *,
        decisions: str | None = None,
        control_seq: int | None = None,
        op_id: str | None = None,
        bump_source_epoch: bool = False,
        invalidations: list[dict] | None = None,
        transitions: list[dict] | None = None,
        expected_engine_instance_id: str | None = None,
    ) -> dict:
        """Authoritative single-writer conversation fence controlled exclusively by Studio `Conversations`:
        - Verifies optional `expected_engine_instance_id` atomically before mutating so transitions from a prior
          Engine DB generation NEVER write orphaned higher sequence numbers into a fresh replaced Engine DB.
        - Applies ordered `transitions` (or single-op args) inside one SQLite transaction.
        - Enforces immutable `(seq, op_id, payload_digest)` identity: idempotent exact replays are no-ops, while
          conflicting content or op_id at an existing `seq` (within a batch or against persisted ops) raises
          `Refusal('fence_seq_conflict')` without mutating state.
        - Enforces strict monotonic ordering on `decisions` (`op_seq > decisions_seq`): older or same-seq writes
          NEVER regress a newer Plan/mode, even when carrying idempotent late invalidations.
        - Applies `invalidations` idempotently even when delivered out-of-order and automatically retracts any
          already-effective unsupported backfill assets (Ordering B).
        - Tracks exact applied sequence numbers in `memory_conversation_fence_ops` and advances `applied_seq` ONLY
          across contiguous applied sequences (never skipping over an undelivered revocation seq)."""
        ensure_tables(self.store)
        if expected_engine_instance_id and expected_engine_instance_id.strip() != self.store.instance_id:
            raise Refusal(
                "engine_instance_mismatch",
                f"Engine instance changed ({expected_engine_instance_id.strip()} != {self.store.instance_id}); rehydrate fence at seq=1",
            )
        conv = conversation.strip()
        if not conv:
            raise Refusal("memory_mode", "Conversation id is required")
        if decisions is not None and decisions not in ("auto", "approve", "plan"):
            raise Refusal("memory_mode", f"Unknown conversation decision mode: {decisions}")

        ops: list[dict] = []
        if transitions:
            for item in transitions:
                if not isinstance(item, dict):
                    continue
                t_dec = item.get("decisions")
                if t_dec is not None and t_dec not in ("auto", "approve", "plan"):
                    raise Refusal("memory_mode", f"Unknown conversation decision mode: {t_dec}")
                t_seq = item.get("seq")
                if t_seq is None or isinstance(t_seq, bool) or int(t_seq) < 1:
                    raise Refusal("memory_mode", "Each fence transition requires a positive integer seq")
                t_op_id = str(item.get("op_id") or "").strip()[:120]
                t_invs = list(item.get("invalidations") or [])
                t_bump = bool(item.get("bump_source_epoch"))
                ops.append(
                    {
                        "seq": int(t_seq),
                        "op_id": t_op_id,
                        "decisions": t_dec,
                        "bump_source_epoch": t_bump,
                        "invalidations": t_invs,
                        "payload_digest": self._fence_op_digest(t_dec, t_bump, t_invs),
                    }
                )
            # Detect conflicting duplicate sequence numbers within the same batch BEFORE mutating anything.
            deduped: dict[int, dict] = {}
            for op in sorted(ops, key=lambda item: item["seq"]):
                seq_key = op["seq"]
                prev_op = deduped.get(seq_key)
                if prev_op is not None:
                    same_id = not prev_op["op_id"] or not op["op_id"] or prev_op["op_id"] == op["op_id"]
                    if not same_id or prev_op["payload_digest"] != op["payload_digest"]:
                        raise Refusal(
                            "fence_seq_conflict",
                            f"Conflicting fence transitions at seq={seq_key} for conversation {conv}",
                        )
                    continue
                deduped[seq_key] = op
            ops = [deduped[k] for k in sorted(deduped)]
        else:
            s_invs = list(invalidations or [])
            s_bump = bool(bump_source_epoch)
            ops.append(
                {
                    "seq": int(control_seq) if control_seq is not None else None,
                    "op_id": str(op_id or "").strip()[:120],
                    "decisions": decisions,
                    "bump_source_epoch": s_bump,
                    "invalidations": s_invs,
                    "payload_digest": self._fence_op_digest(decisions, s_bump, s_invs),
                }
            )

        now = time.time()
        retracted: list[str] = []
        purged_ids: list[str] = []
        rolled_back_any = False
        stale_seq = False

        with self.store.transaction():
            row = self.store.db.execute(
                "SELECT decisions, revision, source_epoch, control_seq, decisions_seq, applied_seq FROM memory_conversation_modes WHERE conversation=?",
                (conv,),
            ).fetchone()
            row_exists = row is not None
            next_decisions = row["decisions"] if row is not None else "auto"
            next_rev = int(row["revision"]) if row is not None else 0
            next_epoch = int(row["source_epoch"]) if row is not None else 0
            next_seq = int(row["control_seq"]) if row is not None else 0
            next_dec_seq = int(row["decisions_seq"]) if row is not None else 0
            next_applied_seq = int(row["applied_seq"]) if row is not None else 0

            had_any_invalidation = False
            for op in ops:
                op_seq = op["seq"]
                op_id_val = op["op_id"]
                op_digest = op["payload_digest"]
                op_dec = op["decisions"]
                op_invs = op["invalidations"]
                op_bump = op["bump_source_epoch"]

                # Enforce immutable `(conversation, seq)` identity against already-applied ops.
                already_applied = False
                if op_seq is not None and op_seq >= 1:
                    existing_op = self.store.db.execute(
                        "SELECT op_id, payload_digest FROM memory_conversation_fence_ops WHERE conversation=? AND seq=?",
                        (conv, op_seq),
                    ).fetchone()
                    if existing_op is not None:
                        prev_op_id = str(existing_op["op_id"] or "")
                        prev_digest = str(existing_op["payload_digest"] or "")
                        id_conflict = bool(prev_op_id and op_id_val and prev_op_id != op_id_val)
                        digest_conflict = bool(prev_digest and prev_digest != op_digest)
                        if id_conflict or digest_conflict:
                            raise Refusal(
                                "fence_seq_conflict",
                                f"Conflicting fence transition at seq={op_seq} for conversation {conv} (existing transition is immutable)",
                            )
                        already_applied = True

                # Mode updates strictly obey monotonic ordering on `decisions_seq` (`op_seq > decisions_seq`).
                if not already_applied:
                    if op_dec is not None:
                        if op_seq is not None and op_seq <= next_dec_seq:
                            stale_seq = True
                        else:
                            if not row_exists and next_rev == 0:
                                next_rev = 1
                            elif op_dec != next_decisions:
                                next_rev += 1
                            next_decisions = op_dec
                            if op_seq is not None:
                                next_dec_seq = max(next_dec_seq, op_seq)
                    elif op_seq is not None and op_seq < next_seq and not op_invs and not op_bump:
                        stale_seq = True

                # Source invalidations are ALWAYS idempotently applied even when delivered late out of order.
                inserted_any_inv = False
                if op_invs:
                    had_any_invalidation = True
                    for item in op_invs:
                        if not isinstance(item, dict):
                            continue
                        entry_id = self._parse_entry_int(item.get("entry_id"))
                        root = str(item.get("root") or "").strip()
                        up_to = self._parse_entry_int(item.get("up_to_entry_id"))
                        reason = str(item.get("reason") or "invalidated").strip()[:120]
                        dup = self.store.db.execute(
                            """
                            SELECT 1 FROM memory_conversation_source_invalidations
                            WHERE conversation=?
                              AND ((entry_id IS NULL AND ? IS NULL) OR entry_id=?)
                              AND root=?
                              AND ((up_to_entry_id IS NULL AND ? IS NULL) OR up_to_entry_id=?)
                              AND reason=?
                            LIMIT 1
                            """,
                            (conv, entry_id, entry_id, root, up_to, up_to, reason),
                        ).fetchone()
                        if dup is None:
                            inserted_any_inv = True
                            self.store.db.execute(
                                "INSERT INTO memory_conversation_source_invalidations(conversation, entry_id, root, up_to_entry_id, reason, source_epoch, created) VALUES(?,?,?,?,?,?,?)",
                                (conv, entry_id, root, up_to, reason, next_epoch + 1, now),
                            )
                if (op_bump and not already_applied) or inserted_any_inv:
                    next_epoch += 1

                if op_seq is not None:
                    next_seq = max(next_seq, op_seq)
                    if op_seq >= 1 and not already_applied:
                        self.store.db.execute(
                            "INSERT INTO memory_conversation_fence_ops(conversation, seq, op_id, payload_digest, applied_at) VALUES(?,?,?,?,?)",
                            (conv, op_seq, op_id_val, op_digest, now),
                        )

            # Advance `applied_seq` strictly across contiguous applied sequence numbers starting from `next_applied_seq + 1`.
            while True:
                probe = next_applied_seq + 1
                found_op = self.store.db.execute(
                    "SELECT 1 FROM memory_conversation_fence_ops WHERE conversation=? AND seq=?",
                    (conv, probe),
                ).fetchone()
                if found_op is None:
                    break
                next_applied_seq = probe

            if not row_exists:
                if next_rev == 0:
                    next_rev = 1
                self.store.db.execute(
                    "INSERT INTO memory_conversation_modes(conversation, decisions, revision, source_epoch, control_seq, decisions_seq, applied_seq, updated) VALUES(?,?,?,?,?,?,?,?)",
                    (conv, next_decisions, next_rev, next_epoch, next_seq, next_dec_seq, next_applied_seq, now),
                )
            else:
                self.store.db.execute(
                    "UPDATE memory_conversation_modes SET decisions=?, revision=?, source_epoch=?, control_seq=?, decisions_seq=?, applied_seq=?, updated=? WHERE conversation=?",
                    (next_decisions, next_rev, next_epoch, next_seq, next_dec_seq, next_applied_seq, now, conv),
                )

            if had_any_invalidation:
                retracted, purged_ids, rolled_back_any = self._retract_invalidated_backfill_assets(conv)

        for mem_id in purged_ids:
            self._purge_index(mem_id)
        if rolled_back_any:
            self._sync_index()
        return {
            "conversation": conv,
            "decisions": next_decisions,
            "revision": next_rev,
            "source_epoch": next_epoch,
            "control_seq": next_seq,
            "decisions_seq": next_dec_seq,
            "applied_seq": next_applied_seq,
            "engine_instance_id": self.store.instance_id,
            "retracted": retracted,
            **({"stale_control_seq": True} if stale_seq else {}),
        }

    def get_conversation_fence(self, conversation: str) -> dict:
        ensure_tables(self.store)
        conv = conversation.strip()
        if not conv:
            return {
                "conversation": "",
                "decisions": "auto",
                "revision": 0,
                "source_epoch": 0,
                "control_seq": 0,
                "decisions_seq": 0,
                "applied_seq": 0,
                "engine_instance_id": self.store.instance_id,
            }
        row = self.store.db.execute(
            "SELECT decisions, revision, source_epoch, control_seq, decisions_seq, applied_seq FROM memory_conversation_modes WHERE conversation=?",
            (conv,),
        ).fetchone()
        if row is None:
            return {
                "conversation": conv,
                "decisions": "auto",
                "revision": 0,
                "source_epoch": 0,
                "control_seq": 0,
                "decisions_seq": 0,
                "applied_seq": 0,
                "engine_instance_id": self.store.instance_id,
            }
        return {
            "conversation": conv,
            "decisions": row["decisions"],
            "revision": int(row["revision"]),
            "source_epoch": int(row["source_epoch"]),
            "control_seq": int(row["control_seq"]),
            "decisions_seq": int(row["decisions_seq"]),
            "applied_seq": int(row["applied_seq"]),
            "engine_instance_id": self.store.instance_id,
        }

    def set_conversation_mode(self, conversation: str, decisions: str) -> dict:
        """Backwards-compatible alias for `set_conversation_fence(conversation, decisions=decisions)`."""
        return self.set_conversation_fence(conversation, decisions=decisions)

    def get_conversation_mode(self, conversation: str) -> dict:
        return self.get_conversation_fence(conversation)

    def _receipt_conversation(self, conversation: str, root: str) -> str:
        if not conversation.isdecimal():
            return conversation
        found = self.store.db.execute(
            "SELECT conversation FROM memory_legacy_turns WHERE legacy=? AND root=?", (conversation, root),
        ).fetchone()
        return found["conversation"] if found else conversation

    def _record_exposure_receipt(
        self,
        *,
        conversation: str,
        root: str,
        memory_id: str,
        asset_id: str,
        version: str | None,
        content_digest: str,
        text: str,
    ) -> int:
        text_hmac = _hmac_hex(_workspace_hmac_key(self.store), "text", " ".join(str(text or "").split()).lower())
        cur = self.store.db.execute(
            """
            INSERT INTO memory_exposure_receipts(conversation, root, memory_id, asset_id, version, content_digest, text, text_hmac, created, acknowledged_at)
            VALUES(?,?,?,?,?,?,'',?,?,NULL)
            """,
            (self._receipt_conversation(conversation.strip(), root.strip()), root.strip(), memory_id, asset_id, version, content_digest, text_hmac, time.time()),
        )
        self.store._commit()
        return int(cur.lastrowid)

    def pending_exposure_receipts(self, conversation: str | None = None, limit: int = 200) -> list[dict]:
        ensure_tables(self.store)
        if conversation and conversation.strip():
            rows = self.store.db.execute(
                """
                SELECT id, conversation, root, memory_id, asset_id, version, content_digest, text, created
                FROM memory_exposure_receipts
                WHERE conversation=? AND acknowledged_at IS NULL
                ORDER BY id ASC LIMIT ?
                """,
                (conversation.strip(), max(1, min(limit, 500))),
            ).fetchall()
        else:
            rows = self.store.db.execute(
                """
                SELECT id, conversation, root, memory_id, asset_id, version, content_digest, text, created
                FROM memory_exposure_receipts
                WHERE acknowledged_at IS NULL
                ORDER BY id ASC LIMIT ?
                """,
                (max(1, min(limit, 500)),),
            ).fetchall()
        return [dict(row) for row in rows]

    def ack_exposure_receipts(self, receipt_ids: list[int], *, engine_instance_id: str | None = None) -> dict:
        ensure_tables(self.store)
        if engine_instance_id and engine_instance_id.strip() != self.store.instance_id:
            raise Refusal(
                "engine_instance_mismatch",
                f"Cannot acknowledge exposure receipts across Engine generations ({engine_instance_id.strip()} != {self.store.instance_id})",
            )
        if not receipt_ids:
            return {"acknowledged": 0, "engine_instance_id": self.store.instance_id}
        now = time.time()
        with self.store.transaction():
            self.store.db.executemany(
                "UPDATE memory_exposure_receipts SET acknowledged_at=? WHERE id=? AND acknowledged_at IS NULL",
                [(now, int(rid)) for rid in receipt_ids],
            )
        return {"acknowledged": len(receipt_ids), "engine_instance_id": self.store.instance_id}

    def _enforce_backfill_conversation_mode(self, entry: MemoryEntry) -> None:
        """Strict transactional Plan-mode, mode_revision, source-invalidation, and source_epoch fence checked inside
        `with self.store.transaction():` before any backfill `save()` or `propose_backfill()` commits."""
        if entry.source.get("origin") != "memory_backfill":
            return
        conv = entry.source.get("conversation")
        if not isinstance(conv, str) or not conv.strip():
            raise Refusal("memory_backfill", "Backfill writes require a non-empty conversation id")
        conv_clean = self._source_conversation(
            conv.strip(), self._parse_entry_int(entry.source.get("entry")), str(entry.source.get("root") or ""),
        )
        expected_rev = entry.source.get("mode_revision")
        if not isinstance(expected_rev, int) or isinstance(expected_rev, bool):
            raise Refusal("memory_mode_required", "Backfill writes require an authoritative mode_revision fence")
        expected_epoch = entry.source.get("source_epoch")
        if not isinstance(expected_epoch, int) or isinstance(expected_epoch, bool):
            raise Refusal("memory_source_epoch_required", "Backfill writes require an authoritative source_epoch fence")

        row = self.store.db.execute(
            "SELECT decisions, revision, source_epoch, control_seq, applied_seq FROM memory_conversation_modes WHERE conversation=?",
            (conv_clean,),
        ).fetchone()
        actual_decisions = row["decisions"] if row is not None else "auto"
        actual_rev = int(row["revision"]) if row is not None else 0
        actual_epoch = int(row["source_epoch"]) if row is not None else 0
        actual_control_seq = int(row["control_seq"]) if row is not None else 0
        actual_applied_seq = int(row["applied_seq"]) if row is not None else 0

        if actual_decisions == "plan":
            raise Refusal("memory_plan_mode", "Backfill writes are blocked while the conversation is in Plan mode")
        if actual_applied_seq < actual_control_seq:
            raise Refusal(
                "fence_pending_transitions",
                f"Conversation {conv_clean} has unapplied control fence transitions (applied_seq={actual_applied_seq} < control_seq={actual_control_seq}); reconcile before writing",
            )
        if actual_rev != expected_rev:
            raise Refusal("memory_mode_changed", "Conversation decision mode changed while backfill admission was in flight")

        # Check specific source invalidation first (primary + supporting turns) -> permanent stale_source.
        inv_reason = self._said_invalidated_reason(entry.source)
        if inv_reason:
            raise Refusal("stale_source", f"Originating conversation turn is no longer valid ({inv_reason})")

        # Check source_epoch CAS: catches concurrent pre-arm or unrelated turn revert (caller re-verifies only this source!).
        if actual_epoch != expected_epoch:
            raise Refusal(
                "memory_source_epoch_changed",
                f"Conversation source_epoch changed ({expected_epoch} -> {actual_epoch}); re-verify this specific source",
            )

    def verify_backfill_proposal_fence(self, proposal: dict, *, expected_source_epochs: dict[str, int] | None = None) -> None:
        """Transactional fence checked inside `App.decide()` and `App.decide_together()` BEFORE adopting a backfill
        proposal: rejects any invalidated primary/supporting source OR any concurrent `source_epoch` change."""
        delta = self._backfill_proposal_delta(proposal)
        if delta is None:
            return
        src = delta.get("source")
        if not isinstance(src, dict):
            return
        conv = self._source_conversation(
            str(src.get("conversation") or "").strip(), self._parse_entry_int(src.get("entry")), str(src.get("root") or ""),
        )
        if not conv:
            raise Refusal("stale_source", "Backfill proposal lacks a valid conversation reference")
        inv_reason = self._said_invalidated_reason(src)
        if inv_reason:
            raise Refusal("stale_source", f"Cannot adopt backfill proposal: originating turn was invalidated ({inv_reason})")
        if expected_source_epochs is None or conv not in expected_source_epochs:
            raise Refusal(
                "stale_source",
                f"Adopting backfill proposal requires verified expected_source_epochs for conversation {conv}",
            )
        row = self.store.db.execute(
            "SELECT source_epoch, control_seq, applied_seq FROM memory_conversation_modes WHERE conversation=?",
            (conv,),
        ).fetchone()
        actual_epoch = int(row["source_epoch"]) if row is not None else 0
        actual_control_seq = int(row["control_seq"]) if row is not None else 0
        actual_applied_seq = int(row["applied_seq"]) if row is not None else 0
        if actual_applied_seq < actual_control_seq:
            raise Refusal(
                "stale_source",
                f"Conversation {conv} has unapplied control fence transitions (applied_seq={actual_applied_seq} < control_seq={actual_control_seq}); reconcile before adopting",
            )
        if actual_epoch != int(expected_source_epochs[conv]):
            raise Refusal(
                "stale_source",
                f"Conversation {conv} source state changed while adoption was in flight ({expected_source_epochs[conv]} -> {actual_epoch})",
            )

    def verify_proposal_not_withdrawn(self, proposal: dict, *, user_reconfirmed: bool = False) -> None:
        """Unconditional anti-resurrection check on ALL memory_entry / usercard proposal adoptions (even non-backfill
        proposals where `_backfill_proposal_delta` is None) unless explicitly `user_reconfirmed=True` (W3-RQ2-P1-04)."""
        if user_reconfirmed or bool((proposal.get("body") or {}).get("user_reconfirmed")):
            return
        ensure_tables(self.store)
        asset = (proposal.get("body") or {}).get("asset") or {}
        kind = asset.get("kind")
        if kind not in ("memory_entry", "usercard"):
            return
        asset_id = str(proposal.get("asset_id") or "")
        cand_version = digest(AssetContent.model_validate(asset))
        if kind == "memory_entry":
            content = asset.get("content") or {}
            reader = content.get("reader") or {}
            scope = str(reader.get("scope") or "")
            owner = str(reader.get("owner") or "")
            text_norm = " ".join(str(content.get("text") or "").split()).lower()
            cd = memory_content_digest(
                str(content.get("type") or ""),
                str(content.get("text") or ""),
                str(asset.get("scope") or ""),
                qualification(content),
                content.get("requires", []),
            )
            tomb_reason = self._is_withdrawn_tombstone(asset_id, cd, version=cand_version)
            if tomb_reason:
                raise Refusal(
                    "memory_withdrawn",
                    f"Cannot adopt memory proposal for {asset_id}: entry/content was previously withdrawn ({tomb_reason})",
                )
            if scope and text_norm:
                direct_reason = self._is_direct_save_withdrawn(scope, owner, text_norm)
                if direct_reason:
                    raise Refusal(
                        "memory_withdrawn",
                        f"Cannot adopt memory proposal for {asset_id}: equivalent content was previously withdrawn ({direct_reason})",
                    )
        elif kind == "usercard":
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
                lcd = card_line_content_digest(str(line.get("type") or "preference"), str(line.get("text") or ""))
                if lid:
                    tomb_reason = self._is_withdrawn_tombstone(lid, lcd)
                    if tomb_reason:
                        raise Refusal(
                            "memory_withdrawn",
                            f"Cannot adopt UserCard proposal: line {lid} was previously withdrawn ({tomb_reason})",
                        )
                text_norm = " ".join(str(line.get("text") or "").split()).lower()
                if text_norm:
                    direct_reason = self._is_direct_save_withdrawn("user", "", text_norm)
                    if direct_reason:
                        raise Refusal(
                            "memory_withdrawn",
                            f"Cannot adopt UserCard proposal: equivalent preference was previously withdrawn ({direct_reason})",
                        )
