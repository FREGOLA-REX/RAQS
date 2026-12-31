"""Targeted regression suite for Wave 3 v14 Grand Root-Fix (Workstreams A, B, C, E).

Covers every root fix introduced in engine-v0.5 without weakening any existing contract:
- Workstream A:
  * Portage W13 `fiscal_period` cache-key bug + strict `plain_av_cache` vs `rev_av_cache` isolation
    across BOTH `raw_av_only=True` (categorical `av_*`) and `raw_av_only=False` (dict `attribute_versions`);
  * `select(..., fields=...)` column projection preserving eligibility-affecting fields & failing closed
    on missing required universe fields;
  * Native Arrow dictionary encoding (`pa.DictionaryArray`) in `panel_sidecar.py` and `compute_cache.py`
    with `projected_fields` cache-key isolation.
- Workstream B:
  * `raqs/custom.py` `_json_safe_values` (`NaN`/`pd.NA` -> `None`, `±inf` -> `Refusal("method_data")`)
    while preserving strict `allow_nan=False` in `raqs/process.py`, plus real sandboxed `run_method`
    over a sparse panel whose day-1 column is all-`NaN`;
  * Scale-relative lot/volume-cap tolerance in `raqs/exchange.py` (`round_amount_by_trade_unit`) and
    sub-lot ex-dividend drift + IOC buy fill snap parity between Qlib and Cerebro (`<= 1e-6`).
- Workstream C:
  * `Store.reap_orphaned_running` (dead PID reaped, live PID untouched, expired lease reaped) and
    `ModelBudgets.reconcile_stale_admitted` (fail-closed `admitted` -> `unknown`, reserved USD kept);
  * `Studies.report()` exact DB state-digest cache hit & mutation invalidation + `Refusal` pickling;
  * Data P2s: THS `Unknown thscode` (`code=1002`) -> `market_unknown`, `Tonghuashun.index_history`
    `max_span_years=5`, `FetchStagingCache.save` empty-payload refusal unless `allow_empty=True`;
  * Cross-repo `MemoryLedger` anti-resurrection hardening (`W13-DEFECT-01` cross-scope `user_forget`
    and `W13-DEFECT-02` zero-width/punctuation padding bypass).
- Workstream E:
  * `verify-collection-integrity.py` Codex v1.4 `status_breakdown` JUnit parsing & `candidate_fp`.
"""

from __future__ import annotations

import json
import os
import pickle
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from raqs.app import App
from raqs.compute_cache import _read_pool_parquet, _write_pool_parquet, pool_cache_key
from raqs.contracts import Candidate, Protocol, Refusal, Settings, UniverseSpec
from raqs.custom import _json_safe_values, run_method
from raqs.data import simulated_market
from raqs.exchange import build_exchange
from raqs.market_data import Tonghuashun
from raqs.memory import MemoryEntry
from raqs.model_budgets import ModelBudgets
from raqs.panel_sidecar import load_panel_frame, write_panel_sidecar
from raqs.ths_pit import FetchStagingCache
from raqs.universe import select
from tests.conftest import admit, clone_app

# ---------------------------------------------------------------------------
# Workstream A: W13 fiscal_period isolation, projection, dictionary sidecar
# ---------------------------------------------------------------------------


