"""Immutable plugin material and restoration through the existing asset/organization owners."""

import base64
import errno
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from raqs.contracts import Refusal
from raqs.organization import ASSET_ID, ROOT, Tree, current, dependencies_of, mount, take_back

# Materialized roots whose bytes were verified in this process, with the file-system signature seen then. A listing
# asks for every installed root, and every connector call lists; comparing bytes each time would reread whole bundles.
_verified: dict[Path, tuple] = {}


def _signature(root):
    """Every entry's path, size, mtime and mode: a byte change, added file or mode change alters it."""
    return tuple(sorted((str(path.relative_to(root)), stat.st_size, stat.st_mtime_ns, stat.st_mode)
                        for path in [root, *root.rglob("*")] for stat in [path.lstat()]))


def stage(assets, identity, material):
    body = {"files": {path: {"data": base64.b64encode(raw).decode(), "mode": mode} for path, (raw, mode) in material.items()}}
    ref = assets.store.put(body, kind="plugin_bundle")
    materialize(assets, identity, ref)
    return ref


def materialize(assets, identity, ref):
    if assets.store.artifact_meta(ref)["kind"] != "plugin_bundle":
        raise Refusal("plugin_bundle", "The selected package has no retained file bundle")
    root = (assets.store.root / "plugins" / identity / ref).resolve()
    if assets.store.root.resolve() / "plugins" not in root.parents:
        raise Refusal("plugin_bundle", "Invalid plugin location")
    if root in _verified and root.is_dir() and _signature(root) == _verified[root]:
        return root
    files = assets.store.artifact(ref)["files"]
    for name in files:
        path = Path(name)
        if path.is_absolute() or ".." in path.parts or str(path) != name:
            raise Refusal("plugin_bundle", "Invalid retained file path")
    if not root.exists():
        root.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix=".stage-", dir=root.parent) as temporary:
            prepared = Path(temporary) / "content"
            prepared.mkdir()
            for name, item in files.items():
                target = prepared / name
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("wb") as handle:
                    handle.write(base64.b64decode(item["data"], validate=True))
                    handle.flush()
                    os.fsync(handle.fileno())
                target.chmod(item["mode"])
            try:
                prepared.rename(root)
            except OSError as error:
                # Another stage of the same immutable bundle won; verify it below. macOS reports a non-empty
                # target as ENOTEMPTY, Linux as EEXIST or ENOTEMPTY.
                if error.errno not in (errno.EEXIST, errno.ENOTEMPTY) or not root.is_dir():
                    raise
    actual = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_file() or path.is_symlink()}
    if actual != set(files) or any((root/name).is_symlink() or (root/name).read_bytes() != base64.b64decode(item["data"], validate=True)
                                   or (root/name).stat().st_mode & 0o777 != item["mode"] for name, item in files.items()):
        raise Refusal("plugin_bundle_changed", "Retained executable material differs from its immutable package; restore the bundle before using it")
    # Interpreter caches and tool state cannot become undeclared package material. Python skips optional bytecode
    # caches in a read-only source tree; mutable tool state belongs outside this retained version.
    for directory in [path for path in root.rglob("*") if path.is_dir()] + [root]:
        directory.chmod(0o555)
    _verified[root] = _signature(root)
    return root


def version_body(assets, identity, version):
    row = assets.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (identity, version)).fetchone()
    if row is None:
        raise Refusal("asset_version", version)
    return json.loads(row["body"])


def head(assets, identity):
    row = assets.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (identity,)).fetchone()
    return row[0] if row else None


def upstream_components(content: dict) -> dict:
    return content.get("upstream_components", content.get("components", {}))


def resolved_components(content: dict) -> dict:
    return content.get("resolved_components", content.get("components", {}))


def has_snapshot(content: dict) -> bool:
    return all(key in content for key in ("bundle", "baseline", "bindings")) and (
        "resolved_components" in content or "components" in content
    )


def owned_agents(content: dict) -> set[str]:
    return set(content.get("agents", [])) - content.get("references", {}).keys()


