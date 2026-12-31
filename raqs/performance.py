"""Professional account analytics over immutable receipts; no new market access."""

from __future__ import annotations

import json
from collections import Counter, defaultdict
from functools import lru_cache
from importlib.metadata import version

import empyrical as ep
import numpy as np
from scipy import stats

from raqs.contracts import PerformanceQuery, PerformanceSpec, Refusal, canonical, finite
from raqs.industries import english
from raqs.statistics import sample_std
from raqs.trades import ledger


def session_returns(values, dates):
    groups = {}
    for index, (value, stamp) in enumerate(zip(values, dates)):
        label = stamp[:10]
        if label not in groups:
            groups[label] = [1.0, index]
        groups[label][0] *= 1 + value
        groups[label][1] = index
    return np.array([value[0] - 1 for value in groups.values()]), [value[1] for value in groups.values()]


def risk_metrics(returns, spec):
    r = np.asarray(returns, dtype=float)
    if not len(r) or not np.isfinite(r).all() or (r <= -1).any():
        raise Refusal("performance_returns", "Expected finite simple daily returns greater than -100%")
    annual = spec.annualization
    risk_free = (1 + spec.risk_free_annual) ** (1 / annual) - 1
    minimum = (1 + spec.minimum_return_annual) ** (1 / annual) - 1
    std = sample_std(r, reference_scale=1)
    downside = np.sqrt(np.mean(np.minimum(r - minimum, 0) ** 2))
    with np.errstate(all="ignore"):
        values = {
            "annual_return": finite(ep.annual_return(r, annualization=annual)),
            "annual_volatility": finite(ep.annual_volatility(r, annualization=annual))
            if len(r) > 1
            else None,
            "sharpe": finite(ep.sharpe_ratio(r, risk_free=risk_free, annualization=annual)) if std else None,
            "sortino": finite(ep.sortino_ratio(r, required_return=minimum, annualization=annual))
            if downside
            else None,
            "calmar": finite(ep.calmar_ratio(r, annualization=annual)),
            "omega": finite(
                ep.omega_ratio(
                    r, risk_free=risk_free, required_return=spec.minimum_return_annual, annualization=annual
                )
            ),
            "downside_volatility": finite(downside * np.sqrt(annual)),
            "tail_var_return": finite(ep.value_at_risk(r, cutoff=1 - spec.tail_confidence)),
            "tail_cvar_return": finite(ep.conditional_value_at_risk(r, cutoff=1 - spec.tail_confidence)),
            "skewness": finite(stats.skew(r, bias=False)) if std and len(r) >= 3 else None,
            "excess_kurtosis": finite(stats.kurtosis(r, fisher=True, bias=False))
            if std and len(r) >= 4
            else None,
            "best_day": float(r.max()),
            "worst_day": float(r.min()),
            "positive_day_fraction": float(np.mean(r > 0)),
        }
    return values


def drawdowns(equity, initial):
    peak, peak_index, peak_date, current = initial, -1, None, None
    episodes = []
    for index, row in enumerate(equity):
        value, day = row["account"], row["date"]
        if value >= peak - max(1e-7, peak * 1e-12):
            if current:
                current.update(
                    recovery_date=day, recovery_bars=index - current.pop("trough_index"), status="recovered"
                )
                episodes.append(current)
                current = None
            peak, peak_index, peak_date = value, index, day
        else:
            if current is None:
                current = {
                    "peak_date": peak_date,
                    "start_date": day,
                    "trough_date": day,
                    "peak_equity": peak,
                    "trough_equity": value,
                    "depth": value / peak - 1,
                    "decline_bars": index - peak_index,
                    "underwater_bars": 0,
                    "trough_index": index,
                    "recovery_date": None,
                    "recovery_bars": None,
                    "status": "unrecovered",
                }
            current["underwater_bars"] += 1
            current["last_underwater_date"] = day
            if value < current["trough_equity"]:
                current.update(
                    trough_equity=value,
                    trough_date=day,
                    depth=value / peak - 1,
                    decline_bars=index - peak_index,
                    trough_index=index,
                )
    if current:
        current.pop("trough_index")
        episodes.append(current)
    return episodes


REGIME_WINDOW = 20


