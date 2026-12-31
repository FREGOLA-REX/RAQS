"""Factor/model runs and bounded numerical search use the same engine entrance."""

from raqs.contracts import Refusal, validate_execution
from raqs.custom_methods import LAYERS
from raqs.tools import Tool, object_schema


def audit(ctx, artifact_id):
    from raqs.audit import reconcile
    from raqs.evidence import receipt_ref, require_workspace_artifact

    artifact_id = receipt_ref(ctx.store, artifact_id, task_id=ctx.task_id)
    if ctx.scope == "workspace":
        require_workspace_artifact(ctx.store, artifact_id)
        content = ctx.store.artifact(artifact_id)
    else:
        content = ctx.evidence(artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if ctx.scope != "workspace" and (
        meta.get("scope") in {"accept", "track"}
        or (isinstance(content, dict) and str(content.get("split") or "") in {"accept", "track"})
    ):
        raise Refusal("sealed_evidence", "Sealed acceptance and tracking artifacts cannot be audited inside a study")
    if meta["kind"] not in {"backtest", "authorized_run_projection"}:
        raise Refusal("audit_artifact", "Select a complete authorized backtest receipt")
    result = reconcile(content, ctx.datasets)
    result["input_sha256"] = meta["sha256"]
    ref = ctx.store.put(result, kind="account_audit", task_id=ctx.task_id, refs=[artifact_id])
    return {"artifact_id": ref, "evidence_ref": ref, **result}


def custom_method(ctx, layer, code, description, parameters=None):
    """Register a custom method for one layer of this study's strategies (platform design §53)."""
    from raqs.custom_methods import record

    return record(ctx.store, ctx.task_id, layer, code, description, parameters, ctx.store.root, ctx.cancelled)


def save_method(ctx, method_id, name, why):
    """Propose one of this study's custom methods for every study (§53): checked again and kept as a shared record, it
    waits for the platform's check and the user's decision, like a strategy."""
    from raqs.contracts import AssetContent
    from raqs.custom_methods import shared

    meta = ctx.store.artifact_meta(method_id)
    if meta["kind"] != "custom_method" or meta["task_id"] != ctx.task_id:
        raise Refusal("custom_method_scope", f"{method_id} is not a custom method of this study")
    method = ctx.store.artifact(method_id, task_id=ctx.task_id)
    ref, kept = shared(ctx.store, method["layer"], method["code"], method["description"], method["parameters"], ctx.store.root, ctx.cancelled)
    from raqs.packages import _slug

    asset = AssetContent(kind="custom_method", name=name.strip(), scope=kept["description"], content={"layer": kept["layer"], "code": kept["code"], "description": kept["description"], "parameters": kept["parameters"], "artifact": ref})
    proposed = ctx.assets.propose(ctx.task_id, f"custom-method-{_slug(name)}", asset, [method_id], why.strip(), parent_version=None)
    return {**proposed, "method_id": ref, "note": "Once the platform has checked it, it waits for the user's decision; adopted, any study can name it by method_id."}


def custom_method_text() -> str:
    layers = "; ".join(f"{layer}: define {spec['signature']}, called {spec['reads']}; it returns {spec['returns']}" for layer, spec in LAYERS.items())
    return (
        "Methods the user installed or adopted serve every study: research_methods lists them (installed_methods) with "
        "the method_id to name. "
        "Register a custom method for one layer of a strategy, written in Python, when combining the built-in methods "
        f"cannot express what the study needs. Layers: {layers}. Only numpy (np) and pandas (pd) are available; it runs in a "
        "sandbox without data, network or file access, and each call carries only what was known at that decision. The "
        "platform checks its form on made-up input now; every backtest that uses it runs it twice and refuses it when the "
        "two disagree or an answer breaks its layer's form or bounds. It returns an id. Name it in the candidate's layer "
        "(universe, a processing or transform step, regression algorithm custom, composition or portfolio: kind custom, method <id>, "
        "parameters); costs and objective are the measurement, so name them with research.define before the first result "
        "(protocol custom_costs as one object, {method: its id, parameters}; or an objective term of kind custom), in a study that left those fields open. A cost model "
        "only adds to the declared costs. It is used in this study, and wherever a strategy adopted from it goes; every trial with it counts."
    )


def run(ctx, candidate=None, *, purpose="backtest", candidate_ref=None, overrides=None):
    from raqs.backtest import check_expressions, check_holdings, uses_cerebro
    from raqs.candidates import active_definition, resolve
    from raqs.research import ready_request

    ready_request(ctx)
    candidate = resolve(ctx, candidate, candidate_ref, overrides)
    validate_execution(candidate, ctx.request.protocol)
    if ctx.request.initial_candidate is not None:
        from raqs.contracts import MarketClock
        from raqs.strategies import method_differences

        if ctx.request.candidate_policy == "fixed" or ctx.store.task(ctx.task_id)["experiments"] == 0:
            clock = MarketClock.model_validate(ctx.datasets.metadata(ctx.request.dataset)["source"].get("clock", {}))
            # The same method written another way (a schedule spelled out, a session cycle on daily bars) is the
            # same baseline; what does differ is named, so the study can correct it.
            differing = method_differences(candidate.model_dump(), ctx.request.initial_candidate.model_dump(), clock.timeframe == "day")
            if differing:
                when = "every experiment keeps" if ctx.request.candidate_policy == "fixed" else "the first experiment runs"
                raise Refusal(
                    "candidate_policy",
                    f"Run the study's starting candidate as it is first ({when} its method): {', '.join(differing)} differ from it; copy those fields from the starting candidate in the study brief.",
                )
    if (candidate.model != "factor" or candidate.transforms) and "model_training" not in ctx.registry.enabled:
        raise Refusal("feature_closed", "model_training")
    if (
        candidate.portfolio.kind not in ("top_k", "custom")
        or candidate.composition.kind in ("icir", "icir_net_cost")
    ) and "optimization" not in ctx.registry.enabled:
        raise Refusal("feature_closed", "optimization")
    from raqs.allocation import validate_allocation

    validate_allocation(candidate, ctx.request.protocol, purpose)
    # A candidate refused by static checks never touched data, so it does not use the experiment budget.
    # Bound static expression & holdings checks strictly to search_end-visible universe/fields (W3-RQ9-P0-04).
    search_cutoff = ctx.request.protocol.search_end
    check_expressions(
        ctx.datasets,
        ctx.request.dataset,
        candidate,
        through=search_cutoff,
        region=ctx.request.protocol.region,
    )
    meta = ctx.datasets.metadata(ctx.request.dataset)
    visible_names = ctx.datasets.visible_instrument_count(ctx.request.dataset, through=search_cutoff)
    check_holdings(candidate, visible_names, purpose)
    if purpose == "backtest":
        from raqs.contracts import MarketClock

        uses_cerebro(ctx.request.protocol, MarketClock.model_validate(meta["source"].get("clock", {})))
    # Pre-execution canonical deduplication in automatic-research rounds (P2-C1-01 / MCA-RC1V2-01):
    # - Same-study fresh hit: reuse this study's own completed receipt (owned & readable by ctx.task_id) without
    #   spending budget or spawning a duplicate worker.
    # - Cross-round fresh archive hit: refuse with `canonical_duplicate` before spending budget and NEVER leak
    #   another study's unreadable `artifact_id`/`run_id`/`candidate_ref` handles into this study.
    if (
        purpose == "backtest"
        and ctx.request.round
        and ctx.actions is not None
        and ctx.store.task(ctx.task_id)["experiments"] > 0
    ):
        objective_methods = ctx.engine._custom_objective(ctx.task_id)
        measured_custom = [("objective", term["method"]) for term in objective_methods] + (
            [("costs", ctx.request.protocol.custom_costs.method)] if ctx.request.protocol.custom_costs else []
        )
        custom_methods = ctx.engine._custom_methods(candidate, ctx.task_id, measured_custom)
        dup = ctx.actions.improvement.find_canonical_duplicate(
            ctx.request.round,
            candidate,
            study_id=ctx.task_id,
            dataset=ctx.request.dataset,
            protocol=ctx.request.protocol,
            custom_methods=custom_methods,
            objective_methods=objective_methods,
        )
        if dup is not None:
            if dup.get("scope") == "same_study" and dup.get("study_id") == ctx.task_id:
                prior_receipt = ctx.store.artifact(dup["artifact_id"], task_id=ctx.task_id)
                result = ctx.engine._response(dup["run_id"], dup["artifact_id"], prior_receipt, cached=True)
                result["canonical_duplicate"] = True
                result["reused_run_id"] = dup["run_id"]
                result["reused_artifact_id"] = dup["artifact_id"]
                result["candidate"] = active_definition(candidate, ctx.request.protocol)
                result["candidate_ref"] = dup["artifact_id"]
                from raqs.objectives import evaluate

                result["objective"] = evaluate(ctx.request, result["metrics"], result.get("risk_audit"))
                return result
            prior_round = dup.get("round")
            round_label = f"round {prior_round}" if prior_round is not None else "an earlier round"
            raise Refusal(
                "canonical_duplicate",
                f"Candidate is canonically equivalent to a configuration already measured in {round_label} of this campaign; "
                "vary the signal, parameters, or structure instead of repeating an algebraic rewrite.",
            )
    ctx.reserve_experiment("screening" if purpose == "factor" else "backtest")
    result = ctx.engine.run(
        ctx.task_id,
        ctx.request.dataset,
        ctx.request.protocol,
        candidate,
        purpose=purpose,
        cancelled=ctx.stopped,
    )
    result["candidate"] = active_definition(candidate, ctx.request.protocol)
    result["candidate_ref"] = result["artifact_id"]
    from raqs.objectives import evaluate

    result["objective"] = evaluate(ctx.request, result["metrics"], result.get("risk_audit"))
    return result


def optimize(
    ctx,
    expression_template,
    parameters,
    candidate=None,
    algorithm="grid",
    max_candidates=6,
    seed=0,
    purpose="backtest",
):
    from raqs.optimization import search
    from raqs.research import ready_request

    ready_request(ctx)
    return search(
        ctx, expression_template, parameters, candidate, algorithm, max_candidates, seed, purpose, runner=run
    )


def stress(
    ctx,
    artifact_id,
    multipliers=(1.0, 1.5, 2.0),
    delay_bars=(0, 1),
    capacity_scales=(),
):
    """Real rerun cost stress (1.0x/1.5x/2.0x), execution delay (+1 bar), and optional AUM capacity curve (GAP-Q-02)."""
    from raqs.backtest import run_cost_and_delay_stress
    from raqs.contracts import Candidate, Protocol
    from raqs.evidence import receipt_ref, require_workspace_artifact

    artifact_id = receipt_ref(ctx.store, artifact_id, task_id=ctx.task_id)
    if ctx.scope == "workspace":
        require_workspace_artifact(ctx.store, artifact_id)
        receipt = ctx.store.artifact(artifact_id)
    else:
        receipt = ctx.evidence(artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if meta["kind"] != "backtest":
        raise Refusal("stress_artifact", "Select a completed backtest receipt for cost/delay stress testing")
    if meta.get("scope") in {"accept", "track"} or receipt.get("split") in {"accept", "track"}:
        raise Refusal("sealed_evidence", "Do not rerun cost/delay stress on sealed acceptance or tracking receipts")
    from raqs.context import is_research_study

    if is_research_study(ctx):
        ctx.reserve_experiment("stress")
    protocol = Protocol.model_validate(receipt["protocol"])
    candidate = Candidate.model_validate(receipt["candidate"])
    dataset = receipt["dataset"]
    task_id = meta.get("task_id") or (ctx.task_id if is_research_study(ctx) else None)
    res = run_cost_and_delay_stress(
        ctx.engine,
        task_id,
        dataset,
        protocol,
        candidate,
        multipliers=tuple(float(m) for m in multipliers),
        delay_bars=tuple(int(d) for d in delay_bars),
        split="search",
        look="monitoring",
        cancelled=ctx.stopped,
    )
    capacity_curve = []
    for scale in capacity_scales or ():
        s = float(scale)
        if s <= 0:
            continue
        try:
            scaled_proto = protocol.model_copy(update={"initial_cash": float(protocol.initial_cash) * s})
        except Exception as error:
            raise Refusal("stress_contract", f"Invalid capital scale {s}: {error}") from error
        ran = ctx.engine.run(
            task_id,
            dataset,
            scaled_proto,
            candidate,
            split="search",
            purpose="stress",
            look="monitoring",
            cancelled=ctx.stopped,
        )
        rec = ctx.store.artifact(ran["artifact_id"], task_id=task_id)
        ir = rec.get("internal_reconciliation") or {}
        capacity_curve.append({
            "capital_multiplier": s,
            "initial_cash": scaled_proto.initial_cash,
            "run_id": ran["run_id"],
            "artifact_id": ran["artifact_id"],
            "net_return": rec["metrics"].get("net_return"),
            "sharpe": rec["metrics"].get("sharpe"),
            "max_drawdown": rec["metrics"].get("max_drawdown"),
            "turnover": rec["metrics"].get("turnover"),
            "total_execution_cost": rec["metrics"].get("total_execution_cost"),
            "numeric_checks_passed": ir.get("numeric_checks_passed"),
            "max_cash_residual": ir.get("max_cash_residual"),
            "max_position_residual": ir.get("max_position_residual"),
        })
    payload = {**res, "source_artifact_id": artifact_id, **({"capacity_curve": capacity_curve} if capacity_curve else {})}
    ref = ctx.store.put(payload, kind="cost_delay_stress", task_id=task_id, refs=[artifact_id])
    return {"artifact_id": ref, "evidence_ref": ref, **payload}


def extract_filing_tool(
    ctx,
    resource_id,
    instrument,
    fiscal_period,
    report_type,
    revision_id,
    announced_at,
    effective_at,
    revision=None,
    supersedes=None,
    trading_dates=(),
    region="cn",
    extraction_mode="deterministic_numeric_table",
    window_start=None,
    decision_time_utc=None,
):
    """Production agent tool for deterministic PIT filing extraction (W3-RQ-Q05 / W3-RQ-LEAK-01 / W3-RQ2-P0-03)."""
    from raqs.context import is_research_study

    effective_cutoff = decision_time_utc
    in_study = is_research_study(ctx)
    imp = (
        getattr(getattr(ctx, "actions", None), "improvement", None)
        or getattr(ctx, "improvement", None)
        or getattr(getattr(ctx, "app", None), "improvement", None)
    )
    active_camp = imp.researching(ctx) if (not in_study and imp is not None) else None
    if in_study or (active_camp and active_camp.get("search_end")):
        from raqs.resources import Resources, check_web_resource_temporal_fence

        protocol = getattr(getattr(ctx, "request", None), "protocol", None) if in_study else None
        search_end = getattr(protocol, "search_end", None) if in_study else active_camp.get("search_end")
        if not search_end:
            raise Refusal("pit_cutoff_required", "Study-scoped filing extraction requires protocol.search_end")
        # Enforce study resource grant (pinned revision & exact sections/ranges) and web temporal fence (W3-RQ2-P0-03 / W3-RQ5-P0-03 / W3-RQ6-P1-02 / W3-RQ7-P1-02).
        granted_bindings = None
        if in_study:
            from raqs.resources import bindings as _resource_bindings

            bound_res = _resource_bindings(ctx)
            matched = [
                b for b in bound_res
                if isinstance(b, dict) and b.get("resource_id") == resource_id
            ]
            if not matched:
                raise Refusal("resource_grant", f"Resource {resource_id} is not granted to this study")
            if revision is not None:
                matched = [b for b in matched if b.get("revision") == revision]
                if not matched:
                    raise Refusal("resource_grant", f"Resource {resource_id}@{revision} is not granted to this study")
            else:
                granted_revs = sorted({str(b.get("revision")) for b in matched if b.get("revision")})
                if len(granted_revs) != 1:
                    raise Refusal(
                        "resource_grant",
                        f"Resource {resource_id} requires an explicit granted revision in this study",
                    )
                revision = granted_revs[0]
                matched = [b for b in matched if b.get("revision") == revision]
            granted_bindings = matched
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo

        from raqs.universe import dataset_clock_context
        from raqs.universe import decision_time as _pit_decision_time

        # Bind study/campaign cutoff strictly to protocol/dataset region (NEVER agent-supplied region arg: W3-RQ4-P0-04 / W3-RQ5-P0-03).
        ds_id = getattr(ctx.request, "dataset", None) if in_study else active_camp.get("dataset")
        ds_meta = ctx.datasets.metadata(ds_id) if ds_id and getattr(ctx, "datasets", None) is not None else None
        effective_region, effective_clock = dataset_clock_context(
            ds_meta,
            region=getattr(protocol, "region", None) if in_study else active_camp.get("region"),
        )
        check_web_resource_temporal_fence(Resources(ctx.store), resource_id, revision, search_end, region=effective_region)
        reg_tz = ZoneInfo(
            (effective_clock or {}).get("timezone")
            or ("Asia/Shanghai" if effective_region == "cn" else "America/New_York")
        )
        se_raw = str(search_end).strip()
        try:
            if len(se_raw) == 10 and se_raw[4:5] == "-" and se_raw[7:8] == "-":
                se_dt = _pit_decision_time(se_raw, effective_region, "close", effective_clock).astimezone(timezone.utc)
            else:
                se_norm = se_raw[:-1] + "+00:00" if se_raw.endswith(("Z", "z")) else se_raw
                se_parsed = datetime.fromisoformat(se_norm)
                # Preserve naive intraday search_end wall-clock in protocol region instead of widening to daily close (W3-RQ4-P2-01 / W3-RQ8-P1-02).
                se_dt = (
                    se_parsed.astimezone(timezone.utc)
                    if se_parsed.tzinfo is not None
                    else se_parsed.replace(tzinfo=reg_tz).astimezone(timezone.utc)
                )
        except Exception as err:
            raise Refusal("sealed_evidence", f"Invalid study protocol.search_end ({search_end})") from err
        if effective_cutoff is None:
            effective_cutoff = se_dt.isoformat()
        else:
            cut_raw = str(effective_cutoff).strip()
            try:
                if len(cut_raw) == 10 and cut_raw[4:5] == "-" and cut_raw[7:8] == "-":
                    cut_dt = _pit_decision_time(cut_raw, effective_region, "close", effective_clock).astimezone(timezone.utc)
                else:
                    cut_norm = cut_raw[:-1] + "+00:00" if cut_raw.endswith(("Z", "z")) else cut_raw
                    cut_parsed = datetime.fromisoformat(cut_norm)
                    if cut_parsed.tzinfo is None:
                        raise ValueError("timezone missing")
                    cut_dt = cut_parsed.astimezone(timezone.utc)
            except Exception as err:
                raise Refusal(
                    "sealed_evidence",
                    f"Study filing extraction decision_time_utc ({effective_cutoff}) must be a valid ISO date or timezone-aware UTC timestamp",
                ) from err
            if cut_dt > se_dt:
                raise Refusal(
                    "sealed_evidence",
                    f"Study filing extraction decision_time_utc ({effective_cutoff}) cannot exceed protocol.search_end ({se_dt.isoformat()})",
                )
            # Pass canonical resolved UTC instant downstream so app.extract_filing enforces the exact same instant (W3-RQ8-P1-02).
            effective_cutoff = cut_dt.isoformat()
        region = effective_region
    else:
        granted_bindings = None
        effective_clock = None
    return ctx.actions.extract_filing(
        resource_id=resource_id,
        instrument=instrument,
        fiscal_period=fiscal_period,
        report_type=report_type,
        revision_id=revision_id,
        announced_at=announced_at,
        effective_at=effective_at,
        revision=revision,
        supersedes=supersedes,
        trading_dates=list(trading_dates or ()),
        region=region,
        clock=effective_clock,
        extraction_mode=extraction_mode,
        window_start=window_start,
        decision_time_utc=effective_cutoff,
        resource_bindings=granted_bindings,
    )


def reconcile_subledger_tool(
    ctx,
    kind,
    receipt,
    pit_benchmark_weights=None,
    pit_borrow_by_date=None,
    max_active_industry=None,
    max_active_size=None,
    max_tracking_error=None,
    tracking_error_slack=None,
    industries_by_date=None,
    size_z_by_date=None,
    tol=None,
):
    """Production agent tool for independent index-enhanced / long-short borrow / index futures overlay subledger reconciliation (GAP-Q-05)."""
    kwargs = {}
    if kind == "index_enhanced":
        if pit_benchmark_weights is not None:
            kwargs["pit_benchmark_weights"] = pit_benchmark_weights
        if max_active_industry is not None:
            kwargs["max_active_industry"] = float(max_active_industry)
        if max_active_size is not None:
            kwargs["max_active_size"] = float(max_active_size)
        if max_tracking_error is not None:
            kwargs["max_tracking_error"] = float(max_tracking_error)
        if tracking_error_slack is not None:
            kwargs["tracking_error_slack"] = float(tracking_error_slack)
        if industries_by_date is not None:
            kwargs["industries_by_date"] = industries_by_date
        if size_z_by_date is not None:
            kwargs["size_z_by_date"] = size_z_by_date
    if kind == "borrowable_long_short" and pit_borrow_by_date is not None:
        kwargs["pit_borrow_by_date"] = pit_borrow_by_date
    if tol is not None:
        kwargs["tol"] = float(tol)
    return ctx.actions.reconcile_subledger(kind, receipt, **kwargs)


def tools():
    from raqs.candidates import input_schema

    return [
        Tool(
            "account.audit",
            "Deterministically reconcile all recorded fills/account rows, prices, declared cash charges and rebalance risk. The annual_cash_charges section includes annual components, tax and slippage rate breakdowns and the sum of daily charge rates on changing equity. Charges are modeled account expenses. No new experiment. Numeric consistency does not prove strategy quality; IC is outside this audit.",
            object_schema({"artifact_id": {"type": "string"}}, ("artifact_id",)),
            audit,
            kinds=frozenset({"workspace", "research", "learning"}),
            deferred=frozenset({"workspace"}),
            inspection=True,
        ),
        Tool(
            "backtest.run",
            "Backtest a trading strategy after costs: run a declared factor/transform/regression/composition/portfolio candidate through the native engine, with frozen objectives, costs and user constraints. Inspect actual fills, fits and constraint outcomes.",
            input_schema(),
            run,
            kinds=frozenset({"research"}),
        ),
        Tool(
            "method.custom",
            custom_method_text(),
            object_schema(
                {
                    "layer": {"enum": sorted(LAYERS)},
                    "code": {"type": "string", "minLength": 20, "maxLength": 20000},
                    "description": {"type": "string", "minLength": 1, "maxLength": 1000, "description": "What the method does and when it applies, for a reader"},
                    "parameters": {"type": "object", "description": "Passed to every call as parameters"},
                },
                ("layer", "code", "description"),
            ),
            custom_method,
            kinds=frozenset({"research"}),
        ),
        Tool(
            "method.save",
            "Propose one of this study's custom methods for every study, when it is a reusable method rather than a fit to this study's "
            "question: it is checked again, then waits for the platform's check and the user's decision. Say what it is good for and "
            "what in this study shows it works.",
            object_schema(
                {
                    "method_id": {"type": "string", "pattern": r"^art-[0-9a-f]{24}$"},
                    "name": {"type": "string", "minLength": 2, "maxLength": 80, "description": "A short name for the method"},
                    "why": {"type": "string", "minLength": 1, "maxLength": 2000, "description": "What it is good for, and the evidence in this study"},
                },
                ("method_id", "name", "why"),
            ),
            save_method,
            kinds=frozenset({"research"}),
        ),
        Tool(
            "optimize.search",
            "Execute bounded grid/random numerical search over numeric substitutions, retaining all attempts.",
            object_schema(
                {
                    "expression_template": {"type": "string"},
                    "parameters": {"type": "object"},
                    "candidate": {"type": "object"},
                    "algorithm": {"enum": ["grid", "random", "tpe"]},
                    "max_candidates": {"type": "integer", "minimum": 1, "maximum": 30},
                    "seed": {"type": "integer"},
                    "purpose": {"enum": ["factor", "backtest"]},
                },
                ("expression_template", "parameters"),
            ),
            optimize,
            "optimization",
            kinds=frozenset({"research"}),
        ),
        Tool(
            "backtest.stress",
            "Re-run a completed search backtest under real 1.0x/1.5x/2.0x transaction cost multipliers, +1 bar execution delay, and optional AUM capacity scaling, reconciling every scenario through reconcile_internal.",
            object_schema(
                {
                    "artifact_id": {"type": "string"},
                    "multipliers": {"type": "array", "items": {"type": "number", "minimum": 0.5, "maximum": 5.0}},
                    "delay_bars": {"type": "array", "items": {"type": "integer", "minimum": 0, "maximum": 5}},
                    "capacity_scales": {"type": "array", "items": {"type": "number", "exclusiveMinimum": 0}},
                },
                ("artifact_id",),
            ),
            stress,
            kinds=frozenset({"workspace", "research"}),
            deferred=frozenset({"workspace"}),
        ),
        Tool(
            "filing.extract",
            "Deterministically extract PIT-aligned structured numeric fields and verbatim citations from a Library filing resource (enforcing zero LLM temporal leakage).",
            object_schema(
                {
                    "resource_id": {"type": "string"},
                    "instrument": {"type": "string"},
                    "fiscal_period": {"type": "string"},
                    "report_type": {"type": "string"},
                    "revision_id": {"type": "string"},
                    "announced_at": {"type": "string"},
                    "effective_at": {"type": "string"},
                    "revision": {"type": "string"},
                    "supersedes": {"type": "string"},
                    "trading_dates": {"type": "array", "items": {"type": "string"}},
                    "region": {"enum": ["cn", "us"]},
                    "extraction_mode": {"type": "string"},
                    "window_start": {"type": "string"},
                    "decision_time_utc": {"type": "string"},
                },
                ("resource_id", "instrument", "fiscal_period", "report_type", "revision_id", "announced_at", "effective_at"),
            ),
            extract_filing_tool,
            kinds=frozenset({"workspace", "research"}),
            deferred=frozenset({"workspace"}),
        ),
        Tool(
            "subledger.reconcile",
            "Independently reconcile an index_enhanced, borrowable_long_short, or index_futures_overlay sub-ledger receipt with cash/margin/tax conservation checks.",
            object_schema(
                {
                    "kind": {"enum": ["index_enhanced", "borrowable_long_short", "index_futures_overlay"]},
                    "receipt": {"type": "object"},
                    "pit_benchmark_weights": {"type": "object"},
                    "pit_borrow_by_date": {"type": "object"},
                    "max_active_industry": {"type": "number"},
                    "max_active_size": {"type": "number"},
                    "max_tracking_error": {"type": "number"},
                    "tracking_error_slack": {"type": "number"},
                    "industries_by_date": {"type": "object"},
                    "size_z_by_date": {"type": "object"},
                    "tol": {"type": "number"},
                },
                ("kind", "receipt"),
            ),
            reconcile_subledger_tool,
            kinds=frozenset({"workspace", "research"}),
            deferred=frozenset({"workspace"}),
        ),
    ]
