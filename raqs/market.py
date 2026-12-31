"""Read-only market reads for the Market view (platform design §186): one symbol's bars in both price bases with its
membership and trading state as known each session, and a run's holdings and trades read from its own receipt.

Runs trade on back-adjusted prices (`data.back_adjusted`): a traded price is the adjusted price over that day's factor,
and traded shares are adjusted units times it. Both bases come from the dataset as stored. P&L per holding period follows
`attribution.episode`: the value at the end, less the value at the start, plus what was sold and less what was bought
in between, less the period's fees. Nothing is estimated, and reading a receipt is not a run."""

from __future__ import annotations

from collections import OrderedDict

from raqs.contracts import Refusal

STATES = ("member", "tradable", "st")
MARKET_RECEIPT_VERSION = "v2"
BASIS = "Adjusted: back-adjusted from listing, as runs trade; traded: as quoted that day (adjusted ÷ factor)"
STATE_BASIS = "Membership, tradability and ST as known at each session's close, the rule universe selection uses"


class Market:
    """The reads, with the few receipts last read kept in memory: a receipt never changes, and a tracking run's is about
    a hundred megabytes, so it is parsed once for the parts these reads use."""

    def __init__(self, store, datasets, keep: int = 4):
        self.store, self.datasets, self.keep = store, datasets, keep
        self._receipts: OrderedDict[str, dict] = OrderedDict()

    def bars(self, key: str, symbol: str, start: str | None = None, end: str | None = None) -> dict:
        meta = self.datasets.metadata(key)
        if symbol not in meta["instruments"]:
            raise Refusal("market_symbol", f"{symbol} is not in {key}")
        traded = self.datasets.frame(key, adjusted=False)
        adjusted = self.datasets.frame(key, adjusted=True)
        def pick(frame):
            return frame[(frame.instrument == symbol) & (frame.date >= (start or "")) & (frame.date <= (end or "9999"))].set_index("date")

        traded, adjusted = pick(traded), pick(adjusted)
        days = sorted(traded.index)
        from raqs.universe import dataset_clock_context

        resolved_region, effective_clock = dataset_clock_context(meta)
        states = _states(self.datasets.pit_attributes(key), symbol, days, effective_clock, region=resolved_region)
        fields = ("open", "high", "low", "close", "volume")
        def row(frame, day):
            return {field: _number(frame.at[day, field]) for field in fields}

        bars = [
            {"date": day, "adjusted": row(adjusted, day), "traded": row(traded, day), "factor": _number(adjusted.at[day, "factor"]) if "factor" in adjusted else 1.0, **states[day]}
            for day in days
        ]
        return {"dataset": key, "symbol": symbol, "basis": BASIS, "states": STATE_BASIS, "last_date": meta.get("end"), "bars": bars}

    def holdings(self, run: str) -> dict:
        receipt = self._receipt(run)
        days = [day["date"] for day in receipt["daily"]]
        held_by_sym: dict[str, dict[str, dict]] = {}
        held_dates_by_sym: dict[str, list[str]] = {}
        for day in receipt["positions"]:
            d = day["date"]
            for code, stock in day["stocks"].items():
                bucket = held_by_sym.get(code)
                if bucket is None:
                    held_by_sym[code] = {d: stock}
                    held_dates_by_sym[code] = [d]
                else:
                    bucket[d] = stock
                    held_dates_by_sym[code].append(d)
        orders_by_sym: dict[str, list[dict]] = {}
        for order in receipt["orders"]:
            orders_by_sym.setdefault(order["instrument"], []).append(order)
        settlements_by_sym: dict[str, list[dict]] = {}
        for ev in receipt.get("delisting_settlements", []):
            code = ev.get("instrument")
            if code:
                settlements_by_sym.setdefault(code, []).append(ev)

        rows = []
        all_symbols = sorted(set(held_by_sym) | set(orders_by_sym))
        for symbol in all_symbols:
            sym_held = held_by_sym.get(symbol)
            held = held_dates_by_sym.get(symbol) or []
            periods = _periods_indexed(
                days,
                sym_held or {},
                orders_by_sym.get(symbol) or [],
                settlements_by_sym.get(symbol) or [],
            )
            pnl = sum(period["pnl"] for period in periods)
            rows.append(
                {
                    "symbol": symbol,
                    "first_held": held[0] if held else None,
                    "last_held": held[-1] if held else None,
                    "days_held": len(held),
                    "periods": len(periods),
                    "pnl": pnl,
                    "share_of_start": pnl / receipt["start_equity"] if receipt["start_equity"] else None,
                    **({"delisting_settlements": len(settlements_by_sym[symbol])} if settlements_by_sym.get(symbol) else {}),
                }
            )
        rows.sort(key=lambda row: -abs(row["pnl"]))
        return {**_identity(receipt), "symbols": rows}

    def holding(self, run: str, symbol: str) -> dict:
        receipt = self._receipt(run)
        orders = [order for order in receipt["orders"] if order["instrument"] == symbol]
        weights = [{"date": day["date"], "weight": day["stocks"][symbol].get("weight")} for day in receipt["positions"] if symbol in day["stocks"]]
        if not orders and not weights:
            raise Refusal("market_not_held", f"{run} never held {symbol}")
        factors = self._factors(receipt["dataset"], symbol)
        fills = [
            {
                "date": order["date"], "side": order["side"], "notional": order["notional"], "fee": order.get("fee") or 0.0,
                "adjusted": {"price": order["price"], "quantity": order["quantity"]},
                "traded": {"price": order["price"] / factors[order["date"]], "quantity": order["quantity"] * factors[order["date"]]} if order["date"] in factors else None,
            }
            for order in orders
        ]
        return {**_identity(receipt), "symbol": symbol, "basis": BASIS, "fills": fills, "weights": weights, "periods": _periods(receipt, symbol)}

    def rebalances(self, run: str) -> dict:
        """Each session the run traded (§187): what its scheduled rebalance meant to do, from the decision's previous and
        target holdings, and what was done, from the orders' requested and filled quantities. Orders on a session with no
        decision are listed as unscheduled."""
        receipt = self._receipt(run)
        executions: dict[str, dict[str, list]] = {}
        for item in receipt["executions"]:
            executions.setdefault(item["date"], {}).setdefault(item["instrument"], []).append(item)
        daily = {row["date"]: row for row in receipt["daily"]}
        held = {day["date"]: len(day["stocks"]) for day in receipt["positions"]}
        decided = {item["date"]: item for item in receipt["decisions"]}
        rows = []
        for date in sorted(set(decided) | set(executions)):
            orders = executions.get(date, {})
            fees = sum(order.get("execution_cost") or 0.0 for symbol in orders.values() for order in symbol)
            row = {"date": date, "entered": [], "exited": [], "added": [], "trimmed": [], "unscheduled": [],
                   "turnover": (daily.get(date) or {}).get("turnover"), "cost": fees, "holdings_after": held.get(date)}
            decision = decided.get(date)
            if decision is None:
                row["unscheduled"] = [_change(symbol, orders.get(symbol), None) for symbol in sorted(orders)]
            else:
                previous, target = decision.get("previous_quantities") or {}, decision.get("target_quantities") or {}
                weights, untradable = decision.get("target_weights") or {}, set(decision.get("untradable_positions") or [])
                for symbol in sorted(set(previous) | set(target)):
                    before, after = previous.get(symbol) or 0.0, target.get(symbol) or 0.0
                    kind = "entered" if before <= 0 < after else "exited" if after <= 0 < before else "added" if after > before * (1 + 1e-9) else "trimmed" if after < before * (1 - 1e-9) else None
                    if kind:
                        row[kind].append(_change(symbol, orders.get(symbol), weights.get(symbol), untradable=symbol in untradable))
                row["unscheduled"] = [_change(symbol, orders[symbol], None) for symbol in sorted(set(orders) - set(previous) - set(target))]
            rows.append(row)
        return {**_identity(receipt), "rebalances": rows}

    def exposure(self, run: str) -> dict:
        """How the run held its money each session (§187): how many names, the largest one and five, cash, and each
        industry's share, with the industry the run itself saw for each holding."""
        receipt = self._receipt(run)
        daily = {row["date"]: row for row in receipt["daily"]}
        days, by_industry = [], []
        for day in receipt["positions"]:
            weights = sorted(((stock.get("weight") or 0.0, symbol) for symbol, stock in day["stocks"].items()), reverse=True)
            account = (daily.get(day["date"]) or {}).get("account")
            cash = (daily.get(day["date"]) or {}).get("cash")
            days.append({"date": day["date"], "holdings": len(weights), "cash_weight": cash / account if cash is not None and account else None,
                         "top_weight": weights[0][0] if weights else 0.0, "top5_weight": sum(weight for weight, _ in weights[:5])})
            shares: dict[str, float] = {}
            for weight, symbol in weights:
                industry = receipt["industries"].get((day["date"], symbol)) or "Unknown"
                shares[industry] = shares.get(industry, 0.0) + weight
            by_industry.append(shares)
        totals: dict[str, float] = {}
        for shares in by_industry:
            for industry, weight in shares.items():
                totals[industry] = totals.get(industry, 0.0) + weight
        names = sorted(totals, key=lambda name: -totals[name])
        from raqs.data import ATTRIBUTE_MEANINGS

        return {**_identity(receipt), "days": days,
                "industries": {"basis": f"The industry the run saw for each holding: {ATTRIBUTE_MEANINGS['industry']}", "names": names,
                               "weights": [[shares.get(name, 0.0) for name in names] for shares in by_industry]}}

    def _factors(self, key: str, symbol: str) -> dict[str, float]:
        frame = self.datasets.frame(key, adjusted=True)
        frame = frame[frame.instrument == symbol]
        if "factor" not in frame:
            return {day: 1.0 for day in frame.date}
        return {day: float(value) for day, value in zip(frame.date, frame.factor)}

    def _receipt(self, run: str) -> dict:
        row = self.store.db.execute("SELECT id, split, status, artifact_id, dataset FROM runs WHERE id=?", (run,)).fetchone()
        if row is None or row["status"] != "completed" or not row["artifact_id"]:
            raise Refusal("market_run", f"{run} is no completed run of this workspace")
        key = row["artifact_id"]
        if key not in self._receipts:
            # A sealed acceptance run's receipt is refused here as everywhere outside its final evaluation.
            # Keep a hash-pinned market projection beside the immutable receipt so cold Portfolio/Market reads skip
            # parsing the ~100 MB per-day factor panel that Market never touches.
            projected = self.store.artifact_projection(
                key,
                namespace="market",
                version=MARKET_RECEIPT_VERSION,
                build=_project_receipt,
            )
            self._receipts[key] = {
                "run": run,
                "split": row["split"],
                "dataset": projected.get("dataset") or row["dataset"],
                "orders": projected.get("orders") or [],
                "positions": projected.get("positions") or [],
                "daily": projected.get("daily") or [],
                "start_equity": projected.get("start_equity"),
                "decisions": projected.get("decisions") or [],
                "executions": projected.get("executions") or [],
                "delisting_settlements": projected.get("delisting_settlements") or [],
                "industries": {(item[0], item[1]): item[2] for item in projected.get("industries") or []},
            }
            while len(self._receipts) > self.keep:
                self._receipts.popitem(last=False)
        self._receipts.move_to_end(key)
        return self._receipts[key]


