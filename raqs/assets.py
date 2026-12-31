"""Versioned assets, candidate lineage, review and consumption: the one asset plane of the platform.

Skills, memory, strategies and the other learning objects, and the agents the user builds, share one lifecycle:
a proposal with its evidence, a separate review receipt for the exact candidate, adoption, rollback and retirement.
Candidates come from a learning study or from an agent build; the source is recorded with the proposal.
"""

from __future__ import annotations

import json
import re
import time

from raqs.contracts import (
    ACTIVE_ASSET_KINDS,
    RETIRED_ASSET_KINDS,
    AssetContent,
    Candidate,
    Refusal,
    SearchPolicySpec,
    canonical,
    digest,
)
from raqs.contracts import (
    SKILL_KINDS as _SKILL_KINDS,
)
from raqs.expressions import referenced_fields, validate
from raqs.instruction_text import (
    check_instruction_asset,
    check_instruction_text,
    check_instruction_tree,
    check_learned_instruction_asset,
)
from raqs.memory_qualification import MemoryQualification, qualification


def check_identity(asset_id):
    if not asset_id.strip() or "@" in asset_id:
        raise Refusal(
            "asset_identity", "Use a nonempty source identity; @ is reserved for an exact version reference"
        )


def _asset_content_schemas() -> dict[str, dict]:
    """Content schemas for the canonical active asset kinds (`ACTIVE_ASSET_KINDS`); zero retired kinds."""
    from raqs.tools import object_schema

    reference = object_schema({"path": {"type": "string", "minLength": 1, "description": "Relative to the package's references/ directory: use guide.md here; instructions read it as references/guide.md."}, "text": {"type": "string"}}, ("path", "text"))
    script = object_schema({"path": {"type": "string", "pattern": r"\.py$", "description": "Relative to the package's scripts/ directory: use check.py here; instructions refer to scripts/check.py."}, "text": {"type": "string", "minLength": 1}}, ("path", "text"))
    # A skill is a package: SKILL.md's body as its instructions, its reference files and its scripts.
    skill = object_schema(
        {"instructions": {"type": "string", "minLength": 1}, "references": {"type": "array", "items": reference, "maxItems": 50}, "scripts": {"type": "array", "items": script, "maxItems": 20}},
        ("instructions",),
    )
    return {
        "skill": skill,
        "strategy": Candidate.model_json_schema(),
        "optimizer": SearchPolicySpec.model_json_schema(),
        "agent": agent_schema(),
        "playbook": object_schema({"instructions": {"type": "string", "minLength": 1, "maxLength": PLAYBOOK_CHARS}}, ("instructions",)),
        "memory_entry": object_schema(
            {
                "text": {"type": "string", "minLength": 3, "maxLength": ENTRY_CHARS},
                "type": {"enum": list(ENTRY_TYPES)},
                "reader": object_schema({"scope": {"enum": list(READ_SCOPES)}, "owner": {"type": "string", "maxLength": 120}}, ("scope", "owner")),
                "said": {"type": "object", "description": "Where the user said it: conversation and call"},
                **MemoryQualification.model_json_schema()["properties"],
                # The Memory Maintainer's marks (platform design §49.9): `sources` keeps complete lossless historical
                # merge lineage, `support` records only constituents that provably endorse the active wording & kind,
                # and `conflict` marks a disagreement with another entry.
                "sources": {"type": "array", "items": {"type": "object"}},
                "support": {"type": "array", "items": {"type": "object"}},
                "merge_mode": {"enum": ["covering", "widened"]},
                "conflict": object_schema({"with": {"type": "string", "maxLength": 120}, "note": {"type": "string", "maxLength": 300}}, ("with", "note")),
                # A method entry's role condition (platform design §304): the roles it depends on, in role terms.
                "requires": {"type": "array", "maxItems": 3, "items": {"type": "string", "minLength": 3, "maxLength": 80}},
            },
            ("text", "type", "reader"),
        ),
        "usercard": object_schema(
            {
                "lines": {
                    "type": "array",
                    "maxItems": USERCARD_LINES,
                    "items": object_schema(
                        {"id": {"type": "string", "pattern": r"^u-[a-f0-9]{8}$"}, "type": {"enum": ["preference", "fact"]}, "text": {"type": "string", "minLength": 3, "maxLength": 300}, "said": {"type": "object"}},
                        ("id", "type", "text"),
                    ),
                }
            },
            ("lines",),
        ),
        "organization": {"type": "object", "required": ["nodes"]},
        "plugin": {"type": "object", "required": ["manifest", "skills", "agents"]},
        # A custom method for any study (platform design §53): its code, layer and description, and the checked record
        # strategies name it by.
        "custom_method": object_schema(
            {
                "layer": {"type": "string", "minLength": 1},
                "code": {"type": "string", "minLength": 20, "maxLength": 20000},
                "description": {"type": "string", "minLength": 1, "maxLength": 1000},
                "parameters": {"type": "object"},
                "artifact": {"type": "string", "pattern": r"^art-[0-9a-f]{24}$"},
            },
            ("layer", "code", "description", "artifact"),
        ),
    }


def asset_schema(kinds: tuple[str, ...] | None = None) -> dict:
    """Expose each active content shape (or a targeted subset) instead of asking a model to guess opaque payload keys."""
    from raqs.tools import object_schema, union_schema

    contents = _asset_content_schemas()
    selected = tuple(kinds) if kinds is not None else ACTIVE_ASSET_KINDS
    return union_schema(
        [
            object_schema(
                {
                    "kind": {"const": kind},
                    "name": {"type": "string", "minLength": 1},
                    "scope": {"type": "string", "minLength": 1},
                    "content": contents[kind],
                },
                ("kind", "name", "scope", "content"),
            )
            for kind in selected
        ]
    )


def learning_asset_schema() -> dict:
    """Compact schema for `LearningRequest` `assets.propose` (only skill, memory_entry, usercard; <= 5 KB, 3 branches)."""
    return asset_schema(("skill", "memory_entry", "usercard"))


def research_asset_schema() -> dict:
    """Compact schema for `ResearchRequest` `assets.propose` (only research-proposable asset kinds)."""
    return asset_schema(("strategy", "optimizer", "custom_method", "skill"))


# Limits of what is resident every turn (platform design §39.1, after dhakami UP-022).
PLAYBOOK_CHARS = 12000
# Kinds whose identity is their owner's: one Playbook per agent, one UserCard, one organization.
OWNED_ONCE = frozenset({"playbook", "usercard", "organization"})
# How what a research study may not bind reaches the work instead: agents and what they know come through the agent
# plane (their instructions, the organization, memory read each turn), never a study's binding.
REACHES_WORK = {
    "agent": "an agent does work when the work is started as that agent",
    "playbook": "an agent's Playbook reaches it as its instructions",
    "memory_entry": "a memory entry reaches every agent that may read it through memory each turn; to make sure a member uses it, say it in the brief",
    "usercard": "the user's preferences reach every agent each turn",
}


STUDY_BINDABLE_KINDS = frozenset({"skill", "strategy", "custom_method", "optimizer"})


def check_study_binding(bound: list[dict]) -> None:
    """Explicit allowlist gate: a research study may only bind skills, strategies, custom methods, and optimizers;
    everything else (including organization, plugin, agent, playbook, memory, and retired kinds) fails closed."""
    refused = []
    for item in bound:
        kind = item["asset"]["kind"]
        if kind not in STUDY_BINDABLE_KINDS:
            explanation = REACHES_WORK.get(kind, "it is not a bindable research asset kind")
            refused.append(f"{item['id']} is a {kind.replace('_', ' ')}: {explanation}")
    if refused:
        raise Refusal("asset_binding", "A study binds skills, strategies and methods only. " + "; ".join(refused) + ".")
ENTRY_CHARS = 1000
HEADLINE_CHARS = 120
APPLIES_CHARS = 300
USERCARD_LINES = 12
USERCARD_CHARS = 1500
# What a memory entry is, and who may read it: every agent, a project's work, or one agent and its units.
ENTRY_TYPES = ("fact", "decision", "pitfall", "lesson", "method")
READ_SCOPES = ("organization", "project", "agent", "subtree")
USERCARD = "usercard"


def playbook_id(node: str) -> str:
    """The identity of an agent node's Playbook: its working instructions, apart from its definition."""
    return f"playbook-{node}"


def _texts(minimum=0, maximum=None, pattern=None):
    item = {"type": "string", "minLength": 1, **({"pattern": pattern} if pattern else {})}
    return {"type": "array", "items": item, "minItems": minimum, **({"maxItems": maximum} if maximum else {})}


def role_schema() -> dict:
    """A member's role: what it owns in the organization and what it leaves to others. It lives on the agent's node
    (platform design §40.7); a build brings it beside the definition."""
    from raqs.tools import object_schema

    return object_schema({"owns": _texts(1), "notOwns": _texts(1)}, ("owns", "notOwns"))


def agent_schema() -> dict:
    """An agent definition as the agent plane drafts it: who the agent is and what it may do. Its working instructions
    are its Playbook and its role is its node's, both kept apart; its capability names are the agent plane's
    vocabulary."""
    from raqs.tools import object_schema

    texts = _texts
    return object_schema(
        {
            "capabilities": {**texts(), "uniqueItems": True},
            "model": object_schema(
                {"provider": {"type": "string"}, "modelId": {"type": "string"}, "thinking": {"type": "string"}},
                ("provider", "modelId", "thinking"),
            ),
            "card": object_schema({"summary": {"type": "string", "minLength": 1}, "tags": texts()}, ("summary", "tags")),
            "samples": texts(0, 5),
            "package": {"type": "string", "pattern": r"^plugin-"},
            "path": {"type": "string", "minLength": 1},
            "qualified": {"type": "string", "minLength": 1},
            "tools": {"type": "array", "items": {"type": "string"}},
            "not_run_tools": {"type": "array", "items": {"type": "string"}},
        },
        ("capabilities", "card", "samples"),
    )


# The kinds a skill has been stored as: "skill" now, "method" before skills were packages.
SKILL_KINDS = frozenset(_SKILL_KINDS)


def as_skill(asset: AssetContent, *, parent: dict | None = None) -> AssetContent:
    """Complete a skill body edit from its bound parent's package.

    An omitted attachment group is inherited. An explicit list replaces that group, including an empty list.
    Full package imports call this without a parent.
    """
    if asset.kind != "skill" or parent is None or parent["kind"] not in SKILL_KINDS:
        return asset
    inherited = {
        part: parent["content"][part] for part in ("references", "scripts")
        if part not in asset.content and part in parent["content"]
    }
    return asset.model_copy(update={"content": {**asset.content, **inherited}}) if inherited else asset


HARD_RETIRED_WRITE_KINDS = frozenset(RETIRED_ASSET_KINDS)


def _reject_retired_kind(asset: AssetContent) -> None:
    if asset.kind in HARD_RETIRED_WRITE_KINDS:
        raise Refusal(
            "asset_kind_retired",
            f"Asset kind {asset.kind!r} is retired and read-only; write active kinds ({', '.join(ACTIVE_ASSET_KINDS)}) instead",
        )


