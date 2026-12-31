"""Outputs (platform design §46): what one piece of work delivered, with what it made attached; a conversation's outputs
are what the host says its records hold now; labels come from the attachments; any output is read wherever its project."""

import pytest
from conftest import admit

from raqs.app import App
from raqs.contracts import Refusal
from raqs.outputs import OutputSpec, ensure_tables
from raqs.projects import ProjectSpec


def delivered(key, title="Broker views on momentum", summary="All three expect medium-term momentum.", **extra):
    return OutputSpec(key=key, title=title, summary=summary, at=100.0, **extra)


def test_a_conversation_s_outputs_are_what_its_records_say_now(app):
    project = app.projects.create(ProjectSpec(name="Momentum line"))["id"]
    unit = dict(source={"request": "r1", "unit": "w1"}, evidence=("resource-1:p3",), body="outputs/11/unit-w1.md", body_digest="d1")
    reply = dict(title="Company X's moat", source={"request": "r2", "entry": 9})
    first = app.outputs.sync("11", project, [delivered("unit:w1", **unit), delivered("reply:e9", **reply)])
    assert first["changed"] == 2
    other = app.outputs.sync("12", project, [delivered("unit:w1", title="Another conversation's unit")])
    ids = {item["title"]: item["id"] for item in app.outputs.list(project=project)["outputs"]}
    assert set(ids) == {"Broker views on momentum", "Company X's moat", "Another conversation's unit"}
    assert ids["Another conversation's unit"] not in first["outputs"], "a unit name is unique only within its conversation"
    kept = app.outputs.describe(ids["Broker views on momentum"])
    assert (kept["body"], kept["body_digest"], kept["versions"], kept["pinned"]) == ("outputs/11/unit-w1.md", "d1", 1, False)
    assert "kind" not in kept, "outputs have no kinds"

    # The request that produced the reply was taken back: the host no longer names it, and says its entry went with
    # the revert. The output is kept and readable, labelled (§58.11).
    taken = app.outputs.sync("11", project, [delivered("unit:w1", **unit)], taken_back={"entries": [9]})
    assert taken["changed"] == 1
    assert app.outputs.describe(ids["Company X's moat"])["state"] == "taken_back"
    assert "its request was taken back" in app.outputs.describe(ids["Company X's moat"], current=True)["not_current"]
    assert ids["Company X's moat"] not in {item["id"] for item in app.outputs.list(project=project)["outputs"]}, "browsing lists current outputs"
    assert ids["Company X's moat"] in {item["id"] for item in app.outputs.list(project=project, kept=True)["outputs"]}
    assert app.outputs.sync("11", project, [delivered("unit:w1", **unit)])["changed"] == 0, "the same set writes nothing"
    # Derived again, it is current again.
    app.outputs.sync("11", project, [delivered("unit:w1", **unit), delivered("reply:e9", **reply)])
    assert app.outputs.describe(ids["Company X's moat"])["state"] == "current"
    app.outputs.sync("11", project, [delivered("unit:w1", **unit)])
    assert app.outputs.describe(ids["Company X's moat"])["state"] == "replaced", "dropped for another reason, it reads as replaced"
    assert app.outputs.describe(other["outputs"][0])["state"] == "current", "a conversation's set never touches another's"

    # A new body is the next version; words or a move are not.
    app.outputs.sync("11", project, [delivered("unit:w1", summary="Two of three expect momentum.", **unit)])
    reworded = app.outputs.describe(ids["Broker views on momentum"])
    assert reworded["versions"] == 1 and reworded["summary"] == "Two of three expect momentum."
    assert reworded["updated"] == 100.0, "worded again, it is no newer than its source"
    app.outputs.sync("11", project, [delivered("unit:w1", summary="Two of three expect momentum after costs.", **{**unit, "body_digest": "d2"}).model_copy(update={"at": 250.0})])
    again = app.outputs.describe(ids["Broker views on momentum"])
    assert (again["updated"], again["versions"]) == (250.0, 2), "delivered again later with a new body, it is the next version"
    moved = app.projects.create(ProjectSpec(name="Another line"))["id"]
    app.outputs.sync("11", moved, [delivered("unit:w1", summary="Two of three expect momentum after costs.", **{**unit, "body_digest": "d2"}).model_copy(update={"at": 250.0})])
    assert [item["title"] for item in app.outputs.list(project=moved)["outputs"]] == ["Broker views on momentum"]
    assert app.outputs.describe(ids["Broker views on momentum"])["versions"] == 2, "a move is not a new version"


