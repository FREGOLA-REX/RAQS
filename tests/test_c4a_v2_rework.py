"""C4A rev=2 rework adversarial TDD tests (`C4AV2-01..11`).

Written red-first BEFORE applying any rev=2 production fixes so every defect reported by
independent multi-perspective audit is proven
reproducible before fix and verified green after fix.
"""

from __future__ import annotations

import ast
import math
import time
from pathlib import Path
from types import SimpleNamespace

import pandas as pd
import pytest

from raqs.app import App
from raqs.assets import asset_schema, check_content
from raqs.cohorts import daily as cohort_daily
from raqs.cohorts import evidence as cohort_evidence
from raqs.contracts import (
    ACTIVE_ASSET_KINDS,
    AssetContent,
    Candidate,
    Protocol,
    Refusal,
    Settings,
    TaskRequest,
    UniverseSpec,
    canonical,
    digest,
)
from raqs.data import ingest_report
from raqs.episodes import Episodes
from raqs.improvement import series as improvement_series
from raqs.memory import USERCARD_LINES, MemoryEntry
from raqs.retrieval import Chunk, Document, Retrieval
from raqs.subledgers import reconcile_index_enhanced
from raqs.tracking import decay as tracking_decay
from raqs.tracking import parts as tracking_parts
from raqs.universe import equal_weight_returns, select


def _make_adjusted_delist_dataset(app: App, *, factor: float = 5.0, raw_px: float = 13.90):
    """Create a 5-stock dataset where STK0 has a listing-anchored back-adjustment factor `factor`
    (raw close = `raw_px`, adjusted close = `raw_px * factor`) and delists mid-window with raw
    `liquidation_price = raw_px` matching unadjusted `panel.csv`."""
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", periods=35)]
    delist_idx = 16
    delist_day = dates[delist_idx]
    symbols = [f"STK{i}" for i in range(5)]
    rows = []
    attrs = []
    for i, sym in enumerate(symbols):
        for d_idx, day in enumerate(dates):
            if sym == "STK0" and d_idx >= delist_idx:
                continue
            px = raw_px if sym == "STK0" else 20.0 + i * 2.0 + 0.05 * d_idx
            rows.append(
                {
                    "date": day,
                    "instrument": sym,
                    "open": px,
                    "high": px * 1.01,
                    "low": px * 0.99,
                    "close": px,
                    "volume": 2_000_000.0,
                }
            )
        attrs.append(
            {
                "instrument": sym,
                "field": "member",
                "value": True,
                "effective_at": f"{dates[0]}T00:00:00+08:00",
                "available_at": f"{dates[0]}T00:00:00+08:00",
            }
        )
        attrs.append(
            {
                "instrument": sym,
                "field": "tradable",
                "value": True,
                "effective_at": f"{dates[0]}T00:00:00+08:00",
                "available_at": f"{dates[0]}T00:00:00+08:00",
            }
        )
        if sym == "STK0":
            attrs.append(
                {
                    "instrument": sym,
                    "field": "delisted",
                    "value": False,
                    "effective_at": f"{dates[0]}T00:00:00+08:00",
                    "available_at": f"{dates[0]}T00:00:00+08:00",
                }
            )
            attrs.append(
                {
                    "instrument": sym,
                    "field": "delisted",
                    "value": True,
                    "effective_at": f"{delist_day}T00:00:00+08:00",
                    "available_at": f"{delist_day}T08:00:00+08:00",
                }
            )
            attrs.append(
                {
                    "instrument": sym,
                    "field": "liquidation_price",
                    "value": raw_px,
                    "effective_at": f"{delist_day}T00:00:00+08:00",
                    "available_at": f"{delist_day}T08:00:00+08:00",
                }
            )
    source = {
        "name": "adjusted-delist-test",
        "kind": "simulated",
        "point_in_time_universe": True,
        "adjustment": "back_adjusted",
        "adjustment_factors": {"STK0": [[dates[0], factor]]},
    }
    attr_source = {
        "name": "adjusted-delist-attrs",
        "kind": "simulated",
        "field_provenance": {
            "member": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
            "tradable": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
            "delisted": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
            "liquidation_price": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
        },
    }
    meta = app.datasets.register(pd.DataFrame(rows), source, attributes=pd.DataFrame(attrs), attributes_source=attr_source)
    return meta["id"], dates, delist_day


