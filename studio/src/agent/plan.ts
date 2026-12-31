// A conversation's plans: each a goal with steps, dependencies, evidence-backed deliveries and its own revisions.
//
// A conversation, or a work unit's own conversation, holds several plans at once (conversation-plans.md). Each is
// revised, delivered, paused, resumed and cancelled on its own: a revision bumps that plan's revision; changed steps
// restart, steps that depend on them turn stale, and the work units serving replaced steps are stopped by their owner
// (see work.ts). Work on one plan never touches another's.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type DocumentReader,
  GenerationTask,
  hook,
  type ToolExecutionApi,
  ToolTask,
  type ToolExecutionResult,
  type Tx,
} from "@earendil-works/pi-durable";
import { RequestError } from "../shared/errors.ts";
import type { RootDelivery, TaskStatus } from "../shared/task.ts";
export type { RootDelivery, TaskStatus } from "../shared/task.ts";
import type { JsonObject, JsonValue } from "../engine/client.ts";
import { decisionMode, type DecisionMode, planAnswerMode } from "../shared/decisions.ts";
import {
  assertIndependentReviewerIdentity,
  computeReadReceiptSha256,
  IncompleteOriginalError,
  IndependentReviewerError,
  type ReadReceipt,
  StaleInputError,
  verifyCompleteReadProof,
} from "../team/adjudication.ts";
import {
  buildQuantICPlanSteps,
  evaluateCohortGate,
  QUANT_IC_AGENTS,
  QuantICPolicyError,
  recordCohortGateDecision,
} from "../agents/quant-ic.ts";
import { buildAuditProjection } from "./audit-export.ts";
import { BindingDoc, conversationId, conversationKey, ConversationsDoc, TurnDoc } from "./documents.ts";
import { failedBeside, type MessageReader } from "./ui.ts";

export type StepStatus = "pending" | "running" | "delivered" | "partial" | "blocked" | "dropped" | "stale";
export type ItemAdoption = { id: string; ref: string; summary: string; accepted_for: string[]; replaces?: string };
type Candidate = ItemAdoption & { sourceUnit?: string };
export type ProducerIdentity = { agentId?: string; unitConversation?: string; node?: string };
export type QuotedCitation = { sourceId: string; quote: string };
export type ChangeRequest = {
  id: string;
  reviewer: string;
  reviewerIdentity?: ProducerIdentity;
  summary: string;
  severity: "blocking" | "advisory";
  status: "open" | "resolved";
  targetStep: string;
  contentHash: string;
  quoted?: QuotedCitation[];
  resolvedByRevision?: number;
  at: number;
};
export type ReviewGap = {
  reason: string;
  reviewer: string;
  reviewerIdentity?: ProducerIdentity;
  kind: "input" | "perspective" | "evidence";
  at: number;
};
export type StepAttestation = {
  id: string;
  reviewer: string;
  reviewerIdentity: ProducerIdentity;
  state: "approved" | "needs_changes" | "gap";
  contentHash: string;
  readProofs: ReadReceipt[];
  reviewMode?: "standard" | "blind" | "quoted";
  quotedCitations?: QuotedCitation[];
  changeRequestIds?: string[];
  reviewGap?: ReviewGap;
  blindCommitHash?: string;
  at: number;
};
export type BlindDraftEntry = {
  id: string;
  step: string;
  reviewer: string;
  reviewerIdentity: ProducerIdentity;
  contentHash: string;
  commitHash: string;
  sealedPayload: string;
  nonce: string;
  sealedAt: number;
  revealedAt?: number;
  revealedPayload?: string;
};

/** Fail-closed HTTP-mapped error for Portage T1 review & upstream-fence invariants. */
export class ReviewGateError extends RequestError {
  readonly status: 403 | 409 | 422;
  readonly code:
    | "incomplete_original"
    | "stale_input"
    | "independent_reviewer_required"
    | "reviewer_identity_spoofed"
    | "review_identity_unavailable"
    | "unverified_quote"
    | "blind_draft_sealed"
    | "open_review_unresolved";
  constructor(
    status: 403 | 409 | 422,
    code: ReviewGateError["code"],
    message: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type AdoptedItem = Omit<ItemAdoption, "accepted_for" | "replaces"> & {
  accepted: { step: string; condition: string }[];
  sourceUnit?: string;
  /** The version at which this exact original was adopted. Older deliveries carry these on the step. */
  stepRevision?: number;
  deliveryRevision?: number;
  contentHash?: string;
};
export type Delivery = {
  summary: string;
  evidence: string[];
  revision: number;
  at: number;
  /** Monotonic per-plan delivery sequence number so same-millisecond redeliveries cannot collide in review ledgers (W3-RQ8-P2-04). */
  deliverySeq?: number;
  items?: AdoptedItem[];
  contentHash?: string;
  producerIdentity?: ProducerIdentity;
  producerIdentities?: ProducerIdentity[];
};

/** Deterministic SHA-256 contentHash for a step delivery (Portage T1 #2). */
export function computeDeliveryContentHash(
  summary: string,
  evidence: readonly string[],
  items?: readonly Pick<AdoptedItem, "id" | "ref" | "summary">[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        summary,
        evidence: [...evidence],
        items: (items ?? []).map((item) => ({ id: item.id, ref: item.ref, summary: item.summary })),
      }),
      "utf8",
    )
    .digest("hex");
}
export type PlanIssueReason = "missing_output" | "invalid_original" | "invalid_schema" | "method_blocked" | "input_defect" | "scope_conflict" | "needs_user";
export type PlanIssue = {
  id: string;
  step: string;
  item?: string;
  reason: PlanIssueReason;
  summary: string;
  original?: { ref: string; stepRevision: number };
  hold?: { question: number; revision: number };
  resolution?: { state: "blocked" | "resolved" | "defect_confirmed"; why: string; revision: number };
  decisions: { key: string; action: "rework" | "replan" | "coordinate"; revision: number; attempt?: string; why?: string }[];
};
export class RejectedCandidate extends RequestError {
  readonly reason: "invalid_original" | "invalid_schema";
  constructor(reason: RejectedCandidate["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}
/** Who does a step (platform design §49): the plan's own agent, a roster agent, a general unit, a team of a topology,
 * or a study. */
export type Assignee = { kind: "self" } | { kind: "agent"; agent: string } | { kind: "general" } | { kind: "team"; topology: string } | { kind: "study" };
/** What goes along with a step's work, for that work only: skills, memory entries, outputs. What earlier steps
 * delivered goes along by `dependsOn`. */
export type ItemRequirement = { step: string; item: string; required: boolean; acceptance: string; verify?: "schema" };
export type StepInputs = { skills?: string[]; memories?: string[]; outputs?: string[]; deliveries?: ItemRequirement[] };
/** A step's decision, recorded once and used by the work started on it (§49): who does it, what goes along, what it
 * hands back, and when its caller comes back to the user or plans again. */
/** The execution inputs a coordinator can freeze ahead of admission. Draft IDs refer to engine-checked requests. */
export type StepDispatch = {
  objective: string;
  returns?: "files";
  study_draft?: string;
  rule_drafts?: string[];
  budget?: { tool_calls?: number; wall_seconds?: number };
};
export type StepOutput = { id: string; description: string; schema?: JsonObject };
export type StepDecision = { assignee?: Assignee; deliverable?: string; produces?: StepOutput[]; inputs?: StepInputs; check?: string; dispatch?: StepDispatch };
export type PlanReviewUnavailableReason = "no_model" | "timeout" | "provider_error" | "no_verdict" | "invalid_verdict";
/** Explicit advisory Planner review status (P1-RAQS-01): unavailability is surfaced here and NEVER injected into reviewConcerns. */
export type PlanReviewStatus =
  | { state: "off" }
  | { state: "passed"; model: string; at: number }
  | { state: "concerns"; model: string; at: number; count: number }
  | { state: "unavailable"; reason: PlanReviewUnavailableReason; detail?: string; model?: string; at: number };
/** Conflict error (HTTP 409) raised when a mandatory review decision replays a stale/settled round or revision. */
export class MandatoryReviewConflictError extends RequestError {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type MandatoryReviewActor = { actor: string; mode: "reviewer" | "operator_proxy" };

/** Mandatory independent review gate (fail-closed): distinct from advisory Planner review; unavailability MUST block admission & acceptance.
 *  Each review round carries a unique `requestId` and monotonic `round` bound to `(target, revision, reviewer)` so settled
 *  verdicts cannot be overwritten by replaying an earlier approval receipt (RA-V3-07). */
export type MandatoryReviewGate = {
  required: true;
  requestId?: string;
  round?: number;
  reviewer: string;
  state: "pending" | "approved" | "rejected" | "unavailable_blocked";
  revision: number;
  reason?: string;
  at: number;
  decidedAt?: number;
  recordedBy?: MandatoryReviewActor;
};

export type Step = StepDecision & {
  id: string;
  title: string;
  dependsOn: string[];
  status: StepStatus;
  /** Plan revision in which this step's execution contract last changed. */
  revision: number;
  /** Present when status === "dropped": distinguishes user-requested skips from replanning replacements. */
  dropReason?: "skipped" | "replaced";
  delivery?: Delivery;
  cancelledAt?: number;
  mandatoryReview?: MandatoryReviewGate;
  mandatoryReviewHistory?: MandatoryReviewGate[];
  attestations?: StepAttestation[];
  changeRequests?: ChangeRequest[];
  reviewGap?: ReviewGap | null;
  blindDrafts?: BlindDraftEntry[];
};
/** Who made a plan, when not the agent itself with plan_set: the Planner (platform design §49), with its run, the version
 * of its Playbook and the method entries it applied, which learning attributes the plan's outcome to; or the host, for a
 * single delegation started on no step (§231: a one-step plan around `unit`, written from batch T1). `revised` once the
 * caller changed it. */
export type PlanMade =
  | { by: "planner"; run: string; playbook?: string; methods: string[]; revised?: boolean }
  | { by: "delegation"; unit: string; revised?: boolean };
export type PersistedCohortGate = {
  admitted: boolean;
  planId: string;
  candidateStep: string;
  candidateDigest: string;
  studyId?: string;
  reasons: string[];
  decidedAt: number;
};

/** What revisions and deliveries change: the goal, the steps and the version they are at. */
export type PlanBody = {
  revision: number;
  steps: Step[];
  goal: string;
  made?: PlanMade;
  /** Marks code-written internal stage plans (e.g. a Team Lead's topology stages) so they never shadow ancestor coordinator plans (W3-RQ8-P1-03). */
  internal?: "team_stages";
  /** Monotonic counter incremented on every `deliver()` call on this plan (W3-RQ8-P2-04). */
  deliverySeq?: number;
  openChangeRequests?: ChangeRequest[];
  cohortGates?: Record<string, PersistedCohortGate>;
};
/** Whether a plan's work runs: a paused plan's units wait where they are; a cancelled plan stays only in history. */
export type PlanState = "active" | "paused" | "cancelled";
/** `root` is the request the plan was made in, for learning to capture it with that request (platform design §49.14). */
export type RootDeliveryRequest = { kind: "answer"; entry?: number } | { kind: "output"; output: string; publication: string };
export type AcceptanceBasis = { step: string; version: number; status: StepStatus; delivery?: Delivery };
export type RootAcceptance = {
  id: string;
  request: string;
  revision: number;
  conclusion: string;
  limitations: string[];
  basis: AcceptanceBasis[];
  delivery: RootDelivery;
  at: number;
};

/** Independent post-acceptance read-only check observation (plan_final_verify=observe). Never gates admission, acceptance, or taskStatus. */
export type FinalObservation = {
  acceptanceId: string;
  revision: number;
  ok: boolean;
  notes: string[];
  model: string;
  at: number;
};

type PlanRevision = { revision: number; why: string; request?: string };

/** Advisory Planner review concern bound to the proposal scope it reviewed (CX-RA-14 / CX-RA-14b).
 * Distinguishes truly plan-wide concerns (`scope: "plan"`) from step-scoped concerns (`scope: "step"`) even when
 * an originally flagged step is renamed, replaced, deleted, or restored without a passing re-review. */
export type ReviewConcern = {
  text: string;
  scope?: "plan" | "step";
  steps: string[];
  originalSteps?: string[];
  missingTargets?: string[];
  reviewedRound?: number;
};

/** Structural identity + normalized execution contract used for order-independent pure-rename matching (CX-RA-14b). */
export type StepScopeRef = { id: string; contract?: string };

const canonicalScopeJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );

export const stepScopeRef = (step: Step): StepScopeRef => ({
  id: step.id,
  contract: canonicalScopeJson(executionContract(step)),
});

const asScopeRefs = (items: readonly (string | StepScopeRef)[]): StepScopeRef[] =>
  items.map((item) => (typeof item === "string" ? { id: item } : item));

/** Single shared structural projection for step-scoped review concerns (CX-RA-14 / CX-RA-14b):
 * 1. Surviving original/active step IDs always stay bound (including when a previously deleted original ID is restored).
 * 2. For a missing targeted step ID:
 *    - If exactly one newly added step has the identical normalized executionContract (pure rename, order-independent),
 *      rebind strictly to that step without affecting any unrelated added siblings.
 *    - Otherwise (deleted step with or without unrelated added steps, edited+renamed step without an explicit
 *      successor contract, or ambiguous multi-match), do NOT guess successor identity from step counts or title words:
 *      retain originalSteps + missingTargets on the Plan so the coordinator must resolve the concern explicitly before
 *      clean acceptance while unrelated surviving and newly added steps remain admissible. */
function projectStepConcernTargets(
  activeSteps: readonly string[],
  originalSteps: readonly string[],
  beforeRefs: readonly StepScopeRef[],
  currentRefs: readonly StepScopeRef[],
): { steps: string[]; missingTargets: string[] } {
  const beforeById = new Map(beforeRefs.map((ref) => [ref.id, ref] as const));
  const currentSet = new Set(currentRefs.map((ref) => ref.id));
  const addedRefs = currentRefs.filter((ref) => !beforeById.has(ref.id));

  // Restore any original step IDs that re-appeared in currentRefs, alongside surviving active targets.
  const surviving = [...new Set([...activeSteps, ...originalSteps])].filter((id) => currentSet.has(id));
  const missingTargets = originalSteps.filter((id) => !currentSet.has(id));
  const missingActive = [...new Set([...activeSteps, ...originalSteps])].filter((id) => !currentSet.has(id) && beforeById.has(id));
  if (!missingActive.length || !addedRefs.length) {
    return { steps: surviving, missingTargets };
  }

  // Deterministic binding only: exact normalized executionContract match (pure rename, order-independent, zero guessing).
  const rebound: string[] = [];
  for (const missingId of missingActive) {
    const beforeContract = beforeById.get(missingId)?.contract;
    const contractMatches = beforeContract
      ? addedRefs.filter((ref) => ref.contract === beforeContract)
      : [];
    if (contractMatches.length === 1) {
      rebound.push(contractMatches[0]!.id);
    }
  }

  return { steps: [...new Set([...surviving, ...rebound])], missingTargets };
}

/** Bind raw review issue strings against the steps of the proposal actually reviewed, then project onto `currentSteps`. */
export function bindReviewConcerns(
  issues: readonly string[],
  reviewedSteps: readonly (string | StepScopeRef)[],
  currentSteps: readonly (string | StepScopeRef)[],
  reviewedRound?: number,
): ReviewConcern[] {
  const beforeRefs = asScopeRefs(reviewedSteps);
  const currentRefs = asScopeRefs(currentSteps);
  return issues.map((text): ReviewConcern => {
    const originalSteps = beforeRefs.filter((ref) => text.includes(`[${ref.id}]`)).map((ref) => ref.id);
    if (!originalSteps.length) {
      return { text, scope: "plan", steps: [], ...(reviewedRound !== undefined ? { reviewedRound } : {}) };
    }
    const { steps, missingTargets } = projectStepConcernTargets(originalSteps, originalSteps, beforeRefs, currentRefs);
    return {
      text,
      scope: "step",
      steps,
      originalSteps,
      ...(missingTargets.length ? { missingTargets } : {}),
      ...(reviewedRound !== undefined ? { reviewedRound } : {}),
    };
  });
}

/** Re-project an existing ReviewConcern after a Plan revision using the same structural rule as bindReviewConcerns (CX-RA-14b). */
export function rebindReviewConcern(
  concern: ReviewConcern,
  beforeSteps: readonly (string | StepScopeRef)[],
  currentSteps: readonly (string | StepScopeRef)[],
): ReviewConcern {
  const isPlanWide = concern.scope === "plan" || (!concern.scope && !concern.steps.length);
  if (isPlanWide) {
    return {
      text: concern.text,
      scope: "plan",
      steps: [],
      ...(concern.reviewedRound !== undefined ? { reviewedRound: concern.reviewedRound } : {}),
    };
  }
  const beforeRefs = asScopeRefs(beforeSteps);
  const currentRefs = asScopeRefs(currentSteps);
  const originalSteps = concern.originalSteps?.length ? [...concern.originalSteps] : [...concern.steps];
  const { steps, missingTargets } = projectStepConcernTargets(concern.steps, originalSteps, beforeRefs, currentRefs);
  return {
    text: concern.text,
    scope: "step",
    steps,
    originalSteps,
    ...(missingTargets.length ? { missingTargets } : {}),
    ...(concern.reviewedRound !== undefined ? { reviewedRound: concern.reviewedRound } : {}),
  };
}

/** Single authoritative predicate: whether an advisory ReviewConcern gates admission of `stepId`. */
export function concernAppliesToStep(concern: ReviewConcern, stepId: string): boolean {
  if (concern.scope === "plan") return true;
  if (concern.scope === "step") return concern.steps.includes(stepId);
  return !concern.steps.length || concern.steps.includes(stepId);
}

export type Plan = PlanBody & {
  id: string;
  state: PlanState;
  root?: string;
  /** A plan put to the user must retain its approval requirement when the conversation changes modes. */
  approval?: { revision?: number };
  stepApprovals?: Record<string, number>;
  reviewConcerns?: ReviewConcern[];
  reviewStatus?: PlanReviewStatus;
  mandatoryReview?: MandatoryReviewGate;
  mandatoryReviewHistory?: MandatoryReviewGate[];
  issues?: Record<string, PlanIssue>;
  acceptances?: RootAcceptance[];
  finalObservations?: FinalObservation[];
  /** Set only by the migration of records that predate explicit root acceptance. */
  legacyAcceptancePending?: true;
  revisions?: PlanRevision[];
};
/** A conversation's plans in the order they were made; ids are never reused. */
export type Plans = { plans: Record<string, Plan>; order: string[]; next: number };

export const PlanDoc = defineDoc<Plans>({
  kind: "raqs.plan",
  version: 3,
  scope: "conversation",
  history: "rewindable",
  fork: "current",
  initial: () => ({ plans: {}, order: [], next: 1 }),
  // Version 1 held one plan per conversation: it becomes the conversation's first plan, as it stood.
  migrate: (value, from): Plans => {
    if (value && typeof value === "object" && "plans" in value) {
      const doc = value as unknown as Plans;
      if (from < 3) for (const plan of Object.values(doc.plans)) {
        if (finished(plan)) plan.legacyAcceptancePending = true;
      }
      return doc;
    }
    const old = value as unknown as Partial<PlanBody>;
    if (!old.steps?.length) return { plans: {}, order: [], next: 1 };
    const p1: Plan = { id: "p1", goal: old.goal ?? "", revision: old.revision ?? 0, steps: old.steps, state: "active" };
    if (finished(p1)) p1.legacyAcceptancePending = true;
    return { plans: { p1 }, order: ["p1"], next: 2 };
  },
});

/** The root binds what was actually adopted, including the delivery revisions and stable item references. */
export function acceptanceBasis(plan: Plan): AcceptanceBasis[] {
  return plan.steps.filter(step => step.status !== "dropped").map(step => ({
    step: step.id, version: step.revision, status: step.status,
    ...(step.delivery && (step.status === "delivered" || step.status === "partial") ? { delivery: plain(step.delivery) } : {}),
  }));
}

export function currentAcceptance(plan: Plan): RootAcceptance | undefined {
  if (plan.state === "cancelled") return undefined;
  const latest = plan.acceptances?.at(-1);
  return latest?.revision === plan.revision && isDeepStrictEqual(latest.basis, acceptanceBasis(plan)) ? latest : undefined;
}

/** Repair reasons already belong to the issue decisions in this Plan. */
export function planRevisions(plan: Plan): PlanRevision[] {
  const repairs = Object.values(plan.issues ?? {}).flatMap(issue => issue.decisions.flatMap(decision =>
    decision.action === "replan" && decision.why ? [{ revision: decision.revision, why: decision.why }] : [],
  ));
  return [...(plan.revisions ?? []), ...repairs].sort((a, b) => a.revision - b.revision);
}

export function planNeedsApproval(plan: Plan, mode: DecisionMode): boolean {
  return mode === "plan" || Boolean(plan.approval && plan.approval.revision !== plan.revision);
}

/** Single authoritative predicate: whether a Plan-level fail-closed mandatory review gate currently blocks dispatch/acceptance. */
export function planMandatoryReviewBlocked(plan: Plan): boolean {
  return Boolean(
    plan.mandatoryReview?.required &&
      (plan.mandatoryReview.state !== "approved" || plan.mandatoryReview.revision !== plan.revision),
  );
}

/** Single authoritative predicate: whether a Plan- or Step-level fail-closed mandatory review gate blocks this step. */
export function stepMandatoryReviewBlocked(plan: Plan, step: Step): boolean {
  return (
    planMandatoryReviewBlocked(plan) ||
    Boolean(
      step.mandatoryReview?.required &&
        (step.mandatoryReview.state !== "approved" || step.mandatoryReview.revision !== step.revision),
    )
  );
}

/** Public, read-only summary of an active mandatory review block derived directly from Plan facts (CX-RA-09).
 *  Intentionally omits internal requestId, round numbers, recordedBy, and mandatoryReviewHistory. */
export type PlanReviewBlocker = {
  scope: "plan" | "step";
  step?: string;
  state: "pending" | "rejected" | "unavailable_blocked";
  reviewer: string;
  revision: number;
  reason?: string;
  actionable_by: "reviewer" | "requester_or_coordinator" | "operator_or_coordinator";
  user_action_required: boolean;
  next_action: string;
};

function deriveReviewBlocker(
  gate: MandatoryReviewGate,
  currentRevision: number,
  scope: "plan" | "step",
  stepId?: string,
): PlanReviewBlocker {
  const effectiveState: "pending" | "rejected" | "unavailable_blocked" =
    gate.revision !== currentRevision || gate.state === "approved" ? "pending" : gate.state;
  const guidance: Record<
    "pending" | "rejected" | "unavailable_blocked",
    { actionable_by: PlanReviewBlocker["actionable_by"]; next_action: string }
  > = {
    pending: {
      actionable_by: "reviewer",
      next_action: "Waiting for independent review decision; no user action is required unless supplying requested materials.",
    },
    rejected: {
      actionable_by: "requester_or_coordinator",
      next_action: "Address the reviewer's objection, supply missing evidence or revise the plan, and request a new review round.",
    },
    unavailable_blocked: {
      actionable_by: "operator_or_coordinator",
      next_action: "Independent reviewer is temporarily unavailable; retry review once available or reassign to another reviewer.",
    },
  };
  const { actionable_by, next_action } = guidance[effectiveState];
  return {
    scope,
    ...(stepId ? { step: stepId } : {}),
    state: effectiveState,
    reviewer: gate.reviewer,
    revision: currentRevision,
    ...(gate.reason ? { reason: gate.reason } : {}),
    actionable_by,
    user_action_required: false,
    next_action,
  };
}

/** Derive the current public mandatory review blocker for a Plan (or its first active blocked step), if any.
 *  Single source of truth consumed by HTTP task views and read-only aside live state (CX-RA-09). */
export function planReviewBlocker(plan: Plan): PlanReviewBlocker | undefined {
  if (plan.state !== "active" || currentAcceptance(plan)) return undefined;
  if (planMandatoryReviewBlocked(plan) && plan.mandatoryReview) {
    return deriveReviewBlocker(plan.mandatoryReview, plan.revision, "plan");
  }
  for (const step of plan.steps) {
    if (step.status === "dropped" || step.cancelledAt !== undefined) continue;
    if (
      step.mandatoryReview?.required &&
      (step.mandatoryReview.state !== "approved" || step.mandatoryReview.revision !== step.revision)
    ) {
      return deriveReviewBlocker(step.mandatoryReview, step.revision, "step", step.id);
    }
  }
  return undefined;
}

export function stepNeedsApproval(plan: Plan, step: Step, mode: DecisionMode): boolean {
  return mode === "approve" && Boolean(step.check || step.assignee?.kind === "study" || step.assignee?.kind === "team") && plan.stepApprovals?.[step.id] !== plan.revision;
}

export function stepInputsReady(plan: Plan, step: Step): boolean {
  return step.inputs?.deliveries
    ? !bindInputs("", plan, step, () => true)?.items.some(item => item.required && item.missing)
    : dependencyInputs(plan, step.id).waiting.length === 0;
}

export function taskStatus(plan: Plan, deliveryReadable: boolean, waitingForUser: boolean, working: boolean, mode: DecisionMode = "auto", activeExecution?: boolean): TaskStatus {
  if (plan.state !== "active") return plan.state;
  const accepted = deliveryReadable ? currentAcceptance(plan) : undefined;
  if (accepted) return accepted.limitations.length ? "completed_with_limits" : "completed";
  if (waitingForUser || planNeedsApproval(plan, mode) || Object.values(plan.issues ?? {}).some(issue => issue.hold && issue.resolution?.state !== "resolved")) return "needs_you";
  if (planMandatoryReviewBlocked(plan)) return "blocked";
  if (working) return "working";
  if (plan.steps.some(step => (step.status === "pending" || step.status === "stale") && stepInputsReady(plan, step) && stepNeedsApproval(plan, step, mode))) return "needs_you";
  if (plan.steps.some(step => (step.status === "pending" || step.status === "stale") && stepInputsReady(plan, step) && stepMandatoryReviewBlocked(plan, step))) return "blocked";
  if (finished(plan)) return planReviewBlocker(plan) ? "blocked" : "awaiting_acceptance";
  if (plan.steps.some(step => step.status === "blocked" || step.status === "stale")) return "blocked";
  if (activeExecution === false) {
    // UX-W3-RAQS-V8-01: Brand-new unstarted drafted plans with all kept steps still pending and zero open issues
    // or review blockers report calm neutral "planned" instead of alarming red "blocked".
    const kept = plan.steps.filter(step => step.status !== "dropped");
    const hasOpenIssue = Object.values(plan.issues ?? {}).some(issue => issue.resolution?.state !== "resolved");
    const hasReviewBlocker = Boolean(planReviewBlocker(plan));
    const hasProgress = kept.some(step => step.status !== "pending");
    if (kept.length > 0 && !hasProgress && !hasOpenIssue && !hasReviewBlocker) return "planned";
    return "blocked";
  }
  return activeExecution === true || activeExecution === undefined ? "working" : "blocked";
}

/** A single delegation has the same Plan identity and remains traceable to its original Work. */
export function delegationPlan(doc: Plans, unit: string, goal: string, assignee: Assignee, status: StepStatus, root?: string): Plan {
  const id = `p${doc.next++}`;
  const plan: Plan = { id, goal, revision: 1, state: "active", steps: [{ id: "delegate", title: goal, assignee, dependsOn: [], revision: 1, status }], made: { by: "delegation", unit }, ...(root ? { root } : {}) };
  doc.plans[id] = plan;
  doc.order.push(id);
  return plan;
}

const SETTLED: ReadonlySet<StepStatus> = new Set(["delivered", "partial", "dropped"]);

export function adoptedItems(step: Step): AdoptedItem[] {
  if (step.status === "dropped") return [];
  const items = step.delivery?.items ?? [];
  return step.status === "stale" ? items.filter(item => item.stepRevision !== undefined) : items;
}

export type StepInput = StepDecision & { id: string; title: string; depends_on?: string[] };

/** A step's inputs as they are kept: the lists that name something. A re-sent step's empty lists are no change (C1
 * r52, finding 135: a delivered step re-sent with `memories: []` restarted). */
const inputsOf = (inputs: StepInputs | undefined): StepInputs | undefined => {
  const kept = Object.fromEntries(Object.entries(inputs ?? {}).filter(([key, items]) => key === "deliveries" || items?.length)) as StepInputs;
  return Object.keys(kept).length ? kept : undefined;
};

/** A step's decision as it is kept: only what was given, so steps without one stay as they were. */
const decisionOf = (input: StepDecision): StepDecision => {
  const inputs = inputsOf(input.inputs);
  return {
    ...(input.assignee ? { assignee: input.assignee } : {}),
    ...(input.deliverable ? { deliverable: input.deliverable } : {}),
    ...(input.produces?.length ? { produces: input.produces } : {}),
    ...(inputs ? { inputs } : {}),
    ...(input.check ? { check: input.check } : {}),
    ...(input.dispatch ? { dispatch: input.dispatch } : {}),
  };
};

/** Only these fields establish a different execution. Replays use the same contract. */
export function executionContract(step: StepDecision & { dependsOn: readonly string[] }) {
  const { check: _check, ...decision } = decisionOf(step);
  return { dependsOn: [...step.dependsOn].sort(), ...decision };
}

/** A step as a revision would re-send it, unchanged. */
export const asInput = (step: Step): StepInput => ({ id: step.id, title: step.title, depends_on: [...step.dependsOn], ...decisionOf(step) });

/** A step re-sent in a revision: what it gives replaces, what it leaves out stays, and an empty field clears. An agent
 * re-sending its plan names what changes; leaving a field out does not take it away, which used to restart delivered
 * steps re-sent without their inputs. */
function carried(old: Step | undefined, input: StepInput): { dependsOn: string[]; decision: StepDecision } {
  const merged: StepDecision = decisionOf(old ?? {});
  for (const key of ["assignee", "deliverable", "produces", "inputs", "check", "dispatch"] as const) {
    if (input[key] === undefined) continue;
    delete merged[key];
    Object.assign(merged, decisionOf({ [key]: input[key] }));
  }
  if (old?.inputs?.deliveries && !merged.inputs?.deliveries) merged.inputs = { ...merged.inputs, deliveries: [] };
  const requirements = merged.inputs?.deliveries;
  if (!requirements) return { dependsOn: [...(input.depends_on ?? old?.dependsOn ?? [])], decision: merged };
  const dependsOn = [...new Set(requirements.map(({ step }) => step))];
  const explicit = input.depends_on;
  if (explicit && (explicit.length !== dependsOn.length || !dependsOn.every(id => explicit.includes(id)))) {
    throw new RequestError(`Step ${input.id}: depends_on must agree with inputs.deliveries; omit it to derive the edges.`);
  }
  return { dependsOn, decision: merged };
}

/** Apply a new step list as one revision. Returns the ids of steps whose earlier work no longer counts. */
/** A title as written, without what an earlier rendering appended after it ("(after a, b)"), however many times. */
export const titleOf = (title: string): string => title.replace(/(?:\s*\(after [A-Za-z0-9_, -]+\))+\s*$/, "").trim() || title.trim();

export function revise(plan: PlanBody, goal: string, sent: readonly StepInput[], restart?: readonly string[] | "all", skipped?: readonly string[]): { plan: PlanBody; invalidated: string[]; changedContracts: string[] } {
  // A title copied back from an older rendering keeps its title (finding 145).
  const inputs = sent.map((input) => ({ ...input, title: titleOf(input.title) }));
  const ids = new Set<string>();
  for (const step of inputs) {
    if (ids.has(step.id)) throw new Error(`Duplicate step id ${step.id}`);
    ids.add(step.id);
  }
  const previous = new Map(plan.steps.map((step) => [step.id, step]));
  const skippedSet = new Set<string>();
  for (const id of skipped ?? []) {
    if (ids.has(id)) throw new RequestError(`Skipped step ${id} must be omitted from steps.`);
    const old = previous.get(id);
    if (!old || old.status === "dropped") throw new RequestError(`Skipped step ${id} is not a live step in this plan.`);
    skippedSet.add(id);
  }
  // Dependencies are checked as they will be: re-sent, or kept from the step as it was.
  const given = inputs.map((input) => ({ input, old: previous.get(input.id), ...carried(previous.get(input.id), input) }));
  const outputs = new Map(given.map(({ input, decision }) => [input.id, new Map(decision.produces?.map(item => [item.id, item]))]));
  for (const { input, dependsOn, decision } of given) {
    if (outputs.get(input.id)!.size !== (decision.produces?.length ?? 0)) throw new RequestError(`Step ${input.id} declares a duplicate output item`);
    if (decision.dispatch) {
      const { dispatch, assignee } = decision;
      const kind = assignee?.kind;
      if (!kind || kind === "self") throw new RequestError(`Step ${input.id} needs a delegated assignee to configure automatic dispatch`);
      if (dispatch.rule_drafts && (kind !== "team" || dispatch.study_draft)) throw new RequestError(`Step ${input.id} can use rule_drafts only for a fixed-rule Team without study_draft`);
      if (kind === "study" && !dispatch.study_draft) throw new RequestError(`Step ${input.id} needs a checked study_draft before automatic dispatch`);
      if (dispatch.study_draft && kind !== "study" && kind !== "team") throw new RequestError(`Step ${input.id} can use study_draft only for a Study or Team`);
      if (dispatch.returns && (kind === "study" || kind === "team")) throw new RequestError(`Step ${input.id} receives a Study or Team report; returns files is for work units`);
    }
    for (const dependency of dependsOn) {
      if (!ids.has(dependency)) throw new Error(`Step ${input.id} depends on unknown step ${dependency}`);
    }
    const requirements = decision.inputs?.deliveries ?? [];
    if (new Set(requirements.map(itemKey)).size !== requirements.length) throw new RequestError(`Step ${input.id} declares a duplicate input item`);
    for (const item of requirements) {
      const original = outputs.get(item.step)?.get(item.item);
      if (!original) throw new RequestError(`Step ${input.id} needs undeclared output ${itemKey(item)}`);
      if (item.verify === "schema" && !original.schema) throw new RequestError(`Step ${input.id} requires a declared schema on ${itemKey(item)}`);
    }
  }
  assertAcyclic(given.map(({ input, dependsOn }) => ({ ...input, depends_on: dependsOn })));
  const revision = plan.revision + 1;
  const changed = new Set<string>();
  const changedContracts: string[] = [];
  const steps: Step[] = given.map(({ input, old, dependsOn, decision }) => {
    // Work versions track execution. Titles and check-back wording can be updated without restarting the doer.
    const same = old && isDeepStrictEqual(executionContract(old), executionContract({ ...decision, dependsOn }));
    const reopens = Boolean(old && (restart === "all" ? old.cancelledAt !== undefined : restart?.includes(input.id)));
    if (same && old.status !== "dropped" && !reopens) {
      const { check: _was, ...kept } = old;
      return { ...kept, title: input.title, ...(decision.check ? { check: decision.check } : {}) };
    }
    changed.add(input.id);
    if (!same || old.status === "dropped") changedContracts.push(input.id);
    const added = old && !reopens && (decision.produces?.length ?? 0) > (old.produces?.length ?? 0) &&
      (old.produces ?? []).every(output => decision.produces?.some(next => isDeepStrictEqual(next, output))) &&
      isDeepStrictEqual(executionContract({ ...old, produces: undefined }), executionContract({ ...decision, dependsOn, produces: undefined }));
    const kept = added ? adoptedItems(old).map(item => ({
      ...item, stepRevision: item.stepRevision ?? old.revision, deliveryRevision: item.deliveryRevision ?? old.delivery!.revision,
    })) : [];
    const delivery = kept.length ? { ...old!.delivery!, items: kept, evidence: kept.map(item => item.ref) } : undefined;
    const carriedReviewHistory = old?.mandatoryReview?.required
      ? [...(old.mandatoryReviewHistory ?? []), plain(old.mandatoryReview)]
      : old?.mandatoryReviewHistory;
    const carriedReview: MandatoryReviewGate | undefined = old?.mandatoryReview?.required
      ? {
          required: true,
          requestId: `mrev-${randomUUID().slice(0, 12)}`,
          round: (old.mandatoryReview.round ?? 1) + 1,
          reviewer: old.mandatoryReview.reviewer,
          state: "pending",
          revision,
          reason: "Step revised; re-approval required",
          at: Date.now(),
        }
      : undefined;
    return {
      id: input.id,
      title: input.title,
      dependsOn,
      status: "pending",
      revision,
      ...decision,
      ...(delivery ? { delivery } : {}),
      ...(carriedReview ? { mandatoryReview: carriedReview } : {}),
      ...(carriedReviewHistory?.length ? { mandatoryReviewHistory: carriedReviewHistory } : {}),
    };
  });
  // Work with legacy whole-step dependencies was done against the superseded step contract.
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps) {
      if (changed.has(step.id) || step.inputs?.deliveries || !step.dependsOn.some((dependency) => changed.has(dependency))) continue;
      changed.add(step.id);
      grew = true;
      if (step.status !== "pending") {
        step.status = "stale";
        step.revision = revision;
      }
    }
  }
  const priorSkipped = plan.steps.filter((step) => !ids.has(step.id) && step.status === "dropped" && step.dropReason === "skipped");
  const dropped = plan.steps.filter((step) => !ids.has(step.id) && step.status !== "dropped");
  for (const step of priorSkipped) steps.push(step);
  for (const step of dropped) steps.push({ ...step, status: "dropped", dropReason: skippedSet.has(step.id) ? "skipped" : "replaced", revision });
  const next: PlanBody = { revision, steps, goal: goal || plan.goal };
  preserveOpenReviews(plan, next);
  for (const step of steps) {
    if (SETTLED.has(step.status)) continue;
    const old = previous.get(step.id);
    if (cancelledPrerequisite(next, step)) {
      step.status = "blocked";
    } else if ((step.status === "blocked" || step.status === "stale") && old?.status === "blocked" && cancelledPrerequisite(plan, old)) {
      step.revision = revision;
      step.status = "pending";
      changed.add(step.id);
    }
  }
  const invalidated = [...plan.steps.filter((step) => changed.has(step.id) || dropped.includes(step)).map((s) => s.id)];
  return { plan: next, invalidated, changedContracts: [...changedContracts, ...dropped.map(step => step.id)] };
}

/** Follow only still-needed edges. Settled steps and already adopted items stop the cancellation cascade. */
export function cancelledPrerequisite(plan: PlanBody, step: Step): string | undefined {
  const visited = new Set<string>();
  const visit = (current: Step): string | undefined => {
    if (current.cancelledAt !== undefined) return current.id;
    if (SETTLED.has(current.status) || visited.has(current.id)) return;
    visited.add(current.id);
    const parents = current.inputs?.deliveries
      ? bindStepItems(plan, current).filter(item => item.required && !item.adopted).map(item => item.step)
      : current.dependsOn;
    for (const id of parents) {
      const parent = plan.steps.find(item => item.id === id);
      if (parent) {
        const cancelled = visit(parent);
        if (cancelled) return cancelled;
      }
    }
  };
  return visit(step);
}

export function cancelStepInPlan(plan: Plan, id: string): string[] {
  if (plan.state === "cancelled") throw new RequestError(`Plan ${plan.id} was cancelled`);
  const step = plan.steps.find(item => item.id === id && item.status !== "dropped");
  if (!step || step.status === "delivered") throw new RequestError(`Step ${id} must have unfinished work to cancel it`);
  if (step.cancelledAt !== undefined) return [];
  step.cancelledAt = Date.now();
  const affected = plan.steps.filter(item => cancelledPrerequisite(plan, item) === id);
  for (const item of affected) item.status = "blocked";
  return affected.map(item => item.id);
}

function assertAcyclic(inputs: readonly StepInput[]): void {
  const edges = new Map(inputs.map((step) => [step.id, step.depends_on ?? []]));
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string): void => {
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") throw new Error(`Plan has a dependency cycle through ${id}`);
    state.set(id, "visiting");
    for (const next of edges.get(id) ?? []) visit(next);
    state.set(id, "done");
  };
  for (const id of edges.keys()) visit(id);
}

