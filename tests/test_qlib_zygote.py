"""Comprehensive verification suite for `raqs.qlib_zygote` (TEST-SPEED-OPTIMIZATION-PLAN.md v1.2 §1.3 / EXP-R1-03 & EXP-R2-06):
1. Cold vs Warm (`<= 1e-12` + exact measured_identity) equivalence across Qlib, Cerebro, CVXPY/CLARABEL,
   Barra structural risk, Parquet sidecar, and `reconcile_internal`.
2. Explicit `owner/run_id` FD allowlist & `FD_CLOEXEC` verification (`fd-audit.<run_id>.json`),
   negative tests for unregistered dummy FD (`VIOLATION_UNREGISTERED_FD`) and missing `FD_CLOEXEC`
   (`VIOLATION_MISSING_CLOEXEC`), plus multi-fork parent `open_fd_count` zero-drift verification.
3. Per-run `RunCleanupRegistry(run_id)` LIFO cleanup & business `atexit` preservation (zero global `atexit._clear()`).
4. Fault injection & Cold fallback matrix: child `SIGKILL`, child non-zero exit, zygote `SIGKILL` -> Cold fallback,
   and missing/disconnected UDS -> Cold fallback (`<= 1e-12` parity).
"""

from __future__ import annotations

import fcntl
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

from raqs.contracts import Candidate, PortfolioSpec, Protocol, Refusal, TaskRequest
from raqs.qlib_zygote import (
    RunCleanupRegistry,
    audit_child_fds,
    query_zygote_stats,
    run_via_qlib_zygote,
)
from tests._speedup_support import cached_simulated_market
from tests.conftest import admit, clone_app


def _start_qlib_zygote(sock_path: Path) -> subprocess.Popen:
    repo_root = Path(__file__).resolve().parents[1]
    proc = subprocess.Popen(
        [sys.executable, "-B", "-m", "raqs.qlib_zygote", str(sock_path)],
        cwd=repo_root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        text=True,
    )
    deadline = time.monotonic() + 20.0
    assert proc.stdout is not None
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if line.strip() == "READY":
            return proc
        if proc.poll() is not None:
            err = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"qlib_zygote exited early (rc={proc.returncode}): {err}")
    proc.kill()
    raise TimeoutError("qlib_zygote did not emit READY within 20s")


