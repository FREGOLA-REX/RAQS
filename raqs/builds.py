"""Agent-build configuration checks and publication on the existing asset/organization transaction."""

import time

from raqs.contracts import Refusal, canonical, digest


def search_catalog(assets, retrieval, query, kinds, limit):
    """Rank adopted capabilities available for a build using the asset recall index."""
    from raqs.assets import SKILL_KINDS
    from raqs.organization import BUILT_IN, SERVICES, current, in_structure

    with assets.store.transaction():
        catalog = assets.read_view()
        tree, _ = current(catalog)
        asset_kinds = set(kinds) - {"skill"}
        if "skill" in kinds:
            asset_kinds.update(SKILL_KINDS)
        eligible_agents = {
            identity: node.parent for identity, node in tree.nodes.items()
            if identity not in BUILT_IN and identity not in SERVICES and in_structure(tree, identity)
        }
        offered = frozenset(
            f"{item['id']}@{item['version']}"
            for item in catalog.list()
            if item["kind"] in asset_kinds and (item["kind"] != "agent" or item["id"] in eligible_agents)
        )
    diagnostics = {}
    matches = assets.recall(query, tuple(sorted(asset_kinds)), limit, offered, retrieval=retrieval, diagnostics=diagnostics)
    items = []
    for match in matches:
        card = {key: match[key] for key in ("ref", "kind", "name", "scope")}
        if card["kind"] == "agent":
            card["reports_to"] = eligible_agents[card["ref"].split("@")[0]]
        items.append(card)
    return {"items": items, "retrieval": diagnostics}


def basis(assets, identity):
    with assets.store.transaction():
        return _basis(assets.read_view(), identity)


def _basis(catalog, identity):
    from raqs.assets import playbook_id
    from raqs.memory import groups_of
    from raqs.organization import BUILT_IN, MOUNTABLE, attached, current, mounted_skills

    if identity in BUILT_IN:
        raise Refusal("build_target", "Choose a roster Agent, not a built-in conversation role")
    agent = catalog.entries.get(identity)
    if agent and agent["asset"]["kind"] != "agent":
        raise Refusal("build_target", "The target identity is not an Agent")
    tree, _ = current(catalog)
    node = tree.nodes.get(identity)
    installed = attached(catalog)
    connectors = set(node.connectors) if node else set()
    return {
        "agent": agent["version"] if agent else None,
        "playbook": catalog.entries.get(playbook_id(identity), {}).get("version"),
        "node": node.model_dump(mode="json") if node else None,
        "plugins": [installed[item]["ref"] for item in node.mounts if item in installed] if node else [],
        "skills": mounted_skills(node, [item for item in catalog.list() if item["kind"] in MOUNTABLE], installed) if node else [],
        "groups": groups_of(tree, identity),
        "connector_versions": {
            server["id"]: package["version"]
            for package in catalog.catalog("plugin")
            for server in package["asset"]["content"].get("mcp", [])
            if server["id"] in connectors
        },
    }


def _differences(before, after):
    def entries(value):
        value = {**value}
        for key in ("skills", "plugins"):
            if key in value:
                value[key] = {
                    item["id"] if isinstance(item, dict) else item.split("@")[0]: item
                    for item in value[key]
                }
        return value

    def compare(left, right, prefix=""):
        if left == right:
            return
        if isinstance(left, dict) and isinstance(right, dict):
            for key in sorted(left.keys() | right.keys()):
                yield from compare(left.get(key), right.get(key), f"{prefix}.{key}" if prefix else key)
        else:
            yield f"{prefix}: {canonical(left)} → {canonical(right)}"

    return list(compare(entries(before), entries(after)))


def check_basis(assets, identity, expected, *, catalog=None):
    actual = _basis(catalog, identity) if catalog is not None else basis(assets, identity)
    changed = _differences(expected, actual)
    if changed:
        raise Refusal("build_stale", f"The target base changed. Rebase the retained draft before testing or publishing. {'; '.join(changed)}")
    return actual


