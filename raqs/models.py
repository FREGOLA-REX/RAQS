"""Mature-label training, fixed or rolling refits, transforms and factor synthesis."""

from __future__ import annotations

import hashlib
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

from raqs.clock import key as time_key
from raqs.composition import compose
from raqs.contracts import Refusal, RegressionSpec, finite
from raqs.factors import forward_labels


def signal(features, frame, pool, protocol, candidate, model_directory=None, custom=None, *, slippage=None):
    """`custom(method_id, call, function)` asks a custom method this run carries (platform design §53;
    raqs.custom_methods.MethodRun.ask): a transform step, a model or a composition the candidate names."""
    dates = sorted(frame.date.unique())
    calendar = {day: i for i, day in enumerate(dates)}
    spec = candidate.regression or (
        RegressionSpec(algorithm="ridge", alpha=candidate.ridge_alpha, standardize=False)
        if candidate.model == "ridge"
        else None
    )
    horizons = spec.target_horizons or (protocol.horizon,) if spec else (protocol.horizon,)
    if horizons[0] != protocol.horizon:
        raise Refusal(
            "regression_primary_target",
            "First target horizon must match the frozen factor-evaluation horizon",
        )
    price_field = "close" if protocol.execution.price == "next_close" else "open"
    maximum_horizon = max(horizons)
    label_ends = {
        day: dates[i + protocol.horizon + 1] if i + protocol.horizon + 1 < len(dates) else None
        for i, day in enumerate(dates)
    }
    processed = features.copy()
    fits, predictions, training = [], [], None
    learned_signal = None
    targets = None
    if spec is not None or candidate.transforms:
        import joblib
        from sklearn.exceptions import ConvergenceWarning

        from raqs.estimators import fit_custom, fit_model
        from raqs.transforms import FeatureTransforms

        targets = pd.concat(
            [forward_labels(frame, h, price_field=price_field).rename(f"h{h}") for h in horizons], axis=1
        )
        if protocol.train_end is None:
            raise Refusal(
                "model_training_window", "Learned transforms or regression need a declared training cutoff"
            )
        initial_end = max((d for d in dates if d <= protocol.train_end), default=None)
        if initial_end is None:
            raise Refusal("training_samples", "No training calendar before the declared cutoff")
        clean = features.replace([np.inf, -np.inf], np.nan).dropna()
        if clean.empty:
            raise Refusal("training_samples", "No complete finite training features")
        output, model, transform, last_fit_index = None, None, None, None
        learned_signal = pd.Series(np.nan, index=features.index, dtype=float) if spec else None
        for stamp, current in clean.groupby(level="datetime", sort=True):
            day = time_key(stamp, frame=frame)
            if day < initial_end:
                continue
            refit = last_fit_index is None or (
                spec and spec.refit_every and calendar[day] - last_fit_index >= spec.refit_every
            )
            if refit:
                fit_end = initial_end if last_fit_index is None else day
                fit_index = calendar[fit_end]
                mask = clean.index.get_level_values("datetime") <= pd.Timestamp(fit_end)
                if spec and spec.lookback:
                    first = dates[max(0, fit_index - spec.lookback + 1)]
                    mask &= clean.index.get_level_values("datetime") >= pd.Timestamp(first)
                if spec:
                    cutoff_index = fit_index - maximum_horizon - 1
                    if cutoff_index < 0:
                        raise Refusal("training_samples", "Training window too short for target maturity")
                    mask &= clean.index.get_level_values("datetime") <= pd.Timestamp(dates[cutoff_index])
                x = clean[mask]
                y = targets.reindex(x.index)
                if spec:
                    x = x[y.notna().all(axis=1)]
                    y = y.reindex(x.index)
                if len(x) < 20:
                    raise Refusal(
                        "training_samples", "Fewer than twenty complete matured training observations"
                    )
                transform = FeatureTransforms(candidate.transforms, custom=custom).fit(x)
                fitted_x = transform.transform(x)
                if output is None:
                    # Keep the training projection and fill prediction days in order below. Precomputing the
                    # whole frame would give a live custom method future inputs before an earlier decision.
                    output = fitted_x.reindex(features.index)
                elif list(output.columns) != transform.output_features:
                    raise Refusal(
                        "transform_dimension_changed",
                        "A refit changed the feature basis; declare stable nondegenerate components",
                    )
                item = {
                    "fit_id": f"fit-{len(fits) + 1:04d}",
                    "decision_date": day,
                    "training_rows": len(x),
                    "training_signal_start": time_key(
                        x.index.get_level_values("datetime").min(), frame=frame
                    ),
                    "training_signal_cutoff": time_key(
                        x.index.get_level_values("datetime").max(), frame=frame
                    ),
                    "training_target_end": fit_end if spec else None,
                    "fit_cutoff": fit_end,
                    "feature_names": transform.output_features,
                    "transforms": transform.metadata,
                    "target_horizons": list(horizons),
                    "training_scope": "past allowed data; errors below are in-sample",
                }
                if spec:
                    weights = None
                    if spec.weighting == "market_cap":
                        if "market_cap" not in pool:
                            raise Refusal(
                                "regression_weighting", "Historical market-cap weights are unavailable"
                            )
                        weights = pool.reindex(x.index).market_cap.to_numpy(dtype=float)
                        if not np.isfinite(weights).all() or (weights <= 0).any():
                            raise Refusal(
                                "regression_weighting",
                                "Expected positive historical market caps on all training rows",
                            )
                    elif spec.weighting == "time_decay":
                        ages = np.array(
                            [
                                fit_index - calendar[time_key(d, frame=frame)]
                                for d in x.index.get_level_values("datetime")
                            ]
                        )
                        weights = np.exp2(-ages / spec.half_life)
                    if weights is not None:
                        weights = weights / weights.mean()
                    if spec.algorithm == "custom":
                        model, state = fit_custom(spec, fitted_x, y, weights, custom)
                        # In-sample errors would ask the model once per training day; they are diagnostics only.
                        item.update(model=state, specification=spec.model_dump(), in_sample_mse=None, in_sample_mae=None, warnings=[], in_sample_scope="not computed for a custom model, which predicts one day at a time")
                        captured = None
                    else:
                        with warnings.catch_warnings(record=True) as captured:
                            warnings.simplefilter("always")
                            model, state = fit_model(spec, fitted_x, y, weights)
                    if captured is not None and any(issubclass(w.category, ConvergenceWarning) for w in captured):
                        raise Refusal(
                            "regression_convergence",
                            "Estimator did not converge; adjust scaling, regularization or iteration budget",
                        )
                    predicted = np.asarray(model.predict(fitted_x)).reshape(len(fitted_x), len(horizons)) if captured is not None else None
                    if captured is not None:
                        item.update(
                            model=state,
                            specification=spec.model_dump(),
                            in_sample_mse=np.mean((predicted - y.to_numpy()) ** 2, axis=0).tolist(),
                            in_sample_mae=np.mean(np.abs(predicted - y.to_numpy()), axis=0).tolist(),
                            warnings=[str(w.message) for w in captured],
                        )
                    if spec.effective_loss == "quantile":
                        from sklearn.metrics import mean_pinball_loss

                        item["training_quantile_diagnostics"] = {
                            "quantile": spec.quantile,
                            "pinball_loss_by_target": np.asarray(
                                mean_pinball_loss(
                                    y.to_numpy(),
                                    predicted,
                                    alpha=spec.quantile,
                                    sample_weight=weights,
                                    multioutput="raw_values",
                                )
                            ).tolist(),
                            "below_forecast_fraction_by_target": np.average(
                                y.to_numpy() <= predicted, axis=0, weights=weights
                            ).tolist(),
                            "scope": "In-sample predictive loss using estimator weights; excludes regularization and is not a cross-quantile selection objective",
                        }
                    if model_directory is not None:
                        path = Path(model_directory) / f"{item['fit_id']}.joblib"
                        path.parent.mkdir(parents=True, exist_ok=True)
                        joblib.dump({"model": model, "transforms": transform, "metadata": item}, path)
                        item.update(
                            model_file=f"models/{path.name}",
                            model_sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                        )
                fits.append(item)
                last_fit_index = fit_index
            current = transform.transform(current)
            output.loc[current.index] = current
            if spec:
                values = np.asarray(model.predict(current)).reshape(len(current), len(horizons))
                if not np.isfinite(values).all():
                    raise Refusal("regression_prediction", "Estimator produced nonfinite predictions")
                learned_signal.loc[current.index] = values[:, 0]
                predictions.extend(
                    {
                        "date": day,
                        "instrument": identity[0],
                        "fit_id": fits[-1]["fit_id"],
                        "predictions": {f"h{h}": finite(v) for h, v in zip(horizons, row)},
                        "targets_ex_post": {
                            f"h{h}": finite(targets.loc[identity, f"h{h}"]) for h in horizons
                        },
                        "target_end_dates": {
                            f"h{h}": dates[calendar[day] + h + 1]
                            if calendar[day] + h + 1 < len(dates)
                            else None
                            for h in horizons
                        },
                    }
                    for identity, row in zip(current.index, values)
                )
        if output is None:
            raise Refusal("training_samples", "No eligible prediction date after the training cutoff")
        processed = output
        first = fits[0]
        training = {
            "kind": spec.algorithm if spec else "feature_transform",
            "fit_count": len(fits),
            "training_rows": first["training_rows"],
            "training_signal_cutoff": first["training_signal_cutoff"],
            "training_target_end": first["training_target_end"],
            "target_horizons": list(horizons),
            "refit_every": spec.refit_every if spec else 0,
            "fit_scope": "fixed initial training cutoff; rolling refits use only targets matured by their decision close",
        }
        if spec and "coef" in first["model"]["estimators"][0]:
            training["coefficients"] = first["model"]["estimators"][0]["coef"]
    if learned_signal is not None:
        result, weights = learned_signal.dropna(), []
    else:
        comp_target = (
            targets.iloc[:, 0]
            if targets is not None
            else (
                pd.Series(dtype=float)
                if candidate.composition.kind in {"first", "equal", "fixed"}
                else forward_labels(frame, protocol.horizon, price_field=price_field)
            )
        )
        result, weights = compose(
            processed,
            comp_target,
            label_ends,
            candidate.composition,
            clock=frame.attrs.get("clock"),
            custom=(lambda calls: [custom(candidate.composition.method, call) for call in calls]) if custom and candidate.composition.kind == "custom" else None,
            protocol=protocol,
            slippage=slippage,
            rebalance_every=candidate.rebalance_every,
            rebalance_spec=candidate.rebalance,
        )
    return (
        processed,
        result,
        training,
        {"model_fits": fits, "predictions": predictions, "composition_weights": weights},
    )


