"""Factors (platform design §47, product design §15.9): one library of feature definitions, what each measured, where
each is used, and how each holds up.

A factor is one feature's definition: an expression compiled for Qlib, or a checked custom method with its code, and
the preprocessing a candidate applies to that feature. The platform records factors from runs, never the model: every
completed search run (factor or backtest) records each feature it measured, and a method that passes its checks records
itself with its code. Equal definitions are one factor, whatever study measured them.

An evaluation is what one factor measured on one data family over one search window at one horizon. A *full*
evaluation comes from a run whose signal was that factor alone; a *component* one from a factor measured inside a
combined signal. Repeated runs of the same factor (other holdings, other rebalancing) add their run to the evaluation
instead of making another: the factor's values, and so its IC, do not depend on the portfolio.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time

import numpy as np

from raqs.contracts import Candidate, Protocol, Refusal, digest
from raqs.expressions import FIELDS, compile_expression

log = logging.getLogger(__name__)

PAGE = 50
# Where a factor's name came from, best first: a custom method's field, a factor analysis's candidate, a backtest's
# candidate (which names a strategy), the expression itself.
NAMING = ("field", "described", "analysis", "strategy", "expression")
# A full evaluation's figures at each horizon, as the run's horizon diagnostics give them.
HORIZON_KEYS = ("ic", "rank_ic", "icir", "rank_icir", "ic_days", "label_pairs", "ic_t_statistic", "ic_p_value", "ic_adjusted_p_value", "ic_confidence_lower", "ic_confidence_upper", "inference_status", "hac_lags")
CUSTOM_REFERENCE = re.compile(r"\$([A-Za-z_][A-Za-z_0-9]*)#([0-9a-f]{64})")


def ensure_tables(store) -> None:
    store.db.executescript("""
    CREATE TABLE IF NOT EXISTS factors (
      id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT NOT NULL, named TEXT NOT NULL,
      definition TEXT NOT NULL, origin TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS factor_evaluations (
      factor TEXT NOT NULL, family TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, horizon INTEGER NOT NULL,
      kind TEXT NOT NULL, metrics TEXT NOT NULL, dataset TEXT NOT NULL, simulated INTEGER NOT NULL, studies TEXT NOT NULL,
      runs TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY (factor, family, start, end, horizon, kind));
    CREATE INDEX IF NOT EXISTS factor_evaluations_by_family ON factor_evaluations(family, factor);
    CREATE TABLE IF NOT EXISTS factor_runs (run TEXT PRIMARY KEY, factors TEXT NOT NULL, recorded REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS factor_values (
      factor TEXT NOT NULL, base TEXT NOT NULL, dataset TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY (factor, base));
    CREATE TABLE IF NOT EXISTS factor_tracking (
      factor TEXT NOT NULL, family TEXT NOT NULL, cutoff TEXT NOT NULL, dataset TEXT NOT NULL, run TEXT,
      result TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY (factor, family));
    CREATE TABLE IF NOT EXISTS factor_related (
      factor TEXT NOT NULL, family TEXT NOT NULL, basis TEXT NOT NULL, result TEXT NOT NULL, created REAL NOT NULL,
      PRIMARY KEY (factor, family));
    """)
    store.db.commit()


def factor_id(key: str) -> str:
    return "factor-" + hashlib.sha256(key.encode()).hexdigest()[:16]


def canonical_key(compiled: str, processing: list[dict]) -> str:
    return json.dumps({"expression": compiled, "processing": processing}, sort_keys=True, separators=(",", ":"))


def method_key(field: str, code_sha256: str) -> str:
    """A custom method's own factor: its field as computed by its code, unprocessed."""
    return canonical_key(f"${field}#{code_sha256}", [])


def single(candidate: Candidate) -> bool:
    """Whether a run's signal is its one feature alone, so its measurement is that factor's own (a full evaluation)."""
    return not candidate.extra_features and candidate.model == "factor" and candidate.composition.kind == "first" and not candidate.transforms and candidate.signal_units == "score"


class Factors:
    def __init__(self, app):
        self.app, self.store = app, app.store
        ensure_tables(self.store)
        self._backfilled = threading.Event()
        self._backfilling = threading.Lock()

    # Identity.

    def methods(self, dataset: str) -> dict[str, str | None]:
        """The custom fields a dataset carries, each with the digest of the method code that computed it (None for a
        method recorded before its code was hashed), found along its derivation chain."""
        found, seen, key = {}, set(), dataset
        while key and key not in seen:
            seen.add(key)
            derived = self.app.datasets.metadata(key)["source"].get("derived")
            if not derived:
                break
            found.setdefault(derived["field"], derived.get("code_sha256"))
            key = derived.get("from")
        return found

    def base(self, dataset: str) -> str:
        """The market snapshot a dataset's data comes from: itself, or the snapshot its custom fields were computed on."""
        seen = {dataset}
        while (derived := self.app.datasets.metadata(dataset)["source"].get("derived")) and derived.get("from") and derived["from"] not in seen:
            dataset = derived["from"]
            seen.add(dataset)
        return dataset

    def family(self, dataset: str) -> str:
        """The data family an evaluation belongs to: the first snapshot of the specification its market data comes from."""
        return self.app.datasets.family(self.base(dataset))[0]

    def features(self, candidate: Candidate, dataset: str) -> list[dict]:
        """The candidate's features, each as a factor definition: its compiled expression with each custom field it
        reads named by the method that computed it, and the preprocessing steps that apply to it, in order."""
        methods = self.methods(dataset)
        fields = FIELDS | set(methods)
        steps = [processor.model_dump(mode="json") for processor in candidate.processing]
        found, seen = [], set()
        for index, expression in enumerate([candidate.expression, *candidate.extra_features]):
            compiled = compile_expression(expression, fields)
            # The worker computes each distinct compiled expression once; the first occurrence is the feature.
            if compiled in seen:
                continue
            seen.add(compiled)
            named = re.sub(r"\$([A-Za-z_][A-Za-z_0-9]*)", lambda match: f"${match[1]}#{methods[match[1]]}" if methods.get(match[1]) else match[0], compiled)
            processing = [{key: value for key, value in step.items() if key != "features"} for step in steps if not step.get("features") or index in step["features"]]
            key = canonical_key(named, processing)
            custom = CUSTOM_REFERENCE.fullmatch(named)
            found.append({"index": index, "expression": expression, "compiled": compiled, "named": named, "processing": processing, "key": key, "id": factor_id(key), "kind": "method" if custom and not processing else "expression"})
        return found

    def _ensure(self, feature: dict, *, name: str | None, named: str, origin: dict) -> str:
        """The factor of a feature definition, recorded the first time it is seen. Its name is the best one seen so far:
        a factor analysis's candidate names the signal; a backtest's names a strategy built on it, so it serves only
        until a factor analysis measures it; a factor seen only inside a combined signal is named by its expression."""
        row = self.store.db.execute("SELECT id, named FROM factors WHERE key=?", (feature["key"],)).fetchone()
        if row is not None:
            rank = lambda value: NAMING.index(value) if value in NAMING else NAMING.index("strategy")  # noqa: E731
            if name and rank(named) < rank(row["named"]):
                self.store.db.execute("UPDATE factors SET name=?, named=? WHERE id=?", (name[:120], named, row["id"]))
            return row["id"]
        definition = {"expression": feature["expression"], "compiled": feature["named"], "processing": feature["processing"]}
        self.store.db.execute(
            "INSERT INTO factors(id, key, kind, name, named, definition, origin, pinned, created) VALUES(?,?,?,?,?,?,?,0,?)",
            (feature["id"], feature["key"], feature["kind"], (name or feature["expression"])[:120], named if name else "expression", json.dumps(definition), json.dumps(origin), time.time()),
        )
        return feature["id"]

    # Recording.

    def record_run(self, run_id: str, *, receipt: dict | None = None) -> list[str]:
        """Record what a completed search run measured: each of its features as a factor and, when its signal was one
        feature alone, that factor's evaluation at each horizon; otherwise each feature's evaluation inside the
        combination. Idempotent: a run is read once. A run that confirms an earlier one measured nothing new (§173)."""
        if self.store.db.execute("SELECT 1 FROM factor_runs WHERE run=?", (run_id,)).fetchone():
            return json.loads(self.store.db.execute("SELECT factors FROM factor_runs WHERE run=?", (run_id,)).fetchone()["factors"])
        row = self.store.db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        recorded: list[str] = []
        if row is not None and row["status"] == "completed" and row["split"] == "search" and row["look"] != "confirmation" and (row["purpose"] or "backtest") in ("factor", "backtest"):
            try:
                recorded = self._record(row, receipt=receipt)
            except Refusal as refusal:
                # A run whose data or receipt can no longer be read records nothing; it is not read again.
                log.warning("factor recording skipped a run", extra={"run": run_id, "code": refusal.code})
        with self.store.transaction():
            self.store.db.execute("INSERT OR IGNORE INTO factor_runs(run, factors, recorded) VALUES(?,?,?)", (run_id, json.dumps(recorded), time.time()))
        return recorded

    def _record(self, row, *, receipt: dict | None = None) -> list[str]:
        candidate = Candidate.model_validate_json(row["candidate"])
        protocol = Protocol.model_validate_json(row["protocol"])
        receipt = receipt if receipt is not None else self.store.artifact(row["artifact_id"])
        measured = receipt.get("factors") or {}
        features = self.features(candidate, row["dataset"])
        family = self.family(row["dataset"])
        simulated = self.app.datasets.metadata(self.base(row["dataset"]))["source"].get("kind") == "simulated"
        window = (protocol.search_start, protocol.search_end)
        alone = single(candidate)
        origin = {"study": row["task_id"], "run": row["id"], "at": row["created"]}
        ids = []
        with self.store.transaction():
            for feature in features:
                # The words its author gave the input name it best; a single input's candidate names it next.
                described = candidate.describes[feature["index"]] if feature["index"] < len(candidate.describes) else None
                name, named = (described, "described") if described else (candidate.name if alone else None, "analysis" if (row["purpose"] or "backtest") == "factor" else "strategy")
                ids.append(self._ensure(feature, name=name, named=named, origin=origin))
            if alone and features:
                for horizon in measured.get("horizon_summary", []):
                    metrics = {key: horizon.get(key) for key in HORIZON_KEYS}
                    if horizon["horizon"] == protocol.horizon:
                        metrics.update(self._profile(measured))
                    self._evaluate(ids[0], family, window, int(horizon["horizon"]), "full", metrics, row, simulated)
            else:
                by_name = {item["feature"]: item for item in measured.get("feature_summary", [])}
                for feature, factor in zip(features, ids):
                    summary = by_name.get(feature["compiled"])
                    if summary:
                        self._evaluate(factor, family, window, protocol.horizon, "component", {key: summary.get(key) for key in ("ic", "rank_ic", "icir", "rank_icir", "ic_days", "label_pairs")}, row, simulated)
        return ids

    @staticmethod
    def _profile(measured: dict) -> dict:
        """What a single-factor run adds at its own horizon: the top-minus-bottom group spread before costs, how stable
        the ranking is, how much the top group changes, and how much of the universe the factor covers."""
        def mean(values):
            values = [value for value in values if value is not None and np.isfinite(value)]
            return float(np.mean(values)) if values else None

        daily = measured.get("daily", [])
        return {
            # The daily IC series the factor page draws: compact, so a page never reads the run's receipt.
            "series": [[row["date"], row.get("ic"), row.get("rank_ic")] for row in daily],
            "group_spread": mean(row.get("high_minus_low_label_return") for row in measured.get("group_daily", [])),
            "rank_autocorrelation": mean(row.get("rank_autocorrelation") for row in measured.get("signal_stability", [])),
            "top_group_turnover": mean(row.get("top_group_membership_turnover") for row in measured.get("signal_stability", [])),
            "coverage": mean(row["finite_signal"] / row["eligible"] for row in daily if row.get("eligible")),
        }

    def _evaluate(self, factor: str, family: str, window: tuple[str, str], horizon: int, kind: str, metrics: dict, row, simulated: bool) -> None:
        existing = self.store.db.execute("SELECT studies, runs FROM factor_evaluations WHERE factor=? AND family=? AND start=? AND end=? AND horizon=? AND kind=?", (factor, family, *window, horizon, kind)).fetchone()
        if existing is None:
            self.store.db.execute(
                "INSERT INTO factor_evaluations(factor, family, start, end, horizon, kind, metrics, dataset, simulated, studies, runs, created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (factor, family, *window, horizon, kind, json.dumps(metrics), row["dataset"], int(simulated), json.dumps([row["task_id"]]), json.dumps([row["id"]]), row["created"]),
            )
            return
        studies, runs = json.loads(existing["studies"]), json.loads(existing["runs"])
        self.store.db.execute(
            "UPDATE factor_evaluations SET studies=?, runs=? WHERE factor=? AND family=? AND start=? AND end=? AND horizon=? AND kind=?",
            (json.dumps(studies + [row["task_id"]] if row["task_id"] not in studies else studies), json.dumps(runs + [row["id"]] if row["id"] not in runs else runs), factor, family, *window, horizon, kind),
        )

    def record_method(self, result: dict, code: str, description: str) -> str:
        """A custom method that passed its checks, as its own factor: its code, checks and description are kept, so its
        values can be computed again when its base data is updated; the derived dataset is its values on that base."""
        key = method_key(result["field"], result["code_sha256"])
        identity = factor_id(key)
        definition = {"field": result["field"], "code": code, "code_sha256": result["code_sha256"], "description": description, "checks": result["checks"], "compiled": f"${result['field']}#{result['code_sha256']}", "processing": []}
        with self.store.transaction():
            row = self.store.db.execute("SELECT definition FROM factors WHERE id=?", (identity,)).fetchone()
            if row is None:
                self.store.db.execute(
                    "INSERT INTO factors(id, key, kind, name, named, definition, origin, pinned, created) VALUES(?,?,?,?,?,?,?,0,?)",
                    (identity, key, "method", result["field"], "field", json.dumps(definition), json.dumps({"dataset": result["dataset"], "base": result["derived_from"]}), time.time()),
                )
            elif not json.loads(row["definition"]).get("code"):
                # Recorded by the backfill before its code was kept: the same code computed again restores it.
                self.store.db.execute("UPDATE factors SET definition=?, kind='method', named='field', name=? WHERE id=?", (json.dumps(definition), result["field"], identity))
            self.store.db.execute("INSERT OR REPLACE INTO factor_values(factor, base, dataset, created) VALUES(?,?,?,?)", (identity, result["derived_from"], result["dataset"], time.time()))
        return identity

    def backfill(self) -> int:
        """Every run and custom factor recorded before the library existed: each search run once, and each derived
        dataset's method (without its code, which was not kept before 2026-10-23)."""
        with self._backfilling:
            done = 0
            for dataset in self.app.datasets.ids():
                try:
                    derived = self.app.datasets.metadata(dataset)["source"].get("derived")
                except Refusal:
                    continue
                if not derived or not derived.get("code_sha256"):
                    continue
                key = method_key(derived["field"], derived["code_sha256"])
                with self.store.transaction():
                    if not self.store.db.execute("SELECT 1 FROM factors WHERE key=?", (key,)).fetchone():
                        definition = {"field": derived["field"], "code": None, "code_sha256": derived["code_sha256"], "description": derived.get("description"), "checks": None, "compiled": f"${derived['field']}#{derived['code_sha256']}", "processing": []}
                        self.store.db.execute(
                            "INSERT INTO factors(id, key, kind, name, named, definition, origin, pinned, created) VALUES(?,?,?,?,?,?,?,0,?)",
                            (factor_id(key), key, "method", derived["field"], "field", json.dumps(definition), json.dumps({"dataset": dataset, "base": derived.get("from")}), time.time()),
                        )
                    self.store.db.execute("INSERT OR IGNORE INTO factor_values(factor, base, dataset, created) VALUES(?,?,?,?)", (factor_id(key), derived.get("from"), dataset, time.time()))
            pending = self.store.db.execute(
                "SELECT id FROM runs WHERE status='completed' AND split='search' AND COALESCE(purpose,'backtest') IN ('factor','backtest') AND id NOT IN (SELECT run FROM factor_runs) ORDER BY created"
            ).fetchall()
            for row in pending:
                self.record_run(row["id"])
                done += 1
            self._backfilled.set()
            return done

    def ready(self) -> None:
        """Reading waits for the backfill once, so a library opened right after an upgrade is not shown half empty."""
        if not self._backfilled.is_set():
            self.backfill()

    # Reading.

    def _row(self, row, evaluations: list[dict] | None = None) -> dict:
        definition = json.loads(row["definition"])
        return {
            "id": row["id"],
            "name": row["name"],
            "kind": row["kind"],
            "definition": definition.get("expression") or f"${definition.get('field')}",
            "processing": definition.get("processing", []),
            "pinned": bool(row["pinned"]),
            "created": row["created"],
            **({"evaluations": evaluations} if evaluations is not None else {}),
        }

    @staticmethod
    def _evaluation(row) -> dict:
        return {
            "family": row["family"],
            "window": [row["start"], row["end"]],
            "horizon": row["horizon"],
            "kind": row["kind"],
            "metrics": json.loads(row["metrics"]),
            "dataset": row["dataset"],
            "simulated": bool(row["simulated"]),
            "studies": json.loads(row["studies"]),
            "runs": json.loads(row["runs"]),
        }

    def evaluations(self, factor: str, *, through: str | None = None) -> list[dict]:
        """A factor's evaluations, newest window first; `through` keeps only those a study whose search ends then may
        see (case-insensitive fail-closed PIT cutoff: W3-RQ9-P0-05)."""
        from raqs.universe import observation_exceeds_cutoff

        rows = self.store.db.execute("SELECT * FROM factor_evaluations WHERE factor=? ORDER BY end DESC, kind, horizon", (factor,)).fetchall()
        return [
            self._evaluation(row)
            for row in rows
            if through is None or not observation_exceeds_cutoff(str(row["end"]), str(through))
        ]

    @staticmethod
    def headline(evaluations: list[dict], horizon: int | None = None) -> dict | None:
        """The evaluation a reader sees first: the newest full one at its run's own horizon (the one carrying the group
        profile), else the newest full one, else the newest component one."""
        full = [item for item in evaluations if item["kind"] == "full"]
        profiled = [item for item in full if "group_spread" in item["metrics"]]
        chosen = [item for item in (profiled or full) if horizon is None or item["horizon"] == horizon] or profiled or full or evaluations
        return chosen[0] if chosen else None

    def find(self, *, query: str | None = None, dataset: str | None = None, measured: bool | None = None, pinned: bool | None = None, strategy: str | None = None, limit: int = PAGE, offset: int = 0, through: str | None = None) -> dict:
        """Factors, newest first: each with its headline evaluation, how many evaluations and strategies it has, and
        its out-of-sample position when kept. `dataset` keeps factors evaluated on its data family; `through` is a
        study's search end, beyond which nothing is shown."""
        self.ready()
        families = {self.family(dataset)} if dataset else None
        uses = self._strategy_factors() if through is None else {}
        used: dict[str, int] = {}
        for factors in uses.values():
            for factor in set(factors):
                used[factor] = used.get(factor, 0) + 1
        rows = self.store.db.execute("SELECT * FROM factors ORDER BY created DESC").fetchall()
        if strategy:
            rows = [row for row in rows if row["id"] in uses.get(strategy, [])]
        found = []
        for row in rows:
            if pinned is not None and bool(row["pinned"]) != pinned:
                continue
            evaluations = [item for item in self.evaluations(row["id"], through=through) if families is None or item["family"] in families]
            if measured is not None and bool(evaluations) != measured:
                continue
            # A study does not learn of a factor only measured after its search window.
            if (families is not None or through is not None) and not evaluations:
                continue
            item = self._row(row)
            tracked = None if through else self.store.db.execute("SELECT result FROM factor_tracking WHERE factor=? ORDER BY created DESC", (row["id"],)).fetchone()
            headline = self.headline(evaluations)
            found.append({
                **item,
                "headline": {**headline, "metrics": {key: value for key, value in headline["metrics"].items() if key != "series"}} if headline else None,
                "evaluated": len(evaluations),
                "studies": len({study for evaluation in evaluations for study in evaluation["studies"]}),
                "strategies": used.get(row["id"], 0),
                "simulated_only": bool(evaluations) and all(evaluation["simulated"] for evaluation in evaluations),
                **({"since": json.loads(tracked["result"]).get("decay")} if tracked else {}),
            })
        if query:
            # Ranked by the retrieval core (§69): its name, description and definition, best first.
            by_id = {item["id"]: item for item in found}
            order, _ = self.app.retrieval.ranked(FactorAdapter(self.store), query, set(by_id), limit=max(30, offset + limit))
            found = [by_id[key] for key in order if key in by_id]
        page = found[offset : offset + limit]
        return {"factors": page, "total": len(found), "next_offset": offset + len(page) if offset + len(page) < len(found) else None}

    def read(self, factor: str, *, through: str | None = None) -> dict:
        """One factor in full: its definition (with a method's code and checks), every evaluation with its study and run,
        its values per snapshot, where it is used, its out-of-sample record and related factors once measured."""
        self.ready()
        row = self.store.db.execute("SELECT * FROM factors WHERE id=?", (factor,)).fetchone()
        if row is None:
            raise Refusal("factor_missing", f"No factor {factor}")
        definition = json.loads(row["definition"])
        evaluations = self.evaluations(factor, through=through)
        values = [dict(item) for item in self.store.db.execute("SELECT base, dataset, created FROM factor_values WHERE factor=? ORDER BY created", (factor,))]
        body = {
            **self._row(row, evaluations),
            "origin": json.loads(row["origin"]),
            "method": {key: definition.get(key) for key in ("field", "code", "code_sha256", "description", "checks")} if row["kind"] == "method" else None,
            "headline": self.headline(evaluations),
            "values": values,
            "used_by": self.used_by(factor, through=through),
        }
        if row["kind"] == "method" and not definition.get("code"):
            body["note"] = "Computed before its code was kept; compute it again with factor.custom to track it with the data."
        if through is None:
            tracked = self.store.db.execute("SELECT * FROM factor_tracking WHERE factor=?", (factor,)).fetchall()
            body["since"] = [{"family": item["family"], "cutoff": item["cutoff"], "dataset": item["dataset"], "run": item["run"], **json.loads(item["result"])} for item in tracked]
            related = self.store.db.execute("SELECT * FROM factor_related WHERE factor=?", (factor,)).fetchall()
            body["related"] = [{"family": item["family"], **json.loads(item["result"])} for item in related]
        return body

    def pin(self, factor: str, pinned: bool) -> dict:
        with self.store.transaction():
            if not self.store.db.execute("UPDATE factors SET pinned=? WHERE id=?", (1 if pinned else 0, factor)).rowcount:
                raise Refusal("factor_missing", f"No factor {factor}")
        return {"id": factor, "pinned": pinned}

    # Use.

    def _strategy_factors(self) -> dict[str, list[str]]:
        """Each strategy's factors in its version in use, by the same identity as runs record them."""
        found = {}
        for asset in self.app.assets.list():
            if asset["kind"] != "strategy":
                continue
            try:
                basis = self.app.tracking.basis(asset["id"])
                found[asset["id"]] = [feature["id"] for feature in self.features(Candidate.model_validate(basis["candidate"]), basis["run"]["dataset"])]
            except (Refusal, ValueError):
                continue
        return found

    def used_by(self, factor: str, *, through: str | None = None) -> dict:
        """Where a factor is used: the strategies whose version in use computes it, and the studies whose runs measured
        it. A study sees only the studies, as its grants end at its search window."""
        studies = [{"id": study, "title": self.app.studies.row(study)["title"]} for study in sorted({study for evaluation in self.evaluations(factor, through=through) for study in evaluation["studies"]})]
        strategies = [] if through else [{"id": strategy, "name": self.app.assets.active(strategy)["asset"]["name"]} for strategy, factors in self._strategy_factors().items() if factor in factors]
        return {"strategies": strategies, "studies": studies}

    def of_run(self, run: str) -> list[dict]:
        """A search run's features as factors, in the order of its inputs, each with its name."""
        row = self.store.db.execute("SELECT factors FROM factor_runs WHERE run=?", (run,)).fetchone()
        ids = json.loads(row["factors"]) if row else self.record_run(run)
        names = {item["id"]: item["name"] for item in self.store.db.execute(f"SELECT id, name FROM factors WHERE id IN ({','.join('?' * len(ids))})", ids)} if ids else {}
        return [{"id": factor, "name": names.get(factor, factor)} for factor in ids]

    def of_study(self, study: str) -> set[str]:
        """The factors a study's search runs measured."""
        found: set[str] = set()
        for row in self.store.db.execute("SELECT r.id, f.factors FROM runs r JOIN factor_runs f ON f.run=r.id WHERE r.task_id=?", (study,)):
            found.update(json.loads(row["factors"]))
        return found

    # Out of sample (§47.3, after §42's strategy tracking).

    def _basis(self, factor: str, family: str) -> dict | None:
        """What a factor is followed against on a family: its newest full evaluation at its run's own horizon, that
        evaluation's own run (candidate, protocol, study) and its cutoff: that study's holdout end. The days a study
        keeps for its own final check are never read here, whether or not the check has run yet."""
        evaluations = [item for item in self.evaluations(factor) if item["family"] == family and item["kind"] == "full"]
        evaluation = self.headline(evaluations)
        if evaluation is None:
            return None
        run = self.store.db.execute(f"SELECT * FROM runs WHERE id IN ({','.join('?' * len(evaluation['runs']))}) ORDER BY created DESC", evaluation["runs"]).fetchone()
        protocol = Protocol.model_validate_json(run["protocol"])
        return {"evaluation": evaluation, "run": dict(run), "protocol": protocol, "cutoff": protocol.accept_end, "horizon": protocol.horizon}

    def _newest(self, factor: str, family: str) -> str | None:
        """The dataset a factor is measured on at the newest data: the family's newest snapshot, or, for a factor that
        reads custom fields, the dataset carrying them computed on that snapshot (None until they are)."""
        newest = self.app.datasets.latest(family)
        compiled = json.loads(self.store.db.execute("SELECT definition FROM factors WHERE id=?", (factor,)).fetchone()["definition"])["compiled"]
        methods = {factor_id(method_key(field, sha)) for field, sha in CUSTOM_REFERENCE.findall(compiled)}
        if not methods:
            return newest
        carriers = [self.store.db.execute("SELECT dataset FROM factor_values WHERE factor=? AND base=?", (method, newest)).fetchone() for method in methods]
        if not all(carriers):
            return None
        # Several methods: the dataset carrying all of them is the one derived last along one chain.
        for carrier in carriers:
            if set(self.methods(carrier["dataset"]).items()) >= set(CUSTOM_REFERENCE.findall(compiled)):
                return carrier["dataset"]
        return None

    def track(self, factor: str, *, family: str | None = None, cancelled=lambda: False) -> list[dict]:
        """Measure a factor on the days after its evaluation, on each data family it was evaluated on alone (or the one
        named): a tracking run of the evaluation's own candidate, owned by the evaluating study, from the day after the
        cutoff to the newest data's end. Kept until the data moves; the run is a look at those days (§42)."""
        from raqs.tracking import DECAY_DAYS

        families = [family] if family else sorted({item["family"] for item in self.evaluations(factor) if item["kind"] == "full"})
        kept = []
        for name in families:
            basis = self._basis(factor, name)
            if basis is None:
                continue
            dataset = self._newest(factor, name)
            if dataset is None:
                kept.append(self._keep_tracking(factor, name, basis["cutoff"], self.app.datasets.latest(name), None, {"status": "not_recomputed", "detail": "Its custom method has not been computed on the newest data yet"}))
                continue
            existing = self.store.db.execute("SELECT * FROM factor_tracking WHERE factor=? AND family=?", (factor, name)).fetchone()
            if existing and existing["cutoff"] == basis["cutoff"] and existing["dataset"] == dataset:
                kept.append({"family": name, "cutoff": existing["cutoff"], "dataset": dataset, "run": existing["run"], **json.loads(existing["result"])})
                continue
            dates = [day for day in self.app.datasets.metadata(dataset)["dates"] if day > basis["cutoff"]]
            if not dates:
                kept.append(self._keep_tracking(factor, name, basis["cutoff"], dataset, None, {"status": "no_new_days", "days": 0}))
                continue
            candidate = Candidate.model_validate_json(basis["run"]["candidate"])
            result = self.app.engine.run(basis["run"]["task_id"], dataset, basis["protocol"], candidate, split="track", purpose="factor", look="monitoring", window=(dates[0], dates[-1]), cancelled=cancelled)
            receipt = self.store.artifact(result["artifact_id"])
            inside = self.store.artifact(self.store.db.execute("SELECT artifact_id FROM runs WHERE id=?", (basis["run"]["id"],)).fetchone()["artifact_id"])
            outcome = {
                "status": "measured",
                "window": [dates[0], dates[-1]],
                "horizons": [{key: row.get(key) for key in HORIZON_KEYS} | {"horizon": row["horizon"]} for row in (receipt.get("factors") or {}).get("horizon_summary", [])],
                "decay": ic_decay([row.get("ic") for row in (inside.get("factors") or {}).get("daily", [])], [row.get("ic") for row in (receipt.get("factors") or {}).get("daily", [])], DECAY_DAYS),
                "series": [[row["date"], row.get("ic"), row.get("rank_ic")] for row in (receipt.get("factors") or {}).get("daily", [])],
            }
            kept.append(self._keep_tracking(factor, name, basis["cutoff"], dataset, result["run_id"], outcome))
        return kept

    def _keep_tracking(self, factor: str, family: str, cutoff: str, dataset: str, run: str | None, result: dict) -> dict:
        with self.store.transaction():
            self.store.db.execute("INSERT OR REPLACE INTO factor_tracking(factor, family, cutoff, dataset, run, result, created) VALUES(?,?,?,?,?,?,?)", (factor, family, cutoff, dataset, run, json.dumps(result), time.time()))
        return {"family": family, "cutoff": cutoff, "dataset": dataset, "run": run, **result}

    # A data update (§47.3).

    def _stale_method(self, factor: str) -> tuple[str, dict, str] | None:
        """A method factor whose base data has a newer snapshot than any it was computed on: the newest snapshot, its
        definition and the computation the new one follows. None for a method without kept code."""
        row = self.store.db.execute("SELECT kind, definition FROM factors WHERE id=?", (factor,)).fetchone()
        definition = json.loads(row["definition"]) if row else {}
        if not row or row["kind"] != "method" or not definition.get("code"):
            return None
        computed = self.store.db.execute("SELECT base, dataset FROM factor_values WHERE factor=? ORDER BY created", (factor,)).fetchall()
        bases = {item["base"]: item["dataset"] for item in computed if item["base"]}
        if not bases:
            return None
        family = self.app.datasets.family(self.base(next(iter(bases))))
        newest = family[-1] if family else None
        if newest is None or newest in bases or self.app.datasets.metadata(newest)["end"] <= max(self.app.datasets.metadata(base)["end"] for base in bases):
            return None
        return newest, definition, computed[-1]["dataset"]

    def recompute(self, factor: str, cancelled=lambda: False) -> dict:
        """Compute a method factor again on the newest snapshot of its base data, with its kept code, through the same
        checks; the new computation follows the previous one, so the factor's values and a strategy researched on them
        move with the data."""
        from raqs.custom import run_method

        stale = self._stale_method(factor)
        if stale is None:
            raise Refusal("factor_current", "This factor has no newer base data to be computed on, or its code was not kept")
        newest, definition, previous = stale
        result = run_method(self.app.datasets, self.store.root, newest, definition["field"], definition["code"], definition.get("description") or definition["field"], cancelled, previous=previous)
        self.record_method(result, definition["code"], definition.get("description") or definition["field"])
        return result

    def pending(self) -> dict:
        """What a data update leaves to do in the background: method factors to compute on newer base data, then the
        factors followed without being asked (used by a strategy, or pinned) whose out-of-sample record the data moved
        past."""
        self.ready()
        methods = [row["id"] for row in self.store.db.execute("SELECT id FROM factors WHERE kind='method'") if self._stale_method(row["id"])]
        track = []
        for factor in self.due():
            for family in sorted({item["family"] for item in self.evaluations(factor) if item["kind"] == "full"}):
                basis, dataset = self._basis(factor, family), self._newest(factor, family)
                kept = self.store.db.execute("SELECT cutoff, dataset FROM factor_tracking WHERE factor=? AND family=?", (factor, family)).fetchone()
                if basis and dataset and (kept is None or kept["cutoff"] != basis["cutoff"] or kept["dataset"] != dataset):
                    track.append(factor)
                    break
        return {"recompute": methods, "track": track}

    def due(self) -> list[str]:
        """Factors to follow after a data update without being asked: those a strategy uses, and pinned ones."""
        used = {factor for factors in self._strategy_factors().values() for factor in factors}
        pinned = {row["id"] for row in self.store.db.execute("SELECT id FROM factors WHERE pinned=1")}
        return sorted(used | pinned)

    # Related factors (§47.3): compared on their values, which carry no returns, so no holdout is read.

    def _values(self, run_id: str, cache: dict) -> dict[str, object]:
        """A search run's processed feature values per factor, loaded columnarly from inline or Parquet sidecar."""
        if run_id in cache:
            return cache[run_id]
        import pandas as pd

        from raqs.panel_sidecar import load_panel_frame

        row = self.store.db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        features = self.features(Candidate.model_validate_json(row["candidate"]), row["dataset"])
        factors = self.store.artifact(row["artifact_id"]).get("factors") or {}
        panel_df, panel_meta = load_panel_frame(
            factors,
            store=self.store,
            artifact_id=row["artifact_id"],
            columns=["date", "instrument"],
            include_features=True,
        )
        feat_map = panel_meta.get("features", {})
        values: dict[str, object] = {}
        for feature in features:
            col = feat_map.get(feature["compiled"])
            if col is not None and not panel_df.empty:
                sub = panel_df.loc[panel_df[col].notna(), ["date", "instrument", col]].rename(columns={col: "val"})
                values[feature["id"]] = sub
            else:
                values[feature["id"]] = pd.DataFrame(columns=["date", "instrument", "val"])
        cache[run_id] = values
        return values

    def related(self, factor: str, *, limit: int = 8, candidates: int = 40) -> list[dict]:
        """The factors most like this one on each data family it was evaluated on: the mean daily cross-sectional
        Spearman correlation of their values over the days both were measured, and the share of those days above 0.7.
        Computed from the evaluation receipts' panels and kept until either side gains an evaluation."""
        from raqs.factor_statistics import _spearman_np

        found = []
        cache: dict = {}
        for family in sorted({item["family"] for item in self.evaluations(factor)}):
            mine = [item for item in self.evaluations(factor) if item["family"] == family]
            others = self.store.db.execute("SELECT factor, start, end, runs FROM factor_evaluations WHERE family=? AND factor!=? ORDER BY kind, end DESC", (family, factor)).fetchall()
            chosen: dict[str, str] = {}
            for row in others:
                if row["factor"] not in chosen and any(row["start"] <= item["window"][1] and item["window"][0] <= row["end"] for item in mine):
                    chosen[row["factor"]] = json.loads(row["runs"])[0]
            chosen = dict(list(chosen.items())[:candidates])
            basis = json.dumps({"mine": mine[0]["runs"][0], "others": chosen}, sort_keys=True)
            kept = self.store.db.execute("SELECT * FROM factor_related WHERE factor=? AND family=?", (factor, family)).fetchone()
            if kept and kept["basis"] == basis:
                found.append({"family": family, **json.loads(kept["result"])})
                continue
            own_df = self._values(mine[0]["runs"][0], cache).get(factor)
            rows = []
            if own_df is not None and not own_df.empty:
                for other, run in chosen.items():
                    theirs_df = self._values(run, cache).get(other)
                    if theirs_df is None or theirs_df.empty:
                        continue
                    if (
                        len(own_df) == len(theirs_df)
                        and own_df["date"].to_numpy().tolist() == theirs_df["date"].to_numpy().tolist()
                        and own_df["instrument"].to_numpy().tolist() == theirs_df["instrument"].to_numpy().tolist()
                    ):
                        d_arr = own_df["date"].tolist()
                        v1 = own_df["val"].to_numpy(dtype=np.float64, copy=False)
                        v2 = theirs_df["val"].to_numpy(dtype=np.float64, copy=False)
                    else:
                        merged = own_df.merge(theirs_df, on=["date", "instrument"], suffixes=("_1", "_2"), how="inner")
                        if merged.empty:
                            continue
                        merged = merged.sort_values("date", kind="mergesort")
                        d_arr = merged["date"].tolist()
                        v1 = merged["val_1"].to_numpy(dtype=np.float64)
                        v2 = merged["val_2"].to_numpy(dtype=np.float64)
                    daily = []
                    n_m = len(d_arr)
                    idx = 0
                    while idx < n_m:
                        day = d_arr[idx]
                        end_idx = idx + 1
                        while end_idx < n_m and d_arr[end_idx] == day:
                            end_idx += 1
                        if end_idx - idx >= 5:
                            corr = _spearman_np(v1[idx:end_idx], v2[idx:end_idx])
                            if corr is not None and np.isfinite(corr):
                                daily.append(corr)
                        idx = end_idx
                    if daily:
                        name = self.store.db.execute("SELECT name FROM factors WHERE id=?", (other,)).fetchone()["name"]
                        rows.append({"factor": other, "name": name, "mean_rank_correlation": float(np.mean(daily)), "share_above_0_7": float(np.mean([abs(value) > 0.7 for value in daily])), "days": len(daily)})
            rows.sort(key=lambda item: -abs(item["mean_rank_correlation"]))
            result = {"related": rows[:limit], "compared": len(rows)}
            with self.store.transaction():
                self.store.db.execute("INSERT OR REPLACE INTO factor_related(factor, family, basis, result, created) VALUES(?,?,?,?,?)", (factor, family, basis, json.dumps(result), time.time()))
            found.append({"family": family, **result})
        return found


def ic_decay(inside: list, outside: list, minimum: int, seed: int = 0) -> dict:
    """Where a factor's mean IC on the days after its evaluation falls against what its evaluation implies: the
    in-sample daily ICs resampled in 5-day blocks over as many days, 5th to 95th percentile. No position before
    `minimum` days out of sample; not a gate."""
    from raqs.tracking import DECAY_BLOCK, DECAY_RESAMPLES

    inside_values = np.array([value for value in inside if value is not None and np.isfinite(value)])
    outside_values = np.array([value for value in outside if value is not None and np.isfinite(value)])
    if len(outside_values) < minimum:
        return {"status": "too_few_days", "days": int(len(outside_values)), "needed": minimum}
    if len(inside_values) < max(minimum, DECAY_BLOCK * 4):
        return {"status": "too_little_history", "days": int(len(outside_values)), "in_sample_days": int(len(inside_values))}
    blocks = int(np.ceil(len(outside_values) / DECAY_BLOCK))
    starts = np.random.default_rng(seed).integers(0, len(inside_values) - DECAY_BLOCK + 1, size=(DECAY_RESAMPLES, blocks))
    paths = inside_values[(starts[:, :, None] + np.arange(DECAY_BLOCK)).reshape(DECAY_RESAMPLES, -1)[:, : len(outside_values)]]
    low, high = (float(value) for value in np.percentile(paths.mean(axis=1), [5, 95]))
    observed = float(outside_values.mean())
    return {"status": "measured", "days": int(len(outside_values)), "observed_ic": observed, "range": [low, high], "position": "below" if observed < low else "above" if observed > high else "within"}


class FactorAdapter:
    """Factors for the retrieval core (§69.3), versioned by name and definition: its name, its description and its
    definition are matched."""

    kind = "factor"

    def __init__(self, store):
        self.store = store

    @staticmethod
    def _version(row) -> str:
        return digest({"name": row["name"], "definition": row["definition"]})[:16]

    def versions(self):
        return {row["id"]: self._version(row) for row in self.store.db.execute("SELECT id, name, definition FROM factors")}

    def document(self, document_id):
        from raqs.retrieval import Chunk, Document

        row = self.store.db.execute("SELECT * FROM factors WHERE id=?", (document_id,)).fetchone()
        definition = json.loads(row["definition"])
        expression = definition.get("expression") or f"${definition.get('field')}"
        chunks = (Chunk("title", row["name"], {"factor": document_id}), Chunk("summary", definition.get("description") or "", {"factor": document_id}), Chunk("text", expression, {"factor": document_id}))
        return Document("factor", document_id, self._version(row), row["name"], chunks, row["created"])
