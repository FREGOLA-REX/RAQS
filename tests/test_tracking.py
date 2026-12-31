"""Data brought up to date, and adopted strategies' records. A refreshed snapshot of the same specification names the
earlier one and says where the two disagree; a strategy's version in use has one record over the newest snapshot, under
its own rules and measurement, split at its evidence cutoff and kept apart from its study (platform design §42)."""

import json

import numpy as np
import pandas as pd
import pytest
from conftest import admit
from test_workspace import call

from raqs.contracts import Protocol, Refusal, TaskRequest
from raqs.data import simulated_market
from raqs.market_data import refresh_spec
from raqs.projects import ProjectSpec


def market():
    """130 trading days of six names, and the 100-day snapshot an earlier download kept."""
    frame, _ = simulated_market(seed=71, assets=6, days=130)
    frame = frame.assign(date=pd.to_datetime(frame.date).dt.strftime("%Y-%m-%d"))
    dates = sorted(frame.date.unique())
    return frame, dates


def downloaded(end, retrieved="2026-01-01T00:00:00+00:00"):
    """A source as a market download records it."""
    return {
        "name": "A-share daily (SZ50) · test",
        "kind": "public",
        "retrieved_at": retrieved,
        "adjustment": "raw",
        "index": "sz50",
        "membership_sampling": "first trading day of each month",
        "point_in_time_universe": True,
        "cross_check": {"agreement": 1.0},
        "missing_instruments": [],
        "request": {"start": "2022-01-03", "end": end, "index": "sz50", "symbols": [], "frequency": "day"},
    }


def source_with(full, monkeypatch):
    """A market source that holds `full` and records what it was asked for."""
    asked = []

    def fetch(start, end, *, index=None, symbols=(), frequency="day"):
        asked.append({"start": start, "end": end, "index": index, "symbols": list(symbols), "frequency": frequency})
        return full[full.date <= end].copy(), downloaded(end, "2026-02-01T00:00:00+00:00"), None, None

    monkeypatch.setattr("raqs.market_data.fetch_market", fetch)
    return asked


def earlier(app, frame, dates):
    kept = frame[frame.date <= dates[99]]
    return app.datasets.register(kept, downloaded(dates[99]))


def test_data_brought_up_to_date_is_a_new_snapshot_that_names_the_earlier_one_and_shows_revisions(app, monkeypatch):
    frame, dates = market()
    old = earlier(app, frame, dates)
    project = app.projects.create(ProjectSpec(name="SZ50 momentum", dataset=old["id"]))
    # The source has since revised one close the earlier snapshot holds.
    revised = frame.copy()
    first = sorted(revised.instrument.unique())[0]
    bar = (revised.date == dates[50]) & (revised.instrument == first)
    revised.loc[bar, "close"] *= 1.02
    revised.loc[bar, "high"] = revised.loc[bar, ["high", "close"]].max(axis=1)
    asked = source_with(revised, monkeypatch)

    result = call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    assert asked == [{"start": "2022-01-03", "end": dates[-1], "index": "sz50", "symbols": [], "frequency": "day"}], "the same specification, from its first day"
    new = app.datasets.metadata(result["id"])
    assert new["source"]["previous"] == old["id"] and new["end"] == dates[-1]
    assert result["continuity"]["compared"] == len(frame[frame.date <= dates[99]]) and result["continuity"]["missing"] == 0
    assert result["continuity"]["differ"] == 1 and result["continuity"]["examples"][0]["date"] == dates[50], "the revision is shown, not hidden"
    assert app.datasets.family(old["id"]) == app.datasets.family(new["id"]) == [old["id"], new["id"]]
    assert app.datasets.latest(old["id"]) == new["id"] and [item["id"] for item in result["snapshots"]] == [old["id"], new["id"]]
    assert result["projects_moved"] == [project["id"]] and app.projects.spec(project["id"]).dataset == new["id"], "the project's default follows"
    assert app.datasets.metadata(old["id"])["end"] == dates[99], "the earlier snapshot stays as it was"

    with pytest.raises(Refusal, match="data_current"):
        call(app, "data.refresh", {"dataset": new["id"], "end": dates[-1]})
    simulated = app.datasets.register(*simulated_market(seed=3, assets=4, days=40))
    with pytest.raises(Refusal, match="data_refresh"):
        call(app, "data.refresh", {"dataset": simulated["id"]})


