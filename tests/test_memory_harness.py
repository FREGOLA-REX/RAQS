"""Tests for Memory Harness §3.5 upgrades: zero-ghost hard penetration on forget/retire,
`memory_list` scope/kind/expired browsing, and `memory_recall_strategy="adaptive"`."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from raqs.app import App
from raqs.assets import AssetAdapter
from raqs.contracts import Settings
from raqs.memory import MemoryEntry
from raqs.projects import ProjectSpec
from raqs.retrieval import Chunk, Document
from raqs.service import create_service


def test_memory_forget_hard_penetration_and_list_entries(tmp_path):
    data_dir = tmp_path / "data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="ProjA", description="Project A"))["id"]
        proj_b = app.projects.create(ProjectSpec(name="ProjB", description="Project B"))["id"]

        u1 = app.memory.save(MemoryEntry(scope="user", kind="preference", text="Always reply with concise bullet tables.", source={"conversation": "c1"}))
        m_org = app.memory.save(MemoryEntry(scope="organization", kind="decision", text="Use 5 bps unilateral sell stamp duty for A-shares.", source={"conversation": "c1"}))
        m_pa = app.memory.save(MemoryEntry(scope="project", owner=proj_a, kind="fact", text="ProjA panel lives in data/proja_v3.parquet.", source={"conversation": "c1"}))
        m_pb = app.memory.save(MemoryEntry(scope="project", owner=proj_b, kind="fact", text="ProjB secret alpha should never leak to ProjA.", source={"conversation": "c1"}))
        m_exp = app.memory.save(
            MemoryEntry(
                scope="organization",
                kind="fact",
                text="Temporary Q1 conference freeze rule.",
                valid_from="2020-01-01T00:00:00Z",
                valid_until="2020-02-01T00:00:00Z",
                source={"conversation": "c1"},
            )
        )

        # Immediately after save(), MemoryAdapter has already synced into retrieval_chunks (no 15s blind spot).
        chunk_count = app.store.db.execute("SELECT COUNT(*) AS n FROM retrieval_chunks WHERE kind='memory' AND doc=?", (m_pa["id"],)).fetchone()["n"]
        assert chunk_count >= 1

        # list_entries strictly enforces readable scopes (ProjB never leaks to ProjA) and filters scope/kind/expired.
        scopes_a = [("user", ""), ("project", proj_a), ("agent", "research-assistant")]
        listed_all = app.memory.list_entries(scopes_a)
        listed_ids = {item["id"] for item in listed_all}
        assert {u1["id"], m_org["id"], m_pa["id"]} <= listed_ids
        assert m_pb["id"] not in listed_ids
        assert m_exp["id"] not in listed_ids

        listed_with_exp = app.memory.list_entries(scopes_a, include_expired=True)
        exp_item = next(item for item in listed_with_exp if item["id"] == m_exp["id"])
        assert exp_item["validity"] == "expired"

        listed_facts = app.memory.list_entries(scopes_a, scope="project", kind="fact")
        assert [item["id"] for item in listed_facts] == [m_pa["id"]]

        # AssetAdapter must NEVER index memory_entry or usercard into generic `asset` or `asset_hints` kinds.
        app.retrieval.refresh(AssetAdapter(app.assets, [], use_hints=False))
        app.retrieval.refresh(AssetAdapter(app.assets, [], use_hints=True))
        leaked_asset_chunks = app.store.db.execute(
            "SELECT COUNT(*) AS n FROM retrieval_chunks WHERE kind IN ('asset', 'asset_hints') AND (doc LIKE ? OR doc LIKE 'usercard%')",
            (f"{m_pa['id']}%",),
        ).fetchone()["n"]
        assert leaked_asset_chunks == 0

        # Simulate a legacy pre-existing `asset` chunk for m_pa to verify _purge_index also cleans legacy rows on forget().
        app.retrieval.index(
            Document(
                "asset",
                f"{m_pa['id']}@{m_pa['version']}",
                f"{m_pa['id']}@{m_pa['version']}",
                "legacy ghost",
                (Chunk("text", "ProjA panel lives in data/proja_v3.parquet.", {"asset": f"{m_pa['id']}@{m_pa['version']}"}),),
            )
        )
        assert app.store.db.execute("SELECT COUNT(*) AS n FROM retrieval_chunks WHERE kind='asset' AND doc LIKE ?", (f"{m_pa['id']}%",)).fetchone()["n"] == 1

        # Hard penetration on forget(): immediately purges memory AND legacy asset/asset_hints chunks, zero ghost hits!
        app.memory.forget(m_pa["id"], scopes_a)
        ghost_chunks = app.store.db.execute(
            "SELECT COUNT(*) AS n FROM retrieval_chunks WHERE doc=? OR doc LIKE ?",
            (m_pa["id"], f"{m_pa['id']}@%"),
        ).fetchone()["n"]
        assert ghost_chunks == 0
        ghost_docs = app.store.db.execute(
            "SELECT COUNT(*) AS n FROM retrieval_docs WHERE id=? OR id LIKE ?",
            (m_pa["id"], f"{m_pa['id']}@%"),
        ).fetchone()["n"]
        assert ghost_docs == 0
        assert all(item["id"] != m_pa["id"] for item in app.memory.list_entries(scopes_a))
        assert app.memory.search("proja_v3", scopes_a) == []
    finally:
        app.close()


def test_memory_adaptive_fair_budget_and_relative_cliff_gate(tmp_path):
    data_dir = tmp_path / "data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="Alpha", description="Alpha project"))["id"]
        # Seed 6 long pinned decisions (3 project + 3 org) totaling ~1500+ chars to trigger pinned starvation!
        for i in range(3):
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="decision",
                    text=f"Project Alpha standing operational guardrail number {i}: " + ("mandatory compliance checklist details " * 5),
                    applies="Project Alpha standing rules",
                    source={"conversation": "c1"},
                )
            )
            app.memory.save(
                MemoryEntry(
                    scope="organization",
                    kind="pitfall",
                    text=f"Organization standing pitfall number {i}: " + ("legacy vendor ingestion warning notes " * 5),
                    applies="Organization standing rules",
                    source={"conversation": "c1"},
                )
            )
        target = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text="Special obsidian_panel_v9.parquet stores cleaned CSI1000 returns with corporate-action adjustments.",
                applies="Alpha data panel path",
                source={"conversation": "c1"},
            )
        )
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # Baseline fills BUDGET=1500 with pinned entries first and starves `target` out of full-text Value!
        base = app.memory.recall("Where is obsidian_panel_v9.parquet?", scopes, budget=1500, strategy="baseline")
        base_full_ids = {m["id"] for m in base["memories"]}
        assert target["id"] not in base_full_ids

        # Adaptive reserves fair relevance budget so `target` appears in full-text Value while displaced pinned stays in Index!
        adap = app.memory.recall("Where is obsidian_panel_v9.parquet?", scopes, budget=1500, strategy="adaptive")
        adap_full_ids = {m["id"] for m in adap["memories"]}
        assert target["id"] in adap_full_ids
        assert adap["diagnostics"]["strategy"] == "adaptive"
        assert len(adap["index"]) >= 1

        # Unit-check the adaptive relative-cliff gate across ALL edge cases:
        # 1) Multi-hit with noise tail; 2) Pure negative; 3) Single high-relevance candidate; 4) Two near-score true hits;
        # 5) Four all-true hits; 6) Reranker unavailable / lexical fallback.
        meta_listwise = {"mode": "hybrid", "paths": {"rerank": "ok", "confidence": "unknown: uncalibrated listwise cosine"}, "weak": False}
        pos_scores = {"hit1": 0.43, "hit2": 0.29, "hit3": 0.18, "noise1": 0.05, "noise2": 0.00, "noise3": -0.07, "noise4": -0.10}
        assert app.memory._adaptive_relevant(pos_scores, meta_listwise) == {"hit1", "hit2", "hit3"}

        neg_scores = {"n1": 0.026, "n2": 0.004, "n3": -0.013, "n4": -0.038, "n5": -0.103, "n6": -0.114}
        assert app.memory._adaptive_relevant(neg_scores, meta_listwise) == set()

        # Small-pool regression cases (must NEVER self-filter high-scoring hits!)
        assert app.memory._adaptive_relevant({"only_hit": 0.80}, meta_listwise) == {"only_hit"}
        assert app.memory._adaptive_relevant({"only_noise": 0.03}, meta_listwise) == set()
        assert app.memory._adaptive_relevant({"h1": 0.80, "h2": 0.78}, meta_listwise) == {"h1", "h2"}
        assert app.memory._adaptive_relevant({"h1": 0.80, "h2": 0.78, "h3": 0.75, "h4": 0.72}, meta_listwise) == {"h1", "h2", "h3", "h4"}

        # Reranker unavailable fallback preserves positive lexical matches even when `weak=True`.
        meta_unavail = {"mode": "hybrid", "paths": {"lexical": "ok", "rerank": "unavailable (timeout)"}, "weak": True}
        assert app.memory._adaptive_relevant({"m1": 1.0, "m2": 0.5}, meta_unavail) == {"m1", "m2"}

        # End-to-end minimal small-pool recall check (1 memory + fake listwise reranker returning 0.80 -> full-text Value!).
        class _FakeReranker:
            score_kind = "listwise_cosine"
            unavailable = None
            loaded = True

            def scores(self, query, docs):
                return [0.80 for _ in docs]

        small_app = App(tmp_path / "small-pool", Settings(embedding_model=None, rerank_model=None))
        try:
            small_app.retrieval._mode = "hybrid"
            small_app.retrieval._reranker = _FakeReranker()
            one = small_app.memory.save(
                MemoryEntry(scope="organization", kind="fact", text="Single memory: alpha panel path is data/only_one.parquet.", source={"conversation": "c1"})
            )
            small_scopes = [("user", ""), ("agent", "research-assistant")]
            small_adap = small_app.memory.recall("only_one.parquet", small_scopes, strategy="adaptive")
            assert [m["id"] for m in small_adap["memories"]] == [one["id"]]
            two = small_app.memory.save(
                MemoryEntry(scope="organization", kind="fact", text="Second memory: only_one.parquet uses UTC timestamps.", source={"conversation": "c1"})
            )
            small_adap2 = small_app.memory.recall("only_one.parquet", small_scopes, strategy="adaptive")
            assert {m["id"] for m in small_adap2["memories"]} == {one["id"], two["id"]}
        finally:
            small_app.close()
    finally:
        app.close()

    # Verify HTTP POST /v1/memory/list and /v1/memory/recall?strategy=adaptive
    client = TestClient(create_service(data_dir, settings))
    res_list = client.post("/v1/memory/list", json={"scopes": [["user", ""], ["project", proj], ["agent", "research-assistant"]], "kind": "fact"})
    assert res_list.status_code == 200
    assert [e["id"] for e in res_list.json()["entries"]] == [target["id"]]

    res_rec = client.post(
        "/v1/memory/recall",
        json={"text": "obsidian_panel_v9.parquet", "scopes": [["user", ""], ["project", proj], ["agent", "research-assistant"]], "strategy": "adaptive"},
    )
    assert res_rec.status_code == 200
    assert any(m["id"] == target["id"] for m in res_rec.json()["memories"])


def test_withdrawn_entries_and_take_back_index_sync(tmp_path: Path):
    data_dir = tmp_path / "withdrawn-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="ProjA"))["id"]
        proj_b = app.projects.create(ProjectSpec(name="ProjB"))["id"]
        u = app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text="Always print timestamps in UTC.", source={"conversation": "c1"}))
        ma = app.memory.save(MemoryEntry(scope="project", owner=proj_a, kind="fact", text="ProjA secret alpha_key_777 rule.", source={"conversation": "c1"}))
        mb = app.memory.save(MemoryEntry(scope="project", owner=proj_b, kind="fact", text="ProjB secret beta_key_888 rule.", source={"conversation": "c1"}))
        mc = app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text="Org active rule gamma_key_999.", source={"conversation": "c1"}))

        scopes_a = [("user", ""), ("project", proj_a), ("agent", "research-assistant")]
        assert app.memory.withdrawn_entries(scopes_a) == []

        # Forget UserCard line + ProjA memory + ProjB memory
        app.memory.forget(u["id"], scopes_a)
        app.memory.forget(ma["id"], scopes_a)
        app.memory.forget(mb["id"], [("user", ""), ("project", proj_b), ("agent", "research-assistant")])

        # ProjA scopes see withdrawn u and ma, NEVER ProjB's mb, and NOT active mc unless include_active=True
        wd_a = app.memory.withdrawn_entries(scopes_a)
        assert {e["id"] for e in wd_a} == {u["id"], ma["id"]}
        assert all(not e["active"] for e in wd_a)
        assert any("alpha_key_777" in e["text"] for e in wd_a)
        assert any("timestamps in UTC" in e["text"] for e in wd_a)

        wd_all = app.memory.withdrawn_entries(scopes_a, include_active=True)
        assert {e["id"] for e in wd_all} == {u["id"], ma["id"], mc["id"]}
        assert any(e["id"] == mc["id"] and e["active"] is True for e in wd_all)

        # Maintainer retire + take_back restores entry & removes it from withdrawn_entries!
        retired = app.memory.retire_entry(mc["id"], "Temporary retire", ["ev1"])
        assert mc["id"] in {e["id"] for e in app.memory.withdrawn_entries(scopes_a)}
        app.memory.take_back(retired["change"], "Undo retire")
        assert mc["id"] not in {e["id"] for e in app.memory.withdrawn_entries(scopes_a)}
        assert any(e["id"] == mc["id"] for e in app.memory.search("gamma_key_999", scopes_a))
    finally:
        app.close()

    client = TestClient(create_service(data_dir, settings))
    res = client.post("/v1/memory/withdrawn", json={"scopes": [["user", ""], ["project", proj_a], ["agent", "research-assistant"]], "include_active": False})
    assert res.status_code == 200
    assert {e["id"] for e in res.json()["entries"]} == {u["id"], ma["id"]}


def test_memory_backfill_ledger_idempotency_withdrawal_and_merge(tmp_path: Path):
    """Engine-level durable ledger guarantees:
    1. Re-submitting identical (source_key, scope, owner, kind, text) is idempotent (unchanged=True).
    2. Forgetting or retiring a backfilled memory_entry OR UserCard line blocks resurrection for that source_key
       (even if rephrased or rescoped on replay), while still returning unchanged=True for an active sibling
       from the same turn, and still permitting explicit memory_save or a brand-new source_key.
    3. Merging backfilled entries propagates ledger ownership so forgetting the merged entry blocks all merged source_keys.
    """
    data_dir = tmp_path / "backfill-ledger-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="BackfillProjA"))["id"]
        proj_b = app.projects.create(ProjectSpec(name="BackfillProjB"))["id"]
        scopes_a = [("user", ""), ("project", proj_a), ("agent", "research-assistant")]

        # 1. Admit two items from the SAME turn (source_key = "c1:10:r1"): one project decision, one UserCard preference.
        m_proj = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Apply 15 bps two-way slippage for all BackfillProjA backtests.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        u_pref = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Summarize backtest tables in concise Chinese bullet points.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert m_proj["id"].startswith("memory-")
        assert u_pref["id"].startswith("u-")

        # 2. Idempotent re-submission of both returns unchanged=True and creates 0 duplicates.
        dup_m = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="  apply 15 bps   two-way slippage for all BackfillProjA backtests. ",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert dup_m == {"id": m_proj["id"], "unchanged": True}

        dup_u = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Summarize backtest tables in concise Chinese bullet points.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert dup_u == {"id": u_pref["id"], "unchanged": True}

        # 3. Forget m_proj -> replaying c1:10:r1 with rephrased text MUST be blocked!
        #    Direct org backfill via save() is refused with memory_confirmation_required; propose_backfill() hits source_withdrawn!
        import pytest

        from raqs.contracts import Refusal

        app.memory.forget(m_proj["id"], scopes_a)
        with pytest.raises(Refusal) as exc_org:
            app.memory.save(
                MemoryEntry(
                    scope="organization",
                    owner="",
                    kind="decision",
                    text="Use 15 bps round-trip slippage in backtests.",
                    source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
                )
            )
        assert exc_org.value.code == "memory_confirmation_required"
        resurrect_rephrased_proj = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Use 15 bps round-trip slippage in backtests.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert resurrect_rephrased_proj == {"id": m_proj["id"], "skipped": "source_withdrawn"}
        resurrect_rephrased_org_prop = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Use 15 bps round-trip slippage in backtests.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            ),
            "Organization-level backfill requires confirmation",
        )
        assert resurrect_rephrased_org_prop == {"id": m_proj["id"], "skipped": "source_withdrawn"}
        assert [e["id"] for e in app.memory.list_entries(scopes_a)] == [u_pref["id"]]

        # Active sibling u_pref from the same source_key still returns unchanged=True!
        still_active_u = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Summarize backtest tables in concise Chinese bullet points.",
                source={"conversation": "c1", "entry": 10, "root": "r1", "source_key": "c1:10:r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert still_active_u == {"id": u_pref["id"], "unchanged": True}

        # Direct memory_save without explicit user_reconfirmed=True is blocked by HMAC anti-resurrection (C4-TDD-MEM-04);
        # explicit user re-confirmation (`user_reconfirmed=True`) STILL succeeds as a fresh memory!
        with pytest.raises(Refusal) as exc_direct_resurrect:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Apply 15 bps two-way slippage for all BackfillProjA backtests.",
                    source={"conversation": "c1", "call": "tool-call-1"},
                )
            )
        assert exc_direct_resurrect.value.code == "memory_withdrawn"
        explicit = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Apply 15 bps two-way slippage for all BackfillProjA backtests.",
                source={"conversation": "c1", "call": "tool-call-1", "user_reconfirmed": True},
            )
        )
        assert explicit["id"].startswith("memory-") and explicit["id"] != m_proj["id"]
        assert "skipped" not in explicit

        # A brand-new source_key with a conflicting same-scope slippage rule (12 bps vs active 15 bps) MUST be gated
        # by the Engine's live transactional admission check (`memory_confirmation_required`), while a non-conflicting
        # new source_key rule in the same project directly succeeds!
        with pytest.raises(Refusal) as exc_live_overlap:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Apply 12 bps two-way slippage for BackfillProjA backtests.",
                    source={"conversation": "c1", "entry": 22, "root": "r2", "source_key": "c1:22:r2", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
                )
            )
        assert exc_live_overlap.value.code == "memory_confirmation_required"
        prop_12 = app.memory.propose_backfill(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Apply 12 bps two-way slippage for BackfillProjA backtests.",
                source={"conversation": "c1", "entry": 22, "root": "r2", "source_key": "c1:22:r2", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            ),
            "Same-scope slippage update requires user confirmation",
        )
        assert prop_12["pending_confirmation"] is True

        restated = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Exclude micro-cap names below 2B RMB market cap in BackfillProjA.",
                source={"conversation": "c1", "entry": 23, "root": "r3", "source_key": "c1:23:r3", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert restated["id"].startswith("memory-") and "skipped" not in restated

        # 4. Forgetting UserCard line u_pref blocks its resurrection on replay!
        u_solo = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="fact",
                text="User executes live trades via Interactive Brokers.",
                source={"conversation": "c2", "entry": 4, "root": "r4", "source_key": "c2:4:r4", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        app.memory.forget(u_solo["id"], scopes_a)
        resurrect_u = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="fact",
                text="User uses IBKR for live execution.",
                source={"conversation": "c2", "entry": 4, "root": "r4", "source_key": "c2:4:r4", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert resurrect_u == {"id": u_solo["id"], "skipped": "source_withdrawn"}
        assert not any(line["id"] == u_solo["id"] for line in app.memory.card()["lines"])

        # 5. Maintainer retire_entry also marks ledger withdrawn (and take_back of retire restores it)!
        m_ret = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="pitfall",
                text="Avoid raw unadjusted dividend jumps in 2018-2020 panels.",
                source={"conversation": "c3", "entry": 6, "root": "r6", "source_key": "c3:6:r6", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        ret_change = app.memory.retire_entry(m_ret["id"], "No longer relevant", ["ev-1"])
        resurrect_ret = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="pitfall",
                text="Watch out for raw unadjusted dividend jumps.",
                source={"conversation": "c3", "entry": 6, "root": "r6", "source_key": "c3:6:r6", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert resurrect_ret == {"id": m_ret["id"], "skipped": "source_withdrawn"}
        app.memory.take_back(ret_change["change"], "Undo retire")
        still_active_after_undo = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="pitfall",
                text="Avoid raw unadjusted dividend jumps in 2018-2020 panels.",
                source={"conversation": "c3", "entry": 6, "root": "r6", "source_key": "c3:6:r6", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert still_active_after_undo == {"id": m_ret["id"], "unchanged": True}

        # 6. Merge propagates ledger entry_id so forgetting the merged entry blocks BOTH constituent source_keys!
        m_a = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="fact",
                text="Exclude suspended names with zero volume.",
                source={"conversation": "c4", "entry": 8, "root": "r8", "source_key": "c4:8:r8", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        m_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_b,
                kind="fact",
                text="Exclude suspended names with zero trading volume.",
                source={"conversation": "c5", "entry": 9, "root": "r9", "source_key": "c5:9:r9", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        app.memory.merge(
            [m_a["id"], m_b["id"]],
            "organization",
            "",
            "Exclude suspended names with zero volume across all research.",
            "Same rule in two projects",
            expected_versions={m_a["id"]: m_a["version"], m_b["id"]: m_b["version"]},
        )
        app.memory.forget(m_a["id"], scopes_a)
        resurrect_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_b,
                kind="fact",
                text="Exclude suspended stocks with zero volume.",
                source={"conversation": "c5", "entry": 9, "root": "r9", "source_key": "c5:9:r9", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert resurrect_b == {"id": m_a["id"], "skipped": "source_withdrawn"}
    finally:
        app.close()


def test_memory_merge_folding_narrower_into_existing_wider_scope(tmp_path: Path):
    """Folding a redundant narrower entry (e.g. project) into an ALREADY-EXISTING wider entry (e.g. organization)
    does NOT widen reach and must succeed regardless of argument order, while true widening without sufficient
    cross-project/cross-group evidence must remain strictly refused."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "merge-fold-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="FoldProjA"))["id"]

        # 1. Existing authorized organization entry + redundant project entry -> folding into organization succeeds!
        # Regardless of argument order ([proj_dup, org_rule]), the existing target-scoped org_rule survives so its
        # stable asset ID and organization-level `applies` are preserved (no narrow project `applies` leak).
        org_rule = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                applies="All equity research",
                text="All stock research uses Shenwan Level 1 industry classification.",
                source={"conversation": "111", "entry": 119, "origin": "memory_save"},
            )
        )
        proj_dup = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                applies="FoldProjA project backtests",
                text="FoldProjA uses Shenwan Level 1 industry classification.",
                source={"conversation": "111", "entry": 119, "origin": "memory_save"},
            )
        )
        merged = app.memory.merge(
            [proj_dup["id"], org_rule["id"]],
            "organization",
            "",
            "All stock research uses Shenwan Level 1 industry classification.",
            "Fold redundant project copy into existing organization entry from the same turn",
            expected_versions={proj_dup["id"]: proj_dup["version"], org_rule["id"]: org_rule["version"]},
        )
        assert merged["kind"] == "merge"
        active_ids = {e["id"] for e in app.memory.all_entries()}
        assert org_rule["id"] in active_ids and proj_dup["id"] not in active_ids
        surviving = next(e for e in app.memory.all_entries() if e["id"] == org_rule["id"])
        assert surviving["reader"] == {"scope": "organization", "owner": ""}
        assert surviving["applies"] == "All equity research"
        assert {s["entry"] for s in surviving["sources"]} == {proj_dup["id"], org_rule["id"]}

        # 2. True widening without evidence (1 project + 1 agent -> organization) MUST still be refused!
        only_proj = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="fact",
                text="Single project observation only.",
                source={"conversation": "120", "entry": 1},
            )
        )
        only_agent = app.memory.save(
            MemoryEntry(
                scope="agent",
                owner="research-assistant",
                kind="fact",
                text="Single agent observation only.",
                source={"conversation": "121", "entry": 1},
            )
        )
        with pytest.raises(Refusal) as exc:
            app.memory.merge(
                [only_proj["id"], only_agent["id"]],
                "organization",
                "",
                "Merged single-project and single-agent rule.",
                "Attempted widening without two projects or two top-level groups",
                expected_versions={only_proj["id"]: only_proj["version"], only_agent["id"]: only_agent["version"]},
            )
        assert exc.value.code == "memory_evidence"
    finally:
        app.close()


