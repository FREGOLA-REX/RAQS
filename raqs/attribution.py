"""Where a strategy's return came from: its style and industry exposures against the universe it trades in, and a
decomposition of its return into market, style, industry, specific, trading and cost parts that adds up to the net
return.

The model is deliberately small and stated: each day the eligible names' next close-to-close returns, net of the
equal-weight universe, are regressed on standardized size (log market cap), momentum (20-bar return) and volatility
(20-bar standard deviation of returns) with industry effects. The end-of-day holdings earn those returns; what the
account earned beyond that (fills at the open, blocked trades) is the trading part, and execution charges are the cost
part. It describes a backtest; it is not a risk forecast."""

from __future__ import annotations

import math
import warnings

import numpy as np
import pandas as pd

from raqs.industries import english

STYLES = ("size", "momentum", "volatility")
WINDOW = 20


def _zscore(values: np.ndarray, eligible: np.ndarray) -> np.ndarray:
    """Cross-sectional z-scores among the eligible names of each row, clipped at three standard deviations."""
    masked = np.where(eligible & np.isfinite(values), values, np.nan)
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # rows before the first window have nothing to score
        mean = np.nanmean(masked, axis=1, keepdims=True)
        std = np.nanstd(masked, axis=1, keepdims=True)
        scored = (masked - mean) / np.where(std > 0, std, np.nan)
    return np.clip(scored, -3, 3)


def episode(receipt: dict, start: str, end: str) -> dict:
    """Each holding's profit or loss between two closes, from the account's own records: its value at the end, less its
    value at the start, less what was bought and plus what was sold in between. With the execution charges these add up
    to the change in equity, so a drawdown or a run-up is explained stock by stock, not estimated."""
    from collections import defaultdict

    from raqs.contracts import Refusal

    daily = {row["date"]: row for row in receipt.get("daily", [])}
    if start not in daily or end not in daily or start >= end:
        raise Refusal("episode_dates", "Name two dates of the account's records, the start before the end")
    held = {row["date"]: row["stocks"] for row in receipt.get("positions", [])}

    def value(day, code):
        stock = held.get(day, {}).get(code) or {}
        return stock.get("amount", 0.0) * stock.get("price", 0.0)

    flows, charges = defaultdict(float), 0.0
    for order in receipt.get("orders", []):
        if start < order["date"] <= end:
            flows[order["instrument"]] += order["notional"] if order["side"] == "sell" else -order["notional"]
            charges += order.get("fee") or 0.0
    opening = daily[start]["account"]
    rows = [
        {"instrument": code, "pnl": value(end, code) - value(start, code) + flows[code]}
        for code in set(held.get(start, {})) | set(held.get(end, {})) | set(flows)
    ]
    for row in rows:
        row["share_of_start"] = row["pnl"] / opening
    change = daily[end]["account"] - opening
    explained = sum(row["pnl"] for row in rows) - charges
    # The market over the same days, so a loss is read beside what the benchmark did: its return compounded between the
    # two closes, and the account against it as wealth, (1 + change) / (1 + benchmark) - 1.
    between = [row for row in receipt["daily"] if start < row["date"] <= end]
    benchmark = math.prod(1 + float(row["bench"]) for row in between) - 1 if all(row.get("bench") is not None for row in between) else None
    return {
        "start": start,
        "end": end,
        "equity_start": opening,
        "equity_end": daily[end]["account"],
        "change": change,
        "change_share": change / opening,
        "charges": -charges,
        "holdings": sorted(rows, key=lambda row: row["pnl"]),
        "unexplained": change - explained,
        "benchmark_return": benchmark,
        "relative_return": (1 + change / opening) / (1 + benchmark) - 1 if benchmark is not None else None,
        "method": "Value at the end less value at the start, less buys plus sells in between, by holding at the account's own marks; charges are the execution costs of the fills in between. The benchmark's return is compounded over the same sessions; relative return is (1 + the account's change) / (1 + the benchmark's return) - 1.",
    }


