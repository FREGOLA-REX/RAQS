"""Reusable feature recipes delegated to Qlib's existing feature library."""

from raqs.candidates import summary
from raqs.contracts import Candidate, Refusal
from raqs.expressions import FIELDS, FUNCTIONS, referenced_fields, validate
from raqs.universe import numerical_fields


def build(ctx, recipe="price_volume_core", windows=None):
    windows = windows or ([5, 10, 20, 30, 60] if recipe == "qlib_alpha158_ohlcv" else [5, 20])
    if not windows or len(windows) > 8 or any(type(n) is not int or not 1 <= n <= 2520 for n in windows):
        raise Refusal("recipe_windows", "Declare one to eight positive causal observation windows")
    if recipe == "qlib_alpha158_ohlcv":
        from qlib.contrib.data.loader import Alpha158DL

        fields, names = Alpha158DL.get_feature_config(
            {
                "kbar": {},
                "price": {"windows": [0], "feature": ["OPEN", "HIGH", "LOW"]},
                "rolling": {"windows": windows},
            }
        )
        origin = "Qlib Alpha158DL OHLCV subset; VWAP feature omitted because it is not supplied or invented"
    elif recipe == "price_volume_core":
        definitions = []
        for n in windows:
            definitions.extend(
                [
                    (f"momentum_{n}", f"$close/Ref($close,{n})-1"),
                    (f"volatility_{n}", f"Std($close/Ref($close,1)-1,{n})"),
                    (f"relative_volume_{n}", f"$volume/Mean($volume,{n})"),
                    (f"range_position_{n}", f"($close-Min($low,{n}))/(Max($high,{n})-Min($low,{n})+1e-12)"),
                ]
            )
        definitions.extend(
            [
                ("intraday_body", "($close-$open)/($high-$low+1e-12)"),
                ("overnight_return", "$open/Ref($close,1)-1"),
            ]
        )
        names, fields = zip(*definitions)
        origin = (
            "Declared causal OHLCV research ingredients; no embedded preferred parameter or expected gain"
        )
    else:
        raise Refusal("recipe_name", "Choose price_volume_core or qlib_alpha158_ohlcv")
    allowed = FIELDS | numerical_fields(ctx.datasets.pit_attributes(ctx.request.dataset))
    for expression in fields:
        validate(expression, allowed)
    candidate = Candidate(name=recipe, expression=fields[0], extra_features=tuple(fields[1:]))
    requirements = {
        "maximum_declared_window": max(windows),
        "model_training": "Leave sufficient historical warmup before the training cutoff; complete mature rows are checked by the numerical worker",
        "operators": sorted(FUNCTIONS),
        "data_fields": sorted(set.union(*(referenced_fields(s) - FIELDS for s in fields)) | FIELDS),
    }
    body = {
        "candidate": candidate.model_dump(mode="json"),
        "feature_definitions": [
            {"name": name, "expression": expression} for name, expression in zip(names, fields)
        ],
        "requirements": requirements,
        "origin": origin,
    }
    ref = ctx.store.put(body, kind="factor_recipe", task_id=ctx.task_id, refs=[ctx.request.dataset])
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "candidate_ref": ref,
        **summary(candidate),
        "requirements": requirements,
        "origin": origin,
        "available_sections": ["candidate", "feature_definitions", "requirements"],
        "reading": "Pass candidate_ref to factor.analyze or backtest.run; overrides can change actual methods without copying the feature library into context.",
    }
