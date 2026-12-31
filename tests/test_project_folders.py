"""Project folders (platform design §131): folders arrange a project's members for the user and never move, rename or
copy an object; no placement means the project root; leaving a project removes that project's placement only."""

import pytest

from raqs.contracts import Refusal
from raqs.outputs import OutputSpec
from raqs.projects import ProjectSpec


def test_folders_nest_rename_and_delete_without_touching_their_members(app):
    project = app.projects.create(ProjectSpec(name="Momentum line"))["id"]
    app.projects.create_folder(project, " Round 1 ")
    app.projects.create_folder(project, "Round 1/References")
    with pytest.raises(Refusal, match="first"):
        app.projects.create_folder(project, "Round 2/Notes")
    with pytest.raises(Refusal, match="already"):
        app.projects.create_folder(project, "Round 1")
    with pytest.raises(Refusal, match="levels"):
        app.projects.create_folder(project, "a/b/c/d")
    with pytest.raises(Refusal, match="name"):
        app.projects.create_folder(project, "Round 1//x")
    app.projects.place(project, "resource", "res-1", "Round 1/References")
    app.projects.place(project, "conversation", "17", "Round 1")
    shown = app.projects.get(project)
    assert shown["folders"] == ["Round 1", "Round 1/References"], "names are trimmed and canonical"
    assert {(item["kind"], item["ref"], item["folder"]) for item in shown["placements"]} == {("resource", "res-1", "Round 1/References"), ("conversation", "17", "Round 1")}

    renamed = app.projects.rename_folder(project, "Round 1", "First round")
    assert renamed["folders"] == ["First round", "First round/References"], "a rename carries its subfolders"
    assert {(item["ref"], item["folder"]) for item in renamed["placements"]} == {("res-1", "First round/References"), ("17", "First round")}, "members move with the folder, keeping their ids"
    with pytest.raises(Refusal, match="itself"):
        app.projects.rename_folder(project, "First round", "First round/References/x")

    emptied = app.projects.delete_folder(project, "First round")
    assert emptied == {"folders": [], "placements": []}, "deleting returns members to the project root; nothing else is touched"


def test_wildcards_in_names_are_literal_and_placing_needs_a_real_folder(app):
    project = app.projects.create(ProjectSpec(name="Line"))["id"]
    app.projects.create_folder(project, "50%_done")
    app.projects.create_folder(project, "50x")
    app.projects.create_folder(project, "50x/inner")
    app.projects.place(project, "file", "projects/p/notes.md", "50x/inner")
    after = app.projects.delete_folder(project, "50%_done")
    assert after["folders"] == ["50x", "50x/inner"] and after["placements"][0]["folder"] == "50x/inner", "% and _ never match other folders"
    with pytest.raises(Refusal, match="No folder"):
        app.projects.place(project, "study", "study-1", "Missing")
    with pytest.raises(Refusal, match="arrange"):
        app.projects.place(project, "dataset", "data-1", "50x")
    assert app.projects.place(project, "file", "projects/p/notes.md", None)["placements"] == [], "None puts a member back at the root"


def test_leaving_a_project_removes_only_that_project_s_placement(app):
    first = app.projects.create(ProjectSpec(name="First"))["id"]
    second = app.projects.create(ProjectSpec(name="Second"))["id"]
    for project in (first, second):
        app.projects.create_folder(project, "References")
        app.projects.link(project, "resource", "res-shared")
        app.projects.place(project, "resource", "res-shared", "References")
    app.projects.unlink(first, "resource", "res-shared")
    assert app.projects.folders(first)["placements"] == [], "the source left the first project"
    assert app.projects.folders(second)["placements"] == [{"kind": "resource", "ref": "res-shared", "folder": "References"}], "the shared source keeps its place in the other project"
    assert app.projects.folders(first)["folders"] == ["References"], "the folder itself stays"


def test_an_output_moved_with_its_conversation_leaves_the_old_folder_and_unfiled_is_not_the_root(app):
    first = app.projects.create(ProjectSpec(name="First"))["id"]
    second = app.projects.create(ProjectSpec(name="Second"))["id"]
    spec = OutputSpec(key="reply:e9", title="Company X's moat", summary="A view.", at=100.0, source={"request": "r2", "entry": 9})
    output = app.outputs.sync("11", first, [spec])["outputs"][0]
    loose = app.outputs.sync("12", None, [OutputSpec(key="reply:e3", title="A quick answer", summary="Unfiled.", at=101.0, source={"request": "r3", "entry": 3})])["outputs"][0]
    app.projects.create_folder(first, "Round 1")
    app.projects.place(first, "output", output, "Round 1")
    assert [item["id"] for item in app.outputs.list(unfiled=True)["outputs"]] == [loose], "not in a project is its own state"
    assert [item["id"] for item in app.outputs.list(project=first)["outputs"]] == [output], "at the root or in a folder, it is still a member"
    with pytest.raises(Refusal, match="choose one"):
        app.outputs.list(project=first, unfiled=True)
    app.outputs.sync("11", second, [spec])
    assert app.projects.folders(first)["placements"] == [], "its place in the old project goes with it"
    assert [item["id"] for item in app.outputs.list(project=second)["outputs"]] == [output]
