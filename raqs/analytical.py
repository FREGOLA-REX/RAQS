"""L0 Read-Only Analytical Query Engine (in-process DuckDB + Study ScopeFilter, roadmap §3.6).

Provides fast columnar SQL aggregations, window functions, quantiles, and joins over:
  1. Authorized versioned market/factor datasets (`bars`, optional bitemporal `attributes`)
  2. Authorized backtest / factor-analysis result tables (`account`, `trades`, `fills`, `lot_matches`,
     `holdings`, `execution_orders`, `drawdowns`, `periods`, `factor_daily`, etc.)

Security & isolation invariants (enforced before SQL ever parses or runs):
  - Ephemeral in-memory DuckDB connection per query; `enable_external_access=false` + `lock_configuration=true`.
  - Strict single-statement read-only SQL allowlist (`SELECT` / `WITH` only; zero DDL/DML/PRAGMA/SET/ATTACH/file scans).
  - Study `ScopeFilter` runs BEFORE data enters DuckDB:
      * Study may ONLY read its own frozen dataset (`ctx.request.dataset`) and its own `search` artifacts.
      * Every `bars` row with `date > search_end` (the entire `accept` holdout window) or late `available_at`
        is physically stripped before registration.
      * Every `attributes` row with `effective_at` or `available_at` past the `search_end` cutoff is physically stripped.
      * `accept` holdout artifacts and other studies' `search` artifacts are refused via `store.artifact(..., acceptance=False)`.
      * Learning studies are refused from reading raw market price rows.
"""

from __future__ import annotations

import datetime as dt
import decimal
import hashlib
import json
import math
import re
import threading
import time
from typing import Any

import duckdb
import numpy as np
import pandas as pd

from raqs.contracts import Refusal

DEFAULT_ROW_LIMIT = 100
MAX_ROW_LIMIT = 500
DEFAULT_TIMEOUT_S = 10.0
MAX_TIMEOUT_S = 20.0
MAX_SQL_CHARS = 8_000
MAX_JSON_CELL_CHARS = 4_000

_FORBIDDEN_SQL_TOKENS = frozenset(
    {
        "attach",
        "detach",
        "copy",
        "create",
        "drop",
        "alter",
        "insert",
        "update",
        "delete",
        "merge",
        "truncate",
        "grant",
        "revoke",
        "pragma",
        "set",
        "reset",
        "load",
        "install",
        "export",
        "import",
        "call",
        "execute",
        "prepare",
        "deallocate",
        "checkpoint",
        "vacuum",
        "use",
        "describe_all",
        "read_csv",
        "read_csv_auto",
        "read_parquet",
        "read_json",
        "read_json_auto",
        "read_ndjson",
        "read_text",
        "read_blob",
        "parquet_scan",
        "parquet_metadata",
        "parquet_schema",
        "sqlite_scan",
        "sqlite_attach",
        "postgres_scan",
        "mysql_scan",
        "glob",
        "http_get",
        "duckdb_settings",
        "duckdb_secrets",
        "duckdb_extensions",
        "duckdb_databases",
        "duckdb_files",
        "current_setting",
        "getenv",
    }
)

_IDENT_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _strip_sql_comments_and_strings(sql: str) -> tuple[str, list[str]]:
    """Return SQL with comments removed and string literals replaced by placeholders, preserving statement structure."""
    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        # Line comment -- ...
        if ch == "-" and nxt == "-":
            i += 2
            while i < n and sql[i] != "\n":
                i += 1
            out.append(" ")
            continue
        # Block comment /* ... */
        if ch == "/" and nxt == "*":
            end = sql.find("*/", i + 2)
            if end < 0:
                raise Refusal("analytical_sql_syntax", "Unterminated SQL block comment")
            i = end + 2
            out.append(" ")
            continue
        # Single-quoted string literal
        if ch == "'":
            i += 1
            while i < n:
                if sql[i] == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            else:
                raise Refusal("analytical_sql_syntax", "Unterminated SQL string literal")
            out.append(" '' ")
            continue
        # Double-quoted identifier (keep identifier text visible to scanner? No, quote prevents keyword abuse,
        # but we still scan unquoted identifiers and reject semicolons outside strings)
        if ch == '"':
            i += 1
            ident_chars: list[str] = []
            while i < n:
                if sql[i] == '"':
                    if i + 1 < n and sql[i + 1] == '"':
                        ident_chars.append('"')
                        i += 2
                        continue
                    i += 1
                    break
                ident_chars.append(sql[i])
                i += 1
            else:
                raise Refusal("analytical_sql_syntax", "Unterminated SQL quoted identifier")
            out.append(" ")
            out.append("".join(ident_chars))
            out.append(" ")
            continue
        # Dollar-quoted string $$...$$
        if ch == "$" and nxt == "$":
            end = sql.find("$$", i + 2)
            if end < 0:
                raise Refusal("analytical_sql_syntax", "Unterminated dollar-quoted SQL literal")
            i = end + 2
            out.append(" '' ")
            continue
        out.append(ch)
        i += 1
    cleaned = "".join(out).strip()
    tokens = [m.group(0).lower() for m in _IDENT_RE.finditer(cleaned)]
    return cleaned, tokens


