"""Skill files and plugins: imported by the user, in force at once, mounted where they say, and uninstalled cleanly."""

import base64
import io
import json
import zipfile
from pathlib import Path

import pytest

from raqs.contracts import AssetContent, Refusal
from raqs.organization import ROOT, Tree, cards, current, edit, mounted, view
from raqs.packages import (
    download_plugin_release,
    edit_skill,
    export_current_plugin,
    export_plugin,
    export_skill,
    import_skill,
    inspect_plugin,
    install_plugin,
    plugin_draft,
    plugins,
    preview_plugin,
    publish_candidate,
    publish_current_plugin,
    stage_candidate,
    uninstall_plugin,
)

SKILL = """---
name: Rule Comparison Checks
description: When several rules for one idea are compared after costs
---

Compare every rule under one measurement; count every attempt as a trial; report the selection-bias estimate.
"""


def archive(files: dict[str, str]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as handle:
        for path, text in files.items():
            handle.writestr(path, text)
    return buffer.getvalue()


def test_a_skill_file_is_imported_mounted_and_exported_with_its_references(app):
    imported = import_skill(app.assets, "rule-comparison.md", SKILL.encode())
    assert imported == {"asset_id": "skill-rule-comparison-checks", "name": "Rule Comparison Checks", "kind": "skill"}
    assert "skill-rule-comparison-checks" in {item["id"] for item in mounted(app.assets, ROOT)}, "the Research Assistant mounts every adopted skill"
    assert app.assets.history("skill-rule-comparison-checks")["versions"][0]["source"] == "import", "the history says it came from a file"
    package = archive({"rule/SKILL.md": SKILL.replace("trial;", "trial; see checklist.md;"), "rule/checklist.md": "1. Same windows\n2. Same costs\n"})
    import_skill(app.assets, "rule.zip", package)
    active = app.assets.active("skill-rule-comparison-checks")["asset"]
    assert active["content"]["references"] == [{"path": "checklist.md", "text": "1. Same windows\n2. Same costs\n"}], "importing again is the next version"
    exported = export_skill(app.assets, "skill-rule-comparison-checks")
    assert exported["filename"] == "rule-comparison-checks.zip"
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(exported["data"]))) as handle:
        assert set(handle.namelist()) == {"rule-comparison-checks/SKILL.md", "rule-comparison-checks/references/checklist.md"}
    with pytest.raises(Refusal, match="skill_format"):
        import_skill(app.assets, "bad.md", b"no front matter")


def test_a_skill_is_the_same_skill_by_its_name_in_any_language_and_the_users_edit_keeps_its_files(app):
    from raqs.contracts import AssetContent

    # Learning chose this skill's identity; it is not made from its name, which is not in English.
    learned = AssetContent(kind="skill", name="规则比较检查", scope="比较规则时", content={"instructions": "比较每条规则。", "references": [{"path": "checklist.md", "text": "1. Same windows\n"}]})
    app.assets.edit_by_user("quant-rule-comparison-protocol", learned, None, "Learned from work", source="learning")
    exported = export_skill(app.assets, "quant-rule-comparison-protocol")
    assert exported["filename"].endswith(".zip") and exported["filename"] != ".zip"
    again = import_skill(app.assets, exported["filename"], base64.b64decode(exported["data"]))
    assert again["asset_id"] == "quant-rule-comparison-protocol", "a skill imported under the name of one in use is that skill"
    version = app.assets.active("quant-rule-comparison-protocol")["version"]
    edited = edit_skill(app.assets, "quant-rule-comparison-protocol", "Rule Comparison Checks", "When rules are compared", "Compare every rule under one measurement.", version)
    active = app.assets.active("quant-rule-comparison-protocol")
    assert edited["asset_id"] == "quant-rule-comparison-protocol" and active["asset"]["name"] == "Rule Comparison Checks"
    assert active["asset"]["content"]["references"] == [{"path": "checklist.md", "text": "1. Same windows\n"}], "an edit keeps the skill's files"
    assert app.assets.history("quant-rule-comparison-protocol")["versions"][0]["source"] == "user", "newest first"
    with pytest.raises(Refusal, match="asset_stale"):
        edit_skill(app.assets, "quant-rule-comparison-protocol", "Rule Comparison Checks", "When rules are compared", "Something else.", version)
    import_skill(app.assets, "other.md", SKILL.replace("Rule Comparison Checks", "Cost Checks").encode())
    with pytest.raises(Refusal, match="skill_name"):
        edit_skill(app.assets, "quant-rule-comparison-protocol", "cost  checks", "When rules are compared", "Compare.", active["version"])
    weighted = import_skill(app.assets, "a.md", SKILL.replace("Rule Comparison Checks", "IC 加权").encode())
    equal = import_skill(app.assets, "b.md", SKILL.replace("Rule Comparison Checks", "IC 等权").encode())
    assert weighted["asset_id"] != equal["asset_id"], "names that differ only in another script stay two skills"


def test_the_skill_edit_route_needs_the_version_it_was_made_from(app, tmp_path):
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    imported = import_skill(app.assets, "rule.md", SKILL.encode())
    version = app.assets.active(imported["asset_id"])["version"]
    change = {"name": "Rule Checks", "description": "When rules are compared", "instructions": "Compare every rule."}
    with TestClient(create_service(tmp_path, app.settings)) as client:
        unversioned = client.put(f"/v1/packages/skills/{imported['asset_id']}", json=change)
        edited = client.put(f"/v1/packages/skills/{imported['asset_id']}", json={**change, "version": version})
    assert unversioned.status_code == 422
    assert edited.status_code == 200, edited.text
    assert edited.json()["asset_id"] == imported["asset_id"] and app.assets.active(imported["asset_id"])["asset"]["name"] == "Rule Checks"


def plugin_files(extra_agent=True):
    definition = {
        "name": "Report Reader",
        "role": {"owns": ["Reading broker reports"], "notOwns": ["Trading"]},
        "instructions": "Read the uploaded broker report and list testable hypotheses, each with the page it comes from.",
        "capabilities": ["research"],
        "card": {"summary": "Turns broker reports into testable hypotheses with page citations.", "tags": ["reports"]},
        "samples": ["Read the report", "List hypotheses"],
    }
    manifest = {
        "name": "Broker Reports",
        "version": "1",
        "description": "Read broker reports into testable research",
        "skills": ["skills/rule"],
        "agents": ["agents/reader.json"] if extra_agent else [],
        "mounts": {"Report Reader": ["Rule Comparison Checks"]} if extra_agent else {},
        "connectors": {"Report Reader": ["simulated-market"]} if extra_agent else {},
        "examples": ["Read this report and draft a study"],
    }
    return {"plugin.json": json.dumps(manifest), "skills/rule/SKILL.md": SKILL, "agents/reader.json": json.dumps(definition)}


