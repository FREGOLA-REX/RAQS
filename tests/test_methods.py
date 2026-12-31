
import numpy as np
import pandas as pd
import pytest
from conftest import create

from raqs.allocation import solve_weights
from raqs.composition import compose, icir_weights, summary
from raqs.contracts import (
    Candidate,
    CompositionSpec,
    ObjectiveSpec,
    PortfolioSpec,
    Refusal,
    RegressionSpec,
    TransformSpec,
)
from raqs.estimators import fit_model
from raqs.objectives import evaluate
from raqs.transforms import FeatureTransforms


@pytest.fixture
def regression_data():
    rng = np.random.default_rng(271)
    x = pd.DataFrame(rng.normal(size=(240, 3)), columns=["one", "two", "three"])
    y = pd.DataFrame({"h1": 0.2 * x.one - 0.3 * x.two + 0.05 * x.three + rng.normal(0, 0.02, len(x)),
                      "h5": -0.1 * x.one + 0.4 * x.three + rng.normal(0, 0.02, len(x))})
    return x, y


@pytest.mark.parametrize("algorithm", ["ols", "ridge", "lasso", "elastic_net", "huber", "quantile", "constrained", "random_forest", "gradient_boosting", "lightgbm", "pls", "multi_task_elastic_net"])
def test_estimator_families_really_fit_multiple_features_and_outputs(regression_data, algorithm):
    x, y = regression_data
    parameters = {"algorithm": algorithm}
    if algorithm in {"ridge", "lasso", "elastic_net", "huber", "quantile", "constrained", "multi_task_elastic_net"}:
        parameters["alpha"] = 0.001
    if algorithm in {"random_forest", "gradient_boosting", "lightgbm"}:
        parameters.update(n_estimators=40, max_depth=5, min_samples_leaf=3)
    if algorithm == "pls":
        parameters["components"] = 3
    spec = RegressionSpec(**parameters)
    model, state = fit_model(spec, x.iloc[:180], y.iloc[:180])
    predicted = np.asarray(model.predict(x.iloc[180:])).reshape(60, 2)
    assert np.isfinite(predicted).all()
    assert state["outputs"] == 2 and state["algorithm"] == algorithm
    # A known synthetic regression mechanism verifies actual feature/target use, not market performance.
    errors = np.mean((predicted - y.iloc[180:].to_numpy()) ** 2, axis=0)
    constant_errors = np.mean((y.iloc[:180].mean().to_numpy() - y.iloc[180:].to_numpy()) ** 2, axis=0)
    assert np.all(errors < constant_errors * 0.8)


def test_quantile_loss_and_general_coefficient_constraints_have_effect(regression_data):
    x, y = regression_data
    low, _ = fit_model(RegressionSpec(algorithm="quantile", alpha=0, quantile=0.1), x, y[["h1"]])
    high, _ = fit_model(RegressionSpec(algorithm="quantile", alpha=0, quantile=0.9), x, y[["h1"]])
    assert np.mean(high.predict(x) - low.predict(x)) > 0.02
    for loss in ("squared_error", "absolute_error", "huber", "quantile"):
        spec = RegressionSpec(algorithm="constrained", alpha=0.001, loss=loss, positive=True,
                              coefficient_min=0, coefficient_max=0.7, coefficient_sum=1)
        model, _ = fit_model(spec, x, y)
        coefficients = model.named_steps["estimator"].coef_
        assert np.min(coefficients) >= -1e-6 and np.max(coefficients) <= 0.7 + 1e-6
        np.testing.assert_allclose(coefficients.sum(axis=1), 1, atol=1e-6)
    with pytest.raises(ValueError, match="Loss is not supported"):
        RegressionSpec(algorithm="ridge", loss="absolute_error")
    with pytest.raises(ValueError, match="do not apply"):
        RegressionSpec(algorithm="ols", alpha=0.5)


