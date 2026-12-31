"""C4A Track 1B adversarial TDD tests: C4-TDD-Q-04, Q-DELIST-01, C4-TDD-Q-07, C4-TDD-Q-08, C4-TDD-Q-09, C4-TDD-Q-10."""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.app import App
from raqs.cohorts import compare as compare_cohort
from raqs.cohorts import evidence as cohort_evidence
from raqs.contracts import (
    AssetContent,
    Candidate,
    PerformanceSpec,
    Protocol,
    Refusal,
    Settings,
    TaskRequest,
)
from raqs.data import simulated_research_market
from raqs.market import _periods
from raqs.market_data import BaoStock, fetch_market
from raqs.performance import analyze as analyze_performance
from raqs.performance import market_regimes
from raqs.trades import ledger as trade_ledger
from raqs.universe import field_pit_status


def _run_delisting_backtest(app: App, *, liq_price: float, seed: int) -> tuple[str, dict, str]:
    """Run a real backtest where a held instrument delists and settles at `liq_price` (e.g. 1.20 or 0.00)."""
    frame, source, attrs, attrs_source = simulated_research_market(seed=seed, assets=4, days=60)
    dates = sorted(frame.date.unique())
    insts = sorted(frame.instrument.unique())
    victim = insts[0]
    delist_day = dates[36]

    # Force victim to have the strongest momentum so it is definitely held before delist_day,
    # then drop victim's bars from delist_day onward and emit delisted=True + liquidation_price.
    frame = frame.copy()
    # Monotonically boost victim close before delisting so $close/Ref($close,5)-1 ranks #1.
    pre_days = [d for d in dates if d < delist_day]
    boost = {d: 1.0 + 0.02 * i for i, d in enumerate(pre_days)}
    for d, mult in boost.items():
        m = (frame.instrument == victim) & (frame.date == d)
        for col in ("open", "high", "low", "close"):
            frame.loc[m, col] = frame.loc[m, col] * mult
    frame = frame[~((frame.instrument == victim) & (frame.date >= delist_day))].reset_index(drop=True)

    delist_rows = pd.DataFrame(
        [
            {
                "instrument": victim,
                "field": "delisted",
                "effective_at": f"{delist_day}T00:00:00+08:00",
                "available_at": f"{delist_day}T00:00:00+08:00",
                "value": True,
            },
            {
                "instrument": victim,
                "field": "liquidation_price",
                "effective_at": f"{delist_day}T00:00:00+08:00",
                "available_at": f"{delist_day}T00:00:00+08:00",
                "value": float(liq_price),
            },
        ]
    )
    attrs_df = pd.concat([attrs, delist_rows], ignore_index=True)
    prov = dict(attrs_source.get("field_provenance") or {})
    prov["delisted"] = {"pit_grade": "pit_verified", "pit_eligible": True}
    prov["liquidation_price"] = {"pit_grade": "pit_verified", "pit_eligible": True}
    meta = app.datasets.register(frame, source, attributes=attrs_df, attributes_source={**attrs_source, "field_provenance": prov})

    protocol = Protocol(
        search_start=dates[20],
        search_end=dates[45],
        accept_start=dates[46],
        accept_end=dates[-1],
        train_end=dates[19],
        limit_threshold=None,
    )
    cand = Candidate(name=f"DelistTest-{liq_price}", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    req = TaskRequest(objective="Delisting settlement test", dataset=meta["id"], protocol=protocol, auto_fields=[])
    sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(sid, {"engine": "test"})
    run = app.engine.run(sid, meta["id"], protocol, cand, split="search")
    receipt = app.store.artifact(run["artifact_id"], task_id=sid)
    app.studies.finish(sid, "Done.", [run["artifact_id"]], [], run["run_id"])
    return sid, receipt, victim


def test_c4_tdd_q04_delisting_settlements_trades_performance_market_and_studies(tmp_path: Path):
    """C4-TDD-Q-04: Both positive (1.20) and total-wipeout (0.00) delisting settlements close FIFO
    cleanly, pass all 5 ledger reconciliation checks, report true P&L in market._periods, and render
    non-None performance in studies.report()."""
    app = App(tmp_path / "raqs-q04", Settings())
    for idx, liq_price in enumerate((1.20, 0.00)):
        sid, receipt, victim = _run_delisting_backtest(app, liq_price=liq_price, seed=20261250 + idx)
        settlements = [ev for ev in receipt.get("delisting_settlements", []) if ev["instrument"] == victim]
        assert settlements, f"Expected delisting settlement for {victim} at liq_price={liq_price}"

        # 1) trades.ledger closes FIFO at settlement price and passes all 5 reconciliation checks.
        book = trade_ledger(receipt)
        assert book["reconciliation"]["passed"] is True, book["reconciliation"]
        assert all(book["reconciliation"]["checks"].values())
        victim_trades = [t for t in book["trades"] if t["instrument"] == victim and t["status"] == "closed"]
        assert victim_trades, f"Expected closed FIFO trade for delisted {victim}"
        sell_in = sum(o["notional"] for o in receipt["orders"] if o["instrument"] == victim and o["side"] == "sell")
        assert victim_trades[-1]["exit_notional"] == pytest.approx(
            sell_in + settlements[0]["shares"] * liq_price, rel=1e-6, abs=1e-3
        )
        # Also verify the delisting lot match itself recorded the exact liquidation price (including 0.00)!
        delist_matches = [
            m for m in book["lot_matches"] if m["instrument"] == victim and m.get("exit_type") == "delisting_settlement"
        ]
        assert delist_matches and all(m["exit_price"] == pytest.approx(liq_price, abs=1e-9) for m in delist_matches)

        # 2) performance.analyze succeeds cleanly.
        perf = analyze_performance(receipt)
        assert perf["reconciliation"]["passed"] is True

        # 3) market._periods includes delisting settlement cash flow (not fake -100% when liq_price=1.20!).
        periods = _periods(receipt, victim)
        assert periods
        last_p = periods[-1]
        expected_cash_in = settlements[0]["cash_delta"]
        buy_cost = sum(o["notional"] for o in receipt["orders"] if o["instrument"] == victim and o["side"] == "buy")
        sell_in = sum(o["notional"] for o in receipt["orders"] if o["instrument"] == victim and o["side"] == "sell")
        assert last_p["gross"] == pytest.approx(sell_in + expected_cash_in - buy_cost, rel=1e-6, abs=1e-3)

        # 4) studies.report() outputs full non-None performance (never silently wiped to None!).
        rep = app.studies.report(sid)
        featured_runs = [r for r in rep["runs"] if r.get("performance") is not None]
        assert len(featured_runs) == 1
        assert featured_runs[0]["performance"]["checks"]["reconciliation"] is True


def test_q_delist_01_baostock_per_stock_query_stock_basic_produces_pit_delisted(tmp_path: Path):
    """Q-DELIST-01:
    1) BaoStock.stock_basic(name) calls ONLY per-stock query_stock_basic(code=...), NEVER parameterless;
    2) fetch_market emits real PIT `delisted` + `liquidation_price` attributes & provenance;
    3) akshare and baostock are importable in the active Python environment."""
    import akshare
    import baostock

    assert akshare is not None and baostock is not None

    # 1) Verify BaoStock.stock_basic strictly passes `code=` and caches per stock (never parameterless!)
    called_kwargs: list[dict] = []

    class _FakeRS:
        error_code = "0"
        error_msg = "success"
        fields = ["code", "code_name", "ipoDate", "outDate", "type", "status"]

        def __init__(self, rows):
            self._rows = list(rows)
            self._idx = -1

        def next(self):
            self._idx += 1
            return self._idx < len(self._rows)

        def get_row_data(self):
            return self._rows[self._idx]

    class _FakeBS:
        def query_stock_basic(self, **kwargs):
            if not kwargs.get("code"):
                raise AssertionError("FORBIDDEN parameterless query_stock_basic() call!")
            called_kwargs.append(dict(kwargs))
            if kwargs["code"] == "sh.600001":
                return _FakeRS([["sh.600001", "DelistCo", "2000-01-01", "2024-02-20", "1", "0"]])
            return _FakeRS([["sh.600002", "AliveCo", "2000-01-01", "", "1", "1"]])

    client = BaoStock()
    client.bs = _FakeBS()
    info1 = client.stock_basic("SH600001")
    info1_cached = client.stock_basic("SH600001")
    info2 = client.stock_basic("SH600002")
    assert info1 is not None and info1["outDate"] == "2024-02-20" and info1["status"] == "0"
    assert info1_cached == info1
    assert info2 is not None and info2["outDate"] == ""
    assert called_kwargs == [{"code": "sh.600001"}, {"code": "sh.600002"}]

    # 2) End-to-end fetch_market emits PIT delisted + liquidation_price attributes for delisted stock!
    days = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-01-02", "2024-03-15")]

    class _DelistSource:
        version = "test-delist"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return [d for d in days if start <= d <= end]

        def members(self, index, day):
            return {"SH600001", "SH600002"}

        def stock_basic(self, name):
            if name == "SH600001":
                return {"code": "sh.600001", "code_name": "DelistCo", "ipoDate": "2000-01-01", "outDate": "2024-02-20", "type": "1", "status": "0"}
            return {"code": "sh.600002", "code_name": "AliveCo", "ipoDate": "2000-01-01", "outDate": "", "type": "1", "status": "1"}

        def daily(self, name, start, end):
            rows = []
            for d in self.trade_days(start, end):
                if name == "SH600001" and d >= "2024-02-20":
                    continue
                close = 2.5 if name == "SH600001" else 12.0
                rows.append(
                    {
                        "date": d,
                        "code": name,
                        "open": f"{close:.4f}",
                        "high": f"{close + 0.1:.4f}",
                        "low": f"{close - 0.1:.4f}",
                        "close": f"{close:.4f}",
                        "volume": "1000000",
                        "amount": f"{close * 1e6:.2f}",
                        "turn": "0.5",
                        "tradestatus": "1",
                        "isST": "0",
                    }
                )
            return pd.DataFrame(rows)

        def industries(self):
            return {"SH600001": "J66", "SH600002": "J66"}

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0]]

    def _no_fb(name, start, end):
        return pd.DataFrame()

    frame, src_meta, attrs_df, attrs_meta = fetch_market(
        "2024-01-02", "2024-03-15", index="hs300", client=_DelistSource, fallback=_no_fb
    )
    delist_recs = attrs_df[(attrs_df["instrument"] == "SH600001") & (attrs_df["field"] == "delisted")]
    assert any(bool(v) is True for v in delist_recs["value"].tolist())
    assert attrs_meta["field_provenance"]["delisted"]["pit_eligible"] is True
    app = App(tmp_path / "raqs-delist01", Settings())
    meta = app.datasets.register(frame, src_meta, attributes=attrs_df, attributes_source=attrs_meta)
    assert meta["quality"]["delisting_records"] >= 1