def test_a_plugin_previews_installs_mounts_and_uninstalls_only_what_it_brought(app):
    data = archive(plugin_files())
    shown = preview_plugin(app.assets, "broker.zip", data)
    reader = shown["agents"][0]["id"]
    assert [item["name"] for item in shown["skills"]] == ["Rule Comparison Checks"] and shown["mounts"] == {reader: ["skill-rule-comparison-checks"]}
    assert shown["skills"][0]["content"]["instructions"].startswith("Compare every rule")
    assert shown["agents"][0]["content"]["capabilities"] == ["research"], "the install preview exposes what the user is authorizing"
    assert shown["replaces"] == [] and app.assets.list() == [], "a preview changes nothing"
    install_plugin(app.assets, "broker.zip", data)
    tree, _ = current(app.assets)
    assert tree.nodes[reader].parent == ROOT and tree.nodes[reader].mounts == ("skill-rule-comparison-checks",) and tree.nodes[reader].connectors == ("simulated-market",)
    assert plugins(app.assets)[0]["examples"] == ["Read this report and draft a study"]
    assert app.assets.history(reader)["versions"][0]["source"] == plugins(app.assets)[0]["id"], "the history names the plugin"
    [node] = [item for item in view(app.assets)["nodes"] if item["id"] == reader]
    assert [item["origin"]["by"] for item in node["mounts"]] == ["plugin"] and node["mounts"][0]["origin"]["name"] == plugins(app.assets)[0]["name"], "the agent says the plugin put the skill on it"
    assert [item["origin"]["by"] for item in node["connectors"]] == ["plugin"]
    assert "skill-rule-comparison-checks" not in {item["id"] for item in mounted(app.assets, ROOT)}, "a plugin's private skill is not implicitly global"
    exported = export_plugin(app.assets, "Broker Reports copy", [reader], ["skill-rule-comparison-checks"])
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(exported["data"]))) as handle:
        manifest = json.loads(handle.read("plugin.json"))
        exported_agent = json.loads(handle.read("agents/report-reader.json"))
    assert manifest["mounts"] == {"Report Reader": ["Rule Comparison Checks"]} and manifest["connectors"] == {"Report Reader": ["simulated-market"]}
    assert "instructions" not in app.assets.active(reader)["asset"]["content"], "installed, the definition carries no instructions"
    assert app.assets.active(f"playbook-{reader}")["asset"]["content"]["instructions"].startswith("Read the uploaded broker report"), "they are the agent's Playbook"
    assert exported_agent["instructions"].startswith("Read the uploaded broker report"), "exported, the agent carries its Playbook again"
    assert "role" not in app.assets.active(reader)["asset"]["content"] and tree.nodes[reader].role.owns == ("Reading broker reports",), "installed, its role is its node's"
    assert exported_agent["role"] == {"owns": ["Reading broker reports"], "notOwns": ["Trading"]} and shown["agents"][0]["content"]["role"]["owns"] == ["Reading broker reports"], "exported and previewed with it"
    assert shown["agents"][0]["content"]["instructions"].startswith("Read the uploaded broker report"), "the preview shows what the agent will be told"
    removed = uninstall_plugin(app.assets, "plugin-broker-reports")
    assert set(removed["retired"]) == {reader, "skill-rule-comparison-checks"} and plugins(app.assets) == []
    assert app.assets.history(f"playbook-{reader}")["active"] is None, "its Playbook goes with it"
    assert reader not in current(app.assets)[0].nodes


def test_a_plugin_agent_named_like_one_in_the_workspace_is_a_version_of_it(app):
    from raqs.contracts import AssetContent

    # An agent whose identity is not derived from its name, as the built-in Strategy Researcher's is fixed.
    definition = json.loads(plugin_files()["agents/reader.json"])
    existing = AssetContent(kind="agent", name="Report Reader", scope="Reads reports", content={key: value for key, value in definition.items() if key not in ("name", "instructions", "role")})
    app.assets.edit_by_user("agent-built-in-reader", existing, None, "Installed by the platform")
    shown = preview_plugin(app.assets, "broker.zip", archive(plugin_files()))
    assert shown["agents"][0]["id"] == "agent-built-in-reader" and "agent-built-in-reader" in shown["replaces"], "the preview says it is already there"
    install_plugin(app.assets, "broker.zip", archive(plugin_files()))
    assert [item["id"] for item in app.assets.list() if item["kind"] == "agent" and item["name"] == "Report Reader"] == ["agent-built-in-reader"], "no second agent of the same name"


def test_uninstalling_keeps_what_existed_before_or_is_mounted_elsewhere(app):
    import_skill(app.assets, "rule.md", SKILL.encode())
    install_plugin(app.assets, "skills.zip", archive(plugin_files(extra_agent=False)))
    removed = uninstall_plugin(app.assets, "plugin-broker-reports")
    assert removed["kept"] == ["skill-rule-comparison-checks"] and app.assets.active("skill-rule-comparison-checks")


