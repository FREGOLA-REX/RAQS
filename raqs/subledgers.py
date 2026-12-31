"""Independent institutional accounting sub-ledgers.

IRON RULE: Shorting and futures hedging are NEVER implemented by relaxing `w >= 0` in `raqs/allocation.py`.
This module provides three independent, conservation-verified accounting sub-ledgers:
  1. `reconcile_index_enhanced`: PIT constituent-weighted index-enhanced verification (tracking error,
     active industry/size exposures, weight normalization, cash/position conservation <= 1e-6).
  2. `BorrowableLongShortLedger` & `reconcile_long_short_ledger`: independent borrowable long/short
     sub-ledger with PIT borrowable list, daily borrow fee accrual, forced recall/closeout, halt/delist
     settlement, gross/net exposure, maintenance margin & collateral ratio (维持担保比例), and independent
     cash/position/fee/equity conservation residual <= 1e-6.
  3. `IndexFuturesOverlayLedger` & `reconcile_futures_overlay_ledger`: independent A-share stock-index
     futures overlay sub-ledger (IC/IM 200 CNY/pt ~1.0-1.2M CNY/contract, IF/IH 300 CNY/pt) enforcing
     strict T+0 futures vs T+1 equity split accounting, integer contract sizing, daily mark-to-market
     variation margin, rollover basis cost, and independent cash/margin/position/NAV conservation <= 1e-6.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

from raqs.contracts import Refusal, sell_tax_rate

CONSERVATION_TOL = 1e-6

# Standard CFFEX A-share index futures multipliers (CNY per index point).
DEFAULT_FUTURES_MULTIPLIERS: dict[str, float] = {
    "IC": 200.0,  # CSI 500 (~1.0-1.2M CNY/contract at 5000-6000 pts)
    "IM": 200.0,  # CSI 1000 (~1.0-1.2M CNY/contract at 5000-6000 pts)
    "IF": 300.0,  # CSI 300
    "IH": 300.0,  # SSE 50
}


# ---------------------------------------------------------------------------
# 1. PIT Index-Enhanced Reconciliation Helper
# ---------------------------------------------------------------------------

def reconcile_index_enhanced(
    receipt: dict[str, Any],
    pit_benchmark_weights: dict[str, dict[str, float]],
    *,
    max_active_industry: float | None = None,
    max_active_size: float | None = None,
    max_tracking_error: float | None = None,
    tracking_error_slack: float = 0.0,
    industries_by_date: dict[str, dict[str, str]] | None = None,
    size_z_by_date: dict[str, dict[str, float]] | None = None,
    tol: float = 1e-6,
) -> dict[str, Any]:
    """Independently verify an index-enhanced backtest receipt against true PIT constituent weights.
    Fails closed whenever an exposure limit is requested without its corresponding PIT mapping; returns
    `None` (never fake `0.0`) for any unmeasured exposure dimension."""
    daily = receipt.get("daily") or []
    positions = receipt.get("positions") or []
    if not daily or len(daily) != len(positions):
        raise Refusal("index_enhanced_receipt", "Daily account rows and position snapshots must align")
    if max_active_industry is not None and not industries_by_date:
        raise Refusal("index_enhanced_missing_pit_mapping", "max_active_industry requires explicit PIT industries_by_date")
    if max_active_size is not None and not size_z_by_date:
        raise Refusal("index_enhanced_missing_pit_mapping", "max_active_size requires explicit PIT size_z_by_date")
    if not math.isfinite(float(tracking_error_slack)) or float(tracking_error_slack) < 0.0:
        raise Refusal("index_enhanced_tracking_error_slack", "tracking_error_slack must be finite and non-negative")

    alloc_audit = receipt.get("allocation_audit") or {}
    observations = []
    breaches = []
    max_weight_sum_err = 0.0
    max_abs_active_ind: float | None = None
    max_abs_active_size: float | None = None

    for acct, pos in zip(daily, positions):
        day = acct["date"]
        if day not in pit_benchmark_weights:
            continue
        b_map = pit_benchmark_weights[day]
        if any(not math.isfinite(float(v)) or float(v) < -1e-12 for v in b_map.values()):
            raise Refusal("pit_benchmark_weights", f"Negative or non-finite PIT benchmark weight on {day}")
        b_sum = float(sum(b_map.values()))
        if b_sum <= 0:
            raise Refusal("pit_benchmark_weights", f"Zero total PIT benchmark weight on {day}")
        max_weight_sum_err = max(max_weight_sum_err, abs(b_sum - 1.0))
        b_norm = {k: float(v) / b_sum for k, v in b_map.items()}

        equity = float(acct["account"])
        stocks = pos.get("stocks") or {}
        w_map: dict[str, float] = {}
        for sym, info in stocks.items():
            amt = float(info.get("amount") or 0.0)
            px = float(info.get("price") or 0.0)
            if amt < -1e-9:
                breaches.append({"date": day, "constraint": "long_only", "instrument": sym, "amount": amt})
            w_map[sym] = (amt * px) / equity if equity > 0 else 0.0

        all_syms = sorted(set(w_map) | set(b_norm))
        active_syms = [s for s in all_syms if abs(w_map.get(s, 0.0)) > 1e-12 or abs(b_norm.get(s, 0.0)) > 1e-12]
        active_w = {sym: w_map.get(sym, 0.0) - b_norm.get(sym, 0.0) for sym in all_syms}
        active_share = 0.5 * sum(abs(v) for v in active_w.values())

        obs: dict[str, Any] = {
            "date": day,
            "benchmark_weight_sum": round(b_sum, 8),
            "invested_weight": round(sum(w_map.values()), 8),
            "active_share": round(active_share, 8),
        }

        if industries_by_date is not None:
            if day not in industries_by_date:
                if max_active_industry is not None:
                    breaches.append({"date": day, "constraint": "active_industry_unmeasured", "reason": "missing_pit_industry_map"})
            else:
                ind_map = industries_by_date[day]
                missing_ind_syms = [s for s in active_syms if not ind_map.get(s)]
                if missing_ind_syms and max_active_industry is not None:
                    breaches.append(
                        {
                            "date": day,
                            "constraint": "active_industry_unmapped_symbol",
                            "missing_symbols": missing_ind_syms,
                        }
                    )
                p_ind: dict[str, float] = {}
                b_ind: dict[str, float] = {}
                for sym, wt in w_map.items():
                    ind = ind_map.get(sym)
                    if ind:
                        p_ind[ind] = p_ind.get(ind, 0.0) + wt
                for sym, wt in b_norm.items():
                    ind = ind_map.get(sym)
                    if ind:
                        b_ind[ind] = b_ind.get(ind, 0.0) + wt
                act_ind = {k: p_ind.get(k, 0.0) - b_ind.get(k, 0.0) for k in sorted(set(p_ind) | set(b_ind))}
                obs["active_industry_weights"] = act_ind
                if not missing_ind_syms:
                    day_max_ind = max((abs(gap) for gap in act_ind.values()), default=0.0)
                    max_abs_active_ind = day_max_ind if max_abs_active_ind is None else max(max_abs_active_ind, day_max_ind)
                    for ind, gap in act_ind.items():
                        if max_active_industry is not None and abs(gap) > max_active_industry + tol:
                            breaches.append({"date": day, "constraint": "active_industry", "industry": ind, "actual": gap, "bound": max_active_industry})

        if size_z_by_date is not None:
            if day not in size_z_by_date:
                if max_active_size is not None:
                    breaches.append({"date": day, "constraint": "active_size_unmeasured", "reason": "missing_pit_size_map"})
            else:
                z_map = size_z_by_date[day]
                missing_size_syms = [
                    s
                    for s in active_syms
                    if s not in z_map or z_map[s] is None or not math.isfinite(float(z_map[s]))
                ]
                if missing_size_syms and max_active_size is not None:
                    breaches.append(
                        {
                            "date": day,
                            "constraint": "active_size_unmapped_symbol",
                            "missing_symbols": missing_size_syms,
                        }
                    )
                if not missing_size_syms:
                    p_size = sum(w_map.get(s, 0.0) * float(z_map[s]) for s in active_syms)
                    b_size = sum(b_norm.get(s, 0.0) * float(z_map[s]) for s in active_syms)
                    act_size = p_size - b_size
                    obs["active_size_exposure"] = round(act_size, 8)
                    max_abs_active_size = abs(act_size) if max_abs_active_size is None else max(max_abs_active_size, abs(act_size))
                    if max_active_size is not None and abs(act_size) > max_active_size + tol:
                        breaches.append({"date": day, "constraint": "active_size", "actual": act_size, "bound": max_active_size})

        observations.append(obs)

    # Compute realized annualized tracking error against benchmark returns recorded on receipt.
    prev_acct = float(receipt["protocol"]["initial_cash"])
    active_rets = []
    for row in daily:
        acct_v = float(row["account"])
        port_ret = (acct_v / prev_acct - 1.0) if prev_acct > 0.0 else 0.0
        bench_ret = float(row.get("bench") or 0.0)
        active_rets.append(port_ret - bench_ret)
        prev_acct = acct_v
    ann = float(receipt["protocol"].get("performance", {}).get("annualization", 252.0))
    realized_te = float(np.std(active_rets, ddof=1) * math.sqrt(ann)) if len(active_rets) > 1 else 0.0
    if max_tracking_error is not None and realized_te > max_tracking_error + float(tracking_error_slack) + tol:
        breaches.append(
            {
                "constraint": "realized_tracking_error",
                "actual": realized_te,
                "bound": max_tracking_error,
                "slack": float(tracking_error_slack),
            }
        )

    return {
        "kind": "index_enhanced_reconciliation",
        "observations": len(observations),
        "max_benchmark_weight_sum_err": max_weight_sum_err,
        "max_abs_active_industry": round(max_abs_active_ind, 8) if max_abs_active_ind is not None else None,
        "max_abs_active_size": round(max_abs_active_size, 8) if max_abs_active_size is not None else None,
        "realized_tracking_error": round(realized_te, 8),
        "allocation_audit_compliant": alloc_audit.get("compliant"),
        "breaches": breaches,
        "passed": len(breaches) == 0 and max_weight_sum_err <= 1e-4,
    }


# ---------------------------------------------------------------------------
# 2. Independent Borrowable Long/Short Accounting Sub-Ledger
# ---------------------------------------------------------------------------

@dataclass
class BorrowableLongShortConfig:
    initial_cash: float = 1_000_000.0
    fee_bps: float = 2.5
    slippage_bps: float = 5.0
    sell_tax: Literal["flat", "a_share"] = "a_share"
    sell_tax_bps: float = 5.0  # Statutory stamp duty on sells when sell_tax='flat'; 'a_share' applies 10 bps pre-2023-08-28, 5 bps on/after
    min_commission: float = 5.0
    day_count_basis: float = 360.0
    initial_margin_rate: float = 0.50  # Minimum equity / gross_mv required when opening new risk
    min_maintenance_margin_ratio: float = 0.30  # equity / gross_mv
    min_collateral_ratio: float = 1.30  # China 融资融券 维持担保比例: (cash + long_mv) / short_mv
    lot_size: int = 100
    allow_odd_lot_close: bool = True
    enforce_t_plus_1_long: bool = True


@dataclass
class BorrowAvailability:
    borrowable: bool = False
    max_borrow_shares: float = 0.0
    annual_borrow_rate: float = 0.08  # e.g., 8% annualized
    recall: bool = False
    halted: bool = False
    delisted: bool = False
    liquidation_price: float | None = None


@dataclass
class BorrowableLongShortLedger:
    """Independent borrowable long/short accounting sub-ledger (separate from long-only `allocation.py`)."""

    config: BorrowableLongShortConfig = field(default_factory=BorrowableLongShortConfig)
    free_cash: float = field(init=False)
    short_proceeds_by_symbol: dict[str, float] = field(default_factory=dict, init=False)
    long_shares: dict[str, float] = field(default_factory=dict, init=False)
    short_shares: dict[str, float] = field(default_factory=dict, init=False)
    last_marks: dict[str, float] = field(default_factory=dict, init=False)
    pending_recalls: set[str] = field(default_factory=set, init=False)
    fills: list[dict[str, Any]] = field(default_factory=list, init=False)
    rejected_orders: list[dict[str, Any]] = field(default_factory=list, init=False)
    borrow_fee_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    recall_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    delisting_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    margin_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    daily: list[dict[str, Any]] = field(default_factory=list, init=False)
    cumulative_trading_fees: float = field(default=0.0, init=False)
    cumulative_borrow_fees: float = field(default=0.0, init=False)

    def __post_init__(self) -> None:
        if self.config.initial_cash <= 0:
            raise Refusal("subledger_cash", "initial_cash must be positive")
        self.free_cash = float(self.config.initial_cash)

    @property
    def short_proceeds_collateral(self) -> float:
        return float(sum(self.short_proceeds_by_symbol.values()))

    def _trading_charges(self, notional: float, *, is_sell: bool, date: str | None = None) -> dict[str, float]:
        comm = max(self.config.min_commission, notional * self.config.fee_bps / 1e4) if notional > 0 else 0.0
        slip = notional * self.config.slippage_bps / 1e4
        tax_rate = sell_tax_rate(self.config.sell_tax, self.config.sell_tax_bps, date or "9999-12-31")
        tax = notional * tax_rate if is_sell else 0.0
        return {
            "commission": comm,
            "slippage": slip,
            "sell_tax": tax,
            "total_fee": comm + slip + tax,
        }

    def _round_qty(self, qty: float, *, closing_qty: float | None = None) -> float:
        if closing_qty is not None and self.config.allow_odd_lot_close and qty >= closing_qty - 1e-9:
            return float(closing_qty)
        lot = max(1, int(self.config.lot_size))
        return float(int(qty // lot) * lot)

    def _projected_margin_ok(
        self,
        *,
        delta_free_cash: float,
        delta_short_coll: float,
        delta_long_mv: float,
        delta_short_mv: float,
    ) -> bool:
        total_cash = self.free_cash + self.short_proceeds_collateral + delta_free_cash + delta_short_coll
        l_mv = sum(q * self.last_marks[s] for s, q in self.long_shares.items()) + delta_long_mv
        s_mv = sum(q * self.last_marks[s] for s, q in self.short_shares.items()) + delta_short_mv
        eq = total_cash + l_mv - s_mv
        gross_mv = l_mv + s_mv
        if eq <= 0:
            return False
        if gross_mv > 1e-12 and (eq / gross_mv) < self.config.initial_margin_rate - 1e-12:
            return False
        if s_mv > 1e-12 and ((total_cash + l_mv) / s_mv) < self.config.min_collateral_ratio - 1e-12:
            return False
        return True

    def _record_fill(
        self,
        *,
        date: str,
        instrument: str,
        action: str,  # buy_long | sell_long | short_sell | buy_to_cover
        qty: float,
        price: float,
        reason: str = "rebalance",
    ) -> dict[str, Any]:
        notional = qty * price
        is_sell = action in {"sell_long", "short_sell"}
        charges = self._trading_charges(notional, is_sell=is_sell, date=date)
        total_fee = charges["total_fee"]

        if action == "buy_long":
            self.long_shares[instrument] = self.long_shares.get(instrument, 0.0) + qty
            self.free_cash -= notional + total_fee
        elif action == "sell_long":
            held = self.long_shares.get(instrument, 0.0)
            if qty > held + 1e-9:
                raise Refusal("subledger_long_overfill", f"Cannot sell {qty} > held {held} of {instrument}")
            rem = held - qty
            if rem <= 1e-9:
                self.long_shares.pop(instrument, None)
            else:
                self.long_shares[instrument] = rem
            self.free_cash += notional - total_fee
        elif action == "short_sell":
            self.short_shares[instrument] = self.short_shares.get(instrument, 0.0) + qty
            # Short sale proceeds are locked per symbol; never cross-subsidized across unrelated short symbols!
            self.short_proceeds_by_symbol[instrument] = self.short_proceeds_by_symbol.get(instrument, 0.0) + notional
            self.free_cash -= total_fee
        elif action == "buy_to_cover":
            owed = self.short_shares.get(instrument, 0.0)
            if qty > owed + 1e-9:
                raise Refusal("subledger_short_overcover", f"Cannot cover {qty} > shorted {owed} of {instrument}")
            sym_coll = self.short_proceeds_by_symbol.get(instrument, 0.0)
            released_collateral = sym_coll if qty >= owed - 1e-9 else sym_coll * (qty / owed)
            rem_coll = sym_coll - released_collateral
            if qty >= owed - 1e-9 or rem_coll <= 1e-9:
                self.short_proceeds_by_symbol.pop(instrument, None)
            else:
                self.short_proceeds_by_symbol[instrument] = rem_coll
            # Cover losses come strictly from free_cash (never raiding another symbol's locked short proceeds).
            self.free_cash += released_collateral - notional - total_fee
            rem = owed - qty
            if rem <= 1e-9:
                self.short_shares.pop(instrument, None)
                self.pending_recalls.discard(instrument)
            else:
                self.short_shares[instrument] = rem
        else:
            raise Refusal("subledger_action", f"Unknown action {action}")

        self.cumulative_trading_fees += total_fee
        fill = {
            "date": date,
            "instrument": instrument,
            "action": action,
            "quantity": qty,
            "price": price,
            "notional": notional,
            "commission": charges["commission"],
            "slippage": charges["slippage"],
            "sell_tax": charges["sell_tax"],
            "total_fee": total_fee,
            "reason": reason,
        }
        self.fills.append(fill)
        return fill

    def step_day(
        self,
        *,
        date: str,
        open_prices: dict[str, float],
        close_prices: dict[str, float],
        pit_borrow: dict[str, BorrowAvailability],
        orders: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Advance one trading session:
          1) Delisting settlements at opening liquidation price (for both longs & shorts).
          2) Forced recalls on borrowed shorts (covers at open if tradable; queues if halted).
          3) Execute strategy orders subject to buying power, initial margin, T+1 long lock, PIT borrowable list,
             max_borrow_shares, and halts.
          4) Accrue daily borrow fees at close mark on end-of-day short positions.
          5) Check maintenance margin & collateral ratio; execute forced deleveraging on short AND long books if breached.
          6) Record end-of-day conservation snapshot.
        """
        for sym, px in open_prices.items():
            if px is not None and math.isfinite(px) and px > 0:
                self.last_marks[sym] = float(px)

        # 1) Delisting settlements
        all_held = sorted(set(self.long_shares) | set(self.short_shares))
        for sym in all_held:
            avail = pit_borrow.get(sym, BorrowAvailability())
            if not avail.delisted:
                continue
            liq_px = float(avail.liquidation_price if avail.liquidation_price is not None else self.last_marks.get(sym, 0.0))
            if liq_px < 0 or not math.isfinite(liq_px):
                raise Refusal("subledger_liquidation_price", f"Invalid liquidation price for {sym}")
            if sym in self.long_shares:
                qty = self.long_shares.pop(sym)
                cash_flow = qty * liq_px
                self.free_cash += cash_flow
                self.delisting_events.append(
                    {"date": date, "instrument": sym, "side": "long", "quantity": qty, "liquidation_price": liq_px, "cash_flow": cash_flow}
                )
            if sym in self.short_shares:
                qty = self.short_shares.pop(sym)
                self.pending_recalls.discard(sym)
                cash_out = qty * liq_px
                released = self.short_proceeds_by_symbol.pop(sym, 0.0)
                self.free_cash += released - cash_out
                self.delisting_events.append(
                    {"date": date, "instrument": sym, "side": "short", "quantity": qty, "liquidation_price": liq_px, "cash_flow": -cash_out}
                )

        # 2) Forced recalls on open shorts (strictly PIT)
        for sym in sorted(list(self.short_shares)):
            avail = pit_borrow.get(sym, BorrowAvailability())
            if avail.recall:
                self.pending_recalls.add(sym)
            if sym in self.pending_recalls:
                px = open_prices.get(sym)
                if avail.halted or px is None or not math.isfinite(px) or px <= 0:
                    self.recall_events.append(
                        {"date": date, "instrument": sym, "status": "pending_halted", "remaining_short": self.short_shares[sym]}
                    )
                else:
                    qty = self.short_shares[sym]
                    fill = self._record_fill(date=date, instrument=sym, action="buy_to_cover", qty=qty, price=float(px), reason="forced_recall")
                    self.recall_events.append(
                        {"date": date, "instrument": sym, "status": "closed", "covered_qty": qty, "price": float(px), "total_fee": fill["total_fee"]}
                    )

        # 3) Strategy orders (respecting halts, delists, buying power, initial margin, T+1 long lock, PIT borrowable list, caps)
        bought_long_today: dict[str, float] = {}
        for order in orders or ():
            sym = str(order["instrument"])
            action = str(order["action"])
            req_qty = float(order["quantity"])
            if req_qty <= 0:
                continue
            avail = pit_borrow.get(sym, BorrowAvailability())
            px = open_prices.get(sym)
            if avail.delisted:
                self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "delisted"})
                continue
            if avail.halted or px is None or not math.isfinite(px) or px <= 0:
                self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "halted_or_unquoted"})
                continue

            if action == "short_sell":
                if not avail.borrowable or avail.recall or avail.max_borrow_shares <= 0:
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "not_borrowable"})
                    continue
                cur_short = self.short_shares.get(sym, 0.0)
                headroom = max(0.0, float(avail.max_borrow_shares) - cur_short)
                capped = min(req_qty, headroom)
                qty = self._round_qty(capped)
                if qty <= 0:
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "borrow_limit_exhausted"})
                    continue
                notional = qty * float(px)
                fee = self._trading_charges(notional, is_sell=True, date=date)["total_fee"]
                if fee > self.free_cash + 1e-9 or not self._projected_margin_ok(
                    delta_free_cash=-fee, delta_short_coll=notional, delta_long_mv=0.0, delta_short_mv=notional
                ):
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "insufficient_initial_margin"})
                    continue
                if qty < req_qty - 1e-9:
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "filled": qty, "reason": "capped_borrow_limit"})
                self._record_fill(date=date, instrument=sym, action="short_sell", qty=qty, price=float(px))
            elif action == "buy_to_cover":
                owed = self.short_shares.get(sym, 0.0)
                qty = self._round_qty(min(req_qty, owed), closing_qty=owed)
                if qty > 0:
                    self._record_fill(date=date, instrument=sym, action="buy_to_cover", qty=qty, price=float(px))
            elif action == "sell_long":
                held = self.long_shares.get(sym, 0.0)
                sellable = max(0.0, held - (bought_long_today.get(sym, 0.0) if self.config.enforce_t_plus_1_long else 0.0))
                if req_qty > sellable + 1e-9:
                    self.rejected_orders.append(
                        {"date": date, "instrument": sym, "action": action, "requested": req_qty, "sellable": sellable, "reason": "t_plus_1_locked" if held > sellable + 1e-9 else "insufficient_long_shares"}
                    )
                qty = self._round_qty(min(req_qty, sellable), closing_qty=sellable if sellable >= held - 1e-9 else None)
                if qty > 0:
                    self._record_fill(date=date, instrument=sym, action="sell_long", qty=qty, price=float(px))
            elif action == "buy_long":
                qty = self._round_qty(req_qty)
                if qty <= 0:
                    continue
                notional = qty * float(px)
                fee = self._trading_charges(notional, is_sell=False, date=date)["total_fee"]
                if notional + fee > self.free_cash + 1e-9:
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "insufficient_buying_power"})
                    continue
                if not self._projected_margin_ok(
                    delta_free_cash=-(notional + fee), delta_short_coll=0.0, delta_long_mv=notional, delta_short_mv=0.0
                ):
                    self.rejected_orders.append({"date": date, "instrument": sym, "action": action, "requested": req_qty, "reason": "insufficient_initial_margin"})
                    continue
                self._record_fill(date=date, instrument=sym, action="buy_long", qty=qty, price=float(px))
                bought_long_today[sym] = bought_long_today.get(sym, 0.0) + qty
            else:
                raise Refusal("subledger_action", f"Unknown order action {action}")

        # Update close marks (halted stocks stay at last known mark!)
        for sym, px in close_prices.items():
            if px is not None and math.isfinite(px) and px > 0:
                self.last_marks[sym] = float(px)

        # 4) Daily borrow fee accrual at close mark
        daily_borrow_fee = 0.0
        for sym in sorted(self.short_shares):
            qty = self.short_shares[sym]
            mark = self.last_marks[sym]
            avail = pit_borrow.get(sym, BorrowAvailability())
            rate = float(avail.annual_borrow_rate)
            fee = qty * mark * (rate / float(self.config.day_count_basis))
            self.free_cash -= fee
            daily_borrow_fee += fee
            self.cumulative_borrow_fees += fee
            self.borrow_fee_events.append(
                {
                    "date": date,
                    "instrument": sym,
                    "short_shares": qty,
                    "mark_price": mark,
                    "annual_borrow_rate": rate,
                    "day_count_basis": self.config.day_count_basis,
                    "fee": fee,
                }
            )

        # 5) Maintenance margin & collateral ratio enforcement (forced cover on shorts AND forced deleveraging on longs!)
        def _valuation() -> tuple[float, float, float, float, float, float]:
            total_cash = self.free_cash + self.short_proceeds_collateral
            l_mv = sum(q * self.last_marks[s] for s, q in self.long_shares.items())
            s_mv = sum(q * self.last_marks[s] for s, q in self.short_shares.items())
            eq = total_cash + l_mv - s_mv
            gross_mv = l_mv + s_mv
            mmr = (eq / gross_mv) if gross_mv > 1e-12 else 1.0
            return total_cash, l_mv, s_mv, eq, gross_mv, mmr

        total_cash, long_mv, short_mv, equity, gross_mv, mmr = _valuation()
        coll_ratio = ((total_cash + long_mv) / short_mv) if short_mv > 1e-12 else None

        breached_mmr = gross_mv > 1e-12 and mmr < self.config.min_maintenance_margin_ratio - 1e-12
        breached_coll = coll_ratio is not None and coll_ratio < self.config.min_collateral_ratio - 1e-12
        if breached_mmr or breached_coll:
            # First force-cover tradable short positions (largest MV first).
            for sym in sorted(list(self.short_shares), key=lambda s: self.short_shares[s] * self.last_marks[s], reverse=True):
                avail = pit_borrow.get(sym, BorrowAvailability())
                px = close_prices.get(sym)
                if avail.halted or avail.delisted or px is None or not math.isfinite(px) or px <= 0:
                    continue
                qty = self.short_shares[sym]
                fill = self._record_fill(date=date, instrument=sym, action="buy_to_cover", qty=qty, price=float(px), reason="margin_call_forced_cover")
                self.margin_events.append(
                    {
                        "date": date,
                        "event": "margin_call_forced_cover",
                        "instrument": sym,
                        "covered_qty": qty,
                        "price": float(px),
                        "total_fee": fill["total_fee"],
                        "pre_mmr": mmr,
                        "pre_collateral_ratio": coll_ratio,
                    }
                )
                total_cash, long_mv, short_mv, equity, gross_mv, mmr = _valuation()
                coll_ratio = ((total_cash + long_mv) / short_mv) if short_mv > 1e-12 else None
                if (gross_mv <= 1e-12 or mmr >= self.config.min_maintenance_margin_ratio) and (
                    coll_ratio is None or coll_ratio >= self.config.min_collateral_ratio
                ):
                    break

            # If MMR is STILL breached (e.g. deficit free_cash against remaining long book), force-liquidate sellable longs!
            if gross_mv > 1e-12 and mmr < self.config.min_maintenance_margin_ratio - 1e-12:
                for sym in sorted(list(self.long_shares), key=lambda s: self.long_shares[s] * self.last_marks[s], reverse=True):
                    avail = pit_borrow.get(sym, BorrowAvailability())
                    px = close_prices.get(sym)
                    if avail.halted or avail.delisted or px is None or not math.isfinite(px) or px <= 0:
                        continue
                    held = self.long_shares[sym]
                    sellable = max(0.0, held - (bought_long_today.get(sym, 0.0) if self.config.enforce_t_plus_1_long else 0.0))
                    if sellable <= 1e-9:
                        continue
                    fill = self._record_fill(date=date, instrument=sym, action="sell_long", qty=sellable, price=float(px), reason="margin_call_forced_liquidate_long")
                    self.margin_events.append(
                        {
                            "date": date,
                            "event": "margin_call_forced_liquidate_long",
                            "instrument": sym,
                            "sold_qty": sellable,
                            "price": float(px),
                            "total_fee": fill["total_fee"],
                            "pre_mmr": mmr,
                        }
                    )
                    total_cash, long_mv, short_mv, equity, gross_mv, mmr = _valuation()
                    coll_ratio = ((total_cash + long_mv) / short_mv) if short_mv > 1e-12 else None
                    if gross_mv <= 1e-12 or mmr >= self.config.min_maintenance_margin_ratio:
                        break

        gross_exp = (long_mv + short_mv) / equity if equity > 1e-12 else None
        net_exp = (long_mv - short_mv) / equity if equity > 1e-12 else None
        snap = {
            "date": date,
            "free_cash": self.free_cash,
            "short_proceeds_collateral": self.short_proceeds_collateral,
            "short_proceeds_by_symbol": dict(sorted(self.short_proceeds_by_symbol.items())),
            "total_cash": total_cash,
            "long_mv": long_mv,
            "short_mv": short_mv,
            "equity": equity,
            "gross_exposure": gross_exp,
            "net_exposure": net_exp,
            "maintenance_margin_ratio": mmr if gross_mv > 1e-12 else None,
            "collateral_ratio": coll_ratio,
            "daily_borrow_fee": daily_borrow_fee,
            "long_positions": dict(sorted(self.long_shares.items())),
            "short_positions": dict(sorted(self.short_shares.items())),
            "marks": {s: self.last_marks[s] for s in sorted(set(self.long_shares) | set(self.short_shares))},
        }
        self.daily.append(snap)
        return snap

    def receipt(self) -> dict[str, Any]:
        return {
            "kind": "borrowable_long_short_subledger",
            "config": {
                "initial_cash": self.config.initial_cash,
                "fee_bps": self.config.fee_bps,
                "slippage_bps": self.config.slippage_bps,
                "sell_tax": self.config.sell_tax,
                "sell_tax_bps": self.config.sell_tax_bps,
                "min_commission": self.config.min_commission,
                "day_count_basis": self.config.day_count_basis,
                "initial_margin_rate": self.config.initial_margin_rate,
                "min_maintenance_margin_ratio": self.config.min_maintenance_margin_ratio,
                "min_collateral_ratio": self.config.min_collateral_ratio,
                "lot_size": self.config.lot_size,
                "enforce_t_plus_1_long": self.config.enforce_t_plus_1_long,
            },
            "daily": self.daily,
            "fills": self.fills,
            "rejected_orders": self.rejected_orders,
            "borrow_fee_events": self.borrow_fee_events,
            "recall_events": self.recall_events,
            "delisting_events": self.delisting_events,
            "margin_events": self.margin_events,
            "cumulative_trading_fees": self.cumulative_trading_fees,
            "cumulative_borrow_fees": self.cumulative_borrow_fees,
        }