def test_pca_whitening_and_sequential_orthogonality_keep_fit_scope(regression_data):
    x, _ = regression_data
    x["four"] = 2 * x.one + x.two
    for kind in ("pca", "whiten", "orthogonal", "zca"):
        transform = FeatureTransforms((TransformSpec(kind=kind),)).fit(x.iloc[:180])
        training = transform.transform(x.iloc[:180])
        assert training.shape[1] == 3
        correlation = np.corrcoef(training.to_numpy(), rowvar=False)
        np.testing.assert_allclose(correlation, np.eye(3), atol=1e-10)
        if kind in {"whiten", "zca"}:
            np.testing.assert_allclose(np.cov(training.to_numpy(), rowvar=False), np.eye(3), atol=1e-10)
        untouched = transform.transform(x.iloc[:10])
        future = x.copy()
        future.iloc[180:] *= 100
        pd.testing.assert_frame_equal(untouched, transform.transform(future.iloc[:10]))
        assert transform.metadata[0]["training_rank"] == 3
    reverse = FeatureTransforms((TransformSpec(kind="orthogonal"),)).fit(x[list(reversed(x.columns))].iloc[:180])
    assert reverse.output_features != ["orthogonal:one", "orthogonal:two", "orthogonal:three"]


def test_icir_convex_direction_matches_closed_form_and_bounds(regression_data):
    rng = np.random.default_rng(11)
    samples = rng.normal(size=(150, 3)) * [0.1, 0.2, 0.15] + [0.08, 0.04, 0.03]
    spec = CompositionSpec(kind="icir", covariance="sample", regularization=1e-8)
    weights, state = icir_weights(samples, spec)
    matrix = np.array(state["covariance"]["matrix"])
    expected = np.linalg.solve(matrix, samples.mean(axis=0))
    expected /= expected.sum()
    np.testing.assert_allclose(weights, expected, atol=3e-4)
    assert state["covariance"]["object"] == "daily_factor_ic"
    bounded, _ = icir_weights(samples, spec.model_copy(update={"max_weight": 0.5}))
    assert bounded.max() <= 0.5 + 1e-6 and bounded.min() >= -1e-6
    assert bounded.sum() == pytest.approx(1)


def _turning_ic_panel():
    """Two features whose ICs are negative for the first 30 days and positive after; labels mature the same day."""
    rng = np.random.default_rng(5)
    dates = pd.bdate_range("2024-01-01", periods=60)
    index = pd.MultiIndex.from_product([dates, [f"s{i}" for i in range(20)]], names=["datetime", "instrument"])
    features = pd.DataFrame(rng.normal(size=(len(index), 2)), index=index, columns=["one", "two"])
    sign = np.where(index.get_level_values("datetime") < dates[30], -1.0, 1.0)
    labels = pd.Series(sign * (features.one + 0.5 * features.two) + rng.normal(0, 0.1, len(index)), index=index)
    return features, labels, {day.strftime("%Y-%m-%d"): day.strftime("%Y-%m-%d") for day in dates}


@pytest.mark.parametrize("kind", ["ic", "icir_ratio", "icir"])
def test_a_refit_without_a_positive_ic_follows_the_declared_policy(kind):
    features, labels, ends = _turning_ic_panel()
    spec = CompositionSpec(kind=kind, lookback=10, min_observations=5, refit_every=5, covariance="sample")
    signal, traces = compose(features, labels, ends, spec)
    refits = [t for t in traces if t["status"] in {"fitted", "no_direction"}]
    empty = [t for t in refits if t["status"] == "no_direction"]
    # The early windows hold only negative ICs: those refits use equal weights, later ones fit again.
    assert empty and empty[0]["date"] < "2024-02-12" and refits[-1]["status"] == "fitted"
    assert all(t["weights"] == [0.5, 0.5] and max(t["mean_ic"]) <= 0 for t in empty)
    assert summary(traces, spec) == {"refits": len(refits), "no_direction": len(empty), "policy": "equal"}
    first = empty[0]["date"]
    day = features.xs(pd.Timestamp(first), level="datetime")
    np.testing.assert_allclose(signal.xs(pd.Timestamp(first), level="datetime"), day.mean(axis=1))

    held, held_traces = compose(features, labels, ends, spec.model_copy(update={"no_direction_policy": "hold"}))
    # Before any fit there is nothing to hold, so no signal until a refit finds a direction.
    fitted = next(t["date"] for t in held_traces if t["status"] == "fitted")
    assert held.index.get_level_values("datetime").min() == pd.Timestamp(fitted)
    later = [t for t in held_traces if t["status"] == "no_direction" and t["date"] > fitted]
    assert all(t["weights"] is not None for t in later)

    with pytest.raises(Refusal) as stopped:
        compose(features, labels, ends, spec.model_copy(update={"no_direction_policy": "raise"}))
    assert stopped.value.code == "composition_direction" and first in stopped.value.detail


