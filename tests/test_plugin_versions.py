"""A plugin version restores executable bytes, components and its own organization changes together."""

import base64
import io
import json
import zipfile
from pathlib import Path

import pytest
from test_packages import archive, plugin_files, standard_files

from raqs.contracts import AssetContent, Refusal
from raqs.organization import ROOT, Node, Tree, current, edit, mounted, node_view, view
from raqs.packages import (
    download_plugin_release,
    export_current_plugin,
    install_plugin,
    plugin_draft,
    plugins,
    preview_plugin,
    publish_current_plugin,
    uninstall_plugin,
)
from raqs.plugin_versions import preview_rollback


def release(version):
    files = plugin_files()
    manifest = json.loads(files["plugin.json"])
    manifest.update(version=str(version), mcpServers={"source": {"command": "python3", "args": ["${plugin_root}/server.py"]}})
    manifest["connectors"]["Report Reader"] = ["source"] if version == 1 else []
    manifest["mounts"]["Report Reader"] = ["Rule Comparison Checks"] if version == 1 else []
    definition = json.loads(files["agents/reader.json"])
    definition["card"]["summary"] = f"Read broker reports, edition {version}"
    definition["instructions"] = f"Read the supplied original before interpreting its claims. Edition {version}."
    definition["role"]["owns"] = [f"Reading original reports, edition {version}"]
    files.update({"plugin.json": json.dumps(manifest), "agents/reader.json": json.dumps(definition),
                  "skills/rule/SKILL.md": files["skills/rule/SKILL.md"] + f"\nEdition {version}.\n",
                  "server.py": f"print('edition {version}')\n", "data.bin": bytes([0, 255, version])})
    return archive(files)


def active(assets):
    return {item["id"]: assets.active(item["id"])["version"] for item in assets.list()}


def test_rollback_restores_actual_material_components_and_bindings_preserving_unrelated_edits(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    key = first["id"]
    reader = first["agents"][0]["id"]
    versions = active(app.assets)
    node = current(app.assets)[0].nodes[reader]
    first_root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    assert (first_root/"data.bin").read_bytes() == bytes([0, 255, 1])
    install_plugin(app.assets, "release.zip", release(2))
    second_root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    assert first_root != second_root
    assert (first_root/"server.py").read_text() == "print('edition 1')\n"
    assert current(app.assets)[0].nodes[reader].connectors == ()
    assert current(app.assets)[0].nodes[reader].mounts == ()
    tree, base = current(app.assets)
    nodes = {**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"routing": "Keep the user's unrelated routing edit."})}
    edit(app.assets, Tree(nodes=nodes), base, "Unrelated user edit")
    app.rollback(key, versions[key], "Return to the reviewed first release")
    assert Path(plugins(app.assets)[0]["mcp"][0]["root"]) == first_root
    for component in [key, reader, f"playbook-{reader}", "skill-rule-comparison-checks"]:
        assert app.assets.active(component)["version"] == versions[component]
    restored = current(app.assets)[0]
    assert restored.nodes[reader] == node
    assert restored.nodes[ROOT].routing == "Keep the user's unrelated routing edit."


