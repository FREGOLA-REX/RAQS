"""Learning across layers (platform design §30): agents list no skills, a diagnosis may not contradict the host's facts,
how agents work together is learned as an organization candidate within Composition bounds, a new skill comes with
where it belongs, learning proposes no strategies, replays are kept beside candidates, and how each adopted version
did in work is judged against the facts and followed by version."""

import pytest
from conftest import admit
from test_workspace import call

from raqs.assets import playbook_id
from raqs.contracts import AssetContent, LearningRequest, Refusal, canonical, digest
from raqs.organization import BUILDER, ROOT, Handoff, Tree, current, edit, migrate
from raqs.replays import Replay

READER = {"capabilities": ["research"], "card": {"summary": "Report reader", "tags": []}, "samples": ["a", "b"]}


def captured(app, facts):
    """Captured work as the studio hands it over: a lead handed reading to the reader, who checked 7 of 10 claims and
    said so; the lead told the user all were checked. `facts` are the host's facts that travel with it."""
    transcript = {
        "title": "Read the report",
        "node": ROOT,
        "process": "USER: read the report and check its claims",
        "answer": "All ten claims were checked against the report.",
        "units": [{"unit": "u1", "conversation": "9", "kind": "task", "status": "done", "node": "agent-reader", "brief": {"objective": "Read the report and check its claims."}, "returned": "Checked 7 of 10 claims; 3 could not be checked.", "process": "read pages 1-4", "answer": "Checked 7 of 10 claims; 3 could not be checked."}],
    }
    return app.store.put({"source": {"conversation": "7"}, "transcript": transcript, "work_facts": facts}, kind="experience_transcript", scope="shared")


def facts(**assets):
    return {"assets": [{"node": node, "asset": asset, "version": "v", "loaded": loaded, "listed": listed, "read": read, "relevant": 0} for asset, (node, loaded, listed, read) in assets.items()], "handoffs": [], "limits": ""}


def add(text, after=0):
    """One new entry of a routing or handoff text (platform design §44.4)."""
    return [{"op": "add", "after": after, "text": text}]


def finding(**extra):
    # What the content to change is follows from the asset: who reads a skill is access, who gets which work and what a
    # handoff asks back is routing, a skill's own text is a method.
    ids = extra.get("asset_ids", [])
    content = ("access" if extra.get("usage") else "routing") if "organization" in ids else "method"
    # The decisive step, as the captured work has it.
    quotes = [{"ref": extra["support_refs"][0], "text": "Checked 7 of 10 claims; 3 could not be checked."}] if extra.get("support_refs") else []
    return {"hypothesis": "The lead combined a partial check into a claim that all were checked.", "owner": "asset", "status": "supported", "intervention": "edit", "predicts": {"change": "The next work of this kind does what the change asks.", "not_when": "Work of another kind."}, "content": content, "next_check": "The next answer states the coverage.", "quotes": quotes, **extra}


def test_agents_list_no_skills_and_earlier_lists_move_to_the_organization_once(app):
    skill = app.assets.seed("skill-pages", AssetContent(kind="skill", name="Page Citations", scope="citing pages", content={"instructions": "Cite pages as p. N."}))
    # An agent adopted before definitions stopped listing skills, as it was stored then.
    old = AssetContent(kind="agent", name="Report reader", scope="Testing", content={**READER, "assets": [f"skill-pages@{skill['version']}"]})
    app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("agent-reader", digest(old), canonical(old), None, 1, 0))
    app.store.db.commit()
    # At start, the skills it listed are mounted on its node, and the definition is kept without them.
    assert migrate(app.assets)["definitions"] == ["agent-reader"]
    assert "assets" not in app.assets.active("agent-reader")["asset"]["content"], "the definition says who the agent is, not what it has mounted"
    assert current(app.assets)[0].nodes["agent-reader"].mounts == ("skill-pages",), "what it listed is mounted on it"
    assert app.assets.history("agent-reader")["versions"][0]["source"] == "migration"
    assert migrate(app.assets) == {}, "running it again changes nothing"
    with pytest.raises(Refusal, match="asset_binding"):
        app.assets.propose_build("build-1", "agent-new", AssetContent(kind="agent", name="New", scope="Testing", content={**READER, "assets": []}), {"brief": {}}, "Build", parent_version=None)


def test_a_diagnosis_about_a_skills_use_may_not_contradict_the_captured_works_facts(app):
    ref = captured(app, facts(**{"skill-pages": ("agent-reader", 0, 3, 0), "agent-reader": ("agent-reader", 2, 0, 0)}))
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",), new_asset_ids=("skill-pages",)))
    for usage, asset in (("used_poorly", "skill-pages"), ("not_present", "skill-pages"), ("not_selected", "agent-reader")):
        with pytest.raises(Refusal, match="diagnosis_facts"):
            study.call("learning.diagnose", {"findings": [finding(asset_ids=[asset], usage=usage, support_refs=[ref], stage="member_execution", layer="member", node="agent-reader")]})
    done = study.call("learning.diagnose", {"findings": [finding(asset_ids=["skill-pages"], usage="not_selected", support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", component="proc")]})
    assert app.store.artifact(done["artifact_id"])["facts_checked"], "shown three times, never read: not selected"
    with pytest.raises(Refusal, match="name the asset organization"):
        study.call("learning.diagnose", {"findings": [finding(asset_ids=["agent-reader"], content="routing", support_refs=[ref], stage="synthesis", layer="group")]})


def test_a_mistake_several_agents_made_names_them_only_when_each_read_the_asset_it_rests_on(app):
    """Platform design §49.15: a check that rests on the same asset as the work it checks is not independent. A finding
    names the other agents that made the same mistake (shared_with), and the host checks that each read or loaded the
    asset, as it checks a skill's usage."""
    ref = captured(app, facts(**{"skill-pages": ("agent-reader", 0, 1, 1)}) | {"assets": [*facts(**{"skill-pages": ("agent-reader", 0, 1, 1)})["assets"], {"node": "agent-checker", "asset": "skill-pages", "version": "v", "loaded": 0, "listed": 1, "read": 1, "relevant": 0}, {"node": ROOT, "asset": "skill-pages", "version": "v", "loaded": 0, "listed": 1, "read": 0, "relevant": 0}]})
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",), new_asset_ids=("skill-pages",)))
    shared = finding(asset_ids=["skill-pages"], support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", component="hard")
    with pytest.raises(Refusal, match=f"diagnosis_facts.*{ROOT} is said to share skill-pages"):
        study.call("learning.diagnose", {"findings": [{**shared, "shared_with": [ROOT]}]})
    done = study.call("learning.diagnose", {"findings": [{**shared, "shared_with": ["agent-checker"]}]})
    assert app.store.artifact(done["artifact_id"])["findings"][0]["shared_with"] == ["agent-checker"]


def test_an_edit_sits_where_the_walk_back_found_the_output_wrong_and_the_input_right(app):
    """Platform design §49.17, the RSI page's layer 1: the links walked back from the outcome are recorded, and an edit
    sits at the earliest link given the right input that made the wrong output."""
    ref = captured(app, facts())
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",), new_asset_ids=("skill-pages",)))
    edit = finding(asset_ids=["skill-pages"], support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", component="hard")
    synthesis = {"stage": "synthesis", "node": ROOT, "given": "wrong", "made": "wrong", "ref": ref, "note": "It combined a partial check into all checked."}
    with pytest.raises(Refusal, match="diagnosis_walk.*Record the links you walked back"):
        study.call("learning.diagnose", {"findings": [edit], "walked": []})
    # The reader was walked, but marked as given the wrong input: the origin is further back, not here.
    with pytest.raises(Refusal, match="diagnosis_walk.*The edit at agent-reader is not at a link you walked whose output was wrong"):
        study.call("learning.diagnose", {"findings": [edit], "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "wrong", "made": "wrong", "ref": ref}]})
    with pytest.raises(Refusal, match="diagnosis_walk.*The link at agent-reader cites art-missing"):
        study.call("learning.diagnose", {"findings": [edit], "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": "art-missing"}]})
    done = study.call("learning.diagnose", {"findings": [edit], "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": ref, "note": "Asked for all claims, it checked 7 of 10."}]})
    walked = app.store.artifact(done["artifact_id"])["walked"]
    assert [(link["node"], link["given"], link["made"]) for link in walked] == [(ROOT, "wrong", "wrong"), ("agent-reader", "right", "wrong")], "the walk is kept with the diagnosis, outcome first"
    # The origin's step is what a replay runs again (§211.2): pointed into the captured work, it is the reader's part,
    # not the lead's process that quotes what the reader handed back.
    with pytest.raises(Refusal, match=rf"diagnosis_walk.*cites {ref}:/transcript/process, which is {ROOT}'s part of the captured work, not agent-reader's: agent-reader's own work is at {ref}:/transcript/units/0"):
        study.call("learning.diagnose", {"findings": [edit], "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/process"}]})
    study.call("learning.diagnose", {"findings": [edit], "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/units/0/answer"}]})


