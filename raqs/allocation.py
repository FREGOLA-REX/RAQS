"""Long-only portfolio targets with explicit return units and CVXPY constraints."""

from __future__ import annotations

import math
import time

import numpy as np
import pandas as pd

from raqs.clock import key as time_key
from raqs.contracts import (
    BENCHMARK_LIMITS,
    Candidate,
    PortfolioConstraints,
    PortfolioSpec,
    Protocol,
    Refusal,
    sell_tax_rate,
)
from raqs.risk import covariance, structural_covariance

# Active industry and size weights need the benchmark's own weights, known only for the equal-weight universe (§64).
COMPOSITION_LIMITS = ("active_industry_max", "active_size_max")
# Optimizers that consume expected return vectors in return units (require mean_target_return or explicit expected_return_scale).
RETURN_DEPENDENT_PORTFOLIOS = frozenset({"mean_variance", "black_litterman", "dynamic_mpo", "robust_mvo"})
# Built-in institutional portfolio kinds.
C3_PORTFOLIO_KINDS = frozenset({"erc", "hrp", "herc", "black_litterman", "dynamic_mpo", "robust_mvo"})
# Only transient market/rebalance infeasibility codes may be handled by infeasible_policy="hold".
# Static contract, calibration, benchmark, or custom-method refusals MUST always propagate (SD-P1-OBS-01).
TRANSIENT_INFEASIBLE_CODES = frozenset(
    {
        "allocation_infeasible",
        "allocation_history",
        "allocation_marks",
        "allocation_feasibility",
        "allocation_universe",
        "allocation_solver",
    }
)


def validate_allocation(candidate, protocol, purpose="backtest"):
    hard = protocol.portfolio_constraints
    # Fail-fast structural method incompatibility before spending budget (C3V2-05), while preserving RAQS's
    # existing numeric-envelope conflict contract (min_investment > max_investment runs as infeasible hold).
    has_target_return = candidate.portfolio.target_return is not None or (
        hard is not None and hard.target_return is not None
    )
    if purpose != "factor" and has_target_return:
        if candidate.portfolio.kind in {"erc", "hrp", "herc"}:
            raise Refusal(
                "allocation_contract",
                f"{candidate.portfolio.kind} does not use return forecasts to enforce target_return",
            )
        if candidate.portfolio.kind == "custom":
            raise Refusal(
                "allocation_contract",
                "A custom portfolio gives no return forecast to hold a target return to",
            )
    needs_return = (
        candidate.portfolio.kind in RETURN_DEPENDENT_PORTFOLIOS
        or has_target_return
    )
    has_calibration = (
        candidate.portfolio.expected_return_scale is not None
        or candidate.portfolio.expected_return_calibration is not None
    )
    if (
        purpose != "factor"
        and needs_return
        and candidate.regression is not None
        and candidate.regression.forecast_kind != "mean_target_return"
        and not has_calibration
    ):
        raise Refusal(
            "allocation_forecast_kind",
            f"Forecast kind '{candidate.regression.forecast_kind}' is not a conditional mean return. "
            f"For '{candidate.portfolio.kind}', explicitly declare expected_return_scale, "
            f"expected_return_calibration='causal_grinold_kahn', or use a squared-loss mean-target estimator",
        )
    if (
        purpose != "factor"
        and needs_return
        and candidate.model == "factor"
        and candidate.signal_units != "return"
        and not has_calibration
    ):
        raise Refusal(
            "allocation_return_scale",
            f"{candidate.portfolio.kind} needs supervised mean-target return forecasts, signal_units='return', "
            f"an explicit expected_return_scale, or expected_return_calibration='causal_grinold_kahn'",
        )
    if purpose != "factor" and protocol.benchmark and any(
        getattr(bounds, name) is not None for bounds in (candidate.portfolio, hard) if bounds is not None for name in COMPOSITION_LIMITS
    ):
        raise Refusal(
            "allocation_benchmark",
            f"Active industry and size limits need the benchmark's weights, and {protocol.benchmark}'s composition is not in the data: bound industries absolutely, or measure against the equal-weight universe",
        )
    if purpose == "factor" or candidate.portfolio.kind != "top_k" or hard is None:
        return
    if (
        hard.industry_max
        or hard.industry_min
        or hard.max_turnover is not None
        or hard.target_return is not None
        or any(getattr(hard, name) is not None for name in BENCHMARK_LIMITS)
    ):
        raise Refusal(
            "allocation_method",
            "Industry, turnover or forecast-return boundaries need an explicit constrained portfolio optimizer; standard Top-K and equal-weight group accounts do not silently ignore or replace these methods",
        )
    maximum = investment_target(protocol)
    capacity = min(maximum, candidate.top_k * protocol.max_weight) if purpose == "backtest" else maximum
    if hard.min_investment is not None and capacity < hard.min_investment:
        raise Refusal(
            "allocation_feasibility",
            "The declared standard allocation cannot meet the common minimum investment boundary",
        )


# A standard top-k or group account is fully invested unless the protocol declares a lower maximum (cash the user
# wants kept): the order generator holds back the charges of a full turnover, so full investment does not overdraw,
# and the equal-weight universe it is compared with is fully invested too (platform design §42).
STANDARD_INVESTMENT = 1.0


def investment_target(protocol) -> float:
    hard = protocol.portfolio_constraints
    return hard.max_investment if hard is not None and hard.max_investment is not None else STANDARD_INVESTMENT


def standard_target_weight(candidate, protocol, group_size=None):
    return min(protocol.max_weight, investment_target(protocol) / max(1, candidate.top_k if group_size is None else group_size))


def constraint_values(candidate, protocol):
    base = (
        PortfolioConstraints.model_validate(
            candidate.portfolio.model_dump(include=set(PortfolioConstraints.model_fields))
        )
        if candidate.portfolio.kind != "top_k"
        else PortfolioConstraints()
    )
    hard = protocol.portfolio_constraints
    if hard is None:
        return base.model_dump()
    result = base.model_dump()
    for key in ("min_investment", "target_return", "beta_min"):
        if getattr(hard, key) is not None:
            result[key] = max(v for v in (result.get(key), getattr(hard, key)) if v is not None)
    for key in ("max_investment", "max_turnover", "max_tracking_error", "beta_max", *COMPOSITION_LIMITS):
        if getattr(hard, key) is not None:
            result[key] = min(v for v in (result.get(key), getattr(hard, key)) if v is not None)
    result["investment_tolerance"] = min(base.investment_tolerance, hard.investment_tolerance)
    exempt_init = bool(base.exempt_initial_deployment_turnover) and bool(hard.exempt_initial_deployment_turnover)
    if not exempt_init:
        result["exempt_initial_deployment_turnover"] = False
    for key, function in (("industry_max", min), ("industry_min", max)):
        for name, bound in getattr(hard, key).items():
            result[key][name] = function(bound, result[key].get(name, bound))
    return result


def effective_constraints(candidate, protocol):
    return PortfolioConstraints.model_validate(constraint_values(candidate, protocol))


def effective_max_turnover(
    max_turnover: float | None,
    *,
    previous_gross_weight: float,
    has_ever_opened_position: bool,
    exempt_initial_deployment: bool = True,
) -> tuple[float | None, bool]:
    """Single authoritative Day-1 initial-deployment max_turnover resolver shared by optimizers,
    custom portfolio checks, Qlib exchange, Cerebro filler, and post-trade audit.

    Exempts strictly when `max_turnover` is set, `exempt_initial_deployment` is True, the account has
    NEVER previously opened a stock position (`not has_ever_opened_position`, monotonic latch — never
    resets after mid-backtest liquidation to 100% cash), and starting gross stock weight `< 1e-9`.
    """
    if (
        max_turnover is not None
        and bool(exempt_initial_deployment)
        and (not bool(has_ever_opened_position))
        and float(previous_gross_weight) < 1e-9
    ):
        return None, True
    return max_turnover, False


def relative_to_benchmark(spec) -> bool:
    return any(getattr(spec, name) is not None for name in BENCHMARK_LIMITS)


def index_returns(returns, protocol):
    """A benchmark instrument's open-to-open returns, from every instrument's (§64)."""
    if protocol.benchmark not in returns:
        raise Refusal("allocation_benchmark", f"The benchmark {protocol.benchmark} has no prices before this rebalance")
    return returns[protocol.benchmark]


def _pit_benchmark_weights(members: pd.DataFrame) -> tuple[pd.Series, str]:
    """Resolve benchmark constituent weights over eligible names: use PIT `benchmark_weight` when present and
    positive (stripped upstream by `filter_pit_records` if non-PIT!), else fall back to equal-weight `1/N`."""
    if "benchmark_weight" in members.columns:
        raw = pd.to_numeric(members["benchmark_weight"], errors="coerce")
        valid = raw.dropna()
        if len(valid):
            if (valid < -1e-12).any() or not np.isfinite(valid.to_numpy(dtype=float)).all():
                raise Refusal("allocation_benchmark", "PIT benchmark_weight values must be finite and non-negative")
            filled = raw.fillna(0.0).clip(lower=0.0)
            total = float(filled.sum())
            if total > 1e-12:
                return (filled / total), "pit_constituent_weights"
    eq = pd.Series(1.0 / len(members), index=members.index, dtype=float)
    return eq, "equal_weight_universe"


def benchmark_composition(pool, codes, spec):
    """For active limits against the benchmark: uses true PIT constituent weights (`benchmark_weight`) when
    present, else equal-weight over eligible names. Computes weighted industry shares and weighted standardized
    log market cap (whose benchmark-weighted mean is zero)."""
    members = pool[pool["eligible"].astype(bool)] if "eligible" in pool else pool
    if not len(members):
        raise Refusal("allocation_benchmark", "No eligible stocks to weigh the benchmark by")
    b_weights, weight_basis = _pit_benchmark_weights(members)
    composition: dict = {"weight_basis": weight_basis}
    if spec.active_industry_max is not None:
        labels = members["industry"] if "industry" in members else pd.Series(dtype=object, index=members.index)
        ind_weights: dict[str, float] = {}
        for code, label in labels.items():
            if label is not None and not pd.isna(label):
                ind_weights[str(label)] = ind_weights.get(str(label), 0.0) + float(b_weights.loc[code])
        composition["industries"] = ind_weights
    if spec.active_size_max is not None:
        caps = pd.to_numeric(members["market_cap"], errors="coerce") if "market_cap" in members else pd.Series(dtype=float, index=members.index)
        pos_mask = caps > 0
        if int(pos_mask.sum()) < 2:
            raise Refusal("allocation_size", "Size limits need point-in-time market caps for the day's eligible stocks")
        logs = np.log(caps[pos_mask].to_numpy(dtype=float))
        w_pos = b_weights[pos_mask].to_numpy(dtype=float)
        w_sum = float(w_pos.sum())
        w_norm = (w_pos / w_sum) if w_sum > 1e-12 else np.full(len(logs), 1.0 / len(logs))
        mean = float(np.sum(w_norm * logs))
        variance = float(np.sum(w_norm * (logs - mean) ** 2))
        deviation = math.sqrt(max(variance, 0.0))
        if not deviation > 0:
            raise Refusal("allocation_size", "Size limits need point-in-time market caps for the day's eligible stocks")
        own = [pool.loc[code, "market_cap"] if "market_cap" in pool and code in pool.index else None for code in codes]
        if any(value is None or pd.isna(value) or not float(value) > 0 for value in own):
            raise Refusal("allocation_size", "Size limits need point-in-time market caps for selected and held stocks")
        composition["size"] = (np.log(np.array(own, dtype=float)) - mean) / deviation
    return composition


def benchmark_figures(values, covariance_matrix, benchmark, industries):
    """The ex-ante figures of weights against the benchmark: tracking error and beta from the joint risk model, and the
    active industry and size weights where the benchmark's composition is known."""
    active = float(values @ covariance_matrix @ values - 2 * benchmark["covariance"] @ values + benchmark["variance"])
    figures = {
        "ex_ante_tracking_error": math.sqrt(max(active, 0.0) * benchmark["annualization"]),
        "ex_ante_beta": float(benchmark["covariance"] @ values / benchmark["variance"]),
    }
    if "industries" in benchmark:
        held = {}
        for weight, label in zip(values, industries):
            if label is not None and not pd.isna(label):
                held[str(label)] = held.get(str(label), 0.0) + float(weight)
        names = set(benchmark["industries"]) | set(held)
        figures["active_industry_weights"] = {name: held.get(name, 0.0) - benchmark["industries"].get(name, 0.0) for name in sorted(names)}
    if "size" in benchmark:
        figures["active_size_exposure"] = float(benchmark["size"] @ values)
    return figures


def benchmark_breaches(figures, spec, tolerance=1e-6):
    """The benchmark-relative limits a set of weights breaks, by its ex-ante figures."""
    broken = []
    if spec.max_tracking_error is not None and figures["ex_ante_tracking_error"] > spec.max_tracking_error + tolerance:
        broken.append(f"tracking error {figures['ex_ante_tracking_error']:.4f} above {spec.max_tracking_error}")
    if spec.beta_min is not None and figures["ex_ante_beta"] < spec.beta_min - tolerance:
        broken.append(f"beta {figures['ex_ante_beta']:.3f} below {spec.beta_min}")
    if spec.beta_max is not None and figures["ex_ante_beta"] > spec.beta_max + tolerance:
        broken.append(f"beta {figures['ex_ante_beta']:.3f} above {spec.beta_max}")
    if spec.active_industry_max is not None:
        broken += [f"{name} {gap:+.4f} from the benchmark" for name, gap in figures["active_industry_weights"].items() if abs(gap) > spec.active_industry_max + tolerance]
    if spec.active_size_max is not None and abs(figures["active_size_exposure"]) > spec.active_size_max + tolerance:
        broken.append(f"size exposure {figures['active_size_exposure']:+.3f} beyond {spec.active_size_max}")
    return broken