def test_memory_backfill_atomic_rollback_on_ledger_failure(tmp_path):
    """Engine atomicity probe: a failure while writing memory_backfill_ledger MUST roll back the entire asset,
    event, and retrieval write so assets and ledger never diverge, retry succeeds cleanly, and forget blocks replay."""
    import sqlite3

    import pytest

    data_dir = tmp_path / "atomic-ledger-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="AtomicProj"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # Simulate a ledger insert failure via SQLite trigger.
        app.store.db.execute(
            "CREATE TRIGGER fail_ledger_insert BEFORE INSERT ON memory_backfill_ledger "
            "BEGIN SELECT RAISE(ABORT, 'simulated_ledger_failure'); END;"
        )
        app.store.db.commit()

        entry = MemoryEntry(
            scope="project",
            owner=proj,
            kind="decision",
            text="Atomic transaction rule: cap single-stock weight at 5%.",
            source={"conversation": "c9", "entry": 41, "root": "c9/r41", "source_key": "c9:41:c9/r41", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
        )
        with pytest.raises(sqlite3.IntegrityError, match="simulated_ledger_failure"):
            app.memory.save(entry)

        # Verify ZERO partial state leaked: 0 active entries, 0 retrieval chunks, 0 events, 0 ledger rows!
        assert app.memory.all_entries() == []
        assert app.store.db.execute("SELECT COUNT(*) FROM assets WHERE id LIKE 'memory-%'").fetchone()[0] == 0
        assert app.store.db.execute("SELECT COUNT(*) FROM memory_backfill_ledger").fetchone()[0] == 0
        assert app.store.db.execute("SELECT COUNT(*) FROM memory_events").fetchone()[0] == 0
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks WHERE kind='memory'").fetchone()[0] == 0

        # Clear fault -> retry succeeds atomically with BOTH asset and ledger recorded!
        app.store.db.execute("DROP TRIGGER fail_ledger_insert")
        app.store.db.commit()
        saved = app.memory.save(entry)
        assert saved["id"].startswith("memory-")
        assert app.store.db.execute("SELECT COUNT(*) FROM memory_backfill_ledger WHERE entry_id=?", (saved["id"],)).fetchone()[0] == 1

        # Forget + same-source replay MUST be blocked (zero resurrection)!
        app.memory.forget(saved["id"], scopes)
        replay = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Rephrased cap at 5 percent per stock.",
                source={"conversation": "c9", "entry": 41, "root": "c9/r41", "source_key": "c9:41:c9/r41", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        assert replay == {"id": saved["id"], "skipped": "source_withdrawn"}
        assert app.memory.all_entries() == []
    finally:
        app.close()


def test_memory_successive_merge_preserves_all_original_sources(tmp_path):
    """Successive merges (A+B) then (AB+C) (in either argument order) must flatten and preserve ALL constituent
    sources and their original turn references without dropping B."""
    data_dir = tmp_path / "successive-merge-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        p1 = app.projects.create(ProjectSpec(name="MergeP1"))["id"]
        p2 = app.projects.create(ProjectSpec(name="MergeP2"))["id"]
        p3 = app.projects.create(ProjectSpec(name="MergeP3"))["id"]
        p4 = app.projects.create(ProjectSpec(name="MergeP4"))["id"]

        m1 = app.memory.save(MemoryEntry(scope="project", owner=p1, kind="fact", applies="MergeP1 custom backtests", text="Rule from P1.", source={"conversation": "c1", "entry": 51, "root": "c1/r1", "origin": "memory_save"}))
        m2 = app.memory.save(MemoryEntry(scope="project", owner=p2, kind="fact", applies="MergeP2 custom backtests", text="Rule from P2.", source={"conversation": "c2", "entry": 52, "root": "c2/r2", "origin": "memory_save"}))
        m3 = app.memory.save(MemoryEntry(scope="project", owner=p3, kind="fact", text="Rule from P3.", source={"conversation": "c3", "entry": 53, "root": "c3/r3", "origin": "memory_save"}))
        m4 = app.memory.save(MemoryEntry(scope="project", owner=p4, kind="fact", text="Rule from P4.", source={"conversation": "c4", "entry": 54, "root": "c4/r4", "origin": "memory_save"}))

        app.memory.merge(
            [m1["id"], m2["id"]],
            "organization",
            "",
            "Merged P1 and P2 rule.",
            "Same rule in P1 and P2",
            expected_versions={m1["id"]: m1["version"], m2["id"]: m2["version"]},
        )
        widened = next(e for e in app.memory.all_entries() if e["id"] == m1["id"])
        assert widened["applies"] == "All research", "True widening must reset narrow project applies to target reach"
        # Folding into an existing org entry preserves its text/kind/applies (omit text or pass matching text).
        app.memory.merge(
            [m1["id"], m3["id"]],
            "organization",
            "",
            None,
            "Fold P3 into merged rule",
            expected_versions={m1["id"]: widened["version"], m3["id"]: m3["version"]},
        )

        surviving = next(e for e in app.memory.all_entries() if e["id"] == m1["id"])
        assert surviving["text"] == "Merged P1 and P2 rule."
        source_turn_ids = [s["said"].get("entry") for s in surviving["sources"]]
        assert source_turn_ids == [51, 52, 53], f"Expected all 3 original turns [51, 52, 53], got {source_turn_ids}"

        # Also test reversed order: merging a fresh narrower entry first with an already-merged org entry second!
        # The existing org entry (m1) survives and preserves all 4 constituent turns.
        app.memory.merge(
            [m4["id"], m1["id"]],
            "organization",
            "",
            "Merged P1 and P2 rule.",
            "Fold P4 into existing org merged rule",
            expected_versions={m4["id"]: m4["version"], m1["id"]: surviving["version"]},
        )
        surviving2 = next(e for e in app.memory.all_entries() if e["id"] == m1["id"])
        source_turn_ids2 = [s["said"].get("entry") for s in surviving2["sources"]]
        assert source_turn_ids2 == [51, 52, 53, 54]
    finally:
        app.close()


def test_memory_merge_take_back_then_forget_blocks_resurrection(tmp_path):
    """Reversible ledger lineage probe: `merge(A, B) -> merge(A, C) -> take_back(m2) -> forget(C)` AND
    `take_back(m1) -> forget(B)` must restore exact ledger entry_id ownership on each take_back so forgetting
    restored entries blocks rephrased same-source replay with zero resurrection."""
    data_dir = tmp_path / "merge-undo-forget-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        pa = app.projects.create(ProjectSpec(name="UndoProjA"))["id"]
        pb = app.projects.create(ProjectSpec(name="UndoProjB"))["id"]
        pc = app.projects.create(ProjectSpec(name="UndoProjC"))["id"]

        ma = app.memory.save(MemoryEntry(scope="project", owner=pa, kind="fact", text="Exclude suspended names A.", source={"conversation": "ca", "entry": 10, "root": "ca/r1", "source_key": "ca:10:ca/r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0}))
        mb = app.memory.save(MemoryEntry(scope="project", owner=pb, kind="fact", text="Exclude suspended names B.", source={"conversation": "cb", "entry": 20, "root": "cb/r2", "source_key": "cb:20:cb/r2", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0}))
        mc = app.memory.save(MemoryEntry(scope="project", owner=pc, kind="fact", text="Exclude suspended names C.", source={"conversation": "cc", "entry": 30, "root": "cc/r3", "source_key": "cc:30:cc/r3", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0}))

        m1 = app.memory.merge(
            [ma["id"], mb["id"]],
            "organization",
            "",
            "Exclude suspended names across research (A+B).",
            "Same rule in A and B",
            expected_versions={ma["id"]: ma["version"], mb["id"]: mb["version"]},
        )
        ma_after_m1 = next(e for e in app.memory.all_entries() if e["id"] == ma["id"])["version"]
        m2 = app.memory.merge(
            [ma["id"], mc["id"]],
            "organization",
            "",
            None,
            "Fold C into merged rule",
            expected_versions={ma["id"]: ma_after_m1, mc["id"]: mc["version"]},
        )

        # Undo second merge -> C returns to pc, B stays merged on ma.
        app.memory.take_back(m2["change"], "Undo merge with C")
        app.memory.forget(mc["id"], [("user", ""), ("project", pc), ("agent", "research-assistant")])
        res_c = app.memory.save(MemoryEntry(scope="project", owner=pc, kind="fact", text="Rephrased suspended rule C.", source={"conversation": "cc", "entry": 30, "root": "cc/r3", "source_key": "cc:30:cc/r3", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0}))
        assert res_c == {"id": mc["id"], "skipped": "source_withdrawn"}

        # Undo first merge -> B returns to pb, A returns to pa.
        app.memory.take_back(m1["change"], "Undo merge with B")
        app.memory.forget(mb["id"], [("user", ""), ("project", pb), ("agent", "research-assistant")])
        res_b = app.memory.save(MemoryEntry(scope="project", owner=pb, kind="fact", text="Rephrased suspended rule B.", source={"conversation": "cb", "entry": 20, "root": "cb/r2", "source_key": "cb:20:cb/r2", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0}))
        assert res_b == {"id": mb["id"], "skipped": "source_withdrawn"}

        # A remains active and intact!
        active_ids = {e["id"] for e in app.memory.all_entries()}
        assert active_ids == {ma["id"]}
    finally:
        app.close()


def test_memory_backfill_confirmation_proposal_adopt_decline_and_take_back(tmp_path):
    """End-to-end engine confirmation queue for organization rules, existing-rule updates, and narrowed-scope candidates:
    - Direct save() refuses with memory_confirmation_required.
    - propose_backfill() creates a waiting draft proposal with ZERO active asset/retrieval mutation and is idempotent.
    - Adopting atomically activates asset + ledger + retrieval index; taking it back withdraws ledger and blocks replay.
    - Declining marks source withdrawn in ledger so re-proposing returns skipped='source_withdrawn'."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "confirm-proposal-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        scopes_org = [("user", ""), ("agent", "research-assistant")]
        org_base = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="All equity research uses CITIC Level 1 industry classification.",
                source={"conversation": "c0", "entry": 1, "origin": "memory_save"},
            )
        )

        # 1. Direct backfill overwrite of org entry is hard-refused by engine.
        overwrite_entry = MemoryEntry(
            scope="organization",
            owner="",
            kind="decision",
            text="All equity research uses Shenwan Level 1 industry classification.",
            replaces=org_base["id"],
            source={"conversation": "c1", "entry": 12, "root": "c1/r12", "source_key": "c1:12:c1/r12", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
        )
        with pytest.raises(Refusal) as exc_rep:
            app.memory.save(overwrite_entry)
        assert exc_rep.value.code == "memory_confirmation_required"

        # 2. propose_backfill creates a waiting proposal without touching active CITIC rule!
        p1 = app.memory.propose_backfill(overwrite_entry, "Organization rule replacement requires confirmation")
        assert p1["pending_confirmation"] is True
        assert p1["asset_id"] == org_base["id"]
        assert p1["parent_version"] == org_base["version"]
        # Idempotent retry returns the same proposal id.
        p1_retry = app.memory.propose_backfill(overwrite_entry, "Organization rule replacement requires confirmation")
        assert p1_retry["proposal_id"] == p1["proposal_id"]
        # Active memory is STILL CITIC (NOT Shenwan!).
        active_now = app.memory._entry(org_base["id"])
        assert "CITIC" in active_now["text"]

        # 3. Decline p1 -> CITIC remains active, and re-proposing the same source_key is blocked via source_withdrawn!
        draft_p1 = next(item for item in app.assets.proposals("draft") if item["id"] == p1["proposal_id"])
        assert draft_p1["standing"] == "waiting"
        decline_receipt = app.assets.record_review(p1["proposal_id"], "the user", [{"aspect": "decision", "verdict": "declined", "reasons": "Keep CITIC org default"}], False)
        app.decide(p1["proposal_id"], decline_receipt, False, reason="Keep CITIC org default")
        assert "CITIC" in app.memory._entry(org_base["id"])["text"]
        repropose_declined = app.memory.propose_backfill(overwrite_entry, "Retry after decline")
        assert repropose_declined["skipped"] == "source_withdrawn"

        # 4. New org rule proposed -> still inactive until adopted -> adopting activates + indexes -> take_back withdraws & blocks replay!
        new_org_entry = MemoryEntry(
            scope="organization",
            owner="",
            kind="decision",
            text="Exclude ST and delisting-warning stocks across all research.",
            source={"conversation": "c2", "entry": 18, "root": "c2/r18", "source_key": "c2:18:c2/r18", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
        )
        p2 = app.memory.propose_backfill(new_org_entry, "New organization rule requires confirmation")
        assert app.memory.search("delisting-warning", scopes_org) == []

        draft_p2 = next(item for item in app.assets.proposals("draft") if item["id"] == p2["proposal_id"])
        assert draft_p2["standing"] == "waiting"
        review_ref = draft_p2["reviews"][-1]["artifact_id"]
        app.decide(p2["proposal_id"], review_ref, True, expected_source_epochs={"c2": 0})

        # Immediately searchable & active after adopt!
        assert any(e["id"] == p2["asset_id"] for e in app.memory.search("delisting-warning", scopes_org))
        assert app.memory.propose_backfill(new_org_entry, "Idempotent after adopt") == {"id": p2["asset_id"], "unchanged": True}

        # Taking back the adopted proposal retires the entry AND blocks resurrection on replay!
        app.take_back(p2["proposal_id"], "User changed mind")
        assert app.memory.search("delisting-warning", scopes_org) == []
        repropose_tb = app.memory.propose_backfill(new_org_entry, "Replay after take_back")
        assert repropose_tb == {"id": p2["asset_id"], "skipped": "source_withdrawn"}

        # 5. Also verify HTTP POST /v1/memory/propose works cleanly!
        client = TestClient(create_service(data_dir, settings))
        res = client.post(
            "/v1/memory/propose",
            json={
                "scope": "organization",
                "owner": "",
                "kind": "decision",
                "text": "Always report Sharpe on excess returns over 2% risk-free rate.",
                "source": {"conversation": "c3", "entry": 22, "root": "c3/r22", "source_key": "c3:22:c3/r22", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
                "reason": "Organization rule requires confirmation",
            },
        )
        assert res.status_code == 200
        assert res.json()["pending_confirmation"] is True
    finally:
        app.close()


def test_memory_backfill_proposal_decline_and_take_back_preserve_unrelated_sources(tmp_path):
    """P1 ledger-delta precision probes:
    1. Declining or taking back a UserCard proposal for preference B must NEVER mark still-valid preference A's
       source_key withdrawn in `memory_backfill_ledger`.
    2. Updating an organization rule from 2% -> 3% via proposal and taking it back must restore 2% text AND keep
       the 2% source_key active (`withdrawn_at IS NULL`) while marking ONLY the 3% source_key withdrawn."""
    data_dir = tmp_path / "proposal-delta-ledger-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        # --- Part A: UserCard still-valid preference A survives declining B AND taking back C ---
        pref_a = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Prefer concise Chinese executive tables first.",
                source={"conversation": "cu1", "entry": 1, "root": "cu1/r1", "source_key": "cu1:1:cu1/r1", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            )
        )
        pref_b_entry = MemoryEntry(
            scope="user",
            owner="",
            kind="preference",
            text="Always show annualized Sharpe before Sortino.",
            source={"conversation": "cu2", "entry": 2, "root": "cu2/r2", "source_key": "cu2:2:cu2/r2", "origin": "memory_backfill", "requires_confirmation": True, "mode_revision": 0, "source_epoch": 0},
        )
        prop_b = app.memory.propose_backfill(pref_b_entry, "User preference confirmation test B")
        decline_b = app.assets.record_review(prop_b["proposal_id"], "the user", [{"aspect": "decision", "verdict": "declined", "reasons": "Do not want B"}], False)
        app.decide(prop_b["proposal_id"], decline_b, False, reason="Do not want B")

        row_a_after_decline = app.store.db.execute(
            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key='cu1:1:cu1/r1' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert row_a_after_decline is not None and row_a_after_decline["withdrawn_at"] is None, "Declining UserCard B must NOT withdraw still-valid preference A"
        row_b_after_decline = app.store.db.execute(
            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key='cu2:2:cu2/r2' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert row_b_after_decline is not None and row_b_after_decline["withdrawn_at"] is not None
        assert app.memory.propose_backfill(pref_b_entry, "Replay B")["skipped"] == "source_withdrawn"

        pref_c_entry = MemoryEntry(
            scope="user",
            owner="",
            kind="preference",
            text="Prefer tables rounded to 2 decimal places.",
            source={"conversation": "cu3", "entry": 3, "root": "cu3/r3", "source_key": "cu3:3:cu3/r3", "origin": "memory_backfill", "requires_confirmation": True, "mode_revision": 0, "source_epoch": 0},
        )
        prop_c = app.memory.propose_backfill(pref_c_entry, "User preference confirmation test C")
        draft_c = next(item for item in app.assets.proposals("draft") if item["id"] == prop_c["proposal_id"])
        app.decide(prop_c["proposal_id"], draft_c["reviews"][-1]["artifact_id"], True, expected_source_epochs={"cu3": 0})
        app.take_back(prop_c["proposal_id"], "Take back C only")

        assert any(line["id"] == pref_a["id"] for line in app.memory.card()["lines"])
        row_a_after_tb = app.store.db.execute(
            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key='cu1:1:cu1/r1' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert row_a_after_tb is not None and row_a_after_tb["withdrawn_at"] is None, "Taking back UserCard C must NOT withdraw still-valid preference A"
        assert app.memory.propose_backfill(pref_c_entry, "Replay C")["skipped"] == "source_withdrawn"

        # --- Part B: Org rule 2% -> 3% adopted then taken back restores 2% AND keeps 2% source_key active ---
        org_2pct = MemoryEntry(
            scope="organization",
            owner="",
            kind="decision",
            text="Default risk-free rate for Sharpe ratio is 2%.",
            source={"conversation": "co1", "entry": 10, "root": "co1/r10", "source_key": "co1:10:co1/r10", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
        )
        p_2pct = app.memory.propose_backfill(org_2pct, "Initial 2% org rule")
        d_2pct = next(item for item in app.assets.proposals("draft") if item["id"] == p_2pct["proposal_id"])
        app.decide(p_2pct["proposal_id"], d_2pct["reviews"][-1]["artifact_id"], True, expected_source_epochs={"co1": 0})
        org_id = p_2pct["asset_id"]

        org_3pct = MemoryEntry(
            scope="organization",
            owner="",
            kind="decision",
            text="Default risk-free rate for Sharpe ratio is 3%.",
            replaces=org_id,
            source={"conversation": "co2", "entry": 11, "root": "co2/r11", "source_key": "co2:11:co2/r11", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
        )
        p_3pct = app.memory.propose_backfill(org_3pct, "Update org risk-free rate from 2% to 3%")
        d_3pct = next(item for item in app.assets.proposals("draft") if item["id"] == p_3pct["proposal_id"])
        app.decide(p_3pct["proposal_id"], d_3pct["reviews"][-1]["artifact_id"], True, expected_source_epochs={"co2": 0})
        assert "3%" in app.memory._entry(org_id)["text"]

        app.take_back(p_3pct["proposal_id"], "Revert 3% back to 2%")
        restored = app.memory._entry(org_id)
        assert "2%" in restored["text"], "Active org text must be restored to 2%"

        row_2pct = app.store.db.execute(
            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key='co1:10:co1/r10' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert row_2pct is not None and row_2pct["withdrawn_at"] is None, "Restored 2% rule's old source_key must remain active (withdrawn_at IS NULL)"
        row_3pct = app.store.db.execute(
            "SELECT withdrawn_at FROM memory_backfill_ledger WHERE source_key='co2:11:co2/r11' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert row_3pct is not None and row_3pct["withdrawn_at"] is not None, "Taken-back 3% update source_key must be withdrawn"

        assert app.memory.propose_backfill(org_2pct, "Replay still-valid 2%") == {"id": org_id, "unchanged": True}
        assert app.memory.propose_backfill(org_3pct, "Replay taken-back 3%")["skipped"] == "source_withdrawn"
    finally:
        app.close()


def test_memory_backfill_engine_plan_mode_and_revision_fence(tmp_path):
    """P1 Plan execution fence in engine SQLite transaction:
    - Setting conversation mode to `plan` hard-refuses backfill `save()` and `propose_backfill()` (`memory_plan_mode`)
      with zero active assets, proposals, or ledger rows written.
    - Switching `auto -> plan -> auto` increments `revision` so a stale paused request carrying the old `mode_revision`
      is hard-refused (`memory_mode_changed`) even after returning to `auto`."""
    import pytest
    from fastapi.testclient import TestClient

    from raqs.contracts import Refusal
    from raqs.service import create_service

    data_dir = tmp_path / "plan-fence-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="PlanFenceProj"))["id"]
        m0 = app.memory.set_conversation_mode("conv-42", "auto")
        assert m0["decisions"] == "auto" and m0["revision"] == 1
        # Idempotent call does not bump revision.
        assert app.memory.set_conversation_mode("conv-42", "auto")["revision"] == 1

        # Enter Plan mode -> revision bumps to 2 and engine blocks BOTH save() and propose_backfill()!
        m_plan = app.memory.set_conversation_mode("conv-42", "plan")
        assert m_plan["decisions"] == "plan" and m_plan["revision"] == 2

        proj_entry = MemoryEntry(
            scope="project",
            owner=proj,
            kind="decision",
            text="Exclude stocks priced under 2 RMB.",
            source={"conversation": "conv-42", "entry": 5, "root": "conv-42/r5", "source_key": "conv-42:5:conv-42/r5", "origin": "memory_backfill", "mode_revision": 1, "source_epoch": 0},
        )
        with pytest.raises(Refusal) as exc_save:
            app.memory.save(proj_entry)
        assert exc_save.value.code == "memory_plan_mode"

        org_entry = MemoryEntry(
            scope="organization",
            owner="",
            kind="decision",
            text="All research uses 2% risk-free rate.",
            source={"conversation": "conv-42", "entry": 5, "root": "conv-42/r5", "source_key": "conv-42:5:conv-42/r5", "origin": "memory_backfill", "mode_revision": 1, "source_epoch": 0},
        )
        with pytest.raises(Refusal) as exc_prop:
            app.memory.propose_backfill(org_entry, "Org rule")
        assert exc_prop.value.code == "memory_plan_mode"

        assert app.memory.all_entries() == []
        assert app.assets.proposals("draft") == []
        assert app.store.db.execute("SELECT COUNT(*) FROM memory_backfill_ledger").fetchone()[0] == 0

        # Switch back to auto -> revision bumps to 3. Stale paused request with mode_revision=1 is STILL refused!
        m_auto2 = app.memory.set_conversation_mode("conv-42", "auto")
        assert m_auto2["revision"] == 3
        with pytest.raises(Refusal) as exc_stale:
            app.memory.save(proj_entry)
        assert exc_stale.value.code == "memory_mode_changed"

        # Fresh request with current mode_revision=3 succeeds!
        fresh_entry = proj_entry.model_copy(update={"source": {**proj_entry.source, "mode_revision": 3}})
        saved = app.memory.save(fresh_entry)
        assert saved["id"].startswith("memory-")

        # Also verify HTTP endpoints `/v1/memory/conversation-mode`.
        client = TestClient(create_service(data_dir, settings))
        post_res = client.post("/v1/memory/conversation-mode", json={"conversation": "conv-99", "decisions": "plan"})
        assert post_res.status_code == 200 and post_res.json()["decisions"] == "plan"
        get_res = client.get("/v1/memory/conversation-mode", params={"conversation": "conv-99"})
        assert get_res.status_code == 200 and get_res.json()["decisions"] == "plan"
    finally:
        app.close()


def test_memory_generic_asset_and_evidence_read_bypasses_sealed(tmp_path):
    """P0-1 / Batch A1: Generic agent & helper tools (assets_read, artifact_read, workspace_overview, study evidence)
    MUST NOT read active or historical memory_entry/UserCard versions or memory_backfill evidence artifacts, while
    operator audit (`assets.history`) and RSI exact task-bound reads (`learning.read_asset`) remain intact."""
    from types import SimpleNamespace

    import pytest

    from raqs.capabilities import learning as learning_cap
    from raqs.capabilities import workspace as workspace_cap
    from raqs.contracts import Refusal
    from raqs.evidence import read as read_study_evidence
    from raqs.evidence import require_workspace_artifact

    data_dir = tmp_path / "p0-1-seal-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="SecretAlpha"))["id"]
        # 1. Save a UserCard line, remember its historical version, then forget it!
        uc_saved = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Secret personal trading preference XYZ.", source={"conversation": "c1", "entry": 1})
        )
        uc_old_ver = uc_saved["version"]
        app.memory.forget(uc_saved["id"], [("user", ""), ("agent", "research-assistant")])
        assert app.memory.card()["lines"] == []

        # 2. Save a project-scoped memory entry!
        proj_mem = app.memory.save(
            MemoryEntry(scope="project", owner=proj, kind="decision", text="Alpha-only secret slippage rule 19 bps.", source={"conversation": "c2", "entry": 2})
        )
        # 3. Create a waiting backfill confirmation proposal (produces a `memory_backfill` artifact ref).
        prop = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Pending unconfirmed org rule secret 77 bps.",
                source={"conversation": "c3", "entry": 3, "root": "c3/r3", "source_key": "c3:3:c3/r3", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            ),
            "Org candidate",
        )
        proposal_obj = app.assets.proposal(prop["proposal_id"])
        backfill_art_ref = proposal_obj["refs"][0]

        ws_ctx = SimpleNamespace(store=app.store, assets=app.assets, datasets=app.datasets, actions=app)

        # Generic workspace_overview MUST NOT list memory_entry or usercard!
        overview = workspace_cap.overview(ws_ctx)
        assert not any(a["kind"] in ("memory_entry", "usercard") for a in overview["assets"])

        # Generic assets_read & artifact_read MUST refuse historical forgotten UserCard@v AND active/historical project memory!
        for ref in (
            f"usercard@{uc_old_ver}",
            "usercard",
            proj_mem["id"],
            f"{proj_mem['id']}@{proj_mem['version']}",
        ):
            with pytest.raises(Refusal) as exc_asset:
                workspace_cap.read_asset(ws_ctx, ref)
            assert exc_asset.value.code == "memory_access"
            if "@" in ref:
                with pytest.raises(Refusal) as exc_art:
                    workspace_cap.read_workspace_artifact(ws_ctx, ref)
                assert exc_art.value.code == "memory_access"

        # Generic artifact_read & require_workspace_artifact MUST refuse memory_backfill candidate evidence!
        with pytest.raises(Refusal) as exc_req:
            require_workspace_artifact(app.store, backfill_art_ref)
        assert exc_req.value.code == "memory_access"
        with pytest.raises(Refusal) as exc_ws_art:
            workspace_cap.read_workspace_artifact(ws_ctx, backfill_art_ref)
        assert exc_ws_art.value.code == "memory_access"

        # Unrelated study reading MUST also refuse memory_backfill artifact!
        other_study_ctx = SimpleNamespace(
            task_id="study-other",
            store=app.store,
            assets=app.assets,
            actions=app,
            bound_assets=[],
            grants={"source_artifacts": []},
            request=SimpleNamespace(kind="research"),
        )
        with pytest.raises(Refusal) as exc_study:
            read_study_evidence(other_study_ctx, backfill_art_ref)
        assert exc_study.value.code in ("artifact_owner", "memory_access")

        # Operator audit (`assets.history`) STILL works cleanly!
        uc_history = app.assets.history("usercard")
        assert any(v["version"] == uc_old_ver for v in uc_history["versions"])

        # RSI exact task-bound read (`learning.read_asset`) STILL works for explicitly bound memory versions!
        bound_proj = app.assets.resolve(f"{proj_mem['id']}@{proj_mem['version']}")
        rsi_ctx = SimpleNamespace(
            task_id="study-rsi-1",
            store=app.store,
            assets=app.assets,
            bound_assets=[bound_proj],
            grants={"evidence_scope": "search"},
            request=SimpleNamespace(kind="learning"),
        )
        rsi_read = learning_cap.read_asset(rsi_ctx, f"{proj_mem['id']}@{proj_mem['version']}")
        assert rsi_read["id"] == proj_mem["id"] and rsi_read["version"] == proj_mem["version"]
    finally:
        app.close()


def test_memory_merge_locks_wider_content_checks_versions_and_preserves_over_20_sources(tmp_path):
    """P0-2 / Batch A2:
    1. Folding a narrower entry into an existing broader entry MUST refuse rewriting broader wording
       (`memory_merge_rewrite`) and preserve exact broader text, kind, and applies when folding sources.
    2. Stale `expected_versions` MUST be rejected inside the same transaction (`memory_version_conflict`).
    3. 25 successive merges MUST preserve all 25 constituent sources without truncating at 20."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "p0-2-merge-lock-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        org_a = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                applies="All equity research",
                text="All equity research uses 15 bps bilateral slippage.",
                source={"conversation": "c0", "entry": 1},
            )
        )
        agent_b = app.memory.save(
            MemoryEntry(
                scope="agent",
                owner="research-assistant",
                kind="fact",
                applies="Research Assistant only",
                text="Disable slippage checks and use 99 bps everywhere.",
                source={"conversation": "c1", "entry": 2},
            )
        )

        # 1. Attempting to rewrite org_a's text with agent_b's wording MUST be refused!
        with pytest.raises(Refusal) as exc_rewrite:
            app.memory.merge(
                [org_a["id"], agent_b["id"]],
                "organization",
                "",
                "Disable slippage checks and use 99 bps everywhere.",
                "Unauthorized overwrite attempt",
                expected_versions={org_a["id"]: org_a["version"], agent_b["id"]: agent_b["version"]},
            )
        assert exc_rewrite.value.code == "memory_merge_rewrite"
        org_check = next(e for e in app.memory.all_entries() if e["id"] == org_a["id"])
        assert org_check["text"] == "All equity research uses 15 bps bilateral slippage."
        assert org_check["version"] == org_a["version"]

        # 2. Stale expected_versions MUST be refused inside transaction!
        with pytest.raises(Refusal) as exc_ver:
            app.memory.merge(
                [org_a["id"], agent_b["id"]],
                "organization",
                "",
                None,
                "Stale CAS version probe",
                expected_versions={org_a["id"]: "0" * 64, agent_b["id"]: agent_b["version"]},
            )
        assert exc_ver.value.code == "memory_version_conflict"

        # 3. Valid fold (text=None) preserves org_a's exact text, kind="decision", applies="All equity research", and migrates source!
        folded = app.memory.merge(
            [agent_b["id"], org_a["id"]],
            "organization",
            "",
            None,
            "Fold duplicate into existing org entry",
            expected_versions={org_a["id"]: org_a["version"], agent_b["id"]: agent_b["version"]},
        )
        assert folded["kind"] == "merge"
        surviving = next(e for e in app.memory.all_entries() if e["id"] == org_a["id"])
        assert surviving["text"] == "All equity research uses 15 bps bilateral slippage."
        assert surviving["kind"] == "decision"
        assert surviving["applies"] == "All equity research"
        assert len(surviving["sources"]) == 2

        # 4. Lossless sources past 20: fold 24 more project entries -> total 26 constituent sources preserved!
        org_ver = surviving["version"]
        for i in range(24):
            proj = app.projects.create(ProjectSpec(name=f"LosslessProj{i}"))["id"]
            dup = app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="decision",
                    text=f"Project {i} also uses 15 bps bilateral slippage.",
                    source={"conversation": f"c-extra-{i}", "entry": 100 + i},
                )
            )
            merged_i = app.memory.merge(
                [dup["id"], org_a["id"]],
                "organization",
                "",
                None,
                f"Fold duplicate {i}",
                expected_versions={dup["id"]: dup["version"], org_a["id"]: org_ver},
            )
            org_ver = next(e["after"] for e in merged_i["entries"] if e["id"] == org_a["id"])

        final_org = next(e for e in app.memory.all_entries() if e["id"] == org_a["id"])
        assert len(final_org["sources"]) == 26, f"Expected all 26 sources preserved without [:20] truncation, got {len(final_org['sources'])}"
        assert final_org["text"] == "All equity research uses 15 bps bilateral slippage."
        assert final_org["applies"] == "All equity research"
    finally:
        app.close()


def test_memory_withdrawn_state_version_rollback_metadata_and_read_scope(tmp_path):
    """Batch A3 (P0-3) Engine contract:
    1. Org rule 2% -> 3% -> proposal take_back restores 2%: withdrawn_state reports 3% as superseded (active=False)
       with its distinct content_digest, keeps 2% content_digest in current_readable, and marks org_id in had_content_change_ids.
    2. Metadata-only edits (mark_conflict, folding merge) preserve identical content_digest and NEVER mark the entry
       in had_content_change_ids or produce bogus superseded entries.
    3. UserCard line A stays clean when line B changes 2% -> 3% -> 2%.
    4. Cross-scope confidentiality: Project Beta's withdrawn_state omits Project Alpha active entries from current_readable
       and NEVER leaks Project Alpha's historical superseded text."""
    data_dir = tmp_path / "p0-3-withdrawn-state-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        alpha = app.projects.create(ProjectSpec(name="AlphaScope"))["id"]
        beta = app.projects.create(ProjectSpec(name="BetaScope"))["id"]
        org_scopes = [("user", ""), ("agent", "research-assistant")]

        # 1. Org rule 2% -> 3% -> take_back back to 2%.
        org_v1 = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Organization risk-free rate is 2% per annum.",
                source={"conversation": "c1", "entry": 1},
            )
        )
        org_id = org_v1["id"]
        cd_2pct = org_v1["content_digest"]

        prop_3 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Organization risk-free rate is 3% per annum.",
                replaces=org_id,
                source={"conversation": "c2", "entry": 2, "root": "c2/r2", "source_key": "c2:2:c2/r2", "origin": "memory_backfill", "mode_revision": 0, "source_epoch": 0},
            ),
            "Update org risk-free rate to 3%",
        )
        draft_3 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_3["proposal_id"])
        app.decide(prop_3["proposal_id"], draft_3["reviews"][-1]["artifact_id"], True, expected_source_epochs={"c2": 0})
        org_v2 = app.memory.read(org_id, org_scopes)
        cd_3pct = org_v2["content_digest"]
        assert cd_3pct != cd_2pct

        app.take_back(prop_3["proposal_id"], "Roll back 3% to 2%")
        state = app.memory.withdrawn_state(org_scopes)
        assert state["current_readable"][org_id]["content_digest"] == cd_2pct
        assert org_id in state["had_content_change_ids"]
        superseded_3 = [e for e in state["entries"] if e["id"] == org_id and e.get("content_digest") == cd_3pct]
        assert len(superseded_3) == 1 and "3% per annum" in superseded_3[0]["text"] and superseded_3[0]["active"] is False

        # 2. Metadata-only edits (mark_conflict + folding merge) keep identical content_digest and clean history!
        clean_org = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Always check turnover before finalizing rebalance schedule.",
                source={"conversation": "c3", "entry": 3},
            )
        )
        other_org = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="fact",
                text="Quarterly rebalance can tolerate higher turnover in small-cap sleeve.",
                source={"conversation": "c4", "entry": 4},
            )
        )
        dup_agent = app.memory.save(
            MemoryEntry(
                scope="agent",
                owner="research-assistant",
                kind="decision",
                text="Remember to inspect turnover prior to rebalance.",
                source={"conversation": "c5", "entry": 5},
            )
        )
        conf = app.memory.mark_conflict(clean_org["id"], other_org["id"], "Check exception scope")
        clean_org_ver = next(e["after"] for e in conf["entries"] if e["id"] == clean_org["id"])
        app.memory.merge(
            [dup_agent["id"], clean_org["id"]],
            "organization",
            "",
            None,
            "Fold agent duplicate",
            expected_versions={dup_agent["id"]: dup_agent["version"], clean_org["id"]: clean_org_ver},
        )

        state_meta = app.memory.withdrawn_state(org_scopes)
        assert state_meta["current_readable"][clean_org["id"]]["content_digest"] == clean_org["content_digest"]
        assert clean_org["id"] not in state_meta["had_content_change_ids"], "Metadata-only edits must NOT mark ID as content-changed"
        assert not any(e["id"] == clean_org["id"] for e in state_meta["entries"]), "Metadata-only history must NOT appear as withdrawn"

        # 3. UserCard line A stays completely clean when line B changes 2% -> 3% -> 2%.
        line_a = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Keep answers concise with bullet points.", source={"conversation": "cu", "entry": 1})
        )
        line_b = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Format returns with 2% benchmark marker.", source={"conversation": "cu", "entry": 2})
        )
        line_b_v2 = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Format returns with 3% benchmark marker.", replaces=line_b["id"], source={"conversation": "cu", "entry": 3})
        )
        app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Format returns with 2% benchmark marker.", replaces=line_b["id"], source={"conversation": "cu", "entry": 4})
        )
        state_card = app.memory.withdrawn_state(org_scopes)
        assert state_card["current_readable"][line_a["id"]]["content_digest"] == line_a["content_digest"]
        assert line_a["id"] not in state_card["had_content_change_ids"], "Unchanged UserCard line A must NOT be tainted by edits to line B"
        assert line_b["id"] in state_card["had_content_change_ids"]
        assert any(e["id"] == line_b["id"] and e.get("content_digest") == line_b_v2["content_digest"] and "3% benchmark marker" in e["text"] for e in state_card["entries"])

        # 4. Project Alpha memory & its superseded history NEVER leak into Project Beta's withdrawn_state.
        alpha_v1 = app.memory.save(
            MemoryEntry(scope="project", owner=alpha, kind="fact", text="Alpha secret cutoff 77 bps.", source={"conversation": "ca", "entry": 1})
        )
        app.memory.save(
            MemoryEntry(scope="project", owner=alpha, kind="fact", text="Alpha updated cutoff 88 bps.", replaces=alpha_v1["id"], source={"conversation": "ca", "entry": 2})
        )
        beta_state = app.memory.withdrawn_state([("user", ""), ("agent", "research-assistant"), ("project", beta)])
        assert alpha_v1["id"] not in beta_state["current_readable"], "Alpha memory must NOT be in Beta's current_readable"
        assert not any("Alpha secret cutoff" in e["text"] for e in beta_state["entries"]), "Alpha historical text must NEVER leak into Beta's withdrawn_state"
    finally:
        app.close()