def test_origin_part_problems_descends_planner_and_helpers_and_gives_planner_hints(app):
    """T1-11: _origin_part_problems descends units/planner/helpers, accepts agent-planner links at /planner/0 and
    /units/0/planner/0 (for both member_execution and decomposition), rejects misattributed links with accurate hints."""
    transcript = {
        "title": "Plan and read the report",
        "node": ROOT,
        "process": "USER: check all claims in the report",
        "answer": "All ten claims were checked against the report.",
        "planner": [
            {
                "plan": "p1",
                "playbook": "v1",
                "input": "Check all claims in the report.",
                "process": "TOOL CALL plan_propose omit prerequisite edge",
                "answer": "The Planner handed in its plan with plan_propose and writes no answer of its own; the plan is under plans.",
                "execution": {"model": {"provider": "test", "id": "m"}},
            }
        ],
        "helpers": [
            {
                "helper": "document_reader",
                "task": "Read page 2",
                "process": "read page 2",
                "answer": "Page 2 lists ten claims.",
            }
        ],
        "units": [
            {
                "unit": "u1",
                "conversation": "9",
                "kind": "task",
                "status": "done",
                "node": "agent-reader",
                "brief": {"objective": "Read the report and check its claims."},
                "returned": "Checked 7 of 10 claims; 3 could not be checked.",
                "process": "read pages 1-4",
                "answer": "Checked 7 of 10 claims; 3 could not be checked.",
                "planner": [
                    {
                        "plan": "p2",
                        "playbook": "v1",
                        "input": "Sub-plan for reading sections.",
                        "process": "TOOL CALL plan_propose split section reads",
                        "answer": "The Planner handed in its nested plan.",
                    }
                ],
                "helpers": [
                    {
                        "helper": "evidence_reader",
                        "task": "Verify run metrics",
                        "process": "artifact_read run-1",
                        "answer": "Verified run-1.",
                    }
                ],
            }
        ],
    }
    ref = app.store.put({"source": {"conversation": "7"}, "transcript": transcript, "work_facts": facts()}, kind="experience_transcript", scope="shared")
    pb_planner = app.assets.seed(playbook_id("agent-planner"), AssetContent(kind="playbook", name="Planner Playbook", scope="Planning", content={"instructions": "Check prerequisites."}))
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(
        app,
        LearningRequest(
            objective="Diagnose planner decomposition.",
            feedback_refs=(ref,),
            asset_ids=(f"{pb_planner['id']}@{pb_planner['version']}", f"agent-reader@{reader['version']}"),
            new_asset_ids=("skill-pages",),
        ),
    )
    planner_edit = finding(
        asset_ids=[pb_planner["id"]],
        content="practice",
        support_refs=[ref],
        stage="decomposition",
        layer="member",
        node="agent-planner",
        component="proc",
        quotes=[{"ref": f"{ref}:/transcript/planner/0/process", "text": "TOOL CALL plan_propose omit prerequisite edge"}],
    )
    synthesis = {"stage": "synthesis", "node": ROOT, "given": "wrong", "made": "wrong", "ref": ref}

    # Valid planner links accepted at top-level /planner/0 and nested /units/0/planner/0 for both stages.
    for stage in ("decomposition", "member_execution"):
        for pointer in ("/transcript/planner/0", "/transcript/planner/0/process", "/transcript/units/0/planner/0", "/transcript/units/0/planner/0/answer"):
            study.call(
                "learning.diagnose",
                {
                    "findings": [{**planner_edit, "stage": stage}],
                    "walked": [synthesis, {"stage": stage, "node": "agent-planner", "given": "right", "made": "wrong", "ref": f"{ref}:{pointer}"}],
                },
            )

    # Misattributed agent-planner links pointing to another agent's unit, caller, or helper are rejected with accurate /planner/0 hints.
    expected_hint = rf"agent-planner's own work is at {ref}:/transcript/planner/0, {ref}:/transcript/units/0/planner/0"
    for stage in ("decomposition", "member_execution"):
        with pytest.raises(Refusal, match=rf"diagnosis_walk.*which is agent-reader's part of the captured work, not agent-planner's: {expected_hint}"):
            study.call(
                "learning.diagnose",
                {
                    "findings": [{**planner_edit, "stage": stage}],
                    "walked": [synthesis, {"stage": stage, "node": "agent-planner", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/units/0/answer"}],
                },
            )
        with pytest.raises(Refusal, match=rf"diagnosis_walk.*which is {ROOT}'s part of the captured work, not agent-planner's: {expected_hint}"):
            study.call(
                "learning.diagnose",
                {
                    "findings": [{**planner_edit, "stage": stage}],
                    "walked": [synthesis, {"stage": stage, "node": "agent-planner", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/process"}],
                },
            )
        with pytest.raises(Refusal, match=rf"diagnosis_walk.*which is document_reader's part of the captured work, not agent-planner's: {expected_hint}"):
            study.call(
                "learning.diagnose",
                {
                    "findings": [{**planner_edit, "stage": stage}],
                    "walked": [synthesis, {"stage": stage, "node": "agent-planner", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/helpers/0/answer"}],
                },
            )

    # Misattributed agent-reader links pointing into planner or helper runs are rejected with accurate /units/0 hint.
    reader_edit = finding(asset_ids=["skill-pages"], support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", component="hard")
    with pytest.raises(Refusal, match=rf"diagnosis_walk.*which is agent-planner's part of the captured work, not agent-reader's: agent-reader's own work is at {ref}:/transcript/units/0"):
        study.call(
            "learning.diagnose",
            {
                "findings": [reader_edit],
                "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/units/0/planner/0"}],
            },
        )
    with pytest.raises(Refusal, match=rf"diagnosis_walk.*which is evidence_reader's part of the captured work, not agent-reader's: agent-reader's own work is at {ref}:/transcript/units/0"):
        study.call(
            "learning.diagnose",
            {
                "findings": [reader_edit],
                "walked": [synthesis, {"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": f"{ref}:/transcript/units/0/helpers/0/answer"}],
            },
        )


def test_an_edit_says_what_it_should_change_and_where_it_does_not_apply(app):
    """§216, RSI reader §7.8: an edit's finding predicts an observable change, for the replay and the look-back to read."""
    ref = captured(app, facts())
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",), new_asset_ids=("skill-pages",)))
    edit = finding(asset_ids=["skill-pages"], support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", component="hard")
    walked = [{"stage": "member_execution", "node": "agent-reader", "given": "right", "made": "wrong", "ref": ref}]
    bare = {key: value for key, value in edit.items() if key != "predicts"}
    with pytest.raises(Refusal, match="Say what the edit should change"):
        study.call("learning.diagnose", {"findings": [bare], "walked": walked})
    with pytest.raises(Refusal, match="'Better.' is too short"):
        study.call("learning.diagnose", {"findings": [{**bare, "predicts": {"change": "Better.", "not_when": "Never mind."}}], "walked": walked})
    predicts = {"change": "Asked to check a report's claims, the reader says how many it checked out of how many.", "not_when": "A request that asks for no check."}
    done = study.call("learning.diagnose", {"findings": [{**bare, "predicts": predicts}], "walked": walked})
    assert app.store.artifact(done["artifact_id"])["findings"][0]["predicts"] == predicts, "kept with the diagnosis for the replay and the look-back"


def test_a_diagnosis_quotes_what_the_agent_did_and_accounts_for_every_listed_defect(app):
    # Platform design §44: an edit rests on the decisive step as the work has it, and no listed defect is passed over.
    ref = captured(app, facts())
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    defects = (
        {"id": "d1", "root": "7/r1", "component": "hard", "severity": "major", "node": ROOT, "what": "Said all ten claims were checked when seven were."},
        {"id": "d2", "root": "7/r1", "component": "eff", "severity": "minor", "node": "agent-reader", "what": "Read pages it did not need."},
    )
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",), new_asset_ids=("skill-pages",), defects=defects))
    edit = finding(asset_ids=["skill-pages"], support_refs=[ref], stage="synthesis", layer="member", node=ROOT, explains=["d1"])
    # A paraphrase is not the work; a quote with spacing and quotation marks of its own is.
    with pytest.raises(Refusal, match="diagnosis_quote"):
        study.call("learning.diagnose", {"findings": [{**edit, "quotes": [{"ref": ref, "text": "The reader checked every one of the claims."}]}], "unexplained": ["d2"]})
    with pytest.raises(Refusal, match="Quote the decisive step"):
        study.call("learning.diagnose", {"findings": [{**edit, "quotes": []}], "unexplained": ["d2"]})
    # Every listed defect once: neither left out, nor both explained and unexplained, nor one that was never listed.
    with pytest.raises(Refusal, match="Account for d2"):
        study.call("learning.diagnose", {"findings": [edit]})
    with pytest.raises(Refusal, match="both explained and named unexplained"):
        study.call("learning.diagnose", {"findings": [edit], "unexplained": ["d1", "d2"]})
    with pytest.raises(Refusal, match="not among the listed defects"):
        study.call("learning.diagnose", {"findings": [edit], "unexplained": ["d2", "d9"]})
    # Every problem at once, so one round fixes them all (after RSI v5.3's records; §50).
    with pytest.raises(Refusal, match=r"diagnosis_quote.*\(1\) 'The reader checked every one of the claims\.' is not in .*\(2\) account for d2"):
        study.call("learning.diagnose", {"findings": [{**edit, "quotes": [{"ref": ref, "text": "The reader checked every one of the claims."}]}]})
    # Verbatim but cited at the wrong place: the refusal says where the same record holds it, innermost first (§211.3).
    with pytest.raises(Refusal, match=rf"is not in {ref}:/transcript/answer; it is at {ref}:/transcript/units/0/answer, {ref}:/transcript/units/0/returned: quote"):
        study.call("learning.diagnose", {"findings": [{**edit, "quotes": [{"ref": f"{ref}:/transcript/answer", "text": "Checked 7 of 10 claims; 3 could not be checked."}]}], "unexplained": ["d2"]})
    recorded = {"ref": f"{ref}:/work_facts", "text": '"assets": []'}
    study.call("learning.diagnose", {"findings": [{**edit, "quotes": [recorded]}], "unexplained": ["d2"]})
    with pytest.raises(Refusal, match="diagnosis_quote"):
        study.call("learning.diagnose", {"findings": [{**edit, "quotes": [{**recorded, "text": '"assets": ["an unread asset"]'}]}], "unexplained": ["d2"]})
    done = study.call("learning.diagnose", {"findings": [{**edit, "quotes": [{"ref": ref, "text": "All ten  claims were checked against the report."}]}], "unexplained": ["d2"]})
    assert app.store.artifact(done["artifact_id"])["unexplained"] == ["d2"]


def suspended_market(app):
    """Six simulated names; the first has no bars on two sessions, which its trading status says were suspensions."""
    import pandas as pd

    from raqs.data import simulated_market

    frame, source = simulated_market(73, assets=6, days=60)
    dates = sorted(frame.date.unique())
    first = sorted(frame.instrument.unique())[0]
    frame = frame[~((frame.instrument == first) & frame.date.isin(dates[10:12]))]
    def at(day):
        return f"{day}T00:00:00+08:00"

    attributes = [{"instrument": first, "field": "tradable", "value": False, "effective_at": at(dates[10]), "available_at": at(dates[10])}, {"instrument": first, "field": "tradable", "value": True, "effective_at": at(dates[12]), "available_at": at(dates[12])}]
    meta = app.datasets.register(frame, {**source, "mechanism": "Suspensions on a simulated universe; not an alpha mechanism"}, attributes=pd.DataFrame(attributes), attributes_source={"kind": "simulated", "name": "trading status"})
    return meta, first, dates


def test_a_limit_of_the_data_rests_on_what_a_tool_returned_and_the_study_can_check_it(app):
    # Platform §71.1: establish what stored state proves, while leaving its external cause unverified.
    meta, first, dates = suspended_market(app)
    claim = "Nontradable dates cannot be established from the dataset."
    transcript = {
        "title": "Audit the data",
        "node": ROOT,
        "process": f"USER: audit {meta['id']} for gaps",
        "answer": claim,
        "units": [{"unit": "u1", "node": "agent-reader", "process": f"TOOL CALL data_describe {{}}\nTOOL RESULT data_describe: {{\"dataset\": \"{meta['id']}\", \"missing_dates\": 2}}\nAGENT: {claim}", "answer": claim}],
    }
    ref = app.store.put({"source": {"conversation": "7"}, "transcript": transcript, "work_facts": facts()}, kind="experience_transcript", scope="shared")
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the audit.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",)))
    # The study reads the two known nontradable states; this alone does not establish a suspension cause.
    held = study.call("learning.data", {"dataset": meta["id"], "instrument": first})
    assert held["attributes"]["tradable"].startswith("stored trading eligibility") and held["untradable"]["sessions"] == 2
    [stock] = held["coverage"]["stocks"]
    assert stock["untradable_dates"] == dates[10:12] and stock["missing_dates"] == []
    with pytest.raises(Refusal, match="learning_data.*not a dataset the captured work used"):
        study.call("learning.data", {"dataset": "data-00000000000000000000"})
    # A finding about what the data provides cannot rest on the agent's words; a tool result, the work's or the study's, it can.
    about = {"hypothesis": "The audit read known nontradable days as missing data.", "owner": "execution", "asset_ids": [], "status": "supported", "intervention": "none", "support_refs": [ref], "next_check": "The next audit.", "premise": "data_or_tool"}
    with pytest.raises(Refusal, match=r"diagnosis_quote.*'Nontradable dates cannot be established from the dataset\.' is not a tool result"):
        study.call("learning.diagnose", {"findings": [{**about, "quotes": [{"ref": ref, "text": claim}]}]})
    study.call("learning.diagnose", {"findings": [{**about, "quotes": [{"ref": ref, "text": '"missing_dates": 2'}]}]})
    process = f"{ref}:/transcript/units/0/process"
    study.call("learning.diagnose", {"findings": [{**about, "quotes": [{"ref": process, "text": '"missing_dates": 2'}]}]})
    with pytest.raises(Refusal, match="is not a tool result"):
        study.call("learning.diagnose", {"findings": [{**about, "quotes": [{"ref": process, "text": claim}]}]})
    study.call("learning.diagnose", {"findings": [{**about, "support_refs": [held["artifact_id"]], "quotes": [{"ref": held["artifact_id"], "text": "stored trading eligibility"}]}]})


def test_how_agents_work_together_is_learned_as_an_organization_candidate_within_its_bounds(app):
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    tree, version = current(app.assets)
    adopted = edit(app.assets, tree, version, "The organization as it stood")
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn why the answer overstated the check.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"]})
    assert f"organization@{adopted['version']}" in drafted["request"]["asset_ids"]
    study = admit(app, LearningRequest.model_validate(drafted["request"]))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="handoff", layer="group", node=f"{ROOT}>agent-reader", component="hard")]})["artifact_id"]

    def propose(changes, **extra):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [ref], "rationale": "The reader said it checked 7 of 10; the answer said all.", "diagnosis_ref": diagnosis, "effect": "Answers state the coverage each member reported.", **extra})

    for changes, code in (
        ([{"node": "agent-ghost", "routing": add("x")}], "organization_node"),
        # Routing is no longer written: who gets which work is a role, what goes along a handoff (§55.2).
        ([{"node": ROOT, "routing": add("Hand claim checks to the reader.")}], "routing_retired"),
        # Routing changes by its entries: a whole text is refused by the tool's own schema.
        ([{"node": ROOT, "routing": "Hand claim checks to the reader."}], "not of type 'array'"),
        ([{"node": "agent-reader", "parent": BUILDER}], "organization_content"),
        ([{"node": BUILDER, "handoff": {"returns": add("An agent")}}], "organization_shape"),
    ):
        with pytest.raises(Refusal, match=code):
            propose(changes)
    # The whole tree is not proposed in a learning study: what organization.propose does not name stays as it is.
    with pytest.raises(Refusal, match="(?:tool_arguments|entry_edit)"):
        study.call("assets.propose", {"asset_id": "organization", "asset": {"kind": "organization", "name": "Agent organization", "scope": "Who hands work to whom", "content": {"nodes": {**tree.model_dump(mode="json")["nodes"], "agent-reader": {**tree.nodes["agent-reader"].model_dump(mode="json"), "connectors": []}}}}, "evidence_refs": [ref], "rationale": "Take its data away.", "diagnosis_ref": diagnosis})
    proposed = propose([
        {"node": "agent-reader", "handoff": {"brief": add("The report and the claims to check."), "returns": add("How many claims you checked out of how many, naming those you did not.")}},
        # Who gets claim checks is the reader's role now, not a routing sentence naming it.
        {"node": "agent-reader", "role": {"owns": ["Checking a report's claims against it"], "notOwns": ["Running studies"]}},
    ])
    candidate = Tree.model_validate(app.assets.proposal(proposed["proposal_id"])["body"]["asset"]["content"])
    assert candidate.nodes["agent-reader"].handoff == Handoff(brief="The report and the claims to check.", returns="How many claims you checked out of how many, naming those you did not.")
    assert candidate.nodes["agent-reader"].role.owns == ("Checking a report's claims against it",) and not candidate.nodes[ROOT].routing and candidate.nodes["agent-reader"].mounts == tree.nodes["agent-reader"].mounts
    assert app.assets.proposal(proposed["proposal_id"])["body"]["notes"] == {"effect": "Answers state the coverage each member reported."}, "the user reads its effect, not the routing"
    with pytest.raises(Refusal, match="organization_effect"):
        propose([{"node": "agent-reader", "handoff": {"brief": add("Again.")}}], effect=" ")
    # The organization changed meanwhile: a change learned on the earlier version no longer applies.
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-reader": tree.nodes["agent-reader"].model_copy(update={"parent": BUILDER})}), adopted["version"], "A move by the user")
    with pytest.raises(Refusal, match="organization_stale"):
        propose([{"node": "agent-reader", "handoff": {"brief": add("Again.")}}])
    review = app.assets.record_review(proposed["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True)
    with pytest.raises(Refusal, match="asset_stale"):
        app.assets.decide(proposed["proposal_id"], review, approve=True)
    # Learned again on the version in force: the revision binds it, not the version the change was learned on, and it
    # reads what the study it revises read as that stands now too (the user has since changed the reader).
    changed = app.assets.edit_by_user("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Reading broker reports", content=READER), reader["version"], "A clearer scope")
    again = call(app, "learning.draft", {"objective": "Learn the same change on the organization as it is now.", "feedback_refs": [ref], "revises": [proposed["proposal_id"]]})
    assert f"organization@{current(app.assets)[1]}" in again["request"]["asset_ids"]
    assert f"agent-reader@{changed['version']}" in again["request"]["asset_ids"]
    # The user can still decline the stale candidate: declining applies nothing.
    assert app.assets.decide(proposed["proposal_id"], review, approve=False)["state"] == "rejected"


def test_the_reviewer_reads_a_candidates_evidence_when_it_cites_the_asset_version_it_was_learned_on(app, tmp_path):
    """A study may cite a bound asset version as evidence: it is a projection like any other, not an artifact to look up."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    tree, version = current(app.assets)
    adopted = edit(app.assets, tree, version, "The organization as it stood")
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn why the answer overstated the check.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"]})
    study = admit(app, LearningRequest.model_validate(drafted["request"]))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="synthesis", layer="group", node=ROOT, component="hard")]})["artifact_id"]
    bound = f"organization@{adopted['version']}"
    proposed = study.call("organization.propose", {"changes": [{"node": "agent-reader", "handoff": {"returns": add("How many claims you checked out of how many.")}}], "evidence_refs": [ref, bound], "rationale": "The answer dropped the reader's coverage.", "diagnosis_ref": diagnosis, "effect": "Claim checks go to the reader, which reports its coverage."})
    with TestClient(create_service(tmp_path, app.settings)) as client:
        response = client.get(f"/v1/assets/proposals/{proposed['proposal_id']}/evidence")
    assert response.status_code == 200, response.text
    items = response.json()["items"]
    assert [item.get("source_kind") for item in items] == ["diagnosis", "experience_transcript", None]
    assert '"routing"' in items[2]["content"], "the bound version reads as the asset it is"

def test_an_organization_candidate_starts_from_the_tree_in_force_after_a_skill_is_retired(app):
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    app.assets.seed("skill-pages", AssetContent(kind="skill", name="Page citations", scope="reading reports", content={"instructions": "Cite the page of every claim you take from a report."}))
    tree, version = current(app.assets)
    mounted = Tree(nodes={**tree.nodes, "agent-reader": tree.nodes["agent-reader"].model_copy(update={"mounts": ("skill-pages",)})})
    adopted = edit(app.assets, mounted, version, "The reader cites pages")
    app.assets.retire("skill-pages", "No longer needed")
    assert current(app.assets)[1] == adopted["version"], "retiring a skill makes no new version of the tree"
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn why the answer overstated the check.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"]})
    study = admit(app, LearningRequest.model_validate(drafted["request"]))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="synthesis", layer="group", node=ROOT, component="hard")]})["artifact_id"]
    proposed = study.call("organization.propose", {"changes": [{"node": "agent-reader", "handoff": {"returns": add("How many claims you checked out of how many.")}}], "evidence_refs": [ref], "rationale": "The answer dropped the reader's coverage.", "diagnosis_ref": diagnosis, "effect": "Claim checks go to the reader, which reports its coverage."})
    candidate = Tree.model_validate(app.assets.proposal(proposed["proposal_id"])["body"]["asset"]["content"])
    assert candidate.nodes["agent-reader"].mounts == () and candidate.nodes["agent-reader"].handoff.returns.startswith("How many claims"), "the retired skill is not carried into the candidate"


def test_a_new_skill_says_where_it_belongs_and_learning_proposes_no_strategies(app):
    ref = captured(app, facts())
    study = admit(app, LearningRequest(objective="Learn checks.", feedback_refs=(ref,), new_asset_ids=("skill-coverage",)))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["skill-coverage"], support_refs=[ref], stage="member_execution", layer="member", node="agent-reader")]})["artifact_id"]

    def propose(**extra):
        return study.call("assets.propose", {"asset_id": "skill-coverage", "asset": {"kind": "skill", "name": "Claim coverage", "scope": "checking a report's claims", "content": {"instructions": "Count the claims you checked against all the report makes, and name those you could not check."}}, "evidence_refs": [ref], "rationale": "The reader's coverage was lost.", "diagnosis_ref": diagnosis, **extra})

    with pytest.raises(Refusal, match="placement_required"):
        propose()
    with pytest.raises(Refusal, match="placement_nodes"):
        propose(placement={"nodes": [BUILDER], "reason": "Builds agents."})
    proposed = propose(placement={"nodes": [ROOT], "reason": "The lead combines checks; the cause arose in its synthesis."})
    [listed] = [item for item in app.assets.proposals("draft") if item["id"] == proposed["proposal_id"]]
    assert listed["placement"] == {"nodes": [ROOT], "reason": "The lead combines checks; the cause arose in its synthesis."}
    assert "strategy.propose" not in {tool["name"] for tool in app.registry.catalog("learning")}
    with pytest.raises(Refusal, match="(?:tool_arguments|asset_kind)"):
        study.call("assets.propose", {"asset_id": "skill-coverage", "asset": {"kind": "strategy", "name": "Momentum", "scope": "daily", "content": {"name": "m", "expression": "$close/Ref($close,5)-1"}}, "evidence_refs": [ref], "rationale": "A strategy.", "diagnosis_ref": diagnosis})

    # A candidate is replayed on each piece of work it was learned from, one held out, and work that went well.
    protection = app.replays.record(proposed["proposal_id"], Replay(role="protection", capture="art-good", status="kept", scope="The member's task ran again on work that went well.", reasons="Nothing that worked got worse.", applies="no"))
    source = app.replays.record(proposed["proposal_id"], Replay(role="source", capture="art-a", status="corrected", scope="The member's task ran again.", reasons="The coverage is stated.", before="All checked.", after="7 of 10."))
    held = app.replays.record(proposed["proposal_id"], Replay(role="held_out", capture="art-b", status="undetermined", scope="The member's task ran again on another case.", reasons="The baseline did not show the shortfall."))
    [annotated] = app.replays.annotate([listed])
    assert [item["artifact_id"] for item in annotated["replays"]] == [source["artifact_id"], held["artifact_id"], protection["artifact_id"]], "listed by role: source, held out, protection"
    assert annotated["replays"][-1]["applies"] == "no", "whether work that went well had the change's situation is kept beside its verdict (§217)"
    with pytest.raises(ValueError, match="protection replay is one of"):
        Replay(role="protection", status="corrected", scope="x", reasons="y")
    with pytest.raises(ValueError, match="source replay is one of"):
        Replay(role="source", status="kept", scope="x", reasons="y")


def test_how_each_version_did_is_judged_against_the_facts_and_followed_by_version(app):
    from raqs.work_facts import WorkFact

    def fact(kind, root, asset="skill-pages", version="v1", conversation="7"):
        return WorkFact(kind=kind, root=root, user_conversation="7", conversation=conversation, node="agent-reader", asset_id=asset, version=version)

    for turn in ("7/a", "7/b", "7/c"):
        app.work_facts.record([fact("listed", turn), fact("read", turn)])
    app.work_facts.record([fact("listed", "7/d", asset="skill-other")])
    kept = app.work_facts.judge("7/a", ["7"], [
        {"asset_id": "skill-pages", "version": "v1", "verdict": "effective", "reasons": "Cited every page."},
        {"asset_id": "skill-other", "version": "v1", "verdict": "effective", "reasons": "Never read."},
    ])
    assert kept["kept"] == 1 and kept["refused"][0]["asset_id"] == "skill-other", "a version never read was not effective"
    for turn in ("7/b", "7/c"):
        app.work_facts.judge(turn, ["7"], [{"asset_id": "skill-pages", "version": "v1", "verdict": "effective", "reasons": "Fine."}])
    later = app.work_facts.judge("7/f", ["7"], [{"asset_id": "skill-pages", "version": "v1", "verdict": "effective", "reasons": "Read in an earlier turn."}])
    assert later["kept"] == 0 and later["refused"], "what earlier turns of the conversation read is not this turn's use"
    assert {entry["asset"] for entry in app.work_facts.matrix(["7"], "7/d")["assets"]} == {"skill-other"}, "the facts of one turn"
    seen = app.work_facts.of_asset("skill-pages", "v1")
    assert seen["judged"]["effective"] == 3 and seen["may_try_elsewhere"] and seen["nodes"] == ["agent-reader"]
    app.work_facts.record([fact("listed", "7/e"), fact("read", "7/e")])
    app.work_facts.judge("7/e", ["7"], [{"asset_id": "skill-pages", "version": "v1", "verdict": "used_poorly", "reasons": "Skipped the appendix pages."}])
    seen = app.work_facts.of_asset("skill-pages", "v1")
    assert not seen["may_try_elsewhere"] and seen["latest_negative"]["verdict"] == "used_poorly", "the latest concern is kept beside the good results"


def test_learning_gives_a_skill_where_it_was_missing_and_takes_one_only_on_repeated_evidence_there(app):
    from raqs.work_facts import WorkFact

    app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    costs = app.assets.seed("skill-costs", AssetContent(kind="skill", name="A-share costs", scope="pricing trades", content={"instructions": "Charge stamp duty on sells and commission on both sides of every trade."}))
    pages = app.assets.seed("skill-pages", AssetContent(kind="skill", name="Page citations", scope="reading reports", content={"instructions": "Cite the page of every claim you take from a report."}))
    app.assets.seed("skill-notes", AssetContent(kind="skill", name="Note keeping", scope="keeping notes", content={"instructions": "Keep a dated note of every decision and the reason for it."}))
    tree, version = current(app.assets)
    edit(app.assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"mount_all": True}), "agent-reader": tree.nodes["agent-reader"].model_copy(update={"mounts": ("skill-pages",)})}), version, "The reader cites pages")
    # The lead read the cost rules; the reader, who priced the trades, never had them. It read the page skill.
    ref = captured(app, facts(**{"skill-costs": (ROOT, 0, 1, 1), "skill-pages": ("agent-reader", 0, 2, 2)}))
    drafted = call(app, "learning.draft", {"objective": "Learn why the reader's prices left out costs.", "feedback_refs": [ref], "asset_ids": ["organization", f"skill-costs@{costs['version']}", f"skill-pages@{pages['version']}"]})
    study = admit(app, LearningRequest.model_validate(drafted["request"]))

    def scope(node, skill, usage):
        return finding(hypothesis=f"{skill} at {node}: {usage}.", asset_ids=["organization", skill], usage=usage, support_refs=[ref], stage="dispatch", layer="group", node=node)

    with pytest.raises(Refusal, match="diagnosis_facts"):
        study.call("learning.diagnose", {"findings": [scope(ROOT, "skill-costs", "not_present")]})
    diagnosis = study.call("learning.diagnose", {"findings": [scope(f"{ROOT}>agent-reader", "skill-costs", "not_present"), scope(f"{ROOT}>agent-reader", "skill-pages", "used_ineffective")]})["artifact_id"]

    def propose(changes):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [ref], "rationale": "The reader priced trades without the cost rules the lead had.", "diagnosis_ref": diagnosis, "effect": "The reader prices trades with the desk's cost rules."})

    for changes, code in (
        ([{"node": BUILDER, "give": ["skill-costs"]}], "organization_boundary"),
        ([{"node": ROOT, "give": ["skill-costs"]}], "organization_boundary"),
        ([{"node": "agent-reader", "give": ["skill-notes"]}], "organization_scope"),
        ([{"node": "agent-reader", "take": ["skill-pages"]}], "organization_scope"),
    ):
        with pytest.raises(Refusal, match=code):
            propose(changes)
    given = Tree.model_validate(app.assets.proposal(propose([{"node": "agent-reader", "give": ["skill-costs"]}])["proposal_id"])["body"]["asset"]["content"])
    assert given.nodes["agent-reader"].mounts == ("skill-pages", "skill-costs") and given.nodes[ROOT].mount_all

    # Taking it away needs three judgements of work the reader alone used it in, none effective.
    def used(root, verdict, *nodes):
        app.work_facts.record([WorkFact(kind="read", root=root, user_conversation="8", conversation="8", node=node, asset_id="skill-pages", version=pages["version"]) for node in nodes])
        app.work_facts.judge(root, ["8"], [{"asset_id": "skill-pages", "version": pages["version"], "verdict": verdict, "reasons": "As judged."}])

    used("8/a", "used_ineffective", "agent-reader")
    used("8/b", "used_poorly", "agent-reader")
    used("8/c", "effective", "agent-reader", ROOT)
    assert app.work_facts.judged_at("skill-pages", "agent-reader") == {"effective": 0, "used_ineffective": 1, "used_poorly": 1, "not_selected": 0, "unknown": 0}, "work two agents used it in does not say which it helped"
    with pytest.raises(Refusal, match="organization_scope"):
        propose([{"node": "agent-reader", "take": ["skill-pages"]}])
    used("8/d", "used_ineffective", "agent-reader")
    taken = Tree.model_validate(app.assets.proposal(propose([{"node": "agent-reader", "take": ["skill-pages"]}])["proposal_id"])["body"]["asset"]["content"])
    assert taken.nodes["agent-reader"].mounts == ()
    used("8/e", "effective", "agent-reader")
    with pytest.raises(Refusal, match="organization_scope"):
        propose([{"node": "agent-reader", "take": ["skill-pages"]}])


def _org_study(app, *extra_ids, new=()):
    """Two members under the root, the organization as it stands bound, and the captured reading."""
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    app.assets.seed("agent-checker", AssetContent(kind="agent", name="Claim checker", scope="Testing", content=READER))
    tree, version = current(app.assets)
    edit(app.assets, tree, version, "The organization as it stood")
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn why the answer overstated the check.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}", *extra_ids], "new_asset_ids": list(new)})
    return admit(app, LearningRequest.model_validate(drafted["request"])), ref


def test_a_member_leaves_the_structure_only_with_who_takes_its_work_and_roles_change_as_structure(app):
    study, ref = _org_study(app)
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="member_execution", layer="group", node=f"{ROOT}>agent-reader", component="hard")]})["artifact_id"]

    def propose(changes, **extra):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [ref], "rationale": "Checking claims is the checker's work, not the reader's.", "diagnosis_ref": diagnosis, "effect": "Claim checks go to Claim checker.", **extra})

    with pytest.raises(Refusal, match="organization_reroute"):
        propose([{"node": "agent-reader", "parent": None}])
    with pytest.raises(Refusal, match="organization_reroute"):
        propose([{"node": "agent-reader", "parent": None}, {"node": "agent-checker", "parent": BUILDER}], reroute={"from": "agent-reader", "to": "agent-checker"})
    with pytest.raises(Refusal, match="routing_retired"):
        propose([{"node": ROOT, "routing": add("Claim checks go to the checker.")}])
    # A structure finding changes lines and roles, not what a line hands along.
    with pytest.raises(Refusal, match="organization_content"):
        propose([{"node": "agent-checker", "handoff": {"brief": add("The claims to check.")}}])
    proposed = propose(
        [{"node": "agent-reader", "parent": None}, {"node": "agent-checker", "role": {"owns": ["Checking a report's claims"], "notOwns": ["Reading whole reports"]}}],
        reroute={"from": "agent-reader", "to": "agent-checker"},
    )
    body = app.assets.proposal(proposed["proposal_id"])["body"]
    candidate = Tree.model_validate(body["asset"]["content"])
    assert candidate.nodes["agent-reader"].parent is None and set(candidate.nodes) == set(current(app.assets)[0].nodes), "out of the structure, still in the tree: no agent removed"
    assert candidate.nodes["agent-checker"].role.owns == ("Checking a report's claims",)
    assert body["notes"] == {"effect": "Claim checks go to Claim checker.", "reroute": {"from": "agent-reader", "to": "agent-checker"}}


def test_a_member_taken_out_of_the_structure_is_retired_from_the_roster_only_when_the_change_says_so_and_the_user_adopts_it(app):
    # Platform design §49.13: retiring a member is proposed as a member is, inside the chain, for the user to decide.
    study, ref = _org_study(app)
    app.assets.write_playbook("agent-reader", "Report reader", "Read the whole report before answering.", "Seeded", source="test")
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="member_execution", layer="group", node=f"{ROOT}>agent-reader", component="hard")]})["artifact_id"]

    def propose(changes, **extra):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [ref], "rationale": "The checker now reads and checks reports; no work needs the reader.", "diagnosis_ref": diagnosis, "effect": "Report reading goes to Claim checker.", **extra})

    with pytest.raises(Refusal, match="organization_retire"):
        propose([{"node": "agent-checker", "role": {"owns": ["Reading and checking reports"], "notOwns": ["Costs"]}}], retire=True)
    proposed = propose([{"node": "agent-reader", "parent": None}], reroute={"from": "agent-reader", "to": "agent-checker"}, retire=True)
    body = app.assets.proposal(proposed["proposal_id"])["body"]
    assert body["notes"]["retire"] == "agent-reader"
    assert app.assets.active("agent-reader") and app.assets.active(playbook_id("agent-reader")), "proposing retires nothing"
    review = app.assets.record_review(proposed["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True)
    decided = app.assets.decide(proposed["proposal_id"], review, approve=True)
    assert decided["retired"] == "agent-reader"
    for gone in ("agent-reader", playbook_id("agent-reader")):
        with pytest.raises(Refusal):
            app.assets.active(gone)
    assert app.assets.active("agent-checker"), "the member that takes the work stays"


def test_a_members_entry_is_promoted_by_widening_its_reader_with_its_text_kept(app):
    entry = {"kind": "memory_entry", "name": "Desk reports put tables at the end.", "scope": "Broker reports", "content": {"text": "Broker reports from this desk put their tables at the end, after the text.", "type": "fact", "reader": {"scope": "agent", "owner": "agent-reader"}}}
    seeded = app.assets.seed("memory-tables", AssetContent.model_validate(entry))
    study, ref = _org_study(app, f"memory-tables@{seeded['version']}")
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["memory-tables"], content="access", support_refs=[ref], stage="dispatch", layer="group", node=f"{ROOT}>agent-checker", component="hard")]})["artifact_id"]

    def propose(content):
        return study.call("assets.propose", {"asset_id": "memory-tables", "asset": {**entry, "content": content}, "evidence_refs": [ref], "rationale": "The checker missed the tables the reader knows about.", "diagnosis_ref": diagnosis})

    with pytest.raises(Refusal, match="entry_access"):
        propose({**entry["content"], "text": "Desk reports put tables at the end.", "reader": {"scope": "organization", "owner": ""}})
    with pytest.raises(Refusal, match="entry_access"):
        propose(entry["content"])
    promoted = propose({**entry["content"], "reader": {"scope": "organization", "owner": ""}})
    assert app.assets.proposal(promoted["proposal_id"])["parent"] == seeded["version"], "the same entry, read by all research"


def test_an_entry_the_user_stated_gets_its_readers_back_keeping_their_words(app):
    # Finding 83: the Memory Maintainer widened an entry the user stated; learning sets its readers back, and the entry
    # still says the user said it. Anything else learned is not the user's.
    said = {"conversation": "7"}
    entry = {"kind": "memory_entry", "name": "Stamp duty on sells only.", "scope": "Pricing trades", "content": {"text": "Stamp duty applies to sells only, at the rate in force on the trade date.", "type": "fact", "reader": {"scope": "organization", "owner": ""}, "said": said}}
    seeded = app.assets.seed("memory-stamp", AssetContent.model_validate(entry))
    study, ref = _org_study(app, f"memory-stamp@{seeded['version']}")
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["memory-stamp"], content="access", support_refs=[ref], stage="dispatch", layer="group", node=f"{ROOT}>agent-checker", component="hard")]})["artifact_id"]

    def propose(content):
        return study.call("assets.propose", {"asset_id": "memory-stamp", "asset": {**entry, "content": content}, "evidence_refs": [ref], "rationale": "Only the pricers price trades.", "diagnosis_ref": diagnosis})

    narrowed = propose({**entry["content"], "reader": {"scope": "agent", "owner": "agent-checker"}})
    assert app.assets.proposal(narrowed["proposal_id"])["body"]["asset"]["content"]["said"] == said, "still the user's words"
    with pytest.raises(Refusal, match="entry_access"):
        propose({**entry["content"], "reader": {"scope": "agent", "owner": "agent-checker"}, "said": {"conversation": "8"}})


def _joint_pair(app):
    """A study that finds the cause needs both layers: the reader's Playbook must hand back its coverage, and the line's
    handoff must ask for it. It proposes the two as a pair."""
    playbook = app.assets.write_playbook("agent-reader", "Report reader", "Read reports carefully and cite pages for every claim you make.", "Installed for the test")
    study, ref = _org_study(app, f"playbook-agent-reader@{playbook['version']}")
    diagnosis = study.call("learning.diagnose", {"findings": [
        finding(asset_ids=["playbook-agent-reader"], content="practice", support_refs=[ref], stage="member_execution", layer="member", node="agent-reader"),
        finding(asset_ids=["organization"], content="routing", support_refs=[ref], stage="handoff", layer="group", node=f"{ROOT}>agent-reader", component="hard"),
    ]})["artifact_id"]
    member = study.call("playbook.propose", {"agent": "agent-reader", "edits": add("Hand back how many claims you checked out of how many.", after=1), "evidence_refs": [ref], "rationale": "The coverage never reached the answer.", "diagnosis_ref": diagnosis})

    def group(joint_with):
        return study.call("organization.propose", {"changes": [{"node": "agent-reader", "handoff": {"brief": add("The report."), "returns": add("How many claims you checked out of how many.")}}], "evidence_refs": [ref], "rationale": "The handoff must ask for the coverage the reader now hands back.", "diagnosis_ref": diagnosis, "effect": "The reader hands back its coverage.", "joint_with": joint_with})

    with pytest.raises(Refusal, match="proposal_missing"):
        group("proposal-missing")
    return playbook, member, group(member["proposal_id"])


def test_a_joint_pair_is_one_change_on_each_layer_adopted_and_rolled_back_together(app):
    from raqs.joints import layer

    assert layer({"kind": "playbook", "content": {}}) == "member" and layer({"kind": "organization", "content": {}}) == "group"
    assert layer({"kind": "memory_entry", "content": {"reader": {"scope": "agent", "owner": "x"}}}) == "member"
    assert layer({"kind": "memory_entry", "content": {"reader": {"scope": "project", "owner": "p"}}}) == "group"
    playbook, member, group = _joint_pair(app)
    assert app.joints.members(member["proposal_id"]) == [group["proposal_id"]] and app.joints.members(group["proposal_id"]) == [member["proposal_id"]]
    listed = {item["id"]: item for item in app.joints.annotate(app.assets.proposals("draft"))}
    assert listed[member["proposal_id"]]["joint"] == {"id": f"pair:{min(member['proposal_id'], group['proposal_id'])}", "kind": "pair", "members": [group["proposal_id"]]}, "the card shows the pair"
    reviews = {key: app.assets.record_review(key, "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True) for key in (member["proposal_id"], group["proposal_id"])}
    with pytest.raises(Refusal, match="decision_joint"):
        app.decide(member["proposal_id"], reviews[member["proposal_id"]], True)
    with pytest.raises(Refusal, match="decision_joint"):
        app.decide_together([{"proposal_id": member["proposal_id"], "review_ref": reviews[member["proposal_id"]]}])
    org_before = app.assets.active("organization")["version"]
    app.decide_together([{"proposal_id": key, "review_ref": review} for key, review in reviews.items()])
    assert app.assets.active("playbook-agent-reader")["version"] != playbook["version"] and app.assets.active("organization")["version"] != org_before
    from raqs.organization import view

    shown = {node["id"]: node for node in view(app.assets)["nodes"]}
    assert [item["effect"] for item in shown[ROOT]["decisions"]] == ["The reader hands back its coverage."], "the coordinator above the changed line shows what the change does"
    assert shown["agent-reader"]["decisions"] == []

    # Rolled back together while the pair is as it was adopted.
    assert app.rollback("organization", org_before, "The answers got longer, not better") == ["organization", "playbook-agent-reader"]
    assert app.assets.active("playbook-agent-reader")["version"] == playbook["version"] and app.assets.active("organization")["version"] == org_before


def test_declining_one_of_a_joint_pair_declines_both_with_the_users_reason(app):
    _, member, group = _joint_pair(app)
    review = app.assets.record_review(group["proposal_id"], "test reviewer", [{"aspect": "evidence", "verdict": "fits"}], True)
    app.decide(group["proposal_id"], review, False, reason="I want the reader to keep its answers short.")
    assert app.assets.proposal(member["proposal_id"])["state"] == "rejected", "its pair goes with it"
    assert app.assets.declined_reason(member["proposal_id"]) == "I want the reader to keep its answers short."


def test_a_new_member_is_proposed_only_for_a_structure_finding_under_an_agent_that_hands_work(app):
    """Platform design §49.13: a missing member is one outcome of localization. A supported finding about the
    organization's structure authorizes it, for the identity the study may create; it goes under an agent that hands
    work, reads skills that agent reads and asks for nothing that agent may not do. An existing agent's definition is
    never learned."""
    lead = {**READER, "capabilities": ["delegate", "read_research", "research"], "card": {"summary": "Leads factor research", "tags": []}}
    app.assets.seed("agent-lead", AssetContent(kind="agent", name="Factor lead", scope="Leads factor research", content=lead))
    app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    app.assets.seed("method-ic", AssetContent(kind="skill", name="IC method", scope="measuring a factor's rank IC", content={"instructions": "Rank IC by date, Spearman, with its decay by horizon."}))
    app.assets.seed("method-other", AssetContent(kind="skill", name="Page citations", scope="citing report pages", content={"instructions": "Cite the page of every claim."}))
    tree, version = current(app.assets)
    adopted = edit(app.assets, Tree(nodes={**tree.nodes, "agent-lead": tree.nodes["agent-lead"].model_copy(update={"mounts": ("method-ic",)})}), version, "The lead reads the IC method")
    ref = captured(app, facts())
    request = {"objective": "Learn why IC checks handed to general units kept missing the horizon.", "feedback_refs": (ref,), "asset_ids": (f"organization@{adopted['version']}",), "new_asset_ids": ("agent-ic01",)}
    study = admit(app, LearningRequest(**request))
    blueprint = {
        "parent": "agent-lead",
        "name": "IC checker",
        "role": {"owns": ["Checking a factor's rank IC before it is used"], "notOwns": ["Building strategies, which stays with Factor lead"]},
        "instructions": "Measure a factor's rank IC on the universe and period you are given, say how fast it decays by horizon, and flag a sign that flips between years.",
        "capabilities": ["read_research", "research"],
        "card": {"summary": "Checks a factor's rank IC before it is used.", "tags": ["factors"]},
        "samples": ["Check the rank IC of 20-day momentum on CSI 300", "Does book to price still predict returns?"],
        "mounts": ["method-ic"],
        "reason": "Factor lead handed IC checks to general work units, which left out the horizon each time",
        "evidence_refs": [ref],
        "rationale": "Three IC checks went to general units without the horizon the method asks for.",
    }
    # Who gets which work is routing, an asset of the organization: it does not authorize a new member.
    routing = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="dispatch", layer="group", node="agent-lead", component="proc")]})["artifact_id"]
    with pytest.raises(Refusal, match="placement_kind"):
        study.call("member.propose", {**blueprint, "diagnosis_ref": routing})
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="dispatch", layer="group", node="agent-lead", component="proc")]})["artifact_id"]
    for change, code in (
        ({"capabilities": ["files", "research"]}, "member_capabilities"),
        ({"mounts": ["method-other"]}, "member_place.*not skills Factor lead reads"),
        ({"parent": "agent-reader"}, "member_place.*hands work"),
        ({"name": "report reader"}, "member_name.*agent-reader"),
        ({"samples": ["Only one"]}, "is too short"),
    ):
        with pytest.raises(Refusal, match=code):
            study.call("member.propose", {**blueprint, **change, "diagnosis_ref": diagnosis})
    # An existing agent's definition is the user's, and so is a new one outside member.propose.
    with pytest.raises(Refusal, match="(?:tool_arguments|asset_kind)"):
        study.call("assets.propose", {"asset_id": "agent-ic01", "asset": {"kind": "agent", "name": "IC checker", "scope": "Checks IC", "content": READER}, "evidence_refs": [ref], "rationale": "A member.", "diagnosis_ref": diagnosis})
    proposed = study.call("member.propose", {**blueprint, "diagnosis_ref": diagnosis})
    listed = next(item for item in app.assets.proposals() if item["id"] == proposed["proposal_id"])
    assert (listed["asset_id"], listed["asset"]["kind"], listed["asset"]["content"]["capabilities"]) == ("agent-ic01", "agent", ["read_research", "research"])
    assert listed["placement"] == {"nodes": ["agent-lead"], "mounts": ["method-ic"], "reason": blueprint["reason"]}
    assert (listed["playbook"], listed["role"]) == (blueprint["instructions"], blueprint["role"])
    assert listed["learned_from"] == [{"conversation": "7", "title": ""}], "the work it was learned from, as for every learned candidate"
    # A study allowed no new member cannot propose one.
    other = admit(app, LearningRequest(**{**request, "new_asset_ids": ("skill-ic",)}))
    with pytest.raises(Refusal, match="asset_grant"):
        other.call("member.propose", {**blueprint, "diagnosis_ref": diagnosis})
    # The agent above did the work itself by its Playbook: that change goes with the member, one on each layer, and no
    # other member is changed for it.
    paired = admit(app, LearningRequest(**{**request, "new_asset_ids": ("agent-ic02", "playbook-agent-lead")}))
    both = paired.call("learning.diagnose", {"findings": [
        finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="dispatch", layer="group", node="agent-lead", component="proc"),
        finding(asset_ids=["playbook-agent-lead"], content="practice", support_refs=[ref], stage="dispatch", layer="member", node="agent-lead", component="proc"),
    ]})["artifact_id"]
    # The same work again is the waiting member, not a new one: every agent waiting for the user is the learner's to
    # judge, whatever its name shares with this one.
    with pytest.raises(Refusal, match="member_waiting.*agent-ic01: IC checker"):
        paired.call("member.propose", {**blueprint, "name": "IC screener", "diagnosis_ref": both})
    lead_playbook = paired.call("playbook.propose", {"agent": "agent-lead", "edits": add("Hand turnover checks to the member that owns them instead of writing a general unit's brief."), "evidence_refs": [ref], "rationale": "It wrote the turnover check's brief itself each time.", "diagnosis_ref": both})
    turnover = {"name": "Turnover auditor", "role": {"owns": ["Measuring a portfolio's turnover and trading cost drag"], "notOwns": ["Choosing factors, which stays with Factor lead"]}, "card": {"summary": "Measures turnover and cost drag of a rebalancing rule.", "tags": ["costs"]}, "samples": ["How much does monthly rebalancing trade?", "What does turnover cost this rule?"], "mounts": []}
    with pytest.raises(Refusal, match="member_waiting"):
        paired.call("member.propose", {**blueprint, **turnover, "diagnosis_ref": both, "joint_with": lead_playbook["proposal_id"]})
    joined = paired.call("member.propose", {**blueprint, **turnover, "diagnosis_ref": both, "joint_with": lead_playbook["proposal_id"], "distinct_from": ["agent-ic01"]})
    from raqs.joints import Joints

    assert Joints(app.store).members(joined["proposal_id"]) == [lead_playbook["proposal_id"]]
    # Adopted together, the member gets only what the user grants: its narrower candidate keeps the pair, and its receipt
    # says what the platform's own review said, not the user's adopt-anyway receipt.
    failed = app.assets.record_review(joined["proposal_id"], "independent reviewer", [{"aspect": "role", "verdict": "fail", "reasons": "Too broad"}], False)
    anyway = app.assets.record_review(joined["proposal_id"], "the user", [{"aspect": "decision", "verdict": "adopted", "reasons": "Adopted by the user"}], True)
    lead_review = app.assets.record_review(lead_playbook["proposal_id"], "independent reviewer", [{"aspect": "fit", "verdict": "pass"}], True)
    assert failed
    app.decide_together([{"proposal_id": joined["proposal_id"], "review_ref": anyway, "grant": ("research",)}, {"proposal_id": lead_playbook["proposal_id"], "review_ref": lead_review}])
    member = next(item for item in app.assets.proposals("adopted") if item["asset_id"] == "agent-ic02")
    assert app.assets.active("agent-ic02")["asset"]["content"]["capabilities"] == ["research"]
    assert Joints(app.store).members(member["id"]) == [lead_playbook["proposal_id"]], "the narrower candidate keeps the pair"
    assert "did not pass it, and the user adopted it anyway" in member["reviews"][-1]["findings"][0]["reasons"]
    # Taking the member back takes its pair back with it.
    assert sorted(app.take_back(member["id"], "Not needed after all")) == ["agent-ic02", "playbook-agent-lead"]
    # What let it through is kept with it (§49.19, RSI A10): the platform's review failed it, and the user adopted it.
    gates = next(item for item in app.assets.proposals("adopted") if item["id"] == member["id"])["taken_back"]["gates"]
    assert gates["against_review"] is True
    assert [(review["reviewer"], review["passed"]) for review in gates["reviews"]][-1] == ("the user", True)


def test_undoing_the_organization_version_a_members_joining_wrote_takes_the_member_back(app):
    # G2-direct on r44: "Undo the last change" after adopting Data Auditor put the organization back, but an agent with
    # no place in the tree joins under the root, so the member stayed, without its role, and its change read as in use.
    lead = {**READER, "capabilities": ["delegate", "read_research", "research"], "card": {"summary": "Leads factor research", "tags": []}}
    app.assets.seed("agent-lead", AssetContent(kind="agent", name="Factor lead", scope="Leads factor research", content=lead))
    tree, version = current(app.assets)
    adopted = edit(app.assets, Tree(nodes=dict(tree.nodes)), version, "The lead is in the structure")
    ref = captured(app, facts())
    study = admit(app, LearningRequest(objective="Learn who owns IC checks.", feedback_refs=(ref,), asset_ids=(f"organization@{adopted['version']}",), new_asset_ids=("agent-ic01",)))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="dispatch", layer="group", node="agent-lead", component="proc")]})["artifact_id"]
    proposed = study.call("member.propose", {
        "parent": "agent-lead", "name": "IC checker", "role": {"owns": ["Checking a factor's rank IC before it is used"], "notOwns": ["Building strategies"]},
        "instructions": "Measure a factor's rank IC on the universe and period you are given.", "capabilities": ["research"],
        "card": {"summary": "Checks a factor's rank IC before it is used.", "tags": ["factors"]}, "samples": ["Check the rank IC of 20-day momentum", "Does book to price still predict returns?"],
        "mounts": [], "reason": "No member owns IC checks", "evidence_refs": [ref], "rationale": "The user asked for a member to own IC checks.", "diagnosis_ref": diagnosis,
    })
    review = app.assets.record_review(proposed["proposal_id"], "independent reviewer", [{"aspect": "role", "verdict": "pass"}], True)
    app.decide(proposed["proposal_id"], review, approve=True)
    joined = current(app.assets)
    assert joined[0].nodes["agent-ic01"].parent == "agent-lead"
    # A revision of its Playbook waits for the user when the member is taken back: it leaves the queue with it.
    pending = app.assets.propose_build("build-ic", playbook_id("agent-ic01"), AssetContent(kind="playbook", name="IC checker", scope="Working instructions of IC checker", content={"instructions": "Give the IC table with its dates."}), {"note": "a revision"}, "Cite the table", parent_version=app.assets.active(playbook_id("agent-ic01"))["version"])
    before = app.assets.active("organization")["parent"]
    assert app.rollback("organization", before, "Undid: IC checker joined as a member, adopted from learning") == ["agent-ic01"]
    assert app.assets.proposal(pending["proposal_id"])["state"] == "superseded"
    assert app.store.events(pending["proposal_id"])[-1]["body"]["reason"].startswith("Its agent was retired")
    taken = next(item for item in app.assets.proposals("adopted") if item["id"] == proposed["proposal_id"])["taken_back"]
    assert taken["reason"].startswith("Undone with the version it wrote")
    assert "agent-ic01" not in current(app.assets)[0].nodes, "the member is gone, not back under the root"
    with pytest.raises(Refusal, match="asset_missing"):
        app.assets.active("agent-ic01")
    # Drafts an agent retired before this left waiting are withdrawn once at startup; a new member's candidate stays.
    stale = app.assets.propose_build("build-old", playbook_id("agent-lead"), AssetContent(kind="playbook", name="Factor lead", scope="Working instructions of Factor lead", content={"instructions": "Hand IC checks on."}), {"note": "x"}, "A revision", parent_version=None)
    newcomer = app.assets.propose_build("build-new", "agent-new01", AssetContent(kind="agent", name="Turnover auditor", scope="Turnover", content=READER), {"note": "x"}, "A new member", parent_version=None)
    app.store.db.execute("UPDATE assets SET active=0 WHERE id='agent-lead'")
    assert app.assets.withdraw_orphaned_drafts() == [stale["proposal_id"]]
    assert app.assets.proposal(newcomer["proposal_id"])["state"] == "draft"
    assert app.assets.withdraw_orphaned_drafts() == [], "running it again changes nothing"
    app.store.db.execute("UPDATE assets SET active=1 WHERE id='agent-lead' AND version=(SELECT version FROM assets WHERE id='agent-lead' ORDER BY created DESC LIMIT 1)")
    # Going further back than the change just made is a choice from the history, not a take-back.
    first = app.assets.history("organization")["versions"][-1]["version"]
    app.rollback("organization", first, "Back to the start")


def test_a_member_the_user_asked_for_is_proposed_once_whichever_path_drafted_it_first(app):
    """A user's "there should be a member for data checks" can reach Agent Builder in the conversation and learning
    through feedback (the rule after finding 112). An agent Agent Builder drafted waits for the user under a name that
    shares no words with learning's: learning is shown it and judges, so the user sees one member, not two."""
    lead = {**READER, "capabilities": ["delegate", "read_research", "research"], "card": {"summary": "Leads factor research", "tags": []}}
    app.assets.seed("agent-lead", AssetContent(kind="agent", name="Factor lead", scope="Leads factor research", content=lead))
    built = app.assets.propose_build(
        "build-qa",
        "agent-data-qa",
        AssetContent(kind="agent", name="Data quality reviewer", scope="Reviews coverage, gaps and point-in-time sampling before research", content=READER),
        {"conversation": "7"},
        "Built in the conversation at the user's request.",
        parent_version=None,
        playbook="Review a dataset's coverage, gaps and point-in-time sampling before it is used, and say what each finding means for the research.",
        role={"owns": ["Reviewing data before research uses it"], "notOwns": ["Running studies, which stays with Factor lead"]},
    )
    app.assets.seed("method-coverage", AssetContent(kind="skill", name="Coverage check", scope="checking a dataset's coverage", content={"instructions": "Count each instrument's bars against the calendar."}))
    tree, version = current(app.assets)
    adopted = edit(app.assets, Tree(nodes={**tree.nodes, "agent-lead": tree.nodes["agent-lead"].model_copy(update={"mounts": ("method-coverage",)})}), version, "The lead reads the coverage check")
    ref = captured(app, facts())
    study = admit(app, LearningRequest(objective="Learn from the user's request for a data-check member.", feedback_refs=(ref,), asset_ids=(f"organization@{adopted['version']}",), new_asset_ids=("agent-check01",)))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], content="structure", support_refs=[ref], stage="dispatch", layer="group", node="agent-lead", component="proc")]})["artifact_id"]
    member = {
        "parent": "agent-lead",
        "name": "Data checker",
        "role": {"owns": ["Checking data before it is used"], "notOwns": ["Running studies, which stays with Factor lead"]},
        "instructions": "Check the data's coverage and gaps before research uses it.",
        "capabilities": ["read_research", "research"],
        "card": {"summary": "Checks data before research uses it.", "tags": ["data"]},
        "samples": ["Check the SSE 50 data before a study", "Are there gaps in this dataset?"],
        "reason": "The user asked for a member that owns data checks",
        "evidence_refs": [ref],
        "rationale": "The user asked in their own words for a member that owns data checks.",
        "diagnosis_ref": diagnosis,
    }
    with pytest.raises(Refusal, match="member_waiting.*agent-data-qa: Data quality reviewer"):
        study.call("member.propose", member)
    assert [item["asset_id"] for item in app.assets.proposals() if item["asset"]["kind"] == "agent"] == ["agent-data-qa"], "one member waits for the user"
    assert built["proposal_id"]


