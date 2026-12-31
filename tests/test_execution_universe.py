import pandas as pd
import pytest
from conftest import create

from raqs.audit import reconcile
from raqs.contracts import Candidate, Protocol, TaskRequest, UniverseSpec
from raqs.data import simulated_market

pytestmark = pytest.mark.engine


def run_case(app, *, hour, blocked=False):
    frame, source = simulated_market(81, assets=3, days=8)
    frame[["open", "high", "low", "close"]] = 25.0
    frame["volume"] = 1000000
    dates = sorted(frame.date.unique())
    change = dates[2] if blocked else dates[1]
    attributes = [
        {
            "instrument": code,
            "field": "member",
            "value": True,
            "effective_at": dates[0] + "T00:00:00+08:00",
            "available_at": dates[0] + "T00:00:00+08:00",
        }
        for code in sorted(frame.instrument.unique())
    ]
    attributes.append(
        {
            "instrument": "SIM0000",
            "field": "member",
            "value": False,
            "effective_at": change + "T00:00:00+08:00",
            "available_at": change + f"T{hour:02}:00:00+08:00",
        }
    )
    if blocked:
        frame.loc[(frame.date == change) & (frame.instrument == "SIM0000"), "volume"] = 0
    meta = app.datasets.register(
        frame,
        {**source, "mechanism": "constant prices isolate time and liquidation contracts, not alpha"},
        attributes=pd.DataFrame(attributes),
        attributes_source={"name": "timed-membership fixture", "kind": "simulated"},
    )
    protocol = Protocol(
        search_start=dates[1],
        search_end=dates[5],
        accept_start=dates[6],
        accept_end=dates[7],
        universe=UniverseSpec(require_member=True),
    )
    task = create(app, 
        TaskRequest(
            objective="Execution-time eligibility contract, not a strategy benchmark",
            dataset=meta["id"],
            protocol=protocol,
        )
    )
    response = app.engine.run(
        task, meta["id"], protocol, Candidate(name="constant", expression="$close/$close", top_k=1)
    )
    return app.store.artifact(response["artifact_id"]), dates


@pytest.mark.parametrize("hour,first_symbol", [(9, "SIM0001"), (10, "SIM0000")])
def test_rebalance_open_rechecks_known_members_and_does_not_peek_later(app, hour, first_symbol):
    receipt, dates = run_case(app, hour=hour)
    first_buys = [r for r in receipt["orders"] if r["date"] == dates[1] and r["side"] == "buy"]
    assert [r["instrument"] for r in first_buys] == [first_symbol]
    eligibility = receipt["execution_universe"][0]
    assert ("SIM0000" in eligibility["eligible"]) == (hour == 10)
    assert receipt["risk_audit"]["compliant"]
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"] and audit["constraints_compliant"]


def test_blocked_exit_is_preserved_as_a_forced_universe_breach_not_hidden(app):
    receipt, dates = run_case(app, hour=9, blocked=True)
    risk = receipt["risk_audit"]
    breach = next(b for b in risk["breaches"] if b["constraint"] == "universe")
    assert breach["date"] == dates[2] and breach["instrument"] == "SIM0000"
    assert breach["reasons"] == ["excluded_member"] and breach["forced"] and breach["cause"] == "no trading at that bar"
    assert risk["universe_compliant"] and risk["compliant"] and risk["forced_breaches"] == 1
    assert not [r for r in receipt["orders"] if r["date"] == dates[2] and r["instrument"] == "SIM0000"]
    audit = reconcile(receipt, app.datasets)
    assert audit["numeric_checks_passed"] and audit["constraints_compliant"]


def test_a_breach_counts_against_compliance_only_when_the_market_allowed_trading():
    """Each cause a breach can have, graded by the same functions the worker and the account audit use."""
    from types import SimpleNamespace

    from raqs.portfolio import audit_risk, unsellable

    class Held:
        def __init__(self, amounts):
            self.amounts = amounts

        def get_stock_amount_dict(self):
            return self.amounts

        def get_cash(self, include_settle=False):
            return 0.0

    day = "2025-01-02"
    bars = pd.DataFrame(
        [
            {"date": "2024-12-31", "instrument": code, "open": 10.0, "close": 10.0, "volume": 1000.0}
            for code in ("A", "B", "C", "D", "E", "F")
        ]
        + [
            {"date": day, "instrument": "A", "open": 10.0, "close": 10.0, "volume": 1000.0},
            {"date": day, "instrument": "B", "open": 10.0, "close": 10.0, "volume": 0.0},
            {"date": day, "instrument": "C", "open": 10.0, "close": 10.0, "volume": 1000.0},
            {"date": day, "instrument": "E", "open": 9.0, "close": 9.0, "volume": 1000.0},
            {"date": day, "instrument": "F", "open": 10.0, "close": 10.0, "volume": 1000.0},
        ]
    )
    limits = pd.DataFrame([{"date": day, "instrument": "E", "limit_sell": True}])
    orders = [{"date": day, "instrument": "F", "side": "sell", "requested_quantity": 10, "filled_quantity": 4}]
    blocked = unsellable(bars, limits, orders)
    assert blocked == {(day, "B"): "no trading at that bar", (day, "E"): "at the limit-down price", (day, "F"): "the sale filled only in part"}
    # Nothing is eligible that day: A left the index on a tradable bar, the rest could not be sold.
    exclusions = {day: {code: ["excluded_member"] for code in "ABEF"} | {"C": ["excluded_tradable"]}}
    protocol = SimpleNamespace(max_weight=1.0, execution=SimpleNamespace(price="next_open"))
    positions = {pd.Timestamp(day): Held({code: 10 for code in "ABCDEF"})}
    risk = audit_risk(positions, bars, protocol, SimpleNamespace(rebalance_every=1), {day: set()}, exclusions, {day}, blocked)
    causes = {b["instrument"]: b.get("cause") for b in risk["breaches"]}
    assert causes == {"A": None, "B": "no trading at that bar", "C": "not tradable that day", "D": "no opening quote", "E": "at the limit-down price", "F": "the sale filled only in part"}
    assert not risk["compliant"] and not risk["universe_compliant"] and risk["forced_breaches"] == 5
    del positions[pd.Timestamp(day)].amounts["A"]
    risk = audit_risk(positions, bars, protocol, SimpleNamespace(rebalance_every=1), {day: set()}, exclusions, {day}, blocked)
    assert risk["compliant"] and risk["forced_breaches"] == 5