def test_a_removed_conversation_keeps_what_it_made_and_drops_what_it_only_said(app):
    app.outputs.sync("11", None, [delivered("unit:w1"), delivered("reply:e3", title="A table", attachments=("file:notes/table.md",))])
    released = app.outputs.sync("11", None, [delivered("reply:e3", title="A table", attachments=("file:notes/table.md",))], released=True)
    listed = app.outputs.list()["outputs"]
    assert [item["title"] for item in listed] == ["A table"] and released["changed"] == 2
    assert listed[0]["source"]["conversation_removed"] is True, "it says its conversation was removed"


def test_any_current_output_is_read_wherever_its_project(app):
    """A project decides what a conversation is shown, not what it may read (maintainer 2026-10-22)."""
    project = app.projects.create(ProjectSpec(name="Momentum line"))["id"]
    app.outputs.sync("11", project, [delivered("unit:w1")])
    app.outputs.sync("30", None, [delivered("reply:e2", title="Outside any project")])
    inside = app.outputs.list(project=project)["outputs"][0]["id"]
    loose = app.outputs.list(conversation="30")["outputs"][0]["id"]
    assert [item["id"] for item in app.outputs.list(project=project)["outputs"]] == [inside], "a project lists only its own"
    assert app.outputs.describe(inside, current=True)["projects"] == [project], "read from anywhere, it says where it belongs"
    assert app.outputs.describe(loose, current=True)["projects"] == []
    assert [item["id"] for item in app.outputs.list(query="outside any project")["outputs"]] == [loose], "a search covers every project"
    app.outputs.sync("30", None, [])
    assert "later work replaced it" in app.outputs.describe(loose, current=True)["not_current"], "kept and read, said not to be current"
    assert app.outputs.describe(loose)["state"] == "replaced", "a page still opens it, labelled"


def test_pins_search_and_pages(app):
    app.outputs.sync("11", None, [delivered("unit:w1"), delivered("reply:e5", title="Moat notes", summary="Switching costs.")])
    moat = app.outputs.list(query="switching costs")["outputs"]
    assert [item["title"] for item in moat] == ["Moat notes"]
    assert app.outputs.pin(moat[0]["id"], True) == {"id": moat[0]["id"], "pinned": True}
    assert [item["title"] for item in app.outputs.list(pinned=True)["outputs"]] == ["Moat notes"]
    assert [item["title"] for item in app.outputs.list(pinned=False)["outputs"]] == ["Broker views on momentum"]
    page = app.outputs.list(limit=1)
    assert page["total"] == 2 and page["next_offset"] == 1
    with pytest.raises(Refusal, match="output_label"):
        app.outputs.list(label="written")
    with pytest.raises(Refusal, match="output_missing"):
        app.outputs.pin("output-0000000000000000", True)
    with pytest.raises(Refusal, match="output_attachment"):
        app.outputs.sync("11", None, [delivered("unit:w1", attachments=("note:mine.md",))])


