"""Outputs: what agents delivered, kept for the user and for later work (platform design §46, product design §15).

An output is what one piece of work delivered: a body, the text the work handed over, kept as a file the host writes;
the things the work made that stand by themselves, attached by reference (a study's report, a ranking, a file, a
dataset, a factor, a strategy); where it came from; and what it used. There are no kinds: whatever was delivered is
read the same way, and what it made is told apart by its attachments.

The host derives each conversation's outputs from its records and sends them as one set. The ones it no longer names
are kept and stay readable, labelled by what became of their work (platform design §58.11): `taken_back`, when the
host says a revert took back their unit, entry or request, else `replaced`. A conversation removed keeps its outputs
current, marked as from a removed conversation. The engine keeps
the records and says what the attachments it holds are. Pages call outputs Artifacts; the engine's `artifacts` are a
study's evidence records, a different thing.
"""

from __future__ import annotations

import hashlib
import json
import re
import time

from pydantic import Field

from raqs.contracts import Refusal, Value, canonical, digest

PAGE = 30
# What an output is once its conversation no longer derives it (§58.11); both are kept and readable.
KEPT_STATES = ("taken_back", "replaced")
# What an attachment refers to: a study's report, a ranking (the engine's comparison record), a workspace file, a
# dataset snapshot, a custom factor on the dataset that carries it, a strategy.
ATTACHMENT_KINDS = ("study", "comparison", "file", "dataset", "factor", "strategy")


class OutputSpec(Value):
    """One output of a conversation, as the host derives it from the conversation's records."""

    # Stable within the conversation: `unit:<name>`, `file:<path>`, `study:<thread root>`, `ranking:<artifact>`,
    # `reply:<entry>`, `campaign:<id>`.
    key: str = Field(min_length=1, max_length=400)
    title: str = Field(min_length=1, max_length=200)
    summary: str = Field(default="", max_length=600)
    # The body's workspace path and the digest of the text the host last wrote there; an agent's later edit of the file
    # changes the file, not the digest.
    body: str | None = Field(default=None, max_length=600)
    body_digest: str | None = Field(default=None, max_length=80)
    # For a body the host derives: the digest of the facts it renders. Its version follows this key, so the same facts
    # rendered again replace the body in place (platform design §175); without it the version follows body_digest.
    content_key: str | None = Field(default=None, max_length=80)
    attachments: tuple[str, ...] = Field(default=(), max_length=200)
    # Studio has already captured these raw bytes in the existing workspace history.
    file_versions: dict[str, str | None] | None = None
    source: dict = Field(default_factory=dict)
    # What it used: evidence handles it cites.
    evidence: tuple[str, ...] = Field(default=(), max_length=40)
    at: float = Field(description="When its content last changed at its source: the work completed, the step was delivered, the reply was kept, the campaign finished")


