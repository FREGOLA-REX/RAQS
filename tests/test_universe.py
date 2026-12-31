from datetime import datetime, timezone

import pandas as pd
import pytest

from raqs.contracts import Refusal, UniverseSpec, digest
from raqs.universe import close_time, decision_time, normalize_attributes, select, validate_price_availability


def observation(field, value, effective="2022-01-03T00:00:00+08:00", available=None, symbol="SIM0000"):
    return {
        "instrument": symbol,
        "field": field,
        "value": value,
        "effective_at": effective,
        "available_at": available or effective,
    }


def test_daily_clocks_handle_region_and_dst():
    assert close_time("2024-03-08", "us") == datetime(2024, 3, 8, 21, tzinfo=timezone.utc)
    assert close_time("2024-03-11", "us") == datetime(2024, 3, 11, 20, tzinfo=timezone.utc)
    assert close_time("2024-03-11", "cn").hour == 7
    assert decision_time("2024-03-08", "us", "open").hour == 14
    assert decision_time("2024-03-11", "us", "open").hour == 13


def test_open_eligibility_does_not_use_later_close_time_information(app, market):
    frame = app.datasets.frame(market["id"])
    first, second = market["dates"][:2]
    records = normalize_attributes(
        pd.DataFrame(
            [
                observation("member", True),
                observation("member", False, second + "T00:00:00+08:00", second + "T10:00:00+08:00"),
            ]
        )
    )
    spec = UniverseSpec(require_member=True)
    opening = select(frame, records, spec, "cn", "open")
    closing = select(frame, records, spec, "cn")
    assert opening[(opening.date == second) & (opening.instrument == "SIM0000")].eligible.item()
    assert not closing[(closing.date == second) & (closing.instrument == "SIM0000")].eligible.item()


def test_bitemporal_changes_are_known_only_when_effective_and_available(app, market):
    frame = app.datasets.frame(market["id"])
    first, second, third = market["dates"][:3]
    attributes = normalize_attributes(
        pd.DataFrame(
            [
                observation("member", True),
                observation("industry", "OLD"),
                observation("member", False, second + "T00:00:00+08:00", third + "T10:00:00+08:00"),
                observation("industry", "FUTURE", third + "T00:00:00+08:00", first + "T10:00:00+08:00"),
                observation("industry", "CORRECTED", available=second + "T16:00:00+08:00"),
            ]
        )
    )
    pool = select(frame, attributes, UniverseSpec(require_member=True), "cn")
    rows = pool[pool.instrument == "SIM0000"].set_index("date")
    assert rows.loc[first, "industry"] == "OLD"
    assert rows.loc[second, "industry"] == "OLD"
    assert rows.loc[third, "industry"] == "FUTURE"
    assert rows.loc[second, "eligible"]
    assert not rows.loc[third, "eligible"]
    assert rows.loc[third, "reasons"] == ["excluded_member"]
    others = pool[pool.instrument != "SIM0000"]
    assert all("missing_member" in value for value in others.reasons)
    assert rows.loc[third, "attribute_versions"]["member"]["available_at"].startswith(third)


def test_attributes_change_snapshot_identity_and_are_immutable(app, market):
    frame = app.datasets.frame(market["id"])
    original = app.datasets.register(frame, market["source"])
    assert original["id"] == "data-" + digest({"csv": original["sha256"], "source": market["source"]})[:20]
    attrs = pd.DataFrame([observation("member", True)])
    metadata = app.datasets.register(
        frame,
        market["source"],
        attributes=attrs,
        attributes_source={"name": "explicit fixture", "kind": "simulated"},
    )
    assert metadata["id"] != original["id"]
    assert app.datasets.attributes(original["id"]) == []
    path = app.datasets.root / metadata["id"] / "attributes.json"
    path.write_text("[]")
    with pytest.raises(Refusal, match="dataset_changed"):
        app.datasets.attributes(metadata["id"])


@pytest.mark.parametrize(
    "row,code",
    [
        (observation("member", "maybe"), "attribute_type"),
        (observation("market_cap", -1), "attribute_type"),
        (observation("industry", 12), "attribute_type"),
        (observation("member", True, "2022-01-03"), "attribute_time"),
        (observation("open", 12), "attribute_field"),
    ],
)
def test_invalid_attribute_contracts_are_not_guessed(row, code):
    with pytest.raises(Refusal, match=code):
        normalize_attributes(pd.DataFrame([row]))


def test_duplicate_revisions_and_missing_dependencies_are_rejected(app, market):
    row = observation("member", True)
    with pytest.raises(Refusal, match="attribute_duplicate"):
        normalize_attributes(pd.DataFrame([row, row]))
    frame = app.datasets.frame(market["id"])
    with pytest.raises(Refusal, match="universe_fields"):
        select(frame, [], UniverseSpec(exclude_st=True), "cn")
    frame["available_at"] = frame.date + "T16:00:00+08:00"
    with pytest.raises(Refusal, match="signal_availability"):
        validate_price_availability(frame, "cn")


def test_a_data_audit_reads_point_in_time_membership_on_given_sessions_with_members_missing_a_bar(app):
    """94's reading of G2b on r40: asked for membership on each rebalance date, the assistant had no tool for it."""
    from raqs.context import WorkspaceContext
    from raqs.data import simulated_market

    frame, source = simulated_market(91, assets=4, days=30)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    # The fourth stock joins on the tenth session as the first leaves; the second has no bar on the twentieth.
    frame = frame[~((frame.instrument == codes[1]) & (frame.date == dates[19]))].reset_index(drop=True)
    stamp = lambda day: f"{day}T00:00:00+08:00"  # noqa: E731
    attrs = [observation("member", True, stamp(dates[0]), symbol=code) for code in codes[:3]]
    attrs += [observation("member", False, stamp(dates[0]), symbol=codes[3]), observation("member", True, stamp(dates[9]), symbol=codes[3]), observation("member", False, stamp(dates[9]), symbol=codes[0])]
    meta = app.datasets.register(frame, {**source, "mechanism": "A membership change and a missing bar; not an alpha mechanism", "membership_sampling": "as announced"}, attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Membership audit"})
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    found = app.registry.call("data.describe", {"dataset": meta["id"], "dates": [dates[5], dates[12], dates[19]]}, ctx)
    rows = {row["date"]: row for row in found["membership"]}
    assert rows[dates[5]]["members"] == 3 and "joined" not in rows[dates[5]]
    assert (rows[dates[12]]["joined"], rows[dates[12]]["left"]) == ([codes[3]], [codes[0]]), "as known at each session's close"
    assert rows[dates[19]]["missing_bars"] == [codes[1]]
    assert found["membership_sampling"] == "as announced"
    assert found["audit_sampling"]["method"] == "requested_dates_at_or_before"
    assert found["audit_sampling"]["returned_observations"] == 3
    kept = app.store.artifact(found["artifact_id"])
    assert kept["members_by_date"][dates[12]] == sorted([codes[1], codes[2], codes[3]]), "the full lists are evidence"
    every = app.registry.call("data.describe", {"dataset": meta["id"], "start": dates[0], "end": dates[-1], "every": 10}, ctx)
    assert [row["date"] for row in every["membership"]] == [dates[0], dates[10], dates[20]]
    assert every["membership_sampling"] == "as announced", "source collection cadence stays distinct"
    assert every["audit_sampling"] == {"method": "every_n_observed_dates", "every": 10, "start": dates[0], "end": dates[-1], "returned_observations": 3}
    assert app.store.artifact(every["artifact_id"])["audit_sampling"] == every["audit_sampling"]
    with pytest.raises(Refusal, match="before this snapshot's first session"):
        app.registry.call("data.describe", {"dataset": meta["id"], "dates": ["2021-01-04"]}, ctx)


def test_a_data_audit_of_a_window_gives_every_change_break_and_absence_in_one_call(app):
    """C03 (§223): an audit paged membership 60 sessions at a time, the calendar 100 dates a page and coverage 20 names a
    page, 99 reads. One call now gives what those pages held, the same as the per-date reader on every session."""
    from raqs.context import WorkspaceContext
    from raqs.data import simulated_market

    frame, source = simulated_market(92, assets=4, days=40)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    # The 15th session is dropped for everyone (a break in the calendar); the second stock misses the 20th and 22nd.
    frame = frame[(frame.date != dates[14]) & ~((frame.instrument == codes[1]) & frame.date.isin([dates[19], dates[21]]))].reset_index(drop=True)
    kept = [day for day in dates if day != dates[14]]
    stamp = lambda day: f"{day}T00:00:00+08:00"  # noqa: E731
    attrs = [observation("member", True, stamp(dates[0]), symbol=code) for code in codes[:3]]
    attrs += [observation("member", False, stamp(dates[0]), symbol=codes[3]), observation("member", True, stamp(dates[9]), symbol=codes[3]), observation("member", False, stamp(dates[9]), symbol=codes[0])]
    attrs += [observation("member", True, stamp(dates[30]), symbol=codes[0])]
    meta = app.datasets.register(frame, {**source, "mechanism": "Membership changes, a calendar break and missing bars; not an alpha mechanism", "membership_sampling": "as announced"}, attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "Window audit"})
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    audit = app.registry.call("data.describe", {"dataset": meta["id"], "audit": True}, ctx)
    daily = app.registry.call("data.describe", {"dataset": meta["id"], "start": kept[0], "end": kept[-1], "every": 1}, ctx)["membership"]
    assert [change["date"] for change in audit["membership"]["changes"]] == [row["date"] for row in daily[1:] if row["joined"] or row["left"]], "the same changes as reading every session"
    first, second = audit["membership"]["changes"]
    assert (first["joined"], first["left"], second["joined"]) == ([codes[3]], [codes[0]], [codes[0]])
    assert audit["membership"]["at_start"]["members"] == 3 and audit["membership"]["at_end"]["members"] == 4
    assert audit["coverage"]["missing_bars"] == [{"instrument": codes[1], "sessions": 2, "first": dates[19], "last": dates[21]}]
    assert {key: audit["window"][key] for key in ("start", "end", "sessions")} == {"start": kept[0], "end": kept[-1], "sessions": len(kept)}
    # How much history each name has when it enters, as a lookback needs: none before the snapshot's first session, and a
    # joiner's sessions with a bar before the change, which the per-date reader gave one change date at a time.
    before = lambda code, day: frame[(frame.instrument == code) & (frame.date < day)].date.nunique()  # noqa: E731
    assert audit["window"]["bars_before"] == {"fewest": 0, "most": 0}
    assert first["bars_before"] == {"fewest": before(codes[3], first["date"]), "most": before(codes[3], first["date"])} and first["bars_before"]["fewest"] > 0
    assert second["bars_before"]["fewest"] == before(codes[0], second["date"])
    later = app.registry.call("data.describe", {"dataset": meta["id"], "start": dates[25], "end": kept[-1], "audit": True}, ctx)
    held = app.store.artifact(later["artifact_id"])["bars_before"][dates[25]]
    assert held == {code: before(code, dates[25]) for code in codes[1:]} and held[codes[1]] == held[codes[2]] - 2, "the two missing bars count"
    assert later["window"]["bars_before"] == {"fewest": held[codes[1]], "most": held[codes[2]]} and later["bars_before"] == f"{later['artifact_id']}:/bars_before"
    gap = [item for item in audit["calendar"]["breaks"] if item["after"] == dates[13]]
    assert gap and gap[0]["resumes"] == dates[15] and gap[0]["weekdays_without_session"] >= 1, audit["calendar"]["breaks"]
    evidence = app.store.artifact(audit["artifact_id"])
    assert evidence["members_at_changes"][first["date"]] == sorted([codes[1], codes[2], codes[3]]), "the lists at each change are evidence"
    import raqs.capabilities.workspace as workspace

    limit, workspace.MEMBERSHIP_DATES = workspace.MEMBERSHIP_DATES, 10
    try:
        with pytest.raises(Refusal, match="ask for audit"):
            app.registry.call("data.describe", {"dataset": meta["id"], "start": kept[0], "end": kept[-1], "every": 1}, ctx)
    finally:
        workspace.MEMBERSHIP_DATES = limit
    with pytest.raises(Refusal, match="audit_window"):
        app.registry.call("data.describe", {"dataset": meta["id"], "audit": True, "every": 5}, ctx)


def test_an_audit_without_membership_reads_each_name_within_its_own_span(app):
    """A snapshot that is not an index's members: absences count only between a name's own first and last session, and
    a name that starts late or ends early is listed apart."""
    from raqs.context import WorkspaceContext
    from raqs.data import simulated_market

    frame, source = simulated_market(93, assets=3, days=30)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    frame = frame[~((frame.instrument == codes[0]) & (frame.date < dates[10])) & ~((frame.instrument == codes[1]) & (frame.date == dates[5]))].reset_index(drop=True)
    meta = app.datasets.register(frame, {**source, "mechanism": "A late listing and a missing bar; not an alpha mechanism"})
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    audit = app.registry.call("data.describe", {"dataset": meta["id"], "audit": True}, ctx)
    assert "membership" not in audit
    assert audit["coverage"]["missing_bars"] == [{"instrument": codes[1], "sessions": 1, "first": dates[5], "last": dates[5]}], "before its listing is not missing"
    assert audit["coverage"]["short_of_window"] == [{"instrument": codes[0], "first": dates[10], "last": dates[-1]}]
    later = app.registry.call("data.describe", {"dataset": meta["id"], "start": dates[12], "audit": True}, ctx)
    assert later["window"]["bars_before"] == {"fewest": 2, "most": 12}, "the late listing has two sessions behind it; the name missing a bar, eleven"
    assert app.store.artifact(later["artifact_id"])["bars_before"][dates[12]] == {codes[0]: 2, codes[1]: 11, codes[2]: 12}