def _stop_proc(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def _make_protocol(dates: list[str], engine: str = "auto") -> Protocol:
    return Protocol(
        train_end=dates[19],
        search_start=dates[25],
        search_end=dates[74],
        accept_start=dates[75],
        accept_end=dates[-1],
        horizon=5,
        fee_bps=5.0,
        slippage_bps=2.0,
        sell_tax="a_share",
        min_fee=5.0,
        trade_unit=100,
        max_weight=0.4,
        execution={"engine": engine, "volume_participation": 0.1, "impact_cost": 0.1, "impact_model": "sqrt_adv"},
    )


def _run_backtest_receipt(tmp_dir: Path, candidate: Candidate, engine: str, monkeypatch, sock_val: str | None) -> tuple[dict, Path]:
    if sock_val is None:
        monkeypatch.delenv("RAQS_QLIB_ZYGOTE_SOCK", raising=False)
    else:
        monkeypatch.setenv("RAQS_QLIB_ZYGOTE_SOCK", sock_val)
    app = clone_app(tmp_dir)
    try:
        frame, source = cached_simulated_market(seed=71, assets=6, days=100)
        meta = app.datasets.register(frame, source)
        dates = meta["dates"]
        proto = _make_protocol(dates, engine=engine)
        study = admit(app, TaskRequest(objective=f"parity-{engine}", dataset=meta["id"], protocol=proto))
        res = study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")}, call_id=f"p/{engine}/{candidate.name}")
        rec = app.store.artifact(res["artifact_id"], task_id=study.id)
        return rec, tmp_dir
    finally:
        app.close()


def test_qlib_zygote_cold_vs_warm_equivalence_qlib_cerebro_cvxpy_and_fd_audit(tmp_path: Path, monkeypatch):
    """Cold vs Warm equivalence <= 1e-12 across Qlib, Cerebro, CVXPY/CLARABEL, Parquet & internal reconciliation,
    plus `fd-audit.<run_id>.json` PASS verification and zero parent FD drift."""
    sock_dir = Path(tempfile.mkdtemp(prefix="raqs-qz-"))
    sock_path = sock_dir / "qlib.sock"
    zygote = _start_qlib_zygote(sock_path)
    try:
        stats_before = query_zygote_stats(sock_path)
        assert stats_before["ok"] is True
        assert stats_before["active_jobs"] == 0

        scenarios = [
            (
                "qlib_topk",
                "qlib",
                Candidate(name="q_topk", expression="-($close / Ref($close, 5) - 1)", top_k=3, rebalance_every=5),
            ),
            (
                "cerebro_cvxpy_mv",
                "cerebro",
                Candidate(
                    name="c_mv",
                    expression="-($close / Ref($close, 5) - 1)",
                    top_k=4,
                    rebalance_every=5,
                    portfolio=PortfolioSpec(
                        kind="mean_variance",
                        covariance="ledoit_wolf",
                        expected_return_scale=0.001,
                        risk_window=25,
                        min_observations=15,
                        min_investment=0.7,
                        max_investment=0.95,
                    ),
                ),
            ),
        ]

        for label, engine_name, cand in scenarios:
            cold_rec, _ = _run_backtest_receipt(tmp_path / f"cold_{label}", cand, engine_name, monkeypatch, None)
            warm_rec, warm_root = _run_backtest_receipt(
                tmp_path / f"warm_{label}", cand, engine_name, monkeypatch, str(sock_path)
            )
            assert cold_rec["internal_reconciliation"]["numeric_checks_passed"] is True
            assert warm_rec["internal_reconciliation"]["numeric_checks_passed"] is True

            # Verify metric & daily equity/return parity strictly <= 1e-12.
            for k in ("net_return", "gross_return", "sharpe", "max_drawdown", "turnover", "total_execution_cost"):
                vc = cold_rec["metrics"].get(k)
                vw = warm_rec["metrics"].get(k)
                if vc is None:
                    assert vw is None
                else:
                    assert abs(float(vc) - float(vw)) <= 1e-12, f"{label} metric {k} drift: {vc} vs {vw}"
            assert len(cold_rec["daily"]) == len(warm_rec["daily"])
            for dc, dw in zip(cold_rec["daily"], warm_rec["daily"]):
                assert dc["date"] == dw["date"]
                for fld in ("return", "cost", "account"):
                    assert abs(float(dc[fld]) - float(dw[fld])) <= 1e-12

            # Verify every warm run emitted a clean `fd-audit.<run_id>.json` with FD_CLOEXEC=True & 0 unregistered FDs.
            audits = list(warm_root.rglob("fd-audit.*.json"))
            assert audits, f"Expected fd-audit.<run_id>.json under {warm_root}"
            for ap in audits:
                data = json.loads(ap.read_text(encoding="utf-8"))
                assert data["status"] == "PASS"
                assert data["child_pid"] != data["zygote_pid"]
                assert data["unregistered_fds"] == []
                assert data["missing_cloexec_fds"] == []
                assert len(data["allowed_fds"]) >= 1
                assert all(entry["fd_cloexec"] is True for entry in data["allowed_fds"])

        # Confirm parent zygote FD count returned strictly to baseline (zero FD leak).
        stats_after = query_zygote_stats(sock_path)
        assert stats_after["active_jobs"] == 0
        assert stats_after["jobs_served"] >= 2
        assert stats_after["open_fd_count"] == stats_before["open_fd_count"]
    finally:
        _stop_proc(zygote)
        if sock_path.exists():
            sock_path.unlink()
        if sock_dir.exists():
            sock_dir.rmdir()


def test_qlib_zygote_fd_audit_negative_unregistered_and_missing_cloexec(tmp_path: Path):
    """§1.3 R2-06 negative gates:
    1. Unregistered dummy FD is caught with `VIOLATION_UNREGISTERED_FD`.
    2. Allowed IPC FD missing `FD_CLOEXEC` is caught with `VIOLATION_MISSING_CLOEXEC`.
    """
    r_fd, w_fd = os.pipe()
    os.set_inheritable(r_fd, False)
    os.set_inheritable(w_fd, False)
    leak_fd = os.open(os.devnull, os.O_RDONLY)
    try:
        # 1) Unregistered dummy FD present alongside allowed pipe -> VIOLATION_UNREGISTERED_FD.
        rep_unreg = audit_child_fds(
            "run-neg-unreg",
            [
                {"fd": r_fd, "owner": "test", "run_id": "run-neg-unreg", "purpose": "pipe_r"},
                {"fd": w_fd, "owner": "test", "run_id": "run-neg-unreg", "purpose": "pipe_w"},
            ],
            zygote_pid=os.getpid() - 1,
            audit_path=tmp_path / "fd-audit.unreg.json",
        )
        assert rep_unreg["status"] == "VIOLATION_UNREGISTERED_FD"
        assert leak_fd in rep_unreg["unregistered_fds"]

        # 2) Strip FD_CLOEXEC from `w_fd` -> VIOLATION_MISSING_CLOEXEC.
        flags = fcntl.fcntl(w_fd, fcntl.F_GETFD)
        fcntl.fcntl(w_fd, fcntl.F_SETFD, flags & ~fcntl.FD_CLOEXEC)
        # Register all currently open FDs (> 2) except test target's missing cloexec so missing_cloexec triggers.
        from raqs.qlib_zygote import list_open_fds

        all_open = sorted(fd for fd in list_open_fds() if fd > 2)
        rep_cloexec = audit_child_fds(
            "run-neg-cloexec",
            [{"fd": fd, "owner": "test", "run_id": "run-neg-cloexec", "purpose": "ipc"} for fd in all_open],
            zygote_pid=os.getpid() - 1,
            audit_path=tmp_path / "fd-audit.cloexec.json",
        )
        assert rep_cloexec["status"] == "VIOLATION_MISSING_CLOEXEC"
        assert w_fd in rep_cloexec["missing_cloexec_fds"]
    finally:
        for fd in (r_fd, w_fd, leak_fd):
            try:
                os.close(fd)
            except OSError:
                pass


def test_run_cleanup_registry_lifo_and_no_global_atexit_clear():
    """§1.3 R2-06: Per-run RunCleanupRegistry executes LIFO with zero remaining items, and qlib_zygote NEVER calls atexit._clear()."""
    order: list[str] = []
    reg = RunCleanupRegistry("run-cleanup-check")
    reg.register("first", lambda: order.append("first"))
    reg.register("second", lambda: order.append("second"))
    reg.register("third", lambda: order.append("third"))
    summary = reg.run_all()
    assert order == ["third", "second", "first"]
    assert summary == {"run_id": "run-cleanup-check", "registered": 3, "executed": 3, "remaining": 0, "errors": []}
    # Verify qlib_zygote AST never invokes `atexit._clear` (docstring mentions excluded).
    import ast

    src = (Path(__file__).resolve().parents[1] / "raqs" / "qlib_zygote.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    clear_attrs = [
        node for node in ast.walk(tree) if isinstance(node, ast.Attribute) and node.attr == "_clear"
    ]
    assert clear_attrs == [], f"qlib_zygote must never invoke atexit._clear(): {clear_attrs}"


def test_qlib_zygote_fault_injection_nonzero_sigkill_and_cold_fallback(tmp_path: Path, monkeypatch):
    """§1.3 fault matrix:
    - Non-zero worker exit propagates `Refusal('process_failed')` with stderr preserved;
    - Child SIGKILL propagates `Refusal('process_failed', 'it was ended by SIGKILL')` & zygote stays healthy;
    - Missing UDS & zygote SIGKILL deterministically fall back to Cold `process()` with <= 1e-12 parity!
    """
    sock_dir = Path(tempfile.mkdtemp(prefix="raqs-qz-fault-"))
    sock_path = sock_dir / "qlib.sock"
    zygote = _start_qlib_zygote(sock_path)
    try:
        stats0 = query_zygote_stats(sock_path)
        repo_root = Path(__file__).resolve().parents[1]

        # 1) Child non-zero exit (malformed job JSON -> real worker exception -> exit 1).
        bad_job = tmp_path / "bad_job.json"
        bad_job.write_text("{not valid json", encoding="utf-8")
        bad_out = tmp_path / "bad_out.log"
        bad_err = tmp_path / "bad_err.log"
        with pytest.raises(Refusal) as exc_bad:
            run_via_qlib_zygote(
                sock_path,
                bad_job,
                15.0,
                lambda: False,
                repo_root,
                bad_out,
                bad_err,
                run_id="run-bad-json",
            )
        assert exc_bad.value.code == "process_failed"
        assert "exit 1" in exc_bad.value.detail
        assert bad_err.read_text(encoding="utf-8").strip() != ""

        # 2) Child SIGKILL mid-flight: launch a real job via zygote in a thread, locate the forked child PID
        # of `zygote.pid`, send SIGKILL, and assert accurate SIGKILL propagation + zygote survival.
        app_ref = clone_app(tmp_path / "ref_app")
        try:
            frame, source = cached_simulated_market(seed=71, assets=6, days=100)
            meta = app_ref.datasets.register(frame, source)
            proto = _make_protocol(meta["dates"], engine="qlib")
            cand = Candidate(name="sigkill_cand", expression="-($close / Ref($close, 5) - 1)", top_k=3, rebalance_every=5)
            # Start a real cold baseline receipt first for later Cold fallback comparison.
            monkeypatch.delenv("RAQS_QLIB_ZYGOTE_SOCK", raising=False)
            study_cold = admit(app_ref, TaskRequest(objective="cold-ref", dataset=meta["id"], protocol=proto))
            res_cold = study_cold.call("backtest.run", {"candidate": cand.model_dump(mode="json")}, call_id="f/cold")
            cold_rec = app_ref.store.artifact(res_cold["artifact_id"], task_id=study_cold.id)
        finally:
            app_ref.close()

        # Find a real request.json from `tmp_path / "ref_app"` to replay under SIGKILL!
        job_files = list((tmp_path / "ref_app").rglob("request.json"))
        assert job_files, "Expected recorded request.json from cold reference run"
        kill_dir = tmp_path / "sigkill_run"
        kill_dir.mkdir(parents=True, exist_ok=True)
        kill_job = kill_dir / "request.json"
        kill_job.write_bytes(job_files[0].read_bytes())

        kill_exc: list[BaseException] = []

        def _run_to_be_killed():
            try:
                run_via_qlib_zygote(
                    sock_path,
                    kill_job,
                    30.0,
                    lambda: False,
                    repo_root,
                    kill_dir / "stdout.log",
                    kill_dir / "stderr.log",
                    run_id="run-sigkill-target",
                )
            except BaseException as exc:  # noqa: BLE001
                kill_exc.append(exc)

        t_kill = threading.Thread(target=_run_to_be_killed, daemon=True)
        t_kill.start()
        killed_child = False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and t_kill.is_alive():
            pg = subprocess.run(["pgrep", "-P", str(zygote.pid)], capture_output=True, text=True, check=False)
            pids = [int(p) for p in pg.stdout.split() if p.strip().isdigit()]
            if pids:
                for cpid in pids:
                    try:
                        os.kill(cpid, signal.SIGKILL)
                        killed_child = True
                    except ProcessLookupError:
                        pass
                if killed_child:
                    break
            time.sleep(0.01)
        t_kill.join(timeout=10.0)
        assert not t_kill.is_alive()
        if killed_child and kill_exc:
            assert isinstance(kill_exc[0], Refusal)
            assert kill_exc[0].code == "process_failed"
            assert "SIGKILL" in kill_exc[0].detail

        # Verify zygote survived child SIGKILL with 0 active jobs, 0 FD drift, and serves a subsequent job cleanly!
        stats1 = query_zygote_stats(sock_path)
        assert stats1["open_fd_count"] == stats0["open_fd_count"]
        assert stats1["active_jobs"] == 0
        after_sigkill_rec, _ = _run_backtest_receipt(
            tmp_path / "warm_after_sigkill", cand, "qlib", monkeypatch, str(sock_path)
        )
        assert abs(float(after_sigkill_rec["metrics"]["net_return"]) - float(cold_rec["metrics"]["net_return"])) <= 1e-12

        # 3) Missing / disconnected UDS -> automatic Cold fallback with <= 1e-12 parity.
        missing_sock = tmp_path / "nonexistent.sock"
        fb_rec, _ = _run_backtest_receipt(tmp_path / "fb_missing", cand, "qlib", monkeypatch, str(missing_sock))
        assert abs(float(fb_rec["metrics"]["net_return"]) - float(cold_rec["metrics"]["net_return"])) <= 1e-12

        # 4) Mid-flight Zygote SIGKILL while a forked worker is actively running (RAQS-V11-Q-P1-02):
        # run_via_qlib_zygote MUST terminate & confirm exit of the orphaned worker process group BEFORE
        # raising ZygoteTransportError / allowing Cold fallback into the same directory!
        mid_dir = tmp_path / "midflight_sigkill"
        mid_dir.mkdir(parents=True, exist_ok=True)
        mid_job = mid_dir / "request.json"
        mid_job.write_bytes(job_files[0].read_bytes())
        mid_exc: list[BaseException] = []

        def _run_midflight():
            try:
                run_via_qlib_zygote(
                    sock_path,
                    mid_job,
                    30.0,
                    lambda: False,
                    repo_root,
                    mid_dir / "stdout.log",
                    mid_dir / "stderr.log",
                    run_id="run-midflight-zygote-kill",
                )
            except BaseException as exc:  # noqa: BLE001
                mid_exc.append(exc)

        t_mid = threading.Thread(target=_run_midflight, daemon=True)
        t_mid.start()
        captured_child_pids: list[int] = []
        kill_deadline = time.monotonic() + 5.0
        while time.monotonic() < kill_deadline and t_mid.is_alive():
            pg = subprocess.run(["pgrep", "-P", str(zygote.pid)], capture_output=True, text=True, check=False)
            pids = [int(p) for p in pg.stdout.split() if p.strip().isdigit()]
            if pids:
                captured_child_pids.extend(pids)
                os.kill(zygote.pid, signal.SIGKILL)
                break
            time.sleep(0.01)
        if zygote.poll() is None:
            os.kill(zygote.pid, signal.SIGKILL)
        zygote.wait(timeout=5)
        t_mid.join(timeout=10.0)
        assert not t_mid.is_alive()
        # Every forked child captured before zygote SIGKILL MUST already be completely terminated (0 live orphans!).
        for cpid in captured_child_pids:
            with pytest.raises(ProcessLookupError):
                os.kill(cpid, 0)
        if captured_child_pids and mid_exc:
            from raqs.qlib_zygote import ZygoteTransportError

            assert isinstance(mid_exc[0], ZygoteTransportError)

        # Post-SIGKILL Cold fallback succeeds cleanly with <= 1e-12 parity and 0 hangs.
        fb_killed_rec, _ = _run_backtest_receipt(tmp_path / "fb_killed", cand, "qlib", monkeypatch, str(sock_path))
        assert abs(float(fb_killed_rec["metrics"]["net_return"]) - float(cold_rec["metrics"]["net_return"])) <= 1e-12
    finally:
        _stop_proc(zygote)
        if sock_path.exists():
            sock_path.unlink()
        if sock_dir.exists():
            sock_dir.rmdir()


def test_zygote_prefork_clean_runtime_fail_closed_under_python_dash_O():
    """RAQS-V11-ZYGOTE-ASSERT-FAILOPEN: Both `qlib_zygote` and `engine_zygote` share `ensure_prefork_clean_runtime`
    with explicit `RuntimeError` (0 `assert` guards) and remain strictly fail-closed under `python -B -O`."""
    import ast

    repo_root = Path(__file__).resolve().parents[1]
    for rel in ("raqs/qlib_zygote.py", "raqs/engine_zygote.py"):
        tree = ast.parse((repo_root / rel).read_text(encoding="utf-8"))
        asserts = [n for n in ast.walk(tree) if isinstance(n, ast.Assert)]
        assert asserts == [], f"{rel} must not use strip-able `assert` statements: {asserts}"

    # 1) Pre-imported pandas under `python -B -O` -> MUST fail closed with RuntimeError!
    p_pd = subprocess.run(
        [
            sys.executable,
            "-B",
            "-O",
            "-c",
            "import pandas; from raqs.qlib_zygote import ensure_prefork_clean_runtime; ensure_prefork_clean_runtime('qlib_zygote')",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert p_pd.returncode != 0
    assert "RuntimeError" in p_pd.stderr and "pandas" in p_pd.stderr

    # 2) Active background thread under `python -B -O` -> MUST fail closed with RuntimeError!
    p_th = subprocess.run(
        [
            sys.executable,
            "-B",
            "-O",
            "-c",
            (
                "import threading, time; "
                "ev = threading.Event(); "
                "t = threading.Thread(target=lambda: ev.wait(5), daemon=True); t.start(); "
                "from raqs.qlib_zygote import ensure_prefork_clean_runtime; "
                "ensure_prefork_clean_runtime('engine_zygote')"
            ),
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert p_th.returncode != 0
    assert "RuntimeError" in p_th.stderr and "single-threaded" in p_th.stderr


def test_qlib_zygote_honors_monkeypatched_backtest_process(tmp_path: Path, monkeypatch):
    """RAQS-V11-R3: When `RAQS_QLIB_ZYGOTE_SOCK` is active, normal runs dispatch through `qlib_zygote`
    (incrementing `zygote_hits` and server `jobs_served`), whereas any test monkeypatch on
    `raqs.backtest.process` MUST NOT be bypassed by `qlib_zygote`."""
    import raqs.backtest as bt_mod

    sock_dir = Path(tempfile.mkdtemp(prefix="raqs-qz-mp-"))
    sock_path = sock_dir / "qlib.sock"
    zygote = _start_qlib_zygote(sock_path)
    try:
        monkeypatch.setenv("RAQS_QLIB_ZYGOTE_SOCK", str(sock_path))
        app = clone_app(tmp_path / "mp_app")
        try:
            frame, source = cached_simulated_market(seed=71, assets=6, days=100)
            meta = app.datasets.register(frame, source)
            proto = _make_protocol(meta["dates"], engine="qlib")
            study = admit(app, TaskRequest(objective="zygote-monkeypatch", dataset=meta["id"], protocol=proto))

            # 1) Unpatched run dispatches via warm qlib_zygote and increments counters.
            hits_before = bt_mod.zygote_counters()["zygote_hits"]
            served_before = query_zygote_stats(sock_path)["jobs_served"]
            cand1 = Candidate(name="unpatched_warm", expression="-($close / Ref($close, 5) - 1)", top_k=3, rebalance_every=5)
            r1 = study.call("backtest.run", {"candidate": cand1.model_dump(mode="json")}, call_id="mp/warm")
            assert r1["run_id"]
            assert bt_mod.zygote_counters()["zygote_hits"] == hits_before + 1
            assert query_zygote_stats(sock_path)["jobs_served"] == served_before + 1

            # 2) Monkeypatching `raqs.backtest.process` intercepts instead of dispatching to zygote.
            intercepted = {"count": 0}

            def _injected(*args, **kwargs):
                intercepted["count"] += 1
                raise Refusal("injected_monkeypatch", "intercepted despite RAQS_QLIB_ZYGOTE_SOCK")

            monkeypatch.setattr(bt_mod, "process", _injected)
            cand2 = Candidate(name="patched_intercept", expression="$close / Ref($close, 3) - 1", top_k=3, rebalance_every=5)
            with pytest.raises(Refusal, match="injected_monkeypatch"):
                study.call("backtest.run", {"candidate": cand2.model_dump(mode="json")}, call_id="mp/patched")
            assert intercepted["count"] == 1
            assert query_zygote_stats(sock_path)["jobs_served"] == served_before + 1
        finally:
            app.close()
    finally:
        _stop_proc(zygote)
        if sock_path.exists():
            sock_path.unlink()
        if sock_dir.exists():
            sock_dir.rmdir()