def ensure_tables(store) -> None:
    columns = {row["name"] for row in store.db.execute("PRAGMA table_info(outputs)")}
    if columns and "attachments" not in columns:
        # Outputs before §46 had kinds and engine-written reports and rankings. The host derives every output again from
        # the conversations' records at its next start, so the old rows are dropped rather than converted.
        store.db.execute("DROP TABLE outputs")
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS outputs (
      id TEXT PRIMARY KEY, conversation TEXT, source_key TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      body TEXT, body_digest TEXT, attachments TEXT NOT NULL, used TEXT NOT NULL, source TEXT NOT NULL, project TEXT,
      state TEXT NOT NULL, version INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL,
      updated REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS outputs_by_conversation ON outputs(conversation, state);
    CREATE INDEX IF NOT EXISTS outputs_by_time ON outputs(state, updated);
    CREATE INDEX IF NOT EXISTS outputs_by_body ON outputs(body, body_digest);
    CREATE TABLE IF NOT EXISTS output_publications (
      id TEXT PRIMARY KEY, output TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT NOT NULL, at REAL NOT NULL, input_hash TEXT,
      UNIQUE(output, request));
    CREATE INDEX IF NOT EXISTS output_publications_by_output ON output_publications(output, at, id);
    CREATE INDEX IF NOT EXISTS output_publications_by_body ON output_publications(
      json_extract(manifest, '$.body.path'), json_extract(manifest, '$.body.sha256'));
    """)
    # Earlier builds voided what a conversation no longer derived; those rows are kept and read as replaced (§58.11).
    store.db.execute("UPDATE outputs SET state='replaced' WHERE state='void'")
    if "content_key" not in {row["name"] for row in store.db.execute("PRAGMA table_info(outputs)")}:
        store.db.execute("ALTER TABLE outputs ADD COLUMN content_key TEXT")
    if "publication" not in {row["name"] for row in store.db.execute("PRAGMA table_info(outputs)")}:
        store.db.execute("ALTER TABLE outputs ADD COLUMN publication TEXT")
    if "input_hash" not in {row["name"] for row in store.db.execute("PRAGMA table_info(output_publications)")}:
        store.db.execute("ALTER TABLE output_publications ADD COLUMN input_hash TEXT")
    store.db.commit()


def output_id(*parts: str) -> str:
    return "output-" + hashlib.sha256("\x1f".join(parts).encode()).hexdigest()[:16]


class Outputs:
    def __init__(self, app):
        self.app, self.store = app, app.store
        ensure_tables(self.store)

    # What the host keeps for a conversation.

    def sync(self, conversation: str, project: str | None, outputs: list[OutputSpec], *, released: bool = False, taken_back: dict | None = None) -> dict:
        """The conversation's outputs as its records say they are now: each named one is written, updated or made
        current again. The others are kept: `taken_back` when the host's `taken_back` (units, entries, requests its
        reverts took back) holds their source, else `replaced`. A new body is a new version. `released` is a
        conversation being removed: what it names stays current, marked as from a removed conversation."""
        back = taken_back or {}
        units, entries, requests = set(back.get("units") or ()), {int(item) for item in back.get("entries") or ()}, set(back.get("requests") or ())
        now = time.time()
        named = {}
        changed = 0
        with self.store.transaction():
            for spec in outputs:
                key = output_id("conversation", conversation, spec.key)
                named[key] = spec.key
                changed += self._project(key, conversation, project, spec, released=released)
            for row in self.store.db.execute("SELECT id, source FROM outputs WHERE conversation=? AND state='current'", (conversation,)).fetchall():
                if row["id"] not in named:
                    source = json.loads(row["source"] or "{}")
                    back_now = source.get("unit") in units or source.get("entry") in entries or (source.get("request") is not None and source.get("request") in requests)
                    self.store.db.execute("UPDATE outputs SET state=?, updated=? WHERE id=?", ("taken_back" if back_now else "replaced", now, row["id"]))
                    changed += 1
        return {"outputs": sorted(named), "changed": changed}

    def _project(self, key: str, conversation: str, project: str | None, spec: OutputSpec, *, released=False, publication=None) -> bool:
        for ref in spec.attachments:
            if ref.partition(":")[0] not in ATTACHMENT_KINDS:
                raise Refusal("output_attachment", f"Attachments are {', '.join(ATTACHMENT_KINDS)}: {ref}")
        row = self.store.db.execute("SELECT * FROM outputs WHERE id=?", (key,)).fetchone()
        source = {**spec.source, **({"conversation_removed": True} if released else {})}
        content_key = spec.content_key if spec.content_key is not None else (row["content_key"] if row is not None else None)
        if publication is None and spec.source.get("call"):
            submitted = self.store.db.execute("SELECT id, manifest FROM output_publications WHERE output=? AND request=?", (key, spec.source["call"])).fetchone()
            if submitted and json.loads(submitted["manifest"]).get("body", {}).get("sha256") == spec.body_digest:
                publication = submitted["id"]
        if publication is None and spec.file_versions is not None and spec.body and spec.body_digest:
            manifest = self._manifest(spec)
            current = self.store.db.execute("SELECT manifest FROM output_publications WHERE id=?", (row["publication"],)).fetchone() if row and row["publication"] else None
            publication = row["publication"] if current and current["manifest"] == manifest else self._remember(key, "sync:" + hashlib.sha256(manifest.encode()).hexdigest(), manifest, spec.at)
        publication = publication or (row["publication"] if row else None)
        values = (spec.title, spec.summary, spec.body, spec.body_digest, json.dumps(list(spec.attachments)), json.dumps(list(spec.evidence)), json.dumps(source, sort_keys=True), project, content_key, publication)
        if row is None:
            self.store.db.execute(
                "INSERT INTO outputs(id, conversation, source_key, title, summary, body, body_digest, attachments, used, source, project, content_key, publication, state, version, pinned, created, updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (key, conversation, spec.key, *values, "current", 1, 0, spec.at, spec.at),
            )
            return True
        if (row["title"], row["summary"], row["body"], row["body_digest"], row["attachments"], row["used"], row["source"], row["project"], row["content_key"], row["publication"]) == values and row["state"] == "current":
            return False
        new_content = row["content_key"] is not None and row["content_key"] != spec.content_key if spec.content_key is not None else row["body_digest"] is not None and row["body_digest"] != spec.body_digest
        self.store.db.execute(
            "UPDATE outputs SET title=?, summary=?, body=?, body_digest=?, attachments=?, used=?, source=?, project=?, content_key=?, publication=?, state='current', version=?, updated=? WHERE id=?",
            (*values, row["version"] + int(new_content), max(row["updated"], spec.at), key),
        )
        if row["project"] and row["project"] != project:
            self.app.projects.unplace(row["project"], "output", key)
        return True

    def _study_version(self, study: str, *, latest: bool) -> dict:
        current = self.app.studies.thread(study)[-1] if latest else study
        # Freeze the professional reader as one original. Its narrative and evidence cannot follow the study's head.
        report = self.app.studies.report(current)
        return {"study_id": current, "narrative_version": report["narrative_version"], "report": self.store.put(report, kind="published_study_report", scope="shared", refs=[current])}

    def _manifest(self, spec: OutputSpec) -> str:
        studies = {}

        def study_version(study, *, latest=False):
            key = (study, latest)
            if key not in studies:
                try:
                    studies[key] = self._study_version(study, latest=latest)
                except Refusal:
                    studies[key] = {"missing": True}
            return studies[key]

        attachments = []
        for ref in spec.attachments:
            kind, _, value = ref.partition(":")
            item = self.attachment(ref, full=True)
            if kind == "file":
                sha = (spec.file_versions or {}).get(value)
                item.update(sha256=sha, **({"missing": True} if sha is None else {}))
            if kind == "study" and not item.get("missing"):
                item.update(study_version(value, latest=True))
            attachments.append(item)
        evidence = []
        for ref in spec.evidence:
            head = ref.split(":", 1)[0]
            if head.startswith(("study-", "task-")):
                evidence.append({"ref": ref, **study_version(head)})
            elif head.startswith("art-"):
                artifact = self.store.db.execute("SELECT sha256 FROM artifacts WHERE id=?", (head,)).fetchone()
                evidence.append({"ref": ref, **({"sha256": artifact["sha256"]} if artifact else {"missing": True})})
            else:
                # Native Work receipts, versioned resources and run/dataset ids already have exact identity.
                evidence.append({"ref": ref})
        source = {key: value for key, value in spec.source.items() if key != "submitted"}
        return canonical({"title": spec.title, "summary": spec.summary, "body": {"path": spec.body, "sha256": spec.body_digest}, "attachments": attachments, "evidence": evidence, "source": source})

    def _remember(self, output: str, request: str, manifest: str, at: float, input_hash: str | None = None) -> str:
        row = self.store.db.execute("SELECT id, manifest FROM output_publications WHERE output=? AND request=?", (output, request)).fetchone()
        if row:
            if row["manifest"] != manifest:
                raise Refusal("publication_conflict", "This publication request already recorded a different manifest")
            return row["id"]
        publication = "pub-" + hashlib.sha256(f"{output}\x1f{request}".encode()).hexdigest()[:24]
        self.store.db.execute("INSERT INTO output_publications (id, output, request, manifest, at, input_hash) VALUES(?,?,?,?,?,?)", (publication, output, request, manifest, at, input_hash))
        return publication

    def publish(self, conversation: str, project: str | None, request: str, spec: OutputSpec) -> dict:
        if not spec.body or not spec.body_digest or spec.file_versions is None:
            raise Refusal("publication_body", "A formal publication needs its stored body and exact file versions")
        key = output_id("conversation", conversation, spec.key)
        input_hash = digest(spec.model_dump(exclude={"at", "content_key"}))
        with self.store.transaction():
            previous = self.store.db.execute("SELECT id, input_hash FROM output_publications WHERE output=? AND request=?", (key, request)).fetchone()
            if previous and previous["input_hash"] is not None:
                if previous["input_hash"] != input_hash:
                    raise Refusal("publication_conflict", "This publication request already recorded different inputs")
                return self.publication(key, previous["id"])
            manifest = self._manifest(spec)
            if any(item.get("missing") for item in json.loads(manifest)["attachments"]):
                raise Refusal("publication_attachment", "A declared attachment has no exact readable version")
            publication = self._remember(key, request, manifest, spec.at, input_hash)
            if not previous:
                self._project(key, conversation, project, spec, publication=publication)
        return self.publication(key, publication)

    def publication(self, output: str, publication: str) -> dict:
        described = self.store.db.execute("SELECT conversation, state, publication FROM outputs WHERE id=?", (output,)).fetchone()
        row = self.store.db.execute("SELECT id, manifest, at FROM output_publications WHERE output=? AND id=?", (output, publication)).fetchone()
        if described is None or row is None:
            raise Refusal("publication_missing", f"No publication {publication} belongs to {output}")
        return {"id": output, "publication": publication, "at": row["at"], "conversation": described["conversation"], "state": described["state"], "current": described["publication"] == publication and described["state"] == "current", **json.loads(row["manifest"])}

    def publications(self, output: str) -> list[dict]:
        return [dict(row) for row in self.store.db.execute("SELECT id AS publication, at, json_extract(manifest, '$.body.sha256') AS body_sha256 FROM output_publications WHERE output=? ORDER BY at DESC, rowid DESC", (output,))]

    def publication_report(self, output: str, publication: str, index: int) -> dict:
        items = self.publication(output, publication)["attachments"]
        if index < 0 or index >= len(items) or not items[index].get("report"):
            raise Refusal("publication_missing", "That publication has no such stored Study report")
        return self._published_report(items[index]["report"])

    def publication_evidence(self, output: str, publication: str, reference: str, offset: int = 0) -> dict:
        evidence = next((item for item in self.publication(output, publication)["evidence"] if item["ref"] == reference), None)
        if not evidence or evidence.get("missing"):
            raise Refusal("publication_missing", "That evidence version is unavailable in this publication")
        if evidence.get("report"):
            return self._published_report(evidence["report"])
        head, _, section = reference.partition(":")
        if head.startswith("art-") and evidence.get("sha256"):
            from raqs.contracts import canonical
            from raqs.evidence import page_text, require_workspace_artifact, select_reference

            require_workspace_artifact(self.store, head)
            if self.store.artifact_meta(head)["sha256"] != evidence["sha256"]:
                raise Refusal("publication_missing", "That evidence version has changed")
            try:
                original = self.store.artifact(head)
            except (OSError, ValueError) as error:
                raise Refusal("publication_missing", "That exact evidence artifact is unavailable") from error
            selected = select_reference(original, head, section) if section else original
            return page_text(canonical(selected), {"evidence_ref": reference, "sha256": evidence["sha256"]}, offset)
        raise Refusal("publication_missing", "Open this exact evidence reference with its original reader")

    def _published_report(self, report: str) -> dict:
        try:
            return self.store.artifact(report)
        except (Refusal, OSError, ValueError) as error:
            raise Refusal("publication_missing", "That exact Study report is unavailable") from error

    def evidence_labels(self, handles: list[str]) -> dict[str, dict]:
        """What each cited handle is, in words its owner's record gives (platform design §175): a run or an artifact by
        what it measured and for which candidate, a dataset by its name and dates, a part of an artifact after it; with
        the study it belongs to. A handle whose record cannot be read is left out, to be shown as cited."""
        labels = {}
        for handle in handles:
            head, _, section = handle.partition(":")
            try:
                found = self._labelled(head)
            except Exception:  # noqa: BLE001 - a label is a convenience; the handle stays as cited
                found = None
            if found is None:
                continue
            words = re.sub(r"\[[^\]]*\]", "", section).strip("/").replace("/", " ").replace("_", " ").strip()
            labels[handle] = {**found, "label": f"{found['label']} · {words}" if words else found["label"]}
        return labels

    def _labelled(self, head: str) -> dict | None:
        if head.startswith("run-"):
            row = self.store.db.execute(
                "SELECT task_id, candidate, split, look, purpose, artifact_id FROM runs WHERE id=?", (head,)
            ).fetchone()
            if row is None:
                return None
            kind = "Signal diagnostic" if row["purpose"] == "factor" else {"accept": "Holdout evaluation", "track": "Tracking run"}.get(row["split"], "Backtest run")
            name = json.loads(row["candidate"] or "{}").get("name")
            return {
                "label": f"{kind} · {name}" if name else kind,
                "study": row["task_id"],
                "run": head,
                "purpose": row["purpose"],
                "has_artifact": bool(row["artifact_id"]),
            }
        if head.startswith("art-"):
            row = self.store.db.execute("SELECT kind, task_id, scope, refs FROM artifacts WHERE id=?", (head,)).fetchone()
            if row is None:
                return None
            kind = {"backtest": "Backtest run", "factor_analysis": "Factor analysis"}.get(row["kind"], row["kind"].replace("_", " ").capitalize())
            # A factor projection carries its source receipt's candidate (factors.project_diagnostics), and its source's
            # light copy names it without parsing the projection's whole factor tables, tens of megabytes (X0 PERF-03).
            refs = json.loads(row["refs"] or "[]")
            try:
                candidate = self.store.artifact_light(refs[0] if row["kind"] == "factor_projection" and refs else head, task_id=row["task_id"]).get("candidate") or {}
            except Refusal:
                try:
                    candidate = self.store.artifact_light(head, task_id=row["task_id"]).get("candidate") or {}
                except Refusal:
                    candidate = {}
            name = candidate.get("name") or candidate.get("expression") if isinstance(candidate, dict) else None
            # Map direct run artifacts and 1-hop derived audit/analysis artifacts back to their owning run cheaply.
            owner_run = self.store.db.execute("SELECT id, purpose FROM runs WHERE artifact_id=?", (head,)).fetchone()
            if owner_run is None:
                for ref in refs:
                    if isinstance(ref, str) and ref.startswith("art-"):
                        owner_run = self.store.db.execute("SELECT id, purpose FROM runs WHERE artifact_id=?", (ref,)).fetchone()
                        if owner_run is not None:
                            break
            return {
                "label": f"{kind} · {name}" if name else kind,
                "study": row["task_id"],
                **({"run": owner_run["id"], "purpose": owner_run["purpose"]} if owner_run is not None else {}),
            }
        if head.startswith("factor-"):
            row = self.store.db.execute("SELECT name FROM factors WHERE id=?", (head,)).fetchone()
            if row is None:
                return None
            return {"label": f"Factor · {row['name']}", "factor": head}
        if head.startswith("strategy-"):
            row = self.store.db.execute(
                "SELECT body FROM assets WHERE id=? ORDER BY active DESC, created DESC LIMIT 1", (head,)
            ).fetchone()
            if row is None:
                return None
            name = json.loads(row["body"]).get("name") or head
            return {"label": f"Strategy · {name}", "strategy": head}
        if head.startswith("data-"):
            # The gateway names a dataset as every page does, from these fields (studio/src/shared/names.ts).
            meta = self.app.datasets.metadata(head)
            dates = meta.get("dates") or []
            source = meta.get("source") or {}
            return {
                "label": f"Dataset · {source.get('name') or head}" + (f" · {dates[0]} to {dates[-1]}" if dates else ""),
                "dataset": head,
                "source": {key: source[key] for key in ("kind", "name", "index", "clock", "derived") if key in source},
                **({"first": dates[0], "last": dates[-1]} if dates else {}),
            }
        return None

    def pin(self, output_id: str, pinned: bool) -> dict:
        """The user keeps an output at hand; the one state of an output that is the user's."""
        with self.store.transaction():
            if not self.store.db.execute("UPDATE outputs SET pinned=? WHERE id=?", (1 if pinned else 0, output_id)).rowcount:
                raise Refusal("output_missing", f"No output {output_id}")
        return {"id": output_id, "pinned": pinned}

    # Reading.

    def body_work_references(self, versions: list[dict]) -> list[list[str]]:
        """Find the lineage of exact workspace bytes in current projections and frozen publications."""
        refs = [set() for _ in versions]
        rows = self.store.db.execute("""
          WITH wanted AS (
            SELECT key AS idx, json_extract(value, '$.path') AS path, json_extract(value, '$.sha256') AS sha
            FROM json_each(?)
          )
          SELECT idx, json_extract(source, '$.work') AS work, used AS evidence, 0 AS frozen
          FROM wanted CROSS JOIN outputs WHERE body=path AND body_digest=sha
          UNION ALL
          SELECT idx, json_extract(manifest, '$.source.work'), json_extract(manifest, '$.evidence'), 1
          FROM wanted CROSS JOIN output_publications
          WHERE json_extract(manifest, '$.body.path')=path AND json_extract(manifest, '$.body.sha256')=sha
        """, (json.dumps(versions),))
        for row in rows:
            evidence = json.loads(row["evidence"])
            if row["frozen"]:
                evidence = [item["ref"] for item in evidence]
            refs[row["idx"]].update(ref for ref in [row["work"], *evidence] if isinstance(ref, str) and ref.startswith(("work:", "work-file:")))
        return [sorted(group) for group in refs]

    def file_holders(self) -> dict[str, list[dict]]:
        """The outputs that hold each workspace file, by path, in every state an output is kept in, newest first: as
        their text (`as`: "text", the file submitted as the output) or attached (`as`: "attached"). How a file's page and
        Documents say which Artifacts hold it (§132)."""
        held: dict[str, list[dict]] = {}
        rows = self.store.db.execute(f"SELECT id, title, state, attachments, source FROM outputs WHERE state IN ('current', {', '.join('?' * len(KEPT_STATES))}) ORDER BY updated DESC, id", KEPT_STATES)
        for row in rows:
            main = json.loads(row["source"]).get("file")
            roles = ([(main, "text")] if isinstance(main, str) and main else []) + [(ref.partition(":")[2], "attached") for ref in json.loads(row["attachments"]) if ref.partition(":")[0] == "file"]
            for path, role in roles:
                held.setdefault(path, []).append({"id": row["id"], "title": row["title"], "state": row["state"], "as": role})
        return held

    def describe(self, output_id: str, *, current: bool = False) -> dict:
        """One output as a page or an agent reads it, its attachments described. A project decides what a conversation
        is shown, not what it may read (platform design §41): any output can be read, a taken-back or replaced one too
        (§58.11). With `current`, as for work that builds on it, one that is not current says so beside it."""
        row = self.store.db.execute("SELECT * FROM outputs WHERE id=?", (output_id,)).fetchone()
        if row is None:
            raise Refusal("output_missing", f"No output {output_id}")
        described = self._described(row, full=True)
        if current and row["state"] != "current":
            what = "its request was taken back" if row["state"] == "taken_back" else "later work replaced it"
            described["not_current"] = f"Not current: {what}. It is kept as it was; build on it only when the user asks for it."
        return described

    def index(self, project: str, kept: bool = True) -> list[dict]:
        """A project's outputs without their bodies, newest first: what a project tree counts and orders before it reads
        one page of titles (§193 P1)."""
        states = f"state IN ('current',{','.join(repr(state) for state in KEPT_STATES)})" if kept else "state='current'"
        rows = self.store.db.execute(f"SELECT id, updated, state FROM outputs WHERE project=? AND {states} ORDER BY updated DESC", (project,)).fetchall()
        return [{"id": row["id"], "updated": row["updated"], "state": row["state"]} for row in rows]

    def list(self, *, project: str | None = None, label: str | None = None, conversation: str | None = None, pinned: bool | None = None,
             query: str | None = None, limit: int = PAGE, offset: int = 0, kept: bool = False, thorough: bool = True, unfiled: bool = False,
             ids: list[str] | None = None) -> dict:
        """Outputs newest first, a page at a time; with `query`, those whose title or summary is about it, best first, as
        the retrieval core ranks them (§69; `thorough` false for a turn's quick recall). Current ones only, unless `kept`
        adds those taken back or replaced (§58.11), each labelled by its state."""
        if label not in (None, "backtested"):
            raise Refusal("output_label", "The label that filters is backtested")
        where, args = ([f"state IN ('current',{','.join(repr(state) for state in KEPT_STATES)})"] if kept else ["state='current'"]), []
        if project and unfiled:
            raise Refusal("output_scope", "An output is either in a project or not in any; choose one")
        if project:
            where.append("project=?")
            args.append(project)
        if unfiled:
            where.append("project IS NULL")
        if conversation:
            where.append("conversation=?")
            args.append(conversation)
        if pinned is not None:
            where.append("pinned=?")
            args.append(1 if pinned else 0)
        # Named outputs (§193 P2): one page of a tree reads exactly its members, however old.
        if ids is not None:
            where.append(f"id IN ({','.join('?' for _ in ids) or 'NULL'})")
            args.extend(ids)
        rows = self.store.db.execute(f"SELECT * FROM outputs WHERE {' AND '.join(where)} ORDER BY updated DESC", args).fetchall()
        described = [self._described(row) for row in rows]
        if label == "backtested":
            described = [item for item in described if "backtested" in item["labels"]]
        if query:
            by_id = {item["id"]: item for item in described}
            order, _ = self.app.retrieval.ranked(OutputAdapter(self.store), query, set(by_id), thorough=thorough, limit=max(30, offset + limit))
            described = [by_id[key] for key in order if key in by_id]
        page = described[offset : offset + limit]
        total = len(described)
        return {"outputs": page, "total": total, "next_offset": offset + len(page) if offset + len(page) < total else None}

    def attachment(self, ref: str, full: bool = False) -> dict:
        """What one attachment is, for a list line or a chip: its kind, a title, and the facts that say what it holds.
        A file is the host's to describe; the engine names its path."""
        kind, _, value = ref.partition(":")
        item: dict = {"ref": ref, "kind": kind}
        try:
            if kind == "study":
                newest = self.app.studies.thread(value)[-1]
                row = self.app.studies.row(newest)
                item.update(id=newest, title=row["title"], line=row["verdict"] or "", state=row["state"], experiments=self.store.task(newest)["experiments"], simulated=bool(row["simulated"]), versions=len(self.app.studies.thread(value)))
            elif kind == "comparison":
                meta = self.store.artifact_meta(value)
                if meta["kind"] != "cohort_selection":
                    return {**item, "id": value, "title": value, "missing": True, "reason": "not_a_cohort_comparison"}
                body = self.store.artifact(value)
                ranking = body.get("ranking") or []
                pbo = (body.get("diagnostics") or {}).get("pbo")
                pbo = pbo.get("pbo") if isinstance(pbo, dict) else pbo
                item.update(
                    id=value,
                    measured=bool(ranking),
                    title=f"Ranking of {len(ranking)} strategies",
                    line=(f"{ranking[0]['candidate']} first; {body.get('trials', '—')} experiments counted as trials" + (f"; overfitting probability {pbo:.0%}" if isinstance(pbo, (int, float)) else "")) if ranking else "",
                    simulated=any(self.app.studies.row(member["study_id"])["simulated"] for member in ranking),
                    **({"ranking": body} if full else {}),
                )
            elif kind == "dataset":
                meta = self.app.datasets.metadata(value)
                item.update(id=value, title=meta["source"].get("name") or value, line=f"{meta.get('start', '')} to {meta.get('end', '')}", simulated=meta["source"].get("kind") == "simulated")
            elif kind == "factor" and value.startswith("factor-"):
                # A factor in the library (platform design §47): its name and its headline evaluation.
                factor = self.app.factors.read(value)
                headline = factor["headline"]
                metrics = headline["metrics"] if headline else {}
                item.update(id=value, title=factor["name"], line=(f"IC {metrics['ic']:.3f} at {headline['horizon']} days over {headline['window'][0]} to {headline['window'][1]}" if headline and metrics.get("ic") is not None else (factor.get("method") or {}).get("description") or "Not evaluated yet"), simulated=bool(headline and headline["simulated"]))
            elif kind == "factor":
                # Kept by outputs from before the library: the field on the dataset that carries it.
                field, _, dataset = value.partition("@")
                item.update(id=dataset, title=f"Factor {field}", line=self.app.datasets.custom_fields(dataset).get(field) or "")
            elif kind == "strategy":
                asset = self.app.assets.active(value)
                item.update(id=value, title=asset["asset"]["name"], line=f"version {asset['version'][:8]}")
            elif kind == "file":
                item.update(id=value, title=value.rsplit("/", 1)[-1])
        except Refusal:
            item.update(id=value, title=value, missing=True)
        return item

    def _described(self, row, full: bool = False) -> dict:
        attachments = [self.attachment(ref, full) for ref in json.loads(row["attachments"])]
        measured = any((item["kind"] == "study" and item.get("experiments")) or (item["kind"] == "comparison" and item.get("measured") and not item.get("missing")) for item in attachments)
        simulated = any(item.get("simulated") for item in attachments)
        return {
            "id": row["id"],
            "title": row["title"],
            "summary": row["summary"],
            "state": row["state"],
            "labels": [*(["backtested"] if measured else []), *(["simulated"] if simulated else [])],
            "conversation": row["conversation"],
            "projects": [row["project"]] if row["project"] else [],
            "source": json.loads(row["source"]),
            "evidence": json.loads(row["used"]),
            "attachments": attachments,
            "body": row["body"],
            "body_digest": row["body_digest"],
            "versions": row["version"],
            "publication": row["publication"],
            "pinned": bool(row["pinned"]),
            "created": row["created"],
            "updated": row["updated"],
        }


class OutputAdapter:
    """Outputs for the retrieval core (§69.3): every output in any state, versioned by its version and last update; a
    finder's filters keep the ones it lists. Its title and summary are matched; its body is a workspace file (§69 step 4),
    except an adopted Work file's read-only version view, whose text is indexed with the output (§203.1)."""

    kind = "output"

    def __init__(self, store):
        self.store = store

    def versions(self):
        return {row["id"]: f"{row['version']}:{row['updated']}" for row in self.store.db.execute("SELECT id, version, updated FROM outputs")}

    def document(self, document_id):
        from raqs.retrieval import Chunk, Document
        from raqs.workspace_index import text_chunks, version_view_text

        row = self.store.db.execute("SELECT * FROM outputs WHERE id=?", (document_id,)).fetchone()
        chunks = [Chunk("title", row["title"], {"output": document_id}), Chunk("summary", row["summary"] or "", {"output": document_id})]
        # An adopted Work file's body is a read-only version view the file index does not walk; its text is indexed here.
        if row["body"] and (text := version_view_text(self.store.root, row["body"])) is not None:
            chunks.extend(text_chunks(text, {"output": document_id}))
        return Document("output", document_id, f"{row['version']}:{row['updated']}", row["title"], tuple(chunks), row["created"])
