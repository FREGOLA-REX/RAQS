"""Daily price limits, judged where an order fills.

A buy cannot fill at or above the limit-up price and a sell cannot fill at or below the limit-down price. Limits are
set from the previous session's close, as traded (not adjusted), taken ex-rights on a day a dividend or a bonus issue
goes ex, as the exchanges' reference price is: either one flat rate for every name, or the A-share rules by board,
risk-warning (ST) status and date, with limit prices rounded to the fen as the exchanges do."""

from __future__ import annotations

import numpy as np
import pandas as pd

# ChiNext names moved to 20% limits on 2020-08-24; main-board risk-warning names moved from 5% to 10% on 2025-07-07.
CHINEXT_WIDE = "2020-08-24"
MAIN_BOARD_ST_WIDE = "2025-07-07"


def a_share_rate(instrument: str, day: str, st: bool) -> float:
    """The daily limit of one A-share name on one day."""
    market, code = (instrument[:2].upper(), instrument[2:]) if instrument[:2].upper() in {"SH", "SZ", "BJ"} else ("", instrument)
    if market == "BJ" or code.startswith(("4", "8", "92")):
        return 0.30
    if code.startswith(("688", "689")):
        return 0.20
    if code.startswith(("300", "301")) and day >= CHINEXT_WIDE:
        return 0.20
    if st:
        return 0.10 if day >= MAIN_BOARD_ST_WIDE else 0.05
    return 0.10


def limit_flags(frame: pd.DataFrame, protocol, pool: pd.DataFrame | None = None) -> pd.DataFrame:
    """Per bar and name: the limit prices and whether a buy or a sell at the fill price is blocked."""
    rule = protocol.price_limits
    columns = ["date", "instrument", "limit_up", "limit_down", "limit_buy", "limit_sell"]
    if rule == "none" or (rule == "flat" and protocol.limit_threshold is None):
        empty = frame[["date", "instrument"]].copy()
        return empty.assign(limit_up=np.nan, limit_down=np.nan, limit_buy=False, limit_sell=False)[columns]
    n = len(frame)
    if n == 0:
        return pd.DataFrame(columns=columns)
    factor_arr = frame["factor"].to_numpy(dtype=np.float64, copy=False) if "factor" in frame else np.ones(n, dtype=np.float64)
    close_arr = frame["close"].to_numpy(dtype=np.float64, copy=False)
    fill_raw = frame["close" if protocol.execution.price == "next_close" else "open"].to_numpy(dtype=np.float64, copy=False)
    fill_arr = fill_raw / factor_arr
    date_s = frame["date"]
    inst_s = frame["instrument"]
    is_daily = bool(date_s.str.len().max() <= 10)

    if is_daily:
        # Fast exact daily path: sort by (instrument, date) once and shift in NumPy (zero groupby+join overhead)
        inst_codes, _ = pd.factorize(inst_s, sort=True)
        date_codes, _ = pd.factorize(date_s, sort=True)
        order = np.lexsort((date_codes, inst_codes))
        sorted_inst = inst_codes[order]
        sorted_close = close_arr[order]
        prev_sorted = np.empty(n, dtype=np.float64)
        prev_sorted[0] = np.nan
        prev_sorted[1:] = sorted_close[:-1]
        prev_sorted[1:][sorted_inst[1:] != sorted_inst[:-1]] = np.nan
        prev_adj = np.empty(n, dtype=np.float64)
        prev_adj[order] = prev_sorted
        prev_arr = prev_adj / factor_arr
        session_s = date_s
    else:
        bars = frame[["date", "instrument"]].assign(
            session=date_s.str[:10],
            adjusted=close_arr,
            factor=factor_arr,
        )
        last = bars.sort_values("date").groupby(["instrument", "session"], sort=True).adjusted.last().rename("previous")
        previous = last.groupby(level="instrument").shift(1)
        prev_arr = (bars.join(previous, on=["instrument", "session"])["previous"] / factor_arr).to_numpy(dtype=np.float64)
        session_s = bars["session"]

    if rule == "flat":
        rate_arr = np.full(n, float(protocol.limit_threshold), dtype=np.float64)
        up = prev_arr * (1.0 + rate_arr)
        down = prev_arr * (1.0 - rate_arr)
    else:
        # Vectorized A-share board & ST limit rate computation (exact match to a_share_rate)
        inst_codes_u, uniq_insts = pd.factorize(inst_s, sort=False)
        board_lut = np.empty(len(uniq_insts), dtype=np.int8)
        for i, code in enumerate(uniq_insts):
            mkt, num = (code[:2].upper(), code[2:]) if code[:2].upper() in {"SH", "SZ", "BJ"} else ("", code)
            if mkt == "BJ" or num.startswith(("4", "8", "92")):
                board_lut[i] = 3  # bj -> 0.30
            elif num.startswith(("688", "689")):
                board_lut[i] = 2  # star -> 0.20
            elif num.startswith(("300", "301")):
                board_lut[i] = 1  # chinext -> 0.20 if >= CHINEXT_WIDE else 0.10
            else:
                board_lut[i] = 0  # main
        b_kind = board_lut[inst_codes_u]
        sess_arr = session_s.to_numpy(copy=False)
        rate_arr = np.full(n, 0.10, dtype=np.float64)
        if pool is not None and "st" in pool and len(pool):
            st_mask_pool = pool["st"].fillna(False).astype(bool).to_numpy(copy=False)
            if bool(st_mask_pool.any()):
                sub_st = pool.loc[st_mask_pool]
                st_true_set = set(zip(sub_st["date"].tolist(), sub_st["instrument"].tolist()))
                st_insts = {c for _, c in st_true_set}
                cand_idx = np.flatnonzero(
                    ((b_kind == 0) | ((b_kind == 1) & (sess_arr < CHINEXT_WIDE)))
                    & inst_s.isin(st_insts).to_numpy(copy=False)
                )
                if len(cand_idx):
                    d_arr = date_s.to_numpy(copy=False)
                    c_arr = inst_s.to_numpy(copy=False)
                    for idx in cand_idx.tolist():
                        if (d_arr[idx], c_arr[idx]) in st_true_set:
                            rate_arr[idx] = 0.10 if sess_arr[idx] >= MAIN_BOARD_ST_WIDE else 0.05
        chinext_mask = b_kind == 1
        if bool(chinext_mask.any()):
            rate_arr[chinext_mask & (sess_arr >= CHINEXT_WIDE)] = 0.20
        rate_arr[b_kind == 2] = 0.20
        rate_arr[b_kind == 3] = 0.30
        # Exchanges round limit prices to the fen, half up.
        up = np.floor(prev_arr * (1.0 + rate_arr) * 100.0 + 0.5) / 100.0
        down = np.floor(prev_arr * (1.0 - rate_arr) * 100.0 + 0.5) / 100.0
    known = ~np.isnan(prev_arr)
    return pd.DataFrame(
        {
            "date": date_s.to_numpy(copy=False),
            "instrument": inst_s.to_numpy(copy=False),
            "limit_up": up,
            "limit_down": down,
            "limit_buy": known & (fill_arr >= up - 1e-9),
            "limit_sell": known & (fill_arr <= down + 1e-9),
        },
        index=frame.index,
    )
