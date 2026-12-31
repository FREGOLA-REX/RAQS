"""Verification suite for TEST-SPEED-OPTIMIZATION-PLAN.md v1.2 zero-race safety gates:
- §1.4 (EXP-R2-07): Trust-bound atomic `timings-manifest.v2.json` 6-point validator + all 4 negative
  fail-closed tests (corrupt JSON, fingerprint/lockfile drift, non-monotonic version rollback,
  concurrent cross-process R/W) + phase_failed write lock (§3.2.1).
- §2.3 (EXP-R1-04): Fail-closed SQLite template freeze (`wal_checkpoint(TRUNCATE)` -> `journal_mode=DELETE`),
  whitelist cloner rejecting `.wal`/`-wal`/`-shm`/`.sock`/`.lock`/`.tmp`/symlink, and inode zero-overlap.
- §2.3.1 (EXP-R2-09): Full-fingerprint read-only fixture cache + Mutation Sentinel (DataFrame mutation,
  `df.attrs` poison, `dtype`/`index.name` mutation, `source` mutation, `base_sha256` tamper fail-closed,
  and single-dimension fingerprint miss).
- §4 (EXP-R1-12): `verify-collection-integrity.py` monotonic non-regression comparator & `draws === 20_000`.
"""

from __future__ import annotations

import copy
import json
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from tests._speedup_support import (
    FALLBACK_CANDIDATE_FP_MISMATCH,
    FALLBACK_COLLECTION_INCOMPATIBLE,
    FALLBACK_LOCKFILE_OR_CONFIG_DRIFT,
    FALLBACK_MANIFEST_CORRUPT,
    FALLBACK_MANIFEST_MISSING,
    FALLBACK_NON_MONOTONIC_VERSION,
    FullFingerprintFixtureCache,
    clone_clean_template,
    compute_repo_trust_fingerprint,
    freeze_sqlite_template,
    load_timings_manifest,
    write_timings_manifest,
)

# ---------------------------------------------------------------------------
# §1.4 (EXP-R2-07): timings-manifest.v2.json atomic publish & 4 negative gates
# ---------------------------------------------------------------------------


def test_timings_manifest_v2_trust_validation_and_all_four_negative_gates(tmp_path: Path):
    repo_root = Path(__file__).resolve().parents[1]
    ids = ["tests/a.py::test_1", "tests/b.py::test_2", "tests/c.py::test_3"]
    trust = compute_repo_trust_fingerprint(repo_root, suite_id="raqs.pytest-full", collection_ids=ids)
    items = [
        {"id": "tests/a.py::test_1", "duration_s": 12.5, "bucket": "heavy"},
        {"id": "tests/b.py::test_2", "duration_s": 3.1, "bucket": "normal"},
        {"id": "tests/c.py::test_3", "duration_s": 0.4, "bucket": "normal"},
    ]

    # Missing file -> fail-closed MANIFEST_MISSING.
    got, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids)
    assert got is None and reason == FALLBACK_MANIFEST_MISSING

    # §3.2.1 hard lock: refusing to publish manifest when any phase failed.
    with pytest.raises(RuntimeError, match="phase failed"):
        write_timings_manifest(tmp_path, suite_id="raqs.pytest-full", items=items, trust=trust, phase_failed=True)

    # Valid publish -> version_seq=1 passes 6-point check cleanly.
    v1_path = write_timings_manifest(tmp_path, suite_id="raqs.pytest-full", items=items, trust=trust)
    assert v1_path.name == "timings-manifest.v1.json"
    loaded, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids)
    assert reason is None and loaded is not None and loaded["version_seq"] == 1

    # Publish v2 -> version_seq=2 monotonic advance.
    v2_path = write_timings_manifest(tmp_path, suite_id="raqs.pytest-full", items=items, trust=trust)
    assert v2_path.name == "timings-manifest.v2.json"

    # Negative 1: Corrupt / truncated JSON -> MANIFEST_CORRUPT.
    cur_path = tmp_path / "timings-manifest.current.json"
    v2_raw = cur_path.read_text(encoding="utf-8")
    cur_path.write_text('{"schema_version": "2.0", "items": [', encoding="utf-8")
    got, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids)
    assert got is None and reason == FALLBACK_MANIFEST_CORRUPT
    cur_path.write_text(v2_raw, encoding="utf-8")

    # Negative 2a: Candidate FP mismatch -> CANDIDATE_FP_MISMATCH.
    bad_fp_trust = {**trust, "candidate_fp": "0" * 64}
    got, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=bad_fp_trust, current_item_ids=ids)
    assert got is None and reason == FALLBACK_CANDIDATE_FP_MISMATCH

    # Negative 2b: Lockfile / config drift -> LOCKFILE_OR_CONFIG_DRIFT.
    bad_lock_trust = {**trust, "lockfile_sha256": "f" * 64}
    got, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=bad_lock_trust, current_item_ids=ids)
    assert got is None and reason == FALLBACK_LOCKFILE_OR_CONFIG_DRIFT

    # Negative 3: Rollback to stale low version_seq (v1 copied over current while hwm == 2) -> NON_MONOTONIC_VERSION.
    cur_path.write_text(v1_path.read_text(encoding="utf-8"), encoding="utf-8")
    got, reason = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids)
    assert got is None and reason == FALLBACK_NON_MONOTONIC_VERSION
    cur_path.write_text(v2_raw, encoding="utf-8")

    # Collection incompatibility: ghost ID or missing ID in strict mode -> COLLECTION_INCOMPATIBLE.
    got, reason = load_timings_manifest(
        tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids[:2]
    )
    assert got is None and reason == FALLBACK_COLLECTION_INCOMPATIBLE

    # Negative 4: Concurrent R/W stress under flock produces ZERO JSON tear or corruption.
    def _writer(idx: int) -> None:
        write_timings_manifest(tmp_path, suite_id="raqs.pytest-full", items=items, trust=trust)

    def _reader(idx: int) -> None:
        m, r = load_timings_manifest(tmp_path, suite_id="raqs.pytest-full", expected_trust=trust, current_item_ids=ids)
        assert r is None and m is not None and m["schema_version"] == "2.0"

    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = [ex.submit(_writer if i % 2 == 0 else _reader, i) for i in range(24)]
        for f in futs:
            f.result()


