"""Universe and factor research reuse the data, engine and evidence owners."""

from collections import Counter

from raqs.capabilities.experiments import run
from raqs.contracts import Refusal, RegressionDiagnosticSpec
from raqs.factors import PROJECTION_TABLES, paired_ic, project_diagnostics
from raqs.tools import ON_DEMAND, Tool, object_schema
from raqs.universe import select


def universe_inspect(ctx, date=None):
    date = date or ctx.request.protocol.search_start
    frame = ctx.datasets.frame(ctx.request.dataset, through=ctx.request.protocol.search_end)
    if date not in set(frame.date):
        raise Refusal("universe_date", "Select an observed date within the granted search boundary")
    meta = ctx.datasets.metadata(ctx.request.dataset)
    pool = select(
        frame,
        ctx.datasets.pit_attributes(ctx.request.dataset),
        ctx.request.protocol.universe,
        ctx.request.protocol.region,
        metadata=meta,
    )
    rows = pool[pool.date == date].to_dict("records")
    rows = [
        {key: None if isinstance(value, float) and value != value else value for key, value in row.items()}
        for row in rows
    ]
    from raqs.evidence import sanitize_dataset_source
    from raqs.universe import dataset_clock_context

    cut_region, cut_clock = dataset_clock_context(meta, frame, region=ctx.request.protocol.region)
    visible_instruments = sorted(frame["instrument"].unique().tolist()) if len(frame) else []
    sanitized_source = sanitize_dataset_source(
        meta["source"],
        str(ctx.request.protocol.search_end),
        visible_instruments,
        region=cut_region,
        clock=cut_clock,
    )
    body = {
        "date": date,
        "definition": ctx.request.protocol.universe.model_dump(),
        "rows": rows,
        "dataset": ctx.request.dataset,
        "source": sanitized_source,
        "meaning": "Eligibility at the regional close, not a guarantee of next-open execution",
    }
    ref = ctx.store.put(body, kind="universe_snapshot", task_id=ctx.task_id, refs=[ctx.request.dataset])
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "date": date,
        "eligible": sum(r["eligible"] for r in rows),
        "observations": len(rows),
        "exclusions": dict(Counter(reason for r in rows for reason in r["reasons"])),
        "preview": rows[:20],
        "available_sections": ["rows", "definition", "source"],
    }


def analyze(ctx, candidate=None, candidate_ref=None, overrides=None):
    return run(ctx, candidate, purpose="factor", candidate_ref=candidate_ref, overrides=overrides)


