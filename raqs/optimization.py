"""Bounded numerical search with checkpoints in the existing task/artifact owner."""

from __future__ import annotations

import copy
import hashlib
import math
import random
import string
from itertools import product
from pathlib import Path

import joblib

from raqs.contracts import Candidate, Refusal, SearchPolicySpec, canonical, digest
from raqs.objectives import evaluate
from raqs.provenance import preserve_source


def search(
    ctx,
    expression_template,
    parameters,
    candidate=None,
    algorithm="grid",
    max_candidates=6,
    seed=0,
    purpose="backtest",
    *,
    runner,
):
    policies = [a for a in ctx.bound_assets if a["asset"]["kind"] == "optimizer"]
    if policies:
        policy = policies[-1]["asset"]["content"]
        algorithm = policy.get("algorithm", algorithm)
        max_candidates = min(max_candidates, policy.get("max_candidates", max_candidates))
        parameters = {**policy.get("parameters", {}), **parameters}
    if algorithm not in {"grid", "random", "tpe"} or not 1 <= max_candidates <= 30:
        raise Refusal("search_policy", "Choose bounded grid, random or TPE search")
    SearchPolicySpec.model_validate(
        {"algorithm": algorithm, "parameters": parameters, "max_candidates": max_candidates}
    )
    if not parameters or any(
        not isinstance(values, list) or not values or len(values) > 30 for values in parameters.values()
    ):
        raise Refusal("search_space", "Each field needs a bounded nonempty choice list")
    keys = sorted(parameters)
    if any(
        len(key.split(".")) > 5
        or any(
            (not part.isidentifier() and not part.isdigit()) or part.startswith("_")
            for part in key.split(".")
        )
        for key in keys
    ):
        raise Refusal("search_parameter", "Use candidate field paths or numeric formula placeholders")
    count = math.prod(len(parameters[key]) for key in keys)
    if count > 10000:
        raise Refusal("search_space", "Search space exceeds 10,000 configurations")
    placeholders = set()
    for _, field, format_spec, conversion in string.Formatter().parse(expression_template):
        if field is not None:
            if field not in parameters or not field.isidentifier() or format_spec or conversion:
                raise Refusal("search_template", "Use plain declared numeric placeholders")
            placeholders.add(field)
    base = copy.deepcopy(candidate or {})
    identity = digest(
        {
            "task": ctx.task_id,
            "expression": expression_template,
            "parameters": parameters,
            "candidate": base,
            "algorithm": algorithm,
            "maximum": max_candidates,
            "seed": seed,
            "purpose": purpose,
            "code": preserve_source(ctx.store.root)["source_bundle_sha256"],
        }
    )
    previous = next(
        (
            e["body"]
            for e in reversed(ctx.store.events(ctx.task_id))
            if e["kind"] == "optimization_checkpoint" and e["body"].get("search_identity") == identity
        ),
        None,
    )
    checkpoint = ctx.store.artifact(previous["artifact_id"], task_id=ctx.task_id) if previous else {}
    if checkpoint.get("finished"):
        return response(
            checkpoint["artifact_id"] if "artifact_id" in checkpoint else previous["artifact_id"],
            checkpoint,
            cached=True,
        )
    results = checkpoint.get("results", [])
    seen = {digest(row["parameters"]) for row in results}
    study, state_type = None, None
    if algorithm == "tpe":
        import optuna
        from optuna.trial import TrialState

        if any(
            value is not None and type(value) not in {str, int, float, bool}
            for values in parameters.values()
            for value in values
        ):
            raise Refusal(
                "search_distribution", "TPE categories must be scalar; use nested paths for structured fields"
            )
        state_type = TrialState
        optuna.logging.set_verbosity(optuna.logging.WARNING)
        if checkpoint.get("sampler_file"):
            path = Path(checkpoint["sampler_file"]).resolve()
            if (
                not path.is_relative_to(ctx.store.root / "optimizers")
                or hashlib.sha256(path.read_bytes()).hexdigest() != checkpoint["sampler_sha256"]
            ):
                raise Refusal("optimizer_state_changed", "Optimizer checkpoint integrity failed")
            study = joblib.load(path)
        else:
            study = optuna.create_study(
                direction="maximize",
                sampler=optuna.samplers.TPESampler(
                    seed=seed, n_startup_trials=min(5, max(1, max_candidates // 3))
                ),
            )

    def proposals():
        target = min(max_candidates, count)
        pending = checkpoint.get("pending_parameters")
        if pending is not None and digest(pending) not in seen and len(seen) < target:
            if study is not None:
                # The old sampler trial remains FAIL as recorded. Finish its admitted measurement through a new
                # fixed-parameter trial before asking for another point; Context keeps that measurement's one slot.
                study.enqueue_trial(pending)
                trial = study.ask()
                values = {key: trial.suggest_categorical(key, parameters[key]) for key in keys}
                if values != pending:
                    raise Refusal("optimizer_checkpoint", "The resumed sampler did not preserve the interrupted proposal")
                yield values, trial
            else:
                yield pending, None
        if study is not None:
            for _ in range(max(0, target * 20 - len(study.trials))):
                ctx.check_stop()
                if len(seen) >= target:
                    return
                trial = study.ask()
                values = {key: trial.suggest_categorical(key, parameters[key]) for key in keys}
                if digest(values) in seen:
                    study.tell(trial, state=state_type.PRUNED)
                    continue
                yield values, trial
        else:
            values = list(product(*(parameters[key] for key in keys)))
            if algorithm == "random":
                random.Random(seed).shuffle(values)
            for row in values:
                params = dict(zip(keys, row))
                if digest(params) not in seen and len(seen) < target:
                    yield params, None

    stop_reason = "declared_candidate_limit"
    for params, trial in proposals():
        ctx.check_stop()
        try:
            if any(type(params[key]) not in {int, float} for key in placeholders):
                raise Refusal("search_value", "Formula substitutions must be numeric")
            spec = {
                **copy.deepcopy(base),
                "name": f"search-{digest(params)[:8]}",
                "expression": expression_template.format(**params),
            }
            for key, value in params.items():
                parts = key.split(".")
                if parts[0] not in Candidate.model_fields:
                    if key in placeholders:
                        continue
                    raise Refusal(
                        "search_parameter_unbound", f"Parameter {key} changes neither formula nor candidate"
                    )
                owner = spec
                for part in parts[:-1]:
                    if isinstance(owner, (list, tuple)):
                        owner = owner[int(part)]
                    else:
                        if owner.get(part) is None:
                            owner[part] = {}
                        owner = owner[part]
                if isinstance(owner, list):
                    owner[int(parts[-1])] = value
                else:
                    owner[parts[-1]] = value
            measurement = f"search:{identity}:{digest(params)}"
            trial_context = copy.copy(ctx)
            trial_context.measurement = measurement
            result = runner(trial_context, spec, purpose=purpose)
            result["objective"] = evaluate(ctx.request, result["metrics"], result.get("risk_audit"))
            row = {"parameters": params, **result}
        except Refusal as error:
            if error.code in {"experiment_budget", "round_experiment_budget", "round_budget_unclassified", "experiment_reservation_legacy"}:
                if trial is not None:
                    study.tell(trial, state=state_type.PRUNED)
                stop_reason = "numerical_experiment_budget"
                break
            if error.code in {"cancelled", "paused", "wall_budget"}:
                if trial is not None:
                    study.tell(trial, state=state_type.FAIL)
                save(
                    ctx,
                    identity,
                    results,
                    algorithm,
                    purpose,
                    policies,
                    study,
                    finished=False,
                    stop_reason=error.code,
                    pending_parameters=params,
                )
                raise
            row = {"parameters": params, "error": {"code": error.code, "detail": error.detail}}
        except (ValueError, TypeError, KeyError, IndexError) as error:
            row = {"parameters": params, "error": {"code": "candidate_invalid", "detail": str(error)}}
        results.append(row)
        seen.add(digest(params))
        if trial is not None:
            if row.get("objective", {}).get("feasible"):
                study.tell(trial, row["objective"]["value"])
            else:
                study.tell(trial, state=state_type.FAIL)
        save(ctx, identity, results, algorithm, purpose, policies, study, finished=False, stop_reason=None)
    if (
        study is not None
        and len(results) < min(max_candidates, count)
        and stop_reason != "numerical_experiment_budget"
    ):
        stop_reason = "unique_proposal_limit"
    artifact, body = save(
        ctx, identity, results, algorithm, purpose, policies, study, finished=True, stop_reason=stop_reason
    )
    return response(artifact, body, cached=False)


def save(ctx, identity, results, algorithm, purpose, policies, study, *, finished, stop_reason, pending_parameters=None):
    valid = [r for r in results if r.get("objective", {}).get("feasible")]
    best = max(valid, key=lambda r: r["objective"]["value"]) if valid else None
    body = {
        "search_identity": identity,
        "algorithm": algorithm,
        "purpose": purpose,
        "metric": ctx.request.metric,
        "direction": ctx.request.direction,
        "objective_function": ctx.request.objective_function.model_dump()
        if ctx.request.objective_function
        else None,
        "results": list(results),
        "best_run_id": best["run_id"] if best else None,
        "finished": finished,
        "stop_reason": stop_reason,
        "pending_parameters": pending_parameters,
        "optimizer_versions": [{"id": a["id"], "version": a["version"]} for a in policies],
    }
    if study is not None:
        directory = ctx.store.root / "optimizers" / identity
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"checkpoint-{len(study.trials)}-{'final' if finished else 'partial'}.joblib"
        joblib.dump(study, path)
        body.update(
            sampler_file=str(path),
            sampler_sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
            sampler_trials=[
                {"number": t.number, "parameters": t.params, "state": t.state.name, "value": t.value}
                for t in study.trials
            ],
        )
    artifact = ctx.store.put(
        body,
        kind="optimization",
        task_id=ctx.task_id,
        refs=[r["artifact_id"] for r in results if r.get("artifact_id")],
    )
    ctx.store.event(
        ctx.task_id,
        "optimization_checkpoint",
        {
            "search_identity": identity,
            "artifact_id": artifact,
            "attempts": len(results),
            "finished": finished,
        },
    )
    return artifact, body


def response(artifact, body, *, cached):
    preview, size = [], 0
    for row in body["results"][:8]:
        item = {
            key: value
            for key, value in row.items()
            if key in {"parameters", "run_id", "artifact_id", "metrics", "objective", "error"}
        }
        if "risk_audit" in row:
            risk = row["risk_audit"]
            item["risk_audit"] = {key: value for key, value in risk.items() if key.endswith("compliant")}
            item["risk_audit"].update(
                breach_count=risk.get("breach_count", len(risk.get("breaches", []))), breach_preview=risk.get("breaches", [])[:3]
            )
        for name, value in list(item.get("parameters", {}).items()):
            if len(canonical(value)) > 1000:
                item["parameters"] = {
                    **item["parameters"],
                    name: {
                        "projection": "summary_only",
                        "entries": len(value) if isinstance(value, (list, dict)) else None,
                    },
                }
        length = len(canonical(item))
        if size + length > 10000:
            break
        preview.append(item)
        size += length
    return {
        "artifact_id": artifact,
        "evidence_ref": artifact,
        "metric": body["metric"],
        "candidates": preview,
        "candidate_count": len(body["results"]),
        "best_run_id": body["best_run_id"],
        "cached_search": cached,
        "best_candidate_ref": body["best_run_id"],
        "preview_count": len(preview),
        "stop_reason": body["stop_reason"],
        "available_sections": ["results", "sampler_trials"],
        "selection_scope": "search",
    }
