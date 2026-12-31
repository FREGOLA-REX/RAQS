"""Factor weights learned only from matured historical IC, separate from holdings."""

from __future__ import annotations

from bisect import bisect_right

import numpy as np
import pandas as pd

from raqs.clock import key as time_key
from raqs.contracts import Refusal, sell_tax_rate
from raqs.factors import correlations
from raqs.statistics import sample_std


def net_ic_soft_threshold(mean_ic: np.ndarray, drag: np.ndarray, *, nonnegative: bool) -> np.ndarray:
    """Deduct turnover drag from mean IC: when `nonnegative=False`, soft-threshold toward 0
    (`sign(ic) * max(0, |ic| - drag)`), NEVER amplifying negative IC."""
    mu = np.asarray(mean_ic, dtype=float)
    dr = np.maximum(np.asarray(drag, dtype=float), 0.0)
    if nonnegative:
        return np.maximum(0.0, mu - dr)
    return np.sign(mu) * np.maximum(0.0, np.abs(mu) - dr)


def icir_weights(samples, spec, *, mean_override: np.ndarray | None = None):
    import cvxpy as cp

    from raqs.risk import covariance

    if not any(sample_std(samples[:, i], reference_scale=1) for i in range(samples.shape[1])):
        raise Refusal(
            "composition_variation", "Constant historical IC does not identify an IC-volatility objective"
        )
    matrix, metadata = covariance(samples, spec.covariance, spec.regularization, "daily_factor_ic")
    mean = np.mean(samples, axis=0) if mean_override is None else np.asarray(mean_override, dtype=float)
    if float(np.abs(mean).sum()) < 1e-12:
        raise Refusal("composition_infeasible", "No nonzero mean IC direction after cost adjustment")
    w = cp.Variable(len(mean))
    if mean_override is not None and not spec.nonnegative:
        # Signed net-of-cost ICIR: allow any sign pattern (including all-negative shrunk ICs) cleanly
        scale = cp.Variable(pos=True)
        constraints = [
            mean @ w == 1,
            cp.norm1(w) <= scale,
            scale >= 1e-8,
            w <= spec.max_weight * scale,
            w >= -spec.max_weight * scale,
        ]
        problem = cp.Problem(cp.Minimize(cp.quad_form(w, cp.psd_wrap(matrix))), constraints)
        try:
            problem.solve(solver="CLARABEL")
        except cp.error.SolverError as error:
            raise Refusal("composition_solver", str(error)) from error
        if problem.status in {"infeasible", "infeasible_inaccurate"}:
            raise Refusal("composition_infeasible", f"No feasible net-of-cost ICIR direction: {problem.status}")
        if problem.status != "optimal" or w.value is None or float(np.abs(w.value).sum()) <= 0:
            raise Refusal("composition_solver", f"The net-of-cost ICIR solve ended {problem.status}")
        weights = np.asarray(w.value, dtype=float) / float(np.abs(w.value).sum())
        ratio = float(mean @ weights / np.sqrt(weights @ matrix @ weights))
        return weights, {
            "covariance": metadata,
            "mean_ic": mean.tolist(),
            "estimated_icir_proxy": ratio,
            "solver": "CLARABEL",
            "solver_status": problem.status,
            "objective": "Maximum net-of-cost IC / IC-volatility direction with signed weight bounds",
        }
    total = cp.sum(w)
    constraints = [mean @ w == 1, total >= 1e-8, w <= spec.max_weight * total]
    if spec.nonnegative:
        constraints.append(w >= 0)
    else:
        constraints.extend([w >= -spec.max_weight * total, cp.norm1(w) <= spec.max_gross * total])
    problem = cp.Problem(cp.Minimize(cp.quad_form(w, cp.psd_wrap(matrix))), constraints)
    try:
        problem.solve(solver="CLARABEL")
    except cp.error.SolverError as error:
        raise Refusal("composition_solver", str(error)) from error
    # Infeasible means no weights within the bounds reach a positive mean IC: a state of the estimate. Any other
    # ending is the solver's failure.
    if problem.status in {"infeasible", "infeasible_inaccurate"}:
        raise Refusal("composition_infeasible", f"No feasible positive ICIR direction: {problem.status}")
    if problem.status != "optimal" or w.value is None or np.sum(w.value) <= 0:
        raise Refusal("composition_solver", f"The ICIR solve ended {problem.status}")
    weights = w.value / np.sum(w.value)
    ratio = float(mean @ weights / np.sqrt(weights @ matrix @ weights))
    return weights, {
        "covariance": metadata,
        "mean_ic": mean.tolist(),
        "estimated_icir_proxy": ratio,
        "solver": "CLARABEL",
        "solver_status": problem.status,
        "objective": "Positive maximum mean-IC / IC-volatility direction with homogeneous weight constraints",
    }


