"""What a study on A-share data takes from its market unless it says otherwise (platform design §221): the exchanges'
limits by board, stamp duty by date and, on a snapshot of an index's members, membership on each day. The model no
longer has to remember them; what the conversation or the project says wins, and the draft says what it applied."""

import pytest
from conftest import admit
from test_market_data import Source, second_factors, second_source
from test_workspace import call

from raqs.contracts import TaskRequest, market_conventions
from raqs.market_data import fetch_market
from raqs.research import define, effective_request


@pytest.fixture
def members(app):
    frame, source, attributes, attributes_source = fetch_market("2024-01-02", "2024-03-29", index="hs300", client=Source, fallback=second_source, fallback_factors=second_factors)
    return app.datasets.register(frame, source, attributes=attributes, attributes_source=attributes_source)


def protocol_of(draft):
    return draft["request"]["protocol"]


def test_a_draft_on_index_members_takes_the_exchanges_rules(app, members):
    draft = call(app, "study.draft", {"objective": "Momentum on the index's members", "dataset": members["id"]})
    protocol = protocol_of(draft)
    assert protocol["price_limits"] == "a_share" and protocol["sell_tax"] == "a_share" and protocol["sell_tax_bps"] == 0
    assert draft["market_conventions"] == {"price_limits": "a_share", "sell_tax": "a_share"}
    assert "limits by board" in draft["conventions_note"] and "stamp duty" in draft["conventions_note"]
    # The universe is left to preparation by default: it takes membership when it is defined, not here.
    assert "universe" in draft["prepared_by_agent"] and not protocol["universe"]["require_member"]


def test_a_universe_the_draft_sets_takes_membership_unless_it_says_otherwise(app, members):
    draft = call(app, "study.draft", {"objective": "Momentum, no ST names", "dataset": members["id"], "protocol": {"universe": {"exclude_st": True}}})
    universe = protocol_of(draft)["universe"]
    assert universe["require_member"] and universe["exclude_st"]
    assert draft["market_conventions"]["universe"] == {"exclude_st": True, "require_member": True}
    named = call(app, "study.draft", {"objective": "Two named stocks", "dataset": members["id"], "protocol": {"universe": {"symbols": ["SH600001", "SH600003"]}}})
    assert not protocol_of(named)["universe"]["require_member"], "named symbols are the user's choice, not the index's"


def test_what_the_conversation_states_wins_and_the_measurement_says_what_it_means(app, members):
    stated = {"price_limits": "flat", "limit_threshold": 0.1, "sell_tax_bps": 10, "universe": {"require_member": False}}
    draft = call(app, "study.draft", {"objective": "As the desk sets it", "dataset": members["id"], "protocol": stated})
    protocol = protocol_of(draft)
    assert protocol["price_limits"] == "flat" and protocol["limit_threshold"] == 0.1
    assert protocol["sell_tax"] == "flat" and protocol["sell_tax_bps"] == 10 and not protocol["universe"]["require_member"]
    assert "market_conventions" not in draft
    assert "survivorship look-ahead" in draft["measurement"]["membership"]
    applied = call(app, "study.draft", {"objective": "Momentum", "dataset": members["id"], "protocol": {"universe": {}}})
    assert "a name counts only while it is a member" in applied["measurement"]["membership"]


def test_simulated_or_foreign_data_takes_no_market_rules(app, market):
    draft = call(app, "study.draft", {"objective": "A constructed market", "dataset": market["id"], "protocol": {"universe": {}}})
    assert "market_conventions" not in draft and protocol_of(draft)["price_limits"] == "flat"
    foreign = {"instruments": ["AAPL", "MSFT"], "source": {"kind": "public", "point_in_time_universe": True}}
    assert market_conventions(foreign, {}) == {}
    mixed = {"instruments": ["SH600000", "AAPL"], "source": {"kind": "public"}}
    assert market_conventions(mixed, {}) == {}
    assert market_conventions({"instruments": ["SH600000"], "source": {"kind": "public"}}, {}) == {"price_limits": "a_share", "sell_tax": "a_share"}, "named symbols, no index: no membership rule"


def test_a_universe_left_to_preparation_takes_membership_when_defined(app, members):
    dates = members["dates"]
    request = TaskRequest.model_validate({
        "objective": "Momentum on the index's members", "dataset": members["id"], "metric": "auto", "auto_fields": ["metric", "universe"],
        "protocol": {"search_start": dates[10], "search_end": dates[40], "accept_start": dates[41], "accept_end": dates[-1]},
    })
    ctx = admit(app, request).context()
    result = define(ctx, metric="ic", protocol_updates={"universe": {"exclude_st": True}}, rationale="No ST names", evidence_refs=[members["id"]])
    universe = effective_request(app.store, ctx.task_id).protocol.universe
    assert universe.require_member and universe.exclude_st
    assert result["market_conventions"] == {"universe": {"exclude_st": True, "require_member": True}}
    assert "no name counts before it joined" in result["conventions_note"]
    kept = TaskRequest.model_validate(request.model_dump() | {"objective": "All names ever sampled"})
    other = admit(app, kept).context()
    stated = define(other, metric="ic", protocol_updates={"universe": {"require_member": False}}, rationale="The user asked for every name", evidence_refs=[members["id"]])
    assert not effective_request(app.store, other.task_id).protocol.universe.require_member and "market_conventions" not in stated
