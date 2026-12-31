"""Cash slippage by tier (platform design §68): a desk charging CSI 300 members less than other names, or liquid names
less than thin ones. Each order's rate comes from its name's point-in-time tier; both backends charge it and the audit
reconciles it fill by fill."""

import pandas as pd
import pytest
from conftest import create
from test_market_data import Source, second_factors, second_source
from test_workspace import call

from raqs.audit import reconcile
from raqs.contracts import (
    Candidate,
    ExecutionSpec,
    Protocol,
    Refusal,
    SlippageTier,
    TaskRequest,
    UniverseSpec,
)
from raqs.data import simulated_market
from raqs.market_data import fetch_market
from raqs.slippage import slippage_rates
from raqs.trades import ledger
from raqs.universe import select


def tiered_market(app, seed=611):
    """Six names: the first two CSI 300 members throughout, the third joining at the 40th session, the rest never."""
    frame, source = simulated_market(seed, assets=6, days=90)
    frame["volume"] = 5_000_000
    dates = sorted(frame.date.unique())
    codes = sorted(frame.instrument.unique())
    start = dates[0] + "T00:00:00+08:00"
    joined = dates[40] + "T00:00:00+08:00"
    attrs = [{"instrument": code, "field": "member_hs300", "value": i < 2, "effective_at": start, "available_at": start} for i, code in enumerate(codes)]
    attrs.append({"instrument": codes[2], "field": "member_hs300", "value": True, "effective_at": joined, "available_at": joined})
    meta = app.datasets.register(frame, {**source, "mechanism": "Tiered slippage on a simulated universe; not an alpha mechanism"},
                                 attributes=pd.DataFrame(attrs), attributes_source={"kind": "simulated", "name": "CSI 300 membership"})
    return meta, dates, codes


TIERS = (SlippageTier(member_of="hs300", bps=4),)


def test_a_names_tier_is_point_in_time_and_traded_value_counts_only_earlier_sessions(app):
    meta, dates, codes = tiered_market(app)
    frame = app.datasets.frame(meta["id"])
    records = app.datasets.attributes(meta["id"])
    pool = select(frame, records, UniverseSpec(), "cn", boundary="open")
    protocol = Protocol(search_start=dates[10], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1], slippage_bps=8, slippage_tiers=TIERS)
    rate = slippage_rates(protocol, frame, pool, None)
    assert [rate(dates[20], code) for code in codes] == [4, 4, 8, 8, 8, 8]
    assert rate(dates[39], codes[2]) == 8 and rate(dates[40], codes[2]) == 4, "a member from the session its membership is known"
    # Traded value over the sessions before the order's: a surge on the order's own session does not count.
    surged = frame.copy()
    surged.loc[(surged.instrument == codes[5]) & (surged.date == dates[50]), "volume"] = 5e9
    liquid = Protocol(search_start=dates[10], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1], slippage_bps=8, slippage_tiers=(SlippageTier(min_adv_yuan=1e10, adv_days=5, bps=3),))
    rate = slippage_rates(liquid, surged, pool, None)
    assert rate(dates[50], codes[5]) == 8 and [rate(day, codes[5]) for day in dates[51:56]] == [3] * 5 and rate(dates[56], codes[5]) == 8
    assert rate(dates[3], codes[0]) == 8, "too few earlier sessions meets no traded-value tier"
    # Without tiers the measurement is as it was, and serializes as before the field existed.
    assert "slippage_tiers" not in Protocol(search_start=dates[10], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1]).model_dump()
    with pytest.raises(ValueError, match="one condition"):
        SlippageTier(member_of="hs300", min_adv_yuan=1e8, bps=4)


