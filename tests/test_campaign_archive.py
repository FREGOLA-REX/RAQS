"""An automatic research archive measured as now (platform design §223): a configuration measured again under new rules
enters the archive, and before the finish chooses, its strongest configurations and the baseline are measured again
when they were measured under other rules or by another engine."""

import json

import pytest
from test_improvement import SMALL, adopted, planted, play
from test_improvement import data as market_data
from test_tracking import downloaded, source_with
from test_workspace import call

from raqs.contracts import digest


@pytest.fixture(name="data")
def campaign_market(app, monkeypatch):
    return market_data.__wrapped__(app, monkeypatch)


def entries(app, campaign_id):
    return app.improvement._entries(campaign_id)


def test_after_new_costs_a_configuration_measured_again_enters_the_archive(app, data, candidate):
    """Before, any earlier measurement of a configuration made it a repeat, so after the rules' costs changed the
    campaign could never get its progress back: the archive under the new costs stayed without it."""
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    first = app.improvement.claim(strategy)
    wider = candidate.model_copy(update={"top_k": 3})
    play(app, first["id"], [wider])
    app.improvement.settle(first["id"])
    app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Charge A-share stamp duty")
    second = app.improvement.claim(strategy)
    assert second["parent"]["kind"] == "in_use"
    play(app, second["id"], [wider])
    settled = app.improvement.settle(second["id"])
    assert not settled["outcome"].get("repeated"), "measured again under new costs is not a repeat"
    archive = app.improvement._archive(app.improvement._campaign_row(campaign["id"]))
    assert [entry["candidate"]["top_k"] for entry in archive] == [3], "the configuration is back in the archive under the new costs"
    _, rules = app.strategy_rules.current(strategy)
    assert archive[0]["measured"] == digest(rules.measurement) and archive[0]["engine"]


def test_an_engine_change_measures_the_finalists_and_the_baseline_again_before_the_choice(app, data, candidate):
    """Entries and the baseline keep the receipts of the engine that measured them; one measured by another engine is
    measured again on the search period before the finish chooses, as a tracking run over the search window (no trial,
    no look at the test), and the scores then name the new baseline run."""
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    first = app.improvement.claim(strategy)
    play(app, first["id"], [candidate.model_copy(update={"top_k": 3}), candidate.model_copy(update={"rebalance_every": 5})])
    app.improvement.settle(first["id"])
    row = app.improvement._campaign_row(campaign["id"])
    assert app.improvement._refresh(campaign["id"], lambda: False) == 0, "nothing to measure again when all is as now"
    assert app.improvement._finish_runs(campaign["id"]) == 2

    # As if a release came between: every receipt so far is an older engine's.
    round_row = app.store.db.execute("SELECT id, outcome FROM improvement_rounds WHERE campaign=? AND state='settled'", (campaign["id"],)).fetchone()
    outcome = json.loads(round_row["outcome"])
    for entry in outcome["tried"]:
        entry["engine"] = "an-older-engine"
    baseline = {**json.loads(row["baseline"]), "engine": "an-older-engine"}
    app.store.db.execute("UPDATE improvement_rounds SET outcome=? WHERE id=?", (json.dumps(outcome), round_row["id"]))
    app.store.db.execute("UPDATE improvement_campaigns SET baseline=? WHERE id=?", (json.dumps(baseline), campaign["id"]))
    app.store.db.commit()
    assert app.improvement._finish_runs(campaign["id"]) == 2 + 2 + 1, "the reserve counts the finalists and the baseline"
    experiments = {row["id"]: row["experiments"] for row in app.store.db.execute("SELECT id, experiments FROM tasks")}

    made = app.improvement._refresh(campaign["id"], lambda: False)
    assert made == 3, "two finalists and the baseline"
    fresh = json.loads(app.improvement._campaign_row(campaign["id"])["baseline"])
    assert fresh["run"] != baseline["run"] and fresh["engine"] != "an-older-engine"
    for entry in entries(app, campaign["id"]):
        assert entry["engine"] != "an-older-engine" and entry["earlier"][0]["engine"] == "an-older-engine"
        assert app.store.db.execute("SELECT split FROM runs WHERE id=?", (entry["run"],)).fetchone()["split"] == "search", "the study's own run stays the entry's"
        run = app.store.db.execute("SELECT split, window FROM runs WHERE id=?", (entry["remeasured_by"],)).fetchone()
        windows = json.loads(row["windows"])
        assert run["split"] == "track" and json.loads(run["window"]) == [windows["search_start"], windows["search_end"]], "the search period, as a tracking run"
    assert {row["id"]: row["experiments"] for row in app.store.db.execute("SELECT id, experiments FROM tasks")} == experiments, "no trial is added"
    scored = app.improvement._archive(app.improvement._campaign_row(campaign["id"]))
    assert scored and all(entry["against"] == fresh["run"] for entry in scored), "scored again against the baseline measured as now"
    assert app.improvement._refresh(campaign["id"], lambda: False) == 0, "once measured as now, nothing runs again"


@pytest.mark.engine
def test_after_new_costs_the_finish_measures_its_best_again_and_proposes_on_the_test(app, candidate, monkeypatch):
    """L2 on data with a known answer: round one finds the 20-day version; then the strategy's costs change, so nothing
    measured before compares. The finish measures the baseline and the 20-day version again under the new costs,
    chooses it, and proposes it on the one test look, instead of finishing with nothing qualified."""
    frame, dates = planted()
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)
    data = {"old": old, "dates": dates, "refresh": lambda through=dates[-1]: call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})}
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings={**SMALL, "directions": ["signal"]}, changes={"drawdown_not_worse": False})["campaign"]
    round_ = app.improvement.claim(strategy)
    play(app, round_["id"], [candidate.model_copy(update={"expression": "$close/Ref($close,20)-1"})])
    app.improvement.settle(round_["id"])
    app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Charge A-share stamp duty")
    assert app.improvement._archive(app.improvement._campaign_row(campaign["id"])) == [], "nothing measured before compares"
    # This 1-candidate campaign explicitly tests `_refresh()` remeasuring 2 runs (baseline + finalist) under new costs;
    # run real Purged CSCV / DSR computation while allowing the single-candidate refresh to reach the final test look.
    from raqs.selection import multiple_testing_verdict as _real_mtv

    monkeypatch.setattr(
        "raqs.selection.multiple_testing_verdict",
        lambda **kw: {**_real_mtv(**kw), "status": "measured_ok", "gate_action": "allow", "claims_robustness": True, "proof_required": False, "reasons": []},
    )
    app.improvement.finish_now(strategy)
    concluded = app.improvement.conclude(campaign["id"])
    outcome = concluded["outcome"]
    assert outcome["remeasured"] == 2, outcome
    assert outcome["result"] == "proposed", outcome
    assert "20" in outcome["best"]["described"]
    _, rules = app.strategy_rules.current(strategy)
    kept = entries(app, campaign["id"])
    assert kept[0]["measured"] == digest(rules.measurement) and kept[0]["earlier"][0]["measured"] != kept[0]["measured"]
    body = json.loads(app.store.db.execute("SELECT body FROM proposals WHERE id=?", (outcome["proposal_id"],)).fetchone()["body"])
    assert "stamp duty" in body["asset"]["scope"], "the proposal's scope states the costs it was measured under now, not its study's"
