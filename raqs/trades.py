"""FIFO attribution over native fills, reconciled to the original daily account."""

from __future__ import annotations

import math
from collections import defaultdict, deque
from datetime import datetime

from raqs.contracts import Refusal, finite, sell_tax_rate


def ledger(receipt):
    daily, fills, positions = receipt["daily"], receipt["orders"], receipt["positions"]
    dates = [r["date"] for r in daily]
    if [r["date"] for r in positions] != dates:
        raise Refusal("trade_calendar", "Holdings and account must share the original calendar")
    indices = {day: i for i, day in enumerate(dates)}
    by_day = defaultdict(list)
    ambiguous = defaultdict(set)
    for index, fill in enumerate(fills):
        if fill["date"] not in indices or fill["side"] not in {"buy", "sell"}:
            raise Refusal("trade_fill", "Fill is outside the account or has an unsupported side")
        if "execution_sequence" not in fill:
            ambiguous[(fill["date"], fill["instrument"])].add(fill["side"])
        by_day[fill["date"]].append((index, fill))
    if any(len(sides) > 1 for sides in ambiguous.values()):
        raise Refusal("trade_ordering", "Legacy same-day opposing fills lack an observed execution order")
    protocol = receipt["protocol"]
    rate = (protocol["fee_bps"] + protocol["slippage_bps"]) / 10000
    settlements_by_day_boundary: dict[tuple[str, str], list[tuple[int, dict]]] = defaultdict(list)
    for s_idx, ev in enumerate(receipt.get("delisting_settlements", [])):
        if ev.get("date") not in indices:
            raise Refusal("trade_settlement", "Delisting settlement is outside the account calendar")
        settlements_by_day_boundary[(ev["date"], ev.get("boundary", "close"))].append((s_idx, ev))
    books, active, episodes, matches, normalized, holdings = defaultdict(deque), {}, [], [], [], []
    delisted_trades: dict[str, dict] = {}
    cash = float(protocol["initial_cash"])
    cash_ok, quantity_ok, equity_ok = True, True, True
    attributes = {(r["date"], r["instrument"]): r for r in receipt.get("holding_attributes", [])}

    def _apply_settlement(day: str, s_idx: int, ev: dict) -> None:
        nonlocal cash
        code = ev["instrument"]
        ev_type = ev.get("event_type", "delisting_settlement")
        cash_delta = float(ev["cash_delta"])
        if not math.isfinite(cash_delta):
            raise Refusal("trade_settlement", "Expected finite delisting settlement cash_delta")
        cash += cash_delta
        if ev_type == "delisting_settlement":
            shares = float(ev["shares"])
            liq_price = float(ev["liquidation_price"])
            if not math.isfinite(shares) or shares <= 0 or not math.isfinite(liq_price) or liq_price < 0:
                raise Refusal("trade_settlement", "Invalid delisting settlement shares or liquidation_price")
            if code not in active or not books[code]:
                raise Refusal("trade_inventory", "Delisting settlement has no recorded long inventory")
            trade = active[code]
            remaining = shares
            available = sum(lot["quantity"] for lot in books[code])
            if remaining > available + 1e-5:
                raise Refusal("trade_inventory", "Delisting settlement exceeds recorded FIFO inventory")
            trade["sold_quantity"] += shares
            trade["exit_notional"] += shares * liq_price
            while remaining > 1e-7:
                lot = books[code][0]
                amount = min(remaining, lot["quantity"])
                entry_fee = lot["fee"] * amount / lot["quantity"]
                gross = amount * (liq_price - lot["price"])
                match = {
                    "trade_id": trade["trade_id"],
                    "instrument": code,
                    "entry_date": lot["entry_date"],
                    "exit_date": day,
                    "entry_fill_index": lot["source_index"],
                    "exit_fill_index": None,
                    "exit_type": "delisting_settlement",
                    "quantity": amount,
                    "entry_price": lot["price"],
                    "exit_price": liq_price,
                    "entry_fee": entry_fee,
                    "exit_fee": 0.0,
                    "gross_pnl": gross,
                    "net_pnl": gross - entry_fee,
                    "holding_bars": indices[day] - indices[lot["entry_date"]],
                }
                matches.append(match)
                trade["realized_gross_pnl"] += gross
                trade["realized_net_pnl"] += match["net_pnl"]
                lot["quantity"] -= amount
                lot["fee"] -= entry_fee
                remaining -= amount
                if lot["quantity"] < 1e-7:
                    books[code].popleft()
            if not books[code]:
                trade.update(
                    status="closed",
                    exit_date=day,
                    close_fill_index=len(fills) + s_idx,
                    exit_reason="delisting_settlement",
                )
                active.pop(code)
                delisted_trades[code] = trade
        elif ev_type == "delisting_settlement_revision":
            trade = delisted_trades.get(code)
            if trade is not None:
                trade["exit_notional"] += cash_delta
                trade["realized_gross_pnl"] += cash_delta
                trade["realized_net_pnl"] += cash_delta
        else:
            raise Refusal("trade_settlement", f"Unsupported settlement event_type: {ev_type}")

    for day, account, position in zip(dates, daily, positions):
        for s_idx, ev in settlements_by_day_boundary.get((day, "open"), ()):
            _apply_settlement(day, s_idx, ev)
        entries = by_day[day]
        if entries and all("execution_sequence" in f for _, f in entries):
            entries = sorted(entries, key=lambda pair: pair[1]["execution_sequence"])
        for source_index, fill in entries:
            code, side = fill["instrument"], fill["side"]
            quantity, price = float(fill["quantity"]), float(fill["price"])
            if not math.isfinite(quantity * price) or quantity <= 0 or price <= 0:
                raise Refusal("trade_value", "Expected positive finite fill quantities and prices")
            notional = quantity * price
            tax = sell_tax_rate(protocol.get("sell_tax", "flat"), protocol.get("sell_tax_bps", 0), day) if side == "sell" else 0.0
            if "fee" not in fill and receipt.get("execution", {}).get("minimum_fee_basis") == "commission":
                raise Refusal("trade_fee", "A current execution receipt must retain each fill's actual charge")
            fee = float(fill.get("fee", max(protocol["min_fee"], notional * (rate + tax))))
            if not math.isfinite(fee) or fee < 0:
                raise Refusal("trade_fee", "Expected a finite nonnegative execution cost")
            cash += (notional if side == "sell" else -notional) - fee
            if side == "buy" and code not in active:
                trade = {
                    "trade_id": f"trade-{len(episodes) + 1:06d}",
                    "instrument": code,
                    "entry_date": day,
                    "exit_date": None,
                    "status": "open",
                    "bought_quantity": 0.0,
                    "sold_quantity": 0.0,
                    "entry_notional": 0.0,
                    "exit_notional": 0.0,
                    "fees": 0.0,
                    "realized_gross_pnl": 0.0,
                    "realized_net_pnl": 0.0,
                    "buy_fill_indices": [],
                    "sell_fill_indices": [],
                }
                active[code] = trade
                episodes.append(trade)
            if code not in active:
                raise Refusal(
                    "trade_inventory",
                    "A sell has no recorded long inventory; short accounting is unsupported",
                )
            trade = active[code]
            normalized.append(
                {
                    **fill,
                    "source_index": source_index,
                    "trade_id": trade["trade_id"],
                    "notional": notional,
                    "fee": fee,
                    "fee_basis": fill.get("fee_basis", "recomputed_declared_fee_model"),
                    "cash_flow": (notional if side == "sell" else -notional) - fee,
                }
            )
            trade["fees"] += fee
            trade[("buy" if side == "buy" else "sell") + "_fill_indices"].append(source_index)
            if side == "buy":
                books[code].append(
                    {
                        "quantity": quantity,
                        "price": price,
                        "fee": fee,
                        "entry_date": day,
                        "source_index": source_index,
                    }
                )
                trade["bought_quantity"] += quantity
                trade["entry_notional"] += notional
            else:
                remaining = quantity
                available = sum(lot["quantity"] for lot in books[code])
                if remaining > available + 1e-5:
                    raise Refusal("trade_inventory", "Sell exceeds recorded FIFO inventory")
                trade["sold_quantity"] += quantity
                trade["exit_notional"] += notional
                while remaining > 1e-7:
                    lot = books[code][0]
                    amount = min(remaining, lot["quantity"])
                    entry_fee, exit_fee = lot["fee"] * amount / lot["quantity"], fee * amount / quantity
                    gross = amount * (price - lot["price"])
                    match = {
                        "trade_id": trade["trade_id"],
                        "instrument": code,
                        "entry_date": lot["entry_date"],
                        "exit_date": day,
                        "entry_fill_index": lot["source_index"],
                        "exit_fill_index": source_index,
                        "quantity": amount,
                        "entry_price": lot["price"],
                        "exit_price": price,
                        "entry_fee": entry_fee,
                        "exit_fee": exit_fee,
                        "gross_pnl": gross,
                        "net_pnl": gross - entry_fee - exit_fee,
                        "holding_bars": indices[day] - indices[lot["entry_date"]],
                    }
                    matches.append(match)
                    trade["realized_gross_pnl"] += gross
                    trade["realized_net_pnl"] += match["net_pnl"]
                    lot["quantity"] -= amount
                    lot["fee"] -= entry_fee
                    remaining -= amount
                    if lot["quantity"] < 1e-7:
                        books[code].popleft()
                if not books[code]:
                    trade.update(status="closed", exit_date=day, close_fill_index=source_index)
                    active.pop(code)
        for s_idx, ev in settlements_by_day_boundary.get((day, "close"), ()):
            _apply_settlement(day, s_idx, ev)
        stocks = position["stocks"]
        codes = set(books) | set(stocks)
        total_value = 0.0
        for code in sorted(codes):
            quantity = sum(lot["quantity"] for lot in books[code])
            native_quantity = stocks.get(code, {}).get("amount", 0)
            quantity_ok &= math.isclose(quantity, native_quantity, rel_tol=1e-7, abs_tol=1e-4)
            if quantity < 1e-7:
                continue
            if code not in stocks:
                raise Refusal("trade_mark", "Open FIFO inventory has no original closing mark")
            price = stocks[code]["price"]
            value = quantity * price
            total_value += value
            cost = sum(lot["quantity"] * lot["price"] for lot in books[code])
            pending_fees = sum(lot["fee"] for lot in books[code])
            holdings.append(
                {
                    "date": day,
                    "instrument": code,
                    "quantity": quantity,
                    "close_price": price,
                    "market_value": value,
                    "cost_basis": cost,
                    "weight": value / account["account"],
                    "remaining_entry_fees": pending_fees,
                    "unrealized_gross_pnl": value - cost,
                    "unrealized_net_pnl": value - cost - pending_fees,
                    "industry": attributes.get((day, code), {}).get("industry"),
                }
            )
        cash_ok &= math.isclose(cash, account["cash"], rel_tol=1e-8, abs_tol=1e-4)
        equity_ok &= math.isclose(cash + total_value, account["account"], rel_tol=1e-8, abs_tol=1e-4)
    final_marks = {r["instrument"]: r for r in holdings if r["date"] == dates[-1]}
    for trade in episodes:
        mark = final_marks.get(trade["instrument"], {}) if trade["status"] == "open" else {}
        last = trade["exit_date"] or dates[-1]
        trade.update(
            as_of=last,
            open_quantity=mark.get("quantity", 0.0),
            unrealized_gross_pnl=mark.get("unrealized_gross_pnl", 0.0),
            unrealized_net_pnl=mark.get("unrealized_net_pnl", 0.0),
            average_entry_price=trade["entry_notional"] / trade["bought_quantity"],
            average_exit_price=trade["exit_notional"] / trade["sold_quantity"]
            if trade["sold_quantity"]
            else None,
            holding_bars=indices[last] - indices[trade["entry_date"]],
            calendar_days=(datetime.fromisoformat(last) - datetime.fromisoformat(trade["entry_date"])).days,
        )
        trade["gross_pnl"] = trade["realized_gross_pnl"] + trade["unrealized_gross_pnl"]
        trade["net_pnl"] = trade["gross_pnl"] - trade["fees"]
        trade["return_on_entry_notional"] = trade["net_pnl"] / trade["entry_notional"]
    pnl = sum(t["net_pnl"] for t in episodes)
    fees = sum(t["fees"] for t in episodes)
    checks = {
        "daily_cash_flows": cash_ok,
        "daily_position_quantities": quantity_ok,
        "daily_equity": equity_ok,
        "ending_pnl": math.isclose(
            pnl, daily[-1]["account"] - protocol["initial_cash"], rel_tol=1e-8, abs_tol=1e-4
        ),
        "total_fees": math.isclose(
            fees, receipt["metrics"]["total_execution_cost"], rel_tol=1e-8, abs_tol=1e-4
        ),
    }
    closed = sorted(
        (t for t in episodes if t["status"] == "closed"),
        key=lambda t: (t["exit_date"], t["close_fill_index"]),
    )
    wins = [t for t in closed if t["net_pnl"] > 1e-7]
    losses = [t for t in closed if t["net_pnl"] < -1e-7]
    win_streak = loss_streak = longest_win = longest_loss = 0
    for trade in closed:
        win_streak = win_streak + 1 if trade["net_pnl"] > 1e-7 else 0
        loss_streak = loss_streak + 1 if trade["net_pnl"] < -1e-7 else 0
        longest_win, longest_loss = max(longest_win, win_streak), max(longest_loss, loss_streak)
    profits, loss = sum(t["net_pnl"] for t in wins), -sum(t["net_pnl"] for t in losses)
    return {
        "trades": episodes,
        "lot_matches": matches,
        "fills": normalized,
        "holdings": holdings,
        "summary": {
            "closed_trades": len(closed),
            "open_trades": len(active),
            "winning_trades": len(wins),
            "losing_trades": len(losses),
            "flat_trades": len(closed) - len(wins) - len(losses),
            "win_rate": len(wins) / len(closed) if closed else None,
            "profit_factor": profits / loss if loss else None,
            "average_win": profits / len(wins) if wins else None,
            "average_loss": -loss / len(losses) if losses else None,
            "payoff_ratio": (profits / len(wins)) / (loss / len(losses)) if wins and losses else None,
            "expectancy": sum(t["net_pnl"] for t in closed) / len(closed) if closed else None,
            "average_holding_bars": sum(t["holding_bars"] for t in closed) / len(closed) if closed else None,
            "longest_win_streak": longest_win,
            "longest_loss_streak": longest_loss,
            "closed_net_pnl": sum(t["net_pnl"] for t in closed),
            "open_net_pnl": sum(t["net_pnl"] for t in active.values()),
            "total_fees": fees,
            "total_net_pnl": finite(pnl),
        },
        "reconciliation": {"passed": all(checks.values()), "checks": checks},
        "definitions": {
            "trade": "One instrument's flat-to-flat long episode; scale-ins and partial exits belong to the same trade",
            "matching": "FIFO with proportional entry/exit execution cost allocation",
            "return_on_entry_notional": "Net episode PnL / cumulative buy notional; not a time-weighted return",
            "holding_bars": "Distance between account trading observations, zero for same-day closure",
            "inventory": "Flat initial long inventory; no external cash flows, corporate actions or short positions",
        },
    }