# ---------------------------------------------------------------------------
# §2.3 (EXP-R1-04): Fail-closed SQLite template freeze, whitelist & inode check
# ---------------------------------------------------------------------------


def test_sqlite_template_freeze_and_fail_closed_whitelist_cloner(tmp_path: Path):
    tpl = tmp_path / "template"
    tpl.mkdir()
    db_path = tpl / "store.sqlite"
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT);")
    conn.execute("INSERT INTO items VALUES (1, 'alpha');")
    conn.commit()
    conn.close()

    # Freeze runs wal_checkpoint(TRUNCATE) + journal_mode=DELETE -> zero -wal/-shm files remain.
    freeze_info = freeze_sqlite_template(tpl)
    assert "store.sqlite" in freeze_info["checkpointed_dbs"]
    assert not (tpl / "store.sqlite-wal").exists()
    assert not (tpl / "store.sqlite-shm").exists()

    # Clean clone succeeds with zero inode overlap & zero path overlap.
    dst = tmp_path / "clone_ok"
    clone_info = clone_clean_template(tpl, dst)
    assert clone_info["files_copied"] == 1
    assert clone_info["inode_overlap"] == 0
    assert clone_info["path_overlap"] == 0
    # Verify cloned DB has intact data and independent writes do not touch template.
    c_dst = sqlite3.connect(str(dst / "store.sqlite"))
    assert c_dst.execute("SELECT name FROM items WHERE id=1").fetchone() == ("alpha",)
    c_dst.execute("INSERT INTO items VALUES (2, 'beta');")
    c_dst.commit()
    c_dst.close()
    c_tpl = sqlite3.connect(str(db_path))
    assert c_tpl.execute("SELECT COUNT(*) FROM items").fetchone() == (1,)
    c_tpl.close()

    # Fail-closed rejection on EVERY forbidden suffix & symlink.
    for bad_name in ("store.sqlite-wal", "store.sqlite-shm", "stale.sock", "run.pid", "db.lock", "half.tmp"):
        bad_file = tpl / bad_name
        bad_file.write_bytes(b"forbidden")
        try:
            with pytest.raises(RuntimeError, match="Fail-closed template clone refused"):
                clone_clean_template(tpl, tmp_path / f"clone_bad_{bad_name}")
        finally:
            bad_file.unlink()

    sym = tpl / "link_to_db"
    sym.symlink_to(db_path)
    try:
        with pytest.raises(RuntimeError, match="Fail-closed template clone refused"):
            clone_clean_template(tpl, tmp_path / "clone_bad_sym")
    finally:
        sym.unlink()


# ---------------------------------------------------------------------------
# §2.3.1 (EXP-R2-09): Full-fingerprint fixture cache & Mutation Sentinel
# ---------------------------------------------------------------------------


