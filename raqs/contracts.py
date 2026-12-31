"""Domain values shared by hosts and adapters; no runtime or engine imports."""

from __future__ import annotations

import hashlib
import json
import math
import re
from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_serializer, model_validator

# How many levels the organization may reach below the Research Assistant (platform design §43). Work handed to a
# named agent goes to a direct report only, so this also bounds how far down such work goes; the host's own guards
# against runaway work are separate.
MAX_ORGANIZATION_DEPTH = 6


def canonical(value: Any) -> str:
    if isinstance(value, BaseModel):
        value = value.model_dump(mode="json")
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value).encode()).hexdigest()


class Value(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, allow_inf_nan=False)


class Refusal(Exception):
    def __init__(self, code: str, detail: str):
        self.code, self.detail = code, detail
        super().__init__(f"{code}: {detail}")

    def __reduce__(self):
        return (self.__class__, (self.code, self.detail))


class Budget(Value):
    turns: int = Field(default=18, ge=1, le=200, deprecated=True, description="Legacy value retained to read historical requests; it does not enforce a reasoning-turn limit and must not be presented as an active user-facing allowance. Durable work units enforce their own tool-call and wall-clock budgets.")
    experiments: int = Field(default=12, ge=0, le=200, description="Numerical calls the study may make: every factor_analyze, backtest_run, optimize search trial and other measurement counts one. Static refusal before numerical admission uses no slot; an admitted worker failure keeps its slot, and recovery of the same measurement does not charge twice. A fixed rule measured once needs at least 2 (its signal diagnostics and its costed backtest), more for checks such as a second horizon or a cost sensitivity. Size it to what the question asks; when the user leaves the budget to the work, keep the default or more, never fewer than the calls the plan names (S1 on r51: one per rule left no costed result).")
    wall_seconds: int = Field(default=900, ge=1, le=14400, description="Timeout for each individual numerical factor/backtest worker run, not a cumulative time allowance. Total work-unit wall time, including model work, is controlled by work_start.budget.wall_seconds.")
    expert_calls: int = Field(default=2, ge=0, le=20)


class UniverseSpec(Value):
    symbols: tuple[str, ...] = ()
    exclude_symbols: tuple[str, ...] = ()
    require_member: bool = False
    industries: tuple[str, ...] = ()
    exclude_st: bool = False
    require_tradable: bool = False
    min_market_cap: float | None = Field(default=None, ge=0)


class PerformanceSpec(Value):
    annualization: int = Field(default=252, ge=1, le=366)
    risk_free_annual: float = Field(default=0, gt=-1, le=1)
    minimum_return_annual: float = Field(default=0, gt=-1, le=1)
    rolling_window: int = Field(default=63, ge=3, le=1000)
    tail_confidence: float = Field(default=0.95, gt=0.5, lt=1)


class PerformanceQuery(Value):
    section: Literal[
        "account",
        "equity",
        "drawdowns",
        "periods",
        "rolling",
        "trades",
        "lot_matches",
        "fills",
        "holdings",
        "exposures",
        "execution_orders",
        "allocation_decisions",
    ]
    instrument: str | None = None
    status: str | None = None
    date_from: str | None = None
    date_to: str | None = None
    date_field: Literal["date", "entry_date", "exit_date", "start_date", "start"] | None = None
    sort_by: str | None = None
    descending: bool = True
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=20, ge=1, le=100)

    @model_validator(mode="after")
    def valid_window(self):
        for value in (self.date_from, self.date_to):
            if value is not None:
                datetime.fromisoformat(value)
        if self.date_from is not None and self.date_to is not None and self.date_from > self.date_to:
            raise ValueError("Record date range is reversed")
        return self


class FactorDiagnosticSpec(Value):
    horizons: tuple[int, ...] = (1, 5, 20)
    groups: int = Field(default=5, ge=2, le=20)
    hac_lags: int = Field(default=5, ge=0, le=252)

    @model_validator(mode="after")
    def horizons_supported(self):
        if (
            not self.horizons
            or len(self.horizons) > 10
            or len(set(self.horizons)) != len(self.horizons)
            or any(not 1 <= h <= 10000 for h in self.horizons)
        ):
            raise ValueError(
                "Declare one to ten distinct diagnostic horizons between 1 and 10000 observed bars"
            )
        return self


class QuantilePortfolioSpec(Value):
    groups: int = Field(default=5, ge=2, le=20)
    group: int = Field(ge=1, le=20)

    @model_validator(mode="after")
    def group_exists(self):
        if self.group > self.groups:
            raise ValueError("Select an existing quantile group")
        return self


class ProcessingScope(Value):
    features: tuple[int, ...] = Field(
        default=(),
        description="The inputs this step processes, numbered from 0: the expression, then each extra feature in order. Empty processes every input.",
    )

    @model_validator(mode="after")
    def feature_indices(self):
        if any(index < 0 for index in self.features) or len(set(self.features)) != len(self.features):
            raise ValueError("Processing scopes use distinct nonnegative original feature indices")
        return self


class Winsorize(ProcessingScope):
    kind: Literal["winsorize"]
    quantile: float = Field(default=0.01, ge=0, lt=0.5)


class Standardize(ProcessingScope):
    kind: Literal["zscore", "rank", "robust_zscore", "gaussian_rank", "industry_rank"] = Field(
        description="rank: the percentile rank with ties averaged, minus 0.5 (from about -0.5 to 0.5, higher for a higher value). "
        "gaussian_rank: the normal quantile of (rank - 0.5) / n. zscore: (value - mean) / standard deviation. robust_zscore: "
        "(value - median) / (1.4826 x median absolute deviation). industry_rank: rank within the session's industry, minus 0.5; "
        "a name without an industry has no value. A feature equal across names on a session has no value that session.",
    )


class MADClip(ProcessingScope):
    kind: Literal["mad_clip"]
    threshold: float = Field(default=3, gt=0, le=20)


class Neutralize(ProcessingScope):
    kind: Literal["neutralize"]
    fields: tuple[str, ...] = Field(min_length=1)
    strength: float = Field(default=1, ge=0, le=1)
    nonlinear_basis: Literal["linear", "cubic_poly", "cubic_spline"] = "linear"
    spline_knots: int = Field(default=3, ge=2, le=8)
    pre_winsorize_sigma: float = Field(default=3.0, gt=0.5, le=10.0)

    @model_serializer(mode="wrap")
    def unchanged_without_c3_defaults(self, handler):
        return _without_c3_defaults(
            handler(self),
            {"nonlinear_basis": "linear", "spline_knots": 3, "pre_winsorize_sigma": 3.0},
        )

    @model_validator(mode="after")
    def valid_nonlinear_basis(self):
        if self.nonlinear_basis != "cubic_spline" and self.spline_knots != 3:
            raise ValueError("spline_knots applies only when nonlinear_basis is cubic_spline")
        if self.nonlinear_basis == "linear" and self.pre_winsorize_sigma != 3.0:
            raise ValueError("pre_winsorize_sigma applies only to nonlinear exposure neutralization")
        return self


class CustomProcessing(ProcessingScope):
    """A step written in the study (method.custom, layer processing; platform design §53): called each day with that
    day's cross-section of one feature, as the built-in steps read it."""

    kind: Literal["custom"]
    method: str = Field(pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)


Processing = Winsorize | Standardize | MADClip | Neutralize | CustomProcessing


class CustomUniverse(Value):
    """The stocks a strategy considers each day, narrowed from the measurement's universe by a method written in the
    study (method.custom, layer universe; platform design §53). The measurement's universe and its benchmark stay as
    the protocol fixes them; a stock left out has no signal that day, so it is never selected."""

    kind: Literal["custom"] = "custom"
    method: str = Field(pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)
    lookback: int = Field(default=20, ge=1, le=252, description="Sessions of bars, through the day's close, each call reads")


class TransformSpec(Value):
    kind: Literal["pca", "orthogonal", "whiten", "zca"]
    components: int | None = Field(default=None, ge=1, le=200)
    standardize: bool = True
    drop_degenerate: bool = True
    regularization: float = Field(default=1e-6, ge=0, le=1)

    @model_validator(mode="after")
    def applicable(self):
        if self.kind in {"orthogonal", "zca"} and self.components is not None:
            raise ValueError(
                "Sequential/ZCA transforms retain their effective feature basis; components belongs to PCA"
            )
        if self.kind != "zca" and self.regularization != 1e-6:
            raise ValueError("Transform regularization applies only to symmetric ZCA whitening")
        return self


class CustomTransform(Value):
    """A transform step written in the study (method.custom, layer transform; platform design §53): fitted at each refit
    on the training rows the built-in transforms fit on, and applied to each day's rows alone."""

    kind: Literal["custom"]
    method: str = Field(pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)