def linked(daily: list[dict], by_day: dict[str, dict[str, float]], parts: list[str]) -> dict[str, float]:
    """Each part's contribution to the compounded net return: the day's parts (holdings by part, trading as the gross
    return beyond them, costs) scaled by Carino's factors, ln(1 + r) / r for the day over ln(1 + R) / R for the
    period, so that they add up to R exactly."""
    scale = lambda value: math.log1p(value) / value if abs(value) > 1e-12 else 1.0  # noqa: E731
    days, compound = [], 1.0
    for row in daily:
        held = by_day.get(row["date"], {})
        cost = float(row.get("cost") or 0.0)
        gross = float(row["return"])
        days.append(({**{name: held.get(name, 0.0) for name in parts}, "trading": gross - sum(held.values()), "costs": -cost}, gross - cost))
        compound *= 1 + gross - cost
    period = scale(compound - 1)
    totals = {name: 0.0 for name in [*parts, "trading", "costs"]}
    for contributions, net in days:
        for name, value in contributions.items():
            totals[name] += value * scale(net) / period
    return {**{name: float(value) for name, value in totals.items()}, "total": float(compound - 1)}


def attribute(
    receipt: dict,
    frame: pd.DataFrame,
    pool: pd.DataFrame,
    *,
    metadata: dict | None = None,
    attribution_model: str = "core_3style",
) -> dict | None:
    """Exposures and return attribution for a backtest receipt; None when it held nothing.

    `attribution_model="core_3style"` preserves the legacy 3-style (size/momentum/volatility) + PIT industry
    regression unchanged. `attribution_model="structural_multifactor"` (or `"auto"` when the candidate used
    `covariance="structural_multifactor"`) runs full multi-style causal exposure attribution (Tier-A 6 styles +
    PIT-gated Tier-B 4 styles + PIT cap-weighted zero-sum industry) with exact Carino linking.
    """
    resolved_model = attribution_model
    if resolved_model == "auto":
        cov_kind = ((receipt.get("candidate") or {}).get("portfolio") or {}).get("covariance")
        resolved_model = "structural_multifactor" if cov_kind == "structural_multifactor" else "core_3style"
    if resolved_model == "structural_multifactor":
        return _attribute_structural_multifactor(receipt, frame, pool, metadata=metadata)
    close = frame.pivot(index="date", columns="instrument", values="close").sort_index()
    dates, codes = list(close.index), list(close.columns)
    where = {code: i for i, code in enumerate(codes)}
    row_of = {day: i for i, day in enumerate(dates)}
    weights = np.zeros((len(dates), len(codes)))
    for row in receipt.get("positions", []):
        if row["date"] in row_of:
            for code, stock in row.get("stocks", {}).items():
                if code in where:
                    weights[row_of[row["date"]], where[code]] = float(stock.get("weight") or 0.0)
    if not weights.any():
        return None
    prices = close.to_numpy(dtype=float)
    with np.errstate(all="ignore"):
        returns = prices / np.vstack([np.full((1, len(codes)), np.nan), prices[:-1]]) - 1
        momentum = prices / np.vstack([np.full((WINDOW, len(codes)), np.nan), prices[:-WINDOW]]) - 1 if len(dates) > WINDOW else np.full_like(prices, np.nan)
    volatility = pd.DataFrame(returns).rolling(WINDOW, min_periods=WINDOW).std().to_numpy()

    def wide(field):
        return pool.pivot(index="date", columns="instrument", values=field).reindex(index=dates, columns=codes)

    eligible = wide("eligible").fillna(False).astype(bool).to_numpy()
    raw = {"momentum": momentum, "volatility": volatility}
    if "market_cap" in pool:
        caps = wide("market_cap").astype(float).to_numpy()
        with np.errstate(all="ignore"):
            raw["size"] = np.log(np.where(caps > 0, caps, np.nan))
    styles = [name for name in STYLES if name in raw]
    scores = {name: np.nan_to_num(_zscore(raw[name], eligible)) for name in styles}
    # A stock keeps its last known industry on a day it has no bar (suspended or missing), when it may still be held.
    industry_status = "unavailable"
    industry_allowed = "industry" in pool
    if metadata is not None:
        from raqs.universe import field_pit_status

        pit = field_pit_status(metadata, "industry")
        if not pit["pit_eligible"]:
            industry_allowed = False
            industry_status = "blocked_non_pit_industry" if pit.get("pit_grade") == "current_only" else "unavailable"
        elif industry_allowed:
            industry_status = "pit_verified"
    elif industry_allowed:
        industry_status = "pit_verified"
    industries = wide("industry").ffill().fillna("Unknown").to_numpy(dtype=object) if industry_allowed else None
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        market = np.nanmean(np.where(eligible & np.isfinite(returns), returns, np.nan), axis=1)

    parts = ["market", *styles, "industry", "specific"]
    by_day: dict[str, dict[str, float]] = {}  # each holding part on the day its return is earned
    exposure_rows, industry_frames = [], []
    for t in range(len(dates) - 1):
        held = weights[t]
        invested = held.sum()
        if invested <= 0:
            continue
        exposure = {name: float(held @ scores[name][t] / invested) for name in styles}
        exposure_rows.append({"date": dates[t], **exposure})
        names = eligible[t] & np.isfinite(returns[t + 1])
        if industries is not None:
            share = pd.Series(held[held > 0], index=industries[t][held > 0]).groupby(level=0).sum() / invested
            universe = pd.Series(industries[t][names]).value_counts(normalize=True)
            industry_frames.append(pd.DataFrame({"portfolio": share, "benchmark": universe}).fillna(0.0))
        if names.sum() < len(styles) + 3 or not np.isfinite(market[t + 1]):
            continue
        excess = returns[t + 1, names] - market[t + 1]
        columns = [scores[name][t, names] for name in styles]
        effects, baseline, groups = None, 0.0, None
        if industries is not None:
            groups, inverse = np.unique(industries[t, names], return_inverse=True)
            if len(groups) > 1:
                dummies = np.eye(len(groups))[inverse]
                shares = dummies.mean(axis=0)
                columns += list((dummies - shares).T)  # industry effects relative to the universe
        coefficients, *_ = np.linalg.lstsq(np.column_stack(columns), excess, rcond=None)
        realized = float(held @ np.nan_to_num(returns[t + 1]))
        market_part = invested * market[t + 1]
        style_parts = {name: invested * exposure[name] * coefficients[i] for i, name in enumerate(styles)}
        industry_part = 0.0
        if groups is not None and len(groups) > 1:
            effects = dict(zip(groups, coefficients[len(styles) :]))
            # An industry's effect beyond the universe's average one: a constant shift in the fit cancels.
            baseline = float(sum(shares[i] * effects[group] for i, group in enumerate(groups)))
            industry_part = float(sum(weight * (effects.get(industries[t][j], baseline) - baseline) for j, weight in enumerate(held) if weight > 0))
        by_day[dates[t + 1]] = {
            "market": market_part,
            **style_parts,
            "industry": industry_part,
            "specific": realized - market_part - sum(style_parts.values()) - industry_part,
        }
    if not exposure_rows:
        return None
    totals = linked(receipt.get("daily", []), by_day, parts)
    exposures = pd.DataFrame(exposure_rows)
    active = None
    if industry_frames:
        # The average over every day held: an industry absent on a day weighs zero that day, not nothing.
        mean = pd.concat(industry_frames).groupby(level=0).sum() / len(industry_frames)
        mean["active"] = mean.portfolio - mean.benchmark
        top = mean.reindex(mean.active.abs().sort_values(ascending=False).index).head(8)
        active = [{"industry": english(name), "portfolio": float(row.portfolio), "benchmark": float(row.benchmark), "active": float(row.active)} for name, row in top.iterrows()]
    return {
        "styles": styles,
        "exposure": {"average": {name: float(exposures[name].mean()) for name in styles}, "series": exposures.to_dict("records")},
        "industries": active,
        "industry_attribution_status": industry_status,
        "attribution": totals,
        "method": (
            "Daily cross-sectional regression of next close-to-close returns, net of the equal-weight universe, on z-scored size, momentum and volatility"
            + (" with industry effects." if industry_allowed else " (industry effects omitted: historical point-in-time industry series unavailable or non-PIT).")
            + " End-of-day holdings earn the market, style, industry and specific parts; trading is what the account earned beyond its holdings (fills at the open, blocked trades); costs are execution charges. Daily parts are linked by Carino's method, so they add up to the compounded net return."
        ),
    }


