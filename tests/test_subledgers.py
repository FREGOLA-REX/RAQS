"""Comprehensive tests for 1. PIT constituent-weighted Index-Enhanced Portfolio Accounting (`raqs/allocation.py` + `reconcile_index_enhanced`);
2. Independent Borrowable Long/Short Accounting Sub-Ledger (`BorrowableLongShortLedger` + `reconcile_long_short_ledger`);
3. Independent A-Share Stock-Index Futures Overlay Sub-Ledger (`IndexFuturesOverlayLedger` + `reconcile_futures_overlay_ledger`).
"""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from raqs.allocation import benchmark_composition
from raqs.app import App
from raqs.contracts import (
    Candidate,
    PortfolioConstraints,
    PortfolioSpec,
    Protocol,
    Refusal,
    Settings,
    TaskRequest,
)
from raqs.data import simulated_research_market
from raqs.subledgers import (
    CONSERVATION_TOL,
    BorrowableLongShortConfig,
    BorrowableLongShortLedger,
    BorrowAvailability,
    FuturesContractSpec,
    FuturesOverlayConfig,
    IndexFuturesOverlayLedger,
    reconcile_futures_overlay_ledger,
    reconcile_index_enhanced,
    reconcile_long_short_ledger,
)


def test_pit_index_enhanced_constituent_weights_and_non_pit_rejection(tmp_path: Path):
    """PIT constituent weights drive active industry/size & tracking error while keeping `w >= 0` long-only."""
    app = App(tmp_path / "raqs-index-enhanced", Settings())
    frame, source, base_attrs, base_attrs_src = simulated_research_market(seed=20261229, assets=8, days=120)
    dates = sorted(frame.date.unique())
    instruments = sorted(frame.instrument.unique())

    # Concentrated PIT constituent weights (e.g. mega-cap heavy: 0.30, 0.25, 0.15, 0.10, 0.05, 0.05, 0.05, 0.05).
    weights_vec = [0.30, 0.25, 0.15, 0.10, 0.05, 0.05, 0.05, 0.05]
    bw_rows = [
        {
            "instrument": inst,
            "field": "benchmark_weight",
            "effective_at": f"{dates[0]}T00:00:00+08:00",
            "available_at": f"{dates[0]}T00:00:00+08:00",
            "value": wt,
        }
        for inst, wt in zip(instruments, weights_vec)
    ]
    attrs_df = pd.concat([base_attrs, pd.DataFrame(bw_rows)], ignore_index=True)
    prov = dict(base_attrs_src.get("field_provenance") or {})
    prov["benchmark_weight"] = {"pit_grade": "pit_verified", "source": "synthetic_pit_index_weights"}
    attrs_src = {**base_attrs_src, "field_provenance": prov}

    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    protocol = Protocol(
        search_start=dates[35],
        search_end=dates[95],
        accept_start=dates[96],
        accept_end=dates[-1],
        train_end=dates[34],
        max_weight=0.35,
        portfolio_constraints=PortfolioConstraints(
            min_investment=0.80,
            max_investment=1.0,
            max_tracking_error=0.12,
            active_industry_max=0.15,
            active_size_max=0.80,
        ),
    )
    cand = Candidate(
        name="PIT-Index-Enhanced",
        expression="$close/Ref($close,5)-1",
        top_k=8,
        rebalance_every=10,
        portfolio=PortfolioSpec(
            kind="mean_variance",
            expected_return_scale=0.001,
            risk_window=25,
            min_observations=15,
            max_tracking_error=0.12,
            active_industry_max=0.15,
            active_size_max=0.80,
        ),
    )
    req = TaskRequest(objective="PIT index enhanced", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    run = app.engine.run(sid, meta["id"], protocol, cand, split="search")
    receipt = app.store.artifact(run["artifact_id"], task_id=sid)

    # Confirm allocation decisions used `pit_constituent_weights` (NOT equal-weight fallback) & remained long-only!
    decisions = receipt["allocation_decisions"]
    assert len(decisions) > 0
    assert any((d.get("optimization") or {}).get("benchmark_basis") == "pit_constituent_weights" for d in decisions)
    for pos in receipt["positions"]:
        for info in (pos.get("stocks") or {}).values():
            assert float(info["amount"]) >= 0.0, "Index-enhanced optimizer MUST remain strictly long-only"

    # Build real PIT `industries_by_date` & `size_z_by_date` from the registered dataset's PIT attributes!
    from raqs.contracts import UniverseSpec
    from raqs.universe import select as select_universe

    pit_records = app.datasets.pit_attributes(meta["id"])
    pool_df = select_universe(frame, pit_records, UniverseSpec(), "cn", metadata=meta)
    industries_by_date: dict[str, dict[str, str]] = {}
    size_z_by_date: dict[str, dict[str, float]] = {}
    for day, grp in pool_df.groupby("date"):
        ind_map = {str(r["instrument"]): str(r["industry"]) for _, r in grp.iterrows() if pd.notna(r.get("industry"))}
        if ind_map:
            industries_by_date[str(day)] = ind_map
        if "market_cap" in grp.columns:
            caps = pd.to_numeric(grp["market_cap"], errors="coerce")
            valid = caps.notna() & (caps > 0)
            if valid.sum() >= 2:
                log_c = caps[valid].map(lambda v: float(pd.Series([v]).map(lambda x: __import__("math").log(x)).iloc[0]))
                std = float(log_c.std(ddof=0))
                z = (log_c - float(log_c.mean())) / std if std > 1e-12 else log_c * 0.0
                size_z_by_date[str(day)] = {
                    str(grp.loc[idx, "instrument"]): float(z.loc[idx]) for idx in log_c.index
                }

    # Independent reconciliation of PIT index-enhanced receipt:
    # (a) Fail-closed if an exposure limit is requested without its PIT mapping!
    pit_bw = {row["date"]: dict(zip(instruments, weights_vec)) for row in receipt["daily"]}
    with pytest.raises(Refusal) as exc_miss:
        reconcile_index_enhanced(receipt, pit_bw, max_active_industry=0.15)
    assert exc_miss.value.code == "index_enhanced_missing_pit_mapping"
    # (b) When mappings are omitted and limits are None, unmeasured fields MUST return None (never fake 0.0)!
    rec_unmeasured = reconcile_index_enhanced(receipt, pit_bw, max_tracking_error=0.12)
    assert rec_unmeasured["max_abs_active_industry"] is None
    assert rec_unmeasured["max_abs_active_size"] is None
    assert rec_unmeasured["passed"] is True
    # (c) With real PIT mappings, verify exact exposures (no fake 0.0!) and fail-closed on tight bound / zero hidden TE slack!
    rec_real = reconcile_index_enhanced(
        receipt,
        pit_bw,
        max_active_industry=0.25,
        max_active_size=0.80,
        max_tracking_error=0.12,
        industries_by_date=industries_by_date,
        size_z_by_date=size_z_by_date,
    )
    assert rec_real["max_abs_active_industry"] is not None and rec_real["max_abs_active_industry"] > 0.0
    assert rec_real["max_abs_active_size"] is not None and rec_real["max_abs_active_size"] > 0.0
    assert rec_real["passed"] is True
    assert rec_real["max_benchmark_weight_sum_err"] <= 1e-6

    # Tighter limit than actual realized exposure MUST fail (proving no silent fake-zero pass and no hidden +0.05 TE slack!)
    rec_tight_ind = reconcile_index_enhanced(
        receipt,
        pit_bw,
        max_active_industry=0.05,
        industries_by_date=industries_by_date,
    )
    assert rec_tight_ind["passed"] is False
    assert any(b["constraint"] == "active_industry" for b in rec_tight_ind["breaches"])

    rec_tight_te = reconcile_index_enhanced(
        receipt,
        pit_bw,
        max_tracking_error=max(0.0, rec_real["realized_tracking_error"] - 0.01),
    )
    assert rec_tight_te["passed"] is False
    assert any(b["constraint"] == "realized_tracking_error" for b in rec_tight_te["breaches"])

    # AQR-RAQS-C2-MAP-03: dropping even 1 active symbol on 1 date from industries_by_date or size_z_by_date MUST fail closed!
    first_day = receipt["daily"][0]["date"]
    partial_ind = {d: dict(m) for d, m in industries_by_date.items()}
    partial_ind[first_day].pop(instruments[0], None)
    rec_missing_sym_ind = reconcile_index_enhanced(
        receipt,
        pit_bw,
        max_active_industry=0.50,
        industries_by_date=partial_ind,
    )
    assert rec_missing_sym_ind["passed"] is False
    assert any(
        b["constraint"] == "active_industry_unmapped_symbol" and instruments[0] in b["missing_symbols"]
        for b in rec_missing_sym_ind["breaches"]
    )

    partial_size = {d: dict(m) for d, m in size_z_by_date.items()}
    partial_size[first_day].pop(instruments[0], None)
    rec_missing_sym_size = reconcile_index_enhanced(
        receipt,
        pit_bw,
        max_active_size=2.0,
        size_z_by_date=partial_size,
    )
    assert rec_missing_sym_size["passed"] is False
    assert any(
        b["constraint"] == "active_size_unmapped_symbol" and instruments[0] in b["missing_symbols"]
        for b in rec_missing_sym_size["breaches"]
    )

    # Non-PIT `benchmark_weight` (`current_only`) MUST be stripped by `filter_pit_records` so it NEVER leaks into composition!
    prov_bad = {**prov, "benchmark_weight": {"pit_grade": "current_only", "source": "snapshot_today_only"}}
    meta_bad = app.datasets.register(frame, {**source, "name": "non-pit-bw"}, attributes=attrs_df, attributes_source={**attrs_src, "field_provenance": prov_bad})
    pit_bad = app.datasets.pit_attributes(meta_bad["id"])
    assert not any(r["field"] == "benchmark_weight" for r in pit_bad)

    # Direct negative benchmark_weight refusal check
    bad_pool = pd.DataFrame(
        {"eligible": [True, True], "benchmark_weight": [-0.1, 1.1], "industry": ["Tech", "Bank"]},
        index=["A", "B"],
    )
    with pytest.raises(Refusal, match="non-negative"):
        benchmark_composition(bad_pool, ["A", "B"], PortfolioConstraints(active_industry_max=0.1))


def test_borrowable_long_short_subledger_conservation_and_events():
    """Independent Borrowable L/S sub-ledger: PIT borrow list, borrow cap, daily borrow fee, forced recall,
    halt freeze, delisting settlement, maintenance margin/collateral call, and conservation residuals <= 1e-6."""
    cfg = BorrowableLongShortConfig(
        initial_cash=1_000_000.0,
        fee_bps=2.5,
        slippage_bps=5.0,
        sell_tax_bps=5.0,
        min_commission=5.0,
        day_count_basis=360.0,
        min_maintenance_margin_ratio=0.30,
        min_collateral_ratio=1.30,
        lot_size=100,
    )
    ledger = BorrowableLongShortLedger(config=cfg)
    pit_by_day: dict[str, dict[str, BorrowAvailability]] = {}

    # Day 1: Buy long A (2000 @ 50), short B (2000 @ 50, borrowable cap 2000), try shorting non-borrowable C -> rejected!
    # Also try shorting D beyond borrow cap (request 5000, cap 1000) -> capped to 1000!
    pit_d1 = {
        "A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.06),
        "B": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.09),
        "C": BorrowAvailability(borrowable=False, max_borrow_shares=0, annual_borrow_rate=0.0),
        "D": BorrowAvailability(borrowable=True, max_borrow_shares=1000, annual_borrow_rate=0.10),
    }
    pit_by_day["2024-06-03"] = pit_d1
    snap1 = ledger.step_day(
        date="2024-06-03",
        open_prices={"A": 50.0, "B": 50.0, "C": 40.0, "D": 20.0},
        close_prices={"A": 51.0, "B": 49.0, "C": 40.0, "D": 20.0},
        pit_borrow=pit_d1,
        orders=[
            {"instrument": "A", "action": "buy_long", "quantity": 2000},
            {"instrument": "B", "action": "short_sell", "quantity": 2000},
            {"instrument": "C", "action": "short_sell", "quantity": 1000},
            {"instrument": "D", "action": "short_sell", "quantity": 5000},
        ],
    )
    assert snap1["long_positions"] == {"A": 2000.0}
    assert snap1["short_positions"] == {"B": 2000.0, "D": 1000.0}
    assert any(r["instrument"] == "C" and r["reason"] == "not_borrowable" for r in ledger.rejected_orders)
    assert any(r["instrument"] == "D" and r["reason"] == "capped_borrow_limit" for r in ledger.rejected_orders)
    assert snap1["daily_borrow_fee"] > 0.0
    assert snap1["gross_exposure"] > 0.0 and snap1["net_exposure"] is not None

    # Day 2: B is HALTED AND RECALLED -> recall queues pending_halted (cannot trade while halted!), borrow fee still accrues!
    pit_d2 = {
        "A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.06),
        "B": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.09, recall=True, halted=True),
        "D": BorrowAvailability(borrowable=True, max_borrow_shares=1000, annual_borrow_rate=0.10),
    }
    pit_by_day["2024-06-04"] = pit_d2
    snap2 = ledger.step_day(
        date="2024-06-04",
        open_prices={"A": 51.0, "D": 21.0},
        close_prices={"A": 52.0, "D": 21.0},
        pit_borrow=pit_d2,
        orders=[{"instrument": "B", "action": "buy_to_cover", "quantity": 2000}],  # halted -> rejected
    )
    assert "B" in snap2["short_positions"]
    assert any(e["instrument"] == "B" and e["status"] == "pending_halted" for e in ledger.recall_events)

    # Day 3: B resumes trading -> queued forced recall closes B automatically at open! D delists at liquidation_price=15.0!
    pit_d3 = {
        "A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.06),
        "B": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.09, recall=True, halted=False),
        "D": BorrowAvailability(borrowable=False, max_borrow_shares=0, delisted=True, liquidation_price=15.0),
    }
    pit_by_day["2024-06-05"] = pit_d3
    snap3 = ledger.step_day(
        date="2024-06-05",
        open_prices={"A": 52.0, "B": 55.0},
        close_prices={"A": 52.5, "B": 56.0},
        pit_borrow=pit_d3,
    )
    assert "B" not in snap3["short_positions"]
    assert "D" not in snap3["short_positions"]
    assert any(e["instrument"] == "B" and e["status"] == "closed" for e in ledger.recall_events)
    assert any(e["instrument"] == "D" and e["side"] == "short" and e["liquidation_price"] == 15.0 for e in ledger.delisting_events)

    # Day 4: Open large short E (15000 @ 60 -> 900k short MV), then E spikes to 125 at close -> collateral ratio breaches 1.30 -> margin call forced cover!
    pit_d4 = {
        "A": BorrowAvailability(borrowable=True, max_borrow_shares=5000, annual_borrow_rate=0.06),
        "E": BorrowAvailability(borrowable=True, max_borrow_shares=20000, annual_borrow_rate=0.10),
    }
    pit_by_day["2024-06-06"] = pit_d4
    snap4 = ledger.step_day(
        date="2024-06-06",
        open_prices={"A": 52.5, "E": 60.0},
        close_prices={"A": 52.5, "E": 125.0},
        pit_borrow=pit_d4,
        orders=[{"instrument": "E", "action": "short_sell", "quantity": 15000}],
    )
    assert any(e["event"] == "margin_call_forced_cover" and e["instrument"] == "E" for e in ledger.margin_events)
    assert "E" not in snap4["short_positions"]

    rec = reconcile_long_short_ledger(ledger.receipt(), pit_by_day)
    assert rec["passed"] is True, f"L/S conservation failed: {rec}"
    assert rec["max_cash_residual"] <= CONSERVATION_TOL
    assert rec["max_long_position_residual"] <= CONSERVATION_TOL
    assert rec["max_short_position_residual"] <= CONSERVATION_TOL
    assert rec["max_trading_fee_residual"] <= CONSERVATION_TOL
    assert rec["max_borrow_fee_residual"] <= CONSERVATION_TOL
    assert rec["max_equity_residual"] <= CONSERVATION_TOL
    assert rec["violations"] == []