def _project_receipt(content: dict) -> dict:
    """Keep only the tables Market & Portfolio views read, dropping the ~100 MB factor panel."""
    return {
        "dataset": content.get("dataset"),
        "orders": content.get("orders") or [],
        "positions": content.get("positions") or [],
        "daily": content.get("daily") or [],
        "delisting_settlements": content.get("delisting_settlements") or [],
        "start_equity": _start_equity(content),
        # What the portfolio reads keep (§187): each scheduled rebalance's previous and target holdings, each
        # order's requested and filled quantity, and the industry the run saw for each holding each day.
        "decisions": [
            {k: item.get(k) for k in ("date", "previous_quantities", "target_quantities", "target_weights", "untradable_positions")}
            for item in content.get("allocation_decisions") or []
        ],
        "executions": [
            {k: item.get(k) for k in ("date", "instrument", "side", "requested_quantity", "filled_quantity", "unfilled_quantity", "unfilled_reason", "notional", "execution_cost")}
            for item in content.get("execution_orders") or []
        ],
        "industries": [
            [item["date"], item["instrument"], item.get("industry")]
            for item in content.get("holding_attributes") or []
            if "industry" in item
        ],
    }


def _change(symbol: str, orders: list | None, weight: float | None, *, untradable: bool = False) -> dict:
    """One name of a rebalance: what was traded in it that session, and whether its orders filled."""
    orders = orders or []
    requested = sum(order.get("requested_quantity") or 0.0 for order in orders)
    filled = sum(order.get("filled_quantity") or 0.0 for order in orders)
    state = "none" if not orders or filled <= 0 else "full" if filled >= requested * (1 - 1e-9) else "partial"
    reasons = sorted({order["unfilled_reason"] for order in orders if order.get("unfilled_reason")})
    return {"symbol": symbol, "notional": sum(order.get("notional") or 0.0 for order in orders), "target_weight": weight, "filled": state,
            **({"untradable": True} if untradable else {}), **({"unfilled_reasons": reasons} if reasons else {})}