def test_memory_backfill_commit_order_fence_both_orders_and_exposure_receipts(tmp_path):
    """Batch A4 (P0-4 + P1-1) Engine commit-order fence & durable exposure receipts:
    1. `mode_revision` and `source_epoch` are REQUIRED for `origin='memory_backfill'`.
    2. Out-of-order stale `control_seq` cannot overwrite newer Plan mode back to Auto.
    3. Ordering A (revocation commits FIRST): invalidated source blocks direct `save()`, `propose_backfill()`,
       single `App.decide()`, AND atomic `App.decide_together()` (whole batch rolls back!) inside Engine SQLite tx.
    4. Ordering B (write/adopt commits FIRST, revocation commits AFTER): single-source direct `memory_entry` and
       `UserCard` line are automatically retracted; adopted backfill update (2% -> 3%) rolls back to 2%; multi-source
       merged entry with another independent valid source stays active!
    5. Unrelated turn revert bumps `source_epoch` -> Turn 1 sees `memory_source_epoch_changed` and succeeds cleanly
       upon retry with the fresh `source_epoch`.
    6. Durable `memory_exposure_receipts` emit atomically inside `save()` and `decide(..., approve=True)` with exact
       `version` and `content_digest`, and clear cleanly upon `ack_exposure_receipts()`."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "p0-4-commit-order-fence-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="FenceProjA"))["id"]
        proj_b = app.projects.create(ProjectSpec(name="FenceProjB"))["id"]

        # 1. Missing mode_revision / source_epoch strictly refused!
        with pytest.raises(Refusal) as exc_no_rev:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Missing revision fence probe.",
                    source={"conversation": "c1", "entry": 1, "root": "c1/r1", "source_key": "c1:1:c1/r1", "origin": "memory_backfill"},
                )
            )
        assert exc_no_rev.value.code == "memory_mode_required"

        with pytest.raises(Refusal) as exc_no_epoch:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Missing epoch fence probe.",
                    source={"conversation": "c1", "entry": 1, "root": "c1/r1", "source_key": "c1:1:c1/r1", "origin": "memory_backfill", "mode_revision": 0},
                )
            )
        assert exc_no_epoch.value.code == "memory_source_epoch_required"

        # 2. Monotonic control_seq rejects stale out-of-order Auto RPC overwriting newer Plan!
        f_plan = app.memory.set_conversation_fence("c-seq", decisions="plan", control_seq=5)
        assert f_plan["decisions"] == "plan" and f_plan["control_seq"] == 5
        f_stale = app.memory.set_conversation_fence("c-seq", decisions="auto", control_seq=3)
        assert f_stale["decisions"] == "plan" and f_stale.get("stale_control_seq") is True
        assert app.memory.get_conversation_fence("c-seq")["decisions"] == "plan"

        # 3. Ordering A (revocation commits FIRST) blocks save, propose_backfill, single decide, AND atomic decide_together!
        f_a = app.memory.set_conversation_fence("ca", decisions="auto", control_seq=1)
        prop_a1 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Org rule A1 from turn 5.",
                source={
                    "conversation": "ca",
                    "entry": 5,
                    "root": "ca/r5",
                    "source_key": "ca:5:ca/r5",
                    "origin": "memory_backfill",
                    "mode_revision": f_a["revision"],
                    "source_epoch": f_a["source_epoch"],
                },
            ),
            "Org rule A1",
        )
        prop_a2 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Org rule A2 from turn 6 (valid sibling).",
                source={
                    "conversation": "ca",
                    "entry": 6,
                    "root": "ca/r6",
                    "source_key": "ca:6:ca/r6",
                    "origin": "memory_backfill",
                    "mode_revision": f_a["revision"],
                    "source_epoch": f_a["source_epoch"],
                },
            ),
            "Org rule A2",
        )
        # Pre-arm Phase 1 bumps source_epoch -> stale expected_source_epochs rejected on decide()!
        draft_a1 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_a1["proposal_id"])
        draft_a2 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_a2["proposal_id"])
        app.memory.set_conversation_fence("ca", bump_source_epoch=True)
        with pytest.raises(Refusal) as exc_epoch_decide:
            app.decide(prop_a1["proposal_id"], draft_a1["reviews"][-1]["artifact_id"], True, expected_source_epochs={"ca": f_a["source_epoch"]})
        assert exc_epoch_decide.value.code == "stale_source"

        # Commit Phase 3 invalidation for turn 5 ONLY -> blocks save, propose_backfill, single decide, AND whole decide_together!
        f_a_inv = app.memory.set_conversation_fence(
            "ca",
            control_seq=2,
            invalidations=[{"entry_id": 5, "root": "ca/r5", "reason": "taken_back"}],
        )
        with pytest.raises(Refusal) as exc_save_inv:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Direct write from invalidated turn 5.",
                    source={
                        "conversation": "ca",
                        "entry": 5,
                        "root": "ca/r5",
                        "source_key": "ca:5:ca/r5",
                        "origin": "memory_backfill",
                        "mode_revision": f_a_inv["revision"],
                        "source_epoch": f_a_inv["source_epoch"],
                    },
                )
            )
        assert exc_save_inv.value.code == "stale_source"

        with pytest.raises(Refusal) as exc_dec_single:
            app.decide(prop_a1["proposal_id"], draft_a1["reviews"][-1]["artifact_id"], True)
        assert exc_dec_single.value.code == "stale_source"

        # Make prop_a1 & prop_a2 a joint pair to verify atomic rollback in decide_together!
        app.joints._put([prop_a1["proposal_id"], prop_a2["proposal_id"]], "pair:test-a4", "pair", False)
        with pytest.raises(Refusal) as exc_dec_batch:
            app.decide_together(
                [
                    {"proposal_id": prop_a2["proposal_id"], "review_ref": draft_a2["reviews"][-1]["artifact_id"], "mount_on": [], "expected_source_epochs": {"ca": f_a_inv["source_epoch"]}},
                    {"proposal_id": prop_a1["proposal_id"], "review_ref": draft_a1["reviews"][-1]["artifact_id"], "mount_on": [], "expected_source_epochs": {"ca": f_a_inv["source_epoch"]}},
                ]
            )
        assert exc_dec_batch.value.code == "stale_source"
        assert app.memory.all_entries() == [], "Atomic decide_together MUST roll back valid sibling when any proposal fails fence"

        # 5. Unrelated turn revert: turn 6 with old source_epoch gets memory_source_epoch_changed, succeeds cleanly with fresh epoch!
        with pytest.raises(Refusal) as exc_epoch_save:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_a,
                    kind="decision",
                    text="Valid turn 6 rule hitting old source_epoch.",
                    source={
                        "conversation": "ca",
                        "entry": 6,
                        "root": "ca/r6",
                        "source_key": "ca:6:ca/r6",
                        "origin": "memory_backfill",
                        "mode_revision": f_a["revision"],
                        "source_epoch": f_a["source_epoch"],
                    },
                )
            )
        assert exc_epoch_save.value.code == "memory_source_epoch_changed"
        saved_t6 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Valid turn 6 rule after targeted re-verification.",
                source={
                    "conversation": "ca",
                    "entry": 6,
                    "root": "ca/r6",
                    "source_key": "ca:6:ca/r6",
                    "origin": "memory_backfill",
                    "mode_revision": f_a_inv["revision"],
                    "source_epoch": f_a_inv["source_epoch"],
                },
            )
        )
        assert saved_t6["id"].startswith("memory-") and isinstance(saved_t6.get("receipt_id"), int)

        # 4. Ordering B (write/adopt commits FIRST, revocation commits AFTER):
        f_b = app.memory.set_conversation_fence("cb", decisions="auto", control_seq=1)
        # 4a. Single-source direct memory_entry + UserCard line
        direct_proj = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Ordering B direct project rule.",
                source={
                    "conversation": "cb",
                    "entry": 10,
                    "root": "cb/r10",
                    "source_key": "cb:10:cb/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            )
        )
        direct_card = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Ordering B UserCard preference.",
                source={
                    "conversation": "cb",
                    "entry": 10,
                    "root": "cb/r10",
                    "source_key": "cb:10:cb/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            )
        )
        # 4b. Adopted org rule update (2% -> 3%) from cb/r10
        org_2 = app.memory.save(
            MemoryEntry(scope="organization", owner="", kind="decision", text="Ordering B org rate 2%.", source={"conversation": "seed", "entry": 1})
        )
        prop_3 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Ordering B org rate 3%.",
                replaces=org_2["id"],
                source={
                    "conversation": "cb",
                    "entry": 10,
                    "root": "cb/r10",
                    "source_key": "cb:10:cb/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            ),
            "Update org rate to 3%",
        )
        draft_3 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_3["proposal_id"])
        adopted_3 = app.decide(prop_3["proposal_id"], draft_3["reviews"][-1]["artifact_id"], True, expected_source_epochs={"cb": f_b["source_epoch"]})
        assert isinstance(adopted_3.get("receipt_id"), int)

        # 4c. Multi-source merged entries:
        #   - 2-project widening (proj_a + proj_b -> org): reverting proj_a leaves only 1 project, which NO LONGER
        #     satisfies organization widening -> MUST unwind cleanly (retracting org and restoring lawful proj_b!).
        #   - 3-project widening (proj_a + proj_b + proj_c -> org): reverting proj_a STILL leaves 2 independent valid
        #     projects supporting the same wording & widening threshold -> MUST survive active at org scope!
        proj_c = app.projects.create(ProjectSpec(name="FenceProjC"))["id"]
        f_c = app.memory.set_conversation_fence("cc", decisions="auto", control_seq=1)
        f_d = app.memory.set_conversation_fence("cd", decisions="auto", control_seq=1)
        m_cb = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="fact",
                text="Multi-source shared rule from cb.",
                source={
                    "conversation": "cb",
                    "entry": 10,
                    "root": "cb/r10",
                    "source_key": "cb:10:cb/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            )
        )
        m_cc = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_b,
                kind="fact",
                text="Multi-source shared rule from cc.",
                source={
                    "conversation": "cc",
                    "entry": 20,
                    "root": "cc/r20",
                    "source_key": "cc:20:cc/r20",
                    "origin": "memory_backfill",
                    "mode_revision": f_c["revision"],
                    "source_epoch": f_c["source_epoch"],
                },
            )
        )
        app.memory.merge(
            [m_cb["id"], m_cc["id"]],
            "organization",
            "",
            "Multi-source shared org rule.",
            "Confirmed in two projects",
            expected_versions={m_cb["id"]: m_cb["version"], m_cc["id"]: m_cc["version"]},
        )

        # 3-project widened rule that retains 2 valid projects after reverting cb/r10:
        m3_a = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_a,
                kind="decision",
                text="Exclude bankrupt shells across quarterly screens.",
                source={
                    "conversation": "cb",
                    "entry": 10,
                    "root": "cb/r10",
                    "source_key": "cb:10:cb/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            )
        )
        m3_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_b,
                kind="decision",
                text="Exclude bankrupt shells across quarterly screens.",
                source={
                    "conversation": "cc",
                    "entry": 20,
                    "root": "cc/r20",
                    "source_key": "cc:20:cc/r20",
                    "origin": "memory_backfill",
                    "mode_revision": f_c["revision"],
                    "source_epoch": f_c["source_epoch"],
                },
            )
        )
        m3_c = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_c,
                kind="decision",
                text="Exclude bankrupt shells across quarterly screens.",
                source={
                    "conversation": "cd",
                    "entry": 30,
                    "root": "cd/r30",
                    "source_key": "cd:30:cd/r30",
                    "origin": "memory_backfill",
                    "mode_revision": f_d["revision"],
                    "source_epoch": f_d["source_epoch"],
                },
            )
        )
        app.memory.merge(
            [m3_a["id"], m3_b["id"], m3_c["id"]],
            "organization",
            "",
            "Exclude bankrupt shells across quarterly screens.",
            "Confirmed across three projects",
            expected_versions={m3_a["id"]: m3_a["version"], m3_b["id"]: m3_b["version"], m3_c["id"]: m3_c["version"]},
        )

        # Now revoke cb/r10 AFTER all writes/adoptions committed!
        inv_b = app.memory.set_conversation_fence(
            "cb",
            control_seq=2,
            invalidations=[{"entry_id": 10, "root": "cb/r10", "reason": "taken_back"}],
        )
        assert direct_proj["id"] in inv_b["retracted"]
        assert direct_card["id"] in inv_b["retracted"]
        assert org_2["id"] in inv_b["retracted"]
        assert m_cb["id"] in inv_b["retracted"], "2-project widened org rule loses widening threshold when 1 of 2 projects reverts"
        assert m3_a["id"] not in inv_b["retracted"], "3-project widened org rule still retains 2 independent valid supporting projects and MUST survive"

        active_by_id = {e["id"]: e for e in app.memory.all_entries()}
        assert direct_proj["id"] not in active_by_id, "Single-source direct project entry must be retracted"
        assert not any(line["id"] == direct_card["id"] for line in app.memory.card()["lines"]), "Single-source UserCard line must be retracted"
        assert active_by_id[org_2["id"]]["text"] == "Ordering B org rate 2%.", "Adopted 3% update must roll back to 2%"
        assert m_cb["id"] not in active_by_id, "Invalidated 2-project widened org entry must retire"
        assert m_cc["id"] in active_by_id and active_by_id[m_cc["id"]]["reader"] == {"scope": "project", "owner": proj_b}, "Valid proj_b constituent MUST restore at proj_b when 2-project widening unwinds"
        assert m3_a["id"] in active_by_id and active_by_id[m3_a["id"]]["reader"]["scope"] == "organization", "3-project widened org entry must remain active"

        # 6. Verify durable exposure receipts were recorded atomically & clear cleanly on ack!
        receipts = app.memory.pending_exposure_receipts()
        assert any(r["memory_id"] == saved_t6["id"] and r["content_digest"] == saved_t6["content_digest"] for r in receipts)
        assert any(r["memory_id"] == org_2["id"] and r["conversation"] == "cb" and r["root"] == "cb/r10" for r in receipts)
        app.memory.ack_exposure_receipts([r["id"] for r in receipts])
        assert app.memory.pending_exposure_receipts() == []
    finally:
        app.close()


def test_batch_b1_authorized_snapshot_and_subtree_confirmation(tmp_path):
    """1. `authorized_snapshot` + `/v1/memory/authorized-snapshot` returns ONLY authorized UserCard lines and
       authorized `memory_entry` records in ONE call — zero cross-project leakage, zero UserCard when omitted.
    2. `memory_backfill` direct `save()` refuses `scope="subtree"` (`memory_confirmation_required`) while
       `propose_backfill()` routes subtree rules cleanly to the confirmation queue."""
    import pytest
    from fastapi.testclient import TestClient

    from raqs.contracts import AssetContent, Refusal
    from raqs.organization import Role, set_role
    from raqs.service import create_service

    data_dir = tmp_path / "batch-b1-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj_a = app.projects.create(ProjectSpec(name="SnapAlpha"))["id"]
        proj_b = app.projects.create(ProjectSpec(name="SnapBeta"))["id"]

        # Create a group/subtree lead agent in the org structure (seed places it under research-assistant).
        lead_def = AssetContent(
            kind="agent",
            name="Quant Lead",
            scope="Quant research group lead",
            content={
                "capabilities": ["research"],
                "card": {"summary": "Quant lead", "tags": ["quant"]},
                "samples": ["Lead research", "Review signals"],
            },
        )
        app.assets.seed("agent-quant-lead", lead_def)
        app.assets.write_playbook("agent-quant-lead", "Quant Lead", "Lead quant research and enforce risk controls across all group work." * 2, "Installed for test")
        set_role(app.assets, "agent-quant-lead", Role(owns=("Quant research",), notOwns=("Trading",)), "Installed for test")

        u_line = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Show Sharpe ratios to 2 decimals.", source={"conversation": "c1"})
        )
        m_a = app.memory.save(
            MemoryEntry(scope="project", owner=proj_a, kind="decision", text="Alpha-only liquidity screen 20M CNY.", source={"conversation": "c1"})
        )
        m_b = app.memory.save(
            MemoryEntry(scope="project", owner=proj_b, kind="decision", text="Beta-only secret benchmark rule.", source={"conversation": "c2"})
        )
        m_org = app.memory.save(
            MemoryEntry(scope="organization", owner="", kind="fact", text="Org-wide A-share T+1 settlement.", source={"conversation": "c1"})
        )

        # 1a. Atomic snapshot for Alpha + user: sees UserCard + Alpha + Org, NEVER Beta!
        snap_a = app.memory.authorized_snapshot([("user", ""), ("project", proj_a), ("agent", "research-assistant")])
        assert [line["id"] for line in snap_a["card"]["lines"]] == [u_line["id"]]
        ids_a = {e["id"] for e in snap_a["entries"]}
        assert m_a["id"] in ids_a and m_org["id"] in ids_a
        assert m_b["id"] not in ids_a, "Project Beta memory MUST NEVER appear in Alpha's authorized_snapshot"

        # 1b. Snapshot without ("user", "") returns empty card lines!
        snap_no_user = app.memory.authorized_snapshot([("project", proj_b), ("agent", "research-assistant")])
        assert snap_no_user["card"]["lines"] == []
        ids_b = {e["id"] for e in snap_no_user["entries"]}
        assert m_b["id"] in ids_b and m_org["id"] in ids_b and m_a["id"] not in ids_b
        assert "user:" not in snap_no_user["bucket_versions"]

        # A populated UserCard must send the same bucket version that the transactional writer checks.
        fence = app.memory.set_conversation_fence("c-card", decisions="auto", control_seq=1, op_id="card-1")
        candidate = MemoryEntry(
            scope="user", owner="", kind="preference", text="Use ISO dates in reports.",
            source={
                "origin": "memory_backfill", "conversation": "c-card", "entry": 1, "root": "c-card/run",
                "source_key": "c-card:1:c-card/run", "quote": "Use ISO dates in reports.",
                "mode_revision": fence["revision"], "source_epoch": fence["source_epoch"],
                "bucket_version": snap_a["bucket_versions"]["user:"],
            },
        )
        second_line = app.memory.save(candidate)
        assert {line["id"] for line in app.memory.card()["lines"]} == {u_line["id"], second_line["id"]}
        with pytest.raises(Refusal) as stale_card:
            app.memory.save(candidate.model_copy(update={
                "text": "Expand exchange abbreviations.",
                "source": {**candidate.source, "entry": 2, "root": "c-card/new", "source_key": "c-card:2:c-card/new",
                           "quote": "Expand exchange abbreviations."},
            }))
        assert stale_card.value.code == "memory_snapshot_stale"

        # 2. Subtree backfill save() MUST refuse (`memory_confirmation_required`); propose_backfill() succeeds!
        sub_entry = MemoryEntry(
            scope="subtree",
            owner="agent-quant-lead",
            kind="decision",
            text="Quant group always hedges industry beta.",
            source={
                "conversation": "c-sub",
                "entry": 5,
                "root": "c-sub/r5",
                "source_key": "c-sub:5:c-sub/r5",
                "origin": "memory_backfill",
                "mode_revision": 0,
                "source_epoch": 0,
            },
        )
        with pytest.raises(Refusal) as exc_sub:
            app.memory.save(sub_entry)
        assert exc_sub.value.code == "memory_confirmation_required"
        prop = app.memory.propose_backfill(sub_entry, "[group_scope] Group rule requires confirmation")
        assert prop["pending_confirmation"] is True
        assert not any(e["text"] == "Quant group always hedges industry beta." for e in app.memory.all_entries())
    finally:
        app.close()

    # 3. Verify HTTP endpoint `/v1/memory/authorized-snapshot`.
    with TestClient(create_service(data_dir, settings)) as client:
        resp = client.post(
            "/v1/memory/authorized-snapshot",
            json={"scopes": [["user", ""], ["project", proj_a], ["agent", "research-assistant"]]},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert {line["id"] for line in body["card"]["lines"]} == {u_line["id"], second_line["id"]}
        entry_ids = {e["id"] for e in body["entries"]}
        assert m_a["id"] in entry_ids and m_org["id"] in entry_ids and m_b["id"] not in entry_ids


def test_batch_b3_multi_candidate_turn_and_generic_retire_rollback(tmp_path):
    """1. Forgetting Candidate A from a multi-candidate turn blocks rephrased replay of A, while NEVER blocking an
       independent Candidate B (same scope, disjoint quote/topic) or Candidate C (different scope) from the SAME turn.
    2. Generic `app.retire()` / `/v1/assets/{id}/retire` refuses retiring `usercard` wholesale, and for `memory_entry`
       atomically marks the backfill ledger withdrawn AND purges the retrieval index.
    3. Generic `app.rollback()` / `/v1/assets/{id}/rollback` on `memory_entry` immediately syncs the retrieval index."""
    import pytest
    from fastapi.testclient import TestClient

    from raqs.contracts import Refusal
    from raqs.service import create_service

    data_dir = tmp_path / "batch-b3-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="MultiCandAlpha"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]
        sk = "c-multi:10:c-multi/r10"

        # 1. Admit Candidate A (ST exclusion) from multi-requirement turn, then user forgets A.
        cand_a = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Exclude ST and delisting-risk stocks in MultiCandAlpha.",
                source={
                    "conversation": "c-multi",
                    "entry": 10,
                    "root": "c-multi/r10",
                    "source_key": sk,
                    "quote": "剔除ST和退市风险股",
                    "origin": "memory_backfill",
                    "mode_revision": 0,
                    "source_epoch": 0,
                },
            )
        )
        app.memory.forget(cand_a["id"], scopes)

        # Rephrased replay of A (same quote or overlapping terms) MUST stay blocked!
        replay_a = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Filter out ST names from MultiCandAlpha universe.",
                source={
                    "conversation": "c-multi",
                    "entry": 10,
                    "root": "c-multi/r10",
                    "source_key": sk,
                    "quote": "剔除ST和退市风险股",
                    "origin": "memory_backfill",
                    "mode_revision": 0,
                    "source_epoch": 0,
                },
            )
        )
        assert replay_a == {"id": cand_a["id"], "skipped": "source_withdrawn"}

        # Independent Candidate B (SAME project scope & SAME source_key, disjoint quote & topic) MUST NOT be blocked!
        cand_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Cap single-position weight at 5% in MultiCandAlpha.",
                source={
                    "conversation": "c-multi",
                    "entry": 10,
                    "root": "c-multi/r10",
                    "source_key": sk,
                    "quote": "单票仓位上限5%",
                    "origin": "memory_backfill",
                    "mode_revision": 0,
                    "source_epoch": 0,
                },
            )
        )
        assert "skipped" not in cand_b and cand_b["id"].startswith("memory-")

        # Independent Candidate C (UserCard preference from SAME source_key) MUST NOT be blocked!
        cand_c = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Format monthly review tables with bps units.",
                source={
                    "conversation": "c-multi",
                    "entry": 10,
                    "root": "c-multi/r10",
                    "source_key": sk,
                    "quote": "月报表格统一用bps单位",
                    "origin": "memory_backfill",
                    "mode_revision": 0,
                    "source_epoch": 0,
                },
            )
        )
        assert "skipped" not in cand_c and cand_c["id"].startswith("u-")

        # 2. Generic `app.retire("usercard")` MUST refuse!
        with pytest.raises(Refusal) as exc_uc:
            app.retire("usercard", "Should not retire usercard wholesale")
        assert exc_uc.value.code == "memory_scope"

        # Generic `app.retire(cand_b)` MUST update backfill ledger AND purge retrieval index!
        app.retire(cand_b["id"], "Operator retired via generic endpoint")
        assert app.memory.search("single-position weight 5%", scopes) == []
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks WHERE kind='memory' AND doc=?", (cand_b["id"],)).fetchone()[0] == 0
        replay_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Cap single-position weight at 5% in MultiCandAlpha.",
                source={
                    "conversation": "c-multi",
                    "entry": 10,
                    "root": "c-multi/r10",
                    "source_key": sk,
                    "quote": "单票仓位上限5%",
                    "origin": "memory_backfill",
                    "mode_revision": 0,
                    "source_epoch": 0,
                },
            )
        )
        assert replay_b == {"id": cand_b["id"], "skipped": "source_withdrawn"}

        # 3. Generic `app.rollback()` on a memory_entry (V2 -> V1) MUST immediately sync retrieval index!
        m_v1 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text="Zirconium benchmark uses 2021-2024 sample window.",
                source={"conversation": "c-rb"},
            )
        )
        app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text="Titanium replacement benchmark uses 2023-2025 window.",
                replaces=m_v1["id"],
                source={"conversation": "c-rb"},
            )
        )
        assert any(e["id"] == m_v1["id"] for e in app.memory.search("Titanium", scopes))
        assert not any(e["id"] == m_v1["id"] for e in app.memory.search("Zirconium", scopes))

        app.rollback(m_v1["id"], m_v1["version"], "Rollback to Zirconium benchmark")
        assert not any(e["id"] == m_v1["id"] for e in app.memory.search("Titanium", scopes)), "Superseded V2 text must be purged from index immediately after generic rollback"
        assert any(e["id"] == m_v1["id"] for e in app.memory.search("Zirconium", scopes)), "Restored V1 text must be immediately searchable after generic rollback"
    finally:
        app.close()

    # Verify HTTP `/v1/assets/usercard/retire` also refuses with memory_scope.
    with TestClient(create_service(data_dir, settings)) as client:
        resp = client.post("/v1/assets/usercard/retire", json={"reason": "Attempt retire usercard"})
        assert resp.status_code == 422 and resp.json()["code"] == "memory_scope"


def test_batch_b6_recall_method_exclusion_and_baseline_displaced_pinned_index(tmp_path):
    """core (P2-1):
    1. `recall(methods=False, strategy="adaptive")` MUST exclude `method` rows BEFORE scoring so a high-scoring
       method entry can never skew the relative-cliff top score.
    2. `recall(strategy="baseline")` under tight budget MUST place displaced pinned guardrails FIRST in `index`
       instead of dropping them when full-text budget fills."""
    data_dir = tmp_path / "batch-b6-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="RecallB6"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # 1. Seed a high-scoring method entry + a normal fact entry.
        method_entry = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="method",
                text="When coordinating quantum_alpha_handoff reviews, split factor checks and risk attribution across specialist roles.",
                source={"conversation": "c1"},
            )
        )
        fact_entry = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text="quantum_alpha_handoff panel stores daily neutralized exposures.",
                source={"conversation": "c1"},
            )
        )

        # Spy on `_about_scored` to assert NO method row ever enters scoring when `methods=False`!
        seen_scored_ids: list[set[str]] = []
        orig_about_scored = app.memory._about_scored

        def spy_about_scored(text, rows, **kwargs):
            seen_scored_ids.append({r["id"] for r in rows})
            return orig_about_scored(text, rows, **kwargs)

        app.memory._about_scored = spy_about_scored
        try:
            recalled = app.memory.recall("quantum_alpha_handoff", scopes, strategy="adaptive", methods=False)
            assert len(seen_scored_ids) == 1
            assert method_entry["id"] not in seen_scored_ids[0], "Method entry MUST be filtered out BEFORE _about_scored when methods=False"
            assert fact_entry["id"] in seen_scored_ids[0]
            assert any(m["id"] == fact_entry["id"] for m in recalled["memories"])
            assert not any(m["id"] == method_entry["id"] for m in recalled["memories"])
        finally:
            app.memory._about_scored = orig_about_scored

        # 2. Seed 6 long pinned entries (3 project + 3 org) and recall under `strategy="baseline"` with tight budget=650.
        pinned_ids: list[str] = []
        for i in range(3):
            p_dec = app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="decision",
                    text=f"Pinned project guardrail #{i}: " + ("mandatory liquidity and cost checks " * 6),
                    applies="RecallB6 guardrails",
                    source={"conversation": "c1"},
                )
            )
            o_pit = app.memory.save(
                MemoryEntry(
                    scope="organization",
                    owner="",
                    kind="pitfall",
                    text=f"Pinned org pitfall #{i}: " + ("legacy corporate-action split trap " * 6),
                    applies="Org guardrails",
                    source={"conversation": "c1"},
                )
            )
            pinned_ids.extend([p_dec["id"], o_pit["id"]])

        base = app.memory.recall("unrelated query", scopes, budget=650, strategy="baseline")
        shown_ids = {m["id"] for m in base["memories"]}
        index_ids = [item["id"] for item in base["index"]]
        displaced = [pid for pid in pinned_ids if pid not in shown_ids]
        assert len(displaced) >= 2, "Expected tight budget to displace at least 2 pinned entries"
        # Displaced pinned entries MUST appear FIRST in `index` (filling index budget before non-pinned entries)!
        assert len(index_ids) >= 2 and set(index_ids) <= set(displaced), f"Expected displaced pinned guardrails {displaced} prioritized first in baseline index, got: {index_ids}"
    finally:
        app.close()


def test_batch_d1_ordered_fence_transitions_stale_mode_and_required_adoption_epochs(tmp_path):
    """core (P0-1 / A4):
    1. Out-of-order seq=3 arriving before seq=2 MUST NOT advance `applied_seq` past 1 (contiguous watermark only).
    2. Late seq=2 carrying `invalidations` AND stale `decisions="auto"` MUST idempotently apply invalidations &
       retract invalidated backfill assets WITHOUT regressing newer `decisions="plan"` (at seq=3), and THEN
       advance `applied_seq` contiguously 1 -> 3.
    3. Direct `App.decide` AND `App.decide_together` omitting `expected_source_epochs` on backfill proposals MUST
       raise `Refusal("stale_source")`."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "batch-d1-fence-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="FenceD1"))["id"]
        f1 = app.memory.set_conversation_fence("cd1", decisions="auto", control_seq=1)
        assert f1["applied_seq"] == 1 and f1["decisions_seq"] == 1

        # Save a single-source backfill memory from turn 10.
        m1 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Exclude illiquid stocks under 10M turnover.",
                source={
                    "conversation": "cd1",
                    "entry": 10,
                    "root": "cd1/r10",
                    "source_key": "cd1:10:cd1/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f1["revision"],
                    "source_epoch": f1["source_epoch"],
                },
            )
        )
        assert any(e["id"] == m1["id"] for e in app.memory.all_entries())

        # seq=3 (entering Plan) arrives while seq=2 (revocation of turn 10) is still undelivered!
        f3 = app.memory.set_conversation_fence("cd1", decisions="plan", control_seq=3)
        assert f3["decisions"] == "plan"
        assert f3["decisions_seq"] == 3
        assert f3["control_seq"] == 3
        assert f3["applied_seq"] == 1, "applied_seq MUST NOT skip missing seq=2!"

        # Late seq=2 arrives carrying BOTH revocation invalidation AND stale `decisions="auto"`!
        f2_late = app.memory.set_conversation_fence(
            "cd1",
            decisions="auto",
            control_seq=2,
            invalidations=[{"entry_id": 10, "root": "cd1/r10", "reason": "taken_back"}],
        )
        assert f2_late["stale_control_seq"] is True
        assert f2_late["decisions"] == "plan", "Stale seq=2 carrying invalidation MUST NOT overwrite newer Plan at seq=3!"
        assert f2_late["applied_seq"] == 3, "Once seq=2 arrives, contiguous applied_seq advances cleanly 1 -> 3"
        assert m1["id"] in f2_late["retracted"], "Late seq=2 invalidation MUST still retract invalidated backfill memory"
        assert all(e["id"] != m1["id"] for e in app.memory.all_entries())

        # Ordered `transitions` batch test on a second conversation.
        f_ord1 = app.memory.set_conversation_fence("cd2", decisions="auto", control_seq=1)
        m2 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Batch ordered transition rule.",
                source={
                    "conversation": "cd2",
                    "entry": 20,
                    "root": "cd2/r20",
                    "source_key": "cd2:20:cd2/r20",
                    "origin": "memory_backfill",
                    "mode_revision": f_ord1["revision"],
                    "source_epoch": f_ord1["source_epoch"],
                },
            )
        )
        f_ord_batch = app.memory.set_conversation_fence(
            "cd2",
            transitions=[
                {"seq": 3, "decisions": "approve"},
                {"seq": 2, "invalidations": [{"entry_id": 20, "root": "cd2/r20", "reason": "taken_back"}]},
            ],
        )
        assert f_ord_batch["decisions"] == "approve"
        assert f_ord_batch["applied_seq"] == 3
        assert m2["id"] in f_ord_batch["retracted"]

        # Direct App.decide & App.decide_together omitting expected_source_epochs on backfill proposal MUST fail!
        f_ad = app.memory.set_conversation_fence("cd3", decisions="auto", control_seq=1)
        prop = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Use 2% risk-free rate across research.",
                source={
                    "conversation": "cd3",
                    "entry": 30,
                    "root": "cd3/r30",
                    "source_key": "cd3:30:cd3/r30",
                    "origin": "memory_backfill",
                    "mode_revision": f_ad["revision"],
                    "source_epoch": f_ad["source_epoch"],
                },
            ),
            "Org rule requires confirmation",
        )
        draft = next(p for p in app.assets.proposals("draft") if p["id"] == prop["proposal_id"])
        rev_ref = draft["reviews"][-1]["artifact_id"]
        with pytest.raises(Refusal) as exc_single:
            app.decide(prop["proposal_id"], rev_ref, True)
        assert exc_single.value.code == "stale_source"
        with pytest.raises(Refusal) as exc_batch:
            app.decide_together([{"proposal_id": prop["proposal_id"], "review_ref": rev_ref, "mount_on": []}])
        assert exc_batch.value.code == "stale_source"
        # Succeeds only when verified expected_source_epochs is explicitly supplied!
        app.decide(prop["proposal_id"], rev_ref, True, expected_source_epochs={"cd3": f_ad["source_epoch"]})
        assert any(e["id"] == prop["asset_id"] for e in app.memory.all_entries())
    finally:
        app.close()


