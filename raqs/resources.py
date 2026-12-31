"""Versioned document inventory: preserved originals, extracted pages, and replaceable derived indexes.

The extracted page text is the only citable text. A deterministic section tree and figure index (raqs.outline), a
search index and model-written node summaries are derived from it and rebuilt whenever the index version changes;
summaries help choose what to read and are never evidence.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
import uuid
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from raqs.contracts import Refusal, canonical, digest
from raqs.outline import INDEX_VERSION, build, extract_refs, pdf_layout
from raqs.retrieval import PASSAGE_TOKENS, passage_chunks

SUMMARY_INPUT = 6000
SUMMARY_LIMIT = 1200

_SEC_FORM = re.compile(r"(?im)^\s*(FORM\s+(?:10-Q|10-K|8-K|20-F|6-K)(?:/A)?)\s*$")
_SEC_PERIOD = re.compile(r"(?im)^\s*(For the (?:quarterly period|fiscal year|transition period) ended [^\n]{4,60})\s*$")
_SEC_REGISTRANT_MARKER = re.compile(r"(?i)\(exact name of registrant")
_SEC_FILE_NUMBER = re.compile(r"(?i)^commission file number\b")


def _document_label(title: str, cover: str) -> str:
    """Compact document identity for unrestricted multi-document retrieval; enriches generic SEC filing titles
    (e.g. '10-Q', 'goog-20260930') with statutory cover-page registrant, form and reporting period."""
    clean_title = re.sub(r"[\s\xa0]+", " ", title).strip()
    head = cover[:2400]
    if "SECURITIES AND EXCHANGE COMMISSION" not in head.upper():
        return clean_title
    form = _SEC_FORM.search(head)
    if not form:
        return clean_title
    lines = [re.sub(r"[\s\xa0]+", " ", line).strip() for line in head.splitlines()]
    lines = [line for line in lines if line and not re.fullmatch(r"[_=\-–—*•]+", line) and not line.startswith("![")]
    registrant = ""
    for index, line in enumerate(lines):
        if _SEC_REGISTRANT_MARKER.search(line) and index > 0:
            registrant = lines[index - 1]
            break
    if not registrant:
        for index, line in enumerate(lines):
            if _SEC_FILE_NUMBER.search(line) and index + 1 < len(lines):
                candidate = lines[index + 1]
                if not candidate.startswith("(") and len(candidate) <= 100:
                    registrant = candidate
                break
    period = _SEC_PERIOD.search(head)
    parts = [part for part in (registrant, form.group(1).upper(), period.group(1).strip() if period else "") if part]
    if not parts:
        return clean_title
    label = " — ".join(parts)
    if clean_title and clean_title.casefold() not in label.casefold():
        label = f"{label} ({clean_title})"
    return label


# A kept original's format and media type, by the uploaded file's name (platform design §161): never by sniffing it.
ORIGINAL_FORMATS = {
    ".pdf": ("pdf", "application/pdf"),
    ".docx": ("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ".pptx": ("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ".md": ("markdown", "text/markdown; charset=utf-8"),
    ".markdown": ("markdown", "text/markdown; charset=utf-8"),
    ".txt": ("text", "text/plain; charset=utf-8"),
}


def original_format(metadata: dict) -> tuple[str, str]:
    """What a source's original is and how to serve it: a web snapshot is the reader's answer; an upload is named by
    the file it came from (`file_name`, or the title it was given, which was the file's name before `file_name`)."""
    if metadata.get("source_kind") == "web":
        return "web", "application/json"
    name = str(metadata.get("file_name") or metadata.get("title") or "")
    return ORIGINAL_FORMATS.get(Path(name).suffix.lower(), ("file", "application/octet-stream"))


@dataclass(frozen=True)
class _Scope:
    """Merged authorization scope for one (resource_id, revision) across all bindings in a search or grant."""

    unrestricted: bool
    sections: tuple[str, ...] = ()
    raw_ranges: tuple[dict, ...] = ()
    nonempty_ranges: tuple[dict, ...] = ()
    allowed_sec_ids: frozenset[str] = frozenset()
    table_ids: frozenset[str] = frozenset()
    authorized_section_count: int = 0


def _row_spans(row, page_lengths: dict[int, int]) -> list[dict]:
    return [
        {
            "page": number,
            "start": row["start"] if number == row["page"] else 0,
            "end": row["end"] if number == row["end_page"] else page_lengths[number],
        }
        for number in range(row["page"], row["end_page"] + 1)
        if number in page_lengths
    ]


def _partition_ranges(ranges) -> tuple[tuple[dict, ...], tuple[dict, ...]]:
    """Coalesce overlapping/adjacent non-empty spans per page and retain exact zero-length spans separately so a
    trailing boundary (start == end on the next page) never widens into the following section."""
    by_page: dict[int, list[tuple[int, int]]] = {}
    empty: list[dict] = []
    seen_empty: set[tuple[int, int]] = set()
    for span in ranges:
        page, start, end = span["page"], span["start"], span["end"]
        if start < end:
            by_page.setdefault(page, []).append((start, end))
        elif start == end and (page, start) not in seen_empty:
            seen_empty.add((page, start))
            empty.append({"page": page, "start": start, "end": end})
    merged: list[dict] = []
    for page in sorted(by_page):
        intervals = sorted(by_page[page])
        cur_start, cur_end = intervals[0]
        for start, end in intervals[1:]:
            if start <= cur_end:
                cur_end = max(cur_end, end)
            else:
                merged.append({"page": page, "start": cur_start, "end": cur_end})
                cur_start, cur_end = start, end
        merged.append({"page": page, "start": cur_start, "end": cur_end})
    return tuple(merged), tuple(empty)


def _row_authorized(row, page_lengths: dict[int, int], sections: tuple[str, ...], raw_ranges: tuple[dict, ...], nonempty_ranges: tuple[dict, ...], empty_ranges: tuple[dict, ...], full_pages: frozenset[int]) -> bool:
    section = row["id"]
    if row["kind"] == "table":
        return (section in sections and any(s["page"] == row["page"] for s in raw_ranges)) or row["page"] in full_pages
    sec_spans = [s for s in _row_spans(row, page_lengths) if s["start"] < s["end"]]
    if sec_spans:
        return all(
            any(a["page"] == sp["page"] and a["start"] <= sp["start"] and sp["end"] <= a["end"] for a in nonempty_ranges)
            for sp in sec_spans
        )
    return section in sections and any(
        s["page"] == row["page"] and s["start"] == row["start"] == s["end"] for s in empty_ranges
    )


class Resources:
    def __init__(self, store):
        self.store = store
        columns = {row[1] for row in store.db.execute("PRAGMA table_info(resource_sections)")}
        if columns and "kind" not in columns:
            # Derived tables from an older index layout are dropped and rebuilt by upgrade().
            store.db.executescript("DROP TABLE resource_sections; DROP TABLE IF EXISTS resource_passages; DROP TABLE IF EXISTS resource_search;")
        store.db.executescript("""
        CREATE TABLE IF NOT EXISTS resources(id TEXT PRIMARY KEY,title TEXT NOT NULL,active_revision TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'active');
        CREATE TABLE IF NOT EXISTS resource_versions(resource_id TEXT NOT NULL,revision TEXT NOT NULL,report_id TEXT NOT NULL,metadata TEXT NOT NULL,original_sha256 TEXT,created REAL NOT NULL,PRIMARY KEY(resource_id,revision));
        CREATE TABLE IF NOT EXISTS resource_sections(resource_id TEXT NOT NULL,revision TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,level INTEGER NOT NULL,parent TEXT,page INTEGER NOT NULL,start INTEGER NOT NULL,end_page INTEGER NOT NULL,end INTEGER NOT NULL,text_sha TEXT,PRIMARY KEY(resource_id,revision,id));
        CREATE TABLE IF NOT EXISTS resource_section_meta(resource_id TEXT NOT NULL,revision TEXT NOT NULL,id TEXT NOT NULL,chars INTEGER NOT NULL,refs TEXT,PRIMARY KEY(resource_id,revision,id));
        CREATE TABLE IF NOT EXISTS resource_passages(resource_id TEXT NOT NULL,revision TEXT NOT NULL,section_id TEXT NOT NULL,page INTEGER NOT NULL,start INTEGER NOT NULL,text TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_resource_passages_rev ON resource_passages(resource_id,revision);
        CREATE TABLE IF NOT EXISTS resource_index(resource_id TEXT NOT NULL,revision TEXT NOT NULL,version INTEGER NOT NULL,source TEXT NOT NULL,PRIMARY KEY(resource_id,revision));
        CREATE TABLE IF NOT EXISTS resource_summaries(text_sha TEXT PRIMARY KEY,summary TEXT NOT NULL,model TEXT NOT NULL,created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS resource_notes(note_key TEXT PRIMARY KEY,note TEXT NOT NULL,model TEXT NOT NULL,created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS resource_note_targets(resource_id TEXT NOT NULL,revision TEXT NOT NULL,section TEXT NOT NULL,note_key TEXT NOT NULL,PRIMARY KEY(resource_id,revision,section));
        CREATE TABLE IF NOT EXISTS resource_tables(resource_id TEXT NOT NULL,revision TEXT NOT NULL,id TEXT NOT NULL,page INTEGER NOT NULL,idx INTEGER NOT NULL,bbox TEXT NOT NULL,markdown TEXT NOT NULL,PRIMARY KEY(resource_id,revision,id));
        CREATE TABLE IF NOT EXISTS resource_relations(id TEXT PRIMARY KEY,source TEXT NOT NULL,target TEXT NOT NULL,relation TEXT NOT NULL,basis TEXT NOT NULL,evidence TEXT NOT NULL,task_id TEXT NOT NULL,created REAL NOT NULL);
        """)
        if store.db.execute("SELECT 1 FROM sqlite_master WHERE name='resource_search'").fetchone() is not None:
            if store.db.execute("SELECT COUNT(*) FROM resource_passages").fetchone()[0] == 0:
                store.db.execute(
                    "INSERT INTO resource_passages(resource_id,revision,section_id,page,start,text) "
                    "SELECT resource_id,revision,section_id,page,start,text FROM resource_search"
                )
            store.db.execute("DROP TABLE IF EXISTS resource_search")
            store.db.commit()
        if "coverage" not in {row[1] for row in store.db.execute("PRAGMA table_info(resource_summaries)")}:
            store.db.execute("ALTER TABLE resource_summaries ADD COLUMN coverage TEXT")
            store.db.commit()

    def register_report(self, report_id, raw=None, *, resource_id=None, metadata=None):
        report = self.store.artifact(report_id)
        resource_id = (
            resource_id
            or "res-" + digest({"origin": (metadata or {}).get("source_url") or report["name"]})[:20]
        )
        if not re.fullmatch(r"res-[A-Za-z0-9_-]{1,100}", resource_id):
            raise Refusal("resource_identity", "Invalid resource identity")
        metadata = {"title": report["name"], "source_kind": report["source_kind"], **(metadata or {})}
        # Older web report producers called the immutable fetch timestamp
        # `fetched_at`. Normalize that canonical observation time at the
        # resource boundary so temporal fences remain fail-closed while
        # existing report receipts retain a single `read_at` field.
        if metadata.get("source_kind") == "web":
            if not metadata.get("read_at"):
                resolved_read_at = (
                    metadata.get("fetched_at")
                    or report.get("read_at")
                    or report.get("fetched_at")
                )
                if resolved_read_at:
                    metadata["read_at"] = resolved_read_at
            if not metadata.get("published"):
                resolved_pub = report.get("published")
                if resolved_pub:
                    metadata["published"] = resolved_pub
        revision = digest({"report_id": report_id, "metadata": metadata})
        raw_sha = None
        if raw is not None:
            raw_sha = hashlib.sha256(raw).hexdigest()
            if raw_sha != report["sha256"]:
                raise Refusal("resource_original", "Original hash does not match the extracted report")
            directory = self.store.root / "resources" / "originals"
            directory.mkdir(parents=True, exist_ok=True)
            destination = directory / raw_sha
            if destination.exists() and hashlib.sha256(destination.read_bytes()).hexdigest() != raw_sha:
                raise Refusal("resource_original_changed", resource_id)
            if not destination.exists():
                temporary = destination.with_suffix(".tmp-" + uuid.uuid4().hex)
                temporary.write_bytes(raw)
                temporary.replace(destination)
        previous = self.store.db.execute(
            "SELECT original_sha256 FROM resource_versions WHERE resource_id=? AND revision=?",
            (resource_id, revision),
        ).fetchone()
        raw_sha = raw_sha or (previous["original_sha256"] if previous else None)
        self.store.db.execute(
            "INSERT OR REPLACE INTO resource_versions VALUES(?,?,?,?,?,?)",
            (resource_id, revision, report_id, canonical(metadata), raw_sha, time.time()),
        )
        self.store.db.execute(
            "INSERT INTO resources VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,active_revision=excluded.active_revision",
            (resource_id, metadata["title"], revision, "active"),
        )
        self.reindex(resource_id, revision)
        self.store.db.commit()
        return self.describe(resource_id, revision)

    def migrate_reports(self):
        rows = list(
            self.store.db.execute(
                "SELECT id FROM artifacts WHERE kind='report' AND id NOT IN (SELECT report_id FROM resource_versions)"
            )
        )
        for row in rows:
            self.register_report(row["id"])

    def describe(self, resource_id, revision=None):
        root = self.store.db.execute("SELECT * FROM resources WHERE id=?", (resource_id,)).fetchone()
        if root is None or root["state"] != "active":
            raise Refusal("resource_unavailable", "Resource is absent or withdrawn")
        revision = revision or root["active_revision"]
        row = self.store.db.execute(
            "SELECT * FROM resource_versions WHERE resource_id=? AND revision=?", (resource_id, revision)
        ).fetchone()
        if row is None:
            # Said with the versions there are, so a garbled one is corrected in one step (C1 r52, finding 132).
            known = [item["revision"] for item in self.store.db.execute("SELECT revision FROM resource_versions WHERE resource_id=? ORDER BY rowid", (resource_id,))]
            listed = ", ".join(f"{item} (current)" if item == root["active_revision"] else item for item in known)
            raise Refusal("resource_revision", f"{resource_id} has no version {revision}; its versions are {listed}. Leave the version out to read the current one")
        metadata = json.loads(row["metadata"])
        return {
            "id": resource_id,
            "revision": revision,
            "ref": f"{resource_id}@{revision}",
            "report_id": row["report_id"],
            "title": metadata["title"],
            "metadata": metadata,
            "original": {"format": original_format(metadata)[0], "kept": bool(row["original_sha256"])},
            "active_revision": root["active_revision"],
            "read_route": "resource.read",
            "summary_use": "selection_only",
            "status": "ready",
            "sections": self.store.db.execute(
                "SELECT count(*) FROM resource_sections WHERE resource_id=? AND revision=? AND kind IN ('front','section')",
                (resource_id, revision),
            ).fetchone()[0],
            "outline": self._outline_state(resource_id, revision),
        }

    def _outline_state(self, resource_id, revision):
        index = self.store.db.execute(
            "SELECT source FROM resource_index WHERE resource_id=? AND revision=?", (resource_id, revision)
        ).fetchone()
        counts = self.store.db.execute(
            "SELECT sum(s.kind='page'),sum(s.kind='figure'),sum(s.kind IN ('front','section')),"
            "sum(s.kind IN ('front','section') AND m.text_sha IS NOT NULL) FROM resource_sections s "
            "LEFT JOIN resource_summaries m ON m.text_sha=s.text_sha WHERE s.resource_id=? AND s.revision=?",
            (resource_id, revision),
        ).fetchone()
        return {
            "source": index["source"] if index else None,
            "pages": counts[0] or 0,
            "figures": counts[1] or 0,
            "summarized": f"{counts[3] or 0}/{counts[2] or 0}",
        }

    def list(self):
        return [
            self.describe(row["id"])
            for row in self.store.db.execute(
                "SELECT id FROM resources WHERE state='active' ORDER BY title,id"
            )
        ]

    def catalog(self, limit=6):
        """The Library as a catalog to browse before searching (platform design §69): active sources newest first, each
        with its first section's summary, and how many there are."""
        rows = self.store.db.execute(
            "SELECT r.id, r.title, r.active_revision AS revision, v.created, v.metadata FROM resources r JOIN resource_versions v "
            "ON v.resource_id=r.id AND v.revision=r.active_revision WHERE r.state='active' ORDER BY v.created DESC, r.id"
        ).fetchall()
        items = []
        for row in rows[:limit]:
            first = self.store.db.execute(
                "SELECT m.summary,m.coverage FROM resource_sections s JOIN resource_summaries m ON m.text_sha=s.text_sha "
                "WHERE s.resource_id=? AND s.revision=? AND s.kind IN ('front','section') ORDER BY s.page, s.start LIMIT 1",
                (row["id"], row["revision"]),
            ).fetchone()
            sections = self.store.db.execute(
                "SELECT count(*) FROM resource_sections WHERE resource_id=? AND revision=? AND kind IN ('front','section')", (row["id"], row["revision"])
            ).fetchone()[0]
            metadata = json.loads(row["metadata"])
            items.append({
                "id": row["id"],
                "revision": row["revision"],
                "title": metadata.get("title") or row["title"],
                "sections": sections,
                **({"simulated": True} if metadata.get("source_kind") == "simulated" else {}),
                **({"summary": first["summary"], "summary_coverage": json.loads(first["coverage"]) if first["coverage"] else None} if first else {}),
            })
        return {"items": items, "total": len(rows)}


    def upgrade(self):
        """Rebuild every derived index made under another index version; originals and pages are untouched."""
        stale = list(
            self.store.db.execute(
                "SELECT v.resource_id,v.revision FROM resource_versions v LEFT JOIN resource_index i "
                "ON i.resource_id=v.resource_id AND i.revision=v.revision WHERE i.version IS NULL OR i.version<>?",
                (INDEX_VERSION,),
            )
        )
        for row in stale:
            self.reindex(row["resource_id"], row["revision"])
        self.store.db.commit()
        return len(stale)

    def _pages(self, resource_id, revision):
        row = self.store.db.execute(
            "SELECT report_id,original_sha256 FROM resource_versions WHERE resource_id=? AND revision=?",
            (resource_id, revision),
        ).fetchone()
        return self.store.artifact(row["report_id"])["pages"], row["original_sha256"]

    def reindex(self, resource_id, revision):
        pages, original = self._pages(resource_id, revision)
        layout = None
        path = self.store.root / "resources" / "originals" / original if original else None
        if path is not None and path.exists() and path.read_bytes()[:5] == b"%PDF-":
            try:
                layout = pdf_layout(path)
            except Exception:
                layout = None  # Layout only refines structure; the page text alone still indexes.
        tree = build(pages, *(layout or (None, None)))
        texts = {page["page"]: page["text"] for page in pages}
        # Tables the PDF's text layer holds, as rows and cells (§75): citable as "p. N, table k", found by search.
        tables = {}
        if path is not None and layout is not None:
            from raqs.documents import pdf_tables

            tables = pdf_tables(path)
        db = self.store.db
        db.execute("DELETE FROM resource_sections WHERE resource_id=? AND revision=?", (resource_id, revision))
        db.execute("DELETE FROM resource_section_meta WHERE resource_id=? AND revision=?", (resource_id, revision))
        db.execute("DELETE FROM resource_passages WHERE resource_id=? AND revision=?", (resource_id, revision))
        db.execute("DELETE FROM resource_tables WHERE resource_id=? AND revision=?", (resource_id, revision))
        page_lengths = {number: len(text) for number, text in texts.items()}
        rows = [
            (f"p{number}", "page", f"p. {number}", 0, None, number, 0, number, len(text), None)
            for number, text in texts.items()
        ]
        meta_rows = []
        children = {}
        for node in tree["nodes"]:
            children.setdefault(node["parent"], []).append(node)
        for node in tree["nodes"]:
            own = self._own_text(node, children.get(node["id"], []), texts)
            sha = hashlib.sha256(own.encode()).hexdigest()
            spans = _row_spans(node, page_lengths)
            node_chars = sum(span["end"] - span["start"] for span in spans) + max(0, len(spans) - 1)
            node_refs = extract_refs(own, node["title"])
            rows.append((node["id"], node["kind"], node["title"], node["level"], node["parent"], node["page"], node["start"], node["end_page"], node["end"], sha))
            meta_rows.append((resource_id, revision, node["id"], node_chars, json.dumps(node_refs) if node_refs else None))
        for figure in tree["figures"]:
            rows.append((figure["id"], "figure", figure["title"], 0, None, figure["page"], figure["start"], figure["page"], figure["end"], None))
        # A table takes the caption the page gives it ("表 2：…", "Table 2"), in order, when the page has as many; its
        # rows are kept apart, since the page text runs its cells together.
        for number, found in sorted(tables.items()):
            captions = [figure["title"] for figure in tree["figures"] if figure["page"] == number and re.match(r"\s*(表|T ?able)", figure["title"], re.IGNORECASE)]
            for position, table in enumerate(found):
                identity = f"t{number}-{table['index']}"
                title = captions[position] if len(captions) == len(found) else f"Table {table['index']}, p. {number}"
                rows.append((identity, "table", title, 0, None, number, 0, number, 0, hashlib.sha256(table["markdown"].encode()).hexdigest()))
                db.execute(
                    "INSERT INTO resource_tables VALUES(?,?,?,?,?,?,?)",
                    (resource_id, revision, identity, number, table["index"], json.dumps(table["bbox"]), table["markdown"]),
                )
        db.executemany(
            "INSERT INTO resource_sections VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            [(resource_id, revision, *row) for row in rows],
        )
        db.executemany(
            "INSERT INTO resource_section_meta VALUES(?,?,?,?,?)",
            meta_rows,
        )
        # Search rows are page pieces cut at section starts, so a hit names its innermost section and page.
        starts = {}
        for node in tree["nodes"]:
            starts.setdefault(node["page"], []).append((node["start"], node["id"]))
        owner = None
        for number, text in texts.items():
            cuts = sorted(starts.get(number, []))
            bounds = [0] + [start for start, _ in cuts if start > 0] + [len(text)]
            owners = {start: identity for start, identity in cuts}
            for left, right in zip(bounds, bounds[1:]):
                owner = owners.get(left, owner)
                if text[left:right].strip():
                    db.execute(
                        "INSERT INTO resource_passages VALUES(?,?,?,?,?,?)",
                        (resource_id, revision, owner or f"p{number}", number, left, text[left:right]),
                    )
        for number, found in tables.items():
            for table in found:
                db.execute("INSERT INTO resource_passages VALUES(?,?,?,?,?,?)", (resource_id, revision, f"t{number}-{table['index']}", number, 0, table["markdown"]))
        # Replaced derived sections cannot keep current note bindings; shared cached note bodies remain history.
        db.execute(
            "DELETE FROM resource_note_targets WHERE resource_id=? AND revision=? AND NOT EXISTS("
            "SELECT 1 FROM resource_sections s WHERE s.resource_id=resource_note_targets.resource_id "
            "AND s.revision=resource_note_targets.revision AND s.id=resource_note_targets.section)",
            (resource_id, revision),
        )
        db.execute(
            "INSERT OR REPLACE INTO resource_index VALUES(?,?,?,?)", (resource_id, revision, INDEX_VERSION, tree["source"])
        )

    @staticmethod
    def _own_text(node, children, texts):
        """What a node says before its first subsection, plus its subsection titles: the input of its summary."""
        end_page, end = (children[0]["page"], children[0]["start"]) if children else (node["end_page"], node["end"])
        parts = [
            texts[number][(node["start"] if number == node["page"] else 0) : (end if number == end_page else len(texts[number]))]
            for number in range(node["page"], end_page + 1)
            if number in texts
        ]
        own = "\n".join(parts)
        return own + ("\n\nSubsections: " + "; ".join(child["title"] for child in children) if children else "")

    def _section(self, resource_id, revision, section):
        row = self.store.db.execute(
            "SELECT * FROM resource_sections WHERE resource_id=? AND revision=? AND id=?", (resource_id, revision, section)
        ).fetchone()
        if row is None:
            table = re.fullmatch(r"t([1-9][0-9]*)-[1-9][0-9]*", section) if isinstance(section, str) else None
            page = f"p{table[1]}" if table else None
            if page and self.store.db.execute(
                "SELECT 1 FROM resource_sections WHERE resource_id=? AND revision=? AND id=?", (resource_id, revision, page)
            ).fetchone():
                raise Refusal("resource_section", f"This extracted table is unavailable in the current index of this revision; see resource.outline or read the original page {page} within your existing source access")
            raise Refusal("resource_section", "Unknown section in this immutable revision; see resource.outline")
        return row

    def spans(self, resource_id, revision, section):
        """The exact page ranges a section covers, as frozen into task grants."""
        row = self._section(resource_id, revision, section)
        pages, _ = self._pages(resource_id, revision)
        lengths = {page["page"]: len(page["text"]) for page in pages}
        return _row_spans(row, lengths)

    def _scopes(self, bindings) -> dict[tuple[str, str], _Scope]:
        """Merge bindings per (resource_id, revision) into one canonical scope honoring frozen ranges."""
        grouped: dict[tuple[str, str], list[dict]] = {}
        for binding in bindings:
            key = (binding["resource_id"], binding["revision"])
            grouped.setdefault(key, []).append(binding)
        scopes: dict[tuple[str, str], _Scope] = {}
        for key, group in grouped.items():
            self.describe(*key)
            if any(not b.get("sections") and not b.get("ranges") for b in group):
                scopes[key] = _Scope(unrestricted=True)
                continue
            sections: list[str] = []
            raw_ranges: list[dict] = []
            for b in group:
                for sec in b.get("sections") or ():
                    if sec not in sections:
                        sections.append(sec)
                if b.get("ranges") is not None:
                    raw_ranges.extend(b["ranges"])
                else:
                    for sec in b.get("sections") or ():
                        raw_ranges.extend(self.spans(*key, sec))
            nonempty, empty = _partition_ranges(raw_ranges)
            pages, _ = self._pages(*key)
            lengths = {page["page"]: len(page["text"]) for page in pages}
            full_pages = frozenset(
                s["page"]
                for s in nonempty
                if lengths.get(s["page"], 0) > 0 and s["start"] == 0 and s["end"] >= lengths[s["page"]]
            )
            section_rows = self.store.db.execute(
                "SELECT id, kind, page, start, end_page, end FROM resource_sections WHERE resource_id=? AND revision=?",
                key,
            ).fetchall()
            sec_tuple, raw_tuple = tuple(sections), tuple(raw_ranges)
            allowed_sec_ids = frozenset(
                row["id"]
                for row in section_rows
                if _row_authorized(row, lengths, sec_tuple, raw_tuple, nonempty, empty, full_pages)
            )
            table_ids = frozenset(row["id"] for row in section_rows if row["kind"] == "table")
            authorized_section_count = sum(
                1 for row in section_rows if row["kind"] in ("front", "section") and row["id"] in allowed_sec_ids
            )
            scopes[key] = _Scope(
                unrestricted=False,
                sections=sec_tuple,
                raw_ranges=raw_tuple,
                nonempty_ranges=nonempty,
                allowed_sec_ids=allowed_sec_ids,
                table_ids=table_ids,
                authorized_section_count=authorized_section_count,
            )
        return scopes

    def outline(self, resource_id, revision=None, offset=0, limit=60, bindings=None):
        item = self.describe(resource_id, revision)
        scope = None
        if bindings is not None:
            scopes = self._scopes(bindings)
            scope = scopes.get((resource_id, item["revision"]))
            if scope is None:
                raise Refusal("resource_grant", "Resource version or section is outside this task scope")
        rows = list(
            self.store.db.execute(
                "SELECT s.*,m.summary,m.coverage,sm.chars AS meta_chars,sm.refs AS meta_refs "
                "FROM resource_sections s "
                "LEFT JOIN resource_summaries m ON m.text_sha=s.text_sha "
                "LEFT JOIN resource_section_meta sm ON sm.resource_id=s.resource_id AND sm.revision=s.revision AND sm.id=s.id "
                "WHERE s.resource_id=? AND s.revision=? AND s.kind IN ('front','section') ORDER BY s.page,s.start,s.end_page DESC",
                (resource_id, item["revision"]),
            )
        )
        if scope is not None and not scope.unrestricted:
            rows = [row for row in rows if row["id"] in scope.allowed_sec_ids]
        child_counts: dict[str, int] = {}
        for row in rows:
            if row["parent"]:
                child_counts[row["parent"]] = child_counts.get(row["parent"], 0) + 1
        notes = self.notes(resource_id, item["revision"])
        figures = [
            {"id": row["id"], "title": row["title"], "page": row["page"], **({"note": notes[row["id"]]} if row["id"] in notes else {})}
            for row in self.store.db.execute(
                "SELECT id,title,page FROM resource_sections WHERE resource_id=? AND revision=? AND kind='figure' ORDER BY page,start",
                (resource_id, item["revision"]),
            )
            if scope is None or scope.unrestricted or row["id"] in scope.allowed_sec_ids
        ]
        # Tables read from the PDF's text layer (§75): each read whole with resource.read by its id.
        tables = [
            {"id": row["id"], "title": row["title"], "page": row["page"], "rows": row["markdown"].count("\n") - 1, **({"note": notes[row["id"]]} if row["id"] in notes else {})}
            for row in self.store.db.execute(
                "SELECT s.id,s.title,s.page,t.markdown FROM resource_sections s JOIN resource_tables t ON t.resource_id=s.resource_id AND t.revision=s.revision AND t.id=s.id "
                "WHERE s.resource_id=? AND s.revision=? AND s.kind='table' ORDER BY s.page,t.idx",
                (resource_id, item["revision"]),
            )
            if scope is None or scope.unrestricted or row["id"] in scope.allowed_sec_ids
        ]
        nodes = []
        for row in rows:
            refs = json.loads(row["meta_refs"]) if row["meta_refs"] else []
            chars = row["meta_chars"] if row["meta_chars"] is not None else max(0, row["end"] - row["start"])
            children_count = child_counts.get(row["id"], 0)
            nodes.append(
                {
                    "id": row["id"],
                    "title": row["title"],
                    "level": row["level"],
                    "parent": row["parent"] if (scope is None or scope.unrestricted or row["parent"] in scope.allowed_sec_ids) else None,
                    "pages": [row["page"], row["end_page"]],
                    "chars": chars,
                    **({"children_count": children_count} if children_count else {}),
                    **({"refs": refs} if refs else {}),
                    **({"kind": row["kind"]} if row["kind"] != "section" else {}),
                    "summary": row["summary"],
                    "summary_coverage": json.loads(row["coverage"]) if row["coverage"] else None,
                }
            )
        return {
            "resource": item,
            "nodes": nodes[offset : offset + limit],
            "figures": figures[:200],
            **({"tables": tables[:200]} if tables else {}),
            "offset": offset,
            "total": len(nodes),
            "next_offset": offset + limit if offset + limit < len(nodes) else None,
            "summary_use": "selection_only: summaries, and notes on figures and tables, help choose what to read; cite only text read with resource.read",
        }

    def navigation_tree(self, bindings, resource_ids=(), max_nodes_per_doc=80):
        """Strictly authorized L1 hierarchical tree projection for PageIndex-style tree reasoning and coverage auditing.
        Obeys `_scopes(bindings)` before any title, summary, cross-reference or cover-page label leaves the engine."""
        if not bindings:
            return {"documents": [], "total_documents": 0}
        scopes = self._scopes(bindings)
        if resource_ids:
            wanted = list(dict.fromkeys(resource_ids))
            available = {key[0] for key in scopes}
            unknown = [rid for rid in wanted if rid not in available]
            if unknown:
                raise Refusal("resource_unavailable", ", ".join(sorted(unknown)))
            keys = [key for key in scopes if key[0] in set(wanted)]
        else:
            keys = list(scopes)
        limit = max(1, min(int(max_nodes_per_doc), 200))
        documents = []
        for resource_id, revision in keys:
            scope = scopes[(resource_id, revision)]
            outlined = self.outline(resource_id, revision, offset=0, limit=limit, bindings=bindings)
            item = outlined["resource"]
            pages, _ = self._pages(resource_id, revision)
            total_chars = sum(len(page["text"]) for page in pages)
            if scope.unrestricted:
                cover = pages[0]["text"] if pages else ""
                opening = outlined["nodes"][0] if outlined["nodes"] else None
                if opening is not None and opening["pages"][0] == 1:
                    first_row = self.store.db.execute(
                        "SELECT end_page, end FROM resource_sections WHERE resource_id=? AND revision=? AND id=?",
                        (resource_id, revision, opening["id"]),
                    ).fetchone()
                    if first_row is not None and first_row["end_page"] == 1:
                        cover = cover[: first_row["end"]]
                doc_label = _document_label(item["title"], cover)
            else:
                # Restricted scopes never leak cover-page metadata outside granted sections.
                doc_label = item["title"]
            documents.append(
                {
                    "resource_id": resource_id,
                    "revision": revision,
                    "ref": item["ref"],
                    "title": item["title"],
                    "doc_label": doc_label,
                    "source_kind": item["metadata"].get("source_kind"),
                    "total_chars": total_chars,
                    "restricted": not scope.unrestricted,
                    "total_nodes": outlined["total"],
                    "truncated_nodes": outlined["total"] > len(outlined["nodes"]),
                    "nodes": outlined["nodes"],
                    "figures": outlined["figures"][:50],
                    **({"tables": outlined["tables"][:50]} if outlined.get("tables") else {}),
                }
            )
        return {"documents": documents, "total_documents": len(documents)}

    def read(self, resource_id, revision, section="p1", offset=0, limit=10000):
        """Original text of a page, section or figure; a section spanning pages cites each page range it uses. A table
        is its rows as the PDF's text layer holds them, cited by its own id (§75)."""
        item = self.describe(resource_id, revision)
        row = self._section(resource_id, revision, section)
        if row["kind"] == "table":
            return self._read_table(item, resource_id, revision, row, offset, limit)
        pages, _ = self._pages(resource_id, revision)
        texts = {page["page"]: page["text"] for page in pages}
        pieces, cursor = [], 0
        for span in self.spans(resource_id, revision, section):
            text = texts[span["page"]][span["start"] : span["end"]]
            pieces.append((cursor, span["page"], span["start"], text))
            cursor += len(text) + 1
        full = "\n".join(piece[3] for piece in pieces)
        if offset < 0 or offset > len(full) or not 1 <= limit <= 12000:
            raise Refusal("resource_range", "Use a valid offset and 1-12000 character limit")
        text = full[offset : offset + limit]
        end = offset + len(text)
        cited = [
            f"p{page}[{start + max(0, offset - base)}:{start + min(len(piece), end - base)}]"
            for base, page, start, piece in pieces
            if base < end and base + len(piece) > offset
        ]
        return {
            "evidence_ref": f"{item['ref']}:" + "+".join(cited),
            "resource": item,
            "section": section,
            "kind": row["kind"],
            "title": row["title"],
            "page": row["page"],
            "pages": [row["page"], row["end_page"]],
            "text": text,
            "offset": offset,
            "total_chars": len(full),
            "next_offset": end if end < len(full) else None,
            "original_sha256": self.store.artifact(item["report_id"])["sha256"],
            "representation": self._representation(pages, row["page"], row["end_page"]),
        }

    @staticmethod
    def _representation(pages, first, last):
        """What the text read is: extracted from the text layer, or OCR'd from a scanned page, said with its confidence."""
        read = [page.get("ocr") for page in pages if first <= page["page"] <= last and (page.get("ocr") or {}).get("engine")]
        if read:
            confidence = min(float(ocr.get("confidence") or 0) for ocr in read)
            return f"OCR text read from a scanned page (confidence {confidence:.2f}): check a figure against the original before relying on it"
        return "extracted_text; original may contain additional tables, images or formulas"

    def _read_table(self, item, resource_id, revision, row, offset, limit):
        table = self.store.db.execute(
            "SELECT * FROM resource_tables WHERE resource_id=? AND revision=? AND id=?", (resource_id, revision, row["id"])
        ).fetchone()
        full = table["markdown"]
        if offset < 0 or offset > len(full) or not 1 <= limit <= 12000:
            raise Refusal("resource_range", "Use a valid offset and 1-12000 character limit")
        text = full[offset : offset + limit]
        end = offset + len(text)
        return {
            "evidence_ref": f"{item['ref']}:{row['id']}",
            "resource": item,
            "section": row["id"],
            "kind": "table",
            "title": row["title"],
            "page": row["page"],
            "pages": [row["page"], row["page"]],
            "text": text,
            "offset": offset,
            "total_chars": len(full),
            "next_offset": end if end < len(full) else None,
            "original_sha256": self.store.artifact(item["report_id"])["sha256"],
            "representation": "a table read from the PDF's text layer, row by row; cite it as this table of its page, and check a cell that looks merged against the page",
        }

    # The Library in the retrieval core (platform design §69): a source revision is a document, its title, each
    # section's title and summary, and its passages are its chunks.

    def retrieval_version(self, resource_id, revision):
        """What a source's index entry depends on: its revision and the summaries written for its sections so far."""
        shas = [list(row) for row in self.store.db.execute(
            "SELECT m.text_sha,m.summary,m.coverage FROM resource_sections s JOIN resource_summaries m ON m.text_sha=s.text_sha WHERE s.resource_id=? AND s.revision=? ORDER BY s.id",
            (resource_id, revision),
        )]
        # Notes on figures and tables (§75) are summaries too.
        shas += [list(row) for row in self.store.db.execute(
            "SELECT t.note_key,n.note FROM resource_note_targets t JOIN resource_notes n ON n.note_key=t.note_key WHERE t.resource_id=? AND t.revision=? ORDER BY t.section",
            (resource_id, revision),
        )]
        # The index version too: a reindex that adds what search can find (tables, §75) re-indexes the source, as does a
        # new passage size (§69.15).
        return f"{revision}:{INDEX_VERSION}:{PASSAGE_TOKENS}:{digest(shas)[:16]}"

    @staticmethod
    def _visible_section_id(scope: _Scope | None, section_id: str | None, page: int) -> str | None:
        """Section id the caller may see and read under `scope`: falls back to the authorized page section `p{page}`
        (or None if only a sub-page range was granted) when an authorized passage sits inside an enclosing section
        that starts outside the caller's grant."""
        if scope is None or scope.unrestricted or section_id is None or section_id in scope.allowed_sec_ids:
            return section_id
        page_sec = f"p{page}"
        return page_sec if page_sec in scope.allowed_sec_ids else None

    def retrieval_document(self, resource_id, revision, scope: _Scope | None = None):
        from raqs.retrieval import Chunk, Document

        unrestricted = scope is None or scope.unrestricted
        title = self.describe(resource_id, revision)["title"]
        pages, _ = self._pages(resource_id, revision)
        base = {"resource_id": resource_id, "revision": revision}
        sections = self.store.db.execute(
            "SELECT s.id, s.title, s.parent, s.page, s.start, s.end_page, s.end, m.summary, m.coverage FROM resource_sections s LEFT JOIN resource_summaries m ON m.text_sha=s.text_sha "
            "WHERE s.resource_id=? AND s.revision=? AND s.kind IN ('front','section') ORDER BY s.page, s.start",
            (resource_id, revision),
        ).fetchall()
        # A source's title speaks for all of it: a match points at its opening section, where a reader starts.
        opening = sections[0] if sections else None
        cover = pages[0]["text"] if pages else ""
        if opening is not None and opening["page"] == 1:
            cover = cover[: (opening["end"] if opening["end_page"] == 1 else len(cover))]
        doc_label = _document_label(title, cover) if unrestricted else ""
        chunks: list[Chunk] = []
        opening_loc = {**base, "section": opening["id"] if opening else None, "page": opening["page"] if opening else 1, "offset": opening["start"] if opening else 0}
        if unrestricted:
            chunks.append(Chunk("title", doc_label, opening_loc))
        else:
            opening_allowed = (
                opening["id"] in scope.allowed_sec_ids
                if opening is not None
                else any(s["page"] == 1 and s["start"] <= 0 < s["end"] for s in scope.nonempty_ranges)
            )
            if opening_allowed:
                chunks.append(Chunk("title", _document_label(title, cover), opening_loc))
        visible_sections = sections if unrestricted else [row for row in sections if row["id"] in scope.allowed_sec_ids]
        raw_titles = {row["id"]: row["title"] for row in visible_sections if row["title"] and row["title"] != "Front matter"}
        parents = {row["id"]: row["parent"] for row in sections}
        section_titles: dict[str, str] = {}
        for row in visible_sections:
            sid = row["id"]
            if sid not in raw_titles:
                continue
            trail = [raw_titles[sid]]
            cur = parents.get(sid)
            while cur and len(trail) < 3:
                if cur in raw_titles:
                    trail.append(raw_titles[cur])
                cur = parents.get(cur)
            section_titles[sid] = " > ".join(reversed(trail))
        for row in visible_sections:
            # A section's title and summary say what it is about; a reader reads the original before citing it.
            heading = section_titles.get(row["id"], row["title"])
            chunks.append(Chunk("summary", f"{heading}. {row['summary'] or ''}".strip(), {**base, "section": row["id"], "page": row["page"], "offset": row["start"], "summary_coverage": json.loads(row["coverage"]) if row["coverage"] else None}, doc_context=doc_label))
        # A figure's or table's note says what it shows (§75): a selection aid, as a summary is.
        notes = self.notes(resource_id, revision)
        for row in self.store.db.execute(
            "SELECT id, kind, title, page, start FROM resource_sections WHERE resource_id=? AND revision=? AND kind IN ('figure','table')", (resource_id, revision)
        ):
            if not unrestricted and row["id"] not in scope.allowed_sec_ids:
                continue
            if row["kind"] == "table" and row["title"]:
                section_titles[row["id"]] = row["title"]
            if row["id"] in notes:
                chunks.append(Chunk("summary", f"{row['title']}. {notes[row['id']]}", {**base, "section": row["id"], "page": row["page"], "offset": row["start"]}, doc_context=doc_label))
        for row in self.store.db.execute(
            "SELECT section_id, page, start, text FROM resource_passages WHERE resource_id=? AND revision=?", (resource_id, revision)
        ):
            raw_sec = row["section_id"]
            if not unrestricted and raw_sec in scope.table_ids and raw_sec not in scope.allowed_sec_ids:
                continue
            visible_sec = self._visible_section_id(scope, raw_sec, row["page"])
            for chunk in passage_chunks(
                row["text"],
                {**base, "section": visible_sec, "page": row["page"], "offset": row["start"]},
                context=section_titles.get(raw_sec, ""),
                doc_context=doc_label,
            ):
                if not unrestricted and raw_sec not in scope.table_ids:
                    start = chunk.locator["offset"]
                    end = start + len(chunk.text)
                    if not any(s["page"] == chunk.locator["page"] and s["start"] <= start and end <= s["end"] for s in scope.nonempty_ranges):
                        continue
                chunks.append(chunk)
        created = self.store.db.execute("SELECT created FROM resource_versions WHERE resource_id=? AND revision=?", (resource_id, revision)).fetchone()
        return Document("source", f"{resource_id}@{revision}", self.retrieval_version(resource_id, revision), doc_label or title, tuple(chunks), created["created"] if created else 0.0)

    def refresh_retrieval(self, retrieval, bindings=()):
        """Index every active source (plus any frozen revisions in `bindings`) whose revision or summaries changed since
        it was indexed, and drop the others: checked before each search and in the background, so no write path can
        leave the index behind."""
        extra = [(binding["resource_id"], binding["revision"]) for binding in bindings]
        return retrieval.refresh(SourceAdapter(self, extra))

    def search(self, query, bindings, limit=8, retrieval=None, min_offset=None):
        """Where a query's words or meaning are found among the bound sources: passages, and section titles and
        summaries that say a section is about it (selection aids: read the original before citing). Ranked by the
        retrieval core (§69): lexical, and by meaning when a model is configured. Nothing found lists the sources."""
        from raqs.retrieval import Retrieval, terms

        latin, cjk = terms(query)
        if not (latin or [run for run in cjk if len(run) >= 2]) or not 1 <= limit <= 30:
            raise Refusal("resource_query", "Provide terms of at least two characters and a result limit from 1 to 30")
        if min_offset is not None and (isinstance(min_offset, bool) or not isinstance(min_offset, int) or min_offset < 0):
            raise Refusal("resource_query", "min_offset must be a non-negative integer")
        if not bindings:
            return {"matches": [], "candidate_count": 0, "query": query, "index": "none bound"}
        core = retrieval or Retrieval(self.store, mode="lexical")
        scopes = self._scopes(bindings)
        described = {key: self.describe(*key) for key in scopes}
        scopes_by_doc = {f"{key[0]}@{key[1]}": scope for key, scope in scopes.items()}
        allowed = set(scopes_by_doc)
        restricted = not all(scope.unrestricted for scope in scopes.values())
        min_offset_filter = None
        if min_offset is not None:
            def min_offset_filter(doc: str, field: str, locator: dict, text_len: int) -> bool:
                start = locator.get("offset", 0)
                if field != "text":
                    return start >= min_offset
                return start + text_len > min_offset

        per_place = min(limit, 6) if (min_offset is not None and len(scopes) == 1) else 1
        if not restricted:
            self.refresh_retrieval(core, bindings)
            found = core.search(
                ("source",),
                query,
                allowed,
                limit=limit,
                chunk_filter=min_offset_filter,
                per_place=per_place,
                embed_missing=96 if core.mode == "hybrid" else 0,
                include_doc_context=True,
            )
        else:
            # Restricted searches project each bound resource strictly under its caller `_Scope` into a private
            # in-memory FTS index while sharing only content-addressed vectors in `store.db`, so unauthorized cover
            # labels and ancestor section headings never enter lexical FTS, dense vectors, reranker inputs, or snippets.
            with closing(sqlite3.connect(":memory:")) as index:
                index.row_factory = sqlite3.Row
                scoped_core = Retrieval(
                    self.store,
                    embedder=core.embedder,
                    reranker=core.reranker,
                    mode=core.mode,
                    _index=index,
                )
                scoped_core.refresh(ScopedSourceAdapter(self, scopes))
                found = scoped_core.search(
                    ("source",),
                    query,
                    allowed,
                    limit=limit,
                    chunk_filter=min_offset_filter,
                    per_place=per_place,
                    embed_missing=96 if core.mode == "hybrid" else 0,
                    include_doc_context=True,
                )
        output = []
        for match in found["matches"]:
            locator = match["locator"]
            key = (locator["resource_id"], locator["revision"])
            scope = scopes[key]
            section_id = self._visible_section_id(scope, locator.get("section"), locator["page"])
            section = self._section(*key, section_id) if section_id else None
            text = match["text"]
            if match["field"] == "text":
                from raqs.retrieval import match_query_terms

                floor = max(0, min_offset - locator["offset"]) if min_offset is not None else 0
                term_hits = match_query_terms(text, latin, cjk, floor=floor)
                if min_offset is not None and floor > 0 and not term_hits:
                    # Skip chunks whose lexical hits occurred strictly before `min_offset` so pagination never re-hits.
                    if core.mode == "lexical" or match_query_terms(text, latin, cjk, floor=0):
                        continue
                hits = [term for term, _ in term_hits]
                first = min((pos for _, pos in term_hits), default=floor)
                first = max(0, min(first, len(text)))
                snippet, offset = text[max(0, first - 120) : first + 280], locator["offset"] + first
            else:
                hits, snippet, offset = [], text[:400], locator["offset"]
            output.append({
                "resource_id": key[0],
                "revision": key[1],
                "title": described[key]["title"],
                "section": section_id,
                "section_title": section["title"] if section else None,
                "page": locator["page"],
                "offset": offset,
                "snippet": snippet,
                "terms": hits,
                **(
                    # A note on a figure or table (§75): what a model saw in it, never its figures (finding 148's rule).
                    {"matched": "note", "selection_aid": "a note the documents model wrote on this figure or table: read the table by its id, or the page, with resource_read before you cite it or answer from it; a number shown only in a chart is read off the chart, and said so"}
                    if match["field"] == "summary" and section is not None and section["kind"] in ("figure", "table")
                    else {"matched": match["field"], **({"selection_aid": "a section's title or summary: read the section with resource_read before you cite it or answer from it; one read settles what the summary only suggests"} if match["field"] != "text" else {})}
                ),
                **({"summary_coverage": locator.get("summary_coverage")} if match["field"] == "summary" and section is not None and section["kind"] in ("front", "section") else {}),
                "score": round(match["score"], 4),
                "read_route": "resource.read",
            })
        result = {
            "matches": output,
            "candidate_count": len(found["matches"]),
            "query": query,
            "index": f"retrieval core, {found['mode']}: " + "; ".join(f"{path} {state}" for path, state in found["paths"].items() if path != "shadow_hybrid"),
        }
        if not output or found.get("weak"):
            # A miss or a weak best match lists what there is to read, so the reader opens an outline instead of
            # concluding absence or taking a thin match for the answer (§69.5 steps 7 and 8).
            listed = [
                {
                    "resource_id": key[0],
                    "revision": key[1],
                    "title": described[key]["title"],
                    "sections": described[key]["sections"] if scope.unrestricted else scope.authorized_section_count,
                }
                for key, scope in list(scopes.items())[:20]
            ]
            note = (
                "No passage or section summary matched; these are the sources. Open one's outline with resource_outline and read the section that fits."
                if not output
                else "The best match is weak: it shares little with the question and may not be about it. Read its section before relying on it, and if it is not about it, say the sources do not cover this; these are the sources."
            )
            result.update(sources=listed, note=note, **({"weak": True} if output else {}))
        return result

    def pending_summaries(self, limit=40, exclude=()):
        """Sections of active revisions whose current text has no summary yet, with the text to summarize."""
        rows = self.store.db.execute(
            "SELECT s.* FROM resource_sections s JOIN resources r ON r.id=s.resource_id AND r.active_revision=s.revision "
            "LEFT JOIN resource_summaries m ON m.text_sha=s.text_sha WHERE r.state='active' AND s.kind IN ('front','section') "
            "AND m.text_sha IS NULL ORDER BY s.resource_id,s.page,s.start"
        )
        excluded = set(exclude)
        items, cache = [], {}
        for row in rows:
            if row["text_sha"] in excluded:
                continue
            if len(items) >= limit:
                break
            own, title = self._summary_text(row, cache)
            items.append(
                {
                    "text_sha": row["text_sha"],
                    "resource_id": row["resource_id"],
                    "section": row["id"],
                    "document": title,
                    "title": row["title"],
                    "pages": [row["page"], row["end_page"]],
                    "text": own[:SUMMARY_INPUT],
                    "total_chars": len(own),
                }
            )
        return items

    def _summary_text(self, row, cache):
        key = (row["resource_id"], row["revision"])
        if key not in cache:
            pages, _ = self._pages(*key)
            children = list(self.store.db.execute(
                "SELECT * FROM resource_sections WHERE resource_id=? AND revision=? AND kind='section' ORDER BY page,start", key
            ))
            cache[key] = ({page["page"]: page["text"] for page in pages}, children, self.describe(*key)["title"])
        texts, sections, title = cache[key]
        own = self._own_text(dict(row), [dict(child) for child in sections if child["parent"] == row["id"]], texts)
        return own, title

    def store_summaries(self, summaries, model):
        """Version navigation text by its source, retaining the Host's actual input coverage when recorded."""
        known = {row["text_sha"]: row for row in self.store.db.execute("SELECT * FROM resource_sections WHERE text_sha IS NOT NULL AND kind IN ('front','section')")}
        prepared, cache = [], {}
        for item in summaries:
            text = str(item.get("summary", "")).strip()
            source = known.get(item.get("text_sha"))
            if source is None or not text:
                continue
            coverage = item.get("coverage")
            if coverage is not None:
                own, _ = self._summary_text(source, cache)
                expected = {"offset": 0, "provided_chars": min(len(own), SUMMARY_INPUT), "total_chars": len(own), "truncated": len(own) > SUMMARY_INPUT, "basis": "section_introduction_and_headings"}
                if coverage != expected:
                    raise Refusal("summary_coverage", "Recorded coverage must match the immutable navigation input actually supplied")
            prepared.append((item["text_sha"], text[:SUMMARY_LIMIT], model, time.time(), canonical(coverage) if coverage is not None else None))
        self.store.db.executemany("INSERT OR REPLACE INTO resource_summaries(text_sha,summary,model,created,coverage) VALUES(?,?,?,?,?)", prepared)
        self.store.db.commit()
        return {"stored": len(prepared)}

    def pending_notes(self, limit=4, exclude=()):
        """Figures and tables of active PDF sources that have no note yet (§75), each as the image the documents model
        reads: a table cropped to its box, a figure as its page (its box is not known). A note is keyed by the image and
        the caption together, so one written stays across reindexing and two figures on one page get one each."""
        import base64

        from raqs.documents import render_page

        items = []
        excluded = set(exclude)
        rows = self.store.db.execute(
            "SELECT s.resource_id, s.revision, s.id, s.kind, s.title, s.page, v.original_sha256, r.title AS document FROM resource_sections s "
            "JOIN resources r ON r.id=s.resource_id AND r.active_revision=s.revision AND r.state='active' "
            "JOIN resource_versions v ON v.resource_id=s.resource_id AND v.revision=s.revision "
            "LEFT JOIN resource_note_targets t ON t.resource_id=s.resource_id AND t.revision=s.revision AND t.section=s.id "
            "LEFT JOIN resource_notes n ON n.note_key=t.note_key "
            "WHERE s.kind IN ('figure','table') AND n.note_key IS NULL ORDER BY s.resource_id, s.page, s.start"
        ).fetchall()
        # A caption the figure index found for a table that is also a table node is noted once, as the table.
        tabled = {(row["resource_id"], row["revision"], row["page"], row["title"]) for row in self.store.db.execute("SELECT resource_id, revision, page, title FROM resource_sections WHERE kind='table'")}
        for row in rows:
            if len(items) >= limit:
                break
            if row["kind"] == "figure" and (row["resource_id"], row["revision"], row["page"], row["title"]) in tabled:
                continue
            path = self.store.root / "resources" / "originals" / row["original_sha256"] if row["original_sha256"] else None
            if path is None or not path.exists() or path.read_bytes()[:5] != b"%PDF-":
                continue
            bbox = None
            if row["kind"] == "table":
                table = self.store.db.execute("SELECT bbox FROM resource_tables WHERE resource_id=? AND revision=? AND id=?", (row["resource_id"], row["revision"], row["id"])).fetchone()
                bbox = json.loads(table["bbox"]) if table else None
            png = render_page(path, row["page"], scale=2.0 if bbox else 1.5, bbox=bbox)
            if png is None:
                return []  # no renderer installed: nothing can be noted, said by the empty queue
            key = hashlib.sha256(png + row["title"].encode()).hexdigest()
            if key in excluded:
                continue
            self.store.db.execute("INSERT OR REPLACE INTO resource_note_targets VALUES(?,?,?,?)", (row["resource_id"], row["revision"], row["id"], key))
            if self.store.db.execute("SELECT 1 FROM resource_notes WHERE note_key=?", (key,)).fetchone():
                continue
            items.append({"note_key": key, "document": row["document"], "kind": row["kind"], "title": row["title"], "page": row["page"], "image": base64.b64encode(png).decode(), "mime": "image/png"})
        self.store.db.commit()
        return items

    def store_notes(self, notes, model):
        """Record notes by the image and caption they describe; selection aids, never evidence."""
        known = {row[0] for row in self.store.db.execute("SELECT note_key FROM resource_note_targets")}
        stored = 0
        for item in notes:
            text = str(item.get("note", "")).strip()
            if item.get("note_key") in known and text:
                self.store.db.execute("INSERT OR REPLACE INTO resource_notes VALUES(?,?,?,?)", (item["note_key"], text[:SUMMARY_LIMIT], model, time.time()))
                stored += 1
        self.store.db.commit()
        return {"stored": stored}

    def notes(self, resource_id, revision):
        """Each figure's and table's note, by section id: what the documents model saw in it."""
        return {
            row["section"]: row["note"]
            for row in self.store.db.execute(
                "SELECT t.section, n.note FROM resource_note_targets t JOIN resource_notes n ON n.note_key=t.note_key WHERE t.resource_id=? AND t.revision=?",
                (resource_id, revision),
            )
        }

    def versions(self, resource_id):
        self.describe(resource_id)
        return [
            {
                "revision": row["revision"],
                "created": row["created"],
                "metadata": json.loads(row["metadata"]),
                "original": {"format": original_format(json.loads(row["metadata"]))[0], "kept": bool(row["original_sha256"])},
            }
            for row in self.store.db.execute(
                "SELECT * FROM resource_versions WHERE resource_id=? ORDER BY created DESC", (resource_id,)
            )
        ]

    def original(self, resource_id, revision=None):
        item = self.describe(resource_id, revision)
        row = self.store.db.execute(
            "SELECT original_sha256 FROM resource_versions WHERE resource_id=? AND revision=?",
            (resource_id, item["revision"]),
        ).fetchone()
        sha = row["original_sha256"]
        if not sha:
            raise Refusal(
                "resource_original_missing",
                "Historical import retained extracted text and hash, not the original file",
            )
        path = self.store.root / "resources" / "originals" / sha
        if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
            raise Refusal("resource_original_changed", resource_id)
        return path, item


def bindings(ctx):
    if "resource_bindings" in ctx.grants:
        return ctx.grants["resource_bindings"]
    explicit = [b.model_dump() for b in getattr(ctx.request, "resources", ())]
    for report_id in getattr(ctx.request, "report_ids", ()):
        for row in ctx.store.db.execute(
            "SELECT resource_id,revision FROM resource_versions WHERE report_id=?", (report_id,)
        ):
            if not any(
                b["resource_id"] == row["resource_id"] and b["revision"] == row["revision"] for b in explicit
            ):
                explicit.append(
                    {"resource_id": row["resource_id"], "revision": row["revision"], "sections": []}
                )
    return explicit


def authorize(ctx, resource_id, revision, section=None):
    matched = [b for b in bindings(ctx) if b["resource_id"] == resource_id and b["revision"] == revision]
    if not matched:
        raise Refusal("resource_grant", "Resource version or section is outside this task scope")
    scope = Resources(ctx.store)._scopes(matched)[(resource_id, revision)]
    if section is not None and not scope.unrestricted and section not in scope.allowed_sec_ids:
        raise Refusal("resource_grant", "Resource version or section is outside this task scope")
    return {
        "resource_id": resource_id,
        "revision": revision,
        "sections": [] if scope.unrestricted else list(scope.sections),
        **({} if scope.unrestricted else {"ranges": list(scope.raw_ranges)}),
    }



REFERENCE = re.compile(r"(res-[A-Za-z0-9_-]+)@([0-9a-f]{64})(?::(.+))?")
SEGMENT = re.compile(r"([A-Za-z0-9-]+)(?:\[(\d+):(\d+)\])?")


_ISO_DATE_PREFIX_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})$")