def test_paired_ic_compares_two_signals_on_the_days_both_measured_with_hac_intervals():
    from raqs.factors import paired_ic

    rng = np.random.default_rng(9)
    days = [f"2024-{1 + i // 28:02d}-{1 + i % 28:02d}" for i in range(200)]
    base = rng.normal(0, 0.05, len(days))

    def diagnostics(shift, keep):
        rows = [{"horizon": 5, "date": day, "ic": value + shift, "rank_ic": value + shift} for day, value in zip(days, base) if keep(day)]
        return {"horizon_daily": rows, "horizon_summary": [{"horizon": 5, "hac_lags": 5}]}

    better = diagnostics(0.03, lambda day: True)
    worse = diagnostics(0.0, lambda day: day != days[0])
    row = next(r for r in paired_ic(better, worse) if r["measure"] == "ic")
    assert row["days"] == 199 and abs(row["mean_difference"] - 0.03) < 1e-12, "only common days, exact difference"
    assert row["lower"] is None, "a constant difference has no spread to infer from"
    noisy = diagnostics(0.0, lambda day: True)
    for item in noisy["horizon_daily"]:
        item["ic"] += rng.normal(0, 0.02)
    row = next(r for r in paired_ic(better, noisy) if r["measure"] == "ic")
    assert row["lower"] < row["mean_difference"] < row["upper"] and row["lower"] > 0 and row["hac_lags"] == 5


def test_paired_ic_on_common_stocks_separates_coverage_from_prediction():
    """Two signals equal on the stocks both scored, one also scoring a stock the other leaves out: on each signal's own
    stocks they differ, on the stocks both scored they do not (§36.14)."""
    from raqs.factors import paired_ic

    rng = np.random.default_rng(4)
    days = [f"2024-{1 + i // 28:02d}-{1 + i % 28:02d}" for i in range(80)]
    labels = {(day, f"S{k}"): rng.normal() for day in days for k in range(10)}

    def diagnostics(covers):
        panel = [{"date": day, "instrument": name, "eligible": True, "label": label, "signal": label + rng.normal(0, 3) if name != "S9" else 10 * label}
                 for (day, name), label in labels.items() if covers(name)]
        daily = []
        for day in days:
            rows = [row for row in panel if row["date"] == day]
            signal, label = np.array([row["signal"] for row in rows]), np.array([row["label"] for row in rows])
            daily.append({"horizon": 5, "date": day, "ic": float(np.corrcoef(signal, label)[0, 1]), "rank_ic": None})
        return {"panel": panel, "horizon_daily": daily, "horizon_summary": [{"horizon": 5, "hac_lags": 5}], "protocol": {"horizon": 5}}

    wide = diagnostics(lambda name: True)
    narrow = {**wide, "panel": [row for row in wide["panel"] if row["instrument"] != "S9"]}
    narrow["horizon_daily"] = [{**row, "ic": float(np.corrcoef([r["signal"] for r in narrow["panel"] if r["date"] == row["date"]], [r["label"] for r in narrow["panel"] if r["date"] == row["date"]])[0, 1])} for row in wide["horizon_daily"]]
    rows = {(row["sample"], row["measure"]): row for row in paired_ic(wide, narrow)}
    assert rows[("own", "ic")]["mean_difference"] > 0.05, "the extra, well-predicted stock lifts the wider signal's own IC"
    assert rows[("common", "ic")]["mean_difference"] == 0 and rows[("common", "ic")]["days"] == 80, "on the stocks both scored they are the same signal"
    assert "common" not in {row["sample"] for row in paired_ic(wide, {**narrow, "protocol": {"horizon": 20}})}, "no common sample across horizons"


def test_icir_ratio_weighs_each_feature_by_its_own_mean_ic_over_its_ic_volatility():
    from raqs.composition import direction

    samples = np.array([[0.02, 0.01, -0.03], [0.04, 0.03, -0.01], [0.06, 0.02, -0.02]])
    weights, state = direction(samples, CompositionSpec(kind="icir_ratio", lookback=5, min_observations=3))
    ratio = np.maximum(samples.mean(axis=0) / samples.std(axis=0, ddof=1), 0)
    np.testing.assert_allclose(weights, ratio / ratio.sum())
    assert weights[2] == 0 and state["objective"] == "each feature's mean IC over its IC volatility"
    signed, _ = direction(samples, CompositionSpec(kind="icir_ratio", lookback=5, min_observations=3, nonnegative=False))
    assert signed[2] < 0, "without the sign rule a negative IC ratio gets a negative weight"