def test_a_skill_package_carries_scripts_that_run_in_the_sandbox_as_helper_output(app):
    from raqs.skill_scripts import run_script
    from raqs.skills import read_skill

    package = archive({
        "fmt/SKILL.md": SKILL.replace("trial;", "trial; format the table with scripts/table.py;"),
        "fmt/references/glossary.md": "IC: information coefficient\n",
        "fmt/scripts/table.py": "import sys\nrows = [line.split(',') for line in sys.stdin.read().splitlines()]\nprint(' | '.join(rows[0]))\nprint(len(rows) - 1, 'rows')\n",
        "fmt/scripts/reach.py": "import socket\nsocket.create_connection(('example.com', 80), timeout=3)\n",
    })
    imported = import_skill(app.assets, "fmt.zip", package)
    skill = app.assets.active(imported["asset_id"])
    assert [item["path"] for item in skill["asset"]["content"]["scripts"]] == ["reach.py", "table.py"]
    assert [item["path"] for item in skill["asset"]["content"]["references"]] == ["glossary.md"]
    body = read_skill(app.assets, f"{skill['id']}@{skill['version']}")
    assert body["part"] == "SKILL.md" and body["files"] == ["SKILL.md", "references/glossary.md", "scripts/reach.py", "scripts/table.py"]
    assert read_skill(app.assets, f"{skill['id']}@{skill['version']}", "references/glossary.md")["text"].startswith("IC:")
    result = run_script(skill, "table.py", [], "metric,value\nic,0.05\nsharpe,1.1")
    assert result["output"].splitlines() == ["metric | value", "2 rows"] and result["evidence"] is False
    package_path = run_script(skill, "scripts/table.py", [], "metric,value\nic,0.05\nsharpe,1.1")
    assert package_path["output"] == result["output"] and package_path["script"] == "table.py"
    with pytest.raises(Refusal, match="skill_script"):
        run_script(skill, "scripts/../../outside.py", [], "")
    with pytest.raises(Refusal, match="skill_script_failed"):
        run_script(skill, "reach.py", [], "")
    with pytest.raises(Refusal, match="skill_script"):
        run_script(skill, "missing.py", [], "")


def test_earlier_methods_become_skills_under_the_same_identity_and_new_method_writes_fail_closed(app):
    from raqs.contracts import AssetContent

    app.store.db.execute(
        "INSERT INTO assets VALUES(?,?,?,?,?,?)",
        ("method-old", "v-old", json.dumps({"kind": "method", "name": "Old Method", "scope": "when old", "content": {"instructions": "Do the old thing."}}), None, 1, 0.0),
    )
    app.store.db.commit()
    assert app.assets.migrate_skills() == ["method-old"]
    migrated = app.assets.history("method-old")
    assert migrated["versions"][0]["asset"]["kind"] == "skill" and migrated["versions"][0]["source"] == "migration"
    assert app.assets.migrate_skills() == [], "running it again changes nothing"
    with pytest.raises(Refusal, match="asset_kind_retired"):
        AssetContent(kind="method", name="Fact", scope="facts", content={"instructions": "A fact."})


def test_a_plugin_brings_an_mcp_server_shown_before_install_mounted_where_it_says_and_gone_with_it(app):
    # Platform design §27.4, §56: an MCP server is a connector the user authorizes at installation; Studio runs it.
    manifest = {
        "name": "News desk",
        "mcpServers": {"news": {"command": "python3", "args": ["${plugin_root}/server.py"], "env": {"NEWS_KEY": "${user_config.news_key}"}, "description": "Searches financial news"}},
        "userConfig": {"news_key": {"description": "The news service's API key", "sensitive": True}},
        "connectors": {"Research Assistant": ["news"]},
    }
    files = {"plugin.json": json.dumps(manifest), "server.py": "print('a server')\n"}
    shown = preview_plugin(app.assets, "news.zip", archive(files))
    assert shown["mcp"] == [{"id": "mcp-news-desk-news", "server": "news", "provides": "Searches financial news", "command": "python3", "args": ["${plugin_root}/server.py"], "env": {"NEWS_KEY": "${user_config.news_key}"}}]
    assert shown["user_config"] == {"news_key": {"description": "The news service's API key", "sensitive": True, "required": True}} and app.assets.list() == []
    install_plugin(app.assets, "news.zip", archive(files))
    original = app.assets.active("plugin-news-desk")
    ref = f"{original['id']}@{original['version']}"
    inspected = inspect_plugin(app.assets, ref)
    assert inspected["ref"] == ref and inspected["components"] == []
    assert inspected["connectors"] == [{"id": "mcp-news-desk-news", "name": "news (News desk)", "provides": "Searches financial news"}]
    assert "NEWS_KEY" not in json.dumps(inspected)
    node = view(app.assets)
    root = next(item for item in node["nodes"] if item["id"] == ROOT)
    assert "mcp-news-desk-news" in [item["id"] for item in root["connectors"]] and any(item["id"] == "mcp-news-desk-news" and item.get("mcp") for item in node["connectors"])
    [listed] = plugins(app.assets)
    assert listed["mcp"][0]["command"] == "python3" and (Path(listed["mcp"][0]["root"]) / "server.py").read_text() == "print('a server')\n", "its files are kept where ${plugin_root} points"
    undeclared = {**manifest, "name": "Leaky", "userConfig": {}}
    with pytest.raises(Refusal, match="does not declare"):
        preview_plugin(app.assets, "leaky.zip", archive({**files, "plugin.json": json.dumps(undeclared)}))
    uninstall_plugin(app.assets, listed["id"])
    root = next(item for item in view(app.assets)["nodes"] if item["id"] == ROOT)
    assert "mcp-news-desk-news" not in [item["id"] for item in root["connectors"]] and plugins(app.assets) == []
    assert Path(listed["mcp"][0]["root"]).exists(), "immutable material remains for history and faithful restoration"
    install_plugin(app.assets, "news.zip", archive({**files, "plugin.json": json.dumps({**manifest, "version": "2"})}))
    with pytest.raises(Refusal, match="asset_stale"):
        inspect_plugin(app.assets, ref)


@pytest.mark.parametrize("transport", ["http", "sse"])
def test_remote_plugin_connectors_keep_the_same_mount_and_public_descriptor_without_a_local_command(app, transport):
    manifest = {"name": "Remote desk", "version": "1", "mcpServers": {"research": {"type": transport, "url": "https://sources.example/mcp", "headers": {"X-Desk": "${user_config.desk}"}, "description": "Read external research sources"}}, "userConfig": {"desk": {"description": "Desk identifier", "required": True}}, "connectors": {"Research Assistant": ["research"]}}
    data = archive({"plugin.json": json.dumps(manifest)})
    preview = preview_plugin(app.assets, "remote.zip", data)
    descriptor = preview["mcp"][0]
    assert descriptor["type"] == transport and descriptor["url"] == "https://sources.example/mcp"
    assert descriptor["headers"] == {"X-Desk": "${user_config.desk}"}
    assert "command" not in descriptor and "env" not in descriptor, "a remote endpoint is not a local process"
    installed = install_plugin(app.assets, "remote.zip", data)
    assert installed["mcp"][0] == descriptor
    root = next(item for item in view(app.assets)["nodes"] if item["id"] == ROOT)
    assert descriptor["id"] in [item["id"] for item in root["connectors"]], "remote tools use the existing organization mount"


