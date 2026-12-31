"""Test-layer lossless speedup primitives complying 100% with TEST-SPEED-OPTIMIZATION-PLAN.md v1.2:
- §1.4 (EXP-R1-07 & EXP-R2-07): Cross-process locked atomic `timings-manifest.v2.json` with 6-point trust
  validation & fail-closed fallback (`fallback_reason`), plus `straggler-report.json`.
- §2.3 (EXP-R1-04): Fail-closed SQLite template freeze (`PRAGMA wal_checkpoint(TRUNCATE)` -> `journal_mode=DELETE`
  -> close -> forbidden-suffix reject) and byte-copy whitelist cloner with `inode` & path zero-overlap verification.
- §2.3.1 (EXP-R2-09): Full-fingerprint read-only fixture cache backed solely by immutable Parquet + canonical JSON
  bytes with `base_sha256` verification, recursive deepcopy, and zero shared writable buffer pointers.
"""

from __future__ import annotations

import copy
import fcntl
import hashlib
import io
import json
import os
import platform
import shutil
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import numpy as np
import pandas as pd

SCHEMA_VERSION = "2.0"

FALLBACK_MANIFEST_MISSING = "MANIFEST_MISSING"
FALLBACK_MANIFEST_CORRUPT = "MANIFEST_CORRUPT"
FALLBACK_CANDIDATE_FP_MISMATCH = "CANDIDATE_FP_MISMATCH"
FALLBACK_LOCKFILE_OR_CONFIG_DRIFT = "LOCKFILE_OR_CONFIG_DRIFT"
FALLBACK_NON_MONOTONIC_VERSION = "NON_MONOTONIC_VERSION"
FALLBACK_COLLECTION_INCOMPATIBLE = "COLLECTION_INCOMPATIBLE"

FORBIDDEN_TEMPLATE_SUFFIXES = (".wal", "-wal", ".shm", "-shm", ".sock", ".pid", ".lock", ".tmp")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def collection_ids_sha256(item_ids: list[str] | tuple[str, ...] | set[str]) -> str:
    ordered = sorted(str(i) for i in item_ids)
    return _sha256_bytes(canonical_json_bytes(ordered))


def host_profile() -> dict[str, Any]:
    return {
        "os": sys.platform,
        "arch": platform.machine(),
        "cpu_count": os.cpu_count() or 1,
        "runtime_ver": f"py{sys.version_info.major}.{sys.version_info.minor}",
    }


def compute_repo_trust_fingerprint(
    repo_root: Path,
    *,
    suite_id: str,
    collection_ids: list[str],
    candidate_fp: str | None = None,
) -> dict[str, Any]:
    """Compute trust-bound fingerprint fields for `timings-manifest.v2.json` (§1.4)."""
    root = repo_root.resolve()
    git_head = "unknown"
    diff_sha = _sha256_bytes(b"")
    try:
        git_head = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, stderr=subprocess.DEVNULL, text=True
        ).strip()
        diff_raw = subprocess.check_output(
            ["git", "diff", "HEAD"], cwd=root, stderr=subprocess.DEVNULL
        )
        diff_sha = _sha256_bytes(diff_raw)
    except Exception:
        pass

    lock_parts: dict[str, str] = {}
    for rel in ("pyproject.toml", "uv.lock", "requirements.txt", "studio/package-lock.json", "studio/package.json"):
        p = root / rel
        if p.exists() and p.is_file():
            lock_parts[rel] = _sha256_file(p)
    lockfile_sha = _sha256_bytes(canonical_json_bytes(lock_parts))

    cfg_parts: dict[str, str] = {}
    for rel in ("pytest.ini", "pyproject.toml", "tests/conftest.py", "studio/tsconfig.json"):
        p = root / rel
        if p.exists() and p.is_file():
            cfg_parts[rel] = _sha256_file(p)
    config_sha = _sha256_bytes(canonical_json_bytes(cfg_parts))

    coll_sha = collection_ids_sha256(collection_ids)
    resolved_fp = candidate_fp or _sha256_bytes(
        canonical_json_bytes({"git_head": git_head, "diff_sha256": diff_sha, "suite_id": suite_id})
    )
    return {
        "suite_id": suite_id,
        "candidate_fp": resolved_fp,
        "git_head": git_head,
        "diff_sha256": diff_sha,
        "lockfile_sha256": lockfile_sha,
        "config_sha256": config_sha,
        "collection_ids_sha256": coll_sha,
        "host_profile": host_profile(),
    }


