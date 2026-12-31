"""Automatic research on an adopted strategy (platform design §32): campaigns under the strategy's rules, rounds drawn
from the archive, configurations scored by blocks of the search period against the version in use, budgets and patience
that finish a campaign, one look at the test when it does, and what learning may read."""

import json

import numpy as np
import pytest
from conftest import admit
from test_strategy_rules import market
from test_tracking import downloaded, source_with
from test_workspace import call

from raqs.contracts import Protocol, Refusal, TaskRequest
from raqs.selection import block_comparison, paired_confidence
from raqs.strategies import configuration

SMALL = {"experiments": 20, "round_experiments": 4, "patience": 2}


@pytest.fixture
def data(app, monkeypatch):
    """An earlier 100-day download to research on, and the 260 days a refresh brings, of the same data."""
    frame, dates = market(days=360)
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)

    def refresh(through=dates[-1]):
        return call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})

    return {"old": old, "dates": dates, "refresh": refresh}


def adopted(app, data, candidate, refresh=True, *, max_weight=None):
    """A strategy researched on the earlier download, adopted, with the newer data in (unless `refresh` is false)."""
    kept = data["old"]["dates"]
    proto_kwargs = {"train_end": kept[29], "search_start": kept[30], "search_end": kept[69], "accept_start": kept[70], "accept_end": kept[-1]}
    if max_weight is not None:
        proto_kwargs["max_weight"] = max_weight
    request = TaskRequest(
        objective="Measure five-day momentum after costs.",
        dataset=data["old"]["id"],
        protocol=Protocol(**proto_kwargs),
    )
    study = admit(app, request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id, "name": "Five-day momentum"})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    if refresh and app.datasets.latest(data["old"]["id"]) == data["old"]["id"]:
        data["refresh"]()
    return saved["asset_id"]


def play(app, round_id, variants, finish=True):
    """A round's study as the executing agent runs it: drafted with the round, its starting point first, then variants."""
    drafted = call(app, "study.draft", {"objective": "Find a better version.", "round": round_id})
    request = TaskRequest.model_validate(drafted["request"])
    study = admit(app, request)
    start = study.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    runs = [study.call("backtest.run", {"candidate": variant.model_dump(mode="json")}) for variant in variants]
    if finish:
        chosen = (runs or [start])[-1]
        app.studies.finish(study.id, "Searched.", [chosen["artifact_id"]], [], chosen["run_id"], {"verdict": "Variants measured.", "findings": [], "limitations": [], "next_steps": []})
    return study


def test_ranks_a_consistent_improvement_above_a_single_strong_block():
    rng = np.random.default_rng(3)
    baseline = rng.normal(0.0004, 0.01, 180)
    bench = rng.normal(0.0003, 0.009, 180)
    steady = baseline + 0.0006
    lucky = baseline.copy()
    lucky[:60] += 0.004
    lucky[60:] -= 0.0004
    for objective in ("excess_return", "net_return", "sharpe"):
        ahead, once = block_comparison(steady, baseline, bench, objective), block_comparison(lucky, baseline, bench, objective)
        assert len(ahead["blocks"]) == 3 and ahead["wins"] == 1.0 and ahead["lower"] > 0, objective
        assert once["wins"] == pytest.approx(1 / 3) and once["mean"] > 0, "one strong block lifts the mean but not the share of blocks"
    excess = block_comparison(steady, baseline, bench, "excess_return")["blocks"][0]
    compound = lambda r: float(np.prod(1 + r) - 1)  # noqa: E731
    block = slice(0, 60)
    assert excess["candidate"] == pytest.approx((1 + compound(steady[block])) / (1 + compound(bench[block])) - 1)
    assert len(block_comparison(rng.normal(0, 0.01, 400), baseline[:1].repeat(400), bench[:1].repeat(400), "net_return")["blocks"]) == 6, "never more than six blocks"


