"""Deterministic bitemporal Point-in-Time (PIT) fundamental ingestion, causal derivation,
and panel-level daily PIT valuation projection.

Design invariants:
- Reuses RAQS's single bitemporal attribute model (`raqs.universe`) and post-close disclosure
  rollover (`raqs.filing_alpha.post_close_rollover`) — ZERO parallel PIT engines.
- Every fundamental disclosure requires a valid explicit disclosure date (`pubDate`); rows with
  missing/malformed `pubDate` or `pubDate < statDate` (except early earnings forecasts) are
  dropped fail-closed and counted in `quality_notes`.
- All BaoStock date-only `pubDate` values are conservatively stamped post-close (`18:00:00+08:00`)
  and rolled forward via `post_close_rollover(..., require_calendar_cover=True)` to the next
  trading session pre-open (`09:00:00+08:00`), preventing same-day `15:00` lookahead and holiday
  rollover leaks (DF-02 / DF-03).
- Early earnings forecasts (`pubDate < statDate`) anchor `effective_at = available_at` while
  keeping `fiscal_period = YYYYQn`, so `max(effective_at, available_at)` never delays an early
  pre-announcement past quarter-end; forecasts are strictly isolated from formal `supersedes`.
- Express -> Formal -> Restatement revisions link deterministically via `revision_id`/`supersedes`;
  stale express rows (`express_avail > earliest_formal_avail`) are dropped from BOTH shared and
  standalone namespaces.
- Causal YTD -> Single-Quarter (`*_sq`), Trailing-Twelve-Month (`*_ttm`), Single-Quarter YoY
  (`*_sq_yoy`), Seasonal Random-Walk SUE (`sue_pit`), annualized Barra Tier-B descriptors
  (`roe`, `roa`, `gross_margin`, `accruals`, `revenue_growth`, `earnings_growth`, `debt_to_assets`),
  and same-basis YTD `express_vs_forecast_surprise` are computed in unified `(vis_ts, available_at)`
  batches (never splitting same-day FY+Q1 filings) with source-tracked recomputation and causal
  downstream refresh of already-visible dependent periods (FD-R2-P1-02 / FD-R2-P2-03).
- Dense daily PIT market-cap & RAQS formula valuations (`total_market_cap`, `float_market_cap`,
  `bp_pit`, `pb_mrq_pit`, `ep_pit`, `pe_ttm_pit`, `ps_ttm_pit`, `cfp_pit`, `pcf_ncf_ttm_pit`)
  are projected directly onto daily `panel.csv` (`frame`) with causal pure stock-split/bonus share
  adjustment (`split_factor(day) / split_factor(statDate)`, strictly separating pure stock splits
  from total-return `backAdjustFactor` so pure cash dividends never inflate phantom shares) and
  raw-price enforcement — ZERO 15M-row `attributes.json` bloat and ZERO stale carry-forward when
  denominators turn non-positive (FD-R2-P1-01 / P2-01 / P2-02 / FD-R2-Q-CASH-DIV-SHARE-INFLATION).
- Incremental overlap merge (`merge_incremental_fundamental_rows`) preserves append-only late-`pubDate`
  revisions while refusing silent same-`pubDate` upstream history mutations (keeping `prior` truth
  and counting `silent_upstream_revision_conflicts`, FD-R2-P1-03).
"""

from __future__ import annotations

import bisect
import math
import re
from collections.abc import Iterable, Sequence
from typing import Any

import numpy as np
import pandas as pd

from raqs.contracts import Refusal
from raqs.filing_alpha import post_close_rollover
from raqs.universe import _compare_same_period_versions, _revision_depth, timestamp

FORMULA_VERSION_RAW_FUNDAMENTAL = "baostock.quarterly.v1"
FORMULA_VERSION_CAUSAL_DERIVED = "raqs.pit.fundamentals.v1"
FORMULA_VERSION_VALUATION = "raqs.pit.valuation.v1"

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_FISCAL_PERIOD_RE = re.compile(r"^(\d{4})Q([1-4])$")
_MONTH_DAY_TO_Q = {
    "03-31": 1,
    "06-30": 2,
    "09-30": 3,
    "12-31": 4,
}
_Q_TO_MONTH_DAY = {q: md for md, q in _MONTH_DAY_TO_Q.items()}

# BaoStock forecast type text -> deterministic signed code (Seat 7 v1.3 §1.2).
_FORECAST_TYPE_CODES: dict[str, float] = {
    "预增": 1.0,
    "略增": 1.0,
    "扭亏": 1.0,
    "续盈": 1.0,
    "不确定": 0.0,
    "略减": -1.0,
    "预减": -1.0,
    "首亏": -1.0,
    "续亏": -1.0,
}

# The 9 dense daily PIT valuation & market-cap fields stored on `panel.csv` (`frame`), NOT `attributes.json` (FD-R2-P1-01).
DAILY_PIT_VALUATION_FIELDS: tuple[str, ...] = (
    "total_market_cap",
    "float_market_cap",
    "bp_pit",
    "pb_mrq_pit",
    "ep_pit",
    "pe_ttm_pit",
    "ps_ttm_pit",
    "cfp_pit",
    "pcf_ncf_ttm_pit",
)


def _meta(
    unit: str,
    currency: str = "none",
    *,
    missing_policy: str = "nan_allowed_no_ffill",
    formula_version: str = FORMULA_VERSION_RAW_FUNDAMENTAL,
    pit_grade: str = "pit_verified",
    source: str = "baostock",
    valuation_origin: str | None = None,
    provider_field: str | None = None,
    denominator_fields: tuple[str, ...] | None = None,
    back_adjust: str | None = None,
    carry_semantics: str | None = "state",
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "pit_grade": pit_grade,
        "pit_eligible": True,
        "unit": unit,
        "currency": currency,
        "missing_policy": missing_policy,
        "formula_version": formula_version,
        "source": source,
    }
    if carry_semantics is not None:
        out["carry_semantics"] = carry_semantics
    if valuation_origin is not None:
        out["valuation_origin"] = valuation_origin
    if provider_field is not None:
        out["provider_field_names"] = [provider_field]
    if denominator_fields is not None:
        out["denominator_fields"] = list(denominator_fields)
    if back_adjust is not None:
        out["back_adjust"] = back_adjust
    return out