def test_independent_component_change_refuses_entire_package_rollback(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    version = app.assets.active(first["id"])["version"]
    install_plugin(app.assets, "release.zip", release(2))
    identity = f"playbook-{first['agents'][0]['id']}"
    existing = app.assets.active(identity)
    content = AssetContent.model_validate(existing["asset"])
    content = content.model_copy(update={"content": {"instructions": "A later independently reviewed working method."}})
    app.assets.edit_by_user(identity, content, existing["version"], "User revised the agent independently")
    before = active(app.assets)
    with pytest.raises(Refusal, match="plugin_conflict"):
        app.rollback(first["id"], version, "Must not overwrite the later user edit")
    assert active(app.assets) == before
    assert (Path(plugins(app.assets)[0]["mcp"][0]["root"])/"server.py").read_text() == "print('edition 2')\n"


def test_failed_activation_keeps_old_executable_and_all_active_versions(app, monkeypatch):
    first = install_plugin(app.assets, "release.zip", release(1))
    before = active(app.assets)
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    write = app.assets.edit_by_user

    def fail(identity, *args, **kwargs):
        if identity == first["id"]:
            raise RuntimeError("interrupted before package activation")
        return write(identity, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(app.assets, "edit_by_user", fail)
        with pytest.raises(RuntimeError, match="interrupted"):
            install_plugin(app.assets, "release.zip", release(2))
    assert active(app.assets) == before
    assert (root/"server.py").read_text() == "print('edition 1')\n"
    install_plugin(app.assets, "release.zip", release(2))
    versions = active(app.assets)
    count = app.store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
    install_plugin(app.assets, "release.zip", release(2))
    assert active(app.assets) == versions
    assert app.store.db.execute("SELECT COUNT(*) FROM events").fetchone()[0] == count


def test_retired_package_can_restore_its_actual_version_without_default_grants(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    key, reader = first["id"], first["agents"][0]["id"]
    version = app.assets.active(key)["version"]
    node = current(app.assets)[0].nodes[reader]
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    uninstall_plugin(app.assets, key)
    assert plugins(app.assets) == [] and root.exists()
    assert reader not in current(app.assets)[0].nodes
    app.assets.rollback(key, version, "Restore the retained package, including its bindings")
    assert current(app.assets)[0].nodes[reader] == node
    assert Path(plugins(app.assets)[0]["mcp"][0]["root"]) == root


def test_upgrade_removes_its_old_components_and_rollback_restores_them(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    key, reader = first["id"], first["agents"][0]["id"]
    version = app.assets.active(key)["version"]
    node = current(app.assets)[0].nodes[reader]
    material = {"plugin.json": json.dumps({"name": "Broker Reports", "version": "empty", "skills": [], "agents": []})}
    install_plugin(app.assets, "empty.zip", archive(material))
    assert reader not in current(app.assets)[0].nodes
    assert not any(item["id"] == "skill-rule-comparison-checks" for item in app.assets.list())
    app.rollback(key, version, "Restore the complete previous package")
    assert current(app.assets)[0].nodes[reader] == node


def test_a_standard_package_upgrade_and_rollback_restore_its_plugin_agents_exactly(app):
    first = install_plugin(app.assets, "desk-tools.zip", archive(standard_files()))
    key, version = first["id"], app.assets.active(first["id"])["version"]
    before = active(app.assets)
    assert {"agent-desk-tools-reviewer", "agent-desk-tools-review-security"} <= set(before)
    files = standard_files()
    files["agents/reviewer.md"] = files["agents/reviewer.md"].replace("write a short cost review", "write a cost review per run")
    del files["agents/review/security.md"]
    second = install_plugin(app.assets, "desk-tools.zip", archive(files))
    assert [item["name"] for item in second["agents"]] == ["reviewer"]
    assert app.assets.active("playbook-agent-desk-tools-reviewer")["asset"]["content"]["instructions"].endswith("write a cost review per run.")
    assert app.assets.history("agent-desk-tools-review-security")["active"] is None, "an upgrade retires the plugin agent it dropped"
    app.rollback(key, version, "Restore the previous package")
    assert active(app.assets) == before, "every plugin agent, skill and the package are back at their exact versions"


def test_a_member_attached_to_a_plugin_has_its_skills_and_follows_its_versions(app):
    first = install_plugin(app.assets, "desk-tools.zip", archive(standard_files()))
    key, version = first["id"], app.assets.active(first["id"])["version"]
    app.assets.seed("agent-risk", AssetContent(kind="agent", name="Risk Reviewer", scope="Reviews risk", content={"capabilities": ["read_research"], "card": {"summary": "Risk", "tags": []}, "samples": ["a", "b"]}))
    tree, at = current(app.assets)
    with pytest.raises(Refusal, match="not an adopted skill or an installed plugin"):
        edit(app.assets, Tree(nodes={**tree.nodes, "agent-risk": Node(parent=ROOT, mounts=("plugin-nowhere",))}), at, "Attach a plugin that is not installed")
    with pytest.raises(Refusal, match="is not an adopted skill"):
        edit(app.assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"excluded": (key,)})}), at, "A plugin is not a skill to leave out")
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-risk": tree.nodes["agent-risk"].model_copy(update={"mounts": (key,)})}), at, "Attach desk tools to the risk reviewer")
    seen = node_view(app.assets, "agent-risk")
    assert [item["id"] for item in seen["mounts"]] == ["skill-rule-comparison-checks"], "its skills are in force on the member, expanded once"
    assert [item["id"] for item in mounted(app.assets, "agent-risk")] == ["skill-rule-comparison-checks"], "recall within the member reaches them"
    shown = next(node for node in view(app.assets)["nodes"] if node["id"] == "agent-risk")
    assert shown["mounts"] == [] and [item["id"] for item in shown["plugins"]] == [key], "the attachment is shown as the plugin's, not as mounts"
    assert shown["plugins"][0]["origin"]["by"] == "you", "who attached it is recorded as for any mount"

    # An upgrade that adds a skill reaches the attached member; uninstalling drops the attachment, rollback brings it back.
    files = standard_files()
    files["skills/turnover/SKILL.md"] = "---\nname: turnover-checks\ndescription: Checks turnover against costs\n---\n\nCompare turnover with the cost per side.\n"
    install_plugin(app.assets, "desk-tools.zip", archive(files))
    assert {item["name"] for item in node_view(app.assets, "agent-risk")["mounts"]} == {"Rule Comparison Checks", "turnover-checks"}, "the new skill reaches the attached member"
    uninstall_plugin(app.assets, key)
    assert node_view(app.assets, "agent-risk")["mounts"] == []
    assert current(app.assets)[0].nodes["agent-risk"].mounts == (), "an uninstalled plugin drops out of the tree in force"
    app.rollback(key, version, "Restore desk tools")
    assert [item["id"] for item in node_view(app.assets, "agent-risk")["mounts"]] == ["skill-rule-comparison-checks"], "the attachment comes back with the plugin"


