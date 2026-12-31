"""Immutable snapshots of explicitly selected task experiences, without final evidence."""

from __future__ import annotations

import json
import re

from raqs.contracts import Refusal, TaskRequest
from raqs.evidence import read_dataset


def _references(value):
    if isinstance(value, dict):
        for item in value.values():
            yield from _references(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _references(item)
    elif isinstance(value, str) and re.fullmatch(r"art-[a-f0-9]+(?::[^\s]+)?", value):
        yield value.partition(":")[0]


def capture(store, datasets, request):
    snapshots, allowed, cutoffs = [], set(), {}
    for key in request.source_tasks:
        task, events = store.task(key), store.events(key)
        admission = next((e["body"] for e in events if e["kind"] == "admitted"), None)
        if admission is None:
            raise Refusal("experience_admission", "Source task has no complete admission record")
        if admission.get("evidence_scope", "search") == "accept":
            raise Refusal("sealed_experience", "Independent acceptance tasks are not learning input")
        if task["state"] not in {"completed", "failed", "budget_exhausted", "cancelled"}:
            raise Refusal(
                "experience_unfinished", "Select a terminal task; running work is not frozen experience"
            )
        from raqs.research import effective_request

        original = effective_request(store, key)
        inherited = set(admission.get("source_artifacts", []))
        proposed = set(_references(events)) | set(getattr(original, "report_ids", ())) | inherited
        proposed |= {r["id"] for r in store.db.execute("SELECT id FROM artifacts WHERE task_id=?", (key,))}
        grants = []
        for ref in sorted(proposed):
            try:
                meta = store.artifact_meta(ref)
            except Refusal:
                continue
            if meta["scope"] in ("accept", "track") or meta["kind"] in (
                "strategy_comparison",
                "cohort_sealed",
                "published_study_report",
            ):
                continue
            if meta["task_id"] not in (None, key) and ref not in inherited:
                continue
            if (
                meta["kind"] == "report"
                and ref not in getattr(original, "report_ids", ())
                and ref not in inherited
            ):
                continue
            store.artifact(ref, allow_track=False)  # Verify immutable source integrity without acceptance/track access.
            grants.append(ref)
        allowed.update(grants)
        data = None
        if isinstance(original, TaskRequest):
            cutoff = original.protocol.search_end
            cutoffs[original.dataset] = min(cutoffs.get(original.dataset, cutoff), cutoff)
            data = read_dataset(datasets, original.dataset, cutoff)
        for dataset, cutoff in admission.get("source_datasets", {}).items():
            cutoffs[dataset] = min(cutoffs.get(dataset, cutoff), cutoff)
        sealed_runs = {
            r["id"]
            for r in store.db.execute("SELECT id FROM runs WHERE task_id=? AND split IN ('accept','track')", (key,))
        }
        trace = [
            {"seq": e["seq"], "kind": e["kind"], "body": e["body"]}
            for e in events
            if e["kind"] not in {"admitted", "runtime_invoke"}
            and e["body"].get("split") not in ("accept", "track")
            and e["body"].get("run_id") not in sealed_runs
        ]
        # Use an explicit safe non-OOS whitelist for strategy proposals embedded in experience traces (W3-RQ5-P0-02),
        # stripping rationale/notes/comparison/measured/test/acceptance so sealed OOS metrics can never leak.
        _SAFE_STRATEGY_PROPOSAL_KEYS = ("asset", "distinct_from")
        candidates = []
        for r in store.db.execute("SELECT * FROM proposals WHERE task_id=?", (key,)):
            pbody = json.loads(r["body"])
            if isinstance(pbody, dict):
                pkind = (pbody.get("asset") or {}).get("kind") if isinstance(pbody.get("asset"), dict) else None
                if pkind == "strategy":
                    pbody = {k: pbody[k] for k in _SAFE_STRATEGY_PROPOSAL_KEYS if k in pbody}
            candidates.append({"id": r["id"], "asset_id": r["asset_id"], "parent": r["parent"], "body": pbody})
        snapshots.append(
            {
                "source_task": key,
                "request": original.model_dump(),
                "initial_request": task["request"],
                "state": task["state"],
                "runtime": task["runtime"],
                "source_version": admission.get("source_version"),
                "source_bundle_sha256": admission.get("source_bundle_sha256"),
                "available_capabilities": admission.get("tool_catalog"),
                "assets": admission["bound_assets"],
                "resources": admission.get("resource_bindings", []),
                "data": data,
                "counts": {k: task[k] for k in ("turns", "experiments", "expert_calls")},
                "answer": task["answer"],
                "source_artifacts": grants,
                "proposals": candidates,
                "trace": trace,
                "event_watermark": trace[-1]["seq"] if trace else 0,
            }
        )
    _FORBIDDEN_EXPERIENCE_KINDS = frozenset({
        "strategy_comparison",
        "cohort_sealed",
        "published_study_report",
    })
    for ref in (*request.feedback_refs, *request.protect_refs):
        meta = store.artifact_meta(ref)
        if meta.get("scope") in ("accept", "track") or meta.get("kind") in _FORBIDDEN_EXPERIENCE_KINDS:
            raise Refusal(
                "sealed_experience",
                f"Sealed or tracking artifact ({meta.get('kind')}/{meta.get('scope')}) cannot be granted to experience",
            )
        store.artifact(ref, allow_track=False)
        owner = meta["task_id"]
        if owner:
            admission = next((e["body"] for e in store.events(owner) if e["kind"] == "admitted"), {})
            if admission.get("evidence_scope") in ("accept", "track"):
                raise Refusal("sealed_experience", "Acceptance or tracking task outputs are not implicit feedback grants")
        allowed.add(ref)
    return snapshots, sorted(allowed), cutoffs
