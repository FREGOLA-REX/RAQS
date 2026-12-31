import numpy as np
import pandas as pd
import pytest
from conftest import admit

from raqs.contracts import Candidate, Protocol, Refusal, UniverseSpec
from raqs.data import simulated_research_market
from raqs.factors import diagnose, prepare
from raqs.strategies import catalog
from raqs.universe import normalize_attributes


@pytest.fixture
def factor_inputs():
    frame, source, attributes, attribute_source = simulated_research_market(91, assets=12, days=80)
    records = normalize_attributes(attributes)
    dates = sorted(frame.date.unique())
    index = pd.MultiIndex.from_arrays(
        [frame.instrument, pd.to_datetime(frame.date)], names=["instrument", "datetime"]
    )
    values = frame.instrument.str[-4:].astype(int).to_numpy()
    features = pd.DataFrame(
        {
            "industry_plus_within": (values % 4) * 10 + values // 4,
            "redundant": ((values % 4) * 10 + values // 4) * 2,
            "price_feature": frame.close.to_numpy(),
        },
        index=index,
        dtype=float,
    )
    protocol = Protocol(
        train_end=dates[19],
        search_start=dates[20],
        search_end=dates[59],
        accept_start=dates[60],
        accept_end=dates[-1],
    )
    return frame, source, attributes, attribute_source, records, features, protocol


@pytest.mark.parametrize("dtype", ["float32", "float64"])
def test_neutralization_preserves_within_group_information_and_optional_strength(factor_inputs, dtype):
    frame, _, _, _, records, features, protocol = factor_inputs
    features = features.astype(dtype)
    raw = Candidate(name="raw", expression="$close")
    untreated, _, _ = prepare(features, frame, records, protocol, raw)
    pd.testing.assert_frame_equal(untreated, features, check_dtype=False)
    for strength in (0, 0.5, 1):
        candidate = raw.model_copy(
            update={
                "processing": Candidate.model_validate(
                    {
                        "name": "p",
                        "expression": "$close",
                        "processing": [{"kind": "neutralize", "fields": ["industry"], "strength": strength}],
                    }
                ).processing
            }
        )
        processed, pool, traces = prepare(features, frame, records, protocol, candidate)
        day = processed.index.get_level_values("datetime").min()
        values = processed.xs(day, level="datetime").industry_plus_within
        industries = pool.xs(day, level="datetime").industry
        original = features.xs(day, level="datetime").industry_plus_within
        expected = original - strength * original.groupby(industries).transform("mean")
        np.testing.assert_allclose(values, expected, atol=1e-12)
        assert values.groupby(industries).std().min() > 0
        if strength:
            assert all(t["rank"] == 4 and t["residual_degrees"] == 8 for t in traces)
        else:
            assert all(t["status"] == "zero_strength_preserves_input" for t in traces)


def test_processing_missing_controls_degrees_and_constant_values_are_explicit(factor_inputs):
    frame, _, _, _, records, features, protocol = factor_inputs
    candidate = Candidate(
        name="controls", expression="$close", processing=({"kind": "neutralize", "fields": ["industry"]},)
    )
    with pytest.raises(Refusal, match="processing_fields"):
        prepare(features, frame, [], protocol, candidate)
    small = features.loc[features.index.get_level_values("instrument").isin(["SIM0000", "SIM0001"])]
    _, _, traces = prepare(small, frame, records, protocol, candidate)
    assert all(t["status"] == "insufficient_residual_degrees" for t in traces)
    constant = features.copy()
    constant[:] = 1
    normalized = Candidate(name="constant", expression="$close", processing=({"kind": "zscore"},))
    processed, _, traces = prepare(constant, frame, records, protocol, normalized)
    assert processed.isna().all().all()
    assert all(t["status"] == "constant_input" for t in traces)


def test_panel_diagnostics_maturity_rank_and_raw_source_are_preserved(factor_inputs):
    frame, _, _, _, records, features, protocol = factor_inputs
    candidate = Candidate(name="test", expression="$close")
    processed, pool, traces = prepare(features, frame, records, protocol, candidate)
    signal = processed.price_feature
    diagnostic = diagnose(
        processed,
        signal,
        frame,
        pool,
        traces,
        protocol.search_start,
        protocol.search_end,
        protocol.horizon,
        features,
    )
    assert len(diagnostic["daily"]) == 40
    assert all(
        r["collinearity"] == "rank_deficient" and r["condition_number"] is None for r in diagnostic["daily"]
    )
    redundant = next(
        r
        for r in diagnostic["correlations"]
        if r["left"] == "industry_plus_within" and r["right"] == "redundant"
    )
    assert redundant["mean_pearson"] == pytest.approx(1)
    assert diagnostic["summary"]["ic_days"] == 38
    end_rows = [r for r in diagnostic["panel"] if r["date"] == protocol.search_end]
    assert all(r["label"] is None and not r["label_mature"] for r in end_rows)
    assert diagnostic["group_returns"]
    for row in diagnostic["panel"]:
        original = features.loc[(row["instrument"], pd.Timestamp(row["date"]))]
        assert row["raw_features"] == original.to_dict()


@pytest.mark.engine
def test_pure_factor_and_backtest_share_pipeline_and_canonical_run_owner(app, factor_inputs, monkeypatch):
    frame, source, attrs, attrs_source, _, _, base_protocol = factor_inputs
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    protocol = base_protocol.model_copy(
        update={"universe": UniverseSpec(require_member=True, min_market_cap=1)}
    )
    from raqs.contracts import TaskRequest

    request = TaskRequest(
        objective="Functional factor and trading linkage, not economic benchmark",
        dataset=meta["id"],
        protocol=protocol,
    )
    study = admit(app, request)
    task = study.id
    candidate = Candidate(
        name="processed",
        expression="$close/Ref($close,5)-1",
        extra_features=("$volume/Mean($volume,5)",),
        processing=(
            {"kind": "winsorize", "quantile": 0.05},
            {"kind": "neutralize", "fields": ["industry", "log_market_cap"]},
            {"kind": "zscore"},
        ),
    )
    pure = app.engine.run(task, meta["id"], protocol, candidate, purpose="factor")
    traded = app.engine.run(task, meta["id"], protocol, candidate)
    a, b = (app.store.artifact(r["artifact_id"]) for r in (pure, traded))
    assert a["factors"] == b["factors"]
    assert "orders" not in a and not a["execution"]["trading_performed"]
    assert app.store.artifact_meta(pure["artifact_id"])["kind"] == "factor_analysis"
    assert [r["purpose"] for r in app.store.db.execute("SELECT * FROM runs ORDER BY purpose")] == [
        "backtest",
        "factor",
    ]
    financial = catalog(app.store)
    assert [r["id"] for group in financial for r in group["runs"]] == [traded["run_id"]]
    for key in ("ic", "rank_ic", "icir", "label_pairs"):
        assert a["metrics"][key] == b["metrics"][key]
    removal = sorted(frame.date.unique())[40]
    assert not [
        o for o in b["orders"] if o["instrument"] == "SIM0000" and o["date"] > removal and o["side"] == "buy"
    ]
    def forbidden(*args, **kwargs):
        pytest.fail("Reading inference must use saved observations, without markets or numerical workers")

    monkeypatch.setattr(app.datasets, "frame", forbidden)
    monkeypatch.setattr(app.engine, "run", forbidden)
    experiments_before = study.task["experiments"]
    projection = study.call("factor.inspect", {"artifact_id": pure["artifact_id"]})
    assert app.store.artifact(projection["artifact_id"])["panel"] == a["factors"]["panel"]
    assert projection["horizon_inference"] == app.store.artifact(projection["artifact_id"])["horizon_inference"]
    assert {row["measure"] for row in projection["horizon_inference"]} == {"ic", "rank_ic"}
    assert "horizon_inference" in projection["available_sections"]
    assert app.store.artifact(pure["artifact_id"]) == a and study.task["experiments"] == experiments_before
    read = study.call("artifact.read", {"artifact_id": projection["artifact_id"]})
    assert study.finish("Read the actual factor result.", [read["evidence_ref"]])["state"] == "completed"
    with pytest.raises(Refusal, match="candidate_missing"):
        app.evaluate(task, pure["run_id"])


def test_full_period_inference_matches_independent_hac_and_preserves_originals(candidate, research_request):
    import copy
    import math

    from scipy.stats import t

    from raqs.factors import project_diagnostics

    rng = np.random.default_rng(72)
    daily = [{"date": f"d{index:03}", "horizon": horizon,
              "ic": None if index % 13 == 0 else float(rng.normal(.05, .2)),
              "rank_ic": None if index % 17 == 0 else float(rng.normal(-.03, .15))}
             for horizon in (3, 11) for index in range(90)]
    receipt = {"factors": {"horizon_daily": daily[::-1], "horizon_summary": [{"historical": "unchanged"}]},
               "protocol": research_request.protocol.model_dump(mode="json"), "candidate": candidate.model_dump(mode="json"),
               "dataset": "recorded", "source": {}, "versions": {}, "split": "search", "factor_evaluation": {}}
    receipt["protocol"]["factor_diagnostics"]["hac_lags"] = 2
    before = copy.deepcopy(receipt)
    shown = project_diagnostics(receipt, "art-original", "hash-original")
    assert receipt == before and shown["horizon_summary"] == receipt["factors"]["horizon_summary"]
    assert shown["source_ref"] == "art-original" and shown["input_sha256"] == "hash-original"
    assert len(shown["horizon_inference"]) == 4
    for row in shown["horizon_inference"]:
        values = np.array([d[row["measure"]] for d in daily if d["horizon"] == row["horizon"] and d[row["measure"]] is not None])
        mean, n, span = values.mean(), len(values), max(2, row["horizon"]-1)
        residuals = values-mean
        variance = float(residuals @ residuals)/n
        for lag in range(1, span+1):
            variance += 2*(1-lag/(span+1))*float(residuals[lag:] @ residuals[:-lag])/n
        se = math.sqrt(variance/n)
        assert row["observations"] == n and row["observed_dates"] == 90
        assert row["first"] == "d000" and row["last"] == "d089" and row["hac_lags"] == span
        assert row["standard_error"] == pytest.approx(se)
        assert [row["lower"], row["upper"]] == pytest.approx([mean-t.ppf(.975,n-1)*se, mean+t.ppf(.975,n-1)*se])


def test_full_period_inference_keeps_absent_degenerate_and_invalid_evidence_distinct():
    from raqs.factors import horizon_inference

    receipt = {"factors": {"horizon_daily": [{"date": f"d{i}", "horizon": 5, "ic": .1, "rank_ic": None} for i in range(8)]},
               "protocol": {"factor_diagnostics": {"hac_lags": 4}}}
    for row in horizon_inference(receipt):
        assert row["inference_status"] == "insufficient_hac_span" and row["lower"] is None and row["upper"] is None
        assert row["observations"] == (8 if row["measure"] == "ic" else 0)
    assert horizon_inference({"factors": receipt["factors"]}) == []
    assert horizon_inference({"protocol": receipt["protocol"]}) == []
    receipt["factors"]["horizon_daily"].append(receipt["factors"]["horizon_daily"][0])
    with pytest.raises(Refusal, match="duplicate observed dates"):
        horizon_inference(receipt)


def test_the_candidate_schema_states_how_signals_are_built_as_the_engine_builds_them(factor_inputs):
    """C05 (§223): agents spent 60 calls looking for these facts. What the schema says is checked against the engine:
    each input ranked over its own finite names (ties averaged, minus 0.5), a constant cross-section without value,
    `first` on the first input's names, and every other composition on the names with every input valid."""
    import json

    from raqs.composition import compose
    from raqs.contracts import CompositionSpec, Standardize, TaskRequest

    frame, _, _, _, records, features, protocol = factor_inputs
    pair = features[["industry_plus_within", "price_feature"]].copy()
    day = pair.index.get_level_values("datetime").min()
    names = sorted(pair.xs(day, level="datetime").index)
    pair.loc[(names[0], day), "price_feature"] = np.nan  # the first name lacks the second input that day
    pair.loc[(names[1], day), "industry_plus_within"] = pair.loc[(names[2], day), "industry_plus_within"]  # a tie
    ranked = Candidate(name="ranked", expression="$close", processing=({"kind": "rank"},))
    processed, pool, _ = prepare(pair, frame, records, protocol, ranked)
    eligible = pool.xs(day, level="datetime").eligible.fillna(False)
    first = processed.xs(day, level="datetime").industry_plus_within[eligible[eligible].index]
    raw = pair.xs(day, level="datetime").industry_plus_within[eligible[eligible].index]
    np.testing.assert_allclose(first, raw.rank(method="average", pct=True) - 0.5)
    assert first[names[1]] == first[names[2]], "ties take their average rank"
    assert not np.isnan(first[names[0]]), "each input is ranked over its own names, not only those every input has"
    one = processed.xs(day, level="datetime").price_feature
    assert np.isnan(one[names[0]]) and one.dropna().between(-0.5, 0.5).all()
    alone, _ = compose(processed, None, {}, CompositionSpec(kind="first"))
    fixed, _ = compose(processed, None, {}, CompositionSpec(kind="fixed", weights=(1, 0)))
    assert (names[0], day) in alone.index and (names[0], day) not in fixed.index, "a zero weight still narrows the names"
    np.testing.assert_allclose(fixed.reindex(alone.index).dropna(), alone.reindex(fixed.index).dropna())
    constant = pair.copy()
    constant["industry_plus_within"] = 1.0
    flat, _, _ = prepare(constant, frame, records, protocol, ranked)
    assert flat.industry_plus_within.isna().all(), "an input equal across names has no value"
    # The schema an agent drafts with says each of these.
    schema = json.dumps(TaskRequest.model_json_schema())
    for said in ("ties averaged, minus 0.5", "numbered from 0", "with a finite value of that input", "a zero weight still narrows the names", "equal across names on a session has no value"):
        assert said in schema, said
    assert Standardize.model_fields["kind"].is_required(), "only a description was added"
