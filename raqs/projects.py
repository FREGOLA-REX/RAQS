"""Projects: research lines that hold their conversations, studies, notes and measurement defaults.

A project is optional. It is not a container of capabilities (agents and skills belong to the organization) and it
does not own shared resources: datasets and library sources stay in their own homes and a project links to them. What
a project adds is research discipline across the line:

- its defaults fill a study draft where the conversation said nothing (data, universe, costs, limits, windows);
- every experiment of its studies counts as a trial when one of them is selected, together with the trials of the
  studies that produced a strategy it carries (its lineage), not only the versions of one report;
- whether a holdout window was already used is a property of the dataset and window, so it is read across projects.
"""

from __future__ import annotations

import time
import uuid
from datetime import date
from typing import Annotated

from pydantic import Field, TypeAdapter, ValidationError, field_validator

from raqs.contracts import Protocol, Refusal, Value

# The protocol fields a project may default; the rest belong to a study's own measurement.
DEFAULT_FIELDS = frozenset({
    "fee_bps", "slippage_bps", "sell_tax_bps", "min_fee", "price_limits", "limit_threshold", "region", "trade_unit",
    "max_weight", "benchmark", "universe", "horizon", "initial_cash", "accept_start", "accept_end", "search_start", "search_end", "train_end",
    "portfolio_constraints",
})
# Window boundaries in protocol order, and where the order is strict: training ends before search, search before holdout.
WINDOWS = ("train_end", "search_start", "search_end", "accept_start", "accept_end")
STRICT_AFTER = {0, 2}


class ProjectSpec(Value):
    """What the user writes for a project: its name, what it is about, its measurement defaults and preferences."""

    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=2000)
    dataset: str | None = None
    defaults: dict = Field(default_factory=dict, description="Protocol fields this line's studies start from")
    preferences: str = Field(default="", max_length=4000, description="How this line's work should be done and reported")

    @field_validator("defaults")
    @classmethod
    def known(cls, value: dict) -> dict:
        unknown = sorted(set(value) - DEFAULT_FIELDS)
        if unknown:
            raise ValueError(f"Projects default only measurement fields; not {unknown}")
        return value


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS project_links (
      project_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created REAL NOT NULL,
      PRIMARY KEY(project_id, kind, ref));
    CREATE TABLE IF NOT EXISTS project_folders (
      project_id TEXT NOT NULL, path TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY(project_id, path));
    CREATE TABLE IF NOT EXISTS project_placements (
      project_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, folder TEXT NOT NULL, updated REAL NOT NULL,
      PRIMARY KEY(project_id, kind, ref));
    """)
    store.db.commit()


FOLDER_DEPTH = 3
PLACED_KINDS = frozenset({"conversation", "resource", "study", "output", "file", "strategy"})


def folder_path(value: str) -> str:
    """A folder's canonical path: trimmed names joined by '/', at most FOLDER_DEPTH levels of 1-80 characters."""
    if not isinstance(value, str):
        raise Refusal("project_folder", "A folder is named by text")
    parts = [part.strip() for part in value.split("/")]
    if not parts or any(not part for part in parts):
        raise Refusal("project_folder", "A folder needs a name; use '/' only between folder names")
    if len(parts) > FOLDER_DEPTH:
        raise Refusal("project_folder", f"Folders nest at most {FOLDER_DEPTH} levels")
    if any(len(part) > 80 for part in parts):
        raise Refusal("project_folder", "A folder name is at most 80 characters")
    return "/".join(parts)


def like_prefix(path: str) -> str:
    """A LIKE pattern for everything under `path`, with its own wildcards taken literally."""
    return path.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "/%"


