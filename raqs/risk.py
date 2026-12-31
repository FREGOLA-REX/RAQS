"""Typed covariance estimates for distinct research objects, using sklearn."""

from __future__ import annotations

import numpy as np
from sklearn.covariance import OAS, LedoitWolf

from raqs.contracts import Refusal

# A statistical factor model keeps this many principal factors when none is declared (platform design §27.6 step 4).
RISK_FACTORS = 5


def structural_covariance(
    frame,
    pool,
    codes,
    *,
    through_date: str,
    metadata: dict | None = None,
    risk_window: int = 252,
    min_observations: int = 20,
    regularization: float = 1e-6,
    object_name: str = "asset_open_to_open_returns",
    price_field: str = "open",
    exposure_cache: dict | None = None,
):
    """Low-rank Barra-style structural multi-factor risk model returning `(StructuralRisk, metadata)`."""
    from raqs.factor_risk import build_structural_risk_from_frames

    sr = build_structural_risk_from_frames(
        frame,
        pool,
        codes,
        through_date=through_date,
        metadata=metadata,
        risk_window=risk_window,
        min_observations=min_observations,
        regularization=regularization,
        price_field=price_field,
        exposure_cache=exposure_cache,
    )
    meta = {
        "object": object_name,
        **sr.summary,
        "shrinkage": 0.0,
    }
    return sr, meta


def covariance(samples, kind, regularization, object_name, factors=None, half_life=None, *, structural_inputs=None):
    """A covariance of `samples` (rows are observations): sample, shrunk (Ledoit-Wolf, OAS), exponentially weighted
    (`half_life` observations for a weight to halve: recent days count more), a statistical factor model (the
    `factors` largest principal components plus each series' own variance: fewer numbers to estimate when there are
    many series and few days), or a structural multi-factor risk model (`structural_multifactor`). Its eigenvalues
    are floored for a stable optimization."""
    if kind == "structural_multifactor":
        if structural_inputs is None:
            raise Refusal(
                "structural_risk_inputs",
                "structural_multifactor covariance requires causal market/attribute panel inputs",
            )
        sr, meta = structural_covariance(
            **structural_inputs,
            regularization=regularization,
            object_name=object_name,
        )
        dense = sr.dense()
        return dense, {**meta, "matrix": dense.tolist()}
    x = np.asarray(samples, dtype=float)
    if x.ndim != 2 or len(x) < 2 or not np.isfinite(x).all():
        raise Refusal("covariance_samples", "Covariance needs at least two complete finite observations")
    extra = {}
    if kind == "sample":
        matrix = np.atleast_2d(np.cov(x, rowvar=False, ddof=1))
        shrinkage = 0.0
    elif kind == "ewma":
        weights = 0.5 ** (np.arange(len(x))[::-1] / float(half_life or 21))
        weights /= weights.sum()
        centered = x - weights @ x
        # The weighted analogue of dividing by n - 1, so a flat weighting gives the sample covariance.
        matrix = np.atleast_2d((centered * weights[:, None]).T @ centered / (1 - float(weights @ weights)))
        shrinkage = 0.0
        extra = {"half_life": float(half_life or 21), "effective_observations": float(1 / (weights @ weights))}
    elif kind == "factor_pca":
        sample = np.atleast_2d(np.cov(x, rowvar=False, ddof=1))
        kept = max(1, min(int(factors or RISK_FACTORS), x.shape[1] - 1, len(x) - 1))
        values, vectors = np.linalg.eigh(sample)
        order = np.argsort(values)[::-1][:kept]
        loadings = vectors[:, order] * np.sqrt(np.maximum(values[order], 0))
        common = loadings @ loadings.T
        specific = np.maximum(np.diag(sample) - np.diag(common), np.diag(sample) * 1e-3)
        matrix = common + np.diag(specific)
        shrinkage = 0.0
        extra = {"factors": kept, "explained_variance": float(np.maximum(values[order], 0).sum() / max(np.trace(sample), 1e-300))}
    else:
        estimator = (LedoitWolf() if kind == "ledoit_wolf" else OAS()).fit(x)
        matrix, shrinkage = estimator.covariance_, float(estimator.shrinkage_)
    eigenvalues, eigenvectors = np.linalg.eigh(matrix)
    floor = max(float(np.trace(matrix)) / x.shape[1] * regularization, 1e-12)
    stable = (eigenvectors * np.maximum(eigenvalues, floor)) @ eigenvectors.T
    return stable, {
        "object": object_name,
        "kind": kind,
        "observations": len(x),
        "dimensions": x.shape[1],
        "shrinkage": shrinkage,
        "sample_rank": int(np.linalg.matrix_rank(x - x.mean(axis=0))),
        "minimum_raw_eigenvalue": float(eigenvalues.min()),
        "eigenvalue_floor": floor,
        **extra,
        "matrix": stable.tolist(),
    }
