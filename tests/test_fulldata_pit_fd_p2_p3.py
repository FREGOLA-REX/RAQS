"""Offline adversarial verification suite for FD-R2 cash-dividend fix, FD-P2 Tonghuashun
Direct REST PIT layer, and FD-P3 Intraday Microstructure Aggregator.

Zero live network calls: all HTTP/BaoStock endpoints are deterministic offline stand-ins
matching the exact live-probed contract in `ths-endpoint-contract-v1.json`.
"""

from __future__ import annotations

import io
import json
import math
import urllib.error
import urllib.parse
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.contracts import Refusal, UniverseSpec
from raqs.data import back_adjusted
from raqs.evidence import sanitize_dataset_metadata_for_cutoff
from raqs.fundamentals import (
    build_split_factors_from_baostock,
    build_split_factors_from_ths,
    derive_causal_fundamentals,
    normalize_baostock_fundamentals,
    project_daily_pit_valuations,
)
from raqs.intraday_features import (
    INTRADAY_COLUMN_PIT,
    INTRADAY_FEATURE_COLUMNS,
    aggregate_intraday_features,
    attach_intraday_features,
)
from raqs.market_data import Tonghuashun, fetch_market, fetch_ths_events_range
from raqs.organization import CONNECTORS
from raqs.ths_pit import (
    FAIL_CLOSED_THS_ENDPOINTS,
    THS_ENDPOINT_PIT_POLICY,
    FetchStagingCache,
    assert_ths_endpoint_pit_eligible,
    normalize_ths_event_pulses,
    normalize_ths_fund_holdings_latest,
    normalize_ths_statements,
)
from raqs.universe import field_pit_status, normalize_attributes, resolve_bitemporal_versions, select

TEST_API_KEY = "sk-ths-super-secret-do-not-leak-987654"


class _JsonResponse(io.BytesIO):
    def __init__(self, payload: dict):
        super().__init__(json.dumps(payload).encode("utf-8"))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None


def _ms(day: str) -> int:
    return int(pd.Timestamp(day, tz="Asia/Shanghai").timestamp() * 1000)


class _FakeClock:
    """Deterministic virtual clock/sleeper for instant offline rate-limit & backoff tests."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = float(start)
        self.sleeps: list[float] = []

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(float(seconds))
        self.now += float(seconds)


# ---------------------------------------------------------------------------
# 1. Quant P1 Gate (`FD-R2-Q-CASH-DIV-SHARE-INFLATION`) + P3 SUE 13-Q Refresh
# ---------------------------------------------------------------------------


def test_cash_dividend_does_not_inflate_shares_while_split_stays_continuous():
    """FD-R2-Q-CASH-DIV-SHARE-INFLATION:
    1) A pure 10% cash dividend (close 10.0 -> 9.0, backAdjustFactor 1.0 -> 1.1111, bonus=0)
       has pure split_factor=1.0 -> total_market_cap MUST drop 10% (1.0e9 -> 0.9e9) with ZERO
       phantom +11.11% share inflation and ZERO cliff when Q2 publishes unchanged total_share=1e8.
    2) A mixed cash + 10-for-10 bonus/transfer adjusts carried shares ONLY by the 2.0x pure split factor."""
    # Case A: Pure 10% cash dividend via BaoStock `dividends()` & THS `events()`.
    bs_div_cash = pd.DataFrame(
        [
            {
                "code": "sh.600001",
                "dividOperateDate": "2024-05-15",
                "dividCashPsBeforeTax": "1.0",
                "dividStocksPs": "0.0",
                "dividReserveToStockPs": "0.0",
            }
        ]
    )
    assert build_split_factors_from_baostock(bs_div_cash) == []
    assert build_split_factors_from_ths([("2024-05-15", 1.0, 0.0)]) == []

    raw_frame = pd.DataFrame(
        [
            {"date": "2024-05-14", "instrument": "SH600001", "close": 10.0},
            {"date": "2024-05-15", "instrument": "SH600001", "close": 9.0},
            {"date": "2024-05-16", "instrument": "SH600001", "close": 9.0},
            {"date": "2024-08-22", "instrument": "SH600001", "close": 9.0},
        ]
    )
    fund_records = [
        {"instrument": "SH600001", "field": "total_share", "value": 1e8, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "liqa_share", "value": 8e7, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "book_equity", "value": 5e8, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        {"instrument": "SH600001", "field": "net_profit_ttm", "value": 1e8, "effective_at": "2024-03-31T15:00:00+08:00", "available_at": "2024-04-26T09:00:00+08:00", "fiscal_period": "2024Q1", "report_type": "original", "revision_id": "q1"},
        # Q2 report confirms total_share is still 1e8 (cash dividend created ZERO shares!)
        {"instrument": "SH600001", "field": "total_share", "value": 1e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "liqa_share", "value": 8e7, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "book_equity", "value": 4e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
        {"instrument": "SH600001", "field": "net_profit_ttm", "value": 1e8, "effective_at": "2024-06-30T15:00:00+08:00", "available_at": "2024-08-21T09:00:00+08:00", "fiscal_period": "2024Q2", "report_type": "original", "revision_id": "q2"},
    ]
    out, _ = project_daily_pit_valuations(
        raw_frame,
        fund_records,
        split_factors={"SH600001": build_split_factors_from_baostock(bs_div_cash)},
    )
    by_day = out.set_index("date")
    assert float(by_day.loc["2024-05-14", "total_market_cap"]) == pytest.approx(1.0e9, rel=1e-12)
    # Ex-div day drops cleanly to 0.9e9 (NOT phantom 1.0e9!), matching post-Q2 0.9e9 with ZERO cliff!
    assert float(by_day.loc["2024-05-15", "total_market_cap"]) == pytest.approx(0.9e9, rel=1e-12)
    assert float(by_day.loc["2024-05-16", "total_market_cap"]) == pytest.approx(0.9e9, rel=1e-12)
    assert float(by_day.loc["2024-08-22", "total_market_cap"]) == pytest.approx(0.9e9, rel=1e-12)
    assert float(by_day.loc["2024-05-15", "pe_ttm_pit"]) == pytest.approx(9.0, rel=1e-12)
    assert float(by_day.loc["2024-08-22", "pe_ttm_pit"]) == pytest.approx(9.0, rel=1e-12)

    # Case B: Mixed cash dividend (0.50) + 10-for-10 split (0.4 bonus + 0.6 reserve transfer = 1.0 -> 2.0x shares).
    bs_div_mixed = pd.DataFrame(
        [
            {
                "code": "sh.600001",
                "dividOperateDate": "2024-05-15",
                "dividCashPsBeforeTax": "0.5",
                "dividStocksPs": "0.4",
                "dividReserveToStockPs": "0.6",
            }
        ]
    )
    sp_bs = build_split_factors_from_baostock(bs_div_mixed)
    sp_ths = build_split_factors_from_ths([("2024-05-15", 0.5, 1.0)])
    assert sp_bs == [["2024-05-15", pytest.approx(2.0)]]
    assert sp_ths == [["2024-05-15", pytest.approx(2.0)]]
    # Pre-ex close = 20.0, cash = 0.5, 2-for-1 split -> ex-ref close = (20.0 - 0.5) / 2.0 = 9.75.
    # True ex-div market cap = 9.75 * 2e8 = 1.95e9 (drops by exact 0.5e8 cash payout, NOT frozen at 2.0e9!).
    raw_mixed = pd.DataFrame(
        [
            {"date": "2024-05-14", "instrument": "SH600001", "close": 20.0},
            {"date": "2024-05-15", "instrument": "SH600001", "close": 9.75},
        ]
    )
    out_m, _ = project_daily_pit_valuations(raw_mixed, fund_records[:4], split_factors={"SH600001": sp_bs})
    by_m = out_m.set_index("date")
    assert float(by_m.loc["2024-05-14", "total_market_cap"]) == pytest.approx(2.0e9, rel=1e-12)
    assert float(by_m.loc["2024-05-15", "total_market_cap"]) == pytest.approx(1.95e9, rel=1e-12)


def test_fetch_market_uses_pure_split_factors_for_pit_valuations():
    """End-to-end `fetch_market(include_fundamentals=True)` wires BaoStock `dividends()` pure split
    factors into `project_daily_pit_valuations()` instead of total-return `adjust_factors()`."""
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-06-28")]
    ex_day = "2024-05-15"

    class CashDivBaoStock:
        version = "test-cashdiv"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            all_d = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2022-01-01", "2024-08-31")]
            return [d for d in all_d if start <= d <= end]

        def members(self, index, day):
            return {"SH600001"}

        def daily(self, name, start, end):
            rows = []
            for d in self.trade_days(start, end):
                px = 10.0 if d < ex_day else 9.0
                rows.append(
                    {
                        "date": d,
                        "code": name,
                        "open": f"{px:.2f}",
                        "high": f"{px:.2f}",
                        "low": f"{px:.2f}",
                        "close": f"{px:.2f}",
                        "volume": "1000000",
                        "amount": f"{px * 1e6:.2f}",
                        "turn": "1.0",
                        "pctChg": "0.0",
                        "tradestatus": "1",
                        "isST": "0",
                    }
                )
            return pd.DataFrame(rows)

        def industries(self):
            return {"SH600001": "J66"}

        def adjust_factors(self, name, start, end):
            # Total-return backAdjustFactor jumps 1.0 -> 10/9 on pure cash dividend!
            return [["2022-01-04", 1.0], [ex_day, 10.0 / 9.0]]

        def dividends(self, name, year):
            if year == 2024:
                return pd.DataFrame(
                    [
                        {
                            "code": "sh.600001",
                            "dividOperateDate": ex_day,
                            "dividCashPsBeforeTax": "1.0",
                            "dividStocksPs": "0.0",
                            "dividReserveToStockPs": "0.0",
                        }
                    ]
                )
            return pd.DataFrame()

        def profit(self, name, year, quarter):
            if (year, quarter) != (2024, 1):
                return pd.DataFrame()
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": "2024-04-25",
                        "statDate": "2024-03-31",
                        "netProfit": "50000000",
                        "MBRevenue": "200000000",
                        "totalShare": "100000000",
                        "liqaShare": "80000000",
                    }
                ]
            )

    frame, _, _, _ = fetch_market(
        days[0],
        days[-1],
        index="hs300",
        memberships=[],
        client=CashDivBaoStock,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2022-01-04", 1.0]],
        include_fundamentals=True,
    )
    by_day = frame.set_index("date")
    assert float(by_day.loc["2024-05-14", "total_market_cap"]) == pytest.approx(1.0e9, rel=1e-12)
    assert float(by_day.loc["2024-05-15", "total_market_cap"]) == pytest.approx(0.9e9, rel=1e-12)


def test_sue_deep_historical_restatement_refreshes_up_to_13_quarters():
    """P3 SUE window (`<= 13`): restating `2020Q3` (13 quarters before `2023Q4`) alters `2020Q4` SQ
    (= YTD(2020Q4) - YTD(2020Q3)), which alters `2021Q4` YoY diff (8 quarters prior to `2023Q4`),
    which MUST causally refresh `2023Q4` `sue_pit` at the restatement's `available_at` (never backdated)."""
    base: list[dict] = []
    # Deterministic quarterly net profits across 2020Q1 .. 2023Q4 (16 quarters).
    sq_map: dict[tuple[int, int], float] = {}
    for yr in range(2020, 2024):
        ytd = 0.0
        for q in (1, 2, 3, 4):
            sq = 100.0 + (yr - 2020) * 15.0 + q * 3.0 + ((yr - 2020) * q) * 1.5
            sq_map[(yr, q)] = sq
            ytd += sq
            fp = f"{yr}Q{q}"
            stat_d = {1: f"{yr}-03-31", 2: f"{yr}-06-30", 3: f"{yr}-09-30", 4: f"{yr}-12-31"}[q]
            avail_d = {1: f"{yr}-04-26", 2: f"{yr}-08-21", 3: f"{yr}-10-26", 4: f"{yr + 1}-03-21"}[q]
            base.append(
                {
                    "instrument": "SH600001",
                    "field": "net_profit",
                    "value": ytd,
                    "effective_at": f"{stat_d}T15:00:00+08:00",
                    "available_at": f"{avail_d}T09:00:00+08:00",
                    "fiscal_period": fp,
                    "report_type": "original",
                    "revision_id": f"orig_{fp}",
                }
            )
    # Late restatement of 2020Q3 YTD on 2024-06-15 (+40.0): exact 13-quarter lag behind 2023Q4!
    old_20q3 = sum(sq_map[(2020, k)] for k in (1, 2, 3))
    base.append(
        {
            "instrument": "SH600001",
            "field": "net_profit",
            "value": old_20q3 + 40.0,
            "effective_at": "2020-09-30T15:00:00+08:00",
            "available_at": "2024-06-15T09:00:00+08:00",
            "fiscal_period": "2020Q3",
            "report_type": "restatement",
            "revision_id": "rest_2020Q3",
            "supersedes": "orig_2020Q3",
        }
    )

    derived, _ = derive_causal_fundamentals(base)
    sue_23q4 = [r for r in derived if r["field"] == "sue_pit" and r["fiscal_period"] == "2023Q4"]
    assert len(sue_23q4) == 2, "2023Q4 sue_pit must emit initial on 2024-03-21 and causal refresh on 2024-06-15"
    assert sue_23q4[0]["available_at"].startswith("2024-03-21")
    assert sue_23q4[1]["available_at"].startswith("2024-06-15")
    assert sue_23q4[1]["supersedes"] == sue_23q4[0]["revision_id"]
    assert abs(sue_23q4[1]["value"] - sue_23q4[0]["value"]) > 0.05

    # Hand-verify refreshed 2023Q4 SUE: 2020Q3 YTD +40 -> 2020Q4 SQ -40 -> 2021Q4 YoY diff +40.
    sq_mod = dict(sq_map)
    sq_mod[(2020, 3)] += 40.0
    sq_mod[(2020, 4)] -= 40.0
    cur_diff = sq_mod[(2023, 4)] - sq_mod[(2022, 4)]
    prior_diffs = [
        sq_mod[(yr, q)] - sq_mod[(yr - 1, q)]
        for yr, q in [
            (2023, 3), (2023, 2), (2023, 1), (2022, 4),
            (2022, 3), (2022, 2), (2022, 1), (2021, 4),
        ]
    ]
    expected_sue = cur_diff / float(np.std(np.asarray(prior_diffs, dtype=float), ddof=1))
    assert sue_23q4[1]["value"] == pytest.approx(expected_sue, rel=1e-12, abs=1e-12)


