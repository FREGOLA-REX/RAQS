"""C4A Track 1C adversarial TDD tests: C4-TDD-Q-05 and C4-TDD-Q-06 (6-way Qlib vs Cerebro parity <= 1e-6)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.analytical import _filter_bars_for_study
from raqs.app import App
from raqs.backtest import uses_cerebro
from raqs.contracts import (
    Candidate,
    ExecutionSpec,
    MarketClock,
    PortfolioConstraints,
    PortfolioSpec,
    Protocol,
    Refusal,
    Settings,
    SlippageTier,
    TaskRequest,
)
from raqs.custom_methods import MethodSession
from raqs.data import simulated_research_market


def test_c4_tdd_q05_gtc_routing_reconcile_gate_analytical_fail_closed_and_custom_method_isolation(
    tmp_path: Path, monkeypatch
):
    """C4-TDD-Q-05:
    1) time_in_force='gtc' routes to Cerebro and refuses explicit engine='qlib';
    2) reconcile_internal failure hard-blocks accept (raises Refusal, zero accept artifact committed);
    3) analytical._filter_bars_for_study fails closed on malformed available_at;
    4) custom_methods isolates module globals across calls, blocking STATE_CHARS smuggling."""
    # 1) GTC routing
    p_gtc_auto = Protocol(
        search_start="2024-01-02",
        search_end="2024-02-01",
        accept_start="2024-02-02",
        accept_end="2024-03-01",
        execution=ExecutionSpec(engine="auto", price="next_open", time_in_force="gtc"),
    )
    assert uses_cerebro(p_gtc_auto, MarketClock()) is True

    p_gtc_qlib = Protocol(
        search_start="2024-01-02",
        search_end="2024-02-01",
        accept_start="2024-02-02",
        accept_end="2024-03-01",
        execution=ExecutionSpec(engine="qlib", price="next_open", time_in_force="gtc"),
    )
    with pytest.raises(Refusal) as exc_gtc:
        uses_cerebro(p_gtc_qlib, MarketClock())
    assert exc_gtc.value.code == "engine_capability"

    # 2) reconcile_internal failure hard-blocks accept
    app = App(tmp_path / "raqs-q05", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261265, assets=6, days=65)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    proto = Protocol(
        search_start=dates[20],
        search_end=dates[45],
        accept_start=dates[46],
        accept_end=dates[-1],
        train_end=dates[19],
    )
    cand = Candidate(name="Q05Gate", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    req = TaskRequest(objective="Q05 gate test", dataset=meta["id"], protocol=proto, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    s_run = app.engine.run(sid, meta["id"], proto, cand, split="search")

    import raqs.audit as audit_mod

    orig_reconcile = audit_mod.reconcile_internal

    def _tampered_reconcile(result, datasets):
        out = orig_reconcile(result, datasets)
        out["numeric_checks_passed"] = False
        out["checks"]["cash_conservation"] = False
        out["ledger_reconciliation"]["max_cash_residual"] = 123.45
        out["exception_count"] = max(1, out.get("exception_count", 0))
        return out

    monkeypatch.setattr(audit_mod, "reconcile_internal", _tampered_reconcile)
    with pytest.raises(Refusal) as exc_rec:
        app.engine.run(sid, meta["id"], proto, cand, split="accept", source_run=s_run["run_id"])
    assert exc_rec.value.code == "internal_reconciliation_failed"
    acc_rows = app.store.db.execute(
        "SELECT status, artifact_id FROM runs WHERE task_id=? AND split='accept'", (sid,)
    ).fetchall()
    assert acc_rows and all(r["status"] != "completed" and r["artifact_id"] is None for r in acc_rows)
    monkeypatch.setattr(audit_mod, "reconcile_internal", orig_reconcile)

    # 3) analytical._filter_bars_for_study fails closed on malformed available_at
    bad_bars = pd.DataFrame(
        [
            {"date": "2024-01-02", "instrument": "A", "close": 10.0, "available_at": "NOT-A-TIMESTAMP"},
            {"date": "2024-01-03", "instrument": "A", "close": 11.0, "available_at": "2024-01-03T07:00:00+00:00"},
        ]
    )
    with pytest.raises(Refusal) as exc_avail:
        _filter_bars_for_study(bad_bars, pd.Timestamp("2024-01-04T00:00:00+00:00"))
    assert exc_avail.value.code == "data_availability_invalid"

    # 4) custom_methods isolates module globals across calls (blocks STATE_CHARS smuggling via module global!)
    smuggle_code = """
