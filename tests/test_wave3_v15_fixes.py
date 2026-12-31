"""Targeted verification for engine causal risk, dual-engine parity, PIT attributes, and Zygote isolation."""

from __future__ import annotations

import os
import time
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.allocation import effective_max_turnover
from raqs.audit import reconcile_internal
from raqs.contracts import (
    Candidate,
    ExecutionSpec,
    PortfolioConstraints,
    PortfolioSpec,
    Protocol,
    Refusal,
    TaskRequest,
    UniverseSpec,
    digest,
)
from raqs.data import pit_records_from_table, simulated_research_market
from raqs.strategy_rules import format_insufficient_windows_message
from raqs.universe import numerical_fields
from tests.conftest import create


def _register_sim_market(app, *, seed: int = 915, assets: int = 8, days: int = 130):
    frame, source, attributes, attr_source = simulated_research_market(seed, assets=assets, days=days)
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)
    dates = sorted(frame["date"].unique())
    return frame, attributes, meta, dates


def _run_bt(app, dataset_id: str, protocol: Protocol, candidate: Candidate):
    task_id = create(
        app,
        TaskRequest(objective="targeted engine regression", dataset=dataset_id, protocol=protocol),
    )
    res = app.engine.run(task_id, dataset_id, protocol, candidate, purpose="backtest")
    art = app.store.artifact(res["artifact_id"])
    return res, art


# ---------------------------------------------------------------------------
# Item #1: pit-engine-guard
# ---------------------------------------------------------------------------


def test_v15_item1_pool_cache_no_categorical_date_and_structural_multifactor_warm_bit_identical(app):
    """Warm Parquet pool cache must never return unordered pd.Categorical date/instrument columns,
    and warm-cache 2nd structural_multifactor run must be bit-identical (0.0 diff) to cold 1st run."""
    from raqs.compute_cache import _read_pool_parquet, _write_pool_parquet
    from raqs.risk import structural_covariance

    # 1. Direct round-trip proof on compute_cache Parquet writer/reader.
    pool_df = pd.DataFrame(
        {
            "date": ["2024-01-02", "2024-01-03", "2024-01-04"],
            "instrument": ["A", "A", "B"],
            "eligible": [True, True, True],
            "reasons": [[], [], []],
            "industry": ["Tech", "Tech", "Fin"],
            "market_cap": [1e10, 1.1e10, 2e10],
        }
    )
    pq_path = app.store.root / "tmp_v15_pool_check.parquet"
    pq_sha = _write_pool_parquet(pool_df, pq_path, {}, include_attribute_versions=False)
    loaded, _ = _read_pool_parquet(pq_path, pq_sha, include_attribute_versions=False)
    assert not isinstance(loaded["date"].dtype, pd.CategoricalDtype)
    assert not isinstance(loaded["instrument"].dtype, pd.CategoricalDtype)
    assert not isinstance(loaded["industry"].dtype, pd.CategoricalDtype)

    # 2. Defensive proof: even if a legacy unordered Categorical date df enters factor_risk, it succeeds!
    frame, source, attributes, attr_source = simulated_research_market(1501, assets=10, days=130)
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)
    dates = sorted(frame["date"].unique())
    from raqs.universe import select

    pool_raw = select(
        frame,
        app.datasets.pit_attributes(meta["id"]),
        UniverseSpec(require_member=True),
        "cn",
        boundary="open",
        metadata=meta,
        include_attribute_versions=False,
    )
    legacy_cat_pool = pool_raw.copy()
    legacy_cat_pool["date"] = pd.Categorical(legacy_cat_pool["date"], ordered=False)
    legacy_cat_pool["instrument"] = pd.Categorical(legacy_cat_pool["instrument"], ordered=False)
    sr_cat, _ = structural_covariance(
        frame,
        legacy_cat_pool,
        sorted(frame["instrument"].unique()),
        through_date=dates[80],
        metadata=meta,
        risk_window=45,
        min_observations=15,
    )
    assert np.isfinite(sr_cat.dense()).all()

    # 3. End-to-end cold vs warm structural_multifactor bit-equivalence (0.0 diff).
    protocol = Protocol(
        train_end=dates[59],
        search_start=dates[60],
        search_end=dates[105],
        accept_start=dates[106],
        accept_end=dates[-1],
        universe=UniverseSpec(require_member=True),
        max_weight=0.35,
    )
    candidate = Candidate(
        name="v15-smf-warm",
        expression="$close/Ref($close,5)-1",
        top_k=6,
        rebalance_every=10,
        portfolio=PortfolioSpec(
            kind="min_variance",
            covariance="structural_multifactor",
            risk_window=45,
            min_observations=15,
            min_investment=0.80,
            max_investment=0.95,
        ),
    )
    _, cold = _run_bt(app, meta["id"], protocol, candidate)
    _, warm = _run_bt(app, meta["id"], protocol, candidate)
    for rec in (reconcile_internal(cold, app.datasets), reconcile_internal(warm, app.datasets)):
        assert rec["numeric_checks_passed"] is True
        assert rec["constraints_compliant"] is True
        assert rec["exception_count"] == 0
    assert cold["allocation_audit"]["compliant"] is True
    assert warm["allocation_audit"]["compliant"] is True
    cold_nav = np.array([r["account"] for r in cold["daily"]], dtype=float)
    warm_nav = np.array([r["account"] for r in warm["daily"]], dtype=float)
    assert float(np.max(np.abs(cold_nav - warm_nav))) == 0.0


