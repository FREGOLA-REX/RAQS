"""A strategy's rules and timeline (platform design §31): set by its research, followed by every study of it, changed
only by the user; studies search the days since the research and hold out the latest of them as the test; a next
version is measured beside the version in use on both, and everything shown is measured under the rules in force."""

import json

import pandas as pd
import pytest
from conftest import admit
from test_tracking import downloaded, source_with
from test_workspace import call

from raqs.contracts import AssetContent, Protocol, Refusal, TaskRequest
from raqs.data import simulated_market
from raqs.strategy_rules import Rules


def market(days=260):
    frame, _ = simulated_market(seed=71, assets=6, days=days)
    frame = frame.assign(date=pd.to_datetime(frame.date).dt.strftime("%Y-%m-%d"))
    return frame, sorted(frame.date.unique())


def adopted(app, candidate, frame, dates):
    """A strategy researched on the first 100 days, as an earlier download kept them."""
    old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
    kept = old["dates"]
    request = TaskRequest(
        objective="Measure five-day momentum after costs.",
        dataset=old["id"],
        protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1]),
    )
    study = admit(app, request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    approve(app, saved["proposal_id"])
    return saved["asset_id"], old, study


def approve(app, proposal_id):
    return app.assets.decide(proposal_id, review(app, proposal_id), approve=True)


def review(app, proposal_id):
    return app.assets.record_review(proposal_id, "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)


@pytest.mark.engine
def test_the_rules_come_from_the_research_every_study_follows_them_and_only_the_user_changes_them(app, candidate, monkeypatch):
    frame, dates = market()
    strategy, old, _ = adopted(app, candidate, frame, dates)
    view = app.strategy_rules.view(strategy)
    assert view["described"] == "7 bps per side, no tax on sells, fills at the next open, benchmarked against the equal-weight universe"
    assert [item["source"] for item in view["history"]] == ["research"]
    with pytest.raises(Refusal, match="0 trading days since the research"):
        call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy]})

    source_with(frame, monkeypatch)
    newer = call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    unseen = dates[100:]
    drafted = call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy]})
    protocol = TaskRequest.model_validate(drafted["request"]).protocol
    # The latest third of the 160 unseen days, at least 60, is the test; the search is the stretch before it.
    assert drafted["request"]["dataset"] == newer["id"]
    assert (protocol.accept_start, protocol.accept_end) == (unseen[-60], unseen[-1])
    assert (protocol.train_end, protocol.search_start, protocol.search_end) == (dates[99], unseen[0], unseen[-61])
    assert drafted["improves"]["test_days"] == 60 and drafted["improves"]["rules"] == view["digest"] and drafted["improves"]["notes"] == []
    assert drafted["holdout_used_by"] == [], "no run has measured these new dates yet"
    assert TaskRequest.model_validate(drafted["request"]).protocol.fee_bps == 5 and protocol.sell_tax == "flat"
    repeated = call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy], "dataset": newer["id"], "protocol": drafted["request"]["protocol"]})
    assert repeated["request"]["protocol"] == drafted["request"]["protocol"]
    assert repeated["request"]["asset_ids"] == drafted["request"]["asset_ids"], "repeating the owner's exact terms must not force an unbound study"

    longer = call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy], "test_days": 80})["request"]["protocol"]
    assert (longer["accept_start"], longer["search_end"]) == (unseen[-80], unseen[-81])
    earlier = call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy], "protocol": {"search_start": dates[50]}})
    assert earlier["request"]["protocol"]["search_start"] == dates[50] and len(earlier["improves"]["notes"]) == 2, "it says the search reaches into the research data and its holdout"
    for asked, code in (
        ({"protocol": {"fee_bps": 1}}, "strategy_rules"),
        ({"protocol": {"search_end": unseen[50]}}, "strategy_windows"),
        ({"protocol": {"accept_end": unseen[-2]}}, "strategy_windows"),
        ({"protocol": {"unknown_measurement": None}}, "tool_arguments"),
        ({"split": [0.3, 0.4, 0.3]}, "strategy_windows"),
        ({"test_days": 10}, "minimum of 40"),
    ):
        with pytest.raises(Refusal, match=code):
            call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy], **asked})
    other = app.datasets.register(*simulated_market(seed=5, assets=4, days=80))
    with pytest.raises(Refusal, match="strategy_rules"):
        call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy], "dataset": other["id"]})
    cheaper = json.loads(json.dumps(drafted["request"]))
    cheaper["protocol"]["fee_bps"] = 1
    with pytest.raises(Refusal, match="strategy_rules"):
        admit(app, TaskRequest.model_validate(cheaper))

    # Revising a study of the strategy keeps studying it: bound, on its timeline, with no windows of its own.
    revised = admit(app, TaskRequest.model_validate(call(app, "study.draft", {"objective": "Improve it.", "auto_fields": [], "asset_ids": [strategy]})["request"]))
    measured = revised.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(revised.id, "Measured the version in use.", [measured["artifact_id"]], [], measured["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    again = call(app, "study.draft", {"objective": "Try a slower rebalance.", "dataset": newer["id"], "revises": revised.id})
    assert again["improves"]["strategy_id"] == strategy and TaskRequest.model_validate(again["request"]).protocol.accept_start == unseen[-60]
    with pytest.raises(Refusal, match="strategy_windows"):
        call(app, "study.draft", {"objective": "Try a slower rebalance.", "dataset": newer["id"], "revises": revised.id, "protocol": {"search_end": unseen[50]}})

    # The user changes the rules, with a reason, as a new version; every later study follows.
    with pytest.raises(Refusal, match="rules_reason"):
        app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, " ")
    with pytest.raises(Refusal, match="rules_field"):
        app.strategy_rules.change(strategy, {"measurement": {"search_start": unseen[0]}}, "Windows are not rules")
    with pytest.raises(Refusal, match="rules_field"):
        app.strategy_rules.change(strategy, {"family": newer["id"]}, "Data is not changed here")
    changed = app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Charge A-share stamp duty")
    assert changed["digest"] != view["digest"] and [item["reason"] for item in changed["history"]] == ["Charge A-share stamp duty", "Set by its research"]
    assert "A-share stamp duty" in changed["described"]
    with pytest.raises(Refusal, match="rules_unchanged"):
        app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Again")
    assert call(app, "study.draft", {"objective": "Improve it.", "asset_ids": [strategy]})["request"]["protocol"]["sell_tax"] == "a_share"
    with pytest.raises(Refusal, match="strategy_rules"):
        admit(app, TaskRequest.model_validate(drafted["request"]))
    # Back to rules it had before: a change of its own, with its reason, and only the latest is in force.
    back = app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "flat"}}, "Back to no tax on sells")
    assert back["digest"] == view["digest"]
    assert [(item["reason"], item["in_force"]) for item in back["history"]] == [("Back to no tax on sells", True), ("Charge A-share stamp duty", False), ("Set by its research", False)]


