"""One-time assisted definitions over the existing Host and immutable task events."""

from __future__ import annotations

from raqs.contracts import (
    Protocol,
    Refusal,
    ResearchDefinition,
    TaskRequest,
    describe_sell_tax,
    digest,
    market_conventions,
    parse_request,
)


def measurement(request: TaskRequest, source: dict | None = None) -> dict:
    """What a study's measurement means operationally, stated from the engine's own implementation (factors.py
    forward_labels and diagnose, allocation.standard_target_weight, the Qlib and Cerebro execution accounts), so an
    agent never has to infer label, window or execution semantics from other studies' artifacts. `source` may be
    either the dataset's full metadata dict (preferred, carrying source + attributes + quality) or its raw `source`
    dict: its clock, adjustment factors, unadjusted names, and authoritative field-level membership provenance."""
    meta = source if isinstance(source, dict) and isinstance(source.get("source"), dict) else {"source": source or {}}
    raw_source = meta["source"]
    clock, adjusted, unadjusted = raw_source.get("clock"), bool(raw_source.get("adjustment_factors")), raw_source.get("unadjusted_instruments") or []
    p = request.protocol
    h = p.horizon
    minute = (clock or {}).get("timeframe") == "minute"
    step = f"{(clock or {}).get('compression', 1)}-minute bar" if minute else "trading day"
    steps = f"{step}s"
    from raqs.allocation import investment_target
    from raqs.slippage import describe_tiers
    from raqs.universe import membership_sampling_fact, point_in_time_universe_enabled

    cap = investment_target(p)
    pit_universe = point_in_time_universe_enabled(meta)
    sampling_fact = membership_sampling_fact(meta, "member") if p.universe.require_member else None
    fill = "the next bar's open" if minute and p.execution.price == "next_open" else p.execution.price
    return {
        "signal_time": f"A signal on {step} t uses data up to the close of {step} t.",
        **({"first_formation": f"No portfolio forms before {p.first_formation[:10]}, so every rule compared starts on the same {step} whatever its lookback."} if p.first_formation else {}),
        "rebalance_calendar": "Schedules select execution bars, not signal dates. Week/month/quarter/year anchors use the frozen snapshot calendar, then keep dates inside the evaluation window; bar/session intervals count from its start. Whatever the schedule, the portfolio forms on the first bar of the window whose decision has a signal for an eligible stock (and on which the schedule's condition holds); the schedule sets the rebalances after it. Signals use the prior bar's close. Calendar gaps are not filled with invented sessions.",
        "execution_budget": {"per_numerical_run_seconds": request.budget.wall_seconds, "experiment_slots": request.budget.experiments, "scope": "The time limit applies to each factor or backtest run separately, not to the study as a whole."},
        "prices": (
            "Prices are back-adjusted for dividends and splits from listing, so returns include them and no adjusted price depends on later events; "
            "$factor is the adjustment factor, $close/$factor the traded price, and lots round in traded shares. "
            "Dividends are reinvested gross: the dividend tax by holding period (20% within a month, 10% within a year) is not charged."
            + (f" These names have no adjustment factors and are as traded, so a dividend or split inside the period reads as a price move: {', '.join(unadjusted)}." if unadjusted else "")
            if adjusted
            else "Prices are as traded; this dataset records no dividends or splits."
        ),
        "expressions": (
            "Expressions are computed from the dataset's first bar, so windows reach back across split boundaries into "
            f"earlier history, never forward. Rolling operators (Mean, Std, Sum, Max and the like) use the observations "
            f"they have: in the dataset's first N-1 {steps}, and after a name lists or resumes from a suspension inside it, a window is partial, not missing. A ratio with a zero "
            "denominator is not finite, and names without a finite signal are never selected."
        ),
        "attributes": (
            "Attribute fields ($industry, $market_cap, custom factors) take the latest version known at the decision time. "
            "Custom factors record every day, so a day the factor gave no value has no signal; it never inherits an earlier one."
        ),
        "min_signal": (
            "A minimum signal holds only names whose final signal (after its processing and model; with neither, the "
            "expression's value) reaches the threshold; a name below it is never bought, even when fewer than the number "
            "of holdings qualify."
        ),
        "label": f"Forward return for horizon {h}: open(t+{h + 1}) / open(t+1) - 1 over {steps} (next open to horizon+1 open).",
        "label_window": f"Labels use prices inside their own split only: the last {h + 1} {steps} of a split have no label and are never completed from the next split.",
        "factor_evaluation": "IC and factor diagnostics use the finite signals of the frozen eligible universe, before any portfolio filter.",
        **(
            {
                "membership": (
                    f"The universe is the index's members on each day ({sampling_fact['disclosure']}): "
                    "a name counts only while it is a member."
                )
            }
            if p.universe.require_member and sampling_fact is not None
            else {"membership": "Index membership is not required: every name the snapshot ever sampled as a member counts on every day, including before it joined, so the universe knows which names the index later chose (survivorship look-ahead)."}
            if pit_universe
            else {}
        ),
        "execution": (
            f"Orders are formed from the prior {step}'s close and filled at {fill}; long only; sells before buys; "
            + (
                f"each trade is charged {p.fee_bps:g} bps fee plus {describe_tiers(p.slippage_tiers, p.slippage_bps)} (the first tier a name meets on the order's session, point in time), plus {p.execution.price_slippage_bps:g} bps price slippage; "
                if p.slippage_tiers
                else f"each trade is charged {p.fee_bps + p.slippage_bps:g} bps (fee {p.fee_bps:g} + slippage {p.slippage_bps:g}) plus {p.execution.price_slippage_bps:g} bps price slippage; "
            )
            + (f"sells also pay {describe_sell_tax(p.sell_tax, p.sell_tax_bps)}; " if p.sell_tax == "a_share" or p.sell_tax_bps else "no sell-side tax (stamp duty) is charged; ")
            + f"fills are capped at {p.execution.volume_participation:g} of bar volume in lots of {p.trade_unit}"
            + (
                f"; each fill also pays market impact of {p.execution.impact_cost:g} x sqrt(fill value / bar value) of its value ({p.execution.impact_calibration})."
                if p.execution.impact_cost and p.execution.impact_model == "sqrt_adv"
                else f"; each fill also pays market impact of {p.execution.impact_cost:g} x (fill value / bar value)^2 of its value."
                if p.execution.impact_cost
                else "; no market impact is charged."
            )
            + (f" Each order also pays what a custom cost model written in the study ({p.custom_costs.method}) charges it, on top of these." if p.custom_costs else "")
        ),
        "price_limits": (
            "A-share daily limits by board from the previous session's close, rounded to the fen: main board 10% (ST 5%, 10% from 2025-07-07), ChiNext 20% from 2020-08-24, STAR 20%, Beijing 30%; "
            "a buy cannot fill at or above limit-up, a sell at or below limit-down; each side is judged alone, so a holding at limit-up can be sold. "
            "The first days after a listing and the delisting period, which have no limit, are judged at the board's limit. "
            "Every name trades in lots of the trade unit, so the STAR Market's 200-share minimum buy is not modelled."
            if p.price_limits == "a_share"
            else f"A flat {p.limit_threshold:g} daily limit from the previous session's close: a buy cannot fill at or above it, a sell at or below its negative; each side is judged alone."
            if p.limit_threshold is not None
            else "No daily price limits."
        ),
        "settlement": (
            "A-share T+1: shares bought in a session can be sold from the next session; a sell may close a whole holding including its odd lot."
            if p.region == "cn"
            else "Shares bought in a session can be sold in the same session."
        ),
        "portfolio_top_k": f"Native top_k targets min({p.max_weight:g}, {cap:g} / top_k) of equity per selected name; when fewer names have valid signals the rest stays in cash.",
        "against_the_universe": (
            (f"The benchmark is the instrument {p.benchmark}." if p.benchmark else "The benchmark is the equal-weight universe: each bar's return of the names eligible that bar, equally weighted, close to close.")
            + " Its daily returns are a run's `bench`, compounded over the same days as the strategy; return against it = "
            "(1 + net return) / (1 + benchmark return) - 1, which the platform reports beside every figure."
        ),
        "splits": (
            f"Search {p.search_start}..{p.search_end}; acceptance {p.accept_start}..{p.accept_end} is sealed: "
            "only the one sealed evaluation of a nominated candidate replays there."
        ),
    }