def _iso_utc_date(value) -> tuple[str | None, bool]:
    """Strict ISO-8601 / UTC date parser for web temporal fences (W3-RQ2-P0-05).

    Returns `(yyyy_mm_dd_utc, valid)`. Missing/empty values return `(None, True)`; unparseable strings
    return `(None, False)` so callers fail closed rather than silently bypassing the fence.
    """
    if value is None:
        return None, True
    raw = str(value).strip()
    if not raw:
        return None, True
    from datetime import date, datetime, timezone

    if _ISO_DATE_PREFIX_RE.match(raw):
        try:
            return date.fromisoformat(raw).isoformat(), True
        except ValueError:
            return None, False
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None, False
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc)
    return dt.date().isoformat(), True


def _parse_web_instant(value, *, region: str = "cn", is_cutoff: bool = False):
    """Parse ISO date or timestamp into `(date_iso, utc_datetime_or_None, valid)` respecting regional close UTC (W3-RQ4-P0-04)."""
    if value is None:
        return None, None, True
    raw = str(value).strip()
    if not raw:
        return None, None, True
    from datetime import date, datetime, timezone
    from zoneinfo import ZoneInfo

    from raqs.universe import decision_time as _pit_decision_time

    reg = region if region in ("cn", "us") else "cn"
    reg_tz = ZoneInfo("Asia/Shanghai" if reg == "cn" else "America/New_York")
    if _ISO_DATE_PREFIX_RE.match(raw):
        try:
            d = date.fromisoformat(raw).isoformat()
        except ValueError:
            return None, None, False
        dt = _pit_decision_time(d, reg, "close").astimezone(timezone.utc) if is_cutoff else None
        return d, dt, True
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None, None, False
    utc_dt = dt.astimezone(timezone.utc) if dt.tzinfo is not None else dt.replace(tzinfo=reg_tz).astimezone(timezone.utc)
    return utc_dt.astimezone(reg_tz).date().isoformat(), utc_dt, True


