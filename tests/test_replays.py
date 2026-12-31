"""Replays (platform design §43): a finished research study run again under its own request, for learning's acceptance
of a candidate that changes how such a study is worked. It counts as no trial anywhere, never reads the holdout, keeps
no output and is listed nowhere."""

import pytest
from conftest import RUNTIME, Study, admit
from test_cohorts import nominated

from raqs.capabilities.workspace import save_strategy
from raqs.cohorts import compare
from raqs.context import WorkspaceContext
from raqs.contracts import Candidate, Refusal, TaskRequest


@pytest.mark.engine
def test_a_replay_runs_the_study_again_and_counts_nowhere(app, research_request):
    original, _ = nominated(app, research_request, "$close/Ref($close,5)-1", "short")
    later = TaskRequest.model_validate({**research_request.model_dump(mode="json"), "revises": original["study_id"]})
    replay = app.studies.replay(original["study_id"], RUNTIME)
    assert app.studies.replay(original["study_id"], RUNTIME, replay["study_id"])["study_id"] == replay["study_id"], "a repeated identity is the same replay"
    assert replay["runtime"] == {**RUNTIME, "replay_of": original["study_id"]}
    app.studies.begin(replay["study_id"], replay["runtime"])
    study = Study(app, replay["study_id"])
    run = study.call("backtest.run", {"candidate": Candidate(name="replayed", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")})
    app.studies.finish(replay["study_id"], "Measured again for learning.", [run["artifact_id"]], [], run["run_id"])
    assert app.store.task(replay["study_id"])["experiments"] == 1 and app.store.task(replay["study_id"])["request"]["objective"] == research_request.objective

    # Listed nowhere, and no version of the report it replays.
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    assert replay["study_id"] not in [row["study_id"] for row in app.registry.call("study.list", {"limit": 50}, ctx)["studies"]]
    shown = app.registry.call("data.describe", {"dataset": research_request.dataset}, ctx)
    assert [row["study_id"] for row in shown["studies"]] == [original["study_id"]] and shown["studies_total"] == 1, "the dataset lists the study, not its replay"
    revision = admit(app, later)
    assert app.studies.thread(original["study_id"]) == [original["study_id"], revision.id], "a replay is not a version of the report"
    assert app.studies.prior_experiments(revision.id) == app.store.task(original["study_id"])["experiments"]

    # It never reads the holdout, is never ranked, and nothing is saved from it.
    with pytest.raises(Refusal, match="replay_holdout"):
        app.evaluate(replay["study_id"], run["run_id"])
    with pytest.raises(Refusal, match="cohort_replay"):
        compare(app.store, [original, {"study_id": replay["study_id"], "run_id": run["run_id"]}])
    with pytest.raises(Refusal, match="replay_save"):
        save_strategy(ctx, replay["study_id"], run["run_id"])
    # Only a finished study is replayed, and a replay is not replayed again.
    with pytest.raises(Refusal, match="replay_source"):
        app.studies.replay(replay["study_id"], RUNTIME)
    with pytest.raises(Refusal, match="replay_source"):
        app.studies.replay(revision.id, RUNTIME)
