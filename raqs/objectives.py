"""One frozen objective evaluator: loss direction, normalized terms and hard bounds."""

from raqs.contracts import ObjectiveTerm


def direction(metric, declared="auto"):
    if declared != "auto":
        return declared
    return (
        "minimize"
        if metric in {"mse", "mae", "annual_volatility", "turnover", "total_execution_cost"}
        else "maximize"
    )


def evaluate(request, metrics, risk_audit=None):
    objective = request.objective_function
    terms = (
        objective.terms if objective else (ObjectiveTerm(metric=request.metric, direction=request.direction),)
    )
    constraints = objective.constraints if objective else ()
    missing, contributions, violations, value = [], [], [], 0.0
    for term in terms:
        if term.weight == 0:
            continue
        raw = metrics.get(term.metric)
        if raw is None:
            missing.append(term.metric)
            continue
        # A custom term's value is the metric its run scored with the method (raqs.custom_methods, layer objective).
        orientation = direction(term.metric, term.direction)
        contribution = term.weight * raw / term.scale * (1 if orientation == "maximize" else -1)
        value += contribution
        contributions.append(
            {
                "metric": term.metric,
                "raw": raw,
                "direction": orientation,
                "weight": term.weight,
                "scale": term.scale,
                "contribution": contribution,
            }
        )
    for constraint in constraints:
        raw = metrics.get(constraint.metric)
        if raw is None:
            missing.append(constraint.metric)
        elif (constraint.minimum is not None and raw < constraint.minimum) or (
            constraint.maximum is not None and raw > constraint.maximum
        ):
            violations.append(
                {
                    "metric": constraint.metric,
                    "actual": raw,
                    "minimum": constraint.minimum,
                    "maximum": constraint.maximum,
                }
            )
    if risk_audit is not None and not risk_audit.get("compliant", True):
        violations.append({"metric": "execution_constraints", "actual": "violated"})
    return {
        "value": value if not missing else None,
        "feasible": not missing and not violations,
        "terms": contributions,
        "missing": sorted(set(missing)),
        "constraint_violations": violations,
        "selection_direction": "maximize this signed normalized value; original metrics remain unchanged",
    }
