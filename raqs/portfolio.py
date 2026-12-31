"""Capped Top-K allocation, using Qlib's signal lifecycle, orders and execution."""

from __future__ import annotations

import math

from raqs.clock import key as time_key
from raqs.contracts import market_impact_rate, sell_tax_rate


def compute_cost_reserve(
    *,
    equity: float,
    amounts: dict[str, float],
    weights: dict[str, float],
    marks: dict[str, float],
    day: str,
    quote_day: str,
    vol_day: str | None,
    protocol,
    volume_lookup,
    slippage=None,
    costs=None,
) -> float:
    """Single authoritative transaction-cost budget reserve shared by Qlib (`portfolio.py`) and
    Cerebro (`cerebro_engine.py`) so both engines produce identical target quantities (C4-TDD-Q-06)."""
    active_codes = sorted(set(weights) | set(amounts))
    flat_rate = (protocol.fee_bps + protocol.slippage_bps) / 10000
    if slippage is not None and active_codes:
        effective_rate = max((protocol.fee_bps + slippage(quote_day, code)) / 10000 for code in active_codes)
    else:
        effective_rate = flat_rate
    active_order_count = max(1, len(amounts) + len(weights))
    tax_rate = sell_tax_rate(protocol.sell_tax, protocol.sell_tax_bps, day)
    base_reserve = (
        equity * (effective_rate * 2 + protocol.execution.price_slippage_bps / 10000 + tax_rate)
        + protocol.min_fee * active_order_count
    )
    impact_and_custom_reserve = 0.0
    for code in active_codes:
        mark_px = marks.get(code, math.nan)
        if not (isinstance(mark_px, (int, float)) and math.isfinite(mark_px) and mark_px > 0):
            continue
        target_val = equity * weights.get(code, 0.0)
        held_val = amounts.get(code, 0.0) * mark_px
        delta_val = abs(target_val - held_val)
        if delta_val <= 1e-6:
            continue
        q_vol = float(volume_lookup(vol_day, code)) if vol_day is not None else 0.0
        q_bar_val = q_vol * mark_px if (math.isfinite(q_vol) and q_vol > 0) else 0.0
        est_val = (
            min(delta_val, q_bar_val * protocol.execution.volume_participation)
            if q_bar_val > 0
            else delta_val
        )
        if est_val > 0:
            impact_and_custom_reserve += est_val * market_impact_rate(
                protocol.execution, est_val, q_bar_val
            )
            if costs is not None:
                impact_and_custom_reserve += float(
                    costs(
                        {
                            "date": str(day)[:10],
                            "code": code,
                            "side": "buy" if target_val >= held_val else "sell",
                            "quantity": float(est_val / mark_px),
                            "price": float(mark_px),
                            "value": float(est_val),
                            "bar_volume": float(q_vol),
                        }
                    )
                )
    return base_reserve + impact_and_custom_reserve


def marked_price(quote, carried: float) -> float:
    """What a held stock is worth in a day's decision: its quote, or, without one, the last price the account carried for
    it. The exchange quotes only the day's universe, so a holding that left the index, was suspended or whose source
    ended has no quote at all (None), and a missing bar reads NaN."""
    for value in (quote, carried):
        if isinstance(value, (int, float)) and math.isfinite(value) and value > 0:
            return value
    return math.nan  # No available mark stays unknown; never invent equity or an execution price.


def build_volume_lookup(frame):
    """Compact O(1) float64 `(day, code) -> volume` grid (~0.08s & 12 MB vs 1.8s & 200 MB Python dict)."""
    if frame is None or not len(frame):
        return lambda _d, _c: 0.0
    import numpy as np

    cal = sorted(frame["date"].unique().tolist())
    insts = sorted(frame["instrument"].unique().tolist())
    d_idx = {d: i for i, d in enumerate(cal)}
    c_idx = {c: j for j, c in enumerate(insts)}
    grid = np.zeros((len(cal), len(insts)), dtype=np.float64)
    r_pos = np.fromiter((d_idx[d] for d in frame["date"].tolist()), dtype=np.intp, count=len(frame))
    c_pos = np.fromiter((c_idx[c] for c in frame["instrument"].tolist()), dtype=np.intp, count=len(frame))
    vols = frame["volume"].to_numpy(dtype=np.float64, copy=False)
    grid[r_pos, c_pos] = np.where(np.isfinite(vols), vols, 0.0)

    def _lookup(day: str, code: str) -> float:
        i = d_idx.get(day)
        j = c_idx.get(code)
        if i is None or j is None:
            return 0.0
        return float(grid[i, j])

    return _lookup