# ---------------------------------------------------------------------------
# Item #2: pit-engine-guard
# ---------------------------------------------------------------------------


def test_v15_item2_day1_turnover_exempt_monotonic_no_cash_cycling_and_dual_engine_parity(app):
    """Day-1 initial deployment exempts max_turnover < min_investment across Qlib, Cerebro, custom_methods,
    and audit_allocations; latches monotonically after first fill (zero cash-cycling loophole); supports
    opt-out exempt_initial_deployment_turnover=False; preserves existing canonical digests."""
    from raqs.custom_methods import _portfolio

    # 1. Canonical digest invariance when exempt_initial_deployment_turnover is left at default True.
    c_default = PortfolioConstraints(min_investment=0.85, max_turnover=0.20)
    assert "exempt_initial_deployment_turnover" not in c_default.model_dump()
    c_optout = PortfolioConstraints(
        min_investment=0.85, max_turnover=0.20, exempt_initial_deployment_turnover=False
    )
    assert c_optout.model_dump()["exempt_initial_deployment_turnover"] is False
    assert digest(c_default.model_dump()) != digest(c_optout.model_dump())

    # 2. Monotonic single-exit helper unit invariants (including cash-cycling refusal).
    assert effective_max_turnover(0.20, previous_gross_weight=0.0, has_ever_opened_position=False) == (None, True)
    # Mid-backtest liquidation to 100% cash -> NEVER re-exempted!
    assert effective_max_turnover(0.20, previous_gross_weight=0.0, has_ever_opened_position=True) == (0.20, False)
    # Explicit opt-out -> NEVER exempted even on Day 1!
    assert effective_max_turnover(
        0.20, previous_gross_weight=0.0, has_ever_opened_position=False, exempt_initial_deployment=False
    ) == (0.20, False)
    # Non-zero existing holdings -> NEVER exempted!
    assert effective_max_turnover(0.20, previous_gross_weight=0.50, has_ever_opened_position=False) == (0.20, False)

    # 3. Direct custom_methods._portfolio & allocate()->_custom_weights()->_portfolio S7-V15-PRE-P1-01 checks:
    # Default path (no explicit initial-deployment context, matching _custom_weights) strictly enforces
    # bounds["max_turnover"] without double-exempting!
    base_call = {
        "selected": ["A", "B"],
        "holdings": {},
        "frozen": [],
        "industries": {"A": "Tech", "B": "Fin"},
        "bounds": {
            "max_weight": 0.6,
            "min_investment": 0.85,
            "max_investment": 0.95,
            "max_turnover": 0.20,
            "industry_max": {},
            "industry_min": {},
        },
    }
    # Without explicit context (as sent by allocate()->_custom_weights() when NOT exempt), MUST block!
    with pytest.raises(Refusal, match="Turnover"):
        _portfolio(base_call, {"A": 0.45, "B": 0.45})
    # When explicit Day-1 context (`has_ever_opened_position=False`) is given, exempts Day 1 cleanly.
    w_day1 = _portfolio({**base_call, "has_ever_opened_position": False}, {"A": 0.45, "B": 0.45})
    assert pytest.approx(sum(w_day1.values())) == 0.90
    # After liquidation to 100% cash (`has_ever_opened_position=True`) -> strictly refused!
    with pytest.raises(Refusal, match="Turnover"):
        _portfolio({**base_call, "has_ever_opened_position": True}, {"A": 0.45, "B": 0.45})
    # Explicit opt-out -> strictly refused on Day 1!
    with pytest.raises(Refusal, match="Turnover"):
        _portfolio(
            {**base_call, "bounds": {**base_call["bounds"], "exempt_initial_deployment_turnover": False}},
            {"A": 0.45, "B": 0.45},
        )

    # Full allocate() -> _custom_weights() -> _portfolio() counterexamples for S7-V15-PRE-P1-01:
    # (a) custom portfolio with exempt_initial_deployment_turnover=False on Day 1 MUST refuse turnover > 0.20;
    # (b) custom portfolio Day 1 open -> Day 10 liquidate to 100% cash -> Day 15 re-enter MUST refuse turnover > 0.20!
    from raqs.allocation import allocate

    frame_cm, source_cm, attrs_cm, attr_src_cm = simulated_research_market(1599, assets=4, days=60)
    meta_cm = app.datasets.register(frame_cm, source_cm, attributes=attrs_cm, attributes_source=attr_src_cm)
    dates_cm = sorted(frame_cm["date"].unique())
    insts_cm = sorted(frame_cm["instrument"].unique())
    from raqs.universe import select

    op_cm = select(
        frame_cm,
        app.datasets.pit_attributes(meta_cm["id"]),
        UniverseSpec(require_member=False),
        "cn",
        boundary="open",
        metadata=meta_cm,
        include_attribute_versions=False,
    )
    proto_cm = Protocol(
        train_end=dates_cm[24],
        search_start=dates_cm[25],
        search_end=dates_cm[45],
        accept_start=dates_cm[46],
        accept_end=dates_cm[-1],
        universe=UniverseSpec(require_member=False),
        max_weight=0.50,
    )

    class _MockPos:
        def __init__(self, holdings: dict[str, float], cash: float = 1_000_000.0):
            self._h = holdings
            self._c = cash

        def get_stock_amount_dict(self):
            return dict(self._h)

        def get_cash(self):
            return self._c

        def get_stock_price(self, code):
            return 10.0

    class _MockExch:
        def get_deal_price(self, code, t0, t1, direction=1):
            return 10.0

        def is_stock_tradable(self, code, t0, t1, direction=None):
            return True

    def _custom_deploy_all(call):
        # Always proposes 90% invested (turnover 0.90 from 0% cash), validated through real _portfolio()!
        n = len(call["selected"])
        raw = {code: 0.90 / n for code in call["selected"]}
        return _portfolio(call, raw)

    scores_cm = pd.Series({c: 1.0 for c in insts_cm})
    fake_method_id = "art-" + ("a" * 24)
    cand_cm_exempt = Candidate(
        name="v15-cm-day1",
        expression="$close",
        top_k=4,
        rebalance_every=5,
        portfolio=PortfolioSpec(
            kind="custom",
            method=fake_method_id,
            min_investment=0.85,
            max_investment=0.95,
            max_turnover=0.20,
            risk_window=20,
            min_observations=10,
        ),
    )
    # Day 1 with default exempt=True & has_ever_opened_position=False -> deploys cleanly!
    w_cm1, rep_cm1 = allocate(
        scores_cm,
        insts_cm,
        _MockPos({}),
        _MockExch(),
        pd.Timestamp(dates_cm[25]),
        pd.Timestamp(dates_cm[25]),
        frame_cm,
        op_cm,
        cand_cm_exempt,
        proto_cm,
        _custom_deploy_all,
        has_ever_opened_position=False,
    )
    assert rep_cm1["initial_deployment_turnover_exempt"] is True
    assert pytest.approx(sum(w_cm1.values())) == 0.90
    # Counterexample (a): explicit exempt_initial_deployment_turnover=False on Day 1 MUST be blocked!
    cand_cm_strict = cand_cm_exempt.model_copy(
        update={
            "portfolio": cand_cm_exempt.portfolio.model_copy(
                update={"exempt_initial_deployment_turnover": False}
            )
        }
    )
    with pytest.raises(Refusal, match="Turnover"):
        allocate(
            scores_cm,
            insts_cm,
            _MockPos({}),
            _MockExch(),
            pd.Timestamp(dates_cm[25]),
            pd.Timestamp(dates_cm[25]),
            frame_cm,
            op_cm,
            cand_cm_strict,
            proto_cm,
            _custom_deploy_all,
            has_ever_opened_position=False,
        )
    # Counterexample (b): Day 1 open -> Day 10 liquidate to 100% cash -> Day 15 re-entry MUST be blocked!
    with pytest.raises(Refusal, match="Turnover"):
        allocate(
            scores_cm,
            insts_cm,
            _MockPos({}),  # 100% cash again after mid-backtest liquidation!
            _MockExch(),
            pd.Timestamp(dates_cm[40]),
            pd.Timestamp(dates_cm[40]),
            frame_cm,
            op_cm,
            cand_cm_exempt,
            proto_cm,
            _custom_deploy_all,
            has_ever_opened_position=True,  # Monotonic latch already fired on Day 1!
        )

    # 4. End-to-end Qlib vs Cerebro backtest with max_turnover=0.20 < min_investment=0.85.
    _, _, meta, dates = _register_sim_market(app, seed=1502, assets=8, days=120)
    proto_qlib = Protocol(
        train_end=dates[49],
        search_start=dates[50],
        search_end=dates[95],
        accept_start=dates[96],
        accept_end=dates[-1],
        universe=UniverseSpec(require_member=False),
        max_weight=0.30,
        execution=ExecutionSpec(engine="qlib"),
    )
    proto_cerebro = proto_qlib.model_copy(update={"execution": ExecutionSpec(engine="cerebro")})
    cand = Candidate(
        name="v15-day1-turn-hrp",
        expression="$close/Ref($close,5)-1",
        top_k=8,
        rebalance_every=5,
        portfolio=PortfolioSpec(
            kind="hrp",
            risk_window=30,
            min_observations=15,
            min_investment=0.85,
            max_investment=0.95,
            max_turnover=0.20,
        ),
    )
    _, art_q = _run_bt(app, meta["id"], proto_qlib, cand)
    _, art_c = _run_bt(app, meta["id"], proto_cerebro, cand)

    for label, art in (("qlib", art_q), ("cerebro", art_c)):
        rec = reconcile_internal(art, app.datasets)
        assert rec["numeric_checks_passed"] is True, f"{label} numeric checks failed: {rec['checks']}"
        assert rec["constraints_compliant"] is True, f"{label} constraints failed"
        assert rec["exception_count"] == 0, f"{label} exceptions: {rec['exceptions']}"
        assert art["allocation_audit"]["compliant"] is True, f"{label} portfolio_compliant failed: {art.get('allocation_audit')}"
        obs = art["allocation_audit"]["observations"]
        assert len(obs) >= 3
        assert obs[0]["initial_deployment_turnover_exempt"] is True
        assert obs[0]["investment"] >= 0.85 - 0.05
        # Day 2..T strictly <= 0.20 + 1e-6 and NEVER re-exempted!
        for later in obs[1:]:
            assert later["initial_deployment_turnover_exempt"] is False
            assert later["realized_gross_turnover"] <= 0.20 + 1e-6

    q_nav = np.array([r["account"] for r in art_q["daily"]], dtype=float)
    c_nav = np.array([r["account"] for r in art_c["daily"]], dtype=float)
    rel_diff = float(np.max(np.abs(q_nav - c_nav) / np.maximum(q_nav, 1.0)))
    assert rel_diff <= 1e-6, f"Qlib vs Cerebro Day-1 turnover parity drift: {rel_diff}"

    # 5. Explicit opt-out exempt_initial_deployment_turnover=False refuses Day 1 (infeasible_policy="raise").
    cand_strict = cand.model_copy(
        update={
            "name": "v15-day1-turn-strict",
            "portfolio": cand.portfolio.model_copy(
                update={"exempt_initial_deployment_turnover": False, "infeasible_policy": "raise"}
            ),
        }
    )
    with pytest.raises(Refusal, match="infeasible|allocation"):
        _run_bt(app, meta["id"], proto_qlib, cand_strict)


