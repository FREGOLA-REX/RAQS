"""Cash slippage by tier (platform design §68): the rate each order pays, from its name's point-in-time tier. Both
backends and the audit charge through this one rule, so what was charged and what the audit expects cannot differ."""

from __future__ import annotations

import pandas as pd

from raqs.clock import key as time_key
from raqs.contracts import Refusal


def member_field(index: str, own_index: str | None) -> str:
    """The attribute holding membership of `index`: the snapshot's own index is `member`; another is `member_<code>`."""
    return "member" if index == own_index else f"member_{index}"


def check_tiers(protocol, fields: set[str], own_index: str | None) -> None:
    """A tier on an index the snapshot keeps no membership of cannot be priced; refused while the draft can change."""
    from raqs.market_data import INDEX_CODES, index_name

    for tier in protocol.slippage_tiers:
        if tier.member_of is not None and member_field(tier.member_of, own_index) not in fields:
            raise Refusal(
                "slippage_tiers",
                f"This snapshot keeps no point-in-time {index_name(tier.member_of) or tier.member_of} membership, so a tier on it cannot be priced. "
                f"Fetch the data again, which keeps every supported index's membership ({INDEX_CODES}), or price the tier by traded value (min_adv_yuan).",
            )


def slippage_rates(protocol, frame: pd.DataFrame, pool: pd.DataFrame | None, own_index: str | None):
    """`rate(day, code)`: the cash slippage in bps an order on `day` in `code` pays. The first tier the name meets wins:
    membership as the pool knows it for that session (point in time, as known when the order is decided), or average
    traded value over the `adv_days` sessions before it (a name with fewer earlier sessions meets no such tier).
    Names meeting none pay slippage_bps."""
    flat = float(protocol.slippage_bps)
    if not protocol.slippage_tiers:
        return lambda day, code: flat
    # The frame's and pool's sessions are already in the clock's form; an order's session is put in it.
    keyed = {}
    members = {}
    if pool is not None and len(pool):
        for tier in protocol.slippage_tiers:
            if tier.member_of is None:
                continue
            field = member_field(tier.member_of, own_index)
            if field in pool:
                held = pool[pool[field] == True]  # noqa: E712 - a missing membership is not membership
                members[tier.member_of] = set(zip(held.date.astype(str), held.instrument))
            else:
                members[tier.member_of] = set()
    averages = {}
    ordered = frame.sort_values(["instrument", "date"])
    traded = ordered.close.astype(float) * ordered.volume.astype(float)
    for days in {tier.adv_days for tier in protocol.slippage_tiers if tier.min_adv_yuan is not None}:
        mean = traded.groupby(ordered.instrument).transform(lambda series, n=days: series.shift(1).rolling(n, min_periods=n).mean())
        averages[days] = dict(zip(zip(ordered.date.astype(str), ordered.instrument), mean))

    def rate(day, code):
        key = (time_key(day, frame=frame), code)
        if key in keyed:
            return keyed[key]
        found = flat
        for tier in protocol.slippage_tiers:
            if tier.member_of is not None:
                met = key in members.get(tier.member_of, ())
            else:
                value = averages[tier.adv_days].get(key)
                met = value is not None and pd.notna(value) and value >= tier.min_adv_yuan
            if met:
                found = float(tier.bps)
                break
        keyed[key] = found
        return found

    return rate


def describe_tiers(tiers, flat_bps) -> str:
    """Tiered cash slippage in the reader's words: each tier's rate and who pays it, then everyone else's."""
    from raqs.market_data import index_name

    parts = []
    for tier in tiers:
        tier = tier if isinstance(tier, dict) else tier.model_dump()
        if tier.get("member_of"):
            parts.append(f"{tier['bps']:g} bps for {index_name(tier['member_of']) or tier['member_of']} members")
        else:
            parts.append(f"{tier['bps']:g} bps for names trading at least ¥{tier['min_adv_yuan']:,.0f} a day over the {tier.get('adv_days', 20)} sessions before")
    return f"cash slippage {', '.join(parts)}, {flat_bps:g} bps otherwise"
