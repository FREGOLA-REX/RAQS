"""Regression tests for RAQS rev=12 root fixes:
- W1-DEFECT-01: Read-only pre-open 0-byte SQLite schema/version guard in `raqs.store.Store`.
- OBS-RQ-V11-ZYGOTE-PPID: Parent-death & socket-unlink auto-exit in `qlib_zygote` & `engine_zygote` (0 asserts, -O safe).
- Phase 2b lossless speedup: expanded pandas-free preloads & lazy sklearn/statsmodels/risk preserve exact measured_identity
  and 20_000 paired block bootstrap draws invariant.
"""

from __future__ import annotations

import hashlib
import inspect
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pandas as pd
import pytest

from raqs.app import App
from raqs.backtest import measured_identity
from raqs.contracts import Candidate, CompositionSpec, Protocol, Refusal, Settings, TaskRequest
from raqs.data import simulated_market
from raqs.models import signal as research_signal
from raqs.selection import paired_block_bootstrap_p_value
from raqs.store import CURRENT_SCHEMA_USER_VERSION, Store, assert_compatible_research_sqlite


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_w1_defect_01_research_sqlite_zero_byte_downgrade_and_schema_guards(tmp_path: Path):
    """W1-DEFECT-01: All 6 Engine SQLite compatibility cases fail closed with 0 bytes modified and 0 WAL/SHM residual."""
    # 1. Clean new DB stamps PRAGMA user_version == CURRENT_SCHEMA_USER_VERSION (1).
    clean_root = tmp_path / "clean"
    s = Store(clean_root)
    try:
        assert s.db.execute("PRAGMA user_version").fetchone()[0] == CURRENT_SCHEMA_USER_VERSION
    finally:
        s.close()

    # 2. Legacy user_version == 0 DB upgrades smoothly to 1 while preserving existing rows.
    legacy_root = tmp_path / "legacy"
    legacy_root.mkdir()
    legacy_db = legacy_root / "research.sqlite"
    conn = sqlite3.connect(legacy_db)
    conn.execute("CREATE TABLE store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    conn.execute("INSERT INTO store_meta(key, value) VALUES('instance_id', 'eng-legacy-0001')")
    conn.execute("PRAGMA user_version = 0")
    conn.commit()
    conn.close()
    s_leg = Store(legacy_root)
    try:
        assert s_leg.instance_id == "eng-legacy-0001"
        assert s_leg.db.execute("PRAGMA user_version").fetchone()[0] == CURRENT_SCHEMA_USER_VERSION
    finally:
        s_leg.close()

    # 3. 0444 read-only file inside 0555 read-only directory with future user_version = 999.
    ro_root = tmp_path / "ro_future"
    ro_root.mkdir()
    ro_db = ro_root / "research.sqlite"
    conn = sqlite3.connect(ro_db)
    conn.execute("CREATE TABLE store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    conn.execute("PRAGMA user_version = 999")
    conn.commit()
    conn.close()
    ro_hash = _sha256(ro_db)
    os.chmod(ro_db, 0o444)
    os.chmod(ro_root, 0o555)
    try:
        with pytest.raises(Refusal, match="incompatible_sqlite_schema") as exc_info:
            Store(ro_root)
        assert "999" in str(exc_info.value)
        assert _sha256(ro_db) == ro_hash
        assert not (ro_root / "research.sqlite-wal").exists()
        assert not (ro_root / "research.sqlite-shm").exists()
    finally:
        os.chmod(ro_root, 0o755)
        os.chmod(ro_db, 0o644)

    # 4. Active un-checkpointed WAL carrying user_version = 999 (copied without -shm) -> 0 bytes changed, 0 residual -shm.
    wal_src = tmp_path / "wal_src"
    wal_src.mkdir()
    src_db = wal_src / "research.sqlite"
    c1 = sqlite3.connect(src_db)
    c1.execute("PRAGMA journal_mode=WAL")
    c1.execute("CREATE TABLE store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    c1.commit()
    c2 = sqlite3.connect(src_db)
    c2.execute("BEGIN")
    c2.execute("SELECT * FROM store_meta").fetchall()
    c1.execute("PRAGMA user_version = 999")
    c1.commit()
    wal_only = tmp_path / "wal_only"
    wal_only.mkdir()
    (wal_only / "research.sqlite").write_bytes(src_db.read_bytes())
    (wal_only / "research.sqlite-wal").write_bytes((wal_src / "research.sqlite-wal").read_bytes())
    c2.rollback()
    c2.close()
    c1.close()
    h_db = _sha256(wal_only / "research.sqlite")
    h_wal = _sha256(wal_only / "research.sqlite-wal")
    with pytest.raises(Refusal, match="incompatible_sqlite_schema") as wal_exc:
        Store(wal_only)
    assert "999" in str(wal_exc.value)
    assert _sha256(wal_only / "research.sqlite") == h_db
    assert _sha256(wal_only / "research.sqlite-wal") == h_wal
    assert not (wal_only / "research.sqlite-shm").exists(), "Transient -shm must be removed on rejection"

    # 5. Negative PRAGMA user_version (-5) -> fail-closed, 0 bytes modified.
    neg_root = tmp_path / "neg_uv"
    neg_root.mkdir()
    neg_db = neg_root / "research.sqlite"
    conn = sqlite3.connect(neg_db)
    conn.execute("PRAGMA user_version = -5")
    conn.commit()
    conn.close()
    h_neg = _sha256(neg_db)
    with pytest.raises(Refusal, match="incompatible_sqlite_schema"):
        Store(neg_root)
    assert _sha256(neg_db) == h_neg
    assert not (neg_root / "research.sqlite-wal").exists()

    # 6. Evolved schema missing required core column -> fail-closed `<unreadable_schema>`, 0 bytes modified.
    evolved_root = tmp_path / "evolved_schema"
    evolved_root.mkdir()
    evolved_db = evolved_root / "research.sqlite"
    conn = sqlite3.connect(evolved_db)
    conn.execute("CREATE TABLE tasks(task_uuid TEXT PRIMARY KEY)")
    conn.execute("PRAGMA user_version = 1")
    conn.commit()
    conn.close()
    h_ev = _sha256(evolved_db)
    with pytest.raises(Refusal, match="<unreadable_schema>"):
        assert_compatible_research_sqlite(evolved_db)
    assert _sha256(evolved_db) == h_ev


@pytest.mark.parametrize("module_name", ["raqs.qlib_zygote", "raqs.engine_zygote"])
def test_obs_rq_v11_zygote_auto_exits_on_parent_sigkill_under_optimize(module_name: str):
    """OBS-RQ-V11-ZYGOTE-PPID: Both zygotes detect SIGKILL'd direct parent within <=1.5s and exit cleanly
    under `python -B -O`, EVEN WHEN a live ancestor `RAQS_ZYGOTE_PARENT_PID` is inherited in os.environ."""
    sock_dir = Path(tempfile.mkdtemp(prefix="raqs-zp-", dir="/tmp"))
    sock = sock_dir / "z.sock"
    launcher_code = f"""
import os, subprocess, sys, time
sock = sys.argv[1]
proc = subprocess.Popen(
    [sys.executable, "-B", "-O", "-m", {module_name!r}, sock],
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
)
line = proc.stdout.readline().strip()
assert line == "READY", f"unexpected ready line: {{line!r}}, stderr={{proc.stderr.read()!r}}"
sys.stdout.write(f"{{proc.pid}}\\n")
sys.stdout.flush()
time.sleep(60)
"""
    wrapper = subprocess.Popen(
        [sys.executable, "-B", "-c", launcher_code, str(sock)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={
            **os.environ,
            "PYTHONDONTWRITEBYTECODE": "1",
            # Deliberately inject a LIVE ancestor PID to prove direct-parent SIGKILL still triggers auto-exit.
            "RAQS_ZYGOTE_PARENT_PID": str(os.getpid()),
        },
    )
    zygote_pid: int | None = None
    try:
        pid_line = wrapper.stdout.readline().strip()
        assert pid_line.isdigit(), f"Failed to launch {module_name}: {wrapper.stderr.read()}"
        zygote_pid = int(pid_line)
        assert sock.exists()
        # Hard-kill direct parent wrapper so it cannot send SIGTERM to the zygote.
        t0 = time.monotonic()
        os.kill(wrapper.pid, signal.SIGKILL)
        wrapper.wait(timeout=5)
        deadline = t0 + 1.5
        alive = True
        while time.monotonic() < deadline:
            try:
                os.kill(zygote_pid, 0)
            except ProcessLookupError:
                alive = False
                break
            time.sleep(0.05)
        elapsed = time.monotonic() - t0
        assert not alive, f"{module_name} (pid={zygote_pid}) lingered {elapsed:.2f}s after direct parent SIGKILL (live ancestor RAQS_ZYGOTE_PARENT_PID present)"
        assert not sock.exists(), f"{module_name} left stale socket after parent-death auto-exit"
    finally:
        if wrapper.poll() is None:
            wrapper.kill()
            wrapper.wait(timeout=5)
        if zygote_pid is not None:
            try:
                os.kill(zygote_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        shutil.rmtree(sock_dir, ignore_errors=True)


def test_phase2b_zygote_preloads_preserve_cold_warm_identity_and_20k_draws(tmp_path: Path, monkeypatch):
    """Phase 2b: Expanded pandas-free zygote preloads & lazy sklearn/statsmodels/risk keep bit-exact Cold==Warm identity and draws==20_000."""
    # 1. Verify draws == 20_000 default is untouched.
    sig = inspect.signature(paired_block_bootstrap_p_value)
    assert sig.parameters["draws"].default == 20_000

    # 2. Verify zero Python `assert` statements in qlib_zygote.py and engine_zygote.py.
    repo_root = Path(__file__).resolve().parents[1]
    for rel in ("raqs/qlib_zygote.py", "raqs/engine_zygote.py"):
        src = (repo_root / rel).read_text(encoding="utf-8")
        for lineno, line in enumerate(src.splitlines(), 1):
            stripped = line.lstrip()
            assert not stripped.startswith("assert "), f"Found bare assert at {rel}:{lineno}"

    # 3. Cold vs Warm zygote bit-exact measured_identity check.
    sock_dir = Path(tempfile.mkdtemp(prefix="raqs-qz-", dir="/tmp"))
    sock = sock_dir / "qz.sock"
    zproc = subprocess.Popen(
        [sys.executable, "-B", "-O", "-m", "raqs.qlib_zygote", str(sock)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
    )
    try:
        assert zproc.stdout.readline().strip() == "READY", zproc.stderr.read()
        frame, src = simulated_market(seed=71, assets=6, days=90)
        cand = Candidate(name="parity-mom5", expression="$close/Ref($close,5)-1", top_k=2)

        # Cold run
        monkeypatch.delenv("RAQS_QLIB_ZYGOTE_SOCK", raising=False)
        app_cold = App(tmp_path / "cold", Settings())
        try:
            meta = app_cold.datasets.register(frame, src)
            dates = meta["dates"]
            proto = Protocol(
                train_end=dates[24],
                search_start=dates[25],
                search_end=dates[64],
                accept_start=dates[65],
                accept_end=dates[-1],
            )
            req = TaskRequest(objective="Cold parity", dataset=meta["id"], protocol=proto)
            sid = app_cold.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
            app_cold.studies.begin(sid, {"engine": "test"})
            cold_res = app_cold.engine.run(sid, meta["id"], proto, cand)
            cold_art = app_cold.store.artifact(cold_res["artifact_id"], task_id=sid)
        finally:
            app_cold.close()

        # Warm zygote run
        monkeypatch.setenv("RAQS_QLIB_ZYGOTE_SOCK", str(sock))
        app_warm = App(tmp_path / "warm", Settings())
        try:
            meta_w = app_warm.datasets.register(frame, src)
            req_w = TaskRequest(objective="Warm parity", dataset=meta_w["id"], protocol=proto)
            sid_w = app_warm.studies.create(req_w.model_dump(mode="json"), {"engine": "test"})["study_id"]
            app_warm.studies.begin(sid_w, {"engine": "test"})
            warm_res = app_warm.engine.run(sid_w, meta_w["id"], proto, cand)
            warm_art = app_warm.store.artifact(warm_res["artifact_id"], task_id=sid_w)
        finally:
            app_warm.close()

        assert measured_identity(warm_art) == measured_identity(cold_art)
    finally:
        zproc.terminate()
        zproc.wait(timeout=5)
        shutil.rmtree(sock_dir, ignore_errors=True)


def test_v12_s7_p1_01_single_factor_learned_composition_receives_forward_labels():
    """V12-S7-P1-01: Single-factor (extra_features=()) candidates using learned composition (`ic`, `icir_net_cost`)
    MUST compute forward labels so compose() fits non-empty weights and produces non-empty signal rows."""
    frame, _ = simulated_market(seed=71, assets=8, days=120)
    dates = sorted(frame.date.unique())
    proto = Protocol(
        train_end=dates[24],
        search_start=dates[25],
        search_end=dates[89],
        accept_start=dates[90],
        accept_end=dates[-1],
    )
    # Build single-column (instrument, datetime) MultiIndex feature frame (extra_features=()).
    piv = frame.pivot(index="date", columns="instrument", values="close").sort_index()
    mom5 = (piv / piv.shift(5) - 1.0).stack().rename("$close/Ref($close,5)-1")
    mom5.index = pd.MultiIndex.from_arrays(
        [mom5.index.get_level_values("instrument"), pd.to_datetime(mom5.index.get_level_values("date"))],
        names=["instrument", "datetime"],
    )
    features = mom5.to_frame()
    pool = pd.DataFrame(index=features.index)

    for comp_kind in ("ic", "icir_net_cost"):
        cand = Candidate(
            name=f"single-factor-{comp_kind}",
            expression="$close/Ref($close,5)-1",
            extra_features=(),
            top_k=2,
            composition=CompositionSpec(
                kind=comp_kind,
                refit_every=10,
                lookback=20,
                min_observations=10,
                nonnegative=False,
            ),
        )
        _, result, _, details = research_signal(features, frame, pool, proto, cand)
        weights = details["composition_weights"]
        fitted_count = sum(1 for row in weights if row.get("status") == "fitted")
        assert len(result) > 0, f"Single-factor {comp_kind} collapsed to empty signal: {weights[:2]}"
        assert fitted_count > 0, f"Single-factor {comp_kind} had 0 fitted refits: {weights[:3]}"
