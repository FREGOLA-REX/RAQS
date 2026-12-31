"""The real workspace reader retains each source identity even when prediction horizons agree."""

import pytest
from conftest import admit
from test_factor_temporal import snapshot
from test_workspace import call

from raqs.data import simulated_market


def test_temporal_results_keep_two_distinct_candidates_with_the_same_horizon(app, research_request, candidate, monkeypatch):
    # Legal producer receipts on constructed data, not preferred professional statistics or private projection calls.
    data = app.datasets.register(*simulated_market(seed=71, assets=6, days=200))
    dates = data["dates"]
    protocol = research_request.protocol.model_copy(update={"horizon": 20, "train_end": dates[69], "search_start": dates[70], "search_end": dates[159], "accept_start": dates[160], "accept_end": dates[-1]})
    study = admit(app, research_request.model_copy(update={"dataset": data["id"], "protocol": protocol}))
    candidates = [candidate.model_copy(update={"name": f"{lookback}-session momentum fixture", "expression": f"$close / Ref($close,{lookback}) - 1"}) for lookback in (20, 60)]
    receipts = [study.call("factor.analyze", {"candidate": item.model_dump(mode="json")})["artifact_id"] for item in candidates]
    originals = [app.store.artifact(ref) for ref in receipts]
    summaries = [call(app, "result.view", {"artifact_id": ref}) for ref in receipts]
    before = snapshot(app)

    def forbidden(*args, **kwargs):
        pytest.fail("Adding the existing source header must not run a worker, fetch markets or persist results")

    monkeypatch.setattr(app.engine, "run", forbidden)
    monkeypatch.setattr(app.datasets, "frame", forbidden)
    monkeypatch.setattr(app.store, "put", forbidden)
    results = [call(app, "result.view", {"artifact_id": ref, "section": "factor_temporal", "query": {"horizon": 20, "offset": 62, "limit": 1}}) for ref in receipts]
    for item, ref, original, summary, result in zip(candidates, receipts, originals, summaries, results, strict=True):
        assert result["definition"]["horizon"] == 20
        assert result["source_ref"] == ref and result["input_sha256"] == app.store.artifact_meta(ref)["sha256"]
        for field in ("artifact_id", "split", "kind", "study_id", "dataset", "source", "protocol", "candidate", "metrics", "execution", "limitations"):
            assert result[field] == summary[field]
        assert result["candidate"] == original["candidate"]
        assert result["candidate"]["name"] == item.name and result["candidate"]["expression"] == item.expression
        assert result["dataset"] == data["id"] and result["split"] == "search"
        assert result["derived"] is True
    assert results[0]["candidate"]["expression"] != results[1]["candidate"]["expression"]
    assert snapshot(app) == before