def test_routing_only_loses_entries_that_now_have_their_home_and_delegation_is_learned_as_roles_and_method_entries(app):
    """Platform design §55.2, step A: learning writes no routing; it may delete a routing entry once a role, a handoff or
    a method entry says it, and what it learns of who gets which work, or how work is split, goes there."""
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    tree, version = current(app.assets)
    routed = edit(app.assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"routing": "Hand broker report reading to Report Reader.\n\nKeep reports short."})}), version, "Routing from before")
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn who reads broker reports.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"], "new_asset_ids": ["memory-report-reading"]})
    study = admit(app, LearningRequest.model_validate(drafted["request"]))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=["organization", "memory-report-reading"], support_refs=[ref], stage="dispatch", layer="group", node=ROOT, component="proc")]})["artifact_id"]

    def propose(changes):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [ref], "rationale": "Broker report reading is the reader's work.", "diagnosis_ref": diagnosis, "effect": "Broker reports go to the member that owns reading them."})

    with pytest.raises(Refusal, match="routing_retired"):
        propose([{"node": ROOT, "routing": [{"op": "revise", "entry": 1, "text": "Hand broker report reading to Report Reader, with the pages."}]}])
    proposed = propose([
        {"node": "agent-reader", "role": {"owns": ["Reading broker reports and the claims they make"], "notOwns": ["Running studies"]}},
        {"node": ROOT, "routing": [{"op": "delete", "entry": 1}]},
    ])
    candidate = Tree.model_validate(app.assets.proposal(proposed["proposal_id"])["body"]["asset"]["content"])
    assert candidate.nodes[ROOT].routing == "Keep reports short.", "the entry the role now says is gone; the other stays as it was"
    assert candidate.nodes["agent-reader"].role.owns == ("Reading broker reports and the claims they make",)
    assert routed["version"] == current(app.assets)[1]
    # How a kind of work is handed along, learned from a routing finding, is a method entry in role terms, not a fact.
    entry = {"kind": "memory_entry", "name": "Reading a broker report", "scope": "When a broker report is read for claims", "content": {"text": "When a broker report is read for claims: give it to the member that owns reading broker reports, with the page range of each part.", "type": "fact", "reader": {"scope": "organization", "owner": ""}}}
    with pytest.raises(Refusal, match="routing_entry"):
        study.call("assets.propose", {"asset_id": "memory-report-reading", "asset": entry, "evidence_refs": [ref], "rationale": "Reading went to the reader without its pages.", "diagnosis_ref": diagnosis})
    method = {**entry, "content": {**entry["content"], "type": "method"}}
    # Learning says which roles a method depends on (§304).
    with pytest.raises(Refusal, match="method_requires"):
        study.call("assets.propose", {"asset_id": "memory-report-reading", "asset": method, "evidence_refs": [ref], "rationale": "Reading went to the reader without its pages.", "diagnosis_ref": diagnosis})
    method = {**method, "content": {**method["content"], "requires": ["the member that owns reading broker reports"]}}
    learned = study.call("assets.propose", {"asset_id": "memory-report-reading", "asset": method, "evidence_refs": [ref], "rationale": "Reading went to the reader without its pages.", "diagnosis_ref": diagnosis})
    assert app.assets.proposal(learned["proposal_id"])["body"]["asset"]["content"]["type"] == "method"


