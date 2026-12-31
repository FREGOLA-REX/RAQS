"""Workspace temporal reads derive from kept factor receipts, without numerical work or stored state."""

import copy

import numpy as np
import pytest
from conftest import admit
from test_workspace import call

from raqs.contracts import Refusal
from raqs.statistics import ic_summary


def snapshot(app):
    tables = [row[0] for row in app.store.db.execute("SELECT name FROM sqlite_master WHERE type='table'")]
    return {table: [tuple(row) for row in app.store.db.execute(f'SELECT * FROM "{table}"')] for table in tables}


@pytest.mark.engine
def test_workspace_temporal_reads_existing_factor_receipt_without_measurement(app, research_request, candidate, monkeypatch):
    study = admit(app, research_request)
    run = study.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})
    original = app.store.artifact(run["artifact_id"])
    before = snapshot(app)

    def forbidden(*args, **kwargs):
        pytest.fail("A temporal read must not access markets, run a worker or write an artifact")

    monkeypatch.setattr(app.datasets, "frame", forbidden)
    monkeypatch.setattr(app.engine, "run", forbidden)
    monkeypatch.setattr(app.store, "put", forbidden)
    result = call(app, "result.view", {"artifact_id": run["artifact_id"], "section": "factor_temporal", "query": {"limit": 1}})
    assert result["derived"] is True and result["source_ref"] == run["artifact_id"]
    assert result["input_sha256"] == app.store.artifact_meta(run["artifact_id"])["sha256"]
    assert result["definition"]["horizon"] == original["protocol"]["horizon"]
    assert len(result["rows"]) == 1 and result["next_offset"] == 1
    assert snapshot(app) == before
    tool = app.registry.resolve("result.view", "workspace")
    assert "factor_temporal" in tool.schema["properties"]["section"]["enum"]
    assert "factor_temporal" in tool.description


@pytest.fixture
def saved(app, research_request, candidate):
    protocol = research_request.protocol.model_dump(mode="json")
    horizon = protocol["horizon"]
    alternate = next(h for h in protocol["factor_diagnostics"]["horizons"] if h != horizon)
    days = app.datasets.metadata(research_request.dataset)["dates"]
    days = [day for day in days if protocol["search_start"] <= day <= protocol["search_end"]]
    protocol["performance"]["rolling_window"] = min(protocol["performance"]["rolling_window"], len(days) - 1)
    width = protocol["performance"]["rolling_window"]
    assert width > 1 and len(days) > width
    rows = []
    for h in (horizon, alternate):
        for index, day in enumerate(days):
            missing = index == width // 2 or index >= len(days) - h
            rows.append({"date": day, "horizon": h, "ic": None if missing else (index % 7 - 3) / 10, "rank_ic": None if missing else (index % 5 - 2) / 10, "label_pairs": 0 if missing else 4, "status": "insufficient_pairs" if missing else "measured"})
    body = {"dataset": research_request.dataset, "source": {}, "protocol": protocol, "candidate": candidate.model_dump(mode="json"), "metrics": {}, "split": "search", "factors": {"horizon_daily": rows, "daily": [{"date": day} for day in days], "panel": [{"date": day, "instrument": "SIM", "label_mature": index < len(days) - horizon} for index, day in enumerate(days)]}}
    ref = app.store.put(body, kind="factor_analysis")
    return ref, body, horizon, alternate, width


def test_temporal_windows_count_saved_dates_not_only_finite_ic(app, saved, monkeypatch):
    ref, body, horizon, _, width = saved
    before = snapshot(app)

    def forbidden(*args, **kwargs):
        pytest.fail("Complete-window projection must not run markets/workers or persist state")

    monkeypatch.setattr(app.datasets, "frame", forbidden)
    monkeypatch.setattr(app.engine, "run", forbidden)
    monkeypatch.setattr(app.store, "put", forbidden)
    result = call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"offset": width - 1, "limit": 2}})
    first = result["rows"][0]
    inputs = [row for row in body["factors"]["horizon_daily"] if row["horizon"] == horizon][:width]
    assert first["observed_dates"] == width and first["window_status"] == "complete"
    assert first["summary"] == ic_summary(inputs)
    assert first["summary"]["ic_days"] == width - 1
    assert first["status_counts"]["insufficient_pairs"] == 1
    assert first["start"] == inputs[0]["date"] and first["end"] == inputs[-1]["date"]
    assert first["source_indices"] == list(range(width))
    assert result["next_offset"] == (width + 1 if width + 1 < result["total"] else None)
    assert result["first_complete_offset"] == width - 1
    leading_page = call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"limit": 1}})
    assert leading_page["total"] > 1 and leading_page["next_offset"] == 1
    leading = leading_page["rows"][0]
    assert leading["window_status"] == "insufficient_window" and leading["summary"] is None
    assert result["definition"]["retrospective"] is True
    assert "not" in result["definition"]["availability"]
    assert snapshot(app) == before