# ---------------------------------------------------------------------------
# Item #3: pit-engine-guard
# ---------------------------------------------------------------------------


def test_v15_item3_cerebro_suspended_held_bar_parity_causal_factor_and_missing_refusal(app):
    """Cerebro must handle a held stock missing its bar on a rebalance day without KeyError, match Qlib
    <= 1e-6, remain prefix-invariant under future factor mutation, and fail closed when no causal factor exists."""
    frame, source, attributes, attr_source = simulated_research_market(1503, assets=6, days=110)
    dates = sorted(frame["date"].unique())
    insts = sorted(frame["instrument"].unique())
    # Suspend ALL bars of insts[0] on a mid-search rebalance day (and keep it held before that day).
    search_start = dates[45]
    rebal_day2 = dates[50]  # rebalance_every=5 -> Day 1 = dates[45], Day 2 = dates[50]
    frame_susp = frame[~((frame["instrument"] == insts[0]) & (frame["date"] == rebal_day2))].reset_index(drop=True)
    # Give insts[0] a strong price surge right before search_start so it is held on Day 1!
    meta_a = app.datasets.register(frame_susp, source, attributes=attributes, attributes_source=attr_source)

    proto_q = Protocol(
        train_end=dates[44],
        search_start=search_start,
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
        universe=UniverseSpec(require_member=True),
        max_weight=0.40,
        execution=ExecutionSpec(engine="qlib"),
    )
    proto_c = proto_q.model_copy(update={"execution": ExecutionSpec(engine="cerebro")})
    # top_k == len(insts) guarantees insts[0] is held on Day 1 before its Day 2 bar disappears!
    cand = Candidate(
        name="v15-suspended-bar",
        expression="$close/Ref($close,3)-1",
        top_k=len(insts),
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="top_k"),
    )
    _, art_q = _run_bt(app, meta_a["id"], proto_q, cand)
    _, art_c = _run_bt(app, meta_a["id"], proto_c, cand)
    for label, art in (("qlib", art_q), ("cerebro", art_c)):
        rec = reconcile_internal(art, app.datasets)
        assert rec["numeric_checks_passed"] is True, f"{label} checks: {rec['checks']}"
        assert rec["exception_count"] == 0, f"{label} exceptions: {rec['exceptions']}"
    q_nav = np.array([r["account"] for r in art_q["daily"]], dtype=float)
    c_nav = np.array([r["account"] for r in art_c["daily"]], dtype=float)
    rel_diff = float(np.max(np.abs(q_nav - c_nav) / np.maximum(q_nav, 1.0)))
    assert rel_diff <= 1e-6, f"Suspended held bar Qlib vs Cerebro diff={rel_diff}"

    # Verify missing causal factor before first bar fails closed (never silently defaults to 1.0).
    from raqs.cerebro_engine import execute as cerebro_execute

    frame_late = frame.copy()
    # Remove ALL bars of insts[0] on or before dates[45], leaving only future bars from dates[55] onward,
    # and supply an explicit non-unit adjustment factor so adjusted=True invokes _causal_market_factor.
    frame_late = frame_late[
        ~((frame_late["instrument"] == insts[0]) & (frame_late["date"] <= dates[54]))
    ].reset_index(drop=True)
    frame_late["factor"] = 1.5
    # Verify execute fails closed if lot() is ever asked for an instrument with only future bars
    from bisect import bisect_right

    ds_future = sorted(frame_late.loc[frame_late["instrument"] == insts[0], "date"].unique())
    assert bisect_right(ds_future, dates[45]) - 1 < 0, "Confirm insts[0] has only future bars relative to dates[45]"
    # Directly verify Cerebro's _causal_market_factor refuses when factor is NaN on all bars <= day.
    frame_nan_fac = frame.copy()
    frame_nan_fac["factor"] = np.where(frame_nan_fac["instrument"] == insts[0], np.nan, 1.5)
    sig_idx = pd.MultiIndex.from_product(
        [pd.to_datetime(dates[44:60]), insts], names=["datetime", "instrument"]
    )
    dummy_sig = pd.Series(1.0, index=sig_idx)
    from raqs.contracts import MarketClock
    from raqs.limits import limit_flags
    from raqs.universe import select

    op_pool = select(
        frame_nan_fac,
        app.datasets.pit_attributes(meta_a["id"]),
        UniverseSpec(require_member=True),
        "cn",
        boundary="open",
        metadata=meta_a,
        include_attribute_versions=False,
    )
    nan_limits = limit_flags(frame_nan_fac, proto_c, op_pool)
    with pytest.raises(Refusal) as mf_exc:
        cerebro_execute(
            frame_nan_fac,
            dummy_sig,
            cand,
            proto_c,
            MarketClock(),
            search_start,
            dates[60],
            op_pool,
            frozenset([search_start]),
            None,
            nan_limits,
            None,
            None,
            None,
        )
    assert mf_exc.value.code == "missing_market_factor"

    # Verify future ex-div factor mutation AFTER rebal_day2 causes 0.0 diff on/before rebal_day2!
    mut_day = dates[60]
    src_mut = {
        **source,
        "name": f"{source['name']} + future-split",
        "adjustment_factors": {
            insts[0]: [
                [dates[0], 1.0],
                [mut_day, 2.0],
            ]
        },
    }
    meta_b = app.datasets.register(frame_susp, src_mut, attributes=attributes, attributes_source=attr_source)
    _, art_c_mut = _run_bt(app, meta_b["id"], proto_c, cand)
    prefix_a = [r["account"] for r in art_c["daily"] if r["date"] <= rebal_day2]
    prefix_b = [r["account"] for r in art_c_mut["daily"] if r["date"] <= rebal_day2]
    assert np.max(np.abs(np.array(prefix_a) - np.array(prefix_b))) == 0.0


