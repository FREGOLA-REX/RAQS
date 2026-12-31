"""Backtest port: isolated Qlib worker, immutable request and persisted failure."""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import sys
from pathlib import Path

from raqs.contracts import (
    Budget,
    Candidate,
    Protocol,
    QuantilePortfolioSpec,
    Refusal,
    canonical,
    digest,
    validate_execution,
)
from raqs.expressions import FIELDS, validate
from raqs.process import compute_slot, process
from raqs.provenance import preserve_source
from raqs.universe import check_pit_requirements, numerical_fields

_DEFAULT_PROCESS = process
_ZYGOTE_HITS = 0
_COLD_FALLBACKS = 0


def zygote_counters() -> dict[str, int]:
    """Return in-process qlib_zygote dispatch and cold-fallback counters."""
    return {"zygote_hits": _ZYGOTE_HITS, "cold_fallbacks": _COLD_FALLBACKS}


def check_holdings(candidate, names: int, purpose: str = "backtest"):
    """A backtest cannot hold more names than its data has. Checked before admission, so the refusal uses no experiment
    (platform design §221: two of C03's were spent learning it from the worker), and by the worker on what it loaded."""
    if purpose == "backtest" and candidate.top_k > names:
        raise Refusal("candidate_universe", f"top_k {candidate.top_k} is more than the {names} names this data has, so no backtest can hold that many; at most {names}")


def uses_cerebro(protocol, clock) -> bool:
    """Whether the run executes on Cerebro: when asked, and wherever the Qlib adapter has no such clock, price,
    or time-in-force contract. An explicit Qlib choice that cannot carry the contract is refused, before admission as in the worker."""
    needed = (
        clock.timeframe != "day"
        or protocol.execution.price != "next_open"
        or protocol.execution.price_slippage_bps > 0
        or protocol.execution.time_in_force != "ioc"
    )
    if protocol.execution.engine == "qlib" and needed:
        raise Refusal("engine_capability", "Selected Qlib execution adapter does not implement this clock/price/time_in_force contract; explicitly select auto or Cerebro")
    return protocol.execution.engine == "cerebro" or needed


def check_expressions(
    datasets,
    dataset,
    candidate,
    *,
    numerical: set[str] | None = None,
    through: str | None = None,
    region: str | None = None,
    clock: dict | None = None,
):
    """Static checks of a candidate's expressions against the dataset's single-exit PIT expression fields."""
    if numerical is None:
        if hasattr(datasets, "expression_fields"):
            resolved = datasets.expression_fields(
                dataset, through=through, region=region, clock=clock
            )
            allowed_fields = set(resolved["all"])
        elif hasattr(datasets, "numerical_attribute_fields"):
            allowed_fields = FIELDS | datasets.numerical_attribute_fields(
                dataset, through=through, region=region, clock=clock
            )
        else:
            allowed_fields = FIELDS | numerical_fields(datasets.pit_attributes(dataset))
    else:
        allowed_fields = FIELDS | set(numerical)
        if hasattr(datasets, "panel_extra_fields"):
            allowed_fields |= datasets.panel_extra_fields(dataset)
    exprs = [candidate.expression, *candidate.extra_features]
    if getattr(candidate, "rebalance", None) is not None and getattr(candidate.rebalance, "condition", None):
        exprs.append(candidate.rebalance.condition)
    for expression in exprs:
        validate(expression, allowed_fields)


log = logging.getLogger(__name__)

BREACH_PREVIEW = 20


def _splice_canonical_result(
    raw_bytes: bytes,
    layout_path: Path,
    result: dict,
    mutated_keys: set[str],
) -> bytes | None:
    """Splice newly added/updated top-level keys into pre-canonicalized result.json bytes without
    re-serializing multi-megabyte unchanged fields. Returns None to fall back to full canonical()
    if the layout index is missing or fails exact prefix verification."""
    if not mutated_keys:
        return raw_bytes
    if not layout_path.is_file():
        return None
    try:
        layout = json.loads(layout_path.read_text(encoding="utf-8"))
        if not isinstance(layout, dict):
            return None
        parts: list[bytes] = [b"{"]
        for idx, key in enumerate(sorted(result.keys())):
            if idx:
                parts.append(b",")
            if key in mutated_keys or key not in layout:
                parts.append(f"{canonical(key)}:{canonical(result[key])}".encode("utf-8"))
            else:
                span = layout[key]
                if (
                    not isinstance(span, list)
                    or len(span) != 2
                    or not isinstance(span[0], int)
                    or not isinstance(span[1], int)
                    or span[0] < 0
                    or span[1] > len(raw_bytes)
                    or span[0] >= span[1]
                ):
                    return None
                chunk = raw_bytes[span[0]:span[1]]
                expected_prefix = (canonical(key) + ":").encode("utf-8")
                if not chunk.startswith(expected_prefix):
                    return None
                parts.append(chunk)
        parts.append(b"}")
        return b"".join(parts)
    except Exception:
        return None


