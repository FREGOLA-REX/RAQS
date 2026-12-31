"""An agent can copy exact original selectors without deriving path syntax."""
import pytest

from raqs.capabilities.evidence import present_artifact
from raqs.contracts import Refusal
from raqs.evidence import json_units


def test_overview_paths_restore_exact_original_fields_and_only_reads_consume():
    original = {
        "group/key": {"~value": "First original", "": "Empty-name original", "ordinary": {"number": 3}},
        "二级": {"a.b": "Literal dot key", "a/b": "Literal slash key"},
    }
    consumed = []
    shown = present_artifact("art-original", original, record_material=lambda value, section, page=None: consumed.append((section, value)))
    assert consumed == [], "navigation metadata is not original-material consumption"
    assert shown["nested_sections"] == {name: list(value) for name, value in original.items()}, "the browser still receives its existing raw labels"
    paths = {item["section"] for item in shown["parts"]}
    expected = {
        "/group~1key/~0value": "First original",
        "/group~1key/": "Empty-name original",
        "/group~1key/ordinary": {"number": 3},
        "/二级/a.b": "Literal dot key",
        "/二级/a~1b": "Literal slash key",
    }
    assert paths == expected.keys()
    for selector, value in expected.items():
        read = present_artifact("art-original", original, selector, record_material=lambda value, section, page=None: consumed.append((section, value)))
        assert read["content"] == value
        assert read["evidence_ref"] == "art-original:" + selector
    assert consumed == list(expected.items())
    with pytest.raises(Refusal, match="artifact_section"):
        present_artifact("art-original", original, "二级.a.b")
    with pytest.raises(Refusal, match="artifact_section"):
        present_artifact("art-original", original, "group/key/~value")


def test_overview_navigation_is_bounded_and_discloses_omitted_original_paths():
    original = {"outside": {f"field-{index}-" + "λ" * 80: "Source " + str(index) for index in range(180)}}
    shown = present_artifact("art-wide", original)
    assert json_units(shown["parts"]) <= 2000
    assert shown["more_parts"] == 180 - len(shown["parts"])
    assert shown["more_parts"] > 0
    for item in shown["parts"]:
        read = present_artifact("art-wide", original, item["section"])
        assert read["content"] == original["outside"][item["section"].split("/")[-1]]
    # An omitted node is still addressable through the same exact original reader.
    assert present_artifact("art-wide", original, "/outside/field-179-" + "λ" * 80)["content"] == "Source 179"


@pytest.mark.parametrize("legacy", [False, True])
def test_chart_follows_its_run_and_verified_bytes_after_move(app, tmp_path, legacy):
    import hashlib
    from pathlib import Path

    store = app.store
    relative = Path("jobs/run-chart/attempt-2/equity.png")
    chart = store.root / relative
    chart.parent.mkdir(parents=True)
    chart.write_bytes(b"chart from attempt two")
    locator = tmp_path / "former-workspace" / relative if legacy else relative
    receipt = {"chart": str(locator), "chart_sha256": hashlib.sha256(chart.read_bytes()).hexdigest()}
    artifact = store.put(receipt, kind="backtest", scope="search")
    store.db.execute(
        "INSERT INTO runs(id,task_id,candidate,protocol,dataset,split,status,artifact_id,created) "
        "VALUES ('run-chart','study-chart','{}','{}','dataset','search','completed',?,0)", (artifact,)
    )
    store.db.commit()
    assert store.chart_file(artifact, store.artifact(artifact)) == (chart, b"chart from attempt two")
    with pytest.raises(Refusal, match="chart_missing"):
        store.chart_file("different-artifact", receipt)
    chart.write_bytes(b"changed")
    with pytest.raises(Refusal, match="chart_changed"):
        store.chart_file(artifact, receipt)
    chart.unlink()
    outside = tmp_path / "outside-jobs.png"
    outside.write_bytes(b"chart from attempt two")
    chart.symlink_to(outside)
    with pytest.raises(Refusal, match="chart_missing"):
        store.chart_file(artifact, receipt)
