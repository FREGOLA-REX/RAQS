import json

import numpy as np
import pytest

from raqs.contracts import Plan, Protocol, Refusal
from raqs.data import normalize_volume, simulated_market
from raqs.expressions import validate


@pytest.mark.parametrize(
    "expression",
    [
        "$close/Ref($close,20)-1",
        "Mean($volume,5)/Mean($volume,20)",
        "-Corr($close,$volume,10)",
        "Log($close)",
        "Mean($close,0)",
        "EMA($close,0.2)",
        "If($close>Ref($close,1),$volume,0)",
    ],
)
def test_causal_expressions(expression):
    validate(expression)


@pytest.mark.parametrize(
    "expression",
    [
        "Ref($close,-1)",
        "Ref($close,1-2)",
        "Mean($close,-1)",
        "__import__('os')",
        "$close.__class__",
        "$future_return",
        "Ref($close,999999)",
    ],
)
def test_future_or_executable_expressions_are_refused(expression):
    with pytest.raises(Refusal):
        validate(expression)


def test_data_failures_preserve_source_semantics(app):
    frame, source = simulated_market(days=20)
    for changed, code in [
        (frame.iloc[[0, 0]], "data_duplicate"),
        (frame.assign(close=np.nan), "data_nonfinite"),
        (frame.assign(high=0.001), "data_ohlc"),
    ]:
        with pytest.raises(Refusal) as error:
            app.datasets.register(changed, source)
        assert error.value.code == code


def test_amount_independently_resolves_share_lot_units():
    import pandas as pd

    base = pd.DataFrame(
        {"low": [9.0, 10.0], "high": [11.0, 12.0], "volume": [1000, 2000], "amount": [10000, 22000]}
    )
    shares, scale = normalize_volume(base)
    assert scale == 1
    lots, scale = normalize_volume(base.assign(volume=base.volume / 100))
    assert scale == 100
    assert lots.volume.tolist() == shares.volume.tolist()
    with pytest.raises(Refusal):
        normalize_volume(base.assign(amount=1))


def test_snapshot_and_source_tampering_are_detected(app, market):
    path = app.datasets.root / market["id"] / "panel.csv"
    path.write_bytes(path.read_bytes() + b"\n")
    with pytest.raises(Refusal, match="dataset_changed"):
        app.datasets.frame(market["id"])
    manifest = path.parent / "manifest.json"
    value = json.loads(manifest.read_text())
    value["source"]["kind"] = "public"
    manifest.write_text(json.dumps(value))
    with pytest.raises(Refusal, match="dataset_manifest_changed"):
        app.datasets.metadata(market["id"])


def test_source_is_reproducible_and_explicitly_simulated(app):
    one = app.datasets.register(*simulated_market(seed=1))
    two = app.datasets.register(*simulated_market(seed=1))
    three = app.datasets.register(*simulated_market(seed=2))
    assert one["id"] == two["id"] != three["id"]
    assert one["source"]["kind"] == "simulated"


def test_plans_validate_dependency_graph_without_professional_judgment():
    Plan(
        steps=[
            {"id": "a", "goal": "Explore what is unknown"},
            {"id": "b", "goal": "Interpret", "depends_on": ["a"]},
        ]
    )
    for steps in [
        [{"id": "a", "goal": "x", "depends_on": ["missing"]}],
        [{"id": "a", "goal": "x", "depends_on": ["a"]}],
        [{"id": "a", "goal": "x"}, {"id": "a", "goal": "y"}],
    ]:
        with pytest.raises(ValueError):
            Plan(steps=steps)


def test_measurement_windows_are_chronological(research_request):
    with pytest.raises(ValueError):
        Protocol(
            **{**research_request.protocol.model_dump(), "accept_start": research_request.protocol.search_end}
        )