def decayed(samples, half_life):
    """The mean of matured IC samples (oldest first) and their spread, each day's weight halving every `half_life` days
    back: time-decayed IC weighting (§64). The spread is the weighted analogue of dividing by n - 1, as the ewma risk
    model's is, so an even weighting would give the sample's."""
    weights = 0.5 ** (np.arange(len(samples))[::-1] / float(half_life))
    weights /= weights.sum()
    mean = weights @ samples
    spread = np.sqrt((weights[:, None] * (samples - mean) ** 2).sum(axis=0) / (1 - float(weights @ weights))) if len(samples) > 1 else np.zeros_like(mean)
    return mean, spread, {"half_life": float(half_life), "effective_observations": float(1 / (weights @ weights))}


def direction(samples, spec):
    """IC or ICIR weights from matured IC samples, or None with the reason when they give no usable direction."""
    decay = decayed(samples, spec.half_life) if spec.half_life is not None and spec.kind in ("ic", "icir_ratio") else None
    if spec.kind == "ic":
        weights = samples.mean(axis=0) if decay is None else decay[0].copy()
        if spec.nonnegative:
            weights = np.maximum(weights, 0)
        if np.abs(weights).sum() < 1e-12:
            return None, "no positive mean IC" if spec.nonnegative else "every mean IC is zero"
        return weights / np.abs(weights).sum(), {"normalization": "absolute weights sum to one", **({"decay": decay[2]} if decay else {})}
    if spec.kind == "icir_ratio":
        mean, spread = (samples.mean(axis=0), samples.std(axis=0, ddof=1)) if decay is None else decay[:2]
        if not (spread > 0).any():
            return None, "no IC variation"
        weights = np.divide(mean, spread, out=np.zeros_like(mean), where=spread > 0)
        if spec.nonnegative:
            weights = np.maximum(weights, 0)
        if np.abs(weights).sum() < 1e-12:
            return None, "no positive mean IC" if spec.nonnegative else "every mean IC is zero"
        return weights / np.abs(weights).sum(), {"normalization": "absolute weights sum to one", "objective": "each feature's mean IC over its IC volatility", **({"decay": decay[2]} if decay else {})}
    try:
        return icir_weights(samples, spec)
    except Refusal as refusal:
        if refusal.code in {"composition_infeasible", "composition_variation"}:
            return None, refusal.detail
        raise


def summary(traces, spec):
    """How a learned composition went over a run: its refits, and how many found no usable direction."""
    if spec.kind not in {"ic", "icir_ratio", "icir", "icir_net_cost", "custom"}:
        return None
    refits = [t for t in traces if t["status"] in {"fitted", "no_direction"}]
    return {
        "refits": len(refits),
        "no_direction": sum(t["status"] == "no_direction" for t in refits),
        "policy": spec.no_direction_policy,
        **({"method": spec.method} if spec.kind == "custom" else {}),
    }


def _scheduled_two_way_turnover(
    grouped: list,
    *,
    rebalance_spec=None,
    legacy_every: int = 1,
    clock=None,
) -> tuple[dict[str, tuple[list[float], int]], list[int], list[list[dict[str, float] | None]]]:
    """Compute exact two-way basket turnover `sum_i |w_{i,r_m} - w_{i,r_{m-1}}|` between consecutive
    scheduled rebalance bars resolved by `raqs.clock.schedule(...)` (matching `raqs/audit.py:224`).

    Returns `(scheduled_transitions_by_day, rebalance_indices, baskets_by_bar)`.
    """
    from raqs.clock import schedule as clock_schedule
    from raqs.contracts import MarketClock

    if not grouped:
        return {}, [], []
    clock_obj = clock if isinstance(clock, MarketClock) else MarketClock.model_validate(clock or {})
    calendar = [stamp for stamp, _ in grouped]
    rebal_days = clock_schedule(calendar, rebalance_spec, max(1, int(legacy_every)), clock_obj)

    baskets_by_bar: list[list[dict[str, float] | None]] = []
    rebal_indices: list[int] = []
    for t_idx, (stamp, frame) in enumerate(grouped):
        day = time_key(stamp, clock=clock)
        day_baskets: list[dict[str, float] | None] = []
        for col in frame.columns:
            s = frame[col].dropna()
            if len(s) < 2:
                day_baskets.append(None)
                continue
            q = float(s.quantile(0.75))
            top = s[s >= q]
            if not len(top):
                day_baskets.append(None)
                continue
            w_val = 1.0 / len(top)
            day_baskets.append({str(idx[0]): w_val for idx in top.index})
        baskets_by_bar.append(day_baskets)
        if day in rebal_days:
            rebal_indices.append(t_idx)

    count = len(grouped[0][1].columns)
    transitions: dict[str, tuple[list[float], int]] = {}
    for prev_i, cur_i in zip(rebal_indices, rebal_indices[1:]):
        cur_day = time_key(grouped[cur_i][0], clock=clock)
        delta_bars = max(1, int(cur_i - prev_i))
        day_to: list[float] = []
        for j in range(count):
            cur_b = baskets_by_bar[cur_i][j]
            prev_b = baskets_by_bar[prev_i][j]
            if cur_b is None or prev_b is None:
                day_to.append(float("nan"))
            else:
                keys = set(cur_b) | set(prev_b)
                day_to.append(float(sum(abs(cur_b.get(k, 0.0) - prev_b.get(k, 0.0)) for k in keys)))
        transitions[cur_day] = (day_to, delta_bars)
    return transitions, rebal_indices, baskets_by_bar