# ---------------------------------------------------------------------------
# 2. FD-P2: THS Direct REST Rate Limiter, Error Codes, Staging Cache & SEC-01
# ---------------------------------------------------------------------------


def test_ths_rest_rate_limit_backoff_error_codes_and_sec01(monkeypatch):
    """Verify <= 2.0 RPS hard cap (CODEX-FD-P2-02), token bucket pacing, 429/4001 jittered backoff + Retry-After,
    2001/2003 zero-retry fail-fast, scrub-before-slice (Q-P3-01), 1004 parameter conflict fail-fast,
    1002/1003 horizon clamp, meta_tickers exact params (S7-FD-P2-P2-01), /mcp/news disabled, and SEC-01=0."""
    # A) CODEX-FD-P2-02: Hard <= 2.0 RPS cap cannot be bypassed via max_rps > 2.0, max_rps <= 0, or env var!
    with pytest.raises(Refusal, match="market_contract"):
        Tonghuashun(TEST_API_KEY, max_rps=25.0)
    with pytest.raises(Refusal, match="market_contract"):
        Tonghuashun(TEST_API_KEY, max_rps=0.0)
    with pytest.raises(Refusal, match="market_contract"):
        Tonghuashun(TEST_API_KEY, max_rps=-1.0)
    monkeypatch.setenv("RAQS_TONGHUASHUN_MAX_RPS", "25")
    clamped_env_client = Tonghuashun(TEST_API_KEY)
    assert clamped_env_client._max_rps == pytest.approx(2.0), "env RAQS_TONGHUASHUN_MAX_RPS=25 must clamp to <= 2.0 RPS"
    monkeypatch.delenv("RAQS_TONGHUASHUN_MAX_RPS", raising=False)

    # B) /mcp/news is blocked with ZERO HTTP calls.
    http_calls: list[str] = []

    def fail_if_called(request, timeout):
        http_calls.append(request.full_url)
        raise AssertionError("HTTP should not be invoked")

    monkeypatch.setattr("urllib.request.urlopen", fail_if_called)
    fc = _FakeClock()
    client = Tonghuashun(TEST_API_KEY, max_rps=2.0, backoff_base_s=0.0, backoff_jitter_s=0.0, _clock=fc.clock, _sleep=fc.sleep)
    with pytest.raises(Refusal, match="market_source_unavailable"):
        client._get("/mcp/news")
    # Client-side statement `limit` + `start/end` conflict fails fast with ZERO HTTP calls.
    with pytest.raises(Refusal, match="market_contract"):
        client._get("/api/a-share/financials/income-statements", thscode="600519.SH", limit=4, start=1, end=2)
    assert http_calls == []

    # C) Token bucket enforces <= 2.0 RPS cleanly with burst=2 (3rd request sleeps exact 0.5s on virtual clock)
    #    and meta_tickers_search/list pass exact live REST query param names (S7-FD-P2-P2-01)!
    seen_queries: list[tuple[str, dict[str, list[str]]]] = []

    def _ok_open(req, timeout):
        parsed = urllib.parse.urlparse(req.full_url)
        seen_queries.append((parsed.path, urllib.parse.parse_qs(parsed.query)))
        return _JsonResponse({"code": 0, "message": "ok", "data": {"item": []}})

    monkeypatch.setattr("urllib.request.urlopen", _ok_open)
    fc_pace = _FakeClock()
    paced = Tonghuashun(TEST_API_KEY, max_rps=2.0, burst=2, backoff_base_s=0.0, backoff_jitter_s=0.0, _clock=fc_pace.clock, _sleep=fc_pace.sleep)
    paced.meta_tickers_search("600519", asset_type="stock", exchange="SH", limit=10)
    paced.meta_tickers_list(asset_type="stock", limit=50, offset=100)
    paced.meta_tickers_list(asset_type="etf", limit=20, offset=0)
    assert len(fc_pace.sleeps) == 1 and fc_pace.sleeps[0] == pytest.approx(0.5, abs=1e-9)
    assert seen_queries[0] == ("/api/meta/tickers/search", {"q": ["600519"], "asset_type": ["stock"], "exchange": ["SH"], "limit": ["10"]})
    assert seen_queries[1] == ("/api/meta/tickers/list", {"asset_type": ["stock"], "limit": ["50"], "offset": ["100"]})

    # D) 2001 / 2003 / 1004 fail fast with ZERO retries and scrub BEFORE [:200] slicing (Q-P3-01)!
    for code, expected_refusal in [(2001, "market_key"), (2003, "market_key"), (1004, "market_contract")]:
        attempts = {"n": 0}

        def _err_resp(req, timeout, _code=code):
            attempts["n"] += 1
            # Put key straddling char 190 so slicing before scrubbing would leave a leaked prefix!
            return _JsonResponse({"code": _code, "message": ("x" * 190) + TEST_API_KEY + " tail", "data": None})

        monkeypatch.setattr("urllib.request.urlopen", _err_resp)
        fc_e = _FakeClock()
        c = Tonghuashun(TEST_API_KEY, max_rps=2.0, max_retries=4, backoff_base_s=0.0, backoff_jitter_s=0.0, _clock=fc_e.clock, _sleep=fc_e.sleep)
        with pytest.raises(Refusal) as exc:
            c.meta_tickers_search("600519")
        assert exc.value.code == expected_refusal
        assert attempts["n"] == 1, f"code {code} must fail fast with ZERO retries"
        assert TEST_API_KEY not in str(exc.value.detail)
        assert TEST_API_KEY[:12] not in str(exc.value.detail), "scrub-before-slice must prevent truncated key prefix leak"
        assert TEST_API_KEY not in repr(c)

    # E) HTTP 429 (with Retry-After) + business code 4001 retry cleanly and succeed.
    seq = [
        urllib.error.HTTPError("https://fuyao.aicubes.cn/test", 429, "Too Many Requests", {"Retry-After": "1.25"}, io.BytesIO(b"")),
        _JsonResponse({"code": 4001, "message": "rate limit exceeded", "data": None}),
        _JsonResponse({"code": 0, "message": "success", "data": {"ok": True}}),
    ]
    idx = {"i": 0}

    def _retry_open(req, timeout):
        assert req.get_header("X-api-key") == TEST_API_KEY
        item = seq[idx["i"]]
        idx["i"] += 1
        if isinstance(item, Exception):
            raise item
        return item

    monkeypatch.setattr("urllib.request.urlopen", _retry_open)
    fc_r = _FakeClock()
    c_retry = Tonghuashun(TEST_API_KEY, max_rps=2.0, max_retries=3, backoff_base_s=1.0, backoff_jitter_s=0.0, _clock=fc_r.clock, _sleep=fc_r.sleep)
    out = c_retry.meta_tickers_search("600519")
    assert out == {"ok": True}
    assert c_retry.stats["rate_limits"] == 2
    assert c_retry.stats["retries"] == 2
    assert any(abs(s - 1.25) < 1e-9 for s in fc_r.sleeps), "Retry-After=1.25s must be honored"

    # Exhausted 4001 raises `market_rate_limit`.
    monkeypatch.setattr(
        "urllib.request.urlopen",
        lambda req, timeout: _JsonResponse({"code": 4001, "message": "throttled", "data": None}),
    )
    fc_ex = _FakeClock()
    c_exhaust = Tonghuashun(TEST_API_KEY, max_rps=2.0, max_retries=2, backoff_base_s=0.5, backoff_jitter_s=0.0, _clock=fc_ex.clock, _sleep=fc_ex.sleep)
    with pytest.raises(Refusal, match="market_rate_limit"):
        c_exhaust.meta_tickers_search("600519")
    assert c_exhaust.stats["requests"] == 3 and c_exhaust.stats["retries"] == 2

    # F) 1002 / 1003 horizon clamping on LHB & limit pools via `fetch_ths_events_range`.
    def _horizon_open(req, timeout):
        parsed = urllib.parse.urlparse(req.full_url)
        qs = urllib.parse.parse_qs(parsed.query)
        if parsed.path.endswith("dragon-tiger-list"):
            d = qs["date"][0]
            if d < "2026-01-01":
                return _JsonResponse({"code": 1003, "message": "date must be within one year", "data": None})
            return _JsonResponse({"code": 0, "message": "ok", "data": {"trade_date": d, "stock_items": []}})
        date_ms = int(qs["date_ms"][0])
        if date_ms < _ms("2026-01-01"):
            return _JsonResponse({"code": 1002, "message": "Invalid parameter format", "data": None})
        return _JsonResponse({"code": 0, "message": "ok", "data": {"item": []}})

    monkeypatch.setattr("urllib.request.urlopen", _horizon_open)
    fc_h = _FakeClock()
    c_hor = Tonghuashun(TEST_API_KEY, max_rps=2.0, _clock=fc_h.clock, _sleep=fc_h.sleep)
    notes: dict[str, int] = {}
    lhb_map, pools_map, clamped = fetch_ths_events_range(
        c_hor,
        ["2025-12-29", "2025-12-30", "2026-01-05", "2026-01-06"],
        quality_notes=notes,
    )
    assert set(lhb_map.keys()) == {"2026-01-05", "2026-01-06"}
    assert set(pools_map.keys()) == {"2026-01-05", "2026-01-06"}
    assert clamped == 2
    assert notes["ths_event_horizon_clamped_days"] == 2
    assert c_hor.stats["horizon_clamps"] == 2