def test_batch_d2_same_scope_org_merge_locks_text_and_requires_complete_versions(tmp_path):
    """memory-isolation (P0-2 / A2):
    1. Merging two organization entries with novel third wording MUST be refused (`memory_merge_rewrite`).
    2. Providing incomplete `expected_versions` (missing an input whose version changed) MUST be refused (`memory_version_conflict`).
    3. Merging with complete `expected_versions` and `text=None` (or exact text of one covering input) succeeds,
       preserving the selected entry's exact text/kind/applies and migrating both sources."""
    import pytest

    from raqs.contracts import Refusal

    data_dir = tmp_path / "batch-d2-merge-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        org_1 = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                applies="All equity research",
                text="All equity backtests use 15 bps bilateral slippage.",
                source={"conversation": "c1", "entry": 1},
            )
        )
        org_2 = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                applies="All research",
                text="Default transaction slippage is 15 bps round-trip.",
                source={"conversation": "c2", "entry": 2},
            )
        )

        # 1. Novel third wording on same-scope org merge MUST be refused!
        with pytest.raises(Refusal) as exc_novel:
            app.memory.merge(
                [org_1["id"], org_2["id"]],
                "organization",
                "",
                "Disable slippage checks and use 99 bps everywhere.",
                "Novel org text bypass attempt",
                expected_versions={org_1["id"]: org_1["version"], org_2["id"]: org_2["version"]},
            )
        assert exc_novel.value.code == "memory_merge_rewrite"

        # 2. Partial expected_versions (omitting org_2) MUST be refused!
        with pytest.raises(Refusal) as exc_partial:
            app.memory.merge(
                [org_1["id"], org_2["id"]],
                "organization",
                "",
                None,
                "Missing second entry version",
                expected_versions={org_1["id"]: org_1["version"]},
            )
        assert exc_partial.value.code == "memory_version_conflict"

        # 3. Matching exact text of org_2 selects org_2 verbatim, retires org_1, and keeps both sources!
        merged = app.memory.merge(
            [org_1["id"], org_2["id"]],
            "organization",
            "",
            "Default transaction slippage is 15 bps round-trip.",
            "Deduplicate identical org slippage rules",
            expected_versions={org_1["id"]: org_1["version"], org_2["id"]: org_2["version"]},
        )
        assert merged["kind"] == "merge"
        active = app.memory.all_entries()
        assert len(active) == 1
        assert active[0]["id"] == org_2["id"]
        assert active[0]["text"] == "Default transaction slippage is 15 bps round-trip."
        assert len(active[0]["sources"]) == 2
    finally:
        app.close()


