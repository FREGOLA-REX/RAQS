// 4-Seat Institutional Quant Investment Committee (IC) Roles & Deterministic `cohort_gate` (TDD-R4-ARCH-02).
// - agent-factor-researcher: search-split only (strictly forbidden from sealed OOS `study_evaluate` & self-review)
// - agent-risk-cost-reviewer: read_research only, independent identity (audits fills/fees/slippage/impact/2x cost decay)
// - agent-quant-auditor: read_research only, independent blind identity (audits trial_ledger/M_holdout/DSR/PIT; needs_changes/gap hard-blocks OOS)
// - agent-portfolio-constructor: gated strictly by deterministic `cohort_gate` + Risk + Auditor attestations on exact current candidateDigest

import type { EngineClient } from "../engine/client.ts";
import { ensureBuiltin } from "./builtin.ts";
import type { AgentDefinition } from "./roster.ts";
import type { Plan, PersistedCohortGate, Step, StepAttestation, StepInput } from "../agent/plan.ts";
import { RequestError } from "../shared/errors.ts";

export const FACTOR_RESEARCHER = "agent-factor-researcher";
export const RISK_COST_REVIEWER = "agent-risk-cost-reviewer";
export const QUANT_AUDITOR = "agent-quant-auditor";
export const PORTFOLIO_CONSTRUCTOR = "agent-portfolio-constructor";

export const QUANT_IC_AGENTS = new Set([
  FACTOR_RESEARCHER,
  RISK_COST_REVIEWER,
  QUANT_AUDITOR,
  PORTFOLIO_CONSTRUCTOR,
]);

/** Real RAQS sealed out-of-sample / promotion tools strictly denied to `agent-factor-researcher` and gated by `cohort_gate` for `agent-portfolio-constructor` (C4BV2-02). */
export const SEALED_OOS_TOOLS = new Set(["study_evaluate", "improvement_run", "strategy_save"]);

/** All research write / execution tools denied to read-only independent reviewers (`agent-risk-cost-reviewer` & `agent-quant-auditor`). */
export const RESEARCH_WRITE_EXECUTION_TOOLS = new Set([
  ...SEALED_OOS_TOOLS,
  "backtest_run",
  "optimize_search",
  "study_draft",
  "study_create",
  "study_compare",
  "improvement_draft",
  "factor_custom",
  "factor_portfolios",
  "factor_recipe",
  "factor_regress",
  "assets_propose",
]);

