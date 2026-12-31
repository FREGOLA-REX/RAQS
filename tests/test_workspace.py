"""Workspace capabilities: what the product and the copilot read and prepare outside a study."""

from datetime import date, timedelta

import pytest
from conftest import admit

from raqs.context import WorkspaceContext
from raqs.contracts import Refusal, TaskRequest


def workspace(app):
    return WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)


def call(app, name, arguments=None):
    return app.registry.call(name, arguments or {}, workspace(app))


@pytest.mark.engine
def test_workspace_fixed_draft_constrains_the_backtest_after_a_diagnostic(app, research_request, candidate):
    args = {"objective": "Measure one unchanged baseline, with no search", "dataset": research_request.dataset,
            "protocol": research_request.protocol.model_dump(mode="json"), "auto_fields": [],
            "initial_candidate": candidate.model_dump(mode="json"), "candidate_policy": "fixed",
            "budget": {"experiments": 2}}
    draft = call(app, "study.draft", args)
    request = TaskRequest.model_validate(draft["request"])
    assert request.candidate_policy == "fixed"
    study = admit(app, request)
    study.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})
    assert study.task["experiments"] == 1
    changed = candidate.model_copy(update={"top_k": candidate.top_k + 1})
    with pytest.raises(Refusal, match="candidate_policy"):
        study.call("backtest.run", {"candidate": changed.model_dump(mode="json")})
    assert study.task["experiments"] == 1, "a policy refusal cannot consume another numerical experiment"
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    assert run["artifact_id"] and study.task["experiments"] == 2


def test_workspace_candidate_policy_default_and_campaign_ownership(app, market, candidate):
    args = {"objective": "Prepare a baseline", "dataset": market["id"], "initial_candidate": candidate.model_dump(mode="json")}
    assert call(app, "study.draft", args)["request"]["candidate_policy"] == "seed"
    with pytest.raises(ValueError, match="concrete starting candidate"):
        call(app, "study.draft", {"objective": "No undefined fixed method", "dataset": market["id"], "candidate_policy": "fixed"})
    for policy in ("seed", "fixed"):
        with pytest.raises(Refusal, match="evaluator_frozen"):
            call(app, "study.draft", {"objective": "Campaign owns its policy", "round": "round-owned", "candidate_policy": policy})


def test_workspace_summary_handles_recover_the_original_manifest_and_study_without_exposing_price_rows(app, research_request):
    from conftest import create

    task = create(app, research_request)
    shown = call(app, "data.describe", {"dataset": research_request.dataset})
    original = app.datasets.metadata(research_request.dataset)
    assert shown["sha256"] == original["sha256"]
    restored = call(app, "artifact.read", {"artifact_id": shown["evidence_ref"], "section": "sha256"})
    assert restored["content"] == original["sha256"]
    study = call(app, "study.inspect", {"study_id": task})
    request = call(app, "artifact.read", {"artifact_id": study["evidence_ref"], "section": "request"})
    assert request["content"] == app.store.task(task)["request"], "the study's request, whole, as it was admitted"
    assert study["request"]["dataset"] == request["content"]["dataset"], "study.inspect reads it in brief"
    with pytest.raises(Refusal, match="artifact_section"):
        call(app, "artifact.read", {"artifact_id": research_request.dataset, "section": "prices"})
    assert app.store.task(task)["experiments"] == 0


def test_an_artifact_too_large_to_show_whole_is_shown_as_its_parts_and_a_bare_name_below_the_roots_is_read_where_it_is():
    # Finding 159 (S1 on r64): about 10 of 35 learning-study calls were refusals while finding a way through a capture.
    from raqs.capabilities.evidence import present_artifact

    capture = {"transcript": {"said": "Check point-in-time members", "steps": ["a"]}, "units": [{"answer": "x" * 20000, "brief": "Audit"}], "big": {str(key): "y" * 1000 for key in range(30)}, "a": {"note": 1}, "b": {"note": 2}}
    said = present_artifact("art-c", capture, "said")
    assert (said["section"], said["evidence_ref"], said["content"]) == ("/transcript/said", "art-c:/transcript/said", "Check point-in-time members")
    big = present_artifact("art-c", capture, "/big")
    assert "content" not in big and big["parts"][0] == {"section": "/big/0", "kind": "str", "chars": 1002} and len(big["parts"]) == 30
    row = present_artifact("art-c", capture, "units")
    assert row["section"] == "/units/0" and [part["section"] for part in row["parts"]] == ["/units/0/answer", "/units/0/brief"] and row["next_offset"] is None
    assert present_artifact("art-c", capture, "/units/0/brief")["content"] == "Audit"
    with pytest.raises(Refusal, match="note is at /a/note, /b/note: read one by its pointer"):
        present_artifact("art-c", capture, "note")
    with pytest.raises(Refusal, match="Available roots"):
        present_artifact("art-c", capture, "missing")
    with pytest.raises(Refusal, match=r"/units/0/original does not exist: /units/0 holds answer, brief"):
        present_artifact("art-c", capture, "/units/0/original")


def test_draft_schema_keeps_ranking_fields_separate_from_the_measurement_protocol(app, market):
    draft = call(app, "study.draft", {"objective": "Measure net return with fixed costs", "dataset": market["id"], "metric": "net_return", "direction": "maximize", "protocol": {"fee_bps": 7, "slippage_bps": 0}, "budget": {"experiments": 2}})
    request = TaskRequest.model_validate(draft["request"])
    assert (request.metric, request.direction, request.protocol.fee_bps) == ("net_return", "maximize", 7)
    assert "metric" not in request.auto_fields and "direction" not in request.auto_fields
    with pytest.raises(Refusal, match="metric"):
        call(app, "study.draft", {"objective": "Misplaced ranking field", "dataset": market["id"], "protocol": {"metric": "net_return"}})
    with pytest.raises(Refusal, match="tool_arguments"):
        call(app, "study.draft", {"objective": "Read library material", "dataset": market["id"], "resources": [{"evidence_ref": "art-coverage", "description": "A calculation result is not a library binding"}]})


def test_a_draft_binds_only_what_a_study_may_and_says_how_the_rest_reaches_the_work(app, market):
    from raqs.memory import MemoryEntry

    # As in the 10-24 chain (platform design §50): an agent tried to hand a project decision to a team through the binding.
    entry = app.memory.save(MemoryEntry(scope="organization", kind="decision", text="Treat the 2026 period as already examined."))
    with pytest.raises(Refusal, match=rf"asset_binding.*{entry['id']} is a memory entry: a memory entry reaches every agent that may read it through memory each turn; to make sure a member uses it, say it in the brief"):
        call(app, "study.draft", {"objective": "Compare two signals.", "dataset": market["id"], "asset_ids": [entry["id"]], "budget": {"experiments": 2}})


def test_a_study_reads_with_its_report_whole_and_every_part_readable_in_full(app, research_request):
    from conftest import create

    task = create(app, research_request)
    shown = call(app, "study.inspect", {"study_id": task})
    assert shown["evidence_ref"] == task and "whole" in shown and shown["request"]["dataset"] == research_request.dataset
    assert isinstance(shown["execution_record"]["calls"], int), "the execution record comes as counts"
    full = call(app, "artifact.read", {"artifact_id": task, "section": "execution_record"})
    assert isinstance(full["content"]["calls"], list), "artifact_read reads the part whole"


