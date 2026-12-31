"""Sample moments and numerical degeneracy, distinct from economic thresholds."""

import numpy as np
from scipy.stats import kurtosis, skew

from raqs.contracts import finite


def ic_summary(daily):
    pearson = [r["ic"] for r in daily if r["ic"] is not None and np.isfinite(r["ic"])]
    rank = [r["rank_ic"] for r in daily if r["rank_ic"] is not None and np.isfinite(r["rank_ic"])]
    mean = float(np.mean(pearson)) if pearson else None
    rank_mean = float(np.mean(rank)) if rank else None
    std, rank_std = sample_std(pearson, reference_scale=1), sample_std(rank, reference_scale=1)
    return {
        "ic": mean,
        "rank_ic": rank_mean,
        "icir": mean / std if std else None,
        "rank_icir": rank_mean / rank_std if rank_std else None,
        "ic_days": len(pearson),
        "label_pairs": sum(r["label_pairs"] for r in daily),
    }


def sample_std(values, reference_scale=0):
    x = np.asarray(values, dtype=float)
    if len(x) < 2:
        return 0.0
    deviation = float(np.std(x, ddof=1))
    scale = max(reference_scale, float(np.max(np.abs(x))), np.finfo(float).tiny)
    return 0.0 if deviation <= np.finfo(float).eps * scale * 100 else deviation


def moments(values, reference_scale=1):
    x = np.asarray(values, dtype=float)
    deviation = sample_std(x, reference_scale)
    return {
        "observations": len(x),
        "mean": float(x.mean()) if len(x) else None,
        "sample_std": deviation,
        "skewness": float(skew(x, bias=False)) if deviation and len(x) >= 3 else None,
        "kurtosis": float(kurtosis(x, fisher=False, bias=False)) if deviation and len(x) >= 4 else None,
    }


def hac_mean(values, lags):
    """Existing intercept-only mean inference, shared by full-period, paired and read-only views."""
    values = np.asarray(values)
    row = {"observations": len(values), "mean": finite(values.mean()) if len(values) else None, "standard_error": None, "t_statistic": None, "p_value": None, "lower": None, "upper": None, "inference_status": "insufficient_hac_span"}
    if len(values) >= lags + 2 and sample_std(values, reference_scale=1):
        from statsmodels.regression.linear_model import OLS

        fit = OLS(values, np.ones((len(values), 1))).fit(cov_type="HAC", cov_kwds={"maxlags": lags}, use_t=True)
        low, high = fit.conf_int(alpha=0.05)[0]
        row.update(standard_error=finite(fit.bse[0]), t_statistic=finite(fit.tvalues[0]), p_value=finite(fit.pvalues[0]), lower=finite(low), upper=finite(high), inference_status="measured")
    return row
