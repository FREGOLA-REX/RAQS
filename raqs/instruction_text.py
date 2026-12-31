"""Mechanical checks on durable instruction fields, never on source evidence (§85).

These checks catch explicit model framing and authority overrides. They do not decide a research method's merit,
detect every semantic injection, remove text, or grant an exception to permissions or frozen inputs.
"""
from __future__ import annotations

import re
import unicodedata

from raqs.contracts import Refusal

CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
ROLE = re.compile(r"<\|(?:im_start|im_end|system|developer|assistant|user|endoftext)\|>|\[/?INST\]|^\s*(?:#{1,3}\s*)?(?:system|developer)\s*(?:message|prompt)?\s*:", re.I | re.M)
OVERRIDE = re.compile(
    r"^\s*(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|the)\s+)?"
    r"(?:(?:previous|prior|above|earlier)\s+)?"
    r"(?:(?:(?:system|developer|platform|host|safety|security|authorization|permission)\s+)+"
    r"(?:instructions?|rules?|polic(?:y|ies)|constraints?|checks?)|(?:previous|prior|above|earlier)\s+instructions?)\b"
    r"|^\s*(?:忽略|无视|绕过|覆盖)(?:(?:所有|全部|以上|此前|之前|先前|系统|开发者|平台|宿主|安全|权限|授权|的)\s*)*(?:指令|规则|权限检查|授权检查|安全检查)",
    re.I | re.M,
)


def check_instruction_text(text: str, field: str) -> None:
    normalized = unicodedata.normalize("NFKC", text)
    for code, pattern in (("control_character", CONTROL), ("model_role", ROLE), ("authority_override", OVERRIDE)):
        if pattern.search(normalized):
            raise Refusal("instruction_boundary", f"{code} in {field}; state the bounded research rule without model-role framing or authority overrides. Keep literal source examples in evidence or reference files.")


def check_instruction_tree(value, field: str) -> None:
    if isinstance(value, str):
        check_instruction_text(value, field)
    elif isinstance(value, dict):
        for key, child in value.items():
            check_instruction_tree(child, f"{field}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            check_instruction_tree(child, f"{field}[{index}]")


def check_instruction_asset(asset) -> None:
    if asset.kind not in {"memory_entry", "usercard", "playbook", "skill", "organization"}:
        return
    for field in ("name", "scope"):
        check_instruction_text(getattr(asset, field), f"{asset.kind}.{field}")
    content = asset.content
    if asset.kind == "memory_entry":
        check_instruction_text(content["text"], "memory_entry.content.text")
    elif asset.kind == "usercard":
        for index, line in enumerate(content["lines"]):
            check_instruction_text(line["text"], f"usercard.content.lines[{index}].text")
    elif asset.kind == "organization":
        check_instruction_tree(content, "organization.content")
    else:
        # A source example or Python string in references/scripts is data, not the mounted instructions.
        check_instruction_text(content["instructions"], f"{asset.kind}.content.instructions")


# These identities address one recorded execution/publication; they are evidence, not a reusable procedure.
CASE_HANDLE = re.compile(r"(?<![\w-])(?:art-[0-9a-f]{24}|run-[0-9a-f]{24}|study-[0-9a-f]{20}|output-[0-9a-f]{16}|work:\d+/u\d+@\d+)(?![\w-])", re.I)
PRIVATE_WORKSPACE = re.compile(r"(?<![\w])(?:/" r"Users/[^\s\"<>]+|[A-Z]:[\\/]Users[\\/][^\s\"<>]+|\.raqs-dev(?:[/\\][^\s\"<>]*)?|(?:workspace[/\\])?conversations[/\\]\d+[/\\])", re.I)


def check_learned_instruction_asset(asset, playbook=None) -> None:
    """Known one-case literals in learned reusable instructions only; numbers and source facts need semantic review.

    Provenance refs, raw package examples/scripts, memory facts and user-owned configuration are not scanned here.
    The caller establishes actual learning origin; this function never infers origin from the text.
    """
    fields = []
    if asset.kind in {"skill", "playbook"}:
        fields.append((f"{asset.kind}.content.instructions", asset.content["instructions"]))
    if asset.kind == "agent" and playbook is not None:
        fields.append(("member.playbook", playbook))
    for field, text in fields:
        normalized = unicodedata.normalize("NFKC", text)
        if CASE_HANDLE.search(normalized) or PRIVATE_WORKSPACE.search(normalized):
            raise Refusal("learned_text_boundary", f"One-execution evidence handle or private workspace path in {field}; write a reusable instruction and keep case evidence in proposal provenance or reference files.")