def test_ths_staging_cache_resumable_and_zero_secret_leak(tmp_path: Path):
    """Content-addressed staging cache resumes without duplicate calls, strips BOTH secret keys AND
    exact secret values hidden inside arbitrary nested fields/tuples (CODEX-FD-P2-01, Q-P3-03, SEC-01=0),
    and rejects tampered files fail-closed."""
    spec = {
        "start": "2026-01-01",
        "end": "2026-01-10",
        "symbols": ["SH600519"],
        "api_key": TEST_API_KEY,
        "X-api-key": TEST_API_KEY,
        "note": f"spec-echo-{TEST_API_KEY}",
    }
    cache1 = FetchStagingCache(tmp_path, spec, secret_values=[TEST_API_KEY])
    assert TEST_API_KEY not in repr(cache1)
    assert cache1.load("ths_income", "SH600519") is None
    cache1.save(
        "ths_income",
        "SH600519",
        [
            {
                "thscode": "600519.SH",
                "net_profit": 123.0,
                "secret": TEST_API_KEY,
                "message": f"upstream echo {TEST_API_KEY}",
                "nested": ({"note": f"prefix-{TEST_API_KEY}-suffix", "token": TEST_API_KEY},),
            }
        ],
    )
    # Verify SEC-01=0 across EVERY byte of every file on disk under cache/fetch_staging!
    for file_p in (tmp_path / "cache" / "fetch_staging").rglob("*"):
        if file_p.is_file():
            text = file_p.read_text(encoding="utf-8")
            assert TEST_API_KEY not in text, f"API key leaked into staged file {file_p}"

    # Second instance with identical spec resumes directly from disk cache with scrubbed nested values!
    cache2 = FetchStagingCache(tmp_path, spec, secret_values=[TEST_API_KEY])
    loaded = cache2.load("ths_income", "SH600519")
    assert loaded == [
        {
            "thscode": "600519.SH",
            "net_profit": 123.0,
            "message": "upstream echo [REDACTED]",
            "nested": [{"note": "prefix-[REDACTED]-suffix"}],
        }
    ]
    assert cache2.hits == 1

    # Tampering with staged JSON triggers SHA-256 mismatch -> fail-closed None (cache miss).
    data_p, _ = cache2._entry_paths("ths_income", "SH600519")
    data_p.write_text('{"corrupt": true}', encoding="utf-8")
    assert cache2.load("ths_income", "SH600519") is None


# ---------------------------------------------------------------------------
# 3. FD-P2: THS 3 Statements Restatement Layer & BaoStock Coexistence
# ---------------------------------------------------------------------------


def test_ths_three_statements_restatement_pit_and_baostock_crosscheck(app):
    """THS comparative restated 3 statements (`report_date_ms` 12m after `period_end_ms`):
    - Anchored strictly at `post_close_rollover(report_date_ms)` as `report_type='restatement'`;
    - NEVER backdated to `period_end_ms` or overwriting BaoStock's original `pubDate`;
    - Extracts THS-only fields (`rd_expense`, `capex`, `cash_and_equivalents`, `accounts_receivable`,
      `total_debt_ths`, etc.) with complete Codex #1 four-tuple;
    - Produces BaoStock×THS cross-check report without mutating BaoStock original."""
    trading_dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2025-05-30")]

    bs_base = [
        {
            "instrument": "SH600519",
            "field": "net_profit",
            "value": 500e6,
            "effective_at": "2023-12-31T15:00:00+08:00",
            "available_at": "2024-03-21T09:00:00+08:00",
            "announced_at": "2024-03-20T18:00:00+08:00",
            "fiscal_period": "2023Q4",
            "report_type": "original",
            "revision_id": "bs_formal_2023Q4_2024-03-20",
            "disclosure_source": "baostock",
        },
        {
            "instrument": "SH600519",
            "field": "mb_revenue",
            "value": 2000e6,
            "effective_at": "2023-12-31T15:00:00+08:00",
            "available_at": "2024-03-21T09:00:00+08:00",
            "announced_at": "2024-03-20T18:00:00+08:00",
            "fiscal_period": "2023Q4",
            "report_type": "original",
            "revision_id": "bs_formal_2023Q4_2024-03-20",
            "disclosure_source": "baostock",
        },
    ]

    # THS returns comparative restated 2023Q4 disclosed on 2025-03-25 (12+ months later)!
    ths_raw = {
        "income": [
            {
                "thscode": "600519.SH",
                "fiscal_year": 2023,
                "fiscal_period": "Q4",
                "period_end_ms": _ms("2023-12-31"),
                "report_date_ms": _ms("2025-03-25"),
                "operating_income": 2050e6,
                "operating_costs": 200e6,
                "research_and_development_expenses": 80e6,
                "operating_profit": 700e6,
                "interest_expenses": 10e6,
                "net_profit": 520e6,
                "parent_holder_net_profit": 510e6,
                "basic_eps": 40.5,
            }
        ],
        "balance": [
            {
                "thscode": "600519.SH",
                "fiscal_year": 2023,
                "fiscal_period": "Q4",
                "period_end_ms": _ms("2023-12-31"),
                "report_date_ms": _ms("2025-03-25"),
                "assets_total": 6000e6,
                "total_current_assets": 3200e6,
                "cash": 900e6,
                "accounts_receivable": 300e6,
                "total_debt": 600e6,
                "holder_equity_total": 4000e6,
            }
        ],
        "cash_flow": [
            {
                "thscode": "600519.SH",
                "fiscal_year": 2023,
                "fiscal_period": "Q4",
                "period_end_ms": _ms("2023-12-31"),
                "report_date_ms": _ms("2025-03-25"),
                "act_cash_flow_net": 650e6,
                "invest_cash_flow_net": -250e6,
                "financing_cash_flow_net": -300e6,
                "pay_dividends_profits_interest_cash": 280e6,
                "pay_fixed_assets_etc_cash": 120e6,
            }
        ],
    }

    ths_recs, ths_prov, cross_check, notes = normalize_ths_statements(
        ths_raw,
        trading_dates=trading_dates,
        baostock_base_records=bs_base,
        require_calendar_cover=True,
    )
    assert notes == {}
    assert {"rd_expense", "capex", "cash_and_equivalents", "accounts_receivable", "total_debt_ths"} <= set(ths_prov)
    assert ths_prov["rd_expense"]["unit"] == "CNY_yuan" and ths_prov["rd_expense"]["currency"] == "CNY"
    assert ths_prov["basic_eps_ths"]["unit"] == "CNY_per_share" and ths_prov["basic_eps_ths"]["currency"] == "CNY"
    assert cross_check["pairs_compared"] == 2
    assert cross_check["disagreement_count"] == 2  # +4% net_profit & +2.5% mb_revenue exceed 2% tolerance

    combined = normalize_attributes(pd.DataFrame(bs_base + ths_recs))
    # Before THS report_date_ms rollover (2025-03-26): MUST see BaoStock's original 500e6, NOT THS 520e6, and NO rd_expense!
    asof_before = resolve_bitemporal_versions(combined, "2024-06-03", instrument="SH600519")
    assert asof_before["latest"]["SH600519"]["net_profit"]["value"] == pytest.approx(500e6)
    assert asof_before["latest"]["SH600519"]["net_profit"]["report_type"] == "original"
    assert "rd_expense" not in asof_before["latest"]["SH600519"]
    # Even on 2025-03-25 close (15:00), post-close report_date_ms (18:00 -> rolled to 2025-03-26 09:00) is NOT visible yet!
    asof_same_day = resolve_bitemporal_versions(combined, "2025-03-25", instrument="SH600519")
    assert asof_same_day["latest"]["SH600519"]["net_profit"]["value"] == pytest.approx(500e6)
    # On 2025-03-26 open/close: THS restatement becomes visible with supersedes linked cleanly!
    asof_after = resolve_bitemporal_versions(combined, "2025-03-26", instrument="SH600519")
    assert asof_after["latest"]["SH600519"]["net_profit"]["value"] == pytest.approx(520e6)
    assert asof_after["latest"]["SH600519"]["net_profit"]["report_type"] == "restatement"
    assert asof_after["latest"]["SH600519"]["net_profit"]["supersedes"] == "bs_formal_2023Q4_2024-03-20"
    assert asof_after["latest"]["SH600519"]["rd_expense"]["value"] == pytest.approx(80e6)
    assert asof_after["latest"]["SH600519"]["capex"]["value"] == pytest.approx(120e6)

    # Register in Datasets and confirm field_pit_status passes strict Codex #1 validation!
    price_df = pd.DataFrame(
        [{"date": d, "instrument": "SH600519", "open": 1500.0, "high": 1510.0, "low": 1490.0, "close": 1500.0, "volume": 1e5} for d in trading_dates[:10]]
    )
    meta = app.datasets.register(
        price_df,
        {"name": "THS 3-stmt PIT check", "kind": "public"},
        attributes=pd.DataFrame(bs_base + ths_recs),
        attributes_source={
            "name": "BaoStock + THS 3 statements",
            "kind": "public",
            "field_provenance": {
                **ths_prov,
                "net_profit": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"},
                "mb_revenue": {"pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"},
            },
        },
    )
    for fld in ("rd_expense", "capex", "cash_and_equivalents", "basic_eps_ths"):
        st = field_pit_status(meta, fld)
        assert st["pit_eligible"] is True and st["pit_grade"] == "pit_verified"


# ---------------------------------------------------------------------------
# 4. FD-P2: Event Pulses (100x Unit Alignment + Next-Day 0.0 Reset)
# ---------------------------------------------------------------------------


