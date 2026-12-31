"""Finding 69 on real data (report-quality round 9, platform design §49.13 plan item 6): the runs that failed on real
SSE 50 history are run again on this code, as they were admitted, on a copy of the workspace they failed in.

Round 9's q3 set min_investment 0.8 and max_investment 0.95 on top_k portfolios; four of eight failed with
`engine_failed: KeyError (date, instrument)` in the allocation audit, where a held stock had no bar that day. Each run
must now complete, keep the stock it held, mark it with the price it carried and count it in the audit, and pass
reconciliation. The other runs of that workspace that failed inside the engine are run again too, and reported.

Skipped unless RAQS_F69_ROOT names a copy of the workspace (never the original: running adds runs to its store).
RAQS_F69_OUT, when set, receives what each run returned.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from raqs.allocation import effective_constraints
from raqs.app import App
from raqs.audit import reconcile
from raqs.contracts import Candidate, Protocol, Settings

ROOT = os.environ.get("RAQS_F69_ROOT")
pytestmark = pytest.mark.skipif(not ROOT, reason="RAQS_F69_ROOT names a copy of the round-9 q3 workspace")

FEATURES = frozenset({"research", "optimization", "evolution", "collaboration", "model_training", "sealed_evaluation"})


@pytest.fixture(scope="module")
def app():
    value = App(Path(ROOT), Settings(enabled=FEATURES))
    yield value
    value.close()


def failed(app, error: str):
    return [dict(row) for row in app.store.db.execute("SELECT * FROM runs WHERE status='failed' AND error LIKE ? ORDER BY created", (f"{error}%",)).fetchall()]


def run_again(app, row):
    protocol = Protocol.model_validate(json.loads(row["protocol"]))
    candidate = Candidate.model_validate(json.loads(row["candidate"]))
    window = tuple(json.loads(row["window"])) if row["window"] else None
    done = app.engine.run(row["task_id"], row["dataset"], protocol, candidate, split=row["split"], purpose=row["purpose"], window=window)
    return protocol, candidate, app.store.artifact(done["artifact_id"])


def keep(name: str, value) -> None:
    out = os.environ.get("RAQS_F69_OUT")
    if out:
        Path(out).mkdir(parents=True, exist_ok=True)
        (Path(out) / f"{name}.json").write_text(json.dumps(value, indent=1, default=str))


def test_constrained_runs_over_a_missing_bar_complete_with_a_sound_audit_and_reconcile(app):
    rows = failed(app, "engine_failed: KeyError")
    assert len(rows) == 4, [row["error"] for row in rows]
    for row in rows:
        day, code = json.loads(row["error"].split("KeyError: ", 1)[1].replace("(", "[").replace(")", "]").replace("'", '"'))
        protocol, candidate, receipt = run_again(app, row)
        # The bounds in force: the user's envelope and the candidate's own, as the audit reads them.
        constraints = effective_constraints(candidate, protocol)
        held = next(item for item in receipt["positions"] if item["date"] == day)
        frame = app.datasets.frame(row["dataset"], through=protocol.search_end)
        bar = frame[(frame.date == day) & (frame.instrument == code)]
        audit = receipt["allocation_audit"]
        observed = next((item for item in audit["observations"] if item["date"] == day), None)
        checks = reconcile(receipt, app.datasets)["checks"]
        keep(row["id"], {
            "error_before": row["error"],
            "candidate": candidate.model_dump(),
            "constraints": constraints.model_dump() if constraints else None,
            "missing": {"date": day, "instrument": code, "bar_rows": len(bar), "held": code in held["stocks"], "holding": held["stocks"].get(code)},
            "audit": {"compliant": audit.get("compliant"), "breaches": audit.get("breaches"), "scope": audit.get("scope"), "that_day": observed},
            "metrics": receipt.get("metrics"),
            "reconcile": checks,
        })
        assert len(bar) == 0, f"{code} has no bar on {day}"
        assert code in held["stocks"], f"{code} is still held on {day}"
        assert observed is not None, "the day is in the audit"
        tolerance = constraints.investment_tolerance + 1e-6
        assert (constraints.min_investment or 0) - tolerance <= observed["investment"] <= (constraints.max_investment if constraints.max_investment is not None else 1) + tolerance, observed
        assert all(checks.values()), {key: value for key, value in checks.items() if not value}


def test_other_engine_failures_of_that_workspace_run_again(app):
    rows = failed(app, "engine_failed: TypeError")
    outcomes = []
    for row in rows:
        try:
            _, _, receipt = run_again(app, row)
            outcomes.append({"run": row["id"], "before": row["error"], "now": "completed", "reconcile": reconcile(receipt, app.datasets)["checks"] if receipt.get("split") == "search" else None})
        except Exception as error:  # noqa: BLE001 - what it fails with is the reading
            outcomes.append({"run": row["id"], "before": row["error"], "now": f"{type(error).__name__}: {str(error)[:400]}"})
    keep("other-failures", outcomes)
    assert all(item["now"] == "completed" for item in outcomes), outcomes
