"""Running a skill's script: helper work such as parsing a file, formatting a table or checking a list.

The script runs in the shared sandbox with the skill's own files beside it and the text it is given on standard input,
with a CPU-time limit and a wall-clock timeout. Memory is not capped: macOS does not enforce address-space limits, and
one rule for both systems is not designed yet (platform design §232).
Its output is helper output, not research evidence: returns, IC, costs and every other research number come only from
the engine's audited tools."""

from __future__ import annotations

import shutil
import tempfile
from collections.abc import Callable
from pathlib import Path

from raqs.contracts import Refusal
from raqs.sandbox import read_bounded_head, read_bounded_tail, run_python

RUN_SECONDS = 30
MAX_INPUT = 200_000
MAX_OUTPUT = 20_000


def _safe(path: str) -> str:
    parts = [part for part in path.split("/") if part]
    if not parts or any(part == ".." for part in parts) or path.startswith("/"):
        raise Refusal("skill_path", f"{path} is not a path inside the skill")
    return "/".join(parts)


def run_script(skill: dict, script: str, arguments: list[str], text: str, cancelled: Callable[[], bool] = lambda: False) -> dict:
    """Run one of `skill`'s scripts (an asset version) with `arguments` and `text` on standard input."""
    content = skill["asset"]["content"]
    scripts = {item["path"]: item for item in content.get("scripts", [])}
    # SKILL.md and the reader list package paths; older callers pass paths relative to scripts/. Accept either
    # spelling for a declared file, preserving an exact existing relative path before trying the package prefix.
    if script not in scripts and script.startswith("scripts/") and script[8:] in scripts:
        script = script[8:]
    if script not in scripts:
        raise Refusal("skill_script", f"{skill['asset']['name']} has no script {script}; it has {', '.join(scripts) or 'none'}")
    if not script.endswith(".py"):
        raise Refusal("skill_script", "Skill scripts run as Python")
    if len(text) > MAX_INPUT:
        raise Refusal("skill_input", "The input is at most 200,000 characters")
    work = Path(tempfile.mkdtemp(prefix="raqs-skill-"))
    try:
        # The skill's own files sit beside the script, at their paths in the package.
        for folder, items in (("scripts", content.get("scripts", [])), ("references", content.get("references", []))):
            for item in items:
                target = work / folder / _safe(item["path"])
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(item["text"])
        (work / "SKILL.md").write_text(str(content.get("instructions", "")))
        run_python(work, work / "scripts" / _safe(script), list(map(str, arguments)), text, RUN_SECONDS, cancelled, "skill_script_failed")
        output, head_truncated = read_bounded_head(work / "stdout.txt", MAX_OUTPUT * 4)
        errors = read_bounded_tail(work / "stderr.txt", 65536).strip().splitlines()[-12:]
        return {
            "skill": f"{skill['id']}@{skill['version']}",
            "script": script,
            "output": output[:MAX_OUTPUT],
            "truncated": head_truncated or len(output) > MAX_OUTPUT,
            "stderr_tail": "\n".join(errors)[-2000:],
            "evidence": False,
            "note": "Helper output from a skill script, not research evidence; research numbers come from the engine's tools.",
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)
