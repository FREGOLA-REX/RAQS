"""Tests for Track 2 (C3-P0b): Institutional optimizers, contracts, low-rank risk, cache, ledger & telemetry."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pytest

from raqs.allocation import (
    _solve_dynamic_mpo_weights,
    _solve_erc_weights,
    _solve_hierarchical_weights,
    apply_bounded_frozen_projection,
    black_litterman_posterior,
    estimate_causal_phi,
    solve_erc_spinu_newton,
    solve_herc_weights,
    solve_hrp_weights,
    solve_weights,
    validate_allocation,
)
from raqs.app import App
from raqs.audit import reconcile_internal
from raqs.backtest import measured_identity, run_cost_and_delay_stress
from raqs.compute_cache import feature_cache_key, provider_cache_key
from raqs.contracts import (
    Candidate,
    MarketClock,
    PortfolioSpec,
    Protocol,
    Refusal,
    RegressionSpec,
    Settings,
    TaskRequest,
    digest,
    market_impact_rate,
)
from raqs.data import simulated_research_market
from raqs.method_catalog import catalog
from raqs.strategies import configuration


def _sample_cov(n: int = 10) -> np.ndarray:
    A = np.zeros((n, 3))
    A[:4, 0] = 1.0
    A[4:7, 1] = 1.0
    A[7:, 2] = 1.0
    vols = np.array([0.012, 0.015, 0.018, 0.020, 0.025, 0.028, 0.030, 0.010, 0.014, 0.022])[:n]
    corr = (A @ np.array([[1.0, 0.2, 0.1], [0.2, 1.0, 0.15], [0.1, 0.15, 1.0]]) @ A.T) * 0.6 + np.eye(n) * 0.4
    return np.outer(vols, vols) * corr


def test_historical_configuration_and_protocol_sha256_zero_drift():
    """Mandatory _without_c3_defaults serialization invariant: zero SHA-256 drift on all historical candidates."""
    expected = {
        "basic_factor": (
            "593d397144f36700ff91ee671d59250a03e440f8e6b1822ec2ce3e4c77784a5b",
            "66b5416d7c30cf97134b6a07c89fa095f400d8c1cd451a9bc383895c552495c4",
        ),
        "mv_lw": (
            "86d17aab6da2f04982cec89e6531ac08bb3cfb733d20ca0a4e7dfe05719317f6",
            "eea0c767a38f8eb2b46a468514578f1fd3caa5a17f7259a98a86412b7c27a875",
        ),
        "minvar_pca": (
            "d75d6ddecc78f8a47c3c5d56e1ef2f999e3cc9b545c4040429345a07d7fe6b30",
            "b79a2f525c12d95471031bd448f250b4e073df00cc196525cee112bad32413e2",
        ),
        "icir_comp": (
            "69d6e8d95aacadad17d6e5740b220c7c2b3a1de77624d4475349e41516b95842",
            "895055f65c754e0b4d948eec50df841b12d48c4de999ee8f6ac4e6cfb4e6d697",
        ),
        "neutralize_lin": (
            "dd6b72a60bf1411624d357266164b41c8ee0230d14ae1085292fc998fa2737f4",
            "2367e6e78cc84ed233eb66c674079d5e4d3b8ff1fd4bd8f68fca2956bd7e4b72",
        ),
        "lgbm_reg": (
            "ea4a14a5f1778ed467cec56701d715d345f61e7542fb1326abe34e51482e43e6",
            "a68433458b542dbd7b9940c42a50c7f9ef9a693d1d9b24eaa435ec19f0ac77db",
        ),
    }
    cands = {
        "basic_factor": {"name": "c1", "expression": "Ref($close, 1) / $close - 1"},
        "mv_lw": {
            "name": "c2",
            "expression": "$close",
            "top_k": 5,
            "portfolio": {"kind": "mean_variance", "covariance": "ledoit_wolf", "expected_return_scale": 0.001},
        },
        "minvar_pca": {
            "name": "c3",
            "expression": "$close",
            "top_k": 5,
            "portfolio": {"kind": "min_variance", "covariance": "factor_pca", "risk_factors": 3},
        },
        "icir_comp": {
            "name": "c4",
            "expression": "$close",
            "extra_features": ["$volume"],
            "composition": {"kind": "icir", "lookback": 40},
        },
        "neutralize_lin": {
            "name": "c5",
            "expression": "$close",
            "processing": [{"kind": "neutralize", "fields": ["log_market_cap"]}],
        },
        "lgbm_reg": {
            "name": "c6",
            "expression": "$close",
            "model": "regression",
            "regression": {"algorithm": "lightgbm", "n_estimators": 50},
        },
    }
    for name, raw in cands.items():
        c = Candidate.model_validate(raw)
        assert (configuration(c), digest(c)) == expected[name], f"Hash drift detected for {name}"

    p = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
    )
    assert digest(p) == "0cc6effa74f916658df3e3fd98c98284646077cc12a4f271294afcc9eb42f60f"


def test_portfolio_feasible_contract_guard_matrix_and_borrow_pit_refusal():
    # Valid specs for every C3-P0b kind
    PortfolioSpec(kind="erc", risk_budgets={"A": 0.6, "B": 0.4})
    PortfolioSpec(kind="hrp", linkage="complete")
    PortfolioSpec(kind="herc", linkage="ward", risk_clusters=4)
    PortfolioSpec(kind="black_litterman", bl_tau=0.04, bl_delta=3.0, bl_confidence=0.7, bl_view_mode="relative_top_bottom")
    PortfolioSpec(kind="dynamic_mpo", mpo_horizon=6, mpo_discount=0.97, mpo_phi_window=30, mpo_impact_surrogate="gp_quadratic", mpo_trade_deadzone_notional=5000.0)
    PortfolioSpec(kind="robust_mvo", robust_kappa=1.5, robust_theta_mode="diag_se")
    assert PortfolioSpec(kind="erc", covariance="structural_multifactor").risk_window == 252

    # Cross-parameter refusals (§5.2.1)
    with pytest.raises(ValueError, match="risk_budgets"):
        PortfolioSpec(kind="hrp", risk_budgets={"A": 1.0})
    with pytest.raises(ValueError, match="positive"):
        PortfolioSpec(kind="erc", risk_budgets={"A": -0.5})
    with pytest.raises(ValueError, match="linkage"):
        PortfolioSpec(kind="erc", linkage="ward")
    with pytest.raises(ValueError, match="risk_clusters"):
        PortfolioSpec(kind="hrp", risk_clusters=3)
    with pytest.raises(ValueError, match="Black-Litterman"):
        PortfolioSpec(kind="mean_variance", bl_confidence=0.8)
    with pytest.raises(ValueError, match="Dynamic MPO"):
        PortfolioSpec(kind="mean_variance", mpo_horizon=8)
    with pytest.raises(ValueError, match="Robust MVO"):
        PortfolioSpec(kind="mean_variance", robust_kappa=2.0)
    with pytest.raises(ValueError, match="risk_aversion"):
        PortfolioSpec(kind="erc", risk_aversion=2.0)
    with pytest.raises(ValueError, match="expected_return_scale"):
        PortfolioSpec(kind="hrp", expected_return_scale=0.001)
    with pytest.raises(ValueError, match="target_return"):
        PortfolioSpec(kind="herc", target_return=0.001)

    # validate_allocation refuses unscaled non-mean forecasts for BL / MPO / Robust MVO
    p = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        train_end="2024-01-01",
    )
    for kind in ("mean_variance", "black_litterman", "dynamic_mpo", "robust_mvo"):
        cand = Candidate(
            name="bad",
            expression="$close",
            model="regression",
            regression=RegressionSpec(algorithm="linear_rank_ic", loss="listnet"),
            portfolio=PortfolioSpec(kind=kind),
        )
        with pytest.raises(Refusal) as exc_info:
            validate_allocation(cand, p)
        assert exc_info.value.code == "allocation_forecast_kind"

    # long_short_borrow without PIT borrow fields raises Refusal("pit_borrow_unavailable")
    from raqs.universe import check_pit_requirements

    p_ls = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        account_mode="long_short_borrow",
    )
    meta_no_borrow = {"attributes": {"fields": ["market_cap"], "source": {"kind": "simulated"}}, "source": {"kind": "simulated"}}
    with pytest.raises(Refusal) as exc_borrow:
        check_pit_requirements(meta_no_borrow, protocol=p_ls)
    assert exc_borrow.value.code == "pit_borrow_unavailable"


def test_erc_spinu_and_homogeneous_clarabel_exact_at_i50_i80_and_binding_constraints():
    cov = _sample_cov(10)
    rng = np.random.default_rng(7)
    # 1. Spinu Newton exactness & multi-start uniqueness
    w_erc = solve_erc_spinu_newton(cov)
    rc = w_erc * (cov @ w_erc) / float(w_erc @ cov @ w_erc)
    assert float(np.max(np.abs(rc - 0.1))) < 1e-10
    for _ in range(5):
        w_other = solve_erc_spinu_newton(cov, x0=rng.uniform(0.1, 10.0, size=10))
        assert float(np.max(np.abs(w_other - w_erc))) < 1e-9

    # 2. Homogeneous CLARABEL ERC at I_target = 0.50 and 0.80 -> ZERO distortion!
    for i_tgt in (0.50, 0.80):
        # Force CLARABEL homogeneous conic path via non-binding industry_max={"Ind": 1.0} (zero extra L1 slack cones)
        spec_c = PortfolioSpec(kind="erc", min_investment=i_tgt, max_investment=i_tgt, industry_max={"Ind": 1.0})
        w_hom, res = _solve_erc_weights(
            cov, np.zeros(10), ["Ind"] * 10, set(range(10)), set(), spec_c, 1.0
        )
        assert res["solver"] == "CLARABEL"
        assert abs(float(w_hom.sum()) - i_tgt) < 1e-8
        rc_h = w_hom * (cov @ w_hom) / float(w_hom @ cov @ w_hom)
        assert float(np.max(np.abs(rc_h - 0.1))) < 1e-7

    # 3. Binding frozen + max_weight + max_turnover + industry_max
    prev = np.full(10, 0.085)
    prev[2] = 0.18
    # Keep prev[2] == 0.18 exact while other 9 sum to 0.77 (total = 0.95)
    prev[np.arange(10) != 2] = 0.77 / 9.0
    inds = ["Banks"] * 4 + ["Tech"] * 3 + ["Energy"] * 3
    spec_b = PortfolioSpec(
        kind="erc",
        min_investment=0.80,
        max_investment=0.95,
        max_turnover=0.35,
        industry_max={"Banks": 0.45},
    )
    w_b, res_b = _solve_erc_weights(cov, prev, inds, set(range(10)), {2}, spec_b, 0.14)
    assert abs(w_b[2] - 0.18) < 1e-8
    assert float(np.max(np.delete(w_b, 2))) <= 0.14 + 1e-6
    assert float(np.sum(np.abs(w_b - prev))) <= 0.35 + 1e-6
    assert sum(w_b[i] for i in range(4)) <= 0.45 + 1e-6
    assert res_b["max_rc_gap"] < 0.025


def test_hrp_herc_singular_matrix_counterexample_and_complex_l2_projection():
    cov = _sample_cov(10)
    # Construct singular covariance: duplicate clone + zero-variance asset
    s_sing = cov.copy()
    s_sing[1, :] = s_sing[0, :]
    s_sing[:, 1] = s_sing[:, 0]
    s_sing[9, :] = 0.0
    s_sing[:, 9] = 0.0
    assert int(np.linalg.matrix_rank(s_sing)) < 10

    w_hrp = apply_bounded_frozen_projection(solve_hrp_weights(s_sing), 0.25, 0.95, {2: 0.18})
    w_herc = apply_bounded_frozen_projection(solve_herc_weights(s_sing, n_clusters=3), 0.25, 0.95, {2: 0.18})
    for w in (w_hrp, w_herc):
        assert np.isfinite(w).all()
        assert abs(w[2] - 0.18) < 1e-12
        assert abs(float(w.sum()) - 0.95) < 1e-12
        assert float(w.max()) <= 0.25 + 1e-12

    # Complex industry_max forces CLARABEL L2 projection with explicit projection_l1_shift
    inds = ["Banks"] * 4 + ["Tech"] * 3 + ["Energy"] * 3
    spec_proj = PortfolioSpec(kind="herc", risk_clusters=3, industry_max={"Banks": 0.20})
    w_proj, res_proj = _solve_hierarchical_weights(
        cov, np.full(10, 0.095), inds, set(range(10)), set(), spec_proj, 0.25
    )
    assert sum(w_proj[i] for i in range(4)) <= 0.20 + 1e-6
    assert res_proj["projection_l1_shift"] > 0.0
    assert res_proj["solver"] == "SCIPY_HIERARCHICAL+CLARABEL"


def test_black_litterman_woodbury_boundaries_and_robust_mvo_kappa_equivalence():
    cov = _sample_cov(10)
    w_mkt = np.full(10, 0.1)
    P = np.zeros((2, 10))
    P[0, 0], P[0, 5] = 1.0, -1.0
    P[1, 3] = 1.0
    Q = np.array([0.0012, 0.0008])
    omega = np.array([1e-6, 2e-6])

    mu_wb, _ = black_litterman_posterior(cov, w_mkt, P, Q, omega, delta=2.5, tau=0.05)
    pi = 2.5 * (cov @ w_mkt)
    mu_dir = np.linalg.solve(
        np.linalg.inv(0.05 * cov) + P.T @ np.diag(1.0 / omega) @ P,
        np.linalg.inv(0.05 * cov) @ pi + P.T @ np.diag(1.0 / omega) @ Q,
    )
    assert float(np.max(np.abs(mu_wb - mu_dir))) < 1e-10

    # 100% confidence (Omega = 0): zero singularity, exact views satisfied
    mu_100, _ = black_litterman_posterior(cov, w_mkt, P, Q, np.array([0.0, 0.0]), delta=2.5, tau=0.05)
    assert float(np.max(np.abs(P @ mu_100 - Q))) < 1e-10

    # 0% confidence (Omega = inf): exact equilibrium prior recovered
    mu_0, _ = black_litterman_posterior(cov, w_mkt, P, Q, np.array([math.inf, math.inf]), delta=2.5, tau=0.05)
    assert float(np.max(np.abs(mu_0 - pi))) < 1e-12

    # Robust MVO kappa=0 == mean_variance; kappa>0 improves worst-case return
    rng = np.random.default_rng(19)
    mu_hat = rng.normal(0.0006, 0.0005, size=10)
    prev = np.full(10, 0.09)
    spec_mv = PortfolioSpec(kind="mean_variance", risk_aversion=3.0, turnover_penalty=0.0)
    spec_r0 = PortfolioSpec(kind="robust_mvo", risk_aversion=3.0, turnover_penalty=0.0, robust_kappa=0.0)
    spec_r2 = PortfolioSpec(kind="robust_mvo", risk_aversion=3.0, turnover_penalty=0.0, robust_kappa=2.0)

    w_mv, _ = solve_weights(mu_hat, cov, prev, ["A"] * 10, set(range(10)), set(), spec_mv, 0.30, obs_count=60)
    w_r0, _ = solve_weights(mu_hat, cov, prev, ["A"] * 10, set(range(10)), set(), spec_r0, 0.30, obs_count=60)
    w_r2, _ = solve_weights(mu_hat, cov, prev, ["A"] * 10, set(range(10)), set(), spec_r2, 0.30, obs_count=60)
    assert float(np.max(np.abs(w_mv - w_r0))) < 1e-6

    ev, evec = np.linalg.eigh(cov / 60.0)
    L = evec * np.sqrt(np.maximum(ev, 1e-12))[None, :]
    wc_mv = float(mu_hat @ w_mv - 2.0 * np.linalg.norm(L.T @ w_mv))
    wc_r2 = float(mu_hat @ w_r2 - 2.0 * np.linalg.norm(L.T @ w_r2))
    assert wc_r2 > wc_mv


def test_dynamic_mpo_exact_impact_parity_causal_phi_and_deadzone():
    cov = _sample_cov(6)
    rng = np.random.default_rng(123)
    alpha_hist = rng.normal(0.0, 0.002, size=(100, 6))
    for t in range(1, 100):
        alpha_hist[t] = 0.85 * alpha_hist[t - 1] + rng.normal(0.0, 0.001, size=6)
    # Prefix-truncation invariance of causal AR(1) phi
    phi_a = estimate_causal_phi(alpha_hist[:60], window=40)
    phi_b = estimate_causal_phi(alpha_hist[:60].copy(), window=40)
    assert float(np.max(np.abs(phi_a - phi_b))) == 0.0

    # Exact 1:1 parity with contracts.py:market_impact_rate for sqrt_adv (p=1.5) & quadratic (p=3.0)
    equity = 10_000_000.0
    adv = np.full(6, 50_000_000.0)
    imp_coeff = 0.50
    for model, p_exp in (("sqrt_adv", 1.5), ("quadratic", 3.0)):
        proto = Protocol(
            search_start="2024-01-02",
            search_end="2024-06-28",
            accept_start="2024-07-01",
            accept_end="2024-09-30",
            sell_tax="a_share",
            fee_bps=5.0,
            slippage_bps=2.0,
            min_fee=5.0,
            execution={"impact_cost": imp_coeff, "impact_model": model},
        )
        for dw in (0.02, 0.08, 0.15):
            fill_v = dw * equity
            exact_frac = (fill_v * market_impact_rate(proto.execution, fill_v, adv[0])) / equity
            c_imp = imp_coeff * (math.sqrt(equity / adv[0]) if model == "sqrt_adv" else (equity / adv[0]) ** 2)
            assert (c_imp * (dw**p_exp)) == pytest.approx(exact_frac, rel=1e-12)

        spec = PortfolioSpec(kind="dynamic_mpo", mpo_horizon=4, risk_aversion=2.0)
        prev = np.full(6, 0.15)
        w_mpo, res_mpo = _solve_dynamic_mpo_weights(
            alpha_hist[-1],
            cov,
            prev,
            ["A"] * 6,
            set(range(6)),
            {2},
            spec,
            0.35,
            phi=phi_a,
            c_lin=np.full(6, 0.0007),
            c_sell=0.0005,
            adv=adv,
            equity=equity,
            marks=np.full(6, 10.0),
            protocol=proto,
        )
        assert res_mpo["impact_exponent"] == p_exp
        assert abs(w_mpo[2] - prev[2]) < 1e-8

    # 2x cost stress monotonically lowers MPO turnover; explicit gp_quadratic uses p=2.0
    proto_1x = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        fee_bps=5.0,
        slippage_bps=2.0,
        execution={"impact_cost": 0.40, "impact_model": "sqrt_adv"},
    )
    proto_2x = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        fee_bps=10.0,
        slippage_bps=4.0,
        execution={"impact_cost": 0.80, "impact_model": "sqrt_adv"},
    )
    spec_gp = PortfolioSpec(kind="dynamic_mpo", mpo_horizon=5, mpo_impact_surrogate="gp_quadratic", risk_aversion=2.0)
    prev = np.full(6, 0.15)
    w_1x, r_1x = _solve_dynamic_mpo_weights(
        alpha_hist[-1], cov, prev, ["A"] * 6, set(range(6)), set(), spec_gp, 0.35,
        phi=phi_a, c_lin=np.full(6, 0.0007), c_sell=0.0005, adv=adv, equity=equity, marks=np.full(6, 10.0), protocol=proto_1x,
    )
    w_2x, r_2x = _solve_dynamic_mpo_weights(
        alpha_hist[-1], cov, prev, ["A"] * 6, set(range(6)), set(), spec_gp, 0.35,
        phi=phi_a, c_lin=np.full(6, 0.0014), c_sell=0.0005, adv=adv, equity=equity, marks=np.full(6, 10.0), protocol=proto_2x,
    )
    assert r_1x["impact_exponent"] == 2.0 and r_1x["impact_cone_mode"] == "gp_quadratic_surrogate"
    assert r_2x["target_turnover_l1"] <= r_1x["target_turnover_l1"] + 1e-6


def test_method_catalog_v3_and_cache_invalidation_for_c3(tmp_path: Path):
    cat = catalog()
    assert cat["version"] == "professional-methods-v3"
    port_ids = {row["id"] for row in cat["portfolio"]}
    assert {"erc", "hrp", "herc", "black_litterman", "dynamic_mpo", "robust_mvo"} <= port_ids
    # Out-of-scope C3-P1 methods must NOT be falsely advertised in v3 core catalog!
    assert "factor_risk_parity" not in port_ids
    comp_ids = {row["id"] for row in cat["composition"]}
    assert "icir_net_cost" in comp_ids
    assert "regime_conditional" not in comp_ids
    risk_ids = {row["id"] for row in cat["risk_models"]}
    assert "structural_multifactor" in risk_ids

    # Cache invalidation when Tier-B PIT status or nonlinear neutralization changes
    app = App(tmp_path, Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=77, assets=8, days=80)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    protocol = Protocol(search_start=dates[25], search_end=dates[60], accept_start=dates[61], accept_end=dates[-1])
    k1, _ = provider_cache_key(
        data_root=tmp_path, dataset_id=meta["id"], meta=meta, protocol=protocol, codes=meta["instruments"],
        extra_fields=["market_cap"], through_date=protocol.search_end, clock=MarketClock(),
        code_version="v1", source_bundle_sha256="a" * 64,
    )
    meta_alt = {**meta, "quality": {**(meta.get("quality") or {}), "field_pit": {"value": {"pit_grade": "pit_verified", "pit_eligible": True}}}}
    k2, _ = provider_cache_key(
        data_root=tmp_path, dataset_id=meta["id"], meta=meta_alt, protocol=protocol, codes=meta["instruments"],
        extra_fields=["market_cap"], through_date=protocol.search_end, clock=MarketClock(),
        code_version="v1", source_bundle_sha256="a" * 64,
    )
    assert k1 != k2
    fk1, _ = feature_cache_key(
        dataset_id=meta["id"], provider_key=k1, codes=meta["instruments"], extra_fields=[],
        compiled_expressions=["$close"], custom_methods=None, start_date=dates[0], end_date=protocol.search_end,
        frequency="day", qlib_version="0.9", code_version="v1", source_bundle_sha256="a" * 64, c3_config_digest=None,
    )
    fk2, _ = feature_cache_key(
        dataset_id=meta["id"], provider_key=k1, codes=meta["instruments"], extra_fields=[],
        compiled_expressions=["$close"], custom_methods=None, start_date=dates[0], end_date=protocol.search_end,
        frequency="day", qlib_version="0.9", code_version="v1", source_bundle_sha256="a" * 64, c3_config_digest="nl_cubic",
    )
    assert fk1 != fk2


def test_e2e_c3_optimizers_through_qlib_engine_audit_ledger_telemetry_and_2x_stress(tmp_path: Path):
    """End-to-end real Qlib backtest across all C3-P0a/b optimizers with reconcile_internal <= 1e-9,
    trial_ledger accounting, cold==warm measured_identity, solver telemetry, and 2x cost stress."""
    app = App(tmp_path, Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261227, assets=12, days=110)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[40],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
        train_end=dates[39],
        max_weight=0.35,
        fee_bps=5.0,
        slippage_bps=2.0,
        execution={"impact_cost": 0.10, "impact_model": "sqrt_adv"},
    )
    req = TaskRequest(objective="C3 optimizers E2E verification", dataset=meta["id"], protocol=protocol, auto_fields=[])
    study_id = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study_id, {"engine": "test"})

    configs = [
        ("erc_struct", PortfolioSpec(kind="erc", covariance="structural_multifactor", risk_window=38, min_observations=20, min_investment=0.75, max_investment=0.95)),
        ("hrp_lw", PortfolioSpec(kind="hrp", covariance="ledoit_wolf", risk_window=35, min_observations=20, min_investment=0.75, max_investment=0.95)),
        ("herc_lw", PortfolioSpec(kind="herc", risk_clusters=3, covariance="ledoit_wolf", risk_window=35, min_observations=20, min_investment=0.75, max_investment=0.95)),
        ("bl_struct", PortfolioSpec(kind="black_litterman", covariance="structural_multifactor", risk_window=38, min_observations=20, expected_return_scale=0.001, bl_confidence=0.6, min_investment=0.75, max_investment=0.95)),
        ("mpo_sqrt", PortfolioSpec(kind="dynamic_mpo", covariance="ledoit_wolf", risk_window=35, min_observations=20, expected_return_scale=0.001, mpo_horizon=4, min_investment=0.75, max_investment=0.95)),
        ("rob_mvo", PortfolioSpec(kind="robust_mvo", covariance="structural_multifactor", risk_window=38, min_observations=20, expected_return_scale=0.001, robust_kappa=1.0, min_investment=0.75, max_investment=0.95)),
    ]
    run_ids = []
    for name, port_spec in configs:
        cand = Candidate(
            name=name,
            expression="Ref($close, 1) / Ref($close, 6) - 1",
            top_k=8,
            rebalance_every=10,
            portfolio=port_spec,
        )
        ran = app.engine.run(study_id, meta["id"], protocol, cand, split="search")
        run_ids.append(ran["run_id"])
        receipt = app.store.artifact(ran["artifact_id"], task_id=study_id)
        audit = reconcile_internal(receipt, app.datasets)
        assert audit["numeric_checks_passed"] is True, f"{name} audit failed: {audit['exceptions']}"
        assert audit["ledger_reconciliation"]["max_cash_residual"] <= 1e-9
        assert audit["ledger_reconciliation"]["max_position_residual"] <= 1e-9
        assert receipt["risk_audit"]["compliant"] is True, f"{name} risk breaches: {receipt['risk_audit']['breaches']}"
        assert receipt["telemetry"]["solver_calls"] >= 1
        assert receipt["telemetry"]["solver_ms_total"] >= 0.0
        assert receipt["risk_model_summary"]["kind"] == port_spec.covariance
        assert receipt["portfolio_method_summary"]["kind"] == port_spec.kind

    # Verify report projection exposes risk_model_summary, portfolio_method_summary & structural attribution
    report = app.studies.report(study_id, run=run_ids[0])
    featured_run = next(r for r in report["runs"] if r["run_id"] == run_ids[0])
    assert featured_run["risk_model_summary"]["kind"] == "structural_multifactor"
    assert featured_run["portfolio_method_summary"]["kind"] == "erc"
    assert featured_run["performance"]["attribution"]["attribution_model"] == "structural_multifactor"

    # Verify 100% of C3 variations entered trial_ledger with unique digests
    ledger = app.studies.trial_ledger(study_id=study_id)
    assert ledger["total_raw"] >= len(configs)
    assert ledger["unique_candidates"] >= len(configs)

    # Verify Cerebro engine path with structural_multifactor + erc reconciles <= 1e-9
    proto_cerebro = protocol.model_copy(
        update={"execution": protocol.execution.model_copy(update={"engine": "cerebro"})}
    )
    req_c = TaskRequest(objective="C3 Cerebro E2E", dataset=meta["id"], protocol=proto_cerebro, auto_fields=[])
    study_c = app.studies.create(req_c.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study_c, {"engine": "test"})
    cand_c = Candidate(
        name="erc_cerebro",
        expression="Ref($close, 1) / Ref($close, 6) - 1",
        top_k=8,
        rebalance_every=10,
        portfolio=configs[0][1],
    )
    rc = app.engine.run(study_c, meta["id"], proto_cerebro, cand_c, split="search")
    ac = app.store.artifact(rc["artifact_id"], task_id=study_c)
    audit_c = reconcile_internal(ac, app.datasets)
    assert ac["engine"]["name"] == "cerebro"
    assert audit_c["numeric_checks_passed"] is True
    assert audit_c["ledger_reconciliation"]["max_cash_residual"] <= 1e-9
    assert ac["telemetry"]["solver_calls"] >= 1

    # Verify 2x real-rerun cost stress on dynamic_mpo
    cand_mpo = Candidate(name="mpo_stress", expression="Ref($close, 1) / Ref($close, 6) - 1", top_k=8, rebalance_every=10, portfolio=configs[4][1])
    stress = run_cost_and_delay_stress(app.engine, study_id, meta["id"], protocol, cand_mpo, multipliers=(1.0, 2.0), delay_bars=(0,))
    assert len(stress["scenarios"]) == 2
    assert all(s["numeric_checks_passed"] and s["max_cash_residual"] <= 1e-9 for s in stress["scenarios"])

    # Verify cold vs warm cache measured_identity bit-exactness on structural_multifactor + erc
    cand_warm = Candidate(name="erc_warm", expression="Ref($close, 1) / Ref($close, 6) - 1", top_k=8, rebalance_every=10, portfolio=configs[0][1])
    r1 = app.engine.run(study_id, meta["id"], protocol, cand_warm, split="search")
    a1 = app.store.artifact(r1["artifact_id"], task_id=study_id)
    # Create a second study to force a fresh worker run hitting the warm cache
    study2 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study2, {"engine": "test"})
    r2 = app.engine.run(study2, meta["id"], protocol, cand_warm, split="search")
    a2 = app.store.artifact(r2["artifact_id"], task_id=study2)
    assert a2["telemetry"]["provider_cache_hit"] is True
    assert measured_identity(a2) == measured_identity(a1)


def test_pre_seal_fixes_next_close_full_universe_structural_benchmark_and_bl_te_consistency():
    """Targeted positive + adversarial regression suite for the 3 allocation pre-seal fixes:
    1. `next_close` uses `values=price_field` ('close') rather than hardcoded 'open';
    2. `structural_multifactor` estimates on FULL eligible cross-section (never `top_k` subset)
       and projects external index benchmarks structurally (zero silent Ledoit-Wolf fallback);
    3. `Q-BL-01`: Black-Litterman joint posterior covariance keeps TE constraint, active variance
       of an exact benchmark replica (== 0.0), and `benchmark_figures` on ONE unified posterior."""
    import pandas as pd

    from raqs.allocation import allocate, benchmark_figures, black_litterman_joint_posterior
    from raqs.factor_risk import build_structural_risk_from_frames

    frame, _src, attrs, _asrc = simulated_research_market(seed=777, assets=16, days=110)
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    trade_day = dates[85]
    prev_day = dates[84]

    # Build eligible pool across all 16 instruments
    pool = frame[["date", "instrument"]].copy()
    pool["eligible"] = True
    if attrs is not None and "market_cap" in attrs.columns:
        pool = pool.merge(attrs[["date", "instrument", "market_cap"]], on=["date", "instrument"], how="left")

    class _MockPosition:
        def get_stock_amount_dict(self):
            return {}

        def get_cash(self):
            return 1_000_000.0

        def get_stock_price(self, code):
            return 10.0

    class _MockExchange:
        def __init__(self, px_df: pd.DataFrame, field: str):
            self.px = px_df.set_index("instrument")[field].to_dict()

        def get_deal_price(self, code, *_args, **_kwargs):
            return float(self.px[code])

        def is_stock_tradable(self, *_args, **_kwargs):
            return True

    scores = pd.Series(np.linspace(1.0, -1.0, len(codes)), index=codes)
    top_4 = codes[:4]

    # --- Fix 1: `next_close` reads `close`, invariant to arbitrary `open` perturbations ---
    proto_close = Protocol(
        search_start=dates[40],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
        max_weight=0.50,
        execution={"price": "next_close"},
    )
    cand_mv = Candidate(
        name="mv_close",
        expression="$close",
        top_k=4,
        portfolio=PortfolioSpec(kind="min_variance", covariance="ledoit_wolf", risk_window=40, min_observations=20),
    )
    day_frame = frame[frame["date"] == trade_day]
    exch_base = _MockExchange(day_frame, "close")
    w_base, opt_base = allocate(
        scores, top_4, _MockPosition(), exch_base, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame, pool, cand_mv, proto_close,
    )
    # Perturb historical `open` prices massively (only `open`, NOT `close`)
    frame_open_perturbed = frame.copy()
    rng_p = np.random.default_rng(99)
    frame_open_perturbed["open"] = frame_open_perturbed["open"] * rng_p.uniform(0.6, 1.5, size=len(frame_open_perturbed))
    w_open_pert, opt_open_pert = allocate(
        scores, top_4, _MockPosition(), exch_base, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame_open_perturbed, pool, cand_mv, proto_close,
    )
    assert max(abs(w_base[c] - w_open_pert[c]) for c in top_4) == 0.0, "next_close leaked `open` prices!"

    # Perturb historical `close` prices -> MUST change allocated weights!
    frame_close_perturbed = frame.copy()
    mask_c0 = (frame_close_perturbed["instrument"] == top_4[0]) & (frame_close_perturbed["date"] <= prev_day)
    frame_close_perturbed.loc[mask_c0, "close"] *= rng_p.uniform(0.80, 1.25, size=int(mask_c0.sum()))
    w_close_pert, _ = allocate(
        scores, top_4, _MockPosition(), exch_base, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame_close_perturbed, pool, cand_mv, proto_close,
    )
    assert max(abs(w_base[c] - w_close_pert[c]) for c in top_4) > 1e-4, "next_close did not consume `close` prices!"

    # --- Fix 2a: `structural_multifactor` estimates on FULL 16-stock eligible universe (not top_k=4!) ---
    proto_open = Protocol(
        search_start=dates[40],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
        max_weight=0.50,
    )
    cand_erc_4 = Candidate(
        name="erc_top4",
        expression="$close",
        top_k=4,
        portfolio=PortfolioSpec(kind="erc", covariance="structural_multifactor", risk_window=40, min_observations=20),
    )
    risk_cache: dict = {}
    exch_open = _MockExchange(day_frame, "open")
    _w4, opt4 = allocate(
        scores, top_4, _MockPosition(), exch_open, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame, pool, cand_erc_4, proto_open, risk_cache=risk_cache,
    )
    assert opt4["risk"]["estimation_universe_size"] == 16
    assert opt4["risk"]["dimensions"] == 4
    sr_full_ref = build_structural_risk_from_frames(
        frame, pool, codes, through_date=prev_day, risk_window=40, min_observations=20, price_field="open"
    )
    sr_sub_ref = sr_full_ref.subset(top_4)
    # Verify weights match full-universe subset ERC (NOT top_4-only distorted structural model!)
    w4_vec = np.array([_w4[c] for c in top_4])
    rc_sub = w4_vec * (sr_sub_ref.dense() @ w4_vec)
    rc_gap = float(np.max(rc_sub / rc_sub.sum()) - np.min(rc_sub / rc_sub.sum()))
    assert rc_gap < 1e-6

    # --- Fix 2b: External index benchmark + `structural_multifactor` keeps structural projection (ZERO LW fallback!) ---
    idx_rows = (
        frame.groupby("date", as_index=False)[["open", "high", "low", "close", "volume"]]
        .mean()
        .assign(instrument="BENCH_IDX")
    )
    frame_with_idx = pd.concat([frame, idx_rows], ignore_index=True)
    proto_idx = Protocol(
        search_start=dates[40],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
        max_weight=0.40,
        benchmark="BENCH_IDX",
    )
    cand_struct_te = Candidate(
        name="erc_struct_idx_te",
        expression="$close",
        top_k=8,
        portfolio=PortfolioSpec(
            kind="erc",
            covariance="structural_multifactor",
            risk_window=40,
            min_observations=20,
            max_tracking_error=0.25,
        ),
    )
    w_idx, opt_idx = allocate(
        scores, codes[:8], _MockPosition(), exch_open, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame_with_idx, pool, cand_struct_te, proto_idx, risk_cache={},
    )
    assert opt_idx["risk"]["kind"] == "structural_multifactor"
    assert opt_idx["risk"].get("benchmark_projection") == "structural_factor_projection"
    assert "benchmark_covariance_fallback" not in opt_idx["risk"]
    assert opt_idx["ex_ante_tracking_error"] <= 0.25 + 1e-6

    # --- Fix 3 (Q-BL-01): Black-Litterman joint posterior covariance unifies TE & benchmark_figures ---
    joint_prior = _sample_cov(10)
    n_act = 6
    w_mkt_6 = np.full(n_act, 1.0 / n_act)
    P_6 = np.eye(n_act)
    Q_6 = np.linspace(-0.001, 0.002, n_act)
    om_6 = np.full(n_act, 1e-4)
    mu_j, joint_bl = black_litterman_joint_posterior(joint_prior, n_act, w_mkt_6, P_6, Q_6, om_6, delta=2.5, tau=0.05)
    mu_a, cov_a = black_litterman_posterior(joint_prior[:n_act, :n_act], w_mkt_6, P_6, Q_6, om_6, delta=2.5, tau=0.05)
    assert np.allclose(mu_j, mu_a, atol=1e-13)
    assert np.allclose(joint_bl[:n_act, :n_act], cov_a, atol=1e-13)
    # Exact replica of an all-active benchmark has active variance == 0.0 under joint posterior!
    w_b_rep = np.r_[np.full(n_act, 1.0 / n_act), np.zeros(10 - n_act)]
    bm_bl = {
        "covariance": (joint_bl @ w_b_rep)[:n_act],
        "variance": float(w_b_rep @ joint_bl @ w_b_rep),
        "annualization": 252.0,
    }
    figs_rep = benchmark_figures(w_b_rep[:n_act], joint_bl[:n_act, :n_act], bm_bl, [None] * n_act)
    assert figs_rep["ex_ante_tracking_error"] < 1e-7

    # End-to-end allocate() with Black-Litterman + tight tracking_error_max on equal-weight benchmark
    cand_bl_te = Candidate(
        name="bl_te",
        expression="$close",
        top_k=16,
        portfolio=PortfolioSpec(
            kind="black_litterman",
            covariance="ledoit_wolf",
            risk_window=40,
            min_observations=20,
            expected_return_scale=0.002,
            bl_confidence=0.8,
            max_tracking_error=0.02,
        ),
    )
    w_bl_te, opt_bl_te = allocate(
        scores, codes, _MockPosition(), exch_open, pd.Timestamp(trade_day), pd.Timestamp(trade_day),
        frame, pool, cand_bl_te, proto_open,
    )
    assert opt_bl_te["ex_ante_tracking_error"] <= 0.02 + 1e-5
    assert math.isfinite(opt_bl_te["ex_ante_tracking_error"]) and opt_bl_te["ex_ante_tracking_error"] >= 0.0


def test_c3v2_erc_free_scalar_validate_contract_and_cerebro_next_close_suspension(tmp_path: Path):
    """Regression suite for C3V2-01, C3V2-04, and C3V2-05:
    - C3V2-04: Constrained ERC finds optimal weights in narrow continuous interval [0.68, 0.70] inside [0.50, 1.00];
    - C3V2-05: validate_allocation() fails fast with Refusal('allocation_contract') when Protocol.portfolio_constraints
      sets target_return for incompatible portfolio kinds (erc/hrp/herc/custom);
    - C3V2-01: Cerebro next_close matches Qlib covariance_end 1:1 (no extra 1-day lag) AND survives missing-bar
      suspended held stocks under both next_open and next_close without KeyError."""
    from raqs.contracts import PortfolioConstraints

    # --- C3V2-04: Narrow feasible interval [0.68, 0.70] inside [0.50, 1.00] ---
    cov = _sample_cov(4)
    # All 4 assets are in "Tech" (industry_max={"Tech": 0.70}) and have benchmark beta = 1.0 (c = cov @ w_eq, var_b = w_eq' cov w_eq)
    # Wait: make beta of each stock exactly 1.0 by setting benchmark covariance c_i = var_b so beta(w) = sum(w)!
    var_b = 0.0004
    bm_narrow = {
        "covariance": np.full(4, var_b, dtype=float),
        "variance": var_b,
        "annualization": 252.0,
    }
    spec_narrow = PortfolioSpec(
        kind="erc",
        min_investment=0.50,
        max_investment=1.00,
        industry_max={"Tech": 0.70},
        beta_min=0.68,
    )
    w_narrow, res_narrow = _solve_erc_weights(
        cov,
        previous=np.zeros(4),
        industries=["Tech", "Tech", "Tech", "Tech"],
        selected={0, 1, 2, 3},
        frozen=set(),
        spec=spec_narrow,
        max_weight=0.50,
        benchmark=bm_narrow,
    )
    inv_narrow = float(np.sum(w_narrow))
    assert 0.68 - 1e-5 <= inv_narrow <= 0.70 + 1e-5, f"Expected investment in [0.68, 0.70], got {inv_narrow}"
    assert res_narrow["status"] == "optimal"

    # --- C3V2-05: validate_allocation() fail-fast for Protocol.portfolio_constraints.target_return ---
    proto_tr = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        portfolio_constraints=PortfolioConstraints(target_return=0.001),
    )
    for bad_spec in (
        PortfolioSpec(kind="erc"),
        PortfolioSpec(kind="hrp"),
        PortfolioSpec(kind="herc"),
        PortfolioSpec(kind="custom", method="art-" + "a" * 24),
    ):
        cand_bad = Candidate(name=f"bad_{bad_spec.kind}", expression="$close", portfolio=bad_spec)
        with pytest.raises(Refusal) as exc:
            validate_allocation(cand_bad, proto_tr)
        assert exc.value.code == "allocation_contract"
    # Numeric envelope conflict (min_investment > max_investment) still passes pre-flight to record infeasible decisions.
    proto_env = Protocol(
        search_start="2024-01-02",
        search_end="2024-06-28",
        accept_start="2024-07-01",
        accept_end="2024-09-30",
        portfolio_constraints=PortfolioConstraints(min_investment=0.45, max_investment=0.65),
    )
    cand_env = Candidate(
        name="env_conflict",
        expression="$close",
        portfolio=PortfolioSpec(kind="min_variance", min_investment=0.80, max_investment=0.95),
    )
    validate_allocation(cand_env, proto_env)

    # --- C3V2-01: Qlib vs Cerebro next_close covariance_end parity + Cerebro suspended held stock ---
    app = App(tmp_path, Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=919, assets=10, days=100)
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    # Drop bars of code[0] on 2 mid-search dates to simulate real suspension with missing bars!
    drop_dates = {dates[55], dates[56]}
    frame_susp = frame[~((frame["instrument"] == codes[0]) & (frame["date"].isin(drop_dates)))].reset_index(drop=True)
    meta = app.datasets.register(frame_susp, source, attributes=attrs, attributes_source=attrs_source)

    proto_qlib_open = Protocol(
        search_start=dates[40],
        search_end=dates[75],
        accept_start=dates[76],
        accept_end=dates[-1],
        max_weight=0.35,
        execution={"price": "next_open", "engine": "qlib"},
    )
    proto_cerebro_close = Protocol(
        search_start=dates[40],
        search_end=dates[75],
        accept_start=dates[76],
        accept_end=dates[-1],
        max_weight=0.35,
        execution={"price": "next_close", "engine": "cerebro"},
    )
    proto_cerebro_open = Protocol(
        search_start=dates[40],
        search_end=dates[75],
        accept_start=dates[76],
        accept_end=dates[-1],
        max_weight=0.35,
        execution={"price": "next_open", "engine": "cerebro"},
    )
    cand_erc = Candidate(
        name="erc_parity",
        expression="Ref($close, 1) / Ref($close, 6) - 1",
        top_k=8,
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="erc", covariance="ledoit_wolf", risk_window=30, min_observations=15),
    )

    req_q = TaskRequest(objective="Qlib next_open", dataset=meta["id"], protocol=proto_qlib_open, auto_fields=[])
    sq = app.studies.create(req_q.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sq, {"engine": "test"})
    rq = app.engine.run(sq, meta["id"], proto_qlib_open, cand_erc, split="search")
    aq = app.store.artifact(rq["artifact_id"], task_id=sq)

    req_cc = TaskRequest(objective="Cerebro next_close", dataset=meta["id"], protocol=proto_cerebro_close, auto_fields=[])
    scc = app.studies.create(req_cc.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(scc, {"engine": "test"})
    rcc = app.engine.run(scc, meta["id"], proto_cerebro_close, cand_erc, split="search")
    acc = app.store.artifact(rcc["artifact_id"], task_id=scc)

    req_co = TaskRequest(objective="Cerebro next_open", dataset=meta["id"], protocol=proto_cerebro_open, auto_fields=[])
    sco = app.studies.create(req_co.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sco, {"engine": "test"})
    rco = app.engine.run(sco, meta["id"], proto_cerebro_open, cand_erc, split="search")
    aco = app.store.artifact(rco["artifact_id"], task_id=sco)

    # Verify Cerebro next_close matches Qlib's exact t-1 covariance_end (NO extra 1-day t-2 lag!)
    date_to_idx = {d: i for i, d in enumerate(dates)}
    q_cov_ends = {d["date"]: d["optimization"]["covariance_end"] for d in aq["allocation_decisions"] if d.get("optimization") and d["optimization"].get("covariance_end")}
    c_cov_ends = {d["date"]: d["optimization"]["covariance_end"] for d in acc["allocation_decisions"] if d.get("optimization") and d["optimization"].get("covariance_end")}
    shared_days = sorted(set(q_cov_ends) & set(c_cov_ends))
    assert len(shared_days) >= 3
    for d in shared_days:
        expected_prev = dates[date_to_idx[d] - 1]
        assert c_cov_ends[d] == expected_prev == q_cov_ends[d], (
            f"Cerebro next_close covariance_end lagged on {d}: got {c_cov_ends[d]}, expected {expected_prev}"
        )

    # Both Cerebro next_close and next_open survive suspended missing-bar stock cleanly and reconcile <= 1e-9!
    for art in (acc, aco):
        aud = reconcile_internal(art, app.datasets)
        assert aud["numeric_checks_passed"] is True, aud["exceptions"]
        assert aud["ledger_reconciliation"]["max_cash_residual"] <= 1e-9


def test_c3v3_01_next_close_causal_prefix_invariance():
    """C3V3-01 (P0): next_close allocate() anchors quotes, pool (eligible/industry/market_cap),
    is_stock_tradable, custom_weights, and slippage strictly to mark_day=t-1 while keeping covariance_end=t-1;
    tampering tomorrow t changes ZERO bits of t-1 target weights or frozen set for erc, black_litterman, dynamic_mpo."""
    import pandas as pd

    from raqs.allocation import allocate

    frame, _src, _attrs, _asrc = simulated_research_market(seed=412, assets=12, days=90)
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    trade_day = dates[60]
    prev_day = dates[59]
    pool_rows = []
    for d in dates:
        for i, c in enumerate(codes):
            pool_rows.append(
                {
                    "date": d,
                    "instrument": c,
                    "eligible": True,
                    "industry": "Tech" if i < 6 else "Fin",
                    "market_cap": float((i + 1) * 1e9),
                }
            )
    pool_base = pd.DataFrame(pool_rows)
    pool_tamp = pool_base.copy()
    mask_t = pool_tamp["date"] == trade_day
    pool_tamp.loc[mask_t & (pool_tamp["instrument"] == codes[0]), "eligible"] = False
    pool_tamp.loc[mask_t & (pool_tamp["instrument"] == codes[0]), "market_cap"] *= 50.0
    pool_tamp.loc[mask_t & (pool_tamp["instrument"] == codes[1]), "market_cap"] *= 0.05
    frame_tamp = frame.copy()
    frame_tamp.loc[(frame_tamp["date"] == trade_day) & (frame_tamp["instrument"] == codes[0]), "volume"] = 0.0

    class _DayAwareExchange:
        def __init__(self, fdf: pd.DataFrame, untradable_on: set[tuple[str, str]]):
            self._close = fdf.set_index(["date", "instrument"])["close"].to_dict()
            self._untradable = untradable_on

        def get_deal_price(self, code, start_time, end_time, direction=1):
            d = pd.Timestamp(start_time).strftime("%Y-%m-%d")
            return float(self._close[(d, code)])

        def is_stock_tradable(self, code, start_time, end_time, direction=None):
            d = pd.Timestamp(start_time).strftime("%Y-%m-%d")
            return (d, code) not in self._untradable

    class _MockPos:
        def get_stock_amount_dict(self):
            return {codes[0]: 100.0, codes[1]: 100.0}

        def get_cash(self):
            return 100_000.0

        def get_stock_price(self, code):
            return 10.0

    exch_base = _DayAwareExchange(frame, set())
    exch_tamp = _DayAwareExchange(frame_tamp, {(trade_day, codes[0])})
    scores = pd.Series(np.linspace(1.0, -1.0, len(codes)), index=codes)
    proto_nc = Protocol(
        search_start=dates[40],
        search_end=dates[75],
        accept_start=dates[76],
        accept_end=dates[-1],
        max_weight=0.35,
        execution={"price": "next_close", "engine": "cerebro"},
    )
    sig_wide = pd.DataFrame(
        {c: np.linspace(0.1 * (i + 1), 0.2 * (i + 1), len(dates)) for i, c in enumerate(codes)},
        index=dates,
    )
    slip_base = lambda d, c: 5.0  # noqa: E731
    slip_tamp = lambda d, c: 999.0 if d == trade_day else 5.0  # noqa: E731

    for pspec in (
        PortfolioSpec(kind="erc", covariance="ledoit_wolf", risk_window=30, min_observations=15),
        PortfolioSpec(
            kind="black_litterman",
            covariance="ledoit_wolf",
            risk_window=30,
            min_observations=15,
            expected_return_scale=0.002,
            bl_confidence=0.6,
        ),
        PortfolioSpec(
            kind="dynamic_mpo",
            covariance="ledoit_wolf",
            risk_window=30,
            min_observations=15,
            expected_return_scale=0.002,
            mpo_horizon=4,
        ),
    ):
        cand_nc = Candidate(name=f"nc_{pspec.kind}", expression="$close", top_k=8, portfolio=pspec)
        w_b, opt_b = allocate(
            scores,
            codes[:8],
            _MockPos(),
            exch_base,
            pd.Timestamp(trade_day),
            pd.Timestamp(trade_day),
            frame,
            pool_base,
            cand_nc,
            proto_nc,
            slippage=slip_base,
            signal_history=sig_wide,
            quote_time=pd.Timestamp(prev_day),
        )
        w_t, opt_t = allocate(
            scores,
            codes[:8],
            _MockPos(),
            exch_tamp,
            pd.Timestamp(trade_day),
            pd.Timestamp(trade_day),
            frame_tamp,
            pool_tamp,
            cand_nc,
            proto_nc,
            slippage=slip_tamp,
            signal_history=sig_wide,
            quote_time=pd.Timestamp(prev_day),
        )
        assert set(w_b) == set(w_t)
        max_dw = max(abs(w_b.get(c, 0.0) - w_t.get(c, 0.0)) for c in codes[:8])
        assert max_dw == 0.0, f"{pspec.kind} next_close leaked tomorrow t: max|dw|={max_dw}"
        assert opt_b["frozen_untradable_assets"] == opt_t["frozen_untradable_assets"]
        assert opt_b["covariance_end"] == prev_day == opt_t["covariance_end"]

    # Also verify custom portfolio method receives mark_day (t-1), never tomorrow t!
    seen_dates: list[str] = []

    def _rec_custom(call: dict) -> dict[str, float]:
        seen_dates.append(call["date"])
        return {c: 1.0 / len(call["selected"]) for c in call["selected"]}

    cand_cust = Candidate(
        name="nc_custom",
        expression="$close",
        top_k=4,
        portfolio=PortfolioSpec(kind="custom", method="art-" + "b" * 24),
    )
    allocate(
        scores,
        codes[:4],
        _MockPos(),
        exch_tamp,
        pd.Timestamp(trade_day),
        pd.Timestamp(trade_day),
        frame_tamp,
        pool_tamp,
        cand_cust,
        proto_nc,
        custom=_rec_custom,
        quote_time=pd.Timestamp(prev_day),
    )
    assert seen_dates == [prev_day]


def test_c3v4_03_cerebro_next_close_slippage_tier_reserve_invariance(tmp_path: Path):
    """C3V4-03 (P1): End-to-end Cerebro next_close with SlippageTier(member_of=...) — tampering tomorrow t's
    index membership must NOT alter t-1 close submission's reserved_cost_budget or target_quantities."""
    import pandas as pd

    from raqs.contracts import SlippageTier

    app = App(tmp_path, Settings())
    frame, src, attrs, asrc = simulated_research_market(seed=514, assets=10, days=90)
    dates = sorted(frame["date"].unique().tolist())
    codes = sorted(frame["instrument"].unique().tolist())
    rebal_day = dates[45]  # First search rebalance is dates[40], second (rebalance_every=5) is dates[45]

    # Build PIT attributes DataFrame with member_000300=True for all stocks from day 0 (index membership known causally).
    init_mem = pd.DataFrame(
        [
            {
                "instrument": c,
                "field": "member_000300",
                "value": True,
                "effective_at": f"{dates[0]}T00:00:00+08:00",
                "available_at": f"{dates[0]}T00:00:00+08:00",
            }
            for c in codes
        ]
    )
    base_attrs = pd.concat([attrs, init_mem], ignore_index=True)
    # Tampered dataset: revoke member_000300 on tomorrow `rebal_day` -> flat 200bps vs 2bps!
    rev_mem = pd.DataFrame(
        [
            {
                "instrument": c,
                "field": "member_000300",
                "value": False,
                "effective_at": f"{rebal_day}T00:00:00+08:00",
                "available_at": f"{rebal_day}T00:00:00+08:00",
            }
            for c in codes
        ]
    )
    tamp_attrs = pd.concat([base_attrs, rev_mem], ignore_index=True)

    meta_b = app.datasets.register(frame, src, attributes=base_attrs, attributes_source=asrc)
    meta_t = app.datasets.register(frame, src, attributes=tamp_attrs, attributes_source=asrc)

    proto_tier = Protocol(
        search_start=dates[40],
        search_end=dates[65],
        accept_start=dates[66],
        accept_end=dates[-1],
        max_weight=0.35,
        slippage_bps=200.0,
        slippage_tiers=(SlippageTier(member_of="000300", bps=2.0),),
        execution={"price": "next_close", "engine": "cerebro"},
    )
    cand = Candidate(
        name="nc_tier_erc",
        expression="Ref($close, 1) / Ref($close, 6) - 1",
        top_k=6,
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="erc", covariance="ledoit_wolf", risk_window=30, min_observations=15),
    )

    def _run_one(meta_id: str, label: str):
        req = TaskRequest(objective=label, dataset=meta_id, protocol=proto_tier, auto_fields=[])
        sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
        app.studies.begin(sid, {"engine": "test"})
        ran = app.engine.run(sid, meta_id, proto_tier, cand, split="search")
        return app.store.artifact(ran["artifact_id"], task_id=sid)

    art_b = _run_one(meta_b["id"], "tier_base")
    art_t = _run_one(meta_t["id"], "tier_tamp")
    dec_b = {d["date"]: d for d in art_b["allocation_decisions"]}[rebal_day]
    dec_t = {d["date"]: d for d in art_t["allocation_decisions"]}[rebal_day]
    assert dec_b["reserved_cost_budget"] == dec_t["reserved_cost_budget"], (
        f"reserved_cost_budget leaked tomorrow t membership: {dec_b['reserved_cost_budget']} vs {dec_t['reserved_cost_budget']}"
    )
    assert dec_b["target_quantities"] == dec_t["target_quantities"], (
        f"target_quantities leaked tomorrow t membership: {dec_b['target_quantities']} vs {dec_t['target_quantities']}"
    )