export function deliver(
  plan: PlanBody,
  stepId: string,
  status: "delivered" | "partial" | "blocked",
  summary: string,
  evidence: readonly string[],
  items: readonly Candidate[] = [],
  options: { producerIdentity?: ProducerIdentity; producerIdentities?: readonly ProducerIdentity[] } = {},
): Step {
  const step = plan.steps.find((item) => item.id === stepId);
  if (!step) throw new Error(`Unknown step ${stepId}`);
  if (step.status === "dropped") throw new Error(`Step ${stepId} was dropped in revision ${step.revision}`);
  const cancelled = cancelledPrerequisite(plan, step);
  if (cancelled) throw new RequestError(`Step ${stepId} is blocked by cancelled step ${cancelled}; revise the Plan before delivering it`);
  const waiting = step.inputs?.deliveries
    ? bindStepItems(plan, step).filter(item => item.required && !item.adopted).map(itemKey)
    : step.dependsOn.filter(
    (dependency) => !SETTLED.has(plan.steps.find((item) => item.id === dependency)?.status ?? "pending"),
  );
  if (status !== "blocked" && waiting.length) throw new Error(`Deliver ${waiting.join(", ")} before ${stepId}`);
  const declared = step.produces ?? [];
  const ids = new Set(items.map(item => item.id));
  if (ids.size !== items.length || items.some(item => !declared.some(output => output.id === item.id))) throw new RequestError(`Step ${stepId} must adopt distinct declared output items`);
  if (status === "blocked" && items.length) throw new RequestError("A blocked delivery cannot adopt output items");
  const previousDelivery = step.delivery;
  const already = adoptedItems(step);
  if (status === "blocked" && already.length) return step;
  const adopted = new Map(already.map(item => [item.id, {
    ...item,
    stepRevision: item.stepRevision ?? step.revision,
    deliveryRevision: item.deliveryRevision ?? previousDelivery!.revision,
  }]));
  for (const { accepted_for, replaces, ...item } of items) {
    const previous = adopted.get(item.id);
    const same = previous?.ref === item.ref;
    if (previous && !same && replaces !== previous.ref) throw new RequestError(`Step ${stepId} already adopted ${item.id}; use replaces with its exact current original`);
    if (!previous && replaces) throw new RequestError(`Step ${stepId}/${item.id} has no adopted original to replace`);
    const accepted = [...(same ? previous.accepted : [])];
    for (const id of new Set(accepted_for)) {
      const consumer = plan.steps.find(candidate => candidate.id === id && candidate.status !== "dropped");
      const requirement = consumer?.inputs?.deliveries?.find(need => need.step === stepId && need.item === item.id);
      if (!requirement) throw new RequestError(`Step ${id} does not request ${stepId}/${item.id}`);
      if (!accepted.some(check => check.step === id && check.condition === requirement.acceptance)) accepted.push({ step: id, condition: requirement.acceptance });
    }
    const itemContentHash = createHash("sha256")
      .update(JSON.stringify({ id: item.id, ref: item.ref, summary: item.summary }), "utf8")
      .digest("hex");
    adopted.set(
      item.id,
      same
        ? { ...previous, accepted, contentHash: previous.contentHash ?? itemContentHash }
        : { ...item, accepted, stepRevision: step.revision, deliveryRevision: plan.revision, contentHash: itemContentHash },
    );
  }
  if (status === "delivered" && declared.some(item => !adopted.has(item.id))) throw new RequestError(`Step ${stepId} is missing declared outputs; deliver it as partial`);
  const acceptedItems = [...adopted.values()];
  const citations = [...new Set([...evidence, ...acceptedItems.map(item => item.ref)])];
  if (status !== "blocked" && citations.length === 0) throw new Error("A delivery cites the evidence it rests on");
  const contentHash = computeDeliveryContentHash(summary, citations, acceptedItems);
  const producerIdentity = options.producerIdentity ?? step.delivery?.producerIdentity;
  // W3-RQ4-P1-06: Union producerIdentities across incremental/multi-unit deliveries whenever prior items or evidence
  // remain adopted (or step was partial), preventing a second unit's completion from erasing earlier producers.
  const retainsPriorWork =
    step.status === "partial" ||
    acceptedItems.some((item) => step.delivery?.items?.some((prev) => prev.id === item.id && prev.ref === item.ref)) ||
    (step.delivery?.evidence ?? []).some((e) => citations.includes(e));
  const rawProducers: ProducerIdentity[] = [];
  const pushProducer = (p?: ProducerIdentity) => {
    if (!p) return;
    const agentId = p.agentId?.trim() || undefined;
    const node = p.node?.trim() || undefined;
    const unitConversation = p.unitConversation?.trim() || undefined;
    if (!agentId && !node && !unitConversation) return;
    if (
      !rawProducers.some(
        (existing) =>
          (existing.agentId ?? "") === (agentId ?? "") &&
          (existing.node ?? "") === (node ?? "") &&
          (existing.unitConversation ?? "") === (unitConversation ?? ""),
      )
    ) {
      rawProducers.push({
        ...(agentId ? { agentId } : {}),
        ...(node ? { node } : {}),
        ...(unitConversation ? { unitConversation } : {}),
      });
    }
  };
  if (retainsPriorWork) {
    for (const prev of step.delivery?.producerIdentities ?? []) pushProducer(prev);
    pushProducer(step.delivery?.producerIdentity);
  }
  if (options.producerIdentities?.length) {
    for (const inc of options.producerIdentities) pushProducer(inc);
  } else if (!retainsPriorWork) {
    for (const prev of step.delivery?.producerIdentities ?? []) pushProducer(prev);
  }
  pushProducer(options.producerIdentity);
  const producerIdentities = rawProducers.length ? rawProducers : undefined;
  if (
    step.status === status &&
    step.delivery?.summary === summary &&
    isDeepStrictEqual(step.delivery.evidence, citations) &&
    isDeepStrictEqual(step.delivery.items ?? [], acceptedItems) &&
    step.delivery?.contentHash === contentHash &&
    isDeepStrictEqual(step.delivery?.producerIdentity, producerIdentity) &&
    isDeepStrictEqual(step.delivery?.producerIdentities, producerIdentities)
  ) return step;
  const nextSeq = (plan.deliverySeq ?? 0) + 1;
  plan.deliverySeq = nextSeq;
  step.status = status;
  step.delivery = {
    summary,
    evidence: citations,
    revision: plan.revision,
    at: Date.now(),
    deliverySeq: nextSeq,
    contentHash,
    ...(producerIdentity ? { producerIdentity } : {}),
    ...(producerIdentities?.length ? { producerIdentities } : {}),
    ...(acceptedItems.length ? { items: acceptedItems } : {}),
  };
  // C4BV3-01: Any delivery revision/re-delivery immediately invalidates any prior cohort_gate for this step.
  if (plan.cohortGates && step.id in plan.cohortGates) {
    delete plan.cohortGates[step.id];
  }
  return step;
}

/**
 * Portage T1 #5: Preserve ALL unresolved ChangeRequests & ReviewGaps across secondary plan revisions.
 * - Surviving steps retain their open `changeRequests` & `reviewGap` (and `attestations`/`blindDrafts` when delivery hash is unchanged).
 * - If a step with open `changeRequests` is dropped or replaced, its open `changeRequests` are hoisted onto `next.openChangeRequests`
 *   so NO secondary revision can silently drop unresolved review defects!
 */
export function preserveOpenReviews(previous: PlanBody, next: PlanBody): void {
  const prevById = new Map(previous.steps.map((s) => [s.id, s] as const));
  const hoisted: ChangeRequest[] = [
    ...(previous.openChangeRequests ?? []).filter((cr) => cr.status === "open").map((cr) => plain(cr)),
  ];
  const seenHoisted = new Set(hoisted.map((cr) => cr.id));

  for (const step of next.steps) {
    const old = prevById.get(step.id);
    if (!old) continue;
    const oldOpenCRs = (old.changeRequests ?? []).filter((cr) => cr.status === "open");
    if (step.status === "dropped") {
      for (const cr of oldOpenCRs) {
        if (!seenHoisted.has(cr.id)) {
          seenHoisted.add(cr.id);
          hoisted.push(plain(cr));
        }
      }
      continue;
    }
    if (oldOpenCRs.length) {
      const existingIds = new Set((step.changeRequests ?? []).map((cr) => cr.id));
      step.changeRequests = [
        ...(step.changeRequests ?? []),
        ...oldOpenCRs.filter((cr) => !existingIds.has(cr.id)).map((cr) => plain(cr)),
      ];
    }
    if (old.reviewGap && !step.reviewGap) {
      step.reviewGap = plain(old.reviewGap);
    }
    const sameDeliveryHash =
      Boolean(old.delivery?.contentHash) && old.delivery?.contentHash === step.delivery?.contentHash;
    if (sameDeliveryHash) {
      if (old.attestations?.length && !step.attestations?.length) {
        step.attestations = plain(old.attestations);
      }
      if (old.blindDrafts?.length && !step.blindDrafts?.length) {
        step.blindDrafts = plain(old.blindDrafts);
      }
    }
  }
  if (hoisted.length) next.openChangeRequests = hoisted;
  else delete next.openChangeRequests;
}