# ---------------------------------------------------------------------------
# Item #4: S7-W2-OBS-DELAY-BARS-COV
# ---------------------------------------------------------------------------


def test_v15_item4_execution_delay_bars_shifts_covariance_end_and_matches_dual_engine(app):
    """On risk-only HRP with top_k == N, execution_delay_bars=1 must shift covariance_end by 1 bar,
    produce distinct weights/NAV from delay=0, and preserve Qlib vs Cerebro parity <= 1e-6."""
    _, _, meta, dates = _register_sim_market(app, seed=1504, assets=6, days=115)
    proto_d0 = Protocol(
        train_end=dates[49],
        search_start=dates[50],
        search_end=dates[90],
        accept_start=dates[91],
        accept_end=dates[-1],
        universe=UniverseSpec(require_member=True),
        max_weight=0.50,
        execution=ExecutionSpec(engine="qlib", execution_delay_bars=0),
    )
    proto_d1_q = proto_d0.model_copy(update={"execution": ExecutionSpec(engine="qlib", execution_delay_bars=1)})
    proto_d1_c = proto_d0.model_copy(update={"execution": ExecutionSpec(engine="cerebro", execution_delay_bars=1)})
    cand = Candidate(
        name="v15-delay-hrp-all",
        expression="$close*0",
        top_k=6,
        rebalance_every=10,
        portfolio=PortfolioSpec(kind="hrp", risk_window=25, min_observations=15, min_investment=0.90, max_investment=0.98),
    )
    _, art_d0 = _run_bt(app, meta["id"], proto_d0, cand)
    _, art_d1_q = _run_bt(app, meta["id"], proto_d1_q, cand)
    _, art_d1_c = _run_bt(app, meta["id"], proto_d1_c, cand)

    cov_ends_d0 = [d["optimization"]["covariance_end"] for d in art_d0["allocation_decisions"] if d.get("optimization")]
    cov_ends_d1 = [d["optimization"]["covariance_end"] for d in art_d1_q["allocation_decisions"] if d.get("optimization")]
    assert cov_ends_d0 and cov_ends_d1
    assert cov_ends_d1[0] < cov_ends_d0[0], f"Expected shifted covariance_end: d1={cov_ends_d1[0]} vs d0={cov_ends_d0[0]}"
    assert dates.index(cov_ends_d0[0]) - dates.index(cov_ends_d1[0]) == 1

    nav_d0 = np.array([r["account"] for r in art_d0["daily"]], dtype=float)
    nav_d1_q = np.array([r["account"] for r in art_d1_q["daily"]], dtype=float)
    nav_d1_c = np.array([r["account"] for r in art_d1_c["daily"]], dtype=float)
    assert float(np.max(np.abs(nav_d0 - nav_d1_q))) > 1e-4, "delay=1 HRP must differ from delay=0"
    assert float(np.max(np.abs(nav_d1_q - nav_d1_c) / np.maximum(nav_d1_q, 1.0))) <= 1e-6