@pytest.mark.engine
def test_a_next_version_is_measured_beside_the_version_in_use_on_its_search_and_test_and_again_after_new_rules(app, candidate, monkeypatch):
    frame, dates = market()
    four, two = (candidate.model_copy(update={"top_k": k}) for k in (4, 2))
    strategy, old, research = adopted(app, four, frame, dates)
    source_with(frame, monkeypatch)
    call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    drafted = call(app, "study.draft", {"objective": "Fewer holdings?", "auto_fields": [], "asset_ids": [strategy]})
    study = admit(app, TaskRequest.model_validate(drafted["request"]))
    baseline = study.call("backtest.run", {"candidate": four.model_dump(mode="json")})
    chosen = study.call("backtest.run", {"candidate": two.model_dump(mode="json")})
    app.studies.finish(study.id, "Searched.", [chosen["artifact_id"]], [], chosen["run_id"], {"verdict": "Two holdings.", "findings": [], "limitations": [], "next_steps": []})
    experiments = app.store.task(study.id)["experiments"]
    saved = call(app, "strategy.save", {"study_id": study.id})
    [listed] = [item for item in app.assets.proposals("draft") if item["id"] == saved["proposal_id"]]
    comparison = app.strategy_rules.annotate([listed])[0]["comparison"]
    protocol = TaskRequest.model_validate(drafted["request"]).protocol
    assert comparison["current"] and comparison["search"]["window"] == [protocol.search_start, protocol.search_end]
    assert comparison["test"]["window"] == [protocol.accept_start, protocol.accept_end]
    assert (comparison["search"]["in_use"]["run"], comparison["search"]["candidate"]["run"]) == (baseline["run_id"], chosen["run_id"]), "the study's own search runs, measured alike already"
    tested = {row["id"]: row["split"] for row in app.store.db.execute("SELECT id, split FROM runs WHERE task_id=?", (study.id,))}
    assert tested[comparison["test"]["in_use"]["run"]] == tested[comparison["test"]["candidate"]["run"]] == "track"
    assert comparison["test"]["in_use"]["trading_days"] == comparison["test"]["candidate"]["trading_days"] == 60
    assert app.store.task(study.id)["experiments"] == experiments, "measuring on the test is not one of the study's trials"
    assert comparison["artifact_id"] in app.assets.proposal(saved["proposal_id"])["refs"], "a review reads the comparison"
    assert "Test on days not previously observed" in app.assets.proposal(saved["proposal_id"])["body"]["rationale"]
    verdict = comparison["verdict"]
    excess = comparison["test"]["candidate"]["excess_return"] > comparison["test"]["in_use"]["excess_return"]
    drawdown = comparison["test"]["candidate"]["max_drawdown"] >= comparison["test"]["in_use"]["max_drawdown"]
    assert verdict["period"] == "test" and verdict["better"] == (excess and drawdown) and verdict["better"] == (not verdict["reasons"]), "the rules' verdict on the test"

    # New rules: the comparison is no longer the one the user decides on until it is measured again.
    app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "a_share"}}, "Charge A-share stamp duty")
    assert not app.strategy_rules.comparison(listed)["current"] and "verdict" not in app.strategy_rules.comparison(listed), "no verdict on figures under earlier rules"
    again = app.strategy_rules.compare(saved["proposal_id"])
    assert app.strategy_rules.comparison(listed)["current"] and again["search"]["in_use"]["run"] != baseline["run_id"], "the search period measured again under the new rules"
    assert again["test"]["earlier_looks"], "the first comparison is a prior look even within the same study"
    assert app.strategy_rules.comparison(listed)["verdict"]["period"] == "validation"
    assert again["test"]["candidate"]["net_return"] < comparison["test"]["candidate"]["net_return"], "stamp duty costs something"

    # The record follows the rules too: measured under the new rules over all the data, split where the version in use
    # was chosen (its search; its holdout was never checked and no comparison came before its adoption).
    status = app.tracking.status(strategy)
    assert status["stale"] and status["rules"]["measured_again"]
    updated = app.tracking.update(strategy)
    assert updated["record"]["window"] == [dates[0], dates[-1]] and not updated["stale"]
    assert updated["cutoff"] == {"date": old["dates"][69], "from": [{"kind": "search", "date": old["dates"][69]}]}
    assert len(app.studies.report(research.id)["runs"]) == 1, "measuring again is not part of the research study's report"

    # Kept as a separate strategy: adopted on its own, the original keeps its version in use.
    in_use = app.assets.active(strategy)["version"]
    kept = app.keep_separately(saved["proposal_id"], review(app, saved["proposal_id"]), "Two-name momentum")
    assert app.assets.active(strategy)["version"] == in_use and app.assets.proposal(saved["proposal_id"])["state"] == "superseded"
    separate = app.assets.active(kept["asset_id"])
    assert separate["asset"]["name"] == "Two-name momentum" and separate["asset"]["content"]["top_k"] == 2
    cut = app.tracking.cutoff(kept["asset_id"])
    assert cut["date"] == protocol.accept_end and {"kind": "comparison", "date": protocol.accept_end} in cut["from"], "its test was looked at before the user decided: in-sample for it"