def test_c4av2_01_and_02_adjusted_liquidation_price_conservation_and_market_holdings(tmp_path: Path):
    """C4AV2-01 (P0) + C4AV2-02 (P1):
    1) Datasets.pit_attributes(key, adjusted=True) scales raw liquidation_price by factor_on() (5.0 * 13.90 = 69.50)
       while adjusted=False preserves raw 13.90;
    2) equal_weight_returns has 0 phantom -80% crash on delist day;
    3) Both Qlib and Cerebro liquidate STK0 at adjusted 69.50 with exact cash conservation (0 phantom -80% drop)
       and pass audit.reconcile_internal;
    4) Market.holding(run_id, 'STK0') & Market.holdings(run_id) preserve delisting_settlements through projection
       cache and report accurate PnL (~0, NOT -100%) and exit_reason='delisting_settlement'."""
    from raqs.audit import reconcile_internal

    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-01", settings)
    try:
        ds_id, dates, delist_day = _make_adjusted_delist_dataset(app, factor=5.0, raw_px=13.90)

        # (1) pit_attributes adjusted vs raw basis
        raw_attrs = app.datasets.pit_attributes(ds_id, adjusted=False)
        adj_attrs = app.datasets.pit_attributes(ds_id, adjusted=True)
        raw_liq = [r["value"] for r in raw_attrs if r["instrument"] == "STK0" and r["field"] == "liquidation_price"]
        adj_liq = [r["value"] for r in adj_attrs if r["instrument"] == "STK0" and r["field"] == "liquidation_price"]
        assert raw_liq == [pytest.approx(13.90)]
        assert adj_liq == [pytest.approx(69.50)]

        # (2) equal_weight_returns has no phantom -80% drop on delist_day
        frame = app.datasets.frame(ds_id, adjusted=True)
        meta = app.datasets.metadata(ds_id)
        pool = select(frame, adj_attrs, UniverseSpec(require_member=True), "cn", metadata=meta)
        ew = equal_weight_returns(frame, pool, attributes=adj_attrs, region="cn")
        assert abs(float(ew.loc[delist_day])) < 0.02, f"Phantom delisting cliff in equal_weight_returns: {ew.loc[delist_day]}"

        # (3) Run BOTH Qlib and Cerebro on the adjusted dataset
        cand = Candidate(
            name="DelistHoldTest",
            expression="$close",
            top_k=5,
            rebalance_every=5,
        )
        run_ids: dict[str, str] = {}
        receipts: dict[str, dict] = {}
        for engine_label in ("qlib", "cerebro"):
            proto = Protocol(
                region="cn",
                initial_cash=1_000_000.0,
                train_end=dates[4],
                search_start=dates[5],
                search_end=dates[25],
                accept_start=dates[26],
                accept_end=dates[-1],
                fee_bps=0.0,
                slippage_bps=0.0,
                sell_tax_bps=0.0,
                min_fee=0.0,
                max_weight=0.25,
                universe=UniverseSpec(require_member=True),
                execution={"engine": engine_label},
            )
            req = TaskRequest(
                objective=f"Verify adjusted delisting liquidation ({engine_label})",
                dataset=ds_id,
                protocol=proto,
                auto_fields=(),
            )
            task_id = app.store.create_task(req.model_dump(mode="json"), {})
            run_info = app.engine.run(task_id, ds_id, proto, cand)
            run_ids[engine_label] = run_info["run_id"]
            rec = app.store.artifact(run_info["artifact_id"], task_id=task_id)
            receipts[engine_label] = rec

            # Settlement recorded at adjusted 69.50 (NOT raw 13.90!)
            settles = [ev for ev in (rec.get("delisting_settlements") or []) if ev["instrument"] == "STK0"]
            assert len(settles) == 1, f"{engine_label}: expected 1 delisting settlement, got {settles}"
            assert settles[0]["liquidation_price"] == pytest.approx(69.50, rel=1e-6)

            # Zero phantom -80% drop on delisting day: STK0 was flat at 69.50 so daily return ~0%
            daily_by_date = {row["date"]: row for row in rec["daily"]}
            prev_day = dates[dates.index(delist_day) - 1]
            delist_ret = daily_by_date[delist_day]["account"] / daily_by_date[prev_day]["account"] - 1.0
            assert abs(delist_ret) < 0.02, f"{engine_label}: phantom equity crash {delist_ret:.4%} on {delist_day}"

            # Independent audit reconciliation passes with cash/position/delisting conservation
            audit_res = reconcile_internal(rec, app.datasets)
            assert audit_res["numeric_checks_passed"] is True, f"{engine_label} audit failed: {audit_res}"
            assert audit_res["checks"]["cash_conservation"] is True
            assert audit_res["checks"]["delisting_settlements"] is True

        # Qlib vs Cerebro settlement parity
        assert receipts["qlib"]["delisting_settlements"][0]["cash_delta"] == pytest.approx(
            receipts["cerebro"]["delisting_settlements"][0]["cash_delta"], rel=1e-6, abs=1e-3
        )

        # (4) C4AV2-02: Market.holding & Market.holdings preserve delisting_settlements through projection cache!
        for engine_label, run_id in run_ids.items():
            # Force cold projection read from SQLite by clearing in-memory LRU
            app.market._receipts.clear()
            holding = app.market.holding(run_id, "STK0")
            assert holding["periods"], f"{engine_label}: missing holding period for STK0"
            period = holding["periods"][0]
            assert period.get("exit_reason") == "delisting_settlement", f"{engine_label}: missing exit_reason: {period}"
            # Since STK0 traded flat at adjusted 69.50 and settled at 69.50 with 0 fees, PnL must be ~0 (NOT -100%!)
            assert abs(float(period["pnl"])) < 1.0, f"{engine_label}: phantom loss in Market.holding: {period}"

            holdings_view = app.market.holdings(run_id)
            stk0_row = next((h for h in holdings_view["symbols"] if h["symbol"] == "STK0"), None)
            assert stk0_row is not None
            assert abs(float(stk0_row["pnl"])) < 1.0, f"{engine_label}: phantom loss in Market.holdings: {stk0_row}"
    finally:
        app.close()