/** Resolve ALL authoritative producer identities for independent-review separation (C4BV4-02 / W3-RQ2-P1-06 fail-closed).
 * Includes BOTH the explicit delivery producerIdentity (delivering coordinator / source unit) AND `step.assignee.agent`
 * so delegating delivery via coordinator never lets the assigned agent self-attest or self-seal. */
function effectiveStepProducerIdentities(step: Step): ProducerIdentity[] {
  const out: ProducerIdentity[] = [];
  const push = (identity: ProducerIdentity | undefined) => {
    if (!identity) return;
    const id = identity.agentId?.trim() || identity.node?.trim() || "";
    const unit = identity.unitConversation?.trim() || "";
    if (!id && !unit) return;
    const normalized: ProducerIdentity = {
      ...(id ? { agentId: id, node: identity.node?.trim() || id } : {}),
      ...(unit ? { unitConversation: unit } : {}),
    };
    if (
      !out.some(
        (p) =>
          (p.agentId ?? "") === (normalized.agentId ?? "") &&
          (p.node ?? "") === (normalized.node ?? "") &&
          (p.unitConversation ?? "") === (normalized.unitConversation ?? ""),
      )
    ) {
      out.push(normalized);
    }
  };
  push(step.delivery?.producerIdentity);
  for (const extra of step.delivery?.producerIdentities ?? []) push(extra);
  if (step.assignee?.kind === "agent" && step.assignee.agent.trim()) {
    const agent = step.assignee.agent.trim();
    push({ agentId: agent, node: agent });
  }
  return out;
}

/**
 * Portage T1 #1-#4: Submit an independent review attestation bound to a step's exact live `contentHash`.
 * Enforces fail-closed:
 * 1) Complete read coverage (`422 incomplete_original`);
 * 2) Exact active upstream `contentHash` fence (`409 stale_input`);
 * 3) Disjoint independent reviewer identity (`422 review_identity_unavailable` / `403 independent_reviewer_required`);
 * 4) Verbatim `review:"quoted"` substring check (`422 unverified_quote`);
 * 5) Structured `attestations`, `changeRequests`, and `reviewGap` tracking.
 */
export function submitStepReviewAttestation(
  plan: PlanBody,
  options: {
    stepId: string;
    reviewer: string;
    reviewerIdentity?: ProducerIdentity;
    expectedContentHash: string;
    state: "approved" | "needs_changes" | "gap";
    originals: readonly { id: string; text: string }[];
    readProofs: readonly ReadReceipt[];
    requiredOriginalIds?: readonly string[];
    reviewMode?: "standard" | "blind" | "quoted";
    quotedCitations?: readonly QuotedCitation[];
    changeRequests?: readonly { summary: string; severity?: "blocking" | "advisory"; quoted?: QuotedCitation[] }[];
    reviewGap?: { reason: string; kind: "input" | "perspective" | "evidence" };
    blindCommitHash?: string;
    at?: number;
  },
): StepAttestation {
  const step = plan.steps.find((item) => item.id === options.stepId && item.status !== "dropped");
  if (!step || !step.delivery) {
    throw new ReviewGateError(422, "incomplete_original", `Step ${options.stepId} has no delivered artifact to review`);
  }

  // T1 #3 / C4BV4-02 / W3-RQ2-P1-06: Fail-closed independent reviewer identity check against ALL producer identities
  const effectiveProducers = effectiveStepProducerIdentities(step);
  if (effectiveProducers.length === 0) {
    throw new ReviewGateError(
      422,
      "review_identity_unavailable",
      `Step ${step.id} delivery lacks verifiable producerIdentity (cannot verify reviewer independence)`,
    );
  }
  try {
    for (const producer of effectiveProducers) {
      assertIndependentReviewerIdentity(producer, options.reviewerIdentity);
    }
  } catch (error) {
    if (error instanceof IndependentReviewerError) {
      throw new ReviewGateError(error.status, error.code, error.message);
    }
    throw error;
  }

  // T1 #2: Active upstream contentHash fence (409 stale_input)
  const liveHash =
    step.delivery.contentHash ??
    computeDeliveryContentHash(step.delivery.summary, step.delivery.evidence, step.delivery.items);
  if (options.expectedContentHash !== liveHash) {
    throw new ReviewGateError(
      409,
      "stale_input",
      `Step ${step.id} delivery changed (expected contentHash ${options.expectedContentHash}, live ${liveHash})`,
    );
  }

  // T1 #1: Complete original read-proof (422 incomplete_original).
  // C4BV2-04: Always include ALL delivered step evidence & item refs as required originals so passing
  // originals:[] / readProofs:[] on a step with delivered artifacts deterministically fails closed (422).
  if (options.state !== "gap") {
    const deliveredRefs = [
      ...step.delivery.evidence,
      ...(step.delivery.items ?? []).map((item) => item.ref),
    ];
    const effectiveRequired = [
      ...new Set([
        ...(options.requiredOriginalIds ?? []),
        ...deliveredRefs,
        ...options.originals.map((o) => o.id),
      ]),
    ];
    try {
      verifyCompleteReadProof(options.originals, options.readProofs, effectiveRequired);
    } catch (error) {
      if (error instanceof IncompleteOriginalError) {
        throw new ReviewGateError(422, "incomplete_original", error.message);
      }
      throw error;
    }
  }

  // T1 #4: Verbatim quoted citation verification for `review:"quoted"` or explicit citations
  const originalsById = new Map(options.originals.map((o) => [o.id, o.text] as const));
  const citationsToCheck: QuotedCitation[] = [
    ...(options.quotedCitations ?? []),
    ...(options.changeRequests ?? []).flatMap((cr) => cr.quoted ?? []),
  ];
  if (options.reviewMode === "quoted" && citationsToCheck.length === 0) {
    throw new ReviewGateError(422, "unverified_quote", 'review:"quoted" requires at least one verbatim quoted citation');
  }
  for (const citation of citationsToCheck) {
    const sourceText = originalsById.get(citation.sourceId);
    if (sourceText === undefined || !citation.quote || !sourceText.includes(citation.quote)) {
      throw new ReviewGateError(
        422,
        "unverified_quote",
        `Quoted citation for ${citation.sourceId} does not appear verbatim in the reviewed original`,
      );
    }
  }

  const at = options.at ?? Date.now();
  const createdCRIds: string[] = [];
  if (options.state === "needs_changes") {
    const incoming = options.changeRequests?.length
      ? options.changeRequests
      : [{ summary: "Reviewer requested changes without itemized summary", severity: "blocking" as const }];
    step.changeRequests = [...(step.changeRequests ?? [])];
    for (const cr of incoming) {
      const id = `cr-${createHash("sha256").update(JSON.stringify([step.id, options.reviewer, liveHash, cr.summary, at, createdCRIds.length])).digest("hex").slice(0, 12)}`;
      createdCRIds.push(id);
      step.changeRequests.push({
        id,
        reviewer: options.reviewer,
        ...(options.reviewerIdentity ? { reviewerIdentity: plain(options.reviewerIdentity) } : {}),
        summary: cr.summary,
        severity: cr.severity ?? "blocking",
        status: "open",
        targetStep: step.id,
        contentHash: liveHash,
        ...(cr.quoted?.length ? { quoted: plain(cr.quoted) } : {}),
        at,
      });
    }
  } else if (options.state === "approved") {
    // Explicit re-approval on the current digest resolves open changeRequests raised by this same reviewer for this step.
    for (const cr of step.changeRequests ?? []) {
      if (cr.status === "open" && cr.reviewer === options.reviewer) {
        cr.status = "resolved";
        cr.resolvedByRevision = plan.revision;
      }
    }
    if (step.reviewGap?.reviewer === options.reviewer) {
      step.reviewGap = null;
    }
  }

  let reviewGap: ReviewGap | undefined;
  if (options.state === "gap") {
    reviewGap = {
      reason: options.reviewGap?.reason || "Reviewer recorded an unresolved review gap",
      kind: options.reviewGap?.kind ?? "evidence",
      reviewer: options.reviewer,
      ...(options.reviewerIdentity ? { reviewerIdentity: plain(options.reviewerIdentity) } : {}),
      at,
    };
    step.reviewGap = reviewGap;
  }

  // C4BV3-01: Any post-gate needs_changes or gap immediately invalidates persisted cohort_gate for this step.
  if ((options.state === "needs_changes" || options.state === "gap") && plan.cohortGates && step.id in plan.cohortGates) {
    delete plan.cohortGates[step.id];
  }

  const attestation: StepAttestation = {
    id: `att-${createHash("sha256").update(JSON.stringify([step.id, options.reviewer, liveHash, options.state, at])).digest("hex").slice(0, 12)}`,
    reviewer: options.reviewer,
    reviewerIdentity: plain(options.reviewerIdentity!),
    state: options.state,
    contentHash: liveHash,
    readProofs: plain([...options.readProofs]),
    ...(options.reviewMode ? { reviewMode: options.reviewMode } : {}),
    ...(options.quotedCitations?.length ? { quotedCitations: plain([...options.quotedCitations]) } : {}),
    ...(createdCRIds.length ? { changeRequestIds: createdCRIds } : {}),
    ...(reviewGap ? { reviewGap } : {}),
    ...(options.blindCommitHash ? { blindCommitHash: options.blindCommitHash } : {}),
    at,
  };
  step.attestations = [...(step.attestations ?? []), attestation];
  return attestation;
}

/** Portage T1 #5: Commit a sealed blind review draft (isolated from peer reviewers until reveal). */
export function sealBlindDraft(
  plan: PlanBody,
  options: {
    stepId: string;
    reviewer: string;
    reviewerIdentity: ProducerIdentity;
    expectedContentHash: string;
    draftPayload: string;
    nonce?: string;
    at?: number;
  },
): BlindDraftEntry {
  const step = plan.steps.find((item) => item.id === options.stepId && item.status !== "dropped");
  if (!step || !step.delivery) {
    throw new ReviewGateError(422, "incomplete_original", `Step ${options.stepId} has no delivered artifact for blind review`);
  }
  const effectiveProducers = effectiveStepProducerIdentities(step);
  if (effectiveProducers.length === 0) {
    throw new ReviewGateError(
      422,
      "review_identity_unavailable",
      `Step ${step.id} delivery lacks verifiable producerIdentity (cannot verify blind reviewer independence)`,
    );
  }
  try {
    for (const producer of effectiveProducers) {
      assertIndependentReviewerIdentity(producer, options.reviewerIdentity);
    }
  } catch (error) {
    if (error instanceof IndependentReviewerError) {
      throw new ReviewGateError(error.status, error.code, error.message);
    }
    throw error;
  }
  const liveHash =
    step.delivery.contentHash ??
    computeDeliveryContentHash(step.delivery.summary, step.delivery.evidence, step.delivery.items);
  if (options.expectedContentHash !== liveHash) {
    throw new ReviewGateError(409, "stale_input", `Blind draft contentHash mismatch (expected ${options.expectedContentHash}, live ${liveHash})`);
  }
  const nonce = options.nonce ?? randomUUID();
  const commitHash = createHash("sha256").update(`${nonce}:${liveHash}:${options.draftPayload}`, "utf8").digest("hex");
  const sealedPayload = Buffer.from(options.draftPayload, "utf8").toString("base64");
  const entry: BlindDraftEntry = {
    id: `blind-${commitHash.slice(0, 12)}`,
    step: step.id,
    reviewer: options.reviewer,
    reviewerIdentity: plain(options.reviewerIdentity),
    contentHash: liveHash,
    commitHash,
    sealedPayload,
    nonce,
    sealedAt: options.at ?? Date.now(),
  };
  step.blindDrafts = [...(step.blindDrafts ?? []).filter((d) => !(d.reviewer === options.reviewer && d.contentHash === liveHash)), entry];
  return plain(entry);
}

/** Portage T1 #5: Read blind drafts visible to `viewerReviewer`: hides unrevealed peer drafts! */
export function visibleBlindDrafts(
  plan: PlanBody,
  stepId: string,
  viewerReviewer: string,
): { id: string; reviewer: string; commitHash: string; sealed: boolean; payload?: string }[] {
  const step = plan.steps.find((item) => item.id === stepId && item.status !== "dropped");
  if (!step?.blindDrafts?.length) return [];
  return step.blindDrafts.map((draft) => {
    const canSeePayload = draft.revealedAt !== undefined || draft.reviewer === viewerReviewer;
    return {
      id: draft.id,
      reviewer: draft.reviewer,
      commitHash: draft.commitHash,
      sealed: draft.revealedAt === undefined,
      ...(canSeePayload
        ? { payload: draft.revealedPayload ?? Buffer.from(draft.sealedPayload, "base64").toString("utf8") }
        : {}),
    };
  });
}

/** Portage T1 #5 / C4BV4-03: Reveal sealed blind drafts ONLY after >= 2 distinct required reviewers have committed on the live `contentHash`. */
export function revealBlindDrafts(
  plan: PlanBody,
  stepId: string,
  requiredReviewers: readonly string[],
  at = Date.now(),
): { reviewer: string; commitHash: string; payload: string }[] {
  const step = plan.steps.find((item) => item.id === stepId && item.status !== "dropped");
  if (!step?.delivery) {
    throw new ReviewGateError(422, "incomplete_original", `Step ${stepId} has no delivered artifact`);
  }
  const distinctRequired = [
    ...new Set(requiredReviewers.map((r) => (typeof r === "string" ? r.trim() : "")).filter(Boolean)),
  ];
  if (distinctRequired.length < 2) {
    throw new ReviewGateError(
      409,
      "blind_draft_sealed",
      `Cannot reveal blind drafts on ${stepId}: blind review requires at least 2 distinct required reviewers (got ${distinctRequired.length})`,
    );
  }
  const liveHash =
    step.delivery.contentHash ??
    computeDeliveryContentHash(step.delivery.summary, step.delivery.evidence, step.delivery.items);
  const matching = (step.blindDrafts ?? []).filter((d) => d.contentHash === liveHash);
  const missing = distinctRequired.filter((rev) => !matching.some((d) => d.reviewer === rev));
  if (missing.length) {
    throw new ReviewGateError(
      409,
      "blind_draft_sealed",
      `Cannot reveal blind drafts on ${stepId}: waiting for sealed commitments from ${missing.join(", ")}`,
    );
  }
  const revealed: { reviewer: string; commitHash: string; payload: string }[] = [];
  for (const draft of matching) {
    const decoded = Buffer.from(draft.sealedPayload, "base64").toString("utf8");
    const recomputed = createHash("sha256").update(`${draft.nonce}:${liveHash}:${decoded}`, "utf8").digest("hex");
    if (recomputed !== draft.commitHash) {
      throw new StaleInputError(`Blind draft ${draft.id} commitment verification failed`);
    }
    draft.revealedAt = draft.revealedAt ?? at;
    draft.revealedPayload = decoded;
    revealed.push({ reviewer: draft.reviewer, commitHash: draft.commitHash, payload: decoded });
  }
  return revealed;
}

/** Steps that still need work before the plan's goal can be delivered. */
export function outstanding(plan: PlanBody): Step[] {
  return plan.steps.filter((step) => !SETTLED.has(step.status) && step.status !== "blocked");
}

/** A plan is done when every step it keeps was delivered, in full or in part; a blocked step still waits. */
export const finished = (plan: PlanBody): boolean => {
  const live = plan.steps.filter((step) => step.status !== "dropped");
  return live.length > 0 && live.every((step) => step.status === "delivered" || step.status === "partial");
};

/** Every plan, oldest first, a cancelled one with its state: what the page shows of what happened (§228). */
export const everyPlan = (doc: Plans | undefined): Plan[] => (doc?.order ?? []).flatMap((id) => (doc!.plans[id] ? [doc!.plans[id]!] : []));

/** The plans still in play, oldest first: a cancelled one is kept only for the record. */
export const openPlans = (doc: Plans | undefined): Plan[] => everyPlan(doc).filter((plan) => plan.state !== "cancelled");

/** Every step of the open plans that still needs work. */
export const outstandingIn = (doc: Plans | undefined): Step[] => openPlans(doc).flatMap(outstanding);

/** The plan a call names; with none named, the conversation's one plan that is open and not finished. */
export function planOf(doc: Plans, id?: string): Plan {
  if (id) {
    const plan = doc.plans[id];
    // Calls of one message run together: a plan set in the same message is not there yet (S1 on r54, finding 143).
    if (!plan) throw new Error(`No plan ${id} here; the plans are ${doc.order.join(", ") || "none yet"}. A plan_set in the same message as this call applies only after it, and not at all when it was refused; call this again in your next message, once the plan is set`);
    return plan;
  }
  const open = openPlans(doc).filter((plan) => !finished(plan));
  if (open.length === 1) return open[0]!;
  if (!open.length) throw new Error("There is no open plan here; make one with plan_set. A plan_set in the same message as this call applies only after it, and not at all when it was refused; call this again in your next message, once the plan is set");
  throw new Error(`Name the plan: ${open.map((plan) => `${plan.id} (${plan.goal.slice(0, 80)})`).join("; ")}`);
}

export type ReviewReadRecord = {
  id: string;
  text: string;
  receipt: ReadReceipt;
  at: number;
  /** Monotonic delivery epoch snapshot captured across ancestor PlanDocs when this read was recorded (W3-RQ8-P2-04). */
  deliveryEpoch?: string;
  /** Per-step delivery epochs keyed by `<ownerConv>/<planId>/<stepId>` for exact attest validation (W3-RQ9-P1-01). */
  stepEpochs?: Record<string, string>;
};

export function computeStepDeliveryEpoch(plan: Pick<Plan, "id" | "deliverySeq">, step: Pick<Step, "id" | "delivery">): string {
  const del = step.delivery;
  return `${plan.id}#${plan.deliverySeq ?? 0}#${step.id}@${del?.deliverySeq ?? 0}:${del?.revision ?? 0}:${del?.at ?? 0}:${del?.contentHash ?? ""}`;
}

export type ReviewReadLedger = {
  reads: Record<string, ReviewReadRecord>;
};

export const ReviewReadLedgerDoc = defineDoc<ReviewReadLedger>({
  kind: "raqs.review-read-ledger",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ reads: {} }),
});

export type ReviewReadCoverage = {
  unit?: "chars" | "rows";
  offset?: number;
  endOffset?: number;
  total?: number;
  nextOffset?: number | null;
  complete?: boolean;
  isOverview?: boolean;
};

const MAX_REVIEW_LEDGER_TEXT = 500_000;

/** Record cryptographic ReadReceipts for handles actually read in this conversation (artifact_read, result_view,
 * work_result, output_read). Strictly preserves actual pagination/overview bounds so partial or overview reads
 * NEVER forge a complete-original ReadReceipt (W3-RQ2-P1-06 / W3-RQ5-P1-03). */
type UnitParentReader = (tx: Tx, id: ConversationId) => Promise<string | undefined>;
let readUnitParent: UnitParentReader | undefined;

/** Registered once by work.ts to let `recordReviewRead` walk `UnitInfoDoc.parent` without circular imports (W3-RQ6-P1-03). */
export function registerUnitParentReader(fn: UnitParentReader): void {
  readUnitParent = fn;
}

