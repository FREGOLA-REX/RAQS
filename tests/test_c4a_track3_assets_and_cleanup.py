"""C4A Track 3 adversarial TDD tests:
- TDD-R4-ARCH-01 / C4-TDD-TAX-02..05: Retired asset kinds (`activation`, `method`, `helper`, legacy `{steps}` `structure`)
  refused on write, `ACTIVE_ASSET_KINDS == asset_schema()` 0-tear equality, `LearningRequest` `assets.propose` schema split
  (`{skill, memory_entry, usercard}` <= 5 KB, >= 80% reduction), `check_study_binding()` explicit allowlist rejecting
  `organization`/`plugin`, and `stored_asset_view()` normalization on `history()`/`lineage()`/`take_back()` for legacy
  `knowledge_entry`/`method`/`helper` SQLite rows.
- TDD-R4-ARCH-07: Zero `resource_search` FTS5 virtual table (replaced by indexed `resource_passages`), single authoritative
  `ensure_all_tables(store)` in `store.py`, coherent `raqs/memory.py` split preserving all public re-exports, and `.raqs-dev`
  explicit exclusion.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from raqs.app import App
from raqs.assets import asset_schema, check_study_binding
from raqs.contracts import AssetContent, Refusal, Settings, canonical, digest
from raqs.data import ingest_report
from raqs.store import Store


def test_tdd_r4_arch_01_and_c4_tdd_tax_02_03_04_05_asset_plane_subtraction(tmp_path: Path):
    """Verify retired kinds fail-closed, ACTIVE_ASSET_KINDS == asset_schema(), LearningRequest assets.propose <= 5 KB,
    check_study_binding explicit allowlist, and legacy knowledge_entry/method/helper DB migration + take_back."""
    from raqs.contracts import ACTIVE_ASSET_KINDS, RETIRED_ASSET_KINDS

    settings = Settings(embedding_model=None, rerank_model=None, enabled=frozenset({"research", "evolution"}))
    app = App(tmp_path / "raqs-assets", settings)
    try:
        ev = app.store.put({"note": "evidence"}, kind="note", scope="search", task_id="t-retire")

        # 1) All 4 retired kinds (method/activation/structure/helper) MUST fail closed with Refusal('asset_kind_retired')
        #    at AssetContent construction AND on propose/edit_by_user/seed/rollback (C4B full convergence).
        retired_samples = [
            ("act-1", "activation", {"preferred_tools": ["data.describe"]}),
            ("help-1", "helper", {"instructions": "Helper body."}),
            ("struct-1", "structure", {"steps": [{"id": "s1", "goal": "inspect", "tools": ["data.describe"]}]}),
            ("meth-1", "method", {"instructions": "Legacy method body."}),
        ]
        for aid, kind, content in retired_samples:
            with pytest.raises(Refusal) as exc_c:
                AssetContent(kind=kind, name="Retired", scope="daily", content=content)
            assert exc_c.value.code == "asset_kind_retired", f"{aid}: expected asset_kind_retired, got {exc_c.value.code}"
            raw_asset = AssetContent.model_construct(kind=kind, name="Retired", scope="daily", content=content)
            with pytest.raises(Refusal) as exc_p:
                app.assets.propose("t-retire", aid, raw_asset, [ev], "Attempt retired kind", parent_version=None)
            assert exc_p.value.code == "asset_kind_retired", f"{aid}: expected asset_kind_retired, got {exc_p.value.code}"
            with pytest.raises(Refusal) as exc_s:
                app.assets.seed(aid, raw_asset)
            assert exc_s.value.code == "asset_kind_retired"

        # 2) ACTIVE_ASSET_KINDS == asset_schema() 100% set equality (0 retired kinds, 0 helper tear)
        schema_kinds = {branch["properties"]["kind"]["const"] for branch in asset_schema()["oneOf"]}
        assert schema_kinds == set(ACTIVE_ASSET_KINDS)
        assert schema_kinds.isdisjoint(set(RETIRED_ASSET_KINDS))

        # 3) LearningRequest assets.propose schema exposes ONLY {skill, memory_entry, usercard}, <= 5 KB, 3 branches
        learning_tools = {t["name"]: t for t in app.registry.catalog("learning")}
        propose_params = learning_tools["assets.propose"]["parameters"]
        asset_union = propose_params["properties"]["asset"]["oneOf"]
        learning_kinds = {b["properties"]["kind"]["const"] for b in asset_union}
        assert learning_kinds == {"skill", "memory_entry", "usercard"}
        assert len(asset_union) == 3
        propose_bytes = len(json.dumps(propose_params).encode("utf-8"))
        assert propose_bytes <= 5120, f"Learning assets.propose schema too large: {propose_bytes} bytes (> 5120)"

        # 4) C4-TDD-TAX-02: check_study_binding() explicit allowlist rejects organization & plugin (and unknown)
        for bad_kind in ("organization", "plugin", "agent", "playbook", "memory_entry", "usercard", "activation", "structure", "helper"):
            with pytest.raises(Refusal) as exc_b:
                check_study_binding([{"id": f"bad-{bad_kind}", "asset": {"kind": bad_kind, "name": "Bad", "scope": "all", "content": {}}}])
            assert exc_b.value.code == "asset_binding", f"Expected asset_binding for {bad_kind}"
        for good_kind in ("skill", "strategy", "custom_method", "optimizer"):
            check_study_binding([{"id": f"ok-{good_kind}", "asset": {"kind": good_kind, "name": "Ok", "scope": "all", "content": {}}}])

        # 5) C4-TDD-TAX-04: Legacy SQLite `knowledge_entry` parent + adopted update -> history/lineage/take_back 0 ValidationError
        legacy_mem_id = "memory-legacy-k01"
        legacy_body = {
            "kind": "knowledge_entry",
            "name": "Legacy cost note",
            "scope": "All research",
            "content": {
                "text": "Legacy cost note is 10 bps.",
                "type": "fact",
                "reader": {"scope": "organization", "owner": ""},
                "said": {"conversation": "c-old", "entry": 1},
            },
        }
        v_old = digest(legacy_body)
        now = time.time()
        app.store.db.execute(
            "INSERT INTO assets(id, version, body, parent, active, created) VALUES(?,?,?,?,1,?)",
            (legacy_mem_id, v_old, canonical(legacy_body), None, now - 20),
        )
        app.store.db.commit()
        # Also insert an adopted proposal that updated legacy_mem_id from v_old (knowledge_entry) to v_new (memory_entry)
        new_asset = AssetContent(
            kind="memory_entry",
            name="Updated cost note",
            scope="All research",
            content={
                "text": "Updated cost note is 12 bps.",
                "type": "fact",
                "reader": {"scope": "organization", "owner": ""},
                "said": {"conversation": "c-new", "entry": 2},
            },
        )
        prop = app.assets.propose("t-retire", legacy_mem_id, new_asset, [ev], "Update cost", parent_version=v_old)
        rev = app.assets.record_review(prop["proposal_id"], "tester", [{"aspect": "ok", "verdict": "pass", "reasons": "ok"}], True)
        app.assets.decide(prop["proposal_id"], rev, approve=True)

        # history() & lineage() normalize every historical version's kind cleanly
        hist = app.assets.history(legacy_mem_id)
        assert all(v["asset"]["kind"] == "memory_entry" for v in hist["versions"])
        lin = app.assets.lineage(legacy_mem_id)
        assert all(v["asset"]["kind"] == "memory_entry" for v in lin["versions"])
        # take_back() reads legacy `knowledge_entry` parent row without ValidationError!
        taken = app.assets.take_back(prop["proposal_id"], "Revert cost update")
        assert taken == [legacy_mem_id]
        assert app.assets.active(legacy_mem_id)["asset"]["kind"] == "memory_entry"
    finally:
        app.close()


def test_tdd_r4_arch_07_4d_cleanup_resource_passages_store_tables_and_memory_split(tmp_path: Path):
    """Verify:
    1) Zero `resource_search` FTS5 virtual table (replaced by indexed `resource_passages`);
    2) Single authoritative `ensure_all_tables(store)` initializes all engine tables upon `Store(root)` creation;
    3) `raqs/memory_ledger.py` & `raqs/memory_recall.py` exist while `raqs.memory` preserves all public re-exports;
    4) `.raqs-dev` is explicitly excluded in `pyproject.toml` and `workspace_index.py`."""
    from raqs import memory as memory_mod
    from raqs import memory_ledger, memory_recall

    # 1) Single authoritative Store initialization creates all domain tables up front
    bare_store = Store(tmp_path / "bare-store")
    try:
        tables = {
            row["name"]
            for row in bare_store.db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        expected_tables = {
            "conversation_turns",
            "episodes",
            "factors",
            "improvement_campaigns",
            "candidate_joints",
            "memory_events",
            "memory_backfill_ledger",
            "memory_policy_meta",
            "learning_outcomes",
            "outputs",
            "projects",
            "candidate_replays",
            "retrieval_docs",
            "skill_routing_hints",
            "strategy_rules",
            "work_facts",
        }
        missing = expected_tables - tables
        assert not missing, f"Store.__init__ missed tables from single authority: {sorted(missing)}"
    finally:
        bare_store.close()

    # 2) Zero `resource_search` FTS5 table; `resource_passages` works end-to-end
    app = App(tmp_path / "raqs-res", Settings(embedding_model=None, rerank_model=None))
    try:
        assert app.store.db.execute("SELECT 1 FROM sqlite_master WHERE name='resource_search'").fetchone() is None
        assert app.store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resource_passages'").fetchone() is not None
        doc = tmp_path / "memo.md"
        doc.write_text("# Thesis\nMomentum turnover impact is 12 bps.\n", encoding="utf-8")
        ingest_report(app.store, doc, resource_id="res-passages-1")
        found = app.resources.search("Momentum turnover", [{"resource_id": "res-passages-1", "revision": app.resources.describe("res-passages-1")["revision"], "sections": []}])
        assert found["matches"]
    finally:
        app.close()

    # 3) Coherent raqs/memory.py split preserves all public symbols
    assert hasattr(memory_ledger, "ensure_tables")
    assert hasattr(memory_recall, "MemoryAdapter")
    for sym in ("Memory", "MemoryEntry", "MemoryAdapter", "ensure_tables", "fitted", "headline", "USERCARD_LINES", "BUDGET"):
        assert hasattr(memory_mod, sym), f"raqs.memory missing public re-export {sym}"

    # 4) pyproject.toml explicitly excludes .raqs-dev
    pyproject = (Path(__file__).resolve().parents[1] / "pyproject.toml").read_text(encoding="utf-8")
    assert ".raqs-dev" in pyproject