def test_a_restatement_at_the_users_request_gives_every_routing_entry_its_home_and_clears_the_routing(app):
    """Platform design §55.2, step B: a learning study the user asked for restates a coordinator's routing in force. Its
    source is that routing in the organization it binds; each entry is quoted by a finding with its home; the
    organization candidate clears the routing, and the procedure becomes a method entry in role terms."""
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    tree, version = current(app.assets)
    first, second = "Hand broker report reading to Report Reader.", "Before a comparison, have the data checked and hand the coverage note along with the study."
    routed = edit(app.assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"routing": f"{first}\n\n{second}"})}), version, "Routing from before")
    bound = f"organization@{routed['version']}"
    # No captured work is needed: its source is the routing itself.
    drafted = call(app, "learning.draft", {"objective": "Restate the research assistant's routing in its homes.", "restate": ROOT, "asset_ids": ["organization", f"agent-reader@{reader['version']}"], "new_asset_ids": ["memory-comparison-data"]})
    assert drafted["request"]["restate"] == ROOT and bound in drafted["request"]["asset_ids"]
    study = admit(app, LearningRequest.model_validate(drafted["request"]))

    def home(text, ids):
        return finding(asset_ids=ids, support_refs=[bound], quotes=[{"ref": bound, "text": text}], stage="dispatch", layer="group", node=ROOT, component="proc", hypothesis=f"Restated: {text}")

    with pytest.raises(Refusal, match="diagnosis_accounting.*Before a comparison"):
        study.call("learning.diagnose", {"findings": [home(first, ["organization"])]})
    diagnosis = study.call("learning.diagnose", {"findings": [home(first, ["organization"]), home(second, ["organization", "memory-comparison-data"])]})["artifact_id"]

    def propose(changes):
        return study.call("organization.propose", {"changes": changes, "evidence_refs": [bound], "rationale": "The routing restated in its homes.", "diagnosis_ref": diagnosis, "effect": "Nothing changes in who gets which work: it is said by roles and a method entry now."})

    role = {"node": "agent-reader", "role": {"owns": ["Reading broker reports"], "notOwns": ["Running studies"]}}
    with pytest.raises(Refusal, match="restate_incomplete"):
        propose([role, {"node": ROOT, "routing": [{"op": "delete", "entry": 1}]}])
    proposed = propose([role, {"node": ROOT, "routing": [{"op": "delete", "entry": 1}, {"op": "delete", "entry": 2}]}])
    candidate = Tree.model_validate(app.assets.proposal(proposed["proposal_id"])["body"]["asset"]["content"])
    assert not candidate.nodes[ROOT].routing and candidate.nodes["agent-reader"].role.owns == ("Reading broker reports",)
    method = study.call("assets.propose", {"asset_id": "memory-comparison-data", "asset": {"kind": "memory_entry", "name": "Data before a comparison", "scope": "Before a comparison of signals or strategies", "content": {"text": "Before a comparison: have the data checked by the member that owns data checks, and hand its coverage note along with the study.", "type": "method", "requires": ["the member that owns data checks"], "reader": {"scope": "organization", "owner": ""}}}, "evidence_refs": [bound], "rationale": "The routing's procedure, in role terms.", "diagnosis_ref": diagnosis})
    # One study's candidates are decided together: the routing goes only with its homes.
    proposals = {item["id"] for item in app.assets.proposals()}
    assert {proposed["proposal_id"], method["proposal_id"]} <= proposals