def test_time_decayed_ic_weighting_follows_the_recent_ics_and_a_long_half_life_is_the_plain_estimate():
    from raqs.composition import decayed, direction
    from raqs.strategies import combination

    rng = np.random.default_rng(3)
    # The first feature predicted for 40 days and then stopped; the second started 20 days ago.
    samples = np.c_[np.r_[np.full(40, 0.05), np.zeros(20)], np.r_[np.zeros(40), np.full(20, 0.05)]] + rng.normal(0, 0.01, (60, 2))
    even, _ = direction(samples, CompositionSpec(kind="ic", lookback=60, min_observations=20))
    recent, state = direction(samples, CompositionSpec(kind="ic", lookback=60, min_observations=20, half_life=5))
    assert even[0] > even[1] and recent[1] > 0.9, "the recent ICs lead once older days count less"
    assert state["decay"]["half_life"] == 5 and state["decay"]["effective_observations"] < 20
    ratio, _ = direction(samples, CompositionSpec(kind="icir_ratio", lookback=60, min_observations=20, half_life=5))
    assert ratio[1] > ratio[0]
    mean, spread, _ = decayed(samples, 1e9)
    np.testing.assert_allclose(mean, samples.mean(axis=0), rtol=1e-6)
    np.testing.assert_allclose(spread, samples.std(axis=0, ddof=1), rtol=1e-6)
    assert "half_life" not in CompositionSpec(kind="ic").model_dump(), "left out, a composition serializes as before"
    with pytest.raises(ValueError, match="half_life belongs"):
        CompositionSpec(kind="icir", half_life=10)
    words = combination({"expression": "$close", "extra_features": ["$volume"], "composition": {"kind": "ic", "half_life": 10}}, 2)
    assert "recent days counting more (half-life 10 days)" in words


def test_a_weight_bound_no_weights_summing_to_one_can_meet_is_refused_before_fitting():
    features, labels, ends = _turning_ic_panel()
    with pytest.raises(Refusal) as refused:
        compose(features, labels, ends, CompositionSpec(kind="ic", lookback=10, min_observations=5, max_weight=0.4))
    assert refused.value.code == "composition_bounds"


def test_portfolio_constraints_and_target_turnover_are_actually_solved():
    matrix = np.diag([0.0001, 0.0004, 0.0009, 0.0004])
    spec = PortfolioSpec(kind="mean_variance", min_investment=0.8, max_investment=0.9,
                         industry_max={"A": 0.4}, industry_min={"B": 0.3}, max_turnover=0.4,
                         target_return=0.0001)
    previous = np.array([0.2, 0.2, 0.2, 0.2])
    weights, state = solve_weights(np.array([0.001, 0.002, 0.0005, 0.0001]), matrix, previous,
                                    ["A", "A", "B", "B"], set(range(4)), set(), spec, 0.3)
    assert 0.8 - 1e-6 <= weights.sum() <= 0.9 + 1e-6
    assert weights.max() <= 0.3 + 1e-6 and weights[:2].sum() <= 0.4 + 1e-6
    assert weights[2:].sum() >= 0.3 - 1e-6
    assert np.abs(weights - previous).sum() <= 0.4 + 1e-6
    assert state["expected_daily_return"] >= 0.0001 - 1e-6
    with pytest.raises(Refusal, match="infeasible"):
        solve_weights(np.zeros(4), matrix, np.zeros(4), ["A"] * 4, set(range(4)), set(),
                      spec.model_copy(update={"industry_min": {"B": 0.8}}), 0.3)


def test_objective_minimization_normalization_and_missing_metrics(research_request):
    request = research_request.model_copy(update={"metric": "mse"})
    assert evaluate(request, {"mse": 0.01})["value"] > evaluate(request, {"mse": 0.02})["value"]
    request = request.model_copy(update={"objective_function": ObjectiveSpec.model_validate({
        "terms": [{"metric": "net_return", "scale": 0.1}, {"metric": "turnover", "weight": 0.5, "scale": 10}],
        "constraints": [{"metric": "max_drawdown", "minimum": -0.2}],
    })})
    score = evaluate(request, {"net_return": 0.1, "turnover": 4, "max_drawdown": -0.1})
    assert score["feasible"] and score["value"] == pytest.approx(0.8)
    assert not evaluate(request, {"net_return": 0.5, "turnover": 2, "max_drawdown": -0.3})["feasible"]
    assert evaluate(request, {"net_return": 0.1})["value"] is None