def test_aqr_rb2_01_and_cx_ra_impact_qlib_cross_engine_parity_and_stress(app):
    """Cross-engine parity & zero false margin under sqrt_adv/quadratic market impact and 1.5x/2.0x stress."""
    from raqs.backtest import run_cost_and_delay_stress
    from raqs.contracts import ExecutionSpec

    frame, source = simulated_market(97, assets=10, days=45)
    frame["volume"] = 200_000.0
    dates = sorted(frame.date.unique())
    meta = app.datasets.register(
        frame,
        {**source, "mechanism": "synthetic impact & stress parity fixture"},
    )
    candidate = Candidate(name="mom5", expression="$close / Ref($close, 5) - 1", top_k=1, rebalance_every=5)

    # 1. 8-case cross-engine matrix matching Codex impact probe (sqrt_adv & quadratic, p=0.1/1.0, top_k=1 mw=1.0)
    matrix = [
        ("sqrt_adv", 0.0, 0.1),
        ("sqrt_adv", 0.05, 0.1),
        ("sqrt_adv", 0.05, 1.0),
        ("quadratic", 1.0, 0.1),
    ]
    for model, impact_cost, vol_part in matrix:
        for engine_name in ("qlib", "cerebro"):
            protocol = Protocol(
                search_start=dates[8],
                search_end=dates[35],
                accept_start=dates[36],
                accept_end=dates[44],
                max_weight=1.0,
                initial_cash=1_000_000.0,
                execution=ExecutionSpec(
                    engine=engine_name,
                    impact_model=model,
                    impact_cost=impact_cost,
                    volume_participation=vol_part,
                ),
            )
            task = create(
                app,
                TaskRequest(
                    objective=f"Impact parity {engine_name} {model} {impact_cost} p={vol_part}",
                    dataset=meta["id"],
                    protocol=protocol,
                ),
            )
            res = app.engine.run(task, meta["id"], protocol, candidate)
            receipt = app.store.artifact(res["artifact_id"])
            exec_orders = receipt.get("execution_orders") or []
            margin_orders = [o for o in exec_orders if o.get("status") == "margin"]
            assert not margin_orders, (engine_name, model, impact_cost, vol_part, margin_orders[:2])
            fills = receipt.get("orders") or []
            assert len(fills) > 0, (engine_name, model, impact_cost, vol_part)
            audit = reconcile(receipt, app.datasets)
            assert audit["numeric_checks_passed"], (engine_name, model, impact_cost, vol_part, audit)

    # 2. top_k=5, max_weight=0.25, sqrt_adv=0.10 + 1.0x/1.5x/2.0x/+1 bar stress across BOTH engines
    cand5 = Candidate(name="mom5-k5", expression="$close / Ref($close, 5) - 1", top_k=5, rebalance_every=5)
    for engine_name in ("qlib", "cerebro"):
        protocol5 = Protocol(
            search_start=dates[8],
            search_end=dates[35],
            accept_start=dates[36],
            accept_end=dates[44],
            max_weight=0.25,
            initial_cash=1_000_000.0,
            execution=ExecutionSpec(
                engine=engine_name,
                impact_model="sqrt_adv",
                impact_cost=0.10,
                volume_participation=0.10,
            ),
        )
        task5 = create(
            app,
            TaskRequest(
                objective=f"Stress parity {engine_name}",
                dataset=meta["id"],
                protocol=protocol5,
            ),
        )
        stress = run_cost_and_delay_stress(app.engine, task5, meta["id"], protocol5, cand5)
        for scenario in stress["scenarios"]:
            receipt = app.store.artifact(scenario["artifact_id"])
            exec_orders = receipt.get("execution_orders") or []
            margin_orders = [o for o in exec_orders if o.get("status") == "margin"]
            assert not margin_orders, (engine_name, scenario["label"], margin_orders[:2])
            fills = receipt.get("orders") or []
            assert len(fills) > 0, (engine_name, scenario["label"])
            audit = reconcile(receipt, app.datasets)
            assert audit["numeric_checks_passed"], (engine_name, scenario["label"], audit)


