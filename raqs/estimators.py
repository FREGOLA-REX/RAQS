"""Supported statistical estimators and explicit constrained losses; no workflow state."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
from sklearn.base import BaseEstimator, RegressorMixin, TransformerMixin
from sklearn.cross_decomposition import PLSRegression
from sklearn.ensemble import HistGradientBoostingRegressor, RandomForestRegressor
from sklearn.linear_model import (
    ElasticNet,
    HuberRegressor,
    Lasso,
    LinearRegression,
    MultiTaskElasticNet,
    QuantileRegressor,
    Ridge,
)
from sklearn.multioutput import MultiOutputRegressor
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from raqs.contracts import Refusal


class ConstrainedRegression(RegressorMixin, BaseEstimator):
    def __init__(self, specification):
        self.specification = specification

    def fit(self, x, y, sample_weight=None):
        import cvxpy as cp

        spec = self.specification
        x = np.asarray(x, dtype=float)
        y = np.asarray(y)
        if y.ndim == 1:
            y = y[:, None]
        coefficients, intercept = cp.Variable((x.shape[1], y.shape[1])), cp.Variable(y.shape[1])
        residual = y - x @ coefficients - intercept
        weights = np.ones(len(x)) if sample_weight is None else sample_weight
        weights = np.asarray(weights) / np.sum(weights)
        loss = spec.effective_loss
        if loss == "squared_error":
            errors = cp.square(residual)
        elif loss == "absolute_error":
            errors = cp.abs(residual)
        elif loss == "huber":
            errors = cp.huber(residual, M=spec.huber_delta)
        else:
            errors = cp.maximum(spec.quantile * residual, (spec.quantile - 1) * residual)
        penalty = spec.alpha * (
            spec.l1_ratio * cp.norm1(coefficients) + (1 - spec.l1_ratio) * cp.sum_squares(coefficients)
        )
        constraints = []
        if spec.positive:
            constraints.append(coefficients >= 0)
        if spec.coefficient_min is not None:
            constraints.append(coefficients >= spec.coefficient_min)
        if spec.coefficient_max is not None:
            constraints.append(coefficients <= spec.coefficient_max)
        if spec.coefficient_sum is not None:
            constraints.append(cp.sum(coefficients, axis=0) == spec.coefficient_sum)
        problem = cp.Problem(
            cp.Minimize(cp.sum(cp.multiply(weights[:, None], errors)) + penalty), constraints
        )
        try:
            problem.solve(solver="CLARABEL", max_iter=spec.max_iter, canon_backend=cp.SCIPY_CANON_BACKEND)
        except cp.error.SolverError as error:
            raise Refusal("regression_solver", str(error)) from error
        if problem.status != "optimal" or coefficients.value is None:
            raise Refusal("regression_solver", f"Constrained regression: {problem.status}")
        self.coef_ = coefficients.value.T
        self.intercept_ = intercept.value
        self.solver_status_ = problem.status
        self.objective_value_ = float(problem.value)
        return self

    def predict(self, x):
        return np.asarray(x, dtype=float) @ self.coef_.T + self.intercept_


class GroupedLGBMRanker(RegressorMixin, BaseEstimator):
    """Cross-sectional LightGBM LambdaRank / XE_NDCG ranker grouped strictly by observation date."""

    def __init__(self, specification):
        self.specification = specification

    def fit(self, x, y, sample_weight=None):
        try:
            from lightgbm import LGBMRanker
        except (ImportError, OSError) as error:
            raise Refusal(
                "model_dependency",
                "LightGBM needs its native OpenMP library; on macOS install libomp with Homebrew. The requested estimator was not replaced with another algorithm",
            ) from error

        spec = self.specification
        if not isinstance(x, pd.DataFrame) or not isinstance(x.index, pd.MultiIndex):
            raise Refusal("ranking_groups", "Cross-sectional ranking requires MultiIndex (instrument, datetime) rows")
        y_arr = np.asarray(y, dtype=float).reshape(-1)
        dt_vals = x.index.get_level_values("datetime")
        order = np.argsort(dt_vals.to_numpy(), kind="stable")
        x_ord = x.iloc[order]
        y_ord = y_arr[order]
        dt_ord = dt_vals.to_numpy()[order]
        w_ord = None if sample_weight is None else np.asarray(sample_weight, dtype=float)[order]

        bins = int(spec.rank_bins)
        kept_rows: list[int] = []
        rel_labels: list[int] = []
        groups: list[int] = []
        unique_days, start_idx = np.unique(dt_ord, return_index=True)
        spans = list(zip(start_idx, [*start_idx[1:], len(dt_ord)]))
        for lo, hi in spans:
            sub_y = y_ord[lo:hi]
            finite_mask = np.isfinite(sub_y)
            if int(finite_mask.sum()) < 2:
                continue
            valid_pos = np.arange(lo, hi)[finite_mask]
            vals = sub_y[finite_mask]
            if float(np.std(vals)) <= 1e-12:
                continue
            ranks = pd.Series(vals).rank(method="average", pct=True).to_numpy(dtype=float)
            grades = np.clip(np.floor(ranks * bins).astype(int), 0, bins - 1)
            if len(np.unique(grades)) < 2:
                continue
            kept_rows.extend(valid_pos.tolist())
            rel_labels.extend(grades.tolist())
            groups.append(len(valid_pos))

        if not groups or len(kept_rows) < 4:
            raise Refusal("ranking_groups", "Insufficient non-degenerate cross-sectional date groups for LightGBM ranker")

        x_fit = x_ord.iloc[kept_rows]
        y_fit = np.asarray(rel_labels, dtype=int)
        objective = "lambdarank" if spec.effective_loss == "lambdarank" else "rank_xendcg"
        ranker = LGBMRanker(
            objective=objective,
            n_estimators=spec.n_estimators,
            max_depth=spec.max_depth or -1,
            num_leaves=spec.num_leaves,
            min_child_samples=min(spec.min_samples_leaf, max(2, len(kept_rows) // 4)),
            learning_rate=spec.learning_rate,
            colsample_bytree=spec.feature_fraction,
            subsample=spec.bagging_fraction,
            subsample_freq=spec.bagging_frequency,
            reg_lambda=spec.alpha,
            reg_alpha=spec.l1_penalty,
            random_state=spec.random_state,
            n_jobs=1,
            verbosity=-1,
            deterministic=True,
        )
        fit_kwargs: dict = {"group": groups}
        if w_ord is not None:
            # LightGBM LGBMRanker takes per-row sample_weight matching len(x_fit), preserving within-day cross-sectional weights.
            row_weights = np.asarray(w_ord[kept_rows], dtype=float)
            if not np.isfinite(row_weights).all() or (row_weights < 0).any():
                raise Refusal("regression_weighting", "Expected finite nonnegative sample weights for ranker")
            fit_kwargs["sample_weight"] = row_weights
        ranker.fit(x_fit, y_fit, **fit_kwargs)
        self.ranker_ = ranker
        self.feature_importances_ = ranker.feature_importances_
        self.n_groups_ = len(groups)
        return self

    def predict(self, x):
        return np.asarray(self.ranker_.predict(x), dtype=float)


class LinearRankICEstimator(RegressorMixin, BaseEstimator):
    """Deterministic pure-CPU L-BFGS-B cross-sectional Cosine-IC or ListNet linear ranker."""

    def __init__(self, specification):
        self.specification = specification

    def fit(self, x, y, sample_weight=None):
        from scipy.optimize import minimize

        spec = self.specification
        loss_kind = spec.effective_loss
        x_arr = np.asarray(x, dtype=float)
        y_arr = np.asarray(y, dtype=float).reshape(-1)
        p = x_arr.shape[1]
        if isinstance(x, pd.DataFrame) and isinstance(x.index, pd.MultiIndex):
            dt_vals = x.index.get_level_values("datetime").to_numpy()
        else:
            dt_vals = np.zeros(len(x_arr), dtype=int)
        w_row = None if sample_weight is None else np.asarray(sample_weight, dtype=float)

        order = np.argsort(dt_vals, kind="stable")
        _, starts = np.unique(dt_vals[order], return_index=True)
        spans = list(zip(starts, [*starts[1:], len(order)]))

        groups: list[tuple[np.ndarray, np.ndarray, np.ndarray, float]] = []
        for lo, hi in spans:
            idx = order[lo:hi]
            xg = x_arr[idx]
            yg = y_arr[idx]
            ok = np.isfinite(yg) & np.all(np.isfinite(xg), axis=1)
            if int(ok.sum()) < 3:
                continue
            xg, yg = xg[ok], yg[ok]
            if w_row is not None:
                wg = np.asarray(w_row[idx[ok]], dtype=float)
                if not np.isfinite(wg).all() or (wg < 0).any():
                    raise Refusal("regression_weighting", "Expected finite nonnegative sample weights")
                w_sum = float(np.sum(wg))
                if w_sum <= 1e-12:
                    continue
                w_norm = wg / w_sum
                day_w = float(np.mean(wg))
            else:
                w_norm = np.full(len(yg), 1.0 / len(yg), dtype=float)
                day_w = 1.0
            y_mean = float(w_norm @ yg)
            yc = yg - y_mean
            y_var = float(w_norm @ (yc**2))
            if y_var <= 1e-24:
                continue
            y_std = math.sqrt(y_var)
            x_mean = w_norm @ xg
            xc = xg - x_mean[None, :]
            if loss_kind == "cosine_ic":
                # Weighted cross-sectional Cosine-IC: preserves per-asset weights (e.g. market_cap) AND day decay weights.
                sw_sqrt = np.sqrt(w_norm)
                xw = xc * sw_sqrt[:, None]
                yw = yc * sw_sqrt
                yn = float(np.linalg.norm(yw))
                if yn <= 1e-12:
                    continue
                target_g = yw / yn
                groups.append((xw, target_g, w_norm, day_w))
            else:
                z_y = yc / y_std
                z_y = np.clip(z_y - float(np.max(z_y)), -30.0, 0.0)
                ez = w_norm * np.exp(z_y)
                ez_sum = float(ez.sum())
                if ez_sum <= 1e-15:
                    continue
                target_g = ez / ez_sum
                groups.append((xc, target_g, w_norm, day_w))

        if not groups:
            self.coef_ = np.zeros(p, dtype=float)
            self.intercept_ = 0.0
            self.n_iter_ = 0
            self.objective_value_ = 0.0
            return self

        total_w = sum(gw for _, _, _, gw in groups)
        alpha = float(spec.alpha)
        eps = 1e-4

        def obj_and_grad(w_vec: np.ndarray) -> tuple[float, np.ndarray]:
            total_loss = 0.0
            grad = np.zeros(p, dtype=float)
            for xc, tg, w_norm, gw in groups:
                sw = gw / total_w
                s = xc @ w_vec
                if loss_kind == "cosine_ic":
                    norm_sq = float(s @ s) + eps
                    denom = math.sqrt(norm_sq)
                    dot = float(tg @ s)
                    total_loss += sw * (-dot / denom)
                    grad += sw * (-(xc.T @ tg) / denom + (dot / (denom * norm_sq)) * (xc.T @ s))
                else:
                    sm = s - float(np.max(s))
                    es = w_norm * np.exp(np.clip(sm, -40.0, 0.0))
                    es_sum = max(float(es.sum()), 1e-15)
                    q = es / es_sum
                    total_loss += sw * float(-np.sum(tg * np.log(np.maximum(q, 1e-15))))
                    grad += sw * (xc.T @ (q - tg))
            total_loss += 0.5 * alpha * float(w_vec @ w_vec)
            grad += alpha * w_vec
            return float(total_loss), grad

        # Deterministic warm start along weighted cross-sectional covariance direction
        init = np.zeros(p, dtype=float)
        for xc, tg, _wn, gw in groups:
            init += (gw / total_w) * (xc.T @ tg)
        init_n = float(np.linalg.norm(init))
        w0 = (init / init_n) if init_n > 1e-12 else np.zeros(p, dtype=float)

        res = minimize(
            obj_and_grad,
            w0,
            method="L-BFGS-B",
            jac=True,
            options={"maxiter": int(spec.max_iter), "ftol": 1e-11, "gtol": 1e-8},
        )
        self.coef_ = np.asarray(res.x, dtype=float)
        self.intercept_ = 0.0
        self.n_iter_ = int(res.nit)
        self.objective_value_ = float(res.fun)
        self.solver_status_ = "optimal" if res.success else str(res.message)
        return self

    def predict(self, x):
        return np.asarray(x, dtype=float) @ self.coef_


class DirectSharpeLinearEstimator(RegressorMixin, BaseEstimator):
    """Deterministic pure-CPU L-BFGS-B turnover-penalized direct Sharpe linear policy (Moody & Saffell 2001)."""

    def __init__(self, specification):
        self.specification = specification

    def fit(self, x, y, sample_weight=None):
        from scipy.optimize import minimize

        spec = self.specification
        x_arr = np.asarray(x, dtype=float)
        y_arr = np.asarray(y, dtype=float).reshape(-1)
        p = x_arr.shape[1]
        if not (isinstance(x, pd.DataFrame) and isinstance(x.index, pd.MultiIndex)):
            raise Refusal("direct_sharpe_groups", "direct_sharpe_linear requires MultiIndex (instrument, datetime) rows")
        inst_vals = x.index.get_level_values("instrument").astype(str).to_numpy()
        dt_vals = x.index.get_level_values("datetime").to_numpy()
        w_row = None if sample_weight is None else np.asarray(sample_weight, dtype=float)

        unique_insts = sorted(set(inst_vals.tolist()))
        inst_to_col = {code: idx for idx, code in enumerate(unique_insts)}
        m_assets = len(unique_insts)

        order = np.argsort(dt_vals, kind="stable")
        _, starts = np.unique(dt_vals[order], return_index=True)
        spans = list(zip(starts, [*starts[1:], len(order)]))

        days: list[tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, float]] = []
        for lo, hi in spans:
            idx = order[lo:hi]
            xg = x_arr[idx]
            yg = y_arr[idx]
            ok = np.isfinite(yg) & np.all(np.isfinite(xg), axis=1)
            if int(ok.sum()) < 2:
                continue
            xg = xg[ok]
            yg = yg[ok]
            if w_row is not None:
                wg = np.asarray(w_row[idx[ok]], dtype=float)
                if not np.isfinite(wg).all() or (wg < 0).any():
                    raise Refusal("regression_weighting", "Expected finite nonnegative sample weights")
                w_sum = float(np.sum(wg))
                if w_sum <= 1e-12:
                    continue
                w_norm = wg / w_sum
                day_w = float(np.mean(wg))
            else:
                w_norm = np.full(len(yg), 1.0 / len(yg), dtype=float)
                day_w = 1.0
            xc = xg - (w_norm @ xg)[None, :]
            cols = np.array([inst_to_col[c] for c in inst_vals[idx[ok]]], dtype=int)
            days.append((xc, yg, cols, w_norm, day_w))

        if len(days) < 4:
            self.coef_ = np.zeros(p, dtype=float)
            self.intercept_ = 0.0
            self.n_iter_ = 0
            self.objective_value_ = 0.0
            return self

        n_days = len(days)
        raw_day_w = np.array([dw for _, _, _, _, dw in days], dtype=float)
        omega = raw_day_w / float(np.sum(raw_day_w))
        c_to = float(spec.turnover_cost_bps) / 10000.0
        alpha = float(spec.alpha)
        delta_to = 1e-4
        eps_var = 1e-8

        def obj_and_grad(w_vec: np.ndarray) -> tuple[float, np.ndarray]:
            u_full = np.zeros((n_days, m_assets), dtype=float)
            du_dw_list: list[np.ndarray] = []
            net_r = np.zeros(n_days, dtype=float)
            dR_dw = np.zeros((n_days, p), dtype=float)

            for t, (xc, yg, cols, w_norm, _dw) in enumerate(days):
                s = np.clip(xc @ w_vec, -20.0, 20.0)
                th = np.tanh(s)
                # Cross-sectional position sizing respects normalized per-asset weights (1/N when uniform).
                u_t = w_norm * th
                u_full[t, cols] = u_t
                sech2 = w_norm * (1.0 - th**2)
                du_dw_t = sech2[:, None] * xc
                du_dw_list.append(du_dw_t)
                gross = float(u_t @ yg)
                d_gross = yg @ du_dw_t
                if t == 0 or c_to <= 0.0:
                    net_r[t] = gross
                    dR_dw[t] = d_gross
                else:
                    diff = u_full[t] - u_full[t - 1]
                    sq = np.sqrt(diff**2 + delta_to**2)
                    to_t = float(np.sum(sq - delta_to))
                    net_r[t] = gross - c_to * to_t
                    g_diff = diff / sq
                    d_to = g_diff[cols] @ du_dw_t - g_diff[days[t - 1][2]] @ du_dw_list[t - 1]
                    dR_dw[t] = d_gross - c_to * d_to

            mu_r = float(omega @ net_r)
            rc = net_r - mu_r
            var_r = float(omega @ (rc**2)) + eps_var
            sd_r = math.sqrt(var_r)
            sr = mu_r / sd_r

            # d(-sr)/dR_t = omega_t * (-(1/sd_r) + (mu_r / sd_r^3) * (R_t - mu_r))
            dneg_sr_dR = omega * ((-1.0 / sd_r) + (mu_r / (sd_r * var_r)) * rc)
            grad = dneg_sr_dR @ dR_dw + alpha * w_vec
            loss = -sr + 0.5 * alpha * float(w_vec @ w_vec)
            return float(loss), grad

        # Deterministic warm start from weighted factor-return covariance
        init = np.zeros(p, dtype=float)
        for t, (xc, yg, _cols, w_norm, _dw) in enumerate(days):
            init += omega[t] * (xc.T @ (w_norm * yg))
        init_n = float(np.linalg.norm(init))
        w0 = (0.5 * init / init_n) if init_n > 1e-12 else np.zeros(p, dtype=float)

        res = minimize(
            obj_and_grad,
            w0,
            method="L-BFGS-B",
            jac=True,
            options={"maxiter": int(spec.max_iter), "ftol": 1e-11, "gtol": 1e-8},
        )
        self.coef_ = np.asarray(res.x, dtype=float)
        self.intercept_ = 0.0
        self.n_iter_ = int(res.nit)
        self.objective_value_ = float(res.fun)
        self.solver_status_ = "optimal" if res.success else str(res.message)
        return self

    def predict(self, x):
        return np.asarray(x, dtype=float) @ self.coef_


class SafeFeatureNames(TransformerMixin, BaseEstimator):
    def fit(self, x, y=None):
        self.original = list(x.columns)
        self.aliases = [f"feature_{i}" for i in range(len(self.original))]
        return self

    def transform(self, x):
        if list(x.columns) != self.original:
            raise Refusal("model_feature_order", "Predict with the original fitted feature names and order")
        return pd.DataFrame(x.to_numpy(), index=x.index, columns=self.aliases)


def estimator(spec, outputs, feature_count):
    algorithm = spec.algorithm
    loss = spec.effective_loss
    if algorithm == "ols":
        model = LinearRegression(positive=spec.positive)
    elif algorithm == "ridge":
        model = Ridge(alpha=spec.alpha, positive=spec.positive)
    elif algorithm == "lasso":
        model = Lasso(alpha=spec.alpha, positive=spec.positive, max_iter=spec.max_iter)
    elif algorithm == "elastic_net":
        model = ElasticNet(
            alpha=spec.alpha, l1_ratio=spec.l1_ratio, positive=spec.positive, max_iter=spec.max_iter
        )
    elif algorithm == "multi_task_elastic_net":
        if outputs < 2:
            raise Refusal("regression_targets", "MultiTaskElasticNet needs multiple declared target horizons")
        model = MultiTaskElasticNet(alpha=spec.alpha, l1_ratio=spec.l1_ratio, max_iter=spec.max_iter)
    elif algorithm == "huber":
        model = HuberRegressor(alpha=spec.alpha, epsilon=spec.huber_epsilon, max_iter=spec.max_iter)
    elif algorithm == "quantile":
        model = QuantileRegressor(
            quantile=spec.quantile,
            alpha=spec.alpha,
            solver="highs",
            solver_options={"maxiter": spec.max_iter},
        )
    elif algorithm == "constrained":
        model = ConstrainedRegression(spec)
    elif algorithm == "random_forest":
        model = RandomForestRegressor(
            n_estimators=spec.n_estimators,
            criterion=loss,
            max_depth=spec.max_depth,
            min_samples_leaf=spec.min_samples_leaf,
            random_state=spec.random_state,
            n_jobs=1,
        )
    elif algorithm == "gradient_boosting":
        model = HistGradientBoostingRegressor(
            loss=loss,
            quantile=spec.quantile if loss == "quantile" else None,
            max_iter=spec.n_estimators,
            max_depth=spec.max_depth,
            min_samples_leaf=spec.min_samples_leaf,
            learning_rate=spec.learning_rate,
            random_state=spec.random_state,
            early_stopping=False,
        )
    elif algorithm == "lightgbm":
        if loss in {"lambdarank", "xendcg"}:
            model = GroupedLGBMRanker(spec)
        else:
            try:
                from lightgbm import LGBMRegressor
            except (ImportError, OSError) as error:
                raise Refusal(
                    "model_dependency",
                    "LightGBM needs its native OpenMP library; on macOS install libomp with Homebrew. The requested estimator was not replaced with another algorithm",
                ) from error

            objective = {
                "squared_error": "regression",
                "absolute_error": "regression_l1",
                "huber": "huber",
                "quantile": "quantile",
            }[loss]
            model = LGBMRegressor(
                objective=objective,
                n_estimators=spec.n_estimators,
                max_depth=spec.max_depth or -1,
                num_leaves=spec.num_leaves,
                min_child_samples=spec.min_samples_leaf,
                learning_rate=spec.learning_rate,
                colsample_bytree=spec.feature_fraction,
                subsample=spec.bagging_fraction,
                subsample_freq=spec.bagging_frequency,
                reg_lambda=spec.alpha,
                reg_alpha=spec.l1_penalty,
                alpha=spec.quantile if loss == "quantile" else spec.huber_quantile,
                random_state=spec.random_state,
                n_jobs=1,
                verbosity=-1,
                deterministic=True,
            )
    elif algorithm == "linear_rank_ic":
        model = LinearRankICEstimator(spec)
    elif algorithm == "direct_sharpe_linear":
        model = DirectSharpeLinearEstimator(spec)
    else:
        if spec.components > feature_count:
            raise Refusal("regression_components", "PLS components exceed the available features")
        model = PLSRegression(n_components=spec.components, scale=False, max_iter=spec.max_iter)
    if outputs > 1 and algorithm in {"huber", "quantile", "gradient_boosting", "lightgbm"}:
        model = MultiOutputRegressor(model, n_jobs=1)
    steps = [
        ("scale", StandardScaler().set_output(transform="pandas") if spec.standardize else "passthrough")
    ]
    if algorithm == "lightgbm":
        steps.append(("feature_aliases", SafeFeatureNames()))
    pipeline = Pipeline([*steps, ("estimator", model)])
    return pipeline, loss


def fit_model(spec, x, y, weights=None):
    outputs = y.shape[1]
    pipeline, loss = estimator(spec, outputs, x.shape[1])
    if weights is not None and spec.algorithm in {"pls", "multi_task_elastic_net"}:
        raise Refusal("regression_weighting", "This estimator does not support sample weights")
    response = y.to_numpy()
    if outputs == 1 and spec.algorithm not in {"pls", "constrained"}:
        response = response[:, 0]
    pipeline.fit(x, response, **({"estimator__sample_weight": weights} if weights is not None else {}))
    fitted = pipeline.named_steps["estimator"]
    models = fitted.estimators_ if isinstance(fitted, MultiOutputRegressor) else [fitted]
    state = []
    for model in models:
        item = {}
        for name in (
            "coef_",
            "intercept_",
            "feature_importances_",
            "n_iter_",
            "solver_status_",
            "objective_value_",
        ):
            value = getattr(model, name, None)
            if value is not None:
                item[name.removesuffix("_")] = np.asarray(value).tolist()
        state.append(item)
    scaler = pipeline.named_steps["scale"]
    return pipeline, {
        "algorithm": spec.algorithm,
        "loss": loss,
        "outputs": outputs,
        "forecast_kind": spec.forecast_kind,
        "fit_scale": spec.standardize,
        "estimators": state,
        "training_mean": scaler.mean_.tolist() if spec.standardize else None,
        "training_scale": scaler.scale_.tolist() if spec.standardize else None,
        "multi_output_mode": "joint_sparse_penalty"
        if spec.algorithm == "multi_task_elastic_net"
        else "joint_latent_components"
        if spec.algorithm == "pls"
        else "shared_trees"
        if spec.algorithm == "random_forest"
        else "independent_response_equations",
        "weighting": spec.weighting,
        **(
            {
                "feature_aliases": dict(
                    zip(
                        pipeline.named_steps["feature_aliases"].aliases,
                        pipeline.named_steps["feature_aliases"].original,
                    )
                )
            }
            if "feature_aliases" in pipeline.named_steps
            else {}
        ),
        "coefficient_basis": "scaled feature coordinates when standardize=true",
        "loss_normalization": "weighted mean loss plus penalty for constrained; estimator-native normalization otherwise",
    }


class CustomModel:
    """A model written in the study (platform design §53). Fitted on the training rows, standardized by their mean and
    scale when the spec says so, into a state the host keeps; each day's prediction is asked for that day's rows alone.
    `custom` asks the method (raqs.custom_methods.MethodRun.ask)."""

    def __init__(self, spec, custom):
        self.spec, self.custom = spec, custom
        self.scaler = StandardScaler() if spec.standardize else None

    def _call(self, x, fit=False):
        values = x.to_numpy(dtype=float)
        if self.scaler is not None:
            values = self.scaler.fit_transform(values) if fit else self.scaler.transform(values)
        return values

    def fit(self, x, y, weights=None):
        from raqs.clock import key

        if self.custom is None:
            raise Refusal("custom_method_missing", f"The run did not carry the custom model {self.spec.method}")
        self.features = list(x.columns)
        self.state = self.custom(self.spec.method, {
            "dates": [key(stamp) for stamp in x.index.get_level_values("datetime")],
            "codes": [str(code) for code in x.index.get_level_values("instrument")],
            "features": self.features,
            "X": self._call(x, fit=True).tolist(),
            "y": [float(value) for value in y.iloc[:, 0]],
            "weights": None if weights is None else [float(value) for value in weights],
            "parameters": self.spec.parameters,
        }, "fit")
        return self

    def predict(self, x):
        from raqs.transforms import _days

        values, out = self._call(x), np.full(len(x), np.nan)
        for day, codes, positions in _days(x.index):
            out[positions] = self.custom(self.spec.method, {"state": self.state, "date": day, "codes": codes, "features": self.features, "X": values[positions].tolist(), "parameters": self.spec.parameters}, "predict")
        return out

    def __getstate__(self):
        # Kept in the fit's model file: the state and scaler, not the run's live method sessions.
        return {key: value for key, value in self.__dict__.items() if key != "custom"}


def fit_custom(spec, x, y, weights, custom):
    """A custom model's fit, recorded as fit_model records a built-in one."""
    from raqs.transforms import kept_state

    model = CustomModel(spec, custom).fit(x, y, weights)
    return model, {
        "algorithm": "custom",
        "method": spec.method,
        "loss": None,
        "outputs": 1,
        "forecast_kind": spec.forecast_kind,
        "fit_scale": spec.standardize,
        "estimators": [{"state": kept_state(model.state)}],
        "training_mean": model.scaler.mean_.tolist() if model.scaler is not None else None,
        "training_scale": model.scaler.scale_.tolist() if model.scaler is not None else None,
    }
