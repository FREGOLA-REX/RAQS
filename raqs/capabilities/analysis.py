"""Agent and page share numerical display projections; evidence grants remain upstream."""

from raqs.contracts import PerformanceQuery, Refusal, SelectionDiagnosticSpec, canonical
from raqs.tools import ON_DEMAND, Tool, object_schema
from raqs.visuals import project


def chart_data(ctx, artifact_id):
    try:
        receipt = ctx.evidence(artifact_id)
    except Refusal as error:
        if error.code == "sealed_evidence":
            raise Refusal("visual_scope", "Analyze an authorized complete search receipt") from error
        raise
    meta = ctx.store.artifact_meta(artifact_id)
    if meta["kind"] not in {"backtest", "authorized_run_projection"} or receipt.get("split") != "search":
        raise Refusal("visual_scope", "Analyze an authorized complete search receipt")
    # Do not fetch extra market rows here: learning may have tighter inherited dataset cutoffs.
    data = project(receipt, artifact_id, meta["sha256"])
    ref = ctx.store.put(data, kind="visual_projection", task_id=ctx.task_id, refs=[artifact_id])
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "source_ref": artifact_id,
        "input_sha256": meta["sha256"],
        "projection_version": data["projection_version"],
        "available_sections": ["equity", "fills", "events", "protocol", "execution", "units", "limitations"],
        "observations": len(data["equity"]),
        "fills": len(data["fills"]),
        "metrics": data["metrics"],
        "reading": "Use artifact.read sections and pagination. Source indices map to the original daily/orders rows. No new experiment or extra market access.",
    }


