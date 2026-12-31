"""Comprehensive adversarial test suite for FD-P0, FD-P1, and Portage dogfood fixes DF-01..DF-05.

Covers:
- FD-P0: Single-exit `Datasets.expression_fields()` (with `<= through` cutoff), panel-vs-attribute
  `data_field_collision` refusal, `+/-inf` refusal & legal `NaN` acceptance, missing/`unknown` unit
  fail-closed rejection, `back_adjusted()` VWAP identity (`($amount/$volume)/$close == vwap_raw/close_raw`),
  Qlib lazy on-demand `.bin` materialization + in-memory frame `neutralize`, DuckDB `analytical.py`
  stripping non-PIT panel columns while exposing PIT extras.
- DF-01: Missing/malformed `tradestatus` & `isST` become `None` (never `False`), excluded fail-closed.
- DF-02: Post-close rollover across National Day holiday & `require_calendar_cover=True` fail-closed.
- DF-03: Financial/disclosure attributes missing explicit `available_at` fail closed (`attribute_time`).
- DF-04: Disclosed-early / effective-later Q1 restatement does NOT clobber Q2 growth (`+50%`, not `-25%`).
- DF-05: Barra structural risk WLS handles pre-disclosure all-NaN/zero-variance Tier-B columns without
  collapsing early cross-sections, unlocks all 10 styles (`omitted_styles == []`), and is prefix-invariant.
- FD-P1: BaoStock 8 quarterly/express/forecast tables, announcement-day 15:00 zero leakage, early
  forecast (`pubDate < statDate`) immediate availability & formal-chain isolation, Express -> Formal
  `supersedes` + stale-express drop, hand-verified YTD -> SQ/TTM/YoY/SUE arithmetic, dual-track
  valuations (`provider_raw` `pit_proxy` vs `raqs_pit_formula` `pit_verified`, non-positive denominator
  resetting carried state to `None`), incremental overlap-lookback bit-identical parity, and
  `attributes` Parquet cache round-trip + 1-byte tamper fail-closed fallback.
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd
import pytest

from raqs import data as data_mod
from raqs.analytical import _register_dataset_views
from raqs.backtest import check_expressions
from raqs.capabilities.workspace import describe_dataset
from raqs.context import WorkspaceContext
from raqs.contracts import Candidate, Neutralize, Protocol, Refusal, UniverseSpec
from raqs.factor_risk import build_structural_risk_model
from raqs.filing_alpha import build_filing_pit_attributes, post_close_rollover
from raqs.fundamentals import (
    derive_causal_fundamentals,
    parse_fiscal_period,
)
from raqs.market_data import fetch_market
from raqs.universe import field_pit_status, normalize_attributes, select


def _make_daily_panel(
    days: list[str],
    instruments: list[str],
    *,
    extra_cols: bool = True,
    non_pit_col: bool = False,
) -> tuple[pd.DataFrame, dict]:
    rows = []
    for idx_i, inst in enumerate(instruments):
        base = 10.0 + idx_i * 3.0
        for idx_d, day in enumerate(days):
            close = base + idx_d * 0.05
            vol = 1_000_000.0 + idx_i * 100_000.0
            row: dict = {
                "date": day,
                "instrument": inst,
                "open": close - 0.05,
                "high": close + 0.15,
                "low": close - 0.15,
                "close": close,
                "volume": vol,
            }
            if extra_cols:
                # Raw VWAP = close * 1.002
                row["amount"] = vol * close * 1.002
                row["turn"] = 0.5 + 0.05 * idx_i + 0.002 * idx_d
                row["pct_chg"] = 0.4 + 0.01 * idx_i
                row["pe_ttm"] = 12.0 + idx_i * 2.0
                row["pb_mrq"] = 1.5 + idx_i * 0.3
            if non_pit_col:
                row["concept_rank"] = float(idx_i + 1)
            rows.append(row)
    col_pit: dict = {}
    if extra_cols:
        col_pit.update(
            {
                "amount": {
                    "pit_grade": "pit_verified",
                    "pit_eligible": True,
                    "unit": "CNY_yuan",
                    "currency": "CNY",
                    "missing_policy": "nan_allowed_no_ffill",
                    "formula_version": "provider_raw_v1",
                },
                "turn": {
                    "pit_grade": "pit_verified",
                    "pit_eligible": True,
                    "unit": "percent",
                    "currency": "none",
                    "missing_policy": "nan_allowed_no_ffill",
                    "formula_version": "provider_raw_v1",
                },
                "pct_chg": {
                    "pit_grade": "pit_verified",
                    "pit_eligible": True,
                    "unit": "percent",
                    "currency": "none",
                    "missing_policy": "nan_allowed_no_ffill",
                    "formula_version": "provider_raw_v1",
                },
                "pe_ttm": {
                    "pit_grade": "pit_proxy",
                    "pit_eligible": True,
                    "valuation_origin": "provider_raw",
                    "unit": "ratio",
                    "currency": "none",
                    "missing_policy": "nan_allowed_no_ffill",
                    "formula_version": "baostock.provider_raw.v1",
                },
                "pb_mrq": {
                    "pit_grade": "pit_proxy",
                    "pit_eligible": True,
                    "valuation_origin": "provider_raw",
                    "unit": "ratio",
                    "currency": "none",
                    "missing_policy": "nan_allowed_no_ffill",
                    "formula_version": "baostock.provider_raw.v1",
                },
            }
        )
    if non_pit_col:
        col_pit["concept_rank"] = {
            "pit_grade": "current_only",
            "pit_eligible": False,
            "descriptive_only": True,
            "unit": "rank",
            "currency": "none",
        }
    source = {
        "name": "FD-P0 test daily panel",
        "kind": "public",
        "region": "cn",
        "adjustment": "raw",
        **({"column_pit": col_pit} if col_pit else {}),
    }
    return pd.DataFrame(rows), source


def _base_attributes(days: list[str], instruments: list[str], extra_attrs: list[dict] | None = None) -> tuple[pd.DataFrame, dict]:
    records = []
    first_day = days[0]
    for idx_i, inst in enumerate(instruments):
        records.append(
            {
                "instrument": inst,
                "field": "member",
                "value": True,
                "effective_at": f"{first_day}T00:00:00+08:00",
                "available_at": f"{first_day}T00:00:00+08:00",
            }
        )
        records.append(
            {
                "instrument": inst,
                "field": "tradable",
                "value": True,
                "effective_at": f"{first_day}T00:00:00+08:00",
                "available_at": f"{first_day}T00:00:00+08:00",
            }
        )
        records.append(
            {
                "instrument": inst,
                "field": "st",
                "value": False,
                "effective_at": f"{first_day}T00:00:00+08:00",
                "available_at": f"{first_day}T00:00:00+08:00",
            }
        )
        records.append(
            {
                "instrument": inst,
                "field": "market_cap",
                "value": float((idx_i + 1) * 5e9),
                "effective_at": f"{first_day}T15:00:00+08:00",
                "available_at": f"{first_day}T15:00:00+08:00",
            }
        )
    if extra_attrs:
        records.extend(extra_attrs)
    attr_source = {
        "name": "FD-P0 test attributes",
        "kind": "public",
        "field_provenance": {
            "member": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            "tradable": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            "st": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            "market_cap": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"},
        },
    }
    return pd.DataFrame(records), attr_source


# ---------------------------------------------------------------------------
# FD-P0 Tests
# ---------------------------------------------------------------------------


def test_fd_p0_single_exit_expression_fields_and_cutoff(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-02-29")]
    insts = ["SH600001", "SH600002", "SZ000001"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True, non_pit_col=True)
    extra_attrs = [
        {
            "instrument": "SH600001",
            "field": "early_metric",
            "value": 1.25,
            "effective_at": "2024-01-02T15:00:00+08:00",
            "available_at": "2024-01-02T15:00:00+08:00",
        },
        {
            "instrument": "SH600001",
            "field": "late_metric",
            "value": 9.5,
            "effective_at": "2024-02-20T15:00:00+08:00",
            "available_at": "2024-02-20T15:00:00+08:00",
        },
    ]
    attrs_df, attrs_src = _base_attributes(days, insts, extra_attrs)
    attrs_src["field_provenance"]["early_metric"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"}
    attrs_src["field_provenance"]["late_metric"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"}

    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    key = meta["id"]

    full_fields = app.datasets.expression_fields(key)
    assert {"amount", "turn", "pct_chg", "pe_ttm", "pb_mrq"} == full_fields["panel_extra"]
    assert "concept_rank" not in full_fields["panel_extra"]
    assert "concept_rank" not in full_fields["all"]
    assert {"market_cap", "early_metric", "late_metric"} <= full_fields["attribute_extra"]

    early_fields = app.datasets.expression_fields(key, through="2024-01-31")
    assert "early_metric" in early_fields["attribute_extra"]
    assert "late_metric" not in early_fields["attribute_extra"]
    assert "late_metric" not in early_fields["all"]

    # data.describe exposes matching expression_fields (and when search_end cutoff is active, hides late_metric).
    ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    desc = describe_dataset(ctx, key)
    assert "turn" in desc["expression_fields"]["panel_extra"]
    assert "concept_rank" not in desc["expression_fields"]["all"]

    # check_expressions accepts PIT panel extras and refuses non-PIT concept_rank.
    ok_cand = Candidate(name="fd-p0-ok", expression="Mean($turn, 5) + ($amount / $volume) / $close")
    check_expressions(app.datasets, key, ok_cand)
    bad_cand = Candidate(name="fd-p0-bad", expression="$concept_rank")
    with pytest.raises(Refusal, match="expression_field"):
        check_expressions(app.datasets, key, bad_cand)


def test_fd_p0_register_rejects_field_collision_and_nonfinite_allows_nan(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-15")]
    insts = ["SH600001", "SH600002"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True)

    # 1. Legal NaN in extended column is accepted.
    frame_nan = frame.copy()
    frame_nan.loc[0, "turn"] = np.nan
    frame_nan.loc[1, "pe_ttm"] = np.nan
    attrs_df, attrs_src = _base_attributes(days, insts)
    meta_ok = app.datasets.register(frame_nan, source, attributes=attrs_df, attributes_source=attrs_src)
    assert "turn" in meta_ok["quality"]["numeric_panel_columns"]

    # 2. +/-inf in extended numeric column fails closed with data_nonfinite.
    frame_inf = frame.copy()
    frame_inf.loc[0, "pe_ttm"] = np.inf
    with pytest.raises(Refusal, match="data_nonfinite"):
        app.datasets.register(frame_inf, source, attributes=attrs_df, attributes_source=attrs_src)

    # 3. Same field in both panel.csv and attributes fails closed with data_field_collision.
    colliding_attrs, coll_src = _base_attributes(
        days,
        insts,
        [
            {
                "instrument": "SH600001",
                "field": "turn",
                "value": 0.9,
                "effective_at": "2024-01-02T15:00:00+08:00",
                "available_at": "2024-01-02T15:00:00+08:00",
            }
        ],
    )
    coll_src["field_provenance"]["turn"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "percent"}
    with pytest.raises(Refusal, match="data_field_collision"):
        app.datasets.register(frame, source, attributes=colliding_attrs, attributes_source=coll_src)


def test_fd_p0_missing_or_unknown_unit_fails_closed(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-12")]
    insts = ["SH600001", "SH600002"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True)
    # Break unit contracts: missing unit on `turn`, unit="unknown" on `pct_chg`.
    source["column_pit"]["turn"] = {"pit_grade": "pit_verified", "pit_eligible": True}
    source["column_pit"]["pct_chg"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "unknown"}
    attrs_df, attrs_src = _base_attributes(days, insts)
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)

    st_turn = field_pit_status(meta, "turn")
    st_pct = field_pit_status(meta, "pct_chg")
    assert st_turn["pit_eligible"] is False
    assert "unit" in str(st_turn.get("invalid_declaration") or "")
    assert st_pct["pit_eligible"] is False
    assert "unit" in str(st_pct.get("invalid_declaration") or "")

    ef = app.datasets.expression_fields(meta["id"])
    assert "turn" not in ef["all"]
    assert "pct_chg" not in ef["all"]
    assert "amount" in ef["panel_extra"]
    with pytest.raises(Refusal, match="expression_field"):
        check_expressions(app.datasets, meta["id"], Candidate(name="fd-p0-missing-unit", expression="$turn"))


def test_fd_p0_back_adjusted_preserves_vwap_identity_and_extra_columns(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-19")]
    insts = ["SH600001", "SH600002"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True)
    ex_date = days[5]
    # Simulate 2-for-1 split on ex_date for SH600001: raw price halves, raw volume doubles, raw amount unchanged!
    mask = (frame["instrument"] == "SH600001") & (frame["date"] >= ex_date)
    for col in ("open", "high", "low", "close"):
        frame.loc[mask, col] = frame.loc[mask, col] / 2.0
    frame.loc[mask, "volume"] = frame.loc[mask, "volume"] * 2.0
    source["adjustment_factors"] = {"SH600001": [["2024-01-02", 1.0], [ex_date, 2.0]], "SH600002": [["2024-01-02", 1.0]]}

    attrs_df, attrs_src = _base_attributes(days, insts)
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    raw = app.datasets.frame(meta["id"], adjusted=False).sort_values(["instrument", "date"]).reset_index(drop=True)
    adj = app.datasets.frame(meta["id"], adjusted=True).sort_values(["instrument", "date"]).reset_index(drop=True)

    # Extended columns MUST stay bit-identical (unscaled) under back-adjustment.
    for col in ("amount", "turn", "pct_chg", "pe_ttm", "pb_mrq"):
        np.testing.assert_allclose(adj[col].to_numpy(dtype=float), raw[col].to_numpy(dtype=float), rtol=0.0, atol=1e-12)

    # OHLC scaled * factor, volume scaled / factor -> ($amount / $volume) / $close === vwap_raw / close_raw!
    vwap_ratio_raw = (raw["amount"] / raw["volume"]) / raw["close"]
    vwap_ratio_adj = (adj["amount"] / adj["volume"]) / adj["close"]
    np.testing.assert_allclose(vwap_ratio_adj.to_numpy(dtype=float), vwap_ratio_raw.to_numpy(dtype=float), rtol=1e-12, atol=1e-12)


def test_fd_p0_qlib_lazy_bin_materialization_and_frame_neutralize(app, tmp_path):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-04-30")]
    insts = ["SH600001", "SH600002", "SZ000001", "SZ000002", "SH600005", "SZ000006"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True)
    extra_attrs = [
        {
            "instrument": inst,
            "field": "roe",
            "value": 0.10 + 0.02 * i,
            "effective_at": f"{days[0]}T15:00:00+08:00",
            "available_at": f"{days[0]}T15:00:00+08:00",
        }
        for i, inst in enumerate(insts)
    ]
    attrs_df, attrs_src = _base_attributes(days, insts, extra_attrs)
    attrs_src["field_provenance"]["roe"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"}
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    key = meta["id"]

    protocol = Protocol(
        train_end=days[25],
        search_start=days[26],
        search_end=days[55],
        accept_start=days[56],
        accept_end=days[-1],
        universe=UniverseSpec(require_member=True, require_tradable=True, exclude_st=True),
    )

    import shutil

    from raqs.contracts import TaskRequest

    task_id = app.create(
        TaskRequest(dataset=key, objective="FD-P0 lazy .bin materialization check", protocol=protocol),
        runtime={"kind": "test", "version": "1"},
    )

    # 1. Pure OHLCV expression -> ZERO extra .bin files written!
    cache_root = app.store.root / "cache"
    if cache_root.exists():
        shutil.rmtree(cache_root)
    cand_ohlcv = Candidate(name="fd-p0-ohlcv", expression="$close / Ref($close, 5) - 1")
    res1 = app.engine.run(task_id, key, protocol, cand_ohlcv, split="search")
    assert res1["metrics"] is not None
    bin_files_1 = {p.name for p in cache_root.rglob("*.bin")}
    assert "close.day.bin" in bin_files_1
    for extra in ("amount", "turn", "pct_chg", "pe_ttm", "pb_mrq", "roe", "market_cap"):
        assert f"{extra}.day.bin" not in bin_files_1, f"unreferenced {extra}.day.bin must NOT be written"

    # 2. Expression references ONLY `$amount`, while `neutralize` reads `turn` from in-memory frame ->
    #    ONLY `amount.day.bin` is written among extras (NOT `turn`, `pe_ttm`, `pb_mrq`, `roe`)!
    if cache_root.exists():
        shutil.rmtree(cache_root)
    cand_amount = Candidate(
        name="fd-p0-amount-neutralize",
        expression="($amount / $volume) / $close - 1",
        processing=[Neutralize(kind="neutralize", fields=["turn"], strength=1.0)],
    )
    res2 = app.engine.run(task_id, key, protocol, cand_amount, split="search")
    assert res2["metrics"] is not None
    bin_files_2 = {p.name for p in cache_root.rglob("*.bin")}
    assert "amount.day.bin" in bin_files_2
    for unused in ("turn", "pct_chg", "pe_ttm", "pb_mrq", "roe", "market_cap"):
        assert f"{unused}.day.bin" not in bin_files_2, f"unused {unused}.day.bin must NOT be written"


def test_fd_p0_duckdb_analytical_strips_non_pit_panel_cols_exposes_pit_extra(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-19")]
    insts = ["SH600001", "SH600002"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True, non_pit_col=True)
    attrs_df, attrs_src = _base_attributes(days, insts)
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)

    tables: dict[str, pd.DataFrame] = {}
    info = _register_dataset_views(
        tables, app.datasets, meta["id"], through=days[-1], cutoff_utc=None, adjusted=True
    )
    cols = set(tables["bars"].columns)
    assert {"amount", "turn", "pct_chg", "pe_ttm", "pb_mrq"} <= cols
    assert "concept_rank" not in cols, "non-PIT panel column MUST be stripped from DuckDB bars view"
    assert "concept_rank" not in info["expression_fields"]["all"]
    assert "turn" in info["expression_fields"]["panel_extra"]


# ---------------------------------------------------------------------------
# DF-01 .. DF-05 Dogfood Root-Fix Tests
# ---------------------------------------------------------------------------


def test_df01_missing_or_malformed_tradestatus_and_st_fail_closed(app):
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-19")]

    class DirtyFlagSource:
        version = "test"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in days if start <= d <= end]

        def members(self, index, day):
            return {"SH600001", "SH600002"}

        def daily(self, name, start, end):
            rows = []
            for idx, day in enumerate(self.trade_days(start, end)):
                ts = "1"
                st = "0"
                if name == "SH600001" and idx == 2:
                    ts = ""  # missing tradestatus
                elif name == "SH600001" and idx == 3:
                    ts = "INVALID"  # malformed tradestatus
                elif name == "SH600001" and idx == 4:
                    st = ""  # missing isST
                elif name == "SH600001" and idx == 5:
                    st = "N/A"  # malformed isST
                elif name == "SH600002" and idx == 6:
                    ts = "0"  # legitimate exchange suspension
                rows.append(
                    {
                        "date": day,
                        "code": name,
                        "open": "10.0",
                        "high": "10.2",
                        "low": "9.8",
                        "close": "10.1",
                        "volume": "0" if ts == "0" else "1000000",
                        "amount": "0" if ts == "0" else "10100000",
                        "turn": "" if ts == "0" else "0.5",
                        "pctChg": "0.0",
                        "tradestatus": ts,
                        "isST": st,
                        "peTTM": "12.5",
                        "pbMRQ": "1.6",
                        "psTTM": "2.1",
                        "pcfNcfTTM": "8.0",
                    }
                )
            return pd.DataFrame(rows)

        def industries(self):
            return {"SH600001": "J66", "SH600002": "J66"}

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0]]

    def _empty_fallback(name, start, end):
        return pd.DataFrame()

    frame, source, attrs_df, attrs_src = fetch_market(
        days[0],
        days[-1],
        index="hs300",
        memberships=[],
        client=DirtyFlagSource,
        fallback=_empty_fallback,
        fallback_factors=lambda n: [["2024-01-02", 1.0]],
    )
    assert source["quality_notes"]["missing_or_malformed_tradestatus"] == 2
    assert source["quality_notes"]["missing_or_malformed_st"] == 2
    # Missing/malformed tradestatus MUST NOT be falsely counted as exchange suspension; only confirmed "0" is.
    assert "SH600001" not in source["suspended_sessions"]
    assert source["suspended_sessions"].get("SH600002") == 1
    # Extended daily columns are preserved with Codex #1/#2 column_pit provenance.
    assert {"amount", "turn", "pct_chg", "pe_ttm", "pb_mrq", "ps_ttm", "pcf_ncf_ttm"} <= set(frame.columns)
    assert source["column_pit"]["pe_ttm"]["valuation_origin"] == "provider_raw"
    assert source["column_pit"]["pe_ttm"]["pit_grade"] == "pit_proxy"

    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    pool = select(
        app.datasets.frame(meta["id"]),
        app.datasets.attributes(meta["id"]),
        UniverseSpec(require_member=True, require_tradable=True, exclude_st=True),
        "cn",
        metadata=meta,
    )
    by_day = pool[pool["instrument"] == "SH600001"].set_index("date")
    # Days 2 & 3 had missing/malformed tradestatus -> fail-closed with missing_tradable (NOT False/True!).
    assert not bool(by_day.loc[days[2], "eligible"]) and "missing_tradable" in by_day.loc[days[2], "reasons"]
    assert not bool(by_day.loc[days[3], "eligible"]) and "missing_tradable" in by_day.loc[days[3], "reasons"]
    # Days 4 & 5 had missing/malformed isST -> fail-closed with missing_st (NOT falsely st=False!).
    assert not bool(by_day.loc[days[4], "eligible"]) and "missing_st" in by_day.loc[days[4], "reasons"]
    assert not bool(by_day.loc[days[5], "eligible"]) and "missing_st" in by_day.loc[days[5], "reasons"]
    # Clean day 1 & day 7 remain eligible.
    assert bool(by_day.loc[days[1], "eligible"])
    assert bool(by_day.loc[days[7], "eligible"])


def test_df02_post_close_rollover_national_day_and_calendar_cover_fail_closed():
    # Real China National Day holiday: 2024-10-01 .. 2024-10-07 closed, resumes 2024-10-08.
    covered_cal = ["2024-09-26", "2024-09-27", "2024-09-30", "2024-10-08", "2024-10-09"]
    res = post_close_rollover(
        "2024-09-30T18:00:00+08:00",
        covered_cal,
        region="cn",
        require_calendar_cover=True,
    )
    assert res["rolled_over"] is True
    assert res["effective_trading_day"] == "2024-10-08"
    assert res["available_at"].startswith("2024-10-08T01:00:00")
    assert res["available_at"].endswith("+00:00")
    assert "calendar_fallback" not in res

    # Truncated calendar ending on 2024-09-30 MUST fail closed when require_calendar_cover=True.
    truncated_cal = ["2024-09-26", "2024-09-27", "2024-09-30"]
    with pytest.raises(Refusal, match="calendar_coverage_insufficient"):
        post_close_rollover(
            "2024-09-30T18:00:00+08:00",
            truncated_cal,
            region="cn",
            require_calendar_cover=True,
        )

    # Permissive mode explicitly discloses weekday-only fallback.
    perm = post_close_rollover(
        "2024-09-30T18:00:00+08:00",
        truncated_cal,
        region="cn",
        require_calendar_cover=False,
    )
    assert perm["calendar_fallback"] == "weekday_only_unverified"


def test_df03_financial_attribute_missing_available_at_fails_closed():
    for marker in (
        {"fiscal_period": "2024Q1"},
        {"report_type": "original"},
        {"disclosure_source": "baostock.profit"},
    ):
        df = pd.DataFrame(
            [
                {
                    "instrument": "SH600001",
                    "field": "net_profit",
                    "value": 1e8,
                    "effective_at": "2024-03-31T15:00:00+08:00",
                    "announced_at": "2024-04-29T18:00:00+08:00",
                    **marker,
                }
            ]
        )
        with pytest.raises(Refusal, match="attribute_time"):
            normalize_attributes(df)


def test_df04_unreleased_restatement_does_not_clobber_q2_growth():
    # Exact PT-P4-DF-01 adversarial case:
    # Q1 original: eff=2024-03-31, avail=2024-04-30, val=100
    # Q1 restatement disclosed early (2024-07-01) but effective LATER (2024-09-01): val=200
    # Q2 original: eff=2024-06-30, avail=2024-08-20, val=150
    # On 2024-08-20, Q1 restatement is NOT yet visible (max(eff, avail)=2024-09-01 > 2024-08-20),
    # so Q2 growth MUST be (150 - 100) / 100 = +0.50 (+50%), NEVER (150 - 200) / 200 = -0.25 (-25%)!
    filings = [
        {
            "instrument": "SH600001",
            "fiscal_period": "2024Q1",
            "report_type": "original",
            "revision_id": "rev_q1_orig",
            "effective_at": "2024-03-31T15:00:00+08:00",
            "announced_at": "2024-04-29T18:00:00+08:00",
            "available_at": "2024-04-30T09:00:00+08:00",
            "metrics": {
                "filing_net_income": {"value": 100.0, "citation": "res-q1@v1:t1-0"},
            },
        },
        {
            "instrument": "SH600001",
            "fiscal_period": "2024Q1",
            "report_type": "restatement",
            "revision_id": "rev_q1_restated",
            "supersedes": "rev_q1_orig",
            "effective_at": "2024-09-01T15:00:00+08:00",
            "announced_at": "2024-06-30T18:00:00+08:00",
            "available_at": "2024-07-01T09:00:00+08:00",
            "metrics": {
                "filing_net_income": {"value": 200.0, "citation": "res-q1r@v1:t1-0"},
            },
        },
        {
            "instrument": "SH600001",
            "fiscal_period": "2024Q2",
            "report_type": "original",
            "revision_id": "rev_q2_orig",
            "effective_at": "2024-06-30T15:00:00+08:00",
            "announced_at": "2024-08-19T18:00:00+08:00",
            "available_at": "2024-08-20T09:00:00+08:00",
            "metrics": {
                "filing_net_income": {"value": 150.0, "citation": "res-q2@v1:t1-0"},
            },
        },
    ]
    attrs_df, _ = build_filing_pit_attributes(filings)
    q2_growth = attrs_df[
        (attrs_df["field"] == "filing_net_income_growth") & (attrs_df["fiscal_period"] == "2024Q2")
    ]
    assert len(q2_growth) == 1
    assert float(q2_growth.iloc[0]["value"]) == pytest.approx(0.50, abs=1e-12)

    # Also verify derive_causal_fundamentals obeys the exact same unified visibility rule!
    base = [
        {
            "instrument": "SH600001",
            "field": "net_profit",
            "value": 100.0,
            "effective_at": "2024-03-31T15:00:00+08:00",
            "available_at": "2024-04-30T09:00:00+08:00",
            "fiscal_period": "2024Q1",
            "report_type": "original",
            "revision_id": "q1_orig",
        },
        {
            "instrument": "SH600001",
            "field": "net_profit",
            "value": 200.0,
            "effective_at": "2024-09-01T15:00:00+08:00",
            "available_at": "2024-07-01T09:00:00+08:00",
            "fiscal_period": "2024Q1",
            "report_type": "restatement",
            "revision_id": "q1_rest",
            "supersedes": "q1_orig",
        },
        {
            "instrument": "SH600001",
            "field": "net_profit",
            "value": 150.0,
            "effective_at": "2024-06-30T15:00:00+08:00",
            "available_at": "2024-08-20T09:00:00+08:00",
            "fiscal_period": "2024Q2",
            "report_type": "original",
            "revision_id": "q2_orig",
        },
    ]
    derived, _ = derive_causal_fundamentals(base)
    q2_sq = [r for r in derived if r["field"] == "net_profit_sq" and r["fiscal_period"] == "2024Q2"]
    # Q2 single-quarter on 2024-08-20 MUST be 150 - 100 = +50.0 (NOT clobbered by not-yet-effective q1_rest!),
    # and the downstream refresh ONLY becomes visible at q1_rest's unified vis_ts (2024-09-01, NEVER backdated to 2024-07-01)!
    assert len(q2_sq) == 2
    assert q2_sq[0]["value"] == pytest.approx(50.0, abs=1e-12)
    assert q2_sq[0]["available_at"].startswith("2024-08-20")
    assert q2_sq[1]["value"] == pytest.approx(-50.0, abs=1e-12)
    assert q2_sq[1]["available_at"].startswith("2024-09-01")
    assert q2_sq[1].get("supersedes") == q2_sq[0]["revision_id"]


def test_df05_barra_structural_risk_handles_predisclosure_nan_and_unlocks_10_styles(app):
    rng = np.random.default_rng(42)
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-06-01", "2024-02-29")]
    insts = [f"SH60{i:04d}" for i in range(1, 26)]
    # First 90 sessions (including 30 WLS cross-sections after min_history=60!) have ZERO Tier-B disclosures!
    disclosure_day = days[90]

    price_rows = []
    for i, inst in enumerate(insts):
        px = 10.0 + i * 0.5
        for day in days:
            ret = float(rng.normal(0.0003, 0.018))
            px = max(1.0, px * (1.0 + ret))
            price_rows.append(
                {
                    "date": day,
                    "instrument": inst,
                    "open": px * 0.998,
                    "high": px * 1.015,
                    "low": px * 0.985,
                    "close": px,
                    "volume": float(500_000 + i * 50_000 + rng.integers(0, 50_000)),
                }
            )
    frame = pd.DataFrame(price_rows)

    attr_rows = []
    for i, inst in enumerate(insts):
        attr_rows.append(
            {
                "instrument": inst,
                "field": "market_cap",
                "value": float((1.0 + i) * 2e9),
                "effective_at": f"{days[0]}T15:00:00+08:00",
                "available_at": f"{days[0]}T15:00:00+08:00",
            }
        )
        # All 4 Tier-B style families arrive ONLY on `disclosure_day`!
        for fld, val in (
            ("bp_pit", 0.3 + 0.04 * i),
            ("ep_pit", 0.04 + 0.003 * (i % 7)),
            ("revenue_growth", -0.05 + 0.02 * (i % 9)),
            ("earnings_growth", -0.10 + 0.03 * (i % 11)),
            ("roe", 0.05 + 0.01 * (i % 8)),
            ("roa", 0.02 + 0.005 * (i % 6)),
            ("gross_margin", 0.20 + 0.015 * (i % 10)),
            ("debt_to_assets", 0.25 + 0.02 * (i % 12)),
        ):
            attr_rows.append(
                {
                    "instrument": inst,
                    "field": fld,
                    "value": float(val),
                    "effective_at": f"{disclosure_day}T15:00:00+08:00",
                    "available_at": f"{disclosure_day}T15:00:00+08:00",
                }
            )

    attr_src = {
        "name": "DF-05 Barra Tier-B test",
        "kind": "public",
        "field_provenance": {
            fld: {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"}
            for fld in ("market_cap", "bp_pit", "ep_pit", "revenue_growth", "earnings_growth", "roe", "roa", "gross_margin", "debt_to_assets")
        },
    }
    meta = app.datasets.register(
        frame,
        {"name": "DF-05 Barra test", "kind": "public", "region": "cn"},
        attributes=pd.DataFrame(attr_rows),
        attributes_source=attr_src,
    )
    pool = select(
        app.datasets.frame(meta["id"]),
        app.datasets.attributes(meta["id"]),
        UniverseSpec(),
        "cn",
        metadata=meta,
    )

    # Pivot full-history matrices from the PIT-selected pool and frame.
    adj_frame = app.datasets.frame(meta["id"])
    close_df = adj_frame.pivot(index="date", columns="instrument", values="close").reindex(index=days, columns=insts)
    vol_df = adj_frame.pivot(index="date", columns="instrument", values="volume").reindex(index=days, columns=insts)
    closes = close_df.to_numpy(dtype=float)
    returns = np.vstack([np.full((1, len(insts)), np.nan), closes[1:] / closes[:-1] - 1.0])
    volumes = vol_df.to_numpy(dtype=float)

    def _wide_pool(col: str) -> np.ndarray:
        return (
            pool.pivot(index="date", columns="instrument", values=col)
            .reindex(index=days, columns=insts)
            .apply(pd.to_numeric, errors="coerce")
            .to_numpy(dtype=float)
        )

    caps = _wide_pool("market_cap")
    tier_b_raw = {
        fld: _wide_pool(fld)
        for fld in ("bp_pit", "ep_pit", "revenue_growth", "earnings_growth", "roe", "roa", "gross_margin", "debt_to_assets")
    }
    eligible = np.ones((len(days), len(insts)), dtype=bool)

    # Full run through last day: all 10 styles active, zero omitted styles (except industry, omitted as absent),
    # and early Tier-A returns NOT zeroed!
    model_full = build_structural_risk_model(
        returns,
        codes=insts,
        market_caps=caps,
        volumes=volumes,
        closes=closes,
        eligible=eligible,
        tier_b_raw=tier_b_raw,
        metadata=meta,
        as_of_index=len(days) - 1,
        dates=days,
    )
    omitted_styles_no_ind = [s for s in model_full.summary["omitted_styles"] if s != "industry"]
    assert omitted_styles_no_ind == []
    assert set(model_full.summary["active_styles"]) == {
        "size",
        "nonlinear_size",
        "beta",
        "momentum",
        "residual_volatility",
        "liquidity",
        "value",
        "growth",
        "profitability",
        "leverage",
    }
    assert np.all(np.isfinite(model_full.F))
    assert np.all(np.isfinite(model_full.D))
    assert float(np.min(np.linalg.eigvalsh(model_full.F))) >= -1e-12

    # Verify early pre-disclosure cross-sections had active non-zero market/Tier-A factor returns
    # and NaN (not fake 0.0!) for inactive Tier-B columns!
    f_names = list(model_full.factor_names)
    val_col = f_names.index("value")
    mkt_col = f_names.index("market")
    ret_dates = list(model_full.factor_return_dates)
    pre_idx = [i for i, d in enumerate(ret_dates) if d < disclosure_day]
    post_idx = [i for i, d in enumerate(ret_dates) if d > disclosure_day]
    assert pre_idx and post_idx
    assert np.all(np.isnan(model_full.factor_returns[pre_idx, val_col]))
    assert np.any(np.abs(model_full.factor_returns[pre_idx, mkt_col]) > 1e-6)
    assert np.all(np.isfinite(model_full.factor_returns[post_idx, val_col]))

    # Prefix-truncation invariance at T_cut: truncating future data leaves model at T_cut bit-exact!
    t_cut_idx = len(days) - 21
    model_at_cut_full = build_structural_risk_model(
        returns,
        codes=insts,
        market_caps=caps,
        volumes=volumes,
        closes=closes,
        eligible=eligible,
        tier_b_raw=tier_b_raw,
        metadata=meta,
        as_of_index=t_cut_idx,
        dates=days,
    )
    model_at_cut_trunc = build_structural_risk_model(
        returns[: t_cut_idx + 1],
        codes=insts,
        market_caps=caps[: t_cut_idx + 1],
        volumes=volumes[: t_cut_idx + 1],
        closes=closes[: t_cut_idx + 1],
        eligible=eligible[: t_cut_idx + 1],
        tier_b_raw={k: v[: t_cut_idx + 1] for k, v in tier_b_raw.items()},
        metadata=meta,
        as_of_index=t_cut_idx,
        dates=days[: t_cut_idx + 1],
    )
    np.testing.assert_allclose(model_at_cut_full.X, model_at_cut_trunc.X, rtol=0.0, atol=1e-12)
    np.testing.assert_allclose(model_at_cut_full.F, model_at_cut_trunc.F, rtol=0.0, atol=1e-12)
    np.testing.assert_allclose(model_at_cut_full.D, model_at_cut_trunc.D, rtol=0.0, atol=1e-12)


# ---------------------------------------------------------------------------
# FD-P1 Tests: BaoStock 8 Tables, YTD->SQ/TTM/YoY/SUE, Valuations, Incremental & Parquet Cache
# ---------------------------------------------------------------------------


def _build_synthetic_8table_source(
    all_days: list[str],
    insts: list[str],
    *,
    include_late_revision: bool = False,
):
    """Build a deterministic BaoStock stand-in implementing daily + all 8 quarterly/event tables."""
    # 12 quarterly periods: 2021Q1 .. 2023Q4 plus 2024Q1..Q3, with deterministic YTD flows so
    # SQ, TTM, YoY, and SUE can be hand-verified to 1e-12!
    # For each stock i, quarter (y, q):
    #   SQ net_profit(y, q) = (i+1) * (100e6 + (y-2021)*20e6 + q*5e6 + (10e6 if (y==2024 and q==2) else 0))
    #   Except for insts[-1] on 2024Q3 where net_profit turns deeply negative so TTM < 0 (tests negative PE reset!).
    def _sq_np(idx_i: int, yr: int, q: int) -> float:
        if idx_i == len(insts) - 1 and (yr, q) == (2024, 3):
            return -5_000e6
        base = 100e6 + (yr - 2021) * 20e6 + q * 5e6 + ((yr - 2021) * q) * 2e6
        if include_late_revision and (yr, q) == (2024, 1) and idx_i == 0:
            base += 15e6
        return float((idx_i + 1) * base)

    def _sq_rev(idx_i: int, yr: int, q: int) -> float:
        return float((idx_i + 1) * (500e6 + (yr - 2021) * 50e6 + q * 10e6))

    def _pub_date(yr: int, q: int) -> str:
        # Standard A-share disclosure schedule inside the calendar.
        return {
            1: f"{yr}-04-25",
            2: f"{yr}-08-20",
            3: f"{yr}-10-25",
            4: f"{yr + 1}-03-20",
        }[q]

    def _stat_date(yr: int, q: int) -> str:
        return {1: f"{yr}-03-31", 2: f"{yr}-06-30", 3: f"{yr}-09-30", 4: f"{yr}-12-31"}[q]

    class Full8TableBaoStock:
        version = "test-8tbl"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in all_days if start <= d <= end]

        def members(self, index, day):
            return set(insts)

        def daily(self, name, start, end):
            idx_i = insts.index(name)
            rows = []
            for d_i, day in enumerate(self.trade_days(start, end)):
                close = 20.0 + idx_i * 5.0 + d_i * 0.02
                rows.append(
                    {
                        "date": day,
                        "code": name,
                        "open": f"{close - 0.1:.4f}",
                        "high": f"{close + 0.2:.4f}",
                        "low": f"{close - 0.2:.4f}",
                        "close": f"{close:.4f}",
                        "volume": "1000000",
                        "amount": f"{close * 1e6:.2f}",
                        "turn": "0.5",
                        "pctChg": "0.25",
                        "tradestatus": "1",
                        "isST": "0",
                        "peTTM": f"{15.0 + idx_i:.4f}",  # distinct provider_raw sentinel
                        "pbMRQ": f"{2.0 + idx_i * 0.2:.4f}",
                        "psTTM": f"{3.0 + idx_i * 0.1:.4f}",
                        "pcfNcfTTM": f"{10.0 + idx_i:.4f}",
                    }
                )
            return pd.DataFrame(rows)

        def industries(self):
            return {inst: "C39" for inst in insts}

        def adjust_factors(self, name, start, end):
            return [["2021-01-04", 1.0]]

        def _ytd(self, fn, idx_i: int, yr: int, q: int) -> float:
            return sum(fn(idx_i, yr, k) for k in range(1, q + 1))

        def profit(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            idx_i = insts.index(name)
            np_ytd = self._ytd(_sq_np, idx_i, year, quarter)
            rev_ytd = self._ytd(_sq_rev, idx_i, year, quarter)
            total_share = float((idx_i + 1) * 1e8)
            liqa_share = float((idx_i + 1) * 8e7)
            book_eq = float((idx_i + 1) * 1.5e9)
            roe_avg = np_ytd / book_eq if np_ytd > 0 else -0.10
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "roeAvg": f"{roe_avg:.8f}",
                        "npMargin": f"{np_ytd / rev_ytd:.8f}",
                        "gpMargin": f"{0.30 + 0.02 * idx_i:.8f}",
                        "netProfit": f"{np_ytd:.4f}",
                        "epsTTM": f"{np_ytd / total_share:.6f}",
                        "MBRevenue": f"{rev_ytd:.4f}",
                        "totalShare": f"{total_share:.2f}",
                        "liqaShare": f"{liqa_share:.2f}",
                    }
                ]
            )

        def growth(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            idx_i = insts.index(name)
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "YOYEquity": f"{0.08 + 0.01 * idx_i:.6f}",
                        "YOYAsset": f"{0.07 + 0.01 * idx_i:.6f}",
                        "YOYNI": "0.15",
                        "YOYEPSBasic": "0.14",
                        "YOYPNI": "0.15",
                    }
                ]
            )

        def operation(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "NRTurnRatio": "4.5",
                        "INVTurnRatio": "3.2",
                        "CATurnRatio": "1.8",
                        "AssetTurnRatio": "0.85",
                    }
                ]
            )

        def balance(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            idx_i = insts.index(name)
            l2a = 0.40 + 0.03 * idx_i
            a2e = 1.0 / (1.0 - l2a)
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "currentRatio": "1.8",
                        "quickRatio": "1.2",
                        "cashRatio": "0.6",
                        "YOYLiability": "0.05",
                        "liabilityToAsset": f"{l2a:.8f}",
                        "assetToEquity": f"{a2e:.8f}",
                    }
                ]
            )

        def cash_flow(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "CAToAsset": "0.45",
                        "NCAToAsset": "0.55",
                        "ebitToInterest": "6.0",
                        "CFOToOR": "0.25",
                        "CFOToNP": "1.10",
                        "CFOToGr": "0.24",
                    }
                ]
            )

        def dupont(self, name, year, quarter):
            if (year, quarter) > (2024, 3):
                return pd.DataFrame()
            idx_i = insts.index(name)
            l2a = 0.40 + 0.03 * idx_i
            a2e = 1.0 / (1.0 - l2a)
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": _pub_date(year, quarter),
                        "statDate": _stat_date(year, quarter),
                        "dupontROE": f"{0.12 + 0.01 * idx_i:.6f}",
                        "dupontAssetStoEquity": f"{a2e:.8f}",
                        "dupontAssetTurn": "0.85",
                        "dupontPnitoni": "0.95",
                        "dupontNitogr": "0.18",
                        "dupontTaxBurden": "0.80",
                        "dupontIntburden": "0.92",
                        "dupontEbittogr": "0.22",
                    }
                ]
            )

        def performance_express(self, name, start, end):
            idx_i = insts.index(name)
            rows = []
            # 2023Q4 express published 2024-02-20 BEFORE formal 2024-03-20 (must link supersedes!)
            if start <= "2024-02-20" <= end:
                rows.append(
                    {
                        "code": name,
                        "performanceExpPubDate": "2024-02-20",
                        "performanceExpStatDate": "2023-12-31",
                        "performanceExpressTotalAsset": f"{(idx_i + 1) * 2.5e9:.2f}",
                        "performanceExpressNetAsset": f"{(idx_i + 1) * 1.5e9:.2f}",
                        "performanceExpressROEWa": f"{0.11 + 0.01 * idx_i:.6f}",
                        "performanceExpressEPSDiluted": "1.10",
                        "performanceExpressGRYOY": "0.12",
                        "performanceExpressOPYOY": "0.14",
                        "performanceExpressNetProfit": f"{(idx_i + 1) * 550e6:.2f}",
                    }
                )
            # Stale express for 2023Q4 published AFTER formal 2024-03-20 -> MUST be dropped!
            if idx_i == 0 and start <= "2024-04-02" <= end:
                rows.append(
                    {
                        "code": name,
                        "performanceExpPubDate": "2024-04-02",
                        "performanceExpStatDate": "2023-12-31",
                        "performanceExpressNetProfit": "999999999.0",
                    }
                )
            return pd.DataFrame(rows)

        def forecast(self, name, start, end):
            rows = []
            # Early forecast for 2024Q4 published on 2024-12-13 BEFORE statDate 2024-12-31!
            if start <= "2024-12-13" <= end:
                rows.append(
                    {
                        "code": name,
                        "profitForcastExpPubDate": "2024-12-13",
                        "profitForcastExpStatDate": "2024-12-31",
                        "profitForcastType": "预增",
                        "profitForcastChgPctUp": "60.0",
                        "profitForcastChgPctDwn": "40.0",
                    }
                )
            return pd.DataFrame(rows)

    return Full8TableBaoStock, _sq_np, _sq_rev


def test_fd_p1_baostock_8_tables_pit_rollover_forecast_express_supersedes_sue_and_valuations(app):
    all_days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2021-01-04", "2025-01-31")]
    insts = ["SH600001", "SH600002", "SH600003"]
    ClientCls, sq_np_fn, sq_rev_fn = _build_synthetic_8table_source(all_days, insts)

    frame, source, attrs_df, attrs_src = fetch_market(
        "2024-01-02",
        "2024-12-31",
        index="hs300",
        memberships=[],
        client=ClientCls,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2021-01-04", 1.0]],
        include_fundamentals=True,
        fundamental_lookback_years=3,
    )
    assert source["request"]["include_fundamentals"] is True
    assert source["quality_notes"]["dropped_stale_express"] == 1
    assert source["quality_notes"]["early_forecast_anchored"] == len(insts)
    # Dual-track valuation provenance separation (Codex #2 + FD-R2-P1-01):
    # - `provider_raw` (`pe_ttm`, `pb_mrq`, ...) & `raqs_pit_formula` (`pe_ttm_pit`, `bp_pit`, `ep_pit`, ...)
    #   BOTH live cleanly on daily `frame` (`panel.csv`) via `source["column_pit"]` — NEVER bloating `attributes.json`!
    from raqs.fundamentals import DAILY_PIT_VALUATION_FIELDS

    assert source["column_pit"]["pe_ttm"]["valuation_origin"] == "provider_raw"
    assert source["column_pit"]["pe_ttm"]["pit_grade"] == "pit_proxy"
    assert source["column_pit"]["pe_ttm_pit"]["valuation_origin"] == "raqs_pit_formula"
    assert source["column_pit"]["pe_ttm_pit"]["pit_grade"] == "pit_verified"
    assert source["column_pit"]["pe_ttm_pit"]["back_adjust"] == "invariant"
    assert source["column_pit"]["bp_pit"]["valuation_origin"] == "raqs_pit_formula"
    assert source["column_pit"]["ep_pit"]["valuation_origin"] == "raqs_pit_formula"
    assert set(DAILY_PIT_VALUATION_FIELDS) <= set(frame.columns)
    assert set(DAILY_PIT_VALUATION_FIELDS).isdisjoint(set(attrs_df["field"].unique()))

    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    records = app.datasets.attributes(meta["id"])
    pool = select(
        app.datasets.frame(meta["id"]),
        records,
        UniverseSpec(require_member=True, require_tradable=True, exclude_st=True),
        "cn",
        metadata=meta,
    )

    sh1 = pool[pool["instrument"] == "SH600001"].set_index("date")
    # 1. Express -> Formal supersedes + 15:00 announcement-day ZERO leakage!
    # 2023Q4 express pubDate=2024-02-20 -> NOT visible on 2024-02-20 15:00, visible on 2024-02-21!
    assert float(sh1.loc["2024-02-20", "net_profit"]) != pytest.approx(550e6, rel=1e-6)
    assert float(sh1.loc["2024-02-21", "net_profit"]) == pytest.approx(550e6, rel=1e-9)
    # 2023Q4 formal pubDate=2024-03-20 -> NOT visible on 2024-03-20 15:00, supersedes express on 2024-03-21!
    expected_2023q4_ytd = sum(sq_np_fn(0, 2023, q) for q in (1, 2, 3, 4))
    assert float(sh1.loc["2024-03-20", "net_profit"]) == pytest.approx(550e6, rel=1e-9)
    assert float(sh1.loc["2024-03-21", "net_profit"]) == pytest.approx(expected_2023q4_ytd, rel=1e-9)
    # Stale express (2024-04-02, 999999999.0) was dropped across BOTH shared AND standalone express fields!
    assert float(sh1.loc["2024-04-05", "net_profit"]) == pytest.approx(expected_2023q4_ytd, rel=1e-9)
    assert not any(
        r["field"] == "express_net_profit" and abs(float(r["value"]) - 999999999.0) < 1.0
        for r in records
    )

    # Verify explicit supersedes link on formal record.
    formal_23q4 = [
        r for r in records
        if r["instrument"] == "SH600001"
        and r["field"] == "net_profit"
        and r.get("fiscal_period") == "2023Q4"
        and r.get("report_type") == "original"
    ]
    assert len(formal_23q4) == 1
    assert formal_23q4[0].get("supersedes") == "bs_express_2023Q4_2024-02-20"

    # 2. Early forecast (pubDate=2024-12-13 < statDate=2024-12-31) MUST be visible on next trading day
    #    (2024-12-16), NOT delayed past 2024-12-31, and isolated from formal supersedes!
    assert pd.isna(sh1.loc["2024-12-13", "forecast_np_chg_mid"])
    assert float(sh1.loc["2024-12-16", "forecast_np_chg_mid"]) == pytest.approx(0.50, abs=1e-12)
    assert float(sh1.loc["2024-12-16", "forecast_type_code"]) == pytest.approx(1.0, abs=1e-12)
    assert not any(
        r.get("supersedes", "").startswith("bs_forecast_") for r in records if r["field"] == "net_profit"
    )

    # 3. Hand-verified YTD -> SQ / TTM / YoY / SUE arithmetic on 2024Q2 (pubDate=2024-08-20 -> visible 2024-08-21).
    exp_q2_sq = sq_np_fn(0, 2024, 2)
    exp_q2_ttm = sum(sq_np_fn(0, 2024, q) for q in (1, 2)) + sum(sq_np_fn(0, 2023, q) for q in (3, 4))
    exp_q2_yoy = (sq_np_fn(0, 2024, 2) - sq_np_fn(0, 2023, 2)) / abs(sq_np_fn(0, 2023, 2))
    assert float(sh1.loc["2024-08-21", "net_profit_sq"]) == pytest.approx(exp_q2_sq, rel=1e-12)
    assert float(sh1.loc["2024-08-21", "net_profit_ttm"]) == pytest.approx(exp_q2_ttm, rel=1e-12)
    assert float(sh1.loc["2024-08-21", "net_profit_sq_yoy"]) == pytest.approx(exp_q2_yoy, rel=1e-12)

    # Hand-verify seasonal random-walk SUE for 2024Q2: prior 8 causal diffs are 2024Q1..2022Q2!
    cur_diff = sq_np_fn(0, 2024, 2) - sq_np_fn(0, 2023, 2)
    prior_q_pairs = [(2024, 1), (2023, 4), (2023, 3), (2023, 2), (2023, 1), (2022, 4), (2022, 3), (2022, 2)]
    prior_diffs = [sq_np_fn(0, y, q) - sq_np_fn(0, y - 1, q) for y, q in prior_q_pairs]
    exp_sue = cur_diff / float(np.std(prior_diffs, ddof=1))
    assert float(sh1.loc["2024-08-21", "sue_pit"]) == pytest.approx(exp_sue, rel=1e-10)

    # 4. Hand-verify RAQS PIT formula valuation (`pe_ttm_pit`, `ps_ttm_pit`, `bp_pit`, `ep_pit`) on `frame` vs provider_raw!
    f_sh1 = frame[frame["instrument"] == "SH600001"].set_index("date")
    raw_close_0821 = float(f_sh1.loc["2024-08-21", "close"])
    exp_tmcap = raw_close_0821 * 1e8
    exp_pe_pit = exp_tmcap / exp_q2_ttm
    assert float(f_sh1.loc["2024-08-21", "pe_ttm_pit"]) == pytest.approx(exp_pe_pit, rel=1e-10)
    # Provider raw `pe_ttm` in panel.csv was NOT overwritten (still 15.0)!
    assert float(f_sh1.loc["2024-08-21", "pe_ttm"]) == pytest.approx(15.0, abs=1e-12)

    # 5. Negative TTM earnings on SH600003 in 2024Q3 (pubDate=2024-10-25 -> visible 2024-10-28):
    #    `pe_ttm_pit` on `frame` is naturally NaN (zero stale carry-forward!), while `ep_pit < 0`!
    f_sh3 = frame[frame["instrument"] == "SH600003"].set_index("date")
    assert float(f_sh3.loc["2024-10-25", "pe_ttm_pit"]) > 0.0
    assert pd.isna(f_sh3.loc["2024-10-28", "pe_ttm_pit"]), "negative TTM earnings must yield NaN pe_ttm_pit on panel"
    assert float(f_sh3.loc["2024-10-28", "ep_pit"]) < 0.0, "ep_pit stays defined and negative"

    # 6. Single-exit `expression_fields()` exposes all 9 daily PIT valuation columns via `panel_extra`!
    ef = app.datasets.expression_fields(meta["id"])
    assert set(DAILY_PIT_VALUATION_FIELDS) <= ef["panel_extra"]
    assert set(DAILY_PIT_VALUATION_FIELDS).isdisjoint(ef["attribute_extra"])


def test_fd_p1_incremental_overlap_refresh_late_restatement_vs_silent_mutation():
    all_days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2021-01-04", "2025-01-31")]
    insts = ["SH600001", "SH600002"]

    # Step 1: Initial snapshot through 2024-06-28.
    ClientV1, _, _ = _build_synthetic_8table_source(all_days, insts, include_late_revision=False)
    prior_tables: dict = {}
    fetch_market(
        "2024-01-02",
        "2024-06-28",
        index="hs300",
        memberships=[],
        client=ClientV1,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2021-01-04", 1.0]],
        include_fundamentals=True,
        fundamental_lookback_years=3,
        raw_tables_out=prior_tables,
    )
    assert prior_tables["profit"]

    # Case A (FD-R2-P1-03): Genuine late-pubDate restatement in overlap window -> bit-identical to full fetch!
    class LatePubRestatementClient(ClientV1):
        def profit(self, name, year, quarter):
            df = super().profit(name, year, quarter)
            if name == "SH600001" and (year, quarter) == (2024, 1) and not df.empty:
                restated = df.iloc[0].to_dict()
                restated["pubDate"] = "2024-07-10"
                restated["netProfit"] = f"{float(restated['netProfit']) + 15e6:.4f}"
                return pd.concat([df, pd.DataFrame([restated])], ignore_index=True)
            return df

    frame_inc, src_inc, attrs_inc, _ = fetch_market(
        "2024-01-02",
        "2024-12-31",
        index="hs300",
        memberships=[],
        client=LatePubRestatementClient,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2021-01-04", 1.0]],
        include_fundamentals=True,
        prior_fundamentals=prior_tables,
        prior_end="2024-06-28",
        fundamental_lookback_years=3,
        overlap_quarters=2,
        overlap_days=90,
    )
    assert src_inc["fundamental_summary"]["incremental_merged"] is True
    assert "silent_upstream_revision_conflicts" not in (src_inc.get("quality_notes") or {})

    frame_full, _, attrs_full, _ = fetch_market(
        "2024-01-02",
        "2024-12-31",
        index="hs300",
        memberships=[],
        client=LatePubRestatementClient,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2021-01-04", 1.0]],
        include_fundamentals=True,
        fundamental_lookback_years=3,
    )

    def _canonical_rows(df: pd.DataFrame) -> list[tuple]:
        norm = normalize_attributes(df)
        out = []
        for r in norm:
            val = r["value"]
            val_k = round(float(val), 10) if isinstance(val, float) else val
            out.append(
                (
                    r["instrument"],
                    r["field"],
                    r["effective_at"],
                    r["available_at"],
                    r.get("fiscal_period"),
                    r.get("report_type"),
                    r.get("revision_id"),
                    r.get("supersedes"),
                    val_k,
                )
            )
        return sorted(out, key=lambda x: str(x))

    assert _canonical_rows(attrs_inc) == _canonical_rows(attrs_full)
    pd.testing.assert_frame_equal(
        frame_inc.sort_values(["instrument", "date"]).reset_index(drop=True),
        frame_full.sort_values(["instrument", "date"]).reset_index(drop=True),
    )

    # Case B (FD-R2-P1-03): Silent upstream mutation under IDENTICAL (inst, statDate, pubDate) ->
    # MUST preserve original `prior` PIT truth (NEVER retroactively rewrite history!) and log conflict!
    SilentMutClient, _, _ = _build_synthetic_8table_source(all_days, insts, include_late_revision=True)
    _, src_mut, attrs_mut, _ = fetch_market(
        "2024-01-02",
        "2024-12-31",
        index="hs300",
        memberships=[],
        client=SilentMutClient,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2021-01-04", 1.0]],
        include_fundamentals=True,
        prior_fundamentals=prior_tables,
        prior_end="2024-06-28",
        fundamental_lookback_years=3,
        overlap_quarters=2,
        overlap_days=90,
    )
    assert src_mut["quality_notes"]["silent_upstream_revision_conflicts"] >= 1
    orig_24q1_np = float(
        next(
            r["netProfit"]
            for r in prior_tables["profit"]
            if r["code"] == "SH600001" and r["statDate"] == "2024-03-31"
        )
    )
    mut_norm = normalize_attributes(attrs_mut)
    q1_24_recs = [
        r for r in mut_norm if r["instrument"] == "SH600001" and r["field"] == "net_profit" and r.get("fiscal_period") == "2024Q1"
    ]
    assert len(q1_24_recs) == 1
    assert float(q1_24_recs[0]["value"]) == pytest.approx(orig_24q1_np, rel=1e-12), "must preserve prior PIT value on silent same-pubDate mutation"


def test_fd_p1_attributes_parquet_cache_roundtrip_and_tamper_fail_closed(app):
    # Generate >= 5,000 attribute rows so the real production Parquet cache threshold triggers without monkeypatching.
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-06-28")]
    insts = [f"SH60{i:04d}" for i in range(1, 21)]
    frame, source = _make_daily_panel(days[:30], insts, extra_cols=False)

    # 20 instruments * 280 records = 5,600 mixed-type bitemporal rows (bool, float, int, str, None, fiscal_period).
    attr_rows = []
    for i, inst in enumerate(insts):
        for k in range(280):
            day = days[k % len(days)]
            eff = f"{day}T15:00:00+08:00"
            avail = f"{day}T15:00:00+08:00"
            if k == 0:
                attr_rows.append({"instrument": inst, "field": "tradable", "value": True, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            elif k == 1:
                attr_rows.append({"instrument": inst, "field": "st", "value": None, "effective_at": f"{day}T00:00:00+08:00", "available_at": f"{day}T00:00:00+08:00"})
            elif k == 2:
                attr_rows.append(
                    {
                        "instrument": inst,
                        "field": "net_profit",
                        "value": float(1e8 + i * 1e6),
                        "effective_at": "2024-03-31T15:00:00+08:00",
                        "available_at": "2024-04-26T09:00:00+08:00",
                        "announced_at": "2024-04-25T18:00:00+08:00",
                        "fiscal_period": "2024Q1",
                        "report_type": "original",
                        "revision_id": "bs_formal_2024Q1_2024-04-25",
                        "disclosure_source": "baostock.profit",
                    }
                )
            else:
                # Distinct daily effective_at timestamps across distinct fields to avoid same-timestamp collisions.
                fld = f"metric_{k // len(days)}"
                attr_rows.append(
                    {
                        "instrument": inst,
                        "field": fld,
                        "value": float(i + 0.125 * k),
                        "effective_at": eff,
                        "available_at": avail,
                    }
                )

    attr_src = {
        "name": "Parquet cache roundtrip test",
        "kind": "public",
        "field_provenance": {
            "tradable": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            "st": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            "net_profit": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"},
            **{f"metric_{m}": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"} for m in range(5)},
        },
    }
    meta = app.datasets.register(frame, source, attributes=pd.DataFrame(attr_rows), attributes_source=attr_src)
    key = meta["id"]

    # Hot list[dict] path must NOT pay synchronous Parquet write overhead on attributes.json reads.
    first_rows = app.datasets.pit_attributes(key)
    assert len(first_rows) >= data_mod.Datasets._ATTR_PARQUET_CACHE_MIN_ROWS
    cache_dir = app.datasets.root.parent / "cache" / "datasets"
    assert list(cache_dir.glob(f"{key}_*_attrs_v1.parquet")) == []

    def _decode_table(tbl) -> list[dict]:
        cols = tbl.to_pydict()
        opt_cols = [
            c
            for c in ("announced_at", "fiscal_period", "report_type", "revision_id", "supersedes", "disclosure_source", "ingested_at")
            if c in cols
        ]
        decoded: list[dict] = []
        for idx in range(tbl.num_rows):
            rec = {
                "instrument": cols["instrument"][idx],
                "field": cols["field"][idx],
                "effective_at": cols["effective_at"][idx],
                "available_at": cols["available_at"][idx],
                "value": json.loads(cols["value_json"][idx]),
            }
            for oc in opt_cols:
                ov = cols[oc][idx]
                if ov is not None:
                    rec[oc] = ov
            decoded.append(rec)
        return decoded

    # Explicit columnar API builds disk Parquet cache + .sha256 sidecar.
    first_tbl = app.datasets.pit_attributes_table(key)
    assert first_tbl.num_rows == len(first_rows)
    parquets = list(cache_dir.glob(f"{key}_*_attrs_v1.parquet"))
    assert len(parquets) == 1
    pq_path = parquets[0]
    sha_path = pq_path.with_suffix(".sha256")
    assert sha_path.exists()

    # Clear in-process cache -> second columnar read loads from verified Parquet cache and matches exact types/values.
    app.datasets._pit_attr_cache.clear()
    second_tbl = app.datasets.pit_attributes_table(key)
    assert second_tbl.equals(first_tbl)
    second_rows = _decode_table(second_tbl)
    assert second_rows == first_rows
    assert any(r["field"] == "st" and r["value"] is None for r in second_rows)
    assert any(r["field"] == "tradable" and r["value"] is True for r in second_rows)
    assert any(r["field"] == "net_profit" and r.get("fiscal_period") == "2024Q1" for r in second_rows)

    # Flip 1 byte in the cached Parquet file (tamper!) -> MUST fail closed on SHA-256 and recover from attributes.json!
    raw_bytes = bytearray(pq_path.read_bytes())
    raw_bytes[len(raw_bytes) // 2] ^= 0xFF
    pq_path.write_bytes(bytes(raw_bytes))

    app.datasets._pit_attr_cache.clear()
    recovered_tbl = app.datasets.pit_attributes_table(key)
    assert recovered_tbl.equals(first_tbl)
    assert _decode_table(recovered_tbl) == first_rows


def test_parse_fiscal_period_helper():
    assert parse_fiscal_period("2024-03-31") == "2024Q1"
    assert parse_fiscal_period("2024-06-30") == "2024Q2"
    assert parse_fiscal_period("2024-09-30") == "2024Q3"
    assert parse_fiscal_period("2024-12-31") == "2024Q4"
    assert parse_fiscal_period("2024Q2") == "2024Q2"
    assert parse_fiscal_period("2024-05-15") is None
    assert parse_fiscal_period("") is None


def test_w6_addendum_wls_shape_k_all_nan_wcap_and_industry_dof():
    """Portage W6 DF-01 / DF-03 R2 addendum:
    1) `_fit_wls_cross_section` ALWAYS returns length `k_all = k_style + m_ind` (industry slots NaN when degenerate);
    2) single `np.nan` in `w_cap` is filtered out and NEVER poisons WLS fit into NaN;
    3) insufficient DOF for active industries falls back to style-only WLS with NaN industry slots."""
    from raqs.factor_risk import _fit_wls_cross_section

    rng = np.random.default_rng(7)
    n = 10
    X_style = np.column_stack([np.ones(n), rng.normal(0, 1, size=n), rng.normal(0, 1, size=n)])
    r_t = 0.01 + 0.02 * X_style[:, 1] - 0.015 * X_style[:, 2] + rng.normal(0, 0.001, size=n)
    w_cap = np.linspace(1e9, 1e10, n)
    valid = np.ones(n, dtype=bool)

    # Case 1a: m_ind == 1 -> MUST return length k_style + 1 (industry slot NaN), never k_style!
    f1, u1 = _fit_wls_cross_section(
        X_style, r_t, w_cap, valid, industries_row=np.array(["Tech"] * n, dtype=object), industry_labels=("Tech",)
    )
    assert f1.shape == (4,)
    assert np.all(np.isfinite(f1[:3]))
    assert np.isnan(f1[3])
    assert np.all(np.isfinite(u1))

    # Case 1b: industries_row is None with m_ind == 3 -> MUST return length k_style + 3 (industry slots NaN)!
    f2, u2 = _fit_wls_cross_section(
        X_style, r_t, w_cap, valid, industries_row=None, industry_labels=("Banks", "Tech", "Energy")
    )
    assert f2.shape == (6,)
    assert np.all(np.isfinite(f2[:3]))
    assert np.all(np.isnan(f2[3:]))

    # Case 2: Single NaN in w_cap MUST be excluded from valid_idx rather than poisoning lstsq into all-NaN!
    w_cap_nan = w_cap.copy()
    w_cap_nan[0] = np.nan
    f3, u3 = _fit_wls_cross_section(X_style, r_t, w_cap_nan, valid)
    assert f3.shape == (3,)
    assert np.all(np.isfinite(f3))
    assert np.isnan(u3[0]) and np.all(np.isfinite(u3[1:]))
    assert f3[0] == pytest.approx(0.01, abs=0.01)
    assert f3[1] == pytest.approx(0.02, abs=0.01)

    # Case 3: Small sample (n=5) with 3 active styles + 4 present industries (3 free industry params -> 3+3+1=7 > 5)
    # falls back cleanly to style-only WLS with NaN industry slots instead of rank-deficient overfitting!
    n_small = 5
    X_s = X_style[:n_small]
    r_s = r_t[:n_small]
    w_s = w_cap[:n_small]
    v_s = np.ones(n_small, dtype=bool)
    ind_s = np.array(["A", "B", "C", "D", "A"], dtype=object)
    f4, u4 = _fit_wls_cross_section(X_s, r_s, w_s, v_s, industries_row=ind_s, industry_labels=("A", "B", "C", "D"))
    assert f4.shape == (7,)
    assert np.all(np.isfinite(f4[:3]))
    assert np.all(np.isnan(f4[3:]))
    assert np.all(np.isfinite(u4))


def test_w6_addendum_empty_string_and_nat_available_at_fail_closed():
    """Portage W6 DF-01 addendum: '', '   ', pd.NaT, pd.NA, np.datetime64('NaT') MUST fail closed with attribute_time."""
    for bad_avail in ("", "   ", pd.NaT, pd.NA, np.datetime64("NaT", "ns"), None, float("nan")):
        df = pd.DataFrame(
            [
                {
                    "instrument": "SH600001",
                    "field": "net_profit",
                    "value": 1e8,
                    "effective_at": "2024-03-31T15:00:00+08:00",
                    "announced_at": "2024-04-29T18:00:00+08:00",
                    "available_at": bad_avail,
                    "fiscal_period": "2024Q1",
                }
            ]
        )
        with pytest.raises(Refusal, match="attribute_time"):
            normalize_attributes(df)


def test_w6_addendum_numeric_and_string_baostock_binary_flags():
    """Portage W6 addendum: numeric 1/1.0/0/0.0 and string '1'/'1.0'/'0'/'0.0' parse identically; all others fail-closed None."""
    from raqs.market_data import _parse_baostock_binary_flag

    for truthy in (1, 1.0, np.int64(1), np.float64(1.0), "1", " 1 ", "1.0", True):
        assert _parse_baostock_binary_flag(truthy) is True, f"expected True for {truthy!r}"
    for falsy in (0, 0.0, np.int64(0), np.float64(0.0), "0", " 0 ", "0.0", False):
        assert _parse_baostock_binary_flag(falsy) is False, f"expected False for {falsy!r}"
    for invalid in (None, "", "  ", "2", 2, -1, float("nan"), np.nan, float("inf"), pd.NA, "true", "false", "N/A"):
        assert _parse_baostock_binary_flag(invalid) is None, f"expected None for {invalid!r}"


# ---------------------------------------------------------------------------
# FD-R2 Adversarial Regression Suite (6 P1 + 4 P2)
# ---------------------------------------------------------------------------


def test_fd_r2_p1_01_barra_panel_valuation_unlock_and_attribution(app):
    """FD-R2-P1-01 & P2-04: `build_structural_risk_from_panel` and `attribute(structural_multifactor)`
    seamlessly read daily PIT `bp_pit/ep_pit/cfp_pit` from `frame` (`panel.csv`) and cross-sectionally
    standardize multi-descriptor Tier-B sub-factors before equal-weight blending."""
    from raqs.attribution import attribute
    from raqs.factor_risk import build_structural_risk_from_frames

    rng = np.random.default_rng(19)
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-06-01", "2024-02-29")]
    insts = [f"SH60{i:04d}" for i in range(1, 21)]
    rows = []
    for i, inst in enumerate(insts):
        px = 12.0 + i * 0.6
        for day in days:
            px = max(1.0, px * (1.0 + float(rng.normal(0.0004, 0.016))))
            rows.append(
                {
                    "date": day,
                    "instrument": inst,
                    "open": px * 0.998,
                    "high": px * 1.01,
                    "low": px * 0.99,
                    "close": px,
                    "volume": float(800_000 + i * 20_000),
                    # Daily PIT value descriptors stored ONLY on `frame` (`panel.csv`), NOT `attributes`!
                    "bp_pit": 0.4 + 0.08 * i,       # scale ~1.0
                    "ep_pit": 0.02 + 0.004 * (i % 6),  # scale ~0.04 (25x smaller raw scale)
                    "cfp_pit": 0.03 + 0.005 * (i % 5),
                }
            )
    frame = pd.DataFrame(rows)
    col_pit = {
        fld: {
            "pit_grade": "pit_verified",
            "pit_eligible": True,
            "valuation_origin": "raqs_pit_formula",
            "unit": "ratio",
            "currency": "none",
            "missing_policy": "nan_allowed_no_ffill",
            "formula_version": "raqs.pit.valuation.v1",
            "back_adjust": "invariant",
        }
        for fld in ("bp_pit", "ep_pit", "cfp_pit")
    }
    attr_rows = []
    for i, inst in enumerate(insts):
        for fld, val in (
            ("market_cap", float((i + 1) * 3e9)),
            ("revenue_growth", -0.05 + 0.02 * (i % 7)),
            ("roe", 0.06 + 0.01 * (i % 8)),
            ("debt_to_assets", 0.25 + 0.02 * (i % 9)),
        ):
            attr_rows.append(
                {
                    "instrument": inst,
                    "field": fld,
                    "value": val,
                    "effective_at": f"{days[0]}T15:00:00+08:00",
                    "available_at": f"{days[0]}T15:00:00+08:00",
                }
            )
    attr_src = {
        "name": "FD-R2-P1-01 panel valuation attrs",
        "kind": "public",
        "field_provenance": {
            "market_cap": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"},
            "revenue_growth": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"},
            "roe": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"},
            "debt_to_assets": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "ratio"},
        },
    }
    meta = app.datasets.register(
        frame,
        {"name": "FD-R2-P1-01 panel val", "kind": "public", "region": "cn", "column_pit": col_pit},
        attributes=pd.DataFrame(attr_rows),
        attributes_source=attr_src,
    )
    adj_frame = app.datasets.frame(meta["id"])
    pool = select(adj_frame, app.datasets.attributes(meta["id"]), UniverseSpec(), "cn", metadata=meta)
    assert "bp_pit" not in pool.columns and "bp_pit" in adj_frame.columns

    sr = build_structural_risk_from_frames(adj_frame, pool, insts, through_date=days[-1], metadata=meta)
    assert "value" in sr.summary["active_styles"]
    assert [s for s in sr.summary["omitted_styles"] if s != "industry"] == []

    # Verify attribution also reads `bp_pit/ep_pit/cfp_pit` from `frame` and keeps Carino exact compounding!
    positions = [{"date": d, "stocks": {insts[j]: {"weight": 0.25} for j in range(4)}} for d in days]
    daily = [{"date": d, "return": 0.0008 * ((idx % 5) - 2), "cost": 0.0001} for idx, d in enumerate(days)]
    att = attribute({"positions": positions, "daily": daily}, adj_frame, pool, metadata=meta, attribution_model="structural_multifactor")
    assert att is not None and "value" in att["styles"]
    att_sum = sum(v for k, v in att["attribution"].items() if k != "total")
    assert att_sum == pytest.approx(att["attribution"]["total"], abs=1e-12)


def test_fd_r2_p1_02_same_day_fy_q1_express_formal_restatement_and_downstream_refresh():
    """FD-R2-P1-02 & P2-03:
    1) Same-day 2023Q4 + 2024Q1 disclosures share one unified `(vis_ts, available_at)` batch so
       2024Q1 TTM immediately uses same-day 2023Q4;
    2) Express -> Formal transition and formal restatement recompute `book_equity`, `total_assets`, `ocf`;
    3) Late restatement of 2023Q4 (after 2024Q1 was already visible) causally refreshes 2024Q1 TTM at
       the restatement's `available_at` (never backdated) with explicit `supersedes`;
    4) `book_equity` uses `dupont_pni_to_ni`, `express_vs_forecast_surprise` uses same-basis YTD YoY,
       and Q1 ROE without TTM is annualized by 4/q."""
    base = [
        # 2023Q1 formal (pub 2023-04-25 -> avail 2023-04-26): no prior year -> tests Q1 ROE annualization (4/1 = 4x)!
        {"instrument": "SH600001", "field": "net_profit", "value": 100.0, "effective_at": "2023-03-31T15:00:00+08:00", "available_at": "2023-04-26T09:00:00+08:00", "fiscal_period": "2023Q1", "report_type": "original", "revision_id": "f_23q1"},
        {"instrument": "SH600001", "field": "mb_revenue", "value": 500.0, "effective_at": "2023-03-31T15:00:00+08:00", "available_at": "2023-04-26T09:00:00+08:00", "fiscal_period": "2023Q1", "report_type": "original", "revision_id": "f_23q1"},
        {"instrument": "SH600001", "field": "dupont_roe", "value": 0.03, "effective_at": "2023-03-31T15:00:00+08:00", "available_at": "2023-04-26T09:00:00+08:00", "fiscal_period": "2023Q1", "report_type": "original", "revision_id": "f_23q1"},
        {"instrument": "SH600001", "field": "dupont_pni_to_ni", "value": 0.90, "effective_at": "2023-03-31T15:00:00+08:00", "available_at": "2023-04-26T09:00:00+08:00", "fiscal_period": "2023Q1", "report_type": "original", "revision_id": "f_23q1"},
        # 2023Q2 formal (for YTD vs SQ surprise test later in 2024Q2)
        {"instrument": "SH600001", "field": "net_profit", "value": 250.0, "effective_at": "2023-06-30T15:00:00+08:00", "available_at": "2023-08-21T09:00:00+08:00", "fiscal_period": "2023Q2", "report_type": "original", "revision_id": "f_23q2"},
        # 2023Q4 express (avail 2024-02-21): supplies express book_equity=2000, net_profit=450
        {"instrument": "SH600001", "field": "net_profit", "value": 450.0, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-02-21T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "express", "revision_id": "e_23q4"},
        {"instrument": "SH600001", "field": "book_equity", "value": 2000.0, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-02-21T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "express", "revision_id": "e_23q4"},
        # SAME-DAY 2023Q4 formal + 2024Q1 formal on 2024-04-26!
        # Put 2024Q1 BEFORE 2023Q4 in input list to prove batching does NOT depend on input order!
        {"instrument": "SH600001", "field": "net_profit", "value": 140.0, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "f_24q1"},
        {"instrument": "SH600001", "field": "net_profit", "value": 500.0, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "original", "revision_id": "f_23q4", "supersedes": "e_23q4"},
        {"instrument": "SH600001", "field": "dupont_roe", "value": 0.20, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "original", "revision_id": "f_23q4"},
        {"instrument": "SH600001", "field": "dupont_pni_to_ni", "value": 0.90, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "original", "revision_id": "f_23q4"},
        {"instrument": "SH600001", "field": "asset_to_equity", "value": 2.0, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "original", "revision_id": "f_23q4"},
        # 2024Q2 forecast (+20% YTD YoY) + 2024Q2 formal (YTD=325 -> YTD YoY=(325-250)/250=+30%, while SQ=185 vs 150 -> SQ YoY=+23.33%!)
        {"instrument": "SH600001", "field": "forecast_np_chg_mid", "value": 0.20, "effective_at": "2024-07-15T09:00:00+08:00", "available_at": "2024-07-15T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "forecast", "revision_id": "fc_24q2"},
        {"instrument": "SH600001", "field": "net_profit", "value": 325.0, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "f_24q2"},
        # Late restatement of 2023Q4 on 2024-09-10 (net_profit 500 -> 520): MUST causally refresh 2024Q1 TTM at 2024-09-10!
        {"instrument": "SH600001", "field": "net_profit", "value": 520.0, "effective_at": "2023-12-31T15:00:00+08:00", "available_at": "2024-09-10T09:00:00+08:00", "fiscal_period": "2023Q4", "report_type": "restatement", "revision_id": "r_23q4", "supersedes": "f_23q4"},
    ]
    derived, _ = derive_causal_fundamentals(base)
    # Must pass strict normalize_attributes (verifies valid acyclic supersedes chains!)
    norm_all = normalize_attributes(pd.DataFrame(base + derived))

    # 1. Q1 ROE without TTM annualized by 4/1 = 4x (0.03 * 4 = 0.12) & book_equity uses pni_to_ni (100*0.9/0.03 = 3000)!
    q1_23_roe = [r for r in derived if r["field"] == "roe" and r["fiscal_period"] == "2023Q1"]
    assert len(q1_23_roe) == 1 and q1_23_roe[0]["value"] == pytest.approx(0.12, abs=1e-12)
    q1_23_be = [r for r in derived if r["field"] == "book_equity" and r["fiscal_period"] == "2023Q1"]
    assert len(q1_23_be) == 1 and q1_23_be[0]["value"] == pytest.approx(3000.0, abs=1e-12)

    # 2. Express -> Formal recomputed `book_equity` = (500 * 0.90) / 0.20 = 2250 (NOT frozen at express 2000!)
    #    with explicit supersedes="e_23q4"!
    be_23q4 = [r for r in derived if r["field"] == "book_equity" and r["fiscal_period"] == "2023Q4"]
    assert len(be_23q4) >= 1
    assert be_23q4[0]["value"] == pytest.approx(2250.0, abs=1e-12)
    assert be_23q4[0].get("supersedes") == "e_23q4"

    # 3. Same-day 2023Q4 + 2024Q1 batch: 2024Q1 TTM on 2024-04-26 uses formal 2023Q4=500 -> 140 + 500 - 100 = 540!
    ttm_24q1 = [r for r in derived if r["field"] == "net_profit_ttm" and r["fiscal_period"] == "2024Q1"]
    assert len(ttm_24q1) == 2  # initial on 2024-04-26, then causal downstream refresh on 2024-09-10!
    assert ttm_24q1[0]["value"] == pytest.approx(540.0, abs=1e-12)
    assert ttm_24q1[0]["available_at"].startswith("2024-04-26")
    # Late 2023Q4 restatement (500 -> 520) on 2024-09-10 refreshed 2024Q1 TTM -> 560 AT 2024-09-10 (NOT backdated)!
    assert ttm_24q1[1]["value"] == pytest.approx(560.0, abs=1e-12)
    assert ttm_24q1[1]["available_at"].startswith("2024-09-10")
    assert ttm_24q1[1].get("supersedes") == ttm_24q1[0]["revision_id"]

    # 4. Same-basis YTD `express_vs_forecast_surprise`: 2024Q2 YTD YoY (+0.30) - forecast (+0.20) = +0.10 (NOT SQ +0.0333)!
    surp_24q2 = [r for r in derived if r["field"] == "express_vs_forecast_surprise" and r["fiscal_period"] == "2024Q2"]
    assert len(surp_24q2) == 1 and surp_24q2[0]["value"] == pytest.approx(0.10, abs=1e-12)
    assert len(norm_all) == len(base) + len(derived)


def test_fd_r2_p1_04_non_pit_neutralize_blocked_before_consuming_budget(app):
    """FD-R2-P1-04: Neutralizing on non-PIT `concept_rank` (`current_only`) or `unit='unknown'` `turn`
    MUST raise `Refusal('pit_field_ineligible')` at admission consuming ZERO runs."""
    from raqs.contracts import TaskRequest

    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-03-29")]
    insts = ["SH600001", "SH600002", "SZ000001", "SZ000002"]
    frame, source = _make_daily_panel(days, insts, extra_cols=True, non_pit_col=True)
    source["column_pit"]["turn"] = {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "unknown"}
    attrs_df, attrs_src = _base_attributes(days, insts)
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    key = meta["id"]

    protocol = Protocol(
        train_end=days[15],
        search_start=days[16],
        search_end=days[40],
        accept_start=days[41],
        accept_end=days[-1],
        universe=UniverseSpec(require_member=True, require_tradable=True, exclude_st=True),
    )
    task_id = app.create(
        TaskRequest(dataset=key, objective="FD-R2-P1-04 neutralize PIT gate", protocol=protocol),
        runtime={"kind": "test", "version": "1"},
    )
    runs_before = int(app.store.db.execute("SELECT COUNT(*) FROM runs").fetchone()[0])

    for bad_field in ("concept_rank", "turn"):
        bad_cand = Candidate(
            name=f"bad-neut-{bad_field}",
            expression="$close / Ref($close, 5) - 1",
            processing=[Neutralize(kind="neutralize", fields=[bad_field], strength=1.0)],
        )
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            app.engine.run(task_id, key, protocol, bad_cand, split="search")

    runs_after = int(app.store.db.execute("SELECT COUNT(*) FROM runs").fetchone()[0])
    assert runs_after == runs_before, "blocked non-PIT neutralize must consume 0 experiment runs"


def test_fd_r2_p1_05_masked_nw_psd_n2_project_series_nan_and_absent_industry():
    """FD-R2-P1-05:
    1) `_masked_ewma_nw_covariance` on `n_ij=2` alternating series stays strictly positive & PSD,
       and matches `_nw_hac_covariance` bit-for-bit when all entries are finite;
    2) `StructuralRisk.project_series()` handles pre-disclosure NaNs and all-NaN columns cleanly;
    3) `_fit_wls_cross_section` returns NaN (not 0.0) for absent industries when `2 <= len(present) < m_ind`
       and filters `w_cap <= 0`."""
    from raqs.factor_risk import (
        StructuralRisk,
        _ewma_weights,
        _fit_wls_cross_section,
        _masked_ewma_nw_covariance,
        _nw_hac_covariance,
    )

    # 1a. n_ij=2 alternating counterexample: with equal weights, lag-0 + 2*bartlett*lag-1 MUST stay > 0!
    F_n2 = np.array(
        [
            [0.01, np.nan],
            [-0.01, np.nan],
            [0.02, 1.0],
            [-0.02, -1.0],
        ],
        dtype=float,
    )
    w_eq = np.full(4, 0.25, dtype=float)
    cov_n2 = _masked_ewma_nw_covariance(F_n2, w_eq, nw_lags=3, regularization=1e-6)
    assert np.all(np.isfinite(cov_n2))
    assert float(cov_n2[1, 1]) > 0.2, "n_ij=2 alternating variance must remain strictly positive (not negative -> floor!)"
    assert float(np.min(np.linalg.eigvalsh(cov_n2))) > 0.0

    # 1b. Exact equivalence with `_nw_hac_covariance` when all entries are finite!
    rng = np.random.default_rng(123)
    F_fin = rng.normal(0.0, 0.01, size=(80, 5))
    w_ew = _ewma_weights(80, 42.0)
    mu = w_ew @ F_fin
    centered = F_fin - mu[None, :]
    denom = max(1.0 - float(w_ew @ w_ew), 1e-12)
    base_cov = (centered * w_ew[:, None]).T @ centered / denom
    ref_cov = _nw_hac_covariance(centered, w_ew, base_cov, nw_lags=3, regularization=1e-6)
    masked_cov = _masked_ewma_nw_covariance(F_fin, w_ew, nw_lags=3, regularization=1e-6)
    np.testing.assert_allclose(masked_cov, ref_cov, rtol=1e-12, atol=1e-12)

    # 2. `StructuralRisk.project_series()` handles pre-disclosure NaN warm-up + an all-NaN column!
    dates = [f"2024-01-{i + 1:02d}" for i in range(28)] + [f"2024-02-{i + 1:02d}" for i in range(28)]
    tb = len(dates)
    F_ret = np.column_stack(
        [
            rng.normal(0.0, 0.01, size=tb),
            rng.normal(0.0, 0.005, size=tb),
            np.concatenate([np.full(20, np.nan), rng.normal(0.0, 0.004, size=tb - 20)]),
            np.full(tb, np.nan),  # completely inactive column
        ]
    )
    sr = StructuralRisk(
        X=np.ones((4, 4)),
        F=np.eye(4) * 1e-4,
        D=np.full(4, 1e-4),
        factor_names=("market", "size", "value", "industry:Missing"),
        codes=("A", "B", "C", "D"),
        summary={"vra_specific": 1.0},
        factor_returns=F_ret,
        factor_return_dates=tuple(dates),
    )
    bench = pd.Series(0.9 * F_ret[:, 0] + 0.2 * F_ret[:, 1] + rng.normal(0.0, 0.002, size=tb), index=dates)
    x_b, resid_var, info = sr.project_series(bench, min_observations=20, return_info=True)
    assert np.all(np.isfinite(x_b))
    assert np.isfinite(resid_var) and resid_var > 0.0
    assert x_b[3] == 0.0 and "industry:Missing" not in info["projected_factors"]
    assert "value" in info["projected_factors"]

    # 3. Absent industry returns NaN (not 0.0) when 2 <= len(present) < m_ind, AND both zero and negative w_cap are excluded!
    n = 12
    X_s = np.column_stack([np.ones(n), rng.normal(0, 1, size=n)])
    r_v = 0.01 + 0.02 * X_s[:, 1] + rng.normal(0, 0.001, size=n)
    w_v = np.linspace(1e9, 1e10, n)
    w_v[0] = 0.0       # zero cap MUST be excluded
    w_v[1] = -5e9      # negative cap MUST be excluded (RAQS-WLS-NEGATIVE-WCAP)
    ind_row = np.array(["Banks", "Tech"] * (n // 2), dtype=object)
    f_out, u_out = _fit_wls_cross_section(
        X_s, r_v, w_v, np.ones(n, dtype=bool), industries_row=ind_row, industry_labels=("Banks", "Tech", "Energy")
    )
    assert f_out.shape == (5,)
    assert np.all(np.isfinite(f_out[:4]))
    assert np.isnan(f_out[4]), "absent industry 'Energy' must be NaN, not artificial 0.0"
    assert np.isnan(u_out[0]) and np.isnan(u_out[1]), "zero and negative w_cap assets must be excluded from WLS"
    # Perturbing excluded zero/negative w_cap returns to massive garbage MUST NOT alter WLS fit by even 1e-12!
    r_v_poison = r_v.copy()
    r_v_poison[0] = 1e6
    r_v_poison[1] = -1e6
    f_out_poison, _ = _fit_wls_cross_section(
        X_s, r_v_poison, w_v, np.ones(n, dtype=bool), industries_row=ind_row, industry_labels=("Banks", "Tech", "Energy")
    )
    np.testing.assert_allclose(f_out_poison[:4], f_out[:4], rtol=0.0, atol=1e-12)


def test_fd_r2_p1_06_duckdb_no_future_instrument_leak_and_unit_currency_fail_closed(app):
    """FD-R2-P1-06:
    1) DuckDB `_register_dataset_views` strips attributes for instruments that only appear AFTER cutoff;
    2) `field_provenance={'foo': {'unit': 'unknown'}}` (without `pit_grade`/`pit_eligible`) fails closed
       without falling through to `pit_verified`, and monetary unit with bad/missing `currency` fails closed."""
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-02-29")]
    early_days = days[:15]
    late_days = days[25:]
    # SH600001 trades full period; SZ309999 IPOs only on late_days[0]!
    f1, source = _make_daily_panel(days, ["SH600001"], extra_cols=True)
    f2, _ = _make_daily_panel(late_days, ["SZ309999"], extra_cols=True)
    frame = pd.concat([f1, f2], ignore_index=True)

    attrs = pd.DataFrame(
        [
            {"instrument": "SH600001", "field": "member", "value": True, "effective_at": f"{days[0]}T00:00:00+08:00", "available_at": f"{days[0]}T00:00:00+08:00"},
            # Even if SZ309999 has an attribute stamped on days[0] (e.g., member=False initial state),
            # it has ZERO visible bars on or before early_days[-1] so DuckDB `attributes` MUST NOT leak SZ309999!
            {"instrument": "SZ309999", "field": "member", "value": False, "effective_at": f"{days[0]}T00:00:00+08:00", "available_at": f"{days[0]}T00:00:00+08:00"},
            {"instrument": "SH600001", "field": "bad_unit_only", "value": 1.0, "effective_at": f"{days[0]}T15:00:00+08:00", "available_at": f"{days[0]}T15:00:00+08:00"},
            {"instrument": "SH600001", "field": "bad_currency", "value": 100.0, "effective_at": f"{days[0]}T15:00:00+08:00", "available_at": f"{days[0]}T15:00:00+08:00"},
        ]
    )
    attr_src = {
        "name": "FD-R2-P1-06 contract test",
        "kind": "public",
        "field_provenance": {
            "member": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "boolean"},
            # NO pit_grade/pit_eligible declared — only unit="unknown" -> MUST NOT fall through to pit_verified!
            "bad_unit_only": {"unit": "unknown"},
            # Monetary unit with missing/unknown currency -> MUST fail closed!
            "bad_currency": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "none"},
        },
    }
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attr_src)

    assert field_pit_status(meta, "bad_unit_only")["pit_eligible"] is False
    assert field_pit_status(meta, "bad_currency")["pit_eligible"] is False
    assert "currency" in str(field_pit_status(meta, "bad_currency").get("invalid_declaration") or "")

    tables: dict[str, pd.DataFrame] = {}
    cutoff_utc = pd.Timestamp(f"{early_days[-1]}T15:00:00+08:00").tz_convert("UTC")
    _register_dataset_views(
        tables, app.datasets, meta["id"], through=early_days[-1], cutoff_utc=cutoff_utc, adjusted=True
    )
    assert set(tables["bars"]["instrument"].unique()) == {"SH600001"}
    assert set(tables["attributes"]["instrument"].unique()) == {"SH600001"}, "future IPO instrument MUST NOT leak into DuckDB attributes"


def test_fd_r2_p2_01_and_02_raw_price_guard_and_split_adjusted_valuation_continuity():
    """FD-R2-P2-01 & P2-02:
    1) `project_daily_pit_valuations` refuses back-adjusted `price_frame` (`factor != 1.0`);
    2) Across a 10-for-10 bonus/split ex-date (raw close halves 20 -> 10, backAdjustFactor doubles 1.0 -> 2.0),
       `total_market_cap`, `pe_ttm_pit`, `pb_mrq_pit`, `bp_pit`, `ep_pit` remain strictly continuous with zero
       false 50% crash AND zero double-counting once the next quarter publishes post-split 2x shares."""
    from raqs.fundamentals import project_daily_pit_valuations

    days = ["2024-05-13", "2024-05-14", "2024-05-15", "2024-05-16", "2024-08-22"]
    # 10-for-10 split goes ex on 2024-05-15: raw close halves from 20.0 -> 10.0, factor jumps 1.0 -> 2.0.
    raw_frame = pd.DataFrame(
        [
            {"date": "2024-05-13", "instrument": "SH600001", "close": 20.0},
            {"date": "2024-05-14", "instrument": "SH600001", "close": 20.0},
            {"date": "2024-05-15", "instrument": "SH600001", "close": 10.0},
            {"date": "2024-05-16", "instrument": "SH600001", "close": 10.0},
            {"date": "2024-08-22", "instrument": "SH600001", "close": 10.0},
        ]
    )
    fund_records = [
        # 2024Q1 (statDate 2024-03-31, pre-split): total_share=1e8, book_equity=1e9, net_profit_ttm=2e8
        {"instrument": "SH600001", "field": "total_share", "value": 1e8, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "liqa_share", "value": 8e7, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "book_equity", "value": 1e9, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "net_profit_ttm", "value": 2e8, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        # 2024Q2 (statDate 2024-06-30, post-split, avail 2024-08-21): total_share doubled to 2e8!
        {"instrument": "SH600001", "field": "total_share", "value": 2e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "liqa_share", "value": 1.6e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "book_equity", "value": 1e9, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "net_profit_ttm", "value": 2e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
    ]
    split_factors = {"SH600001": [["2024-01-02", 1.0], ["2024-05-15", 2.0]]}

    # 1. Passing back-adjusted prices (`factor != 1.0`) MUST fail closed!
    adj_bad = raw_frame.assign(factor=[1.0, 1.0, 2.0, 2.0, 2.0])
    with pytest.raises(Refusal, match="fundamental_contract"):
        project_daily_pit_valuations(adj_bad, fund_records, split_factors=split_factors)

    # 2. Causal split-adjusted projection stays EXACTLY 2e9 market cap, PE=10.0, PB=2.0 on every single day!
    out, col_pit = project_daily_pit_valuations(raw_frame, fund_records, split_factors=split_factors)
    by_day = out.set_index("date")
    for d in days:
        assert float(by_day.loc[d, "total_market_cap"]) == pytest.approx(2e9, rel=1e-12), f"continuity failed on {d}"
        assert float(by_day.loc[d, "float_market_cap"]) == pytest.approx(1.6e9, rel=1e-12), f"float cap failed on {d}"
        assert float(by_day.loc[d, "pe_ttm_pit"]) == pytest.approx(10.0, rel=1e-12), f"PE continuity failed on {d}"
        assert float(by_day.loc[d, "pb_mrq_pit"]) == pytest.approx(2.0, rel=1e-12), f"PB continuity failed on {d}"
        assert float(by_day.loc[d, "bp_pit"]) == pytest.approx(0.5, rel=1e-12)
        assert float(by_day.loc[d, "ep_pit"]) == pytest.approx(0.1, rel=1e-12)
    assert col_pit["pe_ttm_pit"]["back_adjust"] == "invariant"


def test_codex_market_cap_no_ffill_across_corporate_action(app):
    """Codex P1 (`RAQS-MARKET-CAP-FFILL-CORPORATE-ACTION`): turnover-implied `market_cap` carries ONLY within
    the same causal adjustment-factor regime; a zero-turnover/suspended session on or after a split/corporate-action
    ex-date MUST reset `market_cap` to missing (None/NaN) rather than carrying stale pre-split shares across the split!"""
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-01-12")]
    # day 0,1: active pre-split (close=20, vol=1e6, turn=0.5 -> implied shares=2e8, mcap=4e9)
    # day 2: zero turnover SAME factor=1.0 -> carries 2e8 * 20 = 4e9 within same factor regime
    # day 3,4: 2-for-1 split ex-date (factor jumps 1.0 -> 2.0, close=10) with ZERO turnover -> MUST reset to None/NaN!
    # day 5..: trading resumes post-split (close=10, vol=2e6, turn=0.5 -> implied shares=4e8, mcap=4e9)
    ex_day = days[3]

    class SplitZeroTurnSource:
        version = "test-split"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in days if start <= d <= end]

        def members(self, index, day):
            return {"SH600001"}

        def daily(self, name, start, end):
            rows = []
            for idx, d in enumerate(self.trade_days(start, end)):
                if idx < 2:
                    close, vol, turn = "20.0", "1000000", "0.5"
                elif idx == 2:
                    close, vol, turn = "20.0", "0", ""  # zero turnover, SAME factor
                elif idx in (3, 4):
                    close, vol, turn = "10.0", "0", ""  # zero turnover AFTER split ex-date!
                else:
                    close, vol, turn = "10.0", "2000000", "0.5"  # post-split active trading
                rows.append(
                    {
                        "date": d,
                        "code": name,
                        "open": close,
                        "high": close,
                        "low": close,
                        "close": close,
                        "volume": vol,
                        "amount": "0" if vol == "0" else f"{float(close) * float(vol):.2f}",
                        "turn": turn,
                        "tradestatus": "1",
                        "isST": "0",
                    }
                )
            return pd.DataFrame(rows)

        def industries(self):
            return {"SH600001": "J66"}

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0], [ex_day, 2.0]]

    frame, source, attrs_df, attrs_src = fetch_market(
        days[0],
        days[-1],
        index="hs300",
        memberships=[],
        client=SplitZeroTurnSource,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2024-01-02", 1.0]],
    )
    assert attrs_src["field_provenance"]["market_cap"]["missing_policy"] == "ffill_within_same_adjustment_factor"
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    pool = select(app.datasets.frame(meta["id"]), app.datasets.attributes(meta["id"]), UniverseSpec(), "cn", metadata=meta)
    mc = pool[pool["instrument"] == "SH600001"].set_index("date")["market_cap"]

    assert float(mc.loc[days[1]]) == pytest.approx(4e9, rel=1e-12)
    assert float(mc.loc[days[2]]) == pytest.approx(4e9, rel=1e-12), "same-factor zero-turnover carries cleanly"
    assert pd.isna(mc.loc[days[3]]), "split ex-date with zero turnover MUST NOT carry stale pre-split shares (2e9)"
    assert pd.isna(mc.loc[days[4]]), "post-split zero turnover MUST stay NaN until post-split turnover arrives"
    assert float(mc.loc[days[5]]) == pytest.approx(4e9, rel=1e-12), "post-split active turnover restores true 4e9 mcap"