def test_ths_event_pulses_unit_alignment_post_close_rollover_and_next_day_zero_reset(app):
    """LHB (decimal) & Limit-Up/Down/Break (percent -> /100 decimal) event_pulse invariants:
    1) Zero same-day close lookahead (post-close rollover to next trading day pre-open);
    2) Exact 100x scale normalization (LHB 0.099863 stays 0.099863; limit-up 10.0 -> 0.10);
    3) Explicit next-trading-day 0.0 reset prevents `select()` from carrying pulses across quiet days;
    4) Consecutive events do not conflict with reset records."""
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]
    lhb_by_day = {
        "2026-01-05": {
            "trade_date": "2026-01-05",
            "stock_items": [
                {
                    "thscode": "600001.SH",
                    "range_days": 1,
                    "change": 0.099863,          # ALREADY decimal!
                    "net_value": 50_000_000.0,
                    "net_rate": 0.0512,          # ALREADY decimal!
                    "org_net_value": 30_000_000.0,
                    "org_net_rate": 0.0312641,   # ALREADY decimal!
                    "hot_money_net_value": 15_000_000.0,
                }
            ],
        }
    }
    limit_pools_by_day = {
        "2026-01-05": {
            "up": [
                {
                    "thscode": "600001.SH",
                    "price_change_ratio_pct": 10.0,  # PERCENT -> MUST become 0.10 decimal!
                    "seal_money": 80_000_000.0,
                    "max_seal_money": 120_000_000.0,
                    "continue_day_cnt": 2,
                    "open_times": 1,
                }
            ],
            "down": [],
            "break": [],
        },
        "2026-01-06": {
            "up": [
                {
                    "thscode": "600002.SH",
                    "price_change_ratio_pct": 9.98,  # PERCENT -> 0.0998 decimal!
                    "seal_money": 40_000_000.0,
                    "max_seal_money": 45_000_000.0,
                    "continue_day_cnt": 1,
                    "open_times": 0,
                }
            ],
            "down": [],
            "break": [],
        },
    }

    ev_recs, ev_prov, ev_notes = normalize_ths_event_pulses(
        lhb_by_day,
        limit_pools_by_day,
        trading_dates=days,
        universe=["SH600001", "SH600002"],
        require_calendar_cover=True,
    )
    assert ev_notes == {}
    assert ev_prov["lhb_change"]["unit"] == "decimal" and ev_prov["lhb_change"]["carry_semantics"] == "event_pulse"
    assert ev_prov["limit_up_return"]["unit"] == "decimal" and ev_prov["limit_up_return"]["carry_semantics"] == "event_pulse"

    price_df = pd.DataFrame(
        [
            {"date": d, "instrument": inst, "open": 10.0, "high": 10.5, "low": 9.8, "close": 10.2, "volume": 1e6}
            for d in days
            for inst in ("SH600001", "SH600002")
        ]
    )
    meta = app.datasets.register(
        price_df,
        {"name": "THS event pulses", "kind": "public"},
        attributes=pd.DataFrame(ev_recs),
        attributes_source={"name": "THS event pulses", "kind": "public", "field_provenance": ev_prov},
    )
    pool = select(app.datasets.frame(meta["id"]), app.datasets.attributes(meta["id"]), UniverseSpec(), "cn", metadata=meta)
    p1 = pool[pool["instrument"] == "SH600001"].set_index("date")
    p2 = pool[pool["instrument"] == "SH600002"].set_index("date")

    # 2026-01-05 close: post-close LHB/limit-up MUST NOT be visible yet (zero same-day lookahead)!
    assert pd.isna(p1.loc["2026-01-05", "lhb_flag"])
    assert pd.isna(p1.loc["2026-01-05", "limit_up_flag"])
    # 2026-01-06 close: 2026-01-05 event is visible with exact aligned decimal units!
    assert float(p1.loc["2026-01-06", "lhb_flag"]) == pytest.approx(1.0)
    assert float(p1.loc["2026-01-06", "lhb_change"]) == pytest.approx(0.099863, abs=1e-12)
    assert float(p1.loc["2026-01-06", "lhb_org_net_rate"]) == pytest.approx(0.0312641, abs=1e-12)
    assert float(p1.loc["2026-01-06", "limit_up_flag"]) == pytest.approx(1.0)
    assert float(p1.loc["2026-01-06", "limit_up_return"]) == pytest.approx(0.10, abs=1e-12)
    assert float(p1.loc["2026-01-06", "lu_seal_money"]) == pytest.approx(80_000_000.0)
    # 2026-01-07 & 2026-01-08: SH600001 explicitly resets to 0.0 (ZERO stale ffill across quiet days!)
    for quiet_d in ("2026-01-07", "2026-01-08", "2026-01-09"):
        assert float(p1.loc[quiet_d, "lhb_flag"]) == 0.0
        assert float(p1.loc[quiet_d, "lhb_change"]) == 0.0
        assert float(p1.loc[quiet_d, "limit_up_flag"]) == 0.0
        assert float(p1.loc[quiet_d, "limit_up_return"]) == 0.0
        assert float(p1.loc[quiet_d, "lu_seal_money"]) == 0.0
    # SH600002 is NaN before first_eff_day (2026-01-05), symmetric 0.0 baseline on 2026-01-06 (R2-P1-02),
    # jumps to 1.0 on 2026-01-07 for its 2026-01-06 limit-up, and resets cleanly to 0.0 on 2026-01-08!
    assert pd.isna(p2.loc["2026-01-05", "limit_up_flag"])
    assert float(p2.loc["2026-01-06", "limit_up_flag"]) == 0.0
    assert float(p2.loc["2026-01-07", "limit_up_flag"]) == pytest.approx(1.0)
    assert float(p2.loc["2026-01-07", "limit_up_return"]) == pytest.approx(0.0998, abs=1e-12)
    assert float(p2.loc["2026-01-08", "limit_up_flag"]) == 0.0


# ---------------------------------------------------------------------------
# 5. FD-P2: .TI Index, ETF Historical, Forward Fund Holdings & 4 Fail-Closed Gates
# ---------------------------------------------------------------------------


def test_ths_index_ti_etf_forward_holdings_and_four_fail_closed_endpoints(monkeypatch):
    """Verify `.TI` index & ETF historical (`pit_verified`), forward-only fund holdings (`publish_date_ms`),
    and strict Fail-Closed gates across all 4 non-PIT endpoints."""
    called_paths: list[str] = []

    def _mock_open(req, timeout):
        parsed = urllib.parse.urlparse(req.full_url)
        qs = urllib.parse.parse_qs(parsed.query)
        called_paths.append(parsed.path)
        if parsed.path == "/api/a-share-index/prices/historical":
            assert qs["thscode"][0] == "881121.TI"
            return _JsonResponse(
                {
                    "code": 0,
                    "message": "ok",
                    "data": {
                        "item": [
                            {
                                "date_ms": _ms("2026-01-05"),
                                "open_price": 4200.0,
                                "high_price": 4250.0,
                                "low_price": 4180.0,
                                "close_price": 4230.0,
                                "volume": 5e8,
                                "turnover": 1.2e10,
                            }
                        ]
                    },
                }
            )
        if parsed.path == "/api/fund/market/historical":
            if qs["thscode"][0] == "000001.OF":
                return _JsonResponse({"code": 3004, "message": "not an ETF", "data": None})
            return _JsonResponse(
                {
                    "code": 0,
                    "message": "ok",
                    "data": {
                        "item": [
                            {
                                "date_ms": _ms("2026-01-05"),
                                "open_price": 4.10,
                                "high_price": 4.15,
                                "low_price": 4.08,
                                "close_price": 4.12,
                                "volume": 1e7,
                                "turnover": 4.12e7,
                            }
                        ]
                    },
                }
            )
        if parsed.path == "/api/fund/portfolio/holdings":
            return _JsonResponse(
                {
                    "code": 0,
                    "message": "ok",
                    "data": {
                        "holdings": [
                            {
                                "thscode": "600519.SH",
                                "hold_ratio": 9.55,
                                "position_capital": 1_500_000_000.0,
                                "position_count": 1_000_000.0,
                                "end_date_ms": _ms("2025-12-31"),
                                "publish_date_ms": _ms("2026-01-20"),
                            }
                        ]
                    },
                }
            )
        return _JsonResponse({"code": 0, "message": "ok", "data": {"items": []}})

    monkeypatch.setattr("urllib.request.urlopen", _mock_open)
    fc_ep = _FakeClock()
    client = Tonghuashun(TEST_API_KEY, max_rps=2.0, _clock=fc_ep.clock, _sleep=fc_ep.sleep)

    # 1. THS `.TI` board index historical -> pit_verified!
    ti_df = client.index_history("881121.TI", "2026-01-01", "2026-01-10")
    assert len(ti_df) == 1 and float(ti_df.iloc[0]["close"]) == pytest.approx(4230.0)
    assert ti_df.attrs["pit_policy"]["pit_eligible"] is True

    # 2. ETF historical -> pit_verified; non-ETF mutual fund (3004) -> graceful empty!
    etf_df = client.etf_history("510300.SH", "2020-01-01", "2026-01-10")
    assert len(etf_df) == 1 and etf_df.attrs["pit_policy"]["pit_eligible"] is True
    assert client.etf_history("000001.OF", "2025-01-01", "2026-01-10").empty

    # 3. Forward-only fund holdings with publish_date_ms -> hold_ratio normalized /100 to decimal!
    hold_res = client.fund_holdings_latest("510300.SH")
    assert hold_res["pit_policy"]["pit_eligible"] is True
    cal = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2026-01-01", "2026-02-10")]
    h_recs, h_prov = normalize_ths_fund_holdings_latest(hold_res["items"], trading_dates=cal)
    hr_rec = next(r for r in h_recs if r["field"] == "fund_hold_ratio")
    assert hr_rec["value"] == pytest.approx(0.0955, abs=1e-12)
    assert hr_rec["available_at"].startswith("2026-01-21")
    assert h_prov["fund_hold_ratio"]["unit"] == "decimal"

    # Passing non-PIT stock-history (missing publish_date_ms / stripped suffix) MUST fail closed!
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        normalize_ths_fund_holdings_latest(
            [{"thscode": "000858", "hold_ratio": 8.0, "end_date_ms": _ms("2025-12-31")}],
            trading_dates=cal,
        )

    # 4. ALL 4 Fail-Closed non-PIT endpoints MUST fail closed by default (ZERO HTTP calls)!
    calls_before = len(called_paths)
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        client.valuations_snapshot(["SH600519"])
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        client.financials_indicators("SH600519", "2025-4")
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        client.index_constituents("000905.SH")
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        client.fund_stock_history("510300.SH")
    assert len(called_paths) == calls_before, "4 fail-closed endpoints must block before hitting network"

    # Explicit descriptive-only mode tags pit_eligible=False accurately for all 4 endpoints!
    for res, expected_grade in [
        (client.valuations_snapshot(["SH600519"], allow_descriptive=True), "current_only"),
        (client.financials_indicators("SH600519", "2025-4", allow_descriptive=True), "unverified"),
        (client.index_constituents("000905.SH", allow_descriptive=True), "current_only"),
        (client.fund_stock_history("510300.SH", allow_descriptive=True), "unverified"),
    ]:
        assert res["pit_policy"]["pit_eligible"] is False
        assert res["pit_policy"]["pit_grade"] == expected_grade

    assert {
        "/api/a-share/valuations/snapshot",
        "/api/a-share/financials/indicators",
        "/api/a-share-index/constituents/ths-stock-list",
        "/api/fund/portfolio/stock-history",
        "/mcp/news",
    } <= FAIL_CLOSED_THS_ENDPOINTS
    for blocked_ep in FAIL_CLOSED_THS_ENDPOINTS:
        assert THS_ENDPOINT_PIT_POLICY[blocked_ep]["pit_eligible"] is False
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            assert_ths_endpoint_pit_eligible(blocked_ep)


# ---------------------------------------------------------------------------
# 6. FD-P3: Intraday Microstructure Aggregator (8 Features, Cutoff, Split Invariance)
# ---------------------------------------------------------------------------


