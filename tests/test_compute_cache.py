"""Tests for content-addressed read-only compute caches and memory.py partial index."""

from __future__ import annotations

import json
import os
import stat
import threading
import time
from pathlib import Path

import numpy as np
import pytest

from raqs.app import App
from raqs.backtest import measured_identity
from raqs.compute_cache import (
    feature_cache_key,
    provider_cache_key,
    resolve_feature_cache,
    resolve_provider_cache,
    revoke_cache,
    verify_feature_entry,
    verify_provider_entry,
)
from raqs.contracts import Candidate, MarketClock, Protocol, Refusal, Settings, TaskRequest
from raqs.data import simulated_research_market
from raqs.memory import LEGACY_MEMORY_KIND
from raqs.store import Store


def _make_study(app: App, *, assets: int = 8, days: int = 90):
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261227, assets=assets, days=days)
    meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    dates = meta["dates"]
    protocol = Protocol(
        search_start=dates[25],
        search_end=dates[65],
        accept_start=dates[66],
        accept_end=dates[-1],
        train_end=dates[24],
    )
    req = TaskRequest(
        objective="Compute cache verification study",
        dataset=meta["id"],
        protocol=protocol,
        auto_fields=[],
    )
    study_id = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study_id, {"engine": "test"})
    return meta, protocol, study_id


def test_memory_retired_query_uses_partial_index_without_table_scan(tmp_path: Path):
    """Verify raqs/memory.py:3022 query uses partial expression index `assets_inactive_kind_created` with zero SCAN a."""
    store = Store(tmp_path)
    try:
        now = time.time()
        for i in range(40):
            kind = "memory_entry" if i % 3 == 0 else (LEGACY_MEMORY_KIND if i % 5 == 0 else "skill")
            store.db.execute(
                "INSERT INTO assets(id, version, body, parent, active, created) VALUES(?,?,?,?,?,?)",
                (
                    f"asset-{i}",
                    f"v{i}",
                    json.dumps({"kind": kind, "name": f"n{i}", "content": {}, "scope": "org"}),
                    None,
                    0 if i % 2 == 0 else 1,
                    now + i,
                ),
            )
        store.db.commit()
        plan_rows = store.db.execute(
            """
            EXPLAIN QUERY PLAN
            SELECT a.id, a.version, a.body, a.created
            FROM assets a
            WHERE a.active = 0
              AND json_extract(a.body, '$.kind') IN ('memory_entry', ?)
            ORDER BY a.created DESC
            """,
            (LEGACY_MEMORY_KIND,),
        ).fetchall()
        details = [str(row["detail"]) for row in plan_rows]
        joined = " | ".join(details)
        assert "assets_inactive_kind_created" in joined, f"Expected partial index usage, got: {joined}"
        assert "SCAN a" not in joined and "SCAN assets" not in joined, f"Unexpected full table scan: {joined}"
    finally:
        store.close()


