"""Deterministic unstructured filing/revision Alpha pipeline.

Design invariants:
- Reuses existing RAQS Library components (`raqs.documents`, `raqs.outline` v7, `raqs.resources`
  PageIndex L1 `navigation_tree` + `Hybrid+` search + `read`, `raqs.universe` bitemporal PIT
  attributes) — ZERO parallel retrieval trees.
- Strict Temporal-Leakage Redline: historical backtest windows (`<= model_knowledge_cutoff` or
  missing cutoff) FORBID LLM semantic bullish/bearish scoring (`Refusal("temporal_leakage_redline")`).
  Only deterministic table/numeric extraction and pre-frozen SHA-256 dictionary counts are permitted
  on historical windows.
- Verbatim & Table Coordinate Provenance: every extracted number is re-verified verbatim inside its
  cited `res-...@rev:t{page}-{idx}` or `res-...@rev:p{page}` section before emitting PIT attributes.
- Dual-Temporal Storage & Post-Close Rollover: `(fiscal_period, report_type, revision_id, supersedes)`
  with `effective_at` = reporting period end, `announced_at` = actual disclosure instant, and
  `available_at` = next trading session pre-open whenever disclosed after market close.
"""

from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from raqs.contracts import Candidate, Protocol, Refusal, TaskRequest, canonical
from raqs.universe import decision_time, normalize_attributes, timestamp

ALLOWED_EXTRACTION_MODES = frozenset(
    {"deterministic_numeric_table", "deterministic_lexicon", "llm_semantic"}
)

# Pre-frozen deterministic financial revision/guidance lexicon (immutable SHA-256; ZERO LLM).
DEFAULT_FROZEN_LEXICON: dict[str, tuple[str, ...]] = {
    "positive": (
        "上调",
        "预增",
        "扭亏为盈",
        "超预期",
        "增长",
        "调增",
        "upward revision",
        "raised guidance",
        "exceeded",
        "net profit increase",
    ),
    "negative": (
        "下调",
        "预减",
        "首亏",
        "续亏",
        "调减",
        "减值",
        "重述调减",
        "downward revision",
        "lowered guidance",
        "impairment",
        "restated downward",
    ),
    "uncertainty": (
        "不确定性",
        "审计保留",
        "持续经营",
        "重大风险",
        "material uncertainty",
        "going concern",
        "qualified opinion",
    ),
}
DEFAULT_LEXICON_SHA256 = hashlib.sha256(canonical(DEFAULT_FROZEN_LEXICON).encode("utf-8")).hexdigest()

_METRIC_ALIASES: tuple[tuple[str, tuple[str, ...], bool], ...] = (
    # (canonical_field, label patterns ordered most-specific first, is_per_share)
    (
        "filing_net_income",
        (
            "归属于上市公司股东的净利润",
            "归属于母公司所有者的净利润",
            "归母净利润",
            "net income attributable",
            "net profit attributable",
            "净利润",
            "net income",
            "net profit",
        ),
        False,
    ),
    (
        "filing_revenue",
        (
            "营业总收入",
            "营业收入",
            "total revenue",
            "operating revenue",
            "revenue",
        ),
        False,
    ),
    (
        "filing_ocf",
        (
            "经营活动产生的现金流量净额",
            "经营性现金流净额",
            "operating cash flow",
            "net cash provided by operating activities",
            "cash flows from operating activities",
        ),
        False,
    ),
    (
        "filing_eps",
        (
            "基本每股收益",
            "稀释每股收益",
            "diluted eps",
            "basic eps",
            "earnings per share",
            "每股收益",
            "eps",
        ),
        True,
    ),
)

_FORECAST_RANGE_RE = re.compile(
    r"(?:预计归母净利润|预计净利润|业绩预告|projected net income|guidance net income)[^\n:：]*[:：]?\s*"
    r"([(（]\s*\d[\d,]*(?:\.\d+)?\s*[)）]|[+-]?\d[\d,]*(?:\.\d+)?)\s*(亿元|万元|千元|元|billions?|millions?|thousands?)?\s*(?:至|~|-|—|to)\s*"
    r"([(（]\s*\d[\d,]*(?:\.\d+)?\s*[)）]|[+-]?\d[\d,]*(?:\.\d+)?)\s*(亿元|万元|千元|元|billions?|millions?|thousands?)?",
    re.IGNORECASE,
)

_UNIT_MULTIPLIERS: tuple[tuple[str, float], ...] = (
    ("亿元", 1e8),
    ("万元", 1e4),
    ("千元", 1e3),
    ("billions", 1e9),
    ("billion", 1e9),
    ("millions", 1e6),
    ("million", 1e6),
    ("thousands", 1e3),
    ("thousand", 1e3),
    ("元", 1.0),
)

_PAREN_OR_NUMBER_RE = re.compile(
    r"(?P<paren>[(（]\s*(?:US\$|\$|CNY|RMB|人民币)?\s*(?P<pnum>(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*[)）])"
    r"|(?<![A-Za-z0-9_])(?P<snum>[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?![A-Za-z0-9_%])"
)

_DECLARED_UNIT_RE = re.compile(
    r"(?:(?:计量|金额)?单位\s*[:：]\s*(?:人民币|美元|USD|CNY|RMB)?\s*(?P<cn_unit>亿元|万元|千元|元))"
    r"|(?:(?:units?|amounts?\s+in|expressed\s+in|in)\s*[:：]?\s*(?:(?P<en_cur>usd|us\$|\$|cny|rmb)\s*)?(?P<en_unit>billions?|millions?|thousands?))",
    re.IGNORECASE,
)

_HEADER_PAREN_UNIT_RE = re.compile(
    r"[(（]\s*(?:(?:计量|金额)?单位\s*[:：]\s*)?(?:(?P<cur>usd|us\$|\$|cny|rmb|人民币|美元)\s*)?(?P<unit>亿元|万元|千元|元|billions?|millions?|thousands?)\s*[)）]",
    re.IGNORECASE,
)

_DECLARED_CURRENCY_RE = re.compile(
    r"(?:币种|货币|currency)\s*[:：]\s*(?P<cur>usd|us\$|\$|cny|rmb|人民币|美元)",
    re.IGNORECASE,
)

_INLINE_SUFFIX_UNIT_RE = re.compile(
    r"^\s*(?P<unit>亿元|万元|千元|元|billions?|millions?|thousands?)(?![A-Za-z])",
    re.IGNORECASE,
)

_INLINE_PREFIX_CURRENCY_RE = re.compile(
    r"(?P<cur>us\$|\$|usd|cny|rmb|人民币|美元)\s*$",
    re.IGNORECASE,
)

_KV_DELIMITER_RE = re.compile(r"^(?:\s*[(（][^)）]{0,24}[)）])?\s*(?:[:：=]|为|约|\s)")

_MAX_SECTION_READ_CHARS = 2_000_000


def _read_full_section(resources, resource_id: str, revision: str, section: str) -> dict[str, Any]:
    """Read an entire Resource section (or sub-page range `p{pg}[{s}:{e}]`) by paginating across `resources.read` chunks."""
    range_match = re.fullmatch(r"(p\d+)\[(\d+):(\d+)\]", str(section))
    if range_match is not None:
        base_sec, low_s, high_s = range_match.groups()
        low, high = int(low_s), int(high_s)
        if high <= low:
            raise Refusal("resource_range", f"Invalid empty section range {section}")
        chunks: list[str] = []
        offset = low
        first_meta: dict[str, Any] | None = None
        while offset < high:
            want = min(12000, high - offset)
            res = resources.read(resource_id, revision, section=base_sec, offset=offset, limit=want)
            if first_meta is None:
                first_meta = res
            piece = res.get("text") or ""
            if not piece:
                break
            chunks.append(piece[: high - offset])
            offset += len(piece)
        if first_meta is None:
            first_meta = resources.read(resource_id, revision, section=base_sec, offset=low, limit=max(1, high - low))
        return {**first_meta, "text": "".join(chunks)}
    chunks = []
    offset = 0
    first_meta = None
    total_chars = 0
    while total_chars < _MAX_SECTION_READ_CHARS:
        res = resources.read(resource_id, revision, section=section, offset=offset, limit=12000)
        if first_meta is None:
            first_meta = res
        piece = res.get("text") or ""
        if not piece:
            break
        chunks.append(piece)
        total_chars += len(piece)
        nxt = res.get("next_offset")
        if nxt is None or int(nxt) <= offset:
            break
        offset = int(nxt)
    if first_meta is None:
        first_meta = resources.read(resource_id, revision, section=section, offset=0, limit=12000)
    return {**first_meta, "text": "".join(chunks)}


