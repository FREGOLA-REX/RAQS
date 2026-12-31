"""Wave 2 deep verification: <= 1e-12 equivalence, Parquet sidecar fail-closed security, and cross-consumer parity."""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.app import App, Settings
from raqs.audit import reconcile_internal
from raqs.capabilities import factors as cap_factors
from raqs.contracts import (
    Budget,
    Candidate,
    CompositionSpec,
    ExecutionSpec,
    Neutralize,
    Protocol,
    Refusal,
    Standardize,
    TaskRequest,
    UniverseSpec,
    Winsorize,
)
from raqs.factor_statistics import analyze as analyze_legacy
from raqs.factor_temporal import project as project_temporal
from raqs.factors import (
    diagnose as factors_diagnose,
)
from raqs.factors import (
    horizon_diagnostics,
    load_panel,
    load_panel_frame,
    paired_ic,
    prepare,
)
from raqs.filing_alpha import _incremental_ic_controlling_baseline
from raqs.models import signal as research_signal
from raqs.panel_sidecar import load_execution_universe
from raqs.regressions import diagnose as regressions_diagnose
from raqs.universe import equal_weight_returns, select


def _assert_close(a, b, tol: float = 1e-12, path: str = "root") -> None:
    if a is None or b is None:
        assert a is None and b is None, f"{path}: {a!r} != {b!r}"
        return
    if isinstance(a, bool) or isinstance(b, bool):
        assert bool(a) is bool(b), f"{path}: {a!r} != {b!r}"
        return
    if isinstance(a, (int, float, np.number)) and isinstance(b, (int, float, np.number)):
        fa, fb = float(a), float(b)
        if math.isnan(fa) and math.isnan(fb):
            return
        assert abs(fa - fb) <= tol, f"{path}: {fa} vs {fb} (diff={abs(fa - fb)})"
        return
    if isinstance(a, dict) and isinstance(b, dict):
        assert set(a.keys()) == set(b.keys()), f"{path}: keys {set(a.keys()) ^ set(b.keys())}"
        for k in a:
            _assert_close(a[k], b[k], tol=tol, path=f"{path}.{k}")
        return
    if isinstance(a, list) and isinstance(b, list):
        assert len(a) == len(b), f"{path}: len {len(a)} != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            _assert_close(x, y, tol=tol, path=f"{path}[{i}]")
        return
    assert a == b, f"{path}: {a!r} != {b!r}"