def test_p0_raqs_02_non_pit_industry_stripped_at_chokepoint_and_hard_blocked_across_consumers(app):
    """P0-RAQS-02 + R-MCA-B1: an immutable legacy snapshot with days[0] current CSRC industry must have industry
    stripped at the single read choke-point (pit_attributes, select, analytical DuckDB) and hard-refused across
    universe, factor neutralization, industry_rank, portfolio constraints, regressions, and attribution."""
    from raqs.analytical import execute_analytical_query
    from raqs.attribution import attribute
    from raqs.contracts import Candidate, PortfolioSpec, Protocol, TaskRequest
    from raqs.data import simulated_market
    from raqs.regressions import diagnose
    from raqs.universe import field_pit_status

    frame, source = simulated_market(101, assets=6, days=45)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    legacy_attrs = []
    for i, code in enumerate(codes):
        legacy_attrs.append(observation("industry", "J66 Banking" if i % 2 == 0 else "C39 Electronics", f"{dates[0]}T00:00:00+08:00", symbol=code))
        legacy_attrs.append(observation("member", True, f"{dates[0]}T00:00:00+08:00", symbol=code))
        legacy_attrs.append(observation("tradable", True, f"{dates[0]}T00:00:00+08:00", symbol=code))
        legacy_attrs.append(observation("st", False, f"{dates[0]}T00:00:00+08:00", symbol=code))
    legacy_source = {
        **source,
        "kind": "public",
        "point_in_time_universe": True,
        "limitations": ["Industry is the current CSRC classification applied to the whole period, not point-in-time"],
    }
    meta = app.datasets.register(
        frame,
        legacy_source,
        attributes=pd.DataFrame(legacy_attrs),
        attributes_source={"name": "legacy-baostock", "kind": "public", "industry_classification": "CSRC (current)"},
    )
    assert field_pit_status(meta, "industry")["pit_eligible"] is False
    assert field_pit_status(meta, "industry")["pit_grade"] == "current_only"
    # 1. Single choke-point strips non-PIT industry from pit_attributes, select, and analytical DuckDB views
    pit_rows = app.datasets.pit_attributes(meta["id"])
    assert not any(r["field"] == "industry" for r in pit_rows)
    pool = select(frame, app.datasets.attributes(meta["id"]), UniverseSpec(require_member=True), "cn", metadata=meta)
    assert "industry" not in pool.columns
    duck = execute_analytical_query(app.store, app.datasets, dataset_id=meta["id"], sql="SELECT COUNT(*) AS n FROM attributes WHERE field = 'industry'")
    assert duck["rows"][0]["n"] == 0
    # 2. Universe industry filtering hard-refused
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        select(frame, app.datasets.attributes(meta["id"]), UniverseSpec(industries=("J66 Banking",)), "cn", metadata=meta)
    # 3. Engine admission blocks industry_rank, neutralize(industry), and industry_max BEFORE consuming runs
    protocol = Protocol(train_end=dates[10], search_start=dates[11], search_end=dates[30], accept_start=dates[31], accept_end=dates[-1])
    req = TaskRequest(objective="PIT guard check", dataset=meta["id"], protocol=protocol, auto_fields=())
    task_id = app.store.create_task(req.model_dump(mode="json"), {})
    for bad_cand in (
        Candidate(name="ind_rank", expression="$close", processing=({"kind": "industry_rank"},)),
        Candidate(name="ind_neut", expression="$close", processing=({"kind": "neutralize", "fields": ["industry"]},)),
        Candidate(name="ind_cap", expression="$close", portfolio=PortfolioSpec(kind="mean_variance", industry_max={"J66 Banking": 0.4})),
    ):
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            app.engine.run(task_id, meta["id"], protocol, bad_cand)
    assert app.store.task(task_id)["experiments"] == 0
    # 4. Factor regression hard-refused on non-PIT industry
    panel = {"panel": [{"date": dates[0], "instrument": codes[0], "label": 0.01, "features": {"f": 1.0}, "attributes": {"industry": "J66 Banking"}, "eligible": True}]}
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        diagnose(panel, {"controls": ["industry"]}, metadata=meta)
    # 5. Attribution omits non-PIT industry and declares blocked status
    receipt = {
        "positions": [{"date": day, "stocks": {codes[0]: {"weight": 0.5}, codes[1]: {"weight": 0.5}}} for day in dates[:15]],
        "daily": [{"date": day, "account": 100.0 + i, "return": 0.01, "cost": 0.0} for i, day in enumerate(dates[:15])],
    }
    attr = attribute(receipt, frame, pool, metadata=meta)
    assert attr is not None and attr["industries"] is None and attr["industry_attribution_status"] == "blocked_non_pit_industry"


def test_p0_raqs_03_tradable_at_open_has_no_eod_zero_volume_lookahead(app):
    """P0-RAQS-03: market_data.py must stamp 00:00:00 tradable strictly from exchange pre-open tradestatus,
    never leaking 15:00 close zero-volume into the 09:30 opening pool."""
    from raqs.market_data import fetch_market

    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-19")]

    class ZeroVolNotSuspendedSource:
        version = "test"
        def __enter__(self): return self
        def __exit__(self, *_): return None
        def trade_days(self, start, end): return [d for d in days if start <= d <= end]
        def members(self, index, day): return {"SH600001"}
        def industries(self): return {"SH600001": "J66 Banking"}
        def adjust_factors(self, name, start, end): return [[days[0], 1.0]]
        def daily(self, name, start, end):
            rows = []
            for d in self.trade_days(start, end):
                # Day 3: tradestatus="1" (not pre-open suspended) yet EOD volume=0; Day 5: truly suspended (tradestatus="0").
                eod_zero = d == days[3]
                suspended = d == days[5]
                rows.append({
                    "date": d, "code": name, "open": "10.0", "high": "10.1", "low": "9.9", "close": "10.0",
                    "volume": "0" if (eod_zero or suspended) else "100000",
                    "amount": "0" if (eod_zero or suspended) else "1000000",
                    "turn": "" if (eod_zero or suspended) else "0.5",
                    "tradestatus": "0" if suspended else "1",
                    "isST": "0",
                })
            return pd.DataFrame(rows)

    def fallback(name, start, end):
        return pd.DataFrame({"date": days, "open": 10.0, "high": 10.1, "low": 9.9, "close": 10.0, "volume": 1e5})

    frame, source, attributes, attr_source = fetch_market(days[0], days[-1], symbols=["SH600001"], client=ZeroVolNotSuspendedSource, fallback=fallback, fallback_factors=lambda _: [[days[0], 1.0]])
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)
    opening = select(app.datasets.frame(meta["id"]), app.datasets.pit_attributes(meta["id"]), UniverseSpec(require_tradable=True), "cn", boundary="open", metadata=meta)
    by_day = opening.set_index("date")["eligible"]
    assert bool(by_day.loc[days[3]]) is True, "tradestatus=1 with EOD zero volume must NOT leak as untradable at 09:30 open"
    assert bool(by_day.loc[days[5]]) is False, "pre-open exchange suspension (tradestatus=0) remains untradable at 09:30 open"


