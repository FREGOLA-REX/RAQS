"""Asset and expert tools. Adoption remains outside the Agent tool catalog."""

import json
import re

from raqs.assets import SKILL_KINDS, learning_asset_schema, research_asset_schema
from raqs.contracts import AGENT_CAPABILITIES, AssetContent, Diagnosis, LearningRequest, Refusal, digest
from raqs.entries import apply, changes, of_asset
from raqs.evidence import bound_asset, overview
from raqs.instruction_text import check_learned_instruction_asset
from raqs.tools import ON_DEMAND, Tool, object_schema


def list_assets(ctx):
    from raqs.assets import model_projection

    return {
        "assets": [
            model_projection(ctx.store, ctx.task_id, a, ctx.grants.get("evidence_scope", "search"))
            for a in ctx.bound_assets
        ]
    }


def read_asset(ctx, asset_id):
    item = bound_asset(ctx.bound_assets, asset_id)
    if item is None:
        identity = asset_id.partition("@")[0]
        # An asset this study may create that has no version yet is not hidden, it does not exist: say so, so a study
        # writes the first rather than stopping on a refusal it reads as access (found on synth304, §304 L2).
        if identity in creatable(ctx) and not ctx.store.db.execute("SELECT 1 FROM assets WHERE id=? AND active=1", (identity,)).fetchone():
            raise Refusal("asset_new", f"{identity} has no version yet: this study may write its first one")
        raise Refusal("asset_grant", "Only exact task-bound asset identities/versions are visible")
    from raqs.assets import model_projection

    projection = model_projection(ctx.store, ctx.task_id, item, ctx.grants.get("evidence_scope", "search"))
    ctx.store.event(
        ctx.task_id,
        "asset_selected" if projection.get("representation") else "asset_consumed",
        {
            "id": item["id"],
            "version": item["version"],
            "via": "tool",
            "purpose": "diagnosis" if isinstance(ctx.request, LearningRequest) else "execution",
        },
    )
    # Learning changes a Playbook, a routing or a handoff by its entries, numbered as this version shows them (§44.4).
    shown = of_asset(item["asset"]) if projection is item else {}
    return {**projection, "entries": shown} if shown else projection


def propose_asset(ctx, asset_id, asset, evidence_refs, rationale, diagnosis_ref=None, distinct_from=(), placement=None, joint_with=None):
    """assets.propose. In a learning study a Playbook and the organization change by their entries and fields, through
    their own tools, so what a candidate does not name stays as it is (platform design §44.4)."""
    kind = (asset or {}).get("kind") if isinstance(asset, dict) else None
    if isinstance(ctx.request, LearningRequest) and kind in ("playbook", "organization"):
        raise Refusal("entry_edit", "Change an agent's Playbook with playbook.propose and the organization with organization.propose: by its entries, so what you do not name stays as it is")
    return propose(ctx, asset_id, asset, evidence_refs, rationale, diagnosis_ref, distinct_from, placement, joint_with=joint_with)


def propose(ctx, asset_id, asset, evidence_refs, rationale, diagnosis_ref=None, distinct_from=(), placement=None, notes=None, joint_with=None, playbook=None, role=None):
    if getattr(ctx.request, "round", None):
        raise Refusal("round_save", "An improvement round proposes nothing itself; its loop's settlement decides whether its result becomes a version")
    parent = bound_asset(ctx.bound_assets, asset_id)
    if parent:
        asset_id = parent["id"]
    elif "@" in asset_id:
        raise Refusal(
            "asset_grant", "The requested exact version is not bound; do not create a new identity from it"
        )
    findings = ()
    contents: set[str] = set()
    # Learning improves an agent's own assets (its Playbook, what it knows, the skills it uses), the user's UserCard as
    # a suggestion and how agents work together. An agent's definition (who it is, what it may do, its model) is the
    # user's, and strategies come from research and improvement loops (product decision 18, §39.1): refused whatever
    # the diagnosis says.
    # A new member is an agent learning proposes through member.propose, never an edit of one (§49.13).
    member = AssetContent.model_validate(asset).kind == "agent" and playbook is not None and not parent
    if isinstance(ctx.request, LearningRequest) and AssetContent.model_validate(asset).kind not in LEARNED and not member:
        raise Refusal(
            "asset_kind",
            "Learning proposes a memory entry, a UserCard suggestion, an agent's Playbook, a skill or an organization change; an agent's definition (who it is, what it may do, its model) is the user's. Name other changes in your answer",
        )
    if isinstance(ctx.request, LearningRequest):
        if not parent and asset_id not in ctx.request.new_asset_ids:
            raise Refusal(
                "asset_grant", "Learning edits only bound assets or explicitly authorized new identities"
            )
        if not diagnosis_ref:
            raise Refusal(
                "diagnosis_required", "Diagnose the editable source asset before drafting a candidate"
            )
        try:
            diagnosis = ctx.evidence(diagnosis_ref)
            meta = ctx.store.artifact_meta(diagnosis_ref)
        except Refusal as error:
            if error.code != "unknown_artifact":
                raise
            raise Refusal(
                "diagnosis_reference",
                "Use the whole artifact_id returned by learning.diagnose for this study, without a #finding fragment or content selector. A proposal#n identifies a historical finding to carry, not an editing grant. Separate candidates can use separate complete diagnoses; account for the other listed defects in each diagnosis's unexplained",
            ) from error
        if meta["task_id"] != ctx.task_id:
            raise Refusal(
                "diagnosis_owner",
                "Historical or shared diagnoses are evidence, not this task's editing permission",
            )
        actual_versions = [{"id": a["id"], "version": a["version"]} for a in ctx.bound_assets]
        if diagnosis.get("asset_versions") != actual_versions:
            raise Refusal(
                "diagnosis_version", "Diagnose the exact source-asset composition bound to this task"
            )
        findings = Diagnosis.model_validate({"findings": diagnosis["findings"]}).findings
        # A revision keeps the supported findings of the drafts it revises that it carries: they authorize what they
        # authorized in the draft (S1 run13 on r77, finding 169: the organization draft's mounts for another agent,
        # carried as the rule asks, were refused as unsupported, and the whole candidate with them).
        findings = (*findings, *carried_findings(ctx, findings))
        # A new member answers a finding about the organization's structure; the identity is new, so no finding names it.
        target = "organization" if member else asset_id
        editing = [
            finding
            for finding in findings
            if finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit" and target in finding.asset_ids
        ]
        if meta["kind"] != "diagnosis" or not editing:
            raise Refusal(
                "diagnosis_scope", "This source asset has no supported authorized editing direction"
            )
        # The kind of content decides where a change goes (platform design §39.2): the candidate must be the asset that
        # holds that kind of content.
        kind = AssetContent.model_validate(asset).kind
        kind = "skill" if kind in SKILL_KINDS else kind
        if not any(kind in PLACED[finding.content] for finding in editing):
            wanted = sorted({place for finding in editing for place in PLACED[finding.content]})
            raise Refusal(
                "placement_kind",
                f"The diagnosis says the content to change is {', '.join(sorted({finding.content for finding in editing}))}, which belongs in {' or '.join(wanted)}, not {'an' if kind[0] in 'aeiou' else 'a'} {kind}: a fact that holds across tasks is a memory entry, a practice for every task the agent's Playbook, a method for one kind of task a skill, and who reads what or how agents work together the organization",
            )
        contents = {finding.content for finding in editing}
        evidence_refs = [diagnosis_ref, *(ref for ref in evidence_refs if ref != diagnosis_ref)]
    elif not parent:
        try:
            ctx.assets.active(asset_id)
        except Refusal as error:
            if error.code != "asset_missing":
                raise
        else:
            raise Refusal("asset_grant", "Existing assets must be task-bound before an Agent edits them")
    candidate = AssetContent.model_validate(asset)
    if isinstance(ctx.request, LearningRequest):
        check_learned_instruction_asset(candidate, playbook)
    captured = []
    for ref in evidence_refs:
        content = ctx.evidence(ref)
        captured.append(
            ctx.store.put(
                {"source_ref": ref, "content": content},
                kind="evidence_projection",
                task_id=ctx.task_id,
                refs=[ref],
            )
        )
    if isinstance(ctx.request, LearningRequest) and candidate.kind == "playbook":
        playbook_target(ctx, asset_id)
    if isinstance(ctx.request, LearningRequest) and candidate.kind == "memory_entry":
        memory_target(ctx, parent, candidate, contents)
    if isinstance(ctx.request, LearningRequest) and candidate.kind == "usercard":
        usercard_target(asset_id, parent, candidate)
    if isinstance(ctx.request, LearningRequest) and candidate.kind == "organization":
        composition(ctx, parent, candidate, findings)
    if isinstance(ctx.request, LearningRequest) and candidate.kind in SKILL_KINDS and not parent:
        # A revision keeps the placement of the draft it revises unless it says otherwise.
        if placement is None:
            placement = next((found["body"].get("placement") for found in map(ctx.assets.proposal, ctx.request.revises) if found["asset_id"] == asset_id), None)
        placement = placed(ctx, placement)
    elif placement and not member:
        raise Refusal("placement_kind", "Only a new skill is placed; an improved one stays where it is mounted")
    if isinstance(ctx.request, LearningRequest):
        duplicates(ctx, asset_id, candidate, parent, distinct_from)
    package = ctx.request.package if isinstance(ctx.request, LearningRequest) else None
    if package:
        package_target(ctx, package, asset_id, candidate, parent, member, placement)
    proposed = ctx.assets.propose(
        ctx.task_id,
        asset_id,
        candidate,
        captured,
        rationale,
        parent_version=parent["version"] if parent else None,
        distinct_from=list(distinct_from),
        placement=placement,
        notes=notes,
        playbook=playbook,
        role=role,
    )
    if isinstance(ctx.request, LearningRequest):
        from raqs.joints import Joints

        joints = Joints(ctx.store)
        for revised in ctx.request.revises:
            if ctx.assets.proposal(revised)["asset_id"] == asset_id and revised != proposed["proposal_id"]:
                ctx.assets.supersede(revised, proposed["proposal_id"])
                joints.carry(revised, proposed["proposal_id"])
        if joint_with:
            joints.link(ctx.assets, proposed["proposal_id"], joint_with)
        # Every candidate of a package revision goes with the others it proposes (§302).
        if package:
            joints.join(ctx.assets, proposed["proposal_id"], f"revision:{ctx.task_id}", package.shadow)
    elif joint_with:
        raise Refusal("joint_partner", "Only learning proposes joint candidates")
    return proposed