def _build_minute_session(
    day: str,
    instrument: str,
    *,
    minutes: int = 5,
    price_scale: float = 1.0,
    vol_scale: float = 1.0,
    seed: int = 42,
) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    rows = []
    px = 20.0 * price_scale
    for sess_start, sess_end in (("09:30", "11:30"), ("13:00", "15:00")):
        stamps = pd.date_range(f"{day}T{sess_start}", f"{day}T{sess_end}", freq=f"{minutes}min", inclusive="left")
        for st in stamps:
            ret = float(rng.normal(0.0002, 0.004))
            op = px
            cl = px * math.exp(ret)
            hi = max(op, cl) * 1.002
            lo = min(op, cl) * 0.998
            vol = float(rng.integers(50_000, 300_000)) * vol_scale
            vwap_bar = (op + hi + lo + cl) / 4.0
            amt = vwap_bar * vol
            end_st = st + pd.Timedelta(minutes=minutes)
            rows.append(
                {
                    "date": st.strftime("%Y-%m-%dT%H:%M:%S"),
                    "instrument": instrument,
                    "open": op,
                    "high": hi,
                    "low": lo,
                    "close": cl,
                    "volume": vol,
                    "amount": amt,
                    "available_at": f"{end_st.strftime('%Y-%m-%dT%H:%M:%S')}+08:00",
                }
            )
            px = cl
    return pd.DataFrame(rows)


def test_intraday_microstructure_exact_arithmetic_and_smart_money_q():
    """Hand-verify all 8 intraday microstructure features to 1e-12 on a 48-bar 5m session,
    and verify 15m/30m/60m frequencies run cleanly."""
    df = _build_minute_session("2024-05-10", "SH600001", minutes=5, seed=7)
    agg, col_pit = aggregate_intraday_features(df, minutes=5)
    assert len(agg) == 1
    row = agg.iloc[0]
    assert row["date"] == "2024-05-10"
    assert row["instrument"] == "SH600001"
    assert row["available_at"] == "2024-05-10T15:00:00+08:00"
    assert set(col_pit.keys()) == set(INTRADAY_FEATURE_COLUMNS)

    # Independent hand-calculation of every single feature (R2-P1-05: bar-0 open->close + Amaya 2015 sqrt(M)/M):
    c = df["close"].to_numpy(dtype=float)
    o = df["open"].to_numpy(dtype=float)
    v = df["volume"].to_numpy(dtype=float)
    a = df["amount"].to_numpy(dtype=float)
    bar_r = np.concatenate([[math.log(c[0] / o[0])], np.log(c[1:] / c[:-1])])
    m_bars = len(bar_r)
    rv_sq = float(np.sum(bar_r**2))
    assert float(row["intraday_rv"]) == pytest.approx(math.sqrt(rv_sq), rel=1e-12)
    assert float(row["intraday_rskew"]) == pytest.approx(math.sqrt(m_bars) * float(np.sum(bar_r**3)) / (rv_sq**1.5), rel=1e-12)
    assert float(row["intraday_rkurt"]) == pytest.approx(m_bars * float(np.sum(bar_r**4)) / (rv_sq**2), rel=1e-12)
    vwap = float(np.sum(a) / np.sum(v))
    assert float(row["vwap_close_gap"]) == pytest.approx((c[-1] - vwap) / vwap, rel=1e-12)
    # 5m bars: first 6 bars are 09:30..09:55; last 6 bars are 14:30..14:55.
    assert float(row["open_vol_share"]) == pytest.approx(float(np.sum(v[:6]) / np.sum(v)), rel=1e-12)
    assert float(row["close_vol_share"]) == pytest.approx(float(np.sum(v[-6:]) / np.sum(v)), rel=1e-12)
    am_ret = c[23] / o[0] - 1.0
    pm_ret = c[47] / o[24] - 1.0
    assert float(row["am_pm_ret_spread"]) == pytest.approx(pm_ret - am_ret, rel=1e-12)
    # Smart-money Q hand check:
    scores = np.abs(bar_r) / np.sqrt(v)
    order = sorted(range(len(c)), key=lambda i: (-scores[i], i))
    target = 0.20 * float(np.sum(v))
    acc_v, acc_not = 0.0, 0.0
    for k in order:
        rem = target - acc_v
        if rem <= 1e-15:
            break
        take = min(v[k], rem)
        acc_v += take
        acc_not += take * (a[k] / v[k])
    expected_smq = (acc_not / acc_v) / vwap - 1.0
    assert float(row["smart_money_q"]) == pytest.approx(expected_smq, rel=1e-12)

    # All supported frequencies (15, 30, 60) produce finite non-NaN outputs INCLUDING 60m 4-bar kurtosis (R2-P1-05)!
    for freq_m in (15, 30, 60):
        df_m = _build_minute_session("2024-05-10", "SH600001", minutes=freq_m, seed=freq_m)
        agg_m, _ = aggregate_intraday_features(df_m, minutes=freq_m)
        assert np.isfinite(float(agg_m.iloc[0]["intraday_rv"]))
        assert np.isfinite(float(agg_m.iloc[0]["intraday_rskew"]))
        assert np.isfinite(float(agg_m.iloc[0]["intraday_rkurt"])), f"{freq_m}m realized kurtosis must be finite"
        assert np.isfinite(float(agg_m.iloc[0]["vwap_close_gap"]))
        assert np.isfinite(float(agg_m.iloc[0]["smart_money_q"]))


def test_intraday_causal_cutoff_missing_bar_fail_closed_and_prefix_invariance():
    """Verify:
    1) Post-close bar (`available_at > 15:00+08:00`) fails closed with `Refusal('intraday_lookahead')`;
    2) Missing-bar session (< 90% coverage, 43/48 bars) produces NaN for ALL 8 features (zero interpolation);
    3) Exact prefix-truncation invariance across multi-day panels."""
    days = ["2024-05-06", "2024-05-07", "2024-05-08", "2024-05-09", "2024-05-10"]
    full = pd.concat(
        [_build_minute_session(d, "SH600001", minutes=5, seed=100 + i) for i, d in enumerate(days)],
        ignore_index=True,
    )

    # 1. Injecting a 15:00-15:05 post-close bar MUST raise `intraday_lookahead`!
    leaked = pd.concat(
        [
            full,
            pd.DataFrame(
                [
                    {
                        "date": "2024-05-10T15:00:00",
                        "instrument": "SH600001",
                        "open": 20.0,
                        "high": 20.5,
                        "low": 19.9,
                        "close": 20.4,
                        "volume": 100_000.0,
                        "amount": 2_020_000.0,
                        "available_at": "2024-05-10T15:05:00+08:00",
                    }
                ]
            ),
        ],
        ignore_index=True,
    )
    with pytest.raises(Refusal, match="intraday_lookahead"):
        aggregate_intraday_features(leaked, minutes=5, strict_cutoff=True)

    # 2. Drop 5 bars from 2024-05-08 (43/48 < 44 = ceil(0.9 * 48)) -> ALL 8 features MUST be NaN!
    mask_drop = (full["date"].str.startswith("2024-05-08")) & (full["date"].isin(full[full["date"].str.startswith("2024-05-08")]["date"].iloc[:5]))
    partial = full.loc[~mask_drop].copy()
    agg_partial, _ = aggregate_intraday_features(partial, minutes=5, min_coverage=0.90)
    by_d = agg_partial.set_index("date")
    for col in INTRADAY_FEATURE_COLUMNS:
        assert pd.isna(by_d.loc["2024-05-08", col]), f"incomplete session must emit NaN for {col}"
        assert np.isfinite(float(by_d.loc["2024-05-07", col])), f"complete session must be finite for {col}"

    # 3. Prefix-truncation invariance: days 1..3 aggregated alone === days 1..3 from full 5-day aggregation!
    agg_full, _ = aggregate_intraday_features(full, minutes=5)
    agg_prefix, _ = aggregate_intraday_features(full[full["date"].str[:10] <= "2024-05-08"], minutes=5)
    lhs = agg_full[agg_full["date"] <= "2024-05-08"].reset_index(drop=True)
    rhs = agg_prefix.reset_index(drop=True)
    for col in INTRADAY_FEATURE_COLUMNS:
        np.testing.assert_allclose(lhs[col].to_numpy(dtype=float), rhs[col].to_numpy(dtype=float), rtol=0.0, atol=1e-15)

    # 4. Duplicate bar timestamps fail closed (cannot spoof coverage); flat-price & zero-volume sessions emit finite/NaN with zero +/-inf!
    dup_df = pd.concat([full.iloc[:1], full.iloc[:48]], ignore_index=True)
    with pytest.raises(Refusal, match="intraday_duplicate"):
        aggregate_intraday_features(dup_df, minutes=5)
    flat_df = full.iloc[:48].copy()
    flat_df[["open", "high", "low", "close"]] = 20.0
    flat_df["volume"] = 0.0
    flat_df["amount"] = 0.0
    agg_flat, _ = aggregate_intraday_features(flat_df, minutes=5)
    assert float(agg_flat.iloc[0]["intraday_rv"]) == 0.0
    assert pd.isna(agg_flat.iloc[0]["intraday_rskew"]) and pd.isna(agg_flat.iloc[0]["intraday_rkurt"])
    assert pd.isna(agg_flat.iloc[0]["vwap_close_gap"]) and pd.isna(agg_flat.iloc[0]["smart_money_q"])
    assert not np.isinf(agg_flat[list(INTRADAY_FEATURE_COLUMNS)].to_numpy(dtype=float)).any()


def test_intraday_features_dataset_register_expression_fields_and_back_adjust_invariance(app):
    """Verify `attach_intraday_features()` registers cleanly in `Datasets`, exposes all 8 features
    via `expression_fields()`, passes strict PIT validation, and is 100% split/back-adjust invariant."""
    days = ["2024-05-13", "2024-05-14", "2024-05-15", "2024-05-16"]
    # Simulate 2-for-1 split on 2024-05-15: prices halve (0.5x) and volumes double (2.0x)!
    min_raw = pd.concat(
        [
            _build_minute_session(
                d,
                "SH600001",
                minutes=5,
                price_scale=(1.0 if d < "2024-05-15" else 0.5),
                vol_scale=(1.0 if d < "2024-05-15" else 2.0),
                seed=500 + i,
            )
            for i, d in enumerate(days)
        ],
        ignore_index=True,
    )
    # Same sessions WITHOUT split scaling to prove exact split-invariance of all 8 intraday features!
    min_unsplit = pd.concat(
        [_build_minute_session(d, "SH600001", minutes=5, price_scale=1.0, vol_scale=1.0, seed=500 + i) for i, d in enumerate(days)],
        ignore_index=True,
    )
    agg_split, _ = aggregate_intraday_features(min_raw, minutes=5)
    agg_unsplit, _ = aggregate_intraday_features(min_unsplit, minutes=5)
    for col in INTRADAY_FEATURE_COLUMNS:
        np.testing.assert_allclose(
            agg_split[col].to_numpy(dtype=float),
            agg_unsplit[col].to_numpy(dtype=float),
            rtol=1e-12,
            atol=1e-12,
        )

    daily = pd.DataFrame(
        [
            {
                "date": d,
                "instrument": "SH600001",
                "open": 20.0 if d < "2024-05-15" else 10.0,
                "high": 21.0 if d < "2024-05-15" else 10.5,
                "low": 19.0 if d < "2024-05-15" else 9.5,
                "close": 20.0 if d < "2024-05-15" else 10.0,
                "volume": 5e6 if d < "2024-05-15" else 1e7,
            }
            for d in days
        ]
    )
    augmented, col_pit = attach_intraday_features(daily, min_raw, minutes=5)
    assert col_pit == INTRADAY_COLUMN_PIT
    meta = app.datasets.register(
        augmented,
        {
            "name": "Daily + Intraday Microstructure",
            "kind": "public",
            "adjustment": "raw",
            "adjustment_factors": {"SH600001": [["2024-05-13", 1.0], ["2024-05-15", 2.0]]},
            "column_pit": col_pit,
        },
    )
    expr = app.datasets.expression_fields(meta["id"])
    assert set(INTRADAY_FEATURE_COLUMNS) <= expr["panel_extra"]
    assert set(INTRADAY_FEATURE_COLUMNS) <= expr["all"]
    for col in INTRADAY_FEATURE_COLUMNS:
        st = field_pit_status(meta, col)
        assert st["pit_eligible"] is True and st["back_adjust"] == "invariant"

    raw_f = app.datasets.frame(meta["id"], adjusted=False)
    adj_f = app.datasets.frame(meta["id"], adjusted=True)
    # Close doubled after 2x back-adjustment on post-split days, while ALL 8 intraday columns stay bit-identical!
    assert float(adj_f.loc[adj_f["date"] == "2024-05-15", "close"].iloc[0]) == pytest.approx(20.0)
    for col in INTRADAY_FEATURE_COLUMNS:
        np.testing.assert_allclose(
            adj_f[col].to_numpy(dtype=float),
            raw_f[col].to_numpy(dtype=float),
            rtol=0.0,
            atol=0.0,
        )
    # Direct `back_adjusted()` sanity check as well:
    direct_adj = back_adjusted(augmented, {"SH600001": [["2024-05-13", 1.0], ["2024-05-15", 2.0]]})
    for col in INTRADAY_FEATURE_COLUMNS:
        np.testing.assert_allclose(direct_adj[col].to_numpy(dtype=float), augmented[col].to_numpy(dtype=float), rtol=0.0, atol=0.0)


