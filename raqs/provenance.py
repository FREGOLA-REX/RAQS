"""Local source/dependency snapshots. Never registered as Agent-readable artifacts."""

from __future__ import annotations

import json
import os
import sys
import uuid
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from raqs.contracts import Refusal, canonical, digest


def _files():
    package = Path(__file__).parent
    return {str(path.relative_to(package)): path.read_text() for path in sorted(package.rglob("*.py"))}


_VERSION: dict = {}


def source_version():
    """The engine's source, as one digest. The files are read again only when one's size or modification time changes,
    so a live edit is still seen and a report that asks a dozen times does not read the package a dozen times."""
    package = Path(__file__).parent
    stamp = tuple((str(path), path.stat().st_mtime_ns, path.stat().st_size) for path in sorted(package.rglob("*.py")))
    if _VERSION.get("stamp") != stamp:
        _VERSION.update(stamp=stamp, version=digest(_files()))
    return _VERSION["version"]


_PRESERVED: dict = {}
_BUNDLE_CACHE: dict = {}


def _build_source_bundle(py_stamp, proj_stamp):
    """Build (or reuse in-process cached) immutable source/dependency snapshot payload keyed by exact mtime+size stamps."""
    stamp_key = (py_stamp, proj_stamp)
    cached = _BUNDLE_CACHE.get("entry")
    if cached is not None and cached["stamp"] == stamp_key:
        return cached
    project = Path(__file__).resolve().parents[1]
    files = _files()
    packages = {}
    for name in (
        "numpy",
        "pandas",
        "pydantic",
        "pyqlib",
        "scikit-learn",
        "matplotlib",
        "pypdf",
        "mcp",
        "akshare",
        "scipy",
        "statsmodels",
        "cvxpy",
        "empyrical-reloaded",
        "joblib",
        "pytz",
        "optuna",
        "lightgbm",
        "jsonpointer",
        "backtrader",
        "rapidfuzz",
    ):
        try:
            packages[name] = version(name)
        except PackageNotFoundError:
            packages[name] = None
    body = {
        "source_version": digest(files),
        "files": files,
        "project": {
            name: (project / name).read_text()
            for name in ("pyproject.toml", "uv.lock")
            if (project / name).exists()
        },
        "python": sys.version.split()[0],
        "packages": packages,
    }
    key = digest(body)
    entry = {
        "stamp": stamp_key,
        "source_version": body["source_version"],
        "key": key,
        "canonical_text": canonical(body),
    }
    _BUNDLE_CACHE["entry"] = entry
    return entry


def preserve_source(root):
    package = Path(__file__).parent
    project = Path(__file__).resolve().parents[1]
    py_stamp = tuple((str(path), path.stat().st_mtime_ns, path.stat().st_size) for path in sorted(package.rglob("*.py")))
    proj_stamp = tuple(
        (name, (project / name).stat().st_mtime_ns, (project / name).stat().st_size)
        for name in ("pyproject.toml", "uv.lock")
        if (project / name).exists()
    )
    root_resolved = str(Path(root).resolve())
    cache_key = (root_resolved, py_stamp, proj_stamp)
    cached = _PRESERVED.get(root_resolved)
    if cached is not None and cached["stamp"] == cache_key:
        target_p = Path(cached["target"])
        if target_p.is_file() and target_p.stat().st_mtime_ns == cached["target_mtime"]:
            return dict(cached["result"])

    bundle = _build_source_bundle(py_stamp, proj_stamp)
    key = bundle["key"]
    directory = Path(root) / "code"
    directory.mkdir(exist_ok=True)
    target = directory / f"{key}.json"
    if target.exists():
        if digest(json.loads(target.read_text())) != key:
            raise Refusal("code_snapshot_changed", "Local source snapshot was changed")
    else:
        temporary = directory / f"{key}.{uuid.uuid4().hex}.tmp"
        with temporary.open("x") as stream:
            stream.write(bundle["canonical_text"])
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    res = {"source_version": bundle["source_version"], "source_bundle_sha256": key}
    _PRESERVED[root_resolved] = {
        "stamp": cache_key,
        "target": str(target),
        "target_mtime": target.stat().st_mtime_ns,
        "result": res,
    }
    return dict(res)