def _check_web_timestamps(label: str, read_at, published, cutoff_date: str, *, region: str = "cn") -> None:
    from raqs.universe import observation_exceeds_cutoff

    cutoff_norm, cutoff_dt, cutoff_ok = _parse_web_instant(cutoff_date, region=region, is_cutoff=True)
    if not cutoff_ok or cutoff_norm is None or cutoff_dt is None:
        raise Refusal("temporal_leakage", f"Invalid study search_end cutoff ({cutoff_date}) for {label}")
    cutoff_is_intraday = any(ch in str(cutoff_date).strip() for ch in ("T", "t", " "))
    read_date, read_dt, read_ok = _parse_web_instant(read_at, region=region, is_cutoff=False)
    if not read_ok or read_date is None:
        raise Refusal(
            "temporal_leakage",
            f"Web snapshot {label} lacks a valid ISO/UTC read_at timestamp and cannot enter a study bounded by search_end={cutoff_norm}",
        )
    read_after = (
        (read_dt is not None and read_dt > cutoff_dt)
        or (
            read_dt is None
            and (
                observation_exceeds_cutoff(read_date, str(cutoff_date), region=region)
                if cutoff_is_intraday
                else read_date > cutoff_norm
            )
        )
    )
    if read_after:
        raise Refusal(
            "temporal_leakage",
            f"Web snapshot {label} was read at {read_at} after study search_end regional close ({cutoff_dt.isoformat()})",
        )
    pub_date, pub_dt, pub_ok = _parse_web_instant(published, region=region, is_cutoff=False)
    if not pub_ok:
        raise Refusal(
            "temporal_leakage",
            f"Web snapshot {label} has an invalid published timestamp and cannot enter a study bounded by search_end={cutoff_norm}",
        )
    pub_after = (
        (pub_dt is not None and pub_dt > cutoff_dt)
        or (
            pub_dt is None
            and pub_date is not None
            and (
                observation_exceeds_cutoff(pub_date, str(cutoff_date), region=region)
                if cutoff_is_intraday
                else pub_date > cutoff_norm
            )
        )
    )
    if pub_after:
        raise Refusal(
            "temporal_leakage",
            f"Web snapshot {label} was published at {published} after study search_end regional close ({cutoff_dt.isoformat()})",
        )