_SMUGGLED = []

def fit(dates, codes, features, X, y, weights, parameters):
    _SMUGGLED.append("SECRET_" * 1000)
    return {"ok": 1}

def predict(state, date, codes, features, X, parameters):
    # If globals leaked across calls, len(_SMUGGLED) would be 1 -> return 99.0; isolated -> 0.0!
    return [float(len(_SMUGGLED)) for _ in codes]
"""
    method = {"layer": "model", "functions": ["fit", "predict"], "code": smuggle_code, "parameters": {}}
    with MethodSession(method, tmp_path / "cm-q05") as sess:
        st = sess.ask(
            {
                "dates": ["2024-01-02", "2024-01-03"],
                "codes": ["A", "B"],
                "features": ["f1"],
                "X": [[0.1], [0.2]],
                "y": [0.01, -0.01],
                "weights": None,
                "parameters": {},
            },
            function="fit",
        )
        assert st == {"ok": 1}
        preds = sess.ask(
            {
                "state": st,
                "date": "2024-01-04",
                "codes": ["A", "B"],
                "features": ["f1"],
                "X": [[0.3], [0.4]],
                "parameters": {},
            },
            function="predict",
        )
        assert preds == [0.0, 0.0], f"Module global state leaked across calls: {preds}"


def _build_parity_dataset(app: App, *, seed: int = 20261266):
    """Deterministic binary-exact float32-clean market with controlled prices, industries,
    zero-volume bar, and tradable=False suspension so Qlib (float32) vs Cerebro (float64)
    parity can be checked cleanly to <= 1e-6."""
    dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2023-07-03", periods=65)]
    insts = ["SH600001", "SH600002", "SH600003", "SH600004", "SH600005", "SH600006"]
    industries = {
        "SH600001": "Tech",
        "SH600002": "Tech",
        "SH600003": "Bank",
        "SH600004": "Bank",
        "SH600005": "Health",
        "SH600006": "Health",
    }
    rng = np.random.default_rng(seed)
    rows = []
    attr_rows = []
    # Quantize prices to 1/16 (exact in both float32 and float64!) to prevent float32 rounding artifacts.
    for idx, code in enumerate(insts):
        px = 16.0 + 4.0 * idx
        for t, day in enumerate(dates):
            step = float(np.round(rng.normal(0.0, 0.25) * 16.0) / 16.0)
            px = max(4.0, float(np.round((px + step) * 16.0) / 16.0))
            op = px
            hi = px + 0.5
            lo = max(0.5, px - 0.5)
            cl = px + 0.25 if (t + idx) % 2 == 0 else max(0.5, px - 0.25)
            vol = 500_000.0
            tradable = True
            # Scenario 4: inject halted (tradable=False) on SH600001 at dates[30] and zero-volume on SH600002 at dates[35]!
            if code == "SH600001" and t == 30:
                tradable = False
            if code == "SH600002" and t == 35:
                vol = 0.0
            rows.append(
                {
                    "date": day,
                    "instrument": code,
                    "open": op,
                    "high": hi,
                    "low": lo,
                    "close": cl,
                    "volume": vol,
                }
            )
            if t == 0:
                attr_rows.append(
                    {
                        "instrument": code,
                        "field": "industry",
                        "effective_at": f"{day}T00:00:00+08:00",
                        "available_at": f"{day}T00:00:00+08:00",
                        "value": industries[code],
                    }
                )
                attr_rows.append(
                    {
                        "instrument": code,
                        "field": "market_cap",
                        "effective_at": f"{day}T00:00:00+08:00",
                        "available_at": f"{day}T00:00:00+08:00",
                        "value": 1e10 * (idx + 1),
                    }
                )
            attr_rows.append(
                {
                    "instrument": code,
                    "field": "tradable",
                    "effective_at": f"{day}T00:00:00+08:00",
                    "available_at": f"{day}T00:00:00+08:00",
                    "value": tradable,
                }
            )
    frame = pd.DataFrame(rows)
    attrs = pd.DataFrame(attr_rows)
    source = {"name": "ParityMarket", "kind": "simulated", "point_in_time_universe": True}
    attrs_source = {
        "name": "ParityAttrs",
        "kind": "simulated",
        "field_provenance": {
            "industry": {"pit_grade": "pit_verified", "pit_eligible": True},
            "market_cap": {"pit_grade": "pit_verified", "pit_eligible": True},
            "tradable": {"pit_grade": "pit_verified", "pit_eligible": True},
        },
    }
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    return meta, dates


def _run_pair(app: App, meta: dict, dates: list[str], *, protocol_kwargs: dict, cand: Candidate, custom_methods: dict | None = None):
    results = {}
    for eng in ("qlib", "cerebro"):
        ex_kw = dict(protocol_kwargs.get("execution", {}))
        ex_kw["engine"] = eng
        proto = Protocol(
            search_start=dates[20],
            search_end=dates[50],
            accept_start=dates[51],
            accept_end=dates[-1],
            train_end=dates[19],
            limit_threshold=None,
            **{k: v for k, v in protocol_kwargs.items() if k != "execution"},
            execution=ExecutionSpec(**ex_kw),
        )
        req_dict = TaskRequest(objective=f"Parity-{eng}", dataset=meta["id"], protocol=proto, auto_fields=[]).model_dump(mode="json")
        if custom_methods:
            req_dict["custom_methods"] = custom_methods
        sid = app.studies.create(req_dict, {"engine": "test"})["study_id"]
        app.studies.begin(sid, {"engine": "test"})
        r = app.engine.run(sid, meta["id"], proto, cand, split="search")
        results[eng] = app.store.artifact(r["artifact_id"], task_id=sid)
    return results["qlib"], results["cerebro"]


def _assert_parity(q: dict, c: dict, label: str, tol: float = 1e-6):
    # Compare daily cash, account equity, total execution cost, and per-day filled quantities!
    assert len(q["daily"]) == len(c["daily"]), f"[{label}] daily length mismatch"
    for dq, dc in zip(q["daily"], c["daily"]):
        assert dq["date"] == dc["date"]
        assert abs(dq["cash"] - dc["cash"]) <= max(tol, tol * abs(dq["account"])), (
            f"[{label}] cash mismatch on {dq['date']}: qlib={dq['cash']} vs cerebro={dc['cash']}"
        )
        assert abs(dq["account"] - dc["account"]) <= max(tol, tol * abs(dq["account"])), (
            f"[{label}] account mismatch on {dq['date']}: qlib={dq['account']} vs cerebro={dc['account']}"
        )
    assert abs(q["metrics"]["total_execution_cost"] - c["metrics"]["total_execution_cost"]) <= max(
        tol, tol * max(1.0, abs(q["metrics"]["total_execution_cost"]))
    ), f"[{label}] total_execution_cost mismatch: qlib={q['metrics']['total_execution_cost']} vs cerebro={c['metrics']['total_execution_cost']}"

    q_fills = [(o["date"], o["instrument"], o["side"], round(float(o["quantity"]), 4)) for o in q["orders"]]
    c_fills = [(o["date"], o["instrument"], o["side"], round(float(o["quantity"]), 4)) for o in c["orders"]]
    assert q_fills == c_fills, f"[{label}] fills differ:\nqlib={q_fills[:10]}\ncerebro={c_fills[:10]}"


def test_c4_tdd_q06_qlib_vs_cerebro_six_scenario_parity(tmp_path: Path):
    """C4-TDD-Q-06: All 6 execution parity scenarios match between Qlib and Cerebro within <= 1e-6:
    1) Fee reserve (a_share stamp duty across 2023-08-28 + impact_cost + min_fee + slippage_tiers);
    2) Industry/weight routing caps + suspended holding industry .ffill();
    3) Reduction lot sizing (partial trim round-up);
    4) Halted (tradable=False) & zero-volume (volume=0) selection/blocking;
    5) Custom cost sizing on volume-capped fills;
    6) Seller cash + proceeds < fee guard."""
    app = App(tmp_path / "raqs-q06", Settings())
    meta, dates = _build_parity_dataset(app, seed=20261266)

    # Scenarios 1 + 4: a_share stamp duty across 2023-08-28, impact_cost, min_fee, slippage_tiers, halted & zero-vol bars!
    cand_14 = Candidate(name="Parity-1-4", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=5)
    q14, c14 = _run_pair(
        app,
        meta,
        dates,
        protocol_kwargs={
            "initial_cash": 200_000.0,
            "fee_bps": 3.0,
            "slippage_bps": 5.0,
            "sell_tax": "a_share",
            "sell_tax_bps": 0.0,
            "min_fee": 5.0,
            "slippage_tiers": [SlippageTier(bps=12.0, min_adv_yuan=5e6)],
            "execution": {"impact_cost": 0.02, "volume_participation": 0.05},
        },
        cand=cand_14,
    )
    _assert_parity(q14, c14, "S1+S4 fee-reserve/halted/zero-vol")

    # Scenarios 2 + 3: industry_max + max_weight routing cap + suspended holding .ffill() + trim round-up!
    cand_23 = Candidate(
        name="Parity-2-3",
        expression="$close/Ref($close,3)-1",
        top_k=3,
        rebalance_every=5,
        portfolio=PortfolioSpec(kind="mean_variance", expected_return_scale=0.001, risk_window=15, min_observations=10),
    )
    q23, c23 = _run_pair(
        app,
        meta,
        dates,
        protocol_kwargs={
            "initial_cash": 200_000.0,
            "max_weight": 0.30,
            "portfolio_constraints": PortfolioConstraints(max_investment=0.90, industry_max={"Tech": 0.35, "Bank": 0.40}),
        },
        cand=cand_23,
    )
    _assert_parity(q23, c23, "S2+S3 industry-cap/ffill/trim-roundup")

    # Scenario 5: Custom cost model on volume-capped order (non-linear surcharge so requested vs dealt qty differs!)
    from conftest import admit

    custom_cost_code = """