def check_content(asset: AssetContent):
    import jsonschema

    _reject_retired_kind(asset)
    # Check UserCard capacity BEFORE jsonschema.validate so overflow raises clean zero-plaintext `usercard_full`
    # instead of jsonschema echoing existing UserCard rows inside `asset_content`.
    if asset.kind == "usercard" and isinstance(asset.content, dict) and isinstance(asset.content.get("lines"), list):
        lines = asset.content["lines"]
        if len(lines) > USERCARD_LINES:
            raise Refusal("usercard_full", f"The UserCard holds at most {USERCARD_LINES} lines: replace or withdraw a line first")
        if all(isinstance(line, dict) and isinstance(line.get("text"), str) for line in lines):
            if sum(len(line["text"]) for line in lines) > USERCARD_CHARS:
                raise Refusal("usercard_full", f"The UserCard holds at most {USERCARD_CHARS} characters: replace or withdraw a line first")
    # An agent's definition says who it is and what it may do; the skills it uses are mounted in the organization.
    if asset.kind == "agent" and "assets" in asset.content:
        raise Refusal("asset_binding", "An agent's definition lists no skills: mount them on it in the organization")
    try:
        jsonschema.validate(asset.model_dump(mode="json"), asset_schema())
    except jsonschema.ValidationError as error:
        raise Refusal("asset_content", error.message[:600]) from error
    content = asset.content
    check_instruction_asset(asset)
    if asset.kind in SKILL_KINDS:
        if not isinstance(content.get("instructions"), str) or not content["instructions"].strip():
            raise Refusal("asset_content", "A skill needs substantive instructions in its SKILL.md")
        for part in ("references", "scripts"):
            paths = [item["path"] for item in content.get(part, [])]
            if len(set(paths)) != len(paths) or any(path.startswith("/") or ".." in path.split("/") for path in paths):
                raise Refusal("asset_content", f"A skill's {part} have unique paths inside the package")
    elif asset.kind == "strategy":
        candidate = Candidate.model_validate(content)
        for expression in (candidate.expression, *candidate.extra_features):
            validate(expression, referenced_fields(expression))
    elif asset.kind == "optimizer":
        SearchPolicySpec.model_validate(content)
    elif asset.kind == "custom_method":
        from raqs.custom_methods import LAYERS

        if content["layer"] not in LAYERS:
            raise Refusal("asset_content", f"A custom method is for one of these layers: {', '.join(LAYERS)}")
    elif asset.kind == "organization":
        from raqs.organization import Tree

        try:
            Tree.model_validate(content)
        except ValueError as error:
            raise Refusal("organization_shape", str(error)[:600]) from error
    elif asset.kind == "memory_entry":
        try:
            MemoryQualification.model_validate(qualification(content))
        except ValueError as error:
            raise Refusal("entry_qualification", "Memory needs timezone-aware ordered validity bounds and finite declared confidence with a substantive basis") from error
        if len(asset.name) > HEADLINE_CHARS or len(asset.scope) > APPLIES_CHARS:
            raise Refusal("entry_size", f"A memory entry's headline is at most {HEADLINE_CHARS} characters and where it holds at most {APPLIES_CHARS}")
        reader = content["reader"]
        if (reader["scope"] == "organization") != (not reader["owner"]):
            raise Refusal("entry_reader", "An entry every agent reads has no owner; a project's or an agent's names it")
    elif asset.kind == "usercard":
        lines = content["lines"]
        if len({line["id"] for line in lines}) != len(lines):
            raise Refusal("usercard_shape", "Each line of the UserCard has its own id")
        if sum(len(line["text"]) for line in lines) > USERCARD_CHARS:
            raise Refusal("usercard_full", f"The UserCard holds at most {USERCARD_CHARS} characters: replace or withdraw a line first")


def model_projection(store, task_id, item, scope="search"):
    if len(canonical(item)) <= 12000:
        return item
    asset = item["asset"]
    content = asset["content"]
    origin = {"id": item["id"], "version": item["version"], "kind": asset["kind"]}
    material = {"_asset_origin": origin}
    if asset["kind"] == "strategy":
        from raqs.candidates import summary

        candidate = Candidate.model_validate(content)
        material.update(
            candidate=candidate.model_dump(mode="json"),
            features=[candidate.expression, *candidate.extra_features],
        )
        preview = summary(candidate)
    elif "instructions" in content:
        text = content["instructions"]
        material["instruction_parts"] = [
            {
                "part": i // 4000 + 1,
                "character_start": i,
                "character_end": min(i + 4000, len(text)),
                "text": text[i : i + 4000],
            }
            for i in range(0, len(text), 4000)
        ]
        preview = {"instruction_characters": len(text), "parts": len(material["instruction_parts"])}
    else:
        material.update(content)
        preview = {
            key: len(value) if isinstance(value, (dict, list)) else value for key, value in content.items()
        }
    ref = store.put(
        material,
        kind="asset_materialization",
        scope=scope,
        task_id=task_id,
        refs=[f"{item['id']}@{item['version']}"],
    )
    return {
        "id": item["id"],
        "version": item["version"],
        "asset": {**asset, "content": preview},
        "representation": "selection_summary_only",
        "content_ref": ref,
        "candidate_ref": ref if asset["kind"] == "strategy" else None,
        "available_sections": [key for key in material if not key.startswith("_")],
        "reading": "Read actual material through artifact.read or resolve candidate_ref. This summary is not complete content consumption.",
    }


def recall_terms(text: str) -> set[str]:
    """Words of three or more Latin letters or digits, and pairs of adjacent Chinese characters."""
    text = text.lower()
    words = {word for word in re.findall(r"[a-z0-9_]{3,}", text)}
    for run in re.findall(r"[\u4e00-\u9fff]+", text):
        words.update(run[index : index + 2] for index in range(len(run) - 1))
    return words


# Words that say nothing about what an asset is for.
STOPWORDS = frozenset("the and for with what which when where how does this that these those its are was were from into onto than then they them their there have has had can could should would will your you our about before after".split())
# How much of the smaller of two descriptions (name and when to use) must be shared for them to cover the same ground.
SIMILAR = 0.6
# The evidence kind of a trial configuration (platform design §302).
TRIAL = "trial_configuration"
FROZEN_TRIAL = "trial-snapshot-v2"
LEGACY_MEMORY_KIND = "knowledge_entry"


def stored_asset_kind(kind: str) -> str:
    if kind == LEGACY_MEMORY_KIND:
        return "memory_entry"
    if kind == "method":
        return "skill"
    if kind == "helper":
        return "playbook"
    return kind


def stored_asset_view(asset: dict) -> dict:
    """Normalize immutable historical assets written before kind retirements (`knowledge_entry`, `method`, `helper`)."""
    raw_kind = asset["kind"]
    kind = stored_asset_kind(raw_kind)
    if kind == raw_kind:
        return asset
    content = asset.get("content") or {}
    if raw_kind == "method":
        content = {k: v for k, v in content.items() if k == "instructions" or (k in {"references", "scripts"} and v)}
    elif raw_kind == "helper":
        content = {"instructions": str(content.get("instructions") or "")}
    return {**asset, "kind": kind, "content": content}


class AssetReadView:
    """One consistent asset catalog for resolving an organization's assembly."""

    def __init__(self, entries: dict[str, dict], *, at: float | None = None, build: dict | None = None):
        self.entries = entries
        self.at = at
        self.build = build

    def active(self, identity: str) -> dict:
        if identity not in self.entries:
            raise Refusal("asset_missing", identity)
        return self.entries[identity]

    def list(self) -> list[dict]:
        return [
            {"id": item["id"], "version": item["version"], **{key: item["asset"][key] for key in ("name", "kind", "scope")}}
            for item in self.entries.values()
        ]

    def catalog(self, kind: str) -> list[dict]:
        return [item for item in self.entries.values() if item["asset"]["kind"] == kind]


def meaningful(text: str) -> set[str]:
    return recall_terms(text) - STOPWORDS


def standing(state: str, reviews: list[dict], revision: dict) -> str:
    """Where a candidate stands as the user sees it. A draft is being prepared until the platform's checks pass it, then
    waits for the user; one the checks did not pass, with no refinement under way, is not offered, and the user can still
    adopt it."""
    if state != "draft":
        return {"adopted": "adopted", "rejected": "declined", "superseded": "replaced"}[state]
    if reviews and reviews[-1]["passed"]:
        return "waiting"
    return "not_offered" if reviews and not revision["running"] else "preparing"