export async function recordReviewRead(
  api: Pick<ToolExecutionApi, "commit" | "conversationId">,
  handles: readonly string[],
  contentText: string,
  context: Context,
  coverage?: ReviewReadCoverage,
): Promise<void> {
  if (coverage?.isOverview) return;
  const unique = [...new Set(handles.map((h) => h.trim()).filter(Boolean))];
  if (!unique.length || !contentText) return;
  const unit: "chars" | "rows" = coverage?.unit === "rows" ? "rows" : "chars";
  const wasClipped = contentText.length > MAX_REVIEW_LEDGER_TEXT;
  const bounded = wasClipped ? contentText.slice(0, MAX_REVIEW_LEDGER_TEXT) : contentText;
  const sha = computeReadReceiptSha256(bounded);
  const now = Date.now();
  const offset = typeof coverage?.offset === "number" && Number.isFinite(coverage.offset) && coverage.offset >= 0 ? Math.floor(coverage.offset) : 0;
  const rawEndOffset = typeof coverage?.endOffset === "number" && Number.isFinite(coverage.endOffset) ? Math.floor(coverage.endOffset) : offset + bounded.length;
  const endOffset = wasClipped && unit === "chars" ? Math.min(rawEndOffset, offset + bounded.length) : rawEndOffset;
  // W3-RQ6-P2-03: Preserve legitimate empty 0-row list sections (`unit === "rows" && coverage.total === 0`).
  const total =
    typeof coverage?.total === "number" &&
    Number.isFinite(coverage.total) &&
    (unit === "rows" ? coverage.total >= 0 : coverage.total > 0)
      ? Math.floor(coverage.total)
      : Math.max(endOffset, bounded.length);
  const nextOffset =
    wasClipped
      ? endOffset
      : coverage?.nextOffset !== undefined
        ? coverage.nextOffset
        : endOffset < total
          ? endOffset
          : null;
  const isCompletePage = !wasClipped && (coverage?.complete !== false) && offset === 0 && nextOffset === null && endOffset >= total;
  await api.commit(async (tx) => {
    const doc = await tx.doc(ReviewReadLedgerDoc, api.conversationId);
    // W3-RQ6-P1-03: Walk UnitInfoDoc.parent / native conversation parent chain (up to 12 hops, cycle-guarded) so
    // delegated reviewer units observe redeliveries recorded on their coordinator/ancestor PlanDoc.
    const planDocs: { ownerKey: string; doc: Plans }[] = [];
    const seen = new Set<string>();
    let cur: ConversationId | undefined = api.conversationId;
    for (let depth = 0; cur !== undefined && depth < 12; depth += 1) {
      const key = conversationKey(cur);
      if (seen.has(key)) break;
      seen.add(key);
      planDocs.push({ ownerKey: key, doc: await tx.doc(PlanDoc, cur) });
      const parentStr: string | undefined = await readUnitParent?.(tx, cur);
      let nextId: ConversationId | undefined = parentStr ? conversationId(parentStr) : undefined;
      if (nextId === undefined) {
        const convRec = await tx.conversation(cur);
        const nativeParent = convRec?.parent?.conversationId;
        if (nativeParent !== undefined) nextId = nativeParent;
      }
      cur = nextId;
    }
    let maxAnyDeliveryAt = 0;
    const epochParts: string[] = [];
    const currentStepEpochs: Record<string, string> = {};
    for (const { ownerKey, doc: pDoc } of planDocs) {
      for (const plan of Object.values(pDoc.plans ?? {})) {
        const stepEpochs: string[] = [];
        for (const step of plan.steps ?? []) {
          const del = step.delivery;
          if (del) {
            if (typeof del.at === "number" && del.at > maxAnyDeliveryAt) {
              maxAnyDeliveryAt = del.at;
            }
            const token = `${step.id}@${del.deliverySeq ?? 0}:${del.revision}:${del.at}:${del.contentHash ?? ""}`;
            stepEpochs.push(token);
            currentStepEpochs[`${ownerKey}/${plan.id}/${step.id}`] = computeStepDeliveryEpoch(plan, step);
          }
        }
        epochParts.push(`${plan.id}#${plan.deliverySeq ?? 0}#${stepEpochs.join(",")}`);
      }
    }
    const currentDeliveryEpoch = epochParts.join("|");
    const latestDeliveryAtFor = (handle: string): number => {
      let latest = 0;
      const bare = normalizeUnitHandle(handle).stripped;
      for (const { doc: pDoc } of planDocs) {
        for (const plan of Object.values(pDoc.plans ?? {})) {
          for (const step of plan.steps ?? []) {
            const del = step.delivery;
            if (!del || typeof del.at !== "number") continue;
            const refs = [...(del.evidence ?? []), ...(del.items ?? []).map((i) => i.ref)];
            if (refs.some((r) => r.trim() === handle || normalizeUnitHandle(r).stripped === bare)) {
              if (del.at > latest) latest = del.at;
            }
          }
        }
      }
      return latest;
    };
    for (const handle of unique) {
      const prev = doc.reads[handle];
      const prevUnit: "chars" | "rows" = prev?.receipt.unit === "rows" ? "rows" : "chars";
      // W3-RQ7-P1-04 / W3-RQ8-P2-04: Compare BOTH monotonic `deliveryEpoch` (catches same-ms redeliveries!) AND
      // `latestDelAt` BEFORE contiguousMerge so pre-redelivery Page 1 can NEVER merge with post-redelivery Page 2.
      const latestDelAt = Math.max(latestDeliveryAtFor(handle), maxAnyDeliveryAt);
      const epochChanged = prev !== undefined && prev.deliveryEpoch !== undefined && prev.deliveryEpoch !== currentDeliveryEpoch;
      const timeStale = prev !== undefined && latestDelAt > 0 && prev.at < latestDelAt;
      // Merge contiguous pagination slices when a reviewer genuinely pages sequentially through an original.
      const isCharSlice = unit === "chars" && bounded.length === Math.max(0, endOffset - offset);
      const contiguousMerge =
        prev &&
        !isCompletePage &&
        !epochChanged &&
        !timeStale &&
        prevUnit === unit &&
        prev.receipt.offset === 0 &&
        typeof prev.receipt.endOffset === "number" &&
        (isCharSlice ? offset <= prev.receipt.endOffset : offset === prev.receipt.endOffset) &&
        endOffset > prev.receipt.endOffset &&
        endOffset <= total &&
        prev.receipt.total === total;
      if (contiguousMerge) {
        const overlap = isCharSlice ? Math.max(0, (prev.receipt.endOffset ?? 0) - offset) : 0;
        const rawMerged = isCharSlice ? prev.text + bounded.slice(overlap) : `${prev.text}\n${bounded}`;
        const mergedClipped = rawMerged.length > MAX_REVIEW_LEDGER_TEXT;
        const mergedText = mergedClipped ? rawMerged.slice(0, MAX_REVIEW_LEDGER_TEXT) : rawMerged;
        const mergedSha = computeReadReceiptSha256(mergedText);
        const mergedEnd = mergedClipped && unit === "chars" ? Math.min(endOffset, mergedText.length) : endOffset;
        const mergedNext =
          mergedClipped
            ? mergedEnd
            : nextOffset === null && mergedEnd >= total
              ? null
              : (nextOffset ?? (mergedEnd < total ? mergedEnd : null));
        const mergedReceipt: ReadReceipt = {
          source: handle,
          page:
            unit === "rows"
              ? { offset: 0, returned_items: mergedEnd, total_items: total, next_offset: mergedNext }
              : { offset: 0, returned_chars: mergedText.length, total_chars: total, next_offset: mergedNext },
          sha256: mergedSha,
          kind: "page",
          unit,
          offset: 0,
          endOffset: mergedEnd,
          total,
          nextOffset: mergedNext,
        };
        doc.reads[handle] = { id: handle, text: mergedText, receipt: mergedReceipt, at: now, deliveryEpoch: currentDeliveryEpoch, stepEpochs: { ...currentStepEpochs } };
        continue;
      }
      // Never overwrite a previously complete read with a partial snippet — UNLESS the previous complete receipt
      // is stale after a redelivery (regardless of offset: W3-RQ9-P1-01) or an offset=0 read shows a modified original.
      if (prev && prev.receipt.offset === 0 && prev.receipt.nextOffset === null && !isCompletePage) {
        const staleOrChanged =
          epochChanged ||
          timeStale ||
          (offset === 0 &&
            (prevUnit !== unit ||
              prev.receipt.total !== total ||
              (unit === "chars" && !prev.text.startsWith(bounded))));
        if (!staleOrChanged) {
          continue;
        }
      }
      const receipt: ReadReceipt = {
        source: handle,
        page:
          unit === "rows"
            ? { offset, returned_items: Math.max(0, endOffset - offset), total_items: total, next_offset: nextOffset }
            : { offset, returned_chars: bounded.length, total_chars: total, next_offset: nextOffset },
        sha256: sha,
        kind: "page",
        unit,
        offset,
        endOffset,
        total,
        nextOffset,
      };
      doc.reads[handle] = { id: handle, text: bounded, receipt, at: now, deliveryEpoch: currentDeliveryEpoch, stepEpochs: { ...currentStepEpochs } };
    }
    const keys = Object.keys(doc.reads);
    if (keys.length > 48) {
      keys
        .sort((a, b) => (doc.reads[a]?.at ?? 0) - (doc.reads[b]?.at ?? 0))
        .slice(0, keys.length - 48)
        .forEach((k) => delete doc.reads[k]);
    }
  }, context);
}

/** What one step's direct dependency delivered: the reference a work unit on that step starts from. */
export type InputRef = { plan: string; step: string; title: string; status: "delivered" | "partial"; summary: string; evidence: string[]; contentHash?: string };

export type BoundItem = ItemRequirement & {
  adopted?: InputRef & { stepRevision: number; deliveryRevision: number };
  missing?: "not adopted" | "acceptance not met" | "unreadable";
};
export type InputBinding = { owner: string; plan: string; step: string; stepRevision: number; items: BoundItem[] };

export const itemKey = ({ step, item }: Pick<ItemRequirement, "step" | "item">): string => `${step}/${item}`;

export function planIssue(plan: Plan, owner: ConversationId, step: string, reason: PlanIssueReason, summary: string, item?: string): PlanIssue {
  const identity = createHash("sha256").update(JSON.stringify([owner, plan.id, step, item ?? null, reason])).digest("hex").slice(0, 24);
  const id = `issue-${identity}`;
  if (!plan.issues) plan.issues = {};
  if (!plan.issues[id]) plan.issues[id] = { id, step, ...(item ? { item } : {}), reason, summary, decisions: [] };
  return plan.issues[id]!;
}

function upstreamOf(plan: PlanBody, step: string, requiredOnly = false): Set<string> {
  const seen = new Set<string>();
  const steps = new Map(plan.steps.filter(step => step.status !== "dropped").map(step => [step.id, step]));
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const step = steps.get(id);
    const parents = requiredOnly && step?.inputs?.deliveries ? step.inputs.deliveries.filter(item => item.required).map(item => item.step) : step?.dependsOn ?? [];
    for (const parent of parents) visit(parent);
  };
  visit(step);
  return seen;
}

export const repairSchema = Type.Object({
  issue: Type.String({ pattern: "^issue-[a-f0-9]{24}$", description: "The issueId in this Plan's exception record" }),
  why: Type.String({ minLength: 1, maxLength: 1200, description: "How the changed execution contract addresses the issue" }),
});

type PlanRepair = { issue: string; why: string };

export function requirePlanRepair(plan: Plan | undefined, repair: PlanRepair, key: string): PlanIssue {
  const issue = plan?.issues?.[repair.issue];
  if (!issue) throw new RequestError("Name an issue in the Plan being repaired");
  if (!repair.why.trim()) throw new RequestError("Explain how the repair will address the issue");
  if (issue.hold) throw new RequestError(`Issue ${issue.id} still needs its user decision`);
  if (issue.decisions.some(decision => decision.action === "replan" && decision.key !== key)) throw new RequestError(`Issue ${issue.id} has used its one repair revision`);
  return issue;
}

export const repairChain = (plan: PlanBody, issue: PlanIssue): ReadonlySet<string> => upstreamOf(plan, issue.step);

export function holdPlanIssue(plan: Plan, id: string, question: number): void {
  const issue = plan.issues?.[id];
  if (!issue || issue.resolution?.state === "resolved") throw new RequestError("Use the id of an unresolved issue in this Plan");
  if (issue.hold) throw new RequestError(`Issue ${id} already has a user question`);
  issue.hold = { question, revision: plan.revision };
}

export const issueHolding = (plan: Plan, step: string): PlanIssue | undefined => {
  const chain = upstreamOf(plan, step, true);
  return Object.values(plan.issues ?? {}).find(issue => issue.hold && chain.has(issue.step));
};

export const issueBlockingResume = (plan: Plan, step: string): boolean => {
  const chain = upstreamOf(plan, step, true);
  return Object.values(plan.issues ?? {}).some(issue => chain.has(issue.step) && Boolean(issue.hold || issue.resolution?.state === "blocked"));
};

export function resolveSatisfiedIssues(
  plan: Plan,
  stepId: string,
  status: "delivered" | "partial" | "blocked",
  accepted: readonly { id: string; ref: string }[],
  currentIssues: readonly PlanIssue[] = [],
): void {
  if (status === "blocked") return;
  for (const issue of Object.values(plan.issues ?? {})) {
    if (issue.step !== stepId || issue.hold || currentIssues.includes(issue)) continue;
    if (issue.item !== undefined) {
      if (accepted.some(item => item.id === issue.item && item.ref !== issue.original?.ref)) {
        issue.resolution = { state: "resolved", why: "A qualified exact original was adopted", revision: plan.revision };
      }
    } else if (status === "delivered") {
      issue.resolution = { state: "resolved", why: "The step completed and delivered its outputs", revision: plan.revision };
    }
  }
}

/** Resolve requirements against the current adopted facts. The Work reader applies the consumer's read domain. */
function bindStepItems(plan: PlanBody, consumer: Step, planId = "", canRead: (ref: string) => boolean = () => true): BoundItem[] {
  return (consumer.inputs?.deliveries ?? []).map(requirement => {
    const source = plan.steps.find(step => step.id === requirement.step);
    if (!source) return { ...requirement, missing: "not adopted" };
    const item = adoptedItems(source).find(item => item.id === requirement.item);
    if (!item) return { ...requirement, missing: "not adopted" };
    if (!item.accepted.some(check => check.step === consumer.id && check.condition === requirement.acceptance)) return { ...requirement, missing: "acceptance not met" };
    if (!canRead(item.ref)) return { ...requirement, missing: "unreadable" };
    return { ...requirement, adopted: {
      plan: planId, step: source.id, title: source.title, status: source.status === "delivered" ? "delivered" : "partial", summary: item.summary, evidence: [item.ref],
      stepRevision: item.stepRevision ?? source.revision, deliveryRevision: item.deliveryRevision ?? source.delivery!.revision,
    } };
  });
}

export function bindInputs(owner: string, plan: Plan, step: Step, canRead: (ref: string) => boolean): InputBinding | undefined {
  if (!step.inputs?.deliveries) return undefined;
  return { owner, plan: plan.id, step: step.id, stepRevision: step.revision, items: bindStepItems(plan, step, plan.id, canRead) };
}

export function requireInputs(binding: InputBinding | undefined): void {
  const missing = binding?.items.filter(item => item.required && item.missing) ?? [];
  if (missing.length) throw new RequestError(`Step ${binding!.step} is waiting for required inputs: ${missing.map(item => `${itemKey(item)} (${item.missing})`).join(", ")}`);
}

/** Only execution facts belong in the attempt key. Titles and summaries can change without changing an original. */
export const boundOriginals = (binding: InputBinding | undefined) =>
  binding?.items.map(item => [itemKey(item), item.adopted?.stepRevision, item.adopted?.evidence, item.missing]).sort(([a], [b]) => String(a).localeCompare(String(b)));

export function requirePlanAdmission(plan: Plan, step: Step, mode: DecisionMode): void {
  if (plan.state !== "active") throw new RequestError(`Plan ${plan.id} is ${plan.state}; ${plan.state === "paused" ? "resume it before continuing its work" : "make a new plan for this work"}`);
  const cancelled = cancelledPrerequisite(plan, step);
  if (cancelled) throw new RequestError(`Step ${step.id} is blocked by cancelled step ${cancelled}; revise the Plan before starting it`);
  if (planMandatoryReviewBlocked(plan)) {
    throw new RequestError(
      `Plan ${plan.id} revision ${plan.revision} is blocked by mandatory review gate (${plan.mandatoryReview!.reviewer}: ${plan.mandatoryReview!.state}${plan.mandatoryReview!.reason ? ` — ${plan.mandatoryReview!.reason}` : ""})`,
    );
  }
  if (stepMandatoryReviewBlocked(plan, step)) {
    throw new RequestError(
      `Step ${step.id} is blocked by mandatory review gate (${step.mandatoryReview!.reviewer}: ${step.mandatoryReview!.state}${step.mandatoryReview!.reason ? ` — ${step.mandatoryReview!.reason}` : ""})`,
    );
  }
  const upstreamIds = upstreamOf(plan, step.id, true);
  for (const uid of upstreamIds) {
    const target = plan.steps.find((s) => s.id === uid && s.status !== "dropped");
    const blockingCR = target?.changeRequests?.find((cr) => cr.status === "open" && cr.severity === "blocking");
    if (blockingCR) {
      throw new ReviewGateError(
        409,
        "open_review_unresolved",
        `Step ${step.id} is blocked by unresolved change request ${blockingCR.id} on ${blockingCR.targetStep}: ${blockingCR.summary}`,
      );
    }
    if (target?.reviewGap) {
      throw new ReviewGateError(
        409,
        "open_review_unresolved",
        `Step ${step.id} is blocked by unresolved review gap on ${target.id} (${target.reviewGap.kind}: ${target.reviewGap.reason})`,
      );
    }
  }
  if (planNeedsApproval(plan, mode)) {
    throw new RequestError(`Plan ${plan.id} revision ${plan.revision} needs the user's approval before work starts`);
  }
  const held = issueHolding(plan, step.id);
  if (held) throw new RequestError(`Step ${step.id} is waiting for the user's answer on ${held.id}`);
  const concerns = plan.reviewConcerns?.filter(item => concernAppliesToStep(item, step.id));
  if (concerns?.length) throw new RequestError(`Step ${step.id} has unresolved Planner review concerns: ${concerns.map(item => item.text).join(" ")}`);
  if (stepNeedsApproval(plan, step, mode)) {
    throw new RequestError(`Step ${step.id} in ${plan.id} revision ${plan.revision} needs the user's decision before work starts. Use ask_user with plan "${plan.id}" and step "${step.id}" to request this approval.`);
  }
}

/** True when a Plan-scoped question no longer matches the live Plan revision or issue hold it was asked against. */
export function planQuestionStale(
  plans: Plans | undefined,
  question: { id?: number; plan?: string; planRevision?: number; issue?: string },
): boolean {
  if (!question.plan) return false;
  const plan = plans?.plans[question.plan];
  if (!plan || plan.state === "cancelled") return true;
  if (question.issue) {
    const issue = plan.issues?.[question.issue];
    return !issue?.hold || issue.hold.question !== question.id || issue.hold.revision !== question.planRevision;
  }
  return question.planRevision !== undefined && plan.revision !== question.planRevision;
}

/** True when a main-conversation question is still open and valid against the live Plans document. */
export function isOpenConversationQuestion(
  plans: Plans | undefined,
  question: { id?: number; answered?: boolean; plan?: string; planRevision?: number; issue?: string } | undefined,
): boolean {
  return Boolean(question && !question.answered && !(question.plan && planQuestionStale(plans, question)));
}

/** Bind a user choice to the exact Plan scope shown in the question. */
export async function approvePlanQuestion(
  tx: Tx, owner: ConversationId, user: ConversationId,
  question: { id?: number; plan?: string; planRevision?: number; planStep?: string; issue?: string },
  answer: string, skipped: boolean, setMode: (mode: DecisionMode) => Promise<void>,
): Promise<Plan | undefined> {
  if (!question.plan) return;
  const plan = (await tx.doc(PlanDoc, owner)).plans[question.plan];
  if (!plan || plan.state === "cancelled") return;
  if (question.issue) {
    const issue = plan.issues?.[question.issue];
    if (!issue?.hold || issue.hold.question !== question.id || issue.hold.revision !== question.planRevision) return;
    delete issue.hold;
    if (skipped) {
      issue.resolution = { state: "blocked", why: "The user skipped the required question", revision: plan.revision };
      const step = plan.steps.find(item => item.id === issue.step && item.status !== "dropped");
      if (step && !adoptedItems(step).length && step.status !== "delivered" && step.status !== "partial") step.status = "blocked";
      return;
    }
    return plain(plan);
  }
  if (skipped || plan.revision !== question.planRevision) return;
  if (question.planStep) {
    if (answer.trim() !== "Go ahead") return;
    if (!plan.stepApprovals) plan.stepApprovals = {};
    plan.stepApprovals[question.planStep] = plan.revision;
  } else {
    const entry = (await tx.doc(ConversationsDoc)).items[conversationKey(user)];
    if (!entry) return;
    const mode = planAnswerMode(answer);
    await setMode(mode);
    if (mode === "plan") return;
    plan.approval = { revision: plan.revision };
  }
  return plain(plan);
}

export function selectInputs(binding: InputBinding | undefined, requested: readonly string[] | undefined, canRead: (ref: string) => boolean): InputBinding | undefined {
  if (binding?.items.length && requested === undefined) throw new RequestError("Choose members[].inputs from the team's bound input keys; use [] for a member that needs none");
  const keys = new Set(requested ?? []);
  for (const key of keys) {
    if (!binding?.items.some(item => itemKey(item) === key)) throw new RequestError(`${key} is outside the team's bound inputs`);
  }
  if (!binding) return undefined;
  const items = binding.items.filter(item => keys.has(itemKey(item))).map(item => {
    if (!item.adopted || item.adopted.evidence.every(canRead)) return item;
    const { adopted: _original, ...request } = item;
    return { ...request, missing: "unreadable" as const };
  });
  return { ...binding, items };
}

export function renderBinding(binding: InputBinding): string {
  if (!binding.items.length) return "";
  return ["Inputs for this assignment. Read the exact original before relying on its claims.", ...binding.items.map(item =>
    `- ${itemKey(item)} (${item.required ? "required" : "optional"}; requires ${item.acceptance}): ${item.adopted ? `${item.adopted.summary} [evidence: ${item.adopted.evidence.join(", ")}]` : `missing — ${item.missing}`}`,
  )].join("\n");
}

/** What the steps a step waits for delivered, as references; and those not delivered yet. Only direct dependencies
 * pass: what they built on reaches the step through them. */
export function dependencyInputs(plan: Plan, stepId: string): { inputs: InputRef[]; waiting: string[] } {
  const inputs: InputRef[] = [];
  const waiting: string[] = [];
  for (const id of plan.steps.find((item) => item.id === stepId)?.dependsOn ?? []) {
    const dependency = plan.steps.find((item) => item.id === id);
    if (dependency?.delivery && (dependency.status === "delivered" || dependency.status === "partial")) {
      if (!dependency.produces?.length) {
        const contentHash =
          dependency.delivery.contentHash ??
          computeDeliveryContentHash(dependency.delivery.summary, dependency.delivery.evidence, dependency.delivery.items);
        inputs.push({
          plan: plan.id,
          step: dependency.id,
          title: dependency.title,
          status: dependency.status,
          summary: dependency.delivery.summary,
          evidence: [...dependency.delivery.evidence],
          contentHash,
        });
      }
    } else waiting.push(id);
  }
  return { inputs, waiting };
}

/** The references as a work unit reads them with its objective. A study reads only the sources its request admits, so
 * it is given the summaries its request was drafted from without handles it has no reader for (C03 on B07a: a research
 * unit told to read through them tried artifact_read on a work reference). */
export function renderInputs({ inputs, waiting }: { inputs: readonly InputRef[]; waiting: readonly string[] }, readable = true): string {
  if (!inputs.length && !waiting.length) return "";
  const lead = readable
    ? "What the steps this work depends on delivered. The summaries are not the originals: read what you need through the evidence handles."
    : "What the steps this study depends on delivered, as summaries: its request was drafted from them, and a study reads only the sources its request admits.";
  return [
    ...(inputs.length
      ? [lead, ...inputs.map((input) => `- ${input.title} (${input.step}${input.status === "partial" ? ", in part" : ""}): ${input.summary}${readable && input.evidence.length ? ` [evidence: ${input.evidence.join(", ")}]` : ""}${input.contentHash ? ` [content_hash: ${input.contentHash}]` : ""}`)]
      : []),
    ...(waiting.length ? [`Not delivered yet: ${waiting.join(", ")}. Their results reach you only if the agent that started you sends them.`] : []),
  ].join("\n");
}

/** The one plan a conversation's code writes, such as a team lead's stages: made on first use. */
export async function ownPlan(tx: Tx, conversation: ConversationId, internal?: "team_stages"): Promise<Plan> {
  const doc = await tx.doc(PlanDoc, conversation);
  if (!doc.plans.p1) {
    doc.plans.p1 = { id: "p1", goal: "", revision: 0, steps: [], state: "active", ...(internal ? { internal } : {}) };
    doc.order.push("p1");
    doc.next = Math.max(doc.next, 2);
  } else if (internal && !doc.plans.p1.internal) {
    doc.plans.p1.internal = internal;
  }
  return doc.plans.p1;
}

export function renderPlan(plan: Plan, name?: (id: string) => string | undefined): string {
  if (plan.steps.length === 0) return "";
  const acceptance = currentAcceptance(plan);
  const reviewTag = plan.mandatoryReview?.required
    ? `, mandatory review (${plan.mandatoryReview.reviewer}: ${plan.mandatoryReview.state})`
    : "";
  const state = `${plan.state === "active" ? "" : `, ${plan.state}`}${acceptance ? acceptance.limitations.length ? ", accepted with limits" : ", accepted" : finished(plan) ? ", steps settled" : ""}${plan.approval && plan.approval.revision !== plan.revision ? ", awaiting approval" : ""}${reviewTag}`;
  const lines = plan.steps.map((step) => {
    // What the step depends on goes in the bracket with its decision, so the title reads as the title: one copied back
    // into plan_set is the same title (S1 on r56, finding 145: "(after verify-data)" copied back restarted a team).
    const requirements = step.inputs?.deliveries;
    const needs = requirements ? requirements.map(item => `${itemKey(item)} (${item.required ? "required" : "optional"}: ${item.acceptance})`).join(", ") : "";
    const outputs = step.produces?.map(item => `${item.id} (${item.description})`).join(", ");
    const stepReview = step.mandatoryReview?.required ? `mandatory review (${step.mandatoryReview.reviewer}: ${step.mandatoryReview.state})` : "";
    const decided = [needs ? `needs ${needs}` : step.dependsOn.length ? `after ${step.dependsOn.join(", ")}` : "", step.assignee ? `by ${doerOf(step.assignee, name)}` : "", step.deliverable ? `hands back: ${step.deliverable}` : "", outputs ? `produces ${outputs}` : "", step.check ? `check: ${step.check}` : "", step.dispatch ? "host starts when admitted" : "", stepReview].filter(Boolean).join("; ");
    const cancelled = cancelledPrerequisite(plan, step);
    const deliveryHashTag =
      step.delivery && step.status !== "stale"
        ? ` [content_hash: ${step.delivery.contentHash ?? computeDeliveryContentHash(step.delivery.summary, step.delivery.evidence, step.delivery.items)}]`
        : "";
    const note = cancelled ? ` — ${cancelled === step.id ? "Cancelled" : `Upstream step ${cancelled} was cancelled`}`
      : step.delivery && step.status !== "stale" ? ` — ${step.delivery.summary.slice(0, 160)}${deliveryHashTag}` : "";
    const statusLabel = step.status === "dropped" && step.dropReason === "skipped" ? "skipped" : step.status;
    return `- [${statusLabel}] ${step.id}: ${step.title}${decided ? ` [${decided}]` : ""}${note}`;
  });
  const concerns = plan.reviewConcerns?.map((item, index) => {
    const missing = item.missingTargets?.length
      ? ` [original target ${item.missingTargets.join(", ")} no longer in plan${item.steps.length ? `; holding replacement step(s): ${item.steps.join(", ")}` : "; resolve explicitly with plan_set resolve_review"}]`
      : "";
    return `(${index + 1}) ${item.text}${missing}`;
  }) ?? [];
  const review = concerns.length ? `\nA review of the plan still finds: ${concerns.join(" ")} Revise the plan with plan_set where they hold, or raise them with the user.` : "";
  const reviewNotice = plan.reviewStatus?.state === "unavailable"
    ? `\nPlan review unavailable (${plan.reviewStatus.reason}${plan.reviewStatus.detail ? `: ${plan.reviewStatus.detail}` : ""}); ${concerns.length ? "prior review concerns retained until resolved or re-reviewed." : "proceeding unreviewed."}`
    : "";
  const mandatoryNotice = plan.mandatoryReview?.required && (plan.mandatoryReview.state !== "approved" || plan.mandatoryReview.revision !== plan.revision)
    ? `\nMandatory review gate (${plan.mandatoryReview.reviewer}): ${plan.mandatoryReview.state}${plan.mandatoryReview.reason ? ` — ${plan.mandatoryReview.reason}` : ""}.`
    : "";
  const issues = Object.values(plan.issues ?? {}).filter(issue => issue.resolution?.state !== "resolved").slice(-8).map(issue =>
    `- ${issue.id} ${issue.step}${issue.item ? `/${issue.item}` : ""} (${issue.reason}${issue.hold ? ", waiting for the user" : ""}): ${issue.summary.slice(0, 320)}`);
  return `[Plan ${plan.id}, revision ${plan.revision}${state}] Goal: ${plan.goal}\n${lines.join("\n")}${review}${reviewNotice}${mandatoryNotice}${issues.length ? `\nOpen issues:\n${issues.join("\n")}` : ""}`;
}