def test_provider_and_feature_cache_key_invalidation_dimensions(tmp_path: Path):
    """Every upstream dimension (protocol, limits, region, price, cutoff, PIT, code version, revocation) changes key."""
    app = App(tmp_path, Settings())
    meta, protocol, _ = _make_study(app, assets=6, days=80)
    clock = MarketClock()
    codes = meta["instruments"]
    base_kwargs = dict(
        data_root=tmp_path,
        dataset_id=meta["id"],
        meta=meta,
        protocol=protocol,
        codes=codes,
        extra_fields=["market_cap"],
        through_date=protocol.search_end,
        clock=clock,
        code_version="v1",
        source_bundle_sha256="a" * 64,
        availability={"status": "ok"},
    )
    base_key, _ = provider_cache_key(**base_kwargs)

    mutations = {
        "region": {**base_kwargs, "protocol": protocol.model_copy(update={"region": "us"})},
        "execution_price": {
            **base_kwargs,
            "protocol": protocol.model_copy(
                update={"execution": protocol.execution.model_copy(update={"price": "next_close"})}
            ),
        },
        "price_limits": {**base_kwargs, "protocol": protocol.model_copy(update={"price_limits": "a_share"})},
        "limit_threshold": {**base_kwargs, "protocol": protocol.model_copy(update={"limit_threshold": 0.05})},
        "universe": {
            **base_kwargs,
            "protocol": protocol.model_copy(update={"universe": protocol.universe.model_copy(update={"exclude_st": True})}),
        },
        "through_date": {**base_kwargs, "through_date": meta["dates"][50]},
        "extra_fields": {**base_kwargs, "extra_fields": []},
        "instruments": {**base_kwargs, "codes": codes[:-1]},
        "code_version": {**base_kwargs, "code_version": "v2"},
        "bundle_sha": {**base_kwargs, "source_bundle_sha256": "b" * 64},
        "dataset_sha": {**base_kwargs, "meta": {**meta, "sha256": "c" * 64}},
        "attributes_sha": {
            **base_kwargs,
            "meta": {**meta, "attributes": {**meta["attributes"], "sha256": "d" * 64}},
        },
        "field_pit": {
            **base_kwargs,
            "meta": {**meta, "quality": {**meta["quality"], "field_pit": {"industry": {"pit_eligible": False}}}},
        },
        "adjustment_factors": {
            **base_kwargs,
            "meta": {**meta, "source": {**meta["source"], "adjustment_factors": {"SIM0000": [["2022-02-01", 2.0]]}}},
        },
    }
    for name, mutated in mutations.items():
        mutated_key, _ = provider_cache_key(**mutated)
        assert mutated_key != base_key, f"Provider cache key did not invalidate when {name} changed"

    # Explicit revocation bumps epoch and invalidates key.
    revoke_cache(tmp_path, dataset_id=meta["id"])
    revoked_key, _ = provider_cache_key(**base_kwargs)
    assert revoked_key != base_key

    # Feature cache key invalidates on provider_key, expressions, custom_methods, dates, qlib_version, code_version.
    feat_base_kwargs = dict(
        dataset_id=meta["id"],
        provider_key=base_key,
        codes=codes,
        extra_fields=["market_cap"],
        compiled_expressions=["$close/Ref($close,5)-1"],
        custom_methods={},
        start_date=meta["dates"][0],
        end_date=protocol.search_end,
        frequency="day",
        qlib_version="0.9.7",
        code_version="v1",
        source_bundle_sha256="a" * 64,
    )
    fkey0, _ = feature_cache_key(**feat_base_kwargs)
    assert feature_cache_key(**{**feat_base_kwargs, "provider_key": revoked_key})[0] != fkey0
    assert feature_cache_key(**{**feat_base_kwargs, "compiled_expressions": ["$close/Ref($close,10)-1"]})[0] != fkey0
    assert feature_cache_key(**{**feat_base_kwargs, "custom_methods": {"art-1": {"code": "x"}}})[0] != fkey0
    assert feature_cache_key(**{**feat_base_kwargs, "end_date": meta["dates"][50]})[0] != fkey0
    assert feature_cache_key(**{**feat_base_kwargs, "code_version": "v2"})[0] != fkey0