def _read_search_artifact(ctx, artifact_id):
    """Read an authorized search artifact in either study or read-only workspace scope (never accept/track)."""
    if ctx.task_id is not None:
        return ctx.evidence(artifact_id)
    from raqs.evidence import require_workspace_artifact

    require_workspace_artifact(ctx.store, artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if meta.get("scope") in {"accept", "track"}:
        raise Refusal("sealed_evidence", "Workspace analysis reads search receipts only, never sealed acceptance or tracking")
    return ctx.store.artifact(artifact_id, acceptance=False)


def _put_analysis_artifact(ctx, payload, *, kind, refs):
    if ctx.task_id is not None:
        return ctx.store.put(payload, kind=kind, task_id=ctx.task_id, refs=refs)
    return ctx.store.put(payload, kind=kind, scope="shared", refs=refs)


def _search_backtest(ctx, artifact_id):
    receipt = _read_search_artifact(ctx, artifact_id)
    if ctx.store.artifact_meta(artifact_id)["kind"] not in {"backtest", "authorized_run_projection"} or receipt.get("split") != "search":
        raise Refusal("performance_scope", "Compare with an authorized complete search backtest receipt")
    return receipt


def backtest_analyze(ctx, artifact_id, query=None, against=None, episode=None):
    from raqs.cohorts import evidence, lead
    from raqs.evidence import receipt_ref
    from raqs.performance import project as analyze

    artifact_id = receipt_ref(ctx.store, artifact_id, task_id=ctx.task_id)
    receipt = _read_search_artifact(ctx, artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if (
        meta["kind"] not in {"backtest", "authorized_run_projection", "performance_analysis"}
        or receipt.get("split") != "search"
    ):
        raise Refusal("performance_scope", "Select an authorized complete search backtest receipt")
    if meta["kind"] == "performance_analysis":
        data, ref = receipt, artifact_id
    else:
        data = analyze(receipt, artifact_id, meta["sha256"])
        ref = _put_analysis_artifact(ctx, data, kind="performance_analysis", refs=[artifact_id])
    if query is not None:
        from raqs.performance import query as select_records

        page = select_records(data, query)
        refs = [f"{ref}:/{page['query']['section']}/{index}" for index in page["source_indices"]]
        selected = {**page, "source_ref": ref, "source_rows": refs}
        selection = _put_analysis_artifact(
            ctx, selected, kind="performance_records", refs=[ref, *refs]
        )
        return {"artifact_id": selection, "evidence_ref": selection, **selected}
    # What the report page shows of the run, so the agent cites the same figures: computed from the run's own days.
    shown = {}
    if (against or episode) and meta["kind"] == "performance_analysis":
        raise Refusal("performance_scope", "Compare or explain a period from the backtest's own artifact id, not from its analysis")
    if meta["kind"] != "performance_analysis":
        shown["evidence"] = evidence(receipt)
        if against:
            other = _search_backtest(ctx, against)
            shown["against"] = {"artifact_id": against, "net_return": lead(receipt, other, "net_return"), "sharpe": lead(receipt, other, "sharpe")}
        if episode:
            from raqs.attribution import episode as explain

            shown["episode"] = explain(receipt, episode["start"], episode["end"])
    # Figures computed here (the run's evidence, its lead over another run, an episode's explanation) are kept as their
    # own record, so a report that quotes them cites where they are; the run's analysis holds only its ledger tables.
    findings = (
        _put_analysis_artifact(
            ctx,
            {"source": artifact_id, **shown},
            kind="performance_findings",
            refs=[artifact_id, *([against] if against else [])],
        )
        if shown
        else None
    )
    tables = (
        "equity",
        "drawdowns",
        "periods",
        "rolling",
        "trades",
        "lot_matches",
        "fills",
        "holdings",
        "exposures",
        "execution_orders",
        "allocation_decisions",
    )
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "source_ref": artifact_id,
        "risk": data["risk"],
        **({"gross_risk": data["gross_risk"]} if "gross_risk" in data else {}),
        "relative": data["relative"],
        "trade_summary": data["trade_summary"],
        "drawdown_summary": data["drawdown_summary"],
        "reconciliation": data["reconciliation"],
        "risk_audit": data["risk_audit"],
        "execution_summary": data["execution_summary"],
        **shown,
        **({"findings_ref": findings} if findings else {}),
        "available_sections": list(tables),
        "row_counts": {key: len(data[key]) for key in tables},
        "reading": f"The full ledger is reconciled mechanically. For follow-up table queries, use artifact_id={ref} (this saved analysis) with query to read its existing rows without recalculating the backtest analysis. Use source_ref for evidence, against or episode calculations. Inspect relevant dates, instruments or partial/unfilled orders rather than paging every row. Closed trades differ from fills. No new experiment or market retrieval.",
    }


def selection_audit(ctx, artifact_ids=None, specification=None, study_id=None):
    from raqs.selection import analyze

    if ctx.task_id is not None and study_id is not None and study_id != ctx.task_id:
        raise Refusal("selection_scope", "A study may only audit its own recorded search runs")
    target_study = ctx.task_id or study_id
    if not artifact_ids and not target_study:
        raise Refusal("selection_scope", "Pass study_id or at least two search artifact_ids to audit selection bias")
    keys = artifact_ids or [
        r["artifact_id"]
        for r in ctx.store.db.execute(
            "SELECT artifact_id FROM runs WHERE task_id=? AND split='search' AND status='completed' ORDER BY created",
            (target_study,),
        )
    ]
    receipts = []
    inferred_studies: set[str] = set()
    for key in keys:
        receipt = _read_search_artifact(ctx, key)
        meta = ctx.store.artifact_meta(key)
        if (
            meta["kind"] not in {"backtest", "factor_analysis", "authorized_run_projection"}
            or receipt.get("split") != "search"
        ):
            raise Refusal(
                "selection_scope",
                "Use authorized search factor/trading receipts; sealed data is not selection feedback",
            )
        if meta.get("task_id"):
            inferred_studies.add(str(meta["task_id"]))
        receipts.append((key, receipt))
    if target_study is None and len(inferred_studies) == 1:
        target_study = next(iter(inferred_studies))
    trials = ctx.actions.studies.trials(target_study) if (ctx.actions and target_study) else {"total": 0}
    prior = trials["total"]
    ledger = ctx.actions.studies.trial_ledger(study_id=target_study, split="search") if (ctx.actions and target_study) else None
    own = len({canonical(receipt.get("candidate")) for _, receipt in receipts})
    n_raw = max(own + prior, ledger["total_raw"] if ledger else 0)
    if prior and not (specification or {}).get("assumed_independent_trials"):
        specification = {**(specification or {}), "assumed_independent_trials": own + prior}
    ledger_summary = (
        {
            "family_id": ledger["family_id"],
            "total_raw": ledger["total_raw"],
            "unique_candidates": ledger["unique_candidates"],
            "by_status": ledger["by_status"],
        }
        if ledger
        else None
    )
    data = analyze(
        receipts,
        specification,
        all_trial_sharpes=ledger["completed_sharpes"] if ledger else None,
        n_raw=n_raw,
        ledger_summary=ledger_summary,
    )
    data["prior_version_experiments"] = prior
    data["prior_trials"] = trials
    data["cohort_selection"] = (
        "explicit input cohort; may omit other trials"
        if artifact_ids
        else "all completed task runs at this tool call"
    )
    data["experiment_count_at_analysis"] = ctx.store.task(target_study)["experiments"] if target_study else len(receipts)
    ref = _put_analysis_artifact(ctx, data, kind="selection_analysis", refs=keys)
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "observations": data["observations"],
        "cohort_size": data["cohort_size"],
        "pbo": data["pbo"],
        "dsr": data["dsr"],
        "effective_trials": data.get("effective_trials"),
        "active_excess": data.get("active_excess"),
        "n_eff_active": data.get("n_eff_active"),
        "dsr_active": data.get("dsr_active"),
        "dsr_active_status": data.get("dsr_active_status"),
        "gate_basis": data.get("gate_basis"),
        "verdict": data.get("verdict"),
        "ledger_summary": ledger_summary,
        "walk_forward": data["walk_forward"],
        "cohort_selection": data["cohort_selection"],
        "prior_version_experiments": prior,
        # Where the counted trials come from: earlier versions of the report, the research line, carried strategies.
        "prior_trials": trials,
        "available_sections": ["candidates", "splits", "blocks", "walk_forward_folds", "walk_forward_returns", "returns", "limitations"],
    }