def request_shared(ctx, asset_id, mechanism, suggestion, quotes, evidence_refs, applies=""):
    """shared.request (platform design §303): what a member's package revision found an asset other agents read needs,
    kept for the next consolidation of the shared assets instead of changed here."""
    from types import SimpleNamespace

    from raqs.capabilities.evolution import quoted_problems

    package = ctx.request.package if isinstance(ctx.request, LearningRequest) else None
    if not package:
        raise Refusal("shared_request", "A shared change request comes from a package revision; any other study proposes the change itself")
    if package.kind == "consolidation":
        raise Refusal("shared_request", "A consolidation proposes the change itself")
    try:
        current = ctx.assets.active(asset_id)
    except Refusal as error:
        from raqs.organization import ASSET_ID as ORGANIZATION

        # The organization is in force before its first edit, as the tree the platform starts from (§304).
        if asset_id != ORGANIZATION:
            raise Refusal("shared_request", f"{asset_id} is not an asset in force") from error
        current = {"version": None, "asset": {"kind": "organization"}}
    asset = current["asset"]
    if member_owns(ctx.actions, package, asset_id, asset["kind"], asset.get("content", {})):
        raise Refusal("shared_request", f"{asset_id} is this package's own: change it with a candidate")
    problems = quoted_problems(ctx, [SimpleNamespace(ref=item["ref"], text=item["text"]) for item in quotes])
    if problems:
        raise Refusal("shared_request_quotes", "; ".join(problems)[:1500])
    for ref in evidence_refs:
        ctx.evidence(ref)
    record = {"asset_id": asset_id, "version": current["version"], "kind": current["asset"]["kind"], "node": package.node, "mechanism": mechanism, "suggestion": suggestion, "applies": applies, "quotes": list(quotes), "evidence_refs": list(evidence_refs)}
    return {"request_id": ctx.store.put(record, kind="shared_request", scope="shared", task_id=ctx.task_id, refs=list(evidence_refs)), "asset_id": asset_id}


def shared_requests(store, limit: int = 200) -> list[dict]:
    """The shared change requests on record, newest first, each with the study that filed it (§303)."""
    rows = store.db.execute("SELECT id, task_id, created FROM artifacts WHERE kind='shared_request' ORDER BY created DESC LIMIT ?", (limit,)).fetchall()
    return [{"id": row["id"], "study": row["task_id"], "created": row["created"], **store.artifact(row["id"])} for row in rows]


def edits_of(asset: dict, parent: dict | None) -> int:
    """The entry edits a candidate makes (platform design §302): each entry of a Playbook's instructions added, revised
    or deleted; one for any other asset."""
    if asset["kind"] == "playbook":
        return len(changes(((parent or {}).get("content") or {}).get("instructions"), asset["content"]["instructions"]))
    return 1


def creatable(ctx) -> set[str]:
    """The identities a learning study may create: those its request names as new, and a member package's own Playbook
    or plugin agent's instructions, whose first version it may write (§302)."""
    from raqs.assets import playbook_id

    request = ctx.request if isinstance(ctx.request, LearningRequest) else None
    if request is None:
        return set()
    package = request.package
    own = {playbook_id(package.node), package.node} if package and package.kind == "member" and package.node else set()
    return {*request.new_asset_ids, *own}


def member_owns(app, package, asset_id, kind, content):
    """Recorded package scope is subject to current structural ownership."""
    from raqs.assets import playbook_id
    from raqs.organization import SERVICES, dependencies_of

    node = package.node
    if kind in {"organization", "usercard"}:
        return False
    if kind == "memory_entry":
        return content.get("reader") == {"scope": "agent", "owner": node}
    if kind == "playbook" and (asset_id != playbook_id(node) or node in SERVICES):
        return False
    if kind == "playbook" or kind in SKILL_KINDS:
        structure = dependencies_of(app.assets, asset_id)
        if structure["plugins"] or set(structure["readers"]) - {node}:
            return False
        if set(app.work_facts.readers([asset_id])[asset_id]) - {node}:
            return False
    return asset_id in {playbook_id(node), node, *package.own}