def test_release_snapshots_preserve_independent_edits_and_both_baselines_across_upgrades(app):
    assets = app.assets
    files = standard_files()
    files["tools/blob.bin"] = b"\x00\xff"
    installed = install_plugin(assets, "desk-tools.zip", archive(files))["id"]
    v1 = assets.active(installed)["version"]
    skill_id = "skill-rule-comparison-checks"
    playbook_id = "playbook-agent-desk-tools-reviewer"
    u1 = assets.active(skill_id)["version"]
    skill = AssetContent.model_validate(assets.active(skill_id)["asset"])
    local = skill.model_copy(update={"content": {**skill.content, "instructions": skill.content["instructions"] + "\nState the window of each comparison."}})
    l1 = assets.edit_by_user(skill_id, local, u1, "Independent local rule")["version"]
    assets.write_playbook("agent-desk-tools-reviewer", "reviewer", "Use the saved audit and state its coverage.", "Revise the working method")
    assert assets.active(installed)["version"] == v1
    assert len(assets.history(installed)["versions"]) == 1
    draft = plugin_draft(assets, installed)
    assert draft["skills"][0]["instructions"] == local.content["instructions"]
    assert draft["agents"][0]["instructions"] == "Use the saved audit and state its coverage."
    original = download_plugin_release(assets, f"{installed}@{v1}")
    working = export_current_plugin(assets, installed)
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(working["data"]))) as package:
        assert package.read("skills/cost-checks/SKILL.md").decode().endswith("State the window of each comparison.\n")
        assert package.read("tools/blob.bin") == b"\x00\xff"
    assert original["data"] != working["data"]

    v2 = u2 = None
    for number in (2, 3):
        vendor = {**files, "skills/cost-checks/SKILL.md": files["skills/cost-checks/SKILL.md"] + f"\nVendor edition {number}.\n"}
        vendor[".claude-plugin/plugin.json"] = json.dumps({**json.loads(files[".claude-plugin/plugin.json"]), "version": str(number)})
        archive_data = archive(vendor)
        proposal = preview_plugin(assets, "desk-tools.zip", archive_data)
        row = next(row for row in proposal["component_changes"] if row["id"] == skill_id)
        assert row["upstream"] == (u1 if number == 2 else u2)
        assert row["resolved"] == (u1 if number == 2 else l1)
        assert row["active"] == l1 and row["local_changed"] == (number == 2)
        assert row["requires_resolution"]
        before = active(assets)
        with pytest.raises(Refusal, match="Choose a release or local version"):
            install_plugin(assets, "desk-tools.zip", archive_data)
        assert active(assets) == before
        install_plugin(assets, "desk-tools.zip", archive_data,
                       resolution={"basis": proposal["basis"], "choices": {skill_id: "keep_local" if number == 2 else "use_release"}})
        record = assets.active(installed)
        snapshot = record["asset"]["content"]
        assert snapshot["upstream_components"][skill_id] == row["incoming"]
        assert snapshot["resolved_components"][skill_id] == (l1 if number == 2 else row["incoming"])
        assert snapshot["kept_local"][playbook_id] == assets.active(playbook_id)["version"]
        assert assets.active(skill_id)["version"] == snapshot["resolved_components"][skill_id]
        release_file = download_plugin_release(assets, f"{installed}@{record['version']}")
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(release_file["data"]))) as package:
            assert package.read("skills/cost-checks/SKILL.md").decode() == vendor["skills/cost-checks/SKILL.md"]
            assert b"Use the saved audit" not in package.read("agents/reviewer.md")
        if number == 2:
            v2, u2 = record["version"], row["incoming"]

    assert download_plugin_release(assets, f"{installed}@{v1}") == original
    v3 = assets.active(installed)["version"]
    app.rollback(installed, v2, "Return to the resolved second release")
    assert assets.active(skill_id)["version"] == l1
    app.rollback(installed, v3, "Restore the third release")
    rollback = preview_rollback(assets, installed, v2, use_upstream=True)
    app.rollback(installed, v2, "Restore the vendor's second release", plugin_use_upstream=True,
                 plugin_resolution={"basis": rollback["basis"], "choices": {}})
    assert assets.active(skill_id)["version"] == u2
    assert assets.resolve(f"{skill_id}@{u2}")["asset"]["content"]["instructions"].endswith("Vendor edition 2.")


