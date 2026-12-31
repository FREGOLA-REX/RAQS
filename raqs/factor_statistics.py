"""Descriptive signal persistence, label groups and exposures from one granted panel."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
from scipy.stats import rankdata

from raqs.contracts import finite
from raqs.statistics import ic_summary

DIAGNOSTIC_DEFINITIONS = {
    "rank_autocorrelation": "Spearman of consecutive observed-session signals on common eligible instruments; not IC",
    "top_group_membership_turnover": "1 - intersection(previous top group, current top group) / current top group size; not filled portfolio turnover",
    "groups": "Quantile thresholds use eligible finite signals before label availability is inspected; tied scores are never split by symbol. Insufficient distinct bins remain missing.",
    "monotonicity": "Per-session Spearman correlation of group number and mature forward-label mean; overlap and selection still apply",
    "high_minus_low_label_return": "High minus low forward-label means; descriptive, unfunded, no transaction costs and no tradable short claim",
    "signal_exposures": "Signal/control correlation and industry means; not actual portfolio exposure",
}


def _rankdata_fast(arr: np.ndarray) -> np.ndarray:
    """Bit-exact average-tie ranking: O(N log N) pure-NumPy fast path when unique, scipy tie fallback."""
    n = len(arr)
    order = np.argsort(arr, kind="quicksort")
    sorted_v = arr[order]
    if n <= 1 or bool((sorted_v[1:] != sorted_v[:-1]).all()):
        ranks = np.empty(n, dtype=np.float64)
        ranks[order] = np.arange(1.0, n + 1.0, dtype=np.float64)
        return ranks
    return rankdata(arr, method="average")


def _pearson_and_spearman_np(x: np.ndarray, y: np.ndarray) -> tuple[float | None, float | None]:
    """Exact Pearson & Spearman correlation on finite 1D arrays (matches pandas corr to <= 1e-15)."""
    if len(x) < 3:
        return None, None
    if x.min() == x.max() or y.min() == y.max():
        return None, None
    xm = x - x.mean()
    ym = y - y.mean()
    denom = math.sqrt(float(np.dot(xm, xm) * np.dot(ym, ym)))
    pearson = finite(float(np.dot(xm, ym)) / denom) if denom > 0.0 else None
    rx = _rankdata_fast(x)
    ry = _rankdata_fast(y)
    rxm = rx - rx.mean()
    rym = ry - ry.mean()
    rdenom = math.sqrt(float(np.dot(rxm, rxm) * np.dot(rym, rym)))
    spearman = finite(float(np.dot(rxm, rym)) / rdenom) if rdenom > 0.0 else None
    return pearson, spearman


def _spearman_np(x: np.ndarray, y: np.ndarray) -> float | None:
    if len(x) < 3 or x.min() == x.max() or y.min() == y.max():
        return None
    rx = _rankdata_fast(x)
    ry = _rankdata_fast(y)
    rxm = rx - rx.mean()
    rym = ry - ry.mean()
    rdenom = math.sqrt(float(np.dot(rxm, rxm) * np.dot(rym, rym)))
    return finite(float(np.dot(rxm, rym)) / rdenom) if rdenom > 0.0 else None


def assign_groups_np(scores_arr: np.ndarray, count: int) -> tuple[np.ndarray, np.ndarray] | None:
    """Fast pure-NumPy equal-frequency quantile assignment matching `assign_groups` (`pd.qcut(..., duplicates='drop')`).

    Returns `(valid_positions, group_numbers_1_based)` or `None` when fewer than `count` distinct bins exist.
    """
    valid_pos = np.flatnonzero(np.isfinite(scores_arr))
    if len(valid_pos) < count:
        return None
    v = scores_arr[valid_pos]
    bins = np.quantile(v, np.linspace(0.0, 1.0, count + 1))
    ubins = np.unique(bins)
    if len(ubins) != count + 1:
        return None
    grp = np.searchsorted(ubins[1:-1], v, side="left") + 1
    if len(np.unique(grp)) != count:
        return None
    return valid_pos, grp


def assign_groups(scores, count):
    """Equal-frequency thresholds; never break equal scores using symbol identity."""
    scores = scores.replace([np.inf, -np.inf], np.nan).dropna()
    if len(scores) < count or scores.nunique() < count:
        return None
    groups = pd.qcut(scores, count, labels=False, duplicates="drop")
    if groups.nunique() != count:
        return None
    return groups.astype(int) + 1


def _summarize_groups_and_features(group_returns, feature_daily, groups_count):
    group_daily, summaries = [], []
    if group_returns:
        by_date: dict[str, dict[int, float]] = {}
        by_group_ret: dict[int, list[float]] = {}
        by_group_obs: dict[int, list[float]] = {}
        for row in group_returns:
            day = row["date"]
            gnum = int(row["group"])
            ret = row.get("mean_forward_return")
            obs = row.get("observations")
            by_date.setdefault(day, {})[gnum] = ret
            if ret is not None and math.isfinite(float(ret)):
                by_group_ret.setdefault(gnum, []).append(float(ret))
            else:
                by_group_ret.setdefault(gnum, [])
            if obs is not None and math.isfinite(float(obs)):
                by_group_obs.setdefault(gnum, []).append(float(obs))
            else:
                by_group_obs.setdefault(gnum, [])
        grp_indices = np.arange(1, groups_count + 1, dtype=np.float64)
        for day in sorted(by_date):
            gmap = by_date[day]
            complete = len(gmap) == groups_count and all(
                g in gmap and gmap[g] is not None and math.isfinite(float(gmap[g]))
                for g in range(1, groups_count + 1)
            )
            if complete:
                vals = np.array([float(gmap[g]) for g in range(1, groups_count + 1)], dtype=np.float64)
                monotonicity = (
                    _spearman_np(grp_indices, vals) if float(vals.min()) != float(vals.max()) else None
                )
                spread = finite(float(vals[-1] - vals[0]))
            else:
                monotonicity = None
                spread = None
            group_daily.append(
                {
                    "date": day,
                    "monotonicity": monotonicity,
                    "high_minus_low_label_return": spread,
                    "status": "measured" if complete else "incomplete_mature_groups",
                }
            )
        for number in sorted(by_group_ret):
            rets = by_group_ret[number]
            obs_l = by_group_obs[number]
            if rets:
                arr_r = np.asarray(rets, dtype=np.float64)
                mean_ret = finite(float(arr_r.mean()))
                pos_frac = finite(float((arr_r > 0.0).mean()))
            else:
                mean_ret = None
                pos_frac = None
            mean_obs = finite(float(np.mean(obs_l))) if obs_l else None
            summaries.append(
                {
                    "group": int(number),
                    "periods": len(rets),
                    "mean_forward_return": mean_ret,
                    "positive_fraction": pos_frac,
                    "mean_observations": mean_obs,
                }
            )
    feature_summary = []
    if feature_daily:
        by_feat: dict[str, list[dict]] = {}
        for row in feature_daily:
            by_feat.setdefault(row["feature"], []).append(row)
        for feature in sorted(by_feat):
            feature_summary.append({"feature": feature, **ic_summary(by_feat[feature])})
    return group_daily, summaries, feature_summary


def analyze_frames(
    *,
    day_slices: list[tuple[str, int, int]],
    inst_arr: list[str],
    elig_arr: np.ndarray,
    sig_arr: np.ndarray,
    attr_numeric_cols: dict[str, np.ndarray],
    industry_arr: list[str | None] | None,
    group_returns: list[dict],
    feature_daily: list[dict],
    groups_count: int,
) -> dict:
    """Direct columnar NumPy path for `diagnose()` eliminating 1.4M-row Python dict materialization."""
    stability, exposures = [], []
    # Map each instrument to a dense integer ID for O(n_day) consecutive-day matching
    unique_insts = {name: idx for idx, name in enumerate(dict.fromkeys(inst_arr))}
    inst_id_arr = np.fromiter((unique_insts[name] for name in inst_arr), dtype=np.int32, count=len(inst_arr))
    n_inst = len(unique_insts)
    prev_scores_buf = np.full(n_inst, np.nan, dtype=np.float64)
    has_prev = False
    prev_valid_ids = np.empty(0, dtype=np.int32)
    previous_top: set[int] | None = None

    num_fields_ordered = list(attr_numeric_cols.keys())

    for day, start_i, end_i in day_slices:
        e_mask = elig_arr[start_i:end_i]
        e_sig = sig_arr[start_i:end_i][e_mask]
        e_ids = inst_id_arr[start_i:end_i][e_mask]

        finite_mask = np.isfinite(e_sig)
        f_sig = e_sig[finite_mask]
        f_ids = e_ids[finite_mask]

        groups_res = None
        top: set[int] | None = None
        if len(f_sig) >= groups_count:
            groups_res = assign_groups_np(f_sig, groups_count)
            if groups_res is not None:
                v_pos, g_nums = groups_res
                top = set(f_ids[v_pos[g_nums == groups_count]].tolist())

        if has_prev and len(f_ids):
            prev_vals = prev_scores_buf[f_ids]
            common_mask = np.isfinite(prev_vals)
            common_count = int(common_mask.sum())
            autocorrelation = (
                _spearman_np(f_sig[common_mask], prev_vals[common_mask])
                if common_count >= 3
                else None
            )
        else:
            common_count = 0
            autocorrelation = None

        stability.append(
            {
                "date": day,
                "rank_autocorrelation": autocorrelation,
                "common_instruments": common_count,
                "top_group_size": len(top) if top is not None else None,
                "top_group_membership_turnover": 1 - len(top & previous_top) / len(top)
                if top and previous_top is not None
                else None,
                "group_status": "measured" if groups_res is not None else "insufficient_distinct_quantiles",
            }
        )

        # Reset only previously populated slots in prev_scores_buf
        if len(prev_valid_ids):
            prev_scores_buf[prev_valid_ids] = np.nan
        if len(f_ids):
            prev_scores_buf[f_ids] = f_sig
        prev_valid_ids = f_ids
        has_prev = True
        previous_top = top

        if int(e_mask.sum()) > 0 and len(f_sig) > 0:
            for field in num_fields_ordered:
                ctrl_slice = attr_numeric_cols[field][start_i:end_i][e_mask][finite_mask]
                if field == "market_cap":
                    valid_c = np.isfinite(ctrl_slice) & (ctrl_slice > 0.0)
                    if int(valid_c.sum()) < 3:
                        continue
                    xs = f_sig[valid_c]
                    cs = np.log(ctrl_slice[valid_c])
                else:
                    valid_c = np.isfinite(ctrl_slice)
                    if int(valid_c.sum()) < 3:
                        continue
                    xs = f_sig[valid_c]
                    cs = ctrl_slice[valid_c]
                if xs.min() == xs.max() or cs.min() == cs.max():
                    continue
                p_corr, r_corr = _pearson_and_spearman_np(xs, cs)
                exposures.append(
                    {
                        "date": day,
                        "control": "log_market_cap" if field == "market_cap" else field,
                        "observations": int(len(xs)),
                        "pearson": p_corr,
                        "rank_correlation": r_corr,
                    }
                )
            if industry_arr is not None:
                # Match original analyze(): groupby("industry") sorts unique industry labels
                sig_mean = float(f_sig.mean())
                sig_std = float(f_sig.std(ddof=0))
                ind_buckets: dict[str, list[float]] = {}
                elig_indices = np.flatnonzero(e_mask)
                fin_rel = np.flatnonzero(finite_mask)
                for rel_idx in fin_rel:
                    ind_val = industry_arr[start_i + int(elig_indices[rel_idx])]
                    if ind_val is not None:
                        ind_buckets.setdefault(ind_val, []).append(float(e_sig[rel_idx]))
                for industry in sorted(ind_buckets):
                    vals = ind_buckets[industry]
                    mean_v = float(np.mean(vals))
                    exposures.append(
                        {
                            "date": day,
                            "control": "industry",
                            "industry": industry,
                            "observations": len(vals),
                            "mean_signal": finite(mean_v),
                            "standardized_mean_signal": finite((mean_v - sig_mean) / sig_std)
                            if sig_std
                            else None,
                        }
                    )

    group_daily, summaries, feature_summary = _summarize_groups_and_features(
        group_returns, feature_daily, groups_count
    )
    return {
        "signal_stability": stability,
        "signal_exposures": exposures,
        "group_daily": group_daily,
        "group_summary": summaries,
        "feature_summary": feature_summary,
        "diagnostic_definitions": DIAGNOSTIC_DEFINITIONS,
    }


def analyze(panel, group_returns, feature_daily, groups_count):
    frame = pd.DataFrame(panel)
    stability, exposures = [], []
    previous_scores, previous_top = None, None
    for day, rows in frame.groupby("date", sort=True):
        rows = rows[rows.eligible].set_index("instrument")
        scores = rows.signal.dropna().astype(float)
        groups = assign_groups(scores, groups_count)
        top = set(groups[groups == groups_count].index) if groups is not None else None
        paired = (
            pd.concat([scores.rename("current"), previous_scores.rename("previous")], axis=1).dropna()
            if previous_scores is not None
            else pd.DataFrame()
        )
        autocorrelation = (
            finite(paired.current.corr(paired.previous, method="spearman"))
            if len(paired) >= 3 and paired.current.nunique() > 1 and paired.previous.nunique() > 1
            else None
        )
        stability.append(
            {
                "date": day,
                "rank_autocorrelation": autocorrelation,
                "common_instruments": len(paired),
                "top_group_size": len(top) if top is not None else None,
                "top_group_membership_turnover": 1 - len(top & previous_top) / len(top)
                if top and previous_top is not None
                else None,
                "group_status": "measured" if groups is not None else "insufficient_distinct_quantiles",
            }
        )
        previous_scores, previous_top = scores, top
        if not rows.empty:
            attrs = pd.DataFrame(rows.attributes.tolist(), index=rows.index)
            numerical = [
                field
                for field in attrs
                if any(
                    isinstance(value, (int, float, np.number)) and not isinstance(value, (bool, np.bool_))
                    for value in attrs[field].dropna()
                )
            ]
            for field in numerical:
                if field in attrs:
                    controls = pd.to_numeric(attrs[field], errors="coerce")
                    if field == "market_cap":
                        controls = np.log(controls.where(controls > 0))
                    values = pd.concat([scores.rename("signal"), controls.rename("control")], axis=1).dropna()
                    if len(values) >= 3 and values.signal.nunique() > 1 and values.control.nunique() > 1:
                        exposures.append(
                            {
                                "date": day,
                                "control": "log_market_cap" if field == "market_cap" else field,
                                "observations": len(values),
                                "pearson": finite(values.signal.corr(values.control)),
                                "rank_correlation": finite(
                                    values.signal.corr(values.control, method="spearman")
                                ),
                            }
                        )
            if "industry" in attrs:
                values = pd.concat([scores.rename("signal"), attrs.industry], axis=1).dropna()
                deviation = float(scores.std(ddof=0)) if len(scores) else 0
                for industry, group in values.groupby("industry"):
                    exposures.append(
                        {
                            "date": day,
                            "control": "industry",
                            "industry": industry,
                            "observations": len(group),
                            "mean_signal": finite(group.signal.mean()),
                            "standardized_mean_signal": finite(
                                (group.signal.mean() - scores.mean()) / deviation
                            )
                            if deviation
                            else None,
                        }
                    )
    group_daily, summaries, feature_summary = _summarize_groups_and_features(
        group_returns, feature_daily, groups_count
    )
    return {
        "signal_stability": stability,
        "signal_exposures": exposures,
        "group_daily": group_daily,
        "group_summary": summaries,
        "feature_summary": feature_summary,
        "diagnostic_definitions": DIAGNOSTIC_DEFINITIONS,
    }