def test_c4_tdd_q07_causal_market_regimes_prefix_invariant():
    """C4-TDD-Q-07: Appending 50 future 10x-volatility bars causes 0 label changes for t < 100 in causal mode;
    non-causal mode is explicitly tagged `causality='non_causal'`."""
    from raqs.performance import market_regime_labels

    rng = np.random.default_rng(20261257)
    base_b = rng.normal(0.0005, 0.01, size=100)
    base_s = base_b + rng.normal(0.0002, 0.005, size=100)
    shock_b = rng.normal(0.0, 0.10, size=50)  # 10x volatility tail!
    shock_s = shock_b * 0.5
    ext_b = np.concatenate([base_b, shock_b])
    ext_s = np.concatenate([base_s, shock_s])

    labels_short = market_regime_labels(base_b, causal=True)
    labels_long = market_regime_labels(ext_b, causal=True)
    assert labels_short["trend"] == labels_long["trend"][: len(labels_short["trend"])]
    assert labels_short["volatility"] == labels_long["volatility"][: len(labels_short["volatility"])]

    spec = PerformanceSpec()
    _, causal_rows = market_regimes(ext_s, ext_b, spec, causal=True)
    _, ex_post_rows = market_regimes(ext_s, ext_b, spec, causal=False)
    assert causal_rows and all(r["causality"] == "causal" for r in causal_rows)
    assert ex_post_rows and all(r["causality"] == "non_causal" for r in ex_post_rows)