# ---------------------------------------------------------------------------
# 7. THS Plugin Manifest, Skill & Organization Connector Contract
# ---------------------------------------------------------------------------


def test_ths_plugin_manifest_and_organization_connector_contract():
    repo_root = Path(__file__).resolve().parent.parent
    manifest = json.loads((repo_root / "deploy" / "plugins" / "tonghuashun" / "plugin.json").read_text(encoding="utf-8"))
    skill_md = (repo_root / "deploy" / "plugins" / "tonghuashun" / "skills" / "tonghuashun-lookup" / "SKILL.md").read_text(encoding="utf-8")

    assert manifest["name"] == "Tonghuashun Financial Data"
    assert manifest["version"] == "0.2.0"
    assert "never enter a measurement or a backtest" not in manifest["description"]
    assert "valuations/snapshot" in manifest["description"]
    assert "financials/indicators" in manifest["description"]
    assert "constituents/ths-stock-list" in manifest["description"]
    assert "fund/portfolio/stock-history" in manifest["description"]
    assert "/mcp/news" in manifest["description"]

    for blocked in (
        "/api/a-share/valuations/snapshot",
        "/api/a-share/financials/indicators",
        "/api/a-share-index/constituents/ths-stock-list",
        "/api/fund/portfolio/stock-history",
        "/mcp/news",
    ):
        assert blocked in skill_md

    ths_conn = CONNECTORS["ths-market"]
    assert "Direct REST PIT" in ths_conn["provides"]
    assert "3-statement restatement" in ths_conn["provides"]
    assert "event pulses" in ths_conn["provides"]


def test_fetch_market_end_to_end_ths_statements_events_and_staging_resume(app, tmp_path: Path):
    """End-to-end `fetch_market(..., prices=..., include_fundamentals=True, include_ths_statements=True,
    include_ths_events=True, staging_root=...)` verifies BaoStock+THS multi-source coexistence,
    resumable staging hit on second run, and SEC-01=0 across manifest and staged cache."""
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]
    cal_all = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2026-02-28")]
    calls = {"income": 0, "lhb": 0}

    class MiniBao:
        version = "mini-bao"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in cal_all if start <= d <= end]

        def members(self, index, day):
            return {"SH600519"}

        def daily(self, name, start, end):
            return pd.DataFrame(
                [
                    {
                        "date": d,
                        "code": name,
                        "open": "1500",
                        "high": "1510",
                        "low": "1490",
                        "close": "1500",
                        "volume": "100000",
                        "amount": "150000000",
                        "turn": "0.1",
                        "pctChg": "0.5",
                        "tradestatus": "1",
                        "isST": "0",
                    }
                    for d in self.trade_days(start, end)
                ]
            )

        def industries(self):
            return {"SH600519": "C15"}

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0]]

        def dividends(self, name, year):
            return pd.DataFrame()

        def profit(self, name, year, quarter):
            if (year, quarter) != (2024, 4):
                return pd.DataFrame()
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": "2025-03-20",
                        "statDate": "2024-12-31",
                        "netProfit": "80000000000",
                        "MBRevenue": "170000000000",
                        "totalShare": "1256000000",
                        "liqaShare": "1256000000",
                    }
                ]
            )

    class MiniTHS:
        version = "rest-v2"

        def history(self, name, start, end):
            ds = [d for d in cal_all if start <= d <= end]
            return pd.DataFrame(
                {
                    "date": ds,
                    "open": 1500.0,
                    "high": 1510.0,
                    "low": 1490.0,
                    "close": 1500.0,
                    "volume": 100000.0,
                    "amount": 150000000.0,
                }
            )

        def events(self, name, end):
            return []

        def income_statements(self, name, start, end, *, period="quarterly"):
            calls["income"] += 1
            return [
                {
                    "thscode": "600519.SH",
                    "fiscal_year": 2024,
                    "fiscal_period": "Q4",
                    "period_end_ms": _ms("2024-12-31"),
                    "report_date_ms": _ms("2026-01-05"),
                    "operating_income": 170500000000.0,
                    "net_profit": 80500000000.0,
                    "research_and_development_expenses": 500000000.0,
                }
            ]

        def balance_sheets(self, name, start, end, *, period="quarterly"):
            return [
                {
                    "thscode": "600519.SH",
                    "fiscal_year": 2024,
                    "fiscal_period": "Q4",
                    "period_end_ms": _ms("2024-12-31"),
                    "report_date_ms": _ms("2026-01-05"),
                    "holder_equity_total": 240000000000.0,
                    "assets_total": 300000000000.0,
                    "cash": 120000000000.0,
                }
            ]

        def cash_flow_statements(self, name, start, end, *, period="quarterly"):
            return [
                {
                    "thscode": "600519.SH",
                    "fiscal_year": 2024,
                    "fiscal_period": "Q4",
                    "period_end_ms": _ms("2024-12-31"),
                    "report_date_ms": _ms("2026-01-05"),
                    "act_cash_flow_net": 90000000000.0,
                    "pay_fixed_assets_etc_cash": 4000000000.0,
                }
            ]

        def dragon_tiger_list(self, day, *, board_type="all"):
            calls["lhb"] += 1
            if day == "2026-01-05":
                return {
                    "trade_date": day,
                    "stock_items": [
                        {"thscode": "600519.SH", "range_days": 1, "change": 0.08, "net_value": 1e8, "net_rate": 0.04}
                    ],
                }
            return {"trade_date": day, "stock_items": []}

        def limit_pool(self, kind, day, *, page_size=200):
            return []

    frame, source, attrs_df, attrs_src = fetch_market(
        days[0],
        days[-1],
        symbols=["SH600519"],
        memberships=[],
        client=MiniBao,
        prices=MiniTHS,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2024-01-02", 1.0]],
        include_fundamentals=True,
        include_ths_statements=True,
        include_ths_events=True,
        staging_root=tmp_path,
    )
    assert calls["income"] == 1 and calls["lhb"] == 4
    assert source["fundamental_summary"]["ths_restatement_records"] > 0
    assert source["ths_statements_cross_check"]["pairs_compared"] == 2
    assert source["staging"]["cache_writes"] > 0
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source=attrs_src)
    pool = select(app.datasets.frame(meta["id"]), app.datasets.attributes(meta["id"]), UniverseSpec(), "cn", metadata=meta)
    p = pool[pool["instrument"] == "SH600519"].set_index("date")
    # 2026-01-05 close: BaoStock original 80B, no LHB yet; 2026-01-06 close: THS restated 80.5B + rd_expense + LHB=1.0; 2026-01-07: LHB reset 0.0!
    assert float(p.loc["2026-01-05", "net_profit"]) == pytest.approx(80e9)
    assert float(p.loc["2026-01-06", "net_profit"]) == pytest.approx(80.5e9)
    assert float(p.loc["2026-01-06", "rd_expense"]) == pytest.approx(5e8)
    assert float(p.loc["2026-01-06", "lhb_flag"]) == pytest.approx(1.0)
    assert float(p.loc["2026-01-07", "lhb_flag"]) == 0.0

    # Second call with same staging_root hits disk cache with ZERO additional THS statement / LHB calls!
    _, source2, _, _ = fetch_market(
        days[0],
        days[-1],
        symbols=["SH600519"],
        memberships=[],
        client=MiniBao,
        prices=MiniTHS,
        fallback=lambda *_: pd.DataFrame(),
        fallback_factors=lambda _: [["2024-01-02", 1.0]],
        include_fundamentals=True,
        include_ths_statements=True,
        include_ths_events=True,
        staging_root=tmp_path,
    )
    assert calls["income"] == 1 and calls["lhb"] == 4, "resumable staging must serve cached units without re-fetching"
    assert source2["staging"]["cache_hits"] > 0


# ---------------------------------------------------------------------------
# 8. FD-P2/P3 R2 Adversarial Closure Tests (5 P1 + 2 P2 + 2 Codex P2 + 3 P3)
# ---------------------------------------------------------------------------