def test_publish_current_requires_the_exported_basis_and_leaves_old_release_material_intact(app):
    assets = app.assets
    plugin = install_plugin(assets, "desk-tools.zip", archive(standard_files()))["id"]
    before = export_current_plugin(assets, plugin)
    old_release = download_plugin_release(assets, before["ref"])
    skill_id = "skill-rule-comparison-checks"
    skill = assets.active(skill_id)
    change = AssetContent.model_validate(skill["asset"])
    change = change.model_copy(update={"content": {**change.content, "instructions": change.content["instructions"] + "\nShow the sample size."}})
    local = assets.edit_by_user(skill_id, change, skill["version"], "Make the sample size explicit")["version"]
    with pytest.raises(Refusal, match="plugin_stale"):
        publish_current_plugin(assets, plugin, "2.0.0", before["basis"])
    current_export = export_current_plugin(assets, plugin)
    published = publish_current_plugin(assets, plugin, "2.0.0", current_export["basis"])
    snapshot = assets.active(plugin)["asset"]["content"]
    assert snapshot["upstream_components"][skill_id] == snapshot["resolved_components"][skill_id] == local
    assert snapshot["kept_local"] == {}
    assert download_plugin_release(assets, before["ref"]) == old_release
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(download_plugin_release(assets, published["ref"])["data"]))) as package:
        assert package.read("skills/cost-checks/SKILL.md").decode().endswith("Show the sample size.\n")
    assert assets.active(skill_id)["version"] == local