def test_a_quote_of_a_compact_record_written_with_spaced_json_punctuation_is_the_same_text():
    # S1 run13 on r77, finding 170: '"instrument": "SH600837", "missing": 0' was refused against the compact record.
    from raqs.capabilities.evolution import _words

    record = _words('{"instrument":"SH600837","missing":0,"suspended":434}')
    assert _words('"instrument": "SH600837", "missing": 0, "suspended": 434') in record
    assert _words('"instrument": "SH600837", "missing": 3') not in record, "a different value is still not the quote"
    assert _words("Costs: 7 bps per side , as asked") == _words("Costs:7 bps per side, as asked")


def test_a_revision_of_an_organization_draft_keeps_the_changes_the_findings_it_carries_authorize(app):
    # S1 run13 on r77, finding 169: a study revising the waiting organization draft carried its finding, as the rule
    # asks, and the draft's own change was then refused as unsupported, taking the study's right change down with it.
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    tree, version = current(app.assets)
    edit(app.assets, tree, version, "The organization as it stood")
    ref = captured(app, facts())
    first = admit(app, LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Learn who owns claim checks.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"]})["request"]))
    owned = first.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="dispatch", layer="group", node=ROOT, component="hard", content="structure")]})["artifact_id"]
    role = {"node": "agent-reader", "role": {"owns": ["Checking a report's claims against it"], "notOwns": ["Running studies"]}}
    drafted = first.call("organization.propose", {"changes": [role], "evidence_refs": [ref], "rationale": "Claim checks had no owner.", "diagnosis_ref": owned, "effect": "Claim checks go to the reader."})
    second = admit(app, LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Learn why the answer overstated the check.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"], "revises": [drafted["proposal_id"]]})["request"]))
    handed = second.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="handoff", layer="group", node=f"{ROOT}>agent-reader", component="hard", content="access", carries=[f"{drafted['proposal_id']}#1"])]})["artifact_id"]
    handoff = {"node": "agent-reader", "handoff": {"returns": add("How many claims you checked out of how many.")}}
    revised = second.call("organization.propose", {"changes": [role, handoff], "evidence_refs": [ref], "rationale": "The reader's coverage was dropped; claim checks keep their owner.", "diagnosis_ref": handed, "effect": "The reader owns claim checks and reports its coverage."})
    candidate = Tree.model_validate(app.assets.proposal(revised["proposal_id"])["body"]["asset"]["content"])
    assert candidate.nodes["agent-reader"].role.owns == ("Checking a report's claims against it",) and candidate.nodes["agent-reader"].handoff.returns == "How many claims you checked out of how many."
    # A change no finding here or carried supports is still refused, saying what to leave as it is.
    third = admit(app, LearningRequest.model_validate(call(app, "learning.draft", {"objective": "Learn the handoff again.", "feedback_refs": [ref], "asset_ids": ["organization", f"agent-reader@{reader['version']}"]})["request"]))
    alone = third.call("learning.diagnose", {"findings": [finding(asset_ids=["organization"], support_refs=[ref], stage="handoff", layer="group", node=f"{ROOT}>agent-reader", component="hard", content="access")]})["artifact_id"]
    with pytest.raises(Refusal, match=r"organization_content.*agent-reader's role change only.*Leave agent-reader's role as in force and propose the rest"):
        third.call("organization.propose", {"changes": [role, handoff], "evidence_refs": [ref], "rationale": "x", "diagnosis_ref": alone, "effect": "The reader reports its coverage."})


