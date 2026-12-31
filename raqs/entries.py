"""Entries of an instruction text (platform design §44.4): a Playbook, a coordinator's routing and a line's handoff are
texts whose paragraphs are their entries.

Learning changes such a text by its entries, numbered as the version it bound shows them, so every entry it does not
name stays byte for byte. What a change did is read from the two versions, never stored apart from them, so it holds
for every change, including one written whole. A change once adopted can be taken back alone on the version in use,
while what it wrote is still there; later changes stay.
"""

from __future__ import annotations

import difflib
import re
from typing import Literal

from pydantic import Field, ValidationError

from raqs.contracts import Refusal, Value

BLANK_LINE = re.compile(r"\n[ \t]*\n")


def split(text: str | None) -> list[str]:
    """A text's entries: its paragraphs, without the blank lines between them."""
    return [part.strip() for part in BLANK_LINE.split(text or "") if part.strip()]


def join(entries: list[str]) -> str:
    return "\n\n".join(entries)


def numbered(text: str | None) -> list[dict]:
    """The entries as learning names them."""
    return [{"entry": number, "text": entry} for number, entry in enumerate(split(text), 1)]


def of_asset(asset: dict) -> dict[str, list[dict]]:
    """How learning names the entries of a Playbook (`instructions`) and of the organization's routing and handoffs
    (`<node>.routing`, `<node>.handoff.brief`, `<node>.handoff.returns`)."""
    content = asset.get("content") or {}
    if asset.get("kind") == "playbook":
        return {"instructions": numbered(content.get("instructions"))}
    if asset.get("kind") != "organization":
        return {}
    view: dict[str, list[dict]] = {}
    for name, node in (content.get("nodes") or {}).items():
        # Versions stored before 2026-10-21 called the routing `rules`.
        routing = node.get("routing") or node.get("rules")
        if routing:
            view[f"{name}.routing"] = numbered(routing)
        for field in ("brief", "returns"):
            if (node.get("handoff") or {}).get(field):
                view[f"{name}.handoff.{field}"] = numbered(node["handoff"][field])
    return view


class Edit(Value):
    """One change to a text's entries: add a new entry after entry `after` (0 puts it first), revise entry `entry` to
    `text`, or delete entry `entry`."""

    op: Literal["add", "revise", "delete"]
    entry: int | None = Field(default=None, ge=1)
    after: int | None = Field(default=None, ge=0)
    text: str | None = None


def _paragraph(text: str | None) -> str:
    kept = (text or "").strip()
    if not kept:
        raise Refusal("entry_edit", "A new or revised entry has its text")
    if BLANK_LINE.search(kept):
        raise Refusal("entry_edit", "An entry is one paragraph: add another entry for another point")
    return kept


