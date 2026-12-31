"""Source-indexed display projections of immutable receipts, never another backtest."""

from __future__ import annotations

import math
from datetime import datetime

from raqs.contracts import Refusal


def number(value, label):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        raise Refusal("visual_number", f"Non-finite or missing {label}")
    return float(value)


def project(receipt: dict, source_ref: str, source_sha256: str):
    required = {
        "daily",
        "orders",
        "protocol",
        "metrics",
        "dataset",
        "source",
        "execution",
        "versions",
        "split",
    }
    if not required <= receipt.keys() or receipt["split"] not in {"search", "accept"}:
        raise Refusal("visual_receipt", "Select a complete backtest receipt")
    initial = number(receipt["protocol"].get("initial_cash"), "initial cash")
    if initial <= 0:
        raise Refusal("visual_initial", "Initial cash must be positive")
    if not receipt["daily"]:
        raise Refusal("visual_empty", "No account observations")
    engine = receipt.get("engine") or (
        {"name": "qlib", "version": receipt["versions"]["qlib"]} if "qlib" in receipt["versions"] else None
    )
    if not engine:
        raise Refusal("visual_engine", "The original receipt has no engine identity")
    high, gross, previous_date = initial, 1.0, ""
    equity, event_map = [], {}
    for index, row in enumerate(receipt["daily"]):
        day = row["date"]
        datetime.fromisoformat(day)
        if day <= previous_date:
            raise Refusal("visual_calendar", "Account dates must be ordered and unique")
        previous_date = day
        account = number(row.get("account"), "account")
        if account <= 0:
            raise Refusal("visual_account", "Account must be positive")
        high = max(high, account)  # Include initial capital, even if the first observed day loses money.
        gross *= 1 + number(row.get("return"), "gross daily return")
        number(gross, "gross compounded curve")
        equity.append(
            {
                "date": day,
                "source_index": index,
                "net": account / initial,
                "gross": gross,
                "drawdown": account / high - 1,
                "account": account,
                "cash": row.get("cash"),
                "position_value": row.get("value"),
                "total_cost": row.get("total_cost"),
                "turnover": row.get("turnover"),
            }
        )
        event_map[day] = {"date": day, "buy": 0, "sell": 0, "instruments": set()}
    fills = []
    for index, order in enumerate(receipt["orders"]):
        if order["date"] not in event_map or order["side"] not in {"buy", "sell"}:
            raise Refusal("visual_fill", "Fill has no matching account day or valid direction")
        number(order.get("price"), "fill price")
        number(order.get("quantity"), "fill quantity")
        fills.append({**order, "source_index": index})
        event_map[order["date"]][order["side"]] += 1
        event_map[order["date"]]["instruments"].add(order["instrument"])
    events = [
        {**value, "instruments": sorted(value["instruments"])}
        for value in event_map.values()
        if value["buy"] or value["sell"]
    ]
    return {
        "projection_version": "account-curves-v1",
        "source_ref": source_ref,
        "input_sha256": source_sha256,
        "split": receipt["split"],
        "dataset": receipt["dataset"],
        "source": receipt["source"],
        "engine": engine,
        "protocol": receipt["protocol"],
        "execution": receipt["execution"],
        "metrics": receipt["metrics"],
        "candidate": receipt.get("candidate"),
        "benchmark": receipt.get("benchmark"),
        "equity": equity,
        "fills": fills,
        "events": events,
        "units": {
            "net": "account / original initial cash",
            "gross": "compound of original gross daily returns",
            "drawdown": "fraction relative to running high including initial cash",
            "fill_price": "original recorded price",
        },
        "limitations": [
            "Changing the visible range never changes whole-run metrics or experiment conditions.",
            "Gross curve compounds the same account's reported gross returns; it is not a separately run no-cost strategy.",
            "Daily fill markers identify recorded trade dates, not intraday execution replay.",
            "Projection does not certify strategy quality or recompute IC.",
        ],
    }


def market_series(rows, instrument, fills, clock=None):
    candles, previous = [], ""
    for row in rows:
        day = row["date"]
        if day <= previous:
            raise Refusal("visual_market_calendar", "Market dates must be ordered and unique")
        previous = day
        candles.append(
            {
                "date": day,
                **{key: number(row[key], key) for key in ("open", "high", "low", "close", "volume")},
            }
        )
    return {
        "instrument": instrument,
        "candles": candles,
        "fills": [row for row in fills if row["instrument"] == instrument],
        "frequency": f"{clock['compression']}min" if clock and clock.get("timeframe") == "minute" else "day",
        "volume_unit": "shares as declared by the immutable source",
        "price_basis": "original snapshot; corporate actions and adjustment follow source metadata",
    }