@pytest.mark.engine
def test_cold_vs_warm_backtest_measured_identity_exact_and_tamper_fails_closed(tmp_path: Path, monkeypatch):
    """Cold vs cached runs produce bit-exact measured_identity; tampered .bin and matrix.npz fail closed."""
    app = App(tmp_path, Settings())
    meta, protocol, study_id = _make_study(app, assets=8, days=90)
    c1 = Candidate(name="Mom5", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=5)
    c2 = Candidate(name="Mom5-rebal10", expression="$close/Ref($close,5)-1", top_k=3, rebalance_every=10)

    # 1. Cold baseline with caches OFF
    monkeypatch.setenv("RAQS_PROVIDER_CACHE", "0")
    monkeypatch.setenv("RAQS_FEATURE_CACHE", "0")
    cold_res = app.engine.run(study_id, meta["id"], protocol, c1)
    cold_art = app.store.artifact(cold_res["artifact_id"], task_id=study_id)
    assert cold_art["telemetry"]["provider_cache_enabled"] is False
    assert cold_art["telemetry"]["provider_cache_hit"] is False
    assert cold_art["telemetry"]["files_written"] > 10

    # 2. First cached run (populate L1 + L2) on a distinct candidate (same expression, different rebalance)
    monkeypatch.setenv("RAQS_PROVIDER_CACHE", "1")
    monkeypatch.setenv("RAQS_FEATURE_CACHE", "1")
    populate_res = app.engine.run(study_id, meta["id"], protocol, c2)
    populate_art = app.store.artifact(populate_res["artifact_id"], task_id=study_id)
    assert populate_art["telemetry"]["provider_cache_enabled"] is True
    assert populate_art["telemetry"]["provider_cache_hit"] is False
    assert populate_art["telemetry"]["feature_cache_hit"] is False
    prov_key = populate_art["telemetry"]["provider_cache_key"]
    feat_key = populate_art["telemetry"]["feature_cache_key"]

    # Check read-only file modes on cached artifacts
    prov_entry = tmp_path / "cache" / "providers" / prov_key
    feat_entry = tmp_path / "cache" / "features" / feat_key
    assert (prov_entry / "manifest.json").exists()
    assert (feat_entry / "manifest.json").exists()
    sample_bin = next((prov_entry / "provider" / "features").rglob("*.bin"))
    assert not (os.stat(sample_bin).st_mode & stat.S_IWUSR), "Cached .bin must be read-only"
    assert not (os.stat(feat_entry / "matrix.npz").st_mode & stat.S_IWUSR), "Cached matrix.npz must be read-only"

    # 3. Warm cache hit for c1 (run under a second study so engine.run executes worker instead of run-row cache)
    req2 = TaskRequest(
        objective="Warm cache comparison study",
        dataset=meta["id"],
        protocol=protocol,
        auto_fields=[],
    )
    study2 = app.studies.create(req2.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study2, {"engine": "test"})
    warm_res = app.engine.run(study2, meta["id"], protocol, c1)
    warm_art = app.store.artifact(warm_res["artifact_id"], task_id=study2)
    assert warm_art["telemetry"]["provider_cache_hit"] is True
    assert warm_art["telemetry"]["feature_cache_hit"] is True
    assert warm_art["telemetry"]["files_written"] == 1  # equity.png only, 0 provider files!
    assert measured_identity(warm_art) == measured_identity(cold_art), "Warm cache must be bit-identical to cold"

    # 4. Tamper a cached .bin file -> verify fails closed (both strict Refusal and self-healing rebuild!)
    os.chmod(sample_bin, 0o600)
    raw = bytearray(sample_bin.read_bytes())
    raw[-1] ^= 0xFF
    sample_bin.write_bytes(bytes(raw))
    ok, reason, _ = verify_provider_entry(prov_entry, prov_key)
    assert not ok and reason.startswith("hash_mismatch:")

    # Strict mode raises Refusal("provider_cache_corrupt")
    study3 = app.studies.create(req2.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study3, {"engine": "test"})
    monkeypatch.setenv("RAQS_CACHE_FAIL_ON_CORRUPT", "1")
    with pytest.raises(Refusal, match="provider_cache_corrupt"):
        app.engine.run(study3, meta["id"], protocol, c1)

    # Default mode detects tamper, refuses tampered payload, purges & rebuilds cleanly -> exact identity!
    monkeypatch.setenv("RAQS_CACHE_FAIL_ON_CORRUPT", "0")
    study4 = app.studies.create(req2.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study4, {"engine": "test"})
    healed_res = app.engine.run(study4, meta["id"], protocol, c1)
    healed_art = app.store.artifact(healed_res["artifact_id"], task_id=study4)
    assert healed_art["telemetry"]["provider_cache_hit"] is False
    assert healed_art["telemetry"]["provider_cache_corrupt_detected"] is True
    assert measured_identity(healed_art) == measured_identity(cold_art)

    # 5. Tamper Layer 2 matrix.npz -> verify fails closed!
    matrix_path = feat_entry / "matrix.npz"
    os.chmod(matrix_path, 0o600)
    mraw = bytearray(matrix_path.read_bytes())
    mraw[0] ^= 0xAA
    matrix_path.write_bytes(bytes(mraw))
    ok_f, reason_f, _ = verify_feature_entry(feat_entry, feat_key)
    assert not ok_f and reason_f == "hash_mismatch:matrix.npz"

    study5 = app.studies.create(req2.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(study5, {"engine": "test"})
    healed_f_res = app.engine.run(study5, meta["id"], protocol, c1)
    healed_f_art = app.store.artifact(healed_f_res["artifact_id"], task_id=study5)
    assert healed_f_art["telemetry"]["provider_cache_hit"] is True
    assert healed_f_art["telemetry"]["feature_cache_hit"] is False
    assert healed_f_art["telemetry"]["feature_cache_corrupt_detected"] is True
    assert measured_identity(healed_f_art) == measured_identity(cold_art)


def test_provider_cache_cancel_and_concurrency_leave_zero_dirty_dirs(tmp_path: Path):
    """Aborted build leaves zero partial or .tmp dirs; concurrent builds serialize cleanly via flock."""
    cache_root = tmp_path / "cache" / "providers"

    def failing_build(target: Path) -> int:
        (target / "calendars").mkdir(parents=True, exist_ok=True)
        (target / "calendars" / "day.txt").write_text("2022-01-03\n")
        raise KeyboardInterrupt("simulated worker cancel")

    with pytest.raises(KeyboardInterrupt):
        resolve_provider_cache(
            data_root=tmp_path,
            cache_key="prov-cancelled-test",
            key_inputs={"dataset_id": "data-x"},
            build_fn=failing_build,
        )

    assert not (cache_root / "prov-cancelled-test").exists()
    leftovers = [p.name for p in cache_root.iterdir() if p.name.startswith(".tmp-")]
    assert leftovers == [], f"Interrupted build left temp dirs: {leftovers}"

    # Concurrent threads racing on the exact same cache key
    build_calls = 0
    build_lock = threading.Lock()
    results = []
    errors = []

    def slow_build(target: Path) -> int:
        nonlocal build_calls
        with build_lock:
            build_calls += 1
        time.sleep(0.12)
        (target / "calendars").mkdir(parents=True, exist_ok=True)
        (target / "calendars" / "day.txt").write_text("2022-01-03\n")
        return 1

    def worker():
        try:
            res = resolve_provider_cache(
                data_root=tmp_path,
                cache_key="prov-concurrent-test",
                key_inputs={"dataset_id": "data-concurrent"},
                build_fn=slow_build,
            )
            results.append(res)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    assert len(results) == 4
    assert build_calls == 1, f"Expected single atomic build under flock, got {build_calls}"
    assert sum(1 for r in results if r["cache_hit"]) == 3
    assert sum(1 for r in results if not r["cache_hit"]) == 1
    assert [p.name for p in cache_root.iterdir() if p.name.startswith(".tmp-")] == []


def test_provider_cache_rejects_extra_files_and_symlinks(tmp_path: Path):
    """Any injected stray file or symlink inside a cached provider entry fails verification."""
    def simple_build(target: Path) -> int:
        (target / "calendars").mkdir(parents=True, exist_ok=True)
        (target / "calendars" / "day.txt").write_text("2022-01-03\n")
        return 1

    resolve_provider_cache(
        data_root=tmp_path,
        cache_key="prov-stray-test",
        key_inputs={"dataset_id": "data-stray"},
        build_fn=simple_build,
    )
    entry = tmp_path / "cache" / "providers" / "prov-stray-test"
    assert verify_provider_entry(entry, "prov-stray-test")[0] is True

    # Extra file fails verification
    stray = entry / "provider" / "calendars" / "evil.txt"
    stray.write_text("injected")
    ok, reason, _ = verify_provider_entry(entry, "prov-stray-test")
    assert not ok and reason.startswith("unexpected_files:")
    stray.unlink()

    # Symlink fails verification
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")
    link = entry / "provider" / "calendars" / "link.txt"
    link.symlink_to(outside)
    ok_sym, reason_sym, _ = verify_provider_entry(entry, "prov-stray-test")
    assert not ok_sym and reason_sym.startswith("symlink_file:")
    link.unlink()

    # Feature cache verification also rejects stray files
    import pandas as pd

    idx = pd.MultiIndex.from_arrays(
        [["SIM0000", "SIM0001"], pd.to_datetime(["2022-01-03", "2022-01-03"])],
        names=["instrument", "datetime"],
    )
    df = pd.DataFrame({"$close": np.array([10.5, 20.25], dtype=np.float32)}, index=idx)
    loaded, info = resolve_feature_cache(
        data_root=tmp_path,
        cache_key="feat-stray-test",
        key_inputs={"dataset_id": "data-stray"},
        compute_fn=lambda: df,
    )
    assert not info["cache_hit"] and loaded.equals(df)
    loaded2, info2 = resolve_feature_cache(
        data_root=tmp_path,
        cache_key="feat-stray-test",
        key_inputs={"dataset_id": "data-stray"},
        compute_fn=lambda: (_ for _ in ()).throw(AssertionError("should hit cache")),
    )
    assert info2["cache_hit"] and loaded2.equals(df)
    fentry = tmp_path / "cache" / "features" / "feat-stray-test"
    (fentry / "stray.txt").write_text("bad")
    assert verify_feature_entry(fentry, "feat-stray-test")[0] is False


def test_revoke_parent_dataset_invalidates_and_purges_derived_child_l1_and_l2_caches(tmp_path: Path):
    """P1-C1-03 / AQR-RC1-03: Revoking a parent dataset invalidates and purges derived child L1 & L2 caches."""
    app = App(tmp_path / "raqs-derived-revoke", Settings())
    frame, source, attrs, attrs_source = simulated_research_market(seed=20261228, assets=6, days=90)
    parent_meta = app.datasets.register(frame, source, attributes=attrs, attributes_source=attrs_source)
    parent_id = parent_meta["id"]
    # Derive a child dataset referencing parent_id (`derived.from = parent_id`), just like custom factor datasets.
    derived_meta = app.datasets.register(
        frame,
        {**source, "derived": {"from": parent_id, "field": "mom_5", "description": "derived child of parent dataset"}},
        attributes=attrs,
        attributes_source=attrs_source,
    )
    child_id = derived_meta["id"]
    dates = derived_meta["dates"]
    protocol = Protocol(
        search_start=dates[25],
        search_end=dates[65],
        accept_start=dates[66],
        accept_end=dates[-1],
        train_end=dates[24],
    )
    cand = Candidate(name="DerivedAlpha", expression="$close/Ref($close,5)-1", top_k=2, rebalance_every=5)
    req = TaskRequest(objective="Derived cache test", dataset=child_id, protocol=protocol, auto_fields=[])

    # 1) Populate L1 + L2 cache on derived child dataset.
    s1 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s1, {"engine": "test"})
    r1 = app.engine.run(s1, child_id, protocol, cand)
    a1 = app.store.artifact(r1["artifact_id"], task_id=s1)
    prov_key_before = a1["telemetry"]["provider_cache_key"]
    feat_key_before = a1["telemetry"]["feature_cache_key"]
    assert a1["telemetry"]["provider_cache_hit"] is False
    assert a1["telemetry"]["feature_cache_hit"] is False

    # 2) Warm hit on derived child confirms both L1 & L2 cached.
    s2 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s2, {"engine": "test"})
    r2 = app.engine.run(s2, child_id, protocol, cand)
    a2 = app.store.artifact(r2["artifact_id"], task_id=s2)
    assert a2["telemetry"]["provider_cache_hit"] is True
    assert a2["telemetry"]["feature_cache_hit"] is True
    assert measured_identity(a2) == measured_identity(a1)

    # 3) Revoke PARENT dataset (NOT child_id directly!) -> MUST purge child's L1 & L2 entries AND rotate keys!
    data_root = app.store.root
    rev = revoke_cache(data_root, dataset_id=parent_id, purge_entries=True)
    assert rev["purged_providers"] >= 1, f"Expected derived child provider cache purged on parent revoke: {rev}"
    assert rev["purged_features"] >= 1, f"Expected derived child feature cache purged on parent revoke: {rev}"
    assert not (data_root / "cache" / "providers" / prov_key_before).exists()
    assert not (data_root / "cache" / "features" / feat_key_before).exists()

    # 4) Re-run on derived child -> brand-new provider & feature keys, cache miss, bit-exact measured_identity!
    s3 = app.studies.create(req.model_dump(mode="json"), {"engine": "test"})["study_id"]
    app.studies.begin(s3, {"engine": "test"})
    r3 = app.engine.run(s3, child_id, protocol, cand)
    a3 = app.store.artifact(r3["artifact_id"], task_id=s3)
    assert a3["telemetry"]["provider_cache_key"] != prov_key_before
    assert a3["telemetry"]["feature_cache_key"] != feat_key_before
    assert a3["telemetry"]["provider_cache_hit"] is False
    assert a3["telemetry"]["feature_cache_hit"] is False
    assert measured_identity(a3) == measured_identity(a1)