def prediction_metrics(predictions, start, end, specification=None):
    if not predictions:
        return []
    from sklearn.metrics import r2_score

    from raqs.factors import correlations

    horizons = sorted({h for row in predictions for h in row["predictions"]}, key=lambda h: int(h[1:]))
    result = []
    for horizon in horizons:
        paired = [
            r
            for r in predictions
            if start <= r["date"] <= end and r["targets_ex_post"].get(horizon) is not None
        ]
        if not paired:
            result.append(
                {
                    "horizon": int(horizon[1:]),
                    "observations": 0,
                    "mse": None,
                    "mae": None,
                    "r2": None,
                    "ic": None,
                    "rank_ic": None,
                }
            )
            continue
        predicted = np.array([r["predictions"][horizon] for r in paired])
        targets = np.array([r["targets_ex_post"][horizon] for r in paired])
        daily_ic, daily_rank = [], []
        from collections import defaultdict

        grouped = defaultdict(list)
        for row in paired:
            grouped[row["date"]].append(row)
        for day, rows in sorted(grouped.items()):
            index = [r["instrument"] for r in rows]
            ic, rank, _, _ = correlations(
                pd.Series([r["predictions"][horizon] for r in rows], index=index),
                pd.Series([r["targets_ex_post"][horizon] for r in rows], index=index),
            )
            if ic is not None:
                daily_ic.append(ic)
                daily_rank.append(rank)
        quantile_diagnostics = {}
        if specification is not None and specification.effective_loss == "quantile":
            from sklearn.metrics import mean_pinball_loss

            quantile_diagnostics = {
                "forecast_quantile": specification.quantile,
                "pinball_loss": float(mean_pinball_loss(targets, predicted, alpha=specification.quantile)),
                "below_forecast_fraction": float(np.mean(targets <= predicted)),
            }
        result.append(
            {
                "horizon": int(horizon[1:]),
                "observations": len(paired),
                **quantile_diagnostics,
                "mse": float(np.mean((predicted - targets) ** 2)),
                "mae": float(np.mean(np.abs(predicted - targets))),
                "r2": finite(r2_score(targets, predicted)) if len(targets) > 1 and np.std(targets) else None,
                "ic": float(np.mean(daily_ic)) if daily_ic else None,
                "rank_ic": float(np.mean(daily_rank)) if daily_rank else None,
                "ic_basis": "mean of daily cross-sectional correlations",
                "scope": "Observed evaluation window and mature targets, not training error",
            }
        )
    return result
