"""Study lifecycle for the agent plane: admission, briefing, idempotent calls, stop and final answer.

A study is an admitted research or learning request with a frozen protocol. The agent plane runs the model loop
and its plan; this module owns the facts that loop may change: tool calls and their results, the experiment
budget, terminal state and the evidence-checked answer.
"""

from __future__ import annotations

import json
import os
import threading
import time

from pydantic import ValidationError

from raqs.allocation import investment_target
from raqs.context import Context
from raqs.contracts import (
    LearningRequest,
    Refusal,
    TaskRequest,
    canonical,
    describe_sell_tax,
    digest,
    parse_request,
)
from raqs.slippage import describe_tiers

RESULT_LIMIT = 100_000
# An image a capability returns (chart.inspect) reaches the model as an image, not as text, so it is bounded on its own.
IMAGE_LIMIT = 2_000_000
INTERRUPTIONS = {"cancelled", "paused"}
TERMINAL = {"completed", "cancelled", "failed", "budget_exhausted"}


# A report's account analysis and attribution for one run: deterministic in the run's receipt, its data and the engine
# code, and seconds to compute, so each is computed once per process (an engine code change gives a new key).
_PERFORMANCE: dict[tuple, dict | None] = {}
_PERFORMANCE_LOCK = threading.Lock()
_PERFORMANCE_KEPT = 128


def _computed(store, kind: str, artifact_id: str, compute):
    """What the report computes from one run's whole receipt (its performance, a factor run's diagnostics), once per
    artifact and engine version: receipts never change, and reading a whole one costs a quarter of a second."""
    from raqs.provenance import source_version

    key = (str(store.root), kind, artifact_id, source_version())
    with _PERFORMANCE_LOCK:
        if key in _PERFORMANCE:
            return _PERFORMANCE[key]
    value = compute()
    with _PERFORMANCE_LOCK:
        _PERFORMANCE[key] = value
        while len(_PERFORMANCE) > _PERFORMANCE_KEPT:
            _PERFORMANCE.pop(next(iter(_PERFORMANCE)))
    return value


# A replay is a finished research study run again under its own request, for learning's acceptance of a candidate that
# changes how such a study is worked (platform design §43). It counts as no trial anywhere, never reads the holdout,
# keeps no output and is listed nowhere: it is read back by its id alone. The engine marks it in the study's runtime.
NOT_REPLAY = "json_extract(runtime,'$.replay_of') IS NULL"


def result_size(result) -> int:
    """A tool result's size as text the model reads. An image travels as an image (B07a, §223: a two-year backtest's
    chart, 85 KB as PNG, counted as 114 KB of text and was refused every time), so it is held to its own limit."""
    image = result.get("image") if isinstance(result, dict) else None
    if isinstance(image, dict) and isinstance(image.get("data"), str):
        if len(image["data"]) > IMAGE_LIMIT:
            raise Refusal("tool_result_size", "The image is too large to read")
        result = {**result, "image": {**image, "data": ""}}
    return len(canonical(result))


def family_trial_ledger(
    store,
    datasets,
    dataset_id: str | None = None,
    *,
    exposure_family_id: str | None = None,
    split: str = "search",
    before: float | None = None,
) -> dict:
    """Authoritative untruncated trial ledger across a data-exposure family (`Datasets.exposure`), shared by
    `Studies.trial_ledger` and `cohorts.compare`. Fails closed (`Refusal('corrupt_run_record')`) on corrupt legacy runs."""
    family_id = exposure_family_id
    if family_id is None and dataset_id is not None:
        family_id = datasets.exposure_family_id(dataset_id)
    if family_id is None:
        return {
            "family_id": None,
            "source": "trial_ledger",
            "total_raw": 0,
            "unique_candidates": 0,
            "by_status": {"completed": 0, "below_threshold": 0, "failed": 0, "cancelled": 0, "abandoned": 0, "running": 0},
            "completed_sharpes": [],
            "entries_count": 0,
            "excluded_non_selection": 0,
        }
    cutoff = float("inf") if before is None else float(before)
    rows = store.db.execute(
        """
        SELECT tl.*, t.state AS task_state
        FROM trial_ledger tl
        LEFT JOIN tasks t ON t.id = tl.study_id
        WHERE tl.family_id = ? AND tl.consumed_split = ? AND tl.created_at <= ?
          AND (t.id IS NULL OR json_extract(t.runtime, '$.replay_of') IS NULL)
        ORDER BY tl.created_at
        """,
        (family_id, split, cutoff),
    ).fetchall()
    by_status = {"completed": 0, "below_threshold": 0, "failed": 0, "cancelled": 0, "abandoned": 0, "running": 0}
    unique_digests: set[str] = set()
    seen_runs: set[str] = set()
    seen_completed_runs: set[str] = set()
    sharpes: list[float] = []
    excluded_non_selection = 0

    for row in rows:
        if row["run_id"]:
            seen_runs.add(row["run_id"])
        if row["purpose"] == "group" or row["look"] in {"monitoring", "confirmation"}:
            excluded_non_selection += 1
            continue
        status = str(row["outcome_status"])
        if status == "running" and row["task_state"] in TERMINAL:
            status = "cancelled" if row["task_state"] == "cancelled" else "abandoned"
        if status not in by_status:
            status = "failed"
        by_status[status] += 1
        if row["run_id"] and status in {"completed", "below_threshold"}:
            seen_completed_runs.add(row["run_id"])
        if row["canonical_candidate_digest"]:
            unique_digests.add(str(row["canonical_candidate_digest"]))
        if row["sharpe_summary"] is not None:
            val = float(row["sharpe_summary"])
            if val == val and abs(val) < 1e12:
                sharpes.append(val)

    exposed = datasets.exposure(dataset_id or family_id) if (dataset_id or family_id) else []
    if exposed:
        placeholders = ",".join("?" * len(exposed))
        legacy_rows = store.db.execute(
            f"""
            SELECT r.id, r.task_id, r.candidate, r.protocol, r.purpose, r.status, r.look, r.artifact_id, t.state AS task_state
            FROM runs r
            LEFT JOIN tasks t ON t.id = r.task_id
            WHERE r.dataset IN ({placeholders}) AND r.split = ? AND r.created <= ?
              AND (t.id IS NULL OR json_extract(t.runtime, '$.replay_of') IS NULL)
            ORDER BY r.created
            """,
            (*exposed, split, cutoff),
        ).fetchall()
        from raqs.backtest import _result_per_session_sharpe
        from raqs.contracts import Protocol
        from raqs.strategies import canonical_candidate_digest

        for r in legacy_rows:
            if r["id"] in seen_runs and not (r["status"] == "completed" and r["id"] not in seen_completed_runs):
                continue
            seen_runs.add(r["id"])
            if r["status"] == "completed":
                seen_completed_runs.add(r["id"])
            if r["purpose"] == "group" or r["look"] in {"monitoring", "confirmation"}:
                excluded_non_selection += 1
                continue
            if r["status"] == "completed":
                lstatus = "completed"
            elif r["status"] == "running" and r["task_state"] in TERMINAL:
                lstatus = "cancelled" if r["task_state"] == "cancelled" else "abandoned"
            elif r["status"] == "running":
                lstatus = "running"
            else:
                lstatus = "failed"
            by_status[lstatus] += 1
            try:
                unique_digests.add(canonical_candidate_digest(json.loads(r["candidate"])))
            except Exception as exc:
                raise Refusal("corrupt_run_record", f"Corrupt candidate JSON in run {r['id']}: {exc}") from exc
            if r["status"] == "completed" and r["artifact_id"]:
                try:
                    receipt = store.artifact_light(r["artifact_id"], task_id=r["task_id"])
                    proto = Protocol.model_validate(json.loads(r["protocol"]))
                    sr = _result_per_session_sharpe(receipt, proto)
                    if sr is not None:
                        sharpes.append(sr)
                except Exception as exc:
                    raise Refusal("corrupt_run_record", f"Corrupt completed run artifact/protocol for run {r['id']}: {exc}") from exc

    total_raw = sum(by_status.values())
    return {
        "family_id": family_id,
        "source": "trial_ledger",
        "total_raw": total_raw,
        "unique_candidates": len(unique_digests),
        "by_status": by_status,
        "completed_sharpes": sharpes,
        "entries_count": total_raw + excluded_non_selection,
        "excluded_non_selection": excluded_non_selection,
    }


def replay_of(task: dict) -> str | None:
    """The study a replay runs again, or None for any other study."""
    return (task.get("runtime") or {}).get("replay_of")


ROUND_STUDY = (
    "This study is one round of automatic research on an adopted strategy. Run the starting point first, then the "
    "variants the objective names, as backtests on the search period (screen new signals with factor diagnostics "
    "first when the objective asks for it), and report each configuration's figures plainly. The platform scores every "
    "configuration measured here against the version in use across blocks of the search period once the study ends, "
    "and looks at the test once when the campaign finishes: you do not need the campaign's records or block "
    "comparisons, so do not compute or wait for them and do not ask for input. Leave candidate_run out when finishing; "
    "rounds never use the sealed acceptance check."
)


def effective_measurement(request) -> str | None:
    """What a study measures of its starting rule, written so that two that charge and trade it the same on every day of their
    windows read alike: a date-based A-share duty whose rate does not change over the windows is that flat rate (C1 on
    r44 and r50: a "rerun at a flat 5 bps duty" over windows after 2023-08-28 measured exactly what had run). None for a
    study that searches, whose result depends on its search."""
    from raqs.candidates import active_definition
    from raqs.contracts import A_SHARE_STAMP_DUTY

    # A request with choices still open is measured as its study defines them, so it reads like nothing yet.
    if not isinstance(request, TaskRequest) or request.initial_candidate is None or request.auto_fields or request.metric == "auto":
        return None
    protocol = request.protocol.model_dump(mode="json")
    if protocol.get("sell_tax") == "a_share":
        start, end = protocol["search_start"], protocol["accept_end"]
        # The rates in force on some day of the windows: each period runs until the next one begins.
        periods = list(A_SHARE_STAMP_DUTY)
        rates = {bps for index, (begins, bps) in enumerate(periods) if begins <= end and (index + 1 == len(periods) or periods[index + 1][0] > start)}
        if len(rates) == 1:
            protocol.update(sell_tax="flat", sell_tax_bps=float(rates.pop()))
    body = request.model_dump(mode="json")
    return canonical({
        "dataset": request.dataset,
        "protocol": protocol,
        "candidate": active_definition(request.initial_candidate, request.protocol),
        **{key: body.get(key) for key in ("metric", "direction", "objective_function", "research_mode")},
    })


def followed_note(followed: list[dict]) -> str | None:
    """A sentence for the strategy records followed on a test's days: named beside the result, not counted as a look
    that makes it reused (platform design §51)."""
    if not followed:
        return None
    strategies = len({use["study_id"] for use in followed})
    whose = "an adopted strategy's record" if strategies == 1 else f"the records of {strategies} adopted strategies"
    return f"These days were also followed as {whose}. Nothing was chosen from that record, so it does not make this test a reused one; say so beside the result."


