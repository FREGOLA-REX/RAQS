"""Transaction-costed quantile accounts through the canonical numerical engine."""

from copy import copy

from raqs.allocation import validate_allocation
from raqs.candidates import resolve
from raqs.contracts import QuantilePortfolioSpec, Refusal, digest
from raqs.provenance import preserve_source
from raqs.research import ready_request
from raqs.strategies import configuration


def run(ctx, candidate=None, candidate_ref=None, overrides=None, groups=None):
    ready_request(ctx)
    candidate = resolve(ctx, candidate, candidate_ref, overrides)
    count = ctx.request.protocol.factor_diagnostics.groups if groups is None else groups
    QuantilePortfolioSpec(groups=count, group=1)
    if candidate.portfolio.kind != "top_k":
        raise Refusal(
            "group_allocation",
            "Choose the standard equal-weight allocation for quantile accounts; optimized strategy portfolios are separate experiments",
        )
    validate_allocation(candidate, ctx.request.protocol, "group")
    if ctx.request.initial_candidate is not None:
        if configuration(candidate.model_dump()) != configuration(
            ctx.request.initial_candidate.model_dump()
        ) and (ctx.request.candidate_policy == "fixed" or ctx.store.task(ctx.task_id)["experiments"] == 0):
            raise Refusal(
                "candidate_policy", "Retain the specified baseline signal before studying group accounts"
            )
    if (candidate.model != "factor" or candidate.transforms) and "model_training" not in ctx.registry.enabled:
        raise Refusal("feature_closed", "model_training")
    code = preserve_source(ctx.store.root)
    identity = digest(
        {
            "task": ctx.task_id,
            "candidate": candidate.model_dump(),
            "protocol": ctx.request.protocol.model_dump(),
            "groups": count,
            "source": code["source_bundle_sha256"],
        }
    )
    previous_checkpoint = next(
        (
            e["body"]
            for e in reversed(ctx.store.events(ctx.task_id))
            if e["kind"] == "group_portfolio_checkpoint" and e["body"].get("identity") == identity
        ),
        None,
    )
    prior = (
        ctx.store.artifact(previous_checkpoint["artifact_id"], task_id=ctx.task_id)
        if previous_checkpoint
        else {}
    )
    if prior.get("finished"):
        return response(previous_checkpoint["artifact_id"], prior)
    results, observations = list(prior.get("results", [])), list(prior.get("daily", []))
    from raqs.backtest import check_expressions

    check_expressions(ctx.datasets, ctx.request.dataset, candidate)
    measurements = [f"groups:{identity}:{number}" for number in range(len(results) + 1, count + 1)]
    ctx.check_experiment_capacity("screening", measurements)
    for number in range(len(results) + 1, count + 1):
        ctx.check_stop()
        group_context = copy(ctx)
        group_context.measurement = f"groups:{identity}:{number}"
        group_context.reserve_experiment("screening")
        result = ctx.engine.run(
            ctx.task_id,
            ctx.request.dataset,
            ctx.request.protocol,
            candidate,
            purpose="group",
            group_selection=QuantilePortfolioSpec(groups=count, group=number),
            cancelled=ctx.stopped,
        )
        receipt = ctx.store.artifact(result["artifact_id"], task_id=ctx.task_id)
        if receipt["versions"]["source_bundle_sha256"] != code["source_bundle_sha256"]:
            raise Refusal(
                "group_code_changed",
                "All quantile accounts must use the same frozen numerical source and dependency bundle",
            )
        results.append(
            {
                "group": number,
                "run_id": result["run_id"],
                "artifact_id": result["artifact_id"],
                "metrics": result["metrics"],
                "risk_audit": result["risk_audit"],
            }
        )
        previous = ctx.request.protocol.initial_cash
        for row in receipt["daily"]:
            observations.append(
                {
                    "group": number,
                    "date": row["date"],
                    "net_value": row["account"] / ctx.request.protocol.initial_cash,
                    "net_return": row["account"] / previous - 1,
                }
            )
            previous = row["account"]
        checkpoint = ctx.store.put(
            {"results": list(results), "daily": list(observations), "finished": False},
            kind="factor_portfolio_checkpoint",
            task_id=ctx.task_id,
            refs=[r["artifact_id"] for r in results],
        )
        ctx.store.event(
            ctx.task_id, "group_portfolio_checkpoint", {"identity": identity, "artifact_id": checkpoint}
        )
    receipt = ctx.store.artifact(results[-1]["artifact_id"], task_id=ctx.task_id)
    body = {
        "groups": count,
        "candidate": candidate.model_dump(),
        "protocol": ctx.request.protocol.model_dump(),
        "dataset": ctx.request.dataset,
        "results": results,
        "daily": observations,
        "finished": True,
        "source": receipt["source"],
        "versions": receipt["versions"],
        "definitions": {
            "allocation": "Independent long-only equal-weight quantile accounts; cash retained under the frozen single-name cap, lot rounding and unavailable open-time instruments",
            "timing": "Close-time portfolio signals (including any declared min_signal) determine quantile thresholds; next-open universe and exchange rules determine execution",
            "fees": "The same declared native exchange fees and slippage charges as strategy backtests",
            "selection": "Ties are not split by symbol; insufficient distinct quantiles produce an empty intended group",
            "comparison": "No funded long-short account or cost-free spread is inferred; groups are diagnostics, not strategy-selection candidates",
        },
    }
    ref = ctx.store.put(
        body, kind="factor_portfolios", task_id=ctx.task_id, refs=[r["artifact_id"] for r in results]
    )
    ctx.store.event(ctx.task_id, "group_portfolio_checkpoint", {"identity": identity, "artifact_id": ref})
    return response(ref, body)


def response(ref, body):
    count, results = body["groups"], body["results"]
    preview = [
        {
            "group": row["group"],
            "run_id": row["run_id"],
            "artifact_id": row["artifact_id"],
            "metrics": {
                key: row["metrics"].get(key)
                for key in ("net_return", "max_drawdown", "sharpe", "total_execution_cost", "order_count")
            },
            "constraints_compliant": row["risk_audit"]["compliant"],
            "breach_count": row["risk_audit"].get("breach_count", len(row["risk_audit"]["breaches"])),
        }
        for row in results[:8]
    ]
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "groups": count,
        "results": preview,
        "available_sections": ["results", "daily", "definitions"],
        "definitions": body["definitions"],
    }
