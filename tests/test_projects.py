"""Projects: a study draft starts from its project's defaults, trials count across the research line, and a holdout
window's earlier use is read across projects."""

import pytest
from conftest import admit

from raqs.context import WorkspaceContext
from raqs.contracts import Refusal, TaskRequest
from raqs.projects import ProjectSpec


def call(app, name, arguments=None, project=None):
    context = WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app, project=project)
    return app.registry.call(name, arguments or {}, context)


def test_a_draft_in_a_project_starts_from_its_defaults_and_the_conversation_wins(app, research_request):
    project = app.projects.create(ProjectSpec(name="Volume reversal", dataset=research_request.dataset, defaults={"sell_tax_bps": 5, "fee_bps": 3, "price_limits": "a_share"}))
    drafted = call(app, "study.draft", {"objective": "Does a volume spike reverse?", "auto_fields": []}, project=project["id"])
    protocol = drafted["request"]["protocol"]
    assert drafted["request"]["dataset"] == research_request.dataset, "the project's dataset fills the draft"
    assert app.projects.of("dataset", research_request.dataset) == [project["id"]], "its default dataset is used by the project"
    assert protocol["sell_tax_bps"] == 5 and protocol["fee_bps"] == 3 and protocol["price_limits"] == "a_share"
    said = call(app, "study.draft", {"objective": "Same, with my own fee", "auto_fields": [], "protocol": {"fee_bps": 8}}, project=project["id"])
    assert said["request"]["protocol"]["fee_bps"] == 8 and said["request"]["protocol"]["sell_tax_bps"] == 5
    with pytest.raises(Refusal, match="study_dataset"):
        call(app, "study.draft", {"objective": "No project, no dataset"})
    with pytest.raises(ValueError):
        ProjectSpec(name="Bad", defaults={"objective": "not a measurement field"})
    with pytest.raises(Refusal, match="project_defaults"):
        app.projects.create(ProjectSpec(name="Bad limits", defaults={"limit_threshold": 3}))
    # A project may set only its holdout window; the windows it sets must be in protocol order.
    held = app.projects.create(ProjectSpec(name="Holdout only", defaults={"accept_start": "2024-01-02", "accept_end": "2024-06-28"}))
    assert held["defaults"] == {"accept_start": "2024-01-02", "accept_end": "2024-06-28"}
    with pytest.raises(Refusal, match="search_end must come before accept_start"):
        app.projects.create(ProjectSpec(name="Overlap", defaults={"search_end": "2024-03-01", "accept_start": "2024-03-01"}))


@pytest.mark.engine
def test_trials_count_across_a_research_line_and_a_holdout_window_remembers_its_use(app, research_request, candidate):
    project = app.projects.create(ProjectSpec(name="Momentum line", dataset=research_request.dataset))
    first = admit(app, research_request)
    app.projects.link(project["id"], "study", first.id)
    runs = [first.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": k}).model_dump(mode="json")}) for k in (2, 3)]
    searched = app.studies.holdout_uses(research_request.dataset, (research_request.protocol.search_start, research_request.protocol.search_end))
    assert [item["kind"] for item in searched] == ["search", "search"], "a later study cannot call an already searched interval unseen"
    assert {item["run_id"] for item in searched} == {item["run_id"] for item in runs}
    app.studies.finish(first.id, "Measured.", [runs[0]["artifact_id"]], [], runs[0]["run_id"], {"verdict": "Two settings.", "findings": ["Both lost."], "limitations": [], "next_steps": []})
    evaluated = call(app, "study.evaluate", {"study_id": first.id})
    assert evaluated["holdout_history"] == [], "the first look at the window"

    second = admit(app, TaskRequest.model_validate(research_request.model_dump(mode="json")))
    app.projects.link(project["id"], "study", second.id)
    more = [second.call("backtest.run", {"candidate": candidate.model_copy(update={"top_k": k}).model_dump(mode="json")}) for k in (2, 4)]
    audit = second.call("selection.audit", {"artifact_ids": [run["artifact_id"] for run in more]})
    assert audit["prior_trials"] == {"thread": 0, "project": 2, "lineage": 0, "factors": 0, "total": 2}, "the line's earlier study counts, once: it also measured the same signal"
    assert audit["dsr"]["assumed_independent_trials"] == 4
    app.studies.finish(second.id, "Measured again.", [more[0]["artifact_id"]], [], more[0]["run_id"], {"verdict": "Still weak.", "findings": ["No better."], "limitations": [], "next_steps": []})
    report = app.studies.report(second.id)
    assert report["trials"]["project"] == 2 and report["projects"] == [project["id"]]
    assert report["budget"]["runs"] == [{"purpose": "backtest", "status": "completed", "count": 2}], "what its experiments were"
    assert [item["study_id"] for item in report["holdout_history"]] == [first.id], "the window was used before, by the line's first study"
    evaluated_second = call(app, "study.evaluate", {"study_id": second.id})
    assert "already looked at by 1 earlier study before" in evaluated_second["holdout_note"]
    assert app.studies.report(first.id)["holdout_history"] == [], "a later look does not make the first one less independent"
    window = (research_request.protocol.accept_start, research_request.protocol.accept_end)
    windows = {key: getattr(research_request.protocol, key) for key in ("train_end", "search_start", "search_end", "accept_start", "accept_end")}
    drafted = call(app, "study.draft", {"objective": "A third look", "dataset": research_request.dataset, "auto_fields": [], "protocol": windows})
    assert [item["study_id"] for item in drafted["holdout_used_by"]] == [first.id, second.id] and "not a first look" in drafted["holdout_note"]
    later = app.studies.holdout_uses(research_request.dataset, (window[1], "2999-12-31"))
    assert [item["overlap"] for item in later] == [[window[1], window[1]]] * 2, "sharing one day of holdout is overlap"
    assert app.studies.holdout_uses(research_request.dataset, ("2999-01-01", "2999-12-31")) == []
    shown = app.projects.get(project["id"])
    assert [item["study_id"] for item in shown["studies"]] == [first.id, second.id] and shown["experiments"] == 4
    app.projects.unlink(project["id"], "study", first.id)
    assert app.studies.trials(second.id)["project"] == 0, "a study moved out of the line no longer counts with it"
