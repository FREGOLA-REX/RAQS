import pytest
from conftest import create

from raqs.assets import Assets
from raqs.contracts import AssetContent, Refusal, digest
from raqs.store import Store


def test_artifact_scope_owner_and_integrity(app):
    sealed = app.store.put({"metric": 100}, kind="evaluation", scope="accept", task_id="owner")
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.store.artifact(sealed, task_id="owner")
    public = app.store.put({"metric": 3}, kind="backtest", task_id="owner")
    with pytest.raises(Refusal, match="artifact_owner"):
        app.store.artifact(public, task_id="other")
    assert app.store.artifact(sealed, acceptance=True)["metric"] == 100
    path = app.store.root / "artifacts" / f"{public}.json"
    path.write_text("{}")
    with pytest.raises(Refusal, match="artifact_changed"):
        app.store.artifact(public)


def test_a_record_written_inside_a_transaction_commits_or_rolls_back_with_it(tmp_path):
    """A run's completion and its event are one write: an event inside transaction() does not commit it early, and
    a writer waits its turn on a loaded machine rather than failing after a few seconds."""
    store = Store(tmp_path)
    with pytest.raises(RuntimeError):
        with store.transaction():
            store.event("study-x", "experiment_completed", {"run_id": "run-x"})
            raise RuntimeError("the run's update failed")
    assert store.events("study-x") == [], "the event rolled back with the transaction"
    with store.transaction():
        store.event("study-x", "experiment_completed", {"run_id": "run-x"})
    assert [event["kind"] for event in Store(tmp_path).events("study-x")] == ["experiment_completed"]
    assert store.db.execute("PRAGMA busy_timeout").fetchone()[0] >= 60_000
    # A write that failed outside a transaction leaves it open; the next transaction neither fails nor commits it.
    store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES('study-x','unfinished','{}',0)")
    with store.transaction():
        store.event("study-x", "experiment_failed", {"run_id": "run-x"})
    assert [event["kind"] for event in Store(tmp_path).events("study-x")] == ["experiment_completed", "experiment_failed"]


def test_concurrent_ownership_and_release(app, research_request):
    task = create(app, research_request)
    app.store.claim(task, "one", 30)
    other = Store(app.store.root)
    try:
        with pytest.raises(Refusal, match="task_busy"):
            other.claim(task, "two", 30)
        app.store.release(task, "one")
        other.claim(task, "two", 30)
        other.release(task, "two")
    finally:
        other.close()


def review(app, proposal, approve=True):
    candidate = app.assets.proposal(proposal)
    ref = app.store.put(
        {
            "proposal_id": proposal,
            "candidate_version": digest(candidate["body"]["asset"]),
            "reviewer": "independent-contract-review",
            "findings": ["Evidence and version checked"],
        },
        kind="review",
        scope="accept",
    )
    return app.assets.decide(proposal, ref, approve=approve)


def test_proposal_adoption_new_session_consumption_and_rollback(app, research_request):
    old = AssetContent(
        kind="skill",
        name="Research method",
        scope="daily quantitative research",
        content={"instructions": "Read evidence and note uncertainty."},
    )
    installed = app.assets.seed("method", old)
    task_id = create(app, research_request)
    evidence = app.store.put(
        {"observed": "Cost assumptions were missing in an earlier report"},
        kind="observation",
        task_id=task_id,
    )
    new = old.model_copy(
        update={"content": {"instructions": "Read evidence, inspect costs and state uncertainty."}}
    )
    proposal = app.assets.propose(
        task_id,
        "method",
        new,
        [evidence],
        "Make cost verification explicit",
        parent_version=installed["version"],
    )
    assert app.assets.active("method")["version"] == installed["version"]
    result = review(app, proposal["proposal_id"])
    assert result["state"] == "adopted"
    reopened = Store(app.store.root)
    try:
        consumed = Assets(reopened).active("method")
        assert consumed["version"] == digest(new)
        assert consumed["asset"]["content"]["instructions"] == new.content["instructions"]
    finally:
        reopened.close()
    app.assets.rollback("method", installed["version"], "New method is too expensive for a narrow task")
    assert app.assets.active("method")["version"] == installed["version"]


