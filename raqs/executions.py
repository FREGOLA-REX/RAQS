"""Capture Qlib order intentions and native execution results without simulating fills."""

from __future__ import annotations

import math

from raqs.clock import key as time_key
from raqs.contracts import Refusal

# Why the exchange's rules stopped an order, in the record's words.
BLOCKED = {
    "suspended": "Suspended: the name did not trade this session",
    "limit_up": "Limit-up: a buy cannot fill at or above the day's limit-up price",
    "limit_down": "Limit-down: a sell cannot fill at or below the day's limit-down price",
}


class ExecutionRecorder:
    def __init__(self):
        self.orders = []
        self.decisions = []
        self.delisting_settlements = []
        self.solver_timings = []
        self._pending = {}

    def planned(self, decision):
        for order in decision.get_decision():
            row = {
                "order_id": f"order-{len(self.orders) + 1:06d}",
                "execution_sequence": len(self.orders),
                "date": time_key(order.start_time),
                "instrument": str(order.stock_id),
                "side": "buy" if int(order.direction) == 1 else "sell",
                "requested_quantity": float(order.amount),
                "status": "awaiting_native_result",
                "time_basis": "Qlib daily execution interval; no observed intraday fill timestamp",
            }
            self.orders.append(row)
            self._pending[id(order)] = row

    def executed(self, results):
        for order, value, fee, price in results or []:
            row = self._pending.pop(id(order), None)
            if row is None:
                raise Refusal("execution_order", "Native result has no captured order intention")
            quantity = float(order.deal_amount)
            if quantity < 0 or quantity > row["requested_quantity"] + 1e-5:
                raise Refusal("execution_quantity", "Native fill exceeds its captured intention")
            status = (
                "filled"
                if abs(quantity - row["requested_quantity"]) < 1e-5
                else "partial"
                if quantity
                else "unfilled"
            )
            row.update(
                routed_quantity=float(order.amount),
                filled_quantity=quantity,
                unfilled_quantity=max(0.0, row["requested_quantity"] - quantity),
                fill_price=float(price) if price is not None and math.isfinite(float(price)) else None,
                notional=float(value),
                execution_cost=float(fee),
                status=status,
                unfilled_reason=None
                if status == "filled"
                else BLOCKED[row["exchange_block"]]
                if "exchange_block" in row
                else "Native Qlib result does not provide a causal rejection code",
                result_basis="native_order_and_execute_result",
            )
            row["native_unfilled_quantity"] = max(0.0, float(order.amount) - quantity)
            if "host_limit_adjustment" in row:
                row["unfilled_reason"] = (
                    "Declared host routing limits reduced the request; any remaining native unfilled cause is unavailable"
                    if row["native_unfilled_quantity"]
                    else "Declared host routing limits reduced the request"
                )

    def quote(self, order, context):
        row = self._pending.get(id(order))
        if row is not None:
            row["execution_quote_context"] = context

    def custom_cost_rate(self, order, rate):
        """The share of an order's value a custom cost model charged on top of the declared costs (§53)."""
        row = self._pending.get(id(order))
        if row is not None:
            row["custom_cost_rate"] = rate

    def blocked(self, order, rule):
        """An order the exchange's rules stopped whole (§221): its name suspended, or at the limit on its own side."""
        row = self._pending.get(id(order))
        if row is not None:
            row["exchange_block"] = rule

    def limited(self, order, quantity, reasons, calculation):
        row = self._pending.get(id(order))
        if row is None:
            raise Refusal("execution_order", "Routing limit has no captured order intention")
        row["host_limit_adjustment"] = {
            "routed_quantity": float(quantity),
            "constraints": reasons,
            "calculation": calculation,
            "basis": "Position and fees after earlier actual native executions; not an exchange rejection code",
        }

    def finalize(self):
        if self._pending:
            raise Refusal("execution_incomplete", "An intended order has no native execution result")
        fills = []
        for row in self.orders:
            if not row["filled_quantity"]:
                continue
            if row["fill_price"] is None or not math.isclose(
                row["notional"], row["filled_quantity"] * row["fill_price"], rel_tol=1e-8, abs_tol=1e-5
            ):
                raise Refusal("execution_value", "Native fill quantity, price and value disagree")
            fills.append(
                {
                    "order_id": row["order_id"],
                    "execution_sequence": row["execution_sequence"],
                    "date": row["date"],
                    "instrument": row["instrument"],
                    "side": row["side"],
                    "quantity": row["filled_quantity"],
                    "price": row["fill_price"],
                    "notional": row["notional"],
                    "fee": row["execution_cost"],
                    "fee_basis": "native_combined_execution_cost",
                    **({"custom_cost": row["custom_cost_rate"] * row["notional"]} if "custom_cost_rate" in row else {}),
                    "cash_flow": (1 if row["side"] == "sell" else -1) * row["notional"]
                    - row["execution_cost"],
                }
            )
        return fills