def build_strategy(
    signal,
    candidate,
    protocol,
    eligible_at_open,
    recorder=None,
    frame=None,
    opening_pool=None,
    group_selection=None,
    rebalance_dates=None,
    custom=None,
    delisting_tracker=None,
    *,
    metadata=None,
    slippage=None,
    costs=None,
    volume_lookup=None,
):
    from qlib.backtest.decision import OrderDir, TradeDecisionWO
    from qlib.contrib.strategy.order_generator import OrderGenerator
    from qlib.contrib.strategy.signal_strategy import WeightStrategyBase

    allocation_state = {}
    risk_cache = {}
    previous_day_map: dict[str, str] = {}
    if frame is not None and len(frame):
        cal = sorted(frame.date.unique())
        previous_day_map = {cal[i]: cal[i - 1] for i in range(1, len(cal))}
    resolved_volume_lookup = volume_lookup if volume_lookup is not None else build_volume_lookup(frame)
    signal_wide = None
    if (
        candidate.portfolio.kind == "dynamic_mpo"
        or candidate.portfolio.expected_return_calibration == "causal_grinold_kahn"
    ) and signal is not None and len(signal):
        sw = signal.unstack(level="instrument").sort_index()
        sw.index = [time_key(stamp, frame=frame) for stamp in sw.index]
        signal_wide = sw

    class CappedOrders(OrderGenerator):
        def generate_order_list_from_target_weight_position(
            self,
            current,
            trade_exchange,
            target_weight_position,
            risk_degree,
            pred_start_time,
            pred_end_time,
            trade_start_time,
            trade_end_time,
        ):
            amounts = current.get_stock_amount_dict()
            if allocation_state.get("status") == "infeasible":
                if recorder is not None:
                    recorder.decisions.append(
                        {
                            "date": time_key(trade_start_time),
                            "previous_quantities": amounts,
                            "target_weights": {},
                            "target_quantities": {},
                            "optimization": dict(allocation_state),
                            "fallback": "no orders; preserve actual inventory",
                        }
                    )
                return []
            def marked(code):
                quote = trade_exchange.get_deal_price(code, trade_start_time, trade_end_time, direction=OrderDir.SELL)
                carried = current.get_stock_price(code) if code in amounts else math.nan
                return marked_price(quote, carried)

            day = time_key(trade_start_time)
            marks = {code: marked(code) for code in set(amounts) | set(target_weight_position)}
            equity = current.get_cash() + sum(amount * marks[code] for code, amount in amounts.items())
            vol_day = previous_day_map.get(day, time_key(pred_start_time))
            reserve = compute_cost_reserve(
                equity=equity,
                amounts=amounts,
                weights=target_weight_position,
                marks=marks,
                day=day,
                quote_day=day,
                vol_day=vol_day,
                protocol=protocol,
                volume_lookup=resolved_volume_lookup,
                slippage=slippage,
                costs=costs,
            )
            budget = max(0, equity - reserve)
            targets, lots = {}, {}
            for code, weight in target_weight_position.items():
                price = marked_price(trade_exchange.get_deal_price(code, trade_start_time, trade_end_time, direction=1), math.nan)
                if math.isfinite(price):
                    factor = trade_exchange.get_factor(code, trade_start_time, trade_end_time)
                    lot = trade_exchange.get_amount_of_trade_unit(factor=factor)
                    if lot:
                        lots[code] = float(lot)
                        targets[code] = math.floor(budget * weight / price / float(lot) + 1e-9) * float(lot)
                    else:
                        targets[code] = trade_exchange.round_amount_by_trade_unit(budget * weight / price, factor)
            if recorder is not None:
                recorder.decisions.append(
                    {
                        "date": time_key(trade_start_time),
                        "signal_start": pred_start_time.isoformat(),
                        "signal_end": pred_end_time.isoformat(),
                        "target_weights": target_weight_position,
                        "target_quantities": targets,
                        "previous_quantities": amounts,
                        "reserved_cost_budget": reserve,
                        # One trading lot of each target, in these quantities: rounding to lots leaves each holding up
                        # to one lot below its target, which the allocation audit allows for (finding 106).
                        "lots": lots,
                        # Holdings that cannot be sold this session: suspended, or at limit-down (§221).
                        "untradable_positions": [
                            code
                            for code in amounts
                            if not trade_exchange.is_stock_tradable(code, trade_start_time, trade_end_time, OrderDir.SELL)
                        ],
                        "optimization": dict(allocation_state) if allocation_state else None,
                    }
                )
            orders = trade_exchange.generate_order_for_target_amount_position(
                targets,
                amounts,
                trade_start_time,
                trade_end_time,
            )
            # Qlib rounds a trim down to whole lots, which leaves the holding up to a lot above its target: one at a
            # bound then breaks it (0.2533 against a 0.25 cap, finding 106). A trim sells whole lots up to the target
            # instead, so every holding ends at or below its target, as buys do.
            for order in orders:
                if int(order.direction) == 1 or not targets.get(order.stock_id) or order.stock_id not in lots:
                    continue
                lot = lots[order.stock_id]
                order.amount = min(amounts[order.stock_id], math.ceil((amounts[order.stock_id] - targets[order.stock_id]) / lot - 1e-6) * lot)
            priority = {code: index for index, code in enumerate(target_weight_position)}
            return sorted(
                orders,
                key=lambda order: (
                    int(order.direction),
                    priority.get(order.stock_id, len(priority)) if int(order.direction) == 1 else 0,
                    order.stock_id,
                ),
            )

    has_ever_opened = [False]

    class CappedTopK(WeightStrategyBase):
        def generate_trade_decision(self, execute_result=None):
            allocation_state.clear()
            if any(q > 0 for q in self.trade_position.get_stock_amount_dict().values()):
                has_ever_opened[0] = True
            if delisting_tracker is not None:
                from raqs.data import apply_qlib_delisting_settlements

                step_day = time_key(self.trade_calendar.get_step_time()[0])
                apply_qlib_delisting_settlements(
                    delisting_tracker, step_day, "open", self.trade_position, recorder
                )
            if any(q > 0 for q in self.trade_position.get_stock_amount_dict().values()):
                has_ever_opened[0] = True
            if (
                (time_key(self.trade_calendar.get_step_time()[0]) not in rebalance_dates)
                if rebalance_dates is not None
                else (self.trade_calendar.get_trade_step() % candidate.rebalance_every)
            ):
                return TradeDecisionWO([], self)
            decision = super().generate_trade_decision(execute_result)
            if recorder is not None:
                recorder.planned(decision)
            return decision

        def post_exe_step(self, execute_result):
            if any(q > 0 for q in self.trade_position.get_stock_amount_dict().values()):
                has_ever_opened[0] = True
            elif execute_result:
                for item in execute_result:
                    order = item[0] if isinstance(item, tuple) and item else item
                    if getattr(order, "deal_amount", 0) > 0:
                        has_ever_opened[0] = True
                        break
            if recorder is not None:
                recorder.executed(execute_result)

        def generate_target_weight_position(self, score, current, trade_start_time, trade_end_time):
            # Stable symbol ordering resolves tied scores deterministically.
            scores = score.dropna().sort_index().sort_values(ascending=False, kind="stable")
            group_size = None
            if group_selection is not None:
                from raqs.factor_statistics import assign_groups

                groups = assign_groups(scores, group_selection.groups)
                members = groups[groups == group_selection.group].index if groups is not None else []
                scores = scores.reindex(members)
                group_size = len(scores)
            # A suspension is announced before the open; a price limit is not. A name at its limit stays selected and
            # its order fails, as one placed before the open would, rather than its slot passing to the next name (§221).
            is_preopen_halted = getattr(
                self.trade_exchange,
                "is_preopen_suspended",
                self.trade_exchange.check_stock_suspended,
            )
            selected = [
                code
                for code in scores.index
                if code in eligible_at_open.get(time_key(trade_start_time), set())
                and not is_preopen_halted(code, trade_start_time, trade_end_time)
            ]
            if group_selection is None:
                selected = selected[: candidate.top_k]
            if any(q > 0 for q in current.get_stock_amount_dict().values()):
                has_ever_opened[0] = True
            if candidate.portfolio.kind != "top_k":
                from raqs.allocation import TRANSIENT_INFEASIBLE_CODES, allocate
                from raqs.contracts import Refusal

                try:
                    weights, result = allocate(
                        scores,
                        selected,
                        current,
                        self.trade_exchange,
                        trade_start_time,
                        trade_end_time,
                        frame,
                        opening_pool,
                        candidate,
                        protocol,
                        custom,
                        metadata=metadata,
                        slippage=slippage,
                        signal_history=signal_wide,
                        solver_timings=recorder.solver_timings if recorder is not None else None,
                        risk_cache=risk_cache,
                        has_ever_opened_position=has_ever_opened[0],
                    )
                    allocation_state.update(result)
                    return weights
                except (Refusal, ValueError) as error:
                    # Only transient market/rebalance infeasibility (and numeric-envelope ValueError conflicts
                    # from effective_constraints) may be held; static Refusal codes (allocation_return_scale,
                    # allocation_forecast_kind, allocation_contract, allocation_benchmark, allocation_industry,
                    # custom_method*) MUST always propagate (SD-P1-OBS-01 / C3V3-03).
                    code = getattr(error, "code", "allocation_contract")
                    is_envelope_conflict = isinstance(error, ValueError) and not isinstance(error, Refusal)
                    if candidate.portfolio.infeasible_policy == "raise" or (
                        not is_envelope_conflict and code not in TRANSIENT_INFEASIBLE_CODES
                    ):
                        raise
                    allocation_state.update(
                        status="infeasible",
                        code=code,
                        reason=getattr(error, "detail", str(error)),
                        method=candidate.portfolio.kind,
                    )
                    return {}
            hard = protocol.portfolio_constraints
            from raqs.allocation import standard_target_weight

            weight = standard_target_weight(candidate, protocol, group_size)
            if (
                hard is not None
                and hard.min_investment is not None
                and len(selected) * weight < hard.min_investment
            ):
                allocation_state.update(
                    status="infeasible",
                    method="top_k",
                    reason="Available selected instruments cannot meet the common minimum investment boundary",
                )
                return {}
            return {code: weight for code in selected}

    return CappedTopK(signal=signal, risk_degree=1.0, order_generator_cls_or_obj=CappedOrders)