@pytest.mark.engine
def test_native_multihorizon_regression_pipeline_factor_and_trade_share_results(app):
    from raqs.contracts import Protocol, TaskRequest, UniverseSpec
    from raqs.data import simulated_research_market

    frame, source, attributes, attribute_source = simulated_research_market(716, assets=12, days=110)
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attribute_source)
    dates = sorted(frame.date.unique())
    protocol = Protocol(train_end=dates[39], search_start=dates[40], search_end=dates[79],
                        accept_start=dates[80], accept_end=dates[-1], universe=UniverseSpec(require_member=True))
    task = create(app, TaskRequest(objective="Numerical linkage, not economic benchmark", dataset=meta["id"], protocol=protocol))
    candidate = Candidate(name="multi-output", expression="$close/Ref($close,5)-1",
                          extra_features=("$volume/Mean($volume,5)", "$market_cap/Ref($market_cap,5)-1"),
                          processing=({"kind": "zscore"},), transforms=({"kind": "pca", "components": 2},),
                          model="regression", regression={"algorithm": "ridge", "alpha": 0.01,
                                                          "target_horizons": [1, 5], "refit_every": 20, "weighting": "time_decay"})
    responses = [app.engine.run(task, meta["id"], protocol, candidate, purpose=purpose) for purpose in ("factor", "backtest")]
    pure, traded = [app.store.artifact(r["artifact_id"]) for r in responses]
    assert pure["factors"] == traded["factors"]
    assert pure["metrics"]["mse"] >= 0
    assert len(pure["factors"]["model_fits"]) >= 2
    assert len(pure["factors"]["predictions"][0]["predictions"]) == 2
    for fit in pure["factors"]["model_fits"]:
        assert fit["training_signal_cutoff"] < fit["training_target_end"] <= fit["decision_date"]
        assert fit["transforms"][0]["kind"] == "pca"
    assert traded["orders"]


def test_rolling_fits_ignore_future_prices_and_targets():
    from raqs.contracts import Protocol
    from raqs.data import simulated_research_market
    from raqs.factors import prepare
    from raqs.models import signal
    from raqs.universe import normalize_attributes

    frame, _, attributes, _ = simulated_research_market(721, assets=8, days=100)
    dates = sorted(frame.date.unique())
    protocol = Protocol(train_end=dates[29], search_start=dates[30], search_end=dates[69],
                        accept_start=dates[70], accept_end=dates[-1])
    index = pd.MultiIndex.from_arrays([frame.instrument, pd.to_datetime(frame.date)], names=["instrument", "datetime"])
    x = pd.DataFrame({"close": frame.close.to_numpy(), "volume": frame.volume.to_numpy()}, index=index)
    candidate = Candidate(name="rolling", expression="$close", model="regression", regression={"algorithm": "ridge", "refit_every": 5, "lookback": 30}, transforms=({"kind": "pca", "components": 2},))
    processed, pool, _ = prepare(x, frame, normalize_attributes(attributes), protocol, candidate)
    _, before, _, _ = signal(processed, frame, pool, protocol, candidate)
    changed_frame, changed_features = frame.copy(), processed.copy()
    changed_frame.loc[changed_frame.date > dates[50], ["open", "high", "low", "close"]] *= 1.5
    changed_features.loc[changed_features.index.get_level_values("datetime") > dates[50]] *= 3
    _, after, _, _ = signal(changed_features, changed_frame, pool, protocol, candidate)
    boundary = before.index.get_level_values("datetime") <= dates[50]
    pd.testing.assert_series_equal(before[boundary], after[boundary])


def test_a_standard_account_invests_what_the_protocol_declares_up_to_all_of_it():
    """A declared maximum investment is honored, up to the whole account; without one the standard target holds."""
    from raqs.allocation import STANDARD_INVESTMENT, standard_target_weight
    from raqs.contracts import PortfolioConstraints, Protocol

    windows = {"search_start": "2024-01-02", "search_end": "2024-06-28", "accept_start": "2024-07-01", "accept_end": "2024-12-31"}
    top_ten = Candidate(name="top", expression="$close", top_k=10)
    assert standard_target_weight(top_ten, Protocol(**windows)) == pytest.approx(STANDARD_INVESTMENT / 10)
    assert standard_target_weight(top_ten, Protocol(**windows, portfolio_constraints=PortfolioConstraints(max_investment=1.0))) == pytest.approx(0.1)
    assert standard_target_weight(top_ten, Protocol(**windows, portfolio_constraints=PortfolioConstraints(max_investment=0.8))) == pytest.approx(0.08)
