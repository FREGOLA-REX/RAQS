"""Targeted closure tests for RAQS rev=11 Python P1 root fixes:
- SD-P1-OBS-01: C3 return-dependent fail-fast validation, strict transient-only `infeasible_policy="hold"`,
  strictly causal Grinold-Kahn calibration, and MPO rebalance-step cadence alignment.
- SD-P1-OBS-02: Exact float64 volume-participation cap & board-lot flooring (eliminating Qlib float32 cap32/factor32
  and `+ 0.1` upward rounding overshoot at 50M–200M capital, zero `audit.py` relaxation).
- SD-P1-OBS-04: Decoupled `nominated` vs `featured` diagnostic spotlight on `abstain_no_edge` studies.
- SD-P1-OBS-06: Search-only report `setup.data.end` capping to `search_end` while holdout remains sealed.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.allocation import (
    TRANSIENT_INFEASIBLE_CODES,
    _calibrate_causal_grinold_kahn,
    _mpo_rebalance_step_days,
    validate_allocation,
)
from raqs.audit import reconcile_internal
from raqs.cerebro_engine import execute as execute_cerebro
from raqs.contracts import Candidate, MarketClock, PortfolioSpec, Protocol, Refusal, TaskRequest
from raqs.exchange import build_exchange
from raqs.executions import ExecutionRecorder
from raqs.limits import limit_flags
from raqs.portfolio import build_volume_lookup
from tests.conftest import admit


def _base_protocol(dates: list[str], **overrides) -> Protocol:
    n = len(dates)
    payload = {
        "train_end": dates[max(10, n // 5)],
        "search_start": dates[max(15, n // 4)],
        "search_end": dates[int(n * 0.72)],
        "accept_start": dates[int(n * 0.75)],
        "accept_end": dates[-1],
        "horizon": 5,
        "fee_bps": 5.0,
        "slippage_bps": 2.0,
        "sell_tax": "a_share",
        "min_fee": 5.0,
        "trade_unit": 100,
        "max_weight": 0.4,
        "initial_cash": 1_000_000.0,
        "execution": {"volume_participation": 0.05, "impact_cost": 0.0, "impact_model": "sqrt_adv"},
    }
    payload.update(overrides)
    return Protocol.model_validate(payload)


# ---------------------------------------------------------------------------
# SD-P1-OBS-01: C3 return-dependent validation, hold narrowing & causal GK
# ---------------------------------------------------------------------------


def test_obs01_validate_allocation_and_portfolio_spec_contract():
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2022-01-03", periods=120)]
    protocol = _base_protocol(dates)

    # Default expected_return_calibration serializes away to preserve legacy candidate digests.
    mv_default = PortfolioSpec(kind="mean_variance")
    assert "expected_return_calibration" not in mv_default.model_dump()

    # Reject declaring both scale and calibration simultaneously.
    with pytest.raises(ValueError, match="expected_return_calibration"):
        PortfolioSpec(
            kind="mean_variance",
            expected_return_scale=0.001,
            expected_return_calibration="causal_grinold_kahn",
        )

    # Reject expected_return_calibration on risk-based allocators & top_k.
    for kind in ("erc", "hrp", "herc", "top_k"):
        with pytest.raises(ValueError):
            PortfolioSpec(kind=kind, expected_return_calibration="causal_grinold_kahn")

    # Fail-fast Refusal("allocation_return_scale") for factor models on all 4 return-dependent optimizers.
    for kind in ("mean_variance", "black_litterman", "dynamic_mpo", "robust_mvo"):
        bad = Candidate(
            name=f"bad_{kind}",
            expression="-($close / Ref($close, 5) - 1)",
            model="factor",
            signal_units="score",
            portfolio=PortfolioSpec(kind=kind),
        )
        with pytest.raises(Refusal) as exc_info:
            validate_allocation(bad, protocol)
        assert exc_info.value.code == "allocation_return_scale"

        # Succeeds when causal_grinold_kahn or explicit scale or signal_units="return" is declared.
        ok_gk = Candidate(
            name=f"ok_gk_{kind}",
            expression="-($close / Ref($close, 5) - 1)",
            model="factor",
            signal_units="score",
            portfolio=PortfolioSpec(kind=kind, expected_return_calibration="causal_grinold_kahn"),
        )
        validate_allocation(ok_gk, protocol)

        ok_ret = Candidate(
            name=f"ok_ret_{kind}",
            expression="-($close / Ref($close, 5) - 1)",
            model="factor",
            signal_units="return",
            portfolio=PortfolioSpec(kind=kind),
        )
        validate_allocation(ok_ret, protocol)

    assert "allocation_return_scale" not in TRANSIENT_INFEASIBLE_CODES
    assert "allocation_forecast_kind" not in TRANSIENT_INFEASIBLE_CODES
    assert "allocation_industry" not in TRANSIENT_INFEASIBLE_CODES
    assert "allocation_benchmark" not in TRANSIENT_INFEASIBLE_CODES
    assert {"allocation_infeasible", "allocation_history"} <= TRANSIENT_INFEASIBLE_CODES


def test_obs01_causal_grinold_kahn_zero_lookahead_and_shrinkage():
    rng = np.random.default_rng(20261230)
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2022-01-03", periods=130)]
    codes = [f"SIM{i:04d}" for i in range(12)]

    # Construct prices driven partly by a persistent lagged signal so matured 5-day cross-sectional IC is clearly positive.
    daily_sig = pd.DataFrame(rng.normal(0.0, 1.0, size=(len(dates), len(codes))), index=dates, columns=codes)
    for t in range(1, len(dates)):
        daily_sig.iloc[t] = 0.7 * daily_sig.iloc[t - 1] + 0.7 * rng.normal(0.0, 1.0, size=len(codes))
    rets = pd.DataFrame(0.0, index=dates, columns=codes)
    for t in range(1, len(dates)):
        rets.iloc[t] = 0.0045 * daily_sig.iloc[max(0, t - 1)] + rng.normal(0.0, 0.015, size=len(codes))
    prices = 10.0 * (1.0 + rets).cumprod()
    cov = np.cov(rets.iloc[1:90].to_numpy().T)

    prev_close = dates[95]
    raw_scores = daily_sig.loc[dates[95]].to_numpy(dtype=float)

    exp_clean, meta_clean = _calibrate_causal_grinold_kahn(
        raw_scores,
        cov,
        prices.loc[:prev_close],
        daily_sig,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
    )
    assert meta_clean["calibration_mode"] == "causal_grinold_kahn"
    assert meta_clean["calibration_entry_offset_bars"] == 1
    assert meta_clean["calibration_matured_ic_obs"] >= 20
    assert meta_clean["calibration_ic_raw"] > 0.05
    assert 0.0 < meta_clean["calibration_shrinkage_weight"] < 1.0
    assert meta_clean["calibration_ic_shrunk"] > 0.0
    assert meta_clean["calibration_ic_effective"] == meta_clean["calibration_ic_shrunk"]
    assert meta_clean["calibration_nonpositive_clamped"] is False
    assert np.all(np.isfinite(exp_clean))

    # Strict prefix-invariance: tamper with EVERY signal and price after `prev_close` AND all unmatured signals
    # within the last `horizon + offset` bars (`95 - 5 - 1 + 1 = 90 .. 129`); output MUST stay bit-identical!
    tampered_sig = daily_sig.copy()
    tampered_sig.iloc[90:] = -999.0  # includes unmatured dates 90..95 (horizon=5, offset=1) and all future dates 96..129
    tampered_prices = prices.copy()
    tampered_prices.iloc[96:] = 99999.0

    exp_tampered, meta_tampered = _calibrate_causal_grinold_kahn(
        raw_scores,
        cov,
        tampered_prices.loc[:prev_close],
        tampered_sig,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
    )
    assert np.array_equal(exp_clean, exp_tampered)
    assert meta_clean == meta_tampered

    # V11-S7-P2-01: Negative matured IC clamps `ic_effective` to 0.0 inside long-only top-k basket
    # instead of inverting top-k ranks, while transparently logging raw/shrunk IC and clamp flag.
    exp_neg, meta_neg = _calibrate_causal_grinold_kahn(
        -raw_scores,
        cov,
        prices.loc[:prev_close],
        -daily_sig,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
    )
    assert meta_neg["calibration_ic_raw"] < -0.05
    assert meta_neg["calibration_ic_shrunk"] < 0.0
    assert meta_neg["calibration_ic_effective"] == 0.0
    assert meta_neg["calibration_nonpositive_clamped"] is True
    assert np.allclose(exp_neg, 0.0)

    # Non-zero execution_delay_bars shifts entry offset to `1 + delay` and preserves prefix-invariance over `H + offset`.
    exp_d2, meta_d2 = _calibrate_causal_grinold_kahn(
        raw_scores,
        cov,
        prices.loc[:prev_close],
        daily_sig,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
        execution_delay_bars=2,
    )
    assert meta_d2["calibration_entry_offset_bars"] == 3
    tampered_sig_d2 = daily_sig.copy()
    tampered_sig_d2.iloc[88:] = 999.0  # 95 - (5 + 3) + 1 = 88 .. 129 unmatured under delay=2
    exp_d2_t, meta_d2_t = _calibrate_causal_grinold_kahn(
        raw_scores,
        cov,
        tampered_prices.loc[:prev_close],
        tampered_sig_d2,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
        execution_delay_bars=2,
    )
    assert np.array_equal(exp_d2, exp_d2_t)
    assert meta_d2 == meta_d2_t

    # Pure noise signal shrinks heavily toward 0.
    noise_sig = pd.DataFrame(rng.normal(0.0, 1.0, size=(len(dates), len(codes))), index=dates, columns=codes)
    _, meta_noise = _calibrate_causal_grinold_kahn(
        noise_sig.loc[prev_close].to_numpy(dtype=float),
        cov,
        prices.loc[:prev_close],
        noise_sig,
        previous_close=prev_close,
        horizon=5,
        risk_window=63,
        min_observations=20,
    )
    assert abs(meta_noise["calibration_ic_shrunk"]) < abs(meta_clean["calibration_ic_shrunk"])

    # Insufficient matured history raises transient Refusal("allocation_history").
    with pytest.raises(Refusal) as exc_hist:
        _calibrate_causal_grinold_kahn(
            raw_scores,
            cov,
            prices.loc[: dates[8]],
            daily_sig.loc[: dates[8]],
            previous_close=dates[8],
            horizon=5,
            risk_window=63,
            min_observations=20,
        )
    assert exc_hist.value.code == "allocation_history"


def test_obs01_r2_next_open_no_intraday_overlap_zero_alpha_rw_and_seed41_positive_ic():
    """RAQS-V11-Q-P1-01 / V11-S7-P1-01 regression:
    1) Zero-alpha random-walk OHLC under `next_open`: `1d_intraday_reversal` and `5d_reversal` have ZERO
       systematic negative overlap bias (previously ~ -0.37 due to open(s)->close(s) overlapping close(s) signal!).
    2) `simulated_market(seed=41)` 5d reversal preserves its genuine positive executable causal IC (> 0)."""
    from raqs.data import simulated_market

    rng = np.random.default_rng(20261231)
    n_days, n_assets = 220, 30
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2022-01-03", periods=n_days)]
    codes = [f"RW{i:04d}" for i in range(n_assets)]

    opens = np.zeros((n_days, n_assets), dtype=float)
    closes = np.zeros((n_days, n_assets), dtype=float)
    prev_c = np.full(n_assets, 20.0, dtype=float)
    for t in range(n_days):
        overnight = rng.normal(0.0, 0.008, size=n_assets)
        intraday = rng.normal(0.0, 0.015, size=n_assets)
        opens[t] = prev_c * (1.0 + overnight)
        closes[t] = opens[t] * (1.0 + intraday)
        prev_c = closes[t]

    open_df = pd.DataFrame(opens, index=dates, columns=codes)
    close_df = pd.DataFrame(closes, index=dates, columns=codes)
    cov_rw = np.cov(open_df.pct_change().dropna().iloc[:180].to_numpy().T)
    prev_close = dates[200]

    sig_1d_intra = -(close_df / open_df - 1.0)
    sig_5d_rev = -(close_df / close_df.shift(5) - 1.0)
    for label, sig_df, h in (("1d_intraday_reversal", sig_1d_intra, 1), ("5d_reversal", sig_5d_rev, 5)):
        _, meta_rw = _calibrate_causal_grinold_kahn(
            sig_df.loc[prev_close].to_numpy(dtype=float),
            cov_rw,
            open_df.loc[:prev_close],
            sig_df,
            previous_close=prev_close,
            horizon=h,
            risk_window=150,
            min_observations=20,
            execution_delay_bars=0,
        )
        assert abs(meta_rw["calibration_ic_raw"]) < 0.12, (
            f"Zero-alpha RW {label} under next_open showed artificial overlap bias: {meta_rw}"
        )

    # 2) simulated_market(seed=41) 5d reversal has positive executable causal IC (previously flipped to -0.0735!).
    frame41, _ = simulated_market(seed=41, assets=8, days=130)
    open41 = frame41.pivot(index="date", columns="instrument", values="open").sort_index()
    close41 = frame41.pivot(index="date", columns="instrument", values="close").sort_index()
    sig41 = -(close41 / close41.shift(5) - 1.0)
    prev41 = str(open41.index[110])
    cov41 = np.cov(open41.pct_change().dropna().loc[:prev41].tail(63).to_numpy().T)
    exp41, meta41 = _calibrate_causal_grinold_kahn(
        sig41.loc[prev41].to_numpy(dtype=float),
        cov41,
        open41.loc[:prev41],
        sig41,
        previous_close=prev41,
        horizon=5,
        risk_window=80,
        min_observations=15,
        execution_delay_bars=0,
    )
    assert meta41["calibration_ic_raw"] > 0.0, f"Expected positive causal IC on seed=41 5d reversal, got {meta41}"
    assert meta41["calibration_ic_effective"] > 0.0
    assert meta41["calibration_nonpositive_clamped"] is False
    assert np.any(exp41 != 0.0)


def test_obs01_hold_policy_never_swallows_contract_refusal_and_mpo_step_days(app):
    """Both Qlib (`portfolio.py`) and Cerebro (`cerebro_engine.py`) propagate static contract refusals
    even when `infeasible_policy="hold"`, and end-to-end `causal_grinold_kahn` + `dynamic_mpo` pass audit."""
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=41, assets=8, days=130)
    dates = sorted(frame["date"].unique().tolist())
    protocol = _base_protocol(dates, max_weight=0.35, initial_cash=2_000_000.0)
    opening_pool = frame[["date", "instrument"]].copy()
    opening_pool["eligible"] = True
    opening_pool["tradable"] = True
    opening_pool["reasons"] = [[] for _ in range(len(opening_pool))]
    limits_df = limit_flags(frame, protocol)

    # Build a deterministic multi-index signal.
    piv = frame.pivot(index="date", columns="instrument", values="close")
    sig_df = -(piv / piv.shift(5) - 1.0).bfill()
    sig_series = sig_df.stack()
    sig_series.index = pd.MultiIndex.from_arrays(
        [pd.to_datetime(sig_series.index.get_level_values(0)), sig_series.index.get_level_values(1)],
        names=["datetime", "instrument"],
    )

    # 1) Static contract violation: factor candidate without scale/calibration + infeasible_policy="hold".
    # Bypass `validate_allocation` directly into `run_cerebro` to prove the runtime catch does NOT swallow it!
    bad_cand = Candidate(
        name="bad_hold",
        expression="-($close / Ref($close, 5) - 1)",
        model="factor",
        signal_units="score",
        top_k=6,
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="mean_variance", infeasible_policy="hold", risk_window=30, min_observations=15),
    )
    rebal_dates = frozenset(dates[45::5])
    with pytest.raises(Refusal) as exc_cerebro:
        execute_cerebro(
            frame,
            sig_series,
            bad_cand,
            protocol,
            MarketClock(),
            dates[45],
            dates[95],
            opening_pool,
            rebal_dates,
            None,
            limits_df,
        )
    assert exc_cerebro.value.code == "allocation_return_scale"

    # 2) Verify `_mpo_rebalance_step_days` aligns with `rebalance_every` and runs end-to-end with `causal_grinold_kahn`.
    mpo_cand = Candidate(
        name="mpo_gk",
        expression="-($close / Ref($close, 5) - 1)",
        model="factor",
        signal_units="score",
        top_k=6,
        rebalance_every=5,
        portfolio=PortfolioSpec(
            kind="dynamic_mpo",
            expected_return_calibration="causal_grinold_kahn",
            risk_window=30,
            min_observations=15,
            min_investment=0.6,
            max_investment=0.95,
            mpo_horizon=3,
        ),
    )
    assert _mpo_rebalance_step_days(mpo_cand, protocol) == 5

    # Run via full App backtest (Qlib + internal reconciliation) to verify end-to-end audit passes.
    meta = app.datasets.register(frame, source)
    study = admit(
        app,
        TaskRequest(objective="OBS-01 causal_grinold_kahn + dynamic_mpo", dataset=meta["id"], protocol=protocol),
    )
    res = study.call("backtest.run", {"candidate": mpo_cand.model_dump(mode="json")}, call_id="rev11/obs01-mpo")
    rec = app.store.artifact(res["artifact_id"], task_id=study.id)
    assert rec["internal_reconciliation"]["numeric_checks_passed"] is True
    decisions = [d for d in rec.get("allocation_decisions", []) if (d.get("optimization") or {}).get("status") == "optimal"]
    assert decisions, "Expected optimal dynamic_mpo decisions under causal_grinold_kahn"
    opt0 = decisions[0]["optimization"]
    assert opt0["calibration_mode"] == "causal_grinold_kahn"
    assert opt0["mpo_step_days"] == 5


# ---------------------------------------------------------------------------
# SD-P1-OBS-02: float32 volume cap & +0.1 lot rounding overflow (50M–200M)
# ---------------------------------------------------------------------------


def _build_obs02_saturation_frame() -> pd.DataFrame:
    """Construct an institutional-scale frame reproducing the exact SH601975 2022-06-01 failure mechanism:
    - Large >2^24 volumes where float32($volume) * float32(0.05) rounds UP above float64(volume) * 0.05
    - Non-unit float64 adjustment factors where `(cap64 * factor) % 100 == 99.95`, triggering Qlib's `+ 0.1`
      upward rounding past the 5% ADV volume cap!
    """
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2022-05-02", periods=35)]
    # Pick factor & volume so `float64(vol) * 0.05 * factor` sits at `k * 100 + 99.95`!
    specs = [
        ("SH601975", 0.04137931034482759, 10.0, 29_000_005.0),  # vol*0.05*fac = 60,000.01 -> let's craft exact 99.95 below
        ("SH600001", 0.17391304347826086, 12.0, 17_250_003.0),
        ("SH600002", 0.08235294117647059, 8.5, 24_285_711.0),
        ("SH600003", 0.31234567890123456, 15.0, 19_209_487.0),
    ]
    rows = []
    for idx_d, d in enumerate(dates):
        for s_idx, (code, fac, base_px, base_vol) in enumerate(specs):
            px = round(base_px * (1.0 + 0.002 * math.sin(idx_d * 0.4 + s_idx)), 4)
            if code == "SH601975":
                # Guarantee `vol * 0.05 * fac == 59999.95` (0.05 traded shares below 60,000 = 600 lots!)
                # Qlib's `(deal_amount * factor + 0.1) // 100` rounds UP to 60,000 -> exceeds cap by 0.05 / fac = 1.21 shares!
                vol = 59_999.95 / (0.05 * fac)
            else:
                # Guarantee `vol * 0.05 * fac` ends at `.96` below a 100-share lot boundary!
                target_traded = 49_999.96 + 1000.0 * s_idx + 100.0 * (idx_d % 3)
                vol = target_traded / (0.05 * fac)
            rows.append(
                {
                    "date": d,
                    "instrument": code,
                    "open": px,
                    "high": round(px * 1.02, 4),
                    "low": round(px * 0.98, 4),
                    "close": round(px * 1.003, 4),
                    "volume": float(vol),
                    "factor": float(fac),
                }
            )
    return pd.DataFrame(rows)


@pytest.mark.parametrize("capital", [50_000_000.0, 200_000_000.0])
def test_obs02_zero_volume_cap_overshoot_qlib_and_cerebro_without_relaxing_audit(app, capital: float):
    frame = _build_obs02_saturation_frame()
    dates = sorted(frame["date"].unique().tolist())
    protocol = _base_protocol(
        dates,
        train_end=dates[4],
        search_start=dates[6],
        search_end=dates[24],
        accept_start=dates[25],
        accept_end=dates[-1],
        initial_cash=capital,
        max_weight=0.5,
        fee_bps=2.5,
        slippage_bps=1.0,
        execution={"volume_participation": 0.05, "impact_cost": 0.1, "impact_model": "sqrt_adv"},
    )
    cand = Candidate(
        name="obs02_cap_sat",
        expression="$close",
        model="factor",
        top_k=4,
        rebalance_every=3,
    )

    # 1) Full App / Qlib backtest + authoritative `reconcile_internal` (ZERO relaxation of audit.py!).
    meta = app.datasets.register(
        frame,
        {"kind": "simulated", "name": f"obs02_sat_{int(capital)}", "seed": 20220601},
    )
    study = admit(
        app,
        TaskRequest(objective=f"OBS-02 saturation {int(capital)}", dataset=meta["id"], protocol=protocol),
    )
    res = study.call("backtest.run", {"candidate": cand.model_dump(mode="json")}, call_id=f"rev11/obs02-{int(capital)}")
    receipt = app.store.artifact(res["artifact_id"], task_id=study.id)
    assert receipt["orders"], "Expected saturation fills to execute"
    vol_map = {(r["date"], r["instrument"]): float(r["volume"]) for _, r in frame.iterrows()}
    hit_cap_bars = 0
    for order in receipt["orders"]:
        cap64 = vol_map[(order["date"], order["instrument"])] * 0.05
        assert order["quantity"] <= cap64 + 1e-9, (
            f"Qlib fill exceeded exact float64 5% ADV cap: qty={order['quantity']} > cap64={cap64}"
        )
        if order["quantity"] >= cap64 * 0.95:
            hit_cap_bars += 1
    assert hit_cap_bars > 0, "Test must actively saturate the 5% ADV volume cap"

    audit = reconcile_internal(receipt, app.datasets)
    assert audit["checks"]["volume_cap"] is True, f"volume_cap audit failed: {audit['exceptions']}"
    assert audit["checks"]["trade_units"] is True, f"trade_units audit failed: {audit['exceptions']}"
    assert audit["numeric_checks_passed"] is True

    # 2) Cerebro engine parity under identical 50M / 200M saturation.
    opening_pool = frame[["date", "instrument"]].copy()
    opening_pool["eligible"] = True
    opening_pool["tradable"] = True
    opening_pool["reasons"] = [[] for _ in range(len(opening_pool))]
    limits_df = limit_flags(frame, protocol)
    sig = frame.set_index([pd.to_datetime(frame["date"]), frame["instrument"]])["close"].sort_index()
    sig.index.names = ["datetime", "instrument"]
    rebal = frozenset(dates[6:25:3])
    cerebro_out = execute_cerebro(
        frame,
        sig,
        cand,
        protocol,
        MarketClock(),
        dates[6],
        dates[24],
        opening_pool,
        rebal,
        None,
        limits_df,
    )
    assert cerebro_out["recorder"].orders, "Expected Cerebro saturation fills"
    for row in cerebro_out["recorder"].orders:
        qty = float(row.get("filled_quantity") or 0.0)
        if qty <= 0:
            continue
        cap64 = vol_map[(row["date"], row["instrument"])] * 0.05
        assert qty <= cap64 + 1e-9, (
            f"Cerebro fill exceeded exact float64 5% ADV cap: qty={qty} > cap64={cap64}"
        )


def test_obs02_exchange_unit_round_and_partial_sell_near_close(tmp_path: Path):
    """Directly verify PositionBoundedExchange.round_amount_by_trade_unit removes `+ 0.1` overshoot
    and rounds partial SELL fills clipped within `np.isclose(rtol=1e-5)` of held quantity."""
    import qlib

    qlib.init(provider_uri=str(tmp_path), region="cn")
    frame = _build_obs02_saturation_frame()
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    protocol = _base_protocol(dates, execution={"volume_participation": 0.05})
    cand = Candidate(name="unit_check", expression="$close", top_k=4)
    opening_pool = frame[["date", "instrument"]].copy()
    opening_pool["eligible"] = True
    opening_pool["tradable"] = True
    opening_pool["reasons"] = [[] for _ in range(len(opening_pool))]
    limits_df = limit_flags(frame, protocol)
    ex = build_exchange(
        cand,
        protocol,
        opening_pool,
        ExecutionRecorder(),
        volume_lookup=build_volume_lookup(frame),
        frame=frame,
        limits_frame=limits_df,
        freq="day",
        start_time=dates[0],
        end_time=dates[-1],
        codes=codes,
        deal_price="open",
        open_cost=0.0005,
        close_cost=0.0015,
        min_cost=0.0,
        limit_threshold=("$limit_buy", "$limit_sell"),
        volume_threshold=("cum", "$volume * 0.05"),
        trade_unit=100,
    )
    fac = float(frame.loc[frame["instrument"] == "SH601975", "factor"].iloc[0])
    vol = float(frame.loc[frame["instrument"] == "SH601975", "volume"].iloc[0])
    cap64 = vol * 0.05  # 59,999.95 / fac
    rounded = ex.round_amount_by_trade_unit(cap64, factor=fac)
    assert rounded <= cap64 + 1e-12
    assert math.isclose(rounded * fac, 59_900.0, abs_tol=1e-6)


# ---------------------------------------------------------------------------
# SD-P1-OBS-04 & SD-P1-OBS-06: abstain_no_edge featured & Search-only date cap
# ---------------------------------------------------------------------------


def test_obs04_and_obs06_abstain_featured_and_search_only_data_end_cap(app):
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=77, assets=8, days=120)
    dates = sorted(frame["date"].unique().tolist())
    meta = app.datasets.register(frame, source)
    protocol = _base_protocol(
        dates,
        train_end=dates[15],
        search_start=dates[20],
        search_end=dates[75],
        accept_start=dates[78],
        accept_end=dates[-1],
        max_weight=0.4,
    )
    req = TaskRequest(
        objective="Test abstain_no_edge featured spotlight and search-only date capping",
        dataset=meta["id"],
        metric="sharpe",
        direction="maximize",
        protocol=protocol,
    )
    study = admit(app, req)
    study_id = study.id

    # Run two distinct search backtests inside the study.
    r1 = study.call(
        "backtest.run",
        {
            "candidate": Candidate(
                name="baseline_mom",
                expression="$close / Ref($close, 5) - 1",
                top_k=4,
                rebalance_every=5,
            ).model_dump(mode="json")
        },
        call_id="rev11/bt1",
    )
    r2 = study.call(
        "backtest.run",
        {
            "candidate": Candidate(
                name="reversal_variant",
                expression="-($close / Ref($close, 5) - 1)",
                top_k=4,
                rebalance_every=5,
            ).model_dump(mode="json")
        },
        call_id="rev11/bt2",
    )

    # Complete study with abstain_no_edge (`candidate_run=None`, 0 holdout uses!).
    study.finish(
        "No net edge survives search gate; abstaining without consuming holdout.",
        [r1["artifact_id"], r2["artifact_id"]],
        candidate_run=None,
    )

    report = app.studies.report(study_id)
    # SD-P1-OBS-04: featured selects the top-scoring search variant by Sharpe while keeping nominated=False!
    s1 = float(r1["metrics"]["sharpe"])
    s2 = float(r2["metrics"]["sharpe"])
    expected_best = r1["run_id"] if s1 >= s2 else r2["run_id"]
    other_id = r2["run_id"] if expected_best == r1["run_id"] else r1["run_id"]

    assert report["featured_run"] == expected_best
    assert report["featured_reason"] == "best_search_unpromoted"
    by_id = {item["run_id"]: item for item in report["runs"]}
    assert all(item["nominated"] is False for item in report["runs"])
    assert by_id[expected_best]["featured"] is True
    assert by_id[expected_best].get("account") is not None
    assert by_id[expected_best].get("performance") is not None
    assert by_id[other_id]["featured"] is False
    assert by_id[other_id].get("account") is None

    # Explicit `?run=` override still works.
    override_report = app.studies.report(study_id, run=other_id)
    assert override_report["featured_run"] == other_id
    assert override_report["featured_reason"] == "requested"

    # SD-P1-OBS-06: Search-only report caps setup.data.end to protocol.search_end (< catalog_end!).
    setup_data = report["setup"]["data"]
    assert setup_data["search_capped"] is True
    assert setup_data["end"] == protocol.search_end
    assert setup_data["effective_end"] == protocol.search_end
    assert setup_data["catalog_end"] == dates[-1]
    assert setup_data["end"] < setup_data["catalog_end"]