def market_regime_labels(benchmark, *, causal: bool = True) -> dict:
    """Classify each session `t >= REGIME_WINDOW` by benchmark trend and realized volatility.

    When `causal=True` (default), volatility terciles at index `i` are computed strictly from the expanding
    prefix `spread[:i + 1]` (zero lookahead: appending future bars never alters any earlier label).
    When `causal=False`, full-sample ex-post terciles are used and explicitly tagged `causality='non_causal'`."""
    b = np.asarray(benchmark, dtype=float)
    if len(b) < REGIME_WINDOW + 1:
        return {"causality": "causal" if causal else "non_causal", "trend": [], "volatility": []}
    past = np.lib.stride_tricks.sliding_window_view(b[:-1], REGIME_WINDOW)  # past[i] precedes session i + window
    trend = np.prod(1 + past, axis=1) - 1
    spread = past.std(axis=1, ddof=1)
    trend_labels = ["rising" if val > 0 else "falling" for val in trend]
    if causal:
        vol_labels = []
        for idx, val in enumerate(spread):
            low, high = np.quantile(spread[: idx + 1], [1 / 3, 2 / 3])
            if val <= low:
                vol_labels.append("calm")
            elif val <= high:
                vol_labels.append("normal")
            else:
                vol_labels.append("turbulent")
    else:
        low, high = np.quantile(spread, [1 / 3, 2 / 3])
        vol_labels = [
            "calm" if val <= low else ("normal" if val <= high else "turbulent")
            for val in spread
        ]
    return {
        "causality": "causal" if causal else "non_causal",
        "trend": trend_labels,
        "volatility": vol_labels,
    }


def market_regimes(strategy, benchmark, spec, *, causal: bool = True):
    """How the strategy fared in different markets. When `causal=True` (default), every session is classed strictly
    by what was known before it using expanding causal volatility terciles (prefix-invariant). Ex-post full-sample
    terciles require `causal=False` and are explicitly tagged `causality='non_causal'`."""
    s, b = np.asarray(strategy, dtype=float), np.asarray(benchmark, dtype=float)
    up, down = b > 0, b < 0
    capture = {
        "up_capture": float(s[up].mean() / b[up].mean()) if up.sum() >= 5 else None,
        "down_capture": float(s[down].mean() / b[down].mean()) if down.sum() >= 5 else None,
    }
    if len(b) < REGIME_WINDOW + 10:
        return capture, []
    labeled = market_regime_labels(b, causal=causal)
    trend_arr = np.asarray(labeled["trend"])
    vol_arr = np.asarray(labeled["volatility"])
    s, b = s[REGIME_WINDOW:], b[REGIME_WINDOW:]
    classes = {
        "trend": {"rising": trend_arr == "rising", "falling": trend_arr == "falling"},
        "volatility": {
            "calm": vol_arr == "calm",
            "normal": vol_arr == "normal",
            "turbulent": vol_arr == "turbulent",
        },
    }
    rf = (1 + spec.risk_free_annual) ** (1 / spec.annualization) - 1
    rows = []
    for dimension, groups in classes.items():
        for name, mask in groups.items():
            if not mask.any():
                continue
            values = s[mask]
            deviation = values.std(ddof=1) if len(values) > 1 else 0.0
            rows.append(
                {
                    "dimension": dimension,
                    "regime": name,
                    "causality": labeled["causality"],
                    "sessions": int(mask.sum()),
                    "net_return": float(np.prod(1 + values) - 1),
                    "benchmark_return": float(np.prod(1 + b[mask]) - 1),
                    "beat_benchmark_fraction": float(np.mean(values > b[mask])),
                    "annual_sharpe": float((values.mean() - rf) / deviation * np.sqrt(spec.annualization)) if len(values) >= 5 and deviation > 1e-12 else None,
                }
            )
    return capture, rows


def reference(receipt) -> dict:
    """What a run's returns are measured against: a named benchmark or the eligible universe, both independent of the
    strategy; a reference that is only descriptive; or none available. A property of the study's measurement, the same
    for each of its runs."""
    benchmark = receipt.get("benchmark", {})
    b = np.array([r.get("bench", np.nan) for r in receipt.get("daily") or []], dtype=float)
    available = bool(len(b) and np.isfinite(b).all() and (b > -1).all())
    independent = bool((benchmark.get("requested") or benchmark.get("basis") == "equal_weight_eligible_universe") and available)
    return {
        "status": ("explicit_benchmark" if benchmark.get("requested") else "universe_benchmark") if independent else "reference_only" if available else "unavailable",
        "requested": benchmark.get("requested"),
        "effective": benchmark.get("effective"),
    }