/** At most this many plans ride along with a request, the latest. */
const SHOWN = 8;

/** The open plans as one note, the latest last: in full while they have work left, and the latest finished one too;
 * one line for each earlier finished one, whose deliveries were already used. */
export function renderPlans(doc: Plans | undefined): string {
  const shown = openPlans(doc).slice(-SHOWN);
  const latestDone = shown.findLast(finished);
  return shown
    .map((plan) => (finished(plan) && plan !== latestDone ? `[Plan ${plan.id}, done] Goal: ${plan.goal}` : renderPlan(plan)))
    .filter(Boolean)
    .join("\n\n");
}

/** Who does a step, in words: for the plan as agents read it. */
/** Who does a step, as an agent reads it; `name` gives a roster agent's name beside its id, when the caller knows it. */
export const doerOf = (assignee: Assignee, name?: (id: string) => string | undefined): string =>
  assignee.kind === "agent" ? (name?.(assignee.agent) ? `${name(assignee.agent)} (${assignee.agent})` : assignee.agent) : assignee.kind === "team" ? `a ${assignee.topology} team` : assignee.kind === "self" ? "you" : assignee.kind === "study" ? "a study" : "a general unit";

/** A step as the plan's owner writes it (plan_set), or as the Planner writes it for its caller (`for: "caller"`): the
 * same fields, worded for who reads them. */
const itemId = Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,40}$" });

const stepSchemaFor = (reader: "owner" | "caller") => {
  const [self, your, back] = reader === "owner" ? ["yourself", "your", "you come back to the user, or plan again"] : ["the caller itself", "the caller's", "the caller comes back to the user, or plans again"];
  const assignee = Type.Union([
    Type.Object({ kind: Type.Literal("self") }),
    Type.Object({ kind: Type.Literal("agent"), agent: Type.String({ minLength: 1, description: `The roster agent, one of ${your} direct reports; or a plugin agent ${reader === "owner" ? "you are" : "the caller is"} offered, by its qualified name` }) }),
    Type.Object({ kind: Type.Literal("general") }),
    Type.Object({ kind: Type.Literal("team"), topology: Type.String({ minLength: 1 }) }),
    Type.Object({ kind: Type.Literal("study") }),
  ]);
  return Type.Object({
    id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,40}$", description: "Stable step id; keep it across revisions." }),
    title: Type.String({ minLength: 1, maxLength: 300, description: "What the step does, in plain words: the user sees it as progress. No ids, field names or tool names." }),
    depends_on: Type.Optional(Type.Array(Type.String())),
    assignee: Type.Optional({ ...assignee, description: `Who does it: ${self} (self), one of ${your} reports (agent), a general unit, a team of a topology, or a study. A part split among several doers that are then combined is a general unit's, as their coordinator: it hands each piece to the report that owns that kind of work and combines what comes back.${reader === "owner" ? " When you are a general unit yourself, you are that coordinator: give each piece its own step with its doer." : " When the caller is a general unit itself, it is that coordinator: give each piece its own step with its doer."} Work started on the step follows it.` }),
    deliverable: Type.Optional(Type.String({ maxLength: 600, description: 'What the step hands back, named as a thing in one short phrase (such as "page-cited claims, with how many were checked"), not as instructions' })),
    produces: Type.Optional(Type.Array(Type.Object({
      id: itemId,
      description: Type.String({ minLength: 1, maxLength: 300 }),
      schema: Type.Optional(Type.Record(Type.String(), Type.Unsafe<JsonValue>({}), { description: "Optional JSON Schema the exact returned Work file or answer must satisfy." })),
    }), { maxItems: 20, description: "Named outputs another step needs. Give each independently usable original its own id." })),
    inputs: Type.Optional(
      Type.Object(
        {
          skills: Type.Optional(Type.Array(Type.String(), { maxItems: 10 })),
          memories: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "Readable memory entry IDs from the memory index or memory_search." })),
          outputs: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "Readable published Output IDs. Use the exact reference of an authorized engine artifact in the assignment brief." })),
          deliveries: Type.Optional(Type.Array(Type.Object({
            step: itemId, item: itemId, required: Type.Boolean(), acceptance: Type.String({ minLength: 1, maxLength: 300 }),
            verify: Type.Optional(Type.Literal("schema", { description: "Use only when passing the source's declared JSON Schema is the full acceptance condition" })),
          }), { maxItems: 20, description: "Exactly which earlier outputs this step reads, which are required to start, and what qualifies each. Omit depends_on when using this field; edges come from these sources." })),
        },
        { description: "What goes along with the work, for that work only. Use deliveries for named outputs from earlier plan steps." },
      ),
    ),
    check: Type.Optional(Type.String({ maxLength: 300, description: `When ${back}, at this step. In Ask first mode this requires step approval before execution. Put delivery acceptance criteria in inputs.deliveries.` })),
    dispatch: Type.Optional(Type.Object({
      objective: Type.String({ minLength: 1, maxLength: 8000 }),
      returns: Type.Optional(Type.Literal("files")),
      study_draft: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      rule_drafts: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 2, maxItems: 5 })),
      budget: Type.Optional(Type.Object({
        tool_calls: Type.Optional(Type.Integer({ minimum: 1 })),
        wall_seconds: Type.Optional(Type.Integer({ minimum: 1 })),
      })),
    }, { description: "A complete brief for a step the host can start when ready. For a Study include the checked study_draft ID; for a research Team include study_draft or rule_drafts. Omit if the coordinator still has to prepare the execution." })),
  });
};
export const stepSchema = stepSchemaFor("owner");
export const proposedStepSchema = stepSchemaFor("caller");

const text = (value: string): ToolExecutionResult => ({ output: [{ type: "text", text: value }] });

/** A plain JSON copy, so commit drafts never escape their commit. */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export type FinalVerifyReader = DocumentReader & { readonly conversationId: ConversationId; readonly signal: AbortSignal };

export type FinalVerifySite = {
  root: string;
  budgetRoot?: string;
  trial?: true;
  user_conversation: string;
  conversation: string;
  node: string;
};

export type FinalVerifyConfig = {
  mode: "shadow" | "observe";
  site: FinalVerifySite;
  choice: { provider: string; modelId: string; thinking: string };
};

export type FinalVerifyJob = FinalVerifyConfig & {
  plan: string;
  acceptanceId: string;
  delivery: RootDelivery;
  input: {
    goal: string;
    revision: number;
    conclusion: string;
    limitations: string[];
    steps: {
      id: string;
      title: string;
      status: string;
      summary?: string;
      evidence?: string[];
      items?: { id: string; ref: string; summary: string }[];
    }[];
    issues: { id: string; step: string; reason: string; summary: string; resolution?: string }[];
  };
};

/** What a plan's changes do to the work units serving it (work.ts): after a revision, stop those serving the steps
 * whose earlier work no longer counts; on a control, pause, resume or cancel those serving the plan. */
export type PlanWork = {
  readRootDelivery?(api: ToolExecutionApi, delivery: RootDeliveryRequest, context: Context): Promise<RootDelivery>;
  checkRootAcceptance?(api: ToolExecutionApi, plan: Plan, context: Context): Promise<void>;
  /** Sanitize a Plan before exporting via audit_projection so withdrawn memories never leak (W3-Q-P0-05). */
  sanitizePlan?(reader: DocumentReader, ownerConvId: ConversationId, plan: Plan, context: Context): Promise<Plan>;
  /** Capture immutable verification config (mode, original request site, model choice) before root acceptance commits.
   * Returns undefined when `plan_final_verify` is off. */
  prepareFinalVerify?(api: ToolExecutionApi, context: Context): Promise<FinalVerifyConfig | undefined>;
  /** Runs inside the durable background `raqs.plan-final-verify` task using ONLY the frozen snapshot captured at
   * acceptance commit time. Must be idempotent by `job.acceptanceId`; returns an observation to persist atomically
   * with task completion in `observe` mode, or undefined. */
  verifyAccepted?(reader: FinalVerifyReader, job: FinalVerifyJob, context: Context): Promise<FinalObservation | undefined>;
  /** Stop the units serving `steps`; what each stopped, in a line the plan's owner reads. */
  invalidated(tx: Tx, owner: ConversationId, plan: Plan, steps: readonly string[]): Promise<string[] | void>;
  /** The work serving `steps` that a restart would stop or replace, by step, in a line each (work.ts). */
  serving?(read: DocumentReader, conversation: ConversationId, plan: string, steps: readonly string[], context: Context): Promise<Record<string, string>>;
  control(api: ToolExecutionApi, plan: string, action: PlanAction, context: Context): Promise<void>;
  cancelStep?(tx: Tx, owner: ConversationId, plan: string, step: string): Promise<{ plan: Plan; affected: string[] }>;
  /** What is wrong with steps the conversation `conversation` would hold: a doer its owner may not start, or an input
   * said with where it belongs; empty when the steps can be set (steps.ts). `owner` names the owner for the reader. */
  checkSteps?(read: DocumentReader, conversation: ConversationId, steps: readonly StepInput[], context: Context, owner?: string): Promise<string[]>;
  /** What the conversation's work was given and found, as text: its tool results, the reports and inputs that reached
   * it. A delivery's evidence handles are looked for there (gap scan #4). */
  seen?(conversation: ConversationId, context: Context): Promise<string>;
  /** Authoritative work unit identity metadata from UnitInfoDoc for tool caller verification (C4BV3-01). */
  callerUnit?(read: DocumentReader, conversation: ConversationId, context: Context): Promise<{ name?: string; parent?: string; agentId?: string } | undefined>;
  workUnits?(
    read: DocumentReader,
    conversation: ConversationId,
    context: Context,
  ): Promise<Record<string, { conversation?: string; plan?: string; step?: string; takenBack?: boolean; mode?: string; agent?: { id?: string } }> | undefined>;
  /** Freeze declared work-result evidence under its existing owner before later steps receive it. */
  pinEvidence?(api: ToolExecutionApi, evidence: readonly string[], context: Context): Promise<string[]>;
  checkAdoption?(api: ToolExecutionApi, plan: Plan, step: Step, item: ItemAdoption, context: Context): Promise<string | undefined>;
  rejectCandidates?(tx: Tx, owner: ConversationId, plan: Plan, step: Step, issues: PlanIssue[], publication?: string): Promise<boolean>;
  invalidateAdoptedInputs?(tx: Tx, owner: ConversationId, previous: Plan, next: Plan): Promise<string[]>;
  /** Persist the wake-up with the Plan transition that made steps eligible. */
  wake?(tx: Tx, owner: ConversationId, plan: Plan): Promise<void>;
  /** The conversation's messages: a step is not delivered beside a call that failed in the same message (§132). */
  messages?: MessageReader;
};
export type PlanAction = "pause" | "resume" | "cancel";

const planId = Type.String({ pattern: "^p[0-9]+$", description: "The plan, as p1, p2 …; with one open plan it may be left out" });

/** Problems as one text: each a sentence. */
export const sentences = (problems: readonly string[]): string => problems.map((problem) => problem.replace(/[.\s]*$/, ".")).join(" ");

type AppliedPlan = { plan: Plan; invalidated: string[]; stopped: string[]; plannerText?: string };
type DeliveryDecision = { plan: Plan; issues: { id: string; item: string | null; reason: PlanIssueReason; summary: string }[] };
const PlanToolDoc = defineDoc<{ applied?: AppliedPlan; delivery?: DeliveryDecision; acceptance?: RootAcceptance }>({
  kind: "raqs.plan-tool", version: 1, scope: "task", initial: () => ({}),
});

export async function appliedPlan(api: ToolExecutionApi, context: Context): Promise<AppliedPlan | undefined> {
  const recorded = (await api.snapshot(PlanToolDoc, api.taskId, context))?.applied;
  return recorded && plain(recorded);
}

/** Make a plan, or revise one, in the conversation that holds it, as `plan_set` and the Planner's `plan_make` both do:
 * one revision, the work units serving changed steps stopped. `made` records a plan the Planner made; a revision
 * without it keeps who made the plan, marked revised. */
export async function applyPlan(api: ToolExecutionApi, work: PlanWork, args: {
  plan?: string; goal: string; steps: StepInput[]; restart?: readonly string[] | "all"; skipped?: readonly string[];
  why?: string; resolve_review?: { concern: number; why: string }[]; repair?: PlanRepair; expectedRevision?: number;
}, context: Context, made?: PlanMade, concerns?: readonly (string | ReviewConcern)[], plannerText?: (plan: Plan) => string, reviewStatus?: PlanReviewStatus): Promise<AppliedPlan> {
  const recorded = await appliedPlan(api, context);
  if (recorded) return recorded;
  const why = args.why?.trim();
  if (args.plan && !args.repair && !why) throw new RequestError("A Plan revision needs why: state what calls for the change");
  // A step hands along only what its doer can read by that route (C1 on r44 and r50: a Library source and a dataset put
  // in memories sent a unit to memory_read them, and the handoff said something false).
  const problems = (await work.checkSteps?.(api, api.conversationId, args.steps, context)) ?? [];
  if (problems.length) throw new RequestError(`The plan was not set; fix its steps: ${sentences(problems)}`);
  // A revision restarts a step whose work runs, or whose result stands, only when it names that step in restart: a
  // reworded title or deliverable alone otherwise discarded a running team (C1 on r62, finding 153).
  const current = args.plan ? (await api.snapshot(PlanDoc, api.conversationId, context))?.plans[args.plan] : undefined;
  if (args.expectedRevision !== undefined && current?.revision !== args.expectedRevision) throw new RequestError("The Plan changed while the Planner prepared the repair; read the current Plan");
  if (args.repair && requirePlanRepair(current, args.repair, api.callId).decisions.some(decision => decision.action === "replan" && decision.key === api.callId)) {
    return { plan: plain(current!), invalidated: [], stopped: [] };
  }
  if (current && current.state !== "cancelled" && args.restart !== "all") {
    const would = revise(plain(current), args.goal, args.steps, args.restart, args.skipped).invalidated;
    const serving = (await work.serving?.(api, api.conversationId, current.id, would, context)) ?? {};
    const status = new Map(current.steps.map((step) => [step.id, step.status] as const));
    const guarded = would.filter((id) => serving[id] || ["delivered", "partial", "running"].includes(status.get(id) ?? ""));
    const named = new Set([...(args.restart ?? []), ...(args.skipped ?? [])]);
    const missing = guarded.filter((id) => !named.has(id));
    if (missing.length) {
      throw new RequestError(
        `The plan was not revised: it would restart ${missing.map((id) => `${id} (${serving[id] ?? `${status.get(id)}`})`).join("; ")}. ` +
          "A step whose work would stop, or whose result would be replaced, restarts only when you name it in restart. To keep its work, re-send the same execution contract.",
      );
    }
  }
  const root = args.plan ? undefined : (await api.snapshot(TurnDoc, api.conversationId, context))?.root;
  return await api.commit(async (tx) => {
    const doc = await tx.doc(PlanDoc, api.conversationId);
    let id = args.plan;
    if (id) {
      const live = planOf(plain(doc), id);
      if (live.state === "cancelled") throw new Error(`Plan ${id} was cancelled; make a new plan for this goal`);
      if (!current || live.revision !== current.revision) throw new RequestError("The Plan changed while preparing the revision; read the current plan");
    } else {
      id = `p${doc.next}`;
      doc.next += 1;
      doc.order.push(id);
      doc.plans[id] = { id, goal: "", revision: 0, steps: [], state: "active", ...(root ? { root } : {}) };
    }
    const draft = doc.plans[id]!;
    const before = plain(draft);
    const next = revise(plain(draft), args.goal, args.steps, args.restart, args.skipped);
    const unresolvedIssue = !args.repair && Object.values(draft.issues ?? {}).find(issue => issue.resolution?.state !== "resolved" &&
      issue.decisions.some(decision => decision.action === "coordinate" || decision.action === "replan") &&
      next.changedContracts.some(step => repairChain(draft, issue).has(step)));
    if (unresolvedIssue) throw new RequestError(`Use repair with ${unresolvedIssue.id} to revise its affected execution chain`);
    if (args.repair) {
      const issue = requirePlanRepair(draft, args.repair, api.callId);
      if (issue.decisions.some(decision => decision.action === "replan" && decision.key === api.callId)) return { plan: plain(draft), invalidated: [], stopped: [] };
      const causal = new Set([...repairChain(draft, issue), ...repairChain(next.plan, issue)]);
      if (!next.changedContracts.some(step => causal.has(step))) throw new RequestError(`Repair ${issue.id} must change an execution contract on the affected step or its upstream chain`);
      issue.decisions.push({ action: "replan", key: api.callId, revision: next.plan.revision, why: args.repair.why.trim() });
      if (next.plan.steps.find(step => step.id === issue.step)?.status === "dropped") {
        issue.resolution = { state: "resolved", why: args.repair.why.trim(), revision: next.plan.revision };
      }
    }
    if (current && args.restart !== "all" && next.invalidated.some(step => !args.restart?.includes(step) && !args.skipped?.includes(step) &&
      draft.steps.some(item => item.id === step && ["running", "delivered", "partial"].includes(item.status)))) {
      throw new RequestError("An affected step started or settled while preparing the revision; read the current Plan and name the steps to restart");
    }
    const mode = decisionMode((await tx.doc(ConversationsDoc)).items[conversationKey(api.conversationId)]?.decisions);
    const scopeChanged = next.invalidated.length > 0 || draft.goal !== next.plan.goal ||
      next.plan.steps.some(step => !draft.steps.some(old => old.id === step.id));
    if (mode === "plan" || draft.approval) {
      draft.approval = !scopeChanged && draft.approval?.revision === draft.revision ? { revision: next.plan.revision } : {};
    }
    if (draft.stepApprovals) {
      draft.stepApprovals = Object.fromEntries(next.plan.steps.filter(step => draft.stepApprovals?.[step.id] === draft.revision &&
        !next.invalidated.includes(step.id) && draft.steps.find(old => old.id === step.id)?.check === step.check).map(step => [step.id, next.plan.revision]));
    }
    if (draft.mandatoryReview?.required) {
      if (scopeChanged) {
        draft.mandatoryReviewHistory = [...(draft.mandatoryReviewHistory ?? []), plain(draft.mandatoryReview)];
        draft.mandatoryReview = {
          required: true,
          requestId: `mrev-${randomUUID().slice(0, 12)}`,
          round: (draft.mandatoryReview.round ?? 1) + 1,
          reviewer: draft.mandatoryReview.reviewer,
          state: "pending",
          revision: next.plan.revision,
          reason: "Plan revised; re-approval required",
          at: Date.now(),
        };
      } else {
        draft.mandatoryReview = { ...draft.mandatoryReview, revision: next.plan.revision };
      }
    }
    delete draft.legacyAcceptancePending;
    draft.revision = next.plan.revision;
    draft.goal = next.plan.goal;
    draft.steps = plain(next.plan.steps);
    if (next.plan.openChangeRequests?.length) draft.openChangeRequests = plain(next.plan.openChangeRequests);
    else delete draft.openChangeRequests;
    if (current && !args.repair) {
      const request = (await tx.doc(TurnDoc, api.conversationId)).root;
      draft.revisions = [...(draft.revisions ?? []), { revision: draft.revision, why: why!, ...(request ? { request } : {}) }];
    }
    if (made) draft.made = made;
    else if (draft.made) draft.made = { ...draft.made, revised: true };
    const revised = new Set(next.invalidated);
    const beforeLiveStepRefs = before.steps.filter(step => step.status !== "dropped").map(stepScopeRef);
    const nextLiveStepRefs = next.plan.steps.filter(step => step.status !== "dropped").map(stepScopeRef);
    const fullReviewPassed = reviewStatus?.state === "passed";
    const remaining = (draft.reviewConcerns ?? [])
      .filter((concern, index) => {
        if (args.resolve_review?.some(resolved => resolved.concern === index + 1 && resolved.why.trim())) return false;
        if (fullReviewPassed) return false;
        if (concerns !== undefined) {
          const isPlanWide = concern.scope === "plan" || (!concern.scope && !concern.steps.length);
          const isOrphanedStep = concern.steps.length === 0 && Boolean(concern.missingTargets?.length);
          const allActiveRevised = concern.steps.length > 0 && concern.steps.every(step => revised.has(step));
          if (isPlanWide || isOrphanedStep || allActiveRevised) return false;
        }
        return true;
      })
      .map(concern => rebindReviewConcern(plain(concern), beforeLiveStepRefs, nextLiveStepRefs));
    const reviewed = (concerns ?? []).map((item): ReviewConcern =>
      typeof item === "string" ? bindReviewConcerns([item], nextLiveStepRefs, nextLiveStepRefs)[0]! : plain(item),
    );
    const unresolved = [...remaining, ...reviewed].filter((item, index, all) => all.findIndex(other => other.text === item.text) === index);
    if (unresolved.length) draft.reviewConcerns = unresolved;
    else delete draft.reviewConcerns;
    if (reviewStatus !== undefined) {
      if (reviewStatus.state === "off") delete draft.reviewStatus;
      else if (reviewStatus.state === "passed" && unresolved.length > 0) {
        draft.reviewStatus = { state: "concerns", model: reviewStatus.model, at: reviewStatus.at, count: unresolved.length };
      } else if (reviewStatus.state === "concerns") {
        draft.reviewStatus = unresolved.length
          ? { ...plain(reviewStatus), count: unresolved.length }
          : { state: "passed", model: reviewStatus.model, at: reviewStatus.at };
      } else {
        draft.reviewStatus = plain(reviewStatus);
      }
    } else if (scopeChanged && draft.reviewStatus?.state === "unavailable") {
      delete draft.reviewStatus;
    } else if (!unresolved.length && draft.reviewStatus?.state === "concerns") {
      draft.reviewStatus = { state: "passed", model: draft.reviewStatus.model, at: Date.now() };
    } else if (unresolved.length && draft.reviewStatus?.state === "concerns") {
      draft.reviewStatus = { ...draft.reviewStatus, count: unresolved.length };
    }
    if (args.resolve_review?.length) await tx.appendEntry(api.conversationId, { kind: "raqs.plan-review-resolution", data: { plan: id, revision: draft.revision, resolved: args.resolve_review }, model: [] });
    const bindingChanges = await work.invalidateAdoptedInputs?.(tx, api.conversationId, before, draft) ?? [];
    const invalidated = [...new Set([...next.invalidated, ...bindingChanges])];
    const stopped = invalidated.length ? await work.invalidated(tx, api.conversationId, draft, invalidated) ?? [] : [];
    await work.wake?.(tx, api.conversationId, plain(draft));
    const plan = plain(draft);
    const result = { plan, invalidated, stopped, ...(plannerText ? { plannerText: plannerText(plan) } : {}) };
    (await tx.doc(PlanToolDoc, api.taskId)).applied = result;
    return result;
  }, context);
}