def _psd_floor(cov: np.ndarray, regularization: float = 1e-6) -> np.ndarray:
    sym = 0.5 * (np.asarray(cov, dtype=float) + np.asarray(cov, dtype=float).T)
    n = sym.shape[0]
    vals, vecs = np.linalg.eigh(sym)
    floor = max(float(np.trace(sym)) / max(n, 1) * regularization, 1e-12)
    return 0.5 * (((vecs * np.maximum(vals, floor)) @ vecs.T) + ((vecs * np.maximum(vals, floor)) @ vecs.T).T)


def _cov_to_corr_safe(cov: np.ndarray) -> np.ndarray:
    """Zero-inversion correlation matrix immune to zero-variance or cloned assets."""
    sym = 0.5 * (np.asarray(cov, dtype=float) + np.asarray(cov, dtype=float).T)
    d = np.sqrt(np.maximum(np.diag(sym), 0.0))
    corr = np.zeros_like(sym)
    pos = d > 1e-12
    if np.any(pos):
        sub = sym[np.ix_(pos, pos)] / np.outer(d[pos], d[pos])
        corr[np.ix_(pos, pos)] = np.clip(0.5 * (sub + sub.T), -1.0, 1.0)
    np.fill_diagonal(corr, 1.0)
    return corr


def solve_erc_spinu_newton(
    cov: np.ndarray,
    budgets: np.ndarray | None = None,
    x0: np.ndarray | None = None,
    *,
    regularization: float = 1e-6,
) -> np.ndarray:
    """Spinu (2013) self-concordant damped Newton solver for unconstrained convex Risk Budgeting."""
    cov_s = _psd_floor(cov, regularization=regularization)
    n = cov_s.shape[0]
    if n == 1:
        return np.array([1.0], dtype=float)
    b = np.full(n, 1.0 / n, dtype=float) if budgets is None else np.asarray(budgets, dtype=float)
    b = b / float(b.sum())

    x = (1.0 / np.sqrt(np.maximum(np.diag(cov_s), 1e-12))) if x0 is None else np.asarray(x0, dtype=float).copy()
    x = np.maximum(x, 1e-8)
    for _ in range(120):
        sx = cov_s @ x
        grad = sx - b / x
        if float(np.linalg.norm(grad, ord=np.inf)) < 1e-12:
            break
        hess = cov_s + np.diag(b / (x**2))
        try:
            dx = -np.linalg.solve(hess, grad)
        except np.linalg.LinAlgError:
            dx = -np.linalg.lstsq(hess, grad, rcond=None)[0]
        f_cur = 0.5 * float(x @ sx) - float(b @ np.log(x))
        step = 1.0
        while np.any(x + step * dx <= 0):
            step *= 0.5
            if step < 1e-14:
                break
        while step > 1e-12:
            xn = x + step * dx
            fn = 0.5 * float(xn @ (cov_s @ xn)) - float(b @ np.log(xn))
            if fn <= f_cur + 1e-4 * step * float(grad @ dx):
                break
            step *= 0.5
        x = np.maximum(x + step * dx, 1e-12)
    return x / float(x.sum())


def _risk_contributions(weights: np.ndarray, cov: np.ndarray) -> tuple[np.ndarray, float, float]:
    """Return `(rc_share, max_rc_gap_active, effective_bets)` for portfolio weights."""
    w = np.asarray(weights, dtype=float)
    var = float(w @ cov @ w)
    if var <= 1e-18:
        return np.zeros_like(w), 0.0, 0.0
    rc = (w * (cov @ w)) / var
    active = w > 1e-8
    rc_act = rc[active]
    gap = float(np.max(rc_act) - np.min(rc_act)) if len(rc_act) >= 2 else 0.0
    pos = rc[rc > 1e-15]
    enb = float(math.exp(-float(np.sum(pos * np.log(pos))))) if len(pos) else 0.0
    return rc, gap, enb


def solve_hrp_weights(cov: np.ndarray, linkage_method: str = "single") -> np.ndarray:
    """López de Prado (2016) Hierarchical Risk Parity — zero matrix inversion."""
    from scipy.cluster.hierarchy import linkage, to_tree
    from scipy.spatial.distance import squareform

    sym = 0.5 * (np.asarray(cov, dtype=float) + np.asarray(cov, dtype=float).T)
    n = sym.shape[0]
    if n == 0:
        return np.array([], dtype=float)
    if n == 1:
        return np.array([1.0], dtype=float)
    if n == 2:
        diag = np.maximum(np.diag(sym), 1e-12)
        ivp = 1.0 / diag
        return ivp / float(ivp.sum())
    corr = _cov_to_corr_safe(sym)
    dist = np.sqrt(np.maximum(0.5 * (1.0 - corr), 0.0))
    np.fill_diagonal(dist, 0.0)
    Z = linkage(squareform(dist, checks=False), method=linkage_method)
    root, _ = to_tree(Z, rd=True)
    order = root.pre_order()

    def cluster_var(indices: list[int]) -> float:
        sub = sym[np.ix_(indices, indices)]
        diag = np.maximum(np.diag(sub), 1e-12)
        ivp = 1.0 / diag
        ivp /= float(ivp.sum())
        return float(ivp @ sub @ ivp)

    weights = np.ones(n, dtype=float)
    clusters = [order]
    while clusters:
        next_clusters = []
        for cl in clusters:
            if len(cl) <= 1:
                continue
            mid = len(cl) // 2
            left, right = cl[:mid], cl[mid:]
            v_left, v_right = cluster_var(left), cluster_var(right)
            alpha = 1.0 - v_left / max(v_left + v_right, 1e-15)
            weights[left] *= alpha
            weights[right] *= 1.0 - alpha
            next_clusters.extend([left, right])
        clusters = next_clusters
    return weights / float(weights.sum())


