import pandas as pd
import pytest
from conftest import create

from raqs.clock import schedule
from raqs.contracts import Candidate, MarketClock, Protocol, RebalanceSpec, Refusal, TaskRequest
from raqs.data import simulated_intraday


def test_schedule_uses_observed_calendar_periods_and_exact_intraday_clock():
    days = ["2024-01-30", "2024-01-31", "2024-02-01", "2024-02-02", "2024-02-05"]
    assert schedule(days, RebalanceSpec(unit="month", anchor="last"), 1, MarketClock()) == {
        "2024-01-31",
        "2024-02-05",
    }
    assert schedule(days, RebalanceSpec(unit="week"), 1, MarketClock()) == {"2024-01-30", "2024-02-05"}
    bars = ["2024-01-30T09:30:00", "2024-01-30T14:50:00", "2024-01-31T09:30:00", "2024-01-31T14:50:00"]
    clock = MarketClock(timeframe="minute")
    assert schedule(
        bars, RebalanceSpec(unit="session", relative_to="close", offset_minutes=-10), 1, clock
    ) == {"2024-01-30T14:50:00", "2024-01-31T14:50:00"}
    with pytest.raises(Refusal, match="schedule_resolution"):
        schedule(days, RebalanceSpec(time="14:50"), 1, MarketClock())


def test_native_cerebro_intraday_retains_signal_fill_and_account_linkage(app):
    frame, source = simulated_intraday(123, assets=6, days=5, minutes=5)
    meta = app.datasets.register(frame, source)
    assert len(meta["dates"]) == 5 * 48
    assert meta["source"]["clock"]["timeframe"] == "minute"
    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[24],
        search_end=dates[191],
        accept_start=dates[192],
        accept_end=dates[-1],
        limit_threshold=None,
    )
    task = create(app, 
        TaskRequest(
            objective="Native intraday timing and reconciliation, not gain",
            dataset=meta["id"],
            protocol=protocol,
        )
    )
    candidate = Candidate(
        name="clock-native",
        expression="$close/Ref($close,3)-1",
        top_k=3,
        rebalance=RebalanceSpec(unit="session", time="14:50"),
    )
    response = app.engine.run(task, meta["id"], protocol, candidate)
    receipt = app.store.artifact(response["artifact_id"])
    assert receipt["chart"] == f"jobs/{response['run_id']}/attempt-1/equity.png"
    assert app.store.chart_file(response["artifact_id"], receipt)[1].startswith(b"\x89PNG")
    assert receipt["engine"]["name"] == "cerebro"
    assert receipt["orders"]
    market = frame.set_index(["date", "instrument"])
    for fill in receipt["orders"]:
        assert fill["date"].endswith("14:50:00")
        assert fill["signal_date"] < fill["date"]
        assert fill["price"] == pytest.approx(
            market.loc[(fill["date"], fill["instrument"]), "open"], rel=1e-8
        )
    from raqs.trades import ledger

    book = ledger(receipt)
    assert book["reconciliation"]["passed"], book["reconciliation"]
    assert receipt["risk_audit"]["compliant"], receipt["risk_audit"]


def test_native_close_prices_calendar_and_independent_audit(app, market, research_request):
    from raqs.audit import reconcile
    from raqs.contracts import ExecutionSpec
    from raqs.trades import ledger

    protocol = research_request.protocol.model_copy(
        update={
            "execution": ExecutionSpec(engine="cerebro", price="next_close"),
            "rebalance_schedule": RebalanceSpec(unit="month", anchor="last"),
        }
    )
    request = research_request.model_copy(update={"protocol": protocol})
    task = create(app, request)
    candidate = Candidate(name="monthly-close", expression="$close/Ref($close,5)-1", top_k=3)
    response = app.engine.run(task, market["id"], protocol, candidate)
    receipt = app.store.artifact(response["artifact_id"])
    assert receipt["orders"]
    prices = app.datasets.frame(market["id"]).set_index(["date", "instrument"])
    for fill in receipt["orders"]:
        assert fill["date"] in receipt["execution"]["rebalance_dates"]
        assert fill["price"] == pytest.approx(
            prices.loc[(fill["date"], fill["instrument"]), "close"], rel=1e-8
        )
    assert ledger(receipt)["reconciliation"]["passed"]
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"], {key: value for key, value in audit["checks"].items() if value is False}


