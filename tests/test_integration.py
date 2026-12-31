import pytest
from conftest import admit

from raqs.contracts import Refusal

pytestmark = pytest.mark.engine


def test_search_engine_artifact_consumption_and_final_boundary(app, research_request):
    study = admit(app, research_request)
    study.call("data.describe")
    search = study.call(
        "optimize.search",
        {
            "expression_template": "$close/Ref($close,{window})-1",
            "parameters": {"window": [3, 9]},
            "candidate": {"top_k": 2},
            "max_candidates": 2,
        },
    )
    best = next(r for r in search["candidates"] if r["run_id"] == search["best_run_id"])
    fills = study.call("artifact.read", {"artifact_id": best["artifact_id"], "section": "orders"})
    assert fills["content"], "the best candidate's actual fills are readable"
    record = study.finish(
        "Search and actual fills inspected; final evaluation is separate.",
        [search["artifact_id"], best["artifact_id"]],
        candidate_run=best["run_id"],
    )
    assert record["state"] == "completed"
    experiments = list(app.store.db.execute("SELECT * FROM runs WHERE task_id=?", (study.id,)))
    assert len(experiments) == 2 and all(r["status"] == "completed" for r in experiments)
    assert experiments[0]["candidate"] != experiments[1]["candidate"]
    other = next(row["id"] for row in experiments if row["id"] != best["run_id"])
    with pytest.raises(Refusal, match="candidate_unfrozen"):
        app.evaluate(study.id, other)
    final = app.evaluate(study.id, best["run_id"])
    with pytest.raises(Refusal, match="sealed_evidence"):
        app.store.artifact(final["artifact_id"], task_id=study.id)
    with pytest.raises(Refusal, match="accept_already_used"):
        app.evaluate(study.id, best["run_id"])


def test_objective_and_cost_cannot_be_injected_as_tool_arguments(app, research_request):
    study = admit(app, research_request)
    with pytest.raises(Refusal, match="tool_arguments"):
        study.call("backtest.run", {"candidate": {"name": "x", "expression": "$close"}, "fee_bps": 0})
    assert app.store.db.execute("SELECT count(*) FROM runs").fetchone()[0] == 0
    assert study.task["experiments"] == 0
