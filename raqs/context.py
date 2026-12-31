"""Execution contexts handed to capabilities. The agent plane owns the loop; these own the facts."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from typing import Callable

from raqs.contracts import Refusal, canonical


def never() -> bool:
    return False


def is_research_study(ctx) -> bool:
    """True when `ctx` executes inside an admitted research study (Context.scope == 'study' and request.kind == 'research').

    Single source of truth preventing dead `ctx.scope == 'research'` checks (W3-RQ2-P0-03).
    """
    return getattr(ctx, "scope", None) == "study" and getattr(getattr(ctx, "request", None), "kind", None) == "research"


@dataclass
class Context:
    """A call inside one admitted study: frozen request, grants and bound asset versions."""

    task_id: str
    request: object
    store: object
    datasets: object
    assets: object
    engine: object
    registry: object
    bound_assets: list
    grants: dict = field(default_factory=dict)
    actions: object = None
    cancelled: Callable[[], bool] = never
    call_id: str = ""
    inspection_only: bool = False
    # Stable numerical item inside a batch; the outer call remains its provenance, not its counting unit.
    measurement: str = ""
    scope = "study"

    def stopped(self) -> bool:
        return self.cancelled() or (not self.inspection_only and (bool(self.store.task(self.task_id)["stop"]) or bool(getattr(self.request, "round", None) and self.actions.improvement.round_stopped(self.request.round))))

    def check_stop(self):
        if self.cancelled():
            raise Refusal("cancelled", "The calling work was stopped")
        if self.inspection_only:
            return
        if getattr(self.request, "round", None):
            self.actions.improvement.check_round(self.request.round)
        status = self.store.task(self.task_id)["stop"]
        if status:
            raise Refusal("paused" if status == 2 else "cancelled", "Study stop requested")

    def evidence(self, ref: str):
        from raqs.evidence import read

        return read(self, ref)

    def _experiment_limits(self):
        round_id = getattr(self.request, "round", None)
        if not round_id:
            return None
        row = self.store.db.execute("SELECT parent FROM improvement_rounds WHERE id=?", (round_id,)).fetchone()
        if row is None:
            raise Refusal("round_budget", "The admitted round's fixed numerical budget is unavailable")
        try:
            parent = json.loads(row["parent"] or "{}")
            budget = parent.get("budget", {})
        except (TypeError, ValueError, AttributeError) as error:
            raise Refusal("round_budget", "The round's recorded budget is unreadable") from error
        if not isinstance(budget, dict):
            raise Refusal("round_budget", "The round's recorded budget is unreadable")
        if "backtests" not in budget and "screening" not in budget:
            return None  # Historical rounds promised one total pool only.
        if any(type(budget.get(key)) is not int or budget[key] < 0 for key in ("backtests", "screening")):
            raise Refusal("round_budget", "The round's recorded category limits cannot be established")
        return {"backtest": budget["backtests"], "screening": budget["screening"]}

    def _existing_experiment(self, records, measurement):
        if measurement:
            return next((body for body in records if body.get("measurement") == measurement), None)
        if self.call_id:
            return next((body for body in records if body.get("call_id") == self.call_id and not body.get("measurement")), None)
        return None

    def _experiment_category(self, body):
        if body.get("category") in ("backtest", "screening"):
            return body["category"]
        if body.get("call_id"):
            rows = self.store.db.execute("SELECT seq, body FROM events WHERE task_id=? AND kind='tool_started' AND json_extract(body,'$.call_id')=? ORDER BY seq", (self.task_id, body["call_id"])).fetchall()
            if not any(row["seq"] < body["_reservation_seq"] for row in rows):
                return None  # A later caller cannot supply evidence for an earlier unknown admission.
            started = [json.loads(row["body"]) for row in rows]
            if len(started) > 1 and (any("arguments" not in item for item in started) or len({canonical({"tool": item.get("tool"), "arguments": item["arguments"]}) for item in started}) != 1):
                return None
            tools = {item.get("tool") for item in started}
            if tools == {"backtest.run"}:
                return "backtest"
            if tools == {"factor.analyze"}:
                return "screening"
        return None

    def _check_experiment_capacity(self, category, measurements):
        if category not in (None, "backtest", "screening"):
            raise Refusal("experiment_category", "Numerical admission needs its actual backtest or screening category")
        if len(set(measurements)) != len(measurements):
            raise Refusal("experiment_identity", "Independent numerical items need distinct measurement identities")
        records = [{**json.loads(row["body"]), "_reservation_seq": row["seq"]} for row in self.store.db.execute("SELECT seq, body FROM events WHERE task_id=? AND kind='experiment_reserved'", (self.task_id,))]
        needed = 0
        for measurement in measurements:
            earlier = self._existing_experiment(records, measurement)
            if earlier is not None:
                known_category = self._experiment_category(earlier)
                if known_category is not None and known_category != category:
                    raise Refusal("experiment_identity", "An admitted numerical item cannot change its category on recovery")
                continue
            if measurement and self.call_id and any(body.get("call_id") == self.call_id and "measurement" not in body for body in records):
                raise Refusal("experiment_reservation_legacy", "This interrupted batch has a historical call reservation without item identities. Preserve its completed evidence; do not guess which additional measurements it admitted")
            needed += 1
        if not needed:
            return 0
        used = self.store.db.execute("SELECT experiments FROM tasks WHERE id=?", (self.task_id,)).fetchone()["experiments"]
        if used + needed > self.request.budget.experiments:
            raise Refusal("experiment_budget", f"Numerical experiment budget cannot admit {needed} more measurement(s): {used} of {self.request.budget.experiments} slots are used. Keep completed evidence and finish with what was measured")
        limits = self._experiment_limits()
        if limits is not None:
            if category is None:
                raise Refusal("experiment_category", "A round with separate quotas needs each measurement's actual category")
            classified = [(body, self._experiment_category(body)) for body in records]
            known = [(body, kind) for body, kind in classified if kind in limits]
            unknown = used - len(known)
            if unknown < 0:
                raise Refusal("experiment_reservations", "Recorded numerical reservations disagree with the study counter")
            unclassified = [body for body, kind in classified if kind not in limits]
            # A legacy nonempty call could have contained several measurements but recorded only one slot.
            # Only an explicit item, an empty (never deduplicated) call or a canonical direct-tool start proves one.
            bounded = len(unclassified) == unknown and all("measurement" in body or not body.get("call_id") for body in unclassified)
            if not bounded:
                raise Refusal("round_budget_unclassified", "Historical numerical admissions do not establish remaining category capacity. Preserve their results; do not borrow an unknown allowance")
            category_used = sum(kind == category for _, kind in known)
            if category_used + unknown + needed > limits[category]:
                raise Refusal("round_experiment_budget", f"This round's fixed {category} allowance cannot admit {needed} more measurement(s): {category_used} known and {unknown} unclassified slot(s), limit {limits[category]}. Other categories cannot lend this allowance")
        return needed

    def check_experiment_capacity(self, category, measurements):
        """Preflight a complete batch; each actual admission rechecks atomically against concurrent work."""
        with self.store.transaction():
            self._check_experiment_capacity(category, measurements)

    def reserve_experiment(self, category=None):
        """Admit one measurement atomically; retain its category and stable item identity across recovery."""
        with self.store.transaction():
            if not self._check_experiment_capacity(category, [self.measurement]):
                return
            self.store.db.execute(
                "UPDATE tasks SET experiments=experiments+1,revision=revision+1 WHERE id=?", (self.task_id,)
            )
            self.store.db.execute(
                "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                (self.task_id, "experiment_reserved", canonical({"call_id": self.call_id, "measurement": self.measurement, "category": category}), time.time()),
            )


@dataclass
class WorkspaceContext:
    """A call on the user's own local workspace, outside any frozen study protocol."""

    store: object
    datasets: object
    assets: object
    registry: object
    actions: object
    origin: dict = field(default_factory=dict)
    cancelled: Callable[[], bool] = never
    # The project the calling conversation belongs to, set by the host; None outside projects.
    project: str | None = None
    # Credentials Studio sends for this call alone, by data connector (§190): never stored, logged or returned.
    secrets: dict = field(default_factory=dict, repr=False)
    scope = "workspace"
    task_id = None

    def stopped(self) -> bool:
        return self.cancelled()

    def check_stop(self):
        if self.cancelled():
            raise Refusal("cancelled", "The calling work was stopped")