def test_the_one_look_at_the_test_says_how_sure_it_is():
    rng = np.random.default_rng(5)
    baseline, bench = rng.normal(0.0003, 0.01, 100), rng.normal(0.0002, 0.008, 100)
    clearly = baseline + 0.003
    assert paired_confidence(clearly, baseline, bench, "excess_return") == 1.0
    assert paired_confidence(baseline - 0.003, baseline, bench, "net_return") == 0.0
    assert paired_confidence(clearly, baseline, bench, "sharpe") > 0.99
    assert paired_confidence(baseline[:8], baseline[:8], bench[:8], "excess_return") is None, "too few days to resample"
    noisy = baseline + rng.normal(0, 0.008, 100)
    assert paired_confidence(noisy, baseline, bench, "excess_return") == paired_confidence(noisy, baseline, bench, "excess_return"), "the same days give the same answer"
    # Two versions with nothing between them: the confidence is about as often above 0.9 as a 10% test allows.
    nulls = []
    for seed in range(200):
        draws = np.random.default_rng(100 + seed)
        common = draws.normal(0.0003, 0.008, 100)
        nulls.append(paired_confidence(common + draws.normal(0, 0.008, 100), common + draws.normal(0, 0.008, 100), common, "excess_return", draws=800, seed=seed))
    assert 0.04 <= np.mean(np.array(nulls) >= 0.9) <= 0.16