@pytest.mark.engine
def test_labels_come_from_what_is_attached(app, research_request, candidate):
    study = admit(app, research_request)
    app.outputs.sync("11", None, [delivered(f"study:{study.id}", title="Does momentum hold?", attachments=(f"study:{study.id}",))])
    listed = app.outputs.list()["outputs"]
    assert listed[0]["labels"] == ["simulated"], "nothing measured yet, on simulated data"
    assert app.outputs.list(label="backtested")["total"] == 0
    study.call("backtest.run", {"candidate": candidate.model_dump(mode="json")})
    measured = app.outputs.list(label="backtested")["outputs"]
    assert [item["title"] for item in measured] == ["Does momentum hold?"] and measured[0]["labels"] == ["backtested", "simulated"]
    report = measured[0]["attachments"][0]
    assert (report["kind"], report["id"], report["experiments"], report["simulated"]) == ("study", study.id, 1, True)

    # An attachment the engine no longer holds is said to be missing; it is not a label.
    app.outputs.sync("12", None, [delivered("reply:e1", title="A lost ranking", attachments=("comparison:art-missing",))])
    lost = app.outputs.list(conversation="12")["outputs"][0]
    assert lost["labels"] == [] and lost["attachments"][0]["missing"] is True


def test_a_report_s_attachment_follows_its_newest_version(app, research_request):
    from raqs.contracts import TaskRequest

    first = admit(app, research_request)
    app.studies.stop(first.id, "cancelled", "Ended for the test")
    second = admit(app, TaskRequest.model_validate({**research_request.model_dump(mode="json"), "revises": first.id}))
    app.outputs.sync("11", None, [delivered(f"study:{first.id}", attachments=(f"study:{first.id}",))])
    report = app.outputs.list()["outputs"][0]["attachments"][0]
    assert (report["id"], report["versions"]) == (second.id, 2), "the thread's newest version is what it opens"


def test_outputs_from_before_one_kind_are_dropped_and_derived_again(app, tmp_path):
    app.store.db.execute("DROP TABLE outputs")
    app.store.db.execute("CREATE TABLE outputs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL)")
    app.store.db.execute("INSERT INTO outputs VALUES('output-old', 'report', 'An old report')")
    app.store.db.commit()
    ensure_tables(app.store)
    assert app.outputs.list()["total"] == 0, "the host derives every output again at its next start"
    App(tmp_path, app.settings)
    app.outputs.sync("11", None, [delivered("unit:w1")])
    assert app.outputs.list()["total"] == 1


def test_generic_evidence_never_becomes_a_backtested_comparison(app):
    for kind, body in [
        ("operator_requirement", {"title": "Synthetic requirement", "text": "No checks were executed."}),
        ("operator_requirement", {"ranking": [], "text": "A ranking-shaped source is still evidence, not a computed result."}),
        ("cohort_selection", {"ranking": [], "trials": 0}),
        ("strategy_comparison", {"search": {}, "test": {}}),
    ]:
        ref = app.store.put(body, kind=kind, scope="shared")
        synced = app.outputs.sync("11", None, [delivered("reply:e1", attachments=(f"comparison:{ref}",), evidence=(ref,))])
        item = app.outputs.describe(synced["outputs"][0])
        assert "backtested" not in item["labels"]
        assert app.outputs.list(label="backtested", conversation="11")["total"] == 0
        assert item["evidence"] == [ref]
        if kind != "cohort_selection":
            assert item["attachments"][0]["missing"] is True
            assert "Ranking of" not in item["attachments"][0]["title"]


def test_which_outputs_hold_a_file_whatever_became_of_them(app):
    """§132: a file's page and Documents say which Artifacts hold it, as their text or attached; a replaced one still
    holds it, labelled."""
    app.outputs.sync("11", None, [delivered("reply:e3", title="A table", attachments=("file:notes/table.md",)), delivered("unit:w1", title="Plan", attachments=("file:notes/plan.md", "study:study-x"))])
    app.outputs.sync("11", None, [delivered("reply:e3", title="A table", attachments=("file:notes/table.md",))])
    app.outputs.sync("12", None, [delivered("submit:e5", title="The table, written up", source={"file": "notes/table.md", "submitted": 5})])
    held = app.outputs.file_holders()
    assert sorted(held) == ["notes/plan.md", "notes/table.md"], "only files, by path; a study attachment is not a file"
    assert [(item["title"], item["state"], item["as"]) for item in held["notes/plan.md"]] == [("Plan", "replaced", "attached")], "a replaced output still holds its file"
    assert sorted((item["title"], item["as"]) for item in held["notes/table.md"]) == [("A table", "attached"), ("The table, written up", "text")]