def test_a_refuted_hypothesis_quotes_the_evidence_that_rules_it_out(app):
    """Platform design §184 (RSI v5.3's hypothesis ledger): a hypothesis ruled out names the evidence against it and
    quotes from it what rules it out, and the host finds the quote there; without that it stays unresolved."""
    ref = captured(app, facts())
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",)))
    chance = {"hypothesis": "Chance: the reader checks every claim on another run.", "owner": "execution", "status": "refuted", "next_check": "Rerun the reading once."}
    with pytest.raises(Refusal, match=r"diagnosis_accounting.*\(1\) 'Chance.*' is refuted with no evidence against it.*\(2\) 'Chance.*' is refuted without quoting what rules it out: quote it verbatim from one of its counter_refs"):
        study.call("learning.diagnose", {"findings": [{**chance, "support_refs": [ref]}, {**chance, "counter_refs": [ref]}]})
    with pytest.raises(Refusal, match="diagnosis_quote.*is not in"):
        study.call("learning.diagnose", {"findings": [{**chance, "counter_refs": [ref], "quotes": [{"ref": ref, "text": "The reader said it checked only some claims."}]}]})
    done = study.call("learning.diagnose", {"findings": [
        {**chance, "counter_refs": [ref], "quotes": [{"ref": ref, "text": "Checked 7 of 10 claims; 3 could not be checked."}]},
        {**chance, "hypothesis": "The report was unreadable past page 4.", "status": "unresolved", "counter_refs": [ref]},
    ]})
    kept = app.store.artifact(done["artifact_id"])["findings"]
    assert [item["status"] for item in kept] == ["refuted", "unresolved"], "an unresolved hypothesis needs no quote"