def validate_readonly_sql(sql: str) -> str:
    """Validate that `sql` is a single read-only SELECT / WITH statement free of external-access or mutation clauses."""
    if not isinstance(sql, str):
        raise Refusal("analytical_sql_invalid", "SQL query must be a string")
    raw = sql.strip()
    if not raw:
        raise Refusal("analytical_sql_invalid", "SQL query is empty")
    if len(raw) > MAX_SQL_CHARS:
        raise Refusal("analytical_sql_invalid", f"SQL query exceeds {MAX_SQL_CHARS} characters")
    # Allow a single optional trailing semicolon only.
    stripped_no_trailing = raw[:-1].rstrip() if raw.endswith(";") else raw
    cleaned, tokens = _strip_sql_comments_and_strings(stripped_no_trailing)
    if ";" in cleaned:
        raise Refusal("analytical_sql_readonly", "Only a single read-only SELECT statement is allowed")
    if not tokens:
        raise Refusal("analytical_sql_invalid", "SQL query contains no executable tokens")
    if tokens[0] not in {"select", "with"}:
        raise Refusal("analytical_sql_readonly", f"Only SELECT or WITH queries are permitted (got {tokens[0].upper()})")
    if tokens[0] == "with" and "select" not in tokens:
        raise Refusal("analytical_sql_readonly", "WITH CTE query must contain a SELECT statement")
    for tok in tokens:
        if (
            tok in _FORBIDDEN_SQL_TOKENS
            or tok.startswith("duckdb_")
            or tok.startswith("pragma_")
            or tok.startswith("from_csv")
            or tok.startswith("sniff_")
        ):
            raise Refusal("analytical_sql_readonly", f"Disallowed SQL operation or function in read-only mode: {tok}")
    return stripped_no_trailing


