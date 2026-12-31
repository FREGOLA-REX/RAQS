"""Financial read views: identities, exact configurations, provenance and scopes."""

import uuid

import pytest
from conftest import create

from raqs.contracts import AssetContent, Candidate, RebalanceSpec, Refusal, canonical, digest
from raqs.strategies import catalog, configuration, construction, described, method_differences


def strategy(expression="$close/Ref($close,5)-1", name="Research definition"):
    return AssetContent(
        kind="strategy",
        name=name,
        scope="Explicit contract example, not measured effect",
        content=Candidate(name=name, expression=expression).model_dump(mode="json"),
    )


def record(app, task_id, candidate, *, split="search", protocol=None, completed=False):
    task = app.store.task(task_id)
    protocol = protocol or task["request"]["protocol"]
    ref = None
    if completed:
        ref = app.store.put(
            {
                "metrics": {"net_return": 0, "max_drawdown": 0},
                "source": {"kind": "simulated"},
                "versions": {"qlib": "contract-simulated"},
                "risk_audit": {},
                "benchmark": {},
                "execution": {},
                "limitations": [],
            },
            kind="backtest",
            scope=split,
            task_id=task_id,
        )
    key = "run-" + uuid.uuid4().hex
    app.store.db.execute(
        "INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,status,artifact_id,error,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (
            key,
            task_id,
            canonical(candidate),
            canonical(protocol),
            task["request"]["dataset"],
            split,
            "completed" if completed else "failed",
            ref,
            None if completed else "Explicit simulated execution failure",
            1,
        ),
    )
    app.store.db.commit()
    return key, ref


def test_explicit_strategy_identities_never_merge_or_claim_another_binding(app, research_request):
    a = app.assets.seed("first", strategy())
    app.assets.seed("second", strategy())
    task = create(app, research_request.model_copy(update={"asset_ids": ("first",)}))
    app.store.event(task, "asset_consumed", {"id": "first", "version": a["version"]})
    record(app, task, {**a["asset"]["content"], "name": "A display-only rename"})
    groups = {g["asset_id"]: g for g in catalog(app.store)}
    assert set(groups) == {"first", "second"}
    assert groups["first"]["runs"][0]["relation"] == "consumed_version"
    assert groups["second"]["runs"][0]["relation"] == "same_configuration"
    assert groups["second"]["runs"][0]["bindings"] == []


def test_names_do_not_merge_different_parameters_and_protocols_stay_distinct(app, research_request):
    task = create(app, research_request)
    first = strategy().content
    second = strategy("$close/Ref($close,20)-1").content
    record(app, task, first)
    record(app, task, second)
    record(
        app,
        task,
        {**first, "name": "Different display name"},
        split="accept",
        protocol={**research_request.protocol.model_dump(), "fee_bps": 9},
    )
    groups = catalog(app.store)
    assert len(groups) == 2 and all(g["state"] == "experimental" and not g["active_ref"] for g in groups)
    five = next(g for g in groups if g["candidate"]["expression"] == first["expression"])
    assert len(five["runs"]) == 2
    assert {r["split"] for r in five["runs"]} == {"search", "accept"}
    assert {r["protocol"]["fee_bps"] for r in five["runs"]} == {5, 9}
    assert all(r["status"] == "failed" and not r.get("metrics") for r in five["runs"])


def test_old_results_do_not_become_current_version_results_and_binding_is_not_read(app, research_request):
    old = app.assets.seed("named", strategy())
    task = create(app, research_request.model_copy(update={"asset_ids": ("named",)}))
    record(app, task, old["asset"]["content"])
    evidence = app.store.put({"fact": "Contract-only version change"}, kind="evidence", task_id=task)
    changed = strategy("$close/Ref($close,20)-1")
    proposal = app.assets.propose(
        task,
        "named",
        changed,
        [evidence],
        "Changed definition for contract test",
        parent_version=old["version"],
    )
    review = app.store.put(
        {
            "proposal_id": proposal["proposal_id"],
            "candidate_version": digest(changed),
            "reviewer": "contract reviewer",
            "findings": "Fixture semantics only",
        },
        kind="review",
        scope="accept",
    )
    app.assets.decide(proposal["proposal_id"], review, approve=True)
    group = catalog(app.store)[0]
    assert len(group["versions"]) == 2 and group["active_ref"].endswith(digest(changed))
    assert group["runs"][0]["relation"] == "bound_version"
    assert not group["runs"][0]["bindings"][0]["read"]
    assert group["runs"][0]["configuration_hash"] != group["current_configuration_hash"]
    assert group["candidate"]["expression"] == changed.content["expression"]


def test_operator_projection_does_not_grant_sealed_evidence_to_agent(app, research_request):
    task = create(app, research_request)
    _, ref = record(app, task, strategy().content, split="accept", completed=True)
    groups = catalog(app.store)
    assert groups[0]["runs"][0]["split"] == "accept"
    assert groups[0]["runs"][0]["versions"]["qlib"] == "contract-simulated"
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.store.artifact(ref, task_id=task)
    assert not app.assets.list()


