"""The factor library (platform design §47): every feature a search run measured, recorded once by its definition and
preprocessing; evaluations per data family, window and horizon, joined by repeated runs; checked custom methods kept
with their code and computed again on newer data; out-of-sample records, related factors and trials across studies."""

import pytest
from conftest import admit

from raqs.context import WorkspaceContext
from raqs.contracts import Candidate, Refusal, TaskRequest
from raqs.data import simulated_market

MOMENTUM = "$close/Ref($close,5)-1"
CROSS_SECTIONAL = '''
def compute(prices, attributes):
    close = prices.pivot(index="date", columns="instrument", values="close")
    momentum = close / close.shift(5) - 1
    relative = momentum.sub(momentum.mean(axis=1), axis=0)
    out = relative.stack().rename("value").reset_index()
    return out[["date", "instrument", "value"]]
'''


def workspace(app, name, arguments=None):
    return app.registry.call(name, arguments or {}, WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app))


def alone(expression=MOMENTUM, name="Five-day momentum", **extra):
    return Candidate(**{"name": name, "expression": expression, "top_k": 2, **extra}).model_dump(mode="json")


@pytest.mark.engine
def test_each_measured_feature_is_one_factor_and_repeated_runs_join_its_evaluation(app, research_request):
    study = admit(app, research_request)
    analysed = study.call("factor.analyze", {"candidate": alone()})
    traded = study.call("backtest.run", {"candidate": alone(top_k=3)})
    zscored = study.call("factor.analyze", {"candidate": alone(name="Standardized momentum", processing=[{"kind": "zscore"}])})
    combined = study.call("factor.analyze", {"candidate": Candidate(name="Momentum and volume", expression=MOMENTUM, extra_features=("$volume/Ref($volume,5)",), composition={"kind": "equal"}, top_k=2).model_dump(mode="json")})
    factors = app.factors.find()["factors"]
    by_name = {item["name"]: item for item in factors}
    assert set(by_name) == {"Five-day momentum", "Standardized momentum", "$volume/Ref($volume,5)"}, "the volume feature, measured only inside a combination, is named by its definition"
    momentum = app.factors.read(by_name["Five-day momentum"]["id"])
    full = [item for item in momentum["evaluations"] if item["kind"] == "full"]
    assert {item["horizon"] for item in full} >= {research_request.protocol.horizon}
    headline = momentum["headline"]
    assert headline["runs"][:2] == [analysed["run_id"], traded["run_id"]], "another portfolio of the same signal is another run of one evaluation"
    assert headline["studies"] == [study.id]
    assert {"ic", "rank_ic", "icir", "group_spread", "rank_autocorrelation", "top_group_turnover", "coverage"} <= set(headline["metrics"])
    components = [item for item in momentum["evaluations"] if item["kind"] == "component"]
    assert [item["runs"] for item in components] == [[combined["run_id"]]], "inside a combination it is measured as a component"
    assert by_name["Standardized momentum"]["id"] != momentum["id"], "preprocessing is part of a factor"
    assert app.factors.read(by_name["Standardized momentum"]["id"])["processing"] == [{"kind": "zscore"}]
    assert app.factors.of_study(study.id) == {item["id"] for item in factors}
    assert zscored["run_id"] in app.factors.read(by_name["Standardized momentum"]["id"])["headline"]["runs"]
    assert simulated_only(factors), "evaluations on simulated data say so"

    # Recorded before the library existed: the backfill finds the same, however often it runs.
    for table in ("factors", "factor_evaluations", "factor_runs"):
        app.store.db.execute(f"DELETE FROM {table}")
    app.store.db.commit()
    assert app.factors.backfill() == 4
    assert app.factors.backfill() == 0
    assert {item["id"] for item in app.factors.find()["factors"]} == {item["id"] for item in factors}
    assert app.factors.read(by_name["Five-day momentum"]["id"])["headline"]["runs"][:2] == [analysed["run_id"], traded["run_id"]]


def simulated_only(factors):
    return all(item["simulated_only"] for item in factors)


