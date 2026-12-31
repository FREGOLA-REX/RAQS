"""C4A Track 1A adversarial TDD tests: C4-TDD-Q-01, C4-TDD-Q-02, C4-TDD-Q-03."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.app import App
from raqs.audit import reconcile
from raqs.contracts import (
    Candidate,
    ExecutionSpec,
    Protocol,
    Refusal,
    Settings,
    TaskRequest,
    validate_execution,
)
from raqs.data import ingest_report, resample_dataset, simulated_intraday, simulated_research_market
from raqs.factors import forward_labels
from raqs.filing_alpha import extract_filing_from_resource, validate_temporal_policy
from raqs.subledgers import (
    BorrowableLongShortConfig,
    BorrowableLongShortLedger,
    BorrowAvailability,
    FuturesOverlayConfig,
    IndexFuturesOverlayLedger,
    reconcile_futures_overlay_ledger,
    reconcile_long_short_ledger,
)


def test_c4_tdd_q01_next_close_end_to_end_labels_and_audit_boundary(tmp_path: Path):
    """C4-TDD-Q-01: next_close aligns forward_labels, factor_evaluation, execution_universe boundary,
    and audit.reconcile opening_pool boundary strictly to close (residual < 1e-9)."""
    app = App(tmp_path / "raqs-q01", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261241, assets=8, days=80)
    # Introduce a deliberate large open/close gap so open-to-open and close-to-close labels diverge clearly.
    frame = frame.copy()
    frame["open"] = frame["open"] * np.where(frame.index % 2 == 0, 0.94, 1.06)
    frame["low"] = np.minimum(frame["low"], frame[["open", "close"]].min(axis=1))
    frame["high"] = np.maximum(frame["high"], frame[["open", "close"]].max(axis=1))

    # Give market_cap an afternoon timestamp (15:00+08:00) so open boundary vs close boundary disagree by 1 session!
    attrs_df = attrs.copy()
    mc_mask = attrs_df["field"] == "market_cap"
    attrs_df.loc[mc_mask, "effective_at"] = attrs_df.loc[mc_mask, "effective_at"].str.replace("00:00:00", "15:00:00")
    attrs_df.loc[mc_mask, "available_at"] = attrs_df.loc[mc_mask, "available_at"].str.replace("00:00:00", "15:00:00")

    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_source)
    dates = meta["dates"]

    # 1) forward_labels with price_field="close" matches exact close[t+h+1]/close[t+1] - 1.
    lbl_close = forward_labels(frame, 3, price_field="close")
    lbl_open = forward_labels(frame, 3, price_field="open")
    closes = frame.pivot(index="date", columns="instrument", values="close")
    expected_close = closes.shift(-4) / closes.shift(-1) - 1
    first_inst = meta["instruments"][0]
    got = float(lbl_close.loc[(first_inst, pd.Timestamp(dates[10]))])
    exp = float(expected_close.loc[dates[10], first_inst])
    assert abs(got - exp) < 1e-12
    assert abs(got - float(lbl_open.loc[(first_inst, pd.Timestamp(dates[10]))])) > 1e-4

    # 2) Full next_close backtest with portfolio constraint (invokes audit.py:477 opening_pool!)
    from raqs.contracts import PortfolioConstraints, PortfolioSpec

    protocol = Protocol(
        search_start=dates[20],
        search_end=dates[55],
        accept_start=dates[56],
        accept_end=dates[-1],
        train_end=dates[19],
        horizon=3,
        execution=ExecutionSpec(price="next_close", price_slippage_bps=0.0),
        portfolio_constraints=PortfolioConstraints(max_investment=1.0),
    )
    cand = Candidate(
        name="NextCloseAlign",
        expression="$close/Ref($close,5)-1",
        top_k=3,
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="mean_variance", expected_return_scale=0.001, risk_window=15, min_observations=10),
    )
    req = TaskRequest(objective="Next close alignment", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    run = app.engine.run(sid, meta["id"], protocol, cand, split="search")
    receipt = app.store.artifact(run["artifact_id"], task_id=sid)

    # Factor evaluation must declare close labels and panel labels must match close-to-close (< 1e-9)!
    assert "close" in receipt["factor_evaluation"]["label"]
    panel_sample = [r for r in receipt["factors"]["panel"] if r["label"] is not None][:20]
    assert panel_sample
    for row in panel_sample:
        exp_lbl = float(expected_close.loc[row["date"], row["instrument"]])
        assert abs(float(row["label"]) - exp_lbl) < 1e-9

    # execution_universe information_boundary must reflect close (15:00+08:00 == 07:00+00:00 UTC), NOT open (01:30+00:00)!
    assert receipt["execution_universe"]
    assert all("T07:00:00+00:00" in u["information_boundary"] for u in receipt["execution_universe"])

    # Independent audit must pass with portfolio_constraint_receipt_matches=True!
    aud = reconcile(receipt, app.datasets)
    assert aud["checks"]["portfolio_constraint_receipt_matches"] is True, aud["checks"]
    assert aud["numeric_checks_passed"] is True, {k: v for k, v in aud["checks"].items() if v is False}


def test_c4_tdd_q02_unwired_modes_refused_subledger_http_and_filing_alpha(tmp_path: Path):
    """C4-TDD-Q-02:
    1) validate_execution refuses unwired account_mode='long_short_borrow' and overlay_spec;
    2) Subledgers use piecewise A-share sell_tax_rate (10 bps pre-2023-08-28, 5 bps post-2023-08-28),
       reconciler checks borrow fees against independently replayed short_pos, and HTTP endpoint passes pit_borrow_by_date;
    3) filing_alpha reads search_hits['matches'] (>0 hits) and never fakes llm_semantic_used=True."""
    # 1) Unwired account_mode / overlay_spec hard refused
    p_ls = Protocol(
        search_start="2024-01-02",
        search_end="2024-03-01",
        accept_start="2024-03-04",
        accept_end="2024-04-01",
        account_mode="long_short_borrow",
    )
    with pytest.raises(Refusal) as exc_ls:
        validate_execution(None, p_ls)
    assert exc_ls.value.code == "execution_account_mode"

    p_ov = Protocol(
        search_start="2024-01-02",
        search_end="2024-03-01",
        accept_start="2024-03-04",
        accept_end="2024-04-01",
        overlay_spec={"kind": "index_futures", "product": "IC"},
    )
    with pytest.raises(Refusal) as exc_ov:
        validate_execution(None, p_ov)
    assert exc_ov.value.code == "execution_overlay"

    # 2a) Piecewise statutory stamp duty across 2023-08-28 in both subledgers
    ls_ledger = BorrowableLongShortLedger(config=BorrowableLongShortConfig(sell_tax="a_share"))
    pit_pre = {"A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.08)}
    pit_post = {"A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.08)}
    ls_ledger.step_day(
        date="2023-08-25",
        open_prices={"A": 100.0},
        close_prices={"A": 100.0},
        pit_borrow=pit_pre,
        orders=[{"instrument": "A", "action": "short_sell", "quantity": 1000}],
    )
    ls_ledger.step_day(
        date="2023-08-28",
        open_prices={"A": 100.0},
        close_prices={"A": 100.0},
        pit_borrow=pit_post,
        orders=[{"instrument": "A", "action": "short_sell", "quantity": 1000}],
    )
    assert ls_ledger.fills[0]["sell_tax"] == pytest.approx(100_000.0 * 10.0 / 1e4, abs=1e-9)
    assert ls_ledger.fills[1]["sell_tax"] == pytest.approx(100_000.0 * 5.0 / 1e4, abs=1e-9)

    receipt = ls_ledger.receipt()
    rec_ok = reconcile_long_short_ledger(
        receipt,
        pit_borrow_by_date={"2023-08-25": pit_pre, "2023-08-28": pit_post},
    )
    assert rec_ok["passed"] is True

    # 2b) Tampered/dropped borrow_fee_event must be caught by independent short_pos replay!
    tampered_bf = {**receipt, "borrow_fee_events": receipt["borrow_fee_events"][:1]}
    rec_missing_bf = reconcile_long_short_ledger(
        tampered_bf,
        pit_borrow_by_date={"2023-08-25": pit_pre, "2023-08-28": pit_post},
    )
    assert rec_missing_bf["passed"] is False
    assert any(v["violation"] == "missing_borrow_fee_event" for v in rec_missing_bf["violations"])

    # 2c) HTTP /v1/subledgers/reconcile must forward pit_borrow_by_date (so non-borrowable short is caught!)
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    app = App(tmp_path / "raqs-q02-http", Settings())
    client = TestClient(create_service(app.store.root, Settings()))
    resp = client.post(
        "/v1/subledgers/reconcile",
        json={
            "kind": "borrowable_long_short",
            "receipt": receipt,
            "pit_borrow_by_date": {
                "2023-08-25": {"A": {"borrowable": False, "max_borrow_shares": 0, "annual_borrow_rate": 0.08}},
                "2023-08-28": {"A": {"borrowable": True, "max_borrow_shares": 5000, "annual_borrow_rate": 0.08}},
            },
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["passed"] is False
    assert any(v["violation"] == "shorted_non_borrowable" for v in body["violations"])

    # 2d) IndexFuturesOverlayLedger also applies piecewise A-share stamp duty on equity sells across 2023-08-28
    ov_ledger = IndexFuturesOverlayLedger(config=FuturesOverlayConfig(equity_sell_tax="a_share"))
    ov_ledger.step_day(
        date="2023-08-24",
        equity_open={"EQ1": 100.0},
        equity_close={"EQ1": 100.0},
        futures_open={},
        futures_settle={},
        equity_orders=[{"instrument": "EQ1", "side": "buy", "quantity": 2000}],
    )
    ov_ledger.step_day(
        date="2023-08-25",
        equity_open={"EQ1": 100.0},
        equity_close={"EQ1": 100.0},
        futures_open={},
        futures_settle={},
        equity_orders=[{"instrument": "EQ1", "side": "sell", "quantity": 1000}],
    )
    ov_ledger.step_day(
        date="2023-08-28",
        equity_open={"EQ1": 100.0},
        equity_close={"EQ1": 100.0},
        futures_open={},
        futures_settle={},
        equity_orders=[{"instrument": "EQ1", "side": "sell", "quantity": 1000}],
    )
    sells = [f for f in ov_ledger.equity_fills if f["side"] == "sell"]
    assert sells[0]["sell_tax"] == pytest.approx(100_000.0 * 10.0 / 1e4, abs=1e-9)
    assert sells[1]["sell_tax"] == pytest.approx(100_000.0 * 5.0 / 1e4, abs=1e-9)
    assert reconcile_futures_overlay_ledger(ov_ledger.receipt())["passed"] is True

    # 3) filing_alpha reads search_hits['matches'] (>0) and never falsely claims llm_semantic_used=True
    policy = validate_temporal_policy(
        "llm_semantic",
        available_timestamps=("2026-04-30T01:00:00+00:00",),
        window_start="2026-01-02",
        window_end="2026-06-30",
        model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        region="cn",
    )
    assert policy["llm_semantic_allowed"] is True
    assert policy["llm_semantic_used"] is False

    md_path = tmp_path / "filing_q02.md"
    md_path.write_text(
        "# 2024年第一季度报告\n单位：元\n\n| 项目 | 本报告期 |\n|---|---|\n| 营业收入 | 1,250,000,000.00 |\n| 归母净利润 | 180,000,000.00 |\n",
        encoding="utf-8",
    )
    ingest_report(app.store, md_path, resource_id="res-q02-filing")
    extracted = extract_filing_from_resource(
        app,
        resource_id="res-q02-filing",
        instrument="SIM0000",
        fiscal_period="2024Q1",
        report_type="original",
        revision_id="rev-q02-1",
        announced_at="2024-04-29T10:00:00+08:00",
        effective_at="2024-03-31T00:00:00+08:00",
        trading_dates=["2024-04-29", "2024-04-30"],
    )
    assert extracted["search_hit_count"] > 0


def test_c4_tdd_q03_two_hop_and_resampled_lineage_cache_cascade_invalidation(tmp_path: Path):
    """C4-TDD-Q-03:
    1) 2-hop derived dataset (A -> B -> C) traverses manifest.json (not metadata.json), binds A's metadata,
       and Datasets.revoke_cache(A) cascades to invalidate C (cached=False);
    2) Resampled intraday dataset uses unified derived.from lineage so Datasets.revoke_cache(A) invalidates it too."""
    app = App(tmp_path / "raqs-q03", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261243, assets=6, days=80)
    a_meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    b_meta = app.datasets.register(
        frame,
        {**source, "derived": {"from": a_meta["id"], "field": "hop1", "description": "hop1"}},
        attributes=attrs,
        attributes_source=attrs_source,
    )
    c_meta = app.datasets.register(
        frame,
        {**source, "derived": {"from": b_meta["id"], "field": "hop2", "description": "hop2"}},
        attributes=attrs,
        attributes_source=attrs_source,
    )
    dates = c_meta["dates"]
    protocol = Protocol(
        search_start=dates[20],
        search_end=dates[55],
        accept_start=dates[56],
        accept_end=dates[-1],
        train_end=dates[19],
    )
    cand = Candidate(name="Hop2Alpha", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    req = TaskRequest(objective="Two hop lineage", dataset=c_meta["id"], protocol=protocol, auto_fields=[])

    # Warm C cache
    s1 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s1, {"engine": "test"})
    a1 = app.store.artifact(app.engine.run(s1, c_meta["id"], protocol, cand)["artifact_id"], task_id=s1)
    assert a1["telemetry"]["provider_cache_hit"] is False
    # Ancestor A MUST appear in lineage_revocation_epochs (proving manifest.json traversal did not stop at hop 1!)
    assert a_meta["id"] in a1["telemetry"]["lineage_revocation_epochs"]

    s2 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s2, {"engine": "test"})
    a2 = app.store.artifact(app.engine.run(s2, c_meta["id"], protocol, cand)["artifact_id"], task_id=s2)
    assert a2["telemetry"]["provider_cache_hit"] is True
    assert a2["telemetry"]["feature_cache_hit"] is True

    # Revoke root A through Datasets.revoke_cache -> MUST cascade to C!
    rev = app.datasets.revoke_cache(a_meta["id"])
    assert rev["purged_providers"] >= 1
    assert rev["purged_features"] >= 1

    s3 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s3, {"engine": "test"})
    a3 = app.store.artifact(app.engine.run(s3, c_meta["id"], protocol, cand)["artifact_id"], task_id=s3)
    assert a3["telemetry"]["provider_cache_hit"] is False
    assert a3["telemetry"]["feature_cache_hit"] is False
    assert a3["telemetry"]["provider_cache_key"] != a1["telemetry"]["provider_cache_key"]

    # 2) Resampled intraday dataset shares unified derived.from lineage & exposure family
    i_frame, i_source = simulated_intraday(20261243, assets=4, days=4, minutes=5)
    orig_i = app.datasets.register(i_frame, i_source)
    res_i = resample_dataset(app.datasets, orig_i["id"], 15)
    assert res_i["source"].get("derived", {}).get("from") == orig_i["id"]
    assert res_i["id"] in app.datasets.exposure(orig_i["id"])
    assert len(app.datasets.frame(res_i["id"])) < len(app.datasets.frame(orig_i["id"]))
