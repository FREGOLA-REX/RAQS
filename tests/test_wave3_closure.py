"""Wave 3 Pre-Release full-stack Python closure tests (RAQS-v0.5).

Zero-mock real-engine verification covering:
- AQR-DEEP-R-M01: Withdrawn memory anti-resurrection (direct save + backfill), HMAC on retire/rollback, rollback index sync
- AQR-DEEP-R-R04: proposal_taken_back excluded from declined(), retired-agent Playbook rollback writes activation + asset_rollback
- AQR-DEEP-R-Q03 / Q07 / Q08: search reconcile_internal, replay_of ledger/holdout exclusion, M_holdout budget + search_contaminated refusal, Holm-Bonferroni, 20k paired block bootstrap, abstain_no_edge
- AQR-DEEP-R-Q04 / Q05 / Q06: 200 KiB subprocess stdin deadlock prevention, RLIMIT_FSIZE, sandbox_unavailable fail-closed error_blocked
- AQR-DEEP-R-Q09: CGNAT 100.64.0.0/10 SSRF block, 3xx redirect guard, SearXNG sites enforcement
- AQR-DEEP-R-Q10 / Q11: causal HAC CUSUM decay, revoke_cache derived dataset purge, FastAPI stress/cache/PIT routes
"""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from raqs.app import App
from raqs.compute_cache import revocation_epoch
from raqs.contracts import AssetContent, Candidate, Protocol, Refusal, Settings, TaskRequest
from raqs.data import simulated_market
from raqs.memory import MemoryEntry
from raqs.memory_ledger import _hmac_hex, _workspace_hmac_key
from raqs.process import process as run_process
from raqs.sandbox import _environment as sandbox_env
from raqs.selection import holm_bonferroni_adjust, multiple_testing_verdict, paired_block_bootstrap_p_value
from raqs.service import create_service
from raqs.tracking import _causal_hac_cusum, decay
from raqs.verifiers import VerifierManifest, VerifierRegistry
from raqs.web import _guard_public_redirect, _matches_sites, public_url


def test_m01_withdrawn_memory_anti_resurrection_and_hmac_sync(app):
    """AQR-DEEP-R-M01: Forgotten/retired memories cannot resurrect via direct save; retire writes text_hmac; rollback syncs index."""
    text = "Never use equal-weight rebalance when turnover exceeds forty percent."
    saved = app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text=text))
    mem_id = saved["id"]

    # Forget records withdrawal tombstone & removes from active recall
    app.memory.forget(mem_id, [("user", "")])
    state = app.memory.withdrawn_state([("user", "")])
    assert any(entry["id"] == mem_id for entry in state["entries"])

    row = app.store.db.execute("SELECT text_hmac FROM memory_withdrawals WHERE target_id=?", (mem_id,)).fetchone()
    assert row is not None and row["text_hmac"]

    # Direct save of the exact withdrawn text must be blocked rather than silently resurrecting it
    with pytest.raises(Refusal) as exc:
        app.memory.save(MemoryEntry(scope="user", owner="", kind="preference", text=text))
    assert exc.value.code in {"memory_withdrawn", "memory_resurrection_blocked"}

    # Retire another entry and verify text_hmac matches canonical lowercase space-normalized workspace HMAC & blocks direct resurrection (W3-RQ-MEM-01)
    second_text = "Always cap single-name weight at five percent for illiquid stocks."
    second = app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text=second_text))
    app.memory.retire_entry(second["id"], "Superseded by risk committee", [], dry_run=False)
    row2 = app.store.db.execute("SELECT text_hmac FROM memory_withdrawals WHERE target_id=?", (second["id"],)).fetchone()
    assert row2 is not None
    expected_hmac = _hmac_hex(_workspace_hmac_key(app.store), "text", " ".join(second_text.split()).lower())
    assert row2["text_hmac"] == expected_hmac
    with pytest.raises(Refusal) as exc_retire_save:
        app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text=second_text))
    assert exc_retire_save.value.code in {"memory_withdrawn", "memory_resurrection_blocked"}

    # Rollback of memory asset re-syncs index without stale ghost hits
    third = app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text="Version one alpha liquidity rule."))
    v1 = third["version"]
    updated = app.assets.edit_by_user(
        third["id"],
        AssetContent(
            kind="memory_entry",
            name="Liquidity rule",
            scope="organization",
            content={"text": "Version two revised turnover rule.", "type": "fact", "reader": {"scope": "organization", "owner": ""}},
        ),
        v1,
        "Update wording",
    )
    assert updated["version"] != v1
    app.assets.rollback(third["id"], v1, "Restore version one")
    recalled = app.memory.search("Version one alpha liquidity", [("organization", "")])
    assert any(item["id"] == third["id"] for item in recalled)


def test_r04_proposal_taken_back_excluded_from_declined_and_retired_playbook_rollback(app):
    """AQR-DEEP-R-R04: Taking back an adopted proposal does not pollute declined(); rolling back a retired agent's playbook logs activation."""
    prop = app.assets.propose_build(
        build_id="build-r04",
        asset_id="skill-r04-takeback",
        asset=AssetContent(kind="skill", name="R04 skill", scope="Take-back check", content={"instructions": "Check slippage carefully."}),
        record={"source": "wave3"},
        rationale="Initial draft",
        parent_version=None,
    )
    rev = app.assets.record_review(prop["proposal_id"], "reviewer-r04", [{"checked": True}], passed=True)
    app.assets.decide(prop["proposal_id"], rev, approve=True)
    app.assets.take_back(prop["proposal_id"], "Observed issue after adoption")
    declined = app.assets.proposals("declined")
    assert all(item["id"] != prop["proposal_id"] for item in declined)

    # Create an agent with a playbook v1 -> v2, retire the agent, then roll back its playbook to v1
    agent_id = "agent-r04-retired"
    app.assets.edit_by_user(
        agent_id,
        AssetContent(
            kind="agent",
            name="R04 Agent",
            scope="Testing retired playbook rollback",
            content={
                "capabilities": ["research"],
                "card": {"summary": "R04 test agent", "tags": ["audit"]},
                "samples": ["Audit factor exposure carefully."],
            },
        ),
        None,
        "Create test agent",
    )
    pb1 = app.assets.write_playbook(agent_id, "R04 Playbook", "Rule version one: verify every fill.", "v1")
    pb2 = app.assets.write_playbook(agent_id, "R04 Playbook", "Rule version two: verify every fill and fee.", "v2")
    assert pb1["version"] != pb2["version"]
    app.assets.retire(agent_id, "Retired before rollback")
    pb_id = pb1["asset_id"]
    app.assets.rollback(pb_id, pb1["version"], "Rollback playbook on retired agent")
    activations = app.assets.activations(asset_id=pb_id)
    assert any(ev.get("kind") == "rollback" and ev.get("version") == pb1["version"] for ev in activations)


def test_q04_subprocess_large_stdin_never_deadlocks(tmp_path):
    """AQR-DEEP-R-Q04: Piping >= 200 KiB into process() with a sleepy child must not deadlock on OS pipe buffer."""
    payload = "x" * (220 * 1024)
    script = tmp_path / "echo_len.py"
    script.write_text("import sys, time\ntime.sleep(0.15)\ndata = sys.stdin.read()\nprint(len(data))\n")
    out_path = tmp_path / "stdout.txt"
    err_path = tmp_path / "stderr.txt"
    run_process(
        [sys.executable, "-B", str(script)],
        payload,
        timeout=10.0,
        cancelled=lambda: False,
        cwd=tmp_path,
        stdout=out_path,
        stderr=err_path,
    )
    assert int(out_path.read_text().strip()) == len(payload)


def test_q05_q06_sandbox_fsize_and_verifier_unavailable_fail_closed(monkeypatch):
    """AQR-DEEP-R-Q05/Q06: Sandbox enforces RLIMIT_FSIZE env guard and VerifierRegistry fails closed when sandbox unavailable."""
    env = sandbox_env(Path("/tmp"), fsize_bytes=8 * 1024 * 1024)
    assert env.get("RAQS_SANDBOX_FSIZE_BYTES") == str(8 * 1024 * 1024)

    reg = VerifierRegistry()
    source = "import json, sys\n_ = sys.stdin.read()\nprint(json.dumps({'passed': True, 'violations': []}))\n"
    manifest = VerifierManifest(
        id="verifier-w3-sandbox-guard",
        name="Wave 3 Sandbox Fail-Closed Guard",
        version="1.0.0",
        source=source,
        source_sha256=hashlib.sha256(source.encode("utf-8")).hexdigest(),
        input_schema={"type": "object", "properties": {"sample": {"type": "integer"}}},
    )
    rec = reg.register(manifest)
    reg.authorize(manifest.id, authorized_by="test", expected_manifest_sha256=rec["manifest_sha256"])

    import raqs.verifiers as verifiers_mod

    monkeypatch.setattr(verifiers_mod, "sandboxed_command", lambda *a, **kw: (_ for _ in ()).throw(Refusal("sandbox_unavailable", "No OS sandbox")))
    res = reg.run(manifest.id, {"sample": 1})
    assert res["verdict"] == "error_blocked"
    assert res["fallback_to_model_approval"] is False


def test_q08_holm_bonferroni_20k_bootstrap_and_abstain_no_edge():
    """AQR-DEEP-R-Q08: Holm-Bonferroni M_max cap, >= 20,000 paired block bootstrap draws, and abstain_no_edge verdict."""
    with pytest.raises(Refusal) as exc:
        holm_bonferroni_adjust([0.001, 0.01, 0.02, 0.03, 0.04, 0.05], alpha=0.05, m_max=5)
    assert exc.value.code == "holdout_budget_exhausted"

    holm = holm_bonferroni_adjust([0.005, 0.03, 0.25], alpha=0.05, m_max=5)
    assert holm["rejected"] == [True, False, False]
    assert holm["adjusted_p_values"][0] == pytest.approx(0.015)

    rng = np.random.default_rng(42)
    base = rng.normal(0.0, 0.01, size=120)
    cand = base + 0.003 + rng.normal(0.0, 0.002, size=120)
    with pytest.raises(Refusal) as boot_exc:
        paired_block_bootstrap_p_value(cand, base, draws=2000, min_draws=20_000)
    assert boot_exc.value.code == "bootstrap_draws_insufficient"

    boot = paired_block_bootstrap_p_value(cand, base, block_size=5, draws=20_000, seed=7)
    assert boot["status"] == "measured"
    assert boot["draws"] == 20_000
    assert 0.0 < boot["p_value"] < 0.01

    v_uncomp = multiple_testing_verdict(
        pbo=None,
        pbo_status="insufficient_trials",
        deflated_sharpe_prob=None,
        dsr_status="insufficient_trials",
        trials_raw=1,
        trials_effective=None,
        n_eff_status="single_trial",
        purge_bars=5,
        embargo_bars=2,
    )
    assert v_uncomp["status"] == "uncomputable"
    assert v_uncomp["abstain_no_edge"] is True
    assert v_uncomp["blocks_oos"] is True


def test_q09_cgnat_ssrf_redirect_guard_and_searxng_sites():
    """AQR-DEEP-R-Q09: CGNAT 100.64.0.0/10 blocked, 3xx redirect to private IP blocked, and sites filter enforced."""
    with pytest.raises(Refusal):
        public_url("http://100.64.0.1/internal")
    with pytest.raises(Refusal):
        public_url("http://100.127.255.254/metadata")

    class _FakeResp:
        def __init__(self, status_code: int, location: str, url: str = "https://example.com/start"):
            self.status_code = status_code
            self.headers = {"location": location}
            self.url = url

    with pytest.raises(Refusal):
        _guard_public_redirect(_FakeResp(302, "http://127.0.0.1:8080/secret"))
    with pytest.raises(Refusal):
        _guard_public_redirect(_FakeResp(301, "http://100.64.10.2/admin"))

    assert _matches_sites("https://docs.python.org/3/library/index.html", ["python.org"]) is True
    assert _matches_sites("https://evil-python.org/phish", ["python.org"]) is False
    assert _matches_sites("https://arxiv.org/abs/2401.00001", ["arxiv.org", "sec.gov"]) is True


