"""Cross-sectional factor returns and pooled robust regressions over granted panels."""

from __future__ import annotations

from collections import Counter

import numpy as np
import pandas as pd
import statsmodels.api as sm
from scipy.stats import t as student_t
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.outliers_influence import variance_inflation_factor

from raqs.contracts import Refusal, RegressionDiagnosticSpec, finite
from raqs.statistics import sample_std


def _fast_ols_wls_hc(
    y: np.ndarray,
    x_mat: np.ndarray,
    cov_type: str,
    weights: np.ndarray | None = None,
) -> dict | None:
    """Exact NumPy SVD OLS/WLS + HC0/HC1/HC2/HC3/nonrobust + analytic VIF matching statsmodels pinv to <=1e-14.

    Returns None when edge cases (high condition number or unit leverage) warrant falling back to statsmodels.
    """
    n, p = x_mat.shape
    df_resid = n - p
    if df_resid <= 0:
        return None
    if weights is not None:
        sw = np.sqrt(weights)
        xw = x_mat * sw[:, None]
        yw = y * sw
    else:
        xw = x_mat
        yw = y
    u_mat, sv, vt_mat = np.linalg.svd(xw, full_matrices=False)
    if len(sv) < p or sv[-1] <= 0.0:
        return None
    cond = float(sv[0] / sv[-1])
    if not np.isfinite(cond) or cond > 1e10:
        return None
    inv_s = 1.0 / sv
    pinv = np.dot(np.transpose(vt_mat), np.multiply(inv_s[:, np.newaxis], np.transpose(u_mat)))
    beta = np.dot(pinv, yw)
    fitted = np.dot(xw, beta)
    resid = yw - fitted
    ssr = float(np.dot(resid, resid))
    if weights is not None:
        w_sum = float(np.sum(weights))
        y_mean = float(np.dot(weights, y)) / w_sum if w_sum > 0.0 else 0.0
        tss = float(np.dot(weights, (y - y_mean) ** 2))
    else:
        y_centered = y - float(np.mean(y))
        tss = float(np.dot(y_centered, y_centered))
    r2 = 1.0 - ssr / tss if tss > 0.0 else (1.0 if ssr == 0.0 else np.nan)
    adj_r2 = 1.0 - (1.0 - r2) * (n - 1) / df_resid if np.isfinite(r2) else np.nan
    xtx_inv = np.dot(pinv, pinv.T)
    if cov_type == "nonrobust":
        cov = (ssr / df_resid) * xtx_inv
    else:
        if cov_type == "HC0":
            scale = resid * resid
        elif cov_type == "HC1":
            scale = (n / df_resid) * (resid * resid)
        else:
            h_diag = np.einsum("ij,ik,kj->i", xw, xw, xtx_inv)
            one_minus_h = 1.0 - h_diag
            if float(np.min(one_minus_h)) <= 1e-12:
                return None
            scale = (resid * resid) / one_minus_h if cov_type == "HC2" else (resid / one_minus_h) ** 2
        cov = np.dot(pinv, scale[:, None] * pinv.T)
    diag_cov = np.diag(cov)
    if np.any(diag_cov < 0.0):
        return None
    bse = np.sqrt(diag_cov)
    with np.errstate(divide="ignore", invalid="ignore"):
        tvals = beta / bse
    pvals = 2.0 * student_t.sf(np.abs(tvals), df_resid)
    t_crit = float(student_t.ppf(0.975, df_resid))
    ci_lo = beta - t_crit * bse
    ci_hi = beta + t_crit * bse

    # Analytic VIF for each non-intercept column j >= 1 (exact identity when column 0 is constant 1.0)
    vifs = np.full(p, np.nan, dtype=np.float64)
    if p > 1:
        xc = x_mat[:, 1:] - x_mat[:, 1:].mean(axis=0, keepdims=True)
        col_ss = np.einsum("ij,ij->j", xc, xc)
        if np.all(col_ss > 0.0):
            try:
                xc_inv_diag = np.diag(np.linalg.inv(xc.T @ xc))
                vifs[1:] = xc_inv_diag * col_ss
            except np.linalg.LinAlgError:
                return None
        else:
            return None

    return {
        "r2": r2,
        "adj_r2": adj_r2,
        "cond": cond,
        "params": beta,
        "bse": bse,
        "tvals": tvals,
        "pvals": pvals,
        "ci_lo": ci_lo,
        "ci_hi": ci_hi,
        "vifs": vifs,
    }


