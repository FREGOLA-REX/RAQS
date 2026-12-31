"""Deterministic reconciliation of existing account records, not another backtest."""

from __future__ import annotations

import math
from collections import defaultdict

import numpy as np

from raqs.contracts import Candidate, Protocol, Refusal, market_impact_rate, sell_tax_rate


def finite_or_none(value):
    return float(value) if value is not None and math.isfinite(float(value)) else None


def same_numbers(actual, claimed):
    """Compare receipt structure exactly and floating arithmetic at roundoff scale."""
    if isinstance(actual, dict) and isinstance(claimed, dict):
        return actual.keys() == claimed.keys() and all(
            same_numbers(actual[key], claimed[key]) for key in actual
        )
    if isinstance(actual, list) and isinstance(claimed, list):
        return len(actual) == len(claimed) and all(same_numbers(a, b) for a, b in zip(actual, claimed))
    if isinstance(actual, bool) or isinstance(claimed, bool):
        return type(actual) is type(claimed) and actual == claimed
    if (
        isinstance(actual, (int, float))
        and isinstance(claimed, (int, float))
        and (isinstance(actual, float) or isinstance(claimed, float))
    ):
        return math.isclose(actual, claimed, rel_tol=1e-12, abs_tol=1e-12)
    return actual == claimed


def reconcile(result, datasets):
    """Agent-side deterministic reconciliation — strictly restricted to authorized search receipts."""
    if result.get("split") != "search":
        raise Refusal("audit_scope", "Only an authorized search receipt can enter Agent-side reconciliation")
    protocol = Protocol.model_validate(result["protocol"])
    return _reconcile_core(result, datasets, protocol.search_end)


def reconcile_internal(result, datasets):
    """Engine-internal deterministic reconciliation covering search, sealed accept, and track splits
    without exposing sealed acceptance details to search agents."""
    split = result.get("split")
    if split not in {"search", "accept", "track"}:
        raise Refusal("audit_scope", f"Unsupported receipt split for internal reconciliation: {split}")
    protocol = Protocol.model_validate(result["protocol"])
    if split == "search":
        through_date = protocol.search_end
    elif split == "accept":
        through_date = protocol.accept_end
    else:
        daily = result.get("daily") or []
        if not daily:
            raise Refusal("audit_calendar", "Tracking receipt must contain at least one daily observation")
        through_date = daily[-1]["date"]
    return _reconcile_core(result, datasets, through_date)