class RegressionSpec(Value):
    algorithm: Literal[
        "ols",
        "ridge",
        "lasso",
        "elastic_net",
        "huber",
        "quantile",
        "constrained",
        "random_forest",
        "gradient_boosting",
        "lightgbm",
        "pls",
        "multi_task_elastic_net",
        "linear_rank_ic",
        "direct_sharpe_linear",
        "custom",
    ] = "ridge"
    # For custom: a model registered in this study (method.custom, layer model) and the parameters it is called with.
    method: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)
    loss: Literal[
        "squared_error",
        "absolute_error",
        "huber",
        "quantile",
        "lambdarank",
        "xendcg",
        "cosine_ic",
        "listnet",
        "direct_sharpe",
    ] | None = None
    alpha: float = Field(default=1, ge=0, le=1e6)
    l1_ratio: float = Field(default=0.5, ge=0, le=1)
    quantile: float = Field(default=0.5, gt=0, lt=1)
    huber_epsilon: float = Field(default=1.35, gt=1, le=10)
    huber_delta: float = Field(default=0.01, gt=0, le=10)
    positive: bool = False
    coefficient_min: float | None = None
    coefficient_max: float | None = None
    coefficient_sum: float | None = None
    standardize: bool = True
    target_horizons: tuple[int, ...] = ()
    refit_every: int = Field(default=0, ge=0, le=252)
    lookback: int | None = Field(default=None, ge=5, le=5000)
    weighting: Literal["equal", "time_decay", "market_cap"] = "equal"
    half_life: float = Field(default=63, gt=0, le=5000)
    max_iter: int = Field(default=1000, ge=20, le=10000)
    n_estimators: int = Field(default=100, ge=10, le=500)
    max_depth: int | None = Field(default=4, ge=1, le=30)
    min_samples_leaf: int = Field(default=10, ge=1, le=1000)
    learning_rate: float = Field(default=0.05, gt=0, le=1)
    components: int = Field(default=2, ge=1, le=100)
    random_state: int = Field(default=0, ge=0, le=2**32 - 1)
    num_leaves: int = Field(default=31, ge=2, le=1024)
    feature_fraction: float = Field(default=1, gt=0, le=1)
    bagging_fraction: float = Field(default=1, gt=0, le=1)
    bagging_frequency: int = Field(default=0, ge=0, le=100)
    l1_penalty: float = Field(default=0, ge=0, le=1e6)
    huber_quantile: float = Field(default=0.9, gt=0, lt=1)
    turnover_cost_bps: float = Field(default=10.0, ge=0, le=500)
    rank_bins: int = Field(default=5, ge=2, le=20)

    @model_serializer(mode="wrap")
    def unchanged_without_custom(self, handler):
        return _without_c3_defaults(
            _without_custom(handler(self)),
            {"turnover_cost_bps": 10.0, "rank_bins": 5},
        )

    @property
    def effective_loss(self):
        return self.loss or {
            "huber": "huber",
            "quantile": "quantile",
            "linear_rank_ic": "cosine_ic",
            "direct_sharpe_linear": "direct_sharpe",
        }.get(self.algorithm, "squared_error")

    @property
    def forecast_kind(self):
        # A custom model's forecast is whatever its method makes it; nothing takes it for a mean return.
        if self.algorithm == "custom":
            return "custom_forecast"
        if self.algorithm == "direct_sharpe_linear" or self.effective_loss == "direct_sharpe":
            return "policy_score"
        if self.algorithm == "linear_rank_ic" or self.effective_loss in {
            "lambdarank",
            "xendcg",
            "cosine_ic",
            "listnet",
        }:
            return "ranking_score"
        return (
            "quantile_return"
            if self.effective_loss == "quantile"
            else "robust_location_return"
            if self.effective_loss in {"absolute_error", "huber"}
            else "mean_target_return"
        )

    @classmethod
    def starting_parameters(cls, algorithm):
        return {
            "alpha": {
                "lasso": 0.001,
                "elastic_net": 0.001,
                "huber": 0.001,
                "quantile": 0.001,
                "constrained": 0.0001,
                "multi_task_elastic_net": 0.001,
                "linear_rank_ic": 0.01,
                "direct_sharpe_linear": 0.01,
            }.get(algorithm, 1)
        }

    @model_validator(mode="before")
    @classmethod
    def estimator_defaults(cls, data):
        if isinstance(data, dict) and "alpha" not in data:
            return {**cls.starting_parameters(data.get("algorithm", "ridge")), **data}
        return data

    @classmethod
    def algorithm_losses(cls):
        return {
            "huber": {"huber"},
            "quantile": {"quantile"},
            "constrained": {"squared_error", "absolute_error", "huber", "quantile"},
            "random_forest": {"squared_error", "absolute_error"},
            "gradient_boosting": {"squared_error", "absolute_error", "quantile"},
            "lightgbm": {"squared_error", "absolute_error", "huber", "quantile", "lambdarank", "xendcg"},
            "linear_rank_ic": {"cosine_ic", "listnet"},
            "direct_sharpe_linear": {"direct_sharpe"},
        }

    @classmethod
    def algorithm_parameters(cls):
        return {
            "ols": {"positive"},
            "ridge": {"alpha", "positive"},
            "lasso": {"alpha", "positive", "max_iter"},
            "elastic_net": {"alpha", "positive", "l1_ratio", "max_iter"},
            "huber": {"alpha", "huber_epsilon", "max_iter"},
            "quantile": {"alpha", "quantile", "max_iter"},
            "constrained": {
                "alpha",
                "l1_ratio",
                "positive",
                "coefficient_min",
                "coefficient_max",
                "coefficient_sum",
                "max_iter",
                "quantile",
                "huber_delta",
            },
            "random_forest": {"n_estimators", "max_depth", "min_samples_leaf", "random_state"},
            "gradient_boosting": {
                "n_estimators",
                "max_depth",
                "min_samples_leaf",
                "learning_rate",
                "quantile",
                "random_state",
            },
            "lightgbm": {
                "n_estimators",
                "max_depth",
                "min_samples_leaf",
                "learning_rate",
                "quantile",
                "huber_quantile",
                "num_leaves",
                "feature_fraction",
                "bagging_fraction",
                "bagging_frequency",
                "alpha",
                "l1_penalty",
                "rank_bins",
                "random_state",
            },
            "pls": {"components", "max_iter"},
            "multi_task_elastic_net": {"alpha", "l1_ratio", "max_iter"},
            "linear_rank_ic": {"alpha", "max_iter"},
            "direct_sharpe_linear": {"alpha", "turnover_cost_bps", "max_iter"},
            "custom": {"method", "parameters"},
        }

    @model_validator(mode="after")
    def supported(self):
        if (self.algorithm == "custom") != (self.method is not None):
            raise ValueError("A custom model names its registered method (method), and only a custom one does")
        if self.algorithm == "custom" and (len(self.target_horizons) > 1 or self.loss is not None):
            raise ValueError("A custom model predicts the primary target only, with the loss its method uses")
        expected = self.algorithm_losses()
        if self.loss is not None and self.loss not in expected.get(self.algorithm, {"squared_error"}):
            raise ValueError(
                "Loss is not supported by this estimator; choose the corresponding robust or constrained model"
            )
        if self.forecast_kind in {"ranking_score", "policy_score"} and len(self.target_horizons) > 1:
            raise ValueError("Ranking and direct-Sharpe learners optimize the primary target horizon only")
        if self.rank_bins != 5 and (self.algorithm != "lightgbm" or self.loss not in {"lambdarank", "xendcg"}):
            raise ValueError("rank_bins applies only to LightGBM lambdarank or xendcg ranking losses")
        if self.positive and self.algorithm not in {"ols", "ridge", "lasso", "elastic_net", "constrained"}:
            raise ValueError("This estimator does not support nonnegative coefficients")
        if (
            any(v is not None for v in (self.coefficient_min, self.coefficient_max, self.coefficient_sum))
            and self.algorithm != "constrained"
        ):
            raise ValueError("General coefficient bounds require the constrained regression estimator")
        if (
            self.coefficient_min is not None
            and self.coefficient_max is not None
            and self.coefficient_min > self.coefficient_max
        ):
            raise ValueError("Coefficient lower bound exceeds upper bound")
        if any(not 1 <= h <= 10000 for h in self.target_horizons) or len(set(self.target_horizons)) != len(
            self.target_horizons
        ):
            raise ValueError("Use distinct target horizons from 1 to 10000 bars")
        common = {
            "algorithm",
            "loss",
            "standardize",
            "target_horizons",
            "refit_every",
            "lookback",
            "weighting",
            "half_life",
        }
        specific = self.algorithm_parameters()
        inactive = {
            key
            for key, field in type(self).model_fields.items()
            if key not in common | specific[self.algorithm] and getattr(self, key) != field.get_default(call_default_factory=True)
        }
        if inactive:
            raise ValueError(f"Parameters do not apply to {self.algorithm}: {sorted(inactive)}")
        if self.weighting != "time_decay" and self.half_life != 63:
            raise ValueError("Half-life applies only to time-decay training weights")
        if (
            self.quantile != 0.5
            and self.algorithm in {"constrained", "gradient_boosting", "lightgbm"}
            and self.loss != "quantile"
        ):
            raise ValueError("Quantile applies only when quantile loss is selected")
        if self.huber_delta != 0.01 and self.loss != "huber":
            raise ValueError("Huber delta applies only to the constrained Huber loss")
        if self.huber_quantile != 0.9 and (self.algorithm != "lightgbm" or self.loss != "huber"):
            raise ValueError("Huber quantile applies only to LightGBM Huber loss")
        if self.algorithm == "lightgbm" and self.bagging_fraction < 1 and self.bagging_frequency == 0:
            raise ValueError("Row subsampling requires a positive bagging frequency")
        return self


BENCHMARK_LIMITS = ("max_tracking_error", "beta_min", "beta_max", "active_industry_max", "active_size_max")


def _without_benchmark_limits(data):
    """Portfolio bounds without benchmark-relative limits serialize as before those existed (§64), so the digests of
    earlier protocols and candidates stay the same."""
    if isinstance(data, dict):
        for name in BENCHMARK_LIMITS:
            if data.get(name) is None:
                data.pop(name, None)
    return data


def _without_custom(data):
    """A layer without a custom method serializes as before its custom fields existed, so stored runs, tracking matches
    and digests of earlier candidates stay the same (platform design §53)."""
    if isinstance(data, dict):
        if data.get("method") is None:
            data.pop("method", None)
        if not data.get("parameters"):
            data.pop("parameters", None)
    return data


def _without_c3_defaults(data, defaults: dict[str, Any]):
    """Incremental allocator fields left at default/None serialize away so earlier candidates' `configuration()`
    SHA-256 digests and stored run identities stay bit-identical."""
    if isinstance(data, dict):
        for name, default in defaults.items():
            if name in data and data[name] == default:
                data.pop(name, None)
    return data