def test_draft_admission_and_experiment_share_the_schedule_contract_before_spending_budget(app, research_request, candidate):
    from raqs.contracts import RebalanceSpec

    protocol = research_request.protocol.model_copy(update={"rebalance_schedule": RebalanceSpec(unit="session", every=20)})
    conflicting = candidate.model_copy(update={"rebalance_every": 20})
    args = {"objective": "Compare fixed rules", "dataset": research_request.dataset, "protocol": protocol.model_dump(mode="json"), "initial_candidate": conflicting.model_dump(mode="json")}
    with pytest.raises(Refusal, match="rebalance_definition"):
        call(app, "study.draft", args)
    with pytest.raises(Refusal, match="rebalance_definition"):
        app.studies.create(research_request.model_copy(update={"protocol": protocol, "initial_candidate": conflicting}).model_dump(mode="json"), {"kind": "contract_test"})
    study = admit(app, research_request.model_copy(update={"protocol": protocol}))
    with pytest.raises(Refusal, match="rebalance_definition"):
        study.call("backtest.run", {"candidate": conflicting.model_dump(mode="json")})
    assert app.store.task(study.id)["experiments"] == 0
    assert app.store.db.execute("SELECT COUNT(*) FROM runs WHERE task_id=?", (study.id,)).fetchone()[0] == 0
    args["initial_candidate"] = {"name": "Fixed baseline", "expression": candidate.expression, "top_k": 3}
    drafted = call(app, "study.draft", args)
    # The protocol owns the cadence, so the candidate's dormant default is not shown beside it as a rival (C1 on r47:
    # an every-session rebalance_every under a 20-session schedule stopped a study until it was told which binds).
    shown = drafted["request"]["initial_candidate"]
    assert "rebalance_every" not in shown and "rebalance" not in shown
    assert drafted["request"]["protocol"]["rebalance_schedule"]["every"] == 20
    kept = app.store.artifact(drafted["draft_id"])["request"]["initial_candidate"]
    assert kept["rebalance_every"] == 1, "the draft a study starts from keeps the whole request"
    from raqs.audit import reconcile
    from raqs.contracts import Candidate

    scheduled = admit(app, research_request.model_copy(update={"protocol": protocol, "initial_candidate": Candidate.model_validate(args["initial_candidate"])}))
    assert "rebalance_every" not in app.studies.brief(scheduled.id)["request"]["initial_candidate"]
    ran = scheduled.call("backtest.run", {"candidate": shown})
    assert "rebalance_every" not in ran["candidate"] and "rebalance" not in ran["candidate"]
    assert "previous bar account equity" in ran["units"]["turnover"], "turnover comes with its basis"
    audit = reconcile(app.store.artifact(ran["artifact_id"]), app.datasets)
    assert audit["checks"]["turnover"] is True
    assert audit["recomputed"]["turnover"] == pytest.approx(ran["metrics"]["turnover"]) and audit["recomputed"]["turnover_basis"] == ran["units"]["turnover"]
    del args["initial_candidate"]["name"]
    with pytest.raises(Refusal, match="name.*required"):
        call(app, "study.draft", args)


def test_research_reads_its_status_and_exact_bounded_coverage_without_future_actions(app, research_request):
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=71, assets=6, days=100)
    dates = sorted(frame.date.unique())
    missing = dates[50]
    frame = frame[~((frame.instrument == "SIM0003") & (frame.date == missing))]
    meta = app.datasets.register(frame, {**source, "adjustment_factors": {"SIM0003": [[dates[20], 1.5], [dates[90], 2.0]]}})
    study = admit(app, research_request.model_copy(update={"dataset": meta["id"]}))
    described = study.call("data.describe")
    assert described["sha256"] == meta["sha256"]
    coverage = described["coverage"]
    one = next(item for item in coverage["instruments"] if item["instrument"] == "SIM0003")
    assert one["missing_dates"] == [missing]
    assert not coverage["same_observed_dates"] and "not an independent" in coverage["calendar_basis"]
    assert max(coverage["calendar"]) <= research_request.protocol.search_end
    exact = study.call("artifact.read", {"artifact_id": meta["id"], "section": "coverage"})
    assert exact["content"] == coverage
    outside = call(app, "data.describe", {"dataset": meta["id"], "start": research_request.protocol.search_start, "end": research_request.protocol.search_end, "symbols": ["SIM0003"]})
    assert outside["coverage"]["instruments"] == [one]
    assert "prices" not in outside and "rows" not in outside["coverage"]
    restored = call(app, "artifact.read", {"artifact_id": outside["evidence_ref"], "section": "/coverage/instruments"})
    assert restored["content"] == [one]
    assert study.call("artifact.read", {"artifact_id": outside["evidence_ref"], "section": "/coverage/instruments"})["content"] == [one]
    future = call(app, "data.describe", {"dataset": meta["id"], "symbols": ["SIM0003"]})
    with pytest.raises(Refusal, match="coverage_scope"):
        study.call("artifact.read", {"artifact_id": future["evidence_ref"]})
    # A whole-window audit (§223) is held to the same cutoff inside a study.
    audited = call(app, "data.describe", {"dataset": meta["id"], "audit": True})
    with pytest.raises(Refusal, match="coverage_scope"):
        study.call("artifact.read", {"artifact_id": audited["evidence_ref"]})
    searched = call(app, "data.describe", {"dataset": meta["id"], "audit": True, "end": research_request.protocol.search_end})
    assert study.call("artifact.read", {"artifact_id": searched["evidence_ref"], "section": "/coverage/missing_bars"})["content"] == [{"instrument": "SIM0003", "sessions": 1, "first": missing, "last": missing}]
    from raqs.contracts import LearningRequest

    lesson = admit(app, LearningRequest(objective="Review explicitly supplied coverage evidence", feedback_refs=(outside["evidence_ref"],)))
    assert lesson.call("artifact.read", {"artifact_id": outside["evidence_ref"], "section": "/coverage/instruments"})["content"] == [one]
    with pytest.raises(Refusal, match="coverage_scope"):
        lesson.call("artifact.read", {"artifact_id": future["evidence_ref"]})
    with pytest.raises(Refusal, match="coverage_window"):
        call(app, "data.describe", {"dataset": meta["id"], "start": "not-a-date"})
    with pytest.raises(Refusal, match="coverage_window"):
        call(app, "data.describe", {"dataset": meta["id"], "start": "1900-01-01"})
    with pytest.raises(Refusal, match="coverage_symbols"):
        call(app, "data.describe", {"dataset": meta["id"], "symbols": ["NOT_IN_DATA"]})
    history = study.call("artifact.read", {"artifact_id": meta["id"], "section": "/source/adjustment_factors/SIM0003"})
    assert history["content"] == [[dates[20], 1.5]]
    own = study.call("artifact.read", {"artifact_id": study.id, "section": "experiments"})
    assert own["content"] == 0
    original = study.call("artifact.read", {"artifact_id": study.id, "section": "request"})
    assert original["content"]["dataset"] == meta["id"]
    sibling = admit(app, research_request)
    with pytest.raises(Refusal, match="unknown_artifact"):
        study.call("artifact.read", {"artifact_id": sibling.id})