def _reconcile_core(result, datasets, through_date: str):
    from raqs.data import DelistingSettlementTracker, carried_prices
    from raqs.portfolio import marked_price
    from raqs.provenance import source_version
    from raqs.universe import dataset_clock_context

    protocol = Protocol.model_validate(result["protocol"])
    minimum_basis = result.get("execution", {}).get("minimum_fee_basis", "legacy_combined_charges")
    if minimum_basis not in {"commission", "legacy_combined_charges"}:
        raise Refusal("audit_cost_model", "Unknown minimum-fee basis in the execution receipt")
    candidate = Candidate.model_validate(result["candidate"])
    daily, orders, positions = result["daily"], result["orders"], result["positions"]
    dates = [row["date"] for row in daily]
    if not dates or dates != sorted(set(dates)):
        raise Refusal("audit_calendar", "Daily observations must have unique ordered dates")
    account = np.array([row["account"] for row in daily], dtype=float)
    gross = np.array([row["return"] for row in daily], dtype=float)
    costs = np.array([row["cost"] for row in daily], dtype=float)
    if not np.isfinite([account, gross, costs]).all() or (account <= 0).any():
        raise Refusal("audit_values", "Invalid account, return or cost observations")
    previous = np.r_[protocol.initial_cash, account[:-1]]
    net = account / previous - 1
    running_high = np.maximum.accumulate(np.r_[protocol.initial_cash, account])[1:]
    drawdown = account / running_high - 1
    meta = datasets.metadata(result["dataset"])
    req_subset = (
        ("delisted", "liquidation_price", "st")
        if protocol.price_limits == "a_share"
        else ("delisted", "liquidation_price")
    )
    combined_attrs = datasets.pit_attributes_subset(result["dataset"], req_subset)
    lifecycle_attrs = [r for r in combined_attrs if r.get("field") in {"delisted", "liquidation_price"}]
    st_attrs = [r for r in combined_attrs if r.get("field") == "st"]
    audit_panel_cols = ["date", "instrument", "available_at", "open", "high", "low", "close", "volume", "amount"]
    if protocol.slippage_tiers:
        audit_panel_cols.extend(["float_market_cap", "total_market_cap"])
    original = datasets.frame(result["dataset"], through=through_date, _readonly=True, columns=audit_panel_cols)
    exec_region, exec_clock = dataset_clock_context(meta, original, region=protocol.region)
    exec_boundary = "close" if protocol.execution.price == "next_close" else "open"
    from raqs.clock import cutoff_utc_iso
    from raqs.universe import required_fields as _uni_required

    audit_cutoff_ts = cutoff_utc_iso(str(through_date), region=exec_region, clock=exec_clock) if through_date is not None else None
    audit_vis_codes = set(original["instrument"].unique().tolist()) if len(original) else set()
    pool_cache: dict[str, object] = {}

    def _audit_pool_fields(*, slim: bool) -> set[str]:
        if slim and protocol.universe.min_market_cap is None:
            return {"member", "st", "tradable", "delisted", "liquidation_price", "industry"}
        needed: set[str] = set(_uni_required(protocol.universe)) | {
            "member",
            "st",
            "tradable",
            "delisted",
            "liquidation_price",
            "industry",
            "market_cap",
            "float_market_cap",
            "total_market_cap",
            "benchmark_weight",
        }
        if protocol.slippage_tiers:
            from raqs.slippage import member_field as _slippage_member_field

            own_index = (meta.get("source") or {}).get("index")
            for tier in protocol.slippage_tiers:
                if tier.member_of is not None:
                    needed.add(_slippage_member_field(tier.member_of, own_index))
        return needed

    def _get_pool(boundary: str, *, slim: bool = False):
        cache_k = f"{boundary}:{'slim' if slim else 'full'}"
        cached = pool_cache.get(cache_k)
        if cached is None and slim:
            cached = pool_cache.get(f"{boundary}:full")
        if cached is None:
            from raqs.universe import select

            pool_fields = _audit_pool_fields(slim=slim)
            tbl = datasets.pit_attributes_table(
                result["dataset"],
                fields=pool_fields,
                through_ts=audit_cutoff_ts,
                instruments=audit_vis_codes if audit_vis_codes else None,
            )
            cached = select(
                original,
                tbl,
                protocol.universe,
                protocol.region,
                boundary=boundary,
                metadata=meta,
                include_attribute_versions=False,
                fields=pool_fields,
            )
            pool_cache[cache_k] = cached
        return cached

    # Each fill's cash slippage by the same rule execution charged it with (§68), from the data, not the record.
    slippage = lambda day, code: protocol.slippage_bps  # noqa: E731
    if protocol.slippage_tiers:
        from raqs.slippage import slippage_rates

        pool = _get_pool(exec_boundary)
        slippage = slippage_rates(protocol, original, pool, meta["source"].get("index"))
    fee, turnover, price_ok, volume_ok, unit_ok = 0.0, 0.0, True, True, True
    charge_kinds = ["commission", "cash_slippage_charge", "sell_tax", "market_impact", "minimum_charge_top_up"]
    # A custom cost model's part of each fill (platform design §53): it only adds to the declared costs, which are
    # checked exactly; its own amount is what the method answered, recorded with the fill.
    if protocol.custom_costs is not None:
        charge_kinds.append("custom_costs")
    annual_costs = {}
    for day in dates:
        year = day[:4]
        if year not in annual_costs:
            annual_costs[year] = {
                "fills": 0, "components": dict.fromkeys(charge_kinds, 0.0),
                "by_side": {side: {"fills": 0, "filled_notional": 0.0} for side in ("buy", "sell")},
                "recorded": [], "tax": defaultdict(float), "slippage": defaultdict(float),
                "prior_equity_charges": [],
            }
    for day, rate in zip(dates, costs):
        annual_costs[day[:4]]["prior_equity_charges"].append(float(rate))
    recorded_fees, fee_residuals = [], []
    fee_mismatches = 0
    fee_rtol, fee_atol = 1e-8, 1e-6
    sides = {side: {"fills": 0, "filled_notional": 0.0} for side in ("buy", "sell")}
    # Each failing fill with what was expected, so a reader can find and explain it rather than only see a red check.
    exceptions = []
    held_after = {row["date"]: row.get("stocks", {}) for row in positions}

    def closes(order):
        remaining = held_after.get(order["date"], {}).get(order["instrument"], {})
        return float(remaining.get("amount", 0.0) if isinstance(remaining, dict) else 0.0) <= 1e-6

    dates_set = set(dates)
    order_keys = {(o["date"], o["instrument"]) for o in orders}
    order_dates = {o["date"] for o in orders}
    order_insts = {o["instrument"] for o in orders}
    # Build O(1) lookup table ONLY for traded (date, instrument) bars using vectorized filtering (avoids 1.5M Python loop)
    market_by_key: dict[tuple[str, str], tuple[float, float, float, float, float, float]] = {}
    if order_keys and len(original):
        orig_sub = original.loc[original["instrument"].isin(order_insts) & original["date"].isin(order_dates)]
        if len(orig_sub):
            has_factor = "factor" in orig_sub.columns
            fac_iter = orig_sub["factor"].tolist() if has_factor else [1.0] * len(orig_sub)
            for d, c, o_p, h_p, l_p, cl_p, vol_p, fac_p in zip(
                orig_sub["date"].tolist(),
                orig_sub["instrument"].tolist(),
                orig_sub["open"].tolist(),
                orig_sub["high"].tolist(),
                orig_sub["low"].tolist(),
                orig_sub["close"].tolist(),
                orig_sub["volume"].tolist(),
                fac_iter,
            ):
                k = (d, c)
                if k in order_keys:
                    market_by_key[k] = (
                        float(o_p),
                        float(h_p),
                        float(l_p),
                        float(cl_p),
                        float(vol_p),
                        float(fac_p),
                    )

    for index, order in enumerate(orders):
        if order["date"] not in dates_set:
            raise Refusal("audit_order_date", "A fill is outside the reported account calendar")
        row_open, row_high, row_low, row_close, row_volume, row_factor = market_by_key[
            (order["date"], order["instrument"])
        ]
        value = order["quantity"] * order["price"]
        turnover += value
        sides[order["side"]]["fills"] += 1
        sides[order["side"]]["filled_notional"] += value
        bar = row_volume * order["price"]
        impact = market_impact_rate(protocol.execution, value, bar)
        tax = sell_tax_rate(protocol.sell_tax, protocol.sell_tax_bps, order["date"]) if order["side"] == "sell" else 0.0
        slipped = slippage(order["date"], order["instrument"])
        variable_fee = value * ((protocol.fee_bps + slipped) / 10000 + impact + tax)
        floor_base = value * protocol.fee_bps / 10000 if minimum_basis == "commission" else variable_fee
        top_up = max(0.0, protocol.min_fee - floor_base)
        custom = float(order.get("custom_cost", 0.0)) if protocol.custom_costs is not None else 0.0
        if custom < 0:
            exceptions.append({"check": "per_fill_fees", "source_index": index, "date": order["date"], "instrument": order["instrument"], "side": order["side"], "custom_cost": custom, "rule": "a custom cost model only adds to the declared costs"})
            fee_mismatches += 1
        expected_fee = variable_fee + top_up + custom
        fee += expected_fee
        year = annual_costs[order["date"][:4]]
        year["fills"] += 1
        side = year["by_side"][order["side"]]
        side["fills"] += 1
        side["filled_notional"] += value
        recorded_fee = finite_or_none(order.get("fee"))
        if recorded_fee is not None:
            recorded_fees.append(recorded_fee)
            year["recorded"].append(recorded_fee)
            fee_residuals.append(recorded_fee - expected_fee)
            if not math.isclose(recorded_fee, expected_fee, rel_tol=fee_rtol, abs_tol=fee_atol):
                fee_mismatches += 1
                exceptions.append({"check": "per_fill_fees", "source_index": index, "date": order["date"], "instrument": order["instrument"], "side": order["side"], "recorded_fee": recorded_fee, "expected_fee": expected_fee, "residual": recorded_fee - expected_fee})
        components = {
            "commission": value * protocol.fee_bps / 10000,
            "cash_slippage_charge": value * slipped / 10000,
            "sell_tax": value * tax,
            "market_impact": value * impact,
            "minimum_charge_top_up": top_up,
        }
        if protocol.custom_costs is not None:
            components["custom_costs"] = custom
        for component, amount in components.items():
            year["components"][component] += amount
        if order["side"] == "sell":
            year["tax"][tax] += components["sell_tax"]
        year["slippage"][slipped] += components["cash_slippage_charge"]
        expected_price = (
            row_close
            if protocol.execution.price == "next_close"
            else min(row_high, row_open * (1 + protocol.execution.price_slippage_bps / 10000))
            if order["side"] == "buy"
            else max(row_low, row_open * (1 - protocol.execution.price_slippage_bps / 10000))
        )
        fill = {key: order.get(key) for key in ("date", "instrument", "side", "quantity", "price")}
        if not np.isclose(order["price"], expected_price, rtol=2e-6, atol=1e-6):
            price_ok = False
            exceptions.append({**fill, "check": "open_fill_prices", "expected_price": float(expected_price)})
        if order["quantity"] > row_volume * protocol.execution.volume_participation + 1e-3:
            volume_ok = False
            exceptions.append({**fill, "check": "volume_cap", "cap": float(row_volume * protocol.execution.volume_participation)})
        traded = order["quantity"] * row_factor
        whole = bool(np.isclose(traded / protocol.trade_unit, round(traded / protocol.trade_unit), atol=1e-4))
        # Exchange rules let a sell that closes the whole holding include its odd lot (adjusted holdings carry
        # reinvested dividends as fractional traded shares).
        if not (whole or (order["side"] == "sell" and closes(order))):
            unit_ok = False
            exceptions.append({**fill, "check": "trade_units", "traded_shares": float(traded), "trade_unit": protocol.trade_unit, "rule": "buys and partial sells trade whole lots; a sell closing the holding may include its odd lot"})
    from raqs.limits import limit_flags

    rebalance_dates = set(
        result.get("execution", {}).get("rebalance_dates", dates[:: candidate.rebalance_every])
    )
    held_codes = {
        code
        for pos in positions
        if pos["date"] in rebalance_dates
        for code in (pos.get("stocks") or ())
    }
    limit_insts = order_insts | held_codes
    if limit_insts and len(original):
        limit_bars = original.loc[original["instrument"].isin(limit_insts)]
    else:
        limit_bars = original.iloc[:0]
    # W2-AUDIT-PIT-01 / AQR-DEEP-R-Q03: Enforce full fail-closed PIT & required-field validation of
    # protocol.universe unconditionally across all regions (CN/US/other) and even on 0-fill backtests.
    from raqs.contracts import UniverseSpec
    from raqs.universe import field_pit_status, require_pit_field, required_fields, select

    req_u_fields = required_fields(protocol.universe)
    if req_u_fields:
        for req_f in req_u_fields:
            require_pit_field(meta, req_f, f"universe.{req_f}")
        declared_fields = set((meta.get("attributes") or {}).get("fields") or ())
        eligible_declared = {
            f for f in declared_fields if field_pit_status(meta, f).get("pit_eligible", True)
        }
        missing_req = sorted(req_u_fields - eligible_declared)
        if missing_req:
            raise Refusal(
                "universe_fields",
                f"Missing historical attributes: {missing_req}",
            )
    if protocol.price_limits == "a_share" and len(limit_bars):
        if st_attrs:
            st_has_true_insts = {
                r.get("instrument")
                for r in st_attrs
                if r.get("instrument") in limit_insts and bool(r.get("value"))
            }
            if st_has_true_insts:
                st_sub = [r for r in st_attrs if r.get("instrument") in st_has_true_insts]
                st_bars = limit_bars.loc[limit_bars["instrument"].isin(st_has_true_insts)]
                limit_pool = select(
                    st_bars,
                    st_sub,
                    UniverseSpec(require_member=False, exclude_st=True, require_tradable=False),
                    protocol.region,
                    boundary="close",
                    metadata=meta,
                    include_attribute_versions=False,
                )
            else:
                limit_pool = None
        else:
            limit_pool = None
    else:
        limit_pool = None
    limits_df = limit_flags(limit_bars, protocol, limit_pool) if len(limit_bars) else limit_flags(original.iloc[:0], protocol, None)
    limits_by_key: dict[tuple[str, str], tuple[bool, bool, float, float]] = {}
    if order_keys and len(limits_df):
        lim_sub = limits_df.loc[limits_df["instrument"].isin(order_insts) & limits_df["date"].isin(order_dates)]
        if len(lim_sub):
            for d, c, lb, ls, lu, ld in zip(
                lim_sub["date"].tolist(),
                lim_sub["instrument"].tolist(),
                lim_sub["limit_buy"].tolist(),
                lim_sub["limit_sell"].tolist(),
                lim_sub["limit_up"].tolist(),
                lim_sub["limit_down"].tolist(),
            ):
                k = (d, c)
                if k in order_keys:
                    limits_by_key[k] = (bool(lb), bool(ls), lu, ld)
    for order in orders:
        lim_buy, lim_sell, lim_up, lim_down = limits_by_key[(order["date"], order["instrument"])]
        if (order["side"] == "buy" and lim_buy) or (order["side"] == "sell" and lim_sell):
            exceptions.append({**{key: order.get(key) for key in ("date", "instrument", "side", "quantity", "price")}, "check": "price_limits", "limit_up": finite_or_none(lim_up), "limit_down": finite_or_none(lim_down)})
    volume_by_bar = defaultdict(float)
    for fill in orders:
        volume_by_bar[(fill["date"], fill["instrument"])] += fill["quantity"]
    # Turnover on the receipt's one definition, recomputed from the fills: each bar's buys plus sells over the equity
    # before it. Readers cite this, never a traded value over capital of their own (C1 on r47: two studies of one
    # measurement reported 53.82x initial capital and 30.69x prior equity).
    traded_by_day = defaultdict(float)
    for fill in orders:
        traded_by_day[fill["date"]] += fill["quantity"] * fill["price"]
    recomputed_turnover = float(sum(traded_by_day.get(day, 0.0) / base for day, base in zip(dates, previous)))
    volume_ok &= all(
        quantity <= market_by_key[pair][4] * protocol.execution.volume_participation + 1e-3
        for pair, quantity in volume_by_bar.items()
    )
    checks = {
        "account_returns": bool(np.allclose(net, gross - costs, rtol=1e-7, atol=1e-10)),
        "net_endpoint": bool(
            np.isclose(account[-1] / protocol.initial_cash - 1, result["metrics"]["net_return"], atol=1e-10)
        ),
        "gross_compounding": bool(
            np.isclose(np.prod(1 + gross) - 1, result["metrics"]["gross_return"], atol=1e-10)
        ),
        "net_compounding": bool(
            np.isclose(np.prod(1 + gross - costs) - 1, result["metrics"]["net_return"], atol=1e-10)
        ),
        "maximum_drawdown": bool(np.isclose(drawdown.min(), result["metrics"]["max_drawdown"], atol=1e-10)),
        "total_execution_cost": bool(
            np.isclose(fee, result["metrics"]["total_execution_cost"], rtol=1e-8, atol=1e-6)
        ),
        "turnover": bool(np.isclose(recomputed_turnover, result["metrics"]["turnover"], rtol=1e-6, atol=1e-9)) if result["metrics"].get("turnover") is not None else None,
        "per_fill_fees": fee_mismatches == 0 if len(recorded_fees) == len(orders) else None,
        "recorded_fee_accumulation": bool(np.isclose(math.fsum(recorded_fees), result["metrics"]["total_execution_cost"], rtol=fee_rtol, atol=fee_atol)) if len(recorded_fees) == len(orders) else None,
        "daily_fee_accumulation": bool(
            np.isclose(
                np.sum(previous * costs), result["metrics"]["total_execution_cost"], rtol=1e-8, atol=1e-6
            )
        ),
        "execution_charge_model": result["execution"]["flat_execution_charge_bps"]
        == protocol.fee_bps + protocol.slippage_bps
        and result["execution"].get("slippage_tiers", []) == [tier.model_dump(mode="json") for tier in protocol.slippage_tiers]
        and result["execution"].get("sell_tax_bps", 0) == protocol.sell_tax_bps
        and result["execution"].get("sell_tax", "flat") == protocol.sell_tax,
        "open_fill_prices": bool(price_ok),
        "volume_cap": bool(volume_ok),
        "trade_units": bool(unit_ok),
        "price_limits": not any(item["check"] == "price_limits" for item in exceptions),
    }
    if protocol.region == "cn":
        # T+1: each session's sells of a name fit within what was held when the session opened.
        opening, carried = {}, {}
        for position in positions:
            opening.setdefault(position["date"][:10], dict(carried))
            carried = {code: float(stock.get("amount", 0.0)) for code, stock in position.get("stocks", {}).items()}
        sold = defaultdict(float)
        for order in orders:
            if order["side"] == "sell":
                sold[(order["date"][:10], order["instrument"])] += order["quantity"]
        for (session, code), quantity in sold.items():
            held = opening.get(session, {}).get(code, 0.0)
            if quantity > held + 1e-6:
                exceptions.append({"check": "settlement", "session": session, "instrument": code, "sold": quantity, "held_at_open": held, "rule": "T+1: shares bought in a session can be sold from the next session"})
        checks["settlement"] = not any(item["check"] == "settlement" for item in exceptions)
    if all("cash" in row and "value" in row for row in daily):
        checks["cash_plus_positions"] = bool(
            np.allclose(account, [row["cash"] + row["value"] for row in daily], rtol=1e-8, atol=1e-6)
        )
    else:
        checks["cash_plus_positions"] = None
    # Independent reference cash, share, and causal delisting settlement conservation ledger (CX-RA-19 / R2-B / §3.3).
    max_cash_residual: float | None = None
    max_position_residual: float | None = None
    expected_settlements: list[dict] = []
    recorded_settlements = list(result.get("delisting_settlements") or [])
    if len(positions) == len(daily) and [row["date"] for row in positions] == dates and len(recorded_fees) == len(orders):
        ref_tracker = (
            DelistingSettlementTracker(lifecycle_attrs, dates, region=exec_region, clock=exec_clock)
            if lifecycle_attrs
            else None
        )
        orders_by_day: dict[str, list[dict]] = defaultdict(list)
        for fill in orders:
            orders_by_day[fill["date"]].append(fill)
        ref_cash = float(protocol.initial_cash)
        ref_shares: dict[str, float] = {}
        cash_res_max = 0.0
        pos_res_max = 0.0
        for idx, (day_row, pos_row) in enumerate(zip(daily, positions)):
            day = day_row["date"]
            if ref_tracker is not None:
                for act in ref_tracker.due_settlements(day, "open", ref_shares):
                    expected_settlements.append(act)
                    if act["event_type"] == "delisting_settlement":
                        ref_shares.pop(act["instrument"], None)
                    ref_cash += float(act["cash_delta"])
            for fill in orders_by_day.get(day, ()):
                qty = float(fill["quantity"])
                notional = float(fill["notional"])
                fill_fee = float(fill["fee"])
                code = fill["instrument"]
                if fill["side"] == "buy":
                    ref_cash -= notional + fill_fee
                    ref_shares[code] = ref_shares.get(code, 0.0) + qty
                else:
                    ref_cash += notional - fill_fee
                    rem = ref_shares.get(code, 0.0) - qty
                    if abs(rem) <= 1e-9:
                        ref_shares.pop(code, None)
                    else:
                        ref_shares[code] = rem
            if ref_tracker is not None:
                for act in ref_tracker.due_settlements(day, "close", ref_shares):
                    expected_settlements.append(act)
                    if act["event_type"] == "delisting_settlement":
                        ref_shares.pop(act["instrument"], None)
                    ref_cash += float(act["cash_delta"])
            rec_stocks = pos_row.get("stocks") or {}
            rec_cash = (
                float(day_row["cash"])
                if "cash" in day_row and day_row["cash"] is not None
                else float(account[idx]) - sum(float(s["amount"]) * float(s["price"]) for s in rec_stocks.values())
            )
            cash_err = abs(rec_cash - ref_cash)
            cash_res_max = max(cash_res_max, cash_err)
            if cash_err > max(1e-6, 1e-12 * max(1.0, abs(ref_cash))):
                exceptions.append(
                    {
                        "check": "cash_conservation",
                        "date": day,
                        "recorded_cash": rec_cash,
                        "expected_cash": ref_cash,
                        "residual": rec_cash - ref_cash,
                    }
                )
            for code in set(ref_shares) | set(rec_stocks):
                rec_qty = float(rec_stocks.get(code, {}).get("amount", 0.0))
                exp_qty = float(ref_shares.get(code, 0.0))
                pos_err = abs(rec_qty - exp_qty)
                pos_res_max = max(pos_res_max, pos_err)
                if pos_err > 1e-6:
                    exceptions.append(
                        {
                            "check": "position_conservation",
                            "date": day,
                            "instrument": code,
                            "recorded_shares": rec_qty,
                            "expected_shares": exp_qty,
                            "residual": rec_qty - exp_qty,
                        }
                    )
        max_cash_residual = cash_res_max
        max_position_residual = pos_res_max
        checks["cash_conservation"] = not any(item["check"] == "cash_conservation" for item in exceptions)
        checks["position_conservation"] = not any(item["check"] == "position_conservation" for item in exceptions)
        if expected_settlements or recorded_settlements:
            settlement_ok = len(expected_settlements) == len(recorded_settlements) and all(
                e["event_type"] == r.get("event_type")
                and e["date"] == r.get("date")
                and e["boundary"] == r.get("boundary")
                and e["instrument"] == r.get("instrument")
                and math.isclose(e["shares"], float(r.get("shares", 0.0)), rel_tol=1e-9, abs_tol=1e-6)
                and math.isclose(e["liquidation_price"], float(r.get("liquidation_price", 0.0)), rel_tol=1e-9, abs_tol=1e-6)
                and math.isclose(e["cash_delta"], float(r.get("cash_delta", 0.0)), rel_tol=1e-9, abs_tol=1e-6)
                for e, r in zip(expected_settlements, recorded_settlements)
            )
            checks["delisting_settlements"] = bool(settlement_ok)
            if not settlement_ok:
                exceptions.append(
                    {
                        "check": "delisting_settlements",
                        "expected_count": len(expected_settlements),
                        "recorded_count": len(recorded_settlements),
                    }
                )
    price = "close" if protocol.execution.price == "next_close" else "open"
    claimed = result.get("risk_audit", {})
    # Receipts written since forced breaches were defined grade them; compliance then counts only the others. Older
    # receipts are checked by the rule they were written under.
    graded = "forced_breaches" in claimed
    from raqs.panel_sidecar import load_execution_universe

    eu_snapshots = load_execution_universe(result, data_root=datasets.root.parent)
    universe_by_date = {row["date"]: row for row in (eu_snapshots or ())}
    universe_eligible_sets = {row["date"]: set(row["eligible"]) for row in (eu_snapshots or ())}
    blocked = {}
    if graded:
        from raqs.portfolio import forced_cause, unsellable

        reb_bars = (
            limit_bars.loc[limit_bars["date"].isin(rebalance_dates) & limit_bars["instrument"].isin(held_codes)]
            if held_codes and len(limit_bars)
            else original.iloc[:0]
        )
        reb_limits = (
            limits_df.loc[limits_df["date"].isin(rebalance_dates) & limits_df["instrument"].isin(held_codes)]
            if held_codes and len(limits_df)
            else limits_df.iloc[:0]
        )
        blocked = unsellable(reb_bars, reb_limits, result.get("execution_orders", []), price)

    def forced(date, code):
        if not graded:
            return False
        snapshot = universe_by_date.get(date)
        reasons = (
            snapshot["excluded"].get(code)
            or ([] if code in universe_eligible_sets.get(date, ()) else ["missing_open_quote"])
        ) if snapshot else []
        return forced_cause(reasons, blocked.get((date, code))) is not None

    maximum_weight, feasible = 0.0, None
    if len(positions) == len(daily) and [row["date"] for row in positions] == dates:
        # A holding without a bar that day (suspended, out of the source) is valued at its last known price, as the
        # engine's own risk audit values it; pending-settlement delisted holdings carry their account mark.
        # Each instrument's carried price series is strictly independent, so filter to held codes before pivoting.
        marks_bars = (
            original.loc[original["instrument"].isin(held_codes)]
            if held_codes and len(original)
            else original.iloc[:0]
        )
        marks_attrs = [r for r in lifecycle_attrs if r.get("instrument") in held_codes] if held_codes else []
        marks = (
            carried_prices(
                marks_bars,
                price,
                attributes=marks_attrs,
                region=exec_region,
                boundary="close" if price == "close" else "open",
                clock=exec_clock,
                calendar=dates,
            )
            if len(marks_bars)
            else original.iloc[:0].pivot(index="date", columns="instrument", values=price)
        )
        heavy = set()
        for index, position in enumerate(positions):
            if position["date"] not in rebalance_dates:
                continue
            stocks = position["stocks"]
            cash = account[index] - sum(stock["amount"] * stock["price"] for stock in stocks.values())
            values = [
                stock["amount"]
                * marked_price(
                    float(marks.at[position["date"], code])
                    if (position["date"] in marks.index and code in marks.columns)
                    else math.nan,
                    stock.get("price"),
                )
                for code, stock in stocks.items()
            ]
            opening_equity = cash + sum(values)
            if opening_equity <= 0:
                raise Refusal("audit_equity", "Opening equity is nonpositive")
            for code, value in zip(stocks, values):
                maximum_weight = max(maximum_weight, value / opening_equity)
                if value / opening_equity > protocol.max_weight + 1e-6:
                    heavy.add((position["date"], code))
        feasible = not any(not forced(*pair) for pair in heavy)
    checks["risk_receipt_matches"] = (
        feasible == claimed.get("weight_compliant", claimed.get("compliant"))
        if feasible is not None and "compliant" in claimed
        else None
    )
    universe_feasible = None
    if eu_snapshots is not None:
        snapshots = eu_snapshots
        if [r["date"] for r in snapshots] != dates or len(positions) != len(dates):
            raise Refusal(
                "audit_universe_calendar", "Opening eligibility must cover the original account calendar"
            )
        exclusions = {
            (p["date"], code)
            for p, snapshot in zip(positions, snapshots)
            if p["date"] in rebalance_dates
            for code, stock in p["stocks"].items()
            if stock["amount"] > 0 and code not in universe_eligible_sets.get(p["date"], ())
        }
        universe_feasible = not any(not forced(*pair) for pair in exclusions)
        reported = {
            (b["date"], b["instrument"]): bool(b.get("forced"))
            for b in claimed.get("breaches", [])
            if b.get("constraint") == "universe"
        }
        checks["opening_universe_receipt_matches"] = (
            universe_feasible == claimed.get("universe_compliant")
            and exclusions == set(reported)
            and all(reported[pair] == forced(*pair) for pair in exclusions)
        )
        feasible = feasible and universe_feasible if feasible is not None else None
    if candidate.portfolio.kind != "top_k" or protocol.portfolio_constraints is not None:
        from raqs.allocation import audit_allocations

        opening_pool = _get_pool(exec_boundary)
        allocation = audit_allocations(
            result,
            original,
            opening_pool,
            attributes=lifecycle_attrs,
            region=exec_region,
            clock=exec_clock,
        )
        checks["portfolio_constraint_receipt_matches"] = allocation["compliant"] == claimed.get(
            "portfolio_compliant"
        ) and same_numbers(allocation, result.get("allocation_audit"))
        feasible = feasible and allocation["compliant"] if feasible is not None else None
    periods = []
    for year, amounts in annual_costs.items():
        modeled = math.fsum(amounts["components"].values())
        recorded = math.fsum(amounts["recorded"]) if len(amounts["recorded"]) == amounts["fills"] else None
        periods.append({
            "year": year,
            "fills": amounts["fills"],
            "by_side": amounts["by_side"],
            "components": amounts["components"],
            "modeled_total": modeled,
            "recorded_total": recorded,
            "aggregate_residual": recorded - modeled if recorded is not None else None,
            "sum_daily_charge_rate": math.fsum(amounts["prior_equity_charges"]),
            "sell_tax_by_rate": [{"bps": rate * 10_000, "charge": charge} for rate, charge in sorted(amounts["tax"].items())],
            "cash_slippage_by_rate": [{"bps": rate, "charge": charge} for rate, charge in sorted(amounts["slippage"].items())],
        })
    return {
        "numeric_checks_passed": all(value is True for value in checks.values()),
        "checks": checks,
        "constraints_compliant": feasible,
        "constraints_scope": [
            "scheduled_rebalance_open_weight",
            *(["scheduled_rebalance_open_universe"] if universe_feasible is not None else []),
            *(
                ["scheduled_rebalance_open_portfolio"]
                if candidate.portfolio.kind != "top_k" or protocol.portfolio_constraints is not None
                else []
            ),
        ],
        "coverage": {"daily_rows": len(daily), "fills": len(orders), "positions": len(positions)},
        "ledger_reconciliation": {
            "split": result.get("split"),
            "through_date": through_date,
            "max_cash_residual": max_cash_residual,
            "max_position_residual": max_position_residual,
            "expected_delisting_settlements": len(expected_settlements),
            "recorded_delisting_settlements": len(recorded_settlements),
        },
        "exceptions": exceptions[:40],
        "exception_count": len(exceptions),
        "cash_charge_reconciliation": {
            "minimum_fee_basis": minimum_basis,
            "total_fills": len(orders),
            "by_side": sides,
            "checked_fills": len(recorded_fees),
            "missing_or_nonfinite_fees": len(orders) - len(recorded_fees),
            "mismatched_fills": fee_mismatches,
            "recorded_total": math.fsum(recorded_fees) if len(recorded_fees) == len(orders) else None,
            "aggregate_residual": math.fsum(recorded_fees) - fee if len(recorded_fees) == len(orders) else None,
            "maximum_absolute_fill_residual": max(map(abs, fee_residuals), default=0.0) if fee_residuals or not orders else None,
            "tolerance": {"relative": fee_rtol, "absolute_currency": fee_atol},
            "basis": "Recorded fee minus the declared model's charge on the actual filled notional, before display rounding; no per-fill currency rounding is assumed. Missing recorded fees are not reconstructed as verification evidence.",
        },
        "annual_cash_charges": {
            "basis": "Components decompose each declared cash charge on actual fills. The charge rate sums recorded daily charges relative to the changing prior account equity. It is an additive rate, not the difference of compounded returns.",
            "periods": periods,
        },
        "recomputed": {
            "net_return": float(account[-1] / protocol.initial_cash - 1),
            "gross_return": float(np.prod(1 + gross) - 1),
            "max_drawdown": float(drawdown.min()),
            "drawdown_trough": dates[int(np.argmin(drawdown))],
            "total_execution_cost": fee,
            "cash_cost_components": {
                component: math.fsum(amounts["components"][component] for amounts in annual_costs.values())
                for component in charge_kinds
            },
            "cash_cost_component_basis": "Decomposition of the declared cash-charge model. per_fill_fees checks each recorded native charge; total_execution_cost checks the combined total. These are not broker-supplied line items. The minimum-charge excess is separate. Price slippage effects on fill prices are not cash fees and are excluded.",
            "traded_value": turnover,
            "traded_value_basis": "Account currency, buys plus sells over the run; turnover below is the multiple to cite",
            "turnover": recomputed_turnover,
            "turnover_basis": (result.get("units") or {}).get("turnover") or "Sum over account bars of (buy notional + sell notional) / previous bar account equity; first denominator is initial cash; not divided by two and not annualized",
            "maximum_rebalance_open_weight": maximum_weight,
        },
        "factor_evaluation": result.get(
            "factor_evaluation", {"universe": "Not explicitly declared in this historical receipt"}
        ),
        "source": {
            "minimum_fee_basis": minimum_basis,
            "dataset": result["dataset"],
            "engine_versions": result["versions"],
            "audit_source_version": source_version(),
            "protocol": protocol.model_dump(),
        },
        "limitations": [
            *(["Historical execution applied min_fee to combined charges, not commission alone. Arithmetic reconciliation does not certify a commission-only minimum."] if minimum_basis == "legacy_combined_charges" and protocol.min_fee > 0 else []),
            "Reconciles existing fills/account and declared flat charges; does not rerun a strategy or prove profitability.",
            "Factor formulas and IC are not recomputed by this account audit.",
            "Risk scope is post-fill rebalance opening marks, not continuous intraday feasibility.",
        ],
    }