def apply(text: str | None, edits: list[dict], limit: int, what: str) -> str:
    """`text` with `edits` applied to its entries. Each entry is named at most once; entries no edit names stay as they
    are. Refused with the reason when an edit names no entry of this version, says nothing new, or the result is longer
    than `limit` characters."""
    entries = split(text)
    if not isinstance(edits, list) or not edits:
        raise Refusal("entry_edit", f"Change {what} by its entries: a list of edits naming the entries to add, revise or delete")
    named: dict[int, Edit] = {}
    added: dict[int, list[str]] = {}
    for raw in edits:
        try:
            edit = Edit.model_validate(raw)
        except ValidationError as error:
            raise Refusal("entry_edit", f"An edit of {what} is {{op: add, after, text}}, {{op: revise, entry, text}} or {{op: delete, entry}}: {error.errors()[0]['msg']}") from error
        if edit.op == "add":
            # Each refusal says what to change: a stray `entry` beside a valid `after` once read as a wrong position,
            # and the study gave up its proposal (G2-direct on r43).
            if edit.entry is not None:
                raise Refusal("entry_edit", "An added entry is placed by after alone (the entry it follows; 0 puts it first): leave out entry, which names an entry to revise or delete")
            if edit.after is None or edit.after > len(entries):
                raise Refusal("entry_edit", f"An added entry goes after an entry of {what} (0 puts it first; it has {len(entries)})")
            added.setdefault(edit.after, []).append(_paragraph(edit.text))
            continue
        if edit.entry is None or edit.after is not None or edit.entry > len(entries):
            raise Refusal("entry_edit", f"{what.capitalize()} has entries 1 to {len(entries)}; name the one to {edit.op}" if entries else f"{what.capitalize()} has no entries yet: add one")
        if edit.entry in named:
            raise Refusal("entry_edit", f"Entry {edit.entry} of {what} is named twice: one edit per entry")
        if edit.op == "revise" and _paragraph(edit.text) == entries[edit.entry - 1]:
            raise Refusal("entry_edit", f"The revision of entry {edit.entry} of {what} says what it already says")
        if edit.op == "delete" and edit.text is not None:
            raise Refusal("entry_edit", "A deleted entry takes no text")
        named[edit.entry] = edit
    result = list(added.get(0, []))
    for number, entry in enumerate(entries, 1):
        edit = named.get(number)
        if edit is None:
            result.append(entry)
        elif edit.op == "revise":
            result.append(_paragraph(edit.text))
        result.extend(added.get(number, []))
    # Taking a change back finds what it wrote by its text, so an entry is there once.
    written = [*(_paragraph(edit.text) for edit in named.values() if edit.op == "revise"), *(entry for group in added.values() for entry in group)]
    repeated = next((entry for entry in written if result.count(entry) > 1), None)
    if repeated is not None:
        raise Refusal("entry_edit", f'{what.capitalize()} already has the entry "{_short(repeated)}"')
    joined = join(result)
    if len(joined) > limit:
        raise Refusal("entry_edit", f"{what.capitalize()} would be {len(joined)} characters, over its {limit}: revise or delete entries instead of adding")
    return joined


def changes(before: str | None, after: str | None) -> list[dict]:
    """What made `after` from `before`, entry by entry: entries added, revised (one replaced by one in place) and deleted,
    each deleted entry with the one that preceded it, where it goes back."""
    old, new = split(before), split(after)
    found: list[dict] = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(a=old, b=new, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if tag == "replace" and i2 - i1 == j2 - j1:
            found.extend({"op": "revise", "before": old[i], "after": new[j]} for i, j in zip(range(i1, i2), range(j1, j2), strict=True))
            continue
        found.extend({"op": "delete", "before": old[i], "previous": old[i - 1] if i else None} for i in range(i1, i2))
        found.extend({"op": "add", "after": new[j]} for j in range(j1, j2))
    return found


def take_back(current: str | None, before: str | None, after: str | None, what: str) -> str:
    """`current` without the change that made `after` from `before`: its added entries removed, its revised entries
    given their earlier text, its deleted entries back after the entry that preceded them (first when none did, last
    when that one is gone). Refused when an entry it wrote is no longer there as it wrote it."""
    entries = split(current)
    found = changes(before, after)

    def locate(text: str) -> int:
        if entries.count(text) != 1:
            raise Refusal("change_overwritten", f'The entry "{_short(text)}" of {what} changed after this change was adopted, so it cannot be taken back alone; choose the version to use from the history')
        return entries.index(text)

    # Revisions first, so an entry a deletion goes back after has its earlier text again.
    for change in found:
        if change["op"] == "revise":
            entries[locate(change["after"])] = change["before"]
    for change in found:
        if change["op"] == "add":
            entries.pop(locate(change["after"]))
    for change in found:
        if change["op"] == "delete" and change["before"] not in entries:
            previous = change["previous"]
            at = 0 if previous is None else entries.index(previous) + 1 if previous in entries else len(entries)
            entries.insert(at, change["before"])
    return join(entries)


def _short(text: str) -> str:
    return text if len(text) <= 80 else text[:77].rstrip() + "..."