function planSet(work: PlanWork) {
  return defineTool({
    name: "plan_set",
    replay: "safe",
    // A plan is set before the calls of the same message that name it run: the round runs in order (S1 on r56 and
    // r60, finding 143: a work_start on the plan ran first and was refused, twice in one request).
    executionMode: "sequential",
    description:
      "Make a new plan for a goal, or revise one you have (name it with plan). A conversation can hold several plans, " +
      "one per goal the user set going; each is revised, paused and delivered on its own. In a revision keep the ids of " +
      "unchanged steps and give why the change is needed (repair carries its own why). A change to an execution contract can restart work. Name any running or delivered work the revision will restart in restart. Edits to titles and check-back wording preserve the execution. Use plan_control to pause. A step you re-send keeps the " +
      "fields you leave out (its dependencies and decision); give a field to change it, or an empty one to clear it. Use produces and inputs.deliveries to pass exact named originals between steps. Omitted steps are dropped (name user-requested skips in skipped; other omitted steps are marked replaced). " +
      "Work units serving changed or dropped steps are stopped. For institutional multi-seat factor research and gated sealed OOS promotion, pass template: \"quant_ic\" to instantiate the canonical 4-seat Quant IC DAG. Use a plan when the work needs several steps, not for " +
      "a single action.",
    parameters: Type.Object({
      plan: Type.Optional(Type.String({ pattern: "^p[0-9]+$", description: "The plan to revise; leave it out to make a new plan" })),
      goal: Type.String({ minLength: 1, maxLength: 300, description: "The user's question this plan answers, in their words: it titles the plan's card for them. Not an instruction to yourself, and never \"the user\"." }),
      steps: Type.Optional(Type.Array(stepSchema, { minItems: 1, maxItems: 30 })),
      template: Type.Optional(Type.Literal("quant_ic", { description: "Optional predefined step template (quant_ic builds the canonical 4-seat Quant Investment Committee DAG)" })),
      why: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "Why this Plan needs revision, required with plan unless using repair" })),
      restart: Type.Optional(Type.Array(Type.String(), { maxItems: 30, description: "Steps this revision restarts on purpose (a rerun with other settings): their running work stops and a delivered result is replaced by the new work. A revision that would restart a step with running or delivered work is refused unless that step is named here" })),
      skipped: Type.Optional(Type.Array(Type.String(), { maxItems: 30, description: "Omitted step ids explicitly skipped at the user's request (distinct from steps replaced during replanning)." })),
      resolve_review: Type.Optional(Type.Array(Type.Object({ concern: Type.Integer({ minimum: 1 }), why: Type.String({ minLength: 1, maxLength: 600 }) }), { maxItems: 8, description: "Address numbered outstanding Planner review concerns and explain how each was resolved." })),
      repair: Type.Optional(repairSchema),
    }),
    execute: async (args, api, context) => {
      const steps = args.steps?.length ? args.steps : args.template === "quant_ic" ? buildQuantICPlanSteps() : undefined;
      if (!steps?.length) throw new RequestError("Supply steps or template: 'quant_ic'");
      const result = await applyPlan(api, work, { ...args, steps }, context);
      // What the revision stopped is said in the result, so the owner can tell the user what is so (finding 153).
      const restarted = result.invalidated.length ? `\n\nRestarted: ${result.invalidated.join(", ")}.${result.stopped.length ? ` Stopped: ${result.stopped.join("; ")}.` : " Nothing was running on them."}` : "";
      return {
        output: [{ type: "text", text: `${renderPlan(result.plan)}${restarted}` }],
        details: { plan: result.plan.id, revision: result.plan.revision, invalidated: result.invalidated, stopped: result.stopped },
      };
    },
  });
}

const BARE_SCHEME_TOKENS = new Set(["file", "output", "unit", "study", "comparison", "dataset", "factor", "strategy", "work"]);

