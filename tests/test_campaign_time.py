"""Campaign control on simulated data: actual admission, cancellation and durable clock, not economic effect."""

import sys
import threading
import time
from types import SimpleNamespace

import pytest
from conftest import admit
from test_improvement import SMALL, adopted
from test_improvement import data as market_data

import raqs.improvement as improvement
from raqs.app import App
from raqs.contracts import Refusal, TaskRequest
from raqs.process import process


@pytest.fixture(name="data")
def campaign_market(app, monkeypatch):
    return market_data.__wrapped__(app, monkeypatch)


def begin(app, data, candidate, monkeypatch):
    strategy = adopted(app, data, candidate)
    now = {"value": time.time()}
    monkeypatch.setattr(improvement, "time", SimpleNamespace(time=lambda: now["value"]))
    campaign = app.improvement.start(strategy, settings={**SMALL, "hours": 0.5})["campaign"]
    return strategy, campaign["id"], now


def test_expiry_stops_execution_preserves_evidence_and_does_not_reopen_the_allowance(app, data, candidate, monkeypatch, tmp_path):
    strategy, campaign, clock = begin(app, data, candidate, monkeypatch)
    round_ = app.improvement.claim(strategy)
    request = TaskRequest.model_validate(app.improvement.study_request(round_["id"], "Measure the admitted starting point."))
    study = admit(app, request)
    measured = study.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    context = study.context()
    # The same callback used by a numerical worker must terminate a real held child as the campaign expires.
    timer = threading.Timer(0.2, lambda: clock.update(value=clock["value"] + 1801))
    started = time.monotonic()
    timer.start()
    try:
        with pytest.raises(Refusal, match="cancelled"):
            process([sys.executable, "-c", "import time; time.sleep(30)"], "", 30, context.stopped, tmp_path, tmp_path / "out", tmp_path / "err")
    finally:
        timer.join()
    assert time.monotonic() - started < 3
    with pytest.raises(Refusal, match="campaign_time_limit"):
        study.call("backtest.run", {"candidate": request.initial_candidate.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 1, "expiry refuses before reserving another slot"
    listed = next(item for item in app.improvement.list() if item["strategy"] == strategy)
    assert listed["campaign"]["state"] == "finishing"
    assert app.store.task(study.id)["state"] == "budget_exhausted"
    app.improvement.settle(round_["id"])
    done = app.improvement.conclude(campaign)
    assert done["state"] == "done" and done["outcome"]["result"] == "time_limit"
    assert app.store.artifact(measured["artifact_id"], task_id=study.id)
    assert app.assets.waiting(strategy) == []
    assert app.improvement.campaign(campaign)["used"]["seconds"] == done["used"]["seconds"]


def test_pause_holds_only_between_rounds_and_restart_keeps_elapsed_time(app, data, candidate, monkeypatch):
    strategy, campaign, clock = begin(app, data, candidate, monkeypatch)
    initial = clock["value"]
    clock["value"] += 30
    app.improvement.configure(strategy, state="paused")
    assert app.improvement.deadline(campaign) is None
    clock["value"] += 100
    assert app.improvement.campaign(campaign)["used"]["seconds"] == 30
    app.improvement.configure(strategy, state="on")
    assert app.improvement.deadline(campaign) == initial + 1900
    reopened = App(app.store.root, app.settings)
    try:
        assert reopened.improvement.deadline(campaign) == initial + 1900
        assert reopened.improvement.campaign(campaign)["used"]["seconds"] == 30
    finally:
        reopened.close()
    round_ = app.improvement.claim(strategy)
    app.improvement.configure(strategy, state="paused")
    assert app.improvement.deadline(campaign) == initial + 1900, "the round already running still spends time"
    clock["value"] += 20
    app.improvement.fail(round_["id"], "Controlled round ended without starting a study")
    assert app.improvement.deadline(campaign) is None
    assert app.improvement.campaign(campaign)["used"]["seconds"] == 50
    clock["value"] += 200
    app.improvement.finish_now(strategy)
    assert app.improvement.deadline(campaign) == clock["value"] + 1750, "final validation only gets the remaining allowance"


@pytest.mark.parametrize("interruption", ["deadline", "user_stop"])
def test_interruption_during_final_comparison_does_not_propose_an_unvalidated_version(app, data, candidate, monkeypatch, interruption):
    strategy, campaign, clock = begin(app, data, candidate, monkeypatch)
    app.improvement.finish_now(strategy)
    # A controlled qualifying entry reaches the final-comparison boundary; no preferred trading answer is asserted.
    monkeypatch.setattr(app.improvement, "_archive", lambda _: [{"qualified": True, "cv": {"lower": 1}, "study": "controlled-study", "candidate": candidate.model_dump()}])
    monkeypatch.setattr(app.improvement, "_diagnostics", lambda *_: {})
    invoked = []

    def held_compare(_strategy, _study, _parent, _content, cancelled):
        invoked.append(True)
        if interruption == "deadline":
            clock["value"] += 1801
        else:
            app.improvement.configure(strategy, state="stopped")
        assert cancelled()
        raise Refusal("cancelled", "The final comparison hit the same campaign deadline")

    monkeypatch.setattr(app.strategy_rules, "measure", held_compare)
    done = app.improvement.conclude(campaign)
    assert invoked == [True]
    assert done["outcome"]["result"] == ("time_limit" if interruption == "deadline" else "stopped")
    assert done["state"] == ("done" if interruption == "deadline" else "stopped")
    assert app.assets.waiting(strategy) == []
    assert "test" not in done["outcome"], "do not publish partial comparison numbers as a completed test"


def test_campaign_time_is_the_platform_running_time_not_its_downtime(app, data, candidate, monkeypatch):
    """Platform design §222: the campaign's allowance counts as a work unit's does, wall time less the Studio's
    recorded downtime (studio/src/clock.ts), so a closed machine does not spend it."""
    import json

    record = app.store.root / "running-clock.json"
    record.write_text(json.dumps({"offline": 0, "alive": 0}))
    strategy, campaign, clock = begin(app, data, candidate, monkeypatch)
    clock.update(value=clock["value"] + 600)
    assert app.improvement._used(campaign)["seconds"] == pytest.approx(600, abs=1)
    # The Studio was down three hours: its record grows by them, as the wall clock does.
    record.write_text(json.dumps({"offline": 3 * 3600 * 1000, "alive": 0}))
    clock.update(value=clock["value"] + 3 * 3600)
    assert app.improvement._used(campaign)["seconds"] == pytest.approx(600, abs=1)
    assert not app.improvement.expired(campaign), "half an hour's allowance, ten minutes of it used"


def test_a_round_is_not_begun_without_time_left_for_the_final_test(app, data, candidate, monkeypatch):
    """§222: final validation is part of the allowance, so a round starts only when the time after it still covers the
    final test; otherwise the campaign goes to its finish with what it has."""
    strategy, campaign, clock = begin(app, data, candidate, monkeypatch)
    clock.update(value=clock["value"] + 1800 - improvement.FINAL_RESERVE_SECONDS - improvement.MIN_ROUND_SECONDS + 60)
    with pytest.raises(Refusal, match="kept for the final test"):
        app.improvement.claim(strategy)
    assert app.improvement.campaign(campaign)["state"] == "finishing"
    assert not app.improvement.expired(campaign), "the time kept is still there for the finish"