@pytest.mark.engine
def test_rules_written_before_the_protocol_gained_a_field_still_match_what_was_measured_the_same_way(app, candidate):
    frame, dates = market(days=120)
    strategy, _, _ = adopted(app, candidate, frame, dates)
    _, rules = app.strategy_rules.current(strategy)
    body = rules.model_dump(mode="json")
    del body["measurement"]["sell_tax"]
    body["measurement"]["execution"].pop("impact_cost")
    older = app.strategy_rules._keep(strategy, Rules.model_validate(body), "Written before the protocol had these fields", "migration")
    app.store.db.execute("UPDATE strategy_rules SET rules=? WHERE strategy=?", (older, strategy))
    assert not app.tracking.status(strategy)["rules"]["measured_again"], "the research measured it the way these rules say"
    assert not app.tracking.update(strategy)["stale"], "a record measured under them counts"
    with pytest.raises(Refusal, match="rules_unchanged"):
        app.strategy_rules.change(strategy, {"measurement": {"sell_tax": "flat"}}, "The same rules, written out in full")


@pytest.mark.engine
def test_measuring_that_still_does_not_count_under_the_rules_fails_instead_of_repeating_forever(app, candidate, monkeypatch):
    frame, dates = market(days=120)
    strategy, old, _ = adopted(app, candidate, frame, dates)
    source_with(frame, monkeypatch)
    call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    monkeypatch.setattr(app.tracking, "_measured", lambda *args, **kwargs: None)
    with pytest.raises(Refusal, match="tracking_unmatched"):
        app.tracking.update(strategy)