def test_refreshing_any_snapshot_of_a_family_brings_its_newest_up_to_date(app, monkeypatch):
    """Platform design §188: a schedule keeps the id it was made with. Refreshing that id again must extend the family's
    newest snapshot, keep the family a chain and carry the project along, as the first refresh did."""
    frame, dates = market()
    old = earlier(app, frame, dates)
    project = app.projects.create(ProjectSpec(name="SZ50 momentum", dataset=old["id"]))
    source_with(frame, monkeypatch)
    second = call(app, "data.refresh", {"dataset": old["id"], "end": dates[110]})
    third = call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    assert app.datasets.metadata(third["id"])["source"]["previous"] == second["id"], "the newest is extended, not the one named"
    assert app.datasets.family(old["id"]) == [old["id"], second["id"], third["id"]], "the family stays one chain"
    assert third["projects_moved"] == [project["id"]] and app.projects.spec(project["id"]).dataset == third["id"]
    with pytest.raises(Refusal, match="data_current"):
        call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})


def test_a_snapshot_downloaded_before_requests_were_recorded_is_refreshed_from_its_manifest():
    meta = {"start": "2023-01-03", "end": "2024-06-28", "instruments": ["SH600000", "SZ000001"], "source": {"kind": "public", "retrieved_at": "2024-07-01", "membership_sampling": None, "index": None}}
    assert refresh_spec(meta) == {"start": "2023-01-03", "end": "2024-06-28", "index": None, "symbols": ["SH600000", "SZ000001"], "frequency": "day"}
    minute = {**meta, "source": {**meta["source"], "index": "sz50", "membership_sampling": "monthly", "clock": {"timeframe": "minute", "compression": 15}}}
    assert refresh_spec(minute)["frequency"] == "15" and refresh_spec(minute)["symbols"] == []


