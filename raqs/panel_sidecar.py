"""Single authoritative fail-closed content-addressed Parquet sidecar for large factor panels and execution universes.

All reads MUST enforce authorization (`store._readable`) BEFORE touching disk, strictly validate relative
SHA-256 filenames (blocking path traversal and symlinks), verify exact file SHA-256 against the immutable
receipt checksum BEFORE deserializing from in-memory bytes (eliminating TOCTOU races), and fail closed
with `Refusal("artifact_changed", ...)` on any missing, truncated, or tampered sidecar.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from raqs.contracts import Refusal, canonical


class _LazyModule:
    """Lazy module loader so importing raqs.panel_sidecar does not spawn pyarrow C++ worker threads on module import."""

    def __init__(self, name: str) -> None:
        self._name = name
        self._mod: Any = None

    def __getattr__(self, item: str) -> Any:
        if self._mod is None:
            import importlib

            self._mod = importlib.import_module(self._name)
        return getattr(self._mod, item)


pa: Any = _LazyModule("pyarrow")
pq: Any = _LazyModule("pyarrow.parquet")

DEFAULT_PANEL_SIDECAR_THRESHOLD = 50_000
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_PARQUET_REF_RE = re.compile(r"^[0-9a-f]{64}\.parquet$")


def panel_sidecar_threshold() -> int:
    """Row count above which factor panels (and execution universes) spill to content-addressed Parquet sidecars."""
    raw = os.environ.get("RAQS_PANEL_SIDECAR_THRESHOLD")
    if raw is not None:
        try:
            val = int(raw)
            if val >= 0:
                return val
        except ValueError:
            pass
    return DEFAULT_PANEL_SIDECAR_THRESHOLD


def _atomic_write_verified_parquet(table: pa.Table, panels_dir: Path) -> tuple[str, str]:
    """Serialize `table` deterministically to a temp Parquet file on disk, stream-hash, and atomically persist."""
    from raqs.data import _ensure_arrow_system_pool, _sha256_file

    _ensure_arrow_system_pool()
    panels_dir.mkdir(parents=True, exist_ok=True)
    tmp = panels_dir / f".sidecar-{uuid.uuid4().hex}.tmp"
    try:
        pq.write_table(
            table,
            tmp,
            compression="snappy",
            use_dictionary=True,
            write_statistics=False,
            store_schema=True,
            row_group_size=65_536,
        )
        pa.default_memory_pool().release_unused()
        with tmp.open("rb") as stream:
            os.fsync(stream.fileno())
        sha = _sha256_file(tmp)
        ref = f"{sha}.parquet"
        target = panels_dir / ref
        if target.exists() or target.is_symlink():
            if target.is_symlink() or not target.is_file():
                raise Refusal("artifact_changed", f"Sidecar path is not a regular file: {ref}")
            if _sha256_file(target) != sha:
                raise Refusal("artifact_changed", f"Existing sidecar checksum mismatch: {ref}")
            tmp.unlink(missing_ok=True)
            return ref, sha
        os.replace(tmp, target)
        return ref, sha
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _read_verified_sidecar_bytes(
    ref: Any,
    expected_sha: Any,
    *,
    store=None,
    data_root: Path | None = None,
    artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
    label: str = "panel",
) -> bytes:
    """Enforce authorization FIRST, validate strict SHA-256 filename, then read and verify exact bytes."""
    if artifact_id is not None:
        if store is None:
            raise Refusal("artifact_changed", f"Authorized store handle required to read {label} sidecar")
        store._readable(artifact_id, task_id, acceptance)

    if not isinstance(ref, str) or not _PARQUET_REF_RE.fullmatch(ref):
        raise Refusal("artifact_changed", f"Invalid {label} sidecar reference: {ref!r}")
    if not isinstance(expected_sha, str) or not _HEX64_RE.fullmatch(expected_sha):
        raise Refusal("artifact_changed", f"Invalid {label} sidecar checksum: {expected_sha!r}")
    if ref != f"{expected_sha}.parquet":
        raise Refusal("artifact_changed", f"Mismatched {label} sidecar reference and checksum")

    root = store.root if store is not None else (Path(data_root).resolve() if data_root is not None else None)
    if root is None:
        raise Refusal("artifact_changed", f"Store or data_root required to resolve {label} sidecar {ref}")

    panels_dir = (root / "artifacts" / "panels").resolve()
    target = panels_dir / ref
    if target.is_symlink():
        raise Refusal("artifact_changed", f"Symlink {label} sidecar rejected: {ref}")
    try:
        resolved = target.resolve()
    except OSError as exc:
        raise Refusal("artifact_changed", f"Unresolvable {label} sidecar: {ref}") from exc
    if not resolved.is_relative_to(panels_dir) or not resolved.is_file():
        raise Refusal("artifact_changed", f"Missing {label} sidecar: {ref}")

    try:
        raw = resolved.read_bytes()
    except OSError as exc:
        raise Refusal("artifact_changed", f"Unreadable {label} sidecar: {ref}") from exc
    actual_sha = hashlib.sha256(raw).hexdigest()
    if actual_sha != expected_sha:
        raise Refusal("artifact_changed", f"{label} sidecar checksum mismatch: {ref}")
    return raw


def _infer_attr_array(values: Any) -> tuple[pa.Array, str]:
    """Convert an attribute column (pd.Series, ndarray, or list) to a deterministic typed Arrow array + semantic tag."""
    if isinstance(values, pd.Series):
        n = len(values)
        if n == 0:
            return pa.array([], type=pa.null()), "null"
        if pd.api.types.is_bool_dtype(values):
            return pa.array(values, type=pa.bool_(), from_pandas=True), "bool"
        if pd.api.types.is_numeric_dtype(values):
            arr = values.to_numpy(dtype=np.float64, copy=True)
            arr[~np.isfinite(arr)] = np.nan
            if np.isnan(arr).all():
                return pa.nulls(n, type=pa.null()), "null"
            return pa.array(arr, type=pa.float64(), from_pandas=True), "float"
        non_null_s = values.dropna()
        if len(non_null_s) == 0:
            return pa.nulls(n, type=pa.null()), "null"
        first = non_null_s.iloc[0]
        if isinstance(first, (bool, np.bool_)):
            try:
                return pa.array(values, type=pa.bool_(), from_pandas=True), "bool"
            except (pa.ArrowInvalid, pa.ArrowTypeError):
                pass
        elif isinstance(first, str):
            try:
                return pa.array(values, type=pa.string(), from_pandas=True), "str"
            except (pa.ArrowInvalid, pa.ArrowTypeError):
                pass
        values = values.tolist()

    non_null = [v for v in values if v is not None and not (isinstance(v, float) and np.isnan(v))]
    if not non_null:
        return pa.nulls(len(values), type=pa.null()), "null"
    if all(isinstance(v, (bool, np.bool_)) for v in non_null):
        cleaned = [None if v is None or (isinstance(v, float) and np.isnan(v)) else bool(v) for v in values]
        return pa.array(cleaned, type=pa.bool_()), "bool"
    if all(isinstance(v, (int, float, np.number)) and not isinstance(v, (bool, np.bool_)) for v in non_null):
        cleaned = [
            None
            if v is None or (isinstance(v, (float, np.floating)) and not np.isfinite(float(v)))
            else float(v)
            for v in values
        ]
        return pa.array(cleaned, type=pa.float64()), "float"
    if all(isinstance(v, str) for v in non_null):
        cleaned = [None if v is None or (isinstance(v, float) and np.isnan(v)) else str(v) for v in values]
        return pa.array(cleaned, type=pa.string()), "str"
    # Mixed/complex fallback: JSON per element
    cleaned = [None if v is None or (isinstance(v, float) and np.isnan(v)) else canonical(v) for v in values]
    return pa.array(cleaned, type=pa.string()), "json"


def _to_nullable_string_array(values: Any, *, dictionary: bool = True) -> pa.Array:
    """Deterministically convert a nullable string/JSON column to Arrow string or dictionary-encoded string.

    Uses zero-flat-copy `pa.DictionaryArray` directly for `pd.Categorical` inputs and large repeated
    string columns (e.g. per-field `__av__*` metadata and `reasons_json`), preventing multi-GB flat
    `pa.string()` buffer explosion while preserving bit-exact values and Parquet round-trip parity.
    """
    cat = None
    if isinstance(values, pd.Categorical):
        cat = values
    elif isinstance(values, pd.Series) and isinstance(values.dtype, pd.CategoricalDtype):
        cat = values.array
    if cat is not None:
        codes = np.asarray(cat.codes, dtype=np.int32)
        cats = [c if isinstance(c, str) else canonical(c) for c in cat.categories.tolist()]
        indices = pa.array(codes, mask=(codes < 0), type=pa.int32())
        dict_vals = pa.array(cats, type=pa.string())
        if dictionary:
            return pa.DictionaryArray.from_arrays(indices, dict_vals)
        return pa.DictionaryArray.from_arrays(indices, dict_vals).cast(pa.string())

    if dictionary:
        raw_list = values.tolist() if hasattr(values, "tolist") else list(values)
        n = len(raw_list)
        if n == 0:
            return pa.DictionaryArray.from_arrays(pa.array([], type=pa.int32()), pa.array([], type=pa.string()))
        if n >= 4_096:
            codes_arr = np.full(n, -1, dtype=np.int32)
            id_to_code: dict[int, int] = {}
            str_to_code: dict[str, int] = {}
            cats: list[str] = []
            for i, v in enumerate(raw_list):
                if v is None or (isinstance(v, (float, np.floating)) and not np.isfinite(float(v))):
                    continue
                if isinstance(v, str):
                    oid = id(v)
                    c = id_to_code.get(oid)
                    if c is None:
                        c = str_to_code.get(v)
                        if c is None:
                            c = len(cats)
                            cats.append(v)
                            str_to_code[v] = c
                        id_to_code[oid] = c
                    codes_arr[i] = c
                else:
                    sv = canonical(v)
                    c = str_to_code.get(sv)
                    if c is None:
                        c = len(cats)
                        cats.append(sv)
                        str_to_code[sv] = c
                    codes_arr[i] = c
            indices = pa.array(codes_arr, mask=(codes_arr < 0), type=pa.int32())
            dict_vals = pa.array(cats, type=pa.string())
            return pa.DictionaryArray.from_arrays(indices, dict_vals)

    try:
        return pa.array(values, type=pa.string(), from_pandas=True)
    except (pa.ArrowInvalid, pa.ArrowTypeError):
        raw_list = values.tolist() if hasattr(values, "tolist") else list(values)
        cleaned = [
            None
            if (v is None or (isinstance(v, (float, np.floating)) and not np.isfinite(float(v))))
            else (v if isinstance(v, str) else canonical(v))
            for v in raw_list
        ]
        return pa.array(cleaned, type=pa.string())


def write_panel_sidecar(
    *,
    dates: list[str],
    instruments: list[str],
    eligible: np.ndarray,
    signals: np.ndarray,
    labels: np.ndarray,
    label_ends: list[str | None],
    label_mature: np.ndarray,
    exclusion_reasons_json: list[str],
    attribute_versions_json: list[str] | None = None,
    attr_version_columns: dict[str, Any] | None = None,
    attr_columns: dict[str, Any],
    prebuilt_attrs: dict[str, tuple[pa.Array, str]] | None = None,
    feature_names: list[str],
    feat_mat: np.ndarray,
    raw_feature_names: list[str],
    raw_feat_mat: np.ndarray,
    panels_dir: Path,
) -> dict[str, Any]:
    """Persist a factor panel as a deterministic content-addressed Parquet sidecar."""
    n = len(dates)
    cols: dict[str, pa.Array] = {
        "date": _to_nullable_string_array(dates, dictionary=True),
        "instrument": _to_nullable_string_array(instruments, dictionary=True),
        "eligible": pa.array(np.asarray(eligible, dtype=bool), type=pa.bool_()),
        "signal": pa.array(np.asarray(signals, dtype=np.float64), type=pa.float64()),
        "label": pa.array(np.asarray(labels, dtype=np.float64), type=pa.float64()),
        "label_end": _to_nullable_string_array(label_ends, dictionary=True),
        "label_mature": pa.array(np.asarray(label_mature, dtype=bool), type=pa.bool_()),
        "exclusion_reasons_json": _to_nullable_string_array(exclusion_reasons_json, dictionary=True),
    }
    attr_ver_map: dict[str, str] = {}
    if attr_version_columns is not None:
        # Columnar per-field dictionary-encoded attribute_versions (never flattens repeated JSON blobs into pa.string!)
        for idx, field_name in enumerate(sorted(attr_version_columns)):
            cname = f"av_{idx}"
            cols[cname] = _to_nullable_string_array(attr_version_columns[field_name], dictionary=True)
            attr_ver_map[cname] = field_name
    elif attribute_versions_json is not None:
        cols["attribute_versions_json"] = _to_nullable_string_array(attribute_versions_json, dictionary=True)
    feat_map: dict[str, str] = {}
    for idx, name in enumerate(feature_names):
        cname = f"f_{idx}"
        arr = np.asarray(feat_mat[:, idx], dtype=np.float64)
        arr = np.where(np.isfinite(arr), arr, np.nan)
        cols[cname] = pa.array(arr, type=pa.float64())
        feat_map[cname] = name
    raw_feat_map: dict[str, str] = {}
    for idx, name in enumerate(raw_feature_names):
        cname = f"rf_{idx}"
        arr = np.asarray(raw_feat_mat[:, idx], dtype=np.float64)
        arr = np.where(np.isfinite(arr), arr, np.nan)
        cols[cname] = pa.array(arr, type=pa.float64())
        raw_feat_map[cname] = name
    attr_map: dict[str, str] = {}
    attr_types: dict[str, str] = {}
    all_attr_names = sorted(prebuilt_attrs.keys() if prebuilt_attrs is not None else attr_columns.keys())
    for idx, name in enumerate(all_attr_names):
        cname = f"a_{idx}"
        if prebuilt_attrs is not None:
            pa_arr, kind = prebuilt_attrs[name]
        else:
            pa_arr, kind = _infer_attr_array(attr_columns[name])
        cols[cname] = pa_arr
        attr_map[cname] = name
        attr_types[name] = kind

    schema_info = {
        "version": "parquet_v1",
        "feature_cols": feat_map,
        "raw_feature_cols": raw_feat_map,
        "attr_cols": attr_map,
        "attr_ver_cols": attr_ver_map,
        "attr_types": attr_types,
    }
    table = pa.table(cols)
    meta = dict(table.schema.metadata or {})
    meta[b"raqs_panel_schema"] = canonical(schema_info).encode("utf-8")
    table = table.replace_schema_metadata(meta)

    ref, sha = _atomic_write_verified_parquet(table, panels_dir)
    return {
        "panel_ref": ref,
        "panel_sha256": sha,
        "panel_rows": int(n),
        "panel_format": "parquet_v1",
    }


def _read_panel_table(
    factors: dict[str, Any],
    *,
    store=None,
    data_root: Path | None = None,
    artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
    columns: list[str] | None = None,
) -> tuple[pa.Table, dict[str, Any]]:
    raw = _read_verified_sidecar_bytes(
        factors.get("panel_ref"),
        factors.get("panel_sha256"),
        store=store,
        data_root=data_root,
        artifact_id=artifact_id,
        task_id=task_id,
        acceptance=acceptance,
        label="panel",
    )
    try:
        pf = pq.ParquetFile(pa.BufferReader(raw))
        schema = pf.schema_arrow
        raw_meta = (schema.metadata or {}).get(b"raqs_panel_schema")
        if not raw_meta:
            raise Refusal("artifact_changed", "Panel sidecar missing schema metadata")
        schema_info = json.loads(raw_meta.decode("utf-8"))
        if columns is None:
            dict_cols = [c for c in schema.names if c.startswith("av_") or c in ("date", "instrument", "label_end", "exclusion_reasons_json", "attribute_versions_json")]
            table = pf.read(use_threads=True) if not dict_cols else pq.read_table(pa.BufferReader(raw), read_dictionary=dict_cols)
        else:
            available = set(schema.names)
            selected = [c for c in columns if c in available]
            dict_cols = [c for c in selected if c.startswith("av_") or c in ("date", "instrument", "label_end", "exclusion_reasons_json", "attribute_versions_json")]
            table = pq.read_table(pa.BufferReader(raw), columns=selected, read_dictionary=dict_cols) if dict_cols else pf.read(columns=selected)
    except Refusal:
        raise
    except Exception as exc:
        raise Refusal("artifact_changed", f"Corrupt panel sidecar Parquet: {exc}") from exc

    expected_rows = factors.get("panel_rows")
    if expected_rows is not None and table.num_rows != int(expected_rows):
        raise Refusal(
            "artifact_changed",
            f"Panel sidecar row count mismatch: expected {expected_rows}, got {table.num_rows}",
        )
    return table, schema_info


def load_panel_frame(
    factors: dict[str, Any],
    store=None,
    *,
    artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
    columns: list[str] | None = None,
    include_features: bool = False,
    include_raw_features: bool = False,
    include_attributes: bool = False,
    data_root: Path | None = None,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Load a factor panel as a columnar DataFrame (supports both Parquet sidecar and legacy inline JSON).

    Enforces `store._readable()` BEFORE any filesystem access whenever `artifact_id` is supplied.
    Returns `(df, meta)` where `meta` maps logical names to DataFrame column names:
    `{"features": {expr: col}, "raw_features": {expr: col}, "attributes": {field: col}}`.
    """
    if not isinstance(factors, dict):
        if artifact_id is not None:
            if store is None:
                raise Refusal("artifact_changed", "Authorized store handle required")
            store._readable(artifact_id, task_id, acceptance)
        return pd.DataFrame(), {"features": {}, "raw_features": {}, "attributes": {}}

    has_sidecar = "panel_ref" in factors or "panel_sha256" in factors
    if has_sidecar:
        # First inspect schema metadata via verified bytes (also enforces _readable FIRST!)
        raw = _read_verified_sidecar_bytes(
            factors.get("panel_ref"),
            factors.get("panel_sha256"),
            store=store,
            data_root=data_root,
            artifact_id=artifact_id,
            task_id=task_id,
            acceptance=acceptance,
            label="panel",
        )
        try:
            pf = pq.ParquetFile(pa.BufferReader(raw))
            raw_meta = (pf.schema_arrow.metadata or {}).get(b"raqs_panel_schema")
            if not raw_meta:
                raise Refusal("artifact_changed", "Panel sidecar missing schema metadata")
            schema_info = json.loads(raw_meta.decode("utf-8"))
            req_cols: list[str] | None = None
            if columns is not None or include_features or include_raw_features or include_attributes:
                base = list(columns) if columns is not None else ["date", "instrument", "eligible", "signal", "label", "label_end", "label_mature"]
                if include_features:
                    base.extend(schema_info.get("feature_cols", {}).keys())
                if include_raw_features:
                    base.extend(schema_info.get("raw_feature_cols", {}).keys())
                if include_attributes:
                    base.extend(schema_info.get("attr_cols", {}).keys())
                seen: set[str] = set()
                available = set(pf.schema_arrow.names)
                req_cols = [c for c in base if c in available and not (c in seen or seen.add(c))]
            dict_cols = [c for c in (req_cols if req_cols is not None else pf.schema_arrow.names) if c.startswith("av_") or c in ("exclusion_reasons_json", "attribute_versions_json")]
            if dict_cols:
                table = pq.read_table(pa.BufferReader(raw), columns=req_cols, read_dictionary=dict_cols)
            else:
                table = pf.read(columns=req_cols) if req_cols is not None else pf.read()
        except Refusal:
            raise
        except Exception as exc:
            raise Refusal("artifact_changed", f"Corrupt panel sidecar Parquet: {exc}") from exc

        expected_rows = factors.get("panel_rows")
        if expected_rows is not None and table.num_rows != int(expected_rows):
            raise Refusal(
                "artifact_changed",
                f"Panel sidecar row count mismatch: expected {expected_rows}, got {table.num_rows}",
            )
        df = table.to_pandas()
        meta = {
            "features": {expr: col for col, expr in schema_info.get("feature_cols", {}).items() if col in df.columns},
            "raw_features": {expr: col for col, expr in schema_info.get("raw_feature_cols", {}).items() if col in df.columns},
            "attributes": {field: col for col, field in schema_info.get("attr_cols", {}).items() if col in df.columns},
            "attr_types": dict(schema_info.get("attr_types", {})),
        }
        return df, meta

    # Legacy inline JSON panel path: still enforce _readable if artifact_id is provided!
    if artifact_id is not None:
        if store is None:
            raise Refusal("artifact_changed", "Authorized store handle required")
        store._readable(artifact_id, task_id, acceptance)

    panel = factors.get("panel")
    if not isinstance(panel, list) or not panel:
        return pd.DataFrame(), {"features": {}, "raw_features": {}, "attributes": {}, "attr_types": {}}

    want_base = set(columns) if columns is not None else {"date", "instrument", "eligible", "signal", "label", "label_end", "label_mature"}
    data: dict[str, list[Any]] = {}
    if "date" in want_base:
        data["date"] = [r.get("date") for r in panel]
    if "instrument" in want_base:
        data["instrument"] = [r.get("instrument") for r in panel]
    if "eligible" in want_base:
        data["eligible"] = [bool(r.get("eligible", False)) for r in panel]
    if "signal" in want_base:
        data["signal"] = [np.nan if r.get("signal") is None else float(r["signal"]) for r in panel]
    if "label" in want_base:
        data["label"] = [np.nan if r.get("label") is None else float(r["label"]) for r in panel]
    if "label_end" in want_base:
        data["label_end"] = [r.get("label_end") for r in panel]
    if "label_mature" in want_base:
        data["label_mature"] = [r.get("label_mature", True) for r in panel]

    feat_map: dict[str, str] = {}
    if include_features:
        fnames = sorted({k for r in panel for k in (r.get("features") or {})})
        for idx, name in enumerate(fnames):
            cname = f"f_{idx}"
            data[cname] = [
                np.nan if (r.get("features") or {}).get(name) is None else float(r["features"][name])
                for r in panel
            ]
            feat_map[name] = cname

    raw_feat_map: dict[str, str] = {}
    if include_raw_features:
        rfnames = sorted({k for r in panel for k in (r.get("raw_features") or {})})
        for idx, name in enumerate(rfnames):
            cname = f"rf_{idx}"
            data[cname] = [
                np.nan if (r.get("raw_features") or {}).get(name) is None else float(r["raw_features"][name])
                for r in panel
            ]
            raw_feat_map[name] = cname

    attr_map: dict[str, str] = {}
    if include_attributes:
        anames = sorted({k for r in panel for k in (r.get("attributes") or {})})
        for idx, name in enumerate(anames):
            cname = f"a_{idx}"
            data[cname] = [(r.get("attributes") or {}).get(name) for r in panel]
            attr_map[name] = cname

    return pd.DataFrame(data), {
        "features": feat_map,
        "raw_features": raw_feat_map,
        "attributes": attr_map,
        "attr_types": {},
    }


