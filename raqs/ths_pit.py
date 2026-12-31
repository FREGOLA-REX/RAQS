"""Tonghuashun Direct REST PIT normalization, multi-source coexistence, fail-closed endpoint
contract enforcement, and content-addressed resumable fetch staging.

Design invariants:
- Single authoritative PIT policy table (`THS_ENDPOINT_PIT_POLICY`) grounded in live probe
  `ths-endpoint-contract-v1.json`:
  - 4 endpoints are strictly Fail-Closed (`pit_eligible=False`) for historical backtests:
    1. `/api/a-share/valuations/snapshot` (`current_only`, `descriptive_only=True`)
    2. `/api/a-share/financials/indicators` (`unverified`, lacks disclosure timestamp)
    3. `/api/a-share-index/constituents/ths-stock-list` (`current_only`, `descriptive_only=True`)
    4. `/api/fund/portfolio/stock-history` (`unverified`, lacks `publish_date_ms` & exchange suffix)
  - `/mcp/news` is unmounted (`HTTP 405`) and disabled fail-closed.
- THS 3-statement disclosures carry restated comparative figures (`report_date_ms` often 12-15m
  after `period_end_ms`); every row is anchored strictly at `effective_at = {period_end}T15:00:00+08:00`
  and `available_at = post_close_rollover(report_date_ms)` as `report_type="restatement"`,
  NEVER backdated to `period_end_ms` or overwriting BaoStock's original `pubDate`.
- THS trailing-1y `event_pulse` tables (Dragon-Tiger List & Limit-Up/Down/Break pools) align the
  100x scale discrepancy (LHB ratios are already decimal; limit-pool `price_change_ratio_pct` is
  percent and normalized via `/ 100.0` to decimal), roll over post-close to the next trading day
  pre-open, and emit explicit next-trading-day `0.0` resets so `universe.select()` NEVER carries
  a single-day pulse forward across quiet sessions.
- Resumable staging (`FetchStagingCache`) stores atomic SHA-256-verified JSON fragments under
  `cache/fetch_staging/<spec_sha256>/` and enforces `SEC-01 = 0` (zero API key persistence).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import uuid
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any

import pandas as pd

from raqs.contracts import Refusal, canonical, digest
from raqs.filing_alpha import post_close_rollover
from raqs.fundamentals import fiscal_period_end_date, normalize_instrument_code
from raqs.universe import timestamp

FORMULA_VERSION_THS_STATEMENTS = "ths.statements.restatement.v1"
FORMULA_VERSION_THS_EVENT_PULSE = "ths.event_pulse.v1"
FORMULA_VERSION_THS_FUND_HOLDINGS = "ths.fund_holdings.v1"

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_NON_ASHARE_SUFFIX_RE = re.compile(r"^[A-Za-z0-9_-]+\.(HK|US|N|O|OQ|NY|SG|JP|UK|TW|OF|BJ)$", re.IGNORECASE)
_FORBIDDEN_SECRET_KEYS = frozenset({"api_key", "apikey", "x-api-key", "x_api_key", "authorization", "secret", "token"})

_LHB_PULSE_FIELDS: tuple[str, ...] = (
    "lhb_flag",
    "lhb_change",
    "lhb_net_value",
    "lhb_net_rate",
    "lhb_org_net_value",
    "lhb_org_net_rate",
    "lhb_hot_money_net_value",
)
_LIMIT_POOL_FIELDS_BY_KIND: dict[str, tuple[str, ...]] = {
    "up": ("limit_up_flag", "limit_up_return", "lu_seal_money", "lu_max_seal_money", "lu_continue_days", "lu_open_times"),
    "down": ("limit_down_flag", "limit_down_return"),
    "break": ("limit_break_flag", "limit_break_return"),
}

# Authoritative PIT eligibility table for Tonghuashun REST/MCP endpoints (ths-endpoint-contract-v1.json).
THS_ENDPOINT_PIT_POLICY: dict[str, dict[str, Any]] = {
    "/api/a-share/prices/historical": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 10,
    },
    "/api/a-share/corporate-actions/adjustment-factors": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
    },
    "/api/a-share/financials/income-statements": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 10,
        "statement_role": "restatement",
    },
    "/api/a-share/financials/balance-sheets": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 10,
        "statement_role": "restatement",
    },
    "/api/a-share/financials/cash-flow-statements": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 10,
        "statement_role": "restatement",
    },
    "/api/a-share/special-data/dragon-tiger-list": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "rolling_1y",
        "carry_semantics": "event_pulse",
    },
    "/api/a-share/special-data/limit-up-pool": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "rolling_1y",
        "carry_semantics": "event_pulse",
    },
    "/api/a-share/special-data/limit-down-pool": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "rolling_1y",
        "carry_semantics": "event_pulse",
    },
    "/api/a-share/special-data/limit-break-pool": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "rolling_1y",
        "carry_semantics": "event_pulse",
    },
    "/api/a-share-index/prices/historical": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 10,
    },
    "/api/fund/market/historical": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
        "max_span_years": 5,
    },
    "/api/fund/performance/nav": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "multi_decade",
    },
    "/api/fund/portfolio/holdings": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "horizon": "forward_only_latest_quarter",
    },
    "/api/meta/tickers/search": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
    },
    "/api/meta/tickers/list": {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
    },
    # --- 4 STRICTLY FAIL-CLOSED NON-PIT ENDPOINTS ---
    "/api/a-share/valuations/snapshot": {
        "pit_grade": "current_only",
        "pit_eligible": False,
        "descriptive_only": True,
        "reason": "Current point-in-time snapshot only; no historical date parameter",
    },
    "/api/a-share/financials/indicators": {
        "pit_grade": "unverified",
        "pit_eligible": False,
        "reason": "Omits explicit disclosure timestamp (report_date_ms / pubDate)",
    },
    "/api/a-share-index/constituents/ths-stock-list": {
        "pit_grade": "current_only",
        "pit_eligible": False,
        "descriptive_only": True,
        "reason": "Current index/board constituents only; lacks historical in_date/out_date",
    },
    "/api/fund/portfolio/stock-history": {
        "pit_grade": "unverified",
        "pit_eligible": False,
        "reason": "Omits publish_date_ms and strips exchange suffixes from thscode",
    },
    # --- UNAVAILABLE SERVER ENDPOINT ---
    "/mcp/news": {
        "pit_grade": "unverified",
        "pit_eligible": False,
        "status": "UNAVAILABLE_ON_SERVER",
        "reason": "Unmounted on Tonghuashun server (HTTP 405); disabled fail-closed",
    },
}

FAIL_CLOSED_THS_ENDPOINTS: frozenset[str] = frozenset(
    ep for ep, meta in THS_ENDPOINT_PIT_POLICY.items() if meta.get("pit_eligible") is not True
)


def assert_ths_endpoint_pit_eligible(endpoint: str) -> dict[str, Any]:
    """Fail-closed gate verifying a Tonghuashun endpoint is PIT-eligible for historical research/backtests."""
    policy = THS_ENDPOINT_PIT_POLICY.get(endpoint)
    if policy is None:
        raise Refusal(
            "pit_field_ineligible",
            f"Unknown Tonghuashun endpoint '{endpoint}' cannot enter historical PIT datasets",
        )
    if policy.get("pit_eligible") is not True:
        raise Refusal(
            "pit_field_ineligible",
            f"Tonghuashun endpoint '{endpoint}' is non-PIT (pit_grade={policy.get('pit_grade')}, "
            f"pit_eligible=False): {policy.get('reason', 'blocked from historical backtests')}",
        )
    return dict(policy)


def _ths_meta(
    unit: str,
    currency: str = "none",
    *,
    missing_policy: str = "nan_allowed_no_ffill",
    formula_version: str = FORMULA_VERSION_THS_STATEMENTS,
    carry_semantics: str = "state",
    provider_field: str | None = None,
    statement_role: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "unit": unit,
        "currency": currency,
        "missing_policy": missing_policy,
        "formula_version": formula_version,
        "source": "tonghuashun",
        "carry_semantics": carry_semantics,
    }
    if provider_field is not None:
        out["provider_field_names"] = [provider_field]
    if statement_role is not None:
        out["statement_role"] = statement_role
    return out


# THS-only & shared restated 3-statement field metadata (Codex #1 four-tuple).
THS_STATEMENT_FIELD_PROVENANCE: dict[str, dict[str, Any]] = {
    # Shared canonical fields (coexist with BaoStock original as report_type="restatement" at report_date_ms)
    "net_profit": _ths_meta("CNY_yuan", "CNY", provider_field="net_profit", statement_role="restatement"),
    "mb_revenue": _ths_meta("CNY_yuan", "CNY", provider_field="operating_income", statement_role="restatement"),
    "ocf": _ths_meta("CNY_yuan", "CNY", provider_field="act_cash_flow_net", statement_role="restatement"),
    "book_equity": _ths_meta("CNY_yuan", "CNY", provider_field="holder_equity_total", statement_role="restatement"),
    "total_assets": _ths_meta("CNY_yuan", "CNY", provider_field="assets_total", statement_role="restatement"),
    # THS-only incremental statement fields (exact CNY_yuan / CNY_per_share)
    "rd_expense": _ths_meta("CNY_yuan", "CNY", provider_field="research_and_development_expenses", statement_role="restatement"),
    "operating_costs_ths": _ths_meta("CNY_yuan", "CNY", provider_field="operating_costs", statement_role="restatement"),
    "operating_profit_ths": _ths_meta("CNY_yuan", "CNY", provider_field="operating_profit", statement_role="restatement"),
    "interest_expense_ths": _ths_meta("CNY_yuan", "CNY", provider_field="interest_expenses", statement_role="restatement"),
    "parent_net_profit_ths": _ths_meta("CNY_yuan", "CNY", provider_field="parent_holder_net_profit", statement_role="restatement"),
    "basic_eps_ths": _ths_meta("CNY_per_share", "CNY", provider_field="basic_eps", statement_role="restatement"),
    "cash_and_equivalents": _ths_meta("CNY_yuan", "CNY", provider_field="cash", statement_role="restatement"),
    "accounts_receivable": _ths_meta("CNY_yuan", "CNY", provider_field="accounts_receivable", statement_role="restatement"),
    "total_current_assets_ths": _ths_meta("CNY_yuan", "CNY", provider_field="total_current_assets", statement_role="restatement"),
    "total_debt_ths": _ths_meta("CNY_yuan", "CNY", provider_field="total_debt", statement_role="restatement"),
    "capex": _ths_meta("CNY_yuan", "CNY", provider_field="pay_fixed_assets_etc_cash", statement_role="restatement"),
    "dividends_paid_cash_ths": _ths_meta("CNY_yuan", "CNY", provider_field="pay_dividends_profits_interest_cash", statement_role="restatement"),
    "investing_cash_flow_ths": _ths_meta("CNY_yuan", "CNY", provider_field="invest_cash_flow_net", statement_role="restatement"),
    "financing_cash_flow_ths": _ths_meta("CNY_yuan", "CNY", provider_field="financing_cash_flow_net", statement_role="restatement"),
}

_THS_SHARED_CANONICAL_FIELDS: frozenset[str] = frozenset(
    {"net_profit", "mb_revenue", "ocf", "book_equity", "total_assets"}
)

_THS_INCOME_MAP: tuple[tuple[str, str], ...] = (
    ("operating_income", "mb_revenue"),
    ("operating_costs", "operating_costs_ths"),
    ("research_and_development_expenses", "rd_expense"),
    ("operating_profit", "operating_profit_ths"),
    ("interest_expenses", "interest_expense_ths"),
    ("net_profit", "net_profit"),
    ("parent_holder_net_profit", "parent_net_profit_ths"),
    ("basic_eps", "basic_eps_ths"),
)
_THS_BALANCE_MAP: tuple[tuple[str, str], ...] = (
    ("assets_total", "total_assets"),
    ("total_current_assets", "total_current_assets_ths"),
    ("cash", "cash_and_equivalents"),
    ("accounts_receivable", "accounts_receivable"),
    ("total_debt", "total_debt_ths"),
    ("holder_equity_total", "book_equity"),
)
_THS_CASHFLOW_MAP: tuple[tuple[str, str], ...] = (
    ("act_cash_flow_net", "ocf"),
    ("invest_cash_flow_net", "investing_cash_flow_ths"),
    ("financing_cash_flow_net", "financing_cash_flow_ths"),
    ("pay_dividends_profits_interest_cash", "dividends_paid_cash_ths"),
    ("pay_fixed_assets_etc_cash", "capex"),
)

# Event-pulse provenance (LHB & limit pools): strictly `carry_semantics="event_pulse"` with explicit next-day 0.0 reset.
THS_EVENT_PULSE_PROVENANCE: dict[str, dict[str, Any]] = {
    "lhb_flag": _ths_meta(
        "indicator",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
    ),
    "lhb_change": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="change",
    ),
    "lhb_net_value": _ths_meta(
        "CNY_yuan",
        "CNY",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="net_value",
    ),
    "lhb_net_rate": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="net_rate",
    ),
    "lhb_org_net_value": _ths_meta(
        "CNY_yuan",
        "CNY",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="org_net_value",
    ),
    "lhb_org_net_rate": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="org_net_rate",
    ),
    "lhb_hot_money_net_value": _ths_meta(
        "CNY_yuan",
        "CNY",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="hot_money_net_value",
    ),
    "limit_up_flag": _ths_meta(
        "indicator",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
    ),
    "limit_down_flag": _ths_meta(
        "indicator",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
    ),
    "limit_break_flag": _ths_meta(
        "indicator",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
    ),
    "limit_up_return": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="price_change_ratio_pct",
    ),
    "limit_down_return": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="price_change_ratio_pct",
    ),
    "limit_break_return": _ths_meta(
        "decimal",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="price_change_ratio_pct",
    ),
    "lu_seal_money": _ths_meta(
        "CNY_yuan",
        "CNY",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="seal_money",
    ),
    "lu_max_seal_money": _ths_meta(
        "CNY_yuan",
        "CNY",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="max_seal_money",
    ),
    "lu_continue_days": _ths_meta(
        "count",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="continue_day_cnt",
    ),
    "lu_open_times": _ths_meta(
        "count",
        missing_policy="explicit_next_day_zero_reset",
        formula_version=FORMULA_VERSION_THS_EVENT_PULSE,
        carry_semantics="event_pulse",
        provider_field="open_times",
    ),
}

THS_FUND_HOLDINGS_PROVENANCE: dict[str, dict[str, Any]] = {
    "fund_hold_ratio": _ths_meta(
        "decimal",
        formula_version=FORMULA_VERSION_THS_FUND_HOLDINGS,
        provider_field="hold_ratio",
    ),
    "fund_position_capital": _ths_meta(
        "CNY_yuan",
        "CNY",
        formula_version=FORMULA_VERSION_THS_FUND_HOLDINGS,
        provider_field="position_capital",
    ),
    "fund_position_shares": _ths_meta(
        "shares",
        formula_version=FORMULA_VERSION_THS_FUND_HOLDINGS,
        provider_field="position_count",
    ),
    "fund_holder_count": _ths_meta(
        "count",
        formula_version=FORMULA_VERSION_THS_FUND_HOLDINGS,
    ),
}


def _safe_float(raw: Any) -> float | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        return val if math.isfinite(val) else None
    text = str(raw).strip()
    if not text or text.lower() in {"nan", "none", "null", "inf", "-inf", "+inf", "n/a", "--"}:
        return None
    try:
        val = float(text)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _ms_to_shanghai_day(raw_ms: Any) -> str | None:
    if raw_ms is None or isinstance(raw_ms, bool):
        return None
    if isinstance(raw_ms, str):
        s = raw_ms.strip()
        if _ISO_DATE_RE.match(s[:10]):
            return s[:10]
    val = _safe_float(raw_ms)
    if val is None or val <= 0:
        return None
    try:
        return pd.Timestamp(int(val), unit="ms", tz="UTC").tz_convert("Asia/Shanghai").strftime("%Y-%m-%d")
    except (ValueError, OverflowError):
        return None


def _parse_ths_fiscal_period(row: Mapping[str, Any], period_end_day: str | None) -> str | None:
    fy = row.get("fiscal_year")
    fp = str(row.get("fiscal_period") or "").strip().upper()
    if fy is not None and fp in {"Q1", "Q2", "Q3", "Q4"}:
        try:
            return f"{int(fy):04d}{fp}"
        except (TypeError, ValueError):
            pass
    if period_end_day and _ISO_DATE_RE.match(period_end_day):
        md_map = {"03-31": "Q1", "06-30": "Q2", "09-30": "Q3", "12-31": "Q4"}
        q = md_map.get(period_end_day[5:])
        if q:
            return f"{period_end_day[:4]}{q}"
    return None


def _scrub_secret_str(text: str, secret_values: tuple[str, ...]) -> str:
    out = text
    for sec in secret_values:
        if sec and sec in out:
            out = out.replace(sec, "[REDACTED]")
    return out


def _sanitize_staging_obj(obj: Any, secret_values: tuple[str, ...] = ()) -> Any:
    """Recursively strip forbidden credential keys AND exact secret values from arbitrary string fields (SEC-01 = 0)."""
    if isinstance(obj, str):
        return _scrub_secret_str(obj, secret_values) if secret_values else obj
    if isinstance(obj, Mapping):
        cleaned: dict[str, Any] = {}
        for k, v in obj.items():
            if str(k).strip().lower() in _FORBIDDEN_SECRET_KEYS:
                continue
            safe_k = _scrub_secret_str(str(k), secret_values) if secret_values else str(k)
            cleaned[safe_k] = _sanitize_staging_obj(v, secret_values)
        return cleaned
    if isinstance(obj, (list, tuple)):
        return [_sanitize_staging_obj(item, secret_values) for item in obj]
    return obj


class FetchStagingCache:
    """Content-addressed, atomic, resumable fetch staging cache under `<root>/cache/fetch_staging/<spec_sha256>/`.

    Enforces `SEC-01 = 0`: never accepts or persists API keys or credentials (strips both forbidden key names
    and exact `secret_values` anywhere in nested strings/payloads). Every staged fragment is written atomically
    with an accompanying SHA-256 checksum and verified fail-closed on read.
    """

    def __init__(
        self,
        root: Path,
        spec: Mapping[str, Any],
        *,
        secret_values: Iterable[str] | None = None,
    ) -> None:
        self._secret_values: tuple[str, ...] = tuple(
            s for s in (str(x) for x in (secret_values or ()) if x is not None) if len(s) >= 4
        )
        safe_spec = _sanitize_staging_obj(dict(spec), self._secret_values)
        self.spec = safe_spec
        self.spec_sha256 = digest(safe_spec)
        self.dir = Path(root) / "cache" / "fetch_staging" / self.spec_sha256[:24]
        self.dir.mkdir(parents=True, exist_ok=True)
        meta_path = self.dir / "spec.json"
        if not meta_path.exists():
            spec_text = _scrub_secret_str(canonical(safe_spec), self._secret_values)
            self._atomic_write_bytes(meta_path, spec_text.encode("utf-8"))
        self.hits = 0
        self.writes = 0

    def __repr__(self) -> str:
        return f"FetchStagingCache({self.dir})"

    @staticmethod
    def _atomic_write_bytes(path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
        with tmp.open("xb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)

    def _entry_paths(self, domain: str, unit_key: str) -> tuple[Path, Path]:
        safe_dom = re.sub(r"[^a-zA-Z0-9_.-]+", "_", str(domain))
        key_hash = hashlib.sha256(f"{domain}:{unit_key}".encode()).hexdigest()[:24]
        sub = self.dir / safe_dom
        return sub / f"{key_hash}.json", sub / f"{key_hash}.sha256"

    def load(self, domain: str, unit_key: str) -> Any | None:
        """Load and SHA-256 verify a staged fragment; returns None on miss or corrupt entry."""
        data_p, sha_p = self._entry_paths(domain, unit_key)
        if not (data_p.is_file() and not data_p.is_symlink() and sha_p.is_file() and not sha_p.is_symlink()):
            return None
        try:
            expected = sha_p.read_text(encoding="utf-8").strip()
            raw = data_p.read_bytes()
            if len(expected) != 64 or hashlib.sha256(raw).hexdigest() != expected:
                return None
            parsed = json.loads(raw.decode("utf-8"))
            self.hits += 1
            return parsed.get("payload")
        except (OSError, ValueError, TypeError):
            return None

    def save(self, domain: str, unit_key: str, payload: Any, *, allow_empty: bool = False) -> str:
        """Atomically persist a sanitized JSON fragment + SHA-256 sidecar (zero secret values on disk).

        Refuses empty payloads (`None`, `""`, `[]`, `{}`) unless `allow_empty=True` so transient upstream
        outages never poison resumable staging shards (pit-engine-guard).
        """
        if not allow_empty and (
            payload is None
            or (isinstance(payload, (str, bytes, list, dict, tuple, set)) and len(payload) == 0)
        ):
            raise Refusal(
                "staging_empty_payload",
                f"Refusing to cache empty staging payload for {domain}:{unit_key} (pass allow_empty=True to persist explicitly)",
            )
        data_p, sha_p = self._entry_paths(domain, unit_key)
        envelope = {
            "domain": _scrub_secret_str(str(domain), self._secret_values),
            "unit_key": _scrub_secret_str(str(unit_key), self._secret_values),
            "payload": _sanitize_staging_obj(payload, self._secret_values),
        }
        text = _scrub_secret_str(canonical(envelope), self._secret_values)
        raw = text.encode("utf-8")
        sha = hashlib.sha256(raw).hexdigest()
        self._atomic_write_bytes(data_p, raw)
        self._atomic_write_bytes(sha_p, sha.encode("utf-8"))
        self.writes += 1
        return sha

    def summary(self) -> dict[str, Any]:
        return {
            "spec_sha256": self.spec_sha256,
            "staging_dir": str(self.dir),
            "cache_hits": self.hits,
            "cache_writes": self.writes,
        }


def normalize_ths_statements(
    statements_by_kind: Mapping[str, Iterable[Mapping[str, Any]]],
    *,
    trading_dates: Sequence[str],
    baostock_base_records: Sequence[Mapping[str, Any]] | None = None,
    require_calendar_cover: bool = True,
    snapshot_end: str | None = None,
    cross_check_tolerance: float = 0.02,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, Any], dict[str, int]]:
    """Normalize THS 3 statements (`income`, `balance`, `cash_flow`) into strict PIT bitemporal records.

    Invariants:
    - Anchors EVERY record strictly at `effective_at = {period_end}T15:00:00+08:00` and
      `available_at = post_close_rollover(report_date_ms)` as `report_type="restatement"`.
    - NEVER backdates THS comparative restated numbers to `period_end_ms` or overwrites BaoStock's
      original `pubDate` version.
    - When `baostock_base_records` is supplied, links `supersedes` cleanly onto BaoStock's formal
      revision for shared canonical fields (`net_profit`, `mb_revenue`, `ocf`, `book_equity`,
      `total_assets`) and computes a structured `cross_check` summary without mutating BaoStock.
    """
    notes: dict[str, int] = {
        "ths_dropped_invalid_code": 0,
        "ths_dropped_missing_timestamp": 0,
        "ths_dropped_report_before_period_end": 0,
        "ths_dropped_post_snapshot_end": 0,
        "dropped_post_window_rollover": 0,
        "ths_dropped_nonfinite_values": 0,
    }
    snap_end_day = str(snapshot_end)[:10] if snapshot_end is not None else None
    cal_sorted = sorted({str(d)[:10] for d in trading_dates if _ISO_DATE_RE.match(str(d)[:10])})
    max_cal_day = cal_sorted[-1] if cal_sorted else None

    # Index BaoStock formal original/restatement records (falling back to express only when no formal exists).
    bs_index: dict[tuple[str, str, str], dict[str, Any]] = {}
    bs_express_fallback: dict[tuple[str, str, str], dict[str, Any]] = {}
    for rec in baostock_base_records or ():
        rtype = rec.get("report_type")
        inst = str(rec.get("instrument") or "")
        fld = str(rec.get("field") or "")
        fp = str(rec.get("fiscal_period") or "")
        if not (inst and fld in _THS_SHARED_CANONICAL_FIELDS and fp):
            continue
        key = (inst, fld, fp)
        if rtype in ("original", "restatement"):
            cur = bs_index.get(key)
            if cur is None or str(rec.get("available_at") or "") > str(cur.get("available_at") or ""):
                bs_index[key] = dict(rec)
        elif rtype == "express":
            cur = bs_express_fallback.get(key)
            if cur is None or str(rec.get("available_at") or "") > str(cur.get("available_at") or ""):
                bs_express_fallback[key] = dict(rec)
    for key, exp_rec in bs_express_fallback.items():
        if key not in bs_index:
            bs_index[key] = exp_rec

    kind_maps = {
        "income": _THS_INCOME_MAP,
        "balance": _THS_BALANCE_MAP,
        "cash_flow": _THS_CASHFLOW_MAP,
    }

    # Deduplicate by `(inst, field, fp, report_day)` before emitting so repeated chunks stay idempotent.
    staged: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    for kind, field_map in kind_maps.items():
        for raw_row in statements_by_kind.get(kind) or ():
            if not isinstance(raw_row, Mapping):
                continue
            inst = normalize_instrument_code(raw_row.get("thscode") or raw_row.get("instrument") or raw_row.get("code"))
            if not inst:
                notes["ths_dropped_invalid_code"] += 1
                continue
            period_end_day = _ms_to_shanghai_day(raw_row.get("period_end_ms"))
            report_day = _ms_to_shanghai_day(raw_row.get("report_date_ms"))
            fp = _parse_ths_fiscal_period(raw_row, period_end_day)
            if not period_end_day or not report_day or not fp:
                notes["ths_dropped_missing_timestamp"] += 1
                continue
            if report_day < period_end_day:
                notes["ths_dropped_report_before_period_end"] += 1
                continue
            if snap_end_day is not None and report_day > snap_end_day:
                notes["ths_dropped_post_snapshot_end"] += 1
                continue
            # R2-P1-04: Live `end=today` boundary where post-close rollover falls strictly after `snapshot_end`.
            # Strictly preserves DF-02 fail-closed check for every `report_day < snapshot_end`.
            if snap_end_day is not None and report_day >= snap_end_day and (max_cal_day is None or max_cal_day <= report_day):
                notes["dropped_post_window_rollover"] += 1
                continue
            ann_iso = f"{report_day}T18:00:00+08:00"
            rolled = post_close_rollover(
                ann_iso,
                trading_dates,
                region="cn",
                require_calendar_cover=require_calendar_cover,
            )
            avail_ts = timestamp(rolled["available_at"])
            eff_ts = timestamp(f"{fiscal_period_end_date(fp)}T15:00:00+08:00")
            ann_ts = timestamp(rolled["announced_at"])
            for src_col, dst_field in field_map:
                if src_col not in raw_row or raw_row[src_col] is None:
                    continue
                val = _safe_float(raw_row[src_col])
                if val is None:
                    notes["ths_dropped_nonfinite_values"] += 1
                    continue
                staged[(inst, dst_field, fp, report_day)] = {
                    "instrument": inst,
                    "field": dst_field,
                    "value": val,
                    "effective_at": eff_ts,
                    "available_at": avail_ts,
                    "announced_at": ann_ts,
                    "fiscal_period": fp,
                    "report_type": "restatement",
                    "revision_id": f"ths_restated_{fp}_{report_day}",
                    "disclosure_source": "tonghuashun",
                }

    # Build monotonic supersedes chains per `(inst, field, fp)` & compute BaoStock vs THS cross-check.
    grouped: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for rec in staged.values():
        grouped.setdefault((rec["instrument"], rec["field"], rec["fiscal_period"]), []).append(rec)

    records: list[dict[str, Any]] = []
    compared = 0
    agreeing = 0
    disagreements: list[dict[str, Any]] = []

    for (inst, fld, fp), versions in sorted(grouped.items()):
        versions.sort(key=lambda r: (r["available_at"], r["revision_id"]))
        bs_rec = bs_index.get((inst, fld, fp))
        prev_rev: str | None = None
        min_avail: str | None = None

        if bs_rec is not None:
            bs_val = _safe_float(bs_rec.get("value"))
            bs_avail = timestamp(bs_rec["available_at"]) if bs_rec.get("available_at") else ""
            bs_rev = bs_rec.get("revision_id")
            prev_rev = str(bs_rev) if bs_rev else None
            min_avail = bs_avail or None
            # Compare latest THS value against BaoStock original for cross-check visibility.
            ths_latest = versions[-1]
            if bs_val is not None:
                compared += 1
                denom = max(abs(bs_val), 1e-9)
                rel_diff = abs(float(ths_latest["value"]) - bs_val) / denom
                if rel_diff <= cross_check_tolerance:
                    agreeing += 1
                else:
                    disagreements.append(
                        {
                            "instrument": inst,
                            "field": fld,
                            "fiscal_period": fp,
                            "baostock_value": bs_val,
                            "ths_value": float(ths_latest["value"]),
                            "rel_diff": float(rel_diff),
                            "baostock_available_at": bs_avail,
                            "ths_available_at": ths_latest["available_at"],
                        }
                    )

        for rec in versions:
            item = dict(rec)
            # Never emit a THS restatement earlier than BaoStock's original availability for the same field/period.
            if min_avail is not None and item["available_at"] < min_avail:
                item["available_at"] = min_avail
            if bs_rec is not None and item["available_at"] == min_avail:
                # If same timestamp and numerically identical to BaoStock original, skip redundant duplicate.
                bs_val = _safe_float(bs_rec.get("value"))
                if bs_val is not None and abs(float(item["value"]) - bs_val) <= 1e-9 * max(abs(bs_val), 1.0):
                    continue
                if prev_rev is None:
                    notes["ths_skipped_unlinked_same_ts"] = notes.get("ths_skipped_unlinked_same_ts", 0) + 1
                    continue
            if prev_rev is not None:
                item["supersedes"] = prev_rev
            prev_rev = item["revision_id"]
            records.append(item)

    emitted_fields = {r["field"] for r in records}
    prov = {
        fld: dict(THS_STATEMENT_FIELD_PROVENANCE[fld])
        for fld in sorted(emitted_fields & THS_STATEMENT_FIELD_PROVENANCE.keys())
    }
    cross_check = {
        "against": "BaoStock original formal disclosures",
        "pairs_compared": compared,
        "agreement": (agreeing / compared) if compared else None,
        "tolerance": cross_check_tolerance,
        "disagreements": disagreements[:20],
        "disagreement_count": len(disagreements),
    }
    return records, prov, cross_check, {k: v for k, v in notes.items() if v > 0}


def normalize_ths_event_pulses(
    lhb_by_day: Mapping[str, Mapping[str, Any]] | None,
    limit_pools_by_day: Mapping[str, Mapping[str, Sequence[Mapping[str, Any]]]] | None,
    *,
    trading_dates: Sequence[str],
    universe: Iterable[str] | None = None,
    require_calendar_cover: bool = True,
    horizon_clamped_days: int = 0,
    snapshot_end: str | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], dict[str, int]]:
    """Normalize trailing-1y THS LHB & Limit-Up/Down/Break pools into `carry_semantics="event_pulse"` records.

    Invariants:
    - Unit alignment: LHB `change`/`net_rate`/`org_net_rate` are ALREADY decimal fractions (kept as-is);
      limit-pool `price_change_ratio_pct` is percent and divided by `100.0` to decimal.
    - Post-close disclosure rollover: every trade-date `d` event is stamped `announced_at = {d}T18:00:00+08:00`
      and rolled via `post_close_rollover` to the next trading session pre-open (`d_eff T09:00:00+08:00`),
      so zero same-day close lookahead can occur. For live `end=today` where `d >= snapshot_end` and calendar
      has no trading session after `d`, gracefully skips and counts `dropped_post_window_rollover`
      while keeping `require_calendar_cover=True` strictly fail-closed for all `d < snapshot_end`.
    - Cross-sectional baseline symmetry: on the first rolled effective day of each
      active event domain (`first_lhb_eff_day`, `first_pool_eff_day`), emits explicit `0.0` baseline records at
      `09:00+08:00` for all silent instruments in `universe`, keeping pre-coverage history honestly `NaN` while
      eliminating day-1 cross-sectional `zscore`/`rank` collapse and `Sum(..., N)` selection bias.
    - Explicit next-day `0.0` reset: for every `(instrument, field)` emitted on effective trading day `d_eff`,
      if the next trading day `d_next` in `trading_dates` has no new event rolled onto `d_next`, an explicit
      `value = 0.0` record is emitted at `d_next T09:00:00+08:00`, guaranteeing `universe.select()` NEVER
      carries a single-day LHB/limit pulse across subsequent quiet trading days.
    """
    notes: dict[str, int] = {}
    if horizon_clamped_days > 0:
        notes["ths_event_horizon_clamped_days"] = int(horizon_clamped_days)

    cal = sorted({str(d)[:10] for d in trading_dates if _ISO_DATE_RE.match(str(d)[:10])})
    cal_pos = {d: idx for idx, d in enumerate(cal)}
    max_cal_day = cal[-1] if cal else None
    snap_end_day = str(snapshot_end)[:10] if snapshot_end is not None else None
    allowed_universe = sorted({c for c in (normalize_instrument_code(x) for x in (universe or ())) if c}) if universe is not None else None
    allowed_universe_set = set(allowed_universe) if allowed_universe is not None else None

    # Map `(inst, field, eff_day)` -> `(value, avail_ts, ann_ts)` (deduplicated per day).
    pulse_values: dict[tuple[str, str, str], tuple[float, str, str]] = {}

    def _put_pulse(inst: str, field: str, val: float | None, eff_day: str, avail_ts: str, ann_ts: str) -> None:
        if val is None or not math.isfinite(val):
            return
        pulse_values[(inst, field, eff_day)] = (float(val), avail_ts, ann_ts)

    def _roll_day(trade_day: str) -> tuple[str, str, str] | None:
        day_s = str(trade_day)[:10]
        if not _ISO_DATE_RE.match(day_s):
            return None
        if snap_end_day is not None and day_s > snap_end_day:
            notes["ths_dropped_post_snapshot_end"] = notes.get("ths_dropped_post_snapshot_end", 0) + 1
            return None
        if snap_end_day is not None and day_s >= snap_end_day and (max_cal_day is None or max_cal_day <= day_s):
            notes["dropped_post_window_rollover"] = notes.get("dropped_post_window_rollover", 0) + 1
            return None
        ann_iso = f"{day_s}T18:00:00+08:00"
        rolled = post_close_rollover(
            ann_iso,
            cal,
            region="cn",
            require_calendar_cover=require_calendar_cover,
        )
        avail_ts = timestamp(rolled["available_at"])
        eff_day = pd.Timestamp(avail_ts).tz_convert("Asia/Shanghai").strftime("%Y-%m-%d")
        return eff_day, avail_ts, timestamp(rolled["announced_at"])

    # 1. Dragon-Tiger List (LHB): ratios are ALREADY decimal fractions!
    lhb_eff_days: list[str] = []
    for raw_day, payload in sorted((lhb_by_day or {}).items()):
        if not isinstance(payload, Mapping):
            continue
        trade_day = str(payload.get("trade_date") or raw_day)[:10]
        rolled = _roll_day(trade_day)
        if rolled is None:
            continue
        eff_day, avail_ts, ann_ts = rolled
        lhb_eff_days.append(eff_day)
        items = payload.get("stock_items") or payload.get("item") or payload.get("items") or []
        # Deduplicate multi-reason rows per stock on the same day, preferring range_days == 1 then largest abs(net_value).
        best_by_inst: dict[str, Mapping[str, Any]] = {}
        for row in items:
            if not isinstance(row, Mapping):
                continue
            inst = normalize_instrument_code(row.get("thscode") or row.get("instrument") or row.get("code"))
            if not inst or (allowed_universe_set is not None and inst not in allowed_universe_set):
                continue
            prev = best_by_inst.get(inst)
            if prev is None:
                best_by_inst[inst] = row
            else:
                prev_is_1d = int(_safe_float(prev.get("range_days")) or 99) == 1
                cur_is_1d = int(_safe_float(row.get("range_days")) or 99) == 1
                if (cur_is_1d and not prev_is_1d) or (
                    cur_is_1d == prev_is_1d
                    and abs(_safe_float(row.get("net_value")) or 0.0) > abs(_safe_float(prev.get("net_value")) or 0.0)
                ):
                    best_by_inst[inst] = row

        for inst, row in best_by_inst.items():
            _put_pulse(inst, "lhb_flag", 1.0, eff_day, avail_ts, ann_ts)
            _put_pulse(inst, "lhb_change", _safe_float(row.get("change")), eff_day, avail_ts, ann_ts)
            _put_pulse(inst, "lhb_net_value", _safe_float(row.get("net_value")), eff_day, avail_ts, ann_ts)
            _put_pulse(inst, "lhb_net_rate", _safe_float(row.get("net_rate")), eff_day, avail_ts, ann_ts)
            _put_pulse(inst, "lhb_org_net_value", _safe_float(row.get("org_net_value")), eff_day, avail_ts, ann_ts)
            _put_pulse(inst, "lhb_org_net_rate", _safe_float(row.get("org_net_rate")), eff_day, avail_ts, ann_ts)
            _put_pulse(
                inst,
                "lhb_hot_money_net_value",
                _safe_float(row.get("hot_money_net_value")),
                eff_day,
                avail_ts,
                ann_ts,
            )

    # 2. Limit-Up / Limit-Down / Limit-Break pools: price_change_ratio_pct is PERCENT -> / 100.0 to decimal!
    pool_specs = (
        ("up", "limit_up_flag", "limit_up_return"),
        ("down", "limit_down_flag", "limit_down_return"),
        ("break", "limit_break_flag", "limit_break_return"),
    )
    pool_eff_days: list[str] = []
    active_pool_kinds: set[str] = set()
    for raw_day, pools in sorted((limit_pools_by_day or {}).items()):
        if not isinstance(pools, Mapping):
            continue
        rolled = _roll_day(raw_day)
        if rolled is None:
            continue
        eff_day, avail_ts, ann_ts = rolled
        pool_eff_days.append(eff_day)
        for kind, flag_field, ret_field in pool_specs:
            if kind in pools:
                active_pool_kinds.add(kind)
            rows = pools.get(kind) or []
            for row in rows:
                if not isinstance(row, Mapping):
                    continue
                inst = normalize_instrument_code(row.get("thscode") or row.get("instrument") or row.get("code"))
                if not inst or (allowed_universe_set is not None and inst not in allowed_universe_set):
                    continue
                _put_pulse(inst, flag_field, 1.0, eff_day, avail_ts, ann_ts)
                pct_val = _safe_float(row.get("price_change_ratio_pct"))
                if pct_val is not None:
                    # Critical 100x scale normalization: percent -> decimal fraction!
                    _put_pulse(inst, ret_field, pct_val / 100.0, eff_day, avail_ts, ann_ts)
                if kind == "up":
                    _put_pulse(inst, "lu_seal_money", _safe_float(row.get("seal_money")), eff_day, avail_ts, ann_ts)
                    _put_pulse(inst, "lu_max_seal_money", _safe_float(row.get("max_seal_money")), eff_day, avail_ts, ann_ts)
                    _put_pulse(inst, "lu_continue_days", _safe_float(row.get("continue_day_cnt")), eff_day, avail_ts, ann_ts)
                    _put_pulse(inst, "lu_open_times", _safe_float(row.get("open_times")), eff_day, avail_ts, ann_ts)

    # 3. Emit event records + explicit next-trading-day `0.0` reset records + symmetric universe baseline `0.0`
    #    on the first rolled effective day of each active domain.
    by_pair: dict[tuple[str, str], dict[str, tuple[float, str, str]]] = {}
    for (inst, field, eff_day), tup in pulse_values.items():
        by_pair.setdefault((inst, field), {})[eff_day] = tup

    emitted_baseline_keys: set[tuple[str, str, str]] = set()
    records: list[dict[str, Any]] = []

    if allowed_universe:
        if lhb_eff_days:
            first_lhb_day = min(lhb_eff_days)
            base_ts = timestamp(f"{first_lhb_day}T09:00:00+08:00")
            for inst in allowed_universe:
                for field in _LHB_PULSE_FIELDS:
                    if (inst, field, first_lhb_day) not in pulse_values:
                        emitted_baseline_keys.add((inst, field, first_lhb_day))
                        records.append(
                            {
                                "instrument": inst,
                                "field": field,
                                "value": 0.0,
                                "effective_at": base_ts,
                                "available_at": base_ts,
                                "disclosure_source": "tonghuashun",
                            }
                        )
        if pool_eff_days and active_pool_kinds:
            first_pool_day = min(pool_eff_days)
            base_ts = timestamp(f"{first_pool_day}T09:00:00+08:00")
            active_pool_fields = [
                fld
                for kind in ("up", "down", "break")
                if kind in active_pool_kinds
                for fld in _LIMIT_POOL_FIELDS_BY_KIND[kind]
            ]
            for inst in allowed_universe:
                for field in active_pool_fields:
                    if (inst, field, first_pool_day) not in pulse_values:
                        emitted_baseline_keys.add((inst, field, first_pool_day))
                        records.append(
                            {
                                "instrument": inst,
                                "field": field,
                                "value": 0.0,
                                "effective_at": base_ts,
                                "available_at": base_ts,
                                "disclosure_source": "tonghuashun",
                            }
                        )

    for (inst, field), day_map in sorted(by_pair.items()):
        for eff_day in sorted(day_map):
            val, avail_ts, ann_ts = day_map[eff_day]
            records.append(
                {
                    "instrument": inst,
                    "field": field,
                    "value": val,
                    "effective_at": avail_ts,
                    "available_at": avail_ts,
                    "announced_at": ann_ts,
                    "disclosure_source": "tonghuashun",
                }
            )
            idx = cal_pos.get(eff_day)
            if idx is not None and idx + 1 < len(cal):
                next_day = cal[idx + 1]
                if next_day not in day_map and (inst, field, next_day) not in emitted_baseline_keys:
                    reset_ts = timestamp(f"{next_day}T09:00:00+08:00")
                    records.append(
                        {
                            "instrument": inst,
                            "field": field,
                            "value": 0.0,
                            "effective_at": reset_ts,
                            "available_at": reset_ts,
                            "disclosure_source": "tonghuashun",
                        }
                    )

    emitted_fields = {r["field"] for r in records}
    prov = {
        fld: dict(THS_EVENT_PULSE_PROVENANCE[fld])
        for fld in sorted(emitted_fields & THS_EVENT_PULSE_PROVENANCE.keys())
    }
    return records, prov, notes


def normalize_ths_fund_holdings_latest(
    holdings: Iterable[Mapping[str, Any]],
    *,
    trading_dates: Sequence[str],
    require_calendar_cover: bool = True,
    snapshot_end: str | None = None,
    quality_notes_out: dict[str, int] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Normalize forward-only `/api/fund/portfolio/holdings` rows into strict causal multi-fund PIT aggregates.

    Invariants:
    - Fails closed (`Refusal("pit_field_ineligible")`) on missing `publish_date_ms`, missing `end_date_ms`,
      `publish_date < end_date`, or bare codes without exchange suffix (such as `stock-history` `'000858'`).
    - Gracefully skips cross-market non-A-share holdings with explicit foreign suffixes (e.g. `00700.HK`, `AAPL.US`)
      without failing the fund's A-share holdings.
    - Aggregates multi-fund holdings causally by `(instrument, fiscal_period)` ordered by `(available_at, pub_day)`:
      `fund_position_capital = sum`, `fund_position_shares = sum`, `fund_hold_ratio = mean` (percent -> decimal),
      `fund_holder_count = count`, linking `supersedes` across disclosure dates within the same report period so
      multiple funds disclosing on the same or staggered dates NEVER collide with `attribute_duplicate`.
    """
    rows = list(holdings)
    if not rows:
        return [], {}
    cal = sorted({str(d)[:10] for d in trading_dates if _ISO_DATE_RE.match(str(d)[:10])})
    max_cal_day = cal[-1] if cal else None
    snap_end_day = str(snapshot_end)[:10] if snapshot_end is not None else None
    notes: dict[str, int] = {}

    # Stage validated observations grouped by `(inst, fp)` -> `(avail_ts, pub_day)` -> list of fund rows.
    grouped_obs: dict[tuple[str, str], dict[tuple[str, str], list[dict[str, Any]]]] = {}
    eff_by_key: dict[tuple[str, str], str] = {}

    for row_idx, row in enumerate(rows):
        if not isinstance(row, Mapping):
            continue
        pub_day = _ms_to_shanghai_day(row.get("publish_date_ms"))
        if not pub_day:
            raise Refusal(
                "pit_field_ineligible",
                "Fund portfolio holdings require explicit publish_date_ms; "
                "/api/fund/portfolio/stock-history lacks disclosure timestamps and is fail-closed",
            )
        end_day = _ms_to_shanghai_day(row.get("end_date_ms"))
        if not end_day:
            raise Refusal("pit_field_ineligible", "Fund portfolio holdings require explicit end_date_ms")
        if pub_day < end_day:
            raise Refusal(
                "pit_field_ineligible",
                f"Fund portfolio holding publish_date ({pub_day}) precedes report end_date ({end_day})",
            )
        raw_code = str(row.get("thscode") or row.get("instrument") or "").strip()
        inst = normalize_instrument_code(raw_code)
        if not inst:
            # Explicit cross-market suffix (e.g. 00700.HK / AAPL.US): skip gracefully without breaking A-share rows.
            if _NON_ASHARE_SUFFIX_RE.fullmatch(raw_code):
                notes["ths_fund_holdings_skipped_non_ashare"] = notes.get("ths_fund_holdings_skipped_non_ashare", 0) + 1
                continue
            raise Refusal(
                "pit_field_ineligible",
                f"Fund portfolio holding lacks exchange-qualified thscode: {row.get('thscode')!r}",
            )
        if snap_end_day is not None and pub_day > snap_end_day:
            notes["ths_dropped_post_snapshot_end"] = notes.get("ths_dropped_post_snapshot_end", 0) + 1
            continue
        if snap_end_day is not None and pub_day >= snap_end_day and (max_cal_day is None or max_cal_day <= pub_day):
            notes["dropped_post_window_rollover"] = notes.get("dropped_post_window_rollover", 0) + 1
            continue

        ann_iso = f"{pub_day}T18:00:00+08:00"
        rolled = post_close_rollover(
            ann_iso,
            cal,
            region="cn",
            require_calendar_cover=require_calendar_cover,
        )
        avail_ts = timestamp(rolled["available_at"])
        ann_ts = timestamp(rolled["announced_at"])
        eff_ts = timestamp(f"{end_day}T15:00:00+08:00")
        fp = _parse_ths_fiscal_period({}, end_day) or end_day
        fund_id = str(
            row.get("fund_code")
            or row.get("fund_thscode")
            or row.get("fund_id")
            or f"__anon_fund_{row_idx}"
        ).strip()
        hold_pct = _safe_float(row.get("hold_ratio"))
        hold_dec = (hold_pct / 100.0) if hold_pct is not None else None
        pos_cap = _safe_float(row.get("position_capital"))
        pos_cnt = _safe_float(row.get("position_count"))

        pair_key = (inst, fp)
        eff_by_key[pair_key] = eff_ts
        grouped_obs.setdefault(pair_key, {}).setdefault((avail_ts, pub_day), []).append(
            {
                "fund_id": fund_id,
                "hold_ratio": hold_dec,
                "position_capital": pos_cap,
                "position_count": pos_cnt,
                "ann_ts": ann_ts,
            }
        )

    records: list[dict[str, Any]] = []
    for (inst, fp), by_batch in sorted(grouped_obs.items()):
        eff_ts = eff_by_key[(inst, fp)]
        active_funds: dict[str, dict[str, float | None]] = {}
        prev_rev: dict[str, str] = {}

        for (avail_ts, pub_day), batch_rows in sorted(by_batch.items()):
            ann_ts = batch_rows[-1]["ann_ts"]
            for obs in batch_rows:
                active_funds[obs["fund_id"]] = {
                    "hold_ratio": obs["hold_ratio"],
                    "position_capital": obs["position_capital"],
                    "position_count": obs["position_count"],
                }

            ratios = [f["hold_ratio"] for f in active_funds.values() if f["hold_ratio"] is not None]
            caps = [f["position_capital"] for f in active_funds.values() if f["position_capital"] is not None]
            cnts = [f["position_count"] for f in active_funds.values() if f["position_count"] is not None]
            holder_count = float(len(active_funds))

            agg_values: list[tuple[str, float | None]] = [
                ("fund_holder_count", holder_count),
                ("fund_hold_ratio", (sum(ratios) / len(ratios)) if ratios else None),
                ("fund_position_capital", sum(caps) if caps else None),
                ("fund_position_shares", sum(cnts) if cnts else None),
            ]
            for fld, val in agg_values:
                if val is None or not math.isfinite(val):
                    continue
                rev_id = f"ths_fund_{fld}_{fp}_{pub_day}"
                rec: dict[str, Any] = {
                    "instrument": inst,
                    "field": fld,
                    "value": float(val),
                    "effective_at": eff_ts,
                    "available_at": avail_ts,
                    "announced_at": ann_ts,
                    "fiscal_period": fp,
                    "report_type": "restatement" if fld in prev_rev else "original",
                    "revision_id": rev_id,
                    "disclosure_source": "tonghuashun",
                }
                if fld in prev_rev:
                    rec["supersedes"] = prev_rev[fld]
                prev_rev[fld] = rev_id
                records.append(rec)

    if quality_notes_out is not None:
        for k, v in notes.items():
            quality_notes_out[k] = quality_notes_out.get(k, 0) + int(v)

    emitted = {r["field"] for r in records}
    prov = {fld: dict(THS_FUND_HOLDINGS_PROVENANCE[fld]) for fld in sorted(emitted & THS_FUND_HOLDINGS_PROVENANCE.keys())}
    return records, prov


__all__ = [
    "FAIL_CLOSED_THS_ENDPOINTS",
    "THS_ENDPOINT_PIT_POLICY",
    "THS_EVENT_PULSE_PROVENANCE",
    "THS_FUND_HOLDINGS_PROVENANCE",
    "THS_STATEMENT_FIELD_PROVENANCE",
    "FetchStagingCache",
    "assert_ths_endpoint_pit_eligible",
    "normalize_ths_event_pulses",
    "normalize_ths_fund_holdings_latest",
    "normalize_ths_statements",
]