def _parse_boundary_utc(raw: str, *, region: str, clock: dict | None = None) -> datetime:
    """Parse a case-insensitive ISO-8601 timestamp or bare YYYY-MM-DD market date using market region timezone into UTC (W3-RQ9-P0-05)."""
    from raqs.clock import parse_iso_utc

    text = str(raw).strip()
    if not text:
        raise Refusal("temporal_leakage_redline", "Boundary timestamp must be non-empty")
    try:
        return parse_iso_utc(text, region=region, clock=clock, date_only_boundary="midnight")
    except ValueError as error:
        raise Refusal("temporal_leakage_redline", f"Invalid boundary timestamp '{text}': {error}") from error


def validate_temporal_policy(
    extraction_mode: str,
    *,
    available_timestamps: list[str] | tuple[str, ...] = (),
    window_start: str | None = None,
    window_end: str | None = None,
    model_knowledge_cutoff: str | None = None,
    region: str = "cn",
    clock: dict | None = None,
) -> dict[str, Any]:
    """Enforce the strict temporal-leakage redline:
    historical backtest windows (including partial overlaps across cutoff) may NEVER use future-weight LLM semantic scoring."""
    if extraction_mode not in ALLOWED_EXTRACTION_MODES:
        raise Refusal("filing_extraction_mode", f"Unsupported extraction_mode '{extraction_mode}'")
    if extraction_mode != "llm_semantic":
        return {
            "extraction_mode": extraction_mode,
            "temporal_leakage_checked": True,
            "llm_semantic_allowed": False,
            "llm_semantic_used": False,
        }
    if not model_knowledge_cutoff:
        raise Refusal(
            "temporal_leakage_redline",
            "LLM semantic scoring requires an explicit timezone-aware model_knowledge_cutoff and is forbidden on historical backtest windows; use deterministic_numeric_table",
        )
    if not window_start:
        raise Refusal(
            "temporal_leakage_redline",
            "LLM semantic scoring requires an explicit window_start to prevent partial-overlap historical leakage; use deterministic_numeric_table",
        )
    if not available_timestamps:
        raise Refusal(
            "temporal_leakage_redline",
            "LLM semantic scoring requires explicit non-empty available_timestamps verified strictly after model_knowledge_cutoff; use deterministic_numeric_table",
        )
    cutoff_utc = timestamp(model_knowledge_cutoff)
    cutoff_dt = datetime.fromisoformat(cutoff_utc)
    start_dt = _parse_boundary_utc(window_start, region=region, clock=clock)
    if start_dt <= cutoff_dt:
        raise Refusal(
            "temporal_leakage_redline",
            f"LLM semantic scoring is forbidden on historical/overlapping window starting {window_start} ({start_dt.isoformat()}) <= model_knowledge_cutoff {cutoff_utc}; use deterministic_numeric_table",
        )
    if window_end is not None:
        end_dt = _parse_boundary_utc(window_end, region=region, clock=clock)
        if end_dt <= cutoff_dt:
            raise Refusal(
                "temporal_leakage_redline",
                f"LLM semantic scoring is forbidden on historical window ending {window_end} ({end_dt.isoformat()}) <= model_knowledge_cutoff {cutoff_utc}; use deterministic_numeric_table",
            )
    for raw_ts in available_timestamps:
        avail_utc = timestamp(raw_ts)
        avail_dt = datetime.fromisoformat(avail_utc)
        if avail_dt <= cutoff_dt:
            raise Refusal(
                "temporal_leakage_redline",
                f"LLM semantic scoring is forbidden for filing available_at={avail_utc} <= model_knowledge_cutoff={cutoff_utc}; historical backtests must use deterministic_numeric_table",
            )
    return {
        "extraction_mode": extraction_mode,
        "temporal_leakage_checked": True,
        "llm_semantic_allowed": True,
        "llm_semantic_used": False,
        "model_knowledge_cutoff": cutoff_utc,
        "window_start_utc": start_dt.isoformat(timespec="microseconds"),
    }


def post_close_rollover(
    announced_at: str,
    trading_dates: list[str] | tuple[str, ...] = (),
    *,
    region: str = "cn",
    clock: dict | None = None,
    require_calendar_cover: bool = False,
) -> dict[str, Any]:
    """Compute PIT `available_at` with mandatory post-close rollover:
    disclosures strictly after market close (or on non-trading days) roll forward to the next
    trading session's pre-open (`09:00` local time) so they cannot leak into the same-day close.

    DF-02: When `require_calendar_cover=True` (default for snapshot ingestion), fails closed with
    `Refusal("calendar_coverage_insufficient")` if `trading_dates` does not cover `local_day` and
    its rollover destination (eliminating holiday rollover leaks such as National Day Oct 1).
    In permissive mode, any weekday-only fallback is explicitly labeled `calendar_fallback="weekday_only_unverified"`."""
    announced_utc = timestamp(announced_at)
    zone_name = (clock or {}).get("timezone") or ("Asia/Shanghai" if region == "cn" else "America/New_York")
    tz = ZoneInfo(zone_name)
    dt_utc = datetime.fromisoformat(announced_utc)
    dt_local = dt_utc.astimezone(tz)
    local_day = dt_local.date().isoformat()
    sorted_days = sorted({str(d)[:10] for d in trading_dates if d})
    cal_covers_local = bool(sorted_days) and (sorted_days[0] <= local_day <= sorted_days[-1])

    if require_calendar_cover and not cal_covers_local:
        cal_span = f"{sorted_days[0]}..{sorted_days[-1]}" if sorted_days else "empty"
        raise Refusal(
            "calendar_coverage_insufficient",
            f"Trading calendar ({cal_span}) does not cover disclosure date {local_day}; extend trading_dates to avoid holiday rollover leakage",
        )

    def _next_day_preopen(after_day: str) -> tuple[str, str, str | None]:
        nxt = next((d for d in sorted_days if d > after_day), None)
        fallback: str | None = None
        if nxt is None:
            if require_calendar_cover:
                cal_span = f"{sorted_days[0]}..{sorted_days[-1]}" if sorted_days else "empty"
                raise Refusal(
                    "calendar_coverage_insufficient",
                    f"Trading calendar ({cal_span}) has no trading session after {after_day} for post-close rollover",
                )
            cand = datetime.fromisoformat(after_day).date() + timedelta(days=1)
            while cand.weekday() >= 5:
                cand += timedelta(days=1)
            nxt = cand.isoformat()
            fallback = "weekday_only_unverified"
        preopen = datetime.combine(datetime.fromisoformat(nxt).date(), time(9, 0), tz).astimezone(timezone.utc)
        return nxt, preopen.isoformat(timespec="microseconds"), fallback

    is_trading_day = (local_day in sorted_days) if cal_covers_local else (dt_local.weekday() < 5)
    day_fallback = None if cal_covers_local else "weekday_only_unverified"
    if not is_trading_day:
        eff_day, avail_utc, nxt_fb = _next_day_preopen(local_day)
        fb = nxt_fb or day_fallback
        return {
            "announced_at": announced_utc,
            "available_at": avail_utc,
            "rolled_over": True,
            "rollover_reason": "non_trading_day_disclosure",
            "effective_trading_day": eff_day,
            **({"calendar_fallback": fb} if fb else {}),
        }

    close_dt = decision_time(local_day, region, boundary="close", clock=clock)
    if dt_utc > close_dt:
        eff_day, avail_utc, nxt_fb = _next_day_preopen(local_day)
        fb = nxt_fb or day_fallback
        return {
            "announced_at": announced_utc,
            "available_at": avail_utc,
            "rolled_over": True,
            "rollover_reason": "post_close_disclosure",
            "effective_trading_day": eff_day,
            **({"calendar_fallback": fb} if fb else {}),
        }
    return {
        "announced_at": announced_utc,
        "available_at": announced_utc,
        "rolled_over": False,
        "rollover_reason": None,
        "effective_trading_day": local_day,
        **({"calendar_fallback": day_fallback} if day_fallback else {}),
    }