class Assets:
    def __init__(self, store):
        self.store = store

    def active(self, asset_id: str) -> dict:
        row = self.store.db.execute("SELECT * FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone()
        if row is None:
            raise Refusal("asset_missing", asset_id)
        body = json.loads(row["body"])
        if digest(body) != row["version"]:
            raise Refusal("asset_changed", asset_id)
        return {
            "id": row["id"],
            "version": row["version"],
            "parent": row["parent"],
            "created": row["created"],
            "asset": stored_asset_view(body),
        }

    def similar(self, asset: AssetContent, exclude: str) -> list[dict]:
        """Adopted assets, candidates waiting for the user and candidates the user declined, of the same family as
        `asset` (skills, agents, or memory entries), whose name and when-to-use (an entry's headline and where it
        holds) cover much the same ground: what a new identity would duplicate, or propose again. A declined one carries
        the user's reason. An agent's Playbook, the UserCard and the organization are one per owner, so nothing
        duplicates them: two agents' Playbooks read alike by name ("Working instructions of ...") and are not the same."""
        if asset.kind in OWNED_ONCE:
            return []
        family = SKILL_KINDS if asset.kind in SKILL_KINDS else {asset.kind}
        mine = meaningful(f"{asset.name} {asset.scope}")
        if not mine:
            return []
        found = {}
        others = [(item["id"], item["name"], item["scope"], "adopted", None) for item in self.list() if item["kind"] in family]
        for row in self.store.db.execute("SELECT id, asset_id, state, body FROM proposals WHERE state IN ('draft','rejected')"):
            body = json.loads(row["body"])["asset"]
            if body["kind"] in family:
                declined = row["state"] == "rejected"
                others.append((row["asset_id"], body["name"], body["scope"], "declined" if declined else "waiting", self.declined_reason(row["id"]) if declined else None))
        for key, name, scope, state, reason in others:
            theirs = meaningful(f"{name} {scope}")
            shared = mine & theirs
            score = len(shared) / min(len(mine), len(theirs)) if theirs else 0
            if key != exclude and len(shared) >= 2 and score >= SIMILAR and score > found.get(key, {}).get("score", 0):
                found[key] = {"id": key, "name": name, "scope": scope, "state": state, "score": round(score, 2), **({"reason": reason} if state == "declined" else {})}
        return sorted(found.values(), key=lambda item: -item["score"])

    def declined_reason(self, proposal_id: str) -> str:
        """Why the user declined a candidate, in their words; empty when they gave none."""
        reasons = [event["body"].get("reason", "") for event in self.store.events(proposal_id) if event["kind"] == "proposal_declined"]
        return reasons[-1] if reasons else ""

    def declined(self, asset_ids: list[str], limit: int = 5) -> list[str]:
        """Candidates the user declined for these assets since each was last adopted, newest first: what a learning
        study for them must not propose again unless it answers the reason."""
        found = []
        activations = self.activations()
        taken_back_ids = {
            row["task_id"]
            for row in self.store.db.execute("SELECT DISTINCT task_id FROM events WHERE kind='proposal_taken_back'")
        }
        for asset_id in dict.fromkeys(asset_ids):
            adopted = self.store.db.execute(
                """
                SELECT MAX(COALESCE(decided, created))
                FROM proposals
                WHERE asset_id=? AND state='adopted' AND review IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM events e WHERE e.task_id=proposals.id AND e.kind='proposal_taken_back'
                  )
                """,
                (asset_id,),
            ).fetchone()[0] or 0
            activated = max(
                (
                    item["at"]
                    for item in activations
                    if item["asset_id"] == asset_id
                    and item["reviewed"]
                    and item.get("proposal_id") not in taken_back_ids
                ),
                default=0,
            )
            cutoff = max(adopted, activated)
            found += [
                (row["ts"], row["id"])
                for row in self.store.db.execute(
                    "SELECT id, COALESCE(decided, created) AS ts FROM proposals WHERE asset_id=? AND state='rejected' AND COALESCE(decided, created)>?",
                    (asset_id, cutoff),
                )
            ]
        return [key for _, key in sorted(found, reverse=True)[:limit]]

    def declined_brief(self, proposal_id: str) -> dict:
        """A declined candidate as a learning study reads it: what it proposed, why, and why the user declined it."""
        proposal = self.proposal(proposal_id)
        return {"proposal_id": proposal_id, "asset_id": proposal["asset_id"], "asset": proposal["body"]["asset"], "rationale": proposal["body"]["rationale"], "reason": self.declined_reason(proposal_id) or "No reason given"}

    def waiting(self, asset_id: str) -> list[str]:
        """Candidates for `asset_id` that wait for the user's decision."""
        return [row["id"] for row in self.store.db.execute("SELECT id FROM proposals WHERE asset_id=? AND state='draft' ORDER BY created", (asset_id,))]

    def resolve(self, ref: str) -> dict:
        """Pin an active or explicitly requested historical version at admission."""
        asset_id, separator, version = ref.partition("@")
        if not separator:
            return self.active(asset_id)
        row = self.store.db.execute(
            "SELECT * FROM assets WHERE id=? AND version=?", (asset_id, version)
        ).fetchone()
        if row is None:
            raise Refusal("asset_version", ref)
        body = json.loads(row["body"])
        if digest(body) != version:
            raise Refusal("asset_changed", ref)
        return {"id": asset_id, "version": version, "parent": row["parent"], "created": row["created"], "asset": stored_asset_view(body)}

    def list(self) -> list[dict]:
        return self.read_view().list()

    def catalog(self, kind: str) -> list[dict]:
        """Active versions of one kind with their full content, for the agent plane to assemble from."""
        return self.read_view().catalog(kind)

    def history(self, asset_id: str) -> dict:
        """Every version of one identity, newest first, and which one is active (none once retired)."""
        rows = self.store.db.execute(
            "SELECT * FROM assets WHERE id=? ORDER BY created DESC", (asset_id,)
        ).fetchall()
        if not rows:
            raise Refusal("asset_missing", asset_id)
        # Where each version came from: the source (a study, a learning study or an agent build) of the adopted proposal
        # whose candidate it is.
        adopted = self.store.db.execute("SELECT task_id, body FROM proposals WHERE asset_id=? AND state='adopted' ORDER BY created", (asset_id,)).fetchall()
        sources = {digest(json.loads(p["body"])["asset"]): p["task_id"] for p in adopted}
        # Why each version was made, in the words its writer gave (the user's edit, a plugin, a learned candidate).
        reasons = {digest(json.loads(p["body"])["asset"]): json.loads(p["body"]).get("rationale", "") for p in adopted}
        return {
            "id": asset_id,
            "active": next((r["version"] for r in rows if r["active"]), None),
            "versions": [
                {"version": r["version"], "parent": r["parent"], "created": r["created"], "active": bool(r["active"]), "asset": stored_asset_view(json.loads(r["body"])), "source": sources.get(r["version"]), "reason": reasons.get(r["version"])}
                for r in rows
            ],
        }

    def recall(self, text: str, kinds: tuple[str, ...], limit: int = 5, ids: frozenset[str] | None = None, proposal_id: str | None = None, retrieval=None, thorough: bool = True, diagnostics: dict | None = None, use_hints: bool = False) -> list[dict]:
        """Active assets of `kinds` that `text` is about, best first, as the retrieval core ranks them (§69 step 3):
        name, scope and content, and an agent's role from the organization. `ids` limits recall to what an agent has
        mounted; a replay's candidate is read in place of the version it replaces. Cards only; the content is read on
        demand. A turn's recommendation is quick (`thorough` false). When `use_hints` is True, skill recall also
        projects version-keyed derived trigger examples and attaches applicability boundaries to returned cards."""
        if diagnostics is not None:
            diagnostics.update({"degraded": False})
        if not recall_terms(text):
            return []
        # Asking for a skill under any of its names finds skills, whatever form they were stored in.
        kinds = tuple(set(kinds) | SKILL_KINDS) if set(kinds) & SKILL_KINDS else kinds
        snapshot = self.read_view(proposal_id) if proposal_id else None
        if ids is None:
            view = snapshot or self.read_view()
            offered = [view.active(item["id"]) for item in view.build["skills"]] if view.build else list(view.entries.values())
        else:
            offered = []
            for ref in sorted(ids):
                try:
                    item = self.resolve_trial(ref, proposal_id)
                except Refusal:
                    if "@" in ref:
                        raise
                    continue
                offered.append({"id": item["id"], "version": item["version"], "asset": item["asset"]})
        offered = [item for item in offered if item["asset"]["kind"] in kinds]
        if not offered:
            return []
        adapter = AssetAdapter(self, offered, snapshot=snapshot, use_hints=use_hints)
        if retrieval is None:
            from raqs.retrieval import Retrieval

            retrieval = Retrieval(self.store, mode="lexical")
        if snapshot is not None:
            order, health = retrieval.ranked_snapshot(adapter, text, thorough=thorough, limit=max(30, limit))
        else:
            order, health = retrieval.ranked(adapter, text, set(adapter.offered), thorough=thorough, limit=max(30, limit))
        if diagnostics is not None:
            diagnostics.update({key: health[key] for key in ("mode", "paths", "degraded") if key in health})
        top_keys = order[:limit]
        hints_by_ref: dict[str, dict] = {}
        if use_hints and top_keys:
            from raqs import skill_hints

            hints_by_ref = skill_hints.get_many(self.store.db, top_keys)
        cards = []
        for position, key in enumerate(top_keys):
            item = adapter.offered[key]
            asset = item["asset"]
            first = str(asset["content"].get("instructions") or asset["scope"]).strip().splitlines()[0][:160]
            card = {"ref": key, "name": asset["name"], "kind": asset["kind"], "scope": asset["scope"], "summary": first, "score": len(order) - position}
            hint = hints_by_ref.get(key)
            if hint and hint["boundaries"]:
                card["boundaries"] = list(hint["boundaries"])
            cards.append(card)
        return cards

    def resolve_trial(self, ref: str, proposal_id: str | None = None) -> dict:
        """A host-owned trial reads, for an exact reference, the candidate its preview holds at that version. It does
        not install, activate or change the version an ordinary reader sees."""
        if proposal_id:
            trial = self.trial_record(proposal_id) if proposal_id.startswith("art-") else None
            identity, _, version = ref.partition("@")
            if trial and trial.get("schema") == FROZEN_TRIAL:
                item = self._overlay(proposal_id, trial, identity=identity).get(identity)
                build = trial.get("build")
                mounted = build is None or any(card["id"] == identity for card in build["skills"])
                if item is None or (version and item["version"] != version) or (item["asset"]["kind"] in SKILL_KINDS and not mounted):
                    raise Refusal("trial_scope_miss", f"{ref} is outside the frozen trial")
                return item
            item = self._overlay(proposal_id, trial, identity=identity).get(identity)
            if item is not None and item["version"] == version:
                return item
        return self.resolve(ref)

    def trial(self, proposals: list[str], versions: dict[str, str | None], *, baseline: str | None = None, build: dict | None = None, at: float | None = None) -> str:
        """A trial configuration (platform design §302): what a host-owned trial reads in place of the assets in force.
        Each asset of `versions` is read at that version of its history, or as absent (None); then each proposal's
        candidate stands in for its asset. Immutable and content-addressed; a reader takes its id where it takes one
        candidate's proposal."""
        with self.store.transaction():
            candidate_versions = {}
            for proposal_id in proposals:
                pinned = self.proposal(proposal_id)["body"].get("candidate", {}).get("versions", {})
                if any(key in candidate_versions and candidate_versions[key] != version for key, version in pinned.items()):
                    raise Refusal("trial_baseline", "The candidates pin incompatible workspace versions")
                candidate_versions.update(pinned)
            if baseline:
                original = self.trial_record(baseline)
                if original.get("schema") != FROZEN_TRIAL or original.get("proposals") or original.get("build"):
                    raise Refusal("trial_baseline", "A comparison must fork from a frozen catalog without candidates or a build")
                active, at = original["versions"], original["at"]
            else:
                active = dict(self.store.db.execute("SELECT id,version FROM assets WHERE active=1").fetchall())
            for key, version in candidate_versions.items():
                if (key in versions or baseline) and versions.get(key, active.get(key)) != version:
                    raise Refusal("trial_baseline", "A trial cannot replace a candidate's exact workspace reference")
            versions = {**versions, **candidate_versions}
            for asset_id, version in versions.items():
                if version is not None:
                    self.resolve(f"{asset_id}@{version}")
            return self.store.put({
                "schema": FROZEN_TRIAL, "at": time.time() if at is None else at, "proposals": sorted(set(proposals)),
                "versions": {**active, **versions}, **({"build": build} if build else {}),
                **({"baseline": baseline} if baseline else {}),
            }, kind=TRIAL, scope="shared", refs=[baseline] if baseline else [])

    def trial_record(self, preview: str) -> dict:
        if not preview.startswith("art-") or self.store.artifact_meta(preview)["kind"] != TRIAL:
            raise Refusal("trial_missing", f"{preview} is not a trial configuration")
        return self.store.artifact(preview)

    def _overlay(self, preview: str, body: dict | None, *, identity: str | None = None) -> dict[str, dict | None]:
        if body is None:
            return self._candidates(preview)
        found: dict[str, dict | None] = {}
        versions = body["versions"] if identity is None else {identity: body["versions"].get(identity)}
        for asset_id, version in versions.items():
            found[asset_id] = None if version is None else self.resolve(f"{asset_id}@{version}")
        for proposal_id in body["proposals"]:
            found |= self._candidates(proposal_id)
        return found

    def read_view(self, preview: str | None = None) -> AssetReadView:
        """Read a catalog from current assets or the exact immutable records named by a trial."""
        trial = self.trial_record(preview) if preview and preview.startswith("art-") else None
        frozen = trial is not None and trial.get("schema") == FROZEN_TRIAL
        entries = {} if frozen else {
            row["id"]: {"id": row["id"], "version": row["version"], "parent": row["parent"],
                        "created": row["created"], "asset": stored_asset_view(json.loads(row["body"]))}
            for row in self.store.db.execute("SELECT * FROM assets WHERE active=1 ORDER BY id")
        }
        if preview:
            entries.update(self._overlay(preview, trial))
        return AssetReadView({key: item for key, item in sorted(entries.items()) if item is not None},
                             at=trial["at"] if frozen else None, build=trial.get("build") if frozen else None)

    def _candidates(self, proposal_id: str) -> dict[str, dict]:
        """A proposal's candidate by its asset id; a plugin build's candidate (§210.6) holds a package, each component at
        its version."""
        proposal = self.proposal(proposal_id)
        held = proposal["body"].get("candidate", {}).get("components")
        assets = held if held is not None else {proposal["asset_id"]: proposal["body"]["asset"]}
        return {identity: {"id": identity, "version": digest(asset), "created": None, "asset": stored_asset_view(asset)} for identity, asset in assets.items()}

    def seed(self, asset_id: str, asset: AssetContent):
        """Explicit operator installation, never exposed as an Agent tool."""
        _reject_retired_kind(asset)
        asset = as_skill(asset)
        check_identity(asset_id)
        check_content(asset)
        if self.store.db.execute("SELECT 1 FROM assets WHERE id=?", (asset_id,)).fetchone():
            raise Refusal("asset_exists", "Use a proposal or explicit rollback for existing assets")
        version = digest(asset)
        self.store.db.execute(
            "INSERT INTO assets VALUES(?,?,?,?,?,?)",
            (asset_id, version, canonical(asset), None, 1, time.time()),
        )
        self.store.db.commit()
        return self.active(asset_id)

    def edit_by_user(self, asset_id: str, asset: AssetContent, parent_version: str | None, reason: str, source: str = "user", *, replace_package: bool = False) -> dict:
        """The user's own change to an asset they own (product decision 1): no review, in force at once as the next
        version, recorded as an adopted proposal whose source is the user so the history says where it came from.
        `source` names another direct writer, such as the platform's own migration."""
        check_identity(asset_id)
        if not reason.strip():
            raise Refusal("edit_reason", "Say what the change is")
        with self.store.transaction():
            current = self.store.db.execute("SELECT version,body FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone()
            parent = current[0] if current else None
            if parent != parent_version:
                raise Refusal("asset_stale", "Someone changed this since you loaded it; reload and apply your change again")
            _reject_retired_kind(asset)
            asset = as_skill(asset, parent=json.loads(current["body"]) if current and not replace_package else None)
            check_content(asset)
            version = digest(asset)
            if parent == version:
                return {"asset_id": asset_id, "version": version, "unchanged": True}
            body = {"asset": asset.model_dump(), "rationale": reason}
            key = "proposal-" + digest({"task": source, "id": asset_id, "parent": parent, "body": body})[:20]
            now = time.time()
            self.store.db.execute(
                "INSERT OR IGNORE INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created,decided) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (key, source, asset_id, parent, canonical(body), canonical([source]), "adopted", None, now, now),
            )
            self.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (asset_id,))
            # A rollback can bring back an earlier identical version; re-activate it instead of inserting a duplicate.
            if self.store.db.execute("SELECT 1 FROM assets WHERE id=? AND version=?", (asset_id, version)).fetchone():
                self.store.db.execute("UPDATE assets SET active=1 WHERE id=? AND version=?", (asset_id, version))
            else:
                self.store.db.execute("INSERT INTO assets VALUES(?,?,?,?,?,?)", (asset_id, version, canonical(asset), parent, 1, now))
            self._activation(asset_id, version, parent, source, reason, reviewed=False, proposal_id=key, at=now, kind="direct_edit")
        return {"asset_id": asset_id, "version": version, "parent_version": parent}

    def _activation(self, asset_id, version, parent, source, reason, *, reviewed, proposal_id=None, at=None, kind=None):
        """Record each activation inside its owner's transaction with exact proposal linkage and timestamp."""
        stamp = time.time() if at is None else at
        body = {
            "id": asset_id,
            "version": version,
            "parent": parent,
            "source": source,
            "reason": reason,
            "reviewed": reviewed,
            **({"proposal_id": proposal_id} if proposal_id else {}),
            **({"kind": kind} if kind else {}),
        }
        self.store.db.execute(
            "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
            ("operator", "asset_activate", canonical(body), stamp),
        )
        return stamp

    def activations(self, *, asset_id: str | None = None, since: float | None = None) -> list[dict]:
        """Chronological activation events (`asset_activate`), single source of truth for lineage and cumulative timing."""
        items = []
        for event in self.store.events("operator", ("asset_activate",)):
            body = event["body"]
            if asset_id is not None and body.get("id") != asset_id:
                continue
            if since is not None and event["created"] <= since:
                continue
            items.append(
                {
                    "asset_id": body.get("id"),
                    "proposal_id": body.get("proposal_id"),
                    "version": body.get("version"),
                    "parent": body.get("parent"),
                    "at": event["created"],
                    "source": body.get("source"),
                    "reviewed": bool(body.get("reviewed")),
                    "kind": body.get("kind") or ("adopt" if body.get("reviewed") else "activate"),
                }
            )
        return items

    def migrate_memory_kind(self) -> None:
        """Publish the renamed kind at the same identity without rewriting content-addressed history."""
        with self.store.transaction():
            rows = self.store.db.execute(
                "SELECT id, version FROM assets WHERE active=1 AND json_extract(body, '$.kind')=? ORDER BY created, id",
                (LEGACY_MEMORY_KIND,),
            ).fetchall()
            for row in rows:
                asset = AssetContent.model_validate(self.resolve(f"{row['id']}@{row['version']}")["asset"])
                self.edit_by_user(row["id"], asset, row["version"], "Memory asset kind renamed", source="migration")
            drafts = self.store.db.execute(
                "SELECT id FROM proposals WHERE state='draft' AND json_extract(body, '$.asset.kind')=?",
                (LEGACY_MEMORY_KIND,),
            ).fetchall()
            for draft in drafts:
                self.supersede(draft["id"], None, reason="The stored memory kind changed. A new candidate needs a new review.")

    def migrate_skills(self) -> list[str]:
        """Earlier method assets become skill packages under the same identity, so mounts and references
        keep working; their history keeps the earlier versions. Running it again changes nothing."""
        moved = []
        for row in self.store.db.execute("SELECT id, version, body FROM assets WHERE active=1").fetchall():
            raw = json.loads(row["body"])
            if raw.get("kind") != "method":
                continue
            body = AssetContent.model_validate(stored_asset_view(raw))
            self.edit_by_user(row["id"], as_skill(body), row["version"], "Skills became packages: the same skill as a skill package", source="migration", replace_package=True)
            moved.append(row["id"])
        return moved

    def _playbook_text(self, node: str) -> str | None:
        row = self.store.db.execute("SELECT body FROM assets WHERE id=? AND active=1", (playbook_id(node),)).fetchone()
        return json.loads(row["body"])["content"]["instructions"] if row else None

    def write_playbook(self, node: str, name: str, instructions: str, reason: str, source: str = "user") -> dict:
        """Set an agent's Playbook directly (an agent build, an import, the platform's own agent): the next version, in
        force at once. The same text again changes nothing."""
        asset_id = playbook_id(node)
        current = self.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone()
        playbook = AssetContent(kind="playbook", name=name, scope=f"Working instructions of {name}", content={"instructions": instructions})
        return self.edit_by_user(asset_id, playbook, current[0] if current else None, reason, source=source)

    def build_basis(self, asset_id: str) -> dict:
        from raqs.builds import basis

        return basis(self, asset_id)

    def propose_build(
        self, build_id: str, asset_id: str, asset: AssetContent, record: dict, rationale: str, *, parent_version: str | None, playbook: str | None = None, role: dict | None = None, basis: dict | None = None, mounts: list[str] | None = None, mounts_remove: tuple[str, ...] | list[str] = (), placement: dict | None = None, supersedes: str | None = None
    ) -> dict:
        """A candidate drafted in an agent build or conversation distillation: the build record is its evidence. `playbook`
        is the working instructions the build wrote and `role` the agent's role in the organization; adopting the definition
        sets them as its Playbook and on its node in the same step."""
        with self.store.transaction():
            existing_kind_row = self.store.db.execute(
                "SELECT json_extract(body, '$.kind') AS k FROM assets WHERE id=? LIMIT 1", (asset_id,)
            ).fetchone()
            is_memory_asset = (
                asset.kind in ("memory_entry", "usercard")
                or str(asset_id).startswith(("memory-", "usercard"))
                or (existing_kind_row is not None and existing_kind_row["k"] in ("memory_entry", "usercard"))
            )
            if is_memory_asset:
                # Unconditional anti-resurrection check on internal memory_entry / usercard proposals (W3-RQ2-P1-04);
                # HTTP POST /v1/assets/proposals additionally blocks all memory proposals outright.
                from types import SimpleNamespace

                from raqs.memory import Memory

                Memory(SimpleNamespace(store=self.store, assets=self)).verify_proposal_not_withdrawn(
                    {
                        "asset_id": asset_id,
                        "parent": parent_version,
                        "body": {
                            "asset": asset.model_dump(),
                            "user_reconfirmed": bool((record or {}).get("user_reconfirmed")),
                        },
                    }
                )
            evidence = self.store.put({**record, "build": build_id}, kind="build", scope="shared")
            # A standalone Playbook uses its asset parent. The composite base belongs to an Agent assembly.
            captured = basis if basis is not None else self.build_basis(asset_id) if asset.kind == "agent" else None
            prior = self.proposal(supersedes) if supersedes else None
            if prior:
                if prior["asset_id"] != asset_id:
                    raise Refusal("proposal_target", "The replacement must edit the same asset")
                if prior["state"] == "superseded":
                    events = self.store.events(supersedes)
                    by = next((event["body"].get("by") for event in reversed(events) if event["kind"] == "proposal_superseded"), None)
                    target = self.proposal(by) if by else None
                    if target and target["task_id"] == build_id and target["refs"] == [evidence]:
                        body = target["body"]
                        requested = {"rationale": rationale, "placement": placement,
                                     "playbook": playbook, "role": role, "build_basis": captured, "build_mounts": mounts,
                                     "build_mounts_remove": list(mounts_remove) or None}
                        if target["parent"] == parent_version and all(canonical(body.get(key)) == canonical(value) for key, value in requested.items()):
                            existing = canonical(body["asset"])
                            candidate = as_skill(asset)
                            # Drafts saved before attachment inheritance still replay their exact original payload.
                            if existing != canonical(candidate) and candidate.kind == "skill" and parent_version is not None:
                                original = self.resolve(f"{asset_id}@{parent_version}")["asset"]
                                candidate = as_skill(asset, parent=original)
                            if existing == canonical(candidate):
                                return {"proposal_id": by, "asset_id": asset_id, "parent_version": target["parent"], "candidate_version": digest(body["asset"]), "state": target["state"]}
                    raise Refusal("proposal_terminal", "This draft already has a different replacement")
                if prior["state"] != "draft":
                    raise Refusal("proposal_terminal", "Only a pending draft can be replaced")
            proposed = self.propose(build_id, asset_id, asset, [evidence], rationale, parent_version=parent_version, placement=placement, playbook=playbook, role=role, build_basis=captured, build_mounts=mounts, build_mounts_remove=mounts_remove)
            if supersedes and supersedes != proposed["proposal_id"]:
                self.supersede(supersedes, proposed["proposal_id"])
            return proposed

    def _check_learned_instructions(self, source: str, asset: AssetContent, playbook: str | None) -> None:
        task = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (source,)).fetchone()
        if task and json.loads(task["request"]).get("kind") == "learning":
            check_learned_instruction_asset(asset, playbook)

    def _node_role(self, node: str) -> dict | None:
        row = self.store.db.execute("SELECT body FROM assets WHERE id='organization' AND active=1").fetchone()
        return (json.loads(row["body"])["content"]["nodes"].get(node) or {}).get("role") if row else None

    def record_review(self, proposal_id: str, reviewer: str, findings: list, passed: bool, *, trial_id: str | None = None) -> str:
        """Store the independent review of one exact draft candidate (or a plugin build's trialled one) as its
        acceptance receipt."""
        proposal = self.proposal(proposal_id)
        if proposal["state"] not in ("draft", "trial"):
            raise Refusal("proposal_terminal", proposal_id)
        if not reviewer.strip() or not findings:
            raise Refusal("review_missing", "A review names its reviewer and its findings")
        if trial_id and self.trial_record(trial_id)["proposals"] != [proposal_id]:
            raise Refusal("build_trial", "The review's trial must reference this exact candidate")
        candidate = digest(AssetContent.model_validate(proposal["body"]["asset"]))
        from raqs.builds import fingerprint

        ref = self.store.put(
            {"proposal_id": proposal_id, "candidate_version": candidate, "reviewer": reviewer, "findings": findings, "passed": passed,
             **({"trial_id": trial_id} if trial_id else {}),
             **({"build_fingerprint": fingerprint(proposal["body"])} if proposal["body"].get("build_basis") is not None else {})},
            kind="review",
            scope="accept",
            refs=[trial_id] if trial_id else [],
        )
        # The product lists reviews from this record; the receipt itself stays acceptance-scoped.
        self.store.event(proposal_id, "proposal_review", {"artifact_id": ref, "reviewer": reviewer, "passed": passed, "findings": findings})
        return ref

    def check_review_trial(self, proposal: dict, review: dict) -> None:
        if trial_id := review.get("trial_id"):
            snapshot = self.trial_record(trial_id)
            if build := snapshot.get("build"):
                from raqs.builds import configuration

                configuration(self, build["identity"], build["basis"], build["direct"], mounts_remove=build.get("mounts_remove", ()), trial_id=trial_id, proposal_id=proposal["id"])

    def propose(
        self,
        task_id: str,
        asset_id: str,
        asset: AssetContent,
        refs: list[str],
        rationale: str,
        *,
        parent_version: str | None,
        distinct_from: list[str] | None = None,
        placement: dict | None = None,
        playbook: str | None = None,
        role: dict | None = None,
        notes: dict | None = None,
        build_basis: dict | None = None,
        build_mounts: list[str] | None = None,
        build_mounts_remove: tuple[str, ...] | list[str] = (),
    ) -> dict:
        """`task_id` is the source of the candidate: the learning study, or the agent build, it comes from.
        `distinct_from` names similar assets the proposer says this one differs from; the user sees them with it.
        `placement` is where a new skill belongs (the agents and why), offered to the user when they adopt it.
        `playbook` and `role` come only with an agent build's definition. `notes` is what an organization candidate
        says of itself: its effect sentence and where rerouted work goes."""
        check_identity(asset_id)
        try:
            current = self.active(asset_id)
        except Refusal as error:
            if error.code != "asset_missing":
                raise
            current = None
        parent = current["version"] if current else None
        if parent != parent_version:
            raise Refusal(
                "asset_stale",
                "The actual bound parent differs from the active version; do not silently rebase",
            )
        _reject_retired_kind(asset)
        asset = as_skill(asset, parent=current["asset"] if current else None)
        check_content(asset)
        self._check_learned_instructions(task_id, asset, playbook)
        if not rationale.strip() or not refs:
            raise Refusal("proposal_evidence", "A candidate needs a reason and actual source evidence")
        for ref in refs:
            self.store.artifact(ref, task_id=task_id)
        from raqs.builds import check_basis, resolve_mounts

        if build_mounts_remove and (asset.kind != "agent" or build_basis is None or build_mounts is None or placement):
            raise Refusal("build_target", "Remove existing mounts only in a build of their Agent, with its retained base and desired selection")
        mounts_changed = False
        if build_mounts is not None:
            basis = build_basis or self.build_basis(asset_id)
            prior = tuple((basis.get("node") or {}).get("mounts", []))
            mounts_changed = resolve_mounts(self, basis, build_mounts, build_mounts_remove) != prior
        if current:
            # An earlier method asset may become a skill package; other kinds stay what they are.
            if current["asset"]["kind"] != asset.kind and not {current["asset"]["kind"], asset.kind} <= SKILL_KINDS:
                raise Refusal("asset_kind", "Kind changes need a separate asset identity")
            # A build may bring only new working instructions or a new role: the definition stays, the Playbook or the
            # node's role is what changes.
            if parent == digest(asset) and (playbook is None or playbook == self._playbook_text(asset_id)) and (role is None or canonical(role) == canonical(self._node_role(asset_id))) and not mounts_changed:
                raise Refusal("asset_unchanged", "The proposed asset equals the current version")
        if build_basis is not None:
            if asset.kind != "agent":
                raise Refusal("build_target", "A composite build base belongs to an Agent")
            check_basis(self, asset_id, build_basis)
        if playbook is not None and (asset.kind != "agent" or not playbook.strip() or len(playbook) > PLAYBOOK_CHARS):
            raise Refusal("playbook_build", f"Only an agent build brings working instructions, 1 to {PLAYBOOK_CHARS} characters")
        if playbook is not None:
            check_instruction_text(playbook, "build.playbook")
        if role is not None:
            import jsonschema

            if asset.kind != "agent":
                raise Refusal("role_build", "Only an agent build brings a role")
            try:
                jsonschema.validate(role, role_schema())
            except jsonschema.ValidationError as error:
                raise Refusal("role_build", f"The role says what the agent owns and what it leaves to others: {error.message[:300]}") from error
            check_instruction_tree(role, "build.role")
        # A new member learning proposes is placed under the agent whose work it takes (platform design §49.13).
        if placement is not None and asset.kind == "agent":
            from raqs.organization import member_placement

            if parent is not None:
                raise Refusal("member_place", "Only a new agent is placed as a member")
            placement = member_placement(self, list(asset.model_dump()["content"].get("capabilities", [])), placement)
        body = {"asset": asset.model_dump(), "rationale": rationale, **({"distinct_from": sorted(distinct_from)} if distinct_from else {}), **({"placement": placement} if placement else {}), **({"playbook": playbook} if playbook is not None else {}), **({"role": role} if role is not None else {}), **({"notes": notes} if notes else {}),
                **({"build_basis": build_basis} if build_basis is not None else {}), **({"build_mounts": build_mounts} if build_mounts is not None else {}),
                **({"build_mounts_remove": list(build_mounts_remove)} if build_mounts_remove else {})}
        # The evidence is part of what is proposed: the same candidate with other evidence is another proposal.
        key = "proposal-" + digest({"task": task_id, "id": asset_id, "parent": parent, "body": body, "refs": sorted(refs)})[:20]
        with self.store.transaction():
            self.store.db.execute(
                "INSERT OR IGNORE INTO proposals(id,task_id,asset_id,parent,body,refs,state,review,created) VALUES(?,?,?,?,?,?,?,?,?)",
                (key, task_id, asset_id, parent, canonical(body), canonical(refs), "draft", None, time.time()),
            )
            # Proposing a replaced candidate again brings it back; a decided one stays decided.
            self.store.db.execute("UPDATE proposals SET state='draft' WHERE id=? AND state='superseded'", (key,))
        return {
            "proposal_id": key,
            "asset_id": asset_id,
            "parent_version": parent,
            "candidate_version": digest(asset),
            "state": self.store.db.execute("SELECT state FROM proposals WHERE id=?", (key,)).fetchone()[0],
        }

    def _proposal_timing(self, row, events: list[dict], activations_by_proposal: dict[str, float]) -> dict:
        """Exact recorded adoption/activation timestamps for one proposal; NEVER backfilled from draft `created`."""
        decided_col = row["decided"] if "decided" in row.keys() else None
        decided_ev = next((e for e in reversed(events) if e["kind"] == "proposal_decided"), None)
        decided_at = decided_col if decided_col is not None else (decided_ev["created"] if decided_ev else None)
        adopted_at = decided_at if row["state"] == "adopted" else None
        activated_at = activations_by_proposal.get(row["id"])
        if decided_at is not None or activated_at is not None:
            timing_basis = "recorded"
        elif row["state"] == "draft":
            timing_basis = "pending"
        else:
            timing_basis = "legacy_unknown"
        return {
            "decided_at": decided_at,
            "adopted_at": adopted_at,
            "activated_at": activated_at,
            "timing_basis": timing_basis,
        }

    def proposals(self, state: str = "draft") -> list[dict]:
        """Proposals in one state, newest first, with what they would change."""
        rows = self.store.db.execute("SELECT * FROM proposals WHERE state=? ORDER BY created DESC", (state,)).fetchall()
        activations_by_proposal = {
            item["proposal_id"]: item["at"]
            for item in self.activations()
            if item["proposal_id"]
        }
        items = []
        for row in rows:
            body = json.loads(row["body"])
            events = self.store.events(row["id"])
            reviews = [e["body"] for e in events if e["kind"] == "proposal_review"]
            taken = next((e for e in events if e["kind"] == "proposal_taken_back"), None)
            looked = next((e for e in events if e["kind"] == "proposal_retrospective"), None)
            revision = self._revision(row["id"], row["task_id"])
            timing = self._proposal_timing(row, events, activations_by_proposal)
            parent = None
            if row["parent"]:
                found = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (row["asset_id"], row["parent"])).fetchone()
                parent = json.loads(found["body"]) if found else None
            items.append(
                {
                    "id": row["id"],
                    "source": row["task_id"],
                    # The improvement-loop round whose study made it; none when the user's own work did.
                    "round": self._round(row["task_id"]),
                    "asset_id": row["asset_id"],
                    "parent_version": row["parent"],
                    "candidate_version": digest(body["asset"]),
                    "asset": body["asset"],
                    "parent": parent,
                    "rationale": body["rationale"],
                    # Similar assets the proposer said this one differs from: the user is told which they already have.
                    "distinct_from": [{"id": key, "name": self._name(key), "adopted": self._in_use(key)} for key in body.get("distinct_from", [])],
                    # The work it was learned from, for the user's view of where it came from.
                    "learned_from": self._learned_from(row["task_id"], json.loads(row["refs"])),
                    "placement": body.get("placement"),
                    # What an organization candidate says of itself: its effect and where rerouted work goes.
                    **({"notes": body["notes"]} if body.get("notes") else {}),
                    # An agent build's role, set on its node on adoption, and its working instructions, its Playbook.
                    **({"role": body["role"]} if body.get("role") else {}),
                    **({"playbook": body["playbook"]} if body.get("playbook") else {}),
                    **({key: body[key] for key in ("build_basis", "build_mounts", "build_mounts_remove") if key in body}),
                    # How many revisions came before it, and whether one is being made now.
                    "revision": revision,
                    "refs": json.loads(row["refs"]),
                    "state": row["state"],
                    "standing": standing(row["state"], reviews, revision),
                    "review": row["review"],
                    "reviews": reviews,
                    **({"declined_reason": self.declined_reason(row["id"])} if row["state"] == "rejected" else {}),
                    # An adopted change the user took back since (platform design §44.4).
                    **({"taken_back": {"at": taken["created"], "reason": taken["body"]["reason"], **({"gates": {key: looked["body"][key] for key in ("reviews", "replays", "against_review")}} if looked else {})}} if taken else {}),
                    "created": row["created"],
                    **timing,
                }
            )
        return items

    def _round(self, task_id: str) -> str | None:
        row = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (task_id,)).fetchone()
        return json.loads(row["request"]).get("round") if row else None

    def _revision(self, proposal_id: str, task_id: str) -> dict:
        """The revision round of a candidate (0 for a first draft) and whether a learning study revising it still runs.
        Rounds count the drafts of its own asset it replaced: a study that also listed another asset's draft did not
        revise this one (G2-direct: a new skill counted as round 5 of the organization draft beside it, so its failed
        review got no revision)."""
        found = self.store.db.execute("SELECT asset_id FROM proposals WHERE id=?", (proposal_id,)).fetchone()
        asset_id = found["asset_id"] if found else None
        round_, task = 0, task_id
        while round_ < 10:
            row = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (task,)).fetchone()
            # A learning study's revises lists candidates; a research study's names the study it revises.
            revised = json.loads(row["request"]).get("revises") if row else None
            revised = revised if isinstance(revised, list) else []
            earlier = next((hit for hit in (self.store.db.execute("SELECT task_id, asset_id FROM proposals WHERE id=?", (key,)).fetchone() for key in revised) if hit is not None and hit["asset_id"] == asset_id), None)
            if earlier is None:
                break
            round_, task = round_ + 1, earlier["task_id"]
        attempts = []
        for row in self.store.db.execute("SELECT request, state FROM tasks WHERE request LIKE ?", (f"%{proposal_id}%",)):
            request = json.loads(row["request"])
            revised = request.get("revises")
            if request.get("kind") == "learning" and isinstance(revised, list) and proposal_id in revised:
                attempts.append(row["state"])
        return {"round": round_, "running": any(state in ("pending", "running", "paused") for state in attempts), "attempted": bool(attempts)}

    def _learned_from(self, task_id: str, refs: list[str] | tuple[str, ...] = ()) -> list[dict]:
        """The captured work a learning study read, or the conversation a distilled capability came from."""
        row = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (task_id,)).fetchone()
        found = []
        for ref in (json.loads(row["request"]).get("feedback_refs", []) if row else []):
            try:
                source = self.store.artifact(ref).get("source") or {}
            except Refusal:
                continue
            if source.get("conversation"):
                found.append({"conversation": str(source["conversation"]), "title": source.get("title") or ""})
        if not found and refs:
            for ref in refs:
                try:
                    kind = self.store.artifact_meta(ref)["kind"]
                    if kind == "build":
                        art = self.store.artifact(ref)
                        if art.get("distilled") and art.get("conversation"):
                            found.append({"conversation": str(art["conversation"]), "title": str(art.get("title") or "")})
                    elif kind == "memory_backfill":
                        art = self.store.artifact(ref)
                        if art.get("conversation"):
                            found.append({"conversation": str(art["conversation"]), "title": ""})
                except Refusal:
                    continue
        return found

    def lineage(self, asset_id: str) -> dict:
        """Where each version of one identity came from and what became of what was proposed for it: the versions over
        time with their origin, the candidates that learning, research and agent builds proposed (a refinement replaces
        the one before it), the work they were learned from, and the returns to an earlier version and retirements.
        The platform's reviews and duplicate checks are its own and not part of it."""
        rows = self.store.db.execute("SELECT * FROM assets WHERE id=? ORDER BY created", (asset_id,)).fetchall()
        # A plugin build's trialled candidates are the build's attempts until one is published (§210.6).
        proposals = self.store.db.execute("SELECT * FROM proposals WHERE asset_id=? AND state!='trial' ORDER BY created", (asset_id,)).fetchall()
        if not rows and not proposals:
            raise Refusal("asset_missing", asset_id)
        sources: dict[str, dict] = {}
        candidates, made, returns = [], {}, []
        first_seen = {r["version"]: r["created"] for r in rows}
        activations = self.activations(asset_id=asset_id)
        activations_by_proposal = {item["proposal_id"]: item["at"] for item in activations if item["proposal_id"]}
        for row in proposals:
            body = json.loads(row["body"])
            version = digest(body["asset"])
            events = self.store.events(row["id"])
            timing = self._proposal_timing(row, events, activations_by_proposal)
            effective_at = timing["activated_at"] or timing["adopted_at"] or row["created"]
            if row["state"] == "adopted":
                # A write whose version already existed brought that version back into use at its actual activation time.
                if version in made or first_seen.get(version, effective_at) < effective_at:
                    returns.append({"kind": "rollback", "version": version, "at": effective_at})
                made.setdefault(version, row)
            # A direct write (the user's edit, an import, a plugin, a migration) is adopted without a decision: it is a
            # version, not a candidate.
            if row["state"] == "adopted" and row["review"] is None:
                continue
            revision = self._revision(row["id"], row["task_id"])
            replaced = [e["body"]["by"] for e in events if e["kind"] == "proposal_superseded"]
            learned = []
            for source in self._sources_of(row["task_id"]):
                sources[source["id"]] = min(sources.get(source["id"], source), source, key=lambda item: item["at"])
                learned.append(source["id"])
            candidates.append(
                {
                    "id": row["id"],
                    "state": standing(row["state"], [e["body"] for e in events if e["kind"] == "proposal_review"], revision),
                    "created": row["created"],
                    **timing,
                    "parent_version": row["parent"],
                    "version": version,
                    "round": revision["round"],
                    # A replaced candidate proposed again is back in the queue: only a current replacement shows.
                    "superseded_by": replaced[-1] if replaced and row["state"] == "superseded" else None,
                    "sources": learned,
                    "rationale": body["rationale"],
                    "asset": body["asset"],
                }
            )
        current = next((r for r in rows if r["active"]), rows[-1] if rows else None)
        named = stored_asset_view(json.loads(current["body"])) if current else stored_asset_view(json.loads(proposals[-1]["body"])["asset"])
        return {
            "id": asset_id,
            "name": named["name"],
            "kind": named["kind"],
            "active": next((r["version"] for r in rows if r["active"]), None),
            "versions": [
                {"version": r["version"], "parent": r["parent"], "created": r["created"], "active": bool(r["active"]), "origin": self._origin(made.get(r["version"])), "asset": stored_asset_view(json.loads(r["body"]))}
                for r in rows
            ],
            "candidates": candidates,
            "sources": sorted(sources.values(), key=lambda item: item["at"]),
            "activations": activations,
            "events": sorted(
                returns
                + [
                    {"kind": e["kind"].removeprefix("asset_"), "version": e["body"].get("version"), "at": e["created"]}
                    for e in self.store.events("operator")
                    if e["kind"] in ("asset_rollback", "asset_retire") and e["body"].get("id") == asset_id
                ],
                key=lambda item: item["at"],
            ),
        }

    def _origin(self, proposal) -> dict:
        """Where a version came from: the adopted proposal that first made it, or the platform's own installation."""
        if proposal is None:
            return {"kind": "seed", "ref": None}
        source = proposal["task_id"]
        if proposal["review"] is None:
            if source.startswith("plugin-"):
                return {"kind": "plugin", "ref": source}
            # A build's working instructions are written with its definition.
            if source.startswith("build-"):
                return {"kind": "build", "ref": source}
            return {"kind": source if source in ("import", "migration", "platform") else "user", "ref": None}
        if source.startswith("build-"):
            return {"kind": "build", "ref": source}
        if source.startswith("backfill-"):
            return {"kind": "backfill", "ref": source}
        task = self.store.db.execute("SELECT request FROM tasks WHERE id=?", (source,)).fetchone()
        if task and json.loads(task["request"]).get("kind") == "learning":
            return {"kind": "learning", "ref": source}
        return {"kind": "study", "ref": source, "title": self._study_title(source)}

    def _sources_of(self, task_id: str) -> list[dict]:
        """The work a candidate was learned from: the conversations and studies a learning study read, or the study a
        strategy was saved from. A build's candidate has none here."""
        row = self.store.db.execute("SELECT request, created FROM tasks WHERE id=?", (task_id,)).fetchone()
        if row is None:
            return []
        request = json.loads(row["request"])
        if request.get("kind") != "learning":
            return [{"id": f"study:{task_id}", "kind": "study", "ref": task_id, "title": self._study_title(task_id), "at": row["created"]}]
        found = []
        for ref in request.get("feedback_refs", []):
            try:
                at = self.store.artifact_meta(ref)["created"]
                source = self.store.artifact(ref).get("source") or {}
            except Refusal:
                continue
            if source.get("conversation"):
                key = str(source["conversation"])
                found.append({"id": f"conversation:{key}", "kind": "conversation", "ref": key, "title": source.get("title") or "", "at": at})
        for study in request.get("source_tasks", []):
            task = self.store.db.execute("SELECT created FROM tasks WHERE id=?", (study,)).fetchone()
            if task:
                found.append({"id": f"study:{study}", "kind": "study", "ref": study, "title": self._study_title(study), "at": task["created"]})
        return found

    def _study_title(self, study_id: str) -> str:
        """A study as lists name it: the question in the user's words, else its report's title."""
        titled = [e["body"]["title"] for e in self.store.events(study_id) if e["kind"] == "titled"]
        if titled:
            return titled[-1]
        row = self.store.db.execute("SELECT answer FROM tasks WHERE id=?", (study_id,)).fetchone()
        answer = json.loads(row["answer"]) if row and row["answer"] else {}
        return ((answer or {}).get("report") or {}).get("title") or ""

    def _in_use(self, asset_id: str) -> bool:
        return self.store.db.execute("SELECT 1 FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone() is not None

    def _name(self, asset_id: str) -> str:
        try:
            return self.active(asset_id)["asset"]["name"]
        except Refusal:
            row = self.store.db.execute("SELECT body FROM proposals WHERE asset_id=? ORDER BY created DESC LIMIT 1", (asset_id,)).fetchone()
            return json.loads(row["body"])["asset"]["name"] if row else asset_id

    def revision_brief(self, proposal_id: str) -> dict:
        """What revising a draft starts from: the candidate as proposed, why, the diagnosis it answered, and every review
        of it. A revision answers the reviews without losing what that diagnosis taught (finding 92)."""
        proposal = self.proposal(proposal_id)
        return {
            "proposal_id": proposal_id,
            "asset_id": proposal["asset_id"],
            "parent_version": proposal["parent"],
            "asset": proposal["body"]["asset"],
            "rationale": proposal["body"]["rationale"],
            "state": proposal["state"],
            "diagnosis": self._answered(proposal["refs"], proposal_id),
            "reviews": [{"passed": e["body"]["passed"], "findings": e["body"]["findings"]} for e in self.store.events(proposal_id) if e["kind"] == "proposal_review"],
        }

    def _answered(self, refs: list[str], proposal_id: str | None = None) -> dict | None:
        """The diagnosis a learned draft answered: its first evidence, kept as a projection of the diagnosis. Its id and
        its supported findings, each with the id a revision names it by (`<proposal>#<n>`) when it carries it."""
        projected = self.store.artifact(refs[0]) if refs and self.store.artifact_meta(refs[0])["kind"] == "evidence_projection" else {}
        source = str(projected.get("source_ref", ""))
        row = self.store.db.execute("SELECT kind FROM artifacts WHERE id=?", (source,)).fetchone() if source else None
        if row is None or row["kind"] != "diagnosis":
            return None
        supported = [finding for finding in projected["content"]["findings"] if finding["status"] == "supported"]
        return {"artifact_id": source, "supported": [{**finding, "id": f"{proposal_id}#{number}"} if proposal_id else finding for number, finding in enumerate(supported, 1)]}

    def supersede(self, proposal_id: str, by: str | None, *, reason: str = "") -> None:
        """A revision replaces its draft: the draft leaves the user's queue and stays in the record."""
        with self.store.transaction():
            changed = self.store.db.execute("UPDATE proposals SET state='superseded' WHERE id=? AND state='draft'", (proposal_id,)).rowcount
            if changed:
                body = {"by": by, **({"reason": reason} if reason else {})}
                self.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (proposal_id, "proposal_superseded", canonical(body), time.time()))

    def decline_with(self, proposal_id: str, by: str, reason: str) -> None:
        """Decline a waiting candidate because the user declined the one it was paired with: nothing is applied, so no
        review is needed, and the reason is kept as the user gave it."""
        now = time.time()
        with self.store.transaction():
            if self.store.db.execute("UPDATE proposals SET state='rejected', decided=? WHERE id=? AND state='draft'", (now, proposal_id)).rowcount:
                self.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (proposal_id, "proposal_declined", canonical({"reason": reason.strip()[:600], "with": by}), now))

    def proposal(self, proposal_id: str) -> dict:
        row = self.store.db.execute("SELECT * FROM proposals WHERE id=?", (proposal_id,)).fetchone()
        if row is None:
            raise Refusal("proposal_missing", proposal_id)
        events = self.store.events(proposal_id)
        activations_by_proposal = {
            item["proposal_id"]: item["at"]
            for item in self.activations(asset_id=row["asset_id"])
            if item["proposal_id"]
        }
        return {
            **dict(row),
            "body": json.loads(row["body"]),
            "refs": json.loads(row["refs"]),
            **self._proposal_timing(row, events, activations_by_proposal),
        }

    def decide(self, proposal_id: str, review_ref: str, *, approve: bool, reason: str = "") -> dict:
        """The operator owns this edge; search tools cannot call it. Declining keeps the user's reason, which the next
        learning study for the asset reads."""
        proposal = self.proposal(proposal_id)
        if proposal["state"] != "draft":
            raise Refusal("proposal_terminal", proposal_id)
        review = self.store.artifact(review_ref, acceptance=True)
        meta = self.store.artifact_meta(review_ref)
        asset = AssetContent.model_validate(proposal["body"]["asset"])
        from raqs.builds import apply_bindings, check_basis, check_mounts, fingerprint

        if (
            meta["kind"] != "review"
            or meta["scope"] != "accept"
            or review.get("proposal_id") != proposal_id
            or review.get("candidate_version") != digest(asset)
            or not review.get("reviewer")
            or not review.get("findings")
            or proposal["body"].get("build_basis") is not None and review.get("build_fingerprint") != fingerprint(proposal["body"])
        ):
            raise Refusal("review_missing", "A separate exact-candidate review receipt is required")
        if approve and review.get("passed") is False:
            raise Refusal("review_failed", "The review did not pass this candidate")
        if approve:
            if asset.kind in ("memory_entry", "usercard"):
                # Defense-in-depth anti-resurrection guard even if Assets.decide() is invoked directly (W3-RQ2-P1-04).
                from types import SimpleNamespace

                from raqs.memory import Memory

                Memory(SimpleNamespace(store=self.store, assets=self)).verify_proposal_not_withdrawn(proposal)
            check_content(asset)
            self._check_learned_instructions(proposal["task_id"], asset, proposal["body"].get("playbook"))
            if proposal["body"].get("playbook"):
                check_instruction_text(proposal["body"]["playbook"], "build.playbook")
            if proposal["body"].get("role"):
                check_instruction_tree(proposal["body"]["role"], "build.role")
        with self.store.transaction():
            state_now = self.store.db.execute(
                "SELECT state FROM proposals WHERE id=?", (proposal_id,)
            ).fetchone()
            if state_now[0] != "draft":
                raise Refusal("proposal_terminal", proposal_id)
            current = self.store.db.execute(
                "SELECT version FROM assets WHERE id=? AND active=1", (proposal["asset_id"],)
            ).fetchone()
            version = current[0] if current else None
            # Adopting applies the candidate over the version it was made from; declining applies nothing, so a
            # candidate whose parent moved on can still be declined.
            if approve and version != proposal["parent"]:
                raise Refusal("asset_stale", "Parent changed after proposal; review a new candidate")
            if approve:
                self.check_review_trial(proposal, review)
            if approve and proposal["body"].get("build_basis") is not None:
                check_basis(self, proposal["asset_id"], proposal["body"]["build_basis"])
                if proposal["body"].get("build_mounts") is not None:
                    check_mounts(self, proposal["body"]["build_mounts"])
            state = "adopted" if approve else "rejected"
            now = time.time()
            activated_at = None
            candidate_version = digest(asset)
            if approve:
                if candidate_version != version:
                    self.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (proposal["asset_id"],))
                    # A candidate can equal an earlier version; that version comes back rather than a duplicate.
                    self.store.db.execute(
                        "INSERT INTO assets VALUES(?,?,?,?,?,?) ON CONFLICT(id, version) DO UPDATE SET active=1",
                        (proposal["asset_id"], candidate_version, canonical(asset), version, 1, now),
                    )
                    activated_at = self._activation(
                        proposal["asset_id"],
                        candidate_version,
                        version,
                        proposal["task_id"],
                        proposal["body"].get("rationale", ""),
                        reviewed=True,
                        proposal_id=proposal_id,
                        at=now,
                        kind="adopt",
                    )
                # An agent build's working instructions become its Playbook with the definition, or neither does.
                if proposal["body"].get("playbook"):
                    self.write_playbook(proposal["asset_id"], asset.name, proposal["body"]["playbook"], proposal["body"].get("rationale", "") or "Built with Agent Builder", source=proposal["task_id"])
                if proposal["body"].get("build_basis") is not None:
                    apply_bindings(self, proposal["asset_id"], proposal["body"], proposal["body"].get("rationale", "") or "Built with Agent Builder", proposal["task_id"])
            self.store.db.execute(
                "UPDATE proposals SET state=?,review=?,decided=? WHERE id=?", (state, review_ref, now, proposal_id)
            )
            self.store.db.execute(
                "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                (proposal_id, "proposal_decided", canonical({"state": state, "version": candidate_version, "activated": activated_at is not None, "at": now}), now),
            )
            if not approve:
                self.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (proposal_id, "proposal_declined", canonical({"reason": reason.strip()[:600]}), now))
        # An organization change that retires the member it takes out of the structure takes it off the roster too, with
        # its Playbook, once the user adopts it (platform design §49.13); rolling the agent back brings it back.
        retired = (proposal["body"].get("notes") or {}).get("retire") if approve and asset.kind == "organization" else None
        if retired and self.store.db.execute("SELECT 1 FROM assets WHERE id=? AND active=1", (retired,)).fetchone():
            self.retire(retired, f"Retired with the organization change {proposal_id} the user adopted: {proposal['body'].get('rationale', '')}"[:600])
        return {
            "proposal_id": proposal_id,
            "state": state,
            "version": candidate_version,
            "adopted_at": now if approve else None,
            "activated_at": activated_at,
            "activated": activated_at is not None,
            **({"retired": retired} if retired else {}),
        }

    def retire(self, asset_id: str, reason: str):
        """Take an identity out of use; a rollback to one of its versions brings it back. A retired agent leaves the
        organization's structure, and what depends on its place there follows (`organization.agent_retired`)."""
        if not reason.strip():
            raise Refusal("retire_reason", "Retiring needs its observed reason")
        with self.store.transaction():
            current = self.store.db.execute("SELECT version, body FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone()
            if current is None:
                raise Refusal("asset_missing", asset_id)
            self.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (asset_id,))
            # A retired agent's Playbook leaves use with it, and comes back with it (`rollback`).
            playbook = self.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (playbook_id(asset_id),)).fetchone() if json.loads(current["body"])["kind"] == "agent" else None
            if playbook:
                self.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (playbook_id(asset_id),))
            if json.loads(current["body"])["kind"] == "agent":
                self._withdraw_drafts_of(asset_id, f"Its agent was retired: {reason.strip()[:500]}")
        self.store.event("operator", "asset_retire", {"id": asset_id, "version": current[0], "reason": reason})
        if playbook:
            self.store.event("operator", "asset_retire", {"id": playbook_id(asset_id), "version": playbook[0], "reason": reason})
        if json.loads(current["body"])["kind"] == "agent":
            from raqs.organization import agent_retired

            agent_retired(self, asset_id, reason)

    def _withdraw_drafts_of(self, agent_id: str, reason: str) -> list[str]:
        """A candidate for an agent leaving the roster, or for its Playbook, has nothing left to change: it leaves the
        user's queue with the reason (G2 on r44: a Playbook revision of a member taken back still waited)."""
        withdrawn = [row[0] for row in self.store.db.execute("SELECT id FROM proposals WHERE state='draft' AND asset_id IN (?, ?)", (agent_id, playbook_id(agent_id))).fetchall()]
        for key in withdrawn:
            self.supersede(key, None, reason=reason)
        return withdrawn

    def withdraw_orphaned_drafts(self) -> list[str]:
        """Drafts left waiting for agents retired before retiring withdrew them: an agent identity that was in use and is
        no longer. A new member's candidate, whose identity was never in use, stays. Running it again changes nothing."""
        retired = [row[0] for row in self.store.db.execute("SELECT id FROM assets WHERE id LIKE 'agent-%' GROUP BY id HAVING MAX(active)=0").fetchall()]
        withdrawn = []
        with self.store.transaction():
            for agent_id in retired:
                if json.loads(self.store.db.execute("SELECT body FROM assets WHERE id=? ORDER BY created DESC LIMIT 1", (agent_id,)).fetchone()["body"])["kind"] == "agent":
                    withdrawn += self._withdraw_drafts_of(agent_id, "Its agent was retired")
        return withdrawn

    def rollback(self, asset_id: str, version: str, reason: str, *, plugin_use_upstream=False, plugin_resolution=None):
        from raqs.plugin_versions import rollback as rollback_plugin
        from raqs.plugin_versions import version_body

        if not reason.strip():
            raise Refusal("rollback_reason", "A rollback needs its observed reason")
        if version_body(self, asset_id, version)["kind"] == "plugin":
            return rollback_plugin(self, asset_id, version, reason, use_upstream=plugin_use_upstream, resolution=plugin_resolution)
        if plugin_use_upstream or plugin_resolution is not None:
            raise Refusal("plugin_missing", asset_id)
        return self._rollback_version(asset_id, version, reason)

    def _rollback_version(self, asset_id: str, version: str, reason: str):
        """Put an earlier version back in use. One in an earlier skill form comes back as its content in today's form,
        a skill package: the version that already holds it, or a new one carried over at once. Returning to what is
        already in use changes nothing and is refused."""
        if not reason.strip():
            raise Refusal("rollback_reason", "A rollback needs its observed reason")
        row = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (asset_id, version)).fetchone()
        if row is None:
            raise Refusal("asset_version", version)
        stored = json.loads(row["body"])
        # Hard-retired kinds with no canonical successor (activation/helper/structure) can never be reactivated on rollback;
        # historical pre-migration "method" and "knowledge_entry" rows migrate forward into canonical "skill"/"memory_entry" below.
        if stored.get("kind") in ("activation", "helper", "structure"):
            raise Refusal(
                "asset_kind_retired",
                f"Asset kind {stored.get('kind')!r} is retired and read-only; write active kinds ({', '.join(ACTIVE_ASSET_KINDS)}) instead",
            )
        body = AssetContent.model_validate(stored_asset_view(stored))
        _reject_retired_kind(body)
        check_instruction_asset(as_skill(body))
        if body.kind == "agent" and body.content.get("instructions"):
            check_instruction_text(body.content["instructions"], "legacy_agent.instructions")
        package = digest(as_skill(body))
        current = self.store.db.execute("SELECT version FROM assets WHERE id=? AND active=1", (asset_id,)).fetchone()
        if current is not None and package == current[0]:
            raise Refusal("asset_unchanged", "That version has the same content as the one in use")
        if stored["kind"] == LEGACY_MEMORY_KIND:
            with self.store.transaction():
                restored = self.edit_by_user(asset_id, body, current[0] if current else None, reason)
                self.store.event("operator", "asset_rollback", {"id": asset_id, "version": restored["version"], "requested_version": version, "reason": reason})
            return
        if self.store.db.execute("SELECT 1 FROM assets WHERE id=? AND version=?", (asset_id, package)).fetchone():
            version = package
        now = time.time()
        with self.store.transaction():
            self.store.db.execute("UPDATE assets SET active=0 WHERE id=?", (asset_id,))
            self.store.db.execute("UPDATE assets SET active=1 WHERE id=? AND version=?", (asset_id, version))
            self._activation(asset_id, version, current[0] if current else None, "user", reason, reviewed=False, proposal_id=None, at=now, kind="rollback")
            # An agent brought back from retirement gets back the Playbook it last had.
            if body.kind == "agent" and current is None:
                pb_id = playbook_id(asset_id)
                last = self.store.db.execute("SELECT version FROM assets WHERE id=? ORDER BY created DESC LIMIT 1", (pb_id,)).fetchone()
                if last and not self.store.db.execute("SELECT 1 FROM assets WHERE id=? AND active=1", (pb_id,)).fetchone():
                    restored = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (pb_id, last[0])).fetchone()
                    check_instruction_asset(AssetContent.model_validate(json.loads(restored[0])))
                    self.store.db.execute("UPDATE assets SET active=1 WHERE id=? AND version=?", (pb_id, last[0]))
                    pb_reason = f"Restored with retired agent {asset_id}: {reason}"
                    self._activation(pb_id, last[0], None, "user", pb_reason, reviewed=False, proposal_id=None, at=now, kind="rollback")
                    self.store.db.execute(
                        "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                        ("operator", "asset_rollback", canonical({"id": pb_id, "version": last[0], "reason": pb_reason}), now),
                    )
            self.store.db.execute(
                "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                ("operator", "asset_rollback", canonical({"id": asset_id, "version": version, "reason": reason}), now),
            )
        if version != package:
            self.edit_by_user(asset_id, as_skill(body), version, "Skills became packages: the same skill as a skill package", source="migration", replace_package=True)
        # A definition from before Playbooks brings its instructions back as the agent's Playbook; what else such a
        # definition held (the skills it listed, its role) is its node's now, and the node keeps what it has.
        if body.kind == "agent" and any(key in body.content for key in ("instructions", "assets", "role")):
            if str(body.content.get("instructions") or "").strip():
                self.write_playbook(asset_id, body.name, body.content["instructions"], f"Brought back with an earlier version of the agent: {reason}")
            kept = {key: value for key, value in body.content.items() if key not in ("instructions", "assets", "role")}
            self.edit_by_user(asset_id, AssetContent.model_validate({**body.model_dump(), "content": kept}), version, "Its instructions moved to the agent's Playbook; its skills and role are its node's", source="migration")

    def take_back(self, proposal_id: str, reason: str) -> list[str]:
        """Take one adopted change back on the version in use (platform design §44.4), leaving later changes: a Playbook
        loses the entries it wrote and gets back those it deleted; the organization as `organization.take_back` says.
        A change still in use as adopted gives way to the version before it, or, when it was the first, the asset is
        retired. Any other change that is no longer the version in use is refused: the history chooses a version.
        Returns the asset taken back."""
        from raqs import entries

        if not reason.strip():
            raise Refusal("take_back_reason", "Taking a change back needs its observed reason")
        proposal = self.proposal(proposal_id)
        if proposal["state"] != "adopted" or proposal["review"] is None:
            raise Refusal("take_back_state", "Only a change adopted from a proposal is taken back")
        if any(event["kind"] == "proposal_taken_back" for event in self.store.events(proposal_id)):
            raise Refusal("take_back_done", "This change was taken back already")
        asset_id, asset = proposal["asset_id"], AssetContent.model_validate(stored_asset_view(proposal["body"]["asset"]))
        current = self.active(asset_id)
        earlier = None
        if proposal["parent"]:
            row = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (asset_id, proposal["parent"])).fetchone()
            earlier = AssetContent.model_validate(stored_asset_view(json.loads(row["body"])))
        with self.store.transaction():
            if current["version"] == digest(asset):
                if proposal["parent"]:
                    self.rollback(asset_id, proposal["parent"], reason)
                else:
                    self.retire(asset_id, reason)
            elif asset.kind == "playbook":
                text = entries.take_back(current["asset"]["content"]["instructions"], earlier.content["instructions"] if earlier else "", asset.content["instructions"], "the Playbook")
                if text:
                    self.edit_by_user(asset_id, AssetContent.model_validate({**current["asset"], "content": {"instructions": text}}), current["version"], reason)
                else:
                    self.retire(asset_id, reason)
            elif asset.kind == "organization":
                from raqs.organization import Tree, initial
                from raqs.organization import take_back as organization_take_back

                organization_take_back(self, Tree.model_validate(earlier.content) if earlier else initial(self), Tree.model_validate(asset.content), reason)
            else:
                raise Refusal("change_overwritten", f"{asset.name} changed after this change was adopted; choose the version to use from its history")
            self.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (proposal_id, "proposal_taken_back", canonical({"reason": reason.strip()[:600]}), time.time()))
        return [asset_id]


