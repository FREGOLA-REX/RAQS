"""L0 Read-Only In-Process DuckDB Analytical Query + Study ScopeFilter tests (roadmap §3.6)."""

from __future__ import annotations

import re

import pandas as pd
import pytest
from conftest import admit
from fastapi.testclient import TestClient

from raqs.analytical import _filter_bars_for_study, execute_analytical_query, validate_readonly_sql
from raqs.contracts import Candidate, LearningRequest, Protocol, Refusal, TaskRequest
from raqs.data import simulated_market
from raqs.service import create_service

_CITATION_RE = re.compile(r"^(?:art|run|study|data)-[A-Za-z0-9_-]+:[A-Za-z0-9_~./%+-]+$")


def test_sql_readonly_validation_and_sandbox_escape_refusals(app, market):
    # Forbidden mutation, DDL, multi-statement, and external-access patterns must be refused before execution.
    forbidden = [
        "DROP TABLE bars",
        "DELETE FROM bars WHERE close > 0",
        "INSERT INTO bars (date) VALUES ('2022-01-01')",
        "UPDATE bars SET close = 0",
        "CREATE TABLE hack AS SELECT 1",
        "ALTER TABLE bars ADD COLUMN x INT",
        "ATTACH '/tmp/leak.duckdb' AS leak",
        "COPY bars TO '/tmp/leak.csv'",
        "PRAGMA database_list",
        "SET enable_external_access = true",
        "SELECT COUNT(*) FROM bars; DROP TABLE bars",
        "SELECT * FROM read_csv('/etc/passwd')",
        "SELECT * FROM read_csv_auto('/etc/passwd')",
        "SELECT * FROM read_parquet('/tmp/secret.parquet')",
        "SELECT * FROM from_csv_auto('/etc/passwd')",
        "SELECT * FROM duckdb_settings()",
        "SELECT * FROM duckdb_tables()",
        "SELECT * FROM pragma_database_list()",
        "SELECT getenv('HOME')",
        "SELECT current_setting('enable_external_access')",
        "WITH cte AS (SELECT 1) DELETE FROM bars",
        "SELECT 'unterminated",
        "SELECT /* unterminated comment 1",
    ]
    for bad in forbidden:
        with pytest.raises(Refusal) as exc_info:
            validate_readonly_sql(bad)
        assert exc_info.value.code in {
            "analytical_sql_readonly",
            "analytical_sql_syntax",
            "analytical_sql_invalid",
        }, f"Unexpected refusal code for {bad!r}: {exc_info.value}"

    # Legitimate SELECT, CTE, comments, REPLACE() scalar, window functions, and quantiles must succeed.
    res = execute_analytical_query(
        app.store,
        app.datasets,
        dataset_id=market["id"],
        sql="""
        -- Comment with semicolon ; and DROP TABLE inside comment is ignored
        WITH ret AS (
          SELECT
            REPLACE(instrument, 'A', 'X') AS alias_inst,
            date,
            close,
            (close / NULLIF(LAG(close) OVER (PARTITION BY instrument ORDER BY date), 0) - 1.0) AS r
          FROM bars
        )
        SELECT
          alias_inst,
          COUNT(*) AS n_bars,
          ROUND(PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY r), 6) AS p90_ret
        FROM ret
        GROUP BY alias_inst
        ORDER BY alias_inst;
        """,
        limit=3,
    )
    assert res["scope"] == "workspace"
    assert res["readonly_enforced"] is True
    assert res["external_access_disabled"] is True
    assert res["returned_rows"] == 3
    assert res["truncated"] is True
    assert _CITATION_RE.match(res["evidence_ref"])

    # Runaway query must be cleanly interrupted by bounded timeout (use real per-row work so DuckDB can't optimize to O(1)).
    with pytest.raises(Refusal) as timeout_exc:
        execute_analytical_query(
            app.store,
            app.datasets,
            dataset_id=market["id"],
            sql="SELECT SUM(LENGTH(sha256(CAST(a.range * 1000000 + b.range AS VARCHAR)))) FROM range(50000) a CROSS JOIN range(50000) b",
            timeout_s=0.5,
        )
    assert timeout_exc.value.code == "analytical_timeout"


