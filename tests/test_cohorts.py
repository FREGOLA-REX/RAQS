"""A research team's selection: members' nominations scored under their one shared measurement, every experiment
counted as a trial, selection bias estimated, and different measurements refused."""

import pytest
from conftest import admit

from raqs.cohorts import PAIRED, compare, leader_confidence, sealed
from raqs.contracts import Candidate, MetricConstraint, ObjectiveSpec, ObjectiveTerm, Refusal
from raqs.outputs import OutputSpec


def nominated(app, request, expression, name, extra=()):
    """A completed study whose nomination is the first of the given candidates."""
    study = admit(app, request)
    runs = [study.call("backtest.run", {"candidate": Candidate(name=f"{name}-{index}", expression=item, top_k=2).model_dump(mode="json")}) for index, item in enumerate((expression, *extra))]
    app.studies.finish(study.id, "Measured on search only.", [run["artifact_id"] for run in runs], [], runs[0]["run_id"])
    return {"study_id": study.id, "run_id": runs[0]["run_id"]}, runs


@pytest.mark.engine
def test_members_are_ranked_on_the_declared_objective_with_every_experiment_counted(app, research_request):
    first, runs_a = nominated(app, research_request, "$close/Ref($close,5)-1", "momentum", extra=("$close/Ref($close,10)-1",))
    second, runs_b = nominated(app, research_request, "Ref($close,5)/$close-1", "reversal")
    result = compare(app.store, [first, second])
    # The canonical comparison writer, not an arbitrary art-* id, establishes this output's measured standing.
    from raqs.outputs import OutputSpec

    saved = app.outputs.sync("cohort-output", None, [OutputSpec(key="ranking", title="Measured cohort", attachments=(f"comparison:{result['artifact_id']}",), at=1.0)])
    shown = app.outputs.describe(saved["outputs"][0])
    assert shown["labels"] == ["backtested", "simulated"]
    assert shown["attachments"][0]["title"] == "Ranking of 2 strategies"

    values = {item["study_id"]: item["objective"]["value"] for item in result["ranking"]}
    expected = {first["study_id"]: runs_a[0]["objective"]["value"], second["study_id"]: runs_b[0]["objective"]["value"]}
    assert values == expected, "each nomination is scored by the study's own objective evaluator"
    assert [item["rank"] for item in result["ranking"]] == [1, 2]
    assert result["ranking"][0]["objective"]["value"] >= result["ranking"][1]["objective"]["value"]
    assert result["winner"] == {"study_id": result["ranking"][0]["study_id"], "run_id": result["ranking"][0]["run_id"]}
    assert result["trials"] == 3, "the unnominated experiment counts as a trial too"
    assert result["diagnostics"]["status"] in {"measured", "no_identifiable_selection", "unavailable"}
    stored = app.store.artifact(result["artifact_id"])
    assert stored["ranking"] == result["ranking"] and app.store.artifact_meta(result["artifact_id"])["kind"] == "cohort_selection"
    if research_request.metric in PAIRED and not research_request.objective_function:
        confidence = result["ranking"][1]["leader_confidence"]
        assert confidence is None or 0 <= confidence <= 1, "how sure the ranking is, paired over the common days"
        assert "leader_confidence" not in result["ranking"][0]
        lead = result["ranking"][1]["paired"]
        assert lead["sessions"] > 0 and lead["first"] <= lead["last"], "compared on the sessions both recorded"
        assert lead["lead"] >= 0, "the leader leads by the objective it was ranked on"
        if lead["interval_90"]:
            assert lead["interval_90"][0] <= lead["interval_90"][1] and lead["ahead"] == confidence


@pytest.mark.engine
def test_fixed_rules_are_compared_on_the_sealed_window_each_evaluated_once(app, research_request):
    request = research_request.model_copy(update={"objective_function": ObjectiveSpec(
        terms=(ObjectiveTerm(metric="net_return"),),
        constraints=(MetricConstraint(metric="net_return", minimum=100),),
    )})
    rules = [
        nominated(app, request, "$close/Ref($close,5)-1", "momentum")[0],
        nominated(app, request, "Ref($close,5)/$close-1", "reversal")[0],
        nominated(app, request, "$close/Ref($close,10)-1", "longer momentum")[0],
    ]
    comparison = compare(app.store, rules)
    assert comparison["winner"] is None and all(not item["objective"]["feasible"] for item in comparison["ranking"])
    assert compare(app.store, rules[:1], allow_single=True)["winner"] is None
    order = [rule["study_id"] for rule in rules]
    with pytest.raises(Refusal, match="cohort_sealed"):
        sealed(app.store, order)
    for rule in rules:
        receipt = app.evaluate(rule["study_id"], rule["run_id"])
        assert app.store.artifact(receipt["artifact_id"], acceptance=True)["source_run"] == rule["run_id"]
        with pytest.raises(Refusal, match="accept_already_used"):
            app.evaluate(rule["study_id"], rule["run_id"])
    result = sealed(app.store, order)
    assert [member["study_id"] for member in result["members"]] == order
    assert len(result["pairs"]) == 3
    assert all(member["metrics"].get("net_return") is not None for member in result["members"])
    for pair in result["pairs"]:
        lead = pair["paired"]
        assert lead["sessions"] > 0 and lead["first"] >= request.protocol.accept_start
        assert lead["interval_90"][0] <= lead["interval_90"][1]
    assert app.store.artifact_meta(result["artifact_id"])["kind"] == "cohort_sealed"