# Codex #1/#2 structured `column_pit` metadata for the 9 daily PIT panel columns.
DAILY_PIT_VALUATION_COLUMN_PIT: dict[str, dict[str, Any]] = {
    "total_market_cap": _meta(
        "CNY_yuan",
        "CNY",
        formula_version=FORMULA_VERSION_VALUATION,
        denominator_fields=("close", "total_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "float_market_cap": _meta(
        "CNY_yuan",
        "CNY",
        formula_version=FORMULA_VERSION_VALUATION,
        denominator_fields=("close", "liqa_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "bp_pit": _meta(
        "ratio",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("total_market_cap",),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "ep_pit": _meta(
        "ratio",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("total_market_cap",),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "cfp_pit": _meta(
        "ratio",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("total_market_cap",),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "pe_ttm_pit": _meta(
        "ratio",
        missing_policy="nan_nonpositive_denominator",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("net_profit_ttm", "total_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "pb_mrq_pit": _meta(
        "ratio",
        missing_policy="nan_nonpositive_denominator",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("book_equity", "total_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "ps_ttm_pit": _meta(
        "ratio",
        missing_policy="nan_nonpositive_denominator",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("mb_revenue_ttm", "total_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
    "pcf_ncf_ttm_pit": _meta(
        "ratio",
        missing_policy="nan_nonpositive_denominator",
        formula_version=FORMULA_VERSION_VALUATION,
        valuation_origin="raqs_pit_formula",
        denominator_fields=("ocf_ttm", "total_share"),
        back_adjust="invariant",
        carry_semantics=None,
    ),
}

# Field metadata catalog for sparse bitemporal fundamental attributes (Codex #1/#2 four-tuple).
FUNDAMENTAL_FIELD_PROVENANCE: dict[str, dict[str, Any]] = {
    # 1. profit
    "roe_avg": _meta("ratio", provider_field="roeAvg"),
    "np_margin": _meta("ratio", provider_field="npMargin"),
    "gp_margin": _meta("ratio", provider_field="gpMargin"),
    "net_profit": _meta("CNY_yuan", "CNY", provider_field="netProfit"),
    "eps_ttm_bs": _meta("CNY_per_share", "CNY", provider_field="epsTTM"),
    "mb_revenue": _meta("CNY_yuan", "CNY", provider_field="MBRevenue"),
    "total_share": _meta("shares", provider_field="totalShare"),
    "liqa_share": _meta("shares", provider_field="liqaShare"),
    # 2. growth
    "yoy_equity": _meta("ratio", provider_field="YOYEquity"),
    "yoy_asset": _meta("ratio", provider_field="YOYAsset"),
    "yoy_ni": _meta("ratio", provider_field="YOYNI"),
    "yoy_eps_basic": _meta("ratio", provider_field="YOYEPSBasic"),
    "yoy_pni": _meta("ratio", provider_field="YOYPNI"),
    # 3. operation
    "nr_turn_ratio": _meta("ratio", provider_field="NRTurnRatio"),
    "nr_turn_days": _meta("days", provider_field="NRTurnDays"),
    "inv_turn_ratio": _meta("ratio", provider_field="INVTurnRatio"),
    "inv_turn_days": _meta("days", provider_field="INVTurnDays"),
    "ca_turn_ratio": _meta("ratio", provider_field="CATurnRatio"),
    "asset_turn_ratio": _meta("ratio", provider_field="AssetTurnRatio"),
    # 4. balance
    "current_ratio": _meta("ratio", provider_field="currentRatio"),
    "quick_ratio": _meta("ratio", provider_field="quickRatio"),
    "cash_ratio": _meta("ratio", provider_field="cashRatio"),
    "yoy_liability": _meta("ratio", provider_field="YOYLiability"),
    "liability_to_asset": _meta("ratio", provider_field="liabilityToAsset"),
    "asset_to_equity": _meta("ratio", provider_field="assetToEquity"),
    # 5. cash_flow
    "ca_to_asset": _meta("ratio", provider_field="CAToAsset"),
    "nca_to_asset": _meta("ratio", provider_field="NCAToAsset"),
    "tangible_asset_to_asset": _meta("ratio", provider_field="tangibleAssetToAsset"),
    "ebit_to_interest": _meta("ratio", provider_field="ebitToInterest"),
    "cfo_to_or": _meta("ratio", provider_field="CFOToOR"),
    "cfo_to_np": _meta("ratio", provider_field="CFOToNP"),
    "cfo_to_gr": _meta("ratio", provider_field="CFOToGr"),
    # 6. dupont
    "dupont_roe": _meta("ratio", provider_field="dupontROE"),
    "dupont_asset_sto_equity": _meta("ratio", provider_field="dupontAssetStoEquity"),
    "dupont_asset_turn": _meta("ratio", provider_field="dupontAssetTurn"),
    "dupont_pni_to_ni": _meta("ratio", provider_field="dupontPnitoni"),
    "dupont_ni_to_gr": _meta("ratio", provider_field="dupontNitogr"),
    "dupont_tax_burden": _meta("ratio", provider_field="dupontTaxBurden"),
    "dupont_int_burden": _meta("ratio", provider_field="dupontIntburden"),
    "dupont_ebit_to_tgr": _meta("ratio", provider_field="dupontEbittogr"),
    # 7. performance_express (standalone + shared balance/flow keys)
    "express_total_asset": _meta("CNY_yuan", "CNY", provider_field="performanceExpressTotalAsset"),
    "express_net_asset": _meta("CNY_yuan", "CNY", provider_field="performanceExpressNetAsset"),
    "express_eps": _meta("CNY_per_share", "CNY", provider_field="performanceExpressEPSDiluted"),
    "express_eps_chg_pct": _meta("ratio", provider_field="performanceExpressEPSChgPct"),
    "express_roe_wa": _meta("ratio", provider_field="performanceExpressROEWa"),
    "express_gr_yoy": _meta("ratio", provider_field="performanceExpressGRYOY"),
    "express_op_yoy": _meta("ratio", provider_field="performanceExpressOPYOY"),
    "express_revenue": _meta("CNY_yuan", "CNY", provider_field="performanceExpressRevenue"),
    "express_net_profit": _meta("CNY_yuan", "CNY", provider_field="performanceExpressNetProfit"),
    "total_assets": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "book_equity": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    # 8. forecast (strictly isolated namespace; never enters formal supersedes chain)
    "forecast_type_code": _meta("score", provider_field="profitForcastType"),
    "forecast_np_min": _meta("CNY_yuan", "CNY", provider_field="profitForcastNpMin"),
    "forecast_np_max": _meta("CNY_yuan", "CNY", provider_field="profitForcastNpMax"),
    "forecast_np_chg_min": _meta("decimal", provider_field="profitForcastChgPctDwn"),
    "forecast_np_chg_max": _meta("decimal", provider_field="profitForcastChgPctUp"),
    "forecast_np_chg_mid": _meta("decimal", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    # Causal derived flows (YTD -> SQ / TTM / YoY / SUE)
    "ocf": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "net_profit_sq": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "net_profit_ttm": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "net_profit_sq_yoy": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "mb_revenue_sq": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "mb_revenue_ttm": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "mb_revenue_sq_yoy": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "ocf_sq": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "ocf_ttm": _meta("CNY_yuan", "CNY", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "ocf_sq_yoy": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "sue_pit": _meta("zscore", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "express_vs_forecast_surprise": _meta("decimal", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    # Barra Tier-B canonical fundamental descriptors (annualized where flow-based)
    "roe": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "roa": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "gross_margin": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "accruals": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "revenue_growth": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "earnings_growth": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
    "debt_to_assets": _meta("ratio", formula_version=FORMULA_VERSION_CAUSAL_DERIVED),
}

# Mapping from BaoStock raw columns -> canonical RAQS fields for the 6 standard quarterly tables.
_QUARTERLY_TABLE_FIELDS: dict[str, tuple[tuple[str, str], ...]] = {
    "profit": (
        ("roeAvg", "roe_avg"),
        ("npMargin", "np_margin"),
        ("gpMargin", "gp_margin"),
        ("netProfit", "net_profit"),
        ("epsTTM", "eps_ttm_bs"),
        ("MBRevenue", "mb_revenue"),
        ("totalShare", "total_share"),
        ("liqaShare", "liqa_share"),
    ),
    "growth": (
        ("YOYEquity", "yoy_equity"),
        ("YOYAsset", "yoy_asset"),
        ("YOYNI", "yoy_ni"),
        ("YOYEPSBasic", "yoy_eps_basic"),
        ("YOYPNI", "yoy_pni"),
    ),
    "operation": (
        ("NRTurnRatio", "nr_turn_ratio"),
        ("NRTurnDays", "nr_turn_days"),
        ("INVTurnRatio", "inv_turn_ratio"),
        ("INVTurnDays", "inv_turn_days"),
        ("CATurnRatio", "ca_turn_ratio"),
        ("AssetTurnRatio", "asset_turn_ratio"),
    ),
    "balance": (
        ("currentRatio", "current_ratio"),
        ("quickRatio", "quick_ratio"),
        ("cashRatio", "cash_ratio"),
        ("YOYLiability", "yoy_liability"),
        ("liabilityToAsset", "liability_to_asset"),
        ("assetToEquity", "asset_to_equity"),
    ),
    "cash_flow": (
        ("CAToAsset", "ca_to_asset"),
        ("NCAToAsset", "nca_to_asset"),
        ("tangibleAssetToAsset", "tangible_asset_to_asset"),
        ("ebitToInterest", "ebit_to_interest"),
        ("CFOToOR", "cfo_to_or"),
        ("CFOToNP", "cfo_to_np"),
        ("CFOToGr", "cfo_to_gr"),
    ),
    "dupont": (
        ("dupontROE", "dupont_roe"),
        ("dupontAssetStoEquity", "dupont_asset_sto_equity"),
        ("dupontAssetTurn", "dupont_asset_turn"),
        ("dupontPnitoni", "dupont_pni_to_ni"),
        ("dupontNitogr", "dupont_ni_to_gr"),
        ("dupontTaxBurden", "dupont_tax_burden"),
        ("dupontIntburden", "dupont_int_burden"),
        ("dupontEbittogr", "dupont_ebit_to_tgr"),
    ),
}

# Express table: each entry is (source_col_aliases, standalone_field, shared_formal_field_or_None).
_EXPRESS_FIELD_MAP: tuple[tuple[tuple[str, ...], str, str | None], ...] = (
    (("performanceExpressTotalAsset", "totalAssets", "total_assets"), "express_total_asset", "total_assets"),
    (("performanceExpressNetAsset", "netAssets", "book_equity"), "express_net_asset", "book_equity"),
    (("performanceExpressEPSDiluted", "epsDiluted", "eps"), "express_eps", None),
    (("performanceExpressEPSChgPct",), "express_eps_chg_pct", None),
    (("performanceExpressROEWa", "roeWa", "roeAvg"), "express_roe_wa", "roe_avg"),
    (("performanceExpressGRYOY",), "express_gr_yoy", None),
    (("performanceExpressOPYOY",), "express_op_yoy", None),
    (("performanceExpressRevenue", "MBRevenue", "revenue"), "express_revenue", "mb_revenue"),
    (("performanceExpressNetProfit", "netProfit", "net_profit"), "express_net_profit", "net_profit"),
)


def normalize_instrument_code(code: Any) -> str | None:
    """Normalize BaoStock (`sh.600000`), Tonghuashun (`600000.SH`), or platform (`SH600000`) instrument code.

    Requires an explicit exchange prefix or suffix (`sh`/`sz`); bare 6-digit codes without exchange
    (such as THS `/api/fund/portfolio/stock-history` stripped codes) return `None` fail-closed.
    """
    if code is None:
        return None
    raw = str(code).strip()
    if "." in raw:
        parts = raw.split(".")
        if len(parts) == 2:
            left, right = parts[0].strip().lower(), parts[1].strip().lower()
            if left in {"sh", "sz"} and len(right) == 6 and right.isdigit():
                return f"{left.upper()}{right}"
            if right in {"sh", "sz"} and len(left) == 6 and left.isdigit():
                return f"{right.upper()}{left}"
        return None
    compact = raw.lower()
    if len(compact) == 8 and compact[:2] in {"sh", "sz"} and compact[2:].isdigit():
        return compact.upper()
    return None


def parse_fiscal_period(stat_date: Any) -> str | None:
    """Parse statutory quarter-end date (`YYYY-03-31`/`06-30`/`09-30`/`12-31`) or `YYYYQn` into `YYYYQn`."""
    if stat_date is None:
        return None
    text = str(stat_date).strip()
    if not text:
        return None
    m_fp = _FISCAL_PERIOD_RE.fullmatch(text.upper())
    if m_fp is not None:
        return f"{m_fp.group(1)}Q{m_fp.group(2)}"
    day = text[:10]
    if not _ISO_DATE_RE.fullmatch(day):
        return None
    q = _MONTH_DAY_TO_Q.get(day[5:])
    if q is None:
        return None
    return f"{day[:4]}Q{q}"


def fiscal_period_end_date(fiscal_period: str) -> str:
    """Convert canonical `YYYYQn` to its statutory period-end ISO date (`YYYY-MM-DD`)."""
    m = _FISCAL_PERIOD_RE.fullmatch(str(fiscal_period).strip().upper())
    if m is None:
        raise Refusal("fundamental_contract", f"Invalid fiscal_period '{fiscal_period}'")
    return f"{m.group(1)}-{_Q_TO_MONTH_DAY[int(m.group(2))]}"


def _split_fp(fp: str) -> tuple[int, int] | None:
    m = _FISCAL_PERIOD_RE.fullmatch(str(fp))
    if m is None:
        return None
    return int(m.group(1)), int(m.group(2))


def _fp_index(fp: str) -> int | None:
    parsed = _split_fp(fp)
    if parsed is None:
        return None
    return parsed[0] * 4 + (parsed[1] - 1)


def _parse_iso_day(raw: Any) -> str | None:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    day = text[:10]
    if not _ISO_DATE_RE.fullmatch(day):
        return None
    try:
        pd.Timestamp(day)
    except Exception:
        return None
    return day


def _parse_float(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float, np.number)):
        val = float(raw)
        return val if math.isfinite(val) else None
    text = str(raw).strip()
    if not text or text.lower() in {"nan", "none", "null", "--", "-"}:
        return None
    try:
        val = float(text.replace(",", ""))
    except ValueError:
        return None
    return val if math.isfinite(val) else None


def _iter_table_rows(raw_obj: Any) -> list[dict[str, Any]]:
    if raw_obj is None:
        return []
    if isinstance(raw_obj, pd.DataFrame):
        if raw_obj.empty:
            return []
        return raw_obj.to_dict("records")
    if isinstance(raw_obj, Iterable):
        return [dict(r) for r in raw_obj if isinstance(r, dict)]
    return []


def _first_present(row: dict[str, Any], aliases: Sequence[str]) -> Any:
    for col in aliases:
        if col in row:
            val = row[col]
            if val is not None and not (isinstance(val, float) and math.isnan(val)) and str(val).strip() != "":
                return val
    return None


def _forecast_type_to_code(raw: Any) -> float | None:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text in _FORECAST_TYPE_CODES:
        return _FORECAST_TYPE_CODES[text]
    for token, code in _FORECAST_TYPE_CODES.items():
        if token in text:
            return code
    return None


def _pct_to_decimal(val: float | None) -> float | None:
    """Convert BaoStock forecast percent (e.g. `50.0` for +50%) into decimal (`0.50`)."""
    if val is None or not math.isfinite(val):
        return None
    return val / 100.0


def _rows_payload_equal(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """Compare two raw vendor rows with identical `(inst, statDate, pubDate)` key for silent upstream mutations."""
    keys = set(a.keys()) | set(b.keys())
    for k in keys:
        if k in {"code", "instrument"}:
            continue
        va = a.get(k)
        vb = b.get(k)
        fa = _parse_float(va)
        fb = _parse_float(vb)
        if fa is not None or fb is not None:
            if fa is None or fb is None:
                return False
            if abs(fa - fb) > max(1e-9, 1e-9 * max(abs(fa), abs(fb))):
                return False
        else:
            sa = "" if va is None or (isinstance(va, float) and math.isnan(va)) else str(va).strip()
            sb = "" if vb is None or (isinstance(vb, float) and math.isnan(vb)) else str(vb).strip()
            if sa != sb:
                return False
    return True


def merge_incremental_fundamental_rows(
    prior_tables: dict[str, Any] | None,
    new_tables: dict[str, Any] | None,
    *,
    quality_notes_out: dict[str, int] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Deterministically merge prior and overlap-refreshed raw BaoStock fundamental tables (FD-R2-P1-03).

    Enforces two strictly separated PIT revision rules:
    1) Late-`pubDate` genuine restatements carry a distinct `(inst, statDate, pubDate)` key and are
       appended cleanly (chaining via `supersedes`, bit-identical to a full fetch).
    2) Silent upstream history mutations sharing the EXACT SAME `(inst, statDate, pubDate)` key with
       changed numeric/text payload are NEVER allowed to retroactively overwrite prior PIT truth:
       the original `prior` row is preserved and `silent_upstream_revision_conflicts` is incremented.
    """
    all_names = sorted(set((prior_tables or {}).keys()) | set((new_tables or {}).keys()))
    merged: dict[str, list[dict[str, Any]]] = {}
    silent_conflicts = 0

    def _row_key(table: str, row: dict[str, Any]) -> tuple[str, ...]:
        inst = normalize_instrument_code(row.get("code") or row.get("instrument")) or str(row.get("code") or "")
        if table == "performance_express":
            stat = str(_first_present(row, ("performanceExpStatDate", "statDate")) or "")[:10]
            pub = str(_first_present(row, ("performanceExpPubDate", "pubDate")) or "")[:10]
            upd = str(_first_present(row, ("performanceExpUpdateDate", "updateDate")) or "")[:10]
            return (inst, stat, pub, upd)
        if table == "forecast":
            stat = str(_first_present(row, ("profitForcastExpStatDate", "profitForecastExpStatDate", "statDate")) or "")[:10]
            pub = str(_first_present(row, ("profitForcastExpPubDate", "profitForecastExpPubDate", "pubDate")) or "")[:10]
            ftype = str(_first_present(row, ("profitForcastType", "profitForecastType", "forecastType")) or "").strip()
            return (inst, stat, pub, ftype)
        stat = str(row.get("statDate") or "")[:10]
        pub = str(row.get("pubDate") or "")[:10]
        return (inst, stat, pub)

    for table in all_names:
        by_key: dict[tuple[str, ...], dict[str, Any]] = {}
        if prior_tables and table in prior_tables:
            for row in _iter_table_rows(prior_tables[table]):
                by_key[_row_key(table, row)] = dict(row)
        if new_tables and table in new_tables:
            for row in _iter_table_rows(new_tables[table]):
                rk = _row_key(table, row)
                if rk not in by_key:
                    by_key[rk] = dict(row)
                elif not _rows_payload_equal(by_key[rk], row):
                    # Preserve first-observed PIT truth; never retroactively mutate same-pubDate history.
                    silent_conflicts += 1
        merged[table] = [by_key[k] for k in sorted(by_key)]

    if quality_notes_out is not None and silent_conflicts > 0:
        quality_notes_out["silent_upstream_revision_conflicts"] = (
            quality_notes_out.get("silent_upstream_revision_conflicts", 0) + silent_conflicts
        )
    return merged


def normalize_baostock_fundamentals(
    raw_tables: dict[str, Any],
    *,
    trading_dates: Sequence[str],
    region: str = "cn",
    clock: dict | None = None,
    require_calendar_cover: bool = True,
    snapshot_end: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Normalize BaoStock's 8 quarterly fundamental/express/forecast tables into bitemporal PIT attributes.

    Enforces:
    - Mandatory `pubDate` & statutory `statDate` validation (fail-closed drops counted in `quality_notes`);
    - Conservative post-close `18:00:00+08:00` disclosure + `post_close_rollover(..., require_calendar_cover)`;
    - Early forecast rule: when `pubDate < statDate`, `effective_at = available_at` (keeping `fiscal_period`);
    - Express -> Formal `supersedes` linking per `(instrument, field, fiscal_period)` with stale-express drop
      applied to BOTH shared and standalone express fields (FD-R2-P1-02c);
    - Strict isolation of `forecast_*` from formal/express `supersedes` chains.
    """
    notes: dict[str, int] = {
        "dropped_invalid_code": 0,
        "dropped_missing_pub_date": 0,
        "dropped_invalid_stat_date": 0,
        "dropped_pub_before_stat": 0,
        "dropped_stale_express": 0,
        "filtered_after_snapshot_end": 0,
        "dropped_post_window_rollover": 0,
        "early_forecast_anchored": 0,
    }
    snap_end_day = str(snapshot_end)[:10] if snapshot_end is not None else None
    cal_days_sorted = sorted({str(d)[:10] for d in trading_dates if _ISO_DATE_RE.match(str(d)[:10])})
    max_cal_day = cal_days_sorted[-1] if cal_days_sorted else None
    rollover_cache: dict[str, dict[str, Any]] = {}

    def _is_post_window_rollover(pub_day: str) -> bool:
        """True iff `pub_day >= snapshot_end` and calendar has no later trading day (live `end=today` boundary);
        strictly False for any `pub_day < snapshot_end` so DF-02 holiday coverage check stays fail-closed."""
        return (
            snap_end_day is not None
            and pub_day >= snap_end_day
            and (max_cal_day is None or max_cal_day <= pub_day)
        )

    def _rollover(pub_day: str) -> dict[str, Any]:
        cached = rollover_cache.get(pub_day)
        if cached is not None:
            return cached
        res = post_close_rollover(
            f"{pub_day}T18:00:00+08:00",
            trading_dates,
            region=region,
            clock=clock,
            require_calendar_cover=require_calendar_cover,
        )
        rollover_cache[pub_day] = res
        return res

    formal_by_key: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    express_shared_by_key: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    standalone_by_key: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}
    earliest_formal_avail_by_inst_fp: dict[tuple[str, str], str] = {}

    # 1..6 Standard quarterly formal tables.
    for table_name, field_pairs in _QUARTERLY_TABLE_FIELDS.items():
        for row in _iter_table_rows(raw_tables.get(table_name)):
            inst = normalize_instrument_code(row.get("code") or row.get("instrument"))
            if inst is None:
                notes["dropped_invalid_code"] += 1
                continue
            pub_day = _parse_iso_day(row.get("pubDate"))
            if pub_day is None:
                notes["dropped_missing_pub_date"] += 1
                continue
            if snapshot_end is not None and pub_day > snapshot_end:
                notes["filtered_after_snapshot_end"] += 1
                continue
            if _is_post_window_rollover(pub_day):
                notes["dropped_post_window_rollover"] += 1
                continue
            fp = parse_fiscal_period(row.get("statDate"))
            if fp is None:
                notes["dropped_invalid_stat_date"] += 1
                continue
            stat_day = fiscal_period_end_date(fp)
            if pub_day < stat_day:
                notes["dropped_pub_before_stat"] += 1
                continue
            rolled = _rollover(pub_day)
            eff_utc = timestamp(f"{stat_day}T15:00:00+08:00")
            avail_utc = rolled["available_at"]
            ann_utc = rolled["announced_at"]
            cur_earliest = earliest_formal_avail_by_inst_fp.get((inst, fp))
            if cur_earliest is None or avail_utc < cur_earliest:
                earliest_formal_avail_by_inst_fp[(inst, fp)] = avail_utc
            rev_id = f"bs_formal_{fp}_{pub_day}"
            for src_col, dst_field in field_pairs:
                val = _parse_float(row.get(src_col))
                if val is None:
                    continue
                rec = {
                    "instrument": inst,
                    "field": dst_field,
                    "value": float(val),
                    "effective_at": eff_utc,
                    "available_at": avail_utc,
                    "announced_at": ann_utc,
                    "fiscal_period": fp,
                    "report_type": "original",
                    "revision_id": rev_id,
                    "disclosure_source": f"baostock.{table_name}",
                }
                formal_by_key[(inst, dst_field, fp, pub_day)] = rec

    # 7. Performance express report (stale express dropped across BOTH standalone & shared namespaces).
    dropped_stale_events: set[tuple[str, str, str]] = set()
    for row in _iter_table_rows(raw_tables.get("performance_express")):
        inst = normalize_instrument_code(row.get("code") or row.get("instrument"))
        if inst is None:
            notes["dropped_invalid_code"] += 1
            continue
        pub_raw = _parse_iso_day(_first_present(row, ("performanceExpPubDate", "pubDate")))
        upd_raw = _parse_iso_day(_first_present(row, ("performanceExpUpdateDate", "updateDate")))
        if pub_raw is None and upd_raw is None:
            notes["dropped_missing_pub_date"] += 1
            continue
        pub_day = max(d for d in (pub_raw, upd_raw) if d is not None)
        if snapshot_end is not None and pub_day > snapshot_end:
            notes["filtered_after_snapshot_end"] += 1
            continue
        if _is_post_window_rollover(pub_day):
            notes["dropped_post_window_rollover"] += 1
            continue
        fp = parse_fiscal_period(_first_present(row, ("performanceExpStatDate", "statDate")))
        if fp is None:
            notes["dropped_invalid_stat_date"] += 1
            continue
        stat_day = fiscal_period_end_date(fp)
        if pub_day < stat_day:
            notes["dropped_pub_before_stat"] += 1
            continue
        rolled = _rollover(pub_day)
        eff_utc = timestamp(f"{stat_day}T15:00:00+08:00")
        avail_utc = rolled["available_at"]
        ann_utc = rolled["announced_at"]
        # FD-R2-P1-02c: Drop stale express rows arriving strictly after formal release across ALL express fields.
        earliest_formal = earliest_formal_avail_by_inst_fp.get((inst, fp))
        if earliest_formal is not None and avail_utc > earliest_formal:
            dropped_stale_events.add((inst, fp, pub_day))
            continue
        rev_id = f"bs_express_{fp}_{pub_day}"
        for aliases, standalone_field, shared_field in _EXPRESS_FIELD_MAP:
            val = _parse_float(_first_present(row, aliases))
            if val is None:
                continue
            standalone_by_key[(inst, standalone_field, fp, "express", pub_day)] = {
                "instrument": inst,
                "field": standalone_field,
                "value": float(val),
                "effective_at": eff_utc,
                "available_at": avail_utc,
                "announced_at": ann_utc,
                "fiscal_period": fp,
                "report_type": "express",
                "revision_id": rev_id,
                "disclosure_source": "baostock.performance_express",
            }
            if shared_field is not None:
                express_shared_by_key[(inst, shared_field, fp, pub_day)] = {
                    "instrument": inst,
                    "field": shared_field,
                    "value": float(val),
                    "effective_at": eff_utc,
                    "available_at": avail_utc,
                    "announced_at": ann_utc,
                    "fiscal_period": fp,
                    "report_type": "express",
                    "revision_id": rev_id,
                    "disclosure_source": "baostock.performance_express",
                }
    notes["dropped_stale_express"] += len(dropped_stale_events)

    # 8. Forecast report (strictly isolated namespace; early release anchors effective_at = available_at).
    for row in _iter_table_rows(raw_tables.get("forecast")):
        inst = normalize_instrument_code(row.get("code") or row.get("instrument"))
        if inst is None:
            notes["dropped_invalid_code"] += 1
            continue
        pub_day = _parse_iso_day(
            _first_present(row, ("profitForcastExpPubDate", "profitForecastExpPubDate", "pubDate"))
        )
        if pub_day is None:
            notes["dropped_missing_pub_date"] += 1
            continue
        if snapshot_end is not None and pub_day > snapshot_end:
            notes["filtered_after_snapshot_end"] += 1
            continue
        if _is_post_window_rollover(pub_day):
            notes["dropped_post_window_rollover"] += 1
            continue
        fp = parse_fiscal_period(
            _first_present(row, ("profitForcastExpStatDate", "profitForecastExpStatDate", "statDate"))
        )
        if fp is None:
            notes["dropped_invalid_stat_date"] += 1
            continue
        stat_day = fiscal_period_end_date(fp)
        rolled = _rollover(pub_day)
        avail_utc = rolled["available_at"]
        ann_utc = rolled["announced_at"]
        # CRITICAL early-release rule: when forecast is published BEFORE quarter-end, anchor
        # effective_at = available_at so max(effective_at, available_at) never hides it until statDate.
        if pub_day < stat_day:
            eff_utc = avail_utc
            notes["early_forecast_anchored"] += 1
        else:
            eff_utc = timestamp(f"{stat_day}T15:00:00+08:00")
        rev_id = f"bs_forecast_{fp}_{pub_day}"

        type_code = _forecast_type_to_code(
            _first_present(row, ("profitForcastType", "profitForecastType", "forecastType"))
        )
        chg_max = _pct_to_decimal(
            _parse_float(_first_present(row, ("profitForcastChgPctUp", "profitForecastChgPctUp", "chgPctUp")))
        )
        chg_min = _pct_to_decimal(
            _parse_float(_first_present(row, ("profitForcastChgPctDwn", "profitForecastChgPctDwn", "chgPctDwn")))
        )
        chg_mid: float | None = None
        if chg_min is not None and chg_max is not None:
            chg_mid = 0.5 * (chg_min + chg_max)
        elif chg_min is not None:
            chg_mid = chg_min
        elif chg_max is not None:
            chg_mid = chg_max
        np_min = _parse_float(_first_present(row, ("profitForcastNpMin", "profitForecastNpMin", "npMin")))
        np_max = _parse_float(_first_present(row, ("profitForcastNpMax", "profitForecastNpMax", "npMax")))

        for fld, val in (
            ("forecast_type_code", type_code),
            ("forecast_np_chg_min", chg_min),
            ("forecast_np_chg_max", chg_max),
            ("forecast_np_chg_mid", chg_mid),
            ("forecast_np_min", np_min),
            ("forecast_np_max", np_max),
        ):
            if val is None:
                continue
            standalone_by_key[(inst, fld, fp, "forecast", pub_day)] = {
                "instrument": inst,
                "field": fld,
                "value": float(val),
                "effective_at": eff_utc,
                "available_at": avail_utc,
                "announced_at": ann_utc,
                "fiscal_period": fp,
                "report_type": "forecast",
                "revision_id": rev_id,
                "disclosure_source": "baostock.forecast",
            }

    # Link Express -> Formal supersedes chains per (instrument, field, fiscal_period).
    formal_groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for (inst, fld, fp, _pub), rec in sorted(formal_by_key.items()):
        formal_groups.setdefault((inst, fld, fp), []).append(rec)
    express_groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for (inst, fld, fp, _pub), rec in sorted(express_shared_by_key.items()):
        express_groups.setdefault((inst, fld, fp), []).append(rec)

    records: list[dict[str, Any]] = []
    all_shared_groups = sorted(set(formal_groups.keys()) | set(express_groups.keys()))
    for group_key in all_shared_groups:
        f_list = sorted(formal_groups.get(group_key, ()), key=lambda r: (r["available_at"], r["revision_id"]))
        e_list = sorted(express_groups.get(group_key, ()), key=lambda r: (r["available_at"], r["revision_id"]))
        earliest_formal_avail = f_list[0]["available_at"] if f_list else None
        valid_express: list[dict[str, Any]] = []
        for rec in e_list:
            if earliest_formal_avail is not None and rec["available_at"] > earliest_formal_avail:
                continue
            item = dict(rec)
            if valid_express:
                item["supersedes"] = valid_express[-1]["revision_id"]
            valid_express.append(item)
        records.extend(valid_express)
        prev_rev = valid_express[-1]["revision_id"] if valid_express else None
        for idx, rec in enumerate(f_list):
            item = dict(rec)
            if prev_rev is not None:
                item["supersedes"] = prev_rev
                if idx > 0:
                    item["report_type"] = "restatement"
            prev_rev = item["revision_id"]
            records.append(item)

    # Link multi-publication standalone express or forecast series within same (inst, fld, fp, report_type).
    standalone_groups: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
    for (inst, fld, fp, rtype, _pub), rec in sorted(standalone_by_key.items()):
        standalone_groups.setdefault((inst, fld, fp, rtype), []).append(rec)
    for _gkey, slist in sorted(standalone_groups.items()):
        slist.sort(key=lambda r: (r["available_at"], r["revision_id"]))
        prev_rev = None
        for rec in slist:
            item = dict(rec)
            if prev_rev is not None:
                item["supersedes"] = prev_rev
            prev_rev = item["revision_id"]
            records.append(item)

    records.sort(
        key=lambda r: (
            r["instrument"],
            max(r["effective_at"], r["available_at"]),
            r["available_at"],
            r["field"],
            r.get("fiscal_period") or "",
            r.get("revision_id") or "",
        )
    )
    quality_notes = {k: v for k, v in notes.items() if v > 0}
    return records, quality_notes


def derive_causal_fundamentals(
    base_records: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Derive sparse causal SQ/TTM/YoY/SUE and annualized Barra Tier-B fundamental descriptors.

    FD-R2-P1-02 & FD-R2-P2-03 invariants:
    - Batches strictly by unified visibility instant `(vis_ts, available_at)` so same-day FY+Q1
      disclosures update `known` atomically before derived metrics run in ascending `fiscal_period` order.
    - Tracks `known_source[(fld, fp)]` so express -> formal transitions and formal restatements
      always recompute derived `ocf`, `book_equity`, `total_assets`, flows, and ratios.
    - Refreshes strictly later ALREADY-VISIBLE dependent periods (`SQ`, `TTM`, `YoY`, `SUE`) when
      a historical period is restated, anchored at the restatement's `available_at` (zero backdating).
    - Emits ONLY sparse quarterly/event records (dense daily valuations are projected onto `panel.csv`
      via `project_daily_pit_valuations`, preventing CSI 500 `attributes.json` OOM).
    """
    fp_records = [dict(r) for r in base_records if r.get("fiscal_period")]
    derived: list[dict[str, Any]] = []

    if not fp_records:
        prov = {
            fld: dict(FUNDAMENTAL_FIELD_PROVENANCE[fld])
            for fld in sorted({r["field"] for r in base_records} & FUNDAMENTAL_FIELD_PROVENANCE.keys())
        }
        return derived, prov

    for rec in fp_records:
        rec["effective_at"] = timestamp(rec["effective_at"])
        rec["available_at"] = timestamp(rec["available_at"])
        if rec.get("announced_at"):
            rec["announced_at"] = timestamp(rec["announced_at"])

    rev_maps: dict[tuple[str, str, str], dict[str, dict[str, Any]]] = {}
    for rec in fp_records:
        rev = rec.get("revision_id")
        if rev:
            rev_maps.setdefault((rec["instrument"], rec["field"], rec["fiscal_period"]), {})[rev] = rec

    # Order strictly by unified visibility instant `(vis_ts, available_at)` first, then ascending `fiscal_period`
    # and topological `_revision_depth` so same-day FY+Q1 filings NEVER split across batches!
    ordered = sorted(
        fp_records,
        key=lambda r: (
            r["instrument"],
            max(r["effective_at"], r["available_at"]),
            r["available_at"],
            r["fiscal_period"],
            _revision_depth(r, rev_maps.get((r["instrument"], r["field"], r["fiscal_period"]), {})),
            r["effective_at"],
            r.get("report_type") or "",
            r.get("revision_id") or "",
        ),
    )

    by_inst: dict[str, list[dict[str, Any]]] = {}
    for rec in ordered:
        by_inst.setdefault(rec["instrument"], []).append(rec)

    derived_last_rev: dict[tuple[str, str, str], str] = {}
    derived_last_val: dict[tuple[str, str, str], float] = {}

    def _emit_derived(
        inst: str,
        fld: str,
        val: float,
        *,
        fp: str,
        eff_at: str,
        avail_at: str,
        ann_at: str | None,
        report_type: str,
        batch_tag: str,
        supersedes_fallback: str | None = None,
    ) -> bool:
        if not math.isfinite(val):
            return False
        gkey = (inst, fld, fp)
        prev_val = derived_last_val.get(gkey)
        if prev_val is not None and abs(val - prev_val) <= max(1e-12, 1e-12 * max(abs(val), abs(prev_val))):
            return False
        rev_id = f"raqs_derived_{fld}_{fp}_{batch_tag}"
        prev_rev = derived_last_rev.get(gkey) or (
            supersedes_fallback if supersedes_fallback and supersedes_fallback != rev_id else None
        )
        if prev_rev == rev_id:
            return False
        item: dict[str, Any] = {
            "instrument": inst,
            "field": fld,
            "value": float(val),
            "effective_at": eff_at,
            "available_at": avail_at,
            "fiscal_period": fp,
            "report_type": report_type,
            "revision_id": rev_id,
            "disclosure_source": FORMULA_VERSION_CAUSAL_DERIVED,
        }
        if ann_at:
            item["announced_at"] = ann_at
        if prev_rev is not None:
            item["supersedes"] = prev_rev
        derived_last_rev[gkey] = rev_id
        derived_last_val[gkey] = float(val)
        derived.append(item)
        return True

    for inst, inst_rows in sorted(by_inst.items()):
        known: dict[str, dict[str, dict[str, Any]]] = {}
        known_source: dict[tuple[str, str], str] = {}
        seen_revs: dict[tuple[str, str], dict[str, dict[str, Any]]] = {}

        # Group strictly by `(vis_ts, available_at)` (NEVER split by fiscal_period or report_type!).
        batches: list[list[dict[str, Any]]] = []
        last_bkey: tuple[str, str] | None = None
        for rec in inst_rows:
            vis_ts = max(rec["effective_at"], rec["available_at"])
            bkey = (vis_ts, rec["available_at"])
            if bkey != last_bkey:
                batches.append([rec])
                last_bkey = bkey
            else:
                batches[-1].append(rec)

        for b_idx, batch in enumerate(batches):
            vis_ts = max(batch[0]["effective_at"], batch[0]["available_at"])
            avail_at = batch[0]["available_at"]
            batch_tag = f"{vis_ts[:10]}_{b_idx}"

            # 1) Pre-index all revisions in this visibility batch before applying dominance comparator.
            for rec in batch:
                rev = rec.get("revision_id")
                if rev:
                    seen_revs.setdefault((rec["field"], rec["fiscal_period"]), {})[rev] = rec

            # 2) Apply ALL records in `(fiscal_period, _revision_depth)` order so `known` is complete for this instant.
            direct_fields_in_batch: dict[str, set[str]] = {}
            fp_meta_in_batch: dict[str, tuple[str, str | None, str]] = {}
            touched_fps_set: set[str] = set()

            for rec in batch:
                fld = rec["field"]
                fp = rec["fiscal_period"]
                rtype = rec.get("report_type") or "original"
                f_map = known.setdefault(fld, {})
                cur = f_map.get(fp)
                if cur is None or _compare_same_period_versions(cur, rec, seen_revs.get((fld, fp))) > 0:
                    f_map[fp] = rec
                    src_kind = "forecast" if rtype == "forecast" else ("express" if rtype == "express" else "direct_formal")
                    known_source[(fld, fp)] = src_kind
                    if rtype != "forecast":
                        touched_fps_set.add(fp)
                        direct_fields_in_batch.setdefault(fp, set()).add(fld)
                        prev_meta = fp_meta_in_batch.get(fp)
                        # Prefer formal report metadata over express if both appear in the same batch.
                        if prev_meta is None or (prev_meta[2] == "express" and rtype != "express"):
                            fp_meta_in_batch[fp] = (rec["effective_at"], rec.get("announced_at"), rtype)

            if not touched_fps_set:
                continue

            def _val(fld: str, period: str) -> float | None:
                rec = known.get(fld, {}).get(period)
                if rec is None:
                    return None
                v = rec.get("value")
                if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
                    return float(v)
                return None

            def _set_causal_known(
                fld: str,
                period: str,
                val: float,
                *,
                eff_at_p: str,
                avail_at_p: str,
                rtype_p: str,
            ) -> None:
                known.setdefault(fld, {})[period] = {
                    "instrument": inst,
                    "field": fld,
                    "value": float(val),
                    "effective_at": eff_at_p,
                    "available_at": avail_at_p,
                    "fiscal_period": period,
                    "report_type": rtype_p,
                    "revision_id": f"raqs_derived_{fld}_{period}_{batch_tag}",
                }
                known_source[(fld, period)] = "derived"

            def _compute_sq(flow_field: str, period: str) -> float | None:
                parsed = _split_fp(period)
                if parsed is None:
                    return None
                yr, q = parsed
                cur_v = _val(flow_field, period)
                if cur_v is None:
                    return None
                if q == 1:
                    return cur_v
                prev_v = _val(flow_field, f"{yr}Q{q - 1}")
                if prev_v is None:
                    return None
                return cur_v - prev_v

            def _compute_ttm(flow_field: str, period: str) -> float | None:
                parsed = _split_fp(period)
                if parsed is None:
                    return None
                yr, q = parsed
                cur_v = _val(flow_field, period)
                if cur_v is None:
                    return None
                if q == 4:
                    return cur_v
                py_q4 = _val(flow_field, f"{yr - 1}Q4")
                py_q = _val(flow_field, f"{yr - 1}Q{q}")
                if py_q4 is None or py_q is None:
                    return None
                return cur_v + py_q4 - py_q

            def _recompute_period(
                target_fp: str,
                *,
                eff_at_p: str,
                ann_at_p: str | None,
                rtype_p: str,
                is_downstream: bool = False,
            ) -> None:
                # Downstream restatement refreshes MUST anchor at unified visibility instant `vis_ts`
                # so a disclosed-early / effective-later restatement NEVER backdates below `vis_ts`!
                emit_avail = vis_ts if is_downstream else avail_at
                emit_ann = ann_at_p if (ann_at_p and ann_at_p <= emit_avail) else None
                direct_flds = direct_fields_in_batch.get(target_fp, set()) if not is_downstream else set()
                parsed_p = _split_fp(target_fp)
                q_num = parsed_p[1] if parsed_p is not None else 4

                # A) Source-tracked causal `ocf` recomputation (never frozen on express->formal or restatement).
                if not is_downstream and "ocf" not in direct_flds and known_source.get(("ocf", target_fp)) != "direct_formal":
                    cfo_or = _val("cfo_to_or", target_fp)
                    rev_ytd = _val("mb_revenue", target_fp)
                    cfo_np = _val("cfo_to_np", target_fp)
                    np_ytd = _val("net_profit", target_fp)
                    ocf_val: float | None = None
                    if cfo_or is not None and rev_ytd is not None:
                        ocf_val = cfo_or * rev_ytd
                    elif cfo_np is not None and np_ytd is not None:
                        ocf_val = cfo_np * np_ytd
                    if ocf_val is not None and math.isfinite(ocf_val):
                        prior_ocf_rev = (known.get("ocf", {}).get(target_fp) or {}).get("revision_id")
                        _set_causal_known("ocf", target_fp, ocf_val, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                        _emit_derived(
                            inst,
                            "ocf",
                            ocf_val,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                            supersedes_fallback=prior_ocf_rev,
                        )

                # B) Source-tracked causal `book_equity` (with `dupont_pni_to_ni` parent-share scaling, FD-R2-P2-03).
                if (
                    not is_downstream
                    and "book_equity" not in direct_flds
                    and known_source.get(("book_equity", target_fp)) != "direct_formal"
                ):
                    np_ytd = _val("net_profit", target_fp)
                    d_roe = _val("dupont_roe", target_fp)
                    pni_to_ni = _val("dupont_pni_to_ni", target_fp)
                    r_avg = _val("roe_avg", target_fp)
                    be_calc: float | None = None
                    if np_ytd is not None and d_roe is not None and abs(d_roe) > 1e-6:
                        np_num = (np_ytd * pni_to_ni) if (pni_to_ni is not None and pni_to_ni > 0) else np_ytd
                        if np_num * d_roe > 0:
                            be_calc = np_num / d_roe
                    elif np_ytd is not None and r_avg is not None and abs(r_avg) > 1e-6 and (np_ytd * r_avg) > 0:
                        be_calc = np_ytd / r_avg
                    if be_calc is not None and math.isfinite(be_calc) and be_calc > 0:
                        prior_be_rev = (known.get("book_equity", {}).get(target_fp) or {}).get("revision_id")
                        _set_causal_known("book_equity", target_fp, be_calc, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                        _emit_derived(
                            inst,
                            "book_equity",
                            be_calc,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                            supersedes_fallback=prior_be_rev,
                        )

                be_val = _val("book_equity", target_fp)

                # C) Source-tracked causal `total_assets`.
                if (
                    not is_downstream
                    and "total_assets" not in direct_flds
                    and known_source.get(("total_assets", target_fp)) != "direct_formal"
                    and be_val is not None
                    and be_val > 0
                ):
                    a2e = _val("asset_to_equity", target_fp)
                    if a2e is None:
                        a2e = _val("dupont_asset_sto_equity", target_fp)
                    l2a = _val("liability_to_asset", target_fp)
                    ta_calc: float | None = None
                    if a2e is not None and a2e > 0:
                        ta_calc = be_val * a2e
                    elif l2a is not None and 0.0 <= l2a < 0.999999:
                        ta_calc = be_val / (1.0 - l2a)
                    if ta_calc is not None and math.isfinite(ta_calc) and ta_calc > 0:
                        prior_ta_rev = (known.get("total_assets", {}).get(target_fp) or {}).get("revision_id")
                        _set_causal_known("total_assets", target_fp, ta_calc, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                        _emit_derived(
                            inst,
                            "total_assets",
                            ta_calc,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                            supersedes_fallback=prior_ta_rev,
                        )

                ta_val = _val("total_assets", target_fp)

                # D) Causal YTD -> SQ / TTM / YoY for all 3 flow fields.
                for flow_field in ("net_profit", "mb_revenue", "ocf"):
                    sq_val = _compute_sq(flow_field, target_fp)
                    if sq_val is not None:
                        _set_causal_known(f"{flow_field}_sq", target_fp, sq_val, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                        _emit_derived(
                            inst,
                            f"{flow_field}_sq",
                            sq_val,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                        )
                        if parsed_p is not None:
                            yr, q = parsed_p
                            py_sq = _compute_sq(flow_field, f"{yr - 1}Q{q}")
                            if py_sq is not None and abs(py_sq) > 1e-12:
                                yoy_val = (sq_val - py_sq) / abs(py_sq)
                                _set_causal_known(f"{flow_field}_sq_yoy", target_fp, yoy_val, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                                _emit_derived(
                                    inst,
                                    f"{flow_field}_sq_yoy",
                                    yoy_val,
                                    fp=target_fp,
                                    eff_at=eff_at_p,
                                    avail_at=emit_avail,
                                    ann_at=emit_ann,
                                    report_type=rtype_p,
                                    batch_tag=batch_tag,
                                )

                    ttm_val = _compute_ttm(flow_field, target_fp)
                    if ttm_val is not None:
                        _set_causal_known(f"{flow_field}_ttm", target_fp, ttm_val, eff_at_p=eff_at_p, avail_at_p=emit_avail, rtype_p=rtype_p)
                        _emit_derived(
                            inst,
                            f"{flow_field}_ttm",
                            ttm_val,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                        )

                # E) Causal Seasonal Random-Walk SUE (`sue_pit`).
                if parsed_p is not None:
                    yr, q = parsed_p
                    cur_sq = _compute_sq("net_profit", target_fp)
                    py_sq = _compute_sq("net_profit", f"{yr - 1}Q{q}")
                    if cur_sq is not None and py_sq is not None:
                        cur_diff = cur_sq - py_sq
                        prior_diffs: list[float] = []
                        cy, cq = yr, q
                        for _ in range(16):
                            cq -= 1
                            if cq == 0:
                                cy -= 1
                                cq = 4
                            p_sq = _compute_sq("net_profit", f"{cy}Q{cq}")
                            p_py_sq = _compute_sq("net_profit", f"{cy - 1}Q{cq}")
                            if p_sq is not None and p_py_sq is not None:
                                prior_diffs.append(p_sq - p_py_sq)
                                if len(prior_diffs) >= 8:
                                    break
                        if len(prior_diffs) >= 4:
                            sigma = float(np.std(np.asarray(prior_diffs, dtype=float), ddof=1))
                            if math.isfinite(sigma) and sigma > 1e-12:
                                _emit_derived(
                                    inst,
                                    "sue_pit",
                                    cur_diff / sigma,
                                    fp=target_fp,
                                    eff_at=eff_at_p,
                                    avail_at=emit_avail,
                                    ann_at=emit_ann,
                                    report_type=rtype_p,
                                    batch_tag=batch_tag,
                                )

                # F) Same-basis YTD `express_vs_forecast_surprise` (FD-R2-P2-03: cumulative YTD YoY vs YTD forecast).
                fc_mid = _val("forecast_np_chg_mid", target_fp)
                if fc_mid is not None and parsed_p is not None:
                    yr, q = parsed_p
                    cur_ytd = _val("net_profit", target_fp)
                    py_ytd = _val("net_profit", f"{yr - 1}Q{q}")
                    actual_ytd_yoy: float | None = None
                    if cur_ytd is not None and py_ytd is not None and abs(py_ytd) > 1e-12:
                        actual_ytd_yoy = (cur_ytd - py_ytd) / abs(py_ytd)
                    elif _val("yoy_ni", target_fp) is not None:
                        actual_ytd_yoy = _val("yoy_ni", target_fp)
                    elif _val("yoy_pni", target_fp) is not None:
                        actual_ytd_yoy = _val("yoy_pni", target_fp)
                    if actual_ytd_yoy is not None:
                        _emit_derived(
                            inst,
                            "express_vs_forecast_surprise",
                            actual_ytd_yoy - fc_mid,
                            fp=target_fp,
                            eff_at=eff_at_p,
                            avail_at=emit_avail,
                            ann_at=emit_ann,
                            report_type=rtype_p,
                            batch_tag=batch_tag,
                        )

                # G) Barra Tier-B canonical descriptors with consistent annualization (FD-R2-P2-03).
                ann_scale = 4.0 / float(q_num)
                np_ttm = _val("net_profit_ttm", target_fp)
                ocf_ttm = _val("ocf_ttm", target_fp)

                roe_val: float | None = None
                if np_ttm is not None and be_val is not None and be_val > 0:
                    roe_val = np_ttm / be_val
                elif _val("dupont_roe", target_fp) is not None:
                    roe_val = float(_val("dupont_roe", target_fp)) * ann_scale
                elif _val("roe_avg", target_fp) is not None:
                    roe_val = float(_val("roe_avg", target_fp)) * ann_scale
                if roe_val is not None:
                    _emit_derived(
                        inst, "roe", roe_val, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                roa_val: float | None = None
                if np_ttm is not None and ta_val is not None and ta_val > 0:
                    roa_val = np_ttm / ta_val
                else:
                    d_roe = _val("dupont_roe", target_fp)
                    d_a2e = _val("dupont_asset_sto_equity", target_fp)
                    if d_roe is not None and d_a2e is not None and d_a2e > 0:
                        roa_val = (d_roe / d_a2e) * ann_scale
                if roa_val is not None:
                    _emit_derived(
                        inst, "roa", roa_val, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                gp_m = _val("gp_margin", target_fp)
                if gp_m is not None:
                    _emit_derived(
                        inst, "gross_margin", gp_m, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                if np_ttm is not None and ocf_ttm is not None and ta_val is not None and ta_val > 0:
                    _emit_derived(
                        inst, "accruals", -(np_ttm - ocf_ttm) / ta_val, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                rev_g = _val("mb_revenue_sq_yoy", target_fp)
                if rev_g is None:
                    rev_g = _val("express_gr_yoy", target_fp)
                if rev_g is not None:
                    _emit_derived(
                        inst, "revenue_growth", rev_g, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                earn_g = _val("net_profit_sq_yoy", target_fp)
                if earn_g is None:
                    earn_g = _val("yoy_pni", target_fp)
                if earn_g is None:
                    earn_g = _val("yoy_ni", target_fp)
                if earn_g is not None:
                    _emit_derived(
                        inst, "earnings_growth", earn_g, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

                d2a = _val("liability_to_asset", target_fp)
                if d2a is not None:
                    _emit_derived(
                        inst, "debt_to_assets", d2a, fp=target_fp, eff_at=eff_at_p, avail_at=emit_avail, ann_at=emit_ann, report_type=rtype_p, batch_tag=batch_tag
                    )

            # 3) Recompute touched fiscal periods in ascending chronological order (e.g. 2023Q4 before 2024Q1).
            sorted_touched = sorted(touched_fps_set)
            for fp in sorted_touched:
                eff_at_p, ann_at_p, rtype_p = fp_meta_in_batch[fp]
                _recompute_period(fp, eff_at_p=eff_at_p, ann_at_p=ann_at_p, rtype_p=rtype_p, is_downstream=False)

            # 4) Causally refresh any ALREADY-VISIBLE strictly later downstream periods affected by restatements (FD-R2-P1-02a).
            visible_flow_fps = (
                set(known.get("net_profit", {}).keys())
                | set(known.get("mb_revenue", {}).keys())
                | set(known.get("ocf", {}).keys())
            )
            downstream_candidates: set[str] = set()
            for fp in sorted_touched:
                p_idx = _fp_index(fp)
                parsed_p = _split_fp(fp)
                if p_idx is None or parsed_p is None:
                    continue
                yr, q = parsed_p
                direct_deps = set()
                if q < 4:
                    direct_deps.add(f"{yr}Q{q + 1}")
                direct_deps.add(f"{yr + 1}Q{q}")
                if q == 4:
                    direct_deps.update({f"{yr + 1}Q1", f"{yr + 1}Q2", f"{yr + 1}Q3"})
                for v_fp in visible_flow_fps:
                    if v_fp in touched_fps_set:
                        continue
                    v_idx = _fp_index(v_fp)
                    # Causal SUE dependency radius: up to 8 prior YoY seasonal diffs (t-1..t-8) each referencing
                    # t-k-4 (up to t-12) and single-quarter subtraction referencing t-k-5 (up to t-13).
                    if v_idx is not None and (v_fp in direct_deps or 0 < (v_idx - p_idx) <= 13):
                        downstream_candidates.add(v_fp)

            ann_fallback = next((r.get("announced_at") for r in batch if r.get("announced_at")), None)
            for dep_fp in sorted(downstream_candidates):
                dep_eff = timestamp(f"{fiscal_period_end_date(dep_fp)}T15:00:00+08:00")
                _recompute_period(
                    dep_fp,
                    eff_at_p=dep_eff,
                    ann_at_p=ann_fallback,
                    rtype_p="restatement",
                    is_downstream=True,
                )

    emitted_fields = {r["field"] for r in base_records} | {r["field"] for r in derived}
    prov = {
        fld: dict(FUNDAMENTAL_FIELD_PROVENANCE[fld])
        for fld in sorted(emitted_fields & FUNDAMENTAL_FIELD_PROVENANCE.keys())
    }
    return derived, prov


def build_split_factors_from_baostock(
    rows: pd.DataFrame | Iterable[dict[str, Any]] | None,
    *,
    through: str | None = None,
) -> list[list]:
    """Build cumulative pure stock-split/bonus share factors `[[ex_date, cum_split], ...]` from BaoStock
    `query_dividend_data` rows (`dividOperateDate`, `dividStocksPs`, `dividReserveToStockPs`).

    Strictly ignores pure cash dividends (`dividCashPsBeforeTax`): a cash dividend changes price ex-div
    without creating shares, so its split step is `1.0` (FD-R2-Q-CASH-DIV-SHARE-INFLATION).
    Deduplicates identical dividend rows and filters `ex_date <= through` when provided.
    """
    if rows is None:
        return []
    records = rows.to_dict("records") if isinstance(rows, pd.DataFrame) else list(rows)
    if not records:
        return []
    through_day = str(through)[:10] if through is not None else None
    seen_rows: set[tuple[Any, ...]] = set()
    by_day: dict[str, float] = {}
    for row in records:
        if not isinstance(row, dict):
            continue
        raw_day = str(row.get("dividOperateDate") or row.get("ex_date") or "").strip()[:10]
        if not _ISO_DATE_RE.match(raw_day):
            continue
        if through_day is not None and raw_day > through_day:
            continue
        stocks_ps = _parse_float(row.get("dividStocksPs")) or 0.0
        reserve_ps = _parse_float(row.get("dividReserveToStockPs")) or 0.0
        cash_ps = _parse_float(row.get("dividCashPsBeforeTax")) or 0.0
        dedup_key = (
            raw_day,
            str(row.get("dividPlanDate") or "").strip()[:10],
            str(row.get("dividRegistDate") or "").strip()[:10],
            round(stocks_ps, 12),
            round(reserve_ps, 12),
            round(cash_ps, 12),
        )
        if dedup_key in seen_rows:
            continue
        seen_rows.add(dedup_key)
        bonus = max(0.0, stocks_ps) + max(0.0, reserve_ps)
        if bonus > 0.0:
            by_day[raw_day] = by_day.get(raw_day, 0.0) + bonus
    history: list[list] = []
    cum = 1.0
    for day in sorted(by_day):
        cum *= 1.0 + by_day[day]
        history.append([day, float(cum)])
    return history


def build_split_factors_from_ths(events: Iterable[tuple[str, float, float]] | None) -> list[list]:
    """Build cumulative pure stock-split/bonus share factors from Tonghuashun `(ex_date, cash_ps, bonus_ps)` events.

    Strictly ignores `cash_ps` (cash dividend): only `bonus_ps > 0` increases share count (`1.0 + bonus_ps`).
    """
    if not events:
        return []
    by_day: dict[str, float] = {}
    for item in events:
        if len(item) < 3:
            continue
        raw_day = str(item[0]).strip()[:10]
        if not _ISO_DATE_RE.match(raw_day):
            continue
        bonus = _parse_float(item[2]) or 0.0
        if bonus > 0.0:
            by_day[raw_day] = by_day.get(raw_day, 0.0) + bonus
    history: list[list] = []
    cum = 1.0
    for day in sorted(by_day):
        cum *= 1.0 + by_day[day]
        history.append([day, float(cum)])
    return history


def _build_factor_lookup(
    split_factors: dict[str, list[list]] | None,
) -> dict[str, tuple[list[str], list[float]]]:
    """Pre-sort per-instrument `[ex_date, cumulative_split_factor]` tables for causal O(log M) lookup."""
    lookup: dict[str, tuple[list[str], list[float]]] = {}
    if not split_factors:
        return lookup
    for inst, events in split_factors.items():
        cleaned = sorted(
            (str(ev[0])[:10], float(ev[1]))
            for ev in (events or ())
            if len(ev) >= 2 and math.isfinite(float(ev[1])) and float(ev[1]) > 0.0
        )
        if cleaned:
            lookup[str(inst)] = ([d for d, _ in cleaned], [f for _, f in cleaned])
    return lookup


def _factor_as_of(
    lookup: dict[str, tuple[list[str], list[float]]],
    inst: str,
    day: str | None,
) -> float:
    """Strictly causal cumulative split factor as of `day` (latest split event with `ex_date <= day`, else 1.0)."""
    if not day or inst not in lookup:
        return 1.0
    dates, vals = lookup[inst]
    pos = bisect.bisect_right(dates, str(day)[:10]) - 1
    return vals[pos] if pos >= 0 else 1.0


def project_daily_pit_valuations(
    price_frame: pd.DataFrame,
    fundamental_records: Sequence[dict[str, Any]],
    *,
    split_factors: dict[str, list[list]] | None = None,
    region: str = "cn",
) -> tuple[pd.DataFrame, dict[str, dict[str, Any]]]:
    """Project daily PIT market cap & RAQS PIT formula valuations directly onto `panel.csv` (`frame`).

    Invariants:
    - FD-R2-P1-01: Stores the 9 dense daily columns on `price_frame` (`panel.csv`, zstd Parquet cached),
      NEVER exploding `attributes.json` with millions of daily records; non-positive denominators or
      unobserved pre-disclosure sessions are naturally `np.nan` (zero carry-forward pollution).
    - FD-R2-P2-01 (CHIEF-03): Refuses back-adjusted `price_frame` (rejects `"factor"` column with any
      non-unit value via `Refusal("fundamental_contract")`).
    - FD-R2-P2-02 & FD-R2-Q-CASH-DIV-SHARE-INFLATION: Adjusts carried-forward `total_share`/`liqa_share`
      across stock-split/bonus ex-dates strictly causally via `split_factor(day) / split_factor(statDate)`,
      using PURE stock-split/bonus share multipliers (`build_split_factors_from_baostock` /
      `build_split_factors_from_ths`) — NEVER total-return `backAdjustFactor` — so pure cash dividends
      NEVER inflate phantom share counts while 10-for-10 splits remain strictly continuous.
    """
    if price_frame is None or price_frame.empty:
        return price_frame.copy() if isinstance(price_frame, pd.DataFrame) else pd.DataFrame(), {}

    # FD-R2-P2-01: Refuse already back-adjusted prices!
    if "factor" in price_frame.columns:
        fac_vals = pd.to_numeric(price_frame["factor"], errors="coerce").to_numpy(dtype=float)
        if np.any(np.isfinite(fac_vals) & (np.abs(fac_vals - 1.0) > 1e-9)):
            raise Refusal(
                "fundamental_contract",
                "project_daily_pit_valuations requires raw unadjusted prices (found non-unit adjustment factor)",
            )

    relevant_fields = frozenset(
        {"total_share", "liqa_share", "book_equity", "net_profit_ttm", "mb_revenue_ttm", "ocf_ttm"}
    )
    rel_rows: list[dict[str, Any]] = []
    for r in fundamental_records:
        if r.get("field") in relevant_fields and r.get("fiscal_period"):
            item = dict(r)
            item["effective_at"] = timestamp(item["effective_at"])
            item["available_at"] = timestamp(item["available_at"])
            rel_rows.append(item)

    if not rel_rows:
        return price_frame.copy(), {}

    # Build per-instrument causal state timeline ordered strictly by `(vis_ts, available_at, fp, rev_depth)`.
    rev_maps: dict[tuple[str, str, str], dict[str, dict[str, Any]]] = {}
    for rec in rel_rows:
        rev = rec.get("revision_id")
        if rev:
            rev_maps.setdefault((rec["instrument"], rec["field"], rec["fiscal_period"]), {})[rev] = rec

    ordered = sorted(
        rel_rows,
        key=lambda r: (
            r["instrument"],
            max(r["effective_at"], r["available_at"]),
            r["available_at"],
            r["fiscal_period"],
            _revision_depth(r, rev_maps.get((r["instrument"], r["field"], r["fiscal_period"]), {})),
            r["effective_at"],
            r.get("report_type") or "",
            r.get("revision_id") or "",
        ),
    )

    by_inst_rows: dict[str, list[dict[str, Any]]] = {}
    for rec in ordered:
        by_inst_rows.setdefault(rec["instrument"], []).append(rec)

    states_by_inst: dict[str, list[dict[str, Any]]] = {}
    for inst, rows_i in by_inst_rows.items():
        known: dict[str, dict[str, dict[str, Any]]] = {}
        seen_revs: dict[tuple[str, str], dict[str, dict[str, Any]]] = {}
        batches: list[list[dict[str, Any]]] = []
        last_bkey: tuple[str, str] | None = None
        for rec in rows_i:
            vis_ts = max(rec["effective_at"], rec["available_at"])
            bkey = (vis_ts, rec["available_at"])
            if bkey != last_bkey:
                batches.append([rec])
                last_bkey = bkey
            else:
                batches[-1].append(rec)

        timeline: list[dict[str, Any]] = []
        for batch in batches:
            vis_ts = max(batch[0]["effective_at"], batch[0]["available_at"])
            for rec in batch:
                rev = rec.get("revision_id")
                if rev:
                    seen_revs.setdefault((rec["field"], rec["fiscal_period"]), {})[rev] = rec
            for rec in batch:
                fld = rec["field"]
                fp = rec["fiscal_period"]
                f_map = known.setdefault(fld, {})
                cur = f_map.get(fp)
                if cur is None or _compare_same_period_versions(cur, rec, seen_revs.get((fld, fp))) > 0:
                    f_map[fp] = rec

            def _latest_with_fp(fld: str) -> tuple[float | None, str | None]:
                f_map = known.get(fld)
                if not f_map:
                    return None, None
                best_fp = max(f_map.keys())
                v = f_map[best_fp].get("value")
                if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
                    return float(v), best_fp
                return None, None

            ts_val, ts_fp = _latest_with_fp("total_share")
            ls_val, ls_fp = _latest_with_fp("liqa_share")
            # Keep `book_equity` and `total_share` strictly aligned to the SAME visible fiscal period (Codex #2).
            shared_be_fps = sorted(set(known.get("book_equity", {}).keys()) & set(known.get("total_share", {}).keys()))
            be_fp = shared_be_fps[-1] if shared_be_fps else None
            be_val = float(known["book_equity"][be_fp]["value"]) if be_fp is not None else None
            be_share = float(known["total_share"][be_fp]["value"]) if be_fp is not None else None
            np_ttm, _ = _latest_with_fp("net_profit_ttm")
            rev_ttm, _ = _latest_with_fp("mb_revenue_ttm")
            ocf_ttm, _ = _latest_with_fp("ocf_ttm")
            timeline.append(
                {
                    "vis_ts": vis_ts,
                    "total_share": ts_val,
                    "total_share_stat": fiscal_period_end_date(ts_fp) if ts_fp else None,
                    "liqa_share": ls_val,
                    "liqa_share_stat": fiscal_period_end_date(ls_fp) if ls_fp else None,
                    "book_equity": be_val,
                    "book_equity_share": be_share,
                    "book_equity_stat": fiscal_period_end_date(be_fp) if be_fp else None,
                    "net_profit_ttm": np_ttm,
                    "mb_revenue_ttm": rev_ttm,
                    "ocf_ttm": ocf_ttm,
                }
            )
        states_by_inst[inst] = timeline

    factor_lookup = _build_factor_lookup(split_factors)
    close_time_suffix = "15:00:00+08:00" if region == "cn" else "16:00:00-05:00"

    out_frame = price_frame.copy()
    n_rows = len(out_frame)
    arrays: dict[str, np.ndarray] = {fld: np.full(n_rows, np.nan, dtype=np.float64) for fld in DAILY_PIT_VALUATION_FIELDS}

    date_strs = out_frame["date"].astype(str).str[:10].to_numpy()
    inst_arr = out_frame["instrument"].astype(str).to_numpy()
    close_arr = pd.to_numeric(out_frame["close"], errors="coerce").to_numpy(dtype=np.float64)

    # Group positional indices per instrument sorted by date for O(N) causal sweep.
    pos_by_inst: dict[str, list[int]] = {}
    for pos, inst in enumerate(inst_arr):
        if inst in states_by_inst:
            pos_by_inst.setdefault(inst, []).append(pos)

    bar_ts_cache: dict[str, str] = {}
    for inst, positions in pos_by_inst.items():
        positions.sort(key=lambda idx: date_strs[idx])
        events = states_by_inst[inst]
        n_ev = len(events)
        ev_idx = 0
        cur_ev: dict[str, Any] | None = None
        for pos in positions:
            close_f = float(close_arr[pos])
            if not math.isfinite(close_f) or close_f <= 0.0:
                continue
            day_str = str(date_strs[pos])
            bar_ts = bar_ts_cache.get(day_str)
            if bar_ts is None:
                bar_ts = timestamp(f"{day_str}T{close_time_suffix}")
                bar_ts_cache[day_str] = bar_ts
            while ev_idx < n_ev and events[ev_idx]["vis_ts"] <= bar_ts:
                cur_ev = events[ev_idx]
                ev_idx += 1
            if cur_ev is None:
                continue

            fac_day = _factor_as_of(factor_lookup, inst, day_str)
            total_share = cur_ev["total_share"]
            liqa_share = cur_ev["liqa_share"]

            tmcap: float | None = None
            if total_share is not None and total_share > 0.0:
                fac_ts = _factor_as_of(factor_lookup, inst, cur_ev["total_share_stat"])
                adj_ts = total_share * (fac_day / fac_ts) if fac_ts > 0.0 else total_share
                tmcap = close_f * adj_ts
                if math.isfinite(tmcap) and tmcap > 0.0:
                    arrays["total_market_cap"][pos] = tmcap
                else:
                    tmcap = None

            if liqa_share is not None and liqa_share > 0.0:
                fac_ls = _factor_as_of(factor_lookup, inst, cur_ev["liqa_share_stat"])
                adj_ls = liqa_share * (fac_day / fac_ls) if fac_ls > 0.0 else liqa_share
                fmcap = close_f * adj_ls
                if math.isfinite(fmcap) and fmcap > 0.0:
                    arrays["float_market_cap"][pos] = fmcap

            if tmcap is not None and tmcap > 0.0:
                be = cur_ev["book_equity"]
                be_share = cur_ev["book_equity_share"]
                if be is not None and be_share is not None and be_share > 0.0:
                    fac_be = _factor_as_of(factor_lookup, inst, cur_ev["book_equity_stat"])
                    adj_be_share = be_share * (fac_day / fac_be) if fac_be > 0.0 else be_share
                    tmcap_be = close_f * adj_be_share
                    if math.isfinite(tmcap_be) and tmcap_be > 0.0:
                        arrays["bp_pit"][pos] = be / tmcap_be
                        if be > 0.0:
                            arrays["pb_mrq_pit"][pos] = tmcap_be / be

                np_ttm = cur_ev["net_profit_ttm"]
                if np_ttm is not None:
                    arrays["ep_pit"][pos] = np_ttm / tmcap
                    if np_ttm > 0.0:
                        arrays["pe_ttm_pit"][pos] = tmcap / np_ttm

                rev_ttm = cur_ev["mb_revenue_ttm"]
                if rev_ttm is not None and rev_ttm > 0.0:
                    arrays["ps_ttm_pit"][pos] = tmcap / rev_ttm

                ocf_ttm = cur_ev["ocf_ttm"]
                if ocf_ttm is not None:
                    arrays["cfp_pit"][pos] = ocf_ttm / tmcap
                    if ocf_ttm > 0.0:
                        arrays["pcf_ncf_ttm_pit"][pos] = tmcap / ocf_ttm

    col_pit: dict[str, dict[str, Any]] = {}
    for fld in DAILY_PIT_VALUATION_FIELDS:
        out_frame[fld] = arrays[fld]
        col_pit[fld] = dict(DAILY_PIT_VALUATION_COLUMN_PIT[fld])
    return out_frame, col_pit