def test_overview_lists_data_studies_and_assets(app, research_request):
    study = admit(app, research_request)
    overview = call(app, "workspace.overview")
    assert [item["id"] for item in overview["datasets"]] == [research_request.dataset]
    assert overview["studies"][0]["study_id"] == study.id
    assert overview["studies"][0]["state"] == "running"


def test_a_draft_is_a_valid_request_with_ordered_windows_and_agent_prepared_choices(app, market):
    draft = call(
        app, "study.draft", {"objective": "Does 20-day momentum predict returns?", "dataset": market["id"]}
    )
    request = TaskRequest.model_validate(draft["request"])
    windows = draft["windows"]
    assert windows["train_end"] < windows["search_start"] <= windows["search_end"] < windows["accept_start"]
    assert windows["accept_end"] == market["dates"][-1]
    assert set(draft["prepared_by_agent"]) == {
        "metric",
        "direction",
        "horizon",
        "universe",
        "factor_diagnostics",
    }
    assert request.metric == "auto"
    fixed = call(
        app,
        "study.draft",
        {
            "objective": "Fixed horizon",
            "dataset": market["id"],
            "protocol": {"horizon": 5, "fee_bps": 3},
            "auto_fields": ["horizon", "metric"],
        },
    )
    assert fixed["prepared_by_agent"] == ["metric"], "a field the user fixed is not left to the agent"
    assert fixed["request"]["protocol"]["fee_bps"] == 3
    with pytest.raises(Refusal, match="study_split"):
        call(app, "study.draft", {"objective": "x", "dataset": market["id"], "split": [0.6, 0.5, 0.1]})
    # A draft that could never start is refused while it can still be changed, as admission would refuse it.
    with pytest.raises(Refusal, match="task_dates") as beyond:
        call(app, "study.draft", {"objective": "x", "dataset": market["id"], "protocol": {"accept_end": "2099-12-31"}})
    assert "outside the data, which covers" in beyond.value.detail


@pytest.mark.engine
def test_result_view_serves_summary_series_and_filtered_records(app, research_request, candidate):
    study = admit(app, research_request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    summary = call(app, "result.view", {"artifact_id": run["artifact_id"]})
    assert summary["kind"] == "backtest" and summary["study_id"] == study.id
    assert summary["reconciliation"]["passed"]
    assert summary["metrics"]["net_return"] == run["metrics"]["net_return"]
    assert summary["source_ref"] == run["artifact_id"]
    assert summary["input_sha256"] == app.store.artifact_meta(run["artifact_id"])["sha256"]
    assert "same executed account" in summary["gross_return_basis"]
    assert summary["settings"]["annualization"] > 0
    assert {"annual_return", "annual_volatility", "sharpe", "max_drawdown"} <= summary["gross_risk"].keys()
    # The reference is stated in the result itself, so every reader compares with it the same way.
    assert "no trading costs" in summary["relative"]["basis"] and "relative_wealth_return" in summary["relative"]["basis"]
    by_run = call(app, "artifact.read", {"artifact_id": run["run_id"], "section": "metrics"})
    assert by_run["artifact_id"] == run["artifact_id"]
    assert by_run["content"]["net_return"] == run["metrics"]["net_return"]
    series = call(app, "result.view", {"artifact_id": run["artifact_id"], "section": "series"})
    assert len(series["equity"]) == len(app.store.artifact(run["artifact_id"])["daily"])
    records = call(
        app,
        "result.view",
        {"artifact_id": run["artifact_id"], "section": "records", "query": {"section": "fills", "limit": 3}},
    )
    assert 0 < len(records["value"]) <= 3


@pytest.mark.engine
def test_a_nominated_candidate_is_evaluated_once_and_stays_sealed_inside_its_study(app, research_request, candidate):
    study = admit(app, research_request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    with pytest.raises(Refusal, match="candidate_run"):
        app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], "run-unknown")
    app.studies.finish(study.id, "Candidate measured on search only.", [run["artifact_id"]], [], run["run_id"])
    final = call(app, "study.evaluate", {"study_id": study.id})
    assert final["source_run"] == run["run_id"] and final["evidence_ref"] == final["artifact_id"]
    with pytest.raises(Refusal, match="accept_already_used"):
        call(app, "study.evaluate", {"study_id": study.id})
    inspected = call(app, "study.inspect", {"study_id": study.id})
    assert inspected["answer"]["candidate_run"] == run["run_id"]
    assert inspected["acceptance"]["artifact_id"] == final["artifact_id"]
    assert call(app, "result.view", {"artifact_id": final["artifact_id"]})["split"] == "accept"
    with pytest.raises(Refusal, match="sealed_evidence"):
        call(app, "artifact.read", {"artifact_id": final["run_id"], "section": "metrics"})
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.context().evidence(final["artifact_id"])


def test_a_study_without_a_nominated_candidate_has_nothing_to_evaluate(app, research_request):
    study = admit(app, research_request)
    described = study.call("data.describe")
    study.finish("Source inspected; nothing tradable.", [described["evidence_ref"]])
    with pytest.raises(Refusal, match="candidate_run"):
        call(app, "study.evaluate", {"study_id": study.id})


@pytest.mark.engine
def test_a_study_reads_as_a_report_with_its_numbers_from_the_receipts(app, research_request, candidate):
    created = app.studies.create(research_request.model_dump(mode="json"), {"kind": "contract_test", "version": "1"}, title="Does five-day momentum still work after costs?")
    app.studies.begin(created["study_id"], {"kind": "contract_test", "version": "1"})
    study_id = created["study_id"]
    from conftest import Study

    study = Study(app, study_id)
    diagnosed = study.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    narrative = {"verdict": "A small loss after costs; no evidence that it works.", "findings": ["The search-period net return is negative."], "limitations": ["Simulated data."], "next_steps": ["Check again on real data."]}
    app.studies.finish(study_id, "Measured.", [run["artifact_id"]], [], run["run_id"], narrative)
    call(app, "study.evaluate", {"study_id": study_id})
    report = app.studies.report(study_id)
    assert report["title"] == "Does five-day momentum still work after costs?" and report["narrative"]["verdict"].startswith("A small loss")
    assert report["setup"]["data"]["simulated"] is True and report["setup"]["costs"]["fee_bps"] == research_request.protocol.fee_bps
    [row] = [item for item in report["runs"] if item["run_id"] == run["run_id"]]
    assert row["nominated"] and row["metrics"]["net_return"] == run["metrics"]["net_return"] and "diagnostics" not in row
    [factor] = [item for item in report["runs"] if item["run_id"] == diagnosed["run_id"]]
    measured = factor["diagnostics"]
    assert measured["horizon"] == research_request.protocol.horizon and measured["ic"] == diagnosed["metrics"]["ic"]
    assert measured["ic_confidence_lower"] <= measured["ic"] <= measured["ic_confidence_upper"] and len(measured["groups"]) == 5
    assert research_request.protocol.horizon in [row["horizon"] for row in measured["horizons"]]
    assert measured["ic_series"] and {"rank_autocorrelation", "top_group_turnover"} <= set(measured["stability"]) and 0 < measured["coverage"] <= 1
    profile = row["performance"]
    assert profile["risk"]["sortino"] is not None or profile["risk"]["annual_volatility"] is not None
    assert profile["months"] and profile["exposure"] and profile["activity"] and profile["relative"]["status"] == "universe_benchmark"
    regimes = {}
    for entry in profile["regimes"]:
        regimes.setdefault(entry["dimension"], []).append(entry)
    assert set(regimes) == {"trend", "volatility"}, "sessions are classed by trend and by volatility"
    sessions = len(app.store.artifact(run["artifact_id"])["daily"]) - profile["regime_window"]
    assert all(sum(entry["sessions"] for entry in entries) == sessions for entries in regimes.values()), "each session after the lookback is classed once per dimension"
    assert profile["relative"]["up_capture"] is not None and profile["relative"]["down_capture"] is not None
    parts = profile["attribution"]["attribution"]
    assert abs(sum(value for key, value in parts.items() if key != "total") - parts["total"]) < 1e-9, "the parts add up to the net return"
    # Linked (Carino): the parts compound to the account's own net return, not to a sum of daily returns.
    assert parts["total"] == pytest.approx(app.store.artifact(run["artifact_id"])["metrics"]["net_return"], abs=1e-9)
    assert set(profile["attribution"]["styles"]) <= {"size", "momentum", "volatility"} and "momentum" in profile["attribution"]["styles"]
    assert report["setup"]["data"]["source"]["kind"] == "simulated" and report["setup"]["data"]["source"]["derived"] is None
    equity = row["account"]["equity"]
    receipt = app.store.artifact(run["artifact_id"])
    assert abs(equity[-1]["strategy"] - receipt["daily"][-1]["account"] / receipt["protocol"]["initial_cash"]) < 1e-12
    assert report["acceptance"]["metrics"]["net_return"] is not None and report["acceptance"]["account"]["equity"]
    assert report["audit"]["evidence_refs"] == [run["artifact_id"]] and report["audit"]["objective"] == research_request.objective
    assert app.studies.describe(study_id)["title"] == "Does five-day momentum still work after costs?"


