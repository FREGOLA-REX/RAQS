"""Deterministic causal intraday microstructure daily feature aggregator.

Aggregates BaoStock 5/15/30/60-minute A-share bars into 8 scale-invariant (`back_adjust="invariant"`)
daily panel features strictly causally within each `(date, instrument)` trading session (`<= 15:00+08:00`):

1. `intraday_rv`      — realized volatility sqrt(sum(r_k^2)), r_0 = ln(c_0/o_0), r_k = ln(c_k/c_{k-1}) (zero overnight gap)
2. `intraday_rskew`   — Amaya (2015) realized skewness sqrt(M) * sum(r_k^3) / (sum(r_k^2))^(3/2)
3. `intraday_rkurt`   — Amaya (2015) realized kurtosis M * sum(r_k^4) / (sum(r_k^2))^2
4. `vwap_close_gap`   — (close_last - intraday_vwap) / intraday_vwap
5. `open_vol_share`   — first 30-min (09:30-10:00) volume / total daily volume
6. `close_vol_share`  — last 30-min (14:30-15:00) volume / total daily volume
7. `am_pm_ret_spread` — afternoon session return minus morning session return
8. `smart_money_q`    — top-20%-volume smart-money VWAP (ranked by |r_k|/sqrt(vol_k)) / full-day VWAP - 1

Design invariants:
- Strictly causal per `(date, instrument)` session: never inspects future bars or future sessions
  (exact prefix-truncation invariance).
- Fail-closed cutoff guard: any minute bar with `available_at > {date}T15:00:00+08:00` (or bar end
  after `15:00` CST) raises `Refusal("intraday_lookahead")` by default.
- Missing-bar fail-closed policy: sessions with fewer than `ceil(min_coverage * expected_bars)` valid
  bars (default 90%, e.g. < 44 of 48 5-minute bars) emit `np.nan` for all 8 features — NEVER interpolates.
- All 8 features are mathematically scale-invariant under splits/dividends (`back_adjust="invariant"`)
  and declare the Codex #1 structured `column_pit` contract (`pit_grade="pit_verified"`, `pit_eligible=True`,
  `unit="ratio"`, `currency="none"`, `missing_policy`, `formula_version`).
"""

from __future__ import annotations

import math
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from raqs.contracts import Refusal

FORMULA_VERSION_INTRADAY_MICROSTRUCTURE = "raqs.intraday.microstructure.v1"
SUPPORTED_INTRADAY_MINUTES: frozenset[int] = frozenset({5, 15, 30, 60})
_SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")

INTRADAY_FEATURE_COLUMNS: tuple[str, ...] = (
    "intraday_rv",
    "intraday_rskew",
    "intraday_rkurt",
    "vwap_close_gap",
    "open_vol_share",
    "close_vol_share",
    "am_pm_ret_spread",
    "smart_money_q",
)


def _intraday_col_meta(description: str) -> dict[str, Any]:
    return {
        "pit_grade": "pit_verified",
        "pit_eligible": True,
        "unit": "ratio",
        "currency": "none",
        "missing_policy": "nan_below_coverage_no_interp",
        "formula_version": FORMULA_VERSION_INTRADAY_MICROSTRUCTURE,
        "back_adjust": "invariant",
        "source": "baostock_intraday",
        "available_at_rule": "session_close_1500_cst",
        "description": description,
    }


INTRADAY_COLUMN_PIT: dict[str, dict[str, Any]] = {
    "intraday_rv": _intraday_col_meta("Realized volatility sqrt(sum(r_k^2)) including bar-0 open-to-close return (no overnight gap)"),
    "intraday_rskew": _intraday_col_meta("Amaya (2015) realized skewness sqrt(M) * sum(r_k^3) / (sum(r_k^2))^(3/2)"),
    "intraday_rkurt": _intraday_col_meta("Amaya (2015) realized kurtosis M * sum(r_k^4) / (sum(r_k^2))^2"),
    "vwap_close_gap": _intraday_col_meta("(last_close - intraday_vwap) / intraday_vwap"),
    "open_vol_share": _intraday_col_meta("Opening 30-minute session volume share"),
    "close_vol_share": _intraday_col_meta("Closing 30-minute session volume share"),
    "am_pm_ret_spread": _intraday_col_meta("Afternoon session return minus morning session return"),
    "smart_money_q": _intraday_col_meta("Top-20%-volume smart-money VWAP / full-day VWAP - 1"),
}