class Studies:
    def __init__(self, app):
        self.app = app
        self.store = app.store

    def create(self, request: dict, runtime: dict, study_id: str | None = None, title: str | None = None, conversation: str | None = None) -> dict:
        """Admit once. A repeated identity with the same request returns the same study. `title` is the question in
        the user's own words, what reports and lists show; the request's objective is the agent's working brief.
        `conversation` is where it was started, for the report to lead back to; it is not part of its identity."""
        parsed = parse_request(request)
        key = self.app.create(parsed, runtime=runtime, task_id=study_id)
        events = self.store.events(key)
        if title and title.strip() and not any(e["kind"] == "titled" for e in events):
            self.store.event(key, "titled", {"title": title.strip()[:120]})
        if conversation and not any(e["kind"] == "started_in" for e in events):
            self.store.event(key, "started_in", {"conversation": conversation})
        return self.describe(key)

    def replay(self, study_id: str, runtime: dict, replay_id: str | None = None) -> dict:
        """Run a finished research study again under its own request (`replay_of`). A campaign round runs outside its
        campaign: what a replay measures settles nothing. A repeated identity returns the same replay. It is begun with the
        runtime it returns, which names the study it replays."""
        task = self.store.task(study_id)
        if task["request"].get("kind", "research") != "research" or task["state"] not in ("completed", "failed", "budget_exhausted", "cancelled") or replay_of(task):
            raise Refusal("replay_source", "A replay runs a finished research study again, and is not replayed itself")
        request = {key: value for key, value in task["request"].items() if key != "round"}
        marked = {**runtime, "replay_of": study_id}
        return {**self.describe(self.app.create(parse_request(request), runtime=marked, task_id=replay_id)), "runtime": marked}

    def describe(self, study_id: str) -> dict:
        task = self.store.task(study_id)
        events = self.store.events(study_id, kinds=("titled", "started_in"))
        titled = [e["body"]["title"] for e in events if e["kind"] == "titled"]
        # The latest record says where it was started: a later one corrects an earlier one, never rewriting it.
        started = next((e["body"]["conversation"] for e in reversed(events) if e["kind"] == "started_in"), None)
        report = (task["answer"] or {}).get("report") or {}
        return {
            "study_id": study_id,
            "conversation": started,
            "kind": task["request"].get("kind", "research"),
            "title": (titled[-1] if titled else None) or report.get("title"),
            "objective": task["request"]["objective"],
            "state": task["state"],
            "experiments": task["experiments"],
            "answer": task["answer"],
            "created": task["created"],
            "projects": self.app.projects.of("study", study_id),
        }

    def row(self, study_id: str) -> dict:
        """One study as a list shows it: what it asked, where it stands and its conclusion in a line; study.inspect
        reads the rest."""
        described = self.describe(study_id)
        answer = described["answer"] or {}
        verdict = (answer.get("report") or {}).get("verdict") or answer.get("summary")
        # Whether its results are about the market at all: simulated data shows the workflow, never market evidence.
        try:
            dataset = (self.store.task(study_id)["request"] or {}).get("dataset")
            simulated = bool(dataset) and self.app.datasets.metadata(dataset)["source"].get("kind") == "simulated"
        except Refusal:
            simulated = False
        return {
            "study_id": study_id,
            "kind": described["kind"],
            "title": described["title"] or described["objective"][:120],
            "objective": described["objective"][:300],
            "state": described["state"],
            "experiments": described["experiments"],
            "created": described["created"],
            "verdict": verdict[:300] if verdict else None,
            "projects": described["projects"],
            "simulated": simulated,
        }

    def started(self, study_id: str, conversation: str) -> dict:
        """Correct where a study was started (the user's conversation, where a nested unit's own was recorded, or one
        never recorded): appended as a later record, and nothing when it already says so."""
        if self.describe(study_id)["conversation"] != conversation:
            self.store.event(study_id, "started_in", {"conversation": conversation})
        return self.describe(study_id)

    def execution_record(self, study_id: str) -> dict:
        """Expose original search-call outcomes and recorded engine intervals without disclosing tool result bodies
        or acceptance evidence. Missing timing stays unknown, including old imports without a start receipt."""
        task = self.store.task(study_id)
        runs = {row["id"] for row in self.store.db.execute("SELECT id FROM runs WHERE task_id=? AND split='search'", (study_id,))}
        calls, attempts, pending = {}, [], {}
        reserved = set()
        for event in self.store.events(study_id):
            body, kind, at = event["body"], event["kind"], event["created"]
            call_id, run_id = body.get("call_id"), body.get("run_id")
            if kind == "experiment_reserved":
                reserved.add(call_id)
            if kind == "tool_started" and call_id:
                calls[call_id] = {"call_id": call_id, "tool": body["tool"], "started_at": at, "outcome": "running"}
            elif kind in {"tool_result", "tool_error", "tool_interrupted"} and call_id:
                call = calls.setdefault(call_id, {"call_id": call_id, "tool": body["tool"], "started_at": None})
                call.update(finished_at=at, outcome=kind.removeprefix("tool_"))
                if kind != "tool_result":
                    call.update(code=body.get("code"), detail=body.get("detail"))
                else:
                    result = body.get("result") or {}
                    if isinstance(result, dict):
                        for field in ("run_id", "artifact_id", "cached"):
                            if field in result:
                                call[field] = result[field]
            if run_id not in runs:
                continue
            if kind == "experiment_started":
                attempt = {"run_id": run_id, "started_at": at, "finished_at": None, "status": "running", "interval_seconds": None}
                attempts.append(attempt)
                pending[run_id] = attempt
            elif kind in {"experiment_completed", "experiment_failed"}:
                attempt = pending.pop(run_id, None)
                if attempt is None:
                    attempt = {"run_id": run_id, "started_at": None, "interval_seconds": None}
                    attempts.append(attempt)
                attempt.update(finished_at=at, status=kind.removeprefix("experiment_"))
                if attempt["started_at"] is not None and at >= attempt["started_at"]:
                    attempt["interval_seconds"] = at - attempt["started_at"]
        for call in calls.values():
            call["consumed_slot"] = call["call_id"] in reserved
        unrecorded = sorted(runs - {attempt["run_id"] for attempt in attempts})
        complete = not unrecorded and all(attempt["interval_seconds"] is not None for attempt in attempts)
        return {"consumed_slots": task["experiments"], "calls": list(calls.values()), "attempts": attempts, "unrecorded_runs": unrecorded, "timing_complete": complete, "recorded_interval_seconds": sum(attempt["interval_seconds"] for attempt in attempts) if complete else None, "timing_basis": "Recorded engine start-to-finish wall-clock intervals, including receipt persistence; excludes model thinking and other tools. Not CPU time or evidence that an aggregate deadline was enforced."}

    def on_strategy(self, strategy_id: str) -> list[str]:
        """The research studies that worked on a strategy, oldest first: each was admitted with one of its versions,
        whether it improved it from a conversation or ran a round of its improvement loop."""
        rows = self.store.db.execute(
            f"SELECT id FROM tasks WHERE request LIKE ? AND COALESCE(json_extract(request,'$.kind'),'research')='research' AND {NOT_REPLAY} ORDER BY created",
            (f'%"{strategy_id}@%',),
        )
        return [row["id"] for row in rows if any(item["id"] == strategy_id for item in self.bound(row["id"], "strategy"))]

    def brief(self, study_id: str) -> dict:
        """What the agent running this study needs before its first call; stable until the definition freezes."""
        from raqs.assets import model_projection
        from raqs.candidates import request_view
        from raqs.research import definition_event, effective_request

        task = self.store.task(study_id)
        admission = self._admission(study_id)
        request = effective_request(self.store, study_id)
        original = parse_request(task["request"])
        view = request_view(request)
        baseline_ref = None
        if getattr(request, "initial_candidate", None) is not None:
            # The exact definition, referencable instead of retyped, so the baseline replays exactly.
            baseline_ref = self.store.put(
                {"candidate": request.initial_candidate.model_dump(mode="json")},
                kind="candidate_definition",
                task_id=study_id,
            )
        defined = definition_event(self.store, study_id)
        assets = [
            {
                "id": a["id"],
                "version": a["version"],
                **a["asset"],
                **{
                    key: a[key]
                    for key in (
                        "representation",
                        "content_ref",
                        "candidate_ref",
                        "available_sections",
                        "reading",
                    )
                    if key in a
                },
            }
            for a in (
                model_projection(self.store, study_id, item, admission.get("evidence_scope", "search"))
                for item in admission["bound_assets"]
            )
        ]
        if isinstance(request, LearningRequest) and len(canonical(assets)) > 10000:
            used_chars = 0
            bounded_assets = []
            for item in assets:
                size = len(canonical(item))
                if used_chars + size <= 10000:
                    used_chars += size
                    bounded_assets.append(item)
                else:
                    bounded_assets.append(
                        {
                            key: item[key]
                            for key in ("id", "version", "kind", "name", "scope", "content_ref", "candidate_ref")
                            if key in item
                        }
                        | {"representation": "directory_handle", "read_with": "assets_read"}
                    )
            assets = bounded_assets
        dataset, full_meta = None, None
        if isinstance(request, TaskRequest):
            from raqs.evidence import sanitize_dataset_metadata_for_cutoff

            if getattr(request.protocol, "search_end", None):
                full_meta, _, _ = sanitize_dataset_metadata_for_cutoff(
                    self.app.datasets,
                    request.dataset,
                    request.protocol.search_end,
                    region=getattr(request.protocol, "region", None),
                    require_nonempty=False,
                )
            else:
                full_meta = self.app.datasets.metadata(request.dataset)
            dataset = {
                key: full_meta[key]
                for key in ("id", "source", "instruments", "start", "end", "columns", "quality")
            }
        from raqs.research import measurement

        return {
            **self.describe(study_id),
            "request": view,
            "measurement": measurement(request, full_meta) if isinstance(request, TaskRequest) else None,
            "baseline_candidate_ref": baseline_ref,
            "preparation": {
                "required": bool(getattr(request, "auto_fields", ())),
                "allowed_auto_fields": list(getattr(original, "auto_fields", ())),
                "definition_ref": defined["artifact_id"] if defined else None,
            },
            "dataset": dataset,
            "bound_assets": assets,
            "asset_role": "editable_sources" if isinstance(request, LearningRequest) else "execution_assets",
            "experiences": admission.get("experiences", []),
            # A round of automatic research measures; the campaign judges. Its agent never waits for the campaign's
            # records, which the platform keeps and scores itself.
            **({"round": ROUND_STUDY} if isinstance(request, TaskRequest) and request.round else {}),
            **({"revises": {"study_id": request.revises, "title": self.describe(request.revises)["title"], "verdict": ((self.store.task(request.revises)["answer"] or {}).get("report") or {}).get("verdict"), "prior_experiments": self.prior_experiments(study_id)}} if isinstance(request, TaskRequest) and request.revises else {}),
            # Drafts this learning study revises: each as proposed, why, and its reviews.
            "revising": [self.app.assets.revision_brief(proposal_id) for proposal_id in request.revises] if isinstance(request, LearningRequest) else [],
            # Candidates the user declined for these assets: what not to propose again unless it answers their reason.
            "declined": [self.app.assets.declined_brief(proposal_id) for proposal_id in request.declined] if isinstance(request, LearningRequest) else [],
            # Work that went well with the same assets: what the candidates must not break.
            "protect": list(request.protect_refs) if isinstance(request, LearningRequest) else [],
            # What became of earlier learned changes of these kinds: which changes worked for which problems.
            "past_outcomes": self.app.outcomes.relevant({a["kind"] for a in assets} | {"skill", "playbook", "memory_entry", "organization"}) if isinstance(request, LearningRequest) else [],
            # One agent's entries that proved effective: a fact another member was missing may be one of them (§40.7).
            "entries_elsewhere": self._entries_elsewhere({a["id"] for a in assets}) if isinstance(request, LearningRequest) else [],
            "resources": admission.get("resource_bindings", []),
            "budget": {
                "experiments": request.budget.experiments,
                "experiments_used": task["experiments"],
            },
            "tools": [tool["name"] for tool in self.app.registry.catalog(request.kind)],
        }

    def _entries_elsewhere(self, bound: set[str], limit: int = 10) -> list[dict]:
        """Adopted entries one agent reads whose reflection said effective, other than those bound to the study."""
        found = []
        for outcome in self.app.outcomes.relevant({"memory_entry"}, limit=50):
            if outcome["verdict"] != "effective" or outcome["asset_id"] in bound or any(item["id"] == outcome["asset_id"] for item in found):
                continue
            try:
                content = self.app.assets.active(outcome["asset_id"])["asset"]["content"]
            except Refusal:
                continue
            if content["reader"]["scope"] == "agent":
                found.append({"id": outcome["asset_id"], "owner": content["reader"]["owner"], "text": content["text"][:300]})
            if len(found) >= limit:
                break
        return found

    def begin(self, study_id: str, runtime: dict) -> dict:
        """Start or resume work under the runtime identity the study was admitted with."""
        with self.store.transaction():
            task = self.store.task(study_id)
            if task["state"] in TERMINAL:
                raise Refusal("task_terminal", f"Study is {task['state']}; create a new study")
            if digest(task["runtime"]) != digest(runtime):
                raise Refusal("runtime_changed", "Resume with the runtime identity admitted to this study")
            self._check_grants(study_id)
            if task["state"] != "running":
                self.store.update_task(study_id, state="running", stop=0)
                self.store.event(study_id, "work_started", {"previous_state": task["state"]})
        return self.describe(study_id)

    def context(self, study_id: str, *, call_id: str = "", cancelled=None) -> Context:
        from raqs.research import effective_request

        admission = self._admission(study_id)
        context = Context(
            study_id,
            effective_request(self.store, study_id),
            self.store,
            self.app.datasets,
            self.app.assets,
            self.app.engine,
            self.app.registry,
            admission["bound_assets"],
            admission,
            self.app,
        )
        context.call_id = call_id
        if cancelled is not None:
            context.cancelled = cancelled
        return context

    def call(self, study_id: str, name: str, arguments: dict, call_id: str, origin: dict, cancelled=None):
        """Execute one capability call. A repeated call id returns the recorded outcome instead of re-running."""
        recorded = self._recorded(study_id, call_id)
        if recorded is not None:
            return recorded
        task = self.store.task(study_id)
        inspection = task["state"] in TERMINAL and self.app.registry.resolve(name, task["request"].get("kind", "research")).inspection
        if task["state"] != "running" and not inspection:
            raise Refusal("study_not_running", f"Study is {task['state']}")
        self._check_grants(study_id)
        context = self.context(study_id, call_id=call_id, cancelled=cancelled)
        context.inspection_only = inspection
        # An interrupted call may execute again, but it must still be that same operation. Bind and inspect the
        # original inputs in one transaction so concurrent first callers cannot share a reservation with other inputs.
        with self.store.transaction():
            recorded = self._recorded(study_id, call_id)
            if recorded is not None:
                return recorded
            starts = [json.loads(row["body"]) for row in self.store.db.execute("SELECT body FROM events WHERE task_id=? AND kind='tool_started' AND json_extract(body,'$.call_id')=? ORDER BY seq", (study_id, call_id))]
            for started in starts:
                if "arguments" not in started:
                    raise Refusal("call_identity_unavailable", "This interrupted call has no recoverable original arguments; preserve its evidence instead of guessing new inputs")
                if started.get("tool") != name or canonical(started["arguments"]) != canonical(arguments):
                    raise Refusal("call_identity", "This interrupted call id is bound to different tool inputs. Recover its original tool and arguments; a new operation needs a new call id")
            if not starts and call_id and self.store.db.execute("SELECT 1 FROM events WHERE task_id=? AND kind='experiment_reserved' AND json_extract(body,'$.call_id')=? LIMIT 1", (study_id, call_id)).fetchone():
                raise Refusal("call_identity_unavailable", "An earlier numerical reservation has no original call inputs; do not turn it into permission for a new operation")
            self.store.event(study_id, "tool_started", {"call_id": call_id, "tool": name, "arguments": arguments, "origin": origin})
        try:
            result = self.app.registry.call(name, arguments, context)
            if result_size(result) > RESULT_LIMIT:
                raise Refusal("tool_result_size", "Capability returned too much; use bounded readers")
        except (Refusal, ValidationError, ValueError, KeyError) as error:
            code = getattr(error, "code", "invalid_action")
            detail = getattr(error, "detail", str(error))[:3000]
            # An interrupted call is not its outcome: a replay after restart or resume computes it again.
            kind = "tool_interrupted" if code in INTERRUPTIONS else "tool_error"
            self.store.event(study_id, kind, {"call_id": call_id, "tool": name, "code": code, "detail": detail})
            raise Refusal(code, detail) from error
        self.store.event(study_id, "tool_result", {"call_id": call_id, "tool": name, "result": result})
        return result

    def finish(
        self,
        study_id: str,
        summary: str,
        evidence_refs: list[str],
        deliveries: list[dict],
        candidate_run: str | None = None,
        report: dict | None = None,
    ) -> dict:
        """Check the answer against real evidence and commit the terminal state once.

        `candidate_run` nominates one completed search backtest for the sealed acceptance evaluation that runs after
        the study, outside it; a study that produced nothing tradable nominates none.
        """
        context = self.context(study_id)
        if not summary.strip() or not evidence_refs:
            raise Refusal("answer_evidence", "A study answer needs a summary and traceable evidence")
        for ref in evidence_refs:
            context.evidence(ref)
        if candidate_run is not None and not self.store.db.execute(
            "SELECT 1 FROM runs WHERE id=? AND task_id=? AND split='search' AND purpose='backtest' AND status='completed'",
            (candidate_run, study_id),
        ).fetchone():
            raise Refusal("candidate_run", "Nominate one of this study's completed search backtest runs")
        # A study whose policy fixes its candidate has its nomination by construction: every experiment keeps the
        # starting rule, so the latest completed backtest of it stands when the agent names none (C1 on r44 and r50: a
        # team of fixed rules compared nothing because its members did not nominate).
        request = context.request
        if candidate_run is None and isinstance(request, TaskRequest) and request.candidate_policy == "fixed" and request.initial_candidate is not None:
            latest = self.store.db.execute(
                "SELECT id FROM runs WHERE task_id=? AND split='search' AND purpose='backtest' AND status='completed' ORDER BY created DESC, id DESC LIMIT 1",
                (study_id,),
            ).fetchone()
            candidate_run = latest["id"] if latest else None
        if isinstance(context.request, LearningRequest):
            diagnoses = {
                row["id"]
                for row in self.store.db.execute(
                    "SELECT id FROM artifacts WHERE task_id=? AND kind='diagnosis'", (study_id,)
                )
            }
            if not diagnoses.intersection(evidence_refs):
                raise Refusal(
                    "diagnosis_required", "Record and cite actual diagnosis, including no-change outcomes"
                )
        answer = {
            "summary": summary,
            "evidence_refs": list(evidence_refs),
            "deliveries": deliveries,
            "candidate_run": candidate_run,
            # The report's words for its reader; the numbers in a report come from the engine's own receipts.
            **({"report": report} if report else {}),
        }
        self.store.finish_task(study_id, answer, [item["step"] for item in deliveries])
        self.store.event(study_id, "completed", {"evidence_refs": list(evidence_refs)})
        return self.describe(study_id)

    def diagnosis(self, study_id: str) -> dict | None:
        """The diagnosis a finished learning study cited last, its conclusion; None before it finished or for a study of
        another kind. Learning reads it to keep a cause the study placed at another agent than the one it studied."""
        task = self.store.task(study_id)
        if (task["request"] or {}).get("kind") != "learning" or not task["answer"]:
            return None
        cited = set(task["answer"].get("evidence_refs") or ())
        rows = self.store.db.execute("SELECT id FROM artifacts WHERE task_id=? AND kind='diagnosis' ORDER BY created, id", (study_id,)).fetchall()
        found = [row["id"] for row in rows if row["id"] in cited]
        return {"artifact_id": found[-1], **self.store.artifact(found[-1], task_id=study_id)} if found else None

    def thread(self, study_id: str) -> list[str]:
        """The versions of one report, oldest first: the study it revises, back to the first, and what revised it. Only
        research studies have versions; a learning study's `revises` names the candidates it replaces."""
        if (self.store.task(study_id)["request"] or {}).get("kind", "research") != "research":
            return [study_id]
        root, seen = study_id, {study_id}
        while (parent := (self.store.task(root)["request"] or {}).get("revises")) and parent not in seen:
            seen.add(parent)
            root = parent
        versions, frontier = [], [root]
        while frontier:
            current = frontier.pop(0)
            versions.append(current)
            frontier += [row["id"] for row in self.store.db.execute(f"SELECT id FROM tasks WHERE json_extract(request,'$.revises')=? AND {NOT_REPLAY} ORDER BY created", (current,)) if row["id"] not in versions]
        return versions

    def prior_experiments(self, study_id: str) -> int:
        """Experiments the earlier versions of this report ran."""
        versions = self.thread(study_id)
        return sum(self.store.task(other)["experiments"] for other in versions[: versions.index(study_id)])

    def trials(self, study_id: str) -> dict:
        """Trials a selection in this study must count, by where they come from: earlier versions of its report, the
        earlier studies of its research line (project), the studies behind a strategy it carries and every earlier
        study on that strategy, and earlier studies that evaluated a factor it measured on the same data. Each study
        counts once."""
        versions = self.thread(study_id)
        counted = set(versions)
        created = self.store.task(study_id)["created"]
        experiments = lambda key: self.store.task(key)["experiments"]  # noqa: E731
        line = []
        for project in self.app.projects.of("study", study_id):
            for key in self.app.projects.links(project, "study"):
                if key not in counted and self.store.task(key)["created"] < created:
                    counted.add(key)
                    line.append(key)
        lineage = []
        # Every study behind the strategy version it carries and that version's ancestors: improving a strategy over
        # generations searches one line.
        for bound in self.bound(study_id, "strategy"):
            made = {item["version"]: item for item in self.app.assets.history(bound["id"])["versions"]}
            version, seen = bound["version"], set()
            while version in made and version not in seen:
                seen.add(version)
                source = made[version]["source"]
                if source and self.store.db.execute("SELECT 1 FROM tasks WHERE id=?", (source,)).fetchone():
                    for key in self.thread(source):
                        if key not in counted:
                            counted.add(key)
                            lineage.append(key)
                version = made[version]["parent"]
            # Every earlier study on the strategy searched the same line, found something or not: the rounds of its
            # improvement loop and the improvement studies started from conversations alike (product decision 17).
            for key in self.on_strategy(bound["id"]):
                if key not in counted and self.store.task(key)["created"] < created:
                    counted.add(key)
                    lineage.append(key)
        # Earlier studies, anywhere, that evaluated a factor this study's runs measured on the same data: searching for a
        # signal is one search wherever it ran (platform design §47.3).
        factors = []
        dataset = self.store.task(study_id)["request"].get("dataset")
        if dataset:
            family = self.app.factors.family(dataset)
            for factor in self.app.factors.of_study(study_id):
                for evaluation in self.app.factors.evaluations(factor):
                    if evaluation["family"] != family:
                        continue
                    for key in evaluation["studies"]:
                        if key not in counted and self.store.task(key)["created"] < created:
                            counted.add(key)
                            factors.append(key)
        parts = {"thread": sum(map(experiments, versions[: versions.index(study_id)])), "project": sum(map(experiments, line)), "lineage": sum(map(experiments, lineage)), "factors": sum(map(experiments, factors))}
        return {**parts, "total": sum(parts.values())}

    def trial_ledger(
        self,
        *,
        family_id: str | None = None,
        dataset: str | None = None,
        study_id: str | None = None,
        split: str = "search",
        before: float | None = None,
    ) -> dict:
        """Full append-only trial ledger across a data-exposure family (`Datasets.exposure`).

        Counts EVERY selection trial (completed, below_threshold, failed, cancelled, abandoned, running)
        while excluding non-selection monitoring/confirmation/quantile-group runs, and reconciles any
        legacy `runs` rows that predate `trial_ledger` without double-counting.
        """
        resolved_dataset = dataset
        if resolved_dataset is None and study_id is not None:
            resolved_dataset = (self.store.task(study_id).get("request") or {}).get("dataset")
        if family_id is None and resolved_dataset is not None:
            family_id = self.app.datasets.exposure_family_id(resolved_dataset)
        if family_id is None:
            return {
                "family_id": None,
                "source": "trial_ledger",
                "total_raw": 0,
                "unique_candidates": 0,
                "by_status": {"completed": 0, "below_threshold": 0, "failed": 0, "cancelled": 0, "abandoned": 0, "running": 0},
                "completed_sharpes": [],
                "entries_count": 0,
                "excluded_non_selection": 0,
            }
        return family_trial_ledger(
            self.store,
            self.app.datasets,
            resolved_dataset,
            exposure_family_id=family_id,
            split=split,
            before=before,
        )

    def changes(self, previous: str, study_id: str) -> list[dict]:
        """What a report's version changed from the one before it, from the two studies' own records: the data, the
        search period and holdout, the measurement, and the signals tested. Each is {"what", "now", "was"}; the page
        reads them so that figures that differ between versions say why."""
        from raqs.research import effective_request
        from raqs.strategy_rules import described, measurement_of

        before, after = effective_request(self.store, previous), effective_request(self.store, study_id)
        if not isinstance(before, TaskRequest) or not isinstance(after, TaskRequest):
            return []
        found = []

        def data(request):
            meta = self.app.datasets.metadata(request.dataset)
            return f"{meta['source'].get('name') or 'data'} to {meta['end'][:10]}"

        if before.dataset != after.dataset:
            found.append({"what": "data", "now": data(after), "was": data(before)})
        for what, start, end in (("search period", "search_start", "search_end"), ("holdout", "accept_start", "accept_end")):
            now, was = (getattr(after.protocol, start)[:10], getattr(after.protocol, end)[:10]), (getattr(before.protocol, start)[:10], getattr(before.protocol, end)[:10])
            if now != was:
                found.append({"what": what, "now": f"{now[0]} to {now[1]}", "was": f"{was[0]} to {was[1]}"})
        if measurement_of(after.protocol) != measurement_of(before.protocol):
            found.append({"what": "measurement", "now": described(measurement_of(after.protocol)), "was": described(measurement_of(before.protocol))})

        def signals(task):
            formulas = []
            for row in self.store.db.execute("SELECT candidate FROM runs WHERE task_id=? AND split='search' AND status='completed' ORDER BY created", (task,)):
                candidate = json.loads(row["candidate"])
                formula = " + ".join([candidate.get("expression") or "", *[str(item) for item in candidate.get("extra_features") or []]]).strip(" +")
                if formula and formula not in formulas:
                    formulas.append(formula)
            return formulas

        now, was = signals(study_id), signals(previous)
        added, dropped = [formula for formula in now if formula not in was], [formula for formula in was if formula not in now]
        if added or dropped:
            found.append({"what": "signals tested", "now": "; ".join(added) or "none new", "was": "; ".join(dropped) or "none dropped", "added": added, "dropped": dropped})
        return found

    def require_unused_acceptance(self, study_id: str, start: str, end: str) -> None:
        """Final evaluation and ordinary strategy comparison share the study's existing run ledger (interval overlap: W3-RQ4-P0-02)."""
        rows = self.store.db.execute(
            "SELECT split, protocol, window, look, purpose FROM runs WHERE task_id=? AND status='completed' AND split IN ('accept','track')",
            (study_id,),
        ).fetchall()
        for row in rows:
            if row["split"] == "accept":
                proto = json.loads(row["protocol"]) if row["protocol"] else {}
                u_s, u_e = proto.get("accept_start"), proto.get("accept_end")
                if u_s is None or u_e is None or (u_s <= end and start <= u_e):
                    raise Refusal("accept_already_used", "Final evidence for this study and window has already been measured")
            elif row["split"] == "track" and row["purpose"] == "backtest" and row["look"] == "selection":
                win = json.loads(row["window"]) if row["window"] else None
                if not isinstance(win, list) or len(win) != 2 or (win[0] <= end and start <= win[1]):
                    raise Refusal("accept_already_used", "Final evidence for this study and window has already been measured")

    def holdout_uses(self, dataset: str, window: tuple[str, str], exclude: str | None = None, before: float | None = None, *, titled: bool = True, monitoring: bool = False) -> list[dict]:
        """Looks at data overlapping `window` on `dataset` or any dataset holding the same data (another snapshot of it,
        or a custom factor computed on one: `Datasets.exposure`), by any study in any project: searches, sealed
        evaluations, versions measured side by side and factors followed out of sample. The data in the overlap was
        already looked at by work that chose from it. A property of the data, not of a project. `monitoring` true gives
        instead the record of an adopted strategy followed on those days: nothing is chosen from it, so it is named
        beside a test and never makes it a reused one (platform design §51, the practice of a desk that follows its
        live book without spending its test periods). `titled` false leaves out each study's title and research lines,
        which take reading the study's record, for callers that only count or date the looks."""
        start, end = window
        found, studies = [], {}
        exposed = self.app.datasets.exposure(dataset)
        rows = self.store.db.execute(
            f"""
            SELECT r.id, r.task_id, r.protocol, r.split, r.purpose, r.window, r.look, r.created
            FROM runs r
            LEFT JOIN tasks t ON t.id = r.task_id
            WHERE r.split IN ('search','accept','track') AND r.status='completed'
              AND r.dataset IN ({','.join('?' * len(exposed))}) AND r.created<?
              AND (t.id IS NULL OR json_extract(t.runtime, '$.replay_of') IS NULL)
            ORDER BY r.created
            """,
            (*exposed, before or float("inf")),
        )
        for row in rows:
            # A run that reproduced an earlier run's numbers exactly confirms it: that run is the look (§173).
            # Every completed split='accept' run counts as a sealed look regardless of look tag (W3-RQ4-P0-02).
            if row["split"] == "accept":
                if monitoring:
                    continue
            elif row["look"] == "confirmation" or (row["look"] == "monitoring") != monitoring:
                continue
            protocol = json.loads(row["protocol"])
            prefix = "search" if row["split"] == "search" else "accept"
            used = tuple(json.loads(row["window"])) if row["split"] == "track" else (protocol.get(f"{prefix}_start"), protocol.get(f"{prefix}_end"))
            if (exclude is not None and row["task_id"] == exclude) or None in used or used[0] > end or start > used[1]:
                continue
            tid = row["task_id"]
            title_fields = (
                {"title": f"Standalone run {row['id']}", "projects": []}
                if tid is None
                else studies.setdefault(tid, {"title": self.describe(tid)["title"], "projects": self.app.projects.of("study", tid)})
            ) if titled else {}
            found.append({
                "kind": {"search": "search", "accept": "holdout"}.get(row["split"]) or ("tracking" if monitoring else "factor_tracking" if row["purpose"] == "factor" else "measurement"),
                "split": row["split"],
                "run_id": row["id"],
                "study_id": tid,
                **title_fields,
                "evaluated": row["created"],
                "overlap": [max(start, used[0]), min(end, used[1])],
            })
        return found

    def holdout_budget_summary(self, dataset: str, window: tuple[str, str], *, exclude: str | None = None, before: float | None = None, m_max: int = 5) -> dict:
        """sealed OOS D-4 holdout budget summary: counts every distinct study (and standalone task_id=None run)
        individually for `M_holdout`, flags any `split=='search'` overlap as hard contamination invalidating the sealed
        window, and reports remaining budget under `M_max` (W3-RQ4-P0-02)."""
        # Never exempt `exclude` from search_overlaps: a study's own contaminated search run overlapping
        # the sealed accept window still invalidates that holdout window (W3-RQ2-P0-02).
        all_uses = self.holdout_uses(dataset, window, exclude=None, before=before, titled=False, monitoring=False)
        search_overlaps = [u for u in all_uses if u.get("kind") == "search" or u.get("split") == "search"]
        uses = self.holdout_uses(dataset, window, exclude=exclude, before=before, titled=False, monitoring=False)
        non_search = [u for u in uses if u.get("kind") != "search" and u.get("split") != "search"]
        unique_study_ids = sorted({str(u["study_id"]) for u in non_search if u.get("study_id") is not None})
        unit_keys: set[str] = {
            f"study:{u['study_id']}" if u.get("study_id") is not None else f"run:{u['run_id']}"
            for u in non_search
        }
        m_holdout = len(unit_keys)
        return {
            "window": list(window),
            "m_holdout": m_holdout,
            "m_max": int(m_max),
            "remaining": max(0, int(m_max) - m_holdout),
            "study_ids": unique_study_ids,
            "budget_units": sorted(unit_keys),
            "search_contaminated": bool(search_overlaps),
            "search_overlaps": search_overlaps,
            "exhausted": m_holdout >= int(m_max),
        }

    def require_holdout_budget(self, dataset: str, window: tuple[str, str], *, exclude: str | None = None, m_max: int = 5) -> dict:
        """Fail-closed sealed OOS D-4 gate: refuses sealed OOS evaluation if any non-replay `search` run overlapped the
        holdout window OR if distinct study looks `M_holdout` already reached `M_max`."""
        summary = self.holdout_budget_summary(dataset, window, exclude=exclude, m_max=m_max)
        if summary["search_contaminated"]:
            raise Refusal(
                "holdout_contaminated_by_search",
                f"Holdout window {window[0]}..{window[1]} was contaminated by earlier search runs ({len(summary['search_overlaps'])} overlap(s)); sealed OOS is invalidated.",
            )
        if summary["exhausted"]:
            raise Refusal(
                "holdout_budget_exhausted",
                f"Holdout budget exhausted: M_holdout={summary['m_holdout']} already reached M_max={summary['m_max']} distinct studies on this exposure family.",
            )
        return summary

    def holdout_history(self, study_id: str, *, monitoring: bool = False) -> list[dict]:
        """Earlier looks by other work that overlap this study's holdout, before its own: those that make this one less
        independent, or with `monitoring` the strategy records followed there, which are named and do not."""
        from raqs.research import effective_request

        request = effective_request(self.store, study_id)
        if not isinstance(request, TaskRequest):
            return []
        own = self.store.db.execute("SELECT MIN(created) AS at FROM runs WHERE task_id=? AND split='accept' AND status='completed'", (study_id,)).fetchone()["at"]
        return self.holdout_uses(request.dataset, (request.protocol.accept_start, request.protocol.accept_end), before=own, monitoring=monitoring)

    def measured_before(self, request) -> list[dict]:
        """Finished studies that measured exactly what `request` would, on the same data and days (`effective_measurement`):
        running it again changes nothing."""
        key = effective_measurement(request)
        if key is None:
            return []
        from raqs.research import effective_request

        found = []
        for row in self.store.db.execute(f"SELECT id FROM tasks WHERE state='completed' AND COALESCE(json_extract(request,'$.kind'),'research')='research' AND {NOT_REPLAY} ORDER BY created DESC"):
            try:
                same = effective_measurement(effective_request(self.store, row["id"])) == key
            except Exception:
                same = False
            if same:
                found.append({"study_id": row["id"], "title": self.describe(row["id"])["title"]})
        return found

    def class_looks(self) -> int:
        """Class track runs made before runs recorded their look (platform design §51), once: a run over a snapshot's
        every day is a strategy's record followed, which `Tracking.update` makes; one over a test window is a version
        measured beside another, and a factor's out-of-sample reading is a look at candidates. Returns how many were
        classed."""
        rows = self.store.db.execute("SELECT id, dataset, split, purpose, window FROM runs WHERE look IS NULL").fetchall()
        with self.store.transaction():
            for row in rows:
                look = "selection"
                if row["split"] == "track" and row["purpose"] == "backtest" and row["window"]:
                    try:
                        dates = self.app.datasets.metadata(row["dataset"])["dates"]
                    except Exception:
                        dates = []
                    if dates and json.loads(row["window"]) == [dates[0], dates[-1]]:
                        look = "monitoring"
                self.store.db.execute("UPDATE runs SET look=? WHERE id=?", (look, row["id"]))
        return len(rows)

    def class_confirmations(self) -> int:
        """Class repeats made before runs recorded confirmations (platform design §173.1), once per store: a completed
        run whose numbers equal the run of the same measurement just before it confirms that run and is no look. Runs
        are only reclassed, never changed or removed; a sealed evaluation runs once. A run completed since decides this
        when it completes (`ResearchEngine._confirms`), so later starts skip it: run at every start, it read each
        repeated measurement's receipts again, 54 seconds of every start on a root with 200 of them (B07b). Returns
        how many were classed."""
        from raqs.backtest import measured_identity

        if self.store.migrated("confirmations_classed"):
            return 0
        groups = self.store.db.execute(
            "SELECT task_id, candidate, protocol, dataset, split, purpose, window FROM runs WHERE status='completed' AND split IN ('search','track') "
            "GROUP BY task_id, candidate, protocol, dataset, split, purpose, window HAVING SUM(COALESCE(look, '') != 'confirmation') > 1"
        ).fetchall()
        classed = []
        for group in groups:
            rows = self.store.db.execute(
                "SELECT id, artifact_id, look FROM runs WHERE status='completed' AND task_id=? AND candidate=? AND protocol=? AND dataset=? AND split=? AND purpose=? AND window IS ? ORDER BY created, rowid",
                tuple(group),
            ).fetchall()
            previous = None
            for row in rows:
                try:
                    identity = measured_identity(self.store.artifact(row["artifact_id"], task_id=group["task_id"]))
                except Exception:
                    previous = None
                    continue
                if previous == identity and row["look"] != "confirmation":
                    classed.append(row["id"])
                previous = identity
        with self.store.transaction():
            for run_id in classed:
                self.store.db.execute("UPDATE runs SET look='confirmation' WHERE id=?", (run_id,))
            self.store.mark_migrated("confirmations_classed")
        return len(classed)

    def revise_report(self, study_id: str, report: dict, reason: str, evidence_refs=()) -> dict:
        """New words for a finished study's report on its existing evidence; earlier versions stay in the record."""
        with self.store.transaction():
            task = self.store.task(study_id)
            if task["state"] != "completed" or not task["answer"]:
                raise Refusal("report_revision", "Only a completed study's report can be revised")
            context = self.context(study_id)
            for ref in evidence_refs:
                context.evidence(ref)
            answer = dict(task["answer"])
            history = [*answer.get("report_history", []), *([answer["report"]] if answer.get("report") else [])]
            answer.update(report=report, report_history=history, evidence_refs=list(dict.fromkeys([*answer.get("evidence_refs", []), *evidence_refs])))
            self.store.db.execute("UPDATE tasks SET answer=?,revision=revision+1 WHERE id=?", (canonical(answer), study_id))
            self.store.db.execute(
                "INSERT INTO events(task_id,kind,body,created) VALUES(?,?,?,?)",
                (study_id, "report_revised", canonical({"version": len(history) + 1, "reason": reason, "evidence_refs": list(evidence_refs)}), time.time()),
            )
        return {"study_id": study_id, "report_version": len(history) + 1}

    def _dataset_catalog_sig(self) -> list[tuple[str, int, int]]:
        """Lightweight O(N_datasets) filesystem signature covering dataset manifests & derived custom fields."""
        root = getattr(getattr(self.app, "datasets", None), "root", None)
        if root is None:
            return []
        entries: list[tuple[str, int, int]] = []
        try:
            with os.scandir(root) as it:
                for entry in it:
                    if not entry.name.startswith("data-") or not entry.is_dir():
                        continue
                    try:
                        st = os.stat(os.path.join(entry.path, "manifest.json"))
                        entries.append((entry.name, st.st_mtime_ns, st.st_size))
                    except OSError:
                        entries.append((entry.name, 0, 0))
        except OSError:
            return []
        entries.sort()
        return entries

    def _report_state_digest(self, study_id: str, run: str | None) -> str:
        """O(1) deterministic state token covering all same-connection writes (`total_changes`), all
        cross-process SQLite commits (`PRAGMA data_version`), and dataset catalog metadata/custom_fields
        changes (`CHIEF-V14-REPORT-CACHE-STALE-01` / `V14-PRE-Q01`)."""
        dv_row = self.store.db.execute("PRAGMA data_version").fetchone()
        data_version = int(dv_row[0]) if dv_row is not None else 0
        total_changes = int(self.store.db.total_changes)
        return digest(
            {
                "v": "report-cache-v2",
                "study_id": study_id,
                "run": run,
                "data_version": data_version,
                "total_changes": total_changes,
                "datasets": self._dataset_catalog_sig(),
            }
        )

    def report(self, study_id: str, run: str | None = None) -> dict:
        """A study as a research report: the question, the conclusion in the study's words, and every number and
        curve taken from the engine's receipts, with the working brief and evidence handles kept for audit."""
        import copy as _copy

        cache = getattr(self, "_report_cache", None)
        if cache is None:
            cache = {}
            self._report_cache = cache
        state_sig = self._report_state_digest(study_id, run)
        cached = cache.get((study_id, run))
        if cached is not None and cached[0] == state_sig:
            return _copy.deepcopy(cached[1])
        result = self._build_report(study_id, run)
        if len(cache) >= 64:
            cache.clear()
        cache[(study_id, run)] = (state_sig, _copy.deepcopy(result))
        return result

    def _build_report(self, study_id: str, run: str | None = None) -> dict:
        from raqs.research import effective_request, measurement

        described = self.describe(study_id)
        task = self.store.task(study_id)
        answer = task["answer"] or {}
        narrative = answer.get("report") or {}
        request = effective_request(self.store, study_id)
        audit = {"study_id": study_id, "objective": task["request"]["objective"], "request": request.model_dump(mode="json"), "evidence_refs": answer.get("evidence_refs", []), "summary": answer.get("summary")}
        # Presentation metadata only, once per original. Keep every exact citation unchanged; naming a source
        # must not read large receipts, expose uncited material, or turn a missing old source into a report failure.
        audit["evidence_sources"] = []
        for ref in dict.fromkeys(ref.split(":", 1)[0] for ref in audit["evidence_refs"]):
            row = self.store.db.execute("SELECT id,kind,created FROM artifacts WHERE id=?", (ref,)).fetchone()
            if row:
                audit["evidence_sources"].append(dict(row))
        versions = self.thread(study_id)
        position = versions.index(study_id)

        def version(other):
            described_other = self.describe(other)
            report_other = ((self.store.task(other)["answer"] or {}).get("report") or {})
            return {"study_id": other, "title": described_other["title"], "state": described_other["state"], "created": described_other["created"], "experiments": described_other["experiments"], "verdict": report_other.get("verdict")}

        base = {
            "study_id": study_id,
            "kind": described["kind"],
            "title": described["title"],
            "state": described["state"],
            "created": described["created"],
            "experiments": described["experiments"],
            "narrative": narrative,
            "narrative_version": len(answer.get("report_history", [])) + 1,
            # The report's versions: studies that revised one another, and every experiment they ran together.
            "thread": {
                "versions": [version(other) for other in versions],
                "position": position + 1,
                "experiments_total": sum(self.store.task(other)["experiments"] for other in versions),
                # What this version changed from the one before it, from the two studies' own records.
                "changes": self.changes(versions[position - 1], study_id) if position else [],
            },
            # Trials a selection here counts besides its own: earlier versions, its research line, carried strategies.
            "trials": self.trials(study_id),
            "projects": self.app.projects.of("study", study_id),
            "conversation": described["conversation"],
            # The strategy versions it set out to improve, numbered as the user reads them, and the loop round it is.
            "works_on": self.works_on(study_id),
            "round": self.app.improvement.round_of(study_id),
            # Strategies saved from this study, as they stand: a report leads to what came of it.
            "strategies": self.saved_strategies(study_id),
            "audit": audit,
        }
        if not isinstance(request, TaskRequest):
            return base
        meta = self.app.datasets.metadata(request.dataset)
        clock = meta["source"].get("clock") or {"timeframe": "day"}
        p = request.protocol

        def account(receipt):
            initial = (receipt.get("protocol") or {}).get("initial_cash") or p.initial_cash
            rows = receipt.get("daily", [])
            has_bench = bool(rows) and all(row.get("bench") is not None for row in rows)
            equity, peak, drawdown = [], 1.0, []
            level = 1.0
            for row in rows:
                value = row["account"] / initial
                if has_bench:
                    level *= 1 + row["bench"]
                peak = max(peak, value)
                equity.append({"date": row["date"], "strategy": value, "benchmark": level if has_bench else None})
                drawdown.append({"date": row["date"], "drawdown": value / peak - 1})
            return {"equity": equity, "drawdown": drawdown, "benchmark": receipt.get("benchmark", {}).get("effective"), "benchmark_return": (level - 1) if (equity and has_bench) else None}

        def diagnostics(receipt):
            factors = receipt.get("factors") or {}
            measured = next((row for row in factors.get("horizon_summary", []) if row.get("horizon") == p.horizon), {})
            keys = ("ic", "rank_ic", "icir", "ic_t_statistic", "ic_p_value", "ic_confidence_lower", "ic_confidence_upper", "ic_days", "label_pairs")
            groups = [{"group": row["group"], "mean_forward_return": row.get("mean_forward_return"), "positive_fraction": row.get("positive_fraction")} for row in factors.get("group_summary", [])]
            horizons = [{key: row.get(key) for key in ("horizon", "ic", "rank_ic", "ic_t_statistic", "ic_confidence_lower", "ic_confidence_upper")} for row in sorted(factors.get("horizon_summary", []), key=lambda row: row.get("horizon") or 0)]
            daily = [row for row in factors.get("daily", []) if row.get("status") == "measured"]
            spreads = [row["high_minus_low_label_return"] for row in factors.get("group_daily", []) if row.get("status") == "measured" and row.get("high_minus_low_label_return") is not None]
            stability = [row for row in factors.get("signal_stability", []) if row.get("rank_autocorrelation") is not None]

            def mean(values):
                values = [value for value in values if value is not None]
                return float(sum(values) / len(values)) if values else None

            return {
                "horizon": p.horizon,
                **{key: measured.get(key) for key in keys},
                "horizons": horizons,
                "groups": groups,
                # Each day's IC, and the top-minus-bottom group spread: daily values only, since multi-day labels overlap.
                "ic_series": [{"date": row["date"], "ic": row.get("ic"), "rank_ic": row.get("rank_ic")} for row in daily],
                "spread": {"mean": mean(spreads), "positive_fraction": (sum(value > 0 for value in spreads) / len(spreads)) if spreads else None, "series": [{"date": row["date"], "value": row["high_minus_low_label_return"]} for row in factors.get("group_daily", []) if row.get("status") == "measured"]},
                "stability": {"rank_autocorrelation": mean(row["rank_autocorrelation"] for row in stability), "top_group_turnover": mean(row.get("top_group_membership_turnover") for row in stability)},
                "coverage": mean((row["finite_signal"] / row["eligible"]) if row.get("eligible") else None for row in daily),
            }

        def performance(receipt):
            """The featured strategy's risk, relative, trading and exposure profile, from the engine's account analysis."""
            from raqs.performance import REGIME_WINDOW, analyze

            try:
                analysis = analyze(receipt)
            except Refusal as err:
                if err.code == "performance_empty":
                    return None
                raise
            risk_keys = ("annual_return", "annual_volatility", "sharpe", "sortino", "calmar", "omega", "downside_volatility", "tail_var_return", "tail_cvar_return", "skewness", "excess_kurtosis", "best_day", "worst_day", "positive_day_fraction")
            relative_keys = ("status", "benchmark_return", "relative_wealth_return", "annual_tracking_error", "information_ratio", "annual_alpha", "beta", "up_capture", "down_capture")
            trade_keys = ("closed_trades", "open_trades", "win_rate", "payoff_ratio", "average_holding_bars")
            return {
                "risk": {key: analysis["risk"].get(key) for key in risk_keys},
                "relative": {key: analysis["relative"].get(key) for key in relative_keys},
                "trades": {key: analysis["trade_summary"].get(key) for key in trade_keys},
                "drawdowns": {key: analysis["drawdown_summary"].get(key) for key in ("episodes", "longest_underwater_bars", "unrecovered_episodes")},
                "months": [{"period": row["period"], "net_return": row["net_return"], "execution_cost": row["execution_cost"]} for row in analysis["periods"] if row["interval"] == "month"],
                "regimes": analysis["regimes"],
                "checks": {"reconciliation": analysis["reconciliation"]["passed"], "constraints": receipt.get("risk_audit", {}).get("compliant"), "breaches": len(receipt.get("risk_audit", {}).get("breaches", [])), "forced": receipt.get("risk_audit", {}).get("forced_breaches", 0)},
                "regime_window": REGIME_WINDOW,
                "rolling": {"window": analysis["settings"]["rolling_window"], "series": [{"date": row["date"], "sharpe": row["sharpe"]} for row in analysis["rolling"] if row["status"] == "measured"]},
                "exposure": [{"date": row["date"], "cash": row["cash_weight"], "positions": row["positions"], "effective_positions": row["effective_positions"], "largest_weight": row["largest_weight"]} for row in analysis["exposures"]],
                "activity": [{"date": row["date"], "turnover": row.get("turnover"), "cost": row.get("cost")} for row in receipt.get("daily", [])],
                "attribution": attribution(receipt),
            }

        def attribution(receipt):
            """Style and industry exposures and the return decomposition, against the universe the strategy traded."""
            from raqs.attribution import attribute
            from raqs.universe import select

            frame = self.app.datasets.frame(request.dataset, through=p.search_end)
            meta = self.app.datasets.metadata(request.dataset)
            pool = select(
                frame,
                self.app.datasets.pit_attributes(request.dataset),
                p.universe,
                p.region,
                metadata=meta,
                include_attribute_versions=False,
            )
            result = attribute(receipt, frame, pool, metadata=meta, attribution_model="auto")
            if result:
                result["exposure"]["series"] = result["exposure"]["series"][-400:]
            return result

        keep = ("net_return", "gross_return", "annual_return", "sharpe", "max_drawdown", "turnover", "total_execution_cost", "ic", "rank_ic", "icir", "trading_days")
        from raqs.strategies import configuration, construction
        from raqs.tracking import summary

        # The version in use of the strategy the study improves, which it measured first.
        improved = self.bound(study_id, "strategy")
        in_use = configuration(improved[0]["asset"]["content"]) if len(improved) == 1 else None
        runs, nominated, receipts = [], answer.get("candidate_run"), {}
        # A formula naming a custom field is read beside what the field is, as its method was registered.
        custom = self.app.datasets.custom_fields(request.dataset)
        featured_execution: dict | None = None
        featured_protocol: dict | None = None
        searched = self.store.db.execute(
            "SELECT * FROM runs WHERE task_id=? AND split='search' AND purpose IN ('backtest', 'factor') ORDER BY created",
            (study_id,),
        ).fetchall()
        backtests = [row["id"] for row in searched if row["purpose"] != "factor" and row["status"] == "completed"]
        light_receipts: dict[str, dict] = {}
        for row in searched:
            if row["artifact_id"] and row["status"] == "completed":
                light_receipts[row["id"]] = self.store.artifact_light(row["artifact_id"], task_id=study_id)
        # Decouple formal promotion (`nominated`) from diagnostic spotlight (`featured`, SD-P1-OBS-04):
        # show the requested run, else the nominated run, else the only backtest, else the top-scoring
        # completed search variant by the study's frozen objective (explicitly flagged unpromoted).
        featured_reason: str | None = None
        if run in backtests:
            featured = run
            featured_reason = "requested"
        elif nominated in backtests:
            featured = nominated
            featured_reason = "nominated"
        elif len(backtests) == 1:
            featured = backtests[0]
            featured_reason = "only_backtest"
        elif len(backtests) > 1:
            from raqs.objectives import evaluate as evaluate_objective

            best_id = backtests[0]
            best_key = (-1, float("-inf"))
            for bt_id in backtests:
                rec = light_receipts.get(bt_id) or {}
                ev = evaluate_objective(request, rec.get("metrics") or {}, rec.get("risk_audit"))
                val = ev.get("value")
                score_val = float(val) if isinstance(val, (int, float)) and val == val else float("-inf")
                cand_key = (1 if ev.get("feasible") else 0, score_val)
                if cand_key > best_key:
                    best_key = cand_key
                    best_id = bt_id
            featured = best_id
            featured_reason = "best_search_unpromoted"
        else:
            featured = None
        for row in searched:
            item = {
                "run_id": row["id"],
                "purpose": row["purpose"],
                "status": row["status"],
                "nominated": row["id"] == nominated,
                "featured": row["id"] == featured,
            }
            if row["artifact_id"] and row["status"] == "completed":
                receipt = light_receipts[row["id"]]
                candidate = receipt.get("candidate", {})
                figures = summary(receipt) if row["purpose"] != "factor" else {}
                inputs = [candidate.get("expression"), *candidate.get("extra_features", [])]
                definitions = {field: text for field, text in custom.items() if any(f"${field}" in (formula or "") for formula in inputs)}
                item.update(
                    artifact_id=row["artifact_id"],
                    # Every formula the signal reads, with any custom field's definition, and how they combine, what it
                    # holds and when it trades, in words.
                    candidate={"name": candidate.get("name"), "inputs": inputs, **({"describes": list(candidate["describes"])} if candidate.get("describes") else {}), "construction": construction(candidate, clock.get("timeframe", "day"), rebalance_schedule=p.rebalance_schedule.model_dump(mode="json") if p.rebalance_schedule else None), **({"refits": receipt["composition"]} if receipt.get("composition") else {}), **({"definitions": definitions} if definitions else {})},
                    # Each input as the factor library records it, in input order (platform design §47).
                    factors=self.app.factors.of_run(row["id"]),
                    metrics={**{key: receipt.get("metrics", {}).get(key) for key in keep}, "excess_return": figures.get("excess_return"), "benchmark_return": figures.get("benchmark_return")},
                    in_use=bool(in_use and candidate and configuration(candidate) == in_use),
                )
                if row["purpose"] == "factor":
                    item["diagnostics"] = _computed(self.store, "diagnostics", row["artifact_id"], lambda: diagnostics(self.store.artifact(row["artifact_id"], task_id=study_id)))
                if row["id"] == featured:
                    featured_execution = receipt.get("execution") or {}
                    featured_protocol = receipt.get("protocol") if isinstance(receipt.get("protocol"), dict) else None
                if row["id"] == featured and receipt.get("daily"):
                    item["account"] = account(receipt)
                    item["performance"] = _computed(self.store, "performance", row["artifact_id"], lambda: performance(self.store.artifact(row["artifact_id"], task_id=study_id)))
                if receipt.get("risk_model_summary"):
                    item["risk_model_summary"] = receipt["risk_model_summary"]
                if receipt.get("portfolio_method_summary"):
                    item["portfolio_method_summary"] = receipt["portfolio_method_summary"]
                if receipt.get("internal_reconciliation") is not None:
                    item["internal_reconciliation"] = receipt["internal_reconciliation"]
                if receipt.get("delisting_settlements") is not None:
                    item["delisting_settlements"] = receipt["delisting_settlements"]
                if row["purpose"] != "factor" and receipt.get("daily"):
                    receipts[row["id"]] = receipt
            runs.append(item)
        # What a reviewer asks of each strategy result: the Sharpe range its days support, how often it stays ahead of
        # the universe, its return with costs doubled, and how often the featured strategy stays ahead of it.
        from raqs.cohorts import PAIRED, evidence

        paired = None if request.objective_function or request.direction == "minimize" else PAIRED.get(request.metric)
        from raqs.performance import reference as measured_against

        against = (featured if featured in receipts else None, paired)
        for item in runs:
            if item["run_id"] in receipts:
                item["evidence"] = _computed(self.store, f"evidence:{against}", item["artifact_id"], lambda: evidence(receipts[item["run_id"]], receipts.get(featured), paired))
        acceptance = None
        accepted = self.store.db.execute("SELECT * FROM runs WHERE task_id=? AND split='accept' AND status='completed'", (study_id,)).fetchone()
        if accepted:
            receipt = self.store.artifact_light(accepted["artifact_id"], acceptance=True)
            acceptance = {
                "artifact_id": accepted["artifact_id"],
                "metrics": {key: receipt.get("metrics", {}).get(key) for key in keep},
                "account": account(receipt) if receipt.get("daily") else None,
                **({"risk_model_summary": receipt["risk_model_summary"]} if receipt.get("risk_model_summary") else {}),
                **({"portfolio_method_summary": receipt["portfolio_method_summary"]} if receipt.get("portfolio_method_summary") else {}),
                **({"internal_reconciliation": receipt["internal_reconciliation"]} if receipt.get("internal_reconciliation") is not None else {}),
                **({"delisting_settlements": receipt["delisting_settlements"]} if receipt.get("delisting_settlements") is not None else {}),
            }
        # Whether this holdout window was already used, by any study: a property of the data, not of a project.
        holdout_history = self.holdout_history(study_id)
        holdout_followed = self.holdout_history(study_id, monitoring=True)
        holdout_budget = self.holdout_budget_summary(
            request.dataset, (p.accept_start, p.accept_end), exclude=study_id
        )
        # Window adequacy, symmetric mirror-pair, and economic thesis consistency warnings (UX-W3-RAQS-V2-02 / W3V2-Q-P1-02).
        stage_d_warning_items: list[dict] = []
        stage_d_warnings: list[str] = []
        ds_dates = list(meta.get("dates") or ())
        t_search = sum(1 for d in ds_dates if p.search_start <= d <= p.search_end)
        t_oos = sum(1 for d in ds_dates if p.accept_start <= d <= p.accept_end)
        if t_search and t_search < 756:
            stage_d_warning_items.append({"code": "short_search_window", "sessions": int(t_search), "minimum_sessions": 756})
            stage_d_warnings.append(f"Search window has {t_search} trading sessions (recommended institutional minimum: 756 sessions, ~3 years)")
        min_oos = 504 if holdout_budget["m_holdout"] >= 3 else 252
        if t_oos and t_oos < min_oos:
            stage_d_warning_items.append({
                "code": "short_holdout_window",
                "sessions": int(t_oos),
                "minimum_sessions": int(min_oos),
                "holdout_looks": int(holdout_budget["m_holdout"]),
            })
            stage_d_warnings.append(f"Holdout window has {t_oos} trading sessions (recommended minimum: {min_oos} sessions)")
        # Symmetric +1/-1 mirror-pair guard in this study's search formulas.
        norm_exprs = set()
        mirror_pairs = 0
        for row_s in searched:
            try:
                ex_s = (json.loads(row_s["candidate"]).get("expression") or "").strip()
            except Exception:
                ex_s = ""
            if not ex_s:
                continue
            compact = ex_s.replace(" ", "")
            stripped = compact[2:-1] if compact.startswith("-(") and compact.endswith(")") else (compact[1:] if compact.startswith("-") else compact)
            is_neg = compact.startswith("-")
            if (stripped, not is_neg) in norm_exprs:
                mirror_pairs += 1
            norm_exprs.add((stripped, is_neg))
        if mirror_pairs:
            stage_d_warning_items.append({"code": "mirror_expression_pairs", "pairs": int(mirror_pairs)})
            stage_d_warnings.append(f"Detected {mirror_pairs} symmetric positive/negative signal pair(s) in the same search family")
        # EconomicThesis machine-checkable consistency checks (W3V2-Q-P1-02).
        thesis = getattr(request, "economic_thesis", None)
        if thesis is not None:
            lo_turn, hi_turn = thesis.expected_annual_turnover_band
            featured_metrics = (
                next((r.get("metrics") for r in runs if featured and r.get("run_id") == featured and isinstance(r.get("metrics"), dict)), None)
                or next((r.get("metrics") for r in runs if r.get("nominated") and r.get("purpose") == "backtest" and isinstance(r.get("metrics"), dict)), None)
                or next((r.get("metrics") for r in runs if r.get("nominated") and isinstance(r.get("metrics"), dict)), None)
                or next((r.get("metrics") for r in runs if r.get("purpose") == "backtest" and isinstance(r.get("metrics"), dict)), None)
                or (runs[0].get("metrics") if runs and isinstance(runs[0].get("metrics"), dict) else None)
            )
            if isinstance(featured_metrics, dict):
                raw_turn = featured_metrics.get("turnover")
                n_days = featured_metrics.get("trading_days") or featured_metrics.get("account_bars") or t_search
                ann_factor = float(getattr(p.performance, "annualization", 252) or 252)
                if isinstance(raw_turn, (int, float)) and isinstance(n_days, (int, float)) and n_days > 0:
                    ann_turn = float(raw_turn) * (ann_factor / float(n_days))
                    if ann_turn < float(lo_turn) or ann_turn > float(hi_turn):
                        stage_d_warning_items.append({
                            "code": "thesis_turnover_band_mismatch",
                            "realized_annual_turnover": round(ann_turn, 2),
                            "band_low": float(lo_turn),
                            "band_high": float(hi_turn),
                        })
                        stage_d_warnings.append(
                            f"Realized annualized turnover ({ann_turn:.2f}x) falls outside the declared thesis band ({lo_turn:.2f}x–{hi_turn:.2f}x)"
                        )
            expected_h = int(thesis.expected_horizon_days)
            proto_h = int(p.horizon)
            if expected_h > 0 and proto_h > 0 and (proto_h > expected_h * 2 or proto_h * 2 < expected_h):
                stage_d_warning_items.append({
                    "code": "thesis_horizon_mismatch",
                    "protocol_horizon_days": proto_h,
                    "expected_horizon_days": expected_h,
                })
                stage_d_warnings.append(
                    f"Declared holding horizon ({proto_h} trading days) diverges materially from the thesis horizon ({expected_h} days)"
                )
        selection = None
        for row in self.store.db.execute("SELECT id FROM artifacts WHERE task_id=? AND kind='selection_analysis' ORDER BY created DESC LIMIT 1", (study_id,)):
            analysis = self.store.artifact(row["id"], task_id=study_id)
            pbo_obj = analysis.get("pbo") or {}
            dsr_obj = analysis.get("dsr") or {}
            selection = {
                "artifact_id": row["id"],
                "pbo": pbo_obj.get("pbo"),
                "pbo_status": pbo_obj.get("status"),
                "purge_bars": pbo_obj.get("purge_bars"),
                "embargo_bars": pbo_obj.get("embargo_bars"),
                "dsr": dsr_obj,
                "effective_trials": analysis.get("effective_trials"),
                "active_excess": analysis.get("active_excess"),
                "n_eff_active": analysis.get("n_eff_active") if analysis.get("n_eff_active") is not None else dsr_obj.get("n_eff_active"),
                "dsr_active": analysis.get("dsr_active") if analysis.get("dsr_active") is not None else dsr_obj.get("dsr_active"),
                "dsr_active_status": analysis.get("dsr_active_status") or dsr_obj.get("dsr_active_status"),
                "gate_basis": analysis.get("gate_basis") or dsr_obj.get("gate_basis"),
                "verdict": analysis.get("verdict"),
                "ledger_summary": analysis.get("ledger_summary"),
                "cohort_size": analysis.get("cohort_size"),
                "walk_forward": analysis.get("walk_forward"),
            }
        universe = p.universe
        filters = [text for flag, text in ((universe.require_member, "Index members at the time"), (universe.require_tradable, "Tradable that day"), (universe.exclude_st, "Excluding ST")) if flag]
        for label, symbols in (("Selected instruments", universe.symbols), ("Excluded instruments", universe.exclude_symbols)):
            if symbols:
                shown = ", ".join(symbols[:20])
                remaining = f"; {len(symbols) - 20} more in the audit protocol" if len(symbols) > 20 else ""
                filters.append(f"{label} ({len(symbols)}): {shown}{remaining}")
        if universe.min_market_cap:
            filters.append(f"Market cap at least {universe.min_market_cap:,.0f}")
        if universe.industries:
            filters.append(f"Industries: {', '.join(universe.industries)}")
        objective = request.objective_function.model_dump(mode="json") if request.objective_function else {"metric": request.metric, "direction": request.direction}
        # What became of the study's next version once the report was written: both versions measured on its test
        # under the strategy's rules, which can overturn what the search suggested.
        afterwards = None
        for row in self.store.db.execute(
            "SELECT id, asset_id, parent, state FROM proposals WHERE task_id=? AND parent IS NOT NULL AND json_extract(body, '$.asset.kind')='strategy' ORDER BY created DESC", (study_id,)
        ):
            compared = self.app.strategy_rules.comparison({"id": row["id"], "asset_id": row["asset_id"], "parent_version": row["parent"]})
            if compared and compared.get("verdict"):
                test = compared["test"]
                afterwards = {"strategy": row["asset_id"], "state": row["state"], "window": test["window"], "verdict": compared["verdict"], "in_use": {key: test["in_use"].get(key) for key in ("net_return", "excess_return", "max_drawdown")}, "candidate": {key: test["candidate"].get(key) for key in ("net_return", "excess_return", "max_drawdown")}}
                break
        def _resolved_setup_costs() -> dict:
            """Reconcile displayed report costs strictly against the featured run's actual execution receipt (RAQS-U15)."""
            from raqs.contracts import SlippageTier

            ex = featured_execution if isinstance(featured_execution, dict) and featured_execution else None
            fp = featured_protocol if isinstance(featured_protocol, dict) and featured_protocol else None
            if ex is None:
                return {
                    "fee_bps": p.fee_bps,
                    "slippage_bps": p.slippage_bps,
                    "flat_execution_charge_bps": p.fee_bps + p.slippage_bps,
                    "cost_basis": "component_breakdown",
                    **({"slippage_tiers": [tier.model_dump(mode="json") for tier in p.slippage_tiers], "slippage": describe_tiers(p.slippage_tiers, p.slippage_bps)} if p.slippage_tiers else {}),
                    "price_slippage_bps": p.execution.price_slippage_bps,
                    "min_fee": p.min_fee,
                    "sell_tax_model": p.sell_tax,
                    "sell_tax_bps": p.sell_tax_bps,
                    "sell_tax": describe_sell_tax(p.sell_tax, p.sell_tax_bps),
                    "impact_cost": p.execution.impact_cost,
                    "impact_model": p.execution.impact_model,
                    "impact_calibration": p.execution.impact_calibration,
                    "execution_delay_bars": p.execution.execution_delay_bars,
                }
            sell_tax_model = ex.get("sell_tax") or (fp or {}).get("sell_tax") or p.sell_tax
            sell_tax_bps = float(ex["sell_tax_bps"]) if ex.get("sell_tax_bps") is not None else float((fp or {}).get("sell_tax_bps", p.sell_tax_bps))
            price_slippage_bps = float(ex["price_slippage_bps"]) if ex.get("price_slippage_bps") is not None else float(p.execution.price_slippage_bps)
            impact_cost = float(ex["impact_cost"]) if ex.get("impact_cost") is not None else float(p.execution.impact_cost)
            impact_model = str(ex.get("impact_model") or ((fp or {}).get("execution") or {}).get("impact_model") or p.execution.impact_model)
            impact_calibration = str(ex.get("impact_calibration") or ((fp or {}).get("execution") or {}).get("impact_calibration") or p.execution.impact_calibration)
            execution_delay_bars = int(ex["execution_delay_bars"]) if ex.get("execution_delay_bars") is not None else int(((fp or {}).get("execution") or {}).get("execution_delay_bars", p.execution.execution_delay_bars))
            min_fee = float(ex["min_fee"]) if ex.get("min_fee") is not None else float((fp or {}).get("min_fee", p.min_fee))
            flat_charge = float(ex["flat_execution_charge_bps"]) if ex.get("flat_execution_charge_bps") is not None else None
            fee_bps: float | None
            slippage_bps: float | None
            if ex.get("fee_bps") is not None and ex.get("slippage_bps") is not None:
                fee_bps = float(ex["fee_bps"])
                slippage_bps = float(ex["slippage_bps"])
                if flat_charge is not None and abs((fee_bps + slippage_bps) - flat_charge) > 1e-9:
                    fee_bps = None
                    slippage_bps = None
                    cost_basis = "flat_execution_charge"
                else:
                    flat_charge = flat_charge if flat_charge is not None else fee_bps + slippage_bps
                    cost_basis = "component_breakdown"
            elif fp is not None and fp.get("fee_bps") is not None and fp.get("slippage_bps") is not None:
                proto_fee = float(fp["fee_bps"])
                proto_slip = float(fp["slippage_bps"])
                if flat_charge is not None and abs((proto_fee + proto_slip) - flat_charge) > 1e-9:
                    fee_bps = None
                    slippage_bps = None
                    cost_basis = "flat_execution_charge"
                else:
                    fee_bps = proto_fee
                    slippage_bps = proto_slip
                    flat_charge = flat_charge if flat_charge is not None else fee_bps + slippage_bps
                    cost_basis = "component_breakdown"
            elif flat_charge is not None:
                if abs((p.fee_bps + p.slippage_bps) - flat_charge) <= 1e-9:
                    fee_bps = p.fee_bps
                    slippage_bps = p.slippage_bps
                    cost_basis = "component_breakdown"
                else:
                    fee_bps = None
                    slippage_bps = None
                    cost_basis = "flat_execution_charge"
            else:
                fee_bps = p.fee_bps
                slippage_bps = p.slippage_bps
                flat_charge = p.fee_bps + p.slippage_bps
                cost_basis = "component_breakdown"

            raw_tiers = ex.get("slippage_tiers") if "slippage_tiers" in ex else ((fp or {}).get("slippage_tiers") if fp and "slippage_tiers" in fp else [tier.model_dump(mode="json") for tier in p.slippage_tiers])
            tier_models = [SlippageTier.model_validate(item) for item in (raw_tiers or [])]
            mismatch = (
                cost_basis == "flat_execution_charge"
                or sell_tax_model != p.sell_tax
                or abs(sell_tax_bps - float(p.sell_tax_bps)) > 1e-9
                or abs(price_slippage_bps - float(p.execution.price_slippage_bps)) > 1e-9
                or abs(impact_cost - float(p.execution.impact_cost)) > 1e-9
                or abs(min_fee - float(p.min_fee)) > 1e-9
                or (fee_bps is not None and (abs(fee_bps - float(p.fee_bps)) > 1e-9 or abs((slippage_bps or 0.0) - float(p.slippage_bps)) > 1e-9))
            )
            resolved: dict = {
                "fee_bps": fee_bps,
                "slippage_bps": slippage_bps,
                "flat_execution_charge_bps": flat_charge,
                "cost_basis": cost_basis,
                **({"slippage_tiers": [tier.model_dump(mode="json") for tier in tier_models], "slippage": describe_tiers(tier_models, slippage_bps if slippage_bps is not None else 0.0)} if tier_models else {}),
                "price_slippage_bps": price_slippage_bps,
                "min_fee": min_fee,
                "sell_tax_model": sell_tax_model,
                "sell_tax_bps": sell_tax_bps,
                "sell_tax": describe_sell_tax(sell_tax_model, sell_tax_bps),
                "impact_cost": impact_cost,
                "impact_model": impact_model,
                "impact_calibration": impact_calibration,
                "execution_delay_bars": execution_delay_bars,
            }
            if mismatch:
                resolved["protocol_mismatch"] = True
            return resolved

        # Cap displayed data coverage to `search_end` on search-only reports (0 holdout uses, no acceptance/afterwards)
        # so the top bar and setup card never flash future sealed holdout dates above the fold (SD-P1-OBS-06).
        search_only_capped = (
            acceptance is None
            and afterwards is None
            and int((holdout_budget or {}).get("m_holdout") or 0) == 0
            and bool(p.search_end)
        )
        catalog_end = meta.get("end")
        effective_data_end = (
            min(str(catalog_end), str(p.search_end))
            if (search_only_capped and catalog_end)
            else catalog_end
        )
        base.update(
            afterwards=afterwards,
            holdout_history=holdout_history,
            holdout_budget=holdout_budget,
            featured_run=featured,
            featured_reason=featured_reason,
            **({"stage_d_warnings": stage_d_warnings} if stage_d_warnings else {}),
            **({"stage_d_warning_items": stage_d_warning_items} if stage_d_warning_items else {}),
            **({"holdout_followed": holdout_followed} if holdout_followed else {}),
            setup={
                "data": {
                    "name": meta["source"].get("name"),
                    "source": {"kind": meta["source"].get("kind"), "clock": meta["source"].get("clock"), "derived": {"field": meta["source"]["derived"].get("field")} if isinstance(meta["source"].get("derived"), dict) and meta["source"]["derived"].get("field") else None},
                    "simulated": meta["source"].get("kind") == "simulated",
                    "instruments": len(meta["instruments"]),
                    "start": meta["start"],
                    "end": effective_data_end,
                    "effective_end": effective_data_end,
                    "catalog_end": catalog_end,
                    "search_capped": search_only_capped,
                    "frequency": f"{clock.get('compression', 1)}-minute" if clock.get("timeframe") == "minute" else "daily",
                    "limitations": meta["source"].get("limitations", []),
                },
                "universe": filters or ["All instruments"],
                "windows": {"train_end": p.train_end, "search": [p.search_start, p.search_end], "acceptance": [p.accept_start, p.accept_end]},
                "costs": _resolved_setup_costs(),
                "execution": {"price": p.execution.price, "initial_cash": p.initial_cash, "volume_participation": p.execution.volume_participation, "impact_model": p.execution.impact_model, "impact_calibration": p.execution.impact_calibration, "execution_delay_bars": p.execution.execution_delay_bars, "trade_unit": p.trade_unit, "max_weight": p.max_weight, "investment": investment_target(p), "price_limits": p.price_limits, "limit_threshold": p.limit_threshold, "settlement": "T+1" if p.region == "cn" else "T+0",
                    # Runs made before price limits were enforced carry no record of them; the report says so.
                    "limits_enforced": None if featured_execution is None else "price_limits" in featured_execution},
                "horizon": p.horizon,
                "objective": objective,
                "semantics": measurement(request, meta),
                **({"economic_thesis": thesis.model_dump(mode="json")} if thesis is not None else {}),
            },
            runs=runs,
            # What the runs are measured against, stated for the study: a report with no featured run still says it.
            reference=measured_against(next(iter(receipts.values()))) if receipts else None,
            acceptance=acceptance,
            selection=selection,
            budget={
                "experiments": request.budget.experiments,
                "used": task["experiments"],
                # What the experiments were and how each ended, so a reader can tell them apart and count the failures.
                "runs": [
                    dict(row)
                    for row in self.store.db.execute(
                        "SELECT purpose, status, COUNT(*) AS count FROM runs WHERE task_id=? AND split='search' AND purpose != 'stress' GROUP BY purpose, status ORDER BY purpose, status",
                        (study_id,),
                    )
                ],
            },
        )
        return base

    def stop(self, study_id: str, state: str, reason: str) -> dict:
        """Record why work stopped. Paused studies can begin again; the others are terminal."""
        if state not in {"paused", "cancelled", "failed", "budget_exhausted"}:
            raise Refusal("study_stop_state", state)
        task = self.store.task(study_id)
        if task["state"] in TERMINAL:
            return self.describe(study_id)
        self.store.update_task(study_id, state=state, stop=2 if state == "paused" else 1)
        if state != "paused":
            self.store.mark_study_abandoned_trials(
                study_id,
                status="cancelled" if state == "cancelled" else "abandoned",
            )
        self.store.event(study_id, "stopped", {"state": state, "detail": reason[:1000]})
        return self.describe(study_id)

    def _check_grants(self, study_id):
        """Feature grants are fixed at admission; a later engine configuration neither widens nor narrows them."""
        if set(self._admission(study_id)["features"]) != set(self.app.registry.enabled):
            raise Refusal("task_grants_changed", "Run a study with the feature grants it was admitted with")

    def saved_strategies(self, study_id: str) -> list[dict]:
        """Every strategy candidate this study proposed, with where it stands for the user."""
        standing = {"draft": "waiting", "adopted": "adopted", "rejected": "declined", "superseded": "replaced"}
        found = []
        for row in self.store.db.execute("SELECT id, asset_id, parent, state, body FROM proposals WHERE task_id=? ORDER BY created", (study_id,)):
            asset = json.loads(row["body"])["asset"]
            if asset["kind"] == "strategy":
                found.append({"proposal_id": row["id"], "strategy": row["asset_id"], "name": asset["name"], "state": standing.get(row["state"], row["state"]), "is_update": row["parent"] is not None})
        return found

    def works_on(self, study_id: str) -> list[dict]:
        """The strategies a study was admitted with, each with the number of the version it started from (oldest first)."""
        found = []
        for item in self.bound(study_id, "strategy"):
            versions = [entry["version"] for entry in reversed(self.app.assets.history(item["id"])["versions"])]
            found.append({"strategy": item["id"], "name": item["asset"]["name"], "version": versions.index(item["version"]) + 1 if item["version"] in versions else None})
        return found

    def bound(self, study_id: str, kind: str | None = None) -> list[dict]:
        """The exact asset versions a study was admitted with (`kind` keeps one kind): what it ran and what it improves."""
        return [item for item in self._admission(study_id)["bound_assets"] if kind is None or item["asset"]["kind"] == kind]

    def _admission(self, study_id):
        for event in self.store.events(study_id, kinds=("admitted",)):
            return event["body"]
        raise Refusal("task_admission", "Missing admission record")

    def _recorded(self, study_id, call_id):
        rows = self.store.db.execute(
            "SELECT kind,body FROM events WHERE task_id=? AND kind IN ('tool_result','tool_error') "
            "AND json_extract(body,'$.call_id')=? ORDER BY seq DESC LIMIT 1",
            (study_id, call_id),
        ).fetchone()
        if rows is None:
            return None
        body = json.loads(rows["body"])
        if rows["kind"] == "tool_error":
            raise Refusal(body["code"], body["detail"])
        return body["result"]


class StudyAdapter:
    """Studies for the retrieval core (§69.3): every study but replays, versioned by its state and conclusion. Its
    question, objective and conclusion are matched."""

    kind = "study"

    def __init__(self, studies):
        self.studies = studies

    def versions(self):
        rows = self.studies.app.store.db.execute(f"SELECT id, state, answer FROM tasks WHERE {NOT_REPLAY}")
        return {row["id"]: f"{row['state']}:{digest(row['answer'] or '')[:12]}" for row in rows}

    def document(self, document_id):
        from raqs.retrieval import Chunk, Document

        row = self.studies.row(document_id)
        state = self.studies.app.store.db.execute("SELECT state, answer, created FROM tasks WHERE id=?", (document_id,)).fetchone()
        chunks = (Chunk("title", row["title"], {"study": document_id}), Chunk("summary", row["objective"] or "", {"study": document_id}), Chunk("text", row["verdict"] or "", {"study": document_id}))
        return Document("study", document_id, f"{state['state']}:{digest(state['answer'] or '')[:12]}", row["title"], chunks, state["created"])