def test_c4_tdd_q08_cohorts_evidence_missing_bench_and_absorbing_ruin():
    """C4-TDD-Q-08: bench=None produces None (never fake 0%) for all reference fields;
    doubled-cost wealth clamps at 0.0 (absorbing ruin -1.0, never double-negative flip to positive!)."""
    days = [f"2024-01-{d:02d}" for d in range(2, 22)]
    receipt = {
        "protocol": {"initial_cash": 100.0},
        "daily": [
            # First two days: account drops 60% and cost is 50% -> factor = 0.4 - 0.5 = -0.1 twice!
            # Without max(0.0, ...), (-0.1) * (-0.1) = +0.01 (resurrected from ruin!)
            {"date": days[0], "account": 40.0, "cash": 40.0, "cost": 0.50, "bench": None},
            {"date": days[1], "account": 16.0, "cash": 16.0, "cost": 0.50, "bench": None},
            *[
                {"date": d, "account": 16.0, "cash": 8.0, "cost": 0.0, "bench": None}
                for d in days[2:]
            ],
        ],
    }
    ev = cohort_evidence(receipt)
    assert ev["ahead_of_universe"] is None
    assert ev["relative_wealth_return"] is None
    assert ev["relative_wealth_interval"] is None
    assert all(y["universe_return"] is None for y in ev["years"])
    assert ev["cash_until"]["universe_return"] is None
    assert ev["net_return_double_costs"] == pytest.approx(-1.0, abs=1e-12)


