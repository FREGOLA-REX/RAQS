"""Automatic research on a question (platform design §43.9): the same search as on an adopted strategy, entered from a
question measured as a study of it would be, against a baseline it names, starting from the ideas it gives; it proposes
no version, and its best configuration's one test is the result."""

import json

import pytest
from conftest import admit
from test_improvement import SMALL, play
from test_strategy_rules import market
from test_tracking import downloaded
from test_workspace import call

from raqs.contracts import Refusal, TaskRequest
from raqs.improvement import titled
from raqs.strategies import configuration

QUESTION = "Does five-day momentum beat the equal-weight universe after costs?"


@pytest.fixture
def dataset(app):
    frame, dates = market(days=360)
    return app.datasets.register(frame, downloaded(dates[-1]))


def drafted(app, dataset, candidate, **extra):
    ideas = [candidate.model_dump(mode="json"), candidate.model_copy(update={"name": "Concentrated momentum", "top_k": 1}).model_dump(mode="json")]
    return call(app, "improvement.draft", {"question": QUESTION, "dataset": dataset["id"], "split": [0.3, 0.45, 0.25], "ideas": ideas, "settings": SMALL, **extra})


def test_a_question_is_drafted_with_its_measurement_baseline_and_ideas_and_refused_when_it_cannot_run(app, dataset, candidate):
    draft = drafted(app, dataset, candidate)
    assert draft["line"].startswith("line-") and draft["name"] == QUESTION
    assert draft["baseline"]["name"] == "Equal-weight universe" and [idea["name"] for idea in draft["ideas"]] == [candidate.name, "Concentrated momentum"]
    assert draft["windows"]["search_days"] >= 60 and draft["windows"]["test_days"] >= 40 and draft["running"] is None
    assert draft["settings"]["after"] == "stop", "a question is searched once, when the user starts it"
    assert draft["rules"]["objective"] == "excess_return" and draft["rules"]["better_means"]
    assert drafted(app, dataset, candidate)["line"] == draft["line"], "the same question on the same terms is the same line"
    assert "than the baseline (Equal-weight universe) measured alike, with a maximum drawdown no worse" in draft["rules"]["better_means"], "what it beats, in words"
    assert drafted(app, dataset, candidate, changes={"drawdown_not_worse": True, "max_features": 8})["line"] == draft["line"], "defaults spelled out change nothing"
    eased = drafted(app, dataset, candidate, changes={"drawdown_not_worse": False, "max_turnover": 12})
    assert eased["line"] != draft["line"] and eased["request"]["changes"] == {"drawdown_not_worse": False, "max_turnover": 12}
    assert "drawdown" not in eased["rules"]["better_means"] and "at most 12 times its equity a year" in eased["rules"]["better_means"]
    by_changes = drafted(app, dataset, candidate, changes={"objective": "net_return"})
    assert by_changes["rules"]["objective"] == "net_return" and by_changes["request"]["changes"] == {}, "the objective named among the changes, as for a strategy"
    assert by_changes["line"] == drafted(app, dataset, candidate, objective="net_return")["line"]
    for extra, code in (
        ({"objective": "sharpe", "changes": {"objective": "net_return"}}, "Two objectives"),
        ({"changes": {"measurement": {"fee_bps": 1}}}, "rules_field"),
        ({"changes": {"max_turnover": -1}}, "rules_field"),
        ({"ideas": []}, "should be non-empty"),
        ({"ideas": [candidate.model_dump(mode="json")] * 2}, "line_ideas"),
        ({"strategy_id": "strategy-x"}, "campaign_subject"),
        ({"split": [0.6, 0.38, 0.02]}, "line_windows"),
        ({"baseline": "strategy-missing"}, "line_baseline"),
    ):
        with pytest.raises(Refusal, match=code):
            drafted(app, dataset, candidate, **extra)


def test_a_question_line_is_named_by_its_first_sentence():
    assert titled(QUESTION) == QUESTION
    assert titled("Does it beat both alone? Search many ways and test once.") == "Does it beat both alone?"
    asked = "Does " + "a very long question " * 10 + "end?"
    long = titled(asked)
    assert len(long) <= 120 and long.endswith("…") and asked.startswith(long[:-1]) and asked[len(long) - 1] == " ", "cut at a word"