@pytest.mark.parametrize("spec", [
    {"type": {}, "url": "https://sources.example/mcp"},
    {"type": "http", "url": "file:///private/source"},
    {"type": "http", "url": "https://user:private@sources.example/mcp"},
    {"type": "http", "url": "http://sources.example/mcp"},
    {"type": "http", "url": "https://sources.example/mcp", "command": "python3"},
    {"type": "http", "url": "https://${user_config.host}/mcp"},
    {"type": "http", "url": "https://sources.example/mcp", "headers": {"Authorization": "${user_config.undeclared}"}},
])
def test_remote_connector_transport_and_configuration_are_validated_before_installation(app, spec):
    data = archive({"plugin.json": json.dumps({"name": "Invalid remote declaration", "mcpServers": {"source": spec}})})
    before = app.assets.list()
    with pytest.raises(Refusal, match="plugin_format"):
        install_plugin(app.assets, "invalid.zip", data)
    assert app.assets.list() == before


REVIEWER = """---
name: reviewer
description: Reviews a saved backtest's costs when asked
tools: Read, Grep, Write, Bash
model: sonnet
---

Read the saved run and its recorded costs, then write a short cost review.
"""


def standard_files(name: str = "desk-tools") -> dict[str, str]:
    """A package in the standard plugin layout (§209)."""
    return {
        ".claude-plugin/plugin.json": json.dumps({"name": name, "version": "1.0.0", "description": "Desk tools", "commands": "./commands/", "userConfig": {"desk_key": {"description": "The desk API key", "sensitive": True}}}),
        "skills/cost-checks/SKILL.md": SKILL,
        "agents/reviewer.md": REVIEWER,
        "agents/review/security.md": "---\nname: security\ndescription: Checks a draft for leaked credentials\ntools:\n  - Read\n  - WebFetch\n---\n\nCheck the draft for credentials and report each with its line.\n",
        ".mcp.json": json.dumps({"mcpServers": {"desk": {"command": "python3", "args": ["${CLAUDE_PLUGIN_ROOT}/server.py"], "env": {"DESK_KEY": "${user_config.desk_key}"}}}}),
        "server.py": "print('desk')\n",
        "commands/hello.md": "Say hello",
        "hooks/hooks.json": "{}",
    }


def test_download_reads_the_exact_release_after_upgrade_and_uninstall(app):
    assets = app.assets
    files = standard_files()
    material = io.BytesIO(archive(files))
    with zipfile.ZipFile(material, "a") as output:
        script = zipfile.ZipInfo("tools/audit")
        script.create_system = 3
        script.external_attr = 0o100555 << 16
        output.writestr(script, b"# retained helper\n")
        output.writestr("metadata/check.bin", b"\x00\xfe\xff")
    first = install_plugin(assets, "desk-tools.zip", material.getvalue())
    identity = first["id"]
    ref = f"{identity}@{assets.active(identity)['version']}"
    release = download_plugin_release(assets, ref)
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(release["data"]))) as downloaded:
        assert {name: downloaded.read(name).decode() for name in files} == files
        assert downloaded.read("metadata/check.bin") == b"\x00\xfe\xff"
        assert (downloaded.getinfo("tools/audit").external_attr >> 16) & 0o777 == 0o555

    updated = {**files, ".claude-plugin/plugin.json": json.dumps({**json.loads(files[".claude-plugin/plugin.json"]), "version": "2.0.0"})}
    install_plugin(assets, "desk-tools.zip", archive(updated))
    assert download_plugin_release(assets, ref) == release
    uninstall_plugin(assets, identity)
    assert download_plugin_release(assets, ref) == release
    with pytest.raises(Refusal, match="plugin_version"):
        download_plugin_release(assets, identity)


def test_a_standard_plugin_installs_its_agents_as_first_class_organization_members_with_playbooks(app):
    data = archive(standard_files())
    shown = preview_plugin(app.assets, "desk-tools.zip", data)
    assert [item["name"] for item in shown["agents"]] == ["review/security", "reviewer"], "standard agents become first-class agents"
    reviewer = shown["agents"][1]
    assert reviewer["content"]["capabilities"] == ["files", "read_files", "read_research"] and reviewer["content"]["not_run_tools"] == ["Bash"]
    assert reviewer["content"]["instructions"].startswith("Read the saved run") and reviewer["content"]["package"] == "plugin-desk-tools" and reviewer["content"]["qualified"] == "desk-tools:reviewer"
    assert shown["agents"][0]["content"]["capabilities"] == ["read_files", "read_research", "web"], "a YAML list of tools reads as a comma list does"
    [server] = shown["mcp"]
    assert server["args"] == ["${plugin_root}/server.py"] and server["env"] == {"DESK_KEY": "${user_config.desk_key}"}, "the standard plugin root is RAQS's"
    assert shown["connectors"][ROOT] == [server["id"]] and shown["mounts"][ROOT] == ["skill-rule-comparison-checks"], "they serve the Research Assistant and the plugin's agents"
    assert {item["part"] for item in shown["not_installed"]} >= {"commands", "hooks", "desk-tools:reviewer tools"}
    assert app.assets.list() == [], "a preview changes nothing"

    install_plugin(app.assets, "desk-tools.zip", data)
    agent_ids = [item["id"] for item in shown["agents"]]
    assert all(app.assets.active(item)["asset"]["kind"] == "agent" for item in agent_ids)
    assert all(app.assets.active(f"playbook-{item}")["asset"]["kind"] == "playbook" for item in agent_ids)
    tree, _ = current(app.assets)
    assert set(agent_ids) <= set(tree.nodes), "every plugin agent joins the organization as a first-class member"
    assert "skill-rule-comparison-checks" in {item["id"] for item in mounted(app.assets, ROOT)}
    assert "skill-rule-comparison-checks" in {item["id"] for item in mounted(app.assets, reviewer["id"])}
    assert plugins(app.assets)[0]["id"] == "plugin-desk-tools"

    other = install_plugin(app.assets, "other.zip", archive(standard_files("other-desk")))
    assert "reviewer (other-desk)" in [item["name"] for item in other["agents"]] and set(item["id"] for item in other["agents"]).isdisjoint(agent_ids), "equal agent names across two packages stay distinct"

    removed = uninstall_plugin(app.assets, "plugin-desk-tools")
    assert set(agent_ids) <= set(removed["retired"]) and all(app.assets.history(item)["active"] is None for item in agent_ids)
    assert app.assets.active("agent-other-desk-reviewer")["asset"]["name"] == "reviewer (other-desk)", "the other package's agent stays"