def test_a_drafts_given_boundaries_land_on_trading_days_and_the_rest_follow_from_them(app, market):
    # C1 on r40: a draft naming the search and holdout was refused for the default split's train_end and search_end,
    # and again for a holdout starting on a holiday.
    dates = market["dates"]
    holiday = (date.fromisoformat(dates[40]) + timedelta(days=1)).isoformat()
    while holiday in dates:
        holiday = (date.fromisoformat(holiday) + timedelta(days=1)).isoformat()
    accept_start = next(day for day in dates if day > holiday)
    draft = call(app, "study.draft", {"objective": "Compare two momentum rules.", "dataset": market["id"], "protocol": {"search_start": dates[20], "accept_start": holiday}})
    assert draft["windows"] == {"train_end": dates[19], "search_start": dates[20], "search_end": dates[dates.index(accept_start) - 1], "accept_start": accept_start, "accept_end": dates[-1]}
    assert draft["windows_adjusted"] == [f"accept_start {holiday} is not a trading day of the data; it is {accept_start}, the first session on or after it"]
    ended = call(app, "study.draft", {"objective": "Compare two momentum rules.", "dataset": market["id"], "protocol": {"search_end": dates[70], "train_end": None}})
    assert "train_end" not in ended["windows"] and ended["windows"]["accept_start"] == dates[71], "no training, said outright, stays so"
    with pytest.raises(Refusal, match=r"out of order: .*search_start .* \(given\).*search_end .* \(given\)"):
        call(app, "study.draft", {"objective": "Backwards.", "dataset": market["id"], "protocol": {"search_start": dates[70], "search_end": dates[50]}})


def test_a_benchmark_the_data_does_not_hold_is_refused_at_the_draft(app, market):
    # C1 on r44: "sz50" was drafted as the benchmark and every run of the team failed at the engine.
    with pytest.raises(Refusal, match=r"benchmark_missing: sz50 is not an instrument of this data.*equal-weight universe"):
        call(app, "study.draft", {"objective": "Momentum against the index.", "dataset": market["id"], "protocol": {"benchmark": "sz50"}})
    held = market["instruments"][0]
    assert call(app, "study.draft", {"objective": "Momentum against one name.", "dataset": market["id"], "protocol": {"benchmark": held}})["request"]["protocol"]["benchmark"] == held


def test_a_draft_is_kept_as_checked_and_read_back_by_its_id(app, market, tmp_path):
    """work_start starts a study from the draft study.draft checked, by its id, never from a copy the agent wrote out."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    draft = call(app, "study.draft", {"objective": "Measure net return with fixed costs", "dataset": market["id"], "title": "Net return", "budget": {"experiments": 2}})
    assert draft["draft_id"].startswith("art-")
    again = call(app, "study.draft", {"objective": "Measure net return with fixed costs", "dataset": market["id"], "title": "Net return", "budget": {"experiments": 2}})
    assert again["draft_id"] == draft["draft_id"], "the same draft is one record"
    with TestClient(create_service(tmp_path, app.settings)) as client:
        kept = client.get(f"/v1/study-drafts/{draft['draft_id']}")
        assert kept.status_code == 200, kept.text
        assert kept.json() == {"request": draft["request"], "title": "Net return"}
        other = app.store.put({"rows": 3}, kind="data_coverage", scope="shared", refs=[market["id"]])
        for wrong in ("art-000000000000000000000000", other):
            refused = client.get(f"/v1/study-drafts/{wrong}")
            assert refused.status_code >= 400 and "unknown_draft" in refused.text, refused.text


@pytest.mark.engine
def test_a_runs_records_export_as_csv_row_for_row_as_the_result_page_holds_them(app, research_request, candidate, tmp_path):
    """Platform design §62: the platform writes a run's records, every row and column, never a model's copy of them."""
    import csv
    import io
    import json

    from conftest import Study
    from fastapi.testclient import TestClient

    from raqs.capabilities.workspace import _performance
    from raqs.service import create_service

    created = app.studies.create(research_request.model_dump(mode="json"), {"kind": "contract_test", "version": "1"}, title="Records to export")
    app.studies.begin(created["study_id"], {"kind": "contract_test", "version": "1"})
    run = Study(app, created["study_id"]).call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    meta = app.store.artifact_meta(run["artifact_id"])
    data = _performance(run["artifact_id"], meta["sha256"], app.store.artifact(run["artifact_id"]))
    with TestClient(create_service(tmp_path, app.settings)) as client:
        for section in ("account", "equity", "fills", "holdings"):
            exported = client.post(f"/v1/results/{run['run_id']}/export", json={"section": section})
            assert exported.status_code == 200, exported.text
            body = exported.json()
            rows = list(csv.DictReader(io.StringIO(body["csv"])))
            original = data[section]
            assert body["rows"] == len(rows) == len(original) > 0, section
            columns = list(dict.fromkeys(key for row in original for key in row))
            assert body["columns"] == columns
            for row, source in zip(rows, original):
                for column in columns:
                    value = source.get(column)
                    expected = "" if value is None else ("true" if value else "false") if isinstance(value, bool) else json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True) if isinstance(value, (dict, list)) else str(value)
                    assert row[column] == expected, (section, column)
        # The account is the daily account as the run recorded it, every field, beside the curves derived from it.
        account = client.post(f"/v1/results/{run['run_id']}/export", json={"section": "account"}).json()
        daily = app.store.artifact(run["artifact_id"])["daily"]
        assert account["rows"] == len(daily) and account["columns"] == list(dict.fromkeys(key for row in daily for key in row))
        assert {"account", "cash", "cost", "total_cost"} <= set(account["columns"]) and "relative_wealth" not in account["columns"]
        one = data["fills"][0]["instrument"]
        narrowed = client.post(f"/v1/results/{run['artifact_id']}/export", json={"section": "fills", "instrument": one}).json()
        assert narrowed["rows"] == sum(row["instrument"] == one for row in data["fills"]), "the page's filters apply"
        other = app.store.put({"rows": 3}, kind="data_coverage", scope="shared", refs=[research_request.dataset])
        refused = client.post(f"/v1/results/{other}/export", json={"section": "equity"})
        assert refused.status_code >= 400 and "result_records" in refused.text


@pytest.mark.engine
def test_a_study_finished_through_the_service_has_its_report_prepared(app, research_request, candidate, tmp_path):
    """The first reading of a report finds the featured strategy's account already computed (§36.13, 36)."""
    from fastapi.testclient import TestClient

    from raqs import studies
    from raqs.service import create_service

    created = app.studies.create(research_request.model_dump(mode="json"), {"kind": "contract_test", "version": "1"}, title="A prepared report")
    app.studies.begin(created["study_id"], {"kind": "contract_test", "version": "1"})
    from conftest import Study

    run = Study(app, created["study_id"]).call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    studies._PERFORMANCE.clear()
    with TestClient(create_service(tmp_path, app.settings)) as client:
        response = client.post(f"/v1/studies/{created['study_id']}/finish", json={"summary": "Measured.", "evidence_refs": [run["artifact_id"]], "candidate_run": run["run_id"]})
    assert response.status_code == 200, response.text
    assert any(key[1] == "performance" and key[2] == run["artifact_id"] for key in studies._PERFORMANCE), "computed after the reply"