def analyze(receipt, settings=None):
    spec = PerformanceSpec.model_validate(settings or receipt["protocol"].get("performance", {}))
    daily = receipt["daily"]
    if not daily:
        raise Refusal("performance_empty", "No original account observations")
    initial = receipt["protocol"]["initial_cash"]
    accounts = np.array([r["account"] for r in daily], dtype=float)
    returns = accounts / np.r_[initial, accounts[:-1]] - 1
    book = ledger(receipt)
    if not book["reconciliation"]["passed"]:
        raise Refusal(
            "trade_reconciliation", "FIFO fills, fees, cash or holdings disagree with the original account"
        )
    dates = [row["date"] for row in daily]
    gross = np.array([row["return"] for row in daily], dtype=float)
    measured_returns, session_indices = session_returns(returns, dates)
    measured_gross, _ = session_returns(gross, dates)
    risk = risk_metrics(measured_returns, spec)
    gross_risk = {**risk_metrics(measured_gross, spec), "max_drawdown": finite(ep.max_drawdown(measured_gross))}
    episodes = drawdowns(daily, initial)
    periods = []
    for interval, width in (("month", 7), ("year", 4)):
        groups = defaultdict(list)
        for index, row in enumerate(daily):
            groups[row["date"][:width]].append(index)
        for label, items in groups.items():
            values, gross_values = returns[items], gross[items]
            periods.append(
                {
                    "period": label,
                    "interval": interval,
                    "start": daily[items[0]]["date"],
                    "end": daily[items[-1]]["date"],
                    "observations": len(items),
                    "net_return": float(np.prod(1 + values) - 1),
                    "gross_return": float(np.prod(1 + gross_values) - 1),
                    "execution_cost": float(
                        sum(daily[i]["cost"] * (initial if i == 0 else accounts[i - 1]) for i in items)
                    ),
                    "max_drawdown": finite(ep.max_drawdown(values)),
                    "gross_max_drawdown": finite(ep.max_drawdown(gross_values)),
                    "coverage": "observed account portion; not necessarily a complete calendar period",
                }
            )
    rolling = []
    for session_index, index in enumerate(session_indices):
        row = daily[index]
        values = measured_returns[max(0, session_index - spec.rolling_window + 1) : session_index + 1]
        complete = len(values) == spec.rolling_window
        metrics = risk_metrics(values, spec) if complete else {}
        rolling.append(
            {
                "date": row["date"],
                "observations": len(values),
                "status": "measured" if complete else "insufficient_window",
                "net_return": float(np.prod(1 + values) - 1) if complete else None,
                "annual_volatility": metrics.get("annual_volatility"),
                "sharpe": metrics.get("sharpe"),
                "max_drawdown": finite(ep.max_drawdown(values)) if complete else None,
            }
        )
    benchmark = receipt.get("benchmark", {})
    b = np.array([r.get("bench", np.nan) for r in daily], dtype=float)
    available = bool(np.isfinite(b).all() and (b > -1).all())
    benchmark_nav = np.cumprod(1 + b) if available else None
    relative = {
        **reference(receipt),
        # What the reference is and how to read it, so every reader compares the same way.
        "basis": (
            f"The named benchmark {benchmark['requested']}, close to close, with no trading costs. The strategy beat it when relative_wealth_return (its after-cost wealth relative to the benchmark's) is above zero."
            if benchmark.get("requested")
            else "The equal-weight close-to-close return of the names eligible each day, with no trading costs: the platform's standard reference. The strategy beat it when relative_wealth_return (its after-cost wealth relative to the reference's) is above zero."
        )
        if available
        else None,
        "benchmark_return": float(benchmark_nav[-1] - 1) if available else None,
        "relative_wealth_return": None,
        "annual_tracking_error": None,
        "information_ratio": None,
        "annual_alpha": None,
        "beta": None,
        "up_capture": None,
        "down_capture": None,
    }
    independent = relative["status"] in ("explicit_benchmark", "universe_benchmark")
    regimes = []
    if independent:
        measured_b, _ = session_returns(b, [row["date"] for row in daily])
        capture, regimes = market_regimes(measured_returns, measured_b, spec)
        relative.update(capture)
        excess = measured_returns - measured_b
        deviation = sample_std(excess, reference_scale=1)
        relative.update(
            relative_wealth_return=float((accounts[-1] / initial) / benchmark_nav[-1] - 1),
            annual_tracking_error=float(deviation * np.sqrt(spec.annualization))
            if len(measured_b) > 1
            else None,
            information_ratio=float(np.mean(excess) / deviation * np.sqrt(spec.annualization))
            if deviation
            else None,
        )
        if len(measured_b) > 2 and np.std(measured_b):
            rf = (1 + spec.risk_free_annual) ** (1 / spec.annualization) - 1
            alpha, beta = ep.alpha_beta(
                measured_returns, measured_b, risk_free=rf, annualization=spec.annualization
            )
            relative.update(annual_alpha=finite(alpha), beta=finite(beta))
    curves, exposures = [], []
    gross, peak = 1.0, initial
    hold_by_day = defaultdict(list)
    for h in book["holdings"]:
        hold_by_day[h["date"]].append(h)
    for index, row in enumerate(daily):
        gross *= 1 + row["return"]
        peak = max(peak, row["account"])
        curves.append(
            {
                "date": row["date"],
                "net": row["account"] / initial,
                "gross": gross,
                "benchmark": float(benchmark_nav[index]) if available else None,
                "relative_wealth": float((row["account"] / initial) / benchmark_nav[index] - 1)
                if independent
                else None,
                "drawdown": row["account"] / peak - 1,
                "daily_net_return": float(returns[index]),
            }
        )
        rows = hold_by_day[row["date"]]
        sectors = defaultdict(float)
        for h in rows:
            sectors[english(h["industry"]) if h["industry"] else "unknown"] += h["weight"]
        hhi = sum(h["weight"] ** 2 for h in rows)
        invested = sum(h["weight"] for h in rows)
        exposures.append(
            {
                "date": row["date"],
                "cash_weight": row["cash"] / row["account"],
                "gross_exposure": invested,
                "net_exposure": invested,
                "positions": len(rows),
                "largest_weight": max((h["weight"] for h in rows), default=0),
                "concentration_hhi": hhi,
                "effective_positions": invested**2 / hhi if hhi else 0,
                "industries": dict(sectors),
            }
        )
    closed = [t for t in book["trades"] if t["status"] == "closed"]
    trade_pnl = np.array([t["net_pnl"] for t in closed])
    trade_std = sample_std(trade_pnl)
    risk["sqn"] = float(np.sqrt(len(trade_pnl)) * trade_pnl.mean() / trade_std) if trade_std else None
    execution_orders = receipt.get("execution_orders", [])
    exceptions = [
        {
            "source_row": i,
            **{
                key: row.get(key)
                for key in (
                    "date",
                    "instrument",
                    "side",
                    "status",
                    "requested_quantity",
                    "routed_quantity",
                    "filled_quantity",
                    "unfilled_reason",
                )
            },
        }
        for i, row in enumerate(execution_orders)
        if row["status"] != "filled" or row.get("host_limit_adjustment")
    ]
    return {
        "analysis_version": "professional-account-v2",
        "settings": spec.model_dump(),
        "libraries": {"empyrical-reloaded": version("empyrical-reloaded"), "scipy": version("scipy")},
        "return_frequency": "observed trading sessions; intraday bars compounded within each session",
        "risk": risk,
        "gross_risk": gross_risk,
        "relative": relative,
        "trade_summary": book["summary"],
        "reconciliation": book["reconciliation"],
        "definitions": book["definitions"],
        "drawdown_summary": {
            "episodes": len(episodes),
            "longest_underwater_bars": max((d["underwater_bars"] for d in episodes), default=0),
            "unrecovered_episodes": sum(d["status"] == "unrecovered" for d in episodes),
        },
        "equity": curves,
        "drawdowns": episodes,
        "periods": periods,
        "regimes": regimes,
        "rolling": rolling,
        "trades": book["trades"],
        "lot_matches": book["lot_matches"],
        "fills": book["fills"],
        "holdings": book["holdings"],
        "exposures": exposures,
        "execution_orders": receipt.get("execution_orders", []),
        "allocation_decisions": receipt.get("allocation_decisions", []),
        "execution_history_status": "native"
        if "execution_orders" in receipt
        else "unavailable_in_legacy_receipt",
        "execution_summary": {
            "status_counts": dict(Counter(row["status"] for row in execution_orders)),
            "host_limited_orders": sum(bool(row.get("host_limit_adjustment")) for row in execution_orders),
            "exception_count": len(exceptions),
            "exception_preview": exceptions[:12],
        },
        "units": {
            **receipt.get("units", {}),
            "returns": "simple fractions; CAGR extrapolates the observed trading sessions",
            "gross_returns": "Compounded recorded gross returns of the same executed account, not a separate zero-cost simulation",
            "tail_var_return": "lower daily return quantile at 1-confidence, not a positive loss amount",
            "tail_cvar_return": "mean lower-tail daily return, not a guaranteed worst loss",
            "risk_free": "annual effective rate converted to per-session rate",
            "sqn": "sqrt(closed episodes) * mean net episode PnL / sample PnL standard deviation",
            "benchmark": "original Qlib daily close returns; fallback asset is reference only",
            "information_ratio": "mean arithmetic daily active return / its sample std * sqrt(annualization)",
            "capture": "mean strategy return / mean benchmark return over the sessions the benchmark rose (up) or fell (down)",
            "regimes": f"sessions classed by the benchmark's previous {REGIME_WINDOW} sessions: trend by their compound return, volatility by terciles of their standard deviation; returns compound over non-consecutive sessions",
        },
        "limitations": [
            "Derived account statistics do not rerun a strategy or certify profitability.",
            "Closed-trade statistics exclude open episodes; open realized and unrealized PnL remain visible.",
            "FIFO supports flat initial long inventory without external cash or corporate-action flows.",
            "Daily order outcomes are not exchange submission/cancellation lifecycle or observed intraday timestamps.",
            "Alpha/beta, tail estimates and SQN are descriptive; sample size and model assumptions still matter.",
            "A fallback reference does not qualify as an explicit external benchmark.",
        ],
    }