def test_full_fingerprint_fixture_cache_mutation_sentinel_and_miss_rules():
    from raqs.data import simulated_market

    cache = FullFingerprintFixtureCache()
    params = {"seed": 71, "assets": 4, "days": 40}
    key = cache.compute_key(fn_name="simulated_market", params=params)

    # First read: cache miss -> builds & freezes immutable bytes + base_sha256.
    df_a, src_a = cache.get_or_build(key, lambda: simulated_market(**params))
    assert cache.misses == 1 and cache.hits == 0
    base_sha_before = cache.base_sha256(key)
    assert base_sha_before is not None

    # Capture immutable reference snapshot BEFORE Test A poisons everything.
    ref_close0 = float(df_a["close"].iloc[0])
    ref_dtypes = {str(c): str(df_a[c].dtype) for c in df_a.columns}
    ref_attrs = copy.deepcopy(dict(df_a.attrs))
    ref_src = copy.deepcopy(src_a)
    ref_index_name = df_a.index.name
    ptr_a = df_a["close"].to_numpy().__array_interface__["data"][0]

    # Test A maliciously corrupts DataFrame values, attrs, dtype, index.name, and source dict!
    df_a.iloc[0, df_a.columns.get_loc("close")] = -999999.0
    df_a.attrs["poison"] = {"k": [1, 2, 3]}
    df_a["volume"] = df_a["volume"].astype("float32")
    df_a.index.name = "POISONED_INDEX"
    src_a["poison_key"] = "corrupted"

    # Test B reads same cache_key -> MUST be 100% clean, base_sha256 unchanged, zero buffer overlap!
    df_b, src_b = cache.get_or_build(key, lambda: (_ for _ in ()).throw(AssertionError("should hit cache")))
    assert cache.hits == 1
    assert cache.base_sha256(key) == base_sha_before
    assert float(df_b["close"].iloc[0]) == ref_close0
    assert {str(c): str(df_b[c].dtype) for c in df_b.columns} == ref_dtypes
    assert dict(df_b.attrs) == ref_attrs and "poison" not in df_b.attrs
    assert df_b.index.name == ref_index_name
    assert src_b == ref_src and "poison_key" not in src_b
    ptr_b = df_b["close"].to_numpy().__array_interface__["data"][0]
    assert ptr_b != ptr_a, "Cached DataFrames must never alias writable underlying numpy buffers"

    # Single-dimension fingerprint changes MUST produce distinct keys & force cache misses!
    key_cost = cache.compute_key(fn_name="simulated_market", params=params, cost_model_sha="changed-cost")
    key_cal = cache.compute_key(fn_name="simulated_market", params=params, calendar_tz_sha="changed-cal")
    key_cfg = cache.compute_key(fn_name="simulated_market", params=params, config_sha="changed-cfg")
    key_fp = cache.compute_key(fn_name="simulated_market", params=params, candidate_fp="changed-fp")
    assert len({key, key_cost, key_cal, key_cfg, key_fp}) == 5

    # Tampered underlying bytes MUST fail closed with FIXTURE_BASE_SHA256_MISMATCH!
    pq_bytes, meta_bytes, sha = cache._entries[key]
    cache._entries[key] = (pq_bytes[:-1] + bytes([pq_bytes[-1] ^ 0xFF]), meta_bytes, sha)
    with pytest.raises(RuntimeError, match="FIXTURE_BASE_SHA256_MISMATCH"):
        cache.get_or_build(key, lambda: simulated_market(**params))


# ---------------------------------------------------------------------------
# §4 (EXP-R1-12): collection-integrity.json generator & monotonic comparator
# ---------------------------------------------------------------------------


def test_collection_integrity_verifier_and_monotonic_comparator(tmp_path: Path):
    repo_root = Path(__file__).resolve().parents[1]
    script = repo_root / "scripts" / "verify-collection-integrity.py"
    out_json = tmp_path / "collection-integrity.json"
    proc = subprocess.run(
        [
            sys.executable,
            "-B",
            str(script),
            "--repo",
            str(repo_root),
            "--out",
            str(out_json),
            "tests/test_wave3_rev11_closure.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    summary = json.loads(proc.stdout)
    assert summary["duplicate_ids"] == []
    assert summary["paired_block_bootstrap_draws_default"] == 20_000
    assert summary["total_collected"] >= 7

    # Comparing against itself succeeds.
    subprocess.run(
        [
            sys.executable,
            "-B",
            str(script),
            "--repo",
            str(repo_root),
            "--compare",
            str(out_json),
            "tests/test_wave3_rev11_closure.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )

    # Dropping a test or lowering assertion_count in baseline comparison MUST fail non-zero!
    strict_baseline = json.loads(out_json.read_text(encoding="utf-8"))
    first_base = next(iter(strict_baseline["per_item_metrics"]))
    strict_baseline["per_item_metrics"][first_base]["assertion_count"] += 99
    bad_base_path = tmp_path / "strict_baseline.json"
    bad_base_path.write_text(json.dumps(strict_baseline), encoding="utf-8")
    proc_fail = subprocess.run(
        [
            sys.executable,
            "-B",
            str(script),
            "--repo",
            str(repo_root),
            "--compare",
            str(bad_base_path),
            "tests/test_wave3_rev11_closure.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_fail.returncode != 0
    assert "assertion_count decreased" in proc_fail.stderr

    # RAQS-V11-COLLECTION-TARGET-GUARD: Failing closed whenever total_collected < min_collected_threshold (1070)!
    proc_under = subprocess.run(
        [
            sys.executable,
            "-B",
            str(script),
            "--repo",
            str(repo_root),
            "--min-collected",
            "1070",
            "tests/test_wave3_rev11_closure.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_under.returncode != 0
    assert "min_collected_threshold" in proc_under.stderr

    # Full-suite default threshold (>= 1070, target_baseline == 1085) passes cleanly.
    proc_full = subprocess.run(
        [sys.executable, "-B", str(script), "--repo", str(repo_root)],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    full_summary = json.loads(proc_full.stdout)
    assert full_summary["total_collected"] >= 1070
    assert full_summary["min_collected_threshold"] == 1070
    assert full_summary["target_baseline"] == 1085
    assert full_summary["duplicate_ids"] == []
    assert full_summary["paired_block_bootstrap_draws_default"] == 20_000
