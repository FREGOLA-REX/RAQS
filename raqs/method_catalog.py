"""Discoverable research methods, applicability and parameter contracts."""

from raqs.contracts import CompositionSpec, PortfolioSpec, RegressionSpec, TransformSpec

REGRESSION_NAMES = {
    "ols": "Multiple linear regression",
    "ridge": "Ridge regression",
    "lasso": "Lasso regression",
    "elastic_net": "Elastic Net",
    "huber": "Huber robust regression",
    "quantile": "Quantile regression",
    "constrained": "Constrained regression",
    "random_forest": "Random forest regression",
    "gradient_boosting": "Gradient boosting regression",
    "pls": "Partial least squares (PLS)",
    "lightgbm": "LightGBM gradient boosting (MSE / L1 / Huber / Quantile / LambdaRank / XE_NDCG)",
    "multi_task_elastic_net": "Multi-output joint sparse regression",
    "linear_rank_ic": "Cross-sectional Cosine-IC / ListNet linear ranker",
    "direct_sharpe_linear": "Turnover-penalized direct Sharpe linear policy",
}


def catalog():
    return {
        "version": "professional-methods-v3",
        "regression": [
            {
                "id": key,
                "name": name,
                "losses": sorted(RegressionSpec.algorithm_losses().get(key, {"squared_error"})),
                "parameters": sorted(RegressionSpec.algorithm_parameters()[key]),
                "defaults": {
                    p: RegressionSpec(algorithm=key).model_dump(mode="json").get(
                        p, getattr(RegressionSpec(algorithm=key), p)
                    )
                    for p in RegressionSpec.algorithm_parameters()[key]
                },
                "default_loss": RegressionSpec(algorithm=key).effective_loss,
                "forecast_kind": RegressionSpec(algorithm=key).forecast_kind,
                "targets": "multiple explanatory variables; declare multiple horizons for multiple responses",
                "requirements": "declared past training cutoff and complete matured targets",
            }
            for key, name in REGRESSION_NAMES.items()
        ],
        "transforms": [
            {"id": "pca", "name": "PCA components", "meaning": "Dimension reduction fitted on the training window; explained variance is not predictive power"},
            {
                "id": "orthogonal",
                "name": "Sequential orthogonalization",
                "meaning": "Residual transform fitted in the declared feature order; the order changes what information is kept",
            },
            {"id": "whiten", "name": "PCA whitening", "meaning": "Rotation and variance scaling fitted on the training window; does not guarantee future independence or returns"},
            {
                "id": "zca",
                "name": "ZCA symmetric whitening",
                "meaning": "Symmetric transform that keeps the original feature axes; regularization and degenerate directions are recorded",
            },
        ],
        "processing": [
            {"id": key, "name": name}
            for key, name in [
                ("winsorize", "Quantile winsorizing"),
                ("mad_clip", "MAD robust clipping"),
                ("zscore", "Cross-sectional z-score"),
                ("robust_zscore", "Robust z-score"),
                ("rank", "Cross-sectional rank"),
                ("gaussian_rank", "Gaussian rank"),
                ("industry_rank", "Rank within industry"),
                ("neutralize", "Linear or pre-winsorized nonlinear (cubic polynomial / cubic B-spline) industry and style neutralization"),
                ("custom", "A custom step written in the study (method.custom)"),
            ]
        ],
        "recipes": [
            {"id": "price_volume_core", "name": "Price-volume research core"},
            {"id": "qlib_alpha158_ohlcv", "name": "Qlib Alpha158, OHLCV subset"},
        ],
        "composition": [
            {"id": "first", "name": "First signal"},
            {"id": "equal", "name": "Equal-weight combination"},
            {"id": "fixed", "name": "Fixed weights"},
            {"id": "ic", "name": "Historical IC weighting (half_life for time-decayed IC weighting)"},
            {"id": "icir_ratio", "name": "IC_IR weighting: each factor's mean IC over its IC volatility (half_life to weigh recent days more)"},
            {"id": "icir", "name": "Maximum composite ICIR: covariance-aware, shrunk optimization"},
            {"id": "icir_net_cost", "name": "Net-of-cost ICIR: deducts turnover drag using dynamic sell_tax_rate and tiered slippage with soft-thresholding toward zero"},
            {"id": "custom", "name": "A custom method written in the study (method.custom)"},
        ],
        "portfolio": [
            {"id": "top_k", "name": "Constrained top-K"},
            {"id": "min_variance", "name": "Constrained minimum variance"},
            {"id": "mean_variance", "name": "Return, risk and turnover utility"},
            {"id": "erc", "name": "Equal Risk Contribution / Risk Budgeting (Spinu Newton + homogeneous CLARABEL conic)"},
            {"id": "hrp", "name": "Hierarchical Risk Parity (zero covariance inversion)"},
            {"id": "herc", "name": "Hierarchical Equal Risk Contribution (cluster IVP + inter-cluster ERC)"},
            {"id": "black_litterman", "name": "Black-Litterman posterior (Woodbury closed-form, 0%–100% confidence safe)"},
            {"id": "dynamic_mpo", "name": "Dynamic Multi-Period Optimization (causal AR(1) decay, exact p=1.5/3.0 market-impact cone, asymmetric sell stamp tax, lot/min_fee deadzone)"},
            {"id": "robust_mvo", "name": "Ellipsoidal Robust Mean-Variance (CLARABEL SOCP)"},
            {"id": "custom", "name": "A custom method written in the study (method.custom)"},
        ],
        # The optimizers' risk models of the stocks' daily returns (portfolio.covariance), with where each applies.
        "risk_models": [
            {"id": "sample", "name": "Sample covariance", "applies": "Many more days than stocks; noisy otherwise"},
            {"id": "ledoit_wolf", "name": "Ledoit-Wolf shrinkage (default)", "applies": "A general default: shrinks toward a scaled identity by the optimal amount"},
            {"id": "oas", "name": "Oracle approximating shrinkage", "applies": "Like Ledoit-Wolf, often better with few days"},
            {"id": "ewma", "name": "Exponentially weighted (half_life)", "applies": "When volatility changes and recent days should count more"},
            {"id": "factor_pca", "name": "Statistical factor model (risk_factors)", "applies": "Many stocks and few days: the largest principal components plus each stock's own variance"},
            {"id": "structural_multifactor", "name": "Structural multi-style factor risk model", "applies": "Institutional cross-sectional risk model with mandatory market intercept, Tier-A 6 styles, PIT-gated Tier-B 4 styles & industry, NW HAC, deterministic ERA, independent causal Factor/Specific VRA, Bayesian shrinkage, and O(NK) low-rank optimization"},
        ],
        # Limits relative to the measurement's benchmark, on the optimizers and custom portfolios (§64).
        "benchmark_limits": [
            {"id": "max_tracking_error", "name": "Ex-ante tracking error, at most (annualized)", "applies": "A benchmark-aware or index-enhancement mandate; from the portfolio's risk model, against an index instrument or the equal-weight universe"},
            {"id": "beta_min, beta_max", "name": "Ex-ante beta to the benchmark", "applies": "Holding market exposure near the benchmark's, or within a band the user sets"},
            {"id": "active_industry_max", "name": "Industry weights within a band of the benchmark's", "applies": "Industry-neutral mandates against the equal-weight universe, with a selection wide enough to hold every industry the benchmark weighs beyond the band (only selected stocks take weight: top_k up to the universe, the scores ranking within it); against an index instrument, bound industries absolutely instead, as its composition is not in the data"},
            {"id": "active_size_max", "name": "Active exposure to log market cap", "applies": "Avoiding a size bet against the equal-weight universe; needs point-in-time market caps"},
        ],
        # Portfolio constructions the candidate's fields do not name, and how to build them (§43.9).
        "constructions": [
            {
                "id": "conditional_sort",
                "name": "Conditional (sequential) double sort",
                "how": "Hold the top K by a second signal among the N names strongest by a first, at each rebalance: make the second signal a field with factor.custom, kept where the first ranks in the top N that day and missing elsewhere, then backtest that field with top_k = K. Missing values are never held. Compare it with both signals alone on the same universe and costs.",
            },
            {
                "id": "sleeves",
                "name": "Sleeves: fixed capital for each of several strategies",
                "how": "Not one candidate. Held side by side with fixed capital, several strategies are a combination of strategies: measure each on the same universe, costs and windows, and report them apart, saying that their combination was not measured as one account.",
            },
        ],
        "diagnostics": [
            "Per-period IC, rank IC and coverage",
            "Raw and processed observation panels",
            "Correlation, rank, condition number and VIF",
            "Cross-sectional factor returns with HAC coefficient summaries",
            "Pooled regression with robust or clustered covariance",
            "Holm and FDR multiple testing",
        ],
        "principles": [
            "Process, combine or neutralize as the research mechanism requires; complex methods are never mandatory.",
            "Training loss, factor evaluation, holding targets and experiment selection are different objects; declare units and constraints.",
            "Quantile or robust location forecasts are not conditional means; mean-variance allocation needs a mean target or an explicitly declared return proxy scale.",
            "Fits across periods and weight estimates use only history matured at the time; keep every attempt and counterexample.",
            "Every configuration must actually enter a numerical call; a tool existing, a paper read or a default parameter is not an obtained effect.",
        ],
        "schemas": {
            "regression": RegressionSpec.model_json_schema(),
            "transform": TransformSpec.model_json_schema(),
            "composition": CompositionSpec.model_json_schema(),
            "portfolio": PortfolioSpec.model_json_schema(),
        },
    }


def discover(ctx, family=None, algorithm=None):
    data = catalog()
    data.pop("schemas")
    if family:
        # Constructions come with every family: one searched under composition or portfolio is the same question.
        data = {"version": data["version"], family: data[family], **({"risk_models": data["risk_models"]} if family == "portfolio" else {}), "constructions": data["constructions"], "principles": data["principles"]}
    if algorithm and "regression" in data:
        data["regression"] = [row for row in data["regression"] if row["id"] == algorithm]
    # Custom methods the user installed or adopted, for any study: named in a layer by their method id (§53).
    installed = installed_methods(ctx.assets) if ctx is not None else []
    if installed:
        data["installed_methods"] = [row for row in installed if not family or row["layer"] == family]
    return data


def installed_methods(assets) -> list[dict]:
    return [
        {"method_id": item["asset"]["content"]["artifact"], "asset_id": item["id"], "name": item["asset"]["name"], "layer": item["asset"]["content"]["layer"], "description": item["asset"]["content"]["description"]}
        for item in assets.catalog("custom_method")
    ]