def test_the_default_no_direction_policy_keeps_existing_configuration_ids():
    # Before the policy existed a refit without a positive IC stopped the run, so every completed result is unchanged.
    weighted = {"name": "IC weighted", "expression": "$close", "extra_features": ["$volume"], "composition": {"kind": "ic", "lookback": 63}}
    before = Candidate.model_validate(weighted).model_dump(mode="json")
    before["composition"].pop("no_direction_policy")
    assert configuration(weighted) == digest(configuration_body(before))
    held = {**weighted, "composition": {**weighted["composition"], "no_direction_policy": "hold"}}
    assert configuration(held) != configuration(weighted)


def configuration_body(dumped):
    """The configuration body as it was hashed before the policy field existed."""
    body = {key: value for key, value in dumped.items() if key != "name"}
    defaults = Candidate(name="defaults", expression="$close").model_dump(mode="json")
    defaults["composition"].pop("no_direction_policy")
    for key in ("transforms", "regression", "composition", "portfolio", "signal_units"):
        if body[key] == defaults[key]:
            body.pop(key)
    return body


def test_a_strategy_is_described_with_every_feature_its_weighting_and_its_calendar():
    candidate = {
        "expression": "$close/Ref($close,20)-1",
        "extra_features": ["-Std($close/Ref($close,1)-1,20)", "Mean($volume,5)"],
        "top_k": 10,
        "rebalance": {"unit": "month", "every": 1, "anchor": "last", "session_offset": -1},
        "composition": {"kind": "ic", "lookback": 252, "refit_every": 20, "nonnegative": True, "no_direction_policy": "equal"},
        "portfolio": {"kind": "min_variance"},
    }
    words = construction(candidate)
    assert words == (
        "the 3 features weighted by their mean IC, estimated on the 252 latest days whose forward returns are complete, "
        "refit every 20 trading days, no negative weights; equal weights at a refit where no feature's mean IC is positive; "
        "the top 10 weighted for minimum variance; rebalanced every month on its 2nd trading day from the end"
    )
    assert described(candidate) == f"signal $close/Ref($close,20)-1 with 2 more; {words}"
    session = {"expression": "$close", "top_k": 5, "rebalance": {"unit": "session", "every": 20, "session_offset": 3}}
    assert construction(session) == "the top 5 at equal weight; rebalanced every 20 trading days, the cycle starting 3 trading days in"
    assert construction({**session, "rebalance": {"unit": "bar", "every": 12}}, "minute") == "the top 5 at equal weight; rebalanced every 12 bars"
    assert construction({"top_k": 5, "rebalance_every": 12}, "minute") == "the top 5 at equal weight; rebalanced every 12 bars"
    # A step's scope is named only when it leaves a feature out.
    processed = {**session, "extra_features": ["$volume"], "processing": [{"kind": "rank", "features": [0, 1]}, {"kind": "neutralize", "fields": ["industry", "log_market_cap"], "features": [0], "strength": 0.5}], "transforms": [{"kind": "orthogonal"}]}
    assert construction(processed).startswith(
        "ranked, then neutralized to industry, log market cap at strength 0.5 (feature 1), then orthogonalized in order across stocks each day; the top 5"
    )


def test_a_variant_is_named_by_what_it_changes_unless_named():
    from raqs.candidates import resolve

    base = {"name": "20-day momentum: top 10, rebalance every 20 trading days", "expression": "$close/Ref($close,20)-1", "top_k": 10, "rebalance_every": 20}
    cycle = resolve(None, candidate=base, overrides={"rebalance": {"unit": "session", "every": 10, "session_offset": 3}, "rebalance_every": 10})
    assert cycle.name == "20-day momentum: top 10, every 10 sessions, offset 3"
    assert len(cycle.name) <= 120
    assert resolve(None, candidate=base, overrides={"top_k": 20}).name == "20-day momentum: top 20, every 20 sessions"
    assert resolve(None, candidate=base, overrides={"top_k": 20, "name": "Wider"}).name == "Wider", "a name the agent gives wins"
    assert resolve(None, candidate=base, overrides={"top_k": 10}).name == base["name"], "an override that changes nothing keeps the name"


def test_a_method_written_another_way_is_the_same_method_and_what_differs_is_named():
    # A study's baseline once refused eight times over: its schedule was spelled out (platform design §43.8).
    base = Candidate(name="Five-day reversal", expression="-($close/Ref($close,5)-1)", top_k=10, rebalance_every=5)
    spelled = base.model_copy(update={"name": "B0 baseline", "rebalance": RebalanceSpec(unit="session", every=5)})
    assert method_differences(spelled.model_dump(), base.model_dump(), daily=True) == [], "on daily bars a session is a bar"
    assert method_differences(spelled.model_dump(), base.model_dump(), daily=False) == ["schedule"], "intraday, it is not"
    assert method_differences(base.model_copy(update={"top_k": 3}).model_dump(), base.model_dump(), daily=True) == ["top_k"]
    offset = spelled.model_copy(update={"rebalance": RebalanceSpec(unit="session", every=5, session_offset=2)})
    assert method_differences(offset.model_dump(), base.model_dump(), daily=True) == ["schedule"], "another day of the cycle is another method"
    assert configuration(spelled.model_dump()) != configuration(base.model_dump()), "identities are unchanged"