def test_changed_mount_prevents_silent_rollback(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    version = app.assets.active(first["id"])["version"]
    install_plugin(app.assets, "release.zip", release(2))
    reader = first["agents"][0]["id"]
    tree, base = current(app.assets)
    nodes = {**tree.nodes, reader: tree.nodes[reader].model_copy(update={"connectors": ("mcp-broker-reports-source",)})}
    edit(app.assets, Tree(nodes=nodes), base, "An independent grant on the affected connector")
    before = active(app.assets)
    with pytest.raises(Refusal, match="plugin_conflict"):
        app.rollback(first["id"], version, "Do not overwrite the independent binding")
    assert active(app.assets) == before


def test_another_package_using_the_component_prevents_a_silent_version_change(app):
    from io import BytesIO
    from zipfile import ZipFile

    first = install_plugin(app.assets, "release.zip", release(1))
    version = app.assets.active(first["id"])["version"]
    install_plugin(app.assets, "release.zip", release(2))
    with ZipFile(BytesIO(release(2))) as archive_file:
        skill = archive_file.read("skills/rule/SKILL.md")
    material = {"plugin.json":json.dumps({"name":"Shared consumer","skills":["skills/rule"],"agents":[]}),"skills/rule/SKILL.md":skill}
    install_plugin(app.assets, "shared.zip", archive(material))
    before = active(app.assets)
    with pytest.raises(Refusal, match="other consumers"):
        app.rollback(first["id"], version, "Do not silently change the other package")
    assert active(app.assets) == before
    with pytest.raises(Refusal, match="other consumers"):
        install_plugin(app.assets, "third.zip", release(3))
    assert active(app.assets) == before
    excluded = current(app.assets)[0].nodes[ROOT].excluded
    removed = uninstall_plugin(app.assets, first["id"])
    assert "skill-rule-comparison-checks" in removed["kept"]
    assert app.assets.active("skill-rule-comparison-checks")["version"] == before["skill-rule-comparison-checks"]
    assert current(app.assets)[0].nodes[ROOT].excluded == excluded, "keeping a shared private skill cannot expose it to root implicitly"


def test_uninstall_preserves_independently_revised_agent_and_its_existing_skill_access(app):
    first = install_plugin(app.assets, "release.zip", release(1))
    reader = first["agents"][0]["id"]
    identity = f"playbook-{reader}"
    before = app.assets.active(identity)
    changed = AssetContent.model_validate(before["asset"]).model_copy(update={"content":{"instructions":"User-owned method; keep its existing capability access."}})
    app.assets.edit_by_user(identity, changed, before["version"], "Independent user revision")
    removed = uninstall_plugin(app.assets, first["id"])
    assert reader in removed["kept"]
    assert app.assets.active(identity)["asset"]["content"]["instructions"] == changed.content["instructions"]
    assert "skill-rule-comparison-checks" in current(app.assets)[0].nodes[reader].mounts
    assert "mcp-broker-reports-source" not in current(app.assets)[0].nodes[reader].connectors, "uninstall still removes access to the package server"


def test_staging_failure_cannot_change_the_active_package(app, monkeypatch):
    import raqs.plugin_versions as versions

    first = install_plugin(app.assets, "release.zip", release(1))
    before = active(app.assets)

    def fail(*args):
        raise OSError("controlled file-stage interruption")

    with monkeypatch.context() as patch:
        patch.setattr(versions.os, "fsync", fail)
        with pytest.raises(OSError, match="controlled"):
            install_plugin(app.assets, "release.zip", release(2))
    assert active(app.assets) == before
    assert app.assets.active(first["id"])["asset"]["content"]["manifest"]["version"] == "1"


def test_archive_executable_bit_and_binary_bytes_survive_in_the_actual_materialized_package(app):
    import io
    import subprocess
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(release(1))) as source, zipfile.ZipFile(buffer, "w") as archive_file:
        for entry in source.infolist():
            archive_file.writestr(entry, source.read(entry))
        command = zipfile.ZipInfo("bin/check")
        command.create_system = 3
        command.external_attr = (0o100755 << 16)
        archive_file.writestr(command, b"#!/bin/sh\nprintf 'retained executable\\n'\n")
    install_plugin(app.assets, "executable.zip", buffer.getvalue())
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    assert (root/"bin/check").stat().st_mode & 0o777 == 0o555
    assert (root/"data.bin").read_bytes() == bytes([0,255,1])
    result = subprocess.run([str(root/"bin/check")], capture_output=True,text=True,timeout=5)
    assert result.returncode == 0 and result.stdout == "retained executable\n"