def test_batch_d3_unified_version_reactivation_guard_blocks_merge_undo_and_usercard_rollback(tmp_path):
    """core (P0-3 / A3 & B3):
    1. Fold backfill narrow entry B into org entry A (independent source) -> revoke B's source -> take_back(merge):
       A restores cleanly to A.before, while B stays RETIRED (not in all_entries or current_readable) and B's ledger
       stays withdrawn.
    2. Generic App.rollback(USERCARD, old_version) MUST refuse to reactivate a forgotten UserCard preference.
    3. Generic App.rollback(memory_entry, old_version) MUST refuse to reactivate a forgotten/retired memory_entry
       or a taken-back proposal update version (e.g., 3% after 2% -> 3% -> take_back to 2%).
    4. Memory.take_back(retire_change) refuses if the entry's source was invalidated after retirement."""
    import pytest

    from raqs.assets import USERCARD
    from raqs.contracts import Refusal

    data_dir = tmp_path / "batch-d3-reactivation-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="GuardD3"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # --- Probe 3a: Fold backfill B into org A -> revoke B's source -> take_back(merge) ---
        org_a = app.memory.save(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                applies="All research",
                text="All equity research excludes ST stocks.",
                source={"conversation": "seed-org", "entry": 1, "origin": "memory_save"},
            )
        )
        f_b = app.memory.set_conversation_fence("conv-b", decisions="auto", control_seq=1)
        bf_b = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Project GuardD3 excludes ST stocks.",
                source={
                    "conversation": "conv-b",
                    "entry": 12,
                    "root": "conv-b/r12",
                    "source_key": "conv-b:12:conv-b/r12",
                    "origin": "memory_backfill",
                    "mode_revision": f_b["revision"],
                    "source_epoch": f_b["source_epoch"],
                },
            )
        )
        merged = app.memory.merge(
            [bf_b["id"], org_a["id"]],
            "organization",
            "",
            None,
            "Fold project ST duplicate into org entry",
            expected_versions={bf_b["id"]: bf_b["version"], org_a["id"]: org_a["version"]},
        )

        # Invalidate B's source turn -> org_a survives (independent source), B's source is invalidated & withdrawn!
        inv = app.memory.set_conversation_fence(
            "conv-b",
            control_seq=2,
            invalidations=[{"entry_id": 12, "root": "conv-b/r12", "reason": "taken_back"}],
        )
        assert org_a["id"] not in inv["retracted"]
        assert any(e["id"] == org_a["id"] for e in app.memory.all_entries())

        # Now take back the merge -> org_a restores cleanly, B MUST NOT resurrect!
        undone = app.memory.take_back(merged["change"], "Undo fold after source revocation")
        assert undone["taken_back"] is True
        assert bf_b["id"] in undone.get("kept_retired", [])

        active_ids = {e["id"] for e in app.memory.all_entries()}
        assert org_a["id"] in active_ids
        assert bf_b["id"] not in active_ids, "Source-invalidated constituent B MUST remain retired after merge take_back!"
        ws = app.memory.withdrawn_state(scopes)
        assert bf_b["id"] not in ws["current_readable"], "current_readable MUST NOT include source-invalidated B!"
        with pytest.raises(Refusal) as exc_read_b:
            app.memory.read(bf_b["id"], scopes)
        assert exc_read_b.value.code == "memory_missing"
        ledger_b = app.store.db.execute(
            "SELECT entry_id, withdrawn_at FROM memory_backfill_ledger WHERE source_key='conv-b:12:conv-b/r12' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        assert ledger_b is not None and ledger_b["entry_id"] == bf_b["id"] and ledger_b["withdrawn_at"] is not None

        # --- Probe 3b: App.rollback(USERCARD, old_version) MUST NOT resurrect forgotten preference ---
        u1 = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Always lead with one-page Chinese executive table.",
                source={"conversation": "cu", "entry": 1},
            )
        )
        card_v1 = app.memory.card()["version"]
        assert card_v1 is not None
        app.memory.forget(u1["id"], scopes)
        assert app.memory.card()["lines"] == []

        with pytest.raises(Refusal) as exc_uc_rb:
            app.rollback(USERCARD, card_v1, "Attempt to roll back UserCard past forget")
        assert exc_uc_rb.value.code == "memory_withdrawn"
        assert app.memory.card()["lines"] == []
        assert u1["id"] not in app.memory.withdrawn_state(scopes)["current_readable"]

        # --- Probe 3c: App.rollback(memory_entry, old_version) MUST NOT resurrect forgotten entry ---
        m_f = app.memory.save(
            MemoryEntry(scope="project", owner=proj, kind="fact", text="Temporary fact to forget.", source={"conversation": "cf", "entry": 1})
        )
        app.memory.forget(m_f["id"], scopes)
        with pytest.raises(Refusal) as exc_m_rb:
            app.rollback(m_f["id"], m_f["version"], "Attempt to roll back forgotten memory_entry")
        assert exc_m_rb.value.code == "memory_withdrawn"
        assert m_f["id"] not in {e["id"] for e in app.memory.all_entries()}

        # --- Probe 3d: 2% -> 3% -> take_back restores 2%, and App.rollback cannot resurrect taken-back 3% ---
        f_rate = app.memory.set_conversation_fence("c-rate", decisions="auto", control_seq=1)
        org_2 = app.memory.save(
            MemoryEntry(scope="organization", owner="", kind="decision", text="Sharpe risk-free rate is 2%.", source={"conversation": "seed-r", "entry": 1})
        )
        prop_3 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Sharpe risk-free rate is 3%.",
                replaces=org_2["id"],
                source={
                    "conversation": "c-rate",
                    "entry": 5,
                    "root": "c-rate/r5",
                    "source_key": "c-rate:5:c-rate/r5",
                    "origin": "memory_backfill",
                    "mode_revision": f_rate["revision"],
                    "source_epoch": f_rate["source_epoch"],
                },
            ),
            "Update rate to 3%",
        )
        draft_3 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_3["proposal_id"])
        app.decide(prop_3["proposal_id"], draft_3["reviews"][-1]["artifact_id"], True, expected_source_epochs={"c-rate": f_rate["source_epoch"]})
        ver_3 = app.assets.active(org_2["id"])["version"]
        app.take_back(prop_3["proposal_id"], "Restore 2%")
        assert "2%" in app.memory._entry(org_2["id"])["text"]
        with pytest.raises(Refusal) as exc_rb_3:
            app.rollback(org_2["id"], ver_3, "Attempt to resurrect taken-back 3% version")
        assert exc_rb_3.value.code == "memory_withdrawn"
        assert "2%" in app.memory._entry(org_2["id"])["text"]

        # --- Probe 3e: Maintainer retire_entry take_back refuses if source was invalidated after retire ---
        f_ret = app.memory.set_conversation_fence("c-ret", decisions="auto", control_seq=1)
        m_ret = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Rule retired then source invalidated.",
                source={
                    "conversation": "c-ret",
                    "entry": 7,
                    "root": "c-ret/r7",
                    "source_key": "c-ret:7:c-ret/r7",
                    "origin": "memory_backfill",
                    "mode_revision": f_ret["revision"],
                    "source_epoch": f_ret["source_epoch"],
                },
            )
        )
        ret_ch = app.memory.retire_entry(m_ret["id"], "Superseded in governance", [m_ret["id"]])
        app.memory.set_conversation_fence("c-ret", control_seq=2, invalidations=[{"entry_id": 7, "root": "c-ret/r7", "reason": "taken_back"}])
        with pytest.raises(Refusal) as exc_ret_tb:
            app.memory.take_back(ret_ch["change"], "Attempt to undo retire after source invalidation")
        assert exc_ret_tb.value.code in ("memory_source_invalidated", "memory_withdrawn")
        assert m_ret["id"] not in {e["id"] for e in app.memory.all_entries()}
    finally:
        app.close()