def test_index_futures_overlay_subledger_t0_t1_mtm_rollover_and_conservation():
    """Independent A-share IC/IM Futures Overlay sub-ledger: strict T+1 equity vs T+0 futures split,
    integer contracts (~1.1M CNY/contract), close-today fee, daily MTM margin, rollover basis cost,
    margin-call cash sweep/forced reduce, and conservation residuals <= 1e-6."""
    cfg = FuturesOverlayConfig(
        initial_equity_cash=8_000_000.0,
        initial_futures_cash=1_500_000.0,
        auto_sweep_equity_cash_on_margin_call=True,
    )
    ledger = IndexFuturesOverlayLedger(config=cfg)
    ic_jun = FuturesContractSpec(code="IC2406", product="IC", multiplier=200.0, initial_margin_rate=0.12, maintenance_margin_rate=0.10, expiry_date="2024-06-21")
    ic_jul = FuturesContractSpec(code="IC2407", product="IC", multiplier=200.0, initial_margin_rate=0.12, maintenance_margin_rate=0.10, expiry_date="2024-07-19")
    ledger.register_contract(ic_jun)
    ledger.register_contract(ic_jul)

    # Reject fractional contract size explicitly!
    with pytest.raises(Refusal, match="integer"):
        ledger.step_day(
            date="2024-06-17",
            equity_open={"EQ1": 20.0},
            equity_close={"EQ1": 20.0},
            futures_open={"IC2406": 5500.0},
            futures_settle={"IC2406": 5500.0},
            futures_orders=[{"contract": "IC2406", "delta_contracts": -1.5}],
        )

    # Day 1: Buy 200,000 shares of EQ1 @ 20 (4M CNY), try selling 10,000 shares SAME DAY -> T+1 LOCKED!
    # Simultaneously short -4 IC2406 contracts @ 5500 (notional = 4 * 5500 * 200 = 4.4M CNY, 1.1M/contract)
    # AND close +1 intraday T+0 @ 5490 (triggers CFFEX close_today_fee_bps=2.3 -> net -3 contracts!).
    snap1 = ledger.step_day(
        date="2024-06-17",
        equity_open={"EQ1": 20.0},
        equity_close={"EQ1": 20.2},
        futures_open={"IC2406": 5500.0, "IC2407": 5440.0},
        futures_settle={"IC2406": 5480.0, "IC2407": 5420.0},
        equity_orders=[
            {"instrument": "EQ1", "side": "buy", "quantity": 200_000},
            {"instrument": "EQ1", "side": "sell", "quantity": 10_000},  # MUST be rejected T+1!
        ],
        futures_orders=[
            {"contract": "IC2406", "delta_contracts": -4, "price": 5500.0},
            {"contract": "IC2406", "delta_contracts": 1, "price": 5490.0},  # T+0 intraday close allowed!
        ],
    )
    assert snap1["equity_positions"] == {"EQ1": 200_000.0}
    assert any(r["reason"] == "t_plus_1_locked" for r in ledger.rejected_orders)
    assert snap1["futures_positions"] == {"IC2406": -3}
    assert any(f["close_today_contracts"] == 1 for f in ledger.futures_fills)

    # Day 2: Sell 50,000 shares of EQ1 @ 20.3 (T+1 unlocked!) AND roll -3 IC2406 -> IC2407 in backwardation (old=5500, new=5440 -> +36,000 CNY roll basis cost!).
    snap2 = ledger.step_day(
        date="2024-06-18",
        equity_open={"EQ1": 20.3},
        equity_close={"EQ1": 20.5},
        futures_open={"IC2406": 5500.0, "IC2407": 5440.0},
        futures_settle={"IC2406": 5510.0, "IC2407": 5450.0},
        equity_orders=[{"instrument": "EQ1", "side": "sell", "quantity": 50_000}],
        rollovers=[{"old_contract": "IC2406", "new_contract": "IC2407", "old_price": 5500.0, "new_price": 5440.0}],
    )
    assert snap2["equity_positions"] == {"EQ1": 150_000.0}
    assert snap2["futures_positions"] == {"IC2407": -3}
    assert len(ledger.rollover_events) == 1
    assert ledger.rollover_events[0]["rollover_basis_cost"] == pytest.approx(3.0 * (5500.0 - 5440.0) * 200.0)  # +36,000 CNY

    # Day 3: Huge adverse futures rally on IC2407 (5450 -> 7800, MTM loss = -3 * 2350 * 200 = -1,410,000 CNY) -> breaches maintenance margin -> auto cash sweep from equity cash!
    snap3 = ledger.step_day(
        date="2024-06-19",
        equity_open={"EQ1": 20.5},
        equity_close={"EQ1": 22.0},
        futures_open={"IC2407": 5450.0},
        futures_settle={"IC2407": 7800.0},
    )
    assert any(e["event"] == "margin_call_cash_sweep" for e in ledger.margin_events)
    assert snap3["futures_margin_cash"] >= snap3["futures_maintenance_margin_req"] - 1e-6

    rec = reconcile_futures_overlay_ledger(ledger.receipt())
    assert rec["passed"] is True, f"Futures overlay conservation failed: {rec}"
    assert rec["max_equity_cash_residual"] <= CONSERVATION_TOL
    assert rec["max_equity_position_residual"] <= CONSERVATION_TOL
    assert rec["max_futures_cash_residual"] <= CONSERVATION_TOL
    assert rec["max_futures_position_residual"] <= CONSERVATION_TOL
    assert rec["max_mtm_residual"] <= CONSERVATION_TOL
    assert rec["max_fee_residual"] <= CONSERVATION_TOL
    assert rec["max_combined_nav_residual"] <= CONSERVATION_TOL
    assert rec["t_plus_1_violations"] == 0
    assert rec["fractional_contract_violations"] == 0