def test_r2_p1_01_app_call_data_fetch_cli_and_cutoff_sanitization(app, monkeypatch):
    """R2-P1-01 (CHIEF-FD-P2-01): Real `app.call('data.fetch', ...)` E2E wires fundamentals, THS statements,
    THS event pulses, intraday microstructure features, and staging_root; CLI parser exposes all flags;
    and cutoff sanitizer strips post-cutoff `fundamental_summary`/`ths_statements_cross_check`/`staging`."""
    from raqs.cli import parser as cli_parser

    # 1) CLI flag parsing verification
    parsed = cli_parser().parse_args(
        [
            "fetch",
            "--start",
            "2026-01-05",
            "--end",
            "2026-01-08",
            "--symbols",
            "SH600519",
            "--source",
            "ths-market",
            "--include-fundamentals",
            "--include-ths-statements",
            "--include-ths-events",
            "--include-intraday-features",
            "--intraday-minutes",
            "15",
        ]
    )
    assert parsed.include_fundamentals is True
    assert parsed.include_ths_statements is True
    assert parsed.include_ths_events is True
    assert parsed.include_intraday_features is True
    assert parsed.intraday_minutes == 15
    assert parsed.source == "ths-market"

    # 2) Real `app.call("data.fetch", ...)` E2E with mocked BaoStock & THS stand-ins
    days = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]
    cal_all = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2026-02-28")]

    class FakeBao:
        version = "e2e-bao"

        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in cal_all if start <= d <= end]

        def members(self, index, day):
            return {"SH600519", "SH600001"}

        def daily(self, name, start, end):
            px = 1500.0 if name == "SH600519" else 20.0
            return pd.DataFrame(
                [
                    {
                        "date": d,
                        "code": name,
                        "open": str(px),
                        "high": str(px * 1.01),
                        "low": str(px * 0.99),
                        "close": str(px),
                        "volume": "100000",
                        "amount": str(px * 100000),
                        "turn": "0.5",
                        "pctChg": "0.2",
                        "tradestatus": "1",
                        "isST": "0",
                    }
                    for d in self.trade_days(start, end)
                ]
            )

        def minutes(self, name, start, end, frequency):
            rows = []
            for d in self.trade_days(start, end):
                raw_m = _build_minute_session(d, name, minutes=int(frequency), seed=17 if name == "SH600519" else 29)
                for r in raw_m.to_dict("records"):
                    end_ts = pd.Timestamp(r["date"]) + pd.Timedelta(minutes=int(frequency))
                    rows.append(
                        {
                            "date": d,
                            "time": end_ts.strftime("%Y%m%d%H%M%S000"),
                            "open": str(r["open"]),
                            "high": str(r["high"]),
                            "low": str(r["low"]),
                            "close": str(r["close"]),
                            "volume": str(r["volume"]),
                            "amount": str(r["amount"]),
                        }
                    )
            return pd.DataFrame(rows)

        def industries(self):
            return {"SH600519": "C15", "SH600001": "J66"}

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0]]

        def dividends(self, name, year):
            return pd.DataFrame()

        def profit(self, name, year, quarter):
            if (year, quarter) != (2024, 4):
                return pd.DataFrame()
            return pd.DataFrame(
                [
                    {
                        "code": name,
                        "pubDate": "2025-03-20",
                        "statDate": "2024-12-31",
                        "netProfit": "5000000000",
                        "MBRevenue": "20000000000",
                        "totalShare": "1000000000",
                        "liqaShare": "900000000",
                    }
                ]
            )

    class FakeTHS:
        version = "rest-v2"

        def __init__(self, key):
            self._key = key

        def history(self, name, start, end):
            px = 1500.0 if name == "SH600519" else 20.0
            ds = [d for d in cal_all if start <= d <= end]
            return pd.DataFrame(
                {
                    "date": ds,
                    "open": px,
                    "high": px * 1.01,
                    "low": px * 0.99,
                    "close": px,
                    "volume": 100000.0,
                    "amount": px * 100000.0,
                }
            )

        def events(self, name, end):
            return []

        def income_statements(self, name, start, end, *, period="quarterly"):
            return [
                {
                    "thscode": f"{name[2:]}.{name[:2]}",
                    "fiscal_year": 2024,
                    "fiscal_period": "Q4",
                    "period_end_ms": _ms("2024-12-31"),
                    "report_date_ms": _ms("2026-01-05"),
                    "operating_income": 20100000000.0,
                    "net_profit": 5100000000.0,
                    "research_and_development_expenses": 300000000.0,
                }
            ]

        def balance_sheets(self, name, start, end, *, period="quarterly"):
            return []

        def cash_flow_statements(self, name, start, end, *, period="quarterly"):
            return []

        def dragon_tiger_list(self, day, *, board_type="all"):
            if day == "2026-01-05":
                return {
                    "trade_date": day,
                    "stock_items": [{"thscode": "600519.SH", "range_days": 1, "change": 0.09, "net_value": 5e7, "org_net_rate": 0.04}],
                }
            return {"trade_date": day, "stock_items": []}

        def limit_pool(self, kind, day, *, page_size=200):
            return []

    monkeypatch.setattr("raqs.market_data.BaoStock", FakeBao)
    monkeypatch.setattr("raqs.market_data.Tonghuashun", FakeTHS)
    monkeypatch.setattr("raqs.market_data.akshare_daily", lambda *a, **kw: pd.DataFrame())
    monkeypatch.setattr("raqs.market_data.akshare_factors", lambda *a, **kw: [["2024-01-02", 1.0]])

    from raqs.context import WorkspaceContext

    ws_ctx = WorkspaceContext(
        app.store, app.datasets, app.assets, app.registry, app, secrets={"ths-market": TEST_API_KEY}
    )
    res = app.registry.call(
        "data.fetch",
        {
            "start": days[0],
            "end": days[-1],
            "symbols": ["SH600519", "SH600001"],
            "memberships": [],
            "source": "ths-market",
            "include_fundamentals": True,
            "include_ths_statements": True,
            "include_ths_events": True,
            "include_intraday_features": True,
            "intraday_minutes": 5,
        },
        ws_ctx,
    )
    ds_id = res["id"]
    expr = app.datasets.expression_fields(ds_id)
    assert set(INTRADAY_FEATURE_COLUMNS) <= expr["panel_extra"]
    assert {"total_market_cap", "ep_pit", "pe_ttm_pit"} <= expr["panel_extra"]
    assert {"net_profit", "rd_expense", "lhb_flag", "lhb_org_net_rate"} <= expr["attribute_extra"]
    # Verify staging cache directory created under workspace root and zero API key leaked!
    staging_dir = app.datasets.root.parent / "cache" / "fetch_staging"
    assert staging_dir.exists()
    for p in staging_dir.rglob("*"):
        if p.is_file():
            assert TEST_API_KEY not in p.read_text(encoding="utf-8")

    # 3) Verify cutoff sanitization strictly strips `fundamental_summary`, `ths_statements_cross_check`, `staging`!
    sanitized, _, _ = sanitize_dataset_metadata_for_cutoff(app.datasets, ds_id, "2026-01-06", region="cn")
    for forbidden_key in ("fundamental_summary", "ths_statements_cross_check", "staging"):
        assert forbidden_key not in sanitized["source"], f"cutoff metadata must not leak {forbidden_key}"


def test_r2_p1_02_event_pulse_cross_sectional_symmetry_zscore_rank_and_sum(app):
    """R2-P1-02 (S7-FD-P2-P1-01): Silent stocks in `universe` receive explicit 0.0 baseline on `first_eff_day`
    so day-1 cross-sectional zscore/rank never collapses to all-NaN and rolling Sum(..., 10) is symmetric."""
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2026-01-05", periods=12)]
    insts = [f"SH60000{i}" for i in range(1, 6)]
    # Only SH600001 appears on LHB and limit-up pool on day 0 (2026-01-05 -> effective 2026-01-06).
    lhb_by_day = {
        days[0]: {
            "trade_date": days[0],
            "stock_items": [
                {"thscode": "600001.SH", "range_days": 1, "change": 0.10, "net_value": 5e7, "net_rate": 0.06, "org_net_rate": 0.04}
            ],
        },
        **{d: {"trade_date": d, "stock_items": []} for d in days[1:-1]},
    }
    limit_pools_by_day = {
        days[0]: {
            "up": [{"thscode": "600001.SH", "price_change_ratio_pct": 10.0, "seal_money": 8e7, "continue_day_cnt": 1, "open_times": 0}],
            "down": [],
            "break": [],
        },
        **{d: {"up": [], "down": [], "break": []} for d in days[1:-1]},
    }

    ev_recs, ev_prov, _ = normalize_ths_event_pulses(
        lhb_by_day,
        limit_pools_by_day,
        trading_dates=days,
        universe=insts,
        snapshot_end=days[-1],
    )
    price_df = pd.DataFrame(
        [{"date": d, "instrument": inst, "open": 10.0, "high": 10.5, "low": 9.8, "close": 10.2, "volume": 1e6} for d in days for inst in insts]
    )
    meta = app.datasets.register(
        price_df,
        {"name": "R2-P1-02 event symmetry", "kind": "public"},
        attributes=pd.DataFrame(ev_recs),
        attributes_source={"name": "R2-P1-02 events", "kind": "public", "field_provenance": ev_prov},
    )
    pool = select(app.datasets.frame(meta["id"]), app.datasets.attributes(meta["id"]), UniverseSpec(), "cn", metadata=meta)

    # Pre-coverage day 0: honestly NaN across all 5 stocks (zero lookahead).
    d0 = pool[pool["date"] == days[0]]
    assert d0["limit_up_flag"].isna().all()
    assert d0["lhb_org_net_rate"].isna().all()

    # First effective day (day 1): [1.0, 0.0, 0.0, 0.0, 0.0] -> non-zero std, finite zscore, non-degenerate rank!
    d1 = pool[pool["date"] == days[1]].set_index("instrument")
    lu_vals = d1.loc[insts, "limit_up_flag"].to_numpy(dtype=float)
    assert np.all(np.isfinite(lu_vals))
    assert float(np.std(lu_vals)) > 0.0
    zscores = (lu_vals - np.mean(lu_vals)) / np.std(lu_vals)
    assert np.all(np.isfinite(zscores)) and zscores[0] > 1.5 and np.all(zscores[1:] < 0.0)
    ranks = pd.Series(lu_vals).rank(pct=True).to_numpy()
    assert ranks[0] == pytest.approx(1.0) and np.all(ranks[1:] < 1.0)

    # Rolling 10-day Sum($lhb_org_net_rate, 10) on day 10: SH600001 = 0.04, all 4 silent stocks = exact 0.0!
    piv = pool.pivot(index="date", columns="instrument", values="lhb_org_net_rate").loc[days[1:11]]
    rolling_sum = piv.sum(axis=0, min_count=10)
    assert float(rolling_sum["SH600001"]) == pytest.approx(0.04, abs=1e-12)
    for silent_inst in insts[1:]:
        assert float(rolling_sum[silent_inst]) == pytest.approx(0.0, abs=1e-12)