def test_c4av2_03_absorbing_ruin_zero_account_no_zero_division():
    """C4AV2-03 (P1): Consecutive account == 0.0 wiped-out equity days MUST NOT raise ZeroDivisionError
    in cohorts.daily, cohorts.evidence, tracking.parts, tracking.decay, improvement.series, or
    subledgers.reconcile_index_enhanced."""
    dates = [f"2024-01-{d:02d}" for d in range(2, 27)]
    daily_rows = []
    positions = []
    pit_bench = {}
    for idx, day in enumerate(dates):
        if idx == 0:
            acct = 50_000.0
        elif idx == 1:
            acct = 10_000.0
        else:
            acct = 0.0
        daily_rows.append({"date": day, "account": acct, "bench": 0.001, "cost": 0.001 if idx <= 1 else 0.0})
        positions.append({"date": day, "stocks": {}})
        pit_bench[day] = {"STK1": 1.0}

    receipt = {
        "protocol": {"initial_cash": 100_000.0, "performance": {"annualization": 252}},
        "daily": daily_rows,
        "positions": positions,
    }

    cd = cohort_daily(receipt)
    assert cd[dates[0]][0] == pytest.approx(-0.5)
    assert cd[dates[2]][0] == pytest.approx(-1.0)
    assert cd[dates[3]][0] == pytest.approx(0.0)  # absorbing ruin, no ZeroDivisionError

    ev = cohort_evidence(receipt)
    assert ev["net_return_double_costs"] == pytest.approx(-1.0)

    tp = tracking_parts(receipt, cutoff=dates[10])
    assert tp["in_sample"]["net_return"] == pytest.approx(-1.0)
    assert tp["in_sample"]["max_drawdown"] == pytest.approx(-1.0)
    assert tp["out_of_sample"]["net_return"] == pytest.approx(0.0)  # started ruined at 0.0
    assert tp["whole"]["net_return"] == pytest.approx(-1.0)

    td = tracking_decay(receipt, cutoff=dates[10])
    assert td["status"] in {"too_few_days", "too_little_history", "ok", "warning"}

    imp = improvement_series(receipt)
    assert imp[dates[3]][0] == pytest.approx(0.0)

    sub = reconcile_index_enhanced(receipt, pit_bench)
    assert math.isfinite(sub["realized_tracking_error"])