def reconcile_long_short_ledger(
    receipt: dict[str, Any],
    pit_borrow_by_date: dict[str, dict[str, BorrowAvailability | dict[str, Any]]] | None = None,
    *,
    tol: float = CONSERVATION_TOL,
) -> dict[str, Any]:
    """Independent conservation reconciler for `BorrowableLongShortLedger` receipts.
    Replays cash, long shares, short shares, borrow fees, trading fees, delisting flows,
    and equity identity from scratch and verifies all residuals <= 1e-6."""
    cfg = receipt["config"]
    sell_tax_mode = str(cfg.get("sell_tax", "a_share"))
    cash = float(cfg["initial_cash"])
    long_pos: dict[str, float] = {}
    short_pos: dict[str, float] = {}
    cum_trade_fee = 0.0
    cum_borrow_fee = 0.0

    fills_by_day: dict[str, list[dict[str, Any]]] = {}
    for f in receipt.get("fills", []):
        fills_by_day.setdefault(f["date"], []).append(f)
    bf_by_day: dict[str, list[dict[str, Any]]] = {}
    for b in receipt.get("borrow_fee_events", []):
        bf_by_day.setdefault(b["date"], []).append(b)
    dl_by_day: dict[str, list[dict[str, Any]]] = {}
    for d in receipt.get("delisting_events", []):
        dl_by_day.setdefault(d["date"], []).append(d)

    max_cash_res = 0.0
    max_long_res = 0.0
    max_short_res = 0.0
    max_fee_res = 0.0
    max_bf_res = 0.0
    max_eq_res = 0.0
    violations: list[dict[str, Any]] = []

    def _norm_pit(raw_day: dict[str, Any]) -> dict[str, BorrowAvailability]:
        out: dict[str, BorrowAvailability] = {}
        for s, val in raw_day.items():
            if isinstance(val, BorrowAvailability):
                out[s] = val
            elif isinstance(val, dict):
                out[s] = BorrowAvailability(
                    borrowable=bool(val.get("borrowable", False)),
                    max_borrow_shares=float(val.get("max_borrow_shares", 0.0)),
                    annual_borrow_rate=float(val.get("annual_borrow_rate", 0.08)),
                    recall=bool(val.get("recall", False)),
                    halted=bool(val.get("halted", False)),
                    delisted=bool(val.get("delisted", False)),
                    liquidation_price=(
                        None if val.get("liquidation_price") is None else float(val["liquidation_price"])
                    ),
                )
        return out

    margin_reasons = {"margin_call_forced_cover", "margin_call_forced_liquidate_long"}

    for row in receipt["daily"]:
        day = row["date"]
        pit_day = _norm_pit((pit_borrow_by_date or {}).get(day, {}))

        for dl in dl_by_day.get(day, []):
            sym = dl["instrument"]
            qty = float(dl["quantity"])
            cf = float(dl["cash_flow"])
            cash += cf
            if dl["side"] == "long":
                long_pos[sym] = long_pos.get(sym, 0.0) - qty
                if abs(long_pos[sym]) <= 1e-9:
                    long_pos.pop(sym, None)
            else:
                short_pos[sym] = short_pos.get(sym, 0.0) - qty
                if abs(short_pos[sym]) <= 1e-9:
                    short_pos.pop(sym, None)

        bought_long_today: dict[str, float] = {}
        enforce_t1 = bool(cfg.get("enforce_t_plus_1_long", True))
        tax_rate = sell_tax_rate(sell_tax_mode, float(cfg["sell_tax_bps"]), day)

        def _replay_fill(fill: dict[str, Any]) -> None:
            nonlocal cash, cum_trade_fee, max_fee_res
            sym = fill["instrument"]
            action = fill["action"]
            qty = float(fill["quantity"])
            px = float(fill["price"])
            notional = qty * px
            is_sell = action in {"sell_long", "short_sell"}
            exp_comm = max(float(cfg["min_commission"]), notional * float(cfg["fee_bps"]) / 1e4) if notional > 0 else 0.0
            exp_slip = notional * float(cfg["slippage_bps"]) / 1e4
            exp_tax = notional * tax_rate if is_sell else 0.0
            exp_fee = exp_comm + exp_slip + exp_tax
            max_fee_res = max(max_fee_res, abs(exp_fee - float(fill["total_fee"])))

            if sym in pit_day:
                if pit_day[sym].delisted:
                    violations.append({"date": day, "instrument": sym, "violation": "traded_while_delisted"})
                if pit_day[sym].halted:
                    violations.append({"date": day, "instrument": sym, "violation": "traded_while_halted"})
                if action == "short_sell" and not pit_day[sym].borrowable:
                    violations.append({"date": day, "instrument": sym, "violation": "shorted_non_borrowable"})

            if action == "buy_long":
                long_pos[sym] = long_pos.get(sym, 0.0) + qty
                bought_long_today[sym] = bought_long_today.get(sym, 0.0) + qty
                cash -= notional + exp_fee
            elif action == "sell_long":
                if enforce_t1:
                    sellable = max(0.0, long_pos.get(sym, 0.0) - bought_long_today.get(sym, 0.0))
                    if qty > sellable + 1e-9:
                        violations.append({"date": day, "instrument": sym, "violation": "t_plus_1_long_sell"})
                long_pos[sym] = long_pos.get(sym, 0.0) - qty
                if abs(long_pos[sym]) <= 1e-9:
                    long_pos.pop(sym, None)
                cash += notional - exp_fee
            elif action == "short_sell":
                short_pos[sym] = short_pos.get(sym, 0.0) + qty
                if sym in pit_day and short_pos[sym] > float(pit_day[sym].max_borrow_shares) + tol:
                    violations.append({"date": day, "instrument": sym, "violation": "exceeded_max_borrow_shares"})
                cash += notional - exp_fee
            elif action == "buy_to_cover":
                short_pos[sym] = short_pos.get(sym, 0.0) - qty
                if abs(short_pos[sym]) <= 1e-9:
                    short_pos.pop(sym, None)
                cash -= notional + exp_fee
            cum_trade_fee += exp_fee

        day_fills = fills_by_day.get(day, [])
        pre_margin_fills = [f for f in day_fills if f.get("reason") not in margin_reasons]
        margin_fills = [f for f in day_fills if f.get("reason") in margin_reasons]
        for fill in pre_margin_fills:
            _replay_fill(fill)

        # Verify daily borrow fees strictly against independently replayed pre-margin short_pos!
        bf_events = bf_by_day.get(day, [])
        bf_by_sym: dict[str, dict[str, Any]] = {}
        for bf in bf_events:
            sym = bf["instrument"]
            if sym in bf_by_sym:
                violations.append({"date": day, "instrument": sym, "violation": "duplicate_borrow_fee_event"})
            bf_by_sym[sym] = bf
        for sym, replayed_qty in sorted(short_pos.items()):
            if replayed_qty <= tol:
                continue
            bf = bf_by_sym.get(sym)
            if bf is None:
                violations.append({"date": day, "instrument": sym, "violation": "missing_borrow_fee_event"})
                continue
            if abs(float(bf["short_shares"]) - replayed_qty) > tol:
                violations.append({"date": day, "instrument": sym, "violation": "borrow_fee_short_shares_mismatch"})
            rate = float(pit_day[sym].annual_borrow_rate) if sym in pit_day else float(bf["annual_borrow_rate"])
            if sym in pit_day and abs(float(bf["annual_borrow_rate"]) - rate) > 1e-9:
                violations.append({"date": day, "instrument": sym, "violation": "borrow_rate_mismatch"})
            exp_bf = replayed_qty * float(bf["mark_price"]) * (rate / float(cfg["day_count_basis"]))
            max_bf_res = max(max_bf_res, abs(exp_bf - float(bf["fee"])))
            cash -= exp_bf
            cum_borrow_fee += exp_bf
        for sym, bf in sorted(bf_by_sym.items()):
            if short_pos.get(sym, 0.0) <= tol:
                violations.append({"date": day, "instrument": sym, "violation": "unexpected_borrow_fee_event"})

        for fill in margin_fills:
            _replay_fill(fill)

        # Verify unresolved recalls at end-of-day (tradable recalled shorts must have been closed).
        for sym, qty in short_pos.items():
            if qty > tol and sym in pit_day:
                avail = pit_day[sym]
                if avail.recall and not avail.halted and not avail.delisted:
                    violations.append({"date": day, "instrument": sym, "violation": "unresolved_recall"})

        max_cash_res = max(max_cash_res, abs(cash - float(row["total_cash"])))
        rep_long = row["long_positions"]
        rep_short = row["short_positions"]
        for sym in set(long_pos) | set(rep_long):
            max_long_res = max(max_long_res, abs(long_pos.get(sym, 0.0) - float(rep_long.get(sym, 0.0))))
        for sym in set(short_pos) | set(rep_short):
            max_short_res = max(max_short_res, abs(short_pos.get(sym, 0.0) - float(rep_short.get(sym, 0.0))))

        marks = row["marks"]
        recomp_lmv = sum(q * float(marks[s]) for s, q in long_pos.items())
        recomp_smv = sum(q * float(marks[s]) for s, q in short_pos.items())
        recomp_eq = cash + recomp_lmv - recomp_smv
        max_eq_res = max(max_eq_res, abs(recomp_eq - float(row["equity"])))

    cum_trade_res = abs(cum_trade_fee - float(receipt["cumulative_trading_fees"]))
    cum_bf_res = abs(cum_borrow_fee - float(receipt["cumulative_borrow_fees"]))
    max_fee_res = max(max_fee_res, cum_trade_res)
    max_bf_res = max(max_bf_res, cum_bf_res)

    passed = (
        max_cash_res <= tol
        and max_long_res <= tol
        and max_short_res <= tol
        and max_fee_res <= tol
        and max_bf_res <= tol
        and max_eq_res <= tol
        and len(violations) == 0
    )
    return {
        "kind": "borrowable_long_short_reconciliation",
        "days_checked": len(receipt["daily"]),
        "max_cash_residual": max_cash_res,
        "max_long_position_residual": max_long_res,
        "max_short_position_residual": max_short_res,
        "max_trading_fee_residual": max_fee_res,
        "max_borrow_fee_residual": max_bf_res,
        "max_equity_residual": max_eq_res,
        "violations": violations,
        "passed": passed,
    }