@lru_cache(maxsize=16)
def _derived(serialized):
    return analyze(json.loads(serialized))


def project(receipt, source_ref, source_sha256):
    from raqs.candidates import active_definition

    inputs = {
        key: receipt[key]
        for key in (
            "daily",
            "orders",
            "positions",
            "protocol",
            "metrics",
            "benchmark",
            "execution_orders",
            "allocation_decisions",
            "holding_attributes",
            "execution",
            "engine",
        )
        if key in receipt
    }
    return {
        **_derived(canonical(inputs)),
        "source_ref": source_ref,
        "input_sha256": source_sha256,
        "dataset": receipt["dataset"],
        "protocol": receipt["protocol"],
        "candidate": active_definition(receipt["candidate"], receipt["protocol"]),
        "versions": receipt["versions"],
        "source": receipt["source"],
        "split": receipt["split"],
        "risk_audit": receipt.get("risk_audit"),
        # The daily account as the run recorded it (value, cash, costs, turnover, return), beside the curves derived from it.
        "account": receipt.get("daily", []),
    }


def query(data, specification, *, budget=12000):
    from raqs.evidence import page_rows

    spec = PerformanceQuery.model_validate(specification)
    original = data[spec.section]
    rows = list(enumerate(original))
    supported_status = {
        "trades": {"open", "closed"},
        "execution_orders": {"filled", "partial", "unfilled"},
        "drawdowns": {"recovered", "unrecovered"},
    }
    if spec.status is not None:
        if spec.status not in supported_status.get(spec.section, set()):
            raise Refusal("record_status", "Choose a status supported by the selected record table")
        rows = [(i, row) for i, row in rows if row["status"] == spec.status]
    if spec.instrument is not None:
        if spec.section not in {"trades", "fills", "execution_orders", "holdings", "lot_matches"}:
            raise Refusal("instrument_filter", "This table is not organized by instrument")
        rows = [(i, row) for i, row in rows if row["instrument"] == spec.instrument]
    defaults = {
        "trades": "entry_date",
        "lot_matches": "entry_date",
        "drawdowns": "start_date",
        "periods": "start",
    }
    date_field = spec.date_field or defaults.get(spec.section, "date")
    if spec.date_from is not None or spec.date_to is not None:
        if original and date_field not in original[0]:
            raise Refusal("record_date", "Choose an actual date field in this table")
        rows = [
            (i, row)
            for i, row in rows
            if row.get(date_field) is not None
            and (spec.date_from is None or row[date_field] >= spec.date_from)
            and (
                spec.date_to is None
                or (row[date_field][:10] if len(spec.date_to) == 10 else row[date_field]) <= spec.date_to
            )
        ]
    if spec.sort_by is not None:
        fields = set(original[0]) if original else set()
        if original and (
            spec.sort_by not in fields or isinstance(original[0].get(spec.sort_by), (dict, list))
        ):
            raise Refusal("record_sort", "Sort by a scalar column present in this table")
        present = [(i, row) for i, row in rows if row.get(spec.sort_by) is not None]
        missing = [(i, row) for i, row in rows if row.get(spec.sort_by) is None]
        rows = sorted(present, key=lambda item: item[1][spec.sort_by], reverse=spec.descending) + missing
    values = [row for _, row in rows]
    selected = (
        values[spec.offset : spec.offset + spec.limit]
        if budget is None
        else page_rows(values, spec.offset, spec.limit, budget)
    )
    indices = [i for i, _ in rows[spec.offset : spec.offset + len(selected)]]
    end = spec.offset + len(selected)
    return {
        "value": selected,
        "source_indices": indices,
        "offset": spec.offset,
        "total": len(rows),
        "source_total": len(original),
        "returned_items": len(selected),
        "next_offset": end if end < len(rows) else None,
        "date_field": date_field,
        "query": spec.model_dump(),
    }