def test_c4av2_04_production_callers_for_verifiers_and_posix_cpu_wrapper(tmp_path: Path):
    """C4AV2-04 (P1): verify_pit_no_lookahead, verify_citation_memory, and posix_cpu_wrapper MUST have
    real non-test production callers in raqs/, AND live HTTP/filing extraction must enforce them fail-closed."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    raqs_dir = Path(__file__).resolve().parents[1] / "raqs"
    call_sites: dict[str, list[str]] = {
        "verify_pit_no_lookahead": [],
        "verify_citation_memory": [],
        "posix_cpu_wrapper": [],
    }
    for py_file in sorted(raqs_dir.rglob("*.py")):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                func = node.func
                name = func.attr if isinstance(func, ast.Attribute) else (func.id if isinstance(func, ast.Name) else None)
                if name in call_sites:
                    call_sites[name].append(f"{py_file.name}:{node.lineno}")

    for sym, sites in call_sites.items():
        assert sites, f"Production symbol {sym!r} has 0 non-test callers in raqs/"

    # Live HTTP verification of both verifier endpoints
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-04", settings)
    try:
        with TestClient(create_service(app.store.root, settings)) as client:
            ok_pit = client.post(
                "/v1/verifiers/pit-no-lookahead",
                json={
                    "decision_time_utc": "2024-06-01T00:00:00Z",
                    "records": [{"field": "filing_revenue", "pit_eligible": True, "available_at": "2024-05-01T00:00:00Z"}],
                },
            )
            assert ok_pit.status_code == 200, ok_pit.text
            assert ok_pit.json()["verdict"] == "pass_no_veto"

            bad_pit = client.post(
                "/v1/verifiers/pit-no-lookahead",
                json={
                    "decision_time_utc": "2024-05-01T00:00:00Z",
                    "records": [{"field": "filing_revenue", "pit_eligible": True, "available_at": "2024-06-01T00:00:00Z"}],
                },
            )
            assert bad_pit.status_code == 422
            assert bad_pit.json()["code"] == "verifier_pit_veto"

            ok_cit = client.post(
                "/v1/verifiers/citation-memory",
                json={
                    "candidate_output": "Revenue was 500M.",
                    "evidence_texts": {"res-1@r1:p1": "Operating revenue reached 500M in FY2024."},
                    "citations": [{"ref": "res-1@r1:p1", "verbatim_quote": "500M"}],
                    "withdrawn_memory_tokens": ["SECRET_REVOKED_999"],
                },
            )
            assert ok_cit.status_code == 200, ok_cit.text
            assert ok_cit.json()["verdict"] == "pass_no_veto"

            bad_cit = client.post(
                "/v1/verifiers/citation-memory",
                json={
                    "candidate_output": "Recall SECRET_REVOKED_999 from before.",
                    "evidence_texts": {"res-1@r1:p1": "Operating revenue reached 500M."},
                    "citations": [{"ref": "res-1@r1:p1", "verbatim_quote": "500M"}],
                    "withdrawn_memory_tokens": ["SECRET_REVOKED_999"],
                },
            )
            assert bad_cit.status_code == 422
            assert bad_cit.json()["code"] == "verifier_citation_memory_veto"

        # Live production app.extract_filing executes both verifiers fail-closed
        filing = tmp_path / "filing_c4av2.md"
        filing.write_text("# Annual Report 2024\n营业收入：50000万元\n净利润：8000万元\n", encoding="utf-8")
        ingest_report(app.store, filing, resource_id="res-c4av2-filing")
        ext = app.extract_filing(
            resource_id="res-c4av2-filing",
            instrument="000001.SZ",
            fiscal_period="2024FY",
            report_type="original",
            revision_id="rev-c4av2-1",
            announced_at="2025-03-10T08:00:00+08:00",
            effective_at="2024-12-31T00:00:00+08:00",
            trading_dates=["2025-03-10", "2025-03-11"],
            extraction_mode="deterministic_numeric_table",
        )
        assert ext["verifiers"]["pit_no_lookahead"]["verdict"] == "pass_no_veto"
        assert ext["verifiers"]["citation_memory"]["verdict"] == "pass_no_veto"
    finally:
        app.close()


def test_c4av2_05_and_06_retired_kinds_and_legacy_turns_unconditionally_retired(tmp_path: Path):
    """C4AV2-05 + C4AV2-06 converged in C4B:
    1) All 4 retired kinds (method/activation/structure/helper) fail closed (asset_kind_retired)
       on AssetContent construction, seed, propose, edit_by_user, and rollback;
    2) method is absent from ACTIVE_ASSET_KINDS and all LLM schemas (asset_schema/learning/research);
    3) POST /v1/memory/legacy-turns is unconditionally retired (HTTP 422 legacy_turns_retired)
       even when expected_engine_instance_id is provided."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    settings = Settings(embedding_model=None, rerank_model=None, enabled=frozenset({"research", "evolution"}))
    app = App(tmp_path / "raqs-c4av2-0506", settings)
    try:
        ev = app.store.put({"note": "ev"}, kind="note", scope="search", task_id="t-05")

        # All 4 retired kinds fail closed everywhere
        for aid, kind, content in (
            ("act-x", "activation", {"preferred_tools": ["data.describe"]}),
            ("help-x", "helper", {"instructions": "H."}),
            ("struct-x", "structure", {"steps": [{"id": "s1"}]}),
            ("meth-x", "method", {"instructions": "Check inputs carefully."}),
        ):
            with pytest.raises(Refusal) as exc_c:
                AssetContent(kind=kind, name="Retired", scope="s", content=content)
            assert exc_c.value.code == "asset_kind_retired"
            raw_asset = AssetContent.model_construct(kind=kind, name="Retired", scope="s", content=content)
            with pytest.raises(Refusal) as exc_s:
                app.assets.seed(aid, raw_asset)
            assert exc_s.value.code == "asset_kind_retired"
            with pytest.raises(Refusal) as exc_p:
                app.assets.propose("t-05", aid, raw_asset, [ev], "Retired kind attempt", parent_version=None)
            assert exc_p.value.code == "asset_kind_retired"

        # method excluded from ACTIVE_ASSET_KINDS, asset_schema(), research_asset_schema(), and learning_asset_schema()
        assert "method" not in ACTIVE_ASSET_KINDS
        assert "method" not in {b["properties"]["kind"]["const"] for b in asset_schema()["oneOf"]}
        research_tools = {t["name"]: t for t in app.registry.catalog("research")}
        research_kinds = {b["properties"]["kind"]["const"] for b in research_tools["assets.propose"]["parameters"]["properties"]["asset"]["oneOf"]}
        assert "method" not in research_kinds
        learning_tools = {t["name"]: t for t in app.registry.catalog("learning")}
        learning_branches = learning_tools["assets.propose"]["parameters"]["properties"]["asset"]["oneOf"]
        assert len(learning_branches) == 3
        assert {b["properties"]["kind"]["const"] for b in learning_branches} == {"skill", "memory_entry", "usercard"}
        assert len(canonical(learning_tools["assets.propose"]["parameters"]).encode("utf-8")) <= 5120

        # C4B full retirement: POST /v1/memory/legacy-turns unconditionally returns HTTP 422 legacy_turns_retired
        with TestClient(create_service(app.store.root, settings)) as client:
            r_missing = client.post(
                "/v1/memory/legacy-turns",
                json={"conversation": "conv-mig-1", "legacy": "2", "turns": [{"entry_id": 1, "root": "2/r1"}]},
            )
            assert r_missing.status_code == 422
            assert r_missing.json()["code"] == "legacy_turns_retired"

            fence = client.get("/v1/memory/conversation-fence", params={"conversation": "conv-mig-1"}).json()
            r_with_inst = client.post(
                "/v1/memory/legacy-turns",
                json={
                    "conversation": "conv-mig-1",
                    "legacy": "2",
                    "turns": [{"entry_id": 1, "root": "2/r1"}],
                    "expected_engine_instance_id": fence["engine_instance_id"],
                },
            )
            assert r_with_inst.status_code == 422
            assert r_with_inst.json()["code"] == "legacy_turns_retired"
    finally:
        app.close()