def test_a_question_started_with_changed_constraints_keeps_them_as_its_rules(app, dataset, candidate):
    draft = drafted(app, dataset, candidate)
    status = app.improvement.start_line({**draft["request"], "changes": {"drawdown_not_worse": False}})
    line = status["strategy"]
    assert line != draft["line"], "other constraints, another line"
    rules = app.strategy_rules.current(line)[1]
    assert rules.drawdown_not_worse is False and rules.max_turnover is None
    assert status["rules"]["better_means"] == "higher after-cost return against the benchmark than the baseline (Equal-weight universe) measured alike"


@pytest.mark.engine
def test_a_question_is_searched_against_its_baseline_from_its_ideas_and_proposes_nothing(app, dataset, candidate):
    draft = drafted(app, dataset, candidate)
    status = app.improvement.start_line(draft["request"])
    line = draft["line"]
    assert status["kind"] == "question" and status["question"]["baseline"] == "Equal-weight universe" and status["campaign"]["state"] == "running"
    assert next(item for item in app.improvement.list() if item["strategy"] == line)["kind"] == "question"
    with pytest.raises(Refusal, match="campaign_running"):
        app.improvement.start_line(draft["request"])
    rules_key, rules = app.strategy_rules.current(line)
    assert rules.family == dataset["id"] and status["campaign"]["rules"] == rules_key, "the question's rules are kept like a strategy's"
    windows = status["campaign"]["windows"]
    assert (windows["search_start"], windows["accept_end"]) == (draft["windows"]["search_start"], draft["windows"]["accept_end"]), "the draft's windows, fixed"

    # Round 1 starts from the baseline and measures the ideas beside it; the baseline is measured alike.
    first = app.improvement.claim(line)
    assert first["index"] == 1 and first["parent"]["kind"] == "in_use"
    brief = app.improvement.brief(first["id"])
    assert brief["summary"].startswith(f'Round 1 of automatic research on the question "{QUESTION}"')
    assert "Baseline, what a better configuration must beat: Equal-weight universe" in brief["summary"] and "starting ideas" in brief["summary"]
    assert "Exact definition of starting idea 2" in brief["handoff"] and "Measure each starting idea as defined" in brief["handoff"]
    assert "beats the baseline (Equal-weight universe) on average" in brief["rules"]["blocks"]
    request = call(app, "study.draft", {"objective": "Measure the ideas.", "round": first["id"]})["request"]
    assert request["asset_ids"] == [], "a question binds no strategy"
    ideas = [candidate, candidate.model_copy(update={"name": "Concentrated momentum", "top_k": 1})]
    play(app, first["id"], ideas)
    settled = app.improvement.settle(first["id"])
    assert {configuration(entry["candidate"]) for entry in settled["outcome"]["tried"]} == {configuration(idea.model_dump(mode="json")) for idea in ideas}
    view = app.improvement.campaign(status["campaign"]["id"])
    assert view["baseline"]["figures"]["trading_days"] > 0, "the equal-weight universe was measured on the search period"
    assert app.improvement.brief(app.improvement.claim(line)["id"])["question"]["ideas"] == [], "only the first round measures the ideas"

    app.improvement.finish_now(line)
    open_round = app.improvement.campaign(status["campaign"]["id"])["rounds"][-1]
    app.improvement.fail(open_round["id"], "Finished before it started")
    concluded = app.improvement.conclude(status["campaign"]["id"])
    outcome = concluded["outcome"]
    assert concluded["state"] == "done" and outcome["result"] in ("found", "not_confirmed", "nothing_qualified")
    if outcome["result"] == "found":
        assert outcome["study"] and outcome["run"] and "better than the baseline (Equal-weight universe)" in outcome["note"]
    assert not [item for item in app.assets.proposals("draft") if item["asset_id"] == line], "a question proposes no version"
    assert app.improvement.status(line)["next"] == {"due": False, "why": "Automatic research is on"} or not app.improvement.status(line)["next"]["due"]