def test_c3v4_01_02_erc_primal_feasibility_and_solver_fallback_across_random_seeds():
    """C3V4-01 (P0) & C3V4-02 (P1):
    - Never accept an inaccurate/degenerate CLARABEL solution violating max_weight or beta_max;
    - Never short-circuit inward nudges / 14-step bisection on SolverError at boundary vertex i_hi;
    - 5/5 random covariance seeds pass under beta_max=0.45 with 0 violations;
    - 10/10 random covariance seeds pass under industry_max={'Tech': 0.70} with abs(sum(w)-0.70)<1e-4 & max_rc_gap<1e-5."""

    def _rand_cov(seed: int, n: int) -> np.ndarray:
        rng = np.random.default_rng(seed)
        a = rng.normal(0.0, 0.015, size=(n, n))
        return a @ a.T + np.diag(rng.uniform(1e-4, 4e-4, size=n))

    # 1. beta_max=0.45 across 5 random covariance seeds (equal-weight & varied-beta benchmarks -> cap=1.0 infeasible)
    for seed in range(5):
        n = 6
        cov = _rand_cov(seed, n)
        for mode in ("eq", "half", "skewed"):
            if mode == "eq":
                w_eq = np.full(n, 1.0 / n, dtype=float)
                c_vec = cov @ w_eq
                var_b = float(w_eq @ cov @ w_eq)
            elif mode == "half":
                # Constant beta=0.50 per stock -> beta(w)=0.50*sum(w) <= 0.45 => sum(w) <= 0.90 < cap_feasible=1.0!
                var_b = 0.0004
                c_vec = np.full(n, 0.50 * var_b, dtype=float)
            else:
                # Skewed betas -> cap_feasible=1.0 violates beta_max=0.45, stressing optimal_inaccurate primal gate
                var_b = 0.0004
                c_vec = np.array([0.42, 0.55, 0.75, 0.95, 1.20, 1.50], dtype=float) * var_b
            bm = {"covariance": c_vec, "variance": var_b, "annualization": 252.0}
            spec_beta = PortfolioSpec(
                kind="erc",
                min_investment=0.0,
                max_investment=1.0,
                beta_max=0.45,
            )
            w, res = _solve_erc_weights(
                cov,
                previous=np.zeros(n),
                industries=[None] * n,
                selected=set(range(n)),
                frozen=set(),
                spec=spec_beta,
                max_weight=0.50,
                benchmark=bm,
            )
            assert res["status"] == "optimal"
            assert float(np.max(w)) <= 0.50 + 1e-5, f"seed={seed} mode={mode} breached max_weight: {float(np.max(w))}"
            assert float(np.min(w)) >= -1e-6
            beta_actual = float(c_vec @ w) / var_b
            assert beta_actual <= 0.45 + 1e-5, f"seed={seed} mode={mode} breached beta_max: {beta_actual}"
            assert float(np.sum(w)) > 0.10, f"seed={seed} mode={mode} collapsed to cash: {float(np.sum(w))}"

    # 2. industry_max={"Tech": 0.70} across 10 random covariance seeds (incl. seed=3)
    for seed in range(10):
        n = 6
        cov = _rand_cov(seed, n)
        spec_ind = PortfolioSpec(
            kind="erc",
            min_investment=0.50,
            max_investment=1.00,
            industry_max={"Tech": 0.70},
        )
        w, res = _solve_erc_weights(
            cov,
            previous=np.zeros(n),
            industries=["Tech"] * n,
            selected=set(range(n)),
            frozen=set(),
            spec=spec_ind,
            max_weight=0.50,
        )
        assert res["status"] == "optimal"
        assert abs(float(np.sum(w)) - 0.70) < 1e-4, f"seed={seed} sum(w)={float(np.sum(w))}"
        assert res["max_rc_gap"] < 1e-5, f"seed={seed} max_rc_gap={res['max_rc_gap']}"
        assert float(np.max(w)) <= 0.50 + 1e-5