def test_r2_p1_03_multi_fund_causal_holdings_aggregation_pub_before_end_and_hk_skip():
    """R2-P1-03 (CHIEF-FD-P2-02 + S7-FD-P2-P1-02):
    1) 2 funds disclosing on the same day + 3rd fund on a later day holding SH600519 aggregate causally
       (sum capital/shares, mean hold_ratio, count holders, chained supersedes) with ZERO attribute_duplicate;
    2) Cross-market non-A-share suffixes (`00700.HK`, `AAPL.US`) skip gracefully without breaking A-share rows;
    3) `pub_day < end_day` and bare non-suffixed codes (`000858`, `HK0700`) strictly fail closed."""
    cal = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2026-01-01", "2026-02-15")]
    holdings = [
        # Fund A & Fund B both disclose 2025Q4 on 2026-01-20 (rolls to 2026-01-21)
        {
            "fund_code": "110011.OF",
            "thscode": "600519.SH",
            "hold_ratio": 8.0,
            "position_capital": 1_000_000_000.0,
            "position_count": 600_000.0,
            "end_date_ms": _ms("2025-12-31"),
            "publish_date_ms": _ms("2026-01-20"),
        },
        {
            "fund_code": "005827.OF",
            "thscode": "600519.SH",
            "hold_ratio": 10.0,
            "position_capital": 2_000_000_000.0,
            "position_count": 1_200_000.0,
            "end_date_ms": _ms("2025-12-31"),
            "publish_date_ms": _ms("2026-01-20"),
        },
        # Cross-market HK & US holdings in the same fund batch: MUST skip gracefully!
        {
            "fund_code": "005827.OF",
            "thscode": "00700.HK",
            "hold_ratio": 9.5,
            "position_capital": 900_000_000.0,
            "position_count": 2_000_000.0,
            "end_date_ms": _ms("2025-12-31"),
            "publish_date_ms": _ms("2026-01-20"),
        },
        {
            "fund_code": "005827.OF",
            "thscode": "AAPL.US",
            "hold_ratio": 4.0,
            "position_capital": 400_000_000.0,
            "position_count": 100_000.0,
            "end_date_ms": _ms("2025-12-31"),
            "publish_date_ms": _ms("2026-01-20"),
        },
        # Fund C discloses 2025Q4 later on 2026-01-23 (rolls to 2026-01-26)
        {
            "fund_code": "163406.OF",
            "thscode": "600519.SH",
            "hold_ratio": 6.0,
            "position_capital": 500_000_000.0,
            "position_count": 300_000.0,
            "end_date_ms": _ms("2025-12-31"),
            "publish_date_ms": _ms("2026-01-23"),
        },
    ]
    qnotes: dict[str, int] = {}
    recs, prov = normalize_ths_fund_holdings_latest(holdings, trading_dates=cal, quality_notes_out=qnotes)
    assert qnotes["ths_fund_holdings_skipped_non_ashare"] == 2
    assert {"fund_hold_ratio", "fund_position_capital", "fund_position_shares", "fund_holder_count"} == set(prov)

    # MUST pass strict normalize_attributes() with ZERO duplicate revision_id errors!
    norm = normalize_attributes(pd.DataFrame(recs))

    # On 2026-01-21 (after Fund A+B, BEFORE Fund C): count=2, capital=3B, shares=1.8M, mean ratio=0.09!
    v_day1 = resolve_bitemporal_versions(norm, "2026-01-21", instrument="SH600519")["latest"]["SH600519"]
    assert v_day1["fund_holder_count"]["value"] == pytest.approx(2.0)
    assert v_day1["fund_position_capital"]["value"] == pytest.approx(3_000_000_000.0)
    assert v_day1["fund_position_shares"]["value"] == pytest.approx(1_800_000.0)
    assert v_day1["fund_hold_ratio"]["value"] == pytest.approx(0.09, abs=1e-12)

    # On 2026-01-26 (after Fund C arrives): count=3, capital=3.5B, shares=2.1M, mean ratio=0.08, supersedes linked!
    v_day2 = resolve_bitemporal_versions(norm, "2026-01-26", instrument="SH600519")["latest"]["SH600519"]
    assert v_day2["fund_holder_count"]["value"] == pytest.approx(3.0)
    assert v_day2["fund_position_capital"]["value"] == pytest.approx(3_500_000_000.0)
    assert v_day2["fund_position_shares"]["value"] == pytest.approx(2_100_000.0)
    assert v_day2["fund_hold_ratio"]["value"] == pytest.approx(0.08, abs=1e-12)
    assert v_day2["fund_position_capital"]["supersedes"] == v_day1["fund_position_capital"]["revision_id"]

    # Negative guards: pub_day < end_day and bare codes MUST fail closed!
    with pytest.raises(Refusal, match="pit_field_ineligible"):
        normalize_ths_fund_holdings_latest(
            [{"thscode": "600519.SH", "hold_ratio": 5.0, "end_date_ms": _ms("2025-12-31"), "publish_date_ms": _ms("2025-12-20")}],
            trading_dates=cal,
        )
    for bad_bare in ("000858", "HK0700"):
        with pytest.raises(Refusal, match="pit_field_ineligible"):
            normalize_ths_fund_holdings_latest(
                [{"thscode": bad_bare, "hold_ratio": 5.0, "end_date_ms": _ms("2025-12-31"), "publish_date_ms": _ms("2026-01-20")}],
                trading_dates=cal,
            )


def test_r2_p1_04_live_end_today_rollover_graceful_while_df02_stays_fail_closed():
    """R2-P1-04 (CHIEF-FD-P2-03): When `end == today` (`cal[-1] == snapshot_end`), post-close disclosures/events
    on `today` gracefully drop into `dropped_post_window_rollover` without crashing live downloads, while ANY
    event strictly BEFORE `snapshot_end` lacking a next trading day STILL fails closed (`calendar_coverage_insufficient`)."""
    cal_today = ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09"]
    today = cal_today[-1]

    # 1) BaoStock fundamentals on today -> graceful drop; before snapshot_end without next cal day -> fail closed!
    bs_today_tables = {
        "profit": [{"code": "sh.600519", "pubDate": today, "statDate": "2025-12-31", "netProfit": "1000"}]
    }
    bs_recs, bs_notes = normalize_baostock_fundamentals(
        bs_today_tables, trading_dates=cal_today, require_calendar_cover=True, snapshot_end=today
    )
    assert bs_recs == [] and bs_notes["dropped_post_window_rollover"] == 1
    with pytest.raises(Refusal, match="calendar_coverage_insufficient"):
        normalize_baostock_fundamentals(
            bs_today_tables, trading_dates=cal_today, require_calendar_cover=True, snapshot_end="2026-01-15"
        )

    # 2) THS statements on today -> graceful drop; before snapshot_end without next cal day -> fail closed!
    ths_today_stmts = {
        "income": [
            {
                "thscode": "600519.SH",
                "fiscal_year": 2025,
                "fiscal_period": "Q4",
                "period_end_ms": _ms("2025-12-31"),
                "report_date_ms": _ms(today),
                "net_profit": 1000.0,
            }
        ]
    }
    st_recs, _, _, st_notes = normalize_ths_statements(
        ths_today_stmts, trading_dates=cal_today, require_calendar_cover=True, snapshot_end=today
    )
    assert st_recs == [] and st_notes["dropped_post_window_rollover"] == 1
    with pytest.raises(Refusal, match="calendar_coverage_insufficient"):
        normalize_ths_statements(
            ths_today_stmts, trading_dates=cal_today, require_calendar_cover=True, snapshot_end="2026-01-15"
        )

    # 3) THS event pulses on today -> graceful drop; before snapshot_end without next cal day -> fail closed!
    lhb_today = {
        today: {"trade_date": today, "stock_items": [{"thscode": "600519.SH", "range_days": 1, "change": 0.09}]}
    }
    ev_recs, _, ev_notes = normalize_ths_event_pulses(
        lhb_today, None, trading_dates=cal_today, universe=["SH600519"], require_calendar_cover=True, snapshot_end=today
    )
    assert ev_recs == [] and ev_notes["dropped_post_window_rollover"] == 1
    with pytest.raises(Refusal, match="calendar_coverage_insufficient"):
        normalize_ths_event_pulses(
            lhb_today, None, trading_dates=cal_today, universe=["SH600519"], require_calendar_cover=True, snapshot_end="2026-01-15"
        )


def test_r2_p1_05_intraday_naive_available_at_second_cutoff_and_60m_amaya_kurtosis():
    """R2-P1-05 & Q-P3-02:
    1) Naive `available_at` without timezone offset fails closed (`intraday_availability`);
    2) Bar ending at `15:00:30` without `available_at` fails closed (`intraday_lookahead`);
    3) 60m 4-bar session computes exact Amaya (2015) `M * sum(r^4) / (sum(r^2))^2` to 1e-12."""
    df_60 = _build_minute_session("2024-05-10", "SH600001", minutes=60, seed=99)
    assert len(df_60) == 4
    agg, _ = aggregate_intraday_features(df_60, minutes=60)
    o = df_60["open"].to_numpy(dtype=float)
    c = df_60["close"].to_numpy(dtype=float)
    r = np.array([math.log(c[0] / o[0]), math.log(c[1] / c[0]), math.log(c[2] / c[1]), math.log(c[3] / c[2])])
    rv_sq = float(np.sum(r**2))
    assert float(agg.iloc[0]["intraday_rskew"]) == pytest.approx(math.sqrt(4.0) * float(np.sum(r**3)) / (rv_sq**1.5), rel=1e-12)
    assert float(agg.iloc[0]["intraday_rkurt"]) == pytest.approx(4.0 * float(np.sum(r**4)) / (rv_sq**2), rel=1e-12)

    # Naive available_at (missing +08:00 timezone offset) MUST fail closed!
    naive_df = df_60.copy()
    naive_df["available_at"] = naive_df["available_at"].str.replace("+08:00", "", regex=False)
    with pytest.raises(Refusal, match="intraday_availability"):
        aggregate_intraday_features(naive_df, minutes=60)

    # Second-level overflow (`14:55:30` + 5min = `15:00:30` > `15:00:00`) WITHOUT available_at MUST fail closed!
    df_5 = _build_minute_session("2024-05-10", "SH600001", minutes=5, seed=11).drop(columns=["available_at"])
    df_5.loc[df_5.index[-1], "date"] = "2024-05-10T14:55:30"
    with pytest.raises(Refusal, match="intraday_lookahead"):
        aggregate_intraday_features(df_5, minutes=5)


def test_s7_fd_p2_p2_02_ths_express_fallback_and_baostock_dividend_dedup_and_through_filter():
    """S7-FD-P2-P2-02:
    1) When BaoStock has only an `express` record (no formal) on the same rolled `available_at`, THS restatement
       links `supersedes` onto BaoStock's express revision without raising `attribute_conflict`;
    2) `build_split_factors_from_baostock` deduplicates duplicate rows and excludes `ex_date > through`."""
    cal = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-04-30")]
    bs_express_only = [
        {
            "instrument": "SH600519",
            "field": "net_profit",
            "value": 500e6,
            "effective_at": "2023-12-31T15:00:00+08:00",
            "available_at": "2024-02-21T09:00:00+08:00",
            "announced_at": "2024-02-20T18:00:00+08:00",
            "fiscal_period": "2023Q4",
            "report_type": "express",
            "revision_id": "bs_express_2023Q4_2024-02-20",
            "disclosure_source": "baostock.performance_express",
        }
    ]
    ths_same_day = {
        "income": [
            {
                "thscode": "600519.SH",
                "fiscal_year": 2023,
                "fiscal_period": "Q4",
                "period_end_ms": _ms("2023-12-31"),
                "report_date_ms": _ms("2024-02-20"),
                "net_profit": 510e6,
            }
        ]
    }
    ths_recs, _, _, _ = normalize_ths_statements(
        ths_same_day, trading_dates=cal, baostock_base_records=bs_express_only
    )
    assert len(ths_recs) == 1
    assert ths_recs[0]["supersedes"] == "bs_express_2023Q4_2024-02-20"
    # Resolves unambiguously in normalize_attributes & resolve_bitemporal_versions!
    norm = normalize_attributes(pd.DataFrame(bs_express_only + ths_recs))
    resolved = resolve_bitemporal_versions(norm, "2024-02-22", instrument="SH600519")
    assert resolved["latest"]["SH600519"]["net_profit"]["value"] == pytest.approx(510e6)

    # Duplicate BaoStock dividend rows + post-`through` row must be deduplicated and filtered!
    dup_and_future = [
        {"dividOperateDate": "2024-05-15", "dividPlanDate": "2024-04-01", "dividRegistDate": "2024-05-14", "dividStocksPs": "0.5", "dividReserveToStockPs": "0.5", "dividCashPsBeforeTax": "0.2"},
        {"dividOperateDate": "2024-05-15", "dividPlanDate": "2024-04-01", "dividRegistDate": "2024-05-14", "dividStocksPs": "0.5", "dividReserveToStockPs": "0.5", "dividCashPsBeforeTax": "0.2"},
        {"dividOperateDate": "2024-09-10", "dividPlanDate": "2024-08-01", "dividRegistDate": "2024-09-09", "dividStocksPs": "1.0", "dividReserveToStockPs": "0.0", "dividCashPsBeforeTax": "0.0"},
    ]
    assert build_split_factors_from_baostock(dup_and_future, through="2024-06-30") == [["2024-05-15", pytest.approx(2.0)]]


