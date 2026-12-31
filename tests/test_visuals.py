"""Financial display facts and the same evidence boundary in page and Agent paths."""

import copy
import math

import pytest
from conftest import Study, admit, create
from test_learning import context, source

from raqs.contracts import LearningRequest, Refusal
from raqs.visuals import market_series, project


def receipt(protocol):
    days = [protocol.search_start, protocol.search_end]
    return {
        "engine": {"name": "contract-simulated", "version": "1"},
        "versions": {"fixture": "1"},
        "protocol": protocol.model_dump(),
        "source": {"kind": "simulated"},
        "dataset": "fixture",
        "execution": {"fill": "explicit contract fixture"},
        "split": "search",
        "metrics": {"net_return": -0.001},
        "daily": [
            {"date": days[0], "account": 998000, "return": -0.001},
            {"date": days[1], "account": 999000, "return": 0.002},
        ],
        "orders": [
            {"date": days[0], "instrument": "SIM0000", "side": "buy", "price": 10, "quantity": 100},
            {"date": days[1], "instrument": "SIM0001", "side": "sell", "price": 20, "quantity": 100},
        ],
    }


def test_initial_loss_uses_initial_capital_and_projection_does_not_change_source(research_request):
    original = receipt(research_request.protocol)
    unchanged = copy.deepcopy(original)
    result = project(original, "art-source", "source-hash")
    assert math.isclose(result["equity"][0]["drawdown"], -0.002)
    assert math.isclose(result["equity"][1]["drawdown"], -0.001)
    assert math.isclose(result["equity"][-1]["gross"], 0.999 * 1.002)
    assert result["metrics"] == original["metrics"] and original == unchanged
    assert [r["source_index"] for r in result["fills"]] == [0, 1]
    assert result["source_ref"] == "art-source" and result["input_sha256"] == "source-hash"


@pytest.mark.parametrize("damage", ["duplicate", "nonfinite", "unknown_fill_date", "no_engine"])
def test_corrupt_inputs_are_not_drawn_as_plausible_curves(research_request, damage):
    data = receipt(research_request.protocol)
    if damage == "duplicate":
        data["daily"][1]["date"] = data["daily"][0]["date"]
    elif damage == "nonfinite":
        data["daily"][0]["account"] = float("nan")
    elif damage == "unknown_fill_date":
        data["orders"][0]["date"] = "1900-01-01"
    else:
        data.pop("engine")
    with pytest.raises(Refusal):
        project(data, "art-source", "source-hash")


def test_market_projection_keeps_original_ohlcv_and_exact_fill_row_indices(research_request):
    data = project(receipt(research_request.protocol), "art-source", "sha")
    rows = [
        {
            "date": research_request.protocol.search_start,
            "open": 10,
            "high": 11,
            "low": 9,
            "close": 10.5,
            "volume": 1000,
        }
    ]
    result = market_series(rows, "SIM0000", data["fills"])
    assert result["candles"] == rows
    assert len(result["fills"]) == 1 and result["fills"][0]["source_index"] == 0
    assert result["frequency"] == "day"


def test_learning_consumes_actual_projection_and_cannot_gain_extra_market_access(
    app, research_request, monkeypatch
):
    parent = source(app, research_request)
    original = app.store.put(receipt(research_request.protocol), kind="backtest", task_id=parent)
    task = admit(
        app,
        LearningRequest(
            objective="Analyze authorized curves without new market access or edits", source_tasks=(parent,)
        ),
    ).id
    monkeypatch.setattr(
        app.datasets,
        "frame",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("Extra market access")),
    )
    study = Study(app, task)
    visual = study.call("chart.data", {"artifact_id": original})
    projection = visual["artifact_id"]
    study.call("artifact.read", {"artifact_id": projection, "section": "equity"})
    diagnosis = study.call(
        "learning.diagnose",
        {
            "findings": [
                {
                    "hypothesis": "This projection preserves the initial decline; no strategy claim",
                    "owner": "engine",
                    "status": "supported",
                    "intervention": "none",
                    "support_refs": [projection + ":equity"],
                    "next_check": "No extra market retrieval or asset edits",
                }
            ]
        },
    )
    output = study.finish("Projection read; no strategy claim.", [projection, diagnosis["artifact_id"]])
    assert output["state"] == "completed" and output["experiments"] == 0
    assert app.store.artifact(projection)["source_ref"] == original


def test_chart_tool_rejects_sealed_receipt_even_if_shared_accidentally(app, research_request):
    parent = source(app, research_request)
    data = receipt(research_request.protocol)
    data["split"] = "accept"
    ref = app.store.put(data, kind="backtest", scope="shared")
    task = create(app, 
        LearningRequest(objective="Read scoped evidence", source_tasks=(parent,), feedback_refs=(ref,))
    )
    with pytest.raises(Refusal, match="visual_scope"):
        app.registry.call("chart.data", {"artifact_id": ref}, context(app, task))