class CompositionSpec(Value):
    kind: Literal["first", "equal", "fixed", "ic", "icir_ratio", "icir", "icir_net_cost", "custom"] = Field(
        default="first",
        description="first: the first feature alone, on the names it has a value for; the other features do not narrow them. Every other kind gives a signal only to the names with every feature valid that session, so a zero weight still narrows the names, and scales weights so their absolute values sum to one. equal, fixed: declared weights. ic: each feature weighted by its trailing mean IC. icir_ratio: each feature weighted by its own trailing mean IC over its IC volatility, correlations ignored (the common IC_IR weighting). icir: the weights that maximize the combined mean IC relative to its volatility, using the IC covariance (the optimal, covariance-aware IC_IR weighting; needs the optimizer). icir_net_cost: net-of-cost ICIR weighting deducting realized turnover drag using dynamic sell_tax_rate and tiered slippage. custom: a custom method registered in this study (method.custom, layer composition), called at each refit with the matured IC history.",
    )
    # For custom: the registered method's id, and the parameters it is called with (platform design §53).
    method: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)
    weights: tuple[float, ...] = ()
    lookback: int = Field(default=63, ge=5, le=5000)
    min_observations: int = Field(default=20, ge=3, le=1000)
    refit_every: int = Field(default=5, ge=1, le=252)
    nonnegative: bool = True
    max_weight: float = Field(default=1, gt=0, le=1)
    max_gross: float = Field(default=2, ge=1, le=10)
    covariance: Literal["sample", "ledoit_wolf", "oas"] = "ledoit_wolf"
    regularization: float = Field(default=1e-6, gt=0, le=1)
    no_direction_policy: Literal["equal", "hold", "raise"] = Field(
        default="equal",
        description="For ic, icir_ratio, icir and icir_net_cost: what a refit does when its matured window gives no usable direction (no positive mean IC under nonnegative weights, or no IC variation). equal uses equal weights until the next refit; hold keeps the weights in force, with no signal before the first fit; raise stops the run.",
    )
    half_life: float | None = Field(default=None, gt=1, le=1000, description="For ic and icir_ratio: matured days for an IC's weight to halve, so recent ICs count more (time-decayed IC weighting); left out, the window counts evenly")
    cost_aversion: float = Field(default=1.0, gt=0, le=20.0, description="For icir_net_cost: multiplier on turnover-induced IC drag")
    selection_breadth: float = Field(default=1.27, gt=0.1, le=5.0, description="For icir_net_cost: cross-sectional selection breadth factor converting return drag to IC drag")

    @model_serializer(mode="wrap")
    def unchanged_without_custom(self, handler):
        data = _without_custom(handler(self))
        # Left out, the decay and C3 defaults serialize as before they existed (§64), so earlier candidates' digests stay the same.
        if isinstance(data, dict) and data.get("half_life") is None:
            data.pop("half_life", None)
        return _without_c3_defaults(data, {"cost_aversion": 1.0, "selection_breadth": 1.27})

    @model_validator(mode="after")
    def applicable(self):
        if (self.kind == "custom") != (self.method is not None):
            raise ValueError("A custom composition names its registered method (method), and only a custom one does")
        if self.parameters and self.kind != "custom":
            raise ValueError("Parameters go to a custom method only")
        if self.min_observations > self.lookback:
            raise ValueError("IC minimum observations exceed its estimation window")
        if self.half_life is not None and self.kind not in ("ic", "icir_ratio"):
            raise ValueError("half_life belongs to the ic and icir_ratio weightings")
        if (self.cost_aversion != 1.0 or self.selection_breadth != 1.27) and self.kind != "icir_net_cost":
            raise ValueError("cost_aversion and selection_breadth apply only to icir_net_cost composition")
        if self.kind == "first" and any(
            getattr(self, key) != field.get_default(call_default_factory=True)
            for key, field in type(self).model_fields.items()
            if key != "kind"
        ):
            raise ValueError("Composition parameters require an actual synthesis method")
        return self


class RegressionDiagnosticSpec(Value):
    role: Literal["cross_section", "pooled"] = "cross_section"
    features: tuple[str, ...] = ()
    controls: tuple[Literal["industry", "log_market_cap"], ...] = ()
    use_raw: bool = False
    weighting: Literal["equal", "market_cap"] = "equal"
    covariance: Literal["HC3", "nonrobust", "cluster_date", "cluster_instrument", "cluster_two_way"] = "HC3"
    hac_lags: int = Field(default=5, ge=0, le=252)
    multiple_testing: Literal["holm", "fdr_bh", "none"] = "holm"

    @model_validator(mode="after")
    def applicable_covariance(self):
        if self.role == "cross_section" and self.covariance.startswith("cluster"):
            raise ValueError(
                "Cross-sectional fits use HC3/nonrobust; time-series coefficient summaries use HAC"
            )
        return self


class SelectionDiagnosticSpec(Value):
    observations: Literal["net_returns", "factor_ic"] = "net_returns"
    statistic: Literal["sharpe", "mean", "compound_return"] = "sharpe"
    partitions: int = Field(default=8, ge=2, le=12)
    min_per_partition: int = Field(default=5, ge=2, le=1000)
    purge_bars: int = Field(
        default=1,
        ge=0,
        le=252,
        description="Training bars purged immediately before each test block boundary to prevent overlapping-label leakage.",
    )
    embargo_bars: int = Field(
        default=0,
        ge=0,
        le=252,
        description="Training bars embargoed immediately after each test block boundary to prevent serial-correlation spillover.",
    )
    assumed_independent_trials: float | None = Field(default=None, ge=1, le=1e6)

    @model_validator(mode="after")
    def meaningful(self):
        if self.partitions % 2:
            raise ValueError("CSCV needs an even number of partitions")
        if self.observations == "factor_ic" and self.statistic == "compound_return":
            raise ValueError("IC observations are correlations, not compoundable returns")
        return self


class SearchPolicySpec(Value):
    algorithm: Literal["grid", "random", "tpe"]
    parameters: dict[str, list[Any]] = {}
    max_candidates: int = Field(default=6, ge=1, le=30)

    @model_validator(mode="after")
    def parameter_paths(self):
        for key, values in self.parameters.items():
            if len(key.split(".")) > 5 or any(
                (not part.isidentifier() and not part.isdigit()) or part.startswith("_")
                for part in key.split(".")
            ):
                raise ValueError("Use bounded candidate field paths or numeric formula placeholders")
            if not values or len(values) > 30:
                raise ValueError("Parameter choices must be nonempty and bounded")
        if math.prod(len(values) for values in self.parameters.values()) > 10000:
            raise ValueError("Search space exceeds 10,000 configurations")
        canonical(self.parameters)
        return self


class PortfolioConstraints(Value):
    min_investment: float | None = Field(default=None, ge=0, le=1)
    max_investment: float | None = Field(default=None, gt=0, le=1, description="The most of equity a portfolio holds in stocks. A standard top-k account is fully invested when this is left out; set it below 1 only when the user wants cash kept. Part of the measurement: fixed before the first result.")
    investment_tolerance: float = Field(default=0.01, ge=0, le=0.1)
    max_turnover: float | None = Field(default=None, ge=0, le=2)
    exempt_initial_deployment_turnover: bool = Field(
        default=True,
        description="Exempt the account's initial cash-to-equity deployment (first session before any stock position has ever been opened) from max_turnover so min_investment > max_turnover is feasible on Day 1 without opening a mid-backtest cash-cycling loophole.",
    )
    target_return: float | None = Field(default=None, gt=-1, lt=1)
    industry_max: dict[str, float] = {}
    industry_min: dict[str, float] = {}
    # Relative to the measurement's benchmark (platform design §64): an index instrument's returns, or the equal-weight
    # universe of the names eligible each day, whose weights are known. Unset, each serializes away.
    max_tracking_error: float | None = Field(default=None, gt=0, le=1, description="The most annualized ex-ante tracking error to the benchmark, from the portfolio's risk model. Only selected stocks take weight and cash counts, so a tight limit needs a wide selection (top_k up to the universe)")
    beta_min: float | None = Field(default=None, ge=-2, le=5, description="The least ex-ante beta to the benchmark")
    beta_max: float | None = Field(default=None, ge=-2, le=5, description="The most ex-ante beta to the benchmark")
    active_industry_max: float | None = Field(default=None, ge=0, le=1, description="Each industry's weight within plus or minus this of its weight in the benchmark; against the equal-weight universe only, whose composition is known. Only selected stocks take weight, so select widely enough to hold every industry")
    active_size_max: float | None = Field(default=None, ge=0, le=5, description="Active exposure to log market cap (standardized over the day's eligible stocks) within plus or minus this; against the equal-weight universe only, and needs market caps")

    @model_serializer(mode="wrap")
    def unchanged_without_benchmark_limits(self, handler):
        data = _without_benchmark_limits(handler(self))
        if isinstance(data, dict) and data.get("exempt_initial_deployment_turnover") is True:
            data.pop("exempt_initial_deployment_turnover", None)
        return data

    @model_validator(mode="after")
    def consistent_bounds(self):
        if (
            self.min_investment is not None
            and self.max_investment is not None
            and self.min_investment > self.max_investment
        ):
            raise ValueError("Minimum investment exceeds maximum investment")
        if any(not 0 <= value <= 1 for value in [*self.industry_max.values(), *self.industry_min.values()]):
            raise ValueError("Industry weight bounds must be between zero and one")
        if any(value > self.industry_max.get(key, 1) for key, value in self.industry_min.items()):
            raise ValueError("Industry minimum exceeds its maximum")
        if self.beta_min is not None and self.beta_max is not None and self.beta_min > self.beta_max:
            raise ValueError("beta_min exceeds beta_max")
        return self


_PORTFOLIO_C3_DEFAULTS: dict[str, Any] = {
    "expected_return_calibration": None,
    "risk_budgets": None,
    "linkage": None,
    "risk_clusters": None,
    "bl_tau": 0.05,
    "bl_delta": 2.5,
    "bl_confidence": 0.5,
    "bl_view_mode": "absolute",
    "mpo_horizon": 5,
    "mpo_discount": 0.98,
    "mpo_phi_window": 40,
    "mpo_impact_surrogate": "exact",
    "mpo_trade_deadzone_notional": None,
    "robust_kappa": 1.0,
    "robust_theta_mode": "scaled_cov",
}