def test_review_cannot_be_search_feedback_or_stale_parent(app, research_request):
    task_id = create(app, research_request)
    first = AssetContent(
        kind="skill", name="Observation", scope="test", content={"instructions": "Conditional finding"}
    )
    app.assets.seed("k", first)
    ref = app.store.put({"observation": 1}, kind="observation", task_id=task_id)
    one = app.assets.propose(
        task_id,
        "k",
        first.model_copy(update={"content": {"instructions": "A revised finding"}}),
        [ref],
        "Evidence changed",
        parent_version=digest(first),
    )
    two = app.assets.propose(
        task_id,
        "k",
        first.model_copy(update={"content": {"instructions": "A different finding"}}),
        [ref],
        "Alternative explanation",
        parent_version=digest(first),
    )
    fake_review = app.store.put({"proposal_id": one["proposal_id"]}, kind="review", task_id=task_id)
    with pytest.raises(Refusal, match="review_missing"):
        app.assets.decide(one["proposal_id"], fake_review, approve=True)
    review(app, one["proposal_id"])
    with pytest.raises(Refusal, match="asset_stale"):
        review(app, two["proposal_id"])


@pytest.mark.parametrize(
    "kind,content",
    [
        ("strategy", {"name": "causal", "expression": "$close/Ref($close,5)-1"}),
        ("skill", {"instructions": "Verify data coverage and execution assumptions before drawing conclusions."}),
        ("optimizer", {"algorithm": "random", "max_candidates": 3}),
    ],
)
def test_learning_objects_share_real_version_lifecycle(app, kind, content):
    asset = AssetContent(kind=kind, name=kind, scope="daily research", content=content)
    installed = app.assets.seed(kind, asset)
    assert app.assets.active(kind)["version"] == installed["version"]


@pytest.mark.parametrize(
    "kind,content",
    [
        ("method", {"instructions": "Legacy method skill."}),
        ("activation", {"preferred_tools": ["data.describe", "backtest.run"]}),
        ("structure", {"steps": [{"id": "inspect", "goal": "Inspect source", "tools": ["data.describe"]}]}),
        ("helper", {"instructions": "Legacy plugin helper."}),
    ],
)
def test_retired_asset_kinds_fail_closed_on_write(app, kind, content):
    with pytest.raises(Refusal, match="asset_kind_retired"):
        AssetContent(kind=kind, name=kind, scope="daily research", content=content)
    raw_asset = AssetContent.model_construct(kind=kind, name=kind, scope="daily research", content=content)
    with pytest.raises(Refusal, match="asset_kind_retired"):
        app.assets.seed(kind, raw_asset)


