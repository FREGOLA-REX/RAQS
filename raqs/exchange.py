"""Position-aware routing limits around Qlib's original execution and accounting."""

import math
import re
from bisect import bisect_left, bisect_right
from collections import defaultdict
from copy import copy

import numpy as np
import pandas as pd

from raqs.allocation import constraint_values
from raqs.clock import key as time_key
from raqs.contracts import Refusal, finite, market_impact_rate, sell_tax_rate
from raqs.portfolio import build_volume_lookup, marked_price

_VOL_MUL_RE = re.compile(r"^\$volume\s*\*\s*([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$")


def _make_fast_grid_quote_cls(grid_box: list):
    """Build a Qlib `BaseQuote` subclass backed directly by 2D `(n_codes, n_dates)` NumPy arrays.

    Eliminates `NumpyQuote.__init__`'s 1,181-stock groupby/IndexData construction (3.1s -> 0.01s) and
    serves `get_data()` via O(1) 2D array indexing (2.9s -> 0.15s) while falling back seamlessly to
    `NumpyQuote` if the fast grid was not populated.
    """
    from qlib.backtest.high_performance_ds import BaseQuote, NumpyQuote
    from qlib.utils import index_data as idd
    from qlib.utils.time import Freq, is_single_value

    class FastGridQuote(BaseQuote):
        def __init__(self, quote_df: pd.DataFrame, freq: str, region: str = "cn") -> None:
            super().__init__(quote_df=quote_df, freq=freq)
            self._fallback: NumpyQuote | None = None
            if not grid_box:
                self._fallback = NumpyQuote(quote_df, freq, region=region)
                return
            codes_list, ts_list, cols_2d = grid_box[0]
            self._codes_set = frozenset(codes_list)
            self._code_to_i = {c: i for i, c in enumerate(codes_list)}
            self._ts_list = ts_list
            self._ts_to_j = {ts: j for j, ts in enumerate(ts_list)}
            self._ts_ns_to_j = {ts.value: j for j, ts in enumerate(ts_list)}
            self._grids = cols_2d
            self._close_grid = cols_2d.get("$close")
            self._open_grid = cols_2d.get("$open")
            self._vol_grid = cols_2d.get("$volume")
            self._limit_buy_grid = cols_2d.get("limit_buy")
            self._limit_sell_grid = cols_2d.get("limit_sell")
            self._is_daily = freq == "day"
            _, unit = Freq.parse(freq)
            if unit in Freq.SUPPORT_CAL_LIST:
                self.freq = Freq.get_timedelta(1, unit)
            else:
                raise ValueError(f"{freq} is not supported in FastGridQuote")
            self.region = region

        def get_all_stock(self):
            if self._fallback is not None:
                return self._fallback.get_all_stock()
            return self._code_to_i.keys()

        def get_data(self, stock_id, start_time, end_time, field, method=None):
            if self._fallback is not None:
                return self._fallback.get_data(stock_id, start_time, end_time, field, method=method)
            ci = self._code_to_i.get(stock_id)
            if ci is None:
                return None
            grid = self._grids.get(field)
            if grid is None:
                return None
            if self._is_daily and (end_time.value - start_time.value) < 86_400_000_000_000:
                j = self._ts_ns_to_j.get(start_time.value)
                return None if j is None else grid[ci, j]
            if start_time == end_time or is_single_value(start_time, end_time, self.freq, self.region):
                j = self._ts_to_j.get(start_time)
                return None if j is None else grid[ci, j]
            j0 = bisect_left(self._ts_list, start_time)
            j1 = bisect_right(self._ts_list, end_time)
            if j0 >= j1:
                return None
            arr = grid[ci, j0:j1]
            if method is None:
                return idd.SingleData(arr, index=self._ts_list[j0:j1])
            if method == "sum":
                return np.nansum(arr)
            if method == "mean":
                return np.nanmean(arr) if np.isfinite(arr).any() else np.nan
            if method == "last":
                return arr[-1]
            if method == "all":
                return arr.all()
            if method == "ts_data_last":
                valid = arr[~pd.isna(arr)]
                return None if len(valid) == 0 else valid[-1]
            raise ValueError(f"{method} is not supported")

    return FastGridQuote


def build_executor(delisting_tracker=None, recorder=None):
    """Qlib SimulatorExecutor subclass applying causal close-boundary delisting settlements & revisions
    immediately before end-of-bar portfolio metrics & historical position capture (CX-RA-19 P0-2)."""
    from qlib.backtest.executor import SimulatorExecutor

    class DelistingAwareExecutor(SimulatorExecutor):
        def _collect_data(self, trade_decision, level=0):
            res, kwargs = super()._collect_data(trade_decision, level=level)
            if delisting_tracker is not None:
                from raqs.data import apply_qlib_delisting_settlements

                trade_start_time, _ = self.trade_calendar.get_step_time()
                apply_qlib_delisting_settlements(
                    delisting_tracker,
                    time_key(trade_start_time),
                    "close",
                    self.trade_account.current_position,
                    recorder,
                )
            return res, kwargs

    return DelistingAwareExecutor(time_per_step="day", generate_portfolio_metrics=True)