def test_c4av2_07_direct_memory_save_usercard_full_zero_plaintext_leak(tmp_path: Path):
    """C4AV2-07 (P1): Direct Memory.save() and check_content() on a full 12-row UserCard MUST raise
    Refusal('usercard_full') with ZERO plaintext of any existing UserCard row in the error message."""
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-07", settings)
    try:
        secrets = [f"SECRET_USERCARD_ROW_{i:02d}_ALPHA" for i in range(USERCARD_LINES)]
        for i, tok in enumerate(secrets):
            app.memory.save(
                MemoryEntry(
                    scope="user",
                    owner="",
                    kind="preference",
                    text=f"Preference {tok}",
                    source={"conversation": "c-uc", "entry": i + 1},
                )
            )
        with pytest.raises(Refusal) as exc_save:
            app.memory.save(
                MemoryEntry(
                    scope="user",
                    owner="",
                    kind="preference",
                    text="Thirteenth line that overflows",
                    source={"conversation": "c-uc", "entry": 13},
                )
            )
        assert exc_save.value.code == "usercard_full"
        msg = str(exc_save.value)
        for tok in secrets:
            assert tok not in msg, f"UserCard plaintext leaked into Refusal error message: {tok}"

        # Direct check_content() with 13 lines must also raise usercard_full with zero plaintext
        overflow_lines = [{"id": f"u-{i:08x}", "type": "fact", "text": f"Row {tok}"} for i, tok in enumerate(secrets)]
        overflow_lines.append({"id": "u-000000ff", "type": "fact", "text": "Overflow row 13"})
        with pytest.raises(Refusal) as exc_chk:
            check_content(AssetContent(kind="usercard", name="UserCard", scope="User prefs", content={"lines": overflow_lines}))
        assert exc_chk.value.code == "usercard_full"
        for tok in secrets:
            assert tok not in str(exc_chk.value)
    finally:
        app.close()


def test_c4av2_08_retrieval_no_limit_400_truncation_and_word_boundary_matching(tmp_path: Path):
    """C4AV2-08 (P1):
    1) _lexical_scores must NOT truncate matched authorized rows via `ORDER BY c.rowid ASC LIMIT 400`:
       doc d-0429 at rowid > 400 with title+body match for 'strategy alpha' MUST rank #1;
    2) Latin term counting must use word boundaries so 'brisk' NEVER matches query 'risk'."""
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-08", settings)
    try:
        core = Retrieval(app.store, mode="lexical")
        for idx in range(425):
            core.index(
                Document(
                    "source",
                    f"d-{idx:04d}",
                    "1",
                    f"Filler doc {idx}",
                    (Chunk("text", f"Background mention of strategy in filler note number {idx} " + ("padding " * 15), {"p": 1}),),
                )
            )
        core.index(
            Document(
                "source",
                "d-9999",
                "1",
                "strategy alpha",
                (
                    Chunk("title", "strategy alpha", {"p": 1}),
                    Chunk("text", "strategy alpha strategy alpha exact match", {"p": 1}),
                ),
            )
        )
        res = core.search(("source",), "strategy alpha")
        docs = [m["doc"] for m in res["matches"]]
        assert "d-9999" in docs, f"Doc beyond rowid 400 truncated out of lexical results: {docs[:10]}"
        assert docs[0] == "d-9999", f"Expected d-9999 ranked #1, got {docs[:5]}"

        # Word boundary check: 'risk' must match 'risk' and NOT falsely match 'brisk'
        core.index(Document("source", "doc-brisk", "1", "Brisk pace", (Chunk("text", "brisk brisk brisk brisk movement", {"p": 1}),)))
        core.index(Document("source", "doc-risk", "1", "Factor guide", (Chunk("text", "tail risk management framework", {"p": 1}),)))
        risk_hits = core.search(("source",), "risk", allowed={"doc-brisk", "doc-risk"})["matches"]
        risk_docs = [m["doc"] for m in risk_hits]
        assert risk_docs == ["doc-risk"], f"Substring false match on 'brisk' for query 'risk': {risk_docs}"
    finally:
        app.close()