class PortfolioSpec(PortfolioConstraints):
    kind: Literal[
        "top_k",
        "min_variance",
        "mean_variance",
        "erc",
        "hrp",
        "herc",
        "black_litterman",
        "dynamic_mpo",
        "robust_mvo",
        "custom",
    ] = Field(
        default="top_k",
        description="top_k activates no optimizer bounds: its inherited optimizer defaults are dormant. Common user constraints live in Protocol.portfolio_constraints. min_variance, mean_variance, erc, hrp, herc, black_litterman, dynamic_mpo, and robust_mvo activate the optimization specification. custom: a custom method registered in this study (method.custom, layer portfolio), asked for target weights at each rebalance with what the optimizers read (scores, selection, holdings, trailing returns over risk_window, industries) and held to the same bounds (investment, per-name cap, industries, turnover).",
    )
    # For custom: the registered method's id, and the parameters it is called with (platform design §53).
    method: str | None = Field(default=None, pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)
    risk_window: int = Field(default=63, ge=5, le=5000, description="The trailing sessions the risk model (and a custom method) reads at each rebalance. For ewma, left out it is at least three half-lives, so at most an eighth of the weight the decay gives is cut; for structural_multifactor, defaults to 252 sessions unless explicitly set.")
    min_observations: int = Field(default=20, ge=3, le=1000)
    covariance: Literal["sample", "ledoit_wolf", "oas", "ewma", "factor_pca", "structural_multifactor"] = Field(
        default="ledoit_wolf",
        description="The risk model of the stocks' daily returns: sample; shrunk toward a scaled identity (ledoit_wolf, oas); exponentially weighted, recent days counting more (ewma, with half_life); a statistical factor model (factor_pca); or a multi-style Barra-style structural factor risk model (structural_multifactor).",
    )
    risk_factors: int | None = Field(default=None, ge=1, le=50, description="For factor_pca: the principal factors kept (default 5, at most one fewer than the stocks or days)")
    half_life: float | None = Field(default=None, gt=1, le=1000, description="For ewma: sessions for a day's weight to halve (default 21)")
    regularization: float = Field(default=1e-6, gt=0, le=1)
    min_investment: float = Field(default=0.8, ge=0, le=1)
    max_investment: float = Field(default=0.95, gt=0, le=1)
    risk_aversion: float = Field(default=5, ge=0, le=1e6)
    turnover_penalty: float = Field(default=0.001, ge=0, le=1)
    expected_return_scale: float | None = Field(default=None, gt=0, le=1)
    expected_return_calibration: Literal["causal_grinold_kahn"] | None = Field(
        default=None,
        description="Optional strictly causal alpha calibration from factor ranks to daily expected return units (causal_grinold_kahn: Newey-West shrunk matured trailing cross-sectional IC times trailing asset volatility times cross-sectional z-score).",
    )
    infeasible_policy: Literal["hold", "raise"] = "hold"
    # Institutional allocator fields (defaulted & stripped on serialization when unset)
    risk_budgets: dict[str, float] | None = Field(default=None, description="For erc: positive per-asset risk budgets; omitted uses equal 1/N risk parity")
    linkage: Literal["single", "complete", "average", "ward"] | None = Field(default=None, description="For hrp/herc: hierarchical clustering linkage (defaults: single for hrp, ward for herc)")
    risk_clusters: int | None = Field(default=None, ge=2, le=50, description="For herc: number of hierarchical clusters")
    bl_tau: float = Field(default=0.05, gt=0, le=1.0, description="For black_litterman: prior covariance scaling tau")
    bl_delta: float = Field(default=2.5, gt=0, le=20.0, description="For black_litterman: equilibrium risk aversion delta")
    bl_confidence: float = Field(default=0.5, ge=0.0, le=1.0, description="For black_litterman: view confidence in [0, 1] (Woodbury safe at 0 and 1)")
    bl_view_mode: Literal["absolute", "relative_top_bottom"] = Field(default="absolute", description="For black_litterman: view construction mode")
    mpo_horizon: int = Field(default=5, ge=2, le=15, description="For dynamic_mpo: multi-period lookahead horizon H")
    mpo_discount: float = Field(default=0.98, gt=0.5, le=1.0, description="For dynamic_mpo: per-step utility discount factor rho")
    mpo_phi_window: int = Field(default=40, ge=20, le=252, description="For dynamic_mpo: causal trailing window for AR(1) alpha decay estimation")
    mpo_impact_surrogate: Literal["exact", "gp_quadratic"] = Field(default="exact", description="For dynamic_mpo: exact matches market_impact_rate 1:1 (p=1.5 sqrt_adv / p=3.0 quadratic); gp_quadratic explicitly selects p=2.0 surrogate")
    mpo_trade_deadzone_notional: float | None = Field(default=None, ge=0.0, description="For dynamic_mpo: minimum rebalance trade notional deadzone for existing holdings")
    robust_kappa: float = Field(default=1.0, ge=0.0, le=10.0, description="For robust_mvo: ellipsoidal uncertainty radius kappa (0 reduces to mean_variance)")
    robust_theta_mode: Literal["scaled_cov", "diag_se"] = Field(default="scaled_cov", description="For robust_mvo: return-estimation uncertainty matrix mode")

    @model_serializer(mode="wrap")
    def unchanged_without_custom(self, handler):
        # Risk-model settings and optimizer settings left at default serialize away so earlier candidates' digests stay identical.
        data = _without_benchmark_limits(_without_custom(handler(self)))
        if isinstance(data, dict):
            if data.get("exempt_initial_deployment_turnover") is True:
                data.pop("exempt_initial_deployment_turnover", None)
            for name in ("risk_factors", "half_life"):
                if data.get(name) is None:
                    data.pop(name, None)
            _without_c3_defaults(data, _PORTFOLIO_C3_DEFAULTS)
        return data

    @model_validator(mode="after")
    def ewma_reads_its_weights(self):
        # An ewma risk model left without a window reads at least three half-lives (AB1a on r52, finding 142: a 40-session
        # half-life read over the default 63 sessions cut a third of its weight). Stored requests carry their window, so
        # what they measured is unchanged.
        if self.covariance == "ewma" and "risk_window" not in self.model_fields_set:
            object.__setattr__(self, "risk_window", max(63, math.ceil(3 * (self.half_life or 21))))
        if self.covariance == "structural_multifactor" and "risk_window" not in self.model_fields_set:
            object.__setattr__(self, "risk_window", 252)
        return self

    @model_validator(mode="after")
    def feasible_contract(self):
        if self.risk_factors is not None and self.covariance != "factor_pca":
            raise ValueError("risk_factors belongs to the factor_pca risk model")
        if self.half_life is not None and self.covariance != "ewma":
            raise ValueError("half_life belongs to the ewma risk model")
        if (self.kind == "custom") != (self.method is not None):
            raise ValueError("A custom portfolio names its registered method (method), and only a custom one does")
        if self.parameters and self.kind != "custom":
            raise ValueError("Parameters go to a custom method only")
        if self.kind == "custom" and self.target_return is not None:
            raise ValueError("A custom portfolio gives no return forecast to hold a target return to")
        # Cross-parameter guard matrix (§5.2.1): C3 allocator-specific parameters belong strictly to their kind.
        if self.risk_budgets is not None:
            if self.kind != "erc":
                raise ValueError("risk_budgets belongs only to the erc portfolio optimizer")
            if not self.risk_budgets or any(
                (not isinstance(v, (int, float))) or (not math.isfinite(float(v))) or float(v) <= 0
                for v in self.risk_budgets.values()
            ):
                raise ValueError("risk_budgets must map assets to positive finite weights")
        if self.linkage is not None and self.kind not in {"hrp", "herc"}:
            raise ValueError("linkage belongs only to hrp and herc portfolio optimizers")
        if self.risk_clusters is not None and self.kind != "herc":
            raise ValueError("risk_clusters belongs only to the herc portfolio optimizer")
        bl_nondefault = (
            self.bl_tau != 0.05
            or self.bl_delta != 2.5
            or self.bl_confidence != 0.5
            or self.bl_view_mode != "absolute"
        )
        if bl_nondefault and self.kind != "black_litterman":
            raise ValueError("Black-Litterman parameters (bl_tau, bl_delta, bl_confidence, bl_view_mode) belong only to black_litterman")
        mpo_nondefault = (
            self.mpo_horizon != 5
            or self.mpo_discount != 0.98
            or self.mpo_phi_window != 40
            or self.mpo_impact_surrogate != "exact"
            or self.mpo_trade_deadzone_notional is not None
        )
        if mpo_nondefault and self.kind != "dynamic_mpo":
            raise ValueError("Dynamic MPO parameters (mpo_*) belong only to dynamic_mpo")
        robust_nondefault = self.robust_kappa != 1.0 or self.robust_theta_mode != "scaled_cov"
        if robust_nondefault and self.kind != "robust_mvo":
            raise ValueError("Robust MVO parameters (robust_kappa, robust_theta_mode) belong only to robust_mvo")
        if self.expected_return_scale is not None and self.expected_return_calibration is not None:
            raise ValueError("Declare at most one of expected_return_scale or expected_return_calibration")
        if self.kind in {"erc", "hrp", "herc"}:
            if self.risk_aversion != 5 or self.expected_return_scale is not None or self.expected_return_calibration is not None:
                raise ValueError(f"{self.kind} is a risk-based allocator and does not accept risk_aversion, expected_return_scale, or expected_return_calibration")
            if self.target_return is not None:
                raise ValueError(f"{self.kind} does not use return forecasts to enforce target_return")
        # What a custom method reads (its history window) and the bounds its answer is held to apply; the optimizers'
        # risk model and objective do not.
        optimizer_only = (
            "covariance",
            "risk_factors",
            "half_life",
            "regularization",
            "risk_aversion",
            "turnover_penalty",
            "expected_return_scale",
            *_PORTFOLIO_C3_DEFAULTS.keys(),
        )
        if self.kind == "custom" and any(getattr(self, key) != type(self).model_fields[key].default for key in optimizer_only):
            raise ValueError("Covariance, regularization, risk aversion, turnover penalty, return scale and optimizer-specific parameters belong to the optimizers, not to a custom portfolio")
        if self.min_investment > self.max_investment:
            raise ValueError("Minimum investment exceeds the investment budget")
        if self.kind == "top_k" and (
            self.industry_max
            or self.industry_min
            or self.max_turnover is not None
            or self.target_return is not None
            or any(getattr(self, name) is not None for name in BENCHMARK_LIMITS)
        ):
            raise ValueError("General constraints require a portfolio optimizer, not Top-K allocation")
        if self.min_observations > self.risk_window:
            raise ValueError("Covariance minimum observations exceed its estimation window")
        if self.kind == "top_k" and any(
            getattr(self, key) != field.get_default(call_default_factory=True)
            for key, field in type(self).model_fields.items()
            if key != "kind"
        ):
            raise ValueError("Risk, investment and optimization parameters require a portfolio optimizer")
        return self


class MarketClock(Value):
    timeframe: Literal["day", "minute"] = "day"
    compression: int = Field(default=1, ge=1, le=1440)
    timezone: str = "Asia/Shanghai"
    bar_label: Literal["start"] = "start"
    sessions: tuple[str, ...] = ("09:30-11:30", "13:00-15:00")

    @model_validator(mode="after")
    def valid_clock(self):
        from datetime import time
        from zoneinfo import ZoneInfo

        ZoneInfo(self.timezone)
        if self.timeframe == "day" and self.compression != 1:
            raise ValueError("Daily snapshots contain one observation per session; resample explicitly")
        if not self.sessions:
            raise ValueError("Declare actual exchange sessions")
        previous = None
        for session in self.sessions:
            start, end = [time.fromisoformat(value) for value in session.split("-")]
            if start >= end or (previous is not None and start < previous):
                raise ValueError("Sessions must be ordered nonoverlapping intraday intervals")
            previous = end
        return self