def test_temporal_maturity_and_horizon_are_saved_facts(app, saved):
    ref, body, _, alternate, width = saved
    last = len(body["factors"]["daily"]) - 1
    primary = call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"offset": last, "limit": 1}})["rows"][0]
    assert primary["label_maturity"]["status"] == "saved_primary_panel"
    assert primary["label_maturity"]["immature"] > 0
    assert primary["label_maturity"]["rows"] == width
    other = call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"horizon": alternate, "offset": last, "limit": 1}})["rows"][0]
    assert other["label_maturity"]["status"] == "not_recorded_for_selected_horizon"
    with pytest.raises(Refusal, match="factor_temporal_horizon"):
        call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"horizon": max(row["horizon"] for row in body["factors"]["horizon_daily"]) + 1}})
    with pytest.raises(Refusal):
        call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"rolling_window": width + 1}})
    legacy = copy.deepcopy(body)
    del legacy["protocol"]["performance"]["rolling_window"]
    missing = app.store.put(legacy, kind="factor_analysis")
    with pytest.raises(Refusal, match="factor_temporal_unavailable"):
        call(app, "result.view", {"artifact_id": missing, "section": "factor_temporal"})


def test_temporal_reader_retains_existing_integrity_and_sealed_scope(app, saved, research_request):
    ref, body, *_ = saved
    accepted_body = {**body, "split": "accept"}
    accepted = app.store.put(accepted_body, kind="factor_analysis", scope="accept")
    assert call(app, "result.view", {"artifact_id": accepted})["split"] == "accept"
    assert call(app, "result.view", {"artifact_id": accepted, "section": "factor_temporal", "query": {"limit": 1}})["derived"]
    study = admit(app, research_request)
    with pytest.raises(Refusal, match="sealed_evidence"):
        study.context().evidence(accepted)
    with pytest.raises(Refusal, match="task_capability"):
        app.registry.call("result.view", {"artifact_id": ref, "section": "factor_temporal"}, study.context())
    (app.store.root / "artifacts" / f"{ref}.json").write_text("{}")
    with pytest.raises(Refusal, match="artifact_changed"):
        call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal"})


def test_shared_hac_keeps_the_existing_mean_estimator_and_paired_wrapper():
    import statsmodels.api as sm

    from raqs.factors import _difference
    from raqs.statistics import hac_mean, sample_std

    for values, lags in [(np.array([]), 5), (np.ones(30), 5), (np.arange(6, dtype=float), 5), (np.sin(np.arange(80)), 5)]:
        expected = {"observations": len(values), "mean": float(values.mean()) if len(values) else None, "standard_error": None, "t_statistic": None, "p_value": None, "lower": None, "upper": None, "inference_status": "insufficient_hac_span"}
        if len(values) >= lags + 2 and sample_std(values, reference_scale=1):
            fit = sm.OLS(values, np.ones((len(values), 1))).fit(cov_type="HAC", cov_kwds={"maxlags": lags}, use_t=True)
            low, high = fit.conf_int(alpha=0.05)[0]
            expected.update(standard_error=float(fit.bse[0]), t_statistic=float(fit.tvalues[0]), p_value=float(fit.pvalues[0]), lower=float(low), upper=float(high), inference_status="measured")
        assert hac_mean(values, lags) == expected
        paired = _difference(20, "rank_ic", "common", values, lags)
        assert paired == {"horizon": 20, "measure": "rank_ic", "sample": "common", "days": len(values), "mean_difference": expected["mean"], "t_statistic": expected["t_statistic"], "p_value": expected["p_value"], "lower": expected["lower"], "upper": expected["upper"], "hac_lags": lags}


def test_a_result_is_viewed_by_the_run_that_produced_it_as_by_its_artifact(app, research_request, candidate):
    # Outputs and evidence lists cite runs as often as artifacts; both name the same result page.
    study = admit(app, research_request)
    run = study.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})
    assert run["run_id"].startswith("run-")
    assert call(app, "result.view", {"artifact_id": run["run_id"]}) == call(app, "result.view", {"artifact_id": run["artifact_id"]})
    with pytest.raises(Exception, match="run_result"):
        call(app, "result.view", {"artifact_id": "run-000000000000000000000000"})