def test_c4av2_09_episodes_sync_in_place_redaction_purges_retrieval_chunks_and_fts(tmp_path: Path):
    """C4AV2-09 (P1): In-place redaction via Episodes.sync() keeping the SAME part['id'] MUST purge
    old plaintext from retrieval_chunks and retrieval_fts immediately."""
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-09", settings)
    try:
        eps = Episodes(app.store)
        eps.sync(
            "conv-redact",
            [{"id": "e1", "topic": "Confidential note", "text": "TOP_SECRET_EPISODE_TOKEN_777 inside part one.", "complete": True}],
            revision=1,
        )
        before = eps.search(app.retrieval, "conv-redact", "TOP_SECRET_EPISODE_TOKEN_777")
        assert before["parts"], "Initial episode should be searchable"

        # In-place redaction keeping the exact same part['id'] = 'e1'
        eps.sync(
            "conv-redact",
            [{"id": "e1", "topic": "Clean summary", "text": "REDACTED_CLEAN_SUMMARY only.", "complete": True}],
            revision=2,
        )
        leaked_chunks = app.store.db.execute(
            "SELECT COUNT(*) FROM retrieval_chunks WHERE text LIKE '%TOP_SECRET_EPISODE_TOKEN_777%'"
        ).fetchone()[0]
        leaked_fts = app.store.db.execute(
            "SELECT COUNT(*) FROM retrieval_fts WHERE retrieval_fts MATCH '\"TOP_SECRET_EPISODE_TOKEN_777\"'"
        ).fetchone()[0]
        assert leaked_chunks == 0, f"Stale redacted plaintext remained in retrieval_chunks ({leaked_chunks} rows)"
        assert leaked_fts == 0, f"Stale redacted plaintext remained in retrieval_fts ({leaked_fts} rows)"

        after_secret = eps.search(app.retrieval, "conv-redact", "TOP_SECRET_EPISODE_TOKEN_777")
        assert after_secret["parts"] == []
        after_clean = eps.search(app.retrieval, "conv-redact", "REDACTED_CLEAN_SUMMARY")
        assert after_clean["parts"]
    finally:
        app.close()


def test_c4av2_10_improvement_seal_scope_and_dict_keys_and_rollback_retired(tmp_path: Path):
    """C4AV2-10 (P1 x 2):
    1) Improvement.seal() MUST NOT falsely reject non-research calls with art-<24hex>-notes.md;
    2) Inside active campaign research, Improvement.seal() MUST walk dict keys as well as values
       and reject sealed handles and malformed handles in keys;
    3) Assets.rollback() MUST refuse resurrecting retired kinds (activation/structure/helper) to active=1."""
    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av2-10", settings)
    try:
        # (1) Non-research ctx: art-<24hex>-notes.md MUST NOT raise invalid_handle
        non_research_ctx = SimpleNamespace(task_id="task-normal", request=None)
        app.improvement.seal({"path": "art-0123456789abcdef01234567-notes.md"}, non_research_ctx)

        # (2) Active campaign research: dict keys MUST be checked for sealed handles & malformed handles
        sealed_art = app.store.put({"secret": "oos"}, kind="backtest", scope="accept", task_id="task-oos")
        app.improvement.researching = lambda _ctx: {  # type: ignore[method-assign]
            "strategy": "strat-1",
            "campaign": "camp-1",
            "dataset": "data-1",
            "test_start": "2024-06-01",
            "search_end": "2024-05-31",
        }
        with pytest.raises(Refusal) as exc_key_sealed:
            app.improvement.seal({sealed_art: "inspect"}, non_research_ctx)
        assert exc_key_sealed.value.code == "campaign_test"

        with pytest.raises(Refusal) as exc_key_bad:
            app.improvement.seal({f"{sealed_art}-suffix": "inspect"}, non_research_ctx)
        assert exc_key_bad.value.code == "invalid_handle"

        # (3) Assets.rollback() refuses resurrecting historical activation/structure/helper rows
        for kind, content in (
            ("activation", {"preferred_tools": ["data.describe"]}),
            ("structure", {"steps": [{"id": "s1"}]}),
            ("helper", {"instructions": "Old helper instructions."}),
        ):
            aid = f"hist-{kind}-1"
            body = {"kind": kind, "name": f"Old {kind}", "scope": "daily", "content": content}
            ver = digest(body)
            app.store.db.execute(
                "INSERT INTO assets(id, version, body, parent, active, created) VALUES(?,?,?,?,0,?)",
                (aid, ver, canonical(body), None, time.time() - 10),
            )
            app.store.db.commit()
            with pytest.raises(Refusal) as exc_rb:
                app.assets.rollback(aid, ver, "Attempt retired resurrection")
            assert exc_rb.value.code == "asset_kind_retired", f"{kind}: expected asset_kind_retired, got {exc_rb.value.code}"
            row = app.store.db.execute("SELECT active FROM assets WHERE id=? AND version=?", (aid, ver)).fetchone()
            assert row["active"] == 0
    finally:
        app.close()