def bindings(assets, identity, content, reason, *, reverse=False, preserve=frozenset()):
    refs = content["bindings"]
    before, after = (Tree.model_validate(version_body(assets, ASSET_ID, refs[key])["content"]) for key in ("before", "after"))
    if reverse:
        before, after = after, before
    if preserve:
        # Uninstall keeps independently owned/shared assets and their existing grants, including private scope.
        nodes = dict(before.nodes)
        for name, was in before.nodes.items():
            then = after.nodes.get(name)
            if then is None:
                continue
            if name in preserve:
                nodes[name] = then
                continue
            changed = {}
            for field in ("mounts", "connectors", "excluded"):
                changed[field] = tuple(item for item in getattr(was, field) if item not in preserve) + tuple(item for item in getattr(then, field) if item in preserve)
            nodes[name] = was.model_copy(update=changed)
        before = Tree(nodes=nodes)
    tree, _ = current(assets)
    # Membership changes use a compare-and-swap per affected entry; unrelated memberships survive.
    for name, then in after.nodes.items():
        was, now = before.nodes.get(name), tree.nodes.get(name)
        if was is None or now is None:
            continue
        for field in ("mounts", "connectors", "excluded"):
            affected = set(getattr(was, field)) ^ set(getattr(then, field))
            if any((item in getattr(now, field)) != (item in getattr(then, field)) for item in affected):
                raise Refusal("plugin_conflict", f"{name}'s {field} changed independently; reconcile it before changing this package")
    return take_back(assets, before, after, reason, source=identity)


def external_consumers(assets, identity, component, owned_agents):
    dependencies = dependencies_of(assets, component)
    consumers = (set(dependencies["plugins"]) - {identity}) | (set(dependencies["reports"]) - owned_agents)
    own_root_mounts = set()
    if head(assets, identity):
        refs = assets.active(identity)["asset"]["content"].get("bindings")
        if refs:
            before, after = (version_body(assets, ASSET_ID, refs[key])["content"]["nodes"][ROOT] for key in ("before", "after"))
            own_root_mounts = set(after["mounts"]) - set(before["mounts"])
    for name, sources in dependencies["readers"].items():
        if name in owned_agents:
            continue
        direct = "direct" in sources and not (name == ROOT and component in own_root_mounts)
        through_other = any(source.startswith("plugin:") and source != f"plugin:{identity}" for source in sources)
        if direct or through_other:
            consumers.add(name)
    return sorted(consumers)


def externally_used(assets, identity, component, owned_agents):
    return bool(external_consumers(assets, identity, component, owned_agents))


def require_unshared(assets, identity, component, owned_agents):
    consumers = external_consumers(assets, identity, component, owned_agents)
    if consumers:
        raise Refusal("plugin_conflict", f"{component} has other consumers: {', '.join(consumers)}")


def check_replacement(assets, identity, component, asset, owned_agents):
    from raqs.contracts import digest

    active = head(assets, component)
    if active is not None and active != digest(asset):
        require_unshared(assets, identity, component, owned_agents)


def restore_component(assets, identity, version, reason):
    if head(assets, identity) == version:
        return
    if version is None:
        assets.retire(identity, reason)
    else:
        assets.rollback(identity, version, reason)


def _rollback_plan(assets, identity, version, use_upstream):
    from raqs.contracts import digest

    target = version_body(assets, identity, version)["content"]
    if not has_snapshot(target):
        raise Refusal("plugin_version_unavailable", "This historical package did not retain its files, component versions and bindings; reimport its original archive instead of a metadata-only rollback")
    active = head(assets, identity)
    present = version_body(assets, identity, active)["content"] if active else {}
    if present and not has_snapshot(present):
        raise Refusal("plugin_version_unavailable", "The current legacy installation has no coherent restoration receipt")
    installed = resolved_components(present)
    selected = upstream_components(target) if use_upstream else resolved_components(target)
    desired = {key: present["baseline"].get(key) for key in installed.keys() - selected.keys()} | selected
    heads = {key: head(assets, key) for key in desired}
    expected = {key: installed.get(key, target["baseline"].get(key)) for key in desired}
    owned = owned_agents(present) | owned_agents(target)
    changes = [
        {"id": key, "resolved": expected[key], "active": heads[key], "target": wanted,
         "requires_resolution": heads[key] not in (expected[key], wanted),
         "external_consumers": external_consumers(assets, identity, key, owned) if heads[key] != wanted else []}
        for key, wanted in sorted(desired.items())
    ]
    basis = digest({"identity": identity, "active": active, "target": version, "heads": heads, "desired": desired, "organization": current(assets)[1]})
    return present, target, desired, changes, basis