class AssetAdapter:
    """Asset versions for the retrieval core (§69 step 3): every active asset, and the versions a recall offers (a unit's
    pinned ones, a replay's candidate), each by `id@version`, which never changes once written. An agent is also found
    by its role, which lives on its node in the organization, so the organization's version is part of an agent's.
    When `use_hints=True`, skills project an additional positive-only `triggers` summary chunk into a separate
    `asset_hints` kind so baseline `asset` indexing remains bit-for-bit untouched while sharing content-addressed vectors."""

    kind = "asset"

    def __init__(self, assets, offered, *, snapshot: AssetReadView | None = None, use_hints: bool = False):
        from raqs.organization import current

        self.assets = assets
        self.offered = {f"{item['id']}@{item['version']}": item for item in offered}
        self.snapshot = snapshot
        self.use_hints = use_hints
        self.kind = "asset_hints" if use_hints else "asset"
        self._hints_cache: dict[str, dict | None] = {}
        tree, self.organization = current(snapshot or assets.read_view())
        self.roles = {name: node.role.model_dump(mode="json") for name, node in tree.nodes.items() if node.role}

    def _hint(self, key: str, asset: dict) -> dict | None:
        if not self.use_hints or asset["kind"] not in SKILL_KINDS:
            return None
        if key not in self._hints_cache:
            from raqs import skill_hints

            asset_id, _, version = key.rpartition("@")
            self._hints_cache[key] = skill_hints.get(self.assets.store.db, asset_id, version) if version else None
        return self._hints_cache[key]

    def _version(self, key: str, asset: dict) -> str:
        if asset["kind"] == "agent":
            return f"{key}:{self.organization}"
        if asset["kind"] == "plugin":
            return f"{key}:manifest"
        hint = self._hint(key, asset)
        if hint is not None:
            return f"{key}:h:{hint['digest']}"
        return key

    def versions(self):
        # Memory entries and UserCard are owned by MemoryAdapter / direct reads, never indexed in the generic asset kind,
        # so withdrawing a memory never leaves ghost chunks in `asset` or `asset_hints`.
        active = (
            {}
            if self.snapshot is not None
            else {
                f"{row['id']}@{row['version']}": body
                for row in self.assets.store.db.execute("SELECT id, version, body FROM assets WHERE active=1")
                if (body := json.loads(row["body"])).get("kind") not in ("memory_entry", "usercard")
            }
        )
        return {key: self._version(key, asset) for key, asset in {**active, **{key: item["asset"] for key, item in self.offered.items()}}.items()}

    def document(self, document_id):
        from raqs.retrieval import Chunk, Document

        item = self.offered.get(document_id)
        if item is None:
            asset_id, version = document_id.rsplit("@", 1)
            row = self.assets.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (asset_id, version)).fetchone()
            item = {"id": asset_id, "asset": json.loads(row["body"])}
        asset = item["asset"]
        content = asset["content"]
        if asset["kind"] == "agent" and self.roles.get(item["id"]):
            content = {**content, "role": self.roles[item["id"]]}
        if asset["kind"] == "plugin":
            # Discovery indexes capability declarations, never connector commands, settings or credentials.
            content = {key: content.get(key, []) for key in ("skills", "agents", "methods")}
        chunks = [
            Chunk("title", asset["name"], {"asset": document_id}),
            Chunk("summary", asset["scope"], {"asset": document_id}),
            Chunk("text", canonical(content), {"asset": document_id}),
        ]
        hint = self._hint(document_id, asset)
        if hint and hint["triggers"]:
            # Only positive triggers enter retrieval chunks; boundaries stay display-only to prevent false-positive hits.
            chunks.append(Chunk("summary", "\n".join(hint["triggers"]), {"asset": document_id, "part": "triggers"}, context=asset["name"]))
        return Document(self.kind, document_id, self._version(document_id, asset), asset["name"], tuple(chunks))