def _compute_smart_money_q(
    bar_rets: np.ndarray,
    volumes: np.ndarray,
    bar_vwaps: np.ndarray,
    full_vwap: float,
    *,
    top_volume_fraction: float = 0.20,
) -> float:
    """Compute deterministic smart-money VWAP ratio using top `top_volume_fraction` of daily volume
    ranked descending by `S_k = |r_k| / sqrt(volume_k)` with exact fractional boundary split."""
    if not (math.isfinite(full_vwap) and full_vwap > 0.0):
        return float("nan")
    pos_mask = np.isfinite(volumes) & (volumes > 0.0) & np.isfinite(bar_vwaps) & (bar_vwaps > 0.0) & np.isfinite(bar_rets)
    if not np.any(pos_mask):
        return float("nan")
    idxs = np.flatnonzero(pos_mask)
    total_vol = float(np.sum(volumes[idxs]))
    if not (math.isfinite(total_vol) and total_vol > 0.0):
        return float("nan")
    target_vol = float(top_volume_fraction) * total_vol
    if target_vol <= 0.0:
        return float("nan")

    scores = np.abs(bar_rets[idxs]) / np.sqrt(volumes[idxs])
    # Deterministic descending sort by S_k, breaking ties chronologically by original bar index.
    order = sorted(range(len(idxs)), key=lambda i: (-float(scores[i]), int(idxs[i])))

    accum_vol = 0.0
    accum_notional = 0.0
    for rank_i in order:
        k = int(idxs[rank_i])
        v_k = float(volumes[k])
        p_k = float(bar_vwaps[k])
        remaining = target_vol - accum_vol
        if remaining <= 1e-15:
            break
        take = v_k if v_k <= remaining else remaining
        accum_vol += take
        accum_notional += take * p_k
    if accum_vol <= 0.0:
        return float("nan")
    smart_vwap = accum_notional / accum_vol
    val = (smart_vwap / full_vwap) - 1.0
    return float(val) if math.isfinite(val) else float("nan")