def preview_rollback(assets, identity, version, *, use_upstream=False):
    with assets.store.transaction():
        _, _, _, changes, basis = _rollback_plan(assets, identity, version, use_upstream)
    return {"basis": basis, "components": changes}


def rollback(assets, identity, version, reason, *, use_upstream=False, resolution=None):
    from raqs.contracts import AssetContent, digest

    with assets.store.transaction():
        present, target, desired, changes, basis = _rollback_plan(assets, identity, version, use_upstream)
        choices = resolution["choices"] if resolution is not None else {}
        if resolution is not None and resolution["basis"] != basis:
            raise Refusal("plugin_stale", "The package or workspace changed after the rollback preview")
        if choices.keys() - desired.keys() or set(choices.values()) - {"keep_local", "use_release"}:
            raise Refusal("plugin_conflict", "Resolve only components listed in the rollback preview")
        keep = {key for key, choice in choices.items() if choice == "keep_local"}
        installed = resolved_components(target)
        for row in changes:
            key = row["id"]
            if key in keep:
                if row["active"] is None and key in installed:
                    raise Refusal("plugin_conflict", f"{key} is retired; restore the release version first")
                if key.startswith("playbook-") and desired.get(key.removeprefix("playbook-"), True) is None and key.removeprefix("playbook-") not in keep:
                    raise Refusal("plugin_conflict", f"Keep {key.removeprefix('playbook-')} explicitly to retain its Playbook")
                continue
            if row["requires_resolution"] and key not in choices:
                raise Refusal("plugin_conflict", f"{key} changed independently; choose which version to use")
            if row["external_consumers"]:
                raise Refusal("plugin_conflict", f"{key} has other consumers: {', '.join(row['external_consumers'])}")
        if head(assets, identity) == version:
            raise Refusal("asset_unchanged", "That package version is already in use")
        materialize(assets, identity, target["bundle"])
        if present:
            bindings(assets, identity, present, reason, preserve=keep - installed.keys())
        introduced = frozenset(component for component in owned_agents(target)
                               if head(assets, component) is None and target["baseline"].get(component) is None)
        held = assets.store.artifact(target["upstream_material"]) if use_upstream and target.get("upstream_material") else {}
        for component, wanted in sorted(desired.items(), key=lambda item: item[0].startswith("playbook-")):
            if component in keep:
                continue
            if component in held and head(assets, component) != wanted:
                asset = AssetContent.model_validate(held[component])
                if digest(asset) != wanted:
                    raise Refusal("plugin_version_unavailable", f"Upstream material for {component} does not match its release")
                assets.edit_by_user(component, asset, head(assets, component), reason, source=identity, replace_package=True)
            else:
                restore_component(assets, component, wanted, reason)
        for component in target.get("references", {}):
            if head(assets, component) is None:
                raise Refusal("plugin_conflict", f"{component} is not active; restore it before restoring this package")
        assets._rollback_version(identity, version, reason)
        mount(assets, {}, {}, reason, introduced, source=identity)
        bindings(assets, identity, target, reason, reverse=True)
        assets.store.event("operator", "plugin_rollback_resolution", {
            "id": identity, "version": version, "upstream": use_upstream,
            "resolved": {key: head(assets, key) for key in desired}, "kept_local": sorted(keep),
        })
        return [identity, *(key for key in desired if key not in keep), ASSET_ID]