def check_web_resource_temporal_fence(resources: Resources, resource_id: str, revision: str | None, cutoff_date: str | None, *, region: str = "cn") -> None:
    """Enforce RQ-D1-Q-01 / AQR-DEEP-R-Q02 / W3-RQ2-P0-05 / W3-RQ4-P0-04: web snapshots (`res-web-*` / `source_kind='web'`)
    must have BOTH valid `read_at <= search_end regional close` (fail-closed if absent) AND (when present) `published <= search_end regional close`."""
    if not cutoff_date:
        return
    item = resources.describe(resource_id, revision)
    meta = item.get("metadata") or {}
    is_web = meta.get("source_kind") == "web" or str(resource_id).startswith("res-web-")
    if not is_web:
        return
    _check_web_timestamps(resource_id, meta.get("read_at"), meta.get("published"), str(cutoff_date), region=region)


def check_web_report_temporal_fence(report_body: dict, report_id: str, cutoff_date: str | None, *, region: str = "cn") -> None:
    """Enforce W3-RQ2-P0-05 / W3-RQ4-P0-04 on standalone web report artifacts: require BOTH valid `read_at <= search_end regional close`
    (fail-closed if missing) AND `published <= search_end regional close` (if present)."""
    if not cutoff_date or not isinstance(report_body, dict):
        return
    if report_body.get("source_kind") != "web":
        return
    _check_web_timestamps(report_id, report_body.get("read_at"), report_body.get("published"), str(cutoff_date), region=region)