def test_subledgers_edge_cases_intraday_roundtrip_cash_margin_per_symbol_collateral_and_long_mmr():
    """Regression coverage for Groups 4 & 5:
      (1) T+0 intraday futures round-trip (-1/+1 same day -> 0 EOD) reconciles with 0 KeyError & 0 residual;
      (2) Cash transfer cannot go negative or raid live futures initial margin; equity buy & futures open fail-closed on insufficient cash/margin;
      (3) Per-symbol short_proceeds_collateral isolation: covering a losing short draws from free_cash, NEVER raiding another symbol's locked collateral;
      (4) BorrowableLongShortLedger enforces buy_long buying power, T+1 long sell lock, long-book MMR forced liquidation, and reconciler checks max_borrow_shares/delisted/unresolved_recall."""
    # (1) & (2): Futures overlay T+0 round-trip + cash/margin fail-closed checks
    ov = IndexFuturesOverlayLedger(config=FuturesOverlayConfig(initial_equity_cash=500_000.0, initial_futures_cash=400_000.0))
    ov.register_contract(FuturesContractSpec(code="IC2506", product="IC", multiplier=200.0, initial_margin_rate=0.12, maintenance_margin_rate=0.10))

    # Over-budget equity buy (1M > 500k equity cash) & over-margin futures short (-5 IC2506 needs ~660k > 400k margin) MUST reject cleanly!
    snap_rt = ov.step_day(
        date="2025-05-06",
        equity_open={"EQ1": 100.0},
        equity_close={"EQ1": 100.0},
        futures_open={"IC2506": 5500.0},
        futures_settle={"IC2506": 5520.0},
        equity_orders=[{"instrument": "EQ1", "side": "buy", "quantity": 10_000}],  # 1M > 500k -> rejected!
        futures_orders=[
            {"contract": "IC2506", "delta_contracts": -5, "price": 5500.0},  # needs 660k > 400k -> rejected!
            {"contract": "IC2506", "delta_contracts": -1, "price": 5500.0},  # open -1 (needs 132k <= 400k) -> ok
            {"contract": "IC2506", "delta_contracts": 1, "price": 5490.0},   # T+0 close +1 same day -> EOD flat!
        ],
    )
    assert snap_rt["futures_positions"] == {}
    assert "IC2506" in snap_rt["futures_settle"]
    assert any(r["reason"] == "insufficient_equity_cash" for r in ov.rejected_orders)
    assert any(r["reason"] == "insufficient_futures_initial_margin" for r in ov.rejected_orders)
    rec_rt = reconcile_futures_overlay_ledger(ov.receipt())
    assert rec_rt["passed"] is True
    assert rec_rt["max_mtm_residual"] <= CONSERVATION_TOL
    assert rec_rt["max_futures_cash_residual"] <= CONSERVATION_TOL

    # Open 1 live contract on Day 2 -> transferring away live required initial margin MUST be refused!
    ov.step_day(
        date="2025-05-07",
        equity_open={"EQ1": 100.0},
        equity_close={"EQ1": 100.0},
        futures_open={"IC2506": 5500.0},
        futures_settle={"IC2506": 5500.0},
        futures_orders=[{"contract": "IC2506", "delta_contracts": -1, "price": 5500.0}],
    )
    with pytest.raises(Refusal, match="Insufficient excess futures margin"):
        ov.transfer_cash("2025-05-07", from_book="futures", to_book="equity", amount=350_000.0)
    with pytest.raises(Refusal, match="Insufficient equity cash"):
        ov.transfer_cash("2025-05-07", from_book="equity", to_book="futures", amount=600_000.0)

    # (3) Per-symbol short_proceeds_collateral isolation + buying power + T+1 long sell + long-book MMR liquidation
    ls = BorrowableLongShortLedger(
        config=BorrowableLongShortConfig(
            initial_cash=300_000.0,
            initial_margin_rate=0.50,
            min_maintenance_margin_ratio=0.30,
            min_collateral_ratio=1.30,
            enforce_t_plus_1_long=True,
        )
    )
    pit1 = {
        "S1": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.06),
        "S2": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.06),
        "L1": BorrowAvailability(borrowable=True, max_borrow_shares=2000, annual_borrow_rate=0.06),
    }
    # Day 1: Buy L1 2000@100 (200k), try buying another 2000@100 -> insufficient_buying_power! Try selling L1 same day -> t_plus_1_locked!
    # Also short S1 1000@50 (50k collateral) and S2 1000@100 (100k collateral).
    s1 = ls.step_day(
        date="2025-05-06",
        open_prices={"L1": 100.0, "S1": 50.0, "S2": 100.0},
        close_prices={"L1": 100.0, "S1": 50.0, "S2": 100.0},
        pit_borrow=pit1,
        orders=[
            {"instrument": "L1", "action": "buy_long", "quantity": 2000},
            {"instrument": "L1", "action": "buy_long", "quantity": 2000},  # > free_cash -> rejected!
            {"instrument": "L1", "action": "sell_long", "quantity": 500},  # T+1 locked -> rejected!
            {"instrument": "S1", "action": "short_sell", "quantity": 1000},
            {"instrument": "S2", "action": "short_sell", "quantity": 1000},
        ],
    )
    assert any(r["reason"] == "insufficient_buying_power" for r in ls.rejected_orders)
    assert any(r["reason"] == "t_plus_1_locked" for r in ls.rejected_orders)
    assert s1["short_proceeds_by_symbol"] == {"S1": 50_000.0, "S2": 100_000.0}

    # Day 2: Cover losing S1 @ 110 (loss = 60k > S1's 50k collateral). S2's 100k locked collateral MUST remain 100% untouched!
    s2 = ls.step_day(
        date="2025-05-07",
        open_prices={"L1": 100.0, "S1": 110.0, "S2": 100.0},
        close_prices={"L1": 100.0, "S1": 110.0, "S2": 100.0},
        pit_borrow=pit1,
        orders=[{"instrument": "S1", "action": "buy_to_cover", "quantity": 1000}],
    )
    assert s2["short_proceeds_by_symbol"] == {"S2": 100_000.0}, "Covering S1 MUST NEVER raid S2's locked short proceeds!"

    # Day 3: Massive spike on S2 (100 -> 285) causes huge short loss when S2 is force-covered -> free_cash turns deeply negative,
    # dragging remaining Long L1 MMR below 0.30 -> MUST trigger margin_call_forced_liquidate_long!
    s3 = ls.step_day(
        date="2025-05-08",
        open_prices={"L1": 100.0, "S2": 100.0},
        close_prices={"L1": 100.0, "S2": 285.0},
        pit_borrow=pit1,
    )
    assert any(e["event"] == "margin_call_forced_cover" and e["instrument"] == "S2" for e in ls.margin_events)
    assert any(e["event"] == "margin_call_forced_liquidate_long" and e["instrument"] == "L1" for e in ls.margin_events)
    assert "L1" not in s3["long_positions"]

    pit_map = {"2025-05-06": pit1, "2025-05-07": pit1, "2025-05-08": pit1}
    rec_ls = reconcile_long_short_ledger(ls.receipt(), pit_map)
    assert rec_ls["passed"] is True
    assert rec_ls["max_cash_residual"] <= CONSERVATION_TOL
    assert rec_ls["max_equity_residual"] <= CONSERVATION_TOL

    # (4) Reconciler catches tampered receipt violating max_borrow_shares, delisted trading, and unresolved recall!
    bad_pit = {
        "2025-05-06": {
            "L1": BorrowAvailability(borrowable=True, max_borrow_shares=2000, delisted=True),
            "S1": BorrowAvailability(borrowable=True, max_borrow_shares=500),  # shorted 1000 > max 500!
            "S2": BorrowAvailability(borrowable=True, max_borrow_shares=2000, recall=True),  # still open EOD!
        },
        "2025-05-07": pit1,
        "2025-05-08": pit1,
    }
    rec_bad = reconcile_long_short_ledger(ls.receipt(), bad_pit)
    assert rec_bad["passed"] is False
    v_kinds = {v["violation"] for v in rec_bad["violations"]}
    assert {"traded_while_delisted", "exceeded_max_borrow_shares", "unresolved_recall"} <= v_kinds
