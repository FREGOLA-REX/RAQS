"""Comprehensive tests for immutable trial_ledger, N_eff, Purged/Embargoed CSCV,
untruncated DSR, 3-state multiple-testing verdict/gate, canonical UCB1 dedup, and sealed OOS isolation."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from raqs.app import App
from raqs.contracts import Candidate, Protocol, Refusal, Settings, TaskRequest
from raqs.data import simulated_research_market
from raqs.expressions import canonical_expression
from raqs.selection import (
    cscv,
    deflated_sharpe,
    effective_independent_trials,
    multiple_testing_verdict,
    walk_forward,
)
from raqs.store import Store
from raqs.strategies import candidate_similarity, canonical_candidate_digest, find_similar_candidates


def _setup_study(app: App, *, seed: int = 20261227, assets: int = 8, days: int = 180):
    frame, source, attrs, attrs_source = simulated_research_market(seed=seed, assets=assets, days=days)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[25],
        search_end=dates[int(days * 0.72)],
        accept_start=dates[int(days * 0.72) + 1],
        accept_end=dates[-1],
        train_end=dates[24],
    )
    req = TaskRequest(objective="Ledger and selection verification", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    return meta, protocol, sid


def test_effective_independent_trials_bounds_and_fail_closed():
    """N_eff equals 1.0 for identical clones, ~K for orthogonal trials, ~M for M clusters, and uncomputable on degenerate inputs."""
    rng = np.random.default_rng(42)
    t_bars = 200
    base = rng.normal(0.0, 0.01, size=(t_bars, 1))
    clones = np.repeat(base, 8, axis=1)
    res_clones = effective_independent_trials(clones, n_raw=8)
    assert res_clones["status"] == "measured"
    assert res_clones["n_eff"] == pytest.approx(1.0, abs=1e-4)
    assert res_clones["effective_rank"] == pytest.approx(1.0, abs=1e-4)

    # Gram-Schmidt orthogonal columns -> correlation matrix is exact identity I_8 -> N_eff == 8.0
    raw = rng.normal(0.0, 0.01, size=(t_bars, 8))
    raw -= raw.mean(axis=0, keepdims=True)
    q_mat, _ = np.linalg.qr(raw)
    res_orth = effective_independent_trials(q_mat, n_raw=8)
    assert res_orth["status"] == "measured"
    assert res_orth["n_eff"] == pytest.approx(8.0, abs=1e-3)

    # 2 orthogonal clusters of 4 identical clones each -> N_eff == 2.0
    two_clusters = np.hstack([np.repeat(q_mat[:, [0]], 4, axis=1), np.repeat(q_mat[:, [1]], 4, axis=1)])
    res_clusters = effective_independent_trials(two_clusters, n_raw=8)
    assert res_clusters["status"] == "measured"
    assert res_clusters["n_eff"] == pytest.approx(2.0, abs=1e-3)

    # Scaling to larger N_raw (e.g., 20 raw trials in trial_ledger with 8 measured in two clusters -> 20 * 2/8 = 5.0)
    res_scaled = effective_independent_trials(two_clusters, n_raw=20)
    assert res_scaled["n_eff"] == pytest.approx(5.0, abs=1e-3)

    # Fail-closed uncomputable cases
    assert effective_independent_trials(np.zeros((100, 4)), n_raw=4)["status"] == "uncomputable"
    assert effective_independent_trials(raw[:5, :], n_raw=8)["status"] == "uncomputable"
    assert effective_independent_trials(raw[:, :1], n_raw=1)["status"] == "uncomputable"
    nan_mat = raw.copy()
    nan_mat[:, :] = np.nan
    assert effective_independent_trials(nan_mat, n_raw=8)["status"] == "uncomputable"


def test_purged_and_embargoed_cscv_enforces_exact_boundary_isolation_and_fails_closed():
    """Verify no train index falls inside `[t_start - purge_bars, t_start)` or `(t_end, t_end + embargo_bars]`,
    and verify fail-closed `uncomputable_insufficient_bars_after_purge` when purge+embargo consumes train."""
    rng = np.random.default_rng(123)
    matrix = rng.normal(0.0, 0.01, size=(120, 6))
    purge, embargo = 5, 3
    res = cscv(matrix, {"partitions": 6, "min_per_partition": 8, "purge_bars": purge, "embargo_bars": embargo})
    assert res["status"] == "conditional_estimate"
    assert res["purge_bars"] == purge and res["embargo_bars"] == embargo
    assert res["mean_train_removed"] > 0

    blocks = [np.array(b) for b in res["block_indices"]]
    for split in res["splits"]:
        sel = set(split["in_sample_blocks"])
        test_blocks = [i for i in range(6) if i not in sel]
        raw_train = set(np.concatenate([blocks[i] for i in sorted(sel)]).tolist())
        expected_removed = set()
        for tb in test_blocks:
            t_start, t_end = int(blocks[tb][0]), int(blocks[tb][-1])
            for idx in range(max(0, t_start - purge), t_start):
                if idx in raw_train:
                    expected_removed.add(idx)
            for idx in range(t_end + 1, min(len(matrix), t_end + 1 + embargo)):
                if idx in raw_train:
                    expected_removed.add(idx)
        assert split["purged_observations"] + split["embargoed_observations"] == len(expected_removed)
        assert split["in_sample_observations"] == len(raw_train) - len(expected_removed)

    # Walk-forward also honors purge_bars
    wf = walk_forward(matrix, blocks, "sharpe", purge_bars=5)
    assert wf["status"] == "measured" and wf["purge_bars"] == 5
    assert all(fold["purged_observations"] == 5 for fold in wf["folds"])

    # Excessive purge+embargo leaves too few training observations -> fail-closed uncomputable (pbo is None)
    tight = cscv(matrix[:40], {"partitions": 4, "min_per_partition": 8, "purge_bars": 9, "embargo_bars": 5})
    assert tight["pbo"] is None
    assert tight["status"] == "uncomputable_insufficient_bars_after_purge"


def test_untruncated_dsr_prevents_survivor_truncation_optimism():
    """Including eliminated low-Sharpe trials in family dispersion lowers DSR vs top-survivors-only dispersion."""
    rng = np.random.default_rng(77)
    t_bars = 252
    # 20 trials: 3 lucky survivors with tightly clustered positive Sharpe, 17 negative/eliminated trials
    mat = rng.normal(0.0, 0.01, size=(t_bars, 20))
    mat[:, 0] += 0.0012
    mat[:, 1] += 0.0011
    mat[:, 2] += 0.0010
    for j in range(3, 20):
        mat[:, j] -= 0.0004 * (1 + (j % 4) * 0.3)

    stds = mat.std(axis=0, ddof=1)
    all_sharpes = (mat.mean(axis=0) / stds).tolist()
    survivors_only = mat[:, :3]

    dsr_survivor_truncated = deflated_sharpe(survivors_only, assumed_trials=20)
    dsr_untruncated = deflated_sharpe(
        survivors_only,
        all_trial_sharpes=all_sharpes,
        n_raw=20,
        n_eff=18.0,
    )
    assert dsr_survivor_truncated["dispersion_source"] == "cohort_matrix"
    assert dsr_untruncated["dispersion_source"] == "untruncated_family"
    assert dsr_untruncated["trial_sharpe_sample_std"] > dsr_survivor_truncated["trial_sharpe_sample_std"]
    assert dsr_untruncated["reference_sharpe_per_session"] > dsr_survivor_truncated["reference_sharpe_per_session"]
    assert dsr_untruncated["probability"] < dsr_survivor_truncated["probability"]

    # Uncomputable N_eff when n_raw >= 2 fails closed
    dsr_uncomp = deflated_sharpe(survivors_only, all_trial_sharpes=all_sharpes, n_raw=20, n_eff=None)
    assert dsr_uncomp["status"] == "uncomputable_n_eff"
    assert dsr_uncomp["probability"] is None


def test_multiple_testing_three_state_verdict_semantics():
    """Verify measured_ok, adverse, and uncomputable 3-state semantics and fail-closed precedence."""
    ok = multiple_testing_verdict(
        pbo=0.15,
        pbo_status="conditional_estimate",
        deflated_sharpe_prob=0.92,
        dsr_status="conditional_estimate",
        trials_raw=10,
        trials_effective=7.5,
        n_eff_status="measured",
        purge_bars=1,
        embargo_bars=2,
    )
    assert ok["status"] == "measured_ok" and ok["claims_robustness"] is True and ok["gate_action"] == "allow"

    adverse_pbo = multiple_testing_verdict(
        pbo=0.65,
        pbo_status="conditional_estimate",
        deflated_sharpe_prob=0.90,
        dsr_status="conditional_estimate",
        trials_raw=10,
        trials_effective=7.5,
        n_eff_status="measured",
        purge_bars=1,
        embargo_bars=2,
    )
    assert adverse_pbo["status"] == "adverse" and adverse_pbo["claims_robustness"] is False and adverse_pbo["gate_action"] == "block"

    adverse_dsr = multiple_testing_verdict(
        pbo=0.20,
        pbo_status="conditional_estimate",
        deflated_sharpe_prob=0.40,
        dsr_status="conditional_estimate",
        trials_raw=20,
        trials_effective=15.0,
        n_eff_status="measured",
        purge_bars=1,
        embargo_bars=2,
    )
    assert adverse_dsr["status"] == "adverse" and adverse_dsr["gate_action"] == "block"

    uncomp = multiple_testing_verdict(
        pbo=None,
        pbo_status="uncomputable_insufficient_bars_after_purge",
        deflated_sharpe_prob=None,
        dsr_status="insufficient_configurations",
        trials_raw=3,
        trials_effective=None,
        n_eff_status="uncomputable",
        purge_bars=5,
        embargo_bars=2,
    )
    assert uncomp["status"] == "uncomputable" and uncomp["claims_robustness"] is False and uncomp["proof_required"] is True and uncomp["gate_action"] == "require_proof"


def test_canonical_expression_dedup_and_similarity():
    """Equivalent algebraic/whitespace/prefix expressions collapse to identical canonical digests."""
    exprs = [
        "$close/Ref($close,20)-1",
        "close / Ref(close, 20) - 1.0",
        "-1 + ($close / Ref($close, 20))",
        "($close / Ref($close, 20.0)) + (-1)",
    ]
    canons = {canonical_expression(e) for e in exprs}
    assert len(canons) == 1, f"Expected single canonical expression, got: {canons}"

    cands = [Candidate(name=f"c{i}", expression=e, top_k=5, rebalance_every=10).model_dump(mode="json") for i, e in enumerate(exprs)]
    digests = {canonical_candidate_digest(c) for c in cands}
    assert len(digests) == 1

    # Different lookback produces distinct digest but high structural similarity
    c_10 = Candidate(name="c10", expression="$close/Ref($close,10)-1", top_k=5, rebalance_every=10).model_dump(mode="json")
    c_vol = Candidate(name="cvol", expression="Corr($close,$volume,60)", top_k=2, rebalance_every=20).model_dump(mode="json")
    assert canonical_candidate_digest(c_10) != canonical_candidate_digest(cands[0])
    assert candidate_similarity(cands[0], c_10) > candidate_similarity(cands[0], c_vol)

    history = [
        {"round": 1, "described": "20d mom", "direction": "signal", "qualified": False, "cv": {"mean": -0.01, "lower": -0.02}, "constraints": [], "candidate": cands[0]},
        {"round": 1, "described": "vol corr", "direction": "signal", "qualified": True, "cv": {"mean": 0.02, "lower": 0.01}, "constraints": [], "candidate": c_vol},
    ]
    nearest = find_similar_candidates(cands[2], history, limit=2)
    assert nearest[0]["exact_duplicate"] is True and nearest[0]["similarity"] == 1.0


@pytest.mark.engine
def test_trial_ledger_records_completed_failed_cancelled_abandoned_and_preserves_sealed_oos(tmp_path: Path, monkeypatch):
    """Immutable trial_ledger captures completed, failed, cancelled, and abandoned trials across studies on the same
    data exposure family while keeping once-only sealed OOS (`scope='accept'`) strictly isolated."""
    app = App(tmp_path, Settings())
    meta, protocol, sid = _setup_study(app, assets=6, days=120)

    # 1. Completed search trial
    c1 = Candidate(name="Mom5", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=5)
    app.engine.run(sid, meta["id"], protocol, c1, split="search")

    # 2. Failed trial (simulate worker failure)
    c2 = Candidate(name="Mom10", expression="$close/Ref($close,10)-1", top_k=3, rebalance_every=5)

    def _boom(*args, **kwargs):
        raise Refusal("engine_failed", "simulated worker crash")

    monkeypatch.setattr("raqs.backtest.process", _boom)
    with pytest.raises(Refusal, match="engine_failed"):
        app.engine.run(sid, meta["id"], protocol, c2, split="search")

    # 3. Cancelled trial (cancelled during execution)
    c3 = Candidate(name="Mom15", expression="$close/Ref($close,15)-1", top_k=3, rebalance_every=5)

    def _cancel(*args, **kwargs):
        raise Refusal("cancelled", "worker cancelled mid-run")

    monkeypatch.setattr("raqs.backtest.process", _cancel)
    with pytest.raises(Refusal, match="cancelled"):
        app.engine.run(sid, meta["id"], protocol, c3, split="search")

    # 4. Abandoned running trial when study is stopped
    app.store.record_trial(
        family_id=app.datasets.exposure_family_id(meta["id"]),
        dataset=meta["id"],
        study_id=sid,
        run_id="run-abandoned00000000000001",
        campaign_id=None,
        hypothesis_id=sid,
        canonical_candidate_digest="abandoned-digest",
        canonical_expression="$close",
        purpose="backtest",
        consumed_split="search",
        outcome_status="running",
        look="selection",
    )
    app.studies.stop(sid, "budget_exhausted", "budget ended mid-trial")

    ledger = app.studies.trial_ledger(dataset=meta["id"], split="search")
    assert ledger["total_raw"] == 4, f"Expected all 4 trials (completed+failed+cancelled+abandoned), got {ledger}"
    assert ledger["by_status"]["completed"] == 1
    assert ledger["by_status"]["failed"] == 1
    assert ledger["by_status"]["cancelled"] == 1
    assert ledger["by_status"]["abandoned"] == 1
    assert len(ledger["completed_sharpes"]) == 1

    # Verify once-only sealed acceptance (`scope='accept'`) remains unbroken
    monkeypatch.undo()
    req2 = TaskRequest(objective="Sealed OOS check", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid2 = app.studies.create(req2.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid2, {"engine": "test"})
    acc_run = app.engine.run(sid2, meta["id"], protocol, c1, split="accept")
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.store.artifact(acc_run["artifact_id"], task_id=sid2, acceptance=False)
    with pytest.raises(Refusal, match="accept_already_used"):
        app.studies.require_unused_acceptance(sid2, protocol.accept_start, protocol.accept_end)


@pytest.mark.engine
def test_adverse_multiple_testing_verdict_actively_blocks_campaign_proposal(tmp_path: Path, monkeypatch):
    """When Purged CSCV / Untruncated DSR verdict is `adverse`, `improvement.conclude()` blocks proposal even if
    search CV and OOS bootstrap pass."""
    app = App(tmp_path, Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=99, assets=6, days=320)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[40],
        search_end=dates[239],
        accept_start=dates[240],
        accept_end=dates[-1],
        train_end=dates[39],
    )
    c_base = Candidate(name="BaseMom", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    draft = app.improvement.draft_line(
        "Does adversarial noise pass the 3-state multiple-testing gate?",
        TaskRequest(objective="Gate test", dataset=meta["id"], protocol=protocol, auto_fields=[]),
        baseline=c_base.model_dump(mode="json"),
        ideas=(
            c_base.model_copy(update={"name": "Alt1", "expression": "$close/Ref($close,10)-1"}).model_dump(mode="json"),
            c_base.model_copy(update={"name": "Alt2", "expression": "$close/Ref($close,20)-1"}).model_dump(mode="json"),
        ),
        settings={"experiments": 20, "round_experiments": 4, "patience": 2},
    )
    started = app.improvement.start_line(draft["request"])
    line, campaign = started["strategy"], started["campaign"]

    # Force CV + OOS test to look favourable, while keeping real multiple_testing_verdict -> `adverse`!
    monkeypatch.setattr(
        "raqs.selection.block_comparison",
        lambda *args, **kwargs: {"blocks": [{"start": 0, "end": 0, "candidate": 0.02, "in_use": 0.0, "difference": 0.02}] * 3, "mean": 0.02, "wins": 1.0, "lower": 0.01},
    )
    monkeypatch.setattr("raqs.improvement.shortfalls", lambda *args, **kwargs: [])
    monkeypatch.setattr("raqs.improvement.Improvement._confidence", lambda self, *args: 0.95)
    monkeypatch.setattr(
        "raqs.selection.multiple_testing_verdict",
        lambda **kw: {
            "status": "adverse",
            "claims_robustness": False,
            "proof_required": False,
            "gate_action": "block",
            "reasons": ["Purged CSCV probability of backtest overfitting is 72.0% (threshold < 50%)"],
            "pbo": 0.72,
            "pbo_status": "conditional_estimate",
            "deflated_sharpe": 0.31,
            "dsr_status": "conditional_estimate",
            "trials_raw": kw.get("trials_raw", 3),
            "trials_effective": kw.get("trials_effective", 2.5),
            "n_eff_status": "measured",
            "purge_bars": kw.get("purge_bars", 1),
            "embargo_bars": kw.get("embargo_bars", 2),
            "thresholds": {"pbo_max": 0.5, "dsr_min": 0.75},
        },
    )

    r = app.improvement.claim(line)
    req = app.improvement.study_request(r["id"], "Test ideas")
    sid = app.studies.create(req, {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    app.improvement.bind(r["id"], sid)
    proto = Protocol.model_validate(req["protocol"])
    app.engine.run(sid, meta["id"], proto, c_base)
    app.engine.run(sid, meta["id"], proto, c_base.model_copy(update={"name": "Alt1", "expression": "$close/Ref($close,10)-1"}))
    # Also run a canonical-equivalent duplicate of Alt1 to verify settle() dedups it cleanly!
    app.engine.run(sid, meta["id"], proto, c_base.model_copy(update={"name": "Alt1Dup", "expression": "-1.0 + (close / Ref(close, 10))"}))
    app.engine.run(sid, meta["id"], proto, c_base.model_copy(update={"name": "Alt2", "expression": "$close/Ref($close,20)-1"}))
    app.studies.stop(sid, "budget_exhausted", "done")
    settled = app.improvement.settle(r["id"])
    assert settled["outcome"].get("canonical_repeated", 0) == 1, f"Expected canonical duplicate detection, got {settled['outcome']}"

    app.improvement.finish_now(line)
    concluded = app.improvement.conclude(campaign["id"])
    outcome = concluded["outcome"]
    assert outcome["diagnostics"]["status"] == "adverse"
    assert outcome["diagnostics"]["gate_action"] == "block"
    assert outcome["result"] == "not_confirmed", f"Adverse multiple-testing verdict MUST block recommendation, got {outcome}"
    assert any("overfitting" in reason.lower() for reason in outcome["reasons"])
    # ARCH-RC1-01: Adverse search-period verdict MUST short-circuit BEFORE touching the once-only sealed OOS test window!
    assert "test" not in outcome, f"Adverse verdict must NOT run or leak sealed OOS test: {outcome}"
    accept_or_track_runs = app.store.db.execute(
        "SELECT id, split FROM runs WHERE split IN ('accept', 'track')"
    ).fetchall()
    assert accept_or_track_runs == [], f"Adverse verdict must NOT execute accept/track runs, got {accept_or_track_runs}"
    assert app.studies.holdout_history(sid) == [], "Adverse verdict must consume 0 holdout test looks"
    # Verify four-field trial-count parity on Improvement._diagnostics() output:
    diag = outcome["diagnostics"]
    assert diag["trials_raw"] >= 4
    assert diag["assumed_independent_trials"] == float(diag["trials_raw"])
    assert diag["trials_effective"] is not None
    assert diag["effective_trials_used"] == diag["trials_effective"]


def test_dsr_gumbel_monotone_nonnegative_near_clones_and_exact_clones():
    """AQR-RC1-01 & P1-C1-02: g(N)>=0 monotone on N>=1, losing near-clones never get DSR=1.0, exact clones return PSR(0)."""
    from raqs.selection import _gumbel_max_factor

    # 1) g(N) is non-negative, continuous at 1 and 2, and strictly non-decreasing across [1, 20].
    grid = [1.0, 1.000272, 1.01, 1.10, 1.284, 1.5, 1.999, 2.0, 2.001, 5.0, 20.0]
    vals = [_gumbel_max_factor(n) for n in grid]
    assert vals[0] == 0.0
    assert all(v >= 0.0 for v in vals), f"Negative Gumbel factor detected: {list(zip(grid, vals))}"
    assert all(vals[i] <= vals[i + 1] + 1e-12 for i in range(len(vals) - 1)), f"Non-monotone g(N): {vals}"
    assert vals[grid.index(1.999)] == pytest.approx(vals[grid.index(2.0)], rel=1e-2)

    # 2) Adversarial counterexample: 2 losing near-clone strategies with wide family dispersion.
    rng = np.random.default_rng(779)
    base = rng.normal(-0.0006, 0.01, size=252)
    # Shift mean so sample daily SR ~ -0.0577 (losing strategy)
    base = base - base.mean() - 0.05767 * base.std(ddof=1)
    near_clone = base + rng.normal(0.0, 1e-4, size=252)
    pair = np.column_stack([base, near_clone])
    neff = effective_independent_trials(pair, n_raw=2)
    assert neff["status"] == "measured" and 1.0 <= neff["n_eff"] < 1.284
    family_sharpes = [-0.12, -0.06, -0.0577, 0.01, 0.05]  # std ~ 0.068
    dsr_near = deflated_sharpe(
        pair,
        all_trial_sharpes=family_sharpes,
        n_raw=2,
        n_eff=neff["n_eff"],
        mean_offdiag_corr=neff["mean_offdiag_corr"],
    )
    assert dsr_near["status"] == "conditional_estimate"
    assert dsr_near["reference_sharpe_per_session"] >= 0.0
    assert dsr_near["probability"] <= dsr_near["psr_against_zero"] + 1e-12
    assert dsr_near["probability"] < 0.25, f"Losing near-clone MUST NOT be rewarded with high DSR: {dsr_near}"
    verdict_near = multiple_testing_verdict(
        pbo=0.2,
        pbo_status="conditional_estimate",
        deflated_sharpe_prob=dsr_near["probability"],
        dsr_status=dsr_near["status"],
        trials_raw=2,
        trials_effective=neff["n_eff"],
        n_eff_status=neff["status"],
        purge_bars=1,
        embargo_bars=0,
    )
    assert verdict_near["status"] == "adverse" and verdict_near["gate_action"] == "block"

    # 3) P1-C1-02: Exact clones [r, r, r, r] have N_eff == 1.0 AND dispersion == 0.0 -> MUST NOT fail as insufficient_trial_dispersion!
    winner = rng.normal(0.002, 0.01, size=252)
    clones = np.column_stack([winner, winner, winner, winner])
    neff_clones = effective_independent_trials(clones, n_raw=4)
    assert neff_clones["status"] == "measured" and neff_clones["n_eff"] == pytest.approx(1.0, abs=1e-6)
    dsr_clones = deflated_sharpe(
        clones,
        n_raw=4,
        n_eff=neff_clones["n_eff"],
        mean_offdiag_corr=neff_clones["mean_offdiag_corr"],
    )
    assert dsr_clones["status"] == "conditional_estimate", f"Exact clones should resolve via N_eff<=1 -> PSR(0), got {dsr_clones}"
    assert dsr_clones["reference_sharpe_per_session"] == 0.0
    assert dsr_clones["probability"] == pytest.approx(dsr_clones["psr_against_zero"])

    # 4) Seed=779 Null HighCorr=0.98 N=5: zero negative reference hurdles, DSR <= PSR(0) always, and joint gate <= 11%.
    rng_null = np.random.default_rng(779)
    dsr_probs = []
    joint_passes = 0
    for _ in range(100):
        common = rng_null.normal(0.0, 0.01, size=(252, 1))
        mat = np.sqrt(0.98) * common + np.sqrt(0.02) * rng_null.normal(0.0, 0.01, size=(252, 5))
        info = effective_independent_trials(mat, n_raw=5)
        res = deflated_sharpe(mat, n_raw=5, n_eff=info["n_eff"], mean_offdiag_corr=info["mean_offdiag_corr"])
        pbo_r = cscv(mat, {"statistic": "sharpe", "partitions": 8, "min_per_partition": 5, "purge_bars": 1, "embargo_bars": 2})
        assert res["reference_sharpe_per_session"] >= 0.0
        assert res["probability"] <= res["psr_against_zero"] + 1e-12
        dsr_probs.append(res["probability"])
        v = multiple_testing_verdict(
            pbo=pbo_r["pbo"],
            pbo_status=pbo_r["status"],
            deflated_sharpe_prob=res["probability"],
            dsr_status=res["status"],
            trials_raw=5,
            trials_effective=info["n_eff"],
            n_eff_status=info["status"],
            purge_bars=1,
            embargo_bars=2,
        )
        if v["status"] == "measured_ok":
            joint_passes += 1
    assert float(np.mean(dsr_probs)) < 0.525, f"High-corr null mean DSR inflated: {np.mean(dsr_probs)}"
    assert joint_passes / 100.0 <= 0.11, f"High-corr null joint pass rate inflated: {joint_passes}%"


def test_same_run_id_retry_after_failure_preserves_failed_attempt_and_records_completed_sharpe(tmp_path: Path, monkeypatch):
    """P1-C1-01 / AQR-RC1-02: Retrying a failed run_id preserves attempt-1 'failed' and records attempt-2 'completed' Sharpe."""
    app = App(tmp_path / "raqs-retry", Settings())
    meta, protocol, _ = _setup_study(app, seed=20261229, assets=6, days=120)
    req = TaskRequest(objective="Retry ledger test", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    cand = Candidate(name="RetryMom", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)

    # Attempt 1 fails inside worker execution; Attempt 2 succeeds with the exact same run_id.
    import raqs.backtest as bt_mod

    real_process = bt_mod.process
    calls = {"n": 0}

    def fail_once(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise Refusal("transient_worker_crash", "Simulated attempt-1 failure")
        return real_process(*args, **kwargs)

    monkeypatch.setattr(bt_mod, "process", fail_once)
    with pytest.raises(Refusal, match="transient_worker_crash"):
        app.engine.run(sid, meta["id"], protocol, cand)

    res2 = app.engine.run(sid, meta["id"], protocol, cand)
    run_id = res2["run_id"]

    rows = [
        dict(r)
        for r in app.store.db.execute(
            "SELECT id, run_id, outcome_status, sharpe_summary, error_code FROM trial_ledger WHERE run_id=? ORDER BY created_at",
            (run_id,),
        ).fetchall()
    ]
    assert len(rows) == 2, f"Expected 2 immutable attempt rows for retried run_id, got {rows}"
    assert rows[0]["id"] != rows[1]["id"]
    assert rows[0]["outcome_status"] == "failed" and rows[0]["sharpe_summary"] is None
    assert rows[1]["outcome_status"] == "completed" and rows[1]["sharpe_summary"] is not None

    ledger = app.studies.trial_ledger(study_id=sid, split="search")
    assert ledger["by_status"]["failed"] == 1
    assert ledger["by_status"]["completed"] == 1
    assert ledger["total_raw"] == 2
    assert ledger["unique_candidates"] == 1
    assert len(ledger["completed_sharpes"]) == 1


def test_handoff_includes_similar_history_and_pre_execution_canonical_dedup_saves_budget(tmp_path: Path, monkeypatch):
    """P2-C1-01 / MCA-RC1V2-01: _handoff() exposes similar_history + dedup_summary; cross-round canonical duplicates
    are refused cleanly before spending budget (never leaking foreign handles), while same-study canonical duplicates
    reuse owned handles that work across every downstream tool and study.finish."""
    from raqs import evidence

    app = App(tmp_path / "raqs-dedup-exec", Settings())
    meta, protocol, _ = _setup_study(app, seed=20261230, assets=6, days=180)
    c_base = Candidate(name="BaseMom", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    c_alt1 = c_base.model_copy(update={"name": "Alt10", "expression": "$close/Ref($close,10)-1"})
    c_alt2 = c_base.model_copy(update={"name": "Alt15", "expression": "$close/Ref($close,15)-1"})
    c_local = c_base.model_copy(update={"name": "Local20", "expression": "$close/Ref($close,20)-1"})
    c_local_dup = c_base.model_copy(update={"name": "Local20Rewrite", "expression": "-1.0 + (close / Ref(close, 20))"})

    draft = app.improvement.draft_line(
        "Does pre-execution canonical dedup avoid spending budget on algebraic rewrites?",
        TaskRequest(objective="Pre-exec dedup", dataset=meta["id"], protocol=protocol, auto_fields=[]),
        baseline=c_base.model_dump(mode="json"),
        ideas=(c_alt1.model_dump(mode="json"), c_alt2.model_dump(mode="json")),
        settings={"experiments": 20, "round_experiments": 6, "patience": 3},
    )
    started = app.improvement.start_line(draft["request"])
    line = started["strategy"]

    # Round 1: measure baseline + Alt10 + Alt15, then settle so archive holds both Alt10 and Alt15.
    r1 = app.improvement.claim(line)
    req1 = app.improvement.study_request(r1["id"], "Round 1")
    sid1 = app.studies.create(req1, {"engine": "test"})["study_id"]
    app.studies.begin(sid1, {"engine": "test"})
    app.improvement.bind(r1["id"], sid1)
    proto = Protocol.model_validate(req1["protocol"])
    app.engine.run(sid1, meta["id"], proto, c_base)
    alt1_run = app.engine.run(sid1, meta["id"], proto, c_alt1)
    alt2_run = app.engine.run(sid1, meta["id"], proto, c_alt2)
    app.studies.stop(sid1, "budget_exhausted", "done")
    app.improvement.settle(r1["id"])

    # Round 2: claim & inspect brief handoff.
    r2 = app.improvement.claim(line)
    brief2 = app.improvement.brief(r2["id"])
    assert "Canonical search diversity so far:" in brief2["handoff"]
    assert "Nearest prior trials to this round's starting point" in brief2["handoff"]

    # Bind Round 2 study and run experiment 0 (starting candidate).
    req2 = app.improvement.study_request(r2["id"], "Round 2")
    sid2 = app.studies.create(req2, {"engine": "test"})["study_id"]
    app.studies.begin(sid2, {"engine": "test"})
    app.improvement.bind(r2["id"], sid2)
    app.studies.call(
        sid2,
        "backtest.run",
        {"candidate": req2["initial_candidate"]},
        call_id="call-start-0",
        origin={"engine": "test"},
    )
    used_before = app.store.task(sid2)["experiments"]
    assert used_before == 1

    # Pick whichever of Alt10 / Alt15 is NOT Round 2's starting candidate so it exists ONLY in Round 1's archive (sid1).
    start_expr = req2["initial_candidate"]["expression"]
    if "10" in start_expr:
        foreign_run = alt2_run
        foreign_rewrite = c_base.model_copy(update={"name": "Alt15Rewrite", "expression": "-1.0 + (close / Ref(close, 15))"})
    else:
        foreign_run = alt1_run
        foreign_rewrite = c_base.model_copy(update={"name": "Alt10Rewrite", "expression": "-1.0 + (close / Ref(close, 10))"})

    real_engine_run = app.engine.run

    # 1) Cross-round canonical duplicate: MUST refuse with `canonical_duplicate` BEFORE engine.run & budget reservation,
    #    and MUST NOT leak foreign sid1 artifact_id / run_id handles!
    monkeypatch.setattr(
        app.engine,
        "run",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Cross-round duplicate should be intercepted before engine.run")),
    )
    with pytest.raises(Refusal) as exc_info:
        app.studies.call(
            sid2,
            "backtest.run",
            {"candidate": foreign_rewrite.model_dump(mode="json")},
            call_id="call-cross-dup-1",
            origin={"engine": "test"},
        )
    assert exc_info.value.code == "canonical_duplicate"
    assert foreign_run["artifact_id"] not in exc_info.value.detail
    assert foreign_run["run_id"] not in exc_info.value.detail
    assert app.store.task(sid2)["experiments"] == used_before, "Cross-round duplicate refusal MUST NOT burn budget"

    # 2) Same-study canonical duplicate: run a genuinely new candidate in sid2, then submit its algebraic rewrite.
    monkeypatch.setattr(app.engine, "run", real_engine_run)
    local_res = app.studies.call(
        sid2,
        "backtest.run",
        {"candidate": c_local.model_dump(mode="json")},
        call_id="call-local-1",
        origin={"engine": "test"},
    )
    used_after_local = app.store.task(sid2)["experiments"]
    assert used_after_local == used_before + 1

    monkeypatch.setattr(
        app.engine,
        "run",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Same-study duplicate should reuse owned result before engine.run")),
    )
    reused = app.studies.call(
        sid2,
        "backtest.run",
        {"candidate": c_local_dup.model_dump(mode="json")},
        call_id="call-same-dup-2",
        origin={"engine": "test"},
    )
    assert reused["cached"] is True
    assert reused["canonical_duplicate"] is True
    assert reused["reused_artifact_id"] == local_res["artifact_id"]
    assert reused["reused_run_id"] == local_res["run_id"]
    assert reused["candidate_ref"] == local_res["artifact_id"]
    assert app.store.task(sid2)["experiments"] == used_after_local, "Same-study duplicate MUST NOT burn experiment budget"

    # Every downstream tool & nomination path MUST succeed on same-study reused handles!
    read_res = app.studies.call(
        sid2,
        "artifact.read",
        {"artifact_id": reused["artifact_id"], "section": "metrics"},
        call_id="call-read-reused",
        origin={"engine": "test"},
    )
    assert "content" in read_res
    analyze_res = app.studies.call(
        sid2,
        "backtest.analyze",
        {"artifact_id": reused["artifact_id"]},
        call_id="call-analyze-reused",
        origin={"engine": "test"},
    )
    assert analyze_res["artifact_id"].startswith("art-")
    assert reused["artifact_id"] in app.store.artifact_meta(analyze_res["artifact_id"])["refs"]
    audit_res = app.studies.call(
        sid2,
        "account.audit",
        {"artifact_id": reused["artifact_id"]},
        call_id="call-audit-reused",
        origin={"engine": "test"},
    )
    assert audit_res["numeric_checks_passed"] is True
    assert evidence.identity(app, reused["artifact_id"], sid2)["status"] == "known"
    assert evidence.identity(app, reused["run_id"], sid2)["status"] == "known"

    monkeypatch.setattr(app.engine, "run", real_engine_run)
    override_res = app.studies.call(
        sid2,
        "backtest.run",
        {"candidate_ref": reused["candidate_ref"], "overrides": {"top_k": 3}},
        call_id="call-override-reused",
        origin={"engine": "test"},
    )
    assert override_res["artifact_id"] != reused["artifact_id"]

    finished = app.studies.finish(
        sid2,
        "Same-study reused canonical duplicate is owned, readable, auditable, and nominatable.",
        [reused["artifact_id"]],
        [],
        reused["run_id"],
    )
    assert finished["state"] == "completed"
    assert finished["answer"]["candidate_run"] == reused["run_id"]


def test_canonical_dedup_invalidates_on_stale_code_protocol_methods_and_lineage_revocation(tmp_path: Path, monkeypatch):
    """MCA-RC1V2-01 / AQR-RC1-V2-01: find_canonical_duplicate MUST invalidate on code version, protocol, dataset,
    custom/objective methods, or dataset/parent-ancestor cache revocation so Round 2 re-runs cleanly."""
    from raqs import evidence, provenance
    from raqs.compute_cache import revoke_cache

    app = App(tmp_path / "raqs-dedup-freshness", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261231, assets=6, days=180)
    parent_meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    parent_id = parent_meta["id"]
    child_meta = app.datasets.register(
        frame,
        {**source, "derived": {"from": parent_id, "field": "mom_5", "description": "derived child for dedup freshness"}},
        attributes=attrs,
        attributes_source=attrs_source,
    )
    child_id = child_meta["id"]
    dates = child_meta["dates"]
    protocol = Protocol(
        search_start=dates[25],
        search_end=dates[125],
        accept_start=dates[126],
        accept_end=dates[-1],
        train_end=dates[24],
    )
    c_base = Candidate(name="BaseMom", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    c_alt1 = c_base.model_copy(update={"name": "Alt10", "expression": "$close/Ref($close,10)-1"})
    c_alt2 = c_base.model_copy(update={"name": "Alt15", "expression": "$close/Ref($close,15)-1"})

    draft = app.improvement.draft_line(
        "Does canonical dedup invalidate when code, protocol, methods, or lineage cache change?",
        TaskRequest(objective="Dedup freshness", dataset=child_id, protocol=protocol, auto_fields=[]),
        baseline=c_base.model_dump(mode="json"),
        ideas=(c_alt1.model_dump(mode="json"), c_alt2.model_dump(mode="json")),
        settings={"experiments": 20, "round_experiments": 6, "patience": 3},
    )
    line = app.improvement.start_line(draft["request"])["strategy"]

    # Round 1 on derived child dataset -> settle.
    r1 = app.improvement.claim(line)
    req1 = app.improvement.study_request(r1["id"], "Round 1")
    sid1 = app.studies.create(req1, {"engine": "test"})["study_id"]
    app.studies.begin(sid1, {"engine": "test"})
    app.improvement.bind(r1["id"], sid1)
    proto = Protocol.model_validate(req1["protocol"])
    app.engine.run(sid1, child_id, proto, c_base)
    app.engine.run(sid1, child_id, proto, c_alt1)
    app.engine.run(sid1, child_id, proto, c_alt2)
    app.studies.stop(sid1, "budget_exhausted", "done")
    app.improvement.settle(r1["id"])

    # Round 2 bound to sid2; run experiment 0.
    r2 = app.improvement.claim(line)
    req2 = app.improvement.study_request(r2["id"], "Round 2")
    sid2 = app.studies.create(req2, {"engine": "test"})["study_id"]
    app.studies.begin(sid2, {"engine": "test"})
    app.improvement.bind(r2["id"], sid2)
    app.studies.call(
        sid2,
        "backtest.run",
        {"candidate": req2["initial_candidate"]},
        call_id="call-fresh-start-0",
        origin={"engine": "test"},
    )
    proto2 = Protocol.model_validate(req2["protocol"])
    if "10" in req2["initial_candidate"]["expression"]:
        rewrite = c_base.model_copy(update={"name": "Alt15Rewrite", "expression": "-1.0 + (close / Ref(close, 15))"})
    else:
        rewrite = c_base.model_copy(update={"name": "Alt10Rewrite", "expression": "-1.0 + (close / Ref(close, 10))"})

    # Baseline check: fresh cross-round duplicate IS detected.
    fresh_hit = app.improvement.find_canonical_duplicate(
        r2["id"], rewrite, study_id=sid2, dataset=child_id, protocol=proto2
    )
    assert fresh_hit is not None and fresh_hit["scope"] == "cross_round"

    # (1) Stale code version -> MUST return None.
    with monkeypatch.context() as mp:
        mp.setattr(provenance, "source_version", lambda: "stale-" + "0" * 58)
        assert (
            app.improvement.find_canonical_duplicate(
                r2["id"], rewrite, study_id=sid2, dataset=child_id, protocol=proto2
            )
            is None
        )

    # (2) Protocol change (cost / window) -> MUST return None.
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"],
            rewrite,
            study_id=sid2,
            dataset=child_id,
            protocol=proto2.model_copy(update={"fee_bps": proto2.fee_bps + 5.0}),
        )
        is None
    )
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"],
            rewrite,
            study_id=sid2,
            dataset=child_id,
            protocol=proto2.model_copy(update={"search_start": dates[26]}),
        )
        is None
    )

    # (3) Dataset change -> MUST return None.
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"], rewrite, study_id=sid2, dataset=parent_id, protocol=proto2
        )
        is None
    )

    # (4) Custom methods / objective methods change -> MUST return None.
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"],
            rewrite,
            study_id=sid2,
            dataset=child_id,
            protocol=proto2,
            custom_methods={"art-custom-1": {"layer": "signal", "code": "def f(x): return x"}},
        )
        is None
    )
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"],
            rewrite,
            study_id=sid2,
            dataset=child_id,
            protocol=proto2,
            custom_methods={},
            objective_methods=[{"method": "art-obj-1", "parameters": {}}],
        )
        is None
    )

    # (5) Revoking PARENT ancestor dataset invalidates derived child dedup -> Round 2 re-runs cleanly!
    revoke_cache(app.store.root, dataset_id=parent_id, purge_entries=True)
    assert (
        app.improvement.find_canonical_duplicate(
            r2["id"], rewrite, study_id=sid2, dataset=child_id, protocol=proto2
        )
        is None
    )
    rerun = app.studies.call(
        sid2,
        "backtest.run",
        {"candidate": rewrite.model_dump(mode="json")},
        call_id="call-after-parent-revoke",
        origin={"engine": "test"},
    )
    assert rerun.get("canonical_duplicate") is not True
    assert rerun["cached"] is False
    assert evidence.identity(app, rerun["artifact_id"], sid2)["status"] == "known"
    rerun_art = app.store.artifact(rerun["artifact_id"], task_id=sid2)
    assert rerun_art["telemetry"]["lineage_revocation_epochs"][parent_id] == 1


def test_cohort_compare_propagates_verdict_effective_trials_and_none_pbo_status(tmp_path: Path, monkeypatch):
    """P2-C1-02: cohorts.compare sets status='no_identifiable_selection' when pbo['pbo'] is None and forwards verdict/effective_trials."""
    from raqs import cohorts

    app = App(tmp_path / "raqs-cohort-p2", Settings())
    meta, protocol, _ = _setup_study(app, seed=20261231, assets=6, days=120)
    req = TaskRequest(objective="Cohort P2 test", dataset=meta["id"], protocol=protocol, auto_fields=[])

    members = []
    for idx, expr in enumerate(("$close/Ref($close,5)-1", "$close/Ref($close,10)-1")):
        sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
        app.studies.begin(sid, {"engine": "test"})
        run = app.engine.run(sid, meta["id"], protocol, Candidate(name=f"M{idx}", expression=expr, top_k=2, rebalance_every=5))
        app.studies.finish(sid, "done", [run["artifact_id"]], [], run["run_id"])
        members.append({"study_id": sid, "run_id": run["run_id"]})

    # Real compare propagates verdict & effective_trials.
    real_res = cohorts.compare(app.store, members)
    assert "verdict" in real_res["diagnostics"]
    assert "effective_trials" in real_res["diagnostics"]

    # Mock selection.analyze returning pbo={"pbo": None, "status": "no_valid_splits"} -> status MUST NOT be "measured"!
    monkeypatch.setattr(
        cohorts,
        "analyze",
        lambda *a, **kw: {
            "pbo": {"pbo": None, "status": "no_valid_splits"},
            "dsr": {"probability": None, "status": "uncomputable"},
            "effective_trials": {"status": "uncomputable", "n_raw": 2, "n_eff": None},
            "verdict": {"status": "uncomputable", "claims_robustness": False, "proof_required": True},
            "cohort_size": 2,
            "observations": 40,
        },
    )
    none_pbo_res = cohorts.compare(app.store, members)
    assert none_pbo_res["diagnostics"]["status"] == "no_identifiable_selection"
    assert none_pbo_res["diagnostics"]["verdict"]["status"] == "uncomputable"
    assert none_pbo_res["diagnostics"]["effective_trials"]["status"] == "uncomputable"


def test_finalize_trial_is_strictly_monotonic_terminal_guard(tmp_path):
    """Store.finalize_trial() MUST only transition from 'running'; stale/duplicate callbacks cannot mutate terminal rows."""
    store = Store(tmp_path / "ledger.db")

    # 1) running -> completed succeeds once; stale 'failed' callback is a no-op returning False.
    t1 = store.record_trial(
        family_id="fam-1",
        dataset="data-1",
        study_id="study-1",
        run_id="run-monotonic-1",
        campaign_id=None,
        hypothesis_id=None,
        canonical_candidate_digest="dig-1",
        canonical_expression="close",
        purpose="strategy",
        consumed_split="search",
        outcome_status="running",
    )
    assert store.finalize_trial(
        t1,
        outcome_status="completed",
        sharpe_summary=1.25,
        return_summary=0.14,
        observation_count=60,
        look="search",
    ) is True
    row_after_first = dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t1,)).fetchone())
    assert row_after_first["outcome_status"] == "completed"
    assert row_after_first["sharpe_summary"] == pytest.approx(1.25)

    assert store.finalize_trial(
        t1,
        outcome_status="failed",
        sharpe_summary=-9.99,
        return_summary=-0.99,
        observation_count=1,
        error_code="stale_callback",
    ) is False
    row_after_stale = dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t1,)).fetchone())
    assert row_after_stale == row_after_first, "Terminal 'completed' row MUST remain immutable against stale callback"

    # 2) running -> failed cannot be overwritten by a late 'completed' callback.
    t2 = store.record_trial(
        family_id="fam-1",
        dataset="data-1",
        study_id="study-1",
        run_id="run-monotonic-2",
        campaign_id=None,
        hypothesis_id=None,
        canonical_candidate_digest="dig-2",
        canonical_expression="Ref(close,1)",
        purpose="strategy",
        consumed_split="search",
        outcome_status="running",
    )
    assert store.finalize_trial(t2, outcome_status="failed", error_code="engine_err") is True
    row_failed = dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t2,)).fetchone())
    assert store.finalize_trial(t2, outcome_status="completed", sharpe_summary=3.5) is False
    assert dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t2,)).fetchone()) == row_failed

    # 3) mark_study_abandoned_trials() transitions running -> abandoned; late finalize_trial cannot overwrite.
    t3 = store.record_trial(
        family_id="fam-1",
        dataset="data-1",
        study_id="study-abort",
        run_id="run-monotonic-3",
        campaign_id=None,
        hypothesis_id=None,
        canonical_candidate_digest="dig-3",
        canonical_expression="Ref(close,2)",
        purpose="strategy",
        consumed_split="search",
        outcome_status="running",
    )
    assert store.mark_study_abandoned_trials("study-abort", status="abandoned") == 1
    row_abandoned = dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t3,)).fetchone())
    assert row_abandoned["outcome_status"] == "abandoned"
    assert store.finalize_trial(t3, outcome_status="completed", sharpe_summary=2.0) is False
    assert dict(store.db.execute("SELECT * FROM trial_ledger WHERE id=?", (t3,)).fetchone()) == row_abandoned


def test_four_trial_count_fields_parity_across_dsr_branches():
    """Verify trials_raw, assumed_independent_trials (raw contract), trials_effective, and effective_trials_used stay aligned."""
    rng = np.random.default_rng(77)
    # Normal correlated cohort: explicit assumed_independent_trials=12 stays raw, while effective_trials_used uses n_eff.
    f = rng.normal(0.0, 0.01, size=(120, 1))
    mat = np.sqrt(0.6) * f + np.sqrt(0.4) * rng.normal(0.0, 0.01, size=(120, 6))
    neff = effective_independent_trials(mat, n_raw=12)
    dsr_norm = deflated_sharpe(
        mat,
        assumed_trials=12.0,
        n_raw=12,
        n_eff=neff["n_eff"],
        mean_offdiag_corr=neff["mean_offdiag_corr"],
    )
    assert dsr_norm["trials_raw"] == 12
    assert dsr_norm["assumed_independent_trials"] == 12.0
    assert dsr_norm["trials_effective"] == pytest.approx(neff["n_eff"])
    assert dsr_norm["effective_trials_used"] == pytest.approx(neff["n_eff"])

    # Uncomputable n_eff branch: preserves raw counts and sets effective counts to None.
    dsr_uncomp = deflated_sharpe(mat, assumed_trials=None, n_raw=12, n_eff=None)
    assert dsr_uncomp["status"] == "uncomputable_n_eff"
    assert dsr_uncomp["trials_raw"] == 12
    assert dsr_uncomp["assumed_independent_trials"] == 12.0
    assert dsr_uncomp["trials_effective"] is None
    assert dsr_uncomp["effective_trials_used"] is None

    # Undefined Sharpe (constant zero returns) branch: exposes all four fields cleanly.
    zeros = np.zeros((40, 4), dtype=float)
    dsr_undef = deflated_sharpe(zeros, assumed_trials=8.0, n_raw=8, n_eff=None)
    assert dsr_undef["status"] == "undefined_sharpe"
    assert dsr_undef["trials_raw"] == 8
    assert dsr_undef["assumed_independent_trials"] == 8.0
    assert dsr_undef["trials_effective"] is None
    assert dsr_undef["effective_trials_used"] is None
