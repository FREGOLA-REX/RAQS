"""Tests for Track 1 (C3-P0a): Barra-style structural multi-factor risk model & attribution."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
import pytest

from raqs.attribution import attribute
from raqs.factor_risk import StructuralRisk, build_structural_risk_model
from raqs.risk import covariance


def _synthetic_panel(T: int = 220, N: int = 60, seed: int = 42):
    rng = np.random.default_rng(seed)
    sigma_mkt = 0.015
    sigma_idio = 0.010
    mkt_f = rng.normal(0.0, sigma_mkt, size=(T, 1))
    B_style = rng.normal(0.0, 1.0, size=(N, 3))
    B_style -= B_style.mean(axis=0, keepdims=True)
    style_f = rng.normal(0.0, 0.005, size=(T, 3))
    eps = rng.normal(0.0, sigma_idio, size=(T, N))
    returns = mkt_f + style_f @ B_style.T + eps
    caps = np.exp(rng.normal(22.0, 1.0, size=(1, N))) * np.cumprod(1.0 + returns, axis=0)
    vols = np.exp(rng.normal(14.0, 0.5, size=(T, N))) * (1.0 + 0.2 * np.abs(returns))
    closes = 10.0 * np.cumprod(1.0 + returns, axis=0)
    return returns, caps, vols, closes, mkt_f, eps


def test_structural_risk_market_intercept_zero_lag_lowrank_and_prefix_invariance():
    returns, caps, vols, closes, _, _ = _synthetic_panel(T=220, N=60, seed=42)
    pit_flags = {
        "market_cap": True,
        "industry": False,
        "value": False,
        "growth": False,
        "profitability": False,
        "leverage": False,
    }
    sr = build_structural_risk_model(
        returns,
        market_caps=caps,
        volumes=vols,
        closes=closes,
        pit_flags=pit_flags,
        as_of_index=219,
    )
    assert isinstance(sr, StructuralRisk)
    assert sr.factor_names[0] == "market"
    assert np.allclose(sr.X[:, 0], 1.0)
    assert sr.summary["min_eigenvalue"] > 0.0
    assert set(sr.summary["omitted_styles"]) == {"value", "growth", "profitability", "leverage", "industry"}
    assert sr.summary["pit_degraded"] is True
    assert sr.summary["industry_status"] == "blocked_non_pit_industry"
    assert sr.summary["liquidity_basis"] == "share_turnover"

    # Market & equal-weight variance forecast ratio within [0.70, 1.35] (proves market intercept preserved)
    sigma = sr.dense()
    w_cap = caps[-1] / caps[-1].sum()
    w_eq = np.full(60, 1.0 / 60.0)
    cap_ratio = math.sqrt(float(w_cap @ sigma @ w_cap) / float(np.var(returns[-120:] @ w_cap, ddof=1)))
    eq_ratio = math.sqrt(float(w_eq @ sigma @ w_eq) / float(np.var(returns[-120:] @ w_eq, ddof=1)))
    assert 0.70 <= cap_ratio <= 1.35
    assert 0.70 <= eq_ratio <= 1.35

    # 0-bar X_T alignment: perturbing caps at T-1 MUST update X_T
    caps_pert = caps.copy()
    caps_pert[-1, 0] *= 3.0
    sr_pert = build_structural_risk_model(
        returns,
        market_caps=caps_pert,
        volumes=vols,
        closes=closes,
        pit_flags=pit_flags,
        as_of_index=219,
    )
    assert float(np.max(np.abs(sr_pert.X - sr.X))) > 0.1

    # Low-rank vs dense quadratic form equivalence < 1e-12
    assert abs(float(w_eq @ sigma @ w_eq) - sr.quad_form_numpy(w_eq)) < 1e-12
    assert float(np.max(np.abs(sigma @ w_eq - sr.matvec(w_eq)))) < 1e-12

    # Strict prefix-truncation invariance <= 1e-12
    sr_from_full = build_structural_risk_model(
        returns, market_caps=caps, volumes=vols, closes=closes, pit_flags=pit_flags, as_of_index=150
    )
    sr_from_cut = build_structural_risk_model(
        returns[:151], market_caps=caps[:151], volumes=vols[:151], closes=closes[:151], pit_flags=pit_flags
    )
    assert float(np.max(np.abs(sr_from_full.dense() - sr_from_cut.dense()))) <= 1e-12


def test_separate_factor_and_specific_vra_no_cross_contamination_on_6x_factor_spike():
    rng = np.random.default_rng(42)
    T, N = 220, 60
    sigma_idio = 0.010
    mkt_f = rng.normal(0.0, 0.015, size=(T, 1))
    eps = rng.normal(0.0, sigma_idio, size=(T, N))
    base_caps = np.exp(rng.normal(22.0, 1.0, size=(1, N)))
    log_cap_z = (np.log(base_caps[0]) - np.mean(np.log(base_caps[0]))) / np.std(np.log(base_caps[0]))
    size_f = rng.normal(0.0, 0.006, size=(T, 1))
    returns = mkt_f + size_f * log_cap_z[None, :] + eps
    returns[-21:] = 6.0 * (mkt_f[-21:] + size_f[-21:] * log_cap_z[None, :]) + eps[-21:]
    caps = base_caps * np.cumprod(1.0 + returns, axis=0)
    vols = np.exp(rng.normal(14.0, 0.5, size=(T, N)))
    closes = 10.0 * np.cumprod(1.0 + returns, axis=0)

    sr = build_structural_risk_model(
        returns,
        market_caps=caps,
        volumes=vols,
        closes=closes,
        pit_flags={"market_cap": True, "industry": False},
    )
    # Factor VRA jumps strongly while Specific VRA and specific vol stay uncontaminated!
    assert sr.summary["vra_factor"] > 1.30
    assert sr.summary["vra_specific"] < 1.25
    mean_spec_vol_ratio = float(np.mean(np.sqrt(sr.D))) / sigma_idio
    assert 0.75 <= mean_spec_vol_ratio <= 1.25


def test_ipo_short_history_degradation_and_pit_industry_and_dollar_volume_fallback():
    returns, caps, vols, closes, _, _ = _synthetic_panel(T=180, N=40, seed=9)
    # Stock 0 is a 10-day IPO (<20 bars); Stock 1 is a 35-day IPO (<60 bars)
    returns_ipo = returns.copy()
    returns_ipo[:-10, 0] = np.nan
    returns_ipo[:-35, 1] = np.nan

    industries = np.tile(np.array(["Banks", "Tech", "Energy", "Health"], dtype=object), (180, 10))
    tier_b = {"value": np.random.default_rng(1).normal(0, 1, size=(180, 40))}
    sr = build_structural_risk_model(
        returns_ipo,
        market_caps=caps,
        volumes=vols,
        closes=closes,
        industries=industries,
        tier_b_raw=tier_b,
        pit_flags={"market_cap": True, "industry": True, "value": True, "growth": False, "profitability": False, "leverage": False},
    )
    assert np.isfinite(sr.X).all()
    assert np.isfinite(sr.F).all()
    assert np.isfinite(sr.D).all()
    assert (sr.D > 0).all()
    assert "value" in sr.factor_names
    assert sr.summary["industry_status"] == "pit_verified"
    assert any(name.startswith("industry:") for name in sr.factor_names)
    # Momentum & residual_volatility neutralized to 0 for <60-bar IPOs
    mom_col = sr.factor_names.index("momentum")
    rv_col = sr.factor_names.index("residual_volatility")
    assert sr.X[0, mom_col] == 0.0 and sr.X[1, mom_col] == 0.0
    assert sr.X[0, rv_col] == 0.0 and sr.X[1, rv_col] == 0.0

    # Dollar-volume fallback when market_cap is absent
    sr_nocap = build_structural_risk_model(
        returns,
        market_caps=None,
        volumes=vols,
        closes=closes,
        pit_flags={"market_cap": False, "industry": False},
    )
    assert sr_nocap.summary["liquidity_basis"] == "dollar_volume"
    assert "size" in sr_nocap.summary["omitted_styles"]
    assert "nonlinear_size" in sr_nocap.summary["omitted_styles"]
    assert np.isfinite(sr_nocap.dense()).all()


def test_structural_multifactor_attribution_carino_exact_and_legacy_core3_preserved():
    rng = np.random.default_rng(11)
    T, N = 90, 20
    dates = [f"2024-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}" for i in range(T)]
    codes = [f"S{j:02d}" for j in range(N)]
    ind_list = ["Banks", "Tech", "Energy", "Consumer"]
    rows, pool_rows = [], []
    prices = np.full(N, 20.0)
    for t, day in enumerate(dates):
        r_t = rng.normal(0.0005, 0.015, size=N)
        prices = prices * (1.0 + r_t)
        for j, code in enumerate(codes):
            rows.append({"date": day, "instrument": code, "open": float(prices[j]), "close": float(prices[j]), "volume": float(1e6 * (1 + 0.1 * j))})
            pool_rows.append({"date": day, "instrument": code, "eligible": True, "market_cap": float(1e9 * (j + 1)), "industry": ind_list[j % 4]})

    frame = pd.DataFrame(rows)
    pool = pd.DataFrame(pool_rows)
    positions = [{"date": day, "stocks": {codes[j]: {"weight": 0.25} for j in range(4)}} for day in dates]
    daily = [{"date": day, "return": 0.001 * ((t % 5) - 2), "cost": 0.0002} for t, day in enumerate(dates)]
    receipt = {"positions": positions, "daily": daily}
    meta_non_pit = {
        "attributes": {"fields": ["market_cap", "industry"], "source": {"kind": "public"}, "field_provenance": {"industry": {"pit_grade": "current_only", "pit_eligible": False}}},
        "source": {"kind": "public"},
    }

    # Legacy core_3style preserved identically
    core = attribute(receipt, frame, pool, metadata=meta_non_pit)
    assert core is not None
    assert core["styles"] == ["size", "momentum", "volatility"]
    assert core["industry_attribution_status"] == "blocked_non_pit_industry"
    core_sum = sum(v for k, v in core["attribution"].items() if k != "total")
    assert core_sum == pytest.approx(core["attribution"]["total"], abs=1e-12)

    # Full structural_multifactor attribution with Carino exact compounding + non-PIT omission
    struct = attribute(receipt, frame, pool, metadata=meta_non_pit, attribution_model="structural_multifactor")
    assert struct is not None
    assert struct["attribution_model"] == "structural_multifactor"
    assert "nonlinear_size" in struct["styles"]
    assert "beta" in struct["styles"]
    assert "residual_volatility" in struct["styles"]
    assert "liquidity" in struct["styles"]
    assert struct["industry_attribution_status"] == "blocked_non_pit_industry"
    assert "value" in struct["omitted_styles"]
    struct_sum = sum(v for k, v in struct["attribution"].items() if k != "total")
    assert struct_sum == pytest.approx(struct["attribution"]["total"], abs=1e-12)

    # risk.py covariance("structural_multifactor") dispatch works cleanly
    mat, meta = covariance(
        None,
        "structural_multifactor",
        1e-6,
        "test",
        structural_inputs={"frame": frame, "pool": pool, "codes": codes, "through_date": dates[-1], "metadata": meta_non_pit, "min_observations": 20},
    )
    assert mat.shape == (N, N)
    assert np.linalg.eigvalsh(mat).min() > 0
    assert meta["kind"] == "structural_multifactor"


def test_daily_exposure_cache_bit_exact_prefix_invariant_and_index_projection():
    """Verify causal daily exposure cache eliminates redundant recomputation with 0.0 bit-exact diff
    and StructuralRisk.project_series keeps external index benchmark covariance strictly structural & PSD."""
    from raqs.contracts import Refusal
    from raqs.data import simulated_research_market
    from raqs.factor_risk import build_structural_risk_from_frames

    frame, _src, _attrs, _asrc = simulated_research_market(seed=303, assets=16, days=110)
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    pool = frame[["date", "instrument"]].copy()
    pool["eligible"] = True

    cache: dict = {}
    sr_t1_cached = build_structural_risk_from_frames(
        frame, pool, codes, through_date=dates[80], risk_window=50, min_observations=20, exposure_cache=cache
    )
    misses_t1 = cache.get("_misses", 0)
    assert misses_t1 > 0
    # Second rebalance 5 sessions later MUST reuse historical daily exposures from cache!
    sr_t2_cached = build_structural_risk_from_frames(
        frame, pool, codes, through_date=dates[85], risk_window=50, min_observations=20, exposure_cache=cache
    )
    assert cache.get("_hits", 0) >= 40, f"Expected heavy daily exposure cache reuse, got hits={cache.get('_hits', 0)}"

    # Bit-exact equality against uncached build at BOTH t1 and t2!
    sr_t1_uncached = build_structural_risk_from_frames(
        frame, pool, codes, through_date=dates[80], risk_window=50, min_observations=20, exposure_cache=None
    )
    sr_t2_uncached = build_structural_risk_from_frames(
        frame, pool, codes, through_date=dates[85], risk_window=50, min_observations=20, exposure_cache=None
    )
    assert float(np.max(np.abs(sr_t1_cached.dense() - sr_t1_uncached.dense()))) == 0.0
    assert float(np.max(np.abs(sr_t2_cached.dense() - sr_t2_uncached.dense()))) == 0.0

    # Prefix-truncation invariance with cache populated (future shock cannot leak into t1)
    frame_shock = frame.copy()
    frame_shock.loc[frame_shock["date"] > dates[80], ["open", "high", "low", "close"]] *= 5.0
    sr_t1_shock = build_structural_risk_from_frames(
        frame_shock, pool, codes, through_date=dates[80], risk_window=50, min_observations=20, exposure_cache={}
    )
    assert float(np.max(np.abs(sr_t1_cached.dense() - sr_t1_shock.dense()))) == 0.0

    # External index benchmark projection stays strictly structural & PSD
    idx_ret = frame.pivot(index="date", columns="instrument", values="open").sort_index().pct_change().mean(axis=1)
    x_b, resid_var = sr_t2_cached.project_series(idx_ret, min_observations=20)
    assert x_b.shape == (len(sr_t2_cached.factor_names),)
    assert resid_var > 0.0
    X_j = np.vstack([sr_t2_cached.X, x_b[None, :]])
    D_j = np.r_[sr_t2_cached.D, resid_var]
    joint = 0.5 * (X_j @ sr_t2_cached.F @ X_j.T + np.diag(D_j) + (X_j @ sr_t2_cached.F @ X_j.T + np.diag(D_j)).T)
    assert float(np.linalg.eigvalsh(joint).min()) > 0.0
    assert float(np.max(np.abs(joint[: len(codes), : len(codes)] - sr_t2_cached.dense()))) == 0.0

    # Adversarial: insufficient aligned benchmark sessions raises Refusal("allocation_history")
    with pytest.raises(Refusal) as exc:
        sr_t2_cached.project_series(idx_ret.iloc[:5], min_observations=20)
    assert exc.value.code == "allocation_history"


def test_c3v2_project_series_dof_gate_weyl_min_eig_and_attribution_fail_closed():
    """Regression tests for C3V2-02 (K=34, Tb=20 rank-deficient projection), C3V2-06 (O(N) Weyl lower bound),
    and C3V2-07 (attribution fail-closed when metadata=None)."""
    from raqs.contracts import Refusal
    from raqs.factor_risk import StructuralRisk

    # --- C3V2-02: K=34 (1 market + 6 styles + 27 industries) with only Tb=20 sessions ---
    rng = np.random.default_rng(20261227)
    tb, k_styles, k_ind = 20, 6, 27
    k_total = 1 + k_styles + k_ind  # 34
    factor_names = (
        ("market", "size", "nonlinear_size", "beta", "momentum", "residual_volatility", "liquidity")
        + tuple(f"industry:IND{i:02d}" for i in range(k_ind))
    )
    dates_b = tuple(f"2024-03-{i + 1:02d}" for i in range(tb))
    F_ret = rng.normal(0.0, 0.01, size=(tb, k_total))
    F_ret[:, 0] = rng.normal(0.0, 0.015, size=tb)  # true market factor
    # True index = 1.0 * f_mkt + idiosyncratic noise (sd = 0.005 -> var = 2.5e-5)
    y_idx = pd.Series(1.0 * F_ret[:, 0] + rng.normal(0.0, 0.005, size=tb), index=dates_b)
    sr_wide = StructuralRisk(
        X=np.zeros((10, k_total)),
        F=np.eye(k_total) * 1e-4,
        D=np.full(10, 2e-4),
        factor_names=factor_names,
        codes=tuple(f"S{i}" for i in range(10)),
        summary={"vra_specific": 1.0},
        factor_returns=F_ret,
        factor_return_dates=dates_b,
    )
    x_b, resid_var_b, proj_info = sr_wide.project_series(y_idx, min_observations=20, return_info=True)
    assert proj_info["mode"] == "reduced_market_and_styles"
    assert len(proj_info["projected_factors"]) == 1 + k_styles
    assert 0.70 <= x_b[0] <= 1.30, f"Overfitted market beta: {x_b[0]}"
    assert np.all(x_b[1 + k_styles :] == 0.0), "Industry loadings must stay 0 under reduced projection"
    assert resid_var_b >= 5e-6, f"Residual variance collapsed under rank deficiency: {resid_var_b}"

    # --- C3V2-06: O(N) Weyl lower bound equals min(D) without dense N^3 eigvalsh ---
    ret_s, caps_s, vols_s, closes_s, _, _ = _synthetic_panel(T=100, N=20, seed=17)
    sr_weyl = build_structural_risk_model(
        ret_s, market_caps=caps_s, volumes=vols_s, closes=closes_s, min_history=30
    )
    assert sr_weyl.summary["min_eigenvalue"] == pytest.approx(float(np.min(sr_weyl.D)), rel=1e-12)
    assert sr_weyl.summary["min_eigenvalue"] > 0.0

    # --- C3V2-07: attribution.py fail-closed when metadata=None (no fabricated pit_verified!) ---
    N = 12
    dates = [f"2023-06-{d + 1:02d}" for d in range(25)] + [f"2023-07-{d + 1:02d}" for d in range(25)]
    codes = [f"S{i:02d}" for i in range(N)]
    rows, pool_rows = [], []
    px = np.full(N, 10.0)
    for _t, day in enumerate(dates):
        px = px * (1.0 + rng.normal(0.0005, 0.01, size=N))
        for i, code in enumerate(codes):
            rows.append({"date": day, "instrument": code, "open": float(px[i]), "high": float(px[i] * 1.01), "low": float(px[i] * 0.99), "close": float(px[i]), "volume": 1e5})
            pool_rows.append({"date": day, "instrument": code, "eligible": True, "market_cap": float(1e9 * (i + 1)), "industry": f"IND{i % 3}"})
    positions = [{"date": day, "stocks": {codes[j]: {"weight": 0.25} for j in range(4)}} for day in dates]
    daily = [{"date": day, "return": 0.0005, "cost": 0.0001} for day in dates]
    res_none = attribute(
        {"positions": positions, "daily": daily},
        pd.DataFrame(rows),
        pd.DataFrame(pool_rows),
        metadata=None,
        attribution_model="structural_multifactor",
    )
    assert res_none is not None
    assert res_none["industry_attribution_status"] == "blocked_non_pit_industry"
    assert res_none["industries"] is None
    assert "industry" in res_none["omitted_styles"]
    assert "size" in res_none["omitted_styles"]
    assert "nonlinear_size" in res_none["omitted_styles"]
    assert Refusal is not None