def test_a_standard_package_without_a_manifest_is_named_by_its_file_and_its_paths_are_checked(app):
    files = {"agents/reader.md": "Read the report and summarize it.", "skills/notes/SKILL.md": "Keep a short note per report.\n\nWrite one line per finding."}
    with pytest.raises(Refusal, match="when to use the agent"):
        preview_plugin(app.assets, "report-kit.zip", archive(files))
    files["agents/reader.md"] = "---\ndescription: Summarizes a report\n---\nRead the report and summarize it."
    shown = preview_plugin(app.assets, "report-kit.zip", archive(files))
    assert shown["id"] == "plugin-report-kit" and [item["name"] for item in shown["agents"]] == ["reader"], "named after the file, as the standard has it"
    assert "delegate" in shown["agents"][0]["content"]["capabilities"], "no tools listed: defaults to full capabilities"
    assert [item["name"] for item in shown["skills"]] == ["notes"] and shown["skills"][0]["scope"] == "Keep a short note per report."
    only_agents = preview_plugin(app.assets, "report-kit.zip", archive({"agents/reader.md": files["agents/reader.md"]}))
    assert [item["name"] for item in only_agents["agents"]] == ["reader"], "a package of only agents/ is not a wrapping folder"
    wrapped = preview_plugin(app.assets, "report-kit.zip", archive({f"report-kit/{path}": text for path, text in files.items()}))
    assert [item["name"] for item in wrapped["agents"]] == ["reader"], "a package wrapped in one folder still reads from inside it"
    for manifest, refusal in (({"name": "kit", "agents": "agents/reader.md"}, "starts with ./"), ({"name": "kit", "agents": "./../reader.md"}, "escapes"), ({"name": "kit", "agents": "./agents/missing.md"}, "not found"), ({"name": "my kit"}, "kebab-case")):
        with pytest.raises(Refusal, match=refusal):
            preview_plugin(app.assets, "kit.zip", archive({**files, ".claude-plugin/plugin.json": json.dumps(manifest)}))
    with pytest.raises(Refusal, match="CLAUDE_PLUGIN_DATA, which RAQS does not provide"):
        preview_plugin(app.assets, "kit.zip", archive({**files, ".mcp.json": json.dumps({"db": {"command": "node", "args": ["${CLAUDE_PLUGIN_DATA}/db"]}})}))


def test_a_plugin_build_candidate_is_staged_without_installing_read_by_trials_and_published_exactly(app):
    """§210.6: the build's candidate is one staged proposal its trials read; publishing installs exactly it."""
    files = {path: text for path, text in standard_files().items() if not path.startswith(("commands/", "hooks/"))}
    with pytest.raises(Refusal, match="standard plugin layout"):
        stage_candidate(app.assets, "build-legacy", {"plugin.json": "{}"})
    with pytest.raises(Refusal, match="relative package path"):
        stage_candidate(app.assets, "build-escape", {**files, "../outside.md": "x"})
    before = app.assets.list()
    staged = stage_candidate(app.assets, "build-desk", files)
    assert app.assets.list() == before, "nothing is installed or activated"
    assert app.assets.proposal(staged["proposal_id"])["state"] == "trial" and app.assets.proposals("draft") == [], "no one is asked to decide it"
    assert stage_candidate(app.assets, "build-desk", files)["proposal_id"] == staged["proposal_id"], "the same files are the same candidate"
    skill = staged["components"]["skill-rule-comparison-checks"]
    agent = staged["components"]["agent-desk-tools-reviewer"]
    playbook = staged["components"]["playbook-agent-desk-tools-reviewer"]
    assert cards(app.assets, [skill], staged["proposal_id"])[0]["name"] == "Rule Comparison Checks", "a trial's catalog reads the candidate's skill"
    with pytest.raises(Refusal):
        cards(app.assets, [skill])
    assert app.assets.resolve_trial(agent, staged["proposal_id"])["asset"]["kind"] == "agent"
    assert app.assets.resolve_trial(playbook, staged["proposal_id"])["asset"]["kind"] == "playbook"
    assert [item["ref"] for item in app.assets.recall("rule comparison checks", ("skill",), 5, frozenset([skill]), staged["proposal_id"])] == [skill], "and its recall"

    with pytest.raises(Refusal, match="passing result"):
        publish_candidate(app.assets, staged["proposal_id"], "forge judge", [{"task": "Review a run", "passed": False}])
    receipt = publish_candidate(app.assets, staged["proposal_id"], "forge judge", [{"task": "Review a run", "passed": True}])
    assert plugins(app.assets)[0]["id"] == "plugin-desk-tools" and app.assets.proposal(staged["proposal_id"])["state"] == "adopted"
    assert {key: f"{key}@{version}" for key, version in receipt["components"].items()} == staged["components"], "what was trialled is what is installed"
    assert publish_candidate(app.assets, staged["proposal_id"], "forge judge", [{"task": "Review a run", "passed": True}]) == receipt, "publishing again returns the receipt"
    assert app.assets.lineage("plugin-desk-tools")["versions"][-1]["origin"]["kind"] == "build"

    with pytest.raises(Refusal, match="modify it, or choose another name"):
        stage_candidate(app.assets, "build-again", files)
    base = plugin_draft(app.assets, "plugin-desk-tools")
    changed = {path: text for path, text in files.items() if path != "server.py"}
    changed["agents/reviewer.md"] = changed["agents/reviewer.md"].replace("write a short cost review", "write a cost review per run")
    with pytest.raises(Refusal, match="not a file of the base version"):
        stage_candidate(app.assets, "build-modify", changed, base="plugin-desk-tools", parent_version=base["version"],
                        component_basis=base["component_basis"], keep=("server.js",))
    modify = stage_candidate(app.assets, "build-modify", changed, base="plugin-desk-tools", parent_version=base["version"],
                             component_basis=base["component_basis"], keep=("server.py",))
    assert modify["components"]["playbook-agent-desk-tools-reviewer"] != staged["components"]["playbook-agent-desk-tools-reviewer"] and modify["components"]["skill-rule-comparison-checks"] == skill, "only what changed is a new version"
    install_plugin(app.assets, "desk-tools.zip", archive({**files, "agents/reviewer.md": files["agents/reviewer.md"].replace("short", "brief")}))
    with pytest.raises(Refusal, match="changed since this build started"):
        publish_candidate(app.assets, modify["proposal_id"], "forge judge", [{"task": "Review a run", "passed": True}])
    assert all(item["state"] != "trial" for item in app.assets.lineage("plugin-desk-tools")["candidates"]), "a build's attempts are not candidates for the user"