class RebalanceSpec(Value):
    unit: Literal["bar", "minute", "hour", "session", "week", "month", "quarter", "year", "dates"] = "bar"
    every: int = Field(default=1, ge=1, le=10000)
    anchor: Literal["first", "last"] = "first"
    time: str | None = None
    relative_to: Literal["open", "close"] | None = None
    offset_minutes: int = Field(default=0, ge=-1440, le=1440)
    dates: tuple[str, ...] = ()
    condition: str | None = None
    session_offset: int = Field(default=0, ge=-366, le=366, description="For bar and session schedules, where the cycle starts: 0 to every-1 (rebalance on the offset-th session, then every `every` sessions), so the same rule can be started on another day of its cycle. For week, month, quarter and year schedules, which session inside the period (0 the first; negative counts back from the last with anchor last). Whatever the schedule, the portfolio forms on the first session of the window it can act on; the schedule sets the rebalances after it.")

    @model_validator(mode="before")
    @classmethod
    def formation_is_always(cls, value):
        """Records from before formation became the rule (2026-10-22) carry `initialize`, which added the first session
        to the schedule. Every portfolio now forms on the first session it can act on, so the option is read and dropped."""
        return {k: v for k, v in value.items() if k != "initialize"} if isinstance(value, dict) else value

    @model_validator(mode="after")
    def valid_schedule(self):
        from datetime import time

        if self.time is not None:
            time.fromisoformat(self.time)
        if self.unit in {"minute", "hour"} and (self.time or self.relative_to or self.session_offset):
            raise ValueError(
                "Minute/hour intervals use session-open anchors; calendar clocks are separate rules"
            )
        if self.unit == "dates" and self.every != 1:
            raise ValueError("Explicit dates already define exact events; every must be one")
        if self.time and self.relative_to:
            raise ValueError("Choose exact time or session-relative time")
        if self.offset_minutes and not self.relative_to:
            raise ValueError("Offsets require a session-relative anchor")
        if self.unit in {"bar", "session"} and not 0 <= self.session_offset < self.every:
            raise ValueError("For bar and session schedules session_offset is where the cycle starts: 0 to every-1")
        if (self.unit == "dates") != bool(self.dates):
            raise ValueError("Explicit schedules require dates; other schedules cannot carry dates")
        for value in self.dates:
            date.fromisoformat(value)
        return self


class ExecutionSpec(Value):
    engine: Literal["auto", "qlib", "cerebro"] = "auto"
    price: Literal["next_open", "next_close"] = "next_open"
    price_slippage_bps: float = Field(default=0, ge=0, le=1000)
    volume_participation: float = Field(default=0.05, gt=0, le=1)
    time_in_force: Literal["ioc", "gtc"] = "ioc"
    # Market impact: quadratic pays impact_cost * (fill value / bar value)^2; sqrt_adv pays
    # impact_cost * sqrt(fill value / bar value). Uncalibrated assumptions are explicitly labeled scenario_assumption.
    impact_cost: float = Field(default=0, ge=0, le=10)
    impact_model: Literal["quadratic", "sqrt_adv"] = "quadratic"
    impact_calibration: Literal["calibrated", "scenario_assumption"] = "scenario_assumption"
    execution_delay_bars: int = Field(default=0, ge=0, le=5)

    @model_serializer(mode="wrap")
    def unchanged_with_defaults(self, handler):
        data = handler(self)
        if isinstance(data, dict):
            if data.get("impact_model") == "quadratic":
                data.pop("impact_model", None)
            if data.get("impact_calibration") == "scenario_assumption":
                data.pop("impact_calibration", None)
            if not data.get("execution_delay_bars"):
                data.pop("execution_delay_bars", None)
        return data


def market_impact_rate(execution: ExecutionSpec, fill_value: float, bar_value: float) -> float:
    """Single authoritative market impact cost rate (share of fill notional) shared by Qlib, Cerebro, and audit.py."""
    coeff = float(execution.impact_cost or 0.0)
    if coeff <= 0 or fill_value <= 0 or bar_value <= 0:
        return 0.0
    participation = fill_value / bar_value
    if execution.impact_model == "sqrt_adv":
        return coeff * math.sqrt(participation)
    return coeff * (participation**2)


class SlippageTier(Value):
    """One tier of cash slippage (platform design §68): orders in names that meet it pay its rate instead of the
    protocol's flat slippage_bps. A name meets it as a point-in-time member of an index, or by its average traded value
    over the sessions before the order's."""

    bps: float = Field(ge=0, le=1000)
    member_of: str | None = Field(default=None, pattern=r"^[a-z0-9]{2,12}$", description="An index code (hs300, zz500, sz50) whose point-in-time membership the snapshot keeps")
    min_adv_yuan: float | None = Field(default=None, gt=0, description="Average traded value (close × volume) over adv_days sessions before the order's, at least this many yuan")
    adv_days: int = Field(default=20, ge=1, le=250)

    @model_validator(mode="after")
    def one_condition(self):
        if (self.member_of is None) == (self.min_adv_yuan is None):
            raise ValueError("A slippage tier names one condition: member_of an index, or min_adv_yuan")
        return self


class CustomCosts(Value):
    """Costs a method written in the study adds to each order (method.custom, layer costs; platform design §53), on top
    of the declared fees, slippage and tax: a cost model can only make a measurement stricter, never cheaper."""

    kind: Literal["custom"] = "custom"
    method: str = Field(pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)


class Measurement(Value):
    """How a study is measured, independently of the dates it searches or holds out."""

    horizon: int = Field(default=1, ge=1, le=10000)
    first_formation: str | None = Field(
        default=None,
        description="No portfolio forms before this session of the search window. Set it to the first session on which every rule you compare has its signal, so rules with different lookbacks start together; never pad a formula to delay its start. Part of the measurement, fixed before the first result.",
    )
    execution: ExecutionSpec = ExecutionSpec()
    rebalance_schedule: RebalanceSpec | None = Field(
        default=None,
        description="The schedule every candidate of the study trades on, part of the measurement. Leave it out when the rules compared differ in how often they rebalance (20 sessions against 10): each candidate then sets its own rebalance or rebalance_every, which a protocol schedule forbids.",
    )
    initial_cash: float = Field(default=1_000_000, gt=0)
    fee_bps: float = Field(default=5, ge=0, le=1000)
    slippage_bps: float = Field(default=2, ge=0, le=1000)
    slippage_tiers: tuple[SlippageTier, ...] = Field(default=(), max_length=5, description="Cash slippage by tier, instead of slippage_bps for the names a tier covers: the first tier a name meets on an order's session sets its rate; names that meet none pay slippage_bps. For example a desk charging 4 bps for CSI 300 members and 8 bps otherwise: slippage_bps 8, slippage_tiers [{member_of: hs300, bps: 4}].")
    min_fee: float = Field(default=0, ge=0, description="Minimum commission in account currency per filled order. Slippage charges, sell tax, market impact and custom costs are additional; no charge on an unfilled order.")
    # A tax on sells only, as a share of their value: one flat rate (sell_tax_bps), or A-share stamp duty at the rate
    # in force on the trading day (sell_tax="a_share"; sell_tax_bps is then not set).
    sell_tax: Literal["flat", "a_share"] = Field(default="flat", description="Use flat for an explicitly fixed sell_tax_bps rate; use a_share for the rate in force on each trading date, with sell_tax_bps left at zero. These are alternative tax models.")
    sell_tax_bps: float = Field(default=0, ge=0, le=1000, description="Additional sell-only basis points under sell_tax=flat. Must be zero when sell_tax=a_share determines the rate by date.")
    region: Literal["cn", "us"] = "cn"
    trade_unit: int = Field(default=100, ge=1)
    max_weight: float = Field(default=0.25, gt=0, le=1, description="The most one stock may weigh at a scheduled rebalance, after fills. Keep the default unless the user sets a cap: a cap at or below the holdings' equal weight (1/top_k) binds on every name, so ordinary price moves and days a holding cannot trade are reported as breaches.")
    limit_threshold: float | None = Field(default=0.095, gt=0, lt=1)
    # How daily price limits are set: one flat rate (limit_threshold; None for no limits), or the A-share rules by
    # board, ST status and date. Either way a buy cannot fill at limit-up nor a sell at limit-down.
    price_limits: Literal["flat", "a_share"] = "flat"
    benchmark: str | None = None
    universe: UniverseSpec = UniverseSpec()
    performance: PerformanceSpec = PerformanceSpec()
    factor_diagnostics: FactorDiagnosticSpec = FactorDiagnosticSpec()
    portfolio_constraints: PortfolioConstraints | None = Field(default=None, description="Portfolio-wide limits, such as max_investment (the most of equity held in stocks; fully invested when left out).")
    custom_costs: CustomCosts | None = Field(default=None, description="Costs a method written in the study adds to each order on top of the declared ones; set with research.define before the first result")
    account_mode: Literal["long_only", "long_short_borrow"] = Field(default="long_only", description="Frozen measurement account contract: long_only (default) or long_short_borrow (requires verified PIT borrow_available and borrow_fee_bps).")
    overlay_spec: dict[str, Any] | None = Field(default=None, description="Optional frozen derivative overlay contract fixed before the first result.")

    @model_validator(mode="after")
    def consistent_costs(self):
        if self.sell_tax == "a_share" and self.sell_tax_bps:
            raise ValueError("Set a flat sell tax (sell_tax_bps) or A-share stamp duty by date (sell_tax='a_share'), not both")
        return self

    @model_serializer(mode="wrap")
    def unchanged_without_first_formation(self, handler):
        # A measurement that sets no first formation, custom costs, slippage tiers or C3 account_mode/overlay serializes as before the fields existed, so
        # stored runs and digests of earlier measurements stay the same.
        data = handler(self)
        if isinstance(data, dict):
            for name in ("first_formation", "custom_costs"):
                if data.get(name) is None:
                    data.pop(name, None)
            if not data.get("slippage_tiers"):
                data.pop("slippage_tiers", None)
            _without_c3_defaults(data, {"account_mode": "long_only", "overlay_spec": None})
        return data


