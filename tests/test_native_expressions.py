import pytest
from conftest import create

from raqs.contracts import Candidate, Refusal
from raqs.expressions import compile_expression, validate


def test_native_unary_adapter_keeps_other_formulas_and_causal_window_checks():
    ordinary = "$close/Ref($close,20)-1"
    assert compile_expression(ordinary) == ordinary
    assert compile_expression("+$close") == "$close"
    validate("-($close/Ref($close,1)-1)*($volume/Mean($volume,20)-1)")
    for expression in ("-Ref($close,-1)", "+Ref($close,1-2)"):
        with pytest.raises(Refusal):
            validate(expression)


@pytest.mark.engine
def test_compound_unary_factors_execute_with_native_semantics(app, research_request):
    candidate = Candidate(name="native unary equivalence", expression="-($close/Ref($close,1)-1)",
                          extra_features=("-1*($close/Ref($close,1)-1)", "+$volume", "-Corr($close,$volume,5)"))
    task = create(app, research_request)
    result = app.engine.run(task, research_request.dataset, research_request.protocol, candidate, purpose="factor")
    receipt = app.store.artifact(result["artifact_id"])
    first, second = receipt["compiled_expressions"][:2]
    rows = [row for row in receipt["factors"]["panel"] if row["raw_features"][first] is not None]
    assert rows and all(row["raw_features"][first] == row["raw_features"][second] for row in rows)