@pytest.mark.engine
def test_a_campaign_runs_rounds_from_its_archive_and_looks_at_the_test_once_when_it_finishes(app, data, candidate):
    strategy = adopted(app, data, candidate)
    with pytest.raises(Refusal, match="campaign_missing"):
        app.improvement.claim(strategy)
    patient = {**SMALL, "patience": 5}
    draft = app.improvement.draft(strategy, settings=patient)
    assert draft["settings"]["experiments"] == 20 and draft["test_looks"] == [] and draft["running"] is None
    status = app.improvement.start(strategy, settings=patient)
    campaign = status["campaign"]
    windows = campaign["windows"]
    assert campaign["state"] == "running" and status["state"] == "on"
    with pytest.raises(Refusal, match="campaign_running"):
        app.improvement.start(strategy)

    # Round 1 starts from the version in use; its run is the campaign's baseline; nothing is proposed by a round.
    first = app.improvement.claim(strategy)
    assert first["index"] == 1 and first["parent"]["kind"] == "in_use"
    brief = app.improvement.brief(first["id"])
    assert brief["campaign_id"] == campaign["id"], "budget attribution uses the immutable campaign identity, not its display number"
    assert brief["rules"]["test"] == [windows["accept_start"], windows["accept_end"]] and "looked at once" in brief["summary"]
    variants = [candidate.model_copy(update={"top_k": k}) for k in (3, 4)] + [candidate.model_copy(update={"rebalance_every": 5})]
    study_one = play(app, first["id"], variants)
    assert "do not ask for input" in app.studies.brief(study_one.id)["round"], "the round's study measures; the campaign judges"
    settled = app.improvement.settle(first["id"])
    assert settled["outcome"]["result"] in ("improved", "no_gain") and len(settled["outcome"]["tried"]) == 3
    entry = settled["outcome"]["tried"][0]
    scored = next(iter(entry["scores"].values()))
    assert len(scored["cv"]["blocks"]) == 3 and scored["cv"]["blocks"][0]["start"] >= windows["search_start"] and scored["cv"]["blocks"][-1]["end"] <= windows["search_end"]
    assert app.assets.waiting(strategy) == [], "a round proposes nothing"
    view = app.improvement.campaign(campaign["id"])
    assert view["baseline"]["figures"]["trading_days"] > 0 and view["used"]["experiments"] == 4 and view["tried"] == 3
    assert view["earlier_looks"] == 0, "nothing looked at the test's days before the campaign"
    assert (view["best"] is not None) == (settled["outcome"]["result"] == "improved")

    # Round 2 starts from the archive when something qualifies; its study must start there.
    second = app.improvement.claim(strategy)
    assert second["index"] == 2 and second["direction"] != first["direction"], "untried directions come first"
    request = TaskRequest.model_validate(call(app, "study.draft", {"objective": "Vary the leader.", "round": second["id"]})["request"])
    lineage = json.loads(app.improvement._round_row(second["id"])["parent"])
    assert configuration(request.initial_candidate.model_dump(mode="json")) == configuration(lineage["parent"]["candidate"])
    assert request.budget.experiments == 4 + 2, "four backtests and two factor diagnostics to screen signals"
    second_brief = app.improvement.brief(second["id"])
    assert second_brief["overlaps"] == "", "the campaign's own searches are not earlier out-of-sample looks"
    assert second_brief["signals"][candidate.expression] == 4 and "Signals measured so far in this campaign: " in second_brief["summary"]
    assert "4 backtests and up to 2 factor diagnostics" in second_brief["summary"]
    wrong = request.model_copy(update={"initial_candidate": candidate.model_copy(update={"top_k": 7})})
    with pytest.raises(Refusal, match="starting candidate"):
        admit(app, wrong)
    play(app, second["id"], [candidate.model_copy(update={"top_k": 3, "rebalance_every": 5})])
    app.improvement.settle(second["id"])

    # Before the finish, nothing in the campaign ran on the test's days.
    test = (windows["accept_start"], windows["accept_end"])
    rounds = set(app.improvement.round_studies(strategy))
    assert not [use for use in app.studies.holdout_uses(windows["dataset"], test) if use["study_id"] in rounds]

    finishing = app.improvement.finish_now(strategy)["campaign"]
    assert finishing["state"] == "finishing" and finishing["reason"] == "You asked to finish now"
    with pytest.raises(Refusal, match="campaign_finishing"):
        app.improvement.claim(strategy)
    concluded = app.improvement.conclude(campaign["id"])
    outcome = concluded["outcome"]
    looks = [use for use in app.studies.holdout_uses(windows["dataset"], test) if use["study_id"] in rounds]
    assert concluded["state"] == "done" and outcome["diagnostics"]["trials"] > 0
    if outcome["result"] == "nothing_qualified":
        assert looks == [], "with nothing qualifying the test stays fresh"
    else:
        assert len(looks) == 2 and {tuple(use["overlap"]) for use in looks} == {test}, "the best and the version in use, once each, on the test"
        assert outcome["result"] in ("proposed", "not_confirmed") and outcome["best"]["qualified"]
        assert outcome["diagnostics"]["pbo"] is None or 0 <= outcome["diagnostics"]["pbo"] <= 1
        if outcome["result"] == "proposed":
            [waiting] = app.assets.waiting(strategy)
            proposal = app.assets.proposal(waiting)
            assert waiting == outcome["proposal_id"] and "cross-validation" in proposal["body"]["rationale"]
            listed = next(item for item in app.assets.proposals("draft") if item["id"] == waiting)
            assert app.strategy_rules.comparison(listed)["current"] and app.strategy_rules.comparison(listed)["verdict"]["better"]
            assert app.improvement.status(strategy)["next"] == {"due": False, "why": "A better version waits for your decision"}
            assert app.improvement.draft(strategy)["waiting"] == [waiting], "starting again is the user's call; the card says one waits"
        else:
            assert outcome["reasons"] and app.assets.waiting(strategy) == []
    assert app.improvement.conclude(campaign["id"])["outcome"] == outcome, "concluded once"
    if outcome["result"] == "proposed":
        assert outcome["decision"] == "draft", "the page says whether it still waits for the user"