def solve_herc_weights(
    cov: np.ndarray,
    n_clusters: int | None = None,
    linkage_method: str = "ward",
) -> np.ndarray:
    """Raffinot (2018) Hierarchical Equal Risk Contribution — zero matrix inversion."""
    from scipy.cluster.hierarchy import fcluster, linkage
    from scipy.spatial.distance import squareform

    sym = 0.5 * (np.asarray(cov, dtype=float) + np.asarray(cov, dtype=float).T)
    n = sym.shape[0]
    if n == 0:
        return np.array([], dtype=float)
    if n == 1:
        return np.array([1.0], dtype=float)
    if n == 2:
        diag = np.maximum(np.diag(sym), 1e-12)
        ivp = 1.0 / diag
        return ivp / float(ivp.sum())
    corr = _cov_to_corr_safe(sym)
    dist = np.sqrt(np.maximum(0.5 * (1.0 - corr), 0.0))
    np.fill_diagonal(dist, 0.0)
    Z = linkage(squareform(dist, checks=False), method=linkage_method)
    k = max(2, min(int(n_clusters or min(4, max(2, n // 2))), n))
    labels = fcluster(Z, t=k, criterion="maxclust")
    clusters = [np.flatnonzero(labels == c).tolist() for c in sorted(np.unique(labels))]

    c_mat = np.zeros((n, len(clusters)), dtype=float)
    for j, cl in enumerate(clusters):
        diag = np.maximum(np.diag(sym[np.ix_(cl, cl)]), 1e-12)
        w_loc = 1.0 / diag
        w_loc /= float(w_loc.sum())
        c_mat[cl, j] = w_loc
    cov_clusters = c_mat.T @ sym @ c_mat
    w_cluster = solve_erc_spinu_newton(cov_clusters)
    w_final = c_mat @ w_cluster
    return w_final / float(w_final.sum())


def apply_bounded_frozen_projection(
    raw_weights: np.ndarray,
    max_weight: float,
    target_invest: float,
    frozen_weights: dict[int, float],
    selected: set[int] | None = None,
) -> np.ndarray:
    """Deterministic water-filling projection honoring frozen weights, selection mask, and per-name cap."""
    n = len(raw_weights)
    out = np.zeros(n, dtype=float)
    rem_budget = float(target_invest)
    active: list[int] = []
    for i in range(n):
        if i in frozen_weights:
            out[i] = float(frozen_weights[i])
            rem_budget -= float(frozen_weights[i])
        elif selected is None or i in selected:
            active.append(i)
    if rem_budget < -1e-9:
        raise Refusal("allocation_infeasible", "Frozen holdings exceed the investment budget")
    rem_budget = max(0.0, rem_budget)
    if not active:
        if rem_budget > 1e-6:
            raise Refusal("allocation_feasibility", "No tradable selected assets left to meet investment target")
        return out
    if len(active) * max_weight < rem_budget - 1e-9:
        raise Refusal("allocation_feasibility", "Selected tradable assets times max_weight cannot meet investment target")
    w_act = np.maximum(np.asarray(raw_weights, dtype=float)[active], 0.0)
    if float(w_act.sum()) <= 1e-12:
        w_act = np.ones(len(active), dtype=float)
    w_act = w_act / float(w_act.sum()) * rem_budget
    capped = np.zeros(len(active), dtype=bool)
    for _ in range(len(active) + 1):
        over = (w_act > max_weight + 1e-12) & (~capped)
        if not np.any(over):
            break
        excess = float(np.sum(w_act[over] - max_weight))
        w_act[over] = max_weight
        capped[over] = True
        free = ~capped
        if not np.any(free):
            break
        free_sum = float(np.sum(w_act[free]))
        if free_sum > 1e-12:
            w_act[free] += excess * (w_act[free] / free_sum)
        else:
            w_act[free] += excess / float(np.sum(free))
    for idx, val in zip(active, w_act):
        out[idx] = float(val)
    return out


def black_litterman_posterior(
    cov: np.ndarray,
    w_mkt: np.ndarray,
    P: np.ndarray,
    Q: np.ndarray,
    omega_diag: np.ndarray,
    *,
    delta: float = 2.5,
    tau: float = 0.05,
) -> tuple[np.ndarray, np.ndarray]:
    """Woodbury-form Black-Litterman posterior (never inverts Omega; exact for 0% to 100% confidence)."""
    cov_s = 0.5 * (np.asarray(cov, dtype=float) + np.asarray(cov, dtype=float).T)
    w_m = np.asarray(w_mkt, dtype=float)
    pi = float(delta) * (cov_s @ w_m)
    tau_s = float(tau) * cov_s
    P_arr = np.asarray(P, dtype=float)
    Q_arr = np.asarray(Q, dtype=float)
    om = np.asarray(omega_diag, dtype=float)
    if P_arr.size == 0 or np.all(np.isinf(om)):
        cov_bl = 0.5 * ((cov_s + tau_s) + (cov_s + tau_s).T)
        return pi, cov_bl
    M = P_arr @ tau_s @ P_arr.T + np.diag(om)
    M = 0.5 * (M + M.T)
    rhs = P_arr @ tau_s
    try:
        gain = np.linalg.solve(M, rhs).T
    except np.linalg.LinAlgError:
        gain = (np.linalg.pinv(M) @ rhs).T
    mu_bl = pi + gain @ (Q_arr - P_arr @ pi)
    cov_post_mu = tau_s - gain @ rhs
    cov_bl = cov_s + cov_post_mu
    cov_bl = 0.5 * (cov_bl + cov_bl.T)
    return mu_bl, cov_bl


def black_litterman_joint_posterior(
    joint_cov: np.ndarray,
    n_assets: int,
    w_mkt: np.ndarray,
    P: np.ndarray,
    Q: np.ndarray,
    omega_diag: np.ndarray,
    *,
    delta: float = 2.5,
    tau: float = 0.05,
) -> tuple[np.ndarray, np.ndarray]:
    """Woodbury-form Black-Litterman posterior in joint `(assets, benchmark/universe)` space.

    Keeps asset covariance `joint_bl[:n, :n]`, asset-benchmark covariance `(joint_bl @ w_b)[:n]`,
    and benchmark variance `w_b' joint_bl w_b` on one consistent PSD posterior covariance so
    tracking error `(w - b)' Sigma_BL (w - b)` is strictly >= 0 and == 0 for an exact replica.
    """
    joint_s = 0.5 * (np.asarray(joint_cov, dtype=float) + np.asarray(joint_cov, dtype=float).T)
    cov_aa = joint_s[:n_assets, :n_assets]
    w_m = np.asarray(w_mkt, dtype=float)
    pi = float(delta) * (cov_aa @ w_m)
    tau_j = float(tau) * joint_s
    P_arr = np.asarray(P, dtype=float)
    Q_arr = np.asarray(Q, dtype=float)
    om = np.asarray(omega_diag, dtype=float)
    if P_arr.size == 0 or np.all(np.isinf(om)):
        joint_bl = 0.5 * ((joint_s + tau_j) + (joint_s + tau_j).T)
        return pi, joint_bl
    M = P_arr @ tau_j[:n_assets, :n_assets] @ P_arr.T + np.diag(om)
    M = 0.5 * (M + M.T)
    rhs_joint = P_arr @ tau_j[:n_assets, :]
    try:
        gain_joint = np.linalg.solve(M, rhs_joint).T
    except np.linalg.LinAlgError:
        gain_joint = (np.linalg.pinv(M) @ rhs_joint).T
    mu_bl = pi + gain_joint[:n_assets, :] @ (Q_arr - P_arr @ pi)
    cov_post_mu = tau_j - gain_joint @ rhs_joint
    joint_bl = joint_s + cov_post_mu
    joint_bl = 0.5 * (joint_bl + joint_bl.T)
    return mu_bl, joint_bl


def estimate_causal_phi(
    signal_history: np.ndarray | None,
    *,
    window: int = 40,
    default_phi: float = 0.80,
) -> np.ndarray:
    """Strictly causal lag-1 AR(1) alpha decay estimate over trailing history `<= previous_close`."""
    if signal_history is None:
        return np.array([], dtype=float)
    arr = np.asarray(signal_history, dtype=float)
    if arr.ndim != 2 or arr.shape[1] == 0:
        return np.array([], dtype=float)
    sub = arr[-max(2, int(window)) :]
    n_assets = sub.shape[1]
    if len(sub) < 6:
        return np.full(n_assets, float(default_phi), dtype=float)
    phi = np.full(n_assets, float(default_phi), dtype=float)
    x0, x1 = sub[:-1], sub[1:]
    for j in range(n_assets):
        ok = np.isfinite(x0[:, j]) & np.isfinite(x1[:, j])
        if int(ok.sum()) < 5:
            continue
        num = float(np.sum(x0[ok, j] * x1[ok, j]))
        den = float(np.sum(x0[ok, j] ** 2))
        if den > 1e-12:
            phi[j] = float(np.clip(num / den, 0.0, 0.98))
    return phi


def _build_raqs_constraints(
    cp,
    w,
    previous: np.ndarray,
    industries: list,
    selected: set[int],
    frozen: set[int],
    spec: PortfolioSpec,
    max_weight: float,
    variance,
    expected: np.ndarray | None = None,
    benchmark: dict | None = None,
):
    """Build standard RAQS convex portfolio constraints shared by MVO, BL, Robust MVO, HRP/HERC projection, and MPO h=0."""
    n = len(previous)
    constraints = [
        w >= 0,
        w <= max_weight,
        cp.sum(w) >= spec.min_investment,
        cp.sum(w) <= spec.max_investment,
    ]
    for index in range(n):
        if index in frozen:
            constraints.append(w[index] == previous[index])
        elif index not in selected:
            constraints.append(w[index] == 0)
    for industry, limit in spec.industry_max.items():
        mask = np.array([value == industry for value in industries], dtype=float)
        constraints.append(mask @ w <= limit)
    for industry, limit in spec.industry_min.items():
        mask = np.array([value == industry for value in industries], dtype=float)
        constraints.append(mask @ w >= limit)
    if spec.max_turnover is not None:
        constraints.append(cp.norm1(w - previous) <= spec.max_turnover)
    if spec.target_return is not None and expected is not None:
        constraints.append(expected @ w >= spec.target_return)

    tracking = None
    active_variance = None
    if benchmark is not None:
        c, var_b = benchmark["covariance"], benchmark["variance"]
        active_variance = variance - 2 * c @ w + var_b
        if spec.max_tracking_error is not None:
            tracking = active_variance <= spec.max_tracking_error**2 / benchmark["annualization"]
        if spec.beta_min is not None:
            constraints.append(c @ w >= spec.beta_min * var_b)
        if spec.beta_max is not None:
            constraints.append(c @ w <= spec.beta_max * var_b)
        if spec.active_industry_max is not None:
            holdable = {i for i in range(n) if i in selected or i in frozen}
            missing = sorted(
                (weight, name)
                for name, weight in benchmark["industries"].items()
                if weight > spec.active_industry_max + 1e-9
                and not any(
                    str(industries[i]) == name
                    for i in holdable
                    if industries[i] is not None and not pd.isna(industries[i])
                )
            )
            if missing:
                raise Refusal(
                    "allocation_infeasible",
                    f"No selected stock is in {', '.join(f'{name} ({weight:.0%} of the benchmark)' for weight, name in reversed(missing[-3:]))}"
                    f"{f' and {len(missing) - 3} more' if len(missing) > 3 else ''}, so industries cannot stay within {spec.active_industry_max:g} of the benchmark: widen the selection (top_k) or the band",
                )
            for industry in sorted(
                set(benchmark["industries"])
                | {str(value) for value in industries if value is not None and not pd.isna(value)}
            ):
                mask = np.array(
                    [value is not None and not pd.isna(value) and str(value) == industry for value in industries],
                    dtype=float,
                )
                gap = mask @ w - benchmark["industries"].get(industry, 0.0)
                constraints += [gap <= spec.active_industry_max, gap >= -spec.active_industry_max]
        if spec.active_size_max is not None:
            constraints += [
                benchmark["size"] @ w <= spec.active_size_max,
                benchmark["size"] @ w >= -spec.active_size_max,
            ]
    return constraints, tracking, active_variance


def _solve_erc_weights(
    covariance_matrix: np.ndarray,
    previous: np.ndarray,
    industries: list,
    selected: set[int],
    frozen: set[int],
    spec: PortfolioSpec,
    max_weight: float,
    *,
    codes: list[str] | None = None,
    benchmark: dict | None = None,
    structural_risk=None,
) -> tuple[np.ndarray, dict]:
    """ERC / Risk Budgeting: Spinu Newton fast path when unconstrained, homogeneous CLARABEL conic path when constrained."""
    import cvxpy as cp

    t0 = time.perf_counter()
    n = len(previous)
    cov_s = _psd_floor(covariance_matrix, regularization=spec.regularization)
    positive_idx = [i for i in range(n) if (i in frozen and previous[i] > 1e-12) or (i not in frozen and i in selected)]
    if not positive_idx:
        raise Refusal("allocation_universe", "No positive selected or held assets for ERC optimization")

    # Resolve risk budgets over positive_idx
    if spec.risk_budgets and codes is not None:
        raw_b = np.array([float(spec.risk_budgets.get(codes[i], 1.0)) for i in positive_idx], dtype=float)
        if not (np.isfinite(raw_b).all() and (raw_b > 0).all()):
            raise Refusal("allocation_contract", "risk_budgets must be positive and finite")
        b_pos = raw_b / float(raw_b.sum())
    else:
        b_pos = np.full(len(positive_idx), 1.0 / len(positive_idx), dtype=float)

    target_invest = float(spec.max_investment)
    has_complex = bool(
        frozen
        or spec.industry_max
        or spec.industry_min
        or spec.max_turnover is not None
        or benchmark is not None
    )

    # Fast path: Spinu damped Newton when no complex bounds apply and per-name cap does not bind
    if not has_complex and len(positive_idx) == n:
        w_unit = solve_erc_spinu_newton(cov_s, budgets=b_pos, regularization=spec.regularization)
        w_fast = target_invest * w_unit
        if float(w_fast.max()) <= max_weight + 1e-9:
            rc, gap, enb = _risk_contributions(w_fast, cov_s)
            return w_fast, {
                "status": "optimal",
                "solver": "SPINU_NEWTON",
                "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                "objective_value": float(0.5 * (w_unit @ cov_s @ w_unit) - b_pos @ np.log(np.maximum(w_unit, 1e-15))),
                "expected_daily_return": 0.0,
                "daily_variance": float(w_fast @ covariance_matrix @ w_fast),
                "target_turnover_l1": float(np.abs(w_fast - previous).sum()),
                "investment": float(w_fast.sum()),
                "max_rc_gap": float(gap),
                "effective_bets": float(enb),
                "risk_contributions": rc.tolist(),
            }

    # Homogeneous Spinu/Roncalli CLARABEL conic formulation: w* = I_target * y* / sum(y*)
    # Zero budget-multiplier distortion at any target_invest in (0, 1].
    k_pos = len(positive_idx)
    P_pos = np.zeros((n, k_pos), dtype=float)
    for col_j, orig_i in enumerate(positive_idx):
        P_pos[orig_i, col_j] = 1.0
    scale = max(float(np.trace(cov_s)) / max(n, 1), 1e-12)

    # Precompute homogeneous TE SOCP factorization if tracking error bound is present
    te_L = None
    te_w_proj = None
    te_r_orth = 0.0
    if benchmark is not None and spec.max_tracking_error is not None:
        ev_c, evec_c = np.linalg.eigh(cov_s)
        ev_c = np.maximum(ev_c, 1e-12)
        te_L = evec_c * np.sqrt(ev_c)[None, :]
        te_w_proj = np.linalg.solve(cov_s, benchmark["covariance"])
        te_r_orth = max(float(benchmark["variance"] - benchmark["covariance"] @ te_w_proj), 0.0)

    def _append_erc_constraints(cons: list, vec, vec_pos, t_expr) -> None:
        for col_j, orig_i in enumerate(positive_idx):
            if orig_i in frozen:
                cons.append(vec_pos[col_j] == float(previous[orig_i]) * t_expr)
            else:
                cons.append(vec_pos[col_j] <= float(max_weight) * t_expr)
        for industry, limit in spec.industry_max.items():
            mask = np.array([value == industry for value in industries], dtype=float)
            cons.append(mask @ vec <= float(limit) * t_expr)
        for industry, limit in spec.industry_min.items():
            mask = np.array([value == industry for value in industries], dtype=float)
            cons.append(mask @ vec >= float(limit) * t_expr)
        if spec.max_turnover is not None:
            cons.append(cp.norm1(vec - previous * t_expr) <= float(spec.max_turnover) * t_expr)
        if benchmark is not None:
            c, var_b = benchmark["covariance"], benchmark["variance"]
            if spec.beta_min is not None:
                cons.append(c @ vec >= (float(spec.beta_min) * var_b) * t_expr)
            if spec.beta_max is not None:
                cons.append(c @ vec <= (float(spec.beta_max) * var_b) * t_expr)
            if spec.active_industry_max is not None:
                for industry in sorted(
                    set(benchmark["industries"])
                    | {str(value) for value in industries if value is not None and not pd.isna(value)}
                ):
                    mask = np.array(
                        [value is not None and not pd.isna(value) and str(value) == industry for value in industries],
                        dtype=float,
                    )
                    gap_h = (mask @ vec) - float(benchmark["industries"].get(industry, 0.0)) * t_expr
                    cons += [gap_h <= float(spec.active_industry_max) * t_expr, gap_h >= -float(spec.active_industry_max) * t_expr]
            if spec.active_size_max is not None:
                size_h = benchmark["size"] @ vec
                cons += [size_h <= float(spec.active_size_max) * t_expr, size_h >= -float(spec.active_size_max) * t_expr]
            if spec.max_tracking_error is not None and te_L is not None and te_w_proj is not None:
                te_lim = float(spec.max_tracking_error) / math.sqrt(float(benchmark["annualization"]))
                diff_h = vec - t_expr * te_w_proj
                if te_r_orth > 1e-15:
                    cons.append(cp.norm2(cp.hstack([te_L.T @ diff_h, math.sqrt(te_r_orth) * t_expr])) <= te_lim * t_expr)
                else:
                    cons.append(cp.norm2(te_L.T @ diff_h) <= te_lim * t_expr)

    def _extreme_feasible_investment(direction: str, upper_cap: float) -> float | None:
        """Exact convex LP/SOCP over original weights w to determine I_max_feas / I_min_feas
        under the identical constraint set (Spec §2.2.1; avoids zero-gradient free-scalar cash collapse)."""
        w_pos = cp.Variable(k_pos, nonneg=True)
        w = P_pos @ w_pos
        s_w = cp.sum(w_pos)
        cons = [s_w >= float(spec.min_investment), s_w <= float(upper_cap)]
        _append_erc_constraints(cons, w, w_pos, 1.0)
        obj = cp.Maximize(s_w) if direction == "max" else cp.Minimize(s_w)
        prob = cp.Problem(obj, cons)
        try:
            prob.solve(solver="CLARABEL", tol_gap_abs=1e-11, tol_gap_rel=1e-11, tol_feas=1e-11)
        except cp.error.SolverError:
            return None
        if prob.status not in {"optimal", "optimal_inaccurate"} or w_pos.value is None:
            return None
        val = float(np.sum(np.maximum(np.asarray(w_pos.value, dtype=float), 0.0)))
        return val if math.isfinite(val) else None

    def _is_primal_feasible(w_sol: np.ndarray, i_tgt: float) -> bool:
        """Deterministic primal feasibility check rejecting degenerate or inaccurate CLARABEL solutions
        before accepting them as optimal (C3V4-01)."""
        tol = 1e-5
        if not np.isfinite(w_sol).all():
            return False
        inv = float(np.sum(w_sol))
        if inv < float(spec.min_investment) - tol or inv > float(spec.max_investment) + tol:
            return False
        if abs(inv - float(i_tgt)) > 1e-4:
            return False
        pos_set = set(positive_idx)
        for i in range(n):
            wi = float(w_sol[i])
            if i not in pos_set:
                if abs(wi) > tol:
                    return False
            elif i in frozen:
                if abs(wi - float(previous[i])) > tol:
                    return False
            else:
                if wi < -tol or wi > float(max_weight) + tol:
                    return False
        for industry, limit in spec.industry_max.items():
            mask = np.array([value == industry for value in industries], dtype=float)
            if float(mask @ w_sol) > float(limit) + tol:
                return False
        for industry, limit in spec.industry_min.items():
            mask = np.array([value == industry for value in industries], dtype=float)
            if float(mask @ w_sol) < float(limit) - tol:
                return False
        if spec.max_turnover is not None:
            if float(np.abs(w_sol - previous).sum()) > float(spec.max_turnover) + tol:
                return False
        if benchmark is not None:
            c, var_b = benchmark["covariance"], benchmark["variance"]
            beta_val = float(c @ w_sol) / float(var_b)
            if spec.beta_min is not None and beta_val < float(spec.beta_min) - tol:
                return False
            if spec.beta_max is not None and beta_val > float(spec.beta_max) + tol:
                return False
            if spec.active_industry_max is not None:
                for industry in sorted(
                    set(benchmark["industries"])
                    | {str(value) for value in industries if value is not None and not pd.isna(value)}
                ):
                    mask = np.array(
                        [value is not None and not pd.isna(value) and str(value) == industry for value in industries],
                        dtype=float,
                    )
                    gap = float(mask @ w_sol) - float(benchmark["industries"].get(industry, 0.0))
                    if abs(gap) > float(spec.active_industry_max) + tol:
                        return False
            if spec.active_size_max is not None:
                if abs(float(benchmark["size"] @ w_sol)) > float(spec.active_size_max) + tol:
                    return False
            if spec.max_tracking_error is not None:
                av = max(float(w_sol @ cov_s @ w_sol - 2.0 * (c @ w_sol) + var_b), 0.0)
                te_ann = math.sqrt(av * float(benchmark["annualization"]))
                if te_ann > float(spec.max_tracking_error) + 1e-4:
                    return False
        return True

    def _try_solve(i_tgt: float, *, allow_inaccurate: bool = False):
        """Solve homogeneous Spinu/Roncalli CLARABEL conic problem at pinned investment `sum(w) == i_tgt`.
        Retries tol (1e-11 -> 1e-9), never raises SolverError mid-cascade, and enforces 3 finiteness/positivity
        gates: finite prob.value, strictly positive y_pos (min > 1e-12), y_sum > 1e-5, and primal feasibility."""
        if i_tgt <= 1e-9:
            return None, "infeasible"
        y_pos = cp.Variable(k_pos, pos=True)
        y = P_pos @ y_pos
        s = cp.sum(y_pos)
        t_expr = s / float(i_tgt)
        cons = [s >= 1e-6]
        _append_erc_constraints(cons, y, y_pos, t_expr)

        if structural_risk is not None:
            quad = structural_risk.variance_cvxpy(y) / scale
        else:
            quad = cp.quad_form(y, cp.psd_wrap(cov_s / scale))
        obj = 0.5 * quad - cp.sum(cp.multiply(b_pos, cp.log(y_pos)))
        prob = cp.Problem(cp.Minimize(obj), cons)
        allowed = {"optimal", "optimal_inaccurate"} if allow_inaccurate else {"optimal"}
        last_err = "infeasible"
        best_inacc = None
        for tol in (1e-11, 1e-9):
            try:
                prob.solve(solver="CLARABEL", tol_gap_abs=tol, tol_gap_rel=tol, tol_feas=tol)
            except cp.error.SolverError:
                last_err = "solver_error"
                continue
            if prob.status not in allowed or y_pos.value is None:
                last_err = str(prob.status)
                continue
            if prob.value is None or not math.isfinite(float(prob.value)):
                last_err = "infeasible_primal"
                continue
            y_raw = np.asarray(y_pos.value, dtype=float)
            if not np.isfinite(y_raw).all() or float(np.min(y_raw)) <= 1e-12:
                last_err = "infeasible_primal"
                continue
            y_val = P_pos @ y_raw
            y_sum = float(np.sum(y_val))
            if not (math.isfinite(y_sum) and y_sum > 1e-5):
                last_err = "infeasible_primal"
                continue
            w_sol = np.maximum(float(i_tgt) * y_val / y_sum, 0.0)
            if not _is_primal_feasible(w_sol, float(i_tgt)):
                last_err = "infeasible_primal"
                continue
            cand = (w_sol, float(prob.value))
            if prob.status == "optimal":
                return cand, "optimal"
            if best_inacc is None:
                best_inacc = (cand, str(prob.status))
        if best_inacc is not None:
            return best_inacc
        return None, last_err

    frozen_sum = float(sum(previous[i] for i in frozen))
    free_count = sum(1 for i in range(n) if i in selected and i not in frozen)
    cap_feasible = min(float(spec.max_investment), frozen_sum + free_count * float(max_weight))

    # Global Spinu ray 1D convex scaling fast-path (C3V5-01 / AQR-RC3V4-01 & 02):
    # Risk contributions are 0-homogeneous under positive scalar scaling RC(s * w_u) == RC(w_u) == b.
    # Maximize scalar s in [min_investment, cap_feasible] along the exact unconstrained Spinu ray
    # subject to the identical shared constraint set `_append_erc_constraints` (linear + L1 + SOCP TE).
    if not frozen and k_pos >= 1 and cap_feasible >= float(spec.min_investment) - 1e-9:
        cov_pos = cov_s if k_pos == n else cov_s[np.ix_(positive_idx, positive_idx)]
        w_unit_pos = solve_erc_spinu_newton(cov_pos, budgets=b_pos, regularization=spec.regularization)
        w_unit_full = w_unit_pos if k_pos == n else (P_pos @ w_unit_pos)
        s_var = cp.Variable(nonneg=True)
        w_ray = s_var * w_unit_full
        w_ray_pos = s_var * w_unit_pos
        ray_cons = [s_var >= float(spec.min_investment), s_var <= float(cap_feasible)]
        _append_erc_constraints(ray_cons, w_ray, w_ray_pos, 1.0)
        ray_prob = cp.Problem(cp.Maximize(s_var), ray_cons)
        ray_val = None
        for ray_tol in (1e-11, 1e-9):
            try:
                ray_prob.solve(solver="CLARABEL", tol_gap_abs=ray_tol, tol_gap_rel=ray_tol, tol_feas=ray_tol)
            except cp.error.SolverError:
                continue
            if ray_prob.status in {"optimal", "optimal_inaccurate"} and s_var.value is not None:
                cand_v = float(s_var.value)
                if math.isfinite(cand_v) and cand_v > 1e-9:
                    ray_val = cand_v
                    break
        if ray_val is not None:
            for s_cand in (
                min(cap_feasible, ray_val),
                min(cap_feasible, ray_val * (1.0 - 1e-10)),
                min(cap_feasible, ray_val - 1e-9),
            ):
                if s_cand > 1e-9 and s_cand >= float(spec.min_investment) - 1e-9:
                    w_cand = np.maximum(s_cand * w_unit_full, 0.0)
                    if _is_primal_feasible(w_cand, s_cand):
                        rc, gap, enb = _risk_contributions(w_cand, cov_s)
                        obj_ray = float(
                            0.5 * (w_unit_pos @ cov_pos @ w_unit_pos)
                            - b_pos @ np.log(np.maximum(w_unit_pos, 1e-15))
                        )
                        return w_cand, {
                            "status": "optimal",
                            "solver": "CLARABEL",
                            "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                            "objective_value": obj_ray,
                            "expected_daily_return": 0.0,
                            "daily_variance": float(w_cand @ covariance_matrix @ w_cand),
                            "target_turnover_l1": float(np.abs(w_cand - previous).sum()),
                            "investment": float(w_cand.sum()),
                            "max_rc_gap": float(gap),
                            "effective_bets": float(enb),
                            "risk_contributions": rc.tolist(),
                        }

    # Spec §2.2.1 constrained CLARABEL fallback (binding asymmetric constraints with no feasible Spinu ray):
    # Compute exact convex LP/SOCP upper bound i_hi first so we avoid infeasible cap_feasible cone solves,
    # prefer strictly "optimal" solves over tiny inward nudges, and fall back to 14-step exact bisection.
    solved = None
    fallback_inacc = None
    last_status = "infeasible"
    if cap_feasible >= float(spec.min_investment) - 1e-9:
        if spec.min_investment < spec.max_investment - 1e-9:
            i_hi_raw = _extreme_feasible_investment("max", cap_feasible)
        else:
            i_hi_raw = cap_feasible
        if i_hi_raw is None or i_hi_raw < float(spec.min_investment) - 1e-9 or i_hi_raw <= 1e-9:
            last_status = "infeasible"
        else:
            i_hi = min(cap_feasible, i_hi_raw)
            lo_floor = max(float(spec.min_investment), 1e-6)
            nudges = (i_hi,) if spec.min_investment >= spec.max_investment - 1e-9 else (i_hi, i_hi - 1e-7, i_hi - 1e-5, i_hi - 1e-4)
            for cand_i in nudges:
                if cand_i >= lo_floor - 1e-9 and cand_i > 1e-9:
                    res, st = _try_solve(cand_i, allow_inaccurate=True)
                    last_status = st
                    if res is not None and st == "optimal":
                        solved = res
                        break
                    if res is not None and fallback_inacc is None:
                        fallback_inacc = res
            if solved is None and spec.min_investment < spec.max_investment - 1e-9:
                i_lo_raw = _extreme_feasible_investment("min", i_hi)
                lo = max(lo_floor, i_lo_raw if i_lo_raw is not None else lo_floor)
                hi = i_hi
                if hi >= lo - 1e-9:
                    for _ in range(14):
                        mid = 0.5 * (lo + hi)
                        res, st = _try_solve(mid, allow_inaccurate=True)
                        last_status = st
                        if res is not None and st == "optimal":
                            solved = res
                            lo = mid
                        elif res is not None:
                            if fallback_inacc is None:
                                fallback_inacc = res
                            hi = mid
                        else:
                            hi = mid
    if solved is None and fallback_inacc is not None:
        solved = fallback_inacc
    if solved is None:
        code = "allocation_solver" if last_status == "solver_error" else "allocation_infeasible"
        raise Refusal(code, f"Constrained ERC infeasible or solver failed: {last_status}")

    values, obj_val = solved
    rc, gap, enb = _risk_contributions(values, cov_s)
    free_rc = rc[[i for i in positive_idx if i not in frozen and values[i] < max_weight - 1e-4]]
    free_gap = float(np.max(free_rc) - np.min(free_rc)) if len(free_rc) >= 2 else float(gap)
    return values, {
        "status": "optimal",
        "solver": "CLARABEL",
        "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        "objective_value": obj_val,
        "expected_daily_return": 0.0,
        "daily_variance": float(values @ covariance_matrix @ values),
        "target_turnover_l1": float(np.abs(values - previous).sum()),
        "investment": float(values.sum()),
        "max_rc_gap": float(free_gap),
        "effective_bets": float(enb),
        "risk_contributions": rc.tolist(),
    }


def _solve_hierarchical_weights(
    covariance_matrix: np.ndarray,
    previous: np.ndarray,
    industries: list,
    selected: set[int],
    frozen: set[int],
    spec: PortfolioSpec,
    max_weight: float,
    *,
    benchmark: dict | None = None,
    structural_risk=None,
) -> tuple[np.ndarray, dict]:
    """HRP / HERC with zero matrix inversion, water-filling frozen/cap projection, and CLARABEL L2 projection when needed."""
    import cvxpy as cp

    t0 = time.perf_counter()
    n = len(previous)
    active_tradable = sorted(i for i in range(n) if i in selected and i not in frozen)
    frozen_map = {i: float(previous[i]) for i in frozen}
    frozen_sum = float(sum(frozen_map.values()))
    target_invest = min(float(spec.max_investment), frozen_sum + len(active_tradable) * float(max_weight))
    if target_invest < float(spec.min_investment) - 1e-9:
        raise Refusal("allocation_feasibility", "Selected tradable assets times max_weight cannot meet min_investment")

    raw_full = np.zeros(n, dtype=float)
    if active_tradable:
        sub_cov = covariance_matrix[np.ix_(active_tradable, active_tradable)]
        if spec.kind == "hrp":
            w_sub = solve_hrp_weights(sub_cov, linkage_method=spec.linkage or "single")
        else:
            w_sub = solve_herc_weights(
                sub_cov,
                n_clusters=spec.risk_clusters,
                linkage_method=spec.linkage or "ward",
            )
        for idx_pos, orig_i in enumerate(active_tradable):
            raw_full[orig_i] = float(w_sub[idx_pos])

    w_proj = apply_bounded_frozen_projection(raw_full, float(max_weight), target_invest, frozen_map, selected)
    l1_shift = 0.0
    solver_used = "SCIPY_HIERARCHICAL"

    needs_complex_proj = bool(
        spec.industry_max or spec.industry_min or spec.max_turnover is not None or benchmark is not None
    )
    if needs_complex_proj:
        w = cp.Variable(n)
        variance = (
            structural_risk.variance_cvxpy(w)
            if structural_risk is not None
            else cp.quad_form(w, cp.psd_wrap(covariance_matrix))
        )
        constraints, tracking, _ = _build_raqs_constraints(
            cp, w, previous, industries, selected, frozen, spec, max_weight, variance, None, benchmark
        )
        prob = cp.Problem(
            cp.Minimize(cp.sum_squares(w - w_proj)),
            constraints + ([tracking] if tracking is not None else []),
        )
        try:
            prob.solve(solver="CLARABEL")
        except cp.error.SolverError as error:
            raise Refusal("allocation_solver", str(error)) from error
        if prob.status not in {"optimal", "optimal_inaccurate"} or w.value is None:
            raise Refusal("allocation_infeasible", f"{spec.kind.upper()} projection infeasible: {prob.status}")
        w_final = np.maximum(np.asarray(w.value, dtype=float), 0.0)
        l1_shift = float(np.sum(np.abs(w_final - w_proj)))
        solver_used = "SCIPY_HIERARCHICAL+CLARABEL"
    else:
        w_final = w_proj

    _, gap, enb = _risk_contributions(w_final, covariance_matrix)
    return w_final, {
        "status": "optimal",
        "solver": solver_used,
        "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        "objective_value": float(w_final @ covariance_matrix @ w_final),
        "expected_daily_return": 0.0,
        "daily_variance": float(w_final @ covariance_matrix @ w_final),
        "target_turnover_l1": float(np.abs(w_final - previous).sum()),
        "investment": float(w_final.sum()),
        "projection_l1_shift": float(l1_shift),
        "max_rc_gap": float(gap),
        "effective_bets": float(enb),
        "linkage": spec.linkage or ("single" if spec.kind == "hrp" else "ward"),
    }


def _calibrate_causal_grinold_kahn(
    raw_scores: np.ndarray,
    covariance_matrix: np.ndarray,
    prices: pd.DataFrame,
    signal_history: pd.DataFrame | None,
    *,
    previous_close: str,
    horizon: int,
    risk_window: int,
    min_observations: int,
    execution_delay_bars: int = 0,
) -> tuple[np.ndarray, dict]:
    """Strictly causal Grinold-Kahn daily expected return calibration (SD-P1-OBS-01 / RAQS-V11-Q-P1-01 / V11-S7-P2-01):
        alpha_daily_i = (IC_effective_causal / sqrt(H)) * sigma_daily_i * z_i
    Aligned 1:1 to executable forward returns (`entry = s + 1 + delay`, `exit = entry + H <= previous_close`,
    matching `raqs/factors.py:forward_labels`) so `open(s)->close(s)` never overlaps signal generation at `close(s)`.
    Uses Newey-West long-run variance of overlapping H-step rank ICs with empirical Bayes shrinkage toward 0 and
    clamps negative effective IC to 0 inside the long-only top-k basket so cold regimes degrade cleanly to
    min-variance / BL prior instead of inverting top-k ranks."""
    deviation = float(np.std(raw_scores))
    if not math.isfinite(deviation) or deviation <= 0.0:
        raise Refusal(
            "allocation_return_scale",
            "A constant ranking cannot be calibrated by causal_grinold_kahn",
        )
    if signal_history is None or signal_history.empty or prices.empty:
        raise Refusal(
            "allocation_history",
            "causal_grinold_kahn requires trailing matured signal and price history before this rebalance",
        )
    h_steps = max(1, int(horizon))
    offset = 1 + max(0, int(execution_delay_bars))
    price_dates = [str(d) for d in prices.index if str(d) <= str(previous_close)]
    if len(price_dates) <= h_steps + offset:
        raise Refusal(
            "allocation_history",
            f"Insufficient matured price sessions ({len(price_dates)}) for horizon={h_steps}, offset={offset} causal_grinold_kahn calibration",
        )
    date_pos = {d: i for i, d in enumerate(price_dates)}
    # Restrict strictly to signals whose executable forward return [s + offset, s + offset + H] matured <= previous_close.
    sig_hist = signal_history.loc[signal_history.index < str(previous_close)]
    matured_ics: list[float] = []
    max_window = max(int(risk_window), 60)
    cand_dates = [
        str(d)
        for d in sig_hist.index
        if str(d) in date_pos and date_pos[str(d)] + offset + h_steps < len(price_dates)
    ]
    for s_date in cand_dates[-max_window:]:
        entry_idx = date_pos[s_date] + offset
        exit_idx = entry_idx + h_steps
        p0_row = prices.loc[price_dates[entry_idx]]
        p1_row = prices.loc[price_dates[exit_idx]]
        fwd_ret = (p1_row / p0_row) - 1.0
        sig_row = sig_hist.loc[s_date]
        common = sig_row.index.intersection(fwd_ret.index)
        if len(common) < 4:
            continue
        sx = sig_row.reindex(common).to_numpy(dtype=float)
        ry = fwd_ret.reindex(common).to_numpy(dtype=float)
        mask = np.isfinite(sx) & np.isfinite(ry)
        if int(mask.sum()) < 4:
            continue
        sx_m = pd.Series(sx[mask]).rank(method="average").to_numpy(dtype=float)
        ry_m = pd.Series(ry[mask]).rank(method="average").to_numpy(dtype=float)
        sx_c = sx_m - sx_m.mean()
        ry_c = ry_m - ry_m.mean()
        denom = float(math.sqrt(float(sx_c @ sx_c) * float(ry_c @ ry_c)))
        if denom > 1e-12:
            ic_val = float((sx_c @ ry_c) / denom)
            if math.isfinite(ic_val):
                matured_ics.append(ic_val)

    min_req = max(10, min(int(min_observations), 20))
    if len(matured_ics) < min_req:
        raise Refusal(
            "allocation_history",
            f"Only {len(matured_ics)} matured cross-sectional IC observations (need {min_req}) for causal_grinold_kahn",
        )
    arr = np.asarray(matured_ics, dtype=float)
    n_obs = len(arr)
    ic_mean = float(np.mean(arr))
    centered = arr - ic_mean
    gamma_0 = float(np.dot(centered, centered) / n_obs)
    lags = max(0, min(h_steps - 1, n_obs - 1))
    lrv = gamma_0
    for lag in range(1, lags + 1):
        w_bartlett = 1.0 - lag / float(lags + 1)
        gamma_l = float(np.dot(centered[lag:], centered[:-lag]) / n_obs)
        lrv += 2.0 * w_bartlett * gamma_l
    lrv = max(lrv, gamma_0 / max(n_obs, 1), 1e-12)
    nw_se = float(math.sqrt(lrv / n_obs))
    shrink = (ic_mean * ic_mean) / (ic_mean * ic_mean + nw_se * nw_se) if (ic_mean != 0.0 or nw_se > 0.0) else 0.0
    ic_shrunk = float(shrink * ic_mean)
    ic_effective = max(0.0, ic_shrunk)
    nonpositive_clamped = bool(ic_shrunk < 0.0)

    z_scores = (raw_scores - float(np.mean(raw_scores))) / deviation
    vol_daily = np.sqrt(np.maximum(np.diag(covariance_matrix), 1e-12))
    expected_daily = (ic_effective / math.sqrt(float(h_steps))) * vol_daily * z_scores
    return expected_daily, {
        "calibration_mode": "causal_grinold_kahn",
        "calibration_entry_offset_bars": offset,
        "calibration_matured_ic_obs": n_obs,
        "calibration_ic_raw": round(ic_mean, 6),
        "calibration_ic_nw_se": round(nw_se, 6),
        "calibration_shrinkage_weight": round(float(shrink), 6),
        "calibration_ic_shrunk": round(ic_shrunk, 6),
        "calibration_ic_effective": round(ic_effective, 6),
        "calibration_nonpositive_clamped": nonpositive_clamped,
    }


def _mpo_rebalance_step_days(candidate, protocol) -> int:
    """Effective trading sessions per rebalance step for multi-period MPO cadence alignment."""
    sched = protocol.rebalance_schedule or candidate.rebalance
    if sched is not None:
        unit_days = {"bar": 1, "session": 1, "week": 5, "month": 21, "quarter": 63, "year": 252}
        if sched.unit in unit_days:
            return max(1, int(unit_days[sched.unit] * int(sched.every)))
    return max(1, int(candidate.rebalance_every))


def _solve_dynamic_mpo_weights(
    expected: np.ndarray,
    covariance_matrix: np.ndarray,
    previous: np.ndarray,
    industries: list,
    selected: set[int],
    frozen: set[int],
    spec: PortfolioSpec,
    max_weight: float,
    *,
    phi: np.ndarray,
    c_lin: np.ndarray,
    c_sell: float,
    adv: np.ndarray,
    equity: float,
    marks: np.ndarray,
    protocol: Protocol,
    benchmark: dict | None = None,
    structural_risk=None,
    step_days: int = 1,
) -> tuple[np.ndarray, dict]:
    """Multi-period dynamic turnover & market-impact MPC (Gârleanu-Pedersen / Boyd) via CLARABEL power cones."""
    import cvxpy as cp

    t0 = time.perf_counter()
    n = len(previous)
    H = int(spec.mpo_horizon)
    rho = float(spec.mpo_discount)
    imp_coeff = float(protocol.execution.impact_cost or 0.0)
    impact_model = protocol.execution.impact_model
    surrogate = spec.mpo_impact_surrogate

    adv_safe = np.maximum(np.asarray(adv, dtype=float), 1.0)
    eq_safe = max(float(equity), 1.0)
    if imp_coeff <= 0.0:
        p_imp = 1.0
        c_imp = np.zeros(n, dtype=float)
        impact_cone_mode = "none"
    elif surrogate == "gp_quadratic":
        p_imp = 2.0
        c_imp = imp_coeff * (eq_safe / adv_safe)
        impact_cone_mode = "gp_quadratic_surrogate"
    elif impact_model == "sqrt_adv":
        p_imp = 1.5
        c_imp = imp_coeff * np.sqrt(eq_safe / adv_safe)
        impact_cone_mode = "exact_sqrt_adv_p15"
    else:
        p_imp = 3.0
        c_imp = imp_coeff * ((eq_safe / adv_safe) ** 2)
        impact_cone_mode = "exact_quadratic_p30"

    W = cp.Variable((H, n))
    var_0 = (
        structural_risk.variance_cvxpy(W[0])
        if structural_risk is not None
        else cp.quad_form(W[0], cp.psd_wrap(covariance_matrix))
    )
    cons, tracking, active_variance = _build_raqs_constraints(
        cp, W[0], previous, industries, selected, frozen, spec, max_weight, var_0, expected, benchmark
    )
    if tracking is not None:
        cons.append(tracking)

    obj_terms = []
    k_days = max(1, int(step_days))
    f_h = np.asarray(expected, dtype=float).copy()
    phi_vec = np.asarray(phi, dtype=float) if len(phi) == n else np.full(n, 0.80, dtype=float)
    # Over a k_days rebalance step, holding w_h earns sum_{d=0}^{k-1} phi^d of daily alpha and k_days of variance
    # against one rebalance's full real transaction cost (reduces bit-for-bit to 1.0 when k_days == 1).
    if k_days == 1:
        step_alpha_mult = np.ones(n, dtype=float)
        phi_step = phi_vec
    else:
        step_alpha_mult = np.zeros(n, dtype=float)
        p_pow = np.ones(n, dtype=float)
        for _ in range(k_days):
            step_alpha_mult += p_pow
            p_pow = p_pow * phi_vec
        phi_step = p_pow
    c_lin_vec = np.asarray(c_lin, dtype=float)
    for h in range(H):
        w_h = W[h]
        w_p = previous if h == 0 else W[h - 1]
        dw = w_h - w_p
        if h > 0:
            cons.extend([
                w_h >= 0,
                w_h <= max_weight,
                cp.sum(w_h) >= spec.min_investment,
                cp.sum(w_h) <= spec.max_investment,
            ])
            for index in range(n):
                if index not in selected and index not in frozen:
                    cons.append(w_h[index] == 0)
        var_h = (
            var_0
            if h == 0
            else (
                structural_risk.variance_cvxpy(w_h)
                if structural_risk is not None
                else cp.quad_form(w_h, cp.psd_wrap(covariance_matrix))
            )
        )
        cost_h = cp.sum(cp.multiply(c_lin_vec, cp.abs(dw)))
        if c_sell > 0.0:
            cost_h = cost_h + float(c_sell) * cp.sum(cp.pos(-dw))
        if imp_coeff > 0.0:
            if p_imp == 2.0:
                cost_h = cost_h + cp.sum(cp.multiply(c_imp, cp.square(dw)))
            else:
                cost_h = cost_h + cp.sum(cp.multiply(c_imp, cp.power(cp.abs(dw), p_imp)))
        step_f = f_h * step_alpha_mult
        obj_terms.append((rho**h) * (step_f @ w_h - (spec.risk_aversion * k_days) * var_h - cost_h))
        f_h = phi_step * f_h

    problem = cp.Problem(cp.Maximize(cp.sum(obj_terms)), cons)
    try:
        problem.solve(solver="CLARABEL")
    except cp.error.SolverError as error:
        raise Refusal("allocation_solver", str(error)) from error
    if problem.status not in {"optimal", "optimal_inaccurate"} or W.value is None:
        if tracking is not None and active_variance is not None and problem.status in {"infeasible", "infeasible_inaccurate"}:
            base_cons = [c for c in cons if c is not tracking]
            closest = cp.Problem(cp.Minimize(active_variance), base_cons)
            closest.solve(solver="CLARABEL")
            if closest.status == "optimal":
                least = math.sqrt(max(float(closest.value), 0.0) * benchmark["annualization"])
                raise Refusal(
                    "allocation_infeasible",
                    f"The least tracking error the selected stocks reach within the other bounds is {least:.2%}, above max_tracking_error {spec.max_tracking_error:g}",
                )
        raise Refusal("allocation_infeasible", f"Dynamic MPO infeasible or solver failed: {problem.status}")

    values = np.maximum(np.asarray(W.value[0], dtype=float), 0.0)
    # Apply A-share board-lot & min_fee no-trade deadzone on small non-exit adjustments to existing holdings
    fee_rate = max(float(protocol.fee_bps) / 10000.0, 1e-6)
    fee_deadzone = (0.5 * float(protocol.min_fee) / fee_rate) if float(protocol.min_fee) > 0 else 0.0
    snapped_count = 0
    for i in range(n):
        if i in frozen or i not in selected:
            continue
        if values[i] <= 1e-8 or previous[i] <= 1e-8:
            continue  # Never block fresh entries or full exits
        lot_notional = float(protocol.trade_unit) * float(marks[i]) if (i < len(marks) and math.isfinite(marks[i])) else 0.0
        deadzone = (
            float(spec.mpo_trade_deadzone_notional)
            if spec.mpo_trade_deadzone_notional is not None
            else max(lot_notional, fee_deadzone)
        )
        if deadzone <= 0.0:
            continue
        if abs(values[i] - previous[i]) * eq_safe < deadzone:
            cand = values.copy()
            cand[i] = float(previous[i])
            cand_sum = float(cand.sum())
            ok = (
                spec.min_investment - 1e-6 <= cand_sum <= spec.max_investment + 1e-6
                and cand[i] <= max_weight + 1e-6
                and (spec.max_turnover is None or float(np.sum(np.abs(cand - previous))) <= spec.max_turnover + 1e-6)
                and (spec.target_return is None or float(expected @ cand) >= spec.target_return - 1e-6)
            )
            if ok and (spec.industry_max or spec.industry_min):
                for ind, lim in spec.industry_max.items():
                    if sum(cand[j] for j in range(n) if industries[j] == ind) > lim + 1e-6:
                        ok = False
                for ind, lim in spec.industry_min.items():
                    if sum(cand[j] for j in range(n) if industries[j] == ind) < lim - 1e-6:
                        ok = False
            if ok and benchmark is not None:
                if benchmark_breaches(benchmark_figures(cand, covariance_matrix, benchmark, industries), spec):
                    ok = False
            if ok:
                values = cand
                snapped_count += 1

    return values, {
        "status": "optimal",
        "solver": "CLARABEL",
        "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        "objective_value": float(problem.value),
        "expected_daily_return": float(expected @ values),
        "daily_variance": float(values @ covariance_matrix @ values),
        "target_turnover_l1": float(np.abs(values - previous).sum()),
        "investment": float(values.sum()),
        "mpo_horizon": H,
        "mpo_step_days": k_days,
        "impact_cone_mode": impact_cone_mode,
        "impact_exponent": float(p_imp),
        "sell_tax_rate": float(c_sell),
        "phi_mean": float(np.mean(phi_vec)),
        "deadzone_snapped": snapped_count,
    }


def solve_weights(
    expected,
    covariance_matrix,
    previous,
    industries,
    selected,
    frozen,
    spec,
    max_weight,
    benchmark=None,
    *,
    structural_risk=None,
    obs_count: int = 63,
):
    import cvxpy as cp

    t0 = time.perf_counter()
    expected, previous = np.asarray(expected), np.asarray(previous)
    n = len(previous)
    if not n:
        raise Refusal("allocation_universe", "No eligible assets for the optimizer")
    if len(selected) * max_weight < spec.min_investment and not frozen:
        raise Refusal(
            "allocation_feasibility", "Selected assets times the per-name cap cannot meet minimum investment"
        )
    w = cp.Variable(n)
    turnover = cp.norm1(w - previous)
    variance = (
        structural_risk.variance_cvxpy(w)
        if structural_risk is not None
        else cp.quad_form(w, cp.psd_wrap(covariance_matrix))
    )
    constraints, tracking, active_variance = _build_raqs_constraints(
        cp, w, previous, industries, selected, frozen, spec, max_weight, variance, expected, benchmark
    )
    objective = spec.risk_aversion * variance + spec.turnover_penalty * turnover
    if spec.kind in {"mean_variance", "black_litterman", "robust_mvo"}:
        objective -= expected @ w
    if spec.kind == "robust_mvo" and float(spec.robust_kappa) > 0.0:
        t_eff = max(int(obs_count), 2)
        if spec.robust_theta_mode == "diag_se":
            theta_diag = np.maximum(np.diag(covariance_matrix) / float(t_eff), 1e-12)
            L_theta = np.diag(np.sqrt(theta_diag))
        else:
            theta_mat = _psd_floor(covariance_matrix / float(t_eff), regularization=1e-6)
            ev_t, evec_t = np.linalg.eigh(theta_mat)
            L_theta = evec_t * np.sqrt(np.maximum(ev_t, 1e-12))[None, :]
        objective += float(spec.robust_kappa) * cp.norm2(L_theta.T @ w)
    problem = cp.Problem(cp.Minimize(objective), constraints + ([tracking] if tracking is not None else []))
    try:
        problem.solve(solver="CLARABEL")
    except cp.error.SolverError as error:
        raise Refusal("allocation_solver", str(error)) from error
    if problem.status != "optimal" or w.value is None:
        if tracking is not None and active_variance is not None and problem.status in {"infeasible", "infeasible_inaccurate"}:
            # How close these stocks can come to the benchmark within the other bounds, so the limit can be met.
            closest = cp.Problem(cp.Minimize(active_variance), constraints)
            closest.solve(solver="CLARABEL")
            if closest.status == "optimal":
                least = math.sqrt(max(float(closest.value), 0.0) * benchmark["annualization"])
                raise Refusal(
                    "allocation_infeasible",
                    f"The least tracking error the selected stocks reach within the other bounds is {least:.2%}, above max_tracking_error {spec.max_tracking_error:g}: widen the selection (top_k), loosen the other bounds or raise the limit",
                )
        raise Refusal(
            "allocation_infeasible",
            f"Portfolio constraints are infeasible or solver failed: {problem.status}",
        )
    values = np.asarray(w.value)
    if values.min() < -1e-6 or values.max() > max_weight + 1e-6:
        raise Refusal("allocation_solution", "Numerical solution violates long-only per-name bounds")
    values = np.maximum(values, 0)
    return values, {
        "status": "optimal",
        "solver": "CLARABEL",
        "solver_ms": round((time.perf_counter() - t0) * 1000.0, 3),
        "objective_value": float(problem.value),
        "expected_daily_return": float(expected @ values),
        "daily_variance": float(values @ covariance_matrix @ values),
        "target_turnover_l1": float(np.abs(values - previous).sum()),
        "investment": float(values.sum()),
    }


def allocate(
    scores,
    selected,
    current,
    exchange,
    trade_start,
    trade_end,
    frame,
    opening_pool,
    candidate,
    protocol,
    custom=None,
    *,
    metadata=None,
    slippage=None,
    signal_history=None,
    solver_timings=None,
    risk_cache=None,
    quote_time=None,
    has_ever_opened_position: bool = False,
):
    """Target weights for one rebalance from the optimizer, or from the custom method the portfolio names (`custom`
    asks it, raqs.custom_methods.MethodRun), which reads what the optimizers read and is held to the same bounds."""
    active = effective_constraints(candidate, protocol)
    spec = PortfolioSpec.model_validate({**candidate.portfolio.model_dump(), **active.model_dump()})
    codes = sorted(set(selected) | set(current.get_stock_amount_dict()))
    if not codes:
        raise Refusal("allocation_universe", "No selected or held assets for portfolio optimization")
    trade_day = time_key(trade_start, frame=frame)
    pred_dates = sorted(d for d in frame.date.unique() if d < trade_day)
    delay_bars = max(0, int(protocol.execution.execution_delay_bars or 0))
    if len(pred_dates) < 2 + delay_bars:
        raise Refusal("allocation_history", "No previous observed session for covariance estimation")
    previous_close = pred_dates[-1 - delay_bars]
    price_field = "close" if protocol.execution.price == "next_close" else "open"
    return_object = "asset_close_to_close_returns" if price_field == "close" else "asset_open_to_open_returns"
    benchmark_return_object = (
        "asset_and_benchmark_close_to_close_returns"
        if price_field == "close"
        else "asset_and_benchmark_open_to_open_returns"
    )
    prices = frame[frame.date <= previous_close].pivot(index="date", columns="instrument", values=price_field)
    every = prices.pct_change(fill_method=None)
    returns = every.reindex(columns=codes).tail(spec.risk_window).dropna()
    relative = relative_to_benchmark(spec)
    if spec.covariance != "structural_multifactor" and len(returns) < spec.min_observations:
        raise Refusal(
            "allocation_history", f"Only {len(returns)} complete mature daily returns for covariance"
        )
    from raqs.portfolio import marked_price

    held = current.get_stock_amount_dict()
    # A holding with no opening quote (suspended, no bar) is worth its last price and cannot trade, so it stays frozen
    # at that weight while the rest is allocated, as the exchange marks it; refusing the whole rebalance for it left the
    # book to drift for a breach that was not the strategy's (finding 114). A selected stock without a quote is no
    # target: it cannot be bought.
    # Anchor all decision-time observables (quotes, PIT pool attributes, tradability, custom_weights, slippage)
    # strictly to `mark_time`/`mark_day` (= quote_time=t-1 for next_close, else trade_start=t for next_open),
    # preventing tomorrow-t lookahead while preserving covariance_end=t-1 and statutory execution-day sell_tax (C3V3-01).
    mark_time = quote_time if quote_time is not None else trade_start
    mark_end = mark_time if quote_time is not None else trade_end
    mark_day = time_key(mark_time, frame=frame)
    quotes = [exchange.get_deal_price(code, mark_time, mark_end, direction=1) for code in codes]
    marks = np.array([marked_price(quote, current.get_stock_price(code)) if code in held else quote for code, quote in zip(codes, quotes)], dtype=float)
    unquoted = {i for i, quote in enumerate(quotes) if not (isinstance(quote, (int, float)) and math.isfinite(quote) and quote > 0)}
    if not np.isfinite(marks).all() or (marks <= 0).any():
        raise Refusal("allocation_marks", "An existing or selected position lacks a finite opening mark")
    amounts = np.array([held.get(code, 0) for code in codes])
    equity = current.get_cash() + amounts @ marks
    previous = amounts * marks / equity
    previous_gross_weight = float(np.sum(np.abs(previous)))
    eff_max_turnover, is_initial_deployment_exempt = effective_max_turnover(
        spec.max_turnover,
        previous_gross_weight=previous_gross_weight,
        has_ever_opened_position=bool(has_ever_opened_position) or previous_gross_weight >= 1e-9,
        exempt_initial_deployment=bool(spec.exempt_initial_deployment_turnover),
    )
    solve_spec = (
        spec.model_copy(update={"max_turnover": eff_max_turnover})
        if eff_max_turnover != spec.max_turnover
        else spec
    )
    pool = opening_pool[opening_pool.date == mark_day].set_index("instrument")
    industries = [
        pool.loc[code, "industry"] if "industry" in pool and code in pool.index else None for code in codes
    ]
    if (spec.industry_max or spec.industry_min or spec.active_industry_max is not None) and any(
        value is None or pd.isna(value) for value in industries
    ):
        raise Refusal(
            "allocation_industry",
            "Industry constraints require point-in-time labels for selected and held assets",
        )
    frozen = unquoted | {
        i for i, code in enumerate(codes) if not exchange.is_stock_tradable(code, mark_time, mark_end)
    }
    record = {
        "feature_names": codes,
        "previous_open_weights": dict(zip(codes, previous.tolist())),
        "industry_labels": dict(zip(codes, [None if pd.isna(value) else value for value in industries])),
        "frozen_untradable_assets": [codes[i] for i in sorted(frozen)],
        "effective_constraints": active.model_dump(),
        "effective_max_turnover": eff_max_turnover,
        "initial_deployment_turnover_exempt": bool(is_initial_deployment_exempt),
    }
    benchmark = joint = None
    weights_b = None
    structural_risk = None
    # Full eligible cross-section on trade_day for unbiased cross-sectional structural risk estimation (never top_k only).
    eligible_df = pool[pool["eligible"].astype(bool)] if "eligible" in pool else pool
    eligible_members = sorted(eligible_df.index)
    full_universe_codes = sorted(set(codes) | set(eligible_members)) if eligible_members else list(codes)
    if relative:
        # Against the benchmark (§64): its covariance with each stock (c) and its variance, from the portfolio's own risk
        # model, so active variance (w - b)' Sigma (w - b) is never negative. The equal-weight universe is its
        # weights b, 1/N on each name eligible that day, so a replica tracks it exactly under any risk model; an index
        # instrument, whose composition is not in the data, is estimated as one more series with the stocks.
        n = len(codes)
        window = every.tail(spec.risk_window)
        window = window[window.reindex(columns=codes).notna().all(axis=1)]
        if protocol.benchmark:
            series = index_returns(every, protocol).reindex(window.index)
            window = window[series.notna()]
            sample = window.reindex(columns=codes).assign(__benchmark__=series[series.notna()])
            weights_b = np.r_[np.zeros(n), 1.0]
            weight_basis = protocol.benchmark
            joint_codes = None
        else:
            members_df = eligible_df
            members = eligible_members
            if not members:
                raise Refusal("allocation_benchmark", "No eligible stocks to weigh the benchmark by")
            b_weights, weight_basis = _pit_benchmark_weights(members_df)
            others = [code for code in members if code not in codes]
            # A member without a return on a day counts as not moving that day; the stocks in play need every day.
            sample = pd.concat([window.reindex(columns=codes), window.reindex(columns=others).fillna(0.0)], axis=1)
            weights_b = np.array([float(b_weights.loc[code]) if code in b_weights.index else 0.0 for code in [*codes, *others]])
            joint_codes = [*codes, *others]
        if spec.covariance == "structural_multifactor" and joint_codes is not None:
            sr_joint, joint_risk = structural_covariance(
                frame,
                opening_pool,
                joint_codes,
                through_date=previous_close,
                metadata=metadata,
                risk_window=spec.risk_window,
                min_observations=spec.min_observations,
                regularization=spec.regularization,
                object_name=benchmark_return_object,
                price_field=price_field,
                exposure_cache=risk_cache,
            )
            joint = sr_joint.dense()
            structural_risk = sr_joint.subset(codes, estimation_universe_size=len(joint_codes))
            joint_risk = {**joint_risk, **structural_risk.summary}
        elif spec.covariance == "structural_multifactor":
            # External index benchmark under structural_multifactor: estimate structural risk on the FULL eligible
            # cross-section and project the index return series onto realized factor returns (true low-rank PSD joint
            # covariance — NEVER silently degrading to Ledoit-Wolf while reporting structural_multifactor!).
            sr_full, sr_meta = structural_covariance(
                frame,
                opening_pool,
                full_universe_codes,
                through_date=previous_close,
                metadata=metadata,
                risk_window=spec.risk_window,
                min_observations=spec.min_observations,
                regularization=spec.regularization,
                object_name=benchmark_return_object,
                price_field=price_field,
                exposure_cache=risk_cache,
            )
            structural_risk = sr_full.subset(codes, estimation_universe_size=len(full_universe_codes))
            idx_series = index_returns(every, protocol)
            x_b, resid_var_b, proj_info = sr_full.project_series(
                idx_series,
                min_observations=spec.min_observations,
                regularization=spec.regularization,
                return_info=True,
            )
            X_joint = np.vstack([structural_risk.X, x_b[None, :]])
            D_joint = np.r_[structural_risk.D, resid_var_b]
            joint_raw = X_joint @ structural_risk.F @ X_joint.T + np.diag(D_joint)
            joint = 0.5 * (joint_raw + joint_raw.T)
            joint_risk = {
                **sr_meta,
                **structural_risk.summary,
                "benchmark_projection": proj_info["mode"],
                "benchmark_projection_factors": proj_info["projected_factors"],
                "benchmark_projection_observations": proj_info["observations"],
                "benchmark_residual_variance": float(resid_var_b),
            }
        else:
            if len(sample) < spec.min_observations:
                raise Refusal("allocation_history", f"Only {len(sample)} complete mature daily returns for the benchmark's risk")
            joint, joint_risk = covariance(sample.to_numpy(), spec.covariance, spec.regularization, benchmark_return_object, factors=spec.risk_factors, half_life=spec.half_life)
        variance_b = float(weights_b @ joint @ weights_b)
        if not variance_b > 0:
            raise Refusal("allocation_benchmark", "The benchmark did not move over the risk window")
        benchmark = {
            "covariance": (joint @ weights_b)[:n],
            "variance": variance_b,
            "annualization": protocol.performance.annualization,
            **(benchmark_composition(pool, codes, spec) if any(getattr(spec, name) is not None for name in COMPOSITION_LIMITS) else {}),
        }
        record["benchmark_basis"] = weight_basis
        returns = window.reindex(columns=codes)
    if spec.kind == "custom":
        weights = _custom_weights(custom, solve_spec, protocol, mark_time, frame, codes, scores, selected, previous, frozen, returns, industries)
        if benchmark is not None:
            # A custom method's answer is held to the benchmark limits as to every other bound.
            figures = benchmark_figures(np.array([weights.get(code, 0.0) for code in codes]), joint[: len(codes), : len(codes)], benchmark, industries)
            broken = benchmark_breaches(figures, solve_spec)
            if broken:
                raise Refusal("custom_method_bounds", f"The weights break the benchmark limits: {'; '.join(broken)}")
            record.update(figures)
        return weights, {
            **record,
            "status": "answered",
            "method": "custom",
            "custom_method": spec.method,
            "history_end": previous_close,
            "investment": float(sum(weights.values())),
            "target_turnover_l1": float(sum(abs(weights.get(code, 0) - weight) for code, weight in zip(codes, previous))),
        }
    if benchmark is not None:
        matrix, risk = joint[: len(codes), : len(codes)], joint_risk
    elif spec.covariance == "structural_multifactor":
        # Estimate structural risk on the FULL eligible cross-section, then subset to active `codes`!
        sr_full, full_meta = structural_covariance(
            frame,
            opening_pool,
            full_universe_codes,
            through_date=previous_close,
            metadata=metadata,
            risk_window=spec.risk_window,
            min_observations=spec.min_observations,
            regularization=spec.regularization,
            object_name=return_object,
            price_field=price_field,
            exposure_cache=risk_cache,
        )
        structural_risk = sr_full.subset(codes, estimation_universe_size=len(full_universe_codes))
        risk = {**full_meta, **structural_risk.summary}
        matrix = structural_risk.dense()
    else:
        matrix, risk = covariance(
            returns.to_numpy(), spec.covariance, spec.regularization, return_object, factors=spec.risk_factors, half_life=spec.half_life
        )
    expected = np.array([float(scores.get(code, 0)) for code in codes])
    needs_return = spec.kind in RETURN_DEPENDENT_PORTFOLIOS or spec.target_return is not None
    calibration_meta: dict = {}
    if needs_return and spec.expected_return_calibration == "causal_grinold_kahn":
        expected, calibration_meta = _calibrate_causal_grinold_kahn(
            expected,
            matrix,
            prices,
            signal_history,
            previous_close=previous_close,
            horizon=protocol.horizon,
            risk_window=spec.risk_window,
            min_observations=spec.min_observations,
            execution_delay_bars=protocol.execution.execution_delay_bars,
        )
        basis = "strictly causal Grinold-Kahn calibration from Newey-West shrunk matured trailing rank IC and trailing realized asset volatility"
    elif needs_return and spec.expected_return_scale is not None:
        deviation = expected.std()
        if deviation == 0:
            raise Refusal(
                "allocation_return_scale", "A constant ranking cannot be calibrated by cross-sectional scale"
            )
        expected = (expected - expected.mean()) / deviation * spec.expected_return_scale
        basis = "declared daily return proxy from centered standardized ranks; not independently calibrated"
    elif needs_return and (candidate.model != "factor" or candidate.signal_units == "return"):
        if (expected <= -1).any():
            raise Refusal("allocation_return_scale", "Regression return forecast is at or below -100%")
        expected = np.expm1(np.log1p(expected) / protocol.horizon)
        basis = "geometric daily-equivalent of a supervised or explicitly declared horizon return prediction; not independent calibration"
    elif needs_return:
        raise Refusal(
            "allocation_return_scale",
            f"{spec.kind} needs supervised mean-target return forecasts, expected_return_calibration='causal_grinold_kahn', or an explicit expected_return_scale",
        )
    else:
        expected = np.zeros(len(codes))
        basis = f"{spec.kind} risk-based allocation without a return forecast"

    selected_idx = {codes.index(code) for code in selected}
    extra_meta: dict = dict(calibration_meta)
    figures_matrix = matrix
    figures_benchmark = benchmark
    if spec.kind == "erc":
        weights, result = _solve_erc_weights(
            matrix,
            previous,
            industries,
            selected_idx,
            frozen,
            solve_spec,
            protocol.max_weight,
            codes=codes,
            benchmark=benchmark,
            structural_risk=structural_risk,
        )
    elif spec.kind in {"hrp", "herc"}:
        weights, result = _solve_hierarchical_weights(
            matrix,
            previous,
            industries,
            selected_idx,
            frozen,
            solve_spec,
            protocol.max_weight,
            benchmark=benchmark,
            structural_risk=structural_risk,
        )
    elif spec.kind == "black_litterman":
        # Market equilibrium weights: PIT market cap when available, else equal-weight over active codes
        if "market_cap" in pool.columns:
            raw_caps = np.array(
                [float(pool.loc[c, "market_cap"]) if (c in pool.index and pd.notna(pool.loc[c, "market_cap"])) else math.nan for c in codes],
                dtype=float,
            )
            if np.isfinite(raw_caps).all() and (raw_caps > 0).all():
                w_mkt = raw_caps / float(raw_caps.sum())
                prior_basis = "pit_market_cap_equilibrium"
            else:
                w_mkt = np.full(len(codes), 1.0 / len(codes), dtype=float)
                prior_basis = "equal_weight_equilibrium"
        else:
            w_mkt = np.full(len(codes), 1.0 / len(codes), dtype=float)
            prior_basis = "equal_weight_equilibrium"

        n_c = len(codes)
        if spec.bl_view_mode == "relative_top_bottom" and n_c >= 2:
            order = np.argsort(expected)
            half = max(1, n_c // 2)
            bot_idx, top_idx = order[:half], order[-half:]
            P_mat = np.zeros((1, n_c), dtype=float)
            P_mat[0, top_idx] = 1.0 / len(top_idx)
            P_mat[0, bot_idx] = -1.0 / len(bot_idx)
            Q_vec = np.array([float(np.mean(expected[top_idx]) - np.mean(expected[bot_idx]))], dtype=float)
        else:
            P_mat = np.eye(n_c, dtype=float)
            Q_vec = expected.copy()

        conf = float(spec.bl_confidence)
        if conf <= 0.0:
            omega_diag = np.full(len(Q_vec), math.inf, dtype=float)
        elif conf >= 1.0:
            omega_diag = np.zeros(len(Q_vec), dtype=float)
        else:
            view_var = np.maximum(np.diag(P_mat @ (float(spec.bl_tau) * matrix) @ P_mat.T), 1e-12)
            omega_diag = ((1.0 - conf) / conf) * view_var

        if benchmark is not None and joint is not None and weights_b is not None:
            # Q-BL-01: compute BL posterior in joint `(assets, benchmark/universe)` space so asset covariance,
            # asset-benchmark covariance, benchmark variance, TE constraint, and benchmark_figures all share
            # ONE unified PSD posterior covariance (never mixing posterior cov_bl with prior Sigma @ b).
            mu_bl, joint_bl = black_litterman_joint_posterior(
                joint,
                n_c,
                w_mkt,
                P_mat,
                Q_vec,
                omega_diag,
                delta=float(spec.bl_delta),
                tau=float(spec.bl_tau),
            )
            joint_bl = _psd_floor(joint_bl, regularization=spec.regularization)
            cov_bl = joint_bl[:n_c, :n_c]
            bl_benchmark = {
                **benchmark,
                "covariance": (joint_bl @ weights_b)[:n_c],
                "variance": float(weights_b @ joint_bl @ weights_b),
            }
        else:
            mu_bl, cov_bl = black_litterman_posterior(
                matrix,
                w_mkt,
                P_mat,
                Q_vec,
                omega_diag,
                delta=float(spec.bl_delta),
                tau=float(spec.bl_tau),
            )
            cov_bl = _psd_floor(cov_bl, regularization=spec.regularization)
            bl_benchmark = benchmark
        weights, result = solve_weights(
            mu_bl,
            cov_bl,
            previous,
            industries,
            selected_idx,
            frozen,
            solve_spec,
            protocol.max_weight,
            bl_benchmark,
        )
        figures_matrix = cov_bl
        figures_benchmark = bl_benchmark
        expected = mu_bl
        extra_meta = {
            **calibration_meta,
            "bl_prior_basis": prior_basis,
            "bl_confidence": conf,
            "bl_view_mode": spec.bl_view_mode,
        }
    elif spec.kind == "dynamic_mpo":
        # Strictly causal AR(1) decay estimation on signal history <= previous_close
        phi_vec = np.full(len(codes), 0.80, dtype=float)
        if signal_history is not None and len(signal_history):
            hist_sig = signal_history.loc[signal_history.index <= previous_close].reindex(columns=codes)
            if len(hist_sig) >= 6:
                phi_vec = estimate_causal_phi(hist_sig.to_numpy(dtype=float), window=int(spec.mpo_phi_window))
        # Strictly causal prior-bar ADV (mean close * volume over up to 20 sessions <= previous_close)
        hist_f = frame[frame.date <= previous_close]
        px_c = hist_f.pivot(index="date", columns="instrument", values="close").reindex(columns=codes).tail(20)
        vol_c = hist_f.pivot(index="date", columns="instrument", values="volume").reindex(columns=codes).tail(20)
        dollar_vol = (px_c * vol_c).mean(axis=0).to_numpy(dtype=float)
        fallback_adv = max(float(equity) * 5.0, 1e6)
        adv_vec = np.where(np.isfinite(dollar_vol) & (dollar_vol > 0), dollar_vol, fallback_adv)
        # Dynamic linear cost + statutory sell_tax_rate matching execution & audit 1:1
        c_lin = np.array(
            [
                (
                    float(protocol.fee_bps)
                    + (float(slippage(mark_day, code)) if slippage is not None else float(protocol.slippage_bps))
                    + float(protocol.execution.price_slippage_bps)
                )
                / 10000.0
                for code in codes
            ],
            dtype=float,
        )
        c_sell = sell_tax_rate(protocol.sell_tax, protocol.sell_tax_bps, trade_day)
        weights, result = _solve_dynamic_mpo_weights(
            expected,
            matrix,
            previous,
            industries,
            selected_idx,
            frozen,
            solve_spec,
            protocol.max_weight,
            phi=phi_vec,
            c_lin=c_lin,
            c_sell=c_sell,
            adv=adv_vec,
            equity=float(equity),
            marks=marks,
            protocol=protocol,
            benchmark=benchmark,
            structural_risk=structural_risk,
            step_days=_mpo_rebalance_step_days(candidate, protocol),
        )
    else:
        weights, result = solve_weights(
            expected,
            matrix,
            previous,
            industries,
            selected_idx,
            frozen,
            solve_spec,
            protocol.max_weight,
            benchmark,
            structural_risk=structural_risk,
            obs_count=max(len(returns), int(risk.get("observations") or spec.min_observations)),
        )
    solver_ms = result.pop("solver_ms", None)
    if solver_timings is not None and solver_ms is not None:
        solver_timings.append(float(solver_ms))
    if figures_benchmark is not None:
        record.update(benchmark_figures(weights, figures_matrix, figures_benchmark, industries))
    return {code: float(weight) for code, weight in zip(codes, weights) if weight > 1e-10}, {
        **result,
        **extra_meta,
        **record,
        "method": spec.kind,
        "risk": risk,
        "covariance_end": previous_close,
        "expected_return_basis": basis,
        "expected_daily_returns": dict(zip(codes, expected.tolist())),
    }


def _custom_weights(custom, spec, protocol, trade_start, frame, codes, scores, selected, previous, frozen, returns, industries):
    """Ask the portfolio's custom method for this rebalance: what the optimizers read, nothing after the previous session."""
    if custom is None:
        raise Refusal("custom_method_missing", f"The run did not carry the custom portfolio method {spec.method}")
    finite = lambda value: value is not None and not pd.isna(value)  # noqa: E731
    call = {
        "date": time_key(trade_start, frame=frame),
        "codes": codes,
        "scores": {code: float(scores[code]) if code in scores.index and finite(scores[code]) else None for code in codes},
        "selected": list(selected),
        "holdings": {code: float(weight) for code, weight in zip(codes, previous) if weight > 0},
        "frozen": [codes[i] for i in sorted(frozen)],
        "history": [{"date": str(date), "returns": [float(value) for value in row]} for date, row in returns.iterrows()],
        "industries": {code: None if not finite(label) else str(label) for code, label in zip(codes, industries)},
        "bounds": {
            "max_weight": protocol.max_weight,
            "min_investment": spec.min_investment,
            "max_investment": spec.max_investment,
            "max_turnover": spec.max_turnover,
            "industry_max": dict(spec.industry_max),
            "industry_min": dict(spec.industry_min),
            # Benchmark limits (§64) only when set, so a method written before them is asked as it was.
            **{name: getattr(spec, name) for name in BENCHMARK_LIMITS if getattr(spec, name) is not None},
        },
        "parameters": spec.parameters,
    }
    return custom(call)


def execution_allowance(decision, quotes, day, equity):
    """How far below its target a filled book may be invested for what execution explains: each target's rounding to
    whole lots (at most one lot, never more than the target itself) and the cost reserve set aside before sizing. A
    shortfall beyond it, or a weight over a bound, is the strategy's (finding 106). None for a receipt whose decisions
    record no lots: it was audited without the allowance and is checked as it was."""
    if not decision or "lots" not in decision or not equity > 0:
        return None
    targets = decision.get("target_weights") or {}

    def lot_value(code, lot):
        price = float(quotes.at[day, code]) if code in quotes.columns else math.nan
        # A target with no price that day was not sized, so its lot explains no shortfall either.
        return min(lot * price, targets[code] * equity) if math.isfinite(price) else 0.0

    rounding = sum(lot_value(code, lot) for code, lot in decision["lots"].items() if targets.get(code, 0) > 0)
    reserve = (decision.get("reserved_cost_budget") or 0) * sum(targets.values())
    return (rounding + reserve) / equity


def _active_after_fills(opening_pool, day, weights, sectors, spec, allowance):
    """The active industry and size weights of a day's post-fill holdings against the equal-weight universe, and the
    limits they break beyond the day's execution allowance."""
    found = {"breaches": []}
    if spec.get("active_industry_max") is None and spec.get("active_size_max") is None:
        return found
    pool = opening_pool[opening_pool.date == day].drop_duplicates("instrument", keep="last").set_index("instrument")
    limits = PortfolioConstraints.model_validate({name: spec.get(name) for name in COMPOSITION_LIMITS})
    try:
        composition = benchmark_composition(pool, sorted(weights), limits)
    except Refusal as error:
        return {**found, "active_unmeasured": error.detail}
    if "industries" in composition:
        gaps = {name: sectors.get(name, 0.0) - composition["industries"].get(name, 0.0) for name in sorted(set(composition["industries"]) | set(sectors))}
        found["active_industry_weights"] = gaps
        found["breaches"] += [
            {"date": day, "constraint": "active_industry", "industry": name, "actual": gap, "bound": spec["active_industry_max"]}
            for name, gap in gaps.items()
            if abs(gap) > spec["active_industry_max"] + allowance + 1e-6
        ]
    if "size" in composition:
        exposure = float(composition["size"] @ np.array([weights[code] for code in sorted(weights)]))
        found["active_size_exposure"] = exposure
        if abs(exposure) > spec["active_size_max"] + allowance * float(np.abs(composition["size"]).max(initial=0)) + 1e-6:
            found["breaches"].append({"date": day, "constraint": "active_size", "actual": exposure, "bound": spec["active_size_max"]})
    return found


def audit_allocations(
    receipt,
    frame,
    opening_pool,
    *,
    attributes=None,
    region: str = "cn",
    clock=None,
):
    candidate = Candidate.model_validate(receipt["candidate"])
    protocol = Protocol.model_validate(receipt["protocol"])
    try:
        spec = effective_constraints(candidate, protocol).model_dump()
    except ValueError:
        return {
            "compliant": False,
            "breaches": [{"constraint": "incompatible_hard_and_candidate_bounds"}],
            "observations": [],
            "scope": "Candidate constraints conflict with the frozen user envelope",
        }
    every = receipt["candidate"]["rebalance_every"]
    decisions = {r["date"]: r for r in receipt.get("allocation_decisions", [])}
    # A held stock with no row in the day's pool (suspended, or a bar a source left out) keeps its last known industry,
    # as its price carries; one never labelled counts in no industry.
    industries = (
        opening_pool.drop_duplicates(["date", "instrument"], keep="last").pivot(index="date", columns="instrument", values="industry").sort_index().ffill()
        if "industry" in opening_pool
        else None
    )
    from raqs.data import carried_prices
    from raqs.portfolio import marked_price

    # Holdings are marked at the last known price on a day their stock has no bar, or at the account's last
    # known carried mark when a delisted holding awaits liquidation settlement (CX-RA-19 P0-2).
    price_field = "close" if protocol.execution.price == "next_close" else "open"
    quotes = carried_prices(
        frame,
        price_field,
        attributes=attributes,
        region=region,
        boundary="close" if price_field == "close" else "open",
        clock=clock,
    )
    previous_cash, previous_amounts, previous_prices = receipt["protocol"]["initial_cash"], {}, {}
    has_ever_opened = False
    breaches, observations = [], []
    for index, (account, position) in enumerate(zip(receipt["daily"], receipt["positions"])):
        day = account["date"]
        amounts = {code: stock["amount"] for code, stock in position["stocks"].items()}
        stock_prices = {code: stock.get("price") for code, stock in position["stocks"].items()}
        if day in receipt.get("execution", {}).get(
            "rebalance_dates", [r["date"] for j, r in enumerate(receipt["daily"]) if j % every == 0]
        ):
            report = decisions.get(day, {}).get("optimization") or {}
            if candidate.portfolio.kind != "top_k" and report.get("status") not in ("optimal", "answered"):
                breaches.append(
                    {
                        "date": day,
                        "constraint": "optimizer_status",
                        "status": report.get("status", "no_signal_or_decision"),
                    }
                )
            values = {
                code: amount
                * marked_price(
                    float(quotes.at[day, code]) if (day in quotes.index and code in quotes.columns) else math.nan,
                    stock_prices.get(code),
                )
                for code, amount in amounts.items()
            }
            equity = account["cash"] + sum(values.values())
            weights = {code: value / equity for code, value in values.items()}
            invested = sum(weights.values())
            allowance = execution_allowance(decisions.get(day), quotes, day, equity)
            tolerance = spec["investment_tolerance"] + (allowance or 0)
            if (
                not (spec["min_investment"] or 0) - tolerance - 1e-6
                <= invested
                <= (spec["max_investment"] if spec["max_investment"] is not None else 1) + tolerance + 1e-6
            ):
                breaches.append({"date": day, "constraint": "investment", "actual": invested})
            sectors = {}
            for code, weight in weights.items():
                industry = industries.at[day, code] if industries is not None and day in industries.index and code in industries.columns else None
                if industry is not None and not pd.isna(industry):
                    sectors[industry] = sectors.get(industry, 0) + weight
            for industry, bound in spec["industry_max"].items():
                if sectors.get(industry, 0) > bound + 1e-6:
                    breaches.append(
                        {
                            "date": day,
                            "constraint": "industry_max",
                            "industry": industry,
                            "actual": sectors.get(industry, 0),
                            "bound": bound,
                        }
                    )
            for industry, bound in spec["industry_min"].items():
                if sectors.get(industry, 0) < bound - 1e-6:
                    breaches.append(
                        {
                            "date": day,
                            "constraint": "industry_min",
                            "industry": industry,
                            "actual": sectors.get(industry, 0),
                            "bound": bound,
                        }
                    )
            # Active industry and size weights are linear in what is held, so they are checked after fills, within the
            # day's execution allowance; tracking error and beta are forecasts, recorded and never breaches (§64).
            active = _active_after_fills(opening_pool, day, weights, sectors, spec, allowance or 0)
            breaches += active.pop("breaches")
            prev_stock_val = sum(
                amount
                * marked_price(
                    float(quotes.at[day, code]) if (day in quotes.index and code in quotes.columns) else math.nan,
                    previous_prices.get(code, stock_prices.get(code)),
                )
                for code, amount in previous_amounts.items()
            )
            opening_equity = previous_cash + prev_stock_val
            prev_gross_weight = (prev_stock_val / opening_equity) if opening_equity > 0 else 0.0
            eff_turn_limit, is_init_exempt = effective_max_turnover(
                spec["max_turnover"],
                previous_gross_weight=prev_gross_weight,
                has_ever_opened_position=has_ever_opened,
                exempt_initial_deployment=bool(spec.get("exempt_initial_deployment_turnover", True)),
            )
            traded = sum(r["quantity"] * r["price"] for r in receipt["orders"] if r["date"] == day)
            turnover = traded / opening_equity
            if eff_turn_limit is not None and turnover > eff_turn_limit + 1e-6:
                breaches.append(
                    {"date": day, "constraint": "turnover", "actual": turnover, "bound": eff_turn_limit}
                )
            expected = sum(
                weight * report.get("expected_daily_returns", {}).get(code, 0)
                for code, weight in weights.items()
            )
            if spec["target_return"] is not None and (
                not report.get("expected_daily_returns") or expected < spec["target_return"] - 1e-6
            ):
                breaches.append(
                    {
                        "date": day,
                        "constraint": "forecast_return",
                        "actual": expected,
                        "bound": spec["target_return"],
                    }
                )
            observations.append(
                {
                    "date": day,
                    "investment": invested,
                    "realized_gross_turnover": turnover,
                    "initial_deployment_turnover_exempt": bool(is_init_exempt),
                    "forecast_return_on_actual_weights": expected
                    if report.get("expected_daily_returns")
                    else None,
                    "industry_weights": sectors,
                    **active,
                    **{name: report[name] for name in ("ex_ante_tracking_error", "ex_ante_beta") if name in report},
                    "optimizer_status": report.get("status"),
                    **({"execution_allowance": allowance} if allowance is not None else {}),
                }
            )
        if any(q > 0 for q in amounts.values()) or any(
            r["date"] == day and float(r.get("quantity") or 0.0) > 0.0 for r in receipt["orders"]
        ):
            has_ever_opened = True
        previous_cash, previous_amounts, previous_prices = account["cash"], amounts, stock_prices
    return {
        "compliant": not breaches,
        "breaches": breaches,
        "observations": observations,
        "scope": "Scheduled post-fill opening holdings, declared investment tolerance, gross fill turnover and forecast constraints; forecast is not realized profit",
    }