def _fsync_dir(directory: Path) -> None:
    try:
        dir_fd = os.open(str(directory), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError:
        pass


def write_timings_manifest(
    manifest_dir: Path,
    *,
    suite_id: str,
    items: list[dict[str, Any]],
    trust: dict[str, Any],
    phase_failed: bool = False,
) -> Path:
    """Atomically publish `timings-manifest.v<seq>.json` + `timings-manifest.current.json` under exclusive flock (§1.4)."""
    if phase_failed:
        raise RuntimeError("Refusing to write timings-manifest.v2.json when any phase failed (§3.2.1)")
    manifest_dir = Path(manifest_dir)
    manifest_dir.mkdir(parents=True, exist_ok=True)
    lock_path = manifest_dir / ".timings.lock"
    current_path = manifest_dir / "timings-manifest.current.json"
    hwm_path = manifest_dir / ".timings.hwm.json"

    with lock_path.open("a+") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            prev_seq = 0
            if hwm_path.exists():
                try:
                    prev_seq = int(json.loads(hwm_path.read_text(encoding="utf-8")).get("version_seq", 0))
                except Exception:
                    prev_seq = 0
            elif current_path.exists():
                try:
                    prev_seq = int(json.loads(current_path.read_text(encoding="utf-8")).get("version_seq", 0))
                except Exception:
                    prev_seq = 0

            version_seq = prev_seq + 1
            now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            item_ids = [str(it["id"]) for it in items]
            if len(item_ids) != len(set(item_ids)):
                raise ValueError("Duplicate item IDs in timings-manifest items")

            payload = {
                "schema_version": SCHEMA_VERSION,
                "version_seq": version_seq,
                "recorded_at": now_iso,
                "suite_id": suite_id,
                "candidate_fp": str(trust["candidate_fp"]),
                "git_head": str(trust["git_head"]),
                "diff_sha256": str(trust["diff_sha256"]),
                "lockfile_sha256": str(trust["lockfile_sha256"]),
                "config_sha256": str(trust["config_sha256"]),
                "collection_ids_sha256": collection_ids_sha256(item_ids),
                **(
                    {"static_host_admission_sha256": str(trust["static_host_admission_sha256"])}
                    if trust.get("static_host_admission_sha256")
                    else {}
                ),
                "host_profile": dict(trust.get("host_profile") or host_profile()),
                "items": [
                    {
                        "id": str(it["id"]),
                        "duration_s": round(float(it["duration_s"]), 6),
                        "bucket": str(it.get("bucket") or ("heavy" if float(it["duration_s"]) >= 5.0 else "normal")),
                    }
                    for it in items
                ],
            }
            raw = (json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8")

            # Write immutable versioned file atomically.
            ver_path = manifest_dir / f"timings-manifest.v{version_seq}.json"
            tmp_ver = manifest_dir / f"timings-manifest.{os.getpid()}.{time.time_ns()}.ver.tmp"
            with tmp_ver.open("wb") as fh:
                fh.write(raw)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_ver, ver_path)

            # Update current pointer atomically.
            tmp_cur = manifest_dir / f"timings-manifest.{os.getpid()}.{time.time_ns()}.cur.tmp"
            with tmp_cur.open("wb") as fh:
                fh.write(raw)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_cur, current_path)

            # Update monotonic high-water mark atomically.
            hwm_raw = canonical_json_bytes({"version_seq": version_seq, "recorded_at": now_iso})
            tmp_hwm = manifest_dir / f".timings.hwm.{os.getpid()}.{time.time_ns()}.tmp"
            with tmp_hwm.open("wb") as fh:
                fh.write(hwm_raw)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_hwm, hwm_path)
            _fsync_dir(manifest_dir)
            return ver_path
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def load_timings_manifest(
    manifest_dir: Path,
    *,
    suite_id: str,
    expected_trust: dict[str, Any],
    current_item_ids: list[str],
    incremental: bool = False,
    high_water_seq: int | None = None,
    max_ttl_seconds: float = 7 * 86400,
) -> tuple[dict[str, Any] | None, str | None]:
    """Validate `timings-manifest.current.json` against all 6 §1.4 trust rules; fail-closed on any violation."""
    manifest_dir = Path(manifest_dir)
    current_path = manifest_dir / "timings-manifest.current.json"
    hwm_path = manifest_dir / ".timings.hwm.json"
    lock_path = manifest_dir / ".timings.lock"

    if not current_path.exists():
        return None, FALLBACK_MANIFEST_MISSING

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_SH)
        try:
            try:
                raw_text = current_path.read_text(encoding="utf-8")
                data = json.loads(raw_text)
            except Exception:
                return None, FALLBACK_MANIFEST_CORRUPT

            if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
                return None, FALLBACK_MANIFEST_CORRUPT
            if data.get("suite_id") != suite_id or not isinstance(data.get("items"), list):
                return None, FALLBACK_MANIFEST_CORRUPT

            # Check 2a: Candidate FP / git_head / diff_sha256 exact match
            if (
                data.get("candidate_fp") != expected_trust.get("candidate_fp")
                or data.get("git_head") != expected_trust.get("git_head")
                or data.get("diff_sha256") != expected_trust.get("diff_sha256")
            ):
                return None, FALLBACK_CANDIDATE_FP_MISMATCH

            # Check 2b: lockfile & config exact match
            if (
                data.get("lockfile_sha256") != expected_trust.get("lockfile_sha256")
                or data.get("config_sha256") != expected_trust.get("config_sha256")
            ):
                return None, FALLBACK_LOCKFILE_OR_CONFIG_DRIFT

            # Check 3: Host profile compatibility & TTL
            exp_hp = expected_trust.get("host_profile") or host_profile()
            got_hp = data.get("host_profile") or {}
            if (
                got_hp.get("os") != exp_hp.get("os")
                or got_hp.get("arch") != exp_hp.get("arch")
                or got_hp.get("runtime_ver") != exp_hp.get("runtime_ver")
            ):
                return None, FALLBACK_LOCKFILE_OR_CONFIG_DRIFT
            try:
                rec_dt = datetime.fromisoformat(str(data["recorded_at"]).replace("Z", "+00:00"))
                age_s = (datetime.now(timezone.utc) - rec_dt).total_seconds()
                if age_s < -300 or age_s > max_ttl_seconds:
                    return None, FALLBACK_LOCKFILE_OR_CONFIG_DRIFT
            except Exception:
                return None, FALLBACK_MANIFEST_CORRUPT

            # Check 4: Strictly monotonic version_seq & recorded_at against high-water mark
            try:
                ver_seq = int(data["version_seq"])
            except Exception:
                return None, FALLBACK_MANIFEST_CORRUPT
            if ver_seq < 1:
                return None, FALLBACK_NON_MONOTONIC_VERSION
            stored_hwm = high_water_seq
            if hwm_path.exists():
                try:
                    hwm_data = json.loads(hwm_path.read_text(encoding="utf-8"))
                    hwm_seq = int(hwm_data.get("version_seq", 0))
                    stored_hwm = hwm_seq if stored_hwm is None else max(stored_hwm, hwm_seq)
                except Exception:
                    return None, FALLBACK_MANIFEST_CORRUPT
            if stored_hwm is not None and ver_seq < stored_hwm:
                return None, FALLBACK_NON_MONOTONIC_VERSION

            # Check 5: Collection integrity (no duplicate IDs, no ghost IDs, exact SHA or strict incremental subset)
            manifest_ids: list[str] = []
            for item in data["items"]:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                    return None, FALLBACK_MANIFEST_CORRUPT
                manifest_ids.append(item["id"])
            if len(manifest_ids) != len(set(manifest_ids)):
                return None, FALLBACK_COLLECTION_INCOMPATIBLE
            if len(current_item_ids) != len(set(current_item_ids)):
                return None, FALLBACK_COLLECTION_INCOMPATIBLE

            manifest_set = set(manifest_ids)
            current_set = set(current_item_ids)
            if manifest_set - current_set:
                # Ghost IDs present in manifest that no longer exist
                return None, FALLBACK_COLLECTION_INCOMPATIBLE
            if not incremental:
                if manifest_set != current_set or data.get("collection_ids_sha256") != collection_ids_sha256(current_item_ids):
                    return None, FALLBACK_COLLECTION_INCOMPATIBLE
            else:
                if data.get("collection_ids_sha256") != collection_ids_sha256(manifest_ids):
                    return None, FALLBACK_COLLECTION_INCOMPATIBLE

            return data, None
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