def _unit_multiplier(label: str | None) -> tuple[str, float] | None:
    if not label:
        return None
    low = label.strip().lower()
    for token, mult in _UNIT_MULTIPLIERS:
        if low == token:
            norm = token.rstrip("s") if token.endswith("s") else token
            return norm, mult
    return None


def _currency_from_token(token: str | None) -> str | None:
    if not token:
        return None
    low = token.strip().lower()
    if low in {"usd", "us$", "$", "美元"}:
        return "USD"
    if low in {"cny", "rmb", "人民币"}:
        return "CNY"
    return None


def _detect_declared_currency_and_unit(
    text: str,
    *,
    default_currency: str = "CNY",
    allow_header_parens: bool = False,
) -> tuple[str, str, float, bool, bool]:
    """Detect currency & unit strictly from explicit unit/currency declarations (NEVER unrelated body prose)."""
    currency = default_currency
    explicit_cur = False
    unit_label = "元" if currency == "CNY" else "unit"
    unit_mult = 1.0
    explicit_unit = False

    cm = _DECLARED_CURRENCY_RE.search(text)
    if cm:
        parsed_cur = _currency_from_token(cm.group("cur"))
        if parsed_cur:
            currency = parsed_cur
            explicit_cur = True

    um = _DECLARED_UNIT_RE.search(text)
    if um:
        cn_u = um.group("cn_unit")
        en_u = um.group("en_unit")
        en_cur = um.group("en_cur")
        if cn_u:
            resolved = _unit_multiplier(cn_u)
            if resolved:
                unit_label, unit_mult = resolved
                explicit_unit = True
                if not explicit_cur and cn_u in {"亿元", "万元", "千元", "元"}:
                    currency = "CNY"
                    explicit_cur = True
        elif en_u:
            resolved = _unit_multiplier(en_u)
            if resolved:
                unit_label, unit_mult = resolved
                explicit_unit = True
            if en_cur and not explicit_cur:
                parsed_cur = _currency_from_token(en_cur)
                if parsed_cur:
                    currency = parsed_cur
                    explicit_cur = True

    if allow_header_parens and not explicit_unit:
        hm = _HEADER_PAREN_UNIT_RE.search(text)
        if hm:
            resolved = _unit_multiplier(hm.group("unit"))
            if resolved:
                unit_label, unit_mult = resolved
                explicit_unit = True
            if hm.group("cur") and not explicit_cur:
                parsed_cur = _currency_from_token(hm.group("cur"))
                if parsed_cur:
                    currency = parsed_cur
                    explicit_cur = True
            elif not explicit_cur and hm.group("unit") in {"亿元", "万元", "千元", "元"}:
                currency = "CNY"
                explicit_cur = True

    if not explicit_unit:
        unit_label = "元" if currency == "CNY" else "unit"
    return currency, unit_label, unit_mult, explicit_cur, explicit_unit


def _detect_inline_unit_and_currency(
    prefix: str,
    suffix: str,
    *,
    default_currency: str = "CNY",
) -> tuple[str, str, float, bool, bool]:
    """Detect currency/unit directly attached to a matched number (`$8.40 million`, `8.40亿元`, `(2.50)万元`)."""
    currency = default_currency
    explicit_cur = False
    unit_label = "元" if currency == "CNY" else "unit"
    unit_mult = 1.0
    explicit_unit = False

    pm = _INLINE_PREFIX_CURRENCY_RE.search(prefix[-16:])
    if pm:
        parsed_cur = _currency_from_token(pm.group("cur"))
        if parsed_cur:
            currency = parsed_cur
            explicit_cur = True
    sm = _INLINE_SUFFIX_UNIT_RE.match(suffix)
    if sm:
        resolved = _unit_multiplier(sm.group("unit"))
        if resolved:
            unit_label, unit_mult = resolved
            explicit_unit = True
            if not explicit_cur and sm.group("unit") in {"亿元", "万元", "千元", "元"}:
                currency = "CNY"
                explicit_cur = True
    return currency, unit_label, unit_mult, explicit_cur, explicit_unit


def _parse_markdown_tables_with_context(text: str) -> list[dict[str, Any]]:
    """Parse pipe-delimited Markdown tables preserving each row's exact verbatim raw line and preceding caption/unit lines."""
    tables: list[dict[str, Any]] = []
    current_rows: list[tuple[list[str], str]] = []
    current_ctx: list[str] = []
    recent_non_table: list[str] = []

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line.startswith("|") and line.endswith("|") and line.count("|") >= 3:
            cells = [c.strip() for c in line.strip("|").split("|")]
            if all(re.fullmatch(r"[:\-\s]+", c) for c in cells if c):
                continue
            if not current_rows:
                current_ctx = list(recent_non_table[-3:])
            current_rows.append((cells, line))
        else:
            if len(current_rows) >= 2:
                tables.append({"context_lines": current_ctx, "rows": current_rows})
            current_rows = []
            current_ctx = []
            if line:
                recent_non_table.append(line)
    if len(current_rows) >= 2:
        tables.append({"context_lines": current_ctx, "rows": current_rows})
    return tables


def _select_value_column(headers: list[str], report_type: str) -> int:
    """Deterministically choose the reporting-period value column in a financial table."""
    prefer_restated = report_type in {"restatement", "supplement"}
    restated_markers = ("更正后", "重述后", "调整后", "restated", "revised", "as restated")
    current_markers = ("本期", "本报告期", "报告期", "金额", "数值", "current", "amount", "value", "原报", "as reported")
    if prefer_restated:
        for idx, hdr in enumerate(headers[1:], start=1):
            if any(m in hdr.lower() for m in restated_markers):
                return idx
    for idx, hdr in enumerate(headers[1:], start=1):
        if any(m in hdr.lower() for m in current_markers) and not any(m in hdr.lower() for m in ("更正前", "调整前", "prior", "previous")):
            return idx
    return 1 if len(headers) > 1 else 0


def _match_metric_span(label: str) -> tuple[str, bool, int, int] | None:
    low = label.lower()
    for field, aliases, is_per_share in _METRIC_ALIASES:
        for alias in aliases:
            idx = low.find(alias.lower())
            if idx >= 0:
                return field, is_per_share, idx, idx + len(alias)
    return None


def _match_metric(label: str) -> tuple[str, bool] | None:
    hit = _match_metric_span(re.sub(r"\s+", " ", label).strip())
    return (hit[0], hit[1]) if hit is not None else None


def _parse_first_number_with_span(cell: str) -> tuple[float, str, int, int] | None:
    """Parse first number including standard accounting parenthetical negatives `(2.50)` / `（2.50）`."""
    m = _PAREN_OR_NUMBER_RE.search(cell)
    if not m:
        return None
    if m.group("paren") is not None:
        raw = m.group("paren")
        digits = m.group("pnum")
        try:
            val = -abs(float(digits.replace(",", "")))
        except ValueError:
            return None
    else:
        raw = m.group("snum")
        try:
            val = float(raw.replace(",", ""))
        except ValueError:
            return None
    if not math.isfinite(val):
        return None
    return val, raw, m.start(), m.end()


def _parse_first_number(cell: str) -> tuple[float, str] | None:
    hit = _parse_first_number_with_span(cell)
    return (hit[0], hit[1]) if hit is not None else None