def load_panel(
    factors: dict[str, Any],
    store=None,
    *,
    artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
    data_root: Path | None = None,
) -> list[dict[str, Any]]:
    """Authoritative full-row loader for factor panels (inline or verified Parquet sidecar).

    Always enforces `store._readable()` BEFORE touching disk when `artifact_id` is passed.
    NEVER silently returns `[]` on missing or tampered sidecars.
    """
    if not isinstance(factors, dict):
        if artifact_id is not None:
            if store is None:
                raise Refusal("artifact_changed", "Authorized store handle required")
            store._readable(artifact_id, task_id, acceptance)
        return []

    has_sidecar = "panel_ref" in factors or "panel_sha256" in factors
    if not has_sidecar:
        if artifact_id is not None:
            if store is None:
                raise Refusal("artifact_changed", "Authorized store handle required")
            store._readable(artifact_id, task_id, acceptance)
        panel = factors.get("panel")
        return list(panel) if isinstance(panel, list) else []

    table, schema_info = _read_panel_table(
        factors,
        store=store,
        data_root=data_root,
        artifact_id=artifact_id,
        task_id=task_id,
        acceptance=acceptance,
    )
    n = table.num_rows
    if n == 0:
        return []
    pycols = {name: table.column(name).to_pylist() for name in table.column_names}
    dates = pycols["date"]
    insts = pycols["instrument"]
    eligs = pycols["eligible"]
    sigs = pycols["signal"]
    lbls = pycols["label"]
    lends = pycols["label_end"]
    lmats = pycols["label_mature"]
    excl_raw = pycols.get("exclusion_reasons_json") or ["[]"] * n
    aver_raw = pycols.get("attribute_versions_json")
    attr_ver_cols = list((schema_info.get("attr_ver_cols") or {}).items())

    feat_cols = list(schema_info.get("feature_cols", {}).items())
    raw_feat_cols = list(schema_info.get("raw_feature_cols", {}).items())
    attr_cols = list(schema_info.get("attr_cols", {}).items())
    attr_types = schema_info.get("attr_types", {})

    # Memoize repeated JSON blobs (exclusion_reasons and per-field attribute_versions repeat heavily across rows)
    excl_cache: dict[str, list[str]] = {}
    aver_cache: dict[str, dict[str, Any]] = {}
    av_entry_cache: dict[str, dict[str, Any]] = {}

    def _clean_float(val: Any) -> float | None:
        if val is None:
            return None
        f = float(val)
        return f if np.isfinite(f) else None

    rows: list[dict[str, Any]] = []
    for i in range(n):
        ej = excl_raw[i] or "[]"
        reasons = excl_cache.get(ej)
        if reasons is None:
            reasons = json.loads(ej)
            excl_cache[ej] = reasons

        if attr_ver_cols:
            attr_vers = {}
            for cname, field in attr_ver_cols:
                raw_entry = pycols[cname][i]
                if raw_entry is not None:
                    parsed_e = av_entry_cache.get(raw_entry)
                    if parsed_e is None:
                        parsed_e = json.loads(raw_entry)
                        av_entry_cache[raw_entry] = parsed_e
                    attr_vers[field] = parsed_e
        else:
            aj = (aver_raw[i] if aver_raw is not None else None) or "{}"
            cached_av = aver_cache.get(aj)
            if cached_av is None:
                cached_av = json.loads(aj)
                aver_cache[aj] = cached_av
            attr_vers = dict(cached_av)

        attrs: dict[str, Any] = {}
        for cname, field in attr_cols:
            if field not in attr_vers:
                continue
            val = pycols[cname][i]
            if val is None:
                attrs[field] = None
            elif attr_types.get(field) == "json":
                attrs[field] = json.loads(val)
            elif isinstance(val, float) and not np.isfinite(val):
                attrs[field] = None
            else:
                attrs[field] = val

        rows.append(
            {
                "date": dates[i],
                "instrument": insts[i],
                "eligible": bool(eligs[i]),
                "attribute_versions": dict(attr_vers),
                "attributes": attrs,
                "exclusion_reasons": list(reasons),
                "features": {expr: _clean_float(pycols[cname][i]) for cname, expr in feat_cols},
                "signal": _clean_float(sigs[i]),
                "raw_features": {expr: _clean_float(pycols[cname][i]) for cname, expr in raw_feat_cols},
                "label": _clean_float(lbls[i]),
                "label_end": lends[i],
                "label_mature": bool(lmats[i]),
            }
        )
    return rows