class Protocol(Measurement):
    search_start: str = Field(description="First observation evaluated in search, after any training interval. Earlier snapshot observations remain available for training and signal warm-up; do not move this boundary earlier to include them.")
    search_end: str
    accept_start: str
    accept_end: str
    train_end: str | None = Field(default=None, description="Last training observation, strictly before search_start when specified.")

    @model_validator(mode="after")
    def chronological(self):
        from raqs.clock import has_time_component, is_date_only, normalize_iso_z

        parsed_bounds: dict[str, datetime] = {}
        for name in ("search_start", "search_end", "accept_start", "accept_end", "train_end"):
            raw = getattr(self, name)
            if raw is not None:
                s = str(raw).strip()
                norm = normalize_iso_z(s)
                parsed = datetime.fromisoformat(norm)
                if parsed.tzinfo is not None:
                    raise ValueError(
                        "Protocol boundaries use the snapshot local clock; timezone is declared in its manifest"
                    )
                if has_time_component(s):
                    canonical_val = parsed.isoformat(timespec="seconds")
                    object.__setattr__(self, name, canonical_val)
                elif is_date_only(s):
                    object.__setattr__(self, name, s)
                else:
                    raise ValueError(f"Protocol boundary {name} must be YYYY-MM-DD or local ISO-8601 timestamp")
                parsed_bounds[name] = parsed
        if not (
            parsed_bounds["search_start"] <= parsed_bounds["search_end"] < parsed_bounds["accept_start"] <= parsed_bounds["accept_end"]
            and self.search_start <= self.search_end < self.accept_start <= self.accept_end
        ):
            raise ValueError("Search and acceptance windows must be ordered and disjoint")
        if self.train_end is not None and (parsed_bounds["train_end"] >= parsed_bounds["search_start"] or self.train_end >= self.search_start):
            raise ValueError("train_end must be strictly before search_start, the first evaluated search observation")
        if self.first_formation is not None:
            ff = str(self.first_formation).strip()
            if has_time_component(ff):
                ff_parsed = datetime.fromisoformat(normalize_iso_z(ff))
                if ff_parsed.tzinfo is not None:
                    raise ValueError("first_formation uses the snapshot local clock")
                object.__setattr__(self, "first_formation", ff_parsed.isoformat(timespec="seconds"))
            if not self.search_start[:10] <= self.first_formation[:10] <= self.search_end[:10]:
                raise ValueError("first_formation is a session of the search window: the first one on which every compared rule has its signal")
        return self


# A-share stamp duty on sells, from the first day each rate applies: 10 bps, halved to 5 bps from 2023-08-28.
A_SHARE_STAMP_DUTY = (("0000-00-00", 10.0), ("2023-08-28", 5.0))


def sell_tax_rate(sell_tax: str, sell_tax_bps: float, day) -> float:
    """The tax on a sell's value on `day` as a share of it: the flat rate, or A-share stamp duty in force that day.
    Execution, audit and trade accounting all charge through this one rule."""
    if sell_tax == "a_share":
        when = str(day)[:10]
        return next(bps for start, bps in reversed(A_SHARE_STAMP_DUTY) if when >= start) / 10000
    return sell_tax_bps / 10000


def describe_sell_tax(sell_tax: str, sell_tax_bps: float) -> str:
    """The sell tax in the reader's words."""
    if sell_tax == "a_share":
        return "A-share stamp duty on sells at the rate in force each day (10 bps, 5 bps from 2023-08-28)"
    return f"a {sell_tax_bps:g} bps tax on sells" if sell_tax_bps else "no tax on sells"


A_SHARE_CODE = re.compile(r"(SH|SZ|BJ)\d{6}")
MARKET_CONVENTIONS = ("price_limits", "sell_tax", "universe")


def market_conventions(metadata: dict, given: dict, fields=MARKET_CONVENTIONS) -> dict:
    """What a study on this data takes from its market unless it says otherwise (platform design §221): on real
    A-share data the exchanges' limits by board, stamp duty by date and, on a snapshot of an index's members, the
    membership on each day. `given` is what the study already says; only `fields` are considered, and only those it
    leaves unset are filled. Account terms, such as a broker's minimum commission, stay the user's."""
    instruments = metadata.get("instruments") or ()
    source = metadata.get("source") or {}
    if source.get("kind") == "simulated" or not instruments or not all(A_SHARE_CODE.fullmatch(str(code)) for code in instruments):
        return {}
    filled = {}
    if "price_limits" in fields and "price_limits" not in given and "limit_threshold" not in given:
        filled["price_limits"] = "a_share"
    if "sell_tax" in fields and "sell_tax" not in given and "sell_tax_bps" not in given:
        filled["sell_tax"] = "a_share"
    universe = given.get("universe") or {}
    from raqs.universe import point_in_time_universe_enabled

    if "universe" in fields and point_in_time_universe_enabled(metadata) and "require_member" not in universe and not universe.get("symbols"):
        filled["universe"] = {**universe, "require_member": True}
    return filled


class Candidate(Value):
    name: str = Field(min_length=1, max_length=120)
    expression: str = Field(
        min_length=1,
        max_length=1200,
        description="Causal formula over open/high/low/close/volume. Plain or $-prefixed field names are bound to Qlib; Ref(field,n) uses a nonnegative lag.",
    )
    top_k: int = Field(default=3, ge=1, le=200)
    rebalance_every: int = Field(default=1, ge=1, le=10000)
    rebalance: RebalanceSpec | None = None
    model: Literal["factor", "ridge", "regression"] = "factor"
    signal_units: Literal["score", "return"] = "score"
    extra_features: tuple[str, ...] = ()
    describes: tuple[str, ...] = Field(
        default=(),
        max_length=13,
        description="What each input measures, in plain words for a reader, in input order (the expression, then each extra feature): for example '20-day return' or '20-day volatility of daily returns'. Reports show it before the formula; it changes nothing that runs.",
    )
    ridge_alpha: float = Field(default=1.0, gt=0)
    min_signal: float | None = Field(
        default=None,
        description="Portfolio eligibility threshold only. IC/RankIC/ICIR evaluate the complete valid signal universe, independently of this trading filter.",
    )
    processing: tuple[Processing, ...] = Field(
        default=(),
        description="Ordered optional cross-sectional processors, using the frozen universe and point-in-time industry/size data. Each step runs on every session for each input separately, over the names eligible that session with a finite value of that input, not only the names every input has. Empty preserves raw factors; never neutralize by convention.",
    )
    transforms: tuple[TransformSpec | CustomTransform, ...] = ()
    regression: RegressionSpec | None = None
    composition: CompositionSpec = CompositionSpec()
    portfolio: PortfolioSpec = PortfolioSpec()
    universe: CustomUniverse | None = Field(default=None, description="A custom method that narrows, each day, the stocks this strategy considers within the measurement's universe (method.custom, layer universe)")

    @model_serializer(mode="wrap")
    def unchanged_without_descriptions(self, handler):
        # A candidate whose inputs are not described, or with no universe of its own, serializes as before the fields
        # existed, so stored runs, tracking matches and digests of earlier candidates stay the same.
        data = handler(self)
        if isinstance(data, dict):
            if not data.get("describes"):
                data.pop("describes", None)
            if data.get("universe") is None:
                data.pop("universe", None)
        return data

    @model_validator(mode="after")
    def described_inputs(self):
        if len(self.describes) > 1 + len(self.extra_features):
            raise ValueError("describes has one entry per input at most: the expression, then each extra feature")
        if any(not text.strip() or len(text) > 120 for text in self.describes):
            raise ValueError("Each description is a few plain words, at most 120 characters")
        return self

    @model_validator(mode="after")
    def method_contract(self):
        if (self.model == "regression") != (self.regression is not None):
            raise ValueError(
                "A regression signal requires model=regression and an explicit regression specification"
            )
        if self.model != "factor" and self.composition.kind != "first":
            raise ValueError("Choose either supervised regression or a factor-composition estimator")
        if self.composition.kind == "fixed" and (
            not self.composition.weights or not any(self.composition.weights)
        ):
            raise ValueError("Fixed composition needs nonzero declared weights")
        if any(
            index >= 1 + len(self.extra_features)
            for processor in self.processing
            for index in processor.features
        ):
            raise ValueError("Processing scope refers to an absent original feature")
        return self


def check_windows(protocol: Protocol, meta: dict) -> None:
    """A study's windows lie inside its data and start and end on its trading days. Checked when a study is drafted and
    again when it is admitted, so a draft that could never start says so while it can still be changed."""
    if protocol.search_start < meta["start"] or protocol.accept_end > meta["end"]:
        raise Refusal(
            "task_dates",
            f"The windows run from {protocol.search_start} to {protocol.accept_end}, but the data covers {meta['start']} to {meta['end']}: "
            "keep every window inside the data, or bring the data up to date first",
        )
    calendar = set(meta.get("dates") or ())
    off = [f"{name} {getattr(protocol, name)}" for name in ("search_start", "search_end", "accept_start", "accept_end") if calendar and getattr(protocol, name) not in calendar]
    if off:
        raise Refusal("task_dates", f"Window boundaries must be trading days of the data; not trading days: {', '.join(off)}")


def check_benchmark(protocol: Protocol, meta: dict) -> None:
    """A benchmark is an instrument of the data, whose returns the run measures against; refused while the draft can
    change (C1 on r44: "sz50", the index whose membership the data keeps, was drafted as the benchmark, and every run of
    the team failed at the engine)."""
    if protocol.benchmark is None or protocol.benchmark in set(meta.get("instruments") or ()):
        return
    named = (meta.get("source") or {}).get("index")
    raise Refusal(
        "benchmark_missing",
        f"{protocol.benchmark} is not an instrument of this data, so the run has no returns to measure against"
        + (f" ({named} names the index whose membership the data keeps, not a price series)" if protocol.benchmark == named else "")
        + ". Leave benchmark out to measure against the equal-weight universe, or bring the index's own series into the data first.",
    )


def validate_execution(candidate: Candidate | None, protocol: Protocol):
    """Static execution ownership and supported order semantics, shared by admission and numerical calls."""
    if protocol.rebalance_schedule is not None and candidate is not None and (candidate.rebalance is not None or candidate.rebalance_every != 1):
        raise Refusal("rebalance_definition", "The protocol owns the rebalance schedule; omit candidate rebalance and rebalance_every, or start a study without a protocol schedule")
    if protocol.execution.price == "next_close" and protocol.execution.price_slippage_bps:
        raise Refusal("execution_slippage", "Native Cerebro Close orders do not apply price slippage; use a supported near-close open schedule or the explicitly declared fixed execution charge")
    if protocol.account_mode != "long_only":
        raise Refusal(
            "execution_account_mode",
            f"Backtest execution engine only supports account_mode='long_only' (got '{protocol.account_mode}'); use BorrowableLongShortLedger via sub-ledger workflows until full engine wiring is complete",
        )
    if protocol.overlay_spec is not None:
        raise Refusal(
            "execution_overlay",
            "Backtest execution engine does not yet execute derivative overlay_spec directly; use IndexFuturesOverlayLedger via sub-ledger workflows until full engine wiring is complete",
        )


class Step(Value):
    id: str = Field(min_length=1, max_length=80)
    goal: str = Field(min_length=1)
    depends_on: tuple[str, ...] = ()
    tools: tuple[str, ...] = Field(
        default=(),
        description="Intended tools, not a completion counter. State the expected deliverable in goal. Read results, then use plan.complete to release dependencies. Final synthesis may deliver ready terminal steps.",
    )