def test_c3v5_erc_spinu_ray_and_clarabel_finiteness_stress():
    """C3V5-01 (AQR-RC3V4-01 P0 + AQR-RC3V4-02 P1):
    - Global Spinu ray 1D convex scaling fast-path gives exact global ERC (max_rc_gap < 1e-6,
      effective_bets > n - 1e-4, finite objective_value, strict JSON serializable, zero log(0) warnings)
      on ray-feasible specs including adversarial seeds (seed=20 industry_max=0.70, seeds 6/10/12/16 beta_max=0.45);
    - Hardened CLARABEL fallback handles truly asymmetric non-ray constraints (frozen + industry_min + TE + turnover)
      with finite objective_value, strict JSON, zero log(0) warnings, and zero primal breaches."""
    import json
    import warnings

    def _rand_cov(seed: int, n: int) -> np.ndarray:
        rng = np.random.default_rng(seed)
        a = rng.normal(0.0, 0.015, size=(n, n))
        return a @ a.T + np.diag(rng.uniform(1e-4, 4e-4, size=n))

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")

        # 1. Adversarial industry_max={"Tech": 0.70} seeds (incl. seed=20)
        for seed in (0, 3, 7, 13, 20, 42, 77, 99):
            n = 6
            cov = _rand_cov(seed, n)
            spec_ind = PortfolioSpec(
                kind="erc",
                min_investment=0.50,
                max_investment=1.00,
                industry_max={"Tech": 0.70},
            )
            w, info = _solve_erc_weights(
                cov,
                previous=np.zeros(n),
                industries=["Tech"] * n,
                selected=set(range(n)),
                frozen=set(),
                spec=spec_ind,
                max_weight=0.50,
            )
            assert info["status"] == "optimal"
            assert math.isfinite(info["objective_value"]), f"seed={seed} non-finite objective: {info['objective_value']}"
            json.dumps(info, allow_nan=False)
            assert abs(float(np.sum(w)) - 0.70) < 1e-4
            assert info["max_rc_gap"] < 1e-6, f"seed={seed} max_rc_gap={info['max_rc_gap']}"
            assert info["effective_bets"] > n - 1e-4, f"seed={seed} enb={info['effective_bets']}"

        # 2. Adversarial beta_max=0.45 seeds (incl. seeds 6, 10, 12, 16)
        for seed in (0, 1, 2, 6, 10, 12, 16, 25):
            n = 6
            cov = _rand_cov(seed, n)
            w_eq = np.full(n, 1.0 / n, dtype=float)
            c_vec = cov @ w_eq
            var_b = float(w_eq @ cov @ w_eq)
            bm = {"covariance": c_vec, "variance": var_b, "annualization": 252.0}
            spec_beta = PortfolioSpec(
                kind="erc",
                min_investment=0.0,
                max_investment=1.0,
                beta_max=0.45,
            )
            w, info = _solve_erc_weights(
                cov,
                previous=np.zeros(n),
                industries=[None] * n,
                selected=set(range(n)),
                frozen=set(),
                spec=spec_beta,
                max_weight=0.50,
                benchmark=bm,
            )
            assert info["status"] == "optimal"
            assert math.isfinite(info["objective_value"]), f"seed={seed} non-finite objective: {info['objective_value']}"
            json.dumps(info, allow_nan=False)
            assert float(np.max(w)) <= 0.50 + 1e-5
            assert float(c_vec @ w) / var_b <= 0.45 + 1e-5
            assert info["max_rc_gap"] < 1e-6, f"seed={seed} max_rc_gap={info['max_rc_gap']}"
            assert info["effective_bets"] > n - 1e-4, f"seed={seed} enb={info['effective_bets']}"

        # 3. True non-ray asymmetric constraints (frozen + non-zero industry_min + max_tracking_error + turnover)
        for seed in (0, 3, 6, 10, 20):
            n = 6
            cov = _rand_cov(seed, n)
            w_eq = np.full(n, 1.0 / n, dtype=float)
            bm = {"covariance": cov @ w_eq, "variance": float(w_eq @ cov @ w_eq), "annualization": 252.0}
            prev = np.array([0.22, 0.14, 0.14, 0.14, 0.14, 0.12], dtype=float)
            inds = ["Tech", "Tech", "Tech", "Fin", "Fin", "Fin"]
            spec_asym = PortfolioSpec(
                kind="erc",
                min_investment=0.70,
                max_investment=0.95,
                industry_min={"Fin": 0.45},
                industry_max={"Tech": 0.45},
                max_turnover=0.50,
                max_tracking_error=0.18,
            )
            w, info = _solve_erc_weights(
                cov,
                previous=prev,
                industries=inds,
                selected=set(range(n)),
                frozen={0},
                spec=spec_asym,
                max_weight=0.35,
                benchmark=bm,
            )
            assert info["status"] == "optimal"
            assert math.isfinite(info["objective_value"])
            json.dumps(info, allow_nan=False)
            assert abs(w[0] - 0.22) <= 1e-5
            assert float(np.sum(w[3:])) >= 0.45 - 1e-5
            assert float(np.sum(w[:3])) <= 0.45 + 1e-5
            assert float(np.sum(w)) >= 0.70 - 1e-5 and float(np.sum(w)) <= 0.95 + 1e-5
            assert float(np.abs(w - prev).sum()) <= 0.50 + 1e-5

    div_zero_warnings = [w for w in caught if "divide by zero" in str(w.message).lower()]
    assert not div_zero_warnings, f"Unexpected divide-by-zero in log warnings: {[str(w.message) for w in div_zero_warnings]}"