def definition_event(store, task_id):
    return next((e["body"] for e in store.events(task_id) if e["kind"] == "research_defined"), None)


def effective_request(store, task_id):
    task = store.task(task_id)
    event = definition_event(store, task_id)
    if event is None:
        return parse_request(task["request"])
    body = store.artifact(event["artifact_id"], task_id=task_id)
    if (
        body["initial_request_sha256"] != digest(task["request"])
        or digest(body["request"]) != event["request_sha256"]
    ):
        raise Refusal("research_definition_changed", "Effective research definition integrity failed")
    return TaskRequest.model_validate(body["request"])


def ready_request(ctx):
    ctx.request = effective_request(ctx.store, ctx.task_id)
    if isinstance(ctx.request, TaskRequest) and ctx.request.auto_fields:
        raise Refusal(
            "research_definition_required",
            "Prepare and freeze research.define before any numerical experiment",
        )
    return ctx.request


def tighter_universe(base, proposed):
    for name in ("require_member", "exclude_st", "require_tradable"):
        if getattr(base, name) and not getattr(proposed, name):
            raise Refusal("research_definition_boundary", f"Cannot relax the declared {name} rule")
    if base.symbols and (not proposed.symbols or not set(proposed.symbols) <= set(base.symbols)):
        raise Refusal("research_definition_boundary", "Cannot expand declared symbols")
    if not set(base.exclude_symbols) <= set(proposed.exclude_symbols):
        raise Refusal("research_definition_boundary", "Cannot remove declared symbol exclusions")
    if base.industries and (not proposed.industries or not set(proposed.industries) <= set(base.industries)):
        raise Refusal("research_definition_boundary", "Cannot expand declared industry scope")
    if base.min_market_cap is not None and (
        proposed.min_market_cap is None or proposed.min_market_cap < base.min_market_cap
    ):
        raise Refusal("research_definition_boundary", "Cannot relax declared minimum capitalization")


