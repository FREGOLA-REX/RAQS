"""Single capability entrance. Schemas, grants and execution share one registry."""

from __future__ import annotations

import copy
from dataclasses import dataclass
from typing import Callable

import jsonschema

from raqs.contracts import Refusal, canonical


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    schema: dict
    handler: Callable
    feature: str = "research"
    requires: frozenset[str] = frozenset()
    kinds: frozenset[str] = frozenset({"research", "learning"})
    # Kinds where the tool is offered on demand: listed by name, its schema loaded only when the agent asks for it.
    deferred: frozenset[str] = frozenset()
    # Reads frozen inputs or existing results, optionally deriving audit evidence; never starts an experiment
    # or changes a research definition or asset. The study may expose these tools after execution has ended.
    inspection: bool = False


TRADING = frozenset({"backtest.run", "optimize.search", "factor.portfolios"})
# Specialist research tools: rare in a typical study, large schemas, found by name when needed.
ON_DEMAND = frozenset({"research"})


def relocate_schema(schema, pointer):
    """Embed a standalone JSON Schema without breaking its document-local references."""
    if isinstance(schema, list):
        return [relocate_schema(item, pointer) for item in schema]
    if not isinstance(schema, dict):
        return schema
    if "$id" in schema:
        return copy.deepcopy(schema)  # An explicit schema resource keeps its own reference scope.
    return {
        key: (pointer + value[1:] if value.startswith("#/") else pointer if value == "#" else value)
        if key == "$ref" and isinstance(value, str)
        else relocate_schema(value, pointer)
        for key, value in schema.items()
    }


def union_schema(alternatives):
    return {"oneOf": [relocate_schema(item, f"#/oneOf/{index}") for index, item in enumerate(alternatives)]}


def object_schema(properties: dict, required: tuple[str, ...] = ()) -> dict:
    return {
        "type": "object",
        "properties": {
            key: relocate_schema(value, "#/properties/" + key.replace("~", "~0").replace("/", "~1"))
            for key, value in properties.items()
        },
        "required": list(required),
        "additionalProperties": False,
    }


# Tool schemas are fixed in code: each is checked once per process, not on every engine instance a thread builds.
_CHECKED: set[str] = set()


# Names, not keywords, sit under these keys of a JSON schema: a property may itself be called "title".
_NAMED = frozenset({"properties", "$defs", "definitions", "patternProperties"})


def compact_schema(node, names: bool = False):
    """A parameter schema as the catalog shows it, without what tells a model nothing: Pydantic's titles (each repeats
    its property's name) and null defaults (an optional field says so). 13% of the engine tools' schemas; validation is
    the same, and the engine validates every call against the full model anyway."""
    if isinstance(node, dict):
        if names:
            return {key: compact_schema(value) for key, value in node.items()}
        return {
            key: compact_schema(value, key in _NAMED)
            for key, value in node.items()
            if not (key == "title" and isinstance(value, str)) and not (key == "default" and value is None)
        }
    if isinstance(node, list):
        return [compact_schema(value) for value in node]
    return node


class Registry:
    def __init__(self, enabled: frozenset[str]):
        self.enabled, self.tools = enabled, {}

    def add(self, tool: Tool):
        """One name may serve several caller kinds, each kind by exactly one implementation."""
        variants = self.tools.setdefault(tool.name, [])
        if any(variant.kinds & tool.kinds for variant in variants):
            raise ValueError(f"Duplicate capability {tool.name} for {sorted(tool.kinds)}")
        key = canonical(tool.schema)
        if key not in _CHECKED:
            jsonschema.Draft202012Validator.check_schema(tool.schema)
            _CHECKED.add(key)
        variants.append(tool)

    def resolve(self, name: str, kind: str) -> Tool:
        tool = next((t for t in self.tools.get(name, ()) if kind in t.kinds), None)
        if tool is None:
            raise Refusal("unknown_tool" if name not in self.tools else "task_capability", f"{name} for {kind}")
        return tool

    def catalog(self, kind: str | None = None, mode=None) -> list[dict]:
        """Capabilities a caller of this kind may use. `requires` lets the agent plane match model abilities."""
        return [
            {
                "name": t.name,
                "description": t.description,
                "parameters": compact_schema(t.schema),
                "kinds": sorted(t.kinds),
                "requires": sorted(t.requires),
                "deferred": kind in t.deferred if kind else sorted(t.deferred),
                "inspection": t.inspection,
            }
            for variants in self.tools.values()
            for t in variants
            if not (mode == "factor" and t.name in TRADING)
            and t.feature in self.enabled
            and (kind is None or kind in t.kinds)
        ]

    def call(self, name: str, arguments: dict, context) -> dict:
        request = getattr(context, "request", None)
        kind = "workspace" if context.scope == "workspace" else getattr(request, "kind", "research")
        tool = self.resolve(name, kind)
        if getattr(request, "research_mode", None) == "factor" and name in TRADING:
            raise Refusal(
                "research_mode",
                "A pure factor study has no trading account; start a strategy experiment for costed trading",
            )
        if tool.feature not in self.enabled:
            raise Refusal("feature_closed", tool.feature)
        try:
            jsonschema.validate(arguments, tool.schema)
        except jsonschema.ValidationError as error:
            raise Refusal("tool_arguments", error.message) from error
        context.check_stop()
        # Inside automatic research, nothing reads a tracked account through the campaign's test window (§222).
        improvement = getattr(getattr(context, "actions", None), "improvement", None)
        if improvement is not None:
            improvement.seal(arguments, context)
        return tool.handler(context, **arguments)