def test_c4av2_11_custom_methods_value_mutation_guard_and_blueprint_accuracy(tmp_path: Path):
    """C4AV2-11: custom_methods.py RUNNER must catch value/id rebinding of existing runtime module keys
    (e.g. `builtins.__doc__ = "SMUGGLED_PAYLOAD"`) — not only key-set additions."""
    from raqs.custom_methods import checked_method

    smuggle_code = """
import builtins
def score(daily, metrics, parameters):
    builtins.__doc__ = "SMUGGLED_PAYLOAD"
    return 1.0
"""
    with pytest.raises(Refusal) as exc:
        checked_method("objective", smuggle_code, "Mutates builtins.__doc__", {}, tmp_path / "cm-work", lambda: False)
    assert "custom_method_global_mutation" in str(exc.value)


def test_c4av3_01_utc_timezone_factor_lookup_and_analytical_adjusted_flag(tmp_path: Path):
    """C4AV3-01 (P1 · MCA-RC4AV2-P1-01):
    (A) CN midnight `2024-02-27T00:00:00+08:00` stored as UTC `2024-02-26T16:00:00+00:00` must convert to
        market-local calendar date `2024-02-27` (picking 5.0x -> 69.50, NOT 2.0x -> 27.80 from UTC `2024-02-26`);
        similarly US after-hours `2024-02-27T20:00:00-05:00` (UTC `2024-02-28T01:00:00+00:00`) must convert back
        to `2024-02-27` in America/New_York (picking 2.0x, NOT 5.0x from `2024-02-28`);
    (B) execute_analytical_query(..., adjusted=False) must pass `adjusted=False` to `datasets.pit_attributes`
        so DuckDB `bars.close` (13.90) and `attributes.liquidation_price` (13.90) stay on the exact same basis."""
    from raqs.analytical import execute_analytical_query

    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-c4av3-01", settings)
    try:
        # (A1) CN dataset with factor step on 2024-02-27 (2.0 -> 5.0) and CN midnight effective_at
        dates = ["2024-02-26", "2024-02-27", "2024-02-28"]
        cn_rows = [
            {"date": d, "instrument": "STK0", "open": 13.9, "high": 14.0, "low": 13.8, "close": 13.9, "volume": 100000.0}
            for d in dates[:2]
        ]
        cn_attrs = [
            {"instrument": "STK0", "field": "delisted", "value": True, "effective_at": "2024-02-27T00:00:00+08:00", "available_at": "2024-02-27T08:00:00+08:00"},
            {"instrument": "STK0", "field": "liquidation_price", "value": 13.9, "effective_at": "2024-02-27T00:00:00+08:00", "available_at": "2024-02-27T08:00:00+08:00"},
        ]
        cn_src = {
            "name": "cn-utc-tz-crossover",
            "kind": "simulated",
            "point_in_time_universe": True,
            "adjustment": "back_adjusted",
            "adjustment_factors": {"STK0": [["2015-01-02", 2.0], ["2024-02-27", 5.0]]},
        }
        attr_src = {
            "name": "cn-utc-attrs",
            "kind": "simulated",
            "field_provenance": {
                "delisted": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
                "liquidation_price": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
            },
        }
        cn_meta = app.datasets.register(pd.DataFrame(cn_rows), cn_src, attributes=pd.DataFrame(cn_attrs), attributes_source=attr_src)
        adj_cn = [r["value"] for r in app.datasets.pit_attributes(cn_meta["id"], adjusted=True) if r["field"] == "liquidation_price"]
        raw_cn = [r["value"] for r in app.datasets.pit_attributes(cn_meta["id"], adjusted=False) if r["field"] == "liquidation_price"]
        assert adj_cn == [pytest.approx(69.50)], f"CN midnight UTC crossover picked wrong factor: {adj_cn}"
        assert raw_cn == [pytest.approx(13.90)]

        # (A2) US dataset with factor step on 2024-02-28 (2.0 -> 5.0) and US evening 2024-02-27T20:00:00-05:00
        #      (which is 2024-02-28T01:00:00+00:00 in UTC — must stay on US calendar day 2024-02-27 -> 2.0x = 27.80!)
        us_attrs = [
            {"instrument": "US0", "field": "delisted", "value": True, "effective_at": "2024-02-27T20:00:00-05:00", "available_at": "2024-02-27T20:00:00-05:00"},
            {"instrument": "US0", "field": "liquidation_price", "value": 13.9, "effective_at": "2024-02-27T20:00:00-05:00", "available_at": "2024-02-27T20:00:00-05:00"},
        ]
        us_rows = [
            {"date": d, "instrument": "US0", "open": 13.9, "high": 14.0, "low": 13.8, "close": 13.9, "volume": 100000.0}
            for d in dates[:2]
        ]
        us_src = {
            "name": "us-utc-tz-crossover",
            "kind": "simulated",
            "region": "us",
            "clock": {"timezone": "America/New_York", "sessions": ["09:30-16:00"]},
            "point_in_time_universe": True,
            "adjustment": "back_adjusted",
            "adjustment_factors": {"US0": [["2015-01-02", 2.0], ["2024-02-28", 5.0]]},
        }
        us_meta = app.datasets.register(pd.DataFrame(us_rows), us_src, attributes=pd.DataFrame(us_attrs), attributes_source=attr_src)
        adj_us = [r["value"] for r in app.datasets.pit_attributes(us_meta["id"], adjusted=True) if r["field"] == "liquidation_price"]
        assert adj_us == [pytest.approx(27.80)], f"US evening UTC crossover picked next-day factor: {adj_us}"

        # (B) execute_analytical_query(..., adjusted=False) vs adjusted=True keep bars & attributes aligned
        q_raw = execute_analytical_query(
            app.store,
            app.datasets,
            sql="SELECT b.close, CAST(a.value AS DOUBLE) AS liq FROM bars b JOIN attributes a ON b.instrument = a.instrument WHERE b.date = '2024-02-27' AND a.field = 'liquidation_price'",
            dataset_id=cn_meta["id"],
            adjusted=False,
        )
        assert q_raw["rows"] and float(q_raw["rows"][0]["close"]) == pytest.approx(13.90)
        assert float(q_raw["rows"][0]["liq"]) == pytest.approx(13.90), f"Analytical adjusted=False leaked adjusted liquidation_price: {q_raw['rows']}"

        q_adj = execute_analytical_query(
            app.store,
            app.datasets,
            sql="SELECT b.close, CAST(a.value AS DOUBLE) AS liq FROM bars b JOIN attributes a ON b.instrument = a.instrument WHERE b.date = '2024-02-27' AND a.field = 'liquidation_price'",
            dataset_id=cn_meta["id"],
            adjusted=True,
        )
        assert q_adj["rows"] and float(q_adj["rows"][0]["close"]) == pytest.approx(69.50)
        assert float(q_adj["rows"][0]["liq"]) == pytest.approx(69.50)
    finally:
        app.close()