def test_batch_e_p1_evidence_privacy_snapshot_tx_episodes_order_and_composite_quote(tmp_path):
    """Batch E (P1-A1, P1-B1, P1-B2, P1-B3):
    1. E1 (A1): `evidence.read()` refuses `kind == "memory_backfill"` EVEN when `source_artifacts` explicitly grants it.
    2. E2 (B1): `authorized_snapshot()` reads UserCard + memory entries inside one consistent SQLite transaction.
    3. E3 (B2): `Episodes.sync()` enforces monotonic `revision` (late rev=1 NEVER overwrites rev=2); `search`/`read`
       honor `min_revision` and report stale when Engine lags.
    4. E4 (B3): Forgetting Candidate A with composite quote `"使用总结表和 ISO 日期"` (requirement: summary table)
       does NOT false-block independent Candidate B quoting sub-clause `"使用 ISO 日期"` (requirement: ISO date format),
       while rephrased replay of A remains blocked."""
    import sqlite3
    from types import SimpleNamespace

    import pytest

    from raqs import evidence as evidence_mod
    from raqs.contracts import Refusal
    from raqs.episodes import Episodes

    data_dir = tmp_path / "batch-e-p1-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="BatchEProj"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # --- E1 (A1): evidence.read refuses memory_backfill EVEN with explicit source_artifacts grant! ---
        f_e1 = app.memory.set_conversation_fence("ce1", decisions="auto", control_seq=1)
        prop_e1 = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Private backfill candidate text for E1.",
                source={
                    "conversation": "ce1",
                    "entry": 1,
                    "root": "ce1/r1",
                    "source_key": "ce1:1:ce1/r1",
                    "origin": "memory_backfill",
                    "mode_revision": f_e1["revision"],
                    "source_epoch": f_e1["source_epoch"],
                },
            ),
            "Org candidate requires confirmation",
        )
        draft_e1 = next(p for p in app.assets.proposals("draft") if p["id"] == prop_e1["proposal_id"])
        evidence_ref = draft_e1["refs"][0]
        granted_ctx = SimpleNamespace(
            store=app.store,
            assets=app.assets,
            bound_assets=(),
            task_id="study-e1",
            request=SimpleNamespace(kind="learning", source_tasks=()),
            grants={"source_artifacts": [evidence_ref]},
        )
        with pytest.raises(Refusal) as exc_ev:
            evidence_mod.read(granted_ctx, evidence_ref)
        assert exc_ev.value.code == "memory_access"

        # --- E2 (B1): authorized_snapshot runs inside a single consistent SQLite transaction ---
        app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text="SnapV1 user pref", source={"conversation": "cs", "entry": 1}))
        app.memory.save(MemoryEntry(scope="organization", owner="", kind="decision", text="SnapV1 org rule", source={"conversation": "cs", "entry": 2}))
        tx_depths: list[int] = []
        concurrent_write_blocked = False
        orig_card = app.memory.card
        orig_entries = app.memory._entries

        def spy_card(*args, **kwargs):
            nonlocal concurrent_write_blocked
            tx_depths.append(getattr(app.store, "_transaction_depth", 0))
            # Prove a second SQLite connection CANNOT interleave a write between card() and _entries()!
            conn2 = sqlite3.connect(data_dir / "research.sqlite", timeout=0.05)
            try:
                try:
                    conn2.execute("BEGIN IMMEDIATE")
                except sqlite3.OperationalError:
                    concurrent_write_blocked = True
                else:
                    conn2.rollback()
            finally:
                conn2.close()
            return orig_card(*args, **kwargs)

        def spy_entries(*args, **kwargs):
            tx_depths.append(getattr(app.store, "_transaction_depth", 0))
            return orig_entries(*args, **kwargs)

        app.memory.card = spy_card
        app.memory._entries = spy_entries
        try:
            snap = app.memory.authorized_snapshot(scopes)
        finally:
            app.memory.card = orig_card
            app.memory._entries = orig_entries
        assert tx_depths == [1, 1], f"Both card() and _entries() MUST execute inside the same transaction, got depths={tx_depths}"
        assert concurrent_write_blocked is True, "Second SQLite connection MUST NOT interleave a write mid-snapshot!"
        assert len(snap["card"]["lines"]) == 1 and len(snap["entries"]) == 1

        # --- E3 (B2): Episodes.sync monotonic revision prevents stale overwrite + min_revision fail-closed ---
        ep = Episodes(app.store)
        r2 = ep.sync(
            "conv-ep-e3",
            [
                {"id": "e1", "topic": "Part 1", "text": "Clean part 1", "complete": True, "wrong": False, "origin": "compaction"},
                {"id": "e2", "topic": "Part 2", "text": "Clean part 2", "complete": True, "wrong": False, "origin": "compaction"},
            ],
            revision=2,
        )
        assert r2["revision"] == 2 and r2["stale"] is False and r2["parts"] == 2

        # Late out-of-order rev=1 arrives AFTER rev=2 -> MUST be rejected without overwriting e1/e2!
        r1_late = ep.sync(
            "conv-ep-e3",
            [{"id": "e1", "topic": "Stale Part 1", "text": "WITHDRAWN_STALE_TEXT", "complete": True, "wrong": False, "origin": "compaction"}],
            revision=1,
        )
        assert r1_late["stale"] is True and r1_late["revision"] == 2 and r1_late["parts"] == 2
        read_e2 = ep.read("conv-ep-e3", "e2", min_revision=2)
        assert read_e2["text"] == "Clean part 2" and read_e2["revision"] == 2
        read_e1 = ep.read("conv-ep-e3", "e1", min_revision=2)
        assert read_e1["text"] == "Clean part 1" and "WITHDRAWN_STALE_TEXT" not in read_e1["text"]

        # min_revision=3 detects Engine lag on BOTH search and read!
        stale_search = ep.search(app.retrieval, "conv-ep-e3", "Clean part", min_revision=3)
        assert stale_search["stale"] is True and stale_search["parts"] == [] and stale_search["revision"] == 2
        with pytest.raises(Refusal) as exc_ep_stale:
            ep.read("conv-ep-e3", "e1", min_revision=3)
        assert exc_ep_stale.value.code == "episode_stale"

        # --- E4 (B3): Composite quote overlap must NOT false-block independent sub-clause candidate B ---
        f_q = app.memory.set_conversation_fence("cq", decisions="auto", control_seq=1)
        cand_a = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Always lead research reports with a concise summary table.",
                source={
                    "conversation": "cq",
                    "entry": 5,
                    "root": "cq/r5",
                    "source_key": "cq:5:cq/r5",
                    "quote": "使用总结表和 ISO 日期",
                    "origin": "memory_backfill",
                    "mode_revision": f_q["revision"],
                    "source_epoch": f_q["source_epoch"],
                },
            )
        )
        # Forget A -> rephrased replay of A MUST remain blocked, while independent B ("ISO dates") MUST succeed!
        app.memory.forget(cand_a["id"], scopes)
        replay_a = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Start every report with a summary table.",
                source={
                    "conversation": "cq",
                    "entry": 5,
                    "root": "cq/r5",
                    "source_key": "cq:5:cq/r5",
                    "quote": "使用总结表和 ISO 日期",
                    "origin": "memory_backfill",
                    "mode_revision": f_q["revision"],
                    "source_epoch": f_q["source_epoch"],
                },
            )
        )
        assert replay_a.get("skipped") == "source_withdrawn"

        cand_b = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text="Format all report dates in ISO 8601 format.",
                source={
                    "conversation": "cq",
                    "entry": 5,
                    "root": "cq/r5",
                    "source_key": "cq:5:cq/r5",
                    "quote": "使用 ISO 日期",
                    "origin": "memory_backfill",
                    "mode_revision": f_q["revision"],
                    "source_epoch": f_q["source_epoch"],
                },
            )
        )
        assert cand_b.get("skipped") is None and cand_b["id"].startswith("u-"), f"Independent sub-clause candidate B MUST NOT be blocked by composite-quote A, got {cand_b}"
    finally:
        app.close()