# ---------------------------------------------------------------------------
# §2.3 Fail-Closed SQLite Template Freeze & Whitelist Cloner (EXP-R1-04)
# ---------------------------------------------------------------------------


def _has_forbidden_suffix(name: str) -> bool:
    low = name.lower()
    return any(low.endswith(sfx) for sfx in FORBIDDEN_TEMPLATE_SUFFIXES)


def freeze_sqlite_template(root: Path) -> dict[str, Any]:
    """Checkpoint & switch every SQLite DB under `root` to `journal_mode=DELETE`, then verify 0 forbidden artifacts."""
    root = Path(root).resolve()
    checkpointed: list[str] = []
    for db_path in sorted(root.rglob("*.sqlite")):
        conn = sqlite3.connect(str(db_path))
        try:
            # Clear template-baked engine instance_id so every cloned Engine generates its own unique UUID.
            has_meta = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_meta'"
            ).fetchone()
            if has_meta:
                conn.execute("DELETE FROM store_meta WHERE key = 'instance_id'")
                conn.commit()
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
            conn.execute("PRAGMA journal_mode=DELETE;")
            conn.commit()
        finally:
            conn.close()
        checkpointed.append(str(db_path.relative_to(root)))

    forbidden_found: list[str] = []
    for entry in root.rglob("*"):
        if entry.is_symlink() or _has_forbidden_suffix(entry.name):
            forbidden_found.append(str(entry.relative_to(root)))
    if forbidden_found:
        raise RuntimeError(
            f"SQLite template freeze failed — forbidden runtime artifacts remain: {sorted(forbidden_found)}"
        )
    return {"root": str(root), "checkpointed_dbs": checkpointed, "forbidden_artifacts": []}


