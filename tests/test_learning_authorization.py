"""Independent grants on one asset; controlled content proves linkage, not learning quality."""

import pytest
from conftest import admit
from test_learning_layers import READER, add, captured, facts, finding

from raqs.contracts import AssetContent, LearningRequest, Refusal


def separate_candidates(app):
    app.assets.seed("agent-reader", AssetContent(kind="agent", name="Report reader", scope="Testing", content=READER))
    parent = app.assets.write_playbook("agent-reader", "Report reader", "Read reports and preserve their qualifications.", "Controlled setup")
    ref = captured(app, facts())
    defects = tuple({"id": f"d{index}", "root": "7/shared", "component": "hard", "severity": "minor", "node": "agent-reader", "what": f"Controlled distinct defect {index}."} for index in (1, 2))
    study = admit(app, LearningRequest(objective="Check independent candidate authorization on a shared asset.", feedback_refs=(ref,), asset_ids=(f"playbook-agent-reader@{parent['version']}",), defects=defects))
    findings = [finding(hypothesis=f"Controlled mechanism {index}.", asset_ids=["playbook-agent-reader"], content="practice", support_refs=[ref], stage="member_execution", layer="member", node="agent-reader", explains=[f"d{index}"]) for index in (1, 2)]
    diagnoses = [study.call("learning.diagnose", {"findings": [item], "unexplained": [f"d{3 - index}"]})["artifact_id"] for index, item in enumerate(findings, 1)]

    def propose(diagnosis, text):
        return study.call("playbook.propose", {"agent": "agent-reader", "edits": add(text, after=1), "evidence_refs": [ref], "rationale": "A controlled independent change for this mechanism.", "diagnosis_ref": diagnosis})

    return study, ref, findings, diagnoses, propose


def test_same_asset_candidates_keep_separate_authorization_revision_evidence_and_final_diagnosis(app):
    study, ref, findings, diagnoses, propose = separate_candidates(app)
    first = propose(diagnoses[0], "Preserve the reported scope of a check.")
    second = propose(diagnoses[1], "Distinguish evidence that was read from evidence only listed.")
    assert first["proposal_id"] != second["proposal_id"]
    for index, proposed in enumerate((first, second), 1):
        answered = app.assets.revision_brief(proposed["proposal_id"])["diagnosis"]
        assert answered["artifact_id"] == diagnoses[index - 1]
        assert [item["explains"] for item in answered["supported"]] == [[f"d{index}"]]
        assert [item["id"] for item in answered["supported"]] == [f"{proposed['proposal_id']}#1"]
    final = study.call("learning.diagnose", {"findings": findings})["artifact_id"]
    study.finish("Two controlled candidates remain drafts; no effect claimed.", [ref, final, *diagnoses])
    assert app.studies.diagnosis(study.id)["artifact_id"] == final, "latest created cited diagnosis, not evidence array order"
    assert len(app.studies.diagnosis(study.id)["findings"]) == 2
    assert app.assets.active("playbook-agent-reader")["version"] == first["parent_version"] == second["parent_version"]


def test_diagnosis_fragments_and_content_selectors_receive_actionable_refusal_without_authorization(app):
    _study, _ref, _findings, diagnoses, propose = separate_candidates(app)
    for invalid in (f"{diagnoses[0]}#1", f"{diagnoses[0]}:/findings/0", "art-missing"):
        with pytest.raises(Refusal, match="diagnosis_reference.*whole artifact_id"):
            propose(invalid, "Preserve source qualifications in the final answer.")
    assert app.assets.proposals("draft") == []
    assert propose(diagnoses[0], "Preserve source qualifications in the final answer.")["state"] == "draft"