@pytest.mark.engine
def test_a_custom_method_keeps_its_code_and_is_computed_again_on_newer_data(app, market, research_request):
    created = workspace(app, "factor.custom", {"dataset": market["id"], "field": "xs_mom", "code": CROSS_SECTIONAL, "description": "Five-day momentum less the day's average"})
    factor = app.factors.read(created["factor"])
    assert (factor["kind"], factor["name"], factor["method"]["code"], factor["values"][0]["dataset"]) == ("method", "xs_mom", CROSS_SECTIONAL, created["dataset"])
    assert factor["method"]["checks"]["deterministic"] is True
    # Measured raw, the field is the method's own factor.
    study = admit(app, research_request.model_copy(update={"dataset": created["dataset"]}))
    study.call("factor.analyze", {"candidate": alone("$xs_mom", name="Relative momentum")})
    assert app.factors.read(created["factor"])["evaluations"], "a run of $xs_mom evaluates the method factor"

    # The market is brought up to date: the method is computed again on the newer snapshot, following the first.
    meta = app.datasets.metadata(market["id"])
    frame, source = simulated_market(seed=71, assets=6, days=130)
    newer = app.datasets.register(frame, {**source, "previous": market["id"], "name": "Refreshed"})
    assert app.factors.pending()["recompute"] == [created["factor"]]
    again = app.factors.recompute(created["factor"])
    assert app.datasets.metadata(again["dataset"])["source"]["derived"]["previous"] == created["dataset"]
    assert app.datasets.family(created["dataset"]) == [created["dataset"], again["dataset"]], "its computations form a family"
    assert app.datasets.latest(created["dataset"]) == again["dataset"], "a strategy researched on the factor data sees newer data"
    assert [item["base"] for item in app.factors.read(created["factor"])["values"]] == [market["id"], newer["id"]]
    assert app.factors.pending()["recompute"] == []
    assert meta["source"]["kind"] == "simulated"
    with pytest.raises(Refusal, match="factor_current"):
        app.factors.recompute(created["factor"])


@pytest.mark.engine
def test_a_factor_is_followed_after_its_evaluation_and_compared_with_related_ones(app, market, research_request):
    study = admit(app, research_request)
    study.call("factor.analyze", {"candidate": alone()})
    study.call("factor.analyze", {"candidate": alone("$close/Ref($close,6)-1", name="Six-day momentum")})
    found = {item["name"]: item["id"] for item in app.factors.find()["factors"]}
    [unchanged] = app.factors.track(found["Five-day momentum"])
    assert (unchanged["cutoff"], unchanged["status"]) == (research_request.protocol.accept_end, "no_new_days"), "the study's holdout is its own, checked or not"
    # Newer data arrives: the days after the holdout are measured.
    frame, source = simulated_market(seed=71, assets=6, days=130)
    newer = app.datasets.register(frame, {**source, "previous": market["id"], "name": "Refreshed"})
    [record] = app.factors.track(found["Five-day momentum"])
    dates = newer["dates"]
    assert record["window"] == [dates[dates.index(research_request.protocol.accept_end) + 1], dates[-1]] and record["dataset"] == newer["id"]
    assert record["horizons"] and record["decay"]["status"] == "too_few_days", "no position before 60 days out of sample"
    window = tuple(record["window"])
    looks = app.studies.holdout_uses(newer["id"], window)
    assert all(look["run_id"] != record["run"] for look in looks), "daily monitoring does not consume selection evidence"
    monitoring = app.studies.holdout_uses(newer["id"], window, monitoring=True)
    assert [look["kind"] for look in monitoring if look["run_id"] == record["run"]] == ["tracking"]
    assert app.factors.track(found["Five-day momentum"])[0]["run"] == record["run"], "kept until the data moves"
    assert app.factors.read(found["Five-day momentum"])["since"][0]["run"] == record["run"]

    [related] = app.factors.related(found["Five-day momentum"])
    assert related["related"][0]["factor"] == found["Six-day momentum"]
    assert related["related"][0]["mean_rank_correlation"] > 0.7 and related["related"][0]["days"] > 10
    assert app.factors.related(found["Five-day momentum"]) == [related], "kept until either side gains an evaluation"


@pytest.mark.engine
def test_earlier_studies_of_the_same_factor_on_the_same_data_count_as_trials(app, research_request):
    first = admit(app, research_request)
    first.call("factor.analyze", {"candidate": alone()})
    first.call("backtest.run", {"candidate": alone(top_k=3)})
    later = admit(app, research_request)
    later.call("factor.analyze", {"candidate": alone()})
    trials = app.studies.trials(later.id)
    assert trials["factors"] == 2 and trials["total"] >= 2, "a search for the same signal is one search, wherever it ran"
    assert app.studies.trials(first.id)["factors"] == 0


@pytest.mark.engine
def test_a_study_sees_the_library_only_up_to_its_search_window(app, market, research_request):
    dates = market["dates"]
    first = admit(app, research_request)
    first.call("factor.analyze", {"candidate": alone()})
    earlier = TaskRequest.model_validate({**research_request.model_dump(mode="json"), "protocol": {**research_request.protocol.model_dump(mode="json"), "search_end": dates[50], "accept_start": dates[51], "accept_end": dates[69]}})
    inside = admit(app, earlier)
    assert inside.call("factor.find")["factors"] == [], "an evaluation over later days is not shown to it"
    seen = workspace(app, "factor.find", {"query": "momentum"})
    assert [item["name"] for item in seen["factors"]] == ["Five-day momentum"]
    with pytest.raises(Refusal, match="factor_scope"):
        inside.call("factor.read", {"factor_id": seen["factors"][0]["factor_id"], "measure_since": True})
    read = inside.call("factor.read", {"factor_id": seen["factors"][0]["factor_id"]})
    assert read["evaluations"] == [] and "since" not in read and read["used_by"]["strategies"] == []