def aggregate_intraday_features(
    minute_frame: pd.DataFrame,
    *,
    minutes: int = 5,
    min_coverage: float = 0.90,
    smart_money_top_fraction: float = 0.20,
    strict_cutoff: bool = True,
) -> tuple[pd.DataFrame, dict[str, dict[str, Any]]]:
    """Deterministically aggregate intraday minute bars into daily microstructure features.

    Parameters
    ----------
    minute_frame : DataFrame with columns `date`, `instrument`, `open`, `high`, `low`, `close`, `volume`
        and optional `amount`, `available_at`. `date` is the bar start timestamp (`YYYY-MM-DDTHH:MM:SS`).
    minutes : Bar compression in minutes (must be one of 5, 15, 30, 60).
    min_coverage : Minimum fraction of expected session bars (`240 // minutes`) required; below this
        threshold all 8 features are set to `np.nan` (fail-closed, never interpolated).
    smart_money_top_fraction : Fraction of daily volume classified as smart money (default `0.20`).
    strict_cutoff : When True (default), any bar with `available_at > {day}T15:00:00+08:00` or bar end
        past `15:00` raises `Refusal("intraday_lookahead")`.

    Returns
    -------
    (daily_features_df, INTRADAY_COLUMN_PIT)
        `daily_features_df` has columns `["date", "instrument", "available_at", *INTRADAY_FEATURE_COLUMNS]`.
    """
    if int(minutes) not in SUPPORTED_INTRADAY_MINUTES:
        raise Refusal(
            "intraday_frequency",
            f"Intraday aggregator supports minutes in {sorted(SUPPORTED_INTRADAY_MINUTES)} (got {minutes!r})",
        )
    minutes_int = int(minutes)
    expected_bars = 240 // minutes_int
    min_bars = max(1, int(math.ceil(float(min_coverage) * expected_bars)))

    out_cols = ["date", "instrument", "available_at", *INTRADAY_FEATURE_COLUMNS]
    if minute_frame is None or minute_frame.empty:
        return pd.DataFrame(columns=out_cols), {k: dict(v) for k, v in INTRADAY_COLUMN_PIT.items()}

    required = {"date", "instrument", "open", "high", "low", "close", "volume"}
    missing_cols = sorted(required - set(minute_frame.columns))
    if missing_cols:
        raise Refusal("intraday_columns", f"Intraday minute frame missing columns: {missing_cols}")

    work = minute_frame.copy()
    stamps = pd.to_datetime(work["date"], errors="raise")
    if stamps.dt.tz is not None:
        stamps = stamps.dt.tz_convert("Asia/Shanghai").dt.tz_localize(None)
    work["_stamp"] = stamps
    work["_day"] = stamps.dt.strftime("%Y-%m-%d")
    work["_end_stamp"] = stamps + pd.Timedelta(minutes=minutes_int)
    work["_start_sec"] = stamps.dt.hour * 3600 + stamps.dt.minute * 60 + stamps.dt.second
    work["_end_sec"] = work["_end_stamp"].dt.hour * 3600 + work["_end_stamp"].dt.minute * 60 + work["_end_stamp"].dt.second

    if work.duplicated(["instrument", "_stamp"]).any():
        dup = work.loc[work.duplicated(["instrument", "_stamp"])].iloc[0]
        raise Refusal(
            "intraday_duplicate",
            f"Duplicate intraday bar timestamp for {dup['instrument']} at {dup['date']}",
        )

    # Strict <= 15:00:00+08:00 causal cutoff enforcement at second/sub-second precision.
    day_close_local = pd.to_datetime(work["_day"] + "T15:00:00")
    past_close_mask = work["_end_stamp"] > day_close_local
    if "available_at" in work.columns:
        avail_utc_list: list[pd.Timestamp] = []
        for raw_avail in work["available_at"].tolist():
            if raw_avail is None or (isinstance(raw_avail, float) and math.isnan(raw_avail)) or (
                isinstance(raw_avail, str) and not raw_avail.strip()
            ):
                raise Refusal(
                    "intraday_availability",
                    "Intraday bars with an available_at column require explicit timezone-aware timestamps",
                )
            try:
                ts = pd.Timestamp(raw_avail)
            except (TypeError, ValueError) as error:
                raise Refusal(
                    "intraday_availability",
                    f"Malformed intraday available_at timestamp: {raw_avail!r}",
                ) from error
            if pd.isna(ts) or ts.tzinfo is None:
                raise Refusal(
                    "intraday_availability",
                    f"Intraday available_at must include an explicit timezone offset (got {raw_avail!r})",
                )
            avail_utc_list.append(ts.tz_convert("UTC"))
        avail_utc = pd.Series(avail_utc_list, index=work.index)
        day_close_utc = pd.to_datetime(work["_day"] + "T15:00:00+08:00", utc=True)
        past_close_mask = past_close_mask | (avail_utc > day_close_utc)

    if bool(past_close_mask.any()):
        if strict_cutoff:
            bad = work.loc[past_close_mask].iloc[0]
            raise Refusal(
                "intraday_lookahead",
                f"Intraday bar for {bad['instrument']} on {bad['_day']} exceeds 15:00:00+08:00 session cutoff "
                f"(bar={bad['date']}, available_at={bad.get('available_at')})",
            )
        work = work.loc[~past_close_mask].copy()

    for num_col in ("open", "high", "low", "close", "volume"):
        work[num_col] = pd.to_numeric(work[num_col], errors="coerce")
    has_amount = "amount" in work.columns
    if has_amount:
        work["amount"] = pd.to_numeric(work["amount"], errors="coerce")

    work = work.sort_values(["instrument", "_day", "_stamp"], kind="mergesort")

    records: list[dict[str, Any]] = []
    nan_payload = {col: float("nan") for col in INTRADAY_FEATURE_COLUMNS}

    for (inst, day), grp in work.groupby(["instrument", "_day"], sort=True):
        avail_iso = f"{day}T15:00:00+08:00"
        opens = grp["open"].to_numpy(dtype=np.float64)
        closes = grp["close"].to_numpy(dtype=np.float64)
        volumes = grp["volume"].to_numpy(dtype=np.float64)
        start_secs = grp["_start_sec"].to_numpy(dtype=np.int64)
        end_secs = grp["_end_sec"].to_numpy(dtype=np.int64)
        valid_mask = np.isfinite(opens) & np.isfinite(closes) & (opens > 0.0) & (closes > 0.0) & np.isfinite(volumes) & (volumes >= 0.0)

        if int(np.sum(valid_mask)) < min_bars:
            records.append({"date": str(day), "instrument": str(inst), "available_at": avail_iso, **nan_payload})
            continue

        o = opens[valid_mask]
        c = closes[valid_mask]
        v = volumes[valid_mask]
        s_sec = start_secs[valid_mask]
        e_sec = end_secs[valid_mask]
        amt = grp["amount"].to_numpy(dtype=np.float64)[valid_mask] if has_amount else None

        # Unified intraday return vector: bar 0 uses open->close ln(c[0]/o[0]), bar k>=1 uses ln(c[k]/c[k-1]).
        # Strictly excludes overnight gap while capturing opening-bar variance and enabling 4-bar 60m kurtosis.
        bar_rets = np.empty(len(c), dtype=np.float64)
        bar_rets[0] = math.log(c[0] / o[0])
        if len(c) >= 2:
            bar_rets[1:] = np.log(c[1:] / c[:-1])
        m_bars = len(bar_rets)

        # 1-3: Amaya et al. (2015, JFE) realized volatility, sqrt(M)-scaled skewness, and M-scaled kurtosis.
        rv_sq = float(np.sum(bar_rets * bar_rets)) if m_bars >= 1 else float("nan")
        intraday_rv = float(math.sqrt(rv_sq)) if (math.isfinite(rv_sq) and rv_sq >= 0.0) else float("nan")
        if m_bars >= 3 and math.isfinite(rv_sq) and rv_sq > 1e-24:
            intraday_rskew = float(math.sqrt(m_bars) * np.sum(bar_rets**3) / (rv_sq**1.5))
        else:
            intraday_rskew = float("nan")
        if m_bars >= 4 and math.isfinite(rv_sq) and rv_sq > 1e-24:
            intraday_rkurt = float(m_bars * np.sum(bar_rets**4) / (rv_sq**2))
        else:
            intraday_rkurt = float("nan")

        # 4: Full-day intraday VWAP and vwap_close_gap.
        total_vol = float(np.sum(v))
        pos_v = v > 0.0
        use_amount = (
            amt is not None
            and bool(np.any(pos_v))
            and bool(np.all(np.isfinite(amt[pos_v])))
            and bool(np.all(amt[pos_v] > 0.0))
        )
        if total_vol > 0.0:
            if use_amount and amt is not None:
                full_vwap = float(np.sum(amt[pos_v]) / total_vol)
                bar_vwaps = np.where(pos_v, np.where(pos_v, amt, 0.0) / np.where(pos_v, v, 1.0), c)
            else:
                full_vwap = float(np.sum(c * v) / total_vol)
                bar_vwaps = c
            vwap_close_gap = float((c[-1] - full_vwap) / full_vwap) if full_vwap > 0.0 else float("nan")
        else:
            full_vwap = float("nan")
            bar_vwaps = c
            vwap_close_gap = float("nan")

        # 5-6: Opening 30-min (09:30-10:00) and closing 30-min (14:30-15:00) volume shares.
        if total_vol > 0.0:
            open_mask = (s_sec >= 9 * 3600 + 30 * 60) & (s_sec < 10 * 3600)
            close_mask = (s_sec >= 14 * 3600 + 30 * 60) & (e_sec <= 15 * 3600)
            if minutes_int > 30:
                close_mask = close_mask | (e_sec == 15 * 3600)
            open_vol_share = float(np.sum(v[open_mask]) / total_vol)
            close_vol_share = float(np.sum(v[close_mask]) / total_vol)
        else:
            open_vol_share = float("nan")
            close_vol_share = float("nan")

        # 7: Afternoon minus morning session return spread.
        am_idx = np.flatnonzero(s_sec < 12 * 3600)
        pm_idx = np.flatnonzero(s_sec >= 13 * 3600)
        if len(am_idx) >= 1 and len(pm_idx) >= 1 and o[am_idx[0]] > 0.0 and o[pm_idx[0]] > 0.0:
            am_ret = float(c[am_idx[-1]] / o[am_idx[0]] - 1.0)
            pm_ret = float(c[pm_idx[-1]] / o[pm_idx[0]] - 1.0)
            am_pm_ret_spread = pm_ret - am_ret
        else:
            am_pm_ret_spread = float("nan")

        # 8: Smart-money Q factor (shares unified `bar_rets`).
        smart_money_q = _compute_smart_money_q(
            bar_rets,
            v,
            bar_vwaps,
            full_vwap,
            top_volume_fraction=smart_money_top_fraction,
        )

        records.append(
            {
                "date": str(day),
                "instrument": str(inst),
                "available_at": avail_iso,
                "intraday_rv": intraday_rv,
                "intraday_rskew": intraday_rskew,
                "intraday_rkurt": intraday_rkurt,
                "vwap_close_gap": vwap_close_gap,
                "open_vol_share": open_vol_share,
                "close_vol_share": close_vol_share,
                "am_pm_ret_spread": am_pm_ret_spread,
                "smart_money_q": smart_money_q,
            }
        )

    result = pd.DataFrame(records, columns=out_cols)
    return result, {k: dict(v) for k, v in INTRADAY_COLUMN_PIT.items()}