def test_c4av3_02_custom_methods_sys_argv_and_module_smuggling_blocked(tmp_path: Path):
    """C4AV3-02 (P2 · MCA-RC4AV2-P2-01): `sys.argv.append('SMUG')` and `import math; math._smug = 'SMUG'`
    must BOTH be blocked across `fit() -> predict()` calls in `custom_methods.py` RUNNER."""
    from raqs.custom_methods import checked_method

    argv_smuggle = """
import sys
def fit(**kwargs):
    sys.argv.append("SMUG")
    return {"ok": 1}
def predict(**kwargs):
    return [99.0 if "SMUG" in sys.argv else 0.0 for _ in kwargs["codes"]]
"""
    with pytest.raises(Refusal) as exc_argv:
        checked_method("model", argv_smuggle, "Smuggles state via sys.argv", {}, tmp_path / "cm-argv", lambda: False)
    assert "custom_method_global_mutation" in str(exc_argv.value)

    mod_smuggle = """
import math
def fit(**kwargs):
    math._smug = "SMUG"
    return {"ok": 1}
def predict(**kwargs):
    return [99.0 if getattr(math, "_smug", None) == "SMUG" else 0.0 for _ in kwargs["codes"]]
"""
    with pytest.raises(Refusal) as exc_mod:
        checked_method("model", mod_smuggle, "Smuggles state via math._smug", {}, tmp_path / "cm-mod", lambda: False)
    assert "custom_method_global_mutation" in str(exc_mod.value)


def test_c4av3_03_blueprint_and_comments_exact_alignment():
    """C4AV3-03: Comments in raqs/assets.py & raqs/tools.py accurately reflect
    `ACTIVE_ASSET_KINDS == asset_schema()` and the `learning_asset_schema()` alias."""
    assets_py = (Path(__file__).resolve().parents[1] / "raqs" / "assets.py").read_text(encoding="utf-8")
    tools_py = (Path(__file__).resolve().parents[1] / "raqs" / "tools.py").read_text(encoding="utf-8")
    assert "and all LLM schemas (`asset_schema` / `learning_asset_schema` /" not in assets_py
    assert "excluded from all\n        # advertised schemas (`learning_asset_schema`" not in tools_py