/** Single authoritative unit/work handle normalizer shared across unfoundHandles, pinWorkEvidence, plan_deliver, and rejectCandidates (W3-RQ9-P0-06). */
export function normalizeUnitHandle(raw: string): {
  trimmed: string;
  bare: string;
  stripped: string;
  explicitUnit?: boolean;
  localUnit?: string;
  workRef?: { owner: string; unit: string };
  malformedWorkRef?: boolean;
  invalidHandle?: boolean;
} {
  const trimmed = raw.trim();
  // Strip scheme & relative path prefixes (`file://`, `file:`, `output://`, `output:`, `unit://`, `unit:`,
  // `./`, `../`, etc., case-insensitively) BEFORE splitting on `/:(?=\/)|\[/` so `file://work:1/u1@5` and
  // `file://completely-fabricated` never truncate to bare `"file"` (W3-RQ9-P0-06).
  let unprefixed = trimmed;
  let hadNonUnitPrefix = false;
  let hadSchemePrefix = false;
  for (let i = 0; i < 8; i += 1) {
    const relMatch = /^(?:\.\.?\/)+/.exec(unprefixed);
    if (relMatch) {
      hadNonUnitPrefix = true;
      unprefixed = unprefixed.slice(relMatch[0].length).trim();
      continue;
    }
    const schemeMatch = /^(study|comparison|file|dataset|factor|strategy|unit|output):(?:\/\/)?\s*/i.exec(unprefixed);
    if (schemeMatch) {
      hadSchemePrefix = true;
      if (schemeMatch[1]!.toLowerCase() !== "unit") hadNonUnitPrefix = true;
      unprefixed = unprefixed.slice(schemeMatch[0].length).trim();
      continue;
    }
    break;
  }
  const stripped = unprefixed.split(/:(?=\/)|\[/)[0]!.trim();
  const bare = stripped;
  if (!stripped || (hadSchemePrefix && BARE_SCHEME_TOKENS.has(stripped.toLowerCase()))) {
    return { trimmed, bare, stripped, invalidHandle: true };
  }
  if (!hadSchemePrefix && BARE_SCHEME_TOKENS.has(stripped.toLowerCase())) {
    return { trimmed, bare, stripped, invalidHandle: true };
  }
  const workMatch = /^work:\s*([^/\s@]+)\/([^@/\s]+)@([0-9]+)(?:#file=.+)?$/i.exec(stripped);
  if (workMatch?.[1] && workMatch[2]) {
    const owner = workMatch[1].trim();
    const unit = workMatch[2].trim();
    const canonicalStripped = stripped.replace(/^work:\s*/i, "work:");
    return { trimmed, bare: canonicalStripped, stripped: canonicalStripped, workRef: { owner, unit } };
  }
  // Any other `work:...` or bare/owner-prefixed `u<n>@<k>` reference is malformed and MUST fail closed (W3-RQ9-P0-06).
  if (/^work:/i.test(stripped)) {
    const partialWork = /^work:\s*([^/\s@]+)\/([^@/\s#]+)/i.exec(stripped);
    return {
      trimmed,
      bare,
      stripped,
      malformedWorkRef: true,
      ...(partialWork?.[1] && partialWork[2] ? { workRef: { owner: partialWork[1].trim(), unit: partialWork[2].trim() } } : {}),
    };
  }
  const bareAtMatch = /^(?:([^/\s@]+)\/)?(u[1-9][0-9]*)@/i.exec(stripped);
  if (bareAtMatch?.[2]) {
    return {
      trimmed,
      bare,
      stripped,
      malformedWorkRef: true,
      localUnit: bareAtMatch[2].toLowerCase(),
      ...(bareAtMatch[1] ? { workRef: { owner: bareAtMatch[1].trim(), unit: bareAtMatch[2].toLowerCase() } } : {}),
    };
  }
  const unitMatch = /^(u[1-9][0-9]*)$/.exec(stripped);
  if (unitMatch?.[1]) {
    return { trimmed, bare, stripped, explicitUnit: !hadNonUnitPrefix, localUnit: unitMatch[1] };
  }
  return { trimmed, bare, stripped };
}

/** The handles a delivery cites that nothing in its work gave: neither its tool results and the reports and inputs that
 * reached it (`seen`), nor an earlier delivery of its plans. A handle is found as written, without a section or row
 * range it reads (art-…:/rows[0:5]), or without its kind (study:study-…, file:report.md). */
export function unfoundHandles(evidence: readonly string[], seen: string, delivered: readonly string[] = []): string[] {
  const known = new Set(delivered);
  const forms = (handle: string) => {
    const norm = normalizeUnitHandle(handle);
    if (norm.invalidHandle || norm.malformedWorkRef || !norm.stripped) return [];
    const candidateForms = [
      norm.trimmed,
      norm.stripped,
      ...(norm.localUnit ? [norm.localUnit] : []),
    ].filter((form) => form.length >= 2 && !BARE_SCHEME_TOKENS.has(form.toLowerCase()));
    return [...new Set(candidateForms)];
  };
  return evidence.filter((handle) => {
    const norm = normalizeUnitHandle(handle);
    if (norm.invalidHandle || norm.malformedWorkRef) return true;
    return !known.has(handle) && !forms(handle).some((form) => seen.includes(form));
  });
}

/** A handle as tool results give one: an engine record's id, with its version, section or range. */
const HANDLE = /\b(?:res|art|study|run|data|output|factor|strategy|comparison)-[0-9a-f]{4,}(?:@[0-9a-f]+)?(?::[^\s,;+()]+)?/g;

/** Why each refused entry is no handle this work gave, so the next delivery cites it right. In B03's native cases eight
 * deliveries were refused for sentences, labels and ranges joined with "+", each retried without knowing which (§221). */
export function unfoundReasons(unfound: readonly string[], seen: string, delivered: readonly string[] = []): string[] {
  return unfound.map((entry) => {
      const named = entry.match(HANDLE) ?? [];
      const given = named.filter((handle) => !unfoundHandles([handle], seen, delivered).length);
      const shown = entry.length > 90 ? `${entry.slice(0, 87)}…` : entry;
      if (given.length) return `"${shown}" holds ${given.join(", ")} with other text around it: cite each handle alone, one entry each`;
      if (!named.length && /\s/.test(entry.trim())) return `"${shown}" is a sentence, not a handle: say it in the summary`;
      return `nothing in this work gave ${shown}`;
  });
}

const rootDeliverySchema = Type.Union([
  Type.Object({ kind: Type.Literal("answer"), entry: Type.Optional(Type.Integer({ minimum: 1, description: "Exact visible answer entry. Omit to bind the answer text in the assistant message making this call." })) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("output"), output: Type.String({ pattern: "^output-[0-9a-f]{16}$" }), publication: Type.String({ pattern: "^pub-[0-9a-f]{24}$" }) }, { additionalProperties: false }),
]);

const rootAcceptanceSchema = Type.Object({
  plan: planId,
  revision: Type.Integer({ minimum: 1 }),
  accept: Type.Object({
    conclusion: Type.String({ minLength: 1, maxLength: 4000 }),
    limitations: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { maxItems: 16 }),
    delivery: rootDeliverySchema,
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export function requireAcceptanceReady(plan: Plan | undefined, revision: number, limited: boolean): asserts plan is Plan {
  if (!plan || plan.state !== "active" || plan.revision !== revision) throw new RequestError("The active Plan revision changed before acceptance");
  if (planMandatoryReviewBlocked(plan)) {
    throw new RequestError(
      `Plan ${plan.id} revision ${revision} is blocked by mandatory review gate (${plan.mandatoryReview!.reviewer}: ${plan.mandatoryReview!.state})`,
    );
  }
  const blockedStep = plan.steps.find(step => step.status !== "dropped" && step.cancelledAt === undefined && stepMandatoryReviewBlocked(plan, step));
  if (blockedStep?.mandatoryReview) {
    throw new RequestError(
      `Step ${blockedStep.id} is blocked by mandatory review gate (${blockedStep.mandatoryReview.reviewer}: ${blockedStep.mandatoryReview.state})`,
    );
  }
  const unresolvedCR = [
    ...(plan.openChangeRequests ?? []),
    ...plan.steps.filter((s) => s.status !== "dropped").flatMap((s) => s.changeRequests ?? []),
  ].find((cr) => cr.status === "open" && cr.severity === "blocking");
  if (unresolvedCR) {
    throw new ReviewGateError(
      409,
      "open_review_unresolved",
      `Plan ${plan.id} revision ${revision} has unresolved blocking change request ${unresolvedCR.id} on ${unresolvedCR.targetStep}`,
    );
  }
  const unresolvedGap = plan.steps.find((s) => s.status !== "dropped" && Boolean(s.reviewGap));
  if (unresolvedGap?.reviewGap) {
    throw new ReviewGateError(
      409,
      "open_review_unresolved",
      `Plan ${plan.id} revision ${revision} has unresolved review gap on ${unresolvedGap.id} (${unresolvedGap.reviewGap.kind})`,
    );
  }
  if (plan.approval && plan.approval.revision !== revision) throw new RequestError("The current task still needs approval");
  const basis = acceptanceBasis(plan);
  if (!basis.some(step => step.delivery)) throw new RequestError("Settle the supporting Plan step with its actual delivery before accepting the Task");
  if (basis.some(step => ["pending", "running", "stale"].includes(step.status))) throw new RequestError("The Task still has unsettled required work");
  if (Object.values(plan.issues ?? {}).some(issue => issue.hold && issue.resolution?.state !== "resolved")) throw new RequestError("The Task still needs a user decision");
  if (!limited && (basis.some(step => step.status !== "delivered") || plan.reviewConcerns?.length ||
      Object.values(plan.issues ?? {}).some(issue => issue.resolution?.state !== "resolved"))) throw new RequestError("Record explicit accepted limitations or resolve the remaining checks");
}

function freezeFinalVerifyJob(config: FinalVerifyConfig, acceptedPlan: Plan, acceptance: RootAcceptance): FinalVerifyJob {
  return {
    ...config,
    plan: acceptedPlan.id,
    acceptanceId: acceptance.id,
    delivery: plain(acceptance.delivery),
    input: {
      goal: acceptedPlan.goal,
      revision: acceptance.revision,
      conclusion: acceptance.conclusion,
      limitations: [...acceptance.limitations],
      steps: acceptedPlan.steps
        .filter((step) => step.status !== "dropped")
        .map((step) => ({
          id: step.id,
          title: step.title,
          status: step.status,
          ...(step.delivery?.summary ? { summary: step.delivery.summary } : {}),
          ...(step.delivery?.evidence?.length ? { evidence: [...step.delivery.evidence] } : {}),
          ...(step.delivery?.items?.length ? { items: step.delivery.items.map((item) => ({ id: item.id, ref: item.ref, summary: item.summary })) } : {}),
        })),
      issues: Object.values(acceptedPlan.issues ?? {}).map((issue) => ({
        id: issue.id,
        step: issue.step,
        reason: issue.reason,
        summary: issue.summary,
        ...(issue.resolution ? { resolution: `${issue.resolution.state}: ${issue.resolution.why}` } : {}),
      })),
    },
  };
}

function finalVerifyTask(work: PlanWork) {
  return defineTask<FinalVerifyJob, { phase: "verify" }, null>({
    name: "raqs.plan-final-verify",
    version: 1,
    initial: () => ({ phase: "verify" }),
    phases: {
      verify: async (task, runtime, context) => {
        const aborted = () => runtime.signal.aborted || Boolean(context.abortSignal?.aborted);
        if (aborted()) throw runtime.signal.reason ?? context.abortSignal?.reason ?? new Error("aborted");
        let observation: FinalObservation | undefined;
        try {
          if (work.verifyAccepted) {
            observation = await work.verifyAccepted(runtime, task.input, context);
          }
        } catch (error) {
          if (aborted()) throw error;
          // Fail-open: background post-acceptance observation never fails, rolls back, or alters acceptance.
        }
        if (aborted()) throw runtime.signal.reason ?? context.abortSignal?.reason ?? new Error("aborted");
        await runtime.commit(async (tx) => {
          if (observation) {
            const target = (await tx.doc(PlanDoc, runtime.conversationId)).plans[task.input.plan];
            if (target && !target.finalObservations?.some((item) => item.acceptanceId === observation!.acceptanceId)) {
              target.finalObservations = [...(target.finalObservations ?? []), observation];
            }
          }
          return { status: "terminal", outcome: { status: "completed", result: null } } as const;
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

async function acceptRoot(
  work: PlanWork,
  FinalVerify: ReturnType<typeof finalVerifyTask>,
  args: { plan: string; revision: number; accept: { conclusion: string; limitations: string[]; delivery: RootDeliveryRequest } },
  api: ToolExecutionApi,
  context: Context,
) {
  const response = (acceptance: RootAcceptance) => ({ ...text(JSON.stringify({ task: args.plan, acceptance, status: acceptance.limitations.length ? "completed_with_limits" : "completed" })), details: { task: args.plan, acceptance: acceptance.id } });
  const replayed = (await api.snapshot(PlanToolDoc, api.taskId, context))?.acceptance;
  if (replayed) return response(replayed);
  if (!work.readRootDelivery || !(await api.snapshot(ConversationsDoc, context))?.items[conversationKey(api.conversationId)]) throw new RequestError("Only the root coordinator of the user conversation can accept the Task");
  const prior = (await api.snapshot(PlanDoc, api.conversationId, context))?.plans[args.plan];
  const conclusion = args.accept.conclusion.trim();
  const limitations = args.accept.limitations.map(limit => limit.trim()).filter(Boolean);
  if (!conclusion) throw new RequestError("State the conclusion being accepted");
  const request = String(api.callId);
  requireAcceptanceReady(prior, args.revision, limitations.length > 0);
  await work.checkRootAcceptance?.(api, prior, context);
  const delivery = await work.readRootDelivery(api, args.accept.delivery, context);
  const verifyConfig = work.verifyAccepted ? await work.prepareFinalVerify?.(api, context) : undefined;
  const basis = acceptanceBasis(prior);
  const committed = await api.commit(async tx => {
    const plan = (await tx.doc(PlanDoc, api.conversationId)).plans[args.plan];
    requireAcceptanceReady(plan ? plain(plan) : undefined, args.revision, limitations.length > 0);
    if (!isDeepStrictEqual(acceptanceBasis(plain(plan!)), basis)) throw new RequestError("The adopted evidence changed before acceptance");
    const recorded = plan!.acceptances?.find(item => item.request === request);
    if (recorded) {
      if (!isDeepStrictEqual(plain(recorded.delivery), delivery) || recorded.conclusion !== conclusion || !isDeepStrictEqual(plain(recorded.limitations), limitations)) throw new RequestError("The acceptance request already bound another delivery or conclusion");
      return { acceptance: plain(recorded), plan: plain(plan!), fresh: false };
    }
    const receipt: RootAcceptance = { id: `accept-${createHash("sha256").update(JSON.stringify([String(api.conversationId), args.plan, request])).digest("hex").slice(0, 24)}`,
      request, revision: args.revision, conclusion, limitations, basis, delivery, at: Date.now() };
    plan!.acceptances = [...(plan!.acceptances ?? []), receipt];
    (await tx.doc(PlanToolDoc, api.taskId)).acceptance = receipt;
    if (verifyConfig) {
      await tx.createTask(
        FinalVerify,
        freezeFinalVerifyJob(verifyConfig, plain(plan!), receipt),
        { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
      );
    }
    return { acceptance: receipt, plan: plain(plan!), fresh: true };
  }, context);
  return response(committed.acceptance);
}

const planDeliver = (work: PlanWork, FinalVerify: ReturnType<typeof finalVerifyTask>) => defineTool({
  name: "plan_deliver",
  replay: "safe",
  // After the calls before it in its round: a delivery sees whether the work beside it failed (§132).
  executionMode: "sequential",
  description:
    "Record the result of one plan step after reading its actual outputs: delivered (complete), partial (usable " +
    "but incomplete) or blocked (cannot proceed; say why). Cite evidence handles as the work's tool results, reports and inputs gave them. A successful tool call alone " +
    "does not complete a step. For the root Task, use {plan, revision, accept: {conclusion, limitations, delivery}} only after reading the adopted deliverables. Bind either your actual visible answer or an already readable Output publication.",
  parameters: Type.Union([Type.Object({
    plan: Type.Optional(planId),
    step: Type.String(),
    status: Type.Union([Type.Literal("delivered"), Type.Literal("partial"), Type.Literal("blocked")]),
    summary: Type.String({ minLength: 1, maxLength: 4000 }),
    evidence: Type.Array(Type.String(), { maxItems: 20, description: "Each item one exact handle as a tool returned it (art-…, run-…, data-…, study-…, work:owner/uN@entry, a source's page range) and nothing around it: what it shows goes in the summary." }),
    candidate: Type.Optional(Type.String({ minLength: 1, maxLength: 250, description: "The exact published Work receipt this delivery evaluates, including a receipt with missing or invalid outputs." })),
    items: Type.Optional(Type.Array(Type.Object({
      id: itemId,
      ref: Type.String({ minLength: 1, maxLength: 250, description: "The exact published Work result or file, or the exact engine artifact from this step. For a self-executed step that publishes an Output, use the exact output-id@publication-id from reading its body with output_read." }),
      replaces: Type.Optional(Type.String({ minLength: 1, maxLength: 250, description: "The exact currently adopted original that this qualified candidate supersedes. Omit after the old adoption has been withdrawn." })),
      summary: Type.String({ minLength: 1, maxLength: 1600 }),
      accepted_for: Type.Array(itemId, { maxItems: 30, description: "Successor step ids whose stated acceptance condition you verified against this original. Omit a step from the list if its condition failed or is unknown." }),
    }), { maxItems: 20, description: "Adopt each usable named output independently. Partial delivery may omit missing outputs." })),
  }), rootAcceptanceSchema]),
  execute: async (args, api, context) => {
    if ("accept" in args) return await acceptRoot(work, FinalVerify, args, api, context);
    const response = ({ plan, issues }: DeliveryDecision) => {
      const refusals = issues.map(issue => `${issue.item}: ${issue.summary} (${issue.id})`);
      return { ...text([renderPlan(plan), ...refusals].join("\n")), details: { plan: plan.id, revision: plan.revision, step: args.step, rejected: issues } };
    };
    const replayed = (await api.snapshot(PlanToolDoc, api.taskId, context))?.delivery;
    if (replayed) return response(replayed);
    const prior = planOf(plain((await api.snapshot(PlanDoc, api.conversationId, context)) ?? { plans: {}, order: [], next: 1 }), args.plan);
    const step = prior.steps.find(step => step.id === args.step);
    if (!step) throw new RequestError(`Unknown step ${args.step}`);
    const items = args.items ?? [];
    const declared = step.produces ?? [];
    const distinct = new Set(items.map(item => item.id));
    if (distinct.size !== items.length || items.some(item => !declared.some(output => output.id === item.id))) throw new RequestError(`Step ${step.id} must supply distinct declared output items`);
    if (args.status === "blocked" && items.length) throw new RequestError("A blocked delivery cannot submit output items");
    // What a delivery rests on is what its work produced or was handed: a handle nothing gave is refused, so steps that
    // depend on it and learning read something (gap scan #4, after the reference harness's mechanical delivery check).
    let seen: string | undefined;
    let delivered: string[] = [];
    if (args.status !== "blocked" && work.seen) {
      const plans = Object.values((await api.snapshot(PlanDoc, api.conversationId, context))?.plans ?? {});
      delivered = plans.flatMap((item) => item.steps.flatMap((step) => step.delivery?.evidence ?? []));
      seen = await work.seen(api.conversationId, context);
      const candidateRefs = new Set(items.map(item => item.ref));
      const unfound = unfoundHandles(args.evidence.filter(ref => !candidateRefs.has(ref)), seen, delivered);
      if (unfound.length) {
        const reasons = unfoundReasons(unfound, seen, delivered).join("; ");
        throw new Error(`${reasons[0]!.toUpperCase()}${reasons.slice(1)}. Cite the handles its tool results, reports and inputs gave (a study-…, art-… or run id, a unit such as u2, a file it wrote), as they were given.`);
      }
    }
    const accepted: Candidate[] = [];
    const rejected: { item: string; reason: PlanIssueReason; summary: string }[] = [];
    if (items.length && !work.checkAdoption) throw new RequestError("This conversation cannot verify adopted originals");
    for (const item of items) {
      try {
        if (seen !== undefined && unfoundHandles([item.ref], seen, delivered).length) throw new RejectedCandidate("invalid_original", "This candidate has no receipt in the conversation's evidence");
        if (item.accepted_for.some(id => !prior.steps.some(consumer => consumer.id === id && consumer.status !== "dropped" && consumer.inputs?.deliveries?.some(input => input.step === step.id && input.item === item.id)))) {
          throw new RejectedCandidate("invalid_original", "An acceptance cites a step that does not request this item");
        }
        const previous = step.delivery?.items?.find(original => original.id === item.id);
        if (previous ? item.ref !== previous.ref && item.replaces !== previous.ref : item.replaces !== undefined) {
          const state = previous ? `Use replaces: ${previous.ref} to replace the current adoption.` : "There is no current adoption. Omit replaces when submitting a new original.";
          throw new RejectedCandidate("invalid_original", `${step.id}/${item.id}: ${state}`);
        }
        const sourceUnit = await work.checkAdoption!(api, prior, step, item, context);
        accepted.push({ ...item, ...(sourceUnit ? { sourceUnit } : {}) });
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        rejected.push({ item: item.id, reason: error instanceof RejectedCandidate ? error.reason : "invalid_original", summary: error.message });
      }
    }
    if (args.status === "delivered") for (const output of declared.filter(output => !distinct.has(output.id))) {
      rejected.push({ item: output.id, reason: "missing_output", summary: `The candidate omitted required output ${output.id}` });
    }
    const rejectedRefs = new Set(items.filter(item => !accepted.some(candidate => candidate.id === item.id)).map(item => item.ref));
    const submittedEvidence = args.evidence.filter(ref => !rejectedRefs.has(ref));
    const evidence = work.pinEvidence ? await work.pinEvidence(api, submittedEvidence, context) : submittedEvidence;
    // C4BV4-02 / W3-RQ3-P1-05: Derive authoritative producerIdentity & producerIdentities on real plan_deliver
    // deliveries, resolving delegated specialist `unit.agent?.id` and `unit.conversation` from WorkDoc even when
    // `plan_set` omitted optional `assignee` so delegated specialists can NEVER self-attest or self-blind-seal.
    const [deliverBinding, deliverUnitMeta, deliverConvs, deliverUnits] = await Promise.all([
      api.snapshot(BindingDoc, api.conversationId, context),
      work.callerUnit?.(api, api.conversationId, context),
      api.snapshot(ConversationsDoc, context),
      work.workUnits?.(api, api.conversationId, context),
    ]);
    const deliverConvKey = conversationKey(api.conversationId);
    const deliverConvEntry = deliverConvs?.items[deliverConvKey];
    // W3-RQ4-P1-06: Always derive the delivering caller's authoritative identity FIRST (NEVER letting step.assignee
    // preempt the main coordinator), record both caller + serving/cited units + team members in producerIdentities.
    const callerNode =
      deliverBinding?.node?.trim() ||
      deliverUnitMeta?.agentId?.trim() ||
      (deliverConvEntry?.agent && deliverConvEntry.agent !== "copilot"
        ? deliverConvEntry.agent.trim()
        : deliverConvEntry
          ? "research-assistant"
          : "");
    const assigneeAgent = step.assignee?.kind === "agent" ? step.assignee.agent.trim() : "";
    const resolvedUnitConvs: string[] = [];
    const producerIdentities: ProducerIdentity[] = [];
    const addProducer = (agentId: string | undefined, unitConv: string | undefined) => {
      const a = agentId?.trim() || "";
      const u = unitConv?.trim() || "";
      if (!a && !u) return;
      if (
        !producerIdentities.some(
          (p) => (p.agentId ?? "") === a && (p.node ?? "") === a && (p.unitConversation ?? "") === u,
        )
      ) {
        producerIdentities.push({
          ...(a ? { agentId: a, node: a } : {}),
          ...(u ? { unitConversation: u } : {}),
        });
      }
    };
    const unitNamesFromItems = new Set<string>(
      accepted.map((item) => item.sourceUnit).filter((u): u is string => Boolean(u)),
    );
    // Also capture ad-hoc units cited directly in `evidence`, `items[].ref`, or `args.candidate`
    // via `work:<owner>/<unit>@...` OR bare `uN` / `unit:uN` handles (W3-RQ5-P1-05 / W3-RQ6-P2-03: trim whitespace).
    const refsToScan = [
      ...evidence,
      ...accepted.map((item) => item.ref),
      ...(typeof args.candidate === "string" && args.candidate.trim() ? [args.candidate.trim()] : []),
    ]
      .map((r) => r.trim())
      .filter(Boolean);
    for (const ref of refsToScan) {
      const norm = normalizeUnitHandle(ref);
      if (norm.localUnit) {
        unitNamesFromItems.add(norm.localUnit);
        continue;
      }
      if (!norm.workRef) continue;
      const { owner: refOwner, unit: refUnit } = norm.workRef;
      if (refOwner === deliverConvKey || refOwner === String(api.conversationId)) {
        unitNamesFromItems.add(refUnit);
      } else {
        const externalOwnerId = conversationId(refOwner);
        if (externalOwnerId && work.workUnits) {
          const extUnits = await work.workUnits(api, externalOwnerId, context);
          const extRec = extUnits?.[refUnit];
          if (extRec) {
            if (extRec.conversation) resolvedUnitConvs.push(extRec.conversation);
            addProducer(extRec.agent?.id, extRec.conversation);
            if (extRec.mode === "team" && extRec.conversation) {
              const teamConvId = conversationId(extRec.conversation);
              const teamUnits = teamConvId ? await work.workUnits(api, teamConvId, context) : undefined;
              for (const member of Object.values(teamUnits ?? {})) {
                addProducer(member.agent?.id, member.conversation);
              }
            }
          }
        }
      }
    }
    // Also capture any active/settled non-takenBack unit serving this exact plan step.
    for (const [uname, urec] of Object.entries(deliverUnits ?? {})) {
      if (!urec.takenBack && urec.plan === prior.id && urec.step === step.id) {
        unitNamesFromItems.add(uname);
      }
    }
    for (const uname of unitNamesFromItems) {
      const urec = deliverUnits?.[uname];
      if (urec) {
        if (urec.conversation) resolvedUnitConvs.push(urec.conversation);
        addProducer(urec.agent?.id, urec.conversation);
        if (urec.mode === "team" && urec.conversation && work.workUnits) {
          const teamConvId = conversationId(urec.conversation);
          const teamUnits = teamConvId ? await work.workUnits(api, teamConvId, context) : undefined;
          for (const member of Object.values(teamUnits ?? {})) {
            addProducer(member.agent?.id, member.conversation);
          }
        }
      }
    }
    // Always record the delivering caller (and its conversation) + declared step assignee.
    addProducer(callerNode, deliverConvKey);
    if (assigneeAgent) addProducer(assigneeAgent, undefined);
    const sourceUnitConv = resolvedUnitConvs[0];
    const deliverNode = callerNode || assigneeAgent;
    const producerIdentity: ProducerIdentity | undefined =
      deliverNode || sourceUnitConv || deliverConvKey
        ? {
            ...(deliverNode ? { agentId: deliverNode, node: deliverNode } : {}),
            unitConversation: sourceUnitConv || deliverConvKey,
          }
        : undefined;
    if (producerIdentity) addProducer(producerIdentity.agentId, producerIdentity.unitConversation);
    const result = await api.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, api.conversationId);
      const draft = doc.plans[prior.id];
      if (!draft || draft.state === "cancelled" || draft.revision !== prior.revision) throw new RequestError("The plan changed while checking the delivery; read the current plan");
      const next = plain(draft);
      const candidate = next.steps.find(item => item.id === args.step)!;
      if (!isDeepStrictEqual(candidate.delivery, step.delivery)) throw new RequestError("The current adoption changed while checking the candidate; retry against its exact versions");
      const issues = rejected.map(({ item, reason, summary }) => planIssue(next, api.conversationId, step.id, reason, summary, item));
      const status = issues.length ? (accepted.length ? "partial" : "blocked") : args.status;
      deliver(
        next,
        args.step,
        status,
        args.summary,
        evidence,
        accepted,
        producerIdentity || producerIdentities.length
          ? { ...(producerIdentity ? { producerIdentity } : {}), ...(producerIdentities.length ? { producerIdentities } : {}) }
          : {},
      );
      resolveSatisfiedIssues(next, candidate.id, status, accepted, issues);
      const trimmedCandidate = typeof args.candidate === "string" && args.candidate.trim() ? args.candidate.trim() : undefined;
      const publication = trimmedCandidate ?? items.map(item => item.ref.trim()).find(ref => ref.startsWith("work:"));
      await work.rejectCandidates?.(tx, api.conversationId, next, candidate, issues, publication);
      await work.invalidateAdoptedInputs?.(tx, api.conversationId, plain(draft), next);
      draft.steps = plain(next.steps);
      if (next.deliverySeq !== undefined) draft.deliverySeq = next.deliverySeq;
      if (next.issues) draft.issues = plain(next.issues);
      if (next.cohortGates) draft.cohortGates = plain(next.cohortGates);
      else delete draft.cohortGates;
      await work.wake?.(tx, api.conversationId, next);
      const result = { plan: next, issues: issues.map(issue => ({ id: issue.id, item: issue.item ?? null, reason: issue.reason, summary: issue.summary })) };
      (await tx.doc(PlanToolDoc, api.taskId)).delivery = result;
      return result;
    }, context);
    return response(result);
  },
});

const resolveIssue = (work: PlanWork) => defineTool({
  name: "plan_resolve_issue",
  description: "Record the Plan owner's decision on an issue. Confirm an adopted input defect only after inspecting the exact original and the evidence it violates the contract. Keep a branch blocked if current evidence cannot resolve it. Record resolved after the corrective evidence is available. A contract change goes through plan_set or plan_make with repair.",
  executionMode: "sequential",
  parameters: Type.Object({
    plan: planId,
    issue: Type.String({ pattern: "^issue-[a-f0-9]{24}$" }),
    state: Type.Union([Type.Literal("defect_confirmed"), Type.Literal("blocked"), Type.Literal("resolved")]),
    why: Type.String({ minLength: 1, maxLength: 1200 }),
    evidence: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 250 }), { maxItems: 12 })),
  }),
  execute: async (args, api, context) => {
    const why = args.why.trim();
    if (!why || (args.state !== "blocked" && !args.evidence?.length)) throw new RequestError("Give the decision reason and the exact evidence you checked");
    const evidence = args.evidence ?? [];
    if (evidence.length && work.seen && unfoundHandles(evidence, await work.seen(api.conversationId, context)).length) throw new RequestError("Cite exact evidence already inspected or received in this conversation");
    if (evidence.length) await work.pinEvidence?.(api, evidence, context);
    const resolved = await api.commit(async tx => {
      const plan = (await tx.doc(PlanDoc, api.conversationId)).plans[args.plan];
      const issue = plan?.issues?.[args.issue];
      if (!plan || plan.state === "cancelled" || !issue) throw new RequestError("Name an issue in the active Plan you own");
      if (issue.hold) throw new RequestError(`Issue ${issue.id} is still waiting for its user answer`);
      const before = plain(plan);
      const step = plan.steps.find(step => step.id === issue.step && step.status !== "dropped");
      if (!step) throw new RequestError("The affected step is no longer in this Plan");
      let withdrawn: { step: string; item: string; ref: string } | undefined;
      if (args.state === "defect_confirmed" && issue.resolution?.state !== "defect_confirmed") {
        const original = issue.original;
        if (issue.reason !== "input_defect" || !original || !issue.item) throw new RequestError("Only a confirmed defect in an exact adopted input can withdraw its adoption");
        if (!step.delivery?.items?.some(item => item.id === issue.item && item.ref === original.ref && (item.stepRevision ?? step.revision) === original.stepRevision)) throw new RequestError("The original named by this issue has already changed");
        withdrawn = { step: step.id, item: issue.item, ref: original.ref };
        const kept = step.delivery.items.filter(item => item.id !== issue.item);
        if (kept.length) {
          step.delivery.items = kept.map(item => ({ ...item, stepRevision: item.stepRevision ?? step.revision }));
          step.delivery.evidence = step.delivery.evidence.filter(ref => ref !== original.ref);
          step.status = "stale";
        } else {
          delete step.delivery;
          step.status = "stale";
        }
      }
      if (args.state === "blocked" && !step.delivery?.items?.length) step.status = "blocked";
      issue.resolution = { state: args.state, why, revision: plan.revision };
      const invalidated = await work.invalidateAdoptedInputs?.(tx, api.conversationId, before, plan) ?? [];
      await work.wake?.(tx, api.conversationId, plain(plan));
      const state = { plan: plan.id, issue: issue.id, decision: args.state, why, evidence, invalidated, ...(withdrawn ? { withdrawn } : {}) };
      await tx.appendEntry(api.conversationId, { kind: "raqs.plan-issue-decision", data: state, model: [] });
      return { plan: plan.id, issue: issue.id, state: args.state, invalidated, ...(withdrawn ? { withdrawn } : {}) };
    }, context);
    const { withdrawn } = resolved;
    const update = withdrawn ? ` Adoption of ${withdrawn.step}/${withdrawn.item} at ${withdrawn.ref} was withdrawn. Submit a verified new original for this item without replaces.` : "";
    return { ...text(`Issue ${resolved.issue} recorded as ${resolved.state}.${update}`), details: resolved as JsonObject };
  },
});

/** Move one plan to the state an action asks for, in the caller's commit; the plan as it now stands. */
export async function changePlanState(tx: Tx, conversation: ConversationId, id: string, action: PlanAction): Promise<Plan> {
  const doc = await tx.doc(PlanDoc, conversation);
  const draft = doc.plans[planOf(plain(doc), id).id]!;
  if ((action === "pause" || action === "cancel") && currentAcceptance(plain(draft))) {
    throw new RequestError(`Plan ${id} is already accepted and completed; its accepted delivery stands.`);
  }
  const allowed: Record<PlanAction, PlanState[]> = { pause: ["active"], resume: ["paused"], cancel: ["active", "paused"] };
  if (!allowed[action].includes(draft.state)) throw new Error(`Plan ${id} is ${draft.state}; it cannot be ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}`);
  draft.state = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
  return plain(draft);
}

/** Attach or open a new round of a fail-closed mandatory independent review gate on an active/paused plan or step (RA-V3-07). */
export async function requireMandatoryReview(
  tx: Tx,
  conversation: ConversationId,
  id: string,
  options: { reviewer: string; step?: string; reason?: string; recordedBy?: MandatoryReviewActor; at?: number },
): Promise<Plan> {
  const reviewer = options.reviewer.trim();
  if (!reviewer) throw new RequestError("Name the independent reviewer for a mandatory review gate");
  const doc = await tx.doc(PlanDoc, conversation);
  const draft = doc.plans[planOf(plain(doc), id).id]!;
  if (draft.state === "cancelled") throw new RequestError(`Plan ${draft.id} was cancelled`);
  if (currentAcceptance(plain(draft))) {
    throw new MandatoryReviewConflictError(
      "mandatory_review_already_accepted",
      `Plan ${draft.id} revision ${draft.revision} is already accepted and completed; revise the plan explicitly before requiring a new pre-execution mandatory review gate`,
    );
  }
  const at = options.at ?? Date.now();
  const reason = options.reason?.trim();
  const requestId = `mrev-${randomUUID().slice(0, 12)}`;
  let targetRevision = draft.revision;
  let round = 1;
  if (options.step) {
    const step = draft.steps.find((item) => item.id === options.step && item.status !== "dropped");
    if (!step) throw new RequestError(`Unknown step ${options.step} in plan ${draft.id}`);
    targetRevision = step.revision;
    if (step.mandatoryReview) {
      step.mandatoryReviewHistory = [...(step.mandatoryReviewHistory ?? []), plain(step.mandatoryReview)];
      round = (step.mandatoryReview.round ?? 1) + 1;
    }
    step.mandatoryReview = {
      required: true,
      requestId,
      round,
      reviewer,
      state: "pending",
      revision: targetRevision,
      ...(reason ? { reason } : {}),
      ...(options.recordedBy ? { recordedBy: options.recordedBy } : {}),
      at,
    };
  } else {
    if (draft.mandatoryReview) {
      draft.mandatoryReviewHistory = [...(draft.mandatoryReviewHistory ?? []), plain(draft.mandatoryReview)];
      round = (draft.mandatoryReview.round ?? 1) + 1;
    }
    draft.mandatoryReview = {
      required: true,
      requestId,
      round,
      reviewer,
      state: "pending",
      revision: targetRevision,
      ...(reason ? { reason } : {}),
      ...(options.recordedBy ? { recordedBy: options.recordedBy } : {}),
      at,
    };
  }
  await tx.appendEntry(conversation, {
    kind: "raqs.plan-mandatory-review",
    data: {
      plan: draft.id,
      ...(options.step ? { step: options.step } : {}),
      requestId,
      round,
      revision: targetRevision,
      reviewer,
      state: "pending",
      ...(reason ? { reason } : {}),
      ...(options.recordedBy ? { recordedBy: options.recordedBy } : {}),
      at,
    },
    model: [],
  });
  return plain(draft);
}

/** Record an independent mandatory review decision consuming ONLY the current open round against exact revision (fail-closed, anti-replay 409). */
export async function recordMandatoryReviewDecision(
  tx: Tx,
  conversation: ConversationId,
  id: string,
  options: {
    reviewer: string;
    decision: "approved" | "rejected" | "unavailable_blocked";
    expectedRevision: number;
    requestId?: string;
    step?: string;
    reason?: string;
    recordedBy?: MandatoryReviewActor;
    at?: number;
  },
): Promise<{ plan: Plan; changed: boolean }> {
  const reviewer = options.reviewer.trim();
  if (!reviewer) throw new RequestError("Name the independent reviewer recording this mandatory review decision");
  const doc = await tx.doc(PlanDoc, conversation);
  const draft = doc.plans[planOf(plain(doc), id).id]!;
  if (draft.state === "cancelled") throw new RequestError(`Plan ${draft.id} was cancelled`);
  if (currentAcceptance(plain(draft))) {
    throw new MandatoryReviewConflictError(
      "mandatory_review_already_accepted",
      `Plan ${draft.id} revision ${draft.revision} is already accepted and completed; its accepted delivery stands and cannot be altered by a late mandatory review decision`,
    );
  }
  const at = options.at ?? Date.now();
  const reason = options.reason?.trim();
  const recordedBy: MandatoryReviewActor = options.recordedBy ?? { actor: reviewer, mode: "reviewer" };

  let gate: MandatoryReviewGate | undefined;
  let currentRevision: number;
  let targetLabel: string;
  let targetStep: Step | undefined;
  if (options.step) {
    targetStep = draft.steps.find((item) => item.id === options.step && item.status !== "dropped");
    if (!targetStep) throw new RequestError(`Unknown step ${options.step} in plan ${draft.id}`);
    gate = targetStep.mandatoryReview;
    currentRevision = targetStep.revision;
    targetLabel = `Step ${targetStep.id} in plan ${draft.id}`;
  } else {
    gate = draft.mandatoryReview;
    currentRevision = draft.revision;
    targetLabel = `Plan ${draft.id}`;
  }

  if (!gate?.required) throw new RequestError(`${targetLabel} has no mandatory review gate`);
  if (gate.reviewer !== reviewer) {
    throw new RequestError(`Mandatory review gate on ${targetLabel} belongs to ${gate.reviewer}, not ${reviewer}`);
  }
  if (currentRevision !== options.expectedRevision) {
    throw new MandatoryReviewConflictError(
      "mandatory_review_stale_revision",
      `${targetLabel} revision changed (expected ${options.expectedRevision}, current ${currentRevision}); review the current revision`,
    );
  }
  if (options.requestId !== undefined && !options.requestId.trim()) {
    throw new RequestError(`${targetLabel} mandatory review decision requires a non-empty request_id`);
  }
  if (gate.requestId) {
    const suppliedRequestId = options.requestId?.trim();
    if (!suppliedRequestId) {
      throw new RequestError(
        `${targetLabel} mandatory review round ${gate.round ?? 1} requires explicit request_id`,
      );
    }
    if (suppliedRequestId !== gate.requestId) {
      throw new MandatoryReviewConflictError(
        "mandatory_review_stale_request",
        `${targetLabel} mandatory review request ${suppliedRequestId} is stale for round ${gate.round ?? 1}`,
      );
    }
  }

  const normalizedReason = reason ?? "";
  // Idempotent repeat of the exact same decision on the active round is a safe no-op (no double-dispatch).
  if (
    gate.state === options.decision &&
    (!normalizedReason || normalizedReason === (gate.reason ?? ""))
  ) {
    return { plan: plain(draft), changed: false };
  }

  // Once a review round reaches a terminal verdict ("approved" or "rejected"), NEVER allow a differing decision
  // (e.g. replaying an older round's approval receipt or late unavailability) to overwrite it: require a new round!
  if (gate.state === "approved" || gate.state === "rejected") {
    throw new MandatoryReviewConflictError(
      "mandatory_review_already_settled",
      `${targetLabel} mandatory review round ${gate.round ?? 1}${gate.requestId ? ` (${gate.requestId})` : ""} is already settled as ${gate.state}; open a new review round via action='require' before recording ${options.decision}`,
    );
  }

  const requestId = gate.requestId ?? `mrev-${randomUUID().slice(0, 12)}`;
  const round = gate.round ?? 1;
  const updatedGate: MandatoryReviewGate = {
    required: true,
    requestId,
    round,
    reviewer,
    state: options.decision,
    revision: currentRevision,
    ...(reason ? { reason } : {}),
    at: gate.at,
    decidedAt: at,
    recordedBy,
  };
  if (targetStep) targetStep.mandatoryReview = updatedGate;
  else draft.mandatoryReview = updatedGate;

  await tx.appendEntry(conversation, {
    kind: "raqs.plan-mandatory-review",
    data: {
      plan: draft.id,
      ...(targetStep ? { step: targetStep.id } : {}),
      requestId,
      round,
      revision: currentRevision,
      reviewer,
      state: options.decision,
      ...(reason ? { reason } : {}),
      recordedBy,
      at,
    },
    model: [],
  });
  return { plan: plain(draft), changed: true };
}

function planControl(work: PlanWork) {
  return defineTool({
    name: "plan_control",
    description:
      "Pause, resume or cancel one plan when the user asks to (\"pause the momentum one\"): pausing stops its work " +
      "units where they are, resuming continues only work paused with it, cancelling ends them and the plan. Other plans and their work go " +
      "on. With action cancel, name step to cancel only that step and block its required dependents. When the user's words could mean more than one plan, ask which.",
    parameters: Type.Object({
      plan: Type.String({ pattern: "^p[0-9]+$" }),
      step: Type.Optional(itemId),
      action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("cancel")]),
    }),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      if (args.step) {
        if (args.action !== "cancel" || !work.cancelStep) throw new RequestError("Use action cancel for step control");
        const { affected } = await api.commit(tx => work.cancelStep!(tx, api.conversationId, args.plan, args.step!), context);
        return { ...text(`Step ${args.step} in ${args.plan} is cancelled.${affected.length > 1 ? ` Blocked: ${affected.filter(step => step !== args.step).join(", ")}.` : ""}`), details: { plan: args.plan, step: args.step, state: "cancelled", affected } };
      }
      const plan = await api.commit(async (tx) => {
        const plan = await changePlanState(tx, api.conversationId, args.plan, args.action);
        if (args.action === "resume") await work.wake?.(tx, api.conversationId, plan);
        return plan;
      }, context);
      await work.control(api, plan.id, args.action, context);
      return { ...text(`Plan ${plan.id} is ${plan.state}.${args.action === "resume" ? " Work paused independently remains paused." : ""}`), details: { plan: plan.id, state: plan.state } };
    },
  });
}

/** Walk up delegated unit parents to locate the conversation that owns `planId` (and `stepId` when given; GAP-Q-01 / W3-RQ9-P1-03). */
export async function resolvePlanOwnerConversation(
  reader: DocumentReader,
  start: ConversationId,
  planIdValue: string,
  work: PlanWork,
  context: Context,
  stepId?: string,
  expectedContentHash?: string,
): Promise<ConversationId> {
  const seen = new Set<string>();
  let current: ConversationId = start;
  const chain: { conv: ConversationId; unitName?: string; parent?: string; plan?: Plan; depth: number }[] = [];
  for (let depth = 0; depth <= 12; depth += 1) {
    const key = conversationKey(current);
    if (seen.has(key)) break;
    seen.add(key);
    const [doc, unit] = await Promise.all([
      reader.snapshot(PlanDoc, current, context),
      work.callerUnit?.(reader, current, context),
    ]);
    chain.push({
      conv: current,
      ...(unit?.name ? { unitName: unit.name } : {}),
      ...(unit?.parent ? { parent: unit.parent } : {}),
      ...(doc?.plans[planIdValue] ? { plan: doc.plans[planIdValue] } : {}),
      depth,
    });
    if (!unit?.parent) break;
    const parent = conversationId(unit.parent);
    if (!parent) break;
    current = parent;
  }
  const matches = chain.filter((entry): entry is typeof entry & { plan: Plan } => Boolean(entry.plan));
  if (!matches.length) return start;
  if (matches.length === 1) return matches[0]!.conv;
  // Never let a Team Lead's code-written internal stage plan (`internal === "team_stages"`) shadow a coordinator's plan.
  const nonTeam = matches.filter((m) => m.plan.internal !== "team_stages");
  const pool = nonTeam.length ? nonTeam : matches;
  if (pool.length === 1) return pool[0]!.conv;

  // Check explicit WorkDoc unit-to-plan bindings along the caller lineage so an explicitly delegated reviewer
  // resolves to the ancestor plan it was dispatched to review, while an independent sub-coordinator owns its own plan (W3-RQ9-P1-03).
  const boundAncestors = new Set<string>();
  if (work.workUnits) {
    for (let i = 0; i < chain.length - 1; i += 1) {
      const child = chain[i]!;
      const parentEntry = chain[i + 1]!;
      if (!child.unitName) continue;
      const parentUnits = await work.workUnits(reader, parentEntry.conv, context);
      const urec = parentUnits?.[child.unitName];
      if (urec && !urec.takenBack && urec.plan === planIdValue) {
        if (!stepId || !urec.step || urec.step === stepId) {
          boundAncestors.add(conversationKey(parentEntry.conv));
        }
      }
    }
  }

  const pickPreferred = (candidates: typeof pool): ConversationId => {
    if (candidates.length === 1) return candidates[0]!.conv;
    const bound = candidates.filter((m) => m.depth > 0 && boundAncestors.has(conversationKey(m.conv)));
    if (bound.length) return bound[0]!.conv;
    // With no ancestor review binding, prefer the NEAREST non-team_stages owner (never let an ancestor hijack a sub-coordinator's own plan!).
    return candidates[0]!.conv;
  };

  if (stepId) {
    // Exclude dropped steps (which retain stale deliveries per plan.ts:806) unless no live step exists anywhere (W3-RQ9-P1-03).
    const withLiveStep = pool.filter((m) => m.plan.steps.some((s) => s.id === stepId && s.status !== "dropped"));
    const withStep = withLiveStep.length ? withLiveStep : pool.filter((m) => m.plan.steps.some((s) => s.id === stepId));
    if (withStep.length === 1) return withStep[0]!.conv;
    if (withStep.length > 1) {
      const stepOf = (m: (typeof withStep)[number]) =>
        m.plan.steps.find((s) => s.id === stepId && s.status !== "dropped") ?? m.plan.steps.find((s) => s.id === stepId);
      if (expectedContentHash) {
        const byHash = withStep.find((m) => {
          const st = stepOf(m);
          if (!st?.delivery) return false;
          const h = st.delivery.contentHash ?? computeDeliveryContentHash(st.delivery.summary, st.delivery.evidence, st.delivery.items);
          return h === expectedContentHash;
        });
        if (byHash) return byHash.conv;
      }
      const withDelivery = withStep.filter((m) => Boolean(stepOf(m)?.delivery));
      if (withDelivery.length === 1) return withDelivery[0]!.conv;
      const tied = withDelivery.length ? withDelivery : withStep;
      return pickPreferred(tied);
    }
  }
  return pickPreferred(pool);
}

/** Runtime Plan/Work DAG review, blind-draft, mandatory review, audit projection, and deterministic Quant IC cohort_gate tool (C4BV2-07 / C4BV3-01 / GAP-Q-01 / GAP-R-04). */
function planReview(work: PlanWork) {
  return defineTool({
    name: "plan_review",
    description:
      "Record an independent step review attestation, seal/list/reveal blind review drafts, manage mandatory review gates, read the bounded AuditProjection IC memo, or evaluate and persist a deterministic Quant IC cohort_gate decision on an active Plan (automatically resolving ancestor coordinator plans for delegated reviewer units).",
    parameters: Type.Object({
      plan: Type.String({ pattern: "^p[0-9]+$" }),
      step: Type.Optional(itemId),
      action: Type.Union([
        Type.Literal("attest"),
        Type.Literal("seal_blind"),
        Type.Literal("list_blind"),
        Type.Literal("reveal_blind"),
        Type.Literal("cohort_gate"),
        Type.Literal("audit_projection"),
        Type.Literal("mandatory_review"),
      ]),
      reviewer: Type.Optional(Type.String()),
      reviewer_identity: Type.Optional(
        Type.Object({
          agentId: Type.Optional(Type.String()),
          unitConversation: Type.Optional(Type.String()),
          node: Type.Optional(Type.String()),
        }),
      ),
      content_hash: Type.Optional(Type.String()),
      state: Type.Optional(Type.Union([Type.Literal("approved"), Type.Literal("needs_changes"), Type.Literal("gap")])),
      review_mode: Type.Optional(Type.Union([Type.Literal("standard"), Type.Literal("blind"), Type.Literal("quoted")])),
      originals: Type.Optional(Type.Array(Type.Object({ id: Type.String(), text: Type.String() }))),
      read_proofs: Type.Optional(Type.Array(Type.Any())),
      required_originals: Type.Optional(Type.Array(Type.String())),
      quoted_citations: Type.Optional(Type.Array(Type.Object({ sourceId: Type.String(), quote: Type.String() }))),
      change_requests: Type.Optional(
        Type.Array(
          Type.Object({
            summary: Type.String(),
            severity: Type.Optional(Type.Union([Type.Literal("blocking"), Type.Literal("advisory")])),
          }),
        ),
      ),
      review_gap: Type.Optional(
        Type.Object({
          reason: Type.String(),
          kind: Type.Union([Type.Literal("input"), Type.Literal("perspective"), Type.Literal("evidence")]),
        }),
      ),
      draft_payload: Type.Optional(Type.String()),
      required_reviewers: Type.Optional(Type.Array(Type.String())),
      viewer: Type.Optional(Type.String()),
      winner: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      pbo_dsr_state: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("inconclusive"), Type.Literal("overfit")])),
      double_cost_survived: Type.Optional(Type.Boolean()),
      study_id: Type.Optional(Type.String()),
      m_holdout: Type.Optional(Type.Integer({ minimum: 0 })),
      m_max: Type.Optional(Type.Integer({ minimum: 1 })),
      n_eff_active: Type.Optional(Type.Number()),
      dsr_active: Type.Optional(Type.Number()),
      search_contaminated: Type.Optional(Type.Boolean()),
      mandatory_action: Type.Optional(Type.Union([Type.Literal("require"), Type.Literal("decide")])),
      decision: Type.Optional(Type.Union([Type.Literal("approved"), Type.Literal("rejected"), Type.Literal("unavailable_blocked")])),
      revision: Type.Optional(Type.Integer({ minimum: 1 })),
      request_id: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
    }),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      try {
        // C4BV3-01: Derive authoritative caller identity strictly from BindingDoc / UnitInfoDoc / ConversationsDoc.
        // NEVER trust LLM-supplied args.reviewer, args.reviewer_identity, or args.viewer.
        const [binding, unitMeta, conversations, ownerConvId] = await Promise.all([
          api.snapshot(BindingDoc, api.conversationId, context),
          work.callerUnit?.(api, api.conversationId, context),
          api.snapshot(ConversationsDoc, context),
          resolvePlanOwnerConversation(api, api.conversationId, args.plan, work, context, args.step, args.content_hash),
        ]);
        const callerConversation = conversationKey(api.conversationId);
        const convEntry = conversations?.items[callerConversation];
        const authoritativeReviewer =
          binding?.node?.trim() ||
          unitMeta?.agentId?.trim() ||
          (convEntry?.agent && convEntry.agent !== "copilot" ? convEntry.agent.trim() : "") ||
          (convEntry ? "research-assistant" : "");
        if (!authoritativeReviewer) {
          throw new ReviewGateError(422, "review_identity_unavailable", "Unable to verify authoritative caller identity for plan_review");
        }
        const authoritativeIdentity: ProducerIdentity = {
          agentId: authoritativeReviewer,
          node: authoritativeReviewer,
          unitConversation: callerConversation,
        };
        const assertMatchesCaller = (supplied: string | undefined, field: string) => {
          const trimmed = supplied?.trim();
          if (trimmed && trimmed !== authoritativeReviewer) {
            throw new ReviewGateError(
              403,
              "reviewer_identity_spoofed",
              `plan_review refused: caller ${authoritativeReviewer} cannot spoof ${field}=${trimmed}`,
            );
          }
        };

        if (args.action === "audit_projection") {
          const doc = await api.snapshot(PlanDoc, ownerConvId, context);
          const target = doc?.plans[args.plan];
          if (!target) throw new RequestError(`Unknown plan ${args.plan}`);
          const sanitized = work.sanitizePlan
            ? await work.sanitizePlan(api, ownerConvId, plain(target), context)
            : plain(target);
          const projection = buildAuditProjection(sanitized);
          return { ...text(projection.markdown), details: projection as unknown as JsonObject };
        }

        if (args.action === "mandatory_review") {
          const callerSeats = [authoritativeReviewer, binding?.node?.trim() ?? "", unitMeta?.agentId?.trim() ?? ""];
          const icSeat = callerSeats.find((seat) => QUANT_IC_AGENTS.has(seat));
          if (icSeat) {
            throw new QuantICPolicyError(
              403,
              "quant_ic_mandatory_review_forbidden",
              `Quant IC seat ${icSeat} is forbidden from managing mandatory_review gates via plan_review`,
            );
          }
          const mandatoryAction = args.mandatory_action ?? (args.decision ? "decide" : "require");
          const outcome = await api.commit(async (tx) => {
            if (mandatoryAction === "require") {
              const targetReviewer = args.reviewer?.trim() || authoritativeReviewer;
              const updated = await requireMandatoryReview(tx, ownerConvId, args.plan, {
                reviewer: targetReviewer,
                ...(args.step ? { step: args.step } : {}),
                ...(args.reason ? { reason: args.reason } : {}),
                recordedBy: { actor: authoritativeReviewer, mode: targetReviewer === authoritativeReviewer ? "reviewer" : "operator_proxy" },
              });
              const gate = args.step
                ? updated.steps.find((s) => s.id === args.step)?.mandatoryReview
                : updated.mandatoryReview;
              return {
                summary: `Opened mandatory review gate on ${args.plan}${args.step ? `/${args.step}` : ""} for ${targetReviewer} (round ${gate?.round ?? 1}, request_id=${gate?.requestId ?? ""})`,
                details: { plan: updated.id, revision: updated.revision, mandatoryReview: gate ?? null } as unknown as JsonObject,
              };
            }
            assertMatchesCaller(args.reviewer, "reviewer");
            if (!args.decision) throw new RequestError("mandatory_review decide requires decision (approved, rejected, or unavailable_blocked)");
            if (typeof args.revision !== "number" || !Number.isSafeInteger(args.revision) || args.revision < 1) {
              throw new RequestError("mandatory_review decide requires exact revision");
            }
            const decided = await recordMandatoryReviewDecision(tx, ownerConvId, args.plan, {
              reviewer: authoritativeReviewer,
              decision: args.decision,
              expectedRevision: args.revision,
              ...(args.request_id !== undefined ? { requestId: args.request_id } : {}),
              ...(args.step ? { step: args.step } : {}),
              ...(args.reason ? { reason: args.reason } : {}),
              recordedBy: { actor: authoritativeReviewer, mode: "reviewer" },
            });
            return {
              summary: `Recorded mandatory review decision ${args.decision} by ${authoritativeReviewer} on ${args.plan}${args.step ? `/${args.step}` : ""}`,
              details: { plan: decided.plan.id, revision: decided.plan.revision, changed: decided.changed } as unknown as JsonObject,
            };
          }, context);
          return { ...text(outcome.summary), details: outcome.details };
        }

        const stepId = args.step;
        if (!stepId) {
          throw new RequestError(`plan_review action ${args.action} requires step`);
        }

        if (args.action === "list_blind") {
          assertMatchesCaller(args.viewer, "viewer");
          assertMatchesCaller(args.reviewer, "reviewer");
          const doc = await api.snapshot(PlanDoc, ownerConvId, context);
          const target = doc?.plans[args.plan];
          if (!target) throw new RequestError(`Unknown plan ${args.plan}`);
          const safeTarget = work.sanitizePlan ? await work.sanitizePlan(api, ownerConvId, target, context) : target;
          const drafts = visibleBlindDrafts(safeTarget, stepId, authoritativeReviewer);
          return { ...text(`Visible blind drafts for ${args.plan}/${stepId}: ${drafts.length}`), details: { drafts } as unknown as JsonObject };
        }
        if (args.action === "attest" || args.action === "seal_blind") {
          assertMatchesCaller(args.reviewer, "reviewer");
          assertMatchesCaller(args.reviewer_identity?.agentId, "reviewer_identity.agentId");
          assertMatchesCaller(args.reviewer_identity?.node, "reviewer_identity.node");
          const suppliedConv = args.reviewer_identity?.unitConversation?.trim();
          if (suppliedConv && suppliedConv !== callerConversation) {
            throw new ReviewGateError(
              403,
              "reviewer_identity_spoofed",
              `plan_review refused: caller conversation ${callerConversation} cannot spoof reviewer_identity.unitConversation=${suppliedConv}`,
            );
          }
        }
        if (args.action === "reveal_blind") {
          const callerSeats = [authoritativeReviewer, binding?.node?.trim() ?? "", unitMeta?.agentId?.trim() ?? ""];
          const icSeat = callerSeats.find((seat) => QUANT_IC_AGENTS.has(seat));
          if (icSeat) {
            throw new QuantICPolicyError(
              403,
              "quant_ic_blind_reveal_forbidden",
              `Quant IC seat ${icSeat} is forbidden from invoking reveal_blind via plan_review`,
            );
          }
        }
        if (args.action === "cohort_gate") {
          const callerSeats = [authoritativeReviewer, binding?.node?.trim() ?? "", unitMeta?.agentId?.trim() ?? ""];
          const icSeat = callerSeats.find((seat) => QUANT_IC_AGENTS.has(seat));
          if (icSeat) {
            throw new QuantICPolicyError(
              403,
              "quant_ic_cohort_gate_forbidden",
              `Quant IC seat ${icSeat} is forbidden from self-declaring cohort_gate via plan_review`,
            );
          }
        }
        const readLedger = args.action === "attest"
          ? await api.snapshot(ReviewReadLedgerDoc, api.conversationId, context)
          : undefined;
        const outcome = await api.commit(async (tx) => {
          const doc = await tx.doc(PlanDoc, ownerConvId);
          const draft = doc.plans[args.plan];
          if (!draft) throw new RequestError(`Unknown plan ${args.plan}`);
          if (args.action === "attest") {
            const targetStep = draft.steps.find((item) => item.id === stepId && item.status !== "dropped");
            const deliveredRefs = targetStep?.delivery
              ? [...new Set([...targetStep.delivery.evidence, ...(targetStep.delivery.items ?? []).map((i) => i.ref)])]
              : [];
            // W3-RQ4-P1-05 / W3-RQ9-P1-01: Never trust untrusted LLM-supplied args.originals/args.read_proofs.
            // Build originalsMap and mergedProofs strictly from authoritative server-side ReviewReadLedgerDoc entries
            // recorded AT OR AFTER the current delivery timestamp AND matching the exact current step deliveryEpoch!
            const deliveryAt = targetStep?.delivery?.at ?? 0;
            const ownerKey = conversationKey(ownerConvId);
            const stepEpochKey = `${ownerKey}/${draft.id}/${stepId}`;
            const expectedStepEpoch = targetStep?.delivery ? computeStepDeliveryEpoch(draft, targetStep) : undefined;
            const expectedStepToken = targetStep?.delivery
              ? `${stepId}@${targetStep.delivery.deliverySeq ?? 0}:${targetStep.delivery.revision}:${targetStep.delivery.at}:${targetStep.delivery.contentHash ?? ""}`
              : undefined;
            const expectedPlanPrefix = `${draft.id}#${draft.deliverySeq ?? 0}#`;
            const targetRefs = [...new Set([...deliveredRefs, ...(args.required_originals ?? [])])];
            const originalsMap = new Map<string, { id: string; text: string }>();
            const mergedProofs: ReadReceipt[] = [];
            if (readLedger?.reads) {
              for (const ref of targetRefs) {
                const bareRef = normalizeUnitHandle(ref).stripped;
                const recorded = readLedger.reads[ref] ?? readLedger.reads[bareRef];
                if (!recorded) continue;
                if (deliveryAt > 0 && recorded.at < deliveryAt) continue;
                if (expectedStepEpoch && expectedStepToken) {
                  if (recorded.stepEpochs && stepEpochKey in recorded.stepEpochs) {
                    if (recorded.stepEpochs[stepEpochKey] !== expectedStepEpoch) continue;
                  } else if (recorded.deliveryEpoch !== undefined) {
                    const epochSegments = recorded.deliveryEpoch.split("|");
                    const planSeg = epochSegments.find((seg) => seg.startsWith(expectedPlanPrefix));
                    if (!planSeg) continue;
                    const stepTokens = planSeg.slice(expectedPlanPrefix.length).split(",");
                    if (!stepTokens.includes(expectedStepToken)) continue;
                  }
                }
                const rec = recorded.receipt;
                const recComplete =
                  rec.offset === 0 &&
                  rec.nextOffset === null &&
                  recorded.text.length > 0 &&
                  (rec.total === undefined || (rec.endOffset ?? recorded.text.length) >= rec.total);
                if (recComplete) {
                  originalsMap.set(ref, { id: ref, text: recorded.text });
                }
                mergedProofs.push({ ...rec, source: ref });
              }
            }
            const attestation = submitStepReviewAttestation(draft, {
              stepId,
              reviewer: authoritativeReviewer,
              reviewerIdentity: authoritativeIdentity,
              expectedContentHash: args.content_hash ?? "",
              state: args.state ?? "approved",
              originals: [...originalsMap.values()],
              readProofs: mergedProofs,
              requiredOriginalIds: args.required_originals,
              reviewMode: args.review_mode,
              quotedCitations: args.quoted_citations,
              changeRequests: args.change_requests,
              reviewGap: args.review_gap,
            });
            return { summary: `Recorded ${attestation.state} attestation by ${attestation.reviewer} on ${args.plan}/${stepId}`, details: { attestation } as unknown as JsonObject };
          }
          if (args.action === "seal_blind") {
            const entry = sealBlindDraft(draft, {
              stepId,
              reviewer: authoritativeReviewer,
              reviewerIdentity: authoritativeIdentity,
              expectedContentHash: args.content_hash ?? "",
              draftPayload: args.draft_payload ?? "",
            });
            // W3-RQ4-P1-02: Never emit raw base64 `sealedPayload` or `nonce` into pi.tool-result / SSE /events!
            const { sealedPayload: _sealedPayload, nonce: _nonce, ...safeEntry } = entry;
            return { summary: `Sealed blind draft for ${args.plan}/${stepId} by ${entry.reviewer}`, details: { entry: safeEntry } as unknown as JsonObject };
          }
          if (args.action === "reveal_blind") {
            const revealed = revealBlindDrafts(draft, stepId, args.required_reviewers ?? []);
            return { summary: `Revealed ${revealed.length} blind drafts for ${args.plan}/${stepId}`, details: { revealed } as unknown as JsonObject, revealedPlan: plain(draft) };
          }
          const decision = evaluateCohortGate(draft, {
            candidateStep: stepId,
            ...(args.study_id ? { studyId: args.study_id } : {}),
            cohort: {
              winner: args.winner ?? null,
              pboDsrState: args.pbo_dsr_state ?? "inconclusive",
              doubleCostSurvived: Boolean(args.double_cost_survived),
              ...(args.m_holdout !== undefined ? { mHoldout: args.m_holdout } : {}),
              ...(args.m_max !== undefined ? { mMax: args.m_max } : {}),
              ...(args.n_eff_active !== undefined ? { nEffActive: args.n_eff_active } : {}),
              ...(args.dsr_active !== undefined ? { dsrActive: args.dsr_active } : {}),
              ...(args.search_contaminated !== undefined ? { searchContaminated: args.search_contaminated } : {}),
            },
          });
          recordCohortGateDecision(draft, decision);
          return {
            summary: `Cohort gate ${decision.admitted ? "admitted" : "blocked"} for ${args.plan}/${stepId}${decision.reasons.length ? `: ${decision.reasons.join("; ")}` : ""}`,
            details: { decision } as unknown as JsonObject,
          };
        }, context);
        if (args.action === "reveal_blind" && "revealedPlan" in outcome && outcome.revealedPlan && work.sanitizePlan) {
          const safePlan = await work.sanitizePlan(api, ownerConvId, outcome.revealedPlan, context);
          const safeStep = safePlan.steps.find((item) => item.id === stepId && item.status !== "dropped");
          const safeByCommit = new Map(
            (safeStep?.blindDrafts ?? []).map((d) => [`${d.reviewer}:${d.commitHash}`, d.revealedPayload ?? ""] as const),
          );
          const rawRevealed = (outcome.details.revealed ?? []) as { reviewer: string; commitHash: string; payload: string }[];
          const sanitizedRevealed = rawRevealed.map((r) => ({
            reviewer: r.reviewer,
            commitHash: r.commitHash,
            payload: safeByCommit.get(`${r.reviewer}:${r.commitHash}`) ?? r.payload,
          }));
          return { ...text(outcome.summary), details: { revealed: sanitizedRevealed } as unknown as JsonObject };
        }
        return { ...text(outcome.summary), details: outcome.details };
      } catch (error) {
        if (error instanceof ReviewGateError || error instanceof QuantICPolicyError || error instanceof MandatoryReviewConflictError) {
          throw new RequestError(`${error.code}: ${error.message}`);
        }
        throw error;
      }
    },
  });
}

/**
 * The plans ride at the end of each request as a system note rather than in the leading prompt, so cached
 * prefixes survive deliveries. Continuing a unit whose plan is unfinished is its supervisor's job (work.ts).
 */
export function planExtension(work: PlanWork) {
  const FinalVerify = finalVerifyTask(work);
  return defineExtension({
    name: "plan",
    tools: [planSet(work), planDeliver(work, FinalVerify), planControl(work), resolveIssue(work), planReview(work)],
    tasks: [FinalVerify],
    hooks: [
      // A delivery made beside a failed call was made without seeing the failure: what the call was for may be what the
      // step was to deliver (§132, on the §131 real-model path: a step delivered beside a refused output_submit).
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== "plan_deliver" || !work.messages || (call.arguments?.status !== "delivered" && !call.arguments?.accept)) return undefined;
          // Another step's refused delivery is that step's own matter, not work this one rests on.
          const failed = failedBeside(await work.messages(api.conversationId, context), call.id).filter((name) => name !== "plan_deliver");
          return failed.length ? { block: `${[...new Set(failed)].join(", ")} failed in this same message, so this step is not recorded as delivered. Read why it failed, correct it and deliver the step in your next message, or record the step as partial and say what is missing.` } : undefined;
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const plans = await api.snapshot(PlanDoc, api.conversationId, context);
          const shown = renderPlans(plans);
          if (!shown) return undefined;
          const root = (await api.snapshot(ConversationsDoc, context))?.items[conversationKey(api.conversationId)];
          const pending = root && openPlans(plans).filter(plan => finished(plan) && !currentAcceptance(plan)).map(plan => `${plan.id} revision ${plan.revision}`);
          const reminder = pending?.length
            ? `

Task acceptance pending for ${pending.join(", ")}. After the adopted evidence supports the full or explicitly bounded conclusion, record root acceptance with plan_deliver {plan, revision, accept: {conclusion, limitations, delivery}}. For an answer, put the actual user-readable answer text in the same message as that call and use delivery {kind:"answer"}. When a formal artifact is required, publish it first and bind output and publication from the successful receipt.`
            : "";
          return { messages: [...request.messages, { role: "system", content: shown + reminder, timestamp: Date.now() }] };
        },
      }),
    ],
  });
}