def test_process_exit_before_activation_preserves_old_package_and_allows_retry(app):
    import subprocess
    import sys

    first = install_plugin(app.assets, "release.zip", release(1))
    before = active(app.assets)
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    script = """
import os,sys
from pathlib import Path
from raqs.app import App
from raqs.contracts import Settings
from raqs.packages import install_plugin
app=App(Path(sys.argv[1]),Settings())
original=app.assets.edit_by_user
def interrupted(identity,*args,**kwargs):
    if identity==sys.argv[2]: os._exit(73)
    return original(identity,*args,**kwargs)
app.assets.edit_by_user=interrupted
install_plugin(app.assets,'upgrade.zip',sys.stdin.buffer.read())
"""
    process = subprocess.run([sys.executable,"-B","-c",script,str(app.store.root),first["id"]], input=release(2), capture_output=True, cwd=Path(__file__).resolve().parents[1], timeout=30)
    assert process.returncode == 73, process.stderr.decode()
    assert active(app.assets) == before
    assert (root/"server.py").read_text() == "print('edition 1')\n"
    install_plugin(app.assets, "release.zip", release(2))
    assert (Path(plugins(app.assets)[0]["mcp"][0]["root"])/"server.py").read_text() == "print('edition 2')\n"


def test_metadata_only_legacy_versions_are_not_advertised_as_restorable(app):
    one = AssetContent(kind="plugin", name="Legacy", scope="Historical imported plugin", content={"manifest":{"name":"Legacy","version":"1"},"skills":[],"agents":[]})
    first = app.assets.edit_by_user("plugin-legacy", one, None, "Legacy import")
    two = one.model_copy(update={"content": {**one.content, "manifest": {"name":"Legacy","version":"2"}}})
    second = app.assets.edit_by_user("plugin-legacy", two, first["version"], "Legacy upgrade")
    with pytest.raises(Refusal, match="plugin_version_unavailable"):
        app.assets.rollback("plugin-legacy", first["version"], "Cannot invent lost old files")
    assert app.assets.active("plugin-legacy")["version"] == second["version"]


def test_asset_rollback_api_and_cli_restore_the_same_components_and_material(app, tmp_path):
    import subprocess
    import sys

    from fastapi.testclient import TestClient

    from raqs.service import create_service

    first = install_plugin(app.assets, "release.zip", release(1))
    version = app.assets.active(first["id"])["version"]
    install_plugin(app.assets, "release.zip", release(2))
    with TestClient(create_service(tmp_path, app.settings)) as client:
        response = client.post(f"/v1/assets/{first['id']}/rollback", json={"version":version,"reason":"Return to the saved release"})
    assert response.status_code == 200, response.text
    assert first["agents"][0]["id"] in response.json()["rolled_back"]
    assert (Path(plugins(app.assets)[0]["mcp"][0]["root"])/"server.py").read_text() == "print('edition 1')\n"
    install_plugin(app.assets, "release.zip", release(2))
    result = subprocess.run([sys.executable,"-B","-m","raqs","--root",str(app.store.root),"rollback",first["id"],version,"--reason","Restore through the normal operator CLI"], capture_output=True,text=True,cwd=Path(__file__).resolve().parents[1],timeout=30)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["version"] == version
    assert (Path(plugins(app.assets)[0]["mcp"][0]["root"])/"server.py").read_text() == "print('edition 1')\n"