def test_an_installed_plugin_is_read_back_as_a_build_draft_and_a_change_reports_its_impact(app):
    """§210.4, §210.6: a Modify starts from the plugin's own files, keeps what it does not edit, and says what changes."""
    install_plugin(app.assets, "legacy.zip", archive(plugin_files()))
    with pytest.raises(Refusal, match="RAQS's own format"):
        plugin_draft(app.assets, plugins(app.assets)[0]["id"])
    files = standard_files()
    metadata = "x-raqs:\n  source: internal-research-team\n"
    files["agents/reviewer.md"] = files["agents/reviewer.md"].replace("\n---\n", f"\n{metadata}---\n", 1)
    install_plugin(app.assets, "desk-tools.zip", archive(files))
    app.assets.seed("agent-risk", AssetContent(kind="agent", name="Risk Reviewer", scope="Reviews risk", content={"capabilities": ["read_research"], "card": {"summary": "Risk", "tags": []}, "samples": ["a", "b"]}))
    tree, at = current(app.assets)
    edit(app.assets, Tree(nodes={**tree.nodes, "agent-risk": tree.nodes["agent-risk"].model_copy(update={"mounts": ("plugin-desk-tools",)})}), at, "Attach desk tools")

    draft = plugin_draft(app.assets, "plugin-desk-tools")
    assert draft["version"] == app.assets.active("plugin-desk-tools")["version"] and draft["manifest"]["name"] == "desk-tools"
    assert [(item["name"], item["path"]) for item in draft["skills"]] == [("Rule Comparison Checks", "skills/cost-checks/SKILL.md")]
    assert [(item["name"], item["tools"]) for item in draft["agents"]] == [("reviewer", ["Read", "Grep", "Write", "Bash"])], "a flat agent file is editable"
    assert set(draft["kept"]) == set(files) - {".claude-plugin/plugin.json"}, "including editable files the draft leaves untouched"

    changed = {".claude-plugin/plugin.json": files[".claude-plugin/plugin.json"], "skills/cost-checks/SKILL.md": files["skills/cost-checks/SKILL.md"],
               "agents/reviewer.md": files["agents/reviewer.md"].replace(metadata, "").replace("model: sonnet\n", "").replace("write a short cost review", "write a cost review per run")}
    keep = tuple(path for path in draft["kept"] if path not in changed)
    staged = stage_candidate(app.assets, "build-change", changed, base="plugin-desk-tools", parent_version=draft["version"],
                             component_basis=draft["component_basis"], keep=keep)
    assert staged["impact"] == {"added": [], "changed": [{"id": "agent-desk-tools-reviewer", "name": "reviewer"}], "removed": [], "attached": [{"id": "agent-risk", "name": "Risk Reviewer"}]}
    bundle = app.store.artifact(staged["bundle"])["files"]
    written_agent = base64.b64decode(bundle["agents/reviewer.md"]["data"]).decode()
    assert metadata in written_agent and "model: sonnet\n" in written_agent
    assert base64.b64decode(bundle["agents/review/security.md"]["data"]) == files["agents/review/security.md"].encode()
    dropped = {path: text for path, text in changed.items() if path != "skills/cost-checks/SKILL.md"}
    without = stage_candidate(app.assets, "build-drop", dropped, base="plugin-desk-tools", parent_version=draft["version"],
                              component_basis=draft["component_basis"], keep=keep)
    assert [item["id"] for item in without["impact"]["removed"]] == ["skill-rule-comparison-checks"], "a component left out is removed"