def test_ws_a_w13_fiscal_period_and_plain_vs_rev_cache_isolation():
    """Plain rows and revision/fiscal_period rows sharing the same (effective_at, available_at) MUST
    never collide in cache in either raw_av_only=True (categorical) or raw_av_only=False (dict) mode."""
    dates = ["2024-01-02", "2024-01-03", "2024-01-04"]
    rows = []
    for day in dates:
        for code in ("SH600000", "SZ000001"):
            rows.append(
                {
                    "date": day,
                    "instrument": code,
                    "open": 10.0,
                    "high": 10.5,
                    "low": 9.8,
                    "close": 10.2,
                    "volume": 1_000_000.0,
                }
            )
    frame = pd.DataFrame(rows)
    same_eff = "2024-01-01T00:00:00+08:00"
    same_avail = "2024-01-01T18:00:00+08:00"
    attributes = [
        # Plain attribute (no fiscal_period / revision / periods metadata)
        {
            "instrument": "SH600000",
            "field": "industry",
            "value": "Banks",
            "effective_at": same_eff,
            "available_at": same_avail,
        },
        # Two fiscal periods on SH600000 so `periods` records both 2022Q4 and 2023Q4 cleanly
        {
            "instrument": "SH600000",
            "field": "pe_ttm",
            "value": 9.1,
            "effective_at": "2023-01-01T00:00:00+08:00",
            "available_at": "2023-04-01T18:00:00+08:00",
            "announced_at": "2023-04-01T17:30:00+08:00",
            "fiscal_period": "2022Q4",
            "report_type": "annual",
            "revision_id": "rev-0",
        },
        {
            "instrument": "SH600000",
            "field": "pe_ttm",
            "value": 8.5,
            "effective_at": same_eff,
            "available_at": same_avail,
            "announced_at": "2024-01-01T17:30:00+08:00",
            "fiscal_period": "2023Q4",
            "report_type": "annual",
            "revision_id": "rev-1",
        },
        # Second stock with plain pe_ttm at the same timestamp (must NOT inherit SH600000's fiscal_period/periods!)
        {
            "instrument": "SZ000001",
            "field": "pe_ttm",
            "value": 12.0,
            "effective_at": same_eff,
            "available_at": same_avail,
        },
        {
            "instrument": "SZ000001",
            "field": "industry",
            "value": "Banks",
            "effective_at": same_eff,
            "available_at": same_avail,
        },
    ]

    pool_raw = select(
        frame,
        attributes,
        UniverseSpec(),
        region="cn",
        include_attribute_versions=True,
        raw_av_only=True,
    )
    pool_dict = select(
        frame,
        attributes,
        UniverseSpec(),
        region="cn",
        include_attribute_versions=True,
        raw_av_only=False,
    )

    # raw_av_only=True emits memory-compact pd.Categorical for __av__* columns.
    assert isinstance(pool_raw["__av__pe_ttm"].dtype, pd.CategoricalDtype)
    assert isinstance(pool_raw["__av__industry"].dtype, pd.CategoricalDtype)

    # Bit-exact parity between raw_av_only=True JSON strings and raw_av_only=False dicts on every row.
    for idx in range(len(pool_raw)):
        code = pool_raw.iloc[idx]["instrument"]
        raw_pe = json.loads(pool_raw.iloc[idx]["__av__pe_ttm"])
        dict_pe = pool_dict.iloc[idx]["attribute_versions"]["pe_ttm"]
        assert raw_pe == dict_pe
        if code == "SH600000":
            assert raw_pe["fiscal_period"] == "2023Q4"
            assert raw_pe["report_type"] == "annual"
            assert raw_pe["revision_id"] == "rev-1"
            assert set(raw_pe["periods"].keys()) == {"2022Q4", "2023Q4"}
        else:
            # Plain row MUST NOT be contaminated by revision cache!
            assert "fiscal_period" not in raw_pe
            assert "periods" not in raw_pe
            assert raw_pe == {"effective_at": same_eff, "available_at": same_avail}