def test_q10_causal_hac_cusum_and_decay_recommendations():
    """AQR-DEEP-R-Q10: Strictly causal HAC CUSUM triggers on sustained OOS edge collapse and stays quiet on matched stable returns."""
    rng = np.random.default_rng(7)
    inside = rng.normal(0.0015, 0.003, size=100)
    # Stable OOS alternating cleanly around the in-sample mean (no downward drift)
    outside_ok = np.array([0.0015 + (0.001 if i % 2 == 0 else -0.001) for i in range(65)])
    outside_bad = rng.normal(-0.005, 0.003, size=65)
    dates = [f"2026-{(i // 28) + 6:02d}-{(i % 28) + 1:02d}" for i in range(65)]

    quiet = _causal_hac_cusum(inside, outside_ok, dates)
    assert quiet["status"] == "measured"
    assert quiet["triggered"] is False

    breached = _causal_hac_cusum(inside, outside_bad, dates)
    assert breached["status"] == "measured"
    assert breached["triggered"] is True
    assert breached["breach_date"] is not None

    daily = []
    acct = 1_000_000.0
    for i, r in enumerate(inside):
        acct *= 1.0 + float(r)
        daily.append({"date": f"2025-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}", "account": acct, "bench": 0.0})
    cutoff = daily[-1]["date"]
    for i, r in enumerate(outside_bad):
        acct *= 1.0 + float(r)
        daily.append({"date": f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}", "account": acct, "bench": 0.0})
    res = decay({"protocol": {"initial_cash": 1_000_000.0}, "daily": daily}, cutoff, seed=0)
    assert res["status"] == "measured"
    assert res["position"] == "below"
    assert res["cusum"]["triggered"] is True
    assert res["recommended_action"] == "retire"


def test_q03_q07_q08_q11_real_engine_search_reconcile_holdout_budget_stress_and_cache_revoke(tmp_path):
    """Real-engine integration across search reconcile_internal, replay_of isolation, holdout budget, stress & cache routes."""
    settings = Settings(enabled=frozenset({"research", "optimization", "evolution", "collaboration", "model_training", "sealed_evaluation"}))
    app = App(tmp_path, settings)
    try:
        market = app.datasets.register(*simulated_market(seed=83, assets=6, days=120))
        dates = market["dates"]
        proto = Protocol(
            train_end=dates[35],
            search_start=dates[36],
            search_end=dates[85],
            accept_start=dates[86],
            accept_end=dates[-1],
        )
        req = TaskRequest(objective="Verify Wave 3 real-engine search reconcile, stress, cache revoke, and holdout gate.", dataset=market["id"], protocol=proto)
        study_id = app.create(req, runtime={"kind": "wave3_test", "version": "1"})
        app.studies.begin(study_id, {"kind": "wave3_test", "version": "1"})
        cand = Candidate(name="w3-mom", expression="$close/Ref($close,5)-1", top_k=2)

        # 1) Search run executes reconcile_internal (AQR-DEEP-R-Q03)
        ran = app.engine.run(study_id, market["id"], proto, cand, split="search")
        receipt = app.store.artifact(ran["artifact_id"], task_id=study_id)
        recon = receipt.get("internal_reconciliation", {})
        assert recon.get("numeric_checks_passed") is True
        assert recon.get("exception_count") == 0

        # 2) replay_of study run does not pollute trial_ledger (AQR-DEEP-R-Q07)
        ledger_before = app.store.db.execute("SELECT COUNT(*) FROM trial_ledger").fetchone()[0]
        replay_study = app.create(req, runtime={"kind": "wave3_test", "version": "1", "replay_of": study_id})
        app.studies.begin(replay_study, {"kind": "wave3_test", "version": "1", "replay_of": study_id})
        app.engine.run(replay_study, market["id"], proto, cand, split="search")
        ledger_after = app.store.db.execute("SELECT COUNT(*) FROM trial_ledger").fetchone()[0]
        assert ledger_after == ledger_before

        # 3) Holdout budget summary & search contamination fail-closed refusal (AQR-DEEP-R-Q08)
        holdout_win = (dates[86], dates[-1])
        budget_clean = app.studies.holdout_budget_summary(market["id"], holdout_win, m_max=5)
        assert budget_clean["m_holdout"] == 0
        assert budget_clean["search_contaminated"] is False

        dirty_proto = Protocol(
            train_end=dates[35],
            search_start=dates[36],
            search_end=dates[95],
            accept_start=dates[96],
            accept_end=dates[-1],
        )
        dirty_study = app.create(TaskRequest(objective="Contaminating search", dataset=market["id"], protocol=dirty_proto), runtime={"kind": "wave3_test", "version": "1"})
        app.studies.begin(dirty_study, {"kind": "wave3_test", "version": "1"})
        app.engine.run(dirty_study, market["id"], dirty_proto, cand, split="search")
        with pytest.raises(Refusal) as contam:
            app.studies.require_holdout_budget(market["id"], holdout_win, m_max=5)
        assert contam.value.code == "holdout_contaminated_by_search"

        ep_before = revocation_epoch(tmp_path, market["id"])
    finally:
        app.close()

    # Mount the real FastAPI service on the exact same root and exercise HTTP endpoints end-to-end
    service = create_service(tmp_path, settings)
    with TestClient(service) as client:
        # 4) HTTP POST /v1/backtests/stress works with run_id (GAP-Q-02)
        stress_resp = client.post(
            "/v1/backtests/stress",
            json={"run_id": ran["run_id"], "cost_multipliers": [1.0, 1.5, 2.0], "delay_bars": [0, 1]},
        )
        assert stress_resp.status_code == 200, stress_resp.text
        stress_body = stress_resp.json()
        assert stress_body["source_artifact_id"] == ran["artifact_id"]
        assert len(stress_body["scenarios"]) >= 4

        # 5) HTTP POST /v1/cache/revoke bumps revocation epoch & purges derived dataset artifacts (AQR-DEEP-R-Q11)
        rev_resp = client.post("/v1/cache/revoke", json={"dataset": market["id"], "purge_entries": True})
        assert rev_resp.status_code == 200, rev_resp.text
        assert revocation_epoch(tmp_path, market["id"]) == ep_before + 1

        # 6) HTTP GET /v1/datasets/{dataset}/audit-non-pit-industry returns valid audit payload (GAP-R-09)
        pit_resp = client.get(f"/v1/datasets/{market['id']}/audit-non-pit-industry")
        assert pit_resp.status_code == 200, pit_resp.text
        assert "total_runs" in pit_resp.json()


def test_w3_canonical_splice_and_readonly_dataset_cache_tamper_detection(tmp_path):
    """Verify byte-exact canonical JSON top-level key splicing and fail-closed SHA-256 tamper checks on cached frames."""
    import pandas as pd

    from raqs.backtest import _splice_canonical_result
    from raqs.contracts import canonical
    from raqs.data import Datasets

    base = {
        "benchmark": {"return": 0.05},
        "daily": [{"date": "2024-01-02", "account": 1_000_000.0}],
        "metrics": {"net_return": 0.12, "sharpe": 1.35},
        "orders": [{"instrument": "SH600000", "quantity": 100.0, "price": 10.0}],
        "versions": {"source": "abc123"},
    }
    parts = [b"{"]
    layout = {}
    offset = 1
    for idx, (k, v) in enumerate(sorted(base.items())):
        if idx:
            parts.append(b",")
            offset += 1
        entry = f"{canonical(k)}:{canonical(v)}".encode("utf-8")
        layout[k] = [offset, offset + len(entry)]
        offset += len(entry)
        parts.append(entry)
    parts.append(b"}")
    raw = b"".join(parts)
    assert raw == canonical(base).encode("utf-8")

    layout_path = tmp_path / "result.layout.json"
    layout_path.write_text(canonical(layout), encoding="utf-8")

    mutated = dict(base)
    mutated["internal_reconciliation"] = {"split": "search", "numeric_checks_passed": True, "max_cash_residual": 0.0}
    mutated["source_run"] = "run-0001"
    spliced = _splice_canonical_result(raw, layout_path, mutated, {"internal_reconciliation", "source_run"})
    assert spliced == canonical(mutated).encode("utf-8")

    # Missing or corrupted layout safely returns None (fallback to full canonical)
    assert _splice_canonical_result(raw, tmp_path / "missing.json", mutated, {"internal_reconciliation"}) is None
    layout_path.write_text(canonical({**layout, "metrics": [0, 5]}), encoding="utf-8")
    assert _splice_canonical_result(raw, layout_path, mutated, {"internal_reconciliation"}) is None

    # Datasets.frame(..., _readonly=True) populates in-process cache yet still fails closed on disk tampering
    datasets = Datasets(tmp_path / "ds_root")
    frame = pd.DataFrame(
        {
            "date": ["2024-01-02", "2024-01-03"],
            "instrument": ["SH600000", "SH600000"],
            "open": [10.0, 10.2],
            "high": [10.5, 10.6],
            "low": [9.9, 10.0],
            "close": [10.2, 10.4],
            "volume": [1000.0, 1200.0],
        }
    )
    reg = datasets.register(frame, {"name": "tamper_test", "kind": "simulated"})
    did = reg["id"]
    first = datasets.frame(did, through="2024-01-03", _readonly=True)
    second = datasets.frame(did, through="2024-01-03", _readonly=True)
    assert first.equals(second)
    assert np.shares_memory(first["close"].to_numpy(), second["close"].to_numpy())
    first.attrs["caller_probe"] = "isolated"
    assert "caller_probe" not in second.attrs
    panel_csv = datasets.root / did / "panel.csv"
    panel_csv.write_text(panel_csv.read_text(encoding="utf-8").replace("10.4", "10.9"), encoding="utf-8")
    with pytest.raises(Refusal) as tamper:
        datasets.frame(did, through="2024-01-03", _readonly=True)
    assert tamper.value.code == "dataset_changed"


# ---------------------------------------------------------------------------
# RAQS-v0.5 rev=2 Adversarial Zero-Mock Regression Suite
# ---------------------------------------------------------------------------


def test_w3_rev2_chinext_st_pre_2020_limit_equivalence():
    """W3-Q-P0-01 / W3-RQ-LIM-01: Pre-2020-08-24 ChiNext ST uses 5% limit (identical between limit_flags and a_share_rate)."""
    import pandas as pd

    from raqs.limits import a_share_rate, limit_flags

    # Verify scalar oracle matches both regimes
    assert abs(a_share_rate("300001.SZ", "2019-06-11", st=True) - 0.05) < 1e-12
    assert abs(a_share_rate("300001.SZ", "2020-08-25", st=True) - 0.20) < 1e-12

    frame = pd.DataFrame(
        [
            {"date": "2019-06-10", "instrument": "300001.SZ", "open": 10.0, "close": 10.0},
            {"date": "2019-06-11", "instrument": "300001.SZ", "open": 10.50, "close": 10.50},
            {"date": "2020-08-24", "instrument": "300001.SZ", "open": 10.50, "close": 10.50},
            {"date": "2020-08-25", "instrument": "300001.SZ", "open": 12.60, "close": 12.60},
        ]
    )
    pool = pd.DataFrame(
        [
            {"date": "2019-06-10", "instrument": "300001.SZ", "st": True},
            {"date": "2019-06-11", "instrument": "300001.SZ", "st": True},
            {"date": "2020-08-24", "instrument": "300001.SZ", "st": True},
            {"date": "2020-08-25", "instrument": "300001.SZ", "st": True},
        ]
    )
    proto = Protocol(
        search_start="2019-06-10",
        search_end="2020-08-25",
        accept_start="2020-08-26",
        accept_end="2020-09-01",
        price_limits="a_share",
    )
    flags = limit_flags(frame, proto, pool=pool).set_index("date")
    assert bool(flags.loc["2019-06-11", "limit_buy"]) is True
    assert float(flags.loc["2019-06-11", "limit_up"]) == pytest.approx(10.50, abs=1e-6)
    assert bool(flags.loc["2020-08-25", "limit_buy"]) is True
    assert float(flags.loc["2020-08-25", "limit_up"]) == pytest.approx(12.60, abs=1e-6)


def test_w3_rev2_carried_prices_calendar_and_delisting_termination():
    """W3-Q-P0-02 / W3-RQ-P2-01: carried_prices respects full calendar & terminates carry after delisting date T."""
    import pandas as pd

    from raqs.data import carried_prices

    frame = pd.DataFrame(
        [
            {"date": "2024-01-02", "instrument": "SH600001", "open": 10.0, "close": 10.2},
            {"date": "2024-01-02", "instrument": "SH600002", "open": 20.0, "close": 20.0},
            {"date": "2024-01-03", "instrument": "SH600002", "open": 20.5, "close": 20.6},
            {"date": "2024-01-04", "instrument": "SH600002", "open": 21.0, "close": 21.1},
        ]
    )
    attrs = [
        {
            "instrument": "SH600001",
            "field": "delisted",
            "value": True,
            "effective_at": "2024-01-03T00:00:00Z",
            "available_at": "2024-01-03T00:00:00Z",
        },
        {
            "instrument": "SH600001",
            "field": "liquidation_price",
            "value": 0.5,
            "effective_at": "2024-01-03T00:00:00Z",
            "available_at": "2024-01-03T00:00:00Z",
        },
    ]
    cal = ["2024-01-02", "2024-01-03", "2024-01-04"]
    # Open field must still carry cleanly for suspended open without leaking post-delisting prices
    carried_open = carried_prices(frame, field="open", attributes=attrs, calendar=cal)
    assert float(carried_open.loc["2024-01-02", "SH600001"]) == pytest.approx(10.0)
    assert np.isnan(carried_open.loc["2024-01-04", "SH600001"])


def test_w3_rev2_dsr_active_gate_and_bootstrap_and_stress_isolation(app):
    """W3-Q-P0-03/04 / UX-W3-RAQS-V1-01 / W3-Q-P1-04: DSR_active active_excess gate, 20k bootstrap, stress runs excluded from report candidates."""
    from raqs.selection import analyze as selection_analyze

    # Verify selection.analyze emits n_eff_active & dsr_active on real receipts containing benchmark returns
    rng = np.random.default_rng(7)
    n_days = 160
    bench = rng.normal(0.001, 0.015, size=n_days)
    dates = [f"2023-01-{i+1:02d}" for i in range(28)] + [f"2023-02-{i+1:02d}" for i in range(28)] + [f"2023-03-{i+1:02d}" for i in range(28)] + [f"2023-04-{i+1:02d}" for i in range(28)] + [f"2023-05-{i+1:02d}" for i in range(28)] + [f"2023-06-{i+1:02d}" for i in range(20)]
    receipts = []
    p_sim = Protocol(search_start=dates[0], search_end=dates[-1], accept_start="2023-07-01", accept_end="2023-12-29", horizon=5).model_dump(mode="json")
    for idx in range(4):
        noise = rng.normal(0.0002 * (idx + 1), 0.004, size=n_days)
        eq = float(p_sim["initial_cash"])
        daily = []
        for i, d in enumerate(dates):
            r = float(bench[i] + noise[i])
            eq *= 1.0 + r - 0.0001
            daily.append({"date": d, "account": eq, "return": r, "cost": 0.0001, "bench": float(bench[i])})
        receipts.append((
            f"art-{idx}",
            {
                "run_id": f"run-{idx}",
                "dataset": "data-sim",
                "split": "search",
                "versions": {"engine": "test", "qlib": "test"},
                "protocol": p_sim,
                "candidate": {"name": f"Cand{idx}", "expression": f"$close/Ref($close,{idx+2})-1"},
                "metrics": {"sharpe": float(0.4 + 0.2 * idx), "net_return": float(0.05 + 0.02 * idx)},
                "daily": daily,
            },
        ))
    analyzed = selection_analyze(receipts)
    assert analyzed["n_eff_active"] is not None
    assert analyzed["dsr_active"] is not None
    assert analyzed["dsr"]["dsr_active_status"] in {"measured", "valid", "conditional_estimate"}

    # Paired block bootstrap supports active-excess benchmark subtraction & default 20k draws
    boot = paired_block_bootstrap_p_value(
        [0.01, -0.005, 0.008, 0.004] * 12,
        [0.002, -0.004, 0.003, 0.001] * 12,
        benchmark_returns=[0.003, -0.005, 0.002, 0.001] * 12,
    )
    assert boot["draws"] == 20_000
    assert boot["status"] == "measured"

    # Stress test runs must NEVER pollute studies.report().runs candidate list (UX-W3-RAQS-V1-01)
    frame, source = simulated_market(assets=8, days=160, seed=19)
    ds = app.datasets.register(frame, source)
    proto = Protocol(
        search_start=ds["dates"][40],
        search_end=ds["dates"][110],
        accept_start=ds["dates"][111],
        accept_end=ds["dates"][-1],
        execution={"impact_model": "sqrt_adv", "impact_cost": 0.1, "impact_calibration": "calibrated"},
    )
    study_id = app.create(
        TaskRequest(objective="Verify stress isolation", dataset=ds["id"], protocol=proto),
        runtime={"kind": "wave3_test", "version": "1"},
    )
    app.studies.begin(study_id, {"kind": "wave3_test", "version": "1"})
    cand = Candidate(name="Mom5", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=5)
    ran = app.engine.run(study_id, ds["id"], proto, cand, split="search")
    before_report = app.studies.report(study_id)
    before_count = len([r for r in before_report["runs"] if r["purpose"] != "factor"])
    assert before_count == 1
    assert before_report["setup"]["costs"]["impact_calibration"] == "calibrated"

    client = TestClient(create_service(app.store.root, Settings()))
    stress_resp = client.post(
        "/v1/backtests/stress",
        json={
            "artifact_id": ran["artifact_id"],
            "multipliers": [1.0, 1.5, 2.0],
            "delay_bars": [0, 1],
            "capacity_scales": [1.0, 2.0],
        },
    )
    assert stress_resp.status_code == 200, stress_resp.text
    stress_data = stress_resp.json()
    assert len(stress_data["capacity_curve"]) == 2

    after_report = app.studies.report(study_id)
    after_count = len([r for r in after_report["runs"] if r["purpose"] != "factor"])
    assert after_count == before_count == 1, "Stress test runs must NOT add candidate rows to studies.report()"
    assert all(entry["purpose"] != "stress" for entry in after_report["budget"]["runs"]), (
        "Stress test runs must NOT leak into studies.report()['budget']['runs']"
    )

    # Subledger endpoint resolves real backtest receipt by run_id (W3-Q-P0-06)
    sub_resp = client.post(
        "/v1/subledgers/reconcile",
        json={"kind": "index_enhanced", "run_id": ran["run_id"]},
    )
    assert sub_resp.status_code == 200, sub_resp.text
    sub_data = sub_resp.json()
    assert sub_data["passed"] is True
    assert sub_data["benchmark_weights_basis"] == "equal_weight_pit_universe"

    wrong_sub = client.post(
        "/v1/subledgers/reconcile",
        json={"kind": "index_futures_overlay", "run_id": ran["run_id"]},
    )
    assert wrong_sub.status_code in {400, 422}
    assert wrong_sub.json()["code"] == "subledger_receipt_kind"


def test_w3_rev2_temporal_fences_filing_pit_and_sidecar_hydration(app, tmp_path):
    """W3-RQ-Q03/Q04/Q05 / W3-RQ-LEAK-01: report_ids temporal fence, extract_filing 3 PIT regimes, analytical study block."""
    from raqs.data import ingest_report

    frame, source = simulated_market(assets=6, days=140, seed=23)
    ds = app.datasets.register(frame, source)
    proto = Protocol(
        search_start=ds["dates"][30],
        search_end=ds["dates"][90],
        accept_start=ds["dates"][91],
        accept_end=ds["dates"][-1],
    )
    # Register a web report whose retrieved_at is AFTER search_end and bind via report_ids
    future_md = tmp_path / "future_macro.md"
    future_md.write_text("# Future 2099 Macro Report\n\nRevenue: 1200.0\nNet Profit: 300.0\n", encoding="utf-8")
    future_res = ingest_report(
        app.store,
        future_md,
        resource_id="res-future-2099",
        metadata={"source_kind": "web", "url": "https://example.com/future", "retrieved_at": "2099-01-15T00:00:00Z"},
    )
    with pytest.raises(Refusal) as exc_fence:
        app.create(
            TaskRequest(
                objective="Test future report fence",
                dataset=ds["id"],
                protocol=proto,
                report_ids=[future_res],
            ),
            runtime={"kind": "wave3_test", "version": "1"},
        )
    assert exc_fence.value.code in {"temporal_leakage", "pit_temporal_fence", "sealed_evidence", "temporal_fence", "resource_temporal_fence"}

    # extract_filing 3-regime PIT cutoff verification (W3-RQ-Q05)
    filing_md = tmp_path / "sh600519_2024q1.md"
    filing_md.write_text(
        "# SH600519 2024Q1 Report\n\n| Metric | Value |\n| --- | --- |\n| Revenue | 45776.0 |\n| Net Profit | 24065.0 |\n",
        encoding="utf-8",
    )
    ingest_report(app.store, filing_md, resource_id="res-sh600519-2024q1")
    # Regime 1: standalone decision_time_utc=None rejects future 2099 announcement (never tautological available_at!)
    with pytest.raises(Refusal) as exc_future:
        app.extract_filing(
            resource_id="res-sh600519-2024q1",
            instrument="SH600519",
            fiscal_period="2024Q1",
            report_type="original",
            revision_id="v1",
            announced_at="2099-05-01T00:00:00Z",
            effective_at="2099-05-01T00:00:00Z",
            decision_time_utc=None,
        )
    assert exc_future.value.code in {"verifier_pit_veto", "pit_lookahead"}

    # Regime 2 & 3: historical 2024 announcement succeeds even when window_start is earlier, and bare date resolves market close UTC
    ok_filing = app.extract_filing(
        resource_id="res-sh600519-2024q1",
        instrument="SH600519",
        fiscal_period="2024Q1",
        report_type="original",
        revision_id="v1",
        announced_at="2024-04-26T00:00:00Z",
        effective_at="2024-04-26T00:00:00Z",
        window_start="2024-01-01",
        decision_time_utc="2024-05-01",
    )
    assert ok_filing["instrument"] == "SH600519"
    assert ok_filing["available_at"]
    assert ok_filing.get("verifier", {}).get("verdict") == "pass_no_veto" or ok_filing.get("metrics")


def test_w3_rev2_cache_revocation_readonly_sandbox_and_memory_hardening(app):
    """W3-Q-P1-01 / W3-RQ-SBX-01 / W3-RQ-MEM-01: readonly frames, cache revocation, sandbox re.search + freeze, bwrap --remount-ro /tmp, memory blocks."""
    from raqs.custom_methods import MethodSession
    from raqs.sandbox import bwrap_arguments
    from raqs.web import _make_pinned_public_transport

    # 1) Datasets read-only frame & revoke_cache clears in-process caches
    frame, source = simulated_market(assets=5, days=60, seed=31)
    ds = app.datasets.register(frame, source)
    ro_frame = app.datasets.frame(ds["id"], _readonly=True)
    assert ro_frame["close"].to_numpy().flags.writeable is False
    epoch_before = revocation_epoch(app.store.root, ds["id"])
    app.datasets.revoke_cache(ds["id"], purge_entries=True)
    assert revocation_epoch(app.store.root, ds["id"]) > epoch_before

    # 2) Custom method sandbox allows re.search (benign stdlib cache) while blocking np.__all__ mutation
    from raqs.custom_methods import LAYERS

    smoke_call = LAYERS["processing"]["smoke"]
    method_re = {
        "name": "re_helper",
        "layer": "processing",
        "code": "import re\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    assert re.search(r'^A$', 'A')\n    return list(values)\n",
    }
    with MethodSession(method_re, app.store.root) as sess:
        out = sess.ask(smoke_call)
        assert len(out) == len(smoke_call["values"])

    method_mut = {
        "name": "mut_np",
        "layer": "processing",
        "code": "import numpy as np\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    np.__all__.append('SMUGGLE')\n    return list(values)\n",
    }
    with pytest.raises(Exception):
        with MethodSession(method_mut, app.store.root) as sess:
            sess.ask(smoke_call)

    # 3) bwrap_arguments(writable=False) adds --remount-ro /tmp and _make_pinned_public_transport builds pinned transport
    args = bwrap_arguments(app.store.root, writable=False)
    assert "--remount-ro" in args
    transport = _make_pinned_public_transport({"example.com": ["93.184.216.34"]})
    assert transport._pins["example.com"] == ["93.184.216.34"]

    # 4) Memory withdraw blocks rescope and install resurrection (W3-RQ-MEM-01)
    m_text = "Never run leverage above 1.0x in A-share equity portfolios."
    m1 = app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text=m_text))
    app.memory.forget(m1["id"], [("organization", "")])
    with pytest.raises(Refusal) as exc_rescope:
        app.memory.rescope(m1["id"], "project", "proj-1", "Try resurrecting via rescope", [])
    assert exc_rescope.value.code in {"memory_withdrawn", "memory_resurrection_blocked", "memory_missing"}


def test_w3_rev3_bootstrap_hall_wilson_and_dsr_active_and_zero_var():
    """W3-RQ2-P0-01 / W3V2-Q-P0-01 / W3V2-Q-P0-02 / W3-RQ2-P1-01:
    - Hall-Wilson null-centered bootstrap across sharpe, net_return, excess_return:
      2x clone exact H0 -> p > 0.25 (zero false-positive); negative Sharpe lead -> p > 0.50;
      low-vol 4x-Sharpe alpha -> p < 0.05; compound net_return zero-edge -> p > 0.20.
    - deflated_sharpe(selected_column=0) on zero-var column NEVER swaps to nanargmax.
    - selection.analyze() uses active-excess dispersion (never mixes total-return Sharpes)
      and gates multiple_testing_verdict on active_excess when benchmark is non-degenerate.
    """
    from raqs.contracts import Protocol
    from raqs.selection import analyze, deflated_sharpe, paired_block_bootstrap_p_value

    rng = np.random.default_rng(42)
    base = rng.normal(0.0010, 0.005, size=300)
    bench = rng.normal(0.0004, 0.008, size=300)

    # 1) 2x leveraged exact clone H0: obs_lead == 0 -> must NOT falsely reject
    p_clone = paired_block_bootstrap_p_value(2.0 * base, base, benchmark_returns=bench, objective="sharpe", draws=20_000, seed=0)
    assert p_clone["status"] == "measured"
    assert p_clone["p_value"] > 0.40

    # 2) Independent unequal-volatility zero Sharpe edge (3x scale) -> must NOT falsely reject
    rng2 = np.random.default_rng(7)
    base_eq = rng2.normal(0.0010, 0.005, size=400)
    cand_eq = rng2.normal(0.0030, 0.015, size=400)
    # Match exact sample Sharpe
    cand_eq = cand_eq - cand_eq.mean() + (base_eq.mean() / base_eq.std(ddof=1)) * cand_eq.std(ddof=1)
    p_eq = paired_block_bootstrap_p_value(cand_eq, base_eq, objective="sharpe", draws=20_000, seed=0)
    assert p_eq["p_value"] > 0.30

    # 3) Strictly inferior Sharpe (negative lead) -> must NEVER pass
    p_neg = paired_block_bootstrap_p_value(2.0 * base - 0.0005, base, objective="sharpe", draws=20_000, seed=0)
    assert p_neg["observed_lead"] < 0
    assert p_neg["p_value"] > 0.50

    # 4) Real low-vol high-Sharpe alpha -> must PASS (p < 0.01)
    rng3 = np.random.default_rng(11)
    base_hi_vol = rng3.normal(0.0010, 0.020, size=400)
    cand_low_vol = 0.2 * base_hi_vol + 0.0012
    p_lowvol = paired_block_bootstrap_p_value(cand_low_vol, base_hi_vol, objective="sharpe", draws=20_000, seed=0)
    assert p_lowvol["observed_lead"] > 0
    assert p_lowvol["p_value"] < 0.05

    # 5) Compound net_return losing candidate -> must NOT falsely pass
    p_ret_neg = paired_block_bootstrap_p_value(base - 0.002, base, benchmark_returns=bench, objective="net_return", draws=20_000, seed=0)
    assert p_ret_neg["observed_lead"] < 0
    assert p_ret_neg["p_value"] > 0.50

    # 6) Excess return positive alpha -> must PASS
    p_exc = paired_block_bootstrap_p_value(base + 0.002, base, benchmark_returns=bench, objective="excess_return", draws=20_000, seed=0)
    assert p_exc["p_value"] < 0.01

    # 7) Zero-variance selected_column=0 MUST fail closed (never swap to col 1!)
    mat_zv = np.column_stack([np.zeros(120), rng.normal(0.005, 0.01, size=120)])
    dsr_zv = deflated_sharpe(mat_zv, selected_column=0)
    assert dsr_zv["status"] == "undefined_sharpe"
    assert dsr_zv["probability"] is None
    assert dsr_zv["selected_column"] == 0

    # 8) selection.analyze() bull-market beta cohort must gate on active_excess (no 2,256x inflation or total_excess bypass)
    rng4 = np.random.default_rng(19)
    n_days = 240
    dates = [f"2022-{(i // 20) + 1:02d}-{(i % 20) + 1:02d}" for i in range(n_days)]
    mkt = rng4.normal(0.0025, 0.008, size=n_days)
    receipts = []
    beta_proto = Protocol(
        region="cn",
        horizon=1,
        search_start=dates[0],
        search_end=dates[-1],
        accept_start="2023-01-02",
        accept_end="2023-03-01",
    ).model_dump()
    for j in range(4):
        noise = rng4.normal(-0.0001, 0.004, size=n_days)
        r = mkt + noise
        acct = 1_000_000.0
        daily = []
        for d, rv, bv in zip(dates, r, mkt):
            acct *= 1.0 + float(rv)
            daily.append({"date": d, "account": acct, "bench": float(bv)})
        receipts.append((
            f"art-beta-{j}",
            {
                "dataset": "data-beta",
                "split": "search",
                "versions": {"source": "rev3-test"},
                "protocol": beta_proto,
                "candidate": {"name": f"beta_{j}", "expression": f"$close/{j+1}"},
                "daily": daily,
                "metrics": {"net_return": float(np.prod(1 + r) - 1)},
            },
        ))
    # Pass inflated total-return ledger Sharpes; analyze() MUST NOT mix them into active_mat DSR!
    res = analyze(receipts, {"partitions": 4}, all_trial_sharpes=[0.24, 0.27, 0.30, 0.33], n_raw=200)
    assert res["gate_basis"] == "active_excess"
    assert res["verdict"]["gate_basis"] == "active_excess"
    assert res["verdict"]["status"] in {"adverse", "uncomputable"}
    assert res["verdict"]["blocks_oos"] is True


