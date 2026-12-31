import copy
import itertools
import os
from pathlib import Path

# Lock Apple Accelerate / BLAS thread pools to 1 BEFORE importing NumPy/SciPy to prevent multi-process
# thread oversubscription under xdist, and bound nested compute slots per xdist worker.
for _blas_var in (
    "VECLIB_MAXIMUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_blas_var, "1")
if os.environ.get("PYTEST_XDIST_WORKER"):
    os.environ.setdefault("RAQS_COMPUTE_WORKERS", "2")

import pytest  # noqa: E402

from raqs.app import App  # noqa: E402
from raqs.contracts import Candidate, Protocol, Settings, TaskRequest  # noqa: E402
from raqs.provenance import preserve_source  # noqa: E402
from tests._speedup_support import (  # noqa: E402
    cached_simulated_market,
    clone_clean_template,
    compute_repo_trust_fingerprint,
    freeze_sqlite_template,
    load_timings_manifest,
)

# Per-item LPT descending priority for cold-manifest fallback (measured from wave3-v13 straggler-report.json).
# Ensures the heaviest individual items launch first at t=0 under `--dist load` / `--dist worksteal` even
# when a brand-new candidate fingerprint fails closed on timings-manifest.v2.json (0 items dropped/skipped).
_HEAVY_ITEM_PRIORITY = {
    "tests/test_custom_layers_check.py::test_a_custom_transform_is_fitted_on_the_training_rows_only_and_its_rerun_gives_the_same_numbers": 0,
    "tests/test_improvement.py::test_budget_and_failures_end_a_campaign_and_the_user_pauses_resumes_and_stops_it": 1,
    "tests/test_custom_layers_check.py::test_custom_costs_of_zero_leave_a_run_as_it_is_and_a_charged_run_reruns_the_same": 2,
    "tests/test_custom_method_replay.py::test_a_next_version_with_its_own_custom_method_is_compared_with_a_custom_version_in_use": 3,
    "tests/test_custom_layers_check.py::test_tracking_replays_an_adopted_custom_model_as_it_was": 4,
    "tests/test_custom_methods.py::test_a_measurement_method_follows_a_strategy_adopted_from_its_study_and_nothing_else": 5,
    "tests/test_execution_universe.py::test_aqr_rb2_01_and_cx_ra_impact_qlib_cross_engine_parity_and_stress": 6,
    "tests/test_c3_optimizers.py::test_e2e_c3_optimizers_through_qlib_engine_audit_ledger_telemetry_and_2x_stress": 7,
    "tests/test_filing_alpha.py::test_filing_alpha_three_arm_incremental_study_with_negative_control": 8,
    "tests/test_c4a_quant_1c.py::test_c4_tdd_q06_qlib_vs_cerebro_six_scenario_parity": 9,
    "tests/test_campaign_boundaries.py::test_a_method_one_round_wrote_runs_in_the_rounds_after_it_and_nowhere_else": 10,
    "tests/test_strategy_rules.py::test_a_next_version_is_measured_beside_the_version_in_use_on_its_search_and_test_and_again_after_new_rules": 11,
    "tests/test_custom.py::test_a_method_that_looks_ahead_is_refused_with_the_first_changed_value": 12,
    "tests/test_speedup_guards_v12.py::test_collection_integrity_verifier_and_monotonic_comparator": 13,
    "tests/test_custom_methods.py::test_custom_costs_are_fixed_before_the_first_result_and_add_to_the_declared_costs_order_by_order[cerebro]": 14,
    "tests/test_wave3_closure.py::test_w3_rev5_p0_p1_p2_closure": 15,
    "tests/test_question_lines.py::test_a_question_with_two_controls_finds_only_what_beats_each_of_them": 16,
    "tests/test_custom.py::test_a_factor_is_no_snapshot_of_its_data_but_a_look_through_it_is_a_look_at_that_data": 17,
    "tests/test_custom_methods.py::test_ra_v2_02_custom_universe_keeps_frozen_benchmark_invariant_on_qlib_and_cerebro": 18,
    "tests/test_factor_library.py::test_a_custom_method_keeps_its_code_and_is_computed_again_on_newer_data": 19,
    "tests/test_campaign_archive.py::test_after_new_costs_the_finish_measures_its_best_again_and_proposes_on_the_test": 20,
    "tests/test_qlib_zygote.py::test_qlib_zygote_fault_injection_nonzero_sigkill_and_cold_fallback": 21,
    "tests/test_improvement.py::test_a_campaign_runs_rounds_from_its_archive_and_looks_at_the_test_once_when_it_finishes": 22,
    "tests/test_improvement.py::test_a_campaign_proposes_a_version_that_holds_on_its_test_and_adopting_it_puts_it_in_use": 23,
    "tests/test_workspace.py::test_a_study_of_an_adopted_strategy_proposes_its_next_version_against_the_version_in_use": 24,
    "tests/test_custom_methods.py::test_custom_costs_are_fixed_before_the_first_result_and_add_to_the_declared_costs_order_by_order[auto]": 25,
    "tests/test_wave3_closure.py::test_q03_q07_q08_q11_real_engine_search_reconcile_holdout_budget_stress_and_cache_revoke": 26,
    "tests/test_wave3_closure.py::test_w3_rev6_strategy_rules_cohorts_and_us_resources": 27,
    "tests/test_custom_method_replay.py::test_a_custom_universe_run_again_from_scratch_gives_the_same_numbers": 28,
    "tests/test_custom_method_replay.py::test_a_custom_rank_step_run_again_from_scratch_gives_the_built_in_rank_s_numbers": 29,
}

# Schedule long-running files first for xdist LPT balance (0 items dropped/skipped).
# Ranked strictly by measured wave3-v13 total file duration so cold-manifest fallback starts heavy tails at t=0.
_HEAVY_TAIL_PRIORITY = {
    "test_custom_methods.py": 0,
    "test_custom_layers_check.py": 1,
    "test_improvement.py": 2,
    "test_round_measurement_quotas.py": 3,
    "test_wave3_closure.py": 4,
    "test_custom.py": 5,
    "test_engine.py": 6,
    "test_custom_method_replay.py": 7,
    "test_workspace.py": 8,
    "test_strategy_rules.py": 9,
    "test_selection_and_ledger.py": 10,
    "test_question_lines.py": 11,
    "test_cohorts.py": 12,
    "test_c3_optimizers.py": 13,
    "test_execution_universe.py": 14,
    "test_campaign_archive.py": 15,
    "test_campaign_boundaries.py": 16,
    "test_factor_library.py": 17,
    "test_qlib_zygote.py": 18,
    "test_tracking.py": 19,
    "test_speedup_guards_v12.py": 20,
    "test_c4a_quant_1c.py": 21,
    "test_filing_alpha.py": 22,
    "test_c4a_v2_rework.py": 23,
    "test_sandbox.py": 24,
    "test_universe.py": 25,
    "test_memory_harness.py": 26,
    "test_studies.py": 27,
    "test_wave2_perf_and_sidecar.py": 28,
    "test_outputs.py": 29,
}

_APP_TEST_SETTINGS = Settings(
    enabled=frozenset(
        {
            "research",
            "optimization",
            "evolution",
            "collaboration",
            "model_training",
            "sealed_evaluation",
        }
    )
)


_LAST_TIMINGS_FALLBACK_REASON: str | None = None


def pytest_collection_modifyitems(items):
    """Trust-bound dynamic heavy-tail-first ordering (§1.4 / EXP-R2-07) with fail-closed fallback
    to deterministic per-item LPT + `_HEAVY_TAIL_PRIORITY` (0 items filtered/dropped)."""
    global _LAST_TIMINGS_FALLBACK_REASON
    manifest_dir = os.environ.get("RAQS_TIMINGS_MANIFEST_DIR", "").strip()
    if manifest_dir:
        repo_root = Path(__file__).resolve().parents[1]
        current_ids = [item.nodeid for item in items]
        trust = compute_repo_trust_fingerprint(
            repo_root, suite_id="raqs.pytest-full", collection_ids=current_ids
        )
        manifest, fallback_reason = load_timings_manifest(
            Path(manifest_dir),
            suite_id="raqs.pytest-full",
            expected_trust=trust,
            current_item_ids=current_ids,
            incremental=os.environ.get("RAQS_TIMINGS_INCREMENTAL") == "1",
        )
        _LAST_TIMINGS_FALLBACK_REASON = fallback_reason
        if manifest is not None and fallback_reason is None:
            dur_by_id = {row["id"]: float(row["duration_s"]) for row in manifest["items"]}
            # New/unseen items go to the top (infinity) under incremental mode, then descending measured duration.
            items.sort(key=lambda item: (-dur_by_id.get(item.nodeid, float("inf")), item.nodeid))
            return
    else:
        _LAST_TIMINGS_FALLBACK_REASON = "MANIFEST_MISSING"
    items.sort(
        key=lambda item: (
            _HEAVY_ITEM_PRIORITY.get(item.nodeid, 1000),
            _HEAVY_TAIL_PRIORITY.get(item.path.name, 100),
            item.nodeid,
        )
    )

RUNTIME = {"kind": "contract_test", "version": "1"}


class Study:
    """Drives one admitted study through the call path the agent plane uses, without a model."""

    def __init__(self, app, study_id):
        self.app, self.id, self.sequence = app, study_id, itertools.count(1)

    def call(self, tool, arguments=None, *, call_id=None):
        call_id = call_id or f"{self.id}:{next(self.sequence)}"
        if tool == "learning.diagnose" and arguments and "walked" not in arguments:
            arguments = {**arguments, "walked": walk_of(arguments.get("findings"))}
        return self.app.studies.call(self.id, tool, arguments or {}, call_id, {"test": True})

    def finish(self, summary, evidence, deliveries=(), *, candidate_run=None):
        return self.app.studies.finish(self.id, summary, list(evidence), list(deliveries), candidate_run=candidate_run)

    def context(self):
        return self.app.studies.context(self.id)

    @property
    def task(self):
        return self.app.store.task(self.id)


def walk_of(findings):
    """The walk back a test that is not about it implies (platform design §49.17): each edit finding's own link, given the
    right input and making the wrong output, read in its first support. Tests of the walk itself pass `walked`."""
    edits = [finding for finding in findings or () if finding.get("owner", "asset") == "asset" and finding.get("status") == "supported" and finding.get("intervention") == "edit"]
    return [{"stage": finding.get("stage") or "member_execution", "node": finding.get("node"), "given": "right", "made": "wrong", "ref": finding["support_refs"][0]} for finding in edits if finding.get("support_refs")]


def quote(context, ref):
    """The opening of the evidence `ref` names, verbatim, as a diagnosis quotes the decisive step (platform design §44)."""
    from raqs.capabilities.evolution import _text_of, _words

    return {"ref": ref, "text": _words(_text_of(context.evidence(ref)))[:80]}


def create(app, request, **options):
    """Admit without starting, as the agent plane does before its unit begins."""
    return app.create(request, runtime=RUNTIME, **options)


def admit(app, request, *, study_id=None, begin=True):
    study = Study(app, app.create(request, runtime=RUNTIME, task_id=study_id))
    if begin:
        app.studies.begin(study.id, RUNTIME)
    return study


def inspected(app, request):
    """A completed study that only inspected its data source; no performance is claimed."""
    study = admit(app, request)
    described = study.call("data.describe")
    study.finish("Source inspected; no strategy performance claimed.", [described["evidence_ref"]])
    return study


_TEMPLATE_ROOT_CACHE: Path | None = None


@pytest.fixture(scope="session")
def _app_template_root(tmp_path_factory):
    """Create one clean frozen migrated App root per worker (§2.3: wal_checkpoint(TRUNCATE) + journal_mode=DELETE + 0 forbidden files)."""
    global _TEMPLATE_ROOT_CACHE
    root = tmp_path_factory.mktemp("raqs_app_template")
    value = App(root, _APP_TEST_SETTINGS)
    preserve_source(root)
    value.close()
    freeze_sqlite_template(root)
    _TEMPLATE_ROOT_CACHE = root
    return root


@pytest.fixture(scope="session")
def _app_market_template_root(tmp_path_factory, _app_template_root):
    """Create one clean frozen App root pre-seeded with full-fingerprint cached `simulated_market(71, 6, 100)` (§2.3 & §2.3.1)."""
    root = tmp_path_factory.mktemp("raqs_app_market_template")
    clone_clean_template(_app_template_root, root)
    value = App(root, _APP_TEST_SETTINGS, migrate=False)
    meta = value.datasets.register(*cached_simulated_market(seed=71, assets=6, days=100))
    value.close()
    freeze_sqlite_template(root)
    return root, copy.deepcopy(meta)


def clone_app(tmp_path: Path, settings: Settings = _APP_TEST_SETTINGS) -> App:
    """Clone the frozen clean App template into `tmp_path` via §2.3 fail-closed whitelist & inode zero-overlap check."""
    if _TEMPLATE_ROOT_CACHE is not None and _TEMPLATE_ROOT_CACHE.exists():
        clone_clean_template(_TEMPLATE_ROOT_CACHE, tmp_path)
        return App(tmp_path, settings, migrate=False)
    return App(tmp_path, settings)


@pytest.fixture
def app(tmp_path, request, _app_template_root, _app_market_template_root):
    uses_default_market = "market" in request.fixturenames or "research_request" in request.fixturenames
    src_root = _app_market_template_root[0] if uses_default_market else _app_template_root
    clone_clean_template(src_root, tmp_path)
    value = App(tmp_path, _APP_TEST_SETTINGS, migrate=False)
    yield value
    value.close()


@pytest.fixture
def market(app, _app_market_template_root):
    _, meta = _app_market_template_root
    if meta["id"] in set(app.datasets.ids()):
        return copy.deepcopy(meta)
    return app.datasets.register(*cached_simulated_market(seed=71, assets=6, days=100))


@pytest.fixture
def research_request(market):
    dates = market["dates"]
    return TaskRequest(
        objective="Evaluate a causal daily hypothesis, including costs and limitations.",
        dataset=market["id"],
        protocol=Protocol(
            train_end=dates[29],
            search_start=dates[30],
            search_end=dates[69],
            accept_start=dates[70],
            accept_end=dates[-1],
        ),
    )


@pytest.fixture
def candidate():
    return Candidate(name="daily-causal", expression="$close/Ref($close,5)-1", top_k=2)