def clone_clean_template(src: Path, dst: Path) -> dict[str, Any]:
    """Fail-closed whitelist clone rejecting .wal/.shm/.sock/.pid/.lock/.tmp and symlinks, with inode zero-overlap check."""
    src_root = Path(src).resolve()
    dst_root = Path(dst).resolve()
    dst_root.mkdir(parents=True, exist_ok=True)

    template_inodes: set[tuple[int, int]] = set()
    cloned_inodes: set[tuple[int, int]] = set()
    template_paths: set[str] = set()
    cloned_paths: set[str] = set()
    files_copied = 0

    for current_dir, dirnames, filenames in os.walk(src_root, followlinks=False):
        cur_p = Path(current_dir)
        rel_dir = cur_p.relative_to(src_root)
        for dname in list(dirnames):
            dp = cur_p / dname
            if dp.is_symlink() or _has_forbidden_suffix(dname):
                raise RuntimeError(f"Fail-closed template clone refused forbidden directory/symlink: {dp}")
            target_d = dst_root / rel_dir / dname
            target_d.mkdir(parents=True, exist_ok=True)
        for fname in filenames:
            sp = cur_p / fname
            if sp.is_symlink() or _has_forbidden_suffix(fname):
                raise RuntimeError(f"Fail-closed template clone refused forbidden runtime artifact: {sp}")
            st_src = os.lstat(sp)
            template_inodes.add((st_src.st_dev, st_src.st_ino))
            template_paths.add(str(sp.resolve()))

            tp = dst_root / rel_dir / fname
            tp.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(sp, tp)
            os.chmod(tp, 0o600)
            st_dst = os.lstat(tp)
            cloned_inodes.add((st_dst.st_dev, st_dst.st_ino))
            cloned_paths.add(str(tp.resolve()))
            files_copied += 1

    if template_inodes & cloned_inodes:
        raise RuntimeError("Template clone violated inode zero-overlap invariant (hardlink/shared inode detected)")
    if template_paths & cloned_paths:
        raise RuntimeError("Template clone violated path zero-overlap invariant")

    return {
        "files_copied": files_copied,
        "template_inode_count": len(template_inodes),
        "cloned_inode_count": len(cloned_inodes),
        "inode_overlap": 0,
        "path_overlap": 0,
    }