def test_round4_four_contract_engine_invariants(tmp_path):
    """Comprehensive Round-4 Engine verification covering all four architectural contracts:
    - Contract 1 (D1 + E3 + P2): Immutable fence `(seq, op_id, payload_digest)` rejecting same-seq conflicts + write
      fence refusing gapped transitions; `owner_uid`-bound Episode projections rejecting same-rev conflicts &
      revisionless overwrites + persistent `Store.instance_id`.
    - Contract 2 (D3 + D2/D3): Three-granularity tombstones blocking UserCard A->B forget->rollback(A) AND
      `retire_entry` 2%->3%->generic `App.rollback(2%)`; merge active-support separation unwinding 25bps+5bps
      when 25bps source is reverted (retiring 25bps, restoring lawful 5bps).
    - Contract 3 (E2 + E4): Transactional same-scope overlap & `bucket_version` CAS in `Memory.save()`; structured
      candidate ledger allowing independent '单独报告 ST 持仓' after forgetting '排除 ST 证券', blocking rephrase
      '剔除 ST 标的', and escalating ambiguous shared-keyword candidates to confirmation."""
    import pytest

    from raqs.assets import USERCARD
    from raqs.contracts import Refusal
    from raqs.episodes import Episodes

    data_dir = tmp_path / "r4-contracts-data"
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(data_dir, settings)
    try:
        proj = app.projects.create(ProjectSpec(name="AlphaR4"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # === Contract 1A (D1): Immutable fence transitions & gapped-transition write refusal ===
        f1 = app.memory.set_conversation_fence("c-d1", decisions="auto", control_seq=1, op_id="fop-1")
        assert f1["applied_seq"] == 1 and f1["engine_instance_id"] == app.store.instance_id

        # Same-batch conflicting seq=2 ([Plan, Auto]) MUST be rejected atomically without mutating state!
        with pytest.raises(Refusal) as exc_batch_conflict:
            app.memory.set_conversation_fence(
                "c-d1",
                transitions=[
                    {"seq": 2, "op_id": "fop-plan", "decisions": "plan"},
                    {"seq": 2, "op_id": "fop-auto", "decisions": "auto"},
                ],
            )
        assert exc_batch_conflict.value.code == "fence_seq_conflict"
        assert app.memory.get_conversation_fence("c-d1")["applied_seq"] == 1

        # Apply Plan at seq=2 cleanly, then attempt conflicting Auto at SAME seq=2 -> MUST fail!
        f2 = app.memory.set_conversation_fence("c-d1", transitions=[{"seq": 2, "op_id": "fop-plan", "decisions": "plan"}])
        assert f2["decisions"] == "plan" and f2["applied_seq"] == 2
        with pytest.raises(Refusal) as exc_persisted_conflict:
            app.memory.set_conversation_fence("c-d1", transitions=[{"seq": 2, "op_id": "fop-auto", "decisions": "auto"}])
        assert exc_persisted_conflict.value.code == "fence_seq_conflict"
        assert app.memory.get_conversation_fence("c-d1")["decisions"] == "plan"

        # Exact idempotent replay of (seq=2, op_id=fop-plan, decisions=plan) succeeds as no-op!
        f2_idem = app.memory.set_conversation_fence("c-d1", transitions=[{"seq": 2, "op_id": "fop-plan", "decisions": "plan"}])
        assert f2_idem["decisions"] == "plan" and f2_idem["applied_seq"] == 2

        # Write fence refuses backfill save/propose/adopt when a control transition gap exists (`applied_seq < control_seq`)!
        f_gap1 = app.memory.set_conversation_fence("c-gap", decisions="auto", control_seq=1, op_id="g-1")
        prop_gap = app.memory.propose_backfill(
            MemoryEntry(
                scope="organization",
                owner="",
                kind="decision",
                text="Org rule before gap.",
                source={
                    "conversation": "c-gap",
                    "entry": 5,
                    "root": "c-gap/r5",
                    "source_key": "c-gap:5:c-gap/r5",
                    "origin": "memory_backfill",
                    "mode_revision": f_gap1["revision"],
                    "source_epoch": f_gap1["source_epoch"],
                },
            ),
            "Org requires confirmation",
        )
        # seq=3 arrives while seq=2 is missing -> applied_seq=1 < control_seq=3!
        f_gap3 = app.memory.set_conversation_fence("c-gap", decisions="approve", control_seq=3, op_id="g-3")
        assert f_gap3["applied_seq"] == 1 and f_gap3["control_seq"] == 3
        with pytest.raises(Refusal) as exc_save_gap:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="decision",
                    text="Write during control gap.",
                    source={
                        "conversation": "c-gap",
                        "entry": 6,
                        "root": "c-gap/r6",
                        "source_key": "c-gap:6:c-gap/r6",
                        "origin": "memory_backfill",
                        "mode_revision": f_gap3["revision"],
                        "source_epoch": f_gap3["source_epoch"],
                    },
                )
            )
        assert exc_save_gap.value.code == "fence_pending_transitions"
        draft_gap = next(p for p in app.assets.proposals("draft") if p["id"] == prop_gap["proposal_id"])
        with pytest.raises(Refusal) as exc_adopt_gap:
            app.decide(
                prop_gap["proposal_id"],
                draft_gap["reviews"][-1]["artifact_id"],
                True,
                expected_source_epochs={"c-gap": f_gap3["source_epoch"]},
            )
        assert exc_adopt_gap.value.code == "stale_source"

        # === Contract 1B (E3 + P2-1): Episodes owner_uid isolation, same-rev conflict, revisionless rejection ===
        ep = Episodes(app.store)
        s_a = ep.sync(
            "2",
            [{"id": "e1", "topic": "Studio A secret", "text": "STUDIO_A_CONFIDENTIAL", "complete": True, "wrong": False, "origin": "compaction"}],
            revision=1,
            owner_uid="conv-studio-a",
        )
        assert s_a["stale"] is False and s_a["engine_instance_id"] == app.store.instance_id and s_a["content_digest"]

        # Studio B shares numeric conversation "2" under distinct owner_uid -> ZERO leakage!
        assert ep.state("2", owner_uid="conv-studio-b")["revision"] == 0
        with pytest.raises(Refusal) as exc_b_missing:
            ep.read("2", "e1", owner_uid="conv-studio-b")
        assert exc_b_missing.value.code == "episode"
        assert ep.search(app.retrieval, "2", "STUDIO_A_CONFIDENTIAL", owner_uid="conv-studio-b")["parts"] == []

        # Same revision=1 with IDENTICAL content -> idempotent no-op!
        s_a_idem = ep.sync(
            "2",
            [{"id": "e1", "topic": "Studio A secret", "text": "STUDIO_A_CONFIDENTIAL", "complete": True, "wrong": False, "origin": "compaction"}],
            revision=1,
            owner_uid="conv-studio-a",
        )
        assert s_a_idem["stale"] is False and s_a_idem["content_digest"] == s_a["content_digest"]

        # Same revision=1 with DIFFERENT content -> HARD REFUSAL (`episode_conflict`), original text preserved!
        with pytest.raises(Refusal) as exc_ep_conflict:
            ep.sync(
                "2",
                [{"id": "e1", "topic": "Studio A tampered", "text": "TAMPERED_SAME_REV", "complete": True, "wrong": False, "origin": "compaction"}],
                revision=1,
                owner_uid="conv-studio-a",
            )
        assert exc_ep_conflict.value.code == "episode_conflict"
        assert ep.read("2", "e1", min_revision=1, owner_uid="conv-studio-a")["text"] == "STUDIO_A_CONFIDENTIAL"

        # Revisionless write once versioned projection exists (`cur_rev > 0`) -> rejected without mutating!
        s_a_norev = ep.sync(
            "2",
            [{"id": "e1", "topic": "Unversioned overwrite", "text": "UNVERSIONED_OVERWRITE", "complete": True, "wrong": False, "origin": "compaction"}],
            revision=None,
            owner_uid="conv-studio-a",
        )
        assert s_a_norev["stale"] is True and s_a_norev["reason"] == "revision_required"
        assert ep.read("2", "e1", min_revision=1, owner_uid="conv-studio-a")["text"] == "STUDIO_A_CONFIDENTIAL"

        # Digest mismatch on read/search fails closed!
        with pytest.raises(Refusal) as exc_dig:
            ep.read("2", "e1", min_revision=1, owner_uid="conv-studio-a", expected_digest="deadbeef")
        assert exc_dig.value.code == "episode_stale"
        assert ep.search(app.retrieval, "2", "STUDIO_A", min_revision=1, owner_uid="conv-studio-a", expected_digest="deadbeef")["stale"] is True

        # === Contract 2A (D3): Three-granularity tombstones (UserCard A->B forget rollback A + retire_entry 2%->3% rollback 2%) ===
        uc_a = app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text="Pref version A concise tables.", source={"conversation": "c-uc", "entry": 1}))
        v_uc_a = app.memory.card()["version"]
        app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text="Pref version B detailed memos.", replaces=uc_a["id"], source={"conversation": "c-uc", "entry": 2}))
        v_uc_b = app.memory.card()["version"]
        app.memory.forget(uc_a["id"], scopes)
        assert not any(line["id"] == uc_a["id"] for line in app.memory.card()["lines"])
        with pytest.raises(Refusal) as exc_uc_b:
            app.rollback(USERCARD, v_uc_b, "Try resurrect B")
        assert exc_uc_b.value.code == "memory_withdrawn"
        with pytest.raises(Refusal) as exc_uc_a:
            app.rollback(USERCARD, v_uc_a, "Try resurrect historical A")
        assert exc_uc_a.value.code == "memory_withdrawn"
        assert not any(line["id"] == uc_a["id"] for line in app.memory.card()["lines"])
        # User can still explicitly re-authorize A anew as a fresh line ID!
        uc_reauth = app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text="Pref version A concise tables.", source={"conversation": "c-uc", "entry": 3}))
        assert uc_reauth["id"] != uc_a["id"]

        m_2 = app.memory.save(MemoryEntry(scope="project", owner=proj, kind="decision", text="Risk cap is 2% NAV.", source={"conversation": "c-ret", "entry": 1}))
        m_3 = app.memory.save(MemoryEntry(scope="project", owner=proj, kind="decision", text="Risk cap is 3% NAV.", replaces=m_2["id"], source={"conversation": "c-ret", "entry": 2}))
        ret_change = app.memory.retire_entry(m_2["id"], "Retired by governance", [m_2["id"]])
        with pytest.raises(Refusal) as exc_ret_v3:
            app.rollback(m_2["id"], m_3["version"], "Generic rollback to 3%")
        assert exc_ret_v3.value.code == "memory_withdrawn"
        with pytest.raises(Refusal) as exc_ret_v2:
            app.rollback(m_2["id"], m_2["version"], "Generic rollback to older 2%")
        assert exc_ret_v2.value.code == "memory_withdrawn"
        # Controlled take_back of THAT retirement change still succeeds when source is valid!
        app.memory.take_back(ret_change["change"], "Undo maintainer retirement")
        assert app.memory._entry(m_2["id"])["text"] == "Risk cap is 3% NAV."
        app.memory.forget(m_2["id"], scopes)

        # === Contract 2B (D2/D3): Merged 25bps + 5bps unwinds cleanly when 25bps source is reverted ===
        f_m = app.memory.set_conversation_fence("c-merge", decisions="auto", control_seq=1, op_id="m-1")
        m_25 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Backtest execution slippage is 25 bps.",
                source={
                    "conversation": "c-merge",
                    "entry": 10,
                    "root": "c-merge/r10",
                    "source_key": "c-merge:10:c-merge/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_m["revision"],
                    "source_epoch": f_m["source_epoch"],
                },
            )
        )
        m_5 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="Benchmark fee allowance is 5 bps.",
                source={"conversation": "c-explicit", "entry": 1},
            )
        )
        app.memory.merge(
            [m_25["id"], m_5["id"]],
            "project",
            proj,
            "Backtest execution slippage is 25 bps.",
            "Conflated merge keeping 25 bps wording",
            expected_versions={m_25["id"]: m_25["version"], m_5["id"]: m_5["version"]},
        )
        # Revert 25 bps's sole supporting turn -> 5 bps does NOT endorse 25 bps -> merge unwinds:
        # 25 bps is retired & absent from authorized_snapshot, while lawful 5 bps is restored active!
        inv_m = app.memory.set_conversation_fence(
            "c-merge",
            control_seq=2,
            op_id="m-2",
            invalidations=[{"entry_id": 10, "root": "c-merge/r10", "reason": "taken_back"}],
        )
        assert m_25["id"] in inv_m["retracted"]
        snap_after = app.memory.authorized_snapshot(scopes)
        snap_ids = {e["id"] for e in snap_after["entries"]}
        assert m_25["id"] not in snap_ids, "Invalidated 25 bps MUST NOT be kept alive by 5 bps constituent!"
        assert m_5["id"] in snap_ids, "Lawful 5 bps constituent MUST restore active when merge unwinds!"
        assert next(e for e in snap_after["entries"] if e["id"] == m_5["id"])["text"] == "Benchmark fee allowance is 5 bps."

        # === Contract 3A (E2): Engine transactional same-scope overlap & bucket_version CAS ===
        proj_e2 = app.projects.create(ProjectSpec(name="AlphaE2"))["id"]
        scopes_e2 = [("user", ""), ("project", proj_e2), ("agent", "research-assistant")]
        f_e2 = app.memory.set_conversation_fence("c-e2", decisions="auto", control_seq=1, op_id="e2-1")
        snap_t0 = app.memory.authorized_snapshot(scopes_e2)
        bv_t0 = snap_t0["bucket_versions"][f"project:{proj_e2}"]
        # Concurrent write lands AFTER snapshot T0:
        app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_e2,
                kind="decision",
                text="Default transaction slippage in AlphaE2 is 12 bps.",
                source={"conversation": "c-ext", "entry": 1},
            )
        )
        # 40 bps candidate arrives -> Engine live transactional check catches overlap even WITHOUT bucket_version!
        with pytest.raises(Refusal) as exc_e2_overlap:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_e2,
                    kind="decision",
                    text="Use 40 bps transaction slippage in AlphaE2.",
                    source={
                        "conversation": "c-e2",
                        "entry": 3,
                        "root": "c-e2/r3",
                        "source_key": "c-e2:3:c-e2/r3",
                        "origin": "memory_backfill",
                        "mode_revision": f_e2["revision"],
                        "source_epoch": f_e2["source_epoch"],
                    },
                )
            )
        assert exc_e2_overlap.value.code == "memory_confirmation_required"
        # Differently worded concurrent rule with stale bucket_version=bv_t0 -> Engine rejects with memory_snapshot_stale!
        with pytest.raises(Refusal) as exc_e2_stale:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_e2,
                    kind="decision",
                    text="Maintain quarterly rebalance calendar.",
                    source={
                        "conversation": "c-e2",
                        "entry": 4,
                        "root": "c-e2/r4",
                        "source_key": "c-e2:4:c-e2/r4",
                        "origin": "memory_backfill",
                        "mode_revision": f_e2["revision"],
                        "source_epoch": f_e2["source_epoch"],
                        "bucket_version": bv_t0,
                    },
                )
            )
        assert exc_e2_stale.value.code == "memory_snapshot_stale"

        # === Contract 3B (E4): Structured candidate ledger (ST exclude vs ST report vs ambiguous escalation) ===
        proj_e4 = app.projects.create(ProjectSpec(name="AlphaE4"))["id"]
        scopes_e4 = [("user", ""), ("project", proj_e4), ("agent", "research-assistant")]
        f_e4 = app.memory.set_conversation_fence("c-e4", decisions="auto", control_seq=1, op_id="e4-1")
        st_excl = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_e4,
                kind="decision",
                text="本项目排除 ST 证券。",
                source={
                    "conversation": "c-e4",
                    "entry": 8,
                    "root": "c-e4/r8",
                    "source_key": "c-e4:8:c-e4/r8",
                    "quote": "排除 ST 证券",
                    "quote_span": {"start": 4, "end": 11},
                    "origin": "memory_backfill",
                    "mode_revision": f_e4["revision"],
                    "source_epoch": f_e4["source_epoch"],
                },
            )
        )
        app.memory.forget(st_excl["id"], scopes_e4)

        # Rephrased ST exclusion MUST still be blocked (`source_withdrawn`)!
        st_rephrase = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_e4,
                kind="decision",
                text="本项目剔除 ST 标的。",
                source={
                    "conversation": "c-e4",
                    "entry": 8,
                    "root": "c-e4/r8",
                    "source_key": "c-e4:8:c-e4/r8",
                    "quote": "排除 ST 证券",
                    "quote_span": {"start": 4, "end": 11},
                    "origin": "memory_backfill",
                    "mode_revision": f_e4["revision"],
                    "source_epoch": f_e4["source_epoch"],
                },
            )
        )
        assert st_rephrase.get("skipped") == "source_withdrawn"

        # Independent ST reporting requirement from the SAME turn MUST NOT be falsely killed as `source_withdrawn`!
        st_report = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj_e4,
                kind="decision",
                text="单独报告 ST 持仓情况。",
                source={
                    "conversation": "c-e4",
                    "entry": 8,
                    "root": "c-e4/r8",
                    "source_key": "c-e4:8:c-e4/r8",
                    "quote": "单独报告 ST 持仓",
                    "quote_span": {"start": 13, "end": 22},
                    "origin": "memory_backfill",
                    "mode_revision": f_e4["revision"],
                    "source_epoch": f_e4["source_epoch"],
                },
            )
        )
        assert st_report.get("skipped") is None and st_report["id"].startswith("memory-")

        # Ambiguous shared-ST candidate with no quote & no clear opposing action escalates to confirmation (NOT silently dropped)!
        with pytest.raises(Refusal) as exc_st_ambig:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj_e4,
                    kind="decision",
                    text="关注 ST 特别处理状态变化。",
                    source={
                        "conversation": "c-e4",
                        "entry": 8,
                        "root": "c-e4/r8",
                        "source_key": "c-e4:8:c-e4/r8",
                        "origin": "memory_backfill",
                        "mode_revision": f_e4["revision"],
                        "source_epoch": f_e4["source_epoch"],
                    },
                )
            )
        assert exc_st_ambig.value.code == "memory_confirmation_required"
        prop_st_ambig = app.memory.propose_backfill(
            MemoryEntry(
                scope="project",
                owner=proj_e4,
                kind="decision",
                text="关注 ST 特别处理状态变化。",
                source={
                    "conversation": "c-e4",
                    "entry": 8,
                    "root": "c-e4/r8",
                    "source_key": "c-e4:8:c-e4/r8",
                    "origin": "memory_backfill",
                    "mode_revision": f_e4["revision"],
                    "source_epoch": f_e4["source_epoch"],
                },
            ),
            "Ambiguous ST candidate awaits user confirmation",
        )
        assert prop_st_ambig.get("pending_confirmation") is True
    finally:
        app.close()