@pytest.mark.engine
def test_nothing_qualifying_finishes_without_touching_the_test(app, data, candidate, monkeypatch):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    worse = lambda *args, **kwargs: {"blocks": [{"start": 0, "end": 0, "candidate": 0, "in_use": 0, "difference": -0.01}] * 3, "mean": -0.01, "wins": 0.0, "lower": -0.02}  # noqa: E731
    monkeypatch.setattr("raqs.selection.block_comparison", worse)
    for _ in range(2):
        round_ = app.improvement.claim(strategy)
        play(app, round_["id"], [candidate.model_copy(update={"top_k": 2 + round_["index"]})])
        assert app.improvement.settle(round_["id"])["outcome"]["result"] == "no_gain"
    view = app.improvement.campaign(campaign["id"])
    assert view["state"] == "finishing" and view["reason"] == "No better configuration was found in the last 2 rounds"
    concluded = app.improvement.conclude(campaign["id"])
    windows = campaign["windows"]
    rounds = set(app.improvement.round_studies(strategy))
    assert concluded["outcome"]["result"] == "nothing_qualified"
    assert not [use for use in app.studies.holdout_uses(windows["dataset"], (windows["accept_start"], windows["accept_end"])) if use["study_id"] in rounds]


@pytest.mark.engine
def test_budget_and_failures_end_a_campaign_and_the_user_pauses_resumes_and_stops_it(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings={**SMALL, "round_experiments": 12, "patience": 10})["campaign"]
    for k, every in ((2, (2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13)), (3, (2, 3, 4, 6, 7, 8, 9))):
        round_ = app.improvement.claim(strategy)
        play(app, round_["id"], [candidate.model_copy(update={"top_k": k, "rebalance_every": r}) for r in every])
        app.improvement.settle(round_["id"])
    view = app.improvement.campaign(campaign["id"])
    assert view["used"]["experiments"] >= 20 and view["state"] == "finishing" and "budget of 20 backtests" in view["reason"]
    app.improvement.conclude(campaign["id"])

    # Rounds that cannot run, three in a row, stop the campaign without a look at the test.
    second = app.improvement.start(strategy, settings=SMALL)["campaign"]
    for _ in range(3):
        app.improvement.fail(app.improvement.claim(strategy)["id"], "The agent could not start its study")
    stopped = app.improvement.campaign(second["id"])
    assert stopped["state"] == "stopped" and stopped["outcome"]["result"] == "failed" and "The last 3 rounds failed" in stopped["reason"]

    third = app.improvement.start(strategy, settings=SMALL)["campaign"]
    app.improvement.configure(strategy, state="paused")
    assert app.improvement.campaign(third["id"])["state"] == "paused"
    with pytest.raises(Refusal, match="campaign_paused"):
        app.improvement.claim(strategy)
    app.improvement.configure(strategy, state="on")
    under_way = app.improvement.claim(strategy)
    assert under_way["index"] == 1
    drafted = call(app, "study.draft", {"objective": "Vary holdings.", "round": under_way["id"]})
    running = admit(app, TaskRequest.model_validate(drafted["request"]))
    app.improvement.configure(strategy, state="stopped")
    assert app.store.task(running.id)["state"] == "cancelled", "stopping takes the round under way with it"
    assert app.improvement.round(under_way["id"])["state"] == "settled"
    ended = app.improvement.campaign(third["id"])
    assert ended["state"] == "stopped" and ended["outcome"]["result"] == "stopped" and app.improvement.status(strategy)["state"] == "stopped"


