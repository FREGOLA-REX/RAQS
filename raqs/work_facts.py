"""Facts about agent work, for learning and for following what was adopted (platform design §30, research map §8.1).

Which asset versions an agent had loaded (always present, such as its own instructions), was shown (its skill catalog)
and read; who handed work to whom under which organization version, and what came back. Each fact belongs to the
root request it served (the user's turn, or a round of an improvement loop), so the several units and members of one
piece of work count as one. The agent plane writes them as they happen and this keeps each once; texts stay in the
conversations and captured work, these are the index learning and tracking read by version. A fact proves only its
own layer: shown is not read, read is not used well, used is not effective.
"""

from __future__ import annotations

import json
import time
from typing import Literal

from pydantic import Field

from raqs.assets import stored_asset_kind
from raqs.contracts import Value, digest

# How an asset version did in one piece of work, as the curator judged it; checked against the facts below.
VERDICTS = ("effective", "used_ineffective", "used_poorly", "not_selected", "unknown")
NEGATIVE = ("used_ineffective", "used_poorly", "not_selected")
# Enough fully judged positive observations to offer a user-controlled trial elsewhere, never a proof of transfer.
TRANSFER_OBSERVATIONS = 3
# Work handed out this recently with nothing back yet counts as under way; older silence is not called "working".
WORKING_HOURS = 6
# How a unit's status reads in an agent's record: done, partly done, or ended short of done.
OUTCOME = {"done": "done", "blocked": "partial"}
# Statuses a unit reports while it is not finished: a question for the user, a pause, still at work.
UNFINISHED = ("waiting_input", "paused", "running")