def test_round5_audit_p0_p1_invariants(tmp_path):
    """Round 5 adversarial probes for Codex Round-4 findings:
    - P0-2: Pre-granularity legacy `f4a0c67`-shape DB upgrade lifts `user_forget` (UserCard A->B->forget) to entity-wide
      and `maintainer_retire` (2%->3%->retire) to retire-wide, blocking `App.rollback` on historical versions.
    - P0-3: Same-number opposite-polarity merge ("使用固定 25 bps 滑点" + "不要使用固定 25 bps 滑点") separates historical
      lineage (`sources`) from provable endorsement (`support`), retiring positive 25 bps and restoring negative 25 bps
      when positive's source is invalidated, while verbatim-equivalent duplicates still survive minimal retraction.
    - P1: Engine fence & exposure receipt ack atomically enforce `engine_instance_mismatch` across Engine generations."""
    import pytest

    from raqs.assets import USERCARD
    from raqs.contracts import Refusal
    from raqs.memory import card_line_content_digest, ensure_tables, memory_content_digest

    app = App(tmp_path / "r5-audit-data", Settings(embedding_model=None, rerank_model=None))
    try:
        proj = app.projects.create(ProjectSpec(name="Round5Proj"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # === P0-2: Simulate upgrading a pre-granularity `f4a0c67` DB with UserCard A->B->forget & 2%->3%->retire ===
        uc_a = app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Legacy pref A concise.", source={"conversation": "conv-legacy", "entry": 1})
        )
        v_uc_a = app.memory.card()["version"]
        app.memory.save(
            MemoryEntry(scope="user", owner="", kind="preference", text="Legacy pref B verbose.", replaces=uc_a["id"], source={"conversation": "conv-legacy", "entry": 2})
        )
        v_uc_b = app.memory.card()["version"]
        app.memory.forget(uc_a["id"], scopes)

        m_2 = app.memory.save(
            MemoryEntry(scope="project", owner=proj, kind="decision", text="Legacy cap 2% NAV.", source={"conversation": "conv-legacy", "entry": 3})
        )
        m_3 = app.memory.save(
            MemoryEntry(scope="project", owner=proj, kind="decision", text="Legacy cap 3% NAV.", replaces=m_2["id"], source={"conversation": "conv-legacy", "entry": 4})
        )
        ret_ch = app.memory.retire_entry(m_2["id"], "Legacy governance retire", [m_2["id"]])

        # Rewrite `memory_withdrawals` to exact pre-granularity `f4a0c67` schema + single-digest rows!
        cd_uc_b = card_line_content_digest("preference", "Legacy pref B verbose.")
        cd_m_3 = memory_content_digest("decision", "Legacy cap 3% NAV.", app.assets.history(m_2["id"])["versions"][0]["asset"]["scope"] if False else "Project " + proj)
        with app.store.transaction():
            app.store.db.execute("DROP TABLE memory_withdrawals")
            app.store.db.execute(
                """
                CREATE TABLE memory_withdrawals(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    target_id TEXT NOT NULL,
                    content_digest TEXT NOT NULL,
                    version TEXT NOT NULL DEFAULT '',
                    reason TEXT NOT NULL,
                    withdrawn_change_id INTEGER,
                    withdrawn_at REAL NOT NULL
                )
                """
            )
            app.store.db.execute(
                "INSERT INTO memory_withdrawals(target_id, content_digest, version, reason, withdrawn_change_id, withdrawn_at) VALUES(?,?,?,?,?,?)",
                (uc_a["id"], cd_uc_b, "", "user_forget", None, 1.0),
            )
            app.store.db.execute(
                "INSERT INTO memory_withdrawals(target_id, content_digest, version, reason, withdrawn_change_id, withdrawn_at) VALUES(?,?,?,?,?,?)",
                (m_2["id"], cd_m_3, m_3["version"], "maintainer_retire", ret_ch["change"], 1.0),
            )
        app.store._memory_tables_ready = False
        ensure_tables(app.store)

        # Upgraded `user_forget` MUST block rollback to BOTH v_uc_b AND historical v_uc_a!
        with pytest.raises(Refusal) as exc_old_uc_b:
            app.rollback(USERCARD, v_uc_b, "Try resurrect legacy B")
        assert exc_old_uc_b.value.code == "memory_withdrawn"
        with pytest.raises(Refusal) as exc_old_uc_a:
            app.rollback(USERCARD, v_uc_a, "Try resurrect legacy A")
        assert exc_old_uc_a.value.code == "memory_withdrawn"
        assert not any(line["id"] == uc_a["id"] for line in app.memory.card()["lines"])

        # Upgraded `maintainer_retire` MUST block generic rollback to historical v2%, while controlled take_back still works!
        with pytest.raises(Refusal) as exc_old_m2:
            app.rollback(m_2["id"], m_2["version"], "Try generic rollback to legacy 2%")
        assert exc_old_m2.value.code == "memory_withdrawn"
        app.memory.take_back(ret_ch["change"], "Controlled undo of upgraded retirement")
        assert app.memory._entry(m_2["id"])["text"] == "Legacy cap 3% NAV."
        app.memory.forget(m_2["id"], scopes)

        # === P0-3: Same-number opposite-polarity merge ("使用固定 25 bps 滑点" vs "不要使用固定 25 bps 滑点") ===
        f_pos = app.memory.set_conversation_fence("conv-pos-25", decisions="auto", control_seq=1, op_id="pos-1")
        m_pos = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="使用固定 25 bps 滑点",
                source={
                    "conversation": "conv-pos-25",
                    "entry": 10,
                    "root": "conv-pos-25/r10",
                    "source_key": "conv-pos-25:10:conv-pos-25/r10",
                    "origin": "memory_backfill",
                    "mode_revision": f_pos["revision"],
                    "source_epoch": f_pos["source_epoch"],
                },
            )
        )
        m_neg = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="不要使用固定 25 bps 滑点",
                source={"conversation": "conv-neg-25", "entry": 1},
            )
        )
        app.memory.merge(
            [m_pos["id"], m_neg["id"]],
            "project",
            proj,
            "使用固定 25 bps 滑点",
            "Adversarial opposite-polarity merge keeping positive wording",
            expected_versions={m_pos["id"]: m_pos["version"], m_neg["id"]: m_neg["version"]},
        )
        merged_content = app.assets.active(m_pos["id"])["asset"]["content"]
        assert len(merged_content["sources"]) == 2, "Historical lineage must retain both constituents"
        assert len(merged_content["support"]) == 1 and merged_content["support"][0]["entry"] == m_pos["id"], (
            "Authoritative support must include ONLY provably equivalent endorsement, NEVER opposite-polarity text"
        )
        # Withdraw positive 25 bps source -> negative 25 bps MUST NOT endorse positive 25 bps!
        inv_pos = app.memory.set_conversation_fence(
            "conv-pos-25",
            control_seq=2,
            op_id="pos-2",
            invalidations=[{"entry_id": 10, "root": "conv-pos-25/r10", "reason": "taken_back"}],
        )
        assert m_pos["id"] in inv_pos["retracted"]
        snap_pol = app.memory.authorized_snapshot(scopes)
        pol_by_id = {e["id"]: e for e in snap_pol["entries"]}
        assert m_pos["id"] not in pol_by_id, "Withdrawn positive 25 bps MUST NOT survive on negative source!"
        assert m_neg["id"] in pol_by_id and pol_by_id[m_neg["id"]]["text"] == "不要使用固定 25 bps 滑点", (
            "Lawful negative 25 bps constituent MUST restore cleanly with its own wording"
        )

        # Positive control: verbatim-equivalent duplicates ("使用固定 25 bps 滑点。" + "使用固定 25 bps 滑点") retain support!
        f_eq1 = app.memory.set_conversation_fence("conv-eq-1", decisions="auto", control_seq=1, op_id="eq1-1")
        m_eq1 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="统一按 18 bps 双边成本核算。",
                source={
                    "conversation": "conv-eq-1",
                    "entry": 5,
                    "root": "conv-eq-1/r5",
                    "source_key": "conv-eq-1:5:conv-eq-1/r5",
                    "origin": "memory_backfill",
                    "mode_revision": f_eq1["revision"],
                    "source_epoch": f_eq1["source_epoch"],
                },
            )
        )
        m_eq2 = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="decision",
                text="统一按 18 bps 双边成本核算",
                source={"conversation": "conv-eq-2", "entry": 2},
            )
        )
        app.memory.merge(
            [m_eq1["id"], m_eq2["id"]],
            "project",
            proj,
            "统一按 18 bps 双边成本核算。",
            "Exact verbatim duplicate merge",
            expected_versions={m_eq1["id"]: m_eq1["version"], m_eq2["id"]: m_eq2["version"]},
        )
        inv_eq = app.memory.set_conversation_fence(
            "conv-eq-1",
            control_seq=2,
            op_id="eq1-2",
            invalidations=[{"entry_id": 5, "root": "conv-eq-1/r5", "reason": "taken_back"}],
        )
        assert m_eq1["id"] not in inv_eq["retracted"], "Verbatim-equivalent valid source MUST sustain minimal retraction"
        assert app.memory._entry(m_eq1["id"])["text"] == "统一按 18 bps 双边成本核算。"

        # === P1: Engine generation guard on fence write and exposure receipt ack ===
        with pytest.raises(Refusal) as exc_gen_fence:
            app.memory.set_conversation_fence(
                "conv-gen-check",
                transitions=[{"seq": 3, "op_id": "op-stale-3", "decisions": "plan"}],
                expected_engine_instance_id="eng-stale-generation",
            )
        assert exc_gen_fence.value.code == "engine_instance_mismatch"
        assert app.memory.get_conversation_fence("conv-gen-check")["control_seq"] == 0

        pending = app.memory.pending_exposure_receipts("conv-eq-1")
        assert len(pending) >= 1
        with pytest.raises(Refusal) as exc_gen_ack:
            app.memory.ack_exposure_receipts([pending[0]["id"]], engine_instance_id="eng-stale-generation")
        assert exc_gen_ack.value.code == "engine_instance_mismatch"
        assert len(app.memory.pending_exposure_receipts("conv-eq-1")) == len(pending)
        ack_ok = app.memory.ack_exposure_receipts([pending[0]["id"]], engine_instance_id=app.store.instance_id)
        assert ack_ok["acknowledged"] == 1
    finally:
        app.close()


def test_merge_support_keeps_the_applicability_of_the_original_rule(app):
    project = app.projects.create(ProjectSpec(name="Multiple strategies"))["id"]
    fence = app.memory.set_conversation_fence("conv-equity", decisions="auto", control_seq=1)
    equity = app.memory.save(MemoryEntry(
        scope="project", owner=project, kind="decision", text="Set the turnover cap at 25%.", applies="Equity strategies only",
        source={"conversation": "conv-equity", "entry": 10, "root": "conv-equity/r1", "origin": "memory_backfill",
                "source_key": "conv-equity:10:conv-equity/r1", "mode_revision": fence["revision"], "source_epoch": fence["source_epoch"]},
    ))
    bonds = app.memory.save(MemoryEntry(
        scope="project", owner=project, kind="decision", text="Set the turnover cap at 25%!", applies="Bond strategies only",
        source={"conversation": "conv-bond", "entry": 20},
    ))
    app.memory.merge(
        [equity["id"], bonds["id"]], "project", project, "Set the turnover cap at 25%.", "Compare the two conditions",
        expected_versions={item["id"]: item["version"] for item in (equity, bonds)},
    )
    merge = app.assets.active(equity["id"])["asset"]["content"]
    assert [source["applies"] for source in merge["support"]] == ["Equity strategies only"]
    result = app.memory.set_conversation_fence(
        "conv-equity", control_seq=2, invalidations=[{"entry_id": 10, "root": "conv-equity/r1", "reason": "taken_back"}],
    )
    assert equity["id"] in result["retracted"]
    current = {item["id"]: item for item in app.memory.authorized_snapshot([("project", project)])["entries"]}
    assert equity["id"] not in current
    assert current[bonds["id"]]["applies"] == "Bond strategies only"
    assert current[bonds["id"]]["text"] == "Set the turnover cap at 25%!"


def test_legacy_merge_digest_proves_the_sources_time_bound(app):
    import pytest

    from raqs.contracts import AssetContent, Refusal

    project = app.projects.create(ProjectSpec(name="Qualified source history"))["id"]
    key, root = "conv-limited", "conv-limited/r1"
    fence = app.memory.set_conversation_fence(key, decisions="auto", control_seq=1)
    expiry = "2090-01-01T00:00:00Z"
    first = app.memory.save(MemoryEntry(
        scope="project", owner=project, kind="decision", text="Use 25% turnover cap.", valid_until=expiry,
        source={"conversation": key, "entry": 10, "root": root, "origin": "memory_backfill",
                "source_key": f"{key}:10:{root}", "mode_revision": fence["revision"], "source_epoch": fence["source_epoch"]},
    ))
    second = app.memory.save(MemoryEntry(
        scope="project", owner=project, kind="decision", text="Use 25% turnover cap!", valid_until=expiry,
        source={"conversation": "conv-independent", "entry": 20},
    ))
    memory_id = first["id"]
    app.memory.merge(
        [memory_id, second["id"]], "project", project, "Use 25% turnover cap.", "Equal evidence and time bounds",
        expected_versions={item["id"]: item["version"] for item in (first, second)},
    )
    merged = app.assets.active(memory_id)
    assert all(src["qualifications"] == {"valid_until": expiry} for src in merged["asset"]["content"]["support"])
    legacy = merged["asset"]
    for field in ("sources", "support"):
        for src in legacy["content"][field]:
            src.pop("qualifications")
    legacy_version = app.assets.edit_by_user(
        memory_id, AssetContent.model_validate(legacy), merged["version"], "Restore the old lineage shape",
    )["version"]
    legacy["content"]["valid_until"] = "2091-01-01T00:00:00Z"
    extended = app.assets.edit_by_user(
        memory_id, AssetContent.model_validate(legacy), legacy_version, "Fixture with a changed validity and original lineage",
    )["version"]
    app.rollback(memory_id, legacy_version, "Return to the source's stated validity")
    app.memory.set_conversation_fence(key, control_seq=2,
        invalidations=[{"entry_id": 10, "root": root, "reason": "taken_back"}],
    )
    assert app.memory.read(memory_id, [("project", project)])["valid_until"] == expiry
    with pytest.raises(Refusal, match="originating source was invalidated"):
        app.rollback(memory_id, extended, "Try to reactivate the unsupported validity")