@pytest.mark.engine
def test_an_adopted_strategy_has_one_record_over_all_its_data_split_where_its_selection_stopped(app, candidate, monkeypatch):
    """Platform design §42: one account of the version in use over every day of the newest snapshot, split at its
    evidence cutoff, measured again when newer data arrives, apart from its study's trials and report."""
    frame, dates = market()
    old = earlier(app, frame, dates)
    kept = old["dates"]
    request = TaskRequest(
        objective="Measure five-day momentum after costs.",
        dataset=old["id"],
        protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1]),
    )
    study = admit(app, request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    experiments = app.store.task(study.id)["experiments"]

    assert app.tracking.status(saved["asset_id"])["stale"], "not measured yet"
    first = call(app, "strategy.record", {"strategy_id": saved["asset_id"]})
    assert first["cutoff"] == {"date": kept[69], "from": [{"kind": "search", "date": kept[69]}]}, "neither a holdout check nor a comparison came before adoption"
    record = first["record"]
    assert record["window"] == [kept[0], kept[-1]] and record["dataset"] == old["id"] and not first["stale"]
    inside, outside, whole = (record["parts"][key] for key in ("in_sample", "out_of_sample", "whole"))
    assert inside["end"] == kept[69] and outside["start"] == kept[70] and outside["end"] == kept[-1]
    assert inside["trading_days"] + outside["trading_days"] == whole["trading_days"] == len(kept)
    assert (1 + inside["net_return"]) * (1 + outside["net_return"]) - 1 == pytest.approx(whole["net_return"]), "the two parts compound to the whole"
    assert outside["excess_return"] == pytest.approx((1 + outside["net_return"]) / (1 + outside["benchmark_return"]) - 1), "the market beside it"
    assert record["decay"]["status"] == "too_few_days" and record["decay"]["days"] == 30, "60 out-of-sample days before the check"
    assert "series" not in record, "the tool leaves the chart's points out"
    assert first["rules"]["described"] == "7 bps per side, no tax on sells, fills at the next open, benchmarked against the equal-weight universe" and not first["rules"]["measured_again"]
    assert first["number"] == 1 and first["adopted"] == app.assets.history(saved["asset_id"])["versions"][0]["created"], "the version in use as the user counts it"

    source_with(frame, monkeypatch)
    newer = call(app, "data.refresh", {"dataset": old["id"], "end": dates[-1]})
    assert app.tracking.status(saved["asset_id"])["stale"], "newer data: the record is measured again"
    again = call(app, "strategy.record", {"strategy_id": saved["asset_id"]})
    assert again["record"]["window"] == [dates[0], dates[-1]] and again["record"]["dataset"] == newer["id"]
    assert again["record"]["parts"]["out_of_sample"]["trading_days"] == again["out_of_sample_days"] == 60
    assert again["record"]["decay"]["status"] == "measured" and again["record"]["decay"]["range"][0] <= again["record"]["decay"]["range"][1]
    low, high = again["record"]["decay"]["range"]
    observed = again["record"]["decay"]["observed"]
    assert again["record"]["decay"]["position"] == ("below" if observed < low else "above" if observed > high else "within")

    assert app.store.task(study.id)["experiments"] == experiments, "the record is not one of the study's trials"
    assert len(app.studies.report(study.id)["runs"]) == 1, "the study's report keeps its own runs"
    # Following the record chose nothing (platform design §51): a later holdout on these days is told of it, and is still
    # a first look by what work chose there.
    assert app.studies.holdout_uses(newer["id"], (dates[110], dates[-1])) == []
    assert [use["kind"] for use in app.studies.holdout_uses(newer["id"], (dates[110], dates[-1]), monitoring=True)] == ["tracking"]
    later = Protocol(train_end=dates[59], search_start=dates[60], search_end=dates[109], accept_start=dates[110], accept_end=dates[-1])
    drafted = call(app, "study.draft", {"objective": "Measure five-day momentum on the newer days.", "dataset": newer["id"], "protocol": later.model_dump(mode="json"), "initial_candidate": candidate.model_dump(mode="json")})
    assert drafted["holdout_used_by"] == [] and "holdout_note" not in drafted, "a test on days only a record followed is a first look"
    assert [use["study_id"] for use in drafted["holdout_followed"]] == [study.id] and "does not make this test a reused one" in drafted["followed_note"]
    # Work that chose on those days does spend them.
    searched = admit(app, TaskRequest(objective="Search the newer days.", dataset=newer["id"], protocol=Protocol(train_end=dates[89], search_start=dates[90], search_end=dates[119], accept_start=dates[120], accept_end=dates[-1])))
    searched.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    again_drafted = call(app, "study.draft", {"objective": "Measure five-day momentum on the newer days again.", "dataset": newer["id"], "protocol": later.model_dump(mode="json"), "initial_candidate": candidate.model_dump(mode="json")})
    assert [(use["study_id"], use["kind"]) for use in again_drafted["holdout_used_by"]] == [(searched.id, "search")] and "not a first look" in again_drafted["holdout_note"]
    assert call(app, "strategy.record", {"strategy_id": saved["asset_id"]})["record"]["run"] == again["record"]["run"], "nothing new, nothing re-run"
    assert len(app.tracking.status(saved["asset_id"])["record"]["series"]) <= 400 and [item["strategy"] for item in app.tracking.list()] == [saved["asset_id"]]


def test_a_record_splits_at_its_cutoff_and_warns_only_when_out_of_sample_falls_below_its_history():
    """The decay check on known accounts: inside the in-sample range, below it (the warning) or above it, nothing
    before 60 out-of-sample days (§42.3)."""
    from raqs.tracking import decay, parts

    days = [f"2024-{1 + i // 28:02d}-{1 + i % 28:02d}" for i in range(260)]
    rng = np.random.default_rng(3)

    def receipt(drift_after, days_after=100):
        account, rows = 1_000_000.0, []
        for i, day in enumerate(days[: 160 + days_after]):
            bench = 0.0003
            daily = bench + (0.0004 if i < 160 else drift_after) + rng.normal(0, 0.004)
            prev_account = account
            account *= 1 + daily
            rows.append({"date": day, "account": account, "bench": bench, "cost": 1.0 / prev_account})
        return {"daily": rows, "protocol": {"initial_cash": 1_000_000.0}}

    steady = receipt(0.0004)
    split = parts(steady, days[159])
    assert split["in_sample"]["end"] == days[159] and split["out_of_sample"]["start"] == days[160]
    assert split["in_sample"]["total_execution_cost"] == pytest.approx(160.0)
    assert decay(steady, days[159])["position"] == "within", "like its history"
    assert decay(receipt(-0.003), days[159])["position"] == "below", "far below its history"
    assert decay(receipt(0.004), days[159])["position"] == "above", "far above its history: said, not warned about"
    assert decay(receipt(0.0004, days_after=59), days[159])["status"] == "too_few_days"
    assert parts(steady, days[159], until=days[200])["whole"]["end"] == days[199], "a reader kept from the test sees nothing from its first day"


@pytest.mark.engine
def test_a_held_stock_without_a_bar_is_marked_at_its_last_known_price(app, candidate):
    frame, dates = market()

    def measured(data):
        meta = app.datasets.register(data, downloaded(dates[-1]))
        kept = meta["dates"]
        protocol = Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[89], accept_start=kept[90], accept_end=kept[-1])
        study = admit(app, TaskRequest(objective="Measure five-day momentum.", dataset=meta["id"], protocol=protocol))
        run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
        return run, app.store.artifact(run["artifact_id"], task_id=study.id)

    _, receipt = measured(frame)
    held = {row["date"]: set(row["stocks"]) for row in receipt["positions"]}
    # A stock held the day before and on the day, whose bar on that day a source then leaves out.
    day, name = next((day, name) for previous, day in zip(dates[40:89], dates[41:89]) for name in sorted(held.get(day, set()) & held.get(previous, set())))
    run, receipt = measured(frame[~((frame.date == day) & (frame.instrument == name))])
    assert name in {code for row in receipt["positions"] if row["date"] == day for code in row["stocks"]}, "still held on the day without a bar"
    assert run["metrics"]["trading_days"] == 60 and receipt["risk_audit"] is not None