def test_c4_tdd_q09_cohort_trial_ledger_corrupt_runs_and_explicit_pit_provenance(tmp_path: Path):
    """C4-TDD-Q-09:
    1) cohorts.compare incorporates max(cohort_trials, trial_ledger.total_raw) & untruncated family Sharpes;
    2) studies.trial_ledger raises explicit Refusal on corrupt legacy `runs` rows instead of silently swallowing;
    3) Explicit structured field_provenance strictly overrides free-text limitations sniffing."""
    app = App(tmp_path / "raqs-q09", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261259, assets=6, days=80)

    # 3) Explicit structured field_provenance overrides unrelated free-text "not point-in-time" in limitations!
    prov = dict(attrs_source.get("field_provenance") or {})
    prov["industry"] = {"pit_grade": "pit_verified", "pit_eligible": True, "source": "historical_sw_pit"}
    meta = app.datasets.register(
        frame,
        {
            **source,
            "kind": "public",
            "limitations": ["Corporate action adjustment factors are not point-in-time"],
        },
        attributes=attrs,
        attributes_source={**attrs_source, "kind": "public", "field_provenance": prov},
    )
    st_ind = field_pit_status(app.datasets.metadata(meta["id"]), "industry")
    assert st_ind["pit_eligible"] is True and st_ind["pit_grade"] == "pit_verified"

    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[20],
        search_end=dates[55],
        accept_start=dates[56],
        accept_end=dates[-1],
        train_end=dates[19],
    )
    req = TaskRequest(objective="Cohort ledger test", dataset=meta["id"], protocol=protocol, auto_fields=[])

    # Create two nominated studies + one extra abandoned study on the SAME exposure family!
    members = []
    for idx, expr in enumerate(("$close/Ref($close,5)-1", "Ref($close,5)/$close-1")):
        sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
        app.studies.begin(sid, {"engine": "test"})
        cand = Candidate(name=f"Nom-{idx}", expression=expr, top_k=2, rebalance_every=5)
        r = app.engine.run(sid, meta["id"], protocol, cand, split="search")
        app.studies.finish(sid, "Done.", [r["artifact_id"]], [], r["run_id"])
        members.append({"study_id": sid, "run_id": r["run_id"]})

    # Abandoned study adds 3 extra search trials to trial_ledger on the same data family!
    ab_sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(ab_sid, {"engine": "test"})
    for j in range(3):
        app.store.record_trial(
            family_id=app.datasets.exposure_family_id(meta["id"]),
            dataset=meta["id"],
            study_id=ab_sid,
            run_id=None,
            campaign_id=None,
            hypothesis_id=None,
            canonical_candidate_digest=f"abandoned-cand-{j}",
            canonical_expression=f"$close/Ref($close,{j+2})-1",
            purpose="backtest",
            consumed_split="search",
            outcome_status="abandoned",
        )

    cmp = compare_cohort(app.store, members)
    assert cmp["trials"] >= 5, f"Expected abandoned family trials included (>=5), got {cmp['trials']}"
    assert cmp["diagnostics"]["dsr"]["trials_raw"] >= 5

    # 2) Corrupt legacy `runs` row MUST raise Refusal instead of being silently swallowed!
    app.store.db.execute(
        "INSERT INTO runs(id, task_id, dataset, split, purpose, candidate, protocol, status, artifact_id, created, look) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        ("run-corrupt-q09", ab_sid, meta["id"], "search", "backtest", "{NOT_VALID_JSON", "{}", "completed", "art-missing", time.time(), "search"),
    )
    app.store.db.commit()
    with pytest.raises(Refusal, match="corrupt_run_record"):
        app.studies.trial_ledger(study_id=ab_sid)


def test_c4_tdd_q10_tracking_aba_reactivation_latest_cutoff_and_adopted_timestamp(tmp_path: Path):
    """C4-TDD-Q-10: In A -> B -> A strategy reactivation (v1 adopted at Day 1 via P1, v2 via P2,
    v1 re-adopted at Day 20 via P3 with a later test window), tracking.basis() returns P3,
    cutoff() reflects P3's later window, and status()['adopted'] equals Day 20's asset_activations timestamp."""
    app = App(tmp_path / "raqs-q10", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261260, assets=6, days=90)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]

    def _make_run(search_end_idx: int, expr: str, name: str):
        proto = Protocol(
            search_start=dates[20],
            search_end=dates[search_end_idx],
            accept_start=dates[search_end_idx + 1],
            accept_end=dates[search_end_idx + 10],
            train_end=dates[19],
        )
        req = TaskRequest(objective=f"Track {name}", dataset=meta["id"], protocol=proto, auto_fields=[])
        sid = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
        app.studies.begin(sid, {"engine": "test"})
        cand = Candidate(name=name, expression=expr, top_k=2, rebalance_every=5)
        r = app.engine.run(sid, meta["id"], proto, cand, split="search")
        return sid, r, cand

    s1, r1, c1 = _make_run(45, "$close/Ref($close,5)-1", "StratV1")
    s2, r2, c2 = _make_run(55, "Ref($close,5)/$close-1", "StratV2")
    s3, r3, c3 = _make_run(70, "$close/Ref($close,5)-1", "StratV1")  # Identical content to v1, later search_end!

    asset_v1 = AssetContent(kind="strategy", name="StratV1", scope="global", content=c1.model_dump(mode="json"))
    asset_v2 = AssetContent(kind="strategy", name="StratV2", scope="global", content=c2.model_dump(mode="json"))

    sid_asset = "strategy-q10-aba"
    # Day 1: adopt v1 (P1)
    p1 = app.assets.propose(s1, sid_asset, asset_v1, [r1["artifact_id"]], "Adopt v1 initial", parent_version=None)
    rev1 = app.assets.record_review(p1["proposal_id"], "reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
    d1 = app.assets.decide(p1["proposal_id"], rev1, approve=True)
    time.sleep(0.02)

    # Day 10: adopt v2 (P2)
    p2 = app.assets.propose(s2, sid_asset, asset_v2, [r2["artifact_id"]], "Adopt v2", parent_version=d1["version"])
    rev2 = app.assets.record_review(p2["proposal_id"], "reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
    d2 = app.assets.decide(p2["proposal_id"], rev2, approve=True)
    time.sleep(0.02)

    # Day 20: re-adopt v1 (P3) with later study s3 (search_end = dates[70]!)
    p3 = app.assets.propose(s3, sid_asset, asset_v1, [r3["artifact_id"]], "Re-adopt v1 after later evidence", parent_version=d2["version"])
    rev3 = app.assets.record_review(p3["proposal_id"], "reviewer", [{"aspect": "evidence", "verdict": "matches"}], True)
    d3 = app.assets.decide(p3["proposal_id"], rev3, approve=True)
    assert d3["version"] == d1["version"]
    assert d3["activated_at"] > d1["activated_at"]

    basis = app.tracking.basis(sid_asset)
    assert basis["proposal"]["id"] == p3["proposal_id"], f"Expected P3 ({p3['proposal_id']}), got {basis['proposal']['id']}"
    cutoff = app.tracking.cutoff(sid_asset, basis)
    assert cutoff["date"] == dates[70], f"Expected latest cutoff {dates[70]}, got {cutoff['date']}"
    status = app.tracking.status(sid_asset)
    assert status["adopted"] == pytest.approx(d3["activated_at"], abs=1e-6)
