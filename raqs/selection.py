"""Conditional selection-bias diagnostics on comparable recorded trial cohorts."""

from __future__ import annotations

from itertools import combinations

import numpy as np
from scipy.stats import kurtosis, norm, rankdata, skew

from raqs.contracts import Protocol, Refusal, SelectionDiagnosticSpec, canonical, finite
from raqs.strategies import configuration


def probabilistic_sharpe(returns, reference=0):
    r = np.asarray(returns, dtype=float)
    if len(r) < 4 or not np.isfinite(r).all() or np.std(r, ddof=1) < 1e-12:
        return None
    ratio = r.mean() / r.std(ddof=1)
    third, fourth = skew(r, bias=False), kurtosis(r, fisher=False, bias=False)
    variance = 1 - third * ratio + (fourth - 1) / 4 * ratio**2
    if not np.isfinite(variance) or variance <= 0:
        return None
    return float(norm.cdf((ratio - reference) * np.sqrt(len(r) - 1) / np.sqrt(variance)))


# Calibrated default multiple-testing thresholds (validated via Null Control vs Planted Signal sweep via null-control sweep).
DEFAULT_PBO_MAX = 0.50
DEFAULT_DSR_MIN = 0.75


def effective_independent_trials(
    matrix,
    *,
    n_raw: int | None = None,
    min_overlap: int = 12,
) -> dict:
    """Estimate correlation-adjusted effective independent trials `N_eff` from trial return correlations.

    Uses the Shannon spectral entropy effective rank of the symmetrized pairwise return correlation
    matrix `C`: `K_erank = exp(-sum(p_i * ln(p_i)))` with `p_i = lambda_i / sum(lambda_j)` in `[1, K_valid]`
    (and co-reports the eigenvalue participation ratio `(sum lambda_i)^2 / sum(lambda_i^2)` for reference).
    Equals `1.0` for identical clone series and `K_valid` for mutually orthogonal series.
    Scales conservatively to total family trials `N_raw` (`trial_ledger`) via `clip(N_raw * K_erank / K_valid, 1, N_raw)`.
    Fails closed (`status="uncomputable"`, `n_eff=None`) on insufficient overlap, `< 2` non-constant trials,
    or non-finite/degenerate correlation matrices.
    """
    arr = np.asarray(matrix, dtype=float)
    if arr.ndim != 2:
        raw_count = int(n_raw or 0)
        return {
            "status": "uncomputable",
            "reason": "invalid_matrix_shape",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": 0,
            "overlap_bars": 0,
            "effective_rank": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    t_bars, k_cols = arr.shape
    raw_count = max(int(n_raw) if n_raw is not None else k_cols, k_cols)
    if t_bars < min_overlap or k_cols < 2:
        return {
            "status": "uncomputable",
            "reason": "insufficient_overlap_or_trials",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": k_cols,
            "overlap_bars": int(t_bars),
            "effective_rank": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    finite_rows = np.isfinite(arr).all(axis=1)
    clean = arr[finite_rows]
    if len(clean) < min_overlap:
        return {
            "status": "uncomputable",
            "reason": "insufficient_finite_overlap",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": k_cols,
            "overlap_bars": int(len(clean)),
            "effective_rank": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    stds = clean.std(axis=0, ddof=1)
    valid = stds > 1e-12
    k_valid = int(valid.sum())
    if k_valid < 2:
        return {
            "status": "uncomputable",
            "reason": "fewer_than_two_nonconstant_trials",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": k_valid,
            "overlap_bars": int(len(clean)),
            "effective_rank": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    corr = np.corrcoef(clean[:, valid], rowvar=False)
    if corr.ndim != 2 or not np.isfinite(corr).all():
        return {
            "status": "uncomputable",
            "reason": "nonfinite_correlation_matrix",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": k_valid,
            "overlap_bars": int(len(clean)),
            "effective_rank": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    sym = 0.5 * (corr + corr.T)
    np.fill_diagonal(sym, 1.0)
    eigvals = np.linalg.eigvalsh(sym)
    eigvals = np.clip(eigvals, 0.0, None)
    trace = float(eigvals.sum())
    sq_sum = float(np.square(eigvals).sum())
    if trace <= 1e-12 or sq_sum <= 1e-12:
        return {
            "status": "uncomputable",
            "reason": "singular_eigen_spectrum",
            "n_raw": raw_count,
            "n_eff": None,
            "k_measured": k_valid,
            "overlap_bars": int(len(clean)),
            "effective_rank": None,
            "participation_ratio": None,
            "independence_ratio": None,
            "mean_offdiag_corr": None,
        }
    probs = eigvals / trace
    pos = probs[probs > 1e-15]
    shannon_entropy = float(-np.sum(pos * np.log(pos)))
    k_erank = float(np.clip(np.exp(shannon_entropy), 1.0, float(k_valid)))
    k_part = float(np.clip((trace * trace) / sq_sum, 1.0, float(k_valid)))
    indep_ratio = float(k_erank / k_valid)
    n_eff = float(np.clip(raw_count * indep_ratio, 1.0, float(raw_count)))
    offdiag_mask = ~np.eye(k_valid, dtype=bool)
    mean_corr = float(sym[offdiag_mask].mean()) if offdiag_mask.any() else 0.0
    return {
        "status": "measured",
        "reason": None,
        "n_raw": raw_count,
        "n_eff": round(n_eff, 6),
        "k_measured": k_valid,
        "overlap_bars": int(len(clean)),
        "effective_rank": round(k_erank, 6),
        "participation_ratio": round(k_part, 6),
        "effective_rank_method": "shannon_spectral_entropy",
        "independence_ratio": round(indep_ratio, 6),
        "mean_offdiag_corr": round(mean_corr, 6),
    }


def _gumbel_max_factor(trials: float) -> float:
    """Monotone non-negative expected-max multiplier g(N) >= 0 for all N >= 1.

    For N >= 2 uses the Bailey & Lopez de Prado (2014) asymptotic Gumbel formula
    `(1 - gamma) * Phi^-1(1 - 1/N) + gamma * Phi^-1(1 - 1/(N*e))` (strictly positive and increasing).
    For 1 <= N < 2 linearly interpolates `(N - 1) * g(2)` so g(1) = 0, g(N) >= 0 everywhere,
    and g is continuous at N = 1 and N = 2, preventing negative reference Sharpe hurdles when
    1 < N_eff < 1.284 on near-clone cohorts (AQR-RC1-01).
    """
    n = float(trials)
    if not np.isfinite(n) or n <= 1.0:
        return 0.0
    gamma = 0.5772156649015329
    if n < 2.0:
        p1_2 = 0.5
        p2_2 = 1.0 - 1.0 / (2.0 * np.e)
        g2 = float((1.0 - gamma) * norm.ppf(p1_2) + gamma * norm.ppf(p2_2))
        return float((n - 1.0) * g2)
    p1 = float(np.clip(1.0 - 1.0 / n, 1e-12, 1.0 - 1e-12))
    p2 = float(np.clip(1.0 - 1.0 / (n * np.e), 1e-12, 1.0 - 1e-12))
    return max(0.0, float((1.0 - gamma) * norm.ppf(p1) + gamma * norm.ppf(p2)))


def deflated_sharpe(
    matrix,
    assumed_trials=None,
    *,
    all_trial_sharpes=None,
    n_raw: int | None = None,
    n_eff: float | None = None,
    mean_offdiag_corr: float | None = None,
    selected_column: int | None = None,
):
    """Deflated Sharpe Ratio (Bailey & Lopez de Prado 2014) with untruncated dispersion & `N_eff` support.

    When `all_trial_sharpes` is supplied (all tested trials in the data-exposure family, including failed-constraint
    and non-qualifying candidates), cross-trial Sharpe dispersion is estimated without survivor truncation bias.
    When `mean_offdiag_corr` (> 0) is provided, adjusts sample cross-sectional std by `1 / sqrt(1 - rho_bar)` to
    recover marginal Sharpe variance `E[s^2] = (1 - rho_bar) * sigma^2` and prevent correlated-null FPR inflation.
    Co-reports `trials_raw` (`N_raw`) and `trials_effective` (`N_eff`).
    """
    arr = np.asarray(matrix, dtype=float)
    deviations = arr.std(axis=0, ddof=1)
    valid = deviations > 1e-12
    raw_trials = int(n_raw) if n_raw is not None else int(max(int(valid.sum()), int(round(assumed_trials)) if assumed_trials else 0))
    assumed_reported = float(assumed_trials) if assumed_trials is not None else float(raw_trials)
    if not valid.any():
        return {
            "status": "undefined_sharpe",
            "probability": None,
            "assumed_independent_trials": assumed_reported,
            "trials_raw": raw_trials,
            "trials_effective": float(n_eff) if n_eff is not None and np.isfinite(float(n_eff)) else None,
            "effective_trials_used": None,
        }
    ratios = np.full(arr.shape[1], np.nan)
    ratios[valid] = arr[:, valid].mean(axis=0) / deviations[valid]
    if selected_column is not None:
        if not (0 <= selected_column < arr.shape[1]) or not np.isfinite(ratios[selected_column]):
            return {
                "status": "undefined_sharpe",
                "selected_column": int(selected_column) if 0 <= selected_column < arr.shape[1] else None,
                "observed_sharpe_per_session": None,
                "probability": None,
                "assumed_independent_trials": assumed_reported,
                "trials_raw": raw_trials,
                "trials_effective": float(n_eff) if n_eff is not None and np.isfinite(float(n_eff)) else None,
                "effective_trials_used": None,
            }
        selected = int(selected_column)
    else:
        selected = int(np.nanargmax(ratios))

    # Untruncated cross-trial Sharpe dispersion across all family trials when supplied.
    untruncated = None
    if all_trial_sharpes is not None:
        cleaned = np.array([float(x) for x in all_trial_sharpes if x is not None and np.isfinite(float(x))], dtype=float)
        if len(cleaned) >= 2:
            untruncated = cleaned
    if untruncated is not None:
        raw_dispersion = float(np.std(untruncated, ddof=1))
        dispersion_source = "untruncated_family"
        dispersion_trials = int(len(untruncated))
    else:
        raw_dispersion = float(np.std(ratios[valid], ddof=1)) if valid.sum() > 1 else None
        dispersion_source = "cohort_matrix"
        dispersion_trials = int(valid.sum())

    # Debias cross-sectional std under positive pairwise correlation: E[s^2] = (1 - rho_bar) * sigma^2.
    corr_scale = 1.0
    if (
        raw_dispersion is not None
        and mean_offdiag_corr is not None
        and np.isfinite(float(mean_offdiag_corr))
        and float(mean_offdiag_corr) > 0.0
    ):
        rho_clipped = min(0.95, max(0.0, float(mean_offdiag_corr)))
        corr_scale = 1.0 / float(np.sqrt(max(0.05, 1.0 - rho_clipped)))
    dispersion = float(raw_dispersion * corr_scale) if raw_dispersion is not None else None

    if n_eff is not None and np.isfinite(float(n_eff)):
        trials = float(n_eff)
        trials_basis = "effective_n_eff"
    elif assumed_trials is not None and np.isfinite(float(assumed_trials)):
        trials = float(assumed_trials)
        trials_basis = "assumed_independent"
    elif n_raw is not None and n_raw >= 2 and n_eff is None:
        return {
            "status": "uncomputable_n_eff",
            "selected_column": selected,
            "observed_sharpe_per_session": float(ratios[selected]),
            "assumed_independent_trials": assumed_reported,
            "trials_raw": raw_trials,
            "trials_effective": None,
            "effective_trials_used": None,
            "trials_basis": "uncomputable",
            "trial_sharpe_sample_std": raw_dispersion,
            "trial_sharpe_debiased_std": dispersion,
            "dispersion_source": dispersion_source,
            "untruncated_trial_count": dispersion_trials,
            "reference_sharpe_per_session": None,
            "probability": None,
            "psr_against_zero": probabilistic_sharpe(arr[:, selected]),
        }
    else:
        trials = float(int(valid.sum()))
        trials_basis = "cohort_valid_columns"

    result = {
        "status": "insufficient_trial_dispersion",
        "selected_column": selected,
        "observed_sharpe_per_session": float(ratios[selected]),
        "assumed_independent_trials": assumed_reported,
        "trials_raw": raw_trials,
        "trials_effective": float(n_eff) if n_eff is not None and np.isfinite(float(n_eff)) else None,
        "effective_trials_used": trials,
        "trials_basis": trials_basis,
        "trial_sharpe_sample_std": raw_dispersion,
        "trial_sharpe_debiased_std": dispersion,
        "dispersion_source": dispersion_source,
        "untruncated_trial_count": dispersion_trials,
        "reference_sharpe_per_session": None,
        "probability": None,
        "psr_against_zero": probabilistic_sharpe(arr[:, selected]),
    }
    if trials <= 1.0 + 1e-9:
        # Validly computed N_eff <= 1 (e.g., identical clones whose cross-trial dispersion is 0):
        # expected max of 1 effective independent trial is 0 -> PSR(0) (P1-C1-02).
        result.update(
            status="conditional_estimate",
            reference_sharpe_per_session=0.0,
            probability=probabilistic_sharpe(arr[:, selected], 0.0),
        )
    elif dispersion is not None and dispersion > 1e-12:
        reference = dispersion * _gumbel_max_factor(trials)
        result.update(
            status="conditional_estimate",
            reference_sharpe_per_session=float(reference),
            probability=probabilistic_sharpe(arr[:, selected], reference),
        )
    return result


VALID_DSR_STATUSES = frozenset({"measured", "conditional_estimate"})


def multiple_testing_verdict(
    *,
    pbo: float | None,
    pbo_status: str,
    deflated_sharpe_prob: float | None,
    dsr_status: str,
    trials_raw: int,
    trials_effective: float | None,
    n_eff_status: str,
    purge_bars: int,
    embargo_bars: int,
    pbo_max: float = DEFAULT_PBO_MAX,
    dsr_min: float = DEFAULT_DSR_MIN,
) -> dict:
    """Authoritative 3-state multiple-testing verdict (`measured_ok` | `adverse` | `uncomputable`).

    Fail-closed contract:
      - `adverse`: a validly measured PBO or untruncated DSR breaches calibrated overfitting/luck thresholds;
        blocks/demotes promotion.
      - `uncomputable`: insufficient trials, bars after purge/embargo, dispersion, or effective-rank data;
        forbids claiming robustness (`claims_robustness=False`, `proof_required=True`).
      - `measured_ok`: both Purged/Embargoed PBO and Untruncated DSR (with valid `N_eff`) were computed
        and passed calibrated thresholds.
    """
    adverse_reasons: list[str] = []
    uncomputable_reasons: list[str] = []

    if pbo is not None:
        if pbo >= pbo_max:
            adverse_reasons.append(
                f"Purged CSCV probability of backtest overfitting is {pbo * 100:.1f}% (threshold < {pbo_max * 100:.0f}%)"
            )
    else:
        uncomputable_reasons.append(f"Purged CSCV overfitting probability could not be estimated ({pbo_status})")

    if deflated_sharpe_prob is not None:
        if deflated_sharpe_prob < dsr_min:
            n_eff_label = f"{trials_effective:.1f}" if trials_effective is not None else "n/a"
            adverse_reasons.append(
                f"Untruncated deflated Sharpe probability is {deflated_sharpe_prob * 100:.1f}% "
                f"(threshold >= {dsr_min * 100:.0f}% across {n_eff_label} effective / {trials_raw} raw trials)"
            )
    else:
        uncomputable_reasons.append(f"Untruncated deflated Sharpe ratio could not be estimated ({dsr_status})")

    if n_eff_status != "measured" and trials_raw >= 2:
        uncomputable_reasons.append(f"Correlation-adjusted effective trial count N_eff could not be estimated ({n_eff_status})")

    if adverse_reasons:
        status = "adverse"
        gate_action = "block"
        reasons = [*adverse_reasons, *uncomputable_reasons]
    elif uncomputable_reasons:
        status = "uncomputable"
        gate_action = "require_proof"
        reasons = uncomputable_reasons
    else:
        status = "measured_ok"
        gate_action = "allow"
        reasons = []

    return {
        "status": status,
        "claims_robustness": status == "measured_ok",
        "proof_required": status == "uncomputable",
        "blocks_oos": status in {"adverse", "uncomputable"},
        "abstain_no_edge": status in {"adverse", "uncomputable"},
        "gate_action": gate_action,
        "reasons": reasons,
        "pbo": pbo,
        "pbo_status": pbo_status,
        "deflated_sharpe": deflated_sharpe_prob,
        "dsr_status": dsr_status,
        "trials_raw": int(trials_raw),
        "trials_effective": trials_effective,
        "n_eff_status": n_eff_status,
        "purge_bars": int(purge_bars),
        "embargo_bars": int(embargo_bars),
        "thresholds": {"pbo_max": float(pbo_max), "dsr_min": float(dsr_min)},
    }


def holm_bonferroni_adjust(
    p_values: list[float] | tuple[float, ...],
    *,
    alpha: float = 0.05,
    m_max: int = 5,
) -> dict:
    """Batch Holm-Bonferroni family-wise error control capped at `m_max` hypotheses (sealed OOS D-4/D-5)."""
    vals = [float(p) for p in p_values]
    m = len(vals)
    if m == 0:
        raise Refusal("holm_empty", "At least one hypothesis p-value is required")
    if m > int(m_max):
        raise Refusal("holdout_budget_exhausted", f"Batch size {m} exceeds M_max={m_max} for Holm-Bonferroni control")
    if any((not np.isfinite(p)) or p < 0.0 or p > 1.0 for p in vals):
        raise Refusal("holm_invalid_p", "p-values must be finite probabilities in [0, 1]")
    order = sorted(range(m), key=lambda idx: vals[idx])
    adjusted = [0.0] * m
    thresholds = [0.0] * m
    rejected = [False] * m
    running_max = 0.0
    still_rejecting = True
    for rank, orig_idx in enumerate(order):
        denom = m - rank
        thr = alpha / denom
        adj = min(1.0, max(running_max, vals[orig_idx] * denom))
        running_max = adj
        adjusted[orig_idx] = adj
        thresholds[orig_idx] = thr
        if still_rejecting and vals[orig_idx] <= thr:
            rejected[orig_idx] = True
        else:
            still_rejecting = False
    return {
        "method": "holm_bonferroni",
        "alpha": float(alpha),
        "m": m,
        "m_max": int(m_max),
        "p_values": vals,
        "adjusted_p_values": adjusted,
        "step_thresholds": thresholds,
        "rejected": rejected,
        "any_rejected": any(rejected),
    }


def geometric_alpha_spending(
    look_index: int,
    *,
    alpha: float = 0.05,
    delta: float = 0.70,
    m_max: int = 5,
    scheme: str = "front_loaded_geometric",
) -> dict:
    """sealed OOS D-4 sequential alpha-spending (front-loaded geometric delta=0.70 or uniform Bonferroni).

    Explicitly bans back-loaded O'Brien-Fleming (OBF) spending on sealed holdout evaluation.
    """
    if scheme.lower() in {"obf", "obrien_fleming", "back_loaded"}:
        raise Refusal("alpha_spending_forbidden", "Back-loaded OBF spending is forbidden for sealed OOS sealed OOS")
    alpha_val = float(alpha)
    if not (np.isfinite(alpha_val) and 0.0 < alpha_val < 1.0):
        raise Refusal("alpha_spending_invalid", f"Alpha must be finite in (0, 1); got {alpha!r}")
    k = int(look_index)
    m = int(m_max)
    if k < 1 or k > m:
        raise Refusal("holdout_budget_exhausted", f"Sequential look {k} outside [1, M_max={m}]")
    if scheme == "uniform_bonferroni":
        threshold = float(alpha) / m
        cumulative = threshold * k
    else:
        if not (0.0 < float(delta) < 1.0):
            raise Refusal("alpha_spending_invalid", "Geometric spending delta must be in (0, 1)")
        weights = [float(delta) ** i for i in range(m)]
        total_w = sum(weights)
        threshold = float(alpha) * weights[k - 1] / total_w
        cumulative = float(alpha) * sum(weights[:k]) / total_w
    return {
        "scheme": scheme,
        "look_index": k,
        "m_max": m,
        "alpha": float(alpha),
        "delta": float(delta) if scheme != "uniform_bonferroni" else None,
        "look_alpha": threshold,
        "cumulative_alpha": cumulative,
    }


def paired_block_bootstrap_p_value(
    candidate_returns,
    baseline_returns,
    *,
    benchmark_returns=None,
    objective: str = "mean_diff",
    block_size: int = 5,
    draws: int = 20_000,
    min_draws: int = 20_000,
    seed: int = 0,
) -> dict:
    """One-sided paired block bootstrap test (H0: candidate <= baseline) with sealed OOS D-4/D-5
    requirement `draws >= 20,000` for Holm-Bonferroni tail precision.

    Supports both raw `mean_diff` (default for backward compatibility) and unified objective metrics
    (`net_return`, `excess_return`, `sharpe`) matching `paired_confidence()`.
    """
    if objective not in {"mean_diff", "net_return", "excess_return", "sharpe"}:
        raise Refusal(
            "invalid_objective",
            f"Unsupported paired block bootstrap objective {objective!r}; expected one of mean_diff, net_return, excess_return, sharpe",
        )
    if int(draws) < int(min_draws):
        raise Refusal(
            "bootstrap_draws_insufficient",
            f"Formal paired block bootstrap requires draws >= {min_draws} (got {draws})",
        )
    cand = np.asarray(candidate_returns, dtype=float)
    base = np.asarray(baseline_returns, dtype=float)
    n = min(len(cand), len(base))
    if n < max(10, int(block_size) * 2):
        return {"status": "insufficient_observations", "n": int(n), "draws": int(draws), "p_value": None, "observed_mean_diff": None}
    cand = cand[:n]
    base = base[:n]
    if objective != "mean_diff":
        bench = (
            np.asarray(benchmark_returns, dtype=float)[:n]
            if benchmark_returns is not None
            else np.zeros(n, dtype=float)
        )
        finite_mask = np.isfinite(cand) & np.isfinite(base) & np.isfinite(bench)
        cand, base, bench = cand[finite_mask], base[finite_mask], bench[finite_mask]
        n = len(cand)
        if n < max(10, int(block_size) * 2):
            return {"status": "insufficient_observations", "n": int(n), "draws": int(draws), "p_value": None, "observed_mean_diff": None}
        obs_lead = float(_lead(cand[None, :], base[None, :], bench[None, :], objective)[0])
        if not np.isfinite(obs_lead):
            return {
                "status": "uncomputable",
                "objective": objective,
                "n": int(n),
                "draws": int(draws),
                "p_value": None,
                "observed_mean_diff": None,
                "observed_lead": None,
            }
        diff_mean = float(np.mean(cand - base))
        blk = max(1, int(block_size))
        n_blocks = int(np.ceil(n / blk))
        rng = np.random.default_rng(seed)
        chunk = 4000
        exceed = 0
        valid_draws = 0
        done = 0
        offsets = np.arange(blk)
        if objective in ("net_return", "excess_return"):
            # Unbounded monotone-equivalent additive log-wealth difference sum(log1p(r_c) - log1p(r_b))
            # eliminates bounded-wealth Hall-Wilson floor-hit distortion (W3-RQ3-P0-03).
            if objective == "excess_return" and bool(np.any(bench <= -1.0)):
                return {
                    "status": "uncomputable",
                    "objective": objective,
                    "n": int(n),
                    "draws": int(draws),
                    "p_value": None,
                    "observed_mean_diff": diff_mean,
                    "observed_lead": obs_lead,
                }
            if bool(np.any(cand <= -1.0)):
                return {
                    "status": "measured",
                    "objective": objective,
                    "n": int(n),
                    "block_size": blk,
                    "draws": int(draws),
                    "observed_mean_diff": diff_mean,
                    "observed_lead": obs_lead,
                    "p_value": 1.0,
                }
            if bool(np.any(base <= -1.0)):
                # Explicit baseline ruin handling without arbitrary -1+1e-12 clamp spike (W3-RQ4-P0-03).
                return {
                    "status": "uncomputable",
                    "reason": "baseline_ruined",
                    "objective": objective,
                    "n": int(n),
                    "draws": int(draws),
                    "observed_mean_diff": diff_mean,
                    "observed_lead": obs_lead,
                    "p_value": None,
                }
            log_diff = np.log1p(cand) - np.log1p(base)
            obs_log = float(np.sum(log_diff))
            centered_log = log_diff - (obs_log / float(n))
            while done < int(draws):
                cur = min(chunk, int(draws) - done)
                starts = rng.integers(0, n, size=(cur, n_blocks))
                idx = (starts[:, :, None] + offsets) % n
                picks = idx.reshape(cur, -1)[:, :n]
                boot_sums = centered_log[picks].sum(axis=1)
                valid_draws += int(len(boot_sums))
                exceed += int(np.sum(boot_sums >= (obs_log - 1e-12)))
                done += cur
        else:
            # Hall-Wilson (1991) / Ledoit-Wolf (2008) null-centered block bootstrap test statistic:
            # for Sharpe differences, recenter `(leads - obs_lead)` to preserve exact H0 calibration
            # across arbitrary volatility ratios.
            while done < int(draws):
                cur = min(chunk, int(draws) - done)
                starts = rng.integers(0, n, size=(cur, n_blocks))
                idx = (starts[:, :, None] + offsets) % n
                picks = idx.reshape(cur, -1)[:, :n]
                leads = _lead(cand[picks], base[picks], bench[picks], objective)
                finite_leads = leads[np.isfinite(leads)]
                valid_draws += int(len(finite_leads))
                exceed += int(np.sum((finite_leads - obs_lead) >= (obs_lead - 1e-12)))
                done += cur
        if valid_draws == 0:
            return {
                "status": "uncomputable",
                "objective": objective,
                "n": int(n),
                "draws": int(draws),
                "p_value": None,
                "observed_mean_diff": diff_mean,
                "observed_lead": obs_lead,
            }
        p_value = float((exceed + 1) / (valid_draws + 1))
        return {
            "status": "measured",
            "objective": objective,
            "n": int(n),
            "block_size": blk,
            "draws": int(valid_draws),
            "observed_mean_diff": diff_mean,
            "observed_lead": obs_lead,
            "p_value": p_value,
        }
    diff = cand - base
    finite_mask = np.isfinite(diff)
    diff = diff[finite_mask]
    n = len(diff)
    if n < max(10, int(block_size) * 2):
        return {"status": "insufficient_observations", "n": int(n), "draws": int(draws), "p_value": None, "observed_mean_diff": None}
    obs_mean = float(diff.mean())
    centered = diff - obs_mean
    blk = max(1, int(block_size))
    n_blocks = int(np.ceil(n / blk))
    rng = np.random.default_rng(seed)
    chunk = 4000
    exceed = 0
    done = 0
    offsets = np.arange(blk)
    while done < int(draws):
        cur = min(chunk, int(draws) - done)
        starts = rng.integers(0, n, size=(cur, n_blocks))
        idx = (starts[:, :, None] + offsets) % n
        sampled = centered[idx.reshape(cur, -1)[:, :n]]
        means = sampled.mean(axis=1)
        exceed += int(np.sum(means >= obs_mean))
        done += cur
    p_value = float((exceed + 1) / (int(draws) + 1))
    return {
        "status": "measured",
        "objective": "mean_diff",
        "n": int(n),
        "block_size": blk,
        "draws": int(draws),
        "observed_mean_diff": obs_mean,
        "p_value": p_value,
    }


def score(values, statistic):
    """Each column's score over these rows under the declared statistic; NaN where a Sharpe has no variance."""
    if statistic == "mean":
        return values.mean(axis=0)
    if statistic == "compound_return":
        return np.prod(1 + values, axis=0) - 1
    std = values.std(axis=0, ddof=1)
    return np.divide(values.mean(axis=0), std, out=np.full(values.shape[1], np.nan), where=std > 1e-12)


# Cross-validating a choice on one search period: consecutive blocks of about BLOCK_DAYS trading days, between
# MIN_BLOCKS and MAX_BLOCKS of them, in time order. Configurations are not fitted on the blocks, so no purging is needed.
BLOCK_DAYS = 60
MIN_BLOCKS = 3
MAX_BLOCKS = 6


def block_comparison(candidate, baseline, benchmark, objective, dates=None):
    """A configuration against the version in use, measured alike, block by block over a search period: each block's
    objective (compound return, or against the benchmark, or annualized Sharpe) for both, their difference, the mean
    difference, the share of blocks it is ahead in, and the mean less one standard error as a lower bound that ranks
    consistent improvements above a single strong block."""
    count = min(MAX_BLOCKS, max(MIN_BLOCKS, len(candidate) // BLOCK_DAYS))
    blocks = np.array_split(np.arange(len(candidate)), count)

    def value(returns, block):
        if objective == "sharpe":
            sharpe = score(returns[block].reshape(-1, 1), "sharpe")[0]
            return float(sharpe * np.sqrt(252)) if np.isfinite(sharpe) else None
        compound = float(score(returns[block].reshape(-1, 1), "compound_return")[0])
        if objective == "excess_return":
            return (1 + compound) / (1 + float(score(benchmark[block].reshape(-1, 1), "compound_return")[0])) - 1
        return compound

    rows = []
    for block in blocks:
        ours, theirs = value(candidate, block), value(baseline, block)
        rows.append({
            "start": dates[block[0]] if dates else int(block[0]),
            "end": dates[block[-1]] if dates else int(block[-1]),
            "candidate": ours,
            "in_use": theirs,
            "difference": None if ours is None or theirs is None else ours - theirs,
        })
    differences = np.array([row["difference"] for row in rows if row["difference"] is not None], dtype=float)
    if len(differences) < MIN_BLOCKS:
        return {"blocks": rows, "mean": None, "wins": 0.0, "lower": None}
    mean = float(differences.mean())
    lower = mean - float(differences.std(ddof=1)) / np.sqrt(len(differences))
    return {"blocks": rows, "mean": mean, "wins": float((differences > 0).mean()), "lower": float(lower)}


def _block_picks(days, block, draws, seed):
    """Moving-block resamples of `days` observations: `draws` rows of day indices, built from blocks of `block`
    consecutive days so that within-block dependence stays. None when there are too few days for two blocks."""
    if days < 2 * block:
        return None
    rng = np.random.default_rng(seed)
    starts = rng.integers(0, days - block + 1, size=(draws, -(-days // block)))
    return (starts[:, :, None] + np.arange(block)[None, None, :]).reshape(draws, -1)[:, :days]


def _annualized_sharpe(values):
    """Each row's annualized Sharpe ratio; zero for a row without variation."""
    deviation = values.std(axis=1, ddof=1)
    return np.divide(values.mean(axis=1), deviation, out=np.zeros(len(values)), where=deviation > 1e-12) * np.sqrt(252)


def block_interval(returns, *, level=0.9, block=5, draws=2000, seed=0):
    """The range of annualized Sharpe ratios a run's daily returns support: the central `level` share of the ratio over
    moving-block resamples of its days (the scheme paired_confidence uses). None when there are too few days."""
    values = np.asarray(returns, dtype=float)
    picks = _block_picks(len(values), block, draws, seed)
    if picks is None:
        return None
    ratios = _annualized_sharpe(values[picks])
    tail = (1 - level) / 2
    return float(np.quantile(ratios, tail)), float(np.quantile(ratios, 1 - tail))


def _grown(values):
    ruined = np.any(values <= -1.0, axis=1)
    safe = np.where(values <= -1.0, 0.0, values)
    out = np.exp(np.log1p(safe).sum(axis=1))
    return np.where(ruined, 0.0, out)


def _lead(ours, theirs, bench, objective):
    """Each row's lead of `ours` over `theirs` by the objective: a Sharpe difference, or a difference of compound returns
    (scaled by the benchmark's growth for excess_return)."""
    if objective == "sharpe":
        return _annualized_sharpe(ours) - _annualized_sharpe(theirs)
    difference = _grown(ours) - _grown(theirs)
    if objective == "excess_return":
        bench_growth = _grown(bench)
        return np.divide(difference, bench_growth, out=np.zeros_like(difference), where=bench_growth > 0)
    return difference


def _paired_differences(candidate, baseline, benchmark, objective, block, draws, seed):
    """The candidate's lead over the baseline by the objective in each paired block-bootstrap resample, or None when
    there are too few observations."""
    candidate, baseline, benchmark = (np.asarray(values, dtype=float) for values in (candidate, baseline, benchmark))
    picks = _block_picks(len(candidate), block, draws, seed)
    if picks is None:
        return None
    return _lead(candidate[picks], baseline[picks], benchmark[picks], objective)


def paired_lead(candidate, baseline, benchmark, objective):
    """The candidate's observed lead over the baseline by the objective on the recorded observations, measured as the
    resamples of paired_interval measure it."""
    rows = [np.asarray(values, dtype=float)[None, :] for values in (candidate, baseline, benchmark)]
    return float(_lead(*rows, objective)[0]) if rows[0].size else None


def paired_confidence(candidate, baseline, benchmark, objective, *, block=5, draws=4000, seed=0):
    """The share of paired block-bootstrap resamples of the recorded return observations
    in which the candidate beats the baseline by the objective (compound return against the benchmark, compound
    return, or annualized Sharpe). Blocks retain within-block dependence, and both versions' returns on a sampled
    observation travel together. This is conditional on the observed data and block choice, not a future-performance
    probability or a general false-discovery guarantee. Fixed `seed`: the same observations give the same answer."""
    difference = _paired_differences(candidate, baseline, benchmark, objective, block, draws, seed)
    return None if difference is None else float((difference > 0).mean())


def paired_interval(candidate, baseline, benchmark, objective, *, level=0.9, block=5, draws=4000, seed=0):
    """The range of the candidate's lead over the baseline by the objective that the central `level` of the same
    paired resamples support: a Sharpe difference, or a difference of compound returns (scaled by the benchmark's
    growth for excess_return). The resamples are paired_confidence's, so the two always agree."""
    difference = _paired_differences(candidate, baseline, benchmark, objective, block, draws, seed)
    if difference is None:
        return None
    tail = (1 - level) / 2
    return float(np.quantile(difference, tail)), float(np.quantile(difference, 1 - tail))


def walk_forward(matrix, blocks, statistic, *, purge_bars: int = 0):
    """Chronological re-selection among the recorded trials: before each block, choose the trial that scored best on
    every earlier block (anchored, purging `purge_bars` trailing bars before the test block boundary to prevent
    overlapping-label leakage), then hold it through the block. The rows it held, and which trial in each, measure
    the selection rule itself rather than any one trial."""
    folds, rows, columns = [], [], []
    purge = max(0, int(purge_bars))
    for k in range(1, len(blocks)):
        raw_train = np.concatenate(blocks[:k])
        test = blocks[k]
        t_start = int(test[0])
        train = raw_train[raw_train < t_start - purge] if purge > 0 else raw_train
        if len(train) < 2:
            folds.append({"block": k, "status": "insufficient_after_purge", "purged_observations": int(len(raw_train) - len(train))})
            continue
        inside = score(matrix[train], statistic)
        if not np.isfinite(inside).any():
            folds.append({"block": k, "status": "undefined_training_score"})
            continue
        best = np.flatnonzero(np.isclose(inside, np.nanmax(inside), rtol=1e-10, atol=1e-12))
        winner = int(best[0])
        outside = score(matrix[test], statistic)
        fold = {
            "block": k,
            "status": "measured" if len(best) == 1 else "tied_training_score_first_taken",
            "training_observations": len(train),
            "purged_observations": int(len(raw_train) - len(train)),
            "test_observations": len(test),
            "selected_column": winner,
            "training_score": float(inside[winner]),
            "test_score": finite(outside[winner]),
        }
        if np.isfinite(outside).all():
            fold["test_rank_percentile"] = float(rankdata(outside, method="average")[winner] / (matrix.shape[1] + 1))
        folds.append(fold)
        rows.append(test)
        columns += [winner] * len(test)
    if not rows:
        return {"status": "no_identifiable_selection", "folds": folds, "purge_bars": purge}
    return {"status": "measured", "folds": folds, "rows": np.concatenate(rows), "columns": np.array(columns), "purge_bars": purge}


def cscv(matrix, specification):
    """Purged & Embargoed Combinatorially Symmetric Cross-Validation (Bailey et al. / Lopez de Prado).

    For every `(train_blocks, test_blocks)` split:
      - Purges training bars in `[t_start - purge_bars, t_start)` immediately preceding any test block start
        so overlapping multi-bar forward labels cannot leak from test into train.
      - Embargoes training bars in `(t_end, t_end + embargo_bars]` immediately following any test block end
        so serial-correlation / rolling-feature spillover cannot leak from test into train.
      - Fails closed (`pbo=None`, `status="uncomputable_insufficient_bars_after_purge"`) if too few training
        bars remain after purging/embargoing or fewer than half of all splits remain computable.
    """
    spec = SelectionDiagnosticSpec.model_validate(specification)
    n_obs = len(matrix)
    if n_obs < spec.partitions * spec.min_per_partition:
        raise Refusal("selection_samples", "Too few common observations for the declared CSCV partitions")
    blocks = np.array_split(np.arange(n_obs), spec.partitions)
    purge = int(spec.purge_bars)
    embargo = int(spec.embargo_bars)
    min_train_after_purge = max(4, spec.min_per_partition)

    rows, logits = [], []
    removed_counts = []
    insufficient_splits = 0
    all_blocks = set(range(spec.partitions))
    for selected in combinations(range(spec.partitions), spec.partitions // 2):
        selected_set = set(selected)
        test_blocks = sorted(all_blocks - selected_set)
        raw_train_mask = np.zeros(n_obs, dtype=bool)
        for idx in selected:
            raw_train_mask[blocks[idx]] = True
        keep_train_mask = raw_train_mask.copy()
        purged_mask = np.zeros(n_obs, dtype=bool)
        embargoed_mask = np.zeros(n_obs, dtype=bool)
        for tb in test_blocks:
            t_start = int(blocks[tb][0])
            t_end = int(blocks[tb][-1])
            if purge > 0:
                p_lo = max(0, t_start - purge)
                purged_mask[p_lo:t_start] = True
            if embargo > 0:
                e_hi = min(n_obs, t_end + 1 + embargo)
                embargoed_mask[t_end + 1 : e_hi] = True
        purged_in_train = raw_train_mask & purged_mask
        embargoed_in_train = raw_train_mask & (~purged_mask) & embargoed_mask
        keep_train_mask &= ~(purged_mask | embargoed_mask)

        train = np.flatnonzero(keep_train_mask)
        test = np.concatenate([blocks[i] for i in test_blocks])
        purged_count = int(purged_in_train.sum())
        embargoed_count = int(embargoed_in_train.sum())
        removed_counts.append(purged_count + embargoed_count)
        row = {
            "in_sample_blocks": list(selected),
            "in_sample_observations": int(len(train)),
            "out_sample_observations": int(len(test)),
            "purged_observations": purged_count,
            "embargoed_observations": embargoed_count,
        }
        if len(train) < min_train_after_purge or len(test) < max(2, spec.min_per_partition):
            insufficient_splits += 1
            rows.append({**row, "status": "insufficient_after_purge_embargo"})
            continue
        inside, outside = score(matrix[train], spec.statistic), score(matrix[test], spec.statistic)
        if not np.isfinite(inside).all() or not np.isfinite(outside).all():
            rows.append({**row, "status": "undefined_split_score"})
            continue
        best = np.flatnonzero(np.isclose(inside, np.max(inside), rtol=1e-10, atol=1e-12))
        if len(best) != 1:
            rows.append({**row, "status": "tied_in_sample_selection"})
            continue
        winner = int(best[0])
        rank = float(rankdata(outside, method="average")[winner])
        percentile = rank / (matrix.shape[1] + 1)
        logit = float(np.log(percentile / (1 - percentile)))
        logits.append(logit)
        rows.append(
            {
                **row,
                "status": "measured",
                "selected_column": winner,
                "in_sample_score": float(inside[winner]),
                "out_sample_score": float(outside[winner]),
                "out_sample_rank": rank,
                "rank_percentile": percentile,
                "rank_logit": logit,
            }
        )
    all_splits = len(rows)
    if insufficient_splits > 0 and len(logits) < max(1, (all_splits + 1) // 2):
        status = "uncomputable_insufficient_bars_after_purge"
        pbo_val = None
    elif not logits:
        status = "no_identifiable_selection"
        pbo_val = None
    else:
        status = "conditional_estimate"
        pbo_val = float(np.mean(np.array(logits) <= 0))
    return {
        "pbo": pbo_val,
        "status": status,
        "partitions": spec.partitions,
        "purge_bars": purge,
        "embargo_bars": embargo,
        "mean_train_removed": float(np.mean(removed_counts)) if removed_counts else 0.0,
        "max_train_removed": int(max(removed_counts)) if removed_counts else 0,
        "insufficient_splits": insufficient_splits,
        "valid_splits": len(logits),
        "all_splits": all_splits,
        "splits": rows,
        "block_indices": [block.tolist() for block in blocks],
    }


def analyze(
    receipts,
    specification=None,
    *,
    all_trial_sharpes=None,
    n_raw: int | None = None,
    ledger_summary: dict | None = None,
):
    raw_spec = dict(specification or {})
    spec = SelectionDiagnosticSpec.model_validate(raw_spec)
    if not receipts:
        raise Refusal("selection_cohort", "No completed comparable trials were supplied")
    signatures, retained, duplicates, excluded = set(), [], [], []
    seen = set()
    for source_ref, receipt in receipts:
        if receipt.get("purpose") == "group":
            excluded.append({"source_ref": source_ref, "reason": "separate_quantile_diagnostic_account"})
            continue
        signature = canonical(
            {
                "dataset": receipt["dataset"],
                "protocol": Protocol.model_validate(receipt["protocol"]).model_dump(),
                "split": receipt["split"],
                "versions": receipt["versions"],
            }
        )
        signatures.add(signature)
        if receipt.get("risk_audit", {}).get("compliant") is False:
            excluded.append({"source_ref": source_ref, "reason": "violates_declared_execution_constraints"})
            continue
        key = configuration(receipt["candidate"])
        if key in seen:
            duplicates.append(source_ref)
            continue
        if spec.observations == "net_returns":
            if "daily" not in receipt:
                excluded.append({"source_ref": source_ref, "reason": "no_trading_account"})
                continue
            initial = receipt["protocol"]["initial_cash"]
            previous = initial
            series = {}
            bench_series = {}
            for row in receipt["daily"]:
                series[row["date"]] = row["account"] / previous - 1
                if row.get("bench") is not None and np.isfinite(float(row["bench"])):
                    bench_series[row["date"]] = float(row["bench"])
                previous = row["account"]
        else:
            series = {
                row["date"]: row["ic"]
                for row in receipt.get("factors", {}).get("daily", [])
                if row["ic"] is not None
            }
            bench_series = {}
        seen.add(key)
        retained.append(
            {
                "source_ref": source_ref,
                "candidate": receipt["candidate"]["name"],
                "series": series,
                "bench_series": bench_series,
            }
        )
    if len(signatures) != 1:
        raise Refusal(
            "selection_measurement",
            "Cohort trials need identical data, protocol, split and numerical code/library versions",
        )
    if len(retained) < 2:
        raise Refusal(
            "selection_cohort", "At least two distinct eligible strategy configurations are required"
        )
    common = sorted(set.intersection(*(set(row["series"]) for row in retained)))
    matrix = np.array([[row["series"][day] for row in retained] for day in common])
    if matrix.ndim != 2 or not np.isfinite(matrix).all():
        raise Refusal("selection_values", "No complete finite common observation matrix")
    protocol = Protocol.model_validate(receipts[0][1]["protocol"])
    # Enforce label-horizon purging by default unless the caller explicitly overrode `purge_bars`.
    effective_purge = spec.purge_bars if "purge_bars" in raw_spec else max(1, int(protocol.horizon))
    effective_embargo = spec.embargo_bars
    if effective_purge != spec.purge_bars:
        spec = spec.model_copy(update={"purge_bars": effective_purge})
    risk_free = (1 + protocol.performance.risk_free_annual) ** (1 / protocol.performance.annualization) - 1
    excess = matrix - risk_free if spec.observations == "net_returns" else matrix
    scored = excess if spec.statistic == "sharpe" else matrix
    pbo = cscv(scored, spec.model_dump())
    blocks = [np.array(indices) for indices in pbo["block_indices"]]
    forward = walk_forward(scored, blocks, spec.statistic, purge_bars=effective_purge)
    walk = {
        "status": forward["status"],
        "scheme": "anchored: choose on every earlier block by the declared statistic (purged before boundary), hold through the next block",
        "statistic": spec.statistic,
        "purge_bars": effective_purge,
    }
    walk_rows, walk_returns = [], []
    if forward["status"] == "measured":
        rows, columns = forward["rows"], forward["columns"]
        whole = score(scored, spec.statistic)
        hindsight = int(np.nanargmax(whole)) if np.isfinite(whole).any() else None

        def paths(values):
            # The rule's held trial, an equal mix of all trials, and the trial that looks best over the whole window.
            found = {"selected": values[rows, columns], "equal_weight_trials": values[rows].mean(axis=1)}
            return found if hindsight is None else {**found, "hindsight_best": values[rows, hindsight]}

        percentiles = [fold["test_rank_percentile"] for fold in forward["folds"] if "test_rank_percentile" in fold]
        chosen = [fold["selected_column"] for fold in forward["folds"] if "selected_column" in fold]
        walk.update(
            folds=len(chosen),
            observations=len(rows),
            start=common[rows[0]],
            end=common[rows[-1]],
            score={name: finite(score(series[:, None], spec.statistic)[0]) for name, series in paths(scored).items()},
            hindsight_candidate=retained[hindsight]["candidate"] if hindsight is not None else None,
            mean_test_rank_percentile=float(np.mean(percentiles)) if percentiles else None,
            switches=int(sum(a != b for a, b in zip(chosen, chosen[1:]))),
        )
        if spec.observations == "net_returns":
            walk["compound_return"] = {name: float(np.prod(1 + series) - 1) for name, series in paths(matrix).items()}
        walk_rows = [
            {
                **fold,
                "candidate": retained[fold["selected_column"]]["candidate"],
                "training_end": common[blocks[fold["block"] - 1][-1]],
                "test_start": common[blocks[fold["block"]][0]],
                "test_end": common[blocks[fold["block"]][-1]],
            }
            if "selected_column" in fold
            else fold
            for fold in forward["folds"]
        ]
        walk_returns = [
            {"date": common[row], "candidate": retained[column]["candidate"], "selected": finite(matrix[row, column]), "equal_weight_trials": finite(matrix[row].mean())}
            for row, column in zip(rows, columns)
        ]

    raw_trials_count = max(
        int(n_raw) if n_raw is not None else 0,
        int(round(spec.assumed_independent_trials)) if spec.assumed_independent_trials is not None else 0,
        len(retained),
    )
    n_eff_info = (
        effective_independent_trials(excess, n_raw=raw_trials_count)
        if spec.observations == "net_returns"
        else {"status": "not_applied_to_correlations", "n_raw": raw_trials_count, "n_eff": None}
    )
    dsr = (
        deflated_sharpe(
            excess,
            spec.assumed_independent_trials,
            all_trial_sharpes=all_trial_sharpes,
            n_raw=raw_trials_count,
            n_eff=n_eff_info.get("n_eff"),
            mean_offdiag_corr=n_eff_info.get("mean_offdiag_corr"),
        )
        if spec.observations == "net_returns"
        else {
            "status": "not_applied_to_correlations",
            "probability": None,
            "assumed_independent_trials": (
                float(spec.assumed_independent_trials)
                if spec.assumed_independent_trials is not None
                else float(raw_trials_count)
            ),
            "trials_raw": raw_trials_count,
            "trials_effective": None,
            "effective_trials_used": None,
        }
    )
    if dsr.get("observed_sharpe_per_session") is not None:
        dsr["observed_sharpe_annualized"] = dsr["observed_sharpe_per_session"] * np.sqrt(
            protocol.performance.annualization
        )
    # sealed OOS D-3: Same-matrix active-excess (r_p - r_b) disclosure and verdict gating alongside total-excess DSR/N_eff.
    active_excess_info: dict = {
        "n_eff_active": None,
        "n_eff_active_status": "uncomputable",
        "dsr_active": None,
        "dsr_active_status": "uncomputable",
        "mean_offdiag_corr": None,
        "dispersion_source": None,
    }
    has_non_degenerate_benchmark = False
    if spec.observations == "net_returns" and retained and all(day in retained[0].get("bench_series", {}) for day in common):
        bench_vec = np.array([retained[0]["bench_series"][day] for day in common], dtype=float)
        if np.all(np.isfinite(bench_vec)) and float(np.std(bench_vec)) > 1e-12:
            has_non_degenerate_benchmark = True
            active_mat = matrix - bench_vec[:, None]
            n_eff_act = effective_independent_trials(active_mat, n_raw=raw_trials_count)
            # Keep same-unit active-excess IR dispersion (never pass total-return `all_trial_sharpes`
            # into active-excess `deflated_sharpe`) while preserving full untruncated `raw_trials_count`.
            dsr_act = deflated_sharpe(
                active_mat,
                spec.assumed_independent_trials,
                all_trial_sharpes=None,
                n_raw=raw_trials_count,
                n_eff=n_eff_act.get("n_eff"),
                mean_offdiag_corr=n_eff_act.get("mean_offdiag_corr"),
            )
            active_excess_info = {
                "n_eff_active": n_eff_act.get("n_eff"),
                "n_eff_active_status": str(n_eff_act.get("status") or "uncomputable"),
                "dsr_active": dsr_act.get("probability"),
                "dsr_active_status": str(dsr_act.get("status") or "uncomputable"),
                "mean_offdiag_corr": n_eff_act.get("mean_offdiag_corr"),
                "dispersion_source": dsr_act.get("dispersion_source"),
            }
    # Fail closed on non-degenerate benchmark: gate strictly on active_excess (never fall back to total_excess
    # to hide shared market-beta inflation when active-excess DSR is adverse or uncomputable).
    gate_basis = "active_excess" if has_non_degenerate_benchmark else "total_excess"
    gate_dsr_prob = active_excess_info["dsr_active"] if has_non_degenerate_benchmark else dsr.get("probability")
    gate_dsr_status = (
        active_excess_info["dsr_active_status"]
        if has_non_degenerate_benchmark
        else str(dsr.get("status") or "uncomputable")
    )
    gate_n_eff = active_excess_info["n_eff_active"] if has_non_degenerate_benchmark else n_eff_info.get("n_eff")
    gate_n_eff_status = (
        active_excess_info["n_eff_active_status"]
        if has_non_degenerate_benchmark
        else str(n_eff_info.get("status") or "uncomputable")
    )
    dsr["n_eff_active"] = active_excess_info["n_eff_active"]
    dsr["n_eff_active_status"] = active_excess_info["n_eff_active_status"]
    dsr["dsr_active"] = active_excess_info["dsr_active"]
    dsr["dsr_active_status"] = active_excess_info["dsr_active_status"]
    dsr["gate_basis"] = gate_basis
    verdict = multiple_testing_verdict(
        pbo=pbo["pbo"],
        pbo_status=pbo["status"],
        deflated_sharpe_prob=gate_dsr_prob,
        dsr_status=gate_dsr_status,
        trials_raw=raw_trials_count,
        trials_effective=gate_n_eff,
        n_eff_status=gate_n_eff_status,
        purge_bars=effective_purge,
        embargo_bars=effective_embargo,
    )
    verdict["gate_basis"] = gate_basis
    return {
        "analysis_version": "selection-bias-v2",
        "specification": spec.model_dump(),
        "candidates": [{k: v for k, v in row.items() if k not in {"series", "bench_series"}} for row in retained],
        "observations": len(common),
        "start": common[0],
        "end": common[-1],
        "cohort_size": len(retained),
        "deduplicated_sources": duplicates,
        "excluded_sources": excluded,
        "risk_free_per_session": risk_free,
        "effective_trials": n_eff_info,
        "active_excess": active_excess_info,
        "n_eff_active": active_excess_info["n_eff_active"],
        "dsr_active": active_excess_info["dsr_active"],
        "dsr_active_status": active_excess_info["dsr_active_status"],
        "gate_basis": gate_basis,
        "verdict": verdict,
        "ledger_summary": ledger_summary,
        "pbo": {key: value for key, value in pbo.items() if key not in {"splits", "block_indices"}},
        "dsr": dsr,
        "walk_forward": walk,
        "walk_forward_folds": walk_rows,
        "walk_forward_returns": walk_returns,
        "splits": pbo["splits"],
        "blocks": [
            {
                "block": i,
                "start": common[indices[0]],
                "end": common[indices[-1]],
                "observations": len(indices),
            }
            for i, indices in enumerate(pbo["block_indices"])
        ],
        "returns": [{"date": day, "values": [finite(v) for v in matrix[i]]} for i, day in enumerate(common)],
        "limitations": [
            "Purged & Embargoed CSCV is a selection-bias diagnostic and not a replacement for once-only sealed validation.",
            "Walk-forward re-chooses among the recorded trials only; it does not refit parameters, and the trials themselves were designed after seeing the whole search window.",
            "Overlapping splits are dependent; the split fraction is not an independent binomial confidence guarantee.",
            "PBO is conditional on the declared statistic and supplied comparable cohort; it does not account for unknown unrecorded trials.",
            "Untruncated DSR uses unannualized excess sample Sharpe, sample skew/kurtosis, correlation-adjusted N_eff and across-trial Sharpe dispersion.",
            "Serial dependence in returns is not fully corrected by the analytical PSR variance formula.",
            "DSR describes the best observed Sharpe column, which may differ from the user's original research objective.",
            "Ties, constant scores, small cohorts, singular correlation matrices and insufficient bars after purge/embargo leave diagnostics uncomputable.",
        ],
        "references": [
            "Bailey et al., Probability of Backtest Overfitting, CSCV",
            "Lopez de Prado (2018), Advances in Financial Machine Learning, Purged & Embargoed CV",
            "Bailey and Lopez de Prado (2014), Deflated Sharpe Ratio, equations 1-2",
            "Pardo (2008), The Evaluation and Optimization of Trading Strategies, walk-forward analysis",
        ],
    }
