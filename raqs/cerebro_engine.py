"""Native Cerebro execution adapter over the common signal and allocation pipeline."""

from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass

import backtrader as bt
import pandas as pd

from raqs.allocation import allocate, constraint_values, standard_target_weight
from raqs.clock import instant, key
from raqs.contracts import Refusal, market_impact_rate, sell_tax_rate
from raqs.data import DelistingSettlementTracker, carried_prices
from raqs.executions import BLOCKED, ExecutionRecorder
from raqs.portfolio import marked_price


@dataclass
class PositionView:
    position: dict

    def get_stock_amount_dict(self):
        return {code: row["amount"] for code, row in self.position.items() if isinstance(row, dict)}

    def get_cash(self, include_settle=False):
        return self.position["cash"]

    def get_stock_price(self, code):
        """The holding's last price, as Qlib's position carries it: the mark of a holding with no quote today."""
        row = self.position.get(code)
        return row.get("price") if isinstance(row, dict) else None


class NativeRecorder(ExecutionRecorder):
    def __init__(self):
        super().__init__()
        self.fills = []

    def finalize(self):
        return self.fills


def execute(
    frame,
    signal,
    candidate,
    protocol,
    clock,
    start,
    end,
    opening_pool,
    rebalance_dates,
    group_selection,
    limits,
    custom=None,
    costs=None,
    slippage=None,
    research_pool=None,
    *,
    attributes=None,
    region: str = "cn",
    effective_clock=None,
    delisting_tracker=None,
    metadata=None,
):
    if protocol.execution.price == "next_close" and clock.timeframe != "day":
        raise Refusal(
            "engine_close_clock",
            "Native Close is a session-close order, not an arbitrary minute-bar close; use an explicit intraday open schedule",
        )
    calendar = sorted(frame.date.unique())
    previous = {day: calendar[i - 1] for i, day in enumerate(calendar) if i}
    if delisting_tracker is None and attributes:
        delisting_tracker = DelistingSettlementTracker(attributes, calendar, region=region, clock=effective_clock)
    # Positions are marked at the last known price on a day their stock has no bar,
    # respecting causal point-in-time delisting termination & liquidation prices (CX-RA-19 P0-2).
    marked = {
        field: carried_prices(
            frame,
            field,
            attributes=attributes,
            region=region,
            boundary="open" if field == "open" else "close",
            clock=effective_clock,
        )
        for field in ("open", "close")
    }
    # Pre-indexed O(1) lookup tables replacing per-bar/per-order MultiIndex .loc lookups (Wave 2 Addendum)
    market_open: dict[tuple[str, str], float] = {}
    market_close: dict[tuple[str, str], float] = {}
    market_vol: dict[tuple[str, str], float] = {}
    market_factor: dict[tuple[str, str], float] = {}
    has_factor = "factor" in frame.columns
    adjusted = bool(has_factor and (frame["factor"] != 1).any())
    fac_vals = frame["factor"].tolist() if adjusted else None
    for idx_m, (d_m, c_m, o_m, cl_m, v_m) in enumerate(
        zip(
            frame["date"].tolist(),
            frame["instrument"].tolist(),
            frame["open"].tolist(),
            frame["close"].tolist(),
            frame["volume"].tolist(),
        )
    ):
        mk = (d_m, c_m)
        market_open[mk] = float(o_m)
        market_close[mk] = float(cl_m)
        market_vol[mk] = float(v_m)
        if adjusted and fac_vals is not None:
            market_factor[mk] = float(fac_vals[idx_m])

    market_deal = market_close if protocol.execution.price == "next_close" else market_open
    elig_set: set[tuple[str, str]] = set()
    elig_non_tradable: set[tuple[str, str]] = set()
    if len(opening_pool):
        has_trad_col = "tradable" in opening_pool.columns
        trad_iter = opening_pool["tradable"].tolist() if has_trad_col else None
        for idx_e, (d_e, c_e, el_e) in enumerate(
            zip(
                opening_pool["date"].tolist(),
                opening_pool["instrument"].tolist(),
                opening_pool["eligible"].tolist(),
            )
        ):
            ek = (d_e, c_e)
            if bool(el_e):
                elig_set.add(ek)
            if has_trad_col and trad_iter is not None and not bool(trad_iter[idx_e]):
                elig_non_tradable.add(ek)

    carried_industries = (
        opening_pool.pivot(index="date", columns="instrument", values="industry").sort_index().ffill()
        if "industry" in opening_pool.columns and not opening_pool.empty
        else None
    )
    limited = {
        (d_l, c_l): (bool(lb_l), bool(ls_l))
        for d_l, c_l, lb_l, ls_l in zip(
            limits["date"].tolist(),
            limits["instrument"].tolist(),
            limits["limit_buy"].tolist(),
            limits["limit_sell"].tolist(),
        )
    }
    calendar_pos = {d: i for i, d in enumerate(calendar)}

    from bisect import bisect_right

    _factor_pairs_by_code: dict[str, list[tuple[str, float]]] = defaultdict(list)
    for (d_f, c_f), v_f in market_factor.items():
        if math.isfinite(v_f) and v_f > 0.0:
            _factor_pairs_by_code[c_f].append((d_f, v_f))
    _factor_dates_by_code: dict[str, list[str]] = {}
    _factor_vals_by_code: dict[str, list[float]] = {}
    for c_f, pairs in _factor_pairs_by_code.items():
        pairs.sort(key=lambda item: item[0])
        _factor_dates_by_code[c_f] = [p[0] for p in pairs]
        _factor_vals_by_code[c_f] = [p[1] for p in pairs]

    def _causal_market_factor(day: str, code: str) -> float:
        """Strictly causal factor lookup on or before `day`: never bfills future bars and never silently defaults to 1.0."""
        direct = market_factor.get((day, code))
        if direct is not None and math.isfinite(direct) and direct > 0.0:
            return direct
        ds = _factor_dates_by_code.get(code)
        if not ds:
            raise Refusal(
                "missing_market_factor",
                f"No causal market factor observed for {code} on or before {day}",
            )
        pos = bisect_right(ds, day) - 1
        if pos < 0:
            raise Refusal(
                "missing_market_factor",
                f"No causal market factor observed for {code} on or before {day} (first bar {ds[0]})",
            )
        val = _factor_vals_by_code[code][pos]
        if not (math.isfinite(val) and val > 0.0):
            raise Refusal(
                "missing_market_factor",
                f"Invalid causal market factor {val!r} for {code} on or before {day}",
            )
        return val

    def lot(day, code):
        """A board lot in held shares: on adjusted data a held share is `factor` traded shares."""
        return protocol.trade_unit / _causal_market_factor(day, code) if adjusted else protocol.trade_unit
    from raqs.universe import equal_weight_returns

    universe_bench = (
        {}
        if protocol.benchmark
        else equal_weight_returns(
            frame,
            research_pool if research_pool is not None else opening_pool,
            attributes=attributes,
            region=region,
            clock=effective_clock,
        ).to_dict()
    )
    by_signal = {
        key(stamp, clock=clock): rows.droplevel("datetime")
        for stamp, rows in signal.groupby(level="datetime")
    }
    signal_wide = None
    if (
        candidate.portfolio.kind == "dynamic_mpo"
        or candidate.portfolio.expected_return_calibration == "causal_grinold_kahn"
    ) and signal is not None and len(signal):
        sw = signal.unstack(level="instrument").sort_index()
        sw.index = [key(stamp, clock=clock) for stamp in sw.index]
        signal_wide = sw
    recorder = NativeRecorder()
    daily, positions = [], {}
    fill_offsets = {}
    rate = (protocol.fee_bps + protocol.slippage_bps) / 10000

    def tax(day):
        return sell_tax_rate(protocol.sell_tax, protocol.sell_tax_bps, day)

    # A-share T+1: what a session bought can be sold from the next session. Buys per (session, instrument), and the
    # quantity the rule held back from each sell order.
    session_buys, settlement_blocked = defaultdict(float), {}
    # What a custom cost model charged each fill, by (day, instrument, size, price), for the fill's record.
    custom_parts = {}
    bounds = constraint_values(candidate, protocol)
    first_fill_day: list[str | None] = [None]
    if bounds["industry_max"] and "industry" not in opening_pool.columns:
        raise Refusal("pit_field_ineligible", "Industry routing limits require a point-in-time historical industry series")
    fills_fee_by_day: defaultdict[str, float] = defaultdict(float)
    fills_notional_by_day: defaultdict[str, float] = defaultdict(float)

    def order_cost(
        day_key: str,
        code: str,
        side: str,
        qty: float,
        price: float,
        bar_volume: float,
        *,
        record_custom: bool = False,
    ) -> float:
        """Single authoritative total transaction cost (commission, slippage, market impact, sell tax, min_fee, custom)."""
        if qty <= 0 or not (math.isfinite(price) and price > 0):
            return 0.0
        value = float(qty) * float(price)
        bar_val = float(bar_volume) * float(price) if (math.isfinite(bar_volume) and bar_volume > 0) else 0.0
        impact = market_impact_rate(protocol.execution, value, bar_val)
        charge = rate if slippage is None else (protocol.fee_bps + slippage(day_key, code)) / 10000
        day_str = day_key[:10]
        tax_rate = tax(day_str) if side == "sell" else 0.0
        charged = value * (charge + impact + tax_rate)
        charged += max(0.0, protocol.min_fee - value * protocol.fee_bps / 10000)
        if costs is None:
            return charged
        extra = float(
            costs(
                {
                    "date": day_str,
                    "code": code,
                    "side": side,
                    "quantity": float(qty),
                    "price": float(price),
                    "value": float(value),
                    "bar_volume": float(bar_volume),
                }
            )
        )
        if record_custom:
            custom_parts[(day_str, code, round(float(qty), 6), round(float(price), 8))] = extra
        return charged + extra

    class Charges(bt.CommInfoBase):
        """Fees, slippage, the sell tax and participation-squared/sqrt-ADV impact for one instrument, read against its
        own bar's volume."""

        params = (("stocklike", True), ("commtype", bt.CommInfoBase.COMM_PERC), ("percabs", True), ("feed", None))

        def _getcommission(self, size, price, pseudoexec):
            if not size:
                return 0
            if self.p.feed is None:
                value = abs(size) * price
                charged = value * (rate + (tax("") if size < 0 else 0.0))
                return charged + max(0.0, protocol.min_fee - value * protocol.fee_bps / 10000)
            day_key = key(self.p.feed.datetime.datetime(0), clock=clock)
            return order_cost(
                day_key,
                self.p.feed._name,
                "buy" if size > 0 else "sell",
                abs(float(size)),
                float(price),
                float(self.p.feed.volume[0]),
                record_custom=not pseudoexec,
            )

    class Strategy(bt.Strategy):
        def __init__(self):
            self.pending = {}
            self.native_pending = {}
            self.total_fees = 0.0
            self.previous_equity = protocol.initial_cash
            self.feeds = {data._name: data for data in self.datas}
            self.current_day = None
            self.session_turnover = 0.0
            self._risk_cache = {}

        def moment(self):
            # The session being run is the latest any feed has reached: one feed's own clock stands still while its
            # name has no bars (a suspension), and would repeat that day.
            return key(max(data.datetime.datetime(0) for data in self.datas if len(data)), clock=clock)

        def current(self):
            return PositionView(
                {
                    "cash": self.broker.getcash(),
                    **{
                        code: {"amount": self.getposition(data).size, "price": float(data.close[0])}
                        for code, data in self.feeds.items()
                        if self.getposition(data).size
                    },
                }
            )

        def get_deal_price(self, code, trade_start, trade_end, direction=1):
            row_key = (key(trade_start, clock=clock), code)
            val = market_deal.get(row_key)
            if val is None:
                return math.nan
            return val if math.isfinite(val) and val > 0 else math.nan

        def is_stock_tradable(self, code, trade_start, trade_end, direction=None):
            day = key(trade_start, clock=clock)
            boundary = "close" if protocol.execution.price == "next_close" else "open"
            if delisting_tracker is not None and delisting_tracker.is_delisted(day, code, boundary):
                return False
            k = (day, code)
            if k in elig_non_tradable:
                return False
            # Pre-open suspension only (missing bar, delisted, or tradable=False); never peek at
            # intraday `volume == 0` before order submission (1:1 parity with exchange.py:is_stock_tradable).
            if k not in market_vol:
                return False
            if direction == 1 and k not in elig_set:
                return False
            buy_lim, sell_lim = limited.get(k, (False, False))
            if direction is None:
                return not (buy_lim or sell_lim)
            if direction == 1:
                return not buy_lim
            if direction == 0:
                return not sell_lim
            return True

        def apply_delisting_settlements(self, day: str, boundary: str):
            if delisting_tracker is None:
                return
            held_shares = {
                code: float(self.getposition(data).size)
                for code, data in self.feeds.items()
                if self.getposition(data).size
            }
            last_marks = {
                code: float(data.close[0])
                for code, data in self.feeds.items()
                if len(data)
            }
            actions = delisting_tracker.due_settlements(day, boundary, held_shares, last_marks=last_marks)
            for action in actions:
                code = action["instrument"]
                if action["event_type"] == "delisting_settlement":
                    pos = self.broker.positions[self.feeds[code]]
                    pos.size = 0.0
                    pos.price = 0.0
                    self.broker.cash += float(action["cash_delta"])
                elif action["event_type"] == "delisting_settlement_revision":
                    self.broker.cash += float(action["cash_delta"])
                recorder.delisting_settlements.append(action)
            if actions:
                self.broker._get_value()

        def submit(self, day, close=False):
            if day not in rebalance_dates or day not in previous:
                return
            if self.pending:
                recorder.decisions.append(
                    {
                        "date": day,
                        "status": "pending_native_orders",
                        "target_weights": {},
                        "target_quantities": {},
                        "previous_quantities": self.current().get_stock_amount_dict(),
                    }
                )
                return
            scores = by_signal.get(previous[day])
            if scores is None:
                return
            raw_scores = scores.dropna().sort_index().sort_values(ascending=False, kind="stable")
            if not close:
                # Exclude only pre-open known ineligibility/suspension (missing bar or tradable=False) from selection;
                # retain `raw_scores` intact for held-but-frozen assets in `allocate()` (1:1 parity with portfolio.py).
                eligible_scores = raw_scores[
                    [
                        (day, code) in elig_set
                        and (day, code) not in elig_non_tradable
                        and (day, code) in market_vol
                        for code in raw_scores.index
                    ]
                ]
            else:
                eligible_scores = raw_scores
            if group_selection:
                from raqs.factor_statistics import assign_groups

                groups = assign_groups(eligible_scores, group_selection.groups)
                selected = [] if groups is None else sorted(groups[groups == group_selection.group].index)
            else:
                selected = list(eligible_scores.index[: candidate.top_k])
            if not selected:
                return
            amounts = self.current().get_stock_amount_dict()
            if any(q > 0 for q in amounts.values()) and first_fill_day[0] is None:
                first_fill_day[0] = day
            # At a close-order submission only already observed quotes may size orders.
            quote_day = previous[day] if close else day
            field_name = "close" if close else "open"
            marks = {
                code: marked_price(
                    float(marked[field_name].at[quote_day, code])
                    if (quote_day in marked[field_name].index and code in marked[field_name].columns)
                    else math.nan,
                    float(self.feeds[code].close[0]) if len(self.feeds[code]) else math.nan,
                )
                for code in self.feeds
            }
            equity = self.broker.getcash() + sum(q * marks[code] for code, q in amounts.items())
            optimization = None
            try:
                if candidate.portfolio.kind == "top_k":
                    weight = standard_target_weight(
                        candidate, protocol, len(selected) if group_selection else None
                    )
                    weights = {code: weight for code in selected}
                else:
                    weights, optimization = allocate(
                        raw_scores,
                        selected,
                        self.current(),
                        self,
                        pd.Timestamp(day),
                        pd.Timestamp(day),
                        frame,
                        opening_pool,
                        candidate,
                        protocol,
                        custom,
                        metadata=metadata,
                        slippage=slippage,
                        signal_history=signal_wide,
                        solver_timings=recorder.solver_timings,
                        risk_cache=self._risk_cache,
                        quote_time=pd.Timestamp(quote_day),
                        has_ever_opened_position=(
                            bool(amounts) or (first_fill_day[0] is not None and day > first_fill_day[0])
                        ),
                    )
            except (Refusal, ValueError) as error:
                # Only transient market/rebalance infeasibility (and numeric-envelope ValueError conflicts
                # from effective_constraints) may be held; static Refusal codes (allocation_return_scale,
                # allocation_forecast_kind, allocation_contract, allocation_benchmark, allocation_industry,
                # custom_method*) MUST always propagate (SD-P1-OBS-01 / C3V3-03).
                from raqs.allocation import TRANSIENT_INFEASIBLE_CODES

                code = getattr(error, "code", "allocation_contract")
                is_envelope_conflict = isinstance(error, ValueError) and not isinstance(error, Refusal)
                if candidate.portfolio.infeasible_policy == "raise" or (
                    not is_envelope_conflict and code not in TRANSIENT_INFEASIBLE_CODES
                ):
                    raise
                recorder.decisions.append(
                    {
                        "date": day,
                        "optimization": {
                            "status": "infeasible",
                            "code": code,
                            "reason": getattr(error, "detail", str(error)),
                        },
                        "target_weights": {},
                        "target_quantities": {},
                        "previous_quantities": amounts,
                    }
                )
                return
            from raqs.portfolio import compute_cost_reserve

            vol_day = previous[day]
            reserve = compute_cost_reserve(
                equity=equity,
                amounts=amounts,
                weights=weights,
                marks=marks,
                day=day,
                quote_day=quote_day,
                vol_day=vol_day,
                protocol=protocol,
                volume_lookup=lambda d, c: market_vol.get((d, c), 0.0),
                slippage=slippage,
                costs=costs,
            )
            boundary = "close" if close else "open"

            def _is_untradable_session(code: str) -> str | None:
                if delisting_tracker is not None and delisting_tracker.is_delisted(day, code, boundary):
                    return "delisted"
                if (day, code) in elig_non_tradable or (day, code) not in market_vol:
                    return "no bar on this session"
                return None

            targets = {}
            for code, weight in weights.items():
                if _is_untradable_session(code) is not None:
                    # Suspended/delisted/zero-volume name cannot trade today: hold existing shares without calling lot() on a missing bar.
                    targets[code] = amounts.get(code, 0.0)
                    continue
                lot_q = lot(quote_day, code)
                targets[code] = math.floor(max(0, equity - reserve) * weight / marks[code] / lot_q + 1e-9) * lot_q
            recorder.decisions.append(
                {
                    "date": day,
                    "signal_start": previous[day],
                    "signal_end": previous[day],
                    "target_weights": weights,
                    "target_quantities": targets,
                    "previous_quantities": amounts,
                    "reserved_cost_budget": reserve,
                    "optimization": optimization,
                    "execution_price": protocol.execution.price,
                }
            )
            changes = []
            for code in set(targets) | set(amounts):
                cur_q = amounts.get(code, 0.0)
                tgt_q = targets.get(code, 0.0)
                delta = tgt_q - cur_q
                if _is_untradable_session(code) is not None:
                    changes.append((code, delta))
                    continue
                if delta < 0 and tgt_q > 0:
                    # Partial trim matches Qlib's generate_order_for_target_amount_position + portfolio.py:
                    # skip sub-lot post-ex-div drift (0 < cur_q - tgt_q < 1 lot) unless the excess is >= 1 full lot,
                    # in which case round UP to whole lots so the remaining holding stays <= target (pit-engine-guard).
                    lot_q = lot(quote_day, code)
                    if lot_q > 0:
                        excess = cur_q - tgt_q
                        if excess + 1e-12 * max(1.0, lot_q) < lot_q:
                            delta = 0.0
                        else:
                            trim = min(cur_q, math.ceil(excess / lot_q - 1e-6) * lot_q)
                            delta = -trim
                changes.append((code, delta))
            priority = {code: index for index, code in enumerate(weights)}
            changes.sort(
                key=lambda r: (r[1] > 0, priority.get(r[0], len(priority)) if r[1] > 0 else 0, r[0])
            )
            # A name with no bar on this session (a suspension or a gap in the data) cannot trade on it: Cerebro would
            # fill it on its last bar, at that bar's price and date. It is left as it is, as Qlib leaves it (SSE 50:
            # a sell of SH688041 four sessions after its last bar, outside the day's costs and off its lot).
            idle = {}
            for code, quantity in changes:
                if abs(quantity) < 1e-6:
                    continue
                reason = _is_untradable_session(code)
                if reason is not None:
                    idle[code] = reason
            if idle:
                recorder.decisions[-1]["not_traded"] = idle
            for code, quantity in changes:
                # Lot arithmetic on adjusted shares leaves float noise; nothing smaller than a share is an order.
                if abs(quantity) < 1e-6 or code in idle:
                    continue
                order = (
                    self.buy(
                        data=self.feeds[code],
                        size=quantity,
                        exectype=bt.Order.Close if close else bt.Order.Market,
                    )
                    if quantity > 0
                    else self.sell(
                        data=self.feeds[code],
                        size=-quantity,
                        exectype=bt.Order.Close if close else bt.Order.Market,
                    )
                )
                row = {
                    "order_id": f"order-{len(recorder.orders) + 1:06d}",
                    "date": day,
                    "signal_date": previous[day],
                    "instrument": code,
                    "side": "buy" if quantity > 0 else "sell",
                    "requested_quantity": abs(quantity),
                    "routed_quantity": abs(quantity),
                    "filled_quantity": 0.0,
                    "status": "submitted",
                    "native_ref": order.ref,
                    "submission_time": instant(
                        previous[day] if close else day, clock, "close" if close else "open"
                    ).isoformat(),
                    "time_basis": "Native Cerebro order execution; signals only from completed prior bars",
                }
                recorder.orders.append(row)
                self.pending[order.ref] = row
                self.native_pending[order.ref] = order
                order.addinfo(target_day=day)

        def prenext_open(self):
            self.next_open()

        def next_open(self):
            day = self.moment()
            self.current_day = day
            self.session_turnover = 0.0
            if start <= day <= end:
                self.apply_delisting_settlements(day, "open")
                if protocol.execution.price == "next_open":
                    self.submit(day)

        def prenext(self):
            self.next()

        def next(self):
            day = self.moment()
            if start <= day <= end:
                self.apply_delisting_settlements(day, "close")
                equity = float(self.broker.getvalue())
                cost = fills_fee_by_day.get(day, 0.0)
                turnover = fills_notional_by_day.get(day, 0.0) / self.previous_equity
                cash = float(self.broker.getcash())
                bench_val = 0.0
                if day in previous:
                    if protocol.benchmark:
                        p_now = market_close.get((day, protocol.benchmark))
                        p_prev = market_close.get((previous[day], protocol.benchmark))
                        if p_now is not None and p_prev is not None:
                            bench_val = float(p_now / p_prev - 1.0)
                    else:
                        bench_val = float(universe_bench.get(day, 0.0))
                daily.append(
                    {
                        "date": day,
                        "account": equity,
                        "cash": cash,
                        "value": equity - cash,
                        "return": (equity - self.previous_equity + cost) / self.previous_equity,
                        "cost": cost / self.previous_equity,
                        "total_cost": self.total_fees,
                        "turnover": turnover,
                        "bench": bench_val,
                    }
                )
                positions[pd.Timestamp(day)] = self.current()
                self.previous_equity = equity
            if protocol.execution.time_in_force == "ioc":
                for ref, native_order in list(self.native_pending.items()):
                    if native_order.alive():
                        self.cancel(native_order)
                    if not native_order.alive():
                        row = self.pending.pop(ref, None)
                        if row is not None:
                            row.update(
                                status=native_order.getstatusname().lower(),
                                native_status=native_order.getstatusname(),
                            )
                        self.native_pending.pop(ref, None)
            i = calendar_pos[day]
            if (
                protocol.execution.price == "next_close"
                and i + 1 < len(calendar)
                and start <= calendar[i + 1] <= end
            ):
                self.submit(calendar[i + 1], True)

        def notify_order(self, order):
            row = self.pending.get(order.ref)
            if row is None:
                return
            row["native_status"] = order.getstatusname()
            row["status"] = order.getstatusname().lower()
            offset = fill_offsets.get(order.ref, 0)
            bits = list(order.executed.exbits)
            for bit in bits[offset:]:
                day = key(bt.num2date(bit.dt).replace(tzinfo=None), clock=clock)
                quantity = abs(float(bit.size))
                fee = float(bit.comm)
                notional = quantity * float(bit.price)
                self.total_fees += fee
                fills_fee_by_day[day] += fee
                fills_notional_by_day[day] += notional
                if row["side"] == "buy":
                    session_buys[(day[:10], row["instrument"])] += quantity
                recorder.fills.append(
                    {
                        "order_id": row["order_id"],
                        "execution_sequence": len(recorder.fills),
                        "date": day,
                        "instrument": row["instrument"],
                        "side": row["side"],
                        "quantity": quantity,
                        "price": float(bit.price),
                        "notional": notional,
                        "fee": fee,
                        "fee_basis": "native_cerebro_commission",
                        **({"custom_cost": custom_parts.get((day[:10], row["instrument"], round(quantity, 6), round(float(bit.price), 8)), 0.0)} if costs is not None else {}),
                        "fill_time": instant(
                            day, clock, "open" if protocol.execution.price == "next_open" else "close"
                        ).isoformat(),
                        "signal_date": row["signal_date"],
                    }
                )
            fill_offsets[order.ref] = len(bits)
            row.update(
                filled_quantity=abs(float(order.executed.size)),
                unfilled_quantity=abs(float(order.executed.remsize)),
                execution_cost=float(order.executed.comm),
                fill_price=float(order.executed.price) if order.executed.size else None,
            )
            if order.ref in settlement_blocked:
                row["settlement_limit"] = {"rule": "T+1", "blocked_quantity": settlement_blocked[order.ref]}
                if order.executed.remsize:
                    row["unfilled_reason"] = "T+1: shares bought this session can be sold from the next session"
            elif order.status == bt.Order.Margin and not row.get("unfilled_reason"):
                row["unfilled_reason"] = "Insufficient cash after transaction costs and market impact"
            if not order.alive():
                self.pending.pop(order.ref, None)

        def stop(self):
            for row in self.pending.values():
                row.update(
                    status="expired_at_test_end",
                    unfilled_reason="No later eligible native execution before the frozen test end",
                )

    engine = bt.Cerebro(stdstats=False, cheat_on_open=True)
    engine.broker.setcash(protocol.initial_cash)
    # Disable BackBroker.check_submitted() pre-filler pseudo-execution: it evaluates full requested_quantity
    # before filler() trims by volume participation and affordable board lots, causing false Margin rejections
    # under sqrt_adv/quadratic impact. Real execution (_execute ago=0) still strictly enforces cash >= 0 (AQR-RB2-01).
    engine.broker.set_checksubmit(False)
    engine.broker.set_slippage_perc(
        protocol.execution.price_slippage_bps / 10000, slip_open=True, slip_match=True
    )
    native_usage: dict[tuple[str, str], float] = {}
    native_usage_by_day: defaultdict[str, dict[str, float]] = defaultdict(dict)
    blocks = {}
    day_open_state: dict[str, object] = {"day": None, "equity": None, "gross_weight": 0.0}
    feeds_by_name: dict[str, object] = {}
    blocked_reasons = {
        **BLOCKED,
        "insufficient_cash": "Insufficient cash after transaction costs and market impact",
    }

    def _carried_industry(day: str, name: str):
        if carried_industries is None or name not in carried_industries.columns or day not in carried_industries.index:
            return None
        val = carried_industries.at[day, name]
        return None if val is None or (isinstance(val, float) and math.isnan(val)) else val

    def filler(order, price, ago):
        day = key(order.data.datetime.datetime(ago), clock=clock)
        code = order.data._name
        bar_key = (day, code)
        bar_vol_raw = market_vol.get(bar_key)
        if bar_vol_raw is None or (order.isbuy() and bar_key not in elig_set):
            return 0
        boundary = "close" if protocol.execution.price == "next_close" else "open"
        if delisting_tracker is not None and delisting_tracker.is_delisted(day, code, boundary):
            blocks[order.ref] = "suspended"
            return 0
        if bar_key in elig_non_tradable or not (math.isfinite(bar_vol_raw) and bar_vol_raw > 0.0):
            blocks[order.ref] = "suspended"
            return 0
        buy_blocked, sell_blocked = limited.get(bar_key, (False, False))
        if (order.isbuy() and buy_blocked) or (order.issell() and sell_blocked):
            blocks[order.ref] = "limit_up" if order.isbuy() else "limit_down"
            return 0
        used = native_usage.get(bar_key, 0.0)
        vol_cap_qty = max(0.0, bar_vol_raw * protocol.execution.volume_participation - used)
        req_qty = abs(float(order.executed.remsize))
        amount = min(req_qty, vol_cap_qty)
        held = {name: engine.broker.getposition(feed).size for name, feed in feeds_by_name.items()}
        # A holding with no bar today is marked at its last known price, as in the day's decision.
        field = "open" if protocol.execution.price == "next_open" else "close"
        marked_df = marked[field]
        day_in_marked = day in marked_df.index
        marks = {
            name: marked_price(
                float(marked_df.at[day, name]) if (day_in_marked and name in marked_df.columns) else math.nan,
                float(feeds_by_name[name].close[0]) if len(feeds_by_name[name]) else math.nan,
            )
            for name in held
        }
        values = {name: size * marks[name] for name, size in held.items() if size}
        value = sum(values.values())
        raw_cash = float(engine.broker.getcash())
        equity = raw_cash + value
        if day_open_state["day"] != day:
            day_open_state["day"] = day
            day_open_state["equity"] = equity
            day_open_state["gross_weight"] = (
                (value / equity) if (math.isfinite(equity) and equity > 0.0) else 0.0
            )
            if any(q > 0 for q in held.values()) and first_fill_day[0] is None:
                first_fill_day[0] = day
        day_open_equity = float(day_open_state["equity"])
        from raqs.allocation import effective_max_turnover

        eff_turn_limit, _ = effective_max_turnover(
            bounds["max_turnover"],
            previous_gross_weight=float(day_open_state["gross_weight"]),
            has_ever_opened_position=(first_fill_day[0] is not None and day > first_fill_day[0]),
            exempt_initial_deployment=bool(bounds.get("exempt_initial_deployment_turnover", True)),
        )
        bar_vol = bar_vol_raw
        lot_size = lot(day, code)
        day_used = native_usage_by_day.get(day)
        spent = sum(q * marks[name] for name, q in day_used.items()) if day_used else 0.0

        if order.isbuy():
            decision = next((d for d in reversed(recorder.decisions) if d.get("date") == day), None)
            target_budget = (
                sum(decision["target_weights"].values())
                if decision and decision.get("target_weights")
                else None
            )
            maximum = bounds["max_investment"]
            upper_budget = (
                min(v for v in (maximum, target_budget) if v is not None)
                if maximum is not None or target_budget is not None
                else None
            )

            def pushed(before, after, after_equity, holder, bound):
                def total(vals, k):
                    return sum(v for c, v in vals.items() if holder(c) == k)

                own = holder(code)
                for k in {holder(c) for c in after} - {None}:
                    if total(after, k) / after_equity <= bound + 1e-10:
                        continue
                    if k == own or total(before, k) / equity <= bound + 1e-10:
                        return True
                return False

            def buy_feasible(qty: float) -> bool:
                if qty <= 0:
                    return True
                notional = qty * price
                comm = order_cost(day, code, "buy", qty, price, bar_vol, record_custom=False)
                if (raw_cash - notional - comm) < 0.0:
                    return False
                after_equity = equity - comm
                if after_equity <= 0:
                    return False
                if eff_turn_limit is not None and (spent + notional) / day_open_equity > eff_turn_limit + 1e-10:
                    return False
                after_values = {**values}
                after_values[code] = after_values.get(code, 0.0) + notional
                if pushed(values, after_values, after_equity, lambda c: c, protocol.max_weight):
                    return False
                if upper_budget is not None and sum(after_values.values()) / after_equity > upper_budget + 1e-10:
                    return False
                for sector, bound in bounds["industry_max"].items():
                    if pushed(
                        values,
                        after_values,
                        after_equity,
                        lambda c, _sec=sector: _sec if _carried_industry(day, c) == _sec else None,
                        bound,
                    ):
                        return False
                return True

            if lot_size > 0:
                vol_tol = 1e-12 * max(1.0, abs(vol_cap_qty))
                scaled_buy_lots = amount / lot_size
                max_lots = int(math.floor(scaled_buy_lots + 1e-12 * max(1.0, abs(scaled_buy_lots))))
                while max_lots > 0 and max_lots * lot_size > vol_cap_qty + vol_tol:
                    max_lots -= 1
                if max_lots > 0 and not buy_feasible(max_lots * lot_size):
                    lo, hi = 0, max_lots
                    while lo < hi:
                        mid = (lo + hi + 1) // 2
                        if buy_feasible(mid * lot_size):
                            lo = mid
                        else:
                            hi = mid - 1
                    if lo == 0 and (raw_cash - lot_size * price - order_cost(day, code, "buy", lot_size, price, bar_vol, record_custom=False)) < 0.0:
                        blocks[order.ref] = "insufficient_cash"
                    amount = lo * lot_size
                else:
                    amount = max_lots * lot_size
                # Root Cause C: when filler did not clip the requested buy order and floating-point lot
                # arithmetic leaves a sub-1e-10 residual vs req_qty, snap to req_qty (matching sell path L845)
                # so Backtrader completes the order instead of leaving a tiny remsize canceled on IOC.
                if (
                    amount > 0
                    and abs(amount - req_qty) <= 1e-10 * max(1.0, req_qty)
                    and req_qty <= vol_cap_qty + vol_tol
                    and buy_feasible(req_qty)
                ):
                    amount = req_qty
            elif amount > 0 and not buy_feasible(amount):
                lo_q, hi_q = 0.0, float(amount)
                for _ in range(64):
                    if hi_q - lo_q <= 1e-10:
                        break
                    mid_q = (lo_q + hi_q) / 2.0
                    if buy_feasible(mid_q):
                        lo_q = mid_q
                    else:
                        hi_q = mid_q
                amount = lo_q
                if amount <= 1e-9:
                    amount = 0.0
                    blocks[order.ref] = "insufficient_cash"
        else:
            sellable = held[code] - (session_buys[(day[:10], code)] if protocol.region == "cn" else 0.0)
            held_back = min(amount, held[code]) - min(amount, max(0.0, sellable))
            if held_back > 0:
                settlement_blocked[order.ref] = held_back
            amount = min(amount, max(0.0, sellable))
            if eff_turn_limit is not None:
                amount = min(amount, max(0.0, (eff_turn_limit * day_open_equity - spent) / price))
            vol_tol_sell = 1e-12 * max(1.0, abs(vol_cap_qty))
            if amount >= held[code] - 1e-9 and held[code] <= vol_cap_qty + vol_tol_sell:
                amount = held[code]  # closing the holding may include its odd lot ONLY within the bar volume cap
            elif lot_size > 0:
                scaled_sell_lots = amount / lot_size
                sell_lots = int(math.floor(scaled_sell_lots + 1e-12 * max(1.0, abs(scaled_sell_lots))))
                while sell_lots > 0 and sell_lots * lot_size > vol_cap_qty + vol_tol_sell:
                    sell_lots -= 1
                amount = sell_lots * lot_size
                if (
                    amount > 0
                    and abs(amount - req_qty) <= 1e-10 * max(1.0, req_qty)
                    and req_qty <= min(vol_cap_qty, max(0.0, sellable)) + vol_tol_sell
                ):
                    amount = req_qty
            # Seller cash + proceeds < fee guard (parity with Qlib exchange.py: never drive cash < 0!).
            if amount > 0:
                comm = order_cost(day, code, "sell", amount, price, bar_vol, record_custom=False)
                if raw_cash + amount * price < comm - 1e-9:
                    amount = 0.0
                    blocks[order.ref] = "insufficient_cash"
        new_used = used + amount
        native_usage[bar_key] = new_used
        native_usage_by_day[day][code] = new_used
        if amount > 0 and first_fill_day[0] is None:
            first_fill_day[0] = day
        return amount

    engine.broker.set_filler(filler)
    for code, group in frame.groupby("instrument", sort=True):
        values = group.set_index(pd.to_datetime(group.date))[["open", "high", "low", "close", "volume"]]
        data = bt.feeds.PandasData(
            dataname=values,
            timeframe=bt.TimeFrame.Days if clock.timeframe == "day" else bt.TimeFrame.Minutes,
            compression=clock.compression,
        )
        engine.adddata(data, name=code)
        feeds_by_name[code] = data
        # Each instrument's charges read its own bar's volume for market impact.
        engine.broker.addcommissioninfo(Charges(feed=data), name=code)
    engine.addstrategy(Strategy)
    engine.run(runonce=False, preload=True)
    # An order stopped by price limits, delisting/suspension, or cash affordability states its reason explicitly.
    for row in recorder.orders:
        if row.get("native_ref") in blocks and row.get("unfilled_quantity", row["requested_quantity"]) > 1e-9 and not row.get("unfilled_reason"):
            row["unfilled_reason"] = blocked_reasons[blocks[row["native_ref"]]]
        elif row.get("status") == "margin" and not row.get("unfilled_reason"):
            row["unfilled_reason"] = blocked_reasons["insufficient_cash"]
    return {
        "report": pd.DataFrame(daily)
        .set_index(pd.to_datetime([r["date"] for r in daily]))
        .drop(columns="date"),
        "positions": positions,
        "recorder": recorder,
    }