def _nominal_schedule_step(spec, legacy_every: int) -> float:
    if spec is None:
        return float(max(1, int(legacy_every)))
    every = max(1, int(spec.every))
    unit = getattr(spec, "unit", "session")
    scale = {"bar": 1.0, "session": 1.0, "week": 5.0, "month": 21.0, "quarter": 63.0, "year": 252.0}.get(unit, 1.0)
    return float(every) * scale


def compose(
    features,
    labels,
    label_ends,
    spec,
    clock=None,
    custom=None,
    *,
    protocol=None,
    slippage=None,
    cross_section_vol=None,
    rebalance_every=None,
    rebalance_spec=None,
):
    """`custom` answers a custom method's calls for this run (raqs.custom_methods.MethodRun, through the method its spec names)."""
    count = len(features.columns)
    if spec.kind == "first":
        return features.iloc[:, 0].dropna(), []
    if spec.kind == "icir_net_cost" and protocol is None:
        raise Refusal(
            "composition_protocol_required",
            "icir_net_cost composition requires the study protocol to read fee_bps, slippage_tiers, and dynamic sell_tax_rate",
        )
    if spec.kind in {"equal", "fixed"}:
        weights = np.ones(count) if spec.kind == "equal" else np.asarray(spec.weights, dtype=float)
        if len(weights) != count or not np.isfinite(weights).all() or not np.abs(weights).sum():
            raise Refusal("composition_weights", "Provide a nonzero weight per transformed feature")
        weights = weights / np.abs(weights).sum()
        if (spec.nonnegative and weights.min() < -1e-8) or np.abs(weights).max() > spec.max_weight + 1e-8:
            raise Refusal(
                "composition_bounds", "Declared fixed/equal factor weights violate the requested bounds"
            )
        clean = features.dropna()
        return pd.Series(clean.to_numpy() @ weights, index=clean.index), [
            {
                "kind": spec.kind,
                "feature_names": list(features.columns),
                "weights": weights.tolist(),
                "normalization": "sum absolute weights equals one; feature scaling follows the declared processing",
            }
        ]
    if spec.max_weight * count < 1 - 1e-8:
        raise Refusal(
            "composition_bounds", f"A factor weight bound of {spec.max_weight:g} cannot hold {count} weights that sum to one"
        )
    ic_rows = []
    cs_vol_by_day: dict[str, float] = {}
    grouped = list(features.groupby(level="datetime", sort=True))
    for stamp, frame in grouped:
        day = time_key(stamp, clock=clock)
        lbl = labels.reindex(frame.index)
        values = [correlations(frame[col], lbl)[0] for col in frame]
        if all(v is not None for v in values):
            ic_rows.append({"date": day, "values": values})
        lbl_clean = lbl.dropna()
        if len(lbl_clean) >= 3:
            sd = float(lbl_clean.std(ddof=1))
            if np.isfinite(sd) and sd > 1e-12:
                cs_vol_by_day[day] = sd
    horizon_bars = max(1, int(getattr(protocol, "horizon", 1) or 1)) if protocol is not None else 1
    effective_rebalance_spec = (
        getattr(protocol, "rebalance_schedule", None) if protocol is not None else None
    ) or rebalance_spec
    legacy_every = max(
        1,
        int(rebalance_every if rebalance_every is not None else (horizon_bars if effective_rebalance_spec is None else 1)),
    )
    if spec.kind == "icir_net_cost":
        sched_transitions, rebal_indices, baskets_by_bar = _scheduled_two_way_turnover(
            grouped,
            rebalance_spec=effective_rebalance_spec,
            legacy_every=legacy_every,
            clock=clock,
        )
        day_to_bar_index = {time_key(stamp, clock=clock): idx for idx, (stamp, _) in enumerate(grouped)}
    else:
        sched_transitions, rebal_indices, baskets_by_bar, day_to_bar_index = {}, [], [], {}
    signal = pd.Series(np.nan, index=features.index, dtype=float)
    mature_rows = [r for r in ic_rows if label_ends.get(r["date"]) is not None]
    maturity_dates = [label_ends[r["date"]] for r in mature_rows]
    # The refits and the matured history each reads: fixed by the data and the schedule, not by the weights found, so a
    # custom method can be asked all of them at once (platform design §53).
    refits, short, fitted_at = {}, {}, -spec.refit_every
    for index, (stamp, _frame) in enumerate(grouped):
        day = time_key(stamp, clock=clock)
        if index - fitted_at >= spec.refit_every:
            cutoff = bisect_right(maturity_dates, day)
            history = mature_rows[max(0, cutoff - spec.lookback) : cutoff]
            if len(history) < spec.min_observations:
                short[index] = {"date": day, "status": "insufficient_mature_ic", "observations": len(history)}
                continue
            refits[index] = (day, history)
            fitted_at = index
    answers = {}
    if spec.kind == "custom":
        if custom is None:
            raise Refusal("custom_method_unavailable", "This run has no custom method to call")
        order = list(refits)
        found = custom([{"features": list(features.columns), "history": [{"date": r["date"], "ic": r["values"]} for r in refits[index][1]], "parameters": spec.parameters} for index in order])
        answers = dict(zip(order, found))
    traces, weights = [], None
    for index, (stamp, frame) in enumerate(grouped):
        if index in short:
            traces.append(short[index])
        elif index in refits:
            day, history = refits[index]
            samples = np.array([r["values"] for r in history])
            if spec.kind == "custom":
                found, metadata = custom_direction(answers[index], spec)
            elif spec.kind == "icir_net_cost":
                # Dynamic statutory sell_tax_rate + effective tiered slippage + two-way turnover drag
                s_tax = sell_tax_rate(protocol.sell_tax, protocol.sell_tax_bps, day)
                if slippage is not None:
                    day_codes = [str(idx[0]) for idx in frame.index]
                    slip_vals = [float(slippage(day, code)) for code in day_codes] if day_codes else [float(protocol.slippage_bps)]
                    mean_slip_bps = float(np.mean(slip_vals))
                else:
                    mean_slip_bps = float(protocol.slippage_bps)
                c_eff = (
                    float(protocol.fee_bps) + mean_slip_bps + float(protocol.execution.price_slippage_bps)
                ) / 10000.0 + 0.5 * s_tax
                hist_dates = [r["date"] for r in history]
                # Measure realized turnover strictly along scheduled rebalance transitions inside the mature window;
                # if fewer than 2 scheduled transitions occurred (e.g. monthly schedule in a short window), estimate
                # using the causal effective step so long-horizon schedules never collapse to zero or daily turnover.
                hist_transitions = [sched_transitions[d] for d in hist_dates if d in sched_transitions]
                causal_rebal_idx = [i for i in rebal_indices if i <= index]
                causal_deltas = [b - a for a, b in zip(causal_rebal_idx, causal_rebal_idx[1:]) if b > a]
                if hist_transitions:
                    to_mat = np.array([row[0] for row in hist_transitions], dtype=float)
                    mean_step_to = np.array(
                        [
                            float(np.nanmean(to_mat[:, j])) if np.any(np.isfinite(to_mat[:, j])) else 0.0
                            for j in range(count)
                        ],
                        dtype=float,
                    )
                    effective_step = float(np.mean([row[1] for row in hist_transitions]))
                else:
                    effective_step = (
                        float(np.mean(causal_deltas))
                        if causal_deltas
                        else _nominal_schedule_step(effective_rebalance_spec, legacy_every)
                    )
                    stride = max(1, int(round(effective_step)))
                    fallback_rows: list[list[float]] = []
                    for d in hist_dates:
                        bar_i = day_to_bar_index.get(d)
                        if bar_i is None or bar_i < stride:
                            continue
                        row_vals: list[float] = []
                        for j in range(count):
                            cur_b = baskets_by_bar[bar_i][j]
                            prev_b = baskets_by_bar[bar_i - stride][j]
                            if cur_b is None or prev_b is None:
                                row_vals.append(float("nan"))
                            else:
                                keys = set(cur_b) | set(prev_b)
                                row_vals.append(float(sum(abs(cur_b.get(k, 0.0) - prev_b.get(k, 0.0)) for k in keys)))
                        fallback_rows.append(row_vals)
                    if fallback_rows:
                        to_mat = np.array(fallback_rows, dtype=float)
                        mean_step_to = np.array(
                            [
                                float(np.nanmean(to_mat[:, j])) if np.any(np.isfinite(to_mat[:, j])) else 0.0
                                for j in range(count)
                            ],
                            dtype=float,
                        )
                    else:
                        mean_step_to = np.zeros(count, dtype=float)
                rebalances_per_horizon = float(horizon_bars) / max(effective_step, 1.0)
                # Dimensionally align turnover cost to the label's `horizon_bars` return period matching `cs_v`:
                # each scheduled rebalance incurs `mean_step_to` over `effective_step` bars, so turnover per
                # `horizon_bars` is `(horizon_bars / effective_step) * mean_step_to`.
                mean_horizon_to = mean_step_to * rebalances_per_horizon
                if isinstance(cross_section_vol, (int, float)) and np.isfinite(cross_section_vol) and cross_section_vol > 0:
                    cs_v = float(cross_section_vol)
                elif isinstance(cross_section_vol, dict) and day in cross_section_vol:
                    cs_v = max(float(cross_section_vol[day]), 1e-4)
                else:
                    hist_vols = [cs_vol_by_day[d] for d in hist_dates if d in cs_vol_by_day]
                    cs_v = max(float(np.mean(hist_vols)) if hist_vols else 0.015, 1e-4)
                drag = float(spec.cost_aversion) * (c_eff * mean_horizon_to) / (cs_v * float(spec.selection_breadth))
                mu_raw = samples.mean(axis=0)
                mu_net = net_ic_soft_threshold(mu_raw, drag, nonnegative=spec.nonnegative)
                try:
                    found, meta_net = icir_weights(samples, spec, mean_override=mu_net)
                    metadata = {
                        **meta_net,
                        "raw_mean_ic": mu_raw.tolist(),
                        "net_mean_ic": mu_net.tolist(),
                        "ic_turnover_drag": drag.tolist(),
                        "mean_two_way_turnover": mean_horizon_to.tolist(),
                        "mean_rebalance_turnover": mean_step_to.tolist(),
                        "horizon_bars": int(horizon_bars),
                        "rebalance_step": float(effective_step),
                        "rebalances_per_horizon": float(rebalances_per_horizon),
                        "effective_cost_rate": float(c_eff),
                        "sell_tax_rate": float(s_tax),
                        "mean_slippage_bps": float(mean_slip_bps),
                        "cross_section_vol": float(cs_v),
                    }
                except Refusal as refusal:
                    if refusal.code in {"composition_infeasible", "composition_variation"}:
                        found, metadata = None, refusal.detail
                    else:
                        raise
            else:
                found, metadata = direction(samples, spec)
            if found is None:
                if spec.no_direction_policy == "raise":
                    raise Refusal(
                        "composition_direction", f"No usable IC weighting direction in the window matured by {day}: {metadata}"
                    )
                if spec.no_direction_policy == "equal":
                    weights = np.full(count, 1 / count)
                traces.append(
                    {
                        "date": day,
                        "status": "no_direction",
                        "reason": metadata,
                        "policy": spec.no_direction_policy,
                        "mean_ic": samples.mean(axis=0).tolist(),
                        "weights": None if weights is None else weights.tolist(),
                        "observations": len(history),
                    }
                )
            else:
                weights = found
                if np.abs(weights).max() > spec.max_weight + 1e-6:
                    raise Refusal(
                        "composition_bounds", "Estimated weights exceed the declared factor weight bound"
                    )
                traces.append(
                    {
                        "date": day,
                        "status": "fitted",
                        "kind": spec.kind,
                        "feature_names": list(features.columns),
                        "weights": weights.tolist(),
                        "observations": len(history),
                        "last_signal_date": history[-1]["date"],
                        "last_mature_label_end": max(label_ends[r["date"]] for r in history),
                        **metadata,
                    }
                )
        if weights is not None:
            clean = frame.dropna()
            signal.loc[clean.index] = clean.to_numpy() @ weights
    return signal.dropna(), traces


def custom_direction(answer, spec):
    """A custom method's weights, scaled so their absolute values sum to one and held to the declared bounds."""
    weights = np.asarray(answer, dtype=float)
    weights = weights / np.abs(weights).sum()
    if spec.nonnegative and weights.min() < -1e-9:
        raise Refusal("composition_bounds", "The custom method returned a negative weight where weights are nonnegative")
    return weights, {"normalization": "absolute weights sum to one", "method": spec.method}