def _json_safe(value: Any) -> Any:
    """Normalize DuckDB / NumPy / Pandas scalar values to strictly finite JSON-serializable values."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, (float, np.floating)):
        f = float(value)
        return f if math.isfinite(f) else None
    if isinstance(value, decimal.Decimal):
        f = float(value)
        return f if math.isfinite(f) else None
    if isinstance(value, (pd.Timestamp, dt.datetime)):
        return value.isoformat()
    if isinstance(value, dt.date):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).decode("utf-8", errors="replace")[:MAX_JSON_CELL_CHARS]
    if isinstance(value, (list, tuple, dict)):
        text = json.dumps(value, ensure_ascii=False, default=str)
        return text[:MAX_JSON_CELL_CHARS]
    return value


def _scalar_family(value: Any) -> str:
    if isinstance(value, (bool, np.bool_)):
        return "bool"
    if isinstance(value, (int, float, np.integer, np.floating, decimal.Decimal)):
        return "number"
    if isinstance(value, str):
        return "str"
    return "other"


def _is_missing_scalar(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, (float, np.floating)) and math.isnan(float(value)):
        return True
    try:
        return bool(pd.isna(value))
    except (TypeError, ValueError):
        return False


def _stringify_mixed_scalar(value: Any) -> str | None:
    if _is_missing_scalar(value):
        return None
    if isinstance(value, (bool, np.bool_)):
        return "true" if bool(value) else "false"
    if isinstance(value, np.generic):
        return str(value.item())
    return str(value)


def _sanitize_frame_for_duckdb(frame: pd.DataFrame) -> pd.DataFrame:
    """Coerce heterogeneous object columns (e.g., mixed bool + float attributes) to VARCHAR so DuckDB never fails type inference."""
    if frame.empty:
        return frame
    updates: dict[str, list[str | None]] = {}
    for col in frame.columns:
        series = frame[col]
        if series.dtype != object:
            continue
        families: set[str] = set()
        for value in series:
            if _is_missing_scalar(value):
                continue
            families.add(_scalar_family(value))
            if len(families) > 1:
                updates[col] = [_stringify_mixed_scalar(v) for v in series]
                break
    if not updates:
        return frame
    cleaned = frame.copy()
    for col, values in updates.items():
        cleaned[col] = pd.Series(values, index=cleaned.index, dtype="object")
    return cleaned


def _rows_to_frame(rows: list[dict[str, Any]]) -> pd.DataFrame:
    """Convert a list of record dicts into a DuckDB-friendly DataFrame (flattening nested dicts/lists and normalizing heterogeneous scalar columns)."""
    if not rows:
        return pd.DataFrame()
    normalized: list[dict[str, Any]] = []
    for row in rows:
        flat: dict[str, Any] = {}
        for k, v in row.items():
            if isinstance(v, (dict, list)):
                flat[k] = json.dumps(v, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            elif isinstance(v, np.generic):
                flat[k] = v.item()
            else:
                flat[k] = v
        normalized.append(flat)
    return _sanitize_frame_for_duckdb(pd.DataFrame(normalized))


def _study_cutoff(datasets, dataset_id: str, search_end: str, region: str | None = None) -> tuple[str, str]:
    """Compute the exact UTC & ISO decision-time cutoff for `search_end` under the dataset's market clock and region."""
    from raqs.universe import dataset_clock_context, decision_time, timestamp

    resolved_region, effective_clock = dataset_clock_context(datasets.metadata(dataset_id), region=region)
    moment_iso = decision_time(search_end, resolved_region, "close", effective_clock).isoformat()
    return timestamp(moment_iso), moment_iso


def _filter_bars_for_study(frame: pd.DataFrame, cutoff_utc: pd.Timestamp | str) -> pd.DataFrame:
    """Enforce availability cutoff on bars when an `available_at` column is present (fail-closed on malformed values)."""
    if frame.empty or "available_at" not in frame.columns:
        return frame
    raw = frame["available_at"]
    is_null = raw.isna()
    avail = pd.to_datetime(raw, format="ISO8601", utc=True, errors="coerce")
    bad = (~is_null) & avail.isna()
    if bad.any():
        bad_vals = raw[bad].head(3).tolist()
        raise Refusal(
            "data_availability_invalid",
            f"Malformed available_at timestamp in bars (fail-closed): {bad_vals}",
        )
    cutoff_ts = pd.Timestamp(cutoff_utc)
    if cutoff_ts.tzinfo is None:
        cutoff_ts = cutoff_ts.tz_localize("UTC")
    return frame[is_null | (avail <= cutoff_ts)].copy()


