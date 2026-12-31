"""A trial configuration (platform design §302): what a host-owned trial reads in place of the assets in force, several
candidates and earlier or absent versions at once, through the readers that take one candidate's proposal."""

import pytest
from conftest import create

from raqs.contracts import AssetContent, Refusal
from raqs.memory import MemoryEntry
from raqs.organization import ROOT
from raqs.skills import read_skill


def entry(app, text, replaces=None):
    return app.memory.save(MemoryEntry(scope="agent", owner=ROOT, kind="fact", text=text, **({"replaces": replaces} if replaces else {})))


def test_a_trial_reads_earlier_absent_and_candidate_assets_and_nothing_is_installed(app, research_request):
    task = create(app, research_request)
    evidence = app.store.put({"finding": "A synthetic observation"}, kind="observation", task_id=task)
    first = entry(app, "Broker PDFs from this desk put their tables at the end")
    earlier = app.assets.active(first["id"])["version"]
    entry(app, "Broker PDFs from this desk put their tables at the end, after the appendix", replaces=first["id"])
    later = entry(app, "The momentum data before 2015 has gaps")
    skill = AssetContent(kind="skill", name="Report Checks", scope="Check a report", content={"instructions": "Keep original claims."})
    installed = app.assets.seed("report-checks", skill)
    revised = app.assets.propose(task, "report-checks", skill.model_copy(update={"content": {"instructions": "Keep original claims and their pages."}}), [evidence], "Pages", parent_version=installed["version"])
    learned = AssetContent(kind="memory_entry", name="Stamp duty", scope="A-share backtests", content={"text": "A-share sell stamp duty was 10 bps before 2023-08-28", "type": "fact", "reader": {"scope": "agent", "owner": ROOT}})
    new = app.assets.propose(task, "memory-stamp-duty", learned, [evidence], "Costs", parent_version=None)
    baseline = app.assets.trial([], {first["id"]: earlier, later["id"]: None})
    trial = app.assets.trial([revised["proposal_id"], new["proposal_id"]], {}, baseline=baseline)
    with pytest.raises(Refusal, match="trial_baseline"):
        app.assets.trial([], {}, baseline=trial)
    scopes = [("agent", ROOT)]

    texts = {card["text"] for card in app.memory.recall("broker PDFs tables momentum data stamp duty", scopes, proposal_id=trial)["memories"]}
    assert "Broker PDFs from this desk put their tables at the end" in texts
    assert "A-share sell stamp duty was 10 bps before 2023-08-28" in texts
    assert not any("appendix" in text or "momentum" in text for text in texts)
    with pytest.raises(Refusal, match="memory_missing"):
        app.memory.read(later["id"], scopes, trial)
    assert app.memory.read(first["id"], scopes, trial)["version"] == earlier
    assert {line["id"] for line in app.memory.search("momentum data gaps", scopes, proposal_id=trial)} == set()
    ref = f"report-checks@{revised['candidate_version']}"
    assert read_skill(app.assets, ref, proposal_id=trial)["text"].startswith("Keep original claims and their pages.")

    # Readers outside the trial, and the asset plane, see what is in force.
    live = {card["text"] for card in app.memory.recall("broker PDFs tables momentum data stamp duty", scopes)["memories"]}
    assert any("appendix" in text for text in live) and any("momentum" in text for text in live)
    with pytest.raises(Refusal, match="asset_missing"):
        app.assets.active("memory-stamp-duty")
    with pytest.raises(Refusal):
        app.assets.resolve(ref)
    # One candidate's proposal is still a preview of its own.
    assert app.memory.read("memory-stamp-duty", scopes, new["proposal_id"])["text"].startswith("A-share sell stamp duty")


def test_a_trial_is_content_addressed_and_names_only_what_exists(app, research_request):
    first = entry(app, "Broker PDFs from this desk put their tables at the end")
    version = app.assets.active(first["id"])["version"]
    baseline = app.assets.trial([], {})
    assert app.assets.trial([], {first["id"]: version}, baseline=baseline) == app.assets.trial([], {first["id"]: version}, baseline=baseline)
    with pytest.raises(Refusal, match="proposal_missing"):
        app.assets.trial(["proposal-that-is-not"], {})
    with pytest.raises(Refusal, match="asset_version"):
        app.assets.trial([], {first["id"]: "0" * 64})
    evidence = app.store.put({"finding": "Not a trial"}, kind="observation")
    with pytest.raises(Refusal, match="trial_missing"):
        app.assets.read_view(evidence)


def test_frozen_search_uses_its_own_corpus_and_organization_roles(app, monkeypatch):
    from raqs.app import App
    from raqs.assets import AssetAdapter
    from raqs.memory import MemoryAdapter
    from raqs.organization import Role, set_role
    from raqs.retrieval import Retrieval

    original = entry(app, "Review the broker cost ledger for rounding differences")
    id_ = "agent-cost-review"
    app.assets.seed(id_, AssetContent(kind="agent", name="Cost Reviewer", scope="Read audit reports",
                                     content={"capabilities": ["read_research"], "card": {"summary": "Read audit reports", "tags": []}, "samples": ["Check daily cost records", "Read the audit notes"]}))
    set_role(app.assets, id_, Role(owns=("Check settlement accruals",), notOwns=("Run trades",)), "Assign the original duties", source="user")
    snapshot = app.assets.trial([], {})
    scopes = [("agent", ROOT)]
    reader = App(app.store.root, app.settings, migrate=False)
    try:
        entry(reader, "Review the latest broker throughput", replaces=original["id"])
        set_role(reader.assets, id_, Role(owns=("Check custody transfers",), notOwns=("Run trades",)), "Change the live duties", source="user")
        search = Retrieval.search

        def interleave_refresh(self, *args, **kwargs):
            reader.retrieval.refresh(MemoryAdapter(reader.memory))
            reader.retrieval.refresh(AssetAdapter(reader.assets, []))
            return search(self, *args, **kwargs)

        monkeypatch.setattr(Retrieval, "search", interleave_refresh)
        frozen = app.memory.search("rounding differences", scopes, proposal_id=snapshot)
        assert [item["id"] for item in frozen] == [original["id"]]
        assert app.memory.read(original["id"], scopes, snapshot)["version"] == frozen[0]["version"]
        assert app.memory.search("rounding differences", scopes) == []
        assert [item["ref"].split("@")[0] for item in app.assets.recall("settlement accruals", ("agent",), proposal_id=snapshot)] == [id_]
        assert app.assets.recall("settlement accruals", ("agent",)) == []
        assert not app.store.db.execute("SELECT 1 FROM retrieval_docs WHERE id LIKE '%#trial:%'").fetchone()
    finally:
        reader.store.close()