def read_ref(ctx, ref):
    """Resolve a citation: a revision, a section, or page ranges joined by '+', each inside this task's grant."""
    match = REFERENCE.fullmatch(ref)
    if not match:
        raise Refusal("resource_reference", "Use exact resource revision and optional section/range")
    identity, revision, spec = match.groups()
    matched = [b for b in bindings(ctx) if b["resource_id"] == identity and b["revision"] == revision]
    if not matched:
        raise Refusal("resource_grant", "Resource version or section is outside this task scope")
    resource = Resources(ctx.store)
    protocol = getattr(ctx.request, "protocol", None)
    search_end = getattr(protocol, "search_end", None)
    if search_end:
        check_web_resource_temporal_fence(resource, identity, revision, search_end, region=getattr(protocol, "region", "cn") or "cn")
    if spec is None:
        return resource.describe(identity, revision)
    segments = [SEGMENT.fullmatch(part) for part in spec.split("+")]
    if not all(segments):
        raise Refusal("resource_reference", "Use section ids or page ranges such as p5[10:200]+p6[0:80]")
    scope = resource._scopes(matched)[(identity, revision)]
    if len(segments) == 1 and segments[0][2] is None:
        section = segments[0][1]
        if not scope.unrestricted and section not in scope.allowed_sec_ids:
            raise Refusal("resource_grant", "Citation is outside the selected source sections")
        return resource.read(identity, revision, section)
    texts, cited = [], []
    for segment in segments:
        section, start, end = segment[1], segment[2], segment[3]
        if not re.fullmatch(r"p\d+", section) or start is None:
            raise Refusal("resource_reference", "Multi-part citations name page ranges such as p5[10:200]")
        low, high = int(start), int(end)
        if high <= low:
            raise Refusal("resource_range", "Use a nonempty forward range")
        page = int(section[1:])
        if not scope.unrestricted and not any(s["page"] == page and s["start"] <= low < high <= s["end"] for s in scope.nonempty_ranges):
            raise Refusal("resource_grant", "Citation range exceeds the selected source sections")
        result = resource.read(identity, revision, section, low, high - low)
        if result["offset"] + len(result["text"]) != high:
            raise Refusal("resource_range", "Citation end exceeds the canonical source text")
        texts.append(result["text"])
        cited.append(result["evidence_ref"].split(":", 1)[1])
    return {"evidence_ref": f"{identity}@{revision}:" + "+".join(cited), "resource": resource.describe(identity, revision), "text": "\n".join(texts)}