def tighter_portfolio(base, proposed):
    if base is None:
        return
    if proposed is None:
        raise Refusal("research_definition_boundary", "Cannot remove the existing user portfolio envelope")
    for name, sign in (
        ("min_investment", 1),
        ("target_return", 1),
        ("max_investment", -1),
        ("max_turnover", -1),
        ("max_tracking_error", -1),
        ("beta_min", 1),
        ("beta_max", -1),
        ("active_industry_max", -1),
        ("active_size_max", -1),
    ):
        old, new = getattr(base, name), getattr(proposed, name)
        if old is not None and (new is None or sign * new < sign * old):
            raise Refusal("research_definition_boundary", f"Cannot relax portfolio {name}")
    if proposed.investment_tolerance > base.investment_tolerance:
        raise Refusal("research_definition_boundary", "Cannot increase the user's execution tolerance")
    for name, sign in (("industry_max", -1), ("industry_min", 1)):
        for industry, bound in getattr(base, name).items():
            new = getattr(proposed, name).get(industry)
            if new is None or sign * new < sign * bound:
                raise Refusal("research_definition_boundary", "Cannot relax a declared industry bound")


def define(ctx, **arguments):
    proposal = ResearchDefinition.model_validate(arguments)
    initial = TaskRequest.model_validate(ctx.store.task(ctx.task_id)["request"])
    changes = proposal.model_dump(exclude_unset=True)
    protocol_changes = changes.pop("protocol_updates", {})
    rationale, refs = changes.pop("rationale"), changes.pop("evidence_refs")
    if not initial.auto_fields:
        raise Refusal("research_definition_frozen", "This task already has a fixed research definition")
    outside = sorted((set(changes) | set(protocol_changes)) - set(initial.auto_fields))
    if outside:
        # Which keys, and which this study left open (finding 93).
        raise Refusal(
            "research_definition_field",
            f"This study left these fields to define: {', '.join(initial.auto_fields)}; not {', '.join(outside)}. Define only those, at the top level or in protocol_updates as they belong",
        )
    for ref in refs:
        ctx.evidence(ref)
    if protocol_changes.get("search_start", initial.protocol.search_start) < initial.protocol.search_start:
        raise Refusal(
            "research_definition_boundary",
            "Automatic preparation cannot expand the initial price-access window",
        )
    fields = initial.protocol.model_dump()
    # A universe left to preparation takes the market's membership rule unless its definition sets one (§221).
    conventions = (
        market_conventions(ctx.datasets.metadata(initial.dataset), {"universe": protocol_changes.get("universe") or {}}, ("universe",))
        if "universe" in initial.auto_fields
        else {}
    )
    for key, value in {**protocol_changes, **conventions}.items():
        if (
            key in {"universe", "portfolio_constraints", "factor_diagnostics"}
            and isinstance(value, dict)
            and isinstance(fields.get(key), dict)
        ):
            fields[key] = {**fields[key], **value}
        else:
            fields[key] = value
    protocol = Protocol.model_validate(fields)
    if (
        protocol.search_start < initial.protocol.search_start
        or protocol.search_end != initial.protocol.search_end
    ):
        raise Refusal(
            "research_definition_boundary",
            "Automatic preparation cannot expand the initial price-access window",
        )
    tighter_universe(initial.protocol.universe, protocol.universe)
    tighter_portfolio(initial.protocol.portfolio_constraints, protocol.portfolio_constraints)
    from raqs.evidence import sanitize_dataset_metadata_for_cutoff
    from raqs.universe import check_pit_requirements

    metadata, _, _ = sanitize_dataset_metadata_for_cutoff(
        ctx.datasets,
        initial.dataset,
        str(protocol.search_end),
        region=protocol.region,
        require_nonempty=False,
    )
    check_pit_requirements(metadata, protocol=protocol)
    required = {
        field
        for rule, field in (
            (protocol.universe.require_member, "member"),
            (protocol.universe.exclude_st, "st"),
            (protocol.universe.require_tradable, "tradable"),
            (bool(protocol.universe.industries), "industry"),
            (protocol.universe.min_market_cap is not None, "market_cap"),
        )
        if rule
    }
    provided = set((metadata.get("attributes") or {}).get("fields", []))
    if not required <= provided:
        raise Refusal(
            "research_definition_data",
            f"The chosen universe needs unavailable historical fields: {sorted(required - provided)}",
        )
    if protocol.search_start not in metadata["dates"]:
        raise Refusal("research_definition_calendar", "Choose an observed session for the research start")
    request = TaskRequest.model_validate(
        {**initial.model_dump(), **changes, "protocol": protocol.model_dump(), "auto_fields": []}
    )
    if request.metric == "auto" or request.auto_fields:
        raise Refusal("research_definition_metric", "Choose a concrete primary metric before freezing")
    body = {
        "initial_request_sha256": digest(initial),
        # In the form its digest is taken in: a float field left at an integer default reads 1.0 there, not 1.
        "request": request.model_dump(mode="json"),
        "rationale": rationale,
        "evidence_refs": refs,
        "changed_fields": sorted(set(changes) | set(protocol_changes)),
        **({"market_conventions": conventions} if conventions else {}),
    }
    ref = ctx.store.put(body, kind="research_definition", task_id=ctx.task_id, refs=list(refs))
    chosen = ctx.store.freeze_research_definition(ctx.task_id, ref, digest(initial), digest(request))
    ctx.request = effective_request(ctx.store, ctx.task_id)
    return {
        "artifact_id": chosen,
        "evidence_ref": chosen,
        "definition_state": "frozen",
        "metric": ctx.request.metric,
        "direction": ctx.request.direction,
        "protocol": ctx.request.protocol.model_dump(),
        "objective_function": ctx.request.objective_function.model_dump()
        if ctx.request.objective_function
        else None,
        "rationale": ctx.store.artifact(chosen)["rationale"],
        **({"market_conventions": conventions, "conventions_note": "The universe takes index members on each day, so no name counts before it joined: its definition did not set membership. Say so to the user."} if conventions else {}),
    }