# ---------------------------------------------------------------------------
# 3. Independent A-Share Stock-Index Futures Overlay Sub-Ledger
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class FuturesContractSpec:
    code: str
    product: str  # "IC", "IM", "IF", "IH"
    multiplier: float = 200.0
    initial_margin_rate: float = 0.12
    maintenance_margin_rate: float = 0.10
    open_fee_bps: float = 0.23
    close_fee_bps: float = 0.23
    close_today_fee_bps: float = 2.3  # CFFEX elevated intraday close-today fee
    slippage_bps: float = 0.5
    expiry_date: str = ""

    def __post_init__(self) -> None:
        if self.product not in DEFAULT_FUTURES_MULTIPLIERS:
            raise Refusal("futures_product", f"Unsupported A-share futures product {self.product}")
        if self.multiplier <= 0 or not (0 < self.maintenance_margin_rate <= self.initial_margin_rate <= 1.0):
            raise Refusal("futures_margin_spec", "Invalid futures multiplier or margin rate hierarchy")


@dataclass
class FuturesOverlayConfig:
    initial_equity_cash: float = 8_000_000.0
    initial_futures_cash: float = 2_000_000.0
    equity_fee_bps: float = 2.5
    equity_slippage_bps: float = 5.0
    equity_sell_tax: Literal["flat", "a_share"] = "a_share"
    equity_sell_tax_bps: float = 5.0
    equity_min_commission: float = 5.0
    equity_lot_size: int = 100
    auto_sweep_equity_cash_on_margin_call: bool = True