def write_execution_universe_sidecar(
    snapshots: list[dict[str, Any]],
    panels_dir: Path,
) -> dict[str, Any]:
    """Persist large execution_universe daily snapshots to a deterministic content-addressed Parquet sidecar."""
    dates: list[str] = []
    insts: list[str] = []
    eligs: list[bool] = []
    reasons_json: list[str] = []
    reason_cache: dict[tuple[str, ...], str] = {}
    date_meta: list[dict[str, str]] = []

    for snap in snapshots:
        day = str(snap["date"])
        date_meta.append({"date": day, "information_boundary": str(snap["information_boundary"])})
        for code in snap.get("eligible") or ():
            dates.append(day)
            insts.append(code)
            eligs.append(True)
            reasons_json.append("[]")
        excluded = snap.get("excluded") or {}
        for code in sorted(excluded):
            rlist = excluded[code] or []
            rkey = tuple(rlist)
            rj = reason_cache.get(rkey)
            if rj is None:
                rj = canonical(list(rlist))
                reason_cache[rkey] = rj
            dates.append(day)
            insts.append(code)
            eligs.append(False)
            reasons_json.append(rj)

    table = pa.table(
        {
            "date": _to_nullable_string_array(dates, dictionary=True),
            "instrument": _to_nullable_string_array(insts, dictionary=True),
            "eligible": pa.array(eligs, type=pa.bool_()),
            "reasons_json": _to_nullable_string_array(reasons_json, dictionary=True),
        }
    )
    meta = dict(table.schema.metadata or {})
    meta[b"raqs_execution_universe_dates"] = canonical(date_meta).encode("utf-8")
    table = table.replace_schema_metadata(meta)
    ref, sha = _atomic_write_verified_parquet(table, panels_dir)
    return {
        "execution_universe_ref": ref,
        "execution_universe_sha256": sha,
        "execution_universe_rows": int(len(dates)),
        "execution_universe_dates": date_meta,
    }