def tools():
    return [
        Tool(
            "selection.audit",
            "Analyze conditional PBO/CSCV, deflated Sharpe and anchored walk-forward selection (re-choose the best trial on all earlier blocks, hold it through the next) from comparable recorded search trials. Defaults to all completed task runs (or pass study_id/artifact_ids from workspace); explicit subsets remain labeled. Deduplicates identical configurations; no new market data or experiment. Walk-forward re-chooses among recorded trials without refitting, and independent-trial assumptions are not evidence of profitability.",
            object_schema(
                {
                    "study_id": {"type": "string", "description": "Study id whose completed search runs to audit when called from workspace"},
                    "artifact_ids": {"type": "array", "items": {"type": "string"}, "minItems": 2},
                    "specification": SelectionDiagnosticSpec.model_json_schema(),
                }
            ),
            selection_audit,
            kinds=frozenset({"workspace", "research"}),
            deferred=frozenset({"workspace", "research"}),
            inspection=True,
        ),
        Tool(
            "backtest.analyze",
            "Analyze an authorized recorded backtest with full ledger reconciliation, actual constraint status and professional statistics. Read evidence.definitions beside its figures: ahead_of_universe is the fraction of paired block-bootstrap resamples whose cumulative net return beats the reference, not a fraction of actual days/trades or a probability of future profit. sharpe_interval is a central 90% resampling range. relative_wealth_return is net wealth divided by recorded reference wealth minus one; relative_wealth_interval is its central 90% paired resampling range, not a percentage-point difference or a forecast. Doubled costs is a fixed-trade estimate, not another strategy run. Other evidence includes returns by observed calendar-year portion and cash weights. With against (another search backtest), it adds this run's lead over that one by net return and by Sharpe from paired resamples of their common days: how often it leads, and the range of the lead 90% of them support. With episode {start, end} (two dates of the account, such as a drawdown's peak and trough), it explains the equity change between them stock by stock: each holding's profit or loss and the execution charges, which add up to the change exactly. With query, locate source-indexed records by date, status or instrument (for example execution_orders/status=unfilled), without extra market access or experiment. Follow next_offset for bounded pages. Audit arithmetic globally with account.audit and inspect relevant examples/exceptions for interpretation. Cite findings_ref for the evidence, lead and episode figures, and evidence_ref for the ledger's tables.",
            object_schema(
                {"artifact_id": {"type": "string"}, "query": PerformanceQuery.model_json_schema(), "against": {"type": "string", "description": "Another search backtest's artifact id to compare with, on paired resamples of common days"}, "episode": {"type": "object", "properties": {"start": {"type": "string"}, "end": {"type": "string"}}, "required": ["start", "end"], "description": "Two dates of the account to explain the equity change between, stock by stock"}},
                ("artifact_id",),
            ),
            backtest_analyze,
            kinds=frozenset({"workspace", "research"}),
            deferred=frozenset({"workspace", "research"}),
            inspection=True,
        ),
        Tool(
            "chart.data",
            "Project an authorized search account into exact net/gross equity, drawdown and source-indexed fills for curve analysis. No backtest, no extra data retrieval, no strategy score changes.",
            object_schema({"artifact_id": {"type": "string"}}, ("artifact_id",)),
            chart_data,
            deferred=ON_DEMAND,
            inspection=True,
        ),
    ]