def test_c3v3_02_erc_max_feasible_investment_no_cash_collapse():
    """C3V3-02 (P1): Constrained ERC maximizes feasible investment (zero 99.99% cash collapse when min_investment=0)
    for min_investment in (0.0, 0.2, 0.5) under industry_max=0.70, covers narrow bands [0.68, 0.70] and
    [0.7317, 0.7319], and fails closed on genuinely infeasible bounds."""
    cov4 = _sample_cov(4)
    for min_inv in (0.00, 0.20, 0.50):
        spec_tech = PortfolioSpec(
            kind="erc",
            min_investment=min_inv,
            max_investment=1.00,
            industry_max={"Tech": 0.70},
        )
        w_tech, res_tech = _solve_erc_weights(
            cov4,
            previous=np.zeros(4),
            industries=["Tech", "Tech", "Tech", "Tech"],
            selected={0, 1, 2, 3},
            frozen=set(),
            spec=spec_tech,
            max_weight=0.50,
        )
        assert abs(float(np.sum(w_tech)) - 0.70) < 1e-4, f"min_inv={min_inv} collapsed to sum(w)={float(np.sum(w_tech))}"
        assert res_tech["max_rc_gap"] < 1e-6

    var_b = 0.0004
    bm_unit_beta = {"covariance": np.full(4, var_b, dtype=float), "variance": var_b, "annualization": 252.0}
    for lo_band, hi_band in ((0.68, 0.70), (0.7317, 0.7319)):
        spec_band = PortfolioSpec(
            kind="erc",
            min_investment=0.50,
            max_investment=1.00,
            industry_max={"Tech": hi_band},
            beta_min=lo_band,
        )
        w_band, res_band = _solve_erc_weights(
            cov4,
            previous=np.zeros(4),
            industries=["Tech", "Tech", "Tech", "Tech"],
            selected={0, 1, 2, 3},
            frozen=set(),
            spec=spec_band,
            max_weight=0.50,
            benchmark=bm_unit_beta,
        )
        inv_band = float(np.sum(w_band))
        assert lo_band - 1e-5 <= inv_band <= hi_band + 1e-5, f"band [{lo_band},{hi_band}] got {inv_band}"
        assert abs(inv_band - hi_band) < 1e-4
        assert res_band["status"] == "optimal"

    spec_infeas = PortfolioSpec(
        kind="erc",
        min_investment=0.50,
        max_investment=1.00,
        industry_max={"Tech": 0.40},
    )
    with pytest.raises(Refusal) as exc_inf:
        _solve_erc_weights(
            cov4,
            previous=np.zeros(4),
            industries=["Tech", "Tech", "Tech", "Tech"],
            selected={0, 1, 2, 3},
            frozen=set(),
            spec=spec_infeas,
            max_weight=0.50,
        )
    assert exc_inf.value.code == "allocation_infeasible"


