import pandas as pd
import pytest

from raqs.factor_statistics import analyze, assign_groups
from raqs.factors import summarize


def test_quantile_groups_do_not_split_equal_scores_or_depend_on_future_label_availability():
    assert assign_groups(pd.Series([0] * 8 + [1, 2]), 5) is None
    scores = pd.Series(range(10), index=[f"S{i}" for i in range(10)])
    before = assign_groups(scores, 5)
    after = assign_groups(scores.sample(frac=1, random_state=3), 5)
    pd.testing.assert_series_equal(before.sort_index(), after.sort_index())
    assert before.loc["S9"] == 5 and before.loc["S0"] == 1


def test_signal_persistence_membership_changes_and_group_monotonicity_have_distinct_units():
    panel, groups, features = [], [], []
    for day, reverse in [("2026-01-02", False), ("2026-01-05", True)]:
        for i in range(10):
            signal = 9 - i if reverse else i
            panel.append({"date": day, "instrument": f"S{i}", "eligible": True, "signal": signal,
                          "attributes": {"industry": "A" if i < 5 else "B", "market_cap": 100 + i}})
        for g in range(1, 6):
            groups.append({"date": day, "group": g, "observations": 2, "mean_forward_return": g / 100})
        features.append({"date": day, "feature": "signal", "ic": 0.1 if reverse else 0.2,
                         "rank_ic": 0.2 if reverse else 0.3, "label_pairs": 10})
    result = analyze(panel, groups, features, 5)
    assert result["signal_stability"][0]["rank_autocorrelation"] is None
    assert result["signal_stability"][1]["rank_autocorrelation"] == pytest.approx(-1)
    assert result["signal_stability"][1]["top_group_membership_turnover"] == 1
    assert result["group_daily"][0]["monotonicity"] == pytest.approx(1)
    assert result["group_daily"][0]["high_minus_low_label_return"] == pytest.approx(0.04)
    assert result["group_summary"][4]["mean_forward_return"] == pytest.approx(0.05)
    assert result["feature_summary"][0]["label_pairs"] == 20
    assert len(result["signal_exposures"]) == 6


def test_missing_mature_labels_remain_missing_through_pandas_grouping_and_serialization():
    from raqs.contracts import canonical

    rows = pd.DataFrame([{"ic": 0.2, "rank_ic": 0.1, "label_pairs": 4},
                         {"ic": None, "rank_ic": None, "label_pairs": 0}]).to_dict("records")
    result = summarize(rows)
    assert result["ic"] == 0.2 and result["ic_days"] == 1 and result["icir"] is None
    canonical(result)