def load_execution_universe(
    result: dict[str, Any],
    *,
    store=None,
    data_root: Path | None = None,
    artifact_id: str | None = None,
    task_id: str | None = None,
    acceptance: bool = False,
) -> list[dict[str, Any]] | None:
    """Load `execution_universe` snapshots from inline JSON or fail-closed verified Parquet sidecar."""
    if "execution_universe" in result:
        if artifact_id is not None:
            if store is None:
                raise Refusal("artifact_changed", "Authorized store handle required")
            store._readable(artifact_id, task_id, acceptance)
        return result["execution_universe"]
    if "execution_universe_ref" not in result and "execution_universe_sha256" not in result:
        return None
    raw = _read_verified_sidecar_bytes(
        result.get("execution_universe_ref"),
        result.get("execution_universe_sha256"),
        store=store,
        data_root=data_root,
        artifact_id=artifact_id,
        task_id=task_id,
        acceptance=acceptance,
        label="execution_universe",
    )
    try:
        pf = pq.ParquetFile(pa.BufferReader(raw))
        raw_meta = (pf.schema_arrow.metadata or {}).get(b"raqs_execution_universe_dates")
        if not raw_meta:
            raise Refusal("artifact_changed", "execution_universe sidecar missing dates metadata")
        date_meta = json.loads(raw_meta.decode("utf-8"))
        table = pf.read()
    except Refusal:
        raise
    except Exception as exc:
        raise Refusal("artifact_changed", f"Corrupt execution_universe sidecar: {exc}") from exc

    expected_rows = result.get("execution_universe_rows")
    if expected_rows is not None and table.num_rows != int(expected_rows):
        raise Refusal("artifact_changed", "execution_universe sidecar row count mismatch")

    by_day: dict[str, dict[str, Any]] = {
        item["date"]: {
            "date": item["date"],
            "information_boundary": item["information_boundary"],
            "eligible": [],
            "excluded": {},
        }
        for item in date_meta
    }
    reason_cache: dict[str, list[str]] = {}
    dates = table.column("date").to_pylist()
    insts = table.column("instrument").to_pylist()
    eligs = table.column("eligible").to_pylist()
    rjs = table.column("reasons_json").to_pylist()
    for day, inst, elig, rj in zip(dates, insts, eligs, rjs):
        snap = by_day.get(day)
        if snap is None:
            continue
        if elig:
            snap["eligible"].append(inst)
        else:
            parsed = reason_cache.get(rj)
            if parsed is None:
                parsed = json.loads(rj)
                reason_cache[rj] = parsed
            snap["excluded"][inst] = list(parsed)
    return [by_day[item["date"]] for item in date_meta]