def _identity(receipt: dict) -> dict:
    daily = receipt["daily"]
    return {"run": receipt["run"], "split": receipt["split"], "dataset": receipt["dataset"], "window": [daily[0]["date"], daily[-1]["date"]] if daily else None, "start_equity": receipt["start_equity"]}


def _start_equity(content: dict) -> float | None:
    """The cash the run started with, as its protocol states it; for an older receipt without it, the first session's
    account taken back over that session's return less its cost, as the account compounds them."""
    initial = (content.get("protocol") or {}).get("initial_cash")
    if initial:
        return float(initial)
    daily = content.get("daily") or []
    if not daily:
        return None
    first = daily[0]
    return first["account"] / (1 + (first.get("return") or 0.0) - (first.get("cost") or 0.0))


def _periods_indexed(
    days: list[str],
    held: dict[str, dict],
    sym_orders: list[dict],
    settlements: list[dict],
) -> list[dict]:
    """Indexed O(|days| + |sym_orders|) implementation of `_periods` with identical arithmetic."""
    if not held:
        return []
    periods, current = [], None
    for day in days:
        if day in held:
            if current is None:
                current = {"entry": day, "exit": None}
        elif current is not None:
            current["exit"] = day
            periods.append(current)
            current = None
    if current is not None:
        periods.append(current)
    for idx, period in enumerate(periods):
        start, stop = period["entry"], period["exit"] or days[-1]
        next_entry = periods[idx + 1]["entry"] if idx + 1 < len(periods) else None
        inside = [order for order in sym_orders if start <= order["date"] <= stop]
        settled = [
            ev
            for ev in settlements
            if (
                ev.get("event_type", "delisting_settlement") == "delisting_settlement"
                and start <= ev["date"] <= stop
            )
            or (
                ev.get("event_type") == "delisting_settlement_revision"
                and start <= ev["date"]
                and (next_entry is None or ev["date"] < next_entry)
            )
        ]
        flows = sum(order["notional"] if order["side"] == "sell" else -order["notional"] for order in inside)
        flows += sum(float(ev.get("cash_delta") or 0.0) for ev in settled)
        fees = sum(order.get("fee") or 0.0 for order in inside)
        stop_stock = held.get(stop)
        stop_val = (stop_stock.get("amount", 0.0) * stop_stock.get("price", 0.0)) if stop_stock is not None else 0.0
        gross = stop_val - 0.0 + flows
        period.update(
            {
                "gross": gross,
                "fees": fees,
                "pnl": gross - fees,
                "fills": [order["date"] for order in inside],
                **({"exit_reason": "delisting_settlement"} if settled else {}),
            }
        )
    return periods