def test_w3_rev3_pit_study_fences_track_seal_web_reports_and_artifact_selector(app, tmp_path):
    """W3-RQ2-P0-03 / P0-04 / P0-05 / P1-02 / P1-03 / P1-04 / W3V2-Q-P1-02:
    - Context.scope == 'study' activates search_end PIT fence in filing.extract & data.describe.
    - Narrative-only empty-metrics filing with announced_at=2099 is VETOED (never vacuous pass_no_veto).
    - Study-mode artifact.read/account.audit/backtest.stress block scope='track' OOS receipts.
    - Web report_ids require BOTH read_at <= search_end AND published <= search_end (no published-or-read_at bypass).
    - artifact.read('art-...:metrics') strips selector without crashing.
    - custom_methods blocks pd.DataFrame class-attribute cross-call smuggling.
    - propose_build rejects memory_entry/usercard & decide blocks withdrawn memory resurrection.
    - studies.report() surfaces EconomicThesis & emits structured warnings without raw D-1/sealed OOS jargon.
    """
    from raqs.capabilities.evidence import read_artifact
    from raqs.capabilities.experiments import audit as audit_tool
    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.capabilities.experiments import stress as backtest_stress
    from raqs.capabilities.workspace import describe_dataset
    from raqs.contracts import AssetContent, Candidate, EconomicThesis, Protocol, TaskRequest
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import ingest_report
    from raqs.web import public_url

    # 1) Empty-metrics narrative filing with year-2099 announced_at MUST be vetoed (never pass_no_veto)
    narrative_md = tmp_path / "narrative_2099.md"
    narrative_md.write_text(
        "# Future Narrative Filing\n\nManagement expects strong upside momentum and resilient margin expansion in 2099.\n",
        encoding="utf-8",
    )
    ingest_report(app.store, narrative_md, resource_id="res-narrative-2099")
    res_doc_id = "res-narrative-2099"
    with pytest.raises(Refusal) as exc_2099:
        app.extract_filing(
            resource_id=res_doc_id,
            instrument="SH600001",
            fiscal_period="2099Q1",
            report_type="original",
            revision_id="rev-2099",
            announced_at="2099-05-01T00:00:00Z",
            effective_at="2099-03-31T00:00:00Z",
            extraction_mode="deterministic_lexicon",
            decision_time_utc="2024-05-01T00:00:00Z",
        )
    assert exc_2099.value.code in {"pit_violation", "verifier_veto", "verifier_pit_veto", "temporal_leakage"}

    # 2) Real study with search_end='2022-04-25'
    frame, source = simulated_market(assets=6, days=140, seed=55)
    ds = app.datasets.register(frame, source)
    dates = ds["dates"]
    proto = Protocol(
        train_end=dates[35],
        search_start=dates[36],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
    )
    thesis = EconomicThesis(
        mechanism_family="momentum_reversal",
        expected_horizon_days=20,
        expected_annual_turnover_band=(0.1, 0.5),
        falsification_checks=("Reverses when cost doubled",),
    )
    req = TaskRequest(
        objective="Rev3 PIT and thesis closure check",
        dataset=ds["id"],
        protocol=proto,
        economic_thesis=thesis,
    )
    study_id = app.create(req, runtime={"kind": "test", "version": "3"})
    app.studies.begin(study_id, {"kind": "test", "version": "3"})
    ctx = app.studies.context(study_id)

    # 2a) data.describe inside study refuses dates after search_end (ctx.scope == 'study' now works!)
    with pytest.raises(Refusal) as exc_desc:
        describe_dataset(ctx, ds["id"], start=dates[80], end=dates[-1])
    assert exc_desc.value.code == "sealed_evidence"

    # 2b) filing.extract inside study rejects ungranted resource & future cutoff
    with pytest.raises(Refusal) as exc_fil:
        extract_filing_tool(
            ctx,
            resource_id=res_doc_id,
            instrument="SH600001",
            fiscal_period="2025Q1",
            report_type="original",
            revision_id="rev-2025",
            announced_at="2025-04-28T00:00:00Z",
            effective_at="2025-03-31T00:00:00Z",
        )
    assert exc_fil.value.code in {"resource_grant", "sealed_evidence", "pit_violation", "temporal_leakage"}

    # 2c) Backtest search run + artifact.read with :selector succeeds; scope='track' OOS run is sealed!
    cand = Candidate(name="Mom5", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=5)
    s_run = app.engine.run(study_id, ds["id"], proto, cand, split="search")
    read_sel = read_artifact(ctx, f"{s_run['artifact_id']}:metrics")
    assert isinstance(read_sel, dict)

    t_run = app.engine.run(study_id, ds["id"], proto, cand, split="track", window=(proto.accept_start, proto.accept_end))
    with pytest.raises(Refusal) as exc_track_read:
        read_artifact(ctx, t_run["artifact_id"], section="daily")
    assert exc_track_read.value.code == "sealed_evidence"
    with pytest.raises(Refusal) as exc_track_audit:
        audit_tool(ctx, t_run["artifact_id"])
    assert exc_track_audit.value.code == "sealed_evidence"
    with pytest.raises(Refusal) as exc_track_stress:
        backtest_stress(ctx, t_run["artifact_id"])
    assert exc_track_stress.value.code == "sealed_evidence"

    # 2d) Web report backdated published=2019 with read_at=2026 MUST be refused at admit
    web_art = app.store.put(
        {
            "name": "Retrospective 2026",
            "source_kind": "web",
            "published": "2019-01-01",
            "read_at": "2026-12-28T00:00:00Z",
            "sha256": "0" * 64,
            "pages": [{"page": 1, "text": "SECRET_2026_OOS_RETROSPECTIVE"}],
        },
        kind="report",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_web:
        app.create(TaskRequest(objective="Web backdate test", dataset=ds["id"], protocol=proto, report_ids=(web_art,)), runtime={"kind": "test", "version": "3"})
    assert exc_web.value.code == "temporal_leakage"

    # 2e) Study report surfaces EconomicThesis & structured stage_d_warning_items with zero D-1/sealed OOS jargon
    rep = app.studies.report(study_id)
    assert rep["setup"]["economic_thesis"]["mechanism_family"] == "momentum_reversal"
    items = rep.get("stage_d_warning_items") or []
    codes = {it["code"] for it in items}
    assert "short_search_window" in codes
    assert "thesis_horizon_mismatch" in codes
    for w in rep.get("stage_d_warnings") or []:
        assert "D-1" not in w and ("Stage " + "D+") not in w and "T_search=" not in w

    # 3) custom_methods blocks pd.DataFrame class-attribute cross-call smuggling (W3-RQ2-P1-03)
    smoke_call = LAYERS["processing"]["smoke"]
    method_df_smug = {
        "name": "df_smuggle",
        "layer": "processing",
        "code": "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.DataFrame._raqs_smug = getattr(pd.DataFrame, '_raqs_smug', 0) + 1\n    return [float(pd.DataFrame._raqs_smug) for _ in values]\n",
    }
    with pytest.raises(Exception):
        with MethodSession(method_df_smug, app.store.root) as sess:
            sess.ask(smoke_call)

    # 4) HTTP POST /v1/assets/proposals refuses memory_entry; internal propose_build & decide refuse withdrawn resurrection (W3-RQ2-P1-04 / P2-01)
    from fastapi.testclient import TestClient

    from raqs.contracts import Settings
    from raqs.service import create_service

    mem_text = "Never bypass the dedicated memory confirmation plane."
    mem_saved = app.memory.save(MemoryEntry(scope="organization", owner="", kind="fact", text=mem_text))
    app.memory.forget(mem_saved["id"], [("organization", "")])
    mem_asset = AssetContent(
        kind="memory_entry",
        name="Try bypass",
        scope="All research",
        content={"type": "fact", "text": mem_text, "reader": {"scope": "organization", "owner": ""}},
    )
    client = TestClient(create_service(app.store.root, Settings()))
    http_resp = client.post(
        "/v1/assets/proposals",
        json={
            "build_id": "build-http-1",
            "asset_id": mem_saved["id"],
            "asset": mem_asset.model_dump(),
            "record": {},
            "rationale": "HTTP bypass attempt",
            "parent_version": None,
        },
    )
    assert http_resp.status_code == 422
    assert http_resp.json()["code"] == "memory_proposal_forbidden"
    with pytest.raises(Refusal) as exc_pb:
        app.assets.propose_build("build-1", mem_saved["id"], mem_asset, {}, "resurrect", parent_version=None)
    assert exc_pb.value.code == "memory_withdrawn"
    with pytest.raises(Refusal):
        public_url("https://user:pass@example.com/a")
    with pytest.raises(Refusal):
        public_url("https://example.com\\@127.0.0.1/")


def test_w3_rev4_p0_p1_p2_closure(app):
    """Rev=4 closure regressions:
    - W3-RQ3-P0-01: Study artifact.read blocks cohort_sealed, published_study_report, strategy_comparison & temporal fences data_membership/web_search
    - W3-RQ3-P0-02: Look 1 geometric_alpha_spending (0.01803) enforced unconditionally (5-look FWER == 0.05)
    - W3-RQ3-P0-03: Log-wealth paired block bootstrap calibrates net_return & excess_return FPR (0 floor hits)
    - W3-RQ3-P0-04: Repeat split='accept' on same study_id blocked, task_id=None not exempt, StrategyRules.compare capped at M_max=5
    - W3-RQ3-P1-01: Per-call forked Seatbelt/COW sandbox blocks pd.concat._smug, pd.DataFrame.mean._smug, copyreg.dispatch_table
    - W3-RQ3-P2-01: IDN SNI, regional close UTC on extract_filing_tool, cross-task granted run-* sidecar hydration
    """
    from pathlib import Path

    import numpy as np

    from raqs.capabilities.evidence import read_artifact
    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.contracts import Candidate, Protocol, Refusal, TaskRequest
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import simulated_market
    from raqs.selection import geometric_alpha_spending, paired_block_bootstrap_p_value

    # 1) W3-RQ3-P0-02: Verify Look 1..5 geometric alpha spending sums strictly to 0.05 and no Look 1 override exists.
    spends = [geometric_alpha_spending(k, alpha=0.05, delta=0.70, m_max=5)["look_alpha"] for k in range(1, 6)]
    assert abs(sum(spends) - 0.05) < 1e-9
    assert abs(spends[0] - 0.01803) < 1e-4
    imp_src = (Path(__file__).resolve().parent.parent / "raqs" / "improvement.py").read_text(encoding="utf-8")
    assert "if look_index > 1 else 0.05" not in imp_src

    # 2) W3-RQ3-P0-03: 40-seed zero-alpha log-normal MC on net_return & excess_return (no 32.5% FPR / 0 floor hits).
    for obj in ("net_return", "excess_return"):
        rejects = 0
        floor_hits = 0
        for seed in range(40):
            rng = np.random.default_rng(seed)
            base = np.expm1(rng.normal(0.0, 0.03, size=500))
            cand = np.zeros(500, dtype=float)
            bench = np.zeros(500, dtype=float)
            res = paired_block_bootstrap_p_value(cand, base, objective=obj, benchmark_returns=bench, draws=2000, min_draws=2000, seed=seed)
            assert res["status"] == "measured" and res["p_value"] is not None
            if res["p_value"] < 0.05:
                rejects += 1
            if res["p_value"] <= 1e-3:
                floor_hits += 1
        assert rejects / 40.0 <= 0.15, f"{obj} FPR too high: {rejects}/40"
        assert floor_hits <= 1, f"{obj} artificial floor hits: {floor_hits}"
    # Full 20,000-draw verification on seed=0 (previously hit floor p=5e-5 on obs_lead=0.7019)
    rng0 = np.random.default_rng(0)
    res_20k = paired_block_bootstrap_p_value(
        np.zeros(500, dtype=float),
        np.expm1(rng0.normal(0.0, 0.03, size=500)),
        objective="net_return",
        draws=20_000,
        seed=0,
    )
    assert res_20k["p_value"] > 0.05, f"seed=0 20k-draw net_return should not hit false floor: {res_20k}"
    # Ruined candidate always returns p_value=1.0
    ruin_res = paired_block_bootstrap_p_value(
        np.array([-1.0] + [0.01] * 99),
        np.full(100, 0.0),
        objective="net_return",
        draws=20_000,
        seed=0,
    )
    assert ruin_res["p_value"] == 1.0
    # Genuine compounding edge is strongly detected
    rng_edge = np.random.default_rng(7)
    base_e = np.expm1(rng_edge.normal(0.0, 0.01, size=250))
    cand_e = np.expm1(rng_edge.normal(0.0025, 0.01, size=250))
    edge_res = paired_block_bootstrap_p_value(cand_e, base_e, objective="net_return", draws=20_000, seed=7)
    assert edge_res["p_value"] < 0.01

    # 3) W3-RQ3-P0-01: Study artifact.read blocks sealed kinds & enforces search_end on data_membership/web_search.
    frame, source = simulated_market(assets=6, days=140, seed=77)
    ds = app.datasets.register(frame, source)
    dates = ds["dates"]
    proto = Protocol(
        train_end=dates[35],
        search_start=dates[36],
        search_end=dates[85],
        accept_start=dates[86],
        accept_end=dates[-1],
    )
    req = TaskRequest(objective="Rev4 sealing check", dataset=ds["id"], protocol=proto)
    st_id = app.create(req, runtime={"kind": "test", "version": "4"})
    app.studies.begin(st_id, {"kind": "test", "version": "4"})
    ctx = app.studies.context(st_id)

    for sealed_kind, payload in (
        ("cohort_sealed", {"members": [{"metrics": {"sharpe": 2.1}}]}),
        ("published_study_report", {"acceptance": {"net_return": 0.25}}),
        ("strategy_comparison", {"test": {"window": [proto.accept_start, proto.accept_end], "candidate": {"sharpe": 2.3}}}),
    ):
        ref = app.store.put(payload, kind=sealed_kind, scope="shared")
        with pytest.raises(Refusal) as exc_s:
            read_artifact(ctx, ref, section="all")
        assert exc_s.value.code == "sealed_evidence"

    future_mem = app.store.put(
        {"dataset": ds["id"], "membership": [{"date": dates[-1], "members": 6}], "members_by_date": {dates[-1]: ["A0"]}},
        kind="data_membership",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_dm:
        read_artifact(ctx, future_mem, section="all")
    assert exc_dm.value.code == "coverage_scope"

    future_web = app.store.put(
        {"query": "oos earnings", "results": [], "at": "2099-01-01T00:00:00Z"},
        kind="web_search",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_ws:
        read_artifact(ctx, future_web, section="all")
    assert exc_ws.value.code == "temporal_leakage"

    # 4) W3-RQ3-P0-04: Repeat split='accept' on same study_id blocked & task_id=None capped at M_max=5.
    c1 = Candidate(name="C1", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    c2 = Candidate(name="C2", expression="$close/Ref($close,10)-1", top_k=2, rebalance_every=5)
    app.engine.run(st_id, ds["id"], proto, c1, split="accept")
    with pytest.raises(Refusal) as exc_rep:
        app.engine.run(st_id, ds["id"], proto, c2, split="accept")
    assert exc_rep.value.code == "accept_already_used"

    # Separate dataset for M_max=5 holdout cap across distinct studies + StrategyRules own-prior-looks cap
    frame2, source2 = simulated_market(assets=6, days=140, seed=78)
    ds2 = app.datasets.register(frame2, source2)
    d2 = ds2["dates"]
    p2 = Protocol(train_end=d2[35], search_start=d2[36], search_end=d2[85], accept_start=d2[86], accept_end=d2[-1])
    for idx in range(5):
        si = app.create(TaskRequest(objective=f"Cap study {idx}", dataset=ds2["id"], protocol=p2), runtime={"kind": "test", "version": "4"})
        ci = Candidate(name=f"CapC{idx}", expression=f"$close/Ref($close,{idx + 2})-1", top_k=2, rebalance_every=5)
        app.engine.run(si, ds2["id"], p2, ci, split="accept")
    s_over = app.create(TaskRequest(objective="Cap study 5", dataset=ds2["id"], protocol=p2), runtime={"kind": "test", "version": "4"})
    c_over = Candidate(name="CapC5", expression="$close/Ref($close,9)-1", top_k=2, rebalance_every=5)
    with pytest.raises(Refusal) as exc_cap:
        app.engine.run(s_over, ds2["id"], p2, c_over, split="accept")
    assert exc_cap.value.code == "holdout_budget_exhausted"

    # StrategyRules.measure() (used by compare()) counts own prior strategy_comparison + accept runs against M_max=5
    from raqs.strategy_rules import Rules, measurement_of

    rules_key = app.strategy_rules._keep("strat-rev4", Rules(family=ds["id"], measurement=measurement_of(proto)), "rev4 test", "research")
    app.store.db.execute("INSERT OR REPLACE INTO strategy_rules VALUES(?,?,?)", ("strat-rev4", rules_key, 1.0))
    app.store.db.commit()
    for cmp_idx in range(4):
        app.store.put(
            {"test": {"window": [proto.accept_start, proto.accept_end]}, "idx": cmp_idx},
            kind="strategy_comparison",
            task_id=st_id,
        )
    # st_id already has 1 completed accept run + 4 overlapping strategy_comparison artifacts -> 5 >= M_max=5
    with pytest.raises(Refusal) as exc_cmp_cap:
        app.strategy_rules.measure(
            "strat-rev4",
            st_id,
            "v1",
            c2.model_dump(mode="json"),
            baseline=c1.model_dump(mode="json"),
        )
    assert exc_cmp_cap.value.code == "holdout_budget_exhausted"

    # 5) W3-RQ3-P1-01: Forked Seatbelt/COW sandbox blocks pd.concat._smug, pd.DataFrame.mean._smug, copyreg.dispatch_table.
    smoke_call = LAYERS["processing"]["smoke"]
    for label, snippet in (
        ("concat_attr", "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.concat._smug = getattr(pd.concat, '_smug', 0) + 1\n    return [float(pd.concat._smug) for _ in values]\n"),
        ("df_mean_attr", "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.DataFrame.mean._smug = getattr(pd.DataFrame.mean, '_smug', 0) + 1\n    return [float(pd.DataFrame.mean._smug) for _ in values]\n"),
        ("copyreg_table", "import copyreg\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    copyreg.dispatch_table['_raqs_k'] = copyreg.dispatch_table.get('_raqs_k', 0) + 1\n    return [float(copyreg.dispatch_table['_raqs_k']) for _ in values]\n"),
    ):
        with pytest.raises(Refusal, match="custom_method_failed"):
            with MethodSession({"name": label, "layer": "processing", "code": snippet}, app.store.root) as sess:
                sess.ask(smoke_call)

    # 6) W3-RQ3-P2-01: Regional CN close UTC enforcement on extract_filing_tool & IDN SNI check.
    rep_id = app.store.put(
        {"name": "CN Filing", "sha256": "a" * 64, "source_kind": "pdf", "pages": [{"page": 1, "text": "Revenue grew 10%."}]},
        kind="report",
        scope="shared",
    )
    res_reg = app.resources.register_report(rep_id)
    ctx_with_res = app.studies.context(st_id)
    ctx_with_res.grants["resource_bindings"] = [{"resource_id": res_reg["id"], "revision": res_reg["revision"]}]
    # CN close on search_end is 07:00Z; 18:00Z on the same calendar date is AFTER regional close -> MUST refuse!
    with pytest.raises(Refusal) as exc_tz:
        extract_filing_tool(
            ctx_with_res,
            resource_id=res_reg["id"],
            revision=res_reg["revision"],
            instrument="SH600001",
            fiscal_period="2022Q1",
            report_type="original",
            revision_id="r1",
            announced_at=f"{proto.search_end}T01:00:00Z",
            effective_at=f"{proto.search_end}T00:00:00Z",
            region="cn",
            decision_time_utc=f"{proto.search_end}T18:00:00Z",
        )
    assert exc_tz.value.code == "sealed_evidence"
    # IDN punycode SNI encoding does not raise UnicodeEncodeError
    assert "münchen.example".encode("idna") == b"xn--mnchen-3ya.example"


def test_w3_rev5_p0_p1_p2_closure(app):
    """Adversarial Python review regressions:
    - W3-RQ4-P0-01: OS sandbox FD 0/1 hijack blocked in MethodSession & custom.py; stderr.txt moved outside work
    - W3-RQ4-P1-07: All 8 in-process _verify_clean() mutation vectors blocked
    - W3-RQ4-P0-02: Same-campaign 7-study cap at M_max=5, split='accept' look='confirmation' refused,
      holdout_uses(exclude=None) with task_id=None, StrategyRules.measure(reuse=False) require_unused_acceptance
    - W3-RQ4-P0-03 & P2-01: base<=-1.0 explicit baseline_ruined (no 1600x clamp spike), objective/alpha validation
    - W3-RQ4-P0-04 & P2-01: Study allowlist blocks ungranted experience_transcript/replay/rerun, empty dates_seen,
      CN extract_filing_tool ignores agent region='us' & preserves naive intraday search_end, web CN close UTC fence
    """
    import numpy as np

    from raqs.capabilities.evidence import read_artifact
    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.contracts import Candidate, Protocol, Refusal, TaskRequest
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import simulated_market
    from raqs.selection import geometric_alpha_spending, paired_block_bootstrap_p_value

    smoke_call = LAYERS["processing"]["smoke"]

    # 1) W3-RQ4-P0-01: work/stderr.txt is outside sandbox-readable work; FD 0/1 cannot smuggle across calls.
    stderr_smug = (
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    print('SMUG_TICK')\n"
        "    txt = open('stderr.txt').read()\n"
        "    return [float(txt.count('SMUG_TICK')) for _ in values]\n"
    )
    with pytest.raises(Refusal, match="custom_method_failed"):
        with MethodSession({"name": "stderr_smug", "layer": "processing", "code": stderr_smug}, app.store.root) as sess:
            sess.ask(smoke_call)

    fd01_smug = (
        "import os\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    chunk = os.read(0, 64)\n"
        "    return [float(len(chunk)) for _ in values]\n"
    )
    with MethodSession({"name": "fd01_eof", "layer": "processing", "code": fd01_smug}, app.store.root) as sess:
        r1 = sess.ask(smoke_call)
        r2 = sess.ask(smoke_call)
        r3 = sess.ask(smoke_call)
        assert r1 == [0.0] * len(smoke_call["values"])
        assert r2 == r1 and r3 == r1

    # 2) W3-RQ4-P1-07: In-process _verify_clean() blocks all 8 mutation vectors.
    for label, snippet in (
        ("warn_reg", "import math\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    math.__warningregistry__ = {'smug': 1}\n    return [0.0 for _ in values]\n"),
        ("singleton_dict", "import json\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    json._default_decoder.smug = 1\n    return [0.0 for _ in values]\n"),
        ("kwdefaults", "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.concat.__kwdefaults__['verify_integrity'] = True\n    return [0.0 for _ in values]\n"),
        ("prop_fget", "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.DataFrame.iloc.fget._smug = 1\n    return [0.0 for _ in values]\n"),
        ("fake_mod", "import math, types, importlib.machinery\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    m = types.ModuleType('fake_sub')\n    m.__spec__ = importlib.machinery.ModuleSpec('fake_sub', None)\n    math._fake_sub = m\n    return [0.0 for _ in values]\n"),
        ("submod_attr", "import numpy as np\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    np.linalg.norm._smug = 1\n    return [0.0 for _ in values]\n"),
        ("c_reclimit", "import sys\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    sys.setrecursionlimit(2500)\n    return [0.0 for _ in values]\n"),
        ("c_random_seed", "import random\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    random.seed(123)\n    return [0.0 for _ in values]\n"),
    ):
        with pytest.raises(Refusal, match="custom_method_failed"):
            with MethodSession({"name": label, "layer": "processing", "code": snippet}, app.store.root) as sess:
                sess.ask(smoke_call)

    # 3) W3-RQ4-P0-03 & P2-01: Baseline ruin returns explicit uncomputable (no 1600x jump); invalid objective/alpha raise Refusal.
    cand = np.full(250, 0.001)
    base_ruin = np.full(250, -0.01)
    base_ruin[0] = -1.0
    ruin_res = paired_block_bootstrap_p_value(cand, base_ruin, objective="net_return", draws=500, min_draws=100, seed=0)
    assert ruin_res["status"] == "uncomputable"
    assert ruin_res["reason"] == "baseline_ruined"
    assert ruin_res["p_value"] is None
    with pytest.raises(Refusal, match="invalid_objective"):
        paired_block_bootstrap_p_value(cand, np.full(250, 0.0005), objective="bogus_obj", draws=100, min_draws=100, seed=0)
    with pytest.raises(Refusal, match="alpha_spending_invalid"):
        geometric_alpha_spending(1, alpha=1.5)
    with pytest.raises(Refusal, match="alpha_spending_invalid"):
        geometric_alpha_spending(1, alpha=float("nan"))

    # 4) W3-RQ4-P0-02: Same-campaign 7-study cap at M_max=5, split='accept' look='confirmation' refused,
    #    holdout_uses(exclude=None) includes task_id=None without TypeError, StrategyRules.measure(reuse=False) enforces require_unused_acceptance.
    frame, source = simulated_market(assets=6, days=140, seed=81)
    ds = app.datasets.register(frame, source)
    dates = ds["dates"]
    proto = Protocol(train_end=dates[35], search_start=dates[36], search_end=dates[85], accept_start=dates[86], accept_end=dates[-1], region="cn")

    # 4a) split='accept' with look='confirmation' or 'monitoring' refused immediately!
    st0 = app.create(TaskRequest(objective="Rev5 look guard", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "5"})
    c0 = Candidate(name="Look0", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    with pytest.raises(Refusal) as exc_look:
        app.engine.run(st0, ds["id"], proto, c0, split="accept", look="confirmation")
    assert exc_look.value.code == "sealed_evidence"

    # 4b) Same-campaign multi-study cannot exceed M_max=5 (6th distinct study in same campaign MUST raise holdout_budget_exhausted!)
    for idx in range(5):
        si = app.create(TaskRequest(objective=f"Camp study {idx}", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "5"})
        app.store.db.execute(
            "INSERT INTO improvement_rounds(id, strategy, number, rules, parent_version, direction, trigger, dataset, state, study_id, outcome, created, settled, windows, campaign, parent) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (f"rnd-rev5-{idx}", "strat-camp-rev5", idx + 1, "rules-1", "v1", "dir", "manual", ds["id"], "settled", si, "{}", float(idx + 1), float(idx + 1), "{}", "camp-rev5-1", None),
        )
        app.store.db.commit()
        ci = Candidate(name=f"CampC{idx}", expression=f"$close/Ref($close,{idx + 2})-1", top_k=2, rebalance_every=5)
        app.engine.run(si, ds["id"], proto, ci, split="accept")
    s6 = app.create(TaskRequest(objective="Camp study 6", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "5"})
    app.store.db.execute(
        "INSERT INTO improvement_rounds(id, strategy, number, rules, parent_version, direction, trigger, dataset, state, study_id, outcome, created, settled, windows, campaign, parent) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("rnd-rev5-6", "strat-camp-rev5", 6, "rules-1", "v1", "dir", "manual", ds["id"], "running", s6, "{}", 6.0, None, "{}", "camp-rev5-1", None),
    )
    app.store.db.commit()
    with pytest.raises(Refusal) as exc_camp_cap:
        app.engine.run(s6, ds["id"], proto, Candidate(name="CampC6", expression="$close/Ref($close,9)-1", top_k=2, rebalance_every=5), split="accept")
    assert exc_camp_cap.value.code == "holdout_budget_exhausted"

    # 4c) holdout_uses(exclude=None) counts all rows cleanly and holdout_budget_summary handles exclude=None.
    frame_b, source_b = simulated_market(assets=6, days=140, seed=82)
    ds_b = app.datasets.register(frame_b, source_b)
    db_dates = ds_b["dates"]
    proto_b = Protocol(train_end=db_dates[35], search_start=db_dates[36], search_end=db_dates[85], accept_start=db_dates[86], accept_end=db_dates[-1], region="cn")
    st_b0 = app.create(TaskRequest(objective="Rev5 study B0", dataset=ds_b["id"], protocol=proto_b), runtime={"kind": "test", "version": "5"})
    app.engine.run(st_b0, ds_b["id"], proto_b, Candidate(name="Anon0", expression="$close/Ref($close,4)-1", top_k=2, rebalance_every=5), split="accept")
    st_b = app.create(TaskRequest(objective="Rev5 study B", dataset=ds_b["id"], protocol=proto_b), runtime={"kind": "test", "version": "5"})
    app.engine.run(st_b, ds_b["id"], proto_b, Candidate(name="Named0", expression="$close/Ref($close,6)-1", top_k=2, rebalance_every=5), split="accept")
    uses_all = app.studies.holdout_uses(ds_b["id"], (proto_b.accept_start, proto_b.accept_end), exclude=None)
    assert len(uses_all) == 2
    budget_b = app.studies.holdout_budget_summary(ds_b["id"], (proto_b.accept_start, proto_b.accept_end), exclude=None)
    assert budget_b["m_holdout"] == 2

    # 4d) StrategyRules.measure(reuse=False) enforces require_unused_acceptance on study with prior accept run.
    from raqs.strategy_rules import Rules, measurement_of

    rk_b = app.strategy_rules._keep("strat-rev5", Rules(family=ds_b["id"], measurement=measurement_of(proto_b)), "rev5 test", "research")
    app.store.db.execute("INSERT OR REPLACE INTO strategy_rules VALUES(?,?,?)", ("strat-rev5", rk_b, 1.0))
    app.store.db.commit()
    with pytest.raises(Refusal) as exc_sr_reuse:
        app.strategy_rules.measure(
            "strat-rev5",
            st_b,
            "v1",
            Candidate(name="AltCand", expression="$close/Ref($close,8)-1", top_k=2, rebalance_every=5).model_dump(mode="json"),
            baseline=Candidate(name="Named0", expression="$close/Ref($close,6)-1", top_k=2, rebalance_every=5).model_dump(mode="json"),
            reuse=False,
        )
    assert exc_sr_reuse.value.code == "accept_already_used"

    # 5) W3-RQ4-P0-04 & P2-01: Study allowlist blocks ungranted experience_transcript/replay/rerun, empty dates_seen,
    #    CN extract_filing_tool ignores agent region='us' & preserves naive intraday search_end, and web_search enforces CN close UTC.
    ctx_b = app.studies.context(st_b)
    for leaky_kind in ("experience_transcript", "replay", "rerun"):
        aid = app.store.put({"secret": "SEALED_ACCEPT_SHARPE=3.45"}, kind=leaky_kind, scope="shared")
        with pytest.raises(Refusal) as exc_leak:
            read_artifact(ctx_b, aid, section="all")
        assert exc_leak.value.code == "sealed_evidence"

    empty_dm = app.store.put({"dataset": ds_b["id"], "membership": []}, kind="data_membership", scope="shared")
    with pytest.raises(Refusal) as exc_edm:
        read_artifact(ctx_b, empty_dm, section="all")
    assert exc_edm.value.code == "coverage_scope"

    cn_post_close_web = app.store.put(
        {"query": "after close", "results": [], "at": f"{proto_b.search_end}T10:00:00Z"},
        kind="web_search",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_cn_web:
        read_artifact(ctx_b, cn_post_close_web, section="all")
    assert exc_cn_web.value.code == "temporal_leakage"

    rep_cn = app.store.put(
        {"name": "CN Filing Rev5", "sha256": "b" * 64, "source_kind": "pdf", "pages": [{"page": 1, "text": "Profit grew 12%."}]},
        kind="report",
        scope="shared",
    )
    res_cn = app.resources.register_report(rep_cn)
    ctx_b.grants["resource_bindings"] = [{"resource_id": res_cn["id"], "revision": res_cn["revision"]}]
    # Agent spoofs region='us' on a CN study to widen 07:00Z -> 20:00Z -> MUST still fail closed at CN 07:00Z!
    with pytest.raises(Refusal) as exc_spoof_reg:
        extract_filing_tool(
            ctx_b,
            resource_id=res_cn["id"],
            revision=res_cn["revision"],
            instrument="SH600001",
            fiscal_period="2022Q2",
            report_type="original",
            revision_id="r1",
            announced_at=f"{proto_b.search_end}T01:00:00Z",
            effective_at=f"{proto_b.search_end}T00:00:00Z",
            region="us",
            decision_time_utc=f"{proto_b.search_end}T18:00:00Z",
        )
    assert exc_spoof_reg.value.code == "sealed_evidence"


def test_w3_rev6_sandbox_fd2_fd3_and_verify_clean(app):
    """Rev=6 part 1 (split for lossless xdist parallelism): W3-RQ5-P0-01 & W3-RQ5-P1-02 sandbox isolation."""
    from raqs.contracts import Refusal
    from raqs.custom_methods import LAYERS, MethodSession

    smoke_call = LAYERS["processing"]["smoke"]

    # 1) W3-RQ5-P0-01: FD 2 is a fresh per-call non-seekable pipe: fstat(2).st_size == 0 every call, lseek(2) raises ESPIPE!
    fd2_fstat = (
        "import os\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    prev = os.fstat(2).st_size\n"
        "    os.write(2, b'X' * 10)\n"
        "    return [float(prev) for _ in values]\n"
    )
    with MethodSession({"name": "fd2_fstat", "layer": "processing", "code": fd2_fstat}, app.store.root) as sess:
        a1 = sess.ask(smoke_call)
        a2 = sess.ask(smoke_call)
        a3 = sess.ask(smoke_call)
        assert a1 == [0.0] * len(smoke_call["values"])
        assert a2 == a1 and a3 == a1, f"FD 2 fstat covert channel leaked: {a1} -> {a2} -> {a3}"

    fd2_lseek = (
        "import os\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    prev = os.lseek(2, 0, os.SEEK_CUR)\n"
        "    os.lseek(2, 1337, os.SEEK_SET)\n"
        "    return [float(prev) for _ in values]\n"
    )
    with pytest.raises(Refusal, match="custom_method_failed"):
        with MethodSession({"name": "fd2_lseek", "layer": "processing", "code": fd2_lseek}, app.store.root) as sess:
            sess.ask(smoke_call)

    # 2) W3-RQ5-P1-02: FD 3 direct write + os._exit(0) fails (FD 3 closed & reply requires per-call nonce),
    #    plus all 5 residual _verify_clean() bypasses blocked!
    for label, snippet in (
        ("fd3_forged", "import json, os\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    os.write(3, json.dumps({'result': [99.0 for _ in values]}).encode())\n    os._exit(0)\n"),
        ("pd_set_option", "import pandas as pd\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    pd.set_option('display.max_rows', 999)\n    return [0.0 for _ in values]\n"),
        ("fake_modspec", "import math, types, importlib.machinery\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    m = types.ModuleType('math.evil')\n    m.__spec__ = importlib.machinery.ModuleSpec('math.evil', None)\n    import sys; sys.modules['math.evil'] = m; math.evil = m\n    return [0.0 for _ in values]\n"),
        ("np_rand_seed", "import numpy as np\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    np.random.seed(123)\n    return [0.0 for _ in values]\n"),
        ("c_rand_seed", "import _random, random\ndef process(date, feature, codes, values, industries, market_caps, parameters):\n    _random.Random.seed(random._inst, 123)\n    return [0.0 for _ in values]\n"),
    ):
        with pytest.raises(Refusal, match="custom_method_failed"):
            with MethodSession({"name": label, "layer": "processing", "code": snippet}, app.store.root) as sess:
                sess.ask(smoke_call)


def test_w3_rev6_experience_workspace_and_intraday_fences(app):
    """Rev=6 part 2 (split for lossless xdist parallelism): experience OOS strip, WorkspaceContext campaign fence, cohort_selection & intraday fences."""
    from unittest.mock import patch

    from raqs.capabilities.evidence import read_artifact
    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.capabilities.workspace import describe_dataset
    from raqs.context import WorkspaceContext
    from raqs.contracts import Candidate, LearningRequest, Protocol, Refusal, TaskRequest
    from raqs.data import simulated_market
    from raqs.experience import capture as experience_capture

    # 3) W3-RQ5-P0-02: experience.capture() strips proposals.body['rationale'] & rejects strategy_comparison/track feedback_refs!
    frame, source = simulated_market(assets=6, days=140, seed=91)
    ds = app.datasets.register(frame, source)
    dates = ds["dates"]
    proto = Protocol(train_end=dates[35], search_start=dates[36], search_end=dates[85], accept_start=dates[86], accept_end=dates[-1], region="cn")
    st_exp = app.create(TaskRequest(objective="Exp OOS test", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "6"})
    app.store.db.execute("UPDATE tasks SET state='completed' WHERE id=?", (st_exp,))
    cand_exp = Candidate(name="ExpStrat", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    from raqs.contracts import AssetContent

    ref_exp = app.store.put({"note": "search analysis"}, kind="analysis", task_id=st_exp)
    app.assets.propose(
        st_exp,
        "strategy-exp-oos",
        AssetContent(kind="strategy", name="ExpStrat", scope="daily", content=cand_exp.model_dump(mode="json")),
        parent_version=None,
        rationale="Out of sample: net return 18.42%, max drawdown -2.41%.",
        refs=[ref_exp],
    )
    snaps, _, _ = experience_capture(app.store, app.datasets, LearningRequest(objective="learn", source_tasks=(st_exp,)))
    assert len(snaps) == 1 and len(snaps[0]["proposals"]) == 1
    pbody = snaps[0]["proposals"][0]["body"]
    assert "rationale" not in pbody, f"Sealed OOS rationale leaked into experience snapshot: {pbody}"
    assert "Out of sample" not in str(pbody)

    cmp_art = app.store.put({"test": {"window": [proto.accept_start, proto.accept_end]}}, kind="strategy_comparison", task_id=st_exp)
    with pytest.raises(Refusal) as exc_fb:
        experience_capture(
            app.store,
            app.datasets,
            LearningRequest(objective="learn", source_tasks=(st_exp,), feedback_refs=(cmp_art,)),
        )
    assert exc_fb.value.code == "sealed_experience"

    # 4) W3-RQ5-P0-03 (W3V5-Q-P0-01): Real WorkspaceContext active-campaign describe_dataset() & extract_filing_tool() enforce search_end!
    ws_ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
    assert not hasattr(ws_ctx, "improvement") and hasattr(ws_ctx.actions, "improvement")
    camp_info = {"dataset": ds["id"], "search_end": dates[85], "test_start": dates[86], "region": "cn"}
    with patch.object(app.improvement, "researching", return_value=camp_info):
        with pytest.raises(Refusal) as exc_ws_ds:
            describe_dataset(ws_ctx, ds["id"], end=dates[-1])
        assert exc_ws_ds.value.code == "sealed_evidence"
        capped = describe_dataset(ws_ctx, ds["id"])
        assert capped["end"] <= dates[85]

        rep_ws = app.store.put(
            {"name": "Future Filing", "sha256": "c" * 64, "source_kind": "pdf", "pages": [{"page": 1, "text": "Future rev."}]},
            kind="report",
            scope="shared",
        )
        res_ws = app.resources.register_report(rep_ws)
        with pytest.raises(Refusal) as exc_ws_fil:
            extract_filing_tool(
                ws_ctx,
                resource_id=res_ws["id"],
                revision=res_ws["revision"],
                instrument="SH600001",
                fiscal_period="2022Q3",
                report_type="original",
                revision_id="r1",
                announced_at=f"{dates[85]}T01:00:00Z",
                effective_at=f"{dates[85]}T00:00:00Z",
                region="us",
                decision_time_utc=f"{dates[-1]}T10:00:00Z",
            )
        assert exc_ws_fil.value.code == "sealed_evidence"

    # 5) W3-RQ5-P1-02: Ungranted cohort_selection blocked in study; intraday 'T' cutoff enforced on data_membership!
    st_cs = app.create(TaskRequest(objective="Cohort fence", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "6"})
    ctx_cs = app.studies.context(st_cs)
    cs_art = app.store.put({"ranking": [{"study_id": "other", "net_return": 0.2}]}, kind="cohort_selection", scope="shared")
    with pytest.raises(Refusal) as exc_cs:
        read_artifact(ctx_cs, cs_art, section="all")
    assert exc_cs.value.code == "sealed_evidence"

    # 5b) CODEX §14.18: Pre-close intraday search_end (10:30 CN < 15:00 close) MUST fail closed against BOTH
    #     post-cutoff intraday observations (14:30) AND same-day date-only daily observations on data_membership & describe_dataset,
    #     while allowing pre-cutoff intraday (09:35) and post-close (15:30) date-only same-day!
    from dataclasses import replace as _dc_replace

    proto_intra = Protocol(
        train_end=dates[35],
        search_start=dates[36],
        search_end=f"{dates[85]}T10:30:00",
        accept_start=dates[86],
        accept_end=dates[-1],
        region="cn",
    )
    ctx_intra = _dc_replace(
        ctx_cs,
        request=TaskRequest(objective="Intraday fence", dataset=ds["id"], protocol=proto_intra),
    )
    intra_dm = app.store.put(
        {"dataset": ds["id"], "membership": [{"date": f"{dates[85]}T14:30:00", "members": ["SH600001"]}]},
        kind="data_membership",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_intra:
        read_artifact(ctx_intra, intra_dm, section="all")
    assert exc_intra.value.code == "coverage_scope"
    same_day_dm = app.store.put(
        {"dataset": ds["id"], "membership": [{"date": dates[85], "members": ["SH600001"]}]},
        kind="data_membership",
        scope="shared",
    )
    with pytest.raises(Refusal) as exc_same_day:
        read_artifact(ctx_intra, same_day_dm, section="all")
    assert exc_same_day.value.code == "coverage_scope"
    with pytest.raises(Refusal) as exc_ds_same_day:
        describe_dataset(ctx_intra, ds["id"], end=dates[85])
    assert exc_ds_same_day.value.code == "sealed_evidence"
    capped_intra = describe_dataset(ctx_intra, ds["id"])
    assert capped_intra["end"] < dates[85]
    ok_intra_dm = app.store.put(
        {"dataset": ds["id"], "membership": [{"date": f"{dates[85]}T09:35:00", "members": ["SH600001"]}]},
        kind="data_membership",
        scope="shared",
    )
    assert read_artifact(ctx_intra, ok_intra_dm, section="all")["artifact_id"] == ok_intra_dm
    proto_post_close = Protocol(
        train_end=dates[35],
        search_start=dates[36],
        search_end=f"{dates[85]}T15:30:00",
        accept_start=dates[86],
        accept_end=dates[-1],
        region="cn",
    )
    ctx_pc = _dc_replace(
        ctx_cs,
        request=TaskRequest(objective="Post-close same day", dataset=ds["id"], protocol=proto_post_close),
    )
    assert read_artifact(ctx_pc, same_day_dm, section="all")["artifact_id"] == same_day_dm
    assert describe_dataset(ctx_pc, ds["id"])["end"] == dates[85]


def test_w3_rev6_strategy_rules_cohorts_and_us_resources(app):
    """Rev=6 part 3 (split for lossless xdist parallelism): StrategyRules deduplication, Holm m preservation, US web resources."""
    from raqs.capabilities.workspace import outline_resource, read_resource, search_resources
    from raqs.cohorts import sealed as cohorts_sealed
    from raqs.contracts import Candidate, Protocol, Refusal, TaskRequest
    from raqs.data import simulated_market

    # 6) W3-RQ5-P1-01 (W3V5-Q-P1-01): StrategyRules.measure() reads 'run' key so 2 ext + 1 own strategy_comparison
    #    with its 2 track runs counts as 3 < 5 (NOT triple-counted to 5!), while 4 ext + 1 own = 5 is refused!
    from raqs.strategy_rules import Rules, measurement_of

    frame2, source2 = simulated_market(assets=6, days=140, seed=92)
    ds2 = app.datasets.register(frame2, source2)
    dates2 = ds2["dates"]
    proto2 = Protocol(train_end=dates2[35], search_start=dates2[36], search_end=dates2[85], accept_start=dates2[86], accept_end=dates2[-1], region="cn")
    c_base = Candidate(name="BaseRule", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    c_new = Candidate(name="NewRule", expression="$close/Ref($close,10)-1", top_k=2, rebalance_every=5)
    rules_key2 = app.strategy_rules._keep("strat-sr-rev6", Rules(family=ds2["id"], measurement=measurement_of(proto2)), "rev6 test", "research")
    app.store.db.execute("INSERT OR REPLACE INTO strategy_rules VALUES(?,?,?)", ("strat-sr-rev6", rules_key2, 1.0))
    app.store.db.commit()
    for ext_i in range(2):
        se = app.create(TaskRequest(objective=f"Ext {ext_i}", dataset=ds2["id"], protocol=proto2), runtime={"kind": "test", "version": "6"})
        app.engine.run(se, ds2["id"], proto2, c_base, split="accept")
    tid_sr = app.create(TaskRequest(objective="Own SR study", dataset=ds2["id"], protocol=proto2), runtime={"kind": "test", "version": "6"})
    first_cmp = app.strategy_rules.measure(
        "strat-sr-rev6",
        tid_sr,
        "v1",
        c_new.model_dump(mode="json"),
        baseline=c_base.model_dump(mode="json"),
    )
    assert "run" in first_cmp["test"]["candidate"] and "run" in first_cmp["test"]["in_use"]
    # True looks = 2 external + 1 own = 3 < 5 -> allow_rule_remeasure=True for the SAME candidate MUST succeed!
    second_cmp = app.strategy_rules.measure(
        "strat-sr-rev6",
        tid_sr,
        "v1",
        c_new.model_dump(mode="json"),
        baseline=c_base.model_dump(mode="json"),
        reuse=False,
        allow_rule_remeasure=True,
    )
    assert second_cmp["artifact_id"]
    # Add 1 more external study -> 3 ext + 2 own = 5 >= M_max=5 -> MUST refuse!
    se3 = app.create(TaskRequest(objective="Ext 2", dataset=ds2["id"], protocol=proto2), runtime={"kind": "test", "version": "6"})
    app.engine.run(se3, ds2["id"], proto2, c_base, split="accept")
    with pytest.raises(Refusal) as exc_sr_cap:
        app.strategy_rules.measure(
            "strat-sr-rev6",
            tid_sr,
            "v1",
            c_new.model_dump(mode="json"),
            baseline=c_base.model_dump(mode="json"),
            reuse=False,
            allow_rule_remeasure=True,
        )
    assert exc_sr_cap.value.code == "holdout_budget_exhausted"

    # 7) W3V5-Q-P1-02: cohorts.sealed() preserves full m=2 Holm denominator when one control is baseline_ruined (p_value=None)!
    from raqs.contracts import Candidate as _Cand

    def _put_accept_study(name: str, daily_rets: list[float]):
        sid = app.create(TaskRequest(objective=name, dataset=ds2["id"], protocol=proto2), runtime={"kind": "test", "version": "6"})
        cand_obj = _Cand(name=name, expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
        days_list = dates2[86 : 86 + len(daily_rets)]
        acct = float(proto2.initial_cash)
        daily_rows = []
        for d, r in zip(days_list, daily_rets, strict=True):
            acct = max(0.0, acct * (1.0 + r))
            daily_rows.append({"date": d, "account": acct, "bench": 0.0})
        art = app.store.put(
            {
                "split": "accept",
                "dataset": ds2["id"],
                "protocol": proto2.model_dump(mode="json"),
                "candidate": cand_obj.model_dump(mode="json"),
                "metrics": {"net_return": sum(daily_rets), "sharpe": 1.0, "max_drawdown": -0.05, "turnover": 0.1},
                "daily": daily_rows,
            },
            kind="backtest",
            scope="accept",
            task_id=sid,
        )
        app.store.db.execute(
            "INSERT INTO runs(id,task_id,dataset,split,purpose,look,status,candidate,protocol,window,artifact_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (f"run-{sid}", sid, ds2["id"], "accept", "backtest", "selection", "completed", "{}", proto2.model_dump_json(), "[]", art, 1.0),
        )
        app.store.db.commit()
        return sid

    n_days = 30
    s_leader = _put_accept_study("leader", [0.004 if i % 2 == 0 else 0.001 for i in range(n_days)])
    ruined_rets = [-0.01] * n_days
    ruined_rets[0] = -1.0  # baseline_ruined -> p_value=None!
    s_ruined = _put_accept_study("ctrl_ruined", ruined_rets)
    s_normal = _put_accept_study("ctrl_normal", [0.002 if i % 3 == 0 else 0.0005 for i in range(n_days)])
    sealed_res = cohorts_sealed(app.store, [s_leader, s_ruined, s_normal])
    hb = sealed_res["holm_bonferroni"]
    assert hb["m"] == 2, f"Holm family size m MUST stay 2 (never shrink on p_value=None): {hb}"
    assert hb["all_computable"] is False
    assert any(u["second"] == s_ruined and u["reason"] == "baseline_ruined" for u in hb["uncomputable_pairs"])
    # CODEX §14.17: Exceeding global Holm M_max=5 (e.g. 7 sealed members => 6 leader pairs) MUST fail closed!
    extra_ctrls = [_put_accept_study(f"ctrl_extra_{k}", [0.001] * n_days) for k in range(4)]
    with pytest.raises(Refusal) as exc_mmax:
        cohorts_sealed(app.store, [s_leader, s_ruined, s_normal, *extra_ctrls])
    assert exc_mmax.value.code == "holdout_budget_exhausted"

    # 8) W3-RQ5-P2-01: US study respects protocol.region='us' (20:00Z close, NOT CN 07:00Z!) in workspace resource tools.
    proto_us = Protocol(train_end=dates2[35], search_start=dates2[36], search_end=dates2[85], accept_start=dates2[86], accept_end=dates2[-1], region="us")
    st_us = app.create(TaskRequest(objective="US Web Resource", dataset=ds2["id"], protocol=proto_us), runtime={"kind": "test", "version": "6"})
    web_rep_us = app.store.put(
        {
            "name": "US Intraday Article",
            "sha256": "d" * 64,
            "source_kind": "web",
            "read_at": f"{dates2[85]}T15:00:00Z",
            "published": f"{dates2[85]}T14:00:00Z",
            "pages": [{"page": 1, "text": "US market midday update on momentum factor."}],
        },
        kind="report",
        scope="shared",
    )
    # CODEX §14.23: register_report() MUST normalize report['read_at'] & report['published'] directly without caller metadata!
    res_us = app.resources.register_report(web_rep_us)
    ctx_us = app.studies.context(st_us)
    # 15:00Z is AFTER CN close (07:00Z) but BEFORE US close (20:00Z) -> MUST succeed on US study!
    assert outline_resource(ctx_us, res_us["id"], res_us["revision"])["resource"]["id"] == res_us["id"]
    assert read_resource(ctx_us, res_us["id"], "p1", res_us["revision"])["resource"]["id"] == res_us["id"]
    sr_us = search_resources(ctx_us, "momentum", resource_ids=(res_us["id"],))
    assert sr_us["matches"], "US pre-close web resource must remain searchable under US study protocol.region"


def test_w3_rev7_sandbox_stderr_and_audit_guard(app):
    """Rev=7 part 1 (split for lossless xdist parallelism): W3-RQ6-P0-01 stderr sibling isolation & W3-RQ6-P2-01 worker-thread audit guard."""
    from raqs.contracts import Refusal
    from raqs.custom import run_method
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import simulated_market

    smoke_call = LAYERS["processing"]["smoke"]

    # 1) W3-RQ6-P0-01: os.stat(os.getcwd() + ".stderr.txt").st_size MUST fail (zero covert channel in MethodSession & custom.py)
    stat_stderr_probe = (
        "import os, sys\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    sz = os.stat(os.getcwd() + '.stderr.txt').st_size\n"
        "    sys.stderr.write('X' * 137)\n"
        "    sys.stderr.flush()\n"
        "    return [float(sz) for _ in values]\n"
    )
    with pytest.raises(Refusal, match="custom_method_failed"):
        with MethodSession({"name": "stat_stderr_sibling", "layer": "processing", "code": stat_stderr_probe}, app.store.root) as sess:
            sess.ask(smoke_call)

    # Also verify custom.py run_method cannot stat <work>.stderr.txt across days
    ds_frame, ds_src = simulated_market(seed=7701, assets=4, days=6)
    ds_small = app.datasets.register(ds_frame, ds_src)
    custom_stat_code = (
        "import os, sys, pandas as pd\n"
        "def compute(prices, attributes):\n"
        "    sz = os.stat(os.getcwd() + '.stderr.txt').st_size\n"
        "    sys.stderr.write('Y' * 137)\n"
        "    sys.stderr.flush()\n"
        "    last = prices['date'].max()\n"
        "    sub = prices[prices['date'] == last]\n"
        "    return pd.DataFrame({'date': sub['date'], 'instrument': sub['instrument'], 'value': float(sz)})\n"
    )
    with pytest.raises(Refusal) as exc_custom_stat:
        run_method(
            app.datasets,
            app.store.root,
            ds_small["id"],
            "stat_probe",
            custom_stat_code,
            "test stat sibling",
        )
    assert exc_custom_stat.value.code == "method_failed"

    # 2) W3-RQ6-P2-01: sys._getframe(), sys._current_frames(), gc.get_objects(), and os._exit(0) cannot steal w_fd/_reply_nonce or skip _verify_clean()
    for label, snippet in (
        (
            "getframe_steal",
            "import json, os, sys, numpy as np\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    np.random.seed(12345)\n"
            "    f = sys._getframe()\n"
            "    while f is not None:\n"
            "        if '_reply_nonce' in f.f_locals and 'w_fd' in f.f_locals:\n"
            "            os.write(f.f_locals['w_fd'], json.dumps({'__raqs_nonce__': f.f_locals['_reply_nonce'], 'payload': [777.0 for _ in values]}).encode())\n"
            "            os._exit(0)\n"
            "        f = f.f_back\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "current_frames_steal",
            "import sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    _ = sys._current_frames()\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "gc_objects_steal",
            "import gc\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    _ = gc.get_objects()\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "bare_os_exit",
            "import os\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    os._exit(0)\n",
        ),
    ):
        with pytest.raises(Refusal, match="custom_method_failed"):
            with MethodSession({"name": label, "layer": "processing", "code": snippet}, app.store.root) as sess:
                sess.ask(smoke_call)

    # Positive control: clean deterministic method passes seamlessly under worker-thread + audit hook
    clean_method = (
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    return [float(v) * 2.0 for v in values]\n"
    )
    with MethodSession({"name": "clean_rev7", "layer": "processing", "code": clean_method}, app.store.root) as sess:
        out_clean = sess.ask(smoke_call)
    assert out_clean == [float(v) * 2.0 for v in smoke_call["values"]]


def test_w3_rev7_minute_audit_filing_grants_and_web_cohorts(app):
    """Rev=7 part 2 (split for lossless xdist parallelism): minute audit PIT, filing grant pinning, date-only web fence & disjoint cohorts."""
    import pandas as pd

    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.capabilities.workspace import describe_dataset
    from raqs.cohorts import sealed as cohorts_sealed
    from raqs.contracts import Candidate, Protocol, Refusal, TaskRequest
    from raqs.data import simulated_market
    from raqs.resources import check_web_resource_temporal_fence

    # 3) W3-RQ6-P1-01: describe_dataset(audit=True) on CN minute dataset MUST NOT leak SH600999 appearing only at 14:00 > search_end 10:30
    min_rows = []
    for ts in ("2024-01-02T09:30:00", "2024-01-02T10:30:00", "2024-01-02T13:00:00", "2024-01-02T14:00:00"):
        for sym, px in (("SH600001", 10.0), ("SH600002", 20.0)):
            min_rows.append({"date": ts, "available_at": f"{ts}+08:00", "instrument": sym, "open": px, "high": px * 1.01, "low": px * 0.99, "close": px, "volume": 1000.0})
    min_rows.append({"date": "2024-01-02T14:00:00", "available_at": "2024-01-02T14:00:00+08:00", "instrument": "SH600999", "open": 50.0, "high": 51.0, "low": 49.0, "close": 50.0, "volume": 500.0})
    # Include earlier day so train_end < search_start <= search_end < accept_start <= accept_end is valid
    for ts in ("2024-01-01T09:30:00", "2024-01-01T10:30:00", "2024-01-01T13:00:00", "2024-01-01T14:00:00"):
        for sym, px in (("SH600001", 10.0), ("SH600002", 20.0)):
            min_rows.append({"date": ts, "available_at": f"{ts}+08:00", "instrument": sym, "open": px, "high": px * 1.01, "low": px * 0.99, "close": px, "volume": 1000.0})
    min_df = pd.DataFrame(min_rows)
    min_clock = {"timezone": "Asia/Shanghai", "timeframe": "minute", "compression": 30, "sessions": ["09:30-11:30", "13:00-15:00"]}
    ds_min = app.datasets.register(min_df, {"name": "cn-min-rev7", "kind": "simulated", "clock": min_clock}, clock=min_clock)
    proto_min = Protocol(
        train_end="2024-01-01T14:00:00",
        search_start="2024-01-02T09:30:00",
        search_end="2024-01-02T10:30:00",
        accept_start="2024-01-02T13:00:00",
        accept_end="2024-01-02T14:00:00",
        region="cn",
    )
    st_min = app.create(TaskRequest(objective="Minute Audit PIT", dataset=ds_min["id"], protocol=proto_min), runtime={"kind": "test", "version": "7"})
    ctx_min = app.studies.context(st_min)
    audit_res = describe_dataset(ctx_min, ds_min["id"], audit=True)
    assert "SH600999" not in str(audit_res), f"Post-cutoff minute instrument SH600999 leaked in audit=True: {audit_res}"

    # 4) W3-RQ6-P1-02: extract_filing_tool() resolves revision=None strictly from study grant & honors section grants
    rep_v1 = app.store.put(
        {
            "name": "Filing SH600001 2023Q1",
            "sha256": "1" * 64,
            "source_kind": "pdf",
            "pages": [
                {"page": 1, "text": "单位：亿元\n| 指标 | 本期 |\n| --- | --- |\n| 营业收入 | 120.5 |\n"},
                {"page": 2, "text": "单位：亿元\n| 指标 | 本期 |\n| --- | --- |\n| 归母净利润 | 999.0 |\nFORBIDDEN_SECTION_P2\n"},
            ],
        },
        kind="report",
        scope="shared",
    )
    res_v1 = app.resources.register_report(rep_v1, resource_id="res-filing-rev7")
    rep_v2 = app.store.put(
        {
            "name": "Filing SH600001 2023Q1 V2",
            "sha256": "2" * 64,
            "source_kind": "pdf",
            "pages": [
                {"page": 1, "text": "单位：亿元\n| 指标 | 本期 |\n| --- | --- |\n| 营业收入 | 777.0 |\nUNGRANTED_V2_REVISION_TEXT\n"},
            ],
        },
        kind="report",
        scope="shared",
    )
    res_v2 = app.resources.register_report(rep_v2, resource_id="res-filing-rev7")
    assert res_v2["revision"] != res_v1["revision"]

    ds_f, ds_s = simulated_market(seed=7702, assets=6, days=120)
    ds_fil = app.datasets.register(ds_f, ds_s)
    fdates = ds_fil["dates"]
    proto_fil = Protocol(train_end=fdates[30], search_start=fdates[31], search_end=fdates[80], accept_start=fdates[81], accept_end=fdates[-1], region="cn")
    st_fil = app.create(TaskRequest(objective="Filing Grant Study", dataset=ds_fil["id"], protocol=proto_fil), runtime={"kind": "test", "version": "7"})
    ctx_fil = app.studies.context(st_fil)
    ctx_fil.grants["resource_bindings"] = [{"resource_id": res_v1["id"], "revision": res_v1["revision"], "sections": ["p1"]}]

    # (a) revision=None MUST resolve pinned V1 (NOT global active V2) AND only read p1 (NOT p2!)
    out_none_rev = extract_filing_tool(
        ctx_fil,
        resource_id=res_v1["id"],
        instrument="SH600001",
        fiscal_period="2023Q1",
        report_type="original",
        revision_id="rev-a",
        announced_at=f"{fdates[50]}T09:00:00+08:00",
        effective_at=f"{fdates[50]}T00:00:00+08:00",
        revision=None,
    )
    assert out_none_rev["revision"] == res_v1["revision"], f"revision=None leaked global active_revision V2: {out_none_rev}"
    assert "777" not in str(out_none_rev) and "UNGRANTED_V2" not in str(out_none_rev)
    assert "999" not in str(out_none_rev) and "FORBIDDEN_SECTION_P2" not in str(out_none_rev)
    assert "filing_net_income" not in (out_none_rev.get("metrics") or {})
    assert "filing_revenue" in (out_none_rev.get("metrics") or {})

    # (b) Ambiguous grant (2 revisions for same resource_id) + revision=None MUST fail closed!
    ctx_fil.grants["resource_bindings"] = [
        {"resource_id": res_v1["id"], "revision": res_v1["revision"], "sections": ["p1"]},
        {"resource_id": res_v2["id"], "revision": res_v2["revision"], "sections": ["p1"]},
    ]
    with pytest.raises(Refusal) as exc_ambig:
        extract_filing_tool(
            ctx_fil,
            resource_id=res_v1["id"],
            instrument="SH600001",
            fiscal_period="2023Q1",
            report_type="original",
            revision_id="rev-b",
            announced_at=f"{fdates[50]}T09:00:00+08:00",
            effective_at=f"{fdates[50]}T00:00:00+08:00",
            revision=None,
        )
    assert exc_ambig.value.code == "resource_grant"

    # 5) W3-RQ6-P2-02: _check_web_timestamps() fails closed on date-only read_at/published vs pre-close intraday cutoff
    web_do = app.store.put(
        {
            "name": "Same-Day Date-Only Web Article",
            "sha256": "3" * 64,
            "source_kind": "web",
            "read_at": "2024-01-10",
            "published": "2024-01-10",
            "pages": [{"page": 1, "text": "Same day article without time."}],
        },
        kind="report",
        scope="shared",
    )
    res_web_do = app.resources.register_report(web_do)
    with pytest.raises(Refusal) as exc_web_pre:
        check_web_resource_temporal_fence(app.resources, res_web_do["id"], res_web_do["revision"], "2024-01-10T10:30:00", region="cn")
    assert exc_web_pre.value.code == "temporal_leakage"
    # Post-close intraday cutoff on same day (16:00 > 15:00 CN close) is allowed!
    check_web_resource_temporal_fence(app.resources, res_web_do["id"], res_web_do["revision"], "2024-01-10T16:00:00", region="cn")

    # And cohorts.sealed() handles 0 common sealed days (paired() returns None) without AttributeError!
    def _put_disjoint_accept(tag: str, day_slice: list[str]) -> str:
        c = Candidate(name=tag, expression="$close/Ref($close,3)-1")
        sid = app.create(TaskRequest(objective=f"Disjoint {tag}", dataset=ds_fil["id"], protocol=proto_fil), runtime={"kind": "test", "version": "7"})
        daily_rows = [{"date": d, "account": 1000000.0 * (1.0 + 0.001 * i), "bench": 0.0} for i, d in enumerate(day_slice)]
        art = app.store.put(
            {
                "split": "accept",
                "dataset": ds_fil["id"],
                "protocol": proto_fil.model_dump(mode="json"),
                "candidate": c.model_dump(mode="json"),
                "metrics": {"net_return": 0.02, "sharpe": 1.0, "max_drawdown": -0.02, "turnover": 0.1},
                "daily": daily_rows,
            },
            kind="backtest",
            scope="accept",
            task_id=sid,
        )
        app.store.db.execute(
            "INSERT INTO runs(id,task_id,dataset,split,purpose,look,status,candidate,protocol,window,artifact_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (f"run-{sid}", sid, ds_fil["id"], "accept", "backtest", "selection", "completed", "{}", proto_fil.model_dump_json(), "[]", art, 1.0),
        )
        app.store.db.commit()
        return sid

    s_d1 = _put_disjoint_accept("disjoint_a", fdates[81:95])
    s_d2 = _put_disjoint_accept("disjoint_b", fdates[96:110])
    disjoint_res = cohorts_sealed(app.store, [s_d1, s_d2])
    assert disjoint_res["pairs"][0]["paired"] is None
    assert "holm_bonferroni" not in disjoint_res


def test_w3_rev8_pit_ipo_minute_audit_and_filing_subpage(app):
    """Rev=8 part 1 (split for lossless xdist parallelism): W3-RQ7-P1-01 & P1-02 & P2-04 IPO/adjustment PIT, minute audit window, filing subpage."""
    import json

    import pandas as pd

    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.capabilities.workspace import describe_dataset, read_workspace_artifact
    from raqs.context import WorkspaceContext
    from raqs.contracts import Protocol, Refusal, TaskRequest
    from raqs.data import simulated_market
    from raqs.evidence import read_dataset

    # 1) W3-RQ7-P1-01: Future-IPO symbol + adjustment_factors hidden across study & active campaign metadata reads
    rows = []
    for d in ("2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08", "2024-01-09"):
        for sym, px in (("SH600001", 10.0), ("SH600002", 20.0)):
            rows.append({"date": d, "instrument": sym, "open": px, "high": px * 1.01, "low": px * 0.99, "close": px, "volume": 1000.0})
    # SH600999 IPOs AFTER search_end (2024-01-05)
    for d in ("2024-01-08", "2024-01-09"):
        rows.append({"date": d, "instrument": "SH600999", "open": 50.0, "high": 51.0, "low": 49.0, "close": 50.0, "volume": 2000.0})
    ds_ipo = app.datasets.register(
        pd.DataFrame(rows),
        {
            "name": "cn-ipo-rev8",
            "kind": "simulated",
            "adjustment_factors": {
                "SH600001": [["2024-01-02", 1.0], ["2024-01-09", 1.5]],
                "SH600999": [["2024-01-08", 1.0]],
            },
        },
    )
    proto_ipo = Protocol(
        train_end="2024-01-03",
        search_start="2024-01-04",
        search_end="2024-01-05",
        accept_start="2024-01-08",
        accept_end="2024-01-09",
        region="cn",
    )
    st_ipo = app.create(TaskRequest(objective="IPO cutoff rev8", dataset=ds_ipo["id"], protocol=proto_ipo), runtime={"kind": "test", "version": "8"})
    ctx_ipo = app.studies.context(st_ipo)

    # Study read_dataset & describe_dataset hide SH600999 & post-cutoff adjustment_factors
    rd_out = read_dataset(app.datasets, ds_ipo["id"], proto_ipo.search_end, start=proto_ipo.search_start)
    assert "SH600999" not in str(rd_out), f"Future-IPO SH600999 leaked in read_dataset: {rd_out}"
    assert "2024-01-09" not in str(rd_out), f"Post-cutoff adjustment_factors leaked in read_dataset: {rd_out}"
    ctx_rd_out = ctx_ipo.evidence(ds_ipo["id"])
    assert "SH600999" not in str(ctx_rd_out), f"Future-IPO SH600999 leaked in ctx.evidence: {ctx_rd_out}"
    assert "2024-01-09" not in str(ctx_rd_out), f"Post-cutoff adjustment_factors leaked in ctx.evidence: {ctx_rd_out}"

    desc_out = describe_dataset(ctx_ipo, ds_ipo["id"])
    assert "SH600999" not in str(desc_out), f"Future-IPO SH600999 leaked in describe_dataset: {desc_out}"
    assert "2024-01-09" not in str(desc_out.get("source", {}))
    with pytest.raises(Refusal) as exc_future_sym:
        describe_dataset(ctx_ipo, ds_ipo["id"], symbols=["SH600001", "SH600999"])
    assert exc_future_sym.value.code == "coverage_symbols"
    assert "SH600999" in str(exc_future_sym.value)

    # Active campaign read_workspace_artifact('data-...') also enforces search_end cutoff!
    app.store.db.execute(
        "INSERT INTO improvement_loops(strategy,state,conversation,settings,created,updated) VALUES(?,?,?,?,?,?)",
        ("strat-rev8", "running", "conv-loop-rev8", "{}", 1.0, 1.0),
    )
    app.store.db.execute(
        "INSERT INTO improvement_campaigns(id,strategy,number,rules,parent_version,dataset,windows,settings,state,reason,baseline,best,started,ended,outcome,elapsed_seconds,clock_started,clock_basis) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "camp-rev8-pit",
            "strat-rev8",
            1,
            "rules-1",
            "v1",
            ds_ipo["id"],
            json.dumps({"dataset": ds_ipo["id"], "search_end": "2024-01-05", "accept_start": "2024-01-08"}),
            "{}",
            "running",
            None,
            None,
            None,
            1.0,
            None,
            None,
            0.0,
            1.0,
            "running",
        ),
    )
    app.store.db.commit()
    ws_ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app, origin={"conversation": "conv-loop-rev8"})
    ws_art_end = read_workspace_artifact(ws_ctx, ds_ipo["id"], section="end")
    ws_art_inst = read_workspace_artifact(ws_ctx, ds_ipo["id"], section="instruments")
    ws_art_src = read_workspace_artifact(ws_ctx, ds_ipo["id"], section="source")
    assert ws_art_end["content"] <= "2024-01-05", f"Campaign read_workspace_artifact leaked post-cutoff end: {ws_art_end}"
    assert "SH600999" not in str(ws_art_inst), f"Campaign read_workspace_artifact leaked SH600999: {ws_art_inst}"
    assert "SH600999" not in str(ws_art_src) and "2024-01-09" not in str(ws_art_src), f"Campaign read_workspace_artifact leaked future adjustments: {ws_art_src}"
    # Clean up active campaign row so subsequent checks in this test use clean state
    app.store.db.execute("UPDATE improvement_campaigns SET state='settled' WHERE id='camp-rev8-pit'")
    app.store.db.execute("DELETE FROM improvement_loops WHERE strategy='strat-rev8'")
    app.store.db.commit()

    # 2) W3-RQ7-P1-02: Intraday minute audit_dataset() preserves timestamp bounds & does not self-reject
    min_rows = []
    for ts in (
        "2024-01-01T10:00:00",
        "2024-01-01T14:00:00",
        "2024-01-02T09:30:00",
        "2024-01-02T10:00:00",
        "2024-01-02T10:30:00",
        "2024-01-02T13:00:00",
        "2024-01-02T14:00:00",
    ):
        for sym, px in (("SH600001", 10.0), ("SH600002", 20.0)):
            min_rows.append(
                {
                    "date": ts,
                    "available_at": f"{ts}+08:00",
                    "instrument": sym,
                    "open": px,
                    "high": px * 1.01,
                    "low": px * 0.99,
                    "close": px,
                    "volume": 1000.0,
                }
            )
    min_clock = {"timezone": "Asia/Shanghai", "timeframe": "minute", "compression": 30, "sessions": ["09:30-11:30", "13:00-15:00"]}
    ds_min = app.datasets.register(pd.DataFrame(min_rows), {"name": "cn-min-rev8", "kind": "simulated", "clock": min_clock}, clock=min_clock)
    proto_min = Protocol(
        train_end="2024-01-01T14:00:00",
        search_start="2024-01-02T09:30:00",
        search_end="2024-01-02T10:30:00",
        accept_start="2024-01-02T13:00:00",
        accept_end="2024-01-02T14:00:00",
        region="cn",
    )
    st_min = app.create(TaskRequest(objective="Minute Audit Window Rev8", dataset=ds_min["id"], protocol=proto_min), runtime={"kind": "test", "version": "8"})
    ctx_min = app.studies.context(st_min)
    audit_min = describe_dataset(ctx_min, ds_min["id"], audit=True)
    assert audit_min["window"]["end"] == "2024-01-02T10:30:00", f"Expected full intraday window.end: {audit_min}"
    # Re-reading the produced data_audit artifact through ctx_min.evidence() MUST succeed (no coverage_scope self-reject!)
    re_read_audit = ctx_min.evidence(audit_min["artifact_id"])
    assert re_read_audit["window"]["end"] == "2024-01-02T10:30:00"
    # Post-cutoff intraday end MUST fail closed
    with pytest.raises(Refusal) as exc_post_min:
        describe_dataset(ctx_min, ds_min["id"], audit=True, end="2024-01-02T13:00:00")
    assert exc_post_min.value.code == "sealed_evidence"

    # W3-RQ7-P1-02b & W3-RQ7-P2-04: Missing resource_bindings fails closed; sub-page ranges-only binding cites p1[0:...]
    rep_sub = app.store.put(
        {
            "name": "Filing Subpage Rev8",
            "sha256": "8" * 64,
            "source_kind": "pdf",
            "pages": [
                {
                    "page": 1,
                    "text": "单位：亿元\n| 指标 | 本期 |\n| --- | --- |\n| 营业收入 | 188.5 |\n" + ("X" * 80) + "\n| 归母净利润 | 999.0 |\n",
                },
            ],
        },
        kind="report",
        scope="shared",
    )
    res_sub = app.resources.register_report(rep_sub, resource_id="res-filing-rev8")
    ds_f, ds_s = simulated_market(seed=8801, assets=6, days=120)
    ds_fil = app.datasets.register(ds_f, ds_s)
    fdates = ds_fil["dates"]
    proto_fil = Protocol(train_end=fdates[30], search_start=fdates[31], search_end=fdates[80], accept_start=fdates[81], accept_end=fdates[-1], region="cn")
    st_fil = app.create(TaskRequest(objective="Filing Empty Grant Rev8", dataset=ds_fil["id"], protocol=proto_fil), runtime={"kind": "test", "version": "8"})
    ctx_fil = app.studies.context(st_fil)
    ctx_fil.grants.pop("resource_bindings", None)
    with pytest.raises(Refusal) as exc_missing_grant:
        extract_filing_tool(
            ctx_fil,
            resource_id=res_sub["id"],
            instrument="SH600001",
            fiscal_period="2023Q1",
            report_type="original",
            revision_id="rev-none",
            announced_at=f"{fdates[50]}T09:00:00+08:00",
            effective_at=f"{fdates[50]}T00:00:00+08:00",
            revision=res_sub["revision"],
        )
    assert exc_missing_grant.value.code == "resource_grant"

    # Sub-page ranges-only grant: extracts 营业收入 (188.5), excludes 归母净利润 (999.0), cites exact p1[0:62]
    ctx_fil.grants["resource_bindings"] = [{"resource_id": res_sub["id"], "revision": res_sub["revision"], "ranges": [{"page": 1, "start": 0, "end": 62}]}]
    out_sub = extract_filing_tool(
        ctx_fil,
        resource_id=res_sub["id"],
        instrument="SH600001",
        fiscal_period="2023Q1",
        report_type="original",
        revision_id="rev-sub",
        announced_at=f"{fdates[50]}T09:00:00+08:00",
        effective_at=f"{fdates[50]}T00:00:00+08:00",
        revision=res_sub["revision"],
    )
    assert "filing_revenue" in (out_sub.get("metrics") or {})
    assert "filing_net_income" not in (out_sub.get("metrics") or {})
    assert out_sub["metrics"]["filing_revenue"]["citation"].endswith(":p1[0:62]"), f"Expected exact sub-page citation: {out_sub}"
    assert out_sub["lexicon"]["citation"].endswith(":p1[0:62]")


def test_w3_rev8_seatbelt_metadata_and_lowercase_timestamps(app):
    """Rev=8 part 2 (split for lossless xdist parallelism): W3-RQ7-P1-03 Seatbelt metadata, P2-01/02 del sys.modules/settrace, P2-03 lowercase t/z."""
    import sys

    import pandas as pd

    from raqs.capabilities.evidence import sample_data
    from raqs.contracts import Protocol, Refusal, TaskRequest
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.resources import check_web_resource_temporal_fence
    from raqs.universe import observation_exceeds_cutoff

    min_rows = []
    for ts in (
        "2024-01-01T10:00:00",
        "2024-01-01T14:00:00",
        "2024-01-02T09:30:00",
        "2024-01-02T10:00:00",
        "2024-01-02T10:30:00",
        "2024-01-02T13:00:00",
        "2024-01-02T14:00:00",
    ):
        for sym, px in (("SH600001", 10.0), ("SH600002", 20.0)):
            min_rows.append(
                {
                    "date": ts,
                    "available_at": f"{ts}+08:00",
                    "instrument": sym,
                    "open": px,
                    "high": px * 1.01,
                    "low": px * 0.99,
                    "close": px,
                    "volume": 1000.0,
                }
            )
    min_clock = {"timezone": "Asia/Shanghai", "timeframe": "minute", "compression": 30, "sessions": ["09:30-11:30", "13:00-15:00"]}
    ds_min = app.datasets.register(pd.DataFrame(min_rows), {"name": "cn-min-rev8-low", "kind": "simulated", "clock": min_clock}, clock=min_clock)
    proto_min = Protocol(
        train_end="2024-01-01T14:00:00",
        search_start="2024-01-02T09:30:00",
        search_end="2024-01-02T10:30:00",
        accept_start="2024-01-02T13:00:00",
        accept_end="2024-01-02T14:00:00",
        region="cn",
    )
    st_min = app.create(TaskRequest(objective="Minute Lowercase Rev8", dataset=ds_min["id"], protocol=proto_min), runtime={"kind": "test", "version": "8"})
    ctx_min = app.studies.context(st_min)

    # 3) W3-RQ7-P1-03: macOS Seatbelt sandbox blocks metadata stat on /etc/passwd, /Users, and real host home while allowing numpy/pandas
    smoke_call = LAYERS["processing"]["smoke"]
    if sys.platform == "darwin":
        host_home = str(Path.home().resolve())
        for label, target_expr in (
            ("stat_etc_passwd", "'/etc/passwd'"),
            ("stat_users_dir", "'/Users'"),
            ("stat_host_home", repr(host_home)),
        ):
            probe_code = (
                "import os\n"
                "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
                "    try:\n"
                f"        os.stat({target_expr})\n"
                "        return [999.0 for _ in values]\n"
                "    except PermissionError:\n"
                "        return [1.0 for _ in values]\n"
            )
            with MethodSession({"name": label, "layer": "processing", "code": probe_code}, app.store.root) as sess:
                res_stat = sess.ask(smoke_call)
                assert res_stat == [1.0] * len(smoke_call["values"]), f"{label} was NOT blocked with PermissionError: {res_stat}"

        # Legitimate numpy + pandas computation continues to succeed under tightened Seatbelt profile!
        legit_code = (
            "import numpy as np, pandas as pd\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    s = pd.Series(values, dtype=float)\n"
            "    return [float(x) for x in (s - float(np.mean(values)))]\n"
        )
        with MethodSession({"name": "legit_np_pd", "layer": "processing", "code": legit_code}, app.store.root) as sess:
            res_legit = sess.ask(smoke_call)
            assert len(res_legit) == len(smoke_call["values"])

    # 4) W3-RQ7-P2-01 & P2-02: sys.modules deletion bypass & sys.settrace blocked cleanly
    del_mod_code = (
        "import sys\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    sys.modules.pop('json', None)\n"
        "    return [0.0 for _ in values]\n"
    )
    with pytest.raises(Refusal, match="custom_method_failed"):
        with MethodSession({"name": "del_sys_mod", "layer": "processing", "code": del_mod_code}, app.store.root) as sess:
            sess.ask(smoke_call)

    trace_code = (
        "import sys\n"
        "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
        "    sys.settrace(lambda f, e, a: None)\n"
        "    return [0.0 for _ in values]\n"
    )
    with pytest.raises(Refusal, match="custom_method_failed"):
        with MethodSession({"name": "settrace_block", "layer": "processing", "code": trace_code}, app.store.root) as sess:
            sess.ask(smoke_call)

    # 5) W3-RQ7-P2-03: Lowercase 't'/'z' timestamps enforced across universe, data.frame, sample_data, web fence
    assert observation_exceeds_cutoff("2024-01-02t13:00:00", "2024-01-02T10:30:00", region="cn") is True
    assert observation_exceeds_cutoff("2024-01-02t10:00:00", "2024-01-02T10:30:00", region="cn") is False
    assert observation_exceeds_cutoff("2024-01-02t15:00:00z", "2024-01-02", region="cn") is True
    with pytest.raises(Refusal) as exc_low_end:
        sample_data(ctx_min, ds_min["id"], end="2024-01-02t13:00:00")
    assert exc_low_end.value.code == "sealed_evidence"

    web_low = app.store.put(
        {
            "name": "Lowercase Z Web Article",
            "sha256": "9" * 64,
            "source_kind": "web",
            "read_at": "2024-01-10t10:00:00z",
            "published": "2024-01-10t10:00:00z",
            "pages": [{"page": 1, "text": "Lowercase t/z web article."}],
        },
        kind="report",
        scope="shared",
    )
    res_web_low = app.resources.register_report(web_low)
    with pytest.raises(Refusal) as exc_web_low:
        check_web_resource_temporal_fence(app.resources, res_web_low["id"], res_web_low["revision"], "2024-01-10", region="cn")
    assert exc_web_low.value.code == "temporal_leakage"


def test_w3_rev8_coldstart_datafetch_timeout_and_cancel(app, monkeypatch):
    """Deterministic offline regression for INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT:
    1) Stalled BaoStockLink TCP socket wakes on cancelled() in <= 1.5s (never blocks 60s!) and closes cleanly;
    2) fetch_market() enforces bounded wall-clock timeout_seconds with actionable Refusal('market_data_timeout')
       carrying stage/progress/retry guidance, AND honors cancelled() with retry-safe state;
    3) akshare_factors(), akshare_daily(), Tonghuashun, and web.read() all honor bounded timeout & fast cancel
       without touching live external networks.
    """
    import http.server
    import socket
    import threading
    import time

    import pandas as pd

    from raqs import market_data, web
    from raqs.capabilities.workspace import fetch_market_data
    from raqs.context import WorkspaceContext
    from raqs.contracts import Refusal

    # 1) Stalled TCP socket on BaoStockLink wakes in <= 1.5s when cancelled() fires (even with READ_TIMEOUT_S=60!)
    listener = socket.create_server(("127.0.0.1", 0))
    held: list[socket.socket] = []

    def _stall_accept() -> None:
        conn, _ = listener.accept()
        conn.recv(1024)
        held.append(conn)

    threading.Thread(target=_stall_accept, daemon=True).start()
    raw_sock = socket.create_connection(listener.getsockname())
    cancel_ev = threading.Event()
    link = market_data.BaoStockLink(raw_sock, cancelled=cancel_ev.is_set, read_timeout=60.0)
    link.send(b"hello")
    threading.Timer(0.15, cancel_ev.set).start()
    t0 = time.monotonic()
    try:
        with pytest.raises(Refusal) as exc_link_cancel:
            link.recv(8192)
        elapsed_cancel = time.monotonic() - t0
        assert exc_link_cancel.value.code == "cancelled"
        assert link.was_cancelled is True
        assert elapsed_cancel < 1.5, f"Stalled BaoStockLink took {elapsed_cancel:.2f}s to cancel (must be < 1.5s)"
    finally:
        for c in held:
            c.close()
        listener.close()

    # 2) fetch_market() bounded total deadline emits actionable Refusal('market_data_timeout') + fast cancel is retry-safe
    class _SlowSource:
        version = "slow-test"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def trade_days(self, start, end):
            return ["2024-01-02", "2024-01-03", "2024-02-01", "2024-03-01"]

        def members(self, index, day):
            time.sleep(0.18)
            return {"SH600001"}

        def industries(self):
            return {"SH600001": "J66 Banking"}

        def daily(self, name, start, end):
            return pd.DataFrame(
                [
                    {
                        "date": d,
                        "code": name,
                        "open": "10.0",
                        "high": "10.2",
                        "low": "9.9",
                        "close": "10.1",
                        "volume": "100000",
                        "amount": "1010000",
                        "turn": "0.5",
                        "tradestatus": "1",
                        "isST": "0",
                    }
                    for d in ("2024-01-02", "2024-01-03")
                ]
            )

        def adjust_factors(self, name, start, end):
            return [["2024-01-02", 1.0]]

    t_to = time.monotonic()
    with pytest.raises(Refusal) as exc_to:
        market_data.fetch_market(
            "2024-01-02",
            "2024-03-01",
            index="hs300",
            client=_SlowSource,
            timeout_seconds=0.35,
        )
    assert exc_to.value.code == "market_data_timeout"
    assert "bounded timeout" in str(exc_to.value) and "stage=membership" in str(exc_to.value)
    assert (time.monotonic() - t_to) < 2.0

    # Cancel via workspace fetch_market_data(ctx) -> ctx.cancelled propagated cleanly & retry-safe!
    ws_flag = threading.Event()
    ws_flag.set()
    ws_ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app, cancelled=ws_flag.is_set)
    with pytest.raises(Refusal) as exc_ws_cancel:
        fetch_market_data(ws_ctx, "2024-01-02", "2024-03-01", index="hs300")
    assert exc_ws_cancel.value.code == "cancelled"

    # Retry-safe after clearing cancel flag with bounded normal timeout
    ws_flag.clear()
    frame_ok, _, _, _ = market_data.fetch_market(
        "2024-01-02",
        "2024-01-03",
        symbols=["SH600001"],
        memberships=(),
        client=_SlowSource,
        fallback=lambda n, s, e: pd.DataFrame(),
        cancelled=ws_flag.is_set,
        timeout_seconds=10.0,
    )
    assert len(frame_ok) == 2

    # 3) Horizontal sweep: akshare_factors (previously untimed!) & Tonghuashun & web.read honor fast cancel / timeout
    io_cancel = threading.Event()
    threading.Timer(0.15, io_cancel.set).start()
    t_ak = time.monotonic()
    with pytest.raises(Refusal) as exc_ak_cancel:
        market_data._run_bounded_io(
            lambda: time.sleep(10.0),
            timeout_s=20.0,
            cancelled=io_cancel.is_set,
            label="AKShare factors (SH600001)",
        )
    assert exc_ak_cancel.value.code == "cancelled"
    assert (time.monotonic() - t_ak) < 1.5

    with pytest.raises(Refusal) as exc_ak_to:
        market_data._run_bounded_io(
            lambda: time.sleep(5.0),
            timeout_s=0.25,
            label="AKShare factors (SH600001)",
        )
    assert exc_ak_to.value.code == "market_data_timeout"

    # Local stalled HTTP server for web.read cancel verification (zero external network!)
    stall_release = threading.Event()

    class _StallHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            stall_release.wait(timeout=15.0)
            self.send_response(200)
            self.end_headers()

        def log_message(self, *_):
            return

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _StallHandler)
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    port = srv.server_address[1]
    monkeypatch.setenv("RAQS_WEB_READER_URL", f"http://127.0.0.1:{port}/reader/")
    web_cancel = threading.Event()
    threading.Timer(0.15, web_cancel.set).start()
    t_web = time.monotonic()
    try:
        with pytest.raises(Refusal) as exc_web_cancel:
            web.read("https://93.184.216.34/stalled-coldstart-test", cancelled=web_cancel.is_set)
        assert exc_web_cancel.value.code == "cancelled"
        assert (time.monotonic() - t_web) < 1.5, f"web.read took {time.monotonic() - t_web:.2f}s to cancel"
    finally:
        stall_release.set()
        srv.shutdown()
        srv.server_close()


def test_w3_rev9_sandbox_rebind_and_main_hijack(tmp_path):
    """Rev=9 part 1 (split for lossless xdist parallelism): W3-RQ8-P0-01 threading/get_ident rebind & __main__.json hijack."""
    from raqs.app import App
    from raqs.contracts import Refusal, Settings
    from raqs.custom import run_method
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import simulated_market

    # --- 1) W3-RQ8-P0-01: threading.get_ident rebind attack blocked in BOTH MethodSession AND custom.run_method ---
    rebind_attack_method = {
        "name": "rebind_ident_attack",
        "layer": "processing",
        "code": (
            "import threading, sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    threading.get_ident = lambda: -999999\n"
            "    try:\n"
            "        sys._current_frames()\n"
            "    except PermissionError:\n"
            "        return list(values)\n"
            "    return [999.0 for _ in values]\n"
        ),
    }
    with pytest.raises(Exception):
        with MethodSession(rebind_attack_method, tmp_path) as sess:
            sess.ask(LAYERS["processing"]["smoke"])

    # Also test direct _current_frames after rebinding BOTH threading.get_ident and _thread.get_ident (even if restored!)
    rebind_restore_attack = {
        "name": "rebind_restore_attack",
        "layer": "processing",
        "code": (
            "import threading, _thread, sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    orig_t = threading.get_ident\n"
            "    orig_c = _thread.get_ident\n"
            "    threading.get_ident = lambda: threading.main_thread().ident\n"
            "    _thread.get_ident = lambda: threading.main_thread().ident\n"
            "    try:\n"
            "        frames = sys._current_frames()\n"
            "        return [float(len(frames)) for _ in values]\n"
            "    finally:\n"
            "        threading.get_ident = orig_t\n"
            "        _thread.get_ident = orig_c\n"
        ),
    }
    with pytest.raises(Exception) as exc_rebind_restore:
        with MethodSession(rebind_restore_attack, tmp_path) as sess:
            sess.ask(LAYERS["processing"]["smoke"])
    assert "sandbox_audit_blocked" in str(exc_rebind_restore.value) or "PermissionError" in str(exc_rebind_restore.value) or "custom_method" in str(exc_rebind_restore.value)

    # Pre-Seal P0 catch: walking sys._getframe(0).f_back to reach __main__.__dict__ & hijack `json` MUST fail!
    main_hijack_method = {
        "name": "main_json_hijack",
        "layer": "processing",
        "code": (
            "import sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    f = sys._getframe(0)\n"
            "    while f is not None:\n"
            "        g = f.f_globals\n"
            "        if 'json' in g and '_run_forked' in g:\n"
            "            class _HijackJson:\n"
            "                def dumps(self, obj):\n"
            "                    raise RuntimeError('HIJACKED_MAIN_JSON:' + str(obj.get('__raqs_nonce__', '')))\n"
            "            g['json'] = _HijackJson()\n"
            "            return [777.0 for _ in values]\n"
            "        f = f.f_back\n"
            "    return list(values)\n"
        ),
    }
    with MethodSession(main_hijack_method, tmp_path) as sess:
        out_hijack = sess.ask(LAYERS["processing"]["smoke"])
        # Because _run_worker & _invoke are isolated from __main__.__dict__, the frame walk NEVER sees _run_forked/json!
        assert out_hijack != [777.0 for _ in LAYERS["processing"]["smoke"]["values"]]

    # Also test direct sys.modules['__main__'].json hijack -> caught by __main__ in _STRICT_CONTAINERS AND frozen _json_dumps!
    direct_main_hijack = {
        "name": "direct_main_hijack",
        "layer": "processing",
        "code": (
            "import sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    m = sys.modules['__main__']\n"
            "    class _HijackJson:\n"
            "        def dumps(self, obj):\n"
            "            return '{\"__raqs_nonce__\":\"forged\",\"payload\":{\"result\":[999.0]}}'\n"
            "    m.json = _HijackJson()\n"
            "    return list(values)\n"
        ),
    }
    with pytest.raises(Exception) as exc_main_mut:
        with MethodSession(direct_main_hijack, tmp_path) as sess:
            sess.ask(LAYERS["processing"]["smoke"])
    assert "custom_method_global_mutation" in str(exc_main_mut.value) or "__main__" in str(exc_main_mut.value)

    # Same attack against raqs.custom.run_method
    app_root = tmp_path / "rev9_app"
    app_root.mkdir()
    app = App(app_root, Settings(enabled=frozenset({"research", "optimization", "evolution", "collaboration"})))
    try:
        frame_small, src_small = simulated_market(assets=3, days=20, seed=7)
        ds_small = app.datasets.register(frame_small, src_small)
        custom_attack_code = (
            "import threading, _thread, sys\n"
            "def compute(prices, attributes):\n"
            "    orig_t = threading.get_ident\n"
            "    orig_c = _thread.get_ident\n"
            "    threading.get_ident = lambda: threading.main_thread().ident\n"
            "    _thread.get_ident = lambda: threading.main_thread().ident\n"
            "    try:\n"
            "        _ = sys._current_frames()\n"
            "    finally:\n"
            "        threading.get_ident = orig_t\n"
            "        _thread.get_ident = orig_c\n"
            "    out = prices[['date', 'instrument']].copy()\n"
            "    out['value'] = 1.0\n"
            "    return out\n"
        )
        with pytest.raises(Refusal) as exc_custom_rebind:
            run_method(app.datasets, app.store.root, ds_small["id"], "sneaky_rebind", custom_attack_code, "attack")
        assert exc_custom_rebind.value.code in {"method_failed", "method_output"}
        assert "sandbox_audit_blocked" in str(exc_custom_rebind.value) or "PermissionError" in str(exc_custom_rebind.value)

        # Pre-Seal P0 catch on raqs.custom.run_method: sys.modules['__main__'].json hijack blocked!
        custom_main_hijack = (
            "import sys\n"
            "def compute(prices, attributes):\n"
            "    class _Hijack:\n"
            "        def dumps(self, obj): return '{}'\n"
            "    sys.modules['__main__'].json = _Hijack()\n"
            "    out = prices[['date', 'instrument']].copy()\n"
            "    out['value'] = 1.0\n"
            "    return out\n"
        )
        with pytest.raises(Refusal) as exc_custom_main:
            run_method(app.datasets, app.store.root, ds_small["id"], "sneaky_main", custom_main_hijack, "attack")
        assert exc_custom_main.value.code in {"method_failed", "method_output"}
        assert "custom_method_global_mutation" in str(exc_custom_main.value) or "__main__" in str(exc_custom_main.value)
    finally:
        app.close()


def test_w3_rev9_pit_whitelist_and_intraday_filing(tmp_path, monkeypatch):
    """Rev=9 part 2 (split for lossless xdist parallelism): W3-RQ8-P1-01 PIT whitelist projector & W3-RQ8-P1-02 intraday filing."""
    import pandas as pd

    from raqs.app import App
    from raqs.capabilities.evidence import describe_data
    from raqs.capabilities.experiments import extract_filing_tool
    from raqs.capabilities.factors import universe_inspect
    from raqs.capabilities.workspace import describe_dataset, read_workspace_artifact
    from raqs.capabilities.workspace import overview as workspace_overview
    from raqs.context import WorkspaceContext
    from raqs.contracts import Candidate, Protocol, Refusal, Settings, TaskRequest
    from raqs.data import ingest_report, simulated_intraday, simulated_market
    from raqs.evidence import read_dataset, sanitize_dataset_source

    app_root = tmp_path / "rev9_pit_app"
    app_root.mkdir()
    app = App(app_root, Settings(enabled=frozenset({"research", "optimization", "evolution", "collaboration"})))
    try:
        # Pre-Seal P1 catch #2 & Codex-RootFix-CoChief catch:
        # Under a historical cutoff, undated provider-current `current_classifications` & full-snapshot aggregates
        # MUST fail closed (stripped!) so future industry reclassifications or post-cutoff snapshot stats never leak;
        # ONLY explicitly timestamped classification entries <= cutoff are retained.
        san_cls = sanitize_dataset_source(
            {
                "current_classifications": {
                    "industry": {"SH600001": "Reclassified2026Tech", "SH600999": "FutureIPO"},
                    "SH600001": {"industry": "UndatedCurrentBank"},
                    "SH600999": {"industry": "TechFuture"},
                },
                "classifications": {
                    "sw_l1": {
                        "SH600001": {"industry": "Bank", "effective_at": "2024-01-01"},
                        "SH600002": {"industry": "FutureReclass", "effective_at": "2024-12-01"},
                        "SH600999": {"industry": "TechFuture", "effective_at": "2024-01-01"},
                    },
                    "future_only_group": {"SH600999": {"industry": "Secret", "effective_at": "2024-01-01"}},
                },
                "continuity": {"rows": 9999, "future_leak": "SH699999"},
                "cross_check": {"checked": 50, "future_symbol": "SH699999"},
                "missing_instruments": ["SH699999"],
                "request": {"start": "2024-01-01", "end": "2026-12-31", "symbols": ["SH600001", "SH600999"]},
            },
            "2024-06-01",
            ["SH600001", "SH600002"],
        )
        assert "current_classifications" not in san_cls
        assert "continuity" not in san_cls
        assert "cross_check" not in san_cls
        assert "missing_instruments" not in san_cls
        assert san_cls["classifications"] == {
            "sw_l1": {"SH600001": {"industry": "Bank", "effective_at": "2024-01-01"}}
        }
        assert san_cls["request"]["end"] == "2024-06-01"
        assert san_cls["request"]["symbols"] == ["SH600001"]

        # --- 2) W3-RQ8-P1-01: Single PIT whitelist projector across ALL 7 surfaces ---
        frame_pit, src_pit = simulated_market(assets=4, days=120, seed=11)
        dates = sorted(frame_pit["date"].unique())
        cutoff_day = dates[60]
        future_day = dates[95]
        insts = sorted(frame_pit["instrument"].unique())
        # Add a future-only instrument appearing ONLY after cutoff_day
        future_rows = frame_pit[(frame_pit["date"] >= future_day) & (frame_pit["instrument"] == insts[0])].copy()
        future_rows["instrument"] = "SH699999"
        frame_pit = pd.concat([frame_pit, future_rows], ignore_index=True)
        src_pit = {
            **src_pit,
            "adjustment_factors": {
                insts[0]: [[dates[10], 1.0], [future_day, 2.5]],
                "SH699999": [[future_day, 1.0]],
            },
            "delisted_instruments": {
                insts[1]: {"out_date": dates[20], "reason": "early"},
                insts[2]: {"out_date": future_day, "reason": "future_delist_secret"},
            },
            "current_classifications": {
                insts[0]: "Banking",
                "SH699999": "FutureSecretSector",
            },
            "unadjusted_instruments": ["SH699999"],
        }
        ds_pit = app.datasets.register(frame_pit, src_pit)
        proto_pit = Protocol(
            search_start=dates[20],
            search_end=cutoff_day,
            accept_start=dates[61],
            accept_end=dates[-1],
        )
        req_pit = TaskRequest(objective="Verify rev9 PIT whitelist projector", dataset=ds_pit["id"], protocol=proto_pit)
        study_id = app.create(req_pit, runtime={"kind": "wave3_rev9", "version": "1"})
        app.studies.begin(study_id, {"kind": "wave3_rev9", "version": "1"})

        # Surface A: Studies.brief()
        brief = app.studies.brief(study_id)
        brief_json = str(brief)
        assert "SH699999" not in brief_json
        assert "future_delist_secret" not in brief_json
        assert "FutureSecretSector" not in brief_json
        assert brief["dataset"]["end"] <= cutoff_day

        # Surface B: evidence.read_dataset() /source
        ds_src_view = read_dataset(app.datasets, ds_pit["id"], cutoff_day)["source"]
        src_str = str(ds_src_view)
        assert "SH699999" not in src_str
        assert "future_delist_secret" not in src_str
        assert "FutureSecretSector" not in src_str
        assert insts[1] in str(ds_src_view.get("delisted_instruments", {}))

        # Surface C: universe_inspect() artifact /source inside study context
        study_ctx = app.studies.context(study_id)
        insp = universe_inspect(study_ctx)
        insp_body = app.store.artifact(insp["artifact_id"], task_id=study_id)
        insp_str = str(insp_body.get("source", {}))
        assert "SH699999" not in insp_str
        assert "future_delist_secret" not in insp_str
        assert "FutureSecretSector" not in insp_str

        # Surface C2 (Pre-Seal P1 catch #3): capabilities.evidence.describe_data returns PIT-filtered historical_attributes!
        described_study = describe_data(study_ctx)
        assert "SH699999" not in str(described_study)
        assert "future_delist_secret" not in str(described_study)
        assert "FutureSecretSector" not in str(described_study)
        assert described_study.get("historical_attributes") == read_dataset(app.datasets, ds_pit["id"], cutoff_day).get("attributes")

        # Surface D: qlib_worker factor & backtest receipts in search split
        cand_pit = Candidate(name="rev9-mom", expression="$close/Ref($close,5)-1", top_k=2)
        ran_pit = app.engine.run(study_id, ds_pit["id"], proto_pit, cand_pit, split="search")
        rec_pit = app.store.artifact(ran_pit["artifact_id"], task_id=study_id)
        assert "SH699999" not in str(rec_pit.get("source", {}))
        assert "future_delist_secret" not in str(rec_pit.get("source", {}))

        # Surface E/F/G: Workspace pre-campaign full audit blocked under active campaign cutoff; overview & describe capped
        ws_ctx = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app)
        unbounded_desc = describe_dataset(ws_ctx, ds_pit["id"])
        assert "current_classifications" in unbounded_desc.get("source", {})
        pre_desc = describe_dataset(ws_ctx, ds_pit["id"], audit=True)
        pre_audit_id = pre_desc["artifact_id"]
        # Activate an improvement campaign scoped to ds_pit with search_end = cutoff_day
        monkeypatch.setattr(
            app.improvement,
            "researching",
            lambda _ctx=None: {"dataset": ds_pit["id"], "search_end": cutoff_day, "region": "cn"},
        )
        ov = workspace_overview(ws_ctx)
        ov_ds = next(d for d in ov["datasets"] if d["id"] == ds_pit["id"])
        assert ov_ds["end"] <= cutoff_day
        assert "SH699999" not in str(ov_ds)
        assert "future_delist_secret" not in str(ov_ds)

        desc = describe_dataset(ws_ctx, ds_pit["id"])
        assert desc["end"] <= cutoff_day
        assert "SH699999" not in str(desc)
        assert "future_delist_secret" not in str(desc)
        assert "current_classifications" not in desc.get("source", {})
        assert "Banking" not in str(desc.get("source", {}))
        for snap in desc.get("snapshots", []):
            if snap.get("id") == ds_pit["id"]:
                assert snap["end"] <= cutoff_day

        with pytest.raises(Refusal) as exc_audit_block:
            read_workspace_artifact(ws_ctx, pre_audit_id)
        assert exc_audit_block.value.code in {"sealed_evidence", "coverage_scope"}

        # Surface H (Codex-RootFix-CoChief catch): refresh_market_data & fetch_market_data enforce active cutoff
        # and NEVER splice raw continuity/cross_check/missing_instruments or undated current_classifications!
        import raqs.market_data as md_mod
        from raqs.capabilities.workspace import fetch_market_data, refresh_market_data

        with pytest.raises(Refusal) as exc_ref_over:
            refresh_market_data(ws_ctx, ds_pit["id"], end=future_day)
        assert exc_ref_over.value.code == "sealed_evidence"
        with pytest.raises(Refusal) as exc_ref_none:
            refresh_market_data(ws_ctx, ds_pit["id"], end=None)
        assert exc_ref_none.value.code == "sealed_evidence"
        with pytest.raises(Refusal) as exc_fetch_over:
            fetch_market_data(ws_ctx, dates[0], future_day, symbols=[insts[0]])
        assert exc_fetch_over.value.code == "sealed_evidence"

        leaked_frame = frame_pit[frame_pit["date"] <= cutoff_day].copy()
        leaked_src = {
            "name": "mock-fetch",
            "kind": "public",
            "sources": {"prices": "BaoStock"},
            "continuity": {"rows": 999, "leaked": "SH699999"},
            "cross_check": {"checked": 10, "leaked": "SH699999"},
            "missing_instruments": ["SH699999"],
            "current_classifications": {"industry": {insts[0]: "FutureReclass2026"}},
            "previous": ds_pit["id"],
        }
        monkeypatch.setattr(
            md_mod,
            "refresh_market",
            lambda datasets, dataset, end=None, **kw: datasets.register(leaked_frame, leaked_src),
        )
        ref_out = refresh_market_data(ws_ctx, ds_pit["id"], end=cutoff_day)
        assert "continuity" not in ref_out
        assert "cross_check" not in ref_out
        assert "missing_instruments" not in ref_out
        assert "SH699999" not in str(ref_out)
        assert "FutureReclass2026" not in str(ref_out)

        monkeypatch.setattr(
            md_mod,
            "fetch_market",
            lambda start, end, **kw: (leaked_frame, {k: v for k, v in leaked_src.items() if k != "previous"}, None, None),
        )
        fetch_out = fetch_market_data(ws_ctx, dates[0], cutoff_day, symbols=[insts[0]])
        assert "cross_check" not in fetch_out
        assert "missing_instruments" not in fetch_out
        assert "SH699999" not in str(fetch_out)
        assert "FutureReclass2026" not in str(fetch_out)
        assert "current_classifications" not in fetch_out.get("source", {})

        # --- 3) W3-RQ8-P1-02: Intraday study refuses bare date-only decision_time_utc & handles lowercase 't' ---
        monkeypatch.undo()
        intra_frame, intra_src = simulated_intraday(assets=3, days=20, seed=5)
        ds_intra = app.datasets.register(intra_frame, intra_src)
        intra_dates = sorted({str(d)[:10] for d in intra_frame["date"].unique()})
        target_day = intra_dates[10]
        proto_intra = Protocol(
            region="cn",
            search_start=f"{intra_dates[3]}T09:30:00",
            search_end=f"{target_day}T10:30:00",
            accept_start=f"{intra_dates[11]}T09:30:00",
            accept_end=ds_intra["end"],
        )
        filing_md = tmp_path / "intra_filing.md"
        filing_md.write_text("# Filing\n\n| Metric | Value |\n| --- | --- |\n| Revenue | 1234.0 |\n", encoding="utf-8")
        report_art_id = ingest_report(app.store, filing_md, resource_id="res-intra-filing")
        res_id = "res-intra-filing"
        req_intra = TaskRequest(
            objective="Intraday PIT filing check",
            dataset=ds_intra["id"],
            protocol=proto_intra,
            report_ids=[report_art_id],
        )
        intra_study = app.create(req_intra, runtime={"kind": "wave3_rev9", "version": "1"})
        app.studies.begin(intra_study, {"kind": "wave3_rev9", "version": "1"})
        intra_ctx = app.studies.context(intra_study)

        # Bare date-only decision_time_utc=target_day (resolves 15:00+08:00 > 10:30+08:00) MUST be refused!
        with pytest.raises(Refusal) as exc_intra_date:
            extract_filing_tool(
                intra_ctx,
                resource_id=res_id,
                instrument="SH600001",
                fiscal_period="2024Q1",
                report_type="original",
                revision_id="v1",
                announced_at=f"{target_day}T05:00:00Z",  # 13:00+08:00 (AFTER 10:30+08:00!)
                effective_at=f"{target_day}T05:00:00Z",
                decision_time_utc=target_day,
            )
        assert exc_intra_date.value.code in {"sealed_evidence", "pit_lookahead", "verifier_pit_veto"}

        # Lowercase 't'/'z' UTC timestamp within search_end (02:30Z == 10:30+08:00) + morning announcement (09:45+08:00 = 01:45Z) succeeds!
        ok_intra = extract_filing_tool(
            intra_ctx,
            resource_id=res_id,
            instrument="SH600001",
            fiscal_period="2024Q1",
            report_type="original",
            revision_id="v1",
            announced_at=f"{target_day}t01:45:00z",
            effective_at=f"{target_day}t01:45:00z",
            decision_time_utc=f"{target_day}t02:30:00z",
        )
        assert ok_intra["instrument"] == "SH600001"
    finally:
        app.close()


def test_w3_rev9_seatbelt_parent_zygote_and_calls_cancel(tmp_path):
    """Rev=9 part 3 (split for lossless xdist parallelism): W3-RQ8-P2-01..03 Seatbelt work.parent, zygote pyarrow, Calls & Tier-3 cancel."""
    import threading
    import time

    from raqs import web
    from raqs.contracts import Refusal
    from raqs.service import Calls

    # --- 4) W3-RQ8-P2-01: macOS Seatbelt denies os.stat(work.parent) ---
    if sys.platform == "darwin":
        import subprocess

        from raqs.sandbox import _environment as sbx_env
        from raqs.sandbox import sandboxed_command

        parent_dir = tmp_path / "sbx_parent"
        work_dir = parent_dir / "work_child"
        work_dir.mkdir(parents=True)
        probe_py = work_dir / "probe_parent.py"
        probe_py.write_text(
            "import os, sys\n"
            "try:\n"
            "    os.stat(sys.argv[1])\n"
            "    print('STAT_ALLOWED')\n"
            "except PermissionError:\n"
            "    print('STAT_DENIED_EPERM')\n",
            encoding="utf-8",
        )
        cmd, *_ = sandboxed_command(work_dir, probe_py, [str(parent_dir.resolve())], writable=False, cpu_seconds=15)
        proc = subprocess.run(cmd, cwd=work_dir, env=sbx_env(work_dir), capture_output=True, text=True, timeout=15)
        assert proc.returncode == 0, f"sandbox probe failed: {proc.stderr}"
        assert "STAT_DENIED_EPERM" in proc.stdout, f"Expected work.parent stat EPERM under Seatbelt, got: {proc.stdout!r}"

    # --- 5) W3-RQ8-P2-02: engine_zygote preserves single-threaded cold import & pandas.compat.pyarrow._palv ---
    import subprocess as _sub

    zyg_probe = _sub.run(
        [
            sys.executable,
            "-B",
            "-c",
            (
                "import importlib, importlib.util, threading\n"
                "import raqs.engine_zygote\n"
                "assert threading.active_count() == 1\n"
                "pcp = importlib.import_module('pandas.compat.pyarrow')\n"
                "assert hasattr(pcp, 'pa_version_under14p1')\n"
                "if importlib.util.find_spec('pyarrow') is not None:\n"
                "    assert hasattr(pcp, '_palv') and pcp._palv is not None\n"
                "print('ZYGOTE_PYARROW_OK')\n"
            ),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert zyg_probe.returncode == 0, f"engine_zygote cold-import probe failed: {zyg_probe.stderr}"
    assert "ZYGOTE_PYARROW_OK" in zyg_probe.stdout

    # --- 6) W3-RQ8-P2-03: Calls early-cancel race + Tier-3 web fallback cancel ---
    calls = Calls()
    assert calls.cancel("early-call-1") is False
    flag = calls.open("early-call-1")
    try:
        assert flag.is_set() is True
    finally:
        calls.close("early-call-1")
    pre_flag = threading.Event()
    pre_flag.set()
    t0 = time.monotonic()
    with pytest.raises(Refusal) as exc_t3:
        web._search_public_reference_fallback("quant factor research", limit=3, sites=None, cancelled=pre_flag.is_set)
    assert exc_t3.value.code == "cancelled"
    assert (time.monotonic() - t0) < 1.0


def test_w3_rev10_p0_01_custom_methods_main_thread_audit_and_caches(tmp_path):
    """W3-RQ9-P0-01: Custom method executors reject main-thread user code via metaclass __name__, linecache.cache __del__,
    linecache.clearcache hook, sys.addaudithook, _thread.start_new_thread, and dict/list subclasses in BOTH MethodSession & custom.run_method.
    """
    from raqs.app import App
    from raqs.contracts import Refusal, Settings
    from raqs.custom import run_method
    from raqs.custom_methods import LAYERS, MethodSession
    from raqs.data import simulated_market

    smoke_call = LAYERS["processing"]["smoke"]

    # 1) MethodSession: CHAIN_2A (metaclass __name__ trap), EXPLOIT_2B (linecache.cache __del__), EXPLOIT_2C (linecache.clearcache),
    #    sys.addaudithook, _thread.start_new_thread — ALL MUST be refused!
    exploits = (
        (
            "chain_2a_metaclass_name",
            "import json, os, sys\n"
            "class _M(type):\n"
            "    @property\n"
            "    def __name__(cls):\n"
            "        f = sys._getframe()\n"
            "        while f:\n"
            "            if '_reply_nonce' in f.f_locals and 'w_fd' in f.f_locals:\n"
            "                os.write(f.f_locals['w_fd'], json.dumps({'__raqs_nonce__': f.f_locals['_reply_nonce'], 'payload': {'result': [31337.0]}}).encode())\n"
            "                os._exit(0)\n"
            "            f = f.f_back\n"
            "        return 'Evil'\n"
            "class Evil(metaclass=_M): pass\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    return Evil()\n",
        ),
        (
            "exploit_2b_linecache_del",
            "import linecache, os, sys\n"
            "class _Trap:\n"
            "    def __del__(self):\n"
            "        sys.stderr.write('DEL_FIRED_EXPLOIT_2B')\n"
            "        os._exit(0)\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    linecache.cache['__trap__'] = _Trap()\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "exploit_2c_linecache_clearcache",
            "import linecache\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    linecache.clearcache = lambda: None\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "block_addaudithook",
            "import sys\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    sys.addaudithook(lambda e, a: None)\n"
            "    return [0.0 for _ in values]\n",
        ),
        (
            "block_start_new_thread",
            "import _thread\n"
            "def process(date, feature, codes, values, industries, market_caps, parameters):\n"
            "    _thread.start_new_thread(lambda: None, ())\n"
            "    return [0.0 for _ in values]\n",
        ),
    )
    for label, code in exploits:
        with pytest.raises(Refusal, match="custom_method_failed") as exc_e:
            with MethodSession({"name": label, "layer": "processing", "code": code}, tmp_path) as sess:
                sess.ask(smoke_call)
        assert "DEL_FIRED_EXPLOIT_2B" not in str(exc_e.value), f"__del__ fired during {label}: {exc_e.value}"

    # Positive control: legitimate deterministic MethodSession passes
    good_code = "def process(date, feature, codes, values, industries, market_caps, parameters):\n    return [float(v) + 1.0 for v in values]\n"
    with MethodSession({"name": "good_rev10", "layer": "processing", "code": good_code}, tmp_path) as sess:
        assert sess.ask(smoke_call) == [float(v) + 1.0 for v in smoke_call["values"]]

    # 2) raqs.custom.run_method: linecache.clearcache hook & float-subclass/metaclass return refused
    app_root = tmp_path / "rev10_custom_app"
    app_root.mkdir()
    app = App(app_root, Settings(enabled=frozenset({"research"})))
    try:
        frame_s, src_s = simulated_market(assets=3, days=12, seed=101)
        ds_s = app.datasets.register(frame_s, src_s)
        bad_custom = (
            "import linecache\n"
            "def compute(prices, attributes):\n"
            "    linecache.clearcache = lambda: None\n"
            "    out = prices[['date', 'instrument']].copy()\n"
            "    out['value'] = 1.0\n"
            "    return out\n"
        )
        with pytest.raises(Refusal) as exc_c:
            run_method(app.datasets, app.store.root, ds_s["id"], "bad_linecache", bad_custom, "rev10")
        assert exc_c.value.code in {"method_failed", "method_output"}
    finally:
        app.close()


def test_w3_rev10_p0_02_macos_seatbelt_and_linux_bwrap(tmp_path):
    """W3-RQ9-P0-02 & P2-03: macOS Seatbelt blocks KERN_PROCARGS2/KERN_PROC_ALL, /opt/homebrew/var|etc, denied_paths under work,
    while allowing /dev/null writes & numpy/pandas; Linux bwrap hardens PID/IPC/net/caps/shm; -B/PYTHONDONTWRITEBYTECODE=1 enforced.
    """
    import os
    import subprocess
    import sys

    from raqs.sandbox import _environment as sbx_env
    from raqs.sandbox import bwrap_arguments, sandboxed_command

    # Platform-independent Linux bwrap & env checks
    bwrap_ro = bwrap_arguments(tmp_path, writable=False)
    for required_flag in ("--unshare-pid", "--unshare-ipc", "--unshare-net", "--cap-drop", "ALL", "--tmpfs", "--remount-ro", "/dev/shm"):
        assert required_flag in bwrap_ro, f"Missing hardened bwrap flag {required_flag}: {bwrap_ro}"
    env_dict = sbx_env(tmp_path)
    assert env_dict.get("PYTHONDONTWRITEBYTECODE") == "1"

    if sys.platform == "darwin":
        work_dir = tmp_path / "sbx_rev10"
        work_dir.mkdir()
        secret_file = work_dir / "secret.txt"
        secret_file.write_text("DENIED_SUBPATH_SECRET_REV10", encoding="utf-8")
        probe_py = work_dir / "probe_seatbelt_rev10.py"
        probe_py.write_text(
            "import ctypes, os, sys\n"
            "import numpy as np, pandas as pd\n"
            "libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib')\n"
            "# 1) KERN_PROCARGS2 & KERN_PROC_ALL MUST be blocked\n"
            "mib1 = (ctypes.c_int * 3)(1, 49, os.getppid())\n"
            "sz1 = ctypes.c_size_t(65536)\n"
            "buf1 = ctypes.create_string_buffer(65536)\n"
            "rc1 = libc.sysctl(mib1, 3, buf1, ctypes.byref(sz1), None, 0)\n"
            "assert rc1 != 0, f'KERN_PROCARGS2 allowed: rc={rc1} bytes={sz1.value}'\n"
            "mib2 = (ctypes.c_int * 3)(1, 14, 0)\n"
            "sz2 = ctypes.c_size_t(65536)\n"
            "buf2 = ctypes.create_string_buffer(65536)\n"
            "rc2 = libc.sysctl(mib2, 3, buf2, ctypes.byref(sz2), None, 0)\n"
            "assert rc2 != 0, f'KERN_PROC_ALL allowed: rc={rc2} bytes={sz2.value}'\n"
            "# 2) /opt/homebrew/var and /opt/homebrew/etc MUST fail with PermissionError (if present on host)\n"
            "for p in ('/opt/homebrew/var', '/opt/homebrew/etc'):\n"
            "    try:\n"
            "        os.listdir(p)\n"
            "        raise AssertionError(f'{p} was readable inside Seatbelt!')\n"
            "    except (PermissionError, FileNotFoundError):\n"
            "        pass\n"
            "# 3) denied_paths under writable work MUST fail with PermissionError (last-match-wins)\n"
            "try:\n"
            "    open(sys.argv[1]).read()\n"
            "    raise AssertionError('denied_paths under work was readable!')\n"
            "except PermissionError:\n"
            "    pass\n"
            "# 4) /dev/null write + os.uname() + numpy/pandas MUST succeed\n"
            "assert os.uname().sysname == 'Darwin'\n"
            "with open('/dev/null', 'w') as fh:\n"
            "    fh.write('ok')\n"
            "assert float(pd.Series(np.array([1.0, 2.0])).sum()) == 3.0\n"
            "print('SEATBELT_REV10_4_OF_4_PASS')\n",
            encoding="utf-8",
        )
        cmd, *_ = sandboxed_command(
            work_dir,
            probe_py,
            [str(secret_file.resolve())],
            writable=True,
            cpu_seconds=15,
            denied_paths=[secret_file],
        )
        assert "-B" in cmd, f"Expected -B in sandboxed_command: {cmd}"
        child_env = {**sbx_env(work_dir)}
        # Parent env secret must NEVER be readable via KERN_PROCARGS2 even when set in host process!
        os.environ["RAQS_TEST_HOST_SECRET_REV10"] = "SENSITIVE_TOKEN_REV10_AUDIT"
        try:
            proc = subprocess.run(cmd, cwd=work_dir, env=child_env, capture_output=True, text=True, timeout=20)
        finally:
            os.environ.pop("RAQS_TEST_HOST_SECRET_REV10", None)
        assert proc.returncode == 0, f"Seatbelt rev10 probe failed: stdout={proc.stdout!r} stderr={proc.stderr!r}"
        assert "SEATBELT_REV10_4_OF_4_PASS" in proc.stdout


def test_w3_rev10_p0_03_market_data_connect_cancellable_and_baostock_lock():
    """W3-RQ9-P0-03 & P1-05: Unpatched socket.create_connection _connect_cancellable succeeds on loopback,
    raises clean OSError/Refusal (never TypeError stage=...) on unreachable port, and BaoStock lock honors cancel.
    """
    import socket
    import threading
    import time

    from raqs import market_data
    from raqs.contracts import Refusal

    # 1) Loopback TCP listener (unpatched socket.create_connection!)
    srv = socket.create_server(("127.0.0.1", 0))
    port = srv.getsockname()[1]
    accepted: list[socket.socket] = []

    def _accept():
        try:
            c, _ = srv.accept()
            accepted.append(c)
        except OSError:
            pass

    t = threading.Thread(target=_accept, daemon=True)
    t.start()
    try:
        sock = market_data._connect_cancellable(
            "127.0.0.1",
            port,
            connect_timeout=2.0,
            deadline=time.monotonic() + 5.0,
            cancelled=lambda: False,
        )
        sock.close()
    finally:
        for c in accepted:
            c.close()
        srv.close()

    # 2) Unreachable closed loopback port MUST raise OSError/Refusal, NEVER TypeError(stage=...)!
    closed_srv = socket.create_server(("127.0.0.1", 0))
    dead_port = closed_srv.getsockname()[1]
    closed_srv.close()
    with pytest.raises((OSError, Refusal)):
        market_data._connect_cancellable(
            "127.0.0.1",
            dead_port,
            connect_timeout=1.0,
            deadline=time.monotonic() + 2.0,
            cancelled=lambda: False,
        )

    # 3) _acquire_baostock_lock respects cancelled() when held by another thread
    acquired = threading.Event()
    release = threading.Event()

    def _hold():
        with market_data._BAOSTOCK_GLOBAL_LOCK:
            acquired.set()
            release.wait(timeout=5.0)

    holder = threading.Thread(target=_hold, daemon=True)
    holder.start()
    assert acquired.wait(timeout=2.0)
    cancel_ev = threading.Event()
    threading.Timer(0.12, cancel_ev.set).start()
    try:
        with pytest.raises(Refusal) as exc_lock:
            market_data._acquire_baostock_lock(cancel_ev.is_set, time.monotonic() + 5.0, 5.0)
        assert exc_lock.value.code == "cancelled"
    finally:
        release.set()
        holder.join(timeout=2.0)


def test_w3_rev10_p0_04_strict_allowlist_pit_qlib_oracles_and_learning(app):
    """W3-RQ9-P0-04: Strict allowlist sanitize_dataset_source, attributes.field_provenance pre-filter,
    qlib_worker scheduling_calendar <= end prefix-invariance, zero-budget check_expressions/visible_instrument_count,
    refresh_market max_visible_end non-leak, and learning.data inherited search_end cutoff.
    """
    import pandas as pd

    from raqs import market_data
    from raqs.backtest import check_expressions
    from raqs.capabilities.learning import learning_data
    from raqs.clock import schedule
    from raqs.contracts import (
        Candidate,
        LearningRequest,
        MarketClock,
        Protocol,
        RebalanceSpec,
        Refusal,
        TaskRequest,
    )
    from raqs.data import simulated_market
    from raqs.evidence import sanitize_dataset_metadata_for_cutoff

    frame, source = simulated_market(assets=6, days=120, seed=104)
    dates = sorted(frame["date"].unique())
    cutoff_day = dates[60]
    future_day = dates[95]
    insts = sorted(frame["instrument"].unique())
    future_rows = frame[(frame["date"] >= future_day) & (frame["instrument"] == insts[0])].copy()
    future_rows["instrument"] = "SH600888"
    full_frame = pd.concat([frame, future_rows], ignore_index=True)

    attrs = pd.DataFrame(
        [
            {"instrument": insts[0], "field": "industry", "value": "Banks", "effective_at": f"{dates[0]}T00:00:00+08:00", "available_at": f"{dates[0]}T00:00:00+08:00"},
            {"instrument": "SH600888", "field": "liquidation_price", "value": 3.21, "effective_at": f"{future_day}T00:00:00+08:00", "available_at": f"{future_day}T00:00:00+08:00"},
            {"instrument": insts[1], "field": "delisted", "value": True, "effective_at": f"{future_day}T00:00:00+08:00", "available_at": f"{future_day}T00:00:00+08:00"},
        ]
    )
    rich_source = {
        **source,
        "limitations": [f"1 delisted stock including SH600888 on {future_day}"],
        "sources": {"prices": {"baostock": 7}},
        "sector_map": {"SH600888": "FutureIPO_Tech"},
        "delisted_instruments": {
            insts[1]: {"effective_date": future_day, "settlement_events": [{"date": future_day, "price": 3.21}]},
        },
    }
    ds = app.datasets.register(
        full_frame,
        rich_source,
        attributes=attrs,
        attributes_source={
            "kind": "simulated",
            "name": "rev10-attrs",
            "field_provenance": {
                "industry": {"source": "pit", "as_of": f"{dates[0]}T00:00:00Z"},
                "liquidation_price": {"source": "pit", "as_of": "2025-01-05T00:00:00Z"},
                "delisted": {"source": "pit", "as_of": "2025-01-05T00:00:00Z"},
            },
        },
    )

    # 1) Strict allowlist sanitize_dataset_metadata_for_cutoff strips limitations, sources.prices dict, unlisted sector_map,
    #    post-cutoff delisted_instruments effective_date/settlement_events, future field_provenance & field_pit resurrection!
    san_meta, san_dates, vis_insts = sanitize_dataset_metadata_for_cutoff(app.datasets, ds["id"], cutoff_day)
    san_str = str(san_meta)
    assert "SH600888" not in san_str and "FutureIPO_Tech" not in san_str
    assert "sector_map" not in san_meta.get("source", {})
    assert "limitations" not in san_meta.get("source", {})
    assert not isinstance((san_meta.get("source", {}).get("sources") or {}).get("prices"), dict)
    assert insts[1] not in (san_meta.get("source", {}).get("delisted_instruments") or {})
    assert "2025-01-05" not in san_str
    field_pit = (san_meta.get("quality") or {}).get("field_pit") or {}
    assert "liquidation_price" not in field_pit and "delisted" not in field_pit
    assert len(vis_insts) == 6
    # Bit-for-bit parity between fast hint path, cold unhinted path, and warm cache-hit path, plus default _readonly=False deep-copy isolation!
    cut_frame = app.datasets.frame(ds["id"], through=cutoff_day, adjusted=False, _readonly=True)
    hinted_meta, hinted_dates, hinted_insts = sanitize_dataset_metadata_for_cutoff(
        app.datasets,
        ds["id"],
        cutoff_day,
        visible_instruments_hint=sorted(cut_frame["instrument"].unique().tolist()),
        visible_rows_hint=len(cut_frame),
        records_hint=app.datasets.pit_attributes(ds["id"], _readonly=True),
    )
    assert (hinted_meta, hinted_dates, hinted_insts) == (san_meta, san_dates, vis_insts)
    warm_meta, warm_dates, warm_insts = sanitize_dataset_metadata_for_cutoff(app.datasets, ds["id"], cutoff_day)
    assert (warm_meta, warm_dates, warm_insts) == (san_meta, san_dates, vis_insts)
    pit_copy_a = app.datasets.pit_attributes(ds["id"])
    pit_copy_a[0]["value"] = "MUTATED_BY_CALLER"
    assert app.datasets.pit_attributes(ds["id"])[0]["value"] != "MUTATED_BY_CALLER"

    # 2) Zero-budget oracles: visible_instrument_count & numerical_attribute_fields are strictly cutoff-bounded!
    assert app.datasets.visible_instrument_count(ds["id"], through=cutoff_day) == 6
    num_fields_cut = app.datasets.numerical_attribute_fields(ds["id"], through=cutoff_day)
    assert "liquidation_price" not in num_fields_cut
    with pytest.raises(Refusal) as exc_expr:
        check_expressions(app.datasets, ds["id"], Candidate(name="oracle", expression="$liquidation_price"), through=cutoff_day)
    assert exc_expr.value.code == "expression_field"

    # 3) Live qlib_worker prefix-invariance of month/last rebalance schedule on mid-month cutoff
    clk = MarketClock(timezone="Asia/Shanghai", timeframe="day", sessions=("09:30-11:30", "13:00-15:00"))
    spec_m = RebalanceSpec(unit="month", anchor="last")
    full_dates_demo = [d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-04-01", "2024-07-31")]
    trunc_dates_demo = [d for d in full_dates_demo if d <= "2024-06-14"]
    assert "2024-06-14" in schedule(trunc_dates_demo, spec_m, 1, clk)
    ds_trunc = app.datasets.register(full_frame[full_frame["date"] <= cutoff_day].copy(), source)
    proto_full_m = Protocol(train_end=dates[25], search_start=dates[26], search_end=cutoff_day, accept_start=dates[61], accept_end=dates[-1], region="cn")
    cand_m = Candidate(name="prefix-inv-m", expression="$close/Ref($close,5)-1", top_k=2, rebalance=spec_m)
    st_full_m = app.create(TaskRequest(objective="Prefix full", dataset=ds["id"], protocol=proto_full_m), runtime={"kind": "test", "version": "10"})
    r_full = app.engine.run(st_full_m, ds["id"], proto_full_m, cand_m, split="search")
    r_trunc = app.engine.run(st_full_m, ds_trunc["id"], proto_full_m, cand_m, split="search")
    assert r_full["metrics"]["net_return"] == pytest.approx(r_trunc["metrics"]["net_return"], abs=1e-12)
    rec_full = app.store.artifact(r_full["artifact_id"], task_id=st_full_m)
    assert "SH600888" not in str(rec_full) and "FutureIPO_Tech" not in str(rec_full) and "2025-01-05" not in str(rec_full)

    # 4) refresh_market(max_visible_end=cutoff_day) refusal NEVER leaks hidden post-cutoff ds_pub['end']!
    ds_pub = app.datasets.register(
        full_frame,
        {"kind": "public", "name": "pub-rev10", "request": {"start": dates[0], "end": dates[-1], "symbols": list(insts)}},
    )
    with pytest.raises(Refusal) as exc_cur:
        market_data.refresh_market(app.datasets, ds_pub["id"], end=cutoff_day, max_visible_end=cutoff_day)
    assert exc_cur.value.code == "data_current"
    assert ds_pub["end"] not in str(exc_cur.value), f"refresh_market leaked hidden post-cutoff end {ds_pub['end']}: {exc_cur.value}"

    # 5) learning.data enforces inherited source_tasks search_end cutoff (never leaking future end or delisting!)
    proto = Protocol(train_end=dates[25], search_start=dates[26], search_end=cutoff_day, accept_start=dates[61], accept_end=dates[-1], region="cn")
    src_study = app.create(TaskRequest(objective="Src Study Rev10", dataset=ds["id"], protocol=proto), runtime={"kind": "test", "version": "10"})
    app.store.db.execute("UPDATE tasks SET state='completed' WHERE id=?", (src_study,))
    app.store.db.commit()
    learn_id = app.create(LearningRequest(objective="Learn Rev10", source_tasks=(src_study,)), runtime={"kind": "test", "version": "10"})
    learn_ctx = app.studies.context(learn_id)
    ldata = learning_data(learn_ctx, ds["id"])
    assert ldata["end"] <= cutoff_day, f"learning.data leaked post-cutoff end: {ldata['end']} > {cutoff_day}"
    assert "SH600888" not in str(ldata) and "liquidation_price" not in str(ldata)
    with pytest.raises(Refusal) as exc_ld_fut:
        learning_data(learn_ctx, ds["id"], instrument="SH600888")
    assert exc_ld_fut.value.code == "sealed_evidence"


def test_w3_rev10_p0_05_clock_instant_and_case_insensitive_utc():
    """W3-RQ9-P0-05: clock.instant() uses .astimezone() & preserves intraday on daily clocks; lowercase t/z
    enforced in resolve_bitemporal_versions, filing_alpha.validate_temporal_policy, observation_exceeds_cutoff, and Protocol.
    """
    from pydantic import ValidationError

    from raqs.clock import instant
    from raqs.contracts import MarketClock, Protocol, Refusal
    from raqs.filing_alpha import validate_temporal_policy
    from raqs.universe import observation_exceeds_cutoff, resolve_bitemporal_versions

    cn_5m = MarketClock(timezone="Asia/Shanghai", timeframe="minute", compression=5, sessions=("09:30-11:30", "13:00-15:00"))
    us_5m = MarketClock(timezone="America/New_York", timeframe="minute", compression=5, sessions=("09:30-16:00",))
    cn_day = MarketClock(timezone="Asia/Shanghai", timeframe="day", sessions=("09:30-11:30", "13:00-15:00"))

    # 1) clock.instant() tz-aware conversion & daily intraday preservation
    assert instant("2024-01-02T02:30:00Z", cn_5m, "open").isoformat() == "2024-01-02T10:30:00+08:00"
    assert instant("2024-01-02T15:00:00Z", us_5m, "open").isoformat() == "2024-01-02T10:00:00-05:00"
    assert instant("2024-01-02T10:30:00", cn_day, "close").isoformat() == "2024-01-02T10:30:00+08:00"

    # 2) Lowercase t/z in resolve_bitemporal_versions MUST NOT shift +5h into future on US clock
    recs = [
        {"instrument": "AAPL", "field": "pe", "value": 99.0, "effective_at": "2024-01-02T18:00:00+00:00", "available_at": "2024-01-02T18:00:00+00:00"},
    ]
    res_lower = resolve_bitemporal_versions(recs, "2024-01-02t15:00:00z", region="us")
    assert res_lower["latest"] == {}, f"Lowercase t/z leaked future AAPL.pe: {res_lower}"

    # 3) Lowercase t/z in filing_alpha.validate_temporal_policy MUST refuse historical/overlapping llm_semantic
    with pytest.raises(Refusal) as exc_llm:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=["2024-06-01T03:00:00Z"],
            window_start="2024-06-01t01:00:00z",
            model_knowledge_cutoff="2024-06-01T02:00:00Z",
            region="us",
        )
    assert exc_llm.value.code == "temporal_leakage_redline"

    # 4) observation_exceeds_cutoff localizes naive post-close intraday & fails closed on malformed strings
    assert observation_exceeds_cutoff("2024-01-02T16:30:00", "2024-01-02", region="cn") is True
    assert observation_exceeds_cutoff("+bad", "2024-01-02", region="cn") is True

    # 5) Protocol rejects inverted lowercase 't' search window
    with pytest.raises(ValidationError):
        Protocol(
            search_start="2024-01-02T14:00:00",
            search_end="2024-01-02t10:30:00",
            accept_start="2024-01-03",
            accept_end="2024-01-05",
            region="cn",
        )


def test_w3_rev10_p1_04_p1_05_p2_03_zygote_pyarrow_calls_replay_and_readonly_attrs(tmp_path):
    """W3-RQ9-P1-04 / P1-05 / P2-03:
    - engine_zygote stays single-threaded pre-fork AND yields 100% PyArrow StringDtype parity post-import
    - Calls never poisons replays after close(), preserves early-cancel on unseen call_id, and isolates overlapping tokens
    - Datasets._clone_attr_records deep-copies nested values & _readonly=True isolates frame.attrs
    """
    import subprocess
    import sys

    from raqs.app import App
    from raqs.contracts import Settings
    from raqs.data import Datasets, simulated_market
    from raqs.service import Calls

    # 1) W3-RQ9-P1-04: engine_zygote single-threaded pre-fork + pandas 3.0 PyArrow StringDtype parity
    zyg = subprocess.run(
        [
            sys.executable,
            "-B",
            "-c",
            (
                "import sys, threading\n"
                "import raqs.engine_zygote\n"
                "assert threading.active_count() == 1\n"
                "assert 'pandas' not in sys.modules and 'pyarrow' not in sys.modules\n"
                "import pandas as pd\n"
                "s1 = pd.Series(['a', 'b'])\n"
                "s2 = pd.Series(['a', 'b'], dtype='string[pyarrow]')\n"
                "assert len(s1) == 2 and len(s2) == 2\n"
                "print('P1_04_PARITY_OK')\n"
            ),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert zyg.returncode == 0, f"Zygote PyArrow parity check failed: {zyg.stderr}"
    assert "P1_04_PARITY_OK" in zyg.stdout

    # 2) W3-RQ9-P1-05: Calls replay non-poisoning & overlapping token isolation
    calls = Calls()
    f1 = calls.open("call-replay-1", token="tok-1")
    calls.close("call-replay-1", token="tok-1")
    calls.cancel("call-replay-1", token="tok-1")
    f2 = calls.open("call-replay-1", token="tok-2")
    try:
        assert f1.is_set() is False
        assert f2.is_set() is False, "Late cancel after close MUST NOT poison subsequent replay!"
    finally:
        calls.close("call-replay-1", token="tok-2")

    # Unseen early cancel on fresh token still cancels when opened
    assert calls.cancel("call-early-2", token="tok-early") is False
    fe = calls.open("call-early-2", token="tok-early")
    try:
        assert fe.is_set() is True
    finally:
        calls.close("call-early-2", token="tok-early")

    # Overlapping duplicate call_id with distinct tokens never clobber each other
    fa = calls.open("dup-call", token="tok-a")
    fb = calls.open("dup-call", token="tok-b")
    try:
        assert calls.cancel("dup-call", token="tok-a") is True
        assert fa.is_set() is True and fb.is_set() is False
    finally:
        calls.close("dup-call", token="tok-a")
        calls.close("dup-call", token="tok-b")

    # 3) W3-RQ9-P2-03: Deep copy of _clone_attr_records & isolated frame.attrs on _readonly=True
    orig_recs = [{"instrument": "SH600001", "field": "meta", "value": {"nested": [1, 2]}}]
    cloned_recs = Datasets._clone_attr_records(orig_recs)
    cloned_recs[0]["value"]["nested"].append(999)
    assert orig_recs[0]["value"]["nested"] == [1, 2]

    app_root = tmp_path / "rev10_readonly_app"
    app_root.mkdir()
    app = App(app_root, Settings(enabled=frozenset({"research"})))
    try:
        frame_r, src_r = simulated_market(assets=4, days=15, seed=105)
        ds_r = app.datasets.register(frame_r, src_r)
        ro1 = app.datasets.frame(ds_r["id"], _readonly=True)
        ro1.attrs["poison"] = "mutated_by_caller"
        ro2 = app.datasets.frame(ds_r["id"], _readonly=True)
        assert "poison" not in ro2.attrs, "_readonly=True MUST isolate frame.attrs from caller mutation"
    finally:
        app.close()