class Plan(Value):
    steps: tuple[Step, ...] = Field(min_length=1, max_length=30)

    @model_validator(mode="after")
    def graph(self):
        ids = {s.id for s in self.steps}
        if len(ids) != len(self.steps):
            raise ValueError("Duplicate step identity")
        remaining = {s.id: set(s.depends_on) for s in self.steps}
        if any(not deps <= ids for deps in remaining.values()):
            raise ValueError("Unknown dependency")
        while remaining:
            ready = {key for key, deps in remaining.items() if not deps}
            if not ready:
                raise ValueError("Plan dependencies contain a cycle")
            remaining = {key: deps - ready for key, deps in remaining.items() if key not in ready}
        return self


MetricName = Literal[
    "net_return",
    "ic",
    "rank_ic",
    "icir",
    "rank_icir",
    "sharpe",
    "sortino",
    "calmar",
    "max_drawdown",
    "annual_return",
    "annual_volatility",
    "turnover",
    "total_execution_cost",
    "information_ratio",
    "mse",
    "mae",
    "r2",
]
AutoField = Literal[
    "metric",
    "direction",
    "objective_function",
    "horizon",
    "train_end",
    "search_start",
    "max_weight",
    "universe",
    "portfolio_constraints",
    "factor_diagnostics",
    "custom_costs",
]


class ObjectiveTerm(Value):
    metric: MetricName
    weight: float = Field(default=1, ge=0, le=1e6)
    scale: float = Field(default=1, gt=0, le=1e12)
    direction: Literal["auto", "maximize", "minimize"] = "auto"


class MetricConstraint(Value):
    metric: MetricName
    minimum: float | None = None
    maximum: float | None = None

    @model_validator(mode="after")
    def bounds(self):
        if self.minimum is None and self.maximum is None:
            raise ValueError("A metric constraint needs a lower or upper bound")
        if self.minimum is not None and self.maximum is not None and self.minimum > self.maximum:
            raise ValueError("Metric lower bound exceeds its upper bound")
        return self


class CustomObjectiveTerm(Value):
    """A term written in the study (method.custom, layer objective; platform design §53): one number scored from a
    finished run's daily account and metrics, fixed with the rest of the objective before the first result."""

    kind: Literal["custom"]
    method: str = Field(pattern=r"^art-[0-9a-f]{24}$")
    parameters: dict = Field(default_factory=dict)
    weight: float = Field(default=1, ge=0, le=1e6)
    scale: float = Field(default=1, gt=0, le=1e12)
    direction: Literal["maximize", "minimize"] = "maximize"

    @property
    def metric(self) -> str:
        return f"custom:{self.method}"


class ObjectiveSpec(Value):
    terms: tuple[ObjectiveTerm | CustomObjectiveTerm, ...] = Field(min_length=1, max_length=8)
    constraints: tuple[MetricConstraint, ...] = Field(default=(), max_length=20)

    @model_validator(mode="after")
    def nonzero(self):
        if not any(term.weight > 0 for term in self.terms):
            raise ValueError("An objective needs at least one positive term weight")
        return self


class ResearchDefinition(Value):
    metric: MetricName | None = None
    direction: Literal["auto", "maximize", "minimize"] | None = None
    objective_function: ObjectiveSpec | None = None
    protocol_updates: dict[str, Any] = {}
    rationale: str = Field(min_length=1, max_length=4000)
    evidence_refs: tuple[str, ...] = Field(min_length=1, max_length=12)


class ResourceSelection(Value):
    resource_id: str
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    sections: tuple[str, ...] = ()


class EconomicThesis(Value):
    """Lightweight sealed OOS D-5 machine-checkable hypothesis thesis (4 numeric-checkable fields, zero prose scoring)."""

    mechanism_family: Literal[
        "behavioral_underreaction",
        "momentum_reversal",
        "liquidity_provision",
        "volatility_anomaly",
        "institutional_flow",
        "multifactor_structural",
        "event_catalyst",
        "risk_premium",
        "macro_trend_carry",
        "other",
    ]
    expected_horizon_days: int = Field(ge=1, le=2520)
    expected_annual_turnover_band: tuple[float, float]
    falsification_checks: tuple[str, ...] = Field(min_length=1, max_length=12)

    @model_validator(mode="after")
    def valid_turnover_band(self):
        lo, hi = self.expected_annual_turnover_band
        if lo < 0 or hi <= lo:
            raise ValueError("expected_annual_turnover_band must satisfy 0 <= lo < hi")
        return self


class TaskRequest(Value):
    kind: Literal["research"] = "research"
    objective: str = Field(min_length=1, max_length=12000)
    dataset: str
    protocol: Protocol
    report_ids: tuple[str, ...] = ()
    resources: tuple[ResourceSelection, ...] = ()
    asset_ids: tuple[str, ...] = ()
    budget: Budget = Budget()
    metric: MetricName | Literal["auto"] = "net_return"
    direction: Literal["auto", "maximize", "minimize"] = "auto"
    objective_function: ObjectiveSpec | None = None
    initial_candidate: Candidate | None = None
    # The finished study this one revises: they are versions of one report, and its trials count with this one's.
    revises: str | None = None
    # The improvement round this study is: admission holds it to that loop's rules (raqs/improvement.py).
    round: str | None = None
    candidate_policy: Literal["seed", "fixed"] = "seed"
    research_mode: Literal["adaptive", "factor", "strategy"] = "adaptive"
    constraint_policy: Literal["fixed", "experimental"] = "fixed"
    auto_fields: tuple[AutoField, ...] = ()
    economic_thesis: EconomicThesis | None = None

    @model_serializer(mode="wrap")
    def _serialize(self, handler):
        data = handler(self)
        if isinstance(data, dict) and data.get("economic_thesis") is None:
            data.pop("economic_thesis", None)
        return data

    @model_validator(mode="after")
    def starting_method(self):
        if self.metric == "auto" and "metric" not in self.auto_fields:
            object.__setattr__(self, "auto_fields", (*self.auto_fields, "metric"))
        if len(set(self.auto_fields)) != len(self.auto_fields):
            raise ValueError("Automatic definition fields must be distinct")
        if self.candidate_policy == "fixed" and self.initial_candidate is None:
            raise ValueError("A fixed method policy needs a concrete starting candidate")
        if (
            self.initial_candidate is not None
            and self.initial_candidate.portfolio.kind != "top_k"
            and self.constraint_policy == "fixed"
            and self.protocol.portfolio_constraints is None
        ):
            envelope = PortfolioConstraints.model_validate(
                self.initial_candidate.portfolio.model_dump(include=set(PortfolioConstraints.model_fields))
            )
            object.__setattr__(
                self, "protocol", self.protocol.model_copy(update={"portfolio_constraints": envelope})
            )
        return self


class SourceDefect(Value):
    """One defect the platform's evaluator found in the work a learning study reads, as the brief lists it (platform
    design §44): its diagnosis accounts for each, by a finding that explains it or by naming it unexplained."""

    id: str = Field(pattern=r"^d[0-9]{1,3}$")
    root: str = Field(min_length=1, max_length=400)
    component: Literal["hard", "align", "proc", "eff"]
    severity: Literal["minor", "major", "severe"]
    node: str = Field(min_length=1, max_length=170)
    what: str = Field(min_length=1, max_length=400)
    # The mechanism it was pooled under: in what situation the agent did what wrong.
    mechanism: str | None = Field(default=None, max_length=400)


class PackageRevision(Value):
    """A study that revises a package as a whole (platform design §302, §303): one member's private assets (`member`, its
    node), or the shared assets at a consolidation (`consolidation`); which revision it is, how many entry edits it may
    make across the package, the bound assets it may change (`own`: the curator tells private from shared; every other
    bound asset is read, and a member's study files a shared change request for it), and whether it runs in shadow. The
    curator sets it; every candidate the study proposes joins one joint."""

    kind: Literal["member", "consolidation"] = "member"
    node: str | None = Field(default=None, min_length=1, max_length=120)
    own: tuple[str, ...] = Field(default=(), max_length=60)
    revision: int = Field(ge=1, le=10000)
    edits: int = Field(ge=1, le=40)
    shadow: bool = False

    @model_validator(mode="after")
    def member_node(self):
        if self.kind == "member" and not self.node:
            raise ValueError("A member's package names its member")
        return self


class LearningRequest(Value):
    kind: Literal["learning"] = "learning"
    objective: str = Field(min_length=1, max_length=12000)
    source_tasks: tuple[str, ...] = Field(default=(), max_length=20)
    feedback_refs: tuple[str, ...] = ()
    asset_ids: tuple[str, ...] = ()
    new_asset_ids: tuple[str, ...] = ()
    # Draft candidates this study revises after their review; the revision replaces each draft.
    revises: tuple[str, ...] = Field(default=(), max_length=5)
    # Candidates the user declined for these assets since they were last improved, each with the user's reason: what
    # this study must not propose again unless it answers the reason (dhakami's rejected context, §39.3).
    declined: tuple[str, ...] = Field(default=(), max_length=5)
    # Captured work that went well with the same assets: read as what must keep working, never as a source of the problem
    # (dhakami's do_not_regress), and replayed after the candidates are written to see that they do not break it.
    protect_refs: tuple[str, ...] = Field(default=(), max_length=4)
    # The defects of the work it reads, for its diagnosis to account for one by one; none for a study the user started.
    defects: tuple[SourceDefect, ...] = Field(default=(), max_length=20)
    # The coordinator whose routing in force this study restates in its homes, at the user's request (platform design
    # §55.2): each entry is quoted by a finding with its home, and the routing is cleared. Its source is that routing,
    # in the organization it binds; captured work that read it, when there is some, is replayed.
    restate: str | None = Field(default=None, min_length=1, max_length=170)
    package: PackageRevision | None = None
    budget: Budget = Budget(experiments=0)

    @model_validator(mode="after")
    def unique_sources(self):
        if not self.source_tasks and not self.feedback_refs and not self.restate:
            raise ValueError("Learning needs experience: source studies, feedback such as captured work transcripts, or both")
        if len(set(self.source_tasks)) != len(self.source_tasks):
            raise ValueError("Repeated source tasks do not create independent experiences")
        if set(self.new_asset_ids) & {ref.partition("@")[0] for ref in self.asset_ids}:
            raise ValueError("An asset cannot be both an existing target and a new identity")
        if set(self.protect_refs) & set(self.feedback_refs):
            raise ValueError("Work that went well is protected, not learned from: a reference is one or the other")
        if len({defect.id for defect in self.defects}) != len(self.defects):
            raise ValueError("Each listed defect has its own id")
        return self


Request = TaskRequest | LearningRequest


def parse_request(raw: dict) -> Request:
    kinds = {"research": TaskRequest, "learning": LearningRequest}
    if raw.get("kind", "research") not in kinds:
        raise Refusal("request_kind", "Unknown task kind")
    return kinds[raw.get("kind", "research")].model_validate(raw)