def unsellable(bars, limits, orders, price="open") -> dict[tuple[str, str], str]:
    """Where a holding could not be cut, and why, from the market's own record of each bar and the engine's orders:
    no price or no volume, a limit-down that stops sales, or a sale routed but not filled in full."""
    blocked = {}
    quiet = bars[~(bars[price] > 0) | ~(bars["volume"] > 0)]
    for date, instrument in zip(quiet["date"], quiet["instrument"]):
        blocked[(date, instrument)] = "no trading at that bar"
    if limits is not None and len(limits):
        locked = limits[limits["limit_sell"].astype(bool)]
        for date, instrument in zip(locked["date"], locked["instrument"]):
            blocked.setdefault((date, instrument), "at the limit-down price")
    for order in orders:
        if order.get("side") == "sell" and (order.get("filled_quantity") or 0) + 1e-9 < (order.get("requested_quantity") or 0):
            blocked.setdefault((order["date"], order["instrument"]), "the sale filled only in part")
    return blocked


def forced_cause(reasons, blocked: str | None) -> str | None:
    """Why a breach at a rebalance open was beyond the strategy's control, or None when it could have traded."""
    if "delisted" in reasons:
        return "delisted awaiting liquidation settlement"
    if "excluded_tradable" in reasons:
        return "not tradable that day"
    if "missing_open_quote" in reasons:
        return "no opening quote"
    return blocked


