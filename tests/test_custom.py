"""Custom Python factor methods: accepted only when well formed, deterministic and free of lookahead; run sandboxed;
accepted methods become a derived dataset field the normal pipeline uses."""

import socket
from pathlib import Path

import pytest
from conftest import admit

import raqs.custom
from raqs.contracts import Candidate, Refusal
from raqs.custom import run_method

CROSS_SECTIONAL = '''
def compute(prices, attributes):
    close = prices.pivot(index="date", columns="instrument", values="close")
    momentum = close / close.shift(5) - 1
    relative = momentum.sub(momentum.mean(axis=1), axis=0)
    out = relative.stack().rename("value").reset_index()
    return out[["date", "instrument", "value"]]
'''


def method(app, market, code, field="xs_mom", **options):
    return run_method(app.datasets, app.store.root, market["id"], field, code, "test method", **options)


@pytest.mark.engine
def test_a_causal_method_becomes_a_field_the_backtest_uses(app, market, research_request):
    result = method(app, market, CROSS_SECTIONAL)
    assert result["checks"]["deterministic"]
    assert result["checks"]["causal_execution"] == {"dates": len(market["dates"]), "first": market["dates"][0], "last": market["dates"][-1], "batch_agrees": True}
    derived = app.datasets.metadata(result["dataset"])
    assert derived["source"]["derived"]["from"] == market["id"] and derived["source"]["derived"]["field"] == "xs_mom"
    assert "xs_mom" in derived["attributes"]["fields"]
    study = admit(app, research_request.model_copy(update={"dataset": result["dataset"]}))
    run = study.call("backtest.run", {"candidate": Candidate(name="xs", expression="$xs_mom", top_k=2).model_dump(mode="json")})
    assert run["metrics"]["net_return"] is not None


def test_a_method_that_looks_ahead_is_refused_with_the_first_changed_value(app, market):
    peek = CROSS_SECTIONAL.replace("close / close.shift(5) - 1", "close.shift(-1) / close - 1")
    with pytest.raises(Refusal, match="method_lookahead") as refused:
        method(app, market, peek)
    assert "change when later data is removed" in refused.value.detail or "dated after" in refused.value.detail
    # Subtler leaks: whole-history normalization and a centred window.
    for leak in ("relative = (momentum - momentum.mean()) / momentum.std(); relative = relative.sub(", "relative = momentum.rolling(5, center=True).mean().sub("):
        with pytest.raises(Refusal, match="method_lookahead"):
            method(app, market, CROSS_SECTIONAL.replace("relative = momentum.sub(", leak))


def test_nondeterministic_failing_and_escaping_methods_are_refused(app, market):
    random = CROSS_SECTIONAL.replace("relative = momentum.sub(", "relative = (momentum + np.random.rand(*momentum.shape)).sub(")
    with pytest.raises(Refusal, match="method_nondeterministic"):
        method(app, market, random)
    # Each target is one the engine itself reaches, so only the sandbox can stop the method (platform design §232).
    source = str(Path(raqs.custom.__file__).resolve())
    assert Path(source).read_text()
    with socket.create_server(("127.0.0.1", 0)) as listener:
        port = listener.getsockname()[1]
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
        for escape, refusals in ((f"open({source!r}).read()", ("PermissionError", "FileNotFoundError")),
                                 (f"__import__('socket').create_connection(('127.0.0.1', {port}), timeout=2)", ("Operation not permitted", "Connection refused", "Network is unreachable"))):
            with pytest.raises(Refusal, match="method_failed") as refused:
                method(app, market, CROSS_SECTIONAL.replace("    close =", f"    {escape}\n    close =", 1))
            assert any(refusal in refused.value.detail for refusal in refusals), refused.value.detail
    with pytest.raises(Refusal, match="runtime_timeout|method_failed"):
        method(app, market, "def compute(prices, attributes):\n    while True:\n        pass\n", seconds=2)
    with pytest.raises(Refusal, match="method_output"):
        method(app, market, "def compute(prices, attributes):\n    return prices[['date', 'instrument', 'close']]\n")
    with pytest.raises(Refusal, match="method_field"):
        method(app, market, CROSS_SECTIONAL, field="close")