def measured_identity(result: dict) -> str:
    """The numbers a run measured: its result apart from the versions it ran under, chart file path (bytes are
    `chart_sha256`), non-deterministic runtime `telemetry`, and internal reconciliation metadata."""
    return digest(
        {
            key: value
            for key, value in result.items()
            if key not in ("versions", "chart", "telemetry", "internal_reconciliation")
        }
    )


def _result_per_session_sharpe(result: dict, protocol: Protocol) -> float | None:
    """Per-session excess Sharpe summary aligned with `selection.deflated_sharpe` for `trial_ledger`."""
    daily = result.get("daily")
    if not daily or len(daily) < 4:
        return None
    import numpy as np

    previous = float(protocol.initial_cash)
    returns = []
    for row in daily:
        acct = row.get("account")
        if acct is None or previous <= 0:
            return None
        returns.append(float(acct) / previous - 1.0)
        previous = float(acct)
    arr = np.asarray(returns, dtype=float)
    if not np.isfinite(arr).all():
        return None
    rf = (1.0 + float(protocol.performance.risk_free_annual)) ** (1.0 / float(protocol.performance.annualization)) - 1.0
    excess = arr - rf
    std = float(excess.std(ddof=1))
    if std <= 1e-12:
        return None
    val = float(excess.mean() / std)
    return val if np.isfinite(val) else None


def stress_protocol(
    protocol: Protocol,
    *,
    cost_multiplier: float = 1.0,
    execution_delay_bars: int | None = None,
    impact_model: str | None = None,
    impact_cost: float | None = None,
    impact_calibration: str | None = None,
) -> Protocol:
    """Derive a stressed Protocol for real-rerun cost/delay/impact testing.

    Scales commission, flat/tiered slippage, min_fee, price slippage, and market impact by `cost_multiplier`
    while strictly keeping statutory `sell_tax` / `sell_tax_bps` unchanged.
    """
    if cost_multiplier <= 0:
        raise Refusal("stress_contract", "cost_multiplier must be positive")
    data = protocol.model_dump(mode="json")
    data["fee_bps"] = float(protocol.fee_bps) * cost_multiplier
    data["slippage_bps"] = float(protocol.slippage_bps) * cost_multiplier
    data["min_fee"] = float(protocol.min_fee) * cost_multiplier
    if protocol.slippage_tiers:
        data["slippage_tiers"] = [
            {**tier.model_dump(mode="json"), "bps": float(tier.bps) * cost_multiplier}
            for tier in protocol.slippage_tiers
        ]
    exec_data = dict(data.get("execution") or {})
    exec_data["price_slippage_bps"] = float(protocol.execution.price_slippage_bps) * cost_multiplier
    exec_data["impact_cost"] = (
        float(impact_cost) if impact_cost is not None else float(protocol.execution.impact_cost) * cost_multiplier
    )
    if execution_delay_bars is not None:
        exec_data["execution_delay_bars"] = int(execution_delay_bars)
    if impact_model is not None:
        exec_data["impact_model"] = impact_model
    if impact_calibration is not None:
        exec_data["impact_calibration"] = impact_calibration
    elif exec_data.get("impact_model", "quadratic") == "sqrt_adv" and "impact_calibration" not in exec_data:
        exec_data["impact_calibration"] = "scenario_assumption"
    data["execution"] = exec_data
    try:
        return Protocol.model_validate(data)
    except Exception as error:
        raise Refusal("stress_contract", f"Stressed protocol exceeds valid bounds (multiplier={cost_multiplier:g}): {error}") from error