@pytest.mark.parametrize("engine", ["qlib", "cerebro"])
def test_each_fill_pays_its_tiers_slippage_and_the_audit_reconciles_it(app, engine):
    meta, dates, codes = tiered_market(app)
    protocol = Protocol(train_end=dates[9], search_start=dates[10], search_end=dates[70], accept_start=dates[71], accept_end=dates[-1],
                        limit_threshold=None, trade_unit=1, slippage_bps=8, slippage_tiers=TIERS, execution=ExecutionSpec(engine=engine))
    task = create(app, TaskRequest(objective="Tiered slippage", dataset=meta["id"], protocol=protocol))
    receipt = app.store.artifact(app.engine.run(task, meta["id"], protocol, Candidate(name="daily", expression="$close/Ref($close,1)-1", top_k=3))["artifact_id"])
    assert receipt["execution"]["slippage_tiers"] == [TIERS[0].model_dump(mode="json")]
    members = {codes[0], codes[1]}
    charged = {"member": 0, "other": 0, "joined": 0}
    for fill in receipt["orders"]:
        member = fill["instrument"] in members or (fill["instrument"] == codes[2] and fill["date"] >= dates[40])
        bps = 4 if member else 8
        assert fill["fee"] == pytest.approx(fill["quantity"] * fill["price"] * (protocol.fee_bps + bps) / 10000), fill
        charged["joined" if fill["instrument"] == codes[2] and member else "member" if member else "other"] += 1
    assert charged["member"] and charged["other"], "both tiers traded"
    audit = reconcile(receipt, app.datasets)
    assert audit["checks"]["per_fill_fees"] and audit["checks"]["execution_charge_model"] and audit["checks"]["total_execution_cost"]
    assert ledger(receipt)["reconciliation"]["passed"]


def test_a_tier_the_data_cannot_price_is_refused_with_the_fetch_that_adds_it(app):
    frame, source = simulated_market(612, assets=4, days=60)
    plain = app.datasets.register(frame, {**source, "seed": 612})
    tiers = [{"member_of": "hs300", "bps": 4}]
    with pytest.raises(Refusal, match=r"slippage_tiers.*Fetch the data again, which keeps every supported index"):
        call(app, "study.draft", {"objective": "Desk costs.", "dataset": plain["id"], "protocol": {"slippage_bps": 8, "slippage_tiers": tiers}})
    meta, _, _ = tiered_market(app)
    draft = call(app, "study.draft", {"objective": "Desk costs.", "dataset": meta["id"], "protocol": {"slippage_bps": 8, "slippage_tiers": tiers}})
    assert "4 bps for CSI 300 members, 8 bps otherwise" in draft["measurement"]["execution"]
    # Traded value needs no membership.
    call(app, "study.draft", {"objective": "Liquidity costs.", "dataset": plain["id"], "protocol": {"slippage_bps": 8, "slippage_tiers": [{"min_adv_yuan": 1e8, "bps": 4}]}})


class TwoIndexes(Source):
    """The stand-in's own index as before, and the CSI 500 holding SH600002 only from February."""

    def members(self, index, day):
        if index == "zz500":
            return {"SH600002"} if day >= "2024-02-01" else set()
        return super().members(index, day)


def test_a_fetch_keeps_another_indexs_point_in_time_membership_of_the_same_stocks(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", memberships=["zz500"], client=TwoIndexes, fallback=second_source, fallback_factors=second_factors)
    assert source["memberships"] == {"zz500": "CSI 500"} and source["request"]["memberships"] == ["zz500"]
    assert any("CSI 500 membership of these stocks is kept" in line for line in source["limitations"])
    kept = sorted((str(row.effective_at)[:10], bool(row.value)) for row in attributes.itertuples() if row.field == "member_zz500" and row.instrument == "SH600002")
    assert kept == [("2024-01-02", False), ("2024-02-01", True)], "kept as sampled: out in January, in from February"
    meta = app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)
    assert "member_zz500" in meta["attributes"]["fields"]
    with pytest.raises(Refusal, match="market_index"):
        fetch_market("2024-01-02", "2024-03-29", index="hs300", memberships=["csi9999"], client=TwoIndexes, fallback=second_source, fallback_factors=second_factors)
    # Left out, every supported index's is kept, so a tier never sends a study back to fetch (C1 and S1 on r52, finding 134).
    _, every, attributes, _ = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=TwoIndexes, fallback=second_source, fallback_factors=second_factors)
    assert every["memberships"] == {"sz50": "SSE 50", "zz500": "CSI 500"} and {"member_sz50", "member_zz500"} <= set(attributes.field)
    _, narrowed, _, _ = fetch_market("2024-01-02", "2024-03-29", index="hs300", memberships=[], client=TwoIndexes, fallback=second_source, fallback_factors=second_factors)
    assert "memberships" not in narrowed, "an empty list keeps only the index's own"