@pytest.mark.engine
def test_a_question_that_found_something_records_its_one_test_and_the_run_to_keep(app, dataset, candidate, monkeypatch):
    draft = drafted(app, dataset, candidate)
    line, campaign = draft["line"], app.improvement.start_line(draft["request"])["campaign"]
    better = lambda *args, **kwargs: {"blocks": [{"start": 0, "end": 0, "candidate": 0.02, "in_use": 0.0, "difference": 0.02}] * 3, "mean": 0.02, "wins": 1.0, "lower": 0.01}  # noqa: E731
    monkeypatch.setattr("raqs.selection.block_comparison", better)
    monkeypatch.setattr("raqs.improvement.shortfalls", lambda *args, **kwargs: [])
    monkeypatch.setattr("raqs.improvement.Improvement._confidence", lambda self, *args: 0.95)
    # `dataset` is pure simulated noise; alongside the stubbed CV/shortfalls/confidence gates above, allow the
    # multiple-testing verdict to pass while still executing the real Purged CSCV / DSR / trial_ledger computation.
    from raqs.selection import multiple_testing_verdict as _real_mtv

    monkeypatch.setattr(
        "raqs.selection.multiple_testing_verdict",
        lambda **kw: {**_real_mtv(**kw), "status": "measured_ok", "gate_action": "allow", "claims_robustness": True, "proof_required": False, "reasons": []},
    )
    first = app.improvement.claim(line)
    play(app, first["id"], [candidate, candidate.model_copy(update={"name": "Concentrated momentum", "top_k": 1})])
    assert app.improvement.settle(first["id"])["outcome"]["result"] == "improved"
    app.improvement.finish_now(line)
    concluded = app.improvement.conclude(campaign["id"])
    outcome = concluded["outcome"]
    windows = campaign["windows"]
    assert outcome["result"] == "found" and outcome["best"]["qualified"] and outcome["test"]["confidence"] == 0.95
    assert outcome["study"] == first["study_id"] or outcome["study"] == app.improvement.round(first["id"])["study_id"]
    assert outcome["run"] and "better than the baseline (Equal-weight universe) in 3 of 3 blocks" in outcome["note"]
    looks = [use for use in app.studies.holdout_uses(windows["dataset"], (windows["accept_start"], windows["accept_end"])) if use["study_id"] == outcome["study"]]
    assert len(looks) == 2, "the best and the baseline, once each, on the test"
    assert not [item for item in app.assets.proposals("draft") if item["asset_id"] == line], "nothing is proposed: keeping it is the user's"
    others = [row["id"] for row in app.store.db.execute("SELECT id FROM runs WHERE task_id=? AND split='search' AND status='completed'", (outcome["study"],)) if row["id"] != outcome["run"]]
    with pytest.raises(Refusal, match="round_save"):
        call(app, "strategy.save", {"study_id": outcome["study"], "run_id": others[0], "name": "Not what was found"})
    kept = call(app, "strategy.save", {"study_id": outcome["study"], "name": "Momentum found by search"})
    proposal = app.assets.proposal(kept["proposal_id"])
    assert proposal["parent"] is None and "better than the baseline (Equal-weight universe)" in proposal["body"]["rationale"], "kept as a new strategy, with how it was chosen"
    # Its one test is its evidence: once adopted, its record counts out-of-sample only after that test (§222).
    assert outcome["measurement"] in proposal["refs"] and "Tested once against" in proposal["body"]["rationale"]
    app.assets.decide(kept["proposal_id"], app.assets.record_review(kept["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True), approve=True)
    cutoff = app.tracking.cutoff(proposal["asset_id"])
    assert cutoff["date"] == windows["accept_end"] and any(item["kind"] == "comparison" for item in cutoff["from"]), cutoff


@pytest.mark.engine
def test_a_question_with_two_controls_finds_only_what_beats_each_of_them(app, dataset, candidate, monkeypatch):
    # "Does it beat either one alone?" (§43.9): both are controls, never ideas; nothing qualifies until each is measured.
    ideas = [candidate.model_copy(update={"name": "Concentrated momentum", "top_k": 1}), candidate.model_copy(update={"name": "Broad momentum", "top_k": 3})]
    draft = call(app, "improvement.draft", {"question": "Does a different momentum book beat both the universe and plain momentum alone?", "dataset": dataset["id"], "split": [0.3, 0.45, 0.25], "baseline": [None, candidate.model_dump(mode="json")], "ideas": [idea.model_dump(mode="json") for idea in ideas], "settings": SMALL})
    assert [control["name"] for control in draft["controls"]] == ["Equal-weight universe", candidate.name]
    assert f"than each control (Equal-weight universe and {candidate.name}) measured alike" in draft["rules"]["better_means"]
    with pytest.raises(Refusal, match="a control is beaten, not tried"):
        call(app, "improvement.draft", {"question": "Same question, the control repeated as an idea.", "dataset": dataset["id"], "split": [0.3, 0.45, 0.25], "baseline": [None, candidate.model_dump(mode="json")], "ideas": [candidate.model_dump(mode="json")], "settings": SMALL})
    status = app.improvement.start_line(draft["request"])
    line, campaign = draft["line"], status["campaign"]
    assert status["question"]["controls"] == [candidate.name] and status["question"]["against"] == f"each control (Equal-weight universe and {candidate.name})"
    better = lambda *args, **kwargs: {"blocks": [{"start": 0, "end": 0, "candidate": 0.02, "in_use": 0.0, "difference": 0.02}] * 3, "mean": 0.02, "wins": 1.0, "lower": 0.01}  # noqa: E731
    monkeypatch.setattr("raqs.selection.block_comparison", better)
    monkeypatch.setattr("raqs.improvement.shortfalls", lambda *args, **kwargs: [])
    monkeypatch.setattr("raqs.improvement.Improvement._confidence", lambda self, *args: 0.95)
    # `dataset` is pure simulated noise; alongside the stubbed CV/shortfalls/confidence gates above, allow the
    # multiple-testing verdict to pass while still executing the real Purged CSCV / DSR / trial_ledger computation.
    from raqs.selection import multiple_testing_verdict as _real_mtv

    monkeypatch.setattr(
        "raqs.selection.multiple_testing_verdict",
        lambda **kw: {**_real_mtv(**kw), "status": "measured_ok", "gate_action": "allow", "claims_robustness": True, "proof_required": False, "reasons": []},
    )

    first = app.improvement.claim(line)
    brief = app.improvement.brief(first["id"])
    assert [control["name"] for control in brief["question"]["unmeasured"]] == [candidate.name] and f"Exact definition of the control {candidate.name}" in brief["handoff"]
    play(app, first["id"], ideas)
    settled = app.improvement.settle(first["id"])
    assert settled["outcome"]["result"] == "no_gain" and all(f"Not measured beside {candidate.name} yet" in entry["scores"][campaign["rules"]]["constraints"][0] for entry in settled["outcome"]["tried"]), "nothing qualifies before every control is measured"

    second = app.improvement.claim(line)
    assert "Not measured yet" in app.improvement.brief(second["id"])["summary"]
    play(app, second["id"], [candidate, candidate.model_copy(update={"name": "Mid momentum", "top_k": 4})])
    app.improvement.settle(second["id"])
    view = app.improvement.campaign(campaign["id"])
    assert candidate.name in view["baseline"]["controls"], "the control's run is the campaign's, not an archive entry"
    assert view["best"] is not None and view["best"]["qualified"], "earlier configurations are scored again once the control is measured"
    third = app.improvement.brief(app.improvement.claim(line)["id"])
    assert third["question"]["unmeasured"] == []
    assert "a block on average against Equal-weight universe" in third["summary"] and f"a block on average against {candidate.name}" in third["summary"], "each control's own figures, not the baseline's under both names"

    app.improvement.finish_now(line)
    app.improvement.fail(app.improvement.campaign(campaign["id"])["rounds"][-1]["id"], "Finished before it started")
    outcome = app.improvement.conclude(campaign["id"])["outcome"]
    assert outcome["result"] == "found" and outcome["against"] == f"each control (Equal-weight universe and {candidate.name})"
    assert f"better than the baseline (Equal-weight universe) in 3 of 3 blocks and than {candidate.name} in 3 of 3 blocks" in outcome["note"], "each control with its own blocks"
    assert [control["name"] for control in outcome["test"]["controls"]] == [candidate.name] and outcome["test"]["controls"][0]["confidence"] == 0.95
    assert outcome["test"]["baseline"] == "Equal-weight universe", "what `in_use` measured on the test, by name"
    seen = call(app, "improvement.status", {"strategy_id": line})
    control = seen["campaign"]["outcome"]["test"]["controls"][0]
    assert control["name"] == candidate.name and control["figures"]["run"] and control["figures"]["net_return"] is not None, "an agent reads each control's test, with its run to cite"
    assert all("tried" not in (item["outcome"] or {}) and (item["outcome"] or {}).get("measured", 0) >= 0 for item in seen["campaign"]["rounds"]), "a round's configurations stay in its study"
    assert len(json.dumps(seen)) < len(json.dumps(app.improvement.status(line))) and len(seen["campaign"]["leaders"]) <= 5
    windows = campaign["windows"]
    looks = [use for use in app.studies.holdout_uses(windows["dataset"], (windows["accept_start"], windows["accept_end"])) if use["study_id"] == outcome["study"]]
    assert len(looks) == 3, "the best, the baseline and the other control, once each, on the test"


@pytest.mark.engine
def test_nothing_qualifying_keeps_prior_exposure_and_skips_only_this_campaign_test(app, dataset, candidate, monkeypatch):
    # A real prior study already evaluated these dates; this question must not erase that look.
    draft = drafted(app, dataset, candidate)
    earlier = admit(app, TaskRequest(objective="Earlier validation of momentum.", dataset=dataset["id"], protocol=draft["request"]["protocol"], auto_fields=[]))
    measured = earlier.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(earlier.id, "Measured.", [measured["artifact_id"]], [], measured["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    call(app, "study.evaluate", {"study_id": earlier.id})
    draft = drafted(app, dataset, candidate)
    windows = draft["windows"]
    test = (windows["accept_start"], windows["accept_end"])
    prior_looks = app.studies.holdout_uses(dataset["id"], test)
    assert prior_looks and draft["test_looks"]
    assert any(look["study_id"] == earlier.id for look in prior_looks)

    started = app.improvement.start_line(draft["request"])
    line, campaign = started["strategy"], started["campaign"]
    # Reuse the established negative-score seam; the measurements and lifecycle owners stay real.
    worse = lambda *args, **kwargs: {"blocks": [{"start": 0, "end": 0, "candidate": 0, "in_use": 0, "difference": -0.01}] * 3, "mean": -0.01, "wins": 0.0, "lower": -0.02}  # noqa: E731
    monkeypatch.setattr("raqs.selection.block_comparison", worse)
    round_ = app.improvement.claim(line)
    current = play(app, round_["id"], [candidate, candidate.model_copy(update={"top_k": 1})])
    assert app.improvement.settle(round_["id"])["outcome"]["result"] == "no_gain"
    app.improvement.finish_now(line)
    before = [dict(row) for row in app.store.db.execute("SELECT * FROM runs ORDER BY id")]
    concluded = app.improvement.conclude(campaign["id"])
    assert concluded["state"] == "done" and concluded["outcome"]["result"] == "nothing_qualified"
    assert concluded["earlier_looks"] > 0
    assert [dict(row) for row in app.store.db.execute("SELECT * FROM runs ORDER BY id")] == before, "finishing adds no final-test evaluation and changes no prior run"
    assert app.studies.holdout_uses(dataset["id"], test) == prior_looks, "earlier exposure is preserved, not turned into fresh data"
    assert not [look for look in prior_looks if look["study_id"] == current.id]
    assert "test" not in concluded["outcome"]
    assert "this campaign did not run its final validation test" in concluded["outcome"]["reasons"][0]
    assert app.improvement.conclude(campaign["id"])["outcome"] == concluded["outcome"], "conclusion stays idempotent"