def test_leader_confidence_pairs_daily_returns():
    """Paired days: a member that earns more on most days is ahead with high confidence; a copy is not ahead of itself."""
    import numpy as np

    rng = np.random.default_rng(1)
    noise = rng.normal(0, 0.01, 250)

    def receipt(returns):
        account, rows = 1_000_000.0, []
        for day, value in enumerate(returns):
            account *= 1 + value
            rows.append({"date": f"d{day:03d}", "account": account, "bench": 0.0})
        return {"protocol": {"initial_cash": 1_000_000.0}, "daily": rows}

    better, worse = receipt(noise + 0.002), receipt(noise)
    assert leader_confidence(better, worse, "net_return") > 0.95
    assert leader_confidence(better, worse, "sharpe") > 0.95
    assert leader_confidence(worse, worse, "net_return") == 0.0


@pytest.mark.engine
def test_different_measurements_unfinished_studies_and_foreign_runs_are_refused(app, research_request):
    first, _ = nominated(app, research_request, "$close/Ref($close,5)-1", "momentum")
    costly = research_request.model_copy(update={"protocol": research_request.protocol.model_copy(update={"fee_bps": 30})})
    other, _ = nominated(app, costly, "Ref($close,5)/$close-1", "reversal")
    with pytest.raises(Refusal, match="cohort_measurement"):
        compare(app.store, [first, other])
    running = admit(app, research_request)
    with pytest.raises(Refusal, match="cohort_unfinished"):
        compare(app.store, [first, {"study_id": running.id, "run_id": "run-x"}])
    second, _ = nominated(app, research_request, "Ref($close,5)/$close-1", "reversal")
    with pytest.raises(Refusal, match="cohort_candidate"):
        compare(app.store, [first, {"study_id": second["study_id"], "run_id": first["run_id"]}])
    with pytest.raises(Refusal, match="cohort_size"):
        compare(app.store, [first])


@pytest.mark.engine
def test_the_workspace_compares_existing_studies_by_their_nominations(app, research_request):
    from test_workspace import call

    first, _ = nominated(app, research_request, "$close/Ref($close,5)-1", "momentum")
    second, _ = nominated(app, research_request, "Ref($close,5)/$close-1", "reversal")
    result = call(app, "study.compare", {"members": [{"study_id": first["study_id"]}, {"study_id": second["study_id"]}]})
    assert {item["run_id"] for item in result["ranking"]} == {first["run_id"], second["run_id"]}, "each study's own nomination is compared"
    assert result["evidence_ref"] == result["artifact_id"] and result["trials"] == 2
    # The ranking is the engine's record; the reply or work that asked for it carries it as an attachment (§46).
    assert "output_id" not in result
    app.outputs.sync("11", None, [OutputSpec(key="reply:e4", title="Momentum against reversal", attachments=(f"comparison:{result['artifact_id']}",), at=1.0)])
    attached = app.outputs.list()["outputs"][0]
    assert attached["labels"][0] == "backtested", "a ranking was measured by the platform"
    ranking = app.outputs.describe(attached["id"])["attachments"][0]
    assert ranking["title"] == "Ranking of 2 strategies" and ranking["ranking"]["ranking"] == result["ranking"], "it reads as the recorded ranking"


