"""Content-addressed read-only compute caches (Layer 1 Qlib Provider + Layer 2 Feature Matrix).

Design invariants:
- Layer 1 (`<data_root>/cache/providers/<key>/`): caches Qlib binary provider files (`calendars/`,
  `instruments/`, `features/`) inside a read-only (`0o444` files) content-addressed directory with a
  per-file SHA-256 `manifest.json`. Keys bind ALL data, PIT, clock, universe, limit, execution-price,
  truncation-date, and code-version inputs so any upstream mutation invalidates deterministically.
- Layer 2 (`<data_root>/cache/features/<key>/`): toggleable columnar cache of compiled Qlib feature
  evaluations (`D.features(...)`), stored as IEEE-754 bit-exact `.npz` + SHA-256 `manifest.json`.
- Atomicity & crash/cancel safety: every build writes into a sibling `.tmp-<key>-<pid>-<uuid>`
  directory under an exclusive `fcntl.flock`, fsyncs `manifest.json`, marks payload files read-only,
  and publishes via atomic `os.replace`. Exceptions or `SIGTERM`/`SIGINT` remove the temp directory
  so interrupted builds never leave dirty/partial cache directories.
- Fail-closed verification: every cache hit walks the payload directory, rejects symlinks or extra/
  missing files, and verifies every file's SHA-256 against `manifest.json`. Tampered or corrupt
  entries are never read: in strict mode (`fail_on_corrupt=True`) they raise `Refusal`; otherwise
  they are quarantined/removed and rebuilt cleanly from the verified snapshot.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import logging
import os
import shutil
import signal
import stat
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

import numpy as np
import pandas as pd

from raqs.contracts import Refusal, canonical, digest

log = logging.getLogger(__name__)

PROVIDER_CACHE_SCHEMA = "provider-cache-v1"
FEATURE_CACHE_SCHEMA = "feature-cache-v1"

_ACTIVE_TMP_DIRS: set[Path] = set()
_ACTIVE_TMP_LOCK = threading.Lock()


def _env_flag(name: str, default: bool = True) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def provider_cache_enabled(request: dict | None = None) -> bool:
    if request and "cache_provider" in request:
        return bool(request["cache_provider"])
    return _env_flag("RAQS_PROVIDER_CACHE", True)


def feature_cache_enabled(request: dict | None = None) -> bool:
    if request and "cache_features" in request:
        return bool(request["cache_features"])
    return _env_flag("RAQS_FEATURE_CACHE", True)


def cache_fail_on_corrupt(request: dict | None = None) -> bool:
    if request and "cache_fail_on_corrupt" in request:
        return bool(request["cache_fail_on_corrupt"])
    return _env_flag("RAQS_CACHE_FAIL_ON_CORRUPT", False)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def _rmtree_force(path: Path) -> None:
    """Remove a directory tree even if files or subdirectories are read-only."""
    if not path.exists() and not path.is_symlink():
        return
    if path.is_symlink() or path.is_file():
        try:
            path.chmod(0o600)
        except OSError:
            pass
        path.unlink(missing_ok=True)
        return
    for root, dirs, files in os.walk(path, topdown=False):
        root_p = Path(root)
        for name in files:
            fp = root_p / name
            if not fp.is_symlink():
                try:
                    fp.chmod(0o600)
                except OSError:
                    pass
        for name in dirs:
            dp = root_p / name
            if not dp.is_symlink():
                try:
                    dp.chmod(0o700)
                except OSError:
                    pass
        try:
            root_p.chmod(0o700)
        except OSError:
            pass
    shutil.rmtree(path, ignore_errors=True)


def _mark_files_readonly(root: Path) -> None:
    """Set all regular files under `root` to 0o444 (read-only) while keeping directories 0o755
    so worker processes cannot overwrite cached artifacts yet normal teardown can unlink cleanly."""
    for dirpath, _dirnames, filenames in os.walk(root):
        dp = Path(dirpath)
        for fname in filenames:
            fp = dp / fname
            if not fp.is_symlink():
                os.chmod(fp, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _sweep_stale_temps(cache_root: Path) -> int:
    """Remove orphaned `.tmp-*` or `.corrupt-*` sibling directories left by dead processes."""
    removed = 0
    if not cache_root.exists():
        return 0
    for entry in cache_root.iterdir():
        name = entry.name
        if not (name.startswith(".tmp-") or name.startswith(".corrupt-")):
            continue
        parts = name.split("-")
        # Format: .tmp-<key>-<pid>-<uuid> or .corrupt-<key>-<pid>-<uuid>
        pid = None
        if len(parts) >= 4 and parts[-2].isdigit():
            pid = int(parts[-2])
        if pid is not None and _pid_alive(pid):
            continue
        _rmtree_force(entry)
        removed += 1
    return removed


def _quarantine_and_remove(cache_root: Path, target: Path) -> None:
    """Atomically move a corrupt entry out of the live path before deleting it."""
    if not target.exists() and not target.is_symlink():
        return
    dead = cache_root / f".corrupt-{target.name}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    try:
        os.replace(target, dead)
    except OSError:
        dead = target
    _rmtree_force(dead)


@contextmanager
def _cache_lock(cache_root: Path, key: str):
    locks = cache_root / ".locks"
    locks.mkdir(parents=True, exist_ok=True)
    lock_path = locks / f"{key}.lock"
    with lock_path.open("a+") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


@contextmanager
def _guarded_temp_dir(cache_root: Path, key: str):
    """Create a sibling temp directory cleaned up on any error, cancel, or SIGTERM/SIGINT."""
    tmp = cache_root / f".tmp-{key}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    tmp.mkdir(parents=True, exist_ok=False)
    with _ACTIVE_TMP_LOCK:
        _ACTIVE_TMP_DIRS.add(tmp)

    installed: dict[int, object] = {}
    if threading.current_thread() is threading.main_thread():
        def _on_signal(signum, frame):
            with _ACTIVE_TMP_LOCK:
                dirs = list(_ACTIVE_TMP_DIRS)
                _ACTIVE_TMP_DIRS.clear()
            for item in dirs:
                _rmtree_force(item)
            prev = installed.get(signum)
            if callable(prev):
                prev(signum, frame)
            else:
                raise SystemExit(128 + signum)

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                installed[sig] = signal.getsignal(sig)
                signal.signal(sig, _on_signal)
            except (ValueError, OSError):
                pass
    try:
        yield tmp
    finally:
        for sig, prev in installed.items():
            try:
                signal.signal(sig, prev)
            except (ValueError, OSError):
                pass
        with _ACTIVE_TMP_LOCK:
            _ACTIVE_TMP_DIRS.discard(tmp)
        if tmp.exists():
            _rmtree_force(tmp)


# ---------------------------------------------------------------------------
# Revocation ledger (supports explicit dataset/cache revocation)
# ---------------------------------------------------------------------------

def _revocations_path(data_root: Path) -> Path:
    return Path(data_root) / "cache" / "revocations.json"


def revocation_epoch(data_root: Path, dataset_id: str) -> int:
    path = _revocations_path(data_root)
    if not path.exists():
        return 0
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return int(data.get("global", 0)) + int((data.get("datasets") or {}).get(dataset_id, 0))
    except (OSError, ValueError, TypeError):
        return 0


def revoke_cache(data_root: Path, *, dataset_id: str | None = None, purge_entries: bool = True) -> dict:
    """Explicitly revoke cached providers and features for `dataset_id` (or globally if None)."""
    root = Path(data_root) / "cache"
    root.mkdir(parents=True, exist_ok=True)
    with _cache_lock(root, "revocations"):
        rpath = _revocations_path(data_root)
        try:
            data = json.loads(rpath.read_text(encoding="utf-8")) if rpath.exists() else {}
        except (OSError, ValueError):
            data = {}
        if not isinstance(data, dict):
            data = {}
        datasets_map = dict(data.get("datasets") or {})
        revoked_ids: set[str] = set()
        if dataset_id is None:
            data["global"] = int(data.get("global", 0)) + 1
        else:
            revoked_ids.add(dataset_id)
            # Transitive fixed-point discovery of all derived/resampled descendants referencing `dataset_id` (W3-RQ-P2-01).
            data_dir = root.parent / "datasets"
            if data_dir.is_dir():
                parent_links: list[tuple[str, set[str]]] = []
                for child_dir in data_dir.iterdir():
                    mpath = child_dir / "manifest.json"
                    if not mpath.is_file():
                        continue
                    try:
                        cm = json.loads(mpath.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    src = cm.get("source") or {}
                    derived = src.get("derived") or {}
                    parents = {
                        str(p)
                        for p in (src.get("derived_from"), derived.get("from"))
                        if isinstance(p, str) and p
                    }
                    if parents:
                        parent_links.append((child_dir.name, parents))
                changed = True
                while changed:
                    changed = False
                    for child_id, parents in parent_links:
                        if child_id not in revoked_ids and (parents & revoked_ids):
                            revoked_ids.add(child_id)
                            changed = True
            for rid in revoked_ids:
                datasets_map[rid] = int(datasets_map.get(rid, 0)) + 1
        data["datasets"] = datasets_map
        data["updated_at"] = time.time()
        tmp = rpath.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
        with tmp.open("w", encoding="utf-8") as fh:
            fh.write(canonical(data))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, rpath)

        def _matches_revoked_dataset(key_inputs: dict) -> bool:
            if key_inputs.get("dataset_id") in revoked_ids:
                return True
            if key_inputs.get("source_dataset_id") in revoked_ids:
                return True
            lineage = key_inputs.get("lineage_dataset_ids")
            if isinstance(lineage, list) and any(item in revoked_ids for item in lineage):
                return True
            return False

        purged_providers = 0
        purged_features = 0
        if purge_entries:
            prov_root = root / "providers"
            if prov_root.exists():
                for entry in prov_root.iterdir():
                    if entry.name.startswith(".") or not entry.is_dir():
                        continue
                    should_purge = dataset_id is None
                    if not should_purge:
                        try:
                            m = json.loads((entry / "manifest.json").read_text(encoding="utf-8"))
                            should_purge = _matches_revoked_dataset(m.get("key_inputs") or {})
                        except (OSError, ValueError):
                            should_purge = True
                    if should_purge:
                        _quarantine_and_remove(prov_root, entry)
                        purged_providers += 1
            feat_root = root / "features"
            if feat_root.exists():
                for entry in feat_root.iterdir():
                    if entry.name.startswith(".") or not entry.is_dir():
                        continue
                    should_purge = dataset_id is None
                    if not should_purge:
                        try:
                            m = json.loads((entry / "manifest.json").read_text(encoding="utf-8"))
                            should_purge = _matches_revoked_dataset(m.get("key_inputs") or {})
                        except (OSError, ValueError):
                            should_purge = True
                    if should_purge:
                        _quarantine_and_remove(feat_root, entry)
                        purged_features += 1
            pool_root = root / "pools"
            if pool_root.exists():
                for entry in pool_root.iterdir():
                    if entry.name.startswith(".") or not entry.is_dir():
                        continue
                    should_purge = dataset_id is None
                    if not should_purge:
                        try:
                            m = json.loads((entry / "manifest.json").read_text(encoding="utf-8"))
                            should_purge = _matches_revoked_dataset(m.get("key_inputs") or {})
                        except (OSError, ValueError):
                            should_purge = True
                    if should_purge:
                        _quarantine_and_remove(pool_root, entry)
            ds_root = root / "datasets"
            if ds_root.exists():
                for fp in ds_root.iterdir():
                    if dataset_id is None or any(fp.name.startswith(f"{rid}_") for rid in revoked_ids):
                        try:
                            fp.unlink(missing_ok=True)
                        except OSError:
                            pass
        return {
            "dataset_id": dataset_id,
            "revoked_dataset_ids": sorted(revoked_ids),
            "global_epoch": int(data.get("global", 0)),
            "dataset_epoch": int(datasets_map.get(dataset_id, 0)) if dataset_id else None,
            "purged_providers": purged_providers,
            "purged_features": purged_features,
        }


# ---------------------------------------------------------------------------
# Layer 1 · Read-Only Content-Addressed Qlib Provider Cache
# ---------------------------------------------------------------------------

def provider_cache_key(
    *,
    data_root: Path,
    dataset_id: str,
    meta: dict,
    protocol,
    codes: list[str],
    extra_fields: list[str] | tuple[str, ...],
    through_date: str,
    clock,
    code_version: str,
    source_bundle_sha256: str,
    availability: dict | None = None,
    source_dataset_meta: dict | None = None,
    lineage_dataset_ids: list[str] | tuple[str, ...] | None = None,
) -> tuple[str, dict]:
    """Compute a content-addressed Layer 1 provider cache key covering all 16+ invalidation dimensions."""
    source = meta.get("source") or {}
    quality = meta.get("quality") or {}
    attrs = meta.get("attributes") or {}
    adj_factors = source.get("adjustment_factors") or {}
    if source_dataset_meta is not None:
        src_source = source_dataset_meta.get("source") or {}
        if not adj_factors and src_source.get("adjustment_factors"):
            adj_factors = src_source.get("adjustment_factors") or {}
    from raqs.data import derived_source_id

    parent_from_source = derived_source_id(source)
    lineage_ordered: list[str] = []
    for ds_id in (
        dataset_id,
        *(lineage_dataset_ids or ()),
        parent_from_source,
        source_dataset_meta.get("id") if source_dataset_meta else None,
    ):
        if ds_id and ds_id not in lineage_ordered:
            lineage_ordered.append(str(ds_id))
    lineage_epochs = {ds_id: revocation_epoch(data_root, ds_id) for ds_id in lineage_ordered}
    source_dataset_id = source_dataset_meta.get("id") if source_dataset_meta else parent_from_source
    from raqs.universe import field_pit_map

    tier_b_pit_digest = digest(field_pit_map(meta))
    key_inputs = {
        "schema_version": PROVIDER_CACHE_SCHEMA,
        "dataset_id": dataset_id,
        "dataset_sha256": meta.get("sha256"),
        "source_dataset_id": source_dataset_id,
        "source_dataset_sha256": source_dataset_meta.get("sha256") if source_dataset_meta else None,
        "lineage_dataset_ids": lineage_ordered,
        "lineage_revocation_epochs": lineage_epochs,
        "attributes_sha256": attrs.get("sha256"),
        "attributes_field_provenance": attrs.get("field_provenance"),
        "field_pit": quality.get("field_pit"),
        "tier_b_pit_digest": tier_b_pit_digest,
        "point_in_time_universe": quality.get("point_in_time_universe"),
        "survivorship_status": quality.get("survivorship_status"),
        "delisting_records": quality.get("delisting_records"),
        "clock": clock.model_dump(mode="json") if hasattr(clock, "model_dump") else clock,
        "availability_cutoff": {
            "through_date": through_date,
            "availability": availability,
        },
        "instruments_digest": digest(sorted(codes)),
        "adjustment_mode_and_factors_sha": {
            "adjusted": True,
            "adjustment": source.get("adjustment"),
            "adjustment_factors_sha": digest(adj_factors),
        },
        "extra_fields": list(extra_fields),
        "protocol_region": protocol.region,
        "protocol_execution_price": protocol.execution.price,
        "protocol_price_limits": protocol.price_limits,
        "protocol_limit_threshold": protocol.limit_threshold,
        "protocol_universe": protocol.universe.model_dump(mode="json"),
        "through_date": through_date,
        "source_version": code_version,
        "source_bundle_sha256": source_bundle_sha256,
        "revocation_epoch": lineage_epochs[dataset_id],
    }
    key = "prov-" + digest(key_inputs)[:32]
    return key, key_inputs


def _collect_directory_hashes(payload_dir: Path) -> tuple[bool, str, dict[str, str]]:
    """Walk `payload_dir` with `os.scandir`, reject symlinks, and hash every byte (4-thread I/O when large)."""
    if not payload_dir.exists() or payload_dir.is_symlink() or not payload_dir.is_dir():
        return False, "payload_dir_missing_or_invalid", {}
    files: list[tuple[str, str]] = []
    root_str = str(payload_dir)
    stack: list[tuple[str, str]] = [(root_str, "")]
    while stack:
        cur_dir, rel_prefix = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                for entry in it:
                    rel = f"{rel_prefix}/{entry.name}" if rel_prefix else entry.name
                    if entry.is_symlink():
                        kind = "symlink_directory" if entry.is_dir(follow_symlinks=True) else "symlink_file"
                        return False, f"{kind}:{rel}", {}
                    if entry.is_dir(follow_symlinks=False):
                        stack.append((entry.path, rel))
                    else:
                        files.append((rel, entry.path))
        except OSError as exc:
            return False, f"unreadable_dir:{rel_prefix}:{exc}", {}

    def _hash_chunk(chunk: list[tuple[str, str]]) -> tuple[bool, str, list[tuple[str, str]]]:
        out: list[tuple[str, str]] = []
        for rel, path in chunk:
            try:
                with open(path, "rb") as fh:
                    out.append((rel, hashlib.sha256(fh.read()).hexdigest()))
            except OSError as exc:
                return False, f"unreadable_file:{rel}:{exc}", []
        return True, "ok", out

    found: dict[str, str] = {}
    if len(files) >= 500:
        from concurrent.futures import ThreadPoolExecutor

        n_workers = 8
        step = (len(files) + n_workers - 1) // n_workers
        chunks = [files[i : i + step] for i in range(0, len(files), step)]
        with ThreadPoolExecutor(max_workers=n_workers) as ex:
            for ok, reason, pairs in ex.map(_hash_chunk, chunks):
                if not ok:
                    return False, reason, {}
                for rel, digest_hex in pairs:
                    found[rel] = digest_hex
    else:
        ok, reason, pairs = _hash_chunk(files)
        if not ok:
            return False, reason, {}
        for rel, digest_hex in pairs:
            found[rel] = digest_hex
    return True, "ok", dict(sorted(found.items()))


def verify_provider_entry(entry_dir: Path, expected_key: str) -> tuple[bool, str, dict | None]:
    """Fail-closed full manifest & per-file SHA-256 verification of a cached Qlib provider."""
    if not entry_dir.exists() or entry_dir.is_symlink() or not entry_dir.is_dir():
        return False, "entry_missing", None
    manifest_path = entry_dir / "manifest.json"
    if not manifest_path.exists() or manifest_path.is_symlink():
        return False, "manifest_missing", None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return False, f"manifest_corrupt:{exc}", None
    if not isinstance(manifest, dict):
        return False, "manifest_not_object", None
    if manifest.get("schema_version") != PROVIDER_CACHE_SCHEMA:
        return False, "schema_version_mismatch", None
    if manifest.get("cache_key") != expected_key:
        return False, "cache_key_mismatch", None
    expected_files = manifest.get("files")
    if not isinstance(expected_files, dict) or not expected_files:
        return False, "manifest_files_empty", None

    ok, reason, actual_files = _collect_directory_hashes(entry_dir / "provider")
    if not ok:
        return False, reason, None
    expected_set = set(expected_files.keys())
    actual_set = set(actual_files.keys())
    missing = sorted(expected_set - actual_set)
    if missing:
        return False, f"missing_files:{missing[0]}", None
    extra = sorted(actual_set - expected_set)
    if extra:
        return False, f"unexpected_files:{extra[0]}", None
    for rel, expected_sha in expected_files.items():
        if actual_files.get(rel) != expected_sha:
            return False, f"hash_mismatch:{rel}", None
    return True, "ok", manifest


def resolve_provider_cache(
    *,
    data_root: Path,
    cache_key: str,
    key_inputs: dict,
    build_fn,
    fail_on_corrupt: bool = False,
) -> dict:
    """Resolve or atomically build a verified read-only Layer 1 Qlib provider cache entry."""
    cache_root = Path(data_root) / "cache" / "providers"
    cache_root.mkdir(parents=True, exist_ok=True)
    _sweep_stale_temps(cache_root)

    final_dir = cache_root / cache_key
    corrupt_detected = False
    corrupt_reason: str | None = None

    with _cache_lock(cache_root, cache_key):
        if final_dir.exists() or final_dir.is_symlink():
            ok, reason, manifest = verify_provider_entry(final_dir, cache_key)
            if ok:
                return {
                    "provider_uri": final_dir / "provider",
                    "cache_hit": True,
                    "cache_key": cache_key,
                    "files_written": 0,
                    "cached_file_count": int(manifest["file_count"]) if manifest else 0,
                    "corrupt_detected": False,
                    "corrupt_reason": None,
                }
            corrupt_detected = True
            corrupt_reason = reason
            log.warning("Provider cache entry %s failed integrity check (%s); fail-closed", cache_key, reason)
            if fail_on_corrupt:
                raise Refusal("provider_cache_corrupt", f"Provider cache integrity failed for {cache_key}: {reason}")
            _quarantine_and_remove(cache_root, final_dir)

        with _guarded_temp_dir(cache_root, cache_key) as tmp_dir:
            payload_dir = tmp_dir / "provider"
            built = build_fn(payload_dir)
            if isinstance(built, tuple) and len(built) == 2 and isinstance(built[1], dict) and built[1]:
                files_written = int(built[0])
                file_hashes = dict(sorted(built[1].items()))
                already_readonly = True
            else:
                files_written = int(built)
                ok, reason, file_hashes = _collect_directory_hashes(payload_dir)
                if not ok or not file_hashes:
                    raise Refusal("provider_cache_build_failed", f"Provider build produced invalid payload: {reason}")
                already_readonly = False
            manifest = {
                "schema_version": PROVIDER_CACHE_SCHEMA,
                "cache_key": cache_key,
                "key_inputs": key_inputs,
                "file_count": len(file_hashes),
                "files": file_hashes,
                "created_at": time.time(),
            }
            manifest_path = tmp_dir / "manifest.json"
            with manifest_path.open("w", encoding="utf-8") as fh:
                fh.write(canonical(manifest))
                fh.flush()
                os.fsync(fh.fileno())
            if already_readonly:
                os.chmod(manifest_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
            else:
                _mark_files_readonly(tmp_dir)
            os.replace(tmp_dir, final_dir)

        return {
            "provider_uri": final_dir / "provider",
            "cache_hit": False,
            "cache_key": cache_key,
            "files_written": files_written,
            "cached_file_count": len(file_hashes),
            "corrupt_detected": corrupt_detected,
            "corrupt_reason": corrupt_reason,
        }


# ---------------------------------------------------------------------------
# Layer 2 · Toggleable Columnar Feature/Expression Cache
# ---------------------------------------------------------------------------

def feature_cache_key(
    *,
    dataset_id: str,
    provider_key: str,
    codes: list[str],
    extra_fields: list[str] | tuple[str, ...],
    compiled_expressions: list[str],
    custom_methods: dict | None,
    start_date: str,
    end_date: str,
    frequency: str,
    qlib_version: str,
    code_version: str,
    source_bundle_sha256: str,
    source_dataset_id: str | None = None,
    lineage_dataset_ids: list[str] | tuple[str, ...] | None = None,
    c3_config_digest: str | None = None,
) -> tuple[str, dict]:
    """Compute a content-addressed Layer 2 feature-matrix cache key."""
    lineage_ordered: list[str] = []
    for ds_id in (dataset_id, *(lineage_dataset_ids or ()), source_dataset_id):
        if ds_id and ds_id not in lineage_ordered:
            lineage_ordered.append(str(ds_id))
    key_inputs = {
        "schema_version": FEATURE_CACHE_SCHEMA,
        "dataset_id": dataset_id,
        "source_dataset_id": source_dataset_id,
        "lineage_dataset_ids": lineage_ordered,
        "provider_key": provider_key,
        "codes_digest": digest(sorted(codes)),
        "fields_digest": digest(list(extra_fields)),
        "compiled_expressions": list(compiled_expressions),
        "custom_method_digest": digest(custom_methods or {}),
        "start_date": start_date,
        "end_date": end_date,
        "frequency": frequency,
        "qlib_version": qlib_version,
        "source_version": code_version,
        "source_bundle_sha256": source_bundle_sha256,
        **({"c3_config_digest": c3_config_digest} if c3_config_digest is not None else {}),
    }
    key = "feat-" + digest(key_inputs)[:32]
    return key, key_inputs


def _write_feature_frame(frame: pd.DataFrame, target_npz: Path) -> str:
    """Persist a Qlib `(instrument, datetime)` MultiIndex DataFrame with exact IEEE-754 bit fidelity; returns SHA-256."""
    import io

    if not isinstance(frame.index, pd.MultiIndex) or frame.index.nlevels != 2:
        raise Refusal("feature_cache_shape", "Expected 2-level MultiIndex from Qlib D.features")
    inst_levels = frame.index.levels[0].astype(str).to_numpy(dtype="U")
    inst_codes = np.asarray(frame.index.codes[0], dtype=np.int32)
    dt_index = pd.DatetimeIndex(frame.index.get_level_values(1))
    dt_dtype = str(dt_index.dtype)
    dt_ns = dt_index.as_unit("ns").asi8.astype(np.int64)
    col_names = np.array([str(c) for c in frame.columns], dtype="U")
    idx_names = np.array([str(n or "") for n in frame.index.names], dtype="U")
    col_dtypes = np.array([str(frame[c].dtype) for c in frame.columns], dtype="U")
    arrays: dict[str, np.ndarray] = {
        "inst_levels": inst_levels,
        "inst_codes": inst_codes,
        "datetimes_ns": dt_ns,
        "datetime_dtype": np.array([dt_dtype], dtype="U"),
        "columns": col_names,
        "index_names": idx_names,
        "col_dtypes": col_dtypes,
    }
    for i, col in enumerate(frame.columns):
        arrays[f"col_{i}"] = frame[col].to_numpy(copy=True)
    buf = io.BytesIO()
    np.savez(buf, **arrays)
    raw = buf.getvalue()
    with target_npz.open("wb") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    return hashlib.sha256(raw).hexdigest()


def _read_feature_frame(source_npz: Path) -> pd.DataFrame:
    """Reconstruct the exact `(instrument, datetime)` MultiIndex DataFrame from `.npz`."""
    with np.load(source_npz, allow_pickle=False) as data:
        if "inst_levels" in data and "inst_codes" in data:
            levels0 = data["inst_levels"].tolist()
            codes0 = data["inst_codes"]
            instruments = [levels0[int(c)] for c in codes0] if len(codes0) else []
        else:
            instruments = data["instruments"].tolist()
        dt_dtype = str(data["datetime_dtype"][0]) if "datetime_dtype" in data else "datetime64[ns]"
        dt_ns = data["datetimes_ns"].astype(np.int64)
        if "," in dt_dtype:
            tz_dtype = pd.DatetimeTZDtype.construct_from_string(dt_dtype)
            datetimes = pd.to_datetime(dt_ns, unit="ns", utc=True).tz_convert(tz_dtype.tz).as_unit(tz_dtype.unit)
        else:
            datetimes = pd.to_datetime(dt_ns, unit="ns").astype(dt_dtype)
        columns = data["columns"].tolist()
        index_names = [name or None for name in data["index_names"].tolist()]
        col_dtypes = data["col_dtypes"].tolist()
        series_map = {}
        for i, (col, dtype_str) in enumerate(zip(columns, col_dtypes, strict=True)):
            arr = data[f"col_{i}"]
            series_map[col] = arr.astype(dtype_str, copy=False)
    index = pd.MultiIndex.from_arrays([instruments, datetimes], names=index_names)
    return pd.DataFrame(series_map, index=index)


def verify_feature_entry(entry_dir: Path, expected_key: str) -> tuple[bool, str, dict | None]:
    if not entry_dir.exists() or entry_dir.is_symlink() or not entry_dir.is_dir():
        return False, "entry_missing", None
    manifest_path = entry_dir / "manifest.json"
    matrix_path = entry_dir / "matrix.npz"
    if not manifest_path.exists() or manifest_path.is_symlink():
        return False, "manifest_missing", None
    if not matrix_path.exists() or matrix_path.is_symlink():
        return False, "matrix_missing", None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return False, f"manifest_corrupt:{exc}", None
    if not isinstance(manifest, dict):
        return False, "manifest_not_object", None
    if manifest.get("schema_version") != FEATURE_CACHE_SCHEMA:
        return False, "schema_version_mismatch", None
    if manifest.get("cache_key") != expected_key:
        return False, "cache_key_mismatch", None
    actual_entries = {p.name for p in entry_dir.iterdir()}
    if actual_entries != {"manifest.json", "matrix.npz"}:
        return False, f"unexpected_entries:{sorted(actual_entries)}", None
    if _sha256_file(matrix_path) != manifest.get("matrix_sha256"):
        return False, "hash_mismatch:matrix.npz", None
    return True, "ok", manifest


def resolve_feature_cache(
    *,
    data_root: Path,
    cache_key: str,
    key_inputs: dict,
    compute_fn,
    fail_on_corrupt: bool = False,
) -> tuple[pd.DataFrame, dict]:
    """Resolve or atomically build a verified Layer 2 columnar feature-matrix cache entry."""
    cache_root = Path(data_root) / "cache" / "features"
    cache_root.mkdir(parents=True, exist_ok=True)
    _sweep_stale_temps(cache_root)

    final_dir = cache_root / cache_key
    corrupt_detected = False
    corrupt_reason: str | None = None

    with _cache_lock(cache_root, cache_key):
        if final_dir.exists() or final_dir.is_symlink():
            ok, reason, _ = verify_feature_entry(final_dir, cache_key)
            if ok:
                try:
                    frame = _read_feature_frame(final_dir / "matrix.npz")
                    return frame, {
                        "cache_hit": True,
                        "cache_key": cache_key,
                        "corrupt_detected": False,
                        "corrupt_reason": None,
                    }
                except Exception as exc:
                    ok = False
                    reason = f"deserialization_failed:{exc}"
            corrupt_detected = True
            corrupt_reason = reason
            log.warning("Feature cache entry %s failed integrity check (%s); fail-closed", cache_key, reason)
            if fail_on_corrupt:
                raise Refusal("feature_cache_corrupt", f"Feature cache integrity failed for {cache_key}: {reason}")
            _quarantine_and_remove(cache_root, final_dir)

        frame = compute_fn()
        with _guarded_temp_dir(cache_root, cache_key) as tmp_dir:
            matrix_path = tmp_dir / "matrix.npz"
            matrix_sha = _write_feature_frame(frame, matrix_path)
            manifest = {
                "schema_version": FEATURE_CACHE_SCHEMA,
                "cache_key": cache_key,
                "key_inputs": key_inputs,
                "matrix_sha256": matrix_sha,
                "rows": int(len(frame)),
                "columns": [str(c) for c in frame.columns],
                "created_at": time.time(),
            }
            manifest_path = tmp_dir / "manifest.json"
            with manifest_path.open("w", encoding="utf-8") as fh:
                fh.write(canonical(manifest))
                fh.flush()
                os.fsync(fh.fileno())
            _mark_files_readonly(tmp_dir)
            os.replace(tmp_dir, final_dir)

        return frame, {
            "cache_hit": False,
            "cache_key": cache_key,
            "corrupt_detected": corrupt_detected,
            "corrupt_reason": corrupt_reason,
        }


# ---------------------------------------------------------------------------
# Layer 0 · Read-Only Content-Addressed PIT Universe Pool Cache
# ---------------------------------------------------------------------------

POOL_CACHE_SCHEMA = "pool-cache-v1"


def pool_cache_key(
    *,
    data_root: Path,
    dataset_id: str,
    meta: dict,
    protocol,
    through_date: str,
    boundary: str,
    clock,
    code_version: str,
    source_bundle_sha256: str,
    source_dataset_meta: dict | None = None,
    lineage_dataset_ids: list[str] | tuple[str, ...] | None = None,
    projected_fields: list[str] | tuple[str, ...] | set[str] | frozenset[str] | None = None,
) -> tuple[str, dict]:
    """Content-addressed PIT universe pool cache key covering all dataset, PIT, clock, boundary & revocation axes."""
    source = meta.get("source") or {}
    quality = meta.get("quality") or {}
    attrs = meta.get("attributes") or {}
    from raqs.data import derived_source_id
    from raqs.universe import field_pit_map

    parent_from_source = derived_source_id(source)
    lineage_ordered: list[str] = []
    for ds_id in (
        dataset_id,
        *(lineage_dataset_ids or ()),
        parent_from_source,
        source_dataset_meta.get("id") if source_dataset_meta else None,
    ):
        if ds_id and ds_id not in lineage_ordered:
            lineage_ordered.append(str(ds_id))
    lineage_epochs = {ds_id: revocation_epoch(data_root, ds_id) for ds_id in lineage_ordered}
    key_inputs = {
        "schema_version": POOL_CACHE_SCHEMA,
        "dataset_id": dataset_id,
        "dataset_sha256": meta.get("sha256"),
        "source_dataset_id": source_dataset_meta.get("id") if source_dataset_meta else parent_from_source,
        "source_dataset_sha256": source_dataset_meta.get("sha256") if source_dataset_meta else None,
        "lineage_dataset_ids": lineage_ordered,
        "lineage_revocation_epochs": lineage_epochs,
        "attributes_sha256": attrs.get("sha256"),
        "attributes_field_provenance": attrs.get("field_provenance"),
        "field_pit": quality.get("field_pit"),
        "tier_b_pit_digest": digest(field_pit_map(meta)),
        "point_in_time_universe": quality.get("point_in_time_universe"),
        "clock": clock.model_dump(mode="json") if hasattr(clock, "model_dump") else clock,
        "protocol_region": protocol.region,
        "protocol_universe": protocol.universe.model_dump(mode="json"),
        "boundary": boundary,
        "through_date": through_date,
        "source_version": code_version,
        "source_bundle_sha256": source_bundle_sha256,
        "revocation_epoch": lineage_epochs[dataset_id],
        **({"projected_fields": sorted(set(projected_fields))} if projected_fields is not None else {}),
    }
    return "pool-" + digest(key_inputs)[:32], key_inputs


def _write_pool_parquet(
    pool: pd.DataFrame,
    path: Path,
    extra_meta: dict,
    *,
    include_attribute_versions: bool = True,
) -> str:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from raqs.data import _ensure_arrow_system_pool, _sha256_file
    from raqs.panel_sidecar import _infer_attr_array, _to_nullable_string_array
    from raqs.universe import POOL_COLUMNS

    _ensure_arrow_system_pool()
    n = len(pool)
    attr_fields = sorted(c for c in pool.columns if c not in POOL_COLUMNS and not c.startswith("__av__"))

    # Infer stable Arrow column types once across the DataFrame before streaming 64K-row chunks
    # so writing 909K-row pools uses < 30 MB instead of +457 MB monolithic conversion spikes (RAQS-PERF-ARCH-01).
    attr_map: dict[str, str] = {}
    attr_types: dict[str, str] = {}
    attr_pa_types: dict[str, pa.DataType] = {}

    def _detect_series_kind(s: pd.Series) -> tuple[str, pa.DataType]:
        if len(s) == 0:
            return "null", pa.null()
        if pd.api.types.is_bool_dtype(s):
            return "bool", pa.bool_()
        if pd.api.types.is_numeric_dtype(s):
            arr = s.to_numpy(dtype=np.float64, copy=False)
            if not np.isfinite(arr).any():
                return "null", pa.null()
            return "float", pa.float64()
        non_null = s.dropna()
        if len(non_null) == 0:
            return "null", pa.null()
        sample_vals = non_null.tolist()
        if all(isinstance(v, (bool, np.bool_)) for v in sample_vals):
            return "bool", pa.bool_()
        if all(isinstance(v, (int, float, np.number)) and not isinstance(v, (bool, np.bool_)) for v in sample_vals):
            return "float", pa.float64()
        if all(isinstance(v, str) for v in sample_vals):
            return "str", pa.string()
        return "json", pa.string()

    def _encode_attr_slice(s: pd.Series, kind: str) -> pa.Array:
        m = len(s)
        if kind == "null":
            return pa.nulls(m, type=pa.null())
        if kind == "bool":
            if pd.api.types.is_bool_dtype(s):
                return pa.array(s, type=pa.bool_(), from_pandas=True)
            vals = s.tolist()
            return pa.array([None if (v is None or (isinstance(v, float) and np.isnan(v))) else bool(v) for v in vals], type=pa.bool_())
        if kind == "float":
            if pd.api.types.is_numeric_dtype(s):
                arr = s.to_numpy(dtype=np.float64, copy=True)
                arr[~np.isfinite(arr)] = np.nan
                return pa.array(arr, type=pa.float64(), from_pandas=True)
            vals = s.tolist()
            return pa.array(
                [
                    None if (v is None or (isinstance(v, (float, np.floating)) and not np.isfinite(float(v)))) else float(v)
                    for v in vals
                ],
                type=pa.float64(),
            )
        if kind == "str":
            vals = s.tolist()
            return pa.array([None if (v is None or (isinstance(v, float) and np.isnan(v))) else str(v) for v in vals], type=pa.string())
        vals = s.tolist()
        return pa.array([None if (v is None or (isinstance(v, float) and np.isnan(v))) else canonical(v) for v in vals], type=pa.string())

    for idx, field in enumerate(attr_fields):
        cname = f"a_{idx}"
        kind, pa_t = _detect_series_kind(pool[field]) if n else ("null", pa.null())
        attr_map[cname] = field
        attr_types[field] = kind
        attr_pa_types[cname] = pa_t

    raw_av_cols = sorted(c for c in pool.columns if c.startswith("__av__")) if include_attribute_versions else []
    av_map: dict[str, str] = {}
    if include_attribute_versions and raw_av_cols:
        for idx, col_name in enumerate(raw_av_cols):
            av_map[f"av_{idx}"] = col_name[6:]

    # Streaming 64K-row path for large pools with raw `__av__*` (or no attribute_versions).
    use_streaming = n >= 65_536 and (not include_attribute_versions or bool(raw_av_cols))
    if use_streaming:
        schema_info = {
            "attr_cols": attr_map,
            "attr_types": attr_types,
            "av_cols": av_map,
            "include_attribute_versions": include_attribute_versions,
            "attrs": {
                "lifecycle_attributes": pool.attrs.get("lifecycle_attributes") or [],
                "region": pool.attrs.get("region"),
                "clock": pool.attrs["clock"].model_dump(mode="json")
                if hasattr(pool.attrs.get("clock"), "model_dump")
                else pool.attrs.get("clock"),
                "boundary": pool.attrs.get("boundary"),
            },
            "extra_meta": extra_meta,
        }
        schema_fields: list[tuple[str, pa.DataType]] = [
            ("date", pa.string()),
            ("instrument", pa.string()),
            ("eligible", pa.bool_()),
            ("reasons_json", pa.dictionary(pa.int32(), pa.string())),
        ]
        for idx, field in enumerate(attr_fields):
            cname = f"a_{idx}"
            schema_fields.append((cname, attr_pa_types[cname]))
        for idx, col_name in enumerate(raw_av_cols):
            schema_fields.append((f"av_{idx}", pa.dictionary(pa.int32(), pa.string())))
        pa_schema = pa.schema(
            schema_fields,
            metadata={b"raqs_pool_schema": canonical(schema_info).encode("utf-8")},
        )
        rcache: dict[tuple[str, ...], str] = {}
        chunk_sz = 65_536
        writer = pq.ParquetWriter(
            path,
            pa_schema,
            compression="snappy",
            use_dictionary=True,
            write_statistics=False,
            store_schema=True,
        )
        try:
            for start_i in range(0, n, chunk_sz):
                end_i = min(n, start_i + chunk_sz)
                sub = pool.iloc[start_i:end_i]
                r_raw = sub["reasons"].tolist()
                r_json: list[str] = []
                for r in r_raw:
                    if isinstance(r, list) and r:
                        rk = tuple(r)
                        enc = rcache.get(rk)
                        if enc is None:
                            enc = canonical(r)
                            rcache[rk] = enc
                        r_json.append(enc)
                    else:
                        r_json.append("[]")
                arrs: list[pa.Array] = [
                    _to_nullable_string_array(sub["date"], dictionary=False),
                    _to_nullable_string_array(sub["instrument"], dictionary=False),
                    pa.array(sub["eligible"].to_numpy(dtype=bool, copy=False), type=pa.bool_()),
                    _to_nullable_string_array(r_json, dictionary=True),
                ]
                for idx, field in enumerate(attr_fields):
                    arrs.append(_encode_attr_slice(sub[field], attr_types[field]))
                for col_name in raw_av_cols:
                    arrs.append(_to_nullable_string_array(sub[col_name], dictionary=True))
                writer.write_batch(pa.RecordBatch.from_arrays(arrs, schema=pa_schema), row_group_size=chunk_sz)
                del arrs, r_raw, r_json, sub
        finally:
            writer.close()
        pa.default_memory_pool().release_unused()
        with path.open("rb") as fh:
            os.fsync(fh.fileno())
        return _sha256_file(path)

    dates = pool["date"].tolist() if n else []
    insts = pool["instrument"].tolist() if n else []
    eligs = pool["eligible"].to_numpy(dtype=bool, copy=False) if n else np.zeros(0, dtype=bool)
    reasons_raw = pool["reasons"].tolist() if n else []

    rcache = {}
    reasons_json: list[str] = []
    for r in reasons_raw:
        if isinstance(r, list) and r:
            rk = tuple(r)
            enc = rcache.get(rk)
            if enc is None:
                enc = canonical(r)
                rcache[rk] = enc
            reasons_json.append(enc)
        else:
            reasons_json.append("[]")

    cols: dict[str, pa.Array] = {
        "date": _to_nullable_string_array(dates, dictionary=False),
        "instrument": _to_nullable_string_array(insts, dictionary=False),
        "eligible": pa.array(eligs, type=pa.bool_()),
        "reasons_json": _to_nullable_string_array(reasons_json, dictionary=True),
    }
    attr_map = {}
    attr_types = {}
    for idx, field in enumerate(attr_fields):
        cname = f"a_{idx}"
        pa_arr, kind = _infer_attr_array(pool[field] if n else [])
        cols[cname] = pa_arr
        attr_map[cname] = field
        attr_types[field] = kind

    av_map = {}
    if include_attribute_versions:
        if raw_av_cols:
            for idx, col_name in enumerate(raw_av_cols):
                f = col_name[6:]
                cname = f"av_{idx}"
                cols[cname] = _to_nullable_string_array(pool[col_name], dictionary=True)
                av_map[cname] = f
        else:
            aver_raw = pool["attribute_versions"].tolist() if n else []
            all_av_fields: set[str] = set(attr_fields)
            for av in aver_raw:
                if isinstance(av, dict) and len(av) > len(all_av_fields):
                    all_av_fields.update(av.keys())
            sorted_av_fields = sorted(all_av_fields)
            av_cols_py: dict[str, list[str | None]] = {f: [None] * n for f in sorted_av_fields}
            plain_cache: dict[tuple[str, str], str] = {}
            complex_cache: dict[int, str] = {}
            for i, av in enumerate(aver_raw):
                if not isinstance(av, dict) or not av:
                    continue
                for f, entry in av.items():
                    if isinstance(entry, dict) and len(entry) == 2 and "effective_at" in entry and "available_at" in entry:
                        pk = (entry["effective_at"], entry["available_at"])
                        enc = plain_cache.get(pk)
                        if enc is None:
                            enc = canonical(entry)
                            plain_cache[pk] = enc
                        av_cols_py[f][i] = enc
                    else:
                        oid = id(entry)
                        enc = complex_cache.get(oid)
                        if enc is None:
                            enc = canonical(entry)
                            complex_cache[oid] = enc
                        av_cols_py[f][i] = enc

            for idx, f in enumerate(sorted_av_fields):
                cname = f"av_{idx}"
                cols[cname] = _to_nullable_string_array(av_cols_py[f], dictionary=True)
                av_map[cname] = f

    schema_info = {
        "attr_cols": attr_map,
        "attr_types": attr_types,
        "av_cols": av_map,
        "include_attribute_versions": include_attribute_versions,
        "attrs": {
            "lifecycle_attributes": pool.attrs.get("lifecycle_attributes") or [],
            "region": pool.attrs.get("region"),
            "clock": pool.attrs["clock"].model_dump(mode="json")
            if hasattr(pool.attrs.get("clock"), "model_dump")
            else pool.attrs.get("clock"),
            "boundary": pool.attrs.get("boundary"),
        },
        "extra_meta": extra_meta,
    }
    table = pa.table(cols)
    meta = dict(table.schema.metadata or {})
    meta[b"raqs_pool_schema"] = canonical(schema_info).encode("utf-8")
    table = table.replace_schema_metadata(meta)

    pq.write_table(
        table,
        path,
        compression="snappy",
        use_dictionary=True,
        write_statistics=False,
        store_schema=True,
        row_group_size=65_536,
    )
    del table, cols
    pa.default_memory_pool().release_unused()
    with path.open("rb") as fh:
        os.fsync(fh.fileno())
    return _sha256_file(path)


def _read_pool_parquet(
    path: Path,
    expected_sha: str,
    *,
    include_attribute_versions: bool = True,
    raw_av_only: bool = False,
) -> tuple[pd.DataFrame, dict]:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from raqs.contracts import MarketClock
    from raqs.data import _ensure_arrow_system_pool, _sha256_file

    _ensure_arrow_system_pool()
    if _sha256_file(path) != expected_sha:
        raise Refusal("pool_cache_corrupt", "Pool cache checksum mismatch")
    pf = pq.ParquetFile(path)
    raw_meta = (pf.schema_arrow.metadata or {}).get(b"raqs_pool_schema")
    if not raw_meta:
        raise Refusal("pool_cache_corrupt", "Pool cache missing schema metadata")
    schema_info = json.loads(raw_meta.decode("utf-8"))
    av_cols = list((schema_info.get("av_cols") or {}).items())

    read_cols = ["date", "instrument", "eligible", "reasons_json", *(schema_info.get("attr_cols") or {}).keys()]
    if include_attribute_versions and av_cols:
        read_cols.extend(cname for cname, _ in av_cols)
    dict_read_cols = [c for c in read_cols if c.startswith("av_") or c in ("reasons_json",)]
    table = (
        pq.read_table(path, columns=read_cols, read_dictionary=dict_read_cols, use_threads=False)
        if dict_read_cols
        else pq.read_table(path, columns=read_cols, use_threads=False)
    )
    n = table.num_rows
    raw_df = table.to_pandas(self_destruct=True)
    del table, pf
    pa.default_memory_pool().release_unused()
    # Defense-in-depth (pit-engine-guard): never leave date, instrument,
    # or non-av attribute columns as unordered pd.Categorical (even when reading older v14 disk caches).
    for _plain_col in ("date", "instrument", *(schema_info.get("attr_cols") or {}).keys()):
        if _plain_col in raw_df.columns and isinstance(raw_df[_plain_col].dtype, pd.CategoricalDtype):
            raw_df[_plain_col] = raw_df[_plain_col].astype(object)

    # Decode reasons_json over unique values only (~15 unique strings vs 1.5M JSON parses!)
    rj_series = raw_df["reasons_json"]
    if isinstance(rj_series.dtype, pd.CategoricalDtype):
        cat_r = rj_series.array
        decoded_cats = [json.loads(u) for u in cat_r.categories.tolist()]
        reasons_out = [decoded_cats[c] if c >= 0 else [] for c in cat_r.codes.tolist()]
    else:
        uniq_rj = rj_series.unique()
        rcache: dict[str, list[str]] = {u: json.loads(u) for u in uniq_rj}
        reasons_out = [rcache[rj] for rj in rj_series.tolist()]

    attr_types = schema_info.get("attr_types") or {}
    rename_map: dict[str, str] = {}
    for cname, field in (schema_info.get("attr_cols") or {}).items():
        if attr_types.get(field) == "json":
            raw_df[cname] = [None if (v is None or (isinstance(v, float) and np.isnan(v))) else json.loads(v) for v in raw_df[cname].tolist()]
        rename_map[cname] = field

    keep_order = ["date", "instrument", *(schema_info.get("attr_cols") or {}).keys(), "eligible"]
    pool = raw_df[keep_order].rename(columns=rename_map)
    pool["reasons"] = reasons_out

    if include_attribute_versions and av_cols:
        if raw_av_only:
            # Zero 1.5M Python dict allocation: pass dictionary-encoded pd.Categorical av columns straight through!
            pool["attribute_versions"] = [{} for _ in range(n)] if n <= 50_000 else [{}] * n
            for cname, field in av_cols:
                pool[f"__av__{field}"] = raw_df[cname]
        else:
            av_entry_cache: dict[str, dict] = {}
            av_out: list[dict] = [{} for _ in range(n)]
            for cname, field in av_cols:
                s_col = raw_df[cname]
                if isinstance(s_col.dtype, pd.CategoricalDtype):
                    cat_av = s_col.array
                    parsed_cats: list[dict] = []
                    for raw_e in cat_av.categories.tolist():
                        parsed_e = av_entry_cache.get(raw_e)
                        if parsed_e is None:
                            parsed_e = json.loads(raw_e)
                            av_entry_cache[raw_e] = parsed_e
                        parsed_cats.append(parsed_e)
                    for i, code_v in enumerate(cat_av.codes.tolist()):
                        if code_v >= 0:
                            av_out[i][field] = parsed_cats[code_v]
                else:
                    col_vals = raw_df[cname].tolist()
                    for i, raw_e in enumerate(col_vals):
                        if raw_e is not None and not (isinstance(raw_e, float) and np.isnan(raw_e)):
                            parsed_e = av_entry_cache.get(raw_e)
                            if parsed_e is None:
                                parsed_e = json.loads(raw_e)
                                av_entry_cache[raw_e] = parsed_e
                            av_out[i][field] = parsed_e
            pool["attribute_versions"] = av_out
    else:
        pool["attribute_versions"] = [{}] * n

    from raqs.universe import _ImmutableAttrsList

    attrs_meta = schema_info.get("attrs") or {}
    pool.attrs["lifecycle_attributes"] = _ImmutableAttrsList(attrs_meta.get("lifecycle_attributes") or ())
    pool.attrs["region"] = attrs_meta.get("region")
    raw_clk = attrs_meta.get("clock")
    pool.attrs["clock"] = MarketClock.model_validate(raw_clk) if isinstance(raw_clk, dict) else raw_clk
    pool.attrs["boundary"] = attrs_meta.get("boundary")
    return pool, dict(schema_info.get("extra_meta") or {})


def resolve_pool_cache(
    *,
    data_root: Path,
    cache_key: str,
    key_inputs: dict,
    compute_fn,
    fail_on_corrupt: bool = False,
    include_attribute_versions: bool = True,
    raw_av_only: bool = False,
) -> tuple[pd.DataFrame, dict, dict]:
    """Resolve or atomically build a verified read-only Layer 0 PIT universe pool cache entry."""
    cache_root = Path(data_root) / "cache" / "pools"
    cache_root.mkdir(parents=True, exist_ok=True)
    _sweep_stale_temps(cache_root)

    final_dir = cache_root / cache_key
    corrupt_detected = False
    corrupt_reason: str | None = None

    with _cache_lock(cache_root, cache_key):
        if final_dir.exists() or final_dir.is_symlink():
            reason = "entry_missing"
            if final_dir.is_dir() and not final_dir.is_symlink():
                manifest_path = final_dir / "manifest.json"
                pool_path = final_dir / "pool.parquet"
                if (
                    manifest_path.is_file()
                    and not manifest_path.is_symlink()
                    and pool_path.is_file()
                    and not pool_path.is_symlink()
                ):
                    try:
                        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                        if (
                            isinstance(manifest, dict)
                            and manifest.get("schema_version") == POOL_CACHE_SCHEMA
                            and manifest.get("cache_key") == cache_key
                            and {p.name for p in final_dir.iterdir()} == {"manifest.json", "pool.parquet"}
                        ):
                            pool, extra_meta = _read_pool_parquet(
                                pool_path,
                                str(manifest.get("pool_sha256") or ""),
                                include_attribute_versions=include_attribute_versions,
                                raw_av_only=raw_av_only,
                            )
                            return pool, extra_meta, {
                                "cache_hit": True,
                                "cache_key": cache_key,
                                "corrupt_detected": False,
                                "corrupt_reason": None,
                            }
                        reason = "manifest_mismatch"
                    except Exception as exc:
                        reason = f"corrupt:{exc}"
            corrupt_detected = True
            corrupt_reason = reason
            if fail_on_corrupt:
                raise Refusal("pool_cache_corrupt", f"Pool cache integrity failed for {cache_key}: {reason}")
            _quarantine_and_remove(cache_root, final_dir)

        pool, extra_meta = compute_fn()
        if len(pool) >= 50_000:
            with _guarded_temp_dir(cache_root, cache_key) as tmp_dir:
                pool_sha = _write_pool_parquet(
                    pool,
                    tmp_dir / "pool.parquet",
                    extra_meta,
                    include_attribute_versions=include_attribute_versions,
                )
                manifest = {
                    "schema_version": POOL_CACHE_SCHEMA,
                    "cache_key": cache_key,
                    "key_inputs": key_inputs,
                    "pool_sha256": pool_sha,
                    "rows": int(len(pool)),
                    "created_at": time.time(),
                }
                manifest_path = tmp_dir / "manifest.json"
                with manifest_path.open("w", encoding="utf-8") as fh:
                    fh.write(canonical(manifest))
                    fh.flush()
                    os.fsync(fh.fileno())
                _mark_files_readonly(tmp_dir)
                os.replace(tmp_dir, final_dir)

        return pool, extra_meta, {
            "cache_hit": False,
            "cache_key": cache_key,
            "corrupt_detected": corrupt_detected,
            "corrupt_reason": corrupt_reason,
        }