def hydrate_artifact_sidecars(
    result: dict[str, Any],
    store,
    *,
    artifact_id: str,
    section: str = "overview",
    task_id: str | None = None,
    acceptance: bool = False,
) -> dict[str, Any]:
    """Hydrate offloaded Parquet sidecars (`factors.panel`, root `panel` for `factor_projection`, and
    `execution_universe`) on demand for exact root names or nested RFC6901 sub-pointers."""
    if not isinstance(result, dict):
        return result
    sec_norm = str(section or "").strip()
    if sec_norm in {"panel", "/panel"} or sec_norm.startswith("/panel/"):
        if ("panel_ref" in result or "panel_sha256" in result) and not result.get("panel"):
            panel_rows = load_panel(
                result,
                store,
                artifact_id=artifact_id,
                task_id=task_id,
                acceptance=acceptance,
            )
            result = {**result, "panel": panel_rows}
    if sec_norm in {"factors", "/factors", "panel", "/factors/panel"} or sec_norm.startswith("/factors/panel/"):
        factors = result.get("factors")
        if isinstance(factors, dict) and ("panel_ref" in factors or "panel_sha256" in factors) and not factors.get("panel"):
            panel_rows = load_panel(
                factors,
                store,
                artifact_id=artifact_id,
                task_id=task_id,
                acceptance=acceptance,
            )
            result = {**result, "factors": {**factors, "panel": panel_rows}}
    if sec_norm in {"execution_universe", "/execution_universe"} or sec_norm.startswith("/execution_universe/"):
        if ("execution_universe_ref" in result or "execution_universe_sha256" in result) and not result.get("execution_universe"):
            eu_rows = load_execution_universe(
                result,
                store=store,
                artifact_id=artifact_id,
                task_id=task_id,
                acceptance=acceptance,
            )
            result = {**result, "execution_universe": eu_rows}
    return result