@pytest.mark.engine
@pytest.mark.parametrize("price", ["next_open", "next_close"], ids=["qlib", "cerebro"])
def test_a_holding_whose_source_ends_keeps_its_last_price_through_execution(app, candidate, price):
    """After a held stock's source ends, the exchange has no quote for it at all. Execution limits value the account the
    way the day's decision does, at the price the account carried, instead of failing the run; nothing fills it."""
    from raqs.performance import analyze

    frame, dates = market()

    def measured(data):
        meta = app.datasets.register(data, downloaded(dates[-1]))
        kept = meta["dates"]
        protocol = Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[89], accept_start=kept[90], accept_end=kept[-1], execution={"price": price})
        study = admit(app, TaskRequest(objective="Measure five-day momentum.", dataset=meta["id"], protocol=protocol))
        run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
        return run, app.store.artifact(run["artifact_id"], task_id=study.id)

    _, receipt = measured(frame)
    held = {row["date"]: set(row["stocks"]) for row in receipt["positions"]}
    day, name = next((day, name) for previous, day in zip(dates[40:89], dates[41:89]) for name in sorted(held.get(day, set()) & held.get(previous, set())))

    run, receipt = measured(frame[~((frame.date >= day) & (frame.instrument == name))])
    assert run["metrics"]["trading_days"] == 60, "the run finishes"
    assert any(name in row["stocks"] for row in receipt["positions"] if row["date"] >= day), "still held, at its last price"
    assert not [row for row in receipt["execution_orders"] if row["instrument"] == name and row["date"] >= day and row["filled_quantity"]], "never filled without a bar"
    assert analyze(receipt)["reconciliation"]["passed"]


def test_a_holding_without_any_quote_is_marked_at_the_price_the_account_carried():
    """The exchange quotes only the stocks in the day's universe: a holding that left the index, or whose source ended,
    has neither a fill price nor a close, and the exchange gives None, not NaN."""
    from raqs.portfolio import marked_price

    assert marked_price(10.5, 9.0) == 10.5
    for missing in (None, float("nan"), 0.0, -1.0):
        assert marked_price(missing, 9.0) == 9.0