def _periods(receipt: dict, symbol: str) -> list[dict]:
    """Each stretch the symbol was held, from the first session it was held to the session it no longer was (None while
    still held at the window's end), with its P&L from the account's own records."""
    days = [day["date"] for day in receipt["daily"]]
    held = {day["date"]: day["stocks"][symbol] for day in receipt["positions"] if symbol in day["stocks"]}
    sym_orders = [order for order in receipt["orders"] if order["instrument"] == symbol]
    settlements = [ev for ev in receipt.get("delisting_settlements", []) if ev.get("instrument") == symbol]
    return _periods_indexed(days, held, sym_orders, settlements)


def _states(attributes: list[dict], symbol: str, days: list[str], clock, *, region: str = "cn") -> dict[str, dict]:
    """Each session's membership, tradability and ST as known at its close (`data.untradable_sessions`' rule)."""
    from raqs.universe import _order_bitemporal_events, apply_version, decision_time, timestamp

    events = _order_bitemporal_events(row for row in attributes if row["instrument"] == symbol and row["field"] in STATES)
    known, cursor, out = {}, 0, {}
    for day in days:
        moment = timestamp(decision_time(day, region, "close", clock).isoformat())
        while cursor < len(events) and max(events[cursor]["effective_at"], events[cursor]["available_at"]) <= moment:
            apply_version(known, events[cursor])
            cursor += 1
        fields = known.get(symbol, {})
        out[day] = {field: (fields.get(field) or {}).get("value") for field in STATES}
    return out


def _number(value) -> float | None:
    value = float(value)
    return None if value != value else value