def test_filter_bars_for_study_strips_late_available_at():
    df = pd.DataFrame(
        [
            {"date": "2022-03-01", "instrument": "S1", "close": 10.0, "available_at": "2022-03-01T15:00:00+08:00"},
            {"date": "2022-03-02", "instrument": "S1", "close": 11.0, "available_at": "2022-06-15T09:00:00+08:00"},
            {"date": "2022-03-03", "instrument": "S1", "close": 12.0, "available_at": None},
        ]
    )
    cutoff = pd.Timestamp("2022-05-01T07:00:00Z")
    filtered = _filter_bars_for_study(df, cutoff)
    assert list(filtered["date"]) == ["2022-03-01", "2022-03-03"]


def test_study_scope_filter_zero_holdout_leakage_and_cross_study_isolation(app):
    frame, source = simulated_market(seed=91, assets=6, days=120)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    search_end = dates[79]
    accept_start = dates[80]

    # Bitemporal attributes:
    # 1. Pre-cutoff valid row (effective & available before search_end)
    # 2. Look-ahead trap (effective before search_end, but disclosed AFTER search_end)
    # 3. Post-cutoff future row (effective & available inside accept holdout)
    early_ts = f"{dates[10]}T09:00:00+08:00"
    late_avail_ts = f"{accept_start}T09:00:00+08:00"
    attrs = [
        {"instrument": codes[0], "field": "tag", "value": "VISIBLE_IN_SEARCH", "effective_at": early_ts, "available_at": early_ts},
        {"instrument": codes[0], "field": "tag", "value": "HOLDOUT_LATE_DISCLOSURE", "effective_at": early_ts, "available_at": late_avail_ts},
        {"instrument": codes[1], "field": "tag", "value": "HOLDOUT_FUTURE_EVENT", "effective_at": late_avail_ts, "available_at": late_avail_ts},
    ]
    ds = app.datasets.register(
        frame,
        source,
        attributes=pd.DataFrame(attrs),
        attributes_source={"kind": "simulated", "name": "Bitemporal scope test"},
    )
    other_frame, other_source = simulated_market(seed=99, assets=4, days=90)
    other_ds = app.datasets.register(other_frame, other_source)

    protocol = Protocol(
        train_end=dates[29],
        search_start=dates[30],
        search_end=search_end,
        accept_start=accept_start,
        accept_end=dates[-1],
    )
    req = TaskRequest(objective="ScopeFilter isolation check", dataset=ds["id"], protocol=protocol)
    study1 = admit(app, req)
    study2 = admit(app, req)

    cand = Candidate(name="mom-5", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    s1_bt = study1.call("backtest.run", {"candidate": cand.model_dump(mode="json")})
    s2_bt = study2.call("backtest.run", {"candidate": cand.model_dump(mode="json")})
    s1_receipt = app.store.artifact(s1_bt["artifact_id"], task_id=study1.id)
    accept_art = app.store.put(s1_receipt, kind="backtest", task_id=study1.id, scope="accept")

    # Learning study for verifying learning studies are refused from raw market analytical SQL.
    study1_done = admit(app, req)
    desc = study1_done.call("data.describe")
    study1_done.finish("Completed study for learning source", [desc["evidence_ref"]])
    learning_study = admit(
        app,
        LearningRequest(objective="Learning scope isolation", source_tasks=(study1_done.id,)),
    )

    # 1. Workspace sees full 120 dates and all 3 bitemporal attribute rows.
    ws_bars = execute_analytical_query(
        app.store,
        app.datasets,
        dataset_id=ds["id"],
        sql="SELECT MAX(date) AS max_d, COUNT(DISTINCT date) AS n_days FROM bars",
    )
    assert ws_bars["rows"][0]["max_d"] == dates[-1]
    assert ws_bars["rows"][0]["n_days"] == 120

    ws_attrs = execute_analytical_query(
        app.store,
        app.datasets,
        dataset_id=ds["id"],
        sql="SELECT value FROM attributes ORDER BY value",
    )
    assert len(ws_attrs["rows"]) == 3

    # 2. Study 1 physically CANNOT see any bars past search_end or any late/future attributes!
    st_schema = execute_analytical_query(app.store, app.datasets, study_id=study1.id)
    assert st_schema["scope"] == "study_search"
    assert st_schema["through"] == search_end
    assert st_schema["dataset_id"] == ds["id"]
    assert {t["name"] for t in st_schema["tables"]} == {"bars", "attributes"}

    st_bars = execute_analytical_query(
        app.store,
        app.datasets,
        study_id=study1.id,
        sql="SELECT MAX(date) AS max_d, COUNT(DISTINCT date) AS n_days FROM bars",
    )
    assert st_bars["rows"][0]["max_d"] <= search_end
    assert st_bars["rows"][0]["n_days"] == 80

    st_attrs = execute_analytical_query(
        app.store,
        app.datasets,
        study_id=study1.id,
        sql="SELECT value FROM attributes",
    )
    assert [r["value"] for r in st_attrs["rows"]] == ["VISIBLE_IN_SEARCH"]

    # 3. Study 1 cannot read another dataset, its own accept holdout artifact, or Study 2's artifact/run.
    with pytest.raises(Refusal) as exc_ds:
        execute_analytical_query(app.store, app.datasets, study_id=study1.id, dataset_id=other_ds["id"], sql="SELECT COUNT(*) FROM bars")
    assert exc_ds.value.code == "sealed_evidence"

    with pytest.raises(Refusal) as exc_acc:
        execute_analytical_query(app.store, app.datasets, study_id=study1.id, artifact_id=accept_art, sql="SELECT COUNT(*) FROM fills")
    assert exc_acc.value.code == "sealed_evidence"

    with pytest.raises(Refusal) as exc_other_art:
        execute_analytical_query(app.store, app.datasets, study_id=study1.id, artifact_id=s2_bt["artifact_id"], sql="SELECT COUNT(*) FROM fills")
    assert exc_other_art.value.code == "artifact_owner"

    with pytest.raises(Refusal) as exc_other_run:
        execute_analytical_query(app.store, app.datasets, study_id=study1.id, artifact_id=s2_bt["run_id"], sql="SELECT COUNT(*) FROM fills")
    assert exc_other_run.value.code == "unknown_artifact"

    # 4. Learning study is refused.
    with pytest.raises(Refusal) as exc_learn:
        execute_analytical_query(app.store, app.datasets, study_id=learning_study.id, sql="SELECT 1")
    assert exc_learn.value.code == "sealed_evidence"

    # 5. Study 1 CAN join its own search backtest fills with its pre-filtered bars (max bars date <= search_end).
    joined = execute_analytical_query(
        app.store,
        app.datasets,
        study_id=study1.id,
        artifact_id=s1_bt["run_id"],
        include_dataset=True,
        sql="""
        SELECT
          COUNT(*) AS n_joined,
          MAX(b.date) AS max_bar_date,
          SUM(f.fee) AS total_fee
        FROM fills f
        JOIN bars b ON f.date = b.date AND f.instrument = b.instrument
        """,
    )
    assert joined["scope"] == "study_search"
    assert joined["rows"][0]["n_joined"] > 0
    assert joined["rows"][0]["max_bar_date"] <= search_end


def test_backtest_and_factor_sql_accuracy_and_http_endpoint(app, market, research_request, candidate):
    from raqs.capabilities.workspace import _performance

    study = admit(app, research_request)
    bt = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    fa = study.call("factor.analyze", {"candidate": candidate.model_dump(mode="json")})

    # Ground truth directly from RAQS canonical _performance().
    meta = app.store.artifact_meta(bt["artifact_id"])
    receipt = app.store.artifact(bt["artifact_id"], task_id=study.id)
    perf = _performance(bt["artifact_id"], meta["sha256"], receipt)
    fills = perf["fills"]
    expected_fees: dict[str, float] = {}
    for row in fills:
        inst = row["instrument"]
        expected_fees[inst] = expected_fees.get(inst, 0.0) + float(row.get("fee") or 0.0)

    # SQL aggregation over backtest fills matches Python ground truth to < 1e-9.
    sql_res = execute_analytical_query(
        app.store,
        app.datasets,
        artifact_id=bt["artifact_id"],
        sql="SELECT instrument, COUNT(*) AS fill_cnt, SUM(fee) AS total_fee FROM fills GROUP BY instrument ORDER BY instrument",
    )
    assert sql_res["artifact_id"] == bt["artifact_id"]
    assert sql_res["artifact_kind"] == "backtest"
    for row in sql_res["rows"]:
        inst = row["instrument"]
        assert abs(row["total_fee"] - expected_fees[inst]) < 1e-9

    # Factor analysis views (`factor_daily`) match canonical factor daily IC mean.
    fa_receipt = app.store.artifact(fa["artifact_id"], task_id=study.id)
    daily = fa_receipt["factors"]["daily"]
    valid_ics = [float(r["ic"]) for r in daily if r.get("ic") is not None]
    fa_res = execute_analytical_query(
        app.store,
        app.datasets,
        artifact_id=fa["artifact_id"],
        sql="SELECT COUNT(ic) AS n_ic, AVG(ic) AS mean_ic FROM factor_daily",
    )
    assert fa_res["artifact_kind"] == "factor_analysis"
    assert fa_res["rows"][0]["n_ic"] == len(valid_ics)
    if valid_ics:
        assert abs(fa_res["rows"][0]["mean_ic"] - (sum(valid_ics) / len(valid_ics))) < 1e-9

    # HTTP POST /v1/analytical/query endpoint contract (200 ok + 400 refusals).
    with TestClient(create_service(app.store.root, app.settings)) as client:
        ok = client.post(
            "/v1/analytical/query",
            json={
                "artifact_id": bt["artifact_id"],
                "include_dataset": True,
                "sql": "SELECT COUNT(*) AS n_fills, SUM(f.quantity / NULLIF(b.volume, 0)) AS part_sum FROM fills f JOIN bars b ON f.date = b.date AND f.instrument = b.instrument",
            },
        )
        assert ok.status_code == 200, ok.text
        body = ok.json()
        assert body["rows"][0]["n_fills"] == len(fills)
        assert _CITATION_RE.match(body["evidence_ref"])

        bad_sql = client.post(
            "/v1/analytical/query",
            json={"dataset_id": market["id"], "sql": "DROP TABLE bars"},
        )
        assert bad_sql.status_code == 422
        assert bad_sql.json()["code"] == "analytical_sql_readonly"

        accept_art = app.store.put(receipt, kind="backtest", task_id=study.id, scope="accept")
        sealed = client.post(
            "/v1/analytical/query",
            json={"study_id": study.id, "artifact_id": accept_art, "sql": "SELECT COUNT(*) FROM fills"},
        )
        assert sealed.status_code == 422
        assert sealed.json()["code"] == "sealed_evidence"


def test_ra_v2_01_baostock_mixed_bool_float_attributes_never_crash_duckdb(app):
    """RA-V2-01 (Q-RAQS-BA-01): BaoStock datasets whose only remaining PIT attributes are mixed bool + float must never crash DuckDB."""
    frame, source = simulated_market(seed=201, assets=4, days=20)
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    rows = []
    for code in codes:
        # Legacy current_only industry (stripped by pit_attributes), leaving ONLY tradable(bool), st(bool), market_cap(float).
        rows.append({"instrument": code, "field": "industry", "value": "Manufacturing", "effective_at": f"{dates[0]}T00:00:00+08:00", "available_at": f"{dates[0]}T00:00:00+08:00"})
        rows.append({"instrument": code, "field": "tradable", "value": True, "effective_at": f"{dates[0]}T00:00:00+08:00", "available_at": f"{dates[0]}T00:00:00+08:00"})
        rows.append({"instrument": code, "field": "st", "value": False, "effective_at": f"{dates[0]}T00:00:00+08:00", "available_at": f"{dates[0]}T00:00:00+08:00"})
        rows.append({"instrument": code, "field": "market_cap", "value": 1.25e10, "effective_at": f"{dates[0]}T15:00:00+08:00", "available_at": f"{dates[0]}T15:00:00+08:00"})
    baostock_meta = app.datasets.register(
        frame,
        {
            **source,
            "kind": "public",
            "limitations": ["Industry is the current CSRC classification applied to the whole period, not point-in-time"],
        },
        attributes=pd.DataFrame(rows),
        attributes_source={
            "kind": "public",
            "name": "BaoStock-shaped mixed bool+float attributes",
            "industry_classification": "CSRC (current, descriptive only)",
            "field_provenance": {
                "tradable": {"pit_grade": "pit_verified", "pit_eligible": True},
                "st": {"pit_grade": "pit_verified", "pit_eligible": True},
                "market_cap": {"pit_grade": "pit_proxy", "pit_eligible": True},
                "industry": {"pit_grade": "current_only", "pit_eligible": False, "descriptive_only": True},
            },
        },
    )

    # 1. Schema discovery (sql=None) succeeds cleanly
    schema = execute_analytical_query(app.store, app.datasets, dataset_id=baostock_meta["id"], sql=None)
    assert {t["name"] for t in schema["tables"]} == {"bars", "attributes"}

    # 2. Query touching only bars succeeds cleanly
    bars_res = execute_analytical_query(
        app.store,
        app.datasets,
        dataset_id=baostock_meta["id"],
        sql="SELECT COUNT(*) AS n FROM bars",
    )
    assert bars_res["rows"][0]["n"] == len(frame)

    # 3. Query touching attributes sees PIT fields only (no current_only industry) and supports TRY_CAST cleanly
    attr_res = execute_analytical_query(
        app.store,
        app.datasets,
        dataset_id=baostock_meta["id"],
        sql="""
        SELECT
          field,
          COUNT(*) AS n,
          MAX(TRY_CAST(value AS DOUBLE)) AS max_num,
          BOOL_OR(TRY_CAST(value AS BOOLEAN)) AS any_true
        FROM attributes
        GROUP BY field
        ORDER BY field
        """,
    )
    by_field = {row["field"]: row for row in attr_res["rows"]}
    assert set(by_field) == {"market_cap", "st", "tradable"}
    assert by_field["market_cap"]["max_num"] == pytest.approx(1.25e10)
    assert by_field["tradable"]["any_true"] is True
    assert by_field["st"]["any_true"] is False


def test_ra_v2_06b_us_daily_study_cutoff_ignores_default_cn_sessions(app):
    """RA-V2-06(b) (Q-RAQS-BA-05): US daily snapshot with MarketClock default CN sessions must cut off at 16:00 EDT (20:00 UTC), not 15:00 EDT."""
    from raqs.analytical import _study_cutoff

    frame, source = simulated_market(seed=206, assets=3, days=40)
    old_dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    # Summer EDT dates: 15:30 EDT = 19:30 UTC (before 16:00 EDT close -> MUST BE VISIBLE), 16:05 EDT = 20:05 UTC (after close -> MUST BE STRIPPED)
    new_dates = pd.bdate_range("2024-05-20", periods=len(old_dates)).strftime("%Y-%m-%d")
    frame["date"] = frame["date"].map(dict(zip(old_dates, new_dates)))
    dates = sorted(frame.date.unique())
    search_end = dates[29]
    accept_start = dates[30]
    attrs = [
        {"instrument": codes[0], "field": "tag", "value": "BEFORE_US_CLOSE", "effective_at": f"{search_end}T15:30:00-04:00", "available_at": f"{search_end}T15:30:00-04:00"},
        {"instrument": codes[0], "field": "tag", "value": "AFTER_US_CLOSE", "effective_at": f"{search_end}T16:05:00-04:00", "available_at": f"{search_end}T16:05:00-04:00"},
    ]
    # Simulate Pydantic MarketClock normalization inserting default CN sessions into a US daily clock
    us_ds = app.datasets.register(
        frame,
        {
            **source,
            "region": "us",
            "clock": {
                "timeframe": "day",
                "timezone": "America/New_York",
                "sessions": ["09:30-11:30", "13:00-15:00"],
            },
        },
        attributes=pd.DataFrame(attrs),
        attributes_source={"kind": "simulated", "name": "US daily clock test"},
    )
    cutoff_utc, _ = _study_cutoff(app.datasets, us_ds["id"], search_end)
    assert cutoff_utc.endswith("T20:00:00.000000+00:00"), f"Expected US EDT 16:00 close (20:00 UTC), got {cutoff_utc}"

    protocol = Protocol(
        region="us",
        train_end=dates[9],
        search_start=dates[10],
        search_end=search_end,
        accept_start=accept_start,
        accept_end=dates[-1],
    )
    study = admit(app, TaskRequest(objective="US daily cutoff check", dataset=us_ds["id"], protocol=protocol))
    res = execute_analytical_query(app.store, app.datasets, study_id=study.id, sql="SELECT value FROM attributes ORDER BY value")
    assert [row["value"] for row in res["rows"]] == ["BEFORE_US_CLOSE"]