def audit_risk(
    positions,
    frame,
    protocol,
    candidate,
    eligible_at_open,
    opening_exclusions,
    rebalance_dates=None,
    blocked=None,
    *,
    attributes=None,
    region: str = "cn",
    clock=None,
    price_pivot=None,
):
    """Audit actual filled holdings, not intended weights, at rebalancing opens. A breach is forced when the strategy
    could not trade the instrument toward compliance at that open (`blocked`, from `unsellable`, or an untradable
    opening reason); compliance counts only the others, and forced breaches stay listed with their cause."""
    from raqs.data import DelistingSettlementTracker, carried_prices

    field = "close" if protocol.execution.price == "next_close" else "open"
    boundary = "close" if field == "close" else "open"
    tracker = (
        DelistingSettlementTracker(attributes, sorted(frame.date.unique()), region=region, clock=clock)
        if attributes
        else None
    )
    has_delisting_lifecycle = tracker is not None and (
        any((getattr(tracker, "_events_by_day", None) or {}).values())
        or any((getattr(tracker, "_delisted_on_day", None) or {}).values())
    )
    if price_pivot is not None and field == "close" and not has_delisting_lifecycle:
        prices = price_pivot.ffill()
    else:
        prices = carried_prices(
            frame, field, attributes=attributes, region=region, boundary=boundary, clock=clock
        )
    maximum, breaches = 0.0, []

    def reasons_of(date, code):
        listed = opening_exclusions.get(date, {}).get(code)
        base = list(listed) if listed is not None else ([] if code in eligible_at_open.get(date, set()) else ["missing_open_quote"])
        if tracker is not None and tracker.is_delisted(date, code, boundary) and "delisted" not in base:
            base.append("delisted")
        return base

    def classified(breach):
        cause = forced_cause(reasons_of(breach["date"], breach["instrument"]), (blocked or {}).get((breach["date"], breach["instrument"])))
        return {**breach, "forced": cause is not None, **({"cause": cause} if cause else {})}

    for step, (stamp, position) in enumerate(positions.items()):
        if (
            (time_key(stamp) not in rebalance_dates)
            if rebalance_dates is not None
            else (step % candidate.rebalance_every)
        ):
            continue
        date = time_key(stamp)
        values = {}
        for code, amount in position.get_stock_amount_dict().items():
            raw_price = (
                float(prices.at[date, code])
                if (date in prices.index and code in prices.columns)
                else math.nan
            )
            fallback = position.get_stock_price(code) if hasattr(position, "get_stock_price") else None
            values[code] = amount * marked_price(raw_price, fallback)
        equity = position.get_cash(include_settle=True) + sum(values.values())
        for code, value in values.items():
            weight = value / equity if equity > 0 else math.inf
            maximum = max(maximum, weight)
            if weight > protocol.max_weight + 1e-6:
                breaches.append(
                    classified({"date": date, "instrument": code, "weight": weight, "constraint": "max_weight"})
                )
            if value > 0 and code not in eligible_at_open.get(date, set()):
                breaches.append(
                    classified(
                        {
                            "date": date,
                            "instrument": code,
                            "weight": weight,
                            "constraint": "universe",
                            "reasons": reasons_of(date, code),
                        }
                    )
                )
    chosen = [b for b in breaches if not b["forced"]]
    return {
        "compliant": not chosen,
        "weight_compliant": not any(b["constraint"] == "max_weight" for b in chosen),
        "universe_compliant": not any(b["constraint"] == "universe" for b in chosen),
        "forced_breaches": len(breaches) - len(chosen),
        "maximum_open_weight": maximum,
        "max_weight": protocol.max_weight,
        "breaches": breaches,
        "scope": "Post-fill weights and open-time universe eligibility on scheduled rebalances. Between-rebalance drift or membership changes are not continuously enforced. A breach the strategy could not trade away at that open (no quote or volume, limit-down, a partly filled sale) stays listed as forced and does not count against compliance.",
    }