def cost(date, code, side, quantity, price, value, bar_volume, parameters):
    # Participation-dependent surcharge: diverges if evaluated on unclipped requested qty instead of dealt qty!
    part = (quantity / bar_volume) if bar_volume > 0 else 0.0
    return float(value * (0.001 + 0.05 * part))
"""
    cand_5 = Candidate(name="Parity-5", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    s5_res = {}
    for eng in ("qlib", "cerebro"):
        p5 = Protocol(
            search_start=dates[20],
            search_end=dates[50],
            accept_start=dates[51],
            accept_end=dates[-1],
            train_end=dates[19],
            limit_threshold=None,
            initial_cash=1_000_000.0,
            execution=ExecutionSpec(engine=eng, volume_participation=0.01),
        )
        req5 = TaskRequest(objective=f"Parity-5-{eng}", dataset=meta["id"], protocol=p5, auto_fields=("custom_costs",))
        st5 = admit(app, req5)
        mid5 = st5.call("method.custom", {"layer": "costs", "code": custom_cost_code, "description": "Non-linear impact cost."})["method_id"]
        st5.call("research.define", {"protocol_updates": {"custom_costs": {"method": mid5}}, "rationale": "Parity test.", "evidence_refs": [mid5]})
        r5 = st5.call("backtest.run", {"candidate": cand_5.model_dump(mode="json")})
        s5_res[eng] = app.store.artifact(r5["artifact_id"], task_id=st5.id)
    _assert_parity(s5_res["qlib"], s5_res["cerebro"], "S5 custom-cost-dealt-sizing")

    # Scenario 6: Seller cash + proceeds < min_fee guard (must NEVER let cash go negative on either engine!)
    cand_6 = Candidate(name="Parity-6", expression="$close/Ref($close,2)-1", top_k=2, rebalance_every=5)
    q6, c6 = _run_pair(
        app,
        meta,
        dates,
        protocol_kwargs={
            "initial_cash": 20_000.0,
            "min_fee": 25_000.0,  # exceeds cash + proceeds on sell!
        },
        cand=cand_6,
    )
    _assert_parity(q6, c6, "S6 seller-cash-guard")
    assert all(row["cash"] >= -1e-6 for row in q6["daily"])
    assert all(row["cash"] >= -1e-6 for row in c6["daily"])