def package_target(ctx, package, asset_id, candidate, parent, member, placement=None):
    """A package revision changes only what it owns, within the entry edits its revision may make (platform design §302,
    §303). A member's package owns its member's private assets: its Playbook or plugin agent's instructions, its own
    memory, the skills only it reads (`own`, as the curator tells them from shared ones), and a new skill placed on it
    alone; what other agents read too is filed with shared.request for the next consolidation. A consolidation owns the
    shared assets it binds and the members' assets it adjusts, and may add new ones; it is the group layer's package
    (§304), so it also owns the organization's routing, roles, handoffs and mounts, method entries and the Planner's
    Playbook when the curator gives them to it in `own`."""
    if member:
        raise Refusal("package_scope", "A new member is a suggestion of its own (member.propose), not part of a package")
    if candidate.kind == "usercard":
        raise Refusal("package_scope", "The user's preferences are the user's to state, not part of a package")
    if candidate.kind == "organization" and package.kind != "consolidation":
        raise Refusal("package_shared", "How agents work together is the group's: file what it needs with shared.request, and the next consolidation changes it, judged on the work across members")
    if package.kind == "consolidation":
        own = asset_id in package.own or not parent
    else:
        node = package.node
        new_skill = candidate.kind in SKILL_KINDS and not parent and (placement or {}).get("nodes", [node]) == [node]
        own = new_skill or member_owns(ctx.actions, package, asset_id, candidate.kind, candidate.content)
    if not own:
        raise Refusal("package_shared", f"{asset_id} is read by other agents too: file what it needs with shared.request, and the next consolidation of the shared assets changes it once, judged on the agents that read it")
    earlier = 0
    for row in ctx.store.db.execute("SELECT asset_id, parent, body FROM proposals WHERE task_id=? AND state='draft' AND asset_id<>?", (ctx.task_id, asset_id)).fetchall():
        before = ctx.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (row["asset_id"], row["parent"])).fetchone() if row["parent"] else None
        earlier += edits_of(json.loads(row["body"])["asset"], json.loads(before["body"]) if before else None)
    made = edits_of(candidate.model_dump(), parent["asset"] if parent else None)
    if earlier + made > package.edits:
        raise Refusal("package_edits", f"Revision {package.revision} of this package may make {package.edits} entry edits across it; the other candidates make {earlier} and this one {made}. Keep the edits that answer the mechanisms with the most evidence, merge entries for one kind of work into one, and leave the rest for the next revision")


def propose_member(ctx, parent, name, role, instructions, capabilities, card, samples, reason, evidence_refs, rationale, mounts=(), diagnosis_ref=None, distinct_from=(), joint_with=None):
    """A new member, where the diagnosis places the cause in the organization's structure: work no member suits, that
    keeps going to general work units without what it needs (platform design §49.13). It goes under the agent that
    handed that work, reading skills that agent reads, asking for nothing that agent may not do; the user grants what
    it may do when adopting it. Existing agents' definitions stay the user's."""
    if not isinstance(ctx.request, LearningRequest):
        raise Refusal("member_learning", "Only learning proposes a new member")
    # A revision proposes under the identity of the member it revises; a first draft under the one the study may create.
    revised = next((found["asset_id"] for found in map(ctx.assets.proposal, ctx.request.revises) if found["body"]["asset"]["kind"] == "agent"), None)
    asset_id = revised or next((item for item in ctx.request.new_asset_ids if item.startswith("agent-")), None)
    if asset_id is None:
        raise Refusal("asset_grant", "This study may not create a member")
    name = str(name).strip()
    if not 2 <= len(name) <= 40:
        raise Refusal("member_name", "A member's name has 2 to 40 characters")
    taken = next((item for item in ctx.assets.catalog("agent") if item["asset"]["name"].strip().lower() == name.lower()), None)
    if taken:
        raise Refusal("member_name", f"{name} is the name of {taken['id']} on the roster")
    samples = [str(item).strip() for item in samples if str(item).strip()]
    if not 2 <= len(samples) <= 5 or not str((card or {}).get("summary", "")).strip():
        raise Refusal("member_card", "A member says in one sentence what it is for (card.summary) and gives 2 to 5 typical tasks (samples)")
    if not str(reason).strip():
        raise Refusal("member_place", "Say why it goes under that agent: the work it takes from it")
    asset = {
        "kind": "agent",
        "name": name,
        "scope": str(card["summary"]).strip(),
        "content": {"capabilities": sorted(set(capabilities)), "card": {"summary": str(card["summary"]).strip(), "tags": [str(tag).strip() for tag in card.get("tags", [])][:8]}, "samples": samples},
    }
    placement = {"nodes": [parent], "mounts": list(mounts), "reason": str(reason).strip()}
    return propose(ctx, asset_id, asset, evidence_refs, rationale, diagnosis_ref, distinct_from, placement, joint_with=joint_with, playbook=str(instructions).strip(), role=role)


# What learning proposes, and which asset holds each kind of content a diagnosis names (platform design §39.2).
LEARNED = frozenset({"skill", "playbook", "memory_entry", "usercard", "organization"})
PLACED = {
    "fact": {"memory_entry"},
    "preference": {"usercard"},
    # Every agent's practice is its Playbook's.
    "practice": {"playbook"},
    "method": {"skill"},
    # Who reads or is handed what: the organization, or a memory entry's reader (promotion).
    "access": {"organization", "memory_entry"},
    # Who gets which work and how a kind of work is split, handed along or checked back: roles and handoffs in the
    # organization, or a method entry (§55.2); the routing text is no longer written.
    "routing": {"organization", "memory_entry"},
    # Which members there are: the organization's lines and roles, or a new member (§49.13).
    "structure": {"organization", "agent"},
    None: set(),
}


def _learning_node(ctx, node: str, what: str):
    from raqs.organization import BUILDER, current

    tree, _ = current(ctx.assets)
    if node not in tree.nodes or node == BUILDER:
        raise Refusal("agent_boundary", f"{what} belongs to an agent in the organization; {node} is not one learning improves")


def playbook_target(ctx, asset_id):
    """A Playbook candidate is for an agent in the organization: the next version of its Playbook, or the first one, as
    the Research Assistant's is when learning gives it one."""
    if not asset_id.startswith("playbook-"):
        raise Refusal("asset_identity", "An agent's Playbook is playbook-<agent>: name the agent whose work the diagnosis places the cause in")
    _learning_node(ctx, asset_id.removeprefix("playbook-"), "A Playbook")