def check_mounts(assets, refs):
    from raqs.organization import ATTACHABLE

    identities = []
    for ref in refs:
        if not isinstance(ref, str) or "@" not in ref:
            raise Refusal("build_dependency", "Build mounts require exact id@version references")
        identity, version = ref.rsplit("@", 1)
        try:
            active = assets.active(identity)
        except Refusal as error:
            raise Refusal("build_dependency", f"The tested dependency {ref} is no longer available") from error
        if active["asset"]["kind"] not in ATTACHABLE:
            raise Refusal("build_dependency", f"{ref} is not a Skill or an installed Plugin")
        if active["version"] != version:
            raise Refusal("build_dependency", f"The tested dependency {ref} changed to {identity}@{active['version']}; validate the new configuration")
        if identity in identities:
            raise Refusal("build_dependency", "Select each mounted asset once")
        identities.append(identity)
    return identities


def fingerprint(body):
    fields = {key: body.get(key) for key in ("asset", "playbook", "role", "build_basis", "build_mounts")}
    if removed := body.get("build_mounts_remove"):
        fields["build_mounts_remove"] = removed
    return digest(fields)


def resolve_mounts(assets, basis, refs, remove=()):
    """Resolve one build's declared mounts from its retained organization base."""
    prior = tuple((basis.get("node") or {}).get("mounts", []))
    selected = check_mounts(assets, refs) if refs is not None else prior
    removals = set(remove)
    unknown = removals - set(prior)
    if unknown:
        raise Refusal("build_dependency", f"Cannot remove mounts absent from the retained target: {', '.join(sorted(unknown))}")
    if len(removals) != len(remove) or refs is not None and removals.intersection(selected):
        raise Refusal("build_dependency", "A mount can be removed once and cannot also be selected")
    installed = {ref.split("@", 1)[0] for ref in basis.get("plugins", [])}
    kept = [ref for ref in prior if ref not in removals and (ref in installed or ref in selected)]
    return tuple([*kept, *(ref for ref in selected if ref not in prior)])


def _memory_versions(catalog, identity, groups, at):
    from raqs.assets import USERCARD
    from raqs.memory_qualification import validity

    scopes = {("organization", ""), ("agent", identity), *(("subtree", group) for group in groups)}
    entries = {
        item["id"]: {"version": item["version"], "validity": validity(body, at)}
        for item in catalog.catalog("memory_entry")
        for body in [item["asset"]["content"]]
        if (body["reader"]["scope"], body["reader"]["owner"]) in scopes
    }
    entries[USERCARD] = catalog.entries.get(USERCARD, {}).get("version")
    return entries


def configuration(assets, identity, expected, mounts, *, mounts_remove=(), freeze=False, trial_id=None, proposal_id=None):
    """Resolve or recheck a Forge build's exact dependencies. Freeze and authority share one transaction."""
    from raqs.assets import playbook_id
    from raqs.organization import MOUNTABLE, ROOT, Node, Role, attached, mounted_skills

    with assets.store.transaction():
        at = time.time()
        catalog = assets.read_view()
        actual = check_basis(assets, identity, expected, catalog=catalog)
        declared = resolve_mounts(catalog, actual, mounts, mounts_remove)
        proposal = assets.proposal(proposal_id) if proposal_id else None
        if proposal:
            kind = proposal["body"]["asset"]["kind"]
            if (proposal["state"] != "draft"
                    or (kind, proposal["asset_id"]) not in (("agent", identity), ("playbook", playbook_id(identity)))):
                raise Refusal("build_trial", "That candidate does not belong to this Agent's trial")
            if kind == "agent" and (proposal["body"].get("build_basis") != expected or proposal["body"].get("build_mounts") != mounts or proposal["body"].get("build_mounts_remove", []) != list(mounts_remove)):
                raise Refusal("build_trial", "The trial must use the candidate's retained base and selected mounts")
            if kind == "playbook" and proposal["parent"] != actual["playbook"]:
                raise Refusal("build_stale", "The Playbook changed after this candidate was prepared")
        if not freeze and not trial_id:
            return {}
        installed = attached(catalog)
        node = Node.model_validate(actual["node"]) if actual["node"] else Node(parent=ROOT)
        candidate = node.model_copy(update={"mounts": declared})
        if proposal and proposal["body"].get("role"):
            candidate = candidate.model_copy(update={"role": Role.model_validate(proposal["body"]["role"])})
        skills = mounted_skills(candidate, [item for item in catalog.list() if item["kind"] in MOUNTABLE], installed)
        capture = {
            "identity": identity, "basis": actual, "direct": list(mounts), "skills": skills,
            "node": candidate.model_dump(mode="json"),
            "memory": _memory_versions(catalog, identity, actual["groups"], at),
            **({"mounts_remove": list(mounts_remove)} if mounts_remove else {}),
        }
        if trial_id:
            snapshot = assets.trial_record(trial_id)
            frozen = snapshot.get("build")
            if not frozen or snapshot["proposals"] != ([proposal_id] if proposal_id else []) or any(frozen.get(key) != capture.get(key) for key in ("identity", "basis", "direct", "skills", "mounts_remove")):
                raise Refusal("build_trial", "The trial snapshot belongs to a different Agent configuration; run the current draft again")
            changed = _differences(frozen["memory"], capture["memory"])
            if changed:
                raise Refusal("build_stale", f"The trial's readable memory changed. Run the retained draft again. {'; '.join(changed)}")
            return {}
        return {"trial_id": assets.trial([proposal_id] if proposal_id else [], {}, build=capture, at=at), "mounts": [skill["ref"] for skill in skills]}