class Quote(Value):
    """The decisive step, as the work has it: the evidence it is in and its text, verbatim."""

    ref: str = Field(min_length=1)
    text: str = Field(min_length=12, max_length=600)


class Prediction(Value):
    """What an edit should change in later work (RSI reader §7.8, platform design §216): when its situation comes again,
    the decision or action someone could observe changing, and where the change does not apply. A replay's judge and the
    look-back read it; it is a stated expectation, not evidence that the change works."""

    change: str = Field(min_length=20, max_length=400, description="The observable decision or action that changes when this situation comes again")
    not_when: str = Field(min_length=10, max_length=300, description="Where the change does not apply")


class ProbeTemplate(Value):
    """Parameterized mechanism probe emitted alongside a supported learning diagnosis finding.
    Strictly a negative guardrail: flags regressions without self-proving fixes or storing private user prose."""

    trigger_condition: str = Field(min_length=5, max_length=400)
    parameter_slots: tuple[str, ...] = Field(default=(), max_length=12)
    positive_case: str = Field(min_length=5, max_length=400)
    negative_case: str = Field(min_length=5, max_length=400)
    verifier_kind: Literal["deterministic", "judge", "deterministic_or_judge"] = "deterministic_or_judge"
    expected_invariant: str = Field(min_length=5, max_length=400)


class Cause(Value):
    hypothesis: str = Field(min_length=1)
    owner: Literal["asset", "execution", "host", "runtime", "engine", "data", "external", "unknown"] = Field(
        description="Source asset, instance execution choices, host contract, runtime transport/framework, numerical engine, input data, external service, or unknown. These are distinct responsibility boundaries."
    )
    asset_ids: tuple[str, ...] = ()
    status: Literal["supported", "refuted", "unresolved"]
    intervention: Literal["none", "probe", "edit"] = Field(
        default="none",
        description="Supported evidence can justify keeping an asset. Only an explicit supported asset edit is an editing direction; none/probe grant no edit permission.",
    )
    support_refs: tuple[str, ...] = ()
    counter_refs: tuple[str, ...] = ()
    next_check: str = Field(min_length=1)
    # Where in the work it arose, working back from the outcome: the step, the layer (member: one agent's own work;
    # group: how agents work together and what they share, platform design §40), and the agent (or parent>child for a
    # reporting line).
    stage: Literal["understanding", "decomposition", "dispatch", "member_execution", "handoff", "synthesis", "efficiency"] | None = None
    layer: Literal["member", "group"] | None = None
    node: str | None = Field(default=None, max_length=170)
    # What kind of shortfall: a stated requirement broken, content right but form or emphasis corrected, process (a
    # handoff unmet, a needed input unread), or spend.
    component: Literal["hard", "align", "proc", "eff"] | None = None
    # For a skill, how far it got: never shown, shown but not read, read but used poorly, used without effect. The host
    # checks this against what its facts say happened.
    usage: Literal["not_present", "not_selected", "used_poorly", "used_ineffective"] | None = None
    # What the missing or wrong content is, which decides the asset that holds it (platform design §39.2, §40.2): a fact
    # that holds across tasks is a memory entry, a standing preference of the user's the UserCard, a practice for every task
    # the agent's Playbook, a method for one kind of task a skill; who reads or is handed what (access: the organization,
    # or a memory entry's reader), who gets which work and what a handoff asks back (routing), and which members,
    # roles and lines there are (structure), the organization.
    content: Literal["fact", "preference", "practice", "method", "access", "routing", "structure"] | None = None
    # A finding that rests on what the data or a tool can or cannot provide quotes a tool result for it, the work's or
    # learning.data's, never an agent's statement alone (platform design §71.1).
    premise: Literal["data_or_tool"] | None = Field(default=None, description="data_or_tool when the finding rests on what the data or a tool can or cannot provide: its quotes are then tool results (a TOOL RESULT of the work, or this study's learning.data), never an agent's statement")
    # The decisive step quoted from the work, which the host finds in that evidence; a finding that authorizes an edit
    # needs one (platform design §44).
    quotes: tuple[Quote, ...] = Field(default=(), max_length=6)
    # The listed defects (d1, d2, ...) this finding explains.
    explains: tuple[str, ...] = Field(default=(), max_length=20)
    # Supported findings of the drafts this study revises (their ids in the brief's revising) that this finding keeps.
    carries: tuple[str, ...] = Field(default=(), max_length=10)
    # Other agents that made the same mistake in the same work, resting on the same asset (platform design §49.15): the
    # host checks that each read or loaded it. A check that shares the asset with the work it checks is not independent.
    shared_with: tuple[str, ...] = Field(default=(), max_length=6)
    # For an edit: what it should change in later work, and where not (platform design §216).
    predicts: Prediction | None = None
    # Optional parameterized mechanism probe harvested by Curator on study settlement.
    probe_template: ProbeTemplate | None = None

    @model_serializer(mode="wrap")
    def unchanged_without_probe_template(self, handler):
        data = handler(self)
        if isinstance(data, dict) and data.get("probe_template") is None:
            data.pop("probe_template", None)
        return data

    @model_validator(mode="after")
    def boundaries(self):
        if self.probe_template is not None and self.status != "supported":
            raise ValueError("probe_template is allowed only on supported findings")
        if self.intervention == "edit" and (self.owner != "asset" or self.status != "supported"):
            raise ValueError(
                "Editing requires a supported source-asset direction, not a keep/probe or non-asset cause"
            )
        if not self.support_refs and not self.counter_refs:
            raise ValueError("Diagnosis needs actual supporting or counter-evidence")
        if self.intervention == "edit" and self.content in ("routing", "structure") and "organization" not in self.asset_ids:
            raise ValueError("Who gets which work, handoffs, members, roles and lines are the organization's: name the asset organization")
        if self.usage is not None and not self.asset_ids:
            raise ValueError("Say which asset's usage the finding is about")
        if self.status == "supported" and not self.support_refs:
            raise ValueError("A supported working hypothesis needs supporting evidence")
        if self.owner == "asset" and not self.asset_ids:
            raise ValueError("Identify the exact source asset, not a transient runtime selection")
        if self.owner != "asset" and self.asset_ids:
            raise ValueError("Non-asset defects must not silently become asset edits")
        if self.intervention == "edit" and self.content is None:
            raise ValueError("Say what the content to change is (fact, preference, practice, method, access, routing or structure): it decides where the change goes")
        if self.intervention == "edit" and not self.quotes:
            raise ValueError("Quote the decisive step from the work, verbatim, with the evidence it is in: an edit rests on what the agent actually did")
        if self.intervention == "edit" and self.predicts is None:
            raise ValueError("Say what the edit should change (predicts): the decision or action that changes when this situation comes again, and where it does not apply")
        return self


class Link(Value):
    """One link of the work, walked back from the outcome (platform design §49.17, the RSI page's layer 1): the step,
    the agent, whether what it was given and what it made were right, and the evidence it was read in. The origin is
    the earliest link whose input was right and whose output was wrong."""

    stage: Literal["understanding", "decomposition", "dispatch", "member_execution", "handoff", "synthesis", "efficiency"]
    node: str | None = Field(default=None, max_length=170)
    given: Literal["right", "wrong", "unclear"]
    made: Literal["right", "wrong", "unclear"]
    ref: str = Field(min_length=1)
    note: str = Field(default="", max_length=300)


class Dropped(Value):
    """A supported finding of a revised draft that no longer holds: which, why, and the evidence that shows it."""

    id: str = Field(min_length=3, max_length=80)
    why: str = Field(min_length=20, max_length=600)
    ref: str = Field(min_length=1)


class Diagnosis(Value):
    findings: tuple[Cause, ...] = Field(min_length=1, max_length=20)
    # Supported findings of revised drafts this diagnosis shows no longer hold; every other one a finding carries.
    dropped: tuple[Dropped, ...] = Field(default=(), max_length=10)
    # Listed defects no finding explains, named so that none is passed over.
    unexplained: tuple[str, ...] = Field(default=(), max_length=20)
    # The links walked back from the outcome to the origin; required when a finding authorizes an edit.
    walked: tuple[Link, ...] = Field(default=(), max_length=16)


class Settings(Value):
    enabled: frozenset[str] = frozenset({"research"})
    # The retrieval core's models (platform design §69.6), local and multilingual; none set, it ranks lexically.
    embedding_model: str | None = None
    rerank_model: str | None = None


# What an agent may do (Studio's CAPABILITIES): one list for definitions and learned or package members.
AGENT_CAPABILITIES = ("read_research", "research", "web", "read_files", "files", "delegate", "pages")

# Canonical asset kinds and shared semantic classifications (single source of truth;
# mirrored 1:1 in asset_schema(), studio/src/shared/asset-kinds.ts, and studio/web/src/assets/kinds.ts,
# verified bit-for-bit by tests/test_asset_kinds_contract.py).
ASSET_KINDS = (
    "skill",
    "strategy",
    "optimizer",
    "agent",
    "playbook",
    "memory_entry",
    "usercard",
    "organization",
    "plugin",
    "custom_method",
)
# Retired legacy kinds rejected on all write & rollback paths (`asset_kind_retired`); historical DB rows
# remain readable via `stored_asset_view()`.
RETIRED_ASSET_KINDS = ("method", "activation", "structure", "helper")
ACTIVE_ASSET_KINDS = ASSET_KINDS
SKILL_KINDS = ("skill",)
LEARNED_KINDS = (
    "skill",
    "playbook",
    "memory_entry",
    "agent",
    "organization",
    "usercard",
)
GUIDANCE_KINDS = ("playbook",)
MEMORY_ASSET_KINDS = ("memory_entry", "usercard")


class AssetContent(Value):
    # Canonical active asset kinds only (`ASSET_KINDS`); retired kinds (`method`, `activation`, `structure`, `helper`)
    # are deterministically rejected with `Refusal("asset_kind_retired")` at the model boundary.
    kind: Literal["skill", "strategy", "optimizer", "agent", "playbook", "memory_entry", "usercard", "organization", "plugin", "custom_method"]
    name: str = Field(min_length=1)
    content: dict
    scope: str = Field(min_length=1)

    @field_validator("kind", mode="before")
    @classmethod
    def _reject_retired_kind(cls, value):
        if isinstance(value, str) and value in RETIRED_ASSET_KINDS:
            raise Refusal(
                "asset_kind_retired",
                f"Asset kind {value!r} is retired and read-only; write active kinds ({', '.join(ACTIVE_ASSET_KINDS)}) instead",
            )
        return value


def finite(value: float | None) -> float | None:
    return float(value) if value is not None and math.isfinite(float(value)) else None
