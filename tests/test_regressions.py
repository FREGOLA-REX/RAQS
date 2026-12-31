import copy

import numpy as np
import pytest

from raqs.contracts import Refusal
from raqs.regressions import diagnose


@pytest.fixture
def regression_panel():
    rng = np.random.default_rng(991)
    panel = []
    for day in range(30):
        for instrument in range(40):
            one, two = rng.normal(size=2)
            target = (0.2 + 0.01 * np.sin(day)) * one - 0.3 * two + rng.normal(0, 0.03)
            panel.append({"date": f"2024-01-{day + 1:02d}", "instrument": f"TEST{instrument}",
                          "eligible": True, "features": {"one": one, "two": two},
                          "raw_features": {"one": one, "two": two}, "label": target,
                          "attributes": {"industry": f"S{instrument % 4}", "market_cap": (instrument + 1) * 1e8}})
    return {"panel": panel, "protocol": {"horizon": 1}, "factor_evaluation": {"label": "known synthetic regression mechanism, not market evidence"}}


def test_cross_section_hac_multiple_testing_and_actual_controls(regression_panel):
    result = diagnose(regression_panel, {"controls": ["industry", "log_market_cap"], "weighting": "market_cap"})
    assert result["status_counts"] == {"fitted": 30}
    assert result["observations"] == 1200
    summary = {r["feature"]: r for r in result["summary"]}
    assert summary["one"]["mean_coefficient"] == pytest.approx(0.2, abs=0.015)
    assert summary["two"]["mean_coefficient"] == pytest.approx(-0.3, abs=0.015)
    assert all(r["hac_lags"] == 5 and r["adjusted_p_value"] >= r["p_value"] for r in result["summary"])
    assert any(r["feature"] == "log_market_cap" for r in result["coefficients"])
    assert result["vif"]


def test_pooled_two_way_cluster_covariance_is_distinct_and_retained(regression_panel):
    result = diagnose(regression_panel, {"role": "pooled", "covariance": "cluster_two_way"})
    assert result["fits"][0]["clusters"] == {"dates": 30, "instruments": 40}
    assert result["fits"][0]["covariance"] == "cluster_two_way"
    assert result["summary"][0]["standard_error"] is not None
    assert result["fits"][0]["r2"] > 0.9


def test_rank_deficiency_missing_historical_controls_and_unmatured_labels(regression_panel):
    broken = copy.deepcopy(regression_panel)
    for row in broken["panel"]:
        row["features"]["two"] = row["features"]["one"] * 2
    result = diagnose(broken, {})
    assert result["status_counts"] == {"rank_deficient": 30}
    assert result["summary"] == [] and result["coefficients"] == []
    broken = copy.deepcopy(regression_panel)
    for row in broken["panel"]:
        row["attributes"] = {}
    with pytest.raises(Refusal, match="regression_samples"):
        diagnose(broken, {"controls": ["industry"]})
    broken = copy.deepcopy(regression_panel)
    for row in broken["panel"][-40:]:
        row["label"] = None
    result = diagnose(broken, {})
    assert result["observations"] == 1160
    assert result["excluded_missing_rows"] == 40
    assert result["status_counts"] == {"fitted": 29}