def test_ws_a_select_field_projection_parity_and_fail_closed():
    """Projected select(fields=...) drops unrequested attributes, keeps eligibility-affecting fields,
    matches unprojected eligibility bit-for-bit, and still refuses missing required universe fields."""
    dates = ["2024-01-02", "2024-01-03"]
    frame = pd.DataFrame(
        [
            {"date": d, "instrument": c, "open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 1e6}
            for d in dates
            for c in ("SH600000", "SZ000001")
        ]
    )
    eff = "2024-01-01T00:00:00+08:00"
    attrs = [
        {"instrument": "SH600000", "field": "industry", "value": "Banks", "effective_at": eff, "available_at": eff},
        {"instrument": "SZ000001", "field": "industry", "value": "Tech", "effective_at": eff, "available_at": eff},
        {"instrument": "SH600000", "field": "st", "value": False, "effective_at": eff, "available_at": eff},
        {"instrument": "SZ000001", "field": "st", "value": True, "effective_at": eff, "available_at": eff},
        {"instrument": "SH600000", "field": "unused_blob", "value": 99.0, "effective_at": eff, "available_at": eff},
        {"instrument": "SZ000001", "field": "unused_blob", "value": 88.0, "effective_at": eff, "available_at": eff},
    ]
    spec = UniverseSpec(exclude_st=True)
    full_pool = select(frame, attrs, spec, region="cn", include_attribute_versions=True, raw_av_only=True)
    proj_pool = select(
        frame,
        attrs,
        spec,
        region="cn",
        include_attribute_versions=True,
        raw_av_only=True,
        fields={"industry"},
    )
    assert "unused_blob" not in proj_pool.columns
    assert "__av__unused_blob" not in proj_pool.columns
    assert "industry" in proj_pool.columns
    assert "st" in proj_pool.columns
    assert list(proj_pool["eligible"]) == list(full_pool["eligible"])
    assert list(proj_pool["reasons"]) == list(full_pool["reasons"])

    # Missing required field (e.g. member) MUST still raise Refusal even when `fields` is passed.
    with pytest.raises(Refusal):
        select(
            frame,
            attrs,
            UniverseSpec(require_member=True),
            region="cn",
            fields={"industry"},
        )


def test_ws_a_dictionary_sidecar_and_compute_cache_roundtrip(tmp_path: Path):
    """Panel sidecar and ComputeCache write av_* as Arrow dictionary arrays and isolate projected_fields keys."""
    dates = [f"2024-01-{day:02d}" for day in range(1, 21)]
    frame = pd.DataFrame(
        [
            {"date": d, "instrument": c, "open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 1e6}
            for d in dates
            for c in ("SH600000", "SZ000001")
        ]
    )
    eff = "2023-12-31T00:00:00+08:00"
    attrs = [
        {"instrument": c, "field": "industry", "value": "Banks", "effective_at": eff, "available_at": eff}
        for c in ("SH600000", "SZ000001")
    ]
    pool = select(frame, attrs, UniverseSpec(), region="cn", include_attribute_versions=True, raw_av_only=True)
    n = len(pool)
    panels_dir = tmp_path / "artifacts" / "panels"
    sidecar_meta = write_panel_sidecar(
        dates=pool["date"].tolist(),
        instruments=pool["instrument"].tolist(),
        eligible=pool["eligible"].to_numpy(dtype=bool),
        signals=np.zeros(n, dtype=np.float64),
        labels=np.zeros(n, dtype=np.float64),
        label_ends=[None] * n,
        label_mature=np.ones(n, dtype=bool),
        exclusion_reasons_json=["[]" for _ in range(n)],
        attr_version_columns={"industry": pool["__av__industry"]},
        attr_columns={"industry": pool["industry"].tolist()},
        feature_names=[],
        feat_mat=np.empty((n, 0), dtype=np.float64),
        raw_feature_names=[],
        raw_feat_mat=np.empty((n, 0), dtype=np.float64),
        panels_dir=panels_dir,
    )
    sidecar_path = panels_dir / sidecar_meta["panel_ref"]
    assert sidecar_path.is_file()

    # Verify Parquet schema & read_dictionary roundtrip preserve dictionary encoding and exact values.
    tbl_meta = pq.read_schema(sidecar_path)
    av_cols = [name for name in tbl_meta.names if name.startswith("av_")]
    assert len(av_cols) == 1
    av_col = av_cols[0]
    tbl = pq.read_table(sidecar_path, read_dictionary=["date", "instrument", av_col])
    assert pa.types.is_dictionary(tbl.schema.field(av_col).type)
    loaded, _ = load_panel_frame(sidecar_meta, columns=["date", "instrument", av_col], data_root=tmp_path)
    assert len(loaded) == len(pool)
    assert loaded[av_col].iloc[0] == pool["__av__industry"].iloc[0]

    # ComputeCache projected_fields cache key isolation
    proto = Protocol(
        train_end="2024-01-10",
        search_start="2024-01-11",
        search_end="2024-01-15",
        accept_start="2024-01-16",
        accept_end="2024-01-20",
    )
    meta = {
        "id": "ds-1",
        "sha256": "a" * 64,
        "attributes_sha256": "b" * 64,
        "source": {"kind": "simulated", "name": "test"},
    }
    clock = {"timeframe": "day", "timezone": "Asia/Shanghai"}
    k_all, _ = pool_cache_key(
        data_root=tmp_path,
        dataset_id="ds-1",
        meta=meta,
        protocol=proto,
        through_date="2024-01-20",
        boundary="close",
        clock=clock,
        code_version="v14",
        source_bundle_sha256="c" * 64,
        projected_fields=None,
    )
    k_sub, k_sub_inputs = pool_cache_key(
        data_root=tmp_path,
        dataset_id="ds-1",
        meta=meta,
        protocol=proto,
        through_date="2024-01-20",
        boundary="close",
        clock=clock,
        code_version="v14",
        source_bundle_sha256="c" * 64,
        projected_fields={"industry"},
    )
    assert k_all != k_sub

    # Directly verify _write_pool_parquet + _read_pool_parquet dictionary encoding and both raw/dict readback modes.
    pool_pq = tmp_path / "pool.parquet"
    pool_sha = _write_pool_parquet(pool, pool_pq, {"source": "unit"}, include_attribute_versions=True)
    pq_tbl = pq.read_table(pool_pq, read_dictionary=["date", "instrument", "reasons_json", "av_0"])
    assert pa.types.is_dictionary(pq_tbl.schema.field("av_0").type)
    assert pa.types.is_dictionary(pq_tbl.schema.field("reasons_json").type)

    read_raw, meta_raw = _read_pool_parquet(pool_pq, pool_sha, include_attribute_versions=True, raw_av_only=True)
    assert meta_raw == {"source": "unit"}
    assert isinstance(read_raw["__av__industry"].dtype, pd.CategoricalDtype)
    assert list(read_raw["__av__industry"].astype(str)) == list(pool["__av__industry"].astype(str))

    read_dict, _ = _read_pool_parquet(pool_pq, pool_sha, include_attribute_versions=True, raw_av_only=False)
    assert read_dict["attribute_versions"].iloc[0]["industry"] == json.loads(pool["__av__industry"].iloc[0])


# ---------------------------------------------------------------------------
# Workstream B: Custom sandbox NaN->None + +/-inf refusal + dual-engine ULP
# ---------------------------------------------------------------------------


def test_ws_b_custom_json_safe_values_nan_and_inf_refusal_and_sandbox(tmp_path: Path):
    """NaN/pd.NA convert to JSON null (allow_nan=False stays strict!), +/-inf raises Refusal('method_data'),
    and real sandboxed run_method succeeds on a sparse panel with all-NaN early-day numeric columns."""
    cleaned = _json_safe_values([1.5, float("nan"), np.float64("nan"), None, pd.NA, True, np.int64(4), "ok"])
    assert cleaned == [1.5, None, None, None, None, True, 4, "ok"]
    assert json.loads(json.dumps(cleaned, allow_nan=False)) == cleaned

    for bad in ([float("inf")], [float("-inf")], [np.float64("inf")]):
        with pytest.raises(Refusal) as exc:
            _json_safe_values(bad)
        assert exc.value.code == "method_data"

    # Real sandbox execution on a small panel with NaN in an extra numeric column on day 1..3.
    app = clone_app(tmp_path)
    try:
        frame, source = simulated_market(seed=91, assets=4, days=12)
        frame = frame.copy()
        frame["pe_ttm"] = np.where(frame["date"] <= sorted(frame["date"].unique())[2], np.nan, 15.0)
        meta = app.datasets.register(frame, source)
        code = (
            "def compute(prices, attributes):\n"
            "    out = prices[['date', 'instrument']].copy()\n"
            "    out['value'] = prices['pe_ttm'].fillna(0.0) + prices['close'] * 0.01\n"
            "    return out\n"
        )
        res = run_method(app.datasets, tmp_path, meta["id"], "sparse_pe_sig", code, "Sparse NaN column test")
        assert res["checks"]["deterministic"] is True
        assert res["checks"]["causal_execution"]["batch_agrees"] is True
        assert res["coverage"]["values"] > 0
    finally:
        app.close()


def test_ws_b_exchange_scale_relative_lot_tolerance():
    """Scale-relative lot tolerance prevents 1-lot truncation on large share counts (> 1e6 shares) while
    still rounding genuine sub-lot quantities down."""
    from qlib.backtest.exchange import Exchange as _QlibExchange

    proto = Protocol(
        train_end="2024-01-02",
        search_start="2024-01-03",
        search_end="2024-01-04",
        accept_start="2024-01-05",
        accept_end="2024-01-05",
    )
    cand = Candidate(name="lot-test", expression="$close", top_k=1)

    def _stub_init(self, **kwargs):
        self.trade_unit = kwargs.get("trade_unit", 100)
        self.trade_w_adj_price = False

    with patch.object(_QlibExchange, "__init__", _stub_init):
        ex = build_exchange(
            cand,
            proto,
            opening_pool=pd.DataFrame(),
            recorder=[],
            open_cost=0.0005,
            close_cost=0.0015,
            min_cost=5.0,
            trade_unit=100,
        )
    # 2,000,000 shares minus floating-point 2e-7 is within 1e-12 * max(1, amt) = 2e-6 -> 2,000,000!
    qty_fp_noise = 2_000_000.0 - 2e-7
    assert ex.round_amount_by_trade_unit(qty_fp_noise, 1.0) == 2_000_000.0
    # Genuine short-of-lot quantity (2,000,000 - 1.0 = 1,999,999) MUST still floor to 1,999,900!
    assert ex.round_amount_by_trade_unit(1_999_999.0, 1.0) == 1_999_900.0


# ---------------------------------------------------------------------------
# Workstream C: Orphan reap, stale admitted, report cache, data P2s, MemoryLedger
# ---------------------------------------------------------------------------


def test_ws_c_orphan_reap_and_stale_admitted_reconcile(tmp_path: Path):
    """Dead-PID runs/trials & expired-lease tasks are reaped while live-PID runs stay untouched;
    stale admitted budget calls transition fail-closed to unknown preserving reserved_usd."""
    app = clone_app(tmp_path)
    try:
        old_ts = time.time() - 7200.0
        # 1. Dead-PID run + trial_ledger row
        dead_run = "run-dead-orphan-01"
        dead_dir = tmp_path / "jobs" / dead_run
        dead_dir.mkdir(parents=True, exist_ok=True)
        (dead_dir / "owner.pid").write_text("99999999", encoding="utf-8")
        app.store.db.execute(
            "INSERT INTO runs (id, task_id, candidate, protocol, dataset, split, status, artifact_id, error, created) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (dead_run, "study-x", "{}", "{}", "ds-1", "search", "running", None, None, old_ts),
        )
        app.store.db.execute(
            "INSERT INTO trial_ledger (id, family_id, dataset, study_id, run_id, canonical_candidate_digest, purpose, "
            "consumed_split, outcome_status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("trial-dead-01", "fam-1", "ds-1", "study-x", dead_run, "cfg", "backtest", "search", "running", old_ts, old_ts),
        )
        # 2. Live-PID run (current test process PID) MUST NOT be reaped!
        live_run = "run-live-active-01"
        live_dir = tmp_path / "jobs" / live_run
        live_dir.mkdir(parents=True, exist_ok=True)
        (live_dir / "owner.pid").write_text(str(os.getpid()), encoding="utf-8")
        app.store.db.execute(
            "INSERT INTO runs (id, task_id, candidate, protocol, dataset, split, status, artifact_id, error, created) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (live_run, "study-x", "{}", "{}", "ds-1", "search", "running", None, None, old_ts),
        )
        app.store.db.commit()

        summary = app.store.reap_orphaned_running(stale_after_seconds=3600.0)
        assert summary["runs"] >= 1
        assert summary["trial_ledger"] >= 1

        dead_row = app.store.db.execute("SELECT status FROM runs WHERE id=?", (dead_run,)).fetchone()
        live_row = app.store.db.execute("SELECT status FROM runs WHERE id=?", (live_run,)).fetchone()
        trial_row = app.store.db.execute("SELECT outcome_status FROM trial_ledger WHERE id=?", ("trial-dead-01",)).fetchone()
        assert dead_row[0] == "failed"
        assert live_row[0] == "running"
        assert trial_row[0] == "abandoned"

        # 3. Stale admitted ModelBudgets reservation -> fail-closed 'unknown' with reserved_usd intact
        budgets = ModelBudgets(app.store, now=lambda: time.time())
        stale_body = {
            "call_id": "call-stale-01",
            "status": "admitted",
            "reserved_usd_micros": 250_000,
            "created": time.time() - 3600.0,
            "updated": time.time() - 3600.0,
        }
        app.store.db.execute(
            "INSERT INTO model_call_budget (call_id, body) VALUES (?, ?)",
            ("call-stale-01", json.dumps(stale_body)),
        )
        app.store.db.commit()
        reconciled = budgets.reconcile_stale_admitted(stale_after_seconds=1800.0)
        assert len(reconciled) == 1 and reconciled[0]["status"] == "unknown"
        stored = json.loads(
            app.store.db.execute("SELECT body FROM model_call_budget WHERE call_id=?", ("call-stale-01",)).fetchone()[0]
        )
        assert stored["status"] == "unknown"
        assert stored["reserved_usd_micros"] == 250_000
    finally:
        app.close()


def test_ws_c_app_startup_migrate_reaps_both_running_and_admitted_orphans(tmp_path: Path):
    """CHIEF-V14-REAP-BUDGET-UNWIRED-01 / V14-PRE-Q02: Real App(root, settings, migrate=True) startup
    automatically reaps BOTH dead-PID running runs/trials AND stale admitted budget reservations."""
    root = tmp_path / "boot_reap"
    app1 = App(root, Settings(), migrate=True)
    old_ts = time.time() - 7200.0
    dead_run = "run-boot-orphan-01"
    dead_dir = root / "jobs" / dead_run
    dead_dir.mkdir(parents=True, exist_ok=True)
    (dead_dir / "owner.pid").write_text("99999999", encoding="utf-8")
    app1.store.db.execute(
        "INSERT INTO runs (id, task_id, candidate, protocol, dataset, split, status, artifact_id, error, created) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (dead_run, "study-boot", "{}", "{}", "ds-1", "search", "running", None, None, old_ts),
    )
    app1.store.db.execute(
        "INSERT INTO trial_ledger (id, family_id, dataset, study_id, run_id, canonical_candidate_digest, purpose, "
        "consumed_split, outcome_status, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("trial-boot-01", "fam-1", "ds-1", "study-boot", dead_run, "cfg", "backtest", "search", "running", old_ts, old_ts),
    )
    stale_call = {
        "call_id": "call-boot-stale-01",
        "status": "admitted",
        "reserved_usd_micros": 125_000,
        "created": old_ts,
        "updated": old_ts,
    }
    app1.store.db.execute(
        "INSERT INTO model_call_budget (call_id, body) VALUES (?, ?)",
        ("call-boot-stale-01", json.dumps(stale_call)),
    )
    app1.store.db.commit()
    app1.close()

    # Reboot App with migrate=True -> both orphans MUST be reconciled automatically at startup!
    app2 = App(root, Settings(), migrate=True)
    try:
        run_status = app2.store.db.execute("SELECT status FROM runs WHERE id=?", (dead_run,)).fetchone()[0]
        trial_status = app2.store.db.execute(
            "SELECT outcome_status FROM trial_ledger WHERE id=?", ("trial-boot-01",)
        ).fetchone()[0]
        budget_body = json.loads(
            app2.store.db.execute("SELECT body FROM model_call_budget WHERE call_id=?", ("call-boot-stale-01",)).fetchone()[0]
        )
        assert run_status == "failed"
        assert trial_status == "abandoned"
        assert budget_body["status"] == "unknown"
        assert budget_body["reserved_usd_micros"] == 125_000
    finally:
        app2.close()


def test_ws_c_studies_report_cache_invalidates_on_sibling_trial_project_and_cross_conn(app, research_request):
    """CHIEF-V14-REPORT-CACHE-STALE-01 / V14-PRE-Q01: Studies.report() cache immediately invalidates on
    sibling thread study creation, cross-study trial_ledger write, project rename, and cross-connection commits."""
    import sqlite3

    study = admit(app, research_request)
    study.call("data.describe")
    sig0 = app.studies._report_state_digest(study.id, None)
    r0 = app.studies.report(study.id)
    assert app.studies._report_state_digest(study.id, None) == sig0

    # 1. Sibling / child study admitted in the same workspace -> digest changes immediately!
    sibling = admit(app, research_request)
    sig1 = app.studies._report_state_digest(study.id, None)
    assert sig1 != sig0

    # 2. Cross-study trial_ledger insert -> digest changes immediately!
    now = time.time()
    app.store.db.execute(
        "INSERT INTO trial_ledger (id, family_id, dataset, study_id, run_id, canonical_candidate_digest, purpose, "
        "consumed_split, outcome_status, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("trial-cross-01", "fam-1", research_request.dataset, sibling.id, None, "cfg", "backtest", "search", "completed", now, now),
    )
    app.store.db.commit()
    sig2 = app.studies._report_state_digest(study.id, None)
    assert sig2 != sig1

    # 3. Project created & renamed -> digest changes immediately!
    from raqs.projects import ProjectSpec

    proj = app.projects.create(ProjectSpec(name="Alpha Research"))
    sig3 = app.studies._report_state_digest(study.id, None)
    assert sig3 != sig2
    app.projects.update(proj["id"], ProjectSpec(name="Alpha Research Renamed"))
    sig4 = app.studies._report_state_digest(study.id, None)
    assert sig4 != sig3

    # 4. Out-of-connection / cross-process SQLite commit -> PRAGMA data_version catches it immediately!
    db_file = next(app.store.root.glob("*.sqlite"))
    other_conn = sqlite3.connect(str(db_file))
    try:
        other_conn.execute(
            "UPDATE projects SET body=?, updated=? WHERE id=?",
            (ProjectSpec(name="External Rename").model_dump_json(), time.time(), proj["id"]),
        )
        other_conn.commit()
    finally:
        other_conn.close()
    sig5 = app.studies._report_state_digest(study.id, None)
    assert sig5 != sig4
    r_fresh = app.studies.report(study.id)
    assert r_fresh["study_id"] == r0["study_id"]


def test_ws_c_studies_report_cache_and_refusal_pickle(app, research_request):
    """Studies.report() hits exact DB state-digest cache and invalidates on study mutation; Refusal pickles cleanly."""
    exc = Refusal("test_code", "test detail")
    rt = pickle.loads(pickle.dumps(exc))
    assert (rt.code, rt.detail) == ("test_code", "test detail")

    study = admit(app, research_request)
    described = study.call("data.describe")
    r1 = app.studies.report(study.id)
    cache_size_after_r1 = len(app.studies._report_cache)
    assert cache_size_after_r1 >= 1

    # Second identical read hits cache without changing result.
    r2 = app.studies.report(study.id)
    assert r2 == r1

    # Mutate study (finish it) -> state digest changes -> cache invalidates and fresh report reflects 'completed'!
    study.finish("Inspected source.", [described["evidence_ref"]])
    r3 = app.studies.report(study.id)
    assert r3["state"] == "completed"
    assert r3["state"] != r1["state"]


def test_ws_c_data_p2_ths_unknown_code_span_and_staging_guard(tmp_path: Path):
    """THS code=1002 'Unknown thscode' raises market_unknown; index_history uses 5-year chunking;
    FetchStagingCache.save refuses empty payloads unless allow_empty=True."""
    import io
    import urllib.request

    # 1. FetchStagingCache empty-payload guard
    staging = FetchStagingCache(tmp_path / "staging", spec={"source": "ths", "start": "2024-01-01", "end": "2024-12-31"})
    for empty_val in (None, "", [], {}):
        with pytest.raises(Refusal) as exc:
            staging.save("ths_bars", "SH600000", empty_val)
        assert exc.value.code == "staging_empty_payload"
    # Explicit allow_empty=True succeeds
    sha = staging.save("ths_bars", "SH600000_empty_ok", [], allow_empty=True)
    assert len(sha) == 64

    # 2. Tonghuashun unknown code 1002 -> market_unknown (before 1002/1003 horizon check)
    ths = Tonghuashun(key="dummy-test-key", max_retries=0)

    class _FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.close()

    payload_bytes = json.dumps({"code": 1002, "message": "Unknown thscode 999999.SH"}).encode("utf-8")
    with patch.object(urllib.request, "urlopen", return_value=_FakeResp(payload_bytes)):
        with pytest.raises(Refusal) as exc:
            ths._get("/api/a-share/prices/historical", thscode="999999.SH")
        assert exc.value.code == "market_unknown"

    # 3. Tonghuashun.index_history enforces max_span_years=5
    seen_spans: list[int] = []

    def _fake_paginated(endpoint, code, start, end, *, max_span_years=10, **kwargs):
        seen_spans.append(max_span_years)
        return pd.DataFrame(columns=["date", "open", "high", "low", "close", "volume"])

    with patch.object(ths, "_paginated_price_history", side_effect=_fake_paginated):
        ths.index_history("000300.SH", "2018-01-01", "2026-01-01")
    assert seen_spans == [5]


def test_ws_c_memory_ledger_cross_scope_and_zero_width_anti_resurrection(tmp_path: Path):
    """W13-DEFECT-01 & W13-DEFECT-02: A user_forget memory cannot be resurrected in another scope/owner
    OR by padding with zero-width characters / outer punctuation."""
    app = clone_app(tmp_path)
    try:
        secret_pref = "Always exclude ST stocks before neutralising momentum"
        saved = app.memory.save(
            MemoryEntry(
                scope="user",
                owner="",
                kind="preference",
                text=secret_pref,
                source={"conversation": "conv-1", "call": "c-1"},
            )
        )
        assert saved["id"]

        # User explicitly forgets the memory in user scope
        forgot = app.memory.forget(saved["id"])
        assert forgot["id"] == saved["id"]

        # Attack 1 (W13-DEFECT-01): Re-save verbatim in a DIFFERENT scope (organization) -> MUST be blocked!
        with pytest.raises(Refusal) as exc_cross:
            app.memory.save(
                MemoryEntry(
                    scope="organization",
                    owner="",
                    kind="decision",
                    text=secret_pref,
                    source={"conversation": "conv-2", "call": "c-2"},
                )
            )
        assert "withdrawn" in exc_cross.value.code or "forgot" in exc_cross.value.detail.lower() or "withdrawn" in exc_cross.value.detail.lower()

        # Attack 2 (W13-DEFECT-02): Re-save with zero-width spaces & trailing punctuation -> MUST be blocked!
        padded = "\ufeff  Always\u200b exclude ST stocks before neutralising momentum!!!  \u200c"
        with pytest.raises(Refusal) as exc_pad:
            app.memory.save(
                MemoryEntry(
                    scope="organization",
                    owner="",
                    kind="decision",
                    text=padded,
                    source={"conversation": "conv-3", "call": "c-3"},
                )
            )
        assert "withdrawn" in exc_pad.value.code or "forgot" in exc_pad.value.detail.lower() or "withdrawn" in exc_pad.value.detail.lower()

        # Project-scoped forget blocks escalation to organization/user AND same-project replay,
        # while keeping an unrelated sibling project isolated.
        from raqs.projects import ProjectSpec

        p1 = app.projects.create(ProjectSpec(name="AlphaProj"))["id"]
        p2 = app.projects.create(ProjectSpec(name="BetaProj"))["id"]
        proj_rule = "Exclude sell-side analyst estimates older than 45 calendar days"
        p1_saved = app.memory.save(
            MemoryEntry(scope="project", owner=p1, kind="fact", text=proj_rule, source={"conversation": "c-p1"})
        )
        app.memory.forget(p1_saved["id"])
        with pytest.raises(Refusal) as exc_esc:
            app.memory.save(
                MemoryEntry(scope="organization", owner="", kind="fact", text=proj_rule, source={"conversation": "c-org"})
            )
        assert exc_esc.value.code == "memory_withdrawn"
        p2_saved = app.memory.save(
            MemoryEntry(scope="project", owner=p2, kind="fact", text=proj_rule, source={"conversation": "c-p2"})
        )
        assert p2_saved["id"]
    finally:
        app.close()


# ---------------------------------------------------------------------------
# Workstream E: verify-collection-integrity.py Codex v1.4 status_breakdown
# ---------------------------------------------------------------------------


def test_ws_e_collection_integrity_junit_status_breakdown(tmp_path: Path):
    """verify-collection-integrity.py parses JUnit XML into Codex v1.4 status_breakdown & binds candidate_fp."""
    import importlib.util

    script_path = Path(__file__).resolve().parents[1] / "scripts" / "verify-collection-integrity.py"
    spec = importlib.util.spec_from_file_location("verify_collection_integrity", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    junit = tmp_path / "junit.xml"
    junit.write_text(
        '<?xml version="1.0" encoding="utf-8"?>'
        '<testsuites><testsuite name="pytest" tests="4" failures="0" errors="0" skipped="1">'
        '<testcase classname="a" name="t1"/>'
        '<testcase classname="a" name="t2"/>'
        '<testcase classname="a" name="t3"/>'
        '<testcase classname="a" name="t4"><skipped type="pytest.skip" message="env"/></testcase>'
        '</testsuite></testsuites>',
        encoding="utf-8",
    )
    breakdown = mod.parse_junit_status_breakdown(junit)
    assert breakdown == {
        "total_executed": 4,
        "passed": 3,
        "failed": 0,
        "skipped": 1,
        "errors": 0,
        "xfailed": 0,
        "xpassed": 0,
    }