class Projects:
    def __init__(self, app):
        self.app, self.store, self.datasets = app, app.store, app.datasets
        ensure_tables(self.store)

    def create(self, spec: ProjectSpec) -> dict:
        self._check(spec)
        project_id = "project-" + uuid.uuid4().hex[:12]
        now = time.time()
        self.store.db.execute("INSERT INTO projects VALUES(?,?,?,?,?)", (project_id, spec.model_dump_json(), "active", now, now))
        self.store.db.commit()
        self._uses(project_id, spec)
        return self.get(project_id)

    def update(self, project_id: str, spec: ProjectSpec) -> dict:
        self._row(project_id)
        self._check(spec)
        self.store.db.execute("UPDATE projects SET body=?, updated=? WHERE id=?", (spec.model_dump_json(), time.time(), project_id))
        self.store.db.commit()
        self._uses(project_id, spec)
        return self.get(project_id)

    def _uses(self, project_id: str, spec: ProjectSpec) -> None:
        # The default dataset is used by the project like any other; an earlier default stays linked, as its studies used it.
        if spec.dataset:
            self.link(project_id, "dataset", spec.dataset)

    def archive(self, project_id: str, archived: bool) -> dict:
        self._row(project_id)
        self.store.db.execute("UPDATE projects SET state=?, updated=? WHERE id=?", ("archived" if archived else "active", time.time(), project_id))
        self.store.db.commit()
        return self.get(project_id)

    def _check(self, spec: ProjectSpec) -> None:
        """Each default must be a valid value of its protocol field, and the windows it sets must be in order; the
        rest of a study's protocol comes from its draft, so a project may set only a holdout window, say."""
        if spec.dataset:
            self.datasets.metadata(spec.dataset)  # an unknown dataset is refused here, not at the first draft
        for name, value in spec.defaults.items():
            field = Protocol.model_fields[name]
            try:
                TypeAdapter(Annotated[field.annotation, field]).validate_python(value)
            except ValidationError as error:
                raise Refusal("project_defaults", f"{name}: {error.errors()[0]['msg']}") from error
        given = []
        for index, name in enumerate(WINDOWS):
            if spec.defaults.get(name) is not None:
                try:
                    given.append((index, name, date.fromisoformat(str(spec.defaults[name]))))
                except ValueError as error:
                    raise Refusal("project_defaults", f"{name}: use a date such as 2024-01-31") from error
        for (i, first, a), (j, second, b) in zip(given, given[1:]):
            strict = any(i <= k < j for k in STRICT_AFTER)
            if a > b or (strict and a == b):
                raise Refusal("project_defaults", f"{first} must come {'before' if strict else 'no later than'} {second}")

    def _row(self, project_id: str):
        row = self.store.db.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        if row is None:
            raise Refusal("project_missing", project_id)
        return row

    def spec(self, project_id: str) -> ProjectSpec:
        return ProjectSpec.model_validate_json(self._row(project_id)["body"])

    def link(self, project_id: str, kind: str, ref: str) -> None:
        """Attach a study, a library source or a dataset to a project; attaching twice is attaching once."""
        self._row(project_id)
        if kind not in {"study", "resource", "dataset"}:
            raise Refusal("project_link", f"Projects link studies, sources and datasets, not {kind}")
        self.store.db.execute("INSERT OR IGNORE INTO project_links VALUES(?,?,?,?)", (project_id, kind, ref, time.time()))
        self.store.db.commit()

    def unlink(self, project_id: str, kind: str, ref: str) -> None:
        """Detach an object, as when a conversation moves to another project with its studies; its place in this
        project's folders goes with it, and only this project's."""
        self._row(project_id)
        self.store.db.execute("DELETE FROM project_links WHERE project_id=? AND kind=? AND ref=?", (project_id, kind, ref))
        self.store.db.execute("DELETE FROM project_placements WHERE project_id=? AND kind=? AND ref=?", (project_id, kind, ref))
        self.store.db.commit()

    # Folders arrange a project's members for the user (platform design §131). They never move, rename or copy an
    # object: a placement says where a member sits, no placement means the project root, and an object that is not a
    # member is "not in a project", a different state. Readers show placements of current members only.
    def folders(self, project_id: str) -> dict:
        self._row(project_id)
        folders = [row["path"] for row in self.store.db.execute("SELECT path FROM project_folders WHERE project_id=? ORDER BY path", (project_id,))]
        placements = [dict(row) for row in self.store.db.execute(
            "SELECT kind, ref, folder FROM project_placements WHERE project_id=? ORDER BY folder, kind, ref", (project_id,))]
        return {"folders": folders, "placements": placements}

    def create_folder(self, project_id: str, path: str) -> dict:
        self._row(project_id)
        path = folder_path(path)
        parent = path.rsplit("/", 1)[0] if "/" in path else None
        if parent and not self._has_folder(project_id, parent):
            raise Refusal("project_folder", f"Create the folder {parent} first")
        if self._has_folder(project_id, path):
            raise Refusal("project_folder", f"This project already has a folder {path}")
        self.store.db.execute("INSERT INTO project_folders VALUES(?,?,?)", (project_id, path, time.time()))
        self.store.db.commit()
        return self.folders(project_id)

    def rename_folder(self, project_id: str, path: str, to: str) -> dict:
        """Rename or move a folder with everything under it; its members keep their identities."""
        self._row(project_id)
        path, to = folder_path(path), folder_path(to)
        if not self._has_folder(project_id, path):
            raise Refusal("project_folder", f"No folder {path} in this project")
        if to == path or to.startswith(path + "/"):
            raise Refusal("project_folder", "A folder cannot move into itself")
        parent = to.rsplit("/", 1)[0] if "/" in to else None
        if parent and not self._has_folder(project_id, parent):
            raise Refusal("project_folder", f"Create the folder {parent} first")
        moved = [row["path"] for row in self.store.db.execute(
            "SELECT path FROM project_folders WHERE project_id=? AND (path=? OR path LIKE ? ESCAPE '\\')", (project_id, path, like_prefix(path)))]
        renamed = {old: to + old[len(path):] for old in moved}
        if any(len(new.split("/")) > FOLDER_DEPTH for new in renamed.values()):
            raise Refusal("project_folder", f"Folders nest at most {FOLDER_DEPTH} levels")
        if any(self._has_folder(project_id, new) for new in renamed.values()):
            raise Refusal("project_folder", f"This project already has a folder {to}")
        for old, new in sorted(renamed.items()):
            self.store.db.execute("UPDATE project_folders SET path=? WHERE project_id=? AND path=?", (new, project_id, old))
            self.store.db.execute("UPDATE project_placements SET folder=?, updated=? WHERE project_id=? AND folder=?", (new, time.time(), project_id, old))
        self.store.db.commit()
        return self.folders(project_id)

    def delete_folder(self, project_id: str, path: str) -> dict:
        """Remove a folder and its subfolders; what they held returns to the project root and nothing is deleted."""
        self._row(project_id)
        path = folder_path(path)
        if not self._has_folder(project_id, path):
            raise Refusal("project_folder", f"No folder {path} in this project")
        args = (project_id, path, like_prefix(path))
        self.store.db.execute("DELETE FROM project_placements WHERE project_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')", args)
        self.store.db.execute("DELETE FROM project_folders WHERE project_id=? AND (path=? OR path LIKE ? ESCAPE '\\')", args)
        self.store.db.commit()
        return self.folders(project_id)

    def place(self, project_id: str, kind: str, ref: str, folder: str | None) -> dict:
        """Put a member in a folder, or back at the project root with `folder` None. Membership is the members' owners'
        to decide (links, conversations, outputs, files); placing does not make anything a member."""
        self._row(project_id)
        if kind not in PLACED_KINDS:
            raise Refusal("project_placement", f"Folders arrange {', '.join(sorted(PLACED_KINDS))}, not {kind}")
        if not isinstance(ref, str) or not ref.strip() or len(ref) > 500:
            raise Refusal("project_placement", "Name the object by its id or path")
        if folder is None:
            self.store.db.execute("DELETE FROM project_placements WHERE project_id=? AND kind=? AND ref=?", (project_id, kind, ref))
        else:
            folder = folder_path(folder)
            if not self._has_folder(project_id, folder):
                raise Refusal("project_folder", f"No folder {folder} in this project")
            self.store.db.execute("INSERT OR REPLACE INTO project_placements VALUES(?,?,?,?,?)", (project_id, kind, ref, folder, time.time()))
        self.store.db.commit()
        return self.folders(project_id)

    def unplace(self, project_id: str, kind: str, ref: str) -> None:
        """An object left this project (another owner moved it): its place here goes; other projects keep theirs."""
        self.store.db.execute("DELETE FROM project_placements WHERE project_id=? AND kind=? AND ref=?", (project_id, kind, ref))
        self.store.db.commit()

    def _has_folder(self, project_id: str, path: str) -> bool:
        return self.store.db.execute("SELECT 1 FROM project_folders WHERE project_id=? AND path=?", (project_id, path)).fetchone() is not None

    def links(self, project_id: str, kind: str) -> list[str]:
        return [row["ref"] for row in self.store.db.execute("SELECT ref FROM project_links WHERE project_id=? AND kind=? ORDER BY created", (project_id, kind))]

    def of(self, kind: str, ref: str) -> list[str]:
        """The projects an object is linked to: where a study, source or dataset is used."""
        return [row["project_id"] for row in self.store.db.execute("SELECT project_id FROM project_links WHERE kind=? AND ref=?", (kind, ref))]

    def get(self, project_id: str) -> dict:
        row = self._row(project_id)
        spec = ProjectSpec.model_validate_json(row["body"])
        studies = []
        for study_id in self.links(project_id, "study"):
            described = self.app.studies.describe(study_id)
            report = (described["answer"] or {}).get("report") or {}
            studies.append({key: described[key] for key in ("study_id", "title", "objective", "kind", "state", "experiments", "created")} | {"verdict": report.get("verdict")})
        sources = []
        for resource_id in self.links(project_id, "resource"):
            try:
                sources.append({"id": resource_id, "title": self.app.resources.describe(resource_id)["title"]})
            except Refusal:
                continue
        return {
            "id": project_id,
            **spec.model_dump(mode="json"),
            "state": row["state"],
            "created": row["created"],
            "updated": row["updated"],
            "studies": studies,
            "sources": sources,
            "datasets": self.links(project_id, "dataset"),
            # Strategies saved from this line's studies, as they stand: the line leads to what it produced.
            "strategies": [found for item in studies for found in self.app.studies.saved_strategies(item["study_id"])],
            "experiments": sum(item["experiments"] for item in studies),
            **self.folders(project_id),
        }

    def list(self, archived: bool = False) -> list[dict]:
        rows = self.store.db.execute("SELECT id FROM projects WHERE state=? ORDER BY updated DESC", ("archived" if archived else "active",))
        return [self.get(row["id"]) for row in rows]

    def draft_defaults(self, project_id: str) -> tuple[str | None, dict]:
        """The dataset and protocol fields a study draft in this project starts from."""
        spec = self.spec(project_id)
        return spec.dataset, dict(spec.defaults)