def _remove_materialized(root):
    import shutil

    for path in [root, *root.rglob("*")]:
        if path.is_dir():
            path.chmod(0o755)
    shutil.rmtree(root)


def test_concurrent_first_materialization_keeps_the_identical_winner(app, monkeypatch):
    import shutil

    import raqs.plugin_versions as versions

    install_plugin(app.assets, "release.zip", release(1))
    record = app.assets.active(plugins(app.assets)[0]["id"])["asset"]["content"]
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    _remove_materialized(root)
    rename = Path.rename

    def raced(self, target):
        # Another process finishes the same immutable bundle between this one's existence check and its rename,
        # so the real operating-system rename meets a non-empty target.
        if Path(target) == root and not root.exists():
            shutil.copytree(self, root)
        return rename(self, target)

    monkeypatch.setattr(Path, "rename", raced)
    assert versions.materialize(app.assets, plugins(app.assets)[0]["id"], record["bundle"]) == root
    assert (root/"data.bin").read_bytes() == bytes([0, 255, 1])
    assert not [path for path in root.parent.iterdir() if path.name.startswith(".stage-")]


def test_listing_reuses_verified_material_and_still_detects_changed_bytes(app, monkeypatch):
    import os

    import raqs.plugin_versions as versions

    install_plugin(app.assets, "release.zip", release(1))
    root = Path(plugins(app.assets)[0]["mcp"][0]["root"])
    bundle = app.assets.active(plugins(app.assets)[0]["id"])["asset"]["content"]["bundle"]
    read = app.store.artifact
    loaded = []

    def counted(ref, *args, **kwargs):
        loaded.append(ref)
        return read(ref, *args, **kwargs)

    monkeypatch.setattr(app.store, "artifact", counted)
    for _ in range(3):
        assert Path(plugins(app.assets)[0]["mcp"][0]["root"]) == root
    assert bundle not in loaded, "an unchanged verified bundle is not reread on each listing"

    target = root/"server.py"
    original, before = target.read_bytes(), target.stat()

    def write(data, mtime_ns=None):
        target.chmod(0o644)
        target.write_bytes(data)
        target.chmod(before.st_mode & 0o777)
        if mtime_ns is not None:
            os.utime(target, ns=(before.st_atime_ns, mtime_ns))

    # In the same process: an ordinary edit changes the recorded signature, so the bytes are compared again.
    write(b"print('edited')\n")
    with pytest.raises(Refusal, match="plugin_bundle_changed"):
        plugins(app.assets)
    # Restoring the exact bytes passes the full comparison again.
    write(original)
    assert Path(plugins(app.assets)[0]["mcp"][0]["root"]) == root
    assert bundle in loaded
    # Equal size with a forged mtime is compared byte by byte once this process restarts.
    write(original.replace(b"1", b"7"), before.st_mtime_ns)
    versions._verified.clear()
    with pytest.raises(Refusal, match="plugin_bundle_changed"):
        plugins(app.assets)
    write(original)
    assert Path(plugins(app.assets)[0]["mcp"][0]["root"]) == root
    # An undeclared file, such as tool state written into the package, is detected in the same process.
    root.chmod(0o755)
    (root/"undeclared.txt").write_text("tool state")
    root.chmod(0o555)
    with pytest.raises(Refusal, match="plugin_bundle_changed"):
        plugins(app.assets)