class SourceAdapter:
    """The Library's documents for the retrieval core (§69.3): each active source revision (plus any extra revisions
    offered by frozen task bindings), versioned by its revision and the summaries written for it so far."""

    kind = "source"

    def __init__(self, resources, extra=()):
        self.resources = resources
        self.extra = tuple(dict.fromkeys(extra))

    def versions(self):
        rows = self.resources.store.db.execute("SELECT id, active_revision FROM resources WHERE state='active'")
        out = {f"{row['id']}@{row['active_revision']}": self.resources.retrieval_version(row["id"], row["active_revision"]) for row in rows}
        for resource_id, revision in self.extra:
            key = f"{resource_id}@{revision}"
            if key in out:
                continue
            row = self.resources.store.db.execute(
                "SELECT 1 FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.id=? AND r.state='active' AND v.revision=?",
                (resource_id, revision),
            ).fetchone()
            if row is not None:
                out[key] = self.resources.retrieval_version(resource_id, revision)
        return out

    def document(self, document_id):
        resource_id, revision = document_id.split("@", 1)
        return self.resources.retrieval_document(resource_id, revision)


class ScopedSourceAdapter:
    """Scope-projected Library documents for restricted searches: each bound (resource_id, revision) is projected
    strictly under its caller `_Scope` so unauthorized cover metadata and ancestor headings never enter lexical FTS,
    dense embeddings, reranker inputs, or returned snippets, while content-addressed vectors remain shared."""

    kind = "source"

    def __init__(self, resources, scopes: dict[tuple[str, str], _Scope]):
        self.resources = resources
        self.scopes = scopes

    def versions(self):
        return {
            f"{resource_id}@{revision}": self.resources.retrieval_version(resource_id, revision)
            for resource_id, revision in self.scopes
        }

    def document(self, document_id):
        resource_id, revision = document_id.split("@", 1)
        return self.resources.retrieval_document(resource_id, revision, scope=self.scopes[(resource_id, revision)])