def test_a_missing_open_uses_the_latest_prior_close_without_future_prices():
    import pandas as pd

    from raqs.data import carried_prices

    frame = pd.DataFrame([
        {"date": "2024-01-02", "instrument": "A", "open": 10.0, "close": 12.0},
        {"date": "2024-01-03", "instrument": "B", "open": 40.0, "close": 41.0},
        {"date": "2024-01-04", "instrument": "B", "open": 42.0, "close": 43.0},
        {"date": "2024-01-05", "instrument": "A", "open": 20.0, "close": 22.0},
    ])
    marks = carried_prices(frame, "open")
    assert marks.loc["2024-01-03", "A"] == marks.loc["2024-01-04", "A"] == 12.0
    assert marks.loc["2024-01-05", "A"] == 20.0
    assert marks.loc["2024-01-05", "B"] == 43.0
    assert pd.isna(marks.loc["2024-01-02", "B"]), "no price exists before its first observed bar"


@pytest.mark.engine
def test_a_missing_quote_on_one_held_stock_does_not_disable_other_executable_buys(app, candidate):
    from raqs.audit import reconcile
    from raqs.data import carried_prices

    frame, dates = market()

    def measured(rows):
        meta = app.datasets.register(rows, downloaded(dates[-1]))
        kept = meta["dates"]
        protocol = Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[89], accept_start=kept[90], accept_end=kept[-1])
        study = admit(app, TaskRequest(objective="Check missing-quote routing.", dataset=meta["id"], protocol=protocol))
        run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
        return app.store.artifact(run["artifact_id"], task_id=study.id)

    baseline = measured(frame)
    held = {row["date"]: set(row["stocks"]) for row in baseline["positions"]}
    # Select an actual rotation: one position is retained while another is sold and replaced.
    day, missing = next(
        (day, name)
        for previous, day in zip(dates[40:89], dates[41:89])
        for name in sorted(held.get(day, set()) & held.get(previous, set()))
        if any(o["date"] == day and o["side"] == "sell" and o["instrument"] not in held.get(day, set()) for o in baseline["orders"])
        and any(o["date"] == day and o["side"] == "buy" for o in baseline["orders"])
    )
    incomplete = frame[~((frame.date == day) & (frame.instrument == missing))]
    receipt = measured(incomplete)
    buys = [o for o in receipt["execution_orders"] if o["date"] == day and o["side"] == "buy"]
    assert buys and any(o["filled_quantity"] > 0 for o in buys), "a missing holding quote must not zero every otherwise executable buy"
    assert all(o["execution_quote_context"]["opening_equity_before_order"] is not None for o in buys)
    for order in buys:
        assert order["execution_quote_context"]["carried_valuation_prices"][missing] == pytest.approx(carried_prices(incomplete, "open").loc[day, missing], rel=1e-6), "routing and the opening-risk audit must use the same available mark"
    assert not any(o["instrument"] == missing for o in receipt["orders"] if o["date"] == day), "no invented fill for the stock with no quote"
    assert missing in next(row["stocks"] for row in receipt["positions"] if row["date"] == day)
    assert any(b["date"] == day and b["instrument"] == missing and b["constraint"] == "universe" for b in receipt["risk_audit"]["breaches"]), "the blocked exit remains a disclosed eligibility breach"
    assert reconcile(receipt, app.datasets)["numeric_checks_passed"]


@pytest.mark.engine
def test_the_account_audit_values_a_holding_without_a_bar_at_its_last_known_price(app, candidate):
    from raqs.audit import reconcile

    frame, dates = market()
    meta = app.datasets.register(frame, downloaded(dates[-1]))
    kept = meta["dates"]
    protocol = Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[89], accept_start=kept[90], accept_end=kept[-1])
    study = admit(app, TaskRequest(objective="Measure five-day momentum.", dataset=meta["id"], protocol=protocol))
    run = study.call("backtest.run", {"candidate": candidate.model_copy(update={"rebalance_every": 5}).model_dump(mode="json")})
    receipt = app.store.artifact(run["artifact_id"], task_id=study.id)
    rebalance = set((receipt.get("execution") or {}).get("rebalance_dates") or [row["date"] for row in receipt["daily"]][::5])
    traded = {(order["date"], order["instrument"]) for order in receipt["orders"]}
    # Held on a rebalance day without trading that day: a fill always has a bar, a holding need not.
    day, name = next((row["date"], code) for row in receipt["positions"] if row["date"] in rebalance and row["date"] > kept[40] for code in sorted(row["stocks"]) if (row["date"], code) not in traded)
    # The same receipt read against a snapshot whose source left that holding's bar out on a rebalance day.
    gappy = app.datasets.register(frame[~((frame.date == day) & (frame.instrument == name))], downloaded(dates[-1], retrieved="2026-01-02T00:00:00+00:00"))
    audit = reconcile({**receipt, "dataset": gappy["id"]}, app.datasets)
    assert audit["checks"]["account_returns"] and audit["checks"]["net_endpoint"]