def _filter_attributes_for_study(
    records: list[dict[str, Any]],
    cutoff_utc: pd.Timestamp | str,
    *,
    visible_instruments: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Physically strip any bitemporal attribute row effective or disclosed after `search_end`,
    or belonging to instruments that have no visible bars on or before `search_end` (FD-R2-P1-06)."""
    from raqs.universe import timestamp

    cutoff_iso = cutoff_utc if isinstance(cutoff_utc, str) else timestamp(cutoff_utc.isoformat())
    kept: list[dict[str, Any]] = []
    for row in records:
        if visible_instruments is not None and str(row.get("instrument") or "") not in visible_instruments:
            continue
        eff = row.get("effective_at")
        avail = row.get("available_at")
        if eff is None or avail is None:
            continue
        if timestamp(eff) <= cutoff_iso and timestamp(avail) <= cutoff_iso:
            kept.append(row)
    return kept


def _register_dataset_views(
    tables: dict[str, pd.DataFrame],
    datasets,
    dataset_id: str,
    *,
    through: str | None,
    cutoff_utc: pd.Timestamp | None,
    adjusted: bool,
) -> dict[str, Any]:
    from raqs.expressions import FIELDS
    from raqs.universe import field_pit_status

    meta = datasets.metadata(dataset_id)
    bars = datasets.frame(dataset_id, through=through, adjusted=adjusted)
    if cutoff_utc is not None:
        bars = _filter_bars_for_study(bars, cutoff_utc)
    # Strip any non-PIT extended panel columns via single-exit `panel_extra_fields`.
    pit_panel_extras = (
        datasets.panel_extra_fields(dataset_id)
        if hasattr(datasets, "panel_extra_fields")
        else {
            col
            for col in bars.columns
            if col not in {"date", "instrument", "available_at"}
            and col not in FIELDS
            and field_pit_status(meta, col).get("pit_eligible", False)
        }
    )
    keep_cols = [
        col
        for col in bars.columns
        if col in {"date", "instrument", "available_at"} or col in FIELDS or col in pit_panel_extras
    ]
    if len(keep_cols) != len(bars.columns):
        bars = bars[keep_cols].copy()
    tables["bars"] = bars
    raw_attrs = datasets.pit_attributes(dataset_id, adjusted=adjusted)
    if raw_attrs:
        if cutoff_utc is not None:
            visible_insts = set(bars["instrument"].astype(str).unique()) if not bars.empty else set()
            scoped_attrs = _filter_attributes_for_study(
                raw_attrs, cutoff_utc, visible_instruments=visible_insts
            )
        else:
            scoped_attrs = raw_attrs
        if scoped_attrs:
            tables["attributes"] = _rows_to_frame(scoped_attrs)
    expr_fields = (
        {k: sorted(v) for k, v in datasets.expression_fields(dataset_id, through=through).items()}
        if hasattr(datasets, "expression_fields")
        else None
    )
    return {
        "dataset_id": dataset_id,
        "dataset_sha256": meta["sha256"],
        "adjusted": adjusted,
        **({"expression_fields": expr_fields} if expr_fields is not None else {}),
    }


def _register_result_views(
    tables: dict[str, pd.DataFrame],
    store,
    datasets,
    artifact_ref: str,
    *,
    study_id: str | None,
) -> dict[str, Any]:
    from raqs.capabilities.workspace import RESULT_KINDS, _as_traded, _performance
    from raqs.evidence import receipt_ref

    artifact_id = receipt_ref(store, artifact_ref, task_id=study_id)
    meta = store.artifact_meta(artifact_id)
    if study_id is not None:
        # Strict Study boundary first: NEVER reveal kind/content of accept holdout, forward-tracking receipts,
        # or another study's search artifacts (W3-RQ-LEAK-01).
        if meta.get("scope") in {"accept", "track"}:
            raise Refusal(
                "sealed_evidence",
                "Study analytical queries cannot read sealed acceptance or forward-tracking receipts",
            )
        receipt = store.artifact(artifact_id, task_id=study_id, acceptance=False)
        if isinstance(receipt, dict) and str(receipt.get("split") or "") in {"accept", "track"}:
            raise Refusal(
                "sealed_evidence",
                "Study analytical queries cannot read sealed acceptance or forward-tracking receipts",
            )
    else:
        # Workspace boundary: matches result.view (completed search runs + consumed acceptance evaluations).
        receipt = store.artifact(artifact_id, acceptance=meta["scope"] == "accept")
    if meta["kind"] not in RESULT_KINDS:
        raise Refusal("result_kind", "Analytical result queries require a backtest or factor_analysis artifact/run")

    if meta["kind"] == "backtest":
        perf = _performance(artifact_id, meta["sha256"], receipt)
        # Apply _as_traded to trades so traded_quantity / traded_entry_price match result.view verbatim.
        raw_trades = [dict(row) for row in perf.get("trades", [])]
        enriched = _as_traded(datasets, receipt, {"query": {"section": "trades"}, "value": raw_trades})["value"]
        section_map = {
            "account": perf.get("account", []),
            "trades": enriched,
            "fills": perf.get("fills", []),
            "lot_matches": perf.get("lot_matches", []),
            "holdings": perf.get("holdings", []),
            "execution_orders": perf.get("execution_orders", []),
            "drawdowns": perf.get("drawdowns", []),
            "periods": perf.get("periods", []),
        }
        for name, rows in section_map.items():
            if rows:
                tables[name] = _rows_to_frame(rows)
    else:
        factors = receipt.get("factors") or {}
        for name, key in (
            ("factor_daily", "daily"),
            ("factor_summary", "summary"),
            ("group_summary", "group_summary"),
            ("horizon_summary", "horizon_summary"),
            ("horizon_daily", "horizon_daily"),
        ):
            val = factors.get(key)
            if isinstance(val, list) and val and isinstance(val[0], dict):
                tables[name] = _rows_to_frame(val)
            elif isinstance(val, dict) and val:
                if all(isinstance(v, dict) for v in val.values()):
                    tables[name] = _rows_to_frame([{"key": k, **v} for k, v in val.items()])
                else:
                    tables[name] = _rows_to_frame([val])

    return {
        "artifact_id": artifact_id,
        "artifact_kind": meta["kind"],
        "artifact_scope": meta["scope"],
        "artifact_sha256": meta["sha256"],
        "result_dataset_id": receipt.get("dataset"),
    }


def _describe_views(conn: duckdb.DuckDBPyConnection, names: list[str]) -> list[dict[str, Any]]:
    described: list[dict[str, Any]] = []
    for name in names:
        count = int(conn.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0])
        cols = [
            {"name": str(row[0]), "type": str(row[1])}
            for row in conn.execute(f'DESCRIBE "{name}"').fetchall()
        ]
        described.append({"name": name, "rows": count, "columns": cols})
    return described


def execute_analytical_query(
    store,
    datasets,
    *,
    sql: str | None = None,
    dataset_id: str | None = None,
    artifact_id: str | None = None,
    study_id: str | None = None,
    include_dataset: bool = False,
    adjusted: bool = True,
    limit: int = DEFAULT_ROW_LIMIT,
    timeout_s: float = DEFAULT_TIMEOUT_S,
) -> dict[str, Any]:
    """Execute a sandboxed read-only DuckDB analytical query over pre-filtered authorized RAQS views.

    If `sql` is omitted or empty, returns the registered views' exact schemas (`tables`) without executing a query.
    """
    started = time.perf_counter()
    row_limit = max(1, min(int(limit), MAX_ROW_LIMIT))
    bounded_timeout = max(0.5, min(float(timeout_s), MAX_TIMEOUT_S))

    # 1. Resolve authoritative scope (Study ScopeFilter vs Workspace).
    scope_name = "workspace"
    through: str | None = None
    cutoff_utc: pd.Timestamp | None = None
    study_dataset: str | None = None

    if study_id:
        task = store.task(study_id)
        req = task.get("request") or {}
        if req.get("kind") == "learning":
            raise Refusal("sealed_evidence", "Learning studies may not query raw market tables via analytical_query")
        study_dataset = req.get("dataset")
        protocol = req.get("protocol") or {}
        search_end = protocol.get("search_end")
        if not study_dataset or not search_end:
            raise Refusal("study_scope", "Study is missing a frozen dataset or search_end boundary")
        if dataset_id and dataset_id != study_dataset:
            raise Refusal(
                "sealed_evidence",
                f"Study analytical queries may only read this study's frozen dataset ({study_dataset}), not {dataset_id}",
            )
        scope_name = "study_search"
        through = str(search_end)
        cutoff_utc, _ = _study_cutoff(datasets, study_dataset, through, protocol.get("region"))

    # 2. Validate SQL BEFORE loading/mounting heavy data when SQL is provided.
    normalized_sql: str | None = None
    if sql is not None and str(sql).strip():
        normalized_sql = validate_readonly_sql(str(sql))

    if not artifact_id and not dataset_id and not study_dataset:
        raise Refusal("analytical_target", "Specify artifact_id (backtest/factor result) or dataset_id (market snapshot)")

    # 3. Build strictly pre-filtered authorized DataFrames BEFORE creating DuckDB connection.
    tables: dict[str, pd.DataFrame] = {}
    provenance: dict[str, Any] = {}

    if artifact_id:
        provenance.update(_register_result_views(tables, store, datasets, artifact_id, study_id=study_id))
        if include_dataset:
            target_ds = study_dataset if study_id else (dataset_id or provenance.get("result_dataset_id"))
            if target_ds:
                provenance.update(
                    _register_dataset_views(
                        tables,
                        datasets,
                        target_ds,
                        through=through,
                        cutoff_utc=cutoff_utc,
                        adjusted=adjusted,
                    )
                )
    else:
        target_ds = study_dataset if study_id else dataset_id
        assert target_ds is not None
        provenance.update(
            _register_dataset_views(
                tables,
                datasets,
                target_ds,
                through=through,
                cutoff_utc=cutoff_utc,
                adjusted=adjusted,
            )
        )

    if not tables:
        raise Refusal("analytical_empty", "No queryable tabular records are present in the selected target")

    # 4. Spin up ephemeral in-memory DuckDB, register pre-filtered views, then lock down external access.
    conn = duckdb.connect(":memory:")
    try:
        table_names = sorted(tables.keys())
        for name in table_names:
            # Register pandas frame and materialize into an immutable in-memory table so locking external access
            # never interferes with Python object replacement scans.
            conn.register(f"__src_{name}", _sanitize_frame_for_duckdb(tables[name]))
            conn.execute(f'CREATE TABLE "{name}" AS SELECT * FROM "__src_{name}"')
            conn.unregister(f"__src_{name}")

        table_schemas = _describe_views(conn, table_names)

        # Lock down DuckDB engine: zero filesystem / network / extension escape, bounded RAM & threads.
        conn.execute("SET threads = 2")
        conn.execute("SET memory_limit = '512MB'")
        conn.execute("SET enable_external_access = false")
        conn.execute("SET lock_configuration = true")

        source_anchor = provenance.get("artifact_id") or provenance.get("dataset_id") or "analytical"
        if normalized_sql is None:
            return {
                "scope": scope_name,
                **({"study_id": study_id, "through": through} if study_id else {}),
                **provenance,
                "evidence_ref": f"{source_anchor}:schema",
                "tables": table_schemas,
                "readonly_enforced": True,
                "external_access_disabled": True,
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
                "note": "Schema discovery only. Pass a read-only SELECT sql query over these pre-filtered views.",
            }

        timed_out = threading.Event()

        def _interrupt() -> None:
            timed_out.set()
            try:
                conn.interrupt()
            except Exception:
                pass

        timer = threading.Timer(bounded_timeout, _interrupt)
        timer.start()
        try:
            cursor = conn.execute(normalized_sql)
            description = cursor.description or []
            fetched = cursor.fetchmany(row_limit + 1)
        except duckdb.InterruptException as error:
            raise Refusal("analytical_timeout", f"Analytical SQL exceeded {bounded_timeout:.1f}s timeout") from error
        except duckdb.Error as error:
            if timed_out.is_set():
                raise Refusal("analytical_timeout", f"Analytical SQL exceeded {bounded_timeout:.1f}s timeout") from error
            available = ", ".join(f"{t['name']}({','.join(c['name'] for c in t['columns'][:12])})" for t in table_schemas)
            raise Refusal("analytical_sql_error", f"DuckDB query failed: {error}. Available views: {available}") from error
        finally:
            timer.cancel()

        truncated = len(fetched) > row_limit
        rows_raw = fetched[:row_limit]
        col_names = [str(col[0]) for col in description]
        col_types = [str(col[1]) if len(col) > 1 and col[1] is not None else "ANY" for col in description]
        rows = [{col_names[idx]: _json_safe(row[idx]) for idx in range(len(col_names))} for row in rows_raw]
        sql_hash = hashlib.sha256(normalized_sql.encode("utf-8")).hexdigest()[:12]

        return {
            "scope": scope_name,
            **({"study_id": study_id, "through": through} if study_id else {}),
            **provenance,
            "evidence_ref": f"{source_anchor}:sql-{sql_hash}",
            "sql": normalized_sql,
            "columns": [{"name": n, "type": t} for n, t in zip(col_names, col_types)],
            "rows": rows,
            "returned_rows": len(rows),
            "truncated": truncated,
            "row_limit": row_limit,
            "readonly_enforced": True,
            "external_access_disabled": True,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
        }
    finally:
        conn.close()