def _attribute_structural_multifactor(
    receipt: dict,
    frame: pd.DataFrame,
    pool: pd.DataFrame,
    *,
    metadata: dict | None = None,
) -> dict | None:
    """Multi-style structural factor return attribution with exact Carino compounding and PIT gating."""
    from raqs.factor_risk import (
        TIER_B_STYLE_FIELDS,
        _fit_wls_cross_section,
        _is_field_pit_eligible,
        _standardize_panel_cross_section,
        compute_exposures,
    )

    close = frame.pivot(index="date", columns="instrument", values="close").sort_index()
    dates, codes = list(close.index), list(close.columns)
    where = {code: i for i, code in enumerate(codes)}
    row_of = {day: i for i, day in enumerate(dates)}
    weights = np.zeros((len(dates), len(codes)), dtype=float)
    for row in receipt.get("positions", []):
        if row["date"] in row_of:
            for code, stock in row.get("stocks", {}).items():
                if code in where:
                    weights[row_of[row["date"]], where[code]] = float(stock.get("weight") or 0.0)
    if not weights.any():
        return None

    prices = close.to_numpy(dtype=float)
    with np.errstate(all="ignore"):
        returns = prices / np.vstack([np.full((1, len(codes)), np.nan), prices[:-1]]) - 1.0

    def _wide(src: pd.DataFrame, field: str) -> pd.DataFrame | None:
        if field not in src.columns:
            return None
        return (
            src.drop_duplicates(["date", "instrument"], keep="last")
            .pivot(index="date", columns="instrument", values=field)
            .reindex(index=dates, columns=codes)
        )

    elig_df = _wide(pool, "eligible")
    eligible = elig_df.fillna(False).astype(bool).to_numpy() if elig_df is not None else np.ones_like(prices, dtype=bool)
    vol_df = _wide(frame, "volume")
    volumes = vol_df.to_numpy(dtype=float) if vol_df is not None else None
    cap_df = _wide(pool, "market_cap")
    cap_ok, _ = _is_field_pit_eligible("market_cap", metadata=metadata, default_if_unannotated=False)
    use_size = bool(cap_ok and cap_df is not None)
    market_caps = cap_df.to_numpy(dtype=float) if use_size else None

    omitted_styles: list[str] = []
    if not use_size:
        omitted_styles.extend(["size", "nonlinear_size"])
    if volumes is None:
        omitted_styles.append("liquidity")

    tier_b_panels: dict[str, np.ndarray] = {}
    active_tier_b: list[str] = []
    for style_name, candidate_fields in TIER_B_STYLE_FIELDS.items():
        cols_b: list[np.ndarray] = []
        for fld in candidate_fields:
            src_df = pool if fld in pool.columns else (frame if fld in frame.columns else None)
            if src_df is None:
                continue
            ok_b, _ = _is_field_pit_eligible(fld, metadata=metadata, default_if_unannotated=False)
            if ok_b:
                w_df = _wide(src_df, fld)
                if w_df is not None:
                    cols_b.append(w_df.apply(pd.to_numeric, errors="coerce").to_numpy(dtype=float))
        if cols_b:
            if len(cols_b) == 1:
                tier_b_panels[style_name] = cols_b[0]
            else:
                std_b = [_standardize_panel_cross_section(c, eligible) for c in cols_b]
                with np.errstate(all="ignore"), warnings.catch_warnings():
                    warnings.simplefilter("ignore", RuntimeWarning)
                    tier_b_panels[style_name] = np.nanmean(np.stack(std_b, axis=0), axis=0)
            active_tier_b.append(style_name)
        else:
            omitted_styles.append(style_name)

    ind_df = _wide(pool, "industry")
    ind_ok, ind_grade = _is_field_pit_eligible("industry", metadata=metadata, default_if_unannotated=False)
    industries = None
    industry_labels: tuple[str, ...] = ()
    if ind_df is not None and ind_ok:
        industries = ind_df.ffill().fillna("Unknown").to_numpy(dtype=object)
        seen = sorted({str(v) for row in industries for v in row if v is not None and not pd.isna(v) and str(v) != "Unknown"})
        if len(seen) >= 2:
            industry_labels = tuple(seen)
            industry_status = "pit_verified"
        else:
            industries = None
            industry_status = "unavailable"
    elif not ind_ok and (ind_grade == "current_only" or ind_df is not None):
        industry_status = "blocked_non_pit_industry"
        omitted_styles.append("industry")
    else:
        industry_status = "unavailable"
        omitted_styles.append("industry")

    active_tier_b_tuple = tuple(active_tier_b)
    style_names: list[str] | None = None
    by_day: dict[str, dict[str, float]] = {}
    exposure_rows: list[dict] = []
    industry_frames: list[pd.DataFrame] = []
    liquidity_basis = "share_turnover" if use_size else "dollar_volume"

    for t in range(len(dates) - 1):
        held = weights[t]
        invested = float(held.sum())
        if invested <= 0:
            continue
        X_style_t, f_names_t, liquidity_basis, _ = compute_exposures(
            returns,
            as_of_idx=t,
            market_caps=market_caps,
            volumes=volumes,
            closes=prices,
            eligible=eligible,
            tier_b_panels=tier_b_panels,
            active_tier_b=active_tier_b_tuple,
            use_size=use_size,
        )
        cur_styles = [name for name in f_names_t if name != "market"]
        if style_names is None:
            style_names = cur_styles

        exposure = {name: float(held @ X_style_t[:, idx + 1] / invested) for idx, name in enumerate(cur_styles)}
        exposure_rows.append({"date": dates[t], **exposure})

        names_ok = eligible[t] & np.isfinite(returns[t + 1])
        if industries is not None:
            share = pd.Series(held[held > 0], index=industries[t][held > 0]).groupby(level=0).sum() / invested
            universe_share = pd.Series(industries[t][names_ok]).value_counts(normalize=True)
            industry_frames.append(pd.DataFrame({"portfolio": share, "benchmark": universe_share}).fillna(0.0))

        active_style_n = 1 + sum(
            1 for j in range(1, X_style_t.shape[1]) if float(np.std(X_style_t[names_ok, j])) > 1e-12
        )
        if int(names_ok.sum()) < max(3, active_style_n + 1):
            continue

        if use_size and market_caps is not None:
            mc_t = market_caps[t]
            pos = eligible[t] & np.isfinite(mc_t) & (mc_t > 0)
            med = float(np.median(mc_t[pos])) if np.any(pos) else 1.0
            caps_t = np.where(np.isfinite(mc_t) & (mc_t > 0), mc_t, med)
        else:
            caps_t = np.ones(len(codes), dtype=float)
        w_cap_t = np.where(eligible[t], caps_t, 0.0)
        w_sum = float(np.sum(w_cap_t))
        w_cap_t = (w_cap_t / w_sum) if w_sum > 1e-12 else np.full(len(codes), 1.0 / len(codes))

        ind_row_t = industries[t] if (industries is not None and len(industry_labels) >= 2) else None
        coef_full, _ = _fit_wls_cross_section(
            X_style_t,
            returns[t + 1],
            w_cap_t,
            eligible[t],
            industries_row=ind_row_t,
            industry_labels=industry_labels,
        )
        f_mkt = float(coef_full[0])
        if not np.isfinite(f_mkt):
            continue
        f_styles = coef_full[1 : 1 + len(cur_styles)]
        f_ind = coef_full[1 + len(cur_styles) :]

        realized = float(held @ np.nan_to_num(returns[t + 1]))
        market_part = invested * f_mkt
        style_parts = {
            name: float(invested * exposure[name] * f_styles[idx]) if np.isfinite(f_styles[idx]) else 0.0
            for idx, name in enumerate(cur_styles)
        }
        industry_part = 0.0
        if ind_row_t is not None and len(f_ind) == len(industry_labels):
            ind_map = {
                lbl: (float(val) if np.isfinite(val) else 0.0)
                for lbl, val in zip(industry_labels, f_ind)
            }
            industry_part = float(
                sum(float(w) * ind_map.get(str(ind_row_t[j]), 0.0) for j, w in enumerate(held) if w > 0)
            )
        by_day[dates[t + 1]] = {
            "market": market_part,
            **style_parts,
            "industry": industry_part,
            "specific": realized - market_part - sum(style_parts.values()) - industry_part,
        }

    if not exposure_rows or style_names is None:
        return None
    parts = ["market", *style_names, "industry", "specific"]
    totals = linked(receipt.get("daily", []), by_day, parts)
    exposures = pd.DataFrame(exposure_rows)
    active = None
    if industry_frames:
        mean = pd.concat(industry_frames).groupby(level=0).sum() / len(industry_frames)
        mean["active"] = mean.portfolio - mean.benchmark
        top = mean.reindex(mean.active.abs().sort_values(ascending=False).index).head(8)
        active = [
            {"industry": english(name), "portfolio": float(row.portfolio), "benchmark": float(row.benchmark), "active": float(row.active)}
            for name, row in top.iterrows()
        ]
    return {
        "attribution_model": "structural_multifactor",
        "styles": style_names,
        "omitted_styles": list(dict.fromkeys(omitted_styles)),
        "liquidity_basis": liquidity_basis,
        "exposure": {
            "average": {name: float(exposures[name].mean()) for name in style_names},
            "series": exposures.to_dict("records"),
        },
        "industries": active,
        "industry_attribution_status": industry_status,
        "attribution": totals,
        "method": (
            "Daily WLS cross-sectional regression of next close-to-close returns on the market intercept and causal multi-style exposures"
            + (" with cap-weighted zero-sum PIT industry effects." if industries is not None else " (industry effects omitted: historical point-in-time industry series unavailable or non-PIT).")
            + " End-of-day holdings earn market, style, industry, and stock-specific parts; trading captures execution/timing beyond holdings; costs are execution charges. Daily parts are linked by Carino's method to match compounded net return exactly."
        ),
    }
