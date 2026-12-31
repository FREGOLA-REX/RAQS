import pytest
from conftest import admit

from raqs.capabilities.experiments import run
from raqs.contracts import Refusal, TaskRequest
from raqs.research import define, effective_request


def context(app, request):
    return admit(app, request).context()


def test_assisted_definition_is_one_immutable_owner_used_by_host_and_tools(app, research_request):
    raw = research_request.model_dump() | {"metric": "auto", "auto_fields": ["horizon", "train_end"]}
    request = TaskRequest.model_validate(raw)
    ctx = context(app, request)
    with pytest.raises(Refusal, match="research_definition_required"):
        run(ctx, {"name": "not-ready", "expression": "$close"})
    assert app.store.task(ctx.task_id)["experiments"] == 0
    result = define(ctx, metric="icir", protocol_updates={"horizon": 5}, rationale="Declared factor diagnostic question",
                    evidence_refs=[request.dataset])
    effective = effective_request(app.store, ctx.task_id)
    assert effective.metric == "icir" and effective.protocol.horizon == 5 and not effective.auto_fields
    assert app.store.task(ctx.task_id)["request"] == request.model_dump(mode="json")
    assert app.studies.brief(ctx.task_id)["request"] == effective.model_dump(mode="json")
    repeat = define(ctx, metric="icir", protocol_updates={"horizon": 5}, rationale="Same definition",
                    evidence_refs=[request.dataset])
    assert repeat["artifact_id"] == result["artifact_id"]
    with pytest.raises(Refusal, match="research_definition_frozen"):
        define(ctx, metric="net_return", rationale="Cannot rewrite a definition", evidence_refs=[request.dataset])


def test_preparation_cannot_change_costs_grants_or_relax_user_boundaries(app, research_request):
    from raqs.data import simulated_research_market

    frame, source, attributes, attr_source = simulated_research_market(seed=71, assets=6, days=100)
    pit_market = app.datasets.register(frame, source, attributes=attributes, attributes_source=attr_source)
    request = TaskRequest.model_validate(research_request.model_dump() | {
        "dataset": pit_market["id"],
        "metric": "auto", "auto_fields": ["universe", "portfolio_constraints", "search_start"],
        "protocol": research_request.protocol.model_dump() | {
            "universe": {"symbols": ["SIM0000", "SIM0001"], "exclude_symbols": ["SIM0001"]},
            "portfolio_constraints": {"max_investment": 0.8, "industry_max": {"A": 0.4}},
        },
    })
    ctx = context(app, request)
    for changes, code in [({"fee_bps": 0}, "research_definition_field"),
                          ({"universe": {"symbols": []}}, "research_definition_boundary"),
                          ({"universe": {"exclude_symbols": []}}, "research_definition_boundary"),
                          ({"portfolio_constraints": {"max_investment": 0.9}}, "research_definition_boundary"),
                          ({"search_start": app.datasets.metadata(request.dataset)["dates"][0]}, "research_definition_boundary")]:
        with pytest.raises(Refusal, match=code):
            define(ctx, metric="ic", protocol_updates=changes, rationale="Boundary test", evidence_refs=[request.dataset])
    assert not [e for e in app.store.events(ctx.task_id) if e["kind"] == "research_defined"]
    # A stricter universe and investment cap is legal and still keeps unrelated declared rules.
    define(ctx, metric="ic", protocol_updates={"universe": {"symbols": ["SIM0000"]}, "portfolio_constraints": {"max_investment": 0.7}},
           rationale="Narrow the declared domain", evidence_refs=[request.dataset])
    assert effective_request(app.store, ctx.task_id).protocol.portfolio_constraints.max_investment == 0.7


def test_preparation_refuses_after_any_numerical_attempt_and_legacy_is_unchanged(app, research_request):
    legacy = context(app, research_request)
    assert effective_request(app.store, legacy.task_id) == research_request
    with pytest.raises(Refusal, match="research_definition_frozen"):
        define(legacy, metric="ic", rationale="Not automatic", evidence_refs=[research_request.dataset])
    ctx = context(app, TaskRequest.model_validate(research_request.model_dump() | {"metric": "auto"}))
    app.store.update_task(ctx.task_id, experiments=1)
    with pytest.raises(Refusal, match="research_definition_after_score"):
        define(ctx, metric="ic", rationale="Too late", evidence_refs=[research_request.dataset])


def test_an_objective_fixed_before_the_first_result_reads_back_whole_with_its_terms_at_their_defaults(app, research_request):
    # A term left at its default weight and scale once read back as 1, not the 1.0 its digest was taken on, and the
    # study could not run (found with the custom objective term, platform design §53).
    request = TaskRequest.model_validate(research_request.model_dump() | {"auto_fields": ["objective_function"]})
    ctx = context(app, request)
    define(ctx, objective_function={"terms": [{"metric": "sharpe"}, {"metric": "turnover", "weight": 0.1}]}, rationale="Risk-adjusted, lightly traded", evidence_refs=[request.dataset])
    effective = effective_request(app.store, ctx.task_id)
    assert [term.metric for term in effective.objective_function.terms] == ["sharpe", "turnover"]
    assert run(ctx, {"name": "ready", "expression": "$close/Ref($close,5)-1", "top_k": 2})["objective"]["value"] is not None


def test_a_refused_definition_names_the_fields_left_open_and_a_factor_is_not_evidence(app, research_request):
    # Finding 93: the refusal said neither which key nor which were open, and a factor's id was refused as unknown.
    request = TaskRequest.model_validate(research_request.model_dump() | {"auto_fields": ["universe", "factor_diagnostics"]})
    ctx = context(app, request)
    with pytest.raises(Refusal, match=r"left these fields to define: universe, factor_diagnostics; not direction, metric"):
        define(ctx, metric="icir", direction="maximize", protocol_updates={"universe": {"require_member": False}}, rationale="r", evidence_refs=[request.dataset])
    with pytest.raises(Refusal, match=r"evidence_handle: factor-0123456789abcdef names a factor, not evidence: cite the run that measured it"):
        define(ctx, protocol_updates={"factor_diagnostics": {}}, rationale="r", evidence_refs=["factor-0123456789abcdef"])


def test_more_holdings_than_the_data_has_is_refused_before_it_uses_an_experiment(app, research_request):
    """Platform design §221: C03 spent two experiments learning this from the worker; it is a static fact of the data."""
    ctx = context(app, research_request)
    names = len(app.datasets.metadata(research_request.dataset)["instruments"])
    with pytest.raises(Refusal, match=f"top_k {names + 1} is more than the {names} names this data has"):
        run(ctx, {"name": "everything and more", "expression": "$close", "top_k": names + 1})
    assert app.store.task(ctx.task_id)["experiments"] == 0
    assert not list(app.store.db.execute("SELECT id FROM runs WHERE task_id=?", (ctx.task_id,)))


def test_an_engine_that_cannot_carry_the_contract_is_refused_before_it_uses_an_experiment(app, research_request):
    """The same class as holdings (§221): an explicit Qlib choice with a close-price fill is known before any data."""
    from raqs.contracts import ExecutionSpec

    protocol = research_request.protocol.model_copy(update={"execution": ExecutionSpec(engine="qlib", price="next_close")})
    ctx = context(app, research_request.model_copy(update={"protocol": protocol}))
    with pytest.raises(Refusal, match="engine_capability"):
        run(ctx, {"name": "close fills on qlib", "expression": "$close", "top_k": 2})
    assert app.store.task(ctx.task_id)["experiments"] == 0