def verify_verbatim_citation(
    resources,
    *,
    resource_id: str,
    revision: str,
    section: str,
    raw_value_text: str,
    verbatim_quote: str,
) -> dict[str, Any]:
    """Fail-closed verbatim verification against the full paginated authoritative Resource text/table layer.
    Requires both label context inside `verbatim_quote` (preventing bare-number cross-table forgery) and exact
    presence of `raw_value_text` inside `verbatim_quote` and `verbatim_quote` inside the full section text."""
    read_res = _read_full_section(resources, resource_id, revision, section)
    text = read_res.get("text") or ""
    if (
        not raw_value_text
        or not verbatim_quote
        or raw_value_text not in verbatim_quote
        or not re.search(r"[A-Za-z\u4e00-\u9fff]", verbatim_quote)
        or verbatim_quote not in text
    ):
        raise Refusal(
            "filing_citation_unverified",
            f"Extracted value '{raw_value_text}' or contextual quote not found verbatim in {resource_id}@{revision}:{section}",
        )
    return {
        "evidence_ref": f"{resource_id}@{revision}:{section}",
        "page": read_res["page"],
        "section": section,
        "kind": read_res["kind"],
        "original_sha256": read_res["original_sha256"],
        "verified_verbatim": True,
    }


def extract_filing_from_resource(
    app,
    *,
    resource_id: str,
    instrument: str,
    fiscal_period: str,
    report_type: str,
    revision_id: str,
    announced_at: str,
    effective_at: str,
    revision: str | None = None,
    supersedes: str | None = None,
    trading_dates: list[str] | tuple[str, ...] = (),
    region: str = "cn",
    clock: dict | None = None,
    extraction_mode: str = "deterministic_numeric_table",
    window_start: str | None = None,
    model_knowledge_cutoff: str | None = None,
    lexicon: dict[str, tuple[str, ...]] | None = None,
    resource_bindings: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Deterministically extract structured financial figures & pre-frozen lexicon counts from a
    Library Resource using RAQS's existing PageIndex L1 (`navigation_tree`) + `Hybrid+` search +
    `resources.read` with mandatory verbatim coordinate citations."""
    rollover = post_close_rollover(announced_at, trading_dates, region=region, clock=clock)
    policy = validate_temporal_policy(
        extraction_mode,
        available_timestamps=(rollover["available_at"],),
        window_start=window_start or rollover["available_at"],
        model_knowledge_cutoff=model_knowledge_cutoff,
        region=region,
        clock=clock,
    )
    if report_type not in {"original", "supplement", "restatement"}:
        raise Refusal("filing_report_type", f"Unsupported report_type '{report_type}'")

    desc = app.resources.describe(resource_id, revision)
    rev = desc["revision"]
    if resource_bindings is not None:
        bindings = [
            b for b in resource_bindings
            if isinstance(b, dict) and b.get("resource_id") == resource_id and b.get("revision") == rev
        ]
        if not bindings:
            raise Refusal("resource_grant", f"Resource {resource_id}@{rev} is outside granted bindings")
    else:
        bindings = [{"resource_id": resource_id, "revision": rev, "sections": []}]
    scopes = app.resources._scopes(bindings)
    scope = scopes.get((resource_id, rev))
    if scope is None:
        raise Refusal("resource_grant", f"Resource {resource_id}@{rev} is outside granted bindings")

    # 1) Reuse PageIndex L1 navigation tree + Hybrid+ retrieval (no parallel search tree).
    nav = app.resources.navigation_tree(bindings, resource_ids=[resource_id])
    doc_nav = nav["documents"][0] if nav.get("documents") else {}
    search_hits = app.resources.search(
        "营业收入 归母净利润 净利润 每股收益 业绩预告 revenue net income restated",
        bindings,
        limit=8,
        retrieval=getattr(app, "retrieval", None),
    )

    # Candidate sections strictly bounded by granted _Scope (W3-RQ6-P1-02):
    # PDF tables first (most structured), then Hybrid+-located authorized sections/pages, then remaining authorized sections.
    candidate_sections: list[str] = []
    for tbl in doc_nav.get("tables", []):
        tid = tbl["id"]
        if (scope.unrestricted or tid in scope.allowed_sec_ids) and tid not in candidate_sections:
            candidate_sections.append(tid)
    search_matches = search_hits.get("matches", search_hits.get("hits", []))
    for hit in search_matches:
        sec_id = hit.get("section_id") or hit.get("section")
        if sec_id and (scope.unrestricted or sec_id in scope.allowed_sec_ids) and sec_id not in candidate_sections:
            candidate_sections.append(sec_id)
        pg = hit.get("page")
        if pg is not None:
            sec = f"p{pg}"
            if (scope.unrestricted or sec in scope.allowed_sec_ids) and sec not in candidate_sections:
                candidate_sections.append(sec)
    if scope.unrestricted:
        total_pages = int((desc.get("outline") or {}).get("pages") or 0)
        for pg in range(1, total_pages + 1):
            sec = f"p{pg}"
            if sec not in candidate_sections:
                candidate_sections.append(sec)
    else:
        for sec in (*scope.sections, *sorted(scope.allowed_sec_ids)):
            if sec in scope.allowed_sec_ids and sec not in candidate_sections:
                candidate_sections.append(sec)

    extracted: dict[str, dict[str, Any]] = {}
    all_page_texts: list[str] = []
    first_page_ref = (
        f"{resource_id}@{rev}:{candidate_sections[0]}"
        if candidate_sections
        else (
            f"{resource_id}@{rev}:p{scope.nonempty_ranges[0]['page']}[{scope.nonempty_ranges[0]['start']}:{scope.nonempty_ranges[0]['end']}]"
            if scope.nonempty_ranges
            else f"{resource_id}@{rev}:p1"
        )
    )
    default_cur = "CNY" if region == "cn" else "USD"

    section_payloads: list[tuple[str, str]] = []
    for sec in candidate_sections:
        try:
            read_res = _read_full_section(app.resources, resource_id, rev, sec)
        except Refusal:
            continue
        section_payloads.append((sec, read_res.get("text") or ""))
    if not scope.unrestricted and not section_payloads and scope.nonempty_ranges:
        for sp in scope.nonempty_ranges:
            pg, s, e = int(sp["page"]), int(sp["start"]), int(sp["end"])
            range_sec = f"p{pg}[{s}:{e}]"
            try:
                sliced = _read_full_section(app.resources, resource_id, rev, range_sec).get("text") or ""
            except Refusal:
                continue
            if sliced:
                section_payloads.append((range_sec, sliced))

    for sec, text in section_payloads:
        if sec.startswith("p") or not scope.unrestricted:
            all_page_texts.append(text)

        # Page-level unit/currency strictly from explicit declarations (e.g. `单位：万元`, `Unit: USD million`), NEVER prose.
        doc_cur, doc_unit, doc_mult, _, doc_unit_exp = _detect_declared_currency_and_unit(
            text, default_currency=default_cur, allow_header_parens=False
        )
        tables = _parse_markdown_tables_with_context(text)

        # (a) Structured Markdown tables (from PDF text layer or Markdown filings)
        for t_idx, tbl_obj in enumerate(tables, start=1):
            rows_with_raw: list[tuple[list[str], str]] = tbl_obj["rows"]
            ctx_text = "\n".join(tbl_obj["context_lines"])
            headers = rows_with_raw[0][0]
            val_col = _select_value_column(headers, report_type)

            # Scoped precedence: cell inline > value-column header > table headers > immediate table caption > doc declaration.
            ctx_cur, ctx_unit, ctx_mult, ctx_cur_exp, ctx_unit_exp = _detect_declared_currency_and_unit(
                ctx_text, default_currency=doc_cur, allow_header_parens=True
            )
            tbl_cur = ctx_cur if ctx_cur_exp else doc_cur
            tbl_unit = ctx_unit if ctx_unit_exp else doc_unit
            tbl_mult = ctx_mult if ctx_unit_exp else (doc_mult if doc_unit_exp else 1.0)

            hdr_text = headers[val_col] if val_col < len(headers) else " ".join(headers)
            hdr_cur, hdr_unit, hdr_mult, hdr_cur_exp, hdr_unit_exp = _detect_declared_currency_and_unit(
                hdr_text, default_currency=tbl_cur, allow_header_parens=True
            )
            if not hdr_unit_exp:
                hdr_cur, hdr_unit, hdr_mult, hdr_cur_exp, hdr_unit_exp = _detect_declared_currency_and_unit(
                    " ".join(headers), default_currency=tbl_cur, allow_header_parens=True
                )
            use_cur = hdr_cur if hdr_cur_exp else tbl_cur
            use_unit = hdr_unit if hdr_unit_exp else tbl_unit
            use_mult = hdr_mult if hdr_unit_exp else tbl_mult

            for r_idx, (row, raw_row_line) in enumerate(rows_with_raw[1:], start=1):
                if not row:
                    continue
                matched = _match_metric(row[0])
                if matched is None:
                    continue
                field, is_per_share = matched
                if field in extracted:
                    continue
                cell = row[val_col] if val_col < len(row) else (row[1] if len(row) > 1 else "")
                parsed = _parse_first_number_with_span(cell)
                if parsed is None:
                    continue
                num, raw_text, n_start, n_end = parsed
                cell_cur, cell_unit, cell_mult, cell_cur_exp, cell_unit_exp = _detect_inline_unit_and_currency(
                    cell[:n_start], cell[n_end:], default_currency=use_cur
                )
                eff_cur = cell_cur if cell_cur_exp else use_cur
                eff_mult = 1.0 if is_per_share else (cell_mult if cell_unit_exp else use_mult)
                eff_unit = (
                    ("元/股" if eff_cur == "CNY" else "USD/share")
                    if is_per_share
                    else (cell_unit if cell_unit_exp else use_unit)
                )
                # Always cite the full verbatim Markdown row (label + value) — NEVER bare cell!
                verified = verify_verbatim_citation(
                    app.resources,
                    resource_id=resource_id,
                    revision=rev,
                    section=sec,
                    raw_value_text=raw_text,
                    verbatim_quote=raw_row_line,
                )
                extracted[field] = {
                    "field": field,
                    "value": round(num * eff_mult, 6),
                    "raw_number": num,
                    "raw_value_text": raw_text,
                    "currency": eff_cur,
                    "unit": eff_unit,
                    "unit_multiplier": eff_mult,
                    "citation": verified["evidence_ref"],
                    "page": verified["page"],
                    "section": sec,
                    "table_index": t_idx,
                    "row_index": r_idx,
                    "col_index": val_col,
                    "verbatim_quote": raw_row_line,
                    "original_sha256": verified["original_sha256"],
                }

        # (b) Deterministic key-value lines when a metric wasn't in a Markdown table
        # Strictly parse numeric value AFTER the matched metric label + delimiter (never leading years like `2025年...`).
        for line in text.splitlines():
            clean_line = line.strip()
            if not clean_line or clean_line.startswith("|"):
                continue
            matched_span = _match_metric_span(clean_line)
            if matched_span is not None:
                field, is_per_share, _, m_end = matched_span
                if field not in extracted:
                    rhs = clean_line[m_end:]
                    delim = _KV_DELIMITER_RE.match(rhs)
                    if delim is not None:
                        val_region = rhs[delim.end() :]
                        parsed = _parse_first_number_with_span(val_region)
                        if parsed is not None:
                            num, raw_text, n_start, n_end = parsed
                            line_cur, line_unit, line_mult, line_cur_exp, line_unit_exp = _detect_inline_unit_and_currency(
                                val_region[:n_start], val_region[n_end:], default_currency=doc_cur
                            )
                            eff_cur = line_cur if line_cur_exp else doc_cur
                            eff_mult = 1.0 if is_per_share else (line_mult if line_unit_exp else (doc_mult if doc_unit_exp else 1.0))
                            eff_unit = (
                                ("元/股" if eff_cur == "CNY" else "USD/share")
                                if is_per_share
                                else (line_unit if line_unit_exp else doc_unit)
                            )
                            verified = verify_verbatim_citation(
                                app.resources,
                                resource_id=resource_id,
                                revision=rev,
                                section=sec,
                                raw_value_text=raw_text,
                                verbatim_quote=clean_line,
                            )
                            extracted[field] = {
                                "field": field,
                                "value": round(num * eff_mult, 6),
                                "raw_number": num,
                                "raw_value_text": raw_text,
                                "currency": eff_cur,
                                "unit": eff_unit,
                                "unit_multiplier": eff_mult,
                                "citation": verified["evidence_ref"],
                                "page": verified["page"],
                                "section": sec,
                                "verbatim_quote": clean_line,
                                "original_sha256": verified["original_sha256"],
                            }
            # (c) Guidance / earnings pre-announcement range (`forecast_low` .. `forecast_high`)
            fm = _FORECAST_RANGE_RE.search(clean_line)
            if fm and "filing_forecast_mid" not in extracted:
                low_raw, low_u, high_raw, high_u = fm.group(1), fm.group(2), fm.group(3), fm.group(4)
                p_low = _parse_first_number(low_raw)
                p_high = _parse_first_number(high_raw)
                if p_low is not None and p_high is not None:
                    resolved_u = _unit_multiplier(high_u or low_u)
                    u_label = resolved_u[0] if resolved_u else doc_unit
                    u_mult = resolved_u[1] if resolved_u else (doc_mult if doc_unit_exp else 1.0)
                    low_v = p_low[0] * u_mult
                    high_v = p_high[0] * u_mult
                    mid_v = 0.5 * (low_v + high_v)
                    verified = verify_verbatim_citation(
                        app.resources,
                        resource_id=resource_id,
                        revision=rev,
                        section=sec,
                        raw_value_text=high_raw,
                        verbatim_quote=fm.group(0),
                    )
                    for fname, fval, fnum, fraw in (
                        ("filing_forecast_low", low_v, p_low[0], low_raw),
                        ("filing_forecast_high", high_v, p_high[0], high_raw),
                        ("filing_forecast_mid", mid_v, 0.5 * (p_low[0] + p_high[0]), high_raw),
                    ):
                        extracted[fname] = {
                            "field": fname,
                            "value": round(fval, 6),
                            "raw_number": fnum,
                            "raw_value_text": fraw,
                            "currency": doc_cur,
                            "unit": u_label,
                            "unit_multiplier": u_mult,
                            "citation": verified["evidence_ref"],
                            "page": verified["page"],
                            "section": sec,
                            "verbatim_quote": fm.group(0),
                            "original_sha256": verified["original_sha256"],
                        }

    # (d) Pre-frozen deterministic dictionary count (ZERO LLM)
    active_lex = lexicon if lexicon is not None else DEFAULT_FROZEN_LEXICON
    lex_sha = hashlib.sha256(canonical(active_lex).encode("utf-8")).hexdigest()
    joined_text = "\n".join(all_page_texts).lower()
    pos_hits = sum(joined_text.count(tok.lower()) for tok in active_lex.get("positive", ()))
    neg_hits = sum(joined_text.count(tok.lower()) for tok in active_lex.get("negative", ()))
    unc_hits = sum(joined_text.count(tok.lower()) for tok in active_lex.get("uncertainty", ()))
    total_hits = pos_hits + neg_hits + unc_hits
    lex_score = float(pos_hits - neg_hits) / float(max(1, total_hits))

    return {
        "resource_id": resource_id,
        "revision": rev,
        "instrument": instrument,
        "fiscal_period": fiscal_period,
        "report_type": report_type,
        "revision_id": revision_id,
        "supersedes": supersedes,
        "effective_at": timestamp(effective_at),
        "announced_at": rollover["announced_at"],
        "available_at": rollover["available_at"],
        "rolled_over": rollover["rolled_over"],
        "rollover_reason": rollover["rollover_reason"],
        "effective_trading_day": rollover["effective_trading_day"],
        "policy": policy,
        "navigation_nodes": len(doc_nav.get("nodes", [])),
        "navigation_tables": len(doc_nav.get("tables", [])),
        "search_hit_count": len(search_matches),
        "metrics": extracted,
        "lexicon": {
            "lexicon_sha256": lex_sha,
            "positive_hits": pos_hits,
            "negative_hits": neg_hits,
            "uncertainty_hits": unc_hits,
            "lexicon_score": round(lex_score, 6),
            "citation": first_page_ref,
        },
    }


def _fiscal_period_key(fp: str) -> tuple[str, int, int] | None:
    """Parse canonical fiscal period tags (`2024Q1`, `2024H1`, `2024FY`, `2024`) into comparable (kind, year, subperiod)."""
    text = str(fp or "").strip().upper()
    m_q = re.fullmatch(r"(\d{4})Q([1-4])", text)
    if m_q:
        return ("Q", int(m_q.group(1)), int(m_q.group(2)))
    m_h = re.fullmatch(r"(\d{4})H([1-2])", text)
    if m_h:
        return ("H", int(m_h.group(1)), int(m_h.group(2)))
    m_fy = re.fullmatch(r"(\d{4})(?:FY)?", text)
    if m_fy:
        return ("FY", int(m_fy.group(1)), 1)
    return None


def build_filing_pit_attributes(
    extractions: list[dict[str, Any]],
    *,
    base_attributes: pd.DataFrame | None = None,
    base_attributes_source: dict[str, Any] | None = None,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Convert verified deterministic filing extractions into bitemporal PIT attributes
    with causal revision-delta & comparable-period growth factors, validated via `normalize_attributes`."""
    from raqs.universe import _compare_same_period_versions

    # DF-04: Order strictly by unified visibility instant `max(effective_at, available_at)` + supersedes depth
    # so a restatement that is disclosed earlier than a later quarter but not yet effective (`effective_at > Q2.vis`)
    # can NEVER pre-clobber the earlier period denominator before it actually becomes visible!
    rev_parents: dict[tuple[str, str], dict[str, str | None]] = {}
    for ext in extractions:
        rev_parents.setdefault((ext["instrument"], ext["fiscal_period"]), {})[ext["revision_id"]] = ext.get("supersedes")

    def _sup_depth(ext: dict[str, Any]) -> int:
        pmap = rev_parents.get((ext["instrument"], ext["fiscal_period"]), {})
        depth = 0
        seen: set[str] = {ext["revision_id"]}
        cur = ext.get("supersedes")
        while cur and cur not in seen and cur in pmap:
            depth += 1
            seen.add(cur)
            cur = pmap.get(cur)
        return depth

    def _vis_ts(ext: dict[str, Any]) -> str:
        eff_t = timestamp(ext["effective_at"])
        avail_t = timestamp(ext["available_at"])
        return eff_t if eff_t >= avail_t else avail_t

    ordered = sorted(
        extractions,
        key=lambda e: (
            e["instrument"],
            _vis_ts(e),
            _sup_depth(e),
            timestamp(e["available_at"]),
            timestamp(e["effective_at"]),
            e["fiscal_period"],
            0 if e["report_type"] == "original" else 1,
            e["revision_id"],
        ),
    )

    # Track prior revisions per (instrument, fiscal_period, field), emitted revision IDs per derived field (for
    # consistent acyclic `supersedes` chains), and period-keyed version records per (instrument, field, period_kind).
    by_period_rev: dict[tuple[str, str, str], dict[str, tuple[str, float]]] = {}
    by_period_ver: dict[tuple[str, str, str], dict[str, dict[str, Any]]] = {}
    emitted_revs: dict[tuple[str, str, str], set[str]] = {}
    known_by_period_kind: dict[tuple[str, str, str], dict[tuple[int, int], dict[str, Any]]] = {}
    rows: list[dict[str, Any]] = []
    filing_fields: set[str] = set()

    def _emit_row(
        *,
        inst: str,
        fp: str,
        field_name: str,
        rtype: str,
        rev_id: str,
        sup: str | None,
        eff_at: str,
        ann_at: str,
        avail_at: str,
        value: float,
        citation: str,
    ) -> None:
        filing_fields.add(field_name)
        seen_revs = emitted_revs.setdefault((inst, fp, field_name), set())
        valid_sup = sup if (sup and sup in seen_revs) else None
        rows.append(
            {
                "instrument": inst,
                "field": field_name,
                "effective_at": eff_at,
                "announced_at": ann_at,
                "available_at": avail_at,
                "value": float(value),
                "fiscal_period": fp,
                "report_type": rtype,
                "revision_id": rev_id,
                **({"supersedes": valid_sup} if valid_sup else {}),
                "disclosure_source": citation,
            }
        )
        seen_revs.add(rev_id)

    for ext in ordered:
        inst = ext["instrument"]
        fp = ext["fiscal_period"]
        rtype = ext["report_type"]
        rev_id = ext["revision_id"]
        sup = ext.get("supersedes")
        eff_at = ext["effective_at"]
        ann_at = ext["announced_at"]
        avail_at = ext["available_at"]
        fp_key = _fiscal_period_key(fp)

        for field, rec in ext["metrics"].items():
            val = float(rec["value"])
            _emit_row(
                inst=inst,
                fp=fp,
                field_name=field,
                rtype=rtype,
                rev_id=rev_id,
                sup=sup,
                eff_at=eff_at,
                ann_at=ann_at,
                avail_at=avail_at,
                value=val,
                citation=rec["citation"],
            )
            # Causal revision delta when a supplement/restatement revises a prior disclosed figure for the SAME fiscal_period.
            pkey = (inst, fp, field)
            prior_map = by_period_rev.setdefault(pkey, {})
            prior_val = None
            if sup and sup in prior_map:
                prior_val = prior_map[sup][1]
            elif rtype in {"supplement", "restatement"} and prior_map:
                prior_val = list(prior_map.values())[-1][1]
            if prior_val is not None and field in {"filing_net_income", "filing_revenue", "filing_eps"}:
                rev_field = f"{field}_revision"
                denom = max(abs(prior_val), 1.0 if field != "filing_eps" else 0.01)
                delta = round((val - prior_val) / denom, 6)
                _emit_row(
                    inst=inst,
                    fp=fp,
                    field_name=rev_field,
                    rtype=rtype,
                    rev_id=rev_id,
                    sup=sup,
                    eff_at=eff_at,
                    ann_at=ann_at,
                    avail_at=avail_at,
                    value=delta,
                    citation=rec["citation"],
                )
            elif field in {"filing_net_income", "filing_revenue", "filing_eps"} and rtype == "original":
                # Emit 0.0 baseline revision at original disclosure so revision factor & supersedes chains stay consistent.
                _emit_row(
                    inst=inst,
                    fp=fp,
                    field_name=f"{field}_revision",
                    rtype=rtype,
                    rev_id=rev_id,
                    sup=sup,
                    eff_at=eff_at,
                    ann_at=ann_at,
                    avail_at=avail_at,
                    value=0.0,
                    citation=rec["citation"],
                )
            prior_map[rev_id] = (avail_at, val)

            # Causal sequential growth strictly against the immediately preceding comparable fiscal period (`Q` vs `Q`,
            # `H` vs `H`, `FY` vs `FY`); late or not-yet-effective restatements NEVER clobber prior/newer periods (DF-04).
            cur_ver_rec = {
                "instrument": inst,
                "field": field,
                "fiscal_period": fp,
                "report_type": rtype,
                "revision_id": rev_id,
                **({"supersedes": sup} if sup else {}),
                "effective_at": timestamp(eff_at),
                "available_at": timestamp(avail_at),
                "value": val,
            }
            ver_map = by_period_ver.setdefault(pkey, {})
            ver_map[rev_id] = cur_ver_rec
            if field in {"filing_net_income", "filing_revenue"} and fp_key is not None:
                p_kind, p_year, p_sub = fp_key
                period_map = known_by_period_kind.setdefault((inst, field, p_kind), {})
                cur_period = (p_year, p_sub)
                earlier_periods = [k for k in period_map if k < cur_period]
                if earlier_periods:
                    prev_period = max(earlier_periods)
                    prev_v = float(period_map[prev_period]["value"])
                    g = round((val - prev_v) / max(abs(prev_v), 1.0), 6)
                    _emit_row(
                        inst=inst,
                        fp=fp,
                        field_name=f"{field}_growth",
                        rtype=rtype,
                        rev_id=rev_id,
                        sup=sup,
                        eff_at=eff_at,
                        ann_at=ann_at,
                        avail_at=avail_at,
                        value=g,
                        citation=rec["citation"],
                    )
                existing_ver = period_map.get(cur_period)
                if existing_ver is None or _compare_same_period_versions(existing_ver, cur_ver_rec, ver_map) > 0:
                    period_map[cur_period] = cur_ver_rec

        # Deterministic pre-frozen lexicon score
        lex = ext.get("lexicon")
        if lex is not None:
            _emit_row(
                inst=inst,
                fp=fp,
                field_name="filing_lexicon_score",
                rtype=rtype,
                rev_id=rev_id,
                sup=sup,
                eff_at=eff_at,
                ann_at=ann_at,
                avail_at=avail_at,
                value=float(lex["lexicon_score"]),
                citation=lex["citation"],
            )

    filing_df = pd.DataFrame(rows)
    if base_attributes is not None and len(base_attributes):
        combined = pd.concat([base_attributes.copy(), filing_df], ignore_index=True)
    else:
        combined = filing_df

    # Validate bitemporal contracts, acyclic supersedes chains, and timezone-aware timestamps via RAQS core!
    normalize_attributes(combined)

    src = dict(
        base_attributes_source
        or {
            "name": "library-filing-deterministic",
            "kind": "public",
            "provider": "library_filing_deterministic",
        }
    )
    provenance = dict(src.get("field_provenance") or {})
    for fld in sorted(filing_fields):
        provenance[fld] = {
            "pit_grade": "pit_verified",
            "source": "library_filing_deterministic",
            "extraction_mode": "deterministic_numeric_table",
            "sampling_cadence": "as_announced",
            "notes": "Deterministic table/numeric extraction verified verbatim against Library resource citations with post-close rollover",
        }
    src["field_provenance"] = provenance
    src["filing_pipeline"] = {
        "extraction_mode": "deterministic_numeric_table",
        "llm_semantic_used": False,
        "lexicon_sha256": DEFAULT_LEXICON_SHA256,
        "extractions_count": len(extractions),
    }
    return combined, src


def _shuffle_extractions_negative_control(
    extractions: list[dict[str, Any]],
    *,
    trading_dates: list[str] | tuple[str, ...],
    region: str = "cn",
    seed: int = 20261227,
) -> list[dict[str, Any]]:
    """Construct a strict negative control by permuting ticker assignment AND shifting/permuting
    disclosure dates across filings while keeping all extracted numbers untouched."""
    rng = np.random.default_rng(seed)
    instruments = sorted({e["instrument"] for e in extractions})
    if len(instruments) < 2:
        raise Refusal("negative_control_universe", "Shuffled-ticker negative control needs at least 2 instruments")
    # Derangement of instruments so NO filing maps to its true ticker!
    perm = list(instruments)
    for _ in range(32):
        rng.shuffle(perm)
        if all(a != b for a, b in zip(instruments, perm)):
            break
    if any(a == b for a, b in zip(instruments, perm)):
        perm = instruments[1:] + instruments[:1]
    ticker_map = dict(zip(instruments, perm))

    # Also randomly permute disclosure dates across the trading calendar (preserving original->restatement ordering per period).
    sorted_days = sorted({str(d)[:10] for d in trading_dates if d})
    by_period_group: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for ext in extractions:
        by_period_group.setdefault((ext["instrument"], ext["fiscal_period"]), []).append(ext)

    shuffled: list[dict[str, Any]] = []
    mid_days = sorted_days[max(1, len(sorted_days) // 6) : max(2, int(len(sorted_days) * 0.75))] if len(sorted_days) >= 10 else sorted_days
    for (orig_inst, fp), group in sorted(by_period_group.items()):
        group_sorted = sorted(group, key=lambda e: (e["available_at"], e["revision_id"]))
        new_inst = ticker_map[orig_inst]
        base_idx = int(rng.integers(0, max(1, len(mid_days) - len(group_sorted)))) if mid_days else 0
        for step, ext in enumerate(group_sorted):
            copy = {**ext, "instrument": new_inst}
            if mid_days:
                day = mid_days[min(len(mid_days) - 1, base_idx + step)]
                tz_suffix = "+08:00" if region == "cn" else "-05:00"
                new_ann = f"{day}T10:30:00{tz_suffix}"
                roll = post_close_rollover(new_ann, sorted_days, region=region)
                copy["announced_at"] = roll["announced_at"]
                copy["available_at"] = roll["available_at"]
                copy["effective_at"] = timestamp(f"{day}T00:00:00{tz_suffix}")
            shuffled.append(copy)
    return shuffled


def _incremental_ic_controlling_baseline(
    base_receipt: dict[str, Any],
    test_receipt: dict[str, Any],
    *,
    store=None,
    base_artifact_id: str | None = None,
    test_artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
) -> dict[str, Any]:
    """Compute cross-sectional incremental IC of `test` signal orthogonalized against `baseline` signal
    on the exact same dates & instruments (OLS residualization per date, then Pearson IC)."""
    from raqs.panel_sidecar import load_panel_frame

    cols = ["date", "instrument", "signal", "label"]
    df_base, _ = load_panel_frame(
        base_receipt.get("factors") or {},
        store=store,
        artifact_id=base_artifact_id,
        task_id=task_id,
        acceptance=acceptance,
        columns=cols,
    )
    df_test, _ = load_panel_frame(
        test_receipt.get("factors") or {},
        store=store,
        artifact_id=test_artifact_id,
        task_id=task_id,
        acceptance=acceptance,
        columns=cols,
    )
    if df_base.empty or df_test.empty:
        return {"mean_incremental_ic": None, "ic_ir": None, "observations": 0}
    b_ok = df_base.loc[df_base["signal"].notna() & df_base["label"].notna(), cols]
    t_ok = df_test.loc[df_test["signal"].notna() & df_test["label"].notna(), cols]
    if b_ok.empty or t_ok.empty:
        return {"mean_incremental_ic": None, "ic_ir": None, "observations": 0}
    merged = b_ok.merge(t_ok, on=["date", "instrument"], suffixes=("_base", "_test"), how="inner")
    if merged.empty:
        return {"mean_incremental_ic": None, "ic_ir": None, "observations": 0}
    merged = merged.sort_values("date", kind="mergesort")
    dates_arr = merged["date"].tolist()
    xb_all = merged["signal_base"].to_numpy(dtype=np.float64)
    xt_all = merged["signal_test"].to_numpy(dtype=np.float64)
    y_all = merged["label_base"].to_numpy(dtype=np.float64)

    ics: list[float] = []
    n_m = len(dates_arr)
    idx = 0
    while idx < n_m:
        day = dates_arr[idx]
        end_idx = idx + 1
        while end_idx < n_m and dates_arr[end_idx] == day:
            end_idx += 1
        if end_idx - idx >= 4:
            x_base = xb_all[idx:end_idx]
            x_test = xt_all[idx:end_idx]
            y = y_all[idx:end_idx]
            if np.std(x_test) > 1e-12 and np.std(y) > 1e-12:
                if np.std(x_base) > 1e-12:
                    X = np.column_stack([np.ones(len(x_base)), x_base])
                    coef, *_ = np.linalg.lstsq(X, x_test, rcond=None)
                    resid = x_test - X @ coef
                else:
                    resid = x_test - np.mean(x_test)
                if np.std(resid) > 1e-12:
                    corr = float(np.corrcoef(resid, y)[0, 1])
                    if math.isfinite(corr):
                        ics.append(corr)
        idx = end_idx
    if not ics:
        return {"mean_incremental_ic": None, "ic_ir": None, "observations": 0}
    arr_ic = np.asarray(ics, dtype=float)
    mean_ic = float(arr_ic.mean())
    std_ic = float(arr_ic.std(ddof=1)) if len(arr_ic) > 1 else 0.0
    return {
        "mean_incremental_ic": round(mean_ic, 6),
        "ic_ir": round(mean_ic / std_ic, 6) if std_ic > 1e-12 else None,
        "observations": int(len(arr_ic)),
    }


def _daily_returns_from_receipt(receipt: dict[str, Any]) -> np.ndarray:
    prev = float(receipt["protocol"]["initial_cash"])
    out = []
    for row in receipt.get("daily", []):
        acct = float(row["account"])
        out.append(acct / prev - 1.0)
        prev = acct
    return np.asarray(out, dtype=float)


def _marginal_ir(base_receipt: dict[str, Any], test_receipt: dict[str, Any], annualization: float = 252.0) -> float | None:
    r_b = _daily_returns_from_receipt(base_receipt)
    r_t = _daily_returns_from_receipt(test_receipt)
    n = min(len(r_b), len(r_t))
    if n < 5:
        return None
    diff = r_t[:n] - r_b[:n]
    std = float(diff.std(ddof=1))
    if std <= 1e-12:
        return None
    return round(float(diff.mean() / std * math.sqrt(annualization)), 6)


def run_filing_alpha_three_arm_study(
    app,
    *,
    base_frame: pd.DataFrame,
    base_source: dict[str, Any],
    base_attributes: pd.DataFrame,
    base_attributes_source: dict[str, Any],
    filing_extractions: list[dict[str, Any]],
    protocol: Protocol,
    baseline_expression: str = "$close/Ref($close,5)-1",
    filing_expression: str = "($close/Ref($close,5)-1) + 0.5 * $filing_net_income_revision",
    top_k: int = 3,
    rebalance_every: int = 5,
    cost_multipliers: tuple[float, ...] = (1.0, 1.5, 2.0),
    seed: int = 20261227,
) -> dict[str, Any]:
    """Run strict 3-arm incremental verification inside ONE shared exposure family & trial_ledger:
      Arm 1: pure structured price/volume baseline
      Arm 2: structured + deterministic PIT filing numeric/revision factor
      Arm 3: shuffled-timestamp / shuffled-ticker negative control (must show zero spurious Alpha!)
    """
    from raqs.backtest import run_cost_and_delay_stress

    # Enforce temporal-leakage redline across all extractions before touching market data.
    for ext in filing_extractions:
        validate_temporal_policy(
            (ext.get("policy") or {}).get("extraction_mode", "deterministic_numeric_table"),
            available_timestamps=(ext["available_at"],),
            window_start=protocol.search_start,
            window_end=protocol.accept_end,
            region=protocol.region,
        )

    # Register base dataset first; derive Arm 2 & Arm 3 from it so ALL 3 arms share ONE exposure family_id in trial_ledger!
    base_meta = app.datasets.register(
        base_frame,
        base_source,
        attributes=base_attributes,
        attributes_source=base_attributes_source,
    )
    base_id = base_meta["id"]
    family_id = app.datasets.exposure_family_id(base_id)

    arm2_attrs, arm2_src = build_filing_pit_attributes(
        filing_extractions,
        base_attributes=base_attributes,
        base_attributes_source=base_attributes_source,
    )
    arm2_meta = app.datasets.register(
        base_frame,
        {**base_source, "derived": {"from": base_id, "field": "filing_pit", "description": "Arm 2 deterministic PIT filing attributes"}},
        attributes=arm2_attrs,
        attributes_source=arm2_src,
    )

    shuffled_exts = _shuffle_extractions_negative_control(
        filing_extractions,
        trading_dates=base_meta["dates"],
        region=protocol.region,
        seed=seed,
    )
    arm3_attrs, arm3_src = build_filing_pit_attributes(
        shuffled_exts,
        base_attributes=base_attributes,
        base_attributes_source=base_attributes_source,
    )
    arm3_meta = app.datasets.register(
        base_frame,
        {**base_source, "derived": {"from": base_id, "field": "filing_shuffled_ctrl", "description": "Arm 3 shuffled-timestamp/ticker negative control"}},
        attributes=arm3_attrs,
        attributes_source=arm3_src,
    )

    arm_specs = (
        ("baseline_structured", base_meta["id"], Candidate(name="Arm1-StructuredBaseline", expression=baseline_expression, top_k=top_k, rebalance_every=rebalance_every)),
        ("structured_plus_filing_pit", arm2_meta["id"], Candidate(name="Arm2-StructuredPlusFilingPIT", expression=filing_expression, top_k=top_k, rebalance_every=rebalance_every)),
        ("negative_control_shuffled", arm3_meta["id"], Candidate(name="Arm3-NegativeControlShuffled", expression=filing_expression, top_k=top_k, rebalance_every=rebalance_every)),
    )

    arm_results: dict[str, dict[str, Any]] = {}
    receipts: dict[str, dict[str, Any]] = {}
    for arm_name, ds_id, cand in arm_specs:
        req = TaskRequest(objective=f"Filing Alpha 3-arm ({arm_name})", dataset=ds_id, protocol=protocol, auto_fields=[])
        sid = app.studies.create(req.model_dump(mode="json"), {"engine": "filing_alpha"})["study_id"]
        app.studies.begin(sid, {"engine": "filing_alpha"})
        finished_ok = False
        try:
            run_res = app.engine.run(sid, ds_id, protocol, cand, split="search")
            receipt = app.store.artifact(run_res["artifact_id"], task_id=sid)
            receipts[arm_name] = receipt
            stress = run_cost_and_delay_stress(
                app.engine,
                sid,
                ds_id,
                protocol,
                cand,
                multipliers=cost_multipliers,
                delay_bars=(0,),
                split="search",
            )
            m = receipt["metrics"]
            arm_results[arm_name] = {
                "study_id": sid,
                "dataset_id": ds_id,
                "run_id": run_res["run_id"],
                "artifact_id": run_res["artifact_id"],
                "net_return": round(float(m["net_return"]), 6),
                "gross_return": round(float(m["gross_return"]), 6),
                "sharpe": round(float(m["sharpe"]), 6) if m.get("sharpe") is not None else None,
                "max_drawdown": round(float(m["max_drawdown"]), 6),
                "turnover": round(float(m["turnover"]), 6),
                "mean_ic": round(float(m["ic"]), 6) if m.get("ic") is not None else None,
                "cost_stress": [
                    {
                        "label": s["label"],
                        "net_return": round(float(s["net_return"]), 6),
                        "sharpe": round(float(s["sharpe"]), 6) if s.get("sharpe") is not None else None,
                        "numeric_checks_passed": s["numeric_checks_passed"],
                    }
                    for s in stress["scenarios"]
                ],
            }
            app.studies.finish(
                sid,
                f"Filing Alpha 3-arm ({arm_name}) completed.",
                [run_res["artifact_id"]],
                [],
                candidate_run=run_res["run_id"],
            )
            finished_ok = True
        finally:
            if not finished_ok:
                app.studies.stop(sid, "failed", f"Filing Alpha 3-arm ({arm_name}) aborted")

    inc_arm2 = _incremental_ic_controlling_baseline(
        receipts["baseline_structured"],
        receipts["structured_plus_filing_pit"],
        store=app.store,
        base_artifact_id=arm_results["baseline_structured"]["artifact_id"],
        test_artifact_id=arm_results["structured_plus_filing_pit"]["artifact_id"],
    )
    inc_arm3 = _incremental_ic_controlling_baseline(
        receipts["baseline_structured"],
        receipts["negative_control_shuffled"],
        store=app.store,
        base_artifact_id=arm_results["baseline_structured"]["artifact_id"],
        test_artifact_id=arm_results["negative_control_shuffled"]["artifact_id"],
    )
    arm_results["structured_plus_filing_pit"]["incremental_vs_baseline"] = {
        **inc_arm2,
        "marginal_ir": _marginal_ir(receipts["baseline_structured"], receipts["structured_plus_filing_pit"], protocol.performance.annualization),
        "net_return_delta": round(arm_results["structured_plus_filing_pit"]["net_return"] - arm_results["baseline_structured"]["net_return"], 6),
    }
    arm_results["negative_control_shuffled"]["incremental_vs_baseline"] = {
        **inc_arm3,
        "marginal_ir": _marginal_ir(receipts["baseline_structured"], receipts["negative_control_shuffled"], protocol.performance.annualization),
        "net_return_delta": round(arm_results["negative_control_shuffled"]["net_return"] - arm_results["baseline_structured"]["net_return"], 6),
    }

    ledger = app.studies.trial_ledger(family_id=family_id, split="search")
    return {
        "schema_version": "filing-alpha-3arm-v1",
        "family_id": family_id,
        "temporal_leakage_policy": "deterministic_numeric_table_only_zero_llm",
        "trial_ledger_summary": {
            "family_id": family_id,
            "total_raw": ledger["total_raw"],
            "unique_candidates": ledger["unique_candidates"],
            "by_status": ledger["by_status"],
        },
        "arms": arm_results,
    }