def test_real_bar_aggregation_and_hour_schedule_preserve_information(app):
    from raqs.data import resample_dataset

    frame, source = simulated_intraday(234, assets=4, days=5, minutes=5)
    original = app.datasets.register(frame, source)
    target = resample_dataset(app.datasets, original["id"], 15)
    aggregated = app.datasets.frame(target["id"])
    first = aggregated.iloc[0]
    group = frame[
        (frame.instrument == first.instrument)
        & (frame.date >= first.date)
        & (frame.date < (pd.Timestamp(first.date) + pd.Timedelta(minutes=15)).isoformat())
    ]
    assert first.open == pytest.approx(group.open.iloc[0], rel=1e-8)
    assert first.high == pytest.approx(group.high.max(), rel=1e-8)
    assert first.volume == group.volume.sum()
    assert pd.Timestamp(first.available_at) == pd.to_datetime(group.available_at, utc=True).max()
    events = schedule(
        target["dates"], RebalanceSpec(unit="hour"), 1, MarketClock.model_validate(target["source"]["clock"])
    )
    assert events and all(pd.Timestamp(value).minute in {0, 30} for value in events)
    with pytest.raises(Refusal, match="data_resample"):
        resample_dataset(app.datasets, target["id"], 5)


def test_a_shares_bought_in_a_session_are_sold_from_the_next_session_and_the_audit_checks_it(app):
    from collections import defaultdict

    from raqs.audit import reconcile
    from raqs.trades import ledger

    frame, source = simulated_intraday(321, assets=6, days=5, minutes=5)
    meta = app.datasets.register(frame, source)
    dates = meta["dates"]
    # Re-ranking a one-bar signal every hour sells today's buys unless the market forbids it.
    candidate = Candidate(name="hourly", expression="$close/Ref($close,1)-1", top_k=2, rebalance=RebalanceSpec(unit="hour"))

    def run(region):
        protocol = Protocol(search_start=dates[24], search_end=dates[191], accept_start=dates[192], accept_end=dates[-1], limit_threshold=None, region=region, sell_tax_bps=5)
        task = create(app, TaskRequest(objective="Settlement rules, not gain", dataset=meta["id"], protocol=protocol))
        return app.store.artifact(app.engine.run(task, meta["id"], protocol, candidate)["artifact_id"])

    def same_session_sells(receipt):
        bought = defaultdict(float)
        found = 0
        for fill in sorted(receipt["orders"], key=lambda row: row["execution_sequence"]):
            session = (fill["date"][:10], fill["instrument"])
            if fill["side"] == "buy":
                bought[session] += fill["quantity"]
            elif bought[session]:
                found += 1
        return found

    free = run("us")
    assert same_session_sells(free) > 0, "without T+1 the hourly strategy sells shares it bought that session"
    assert "settlement" not in reconcile(free, app.datasets)["checks"]
    bound = run("cn")
    assert bound["execution"]["settlement"] == "T+1" and bound["execution"]["sell_tax_bps"] == 5
    assert any(row.get("settlement_limit") for row in bound["execution_orders"]), "T+1 held back some sells"
    audit = reconcile(bound, app.datasets)
    assert audit["checks"]["settlement"] and audit["checks"]["per_fill_fees"] and audit["checks"]["execution_charge_model"]
    assert ledger(bound)["reconciliation"]["passed"]
    sells = [fill for fill in bound["orders"] if fill["side"] == "sell"]
    rate = (bound["protocol"]["fee_bps"] + bound["protocol"]["slippage_bps"] + 5) / 10000
    assert all(fill["fee"] == pytest.approx(max(0, fill["quantity"] * fill["price"] * rate)) for fill in sells), "sells pay the tax"


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_share_stamp_duty_is_charged_at_the_rate_in_force_on_each_sells_day(app, engine):
    from raqs.audit import reconcile
    from raqs.contracts import ExecutionSpec
    from raqs.data import simulated_market
    from raqs.trades import ledger

    # A daily market across the 2023-08-28 halving of stamp duty, re-ranked every day so it sells on both sides of it.
    frame, source = simulated_market(seed=29, assets=6, days=100)
    days = sorted(frame["date"].unique())
    shifted = dict(zip(days, (day.strftime("%Y-%m-%d") for day in pd.bdate_range("2023-06-05", periods=len(days)))))
    frame["date"] = frame["date"].map(shifted)
    meta = app.datasets.register(frame, {**source, "seed": 2923})
    dates = meta["dates"]
    protocol = Protocol(
        train_end=dates[9], search_start=dates[10], search_end=dates[79], accept_start=dates[80], accept_end=dates[-1],
        limit_threshold=None, sell_tax="a_share", execution=ExecutionSpec(engine=engine),
    )
    assert dates[10] < "2023-08-28" < dates[79]
    task = create(app, TaskRequest(objective="Stamp duty by date, not gain", dataset=meta["id"], protocol=protocol))
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, Candidate(name="daily", expression="$close/Ref($close,1)-1", top_k=2))["artifact_id"])
    assert receipt["execution"]["sell_tax"] == "a_share" and receipt["execution"]["sell_tax_bps"] == 0
    flat = (protocol.fee_bps + protocol.slippage_bps) / 10000
    sells = [fill for fill in receipt["orders"] if fill["side"] == "sell"]
    before = [fill for fill in sells if fill["date"][:10] < "2023-08-28"]
    after = [fill for fill in sells if fill["date"][:10] >= "2023-08-28"]
    assert before and after, "the strategy sold on both sides of the change"
    assert all(fill["fee"] == pytest.approx(fill["quantity"] * fill["price"] * (flat + 0.0010)) for fill in before), "10 bps before 2023-08-28"
    assert all(fill["fee"] == pytest.approx(fill["quantity"] * fill["price"] * (flat + 0.0005)) for fill in after), "5 bps from 2023-08-28"
    audit = reconcile(receipt, app.datasets)
    assert audit["checks"]["per_fill_fees"] and audit["checks"]["execution_charge_model"]
    assert ledger(receipt)["reconciliation"]["passed"]
    with pytest.raises(ValueError, match="not both"):
        Protocol(search_start=dates[10], search_end=dates[79], accept_start=dates[80], accept_end=dates[-1], sell_tax="a_share", sell_tax_bps=10)