@pytest.mark.engine
def test_a_study_of_a_strategy_ranks_by_what_its_rules_call_better_and_keeps_to_its_feature_cap(app, candidate, monkeypatch):
    frame, dates = market()
    strategy, old, _ = adopted(app, candidate, frame, dates)
    source_with(frame, monkeypatch)
    call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    app.strategy_rules.change(strategy, {"objective": "sharpe", "max_features": 1}, "Better means a higher Sharpe ratio, with one feature")
    default = call(app, "study.draft", {"objective": "A second feature?", "asset_ids": [strategy]})["request"]
    assert (default["metric"], default["direction"]) == ("sharpe", "maximize") and not {"metric", "direction"} & set(default["auto_fields"]), "ranked as the rules say, not by a choice"
    request = call(app, "study.draft", {"objective": "A second feature?", "auto_fields": [], "asset_ids": [strategy]})["request"]
    with pytest.raises(Refusal, match="ranks its trials"):
        admit(app, TaskRequest.model_validate({**request, "metric": "net_return"}))
    study = admit(app, TaskRequest.model_validate(request))
    study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    wide = study.call("backtest.run", {"candidate": candidate.model_copy(update={"extra_features": ("$volume/Ref($volume,5)-1",)}).model_dump(mode="json")})
    app.studies.finish(study.id, "Searched.", [wide["artifact_id"]], [], wide["run_id"], {"verdict": "Two features.", "findings": [], "limitations": [], "next_steps": []})
    with pytest.raises(Refusal, match="It uses 2 features; the rules of .* allow 1"):
        call(app, "strategy.save", {"study_id": study.id})


@pytest.mark.engine
def test_two_strategies_measured_alike_each_keep_their_own_history_of_rules(app, candidate):
    frame, dates = market(days=120)
    first, _, _ = adopted(app, candidate, frame, dates)
    second, _, _ = adopted(app, candidate.model_copy(update={"top_k": 3}), frame, dates)
    assert first != second and app.strategy_rules.view(first)["digest"] == app.strategy_rules.view(second)["digest"]
    for strategy in (first, second):
        assert [(item["source"], item["in_force"]) for item in app.strategy_rules.view(strategy)["history"]] == [("research", True)]


@pytest.mark.engine
def test_a_strategy_never_measured_gets_a_next_version_from_its_first_study(app, candidate):
    frame, dates = market(days=120)
    data = app.datasets.register(frame, downloaded(dates[-1]))
    app.assets.seed("strategy-installed", AssetContent(kind="strategy", name="Installed momentum", scope="daily", content=candidate.model_dump(mode="json")))
    drafted = call(app, "study.draft", {"objective": "Measure it and try three holdings.", "dataset": data["id"], "auto_fields": [], "asset_ids": ["strategy-installed"]})
    assert "improves" not in drafted, "nothing measured it yet, so its study is its first measurement"
    study = admit(app, TaskRequest.model_validate(drafted["request"]))
    study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    three = study.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": 3}).model_dump(mode="json")})
    app.studies.finish(study.id, "Searched.", [three["artifact_id"]], [], three["run_id"], {"verdict": "Three holdings.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    [listed] = [item for item in app.assets.proposals("draft") if item["id"] == saved["proposal_id"]]
    assert listed["parent_version"] is not None and app.strategy_rules.annotate([listed])[0]["comparison"] is None, "no version in use measured to compare beside"
    assert "out of sample" in app.assets.proposal(saved["proposal_id"])["body"]["rationale"]
