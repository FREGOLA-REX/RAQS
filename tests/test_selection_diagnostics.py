import numpy as np
import pytest

from raqs.contracts import Refusal, canonical
from raqs.selection import analyze, cscv, deflated_sharpe, probabilistic_sharpe


def cohort(request):
    rng = np.random.default_rng(19)
    days = [f"2026-01-{i:02}" for i in range(1, 25)]
    matrix = rng.normal(0, 0.01, size=(24, 4)) + [0.001, 0.002, -0.001, 0]
    receipts = []
    for j in range(4):
        accounts = request.protocol.initial_cash * np.cumprod(1 + matrix[:, j])
        receipts.append((f"source-{j}", {"dataset": request.dataset, "protocol": request.protocol.model_dump(), "split": "search",
                        "versions": {"qlib": "explicit-contract-simulation", "source": "same-code"}, "purpose": "backtest",
                        "candidate": {"name": f"C{j}", "expression": f"$close/Ref($close,{j + 1})"},
                        "daily": [{"date": d, "account": float(v)} for d, v in zip(days, accounts)],
                        "risk_audit": {"compliant": True}}))
    return receipts, matrix


def test_cscv_column_order_does_not_change_probability_and_degenerate_selection_stays_undefined():
    rng = np.random.default_rng(73)
    matrix = rng.normal(size=(80, 5))
    spec = {"partitions": 4, "min_per_partition": 10}
    result = cscv(matrix, spec)
    permuted = cscv(matrix[:, [3, 0, 4, 2, 1]], spec)
    assert result["pbo"] == permuted["pbo"] and result["valid_splits"] == 6
    zeros = cscv(np.zeros((80, 5)), spec)
    assert zeros["pbo"] is None and zeros["valid_splits"] == 0
    assert deflated_sharpe(np.zeros((80, 5)))["probability"] is None
    assert probabilistic_sharpe(np.ones(80)) is None
    values = rng.normal(0.01, 0.01, 100)
    assert probabilistic_sharpe(values) > 0.99 and probabilistic_sharpe(-values) < 0.01
    canonical(zeros)
    with pytest.raises(Refusal, match="selection_samples"):
        cscv(matrix[:8], spec)


def test_selection_uses_comparable_distinct_actual_trial_series_and_excludes_group_accounts(research_request):
    receipts, _ = cohort(research_request)
    spec = {"partitions": 4, "min_per_partition": 5}
    result = analyze(receipts, spec)
    assert result["cohort_size"] == 4 and result["observations"] == 24
    assert len(result["returns"]) == 24 and len(result["splits"]) == 6
    repeated = analyze([*receipts, ("repeat", receipts[0][1]), ("quantile", {**receipts[1][1], "purpose": "group"})], spec)
    assert repeated["pbo"] == result["pbo"] and repeated["dsr"] == result["dsr"]
    assert repeated["deduplicated_sources"] == ["repeat"]
    assert repeated["excluded_sources"][0]["reason"] == "separate_quantile_diagnostic_account"
    wrong = {**receipts[1][1], "versions": {"source": "different-code"}}
    with pytest.raises(Refusal, match="selection_measurement"):
        analyze([receipts[0], ("wrong", wrong)], spec)
    with pytest.raises(Refusal, match="selection_cohort"):
        analyze([receipts[0], ("violates", {**receipts[1][1], "risk_audit": {"compliant": False}})], spec)


def test_walk_forward_holds_the_trial_that_led_on_all_earlier_blocks_and_scores_the_rule():
    from raqs.selection import walk_forward

    rng = np.random.default_rng(5)
    matrix = rng.normal(0, 0.001, size=(40, 3))
    matrix[:20, 0] += 0.01  # trial 0 leads early; trial 2 leads late, by enough to overtake on all earlier data by block 3
    matrix[20:, 2] += 0.03
    blocks = np.array_split(np.arange(40), 4)
    result = walk_forward(matrix, blocks, "mean")
    assert [fold["selected_column"] for fold in result["folds"]] == [0, 0, 2]
    assert result["rows"].tolist() == list(range(10, 40)), "only blocks after the first are out of sample"
    assert (result["columns"][:20] == 0).all() and (result["columns"][20:] == 2).all()
    assert result["folds"][0]["test_rank_percentile"] == 0.75, "the rule's pick ranked first of three in its block"


def test_selection_reports_walk_forward_against_an_equal_mix_and_the_hindsight_pick(research_request):
    receipts, matrix = cohort(research_request)
    result = analyze(receipts, {"partitions": 4, "min_per_partition": 5})
    walk = result["walk_forward"]
    assert walk["status"] == "measured" and walk["folds"] == 3 and walk["observations"] == 18
    assert set(walk["compound_return"]) == {"selected", "equal_weight_trials", "hindsight_best"}
    held = {row["date"]: row for row in result["walk_forward_returns"]}
    first = result["walk_forward_folds"][0]
    assert first["training_end"] < first["test_start"] and held[first["test_start"]]["candidate"] == first["candidate"]
    assert walk["compound_return"]["selected"] == pytest.approx(np.prod([1 + row["selected"] for row in result["walk_forward_returns"]]) - 1)