def test_p1_raqs_02_activation_timestamps_reactivation_rollback_and_legacy_unknown(app):
    """P1-RAQS-02: exact activation/adoption timestamps across A->B->A reactivation, manual rollback,
    same-content approval, Assets.declined(), and legacy rows without fabricated backfill."""
    from unittest.mock import patch

    from raqs.contracts import canonical

    base = 1767225600.0
    day_ts = lambda d: base + d * 86400.0  # noqa: E731

    prior = None
    pids = []
    versions = []
    for i, (draft_day, decision_day, method) in enumerate([(0, 1, "Source"), (2, 3, "Cost"), (4, 26, "Source")]):
        change = AssetContent(
            kind="skill",
            name="Evidence check",
            scope="Review synthetic evidence",
            content={"instructions": f"{method} check. Verify assumptions against original evidence."},
        )
        with patch("time.time", return_value=day_ts(draft_day)):
            prop = app.assets.propose_build(
                f"study-clock-{i}", "method-clock", change, {"synthetic": True}, "Controlled clock case", parent_version=prior
            )
            pids.append(prop["proposal_id"])
        with patch("time.time", return_value=day_ts(decision_day)):
            ref = app.assets.record_review(prop["proposal_id"], "auditor", [{"checked": True}], True)
            decided = app.assets.decide(prop["proposal_id"], ref, approve=True)
            assert decided["adopted_at"] == day_ts(decision_day)
            assert decided["activated_at"] == day_ts(decision_day)
            assert decided["activated"] is True
            prior = decided["version"]
            versions.append(prior)

    # 1. A -> B -> A reactivation preserves content-addressed version birth (Day 1) while recording Day 26 activation!
    assert versions[2] == versions[0] and versions[1] != versions[0]
    assert app.assets.active("method-clock")["created"] == day_ts(1)
    by_id = {item["id"]: item for item in app.assets.proposals("adopted")}
    assert by_id[pids[2]]["created"] == day_ts(4)
    assert by_id[pids[2]]["adopted_at"] == day_ts(26)
    assert by_id[pids[2]]["activated_at"] == day_ts(26)
    assert by_id[pids[2]]["timing_basis"] == "recorded"
    # Proposal 0 keeps its own Day 1 activation (never overwritten by Proposal 2's Day 26 reactivation of same version)
    assert by_id[pids[0]]["activated_at"] == day_ts(1)

    # 2. Lineage activations and rollback return event carry Day 26 (NOT draft Day 4)
    lineage = app.assets.lineage("method-clock")
    assert [(a["proposal_id"], (a["at"] - base) / 86400.0) for a in lineage["activations"]] == [
        (pids[0], 1.0),
        (pids[1], 3.0),
        (pids[2], 26.0),
    ]
    rollback_returns = [e for e in lineage["events"] if e["kind"] == "rollback"]
    assert rollback_returns and rollback_returns[-1]["at"] == day_ts(26)

    # 3. Manual rollback on Day 28 (no proposal row) emits an activation event visible in lineage & activations()
    with patch("time.time", return_value=day_ts(28)):
        app.assets.rollback("method-clock", versions[1], "Revert to cost check")
    acts = app.assets.activations(asset_id="method-clock", since=day_ts(27))
    assert len(acts) == 1
    assert acts[0]["proposal_id"] is None and acts[0]["kind"] == "rollback" and acts[0]["at"] == day_ts(28)

    # 4. Legacy proposal row (decided=NULL, no proposal_id on asset_activate) surfaces timing_basis='legacy_unknown'
    legacy_asset = AssetContent(kind="skill", name="Legacy skill", scope="Legacy", content={"instructions": "Legacy instruction."})
    app.store.db.execute(
        "INSERT INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)",
        ("proposal-legacy-1", "study-legacy", "skill-legacy", None, canonical({"asset": legacy_asset.model_dump(), "rationale": "old"}), canonical([]), "adopted", "rev-old", day_ts(5)),
    )
    app.store.db.commit()
    legacy = next(item for item in app.assets.proposals("adopted") if item["id"] == "proposal-legacy-1")
    assert legacy["adopted_at"] is None and legacy["activated_at"] is None and legacy["timing_basis"] == "legacy_unknown"

    # 5. Assets.declined() respects recorded adoption/decision timestamps rather than draft created timestamps
    with patch("time.time", return_value=day_ts(20)):
        declined_prop = app.assets.propose_build(
            "study-declined", "method-clock", AssetContent(kind="skill", name="Evidence check", scope="s", content={"instructions": "Rejected check."}),
            {"synthetic": True}, "To be declined", parent_version=versions[1],
        )
    with patch("time.time", return_value=day_ts(29)):
        ref = app.assets.record_review(declined_prop["proposal_id"], "auditor", [{"checked": True}], True)
        app.assets.decide(declined_prop["proposal_id"], ref, approve=False, reason="Not needed")
    # Rejected on Day 29 > last reviewed adoption on Day 26 -> must be returned by declined() even though drafted Day 20 < Day 26!
    assert declined_prop["proposal_id"] in app.assets.declined(["method-clock"])

    # 6. RA-V2-05(b): rollback() commits asset_activate and asset_rollback atomically in ONE transaction
    # Note: Day 28 rolled back to versions[1], so active is currently versions[1]; roll back to versions[0] now.
    with patch("time.time", return_value=day_ts(31)):
        app.assets.rollback("method-clock", versions[0], "Revert to v0 atomically")
    rb_events = app.store.db.execute(
        "SELECT kind, created FROM events WHERE kind IN ('asset_activate', 'asset_rollback') AND created = ? ORDER BY seq",
        (day_ts(31),),
    ).fetchall()
    assert [row["kind"] for row in rb_events] == ["asset_activate", "asset_rollback"]
    # Simulated failure before commit rolls back BOTH asset activation and asset_rollback event atomically
    before_active = app.assets.active("method-clock")["version"]
    before_count = app.store.db.execute("SELECT COUNT(*) FROM events WHERE kind='asset_rollback'").fetchone()[0]
    with pytest.raises(RuntimeError, match="forced_mid_tx"):
        with app.store.transaction():
            app.assets.rollback("method-clock", versions[1], "Should roll back atomically on outer abort")
            raise RuntimeError("forced_mid_tx")
    assert app.assets.active("method-clock")["version"] == before_active
    assert app.store.db.execute("SELECT COUNT(*) FROM events WHERE kind='asset_rollback'").fetchone()[0] == before_count