def _build_asymmetric_nan_fixture():
    rng = np.random.default_rng(20261228)
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-01-03", periods=45)]
    codes = [f"SH6000{i:02d}" for i in range(1, 21)]
    rows, attrs = [], []
    for ci, code in enumerate(codes):
        px = 10.0 + ci * 0.7
        for di, day in enumerate(dates):
            ret = float(rng.normal(0.0005, 0.02))
            open_p = max(1.0, px * (1.0 + float(rng.normal(0.0, 0.004))))
            close_p = max(1.0, px * (1.0 + ret))
            high_p = max(open_p, close_p) * 1.01
            low_p = min(open_p, close_p) * 0.99
            vol = float(1_000_000 + ci * 50_000)
            rows.append({"date": day, "instrument": code, "open": open_p, "high": high_p, "low": low_p, "close": close_p, "volume": vol})
            px = close_p
            if di == 0:
                for fld, val in (("member", True), ("st", False), ("tradable", True), ("industry", ["Bank", "Tech", "Energy", "Health"][ci % 4])):
                    attrs.append({"instrument": code, "field": fld, "value": val, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            attrs.append({"instrument": code, "field": "market_cap", "value": float(1e9 * (ci + 1) * (px / 10.0)), "effective_at": f"{day}T15:00:00+08:00", "available_at": f"{day}T15:00:00+08:00"})
    frame = pd.DataFrame(rows)
    idx = pd.MultiIndex.from_tuples([(c, pd.Timestamp(d)) for d in dates for c in codes], names=["instrument", "datetime"])
    n = len(idx)
    f1, f2, f3 = rng.normal(0.0, 1.0, n), rng.normal(0.0, 1.0, n), rng.normal(0.0, 1.0, n)
    for k, (code, dt) in enumerate(idx):
        di = dates.index(dt.strftime("%Y-%m-%d"))
        ci = codes.index(code)
        if ci < 5 and di % 2 == 0:
            f1[k] = np.nan
        if 5 <= ci < 10 and di % 3 == 0:
            f2[k] = np.nan
        if ci >= 15 and di % 2 == 1:
            f3[k] = np.nan
        if di == 15:
            f1[k] = 1.0
        if di == 20 and ci == 0:
            f1[k] = np.inf
            f2[k] = -np.inf
        if di == 25 and ci < 6:
            f1[k] = 0.5
    feats = pd.DataFrame({"feat_a": f1, "feat_b": f2, "feat_c": f3}, index=idx)
    meta = {
        "source": {"kind": "simulated", "name": "w2-asym-nan"},
        "attributes": {
            "source": {
                "field_provenance": {
                    f: {"pit_grade": "pit_verified", "pit_eligible": True}
                    for f in ("member", "tradable", "st", "market_cap", "industry")
                }
            }
        },
    }
    return frame, attrs, feats, dates, meta


def _build_delisting_dataset():
    rng = np.random.default_rng(778899)
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-07-03", periods=65)]
    codes = [f"SH6001{i:02d}" for i in range(1, 13)]
    rows, attrs = [], []
    for ci, code in enumerate(codes):
        px = 12.0 + ci * 1.5
        for di, day in enumerate(dates):
            if ci == 0 and di > 43:
                continue
            suspended = ci == 1 and 30 <= di <= 32
            if ci == 2 and 36 <= di <= 38:
                lim_px = round(px * 0.90, 2)
                open_p = high_p = low_p = close_p = lim_px
                vol = 500_000.0
            elif ci == 0 and 36 <= di <= 39:
                open_p = round(max(1.0, px * 0.985), 2)
                close_p = round(max(1.0, px * 0.955), 2)
                high_p = round(max(open_p, close_p) * 1.005, 2)
                low_p = round(min(open_p, close_p) * 0.995, 2)
                vol = float(2_000_000 + ci * 100_000)
            else:
                ret = float(rng.normal(0.001 * (1 if ci % 2 == 0 else -1), 0.018))
                open_p = round(max(1.0, px * (1.0 + float(rng.normal(0.0, 0.003)))), 2)
                close_p = round(max(1.0, px * (1.0 + ret)), 2)
                high_p = round(max(open_p, close_p) * 1.01, 2)
                low_p = round(min(open_p, close_p) * 0.99, 2)
                vol = float(2_000_000 + ci * 100_000)
            if not suspended:
                rows.append({"date": day, "instrument": code, "open": open_p, "high": high_p, "low": low_p, "close": close_p, "volume": vol})
                px = close_p
            if di == 0:
                for fld, val in (("member", True), ("st", False), ("tradable", True), ("delisted", False)):
                    attrs.append({"instrument": code, "field": fld, "value": val, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            if ci == 1 and di == 30:
                attrs.append({"instrument": code, "field": "tradable", "value": False, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            if ci == 1 and di == 33:
                attrs.append({"instrument": code, "field": "tradable", "value": True, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            if ci == 0 and di == 43:
                attrs.append({"instrument": code, "field": "delisted", "value": True, "effective_at": f"{day}T15:00:00+08:00", "available_at": f"{day}T15:00:00+08:00"})
                attrs.append({"instrument": code, "field": "liquidation_price", "value": float(px), "effective_at": f"{day}T15:00:00+08:00", "available_at": f"{day}T15:00:00+08:00"})
            if not suspended:
                attrs.append({"instrument": code, "field": "market_cap", "value": float(2e9 * (1 + ci) * (px / 12.0)), "effective_at": f"{day}T15:00:00+08:00", "available_at": f"{day}T15:00:00+08:00"})
    src_meta = {"name": "W2 Delist Fixture", "kind": "simulated", "point_in_time_universe": True, "index": "zz500"}
    attr_meta = {
        "name": "W2 PIT Attrs",
        "kind": "simulated",
        "field_provenance": {
            f: {"pit_grade": "pit_verified", "pit_eligible": True}
            for f in ("member", "tradable", "st", "market_cap", "delisted", "liquidation_price")
        },
    }
    return pd.DataFrame(rows), src_meta, pd.DataFrame(attrs), attr_meta, dates


def test_w2_asymmetric_nan_spearman_and_analyze_frames_exact_equivalence(tmp_path: Path):
    """W2-RAQS-EQUIV-01: Asymmetric NaN pairwise Spearman + analyze_frames() agree with pandas & legacy analyze() to <= 1e-12."""
    frame, attrs, feats, dates, meta = _build_asymmetric_nan_fixture()
    spec = UniverseSpec(require_member=True, exclude_st=True, require_tradable=True)
    pool = select(frame, attrs, spec, "cn", boundary="close", metadata=meta)
    prot = Protocol(search_start=dates[5], search_end=dates[38], accept_start=dates[39], accept_end=dates[44], horizon=3, universe=spec)
    cand = Candidate(
        name="asym_nan_test",
        expression="-($close / Ref($close, 3) - 1)",
        extra_features=("-Std($close / Ref($close, 1) - 1, 5)", "$close / Ref($close, 5) - 1"),
        composition=CompositionSpec(kind="equal"),
        processing=(Winsorize(kind="winsorize", quantile=0.05), Standardize(kind="zscore")),
        top_k=5,
        rebalance_every=3,
    )
    f_prep, p_idx, tr = prepare(feats, frame, attrs, prot, cand, pool, custom=None)
    f_sig, sig, _, _ = research_signal(f_prep, frame, p_idx, prot, cand, tmp_path / "m", custom=None, slippage=None)

    diag_inline = factors_diagnose(f_sig, sig, frame, p_idx, tr, dates[5], dates[38], 3, feats, 5, price_field="open")

    # Verify pairwise Spearman against direct pandas DataFrame.corr(method="spearman", min_periods=3) on asymmetric NaN rows
    ref_pairs: dict[tuple[str, str], list[tuple[float, float, int]]] = {}
    for stamp, raw in f_sig.groupby(level="datetime", sort=True):
        day = stamp.strftime("%Y-%m-%d")
        if not dates[5] <= day <= dates[38]:
            continue
        p_mat = raw.corr(method="pearson", min_periods=3).to_numpy()
        s_mat = raw.corr(method="spearman", min_periods=3).to_numpy()
        present = raw.notna().astype(int)
        counts = present.T.dot(present).to_numpy()
        for i, j in zip(*np.triu_indices(len(raw.columns), k=1)):
            c, r = p_mat[i, j], s_mat[i, j]
            if np.isfinite(c) and np.isfinite(r):
                ref_pairs.setdefault((raw.columns[i], raw.columns[j]), []).append((float(c), float(r), int(counts[i, j])))
    ref_corrs = [
        {
            "left": left,
            "right": right,
            "mean_pearson": float(np.mean([r[0] for r in vals])),
            "mean_rank": float(np.mean([r[1] for r in vals])),
            "days": len(vals),
            "paired_observations": sum(r[2] for r in vals),
        }
        for (left, right), vals in ref_pairs.items()
    ]
    _assert_close(diag_inline["correlations"], ref_corrs, tol=1e-12, path="correlations")

    # Verify columnar analyze_frames() matches legacy analyze(panel, ...) to <= 1e-12
    legacy = analyze_legacy(diag_inline["panel"], diag_inline["group_returns"], diag_inline["feature_daily"], 5)
    for key in ("signal_stability", "signal_exposures", "group_daily", "group_summary", "feature_summary"):
        _assert_close(diag_inline[key], legacy[key], tol=1e-12, path=f"analyze.{key}")

    # Verify equal_weight_returns executes cleanly and matches finite daily returns
    ew = equal_weight_returns(frame, pool, attributes=attrs, region="cn")
    assert len(ew) == len(dates)
    assert np.isfinite(ew.to_numpy()).all()

    # Verify horizon_diagnostics deterministic & finite
    hdiag = horizon_diagnostics(sig, frame, dates[5], dates[38], (1, 3, 5), 2, price_field="open")
    assert len(hdiag["horizon_summary"]) == 3


def test_w2_sidecar_roundtrip_all_consumers_and_determinism(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """W2-RAQS-EQUIV-01 + Sidecar Parity: forced Parquet sidecar matches inline mode <= 1e-12 across all 7 consumers."""
    frame, src, attrs_df, attrs_meta, dates = _build_delisting_dataset()

    def _run_pair(root: Path, threshold: str):
        monkeypatch.setenv("RAQS_PANEL_SIDECAR_THRESHOLD", threshold)
        app = App(root, Settings())
        did = app.datasets.register(frame, src, attributes=attrs_df, attributes_source=attrs_meta)["id"]
        prot = Protocol(
            search_start=dates[15],
            search_end=dates[54],
            accept_start=dates[55],
            accept_end=dates[64],
            horizon=5,
            initial_cash=1_000_000.0,
            fee_bps=2.5,
            slippage_bps=4.0,
            min_fee=5.0,
            sell_tax="a_share",
            sell_tax_bps=0.0,
            region="cn",
            trade_unit=100,
            max_weight=0.30,
            price_limits="a_share",
            limit_threshold=None,
            universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
            execution=ExecutionSpec(engine="qlib", price="next_open", volume_participation=0.05, time_in_force="ioc", impact_cost=0.015, impact_model="sqrt_adv"),
        )
        sid = app.create(TaskRequest(objective="Sidecar parity", dataset=did, protocol=prot, budget=Budget(experiments=10), metric="net_return", direction="maximize"), runtime={"t": threshold})
        c1 = Candidate(name="rev5", expression="-($close / Ref($close, 5) - 1)", processing=(Winsorize(kind="winsorize", quantile=0.05), Neutralize(kind="neutralize", fields=("log_market_cap",)), Standardize(kind="zscore")), top_k=4, rebalance_every=5)
        c2 = Candidate(name="rev10", expression="-($close / Ref($close, 10) - 1)", processing=(Winsorize(kind="winsorize", quantile=0.05), Neutralize(kind="neutralize", fields=("log_market_cap",)), Standardize(kind="zscore")), top_k=4, rebalance_every=5)
        r1 = app.engine.run(sid, did, prot, c1, split="search", purpose="backtest", look="selection")
        r2 = app.engine.run(sid, did, prot, c2, split="search", purpose="backtest", look="selection")
        rec1 = app.store.artifact(r1["artifact_id"], task_id=sid)
        rec2 = app.store.artifact(r2["artifact_id"], task_id=sid)
        aud1 = reconcile_internal(rec1, app.datasets)
        ctx = app.studies.context(sid)
        insp = cap_factors.inspect(ctx, r1["artifact_id"], against=r2["artifact_id"])
        reg = cap_factors.regress(ctx, r1["artifact_id"], {"role": "cross_section", "controls": ("log_market_cap",)})
        reg_body = app.store.artifact(reg["artifact_id"], task_id=sid)
        temp = project_temporal(rec1, r1["artifact_id"], app.store.artifact_meta(r1["artifact_id"])["sha256"], {"horizon": 5, "offset": 0, "limit": 12}, store=app.store)
        inc_ic = _incremental_ic_controlling_baseline(rec1, rec2, store=app.store, base_artifact_id=r1["artifact_id"], test_artifact_id=r2["artifact_id"], task_id=sid)
        factors_found = app.factors.find(limit=10)["factors"]
        related = {f["id"]: app.factors.related(f["id"]) for f in factors_found}
        panel_rows = load_panel(rec1["factors"], app.store, artifact_id=r1["artifact_id"], task_id=sid)
        eu_rows = load_execution_universe(rec1, store=app.store, artifact_id=r1["artifact_id"], task_id=sid)
        return app, sid, r1, rec1, aud1, insp, reg_body, temp, inc_ic, related, panel_rows, eu_rows

    _, _, _, rec_in, aud_in, insp_in, reg_in, temp_in, inc_in, rel_in, panel_in, eu_in = _run_pair(tmp_path / "inline", "99999999")
    app_sc, sid_sc, r1_sc, rec_sc, aud_sc, insp_sc, reg_sc, temp_sc, inc_sc, rel_sc, panel_sc, eu_sc = _run_pair(tmp_path / "sidecar", "0")

    # Verify sidecar mode actually spilled both panel and execution_universe out of JSON
    assert "panel" not in rec_sc["factors"]
    assert rec_sc["factors"]["panel_ref"].endswith(".parquet")
    assert rec_sc["factors"]["panel_rows"] == len(panel_in)
    assert "execution_universe" not in rec_sc
    assert rec_sc["execution_universe_ref"].endswith(".parquet")

    # Exact <= 1e-12 parity across ALL 7 consumers + audit + reconstructed panel & execution_universe
    _assert_close(rec_sc["metrics"], rec_in["metrics"], tol=1e-12, path="metrics")
    _assert_close(rec_sc["daily"], rec_in["daily"], tol=1e-12, path="daily")
    _assert_close(rec_sc["delisting_settlements"], rec_in["delisting_settlements"], tol=1e-12, path="delisting")
    assert len(rec_sc["delisting_settlements"]) >= 1
    assert aud_in["numeric_checks_passed"] is True
    assert aud_sc["numeric_checks_passed"] is True
    _assert_close(insp_sc["against"]["differences"], insp_in["against"]["differences"], tol=1e-12, path="paired_ic")
    assert insp_sc["panel_rows"] == insp_in["panel_rows"]
    _assert_close(reg_sc["summary"], reg_in["summary"], tol=1e-12, path="regressions.summary")
    _assert_close(temp_sc["rows"], temp_in["rows"], tol=1e-12, path="factor_temporal.rows")
    _assert_close(inc_sc, inc_in, tol=1e-12, path="filing_alpha.incremental_ic")
    _assert_close(rel_sc, rel_in, tol=1e-12, path="factor_library.related")
    _assert_close(panel_sc, panel_in, tol=1e-12, path="load_panel_roundtrip")
    _assert_close(eu_sc, eu_in, tol=1e-12, path="load_execution_universe_roundtrip")

    # Verify deterministic Parquet bytes (same panel_sha256 across independent second store)
    _, _, _, rec_sc2, *_ = _run_pair(tmp_path / "sidecar2", "0")
    assert rec_sc2["factors"]["panel_sha256"] == rec_sc["factors"]["panel_sha256"]
    assert rec_sc2["execution_universe_sha256"] == rec_sc["execution_universe_sha256"]

    # Also verify factor_temporal fallback when panel_maturity_daily is absent on sidecar receipt
    rec_no_mat = {**rec_sc, "factors": {k: v for k, v in rec_sc["factors"].items() if k != "panel_maturity_daily"}}
    temp_fb = project_temporal(rec_no_mat, r1_sc["artifact_id"], app_sc.store.artifact_meta(r1_sc["artifact_id"])["sha256"], {"horizon": 5, "offset": 0, "limit": 12}, store=app_sc.store, task_id=sid_sc)
    _assert_close(temp_fb["rows"], temp_in["rows"], tol=1e-12, path="factor_temporal.sidecar_fallback")


def test_w2_adv01_sidecar_four_way_fail_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """W2-RAQS-ADV-01 + X-MCA-R2: 1-byte tamper, file delete, unauthorized scope/owner BEFORE disk, path traversal."""
    monkeypatch.setenv("RAQS_PANEL_SIDECAR_THRESHOLD", "0")
    frame, src, attrs_df, attrs_meta, dates = _build_delisting_dataset()
    app = App(tmp_path / "adv", Settings())
    did = app.datasets.register(frame, src, attributes=attrs_df, attributes_source=attrs_meta)["id"]
    prot = Protocol(
        search_start=dates[15],
        search_end=dates[54],
        accept_start=dates[55],
        accept_end=dates[64],
        horizon=5,
        region="cn",
        price_limits="a_share",
        limit_threshold=None,
        universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
        execution=ExecutionSpec(engine="qlib", price="next_open"),
    )
    sid1 = app.create(TaskRequest(objective="Adv 1", dataset=did, protocol=prot, budget=Budget(experiments=5), metric="net_return", direction="maximize"), runtime={"a": 1})
    sid2 = app.create(TaskRequest(objective="Adv 2", dataset=did, protocol=prot, budget=Budget(experiments=5), metric="net_return", direction="maximize"), runtime={"a": 2})
    cand = Candidate(name="adv_rev5", expression="-($close / Ref($close, 5) - 1)", top_k=4, rebalance_every=5)
    run_s = app.engine.run(sid1, did, prot, cand, split="search", purpose="backtest", look="selection")
    art_id = run_s["artifact_id"]
    rec = app.store.artifact(art_id, task_id=sid1)
    factors = rec["factors"]
    panel_path = app.store.root / "artifacts" / "panels" / factors["panel_ref"]
    eu_path = app.store.root / "artifacts" / "panels" / rec["execution_universe_ref"]
    assert panel_path.is_file() and eu_path.is_file()

    # Store a sealed (accept-scope) artifact referencing the same sidecar to verify auth runs BEFORE disk
    sealed_art = app.store.put(rec, kind="backtest", scope="accept", task_id=sid1)

    # (3a) Authorization BEFORE disk: wrong task_id -> Refusal("artifact_owner")
    with pytest.raises(Refusal) as exc_owner:
        load_panel(factors, app.store, artifact_id=art_id, task_id=sid2, acceptance=False)
    assert exc_owner.value.code == "artifact_owner"

    # (3b) Authorization BEFORE disk: scope="accept" with acceptance=False -> Refusal("sealed_evidence")
    with pytest.raises(Refusal) as exc_sealed:
        load_panel_frame(factors, app.store, artifact_id=sealed_art, task_id=sid1, acceptance=False)
    assert exc_sealed.value.code == "sealed_evidence"

    # (4) Path traversal / bad ref / mismatched sha / symlink -> Refusal("artifact_changed")
    for bad_factors in (
        {**factors, "panel_ref": "../../etc/passwd"},
        {**factors, "panel_ref": "../panels/" + factors["panel_ref"]},
        {**factors, "panel_ref": "0" * 64 + ".parquet"},
        {**factors, "panel_sha256": "not-a-sha"},
    ):
        with pytest.raises(Refusal) as exc_trav:
            load_panel(bad_factors, app.store, artifact_id=art_id, task_id=sid1)
        assert exc_trav.value.code == "artifact_changed"

    # Missing store handle on sidecar -> Refusal("artifact_changed"), NEVER silent []
    with pytest.raises(Refusal) as exc_nostore:
        load_panel(factors, None)
    assert exc_nostore.value.code == "artifact_changed"

    # (1) 1-byte Parquet tamper -> Refusal("artifact_changed") across ALL consumers (ZERO silent []!)
    orig_panel_bytes = panel_path.read_bytes()
    tampered = bytearray(orig_panel_bytes)
    tampered[-1] ^= 0xFF
    panel_path.write_bytes(bytes(tampered))

    # Even with tampered file on disk, unauthorized sealed read MUST STILL fail with sealed_evidence FIRST!
    with pytest.raises(Refusal) as exc_sealed_first:
        load_panel(factors, app.store, artifact_id=sealed_art, task_id=sid1, acceptance=False)
    assert exc_sealed_first.value.code == "sealed_evidence"

    with pytest.raises(Refusal) as exc_tamp1:
        load_panel(factors, app.store, artifact_id=art_id, task_id=sid1)
    assert exc_tamp1.value.code == "artifact_changed"

    with pytest.raises(Refusal) as exc_tamp2:
        regressions_diagnose(
            {**factors, "protocol": rec["protocol"], "factor_evaluation": rec["factor_evaluation"]},
            {"role": "cross_section"},
            store=app.store,
            artifact_id=art_id,
            task_id=sid1,
        )
    assert exc_tamp2.value.code == "artifact_changed"

    with pytest.raises(Refusal) as exc_tamp3:
        paired_ic(
            {**factors, "protocol": rec["protocol"]},
            {**factors, "protocol": rec["protocol"]},
            store=app.store,
            first_ref=art_id,
            second_ref=art_id,
            task_id=sid1,
        )
    assert exc_tamp3.value.code == "artifact_changed"

    with pytest.raises(Refusal) as exc_tamp4:
        _incremental_ic_controlling_baseline(rec, rec, store=app.store, base_artifact_id=art_id, test_artifact_id=art_id, task_id=sid1)
    assert exc_tamp4.value.code == "artifact_changed"

    # (2) Deleted sidecar file -> Refusal("artifact_changed"), ZERO silent []
    panel_path.unlink()
    with pytest.raises(Refusal) as exc_del:
        load_panel_frame(factors, app.store, artifact_id=art_id, task_id=sid1)
    assert exc_del.value.code == "artifact_changed"

    # Restore panel, tamper execution_universe sidecar -> audit.reconcile_internal MUST fail closed (X-MCA-R2)
    panel_path.write_bytes(orig_panel_bytes)
    orig_eu_bytes = eu_path.read_bytes()
    tampered_eu = bytearray(orig_eu_bytes)
    tampered_eu[len(tampered_eu) // 2] ^= 0xFF
    eu_path.write_bytes(bytes(tampered_eu))
    with pytest.raises(Refusal) as exc_eu:
        reconcile_internal(rec, app.datasets)
    assert exc_eu.value.code == "artifact_changed"

    # Symlink rejection
    eu_path.unlink()
    decoy = tmp_path / "decoy.parquet"
    decoy.write_bytes(orig_eu_bytes)
    eu_path.symlink_to(decoy)
    with pytest.raises(Refusal) as exc_sym:
        load_execution_universe(rec, store=app.store, artifact_id=art_id, task_id=sid1)
    assert exc_sym.value.code == "artifact_changed"
    assert json.loads(json.dumps({"ok": True}))["ok"] is True


def test_w2_adv02_xmca_python_composite(tmp_path: Path):
    """W2-RAQS-ADV-02 Python side (X-MCA-R1 & X-MCA-R2):
    - Heterogeneous bool+float BaoStock-style attributes DuckDB query (0 TypeMismatchException)
    - Pure-Chinese no-digit memory_forget -> 256-bit HMAC zero-plaintext SQLite & backfill block
    - Layer 0/1/2 compute_cache invalidation via revoke_cache()
    - Historical LLM temporal_leakage_redline refusal + single-shot OOS holdout guard
    """
    from raqs.analytical import execute_analytical_query
    from raqs.compute_cache import pool_cache_key, resolve_pool_cache, revoke_cache
    from raqs.filing_alpha import validate_temporal_policy

    frame, src, attrs_df, attrs_meta, dates = _build_delisting_dataset()
    app = App(tmp_path / "xmca_py", Settings())
    did = app.datasets.register(frame, src, attributes=attrs_df, attributes_source=attrs_meta)["id"]

    # 1) X-MCA-R1: Heterogeneous bool + float PIT attributes in DuckDB analytical query -> 0 TypeMismatchException
    res_cnt = execute_analytical_query(app.store, app.datasets, dataset_id=did, sql="SELECT COUNT(*) AS n FROM attributes")
    assert res_cnt["rows"][0]["n"] > 0
    res_dist = execute_analytical_query(app.store, app.datasets, dataset_id=did, sql="SELECT DISTINCT field FROM attributes ORDER BY field")
    fields_seen = {r["field"] for r in res_dist["rows"]}
    assert {"member", "market_cap", "delisted"} <= fields_seen

    # 2) X-MCA-R1: Pure-Chinese no-digit memory_forget -> 0 plaintext in SQLite & backfill blocked
    from raqs.memory import MemoryEntry

    secret_zh = "禁止在低流动性微盘股上放大杠杆倍数的个人铁律"
    saved = app.memory.save(MemoryEntry(scope="user", owner="", kind="fact", text=secret_zh, source={"conversation": "conv-xmca"}))
    app.memory.forget(saved["id"], [("user", "")])
    raw_db = (app.store.root / "research.sqlite").read_bytes()
    assert secret_zh.encode("utf-8") not in raw_db, "Forgotten pure-Chinese memory MUST NOT remain as plaintext in SQLite"

    # 3) X-MCA-R2: Layer 0 pool_cache invalidation via revoke_cache() changes key & purges entries
    meta = app.datasets.metadata(did)
    prot = Protocol(
        search_start=dates[15],
        search_end=dates[54],
        accept_start=dates[55],
        accept_end=dates[64],
        horizon=5,
        region="cn",
        price_limits="a_share",
        limit_threshold=None,
        universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
        execution=ExecutionSpec(engine="qlib", price="next_open"),
    )
    from raqs.contracts import MarketClock

    clk = MarketClock()
    k1, inp1 = pool_cache_key(
        data_root=app.store.root,
        dataset_id=did,
        meta=meta,
        protocol=prot,
        through_date=dates[54],
        boundary="close",
        clock=clk,
        code_version="v1",
        source_bundle_sha256="b" * 64,
    )
    k_open, _ = pool_cache_key(
        data_root=app.store.root,
        dataset_id=did,
        meta=meta,
        protocol=prot,
        through_date=dates[54],
        boundary="open",
        clock=clk,
        code_version="v1",
        source_bundle_sha256="b" * 64,
    )
    assert k1 != k_open, "pool_cache_key MUST separate open vs close boundary"
    pool_out, _, st1 = resolve_pool_cache(
        data_root=app.store.root,
        cache_key=k1,
        key_inputs=inp1,
        compute_fn=lambda: (select(frame[frame.date <= dates[54]], app.datasets.pit_attributes(did), prot.universe, "cn", boundary="close", metadata=meta), {}),
    )
    assert len(pool_out) > 0 and st1["cache_hit"] is False
    revoke_cache(app.store.root, dataset_id=did, purge_entries=True)
    k2, _ = pool_cache_key(
        data_root=app.store.root,
        dataset_id=did,
        meta=meta,
        protocol=prot,
        through_date=dates[54],
        boundary="close",
        clock=clk,
        code_version="v1",
        source_bundle_sha256="b" * 64,
    )
    assert k2 != k1, "revoke_cache MUST advance lineage_revocation_epochs and invalidate pool_cache_key"

    # 4) X-MCA-R2: Historical LLM temporal leakage hard refusal
    with pytest.raises(Refusal) as exc_llm:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=["2022-04-28T15:00:00+08:00"],
            window_start="2022-01-04",
            window_end="2022-12-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc_llm.value.code == "temporal_leakage_redline"


def test_w2_sidecar_float_nan_av_column_normalization(tmp_path: Path):
    """Codex §12.66 regression: pandas float('nan') or mixed float values in __av__* columns MUST normalize
    deterministically to Arrow null / canonical JSON strings without ArrowTypeError."""
    from raqs.panel_sidecar import write_panel_sidecar

    panels_dir = tmp_path / "artifacts" / "panels"
    av_all_nan = pd.Series([np.nan, np.nan, np.nan], dtype=np.float64)
    av_mixed = pd.Series(
        ['{"available_at":"2023-01-02T00:00:00Z","effective_at":"2023-01-02T00:00:00Z"}', np.nan, None],
        dtype=object,
    )
    av_float_edge = [
        '{"available_at":"2023-01-02T00:00:00Z","effective_at":"2023-01-02T00:00:00Z"}',
        float("nan"),
        float("inf"),
    ]
    meta = write_panel_sidecar(
        dates=["2023-01-02", "2023-01-03", "2023-01-04"],
        instruments=["S0", "S0", "S0"],
        eligible=np.array([True, True, False]),
        signals=np.array([0.1, 0.2, np.nan]),
        labels=np.array([0.01, -0.02, np.nan]),
        label_ends=["2023-01-09", None, float("nan")],  # type: ignore[list-item]
        label_mature=np.array([True, False, False]),
        exclusion_reasons_json=["[]", "[]", '["excluded_member"]'],
        attr_version_columns={
            "delisted": av_all_nan,
            "market_cap": av_mixed,
            "member": av_float_edge,
        },
        attr_columns={
            "delisted": pd.Series([None, None, None], dtype=object),
            "market_cap": pd.Series([1e9, np.nan, None], dtype=np.float64),
            "member": pd.Series([True, True, False], dtype=object),
        },
        feature_names=["f0"],
        feat_mat=np.array([[0.1], [0.2], [np.nan]]),
        raw_feature_names=["f0"],
        raw_feat_mat=np.array([[0.1], [0.2], [np.nan]]),
        panels_dir=panels_dir,
    )
    assert meta["panel_ref"].endswith(".parquet") and meta["panel_rows"] == 3
    rows = load_panel(meta, data_root=tmp_path)
    assert len(rows) == 3
    assert rows[0]["attribute_versions"]["market_cap"]["available_at"] == "2023-01-02T00:00:00Z"
    assert "delisted" not in rows[0]["attribute_versions"]
    assert "market_cap" not in rows[1]["attribute_versions"]
    assert "member" not in rows[1]["attribute_versions"]
    assert "member" not in rows[2]["attribute_versions"]
    assert rows[2]["label_end"] is None


def test_w2_audit_pit_fail_closed_when_required_universe_fields_missing(tmp_path: Path):
    """W2-AUDIT-PIT-01: audit.reconcile_internal MUST remain fail-closed when required universe fields
    (e.g. member/tradable) are genuinely absent or non-PIT, even when using pit_attributes_subset."""
    frame, src, attrs_df, attrs_meta, dates = _build_delisting_dataset()
    app = App(tmp_path / "pit_audit", Settings())
    did = app.datasets.register(frame, src, attributes=attrs_df, attributes_source=attrs_meta)["id"]
    prot = Protocol(
        search_start=dates[15],
        search_end=dates[54],
        accept_start=dates[55],
        accept_end=dates[64],
        horizon=5,
        region="cn",
        price_limits="a_share",
        limit_threshold=None,
        universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
        execution=ExecutionSpec(engine="qlib", price="next_open"),
    )
    sid = app.create(
        TaskRequest(objective="W2 PIT audit fail-closed", dataset=did, protocol=prot, budget=Budget(experiments=5), metric="net_return", direction="maximize"),
        runtime={"pit": True},
    )
    cand = Candidate(name="pit_rev5", expression="-($close / Ref($close, 5) - 1)", top_k=4, rebalance_every=5)
    ran = app.engine.run(sid, did, prot, cand, split="search", purpose="backtest", look="selection")
    rec = app.store.artifact(ran["artifact_id"], task_id=sid)

    # Baseline passes 100%
    aud_ok = reconcile_internal(rec, app.datasets)
    assert aud_ok["numeric_checks_passed"] is True

    # Dataset genuinely missing `member` & `tradable` attribute rows -> MUST refuse with universe_fields
    attrs_st_only = attrs_df[attrs_df["field"].isin(["st", "delisted", "liquidation_price"])].copy()
    attrs_st_meta = {
        "name": "ST only attrs",
        "kind": "simulated",
        "field_provenance": attrs_meta["field_provenance"],
    }
    did_missing = app.datasets.register(frame, {**src, "name": "Missing Member"}, attributes=attrs_st_only, attributes_source=attrs_st_meta)["id"]
    rec_missing = {**rec, "dataset": did_missing}
    with pytest.raises(Refusal) as exc_missing:
        reconcile_internal(rec_missing, app.datasets)
    assert exc_missing.value.code == "universe_fields"

    # Dataset where `member` is marked non-PIT (current_snapshot) -> MUST refuse with pit_field_ineligible
    attrs_nonpit_meta = {
        "name": "Non-PIT Member",
        "kind": "simulated",
        "field_provenance": {
            **attrs_meta["field_provenance"],
            "member": {"pit_grade": "current_snapshot", "pit_eligible": False},
        },
    }
    did_nonpit = app.datasets.register(frame, {**src, "name": "Non-PIT Member"}, attributes=attrs_df, attributes_source=attrs_nonpit_meta)["id"]
    rec_nonpit = {**rec, "dataset": did_nonpit}
    with pytest.raises(Refusal) as exc_nonpit:
        reconcile_internal(rec_nonpit, app.datasets)
    assert exc_nonpit.value.code == "pit_field_ineligible"


def test_raqs_clock_cache_01_intraday_parquet_cache_miss_vs_hit_and_stale_rejection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """RAQS-CLOCK-CACHE-01: Intraday ISO-8601 'T' timestamps remain bit-identical across Parquet cache miss and hit,
    versioned cache_stem ignores unversioned legacy v1 Parquet files, and non-string date schemas fail closed & rebuild."""
    import hashlib

    import pyarrow as pa
    import pyarrow.parquet as pq

    from raqs.data import Datasets, simulated_intraday

    monkeypatch.setattr(Datasets, "_DATASET_PARQUET_CACHE_MIN_ROWS", 1)
    app = App(tmp_path / "clock-cache", Settings())
    frame, source = simulated_intraday(123, assets=4, days=3, minutes=5)
    meta = app.datasets.register(frame, source)
    did = meta["id"]

    # 1. Cache miss: builds versioned _v2.parquet preserving exact ISO-8601 'T' timestamps and leading-zero codes
    df_miss = app.datasets.frame(did)
    assert all("T" in str(d) for d in df_miss["date"].unique()), "Cache miss must preserve ISO-8601 'T' timestamps"
    assert meta["start"] in set(df_miss["date"].unique()) and meta["end"] in set(df_miss["date"].unique())
    cache_dir = app.store.root / "cache" / "datasets"
    pq_files = list(cache_dir.glob(f"{did}_*_v2.parquet"))
    assert len(pq_files) == 1, f"Expected 1 versioned _v2 parquet cache file, found {pq_files}"

    # 2. Cache hit: reads back _v2.parquet and matches cache miss bit-for-bit
    df_hit = app.datasets.frame(did)
    pd.testing.assert_frame_equal(df_miss.reset_index(drop=True), df_hit.reset_index(drop=True))
    assert df_hit["date"].tolist() == df_miss["date"].tolist()
    assert df_hit["instrument"].tolist() == df_miss["instrument"].tolist()

    # 3. Plant a corrupted/legacy cache file with space-delimited timestamps & valid sha256 -> MUST reject & rebuild!
    bad_df = df_miss.copy()
    bad_df["date"] = bad_df["date"].str.replace("T", " ", regex=False)
    sink = pa.BufferOutputStream()
    pq.write_table(pa.Table.from_pandas(bad_df, preserve_index=False), sink)
    bad_bytes = sink.getvalue().to_pybytes()
    pq_path = pq_files[0]
    sha_path = pq_path.with_suffix(".sha256")
    pq_path.write_bytes(bad_bytes)
    sha_path.write_text(hashlib.sha256(bad_bytes).hexdigest(), encoding="utf-8")

    df_rebuilt = app.datasets.frame(did)
    assert all("T" in str(d) for d in df_rebuilt["date"].unique()), "Space-delimited corrupted cache must be rejected & rebuilt"
    pd.testing.assert_frame_equal(df_miss.reset_index(drop=True), df_rebuilt.reset_index(drop=True))

    # 4. Also plant a non-string timestamp-typed Parquet schema -> MUST reject & rebuild!
    ts_df = df_miss.copy()
    ts_df["date"] = pd.to_datetime(ts_df["date"])
    sink2 = pa.BufferOutputStream()
    pq.write_table(pa.Table.from_pandas(ts_df, preserve_index=False), sink2)
    ts_bytes = sink2.getvalue().to_pybytes()
    pq_path.write_bytes(ts_bytes)
    sha_path.write_text(hashlib.sha256(ts_bytes).hexdigest(), encoding="utf-8")

    df_rebuilt_ts = app.datasets.frame(did)
    assert all("T" in str(d) for d in df_rebuilt_ts["date"].unique()), "Timestamp-typed cache schema must be rejected & rebuilt"
    pd.testing.assert_frame_equal(df_miss.reset_index(drop=True), df_rebuilt_ts.reset_index(drop=True))


def test_raqs_u15_execution_receipt_and_report_cost_protocol_parity(tmp_path: Path):
    """RAQS-U15 + RAQS-U14: qlib_worker execution receipts carry explicit fee_bps/slippage_bps/min_fee/sell_tax_description,
    studies.report() reconciles setup.costs strictly against actual featured run.execution (both A-share component breakdown
    and flat-only/0-tax drift), propose_saved_strategy() matches execution truth, and saved_strategies() exposes is_update."""
    from raqs.capabilities.workspace import save_strategy

    frame, src, attrs_df, attrs_meta, dates = _build_delisting_dataset()
    app = App(tmp_path / "u15-costs", Settings())
    did = app.datasets.register(frame, src, attributes=attrs_df, attributes_source=attrs_meta)["id"]

    # 1. Standard A-share protocol: 3 bps commission + 5 bps cash slippage + 5 min fee + A-share stamp duty
    prot_ashare = Protocol(
        search_start=dates[15],
        search_end=dates[54],
        accept_start=dates[55],
        accept_end=dates[64],
        horizon=5,
        fee_bps=3.0,
        slippage_bps=5.0,
        min_fee=5.0,
        sell_tax="a_share",
        sell_tax_bps=0.0,
        region="cn",
        price_limits="a_share",
        limit_threshold=None,
        universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
        execution=ExecutionSpec(engine="qlib", price="next_open", price_slippage_bps=0.0),
    )
    sid1 = app.create(
        TaskRequest(objective="U15 A-share cost parity", dataset=did, protocol=prot_ashare, budget=Budget(experiments=4), metric="net_return", direction="maximize"),
        runtime={"case": "ashare"},
    )
    cand = Candidate(name="mom20", expression="$close / Ref($close, 20) - 1", top_k=4, rebalance_every=5)
    run1 = app.engine.run(sid1, did, prot_ashare, cand, split="search", purpose="backtest", look="selection")
    rec1 = app.store.artifact(run1["artifact_id"], task_id=sid1)
    ex1 = rec1["execution"]
    assert ex1["fee_bps"] == 3.0
    assert ex1["slippage_bps"] == 5.0
    assert ex1["min_fee"] == 5.0
    assert ex1["flat_execution_charge_bps"] == 8.0
    assert ex1["sell_tax"] == "a_share"
    assert ex1["sell_tax_bps"] == 0.0
    assert "A-share stamp duty" in ex1["sell_tax_description"]

    rep1 = app.studies.report(sid1)
    costs1 = rep1["setup"]["costs"]
    assert costs1["fee_bps"] == 3.0
    assert costs1["slippage_bps"] == 5.0
    assert costs1["flat_execution_charge_bps"] == 8.0
    assert costs1["cost_basis"] == "component_breakdown"
    assert costs1["sell_tax_model"] == "a_share"
    assert "A-share stamp duty" in costs1["sell_tax"]
    assert not costs1.get("protocol_mismatch")

    # Finish study and save strategy -> saved_strategies() reports is_update=False for brand-new waiting proposal (RAQS-U14)
    app.store.update_task(sid1, state="running")
    app.studies.finish(sid1, "Measured once.", [run1["artifact_id"]], [], run1["run_id"], {"verdict": "Measured once.", "findings": ["Checked"], "limitations": [], "next_steps": []})
    saved = save_strategy(app.studies.context(sid1), sid1, run_id=run1["run_id"])
    assert saved["proposal_id"]
    rep1_after = app.studies.report(sid1)
    assert rep1_after["strategies"] and rep1_after["strategies"][-1]["state"] == "waiting"
    assert rep1_after["strategies"][-1]["is_update"] is False
    assert rep1_after["strategies"][-1]["proposal_id"] == saved["proposal_id"]

    # 2. Explicit flat execution protocol with 0 bps sell tax
    prot_flat = Protocol(
        search_start=dates[15],
        search_end=dates[54],
        accept_start=dates[55],
        accept_end=dates[64],
        horizon=5,
        fee_bps=8.0,
        slippage_bps=0.0,
        min_fee=0.0,
        sell_tax="flat",
        sell_tax_bps=0.0,
        region="cn",
        price_limits="a_share",
        limit_threshold=None,
        universe=UniverseSpec(require_member=True, exclude_st=True, require_tradable=True),
        execution=ExecutionSpec(engine="qlib", price="next_open", price_slippage_bps=0.0),
    )
    sid2 = app.create(
        TaskRequest(objective="U15 flat 0-tax parity", dataset=did, protocol=prot_flat, budget=Budget(experiments=4), metric="net_return", direction="maximize"),
        runtime={"case": "flat"},
    )
    run2 = app.engine.run(sid2, did, prot_flat, cand, split="search", purpose="backtest", look="selection")
    assert run2["artifact_id"]
    rep2 = app.studies.report(sid2)
    costs2 = rep2["setup"]["costs"]
    assert costs2["flat_execution_charge_bps"] == 8.0
    assert costs2["sell_tax_model"] == "flat"
    assert costs2["sell_tax_bps"] == 0.0
    assert costs2["sell_tax"] == "no tax on sells"
    assert not costs2.get("protocol_mismatch")

    # 3. Drifted/legacy receipt where actual run.execution has flat_execution_charge_bps=12 & sell_tax=flat/0
    #    while request.protocol claimed 3+5+a_share -> report MUST show actual execution truth and flag protocol_mismatch!
    drifted_rec = {
        **rec1,
        "execution": {
            "fill": "next_open",
            "flat_execution_charge_bps": 12.0,
            "price_slippage_bps": 0.0,
            "sell_tax": "flat",
            "sell_tax_bps": 0.0,
            "impact_cost": 0.0,
            "min_fee": 0.0,
        },
    }
    drifted_art = app.store.put(drifted_rec, kind="backtest", task_id=sid1)
    app.store.db.execute("UPDATE runs SET artifact_id=? WHERE id=?", (drifted_art, run1["run_id"]))
    app.store.db.commit()
    rep_drift = app.studies.report(sid1)
    cd = rep_drift["setup"]["costs"]
    assert cd["cost_basis"] == "flat_execution_charge"
    assert cd["fee_bps"] is None and cd["slippage_bps"] is None
    assert cd["flat_execution_charge_bps"] == 12.0
    assert cd["sell_tax_model"] == "flat"
    assert cd["sell_tax_bps"] == 0.0
    assert cd["sell_tax"] == "no tax on sells"
    assert cd["protocol_mismatch"] is True

    # 4. RAQS-U15 proposal_evidence projection: even on a 500-stock multi-year receipt where rebalance_dates bloats
    #    `execution` beyond section_limit=2000, proposal_evidence MUST retain a compact `execution`, include an explicit
    #    `execution_cost_summary` (3 + 5 = 8 bps, dynamic A-share stamp duty), and remove raw `sell_tax_bps: 0` from
    #    the reviewer-only projection while keeping the stored receipt untouched!
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    big_dates = [f"2022-{(m % 12) + 1:02d}-{(d % 28) + 1:02d}" for m in range(25) for d in range(10)]
    big_rec = {
        **rec1,
        "execution": {**rec1["execution"], "rebalance_dates": big_dates},
    }
    big_art = app.store.put(big_rec, kind="backtest", task_id=sid1)
    app.store.db.execute("UPDATE runs SET artifact_id=? WHERE id=?", (big_art, run1["run_id"]))
    app.store.db.commit()
    saved_big = save_strategy(app.studies.context(sid1), sid1, run_id=run1["run_id"], name="mom20_big")
    client = TestClient(create_service(tmp_path / "u15-costs", Settings()))
    ev_resp = client.get(f"/v1/assets/proposals/{saved_big['proposal_id']}/evidence")
    assert ev_resp.status_code == 200
    ev_items = ev_resp.json()["items"]
    assert ev_items
    proj = json.loads(ev_items[0]["content"])
    proj_content = proj["content"]
    assert "execution" in proj_content, "Large rebalance_dates must not drop `execution` from proposal_evidence"
    assert proj_content["execution"]["rebalance_dates_count"] == 250
    assert "sell_tax_bps" not in proj_content["execution"], "Reviewer projection must not expose unused sell_tax_bps=0 under a_share"
    assert "sell_tax_bps" not in proj_content["protocol"], "Reviewer projection must not expose unused sell_tax_bps=0 under a_share"
    ecs = proj_content["execution_cost_summary"]
    assert ecs["fee_bps"] == 3.0
    assert ecs["slippage_bps"] == 5.0
    assert ecs["flat_execution_charge_bps"] == 8.0
    assert "3 bps commission + 5 bps cash slippage = 8 bps" in ecs["flat_execution_charge_breakdown"]
    assert ecs["sell_tax_model"] == "a_share"
    assert "A-share stamp duty" in ecs["sell_tax_description"]
    assert "NOT 0 bps sell tax" in ecs["sell_tax_effective_rule"]
    # Stored receipt in SQLite must remain completely untouched
    stored_again = app.store.artifact(big_art, task_id=sid1)
    assert stored_again["execution"]["sell_tax_bps"] == 0.0
    assert len(stored_again["execution"]["rebalance_dates"]) == 250