@pytest.mark.engine
def test_ended_campaign_keeps_its_own_objective_when_the_strategy_rules_change(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    app.improvement.configure(strategy, state="stopped")
    original = app.improvement.campaign(campaign["id"])
    changed = "sharpe" if original["objective"] != "sharpe" else "net_return"
    app.strategy_rules.change(strategy, {"objective": changed}, "A later research goal.")
    historical = app.improvement.campaign(campaign["id"])
    assert historical["objective"] == original["objective"]
    assert historical["rules"] == original["rules"]
    assert historical["used"] == original["used"]
    assert historical["outcome"] == original["outcome"]


@pytest.mark.engine
def test_a_new_goal_rescores_without_running_and_new_costs_measure_the_version_in_use_again(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    first = app.improvement.claim(strategy)
    play(app, first["id"], [candidate.model_copy(update={"top_k": 3}), candidate.model_copy(update={"rebalance_every": 5})])
    app.improvement.settle(first["id"])
    runs = app.store.db.execute("SELECT COUNT(*) FROM runs").fetchone()[0]
    before = {entry["candidate"]["top_k"]: entry["cv"] for entry in app.improvement._archive(app.improvement._campaign_row(campaign["id"]))}

    app.strategy_rules.change(strategy, {"objective": "sharpe"}, "Judge by Sharpe")
    after = {entry["candidate"]["top_k"]: entry["cv"] for entry in app.improvement._archive(app.improvement._campaign_row(campaign["id"]))}
    assert app.store.db.execute("SELECT COUNT(*) FROM runs").fetchone()[0] == runs, "the new goal scores what was measured, running nothing"
    assert after.keys() == before.keys() and after != before
    assert app.improvement.claim(strategy)["parent"]["kind"] in ("in_use", "archive")
    app.improvement.fail(app.improvement.claim(strategy)["id"], "Set aside for the test")

    app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Charge A-share stamp duty")
    nxt = app.improvement.claim(strategy)
    assert nxt["parent"]["kind"] == "in_use", "after new costs nothing measured before compares, so the version in use runs first again"
    assert app.improvement._archive(app.improvement._campaign_row(campaign["id"])) == []


@pytest.mark.engine
def test_the_parent_is_drawn_reproducibly_from_the_strongest_and_the_round_directions_best(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    first = app.improvement.claim(strategy)
    play(app, first["id"], [candidate.model_copy(update={"top_k": 3})])
    app.improvement.settle(first["id"])
    row = app.improvement._campaign_row(campaign["id"])
    cv = lambda lower, wins=1.0: {"blocks": [{}] * 3, "mean": lower + 0.01, "wins": wins, "lower": lower}  # noqa: E731
    archive = [
        {"configuration": f"c{i}", "candidate": {"name": f"c{i}"}, "summary": {"top_k": i}, "described": f"c{i}", "direction": direction, "round": 1, "cv": cv(lower), "qualified": lower > 0}
        for i, (direction, lower) in enumerate((("holdings", 0.03), ("holdings", 0.02), ("signal", 0.01), ("costs", -0.005), ("construction", -0.02)))
    ]
    # The campaign's id, and so every round's seed, is new each run: 600 rounds keep the shares below away from chance
    # (60 failed about one run in a hundred, with the draw itself as designed).
    draws = [app.improvement._parent(row, index, "costs", archive) for index in range(2, 602)]
    assert draws[:5] == [app.improvement._parent(row, index, "costs", archive) for index in range(2, 7)], "the round fixes the draw"
    chosen = [parent["configuration"] for parent, _ in draws]
    share = sum(name in ("c0", "c1", "c2") for name in chosen) / len(chosen)
    assert 0.55 <= share <= 0.85 and "c3" in chosen, "mostly the strongest, sometimes the round's direction's best"
    assert chosen.count("c0") > chosen.count("c2"), "weighted toward the strongest"
    assert "c4" not in chosen, "never from a configuration behind the version in use"
    parent, inspirations = draws[0]
    assert all(entry["direction"] != parent.get("direction") for entry in inspirations) and len(inspirations) <= 3


@pytest.mark.engine
def test_the_next_campaign_starts_by_itself_only_when_newer_data_gives_a_test_no_one_saw(app, data, candidate, monkeypatch):
    strategy = adopted(app, data, candidate, refresh=False)
    data["refresh"](data["dates"][279])
    # A goal set when starting is the strategy's rules from then on.
    campaign = app.improvement.start(strategy, settings={**SMALL, "after": "fresh_test"}, changes={"drawdown_not_worse": False}, reason="Drawdown is not a constraint here")["campaign"]
    assert app.strategy_rules.view(strategy)["history"][0]["reason"] == "Drawdown is not a constraint here" and campaign["rules"] == app.strategy_rules.current(strategy)[0]
    first_test = (campaign["windows"]["accept_start"], campaign["windows"]["accept_end"])
    assert first_test[1] == data["dates"][279]
    assert app.improvement.status(strategy)["next"] == {"due": False, "why": "A campaign is under way"}
    monkeypatch.setattr("raqs.selection.block_comparison", lambda *args, **kwargs: {"blocks": [{"difference": 0.01}] * 3, "mean": 0.01, "wins": 1.0, "lower": 0.005})
    # `data` is pure simulated noise with 1 variant; alongside the stubbed CV gate above, allow the multiple-testing
    # verdict to reach holdout scheduling while still executing the real Purged CSCV / DSR / trial_ledger computation.
    from raqs.selection import multiple_testing_verdict as _real_mtv

    monkeypatch.setattr(
        "raqs.selection.multiple_testing_verdict",
        lambda **kw: {**_real_mtv(**kw), "status": "measured_ok", "gate_action": "allow", "claims_robustness": True, "proof_required": False, "reasons": []},
    )
    round_ = app.improvement.claim(strategy)
    play(app, round_["id"], [candidate.model_copy(update={"top_k": 3})])
    app.improvement.settle(round_["id"])
    [leader] = app.improvement.campaign(campaign["id"])["leaders"]
    assert leader["qualified"], leader
    app.improvement.finish_now(strategy)
    outcome = app.improvement.conclude(campaign["id"])["outcome"]
    assert outcome["result"] in ("proposed", "not_confirmed")
    rounds = set(app.improvement.round_studies(strategy))
    looks = [use for use in app.studies.holdout_uses(campaign["windows"]["dataset"], first_test) if use["study_id"] in rounds]
    assert len(looks) == 2 and {use["kind"] for use in looks} == {"measurement"}, "the best and the version in use, once each, measured on the test"
    assert outcome["test"]["window"] == list(first_test) and outcome["diagnostics"]["trials"] >= 2
    assert 0 <= outcome["test"]["confidence"] <= 1
    assert (outcome["result"] == "proposed") == (outcome["test"]["confidence"] >= 0.9 and not outcome.get("reasons")), outcome
    assert outcome["diagnostics"]["pbo"] is None or 0 <= outcome["diagnostics"]["pbo"] <= 1
    if outcome["result"] == "proposed":
        app.assets.decide(outcome["proposal_id"], app.assets.record_review(outcome["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True), approve=False)
    assert app.improvement.status(strategy)["next"]["why"] == "Waiting for newer data: a fresh test needs 60 trading days no work has looked at"
    data["refresh"]()
    due = app.improvement.status(strategy)["next"]
    assert due["due"], due
    app.improvement.configure(strategy, settings={"after": "stop"})
    assert app.improvement.status(strategy)["next"] == {"due": False, "why": "The next campaign starts when you start it"}
    # The next test is the 80 days after the last look, not the timeline's default, which would reach back into it.
    following = app.improvement.start(strategy, reason="Newer data gave a fresh test")["campaign"]["windows"]
    assert following["accept_start"] == data["dates"][280] and following["accept_end"] == data["dates"][-1]
    assert following["search_end"] == data["dates"][279], "the days tested before join the search"


@pytest.mark.engine
def test_the_brief_keeps_figures_that_cover_the_test_from_the_researcher(app, data, candidate):
    strategy = adopted(app, data, candidate)
    app.tracking.update(strategy)
    status = app.tracking.status(strategy)
    assert status["record"]["window"][1] == data["dates"][-1]
    app.improvement.start(strategy, settings=SMALL)
    brief = app.improvement.brief(app.improvement.claim(strategy)["id"])
    assert brief["withheld"] and brief["standing"]["whole"]["end"] < brief["rules"]["test"][0], "the record stops the day before the test"
    assert "left out of this brief" in brief["summary"]
    assert str(status["record"]["parts"]["whole"]["net_return"]) not in json.dumps(brief)


@pytest.mark.engine
def test_a_campaign_stops_when_the_version_in_use_changes_and_studies_of_it_count_as_trials(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    round_ = app.improvement.claim(strategy)
    study = play(app, round_["id"], [candidate.model_copy(update={"top_k": 3})])
    app.improvement.settle(round_["id"])
    assert app.studies.trials(study.id)["total"] >= 1, "the research behind the version in use counts"
    app.assets.retire(strategy, "Taken out of use")
    with pytest.raises(Refusal, match="campaign_stopped"):
        app.improvement.claim(strategy)
    view = app.improvement.campaign(campaign["id"])
    assert view["state"] == "stopped" and "version in use changed" in view["reason"] and view["outcome"]["result"] == "stopped"
    status = app.improvement.status(strategy)
    assert status["windows"] == {"waiting": "The strategy is not in use, so there is nothing to improve"} and status["campaign"]["id"] == campaign["id"]


@pytest.mark.engine
def test_learning_reads_how_campaigns_went_and_never_search_figures(app, data, candidate):
    strategy = adopted(app, data, candidate)
    campaign = app.improvement.start(strategy, settings=SMALL)["campaign"]
    round_ = app.improvement.claim(strategy)
    play(app, round_["id"], [candidate.model_copy(update={"top_k": 3})])
    app.improvement.settle(round_["id"])
    app.improvement.configure(strategy, state="stopped")
    [read] = [item for item in app.improvement.outcomes() if item["strategy"] == strategy]
    assert read["campaigns"]["stopped"] == 1 and read["rounds"] == 1 and read["rules_kept"]
    assert "net_return" not in json.dumps(read) and "cv" not in json.dumps(read)
    with pytest.raises(Refusal, match="round_source"):
        app.improvement.guard_learning(type("Request", (), {"source_tasks": (app.improvement.round(round_["id"])["study_id"],), "feedback_refs": ()})())
    assert campaign["number"] == 1


@pytest.mark.engine
def test_the_assistant_drafts_automatic_research_for_the_user_to_start_and_starts_it_again_only_once_set_up(app, data, candidate):
    strategy = adopted(app, data, candidate)
    with pytest.raises(Refusal, match="campaign_setup"):
        call(app, "improvement.run", {"strategy_id": strategy})
    drafted = call(app, "improvement.draft", {"strategy_id": strategy, "settings": {"experiments": 40}, "changes": {"max_turnover": 30}})
    assert drafted["settings"]["experiments"] == 40 and drafted["changes"] == {"max_turnover": 30} and app.improvement.status(strategy)["state"] == "off"
    assert app.strategy_rules.current(strategy)[1].max_turnover is None, "a draft changes nothing"
    app.improvement.start(strategy, settings=drafted["request"]["settings"], changes=drafted["request"]["changes"])
    assert app.strategy_rules.current(strategy)[1].max_turnover == 30 and "30 times its equity a year" in app.strategy_rules.view(strategy)["better_means"]
    under_way = call(app, "improvement.run", {"strategy_id": strategy})
    assert under_way["campaign"]["state"] == "running" and "already under way" in under_way["note"]
    app.improvement.configure(strategy, state="stopped")
    again = call(app, "improvement.run", {"strategy_id": strategy})
    assert again["campaign"]["number"] == 2 and again["campaign"]["settings"]["experiments"] == 40, "again with the settings it was last run with"


def planted(days=360, seed=5, spread=0.0016, noise=0.006):
    """Six stocks with persistent drifts ranked from -0.16% to +0.16% a day, under noise: test data with a known answer,
    where a slower momentum finds the leaders more reliably than the five-day one (the product's simulators encode
    none)."""
    import pandas as pd

    rng = np.random.default_rng(seed)
    dates = [day.strftime("%Y-%m-%d") for day in pd.bdate_range("2022-01-03", periods=days)]
    rows = []
    for asset in range(6):
        drift, price = spread * (asset - 2.5) / 2.5, 50.0
        for day in dates:
            opening = price * np.exp(rng.normal(0, 0.001))
            price = opening * np.exp(drift + rng.normal(0, noise))
            rows.append({"date": day, "instrument": f"SIM{asset:04d}", "open": opening, "high": max(opening, price) * 1.002, "low": min(opening, price) * 0.998, "close": price, "volume": 1_000_000})
    return pd.DataFrame(rows), dates


@pytest.mark.engine
def test_a_campaign_proposes_from_a_round_whose_study_ended_unfinished(app, candidate, monkeypatch):
    """Platform design §222: a round's study that ended before its finish (its unit out of time, say) still settles on
    what it measured. When its configuration is the campaign's best, the one test look must be able to propose it:
    before, the look was spent and the proposal refused for the study's state."""
    frame, dates = planted(spread=0.002)
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)
    data = {"old": old, "dates": dates, "refresh": lambda through=dates[-1]: call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})}
    strategy = adopted(app, data, candidate, max_weight=0.5)
    campaign = app.improvement.start(strategy, settings={**SMALL, "directions": ["signal"]}, changes={"drawdown_not_worse": False})["campaign"]
    round_ = app.improvement.claim(strategy)
    study = play(app, round_["id"], [candidate.model_copy(update={"expression": "$close/Ref($close,20)-1"}), candidate.model_copy(update={"expression": "-($close/Ref($close,5)-1)"})], finish=False)
    app.studies.stop(study.id, "failed", "Stopped after exceeding the unit's wall-clock budget")
    app.improvement.settle(round_["id"])
    app.improvement.finish_now(strategy)
    outcome = app.improvement.conclude(campaign["id"])["outcome"]
    assert outcome["result"] == "proposed" and outcome["test"]["confidence"] >= 0.9, outcome
    assert app.store.db.execute("SELECT state FROM proposals WHERE id=?", (outcome["proposal_id"],)).fetchone()["state"] == "draft"


def test_a_campaign_proposes_a_version_that_holds_on_its_test_and_adopting_it_puts_it_in_use(app, candidate, monkeypatch):
    """Row 3 of the review round, engine side, with nothing faked: on data with a known answer, a round's 20-day
    variant beats the five-day version in use across the search period, holds on the one test look, is proposed, and
    once adopted is the version tracking follows. A variant with no edge on the same data is not proposed."""
    frame, dates = planted(spread=0.002)
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    source_with(frame, monkeypatch)
    data = {"old": old, "dates": dates, "refresh": lambda through=dates[-1]: call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})}
    strategy = adopted(app, data, candidate, max_weight=0.5)
    before = app.tracking.basis(strategy)["version"]
    campaign = app.improvement.start(strategy, settings={**SMALL, "directions": ["signal"]}, changes={"drawdown_not_worse": False})["campaign"]
    windows = campaign["windows"]
    # The 260 days after the research data: the newest third (86) is the test, unseen; the 174 before it the search.
    assert (windows["search_start"], windows["search_end"], windows["accept_start"], windows["accept_end"]) == (dates[100], dates[273], dates[274], dates[-1])
    round_ = app.improvement.claim(strategy)
    handoff = app.improvement.brief(round_["id"])["handoff"]
    assert "in at least 60% of the blocks" in handoff, "the researcher is told the qualification rule in numbers"
    play(app, round_["id"], [candidate.model_copy(update={"expression": "$close/Ref($close,20)-1"}), candidate.model_copy(update={"expression": "-($close/Ref($close,5)-1)"})])
    app.improvement.settle(round_["id"])
    leaders = app.improvement.campaign(campaign["id"])["leaders"]
    assert [leader["qualified"] for leader in leaders].count(True) == 1 and "20" in next(leader["described"] for leader in leaders if leader["qualified"]), leaders
    app.improvement.finish_now(strategy)
    outcome = app.improvement.conclude(campaign["id"])["outcome"]
    assert outcome["result"] == "proposed" and outcome["test"]["confidence"] >= 0.9, outcome
    assert app.improvement.status(strategy)["next"]["why"] == "A better version waits for your decision"
    pid = outcome["proposal_id"]
    app.assets.decide(pid, app.assets.record_review(pid, "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True), approve=True)
    after = app.tracking.basis(strategy)
    assert after["version"] != before and after["candidate"]["expression"] == "$close/Ref($close,20)-1", "the adopted version is the one in use"
    assert app.improvement.status(strategy)["next"]["why"] != "A better version waits for your decision"