export class QuantICPolicyError extends RequestError {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const FACTOR_RESEARCHER_DEFINITION: AgentDefinition = {
  name: "Factor Researcher",
  role: {
    owns: ["Search-split factor hypotheses and backtests"],
    notOwns: ["Sealed OOS evaluation", "Self-review", "Portfolio promotion"],
  },
  instructions:
    "You are the Factor Researcher on the institutional Quant IC. Conduct strictly point-in-time hypothesis testing on the search split only. Never attempt to inspect or invoke sealed out-of-sample holdout evaluation (study_evaluate is forbidden for your seat), never self-approve your own candidates, and record every variant in the trial ledger with explicit economic rationale.",
  capabilities: ["research", "delegate"],
  card: {
    summary: "Search-split factor hypothesis design and backtesting seat; strictly isolated from sealed OOS evaluation.",
    tags: ["quant-ic", "factor-research"],
  },
  samples: ["Design and test a PIT cross-sectional reversal factor on the search split."],
};

export const RISK_COST_REVIEWER_DEFINITION: AgentDefinition = {
  name: "Risk & Cost Reviewer",
  role: {
    owns: ["Auditing fills, slippage, impact, and 2x cost decay"],
    notOwns: ["Authoring factors", "Sealed OOS evaluation"],
  },
  instructions:
    "You are the independent Risk & Cost Reviewer on the institutional Quant IC (read-only). Read complete original backtest and cost-stress receipts before attesting. Reject or raise blocking change requests if turnover, impact, concentration, or 2x cost-stress decay violate institutional tradability standards.",
  capabilities: ["read_research"],
  card: {
    summary: "Read-only independent auditor of fills, slippage, market impact, concentration, and 2x cost-stress survival.",
    tags: ["quant-ic", "risk-cost-review"],
  },
  samples: ["Audit the candidate strategy's turnover, liquidity limits, and 2x cost-stress net Sharpe."],
};

export const QUANT_AUDITOR_DEFINITION: AgentDefinition = {
  name: "Quant Auditor",
  role: {
    owns: ["Blind auditing PIT hygiene, trial_ledger, DSR/PBO"],
    notOwns: ["Authoring strategies", "Relaxing PIT or cost rules"],
  },
  instructions:
    "You are the independent blind Quant Auditor on the institutional Quant IC (read-only). Verify complete original evidence across trial_ledger, m_holdout, m_max, n_eff_active, dsr_active, pbo_dsr_state, search_contaminated, and field-level PIT/survivorship receipts using artifact_read, result_view, selection_audit, and backtest_analyze. Any needs_changes or gap finding hard-blocks sealed OOS evaluation until resolved on a fresh content_hash.",
  capabilities: ["read_research"],
  card: {
    summary: "Read-only blind auditor of PIT integrity, survivorship, trial_ledger accounting, and DSR/PBO multiple-testing control.",
    tags: ["quant-ic", "quant-audit"],
  },
  samples: ["Audit PIT provenance, trial ledger counts, and DSR/PBO eligibility before OOS admission."],
};

export const PORTFOLIO_CONSTRUCTOR_DEFINITION: AgentDefinition = {
  name: "Portfolio Constructor",
  role: {
    owns: ["Gated portfolio construction and single OOS evaluation"],
    notOwns: ["Bypassing cohort_gate", "Repeated OOS peeking"],
  },
  instructions:
    "You are the Portfolio Constructor on the institutional Quant IC. You may construct the final portfolio and invoke the single sealed OOS evaluation (study_evaluate) ONLY after the coordinator records an admitted cohort_gate (with winner, pbo_dsr_state, double_cost_survived, m_holdout, n_eff_active, dsr_active, search_contaminated, and study_id) and independent Risk & Cost Reviewer and Quant Auditor attestations have all approved the exact current content_hash. Deliver a bounded IC AuditProjection memo citing exact hashes and receipts.",
  capabilities: ["research", "read_research", "delegate"],
  card: {
    summary: "Gated portfolio construction and single sealed OOS evaluation seat; admitted only after cohort_gate + Risk + Auditor sign-off.",
    tags: ["quant-ic", "portfolio-construction"],
  },
  samples: ["Assemble the gated portfolio and run the single sealed OOS evaluation after IC sign-off."],
};

export const QUANT_IC_DEFINITIONS: Record<string, AgentDefinition> = {
  [FACTOR_RESEARCHER]: FACTOR_RESEARCHER_DEFINITION,
  [RISK_COST_REVIEWER]: RISK_COST_REVIEWER_DEFINITION,
  [QUANT_AUDITOR]: QUANT_AUDITOR_DEFINITION,
  [PORTFOLIO_CONSTRUCTOR]: PORTFOLIO_CONSTRUCTOR_DEFINITION,
};

/** Install/update all 4 built-in Institutional Quant IC agents via the asset plane. */
export async function ensureQuantICCommittee(engine: EngineClient): Promise<string[]> {
  const installed: string[] = [];
  for (const [id, def] of Object.entries(QUANT_IC_DEFINITIONS)) {
    await ensureBuiltin(engine, id, def);
    installed.push(id);
  }
  return installed;
}

export type QuantICRuntimeGateContext = {
  plans?: readonly Plan[];
  studyId?: string;
};

/**
 * Check whether at least one active plan carries a live persisted `cohort_gate` admission bound strictly to:
 * 1) exact matching non-empty `studyId` (ZERO unbound or cross-study/workspace wildcarding — C4BV3-01),
 * 2) live `step.status === "delivered"` and exact `step.delivery.contentHash === decision.candidateDigest`,
 * 3) ZERO open blocking ChangeRequests targeting `step.id` and NO active `step.reviewGap`,
 * 4) BOTH latest `agent-risk-cost-reviewer` AND latest `agent-quant-auditor` attestations `state === "approved"` on the exact live `candidateDigest`.
 */
export function hasAdmittedCohortGate(plans: readonly Plan[] | undefined, studyId?: string): boolean {
  if (!plans?.length) return false;
  const callerStudyId = typeof studyId === "string" ? studyId.trim() : "";
  if (!callerStudyId) return false;
  for (const plan of plans) {
    if (plan.state !== "active") continue;
    for (const decision of Object.values(plan.cohortGates ?? {})) {
      if (!decision.admitted || !decision.candidateDigest) continue;
      const decisionStudyId = typeof decision.studyId === "string" ? decision.studyId.trim() : "";
      if (!decisionStudyId || decisionStudyId !== callerStudyId) continue;
      const step = plan.steps.find((s) => s.id === decision.candidateStep && s.status === "delivered");
      if (!step || step.delivery?.contentHash !== decision.candidateDigest) continue;
      const openBlockingCRs = [
        ...(plan.openChangeRequests ?? []),
        ...(step.changeRequests ?? []),
      ].filter((cr) => cr.status === "open" && cr.severity === "blocking" && cr.targetStep === step.id);
      if (openBlockingCRs.length > 0) continue;
      if (step.reviewGap) continue;
      const attestations = step.attestations ?? [];
      const latestBy = (seat: string): StepAttestation | null => {
        const matches = attestations.filter((att) => att.reviewer === seat || att.reviewerIdentity?.agentId === seat);
        return matches.length ? matches[matches.length - 1]! : null;
      };
      const riskAtt = latestBy(RISK_COST_REVIEWER);
      const auditorAtt = latestBy(QUANT_AUDITOR);
      if (!riskAtt || riskAtt.state !== "approved" || riskAtt.contentHash !== decision.candidateDigest) continue;
      if (!auditorAtt || auditorAtt.state !== "approved" || auditorAtt.contentHash !== decision.candidateDigest) continue;
      return true;
    }
  }
  return false;
}

/**
 * Runtime hard capability enforcement for Quant IC seats (C4BV2-02).
 * - `agent-factor-researcher`: forbidden from calling real sealed OOS / promotion tools (`study_evaluate`, `improvement_run`, `strategy_save`); allowed search-split `backtest_run`/`study_draft`/etc.
 * - `agent-risk-cost-reviewer` & `agent-quant-auditor`: read-only; forbidden from ALL research write/execution tools (`RESEARCH_WRITE_EXECUTION_TOOLS`).
 * - `agent-portfolio-constructor`: invoking ANY sealed OOS / promotion tool fails closed (`403 cohort_gate_blocked`) unless an active Plan holds a persisted admitted `cohort_gate` matching the live `candidateDigest`.
 */
export function enforceQuantICToolPolicy(
  agentId: string | undefined,
  toolName: string,
  runtimeContext?: QuantICRuntimeGateContext,
): void {
  if (!agentId) return;
  if (agentId === FACTOR_RESEARCHER && SEALED_OOS_TOOLS.has(toolName)) {
    throw new QuantICPolicyError(
      403,
      "quant_ic_oos_forbidden",
      `${FACTOR_RESEARCHER} is restricted to the search split and is strictly forbidden from invoking ${toolName}`,
    );
  }
  if ((agentId === RISK_COST_REVIEWER || agentId === QUANT_AUDITOR) && RESEARCH_WRITE_EXECUTION_TOOLS.has(toolName)) {
    throw new QuantICPolicyError(
      403,
      "quant_ic_readonly_reviewer",
      `${agentId} is a read-only independent reviewer and cannot invoke ${toolName}`,
    );
  }
  if (agentId === PORTFOLIO_CONSTRUCTOR && SEALED_OOS_TOOLS.has(toolName)) {
    if (!hasAdmittedCohortGate(runtimeContext?.plans, runtimeContext?.studyId)) {
      throw new QuantICPolicyError(
        403,
        "cohort_gate_blocked",
        `${PORTFOLIO_CONSTRUCTOR} cannot invoke ${toolName} without a persisted admitted cohort_gate bound to the current delivered candidateDigest`,
      );
    }
  }
}

export type CohortComparisonInput = {
  winner: string | null;
  pboDsrState: "pass" | "inconclusive" | "overfit";
  doubleCostSurvived: boolean;
  dsrActive?: number;
  nEffActive?: number;
  mHoldout?: number;
  mMax?: number;
  searchContaminated?: boolean;
  pbo?: number;
  trialsCount?: number;
  cohortArtifactRef?: string;
};

export type CohortGateDecision = {
  admitted: boolean;
  planId: string;
  candidateStep: string;
  candidateDigest: string;
  studyId?: string;
  reasons: string[];
  cohortComparison: CohortComparisonInput;
  attestations: {
    riskCostReviewer: StepAttestation | null;
    quantAuditor: StepAttestation | null;
  };
  decidedAt: number;
};

/**
 * Deterministic `cohort_gate` primitive for the unified Plan/Work DAG.
 * Admits `agent-portfolio-constructor` to sealed OOS (`study_evaluate` / `improvement_run` / `strategy_save`) ONLY when ALL hold:
 * 1) Candidate step has `step.status === "delivered"` (strictly NEVER `"partial"`) with a valid SHA-256 `contentHash` (`candidateDigest`);
 * 2) Deterministic cohort comparison (`raqs/cohorts.py` + `raqs/selection.py` 3-state PBO/DSR) has a qualified winner,
 *    `pboDsrState === "pass"`, and `doubleCostSurvived === true`;
 * 3) Both `agent-risk-cost-reviewer` AND `agent-quant-auditor` have independent `approved` attestations matching
 *    the exact current `candidateDigest` (any stale digest, `needs_changes`, `gap`, or open blocking ChangeRequest hard-blocks OOS).
 */
export function evaluateCohortGate(
  plan: Plan,
  options: {
    candidateStep: string;
    cohort: CohortComparisonInput;
    studyId?: string;
    at?: number;
  },
): CohortGateDecision {
  const step: Step | undefined = plan.steps.find((item) => item.id === options.candidateStep && item.status !== "dropped");
  const reasons: string[] = [];
  const candidateDigest = step?.delivery?.contentHash ?? "";
  const studyId = typeof options.studyId === "string" ? options.studyId.trim() : "";

  if (!studyId) {
    reasons.push("missing_study_id: cohort_gate requires an explicit non-empty studyId");
  }

  if (!step || step.status !== "delivered" || !candidateDigest) {
    reasons.push(`candidate_not_delivered: step ${options.candidateStep} must have status="delivered" and a valid contentHash (got ${step?.status ?? "missing"})`);
  }

  // Deterministic cohort comparison & 3-state PBO/DSR checks (W3-RQ2-P2-02: reject whitespace winner / NaN / negative budgets)
  if (typeof options.cohort.winner !== "string" || !options.cohort.winner.trim()) {
    reasons.push("cohort_no_winner: cohort comparison established no winning candidate");
  }
  if (options.cohort.pboDsrState !== "pass") {
    reasons.push(`cohort_selection_blocked: 3-state PBO/DSR verdict is ${options.cohort.pboDsrState}`);
  }
  if (!options.cohort.doubleCostSurvived) {
    reasons.push("cohort_double_cost_failed: candidate failed 2x transaction cost stress survival");
  }
  // sealed OOS D-2..D-4 / GAP-Q-01: Enforce M_holdout budget, search-overlap contamination, and active N_eff/DSR when provided.
  if (options.cohort.searchContaminated === true) {
    reasons.push("holdout_contaminated_by_search: search split overlapped the sealed holdout window");
  }
  const mMax = options.cohort.mMax ?? 5;
  if (typeof mMax !== "number" || !Number.isFinite(mMax) || mMax < 1) {
    reasons.push(`holdout_budget_invalid: M_max=${String(mMax)} must be a finite number >= 1`);
  }
  if (options.cohort.mHoldout !== undefined) {
    if (typeof options.cohort.mHoldout !== "number" || !Number.isFinite(options.cohort.mHoldout) || options.cohort.mHoldout < 0) {
      reasons.push(`holdout_budget_invalid: M_holdout=${String(options.cohort.mHoldout)} must be a finite number >= 0`);
    } else if (Number.isFinite(mMax) && options.cohort.mHoldout >= mMax) {
      reasons.push(`holdout_budget_exhausted: M_holdout=${options.cohort.mHoldout} reached M_max=${mMax}`);
    }
  }
  if (typeof options.cohort.nEffActive === "number" && (!Number.isFinite(options.cohort.nEffActive) || options.cohort.nEffActive <= 0)) {
    reasons.push(`cohort_n_eff_active_invalid: N_eff_active=${options.cohort.nEffActive}`);
  }
  if (typeof options.cohort.dsrActive === "number" && (!Number.isFinite(options.cohort.dsrActive) || options.cohort.dsrActive < 0.75)) {
    reasons.push(`cohort_dsr_active_failed: DSR_active=${options.cohort.dsrActive} below 0.75 threshold`);
  }

  // Open blocking ChangeRequests or ReviewGap on plan or candidate step hard-block OOS
  const openBlockingCRs = [
    ...(plan.openChangeRequests ?? []),
    ...(step?.changeRequests ?? []),
  ].filter((cr) => cr.status === "open" && cr.severity === "blocking" && cr.targetStep === options.candidateStep);
  if (openBlockingCRs.length) {
    reasons.push(
      `open_change_requests: ${openBlockingCRs.map((cr) => `${cr.id}(${cr.reviewer})`).join(", ")}`,
    );
  }
  if (step?.reviewGap) {
    reasons.push(`review_gap_blocking: ${step.reviewGap.reviewer} recorded gap (${step.reviewGap.kind}: ${step.reviewGap.reason})`);
  }

  // Latest attestation per independent IC reviewer seat
  const attestations = step?.attestations ?? [];
  const latestBy = (reviewerId: string): StepAttestation | null => {
    const matches = attestations.filter((att) => att.reviewer === reviewerId || att.reviewerIdentity?.agentId === reviewerId);
    return matches.length ? matches[matches.length - 1]! : null;
  };

  const riskAtt = latestBy(RISK_COST_REVIEWER);
  const auditorAtt = latestBy(QUANT_AUDITOR);

  for (const [seat, att] of [
    [RISK_COST_REVIEWER, riskAtt] as const,
    [QUANT_AUDITOR, auditorAtt] as const,
  ]) {
    if (!att) {
      reasons.push(`missing_ic_attestation: ${seat} has not attested ${options.candidateStep}`);
      continue;
    }
    if (candidateDigest && att.contentHash !== candidateDigest) {
      reasons.push(`stale_ic_attestation: ${seat} attested stale digest ${att.contentHash.slice(0, 12)} (current ${candidateDigest.slice(0, 12)})`);
      continue;
    }
    if (att.state !== "approved") {
      reasons.push(`ic_attestation_blocked: ${seat} recorded ${att.state} (hard-blocks sealed OOS)`);
    }
  }

  const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  return {
    admitted: reasons.length === 0,
    planId: plan.id,
    candidateStep: options.candidateStep,
    candidateDigest,
    ...(studyId ? { studyId } : {}),
    reasons,
    cohortComparison: detach(options.cohort),
    attestations: {
      riskCostReviewer: riskAtt ? detach(riskAtt) : null,
      quantAuditor: auditorAtt ? detach(auditorAtt) : null,
    },
    decidedAt: options.at ?? Date.now(),
  };
}

/** Persist a `cohort_gate` decision onto the active PlanDoc (bound to `(planId, candidateStep, candidateDigest, studyId)`). */
export function recordCohortGateDecision(plan: Plan, decision: CohortGateDecision): PersistedCohortGate {
  plan.cohortGates ??= {};
  const persisted: PersistedCohortGate = {
    admitted: decision.admitted,
    planId: decision.planId,
    candidateStep: decision.candidateStep,
    candidateDigest: decision.candidateDigest,
    ...(decision.studyId ? { studyId: decision.studyId } : {}),
    reasons: [...decision.reasons],
    decidedAt: decision.decidedAt,
  };
  plan.cohortGates[decision.candidateStep] = persisted;
  return persisted;
}

/** Assert deterministic `cohort_gate` admission before `agent-portfolio-constructor` may invoke sealed OOS (C4BV4-05 single-source non-empty studyId). */
export function requireCohortGateForOOS(decision: CohortGateDecision): void {
  const studyId = typeof decision.studyId === "string" ? decision.studyId.trim() : "";
  if (!decision.admitted || !studyId) {
    const reasons = !studyId && !decision.reasons.some((r) => r.includes("missing_study_id"))
      ? ["missing_study_id: cohort_gate requires an explicit non-empty studyId", ...decision.reasons]
      : decision.reasons;
    throw new QuantICPolicyError(
      403,
      "cohort_gate_blocked",
      `Sealed OOS evaluation blocked by cohort_gate on ${decision.candidateStep}: ${reasons.join("; ")}`,
    );
  }
}

/** Build the canonical 4-seat Institutional Quant IC unified Plan DAG (parallel search + blind IC reviews + cohort_gate + gated OOS). */
export function buildQuantICPlanSteps(): StepInput[] {
  return [
    {
      id: "factor_search_a",
      title: "Search-split factor branch A",
      assignee: { kind: "agent", agent: FACTOR_RESEARCHER },
      deliverable: "PIT search-split backtest and trial ledger receipt for hypothesis family A",
    },
    {
      id: "factor_search_b",
      title: "Search-split factor branch B",
      assignee: { kind: "agent", agent: FACTOR_RESEARCHER },
      deliverable: "PIT search-split backtest and trial ledger receipt for hypothesis family B",
    },
    {
      id: "ic_risk_cost_review",
      title: "Independent Risk & Cost review (blind)",
      depends_on: ["factor_search_a", "factor_search_b"],
      assignee: { kind: "agent", agent: RISK_COST_REVIEWER },
      deliverable: "Blind attestation of fills, slippage, market impact, concentration, and 2x cost decay",
    },
    {
      id: "ic_quant_audit",
      title: "Independent Quant Auditor review (blind)",
      depends_on: ["factor_search_a", "factor_search_b"],
      assignee: { kind: "agent", agent: QUANT_AUDITOR },
      deliverable: "Blind attestation of PIT provenance, survivorship, trial_ledger, and DSR/PBO eligibility",
    },
    {
      id: "ic_cohort_gate",
      title: "Coordinator blind reveal and deterministic cohort gate",
      depends_on: ["ic_risk_cost_review", "ic_quant_audit"],
      assignee: { kind: "self" },
      deliverable: "Reveal blind IC drafts and record deterministic cohort_gate admission (winner, pbo_dsr_state, double_cost_survived, m_holdout, n_eff_active, dsr_active, search_contaminated, study_id)",
    },
    {
      id: "portfolio_oos_promotion",
      title: "Portfolio construction and single sealed OOS evaluation",
      depends_on: ["ic_cohort_gate"],
      assignee: { kind: "agent", agent: PORTFOLIO_CONSTRUCTOR },
      deliverable: "Gated portfolio construction, single sealed OOS evaluation (study_evaluate), and bounded IC AuditProjection memo",
    },
  ];
}