def run_cost_and_delay_stress(
    engine: ResearchEngine,
    task_id: str | None,
    dataset: str,
    protocol: Protocol,
    candidate: Candidate,
    *,
    multipliers: tuple[float, ...] = (1.0, 1.5, 2.0),
    delay_bars: tuple[int, ...] = (0, 1),
    split: str = "search",
    window: tuple[str, str] | None = None,
    look: str = "monitoring",
    cancelled=lambda: False,
) -> dict:
    """Deterministic real-rerun cost stress (1.0x / 1.5x / 2.0x) and execution delay (+1 bar) harness.

    Actually re-executes the engine for every scenario with `purpose="stress"` (isolating diagnostic stress runs
    from the study's candidate comparison table and trial ledger) while keeping statutory `sell_tax` unchanged and
    reconciling every produced receipt through `reconcile_internal`.
    """
    from raqs.audit import reconcile_internal

    if split == "accept":
        raise Refusal("sealed_evidence", "Do not rerun cost/delay stress on sealed acceptance receipts")
    scenarios = []
    seen = set()
    plan = [(m, 0) for m in multipliers] + [(1.0, d) for d in delay_bars if d != 0]
    for mult, delay in plan:
        if (mult, delay) in seen:
            continue
        seen.add((mult, delay))
        stressed = stress_protocol(protocol, cost_multiplier=mult, execution_delay_bars=delay)
        ran = engine.run(
            task_id,
            dataset,
            stressed,
            candidate,
            split=split,
            purpose="stress",
            window=window,
            look=look,
            cancelled=cancelled,
        )
        receipt = engine.store.artifact(ran["artifact_id"], task_id=task_id, acceptance=False)
        audit = reconcile_internal(receipt, engine.datasets)
        metrics = receipt.get("metrics") or {}
        scenarios.append(
            {
                "label": f"{mult:g}x_cost_delay_{delay}",
                "cost_multiplier": mult,
                "execution_delay_bars": delay,
                "run_id": ran["run_id"],
                "artifact_id": ran["artifact_id"],
                "impact_model": stressed.execution.impact_model,
                "impact_calibration": stressed.execution.impact_calibration,
                "sell_tax": stressed.sell_tax,
                "sell_tax_bps": stressed.sell_tax_bps,
                "sell_tax_unchanged": True,
                "net_return": metrics.get("net_return"),
                "gross_return": metrics.get("gross_return"),
                "sharpe": metrics.get("sharpe"),
                "max_drawdown": metrics.get("max_drawdown"),
                "turnover": metrics.get("turnover"),
                "total_execution_cost": metrics.get("total_execution_cost"),
                "order_count": metrics.get("order_count"),
                "risk_compliant": bool((receipt.get("risk_audit") or {}).get("compliant")),
                "numeric_checks_passed": audit["numeric_checks_passed"],
                "max_cash_residual": audit["ledger_reconciliation"]["max_cash_residual"],
                "max_position_residual": audit["ledger_reconciliation"]["max_position_residual"],
            }
        )
    return {
        "kind": "cost_and_delay_stress_rerun",
        "rerun": True,
        "sell_tax_policy": "statutory_unchanged",
        "impact_calibration": protocol.execution.impact_calibration,
        "scenarios": scenarios,
    }


def bounded_risk(audit: dict) -> dict:
    """A run's risk audit as its result carries it: every flag, how many breaches of each constraint, and the first
    few; every breach stays in the run's record (account.audit, artifact.read)."""
    breaches = audit.get("breaches") or []
    if len(breaches) <= BREACH_PREVIEW:
        return {**audit, "breach_count": len(breaches)}
    counts: dict[str, int] = {}
    for breach in breaches:
        counts[str(breach.get("constraint"))] = counts.get(str(breach.get("constraint")), 0) + 1
    return {
        **audit,
        "breaches": breaches[:BREACH_PREVIEW],
        "breach_count": len(breaches),
        "breaches_by_constraint": counts,
        "breaches_note": f"The first {BREACH_PREVIEW} of {len(breaches)}; account.audit or artifact.read on the run gives them all",
    }


