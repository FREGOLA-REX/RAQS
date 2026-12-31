"""Derived, version-keyed routing hints for Skill discovery (Round 1 A/B experiment).

Strictly derived and rebuildable from the immutable `(asset_id, version)` Skill body:
- `triggers`: positive example queries / colloquial phrasings projected ONLY into `AssetAdapter` when
  `skill_routing_hints` is enabled (`use_hints=True`). Never mutates `assets.body` or asset `version`.
- `boundaries`: concise negative exclusions ("Not for: ...") surfaced ONLY on the catalog / `skill_search` card
  shown to the agent, NEVER indexed into positive lexical/dense retrieval chunks (avoiding false-positive keyword hits).
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time

from raqs.contracts import SKILL_KINDS, Refusal
from raqs.instruction_text import check_instruction_text

MAX_TRIGGERS = 10
MAX_BOUNDARIES = 2
MAX_ITEM_CHARS = 160
MAX_BOUNDARY_CHARS = 80
MIN_ITEM_CHARS = 3
PENDING_BODY_CHARS = 4000


def ensure_tables(db: sqlite3.Connection) -> None:
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS skill_routing_hints(
            asset_id TEXT NOT NULL,
            version TEXT NOT NULL,
            triggers TEXT NOT NULL,
            boundaries TEXT NOT NULL,
            generator TEXT NOT NULL,
            created REAL NOT NULL,
            PRIMARY KEY(asset_id, version)
        )
        """
    )


def _clean_items(items: list[str] | tuple[str, ...], *, field: str, limit: int, max_chars: int = MAX_ITEM_CHARS) -> list[str]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, str):
            raise Refusal("skill_hints_invalid", f"{field} items must be strings")
        check_instruction_text(raw, f"skill_hints.{field}")
        text = " ".join(raw.strip().split())
        if len(text) < MIN_ITEM_CHARS or len(text) > max_chars:
            raise Refusal("skill_hints_invalid", f"Each {field} item must be {MIN_ITEM_CHARS} to {max_chars} characters")
        lowered = text.lower()
        if lowered in seen:
            continue
        seen.add(lowered)
        cleaned.append(text)
    if len(cleaned) > limit:
        raise Refusal("skill_hints_invalid", f"At most {limit} {field} items are allowed")
    return cleaned


def hint_digest(triggers: list[str], boundaries: list[str]) -> str:
    payload = json.dumps({"triggers": triggers, "boundaries": boundaries}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def put(
    store,
    assets,
    asset_id: str,
    version: str,
    triggers: list[str],
    boundaries: list[str],
    *,
    generator: str = "derived",
) -> dict:
    """Persist derived routing hints for an exact immutable Skill `(asset_id, version)` without altering the asset."""
    item = assets.resolve(f"{asset_id}@{version}")
    if item["asset"]["kind"] not in SKILL_KINDS:
        raise Refusal("skill_hints_kind", f"{asset_id}@{version} is not a skill")
    clean_triggers = _clean_items(triggers, field="triggers", limit=MAX_TRIGGERS, max_chars=MAX_ITEM_CHARS)
    clean_boundaries = _clean_items(boundaries, field="boundaries", limit=MAX_BOUNDARIES, max_chars=MAX_BOUNDARY_CHARS)
    gen = (generator or "derived").strip()[:120]
    now = time.time()
    ensure_tables(store.db)
    with store.transaction():
        store.db.execute(
            """
            INSERT INTO skill_routing_hints(asset_id, version, triggers, boundaries, generator, created)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(asset_id, version) DO UPDATE SET
                triggers=excluded.triggers,
                boundaries=excluded.boundaries,
                generator=excluded.generator,
                created=excluded.created
            """,
            (
                asset_id,
                version,
                json.dumps(clean_triggers, ensure_ascii=False),
                json.dumps(clean_boundaries, ensure_ascii=False),
                gen,
                now,
            ),
        )
    return {
        "ref": f"{asset_id}@{version}",
        "asset_id": asset_id,
        "version": version,
        "triggers": clean_triggers,
        "boundaries": clean_boundaries,
        "generator": gen,
        "digest": hint_digest(clean_triggers, clean_boundaries),
        "created": now,
    }


def get(db: sqlite3.Connection, asset_id: str, version: str) -> dict | None:
    ensure_tables(db)
    row = db.execute(
        "SELECT asset_id, version, triggers, boundaries, generator, created FROM skill_routing_hints WHERE asset_id=? AND version=?",
        (asset_id, version),
    ).fetchone()
    if row is None:
        return None
    triggers = json.loads(row["triggers"])
    boundaries = json.loads(row["boundaries"])
    return {
        "ref": f"{row['asset_id']}@{row['version']}",
        "asset_id": row["asset_id"],
        "version": row["version"],
        "triggers": triggers,
        "boundaries": boundaries,
        "generator": row["generator"],
        "digest": hint_digest(triggers, boundaries),
        "created": row["created"],
    }


def get_many(db: sqlite3.Connection, refs: list[str] | tuple[str, ...] | set[str]) -> dict[str, dict]:
    """Batch lookup derived routing hints keyed strictly by exact `id@version` ref."""
    parsed = [(ref, *ref.rsplit("@", 1)) for ref in refs if "@" in ref]
    if not parsed:
        return {}
    ensure_tables(db)
    out: dict[str, dict] = {}
    for ref, asset_id, version in parsed:
        found = get(db, asset_id, version)
        if found is not None:
            out[ref] = found
    return out


def delete(store, asset_id: str, version: str) -> bool:
    ensure_tables(store.db)
    with store.transaction():
        cursor = store.db.execute(
            "DELETE FROM skill_routing_hints WHERE asset_id=? AND version=?",
            (asset_id, version),
        )
        return cursor.rowcount > 0


def pending(db: sqlite3.Connection, limit: int = 20, exclude: tuple[str, ...] | list[str] = ()) -> dict:
    """Active skills whose current immutable `(asset_id, version)` lacks derived routing hints, plus compact
    sibling catalog overview for contrast-based boundary generation."""
    ensure_tables(db)
    excluded = set(exclude)
    all_rows = db.execute(
        "SELECT id, version, body FROM assets WHERE active=1 ORDER BY created DESC, id ASC",
    ).fetchall()
    existing = {
        f"{row['asset_id']}@{row['version']}"
        for row in db.execute("SELECT asset_id, version FROM skill_routing_hints").fetchall()
    }
    catalog: list[dict] = []
    items: list[dict] = []
    for row in all_rows:
        body = json.loads(row["body"])
        if body.get("kind") not in SKILL_KINDS:
            continue
        ref = f"{row['id']}@{row['version']}"
        catalog.append({"id": row["id"], "name": body["name"], "scope": body["scope"]})
        if ref in existing or ref in excluded or len(items) >= limit:
            continue
        instructions = str(body.get("content", {}).get("instructions") or body["scope"]).strip()
        items.append(
            {
                "ref": ref,
                "asset_id": row["id"],
                "version": row["version"],
                "name": body["name"],
                "scope": body["scope"],
                "instructions": instructions[:PENDING_BODY_CHARS],
            }
        )
    return {"items": items, "catalog": catalog}
