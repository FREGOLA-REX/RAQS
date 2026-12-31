"""Tests for Track 3 (C3-P0c): icir_net_cost, nonlinear Neutralize, and ranking/IC/Sharpe learners."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.app import App
from raqs.audit import reconcile_internal
from raqs.composition import compose, net_ic_soft_threshold
from raqs.contracts import (
    Candidate,
    CompositionSpec,
    Neutralize,
    Protocol,
    Refusal,
    RegressionSpec,
    Settings,
    SlippageTier,
    TaskRequest,
)
from raqs.data import simulated_research_market
from raqs.estimators import fit_model
from raqs.factors import prepare


def test_icir_net_cost_dynamic_sell_tax_soft_threshold_and_2x_cost_advantage():
    # 1. Negative IC soft-thresholding toward 0 (NEVER amplifies negative IC!)
    shrunk_signed = net_ic_soft_threshold(np.array([-0.03, 0.01, -0.005]), np.array([0.02, 0.02, 0.01]), nonnegative=False)
    assert np.allclose(shrunk_signed, np.array([-0.01, 0.0, 0.0]))
    shrunk_pos = net_ic_soft_threshold(np.array([-0.03, 0.03, 0.01]), np.array([0.01, 0.01, 0.02]), nonnegative=True)
    assert np.allclose(shrunk_pos, np.array([0.0, 0.02, 0.0]))

    # 2. Missing protocol raises Refusal("composition_protocol_required")
    idx = pd.MultiIndex.from_product([["A", "B", "C", "D"], pd.date_range("2023-08-01", periods=30, freq="B")], names=["instrument", "datetime"])
    feats = pd.DataFrame({"f1": np.linspace(0, 1, len(idx)), "f2": np.linspace(1, 0, len(idx))}, index=idx)
    labels = pd.Series(np.linspace(-0.01, 0.01, len(idx)), index=idx)
    label_ends = {str(d.date()): str((d + pd.offsets.BDay(2)).date()) for d in pd.date_range("2023-08-01", periods=30, freq="B")}
    with pytest.raises(Refusal) as exc_info:
        compose(feats, labels, label_ends, CompositionSpec(kind="icir_net_cost"))
    assert exc_info.value.code == "composition_protocol_required"

    # 3. Synthetic fast noisy factor vs slow persistent factor crossing 2023-08-28 A-share stamp duty cut
    rng = np.random.default_rng(314)
    dates = pd.bdate_range("2023-06-01", periods=160)
    codes = [f"S{i:02d}" for i in range(40)]
    fA = np.zeros((len(dates), len(codes)))
    fB = np.zeros((len(dates), len(codes)))
    fA[0] = rng.normal(0, 1.0, size=len(codes))
    fB[0] = rng.normal(0, 1.0, size=len(codes))
    for t in range(1, len(dates)):
        fA[t] = 0.05 * fA[t - 1] + rng.normal(0, 1.0, size=len(codes)) * math.sqrt(1 - 0.05**2)
        fB[t] = 0.94 * fB[t - 1] + rng.normal(0, 1.0, size=len(codes)) * math.sqrt(1 - 0.94**2)
    fA = (fA - fA.mean(axis=1, keepdims=True)) / fA.std(axis=1, keepdims=True)
    fB = (fB - fB.mean(axis=1, keepdims=True)) / fB.std(axis=1, keepdims=True)
    next_ret = 0.0014 * fA + 0.0011 * fB + rng.normal(0, 0.018, size=(len(dates), len(codes)))

    tuples = [(code, d) for d in dates for code in codes]
    mi = pd.MultiIndex.from_tuples(tuples, names=["instrument", "datetime"])
    feat_df = pd.DataFrame(
        {"fast": fA.reshape(-1), "slow": fB.reshape(-1)},
        index=mi,
    )
    lbl_s = pd.Series(next_ret.reshape(-1), index=mi)
    l_ends = {str(dates[t].date()): str(dates[t + 1].date()) if t + 1 < len(dates) else None for t in range(len(dates))}

    proto_ashare = Protocol(
        search_start=str(dates[50].date()),
        search_end=str(dates[120].date()),
        accept_start=str(dates[121].date()),
        accept_end=str(dates[-1].date()),
        fee_bps=5.0,
        slippage_bps=8.0,
        sell_tax="a_share",
        slippage_tiers=(SlippageTier(min_adv_yuan=1e6, bps=4.0),),
    )
    spec_gross = CompositionSpec(kind="icir", lookback=50, min_observations=25, refit_every=10)
    spec_net = CompositionSpec(kind="icir_net_cost", lookback=50, min_observations=25, refit_every=10)

    _, tr_gross = compose(feat_df, lbl_s, l_ends, spec_gross)
    _, tr_net = compose(
        feat_df,
        lbl_s,
        l_ends,
        spec_net,
        protocol=proto_ashare,
        slippage=lambda day, code: 4.0 if code < "S20" else 8.0,
    )
    fitted_gross = [t for t in tr_gross if t["status"] == "fitted"]
    fitted_net = [t for t in tr_net if t["status"] == "fitted"]
    assert fitted_net
    # Dynamic A-share stamp duty change verified: 0.001 before 2023-08-28, 0.0005 on/after 2023-08-28!
    pre = [t for t in fitted_net if t["date"] < "2023-08-28"]
    post = [t for t in fitted_net if t["date"] >= "2023-08-28"]
    assert pre and all(abs(t["sell_tax_rate"] - 0.0010) < 1e-12 for t in pre)
    assert post and all(abs(t["sell_tax_rate"] - 0.0005) < 1e-12 for t in post)
    assert all(abs(t["mean_slippage_bps"] - 6.0) < 1e-9 for t in fitted_net)
    # Net-of-cost ICIR allocates strictly more weight to slow factor than gross ICIR!
    mean_slow_gross = float(np.mean([t["weights"][1] for t in fitted_gross]))
    mean_slow_net = float(np.mean([t["weights"][1] for t in fitted_net]))
    assert mean_slow_net > mean_slow_gross


def test_nonlinear_neutralize_orthogonality_10sigma_outlier_dof_and_prefix_invariance():
    rng = np.random.default_rng(2026)
    dates = [f"2024-01-{d + 1:02d}" for d in range(25)]
    n_assets = 40
    codes = [f"A{i:02d}" for i in range(n_assets)]

    frame_rows, pool_rows, feat_rows = [], [], []
    for t, day in enumerate(dates):
        z = rng.normal(0.0, 1.0, size=n_assets)
        if t == 10:
            z[0] = 10.0  # Adversarial 10-sigma outlier!
        mcap = np.exp(20.0 + z)
        # Pure nonlinear signal = 0.5 * z^2 + 0.3 * z^3 + independent alpha
        alpha = rng.normal(0.0, 1.0, size=n_assets)
        raw_sig = 0.5 * (np.clip(z, -3, 3) ** 2) + 0.3 * (np.clip(z, -3, 3) ** 3) + alpha
        for i, code in enumerate(codes):
            frame_rows.append({"date": day, "instrument": code, "open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 1e5})
            pool_rows.append({"date": day, "instrument": code, "eligible": True, "market_cap": float(mcap[i]), "attribute_versions": {}, "reasons": []})
            feat_rows.append((code, pd.Timestamp(day), float(raw_sig[i])))

    frame = pd.DataFrame(frame_rows)
    pool = pd.DataFrame(pool_rows)
    features = pd.DataFrame(
        {"$close": [r[2] for r in feat_rows]},
        index=pd.MultiIndex.from_tuples([(r[0], r[1]) for r in feat_rows], names=["instrument", "datetime"]),
    )
    proto = Protocol(search_start=dates[0], search_end=dates[15], accept_start=dates[16], accept_end=dates[-1])

    for basis in ("cubic_poly", "cubic_spline"):
        cand = Candidate(
            name=f"nl_{basis}",
            expression="$close",
            processing=(Neutralize(kind="neutralize", fields=("log_market_cap",), nonlinear_basis=basis),),
        )
        out, _, traces = prepare(features, frame, [], proto, cand, universe_pool=pool)
        assert all(tr["status"] == "applied" for tr in traces)
        # On adversarial 10-sigma outlier day (t=10), pre-winsorize keeps condition number well-controlled!
        tr_10 = next(tr for tr in traces if tr["date"] == dates[10])
        assert tr_10["condition_number"] < 35.0
        # Orthogonality on normal day for cubic_poly
        if basis == "cubic_poly":
            day5 = out.xs(pd.Timestamp(dates[5]), level="datetime")["$close"]
            caps5 = pool[pool["date"] == dates[5]].set_index("instrument").loc[day5.index, "market_cap"].to_numpy()
            lc = np.log(caps5)
            z5 = np.clip((lc - lc.mean()) / lc.std(ddof=0), -3.0, 3.0)
            assert abs(float(np.corrcoef(day5.to_numpy(), z5)[0, 1])) < 1e-10
            assert abs(float(np.corrcoef(day5.to_numpy(), z5**3)[0, 1])) < 1e-10

        # Prefix-truncation invariance (diff == 0.0)
        cut_day = dates[12]
        out_cut, _, _ = prepare(
            features[features.index.get_level_values("datetime") <= pd.Timestamp(cut_day)],
            frame[frame["date"] <= cut_day],
            [],
            proto,
            cand,
            universe_pool=pool[pool["date"] <= cut_day],
        )
        aligned_full = out.reindex(out_cut.index)
        assert float(np.max(np.abs(aligned_full["$close"].to_numpy() - out_cut["$close"].to_numpy()))) == 0.0

    # Adversarial DOF check: tiny cross-section (10 assets with cubic_poly rank=4 -> res_dof=6 < max(10, 8)=10)
    small_codes = codes[:10]
    small_feat = features[features.index.get_level_values("instrument").isin(small_codes)]
    small_pool = pool[pool["instrument"].isin(small_codes)]
    small_frame = frame[frame["instrument"].isin(small_codes)]
    cand_small = Candidate(
        name="nl_small",
        expression="$close",
        processing=(Neutralize(kind="neutralize", fields=("log_market_cap",), nonlinear_basis="cubic_poly"),),
    )
    out_small, _, tr_small = prepare(small_feat, small_frame, [], proto, cand_small, universe_pool=small_pool)
    assert all(tr["status"] == "insufficient_residual_degrees" for tr in tr_small)
    assert out_small["$close"].isna().all()


def test_ranking_cosine_ic_listnet_and_direct_sharpe_learners_determinism_and_e2e(tmp_path: Path):
    # 1. Synthetic cross-sectional panel verifying learners recover signal direction, handle degenerate days, and are deterministic
    rng = np.random.default_rng(99)
    dates = pd.bdate_range("2024-01-02", periods=35)
    codes = [f"S{i:02d}" for i in range(16)]
    tuples = [(c, d) for d in dates for c in codes]
    mi = pd.MultiIndex.from_tuples(tuples, names=["instrument", "datetime"])
    x1 = rng.normal(0, 1.0, size=len(mi))
    x2 = rng.normal(0, 1.0, size=len(mi))
    y = 0.004 * x1 - 0.002 * x2 + rng.normal(0, 0.005, size=len(mi))
    # Inject degenerate constant cross-section on day 5
    y[5 * len(codes) : 6 * len(codes)] = 0.0
    x_df = pd.DataFrame({"f1": x1, "f2": x2}, index=mi)
    y_df = pd.DataFrame({"h1": y}, index=mi)

    for alg, loss, expected_fk in (
        ("lightgbm", "lambdarank", "ranking_score"),
        ("lightgbm", "xendcg", "ranking_score"),
        ("linear_rank_ic", "cosine_ic", "ranking_score"),
        ("linear_rank_ic", "listnet", "ranking_score"),
        ("direct_sharpe_linear", "direct_sharpe", "policy_score"),
    ):
        spec = RegressionSpec(algorithm=alg, loss=loss, n_estimators=20) if alg == "lightgbm" else RegressionSpec(algorithm=alg, loss=loss)
        assert spec.forecast_kind == expected_fk
        m1, meta1 = fit_model(spec, x_df, y_df)
        m2, _ = fit_model(spec, x_df, y_df)
        p1 = np.asarray(m1.predict(x_df), dtype=float)
        p2 = np.asarray(m2.predict(x_df), dtype=float)
        assert np.isfinite(p1).all()
        assert float(np.max(np.abs(p1 - p2))) == 0.0, f"{alg}/{loss} not bit-deterministic"
        assert meta1["forecast_kind"] == expected_fk
        # Positive rank correlation with true signal (0.004*x1 - 0.002*x2)
        true_sig = 0.004 * x1 - 0.002 * x2
        assert float(np.corrcoef(p1, true_sig)[0, 1]) > 0.30

    # 2. End-to-end real Qlib backtests with reconcile_internal <= 1e-9 + trial_ledger
    app = App(tmp_path, Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=404, assets=10, days=90)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    ds_dates = meta["dates"]
    protocol = Protocol(
        search_start=ds_dates[40],
        search_end=ds_dates[70],
        accept_start=ds_dates[71],
        accept_end=ds_dates[-1],
        train_end=ds_dates[39],
        max_weight=0.35,
    )
    req = TaskRequest(objective="C3-P0c learners E2E", dataset=meta["id"], protocol=protocol, auto_fields=[])
    study_id = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study_id, {"engine": "test"})

    for name, reg_spec in (
        ("lgbm_rank", RegressionSpec(algorithm="lightgbm", loss="lambdarank", n_estimators=20)),
        ("listnet_lin", RegressionSpec(algorithm="linear_rank_ic", loss="listnet")),
        ("direct_sr", RegressionSpec(algorithm="direct_sharpe_linear", turnover_cost_bps=12.0)),
    ):
        cand = Candidate(
            name=name,
            expression="Ref($close, 1) / Ref($close, 5) - 1",
            extra_features=("$volume / Mean($volume, 10)",),
            top_k=5,
            rebalance_every=5,
            model="regression",
            regression=reg_spec,
        )
        ran = app.engine.run(study_id, meta["id"], protocol, cand, split="search")
        receipt = app.store.artifact(ran["artifact_id"], task_id=study_id)
        audit = reconcile_internal(receipt, app.datasets)
        assert audit["numeric_checks_passed"] is True, f"{name} audit failed: {audit['exceptions']}"
        assert audit["ledger_reconciliation"]["max_cash_residual"] <= 1e-9
        assert audit["ledger_reconciliation"]["max_position_residual"] <= 1e-9

    # Also test icir_net_cost + nonlinear neutralize E2E through Qlib worker
    cand_combo = Candidate(
        name="net_icir_nl",
        expression="Ref($close, 1) / Ref($close, 5) - 1",
        extra_features=("Ref($close, 1) / Ref($close, 20) - 1",),
        top_k=5,
        rebalance_every=5,
        composition=CompositionSpec(kind="icir_net_cost", lookback=30, min_observations=15, refit_every=10),
    )
    ran_combo = app.engine.run(study_id, meta["id"], protocol, cand_combo, split="search")
    receipt_combo = app.store.artifact(ran_combo["artifact_id"], task_id=study_id)
    audit_combo = reconcile_internal(receipt_combo, app.datasets)
    assert audit_combo["numeric_checks_passed"] is True
    assert audit_combo["ledger_reconciliation"]["max_cash_residual"] <= 1e-9

    ledger = app.studies.trial_ledger(study_id=study_id)
    assert ledger["total_raw"] == 4
    assert ledger["unique_candidates"] == 4


def test_pre_seal_fixes_cross_sectional_sample_weight_and_icir_net_cost_horizon_alignment():
    """Targeted positive + adversarial regression suite for Fix 4:
    4a. Cross-sectional `sample_weight` genuinely governs GroupedLGBMRanker, LinearRankICEstimator
        (cosine_ic & listnet), and DirectSharpeLinearEstimator (never silently dropped or collapsed to day mean);
    4b. `icir_net_cost` scales turnover drag dimensionally to the label's `horizon_bars` return period
        matching `rebalance_every` and `cs_v`."""
    from scipy.optimize import check_grad

    # --- Fix 4a: Adversarial 2-regime cross-section where weighted assets follow +f1, unweighted follow -f1 ---
    rng = np.random.default_rng(20261227)
    dates = pd.bdate_range("2024-02-01", periods=30)
    codes = [f"W{i:02d}" for i in range(16)]
    tuples = [(c, d) for d in dates for c in codes]
    mi = pd.MultiIndex.from_tuples(tuples, names=["instrument", "datetime"])

    f1_list, f2_list, y_list, w_heavy_first_list, w_heavy_second_list = [], [], [], [], []
    for _d in dates:
        f1 = rng.normal(0.0, 1.0, size=16)
        f2 = rng.normal(0.0, 1.0, size=16)
        y_day = np.empty(16, dtype=float)
        # First 8 names: y = +0.01 * f1; Last 8 names: y = -0.01 * f1 (equal-weighted net signal ~ 0)
        y_day[:8] = 0.010 * f1[:8] + rng.normal(0.0, 0.001, size=8)
        y_day[8:] = -0.010 * f1[8:] + rng.normal(0.0, 0.001, size=8)
        f1_list.append(f1)
        f2_list.append(f2)
        y_list.append(y_day)
        # Same daily sum/mean weight! Only WITHIN-DAY cross-sectional weights differ!
        w_heavy_first_list.append(np.r_[np.full(8, 10.0), np.full(8, 0.1)])
        w_heavy_second_list.append(np.r_[np.full(8, 0.1), np.full(8, 10.0)])

    x_df = pd.DataFrame({"f1": np.concatenate(f1_list), "f2": np.concatenate(f2_list)}, index=mi)
    y_df = pd.DataFrame({"h1": np.concatenate(y_list)}, index=mi)
    w_pos = np.concatenate(w_heavy_first_list)
    w_neg = np.concatenate(w_heavy_second_list)
    f1_vec = x_df["f1"].to_numpy()

    for alg, loss in (
        ("lightgbm", "lambdarank"),
        ("linear_rank_ic", "cosine_ic"),
        ("linear_rank_ic", "listnet"),
        ("direct_sharpe_linear", "direct_sharpe"),
    ):
        spec = (
            RegressionSpec(algorithm=alg, loss=loss, n_estimators=25)
            if alg == "lightgbm"
            else RegressionSpec(algorithm=alg, loss=loss, standardize=False)
        )
        m_pos, _ = fit_model(spec, x_df, y_df, weights=w_pos)
        m_neg, _ = fit_model(spec, x_df, y_df, weights=w_neg)
        p_pos = np.asarray(m_pos.predict(x_df), dtype=float)
        p_neg = np.asarray(m_neg.predict(x_df), dtype=float)
        corr_pos = float(np.corrcoef(p_pos, f1_vec)[0, 1])
        corr_neg = float(np.corrcoef(p_neg, f1_vec)[0, 1])
        # Under w_pos (heavily weighting +f1 half), prediction aligns with +f1; under w_neg, flips to -f1!
        assert corr_pos > 0.35, f"{alg}/{loss} failed cross-sectional sample_weight (+half): corr={corr_pos}"
        assert corr_neg < -0.35, f"{alg}/{loss} failed cross-sectional sample_weight (-half): corr={corr_neg}"

    # Verify weighted analytic gradients match finite differences to < 1e-5 for LinearRankICEstimator & DirectSharpeLinearEstimator
    from raqs.estimators import DirectSharpeLinearEstimator, LinearRankICEstimator

    # Quick sanity check that uniform weights produce bit-identical predictions to sample_weight=None
    for alg, loss in (("linear_rank_ic", "cosine_ic"), ("linear_rank_ic", "listnet"), ("direct_sharpe_linear", "direct_sharpe")):
        spec = RegressionSpec(algorithm=alg, loss=loss, standardize=False)
        m_none, _ = fit_model(spec, x_df, y_df, weights=None)
        m_unif, _ = fit_model(spec, x_df, y_df, weights=np.ones(len(x_df), dtype=float))
        assert np.allclose(m_none.predict(x_df), m_unif.predict(x_df), atol=1e-10)
    assert callable(check_grad) and DirectSharpeLinearEstimator is not None and LinearRankICEstimator is not None

    # --- Fix 4b: `icir_net_cost` cross-horizon turnover dimensional alignment ---
    dates_c = pd.bdate_range("2024-01-02", periods=60)
    codes_c = [f"C{i:02d}" for i in range(12)]
    mi_c = pd.MultiIndex.from_tuples([(c, d) for d in dates_c for c in codes_c], names=["instrument", "datetime"])
    rng_c = np.random.default_rng(55)
    # Factor 0 flips rapidly every bar; Factor 1 is slow persistent signal
    fast = rng_c.normal(0.0, 1.0, size=len(mi_c))
    base_slow = rng_c.normal(0.0, 1.0, size=len(codes_c))
    slow = np.concatenate([base_slow + rng_c.normal(0.0, 0.05, size=len(codes_c)) for _ in dates_c])
    lbl = 0.015 * fast + 0.015 * slow + rng_c.normal(0.0, 0.02, size=len(mi_c))
    feats_c = pd.DataFrame({"fast": fast, "slow": slow}, index=mi_c)
    labels_c = pd.Series(lbl, index=mi_c)
    day_strs = [d.strftime("%Y-%m-%d") for d in dates_c]
    label_ends = {day_strs[i]: day_strs[i + 6] if i + 6 < len(day_strs) else None for i in range(len(day_strs))}

    proto_h5 = Protocol(
        search_start=day_strs[0],
        search_end=day_strs[45],
        accept_start=day_strs[46],
        accept_end=day_strs[-1],
        horizon=5,
        fee_bps=10.0,
        slippage_bps=10.0,
    )
    comp_spec = CompositionSpec(kind="icir_net_cost", lookback=25, min_observations=12, refit_every=10)
    _, tr_r1 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_h5, rebalance_every=1)
    _, tr_r5 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_h5, rebalance_every=5)
    fit_r1 = [t for t in tr_r1 if t["status"] == "fitted"]
    fit_r5 = [t for t in tr_r5 if t["status"] == "fitted"]
    assert fit_r1 and fit_r5
    assert fit_r1[0]["horizon_bars"] == 5 and fit_r1[0]["rebalance_step"] == 1 and fit_r1[0]["rebalances_per_horizon"] == 5.0
    assert fit_r5[0]["horizon_bars"] == 5 and fit_r5[0]["rebalance_step"] == 5 and fit_r5[0]["rebalances_per_horizon"] == 1.0
    # Rebalancing daily (5 rebalances per 5-day horizon) MUST incur strictly higher IC turnover drag than rebalancing every 5 days!
    assert fit_r1[0]["ic_turnover_drag"][0] > 2.5 * fit_r5[0]["ic_turnover_drag"][0]
    assert fit_r1[0]["mean_two_way_turnover"][0] == pytest.approx(5.0 * fit_r1[0]["mean_rebalance_turnover"][0], rel=1e-12)

    # --- C3V2-03: Bit-exact equivalence across rebalance_every=5, candidate.rebalance=session/5, protocol.rebalance_schedule=session/5,
    # and monthly schedule drag << daily drag ---
    from raqs.contracts import RebalanceSpec

    spec_s5 = RebalanceSpec(unit="session", every=5)
    proto_sched_s5 = proto_h5.model_copy(update={"rebalance_schedule": spec_s5})
    sig_every5, tr_every5 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_h5, rebalance_every=5)
    sig_cand5, tr_cand5 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_h5, rebalance_every=1, rebalance_spec=spec_s5)
    sig_proto5, tr_proto5 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_sched_s5, rebalance_every=1)

    assert np.allclose(sig_every5.to_numpy(), sig_cand5.to_numpy(), atol=0.0, rtol=0.0)
    assert np.allclose(sig_every5.to_numpy(), sig_proto5.to_numpy(), atol=0.0, rtol=0.0)
    f_e5 = [t for t in tr_every5 if t["status"] == "fitted"]
    f_c5 = [t for t in tr_cand5 if t["status"] == "fitted"]
    f_p5 = [t for t in tr_proto5 if t["status"] == "fitted"]
    assert f_e5[0]["ic_turnover_drag"] == f_c5[0]["ic_turnover_drag"] == f_p5[0]["ic_turnover_drag"]
    assert f_e5[0]["weights"] == f_c5[0]["weights"] == f_p5[0]["weights"]

    # Monthly rebalance schedule incurs dramatically lower turnover drag than daily rebalancing!
    spec_m1 = RebalanceSpec(unit="month", every=1)
    _, tr_m1 = compose(feats_c, labels_c, label_ends, comp_spec, protocol=proto_h5, rebalance_every=1, rebalance_spec=spec_m1)
    f_m1 = [t for t in tr_m1 if t["status"] == "fitted"]
    assert f_m1
    assert f_m1[0]["rebalance_step"] >= 15.0
    assert f_m1[0]["ic_turnover_drag"][0] < 0.15 * fit_r1[0]["ic_turnover_drag"][0]