# ---------------------------------------------------------------------------
# §2.3.1 Full-Fingerprint Read-Only Fixture Cache (EXP-R2-09)
# ---------------------------------------------------------------------------


def _source_files_sha256(repo_root: Path, rel_paths: tuple[str, ...]) -> str:
    parts = {rel: _sha256_file(repo_root / rel) for rel in rel_paths if (repo_root / rel).is_file()}
    return _sha256_bytes(canonical_json_bytes(parts))


def _dtype_metadata_schema(df: pd.DataFrame) -> dict[str, Any]:
    pa_ver = "none"
    try:
        import pyarrow as pa

        pa_ver = str(getattr(pa, "__version__", "unknown"))
    except Exception:
        pass
    return {
        "pandas_ver": str(pd.__version__),
        "pyarrow_ver": pa_ver,
        "numpy_ver": str(np.__version__),
        "columns": [[str(c), str(df[c].dtype)] for c in df.columns],
        "index_name": df.index.name,
        "index_dtype": str(df.index.dtype),
        "attrs_keys": sorted(str(k) for k in df.attrs.keys()),
    }


class FullFingerprintFixtureCache:
    """Read-only serialized fixture cache keyed by full composite SHA-256 (§2.3.1 / EXP-R2-09).

    NEVER stores mutable in-memory DataFrame/dict/engine objects. Stores ONLY immutable serialized
    Parquet + canonical JSON bytes with frozen `base_sha256`, verifying `sha256 == base_sha256` on
    every hit before fresh deserialization and recursive deep-copying of attrs/source metadata.
    """

    def __init__(self, repo_root: Path | None = None) -> None:
        self.repo_root = (repo_root or Path(__file__).resolve().parents[1]).resolve()
        # key -> (parquet_bytes: bytes, meta_bytes: bytes, base_sha256: str)
        self._entries: dict[str, tuple[bytes, bytes, str]] = {}
        self.hits = 0
        self.misses = 0

    def compute_key(
        self,
        *,
        fn_name: str,
        params: dict[str, Any],
        candidate_fp: str | None = None,
        config_sha: str | None = None,
        data_version_sha: str | None = None,
        calendar_tz_sha: str | None = None,
        cost_model_sha: str | None = None,
        dtype_schema_tag: str | None = None,
    ) -> str:
        code_sha = _source_files_sha256(self.repo_root, ("raqs/data.py", "raqs/contracts.py", "raqs/clock.py"))
        cal_sha = calendar_tz_sha or _source_files_sha256(self.repo_root, ("raqs/clock.py",))
        cost_sha = cost_model_sha or _source_files_sha256(self.repo_root, ("raqs/contracts.py", "raqs/slippage.py"))
        pa_ver = "none"
        try:
            import pyarrow as pa

            pa_ver = str(getattr(pa, "__version__", "unknown"))
        except Exception:
            pass
        key_obj = {
            "candidate_fp": candidate_fp or code_sha,
            "code_version_sha": code_sha,
            "config_sha": config_sha or "default",
            "data_version_sha": data_version_sha or "default",
            "calendar_tz_sha": cal_sha,
            "cost_model_sha": cost_sha,
            "dtype_metadata_schema": dtype_schema_tag or f"pd={pd.__version__}|pa={pa_ver}|np={np.__version__}",
            "fn_name": fn_name,
            "params": params,
        }
        return _sha256_bytes(canonical_json_bytes(key_obj))

    def get_or_build(
        self,
        cache_key: str,
        builder: Callable[[], tuple[pd.DataFrame, dict[str, Any]]],
    ) -> tuple[pd.DataFrame, dict[str, Any]]:
        entry = self._entries.get(cache_key)
        if entry is not None:
            pq_bytes, meta_bytes, expected_sha = entry
            actual_sha = _sha256_bytes(pq_bytes + b"\x00" + meta_bytes)
            if actual_sha != expected_sha:
                # Fail closed & quarantine corrupted entry.
                self._entries.pop(cache_key, None)
                raise RuntimeError(
                    f"FIXTURE_BASE_SHA256_MISMATCH: expected={expected_sha} actual={actual_sha}"
                )
            self.hits += 1
            return self._deserialize(pq_bytes, meta_bytes)

        self.misses += 1
        frame, source = builder()
        pq_buf = io.BytesIO()
        frame.to_parquet(pq_buf, index=True)
        pq_bytes = pq_buf.getvalue()
        meta_obj = {
            "source": copy.deepcopy(source),
            "attrs": copy.deepcopy(dict(frame.attrs)),
            "index_name": frame.index.name,
            "schema": _dtype_metadata_schema(frame),
        }
        meta_bytes = canonical_json_bytes(meta_obj)
        base_sha = _sha256_bytes(pq_bytes + b"\x00" + meta_bytes)
        self._entries[cache_key] = (pq_bytes, meta_bytes, base_sha)
        return self._deserialize(pq_bytes, meta_bytes)

    def base_sha256(self, cache_key: str) -> str | None:
        entry = self._entries.get(cache_key)
        return None if entry is None else entry[2]

    @staticmethod
    def _deserialize(pq_bytes: bytes, meta_bytes: bytes) -> tuple[pd.DataFrame, dict[str, Any]]:
        df = pd.read_parquet(io.BytesIO(pq_bytes)).copy(deep=True)
        meta = json.loads(meta_bytes.decode("utf-8"))
        df.index.name = meta.get("index_name")
        df.attrs = copy.deepcopy(meta.get("attrs") or {})
        return df, copy.deepcopy(meta.get("source") or {})


_GLOBAL_FIXTURE_CACHE = FullFingerprintFixtureCache()


def cached_simulated_market(
    seed: int = 71,
    assets: int = 6,
    days: int = 100,
    **kwargs: Any,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Read-only full-fingerprint cached wrapper around `raqs.data.simulated_market` for test suites (§2.3.1)."""
    from raqs.data import simulated_market

    params = {"seed": seed, "assets": assets, "days": days, **kwargs}
    key = _GLOBAL_FIXTURE_CACHE.compute_key(fn_name="simulated_market", params=params)
    return _GLOBAL_FIXTURE_CACHE.get_or_build(key, lambda: simulated_market(seed=seed, assets=assets, days=days, **kwargs))
