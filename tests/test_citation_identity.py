"""Identity-only ending observations preserve canonical readers and do not create grants."""
from conftest import admit

from raqs.contracts import Refusal
from raqs.evidence import identity


def test_exact_complete_identities_do_not_truncate_or_infer_aliases(app):
    ref = app.store.put({"qualified": True}, kind="fixture")
    assert identity(app, ref)["status"] == "known"
    assert identity(app, ref + "00")["status"] == "unknown"
    assert identity(app, ref + ":/qualified")["status"] == "known"
    assert identity(app, "work:1/u1@2")["status"] == "unverifiable"


def test_existing_but_unreadable_and_sealed_records_are_not_unknown(app, research_request):
    first, second = admit(app, research_request), admit(app, research_request)
    ref = app.store.put({"original": "Private study evidence"}, kind="fixture", task_id=first.id)
    assert identity(app, ref, first.id)["status"] == "known"
    assert identity(app, ref, second.id)["status"] == "unverifiable"
    sealed = app.store.put({"private": True}, kind="evaluation", scope="accept")
    assert identity(app, sealed)["status"] == "unverifiable"


def test_identity_reader_failures_remain_unverifiable(app, monkeypatch):
    def failed(_reference):
        raise Refusal("artifact_changed", "Original integrity could not be confirmed")
    monkeypatch.setattr(app.store, "artifact_meta", failed)
    assert identity(app, "art-1234567890abcdef12345678")["status"] == "unverifiable"
