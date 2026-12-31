"""Local skill files and plugins: what the user imports or exports by hand.

A skill is a `SKILL.md` (front matter: name, description, optional kind) with optional reference files beside it, as
one `.md` or a `.zip`. A plugin is a `.zip` with `plugin.json` naming the skills, agent definitions, custom methods,
connector and skill mounts and example questions it brings. A custom method is checked by the engine at installation, as
a study's is, and then serves every study (platform design §53, §27.4). Importing and installing are the user's own acts (product decision 1): they
apply at once without review, and the history names the file or the plugin each version came from. A plugin
remembers what it brought, so uninstalling retires only what it introduced and nothing else still uses."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import time
import zipfile

from raqs.assets import SKILL_KINDS, check_content, playbook_id
from raqs.contracts import AGENT_CAPABILITIES, AssetContent, Refusal, canonical, digest
from raqs.organization import (
    CONNECTORS,
    MCP_PREFIX,
    ROOT,
    Role,
    current,
    in_structure,
    mount,
    node_view,
    set_role,
    unmount_connectors,
)
from raqs.organization import edit as edit_organization

MAX_BYTES = 5_000_000


def _slug(name: str) -> str:
    """A name as file and identity text: its lower-case ASCII words, with a short digest of the whole name when it is
    written partly or wholly in another script, so a name in any language works and two names that differ only there
    stay apart."""
    words = " ".join(name.split())
    slug = re.sub(r"[^a-z0-9]+", "-", words.lower()).strip("-")[:48]
    if words.isascii():
        if not slug:
            raise Refusal("package_name", "A skill or plugin needs a name made of letters or digits")
        return slug
    tag = hashlib.sha256(words.lower().encode()).hexdigest()[:8]
    return f"{slug[:39]}-{tag}" if slug else tag


def _front_matter(text: str) -> tuple[dict, str]:
    """`---` delimited `key: value` lines, then the body."""
    match = re.match(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", text, re.DOTALL)
    if not match:
        raise Refusal("skill_format", "SKILL.md starts with front matter: ---, name: …, description: …, ---")
    fields = {}
    for line in match.group(1).splitlines():
        key, separator, value = line.partition(":")
        if separator and key.strip():
            fields[key.strip().lower()] = value.strip().strip('"').strip("'")
    return fields, match.group(2).strip()


def _unpack(filename: str, data: bytes) -> dict[str, tuple[bytes, int]]:
    """Archive material, including binary files and executable bits, under normalized relative paths."""
    if len(data) > MAX_BYTES:
        raise Refusal("package_size", "Packages are at most 5 MB")
    if filename.lower().endswith(".md"):
        return {"SKILL.md": (data, 0o444)}
    if not filename.lower().endswith(".zip"):
        raise Refusal("package_format", "Import a .md skill or a .zip skill or plugin")
    found = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if sum(info.file_size for info in archive.infolist()) > MAX_BYTES:
            raise Refusal("package_size", "Expanded package material is at most 5 MB")
        for info in archive.infolist():
            if info.is_dir() or info.filename.startswith("__MACOSX/"):
                continue
            from pathlib import PurePosixPath

            path = PurePosixPath(info.filename)
            if path.is_absolute() or ".." in path.parts or str(path) != info.filename or "\\" in info.filename or info.filename in found or (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise Refusal("package_path", "Package files need unique relative paths without traversal or symbolic links")
            found[info.filename] = (archive.read(info), 0o555 if (info.external_attr >> 16) & 0o111 else 0o444)
    # A zip of one folder reads as if the folder were its root, unless that folder is part of the standard plugin layout
    # (§209): a package of only agents/ or skills/ is already at its root.
    roots = {path.split("/")[0] for path in found if "/" in path}
    if len(roots) == 1 and not any("/" not in path for path in found) and not roots & {".claude-plugin", "skills", "agents"}:
        prefix = roots.pop() + "/"
        found = {path[len(prefix):]: text for path, text in found.items()}
    return found


def _texts(material):
    found = {}
    for path, (raw, _) in material.items():
        try:
            found[path] = raw.decode("utf-8")
        except UnicodeDecodeError:
            continue  # Text definitions are parsed separately; the plugin bundle retains all material.
    return found


def _files(filename: str, data: bytes) -> dict[str, str]:
    return _texts(_unpack(filename, data))


def skill_asset(files: dict[str, str], base: str = "") -> AssetContent:
    """The asset a skill folder describes: `base` is the folder inside a plugin, empty for a skill package."""
    entry = f"{base}SKILL.md" if base else "SKILL.md"
    if entry not in files:
        raise Refusal("skill_format", f"No {entry} in the package")
    # Front matter is optional in the standard skill format (§209): without it every field falls back.
    fields, body = _front_matter(files[entry]) if files[entry].lstrip().startswith("---") else ({}, files[entry].strip())
    # As the standard skill format has it: the folder names an unnamed skill, and the body's first line describes an
    # undescribed one (§209).
    name = fields.get("name") or (base.rstrip("/").rsplit("/", 1)[-1] if base else "")
    description = fields.get("description") or next((line.strip().lstrip("#").strip() for line in body.splitlines() if line.strip()), "")
    if not name or not description or not body:
        raise Refusal("skill_format", "SKILL.md needs a name, a description of when to use it, and the method as its body")
    references, scripts = [], []
    for path, text in sorted(files.items()):
        if not path.startswith(base) or path == entry:
            continue
        inner = path[len(base):]
        # Scripts are the Python files under scripts/; every other text file is a reference.
        if inner.startswith("scripts/") and inner.endswith(".py"):
            scripts.append({"path": inner[len("scripts/"):], "text": text})
        elif inner.endswith((".md", ".txt", ".csv", ".json", ".py", ".yaml", ".yml")):
            references.append({"path": inner[len("references/"):] if inner.startswith("references/") else inner, "text": text})
    content = {"instructions": body, **({"references": references} if references else {}), **({"scripts": scripts} if scripts else {})}
    return AssetContent(kind="skill", name=name, scope=description, content=content)


def _active_version(assets, asset_id: str) -> str | None:
    try:
        return assets.active(asset_id)["version"]
    except Refusal as error:
        if error.code != "asset_missing":
            raise
        return None


def _adopt(assets, asset: AssetContent, reason: str) -> str:
    """A new identity, or the next version of the same-named skill: the user's own act."""
    asset_id = _skill_id(assets, asset.name)
    assets.edit_by_user(asset_id, asset, _active_version(assets, asset_id), reason, source="import", replace_package=True)
    return asset_id


def _in_use(assets, name: str) -> str | None:
    """The skill in use under this name, whatever its identity (a learned skill's is not made from its name)."""
    wanted = " ".join(name.split()).lower()
    return next((item["id"] for item in assets.list() if item["kind"] in SKILL_KINDS and " ".join(item["name"].split()).lower() == wanted), None)


def _skill_id(assets, name: str) -> str:
    """The identity of a skill by its name: the skill in use of that name; else an earlier skill whose identity was
    made from the name, of any earlier kind; else a new one."""
    if found := _in_use(assets, name):
        return found
    slug = _slug(name)
    for prefix in ("skill", "method"):
        try:
            if assets.history(f"{prefix}-{slug}"):
                return f"{prefix}-{slug}"
        except Refusal:
            continue
    return f"skill-{slug}"


def import_skill(assets, filename: str, data: bytes, mount_on: str | None = None) -> dict:
    """Import a skill; mount it on one agent, or leave it to the Research Assistant's every-skill mount."""
    asset = skill_asset(_files(filename, data))
    with assets.store.transaction():
        fresh = _active_version(assets, _skill_id(assets, asset.name)) is None
        asset_id = _adopt(assets, asset, f"Imported {asset.name} from {filename}")
        if mount_on:
            mount(assets, {mount_on: [asset_id]}, {}, f"Mounted {asset.name} on {mount_on}", scope=frozenset([asset_id]) if fresh else frozenset())
    return {"asset_id": asset_id, "name": asset.name, "kind": asset.kind}


def edit_skill(assets, asset_id: str, name: str, description: str, instructions: str, version: str) -> dict:
    """The user's own edit of a skill in use: its name, when to use it and its SKILL.md, as the next version of the
    same skill; its reference files and scripts stay. `version` is the one the edit was made from."""
    item = assets.active(asset_id)
    if item["asset"]["kind"] not in SKILL_KINDS:
        raise Refusal("package_kind", "Only skills are edited here")
    name, description, instructions = " ".join(name.split()), description.strip(), instructions.strip()
    if not name or not description or not instructions:
        raise Refusal("skill_format", "A skill needs a name, a description of when to use it, and the method")
    if _in_use(assets, name) not in (None, asset_id):
        raise Refusal("skill_name", f"Another skill is already called {name}")
    body = AssetContent(kind="skill", name=name, scope=description, content={"instructions": instructions})
    edited = assets.edit_by_user(asset_id, body, version, "Edited by the user")
    return {"asset_id": asset_id, "name": name, "kind": "skill", "version": edited["version"]}


def export_skill(assets, asset_id: str) -> dict:
    """A skill as `SKILL.md`, zipped with its reference files when it has any."""
    item = assets.active(asset_id)
    asset = item["asset"]
    if asset["kind"] not in SKILL_KINDS:
        raise Refusal("package_kind", "Only skills export as skill packages")
    text = f"---\nname: {asset['name']}\ndescription: {asset['scope']}\n---\n\n{asset['content']['instructions']}\n"
    references = asset["content"].get("references") or []
    scripts = asset["content"].get("scripts") or []
    slug = _slug(asset["name"])
    if not references and not scripts:
        return {"filename": f"{slug}.md", "mime": "text/markdown", "data": base64.b64encode(text.encode()).decode()}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(f"{slug}/SKILL.md", text)
        for reference in references:
            archive.writestr(f"{slug}/references/{reference['path']}", reference["text"])
        for script in scripts:
            archive.writestr(f"{slug}/scripts/{script['path']}", script["text"])
    return {"filename": f"{slug}.zip", "mime": "application/zip", "data": base64.b64encode(buffer.getvalue()).decode()}


def _manifest(files: dict[str, str]) -> dict:
    if "plugin.json" not in files:
        raise Refusal("plugin_format", "A plugin has plugin.json at its root")
    try:
        manifest = json.loads(files["plugin.json"])
    except json.JSONDecodeError as error:
        raise Refusal("plugin_format", f"plugin.json is not valid JSON: {error}") from error
    if not isinstance(manifest, dict) or not str(manifest.get("name", "")).strip():
        raise Refusal("plugin_format", "plugin.json names the plugin")
    return manifest