def test_forge_plugin_references_freeze_existing_assets_and_leave_their_ownership_in_place(app, tmp_path):
    from raqs.app import App
    from raqs.contracts import Settings

    assets = app.assets
    install_plugin(assets, "desk-tools.zip", archive(standard_files()))
    skill = import_skill(assets, "commission.md", b"---\nname: Fee Schedule\ndescription: Quote the exact commission schedule\n---\n\nCharge 2.5 bps per side.")
    skill_id = skill["asset_id"]
    agent_id = "agent-desk-tools-reviewer"
    references = {key: assets.active(key)["version"] for key in (skill_id, agent_id)}
    files = {".claude-plugin/plugin.json": json.dumps({"name": "fee-audit", "version": "1.0.0"})}
    tree, org_version = current(assets)
    findings = [{"task": "Review trading costs", "passed": True}]
    staged = stage_candidate(assets, "build-fee-audit", files, references=references)
    assert current(assets)[1] == org_version
    proposal = staged["proposal_id"]
    assert staged["references"][agent_id]["playbook"]
    assert staged["references"][agent_id]["mounts"]
    baseline = assets.trial([], {})
    actual = edit_skill(assets, skill_id, "Fee Schedule", "Quote the exact commission schedule", "Charge 3 bps per side.", references[skill_id])
    preview = assets.trial([proposal], {})
    assert "2.5 bps" in assets.resolve_trial(staged["components"][skill_id], preview)["asset"]["content"]["instructions"]
    pair = assets.trial([proposal], {}, baseline=baseline)
    assert assets.resolve_trial(skill_id, pair)["version"] == references[skill_id]
    with pytest.raises(Refusal, match="trial_baseline"):
        assets.trial([proposal], {}, baseline=assets.trial([], {}))
    with pytest.raises(Refusal, match="changed; select its current version"):
        publish_candidate(assets, proposal, "forge judge", findings)
    references[skill_id] = actual["version"]
    fresh = stage_candidate(assets, "build-fee-audit", files, references=references)
    published = publish_candidate(assets, fresh["proposal_id"], "forge judge", findings)
    assert published["components"] == references
    assert publish_candidate(assets, fresh["proposal_id"], "forge judge", findings) == published
    assert current(assets)[0] == tree
    inspected = inspect_plugin(assets, "plugin-fee-audit")
    assert {item["id"]: item["ownership"] for item in inspected["components"]} == dict.fromkeys(references, "referenced")
    base = plugin_draft(assets, published["plugin"])
    assert base["references"] == references

    portable = export_current_plugin(assets, published["plugin"])
    assert portable["references"] == references
    assert portable["external_dependencies"][agent_id]["skills"] == staged["references"][agent_id]["mounts"]
    external = App(tmp_path / "portable-plugin", Settings())
    imported = install_plugin(external.assets, portable["filename"], base64.b64decode(portable["data"]))
    [imported_skill] = imported["skills"]
    [imported_agent] = imported["agents"]
    assert external.assets.active(imported_skill["id"])["asset"] == assets.active(skill_id)["asset"]
    assert external.assets.active(imported_agent["id"])["asset"] == assets.active(agent_id)["asset"]
    assert external.assets._playbook_text(imported_agent["id"]) == assets._playbook_text(agent_id)
    assert assets.active(published["plugin"])["version"] == published["version"]

    revised_practice = "Verify each fee against its original execution receipt."
    assets.write_playbook(agent_id, imported_agent["name"], revised_practice, "Independent Playbook edit")
    assert assets.active(agent_id)["version"] == references[agent_id]
    assert current(assets)[1] == org_version
    with pytest.raises(Refusal, match="changed after the export"):
        publish_current_plugin(assets, published["plugin"], "1.0.1", portable["basis"])
    revised = export_current_plugin(assets, published["plugin"])
    assert revised["basis"] != portable["basis"] and revised["data"] != portable["data"]

    changed = {".claude-plugin/plugin.json": json.dumps({"name": "fee-audit", "version": "1.1.0"})}
    with pytest.raises(Refusal, match="An active component changed since this build started"):
        stage_candidate(assets, "build-stale-fee-audit", changed, base=published["plugin"], parent_version=base["version"],
                        component_basis=base["component_basis"], references=references)
    assert assets.active(published["plugin"])["version"] == base["version"]

    draft = plugin_draft(assets, published["plugin"])
    assert draft["version"] == base["version"] and draft["references"] == base["references"]
    assert draft["component_basis"] != base["component_basis"]
    refreshed = stage_candidate(assets, "build-fresh-fee-audit", changed, base=published["plugin"], parent_version=draft["version"],
                                component_basis=draft["component_basis"], references=references)
    assert refreshed["references"][agent_id]["playbook"] == revised_practice
    trial = assets.trial([refreshed["proposal_id"]], {})
    assert assets.resolve_trial(f"playbook-{agent_id}", trial)["asset"]["content"]["instructions"] == revised_practice
    updated = stage_candidate(assets, "build-update-fee-audit", changed, base=published["plugin"], parent_version=published["version"],
                              component_basis=draft["component_basis"], references={skill_id: references[skill_id]})
    assert [item["id"] for item in updated["impact"]["removed"]] == [agent_id]
    publish_candidate(assets, updated["proposal_id"], "forge judge", findings)
    assets.rollback(published["plugin"], published["version"], "Restore both references")
    assert uninstall_plugin(assets, published["plugin"])["kept"] == sorted(references)
    assert current(assets)[0] == tree
    assert {key: assets.active(key)["version"] for key in references} == references

    edit(assets, Tree(nodes={**tree.nodes, ROOT: tree.nodes[ROOT].model_copy(update={"excluded": (skill_id,)})}), current(assets)[1], "Keep the policy within its original readers")
    with pytest.raises(Refusal, match="excluded from workspace-wide sharing"):
        stage_candidate(assets, "build-private-policy", files, references={skill_id: references[skill_id]})


def test_plugin_cannot_convert_its_owned_skill_to_a_reference(app):
    assets = app.assets
    manifest = ".claude-plugin/plugin.json"
    initial = {manifest: json.dumps({"name": "fee-audit", "version": "1.0.0"}), "skills/checks/SKILL.md": SKILL}
    install_plugin(assets, "fee-audit.zip", archive(initial))
    plugin_id = "plugin-fee-audit"
    skill_id = "skill-rule-comparison-checks"
    plugin = assets.active(plugin_id)
    skill = assets.active(skill_id)
    organization = current(assets)
    changed = {manifest: json.dumps({"name": "fee-audit", "version": "1.1.0"})}
    with pytest.raises(Refusal, match="requires a separate ownership transfer"):
        stage_candidate(assets, "transfer-fee-audit", changed, base=plugin_id, parent_version=plugin["version"],
                        component_basis=plugin_draft(assets, plugin_id)["component_basis"], references={skill_id: skill["version"]})
    assert assets.active(plugin_id) == plugin and assets.active(skill_id) == skill
    assert current(assets) == organization


def test_uninstall_preserves_the_manager_of_a_referenced_agent(app):
    assets = app.assets
    external_files = standard_files("external-desk")
    install_plugin(assets, "external-desk.zip", archive(external_files))
    child = "agent-external-desk-reviewer"
    parent = "agent-fee-audit-lead"
    files = {".claude-plugin/plugin.json": json.dumps({"name": "fee-audit", "version": "1.0.0"}),
             "agents/lead.md": "---\nname: lead\ndescription: Oversees fee audits\n---\n\nReview fees with your team."}
    staged = stage_candidate(assets, "build-audit-lead", files, references={child: assets.active(child)["version"]})
    receipt = publish_candidate(assets, staged["proposal_id"], "forge judge", [{"task": "Review trading costs", "passed": True}])
    tree, version = current(assets)
    edit(assets, Tree(nodes={**tree.nodes, child: tree.nodes[child].model_copy(update={"parent": parent})}), version, "Assign the reviewer to the audit lead")
    definitions = {key: assets.active(key) for key in (parent, child, f"playbook-{parent}", f"playbook-{child}")}

    assert uninstall_plugin(assets, receipt["plugin"])["kept"] == sorted([child, parent])
    assert current(assets)[0].nodes[child].parent == parent
    assert {key: assets.active(key) for key in definitions} == definitions


