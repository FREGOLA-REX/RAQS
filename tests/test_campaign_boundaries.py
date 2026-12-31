"""What a campaign counts and what its research may read (platform design §222): patience is about gain, a start no
person asked for waits for a fresh test, and records that reach into the test window are sealed inside its research."""

import json
import time

import pytest
from conftest import admit
from test_improvement import SMALL, adopted
from test_improvement import data as market_data
from test_workspace import call, workspace

from raqs.contracts import Refusal, canonical, digest


@pytest.fixture(name="data")
def campaign_market(app, monkeypatch):
    return market_data.__wrapped__(app, monkeypatch)


def settled(app, strategy, campaign, results):
    """Rounds of the campaign settled with these results, as the loop records them."""
    row = app.improvement._campaign_row(campaign)
    for index, result in enumerate(results, start=1):
        key = "round-" + digest({"strategy": strategy, "test": index})[:16]
        app.store.db.execute(
            "INSERT INTO improvement_rounds(id, strategy, number, rules, parent_version, direction, trigger, dataset, state, study_id, outcome, created, settled, windows, campaign, parent) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (key, strategy, 100 + index, row["rules"], row["parent_version"], "signal", "campaign", row["dataset"], "settled", None, canonical({"result": result, "reasons": []}), time.time(), time.time(), row["windows"], campaign, canonical({"index": index})),
        )
    app.store.db.commit()


def test_patience_passes_over_failed_rounds_rather_than_starting_again(app, data, candidate):
    """A failed round tells nothing about gain: with patience 2, no gain, a failure and no gain again end the campaign;
    before, the failure reset the count and N F N F … never ended it."""
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]["id"]
    settled(app, strategy, campaign, ["no_gain", "failed", "no_gain"])
    app.improvement._check(campaign)
    row = app.improvement._campaign_row(campaign)
    assert row["state"] == "finishing" and row["reason"] == "No better configuration was found in the last 2 rounds"


def test_three_failures_in_a_row_still_stop_a_campaign(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]["id"]
    settled(app, strategy, campaign, ["failed", "failed", "failed"])
    app.improvement._check(campaign)
    assert app.improvement._campaign_row(campaign)["state"] == "stopped"


def test_a_start_no_person_asked_for_waits_for_a_fresh_test(app, data, candidate, monkeypatch):
    """A schedule's request is no person asking now: it obeys the rule a campaign starting by itself does, instead of
    looking at the same test again with each request. A person may start one anyway (§32.4)."""
    strategy = adopted(app, data, candidate)
    first = app.improvement.start(strategy, settings=SMALL)["campaign"]["id"]
    app.improvement._end(first, "stopped", "Ended for the test", {"result": "stopped", "reasons": []})
    monkeypatch.setattr(app.improvement, "unattended", lambda strategy_id: "Waiting for newer data: a fresh test needs 60 trading days no work has looked at")
    scheduled = workspace(app)
    scheduled.origin = {"conversation": "41", "user": "41", "background": True}
    with pytest.raises(Refusal, match="campaign_not_due"):
        app.registry.call("improvement.run", {"strategy_id": strategy}, scheduled)
    started = call(app, "improvement.run", {"strategy_id": strategy})
    assert started["campaign"]["state"] == "running", "the user's own start goes ahead"


def test_inside_a_campaigns_research_records_reaching_its_test_are_sealed(app, data, candidate):
    """The researcher holds strategy_records and artifact readers; the brief withholds the test window, and now so do
    they (§222). Outside the campaign's research they read as before."""
    strategy = adopted(app, data, candidate)
    tracked = call(app, "strategy.record", {"strategy_id": strategy})
    artifact = tracked["record"]["artifact_id"] if tracked.get("record") and tracked["record"].get("artifact_id") else app.store.db.execute("SELECT artifact_id FROM runs WHERE split='track' AND status='completed' ORDER BY created DESC").fetchone()["artifact_id"]
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    app.improvement.attach(strategy, "52")
    research = workspace(app)
    research.origin = {"conversation": "53", "user": "52"}
    test_start = json.loads(app.improvement._campaign_row(campaign["id"])["windows"])["accept_start"]
    for name, arguments in (("strategy.records", {}), ("strategy.record", {"strategy_id": strategy}), ("artifact.read", {"artifact_id": artifact})):
        with pytest.raises(Refusal, match=f"campaign_test.*{test_start}"):
            app.registry.call(name, arguments, research)
    comparison = app.store.put({"test": {"net_return": 0.04}}, kind="strategy_comparison")
    with pytest.raises(Refusal, match="campaign_test"):
        app.registry.call("artifact.read", {"artifact_id": comparison}, research)
    with pytest.raises(Refusal, match="campaign_test"):
        app.registry.call("study.evaluate", {"study_id": "study-fixture"}, research)
    with pytest.raises(Refusal, match="campaign_test"):
        app.registry.call("factor.read", {"factor_id": "factor-0000000000000000", "measure_since": True}, research)
    elsewhere = workspace(app)
    elsewhere.origin = {"conversation": "60", "user": "60"}
    assert app.registry.call("strategy.records", {}, elsewhere)["strategies"]
    assert app.registry.call("artifact.read", {"artifact_id": artifact}, elsewhere)


def test_a_method_one_round_wrote_runs_in_the_rounds_after_it_and_nowhere_else(app, data, candidate):
    """C06 (§222): round two must replay its starting point, the best of round one, whose portfolio method round one
    wrote; the method's scope refused it and the round measured nothing. A campaign's rounds are one search, so the
    method runs in the rounds after it. A study outside the campaign still cannot use a method nobody adopted."""
    from test_custom_methods import INVERSE_VOLATILITY_HOLDINGS
    from test_improvement import play

    from raqs.contracts import PortfolioSpec, Protocol, TaskRequest

    strategy = adopted(app, data, candidate)
    app.improvement.start(strategy, settings=SMALL)
    first = app.improvement.claim(strategy)
    study = play(app, first["id"], [], finish=False)
    method = study.call("method.custom", {"layer": "portfolio", "code": INVERSE_VOLATILITY_HOLDINGS, "description": "Inverse volatility holdings at a declared investment."})["method_id"]
    held = candidate.model_copy(update={"name": "inverse volatility holdings", "top_k": 4, "portfolio": PortfolioSpec(kind="custom", method=method, parameters={"invest": 0.9}, risk_window=30, min_observations=10)})
    run = study.call("backtest.run", {"candidate": held.model_dump(mode="json")})
    app.studies.finish(study.id, "Searched.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured.", "findings": [], "limitations": [], "next_steps": []})
    app.improvement.settle(first["id"])
    second = app.improvement.claim(strategy)
    drafted = call(app, "study.draft", {"objective": "Find a better version.", "round": second["id"]})
    request = TaskRequest.model_validate(drafted["request"])
    later = admit(app, request)
    later.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    assert later.call("backtest.run", {"candidate": held.model_dump(mode="json")})["run_id"], "round two runs round one's method"
    kept = data["old"]["dates"]
    outside = admit(app, TaskRequest(objective="Another question.", dataset=data["old"]["id"], protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1])))
    with pytest.raises(Refusal, match="custom_method_scope"):
        outside.call("backtest.run", {"candidate": held.model_dump(mode="json")})
