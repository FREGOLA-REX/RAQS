"""Model admission uses one atomic host ledger, with unknown usage distinct from free (§88)."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import pytest

from raqs.contracts import Refusal
from raqs.model_budgets import CallAdmission, ModelBudgets, ModelLimits, Settlement
from raqs.store import Store


def call(identity, **extra):
    if extra.get("billing_verified"):
        extra.setdefault("billing_basis", "Controlled bounded-transport fixture v1; no external money")
    return CallAdmission(call_id=identity, request_root="request-a", campaign="campaign-a", conversation="10", node="research-assistant", purpose="main", provider="fixture", model="bounded-test", **extra)


def test_reported_token_threshold_stops_new_calls_but_does_not_fabricate_an_inflight_bound(app):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits(request={"tokens": 100})
    ledger.admit(call("one"), limits)
    ledger.admit(call("two"), limits)
    ledger.settle(Settlement(call_id="one", reported_tokens=120, receipt="usage-1"))
    with pytest.raises(Refusal, match="budget_exhausted"):
        ledger.admit(call("three"), limits)
    ledger.settle(Settlement(call_id="two", reported_tokens=30, receipt="usage-2"))
    assert ledger.status("request-a")["reported_tokens"] == 150
    assert ledger.status("request-a")["charged_usd_micros"] is None


def test_dollar_reservations_are_atomic_across_independent_engine_connections(app):
    ModelBudgets(app.store)
    root = app.store.root
    limits = ModelLimits(day={"usd_micros": 100})

    def admit(index):
        store = Store(root)
        try:
            ledger = ModelBudgets(store)
            try:
                ledger.admit(call(str(index), maximum_usd_micros=60, billing_verified=True), limits)
                return True
            except Refusal as error:
                assert error.code == "budget_exhausted"
                return False
        finally:
            store.db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(admit, range(2))) == [False, True]


def test_missing_charge_stays_reserved_across_restart_and_known_receipt_releases_only_unused_room(app):
    limits = ModelLimits(day={"usd_micros": 100})
    ledger = ModelBudgets(app.store)
    ledger.admit(call("one", maximum_usd_micros=80, billing_verified=True), limits)
    ledger.settle(Settlement(call_id="one", reported_tokens=20, receipt="interrupted"))
    reopened = ModelBudgets(app.store)
    with pytest.raises(Refusal, match="budget_exhausted"):
        reopened.admit(call("two", maximum_usd_micros=30, billing_verified=True), limits)
    reopened.settle(Settlement(call_id="one", reported_tokens=20, charged_usd_micros=40, receipt="authoritative-late-receipt"))
    reopened.admit(call("two", maximum_usd_micros=60, billing_verified=True), limits)
    assert reopened.status("request-a")["reserved_usd_micros"] == 60


def test_unverifiable_cost_cannot_bypass_a_dollar_cap_as_zero(app):
    ledger = ModelBudgets(app.store)
    with pytest.raises(Refusal, match="budget_meter_unavailable"):
        ledger.admit(call("codex-no-dollar-invoice", maximum_usd_micros=0), ModelLimits(day={"usd_micros": 100}))
    assert ledger.status("request-a")["calls"] == 0


def test_native_reported_only_calls_keep_token_controls_without_claiming_dollar_coverage(app):
    ledger = ModelBudgets(app.store)
    native = call("native").model_copy(update={"provider": "codex", "billing_mode": "reported_only"})
    ledger.admit(native, ModelLimits(request={"tokens": 100}, day={"usd_micros": 0}))
    ledger.settle(Settlement(call_id="native", reported_tokens=110, receipt="native-reported-usage"))
    with pytest.raises(Refusal, match="budget_exhausted"):
        ledger.admit(native.model_copy(update={"call_id": "native-next"}), ModelLimits(request={"tokens": 100}, day={"usd_micros": 0}))
    assert ledger.status()["reported_only_calls"] == 1


def test_an_earlier_unknown_unbounded_api_charge_is_not_assumed_free_for_a_new_cap(app):
    ledger = ModelBudgets(app.store)
    ledger.admit(call("old-unbounded"), ModelLimits())
    ledger.settle(Settlement(call_id="old-unbounded", reported_tokens=10, receipt="usage-only"))
    with pytest.raises(Refusal, match="budget_meter_unavailable"):
        ledger.admit(call("new-bounded", maximum_usd_micros=50, billing_verified=True), ModelLimits(day={"usd_micros": 100}))


def test_retry_identity_and_final_settlement_are_idempotent_only_for_identical_records(app):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits()
    admitted = call("one")
    ledger.admit(admitted, limits)
    ledger.admit(admitted, limits)
    with pytest.raises(Refusal, match="budget_identity"):
        ledger.admit(admitted.model_copy(update={"request_root": "different-request"}), limits)
    settled = Settlement(call_id="one", reported_tokens=12, charged_usd_micros=0, receipt="verified-free-fixture-only")
    ledger.settle(settled)
    ledger.settle(settled)
    with pytest.raises(Refusal, match="budget_settlement"):
        ledger.settle(settled.model_copy(update={"reported_tokens": 13}))
    assert ledger.status("request-a")["calls"] == 1


def test_bound_violation_is_preserved_and_stops_future_dollar_admission(app):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits(day={"usd_micros": 100})
    ledger.admit(call("one", maximum_usd_micros=50, billing_verified=True), limits)
    ledger.settle(Settlement(call_id="one", reported_tokens=10, charged_usd_micros=60, receipt="broken-provider-bound"))
    assert ledger.status("request-a")["charged_usd_micros"] == 60
    with pytest.raises(Refusal, match="budget_bound_violated"):
        ledger.admit(call("two", maximum_usd_micros=1, billing_verified=True), limits)


def test_campaign_threshold_spans_requests_while_other_campaign_and_workspace_remain_independent(app, tmp_path):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits(campaign={"tokens": 100})
    ledger.admit(call("one"), limits)
    ledger.settle(Settlement(call_id="one", reported_tokens=100, receipt="usage"))
    with pytest.raises(Refusal, match="budget_exhausted"):
        ledger.admit(call("two").model_copy(update={"request_root": "request-b"}), limits)
    ledger.admit(call("three").model_copy(update={"request_root": "request-b", "campaign": "campaign-b"}), limits)
    store = Store(tmp_path / "independent-workspace")
    try:
        ModelBudgets(store).admit(call("one"), limits)
    finally:
        store.close()


def test_every_scope_checks_its_dollar_room_and_zero_token_limit_admits_nothing(app):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits(request={"usd_micros": 100}, campaign={"usd_micros": 70}, day={"usd_micros": 1000})
    ledger.admit(call("one", maximum_usd_micros=60, billing_verified=True), limits)
    with pytest.raises(Refusal, match="budget_exhausted"):
        ledger.admit(call("two", maximum_usd_micros=20, billing_verified=True).model_copy(update={"request_root": "different"}), limits)
    with pytest.raises(Refusal, match="budget_exhausted"):
        ledger.admit(call("zero").model_copy(update={"request_root": "empty-root"}), ModelLimits(request={"tokens": 0}))


def test_local_admission_day_rollover_does_not_rewrite_an_earlier_reservation(app):
    now = datetime.fromisoformat("2026-10-27T15:59:59+00:00").timestamp()
    ledger = ModelBudgets(app.store, now=lambda: now)
    limits = ModelLimits(day={"usd_micros": 100})
    first = ledger.admit(call("one", maximum_usd_micros=80, billing_verified=True), limits)
    assert first["day"] == "2026-10-27" and first["timezone"] == "Asia/Shanghai"
    now += 2
    second = ledger.admit(call("two", maximum_usd_micros=80, billing_verified=True), limits)
    assert second["day"] == "2026-10-28"
    settled = ledger.settle(Settlement(call_id="one", reported_tokens=10, charged_usd_micros=50, receipt="late-receipt"))
    assert settled["day"] == "2026-10-27", "the accounting day is the explicit admission day, not a claimed invoice settlement date"


@pytest.mark.parametrize("bad", [{"reported_tokens": -1}, {"reported_tokens": True}, {"charged_usd_micros": 0.5}])
def test_meter_fields_cannot_turn_bad_values_into_valid_usage(bad):
    with pytest.raises(ValueError):
        Settlement(call_id="bad", receipt="invalid", **bad)


def test_background_work_has_no_fabricated_conversation_and_shares_the_day_allowance(app):
    ledger = ModelBudgets(app.store)
    limits = ModelLimits(day={"tokens": 10})
    base = dict(request_root="host:summaries:source-sha", conversation=None, node="summaries", purpose="summaries", provider="fixture", model="bounded-test", billing_mode="reported_only")
    ledger.admit(CallAdmission(call_id="background-1", **base), limits)
    ledger.settle(Settlement(call_id="background-1", reported_tokens=10, receipt="controlled-summary-usage"))
    reopened = ModelBudgets(app.store)
    with pytest.raises(Refusal, match="budget_exhausted"):
        reopened.admit(CallAdmission(call_id="background-2", **{**base, "request_root": "host:figure_notes:other-source"}), limits)
    assert reopened.status()["calls"] == 1