STANDARD_MANIFEST = ".claude-plugin/plugin.json"
# Claude tools a standard agent file names, as the RAQS capabilities they amount to (§209); others are not run here.
TOOL_CAPABILITIES = {
    **dict.fromkeys(("Read", "Grep", "Glob", "LS"), ("read_files", "read_research")),
    **dict.fromkeys(("Write", "Edit", "MultiEdit", "NotebookEdit"), ("files",)),
    **dict.fromkeys(("WebFetch", "WebSearch"), ("web",)),
    **dict.fromkeys(("Task", "Agent"), ("delegate",)),
    "Research": ("research",),
}
# Standard folders and files RAQS does not run, named in the preview with NOT_RUN's manifest keys.
STANDARD_PARTS = {"commands/": "commands", "hooks/": "hooks", "output-styles/": "outputStyles", "workflows/": "workflows", ".lsp.json": "lspServers", "bin/": "bin", "monitors/": "monitors", "themes/": "themes", "settings.json": "settings"}


def _json(text: str, path: str):
    try:
        return json.loads(text)
    except json.JSONDecodeError as error:
        raise Refusal("plugin_format", f"{path} is not valid JSON: {error}") from error


def _declared(files: dict[str, str], key: str, value) -> list[str]:
    """A manifest path field as package paths: each starts with ./, stays inside the package and exists."""
    values = [value] if isinstance(value, str) else value
    if not isinstance(values, list) or not all(isinstance(item, str) for item in values):
        raise Refusal("plugin_format", f"{key} is a path or a list of paths")
    found = []
    for item in values:
        if not item.startswith("./") and not (key == "skills" and item == "."):
            raise Refusal("plugin_format", f"{key} path {item} starts with ./")
        path = item[2:].rstrip("/") if item.startswith("./") else ""
        if ".." in path.split("/"):
            raise Refusal("plugin_format", f"{key} path escapes plugin directory: {item}")
        if path not in files and not any(name.startswith(f"{path}/" if path else "") for name in files):
            raise Refusal("plugin_format", f"{key} path not found: {item}")
        found.append(path)
    return found


def _standard(files: dict[str, str], filename: str) -> dict | None:
    """A package in the standard plugin layout (§209) as the manifest the plan reads; None for RAQS's own plugin.json.
    Skills are skills/<name>/SKILL.md plus listed folders; agents are agents/**/*.md unless the manifest lists them;
    MCP servers are .mcp.json merged with the manifest's; the manifest itself is optional."""
    if STANDARD_MANIFEST not in files and ("plugin.json" in files or not any(path.startswith(("skills/", "agents/")) or path == ".mcp.json" for path in files)):
        return None
    manifest = _json(files[STANDARD_MANIFEST], STANDARD_MANIFEST) if STANDARD_MANIFEST in files else {}
    if not isinstance(manifest, dict):
        raise Refusal("plugin_format", f"{STANDARD_MANIFEST} is an object")
    name = str(manifest.get("name") or re.sub(r"\.zip$", "", filename.rsplit("/", 1)[-1], flags=re.IGNORECASE)).strip()
    if not name or re.search(r"[\s:@/\\]", name) or any(ord(char) < 32 for char in name):
        raise Refusal("plugin_format", "A plugin's name is kebab-case, without spaces, @, : or path separators")
    folders = {path[: -len("SKILL.md")] for path in files if path.startswith("skills/") and path.count("/") == 2 and path.endswith("/SKILL.md")}
    for declared in _declared(files, "skills", manifest["skills"]) if "skills" in manifest else []:
        base = f"{declared}/" if declared else ""
        folders |= {f"{base}"} if f"{base}SKILL.md" in files else {path[: -len("SKILL.md")] for path in files if path.startswith(base) and path.endswith("/SKILL.md") and path[len(base):].count("/") == 1}
    skills = [f"{folder}SKILL.md" for folder in sorted(folders)] or (["SKILL.md"] if "skills" not in manifest and "SKILL.md" in files else [])
    agents = _declared(files, "agents", manifest["agents"]) if "agents" in manifest else sorted(path for path in files if path.startswith("agents/") and path.endswith(".md"))
    if any(not path.endswith(".md") or path not in files for path in agents):
        raise Refusal("plugin_format", "agents lists agent Markdown files, not folders")
    servers = {}
    declared_servers = _json(files[".mcp.json"], ".mcp.json") if ".mcp.json" in files else {}
    extra = manifest.get("mcpServers")
    for item in [declared_servers, *(extra if isinstance(extra, list) else [] if extra is None else [extra])]:
        if isinstance(item, str):
            if item.endswith((".mcpb", ".dxt")) or item.startswith("https://"):
                raise Refusal("plugin_format", "MCP bundles (.mcpb, .dxt) are not installed here; declare the servers in .mcp.json")
            [path] = _declared(files, "mcpServers", item)
            item = _json(files.get(path, ""), path)
        if not isinstance(item, dict):
            raise Refusal("plugin_format", "mcpServers is an object, a path to one, or a list of them")
        servers.update(item.get("mcpServers", item))
    # ${CLAUDE_PLUGIN_ROOT} is RAQS's plugin root; the other standard variables name places RAQS does not have.
    servers = json.loads(json.dumps(servers).replace("${CLAUDE_PLUGIN_ROOT}", "${plugin_root}"))
    unsupported = sorted(set(re.findall(r"\$\{(CLAUDE_[A-Z_]+)\}", json.dumps(servers))))
    if unsupported:
        raise Refusal("plugin_format", f"MCP settings use {', '.join(unsupported)}, which RAQS does not provide; only CLAUDE_PLUGIN_ROOT and user_config")
    parts = {key for key in NOT_RUN if manifest.get(key)} | {key for folder, key in STANDARD_PARTS.items() if folder in files or any(path.startswith(folder) for path in files if folder.endswith("/"))}
    return {
        "name": name,
        **{key: manifest[key] for key in ("version", "description") if key in manifest},
        "skills": skills,
        "markdown_agents": agents,
        "mcpServers": servers,
        "userConfig": manifest.get("userConfig") or {},
        "not_run": [{"part": key, "why": NOT_RUN.get(key, f"{key} are not part of RAQS")} for key in sorted(parts)],
    }