def diagnose(data, specification, *, metadata=None, store=None, artifact_id=None, task_id=None, acceptance=False):
    from raqs.panel_sidecar import load_panel_frame

    spec = RegressionDiagnosticSpec.model_validate(specification)
    if metadata is not None and "industry" in spec.controls:
        from raqs.universe import require_pit_field

        require_pit_field(metadata, "industry", "factor regression industry controls")
    source = "raw_features" if spec.use_raw else "features"
    panel_df, panel_meta = load_panel_frame(
        data,
        store=store,
        artifact_id=artifact_id,
        task_id=task_id,
        acceptance=acceptance,
        columns=["date", "instrument", "eligible", "label"],
        include_features=not spec.use_raw,
        include_raw_features=spec.use_raw,
        include_attributes=True,
    )
    source_map = panel_meta.get(source, {})
    available = sorted(source_map.keys())
    selected = list(spec.features or available)
    if not selected or not set(selected) <= set(available):
        raise Refusal("regression_features", f"Choose available features: {available}")

    if panel_df.empty:
        frame = pd.DataFrame(columns=["date", "instrument", "target", *selected, "industry", "market_cap", "eligible"])
    else:
        attr_map = panel_meta.get("attributes", {})
        cols_dict = {
            "date": panel_df["date"],
            "instrument": panel_df["instrument"],
            "target": panel_df["label"],
            **{name: panel_df[source_map[name]] for name in selected},
            "industry": panel_df[attr_map["industry"]] if "industry" in attr_map else None,
            "market_cap": panel_df[attr_map["market_cap"]] if "market_cap" in attr_map else None,
            "eligible": panel_df["eligible"].fillna(False).astype(bool),
        }
        frame = pd.DataFrame(cols_dict)
    frame = frame[frame.eligible].copy()
    eligible_rows = len(frame)
    required = [*selected, "target"]
    if "industry" in spec.controls:
        required.append("industry")
    if "log_market_cap" in spec.controls or spec.weighting == "market_cap":
        required.append("market_cap")
        frame = frame[pd.to_numeric(frame.market_cap, errors="coerce") > 0]
    frame = frame.dropna(subset=required)
    missing_rows = eligible_rows - len(frame)
    if frame.empty:
        raise Refusal(
            "regression_samples", "No complete mature observations with the requested features and controls"
        )
    coefficients, fit_rows, vif = [], [], []
    fast_cov = spec.covariance in {"nonrobust", "HC0", "HC1", "HC2", "HC3"}
    groups = frame.groupby("date", sort=True) if spec.role == "cross_section" else [("pooled", frame)]
    for label, group in groups:
        x_cols = ["intercept", *selected]
        n_g = len(group)
        pieces = [np.ones((n_g, 1), dtype=np.float64), group[selected].to_numpy(dtype=np.float64)]
        if "industry" in spec.controls:
            dum = pd.get_dummies(group.industry, prefix="industry", drop_first=True, dtype=float)
            x_cols.extend(dum.columns.tolist())
            pieces.append(dum.to_numpy(dtype=np.float64))
        if "log_market_cap" in spec.controls:
            x_cols.append("log_market_cap")
            pieces.append(np.log(group.market_cap.to_numpy(dtype=np.float64))[:, None])
        x_mat = np.hstack(pieces)
        p_cols = len(x_cols)
        y_arr = group.target.to_numpy(dtype=np.float64)
        w_arr = None
        if spec.weighting == "market_cap":
            mc = group.market_cap.to_numpy(dtype=np.float64)
            w_arr = mc / float(np.mean(mc))

        fast_res = _fast_ols_wls_hc(y_arr, x_mat, spec.covariance, w_arr) if (fast_cov and n_g > p_cols) else None
        if fast_res is not None:
            fit_rows.append(
                {
                    "date": label,
                    "observations": n_g,
                    "parameters": p_cols,
                    "rank": p_cols,
                    "residual_degrees": n_g - p_cols,
                    "status": "fitted",
                    "r2": finite(fast_res["r2"]),
                    "adjusted_r2": finite(fast_res["adj_r2"]),
                    "condition_number": finite(fast_res["cond"]),
                    "covariance": spec.covariance,
                }
            )
            params_f = fast_res["params"]
            bse_f = fast_res["bse"]
            tvals_f = fast_res["tvals"]
            pvals_f = fast_res["pvals"]
            ci_lo_f = fast_res["ci_lo"]
            ci_hi_f = fast_res["ci_hi"]
            vifs_f = fast_res["vifs"]
            for idx_c, name in enumerate(x_cols):
                coefficients.append(
                    {
                        "date": label,
                        "feature": name,
                        "coefficient": finite(params_f[idx_c]),
                        "standard_error": finite(bse_f[idx_c]),
                        "t_statistic": finite(tvals_f[idx_c]),
                        "p_value": finite(pvals_f[idx_c]),
                        "confidence_lower": finite(ci_lo_f[idx_c]),
                        "confidence_upper": finite(ci_hi_f[idx_c]),
                        "observations": n_g,
                    }
                )
                if name != "intercept":
                    val_v = float(vifs_f[idx_c])
                    vif.append(
                        {
                            "date": label,
                            "feature": name,
                            "vif": finite(val_v),
                            "status": "measured" if np.isfinite(val_v) else "nonfinite",
                        }
                    )
            continue

        x = pd.DataFrame(x_mat, index=group.index, columns=x_cols)
        rank = int(np.linalg.matrix_rank(x_mat))
        state = {
            "date": label,
            "observations": n_g,
            "parameters": p_cols,
            "rank": rank,
            "residual_degrees": n_g - rank,
        }
        if n_g <= p_cols or rank < p_cols:
            fit_rows.append(
                {**state, "status": "insufficient_degrees" if n_g <= p_cols else "rank_deficient"}
            )
            continue
        model = (
            sm.WLS(
                group.target.astype(float),
                x,
                weights=w_arr,
            )
            if spec.weighting == "market_cap"
            else sm.OLS(group.target.astype(float), x)
        )
        covariance = spec.covariance
        options = {}
        if covariance.startswith("cluster"):
            dates = pd.factorize(group.date)[0]
            instruments = pd.factorize(group.instrument)[0]
            cluster = (
                np.column_stack([dates, instruments])
                if covariance == "cluster_two_way"
                else dates
                if covariance == "cluster_date"
                else instruments
            )
            counts = {"dates": int(len(set(dates))), "instruments": int(len(set(instruments)))}
            if (covariance != "cluster_instrument" and counts["dates"] < 2) or (
                covariance != "cluster_date" and counts["instruments"] < 2
            ):
                raise Refusal(
                    "regression_clusters",
                    "Cluster covariance needs at least two observed clusters on each requested axis",
                )
            options = {"cov_kwds": {"groups": cluster, "use_correction": True}}
            covariance = "cluster"
            state["clusters"] = counts
        result = model.fit(cov_type=covariance, use_t=True, **options)
        fit_rows.append(
            {
                **state,
                "status": "fitted",
                "r2": finite(result.rsquared),
                "adjusted_r2": finite(result.rsquared_adj),
                "condition_number": finite(result.condition_number),
                "covariance": spec.covariance,
            }
        )
        intervals = result.conf_int(alpha=0.05)
        for name in x:
            coefficients.append(
                {
                    "date": label,
                    "feature": name,
                    "coefficient": finite(result.params[name]),
                    "standard_error": finite(result.bse[name]),
                    "t_statistic": finite(result.tvalues[name]),
                    "p_value": finite(result.pvalues[name]),
                    "confidence_lower": finite(intervals.loc[name, 0]),
                    "confidence_upper": finite(intervals.loc[name, 1]),
                    "observations": len(x),
                }
            )
        for index, name in enumerate(x.columns):
            if name != "intercept":
                value = variance_inflation_factor(x_mat, index)
                vif.append(
                    {
                        "date": label,
                        "feature": name,
                        "vif": finite(value),
                        "status": "measured" if np.isfinite(value) else "nonfinite",
                    }
                )
    summary = []
    if spec.role == "cross_section":
        for feature in selected:
            series = [
                row["coefficient"]
                for row in coefficients
                if row["feature"] == feature and row["coefficient"] is not None
            ]
            lags = max(spec.hac_lags, data["protocol"]["horizon"] - 1)
            if not series:
                continue
            row = {
                "feature": feature,
                "mean_coefficient": float(np.mean(series)),
                "periods": len(series),
                "hac_lags": lags,
                "standard_error": None,
                "t_statistic": None,
                "p_value": None,
                "confidence_lower": None,
                "confidence_upper": None,
                "status": "insufficient_hac_span",
            }
            if len(series) >= max(3, lags + 2) and sample_std(series):
                result = sm.OLS(np.array(series), np.ones((len(series), 1))).fit(
                    cov_type="HAC", cov_kwds={"maxlags": lags}, use_t=True
                )
                intervals = result.conf_int(alpha=0.05)
                row.update(
                    standard_error=finite(result.bse[0]),
                    t_statistic=finite(result.tvalues[0]),
                    p_value=finite(result.pvalues[0]),
                    confidence_lower=finite(intervals[0, 0]),
                    confidence_upper=finite(intervals[0, 1]),
                    status="measured",
                )
            summary.append(row)
    else:
        summary = [
            {
                **row,
                "mean_coefficient": row["coefficient"],
                "periods": len(frame.date.unique()),
                "status": "measured",
            }
            for row in coefficients
            if row["feature"] in selected
        ]
    valid = [row for row in summary if row["p_value"] is not None]
    if valid and spec.multiple_testing != "none":
        adjusted = multipletests([row["p_value"] for row in valid], method=spec.multiple_testing)[1]
        for row, value in zip(valid, adjusted):
            row["adjusted_p_value"] = finite(value)
    return {
        "analysis_version": "factor-regression-v1",
        "specification": spec.model_dump(),
        "summary": summary,
        "coefficients": coefficients,
        "fits": fit_rows,
        "vif": vif,
        "status_counts": dict(Counter(row["status"] for row in fit_rows)),
        "observations": len(frame),
        "excluded_missing_rows": missing_rows,
        "definitions": {
            "dependent_variable": data["factor_evaluation"]["label"],
            "cross_section": "Daily future-return regression; Fama-MacBeth coefficient means use HAC, not pooled row-independent errors",
            "pooled": "Stacked complete observations with the requested robust/cluster covariance",
            "multiple_testing": "Adjustment family consists of the selected feature-summary hypotheses in this analysis",
        },
        "limitations": [
            "Ex-post association on granted mature labels; not a causal or economic-gain certificate.",
            "Few dates or clusters limit inference even when a numerical estimate exists.",
            "Rank-deficient and underdetermined fits do not produce identifiable coefficient inference.",
            "Coefficients refer to the actual transformed feature basis; changing rolling loadings changes that interpretation.",
            "Costed factor portfolios and strategy alpha/beta attribution are separate analyses.",
        ],
    }