def test_track_runs_made_before_looks_were_recorded_are_classed_once(app):
    """A run over a snapshot's every day is a strategy's record followed; one over a test window is a version measured
    beside another, which chose (platform design §51)."""
    frame, source = simulated_market(seed=5, assets=4, days=80)
    meta = app.datasets.register(frame, source)
    dates = meta["dates"]
    study = admit(app, TaskRequest(objective="Old runs.", dataset=meta["id"], protocol=Protocol(train_end=dates[19], search_start=dates[20], search_end=dates[49], accept_start=dates[50], accept_end=dates[-1])))
    rows = [("run-old-record", [dates[0], dates[-1]]), ("run-old-measured", [dates[50], dates[-1]])]
    with app.store.transaction():
        for run_id, window in rows:
            app.store.db.execute(
                "INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,status,artifact_id,error,created,purpose,window,look) VALUES(?,?,?,?,?,?,?,?,?,1,?,?,NULL)",
                (run_id, study.id, "{}", "{}", meta["id"], "track", "completed", None, None, "backtest", json.dumps(window)),
            )
    assert app.studies.class_looks() == 2
    looks = dict(app.store.db.execute("SELECT id, look FROM runs WHERE id IN ('run-old-record','run-old-measured')").fetchall())
    assert looks == {"run-old-record": "monitoring", "run-old-measured": "selection"}
    assert app.studies.class_looks() == 0, "once"


def test_every_adopted_strategy_s_record_is_read_as_it_stands_without_measuring_anything(app, candidate):
    """§177: strategy.records gives each adopted strategy's record as the Strategies page shows it, read only: one not
    measured yet says it is stale and nothing runs; once measured, its parts and cutoff are there, without the daily
    series."""
    frame, dates = market()
    old = earlier(app, frame, dates)
    kept = old["dates"]
    request = TaskRequest(objective="Measure five-day momentum after costs.", dataset=old["id"], protocol=Protocol(train_end=kept[29], search_start=kept[30], search_end=kept[69], accept_start=kept[70], accept_end=kept[-1]))
    study = admit(app, request)
    run = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    app.studies.finish(study.id, "Measured.", [run["artifact_id"]], [], run["run_id"], {"verdict": "Measured once.", "findings": [], "limitations": [], "next_steps": []})
    saved = call(app, "strategy.save", {"study_id": study.id})
    app.assets.decide(saved["proposal_id"], app.assets.record_review(saved["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "matches"}], True), approve=True)
    def runs():
        return app.store.db.execute("SELECT count(*) FROM runs").fetchone()[0]

    before = runs()
    listed = call(app, "strategy.records")["strategies"]
    assert [(item["strategy"], item["stale"], item["record"]) for item in listed] == [(saved["asset_id"], True, None)]
    assert runs() == before, "reading measures nothing"
    call(app, "strategy.record", {"strategy_id": saved["asset_id"]})
    measured = call(app, "strategy.records")["strategies"][0]
    assert not measured["stale"] and measured["cutoff"]["date"] == kept[69]
    assert set(measured["record"]) >= {"run", "window", "parts", "decay"} and "series" not in measured["record"] and "protocol" not in measured


def test_tracking_figures_converts_daily_cost_rate_to_account_currency():
    """Batch A5: daily[].cost is a daily cost rate (cost / prev_equity); total_execution_cost must be reported in
    account currency matching audit.py:213, not as a dimensionless sum of rates."""
    from raqs.tracking import _figures

    rows = [
        {"date": "2024-01-02", "account": 1_010_000.0, "bench": 0.005, "cost": 0.0015},  # 1_000_000 * 0.0015 = 1500
        {"date": "2024-01-03", "account": 1_020_000.0, "bench": 0.004, "cost": 0.0020},  # 1_010_000 * 0.0020 = 2020
    ]
    figs = _figures(rows, opening=1_000_000.0, annualization=252)
    assert figs is not None
    assert figs["total_execution_cost"] == pytest.approx(1500.0 + 2020.0)
