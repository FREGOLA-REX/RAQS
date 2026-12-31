#!/usr/bin/env python3
"""Collection integrity & assertion/parameter non-regression verifier (TEST-SPEED-OPTIMIZATION-PLAN.md v1.2 §4 / EXP-R1-12).

Collects the full pytest item set (via `pytest --collect-only`), parses each test file's AST to count
per-item assertions and parametrized configurations, verifies `duplicate_ids == []` and
`paired_block_bootstrap_p_value` default `draws === 20_000`, and emits `collection-integrity.json`.
Optional `--compare <baseline.json>` enforces strict superset item IDs and monotonic non-decreasing
per-item assertion/parameter counts (`after >= before`).
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import inspect
import json
import subprocess
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _canonical_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _count_ast_assertions(node: ast.AST) -> int:
    count = 0
    for child in ast.walk(node):
        if isinstance(child, ast.Assert):
            count += 1
        elif isinstance(child, ast.Call):
            fn = child.func
            if isinstance(fn, ast.Attribute) and fn.attr in {"raises", "warns", "approx", "fail"}:
                count += 1
            elif isinstance(fn, ast.Name) and fn.id.startswith("assert"):
                count += 1
    return count


def _scan_file_metrics(path: Path) -> dict[str, int]:
    """Map `<Class.func>` or `<func>` -> static assertion count."""
    metrics: dict[str, int] = {}
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    except Exception:
        return metrics
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
            metrics[node.name] = _count_ast_assertions(node)
        elif isinstance(node, ast.ClassDef) and node.name.startswith("Test"):
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name.startswith("test_"):
                    metrics[f"{node.name}::{item.name}"] = _count_ast_assertions(item)
    return metrics


def collect_pytest_items(repo_root: Path, paths: list[str] | None = None) -> list[str]:
    cmd = [
        sys.executable,
        "-B",
        "-m",
        "pytest",
        "-p",
        "no:cacheprovider",
        "--collect-only",
        "-q",
        *(paths or ["tests"]),
    ]
    proc = subprocess.run(cmd, cwd=repo_root, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"pytest --collect-only failed (rc={proc.returncode}):\n{proc.stdout}\n{proc.stderr}")
    items: list[str] = []
    for raw in proc.stdout.splitlines():
        line = raw.strip()
        if not line or "::" not in line:
            continue
        if line.startswith(("=", "-", "no tests", "warning")):
            continue
        if line.split("::", 1)[0].endswith(".py"):
            items.append(line)
    return items


DEFAULT_FULL_SUITE_MIN_COLLECTED = 1070
TARGET_BASELINE_COLLECTED = 1085


def parse_junit_status_breakdown(junit_path: Path) -> dict[str, int]:
    """Parse pytest JUnit XML into Codex v1.4 `status_breakdown` counts."""
    tree = ET.parse(junit_path)
    root = tree.getroot()
    suites = [root] if root.tag == "testsuite" else list(root.findall(".//testsuite"))
    total = 0
    failed = 0
    errors = 0
    skipped = 0
    xfailed = 0
    xpassed = 0
    for suite in suites:
        for tc in suite.findall("testcase"):
            total += 1
            if tc.find("error") is not None:
                errors += 1
            elif tc.find("failure") is not None:
                failed += 1
            else:
                skip_el = tc.find("skipped")
                if skip_el is not None:
                    stype = (skip_el.attrib.get("type") or "").lower()
                    if "xfail" in stype:
                        xfailed += 1
                    else:
                        skipped += 1
    passed = max(0, total - failed - errors - skipped - xfailed - xpassed)
    return {
        "total_executed": total,
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "errors": errors,
        "xfailed": xfailed,
        "xpassed": xpassed,
    }


def build_collection_integrity(
    repo_root: Path,
    paths: list[str] | None = None,
    *,
    min_collected: int | None = None,
    candidate_fp: str | None = None,
    junit_path: Path | None = None,
) -> dict[str, Any]:
    repo_root = repo_root.resolve()
    raw_items = collect_pytest_items(repo_root, paths)
    seen: set[str] = set()
    duplicates: list[str] = []
    for item_id in raw_items:
        if item_id in seen:
            duplicates.append(item_id)
        seen.add(item_id)

    sorted_ids = sorted(raw_items)
    ids_sha256 = hashlib.sha256(_canonical_bytes(sorted_ids)).hexdigest()

    # Group parametrized / dynamic items by base node ID (strip `[...]`).
    file_ast_cache: dict[str, dict[str, int]] = {}
    base_counts: dict[str, int] = {}
    dynamic_manifest: list[str] = []
    for item_id in sorted_ids:
        if "[" in item_id:
            dynamic_manifest.append(item_id)
        base_id = item_id.split("[", 1)[0]
        base_counts[base_id] = base_counts.get(base_id, 0) + 1

    per_item_metrics: dict[str, dict[str, int]] = {}
    for base_id, param_count in sorted(base_counts.items()):
        rel_file, _, func_part = base_id.partition("::")
        if rel_file not in file_ast_cache:
            file_ast_cache[rel_file] = _scan_file_metrics(repo_root / rel_file)
        per_item_metrics[base_id] = {
            "assertion_count": int(file_ast_cache[rel_file].get(func_part, 0)),
            "parameter_count": int(param_count),
        }

    # Verify RAQS paired_block_bootstrap_p_value default draws === 20_000 (v1.2 §4 hard invariant).
    sys.path.insert(0, str(repo_root))
    from raqs.selection import paired_block_bootstrap_p_value

    sig = inspect.signature(paired_block_bootstrap_p_value)
    draws_default = sig.parameters["draws"].default
    min_draws_default = sig.parameters["min_draws"].default
    if draws_default != 20_000 or min_draws_default != 20_000:
        raise AssertionError(
            f"paired_block_bootstrap_p_value defaults draws={draws_default}, min_draws={min_draws_default} != 20000"
        )

    resolved_min = (
        int(min_collected)
        if min_collected is not None
        else (DEFAULT_FULL_SUITE_MIN_COLLECTED if not paths else 0)
    )
    status_breakdown = parse_junit_status_breakdown(junit_path) if junit_path is not None else None
    return {
        "schema_version": "collection-integrity.v1.4",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        **({"candidate_fp": str(candidate_fp)} if candidate_fp else {}),
        "total_collected": len(sorted_ids),
        "unique_collected": len(seen),
        "min_collected_threshold": resolved_min,
        "target_baseline": TARGET_BASELINE_COLLECTED,
        "duplicate_ids": sorted(set(duplicates)),
        "collected_item_ids_sha256": ids_sha256,
        "paired_block_bootstrap_draws_default": int(draws_default),
        "status_breakdown": status_breakdown,
        "dynamic_generated_count": len(dynamic_manifest),
        "dynamic_generated_manifest": dynamic_manifest,
        "per_item_metrics": per_item_metrics,
        "collected_item_ids": sorted_ids,
    }


def compare_integrity(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if after.get("duplicate_ids"):
        errors.append(f"duplicate_ids non-empty: {after['duplicate_ids']}")
    if after.get("paired_block_bootstrap_draws_default") != 20_000:
        errors.append(f"draws_default != 20000: {after.get('paired_block_bootstrap_draws_default')}")
    min_thresh = int(after.get("min_collected_threshold") or 0)
    if min_thresh > 0 and int(after.get("total_collected") or 0) < min_thresh:
        errors.append(f"total_collected ({after.get('total_collected')}) < min_collected_threshold ({min_thresh})")
    before_ids = set(before.get("collected_item_ids") or ())
    after_ids = set(after.get("collected_item_ids") or ())
    missing = sorted(before_ids - after_ids)
    if missing:
        errors.append(f"dropped {len(missing)} collected test ID(s): {missing[:10]}")
    before_metrics = before.get("per_item_metrics") or {}
    after_metrics = after.get("per_item_metrics") or {}
    for base_id, bm in before_metrics.items():
        am = after_metrics.get(base_id)
        if am is None:
            errors.append(f"missing base item in after: {base_id}")
            continue
        if int(am.get("assertion_count", 0)) < int(bm.get("assertion_count", 0)):
            errors.append(
                f"assertion_count decreased for {base_id}: {bm['assertion_count']} -> {am['assertion_count']}"
            )
        if int(am.get("parameter_count", 0)) < int(bm.get("parameter_count", 0)):
            errors.append(
                f"parameter_count decreased for {base_id}: {bm['parameter_count']} -> {am['parameter_count']}"
            )
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify pytest collection integrity and assertion non-regression.")
    parser.add_argument("--repo", default=str(Path(__file__).resolve().parents[1]))
    parser.add_argument("--out", default=None, help="Output JSON path for collection-integrity.json")
    parser.add_argument("--compare", default=None, help="Baseline collection-integrity.json to compare against")
    parser.add_argument(
        "--min-collected",
        type=int,
        default=None,
        help=f"Fail-closed minimum collected test count (defaults to {DEFAULT_FULL_SUITE_MIN_COLLECTED} on full-suite runs)",
    )
    parser.add_argument("--candidate-fp", default=None, help="Candidate fingerprint to bind into collection-integrity.json")
    parser.add_argument("--junitxml", default=None, help="Optional pytest JUnit XML path to populate status_breakdown")
    parser.add_argument("paths", nargs="*", help="Optional pytest target paths (defaults to tests)")
    args = parser.parse_args(argv)

    report = build_collection_integrity(
        Path(args.repo),
        args.paths or None,
        min_collected=args.min_collected,
        candidate_fp=args.candidate_fp,
        junit_path=Path(args.junitxml) if args.junitxml else None,
    )
    if report["duplicate_ids"]:
        sys.stderr.write(f"ERROR: duplicate test IDs found: {report['duplicate_ids']}\n")
        return 1
    if report["min_collected_threshold"] > 0 and report["total_collected"] < report["min_collected_threshold"]:
        sys.stderr.write(
            f"ERROR: total_collected ({report['total_collected']}) < min_collected_threshold "
            f"({report['min_collected_threshold']}); target_baseline={report['target_baseline']}\n"
        )
        return 1
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.compare:
        baseline = json.loads(Path(args.compare).read_text(encoding="utf-8"))
        errs = compare_integrity(baseline, report)
        if errs:
            for e in errs:
                sys.stderr.write(f"REGRESSION: {e}\n")
            return 1
    summary = {
        "total_collected": report["total_collected"],
        "min_collected_threshold": report["min_collected_threshold"],
        "target_baseline": report["target_baseline"],
        "duplicate_ids": report["duplicate_ids"],
        "collected_item_ids_sha256": report["collected_item_ids_sha256"],
        "paired_block_bootstrap_draws_default": report["paired_block_bootstrap_draws_default"],
        "status_breakdown": report["status_breakdown"],
        "dynamic_generated_count": report["dynamic_generated_count"],
    }
    sys.stdout.write(json.dumps(summary, indent=2, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
