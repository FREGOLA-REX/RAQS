"""Shared deterministic factor processing and diagnostics; never a trading engine."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import norm, rankdata

from raqs.clock import key as time_key
from raqs.contracts import Refusal, canonical, finite
from raqs.expressions import FIELDS, compile_expression
from raqs.panel_sidecar import (
    load_panel,
    load_panel_frame,
    panel_sidecar_threshold,
    write_panel_sidecar,
)
from raqs.statistics import hac_mean
from raqs.statistics import ic_summary as summarize
from raqs.universe import POOL_COLUMNS, numerical_fields, select

__all__ = [
    "PROJECTION_TABLES",
    "correlations",
    "diagnose",
    "forward_labels",
    "horizon_diagnostics",
    "horizon_inference",
    "indexed",
    "load_panel",
    "load_panel_frame",
    "paired_ic",
    "panel_sidecar_threshold",
    "prepare",
    "project_diagnostics",
]

PROJECTION_TABLES = (
    "daily",
    "panel",
    "correlations",
    "group_returns",
    "feature_daily",
    "processing",
    "model_fits",
    "predictions",
    "composition_weights",
    "horizon_daily",
    "horizon_summary",
    "horizon_inference",
    "prediction_metrics",
    "signal_stability",
    "signal_exposures",
    "group_daily",
    "group_summary",
    "feature_summary",
)


def project_diagnostics(receipt, source_ref, input_sha256):
    from raqs.candidates import active_definition

    if not isinstance(receipt.get("factors"), dict):
        raise Refusal(
            "factor_receipt", "This historical receipt has no factor panel; run a new declared study"
        )
    return {
        **receipt["factors"],
        "horizon_inference": horizon_inference(receipt),
        "inference_definition": "Derived from each horizon's saved daily observations over the full recorded period, separately for Pearson IC and Spearman Rank IC. Finite values retain date order; missing labels are not filled. Uses the frozen HAC lag, at least horizon minus one, with the existing intercept-only pointwise 95% interval. These intervals are not simultaneous, selection-adjusted or independent validation. Empty when a historical receipt lacks saved horizon observations or its frozen lag; original horizon_summary is unchanged.",
        "source_ref": source_ref,
        "input_sha256": input_sha256,
        "dataset": receipt["dataset"],
        "source": receipt["source"],
        "attributes": receipt.get("attributes"),
        "purpose": receipt.get("purpose", "backtest"),
        "protocol": receipt["protocol"],
        "candidate": active_definition(receipt["candidate"], receipt["protocol"]),
        "versions": receipt["versions"],
        "split": receipt["split"],
        "factor_evaluation": receipt["factor_evaluation"],
    }


def horizon_inference(receipt):
    """Full-period reading of kept observations, using the same estimator as rolling and paired reads."""
    daily = (receipt.get("factors") or {}).get("horizon_daily")
    lag = ((receipt.get("protocol") or {}).get("factor_diagnostics") or {}).get("hac_lags")
    if not isinstance(daily, list) or type(lag) is not int or lag < 0:
        return []
    groups = {}
    for row in daily:
        horizon = row.get("horizon")
        if type(horizon) is not int or horizon < 1 or not isinstance(row.get("date"), str):
            raise Refusal("factor_inference", "Saved horizon observations have invalid horizon/date keys")
        groups.setdefault(horizon, []).append(row)
    result = []
    for horizon, rows in sorted(groups.items()):
        rows.sort(key=lambda row: row["date"])
        dates = [row["date"] for row in rows]
        if len(set(dates)) != len(dates):
            raise Refusal("factor_inference", "Saved horizon has duplicate observed dates")
        for measure in ("ic", "rank_ic"):
            values = [row.get(measure) for row in rows]
            values = [value for value in values if value is not None and np.isfinite(value)]
            span = max(lag, horizon - 1)
            result.append({"horizon": horizon, "measure": measure, "first": dates[0], "last": dates[-1],
                           "observed_dates": len(dates), "source_table": "/factors/horizon_daily",
                           "hac_lags": span,
                           **hac_mean(values, span)})
    return result


def indexed(pool):
    pool = pool.copy()
    pool["datetime"] = pd.to_datetime(pool.pop("date"))
    return pool.set_index(["instrument", "datetime"])


def forward_labels(frame, horizon, *, price_field: str = "open"):
    prices = frame.pivot(index="date", columns="instrument", values=price_field).sort_index()
    labels = prices.shift(-(horizon + 1)) / prices.shift(-1) - 1
    target = labels.rename_axis(index="datetime", columns="instrument").stack(future_stack=True)
    dt_vals = pd.to_datetime(target.index.get_level_values(0))
    inst_vals = target.index.get_level_values(1)
    target.index = pd.MultiIndex.from_arrays([inst_vals, dt_vals], names=["instrument", "datetime"])
    return target.rename("label")


def prepare(
    features,
    frame,
    records,
    protocol,
    candidate,
    universe_pool=None,
    custom=None,
    *,
    numerical_extra: set[str] | None = None,
):
    """The features within each day's eligible universe, put through the candidate's processing steps in order. A custom
    step is asked through `custom(method_id, call)` (raqs.custom_methods.MethodRun.ask), one day and feature at a time."""
    pool = indexed(
        universe_pool
        if universe_pool is not None
        else select(frame, records, protocol.universe, protocol.region)
    ).reindex(features.index)
    working = (
        features.astype(float).replace([np.inf, -np.inf], np.nan).where(pool.eligible.fillna(False), axis=0)
    )
    traces = []
    if not candidate.processing or not len(working):
        return working, pool, traces

    num_fields = numerical_extra if numerical_extra is not None else numerical_fields(records)
    declared = [
        compile_expression(e, FIELDS | num_fields)
        for e in (candidate.expression, *candidate.extra_features)
    ]
    col_names = list(working.columns)
    col_to_idx = {c: i for i, c in enumerate(col_names)}

    # Sort rows ONCE stably by datetime so every day is a contiguous zero-copy NumPy slice (eliminates 4,296 MultiIndex .loc writes!)
    dt_level = working.index.get_level_values("datetime")
    inst_level = working.index.get_level_values("instrument")
    ordered_pos = np.argsort(dt_level.asi8, kind="mergesort")
    n_rows = len(ordered_pos)
    mat = working.to_numpy(dtype=np.float64, copy=True)[ordered_pos]
    inst_ordered = inst_level[ordered_pos].tolist()
    dt_ordered = dt_level[ordered_pos]
    dt_ns = dt_ordered.asi8
    change_idx = np.flatnonzero(dt_ns[1:] != dt_ns[:-1]) + 1
    starts = np.r_[0, change_idx]
    ends = np.r_[change_idx, n_rows]
    day_slices = [
        (time_key(dt_ordered[s_i], frame=frame), int(s_i), int(e_i))
        for s_i, e_i in zip(starts.tolist(), ends.tolist())
    ]

    # Lazily cached reordered control columns from `pool` or PIT extended numeric columns on `frame`
    pool_col_cache: dict[str, list | np.ndarray] = {}
    frame_indexed_box: list[pd.DataFrame | None] = [None]

    def _frame_aligned() -> pd.DataFrame:
        if frame_indexed_box[0] is None:
            f_copy = frame.copy()
            f_copy["datetime"] = pd.to_datetime(f_copy["date"])
            frame_indexed_box[0] = f_copy.set_index(["instrument", "datetime"]).reindex(working.index)
        return frame_indexed_box[0]

    allowed_frame_controls = FIELDS | num_fields

    def _has_control(field_name: str) -> bool:
        return field_name in pool.columns or (
            field_name in frame.columns and field_name in allowed_frame_controls
        )

    def _pool_num(field_name: str) -> np.ndarray:
        cached = pool_col_cache.get(f"num:{field_name}")
        if cached is None:
            series = pool[field_name] if field_name in pool.columns else _frame_aligned()[field_name]
            arr = pd.to_numeric(series, errors="coerce").to_numpy(dtype=np.float64, copy=False)[ordered_pos]
            pool_col_cache[f"num:{field_name}"] = arr
            return arr
        return cached  # type: ignore[return-value]

    def _pool_raw(field_name: str) -> list:
        cached = pool_col_cache.get(f"raw:{field_name}")
        if cached is None:
            raw_vals = pool[field_name].to_numpy(copy=False)[ordered_pos].tolist()
            cleaned = [None if pd.isna(v) else v for v in raw_vals]
            pool_col_cache[f"raw:{field_name}"] = cleaned
            return cleaned
        return cached  # type: ignore[return-value]

    for index, processor in enumerate(candidate.processing):
        selected_columns = (
            {declared[i] for i in processor.features} if processor.features else set(col_names)
        )
        if not selected_columns <= set(col_names):
            raise Refusal("processing_feature", "Processing scope does not match computed features")
        if processor.kind == "neutralize" and processor.strength:
            required = {"market_cap" if f == "log_market_cap" else f for f in processor.fields}
            missing_ctrls = sorted(f for f in required if not _has_control(f))
            if missing_ctrls:
                raise Refusal(
                    "processing_fields", f"Missing historical controls: {missing_ctrls}"
                )
        if processor.kind == "industry_rank" and "industry" not in pool:
            raise Refusal("processing_fields", "Industry ranking requires historical industry labels")
        if processor.kind == "custom" and custom is None:
            raise Refusal("custom_method_missing", f"The run did not carry the custom processing method {processor.method}")

        proc_dump = processor.model_dump()
        selected_col_pairs = [(c, col_to_idx[c]) for c in col_names if c in selected_columns]
        has_ind_col = "industry" in pool.columns
        has_mcap_col = "market_cap" in pool.columns
        ind_all = _pool_raw("industry") if (processor.kind in {"custom", "industry_rank"} or (processor.kind == "neutralize" and "industry" in processor.fields)) and has_ind_col else None
        mcap_all = _pool_num("market_cap") if (processor.kind == "custom" and has_mcap_col) else None
        neut_num_cols: dict[str, np.ndarray] = {}
        if processor.kind == "neutralize" and processor.strength:
            for fld in processor.fields:
                if fld == "log_market_cap":
                    neut_num_cols[fld] = _pool_num("market_cap")
                elif fld != "industry":
                    neut_num_cols[fld] = _pool_num(fld)

        for day_str, s_i, e_i in day_slices:
            for feature, c_idx in selected_col_pairs:
                col_slice = mat[s_i:e_i, c_idx]
                valid_pos = np.flatnonzero(~np.isnan(col_slice))
                n_val = len(valid_pos)
                trace = {
                    "date": day_str,
                    "processor_index": index,
                    "processor": proc_dump,
                    "feature": feature,
                    "observations": n_val,
                }
                if not n_val:
                    traces.append({**trace, "status": "no_finite_input"})
                    continue
                vals = col_slice[valid_pos]
                if processor.kind == "custom":
                    codes_list = [inst_ordered[s_i + int(p)] for p in valid_pos]
                    inds_list = [
                        None if ind_all is None or ind_all[s_i + int(p)] is None else str(ind_all[s_i + int(p)])
                        for p in valid_pos
                    ]
                    mcaps_list = [
                        None if mcap_all is None or np.isnan(mcap_all[s_i + int(p)]) else float(mcap_all[s_i + int(p)])
                        for p in valid_pos
                    ]
                    answer = custom(processor.method, {
                        "date": day_str,
                        "feature": feature,
                        "codes": codes_list,
                        "values": vals.tolist(),
                        "industries": inds_list,
                        "market_caps": mcaps_list,
                        "parameters": processor.parameters,
                    })
                    col_slice[valid_pos] = np.array([np.nan if value is None else value for value in answer], dtype=float)
                    trace.update(method=processor.method, kept=sum(value is not None for value in answer))
                elif processor.kind == "winsorize":
                    lower, upper = np.quantile(vals, [processor.quantile, 1 - processor.quantile])
                    col_slice[valid_pos] = np.clip(vals, lower, upper)
                    trace.update(lower=float(lower), upper=float(upper))
                elif processor.kind == "mad_clip":
                    median = float(np.median(vals))
                    scale = float(np.median(np.abs(vals - median))) * 1.4826
                    if not scale:
                        trace["status"] = "zero_mad_preserves_input"
                    else:
                        lower, upper = (
                            median - processor.threshold * scale,
                            median + processor.threshold * scale,
                        )
                        col_slice[valid_pos] = np.clip(vals, lower, upper)
                        trace.update(median=median, robust_scale=scale, lower=lower, upper=upper)
                elif processor.kind == "industry_rank":
                    day_inds = [ind_all[s_i + int(p)] if ind_all is not None else None for p in valid_pos]
                    missing_count = 0
                    ind_groups: dict[object, list[int]] = {}
                    for rel_i, ind_v in enumerate(day_inds):
                        if ind_v is None:
                            col_slice[valid_pos[rel_i]] = np.nan
                            missing_count += 1
                        else:
                            ind_groups.setdefault(ind_v, []).append(rel_i)
                    for grp_indices in ind_groups.values():
                        g_arr = np.asarray(grp_indices, dtype=np.intp)
                        g_vals = vals[g_arr]
                        col_slice[valid_pos[g_arr]] = rankdata(g_vals, method="average") / len(g_vals) - 0.5
                    trace.update(
                        missing_control_rows=missing_count, industry_groups=len(ind_groups)
                    )
                elif processor.kind in {"zscore", "rank", "robust_zscore", "gaussian_rank"}:
                    from pandas.core import nanops

                    deviation = float(nanops.nanstd(vals, ddof=0))
                    if not deviation:
                        col_slice[valid_pos] = np.nan
                        trace["status"] = "constant_input"
                    elif processor.kind == "zscore":
                        mean_v = float(nanops.nanmean(vals))
                        col_slice[valid_pos] = (vals - mean_v) / deviation
                        trace.update(mean=mean_v, standard_deviation=deviation)
                    elif processor.kind == "rank":
                        col_slice[valid_pos] = rankdata(vals, method="average") / n_val - 0.5
                    elif processor.kind == "gaussian_rank":
                        col_slice[valid_pos] = norm.ppf(
                            (rankdata(vals, method="average") - 0.5) / n_val
                        )
                    else:
                        median = float(np.median(vals))
                        scale = float(np.median(np.abs(vals - median))) * 1.4826
                        col_slice[valid_pos] = (vals - median) / scale if scale else np.nan
                        trace.update(
                            median=median,
                            robust_scale=scale,
                            status="applied" if scale else "constant_robust_scale",
                        )
                elif processor.kind == "neutralize" and processor.strength:
                    valid_ctrl = np.ones(n_val, dtype=bool)
                    abs_pos = s_i + valid_pos
                    day_inds_neut = None
                    if "industry" in processor.fields:
                        day_inds_neut = [ind_all[int(p)] if ind_all is not None else None for p in abs_pos]
                        valid_ctrl &= np.fromiter((v is not None for v in day_inds_neut), dtype=bool, count=n_val)
                    for fld, arr_all in neut_num_cols.items():
                        sub_c = arr_all[abs_pos]
                        if fld == "log_market_cap":
                            valid_ctrl &= np.isfinite(sub_c) & (sub_c > 0.0)
                        else:
                            valid_ctrl &= np.isfinite(sub_c)
                    missing_c = int((~valid_ctrl).sum())
                    if missing_c:
                        col_slice[valid_pos[~valid_ctrl]] = np.nan
                    trace["missing_control_rows"] = missing_c
                    kept_pos = valid_pos[valid_ctrl]
                    kept_vals = vals[valid_ctrl]
                    if not len(kept_vals):
                        traces.append({**trace, "status": "missing_controls", "observations": 0})
                        continue
                    kept_abs = s_i + kept_pos
                    columns = ["intercept"]
                    pieces = [np.ones((len(kept_vals), 1))]
                    if "industry" in processor.fields and day_inds_neut is not None:
                        kept_inds = [day_inds_neut[int(k)] for k in np.flatnonzero(valid_ctrl)]
                        dummy = pd.get_dummies(
                            pd.Series(kept_inds), prefix="industry", drop_first=True, dtype=float
                        )
                        columns.extend(dummy.columns.tolist())
                        pieces.append(dummy.to_numpy())
                    basis = getattr(processor, "nonlinear_basis", "linear")
                    sigma_clip = float(getattr(processor, "pre_winsorize_sigma", 3.0))
                    numeric_fields = [
                        ("log_market_cap", np.log(neut_num_cols["log_market_cap"][kept_abs]))
                        if fld == "log_market_cap"
                        else (fld, neut_num_cols[fld][kept_abs])
                        for fld in processor.fields
                        if fld != "industry"
                    ]
                    if basis == "linear":
                        for fname, arr in numeric_fields:
                            columns.append(fname)
                            pieces.append(arr[:, None])
                    else:
                        from sklearn.preprocessing import SplineTransformer

                        for fname, arr in numeric_fields:
                            sd = float(np.std(arr, ddof=0))
                            if not (np.isfinite(sd) and sd > 1e-12):
                                continue
                            # Mandatory same-day cross-sectional robust pre-winsorize + standardize + [-sigma, +sigma] clip (AQR-QMS-05)
                            med = float(np.median(arr))
                            mad_scale = float(np.median(np.abs(arr - med))) * 1.4826
                            if mad_scale > 1e-12:
                                arr_clean = np.clip(arr, med - sigma_clip * mad_scale, med + sigma_clip * mad_scale)
                            else:
                                arr_clean = arr
                            sd_clean = float(np.std(arr_clean, ddof=0))
                            if not (np.isfinite(sd_clean) and sd_clean > 1e-12):
                                continue
                            z = np.clip((arr_clean - float(np.mean(arr_clean))) / sd_clean, -sigma_clip, sigma_clip)
                            if basis == "cubic_poly":
                                c1 = z
                                d1 = np.column_stack([np.ones(len(z)), c1])
                                b2, *_ = np.linalg.lstsq(d1, z**2, rcond=None)
                                c2 = z**2 - d1 @ b2
                                c2_sd = float(np.std(c2, ddof=0))
                                c2 = c2 / c2_sd if c2_sd > 1e-12 else c2
                                d2 = np.column_stack([np.ones(len(z)), c1, c2])
                                b3, *_ = np.linalg.lstsq(d2, z**3, rcond=None)
                                c3 = z**3 - d2 @ b3
                                c3_sd = float(np.std(c3, ddof=0))
                                c3 = c3 / c3_sd if c3_sd > 1e-12 else c3
                                columns.extend([f"{fname}_p1", f"{fname}_p2", f"{fname}_p3"])
                                pieces.append(np.column_stack([c1, c2, c3]))
                            else:
                                n_knots = int(getattr(processor, "spline_knots", 3))
                                uniq = int(len(np.unique(z)))
                                eff_knots = min(n_knots, max(2, uniq))
                                if eff_knots < 2:
                                    columns.append(f"{fname}_z")
                                    pieces.append(z[:, None])
                                else:
                                    transformer = SplineTransformer(
                                        n_knots=eff_knots,
                                        degree=3,
                                        knots="quantile",
                                        extrapolation="linear",
                                        include_bias=False,
                                    )
                                    sp_raw = transformer.fit_transform(z[:, None])
                                    sp_centered = sp_raw - sp_raw.mean(axis=0, keepdims=True)
                                    u_sp, s_sp, _ = np.linalg.svd(sp_centered, full_matrices=False)
                                    keep = s_sp > (1e-6 * s_sp[0]) if len(s_sp) and s_sp[0] > 1e-12 else np.zeros(0, dtype=bool)
                                    sp = u_sp[:, keep] * math.sqrt(len(z))
                                    if sp.shape[1] == 0:
                                        columns.append(f"{fname}_z")
                                        pieces.append(z[:, None])
                                    else:
                                        columns.extend([f"{fname}_sp{k}" for k in range(sp.shape[1])])
                                        pieces.append(sp)
                    design = np.column_stack(pieces)
                    coefficients, _, rank, singular = np.linalg.lstsq(design, kept_vals, rcond=None)
                    res_dof = len(kept_vals) - int(rank)
                    cond_num = (
                        float(singular[0] / singular[-1])
                        if len(singular) and singular[-1] > 1e-15
                        else float("inf")
                    )
                    trace.update(
                        observations=len(kept_vals),
                        controls=columns,
                        rank=int(rank),
                        residual_degrees=res_dof,
                        singular_values=singular.tolist(),
                        **(
                            {
                                "nonlinear_basis": basis,
                                "pre_winsorize_sigma": sigma_clip,
                                "condition_number": finite(cond_num),
                            }
                            if basis != "linear"
                            else {}
                        ),
                    )
                    min_dof = max(10, 2 * int(rank)) if basis != "linear" else 1
                    if res_dof < min_dof:
                        col_slice[kept_pos] = np.nan
                        trace["status"] = "insufficient_residual_degrees"
                    else:
                        residual = kept_vals - processor.strength * (design @ coefficients)
                        tolerance = (
                            np.finfo(float).eps * max(design.shape) * np.linalg.norm(kept_vals) * 10
                        )
                        if np.linalg.norm(residual) <= tolerance and processor.strength == 1:
                            residual[:] = np.nan
                            trace["status"] = "numerical_zero_residual"
                        col_slice[kept_pos] = residual
                        trace["coefficients"] = coefficients.tolist()
                else:
                    trace["status"] = "zero_strength_preserves_input"
                traces.append({"status": "applied", **trace})

    out_mat = np.empty_like(mat)
    out_mat[ordered_pos] = mat
    working = pd.DataFrame(out_mat, index=working.index, columns=working.columns)
    return working, pool, traces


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


def _correlations_np(x: np.ndarray, y: np.ndarray):
    """Vectorized exact Pearson & Spearman IC on 1D NumPy arrays matching `correlations()` to <= 1e-15."""
    mask = np.isfinite(x) & np.isfinite(y)
    n = int(mask.sum())
    if n < 3:
        return None, None, n, "insufficient_pairs"
    xv = x[mask]
    yv = y[mask]
    if xv.min() == xv.max() or yv.min() == yv.max():
        return None, None, n, "constant_signal_or_label"
    xm = xv - xv.mean()
    ym = yv - yv.mean()
    denom = math.sqrt(float(np.dot(xm, xm) * np.dot(ym, ym)))
    ic = finite(float(np.dot(xm, ym)) / denom) if denom > 0.0 else None
    rx = _rankdata_fast(xv)
    ry = _rankdata_fast(yv)
    rxm = rx - rx.mean()
    rym = ry - ry.mean()
    rdenom = math.sqrt(float(np.dot(rxm, rxm) * np.dot(rym, rym)))
    rank_ic = finite(float(np.dot(rxm, rym)) / rdenom) if rdenom > 0.0 else None
    return ic, rank_ic, n, "measured"


def _pairwise_feature_correlations(mat: np.ndarray, cols: list[str], pairs: dict) -> None:
    """Exact pairwise Pearson & Spearman across columns of `mat` (min_periods=3).

    Uses fast vectorized BLAS + single-pass ranking ONLY when every column shares the exact same
    non-null mask and contains no +/-inf; whenever asymmetric NaN missingness exists, computes exact
    pairwise non-null Spearman & Pearson so results agree with `DataFrame.corr(method='spearman')` to <= 1e-12.
    """
    k = mat.shape[1]
    if k <= 1 or mat.shape[0] < 3:
        return
    present = ~np.isnan(mat)
    has_nonfinite = bool(np.isinf(mat).any())
    same_mask = (not has_nonfinite) and bool(np.all(present == present[:, :1]))

    if same_mask:
        row_mask = present[:, 0]
        cnt = int(row_mask.sum())
        if cnt < 3:
            return
        sub = mat[row_mask]
        # Pearson matrix via centered dot product
        xm = sub - sub.mean(axis=0, keepdims=True)
        norms = np.sqrt(np.sum(xm * xm, axis=0))
        # Rank matrix via scipy average ranks per column
        ranks = np.empty_like(sub)
        for col_idx in range(k):
            ranks[:, col_idx] = rankdata(sub[:, col_idx], method="average")
        rm = ranks - ranks.mean(axis=0, keepdims=True)
        rnorms = np.sqrt(np.sum(rm * rm, axis=0))
        with np.errstate(divide="ignore", invalid="ignore"):
            p_mat = (xm.T @ xm) / np.outer(norms, norms)
            r_mat = (rm.T @ rm) / np.outer(rnorms, rnorms)
        for i in range(k):
            if norms[i] == 0.0 or rnorms[i] == 0.0:
                continue
            for j in range(i + 1, k):
                if norms[j] == 0.0 or rnorms[j] == 0.0:
                    continue
                c = finite(p_mat[i, j])
                r = finite(r_mat[i, j])
                if c is not None and r is not None:
                    pairs.setdefault((cols[i], cols[j]), []).append((c, r, cnt))
        return

    # Asymmetric NaN missingness (or +/-inf): exact pairwise non-null Pearson & Spearman
    for i in range(k):
        mi = present[:, i]
        for j in range(i + 1, k):
            pm = mi & present[:, j]
            cnt = int(pm.sum())
            if cnt < 3:
                continue
            xi = mat[pm, i]
            xj = mat[pm, j]
            if not (np.isfinite(xi).all() and np.isfinite(xj).all()):
                # Matches pandas: Pearson on +/-inf yields NaN -> finite(c) is None -> skipped
                continue
            if xi.min() == xi.max() or xj.min() == xj.max():
                continue
            xmi = xi - xi.mean()
            xmj = xj - xj.mean()
            denom = math.sqrt(float(np.dot(xmi, xmi) * np.dot(xmj, xmj)))
            c = finite(float(np.dot(xmi, xmj)) / denom) if denom > 0.0 else None
            if c is None:
                continue
            ri = rankdata(xi, method="average")
            rj = rankdata(xj, method="average")
            rmi = ri - ri.mean()
            rmj = rj - rj.mean()
            rdenom = math.sqrt(float(np.dot(rmi, rmi) * np.dot(rmj, rmj)))
            r = finite(float(np.dot(rmi, rmj)) / rdenom) if rdenom > 0.0 else None
            if r is not None:
                pairs.setdefault((cols[i], cols[j]), []).append((c, r, cnt))


def correlations(signal, target):
    joined = pd.concat([signal.rename("signal"), target.rename("label")], axis=1)
    joined = joined.replace([np.inf, -np.inf], np.nan).dropna()
    if len(joined) < 3:
        return None, None, len(joined), "insufficient_pairs"
    if joined.signal.nunique() < 2 or joined.label.nunique() < 2:
        return None, None, len(joined), "constant_signal_or_label"
    return (
        finite(joined.signal.corr(joined.label)),
        finite(joined.signal.corr(joined.label, method="spearman")),
        len(joined),
        "measured",
    )


def diagnose(
    features,
    signal,
    frame,
    pool,
    traces,
    start,
    end,
    horizon,
    raw_features,
    groups_count=5,
    *,
    price_field: str = "open",
    panel_dir: Path | None = None,
    price_pivot: pd.DataFrame | None = None,
):
    from raqs.factor_statistics import analyze_frames, assign_groups_np

    if price_pivot is not None:
        pp = price_pivot if price_pivot.index.is_monotonic_increasing else price_pivot.sort_index()
        prices = pp.loc[pp.index <= end]
        calendar = list(prices.index)
    else:
        frame = frame[frame.date <= end]
        calendar = sorted(frame.date.unique())
        prices = frame.pivot(index="date", columns="instrument", values=price_field).sort_index()
    label_ends = {
        day: calendar[i + horizon + 1] if i + horizon + 1 < len(calendar) else None
        for i, day in enumerate(calendar)
    }

    # Compute forward labels directly on 2D price grid (avoids 1.4M Python tuple MultiIndex construction)
    p_arr = prices.to_numpy(dtype=np.float64)
    lbl_grid = np.full_like(p_arr, np.nan)
    if horizon + 1 < len(p_arr):
        with np.errstate(divide="ignore", invalid="ignore"):
            lbl_grid[: -(horizon + 1)] = p_arr[horizon + 1 :] / p_arr[1:-horizon] - 1.0
    price_date_idx = {d: i for i, d in enumerate(prices.index)}
    price_inst_idx = {c: i for i, c in enumerate(prices.columns)}

    # Preserve exact groupby(level="datetime", sort=True) ordering: stable sort by datetime, filtered to [start, end]
    dt_level = features.index.get_level_values("datetime")
    unique_stamps = dt_level.unique()
    stamp_to_day = {stamp: time_key(stamp, frame=frame) for stamp in unique_stamps}
    kept_stamps = {stamp for stamp, day in stamp_to_day.items() if start <= day <= end}

    if len(features) and kept_stamps:
        keep_mask = dt_level.isin(kept_stamps)
        kept_pos = np.flatnonzero(keep_mask)
        kept_dt = dt_level[kept_pos]
        # Stable sort by datetime timestamp matches pandas groupby(level="datetime", sort=True)
        order = np.argsort(kept_dt.asi8, kind="mergesort")
        ordered_pos = kept_pos[order]
        feat_sub = features.iloc[ordered_pos]
    else:
        feat_sub = features.iloc[:0]

    n_rows = len(feat_sub)
    feat_cols = list(features.columns)
    raw_feat_cols = list(raw_features.columns)
    sub_index = feat_sub.index

    # Single vectorized alignment of signal, raw_features, and pool onto feat_sub.index (O(1) iloc when indices match!)
    if n_rows:
        sig_aligned = (
            signal.iloc[ordered_pos].to_numpy(dtype=np.float64, copy=False)
            if signal.index.equals(features.index)
            else signal.reindex(sub_index).to_numpy(dtype=np.float64, copy=False)
        )
        raw_aligned = (
            raw_features.iloc[ordered_pos].to_numpy(dtype=np.float64, copy=False)
            if raw_features.index.equals(features.index)
            else raw_features.reindex(sub_index).to_numpy(dtype=np.float64, copy=False)
        )
        feat_mat = feat_sub.to_numpy(dtype=np.float64, copy=False)
        pool_aligned = pool.iloc[ordered_pos] if pool.index.equals(features.index) else pool.reindex(sub_index)
    else:
        sig_aligned = np.empty(0, dtype=np.float64)
        raw_aligned = np.empty((0, len(raw_feat_cols)), dtype=np.float64)
        feat_mat = np.empty((0, len(feat_cols)), dtype=np.float64)
        pool_aligned = pool.iloc[:0]

    if n_rows:
        dt_lvl_pos = sub_index.names.index("datetime")
        inst_lvl_pos = 1 - dt_lvl_pos
        dt_levels = sub_index.levels[dt_lvl_pos]
        inst_levels = sub_index.levels[inst_lvl_pos]
        dt_codes = sub_index.codes[dt_lvl_pos]
        inst_codes = sub_index.codes[inst_lvl_pos]
        dt_day_lut = [stamp_to_day.get(s) or time_key(s, frame=frame) for s in dt_levels]
        dt_pidx_lut = np.array([price_date_idx.get(d, -1) for d in dt_day_lut], dtype=np.int32)
        inst_str_lut = [str(c) for c in inst_levels]
        inst_pidx_lut = np.array([price_inst_idx.get(c, -1) for c in inst_str_lut], dtype=np.int32)
        d_idx = dt_pidx_lut[dt_codes]
        c_idx = inst_pidx_lut[inst_codes]
        valid_lc = (d_idx >= 0) & (c_idx >= 0)
        lbl_arr = np.full(n_rows, np.nan, dtype=np.float64)
        lbl_arr[valid_lc] = lbl_grid[d_idx[valid_lc], c_idx[valid_lc]]
        day_list = [dt_day_lut[c] for c in dt_codes.tolist()]
        inst_list = [inst_str_lut[c] for c in inst_codes.tolist()]
    else:
        lbl_arr = np.empty(0, dtype=np.float64)
        day_list = []
        inst_list = []

    elig_arr = (
        pool_aligned["eligible"].fillna(False).to_numpy(dtype=bool, copy=False)
        if n_rows and "eligible" in pool_aligned.columns
        else np.zeros(n_rows, dtype=bool)
    )
    sig_clean = np.where(np.isfinite(sig_aligned), sig_aligned, np.nan)
    lbl_clean = np.where(np.isfinite(lbl_arr), lbl_arr, np.nan)

    # Identify contiguous per-day slices
    day_slices: list[tuple[str, int, int]] = []
    if n_rows:
        change_idx = np.flatnonzero(dt_codes[1:] != dt_codes[:-1]) + 1
        starts = np.r_[0, change_idx]
        ends = np.r_[change_idx, n_rows]
        for s_i, e_i in zip(starts.tolist(), ends.tolist()):
            day_slices.append((day_list[s_i], s_i, e_i))

    daily, feature_daily, groups, pairs = [], [], [], {}
    panel_maturity_daily: list[dict] = []

    for day, s_i, e_i in day_slices:
        n_day = e_i - s_i
        raw_day = feat_mat[s_i:e_i]
        sig_day = sig_aligned[s_i:e_i]
        lbl_day = lbl_arr[s_i:e_i]
        elig_day = elig_arr[s_i:e_i]

        ic, rank_ic, count, status = _correlations_np(sig_day, lbl_day)

        n_feat_cols = len(feat_cols)
        if n_feat_cols == 1:
            col0 = raw_day[:, 0]
            valid0 = col0[~np.isnan(col0)]
            n_complete = len(valid0)
            if n_complete:
                centered0 = valid0 - valid0.mean()
                sd0 = float(centered0.std(ddof=0))
                scaled0 = centered0 / sd0 if sd0 != 0.0 else centered0
                s0 = math.sqrt(float(np.dot(scaled0, scaled0)))
                singular = np.array([s0], dtype=np.float64)
                tol_r = s0 * n_complete * np.finfo(np.float64).eps
                matrix_rank = 1 if s0 > tol_r else 0
            else:
                singular = np.array([])
                matrix_rank = 0
        else:
            complete_mask = ~np.isnan(raw_day).any(axis=1)
            complete = raw_day[complete_mask]
            n_complete = len(complete)
            if n_complete:
                centered = complete - complete.mean(axis=0)
                sd = complete.std(axis=0, ddof=0)
                sd = np.where(sd == 0.0, 1.0, sd)
                scaled = centered / sd
                singular = np.linalg.svd(scaled, compute_uv=False)
                tol_r = float(singular[0]) * max(scaled.shape) * np.finfo(np.float64).eps if len(singular) else 0.0
                matrix_rank = int((singular > tol_r).sum())
            else:
                singular = np.array([])
                matrix_rank = 0
        condition = (
            finite(singular[0] / singular[-1])
            if len(singular) and singular[-1] > 0 and matrix_rank == n_feat_cols
            else None
        )
        daily.append(
            {
                "date": day,
                "ic": ic,
                "rank_ic": rank_ic,
                "label_pairs": count,
                "status": status,
                "observations": n_day,
                "eligible": int(elig_day.sum()),
                "finite_signal": int((~np.isnan(sig_day)).sum()),
                "complete_feature_rows": int(n_complete),
                "feature_rank": matrix_rank,
                "condition_number": condition,
                "singular_values": singular.tolist(),
                "collinearity": "rank_deficient" if matrix_rank < n_feat_cols else "full_rank",
            }
        )
        if n_feat_cols == 1 and np.array_equal(sig_day, raw_day[:, 0], equal_nan=True):
            feature_daily.append(
                {"date": day, "feature": feat_cols[0], "ic": ic, "rank_ic": rank_ic, "label_pairs": count, "status": status}
            )
        else:
            for col_idx, feature in enumerate(feat_cols):
                c, r, n_p, state = _correlations_np(raw_day[:, col_idx], lbl_day)
                feature_daily.append(
                    {"date": day, "feature": feature, "ic": c, "rank_ic": r, "label_pairs": n_p, "status": state}
                )
        if len(feat_cols) > 1:
            _pairwise_feature_correlations(raw_day, feat_cols, pairs)

        # Fast exact NumPy quantile groups matching assign_groups(scores, groups_count)
        grp_res = assign_groups_np(sig_day, groups_count)
        if grp_res is not None:
            g_pos, g_vals = grp_res
            g_lbls = lbl_day[g_pos]
            g_ok = np.isfinite(g_lbls)
            if g_ok.any():
                g_vals_ok = g_vals[g_ok]
                g_lbls_ok = g_lbls[g_ok]
                for grp_num in range(1, groups_count + 1):
                    gm = g_vals_ok == grp_num
                    cnt_g = int(gm.sum())
                    if cnt_g:
                        groups.append(
                            {
                                "date": day,
                                "group": grp_num,
                                "observations": cnt_g,
                                "mean_forward_return": float(g_lbls_ok[gm].mean()),
                            }
                        )

        is_mature = label_ends.get(day) is not None
        panel_maturity_daily.append(
            {
                "date": day,
                "mature": n_day if is_mature else 0,
                "immature": 0 if is_mature else n_day,
                "unknown": 0,
            }
        )

    correlations_summary = [
        {
            "left": left,
            "right": right,
            "mean_pearson": float(np.mean([r[0] for r in values])),
            "mean_rank": float(np.mean([r[1] for r in values])),
            "days": len(values),
            "paired_observations": sum(r[2] for r in values),
        }
        for (left, right), values in pairs.items()
    ]

    # Prepare columnar attribute arrays ONCE (vectorized Arrow/NumPy) for BOTH `analyze_frames()` and sidecar!
    from raqs.panel_sidecar import _infer_attr_array

    raw_av_col_names = [c for c in pool_aligned.columns if c.startswith("__av__")]
    attr_fields = [c for c in pool_aligned.columns if c not in POOL_COLUMNS and not c.startswith("__av__")]
    use_sidecar = panel_dir is not None and n_rows > panel_sidecar_threshold()

    reasons_list = (
        pool_aligned["reasons"].tolist()
        if n_rows and "reasons" in pool_aligned.columns
        else [[] for _ in range(n_rows)]
    )

    prebuilt_attrs: dict[str, tuple] | None = {} if use_sidecar else None
    attr_lists: dict[str, list] = {}
    attr_numeric_cols: dict[str, np.ndarray] = {}
    industry_arr: list[str | None] | None = None

    for field in attr_fields:
        col_s = pool_aligned[field]
        if use_sidecar and prebuilt_attrs is not None:
            pa_arr, kind = _infer_attr_array(col_s if n_rows else [])
            prebuilt_attrs[field] = (pa_arr, kind)
            if kind == "float" and n_rows:
                arr = pa_arr.to_numpy(zero_copy_only=False).astype(np.float64, copy=False)
                if np.isfinite(arr).any():
                    attr_numeric_cols[field] = arr
            if field == "industry" and n_rows:
                industry_arr = [None if v is None else str(v) for v in pa_arr.to_pylist()]
        else:
            vals = col_s.tolist() if n_rows else []
            attr_lists[field] = vals
            if n_rows and pd.api.types.is_numeric_dtype(col_s) and not pd.api.types.is_bool_dtype(col_s):
                arr = col_s.to_numpy(dtype=np.float64, copy=True)
                arr[~np.isfinite(arr)] = np.nan
                if np.isfinite(arr).any():
                    attr_numeric_cols[field] = arr
            elif n_rows:
                has_num = any(
                    isinstance(v, (int, float, np.number))
                    and not isinstance(v, (bool, np.bool_))
                    and not (isinstance(v, float) and np.isnan(v))
                    for v in vals
                )
                if has_num:
                    arr = np.full(n_rows, np.nan, dtype=np.float64)
                    for idx, v in enumerate(vals):
                        if isinstance(v, (int, float, np.number)) and not isinstance(v, (bool, np.bool_)):
                            fv = float(v)
                            if math.isfinite(fv):
                                arr[idx] = fv
                    attr_numeric_cols[field] = arr
            if field == "industry":
                industry_arr = [
                    None if (v is None or (isinstance(v, float) and np.isnan(v))) else str(v)
                    for v in vals
                ]

    stats = analyze_frames(
        day_slices=day_slices,
        inst_arr=inst_list,
        elig_arr=elig_arr,
        sig_arr=sig_clean,
        attr_numeric_cols=attr_numeric_cols,
        industry_arr=industry_arr,
        group_returns=groups,
        feature_daily=feature_daily,
        groups_count=groups_count,
    )

    if n_rows:
        dt_le_lut = [label_ends.get(d) for d in dt_day_lut]
        dt_mat_lut = np.array([le is not None for le in dt_le_lut], dtype=bool)
        label_end_list = [dt_le_lut[c] for c in dt_codes.tolist()]
        label_mature_arr = dt_mat_lut[dt_codes]
    else:
        label_end_list = []
        label_mature_arr = np.empty(0, dtype=bool)

    panel_payload: dict
    if use_sidecar:
        if raw_av_col_names:
            # Zero-allocation direct passthrough from Layer 0 pool cache!
            attr_ver_cols: dict[str, object] = {c[6:]: pool_aligned[c] for c in raw_av_col_names}
        else:
            attr_ver_list = (
                pool_aligned["attribute_versions"].tolist()
                if n_rows and "attribute_versions" in pool_aligned.columns
                else [{} for _ in range(n_rows)]
            )
            all_av_fields: set[str] = set(attr_fields)
            for av in attr_ver_list:
                if isinstance(av, dict) and len(av) > len(all_av_fields):
                    all_av_fields.update(av.keys())
            sorted_av_fields = sorted(all_av_fields)
            attr_ver_cols = {f: [None] * n_rows for f in sorted_av_fields}
            plain_pair_cache: dict[tuple[str, str], str] = {}
            complex_entry_cache: dict[int, str] = {}
            for i, av in enumerate(attr_ver_list):
                if not isinstance(av, dict) or not av:
                    continue
                for f, entry in av.items():
                    col_out = attr_ver_cols.get(f)
                    if col_out is None:
                        col_out = [None] * n_rows
                        attr_ver_cols[f] = col_out
                    if isinstance(entry, dict) and len(entry) == 2 and "effective_at" in entry and "available_at" in entry:
                        pk = (entry["effective_at"], entry["available_at"])
                        enc = plain_pair_cache.get(pk)
                        if enc is None:
                            enc = canonical(entry)
                            plain_pair_cache[pk] = enc
                        col_out[i] = enc
                    else:
                        oid = id(entry)
                        enc = complex_entry_cache.get(oid)
                        if enc is None:
                            enc = canonical(entry)
                            complex_entry_cache[oid] = enc
                        col_out[i] = enc

        reason_id_cache: dict[int, str] = {}
        reason_json_cache: dict[tuple[str, ...], str] = {}
        excl_json_list: list[str] = []
        excl_append = excl_json_list.append
        for r in reasons_list:
            if not r:
                excl_append("[]")
                continue
            rid = id(r)
            encoded = reason_id_cache.get(rid)
            if encoded is None:
                if isinstance(r, list):
                    rkey = tuple(r)
                    encoded = reason_json_cache.get(rkey)
                    if encoded is None:
                        encoded = canonical(r)
                        reason_json_cache[rkey] = encoded
                else:
                    encoded = "[]"
                reason_id_cache[rid] = encoded
            excl_append(encoded)

        sidecar_meta = write_panel_sidecar(
            dates=day_list,
            instruments=inst_list,
            eligible=elig_arr,
            signals=sig_clean,
            labels=lbl_clean,
            label_ends=label_end_list,
            label_mature=label_mature_arr,
            exclusion_reasons_json=excl_json_list,
            attr_version_columns=attr_ver_cols,
            attr_columns=attr_lists,
            prebuilt_attrs=prebuilt_attrs,
            feature_names=feat_cols,
            feat_mat=feat_mat,
            raw_feature_names=raw_feat_cols,
            raw_feat_mat=raw_aligned,
            panels_dir=panel_dir,
        )
        panel_payload = {
            **sidecar_meta,
            "panel_maturity_daily": panel_maturity_daily,
        }
    else:
        attr_ver_list = (
            pool_aligned["attribute_versions"].tolist()
            if n_rows and "attribute_versions" in pool_aligned.columns
            else [{} for _ in range(n_rows)]
        )
        # Fast inline panel assembly for normal/small datasets (exact Wave 1 row schema)
        feat_cols_py = [feat_mat[:, j].tolist() for j in range(len(feat_cols))]
        raw_cols_py = [raw_aligned[:, j].tolist() for j in range(len(raw_feat_cols))]
        sig_py = sig_clean.tolist()
        lbl_py = lbl_clean.tolist()
        elig_py = elig_arr.tolist()
        panel = []
        for i in range(n_rows):
            av = attr_ver_list[i]
            attr_ver = av if isinstance(av, dict) else {}
            attributes = {}
            for k in attr_ver:
                if k in attr_lists:
                    val = attr_lists[k][i]
                    if val is None or (isinstance(val, float) and math.isnan(val)):
                        attributes[k] = None
                    elif isinstance(val, np.generic):
                        attributes[k] = val.item()
                    else:
                        attributes[k] = val
                else:
                    attributes[k] = None
            r = reasons_list[i]
            s_val = sig_py[i]
            l_val = lbl_py[i]
            panel.append(
                {
                    "date": day_list[i],
                    "instrument": inst_list[i],
                    "eligible": bool(elig_py[i]),
                    "attribute_versions": attr_ver,
                    "attributes": attributes,
                    "exclusion_reasons": r if isinstance(r, list) else [],
                    "features": {
                        cname: (v if math.isfinite(v) else None)
                        for cname, col_py in zip(feat_cols, feat_cols_py)
                        for v in (col_py[i],)
                    },
                    "signal": s_val if math.isfinite(s_val) else None,
                    "raw_features": {
                        cname: (v if math.isfinite(v) else None)
                        for cname, col_py in zip(raw_feat_cols, raw_cols_py)
                        for v in (col_py[i],)
                    },
                    "label": l_val if math.isfinite(l_val) else None,
                    "label_end": label_end_list[i],
                    "label_mature": bool(label_mature_arr[i]),
                }
            )
        panel_payload = {
            "panel": panel,
            "panel_rows": len(panel),
            "panel_maturity_daily": panel_maturity_daily,
        }

    return {
        **stats,
        "summary": summarize(daily),
        "feature_names": list(features.columns),
        "daily": daily,
        "feature_daily": feature_daily,
        "correlations": correlations_summary,
        "group_returns": groups,
        "processing": traces,
        **panel_payload,
        "units": {
            "ic": "daily cross-sectional Pearson",
            "rank_ic": "daily cross-sectional Spearman",
            "icir": "mean daily Pearson IC / sample standard deviation; not annualized",
            "rank_icir": "mean daily RankIC / sample standard deviation; not annualized",
            "group_returns": f"{groups_count} score groups' forward-label means; not a traded net portfolio",
        },
        "limitations": [
            "Diagnostics describe the granted sample, not significance or economic improvement",
            "Eligibility uses point-in-time attributes within the supplied price universe",
            "Forward-label groups are not transaction-costed portfolios. Predictive fits, robust inference and account exposures are reported separately when actually computed",
        ],
    }


def _difference(horizon: int, measure: str, sample: str, gaps: np.ndarray, span: int) -> dict:
    """The mean of daily IC differences with a HAC t-statistic and 95% interval (`span` lags)."""
    inference = hac_mean(gaps, span)
    row = {"horizon": horizon, "measure": measure, "sample": sample, "days": len(gaps), "mean_difference": inference["mean"], "t_statistic": inference["t_statistic"], "p_value": inference["p_value"], "lower": inference["lower"], "upper": inference["upper"], "hac_lags": span}
    return row


def _common_stocks(
    first: dict,
    second: dict,
    *,
    store=None,
    first_ref: str | None = None,
    second_ref: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
) -> dict[str, dict[str, tuple]] | None:
    """Each day's IC and rank IC of both signals on the eligible stocks both scored, with the label the panels carry:
    differences that coverage cannot explain. None when the panels do not share one label (another horizon or data)."""
    cols = ["date", "instrument", "eligible", "signal", "label", "label_mature"]
    df1, _ = load_panel_frame(
        first, store=store, artifact_id=first_ref, task_id=task_id, acceptance=acceptance, columns=cols
    )
    df2, _ = load_panel_frame(
        second, store=store, artifact_id=second_ref, task_id=task_id, acceptance=acceptance, columns=cols
    )
    if df1.empty or df2.empty:
        return None

    def _valid(df: pd.DataFrame) -> pd.DataFrame:
        mature = df["label_mature"].fillna(True).astype(bool) if "label_mature" in df.columns else True
        mask = (
            df["eligible"].fillna(False).astype(bool)
            & df["signal"].notna()
            & df["label"].notna()
            & mature
        )
        sub = df.loc[mask, ["date", "instrument", "signal", "label"]].copy()
        sub["signal"] = sub["signal"].astype(float)
        sub["label"] = sub["label"].astype(float)
        return sub

    v1 = _valid(df1)
    v2 = _valid(df2)
    if v1.empty or v2.empty:
        return None
    merged = v1.merge(v2, on=["date", "instrument"], suffixes=("_1", "_2"), how="inner")
    if merged.empty:
        return None
    if bool((np.abs(merged["label_1"].to_numpy() - merged["label_2"].to_numpy()) > 1e-12).any()):
        return None
    merged = merged.sort_values(["date", "instrument"], kind="mergesort")
    dates_arr = merged["date"].tolist()
    s1 = merged["signal_1"].to_numpy(dtype=np.float64)
    s2 = merged["signal_2"].to_numpy(dtype=np.float64)
    lb = merged["label_1"].to_numpy(dtype=np.float64)

    found: dict[str, dict[str, tuple]] = {}
    n_m = len(dates_arr)
    idx = 0
    while idx < n_m:
        day = dates_arr[idx]
        end_idx = idx + 1
        while end_idx < n_m and dates_arr[end_idx] == day:
            end_idx += 1
        one = _correlations_np(s1[idx:end_idx], lb[idx:end_idx])
        two = _correlations_np(s2[idx:end_idx], lb[idx:end_idx])
        found[day] = {"ic": (one[0], two[0]), "rank_ic": (one[1], two[1])}
        idx = end_idx
    return found


def paired_ic(
    first: dict,
    second: dict,
    *,
    store=None,
    first_ref: str | None = None,
    second_ref: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
) -> list[dict]:
    """How far one signal's daily IC (and rank IC) exceeds another's: the mean difference with a HAC t-statistic and 95%
    interval, using each horizon's own HAC lags, since labels over several days overlap. Two samples: each horizon on
    the days both measured, each signal on its own stocks ("own"); and, at the label horizon the stock-level panels
    carry, each day on the stocks both signals scored ("common"), so a difference in coverage cannot pass for a
    difference in prediction. Arguments are factor diagnostics (a receipt's `factors`, or its projection)."""
    lags = {row["horizon"]: row.get("hac_lags") for row in first.get("horizon_summary", [])}
    ours = {(row["horizon"], row["date"]): row for row in first.get("horizon_daily", [])}
    theirs = {(row["horizon"], row["date"]): row for row in second.get("horizon_daily", [])}
    rows = []
    for horizon in sorted({horizon for horizon, _ in ours.keys() & theirs.keys()}):
        span = max(lags.get(horizon) or 0, horizon - 1)
        for measure in ("ic", "rank_ic"):
            days = sorted(key for key in ours.keys() & theirs.keys() if key[0] == horizon and ours[key].get(measure) is not None and theirs[key].get(measure) is not None)
            rows.append(_difference(horizon, measure, "own", np.array([ours[key][measure] - theirs[key][measure] for key in days]), span))
    horizon = (first.get("protocol") or {}).get("horizon")
    common = (
        _common_stocks(
            first,
            second,
            store=store,
            first_ref=first_ref,
            second_ref=second_ref,
            task_id=task_id,
            acceptance=acceptance,
        )
        if horizon is not None and horizon == (second.get("protocol") or {}).get("horizon")
        else None
    )
    if common:
        span = max(lags.get(horizon) or 0, horizon - 1)
        for measure in ("ic", "rank_ic"):
            pairs = [common[day][measure] for day in sorted(common) if None not in common[day][measure]]
            rows.append(_difference(horizon, measure, "common", np.array([one - two for one, two in pairs]), span))
    return rows


def horizon_diagnostics(
    signal,
    frame,
    start,
    end,
    horizons,
    hac_lags,
    *,
    price_field: str = "open",
    price_pivot: pd.DataFrame | None = None,
):
    if price_pivot is not None:
        pp = price_pivot if price_pivot.index.is_monotonic_increasing else price_pivot.sort_index()
        prices = pp.loc[pp.index <= end]
    else:
        frame = frame[frame.date <= end]
        prices = frame.pivot(index="date", columns="instrument", values=price_field).sort_index()
    cal_dates = list(prices.index)
    p_arr = prices.to_numpy(dtype=np.float64)
    n_dates, n_inst = p_arr.shape

    win_pos = [i for i, d in enumerate(cal_dates) if start <= d <= end]
    win_dates = [cal_dates[i] for i in win_pos]

    # Map signal onto (n_dates, n_inst) grid once in O(len(signal)) using MultiIndex level codes
    sig_grid = np.full((n_dates, n_inst), np.nan, dtype=np.float64)
    if len(signal):
        date_to_idx = {d: i for i, d in enumerate(cal_dates)}
        inst_to_idx = {c: i for i, c in enumerate(prices.columns)}
        if isinstance(signal.index, pd.MultiIndex):
            dt_pos = signal.index.names.index("datetime")
            inst_pos = 1 - dt_pos
            dt_lut = np.array(
                [date_to_idx.get(time_key(s, frame=frame), -1) for s in signal.index.levels[dt_pos]],
                dtype=np.int32,
            )
            inst_lut = np.array(
                [inst_to_idx.get(c, -1) for c in signal.index.levels[inst_pos]],
                dtype=np.int32,
            )
            r_idx = dt_lut[signal.index.codes[dt_pos]]
            c_idx = inst_lut[signal.index.codes[inst_pos]]
        else:
            dt_vals = signal.index.get_level_values("datetime")
            unique_stamps = dt_vals.unique()
            stamp_map = {s: date_to_idx.get(time_key(s, frame=frame), -1) for s in unique_stamps}
            r_idx = np.fromiter((stamp_map[s] for s in dt_vals), dtype=np.int32, count=len(signal))
            c_idx = np.fromiter(
                (inst_to_idx.get(c, -1) for c in signal.index.get_level_values("instrument")),
                dtype=np.int32,
                count=len(signal),
            )
        valid = (r_idx >= 0) & (c_idx >= 0)
        sig_vals = signal.to_numpy(dtype=np.float64, copy=False)
        sig_grid[r_idx[valid], c_idx[valid]] = sig_vals[valid]

    sig_win = sig_grid[win_pos] if win_pos else np.empty((0, n_inst), dtype=np.float64)
    summaries, observations = [], []
    for horizon in sorted(set(horizons)):
        lbl_full = np.full((n_dates, n_inst), np.nan, dtype=np.float64)
        if horizon + 1 < n_dates:
            with np.errstate(divide="ignore", invalid="ignore"):
                lbl_full[: -(horizon + 1)] = p_arr[horizon + 1 :] / p_arr[1:-horizon] - 1.0
        lbl_win = lbl_full[win_pos] if win_pos else np.empty((0, n_inst), dtype=np.float64)
        daily = []
        for wi, day in enumerate(win_dates):
            ic, rank_ic, count, status = _correlations_np(sig_win[wi], lbl_win[wi])
            row = {
                "date": day,
                "horizon": horizon,
                "ic": ic,
                "rank_ic": rank_ic,
                "label_pairs": count,
                "status": status,
            }
            daily.append(row)
            observations.append(row)
        summary = {
            "horizon": horizon,
            **summarize(daily),
            "hac_lags": max(hac_lags, horizon - 1),
            "ic_standard_error": None,
            "ic_t_statistic": None,
            "ic_p_value": None,
            "ic_confidence_lower": None,
            "ic_confidence_upper": None,
            "inference_status": "insufficient_hac_span",
        }
        values = np.array([r["ic"] for r in daily if r["ic"] is not None])
        inference = hac_mean(values, summary["hac_lags"])
        if inference["inference_status"] == "measured":
            summary.update(
                ic_standard_error=inference["standard_error"],
                ic_t_statistic=inference["t_statistic"],
                ic_p_value=inference["p_value"],
                ic_confidence_lower=inference["lower"],
                ic_confidence_upper=inference["upper"],
                inference_status="measured",
            )
        summaries.append(summary)
    valid = [r for r in summaries if r["ic_p_value"] is not None]
    if valid:
        from statsmodels.stats.multitest import multipletests

        adjusted = multipletests([r["ic_p_value"] for r in valid], method="holm")[1]
        for row, p in zip(valid, adjusted):
            row["ic_adjusted_p_value"] = finite(p)
    return {"horizon_summary": summaries, "horizon_daily": observations}
