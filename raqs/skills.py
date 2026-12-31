"""Reading a skill package a part at a time: its SKILL.md body first, a reference file or a script only when the body
calls for it. Agents never get a whole package at once; the organization decides which skills they may read."""

from __future__ import annotations

from raqs.assets import SKILL_KINDS
from raqs.contracts import Refusal

PAGE = 12000


def read_skill(assets, ref: str, part: str | None = None, offset: int = 0, proposal_id: str | None = None) -> dict:
    """`part` is None for SKILL.md, or `references/<path>` / `scripts/<path>`; long text pages by characters."""
    item = assets.resolve_trial(ref, proposal_id)
    asset = item["asset"]
    if asset["kind"] not in SKILL_KINDS:
        raise Refusal("skill_kind", f"{ref} is not a skill")
    content = asset["content"]
    files = {
        **{f"references/{entry['path']}": entry["text"] for entry in content.get("references", [])},
        **{f"scripts/{entry['path']}": entry["text"] for entry in content.get("scripts", [])},
    }
    if part in (None, "", "SKILL.md"):
        text, shown = str(content.get("instructions", "")), "SKILL.md"
    elif part in files:
        text, shown = files[part], part
    else:
        raise Refusal("skill_part", f"{asset['name']} has no {part}; its files are SKILL.md{', ' if files else ''}{', '.join(files)}")
    page = text[offset : offset + PAGE]
    return {
        "skill": f"{item['id']}@{item['version']}",
        "name": asset["name"],
        "when_to_use": asset["scope"],
        "part": shown,
        "text": page,
        "next_offset": offset + PAGE if offset + PAGE < len(text) else None,
        "files": ["SKILL.md", *files],
    }
