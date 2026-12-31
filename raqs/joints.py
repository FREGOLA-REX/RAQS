"""Joint candidates (platform design §40.4, §40.7, §302): candidates of one learning study that fix their causes only
together. A pair is a member's change and the organization's, such as a member's Playbook and the handoff that asks for
its new output; a package revision is every candidate one revision study proposed for one member's assets.

They are proposed together, checked together, adopted together and rolled back together. Adopting one alone is
refused; declining one declines all with the same reason. A revision of one keeps its place. A package revised in
shadow (switch `package_revision`) is never offered. The joints are kept here; the proposals themselves stay as the
asset plane keeps them.
"""

from __future__ import annotations

import time

from raqs.contracts import Refusal, canonical

MEMBER_KINDS = frozenset({"playbook", "skill"})
GROUP_KINDS = frozenset({"organization", "usercard"})
KINDS = ("pair", "revision")
# The reviewer of a package's task-set judgment, as Studio records it on each candidate (studio/src/learning/gate.ts
# JUDGED): a package is offered once it has one.
TASK_SET = "task-set judgment"


def layer(asset: dict) -> str:
    """Which layer a learned asset belongs to: an agent's own (member) or the user's organization (group)."""
    kind = asset["kind"]
    if kind == "memory_entry":
        return "member" if asset["content"]["reader"]["scope"] == "agent" else "group"
    if kind in MEMBER_KINDS:
        return "member"
    if kind in GROUP_KINDS:
        return "group"
    # A new member learning proposes changes who is in the structure (platform design §49.13).
    if kind == "agent":
        return "group"
    raise Refusal("joint_kind", f"A {kind} is not a learned asset of either layer")


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS candidate_joints (
      proposal TEXT PRIMARY KEY, joint TEXT NOT NULL, kind TEXT NOT NULL, shadow INTEGER NOT NULL, created REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS candidate_joints_joint ON candidate_joints(joint);
    """)
    # Pairs kept before §302 become joints of two, under the earlier candidate's name.
    if store.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_joints'").fetchone():
        for proposal, partner, created in store.db.execute("SELECT proposal, partner, created FROM proposal_joints").fetchall():
            store.db.execute("INSERT OR IGNORE INTO candidate_joints VALUES(?,?,?,?,?)", (proposal, f"pair:{min(proposal, partner)}", "pair", 0, created))
        store.db.execute("DROP TABLE proposal_joints")
    store.db.commit()


class Joints:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def link(self, assets, proposal_id: str, partner_id: str) -> None:
        """Pair a candidate with one its study proposed on the other layer, both still waiting."""
        proposal, partner = assets.proposal(proposal_id), assets.proposal(partner_id)
        if partner["task_id"] != proposal["task_id"] or partner["state"] != "draft" or proposal["state"] != "draft":
            raise Refusal("joint_partner", "joint_with names a waiting candidate this study proposed")
        if layer(partner["body"]["asset"]) == layer(proposal["body"]["asset"]):
            raise Refusal("joint_partner", "A joint pair is one change on each layer: an agent's own asset and the organization's")
        taken = [item for item in (proposal_id, partner_id) if (found := self.joint(item)) and found["members"] != sorted({proposal_id, partner_id} - {item})]
        if taken:
            raise Refusal("joint_partner", f"{taken[0]} is already joined with another candidate")
        self._put([proposal_id, partner_id], f"pair:{min(proposal_id, partner_id)}", "pair", False)

    def join(self, assets, proposal_id: str, joint: str, shadow: bool = False) -> None:
        """Add a candidate of a package revision study to that study's joint (§302)."""
        proposal = assets.proposal(proposal_id)
        found = self.joint(proposal_id)
        if found and found["id"] != joint:
            raise Refusal("joint_partner", f"{proposal_id} is already joined with other candidates")
        others = [row[0] for row in self.store.db.execute("SELECT proposal FROM candidate_joints WHERE joint=?", (joint,))]
        if any(assets.proposal(other)["task_id"] != proposal["task_id"] for other in others):
            raise Refusal("joint_partner", "A package holds the candidates of one revision study")
        self._put([proposal_id], joint, "revision", shadow)

    def _put(self, proposals: list[str], joint: str, kind: str, shadow: bool) -> None:
        now = time.time()
        with self.store.transaction():
            for proposal in proposals:
                self.store.db.execute("INSERT OR REPLACE INTO candidate_joints VALUES(?,?,?,?,?)", (proposal, joint, kind, int(shadow), now))

    def joint(self, proposal_id: str) -> dict | None:
        """The joint a candidate is in: its id, kind, whether it was revised in shadow, and its other members."""
        return self.of([proposal_id]).get(proposal_id)

    def members(self, proposal_id: str) -> list[str]:
        """The other candidates a candidate goes with; none when it goes alone."""
        found = self.joint(proposal_id)
        return found["members"] if found else []

    def of(self, proposal_ids: list[str]) -> dict[str, dict]:
        if not proposal_ids:
            return {}
        marks = ",".join("?" * len(proposal_ids))
        rows = self.store.db.execute(f"SELECT proposal, joint, kind, shadow FROM candidate_joints WHERE proposal IN ({marks})", proposal_ids).fetchall()
        everyone: dict[str, list[str]] = {}
        for joint in {row[1] for row in rows}:
            everyone[joint] = sorted(row[0] for row in self.store.db.execute("SELECT proposal FROM candidate_joints WHERE joint=?", (joint,)))
        return {row[0]: {"id": row[1], "kind": row[2], "members": [other for other in everyone[row[1]] if other != row[0]], **({"shadow": True} if row[3] else {})} for row in rows}

    def carry(self, old: str, new: str) -> None:
        """A revision, or a narrower grant, takes its candidate's place in its joint."""
        if old == new:
            return
        with self.store.transaction():
            self.store.db.execute("UPDATE candidate_joints SET proposal=?, created=? WHERE proposal=?", (new, time.time(), old))

    def withdraw(self, joint: str, reason: str) -> list[str]:
        """A package that leaves the user's queue unadopted (§302): judged in shadow, or replaced by its member's next
        revision. Its waiting candidates are withdrawn with the reason, as a draft whose agent left is; nothing is
        declined in the user's name, so no later study reads it as the user's verdict."""
        members = [row[0] for row in self.store.db.execute("SELECT proposal FROM candidate_joints WHERE joint=? AND kind='revision'", (joint,))]
        if not members:
            raise Refusal("joint_missing", f"{joint} is not a package of a revision study")
        withdrawn = []
        with self.store.transaction():
            for key in members:
                if self.store.db.execute("UPDATE proposals SET state='superseded' WHERE id=? AND state='draft'", (key,)).rowcount:
                    self.store.db.execute("INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)", (key, "proposal_superseded", canonical({"by": None, "reason": reason.strip()[:600]}), time.time()))
                    withdrawn.append(key)
        return withdrawn

    def judged(self, proposal_id: str) -> bool:
        """Whether the task set judged the package a candidate is in as it stands (§302): a judgment from before the package
        was split (§303) judged another combination."""
        row = self.store.db.execute("SELECT created FROM candidate_joints WHERE proposal=?", (proposal_id,)).fetchone()
        since = row["created"] if row else 0
        return any(event["kind"] == "proposal_review" and event["body"].get("reviewer") == TASK_SET and event["created"] >= since for event in self.store.events(proposal_id, ("proposal_review",)))

    def split(self, assets, proposal_id: str, keep: list[str], reason: str) -> str:
        """The user adopts only part of a package (§303): the candidates kept form a package of their own, judged again on
        the task set before it is offered, and the rest are declined with the user's reason, kept as the user's."""
        found = self.joint(proposal_id)
        if not found or found["kind"] != "revision":
            raise Refusal("joint_split", "Only a package of a revision study is adopted in part")
        everyone = {proposal_id, *found["members"]}
        kept, rest = set(keep) & everyone, everyone - set(keep)
        if not kept or not rest:
            raise Refusal("joint_split", "Keep some of the package's candidates, and not all of them")
        if any(assets.proposal(item)["state"] != "draft" for item in everyone):
            raise Refusal("joint_split", "Every candidate of the package must still wait for the user")
        part = f"{found['id'].split('#')[0]}#{int(time.time() * 1000)}"
        now = time.time()
        with self.store.transaction():
            for item in kept:
                self.store.db.execute("UPDATE candidate_joints SET joint=?, created=? WHERE proposal=?", (part, now, item))
            for item in rest:
                self.store.db.execute("DELETE FROM candidate_joints WHERE proposal=?", (item,))
                assets.decline_with(item, sorted(kept)[0], reason)
        return part

    def annotate(self, items: list[dict]) -> list[dict]:
        found = self.of([item["id"] for item in items])
        annotated = []
        for item in items:
            joint = found.get(item["id"])
            if joint:
                item = {**item, "joint": joint}
            # A package is offered once the task set judged it: until then its checks are still under way (§302).
            if joint and joint["kind"] == "revision" and item.get("standing") == "waiting" and not self.judged(item["id"]):
                item = {**item, "standing": "preparing"}
            annotated.append(item)
        return annotated