def test_plugin_rollback_refuses_a_retired_reference_without_changing_active_package(app):
    assets = app.assets
    skill = import_skill(assets, "rule.md", SKILL.encode())
    plugin_id = "plugin-fee-audit"
    manifest = ".claude-plugin/plugin.json"
    findings = [{"task": "Review trading costs", "passed": True}]
    initial = {manifest: json.dumps({"name": "fee-audit", "version": "1.0.0"})}
    staged = stage_candidate(assets, "build-with-reference", initial, references={skill["asset_id"]: assets.active(skill["asset_id"])["version"]})
    old = publish_candidate(assets, staged["proposal_id"], "forge judge", findings)
    changed = {manifest: json.dumps({"name": "fee-audit", "version": "1.1.0"})}
    staged = stage_candidate(assets, "build-without-reference", changed, base=plugin_id, parent_version=old["version"],
                             component_basis=plugin_draft(assets, plugin_id)["component_basis"])
    active = publish_candidate(assets, staged["proposal_id"], "forge judge", findings)
    assets.retire(skill["asset_id"], "Withdraw this policy")
    organization = current(assets)
    with pytest.raises(Refusal, match="is not active; restore it"):
        assets.rollback(plugin_id, old["version"], "Attempt to restore the old package")
    assert assets.active(plugin_id)["version"] == active["version"]
    assert current(assets) == organization


def test_legacy_plugin_helpers_migrate_idempotently_to_first_class_agents_and_build_proposals_supersede(app):
    """Legacy `kind='helper'` rows in existing workspaces migrate idempotently into first-class Agents + Playbooks +
    Organization nodes, and distilled `propose_build` candidates support `placement` and `supersedes`."""
    import time

    from raqs.contracts import canonical, digest
    from raqs.packages import migrate_plugin_agents

    install_plugin(app.assets, "desk-tools.zip", archive({"skills/cost-checks/SKILL.md": standard_files()["skills/cost-checks/SKILL.md"], ".claude-plugin/plugin.json": json.dumps({"name": "desk-tools", "version": "1.0.0"})}))
    legacy = {
        "kind": "helper",
        "name": "desk-tools:legacy-checker",
        "scope": "Checks legacy cost tables",
        "content": {"instructions": "Verify every legacy cost column.", "capabilities": ["read_files", "read_research"], "package": "plugin-desk-tools", "path": "agents/legacy-checker.md", "tools": ["Read"]},
    }
    legacy_ver = digest(legacy)
    plugin_row = app.assets.active("plugin-desk-tools")
    pbody = dict(plugin_row["asset"])
    old = {key: value for key, value in pbody["content"].items() if key not in {"upstream_components", "resolved_components", "kept_local"}}
    old["components"] = {**pbody["content"]["resolved_components"], "helper-desk-tools-legacy-checker": legacy_ver}
    pbody["content"] = {**old, "helpers": ["helper-desk-tools-legacy-checker"]}
    pver = digest(pbody)
    with app.store.transaction():
        app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("helper-desk-tools-legacy-checker", legacy_ver, canonical(legacy), None, 1, time.time()))
        app.store.db.execute("UPDATE assets SET active=0 WHERE id='plugin-desk-tools'")
        app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("plugin-desk-tools", pver, canonical(pbody), plugin_row["version"], 1, time.time()))
    migrated = migrate_plugin_agents(app.assets)
    assert migrated == ["agent-desk-tools-legacy-checker"]
    assert app.assets.history("helper-desk-tools-legacy-checker")["active"] is None
    assert app.assets.active("agent-desk-tools-legacy-checker")["asset"]["content"]["package"] == "plugin-desk-tools"
    assert app.assets.active("playbook-agent-desk-tools-legacy-checker")["asset"]["content"]["instructions"] == "Verify every legacy cost column."
    after = app.assets.active("plugin-desk-tools")
    content = after["asset"]["content"]
    agent = "agent-desk-tools-legacy-checker"
    playbook = "playbook-" + agent
    assert current(app.assets)[0].nodes[agent].mounts == tuple(content["skills"])
    assert content["baseline"][agent] is None and content["baseline"][playbook] is None
    assert migrate_plugin_agents(app.assets) == [], "running migration again is a no-op"

    # Simulate the original migration's saved version, with the exact old package version as its parent.
    broken = {**after["asset"], "content": {**content, "baseline": {key: base for key, base in content["baseline"].items() if key not in {agent, playbook}}}}
    with app.store.transaction():
        app.store.db.execute("UPDATE assets SET active=0 WHERE id=?", ("plugin-desk-tools",))
        app.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", ("plugin-desk-tools", digest(broken), canonical(broken), pver, 1, time.time()))
    upgraded = install_plugin(app.assets, "desk-tools.zip", archive({"skills/cost-checks/SKILL.md": standard_files()["skills/cost-checks/SKILL.md"], ".claude-plugin/plugin.json": json.dumps({"name": "desk-tools", "version": "2.0.0"})}))
    assert upgraded["version"] == "2.0.0"
    assert app.assets.history(agent)["active"] is None and app.assets.history(playbook)["active"] is None

    skill_v1 = AssetContent(kind="skill", name="Audit Checklist", scope="Checks table footnotes", content={"instructions": "Check footnote 1."})
    first = app.assets.propose_build(
        "build-distill-1", "skill-audit-checklist", skill_v1,
        {"distilled": True, "conversation": "42", "title": "Footnote check"}, "Distilled from conversation",
        parent_version=None, placement={"nodes": [ROOT], "reason": "Used in general research"},
    )
    shown_first = next(item for item in app.assets.proposals("draft") if item["id"] == first["proposal_id"])
    assert shown_first["placement"] == {"nodes": [ROOT], "reason": "Used in general research"}
    assert shown_first["learned_from"] == [{"conversation": "42", "title": "Footnote check"}]
    skill_v2 = AssetContent(kind="skill", name="Audit Checklist", scope="Checks table footnotes", content={"instructions": "Check footnotes 1 and 2."})
    second = app.assets.propose_build(
        "build-distill-1", "skill-audit-checklist", skill_v2,
        {"distilled": True, "conversation": "42", "title": "Footnote check"}, "Repaired after sandbox smoke",
        parent_version=None, placement={"nodes": [ROOT], "reason": "Used in general research"}, supersedes=first["proposal_id"],
    )
    assert app.assets.proposal(first["proposal_id"])["state"] == "superseded"
    assert app.assets.proposal(second["proposal_id"])["state"] == "draft"