def apply_bindings(assets, identity, body, reason, source):
    from raqs.organization import Role, Tree, current, edit

    tree, version = current(assets)
    node = tree.nodes[identity]
    changes = {}
    if body.get("role") is not None:
        changes["role"] = Role.model_validate(body["role"])
    if body.get("build_mounts") is not None or body.get("build_mounts_remove"):
        changes["mounts"] = resolve_mounts(assets, body["build_basis"], body.get("build_mounts"), body.get("build_mounts_remove", ()))
    changes = {key: value for key, value in changes.items() if getattr(node, key) != value}
    if changes:
        edit(assets, Tree(nodes={**tree.nodes, identity: node.model_copy(update=changes)}), version, reason, source=source)


def publish(app, build_id, asset_id, asset, record, rationale, *, parent_version, basis, mounts, playbook, role, reviewer, findings, mounts_remove=()):
    if asset.kind != "agent":
        raise Refusal("build_target", "This publication entry builds an Agent")
    if not reviewer.strip() or [row.get("task") for row in findings] != asset.content.get("samples") or not all(row.get("passed") is True for row in findings):
        raise Refusal("build_validation", "Every declared sample needs its own passing trial result")
    request_hash = digest({"asset_id":asset_id,"asset":asset.model_dump(mode="json"),"record":record,"rationale":rationale,"parent":parent_version,"basis":basis,"mounts":mounts,"playbook":playbook,"role":role,"reviewer":reviewer,"findings":findings, **({"mounts_remove": list(mounts_remove)} if mounts_remove else {})})
    with app.store.transaction():
        existing = app.store.db.execute("SELECT id FROM proposals WHERE task_id=? ORDER BY created", (build_id,)).fetchall()
        if existing:
            for row in existing:
                proposal = app.assets.proposal(row["id"])
                original = app.store.artifact(proposal["refs"][0])
                if proposal["asset_id"] != asset_id or original.get("publish_request_hash") != request_hash:
                    raise Refusal("build_operation", "This publication identity already records different inputs")
                published = next((event["body"] for event in app.store.events(row["id"]) if event["kind"] == "build_published"), None)
                if proposal["state"] == "adopted" and published:
                    return published
            raise Refusal("build_operation", "This publication identity has no completed adoption receipt")
        if mounts_remove and not record.get("trial_id"):
            raise Refusal("build_trial", "An explicit mount removal needs a trial of that configuration")
        configuration(app.assets, asset_id, basis, mounts, mounts_remove=mounts_remove, trial_id=record.get("trial_id"))
        proposal = app.assets.propose_build(build_id, asset_id, asset, {**record,"publish_request_hash":request_hash}, rationale, parent_version=parent_version, playbook=playbook, role=role, basis=basis, mounts=mounts, mounts_remove=mounts_remove)
        review = app.assets.record_review(proposal["proposal_id"], reviewer, findings, True)
        adopted = app.decide(proposal["proposal_id"], review, True)
        from raqs.organization import current

        after = app.assets.build_basis(asset_id)
        result = {"asset_id":asset_id,"version":adopted["version"],"playbook":after["playbook"],"organization":current(app.assets)[1],"mounts":list(mounts),"proposal_id":proposal["proposal_id"],"review_ref":review, **({"mounts_remove": list(mounts_remove)} if mounts_remove else {})}
        app.store.event(proposal["proposal_id"], "build_published", result)
        return result