@dataclass
class IndexFuturesOverlayLedger:
    """Independent A-share T+1 Equity + T+0 Stock-Index Futures (IC/IM/IF/IH) Overlay Sub-Ledger."""

    config: FuturesOverlayConfig = field(default_factory=FuturesOverlayConfig)
    contracts: dict[str, FuturesContractSpec] = field(default_factory=dict)
    equity_cash: float = field(init=False)
    futures_margin_cash: float = field(init=False)
    equity_shares: dict[str, float] = field(default_factory=dict, init=False)
    equity_marks: dict[str, float] = field(default_factory=dict, init=False)
    futures_positions: dict[str, int] = field(default_factory=dict, init=False)  # signed integer contracts
    prev_futures_settle: dict[str, float] = field(default_factory=dict, init=False)
    last_futures_marks: dict[str, float] = field(default_factory=dict, init=False)
    equity_fills: list[dict[str, Any]] = field(default_factory=list, init=False)
    futures_fills: list[dict[str, Any]] = field(default_factory=list, init=False)
    rejected_orders: list[dict[str, Any]] = field(default_factory=list, init=False)
    transfer_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    rollover_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    margin_events: list[dict[str, Any]] = field(default_factory=list, init=False)
    daily: list[dict[str, Any]] = field(default_factory=list, init=False)
    cumulative_equity_fees: float = field(default=0.0, init=False)
    cumulative_futures_fees: float = field(default=0.0, init=False)
    cumulative_mtm_pnl: float = field(default=0.0, init=False)
    cumulative_rollover_basis_cost: float = field(default=0.0, init=False)

    def __post_init__(self) -> None:
        if self.config.initial_equity_cash < 0 or self.config.initial_futures_cash < 0 or (
            self.config.initial_equity_cash + self.config.initial_futures_cash <= 0
        ):
            raise Refusal("overlay_cash", "Combined initial cash must be positive")
        self.equity_cash = float(self.config.initial_equity_cash)
        self.futures_margin_cash = float(self.config.initial_futures_cash)

    def register_contract(self, spec: FuturesContractSpec) -> None:
        self.contracts[spec.code] = spec

    def _required_initial_margin(
        self,
        positions: dict[str, int] | None = None,
        marks: dict[str, float] | None = None,
    ) -> float:
        pos = self.futures_positions if positions is None else positions
        req = 0.0
        for code, qty in pos.items():
            if qty == 0:
                continue
            spec = self.contracts[code]
            px = None
            if marks and code in marks:
                px = float(marks[code])
            elif code in self.last_futures_marks:
                px = float(self.last_futures_marks[code])
            elif code in self.prev_futures_settle:
                px = float(self.prev_futures_settle[code])
            if px is None or not math.isfinite(px) or px <= 0:
                raise Refusal("futures_margin_mark", f"Missing mark price for live futures contract {code}")
            req += float(abs(qty)) * px * spec.multiplier * spec.initial_margin_rate
        return req

    def transfer_cash(self, date: str, *, from_book: str, to_book: str, amount: float, reason: str = "manual") -> dict[str, Any]:
        if from_book == to_book or {from_book, to_book} != {"equity", "futures"}:
            raise Refusal("overlay_transfer", "Transfers must move between 'equity' and 'futures'")
        amt = float(amount)
        if not math.isfinite(amt) or amt <= 0:
            raise Refusal("overlay_transfer", "Transfer amount must be positive")
        if from_book == "equity":
            if amt > self.equity_cash + 1e-9:
                raise Refusal("overlay_transfer", "Insufficient equity cash for transfer")
            self.equity_cash -= amt
            self.futures_margin_cash += amt
        else:
            withdrawable = max(0.0, self.futures_margin_cash - self._required_initial_margin())
            if amt > withdrawable + 1e-9:
                raise Refusal(
                    "overlay_transfer",
                    f"Insufficient excess futures margin cash for transfer (requested {amt}, withdrawable {withdrawable})",
                )
            self.futures_margin_cash -= amt
            self.equity_cash += amt
        evt = {"date": date, "from_book": from_book, "to_book": to_book, "amount": amt, "reason": reason}
        self.transfer_events.append(evt)
        return evt

    def _equity_fee(self, notional: float, *, is_sell: bool, date: str | None = None) -> dict[str, float]:
        comm = max(self.config.equity_min_commission, notional * self.config.equity_fee_bps / 1e4) if notional > 0 else 0.0
        slip = notional * self.config.equity_slippage_bps / 1e4
        tax_rate = sell_tax_rate(self.config.equity_sell_tax, self.config.equity_sell_tax_bps, date or "9999-12-31")
        tax = notional * tax_rate if is_sell else 0.0
        return {"commission": comm, "slippage": slip, "sell_tax": tax, "total_fee": comm + slip + tax}

    def _futures_fee(self, spec: FuturesContractSpec, contracts_abs: int, price: float, *, close_today: bool, is_open: bool) -> dict[str, float]:
        notional = float(contracts_abs) * price * spec.multiplier
        fee_bps = spec.open_fee_bps if is_open else (spec.close_today_fee_bps if close_today else spec.close_fee_bps)
        comm = notional * fee_bps / 1e4
        slip = notional * spec.slippage_bps / 1e4
        return {"notional": notional, "commission": comm, "slippage": slip, "total_fee": comm + slip}

    def step_day(
        self,
        *,
        date: str,
        equity_open: dict[str, float],
        equity_close: dict[str, float],
        futures_open: dict[str, float],
        futures_settle: dict[str, float],
        equity_orders: list[dict[str, Any]] | None = None,
        futures_orders: list[dict[str, Any]] | None = None,
        rollovers: list[dict[str, Any]] | None = None,
        transfers: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Advance one trading session with strict T+1 equity / T+0 futures separation & daily MTM settlement."""
        # Update opening futures marks BEFORE transfers & orders so margin affordability checks use fresh marks.
        for code, px in futures_open.items():
            if px is not None and math.isfinite(px) and px > 0:
                self.last_futures_marks[code] = float(px)

        # 0) Explicit cash transfers
        for tr in transfers or ():
            self.transfer_cash(date, from_book=tr["from_book"], to_book=tr["to_book"], amount=float(tr["amount"]), reason=tr.get("reason", "rebalance"))

        # 1) Equity T+1 sub-book orders (strict cash affordability & T+1 lock on same-day buys!)
        bought_today: dict[str, float] = {}
        for order in equity_orders or ():
            sym = str(order["instrument"])
            side = str(order["side"])
            qty = float(order["quantity"])
            px = equity_open.get(sym)
            if qty <= 0 or px is None or not math.isfinite(px) or px <= 0:
                continue
            if side == "buy":
                lot = max(1, int(self.config.equity_lot_size))
                sized = float(int(qty // lot) * lot)
                if sized <= 0:
                    continue
                notional = sized * float(px)
                charges = self._equity_fee(notional, is_sell=False, date=date)
                if notional + charges["total_fee"] > self.equity_cash + 1e-9:
                    self.rejected_orders.append(
                        {"date": date, "book": "equity", "instrument": sym, "side": "buy", "requested": sized, "reason": "insufficient_equity_cash"}
                    )
                    continue
                self.equity_cash -= notional + charges["total_fee"]
                self.equity_shares[sym] = self.equity_shares.get(sym, 0.0) + sized
                bought_today[sym] = bought_today.get(sym, 0.0) + sized
                self.cumulative_equity_fees += charges["total_fee"]
                self.equity_fills.append({"date": date, "instrument": sym, "side": "buy", "quantity": sized, "price": float(px), "notional": notional, **charges})
            elif side == "sell":
                held = self.equity_shares.get(sym, 0.0)
                sellable = max(0.0, held - bought_today.get(sym, 0.0))
                if qty > sellable + 1e-9:
                    self.rejected_orders.append(
                        {"date": date, "book": "equity", "instrument": sym, "side": "sell", "requested": qty, "sellable": sellable, "reason": "t_plus_1_locked" if held > sellable + 1e-9 else "insufficient_equity_shares"}
                    )
                    qty = sellable
                if qty <= 1e-9:
                    continue
                notional = qty * float(px)
                charges = self._equity_fee(notional, is_sell=True, date=date)
                self.equity_cash += notional - charges["total_fee"]
                rem = held - qty
                if rem <= 1e-9:
                    self.equity_shares.pop(sym, None)
                else:
                    self.equity_shares[sym] = rem
                self.cumulative_equity_fees += charges["total_fee"]
                self.equity_fills.append({"date": date, "instrument": sym, "side": "sell", "quantity": qty, "price": float(px), "notional": notional, **charges})
            else:
                raise Refusal("overlay_equity_side", f"Unsupported equity side {side}")

        for sym, px in equity_close.items():
            if px is not None and math.isfinite(px) and px > 0:
                self.equity_marks[sym] = float(px)

        # 2) Futures T+0 sub-book orders + rollovers
        # Snapshot start-of-day contracts BEFORE today's trades for exact daily MTM variation margin.
        start_contracts = dict(self.futures_positions)
        opened_today_signed: dict[str, int] = {}
        day_futures_fills: list[dict[str, Any]] = []

        def _exec_futures_trade(code: str, delta_qty: int, fill_price: float, *, reason: str = "hedge") -> dict[str, Any]:
            if code not in self.contracts:
                raise Refusal("futures_unknown_contract", f"Contract {code} not registered")
            if type(delta_qty) is not int or delta_qty == 0:
                raise Refusal("futures_integer_contracts", "Futures contract quantities must be non-zero integers")
            spec = self.contracts[code]
            cur = self.futures_positions.get(code, 0)
            # Determine how many contracts close existing position (and whether intraday close-today!) vs open new.
            closing_abs = 0
            if cur != 0 and (cur > 0) != (delta_qty > 0):
                closing_abs = min(abs(cur), abs(delta_qty))
            opening_abs = abs(delta_qty) - closing_abs

            # Intraday close-today count: contracts opened earlier today in the opposite direction of delta_qty.
            opened_same_side = opened_today_signed.get(code, 0)
            close_today_abs = 0
            if closing_abs > 0 and opened_same_side != 0 and (opened_same_side > 0) != (delta_qty > 0):
                close_today_abs = min(closing_abs, abs(opened_same_side))
            close_hist_abs = closing_abs - close_today_abs

            fee_total = 0.0
            comm_total = 0.0
            slip_total = 0.0
            for qty_part, is_open_flag, ct_flag in (
                (opening_abs, True, False),
                (close_hist_abs, False, False),
                (close_today_abs, False, True),
            ):
                if qty_part > 0:
                    ch = self._futures_fee(spec, qty_part, fill_price, close_today=ct_flag, is_open=is_open_flag)
                    comm_total += ch["commission"]
                    slip_total += ch["slippage"]
                    fee_total += ch["total_fee"]

            self.futures_margin_cash -= fee_total
            self.cumulative_futures_fees += fee_total
            new_pos = cur + delta_qty
            if new_pos == 0:
                self.futures_positions.pop(code, None)
            else:
                self.futures_positions[code] = new_pos
            # Track intraday net opened for subsequent T+0 close-today fee calculation.
            if close_today_abs > 0:
                sign_open = 1 if opened_same_side > 0 else -1
                opened_today_signed[code] = opened_same_side - sign_open * close_today_abs
            if opening_abs > 0:
                sign_new = 1 if delta_qty > 0 else -1
                opened_today_signed[code] = opened_today_signed.get(code, 0) + sign_new * opening_abs

            rec = {
                "date": date,
                "contract": code,
                "product": spec.product,
                "multiplier": spec.multiplier,
                "delta_contracts": delta_qty,
                "price": float(fill_price),
                "notional": float(abs(delta_qty)) * float(fill_price) * spec.multiplier,
                "opening_contracts": opening_abs,
                "close_hist_contracts": close_hist_abs,
                "close_today_contracts": close_today_abs,
                "commission": comm_total,
                "slippage": slip_total,
                "total_fee": fee_total,
                "reason": reason,
            }
            self.futures_fills.append(rec)
            day_futures_fills.append(rec)
            return rec

        # Explicit contract rollovers (close expiring contract, open next contract, record rollover basis cost!)
        for roll in rollovers or ():
            old_code = str(roll["old_contract"])
            new_code = str(roll["new_contract"])
            cur_qty = self.futures_positions.get(old_code, 0)
            if cur_qty == 0:
                continue
            old_px = float(roll.get("old_price", futures_open[old_code]))
            new_px = float(roll.get("new_price", futures_open[new_code]))
            spec_old = self.contracts[old_code]
            spec_new = self.contracts[new_code]
            if spec_old.multiplier != spec_new.multiplier:
                raise Refusal("futures_rollover", "Rollover contracts must share the same multiplier")
            f_close = _exec_futures_trade(old_code, -cur_qty, old_px, reason="rollover_close")
            f_open = _exec_futures_trade(new_code, cur_qty, new_px, reason="rollover_open")
            # Positive basis cost for a short hedger (`cur_qty < 0`) in backwardation (`new_px < old_px`):
            # short buys back higher old contract & sells lower new contract -> cost = (-cur_qty) * (old_px - new_px) * mult.
            basis_cost = float(-cur_qty) * (old_px - new_px) * spec_old.multiplier
            self.cumulative_rollover_basis_cost += basis_cost
            self.rollover_events.append(
                {
                    "date": date,
                    "old_contract": old_code,
                    "new_contract": new_code,
                    "signed_contracts": cur_qty,
                    "old_price": old_px,
                    "new_price": new_px,
                    "basis_spread_pts": new_px - old_px,
                    "rollover_basis_cost": basis_cost,
                    "rollover_trading_fees": f_close["total_fee"] + f_open["total_fee"],
                }
            )

        # Regular T+0 futures orders (fail-closed initial-margin check before opening new futures risk!)
        for f_ord in futures_orders or ():
            code = str(f_ord["contract"])
            delta = f_ord["delta_contracts"]
            if not isinstance(delta, int) or isinstance(delta, bool):
                raise Refusal("futures_integer_contracts", f"Futures contract quantity must be an integer, got {delta!r}")
            if delta == 0:
                continue
            if code not in self.contracts:
                raise Refusal("futures_unknown_contract", f"Contract {code} not registered")
            px = float(f_ord.get("price", futures_open[code]))
            spec = self.contracts[code]
            cur = self.futures_positions.get(code, 0)
            closing_abs = min(abs(cur), abs(delta)) if (cur != 0 and (cur > 0) != (delta > 0)) else 0
            opening_abs = abs(delta) - closing_abs
            if opening_abs > 0:
                prospective_pos = dict(self.futures_positions)
                new_pos = cur + delta
                if new_pos == 0:
                    prospective_pos.pop(code, None)
                else:
                    prospective_pos[code] = new_pos
                prospective_marks = {**self.last_futures_marks, code: px}
                proj_init_margin = self._required_initial_margin(prospective_pos, prospective_marks)
                est_fee = self._futures_fee(spec, abs(delta), px, close_today=False, is_open=True)["total_fee"]
                if self.futures_margin_cash - est_fee < proj_init_margin - 1e-9:
                    self.rejected_orders.append(
                        {
                            "date": date,
                            "book": "futures",
                            "contract": code,
                            "delta_contracts": delta,
                            "reason": "insufficient_futures_initial_margin",
                        }
                    )
                    continue
            _exec_futures_trade(code, delta, px, reason=str(f_ord.get("reason", "hedge")))

        # 3) Daily Mark-to-Market (MTM) variation margin settlement at official settlement prices!
        # Exact identity:
        #   mtm_pnl = sum_{carry} start_qty * (settle_t - prev_settle) * mult
        #           + sum_{fills_today} delta_qty * (settle_t - fill_price) * mult
        # Notice: if a position carried from yesterday was closed today at fill_price:
        #   start_qty * (settle_t - prev_settle) + (-start_qty) * (settle_t - fill_price)
        #   = start_qty * (fill_price - prev_settle)  -- EXACT!
        daily_mtm_pnl = 0.0
        for code, start_qty in start_contracts.items():
            spec = self.contracts[code]
            settle_t = float(futures_settle[code])
            prev_s = float(self.prev_futures_settle[code])
            daily_mtm_pnl += float(start_qty) * (settle_t - prev_s) * spec.multiplier
        for fill in day_futures_fills:
            code = fill["contract"]
            spec = self.contracts[code]
            settle_t = float(futures_settle[code])
            daily_mtm_pnl += float(fill["delta_contracts"]) * (settle_t - float(fill["price"])) * spec.multiplier

        self.futures_margin_cash += daily_mtm_pnl
        self.cumulative_mtm_pnl += daily_mtm_pnl

        for code, settle_px in futures_settle.items():
            self.prev_futures_settle[code] = float(settle_px)
            self.last_futures_marks[code] = float(settle_px)

        # 4) Margin requirement check & deterministic margin call handling
        def _margin_reqs() -> tuple[float, float, float]:
            gross_notional = 0.0
            init_req = 0.0
            maint_req = 0.0
            for code, qty in self.futures_positions.items():
                spec = self.contracts[code]
                notional = float(abs(qty)) * float(futures_settle[code]) * spec.multiplier
                gross_notional += notional
                init_req += notional * spec.initial_margin_rate
                maint_req += notional * spec.maintenance_margin_rate
            return gross_notional, init_req, maint_req

        gross_fut_notional, init_margin_req, maint_margin_req = _margin_reqs()
        if maint_margin_req > 0 and self.futures_margin_cash < maint_margin_req - 1e-9:
            shortfall = init_margin_req - self.futures_margin_cash
            if self.config.auto_sweep_equity_cash_on_margin_call and self.equity_cash > 1e-9:
                sweep = min(self.equity_cash, max(shortfall, maint_margin_req - self.futures_margin_cash))
                self.transfer_cash(date, from_book="equity", to_book="futures", amount=sweep, reason="margin_call_top_up")
                self.margin_events.append(
                    {"date": date, "event": "margin_call_cash_sweep", "swept_amount": sweep, "futures_margin_cash": self.futures_margin_cash, "maint_margin_req": maint_margin_req}
                )
            # If STILL below maintenance margin, force-reduce futures contracts at settle price!
            while maint_margin_req > 0 and self.futures_margin_cash < maint_margin_req - 1e-9 and self.futures_positions:
                code = sorted(self.futures_positions)[0]
                cur_qty = self.futures_positions[code]
                step = -1 if cur_qty > 0 else 1
                px = float(futures_settle[code])
                f_mc = _exec_futures_trade(code, step, px, reason="margin_call_forced_reduce")
                # Trade at settle_t has 0 additional MTM on day t; fee already deducted from futures_margin_cash.
                self.margin_events.append(
                    {"date": date, "event": "margin_call_forced_reduce", "contract": code, "delta_contracts": step, "price": px, "total_fee": f_mc["total_fee"]}
                )
                gross_fut_notional, init_margin_req, maint_margin_req = _margin_reqs()

        equity_mv = sum(q * self.equity_marks[s] for s, q in self.equity_shares.items())
        equity_nav = self.equity_cash + equity_mv
        futures_nav = self.futures_margin_cash  # MTM already settled into margin cash!
        combined_nav = equity_nav + futures_nav
        net_futures_notional = sum(
            float(qty) * float(futures_settle[code]) * self.contracts[code].multiplier
            for code, qty in self.futures_positions.items()
        )
        net_delta_exposure = (equity_mv + net_futures_notional) / combined_nav if combined_nav > 1e-12 else None

        snap = {
            "date": date,
            "equity_cash": self.equity_cash,
            "equity_mv": equity_mv,
            "equity_nav": equity_nav,
            "futures_margin_cash": self.futures_margin_cash,
            "futures_initial_margin_req": init_margin_req,
            "futures_maintenance_margin_req": maint_margin_req,
            "futures_available_cash": self.futures_margin_cash - init_margin_req,
            "futures_gross_notional": gross_fut_notional,
            "futures_net_notional": net_futures_notional,
            "daily_mtm_pnl": daily_mtm_pnl,
            "combined_nav": combined_nav,
            "net_delta_exposure": net_delta_exposure,
            "equity_positions": dict(sorted(self.equity_shares.items())),
            "equity_marks": {s: self.equity_marks[s] for s in sorted(self.equity_shares)},
            "futures_positions": dict(sorted(self.futures_positions.items())),
            "futures_settle": {
                c: float(futures_settle[c])
                for c in sorted(set(self.futures_positions) | set(start_contracts) | {f["contract"] for f in day_futures_fills})
            },
        }
        self.daily.append(snap)
        return snap

    def receipt(self) -> dict[str, Any]:
        return {
            "kind": "index_futures_overlay_subledger",
            "config": {
                "initial_equity_cash": self.config.initial_equity_cash,
                "initial_futures_cash": self.config.initial_futures_cash,
                "equity_fee_bps": self.config.equity_fee_bps,
                "equity_slippage_bps": self.config.equity_slippage_bps,
                "equity_sell_tax": self.config.equity_sell_tax,
                "equity_sell_tax_bps": self.config.equity_sell_tax_bps,
                "equity_min_commission": self.config.equity_min_commission,
                "equity_lot_size": self.config.equity_lot_size,
            },
            "contracts": {
                code: {
                    "code": spec.code,
                    "product": spec.product,
                    "multiplier": spec.multiplier,
                    "initial_margin_rate": spec.initial_margin_rate,
                    "maintenance_margin_rate": spec.maintenance_margin_rate,
                    "open_fee_bps": spec.open_fee_bps,
                    "close_fee_bps": spec.close_fee_bps,
                    "close_today_fee_bps": spec.close_today_fee_bps,
                    "slippage_bps": spec.slippage_bps,
                    "expiry_date": spec.expiry_date,
                }
                for code, spec in self.contracts.items()
            },
            "daily": self.daily,
            "equity_fills": self.equity_fills,
            "futures_fills": self.futures_fills,
            "rejected_orders": self.rejected_orders,
            "transfer_events": self.transfer_events,
            "rollover_events": self.rollover_events,
            "margin_events": self.margin_events,
            "cumulative_equity_fees": self.cumulative_equity_fees,
            "cumulative_futures_fees": self.cumulative_futures_fees,
            "cumulative_mtm_pnl": self.cumulative_mtm_pnl,
            "cumulative_rollover_basis_cost": self.cumulative_rollover_basis_cost,
        }


def reconcile_futures_overlay_ledger(
    receipt: dict[str, Any],
    *,
    tol: float = CONSERVATION_TOL,
) -> dict[str, Any]:
    """Independent conservation reconciler for `IndexFuturesOverlayLedger` receipts.
    Verifies strict T+1 equity vs T+0 futures split accounting, integer contracts, daily MTM variation
    margin, rollover basis cost, cash transfers, and combined NAV conservation all <= 1e-6."""
    cfg = receipt["config"]
    contracts = receipt["contracts"]
    eq_cash = float(cfg["initial_equity_cash"])
    fut_cash = float(cfg["initial_futures_cash"])
    eq_pos: dict[str, float] = {}
    fut_pos: dict[str, int] = {}
    prev_settle: dict[str, float] = {}

    eq_fills_by_day: dict[str, list[dict[str, Any]]] = {}
    for f in receipt.get("equity_fills", []):
        eq_fills_by_day.setdefault(f["date"], []).append(f)
    fut_fills_by_day: dict[str, list[dict[str, Any]]] = {}
    for f in receipt.get("futures_fills", []):
        fut_fills_by_day.setdefault(f["date"], []).append(f)
    tr_by_day: dict[str, list[dict[str, Any]]] = {}
    for t in receipt.get("transfer_events", []):
        tr_by_day.setdefault(t["date"], []).append(t)

    max_eq_cash_res = 0.0
    max_eq_pos_res = 0.0
    max_fut_cash_res = 0.0
    max_fut_pos_res = 0.0
    max_mtm_res = 0.0
    max_nav_res = 0.0
    max_fee_res = 0.0
    t_plus_1_violations = 0
    fractional_contract_violations = 0
    cum_eq_fee = 0.0
    cum_fut_fee = 0.0
    cum_mtm = 0.0

    for row in receipt["daily"]:
        day = row["date"]
        for tr in tr_by_day.get(day, []):
            amt = float(tr["amount"])
            if tr["from_book"] == "equity" and tr["to_book"] == "futures":
                eq_cash -= amt
                fut_cash += amt
            elif tr["from_book"] == "futures" and tr["to_book"] == "equity":
                fut_cash -= amt
                eq_cash += amt

        # Equity T+1 replay
        bought_today: dict[str, float] = {}
        eq_tax_mode = str(cfg.get("equity_sell_tax", "a_share"))
        eq_tax_rate = sell_tax_rate(eq_tax_mode, float(cfg["equity_sell_tax_bps"]), day)
        for fill in eq_fills_by_day.get(day, []):
            sym = fill["instrument"]
            qty = float(fill["quantity"])
            px = float(fill["price"])
            notional = qty * px
            is_sell = fill["side"] == "sell"
            exp_comm = max(float(cfg["equity_min_commission"]), notional * float(cfg["equity_fee_bps"]) / 1e4) if notional > 0 else 0.0
            exp_slip = notional * float(cfg["equity_slippage_bps"]) / 1e4
            exp_tax = notional * eq_tax_rate if is_sell else 0.0
            exp_fee = exp_comm + exp_slip + exp_tax
            max_fee_res = max(max_fee_res, abs(exp_fee - float(fill["total_fee"])))
            cum_eq_fee += exp_fee
            if fill["side"] == "buy":
                eq_cash -= notional + exp_fee
                eq_pos[sym] = eq_pos.get(sym, 0.0) + qty
                bought_today[sym] = bought_today.get(sym, 0.0) + qty
            else:
                sellable = max(0.0, eq_pos.get(sym, 0.0) - bought_today.get(sym, 0.0))
                if qty > sellable + 1e-9:
                    t_plus_1_violations += 1
                eq_cash += notional - exp_fee
                eq_pos[sym] = eq_pos.get(sym, 0.0) - qty
                if abs(eq_pos[sym]) <= 1e-9:
                    eq_pos.pop(sym, None)

        # Futures T+0 + MTM replay
        start_fut = dict(fut_pos)
        day_settle = row["futures_settle"]
        day_mtm = 0.0
        for code, start_q in start_fut.items():
            mult = float(contracts[code]["multiplier"])
            day_mtm += float(start_q) * (float(day_settle[code]) - float(prev_settle[code])) * mult

        for fill in fut_fills_by_day.get(day, []):
            code = fill["contract"]
            dq = fill["delta_contracts"]
            if not isinstance(dq, int) or isinstance(dq, bool):
                fractional_contract_violations += 1
            spec = contracts[code]
            mult = float(spec["multiplier"])
            px = float(fill["price"])
            exp_comm = (
                float(fill["opening_contracts"]) * px * mult * float(spec["open_fee_bps"]) / 1e4
                + float(fill["close_hist_contracts"]) * px * mult * float(spec["close_fee_bps"]) / 1e4
                + float(fill["close_today_contracts"]) * px * mult * float(spec["close_today_fee_bps"]) / 1e4
            )
            exp_slip = float(abs(dq)) * px * mult * float(spec["slippage_bps"]) / 1e4
            exp_fee = exp_comm + exp_slip
            max_fee_res = max(max_fee_res, abs(exp_fee - float(fill["total_fee"])))
            cum_fut_fee += exp_fee
            fut_cash -= exp_fee
            fut_pos[code] = fut_pos.get(code, 0) + int(dq)
            if fut_pos[code] == 0:
                fut_pos.pop(code, None)
            day_mtm += float(dq) * (float(day_settle[code]) - px) * mult

        fut_cash += day_mtm
        cum_mtm += day_mtm
        for code, spx in day_settle.items():
            prev_settle[code] = float(spx)

        max_mtm_res = max(max_mtm_res, abs(day_mtm - float(row["daily_mtm_pnl"])))
        max_eq_cash_res = max(max_eq_cash_res, abs(eq_cash - float(row["equity_cash"])))
        max_fut_cash_res = max(max_fut_cash_res, abs(fut_cash - float(row["futures_margin_cash"])))

        rep_eq_pos = row["equity_positions"]
        for sym in set(eq_pos) | set(rep_eq_pos):
            max_eq_pos_res = max(max_eq_pos_res, abs(eq_pos.get(sym, 0.0) - float(rep_eq_pos.get(sym, 0.0))))
        rep_fut_pos = row["futures_positions"]
        for code in set(fut_pos) | set(rep_fut_pos):
            max_fut_pos_res = max(max_fut_pos_res, abs(fut_pos.get(code, 0) - int(rep_fut_pos.get(code, 0))))

        recomp_eq_mv = sum(q * float(row["equity_marks"][s]) for s, q in eq_pos.items())
        recomp_nav = eq_cash + recomp_eq_mv + fut_cash
        max_nav_res = max(max_nav_res, abs(recomp_nav - float(row["combined_nav"])))

    max_fee_res = max(
        max_fee_res,
        abs(cum_eq_fee - float(receipt["cumulative_equity_fees"])),
        abs(cum_fut_fee - float(receipt["cumulative_futures_fees"])),
    )
    max_mtm_res = max(max_mtm_res, abs(cum_mtm - float(receipt["cumulative_mtm_pnl"])))

    passed = (
        max_eq_cash_res <= tol
        and max_eq_pos_res <= tol
        and max_fut_cash_res <= tol
        and max_fut_pos_res <= tol
        and max_mtm_res <= tol
        and max_nav_res <= tol
        and max_fee_res <= tol
        and t_plus_1_violations == 0
        and fractional_contract_violations == 0
    )
    return {
        "kind": "index_futures_overlay_reconciliation",
        "days_checked": len(receipt["daily"]),
        "max_equity_cash_residual": max_eq_cash_res,
        "max_equity_position_residual": max_eq_pos_res,
        "max_futures_cash_residual": max_fut_cash_res,
        "max_futures_position_residual": max_fut_pos_res,
        "max_mtm_residual": max_mtm_res,
        "max_fee_residual": max_fee_res,
        "max_combined_nav_residual": max_nav_res,
        "t_plus_1_violations": t_plus_1_violations,
        "fractional_contract_violations": fractional_contract_violations,
        "passed": passed,
    }