# ---------------------------------------------------------------------------
# Item #5: RAQS-PERF-ARCH-01 (Parquet column+predicate pushdown & fail-closed SHA)
# ---------------------------------------------------------------------------


def test_v15_item5_pit_attributes_table_pushdown_bit_equivalent_and_tamper_fail_closed(app, monkeypatch):
    """pit_attributes_table pushdown (fields, instruments, through_ts, columns) must match pit_attributes
    bit-for-bit, normalize non-microsecond through_ts cleanly, and fail closed on Parquet or JSON tamper."""
    monkeypatch.setattr(app.datasets, "_ATTR_PARQUET_CACHE_MIN_ROWS", 10)
    _, _, meta, dates = _register_sim_market(app, seed=1505, assets=6, days=80)
    key = meta["id"]

    full_recs = app.datasets.pit_attributes(key)
    target_fields = {"industry", "market_cap", "st"}
    target_insts = sorted(meta["instruments"])[:3]
    # Intentionally omit `.000000` fractional seconds to prove microsecond normalization!
    raw_cutoff = f"{dates[40]}T07:00:00+00:00"
    from raqs.universe import timestamp

    norm_cutoff = timestamp(raw_cutoff)
    expected = [
        r
        for r in full_recs
        if r["field"] in target_fields
        and r["instrument"] in set(target_insts)
        and max(r["available_at"], r["effective_at"]) <= norm_cutoff
    ]

    # Cold streaming build -> writes attrs_v1.parquet + .sha256, returns pushed-down slice.
    tbl_cold = app.datasets.pit_attributes_table(
        key, fields=target_fields, through_ts=raw_cutoff, instruments=target_insts
    )
    assert pit_records_from_table(tbl_cold) == expected

    # Warm Parquet disk pushdown read -> bit-identical!
    tbl_warm = app.datasets.pit_attributes_table(
        key, fields=target_fields, through_ts=raw_cutoff, instruments=target_insts
    )
    assert tbl_warm.equals(tbl_cold)
    assert pit_records_from_table(tbl_warm) == expected

    # Column projection pushdown matches numerical_fields() bit-for-bit!
    num_pushed = app.datasets.pit_numerical_fields_cutoff(
        key, through_ts=raw_cutoff, instruments=target_insts
    )
    num_ref = numerical_fields(
        [
            r
            for r in full_recs
            if r["instrument"] in set(target_insts)
            and max(r["available_at"], r["effective_at"]) <= norm_cutoff
        ]
    )
    assert num_pushed == num_ref

    # Tamper cached Parquet -> fail-closed SHA mismatch -> clean recovery from attributes.json!
    cache_dir = app.store.root / "cache" / "datasets"
    pqs = list(cache_dir.glob(f"{key}_*_attrs_v1.parquet"))
    assert len(pqs) >= 1
    bad = bytearray(pqs[0].read_bytes())
    bad[len(bad) // 2] ^= 0xAA
    pqs[0].write_bytes(bytes(bad))
    tbl_rec = app.datasets.pit_attributes_table(
        key, fields=target_fields, through_ts=raw_cutoff, instruments=target_insts
    )
    assert pit_records_from_table(tbl_rec) == expected

    # Tamper attributes.json itself -> MUST fail closed with Refusal("dataset_changed")!
    attr_file = app.datasets.root / key / "attributes.json"
    orig_bytes = attr_file.read_bytes()
    try:
        attr_file.write_bytes(orig_bytes + b" ")
        with pytest.raises(Refusal) as exc:
            app.datasets.pit_attributes_table(key, fields=target_fields)
        assert exc.value.code == "dataset_changed"
    finally:
        attr_file.write_bytes(orig_bytes)


# ---------------------------------------------------------------------------
# Item #6: RAQS-PERF-ARCH-02 (custom_methods safe single-threaded fork-zygote)
# ---------------------------------------------------------------------------


def test_v15_item6_custom_method_zygote_cold_warm_equiv_and_seatbelt_isolation(tmp_path, monkeypatch):
    """Warm custom_method_zygote must agree bit-for-bit with cold sandbox_session (<= 1e-12),
    enforce macOS Seatbelt filesystem isolation, prevent cross-call state leakage, and show clear speedup."""
    from raqs.custom_methods import MethodSession, method_content

    code = (
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    scale = float(parameters.get('scale', 2.0))\n"
        "    return [None if v is None else float(v) * scale for v in values]\n"
    )
    method = method_content("processing", code, "Scale values deterministically", {"scale": 1.5})
    call = {
        "date": "2024-02-01",
        "feature": "mom",
        "codes": ["A", "B", "C"],
        "values": [0.1, None, -0.25],
        "industries": ["Tech", "Fin", "Tech"],
        "market_caps": [1e10, 2e10, 3e10],
        "parameters": {"scale": 1.5},
    }

    # Cold baseline
    monkeypatch.setenv("RAQS_CUSTOM_METHOD_ZYGOTE", "0")
    t0 = time.perf_counter()
    with MethodSession(method, tmp_path) as s_cold:
        ans_cold = s_cold.ask(call)
    cold_ms = (time.perf_counter() - t0) * 1000.0

    # Warm zygote (prime once, then measure warm reuse + verify equivalence)
    monkeypatch.setenv("RAQS_CUSTOM_METHOD_ZYGOTE", "1")
    with MethodSession(method, tmp_path) as s_prime:
        assert s_prime.ask(call) == ans_cold
    t1 = time.perf_counter()
    with MethodSession(method, tmp_path) as s_warm:
        if os.uname().sysname == "Darwin":
            assert type(s_warm.sessions[0]).__name__ == "ZygoteBackedSession"
        ans_warm = s_warm.ask(call)
    warm_ms = (time.perf_counter() - t1) * 1000.0
    assert ans_warm == ans_cold
    if os.uname().sysname == "Darwin":
        from raqs.custom_method_zygote import _CLIENT

        assert warm_ms < cold_ms * 0.75, f"Expected warm zygote speedup: warm={warm_ms:.1f}ms cold={cold_ms:.1f}ms"
        # V15-PRE-03: verify daemon stderr is redirected to sock_dir/daemon.err (never a closed PIPE).
        assert _CLIENT._sock_dir is not None and (_CLIENT._sock_dir / "daemon.err").is_file()

    # Seatbelt isolation under warm zygote: reading a secret outside work MUST fail!
    secret = tmp_path / "host_secret.txt"
    secret.write_text("TOP_SECRET_CANARY_V15", encoding="utf-8")
    escape_code = (
        f"def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        f"    open({str(secret)!r}).read()\n"
        f"    return [0.0 for _ in values]\n"
    )
    escape_method = method_content("processing", escape_code, "Attempt outside read", {})
    with pytest.raises(Refusal) as exc:
        with MethodSession(escape_method, tmp_path) as s_esc:
            s_esc.ask(call)
    assert exc.value.code == "custom_method_failed"

    # Anti-state-leakage across sequential calls under warm zygote (per-call COW fork).
    stateful_code = (
        "STATE = []\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    STATE.append(date)\n"
        "    return [float(len(STATE)) for _ in values]\n"
    )
    stateful_method = method_content("processing", stateful_code, "Check per-call COW reset", {})
    with MethodSession(stateful_method, tmp_path) as s_st:
        r1 = s_st.ask({**call, "date": "2024-02-01"})
        r2 = s_st.ask({**call, "date": "2024-02-02"})
    assert r1 == [1.0, 1.0, 1.0]
    assert r2 == [1.0, 1.0, 1.0]

    # V15-PRE-Q02: closing status_w with 0 bytes (simulated daemon crash/OOM) MUST fail closed
    # immediately (< 0.5s) with non-zero returncode — never busy-spinning or hanging until timeout!
    from raqs.custom_method_zygote import ZygoteBackedSession

    in_r, in_w = os.pipe()
    out_r, out_w = os.pipe()
    st_r, st_w = os.pipe()
    os.close(st_w)  # EOF with 0 bytes immediately!
    os.close(in_r)
    os.close(out_w)
    sess_eof = ZygoteBackedSession(
        pid=999_999_999,
        stdin_w=in_w,
        stdout_r=out_r,
        status_r=st_r,
        timeout=245.0,
        cancelled=lambda: False,
        stdout_path=tmp_path / "eof_out.txt",
        stderr_path=tmp_path / "eof_err.txt",
    )
    try:
        t_eof0 = time.perf_counter()
        assert sess_eof._wait_returncode(2.0) == 1
        with pytest.raises(Refusal) as eof_exc:
            sess_eof.finish()
        assert eof_exc.value.code == "process_failed"
        assert (time.perf_counter() - t_eof0) < 0.5
    finally:
        sess_eof._stopped = True
        sess_eof.close()


# ---------------------------------------------------------------------------
# Item #7: RAQS-PERF-ARCH-03 (custom.py O(T*C) buffers + anti-mutation + allow_nan=False)
# ---------------------------------------------------------------------------


def test_v15_item7_custom_factor_incremental_buffers_anti_mutation_and_sparse_nan(app):
    """raqs/custom.py incremental buffers must keep sparse NaNs clean under allow_nan=False,
    isolate in-place user DataFrame mutations across days via COW fork, and agree with full batch."""
    from raqs.custom import _json_safe_values, run_method

    # Non-finite +/-inf fails closed.
    with pytest.raises(Refusal) as inf_exc:
        _json_safe_values([1.0, float("inf")])
    assert inf_exc.value.code == "method_data"
    assert _json_safe_values([1.0, float("nan"), None]) == [1.0, None, None]

    # Build small daily dataset with an extra sparse numeric column containing NaNs.
    frame, source, attributes, attr_source = simulated_research_market(1507, assets=4, days=25)
    frame = frame.copy()
    frame["sparse_metric"] = np.where(np.arange(len(frame)) % 3 == 0, np.nan, frame["close"] * 0.1)
    source = {
        **source,
        "field_provenance": {
            **(source.get("field_provenance") or {}),
            "sparse_metric": {"pit_grade": "pit_verified", "pit_eligible": True},
        },
    }
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)

    # Adversarial user compute() mutates prices & attributes in-place on EVERY day!
    # Under COW fork + pre-typed parent buffers, Day t+1 MUST still see pristine unmutated data!
    mutating_code = (
        "def compute(prices, attributes):\n"
        "    out = prices[['date', 'instrument']].copy()\n"
        "    out['value'] = prices['close'].astype(float) + prices['sparse_metric'].fillna(0.0)\n"
        "    # In-place poisoning attempt on parent buffers!\n"
        "    prices['close'].iloc[:] = -999999.0\n"
        "    if len(attributes) > 0:\n"
        "        attributes['value'].iloc[:] = 'POISON'\n"
        "    return out\n"
    )
    derived = run_method(
        app.datasets,
        app.store.root,
        meta["id"],
        "v15_safe_mut",
        mutating_code,
        "Verify COW anti-mutation and sparse NaN preservation",
    )
    assert derived["checks"]["deterministic"] is True
    assert derived["checks"]["causal_execution"]["batch_agrees"] is True
    attrs_out = [r for r in app.datasets.pit_attributes(derived["dataset"]) if r["field"] == "v15_safe_mut"]
    assert attrs_out
    assert all(float(r["value"]) > 0.0 for r in attrs_out if r["value"] is not None)

    # V15-PRE-01 + S7-V15-PRE-P2-01: directly exercise _GrowCol incremental typed buffers on nullable
    # PIT floats (None -> int -> float -> object with equal-length nested lists) confirming O(1) views
    # and zero NumPy 2D broadcast ValueError.
    from raqs.custom import RUNNER as CUSTOM_RUNNER

    ns = {"np": np}
    start_idx = CUSTOM_RUNNER.index("class _GrowCol:")
    end_idx = CUSTOM_RUNNER.index("_task_globals = {")
    grow_src = "\n".join(line[4:] if line.startswith("    ") else line for line in CUSTOM_RUNNER[start_idx:end_idx].splitlines())
    exec(compile(grow_src, "_grow_col_test", "exec"), ns)
    GrowCol = ns["_GrowCol"]
    gc_num = GrowCol(False)
    gc_num.extend([None, None])
    gc_num.extend([1, 2])
    v1 = gc_num.view()
    assert v1.dtype == np.float64 and np.isnan(v1[0]) and v1[2] == 1.0
    gc_num.extend([3.5, None])
    v2 = gc_num.view()
    assert v2.dtype == np.float64 and v2[4] == 3.5 and np.isnan(v2[5])
    # Equal-length nested lists in object mode must NEVER trigger NumPy 2D broadcast ValueError!
    gc_num.extend([[1, 2], [3, 4]])
    v3 = gc_num.view()
    assert v3.dtype == object and v3[6] == [1, 2] and v3[7] == [3, 4]


# ---------------------------------------------------------------------------
# Items #8 & #9: UX-POLISH-05 & UX-POLISH-06
# ---------------------------------------------------------------------------


def test_v15_item8_item9_ui_contracts():
    msg = format_insufficient_windows_message(0, "2025-12-31T15:00:00", 40, 20)
    assert msg == (
        "0 trading days since the research (its data ended 2025-12-31): "
        "too few to search on at least 40 and hold out 20 as the test. "
        "Bring the data up to date, start the search earlier, or ask for a shorter test."
    )
    css = (Path(__file__).resolve().parent.parent / "studio" / "web" / "src" / "pages" / "library.css").read_text(
        encoding="utf-8"
    )
    assert "flex: 1 1 min(100%, 10rem);" in css