EVENTS = '''
def compute(prices, attributes):
    volume = prices.pivot(index="date", columns="instrument", values="volume")
    ratio = volume / volume.rolling(20).mean().shift(1)
    out = ratio[ratio >= 1.5].stack().rename("value").reset_index()
    return out[["date", "instrument", "value"]]
'''


def test_an_event_factor_value_holds_for_its_own_day_only(app, market, research_request):
    from raqs.universe import select

    result = method(app, market, EVENTS, field="spike")
    frame, records = app.datasets.frame(result["dataset"]), app.datasets.attributes(result["dataset"])
    pool = select(frame, records, research_request.protocol.universe, research_request.protocol.region)
    spikes = pool.pivot(index="date", columns="instrument", values="spike")
    assert spikes.notna().to_numpy().sum() == result["coverage"]["values"], "days without an event have no value"
    assert spikes.notna().to_numpy().sum() < 0.5 * spikes.size


def test_warmup_and_an_isolated_later_gap_cannot_be_backfilled_from_the_future(app, market):
    # The old five prefix samples missed both a warm-up and a gap between the sample dates.
    for body in (
        "close.rolling(5).mean().bfill()",
        "close.where(pd.Series(close.index != close.index[17], index=close.index), axis=0).bfill() if len(close) > 17 else close",
    ):
        code = CROSS_SECTIONAL.replace("close / close.shift(5) - 1", body)
        with pytest.raises(Refusal, match="method_lookahead"):
            method(app, market, code)


def test_dated_method_cancellation_and_input_wait_are_bounded(app, market):
    with pytest.raises(Refusal, match="cancelled"):
        method(app, market, CROSS_SECTIONAL, cancelled=lambda: True)
    # Asking for future input cannot make the host reveal the next day; it times out without a derived dataset.
    waiting = "def compute(prices, attributes):\n    __import__('sys').stdin.read()\n"
    with pytest.raises(Refusal, match="runtime_timeout|method_failed"):
        method(app, market, waiting, seconds=1)


@pytest.mark.engine
def test_a_derived_dataset_keeps_its_source_prices_however_often_it_is_derived(app, market):
    """The method reads back-adjusted prices, but the derived dataset stores the source's own panel: reading it applies
    the adjustment factors once, so a twice-derived dataset still prices every bar as its source does."""
    import pandas as pd

    raw = app.datasets.frame(market["id"], adjusted=False)
    meta = app.datasets.metadata(market["id"])
    first = sorted(raw.instrument.unique())[0]
    dates = market["dates"]
    adjusted = app.datasets.register(raw, {**meta["source"], "adjustment_factors": {first: [[dates[10], 1.0], [dates[20], 2.0]]}})
    once = run_method(app.datasets, app.store.root, adjusted["id"], "xs_mom", CROSS_SECTIONAL, "test method")
    twice = run_method(app.datasets, app.store.root, once["dataset"], "xs_mom_again", CROSS_SECTIONAL, "test method")
    columns = ["date", "instrument", "open", "high", "low", "close", "volume", "factor"]
    source = app.datasets.frame(adjusted["id"])[columns].sort_values(["date", "instrument"]).reset_index(drop=True)
    for derived in (once["dataset"], twice["dataset"]):
        pd.testing.assert_frame_equal(app.datasets.frame(derived)[columns].sort_values(["date", "instrument"]).reset_index(drop=True), source)
        assert app.datasets.frame(derived, adjusted=False)[["open", "close"]].equals(raw[["open", "close"]])
    # The report reads each custom field's definition along the chain.
    assert app.datasets.custom_fields(twice["dataset"]) == {"xs_mom_again": "test method", "xs_mom": "test method"}