@pytest.mark.engine
def test_a_report_shows_the_only_strategy_curve_when_nothing_was_nominated(app, research_request, candidate):
    from conftest import admit

    from raqs.strategies import configuration

    study = admit(app, research_request)
    described = candidate.model_copy(update={"describes": ("5-day return",)})
    assert configuration(described.model_dump()) == configuration(candidate.model_dump()), "the words describing an input change nothing that runs"
    run = study.call("backtest.run", {"candidate": described.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], None, {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    report = app.studies.report(study.id)
    [row] = report["runs"]
    assert not row["nominated"] and row["account"]["equity"]
    assert row["candidate"]["describes"] == ["5-day return"], "the report shows what the input measures"
    assert [factor["name"] for factor in app.factors.of_run(run["run_id"])] == ["5-day return"], "and the factor library names the signal by it"
    assert report["reference"]["status"] == "universe_benchmark", "what the runs are measured against is the study's, whether or not a run was featured"


@pytest.mark.engine
def test_a_tested_strategy_is_saved_as_a_candidate_for_adoption(app, research_request, candidate):
    from raqs.contracts import RebalanceSpec

    protocol = research_request.protocol.model_copy(update={"min_fee": 5, "rebalance_schedule": RebalanceSpec(unit="session", every=20)})
    study = admit(app, research_request.model_copy(update={"protocol": protocol}))
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    [proposal] = [item for item in app.assets.proposals("draft") if item["id"] == saved["proposal_id"]]
    assert proposal["asset"]["kind"] == "strategy" and proposal["asset"]["content"]["expression"] == candidate.expression
    assert proposal["refs"] == [run["artifact_id"]] and "Not yet checked out of sample" in proposal["rationale"]
    scope = proposal["asset"]["scope"]
    assert "rebalanced every 20 trading days under the measured schedule" in scope
    assert "5 minimum commission per fill" in scope
    assert f"{protocol.fee_bps:g} bps commission and {protocol.slippage_bps:g} bps cash slippage per side" in scope
    assert call(app, "strategy.save", {"study_id": study.id})["proposal_id"] == saved["proposal_id"], "saving twice is one proposal"
    review = app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
    app.assets.decide(saved["proposal_id"], review, approve=True)
    assert app.assets.history(saved["asset_id"])["versions"][0]["source"] == study.id, "the adopted version traces to its study"
    diagnosed = admit(app, research_request)
    analysis = diagnosed.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(diagnosed.id, "Diagnosed.", [analysis["artifact_id"]], [], None, {"verdict": "Diagnosed.", "findings": [], "limitations": [], "next_steps": []})
    with pytest.raises(Refusal, match="strategy_run"):
        call(app, "strategy.save", {"study_id": diagnosed.id})


@pytest.mark.engine
def test_a_study_of_an_adopted_strategy_proposes_its_next_version_against_the_version_in_use(app, candidate, monkeypatch):
    from conftest import admit
    from test_strategy_rules import adopted, market
    from test_tracking import source_with

    def adopt(saved):
        review = app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
        app.assets.decide(saved["proposal_id"], review, approve=True)

    def finished(study, run, verdict):
        app.studies.finish(study.id, verdict, [run["artifact_id"]], [], run["run_id"], {"verdict": verdict, "findings": [], "limitations": [], "next_steps": []})

    frame, dates = market()
    strategy, old, first = adopted(app, candidate, frame, dates)
    v1 = app.assets.active(strategy)["version"]
    source_with(frame, monkeypatch)
    call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})

    # Improving it: the version in use is pinned and is the starting candidate, so it is measured first.
    drafted = call(app, "study.draft", {"objective": "Improve the strategy.", "auto_fields": [], "asset_ids": [strategy]})
    assert drafted["request"]["asset_ids"] == [f"{strategy}@{v1}"] and drafted["improves"]["strategy_id"] == strategy
    assert drafted["request"]["initial_candidate"]["expression"] == candidate.expression
    second = admit(app, TaskRequest.model_validate(drafted["request"]))
    wider = candidate.model_copy(update={"top_k": 3})
    with pytest.raises(Refusal, match="candidate_policy") as refused:
        second.call("backtest.run", {"candidate": wider.model_dump(mode="json")})
    assert "top_k" in refused.value.detail, "the refusal names what differs from the starting candidate"
    # Labels are not the method: the starting candidate under another name, describing its feature, runs as itself
    # (C1 on r47: a member that added describes was refused).
    baseline = second.call("backtest.run", {"candidate": candidate.model_copy(update={"name": "the version in use", "describes": ("20-day return",)}).model_dump(mode="json")})
    improved = second.call("backtest.run", {"candidate": wider.model_dump(mode="json")})
    fourth = second.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": 4}).model_dump(mode="json")})
    finished(second, improved, "Three holdings did better.")

    proposed = call(app, "strategy.save", {"study_id": second.id})
    assert proposed["asset_id"] == strategy and proposed["parent_version"] == v1, "the next version of the same strategy"
    [proposal] = app.strategy_rules.annotate([item for item in app.assets.proposals("draft") if item["id"] == proposed["proposal_id"]])
    assert proposal["asset"]["name"] == app.assets.active(strategy)["asset"]["name"] and proposal["asset"]["content"]["top_k"] == 3
    assert "measured beside the version in use with 7 bps per side, no tax on sells" in proposal["rationale"]
    assert proposal["rationale"].count("% against the equal-weight universe") == 4, "both versions beside the market, where it was chosen and on the test"
    # The comparison is evidence a review can check: the runs of both versions on both periods and the engine's figures.
    [candidate_run, compared] = proposal["refs"]
    assert candidate_run == improved["artifact_id"] and app.store.artifact_meta(compared)["kind"] == "strategy_comparison"
    comparison = proposal["comparison"]
    assert comparison["artifact_id"] == compared and comparison["current"], "the user's queue carries the engine's figures"
    assert proposal["round"] is None and proposal["source"] == second.id, "the user's own study, not a loop round"
    assert comparison["study"] == second.id and comparison["measured"].startswith("7 bps per side")
    assert comparison["search"]["in_use"]["artifact"] == baseline["artifact_id"] and comparison["search"]["candidate"]["net_return"] == improved["metrics"]["net_return"]
    for side in ("in_use", "candidate"):
        assert f"{comparison['test'][side]['excess_return'] * 100:.2f}%" in proposal["rationale"]
    assert call(app, "strategy.save", {"study_id": second.id})["proposal_id"] == proposed["proposal_id"], "the same evidence is the same proposal"
    other = call(app, "strategy.save", {"study_id": second.id, "run_id": baseline["run_id"]})
    assert other["note"].startswith("The study's result is the version"), "the version in use is not its own next version"
    with pytest.raises(Refusal, match="candidate_unfrozen"):
        call(app, "strategy.save", {"study_id": second.id, "run_id": fourth["run_id"]})
    with pytest.raises(Refusal, match="accept_already_used"):
        call(app, "study.evaluate", {"study_id": second.id})
    assert app.assets.waiting(strategy) == [proposed["proposal_id"]], "a different search candidate cannot replace the frozen comparison"
    assert app.studies.trials(second.id)["lineage"] == 1, "the study that made the version in use counts as a trial"
    separate = call(app, "strategy.save", {"study_id": second.id, "new_strategy": True})
    assert separate["asset_id"] != strategy and separate["parent_version"] is None, "a separate strategy only when asked"
    # Another study of v1 is under way when v2 is adopted: what it finds compared against a version no longer in use.
    third = admit(app, TaskRequest.model_validate(call(app, "study.draft", {"objective": "Improve it again.", "auto_fields": [], "asset_ids": [strategy]})["request"]))
    assert app.studies.trials(third.id)["lineage"] == 1 + 3, "every earlier study of the strategy counts"
    third.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    finished(third, third.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": 4}).model_dump(mode="json")}), "Four holdings.")

    adopt(proposed)
    lineage = app.assets.lineage(strategy)
    assert [item["parent"] for item in lineage["versions"]] == [None, v1]
    assert lineage["versions"][1]["origin"]["kind"] == "study" and lineage["versions"][1]["origin"]["ref"] == second.id
    assert [(item["sources"], item["state"], item["superseded_by"]) for item in lineage["candidates"]] == [
        ([f"study:{first.id}"], "adopted", None),
        ([f"study:{second.id}"], "adopted", None),
    ], "only the frozen result entered this strategy's lineage"
    assert call(app, "strategy.save", {"study_id": second.id})["note"].startswith("The study's result is the version"), "saving again proposes nothing"

    with pytest.raises(Refusal, match="strategy_stale"):
        call(app, "strategy.save", {"study_id": third.id})


@pytest.mark.engine
def test_a_revised_study_is_the_next_version_of_its_report_and_counts_the_earlier_trials(app, research_request, candidate):
    from conftest import admit

    first = admit(app, research_request)
    runs = [first.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": k}).model_dump(mode="json")}) for k in (2, 3)]
    app.studies.finish(first.id, "Measured.", [runs[0]["artifact_id"]], [], runs[0]["run_id"], {"verdict": "Two settings measured.", "findings": ["Both lost."], "limitations": [], "next_steps": []})
    with pytest.raises(Refusal, match="revision_source"):
        call(app, "study.draft", {"objective": "Revise a running study.", "dataset": research_request.dataset, "revises": admit(app, research_request).id})
    drafted = call(app, "study.draft", {"objective": "The same idea with lower costs.", "dataset": research_request.dataset, "auto_fields": [], "revises": first.id, "protocol": {"fee_bps": 1}})
    second = admit(app, TaskRequest.model_validate(drafted["request"]))
    assert app.studies.brief(second.id)["revises"]["prior_experiments"] == 2
    more = [second.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": k}).model_dump(mode="json")}) for k in (2, 4)]
    audit = second.call("selection.audit", {"artifact_ids": [run["artifact_id"] for run in more]})
    assert audit["prior_version_experiments"] == 2 and audit["dsr"]["assumed_independent_trials"] == 4, "the earlier version's trials deflate the Sharpe"
    app.studies.finish(second.id, "Measured again.", [more[0]["artifact_id"]], [], None, {"verdict": "Still weak.", "findings": ["Lower costs did not help."], "limitations": [], "next_steps": []})
    thread = app.studies.report(second.id)["thread"]
    assert [item["study_id"] for item in thread["versions"]] == [first.id, second.id] and thread["position"] == 2 and thread["experiments_total"] == 4
    assert app.studies.report(first.id)["thread"]["position"] == 1
    # What the second version changed, from the two studies' records, so figures that differ say why.
    changes = {item["what"]: item for item in thread["changes"]}
    assert changes["measurement"]["now"].startswith("3 bps per side") and changes["measurement"]["was"].startswith("7 bps per side")
    assert "signals tested" not in changes and "data" not in changes, "the same formula on the same data"
    assert app.studies.report(first.id)["thread"]["changes"] == [], "the first version changed nothing"
    shown = app.studies.report(first.id, runs[1]["run_id"])["runs"]
    [full] = [row for row in shown if row.get("performance")]
    assert full["run_id"] == runs[1]["run_id"] and full["performance"]["checks"]["reconciliation"], "any strategy run can be shown in full"
    assert [row["run_id"] for row in app.studies.report(first.id, "run-unknown")["runs"] if row.get("account")] == [runs[0]["run_id"]], "an unknown run falls back to the nominated one"
    selection = app.studies.report(second.id)["selection"]
    assert (selection["pbo"] is None or isinstance(selection["pbo"], float)) and selection["walk_forward"]["status"] in {"measured", "no_identifiable_selection"}

    revised = app.studies.revise_report(first.id, {"verdict": "Two settings measured; the lot audit is resolved.", "findings": ["Both lost."], "limitations": [], "next_steps": []}, "Lot audit resolved")
    report = app.studies.report(first.id)
    assert revised["report_version"] == 2 and report["narrative_version"] == 2 and report["narrative"]["verdict"].endswith("resolved.")
    assert app.store.task(first.id)["answer"]["report_history"][0]["verdict"] == "Two settings measured."


@pytest.mark.engine
def test_trades_on_adjusted_data_read_as_traded_shares_and_prices(app, research_request):
    """A 2:1 split: the account trades adjusted shares, the trade list shows the shares and prices as traded."""
    from raqs.contracts import Candidate
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=71, assets=6, days=100)
    split = sorted(frame.date.unique())[45]
    stored = frame.copy()
    after = (stored.instrument == "SIM0003") & (stored.date >= split)
    stored.loc[after, ["open", "high", "low", "close"]] /= 2
    stored.loc[after, "volume"] *= 2
    meta = app.datasets.register(stored, {**source, "name": "split", "adjustment_factors": {"SIM0003": [[split, 2.0]]}})
    study = admit(app, research_request.model_copy(update={"dataset": meta["id"]}))
    # Rotating the top two names daily re-enters the split name after its split.
    run = study.call("backtest.run", {"candidate": Candidate(name="daily rotation", expression="$close/Ref($close,1)-1", top_k=2).model_dump(mode="json")})
    page = call(app, "result.view", {"artifact_id": run["artifact_id"], "section": "records", "query": {"section": "trades", "instrument": "SIM0003", "date_field": "entry_date", "date_from": split, "limit": 20}})
    assert page["as_traded"]
    later = [trade for trade in page["value"] if trade["instrument"] == "SIM0003" and trade["entry_date"] >= split]
    assert later, "the split name traded after its split"
    unit = research_request.protocol.trade_unit
    assert all(abs(trade["traded_quantity"] / unit - round(trade["traded_quantity"] / unit)) < 1e-6 for trade in later), "whole lots as traded"
    opens = stored.set_index(["date", "instrument"]).open
    first = later[0]
    assert first["traded_entry_price"] == pytest.approx(opens[(first["entry_date"], "SIM0003")], rel=1e-6), "the price the exchange printed"
    # The summary names the adjustment history without carrying it; the result keeps it whole.
    summary = call(app, "result.view", {"artifact_id": run["artifact_id"]})
    assert summary["source"]["adjustment_factors"] == {"instruments": 1, "read": "artifact_read section /source/adjustment_factors"}
    kept = call(app, "artifact.read", {"artifact_id": run["artifact_id"], "section": "/source/adjustment_factors/SIM0003"})
    assert kept["content"] == [[split, 2.0]]


def test_trade_display_aggregates_each_fill_at_its_own_adjustment_and_keeps_partial_exits(app):
    from raqs.capabilities.workspace import _as_traded
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=71, assets=6, days=100)
    days = sorted(frame.date.unique())[:4]
    data = app.datasets.register(frame, {**source, "adjustment_factors": {"SIM0003": [[days[1], 2], [days[3], 4]]}})
    fills = [
        {"date": days[0], "quantity": 1000, "price": 10},
        {"date": days[1], "quantity": 500, "price": 20},
        {"date": days[2], "quantity": 600, "price": 30},
        {"date": days[3], "quantity": 900, "price": 40},
    ]
    trade = {"instrument": "SIM0003", "buy_fill_indices": [0, 1], "sell_fill_indices": [2], "entry_date": days[0], "exit_date": None, "bought_quantity": 1500, "average_entry_price": 20000 / 1500, "average_exit_price": 30}
    receipt = {"dataset": data["id"], "orders": fills}
    page = {"query": {"section": "trades"}, "value": [trade]}
    _as_traded(workspace(app).datasets, receipt, page)
    assert trade["traded_quantity"] == 2000 and trade["traded_entry_price"] == 10
    assert trade["traded_sold_quantity"] == 1200 and trade["traded_exit_price"] == 15, "an open trade's partial sale uses raw prices too"
    trade.update(sell_fill_indices=[2, 3], exit_date=days[3], average_exit_price=36)
    _as_traded(workspace(app).datasets, receipt, page)
    assert trade["traded_sold_quantity"] == 4800 and trade["traded_exit_price"] == 11.25
    assert trade["bought_quantity"] == 1500 and trade["average_entry_price"] == 20000 / 1500, "native accounting units stay intact"


def test_studies_list_one_line_each_a_page_at_a_time_and_by_what_they_are_about(app, research_request):
    first = admit(app, research_request.model_copy(update={"objective": "Does five-day reversal survive costs?"}))
    second = admit(app, research_request.model_copy(update={"objective": "Does momentum work on large caps?"}))
    listed = call(app, "study.list", {"limit": 1})
    assert [row["study_id"] for row in listed["studies"]] == [second.id] and listed["total"] == 2 and listed["next_offset"] == 1
    row = listed["studies"][0]
    assert set(row) == {"study_id", "kind", "title", "objective", "state", "experiments", "created", "verdict", "projects", "simulated"}, "a line, not the whole record"
    assert [row["study_id"] for row in call(app, "study.list", {"limit": 1, "offset": 1})["studies"]] == [first.id]
    found = call(app, "study.list", {"query": "reversal"})
    assert [row["study_id"] for row in found["studies"]] == [first.id] and found["next_offset"] is None
    overview = call(app, "workspace.overview")
    assert overview["studies_total"] == 2 and "answer" not in overview["studies"][0]
    # A learning study is the platform's: lists show research unless asked for learning, so every page is full.
    from raqs.contracts import LearningRequest

    ref = app.store.put({"source": {"conversation": "1"}, "transcript": "USER: confirm the costs with me first"}, kind="experience_transcript", scope="shared")
    learning = admit(app, LearningRequest(objective="Learn what to confirm first.", feedback_refs=(ref,)))
    assert [row["study_id"] for row in call(app, "study.list", {"limit": 2})["studies"]] == [second.id, first.id]
    assert [row["study_id"] for row in call(app, "study.list", {"kind": "learning"})["studies"]] == [learning.id]
    assert call(app, "workspace.overview")["studies_total"] == 2


def test_an_invalid_request_inside_a_capability_says_what_is_wrong_without_pydantic_noise(app, tmp_path):
    from fastapi.testclient import TestClient
    from pydantic import BaseModel, model_validator

    from raqs.service import create_service

    class Windows(BaseModel):
        train_end: int
        search_start: int

        @model_validator(mode="after")
        def ordered(self):
            if self.train_end >= self.search_start:
                raise ValueError("train_end must be strictly before search_start")
            return self

    service = create_service(tmp_path, app.settings)
    service.add_api_route("/v1/test-windows", lambda: Windows(train_end=5, search_start=1), methods=["POST"])
    service.add_api_route("/v1/test-field", lambda: Windows(train_end="x", search_start=1), methods=["POST"])
    with TestClient(service) as client:
        assert client.post("/v1/test-windows").json() == {"code": "invalid_request", "detail": "train_end must be strictly before search_start"}
        assert client.post("/v1/test-field").json() == {"code": "invalid_request", "detail": "train_end: Input should be a valid integer, unable to parse string as an integer"}


def test_a_fixed_rule_study_nominates_its_rule_run_when_the_agent_names_none(app, research_request, candidate):
    """Every experiment of a fixed-policy study keeps its starting rule, so the rule's latest completed backtest is its
    nomination by construction (C1 on r44 and r50: a team of fixed rules compared nothing because members did not
    nominate). A seed-policy study nominates only what its agent names."""
    fixed = admit(app, research_request.model_copy(update={"initial_candidate": candidate, "candidate_policy": "fixed"}))
    first = fixed.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    again = fixed.call("backtest.run", {"candidate": candidate.model_copy(update={"name": "the same rule, renamed"}).model_dump(mode="json")})
    fixed.finish("Measured the fixed rule.", [first["artifact_id"]])
    assert app.studies.describe(fixed.id)["answer"]["candidate_run"] == again["run_id"], "its latest backtest of the rule"
    seeded = admit(app, research_request.model_copy(update={"initial_candidate": candidate}))
    run = seeded.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    seeded.finish("Measured the starting candidate.", [run["artifact_id"]])
    assert app.studies.describe(seeded.id)["answer"]["candidate_run"] is None


def test_a_draft_that_measures_what_a_finished_study_measured_says_so(app, research_request, candidate):
    """A rerun that changes nothing on the measured days is named before it runs (C1 on r44 and r50: a flat 5 bps duty
    over windows after the 2023 cut equals the date-based duty). Any change to the rule or the costs is a new measurement."""
    from raqs.studies import effective_measurement

    args = {"objective": "Measure the rule.", "dataset": research_request.dataset, "protocol": research_request.protocol.model_dump(mode="json"), "initial_candidate": candidate.model_dump(mode="json"), "metric": research_request.metric, "auto_fields": []}
    first = call(app, "study.draft", args)
    assert "measured_before" not in first
    study = admit(app, research_request.model_copy(update={"initial_candidate": candidate, "candidate_policy": "fixed"}))
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    study.finish("Measured the rule.", [run["artifact_id"]])
    again = call(app, "study.draft", args)
    assert [item["study_id"] for item in again["measured_before"]] == [study.id] and "measures nothing new" in again["measured_note"]
    changed = call(app, "study.draft", {**args, "initial_candidate": candidate.model_copy(update={"top_k": candidate.top_k + 1}).model_dump(mode="json")})
    assert "measured_before" not in changed
    costlier = call(app, "study.draft", {**args, "protocol": {**args["protocol"], "slippage_bps": research_request.protocol.slippage_bps + 5}})
    assert "measured_before" not in costlier
    # The A-share duty reads as the flat rate in force when one rate covers every day of the windows.
    late = research_request.model_copy(update={"initial_candidate": candidate, "protocol": research_request.protocol.model_copy(update={"train_end": "2023-11-24", "search_start": "2023-11-27", "search_end": "2025-06-30", "accept_start": "2025-07-01", "accept_end": "2026-06-30", "sell_tax": "a_share", "sell_tax_bps": 0})})
    flat = late.model_copy(update={"protocol": late.protocol.model_copy(update={"sell_tax": "flat", "sell_tax_bps": 5})})
    assert effective_measurement(late) == effective_measurement(flat)


def test_a_draft_whose_budget_cannot_give_its_rule_a_costed_result_says_so(app, research_request, candidate):
    """S1 on r51: one experiment per fixed rule, spent on a diagnostic, left no costed result."""
    args = {"objective": "Measure the rule.", "dataset": research_request.dataset, "protocol": research_request.protocol.model_dump(mode="json"), "initial_candidate": candidate.model_dump(mode="json")}
    tight = call(app, "study.draft", {**args, "budget": {"experiments": 1}})
    assert "a diagnostic and a costed backtest of the starting rule take 2" in tight["budget_note"]
    assert "budget_note" not in call(app, "study.draft", {**args, "budget": {"experiments": 3}})


def test_full_coverage_summary_keeps_middle_boundary_exceptions_and_internal_absences(app):
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=175, assets=80, days=60)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    late, early, gap = codes[37], codes[53], codes[13]
    frame = frame[~(((frame.instrument == late) & (frame.date < dates[8])) | ((frame.instrument == early) & (frame.date > dates[-8])) | ((frame.instrument == gap) & (frame.date == dates[20])))]
    meta = app.datasets.register(frame, source)
    shown = call(app, "data.describe", {"dataset": meta["id"], "start": dates[0], "end": dates[-1]})
    coverage = shown["coverage"]
    summary = coverage["observation_summary"]
    assert summary["instruments"] == 80
    assert summary["observed_start"] == dates[0] and summary["observed_end"] == dates[-1]
    assert summary["spans_observed_bounds"] == 78
    assert {row["instrument"] for row in summary["boundary_exceptions"]} == {late, early}
    assert summary["unclassified_absences"] == 16 and summary["untradable_absences"] == 0
    assert not coverage["same_observed_dates"], "matching first/last does not establish internal completeness"
    original = app.store.artifact(shown["artifact_id"])
    assert len(original["coverage"]["instruments"]) == 80
    assert original["coverage"]["observation_summary"] == summary
    recovered = call(app, "artifact.read", {"artifact_id": shown["artifact_id"], "section": "/coverage/observation_summary"})
    assert recovered["content"] == summary