def propose_playbook(ctx, agent, edits, evidence_refs, rationale, diagnosis_ref=None, joint_with=None):
    """An agent's Playbook changed by its entries (platform design §44.4): the version this study binds, or an empty
    one for a first Playbook, with `edits` applied by number. Entries no edit names stay byte for byte."""
    from raqs.assets import PLAYBOOK_CHARS, playbook_id
    from raqs.organization import BUILT_IN

    asset_id = playbook_id(agent)
    playbook_target(ctx, asset_id)
    parent = bound_asset(ctx.bound_assets, asset_id)
    name = parent["asset"]["name"] if parent else BUILT_IN.get(agent) or ctx.assets.active(agent)["asset"]["name"]
    text = apply(parent["asset"]["content"]["instructions"] if parent else "", edits, PLAYBOOK_CHARS, f"{name}'s Playbook")
    playbook = {"kind": "playbook", "name": name, "scope": f"Working instructions of {name}", "content": {"instructions": text}}
    return propose(ctx, asset_id, playbook, evidence_refs, rationale, diagnosis_ref, joint_with=joint_with)


def memory_target(ctx, parent, candidate, contents=frozenset()):
    """A learned entry is for one agent, a project, or all research, as the diagnosis places it; whether its evidence
    supports that reach is the review's to judge, and the user decides. The host checks who may read it, that a learned
    entry does not pass for the user's words, and that an entry the user stated keeps saying so in its history: its next
    version is a correction or a clarification the user adopts, never an overwrite of what they said. An entry changed
    only for who reads it (access: a member's entry promoted to a project or to all research, §40.7) keeps its text."""
    reader = candidate.content["reader"]
    # Delegation learned for a kind of work is a method entry, in role terms (§55.2), never a fact about an agent.
    if contents == {"routing"} and candidate.content.get("type") != "method":
        raise Refusal("routing_entry", "Who gets which work and how it is split, handed along or checked back is a method entry (type method), in role terms")
    if candidate.content.get("type") == "method":
        from raqs.memory import method_check

        # Learning says which roles a method it writes depends on (§304, reader §7.6): [] when it holds whoever does the work.
        if "requires" not in candidate.content:
            raise Refusal("method_requires", "A learned method entry says which roles it depends on: requires, one to three role phrases in the words of the roles it needs, or [] when it holds whoever does the work")
        method_check(ctx.assets, candidate.content["text"], reader["scope"], candidate.content["requires"])
    elif candidate.content.get("requires"):
        raise Refusal("memory_requires", "Only a method entry depends on roles")
    if contents == {"access"}:
        unchanged = lambda content: {key: value for key, value in content.items() if key != "reader"}  # noqa: E731
        if not parent or unchanged(parent["asset"]["content"]) != unchanged(candidate.content) or parent["asset"]["content"]["reader"] == reader:
            raise Refusal("entry_access", "An entry changed for who reads it keeps its text and changes its reader; a change of what it says is a fact")
    if reader["scope"] == "agent":
        _learning_node(ctx, reader["owner"], "A memory entry")
    elif reader["scope"] == "project":
        try:
            if ctx.actions.projects.get(reader["owner"])["state"] != "active":
                raise Refusal("entry_reader", f"{reader['owner']} is not an active project")
        except Refusal as error:
            if error.code != "entry_reader":
                raise Refusal("entry_reader", f"No project {reader['owner']}") from error
            raise
    # A change of who reads an entry the user stated keeps their words and where they said them (finding 83: its readers
    # set back after the Memory Maintainer widened it); any other learned entry is not the user's.
    if "said" in candidate.content and contents != {"access"}:
        raise Refusal("entry_source", "A learned entry was not said by the user: leave out said; the evidence is the proposal's")


def usercard_target(asset_id, parent, candidate):
    """The UserCard holds what the user said about themselves (dhakami: changes are the user's or confirmed by them).
    Learning may suggest a line the user's own words in several requests support, or the update of one their later words
    changed; the user's adoption is the confirmation. Lines learning keeps keep their source; a new line has none."""
    from raqs.assets import USERCARD

    if asset_id != USERCARD:
        raise Refusal("asset_identity", "The UserCard is the asset usercard")
    kept = {line["id"]: line for line in (parent["asset"]["content"]["lines"] if parent else [])}
    for line in candidate.content["lines"]:
        if line["id"] in kept and line.get("said") != kept[line["id"]].get("said"):
            raise Refusal("usercard_source", "A line keeps where the user said it")
        if line["id"] not in kept and "said" in line:
            raise Refusal("usercard_source", "A suggested line was not said in one place: leave out said; the evidence is the proposal's")


def carried_findings(ctx, findings):
    """The supported findings of the drafts this study revises that a supported finding here carries, by their ids."""
    carried = {ref for finding in findings if finding.status == "supported" for ref in finding.carries}
    if not carried:
        return ()
    kept = []
    for proposal_id in getattr(ctx.request, "revises", ()) or ():
        answered = (ctx.assets.revision_brief(proposal_id) or {}).get("diagnosis") or {}
        for finding in answered.get("supported", []):
            if finding.get("id") in carried:
                body = {key: value for key, value in finding.items() if key != "id"}
                try:
                    kept.append(Diagnosis.model_validate({"findings": [body]}).findings[0])
                except ValueError:
                    continue
    return tuple(kept)


# Which fields of a node each kind of content may change (platform design §40.7). What is handed along is a line's
# handoff and who gets which work a report's role (§55.2): routing only loses entries those now say.
FIELDS = {"access": {"mounts", "handoff", "routing"}, "routing": {"routing", "handoff", "role"}, "structure": {"parent", "role"}}