@pytest.mark.engine
def test_a_factor_is_no_snapshot_of_its_data_but_a_look_through_it_is_a_look_at_that_data(app, market, research_request):
    meta = app.datasets.metadata(market["id"])
    # A newer snapshot of the market names the earlier one; a factor is computed on the earlier one, and another on it.
    newer = app.datasets.register(app.datasets.frame(market["id"], adjusted=False), {**meta["source"], "previous": market["id"], "name": "Refreshed"})
    factor = method(app, market, CROSS_SECTIONAL)
    again = run_method(app.datasets, app.store.root, factor["dataset"], "xs_again", CROSS_SECTIONAL, "test method")
    # A factor stored before 2026-10-22 copied its source's place among the snapshots.
    old = app.datasets.register(app.datasets.frame(market["id"], adjusted=False), {**meta["source"], "previous": market["id"], "name": "Old factor", "derived": {"from": market["id"], "field": "old", "description": "x"}})
    assert "previous" not in app.datasets.metadata(factor["dataset"])["source"]
    assert app.datasets.family(market["id"]) == [market["id"], newer["id"]], "factors are no snapshots, however they were stored"
    assert app.datasets.family(factor["dataset"]) == [factor["dataset"]]
    assert app.datasets.latest(market["id"]) in {market["id"], newer["id"]}, "the newest snapshot is never a factor"
    exposed = {market["id"], newer["id"], factor["dataset"], again["dataset"], old["id"]}
    assert set(app.datasets.exposure(factor["dataset"])) == exposed and set(app.datasets.exposure(market["id"])) == exposed
    # A look through the factor is a look at its data's windows, and the reverse.
    window = (research_request.protocol.search_start, research_request.protocol.search_end)
    through = admit(app, research_request.model_copy(update={"dataset": factor["dataset"]}))
    looked = through.call("backtest.run", {"candidate": Candidate(name="xs", expression="$xs_mom", top_k=2).model_dump(mode="json")})
    assert [use["run_id"] for use in app.studies.holdout_uses(market["id"], window)] == [looked["run_id"]]
    direct = admit(app, research_request)
    base = direct.call("backtest.run", {"candidate": Candidate(name="m", expression="$close/Ref($close,5)-1", top_k=2).model_dump(mode="json")})
    assert {use["run_id"] for use in app.studies.holdout_uses(factor["dataset"], window)} == {looked["run_id"], base["run_id"]}


CONDITIONAL = '''
def compute(prices, attributes):
    close = prices.pivot(index="date", columns="instrument", values="close")
    momentum = close / close.shift(20) - 1
    calm = -(close / close.shift(1) - 1).rolling(20).std()
    strongest = momentum.rank(axis=1, ascending=False) <= 3
    out = calm.where(strongest).stack().rename("value").reset_index()
    return out[["date", "instrument", "value"]]
'''


@pytest.mark.engine
def test_a_conditional_double_sort_is_a_method_field_the_catalog_says_how_to_build(app, market, research_request):
    # Platform design §43.9: the three calmest of the three strongest by momentum, as the catalog describes it.
    from raqs.method_catalog import discover

    listed = discover(None, family="composition")
    assert [item["id"] for item in listed["constructions"]] == ["conditional_sort", "sleeves"], "found whichever family is searched"
    assert "factor.custom" in listed["constructions"][0]["how"]
    result = method(app, market, CONDITIONAL, field="calm_of_strong")
    import pandas as pd

    values = pd.DataFrame(app.datasets.attributes(result["dataset"]))
    held = values[(values.field == "calm_of_strong") & values.value.notna()].groupby("effective_at").size()
    assert len(held) > 0 and held.max() <= 3, "a value only among the strongest three, so top_k never reaches beyond them"
    study = admit(app, research_request.model_copy(update={"dataset": result["dataset"]}))
    run = study.call("backtest.run", {"candidate": Candidate(name="calm among strong", expression="$calm_of_strong", top_k=2).model_dump(mode="json")})
    assert run["metrics"]["net_return"] is not None


def test_a_method_stopped_by_its_cpu_limit_is_told_so_and_how_far_it_got(app, market):
    # Finding 89b: the child died with nothing on stderr, and the agent read only "inspect private stderr evidence".
    spinning = "def compute(prices, attributes):\n    while True:\n        pass\n"
    with pytest.raises(Refusal, match=r"method_failed: .*CPU time limit \(SIGXCPU\)[\s\S]*It answered 0 of \d+ days\. compute runs once for each day over the whole history so far, within 2 s"):
        method(app, market, spinning, "spins", seconds=2)