@pytest.mark.parametrize("events,expected_missing,expected_untradable", [
    ([("2024-01-03", "2024-01-05", False), ("2024-01-04", "2024-01-04", True), ("2024-01-08", "2024-01-08", False)], ["2024-01-03", "2024-01-04"], ["2024-01-08"]),
    ([("2024-01-02", "2024-01-02", None)], ["2024-01-03", "2024-01-04", "2024-01-08"], []),
    ([("2024-01-03", "2024-01-03", False)], [], ["2024-01-03", "2024-01-04", "2024-01-08"]),
])
def test_coverage_reads_known_tradability_versions_without_inventing_suspension_causes(app, events, expected_missing, expected_untradable):
    import pandas as pd

    from raqs.evidence import read_dataset

    dates = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08"]
    frame = pd.DataFrame([{"date": day, "instrument": code, "open": 10, "high": 11, "low": 9, "close": 10, "volume": 100} for code in ["A", "B"] for day in dates if code == "B" or day in [dates[0], dates[3]]])
    attributes = pd.DataFrame([{"instrument": "A", "field": "tradable", "effective_at": f"{effective}T00:00:00+08:00", "available_at": f"{available}T00:00:00+08:00", "value": value} for effective, available, value in events])
    meta = app.datasets.register(frame, {"kind": "simulated", "name": "Causal attribute reading", "suspended_sessions": {"A": 1}}, attributes=attributes, attributes_source={"kind": "simulated", "name": "Causal status versions"})
    original = app.datasets.attributes(meta["id"])
    shown = read_dataset(app.datasets, meta["id"], dates[-1])
    stock = next(row for row in shown["coverage"]["instruments"] if row["instrument"] == "A")
    assert stock["missing_dates"] == expected_missing
    assert stock.get("untradable_dates", []) == expected_untradable
    assert "suspended_dates" not in stock, "a boolean trading state does not establish its cause"
    summary = shown["coverage"]["observation_summary"]
    assert summary["unclassified_absences"] == len(expected_missing)
    assert summary["untradable_absences"] == len(expected_untradable)
    assert "cause" in shown["coverage"]["tradability_basis"]
    assert shown["source"]["suspended_sessions"] == {"A": 1}, "source observations are preserved with their own meaning"
    assert app.datasets.attributes(meta["id"]) == original


def test_overview_names_where_a_web_snapshot_came_from(app):
    """§175: a web page read into the Library says in the overview what it is, where it was read and when; a source
    without such metadata says nothing more."""
    import hashlib

    from raqs.web import snapshot

    raw = b"<html>Price 36.80 at 15:00.</html>"
    page = {"title": "A quote page", "url": "https://example.com/q", "final_url": "https://example.com/q?x=1", "published": "2026-10-20", "reader": "test", "sha256": hashlib.sha256(raw).hexdigest(), "text": "Price 36.80 at 15:00.", "raw": raw}
    kept = snapshot(app.store, page)
    rows = {item["id"]: item for item in call(app, "workspace.overview")["resources"]}
    metadata = rows[kept["resource_id"]]["metadata"]
    assert {key: metadata[key] for key in ("source_kind", "source_url", "final_url", "published")} == {"source_kind": "web", "source_url": "https://example.com/q", "final_url": "https://example.com/q?x=1", "published": "2026-10-20"}
    assert metadata["read_at"], "when it was read"