def composition(ctx, parent, candidate, findings=()):
    """What learning may change in the organization (platform design §40): who is in the structure and on which line,
    each member's role, a coordinator's routing, a line's handoff, and which adopted skills an agent can read. Each
    changed field is one the diagnosis's content allows: access mounts and what is handed along, routing the routing
    and handoffs, structure lines and roles. Agents are neither added nor removed (one taken out of the structure stays
    on the roster); connectors are data access, the user's; Agent Builder's skills and an agent that reads every skill
    stay; and it changes the version in force now. Each skill given to or taken from an agent answers a supported
    finding at that agent: given where the skill was not present for it, taken where it was used to no good and, there
    alone, judged so often enough without ever helping."""
    from raqs.organization import ASSET_ID, BUILDER, Tree, check, current
    from raqs.work_facts import TRANSFER_OBSERVATIONS, WorkFacts

    if not parent or parent["id"] != ASSET_ID:
        raise Refusal("organization_binding", "Bind the organization (asset id organization) to propose how agents work together")
    in_force, version = current(ctx.assets)
    if version != parent["version"]:
        raise Refusal("organization_stale", "The organization changed since this study started; learn from the version in force")
    # The tree as it is in force (retired skills and agents out, agents adopted since in), not as last stored: the
    # learner cannot change members, so it must not inherit ones that are gone.
    try:
        before, after = in_force, Tree.model_validate(candidate.content)
    except ValueError as error:
        raise Refusal("organization_shape", str(error)[:600]) from error
    if set(before.nodes) != set(after.nodes):
        raise Refusal("organization_boundary", "Learning keeps the organization's agents: it adds and removes none (one out of the structure stays on the roster)")
    contents = {finding.content for finding in findings if finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit" and ASSET_ID in finding.asset_ids}
    allowed = set().union(*(FIELDS.get(content, set()) for content in contents))
    for name, node in after.nodes.items():
        was = before.nodes[name]
        kept = [field for field in ("connectors", "mount_all", "excluded") if getattr(node, field) != getattr(was, field)]
        if kept:
            raise Refusal("organization_boundary", f"Learning changes who is in the structure and on which line, roles, routing, handoffs and which skills an agent reads; {name}'s {', '.join(kept)} stay as they are")
        changed = [field for field in ("parent", "role", "routing", "handoff", "mounts") if getattr(node, field) != getattr(was, field)]
        restated = getattr(ctx.request, "restate", None) == name
        if restated and node.routing:
            raise Refusal("restate_incomplete", f"This study restates {name}'s routing: delete every entry once each has its home, so nothing of it is read twice")
        if "routing" in changed:
            from raqs.entries import split

            kept, before_entries = split(node.routing), split(was.routing)
            if any(entry not in before_entries for entry in kept):
                raise Refusal(
                    "routing_retired",
                    f"{name}'s routing is no longer written (platform design §55.2): say who owns a kind of work in a report's role, what goes along in that line's handoff, and how a kind of work is split, handed along or checked back in a method entry (memory_entry, type method). A routing entry those now say may be deleted",
                )
        beyond = [field for field in changed if field not in allowed]
        if beyond:
            wanted = sorted({content for content, fields in FIELDS.items() for field in beyond if field in fields})
            raise Refusal("organization_content", f"{name}'s {', '.join(beyond)} change only where the diagnosis supports {' or '.join(wanted)} content; it supports {', '.join(sorted(contents)) or 'none'}. Leave {name}'s {', '.join(beyond)} as in force and propose the rest, or support that content with a finding (a draft's finding this study carries counts)")
        given, taken = set(node.mounts) - set(was.mounts), set(was.mounts) - set(node.mounts)
        if not (given or taken):
            continue
        if name == BUILDER or was.mount_all:
            raise Refusal("organization_boundary", f"{name} keeps the skills it has: {'Agent Builder builds agents and reads no skills' if name == BUILDER else 'it reads every adopted skill'}")
        for skill in sorted(given | taken):
            wanted = ("not_present",) if skill in given else ("used_poorly", "used_ineffective")
            if not any(
                finding.owner == "asset" and finding.status == "supported" and finding.intervention == "edit"
                and {ASSET_ID, skill} <= set(finding.asset_ids) and finding.usage in wanted
                and (finding.node or "").split(">")[-1] == name
                for finding in findings
            ):
                raise Refusal(
                    "organization_scope",
                    f"{'Giving' if skill in given else 'Taking'} {skill} {'to' if skill in given else 'from'} {name} needs a supported finding at {name} naming the organization and {skill} with usage {' or '.join(wanted)}",
                )
            if skill in taken:
                judged = WorkFacts(ctx.store).judged_at(skill, name)
                if judged["effective"] or sum(judged.values()) < TRANSFER_OBSERVATIONS:
                    raise Refusal(
                        "organization_scope",
                        f"{skill} stays with {name}: it was judged {sum(judged.values())} time(s) in work {name} alone used it in, {judged['effective']} of them effective; taking it away needs at least {TRANSFER_OBSERVATIONS} such judgements and none effective",
                    )
    check(ctx.assets, after)


def placed(ctx, placement):
    """Where a new skill belongs: the agents whose work needs it, and why there. Checked to name agents in the
    organization; whether the reason matches the evidence is the review's to judge."""
    from raqs.organization import BUILDER, current

    if not placement or not placement.get("nodes") or not str(placement.get("reason", "")).strip():
        raise Refusal("placement_required", "Say where the new skill belongs: placement.nodes, the agents whose work needs it, and placement.reason, tied to where the cause arose")
    tree, _ = current(ctx.assets)
    nodes = list(dict.fromkeys(placement["nodes"]))
    unknown = [node for node in nodes if node not in tree.nodes or node == BUILDER]
    if unknown:
        raise Refusal("placement_nodes", f"Not agents a skill can go on: {', '.join(unknown)}")
    return {"nodes": nodes, "reason": str(placement["reason"]).strip()[:600]}


def propose_organization(ctx, changes, evidence_refs, rationale, diagnosis_ref=None, effect="", reroute=None, joint_with=None, retire=False):
    """The organization's next version: the tree in force (the version this study binds, as it stands now) with
    `changes` laid over it. `effect` is the one sentence the user reads in place of the routing (§40.1); `reroute` says
    where the work the cause concerns now goes, for the replay, and is needed to take out of the structure an agent
    that did work. `retire` also takes that agent off the roster when the user adopts the change, with its Playbook
    (platform design §49.13: retiring a member is proposed as a member is); a rollback of the agent brings it back."""
    from raqs.organization import ASSET_ID, BUILT_IN, Handoff, Role, asset, current, in_structure

    parent = bound_asset(ctx.bound_assets, ASSET_ID)
    if parent is None:
        raise Refusal("organization_binding", "Bind the organization (asset id organization) to propose how agents work together")
    if not str(effect).strip():
        raise Refusal("organization_effect", "Say in one sentence what changes for the user's work (effect), such as \"Cost questions go to Fee Checker\"")
    before = current(ctx.assets)[0]
    nodes = {name: node.model_dump(mode="json") for name, node in before.nodes.items()}
    for change in changes:
        name = change.get("node")
        if name not in nodes:
            raise Refusal("organization_node", f"{name} is not in the organization")
        node = dict(nodes[name])
        called = BUILT_IN.get(name, name)
        if "parent" in change:
            node["parent"] = change["parent"]
        if "routing" in change:
            node["routing"] = apply(node["routing"], change["routing"], 2000, f"{called}'s routing")
        if "role" in change:
            node["role"] = Role.model_validate(change["role"]).model_dump(mode="json")
        if "handoff" in change:
            if change["handoff"] is None:
                node["handoff"] = None
            else:
                was = node["handoff"] or {"brief": "", "returns": ""}
                edited = {field: apply(was[field], change["handoff"][field], 1000, f"the handoff to {called} ({field})") if change["handoff"].get(field) else was[field] for field in ("brief", "returns")}
                node["handoff"] = Handoff.model_validate(edited).model_dump()
        if change.get("give") or change.get("take"):
            taken = set(change.get("take") or ())
            node["mounts"] = [skill for skill in dict.fromkeys([*node["mounts"], *(change.get("give") or ())]) if skill not in taken]
        nodes[name] = node
    from raqs.organization import Tree

    try:
        tree = Tree.model_validate({"nodes": nodes})
    except ValueError as error:
        raise Refusal("organization_shape", str(error)[:600]) from error
    taken = sorted(name for name in tree.nodes if in_structure(before, name) and not in_structure(tree, name))
    if reroute:
        moved, to = reroute.get("from"), reroute.get("to")
        if moved not in tree.nodes or to not in tree.nodes or moved == to:
            raise Refusal("organization_reroute", "reroute names two different agents of the organization: from, who did the work, and to, who takes it")
        if not in_structure(tree, to) or tree.nodes[to].parent != before.nodes[moved].parent:
            raise Refusal("organization_reroute", f"{to} takes {moved}'s work only in the structure, under the agent that handed it")
        reroute = {"from": moved, "to": to}
    for name in taken:
        if (reroute or {}).get("from") != name:
            raise Refusal("organization_reroute", f"Taking {name} out of the structure says who takes its work: reroute {{from: {name}, to: ...}}")
    retired = None
    if retire:
        retired = (reroute or {}).get("from")
        if retired not in taken:
            raise Refusal("organization_retire", "retire takes off the roster the agent this change takes out of the structure, whose work reroute hands on")
        if retired in BUILT_IN or not str(retired).startswith("agent-") or ctx.assets.active(retired)["asset"]["kind"] != "agent":
            raise Refusal("organization_retire", f"{retired} is not a member the user's roster holds")
    notes = {"effect": str(effect).strip()[:240], **({"reroute": reroute} if reroute else {}), **({"retire": retired} if retired else {})}
    return propose(ctx, ASSET_ID, asset(tree).model_dump(), evidence_refs, rationale, diagnosis_ref, notes=notes, joint_with=joint_with)


def duplicates(ctx, asset_id, candidate, parent, distinct_from):
    """What the user would see twice, or again after saying no. A candidate for an identity that already waits for the
    user replaces that one only as its revision; one the user declined is never proposed again as it was; a new
    identity that covers much the same ground as an adopted, waiting or declined asset improves that one instead (or,
    for a declined one, answers the user's reason), unless the proposer names it in distinct_from and says in the
    rationale how they differ."""
    waiting = [key for key in ctx.assets.waiting(asset_id) if key not in ctx.request.revises and ctx.assets.proposal(key)["task_id"] != ctx.task_id]
    if waiting:
        raise Refusal("proposal_pending", f"{asset_id} already has a candidate waiting for the user ({', '.join(waiting)}); a learning study that revises it names it in revises, and its candidate replaces that one")
    for key in ctx.assets.declined([asset_id]):
        if digest(AssetContent.model_validate(ctx.assets.proposal(key)["body"]["asset"])) == digest(candidate):
            raise Refusal("proposal_declined", f"The user declined this exact change ({key}): {ctx.assets.declined_reason(key) or 'no reason given'}. Propose something that answers that, or nothing")
    if parent:
        return
    if candidate.kind == "agent":
        # A member the user asked for may already wait as an agent built in the conversation (Agent Builder) or by
        # another study, under a name that shares no words with this one: every waiting agent is the learner's to judge,
        # so the user is shown one member, not two (finding 112's rule change, at the test session's request).
        others = [
            item for item in ctx.assets.proposals("draft")
            if item["asset"]["kind"] == "agent" and item["asset_id"] != asset_id and item["asset_id"] not in set(distinct_from) and item["source"] != ctx.task_id
        ]
        if others:
            listed = "; ".join(f"{item['asset_id']}: {item['asset']['name']} — {item['asset']['scope']}" for item in others[:5])
            raise Refusal(
                "member_waiting",
                f"These agents wait for the user's decision: {listed}. If one of them is the member this work needs, it is answered: propose no second one and say so in the report. If this one does different work, name them in distinct_from and say in the rationale how it differs",
            )
    covered = [item for item in ctx.assets.similar(candidate, asset_id) if item["id"] not in set(distinct_from)]
    if covered:
        listed = "; ".join(f"{item['id']} ({item['state']}{', the user said: ' + item['reason'] if item.get('reason') else ''}): {item['name']} — {item['scope']}" for item in covered[:3])
        raise Refusal(
            "similar_asset",
            f"This covers much the same ground as {listed}. Improve that one instead (a learning study that binds it, or revises a waiting candidate), or, if this is genuinely different or answers why it was declined, name it in distinct_from and say in the rationale how.",
        )


def chart_image(ctx, artifact_id):
    """The verified backtest chart with its bounded numerical overview; the model reads the image itself."""
    import base64

    evidence = ctx.evidence(artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if meta["kind"] != "backtest" or evidence.get("split") != "search":
        raise Refusal("chart_scope", "Read a search backtest chart only")
    _, raw = ctx.store.chart_file(artifact_id, evidence)
    return {
        "artifact_id": artifact_id,
        "evidence_ref": artifact_id,
        "image": {"data": base64.b64encode(raw).decode(), "mimeType": "image/png"},
        "image_sha256": evidence["chart_sha256"],
        "numbers": overview(evidence),
    }


ENTRY_EDITS = {
    "type": "array",
    "minItems": 1,
    "maxItems": 12,
    "description": "Edits by entry: {op: add, after: n, text}, {op: revise, entry: n, text}, {op: delete, entry: n}",
    "items": {
        "type": "object",
        "properties": {"op": {"enum": ["add", "revise", "delete"]}, "entry": {"type": "integer", "minimum": 1}, "after": {"type": "integer", "minimum": 0}, "text": {"type": "string", "maxLength": 4000}},
        "required": ["op"],
    },
}


DATASET = re.compile(r"\bdata-[0-9a-f]{20}\b")


def learning_data(ctx, dataset, instrument=None):
    """What a dataset the captured work used holds, as the platform knows it: its span, its point-in-time attributes, and
    each stock's sessions without a bar, told apart as known nontradable or unexplained missing. Read-only and no measurement: a limit an
    agent stated about the data is checked here, never taken from its words (platform design §71.1)."""
    from raqs.capabilities.evolution import _text_of
    from raqs.evidence import read_dataset

    used = set()
    for ref in (*ctx.request.feedback_refs, *ctx.request.protect_refs):
        used |= set(DATASET.findall(_text_of(ctx.evidence(ref))))
    for task in ctx.request.source_tasks:
        named = (ctx.store.task(task) or {}).get("request", {}).get("dataset")
        if named:
            used.add(named)
    if dataset not in used:
        raise Refusal("learning_data", f"{dataset} is not a dataset the captured work used; those are: {', '.join(sorted(used)) or 'none'}")
    meta = ctx.datasets.metadata(dataset)
    # Enforce active-campaign AND inherited source-study search_end cutoffs so learning.data never leaks holdout
    # end dates, post-cutoff IPOs, or post-cutoff delisting events via uncapped datasets.facts() (W3-RQ9-P0-04).
    from raqs.capabilities.workspace import _active_dataset_cutoff
    from raqs.evidence import sanitize_dataset_metadata_for_cutoff
    from raqs.universe import dataset_clock_context

    cutoff_candidates: list[str] = []
    cut_region, cut_clock = dataset_clock_context(meta)
    active_end, active_reg, active_clk = _active_dataset_cutoff(ctx, dataset, meta)
    if active_end:
        cutoff_candidates.append(str(active_end))
        if active_reg:
            cut_region = active_reg
        if active_clk is not None:
            cut_clock = active_clk
    try:
        exposed_family = set(ctx.datasets.exposure(dataset))
    except Exception:
        exposed_family = {dataset}
    for task_id in ctx.request.source_tasks:
        stask = ctx.store.task(task_id) or {}
        sreq = stask.get("request") or {}
        if sreq.get("dataset") in exposed_family:
            s_end = (sreq.get("protocol") or {}).get("search_end")
            if s_end:
                cutoff_candidates.append(str(s_end))
    effective_cutoff = min(cutoff_candidates) if cutoff_candidates else None
    if effective_cutoff is not None:
        _, _, vis_insts = sanitize_dataset_metadata_for_cutoff(
            ctx.datasets, dataset, effective_cutoff, region=cut_region, clock=cut_clock, require_nonempty=False
        )
        if instrument and instrument not in set(vis_insts):
            raise Refusal("sealed_evidence", f"{instrument} is not visible on or before active cutoff {effective_cutoff}")
        facts = ctx.datasets.facts(dataset, through=effective_cutoff, region=cut_region, clock=cut_clock)
        coverage = read_dataset(
            ctx.datasets, dataset, effective_cutoff, symbols=(instrument,) if instrument else ()
        )["coverage"]
    else:
        facts = ctx.datasets.facts(dataset)
        coverage = read_dataset(ctx.datasets, dataset, meta["end"], symbols=(instrument,) if instrument else ())["coverage"]
    stocks = coverage["instruments"]
    # One stock in full; the whole snapshot as counts, with the stocks that have any.
    per = stocks if instrument else [{"instrument": item["instrument"], "missing": len(item["missing_dates"]), "untradable": len(item.get("untradable_dates", []))} for item in stocks if item["missing_dates"] or item.get("untradable_dates")]
    result = {**facts, "coverage": {"sessions": coverage["calendar_observations"], "basis": coverage["calendar_basis"], "tradability_basis": coverage["tradability_basis"], "stocks": per}}
    ref = ctx.store.put(result, kind="learning_data", task_id=ctx.task_id, refs=[dataset])
    return {**result, "artifact_id": ref, "evidence_ref": ref}


def tools():
    string = {"type": "string"}
    refs = {"type": "array", "items": string, "minItems": 1, "maxItems": 8}
    return [
        Tool(
            "learning.data",
            "What a dataset the captured work used holds, from the platform: its span, its point-in-time attributes (trading status, ST, index membership, industry, market cap), the sessions on which stocks did not trade, and each stock's sessions without a bar, told apart as known nontradable or unexplained missing (one stock in full with instrument). Read-only, no measurement. Check here any limit of the data an agent stated before a finding rests on it, and quote this result.",
            object_schema({"dataset": {"type": "string", "description": "A data-… id the captured work used"}, "instrument": {"type": "string", "description": "One stock's dates in full"}}, ("dataset",)),
            learning_data,
            kinds=frozenset({"learning"}),
            inspection=True,
        ),
        Tool(
            "assets.list",
            "Discover task-bound Skills, methods, strategies and other exact learning asset versions.",
            object_schema({}),
            list_assets,
            inspection=True,
        ),
        Tool(
            "assets.read",
            "Read a task-bound asset and record actual consumption.",
            object_schema(
                {
                    "asset_id": {
                        "type": "string",
                        "description": "Exact task-bound id or id@version, copied from the task or assets.list.",
                    }
                },
                ("asset_id",),
            ),
            read_asset,
            inspection=True,
        ),
        Tool(
            "assets.propose",
            "Propose a versioned skill, memory_entry, or usercard; approval is separate. In learning, an agent's Playbook goes through playbook.propose and the organization through organization.propose.",
            object_schema(
                {
                    "asset_id": string,
                    "asset": learning_asset_schema(),
                    "evidence_refs": refs,
                    "rationale": string,
                    "diagnosis_ref": {
                        "type": "string",
                        "description": "Required for learning tasks: exact learning.diagnose artifact_id authorizing this editing direction.",
                    },
                    "distinct_from": {
                        "type": "array",
                        "items": string,
                        "maxItems": 5,
                        "description": "Similar existing or waiting assets this new one differs from; say how in the rationale. The user sees them with the candidate.",
                    },
                    "placement": {
                        "type": "object",
                        "description": "For a new skill: nodes, the agents whose work needs it (organization ids), and reason, why there, tied to where the cause arose.",
                        "properties": {"nodes": {"type": "array", "items": string, "minItems": 1, "maxItems": 6}, "reason": {"type": "string", "maxLength": 600}},
                        "required": ["nodes", "reason"],
                    },
                    "joint_with": {"type": "string", "description": "A candidate this study proposed on the other layer that fixes the cause only together with this one (an agent's own asset and the organization's): they are replayed, adopted and rolled back together."},
                },
                ("asset_id", "asset", "evidence_refs", "rationale"),
            ),
            propose_asset,
            "evolution",
            kinds=frozenset({"learning"}),
            deferred=ON_DEMAND,
        ),
        Tool(
            "assets.propose",
            "Propose a versioned strategy, optimizer, custom_method, or skill from research evidence; approval is separate.",
            object_schema(
                {
                    "asset_id": string,
                    "asset": research_asset_schema(),
                    "evidence_refs": refs,
                    "rationale": string,
                    "distinct_from": {
                        "type": "array",
                        "items": string,
                        "maxItems": 5,
                        "description": "Similar existing or waiting assets this new one differs from; say how in the rationale. The user sees them with the candidate.",
                    },
                },
                ("asset_id", "asset", "evidence_refs", "rationale"),
            ),
            propose_asset,
            "evolution",
            kinds=frozenset({"research"}),
            deferred=ON_DEMAND,
        ),
        Tool(
            "shared.request",
            "In a package revision, file what an asset other agents also read needs (a skill several agents read, a plugin's component, an entry a project, group or all research reads), instead of changing it here: the next consolidation of the shared assets reads every request for that asset together and changes it once, judged on the agents that read it. Give the mechanism it answers, the change you suggest, where it holds, and the decisive steps quoted verbatim from the work.",
            object_schema(
                {
                    "asset_id": {"type": "string", "description": "The shared asset's id, as the work's facts or assets.list name it"},
                    "mechanism": {"type": "string", "maxLength": 600, "description": "In what situation which agent did what wrong, that this asset's change answers"},
                    "suggestion": {"type": "string", "maxLength": 2000, "description": "The change you suggest to the asset, in its own terms"},
                    "applies": {"type": "string", "maxLength": 400, "description": "Where the change holds, and where it does not"},
                    "quotes": {"type": "array", "minItems": 1, "maxItems": 6, "items": object_schema({"ref": string, "text": string}, ("ref", "text"))},
                    "evidence_refs": refs,
                },
                ("asset_id", "mechanism", "suggestion", "quotes", "evidence_refs"),
            ),
            request_shared,
            "evolution",
            kinds=frozenset({"learning"}),
        ),
        Tool(
            "playbook.propose",
            "Propose the next version of an agent's Playbook by its entries (its paragraphs, numbered as assets.read shows them for the version this study binds): add a practice as a new entry after entry n (0 puts it first), revise the entry a correction belongs in, delete one the change makes wrong or redundant. Entries you do not name stay exactly as they are. Each entry is one paragraph and is named at most once. Needs a supported practice edit diagnosed at that agent.",
            object_schema(
                {
                    "agent": {"type": "string", "description": "The agent's id in the organization, such as research-assistant"},
                    "edits": ENTRY_EDITS,
                    "evidence_refs": refs,
                    "rationale": string,
                    "diagnosis_ref": {"type": "string", "description": "The learning.diagnose artifact_id whose supported Playbook edit authorizes this."},
                    "joint_with": {"type": "string", "description": "A candidate this study proposed on the other layer that fixes the cause only together with this one (an agent's own asset and the organization's): they are replayed, adopted and rolled back together."},
                },
                ("agent", "edits", "evidence_refs", "rationale", "diagnosis_ref"),
            ),
            propose_playbook,
            "evolution",
            kinds=frozenset({"learning"}),
        ),
        Tool(
            "organization.propose",
            "Propose the organization's next version: how agents work together. Each change names a node and sets, as the diagnosis's content allows: structure: its parent (its reporting line; null takes it out of the structure, it stays on the roster; a parent brings an agent out of the structure back in) or its role ({owns, notOwns}); routing: its routing (who gets which work, what is handed along, when to come back to the user) or its handoff ({brief, returns}: what its parent hands it and what it hands back; null removes it), each changed by its entries as for a Playbook, numbered as assets.read shows them (<node>.routing, <node>.handoff.brief, <node>.handoff.returns), so entries you do not name stay as they are; access: which adopted skills it reads: give (skill ids) where a finding at that agent, naming the organization and the skill, says usage not_present; take where it says used_poorly or used_ineffective and the skill was judged at least three times in work that agent alone used it in, never effective. A skill read but never selected needs a better description, not a new reader; a skill an agent needs only for some tasks can instead be handed along with those tasks (work_start skills), which is a routing change of the agent above. effect is the one sentence the user reads in place of the routing. reroute {from, to} says where the work the cause concerns now goes (from did it; to takes it, in the structure under the same agent); it is needed to take an agent that did work out of the structure. retire: true also takes that agent off the roster when the user adopts the change, with its Playbook (an agent the work no longer needs anywhere, whose work to now does); without it the agent stays on the roster. No agent is added here (a new member is member_propose); connectors, Agent Builder's skills and an agent that reads every skill stay as they are. Needs the organization bound and a supported organization edit diagnosed.",
            object_schema(
                {
                    "changes": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 12,
                        "items": {
                            "type": "object",
                            "properties": {
                                "node": string,
                                "parent": {"type": ["string", "null"], "description": "null takes the agent out of the structure"},
                                "role": {"type": "object", "properties": {"owns": {"type": "array", "items": string, "minItems": 1}, "notOwns": {"type": "array", "items": string, "minItems": 1}}, "required": ["owns", "notOwns"]},
                                "routing": ENTRY_EDITS,
                                "handoff": {"type": ["object", "null"], "description": "Edits of the line's brief and returns by their entries; null removes the handoff", "properties": {"brief": ENTRY_EDITS, "returns": ENTRY_EDITS}},
                                "give": {"type": "array", "items": string, "maxItems": 6, "description": "Adopted skills this agent reads from now on"},
                                "take": {"type": "array", "items": string, "maxItems": 6, "description": "Skills this agent no longer reads"},
                            },
                            "required": ["node"],
                        },
                    },
                    "evidence_refs": refs,
                    "rationale": string,
                    "diagnosis_ref": {"type": "string", "description": "The learning.diagnose artifact_id whose supported organization edit authorizes this."},
                    "effect": {"type": "string", "maxLength": 240, "description": "One sentence on what changes for the user's work, such as \"Cost questions go to Fee Checker\""},
                    "reroute": {"type": "object", "properties": {"from": string, "to": string}, "required": ["from", "to"]},
                    "retire": {"type": "boolean", "description": "Also take the agent reroute moves out of the structure off the roster on adoption, with its Playbook"},
                    "joint_with": {"type": "string", "description": "A candidate this study proposed on the other layer that fixes the cause only together with this one (an agent's own asset and the organization's): they are replayed, adopted and rolled back together."},
                },
                ("changes", "evidence_refs", "rationale", "diagnosis_ref", "effect"),
            ),
            propose_organization,
            "evolution",
            kinds=frozenset({"learning"}),
        ),
        Tool(
            "member.propose",
            "Propose a new member of the organization, only where the diagnosis places the cause in its structure (content structure, naming organization): work no member suits keeps going to general work units without what it needs, and no asset given to an existing member, no skill handed along and no agent brought back into the structure would do. It goes under the agent that handed that work (parent), reads skills that agent reads (mounts), and asks for no capability that agent lacks; the user grants what it may do. Its name says what it does; its role owns that work and nothing broader, overlaps no other report of that agent (no work with two owners) and says what stays with the agent above; its instructions are its first Playbook, standing practice from what the work needed, in the second person, read on every turn. When the agent above did that work itself by its own Playbook, propose that Playbook's change too and pair it here with joint_with.",
            object_schema(
                {
                    "parent": {"type": "string", "description": "The agent whose work it takes, in the organization's structure"},
                    "name": {"type": "string", "maxLength": 40},
                    "role": {"type": "object", "properties": {"owns": {"type": "array", "items": string, "minItems": 1, "maxItems": 5}, "notOwns": {"type": "array", "items": string, "minItems": 1, "maxItems": 5}}, "required": ["owns", "notOwns"]},
                    "instructions": {"type": "string", "maxLength": 4000},
                    "capabilities": {"type": "array", "items": {"type": "string", "enum": list(AGENT_CAPABILITIES)}, "maxItems": len(AGENT_CAPABILITIES)},
                    "card": {"type": "object", "properties": {"summary": {"type": "string", "maxLength": 240}, "tags": {"type": "array", "items": string, "maxItems": 6}}, "required": ["summary"]},
                    "samples": {"type": "array", "items": {"type": "string", "maxLength": 300}, "minItems": 2, "maxItems": 5},
                    "mounts": {"type": "array", "items": string, "maxItems": 8, "description": "Adopted skills the parent reads that this work reads every time"},
                    "reason": {"type": "string", "maxLength": 300, "description": "Why under that agent: the work it takes from it"},
                    "evidence_refs": refs,
                    "rationale": string,
                    "diagnosis_ref": {"type": "string", "description": "The learning.diagnose artifact_id whose supported structure finding authorizes this."},
                    "distinct_from": {"type": "array", "items": string, "maxItems": 5, "description": "Agents on the roster it might look like; say in the rationale how it differs."},
                    "joint_with": {"type": "string", "description": "The agent above's Playbook candidate this study proposed, when that agent did this work itself: they are adopted and rolled back together."},
                },
                ("parent", "name", "role", "instructions", "capabilities", "card", "samples", "reason", "evidence_refs", "rationale", "diagnosis_ref"),
            ),
            propose_member,
            "evolution",
            kinds=frozenset({"learning"}),
        ),
        Tool(
            "chart.inspect",
            "View an actual search backtest chart together with its numerical overview. Interpret shapes against the numbers; do not infer causality from shape alone.",
            object_schema({"artifact_id": string}, ("artifact_id",)),
            chart_image,
            requires=frozenset({"images"}),
            deferred=ON_DEMAND,
            inspection=True,
        ),
    ]
