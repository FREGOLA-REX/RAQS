"""A measurement keeps its first formation without inventing a study window (§82)."""

import copy

import pytest
from pydantic import ValidationError
from test_question_lines import dataset, drafted  # noqa: F401 - shared dataset fixture
from test_workspace import call

from raqs.app import App
from raqs.contracts import Candidate, Protocol, digest
from raqs.strategies import described
from raqs.strategy_rules import measurement_of, normalized


def test_measurement_normalization_preserves_first_formation_and_legacy_serialization():
    protocol = Protocol(search_start="2023-04-03", search_end="2026-01-09", accept_start="2026-01-12", accept_end="2026-10-23", first_formation="2023-04-03")
    measured = measurement_of(protocol)
    assert normalized(measured) == measured == normalized(normalized(measured))
    legacy = measurement_of(protocol.model_copy(update={"first_formation": None}))
    assert "first_formation" not in legacy
    assert digest(normalized(legacy)) == digest(legacy)
    assert digest(normalized({"fee_bps": 5})) == digest(legacy), "legacy omitted defaults keep the same measurement"
    for change in ({"fee_bps": -1}, {"sell_tax": "a_share", "sell_tax_bps": 5}, {"unexpected_field": True}):
        with pytest.raises(ValidationError):
            normalized({**measured, **change})


def counts(app):
    tables = ("question_lines", "strategy_rules", "strategy_rules_versions", "strategy_rules_changes", "improvement_loops", "improvement_campaigns")
    return {name: app.store.db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0] for name in tables}


def test_question_first_formation_survives_start_rule_read_restart_and_round(app, dataset, candidate):
    draft = drafted(app, dataset, candidate)
    formation = draft["request"]["protocol"]["search_start"]
    draft = drafted(app, dataset, candidate, protocol={**draft["request"]["protocol"], "first_formation": formation})
    status = app.improvement.start_line(draft["request"])
    line = status["strategy"]
    key, rules = app.strategy_rules.current(line)
    assert rules.measurement["first_formation"] == formation
    assert status["campaign"]["rules"] == key
    reopened = App(app.store.root, app.settings)
    try:
        assert reopened.strategy_rules.current(line)[1].measurement == rules.measurement
        first = reopened.improvement.claim(line)
        request = call(reopened, "study.draft", {"objective": "Measure the unchanged starting ideas.", "round": first["id"]})["request"]
        assert request["protocol"]["first_formation"] == formation
        assert measurement_of(Protocol.model_validate(request["protocol"])) == rules.measurement
    finally:
        reopened.close()


def test_question_rejects_invalid_actual_windows_and_rolls_back_partial_start(app, dataset, candidate, monkeypatch):
    draft = drafted(app, dataset, candidate)
    body = draft["request"]
    before = counts(app)
    for change in ({"first_formation": body["protocol"]["accept_start"]}, {"first_formation": "1999-01-01"}, {"search_end": body["protocol"]["accept_start"]}, {"train_end": body["protocol"]["search_start"]}):
        invalid = copy.deepcopy(body)
        invalid["protocol"].update(change)
        with pytest.raises(ValidationError):
            app.improvement.start_line(invalid)
        assert counts(app) == before
    original = app.strategy_rules.set_for_line

    def fail_after_rules(*args, **kwargs):
        original(*args, **kwargs)
        assert counts(app)["question_lines"] == before["question_lines"] + 1
        raise RuntimeError("controlled failure after the rules were written")

    monkeypatch.setattr(app.strategy_rules, "set_for_line", fail_after_rules)
    with pytest.raises(RuntimeError, match="controlled failure"):
        app.improvement.start_line(body)
    assert counts(app) == before


def scheduled_draft(app, dataset, candidate):
    baseline = candidate.model_copy(update={"name": "Flat baseline", "expression": "$close*0", "top_k": 6}).model_dump(mode="json")
    return drafted(app, dataset, candidate, baseline=baseline, protocol={"rebalance_schedule": {"unit": "session", "every": 20}})


def test_question_descriptions_follow_the_protocol_schedule_without_rewriting_candidates(app, dataset, candidate):
    draft = scheduled_draft(app, dataset, candidate)
    original = copy.deepcopy(draft["request"])
    for item in [draft["baseline"], *draft["controls"], *draft["ideas"]]:
        assert "rebalanced every 20 trading days" in item["described"]
        assert "rebalanced every trading day" not in item["described"]
    assert "rebalanced every trading day" in described(original["ideas"][0]), "without a study measurement, the candidate owns its cadence"
    line = app.improvement.start_line(draft["request"])["strategy"]
    first = app.improvement.claim(line)
    brief = app.improvement.brief(first["id"])
    assert "rebalanced every 20 trading days" in brief["strategy"]["described"]
    assert "rebalanced every 20 trading days" in brief["parent"]["described"]
    assert "rebalanced every trading day" not in brief["summary"]
    assert "rebalanced every 20 trading days" in brief["summary"]
    assert draft["request"] == original
    request = call(app, "study.draft", {"objective": "Measure the unchanged starting ideas.", "round": first["id"]})["request"]
    assert request["protocol"]["rebalance_schedule"] == original["protocol"]["rebalance_schedule"]
    assert Candidate.model_validate(request["initial_candidate"]).rebalance_every == 1


@pytest.mark.engine
def test_measured_study_description_uses_its_actual_schedule(app, candidate):
    from conftest import admit
    from test_strategy_rules import market
    from test_tracking import downloaded

    from raqs.contracts import TaskRequest

    frame, dates = market(days=480)
    dataset = app.datasets.register(frame, downloaded(dates[-1]))
    draft = scheduled_draft(app, dataset, candidate)
    line = app.improvement.start_line(draft["request"])["strategy"]
    first = app.improvement.claim(line)
    request = TaskRequest.model_validate(call(app, "study.draft", {"objective": "Measure the fixed baseline.", "round": first["id"]})["request"])
    study = admit(app, request)
    run = study.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    receipt = app.store.artifact(run["artifact_id"])
    view = app.studies.report(study.id, run["run_id"])
    measured = next(item for item in view["runs"] if item["run_id"] == run["run_id"])
    assert "rebalanced every 20 trading days" in measured["candidate"]["construction"]
    assert receipt["candidate"]["rebalance_every"] == 1
    assert receipt["protocol"]["rebalance_schedule"]["every"] == 20
    assert receipt["execution"]["rebalance_dates"], "an actual deterministic run supplied the displayed construction"

    idea = study.call("backtest.run", {"candidate": draft["request"]["ideas"][0]})
    app.studies.finish(study.id, "Measured the fixed baseline and one starting idea.", [run["artifact_id"], idea["artifact_id"]], [], idea["run_id"], {"verdict": "Measured once; no market-effect claim.", "findings": [], "limitations": [], "next_steps": []})
    app.improvement.settle(first["id"])
    following = app.improvement.claim(line)
    brief = app.improvement.brief(following["id"])
    assert brief["leaders"], "actual scored archive entries must reach the subsequent round"
    for leader in brief["leaders"]:
        assert "candidate" not in leader, "the public projection keeps its existing contract"
        assert "rebalanced every 20 trading days" in leader["described"]