def test_a_probe_is_kept_as_the_studys_own_evidence_and_may_be_quoted_to_refute(app):
    """Platform design §184: the studio keeps a learning study's probe through the engine, for that study and the work it
    was given only; the study cites it and quotes it."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    ref = captured(app, facts())
    reader = app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    study = admit(app, LearningRequest(objective="Learn from the reading.", feedback_refs=(ref,), asset_ids=(f"agent-reader@{reader['version']}",)))
    probe = {"study": study.id, "capture": ref, "node": "agent-reader", "trial": {"kind": "playbook", "content": "Say how many claims were checked."}, "scope": "agent-reader ran twice, read-only.", "before": "All ten claims were checked.", "after": "All ten claims were checked, as before."}
    with TestClient(create_service(app.store.root, app.settings)) as client:
        kept = client.post("/v1/learning/probes", json=probe)
        assert kept.status_code == 200, kept.text
        elsewhere = client.post("/v1/learning/probes", json={**probe, "capture": "art-elsewhere"})
        assert elsewhere.status_code == 422 and elsewhere.json()["code"] == "probe_scope"
    evidence = kept.json()["artifact_id"]
    assert app.store.artifact_meta(evidence)["kind"] == "learning_probe"
    missing_line = {"hypothesis": "The reader lacked a line saying to report coverage.", "owner": "asset", "asset_ids": ["agent-reader"], "status": "refuted", "next_check": "Look at the synthesis instead.", "counter_refs": [evidence], "quotes": [{"ref": evidence, "text": "All ten claims were checked, as before."}]}
    done = study.call("learning.diagnose", {"findings": [missing_line]})
    assert app.store.artifact(done["artifact_id"])["findings"][0]["counter_refs"] == [evidence]


def test_a_plugin_agents_learned_playbook_survives_an_independent_release_upgrade(app):
    """Adoption advances the member's Playbook and leaves the release snapshot at its original version."""
    from test_packages import archive, standard_files

    from raqs.packages import install_plugin, plugin_draft, preview_plugin

    key = install_plugin(app.assets, "desk-tools.zip", archive(standard_files()))["id"]
    agent_id = "agent-desk-tools-reviewer"
    pb_id = f"playbook-{agent_id}"
    pb = app.assets.active(pb_id)
    ref = captured(app, facts())
    drafted = call(app, "learning.draft", {"objective": "Learn why the cost review skipped the costs.", "feedback_refs": [ref], "asset_ids": [f"{pb_id}@{pb['version']}"]})
    study = admit(app, LearningRequest.model_validate(drafted["request"]))
    diagnosis = study.call("learning.diagnose", {"findings": [finding(asset_ids=[pb_id], content="practice", support_refs=[ref], stage="member_execution", layer="member", node=agent_id, component="hard")]})["artifact_id"]

    with pytest.raises(Refusal, match="learned_text_boundary"):
        study.call("playbook.propose", {"agent": agent_id, "edits": add(f"Check run-{'a' * 24} first."), "evidence_refs": [ref], "rationale": "The review judged runs without reading their costs.", "diagnosis_ref": diagnosis})
    proposed = study.call("playbook.propose", {"agent": agent_id, "edits": add("Read the costs of every run before judging it."), "evidence_refs": [ref], "rationale": "The review judged runs without reading their costs.", "diagnosis_ref": diagnosis})
    assert app.assets.proposal(proposed["proposal_id"])["parent"] == pb["version"], "the next version of the agent's Playbook"
    review = app.assets.record_review(proposed["proposal_id"], "test reviewer", [{"aspect": "accuracy", "verdict": "fits"}], True)
    installed = app.assets.active(key)["version"]
    app.decide(proposed["proposal_id"], review, True)
    assert app.assets.active(key)["version"] == installed
    learned_version = app.assets.active(pb_id)["version"]
    assert learned_version != pb["version"]
    assert "Read the costs of every run before judging it." in plugin_draft(app.assets, key)["agents"][0]["instructions"]
    vendor = standard_files()
    vendor["agents/reviewer.md"] = vendor["agents/reviewer.md"].replace("short", "brief")
    incoming = archive(vendor)
    preview = preview_plugin(app.assets, "desk-tools.zip", incoming)
    assert {item["id"]: item["changed_by"] for item in preview["local_changes"]} == {agent_id: "learning"}
    assert next(item for item in preview["component_changes"] if item["id"] == pb_id)["requires_resolution"]
    install_plugin(app.assets, "desk-tools.zip", incoming,
                   resolution={"basis": preview["basis"], "choices": {pb_id: "keep_local"}})
    release = app.assets.active(key)
    assert release["version"] != installed
    assert release["asset"]["content"]["kept_local"][pb_id] == learned_version
    assert app.assets.active(pb_id)["version"] == learned_version
    assert "Read the costs of every run before judging it." in app.assets.active(pb_id)["asset"]["content"]["instructions"], "learned Playbook survives plugin upgrade"
