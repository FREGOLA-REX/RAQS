"""Resolve granted strategy definitions without copying large feature sets into models."""

import copy

from raqs.contracts import Candidate, Refusal, canonical, digest
from raqs.tools import object_schema


def input_schema():
    schema = object_schema(
        {
            "candidate": Candidate.model_json_schema(),
            "candidate_ref": {"type": "string"},
            "overrides": {"type": "object"},
        }
    )
    schema["oneOf"] = [{"required": ["candidate"]}, {"required": ["candidate_ref"]}]
    return schema


def variant_name(base: str, changed: set[str], data: dict) -> str:
    """A variant's name: the family of the strategy it varies (its name before any colon), then its holdings and cadence
    as a table shows them, and any other setting it changed: "20-day momentum: top 10, every 10 sessions, offset 4".
    Without it a variant keeps its parent's name, and a name such as "every 20 trading days" would be wrong on every
    variant of cadence."""
    from raqs.strategies import cadence_short, combination, processing

    family = base.split(":", 1)[0].strip() or base
    words = [f"top {data.get('top_k')}", cadence_short(data)]
    if "expression" in changed:
        words.append(f"signal {data.get('expression')}")
    if "extra_features" in changed:
        words.append(f"{len(data.get('extra_features') or ())} extra features")
    if "composition" in changed:
        words.append(combination(data, 1 + len(data.get("extra_features") or ())) or "the first feature alone")
    if changed & {"processing", "transforms"}:
        words.append(processing(data) or "no processing")
    if "portfolio" in changed:
        words.append(f"{(data.get('portfolio') or {}).get('kind', 'top_k').replace('_', ' ')} portfolio")
    words += sorted(changed - {"rebalance", "rebalance_every", "top_k", "expression", "extra_features", "composition", "processing", "transforms", "portfolio"})
    name = f"{family}: {', '.join(words)}"
    return name if len(name) <= 120 else name[:119] + "…"


def resolve(ctx, candidate=None, candidate_ref=None, overrides=None):
    if (candidate is None) == (candidate_ref is None):
        raise Refusal("candidate_input", "Provide a candidate or one granted candidate reference")
    if candidate_ref:
        body = ctx.evidence(candidate_ref)
        if body.get("asset", {}).get("kind") == "strategy":
            content = body["asset"]["content"]
            ctx.store.event(
                ctx.task_id,
                "asset_consumed",
                {
                    "id": body["id"],
                    "version": body["version"],
                    "via": "candidate_resolution",
                    "purpose": "execution",
                },
            )
        else:
            content = body.get("candidate")
        if not isinstance(content, dict):
            raise Refusal("candidate_reference", "Reference has no granted structured strategy definition")
    else:
        content = candidate
    data = copy.deepcopy(content)
    for key, value in (overrides or {}).items():
        if key not in Candidate.model_fields:
            raise Refusal("candidate_override", f"Unknown candidate field {key}")
        if isinstance(value, dict) and isinstance(data.get(key), dict):
            data[key].update(value)
        else:
            data[key] = value
    changed = {key for key in overrides or {} if key != "name" and data.get(key) != content.get(key)}
    if changed and "name" not in (overrides or {}):
        data["name"] = variant_name(content.get("name", "the strategy"), changed, data)
    result = Candidate.model_validate(data)
    if candidate_ref:
        ctx.store.event(
            ctx.task_id,
            "candidate_resolved",
            {
                "source_ref": candidate_ref,
                "candidate_hash": digest(result),
                "override_fields": sorted(overrides or {}),
            },
        )
        origin = body.get("_asset_origin", {})
        if any(
            a["id"] == origin.get("id") and a["version"] == origin.get("version") for a in ctx.bound_assets
        ):
            ctx.store.event(
                ctx.task_id,
                "asset_consumed",
                {
                    "id": origin["id"],
                    "version": origin["version"],
                    "via": "candidate_resolution",
                    "purpose": "execution",
                },
            )
    return result


def request_view(request) -> dict:
    """A study request as an agent reads it: the starting candidate by its active definition under the protocol. The
    stored draft keeps the full request, so a study starts from exactly it."""
    view = request.model_dump(mode="json")
    if getattr(request, "initial_candidate", None) is not None:
        view["initial_candidate"] = active_definition(request.initial_candidate, request.protocol)
    return view


def summary(candidate):
    data = active_definition(candidate)
    return {
        "name": data["name"],
        "model": data["model"],
        "feature_count": 1 + len(data["extra_features"]),
        "first_features": [data["expression"], *data["extra_features"]][:8],
        "processing": data["processing"],
        "transforms": data["transforms"],
        "regression": data.get("regression"),
        "composition": data["composition"],
        "portfolio": data["portfolio"],
        "content_bytes": len(canonical(data)),
    }


def active_definition(candidate, protocol=None):
    """Replayable method view: dormant DTO defaults are not optimizer constraints. Under a protocol that owns the
    rebalance schedule the candidate's own cadence is one of them, so it is left out rather than read as a rival."""
    candidate = Candidate.model_validate(candidate)
    data = candidate.model_dump(mode="json")
    schedule = protocol.get("rebalance_schedule") if isinstance(protocol, dict) else getattr(protocol, "rebalance_schedule", None)
    if schedule is not None:
        data.pop("rebalance")
        data.pop("rebalance_every")
    if candidate.model != "ridge" and candidate.ridge_alpha == 1:
        data.pop("ridge_alpha")
    if candidate.model != "regression":
        data.pop("regression")
    else:
        spec = candidate.regression
        fields = {
            "algorithm",
            "loss",
            "standardize",
            "target_horizons",
            "refit_every",
            "lookback",
            "weighting",
        } | spec.algorithm_parameters()[spec.algorithm]
        if spec.weighting == "time_decay":
            fields.add("half_life")
        effective_loss = spec.effective_loss
        if effective_loss != "quantile":
            fields.discard("quantile")
        if effective_loss != "huber":
            fields -= {"huber_delta", "huber_quantile"}
        data["regression"] = {key: value for key, value in data["regression"].items() if key in fields}
    if candidate.portfolio.kind == "top_k":
        data["portfolio"] = {"kind": "top_k"}
    if candidate.composition.kind == "first":
        data["composition"] = {"kind": "first"}
    return data
