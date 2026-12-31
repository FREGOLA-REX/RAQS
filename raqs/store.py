"""One metadata owner and immutable artifacts. Scope is checked at every read."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

from raqs.contracts import Refusal, canonical, digest

CURRENT_SCHEMA_USER_VERSION = 1

_CORE_TABLE_REQUIRED_COLUMNS: dict[str, frozenset[str]] = {
    "store_meta": frozenset({"key", "value"}),
    "tasks": frozenset({"id", "request", "runtime", "state"}),
    "runs": frozenset({"id", "task_id", "candidate", "protocol", "dataset", "split", "status"}),
    "assets": frozenset({"id", "version", "body", "active"}),
    "proposals": frozenset({"id", "task_id", "asset_id", "body", "state"}),
}


def assert_compatible_research_sqlite(db_path: Path) -> int:
    """Read-only pre-open SQLite schema/version guard (W1-DEFECT-01).

    Inspects an existing non-empty `research.sqlite` via read-only URI BEFORE any RW connect,
    `PRAGMA journal_mode=WAL`, or DDL runs, guaranteeing 0 bytes modified and 0 residual `-wal`/`-shm`
    files on rejection (including `0444` files in `0555` directories and active un-checkpointed WALs).
    """
    if not db_path.exists():
        return 0
    try:
        if db_path.stat().st_size == 0:
            return 0
    except OSError as exc:
        raise Refusal("incompatible_sqlite_schema", f"research.sqlite has <unreadable_schema>: {exc}") from exc

    wal_path = Path(f"{db_path}-wal")
    shm_path = Path(f"{db_path}-shm")
    has_active_wal = False
    try:
        has_active_wal = wal_path.exists() and wal_path.stat().st_size > 0
    except OSError:
        has_active_wal = wal_path.exists()
    had_shm = shm_path.exists()

    encoded = quote(str(db_path.resolve()), safe="/:")
    uri = f"file:{encoded}?mode=ro" if has_active_wal else f"file:{encoded}?mode=ro&immutable=1"
    ro_conn: sqlite3.Connection | None = None
    try:
        ro_conn = sqlite3.connect(uri, uri=True, timeout=5)
        uv_row = ro_conn.execute("PRAGMA user_version").fetchone()
        raw_uv = uv_row[0] if uv_row is not None else None
        if not isinstance(raw_uv, int) or isinstance(raw_uv, bool) or raw_uv < 0:
            raise Refusal(
                "incompatible_sqlite_schema",
                f"research.sqlite has invalid PRAGMA user_version={raw_uv!r}; refusing to open (zero bytes modified)",
            )
        if raw_uv > CURRENT_SCHEMA_USER_VERSION:
            raise Refusal(
                "incompatible_sqlite_schema",
                f"research.sqlite PRAGMA user_version={raw_uv} is newer than supported version "
                f"{CURRENT_SCHEMA_USER_VERSION}; upgrade RAQS before opening (zero bytes modified)",
            )
        existing_tables = {
            str(row[0])
            for row in ro_conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if row and row[0] is not None
        }
        for table_name, required_cols in _CORE_TABLE_REQUIRED_COLUMNS.items():
            if table_name not in existing_tables:
                continue
            actual_cols = {
                str(row[1])
                for row in ro_conn.execute(f'PRAGMA table_info("{table_name}")').fetchall()
                if len(row) > 1 and row[1] is not None
            }
            missing = sorted(required_cols - actual_cols)
            if missing:
                raise Refusal(
                    "incompatible_sqlite_schema",
                    f"research.sqlite table '{table_name}' has <unreadable_schema> "
                    f"(missing required columns {missing}); refusing to open (zero bytes modified)",
                )
        return raw_uv
    except Refusal:
        raise
    except sqlite3.Error as exc:
        raise Refusal(
            "incompatible_sqlite_schema",
            f"research.sqlite has <unreadable_schema> (refusing to open, zero bytes modified): {exc}",
        ) from exc
    finally:
        if ro_conn is not None:
            try:
                ro_conn.close()
            except sqlite3.Error:
                pass
        if has_active_wal and not had_shm and shm_path.exists():
            try:
                shm_path.unlink(missing_ok=True)
            except OSError:
                pass

# The per-instrument and per-order tables a run's receipt keeps for factor diagnostics, attribution and audit. Figures,
# curves and summaries read the rest, from a light copy kept once beside the artifact.
HEAVY = ("factors", "holding_attributes", "positions", "execution_universe", "execution_orders", "orders", "allocation_decisions")


class Store:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        db_path = self.root / "research.sqlite"
        prior_user_version = assert_compatible_research_sqlite(db_path)
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "artifacts").mkdir(exist_ok=True)
        # One connection per engine thread. A writer waits its turn instead of failing: when a batch of experiments
        # finishes at once on a loaded machine, each commit can take seconds, and a finished experiment must not be
        # lost to the queue (15 s once dropped 8 of 10 completed backtests).
        self.db = sqlite3.connect(db_path, timeout=60)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS store_meta (
          key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, request TEXT NOT NULL, runtime TEXT NOT NULL,
          state TEXT NOT NULL, plan TEXT, completed TEXT NOT NULL DEFAULT '[]',
          answer TEXT, turns INTEGER NOT NULL DEFAULT 0, experiments INTEGER NOT NULL DEFAULT 0,
          expert_calls INTEGER NOT NULL DEFAULT 0, elapsed REAL NOT NULL DEFAULT 0,
          stop INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until REAL NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
          kind TEXT NOT NULL, body TEXT NOT NULL, created REAL NOT NULL);
        CREATE INDEX IF NOT EXISTS events_by_task ON events(task_id, kind, seq);
        CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, done REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS artifacts (
          id TEXT PRIMARY KEY, task_id TEXT, kind TEXT NOT NULL, scope TEXT NOT NULL,
          sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, refs TEXT NOT NULL, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, candidate TEXT NOT NULL,
          protocol TEXT NOT NULL, dataset TEXT NOT NULL, split TEXT NOT NULL,
          status TEXT NOT NULL, artifact_id TEXT, error TEXT, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS assets (
          id TEXT NOT NULL, version TEXT NOT NULL, body TEXT NOT NULL,
          parent TEXT, active INTEGER NOT NULL, created REAL NOT NULL,
          PRIMARY KEY(id, version));
        CREATE TABLE IF NOT EXISTS proposals (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, asset_id TEXT NOT NULL,
          parent TEXT, body TEXT NOT NULL, refs TEXT NOT NULL, state TEXT NOT NULL,
          review TEXT, created REAL NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS one_active_asset ON assets(id) WHERE active=1;
        CREATE INDEX IF NOT EXISTS assets_inactive_kind_created ON assets(json_extract(body, '$.kind'), created DESC) WHERE active=0;
        CREATE TABLE IF NOT EXISTS trial_ledger (
          id TEXT PRIMARY KEY,
          family_id TEXT NOT NULL,
          dataset TEXT NOT NULL,
          study_id TEXT NOT NULL,
          run_id TEXT,
          campaign_id TEXT,
          hypothesis_id TEXT,
          canonical_candidate_digest TEXT NOT NULL,
          canonical_expression TEXT,
          purpose TEXT NOT NULL,
          consumed_split TEXT NOT NULL,
          outcome_status TEXT NOT NULL,
          sharpe_summary REAL,
          return_summary REAL,
          observation_count INTEGER,
          look TEXT,
          error_code TEXT,
          created_at REAL NOT NULL,
          updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS trial_ledger_by_family ON trial_ledger(family_id, consumed_split, created_at);
        CREATE INDEX IF NOT EXISTS trial_ledger_by_study ON trial_ledger(study_id, created_at);
        CREATE INDEX IF NOT EXISTS trial_ledger_by_run ON trial_ledger(run_id);
        """)
        if "purpose" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
            with self.transaction():
                if "purpose" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
                    self.db.execute("ALTER TABLE runs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'backtest'")
        # A tracking run measures a window after its study's data; search and acceptance runs use the protocol's.
        if "window" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
            with self.transaction():
                if "window" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
                    self.db.execute("ALTER TABLE runs ADD COLUMN window TEXT")
        # What kind of look at its days a run is (platform design §51): "monitoring" for following an adopted strategy's
        # record, from which nothing is chosen; otherwise a selection look. Older track runs are classed once at start.
        if "look" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
            with self.transaction():
                if "look" not in {r["name"] for r in self.db.execute("PRAGMA table_info(runs)")}:
                    self.db.execute("ALTER TABLE runs ADD COLUMN look TEXT")
        # Exact decision timestamp rule: exact decision timestamp on proposals; never backfilled from draft `created` on legacy rows.
        if "decided" not in {r["name"] for r in self.db.execute("PRAGMA table_info(proposals)")}:
            with self.transaction():
                if "decided" not in {r["name"] for r in self.db.execute("PRAGMA table_info(proposals)")}:
                    self.db.execute("ALTER TABLE proposals ADD COLUMN decided REAL")
        self._instance_id = self._ensure_instance_id()
        self.db.commit()
        ensure_all_tables(self)
        if prior_user_version < CURRENT_SCHEMA_USER_VERSION:
            self.db.execute(f"PRAGMA user_version = {CURRENT_SCHEMA_USER_VERSION}")
            self.db.commit()

    def _ensure_instance_id(self) -> str:
        row = self.db.execute("SELECT value FROM store_meta WHERE key='instance_id'").fetchone()
        if row is not None and row["value"]:
            return str(row["value"])
        new_id = "eng-" + uuid.uuid4().hex
        self.db.execute("INSERT OR IGNORE INTO store_meta(key, value) VALUES('instance_id', ?)", (new_id,))
        self.db.commit()
        row = self.db.execute("SELECT value FROM store_meta WHERE key='instance_id'").fetchone()
        return str(row["value"]) if row is not None and row["value"] else new_id

    @property
    def instance_id(self) -> str:
        """Persistent unique identity of this Engine SQLite database instance (detects DB replacement/rehydration)."""
        return self._instance_id

    def close(self):
        self.db.close()

    @contextmanager
    def transaction(self):
        depth = getattr(self, "_transaction_depth", 0)
        savepoint = f"scope_{depth}"
        if not depth and self.db.in_transaction:
            # A write outside transaction() that failed (a lock wait that ran out) leaves its implicit transaction
            # open; what it began never finished, so it is rolled back, not committed with this one.
            self.db.rollback()
        self.db.execute(f"SAVEPOINT {savepoint}" if depth else "BEGIN IMMEDIATE")
        self._transaction_depth = depth + 1
        try:
            yield
            if depth:
                self.db.execute(f"RELEASE SAVEPOINT {savepoint}")
            else:
                self.db.commit()
        except BaseException:
            if depth:
                self.db.execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
                self.db.execute(f"RELEASE SAVEPOINT {savepoint}")
            else:
                self.db.rollback()
            raise
        finally:
            self._transaction_depth = depth

    @contextmanager
    def lock(self, identity: str):
        """Local nonblocking coordination for an operator operation spanning tasks."""
        import fcntl

        directory = self.root / "locks"
        directory.mkdir(exist_ok=True)
        with (directory / (digest(identity) + ".lock")).open("a") as stream:
            try:
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise Refusal("operation_busy", identity) from error
            try:
                yield
            finally:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)

    def migrated(self, name: str) -> bool:
        """Whether a one-time backfill of this store has run: what records made before a mechanism existed needed once."""
        return self.db.execute("SELECT 1 FROM migrations WHERE name=?", (name,)).fetchone() is not None

    def mark_migrated(self, name: str) -> None:
        self.db.execute("INSERT OR IGNORE INTO migrations VALUES(?,?)", (name, time.time()))
        self._commit()

    def event(self, task_id: str, kind: str, body: dict):
        self.db.execute(
            "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
            (task_id, kind, canonical(body), time.time()),
        )
        self._commit()

    def _commit(self):
        """Commit a single write now; inside transaction() the write commits, or rolls back, with the rest of it."""
        if not getattr(self, "_transaction_depth", 0):
            self.db.commit()

    def events(self, task_id: str, kinds: tuple[str, ...] = ()):
        """A task's records in order; `kinds` reads only those, without parsing the others' bodies."""
        where = f" AND kind IN ({','.join('?' * len(kinds))})" if kinds else ""
        return [
            {**dict(r), "body": json.loads(r["body"])}
            for r in self.db.execute(f"SELECT * FROM events WHERE task_id=?{where} ORDER BY seq", (task_id, *kinds))
        ]

    def create_task(self, request, runtime, task_id=None) -> str:
        task_id = task_id or "task-" + uuid.uuid4().hex[:16]
        self.db.execute(
            "INSERT OR IGNORE INTO tasks(id,request,runtime,state,created) VALUES(?,?,?,?,?)",
            (task_id, canonical(request), canonical(runtime), "pending", time.time()),
        )
        self.db.commit()
        return task_id

    def task(self, task_id: str) -> dict:
        row = self.db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        if row is None:
            raise Refusal("unknown_task", task_id)
        result = dict(row)
        for key in ("request", "runtime", "plan", "completed", "answer"):
            if result[key] is not None:
                result[key] = json.loads(result[key])
        return result

    def update_task(self, task_id: str, **fields):
        allowed = {
            "state",
            "plan",
            "completed",
            "answer",
            "turns",
            "experiments",
            "expert_calls",
            "elapsed",
            "stop",
        }
        if not set(fields) <= allowed:
            raise ValueError("Unknown task field")
        fields = {
            k: canonical(v) if k in {"plan", "completed", "answer"} and v is not None else v
            for k, v in fields.items()
        }
        assignments = ",".join(f"{k}=?" for k in fields)
        self.db.execute(
            f"UPDATE tasks SET {assignments},revision=revision+1 WHERE id=?", (*fields.values(), task_id)
        )
        self.db.commit()

    def freeze_research_definition(self, task_id, artifact_id, initial_sha256, request_sha256):
        with self.transaction():
            task = self.db.execute(
                "SELECT request,state,stop,experiments FROM tasks WHERE id=?", (task_id,)
            ).fetchone()
            if task is None or task["stop"] or task["state"] not in {"pending", "running"}:
                raise Refusal("research_definition_state", "The task cannot accept a new definition")
            if digest(json.loads(task["request"])) != initial_sha256:
                raise Refusal(
                    "research_definition_changed", "Initial request changed before definition commit"
                )
            previous = self.db.execute(
                "SELECT body FROM events WHERE task_id=? AND kind='research_defined' ORDER BY seq LIMIT 1",
                (task_id,),
            ).fetchone()
            if previous:
                old = json.loads(previous["body"])
                if old["request_sha256"] != request_sha256:
                    raise Refusal("research_definition_frozen", "Research definition is already frozen")
                return old["artifact_id"]
            if (
                task["experiments"]
                or self.db.execute("SELECT 1 FROM runs WHERE task_id=? LIMIT 1", (task_id,)).fetchone()
            ):
                raise Refusal(
                    "research_definition_after_score", "Definitions cannot change after numerical work starts"
                )
            self.db.execute(
                "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                (
                    task_id,
                    "research_defined",
                    canonical(
                        {
                            "artifact_id": artifact_id,
                            "initial_request_sha256": initial_sha256,
                            "request_sha256": request_sha256,
                        }
                    ),
                    time.time(),
                ),
            )
        return artifact_id

    def finish_task(self, task_id: str, answer: dict, completed: list[str]):
        with self.transaction():
            row = self.db.execute("SELECT state,stop FROM tasks WHERE id=?", (task_id,)).fetchone()
            if row is None:
                raise Refusal("unknown_task", task_id)
            if row["stop"]:
                raise Refusal("paused" if row["stop"] == 2 else "cancelled", "Stop precedes terminal commit")
            if row["state"] != "running":
                raise Refusal("task_terminal", row["state"])
            self.db.execute(
                "UPDATE tasks SET state='completed',answer=?,completed=?,revision=revision+1 WHERE id=?",
                (canonical(answer), canonical(completed), task_id),
            )

    def claim(self, task_id: str, owner: str, seconds: float):
        now = time.time()
        with self.transaction():
            row = self.db.execute("SELECT owner,lease_until FROM tasks WHERE id=?", (task_id,)).fetchone()
            if row is None:
                raise Refusal("unknown_task", task_id)
            if row["owner"] and row["lease_until"] > now and row["owner"] != owner:
                raise Refusal("task_busy", "Another worker owns this task")
            self.db.execute(
                "UPDATE tasks SET owner=?,lease_until=? WHERE id=?", (owner, now + seconds, task_id)
            )

    def release(self, task_id: str, owner: str):
        self.db.execute("UPDATE tasks SET owner=NULL,lease_until=0 WHERE id=? AND owner=?", (task_id, owner))
        self.db.commit()

    @staticmethod
    def artifact_key(value: dict, *, kind: str, scope: str = "search", task_id: str | None = None, refs=()) -> str:
        return Store._artifact_key(digest(value), kind, scope, task_id, refs)

    @staticmethod
    def _artifact_key(sha, kind, scope, task_id, refs) -> str:
        return "art-" + digest({"sha": sha, "scope": scope, "task": task_id, "kind": kind, "refs": list(refs)})[:24]

    def put(
        self,
        value: dict,
        *,
        kind: str,
        scope: str = "search",
        task_id: str | None = None,
        refs: tuple[str, ...] | list[str] = (),
        raw_canonical: bytes | None = None,
    ) -> str:
        if scope not in {"search", "accept", "track", "shared"}:
            raise ValueError("Unknown evidence scope")
        raw = raw_canonical if raw_canonical is not None else canonical(value).encode()
        sha = hashlib.sha256(raw).hexdigest()
        key = self._artifact_key(sha, kind, scope, task_id, refs)
        path = self.root / "artifacts" / f"{key}.json"
        if not path.exists():
            tmp = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
            with tmp.open("xb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, path)
        elif hashlib.sha256(path.read_bytes()).hexdigest() != sha:
            raise Refusal("artifact_changed", key)
        self.db.execute(
            "INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?,?,?,?)",
            (key, task_id, kind, scope, sha, len(raw), canonical(refs), time.time()),
        )
        self._commit()
        return key

    def _readable(self, key: str, task_id: str | None, acceptance: bool, *, allow_track: bool = True):
        row = self.db.execute("SELECT * FROM artifacts WHERE id=?", (key,)).fetchone()
        if row is None:
            raise Refusal("unknown_artifact", key)
        if row["scope"] == "accept" and not acceptance:
            raise Refusal("sealed_evidence", "A final evaluation is not search feedback: once its study is finished, result_view reads it")
        if row["scope"] == "track" and not acceptance and not allow_track:
            raise Refusal("sealed_evidence", "Out-of-sample tracking receipts are sealed from study-mode search feedback")
        if task_id and row["task_id"] not in (None, task_id):
            raise Refusal("artifact_owner", "Use an adopted asset to share across tasks")
        return row

    def artifact_projection(
        self,
        key: str,
        *,
        namespace: str,
        version: str,
        build,
        task_id: str | None = None,
        acceptance: bool = False,
        allow_track: bool = True,
    ) -> dict:
        """Read a derived, hash-pinned projection kept beside an immutable artifact.
        Scope and task ownership are enforced before touching any cached file."""
        row = self._readable(key, task_id, acceptance, allow_track=allow_track)
        cache = self.root / "artifacts" / namespace / f"{key}.json"
        try:
            kept = json.loads(cache.read_bytes())
            if kept.get("sha256") == row["sha256"] and kept.get("version") == version and isinstance(kept.get("body"), dict):
                return kept["body"]
        except (OSError, ValueError):
            pass
        body = self.artifact(key, task_id=task_id, acceptance=acceptance, allow_track=allow_track)
        projected = build(body)
        cache.parent.mkdir(exist_ok=True)
        partial = cache.with_suffix(f".{uuid.uuid4().hex}.tmp")
        try:
            partial.write_text(
                json.dumps({"sha256": row["sha256"], "version": version, "body": projected}, ensure_ascii=False),
                encoding="utf-8",
            )
            os.replace(partial, cache)
        except OSError:
            partial.unlink(missing_ok=True)
        return projected

    def artifact_light(self, key: str, *, task_id: str | None = None, acceptance: bool = False, allow_track: bool = True) -> dict:
        """The artifact without its large per-instrument tables (HEAVY): what figures, curves and summaries read. A
        run's receipt is tens of megabytes mostly in those tables, so the rest is kept once in a light copy beside it;
        artifacts never change, and the copy names the hash of the artifact it was taken from."""
        row = self._readable(key, task_id, acceptance, allow_track=allow_track)
        light = self.root / "artifacts" / "light" / f"{key}.json"
        try:
            kept = json.loads(light.read_bytes())
            if kept.get("sha256") == row["sha256"] and kept.get("without") == list(HEAVY):
                return kept["body"]
        except (OSError, ValueError):
            pass
        body = self.artifact(key, task_id=task_id, acceptance=acceptance, allow_track=allow_track)
        if not any(name in body for name in HEAVY):
            return body
        trimmed = {name: value for name, value in body.items() if name not in HEAVY}
        light.parent.mkdir(exist_ok=True)
        partial = light.with_suffix(f".{uuid.uuid4().hex}.tmp")
        partial.write_text(json.dumps({"sha256": row["sha256"], "without": list(HEAVY), "body": trimmed}, ensure_ascii=False))
        os.replace(partial, light)
        return trimmed

    def artifact(self, key: str, *, task_id: str | None = None, acceptance: bool = False, allow_track: bool = True) -> dict:
        row = self._readable(key, task_id, acceptance, allow_track=allow_track)
        raw = (self.root / "artifacts" / f"{key}.json").read_bytes()
        if hashlib.sha256(raw).hexdigest() != row["sha256"]:
            raise Refusal("artifact_changed", key)
        return json.loads(raw)

    def chart_file(self, artifact_id: str, evidence: dict) -> tuple[Path, bytes]:
        """Locate this run's chart under this store, including receipts from before a move."""
        locator = Path(evidence.get("chart") or "")
        parts = locator.parts[-4:]
        if len(parts) != 4 or parts[0] != "jobs" or parts[3] != "equity.png":
            raise Refusal("chart_missing", artifact_id)
        _, run_id, attempt, _ = parts
        if not attempt.startswith("attempt-") or not attempt.removeprefix("attempt-").isdecimal():
            raise Refusal("chart_missing", artifact_id)
        if not locator.is_absolute() and locator.parts != parts:
            raise Refusal("chart_missing", artifact_id)
        owner = self.db.execute(
            "SELECT 1 FROM runs WHERE id=? AND artifact_id=? AND status='completed'", (run_id, artifact_id)
        ).fetchone()
        chart = self.root.joinpath(*parts).resolve()
        if not owner or not chart.is_relative_to(self.root / "jobs") or not chart.is_file():
            raise Refusal("chart_missing", artifact_id)
        raw = chart.read_bytes()
        if hashlib.sha256(raw).hexdigest() != evidence.get("chart_sha256"):
            raise Refusal("chart_changed", artifact_id)
        return chart, raw

    def artifact_meta(self, key: str) -> dict:
        row = self.db.execute("SELECT * FROM artifacts WHERE id=?", (key,)).fetchone()
        if row is None:
            raise Refusal("unknown_artifact", key)
        return dict(row)

    # Immutable append-only trial ledger for multiple-testing accounting.

    def record_trial(
        self,
        *,
        family_id: str,
        dataset: str,
        study_id: str,
        run_id: str | None,
        campaign_id: str | None,
        hypothesis_id: str | None,
        canonical_candidate_digest: str,
        canonical_expression: str | None,
        purpose: str,
        consumed_split: str,
        outcome_status: str = "running",
        sharpe_summary: float | None = None,
        return_summary: float | None = None,
        observation_count: int | None = None,
        look: str | None = None,
        error_code: str | None = None,
    ) -> str:
        """Append an immutable trial record on admission; every execution attempt gets its own entry_id."""
        now = time.time()
        entry_id = f"trial-{uuid.uuid4().hex[:24]}"
        self.db.execute(
            """
            INSERT OR IGNORE INTO trial_ledger(
              id, family_id, dataset, study_id, run_id, campaign_id, hypothesis_id,
              canonical_candidate_digest, canonical_expression, purpose, consumed_split,
              outcome_status, sharpe_summary, return_summary, observation_count,
              look, error_code, created_at, updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                entry_id,
                family_id,
                dataset,
                study_id,
                run_id,
                campaign_id,
                hypothesis_id,
                canonical_candidate_digest,
                canonical_expression,
                purpose,
                consumed_split,
                outcome_status,
                sharpe_summary,
                return_summary,
                observation_count,
                look,
                error_code,
                now,
                now,
            ),
        )
        self._commit()
        return entry_id

    def finalize_trial(
        self,
        entry_id: str,
        *,
        outcome_status: str,
        sharpe_summary: float | None = None,
        return_summary: float | None = None,
        observation_count: int | None = None,
        look: str | None = None,
        error_code: str | None = None,
    ) -> bool:
        """Monotonic terminal state transition on an existing running trial_ledger entry.

        Returns True iff the row transitioned from ``'running'``; subsequent or stale callbacks on an
        already-terminal entry are idempotent no-ops and return False without mutating any column.
        """
        now = time.time()
        cursor = self.db.execute(
            """
            UPDATE trial_ledger
            SET outcome_status=?,
                sharpe_summary=COALESCE(?, sharpe_summary),
                return_summary=COALESCE(?, return_summary),
                observation_count=COALESCE(?, observation_count),
                look=COALESCE(?, look),
                error_code=COALESCE(?, error_code),
                updated_at=?
            WHERE id=? AND outcome_status='running'
            """,
            (outcome_status, sharpe_summary, return_summary, observation_count, look, error_code, now, entry_id),
        )
        self._commit()
        return bool(cursor.rowcount > 0)

    def mark_study_abandoned_trials(self, study_id: str, *, status: str = "abandoned") -> int:
        """Finalize any still-running trial_ledger entries for a stopped/cancelled study so none are omitted."""
        now = time.time()
        cursor = self.db.execute(
            "UPDATE trial_ledger SET outcome_status=?, updated_at=? WHERE study_id=? AND outcome_status='running'",
            (status, now, study_id),
        )
        self._commit()
        return int(cursor.rowcount)

    def reap_orphaned_running(
        self,
        *,
        stale_after_seconds: float = 3600.0,
        include_unleased_stale: bool = False,
    ) -> dict[str, int]:
        """Reap orphaned `running` rows in `runs`, `trial_ledger`, and expired-lease `tasks` whose owner PID died.

        Safe to run at startup: only reaps a running run if its `jobs/<run_id>/owner.pid` names a dead PID
        or (when no PID file exists) its age exceeds `stale_after_seconds`. Never clobbers active in-flight
        live-PID jobs or unleased test tasks unless `include_unleased_stale=True`.
        """
        now = time.time()
        reaped_runs = 0
        reaped_trials = 0
        reaped_tasks = 0

        def _pid_dead(pid: int) -> bool:
            if pid <= 0:
                return True
            try:
                os.kill(pid, 0)
                return False
            except ProcessLookupError:
                return True
            except PermissionError:
                return False

        running_runs = self.db.execute("SELECT id, task_id, created FROM runs WHERE status='running'").fetchall()
        dead_run_ids: list[str] = []
        for row in running_runs:
            rid = str(row["id"])
            pid_file = self.root / "jobs" / rid / "owner.pid"
            is_dead = False
            if pid_file.is_file():
                try:
                    owner_pid = int(pid_file.read_text(encoding="utf-8").strip())
                    is_dead = _pid_dead(owner_pid)
                except (OSError, ValueError):
                    is_dead = (now - float(row["created"] or 0.0)) >= stale_after_seconds
            else:
                is_dead = (now - float(row["created"] or 0.0)) >= stale_after_seconds
            if is_dead:
                dead_run_ids.append(rid)

        with self.transaction():
            for rid in dead_run_ids:
                cur_r = self.db.execute(
                    "UPDATE runs SET status='failed', error=COALESCE(error, 'orphaned_process_reaped') WHERE id=? AND status='running'",
                    (rid,),
                )
                reaped_runs += int(cur_r.rowcount)
                cur_t = self.db.execute(
                    "UPDATE trial_ledger SET outcome_status='abandoned', error_code=COALESCE(error_code, 'orphaned_process_reaped'), updated_at=? "
                    "WHERE run_id=? AND outcome_status='running'",
                    (now, rid),
                )
                reaped_trials += int(cur_t.rowcount)
                try:
                    (self.root / "jobs" / rid / "owner.pid").unlink(missing_ok=True)
                except OSError:
                    pass

            # Also reap any trial_ledger rows stuck in 'running' whose linked run is already terminal or missing/stale.
            cur_orphan_tl = self.db.execute(
                """
                UPDATE trial_ledger
                SET outcome_status='abandoned',
                    error_code=COALESCE(error_code, 'orphaned_process_reaped'),
                    updated_at=?
                WHERE outcome_status='running'
                  AND (
                    (run_id IS NOT NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.id = trial_ledger.run_id AND r.status != 'running'))
                    OR (run_id IS NULL AND (? - created_at) >= ?)
                  )
                """,
                (now, now, stale_after_seconds),
            )
            reaped_trials += int(cur_orphan_tl.rowcount)

            # Reap expired-lease running tasks (never touching unleased tasks unless explicitly requested).
            cur_leased = self.db.execute(
                "UPDATE tasks SET state='failed' WHERE state='running' AND lease_until > 0 AND lease_until < ?",
                (now,),
            )
            reaped_tasks += int(cur_leased.rowcount)
            if include_unleased_stale:
                cur_unleased = self.db.execute(
                    "UPDATE tasks SET state='failed' WHERE state='running' AND lease_until <= 0 AND (? - created) >= ?",
                    (now, stale_after_seconds),
                )
                reaped_tasks += int(cur_unleased.rowcount)

        return {"runs": reaped_runs, "trial_ledger": reaped_trials, "tasks": reaped_tasks}


def ensure_all_tables(store: Store) -> None:
    """Single authoritative SQLite schema initializer for every engine subsystem.
    Called once from `Store.__init__` so no subsystem depends on lazy first-write DDL races;
    individual module `ensure_tables(...)` functions remain idempotent safe delegates."""
    if getattr(store, "_all_tables_ready", False):
        return
    from raqs import (
        conversation_turns,
        episodes,
        factor_library,
        improvement,
        joints,
        memory_ledger,
        outcomes,
        outputs,
        projects,
        replays,
        retrieval,
        skill_hints,
        strategy_rules,
        work_facts,
    )

    for module in (
        conversation_turns,
        episodes,
        factor_library,
        improvement,
        joints,
        memory_ledger,
        outcomes,
        outputs,
        projects,
        replays,
        strategy_rules,
        work_facts,
    ):
        module.ensure_tables(store)
    retrieval.ensure_tables(store.db)
    store._retrieval_tables_ready = True
    skill_hints.ensure_tables(store.db)
    store._all_tables_ready = True