def test_cx_ra_b2_pit_vol_and_exact_cash_boundary(app):
    """Zero intraday volume lookahead at next_open (CX-RA-B2-PIT-VOL) and exact-cash lot boundary (CX-RA-B2-CASH)."""
    from raqs.contracts import ExecutionSpec

    # 1. CX-RA-B2-PIT-VOL counterfactual: identical prefix and opening prices, mutate ONLY first rebalance day's
    # realized full-day volume on SIM0000 (200k -> 1.8M) -> next_open reserve/target_weights/target_quantities/requests
    # MUST be 100% bit-for-bit identical across ALL symbols!
    base_frame, source = simulated_market(103, assets=2, days=12)
    base_frame[["open", "high", "low", "close"]] = 10.0
    base_frame["volume"] = 200_000.0
    dates = sorted(base_frame.date.unique())
    mut_frame = base_frame.copy()
    mut_frame.loc[(mut_frame.date == dates[2]) & (mut_frame.instrument == "SIM0000"), "volume"] = 1_800_000.0

    decisions = []
    first_orders = []
    for tag, frame in (("base", base_frame), ("mut", mut_frame)):
        meta = app.datasets.register(frame, {**source, "mechanism": f"pit-vol-{tag}"})
        protocol = Protocol(
            train_end=dates[1],
            search_start=dates[2],
            search_end=dates[8],
            accept_start=dates[9],
            accept_end=dates[-1],
            initial_cash=1_000_000.0,
            fee_bps=0,
            slippage_bps=0,
            min_fee=0,
            sell_tax_bps=0,
            trade_unit=100,
            max_weight=0.5,
            execution=ExecutionSpec(
                engine="cerebro",
                price="next_open",
                volume_participation=1.0,
                impact_model="sqrt_adv",
                impact_cost=0.10,
            ),
        )
        task = create(app, TaskRequest(objective=f"PIT vol {tag}", dataset=meta["id"], protocol=protocol))
        res = app.engine.run(task, meta["id"], protocol, Candidate(name="const", expression="$close/$close", top_k=2))
        receipt = app.store.artifact(res["artifact_id"])
        d0 = next(d for d in receipt["allocation_decisions"] if d["date"] == dates[2])
        decisions.append((d0["reserved_cost_budget"], d0["target_weights"], d0["target_quantities"]))
        o0 = sorted(
            (o["instrument"], o["requested_quantity"])
            for o in receipt["execution_orders"]
            if o["date"] == dates[2]
        )
        first_orders.append(o0)
        assert reconcile(receipt, app.datasets)["numeric_checks_passed"]
    assert decisions[0] == decisions[1], f"Intraday volume leaked into next_open decision: {decisions}"
    assert first_orders[0] == first_orders[1], f"Intraday volume leaked into next_open orders: {first_orders}"

    # 2. CX-RA-B2-CASH three-boundary exact board-lot check: exact (200,000), short-by-0.01 (199,999.99), slightly-above (200,000.01)
    cash_frame, csource = simulated_market(104, assets=1, days=8)
    cash_frame[["open", "high", "low", "close"]] = 10.0
    cash_frame["volume"] = 500_000.0
    cdates = sorted(cash_frame.date.unique())
    cmeta = app.datasets.register(cash_frame, {**csource, "mechanism": "exact-cash-boundary"})
    for init_cash, expected_qty in ((200_000.0, 20_000.0), (199_999.99, 19_900.0), (200_000.01, 20_000.0)):
        cproto = Protocol(
            train_end=cdates[1],
            search_start=cdates[2],
            search_end=cdates[5],
            accept_start=cdates[6],
            accept_end=cdates[-1],
            initial_cash=init_cash,
            fee_bps=0,
            slippage_bps=0,
            min_fee=0,
            sell_tax_bps=0,
            trade_unit=100,
            max_weight=1.0,
            execution=ExecutionSpec(engine="cerebro", price="next_open", volume_participation=1.0, impact_cost=0.0),
        )
        ctask = create(app, TaskRequest(objective=f"Exact cash {init_cash}", dataset=cmeta["id"], protocol=cproto))
        cres = app.engine.run(ctask, cmeta["id"], cproto, Candidate(name="const", expression="$close/$close", top_k=1))
        creceipt = app.store.artifact(cres["artifact_id"])
        first_fill = crec = next(f for f in creceipt["orders"] if f["date"] == cdates[2])
        assert first_fill["quantity"] == expected_qty, (init_cash, expected_qty, first_fill)
        assert not [o for o in creceipt["execution_orders"] if o.get("status") == "margin"]
        assert reconcile(creceipt, app.datasets)["numeric_checks_passed"]
        assert crec["notional"] <= init_cash + 1e-9