def test_a_session_schedule_can_start_on_another_day_of_its_cycle():
    days = [f"2024-03-0{day}" for day in range(1, 8)]
    every_three = lambda offset: sorted(schedule(days, RebalanceSpec(unit="session", every=3, session_offset=offset), 1, MarketClock()))  # noqa: E731
    assert every_three(0) == ["2024-03-01", "2024-03-04", "2024-03-07"], "offset 0 is the schedule as before"
    assert every_three(1) == ["2024-03-02", "2024-03-05"]
    assert every_three(2) == ["2024-03-03", "2024-03-06"]
    with pytest.raises(ValueError, match="where the cycle starts"):
        RebalanceSpec(unit="session", every=3, session_offset=3)
    # Calendar periods keep the offset as the session inside the period.
    assert schedule(days, RebalanceSpec(unit="week", session_offset=1), 1, MarketClock()) == {"2024-03-02", "2024-03-05"}


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_a_name_with_no_bar_on_a_session_is_not_traded_on_it(app, engine):
    # SSE 50 on Cerebro: SH688041, suspended after 2025-05-23, was sold on 2025-05-29 at its last bar's price and date,
    # outside the day's costs and off its lot. Both engines leave a name with no bar as it is.
    from raqs.audit import reconcile
    from raqs.contracts import ExecutionSpec
    from raqs.data import simulated_market

    frame, source = simulated_market(seed=37, assets=5, days=90)
    days = sorted(frame.date.unique())
    gone = sorted(frame.instrument.unique())[0]
    frame = frame[~((frame.instrument == gone) & (frame.date > days[44]) & (frame.date < days[60]))]
    meta = app.datasets.register(frame, {**source, "seed": 3701})
    dates = meta["dates"]
    protocol = Protocol(train_end=dates[9], search_start=dates[10], search_end=dates[79], accept_start=dates[80], accept_end=dates[-1],
                        limit_threshold=None, trade_unit=1, execution=ExecutionSpec(engine=engine))
    task = create(app, TaskRequest(objective="A gap in one name's bars", dataset=meta["id"], protocol=protocol))
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, Candidate(name="daily", expression="$close/Ref($close,1)-1", top_k=3))["artifact_id"])
    assert receipt["engine"]["name"] == engine
    traded = {(fill["date"], fill["instrument"]) for fill in receipt["orders"]}
    assert not [pair for pair in traded if pair[1] == gone and days[44] < pair[0] < days[60]], "nothing filled on a session the name has no bar"
    assert any(pair[1] == gone for pair in traded), "it trades when it has bars"
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"], {name: value for name, value in audit["checks"].items() if value is False}
