"""Risk models of the stocks' daily returns (platform design §27.6 step 4): each estimate is positive definite, a factor
model recovers the structure that generated the data, and an exponentially weighted one follows a change of regime."""

import numpy as np
import pytest

from raqs.contracts import PortfolioSpec
from raqs.risk import covariance


def test_a_factor_model_recovers_the_structure_that_made_the_returns_and_needs_fewer_numbers():
    rng = np.random.default_rng(7)
    days, stocks, factors = 60, 40, 3
    loadings = rng.normal(0, 0.01, size=(stocks, factors))
    returns = rng.normal(0, 1, size=(days, factors)) @ loadings.T + rng.normal(0, 0.004, size=(days, stocks))
    truth = loadings @ loadings.T + np.eye(stocks) * 0.004**2
    estimate, meta = covariance(returns, "factor_pca", 1e-6, "test", factors=3)
    sample, _ = covariance(returns, "sample", 1e-6, "test")
    assert meta["factors"] == 3 and meta["explained_variance"] > 0.5
    assert np.linalg.eigvalsh(estimate).min() > 0, "positive definite with 40 stocks and 60 days"
    error = lambda matrix: np.linalg.norm(matrix - truth) / np.linalg.norm(truth)  # noqa: E731
    assert error(estimate) < error(sample), "closer to the truth than the sample covariance"


def test_an_exponentially_weighted_estimate_follows_a_change_of_volatility():
    rng = np.random.default_rng(3)
    calm, storm = rng.normal(0, 0.005, size=(80, 4)), rng.normal(0, 0.03, size=(20, 4))
    returns = np.vstack([calm, storm])
    recent, meta = covariance(returns, "ewma", 1e-6, "test", half_life=10)
    flat, _ = covariance(returns, "sample", 1e-6, "test")
    assert np.trace(recent) > 2 * np.trace(flat), "the recent storm counts more"
    assert meta["effective_observations"] < 30
    same, _ = covariance(returns, "ewma", 1e-6, "test", half_life=1e9)
    assert np.allclose(same, flat, rtol=1e-6), "a flat weighting is the sample covariance"


def test_risk_model_settings_belong_to_their_model_and_serialize_away_when_unset():
    assert "risk_factors" not in PortfolioSpec(kind="min_variance").model_dump()
    with pytest.raises(ValueError, match="belongs to the factor_pca"):
        PortfolioSpec(kind="min_variance", risk_factors=3)
    with pytest.raises(ValueError, match="belongs to the ewma"):
        PortfolioSpec(kind="min_variance", covariance="factor_pca", half_life=10)


def test_an_ewma_left_without_a_window_reads_three_half_lives():
    # AB1a on r52, finding 142: a 40-session half-life over the default 63 sessions cut a third of the weight it gives.
    spec = PortfolioSpec(kind="min_variance", covariance="ewma", half_life=40)
    assert spec.risk_window == 120 and 0.5 ** (spec.risk_window / 40) <= 1 / 8
    assert PortfolioSpec.model_validate(spec.model_dump()).risk_window == 120, "a stored request keeps the window it ran with"
    assert PortfolioSpec(kind="min_variance", covariance="ewma", half_life=40, risk_window=63).risk_window == 63, "a window set by hand stands"
    assert PortfolioSpec(kind="min_variance", covariance="ewma").risk_window == 63 and PortfolioSpec(kind="min_variance").risk_window == 63