def _agent_file(text: str) -> tuple[dict, str]:
    """An agent file's front matter and body. A file without parseable front matter still loads, every field unset;
    a field may be a YAML list (tools)."""
    match = re.match(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", text, re.DOTALL)
    if not match:
        return {}, text.strip()
    fields, key = {}, None
    for line in match.group(1).splitlines():
        item = re.match(r"\s+-\s*(.+)$", line)
        if item and key is not None:
            fields[key] = [*(fields[key] if isinstance(fields[key], list) else []), item.group(1).strip().strip("'\"")]
            continue
        name, separator, value = line.partition(":")
        if separator and name.strip() and not line[:1].isspace():
            key = name.strip().lower()
            fields[key] = value.strip().strip('"').strip("'")
    return fields, match.group(2).strip()


def _with_existing_front_matter(previous: bytes, authored: bytes) -> bytes:
    """An authored component edits declared fields and its body, retaining other package metadata."""
    header = re.compile(rb"\A---[^\S\r\n]*\r?\n(.*?)\r?\n---[^\S\r\n]*\r?\n", re.DOTALL)
    before, after = header.match(previous), header.match(authored)
    if not before or not after:
        return authored
    # A field includes any indented continuation lines. Keep each unedited field in its original form.
    field = re.compile(rb"^([\w.-]+):[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*", re.MULTILINE)
    updated = {match[1].lower() for match in field.finditer(after[1])}
    untouched = field.sub(lambda match: b"" if match[1].lower() in updated else match[0], before[1]).strip(b"\r\n")
    if not untouched:
        return authored
    return authored[:after.start(1)] + untouched + b"\n" + authored[after.start(1):]


def _markdown_agent(plugin: str, path: str, text: str, used_names: dict[str, str]) -> dict:
    """A standard agent file (`agents/**/*.md`) installed as a first-class roster Agent + Playbook + Role:
    retains its plugin provenance (`package`, `path`, `qualified`), maps declared tools to RAQS capabilities
    (defaulting to full capabilities when omitted), and joins the organization like any other plugin agent."""
    fields, body = _agent_file(text)
    stem = path.removeprefix("agents/").removesuffix(".md")
    short = str(fields.get("name") or stem.rsplit("/", 1)[-1]).strip()
    if ":" in short:
        raise Refusal("plugin_format", f"{path}: an agent's name cannot contain ':', which qualifies it by its plugin")
    segments = [*stem.split("/")[:-1], short]
    description = str(fields.get("description") or "").strip()
    if not description or not body:
        raise Refusal("plugin_format", f"{path} says when to use the agent (description) and gives its instructions as the body")
    tools = fields.get("tools")
    named = [item.strip() for item in (tools if isinstance(tools, list) else str(tools).split(","))] if tools else []
    named = [item for item in named if item]
    capabilities = sorted({capability for item in named for capability in TOOL_CAPABILITIES.get(item.split("(")[0], ())}) if named else list(AGENT_CAPABILITIES)
    unsupported = [item for item in named if item.split("(")[0] not in TOOL_CAPABILITIES]
    qualified = ":".join([plugin, *segments])
    asset_id = f"agent-{_slug(plugin)}-{_slug('-'.join(segments))}"
    base_name = "/".join(segments) if len(segments) > 1 else short
    display_name = base_name if used_names.get(base_name.lower()) in (None, asset_id) else f"{base_name} ({plugin})"
    used_names[display_name.lower()] = asset_id
    content = {
        "capabilities": capabilities,
        "card": {"summary": description[:300], "tags": [plugin]},
        "samples": [],
        "package": f"plugin-{_slug(plugin)}",
        "path": path,
        "qualified": qualified,
        **({"tools": named} if named else {}),
        **({"not_run_tools": unsupported} if unsupported else {}),
    }
    role = {"owns": [description[:300]], "notOwns": ["Work outside this specialist scope"]}
    return {
        "asset_id": asset_id,
        "asset": AssetContent(kind="agent", name=display_name, scope=description[:300], content=content),
        "playbook": body,
        "role": role,
        "path": path,
    }


def _plan(assets, material: dict[str, tuple[bytes, int]], filename: str = "") -> dict:
    """What a plugin would install and where it would mount, without changing anything."""
    from raqs.plugin_versions import head, resolved_components

    files = _texts(material)
    native = _manifest(files) if "plugin.json" in files and STANDARD_MANIFEST not in files else None
    if "plugin.json" in files and STANDARD_MANIFEST in files:
        # A portable RAQS export can retain the other format's original manifest as material.
        try:
            manifest_file = json.loads(files["plugin.json"])
        except json.JSONDecodeError:
            manifest_file = None
        if isinstance(manifest_file, dict) and manifest_file.get("format") == "raqs":
            native = _manifest(files)
    standard = None if native else _standard(files, filename)
    manifest = standard or native or _manifest(files)
    skills = []
    for folder in manifest.get("skills", []):
        base = folder.rstrip("/") + "/" if not folder.endswith("SKILL.md") else folder[: -len("SKILL.md")]
        asset = skill_asset(files, base)
        check_content(asset)
        skills.append({"asset_id": _skill_id(assets, asset.name), "asset": asset, "base": base})
    agents = []
    # An agent already in the workspace under the same name is the same agent, whatever its identity (the built-in
    # Strategy Researcher's is fixed): the plugin brings a version of it, never a second agent the user cannot tell apart.
    named = {item["name"].strip().lower(): item["id"] for item in assets.list() if item["kind"] == "agent"}
    used_names = dict(named)
    for path in manifest.get("markdown_agents", []):
        agent_item = _markdown_agent(manifest["name"], path, files[path], used_names)
        check_content(agent_item["asset"])
        check_content(AssetContent(kind="playbook", name=agent_item["asset"].name, scope=f"Working instructions of {agent_item['asset'].name}", content={"instructions": agent_item["playbook"]}))
        agents.append(agent_item)
    for path in manifest.get("agents", []):
        if path not in files:
            raise Refusal("plugin_format", f"plugin.json lists {path}, which is not in the plugin")
        definition = json.loads(files[path])
        name = str(definition.get("name", "")).strip()
        card = definition.get("card") or {}
        # Plugins exported before definitions stopped listing skills carry an empty list; the skills a plugin brings
        # are mounted from its manifest.
        # A plugin's agent carries its working instructions and its role with it; installed, they are its Playbook and
        # its node's role.
        content = {key: value for key, value in definition.items() if key not in ("name", "assets", "instructions", "role")}
        asset = AssetContent(kind="agent", name=name, scope=str(card.get("summary") or name), content=content)
        check_content(asset)
        playbook = str(definition.get("instructions") or "")
        if playbook.strip():
            check_content(AssetContent(kind="playbook", name=name, scope=f"Working instructions of {name}", content={"instructions": playbook}))
        try:
            role = Role.model_validate(definition.get("role")).model_dump(mode="json")
        except ValueError as error:
            raise Refusal("plugin_format", f"{path} says what the agent owns and leaves to others in role {{owns, notOwns}}") from error
        # Else the same identity the agent studio gives a built agent of this name.
        agents.append({"asset_id": named.get(name.lower()) or "agent-" + hashlib.sha256(name.lower().encode()).hexdigest()[:10], "asset": asset, "playbook": playbook, "role": role, "path": path})
    methods = []
    for item in manifest.get("methods", []):
        from raqs.custom_methods import LAYERS

        path, layer, description = item.get("path"), item.get("layer"), str(item.get("description") or "").strip()
        if path not in files:
            raise Refusal("plugin_format", f"plugin.json lists the method {path}, which is not in the plugin")
        if layer not in LAYERS or not description:
            raise Refusal("plugin_format", f"A method says its layer (one of {', '.join(LAYERS)}) and what it does and when it applies (description)")
        name = str(item.get("name") or path.rsplit("/", 1)[-1].removesuffix(".py")).strip()
        methods.append({"asset_id": f"custom-method-{_slug(name)}", "name": name, "layer": layer, "code": files[path], "description": description, "parameters": item.get("parameters") or {}, "path": path})
    plugin_slug = _slug(manifest["name"])
    user_config, servers = _user_config(manifest), []
    for server, spec in (manifest.get("mcpServers") or {}).items():
        servers.append(_server(plugin_slug, manifest["name"], server, spec, user_config))
    by_name = {item["asset"].name: item["asset_id"] for item in (*skills, *agents)}
    active = {item["id"] for item in assets.list()}
    mounts, connectors = {}, {}
    adopted_skills = {item["id"] for item in assets.list() if item["kind"] in SKILL_KINDS}
    brought_skills = {item["asset_id"] for item in skills}
    for agent_name, skill_names in (manifest.get("mounts") or {}).items():
        node = ROOT if agent_name == "Research Assistant" else by_name.get(agent_name)
        if node is None:
            raise Refusal("plugin_format", f"mounts names {agent_name}, which the plugin does not bring")
        mounts[node] = [by_name.get(skill) or skill for skill in skill_names]
        # Everything is checked before anything is written: a mount names a skill the plugin brings or one in use.
        unknown = [skill for skill, ref in zip(skill_names, mounts[node]) if ref not in brought_skills | adopted_skills]
        if unknown:
            raise Refusal("plugin_format", f"mounts names {', '.join(unknown)}, which is neither in the plugin nor in use")
    by_server = {server["server"]: server["id"] for server in servers}
    # A standard package's servers and skills serve the Research Assistant and any bundled agents of the plugin.
    if standard and servers:
        connectors[ROOT] = [server["id"] for server in servers]
        for agent_item in agents:
            connectors[agent_item["asset_id"]] = [server["id"] for server in servers]
    if standard and skills:
        mounts[ROOT] = [item["asset_id"] for item in skills]
        for agent_item in agents:
            mounts[agent_item["asset_id"]] = [item["asset_id"] for item in skills]
    for agent_name, keys in (manifest.get("connectors") or {}).items():
        node = ROOT if agent_name == "Research Assistant" else by_name.get(agent_name)
        if node is None or any(key not in CONNECTORS and key not in by_server for key in keys):
            raise Refusal("plugin_format", f"connectors for {agent_name} must name built-in connectors ({', '.join(CONNECTORS)}) or the plugin's MCP servers ({', '.join(by_server) or 'none'})")
        connectors[node] = [by_server.get(key, key) for key in keys]
    identity = f"plugin-{_slug(manifest['name'])}"
    component_ids = {item["asset_id"] for item in (*skills, *agents, *methods)} | {playbook_id(item["asset_id"]) for item in agents if item["playbook"].strip()}
    previous = assets.active(identity)["asset"]["content"] if head(assets, identity) else {}
    return {
        "id": identity,
        "manifest": {key: manifest.get(key) for key in ("name", "version", "description", "examples")} | ({"format": "standard"} if standard else {}),
        "skills": skills,
        "agents": agents,
        "methods": methods,
        "mcp": servers,
        "user_config": user_config,
        "not_installed": standard["not_run"] + [{"part": f"{item['asset'].content.get('qualified', item['asset'].name)} tools", "why": f"{', '.join(item['asset'].content['not_run_tools'])} are not RAQS tools"} for item in agents if item["asset"].content.get("not_run_tools")] if standard else _not_installed(manifest),
        "files": material,
        "bases": {key: head(assets, key) for key in component_ids | {identity} | resolved_components(previous).keys()},
        "organization_base": current(assets)[1],
        "mounts": mounts,
        "connectors": connectors,
        "replaces": sorted(item["asset_id"] for item in (*skills, *agents, *methods) if item["asset_id"] in active),
    }


# Parts of Claude's plugin format RAQS leaves out (§27.4), said in the preview before the user installs the rest. Hooks
# are never run: a plugin cannot intercept or change engine or measurement calls.
NOT_RUN = {
    "hooks": "hooks are never run here: a plugin cannot intercept or change engine or measurement calls",
    "commands": "slash commands are not part of RAQS",
    "lspServers": "language servers are not part of RAQS",
    "outputStyles": "output styles are not part of RAQS",
}


def _not_installed(manifest: dict) -> list[dict]:
    return [{"part": key, "why": why} for key, why in NOT_RUN.items() if manifest.get(key)]


PLACEHOLDER = re.compile(r"\$\{([a-z_]+)(?:\.([A-Za-z0-9_]+))?\}")


def _user_config(manifest: dict) -> dict:
    """The settings a plugin asks the user for at installation (credentials among them), kept by Studio, never here."""
    found = {}
    for key, spec in (manifest.get("userConfig") or {}).items():
        if not re.fullmatch(r"[A-Za-z0-9_]{1,40}", key) or not isinstance(spec, dict) or not str(spec.get("description", "")).strip():
            raise Refusal("plugin_format", f"userConfig {key} needs a plain name and a description")
        found[key] = {"description": str(spec["description"]).strip()[:300], "sensitive": bool(spec.get("sensitive", False)), "required": bool(spec.get("required", True))}
    return found


def _server(plugin_slug: str, plugin: str, server: str, spec: dict, user_config: dict) -> dict:
    """One declared local process or remote endpoint, with private user settings resolved only by Studio."""
    if not isinstance(spec, dict):
        raise Refusal("plugin_format", f"The MCP server {server} needs a transport descriptor")
    common = {
        "id": f"{MCP_PREFIX}{plugin_slug}-{_slug(server)}",
        "server": server,
        "name": f"{server} ({plugin})",
        "provides": str(spec.get("description") or f"The tools of the {server} server").strip()[:300],
    }
    transport = spec.get("type", "http" if "url" in spec else "stdio")
    if not isinstance(transport, str):
        raise Refusal("plugin_format", f"The MCP server {server} names its transport as text")
    if transport in {"http", "sse"}:
        import ipaddress
        from urllib.parse import urlsplit

        url, headers = spec.get("url"), spec.get("headers") or {}
        if not isinstance(url, str) or any(ord(char) < 32 for char in url) or PLACEHOLDER.search(url) or any(key in spec for key in ("command", "args", "env")):
            raise Refusal("plugin_format", f"The remote MCP server {server} needs a public endpoint URL, not a local command or a credential placeholder")
        try:
            parsed = urlsplit(url)
            loopback = parsed.hostname == "localhost"
            if parsed.hostname and not loopback:
                try:
                    loopback = ipaddress.ip_address(parsed.hostname).is_loopback
                except ValueError:
                    pass
            valid = parsed.hostname and parsed.port != 0 and parsed.username is None and parsed.password is None and not parsed.fragment and (parsed.scheme == "https" or parsed.scheme == "http" and loopback)
        except ValueError:
            valid = False
        if not valid:
            raise Refusal("plugin_format", f"The remote MCP server {server} needs HTTPS (HTTP only on loopback), without URL credentials or a fragment")
        if not isinstance(headers, dict) or not all(isinstance(key, str) and isinstance(value, str) for key, value in headers.items()):
            raise Refusal("plugin_format", f"The remote MCP server {server} gives headers as names to strings")
        texts = list(headers.values())
        result = {**common, "type": transport, "url": url, "headers": dict(headers)}
    elif transport == "stdio":
        if not isinstance(spec.get("command"), str) or not spec["command"].strip() or any(key in spec for key in ("url", "headers")):
            raise Refusal("plugin_format", f"The MCP server {server} names the command that runs it")
        args, env = spec.get("args") or [], spec.get("env") or {}
        if not isinstance(args, list) or not all(isinstance(item, str) for item in args) or not isinstance(env, dict) or not all(isinstance(value, str) for value in env.values()):
            raise Refusal("plugin_format", f"The MCP server {server} gives args as strings and env as names to strings")
        texts = [spec["command"], *args, *env.values()]
        result = {**common, "command": spec["command"], "args": list(args), "env": dict(env)}
    else:
        raise Refusal("plugin_format", f"The MCP server {server} uses stdio, http or sse transport")
    for text in texts:
        for kind, key in PLACEHOLDER.findall(text):
            if kind == "user_config" and key not in user_config:
                raise Refusal("plugin_format", f"The MCP server {server} uses ${{user_config.{key}}}, which userConfig does not declare")
            if kind not in ("user_config", "plugin_root") or transport != "stdio" and kind == "plugin_root":
                raise Refusal("plugin_format", f"The MCP server {server} has an unsupported setting placeholder")
    return result


def _shown(plan: dict) -> dict:
    return {
        "id": plan["id"],
        **plan["manifest"],
        "skills": [{"id": item["asset_id"], "name": item["asset"].name, "kind": item["asset"].kind, "scope": item["asset"].scope, "content": item["asset"].content} for item in plan["skills"]],
        "agents": [{"id": item["asset_id"], "name": item["asset"].name, "summary": item["asset"].scope, "content": {**item["asset"].content, "role": item["role"], **({"instructions": item["playbook"]} if item["playbook"] else {})}} for item in plan["agents"]],
        "methods": [{"id": item["asset_id"], "name": item["name"], "layer": item["layer"], "description": item["description"], "parameters": item["parameters"], "code": item["code"], **({"method_id": item["method_id"]} if "method_id" in item else {})} for item in plan.get("methods", [])],
        # What the user authorizes: each server's command as it will run, and the settings it asks for.
        "mcp": [{key: server[key] for key in ("id", "server", "provides", "type", "url", "headers", "command", "args", "env") if key in server} for server in plan.get("mcp", [])],
        "user_config": plan.get("user_config", {}),
        "not_installed": plan.get("not_installed", []),
        "mounts": plan["mounts"],
        "connectors": plan["connectors"],
        "replaces": plan["replaces"],
    }


def _include_references(assets, plan: dict, references: dict[str, str]) -> None:
    """Include exact workspace assets without installing or granting them to an existing node."""
    from raqs.plugin_versions import head, resolved_components

    if not references:
        return
    if head(assets, plan["id"]):
        previous = assets.active(plan["id"])["asset"]["content"]
        transferring = references.keys() & resolved_components(previous).keys()
        if transferring:
            raise Refusal("plugin_conflict", f"{', '.join(sorted(transferring))} belongs to this package; changing it to a reference requires a separate ownership transfer")
    owned = set(plan["bases"])
    tree, _ = current(assets)
    names = {item["asset"].name.casefold() for item in (*plan["skills"], *plan["agents"])}
    included = {}
    for identity, version in sorted(references.items()):
        if identity in owned:
            raise Refusal("plugin_conflict", f"{identity} is also supplied by the package; choose one source")
        record = assets.active(identity)
        body = AssetContent.model_validate(record["asset"])
        if record["version"] != version:
            raise Refusal("plugin_stale", f"{identity} changed; select its current version")
        if body.name.casefold() in names:
            raise Refusal("plugin_conflict", f"{body.name} already names a component; choose distinct components")
        names.add(body.name.casefold())
        item = {"asset_id": identity, "asset": body}
        if body.kind in SKILL_KINDS:
            if identity in tree.nodes[ROOT].excluded:
                raise Refusal("plugin_scope", f"{identity} is excluded from workspace-wide sharing; change its scope before including it")
            item["mounts"] = []
        elif body.kind == "agent" and identity != ROOT and identity in tree.nodes and in_structure(tree, identity):
            view = node_view(assets, identity)
            playbook = assets.active(playbook_id(identity))
            item.update(
                playbook=playbook["asset"]["content"]["instructions"],
                playbook_version=playbook["version"],
                role=view["role"],
                mounts=[card["ref"] for card in view["mounts"]],
                assembly={key: view[key] for key in ("routing", "reports", "connectors", "tools_off")},
            )
            item["assembly"]["connector_versions"] = assets.build_basis(identity)["connector_versions"]
        else:
            raise Refusal("plugin_kind", f"{identity} is not an adopted Skill or a placed Agent")
        included[identity] = item
    plan["included"], plan["references"] = included, references
    included_skills = [key for key, item in included.items() if item["asset"].kind in SKILL_KINDS]
    for agent in plan["agents"]:
        plan["mounts"].setdefault(agent["asset_id"], []).extend(included_skills)


def _reference_projection(plan: dict) -> dict:
    return {key: {field: value for field, value in item.items() if field != "asset"}
            for key, item in plan.get("included", {}).items()}


def preview_plugin(assets, filename: str, data: bytes) -> dict:
    with assets.store.transaction():
        plan = _plan(assets, _unpack(filename, data), filename)
        changes = _upgrade_changes(assets, plan, _release_components(assets, plan))
    return {**_shown(plan), **changes}


def install_plugin(assets, filename: str, data: bytes, *, resolution: dict | None = None) -> dict:
    """Install all components and bindings at once, after the engine checks any custom methods."""
    from raqs.custom_methods import shared
    from raqs.plugin_versions import stage

    with assets.store.transaction():
        plan = _plan(assets, _unpack(filename, data), filename)
    for item in plan["methods"]:
        item["method_id"], _ = shared(assets.store, item["layer"], item["code"], item["description"], item["parameters"], assets.store.root)
    plan["bundle"] = stage(assets, plan["id"], plan["files"])
    with assets.store.transaction():
        return _install_plan(assets, filename, plan, resolution=resolution)


def _evolved_locally(assets, asset_id: str) -> bool:
    from raqs.plugin_versions import head

    now = head(assets, asset_id)
    if now is None:
        return False
    lineage = assets.lineage(asset_id)
    origin = next((item["origin"]["kind"] for item in lineage["versions"] if item["version"] == now), None)
    return origin not in (None, "plugin", "seed")


def _plugin_baseline(assets, identity: str, content: dict) -> dict:
    """Recover bases absent from the first helper migration using its exact component and package versions."""
    from raqs.plugin_versions import resolved_components

    baseline = dict(content.get("baseline", {}))
    components = resolved_components(content)
    missing = set(components) - baseline.keys()
    if not missing:
        return baseline
    previous = assets.active(identity)["parent"]
    if previous:
        legacy = assets.resolve(f"{identity}@{previous}")["asset"]["content"]
        for helper in legacy.get("helpers", []):
            agent = f"agent-{helper.removeprefix('helper-')}"
            for component in (agent, playbook_id(agent)):
                if component in missing:
                    baseline[component] = assets.resolve(f"{component}@{components[component]}")["parent"]
    if missing - baseline.keys():
        raise Refusal("plugin_conflict", "The package's original component versions are unavailable")
    return baseline


def _release_components(assets, plan: dict) -> dict[str, AssetContent]:
    from raqs.custom_methods import method_content

    components = {key: AssetContent.model_validate(body) for key, body in _components(plan).items()}
    for item in plan["methods"]:
        fields = {key: item[key] for key in ("layer", "code", "description", "parameters")}
        method = method_content(**fields)
        artifact = assets.store.artifact_key(method, kind="custom_method", scope="shared")
        components[item["asset_id"]] = AssetContent(
            kind="custom_method", name=item["name"], scope=item["description"], content={**fields, "artifact": artifact},
        )
    return components


def _upgrade_changes(assets, plan: dict, components: dict[str, AssetContent]) -> dict:
    from raqs.plugin_versions import resolved_components, upstream_components

    identity = plan["id"]
    previous = assets.active(identity)["asset"]["content"] if plan["bases"][identity] else {}
    resolved, upstream = resolved_components(previous), upstream_components(previous)
    incoming = {key: digest(body) for key, body in components.items()}
    rows = []
    local_changes = {}
    for key in sorted(resolved.keys() | incoming.keys()):
        released, installed, current_version, next_version = upstream.get(key), resolved.get(key), plan["bases"][key], incoming.get(key)
        known = key in resolved or key in previous.get("baseline", {})
        local = known and current_version != (released if key in resolved else previous["baseline"][key])
        upstream_changed = next_version != released
        rows.append({"id": key, "upstream": released, "resolved": installed, "active": current_version, "incoming": next_version,
                     "upstream_changed": upstream_changed, "local_changed": current_version != installed and key in resolved,
                     "kept_local": key in previous.get("kept_local", {}), "requires_resolution": local and upstream_changed and next_version != current_version})
        if local and current_version != next_version:
            subject = key.removeprefix("playbook-") if key.startswith("playbook-agent-") else key
            if current_version:
                lineage = assets.lineage(key)
                origin = next(item["origin"]["kind"] for item in lineage["versions"] if item["version"] == current_version)
                name = assets.active(subject)["asset"]["name"] if plan["bases"].get(subject) else lineage["name"]
            else:
                origin, name = "retired", components[key].name if key in components else subject
            local_changes[subject] = {"id": subject, "name": name, "changed_by": origin}
    files = {path: (hashlib.sha256(raw).hexdigest(), mode) for path, (raw, mode) in plan["files"].items()}
    basis = digest({"bases": plan["bases"], "organization": plan["organization_base"], "incoming": incoming, "files": files})
    return {"local_changes": list(local_changes.values()), "component_changes": rows, "basis": basis}


def _install_plan(assets, filename: str, plan: dict, source: str = "user", *, resolution: dict | None = None) -> dict:
    from raqs.plugin_versions import (
        bindings,
        check_replacement,
        head,
        owned_agents,
        require_unshared,
        resolved_components,
        restore_component,
    )

    name, identity = plan["manifest"]["name"], plan["id"]
    reason = f"Installed with the plugin {name}"
    if current(assets)[1] != plan["organization_base"]:
        raise Refusal("plugin_conflict", "Organization bindings changed while this package was being checked")
    for component, base in plan["bases"].items():
        if head(assets, component) != base:
            raise Refusal("plugin_conflict", f"{component} changed while this package was being checked")
    previous = assets.active(identity)["asset"]["content"] if plan["bases"][identity] else {}
    resolved = resolved_components(previous)
    same_release = previous.get("bundle") == plan["bundle"] and previous.get("references", {}) == plan.get("references", {})
    if same_release and resolution is None:
        return _shown(plan)

    components = _release_components(assets, plan)
    changes = _upgrade_changes(assets, plan, components)
    rows = {row["id"]: row for row in changes["component_changes"]}
    choices = resolution["choices"] if resolution is not None else {}
    if resolution is not None and resolution["basis"] != changes["basis"]:
        raise Refusal("plugin_stale", "The package or workspace changed after the upgrade preview")
    if choices.keys() - rows.keys() or set(choices.values()) - {"keep_local", "use_release"}:
        raise Refusal("plugin_conflict", "Resolve only components listed in the upgrade preview")
    required = {key for key, row in rows.items() if row["requires_resolution"]}
    if source == "user" and required - choices.keys():
        raise Refusal("plugin_conflict", f"Choose a release or local version for {', '.join(sorted(required - choices.keys()))}")
    # Forge adopts the exact assembly it tested. Direct imports retain compatible local changes.
    keep = {key for key, row in rows.items() if choices.get(key) == "keep_local" or (
        source == "user" and key not in choices and not row["upstream_changed"]
        and (row["local_changed"] or row["kept_local"]) and row["incoming"] != row["active"]
    )}
    for component in keep:
        if rows[component]["active"] is None and component in components:
            raise Refusal("plugin_conflict", f"{component} is retired; choose the release version or restore it first")
        if component.startswith("playbook-") and component not in components:
            owner = component.removeprefix("playbook-")
            if owner not in components and owner not in keep:
                raise Refusal("plugin_conflict", f"Keep {owner} explicitly to retain its Playbook")
    baseline = _plugin_baseline(assets, identity, previous)
    baseline.update({key: plan["bases"][key] for key in components if key not in baseline})
    previous_agents = owned_agents(previous)
    owned = previous_agents | {item["asset_id"] for item in plan["agents"]}
    removed = resolved.keys() - components.keys() - keep
    for component in removed:
        if head(assets, component) != baseline[component]:
            require_unshared(assets, identity, component, previous_agents)
    for component, body in components.items():
        if component not in keep:
            check_replacement(assets, identity, component, body, owned)
    if previous.get("bindings"):
        bindings(assets, identity, previous, reason, preserve=keep - components.keys())
    for component in sorted(removed, key=lambda item: item.startswith("playbook-")):
        restore_component(assets, component, baseline[component], reason)

    held = {}
    for component, body in components.items():
        if component in keep:
            if rows[component]["incoming"] != rows[component]["active"]:
                held[component] = body.model_dump(mode="json")
        else:
            assets.edit_by_user(component, body, plan["bases"][component], reason, source=identity, replace_package=True)
    fresh = frozenset(item["asset_id"] for item in plan["agents"] if plan["bases"][item["asset_id"]] is None)
    new_skills = frozenset(item["asset_id"] for item in plan["skills"] if baseline[item["asset_id"]] is None)
    mount(assets, {}, {}, reason, fresh, source=identity)
    before, before_version = current(assets)
    if before_version is None:
        before_version = edit_organization(assets, before, None, f"Recorded bindings before installing {name}", source=identity)["version"]
    mount(assets, plan["mounts"], plan["connectors"], f"Mounted by the plugin {name}", source=identity, scope=new_skills)
    for item in plan["agents"]:
        set_role(assets, item["asset_id"], Role.model_validate(item["role"]), reason, source=identity)
    record = AssetContent(
        kind="plugin", name=name, scope=str(plan["manifest"].get("description") or name),
        content={"manifest": plan["manifest"],
                 "skills": [item["asset_id"] for item in plan["skills"]] + [key for key, item in plan.get("included", {}).items() if item["asset"].kind in SKILL_KINDS],
                 "agents": [item["asset_id"] for item in plan["agents"]] + [key for key, item in plan.get("included", {}).items() if item["asset"].kind == "agent"],
                 "methods": [item["asset_id"] for item in plan["methods"]], "mcp": plan["mcp"], "user_config": plan["user_config"],
                 "replaced": sorted(key for key in components if baseline[key] is not None),
                 **({"references": plan["references"]} if plan.get("references") else {}),
                 "bundle": plan["bundle"], "upstream_components": {key: rows[key]["incoming"] for key in components},
                 "resolved_components": {key: head(assets, key) for key in components},
                 "kept_local": {key: head(assets, key) for key in sorted(keep)},
                 **({"upstream_material": assets.store.put(held, kind="plugin_release_components")} if held else {}),
                 "baseline": baseline, "bindings": {"before": before_version, "after": current(assets)[1]}},
    )
    assets.edit_by_user(identity, record, _active_version(assets, identity), f"Installed {filename}", source=source)
    return _shown(plan)


def _components(plan: dict) -> dict[str, dict]:
    items = {item["asset_id"]: item["asset"].model_dump(mode="json") for item in (*plan["skills"], *plan["agents"])}
    for item in plan["agents"]:
        if item.get("playbook", "").strip():
            items[playbook_id(item["asset_id"])] = AssetContent(
                kind="playbook",
                name=item["asset"].name,
                scope=f"Working instructions of {item['asset'].name}",
                content={"instructions": item["playbook"]},
            ).model_dump(mode="json")
    return items


def _authored(files: dict[str, str]) -> dict[str, tuple[bytes, int]]:
    """A plugin build's written files as package material, under the same path rules as an archive."""
    from pathlib import PurePosixPath

    material = {}
    for name, text in files.items():
        path = PurePosixPath(name)
        if not name or path.is_absolute() or ".." in path.parts or str(path) != name or "\\" in name or name.startswith("__MACOSX/"):
            raise Refusal("package_path", f"{name!r} is not a relative package path")
        material[name] = (text.encode("utf-8"), 0o444)
    if sum(len(raw) for raw, _ in material.values()) > MAX_BYTES:
        raise Refusal("package_size", "Expanded package material is at most 5 MB")
    return material


def _bundle_material(assets, bundle: str) -> dict[str, tuple[bytes, int]]:
    if not bundle or assets.store.artifact_meta(bundle)["kind"] != "plugin_bundle":
        raise Refusal("plugin_version_unavailable", "This release has no retained package material")
    return {path: (base64.b64decode(item["data"], validate=True), item["mode"])
            for path, item in assets.store.artifact(bundle)["files"].items()}


def _current_material(assets, record: dict) -> tuple[dict, dict]:
    """Project installed components over a retained bundle, replacing only their owned files."""
    from raqs.plugin_versions import upstream_components

    body = record["asset"]["content"]
    material = _bundle_material(assets, body.get("bundle"))
    plan = _plan(assets, material, f"{body['manifest']['name']}.zip")
    upstream = upstream_components(body)
    members = set(upstream) | set(body.get("references", {}))
    versions = {key: assets.active(key)["version"] for key in sorted(members)}
    for key in upstream:
        if versions[key] == upstream[key]:
            continue
        rewrite = _component_files(assets, plan, key, material)
        if rewrite:
            written, gone = rewrite
            material = {path: item for path, item in material.items() if path not in gone} | written
    return material, versions


def _component_basis(assets, content: dict, versions: dict[str, str]) -> str:
    """The working versions of package members, including the assembly of each referenced Agent."""
    agent_refs = set(content.get("references", {})).intersection(content.get("agents", ()))
    return digest({"versions": versions, "reference_bases": {key: assets.build_basis(key) for key in sorted(agent_refs)}})


def plugin_draft(assets, plugin_id: str) -> dict:
    """A change starts from the active components and the retained release's unedited files."""
    with assets.store.transaction():
        record = assets.active(plugin_id)
        if record["asset"]["kind"] != "plugin":
            raise Refusal("plugin_missing", plugin_id)
        content = record["asset"]["content"]
        if content["manifest"].get("format") != "standard":
            raise Refusal("plugin_format", "This plugin is in RAQS's own format and brought formal agents: change its agents with Agent Builder, or import a new version of it")
        material, versions = _current_material(assets, record)
        texts = _texts(material)
        manifest = _json(texts[STANDARD_MANIFEST], STANDARD_MANIFEST) if STANDARD_MANIFEST in texts else {"name": content["manifest"]["name"]}
        if not isinstance(manifest, dict) or "skills" in manifest or "agents" in manifest:
            raise Refusal("plugin_format", "This plugin declares its own component paths: change it by importing a new version of it")
        skills, agents = [], []
        for path in sorted(texts):
            parts = path.split("/")
            if len(parts) == 3 and parts[0] == "skills" and parts[2] == "SKILL.md":
                asset = skill_asset(texts, f"skills/{parts[1]}/")
                skills.append({"name": asset.name, "description": asset.scope, "instructions": asset.content["instructions"], "path": path})
            elif len(parts) == 2 and parts[0] == "agents" and path.endswith(".md"):
                fields, instructions = _agent_file(texts[path])
                short = str(fields.get("name") or parts[1][:-3]).strip()
                tools = fields.get("tools") or []
                agents.append({"name": short, "description": fields.get("description", ""), "tools": tools if isinstance(tools, list) else [item.strip() for item in tools.split(",") if item.strip()], "instructions": instructions, "path": path})
        references = {key: versions[key] for key in content.get("references", {})}
        return {"plugin": plugin_id, "version": record["version"], "component_basis": _component_basis(assets, content, versions), "manifest": manifest, "skills": skills, "agents": agents,
                "references": references, "kept": sorted(set(material) - {STANDARD_MANIFEST})}


_SKILL_TEXT = (".md", ".txt", ".csv", ".json", ".py", ".yaml", ".yml")


def _component_files(assets, plan: dict, asset_id: str, material: dict[str, tuple[bytes, int]]) -> tuple[dict[str, tuple[bytes, int]], set[str]] | None:
    """The package files of one component as it is in force now, and the files it no longer has: a skill's SKILL.md with
    its references and scripts, or a standard plugin agent's file (from its definition and Playbook)."""
    skill = next((item for item in plan["skills"] if item["asset_id"] == asset_id), None)
    if skill is not None:
        current_skill = assets.active(asset_id)["asset"]
        content = current_skill["content"]
        base = skill["base"]
        written = {f"{base}SKILL.md": f"---\nname: {current_skill['name']}\ndescription: {current_skill['scope']}\n---\n\n{content['instructions']}\n"}
        for item in content.get("references", []):
            written[base + item["path"] if base + item["path"] in material else f"{base}references/{item['path']}"] = item["text"]
        for item in content.get("scripts", []):
            written[f"{base}scripts/{item['path']}"] = item["text"]
        gone = {path for path in material if path.startswith(base) and path.endswith(_SKILL_TEXT) and path not in written}
        updated = {path: (text.encode("utf-8"), material[path][1] if path in material else 0o444) for path, text in written.items()}
        entry = f"{base}SKILL.md"
        raw, mode = updated[entry]
        updated[entry] = (_with_existing_front_matter(material[entry][0], raw), mode)
        return updated, gone
    target_agent_id = asset_id.removeprefix("playbook-") if asset_id.startswith("playbook-") else asset_id
    agent_item = next((item for item in plan["agents"] if item["asset_id"] == target_agent_id), None)
    if agent_item is not None:
        path = agent_item["path"]
        current_agent = assets.active(target_agent_id)["asset"]
        pb_text = assets._playbook_text(target_agent_id) or agent_item.get("playbook", "")
        if path.endswith(".json"):
            definition = _json(material[path][0].decode("utf-8"), path)
            role = node_view(assets, target_agent_id)["role"]
            body = {**current_agent["content"], "name": current_agent["name"], "role": role, "instructions": pb_text}
            if "assets" in definition:
                body["assets"] = definition["assets"]
            return {path: (json.dumps(body, ensure_ascii=False, indent=2).encode(), material[path][1])}, set()
        fields, _ = _agent_file(material[path][0].decode("utf-8"))
        short = fields.get("name") or path.rsplit("/", 1)[-1].removesuffix(".md")
        declared_tools = current_agent["content"].get("tools")
        tools = f"tools: {', '.join(declared_tools or [])}\n" if declared_tools or "tools" in fields else ""
        model = f"model: {fields['model']}\n" if fields.get("model") else ""
        raw = f"---\nname: {short}\ndescription: {current_agent['scope']}\n{tools}{model}---\n\n{pb_text}\n".encode("utf-8")
        return {path: (_with_existing_front_matter(material[path][0], raw), material[path][1])}, set()
    method = next((item for item in plan["methods"] if item["asset_id"] == asset_id), None)
    if method is not None:
        path = method["path"]
        body = assets.active(asset_id)["asset"]["content"]
        manifest = _json(material["plugin.json"][0].decode(), "plugin.json")
        for item in manifest["methods"]:
            if item["path"] == path:
                item.update({key: body[key] for key in ("description", "layer", "parameters")})
        return {path: (body["code"].encode(), material[path][1]),
                "plugin.json": (json.dumps(manifest, ensure_ascii=False, indent=2).encode(), material["plugin.json"][1])}, set()
    return None


def _impact(assets, base: str, parent_version: str, components: dict[str, dict]) -> dict:
    """What a change of an installed plugin does (§210.6): each component added, changed or removed against the base
    version, and the members attached to the plugin, who follow it."""
    from raqs.plugin_versions import resolved_components, version_body

    content = version_body(assets, base, parent_version)["content"]
    before = resolved_components(content) | content.get("references", {})
    after = {key: digest(AssetContent.model_validate(value)) for key, value in components.items()}
    names = {item["id"]: item["name"] for item in assets.list()} | {key: value["name"] for key, value in components.items()}
    norm = lambda key: key.removeprefix("playbook-") if key.startswith("playbook-agent-") else key  # noqa: E731
    named = lambda keys: [{"id": key, "name": names.get(key, key)} for key in sorted(keys)]  # noqa: E731
    before_norm = {norm(k) for k in before}
    after_norm = {norm(k) for k in after}
    tree, _ = current(assets)
    return {
        "added": named(after_norm - before_norm),
        "changed": named({norm(key) for key in after if key in before and before[key] != after[key]}),
        "removed": named(before_norm - after_norm),
        "attached": [{"id": name, "name": names.get(name, name)} for name, node in tree.nodes.items() if base in node.mounts],
    }


def stage_candidate(assets, build_id: str, files: dict[str, str], *, base: str | None = None, parent_version: str | None = None,
                    component_basis: str | None = None, keep: tuple[str, ...] = (), references: dict[str, str] | None = None) -> dict:
    """A plugin build's candidate (platform design §210.6): the files the build wrote, and for a Modify the base
    version's files it keeps byte for byte, planned by the importer, its methods checked, its material staged
    immutably and its components held in one proposal in state `trial`. Nothing is installed or activated, and no one
    is asked to decide it; a host-owned trial reads its components through `resolve_trial`."""
    from raqs.custom_methods import shared
    from raqs.plugin_versions import head, resolved_components, stage

    if STANDARD_MANIFEST not in files:
        raise Refusal("plugin_format", f"A plugin build writes the standard plugin layout, starting with {STANDARD_MANIFEST}")
    material = _authored(files)
    if base is not None:
        if parent_version is None or component_basis is None:
            raise Refusal("plugin_stale", "Open a new Modify from the installed release and its current components")
        with assets.store.transaction():
            record = assets.active(base)
            if record["version"] != parent_version:
                raise Refusal("plugin_stale", "The plugin changed since this build started from it")
            base_content = record["asset"]["content"]
            bundle, working_versions = _current_material(assets, record)
            if _component_basis(assets, base_content, working_versions) != component_basis:
                raise Refusal("plugin_stale", "An active component changed since this build started. Open a new Modify from the current components.")
        for path, (raw, _) in material.items():
            if path in bundle:
                previous, mode = bundle[path]
                if path.endswith("/SKILL.md") or path == "SKILL.md" or (path.startswith("agents/") and path.endswith(".md")):
                    raw = _with_existing_front_matter(previous, raw)
                material[path] = (raw, mode)
        for path in keep:
            if path in material or path not in bundle:
                raise Refusal("package_path", f"{path} is not a file of the base version the build keeps unchanged")
            material[path] = bundle[path]
    elif keep:
        raise Refusal("package_path", "Only a change of an installed plugin keeps files of its base")
    if sum(len(raw) for raw, _ in material.values()) > MAX_BYTES:
        raise Refusal("package_size", "Expanded package material is at most 5 MB")
    manifest = _json(files[STANDARD_MANIFEST], STANDARD_MANIFEST)
    filename = f"{manifest.get('name') if isinstance(manifest, dict) and manifest.get('name') else 'plugin'}.zip"
    references = references or {}
    with assets.store.transaction():
        plan = _plan(assets, material, filename)
        _include_references(assets, plan, references)
        if base is not None and plan["id"] != base:
            raise Refusal("plugin_format", f"A change of {base} keeps its name; a new name is a new plugin")
        if head(assets, plan["id"]) != parent_version:
            raise Refusal("plugin_stale", "The plugin changed since this build started from it; review its current version as a new base" if parent_version else f"A plugin named {plan['manifest']['name']} is installed: modify it, or choose another name")
        if base is not None and (any(head(assets, key) != version for key, version in working_versions.items())
                                 or _component_basis(assets, base_content, working_versions) != component_basis):
            raise Refusal("plugin_stale", "A component changed while the current package was being prepared")
        previous_components = resolved_components(base_content) if base is not None else {}
        collisions = set(plan["replaces"]) - set(previous_components)
        if collisions:
            raise Refusal("plugin_conflict", f"{', '.join(sorted(collisions))} already exist; reference their exact versions or give new components distinct names")
        components = _components(plan)
        component_versions = {key: digest(AssetContent.model_validate(value)) for key, value in components.items()}
        included = plan.get("included", {})
        versions = dict(references)
        for item in included.values():
            if item["asset"].kind == "agent":
                versions[playbook_id(item["asset_id"])] = item["playbook_version"]
                versions.update(ref.split("@", 1) for ref in item["mounts"])
        if any(key in component_versions and component_versions[key] != version for key, version in versions.items()):
            raise Refusal("plugin_conflict", "The package would change a referenced Agent's existing working configuration")
        impact = _impact(assets, base, parent_version, components | {key: item["asset"].model_dump(mode="json") for key, item in included.items()}) if base and parent_version else None
    for item in plan["methods"]:
        item["method_id"], _ = shared(assets.store, item["layer"], item["code"], item["description"], item["parameters"], assets.store.root)
    bundle_ref = stage(assets, plan["id"], plan["files"])
    asset = AssetContent(kind="plugin", name=plan["manifest"]["name"], scope=str(plan["manifest"].get("description") or plan["manifest"]["name"]),
                         content={"manifest": plan["manifest"], "bundle": bundle_ref, "filename": filename, "components": component_versions})
    projection = _reference_projection(plan)
    body = {"asset": asset.model_dump(mode="json"), "rationale": f"Candidate of the plugin build {build_id}",
            "candidate": {"components": components, "bases": plan["bases"], "references": references, "reference_assembly": projection, "versions": versions}}
    key = "proposal-" + digest({"task": build_id, "id": plan["id"], "parent": parent_version, "body": body})[:20]
    with assets.store.transaction():
        assets.store.db.execute(
            "INSERT OR IGNORE INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)",
            (key, build_id, plan["id"], parent_version, canonical(body), canonical([]), "trial", None, time.time()),
        )
    return {"proposal_id": key, "plugin": plan["id"], "parent_version": parent_version, "bundle": bundle_ref,
            "components": {identity: f"{identity}@{version}" for identity, version in (asset.content["components"] | references).items()}, "shown": _shown(plan),
            "references": {key: {"asset": item["asset"].model_dump(mode="json"), **projection[key]} for key, item in included.items()},
            **({"impact": impact} if impact is not None else {})}


def publish_candidate(assets, proposal_id: str, reviewer: str, findings: list[dict]) -> dict:
    with assets.store.transaction():
        return _publish_candidate(assets, proposal_id, reviewer, findings)


def _publish_candidate(assets, proposal_id: str, reviewer: str, findings: list[dict]) -> dict:
    """Adopt a plugin build's trialled candidate by installing exactly its staged bundle through the install path, over
    the base the build started from (§210.6). A candidate already adopted returns its receipt."""
    from raqs.custom_methods import shared
    from raqs.plugin_versions import head

    proposal = assets.proposal(proposal_id)
    content = proposal["body"]["asset"]["content"]
    if proposal["body"].get("candidate") is None:
        raise Refusal("plugin_candidate", "This is not a plugin build's candidate")
    if proposal["state"] == "adopted":
        receipt = next((event["body"] for event in assets.store.events(proposal_id) if event["kind"] == "build_published"), None)
        if receipt is None:
            raise Refusal("build_operation", "This candidate has no completed publication receipt")
        return receipt
    if proposal["state"] != "trial":
        raise Refusal("proposal_terminal", proposal_id)
    if not reviewer.strip() or not findings or not all(row.get("passed") is True for row in findings):
        raise Refusal("build_validation", "Every trial of the candidate needs its passing result")
    files = assets.store.artifact(content["bundle"])["files"]
    plan = _plan(assets, {path: (base64.b64decode(item["data"]), item["mode"]) for path, item in files.items()}, content["filename"])
    checked = proposal["body"]["candidate"]
    references = checked.get("references", {})
    _include_references(assets, plan, references)
    if _reference_projection(plan) != checked.get("reference_assembly", {}):
        raise Refusal("plugin_stale", "A referenced Agent's working configuration changed; run its trials again")
    if head(assets, plan["id"]) != proposal["parent"]:
        raise Refusal("plugin_stale", "The plugin changed since this build started from it; review its current version as a new base")
    if _components(plan) != checked["components"] or plan["bases"] != checked.get("bases", plan["bases"]):
        raise Refusal("plugin_stale", "What the package would install changed since its trial; run its trials again")
    for item in plan["methods"]:
        item["method_id"], _ = shared(assets.store, item["layer"], item["code"], item["description"], item["parameters"], assets.store.root)
    plan["bundle"] = content["bundle"]
    review = assets.record_review(proposal_id, reviewer, findings, True)
    _install_plan(assets, content["filename"], plan, source=proposal["task_id"])
    assets.store.db.execute("UPDATE proposals SET state='adopted', review=? WHERE id=?", (review, proposal_id))
    receipt = {"plugin": plan["id"], "version": head(assets, plan["id"]), "proposal_id": proposal_id, "review_ref": review,
               "components": {key: head(assets, key) for key in checked["components"]} | references}
    assets.store.event(proposal_id, "build_published", receipt)
    return receipt


def uninstall_plugin(assets, plugin_id: str) -> dict:
    """Retire what the plugin brought, except what existed before it or is still mounted outside it."""
    with assets.store.transaction():
        return _uninstall_plugin(assets, plugin_id)


def _uninstall_plugin(assets, plugin_id: str) -> dict:
    from raqs.plugin_versions import (
        bindings,
        externally_used,
        head,
        owned_agents,
        resolved_components,
        upstream_components,
    )

    record = assets.active(plugin_id)
    if record["asset"]["kind"] != "plugin":
        raise Refusal("plugin_missing", plugin_id)
    content = record["asset"]["content"]
    brought_agents, brought_skills = set(content["agents"]), set(content["skills"])
    owned = owned_agents(content)
    kept = set(content.get("replaced", [])) | set(content.get("references", {}))
    for identity, version in resolved_components(content).items():
        if head(assets, identity) != version or version != upstream_components(content).get(identity) or externally_used(assets, plugin_id, identity, owned):
            kept.add(identity)
            if identity.startswith("playbook-"):
                kept.add(identity.removeprefix("playbook-"))
    before, _ = current(assets)
    for node in brought_agents & kept:
        if node in before.nodes:
            kept.update(set(before.nodes[node].mounts) & brought_skills)
    if content.get("bindings"):
        bindings(assets, plugin_id, content, f"Uninstalled the plugin {record['asset']['name']}", preserve=kept)
    tree, _ = current(assets)
    used_elsewhere = {ref for name, node in tree.nodes.items() if name not in brought_agents - kept and name != ROOT for ref in node.mounts}
    retired, left = [], []
    # A method a strategy names keeps running for that strategy after the plugin goes (adopting a strategy adopts the
    # methods it names); no new study can choose it.
    for asset_id in [*brought_agents, *brought_skills, *content.get("methods", [])]:
        if asset_id in kept or asset_id in used_elsewhere:
            left.append(asset_id)
            continue
        try:
            assets.retire(asset_id, f"Uninstalled with the plugin {record['asset']['name']}")
            retired.append(asset_id)
        except Refusal:
            pass
        # An agent's Playbook goes with it.
        if asset_id in brought_agents and asset_id in retired:
            try:
                assets.retire(playbook_id(asset_id), f"Uninstalled with the plugin {record['asset']['name']}")
            except Refusal:
                pass
    # Its MCP servers leave every agent, and the files they ran from go.
    servers = {server["id"] for server in content.get("mcp", [])}
    if servers:
        unmount_connectors(assets, servers, f"Uninstalled with the plugin {record['asset']['name']}", source=plugin_id)
        if "bundle" not in content:
            import shutil

            shutil.rmtree(plugin_root(assets, plugin_id), ignore_errors=True)
    assets.retire(plugin_id, "Uninstalled by the user")
    return {"plugin": plugin_id, "retired": sorted(retired), "kept": sorted(left), "connectors": sorted(servers)}


def plugin_root(assets, plugin_id: str):
    """Where an installed plugin's files are kept: ${plugin_root} for its MCP servers."""
    from raqs.plugin_versions import materialize

    content = assets.active(plugin_id)["asset"]["content"]
    if content.get("bundle"):
        return materialize(assets, plugin_id, content["bundle"])
    return (assets.store.root / "plugins" / plugin_id).resolve()


def _package_download(name: str, material: dict[str, tuple[bytes, int]]) -> dict:
    if sum(len(raw) for raw, _ in material.values()) > MAX_BYTES:
        raise Refusal("package_size", "Expanded package material is at most 5 MB")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as output:
        for path, (raw, mode) in sorted(material.items()):
            entry = zipfile.ZipInfo(path)
            entry.create_system = 3
            entry.external_attr = (0o100000 | mode) << 16
            output.writestr(entry, raw, compress_type=zipfile.ZIP_DEFLATED)
    return {"filename": f"{_slug(name)}.zip", "mime": "application/zip", "data": base64.b64encode(buffer.getvalue()).decode()}


def download_plugin_release(assets, ref: str) -> dict:
    """Download retained material of an exact release."""
    if "@" not in ref:
        raise Refusal("plugin_version", "Choose an exact Plugin version for release download")
    record = assets.resolve(ref)
    asset = record["asset"]
    if asset["kind"] != "plugin":
        raise Refusal("plugin_missing", record["id"])
    content = asset["content"]
    bundle = content.get("bundle")
    return {"ref": ref, "bundle": bundle, "references": content.get("references", {}),
            **_package_download(asset["name"], _bundle_material(assets, bundle))}


def _export_state(assets, identity: str):
    record = assets.active(identity)
    if record["asset"]["kind"] != "plugin":
        raise Refusal("plugin_missing", identity)
    content = record["asset"]["content"]
    material, versions = _current_material(assets, record)
    references = {key: versions[key] for key in content.get("references", {})}
    basis = digest({"release": record["version"], "components": _component_basis(assets, content, versions), "organization": current(assets)[1]})
    return record, material, versions, references, basis


def _portable_current(assets, record, material, references):
    """Make reused workspace members self-contained using the existing RAQS package format."""
    if not references:
        return material, {}
    content = record["asset"]["content"]
    plan = _plan(assets, material, f"{record['asset']['name']}.zip")
    files = _texts(material)
    standard = _standard(files, f"{record['asset']['name']}.zip") if plan["manifest"].get("format") == "standard" else None
    original = standard or _manifest(files)
    if standard and "plugin.json" in material:
        raise Refusal("plugin_format", "The retained package has a separate plugin.json file; use a distinct name for its RAQS export")
    manifest = {**content["manifest"], "format": "raqs", "skills": [], "agents": [],
                "mcpServers": original.get("mcpServers", {}), "userConfig": original.get("userConfig", {}),
                "methods": original.get("methods", []), "mounts": {}, "connectors": {}}
    result = dict(material)
    tree, _ = current(assets)
    skill_paths = {item["asset_id"]: item["base"] for item in plan["skills"]}
    agent_paths = {item["asset_id"]: item["path"] for item in plan["agents"]}
    skill_names = {key: assets.active(key)["asset"]["name"] for key in content["skills"]}
    agent_names = {key: assets.active(key)["asset"]["name"] for key in content["agents"]}
    connector_names = {item["id"]: item["server"] for item in plan["mcp"]} | {key: key for key in CONNECTORS}
    for key in content["skills"]:
        if key in skill_paths:
            manifest["skills"].append(skill_paths[key].removesuffix("/") or "SKILL.md")
            continue
        folder = f"skills/{key}"
        skill = export_skill(assets, key)
        entries = _unpack(skill["filename"], base64.b64decode(skill["data"]))
        if skill["filename"].endswith(".zip"):
            entries = {path.split("/", 1)[1]: entry for path, entry in entries.items()}
        additions = {f"{folder}/{path}": entry for path, entry in entries.items()}
        if result.keys() & additions.keys():
            raise Refusal("plugin_conflict", f"Package files already use the export path for {key}")
        result.update(additions)
        manifest["skills"].append(folder)
    for key in content["agents"]:
        prior_path = agent_paths.get(key)
        path = prior_path if prior_path and prior_path.endswith(".json") else f"agents/{key}.json"
        if path != prior_path and path in result:
            raise Refusal("plugin_conflict", f"Package files already use the export path for {key}")
        if prior_path and prior_path != path:
            del result[prior_path]
        definition = _portable_agent(assets, key, tree.nodes.get(key))
        mode = material[prior_path][1] if prior_path else 0o444
        result[path] = (json.dumps(definition, ensure_ascii=False, indent=2).encode(), mode)
        manifest["agents"].append(path)
    external = {}
    for node, name in ({ROOT: "Research Assistant"} | agent_names).items():
        mounted = node_view(assets, node)
        skills = [skill_names[card["id"]] for card in mounted["mounts"] if card["id"] in skill_names]
        connectors = [connector_names[item["id"]] for item in mounted["connectors"] if item["id"] in connector_names]
        if skills:
            manifest["mounts"][name] = skills
        if connectors:
            manifest["connectors"][name] = connectors
        if node != ROOT:
            outside_skills = [card["ref"] for card in mounted["mounts"] if card["id"] not in skill_names]
            outside_connectors = [item["id"] for item in mounted["connectors"] if item["id"] not in connector_names]
            if outside_skills or outside_connectors:
                external[node] = {"skills": outside_skills, "connectors": outside_connectors}
    result["plugin.json"] = (json.dumps(manifest, ensure_ascii=False, indent=2).encode(), material.get("plugin.json", (b"", 0o444))[1])
    _plan(assets, result, f"{record['asset']['name']}.zip")
    return result, external


def export_current_plugin(assets, identity: str) -> dict:
    """Export the current working material and the exact workspace components used."""
    with assets.store.transaction():
        record, material, versions, references, basis = _export_state(assets, identity)
        material, external = _portable_current(assets, record, material, references)
    return {"ref": f"{identity}@{record['version']}", "versions": versions, "references": references,
            "basis": basis, "external_dependencies": external, **_package_download(record["asset"]["name"], material)}


def publish_current_plugin(assets, identity: str, release: str, basis: str) -> dict:
    """Publish the reviewed working assembly as a new release, using the ordinary install transaction."""
    from raqs.plugin_versions import stage

    with assets.store.transaction():
        record, material, versions, references, expected = _export_state(assets, identity)
        if expected != basis:
            raise Refusal("plugin_stale", "The package or its workspace components changed after the export")
        published = record["asset"]["content"]["manifest"]
        if release == published.get("version"):
            raise Refusal("plugin_version", "Choose a new release version")
        manifest_path = STANDARD_MANIFEST if published.get("format") == "standard" else "plugin.json"
        old_manifest, mode = material.get(manifest_path, (b"{}", 0o444))
        manifest = _json(old_manifest.decode("utf-8"), manifest_path)
        manifest.update(name=published["name"], version=release)
        material[manifest_path] = (json.dumps(manifest, ensure_ascii=False, indent=2).encode(), mode)
        filename = f"{record['asset']['name']}.zip"
        plan = _plan(assets, material, filename)
        _include_references(assets, plan, references)
        components = _release_components(assets, plan)
        projected = {key: digest(body) for key, body in components.items()} | references
        if versions != projected:
            changed = sorted(key for key in versions.keys() | projected.keys() if versions.get(key) != projected.get(key))
            raise Refusal("plugin_format", f"The package format cannot represent the active versions of {', '.join(changed)}; publish a reviewed build or archive with those definitions")
        for item in plan["methods"]:
            ref = components[item["asset_id"]].content["artifact"]
            assets.store.artifact_meta(ref)
            item["method_id"] = ref
        plan["bundle"] = stage(assets, identity, material)
        result = _install_plan(assets, filename, plan)
        return {**result, "ref": f"{identity}@{assets.active(identity)['version']}"}


def inspect_plugin(assets, ref: str) -> dict:
    """Read an installed package's manifest projection without materializing files or resolving credentials."""
    from raqs.plugin_versions import resolved_components, upstream_components

    identity, _, version = ref.partition("@")
    with assets.store.transaction():
        catalog = assets.read_view()
        record = catalog.active(identity)
        asset = record["asset"]
        if asset["kind"] != "plugin":
            raise Refusal("plugin_missing", identity)
        if version and record["version"] != version:
            raise Refusal("asset_stale", f"{ref} is no longer installed; inspect {identity}@{record['version']}")
        body = asset["content"]
        installed = resolved_components(body) | body.get("references", {})
        upstream = upstream_components(body)
        component_ids = set(installed) | set(body["skills"] + body["agents"] + body.get("methods", []))
        components = []
        for key in sorted(component_ids):
            adopted = catalog.entries.get(key)
            components.append({
                "id": key,
                "package_ref": f"{key}@{installed[key]}" if installed.get(key) else None,
                "upstream_ref": f"{key}@{upstream[key]}" if upstream.get(key) else None,
                "kept_local": key in body.get("kept_local", {}),
                "ownership": "referenced" if key in body.get("references", {}) else "installed",
                "active_ref": f"{key}@{adopted['version']}" if adopted else None,
                "kind": adopted["asset"]["kind"] if adopted else None,
                "name": adopted["asset"]["name"] if adopted else None,
                "scope": adopted["asset"]["scope"] if adopted else None,
            })
        tree, _ = current(catalog)
        return {
            "ref": f"{identity}@{record['version']}",
            "name": asset["name"],
            "description": asset["scope"],
            "release": body["manifest"].get("version"),
            "format": body["manifest"].get("format", "raqs"),
            "components": components,
            "connectors": [{key: server[key] for key in ("id", "name", "provides")} for server in body.get("mcp", [])],
            "attached_nodes": sorted(node_id for node_id, node in tree.nodes.items() if identity in node.mounts),
        }


def plugins(assets) -> list[dict]:
    return [
        {"id": item["id"], "name": item["asset"]["name"], "description": item["asset"]["content"]["manifest"].get("description") or "", "version": item["asset"]["content"]["manifest"].get("version"), "skills": item["asset"]["content"]["skills"], "agents": item["asset"]["content"]["agents"], "methods": item["asset"]["content"].get("methods", []), "mcp": [{**server, "plugin": item["id"], "package_version": item["version"], "root": str(plugin_root(assets, item["id"]))} for server in item["asset"]["content"].get("mcp", [])], "user_config": item["asset"]["content"].get("user_config", {}), "examples": item["asset"]["content"]["manifest"].get("examples") or [], "format": item["asset"]["content"]["manifest"].get("format", "raqs")}
        for item in assets.catalog("plugin")
    ]


def migrate_plugin_agents(assets) -> list[str]:
    """Idempotently migrate any legacy `kind='helper'` plugin agents into first-class roster Agents + Playbooks + Organization nodes."""
    from raqs.plugin_versions import head

    migrated: list[str] = []
    active_helpers = [row for row in assets.store.db.execute("SELECT id, version, body FROM assets WHERE active=1").fetchall() if json.loads(row["body"]).get("kind") == "helper"]
    plugins = {item["id"]: item for item in assets.catalog("plugin")}
    if not active_helpers and not any(item["asset"]["content"].get("helpers") for item in plugins.values()):
        return migrated
    with assets.store.transaction():
        used_names = {item["name"].strip().lower(): item["id"] for item in assets.list() if item["kind"] == "agent"}
        helper_map: dict[str, str] = {}
        component_bases: dict[str, str | None] = {}
        for row in active_helpers:
            helper_id = row["id"]
            body = json.loads(row["body"])
            content = body.get("content") or {}
            package_id = str(content.get("package") or "plugin-migrated")
            plugin_name = package_id.removeprefix("plugin-")
            qualified = str(body.get("name") or helper_id.removeprefix("helper-"))
            short = qualified.split(":", 1)[-1].replace(":", "/") if ":" in qualified else qualified
            agent_id = f"agent-{helper_id.removeprefix('helper-')}"
            display_name = short if used_names.get(short.lower()) in (None, agent_id) else f"{short} ({plugin_name})"
            used_names[display_name.lower()] = agent_id
            caps = content.get("capabilities", AGENT_CAPABILITIES)
            agent_asset = AssetContent(
                kind="agent",
                name=display_name,
                scope=str(body.get("scope") or display_name)[:300],
                content={
                    "capabilities": sorted(set(caps)),
                    "card": {"summary": str(body.get("scope") or display_name)[:300], "tags": [plugin_name]},
                    "samples": [],
                    "package": package_id,
                    **({"path": content["path"]} if content.get("path") else {}),
                    "qualified": qualified,
                    **({"tools": content["tools"]} if content.get("tools") else {}),
                    **({"not_run_tools": content["not_run_tools"]} if content.get("not_run_tools") else {}),
                },
            )
            evolved = _evolved_locally(assets, helper_id)
            component_bases[agent_id] = head(assets, agent_id)
            component_bases[playbook_id(agent_id)] = head(assets, playbook_id(agent_id))
            assets.edit_by_user(agent_id, agent_asset, component_bases[agent_id], f"Migrated plugin agent {qualified} to roster agent", source=package_id)
            assets.write_playbook(agent_id, display_name, str(content.get("instructions") or display_name), f"Migrated plugin agent {qualified} Playbook", source="user" if evolved else package_id)
            if component_bases[agent_id] is None:
                package = plugins.get(package_id, {}).get("asset", {}).get("content", {})
                skills = package.get("skills", [])
                connectors = [server["id"] for server in package.get("mcp", [])]
                mount(assets, {agent_id: skills}, {agent_id: connectors}, f"Migrated plugin agent {qualified}", frozenset([agent_id]), source=package_id)
            set_role(assets, agent_id, Role(owns=(str(body.get("scope") or display_name)[:300],), notOwns=("Work outside this specialist scope",)), f"Migrated plugin agent {qualified}", source=package_id)
            assets.retire(helper_id, f"Migrated to roster agent {agent_id}")
            for draft_row in assets.store.db.execute("SELECT id FROM proposals WHERE state='draft' AND asset_id=?", (helper_id,)).fetchall():
                assets.supersede(draft_row["id"], agent_id)
            helper_map[helper_id] = agent_id
            migrated.append(agent_id)
        for plugin in plugins.values():
            pcontent = dict(plugin["asset"]["content"])
            old_helpers = pcontent.pop("helpers", None)
            if not old_helpers:
                continue
            mapped = [helper_map.get(hid, f"agent-{hid.removeprefix('helper-')}") for hid in old_helpers]
            pcontent["agents"] = list(dict.fromkeys([*pcontent.get("agents", []), *mapped]))
            if "components" in pcontent:
                comps = {k: v for k, v in pcontent["components"].items() if k not in old_helpers}
                baseline = {k: v for k, v in pcontent.get("baseline", {}).items() if k not in old_helpers}
                for agent_id in mapped:
                    for component in (agent_id, playbook_id(agent_id)):
                        if version := head(assets, component):
                            comps[component] = version
                            base = component_bases[component] if component in component_bases else assets.resolve(f"{component}@{version}")["parent"]
                            baseline.setdefault(component, base)
                pcontent["components"] = comps
                pcontent["baseline"] = baseline
                pcontent["replaced"] = sorted(component for component in comps if baseline.get(component) is not None)
            assets.edit_by_user(plugin["id"], AssetContent(kind="plugin", name=plugin["asset"]["name"], scope=plugin["asset"]["scope"], content=pcontent), plugin["version"], "Migrated plugin helpers to roster agents", source="migration")
    return migrated


def _portable_agent(assets, agent_id, node):
    asset = assets.active(agent_id)["asset"]
    if asset["kind"] != "agent":
        raise Refusal("package_kind", f"{agent_id} is not an agent")
    instructions = assets._playbook_text(agent_id)
    return {**asset["content"], "name": asset["name"],
            **({"role": node.role.model_dump(mode="json")} if node and node.role else {}),
            **({"instructions": instructions} if instructions else {})}


def export_plugin(assets, name: str, agent_ids: list[str], skill_ids: list[str], description: str = "", examples: list[str] | None = None) -> dict:
    """Package chosen agents and skills, with the mounts and connectors they have now, as a plugin `.zip`."""
    tree, _ = current(assets)
    buffer = io.BytesIO()
    names = {}
    manifest = {"name": name, "version": "1", "description": description, "skills": [], "agents": [], "mounts": {}, "connectors": {}, "examples": examples or []}
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for asset_id in skill_ids:
            exported = export_skill(assets, asset_id)
            asset = assets.active(asset_id)["asset"]
            names[asset_id] = asset["name"]
            folder = f"skills/{_slug(asset['name'])}"
            raw = base64.b64decode(exported["data"])
            if exported["filename"].endswith(".md"):
                archive.writestr(f"{folder}/SKILL.md", raw)
            else:
                with zipfile.ZipFile(io.BytesIO(raw)) as inner:
                    for info in inner.infolist():
                        archive.writestr(f"{folder}/{info.filename.split('/', 1)[1]}", inner.read(info))
            manifest["skills"].append(folder)
        for agent_id in agent_ids:
            node = tree.nodes.get(agent_id)
            asset = _portable_agent(assets, agent_id, node)
            path = f"agents/{_slug(asset['name'])}.json"
            archive.writestr(path, json.dumps(asset, ensure_ascii=False, indent=2))
            manifest["agents"].append(path)
            if node:
                mounted_here = [names[ref] for ref in node.mounts if ref in names]
                if mounted_here:
                    manifest["mounts"][asset["name"]] = mounted_here
                if node.connectors:
                    manifest["connectors"][asset["name"]] = list(node.connectors)
        archive.writestr("plugin.json", json.dumps(manifest, ensure_ascii=False, indent=2))
    return {"filename": f"{_slug(name)}.zip", "mime": "application/zip", "data": base64.b64encode(buffer.getvalue()).decode()}