def attach_intraday_features(
    daily_frame: pd.DataFrame,
    minute_frame: pd.DataFrame,
    *,
    minutes: int = 5,
    min_coverage: float = 0.90,
    smart_money_top_fraction: float = 0.20,
    strict_cutoff: bool = True,
) -> tuple[pd.DataFrame, dict[str, dict[str, Any]]]:
    """Left-join the 8 daily intraday microstructure columns onto `daily_frame` (`panel.csv`)
    and return `(augmented_daily_frame, INTRADAY_COLUMN_PIT)` ready for `Datasets.register()`."""
    agg, col_pit = aggregate_intraday_features(
        minute_frame,
        minutes=minutes,
        min_coverage=min_coverage,
        smart_money_top_fraction=smart_money_top_fraction,
        strict_cutoff=strict_cutoff,
    )
    out = daily_frame.copy()
    existing_overlap = [c for c in INTRADAY_FEATURE_COLUMNS if c in out.columns]
    if existing_overlap:
        out = out.drop(columns=existing_overlap)
    if agg.empty:
        for col in INTRADAY_FEATURE_COLUMNS:
            out[col] = np.nan
        return out, col_pit
    join_df = agg[["date", "instrument", *INTRADAY_FEATURE_COLUMNS]].copy()
    out["_join_day"] = out["date"].astype(str).str[:10]
    merged = out.merge(
        join_df,
        left_on=["_join_day", "instrument"],
        right_on=["date", "instrument"],
        how="left",
        suffixes=("", "_agg"),
    )
    if "date_agg" in merged.columns:
        merged = merged.drop(columns=["date_agg"])
    merged = merged.drop(columns=["_join_day"])
    return merged, col_pit


__all__ = [
    "FORMULA_VERSION_INTRADAY_MICROSTRUCTURE",
    "INTRADAY_COLUMN_PIT",
    "INTRADAY_FEATURE_COLUMNS",
    "SUPPORTED_INTRADAY_MINUTES",
    "aggregate_intraday_features",
    "attach_intraday_features",
]