def test_c3v3_03_cerebro_numerical_envelope_conflict_parity_with_qlib(tmp_path: Path):
    """C3V3-03 (P1): Cerebro execute() uses constraint_values() instead of bare effective_constraints(), so
    investment and beta numerical envelope conflicts match Qlib (infeasible hold, zero engine_failed crash)."""
    from raqs.contracts import PortfolioConstraints

    app = App(tmp_path, Settings())
    frame2, src2, attrs2, asrc2 = simulated_research_market(seed=933, assets=10, days=90)
    meta2 = app.datasets.register(frame2, src2, attributes=attrs2, attributes_source=asrc2)
    dates2 = meta2["dates"]
    conflict_cases = [
        (
            "inv_conflict",
            PortfolioConstraints(min_investment=0.45, max_investment=0.65),
            PortfolioSpec(kind="min_variance", min_investment=0.80, max_investment=0.95, risk_window=30, min_observations=15),
        ),
        (
            "beta_conflict",
            PortfolioConstraints(beta_min=0.50, beta_max=0.90),
            PortfolioSpec(kind="min_variance", beta_min=1.20, beta_max=1.50, risk_window=30, min_observations=15),
        ),
    ]
    for label, hard_bounds, pspec_bad in conflict_cases:
        cand_conf = Candidate(
            name=f"conf_{label}",
            expression="Ref($close, 1) / Ref($close, 6) - 1",
            top_k=4,
            rebalance_every=10,
            portfolio=pspec_bad,
        )
        for eng in ("cerebro", "qlib"):
            proto_eng = Protocol(
                search_start=dates2[40],
                search_end=dates2[70],
                accept_start=dates2[71],
                accept_end=dates2[-1],
                max_weight=0.35,
                portfolio_constraints=hard_bounds,
                execution={"engine": eng, "price": "next_open"},
            )
            req_e = TaskRequest(objective=f"{label}_{eng}", dataset=meta2["id"], protocol=proto_eng, auto_fields=[])
            sid = app.studies.create(req_e.model_dump(mode="json"), {"engine": "test"})["study_id"]
            app.studies.begin(sid, {"engine": "test"})
            ran_e = app.engine.run(sid, meta2["id"], proto_eng, cand_conf, split="search")
            art_e = app.store.artifact(ran_e["artifact_id"], task_id=sid)
            assert not art_e["orders"], f"{eng} {label} unexpectedly emitted orders"
            assert art_e["allocation_decisions"] and all(
                d["optimization"]["status"] == "infeasible" for d in art_e["allocation_decisions"]
            ), f"{eng} {label} did not record infeasible decisions"
            assert art_e["risk_audit"]["compliant"] is False