def test_feature_cache_preserves_tz_aware_datetime_index_pandas3(tmp_path: Path):
    """AQR-RC1-04a: Layer 2 feature cache round-trips tz-aware DatetimeIndex cleanly under pandas 3.x."""
    import pandas as pd

    for tz_name, unit in (("Asia/Shanghai", "ns"), ("UTC", "us")):
        dt = pd.date_range("2026-01-05 09:30:00", periods=4, freq="D", tz=tz_name).as_unit(unit)
        idx = pd.MultiIndex.from_arrays(
            [["SIM0000", "SIM0000", "SIM0001", "SIM0001"], dt],
            names=["instrument", "datetime"],
        )
        df = pd.DataFrame({"$close": np.array([10.5, 11.0, 20.25, 21.5], dtype=np.float32)}, index=idx)
        key = f"feat-tz-{tz_name.replace('/', '_')}-{unit}"
        first, info1 = resolve_feature_cache(
            data_root=tmp_path,
            cache_key=key,
            key_inputs={"dataset_id": "data-tz"},
            compute_fn=lambda frame=df: frame,
        )
        assert info1["cache_hit"] is False
        pd.testing.assert_frame_equal(first, df, check_exact=True)

        reloaded, info2 = resolve_feature_cache(
            data_root=tmp_path,
            cache_key=key,
            key_inputs={"dataset_id": "data-tz"},
            compute_fn=lambda: (_ for _ in ()).throw(AssertionError("should hit tz-aware feature cache")),
        )
        assert info2["cache_hit"] is True
        assert str(reloaded.index.get_level_values(1).dtype) == str(df.index.get_level_values(1).dtype)
        pd.testing.assert_frame_equal(reloaded, df, check_exact=True)