def _diagnostics(ctx, artifact_id):
    """A search receipt's factor diagnostics, projected once: the projection and its reference."""
    receipt = ctx.evidence(artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if meta["kind"] == "factor_projection" and receipt.get("split") == "search":
        return receipt, artifact_id
    if (
        meta["kind"] not in {"backtest", "factor_analysis", "authorized_run_projection"}
        or receipt.get("split") != "search"
    ):
        raise Refusal("factor_scope", "Select an authorized search factor/backtest receipt or factor projection")
    body = project_diagnostics(receipt, artifact_id, meta["sha256"])
    return body, ctx.store.put(body, kind="factor_projection", task_id=ctx.task_id, refs=[artifact_id])


def _authorized_task_id(ctx, artifact_id):
    meta = ctx.store.artifact_meta(artifact_id)
    if meta.get("task_id") in (None, ctx.task_id):
        return ctx.task_id
    return None


def inspect(ctx, artifact_id, against=None):
    body, ref = _diagnostics(ctx, artifact_id)
    # Two signals compared on the days both measured, so a claim that one predicts better carries its uncertainty.
    if against:
        other_body, _ = _diagnostics(ctx, against)
        t_first = _authorized_task_id(ctx, artifact_id)
        t_second = _authorized_task_id(ctx, against)
        task_scope = ctx.task_id if (t_first == ctx.task_id and t_second == ctx.task_id) else None
        paired = {
            "against": {
                "artifact_id": against,
                "differences": paired_ic(
                    body,
                    other_body,
                    store=ctx.store,
                    first_ref=artifact_id,
                    second_ref=against,
                    task_id=task_scope,
                    acceptance=False,
                ),
            }
        }
    else:
        paired = {}
    panel_rows = int(body["panel_rows"]) if "panel_rows" in body else len(body.get("panel") or [])
    return {
        **paired,
        "artifact_id": ref,
        "evidence_ref": ref,
        "source_ref": artifact_id,
        "summary": body["summary"],
        "horizon_inference": body["horizon_inference"],
        "inference_definition": body["inference_definition"],
        "feature_names": body["feature_names"],
        "panel_rows": panel_rows,
        "available_sections": [
            key for key in (*PROJECTION_TABLES, "training", "units", "limitations") if key in body
        ],
    }


def regress(ctx, artifact_id, specification=None):
    from raqs.regressions import diagnose

    receipt = ctx.evidence(artifact_id)
    meta = ctx.store.artifact_meta(artifact_id)
    if meta["kind"] in {"backtest", "factor_analysis", "authorized_run_projection"}:
        data = project_diagnostics(receipt, artifact_id, meta["sha256"])
    elif meta["kind"] == "factor_projection" and receipt.get("split") == "search":
        data = receipt
    else:
        raise Refusal("regression_scope", "Select an authorized factor or backtest diagnostic receipt")
    if data.get("split") != "search":
        raise Refusal("regression_scope", "Only granted search diagnostics are available")
    dataset_id = receipt.get("dataset") or data.get("dataset")
    dataset_meta = ctx.datasets.metadata(dataset_id) if dataset_id else None
    result = {
        **diagnose(
            data,
            specification or {},
            metadata=dataset_meta,
            store=ctx.store,
            artifact_id=artifact_id,
            task_id=_authorized_task_id(ctx, artifact_id),
            acceptance=False,
        ),
        "source_ref": artifact_id,
        "input_sha256": meta["sha256"],
    }
    ref = ctx.store.put(result, kind="factor_regression", task_id=ctx.task_id, refs=[artifact_id])
    return {
        "artifact_id": ref,
        "evidence_ref": ref,
        "summary": result["summary"][:20],
        "observations": result["observations"],
        "status_counts": result["status_counts"],
        "available_sections": ["summary", "coefficients", "fits", "vif", "definitions", "limitations"],
    }


def _through(ctx) -> str | None:
    """A study sees the library as its search window allows: nothing measured after it, and no out-of-sample record."""
    if ctx.scope == "study":
        return ctx.request.protocol.search_end
    campaign = ctx.actions.improvement.researching(ctx)
    return campaign["search_end"] if campaign else None


def _headline(evaluation: dict | None) -> dict | None:
    if not evaluation:
        return None
    metrics = evaluation["metrics"]
    return {
        "measured": "alone" if evaluation["kind"] == "full" else "inside a combined signal",
        "family": evaluation["family"],
        "window": evaluation["window"],
        "horizon": evaluation["horizon"],
        **{key: metrics.get(key) for key in ("ic", "rank_ic", "icir", "ic_confidence_lower", "ic_confidence_upper", "ic_adjusted_p_value", "group_spread", "coverage") if metrics.get(key) is not None},
        "simulated": evaluation["simulated"],
        "studies": evaluation["studies"],
    }


def find_factors(ctx, query=None, dataset=None, measured=None, limit=10):
    found = ctx.actions.factors.find(query=query, dataset=dataset, measured=measured, limit=limit, through=_through(ctx))
    return {
        "factors": [
            {
                "factor_id": item["id"],
                "name": item["name"],
                "definition": item["definition"],
                **({"processing": [step["kind"] for step in item["processing"]]} if item["processing"] else {}),
                "headline": _headline(item["headline"]),
                "evaluations": item["evaluated"],
                "studies": item["studies"],
                "strategies_using": item["strategies"],
                **({"since_evaluation": item["since"]} if item.get("since") else {}),
            }
            for item in found["factors"]
        ],
        "total": found["total"],
        "note": "Each factor is one feature's definition with its preprocessing; equal definitions are one factor. Reuse what was measured instead of measuring it again; an earlier evaluation on the same data counts as a trial when you select among results.",
    }


def read_factor(ctx, factor_id, measure_since=False):
    factors = ctx.actions.factors
    if measure_since:
        if ctx.scope == "study":
            raise Refusal("factor_scope", "A study sees factors only up to its search window; measure them since their evaluation from the workspace")
        ctx.actions.improvement.require_search_visible(ctx, True)
        factors.track(factor_id, cancelled=ctx.cancelled)
    body = factors.read(factor_id, through=_through(ctx))
    return {**body, "evaluations": [{**item, "headline": _headline(item)} for item in body["evaluations"]]}


def audit_non_pit_industry(ctx, dataset=None):
    """Read-only PIT audit identifying historical runs affected by non-PIT industry snapshots (W3-Q-P1-03)."""
    from raqs.universe import audit_non_pit_industry_report

    report = audit_non_pit_industry_report(ctx.store, ctx.datasets)
    if dataset:
        completed = [r for r in report.get("completed_affected", []) if r.get("dataset") == dataset]
        incomplete = [r for r in report.get("incomplete_configured", []) if r.get("dataset") == dataset]
        unverifiable = [r for r in report.get("unverifiable_runs", []) if r.get("dataset") == dataset]
        affected = [r for r in report.get("affected_runs", []) if r.get("dataset") == dataset]
        return {
            "dataset": dataset,
            "completed_affected": completed,
            "completed_affected_count": len(completed),
            "incomplete_configured": incomplete,
            "incomplete_configured_count": len(incomplete),
            "unverifiable_runs": unverifiable,
            "unverifiable_count": len(unverifiable),
            "affected_runs": affected,
            "count": len(affected),
        }
    return report


def tools():
    from raqs.candidates import input_schema
    from raqs.contracts import ResearchDefinition
    from raqs.group_portfolios import run as group_portfolios
    from raqs.method_catalog import discover
    from raqs.recipes import build
    from raqs.research import define

    return [
        Tool(
            "factor.portfolios",
            "Run transaction-costed independent long-only quantile accounts for an authorized signal through the same Qlib execution, fees, holdings and risk audit. Consumes one numerical experiment per group; requires sufficient remaining budget. These diagnostic accounts are separate from normal strategy selection and sealed evaluation, and do not imply a funded long-short spread.",
            {
                **input_schema(),
                "properties": {
                    **input_schema()["properties"],
                    "groups": {"type": "integer", "minimum": 2, "maximum": 20},
                },
            },
            group_portfolios,
            kinds=frozenset({"research"}),
            deferred=ON_DEMAND,
        ),
        Tool(
            "research.define",
            "Prepare and freeze only task-authorized auto_fields before any numerical experiment. Use actual data/report evidence and explain the objective, horizon, universe and constraints. direction is the metric's optimization direction (maximize/minimize; auto follows the metric), not a factor's sign. Fixed costs, data grants, acceptance window and budgets cannot change; declared boundaries cannot be loosened. This is a one-time definition, not post-score retuning.",
            ResearchDefinition.model_json_schema(),
            define,
            kinds=frozenset({"research"}),
        ),
        Tool(
            "factor.recipe",
            "Build a reusable causal price/volume feature definition or Qlib Alpha158 OHLCV subset. No new data or experiment; returns candidate_ref so large feature sets need not be copied. VWAP is not invented; training still requires adequate history and mature samples.",
            object_schema(
                {
                    "recipe": {"enum": ["price_volume_core", "qlib_alpha158_ohlcv"]},
                    "windows": {
                        "type": "array",
                        "items": {"type": "integer", "minimum": 1, "maximum": 2520},
                        "minItems": 1,
                        "maxItems": 8,
                    },
                }
            ),
            build,
            kinds=frozenset({"research"}),
            deferred=ON_DEMAND,
        ),
        Tool(
            "research.methods",
            "Discover professional method families, supported losses/parameters, fitting requirements and limits before selecting a method. This is a catalog, not a mandated pipeline or an effectiveness claim.",
            object_schema(
                {
                    "family": {
                        "enum": [
                            "regression",
                            "transforms",
                            "composition",
                            "portfolio",
                            "diagnostics",
                            "processing",
                            "risk_models",
                            "recipes",
                            "benchmark_limits",
                        ]
                    },
                    "algorithm": {"type": "string"},
                }
            ),
            discover,
            kinds=frozenset({"research"}),
            inspection=True,
        ),
        Tool(
            "factor.regress",
            "Run cross-sectional factor-return or pooled multivariable regressions on an authorized existing factor panel. Optional historical controls and WLS; HC3/cluster covariance, Fama-MacBeth HAC summaries, VIF and Holm/FDR correction. No new prediction experiment, data retrieval or causal proof.",
            object_schema(
                {
                    "artifact_id": {"type": "string"},
                    "specification": RegressionDiagnosticSpec.model_json_schema(),
                },
                ("artifact_id",),
            ),
            regress,
            deferred=ON_DEMAND,
            inspection=True,
        ),
        Tool(
            "universe.inspect",
            "Inspect the frozen universe at one granted close-time date, with historical attribute versions and exclusion reasons. No extra data access or rule changes.",
            object_schema({"date": {"type": "string"}}),
            universe_inspect,
            kinds=frozenset({"research"}),
            deferred=ON_DEMAND,
            inspection=True,
        ),
        Tool(
            "dataset.audit_non_pit_industry",
            "Read-only audit checking whether historical runs on a dataset (or all datasets) were affected by non-PIT industry classifications.",
            object_schema({"dataset": {"type": "string"}}),
            audit_non_pit_industry,
            kinds=frozenset({"research", "workspace", "learning"}),
            deferred=ON_DEMAND,
            inspection=True,
        ),
        Tool(
            "factor.find",
            "Look up signals already measured, before measuring one: the factor library holds every feature any search run "
            "measured (deduplicated by its definition and preprocessing) and every checked custom method. Each row gives "
            "its definition, its headline evaluation (IC, RankIC, ICIR and its interval at a horizon, the data and window, "
            "the studies), how many evaluations and strategies it has and, from the workspace, how it held up since. "
            "query matches names, definitions and descriptions; dataset keeps those evaluated on its data family.",
            object_schema(
                {
                    "query": {"type": "string", "maxLength": 200},
                    "dataset": {"type": "string"},
                    "measured": {"type": "boolean", "description": "true: only factors with an evaluation; false: only those never evaluated"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 50},
                }
            ),
            find_factors,
            kinds=frozenset({"research", "learning", "workspace"}),
            inspection=True,
        ),
        Tool(
            "factor.read",
            "Read one factor (factor_id from factor.find): its definition with a custom method's code and checks, every "
            "evaluation with its study and runs, its values per snapshot, the strategies and studies using it and, from the "
            "workspace, its out-of-sample record and related factors. measure_since (workspace only) measures it on the days "
            "after its evaluation first, which may take a few minutes.",
            object_schema({"factor_id": {"type": "string", "pattern": "^factor-[0-9a-f]{16}$"}, "measure_since": {"type": "boolean"}}, ("factor_id",)),
            read_factor,
            kinds=frozenset({"research", "learning", "workspace"}),
            inspection=True,
        ),
        Tool(
            "factor.analyze",
            "Run a numerical factor study through the same Qlib worker as backtests, with frozen universe, ordered optional processors, mature labels and diagnostics; no trading. Consumes one experiment.",
            input_schema(),
            analyze,
            kinds=frozenset({"research"}),
        ),
        Tool(
            "factor.inspect",
            "Project an authorized search receipt's actual factor diagnostics, including full-period Pearson IC and Rank IC HAC uncertainty derived from saved horizon observations with their frozen lag (horizon_inference). Original measured summaries remain unchanged. Use artifact.read for paged IC, coverage, correlations, processing and source-indexed observations. With against (another search receipt), it adds how far this signal's daily IC and rank IC exceed the other's at each horizon, on the days both measured, and at the study's horizon also on the stocks both scored: the mean difference with a HAC t-statistic and 95% interval. No new experiment or market retrieval.",
            object_schema({"artifact_id": {"type": "string"}, "against": {"type": "string", "description": "Another search receipt's artifact id to compare signals with: daily IC differences on common days with each signal's own stocks (sample own), and at the study's horizon on the stocks both scored (sample common), each with a HAC 95% interval"}}, ("artifact_id",)),
            inspect,
            deferred=ON_DEMAND,
            inspection=True,
        ),
    ]