class WorkFact(Value):
    # missed: a look-up for a capability (find, skill_search) that served nothing, with its query (§77).
    kind: Literal["configured", "loaded", "listed", "read", "dispatched", "returned", "missed", "refused", "called"]
    # The user's turn or loop round the work served, and the conversation the user sees it in.
    root: str = Field(min_length=1, max_length=200)
    user_conversation: str = Field(min_length=1, max_length=40)
    # Where it happened: that conversation or one of its work units, and the organization node acting there.
    conversation: str = Field(min_length=1, max_length=40)
    node: str = Field(min_length=1, max_length=80)
    agent_version: str | None = Field(default=None, max_length=80)
    asset_id: str | None = Field(default=None, max_length=120)
    version: str | None = Field(default=None, max_length=80)
    # Small particulars: the part read, the unit and the node it went to, a status, whether a listed skill was marked
    # likely relevant.
    detail: dict = Field(default_factory=dict)


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS work_facts (
      key TEXT PRIMARY KEY, at REAL NOT NULL, kind TEXT NOT NULL, root TEXT NOT NULL, user_conversation TEXT NOT NULL,
      conversation TEXT NOT NULL, node TEXT NOT NULL, agent_version TEXT, asset_id TEXT, version TEXT, detail TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS work_facts_asset ON work_facts(asset_id, version);
    CREATE INDEX IF NOT EXISTS work_facts_conversation ON work_facts(conversation);
    CREATE INDEX IF NOT EXISTS work_facts_root ON work_facts(root);
    CREATE TABLE IF NOT EXISTS usage_judgements (
      key TEXT PRIMARY KEY, at REAL NOT NULL, root TEXT NOT NULL, asset_id TEXT NOT NULL, version TEXT,
      verdict TEXT NOT NULL, reasons TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS usage_judgements_asset ON usage_judgements(asset_id, version);
    """)
    store.db.commit()


class WorkFacts:
    def __init__(self, store):
        self.store = store
        ensure_tables(store)

    def record(self, facts: list[WorkFact]) -> int:
        """Keep each fact once: the same fact written again (a catalog shown on every step of a turn, a retried write)
        is the same fact. Returns how many were new."""
        added = 0
        with self.store.transaction():
            for fact in facts:
                body = fact.model_dump(mode="json")
                key = digest({k: body[k] for k in ("kind", "root", "conversation", "node", "agent_version", "asset_id", "version", "detail")})
                cursor = self.store.db.execute(
                    "INSERT OR IGNORE INTO work_facts VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (key, time.time(), fact.kind, fact.root, fact.user_conversation, fact.conversation, fact.node, fact.agent_version, fact.asset_id, fact.version, json.dumps(fact.detail, sort_keys=True)),
                )
                added += cursor.rowcount
        return added

    def of_conversations(self, conversations: list[str], root: str | None = None) -> list[dict]:
        """The facts of some conversations (a captured stretch of work and its units), oldest first; with `root`, only
        those of that root request (one turn and the units it started). A handoff has two ends: work handed into one of
        them counts too, though its dispatcher wrote it."""
        if not conversations:
            return []
        marks = ",".join("?" * len(conversations))
        rows = self.store.db.execute(
            f"SELECT * FROM work_facts WHERE (conversation IN ({marks}) OR json_extract(detail, '$.unit_conversation') IN ({marks})){' AND root=?' if root else ''} ORDER BY at",
            (*conversations, *conversations, *((root,) if root else ())),
        )
        return [self._row(row) for row in rows]

    def matrix(self, conversations: list[str], root: str | None = None) -> dict:
        """What learning reads as host facts beside a captured stretch of work: per node, which asset versions were
        loaded, listed and read and how often, and who handed work to whom. The learner judges; these it may not
        contradict (a skill never read was not used, a loaded asset was not unselected)."""
        uses: dict[tuple, dict] = {}
        handoffs = []
        misses = []
        access = []
        for fact in self.of_conversations(conversations, root):
            if fact["kind"] in ("dispatched", "returned"):
                handoffs.append({key: fact[key] for key in ("kind", "root", "conversation", "node", "agent_version", "asset_id", "version", "detail")})
                continue
            if fact["kind"] == "missed":
                misses.append({"node": fact["node"], "conversation": fact["conversation"], **fact["detail"]})
                continue
            if fact["kind"] in ("refused", "called"):
                access.append({key: fact[key] for key in ("kind", "conversation", "node", "version", "detail")})
                continue
            entry = uses.setdefault((fact["node"], fact["asset_id"], fact["version"]), {"node": fact["node"], "asset": fact["asset_id"], "version": fact["version"], "configured": 0, "loaded": 0, "listed": 0, "read": 0, "relevant": 0, "handed": 0})
            entry[fact["kind"]] += 1
            entry["relevant"] += int(bool(fact["detail"].get("relevant")))
            entry["handed"] += int(bool(fact["detail"].get("handed")))
            reported = fact["detail"].get("mount_sources")
            sources = {source for source in reported if isinstance(source, str) and source} if isinstance(reported, list) else set()
            if sources:
                by_stage = entry.setdefault("mount_sources", {})
                stage = fact["kind"]
                by_stage[stage] = sorted(set(by_stage.get(stage, ())) | sources)
        asset_ids = sorted({entry["asset"] for entry in uses.values() if entry["asset"] is not None})
        by_version: dict[tuple[str, str], str | None] = {}
        by_id: dict[str, str | None] = {}
        if asset_ids:
            marks = ",".join("?" * len(asset_ids))
            for row in self.store.db.execute(
                f"SELECT id, version, json_extract(body, '$.kind') AS kind FROM assets WHERE id IN ({marks}) ORDER BY active DESC, created DESC",
                asset_ids,
            ):
                kind = stored_asset_kind(row["kind"])
                by_version[(row["id"], row["version"])] = kind
                by_id.setdefault(row["id"], kind)
        for entry in uses.values():
            asset_id, version = entry["asset"], entry["version"]
            entry["kind"] = (
                None
                if asset_id is None
                else by_version[(asset_id, version)]
                if version is not None and (asset_id, version) in by_version
                else by_id.get(asset_id)
            )
        return {
            "assets": list(uses.values()),
            "handoffs": handoffs,
            "misses": misses,
            **({"access": access} if access else {}),
            "limits": "Counts are distinct facts per request. Configured records describe the opening mount and listed records describe what was shown. Reads and call outcomes describe execution. Their applicability and effect require checking the delivery against the originals. Mount sources are recorded per stage when known. Missing historical facts leave the stage unknown.",
        }

    def misses(self, days: int = 14, now: float | None = None) -> list[dict]:
        """Look-ups for a capability that served nothing over the last `days` days, oldest first (§77): each with its
        query, the kinds asked, the tool, the node, the conversation the user sees and the root request. The daily check
        pools them by need; a miss proves only that the look-up found nothing."""
        since = (now or time.time()) - days * 86400
        rows = self.store.db.execute("SELECT key, at, root, user_conversation, conversation, node, detail FROM work_facts WHERE kind='missed' AND at>=? ORDER BY at, key", (since,))
        return [{"key": row["key"], "at": row["at"], "root": row["root"], "user_conversation": row["user_conversation"], "conversation": row["conversation"], "node": row["node"], **json.loads(row["detail"])} for row in rows]

    def activity(self, days: int = 14, now: float | None = None) -> dict:
        """Each organization node's work over the last `days` days, for the organization's page
        (conversation-plans.md, target object model):
        - the requests it took part in, by acting there or by being handed work, each counted once however many copies
          of itself the node ran (what the Research Assistant does), and the work units handed to it (what an agent does),
          each per day;
        - how the work units handed to it came back (done, partly done, ended short);
        - the work units it is in now (handed in the last WORKING_HOURS with nothing back yet);
        - requests by its version."""
        now = now or time.time()
        since = now - days * 86400
        stamps = [time.strftime("%Y-%m-%d", time.localtime(since + 86400 * (index + 1))) for index in range(days)]
        nodes: dict[str, dict] = {}

        def node_of(name: str) -> dict:
            return nodes.setdefault(name, {"requests": set(), "units": set(), "daily": {}, "daily_units": {}, "outcomes": {"done": 0, "partial": 0, "ended": 0}, "working": set(), "last": 0.0, "versions": {}})

        # Single-source per-unit canonical identity shared by both total unit counts and working/outcome state:
        # `unit_uid` (globally unique across Studio DBs) > `unit_conversation` > `(parent_conversation, root, unit)`.
        def unit_identity(row, detail: dict) -> str:
            unit_uid = detail.get("unit_uid")
            if unit_uid:
                return f"uid:{unit_uid}"
            unit_conv = detail.get("unit_conversation")
            if unit_conv:
                return f"conv:{unit_conv}"
            return f"legacy:{row['conversation']}:{row['root']}:{detail.get('unit')}"

        def run_id(detail: dict) -> int | None:
            val = detail.get("run")
            return val if isinstance(val, int) and not isinstance(val, bool) else None

        # Monotone per-unit lifecycle precedence shared by dispatched (phase 0), unfinished return (phase 1),
        # and terminal return (phase 2).
        def advances(prev: dict, run: int | None, phase: int, at: float, seq: int, *, continued: bool = False) -> bool:
            if run is not None and prev["run"] is not None:
                return (run, phase, at, seq) > (prev["run"], prev["phase"], prev["at"], prev["seq"])
            if phase == 0:
                if run is not None and prev["run"] is None:
                    return True
                return bool(continued) and (at, seq) > (prev["at"], prev["seq"])
            return (at, seq) >= (prev["at"], prev["seq"])

        units_state: dict[str, dict] = {}
        rows = self.store.db.execute(
            "SELECT rowid, at, kind, root, conversation, node, agent_version, detail "
            "FROM work_facts WHERE at>=? ORDER BY at, rowid",
            (since,),
        )
        for seq, row in enumerate(rows):
            detail = json.loads(row["detail"])
            day = time.strftime("%Y-%m-%d", time.localtime(row["at"]))
            acting = [(row["node"], row["agent_version"])]
            # A platform agent that served the node there (the Planner making its plan) took part in the request too.
            if detail.get("service"):
                acting.append((detail["service"], None))
            if row["kind"] == "dispatched" and detail.get("to"):
                acting.append((detail["to"], detail.get("agent_version")))
                key = unit_identity(row, detail)
                run = run_id(detail)
                node_of(detail["to"])["units"].add(key)
                node_of(detail["to"])["daily_units"].setdefault(day, set()).add(key)
                prev = units_state.get(key)
                if prev is None:
                    units_state[key] = {
                        "to": detail["to"],
                        "at": row["at"],
                        "run": run,
                        "phase": 0,
                        "status": None,
                        "seq": seq,
                    }
                else:
                    if prev["to"] is None:
                        prev["to"] = detail["to"]
                    if advances(prev, run, 0, row["at"], seq, continued=bool(detail.get("continued"))):
                        prev["to"] = detail["to"]
                        prev["at"] = row["at"]
                        prev["run"] = run
                        prev["phase"] = 0
                        prev["status"] = None
                        prev["seq"] = seq
            elif row["kind"] == "returned":
                key = unit_identity(row, detail)
                status_val = str(detail.get("status", ""))
                run = run_id(detail)
                phase = 1 if status_val in UNFINISHED else 2
                prev = units_state.get(key)
                if prev is None:
                    units_state[key] = {
                        "to": detail.get("to"),
                        "at": row["at"],
                        "run": run,
                        "phase": phase,
                        "status": status_val,
                        "seq": seq,
                    }
                elif advances(prev, run, phase, row["at"], seq):
                    prev["at"] = row["at"]
                    if run is not None:
                        prev["run"] = run
                    prev["phase"] = phase
                    prev["status"] = status_val
                    prev["seq"] = seq
            for name, version in acting:
                entry = node_of(name)
                entry["requests"].add(row["root"])
                entry["daily"].setdefault(day, set()).add(row["root"])
                entry["last"] = max(entry["last"], row["at"])
                if version:
                    entry["versions"].setdefault(version, set()).add(row["root"])
        for key, item in units_state.items():
            if not item["to"]:
                continue
            entry = node_of(item["to"])
            status, at = item["status"], item["at"]
            if status is None or status in UNFINISHED:
                if now - at <= WORKING_HOURS * 3600:
                    entry["working"].add(key)
                continue
            entry["outcomes"][OUTCOME.get(status, "ended")] += 1
        return {
            "days": stamps,
            "nodes": {
                name: {
                    "requests": len(entry["requests"]),
                    "units": len(entry["units"]),
                    "daily": [len(entry["daily"].get(day, ())) for day in stamps],
                    "daily_units": [len(entry["daily_units"].get(day, ())) for day in stamps],
                    "outcomes": entry["outcomes"],
                    "working": len(entry["working"]),
                    "last": entry["last"] or None,
                    "versions": {version: len(roots) for version, roots in entry["versions"].items()},
                }
                for name, entry in nodes.items()
            },
        }

    def judge(self, root: str, conversations: list[str], items: list[dict]) -> dict:
        """Keep how each asset version did in one piece of work (one root request), as judged; a judgement its facts
        contradict is refused (a version never read or loaded in that work was not used; one read was selected; one
        loaded every turn cannot go unselected). What earlier turns of the conversation read is not this work's.
        One judgement per piece of work and version: judging again keeps the first."""
        seen: dict[tuple, dict] = {}
        for entry in self.matrix(conversations, root)["assets"]:
            counts = seen.setdefault((entry["asset"], entry["version"]), {"loaded": 0, "listed": 0, "read": 0})
            for kind in counts:
                counts[kind] += entry[kind]
        kept, refused = 0, []
        with self.store.transaction():
            for item in items:
                verdict, asset, version = item.get("verdict"), item.get("asset_id"), item.get("version")
                counts = seen.get((asset, version), {"loaded": 0, "listed": 0, "read": 0})
                used = counts["read"] or counts["loaded"]
                problem = (
                    f"{verdict} is not a verdict"
                    if verdict not in VERDICTS
                    else "it was never read or loaded in this work"
                    if verdict in ("effective", "used_ineffective", "used_poorly") and not used
                    else "it was read or loaded, or never shown"
                    if verdict == "not_selected" and (used or not counts["listed"])
                    else None
                )
                if problem:
                    refused.append({"asset_id": asset, "version": version, "verdict": verdict, "why": problem})
                    continue
                key = digest({"root": root, "asset": asset, "version": version})
                kept += self.store.db.execute(
                    "INSERT OR IGNORE INTO usage_judgements VALUES(?,?,?,?,?,?,?)", (key, time.time(), root, asset, version, verdict, str(item.get("reasons", ""))[:400])
                ).rowcount
        return {"kept": kept, "refused": refused}

    def of_asset(self, asset_id: str, version: str | None = None) -> dict:
        """One asset (or one version of it) in work since: in how many root requests it was loaded, listed or read, on
        which agents, and how it was judged to have done, the latest negative judgement kept beside earlier positive
        ones. Missing or unknown judgements prevent a transfer suggestion; positive observations are not a controlled
        effect estimate or evidence that the same skill will help another node."""
        clause, args = ("asset_id=? AND version=?", (asset_id, version)) if version else ("asset_id=?", (asset_id,))
        counts = {kind: 0 for kind in ("loaded", "listed", "read")}
        for row in self.store.db.execute(f"SELECT kind, COUNT(DISTINCT root) AS roots FROM work_facts WHERE {clause} GROUP BY kind", args):
            if row["kind"] in counts:
                counts[row["kind"]] = row["roots"]
        recent = [row["root"] for row in self.store.db.execute(f"SELECT root, MAX(at) AS last FROM work_facts WHERE {clause} AND kind IN ('loaded','listed','read') GROUP BY root ORDER BY last DESC LIMIT 20", args)]
        nodes = sorted({row["node"] for row in self.store.db.execute(f"SELECT DISTINCT node FROM work_facts WHERE {clause} AND kind IN ('read','loaded')", args)})
        judged = {verdict: 0 for verdict in VERDICTS}
        for row in self.store.db.execute(f"SELECT verdict, COUNT(*) AS n FROM usage_judgements WHERE {clause} GROUP BY verdict", args):
            judged[row["verdict"]] = row["n"]
        negative = self.store.db.execute(
            f"SELECT verdict, reasons, at FROM usage_judgements WHERE {clause} AND verdict IN ({','.join('?' * len(NEGATIVE))}) ORDER BY at DESC LIMIT 1", (*args, *NEGATIVE)
        ).fetchone()
        observed = self.store.db.execute(f"SELECT COUNT(DISTINCT root) FROM work_facts WHERE {clause} AND kind IN ('listed','read','loaded')", args).fetchone()[0]
        evaluated = sum(judged.values())
        unjudged = max(0, observed - evaluated)
        return {
            "asset_id": asset_id,
            "version": version,
            "roots": counts,
            "recent_roots": recent,
            "carriers": self.carriers(asset_id, version),
            "nodes": nodes,
            "judged": judged,
            "latest_negative": dict(negative) if negative else None,
            "observations": {"roots": observed, "judged": evaluated, "unjudged": unjudged, "unknown": judged["unknown"], "meaning": "Observations in earlier work, not a controlled effect estimate or evidence of transfer"},
            "may_try_elsewhere": judged["effective"] >= TRANSFER_OBSERVATIONS and not unjudged and not judged["unknown"] and not any(judged[verdict] for verdict in NEGATIVE),
        }

    def readers(self, asset_ids: list[str], days: int = 30, now: float | None = None) -> dict[str, dict[str, int]]:
        """Which agents read or were shown in full each asset over the last `days` days, by the root requests they did it
        in: who actually uses an asset, which tells a private asset from a shared one and weighs a consolidation's cases
        (platform design §303). Being listed is not being read."""
        found: dict[str, dict[str, int]] = {asset_id: {} for asset_id in asset_ids}
        if not asset_ids:
            return found
        since = (now or time.time()) - days * 86400
        marks = ",".join("?" * len(asset_ids))
        for row in self.store.db.execute(f"SELECT asset_id, node, COUNT(DISTINCT root) AS roots FROM work_facts WHERE asset_id IN ({marks}) AND kind IN ('read','loaded') AND at>=? GROUP BY asset_id, node", (*asset_ids, since)):
            found[row["asset_id"]][row["node"]] = row["roots"]
        return found

    def carriers(self, asset_id: str, version: str | None = None) -> list[dict]:
        """What else the user stated reached an agent where this asset served (platform design §214.2): in the root
        requests where it was read or loaded, the UserCard and the memory entries the user's words made that the same
        agent loaded, read or was handed, with how often each. Listed and never read, it was shown, not used. A change
        that shares its work with one of them was not seen to work alone."""
        from raqs.assets import USERCARD

        clause, args = ("asset_id=? AND version=?", (asset_id, version)) if version else ("asset_id=?", (asset_id,))
        served = self.store.db.execute(f"SELECT DISTINCT root, node FROM work_facts WHERE {clause} AND kind IN ('read','loaded')", args).fetchall()
        stated: dict[tuple[str, str], bool] = {}

        def said(identity: str, at: str) -> bool:
            if (identity, at) not in stated:
                row = self.store.db.execute("SELECT body FROM assets WHERE id=? AND version=?", (identity, at)).fetchone()
                content = json.loads(row["body"]).get("content", {}) if row else {}
                stated[(identity, at)] = identity == USERCARD or bool(content.get("said"))
            return stated[(identity, at)]

        found: dict[tuple[str, str], dict] = {}
        for use in served:
            for row in self.store.db.execute(
                "SELECT kind, asset_id, version, detail FROM work_facts WHERE root=? AND node=? AND kind IN ('read','loaded') AND asset_id IS NOT NULL AND asset_id != ?",
                (use["root"], use["node"], asset_id),
            ):
                if not row["version"] or not said(row["asset_id"], row["version"]):
                    continue
                item = found.setdefault((row["asset_id"], row["version"]), {"asset_id": row["asset_id"], "version": row["version"], "loaded": 0, "read": 0, "handed": 0, "roots": set()})
                item[row["kind"]] += 1
                item["handed"] += int(bool(json.loads(row["detail"]).get("handed")))
                item["roots"].add(use["root"])
        return [{**item, "roots": len(item["roots"])} for item in sorted(found.values(), key=lambda item: (-len(item["roots"]), item["asset_id"]))]

    def judged_at(self, asset_id: str, node: str) -> dict:
        """How one skill did at one agent, from the judgements of root requests in which that agent alone read or loaded
        it (a judgement of work where several agents used it does not say which of them it helped); any version."""
        rows = self.store.db.execute(
            """SELECT j.verdict, COUNT(*) AS n FROM usage_judgements j
               WHERE j.asset_id=? AND j.root IN (
                 SELECT root FROM work_facts WHERE asset_id=? AND kind IN ('read','loaded')
                 GROUP BY root HAVING COUNT(DISTINCT node)=1 AND MAX(node)=?)
               GROUP BY j.verdict""",
            (asset_id, asset_id, node),
        )
        judged = {verdict: 0 for verdict in VERDICTS}
        for row in rows:
            judged[row["verdict"]] = row["n"]
        return judged

    @staticmethod
    def _row(row) -> dict:
        return {**{key: row[key] for key in ("kind", "root", "user_conversation", "conversation", "node", "agent_version", "asset_id", "version", "at")}, "detail": json.loads(row["detail"])}