def test_a_body_the_host_renders_is_versioned_by_its_content_and_an_edit_by_its_text(app):
    """§175: the same facts rendered again replace the body in place; new facts are a new version; an output stored
    before content keys takes its first key as it is; a body edited since the host rendered it is versioned by its text,
    and the key of the host's rendering stays for its next one."""
    body = dict(source={"request": "r1", "unit": "w1"}, body="outputs/11/study.md")
    def version():
        return app.outputs.describe(next(item["id"] for item in app.outputs.list()["outputs"]))["versions"]

    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="text-1")])
    assert version() == 1
    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="text-2", content_key="facts-1")])
    assert version() == 1, "an output stored before content keys takes its first key as it is"
    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="text-3", content_key="facts-1")])
    assert version() == 1, "the same facts rendered again are the same version"
    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="text-4", content_key="facts-2")])
    assert version() == 2, "new facts are a new version"
    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="edited")])
    assert version() == 3, "an edit since the host rendered it is a new version, by its text"
    assert app.store.db.execute("SELECT content_key FROM outputs").fetchone()["content_key"] == "facts-2", "the host's last rendering keeps its key"
    app.outputs.sync("11", None, [delivered("study:s1", **body, body_digest="text-5", content_key="facts-3")])
    assert version() == 4


def test_cited_handles_are_named_by_their_owners(app, market):
    """§175: runs, artifacts (including 1-hop derived analyses), factors and datasets are named by what their records
    say, with study/run/purpose/has_artifact provenance; unknown handles are omitted."""
    import json

    from conftest import create

    from raqs.contracts import Candidate, Protocol, TaskRequest

    dates = market["dates"]
    protocol = Protocol(train_end=dates[29], search_start=dates[30], search_end=dates[69], accept_start=dates[70], accept_end=dates[-1])
    task = create(app, TaskRequest(objective="Labels.", dataset=market["id"], protocol=protocol))
    candidate = Candidate(name="five-day reversal", expression="-($close/Ref($close,5)-1)", top_k=2)
    factor_run = app.engine.run(task, market["id"], protocol, candidate, purpose="factor")
    run = app.engine.run(task, market["id"], protocol, candidate)
    analysis = app.registry.call("backtest.analyze", {"artifact_id": run["artifact_id"]}, app.studies.context(task))
    no_art_run = "run-" + "f" * 24
    with app.store.transaction():
        row = dict(app.store.db.execute("SELECT * FROM runs WHERE id=?", (run["run_id"],)).fetchone())
        row.update(id=no_art_run, candidate=json.dumps({"name": "broken candidate"}), status="failed", artifact_id=None)
        cols = ", ".join(row)
        app.store.db.execute(f"INSERT INTO runs ({cols}) VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))
    factors = app.factors.find()["factors"]
    factor_id = factors[0]["id"] if factors else None
    labels = app.outputs.evidence_labels([
        run["run_id"],
        factor_run["run_id"],
        no_art_run,
        run["artifact_id"],
        analysis["artifact_id"],
        f"{run['artifact_id']}:/factors/horizon_summary",
        *([factor_id] if factor_id else []),
        market["id"],
        "art-missing",
        "note-x",
    ])
    origin = {"label": "Backtest run · five-day reversal", "study": task, "run": run["run_id"], "purpose": "backtest"}
    assert labels[run["run_id"]] == {**origin, "has_artifact": True}
    assert labels[run["artifact_id"]] == origin
    assert labels[factor_run["run_id"]] == {
        "label": "Signal diagnostic · five-day reversal",
        "study": task,
        "run": factor_run["run_id"],
        "purpose": "factor",
        "has_artifact": True,
    }
    assert labels[no_art_run] == {
        "label": "Backtest run · broken candidate",
        "study": task,
        "run": no_art_run,
        "purpose": "backtest",
        "has_artifact": False,
    }
    assert labels[analysis["artifact_id"]]["study"] == task
    assert labels[analysis["artifact_id"]]["run"] == run["run_id"]
    assert labels[analysis["artifact_id"]]["purpose"] == "backtest"
    assert labels[f"{run['artifact_id']}:/factors/horizon_summary"]["label"] == "Backtest run · five-day reversal · factors horizon summary"
    if factor_id:
        assert labels[factor_id]["factor"] == factor_id and labels[factor_id]["label"].startswith("Factor · ")
    assert labels[market["id"]]["label"].startswith("Dataset · ") and labels[market["id"]]["label"].endswith(f"{dates[0]} to {dates[-1]}")
    assert "art-missing" not in labels and "note-x" not in labels


def test_a_project_tree_counts_outputs_without_bodies_and_reads_one_page_by_their_ids(app):
    """§193 P1/P2: a tree orders and counts a project's outputs from their index, kept ones included, and reads the
    titles of exactly the outputs one page names, however old, instead of the newest page."""
    project = app.projects.create(ProjectSpec(name="Momentum line"))["id"]
    app.outputs.sync("11", project, [delivered(f"unit:w{n}", title=f"Round {n}") for n in range(1, 4)])
    app.outputs.sync("11", project, [delivered("unit:w1", title="Round 1"), delivered("unit:w2", title="Round 2")])
    index = app.outputs.index(project)
    assert len(index) == 3 and {item["state"] for item in index} == {"current", "replaced"}, "kept outputs are members too"
    assert set(index[0]) == {"id", "updated", "state"}, "no bodies, titles or summaries"
    assert len(app.outputs.index(project, kept=False)) == 2
    oldest = index[-1]["id"]
    named = app.outputs.list(ids=[oldest], kept=True)["outputs"]
    assert [item["id"] for item in named] == [oldest]
    assert app.outputs.list(ids=[], kept=True)["outputs"] == [], "no names, no outputs"


def test_formal_publication_idempotency_preserves_the_whole_same_body_manifest(app):
    original = OutputSpec(
        key="note:execution",
        title="Execution note",
        body="notes/execution.md",
        body_digest="a" * 64,
        attachments=("file:notes/costs.csv",),
        file_versions={"notes/costs.csv": "b" * 64},
        evidence=("work:11/u1@23",),
        source={"request": "first", "plan": "p1", "call": "request-1"},
        at=1,
    )
    newer = original.model_copy(update={
        "file_versions": {"notes/costs.csv": "c" * 64},
        "evidence": ("work:11/u1@42",),
        "source": {"request": "second", "plan": "p1", "call": "request-2"},
        "at": 2,
    })
    first = app.outputs.publish("11", None, "request-1", original)
    assert app.outputs.publish("11", None, "request-1", original)["publication"] == first["publication"]
    with pytest.raises(Refusal, match="publication_conflict"):
        app.outputs.publish("11", None, "request-1", newer)
    second = app.outputs.publish("11", None, "request-2", newer)
    assert first["id"] == second["id"] and first["publication"] != second["publication"]
    assert first["body"] == second["body"]
    assert not app.outputs.publication(first["id"], first["publication"])["current"]
    assert first["attachments"][0]["sha256"] == "b" * 64
    assert second["attachments"][0]["sha256"] == "c" * 64
    assert first["evidence"] == [{"ref": "work:11/u1@23"}]
    assert second["evidence"] == [{"ref": "work:11/u1@42"}]
    edited_draft = newer.model_copy(update={"file_versions": {"notes/costs.csv": "d" * 64}})
    app.outputs.sync("11", None, [edited_draft])
    assert app.outputs.describe(first["id"])["publication"] == second["publication"]
    assert len(app.outputs.publications(first["id"])) == 2
    edited_body = newer.model_copy(update={"body_digest": "e" * 64, "at": 3})
    app.outputs.sync("11", None, [edited_body])
    third_pub = app.outputs.describe(first["id"])["publication"]
    assert third_pub not in {first["publication"], second["publication"]}
    assert app.outputs.publication(first["id"], third_pub)["body"]["sha256"] == "e" * 64
    assert app.outputs.publication(first["id"], second["publication"])["body"]["sha256"] == "a" * 64
    app.outputs.sync("11", None, [original], taken_back={"requests": ["second"]})
    assert app.outputs.describe(first["id"])["publication"] == first["publication"]
    with pytest.raises(Refusal, match="publication_missing"):
        app.outputs.publication("output-another", first["publication"])
    app.outputs.sync("11", None, [], taken_back={"requests": ["second"]})
    assert app.outputs.publication(first["id"], first["publication"])["body"] == first["body"]

def test_a_published_study_attachment_reopens_its_original_report_after_revision(app, research_request):
    study = admit(app, research_request)
    source = app.store.put({"fee_bps": 12}, kind="test_original", task_id=study.id)
    app.studies.finish(study.id, "Original reported evidence.", [source], [], report={"verdict": "First report",
        "findings": ["The signed rate is 12 basis points."], "limitations": [], "next_steps": []})
    spec = OutputSpec(key="note:report", title="Measured report", body="memo.md", body_digest="a" * 64, file_versions={},
        attachments=(f"study:{study.id}",), evidence=(study.id,), at=1)
    first = app.outputs.publish("11", None, "publish-first", spec)
    app.studies.revise_report(study.id, {"verdict": "Revised narrative", "findings": ["It did not establish executions."],
        "limitations": [], "next_steps": []}, "Qualify actual use")
    assert app.outputs.publish("11", None, "publish-first", spec)["publication"] == first["publication"]
    second = app.outputs.publish("11", None, "publish-second", spec)
    assert first["publication"] != second["publication"]
    assert app.outputs.publication_report(first["id"], first["publication"], 0)["narrative"]["verdict"] == "First report"
    assert app.outputs.publication_report(second["id"], second["publication"], 0)["narrative"]["verdict"] == "Revised narrative"
    assert app.outputs.publication_evidence(first["id"], first["publication"], study.id)["narrative_version"] == 1
    with pytest.raises(Refusal, match="publication_missing"):
        app.outputs.publication_evidence(first["id"], first["publication"], source)
    (app.store.root / "artifacts" / f"{first['attachments'][0]['report']}.json").unlink()
    with pytest.raises(Refusal, match="publication_missing"):
        app.outputs.publication_report(first["id"], first["publication"], 0)
    assert app.outputs.publication_report(second["id"], second["publication"], 0)["narrative_version"] == 2


def test_publication_evidence_preserves_exact_sections_and_workspace_grants(app, research_request):
    study = admit(app, research_request)
    shared = app.store.put({"daily": [10, 12, 16], "internal": "other section"}, kind="test", scope="shared")
    private = app.store.put({"unpublished": True}, kind="test", scope="accept", task_id=study.id)
    section = f"{shared}:daily[1:2]"
    spec = OutputSpec(key="note:original", title="A cited slice", body="memo.md", body_digest="a" * 64, file_versions={},
        evidence=(section, private), at=1)
    published = app.outputs.publish("11", None, "publish-slice", spec)
    identity = (published["id"], published["publication"])
    page = app.outputs.publication_evidence(*identity, section)
    assert page["evidence_ref"] == section and page["content"] == "[12]"
    with pytest.raises(Refusal, match="publication_missing"):
        app.outputs.publication_evidence(*identity, shared)
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.outputs.publication_evidence(*identity, private)