def build_exchange(
    candidate,
    protocol,
    opening_pool,
    recorder,
    costs=None,
    slippage=None,
    delisting_tracker=None,
    volume_lookup=None,
    frame=None,
    limits_frame=None,
    **native_parameters,
):
    """Qlib's exchange with position-aware limits. `costs` asks a custom cost model for each order it deals; what it
    returns is charged as an extra rate on that order, on top of the declared costs (platform design §53). `slippage`
    gives each order its tier's cash slippage in bps, in place of the flat rate in the native costs (§68)."""
    from qlib.backtest.decision import Order
    from qlib.backtest.exchange import Exchange

    limits = constraint_values(candidate, protocol)
    carried_industries = (
        opening_pool.pivot(index="date", columns="instrument", values="industry").sort_index().ffill()
        if "industry" in opening_pool.columns and not opening_pool.empty
        else None
    )
    if limits["industry_max"] and carried_industries is None:
        raise Refusal("pit_field_ineligible", "Industry routing limits require a point-in-time historical industry series")
    non_tradable_set: set[tuple[str, str]] | None = None
    non_tradable_ts_set: set[tuple[pd.Timestamp, str]] | None = None
    if "tradable" in opening_pool.columns and not opening_pool.empty:
        trad_series = opening_pool["tradable"]
        false_mask = ~(trad_series.fillna(False).to_numpy(dtype=bool, copy=False))
        if bool(false_mask.any()):
            sub_nt = opening_pool.loc[false_mask]
            nt_dates = sub_nt["date"].tolist()
            nt_insts = sub_nt["instrument"].tolist()
            non_tradable_set = set(zip(nt_dates, nt_insts))
            uniq_ts = {d: pd.Timestamp(d) for d in set(nt_dates)}
            non_tradable_ts_set = {(uniq_ts[d], inst) for d, inst in zip(nt_dates, nt_insts)}
        else:
            non_tradable_set = set()
            non_tradable_ts_set = set()
    # Stamp duty by date changes the sell charge with the trading day; a flat tax is already in close_cost.
    dated_tax = protocol.sell_tax == "a_share"
    base_close = native_parameters["open_cost"]
    base_open, flat_close = native_parameters["open_cost"], native_parameters["close_cost"]
    fast_grid_box: list = []
    exact_volume_lookup = volume_lookup if volume_lookup is not None else (build_volume_lookup(frame) if frame is not None and len(frame) else None)
    # Exact float64 factor lookup when frame carries non-unit adjustment factors (prevents float32 factor drift
    # in volume-cap & board-lot rounding at 50M–200M institutional scale, SD-P1-OBS-02).
    exact_factor_lookup = None
    if frame is not None and len(frame) and "factor" in frame.columns:
        raw_fac = frame["factor"].to_numpy(dtype=np.float64, copy=False)
        if bool((np.isfinite(raw_fac) & (raw_fac != 1.0)).any()):
            fac_cal = sorted(frame["date"].unique().tolist())
            fac_insts = sorted(frame["instrument"].unique().tolist())
            fac_d_idx = {d: i for i, d in enumerate(fac_cal)}
            fac_c_idx = {c: j for j, c in enumerate(fac_insts)}
            fac_grid = np.full((len(fac_cal), len(fac_insts)), np.nan, dtype=np.float64)
            fac_r = np.fromiter((fac_d_idx[d] for d in frame["date"].tolist()), dtype=np.intp, count=len(frame))
            fac_c = np.fromiter((fac_c_idx[c] for c in frame["instrument"].tolist()), dtype=np.intp, count=len(frame))
            fac_grid[fac_r, fac_c] = raw_fac

            def _lookup_factor(day: str, code: str) -> float | None:
                i = fac_d_idx.get(day)
                j = fac_c_idx.get(code)
                if i is None or j is None:
                    return None
                val = float(fac_grid[i, j])
                return val if math.isfinite(val) and val > 0.0 else None

            exact_factor_lookup = _lookup_factor

    class PositionBoundedExchange(Exchange):
        day = None
        day_open_equity = None
        _day_open_gross_weight = 0.0
        _first_position_day = None
        _in_preview = False

        def get_quote_from_qlib(self) -> None:
            # Fast bit-exact in-memory quote_df construction from already-loaded `frame` & `limits_frame`
            # (eliminates reading 8,000+ .bin files back through D.features on daily runs; matches Qlib <f4 float32 exactly).
            if (
                frame is None
                or limits_frame is None
                or self.extra_quote is not None
                or self.freq != "day"
                or not isinstance(self.codes, (list, tuple))
                or len(self.codes) == 0
            ):
                return super().get_quote_from_qlib()

            recognized_base = {"$open", "$high", "$low", "$close", "$volume", "$factor", "$change", "$limit_buy", "$limit_sell"}
            vol_mul_specs: dict[str, np.float32] = {}
            for fld in self.all_fields:
                if fld in recognized_base:
                    continue
                m = _VOL_MUL_RE.fullmatch(fld.strip())
                if m:
                    vol_mul_specs[fld] = np.float32(float(m.group(1)))
                else:
                    return super().get_quote_from_qlib()

            start_key = time_key(self.start_time)
            end_key = time_key(self.end_time)
            all_dates = sorted(frame["date"].unique())
            win_dates = [d for d in all_dates if start_key <= d <= end_key]
            if not win_dates:
                return super().get_quote_from_qlib()

            codes_list = list(self.codes)
            n_codes = len(codes_list)
            n_dates = len(win_dates)
            total = n_codes * n_dates
            code_idx_obj = pd.Index(codes_list)
            date_idx_obj = pd.Index(win_dates)

            f_sub = frame[(frame["date"] >= start_key) & (frame["date"] <= end_key)]
            ci_arr = code_idx_obj.get_indexer(f_sub["instrument"])
            dj_arr = date_idx_obj.get_indexer(f_sub["date"])
            f_valid = (ci_arr >= 0) & (dj_arr >= 0)
            f_rows = np.flatnonzero(f_valid)
            f_pos = ci_arr[f_rows] * n_dates + dj_arr[f_rows]

            has_factor = "factor" in f_sub.columns
            cols_out: dict[str, np.ndarray] = {}
            vol_arr: np.ndarray | None = None

            def _get_vol() -> np.ndarray:
                nonlocal vol_arr
                if vol_arr is None:
                    vol_arr = np.zeros(total, dtype=np.float32)
                    if len(f_pos):
                        src = np.nan_to_num(f_sub["volume"].to_numpy(dtype=np.float64, copy=False)[f_rows], nan=0.0)
                        vol_arr[f_pos] = src.astype(np.float32)
                return vol_arr

            lim_pos: np.ndarray | None = None
            lim_rows: np.ndarray | None = None
            l_sub = None
            if "$limit_buy" in self.all_fields or "$limit_sell" in self.all_fields:
                l_sub = limits_frame[(limits_frame["date"] >= start_key) & (limits_frame["date"] <= end_key)]
                l_ci = code_idx_obj.get_indexer(l_sub["instrument"])
                l_dj = date_idx_obj.get_indexer(l_sub["date"])
                l_valid = (l_ci >= 0) & (l_dj >= 0)
                lim_rows = np.flatnonzero(l_valid)
                lim_pos = l_ci[lim_rows] * n_dates + l_dj[lim_rows]

            for fld in self.all_fields:
                if fld == "$volume":
                    cols_out[fld] = _get_vol()
                elif fld in vol_mul_specs:
                    cols_out[fld] = (_get_vol() * vol_mul_specs[fld]).astype(np.float32)
                elif fld == "$change":
                    cols_out[fld] = np.full(total, np.nan, dtype=np.float32)
                elif fld == "$factor":
                    if has_factor:
                        arr = np.full(total, np.nan, dtype=np.float32)
                        if len(f_pos):
                            arr[f_pos] = f_sub["factor"].to_numpy(dtype=np.float64, copy=False)[f_rows].astype(np.float32)
                        cols_out[fld] = arr
                    else:
                        cols_out[fld] = np.ones(total, dtype=np.float32)
                elif fld in ("$open", "$high", "$low", "$close"):
                    col_k = fld[1:]
                    arr = np.full(total, np.nan, dtype=np.float32)
                    if len(f_pos):
                        arr[f_pos] = f_sub[col_k].to_numpy(dtype=np.float64, copy=False)[f_rows].astype(np.float32)
                    cols_out[fld] = arr
                elif fld in ("$limit_buy", "$limit_sell"):
                    col_k = fld[1:]
                    arr = np.full(total, np.nan, dtype=np.float32)
                    if l_sub is not None and lim_pos is not None and lim_rows is not None and len(lim_pos):
                        arr[lim_pos] = l_sub[col_k].to_numpy(dtype=np.float64, copy=False)[lim_rows].astype(np.float32)
                    cols_out[fld] = arr

            dt_index = pd.to_datetime(win_dates)
            m_index = pd.MultiIndex.from_product([codes_list, dt_index], names=["instrument", "datetime"])
            self.quote_df = pd.DataFrame(cols_out, index=m_index, copy=False)

            for attr in ("buy_price", "sell_price"):
                pstr = getattr(self, attr)
                if self.quote_df[pstr].isna().any():
                    self.logger.warning("{} field data contains nan.".format(pstr))

            if (self.quote_df["$factor"].isna() & ~self.quote_df["$close"].isna()).any():
                self.trade_w_adj_price = True
                self.logger.warning("factor.day.bin file not exists or factor contains `nan`. Order using adjusted_price.")
                if self.trade_unit is not None:
                    self.logger.warning(f"trade unit {self.trade_unit} is not supported in adjusted_price mode.")
            else:
                self.trade_w_adj_price = False
            self._update_limit(self.limit_threshold)
            # Populate fast 2D float64 grid for FastGridQuote (matches NumpyQuote's exact float64 return dtype & <f4 values!)
            cols_2d = {
                col: self.quote_df[col].to_numpy(copy=False).astype(np.float64).reshape(n_codes, n_dates)
                for col in self.quote_df.columns
            }
            fast_grid_box.clear()
            fast_grid_box.append((codes_list, dt_index.tolist(), cols_2d))

        def _get_buy_amount_by_cash_limit(self, trade_price, cash, cost_ratio):
            # Qlib divides by cost_ratio even when all proportional charges are zero.
            if cost_ratio == 0:
                return max(0.0, cash - self.min_cost) / trade_price
            return super()._get_buy_amount_by_cash_limit(trade_price, cash, cost_ratio)

        def is_preopen_suspended(self, stock_id, start_time, end_time):
            """Pre-open known suspension only (missing bar or exchange pre-open tradable=False); zero intraday volume lookahead."""
            q = self.quote
            close_grid = getattr(q, "_close_grid", None)
            if close_grid is not None and q._is_daily and (end_time.value - start_time.value) < 86_400_000_000_000:
                ci = q._code_to_i.get(stock_id)
                if ci is None:
                    return True
                j = q._ts_ns_to_j.get(start_time.value)
                if j is None or math.isnan(close_grid[ci, j]):
                    return True
            elif super().check_stock_suspended(stock_id, start_time, end_time):
                return True
            if non_tradable_ts_set:
                if (start_time, stock_id) in non_tradable_ts_set:
                    return True
                if not isinstance(start_time, pd.Timestamp) and non_tradable_set and (time_key(start_time), stock_id) in non_tradable_set:
                    return True
            return False

        def get_volume(self, stock_id, start_time, end_time, method="sum"):
            q = self.quote
            vol_grid = getattr(q, "_vol_grid", None)
            if vol_grid is not None and q._is_daily and (end_time.value - start_time.value) < 86_400_000_000_000:
                ci = q._code_to_i.get(stock_id)
                if ci is None:
                    return None
                j = q._ts_ns_to_j.get(start_time.value)
                return None if j is None else vol_grid[ci, j]
            return super().get_volume(stock_id, start_time, end_time, method=method)

        def get_factor(self, stock_id, start_time, end_time):
            if exact_factor_lookup is not None:
                f64 = exact_factor_lookup(time_key(start_time), stock_id)
                if f64 is not None:
                    return f64
            return super().get_factor(stock_id, start_time, end_time)

        def _exact_remaining_volume_cap(self, order, dealt_order_amount) -> float | None:
            vp = protocol.execution.volume_participation
            if vp is None:
                return None
            bar_vol = (
                exact_volume_lookup(time_key(order.start_time), order.stock_id)
                if exact_volume_lookup is not None
                else self.get_volume(order.stock_id, order.start_time, order.end_time)
            )
            if not (isinstance(bar_vol, (int, float)) and math.isfinite(bar_vol) and bar_vol >= 0.0):
                return None
            used = float(dealt_order_amount.get(order.stock_id, 0.0)) if dealt_order_amount is not None else 0.0
            return max(0.0, float(bar_vol) * float(vp) - used)

        def _clip_amount_by_volume(self, order, dealt_order_amount):
            # Exact float64 volume-participation cap eliminating Qlib float32 `$volume * vp` upward rounding
            # on large bars / high-capital saturation (SD-P1-OBS-02).
            rem_cap64 = self._exact_remaining_volume_cap(order, dealt_order_amount)
            res = super()._clip_amount_by_volume(order, dealt_order_amount)
            if rem_cap64 is not None:
                order.deal_amount = max(0.0, min(float(order.deal_amount), rem_cap64))
                order._raqs_rem_cap64 = rem_cap64
            else:
                order._raqs_rem_cap64 = None
            return res

        def round_amount_by_trade_unit(
            self,
            deal_amount,
            factor=None,
            stock_id=None,
            start_time=None,
            end_time=None,
        ):
            # Floor strictly in float64 without Qlib's `+ 0.1` share fudge that rounds volume-capped fills
            # up past `row_volume * volume_participation` (SD-P1-OBS-02).
            if not self.trade_w_adj_price and self.trade_unit is not None:
                resolved = self._get_factor_or_raise_error(
                    factor=factor,
                    stock_id=stock_id,
                    start_time=start_time,
                    end_time=end_time,
                )
                f64 = float(resolved)
                tu = float(self.trade_unit)
                amt = float(deal_amount)
                if amt <= 0.0 or not math.isfinite(amt) or not (math.isfinite(f64) and f64 > 0.0):
                    return 0.0
                amt_tol = 1e-12 * max(1.0, abs(amt))
                scaled_lots = (amt * f64) / tu
                lots = math.floor(scaled_lots + 1e-12 * max(1.0, abs(scaled_lots)))
                while lots > 0 and (lots * tu) / f64 > amt + amt_tol:
                    lots -= 1
                return (lots * tu) / f64
            return deal_amount

        def get_deal_price(self, stock_id, start_time, end_time, direction, method="ts_data_last"):
            q = self.quote
            if getattr(q, "_is_daily", False) and getattr(q, "_fallback", None) is None and (end_time.value - start_time.value) < 86_400_000_000_000:
                pstr = self.sell_price if direction == Order.SELL else self.buy_price if direction == Order.BUY else None
                if pstr is not None:
                    grid = q._grids.get(pstr)
                    if grid is not None:
                        ci = q._code_to_i.get(stock_id)
                        if ci is None:
                            deal_price = None
                        else:
                            j = q._ts_ns_to_j.get(start_time.value)
                            deal_price = None if j is None else grid[ci, j]
                        if method is not None and (deal_price is None or math.isnan(deal_price) or deal_price <= 1e-08):
                            close_grid = q._close_grid
                            if close_grid is not None and ci is not None:
                                j = q._ts_ns_to_j.get(start_time.value)
                                return None if j is None else close_grid[ci, j]
                            return self.get_close(stock_id, start_time, end_time, method)
                        return deal_price
            return super().get_deal_price(stock_id, start_time, end_time, direction=direction, method=method)

        def check_stock_limit(self, stock_id, start_time, end_time, direction=None):
            q = self.quote
            lb = getattr(q, "_limit_buy_grid", None)
            if lb is not None and q._is_daily and (end_time.value - start_time.value) < 86_400_000_000_000:
                ci = q._code_to_i.get(stock_id)
                if ci is None:
                    return False
                j = q._ts_ns_to_j.get(start_time.value)
                if j is None:
                    return False
                if direction is None:
                    return bool(lb[ci, j] or q._limit_sell_grid[ci, j])
                if direction == Order.BUY:
                    return bool(lb[ci, j])
                if direction == Order.SELL:
                    return bool(q._limit_sell_grid[ci, j])
            return super().check_stock_limit(stock_id, start_time, end_time, direction=direction)

        def is_halted_or_zero_vol(self, stock_id, start_time, end_time):
            if self.is_preopen_suspended(stock_id, start_time, end_time):
                return True
            vol = self.get_volume(stock_id, start_time, end_time)
            if not (isinstance(vol, (int, float)) and math.isfinite(vol) and vol > 0):
                return True
            return False

        def is_stock_tradable(self, stock_id, start_time, end_time, direction=None):
            if delisting_tracker is not None and delisting_tracker.is_delisted(time_key(start_time), stock_id, "open"):
                return False
            if self.is_preopen_suspended(stock_id, start_time, end_time):
                return False
            return super().is_stock_tradable(stock_id, start_time, end_time, direction=direction)

        def check_order(self, order):
            if delisting_tracker is not None and delisting_tracker.is_delisted(
                time_key(order.start_time), order.stock_id, "open"
            ):
                return False
            if self.is_halted_or_zero_vol(order.stock_id, order.start_time, order.end_time):
                return False
            return super().check_order(order)

        def generate_order_for_target_amount_position(self, target_position, current_position, start_time, end_time):
            # Qlib makes no order for a name either price limit marks, but a limit blocks one side only (§221): a
            # holding at limit-up can still be sold and one at limit-down bought. Every order a name with a bar needs
            # is made; execution checks the side it trades on and records why one did not fill, as Cerebro's does.
            orders = {Order.SELL: [], Order.BUY: []}
            day = time_key(start_time)
            for code in sorted(set(current_position) | set(target_position)):
                current, target = current_position.get(code, 0), target_position.get(code, 0)
                if (
                    target == current
                    or self.is_preopen_suspended(code, start_time, end_time)
                    or (delisting_tracker is not None and delisting_tracker.is_delisted(day, code, "open"))
                ):
                    continue
                factor = self.get_factor(code, start_time, end_time)
                amount = self.get_real_deal_amount(current, target, factor)
                if amount:
                    direction = Order.BUY if amount > 0 else Order.SELL
                    orders[direction].append(Order(stock_id=code, amount=abs(amount), direction=direction, start_time=start_time, end_time=end_time, factor=factor))
            return orders[Order.SELL] + orders[Order.BUY]

        def _base_calc_trade_info(self, order, position, dealt_order_amount):
            price, value, charge = super(PositionBoundedExchange, self)._calc_trade_info_by_order(
                order, position, dealt_order_amount
            )
            rem_cap64 = getattr(order, "_raqs_rem_cap64", None)
            adjusted_qty = False
            rem_cap_tol = 1e-12 * max(1.0, abs(rem_cap64)) if rem_cap64 is not None else 1e-12
            if order.deal_amount > 0 and rem_cap64 is not None and float(order.deal_amount) > rem_cap64 + rem_cap_tol:
                clipped = min(float(order.deal_amount), rem_cap64)
                if not self.trade_w_adj_price and self.trade_unit is not None and order.factor:
                    clipped = self.round_amount_by_trade_unit(clipped, order.factor)
                    f64 = float(order.factor)
                    tu = float(self.trade_unit)
                    lots = int(round((clipped * f64) / tu))
                    while lots > 0 and (lots * tu) / f64 > rem_cap64 + rem_cap_tol:
                        lots -= 1
                    clipped = (lots * tu) / f64
                order.deal_amount = max(0.0, clipped)
                adjusted_qty = True
            # On a partial SELL clipped by volume near current_amount, Qlib's `np.isclose(..., rtol=1e-5)` skips
            # lot rounding even though `current_amount - deal_amount > 1e-6` leaves an unclosed residual. Round to
            # whole lots whenever the fill does not actually close the position.
            if (
                order.direction == Order.SELL
                and position is not None
                and order.deal_amount > 0
                and not self.trade_w_adj_price
                and self.trade_unit is not None
                and order.factor
            ):
                cur_amt = position.get_stock_amount(order.stock_id) if position.check_stock(order.stock_id) else 0.0
                if cur_amt - float(order.deal_amount) > 1e-6:
                    rounded = self.round_amount_by_trade_unit(float(order.deal_amount), order.factor)
                    if abs(rounded - float(order.deal_amount)) > 1e-9:
                        order.deal_amount = rounded
                        adjusted_qty = True
            if adjusted_qty:
                value = float(order.deal_amount) * float(price)
                if value <= 1e-5:
                    charge = 0.0
                else:
                    total_val = float(self.get_volume(order.stock_id, order.start_time, order.end_time) or 0.0) * float(price)
                    adj_cost = self.impact_cost if not total_val or math.isnan(total_val) else self.impact_cost * (value / total_val) ** 2
                    rate = (self.open_cost if order.direction == Order.BUY else self.close_cost) + adj_cost
                    charge = max(value * rate, self.min_cost)
            return price, value, charge

        def _calc_trade_info_by_order(self, order, position, dealt_order_amount):
            minimum = self.min_cost
            has_impact = float(protocol.execution.impact_cost or 0.0) > 0
            has_custom = costs is not None
            if minimum == 0 and not has_impact and not has_custom:
                return self._base_calc_trade_info(order, position, dealt_order_amount)

            def quoted(amount):
                trial = copy(order)
                trial.amount = amount
                # Keep native price/volume/inventory/lot handling and proportional charges.
                # Commission floor, market impact, and custom_costs are all evaluated strictly on the
                # actual dealt quantity/notional, matching Cerebro (`order_cost`) and `audit.py`.
                self.min_cost = 0.0
                try:
                    price, value, charge = self._base_calc_trade_info(
                        trial, position, dealt_order_amount
                    )
                finally:
                    self.min_cost = minimum
                custom_extra = 0.0
                if value > 1e-5:
                    # Prefer exact float64 bar volume when supplied (avoids Qlib <f4 float32 truncation
                    # on >2^24 volumes causing >1e-8 sqrt_adv fee residuals vs audit.py!).
                    bar_vol = (
                        volume_lookup(time_key(trial.start_time), trial.stock_id)
                        if volume_lookup is not None
                        else None
                    )
                    if bar_vol is None:
                        bar_vol = self.get_volume(trial.stock_id, trial.start_time, trial.end_time)
                    bar_val = (
                        float(bar_vol) * float(price)
                        if (
                            isinstance(bar_vol, (int, float))
                            and math.isfinite(bar_vol)
                            and bar_vol > 0
                            and isinstance(price, (int, float))
                            and math.isfinite(price)
                        )
                        else 0.0
                    )
                    if has_impact:
                        charge += float(value) * market_impact_rate(protocol.execution, float(value), bar_val)
                    if minimum > 0:
                        charge += max(0.0, minimum - value * protocol.fee_bps / 10000)
                    if has_custom:
                        side = "buy" if trial.direction == Order.BUY else "sell"
                        custom_extra = float(
                            costs(
                                {
                                    "date": time_key(trial.start_time),
                                    "code": trial.stock_id,
                                    "side": side,
                                    "quantity": float(trial.deal_amount),
                                    "price": float(price),
                                    "value": float(value),
                                    "bar_volume": finite(bar_vol),
                                }
                            )
                        )
                        charge += custom_extra
                return trial, price, value, charge, custom_extra

            trial, price, value, charge, custom_extra = quoted(order.amount)
            if position is not None and value > 0:
                cash = position.get_cash()
                if order.direction == Order.BUY and value + charge > cash + 1e-9:
                    # Adding commission floor / impact / custom costs can make a native quote unaffordable.
                    # Re-quote copied orders, leaving Position and liquidity counters untouched.
                    unit = self.get_amount_of_trade_unit(factor=trial.factor)
                    lower = 0
                    upper = int(math.floor(trial.deal_amount / unit + 1e-9)) if unit else trial.deal_amount
                    for _ in range(64):
                        if upper - lower <= (1 if unit else 1e-10):
                            break
                        middle = (lower + upper) // 2 if unit else (lower + upper) / 2
                        if middle == lower or middle == upper:
                            break
                        _, _, amount_value, amount_charge, _ = quoted(middle * unit if unit else middle)
                        if amount_value + amount_charge <= cash + 1e-9:
                            lower = middle
                        else:
                            upper = middle
                    # The upper endpoint can itself be affordable after native rounding.
                    candidate = quoted(upper * unit if unit else upper)
                    trial, price, value, charge, custom_extra = candidate if candidate[2] + candidate[3] <= cash + 1e-9 else quoted(lower * unit if unit else lower)
                elif order.direction == Order.SELL and cash + value < charge - 1e-9:
                    trial.deal_amount, value, charge, custom_extra = 0.0, 0.0, 0.0, 0.0
            order.factor, order.deal_amount = trial.factor, trial.deal_amount
            if has_custom and not self._in_preview and value > 1e-5:
                recorder.custom_cost_rate(order, custom_extra / value)
            return price, value, charge

        def marks(self, amounts, order, current, carried=None):
            held = current.get_stock_amount_dict()
            values = {}
            q = self.quote
            if getattr(q, "_is_daily", False) and getattr(q, "_fallback", None) is None and (order.end_time.value - order.start_time.value) < 86_400_000_000_000:
                buy_grid = q._grids.get(self.buy_price)
                close_grid = q._close_grid
                j = q._ts_ns_to_j.get(order.start_time.value)
                if buy_grid is not None and j is not None:
                    code_to_i = q._code_to_i
                    for code, quantity in amounts.items():
                        ci = code_to_i.get(code)
                        if ci is None:
                            quote = None
                        else:
                            quote = buy_grid[ci, j]
                            if (math.isnan(quote) or quote <= 1e-08) and close_grid is not None:
                                quote = close_grid[ci, j]
                        previous = current.get_stock_price(code) if code in held else math.nan
                        price = marked_price(quote, previous)
                        values[code] = quantity * price
                        if carried is not None and not (quote is not None and math.isfinite(quote) and quote > 0):
                            carried[code] = finite(price)
                    return values
            for code, quantity in amounts.items():
                quote = self.get_deal_price(code, order.start_time, order.end_time, direction=Order.BUY)
                previous = current.get_stock_price(code) if code in held else math.nan
                price = marked_price(quote, previous)
                values[code] = quantity * price
                if carried is not None and not (isinstance(quote, (int, float)) and math.isfinite(quote) and quote > 0):
                    carried[code] = finite(price)
            return values

        def extra_rate(self, order):
            """The custom cost model's charge for this order, as a share of its value at the deal price."""
            price = self.get_deal_price(order.stock_id, order.start_time, order.end_time, direction=order.direction)
            value = order.amount * price if isinstance(price, (int, float)) and math.isfinite(price) else 0.0
            if not value > 0:
                return 0.0
            volume = self.get_volume(order.stock_id, order.start_time, order.end_time)
            side = "buy" if order.direction == Order.BUY else "sell"
            return costs({"date": time_key(order.start_time), "code": order.stock_id, "side": side, "quantity": float(order.amount), "price": float(price), "value": float(value), "bar_volume": finite(volume)}) / value

        def deal_order(self, order, trade_account=None, position=None, dealt_order_amount=None):
            rates = self.open_cost, self.close_cost
            try:
                return self._deal_order(order, trade_account, position, dealt_order_amount)
            finally:
                self.open_cost, self.close_cost = rates

        def _deal_order(self, order, trade_account, position, dealt_order_amount):
            if dated_tax or slippage is not None:
                close = base_close + sell_tax_rate("a_share", 0, time_key(order.start_time)) if dated_tax else flat_close
                tier = (slippage(time_key(order.start_time), order.stock_id) - protocol.slippage_bps) / 10000 if slippage is not None else 0.0
                self.open_cost = base_open + tier
                self.close_cost = close + tier
            dealt = dealt_order_amount if dealt_order_amount is not None else defaultdict(float)
            current = trade_account.current_position if trade_account is not None else position
            order_ok = self.check_order(order) if current is not None else False
            if current is not None and not order_ok:
                recorder.blocked(order, "suspended" if self.is_halted_or_zero_vol(order.stock_id, order.start_time, order.end_time) else "limit_up" if order.direction == Order.BUY else "limit_down")
            if current is None or not order_ok:
                return super().deal_order(
                    order, trade_account=trade_account, position=position, dealt_order_amount=dealt
                )
            amounts = current.get_stock_amount_dict()
            carried = {}
            values = self.marks(amounts, order, current, carried)
            equity = current.get_cash(include_settle=True) + sum(values.values())
            day = time_key(order.start_time)
            if day != self.day:
                self.day, self.day_open_equity = day, equity
                self._day_open_gross_weight = (
                    (sum(values.values()) / equity) if (math.isfinite(equity) and equity > 0) else 0.0
                )
                if any(q > 0 for q in amounts.values()) and self._first_position_day is None:
                    self._first_position_day = day
                self._day_decision = next((row for row in reversed(recorder.decisions) if row["date"] == day), None)
            quote = {
                "bar_volume": finite(self.get_volume(order.stock_id, order.start_time, order.end_time)),
                "native_dealt_quantity_before": float(dealt.get(order.stock_id, 0)),
                "opening_equity_before_order": finite(equity),
                "day_open_equity": finite(self.day_open_equity),
                "carried_valuation_prices": carried,
            }
            recorder.quote(order, quote)
            if (
                not all(math.isfinite(value) for value in values.values())
                or not math.isfinite(equity)
                or equity <= 0
            ):
                if order.direction == Order.BUY:
                    recorder.limited(order, 0, ["opening_marks_unavailable"], {"equity": finite(equity)})
                    order.amount = 0
                return super().deal_order(
                    order, trade_account=trade_account, position=position, dealt_order_amount=dealt
                )

            gross_traded = sum(self.marks(dealt, order, current).values())
            decision = getattr(self, "_day_decision", None)
            if decision is None or decision.get("date") != day:
                decision = next((row for row in reversed(recorder.decisions) if row["date"] == day), None)
                self._day_decision = decision
            target_budget = (
                sum(decision["target_weights"].values())
                if decision and decision.get("target_weights")
                else None
            )
            maximum = limits["max_investment"]
            upper_budget = (
                min(value for value in (maximum, target_budget) if value is not None)
                if maximum is not None or target_budget is not None
                else None
            )

            def industry(code):
                if carried_industries is None or code not in carried_industries.columns or day not in carried_industries.index:
                    return None
                val = carried_industries.at[day, code]
                return None if val is None or (isinstance(val, float) and math.isnan(val)) else val

            def pushed(before, after, after_equity, holder, bound):
                """Whether this buy breaks a bound: what it buys (its stock, or its industry) ends above it, or its
                cost pushes another holding over it. One already over it before (a sale that could not fill, a gap) is
                not this buy's to cure: it stays as it was, listed by the audit, and the rest of the book still
                trades (finding 106)."""
                def total(values, key):
                    return sum(v for code, v in values.items() if holder(code) == key)

                own = holder(order.stock_id)
                for key in {holder(code) for code in after} - {None}:
                    if total(after, key) / after_equity <= bound + 1e-10:
                        continue
                    if key == own or total(before, key) / equity <= bound + 1e-10:
                        return True
                return False

            from raqs.allocation import effective_max_turnover

            eff_max_turnover, _ = effective_max_turnover(
                limits["max_turnover"],
                previous_gross_weight=self._day_open_gross_weight,
                has_ever_opened_position=(
                    self._first_position_day is not None and day > self._first_position_day
                ),
                exempt_initial_deployment=bool(limits.get("exempt_initial_deployment_turnover", True)),
            )

            def preview(amount):
                trial = copy(order)
                trial.amount = amount
                # This native method changes only the copied order. The real
                # Position and executor liquidity counter stay untouched.
                self._in_preview = True
                try:
                    price, value, cost = self._calc_trade_info_by_order(trial, current, defaultdict(float, dealt))
                finally:
                    self._in_preview = False
                after_equity = equity - cost
                after_values = {**values}
                after_values[order.stock_id] = after_values.get(order.stock_id, 0) + (
                    value if order.direction == Order.BUY else -value
                )
                breaches = []
                if (
                    eff_max_turnover is not None
                    and (gross_traded + value) / self.day_open_equity > eff_max_turnover + 1e-10
                ):
                    breaches.append("max_turnover")
                if order.direction == Order.BUY and value > 0:
                    if after_equity <= 0 or pushed(values, after_values, after_equity, lambda code: code, protocol.max_weight):
                        breaches.append("max_weight")
                    if (
                        upper_budget is not None
                        and sum(after_values.values()) / after_equity > upper_budget + 1e-10
                    ):
                        breaches.append(
                            "max_investment"
                            if maximum is not None
                            and maximum <= (target_budget if target_budget is not None else maximum)
                            else "allocation_investment_target"
                        )
                    for sector, bound in limits["industry_max"].items():
                        if after_equity > 0 and pushed(values, after_values, after_equity, lambda code: sector if industry(code) == sector else None, bound):
                            breaches.append("industry_max:" + sector)
                return breaches, {
                    "native_fill_quantity": float(trial.deal_amount),
                    "native_notional": finite(value),
                    "native_cost": finite(cost),
                    "native_price": finite(price),
                    "equity_after_cost": finite(after_equity),
                    "investment_after_fill": finite(sum(after_values.values()) / after_equity)
                    if after_equity > 0
                    else None,
                }

            breaches, original_preview = preview(order.amount)
            if breaches:
                factor = self.get_factor(order.stock_id, order.start_time, order.end_time)
                unit = self.get_amount_of_trade_unit(factor=factor)
                if unit is None:
                    # Current providers declare unit adjustment factors. Never
                    # invent an execution quantum for another price convention.
                    routed = 0.0
                else:
                    lower, upper = 0, int(math.floor(order.amount / unit + 1e-9))
                    while lower < upper:
                        middle = (lower + upper + 1) // 2
                        if preview(middle * unit)[0]:
                            upper = middle - 1
                        else:
                            lower = middle
                    routed = lower * unit
                recorder.limited(
                    order,
                    routed,
                    breaches,
                    {
                        "equity_before": equity,
                        "held_value_before": sum(values.values()),
                        "declared_max_investment": maximum,
                        "planned_investment_target": target_budget,
                        "original_preview": original_preview,
                        "routed_preview": preview(routed)[1],
                    },
                )
                order.amount = routed
            result = super().deal_order(
                order, trade_account=trade_account, position=position, dealt_order_amount=dealt
            )
            if order.deal_amount > 0 and self._first_position_day is None:
                self._first_position_day = day
            return result

    if "quote_cls" not in native_parameters and frame is not None and limits_frame is not None:
        native_parameters["quote_cls"] = _make_fast_grid_quote_cls(fast_grid_box)
    return PositionBoundedExchange(**native_parameters)