@pytest.mark.engine
def test_searches_without_a_nomination_count_and_short_windows_use_fewer_blocks(app, research_request):
    dates = app.datasets.metadata(research_request.dataset)["dates"]
    short = research_request.model_copy(update={"protocol": research_request.protocol.model_copy(update={"search_end": dates[60], "accept_start": dates[61]})})
    first, _ = nominated(app, short, "$close/Ref($close,5)-1", "momentum")
    second, _ = nominated(app, short, "Ref($close,5)/$close-1", "reversal")
    empty = admit(app, short)
    noise = empty.call("backtest.run", {"candidate": Candidate(name="noise", expression="$close/Ref($close,3)-1", top_k=2).model_dump(mode="json")})
    app.studies.finish(empty.id, "Nothing worth nominating.", [noise["artifact_id"]], [])
    result = compare(app.store, [first, second], (empty.id,))
    assert result["trials"] == 3, "the unnominated search counts as a trial"
    assert result["diagnostics"]["partitions"] < 8 and result["diagnostics"]["dsr"] is not None, result["diagnostics"]


@pytest.mark.engine
def test_a_candidate_refused_before_running_does_not_use_the_budget(app, research_request):
    study = admit(app, research_request.model_copy(update={"budget": research_request.budget.model_copy(update={"experiments": 1})}))
    huge = "+".join(["$close"] * 120)  # within the length limit, over the node limit
    with pytest.raises(Refusal, match="expression_complexity"):
        study.call("backtest.run", {"candidate": Candidate(name="huge", expression="$close", top_k=2).model_dump(mode="json") | {"expression": huge}})
    assert app.store.task(study.id)["experiments"] == 0
    run = study.call("backtest.run", {"candidate": Candidate(name="ok", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")})
    assert run["metrics"]["net_return"] is not None and app.store.task(study.id)["experiments"] == 1


def test_a_run_s_evidence_comes_from_its_own_days():
    """The Sharpe range its days support, how often it stays ahead of the universe, its return with costs doubled, and
    how often a featured run stays ahead of it, each checked against figures computed by hand."""
    import numpy as np

    from raqs.cohorts import evidence

    rng = np.random.default_rng(3)
    noise = rng.normal(0, 0.01, 300)

    def receipt(returns, bench, cost):
        account, rows = 1_000_000.0, []
        for day, (value, level) in enumerate(zip(returns, bench)):
            account *= 1 + value
            # Receipts record each day's cost as a share of the previous day's equity.
            rows.append({"date": f"d{day:03d}", "account": account, "bench": level, "cost": cost})
        return {"protocol": {"initial_cash": 1_000_000.0}, "daily": rows}

    strong = receipt(noise + 0.003, noise, 0.0005)
    weak = receipt(noise, noise, 0.0005)
    found = evidence(strong, strong, "net_return")
    low, high = found["sharpe_interval"]
    realized = (noise + 0.003).mean() / (noise + 0.003).std(ddof=1) * np.sqrt(252)
    assert low < realized < high, "the range holds the Sharpe ratio actually earned"
    assert found["ahead_of_universe"] > 0.95
    doubled = np.prod(1 + (noise + 0.003) - 0.0005) - 1
    assert abs(found["net_return_double_costs"] - doubled) < 1e-9, "each day's cost charged once more against the day's opening equity"
    assert "featured_ahead" not in found, "a run is not compared with itself"
    behind = evidence(weak, strong, "net_return")
    assert behind["featured_ahead"] > 0.95
    low, high = behind["featured_difference"]
    lead = np.prod(1 + noise + 0.003) - np.prod(1 + noise)
    assert 0 < low < lead < high, "the same resamples: a lead in over 95% of them has its 90% range above zero"
    from raqs.cohorts import lead as lead_of

    assert lead_of(strong, strong, "sharpe") == {"ahead": 0.0, "difference_interval": [0.0, 0.0]}, "a run never leads itself"


def test_resampling_fraction_is_not_an_observed_day_win_rate_and_carries_its_unit():
    from raqs.cohorts import evidence

    returns = [-0.001] * 120
    returns[60] = 0.4
    account, daily = 1000.0, []
    for day, value in enumerate(returns):
        account *= 1 + value
        daily.append({"date": f"d{day:03d}", "account": account, "bench": 0.0, "cost": 0.0})
    found = evidence({"protocol": {"initial_cash": 1000.0}, "daily": daily})
    observed_day_fraction = sum(value > 0 for value in returns) / len(returns)
    assert observed_day_fraction == 1 / 120
    assert 0.5 < found["ahead_of_universe"] < 0.8
    assert found["ahead_of_universe"] - observed_day_fraction > 0.4
    assert found["definitions"]["ahead_of_universe"]["unit"] == "fraction_of_paired_resamples"
    assert "not observed days" in found["definitions"]["ahead_of_universe"]["meaning"]
    short = evidence({"protocol": {"initial_cash": 1000.0}, "daily": daily[:1]})
    assert short["ahead_of_universe"] is None
    assert short["definitions"]["ahead_of_universe"] == found["definitions"]["ahead_of_universe"]


def test_reference_uncertainty_is_relative_wealth_and_requires_recorded_observations():
    import copy

    from raqs.cohorts import evidence

    # Constant paired returns give a known ratio on every resample, distinct from a return difference.
    account, daily = 1000.0, []
    for day in range(30):
        account *= 1.01
        daily.append({"date": f"d{day:03}", "account": account, "bench": .02})
    receipt = {"protocol": {"initial_cash": 1000.0}, "daily": daily}
    before = copy.deepcopy(receipt)
    shown = evidence(receipt)
    expected = (1.01/1.02)**30-1
    assert shown["relative_wealth_return"] == pytest.approx(expected)
    assert shown["relative_wealth_interval"] == pytest.approx([expected,expected])
    assert abs(expected-(1.01**30-1.02**30)) > .1
    assert receipt == before
    for row in daily:
        row["bench"] = .01
    equal = evidence(receipt)
    assert equal["relative_wealth_interval"] == pytest.approx([0.,0.], abs=1e-12)
    assert evidence({**receipt,"daily":daily[:1]})["relative_wealth_interval"] is None
    daily[0]["bench"] = None
    missing = evidence(receipt)
    assert missing["relative_wealth_return"] is None and missing["relative_wealth_interval"] is None


def test_a_run_s_calendar_years_and_cash_share_come_from_its_own_days():
    from raqs.cohorts import evidence

    days = ["2024-12-30", "2024-12-31", "2025-01-02", "2025-01-03"]
    returns, bench = [0.01, -0.02, 0.03, 0.01], [0.0, 0.01, -0.01, 0.02]
    account, rows = 1_000_000.0, []
    for day, value, level in zip(days, returns, bench):
        account *= 1 + value
        rows.append({"date": day, "account": account, "bench": level, "cost": 0.0})
    for row, cash in zip(rows, [0.5, 0.1, 0.1, 0.1]):
        row["cash"] = cash * row["account"]
    found = evidence({"protocol": {"initial_cash": 1_000_000.0}, "daily": rows})
    assert abs(found["cash_weight"]["mean"] - 0.2) < 1e-12 and found["cash_weight"]["max"] == 0.5
    years = found["years"]
    assert [(row["year"], row["start"], row["end"]) for row in years] == [("2024", "2024-12-30", "2024-12-31"), ("2025", "2025-01-02", "2025-01-03")]
    assert abs(years[0]["net_return"] - (1.01 * 0.98 - 1)) < 1e-12 and abs(years[1]["universe_return"] - (0.99 * 1.02 - 1)) < 1e-12
    assert "cash_until" not in found, "invested from its first day"


def test_a_run_that_waited_in_cash_for_its_signal_says_until_when_and_what_the_universe_did_meanwhile():
    """Finding 108: a long lookback's run holds only cash until its signal has a value, and its return and lead over the
    universe include that stretch."""
    from raqs.cohorts import evidence

    days = ["2023-03-01", "2023-03-02", "2023-03-03", "2023-03-06"]
    bench = [-0.02, -0.03, 0.01, 0.02]
    rows = [{"date": day, "account": 1_000_000.0, "cash": 1_000_000.0, "bench": level, "cost": 0.0} for day, level in zip(days, bench)]
    rows[2]["cash"] = rows[3]["cash"] = 50_000.0
    found = evidence({"protocol": {"initial_cash": 1_000_000.0}, "daily": rows})
    assert found["cash_until"]["date"] == "2023-03-03" and found["cash_until"]["sessions"] == 2
    assert abs(found["cash_until"]["universe_return"] - (0.98 * 0.97 - 1)) < 1e-12, "the universe fell 4.9% while it waited"
    never = evidence({"protocol": {"initial_cash": 1_000_000.0}, "daily": [{**row, "cash": row["account"]} for row in rows]})
    assert never["cash_until"]["date"] is None and never["cash_until"]["sessions"] == 4


@pytest.mark.engine
def test_a_team_selection_is_a_recorded_ranking_its_team_output_carries(app, research_request, tmp_path):
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    first, _ = nominated(app, research_request, "$close/Ref($close,5)-1", "momentum")
    second, _ = nominated(app, research_request, "Ref($close,5)/$close-1", "reversal")
    with TestClient(create_service(tmp_path, app.settings)) as client:
        response = client.post("/v1/cohorts", json={"members": [first, second]})
        assert client.post("/v1/cohorts", json={"members": [first, second], "conversation": "11"}).status_code == 422, "the ranking names no output of its own"
    assert response.status_code == 200, response.text
    assert "output_id" not in response.json() and app.outputs.list()["total"] == 0, "the team's output, derived by the host, attaches it"