class ResearchEngine:
    name = "research"

    def __init__(self, store, datasets):
        self.store, self.datasets = store, datasets
        # Called with each completed run's id once it is committed (the factor library records what it measured).
        self.completed: list = []

    def run(
        self,
        task_id: str | None,
        dataset: str,
        protocol: Protocol,
        candidate: Candidate,
        *,
        split: str = "search",
        purpose: str = "backtest",
        group_selection: QuantilePortfolioSpec | None = None,
        window: tuple[str, str] | None = None,
        look: str = "selection",
        source_run: str | None = None,
        cancelled=lambda: False,
    ) -> dict:
        if cancelled():
            raise Refusal("cancelled", "The calling work was stopped before numerical execution")
        task = self.store.task(task_id) if task_id else None
        if task is not None and task["request"].get("research_mode") == "factor" and purpose not in {"factor", "stress"}:
            raise Refusal("research_mode", "Pure factor studies do not execute trading accounts")
        candidate = Candidate.model_validate(candidate.model_dump())
        protocol = Protocol.model_validate(protocol.model_dump())
        validate_execution(candidate, protocol)
        if split not in {"search", "accept", "track"}:
            raise Refusal("run_split", split)
        # Tracking measures the days after a study's data; the other splits measure the protocol's own windows.
        if (split == "track") != (window is not None):
            raise Refusal("run_window", "A tracking run names its window; search and acceptance runs use the protocol's")
        if purpose not in {"backtest", "factor", "group", "stress"}:
            raise Refusal("run_purpose", purpose)
        if purpose == "stress" and split == "accept":
            raise Refusal("sealed_evidence", "Stress diagnostics cannot run on the sealed accept split")
        if (purpose == "group") != (group_selection is not None):
            raise Refusal(
                "group_definition",
                "Group accounts require an explicit quantile definition and a separate diagnostic purpose",
            )
        if purpose == "group" and candidate.portfolio.kind != "top_k":
            raise Refusal(
                "group_allocation",
                "Equal-weight quantile diagnostics require a factor/model candidate with the standard allocation method; optimized portfolios are separate strategy experiments",
            )
        from raqs.allocation import validate_allocation

        check_pit_requirements(self.datasets.metadata(dataset), protocol=protocol, candidate=candidate)
        validate_allocation(candidate, protocol, purpose)
        expr_cutoff = protocol.search_end if split == "search" else None
        if hasattr(self.datasets, "expression_fields"):
            expr_resolved = self.datasets.expression_fields(dataset, through=expr_cutoff, region=protocol.region)
            numerical = set(expr_resolved["all"]) - FIELDS
        else:
            numerical = self.datasets.numerical_attribute_fields(dataset, through=expr_cutoff, region=protocol.region)
        check_expressions(self.datasets, dataset, candidate, numerical=numerical, through=expr_cutoff, region=protocol.region)
        if (candidate.model != "factor" or candidate.transforms) and protocol.train_end is None:
            raise Refusal(
                "model_training_window",
                "Learned regression or transforms need a declared training window before search",
            )
        snapshot = preserve_source(self.store.root)
        version = snapshot["source_version"]
        worker_purpose = "backtest" if purpose == "stress" else purpose
        request = {
            "dataset": dataset,
            "data_root": str(self.store.root),
            "protocol": protocol.model_dump(),
            "candidate": candidate.model_dump(),
            "split": split,
            "purpose": worker_purpose,
            "code_version": version,
            "source_bundle_sha256": snapshot["source_bundle_sha256"],
            **({"group_selection": group_selection.model_dump()} if group_selection else {}),
            **({"window": list(window)} if window else {}),
        }
        # A custom method travels with the run as its exact code, so the run's identity covers it and every replay runs
        # it as it was (platform design §53).
        objective = self._custom_objective(task_id) if task_id else []
        measured = [("objective", term["method"]) for term in objective] + ([("costs", protocol.custom_costs.method)] if protocol.custom_costs else [])
        methods = self._custom_methods(candidate, task_id, measured) if task_id else {}
        if methods:
            request["custom_methods"] = methods
        if objective:
            request["objective_methods"] = objective
        run_id = "run-" + digest({**request, "task": task_id, **({"stored_purpose": purpose} if purpose == "stress" else {})})[:24]
        row = self.store.db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        if row and row["status"] == "completed":
            result = self.store.artifact(row["artifact_id"], task_id=task_id, acceptance=split == "accept")
            return self._response(run_id, row["artifact_id"], result, cached=True)
        # Defense-in-depth holdout budget & search-contamination guard on direct split='accept' execution (W3-RQ2-P0-02 / W3-RQ3-P0-04 / W3-RQ4-P0-02).
        if split == "accept":
            if look != "selection":
                raise Refusal(
                    "sealed_evidence",
                    f"Sealed accept runs only permit look='selection' (got look={look!r}); confirmation/monitoring bypass is forbidden.",
                )
        if split == "accept" and protocol.accept_start and protocol.accept_end:
            exposed = self.datasets.exposure(dataset)
            prior_rows = self.store.db.execute(
                f"""
                SELECT r.id, r.task_id, r.protocol, r.split, r.purpose, r.window, r.look
                FROM runs r
                LEFT JOIN tasks t ON t.id = r.task_id
                WHERE r.split IN ('search','accept','track') AND r.status='completed'
                  AND r.dataset IN ({','.join('?' * len(exposed))})
                  AND (t.id IS NULL OR json_extract(t.runtime, '$.replay_of') IS NULL)
                """,
                tuple(exposed),
            ).fetchall()
            holdout_units: set[str] = set()
            for prow in prior_rows:
                # Only non-accept tracking runs may carry monitoring/confirmation look classes; every completed accept run counts.
                if prow["split"] != "accept" and prow["look"] in ("confirmation", "monitoring"):
                    continue
                p_proto = json.loads(prow["protocol"])
                p_prefix = "search" if prow["split"] == "search" else "accept"
                p_used = tuple(json.loads(prow["window"])) if prow["split"] == "track" else (p_proto.get(f"{p_prefix}_start"), p_proto.get(f"{p_prefix}_end"))
                if None in p_used or p_used[0] > protocol.accept_end or protocol.accept_start > p_used[1]:
                    continue
                if prow["split"] == "search":
                    raise Refusal(
                        "holdout_contaminated_by_search",
                        f"Holdout window {protocol.accept_start}..{protocol.accept_end} was contaminated by earlier search runs; sealed OOS is invalidated.",
                    )
                if task_id is not None and prow["task_id"] == task_id:
                    if prow["split"] == "accept" or (
                        prow["split"] == "track" and prow["purpose"] == "backtest" and prow["look"] == "selection"
                    ):
                        raise Refusal(
                            "accept_already_used",
                            f"Holdout window {protocol.accept_start}..{protocol.accept_end} was already evaluated for study {task_id}; repeated sealed runs on distinct candidates are forbidden.",
                        )
                    continue
                # Count every distinct study_id individually (never collapse unlimited distinct campaign studies into one budget unit: W3-RQ4-P0-02).
                holdout_units.add(f"study:{prow['task_id']}" if prow["task_id"] is not None else f"run:{prow['id']}")
            if len(holdout_units) >= 5:
                raise Refusal(
                    "holdout_budget_exhausted",
                    f"Holdout budget exhausted: M_holdout={len(holdout_units)} already reached M_max=5 distinct studies on this exposure family.",
                )
        base = self.store.root / "jobs" / run_id
        base.mkdir(parents=True, exist_ok=True)
        directory = base / f"attempt-{len(list(base.glob('attempt-*'))) + 1}"
        directory.mkdir(parents=True, exist_ok=True)
        job = directory / "request.json"
        job.write_text(canonical(request))
        from raqs.expressions import canonical_expression
        from raqs.strategies import canonical_candidate_digest

        family_id = self.datasets.exposure_family_id(dataset)
        cand_dict = candidate.model_dump()
        canon_digest = canonical_candidate_digest(cand_dict, fields=numerical)
        try:
            canon_expr = canonical_expression(candidate.expression, FIELDS | numerical)
        except Exception:
            canon_expr = candidate.expression.strip()
        campaign_id = None
        if task_id:
            try:
                round_row = self.store.db.execute(
                    "SELECT campaign FROM improvement_rounds WHERE study_id=? LIMIT 1", (task_id,)
                ).fetchone()
                if round_row is not None:
                    campaign_id = round_row["campaign"]
            except sqlite3.OperationalError:
                campaign_id = None
        hypothesis_id = str(((task or {}).get("request") or {}).get("round") or source_run or task_id or "workspace")
        with self.store.transaction():
            self.store.db.execute(
                "INSERT OR REPLACE INTO runs(id,task_id,candidate,protocol,dataset,split,status,artifact_id,error,created,purpose,window,look) VALUES(?,?,?,?,?,?,?,?,?,strftime('%s','now'),?,?,?)",
                (
                    run_id,
                    task_id,
                    canonical(candidate),
                    canonical(protocol),
                    dataset,
                    split,
                    "running",
                    None,
                    None,
                    purpose,
                    canonical(list(window)) if window else None,
                    look,
                ),
            )
            is_replay = bool(((task or {}).get("runtime") or {}).get("replay_of"))
            trial_entry_id = (
                None
                if (is_replay or purpose == "stress" or task_id is None)
                else self.store.record_trial(
                    family_id=family_id,
                    dataset=dataset,
                    study_id=task_id,
                    run_id=run_id,
                    campaign_id=campaign_id,
                    hypothesis_id=hypothesis_id,
                    canonical_candidate_digest=canon_digest,
                    canonical_expression=canon_expr,
                    purpose=purpose,
                    consumed_split=split,
                    outcome_status="running",
                    look=look,
                )
            )
            if task_id:
                self.store.event(
                    task_id,
                    "experiment_started",
                    {
                        "run_id": run_id,
                        "split": split,
                        "candidate": candidate.model_dump(),
                        "protocol": protocol.model_dump(),
                        "purpose": purpose,
                    },
                )
        wall_seconds = Budget.model_validate(((task or {}).get("request") or {}).get("budget") or {}).wall_seconds
        worker_env = {
            **os.environ,
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONHASHSEED": "0",
            "ARROW_DEFAULT_MEMORY_POOL": os.environ.get("ARROW_DEFAULT_MEMORY_POOL", "system"),
            "VECLIB_MAXIMUM_THREADS": os.environ.get("VECLIB_MAXIMUM_THREADS", "1"),
            "OPENBLAS_NUM_THREADS": os.environ.get("OPENBLAS_NUM_THREADS", "1"),
            "OMP_NUM_THREADS": os.environ.get("OMP_NUM_THREADS", "1"),
            "MKL_NUM_THREADS": os.environ.get("MKL_NUM_THREADS", "1"),
            "NUMEXPR_NUM_THREADS": os.environ.get("NUMEXPR_NUM_THREADS", "1"),
        }
        worker_cwd = Path(__file__).resolve().parents[1]
        worker_stdout = directory / "stdout.log"
        worker_stderr = directory / "stderr.log"
        owner_pid_file = directory / "owner.pid"
        try:
            owner_pid_file.write_text(f"{os.getpid()}\n", encoding="utf-8")
        except OSError:
            pass
        try:
            # No experiment outlives its study's wall budget; stop and the unit's deadline cancel it sooner. It waits for
            # one of the engine's compute slots first, outside any transaction, and the wait is not its runtime.
            global _ZYGOTE_HITS, _COLD_FALLBACKS
            with compute_slot(cancelled):
                zygote_sock = os.environ.get("RAQS_QLIB_ZYGOTE_SOCK", "").strip()
                ran_via_zygote = False
                if zygote_sock and process is _DEFAULT_PROCESS:
                    from raqs.qlib_zygote import ZygoteTransportError, run_via_qlib_zygote

                    try:
                        run_via_qlib_zygote(
                            zygote_sock,
                            job,
                            wall_seconds,
                            cancelled,
                            worker_cwd,
                            worker_stdout,
                            worker_stderr,
                            env=worker_env,
                            run_id=run_id,
                        )
                        ran_via_zygote = True
                        _ZYGOTE_HITS += 1
                    except ZygoteTransportError as transport_err:
                        _COLD_FALLBACKS += 1
                        log.warning("qlib_zygote unavailable (%s); fallback=cold", transport_err)
                if not ran_via_zygote:
                    process(
                        [sys.executable, "-B", "-m", "raqs.qlib_worker", str(job)],
                        "",
                        wall_seconds,
                        cancelled,
                        worker_cwd,
                        worker_stdout,
                        worker_stderr,
                        env=worker_env,
                    )
            raw_result_bytes = (directory / "result.json").read_bytes()
            result = json.loads(raw_result_bytes)
            mutated_keys: set[str] = set()
            if result["versions"]["source"] != version:
                raise Refusal("code_changed", "Worker code changed after experiment admission")
            if source_run is not None:
                result["source_run"] = source_run
                mutated_keys.add("source_run")
            if purpose != "factor" and split in {"search", "accept", "track"}:
                from raqs.audit import reconcile_internal

                internal_audit = reconcile_internal(result, self.datasets)
                result["internal_reconciliation"] = {
                    "split": split,
                    "through_date": internal_audit["ledger_reconciliation"]["through_date"],
                    "numeric_checks_passed": internal_audit["numeric_checks_passed"],
                    "constraints_compliant": internal_audit["constraints_compliant"],
                    "checks": internal_audit["checks"],
                    "max_cash_residual": internal_audit["ledger_reconciliation"]["max_cash_residual"],
                    "max_position_residual": internal_audit["ledger_reconciliation"]["max_position_residual"],
                    "exception_count": internal_audit["exception_count"],
                }
                mutated_keys.add("internal_reconciliation")
                if not internal_audit["numeric_checks_passed"]:
                    failed_checks = sorted(k for k, v in internal_audit["checks"].items() if v is False)
                    raise Refusal(
                        "internal_reconciliation_failed",
                        f"Internal audit reconciliation failed on {split} split (checks={failed_checks}, "
                        f"max_cash_residual={internal_audit['ledger_reconciliation']['max_cash_residual']}, "
                        f"max_position_residual={internal_audit['ledger_reconciliation']['max_position_residual']})",
                    )
            confirms = (
                self._confirms(task_id, run_id, candidate, protocol, dataset, split, purpose, window, result)
                if task_id
                else False
            )
            spliced_bytes = _splice_canonical_result(
                raw_result_bytes, directory / "result.layout.json", result, mutated_keys
            )
            # The artifact's file is written before any lock is taken; its row, the run's completion and the event
            # are short writes, the last two committed together.
            artifact = self.store.put(
                result,
                kind="factor_analysis" if purpose == "factor" else "backtest",
                scope=split,
                task_id=task_id,
                refs=[source_run] if source_run else [],
                raw_canonical=spliced_bytes,
            )
            trial_sharpe = _result_per_session_sharpe(result, protocol)
            trial_return = (result.get("metrics") or {}).get("net_return")
            trial_obs = len(result.get("daily") or ()) if "daily" in result else None
            trial_status = (
                "below_threshold"
                if purpose == "backtest" and (result.get("risk_audit") or {}).get("compliant") is False
                else "completed"
            )
            with self.store.transaction():
                self.store.db.execute(
                    "UPDATE runs SET status='completed',artifact_id=?,error=NULL,look=? WHERE id=?",
                    (artifact, "confirmation" if confirms else look, run_id),
                )
                if trial_entry_id is not None:
                    self.store.finalize_trial(
                        trial_entry_id,
                        outcome_status=trial_status,
                        sharpe_summary=trial_sharpe,
                        return_summary=float(trial_return) if trial_return is not None else None,
                        observation_count=trial_obs,
                        look="confirmation" if confirms else look,
                    )
                if task_id:
                    self.store.event(
                        task_id,
                        "experiment_completed",
                        {"run_id": run_id, "artifact_id": artifact, "split": split, **({"confirms": confirms} if confirms else {})},
                    )
            for listener in self.completed:
                try:
                    try:
                        listener(run_id, receipt=result)
                    except TypeError:
                        listener(run_id)
                except Exception:
                    # What listens never undoes a measured run; the factor library reads it again at its next backfill.
                    log.exception("a completed-run listener failed", extra={"run": run_id})
            return self._response(run_id, artifact, result, cached=False)
        except BaseException as error:
            if (
                isinstance(error, Refusal)
                and error.code == "process_failed"
                and (directory / "error.json").exists()
            ):
                diagnostic = json.loads((directory / "error.json").read_text())
                error = Refusal("engine_failed", f"{diagnostic['code']}: {diagnostic['detail']}")
            is_cancel = isinstance(error, (KeyboardInterrupt, SystemExit)) or (
                isinstance(error, Refusal) and error.code in {"cancelled", "paused"}
            )
            fail_status = "cancelled" if is_cancel else "failed"
            err_code = getattr(error, "code", type(error).__name__)
            with self.store.transaction():
                self.store.db.execute("UPDATE runs SET status='failed',error=? WHERE id=? AND status='running'", (str(error) or type(error).__name__, run_id))
                if trial_entry_id is not None:
                    self.store.finalize_trial(
                        trial_entry_id,
                        outcome_status=fail_status,
                        error_code=str(err_code),
                    )
                if task_id:
                    self.store.event(
                        task_id,
                        "experiment_failed",
                        {"run_id": run_id, "type": type(error).__name__, "detail": str(error)},
                    )
            raise error
        finally:
            try:
                owner_pid_file.unlink(missing_ok=True)
            except OSError:
                pass

    def _confirms(self, task_id, run_id, candidate, protocol, dataset, split, purpose, window, result) -> str | None:
        """The earlier run of the same measurement whose numbers this one reproduces exactly (platform design §173): run
        again under another version of the code, it shows nothing the earlier run had not, so it confirms that run and
        is not a new look at its days. A sealed evaluation runs once and confirms nothing."""
        if split == "accept":
            return None
        row = self.store.db.execute(
            "SELECT id, artifact_id FROM runs WHERE task_id=? AND candidate=? AND protocol=? AND dataset=? AND split=? AND purpose=? AND window IS ? "
            "AND status='completed' AND id!=? ORDER BY created DESC, rowid DESC LIMIT 1",
            (task_id, canonical(candidate), canonical(protocol), dataset, split, purpose, canonical(list(window)) if window else None, run_id),
        ).fetchone()
        if row is None:
            return None
        earlier = self.store.artifact(row["artifact_id"], task_id=task_id)
        return row["id"] if measured_identity(earlier) == measured_identity(result) else None

    def _custom_objective(self, task_id: str) -> list[dict]:
        """The custom terms of the study's frozen objective, each scored by every run of the study (§53)."""
        from raqs.research import effective_request

        objective = getattr(effective_request(self.store, task_id), "objective_function", None)
        return [{"method": term.method, "parameters": term.parameters} for term in (objective.terms if objective else ()) if getattr(term, "kind", None) == "custom"]

    def _custom_methods(self, candidate, task_id: str, extra=()) -> dict:
        """The custom methods a candidate's layers name (§53), each registered for that layer: in this study, or in
        another and named by an adopted strategy version, since adopting a strategy adopts the methods it names. So
        automatic research, comparisons and tracking run a strategy in use as it is; a method nobody adopted stays in
        the study it was written in (finding 86)."""
        from raqs.custom_methods import named

        found = {}
        for layer, ref in [*named(candidate), *extra]:
            try:
                meta = self.store.artifact_meta(ref)
            except Refusal as error:
                raise Refusal("custom_method_missing", f"No custom method {ref}; register it with method.custom") from error
            if meta["kind"] != "custom_method":
                raise Refusal("custom_method_missing", f"{ref} is not a custom method")
            if meta["task_id"] != task_id and not self._installed(ref) and not self._adopted_with_strategy(ref) and (meta["task_id"] is None or not self._adopted_measurement(ref, meta["task_id"])) and not self._same_campaign(meta["task_id"], task_id):
                raise Refusal("custom_method_scope", f"{ref} was registered in another study and is part of no adopted strategy; a custom method is used in the study it was written in")
            found[ref] = self.store.artifact(ref, task_id=meta["task_id"])
            if found[ref]["layer"] != layer:
                raise Refusal("custom_method_layer", f"{ref} is a {found[ref]['layer']} method; the {layer} layer needs one registered for it")
        return found

    def _same_campaign(self, written_in: str | None, task_id: str) -> bool:
        """Whether both studies are rounds of one automatic research campaign. Its archive carries a configuration from
        round to round, so a method one round wrote runs in the rounds after it (§222): in C06 a round could not replay
        its own starting point, the best of the round before, because that configuration's method was written there."""
        if not written_in:
            return False
        try:
            rows = self.store.db.execute("SELECT study_id, campaign FROM improvement_rounds WHERE study_id IN (?, ?)", (written_in, task_id)).fetchall()
        except sqlite3.OperationalError:
            return False
        campaigns = {row["study_id"]: row["campaign"] for row in rows}
        return campaigns.get(written_in) is not None and campaigns.get(written_in) == campaigns.get(task_id)

    def _installed(self, ref: str) -> bool:
        """Whether a custom method asset in force carries `ref`: one the user installed with a plugin or adopted, for
        every study."""
        return self.store.db.execute("SELECT 1 FROM assets WHERE active=1 AND json_extract(body, '$.kind')='custom_method' AND json_extract(body, '$.content.artifact')=? LIMIT 1", (ref,)).fetchone() is not None

    def _adopted_measurement(self, ref: str, source: str) -> bool:
        """Whether `ref` is part of how a study measured a strategy the user adopted from it: named by that study's
        frozen custom costs or objective. A strategy in use is measured as it was measured."""
        from raqs.research import effective_request

        request = effective_request(self.store, source)
        protocol, objective = getattr(request, "protocol", None), getattr(request, "objective_function", None)
        named = ([protocol.custom_costs.method] if protocol is not None and protocol.custom_costs else []) + [term.method for term in (objective.terms if objective else ()) if getattr(term, "kind", None) == "custom"]
        return ref in named and self.store.db.execute("SELECT 1 FROM proposals WHERE task_id=? AND state='adopted' AND json_extract(body, '$.asset.kind')='strategy' LIMIT 1", (source,)).fetchone() is not None

    def _adopted_with_strategy(self, ref: str) -> bool:
        """Whether a strategy version the user adopted names the custom method `ref` in one of its layers."""
        from raqs.custom_methods import named

        rows = self.store.db.execute("SELECT body FROM assets WHERE json_extract(body, '$.kind')='strategy' AND instr(body, ?) > 0", (ref,)).fetchall()
        for row in rows:
            try:
                candidate = Candidate.model_validate(json.loads(row["body"])["content"])
            except ValueError:
                continue
            if any(item == ref for _, item in named(candidate)):
                return True
        return False

    @staticmethod
    def _response(run_id, artifact_id, result, *, cached):
        """A run as the study reads it; the record keeps the rest, read on demand. A snapshot's per-instrument
        adjustment factors were 40k of every SSE 50 run's 48k, and a run whose limits could not hold carried every
        breach, past the result limit, which refused the run itself."""
        from raqs.market_data import source_view

        return {
            "run_id": run_id,
            "artifact_id": artifact_id,
            "cached": cached,
            "purpose": result.get("purpose", "backtest"),
            **{
                key: result[key]
                for key in (
                    "metrics",
                    # What turnover, gross return and cost are measured against, beside the figures: a study that saw
                    # 50.37 turnover without its basis divided traded value by initial capital itself (C1 on r47).
                    "units",
                    "attributes",
                    "limitations",
                    "execution",
                    "benchmark",
                    "factor_evaluation",
                    "risk_model_summary",
                    "portfolio_method_summary",
                    "telemetry",
                    "internal_reconciliation",
                )
                if key in result
            },
            **({"source": source_view(result["source"])} if "source" in result else {}),
            **({"adjustment_history": {"evidence_ref": f"{result['dataset']}:/source/adjustment_factors"}} if (result.get("source") or {}).get("adjustment_factors") and result.get("dataset") else {}),
            **({"risk_audit": bounded_risk(result["risk_audit"])} if "risk_audit" in result else {}),
        }