def test_r_mca_b2_equal_weight_returns_uses_prior_close_eligibility_and_preserves_suspended_denominator():
    """R-MCA-B2 + Quant binding check: close[t]/close[t-1]-1 uses eligible[t-1] (zero same-day look-ahead),
    and a stock eligible on t-1 that is suspended (missing bar) on t stays in the denominator at 0% return."""
    from raqs.universe import equal_weight_returns

    # Day 0: A (10) & B (10) eligible; C (10) ineligible.
    # Day 1: A suspended (missing bar!); B rises +10% (11); C becomes eligible and doubles +100% (20).
    # Day 2: A resumes at 10 (0% from carried 10), B stays 11 (0%), C rises +10% (22).
    frame = pd.DataFrame([
        {"date": "2024-01-02", "instrument": "A", "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0, "volume": 1000},
        {"date": "2024-01-02", "instrument": "B", "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0, "volume": 1000},
        {"date": "2024-01-02", "instrument": "C", "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0, "volume": 1000},
        {"date": "2024-01-03", "instrument": "B", "open": 11.0, "high": 11.0, "low": 11.0, "close": 11.0, "volume": 1000},
        {"date": "2024-01-03", "instrument": "C", "open": 20.0, "high": 20.0, "low": 20.0, "close": 20.0, "volume": 1000},
        {"date": "2024-01-04", "instrument": "A", "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0, "volume": 1000},
        {"date": "2024-01-04", "instrument": "B", "open": 11.0, "high": 11.0, "low": 11.0, "close": 11.0, "volume": 1000},
        {"date": "2024-01-04", "instrument": "C", "open": 22.0, "high": 22.0, "low": 22.0, "close": 22.0, "volume": 1000},
    ])
    pool = pd.DataFrame([
        {"date": "2024-01-02", "instrument": "A", "eligible": True},
        {"date": "2024-01-02", "instrument": "B", "eligible": True},
        {"date": "2024-01-02", "instrument": "C", "eligible": False},
        {"date": "2024-01-03", "instrument": "B", "eligible": True},
        {"date": "2024-01-03", "instrument": "C", "eligible": True},
        {"date": "2024-01-04", "instrument": "A", "eligible": True},
        {"date": "2024-01-04", "instrument": "B", "eligible": True},
        {"date": "2024-01-04", "instrument": "C", "eligible": True},
    ])
    bench = equal_weight_returns(frame, pool)
    assert bench.loc["2024-01-02"] == pytest.approx(0.0)
    # Day 1 held {A, B} from Day 0 close: A=0.0 (carried), B=+0.10 -> +0.05 (C excluded until Day 2; A stays in denominator!)
    assert bench.loc["2024-01-03"] == pytest.approx(0.05)
    # Day 1 close: A has no bar so it stays locked (0.50 of 1.05 NAV); free capital (0.55) splits equally into {B, C} (0.275 each).
    # Day 2: A resumes at 10 (0.50), B stays 11 (0.275), C rises +10% (0.3025) -> NAV 1.0775 -> +0.0275 / 1.05!
    assert bench.loc["2024-01-04"] == pytest.approx(0.0275 / 1.05)
    # Resumption-gap check: if suspended A resumes down -50% at 5.0 on Day 2, locked shares MUST realize the loss (-0.2225 / 1.05).
    crash_frame = frame.copy()
    crash_frame.loc[(crash_frame.date == "2024-01-04") & (crash_frame.instrument == "A"), ["open", "high", "low", "close"]] = 5.0
    crash_bench = equal_weight_returns(crash_frame, pool)
    assert crash_bench.loc["2024-01-04"] == pytest.approx((0.25 + 0.275 + 0.3025 - 1.05) / 1.05)


def test_p0_raqs_04_tighter_portfolio_enforces_all_five_benchmark_limits():
    """P0-RAQS-04: tighter_portfolio must block dropping or relaxing any of the 5 BENCHMARK_LIMITS."""
    from raqs.contracts import PortfolioConstraints
    from raqs.research import tighter_portfolio

    base = PortfolioConstraints(
        max_tracking_error=0.06,
        beta_min=0.85,
        beta_max=1.15,
        active_industry_max=0.05,
        active_size_max=0.30,
    )
    # Tightening all 5 succeeds
    tighter = PortfolioConstraints(
        max_tracking_error=0.05,
        beta_min=0.90,
        beta_max=1.10,
        active_industry_max=0.04,
        active_size_max=0.25,
    )
    tighter_portfolio(base, tighter)
    # Dropping or relaxing ANY single benchmark limit must fail closed
    for field, relaxed_values in (
        ("max_tracking_error", (None, 0.08)),
        ("beta_min", (None, 0.70)),
        ("beta_max", (None, 1.30)),
        ("active_industry_max", (None, 0.08)),
        ("active_size_max", (None, 0.50)),
    ):
        for bad_val in relaxed_values:
            proposed = PortfolioConstraints(**{**base.model_dump(), field: bad_val})
            with pytest.raises(Refusal, match="research_definition_boundary"):
                tighter_portfolio(base, proposed)


def test_analytical_study_cutoff_respects_dataset_region(app):
    """P1-RAQS-05: _study_cutoff must use the dataset/protocol region rather than hardcoding 'cn'."""
    from raqs.analytical import _study_cutoff
    from raqs.data import simulated_market

    frame, source = simulated_market(105, assets=2, days=10)
    us_meta = app.datasets.register(frame, {**source, "region": "us"})
    cutoff_utc, _ = _study_cutoff(app.datasets, us_meta["id"], "2024-03-08")
    assert cutoff_utc.startswith("2024-03-08T21:00:00"), f"Expected US Eastern winter close 21:00 UTC, got {cutoff_utc}"
    us_clock_meta = app.datasets.register(frame, {**source, "region": "us", "clock": {"timeframe": "day", "timezone": "America/New_York", "sessions": ["09:30-16:00"]}})
    cutoff_clock, _ = _study_cutoff(app.datasets, us_clock_meta["id"], "2024-03-08")
    assert cutoff_clock.startswith("2024-03-08T21:00:00"), f"Expected US Eastern explicit close 21:00 UTC, got {cutoff_clock}"
    cutoff_cn, _ = _study_cutoff(app.datasets, us_meta["id"], "2024-03-08", region="cn")
    assert cutoff_cn.startswith("2024-03-08T07:00:00"), f"Expected CN close 07:00 UTC, got {cutoff_cn}"


def test_ra_v2_06a_field_pit_status_fail_closed_when_pit_grade_omits_pit_eligible(app):
    """RA-V2-06(a) (Q-RAQS-BA-05): declaring pit_grade='current_only' without pit_eligible must fail closed even on simulated snapshots."""
    from raqs.contracts import Candidate, Protocol, UniverseSpec
    from raqs.data import simulated_research_market
    from raqs.universe import check_pit_requirements, field_pit_status

    frame, source, attributes, attr_source = simulated_research_market(seed=206, assets=6, days=30)
    ds = app.datasets.register(
        frame,
        source,
        attributes=attributes,
        attributes_source={
            **attr_source,
            "field_provenance": {
                "industry": {"pit_grade": "current_only"},
            },
        },
    )
    meta = app.datasets.metadata(ds["id"])
    status = field_pit_status(meta, "industry")
    assert status["pit_eligible"] is False
    assert status["pit_grade"] == "current_only"
    assert all(row["field"] != "industry" for row in app.datasets.pit_attributes(ds["id"]))
    dates = meta["dates"]
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        check_pit_requirements(
            meta,
            protocol=Protocol(
                train_end=dates[5],
                search_start=dates[6],
                search_end=dates[18],
                accept_start=dates[19],
                accept_end=dates[-1],
                universe=UniverseSpec(industries=("Tech",)),
            ),
            candidate=Candidate(name="ind-check", expression="$close/Ref($close,2)-1"),
        )


def test_ra_v2_07b_audit_non_pit_industry_http_and_cli_e2e(app, capsys):
    """RA-V2-07(b) (RA-ARCH-B3): audit_non_pit_industry_usage is wired end-to-end into HTTP /v1/audit/non-pit-industry and CLI."""
    import json

    from fastapi.testclient import TestClient

    from raqs import cli
    from raqs.data import simulated_research_market
    from raqs.service import create_service

    frame, source, attributes, attr_source = simulated_research_market(seed=207, assets=6, days=30)
    ds = app.datasets.register(
        frame,
        {**source, "kind": "public"},
        attributes=attributes,
        attributes_source={
            **attr_source,
            "kind": "public",
            "industry_classification": "CSRC (current, descriptive only)",
            "field_provenance": {"industry": {"pit_grade": "current_only", "pit_eligible": False}},
        },
    )
    # Seed a legacy run row that consumed industry_rank on this non-PIT dataset
    legacy_protocol = {"universe": {"industries": ["Tech"]}}
    legacy_candidate = {"processing": [{"kind": "industry_rank"}]}
    with app.store.transaction():
        app.store.db.execute(
            "INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,purpose,status,created) VALUES(?,?,?,?,?,?,?,?,?)",
            (
                "run-legacy-nonpit",
                "study-legacy",
                json.dumps(legacy_candidate),
                json.dumps(legacy_protocol),
                ds["id"],
                "search",
                "backtest",
                "completed",
                1700000000.0,
            ),
        )

    with TestClient(create_service(app.store.root, app.settings)) as client:
        res = client.get("/v1/audit/non-pit-industry")
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["total_runs"] == 1
        assert body["verified_runs"] == 1
        assert body["clean_runs"] == 0
        assert body["completed_affected_count"] == 1
        assert body["incomplete_configured_count"] == 0
        assert body["unverifiable_count"] == 0
        assert body["complete_coverage"] is True
        assert body["count"] == 1
        assert body["affected_runs"][0]["run_id"] == "run-legacy-nonpit"
        assert body["affected_runs"][0]["classification"] == "completed_affected"
        assert body["affected_runs"][0]["dataset"] == ds["id"]
        assert set(body["affected_runs"][0]["usages"]) == {"candidate.processing.industry_rank", "universe.industries"}

    cli.main(["--root", str(app.store.root), "audit-non-pit-industry"])
    cli_out = json.loads(capsys.readouterr().out)
    assert cli_out == body


def test_r2_i_audit_non_pit_industry_report_denominators_unverifiable_and_status_split(app, capsys, monkeypatch):
    """R2-I: audit_non_pit_industry_report discloses unverifiable blind spots (missing/denied) and separates completed vs incomplete configured runs identically across HTTP and CLI."""
    import json

    from fastapi.testclient import TestClient

    from raqs import cli
    from raqs.data import simulated_research_market
    from raqs.service import create_service
    from raqs.universe import audit_non_pit_industry_report

    frame, source, attributes, attr_source = simulated_research_market(seed=208, assets=6, days=30)
    bad = app.datasets.register(
        frame,
        {**source, "kind": "public"},
        attributes=attributes,
        attributes_source={
            **attr_source,
            "kind": "public",
            "industry_classification": "CSRC (current, descriptive only)",
            "field_provenance": {"industry": {"pit_grade": "current_only", "pit_eligible": False}},
        },
    )
    good = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)

    def seed(run_id: str, ds_id: str | None, status: str) -> None:
        with app.store.transaction():
            app.store.db.execute(
                "INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,purpose,status,created) VALUES(?,?,?,?,?,?,?,?,?)",
                (
                    run_id,
                    "legacy-task",
                    json.dumps({"processing": [{"kind": "industry_rank"}]}),
                    json.dumps({"universe": {"industries": ["Tech"]}}),
                    ds_id or "",
                    "train",
                    "research",
                    status,
                    1700000000.0,
                ),
            )

    # 1. Clean completed run only -> complete_coverage=True, 0 affected, 0 unverifiable
    seed("run-clean-pit", good["id"], "completed")
    r1 = audit_non_pit_industry_report(app.store, app.datasets)
    assert r1["total_runs"] == 1
    assert r1["verified_runs"] == 1
    assert r1["clean_runs"] == 1
    assert r1["completed_affected_count"] == 0
    assert r1["incomplete_configured_count"] == 0
    assert r1["unverifiable_count"] == 0
    assert r1["complete_coverage"] is True

    # 2. Add missing-snapshot run -> MUST report unverifiable_count=1 and complete_coverage=False (never indistinguishable from clean!)
    seed("run-missing-ds", "data-archived-missing", "completed")
    # 3. Add failed, running, and completed non-PIT configured runs
    seed("run-nonpit-failed", bad["id"], "failed")
    seed("run-nonpit-running", bad["id"], "running")
    seed("run-nonpit-completed", bad["id"], "completed")

    with TestClient(create_service(app.store.root, app.settings)) as client:
        res = client.get("/v1/audit/non-pit-industry")
        assert res.status_code == 200, res.text
        http_body = res.json()

    cli.main(["--root", str(app.store.root), "audit-non-pit-industry"])
    cli_body = json.loads(capsys.readouterr().out)
    assert http_body == cli_body

    assert http_body["total_runs"] == 5
    assert http_body["verified_runs"] == 4
    assert http_body["clean_runs"] == 1
    assert http_body["completed_affected_count"] == 1
    assert [r["run_id"] for r in http_body["completed_affected"]] == ["run-nonpit-completed"]
    assert http_body["incomplete_configured_count"] == 2
    assert {r["run_id"] for r in http_body["incomplete_configured"]} == {"run-nonpit-failed", "run-nonpit-running"}
    assert http_body["unverifiable_count"] == 1
    assert http_body["complete_coverage"] is False
    assert http_body["unverifiable_runs"][0]["run_id"] == "run-missing-ds"
    assert http_body["unverifiable_runs"][0]["reason"]
    assert http_body["verified_runs"] + http_body["unverifiable_count"] == http_body["total_runs"]
    assert (
        http_body["clean_runs"] + http_body["completed_affected_count"] + http_body["incomplete_configured_count"]
        == http_body["verified_runs"]
    )

    # 4. PermissionError on metadata lookup also surfaces cleanly in unverifiable_runs with reason="permission_denied"
    orig_metadata = app.datasets.metadata

    def deny_good(ds_id: str):
        if ds_id == good["id"]:
            raise PermissionError("access denied to snapshot")
        return orig_metadata(ds_id)

    monkeypatch.setattr(app.datasets, "metadata", deny_good)
    denied_report = audit_non_pit_industry_report(app.store, app.datasets)
    assert denied_report["unverifiable_count"] == 2
    assert denied_report["complete_coverage"] is False
    by_id = {item["run_id"]: item for item in denied_report["unverifiable_runs"]}
    assert by_id["run-clean-pit"]["reason"] == "permission_denied"

    # 5. Malformed top-level AND nested historical run specs (universe=str, processing=[str], portfolio=str)
    #    must be isolated per-row as unverifiable (never 500 HTTP / AttributeError CLI), preserving denominator conservation.
    monkeypatch.setattr(app.datasets, "metadata", orig_metadata)
    seed("run-legacy-shape", bad["id"], "completed")
    malformed_cases = [
        ("numeric", 12, {}),
        ("obsolete-universe", {"universe": "bluechips"}, {}),
        ("legacy-proc", {}, {"processing": ["industry_rank"]}),
        ("legacy-portfolio", {}, {"portfolio": "top5"}),
    ]
    with TestClient(create_service(app.store.root, app.settings), raise_server_exceptions=False) as client:
        for label, proto_val, cand_val in malformed_cases:
            with app.store.transaction():
                app.store.db.execute(
                    "UPDATE runs SET protocol=?, candidate=? WHERE id='run-legacy-shape'",
                    (json.dumps(proto_val), json.dumps(cand_val)),
                )
            res = client.get("/v1/audit/non-pit-industry")
            assert res.status_code == 200, (label, res.text)
            body = res.json()
            cli.main(["--root", str(app.store.root), "audit-non-pit-industry"])
            cli_out = json.loads(capsys.readouterr().out)
            assert cli_out == body, label
            assert body["total_runs"] == 6, label
            assert body["verified_runs"] == 4, label
            assert body["unverifiable_count"] == 2, label
            assert body["complete_coverage"] is False, label
            assert body["verified_runs"] + body["unverifiable_count"] == body["total_runs"], label
            unver_by_id = {item["run_id"]: item for item in body["unverifiable_runs"]}
            assert unver_by_id["run-legacy-shape"]["reason"] == "malformed_run_spec", label

        # Restoring valid structure recovers the row cleanly into completed_affected.
        with app.store.transaction():
            app.store.db.execute(
                "UPDATE runs SET protocol=?, candidate=? WHERE id='run-legacy-shape'",
                (json.dumps({}), json.dumps({"processing": [{"kind": "industry_rank"}]})),
            )
        restored = client.get("/v1/audit/non-pit-industry")
        assert restored.status_code == 200
        restored_body = restored.json()
        assert restored_body["total_runs"] == 6
        assert restored_body["verified_runs"] == 5
        assert restored_body["completed_affected_count"] == 2
        assert restored_body["unverifiable_count"] == 1

    # 6. MCA-RA-P1-3: corrupt manifest.json (truncated JSON, non-dict, missing sha256/source, bad attributes),
    #    unreadable manifest (PermissionError -> dataset_unreadable), and malformed meta returned to field_pit_status
    #    must each isolate per-row into unverifiable_runs with HTTP 200 & identical CLI output (zero HTTP 500 / crashes).
    corrupt_ds_id = "data-" + ("c" * 20)
    corrupt_dir = app.datasets.root / corrupt_ds_id
    corrupt_dir.mkdir(parents=True, exist_ok=True)
    seed("run-corrupt-manifest", corrupt_ds_id, "completed")
    corrupt_payloads = [
        ("truncated", "{broken json"),
        ("non-dict", "12345"),
        ("missing-sha", json.dumps({"source": {"kind": "public"}})),
        ("bad-attrs", json.dumps({"sha256": "abc", "source": {"kind": "public"}, "attributes": "not-a-dict"})),
    ]
    with TestClient(create_service(app.store.root, app.settings), raise_server_exceptions=False) as client:
        for label, payload in corrupt_payloads:
            (corrupt_dir / "manifest.json").write_text(payload)
            res = client.get("/v1/audit/non-pit-industry")
            assert res.status_code == 200, (label, res.text)
            body = res.json()
            cli.main(["--root", str(app.store.root), "audit-non-pit-industry"])
            assert json.loads(capsys.readouterr().out) == body, label
            assert body["total_runs"] == 7, label
            assert body["verified_runs"] == 5, label
            assert body["unverifiable_count"] == 2, label
            assert body["verified_runs"] + body["unverifiable_count"] == body["total_runs"], label
            unver = {item["run_id"]: item for item in body["unverifiable_runs"]}
            assert unver["run-corrupt-manifest"]["reason"] == "dataset_manifest_corrupt", label

        # PermissionError on reading manifest.json must report dataset_unreadable (not dataset_missing)
        manifest_file = corrupt_dir / "manifest.json"
        manifest_file.write_text("{}")
        manifest_file.chmod(0o000)
        try:
            perm_res = client.get("/v1/audit/non-pit-industry")
            assert perm_res.status_code == 200, perm_res.text
            perm_body = perm_res.json()
            unver_perm = {item["run_id"]: item for item in perm_body["unverifiable_runs"]}
            assert unver_perm["run-corrupt-manifest"]["reason"] == "dataset_unreadable"
        finally:
            manifest_file.chmod(0o644)

    # Also verify audit_non_pit_industry_report isolates malformed meta returned directly to field_pit_status
    def return_broken_meta(ds_id: str):
        if ds_id == corrupt_ds_id:
            return {"source": "not-a-dict"}
        return orig_metadata(ds_id)

    monkeypatch.setattr(app.datasets, "metadata", return_broken_meta)
    broken_report = audit_non_pit_industry_report(app.store, app.datasets)
    assert broken_report["total_runs"] == 7
    assert broken_report["verified_runs"] == 5
    assert broken_report["unverifiable_count"] == 2
    assert {item["run_id"]: item for item in broken_report["unverifiable_runs"]}["run-corrupt-manifest"]["reason"] == "malformed_dataset_manifest"


def test_ra_v3_02_strict_pit_declaration_boolean_and_conflict_fail_closed(app):
    """RA-V3-02: strict boolean pit_eligible, fail-closed on conflicting provenance/prose, and no free-text positive auth."""
    from raqs.contracts import Candidate, Protocol, UniverseSpec
    from raqs.data import simulated_research_market
    from raqs.universe import check_pit_requirements, field_pit_status

    frame, source, attributes, attr_source = simulated_research_market(seed=302, assets=6, days=30)

    base_attr_source = {k: v for k, v in attr_source.items() if k != "field_provenance"}

    def register_case(name: str, src_extra: dict, attr_extra: dict):
        return app.datasets.register(
            frame,
            {**source, "kind": "public", "name": name, **src_extra},
            attributes=attributes,
            attributes_source={**base_attr_source, "kind": "public", "name": name, **attr_extra},
        )

    # 1. Negated prose ("not point-in-time") must NEVER authenticate as PIT
    negated = register_case(
        "negated",
        {},
        {"industry_classification": "CSRC not point-in-time classification"},
    )
    st_neg = field_pit_status(app.datasets.metadata(negated["id"]), "industry")
    assert st_neg["pit_eligible"] is False and st_neg["pit_grade"] == "current_only"

    # 2. String "false" for pit_eligible must fail closed as invalid_declaration (never truthy!)
    str_false = register_case(
        "str-false",
        {},
        {"field_provenance": {"industry": {"pit_eligible": "false", "pit_grade": "pit_verified"}}},
    )
    st_str = field_pit_status(app.datasets.metadata(str_false["id"]), "industry")
    assert st_str["pit_eligible"] is False and st_str["pit_grade"] == "invalid_declaration"

    # 3. Contradictory declaration (pit_eligible=True with current_only / descriptive_only=True / current prose) fails closed
    conflict = register_case(
        "conflict",
        {"limitations": ["Industry is current CSRC, not point-in-time"]},
        {
            "industry_classification": "CSRC (current)",
            "field_provenance": {
                "industry": {"pit_eligible": True, "pit_grade": "current_only", "descriptive_only": True},
            },
        },
    )
    st_conf = field_pit_status(app.datasets.metadata(conflict["id"]), "industry")
    assert st_conf["pit_eligible"] is False and st_conf["pit_grade"] in {"current_only", "invalid_declaration"}

    # 4. Positive free-text "point-in-time" alone without structured pit_verified declaration fails closed
    prose_only = register_case(
        "prose-only",
        {},
        {"industry_classification": "Claimed point-in-time without structured metadata"},
    )
    st_prose = field_pit_status(app.datasets.metadata(prose_only["id"]), "industry")
    assert st_prose["pit_eligible"] is False

    # 5. Undeclared public dataset fails closed
    undeclared = register_case("undeclared", {}, {})
    st_und = field_pit_status(app.datasets.metadata(undeclared["id"]), "industry")
    assert st_und["pit_eligible"] is False and st_und["pit_grade"] == "unverified"

    # Every non-eligible case is refused at check_pit_requirements and stripped from pit_attributes
    for ds in (negated, str_false, conflict, prose_only, undeclared):
        meta = app.datasets.metadata(ds["id"])
        assert all(row["field"] != "industry" for row in app.datasets.pit_attributes(ds["id"]))
        dates = meta["dates"]
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            check_pit_requirements(
                meta,
                protocol=Protocol(
                    train_end=dates[5],
                    search_start=dates[6],
                    search_end=dates[18],
                    accept_start=dates[19],
                    accept_end=dates[-1],
                    universe=UniverseSpec(industries=("Tech",)),
                ),
                candidate=Candidate(name="pit-strict", expression="$close/Ref($close,2)-1"),
            )

    # 6. Clean structured pit_verified declaration passes
    valid = register_case(
        "valid-pit",
        {"limitations": []},
        {
            "industry_classification": "Exchange historical revisions",
            "field_provenance": {
                "industry": {"pit_eligible": True, "pit_grade": "pit_verified", "descriptive_only": False},
            },
        },
    )
    valid_meta = app.datasets.metadata(valid["id"])
    st_valid = field_pit_status(valid_meta, "industry")
    assert st_valid["pit_eligible"] is True and st_valid["pit_grade"] == "pit_verified"
    assert any(row["field"] == "industry" for row in app.datasets.pit_attributes(valid["id"]))
    dates = valid_meta["dates"]
    check_pit_requirements(
        valid_meta,
        protocol=Protocol(
            train_end=dates[5],
            search_start=dates[6],
            search_end=dates[18],
            accept_start=dates[19],
            accept_end=dates[-1],
            universe=UniverseSpec(industries=("Tech",)),
        ),
        candidate=Candidate(name="pit-valid", expression="$close/Ref($close,2)-1"),
    )


def test_ra_v3_r2m_r2s_strict_point_in_time_universe_and_attribute_source_isolation(app):
    """R2-M (P0) & R2-S (P1): strict boolean source.point_in_time_universe (no bool('false')->True, legacy fail-closed)
    and price source='simulated' never vouches for private attribute sources or malformed field_provenance."""
    from raqs.contracts import Protocol, TaskRequest, UniverseSpec, market_conventions
    from raqs.research import measurement
    from raqs.universe import field_pit_status, point_in_time_universe_enabled

    frame = pd.DataFrame([dict(date="2024-01-02", instrument="SH600001", open=10.0, high=11.0, low=9.0, close=10.0, volume=1000.0)])
    ts = "2024-01-02T00:00:00+08:00"
    member_attrs = pd.DataFrame([dict(instrument="SH600001", field="member", value=False, effective_at=ts, available_at=ts)])
    member_src = dict(kind="private", name="PIT member", field_provenance={"member": {"pit_grade": "pit_verified", "pit_eligible": True}})

    # R2-M: invalid non-boolean point_in_time_universe values MUST be refused at registration
    for bad in ("false", "true", 1, 0, ["true"]):
        with pytest.raises(Refusal, match="dataset_contract"):
            app.datasets.register(
                frame,
                dict(kind="private", name=f"bad-{bad}", point_in_time_universe=bad),
                attributes=member_attrs,
                attributes_source=member_src,
            )

    # R2-M: valid False / None / omitted do NOT enable automatic require_member; valid True DOES
    for val, expected in ((False, False), (None, False), (True, True)):
        meta = app.datasets.register(
            frame,
            dict(kind="private", name=f"ok-{val}", point_in_time_universe=val),
            attributes=member_attrs,
            attributes_source=member_src,
        )
        stored = app.datasets.metadata(meta["id"])
        assert stored["quality"]["point_in_time_universe"] is expected
        conv = market_conventions(stored, {})
        chosen = UniverseSpec(**conv.get("universe", {}))
        assert chosen.require_member is expected
        sel = select(app.datasets.frame(meta["id"]), app.datasets.pit_attributes(meta["id"]), chosen, "cn", metadata=stored)
        assert bool(sel.iloc[0]["eligible"]) is (not expected)

    # R2-M legacy dirty manifest fail-closed: unvalidated string "false" on disk never activates conventions or disclosure
    dirty_meta = {
        "instruments": ["SH600001"],
        "source": {"kind": "private", "point_in_time_universe": "false"},
        "quality": {"point_in_time_universe": True},
    }
    assert point_in_time_universe_enabled(dirty_meta) is False
    assert market_conventions(dirty_meta, {}).get("universe") is None
    req = TaskRequest(
        objective="PIT disclosure test",
        dataset="data-dummy",
        protocol=Protocol(train_end="2024-01-02", search_start="2024-01-03", search_end="2024-01-10", accept_start="2024-01-11", accept_end="2024-01-20"),
    )
    assert "membership" not in measurement(req, dirty_meta["source"])

    # R2-S: simulated price source NEVER vouches for private industry attributes or malformed field_provenance
    ind_attrs = pd.DataFrame([dict(instrument="SH600001", field="industry", value="Finance", effective_at=ts, available_at=ts)])
    mixed = app.datasets.register(
        frame,
        dict(kind="simulated", name="Sim prices"),
        attributes=ind_attrs,
        attributes_source=dict(kind="private", name="Private attrs without provenance"),
    )
    st_mixed = field_pit_status(mixed, "industry")
    assert st_mixed["pit_eligible"] is False and st_mixed["pit_grade"] == "unverified"
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        select(app.datasets.frame(mixed["id"]), app.datasets.pit_attributes(mixed["id"]), UniverseSpec(industries=("Finance",)), "cn", metadata=mixed)

    malformed = app.datasets.register(
        frame,
        dict(kind="simulated", name="Sim prices malformed"),
        attributes=ind_attrs,
        attributes_source=dict(kind="private", name="Malformed fp", field_provenance={"industry": "current_only"}),
    )
    st_mal = field_pit_status(malformed, "industry")
    assert st_mal["pit_eligible"] is False and st_mal["pit_grade"] == "invalid_declaration"

    # Both simulated price + simulated attributes remain pit_verified
    both_sim = app.datasets.register(
        frame,
        dict(kind="simulated", name="Sim prices ok"),
        attributes=ind_attrs,
        attributes_source=dict(kind="simulated", name="Sim attrs ok"),
    )
    st_both = field_pit_status(both_sim, "industry")
    assert st_both["pit_eligible"] is True and st_both["pit_grade"] == "pit_verified"
    sel_sim = select(app.datasets.frame(both_sim["id"]), app.datasets.pit_attributes(both_sim["id"]), UniverseSpec(industries=("Finance",)), "cn", metadata=both_sim)
    assert bool(sel_sim.iloc[0]["eligible"]) is True


def test_cx_ra_16_membership_sampling_authority_and_disclosure_consistency(app):
    """CX-RA-16: field authority layer preserves declared vs undeclared membership sampling without guessing
    monthly_first_trading_day from substrings, stays consistent across manifest/data.describe/draft/brief/report,
    and reads legacy manifests truthfully without mutating immutable files on disk."""
    import json

    from raqs.context import WorkspaceContext
    from raqs.contracts import Protocol, TaskRequest
    from raqs.data import simulated_market
    from raqs.research import measurement
    from raqs.universe import field_pit_status, membership_sampling_fact

    frame, base_src = simulated_market(91, assets=4, days=100)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())

    def make_records(switch_idx: int):
        def row(code, day_idx, value):
            t = f"{dates[day_idx]}T00:00:00+08:00"
            return dict(instrument=code, field="member", value=value, effective_at=t, available_at=t)

        return pd.DataFrame(
            [row(code, 0, i < 3) for i, code in enumerate(codes)]
            + [row(codes[3], switch_idx, True), row(codes[0], switch_idx, False)]
        )

    monthly_idx = next(i for i, d in enumerate(dates) if d[:7] != dates[0][:7])
    cases = [
        ("as announced", 9, "pit_verified", "as_announced", "recorded as announced"),
        ("first trading day of each month", monthly_idx, "sampled_periodic", "monthly_first_trading_day", "sampled on the first trading day of each month"),
        (None, 9, "pit_verified", None, "source membership sampling cadence not declared"),
        ("last trading day of each month", 20, "sampled_periodic", "monthly_last_trading_day", "sampled on the last trading day of each month"),
        ("quarterly rebalance dates", 20, "sampled_periodic", "declared_custom", "source sampling declared as quarterly rebalance dates"),
    ]
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    runtime = {"kind": "contract_test", "version": "1"}

    for declared, switch_idx, expected_grade, expected_cadence, expected_phrase in cases:
        src = {**base_src, "mechanism": f"CX-RA-16 case {declared}"}
        if declared is not None:
            src["membership_sampling"] = declared
        meta = app.datasets.register(
            frame,
            src,
            attributes=make_records(switch_idx),
            attributes_source={"kind": "simulated", "name": f"Membership audit {declared}"},
        )
        pit = field_pit_status(meta, "member")
        assert pit["pit_eligible"] is True and pit["pit_grade"] == expected_grade
        assert pit.get("cadence") == expected_cadence
        assert pit["sampling_status"] == ("declared" if declared is not None else "undeclared")

        ds = dates[switch_idx - 1 : switch_idx + 1]
        described = app.registry.call("data.describe", {"dataset": meta["id"], "dates": ds}, ctx)
        assert described.get("membership_sampling") == declared
        assert described["membership_sampling_fact"]["disclosure"] == expected_phrase
        audited = app.registry.call("data.describe", {"dataset": meta["id"], "audit": True}, ctx)
        assert audited["membership"]["membership_sampling_fact"]["disclosure"] == expected_phrase

        req = TaskRequest(
            dataset=meta["id"],
            objective="Verify authoritative membership sampling disclosure.",
            protocol=Protocol(
                train_end=dates[29],
                search_start=dates[30],
                search_end=dates[69],
                accept_start=dates[70],
                accept_end=dates[-1],
                universe=UniverseSpec(require_member=True),
            ),
        )
        sid = app.create(req, runtime=runtime)
        app.studies.begin(sid, runtime)
        brief = app.studies.brief(sid)
        report = app.studies.report(sid)
        assert expected_phrase in brief["measurement"]["membership"]
        assert brief["measurement"]["membership"] == report["setup"]["semantics"]["membership"]
        if expected_cadence != "monthly_first_trading_day":
            assert "first trading day of each month" not in brief["measurement"]["membership"]
            assert "first trading day of each month" not in report["setup"]["semantics"]["membership"]
        selected = select(app.datasets.frame(meta["id"]), app.datasets.attributes(meta["id"]), req.protocol.universe, "cn", metadata=meta)
        assert sorted(selected.loc[(selected.date == ds[0]) & selected.eligible, "instrument"]) == codes[:3]
        assert sorted(selected.loc[(selected.date == ds[1]) & selected.eligible, "instrument"]) == codes[1:]

    # Explicit structured field_provenance on member works even when source.membership_sampling is omitted.
    explicit_meta = app.datasets.register(
        frame,
        {**base_src, "mechanism": "Explicit member provenance"},
        attributes=make_records(20),
        attributes_source={
            "kind": "private",
            "name": "Explicit member provenance",
            "field_provenance": {
                "member": {"pit_grade": "sampled_periodic", "pit_eligible": True, "cadence": "monthly_last_trading_day", "source": "vendor"}
            },
        },
    )
    assert field_pit_status(explicit_meta, "member")["cadence"] == "monthly_last_trading_day"
    explicit_desc = app.registry.call("data.describe", {"dataset": explicit_meta["id"], "dates": [dates[20]]}, ctx)
    assert explicit_desc["membership_sampling"] == "last trading day of each month"
    req_explicit = TaskRequest(
        dataset=explicit_meta["id"],
        objective="Explicit provenance disclosure.",
        protocol=Protocol(
            train_end=dates[29],
            search_start=dates[30],
            search_end=dates[69],
            accept_start=dates[70],
            accept_end=dates[-1],
            universe=UniverseSpec(require_member=True),
        ),
    )
    assert "sampled on the last trading day of each month" in measurement(req_explicit, explicit_meta)["membership"]

    # Legacy immutable manifest on disk whose quality.field_pit had stale monthly_first_trading_day is NOT mutated
    # on disk, yet metadata()/field_pit_status()/measurement() all report monthly_last_trading_day truthfully.
    legacy_meta = app.datasets.register(
        frame,
        {**base_src, "mechanism": "Legacy stale quality.field_pit", "membership_sampling": "last trading day of each month"},
        attributes=make_records(20),
        attributes_source={"kind": "simulated", "name": "Legacy member"},
    )
    manifest_path = app.datasets.root / legacy_meta["id"] / "manifest.json"
    on_disk = json.loads(manifest_path.read_text())
    on_disk["quality"]["field_pit"]["member"] = {
        "field": "member",
        "pit_grade": "sampled_periodic",
        "pit_eligible": True,
        "cadence": "monthly_first_trading_day",
    }
    raw_legacy = json.dumps(on_disk, sort_keys=True)
    manifest_path.write_text(raw_legacy)
    reloaded = app.datasets.metadata(legacy_meta["id"])
    assert manifest_path.read_text() == raw_legacy, "legacy snapshot manifest on disk must remain immutable"
    assert reloaded["quality"]["field_pit"]["member"]["cadence"] == "monthly_last_trading_day"
    assert membership_sampling_fact(reloaded, "member")["disclosure"] == "sampled on the last trading day of each month"

    # require_member=False: non-PIT universe omits membership; PIT universe preserves survivorship look-ahead warning.
    non_pit_meta = app.datasets.register(
        frame,
        {**base_src, "point_in_time_universe": False, "mechanism": "Non-PIT no member filter"},
        attributes=make_records(20),
        attributes_source={"kind": "simulated", "name": "Non-PIT member"},
    )
    req_no_member = TaskRequest(
        dataset=non_pit_meta["id"],
        objective="No member filter.",
        protocol=Protocol(
            train_end=dates[29],
            search_start=dates[30],
            search_end=dates[69],
            accept_start=dates[70],
            accept_end=dates[-1],
            universe=UniverseSpec(require_member=False),
        ),
    )
    assert "membership" not in measurement(req_no_member, non_pit_meta)
    pit_meta = app.datasets.register(
        frame,
        {**base_src, "mechanism": "PIT no member filter", "point_in_time_universe": True, "membership_sampling": "last trading day of each month"},
        attributes=make_records(20),
        attributes_source={"kind": "simulated", "name": "PIT member"},
    )
    assert "survivorship look-ahead" in measurement(req_no_member, pit_meta)["membership"]


def test_b1_dual_version_pit_earnings_restatement_and_cross_period_preservation(app, market):
    """ARCH-TRAP-RAQS / B1: composite (instrument, field, fiscal_period, report_type) + revision_id/supersedes
    preserves late FY annual reports disclosed after Q1 and enforces strict post-close announced_at visibility."""
    from raqs.universe import resolve_bitemporal_versions

    frame = app.datasets.frame(market["id"])
    d0, d1, d2, d3, d4 = market["dates"][:5]

    # Counterexample 1: Original -> Restatement with post-close announced_at (rolls to next decision boundary).
    # Counterexample 2: Out-of-order disclosure where 2025Q1 (effective d1, announced d2) arrives BEFORE
    # 2024FY (effective d0 < d1, announced d3 > d2); 2024FY must NOT be silently dropped!
    raw = pd.DataFrame(
        [
            {
                "instrument": "SIM0000",
                "field": "net_income",
                "value": 100.0,
                "effective_at": f"{d0}T00:00:00+08:00",
                "announced_at": f"{d0}T16:00:00+08:00",
                "available_at": f"{d1}T09:00:00+08:00",
                "fiscal_period": "2024Q1",
                "report_type": "original",
                "revision_id": "rev-1",
                "disclosure_source": "exchange_filing",
            },
            {
                "instrument": "SIM0000",
                "field": "net_income",
                "value": 80.0,
                "effective_at": f"{d0}T00:00:00+08:00",
                "announced_at": f"{d2}T16:00:00+08:00",
                "available_at": f"{d3}T09:00:00+08:00",
                "fiscal_period": "2024Q1",
                "report_type": "restatement",
                "revision_id": "rev-2",
                "supersedes": "rev-1",
                "disclosure_source": "exchange_filing",
            },
            {
                "instrument": "SIM0001",
                "field": "net_income",
                "value": 35.0,
                "effective_at": f"{d1}T00:00:00+08:00",
                "announced_at": f"{d2}T08:00:00+08:00",
                "available_at": f"{d2}T08:00:00+08:00",
                "fiscal_period": "2025Q1",
                "report_type": "quarterly",
                "revision_id": "q1-1",
            },
            {
                "instrument": "SIM0001",
                "field": "net_income",
                "value": 120.0,
                "effective_at": f"{d0}T00:00:00+08:00",
                "announced_at": f"{d3}T08:00:00+08:00",
                "available_at": f"{d3}T08:00:00+08:00",
                "fiscal_period": "2024FY",
                "report_type": "annual",
                "revision_id": "fy-1",
            },
        ]
    )
    records = normalize_attributes(raw)
    pool_close = select(frame, records, UniverseSpec(), "cn", boundary="close")
    pool_open = select(frame, records, UniverseSpec(), "cn", boundary="open")

    # Counterexample 1 checks: post-close announcement on d0 (16:00) is invisible at d0 close (15:00), visible at d1 open (09:30).
    s0_close = pool_close[pool_close.instrument == "SIM0000"].set_index("date")
    s0_open = pool_open[pool_open.instrument == "SIM0000"].set_index("date")
    assert pd.isna(s0_close.loc[d0, "net_income"]), "post-close original must not leak at d0 close"
    assert s0_open.loc[d1, "net_income"] == pytest.approx(100.0)
    assert s0_close.loc[d2, "net_income"] == pytest.approx(100.0), "post-close restatement on d2 must not leak at d2 close"
    assert s0_open.loc[d3, "net_income"] == pytest.approx(80.0), "restatement takes effect on d3 open"
    assert s0_close.loc[d3, "attribute_versions"]["net_income"]["revision_id"] == "rev-2"
    assert s0_close.loc[d3, "attribute_versions"]["net_income"]["report_type"] == "restatement"
    assert s0_close.loc[d3, "attribute_versions"]["net_income"]["periods"]["2024Q1"]["value"] == pytest.approx(80.0)

    # Counterexample 2 checks: late 2024FY (effective d0 < d1) disclosed on d3 is preserved alongside 2025Q1.
    s1_close = pool_close[pool_close.instrument == "SIM0001"].set_index("date")
    assert list(s1_close.loc[d2, "attribute_versions"]["net_income"]["periods"].keys()) == ["2025Q1"]
    d3_periods = s1_close.loc[d3, "attribute_versions"]["net_income"]["periods"]
    assert set(d3_periods.keys()) == {"2024FY", "2025Q1"}
    assert d3_periods["2024FY"]["value"] == pytest.approx(120.0)
    assert d3_periods["2025Q1"]["value"] == pytest.approx(35.0)

    resolved = resolve_bitemporal_versions(records, d4, instrument="SIM0001", field="net_income", region="cn")
    by_key = resolved["periods"]["SIM0001"]["net_income"]["by_key"]
    assert by_key[("2024FY", "annual")]["value"] == pytest.approx(120.0)
    assert by_key[("2025Q1", "quarterly")]["value"] == pytest.approx(35.0)

    # Invalid dual-version contracts must fail closed.
    with pytest.raises(Refusal, match="attribute_time"):
        normalize_attributes(
            pd.DataFrame(
                [
                    {
                        "instrument": "SIM0000",
                        "field": "net_income",
                        "value": 10.0,
                        "effective_at": f"{d0}T00:00:00+08:00",
                        "announced_at": f"{d2}T16:00:00+08:00",
                        "available_at": f"{d1}T09:00:00+08:00",
                        "fiscal_period": "2024Q1",
                    }
                ]
            )
        )
    with pytest.raises(Refusal, match="attribute_contract"):
        normalize_attributes(
            pd.DataFrame(
                [
                    {
                        "instrument": "SIM0000",
                        "field": "net_income",
                        "value": 10.0,
                        "effective_at": f"{d0}T00:00:00+08:00",
                        "available_at": f"{d0}T09:00:00+08:00",
                        "report_type": "restatement",
                    }
                ]
            )
        )
    with pytest.raises(Refusal, match="attribute_contract"):
        normalize_attributes(
            pd.DataFrame(
                [
                    {
                        "instrument": "SIM0000",
                        "field": "net_income",
                        "value": 10.0,
                        "effective_at": f"{d0}T00:00:00+08:00",
                        "available_at": f"{d1}T09:00:00+08:00",
                        "fiscal_period": "2024Q1",
                        "revision_id": "r1",
                        "supersedes": "missing-rev",
                    }
                ]
            )
        )


def test_b1_delisted_lifecycle_and_carried_prices_termination(app):
    """B1 delisting & survivorship contract: delisted=True excludes instruments from select(), records
    survivorship/delisting quality & facts metadata, and terminates infinite .ffill() in carried_prices()
    strictly after first_delisted_date while temporary tradable=False suspensions continue carrying price."""
    from raqs.data import carried_prices, delisted_sessions, simulated_market

    frame, source = simulated_market(97, assets=3, days=20)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    delist_sym, suspend_sym = codes[0], codes[1]
    # delist_sym stops trading after dates[6]; delisted event becomes effective/available on dates[7] with liquidation_price=1.25.
    # suspend_sym is temporarily suspended (missing bars on dates[7..9]) and resumes on dates[10].
    trimmed = frame[
        ~((frame.instrument == delist_sym) & (frame.date >= dates[7]))
        & ~((frame.instrument == suspend_sym) & frame.date.isin(dates[7:10]))
    ].reset_index(drop=True)
    attrs = pd.DataFrame(
        [
            observation("member", True, f"{dates[0]}T00:00:00+08:00", symbol=code)
            for code in codes
        ]
        + [
            observation("tradable", True, f"{dates[0]}T00:00:00+08:00", symbol=code)
            for code in codes
        ]
        + [
            observation("tradable", False, f"{dates[7]}T00:00:00+08:00", symbol=suspend_sym),
            observation("tradable", True, f"{dates[10]}T00:00:00+08:00", symbol=suspend_sym),
            observation("delisted", True, f"{dates[7]}T00:00:00+08:00", symbol=delist_sym),
            observation("liquidation_price", 1.25, f"{dates[7]}T00:00:00+08:00", symbol=delist_sym),
        ]
    )
    meta = app.datasets.register(
        trimmed,
        {**source, "point_in_time_universe": True, "mechanism": "Delisting and suspension lifecycle"},
        attributes=attrs,
        attributes_source={"kind": "simulated", "name": "Lifecycle attributes"},
    )
    assert meta["quality"]["delisting_records"] == 1
    assert meta["quality"]["survivorship_status"] == "pit_membership_with_delistings"
    facts = app.datasets.facts(meta["id"])
    assert facts["delisted"]["stocks"] == 1
    assert facts["delisted"]["events"][delist_sym] == {
        "first_delisted_date": dates[7],
        "delist_day_liquidation_price": 1.25,
        "settlement_events": [{"date": dates[7], "price": 1.25}],
    }

    stored_attrs = app.datasets.pit_attributes(meta["id"])
    delisted_map = delisted_sessions(stored_attrs, dates)
    assert delisted_map[delist_sym]["first_delisted_date"] == dates[7]
    assert delisted_map[delist_sym]["delist_day_liquidation_price"] == pytest.approx(1.25)

    carried_close = carried_prices(trimmed, "close", attributes=stored_attrs)
    assert carried_close.at[dates[7], delist_sym] == pytest.approx(1.25), "immediate liquidation mark applied on delisting day"
    assert carried_close.loc[dates[8:], delist_sym].isna().all(), "infinite .ffill() terminates after delisting"
    # Temporary suspension still carries prior close across halted days.
    assert pd.notna(carried_close.at[dates[8], suspend_sym]) and carried_close.at[dates[8], suspend_sym] == pytest.approx(
        carried_close.at[dates[6], suspend_sym]
    )

    # Even if a residual bar exists on/after delisting, select() excludes delisted instruments unconditionally.
    pool = select(frame, stored_attrs, UniverseSpec(require_member=True), "cn", metadata=meta)
    row_before = pool[(pool.instrument == delist_sym) & (pool.date == dates[6])].iloc[0]
    row_on = pool[(pool.instrument == delist_sym) & (pool.date == dates[7])].iloc[0]
    assert bool(row_before["eligible"]) is True
    assert bool(row_on["eligible"]) is False and "delisted" in row_on["reasons"]


def test_cx_ra_19_delisted_carried_prices_prefix_invariance_six_scenarios(app):
    """CX-RA-19 (P0): historical prefix invariance across all 6 delisting lifecycle scenarios:
    1) immediate known liquidation (2.0 / 0.0); 2) late-disclosed liquidation (available Day 10 for Day 7 delist)
    must NEVER backfill Day 7; 3) subsequent settlement revision (Day 10 -> Day 14); 4) unknown/missing liquidation;
    5) temporary suspension (tradable=False, not delisted); 6) residual observed bar on delisting day."""
    from raqs.data import carried_prices, simulated_market

    base_frame, source = simulated_market(91, assets=4, days=20)
    dates = sorted(base_frame.date.unique())
    codes = sorted(base_frame.instrument.unique())
    sym, susp = codes[0], codes[1]
    for col in ("open", "high", "low", "close"):
        base_frame[col] = 10.0

    def entry(code, field, value, eff_idx=0, avail_idx=0):
        return {
            "instrument": code,
            "field": field,
            "value": value,
            "effective_at": f"{dates[eff_idx]}T00:00:00+08:00",
            "available_at": f"{dates[avail_idx]}T08:00:00+08:00",
        }

    def assert_prefix_invariance(frame_in, records_in, cutoffs):
        full = carried_prices(frame_in, "close", attributes=records_in)
        for cut_idx in cutoffs:
            cut_day = dates[cut_idx]
            partial = carried_prices(frame_in[frame_in.date <= cut_day], "close", attributes=records_in)
            pd.testing.assert_frame_equal(partial, full.loc[:cut_day])
        return full

    no_bars_from_d7 = base_frame[~((base_frame.instrument == sym) & (base_frame.date >= dates[7]))].reset_index(drop=True)

    # Scenario 1 & 2: Late liquidation (2.0, 8.0, and explicit 0.0) disclosed on Day 10 for Day 7 delist.
    for liq_val in (2.0, 8.0, 0.0):
        attrs = normalize_attributes(
            pd.DataFrame(
                [entry(c, "member", True) for c in codes]
                + [entry(sym, "delisted", True, 7, 7), entry(sym, "liquidation_price", liq_val, 7, 10)]
            )
        )
        full = assert_prefix_invariance(no_bars_from_d7, attrs, [6, 7, 9, 10, 14, 19])
        assert full.at[dates[6], sym] == pytest.approx(10.0)
        assert full.at[dates[7], sym] == pytest.approx(10.0), "late liquidation must NEVER backfill Day 7"
        assert pd.isna(full.at[dates[8], sym]) and pd.isna(full.at[dates[9], sym])
        assert full.at[dates[10], sym] == pytest.approx(liq_val), "late liquidation takes effect only on Day 10"
        assert full.loc[dates[11:], sym].isna().all()

    # Scenario 3: Late liquidation on Day 10 (2.0) + subsequent revision on Day 14 (3.5).
    rev_attrs = normalize_attributes(
        pd.DataFrame(
            [entry(c, "member", True) for c in codes]
            + [
                entry(sym, "delisted", True, 7, 7),
                entry(sym, "liquidation_price", 2.0, 7, 10),
                entry(sym, "liquidation_price", 3.5, 7, 14),
            ]
        )
    )
    rev_full = assert_prefix_invariance(no_bars_from_d7, rev_attrs, [7, 9, 10, 13, 14, 19])
    assert rev_full.at[dates[7], sym] == pytest.approx(10.0)
    assert rev_full.at[dates[10], sym] == pytest.approx(2.0)
    assert pd.isna(rev_full.at[dates[11], sym]) and pd.isna(rev_full.at[dates[13], sym])
    assert rev_full.at[dates[14], sym] == pytest.approx(3.5)
    assert rev_full.loc[dates[15:], sym].isna().all()

    # Scenario 4: Unknown / never-disclosed liquidation price + explicit immediate 0.0 control.
    unknown_attrs = normalize_attributes(
        pd.DataFrame([entry(c, "member", True) for c in codes] + [entry(sym, "delisted", True, 7, 7)])
    )
    unk_full = assert_prefix_invariance(no_bars_from_d7, unknown_attrs, [7, 8, 19])
    assert unk_full.at[dates[7], sym] == pytest.approx(10.0)
    assert unk_full.loc[dates[8:], sym].isna().all()

    zero_imm_attrs = normalize_attributes(
        pd.DataFrame(
            [entry(c, "member", True) for c in codes]
            + [entry(sym, "delisted", True, 7, 7), entry(sym, "liquidation_price", 0.0, 7, 7)]
        )
    )
    zero_full = assert_prefix_invariance(no_bars_from_d7, zero_imm_attrs, [7, 8, 19])
    assert zero_full.at[dates[7], sym] == pytest.approx(0.0)
    assert zero_full.loc[dates[8:], sym].isna().all()

    # Scenario 5: Temporary suspension (tradable=False on Days 7..9, resumes Day 10) carries prior close without NaN.
    susp_frame = base_frame[~((base_frame.instrument == susp) & base_frame.date.isin(dates[7:10]))].reset_index(drop=True)
    susp_attrs = normalize_attributes(
        pd.DataFrame(
            [entry(c, "member", True) for c in codes]
            + [entry(susp, "tradable", False, 7, 7), entry(susp, "tradable", True, 10, 10)]
        )
    )
    susp_full = assert_prefix_invariance(susp_frame, susp_attrs, [7, 9, 10, 19])
    assert (susp_full.loc[dates[7:10], susp] == 10.0).all()

    # Scenario 6: Residual observed bar on delisting Day 7 (close=6.5) is preserved on Day 7; NaN from Day 8 onward.
    residual_frame = base_frame[~((base_frame.instrument == sym) & (base_frame.date >= dates[8]))].copy().reset_index(drop=True)
    residual_frame.loc[(residual_frame.instrument == sym) & (residual_frame.date == dates[7]), ["open", "high", "low", "close"]] = 6.5
    res_attrs = normalize_attributes(
        pd.DataFrame(
            [entry(c, "member", True) for c in codes]
            + [entry(sym, "delisted", True, 7, 7), entry(sym, "liquidation_price", 2.0, 7, 7)]
        )
    )
    res_full = assert_prefix_invariance(residual_frame, res_attrs, [6, 7, 8, 19])
    assert res_full.at[dates[7], sym] == pytest.approx(6.5), "observed residual trading bar on delisting day is preserved"
    assert res_full.loc[dates[8:], sym].isna().all()


def test_cx_ra_20_explicit_supersedes_dominance_and_permutations(app):
    """CX-RA-20 (P1): single authoritative version dominance rule across by_key, by_period, and scalar latest:
    ancestors NEVER overwrite descendants under any revision_id spelling or row-order permutation, multi-hop
    chains, same/different report_type, cross-period reuse of identical revision_id names, post-close and
    historical date cutoffs, and fail-closed refusal on unlinked same-timestamp conflicts."""
    import itertools

    from raqs.data import simulated_market
    from raqs.universe import apply_version, resolve_bitemporal_versions

    frame, src = simulated_market(91, assets=4, days=20)
    days = sorted(frame.date.unique())
    sym = sorted(frame.instrument.unique())[0]

    # 1. Exact 7 Codex cases: same-timestamp original(100) -> revised(80) across id swaps, row swaps,
    #    same/different report_type, and delayed next-day control.
    base = dict(
        instrument=sym,
        field="net_income",
        effective_at="2021-12-31T00:00:00+08:00",
        announced_at=f"{days[0]}T08:00:00+08:00",
        available_at=f"{days[0]}T08:00:00+08:00",
        fiscal_period="2021FY",
        report_type="annual",
        disclosure_source="exchange_filing",
    )
    for orig_id, rev_id, later, swap, same_type in [
        ("a", "z", 0, False, False),
        ("z", "a", 0, False, False),
        ("z", "a", 0, True, False),
        ("a", "z", 0, True, False),
        ("a", "z", 0, False, True),
        ("z", "a", 0, False, True),
        ("z", "a", 1, False, False),
    ]:
        first = dict(base, revision_id=orig_id, value=100.0)
        update = dict(
            base,
            revision_id=rev_id,
            value=80.0,
            supersedes=orig_id,
            report_type="annual" if same_type else "restatement",
            announced_at=f"{days[later]}T08:00:00+08:00",
            available_at=f"{days[later]}T08:00:00+08:00",
        )
        rows = [first, update] if not swap else [update, first]
        meta = app.datasets.register(
            frame,
            {**src, "mechanism": f"CX-RA-20 {orig_id}-{rev_id}-{later}-{swap}-{same_type}"},
            attributes=pd.DataFrame(rows),
            attributes_source={"kind": "simulated", "name": "revision audit"},
        )
        records = app.datasets.pit_attributes(meta["id"])
        pool = select(app.datasets.frame(meta["id"]), records, UniverseSpec(), "cn", metadata=meta)
        row = pool[(pool.instrument == sym) & (pool.date == days[2])].iloc[0]
        res = resolve_bitemporal_versions(records, days[2], instrument=sym, field="net_income")
        ver = row["attribute_versions"]["net_income"]
        resolved = res["periods"][sym]["net_income"]
        assert row["net_income"] == pytest.approx(80.0)
        assert ver["revision_id"] == rev_id
        assert ver["periods"]["2021FY"]["value"] == pytest.approx(80.0)
        assert res["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)
        assert resolved["by_period"]["2021FY"]["value"] == pytest.approx(80.0)
        assert resolved["by_key"][("2021FY", update["report_type"])]["value"] == pytest.approx(80.0)
        if not same_type:
            assert resolved["by_key"][("2021FY", "annual")]["value"] == pytest.approx(100.0)

    # 2. Multi-hop 3-revision same-timestamp chain (orig -> mid -> final, mixed report_type annual -> restatement -> annual)
    #    must resolve identically under ALL 6 row-order permutations and reversed/arbitrary revision_id spellings.
    for id_triple in [("z", "m", "a"), ("99", "02", "01"), ("a", "m", "z")]:
        r0_id, r1_id, r2_id = id_triple
        chain = [
            dict(base, revision_id=r0_id, report_type="annual", value=100.0),
            dict(base, revision_id=r1_id, supersedes=r0_id, report_type="restatement", value=90.0),
            dict(base, revision_id=r2_id, supersedes=r1_id, report_type="annual", value=80.0),
        ]
        for perm in itertools.permutations(chain):
            records = normalize_attributes(pd.DataFrame(list(perm)))
            pool = select(frame, records, UniverseSpec(), "cn")
            row = pool[(pool.instrument == sym) & (pool.date == days[2])].iloc[0]
            res = resolve_bitemporal_versions(records, days[2], instrument=sym, field="net_income")
            assert row["net_income"] == pytest.approx(80.0)
            assert row["attribute_versions"]["net_income"]["revision_id"] == r2_id
            assert row["attribute_versions"]["net_income"]["periods"]["2021FY"]["value"] == pytest.approx(80.0)
            assert res["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)
            assert res["periods"][sym]["net_income"]["by_period"]["2021FY"]["value"] == pytest.approx(80.0)
            assert res["periods"][sym]["net_income"]["by_key"][("2021FY", "annual")]["value"] == pytest.approx(80.0)
            assert res["periods"][sym]["net_income"]["by_key"][("2021FY", "restatement")]["value"] == pytest.approx(90.0)

    # 3. Cross-period reuse of identical revision_id names in OPPOSITE supersedes directions ("z"->"a" in 2021Q3,
    #    "a"->"z" in 2021FY) must stay strictly isolated per fiscal_period with zero artificial cycle or collision.
    cross_rows = [
        dict(base, fiscal_period="2021Q3", effective_at="2021-09-30T00:00:00+08:00", revision_id="z", report_type="quarterly", value=100.0),
        dict(base, fiscal_period="2021Q3", effective_at="2021-09-30T00:00:00+08:00", revision_id="a", supersedes="z", report_type="restatement", value=80.0),
        dict(base, fiscal_period="2021FY", effective_at="2021-12-31T00:00:00+08:00", revision_id="a", report_type="annual", value=40.0),
        dict(base, fiscal_period="2021FY", effective_at="2021-12-31T00:00:00+08:00", revision_id="z", supersedes="a", report_type="restatement", value=35.0),
    ]
    cross_records = normalize_attributes(pd.DataFrame(cross_rows))
    cross_pool = select(frame, cross_records, UniverseSpec(), "cn")
    cross_row = cross_pool[(cross_pool.instrument == sym) & (cross_pool.date == days[2])].iloc[0]
    cross_res = resolve_bitemporal_versions(cross_records, days[2], instrument=sym, field="net_income")
    assert cross_row["net_income"] == pytest.approx(35.0)
    assert cross_row["attribute_versions"]["net_income"]["fiscal_period"] == "2021FY"
    assert cross_row["attribute_versions"]["net_income"]["revision_id"] == "z"
    assert cross_row["attribute_versions"]["net_income"]["periods"]["2021Q3"]["value"] == pytest.approx(80.0)
    assert cross_row["attribute_versions"]["net_income"]["periods"]["2021FY"]["value"] == pytest.approx(35.0)
    assert cross_res["periods"][sym]["net_income"]["by_period"]["2021Q3"]["value"] == pytest.approx(80.0)
    assert cross_res["periods"][sym]["net_income"]["by_period"]["2021FY"]["value"] == pytest.approx(35.0)

    # 4. Post-close announcement and historical date cutoff: restatement announced after close on days[1] is
    #    invisible at days[1] close (keeps original 100), visible at days[2] open & close (80).
    cutoff_rows = [
        dict(base, revision_id="z", announced_at=f"{days[0]}T08:00:00+08:00", available_at=f"{days[0]}T08:00:00+08:00", value=100.0),
        dict(base, revision_id="a", supersedes="z", report_type="restatement", announced_at=f"{days[1]}T16:00:00+08:00", available_at=f"{days[2]}T09:00:00+08:00", value=80.0),
    ]
    cutoff_records = normalize_attributes(pd.DataFrame(cutoff_rows))
    pool_close = select(frame, cutoff_records, UniverseSpec(), "cn", boundary="close")
    pool_open = select(frame, cutoff_records, UniverseSpec(), "cn", boundary="open")
    r_d1_close = pool_close[(pool_close.instrument == sym) & (pool_close.date == days[1])].iloc[0]
    r_d2_open = pool_open[(pool_open.instrument == sym) & (pool_open.date == days[2])].iloc[0]
    assert r_d1_close["net_income"] == pytest.approx(100.0)
    assert r_d1_close["attribute_versions"]["net_income"]["periods"]["2021FY"]["value"] == pytest.approx(100.0)
    assert resolve_bitemporal_versions(cutoff_records, days[1], instrument=sym, field="net_income", boundary="close")["latest"][sym]["net_income"]["value"] == pytest.approx(100.0)
    assert r_d2_open["net_income"] == pytest.approx(80.0)
    assert r_d2_open["attribute_versions"]["net_income"]["periods"]["2021FY"]["value"] == pytest.approx(80.0)
    assert resolve_bitemporal_versions(cutoff_records, days[2], instrument=sym, field="net_income", boundary="open")["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)

    # 5. Direct out-of-order apply_version: descendant applied before ancestor must NOT be overwritten by ancestor.
    direct_orig = {
        **base,
        "available_at": f"{days[0]}T00:00:00+00:00",
        "effective_at": "2021-12-30T16:00:00+00:00",
        "revision_id": "z",
        "value": 100.0,
    }
    direct_rev = {
        **direct_orig,
        "revision_id": "a",
        "supersedes": "z",
        "value": 80.0,
    }
    known_dir, periods_dir = {}, {}
    apply_version(known_dir, direct_rev, periods_dir)
    apply_version(known_dir, direct_orig, periods_dir)
    assert known_dir[sym]["net_income"]["value"] == pytest.approx(80.0)
    assert periods_dir[sym]["net_income"]["by_period"]["2021FY"]["value"] == pytest.approx(80.0)
    assert periods_dir[sym]["net_income"]["by_key"][("2021FY", "annual")]["value"] == pytest.approx(80.0)

    # 6. Unlinked same-timestamp conflicts (no supersedes link, or forked branches off same parent at same timestamp)
    #    must fail closed with Refusal("attribute_conflict") rather than breaking ties by revision_id or row order.
    with pytest.raises(Refusal, match="attribute_conflict"):
        normalize_attributes(
            pd.DataFrame(
                [
                    dict(base, revision_id="a", report_type="annual", value=100.0),
                    dict(base, revision_id="b", report_type="restatement", value=80.0),
                ]
            )
        )
    with pytest.raises(Refusal, match="attribute_conflict"):
        normalize_attributes(
            pd.DataFrame(
                [
                    dict(base, revision_id="orig", announced_at=f"{days[0]}T08:00:00+08:00", available_at=f"{days[0]}T08:00:00+08:00", value=100.0),
                    dict(base, revision_id="fork1", supersedes="orig", announced_at=f"{days[1]}T08:00:00+08:00", available_at=f"{days[1]}T08:00:00+08:00", value=80.0),
                    dict(base, revision_id="fork2", supersedes="orig", announced_at=f"{days[1]}T08:00:00+08:00", available_at=f"{days[1]}T08:00:00+08:00", value=85.0),
                ]
            )
        )
    with pytest.raises(Refusal, match="attribute_conflict"):
        known_bad, periods_bad = {}, {}
        apply_version(known_bad, direct_orig, periods_bad)
        apply_version(known_bad, {**direct_orig, "revision_id": "other", "value": 99.0}, periods_bad)


def test_cx_ra_21_membership_describe_pit_gating_and_market_clock_consistency(app):
    """CX-RA-21 (P1): data.describe(dates/every/audit) shares the single authoritative PIT gate and
    dataset_clock_context with select() and analytical: non-PIT member attributes never emit pseudo-historical
    session-close changes, and US winter/summer DST intraday vs post-close disclosures match select() identically."""
    from raqs.context import WorkspaceContext
    from raqs.data import simulated_market

    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)

    def make_panel(start_date: str, days: int = 12):
        base, src = simulated_market(91, assets=4, days=days)
        old_dates = sorted(base.date.unique())
        new_dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range(start_date, periods=len(old_dates))]
        mapping = dict(zip(old_dates, new_dates))
        panel = base.copy()
        panel["date"] = panel["date"].map(mapping)
        return panel, src, new_dates, sorted(panel.instrument.unique())

    def register_case(start_date: str, region: str, grade: str, join_stamp: str, label: str):
        panel, src, dates, codes = make_panel(start_date, days=12)
        src = {**src, "region": region, "mechanism": f"CX-RA-21 {label}", "membership_sampling": "as announced"}
        t0 = f"{dates[0]}T00:00:00+00:00"
        attrs = [
            dict(instrument=c, field="member", value=(c != codes[-1]), effective_at=t0, available_at=t0)
            for c in codes
        ] + [
            dict(instrument=codes[-1], field="member", value=True, effective_at=join_stamp, available_at=join_stamp)
        ]
        meta = app.datasets.register(
            panel,
            src,
            attributes=pd.DataFrame(attrs),
            attributes_source={"kind": "simulated", "name": f"member-{label}", "field_provenance": {"member": {"pit_grade": grade}}},
        )
        return panel, meta, dates, codes

    # 1. CN valid PIT -> select, data.describe(dates), data.describe(every), data.describe(audit) & persisted artifacts all match [3, 4, 4].
    panel_cn, meta_cn, dates_cn, codes_cn = register_case("2022-01-03", "cn", "pit_verified", "2022-01-06T14:00:00+08:00", "cn-pit")
    ds_cn = dates_cn[2:5]  # 2022-01-05, 2022-01-06, 2022-01-07
    sel_cn = select(panel_cn, app.datasets.pit_attributes(meta_cn["id"]), UniverseSpec(require_member=True), "cn", metadata=meta_cn)
    assert [int(sel_cn.loc[sel_cn.date == d, "eligible"].sum()) for d in ds_cn] == [3, 4, 4]
    desc_cn = app.registry.call("data.describe", {"dataset": meta_cn["id"], "dates": ds_cn}, ctx)
    assert [r["members"] for r in desc_cn["membership"]] == [3, 4, 4]
    assert "(cn market clock)" in desc_cn["basis"]
    audit_cn = app.registry.call("data.describe", {"dataset": meta_cn["id"], "audit": True, "start": ds_cn[0], "end": ds_cn[-1]}, ctx)
    assert audit_cn["membership"]["at_start"]["members"] == 3 and audit_cn["membership"]["at_end"]["members"] == 4
    assert [(c["date"], c["joined"]) for c in audit_cn["membership"]["changes"]] == [(dates_cn[3], [codes_cn[-1]])]
    assert app.store.artifact(audit_cn["artifact_id"])["membership"] == audit_cn["membership"]

    # 2. Non-PIT member (current_only & unverified): select() and data.describe(dates/every) refuse pit_field_ineligible;
    #    audit=True stays truthful (pit_ineligible, NO "known at each session's close", NO fake changes or members_at_changes).
    for grade in ("current_only", "unverified"):
        panel_bad, meta_bad, dates_bad, _ = register_case("2022-01-03", "cn", grade, "2022-01-06T14:00:00+08:00", f"cn-{grade}")
        ds_bad = dates_bad[2:5]
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            select(panel_bad, app.datasets.pit_attributes(meta_bad["id"]), UniverseSpec(require_member=True), "cn", metadata=meta_bad)
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            app.registry.call("data.describe", {"dataset": meta_bad["id"], "dates": ds_bad}, ctx)
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            app.registry.call("data.describe", {"dataset": meta_bad["id"], "start": ds_bad[0], "end": ds_bad[-1], "every": 1}, ctx)
        audit_bad = app.registry.call("data.describe", {"dataset": meta_bad["id"], "audit": True, "start": ds_bad[0], "end": ds_bad[-1]}, ctx)
        mem = audit_bad["membership"]
        assert mem["status"] == "pit_ineligible" and mem["pit_eligible"] is False and mem["pit_grade"] == grade
        assert "as known at each session" not in mem["basis"].lower()
        assert "changes" not in mem and "at_start" not in mem and "at_end" not in mem
        assert "members_at_changes" not in audit_bad
        art_bad = app.store.artifact(audit_bad["artifact_id"])
        assert "members_at_changes" not in art_bad and art_bad["membership"]["status"] == "pit_ineligible"

    # 3. US market winter (EST -05:00) & summer DST (EDT -04:00): intraday 14:00 enters on same close (not open),
    #    post-close 16:30 rolls to next session across select, data.describe(dates), data.describe(audit), & artifacts.
    us_cases = [
        ("2022-01-03", "2022-01-06T14:00:00-05:00", [3, 4, 4], [3, 3, 4], "2022-01-06", "us-est-intraday"),
        ("2022-01-03", "2022-01-06T16:30:00-05:00", [3, 3, 4], [3, 3, 4], "2022-01-07", "us-est-postclose"),
        ("2022-07-04", "2022-07-07T14:00:00-04:00", [3, 4, 4], [3, 3, 4], "2022-07-07", "us-edt-intraday"),
        ("2022-07-04", "2022-07-07T16:30:00-04:00", [3, 3, 4], [3, 3, 4], "2022-07-08", "us-edt-postclose"),
    ]
    for start_day, stamp, exp_close, exp_open, exp_change_date, label in us_cases:
        panel_u, meta_u, dates_u, codes_u = register_case(start_day, "us", "pit_verified", stamp, label)
        ds_u = dates_u[2:5]
        sel_close = select(panel_u, app.datasets.pit_attributes(meta_u["id"]), UniverseSpec(require_member=True), "us", boundary="close", metadata=meta_u)
        sel_open = select(panel_u, app.datasets.pit_attributes(meta_u["id"]), UniverseSpec(require_member=True), "us", boundary="open", metadata=meta_u)
        assert [int(sel_close.loc[sel_close.date == d, "eligible"].sum()) for d in ds_u] == exp_close, label
        assert [int(sel_open.loc[sel_open.date == d, "eligible"].sum()) for d in ds_u] == exp_open, label
        desc_u = app.registry.call("data.describe", {"dataset": meta_u["id"], "dates": ds_u}, ctx)
        assert [r["members"] for r in desc_u["membership"]] == exp_close, label
        assert "(us market clock)" in desc_u["basis"]
        assert app.store.artifact(desc_u["artifact_id"])["membership"] == desc_u["membership"]
        audit_u = app.registry.call("data.describe", {"dataset": meta_u["id"], "audit": True, "start": ds_u[0], "end": ds_u[-1]}, ctx)
        assert "(us market clock)" in audit_u["membership"]["basis"]
        assert [(c["date"], c["joined"]) for c in audit_u["membership"]["changes"]] == [(exp_change_date, [codes_u[-1]])], label
        assert app.store.artifact(audit_u["artifact_id"])["membership"] == audit_u["membership"]


def test_b1_v2_rework_mca_rb1_01_02_03_05_regressions(app):
    """MCA-RB1-01/02/03/05:
    1) carried_prices(open) defaults to open boundary (no intraday 14:00 liquidation look-ahead into 09:30 open)
       and resolves region/clock via dataset_clock_context (ignoring stale default CN sessions for US 15:30 ET);
    2) 3-hop supersedes chains across differing effective_at (r0(12-31)->r1(12-31)->r2(12-30) and symmetric
       r0(12-31)->r1(01-15)->r2(12-31)) resolve cleanly to r2 without fallback or false attribute_conflict, while
       child-visible-before-parent is refused with attribute_contract;
    3) legacy snapshot lacking attributes.field_provenance whose quality.field_pit['member'] explicitly marks
       pit_eligible=False / descriptive_only=True / current_only stays fail-closed (never fail-open);
    4) validate_price_availability resolves region/clock via dataset_clock_context (ignoring stale default CN sessions on US)."""
    import json

    from raqs.data import carried_prices, simulated_market
    from raqs.universe import field_pit_status, membership_sampling_fact, resolve_bitemporal_versions

    # --- MCA-RB1-01(a): 14:00 intraday liquidation MUST NOT leak into 09:30 open ---
    frame, src = simulated_market(91, assets=4, days=15)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    sym = codes[0]
    for col in ("open", "high", "low", "close"):
        frame[col] = 10.0
    no_bars_d7 = frame[~((frame.instrument == sym) & (frame.date >= dates[7]))].reset_index(drop=True)
    intraday_attrs = normalize_attributes(
        pd.DataFrame(
            [
                dict(instrument=sym, field="delisted", value=True, effective_at=f"{dates[7]}T08:00:00+08:00", available_at=f"{dates[7]}T08:00:00+08:00"),
                dict(instrument=sym, field="liquidation_price", value=2.0, effective_at=f"{dates[7]}T08:00:00+08:00", available_at=f"{dates[7]}T14:00:00+08:00"),
            ]
        )
    )
    open_carried = carried_prices(no_bars_d7, "open", attributes=intraday_attrs, region="cn")
    close_carried = carried_prices(no_bars_d7, "close", attributes=intraday_attrs, region="cn")
    assert open_carried.at[dates[7], sym] == pytest.approx(10.0), "14:00 liquidation must NOT leak into 09:30 open"
    assert open_carried.at[dates[8], sym] == pytest.approx(2.0), "14:00 liquidation takes effect at next day's open"
    assert open_carried.loc[dates[9:], sym].isna().all()
    assert close_carried.at[dates[7], sym] == pytest.approx(2.0), "14:00 liquidation is visible at 15:00 close"
    assert close_carried.loc[dates[8:], sym].isna().all()

    # --- MCA-RB1-01(b) & MCA-RB1-05: US 15:30 ET with default CN sessions attached on frame.attrs['clock'] ---
    us_frame = no_bars_d7.copy()
    us_frame.attrs["clock"] = {
        "timeframe": "day",
        "compression": 1,
        "timezone": "Asia/Shanghai",
        "bar_label": "start",
        "sessions": ["09:30-11:30", "13:00-15:00"],
    }
    us_attrs = normalize_attributes(
        pd.DataFrame(
            [
                dict(instrument=sym, field="delisted", value=True, effective_at=f"{dates[7]}T09:00:00-05:00", available_at=f"{dates[7]}T09:00:00-05:00"),
                dict(instrument=sym, field="liquidation_price", value=2.5, effective_at=f"{dates[7]}T09:00:00-05:00", available_at=f"{dates[7]}T15:30:00-05:00"),
            ]
        )
    )
    us_close = carried_prices(us_frame, "close", attributes=us_attrs, region="us")
    assert us_close.at[dates[7], sym] == pytest.approx(2.5), "15:30 ET must be visible at 16:00 ET close despite default CN clock attrs"
    assert us_close.loc[dates[8:], sym].isna().all()

    # validate_price_availability also resolves via dataset_clock_context (15:30 ET <= 16:00 ET close passes).
    us_bar_check = us_frame[us_frame.date == dates[6]].copy()
    us_bar_check.attrs["clock"] = us_frame.attrs["clock"]
    us_bar_check["available_at"] = f"{dates[6]}T15:30:00-05:00"
    assert "Explicit bar availability" in validate_price_availability(us_bar_check, "us")

    # --- MCA-RB1-02: 3-hop supersedes chains across differing effective_at ---
    base_fin = dict(
        instrument=sym,
        field="net_income",
        fiscal_period="2021FY",
        report_type="annual",
        disclosure_source="exchange_filing",
    )
    # Variant 1: r0(12-31, 100) <- r1(12-31, 90) <- r2(12-30, 80) at identical available_at must resolve to 80.0
    chain_earlier_eff = normalize_attributes(
        pd.DataFrame(
            [
                dict(base_fin, revision_id="r0", effective_at="2021-12-31T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=100.0),
                dict(base_fin, revision_id="r1", supersedes="r0", effective_at="2021-12-31T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=90.0),
                dict(base_fin, revision_id="r2", supersedes="r1", effective_at="2021-12-30T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=80.0),
            ]
        )
    )
    p1 = select(frame, chain_earlier_eff, UniverseSpec(), "cn")
    row1 = p1[(p1.instrument == sym) & (p1.date == dates[2])].iloc[0]
    res1 = resolve_bitemporal_versions(chain_earlier_eff, dates[2], instrument=sym, field="net_income")
    assert row1["net_income"] == pytest.approx(80.0)
    assert row1["attribute_versions"]["net_income"]["periods"]["2021FY"]["value"] == pytest.approx(80.0)
    assert res1["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)
    assert res1["periods"][sym]["net_income"]["by_period"]["2021FY"]["value"] == pytest.approx(80.0)
    assert res1["periods"][sym]["net_income"]["by_key"][("2021FY", "annual")]["value"] == pytest.approx(80.0)

    # Variant 2 (symmetric): r0(12-31, 100) <- r1(01-15, 90) <- r2(12-31, 80) at available_at >= 01-15
    # must resolve cleanly to r2 (80.0) without raising false attribute_conflict.
    avail_after_jan15 = f"{dates[-2]}T08:00:00+08:00"
    chain_sym = normalize_attributes(
        pd.DataFrame(
            [
                dict(base_fin, revision_id="r0", effective_at="2021-12-31T00:00:00+08:00", available_at=avail_after_jan15, value=100.0),
                dict(base_fin, revision_id="r1", supersedes="r0", effective_at="2022-01-15T00:00:00+08:00", available_at=avail_after_jan15, value=90.0),
                dict(base_fin, revision_id="r2", supersedes="r1", effective_at="2021-12-31T00:00:00+08:00", available_at=avail_after_jan15, value=80.0),
            ]
        )
    )
    p2 = select(frame, chain_sym, UniverseSpec(), "cn")
    row2 = p2[(p2.instrument == sym) & (p2.date == dates[-1])].iloc[0]
    res2 = resolve_bitemporal_versions(chain_sym, dates[-1], instrument=sym, field="net_income")
    assert row2["net_income"] == pytest.approx(80.0)
    assert row2["attribute_versions"]["net_income"]["revision_id"] == "r2"
    assert res2["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)
    assert res2["periods"][sym]["net_income"]["by_period"]["2021FY"]["value"] == pytest.approx(80.0)

    # Child visible before superseded parent (parent max(eff, avail) > child max(eff, avail)) MUST fail closed.
    with pytest.raises(Refusal, match="attribute_contract"):
        normalize_attributes(
            pd.DataFrame(
                [
                    dict(base_fin, revision_id="r0", effective_at="2021-12-31T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=100.0),
                    dict(base_fin, revision_id="r1", supersedes="r0", effective_at="2022-01-15T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=90.0),
                    dict(base_fin, revision_id="r2", supersedes="r1", effective_at="2021-12-31T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00", value=80.0),
                ]
            )
        )

    # --- MCA-RB1-03: legacy snapshot with quality.field_pit['member'] explicitly ineligible MUST stay fail-closed ---
    m_attrs = pd.DataFrame([dict(instrument=c, field="member", value=True, effective_at=f"{dates[0]}T00:00:00+08:00", available_at=f"{dates[0]}T00:00:00+08:00") for c in codes])
    for idx_case, bad_qfp in enumerate(
        [
            {"field": "member", "pit_eligible": False, "pit_grade": "current_only"},
            {"field": "member", "pit_grade": "unverified"},
            {"field": "member", "pit_eligible": True, "descriptive_only": True, "pit_grade": "current_only"},
        ]
    ):
        leg = app.datasets.register(
            frame,
            {**src, "mechanism": f"MCA-RB1-03 legacy ineligible {idx_case}", "membership_sampling": "as announced"},
            attributes=m_attrs,
            attributes_source={"kind": "simulated", "name": f"legacy-member-{idx_case}"},
        )
        mpath = app.datasets.root / leg["id"] / "manifest.json"
        disk = json.loads(mpath.read_text())
        disk.get("attributes", {}).pop("field_provenance", None)
        (disk.get("attributes", {}).get("source") or {}).pop("field_provenance", None)
        disk["quality"]["field_pit"]["member"] = bad_qfp
        mpath.write_text(json.dumps(disk, sort_keys=True))
        reloaded = app.datasets.metadata(leg["id"])
        assert field_pit_status(reloaded, "member")["pit_eligible"] is False, bad_qfp
        assert membership_sampling_fact(reloaded, "member")["pit_eligible"] is False, bad_qfp
        assert app.datasets.pit_attributes(leg["id"]) == [], "non-PIT legacy member must be stripped at pit_attributes"


@pytest.mark.engine
def test_b2_six_way_causal_delisting_and_suspension_accounting(app):
    """CX-RA-19 P0-2 + R2-B: Six-way causal delisting & suspension accounting across equal_weight_returns,
    Qlib, Cerebro, portfolio, allocation, and audit.py with <=1e-6 cash & share conservation residuals."""
    from raqs.audit import reconcile
    from raqs.contracts import Candidate, ExecutionSpec, Protocol, TaskRequest
    from raqs.data import simulated_market
    from raqs.universe import equal_weight_returns

    def build_and_run(attrs_extra, engine_name: str, *, drop_from: int = 12, keep_residual_day: bool = False):
        frame, src = simulated_market(91, assets=4, days=30)
        dates = sorted(frame.date.unique())
        codes = sorted(frame.instrument.unique())
        target = codes[0]
        for col in ("open", "high", "low", "close"):
            frame[col] = 10.0
        frame["volume"] = 1_000_000.0
        if keep_residual_day:
            frame.loc[(frame.instrument == target) & (frame.date == dates[drop_from]), ["open", "high", "low", "close"]] = 6.0
            frame = frame[~((frame.instrument == target) & (frame.date > dates[drop_from]))].reset_index(drop=True)
        else:
            frame = frame[~((frame.instrument == target) & (frame.date >= dates[drop_from]))].reset_index(drop=True)
        # Ensure target ranks #1 before delisting via a deterministic slight price signal on day 0..drop_from-1
        attrs = [
            dict(instrument=c, field="member", value=True, effective_at=f"{dates[0]}T00:00:00+08:00", available_at=f"{dates[0]}T08:00:00+08:00")
            for c in codes
        ]
        attrs.extend(attrs_extra(dates, target))
        meta = app.datasets.register(
            frame,
            {**src, "name": f"b2-delist-{engine_name}-{len(attrs)}-{keep_residual_day}", "mechanism": "delisting accounting"},
            attributes=pd.DataFrame(attrs),
            attributes_source={"kind": "simulated", "name": f"delist-{engine_name}"},
        )
        protocol = Protocol(
            train_end=dates[4],
            search_start=dates[5],
            search_end=dates[22],
            accept_start=dates[23],
            accept_end=dates[-1],
            fee_bps=0.0,
            slippage_bps=0.0,
            min_fee=0.0,
            max_weight=0.25,
            universe=UniverseSpec(require_member=True),
            execution=ExecutionSpec(engine=engine_name),
        )
        req = TaskRequest(objective=f"Delisting {engine_name}", dataset=meta["id"], protocol=protocol, auto_fields=())
        task_id = app.store.create_task(req.model_dump(mode="json"), {})
        cand = Candidate(name=f"eq4_{engine_name}", expression="$close", top_k=4, rebalance_every=5)
        ran = app.engine.run(task_id, meta["id"], protocol, cand)
        receipt = app.store.artifact(ran["artifact_id"], task_id=task_id)
        audit = reconcile(receipt, app.datasets)
        return dates, target, meta, receipt, audit

    # 1. Immediate liquidation at 2.0 on Day 12: BOTH Qlib and Cerebro settle identically with <=1e-6 residuals!
    def imm_attrs(dates, code):
        return [
            dict(instrument=code, field="delisted", value=True, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[12]}T08:00:00+08:00"),
            dict(instrument=code, field="liquidation_price", value=2.0, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[12]}T08:00:00+08:00"),
        ]
    dates, target, meta_q, rec_q, aud_q = build_and_run(imm_attrs, "qlib")
    _, _, _, rec_c, aud_c = build_and_run(imm_attrs, "cerebro")
    for label, rec, aud in (("qlib", rec_q, aud_q), ("cerebro", rec_c, aud_c)):
        assert aud["numeric_checks_passed"], (label, aud["checks"], aud["exceptions"])
        assert aud["checks"]["cash_conservation"] is True
        assert aud["checks"]["position_conservation"] is True
        assert aud["checks"]["delisting_settlements"] is True
        assert aud["ledger_reconciliation"]["max_cash_residual"] <= 1e-6
        assert aud["ledger_reconciliation"]["max_position_residual"] <= 1e-6
        assert len(rec["delisting_settlements"]) == 1
        assert rec["delisting_settlements"][0]["date"] == dates[12]
        assert rec["delisting_settlements"][0]["liquidation_price"] == pytest.approx(2.0)
        day12_row = next(r for r in rec["daily"] if r["date"] == dates[12])
        assert day12_row["return"] == pytest.approx(-0.20, abs=1e-4), (label, day12_row)
        assert day12_row["bench"] == pytest.approx(-0.20, abs=1e-9), (label, day12_row)
    assert rec_q["metrics"]["net_return"] == pytest.approx(rec_c["metrics"]["net_return"], abs=1e-6)

    # 2. Late liquidation (Day 15 @ 2.0) + revision (Day 18 @ 4.0): prefix-invariant pending Days 12-14, exact cash delta on Day 18!
    def late_rev_attrs(dates, code):
        return [
            dict(instrument=code, field="delisted", value=True, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[12]}T08:00:00+08:00"),
            dict(instrument=code, field="liquidation_price", value=2.0, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[15]}T08:00:00+08:00"),
            dict(instrument=code, field="liquidation_price", value=4.0, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[18]}T14:00:00+08:00"),
        ]
    _, _, _, rec_lr_q, aud_lr_q = build_and_run(late_rev_attrs, "qlib")
    _, _, _, rec_lr_c, aud_lr_c = build_and_run(late_rev_attrs, "cerebro")
    for label, rec, aud in (("qlib-late", rec_lr_q, aud_lr_q), ("cerebro-late", rec_lr_c, aud_lr_c)):
        assert aud["numeric_checks_passed"], (label, aud["checks"], aud["exceptions"])
        assert aud["checks"]["delisting_settlements"] is True
        assert [ev["event_type"] for ev in rec["delisting_settlements"]] == [
            "delisting_settlement",
            "delisting_settlement_revision",
        ]
        assert [ev["date"] for ev in rec["delisting_settlements"]] == [dates[15], dates[18]]
        assert rec["delisting_settlements"][0]["boundary"] == "open"
        assert rec["delisting_settlements"][1]["boundary"] == "close"
        # Days 12..14 stay pending settlement (0% NAV change, stock still held!)
        for pending_day in dates[12:15]:
            d_row = next(r for r in rec["daily"] if r["date"] == pending_day)
            p_row = next(p for p in rec["positions"] if p["date"] == pending_day)
            assert d_row["return"] == pytest.approx(0.0, abs=1e-9)
            assert target in p_row["stocks"]
        # Day 15 settles at 2.0 (-20%), Day 18 revision +2.0/share (+5% of original NAV -> +0.05/0.80 = +6.25%!)
        assert next(r for r in rec["daily"] if r["date"] == dates[15])["return"] == pytest.approx(-0.20, abs=1e-4)
        assert next(r for r in rec["daily"] if r["date"] == dates[18])["return"] == pytest.approx(0.05 / 0.80, abs=1e-4)
        assert target not in next(p for p in rec["positions"] if p["date"] == dates[15])["stocks"]
    assert rec_lr_q["metrics"]["net_return"] == pytest.approx(rec_lr_c["metrics"]["net_return"], abs=1e-6)

    # 3. Unknown liquidation (pending settlement) + total wipeout (0.0) + residual bar on delist day:
    def pending_attrs(dates, code):
        return [
            dict(instrument=code, field="delisted", value=True, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[12]}T08:00:00+08:00"),
        ]
    _, _, _, rec_pend, aud_pend = build_and_run(pending_attrs, "qlib", keep_residual_day=True)
    assert aud_pend["numeric_checks_passed"], (aud_pend["checks"], aud_pend["exceptions"])
    assert rec_pend["delisting_settlements"] == []
    # Residual bar close=6.0 realized on Day 12 (-10% portfolio), then carried as pending settlement on Day 13+!
    assert next(r for r in rec_pend["daily"] if r["date"] == dates[12])["return"] == pytest.approx(-0.10, abs=1e-4)
    assert target in next(p for p in rec_pend["positions"] if p["date"] == dates[20])["stocks"]
    assert rec_pend["risk_audit"]["forced_breaches"] >= 1
    assert any(b.get("forced") and "delisted" in (b.get("cause") or "") for b in rec_pend["risk_audit"]["breaches"])

    def wipeout_attrs(dates, code):
        return [
            dict(instrument=code, field="delisted", value=True, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[12]}T08:00:00+08:00"),
            dict(instrument=code, field="liquidation_price", value=0.0, effective_at=f"{dates[12]}T00:00:00+08:00", available_at=f"{dates[15]}T08:00:00+08:00"),
        ]
    _, _, meta_w, rec_w, aud_w = build_and_run(wipeout_attrs, "qlib")
    assert aud_w["numeric_checks_passed"]
    assert next(r for r in rec_w["daily"] if r["date"] == dates[15])["return"] == pytest.approx(-0.25, abs=1e-4)
    assert target not in next(p for p in rec_w["positions"] if p["date"] == dates[15])["stocks"]
    # Prefix invariance check on equal_weight_returns: truncating at Day 12 produces exact Day 12 return as full horizon
    full_f = app.datasets.frame(meta_w["id"])
    full_r = app.datasets.pit_attributes(meta_w["id"])
    full_pool = select(full_f, full_r, UniverseSpec(require_member=True), "cn", metadata=meta_w)
    short_f = full_f[full_f.date <= dates[12]].copy()
    short_pool = select(short_f, full_r, UniverseSpec(require_member=True), "cn", metadata=meta_w)
    assert equal_weight_returns(short_f, short_pool).loc[dates[12]] == pytest.approx(
        equal_weight_returns(full_f, full_pool).loc[dates[12]]
    )


def test_cx_ra_22_clock_and_cx_ra_period_regression(app):
    """CX-RA-22-CLOCK (US clock in resolve_bitemporal_versions + explicit TZ) &
    CX-RA-PERIOD (superseded ancestor effective_at never shadows a later live fiscal period)."""
    from raqs.data import simulated_market
    from raqs.universe import dataset_clock_context, normalize_attributes, resolve_bitemporal_versions

    # --- CX-RA-22-CLOCK ---
    sym = "TEST001"
    d = "2024-01-09"
    cn_clock = {"timeframe": "day", "compression": 1, "timezone": "Asia/Shanghai", "bar_label": "start", "sessions": ["09:30-11:30", "13:00-15:00"]}
    us_vals = [
        dict(instrument=sym, field="net_income", value=100.0, available_at=f"{d}T00:30:00-05:00", effective_at="2023-12-31T00:00:00-05:00", fiscal_period="2023FY", revision_id="A", report_type="annual"),
        dict(instrument=sym, field="net_income", value=80.0, available_at=f"{d}T15:30:00-05:00", effective_at="2023-12-31T00:00:00-05:00", fiscal_period="2023FY", revision_id="B", supersedes="A", report_type="annual"),
    ]
    rows = normalize_attributes(pd.DataFrame(us_vals))
    for c in (cn_clock, None, dataset_clock_context({"source": {"clock": cn_clock}}, region="us")[1]):
        state = resolve_bitemporal_versions(rows, d, instrument=sym, region="us", boundary="close", clock=c)
        assert state["as_of_utc"] == "2024-01-09T21:00:00.000000+00:00"
        assert state["latest"][sym]["net_income"]["value"] == pytest.approx(80.0)
    # Explicit timezone-aware as_of MUST stay verbatim (e.g. 14:00 EST -> before 15:30 EST revision -> 100.0)
    explicit = resolve_bitemporal_versions(rows, f"{d}T14:00:00-05:00", instrument=sym, region="us", clock=cn_clock)
    assert explicit["as_of_utc"] == "2024-01-09T19:00:00.000000+00:00"
    assert explicit["latest"][sym]["net_income"]["value"] == pytest.approx(100.0)

    # --- CX-RA-PERIOD ---
    frame, src = simulated_market(91, assets=4, days=10)
    dates = sorted(frame.date.unique())
    code = sorted(frame.instrument.unique())[0]
    base = dict(instrument=code, field="net_income", report_type="quarterly", disclosure_source="exchange_filing")
    for same, delayed in ((True, False), (False, True), (False, False)):
        for ancestor_late in (False, True):
            old = {**base, "revision_id": "q1a", "value": 20.0, "effective_at": ("2021-07-05" if ancestor_late else "2021-03-31") + "T00:00:00+08:00", "available_at": f"{dates[0]}T08:00:00+08:00", "fiscal_period": "2021Q1"}
            p2 = {**base, "revision_id": "q2", "value": 45.0, "effective_at": "2021-06-30T00:00:00+08:00", "available_at": f"{dates[0 if same else 1]}T08:00:00+08:00", "fiscal_period": "2021Q2"}
            corr = {**base, "revision_id": "q1c", "supersedes": "q1a", "value": 16.0, "effective_at": "2021-03-31T00:00:00+08:00", "available_at": f"{dates[0 if (same or not delayed) else 2]}T08:00:00+08:00", "fiscal_period": "2021Q1"}
            for rev_order in (False, True):
                batch = [old, p2, corr][::-1] if rev_order else [old, p2, corr]
                norm = normalize_attributes(pd.DataFrame(batch))
                selected = select(frame, norm, UniverseSpec(), "cn")
                sub = selected[selected.instrument == code].set_index("date")
                res = resolve_bitemporal_versions(norm, dates[3], instrument=code, field="net_income", region="cn")
                assert sub.loc[dates[3], "attribute_versions"]["net_income"]["revision_id"] == "q2"
                assert float(sub.at[dates[3], "net_income"]) == pytest.approx(45.0)
                assert res["latest"][code]["net_income"]["revision_id"] == "q2"
                # Pre-correction history preserved: when delayed=True and ancestor_late=True, day 1 still sees q1a (20.0) before q1c arrives on day 2!
                if delayed and ancestor_late:
                    assert float(sub.at[dates[1], "net_income"]) == pytest.approx(20.0)
