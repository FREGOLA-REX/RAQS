// Pure read-model helpers over authoritative backend Task/Plan, Work, Usage and Output records (§231).
// Never invents a parallel state machine or guesses internal IDs.

import type { RootDelivery, TaskReference, TaskStatus } from "../../../src/shared/task.ts";
import { actionKind, finished, layers, type ActionKind } from "../../../src/shared/work-view.ts";
import type { PlanStep, SubUnit, Unit } from "../api.ts";
import { toolLabel } from "./toolLabels.ts";
import { generalWorkLabel } from "./workAppearance.ts";
import { teamPurpose, teamWorkflow } from "./collaboration.ts";
import { stepAbout } from "./stepReading.ts";
import { parseWorkFileRef } from "../../../src/shared/work-result.ts";
import { common } from "../i18n/common.ts";
import { tasks as copy } from "../i18n/tasks.ts";
import { wave3 } from "../i18n/wave3.ts";
import { localizeAgentDisplayName, localizeAgentName, localizePlanStepTitle } from "../ui/builtinAgents.ts";
import { formatReadablePreview } from "../ui/readablePreview.ts";
import { locale } from "../i18n/locale.ts";

const states = common.states;

export type OutputAttachmentLike = {
  ref: string;
  kind: "study" | "comparison" | "file" | "dataset" | "factor" | "strategy";
  id: string;
  title: string;
  line?: string;
  simulated?: boolean;
};

export type TaskOutputLike = {
  id: string;
  title: string;
  text: string;
  labels: string[];
  source: Record<string, any>;
  attachments: OutputAttachmentLike[];
};

export type PlanIssueReason = "missing_output" | "invalid_original" | "invalid_schema" | "method_blocked" | "input_defect" | "scope_conflict" | "needs_user";

export type PlanIssueRecord = {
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

export type PlanRevisionRecord = { revision: number; why: string; request?: string };

export type AdoptedItemRecord = {
  id: string;
  ref: string;
  summary: string;
  /** Exact workspace file path resolved from raqs.work-result when ref is work:...#file=N. */
  filePath?: string;
  sourceUnit?: string;
  stepRevision?: number;
  deliveryRevision?: number;
  accepted?: { step: string; condition: string }[];
};

export type TaskStep = PlanStep & {
  check?: string;
  cancelledAt?: number;
  dropReason?: "skipped" | "replaced";
  produces?: { id: string; description: string }[];
  inputs?: { skills?: string[]; memories?: string[]; outputs?: string[]; deliveries?: { step: string; item: string; required: boolean; acceptance: string; verify?: "schema" }[] };
  delivery?: { summary: string; evidence: string[]; revision?: number; at?: number; items?: AdoptedItemRecord[] };
  attestations?: { reviewer: string; state: string; contentHash?: string; summary?: string; at?: number }[];
  blindDrafts?: { reviewer: string; contentHash?: string; revealed?: boolean; revealedAt?: number; at?: number }[];
};

/** Omitted steps explicitly skipped at the user's request. */
export const skippedSteps = (steps: readonly TaskStep[]): TaskStep[] =>
  steps.filter((s) => s.status === "dropped" && s.dropReason === "skipped");

/** Omitted steps replaced during replanning (includes legacy dropped steps without dropReason). */
export const replacedSteps = (steps: readonly TaskStep[]): TaskStep[] =>
  steps.filter((s) => s.status === "dropped" && s.dropReason !== "skipped");

export type RootAcceptanceRecord = {
  id?: string;
  request?: string;
  revision?: number;
  conclusion?: string;
  limitations?: string[];
  delivery: RootDelivery;
  at?: number;
};

export type FinalObservationRecord = {
  acceptanceId: string;
  revision: number;
  ok: boolean;
  notes: string[];
  model: string;
  at: number;
};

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

export type PlanReviewUnavailableReason =
  | "no_model"
  | "timeout"
  | "provider_error"
  | "no_verdict"
  | "invalid_verdict";

/** Mirrors backend studio/src/agent/plan.ts PlanReviewStatus union verbatim (MCA-RB1-04). */
export type PlanReviewStatus =
  | { state: "off" }
  | { state: "passed"; model: string; at: number }
  | { state: "concerns"; model: string; at: number; count: number }
  | { state: "unavailable"; reason: PlanReviewUnavailableReason | string; detail?: string; model?: string; at: number };

export type TaskRecord = {
  id: string;
  state: "active" | "paused" | "cancelled";
  revision: number;
  goal: string;
  root?: string;
  made?: { by: "planner" | "delegation"; revised?: boolean };
  task_status?: TaskStatus;
  review_blocker?: PlanReviewBlocker;
  reviewStatus?: PlanReviewStatus;
  steps: TaskStep[];
  revisions?: PlanRevisionRecord[];
  issues?: Record<string, PlanIssueRecord>;
  reviewConcerns?: { text: string; steps: string[]; missingTargets?: string[] }[];
  approval?: { revision?: number };
  stepApprovals?: Record<string, number>;
  acceptance?: RootAcceptanceRecord | null;
  finalObservations?: FinalObservationRecord[];
  cohortGates?: Record<string, { admitted: boolean; candidateStep?: string; winner?: string; reasons?: string[]; recordedAt?: number }>;
  /** Optional server-computed active duration (ms) and timestamps when provided by backend taskView. */
  worked_ms?: number;
  started_at?: number;
  ended_at?: number;
};

export type ReviewBlockerPresentation = {
  state: PlanReviewBlocker["state"];
  scope: PlanReviewBlocker["scope"];
  stepId?: string;
  title: string;
  badge: string;
  reviewerLabel: string;
  scopeLabel: string;
  handledByLabel: string;
  reason?: string;
  nextAction: string;
  userActionRequired: boolean;
  noUserActionLabel?: string;
};

export function taskHasReviewHold(task: TaskRecord): boolean {
  return Boolean(task.review_blocker || (task.reviewConcerns && task.reviewConcerns.length > 0));
}

const KNOWN_UNAVAILABLE_REASONS = new Set<PlanReviewUnavailableReason>([
  "no_model",
  "timeout",
  "provider_error",
  "no_verdict",
  "invalid_verdict",
]);

/** Map backend PlanReviewUnavailableReason enum codes into localized human prose without leaking snake_case codes. */
export function humanAdvisoryUnavailableReason(reason?: string): string | undefined {
  const trimmed = reason?.trim();
  if (!trimmed) return undefined;
  const catalog = copy.reviewBlocker.unavailableReasons;
  if (KNOWN_UNAVAILABLE_REASONS.has(trimmed as PlanReviewUnavailableReason)) {
    return catalog[trimmed as PlanReviewUnavailableReason];
  }
  return catalog.fallback;
}

export function reviewBlockerPresentation(
  blocker: PlanReviewBlocker,
  steps: readonly TaskStep[] = [],
): ReviewBlockerPresentation {
  const rb = copy.reviewBlocker;
  const kept = orderedSteps(steps);
  let scopeLabel = rb.scopePlan(blocker.revision);
  if (blocker.scope === "step" && blocker.step) {
    const idx = kept.findIndex((s) => s.id === blocker.step);
    const stepLabel = idx >= 0
      ? copy.shared.stepDot(idx + 1, localizePlanStepTitle(kept[idx]!))
      : copy.shared.step(blocker.step);
    scopeLabel = rb.scopeStep(stepLabel, blocker.revision);
  }
  const title = rb.states[blocker.state] ?? rb.states.pending;
  const actionable = rb.actionableBy[blocker.actionable_by] ?? blocker.actionable_by;
  const nextAction = rb.nextActions[blocker.state] ?? blocker.next_action;
  const reviewerName = localizeAgentDisplayName(blocker.reviewer);
  return {
    state: blocker.state,
    scope: blocker.scope,
    ...(blocker.step ? { stepId: blocker.step } : {}),
    title,
    badge: rb.mandatoryBadge,
    reviewerLabel: rb.reviewer(reviewerName),
    scopeLabel,
    handledByLabel: rb.handledBy(actionable),
    ...(blocker.reason ? { reason: blocker.reason } : {}),
    nextAction,
    userActionRequired: blocker.user_action_required,
    ...(!blocker.user_action_required ? { noUserActionLabel: rb.noUserAction } : {}),
  };
}

/** True when a drafted plan has NOT started executing yet and is awaiting user confirmation rather than genuinely blocked (RAQS-U07). */
export function isPlanAwaitingConfirmation(
  task: TaskRecord,
  units: readonly Unit[],
  status: TaskStatus,
): boolean {
  if (task.state !== "active" || task.review_blocker || task.acceptance) return false;
  const openIssues = Object.values(task.issues ?? {}).filter((issue) => issue.resolution?.state !== "resolved");
  if (openIssues.length > 0) return false;
  const kept = task.steps.filter((s) => s.status !== "dropped");
  const noneStarted = units.length === 0 && kept.every((s) => s.status === "pending");
  if (!noneStarted) return false;
  return status === "needs_you" || status === "blocked";
}

export type PlanProtocolField = {
  key: "universe" | "costs" | "rebalance" | "benchmark";
  label: string;
  value: string;
  undecided: boolean;
};

/**
 * Extract the 4 mandatory execution conditions (universe, trading costs, rebalance cadence, benchmark)
 * from an unstarted plan and its confirmation text, explicitly marking any unspecified field as pending (RAQS-U13).
 */
export function extractPlanProtocolChecklist(
  task: Pick<TaskRecord, "goal" | "steps">,
  questionText?: string,
): PlanProtocolField[] {
  const proto = copy.reviewBlocker.protocol;
  const corpus = [
    task.goal,
    questionText ?? "",
    ...task.steps.filter((s) => s.status !== "dropped").flatMap((s) => [s.title, s.check ?? "", ...(s.produces ?? []).map((p) => p.description)]),
  ].join("\n");

  const pickMatch = (patterns: readonly RegExp[]): string | undefined => {
    for (const re of patterns) {
      const m = re.exec(corpus);
      if (m?.[1]?.trim()) return m[1].trim().replace(/[。；;，,]+$/, "");
      if (m?.[0]?.trim()) return m[0].trim();
    }
    return undefined;
  };

  const universe = pickMatch([
    /(?:股票池|标的池|成分股|指数池|universe)\s*[:：]\s*([^\n；;]+)/i,
    /\b(CSI\s*300|CSI\s*500|CSI\s*1000|SSE\s*50|HS300|ZZ500|ZZ1000|S&P\s*500)\b/i,
    /(沪深\s*300|中证\s*500|中证\s*1000|上证\s*50|全\s*A|创业板指)/,
  ]);
  const costs = pickMatch([
    /(?:交易费用|费用|费率|成本|滑点|costs?|fees?|commission)\s*[:：]\s*([^\n；;]+)/i,
    /(\d+(?:\.\d+)?\s*(?:bps|bp|基点|‰|%)[^\n；;]{0,30}(?:佣金|滑点|印花税|双边|单边|commission|slippage|tax)?)/i,
  ]);
  const rebalance = pickMatch([
    /(?:调仓频率|调仓周期|再平衡|rebalance(?:\s+cadence|\s+frequency)?)\s*[:：]\s*([^\n；;]+)/i,
    /(日频|周频|双周|月频|每\s*\d+\s*个?交易日|daily|weekly|monthly|every\s+\d+\s+(?:trading\s+)?days?)/i,
  ]);
  const benchmark = pickMatch([
    /(?:对比基准|基准|参照|benchmark)\s*[:：]\s*([^\n；;]+)/i,
    /(等权(?:基准|股票池|指数)|equal[- ]weight(?:\s+universe)?)/i,
  ]);

  const toField = (key: PlanProtocolField["key"], label: string, found: string | undefined): PlanProtocolField => ({
    key,
    label,
    value: found ?? proto.undecided,
    undecided: !found,
  });

  return [
    toField("universe", proto.universe, universe),
    toField("costs", proto.costs, costs),
    toField("rebalance", proto.rebalance, rebalance),
    toField("benchmark", proto.benchmark, benchmark),
  ];
}

export type FormattedPlanConcern = {
  bucket: "auto_revised" | "user_decision";
  summary: string;
  affectedStepLabels: string[];
  rawTechnical: string;
};

const RAW_AGENT_ID_RE = /\b(agent-[a-z0-9-]+)\b/g;
const LEADING_STEP_TAGS_RE = /^(?:\s*\[[a-z0-9_-]+\])+\s*/i;
const INLINE_STEP_TAG_RE = /\[([a-z0-9_-]+)\]/gi;

/** Convert raw advisor review concern text (which may contain `[risk_review]`, `agent-risk-cost-reviewer`, or
 *  English routing prose) into separated institutional copy ("系统自动修订" vs "需用户决策") while preserving exact
 *  raw tokens strictly for collapsed technical details (RAQS-U07). */
export function formatPlanConcern(
  concern: { text: string; steps: string[]; missingTargets?: string[] },
  steps: readonly TaskStep[] = [],
  currentLocale: "en" | "zh" = locale,
): FormattedPlanConcern {
  const kept = orderedSteps(steps);
  const titleById = new Map<string, string>();
  kept.forEach((s, idx) => titleById.set(s.id, copy.shared.stepDot(idx + 1, localizePlanStepTitle(s))));
  const affectedStepLabels = concern.steps.map((id) => titleById.get(id) ?? copy.shared.step(id));

  const raw = concern.text.trim();
  const isUserDecision = /\b(confirm|approve|user|budget|permission|choice|choose|clarif|missing material|upload|scope|preference|decide)\b|确认|批准|用户|选择|补充资料/i.test(raw)
    && !/\b(doer|assignee|wrong doer|read_research|read-only|cannot run|must be run by|study or a research team|delegat|reassign|risk_review|agent-risk-cost-reviewer|agent-quant-auditor)\b/i.test(raw);
  const bucket: "auto_revised" | "user_decision" = isUserDecision ? "user_decision" : "auto_revised";

  // Strip raw [step_id] brackets from prose and replace raw agent-* IDs with localized institutional names.
  let cleaned = raw
    .replace(LEADING_STEP_TAGS_RE, "")
    .replace(INLINE_STEP_TAG_RE, (_m, sid: string) => titleById.get(sid) ?? "")
    .replace(RAW_AGENT_ID_RE, (id) => localizeAgentDisplayName(id))
    .replace(/\s{2,}/g, " ")
    .trim();

  if (currentLocale === "zh") {
    const mentionsRiskOrAudit = /agent-risk-cost-reviewer|agent-quant-auditor|risk_review|风控|量化审计|read[_ -]?only/i.test(raw);
    const mentionsComputeOrTeam = /backtest|study|research team|comput|measur|doer|assignee|assign|delegat|run/i.test(raw);
    const mentionsMissingInput = /missing input|produces|delivery|deliverable|original|acceptance/i.test(raw);
    const mentionsCheckBack = /check-?back|confirm|approval|ask the user/i.test(raw);
    if (mentionsRiskOrAudit && mentionsComputeOrTeam) {
      cleaned = "数值测算改由研究团队完成，风控与成本审核员保持独立只读复核。";
    } else if (mentionsComputeOrTeam && !isUserDecision) {
      cleaned = "数值回测与指标计算已调整为由研究任务执行，避免由非执行角色直接测算。";
    } else if (mentionsMissingInput) {
      cleaned = "已补充上下游步骤的交付物交接与验收条件，确保后续步骤读取完整原件。";
    } else if (mentionsCheckBack) {
      cleaned = "执行前需由你确认本计划的目标、测量口径与费用预算。";
    } else if (/^[A-Za-z0-9\s.,;:'"()\-_/[\]]+$/.test(cleaned)) {
      cleaned = bucket === "auto_revised"
        ? "系统已根据职责边界与执行规范自动修订该步骤安排（展开下方技术详情可查看原始复核记录）。"
        : "该事项需由你确认或补充约束后再启动执行（展开下方技术详情可查看原始说明）。";
    }
  }

  return {
    bucket,
    summary: cleaned,
    affectedStepLabels,
    rawTechnical: raw,
  };
}

export type UsageBucket = {
  models: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number; totalTokens: number; cost?: { total: number } }>;
  tools?: Record<string, unknown>;
};

export type ConversationUsage = {
  conversation: UsageBucket;
  units: Record<string, UsageBucket>;
  total: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: number };
};

export type TaskStatusVisual = {
  label: string;
  short: string;
  tone: "warn" | "bad" | "live" | "good" | "quiet";
  /** Sort priority: Needs you > Blocked > Working > Awaiting acceptance > Paused > Done > Done with limits > Stopped. */
  order: number;
  /** Group bucket for header counts & filter chips. */
  bucket: "needs_you" | "blocked" | "working" | "awaiting_acceptance" | "planned" | "paused" | "done" | "stopped";
};

export const TASK_STATUS_META: Record<TaskStatus, TaskStatusVisual> = {
  needs_you: { label: states.needsYou, short: states.needsYou, tone: "warn", order: 0, bucket: "needs_you" },
  blocked: { label: states.blocked, short: states.blocked, tone: "bad", order: 1, bucket: "blocked" },
  working: { label: states.working, short: states.working, tone: "live", order: 2, bucket: "working" },
  awaiting_acceptance: { label: copy.status.awaitingAcceptance, short: copy.status.awaitingAcceptanceShort, tone: "live", order: 2.5, bucket: "awaiting_acceptance" },
  planned: { label: copy.status.planned, short: copy.status.plannedShort, tone: "quiet", order: 2.8, bucket: "planned" },
  paused: { label: states.paused, short: states.paused, tone: "quiet", order: 3, bucket: "paused" },
  completed: { label: states.done, short: states.done, tone: "good", order: 4, bucket: "done" },
  completed_with_limits: { label: copy.status.doneWithLimits, short: copy.status.doneWithLimitsShort, tone: "good", order: 4.5, bucket: "done" },
  cancelled: { label: states.stopped, short: states.stopped, tone: "quiet", order: 5, bucket: "stopped" },
};

export const BUCKET_ORDER: { bucket: TaskStatusVisual["bucket"]; label: string; tone: TaskStatusVisual["tone"] }[] = [
  { bucket: "needs_you", label: states.needsYou, tone: "warn" },
  { bucket: "blocked", label: states.blocked, tone: "bad" },
  { bucket: "working", label: states.working, tone: "live" },
  { bucket: "awaiting_acceptance", label: copy.status.awaitingAcceptanceShort, tone: "live" },
  { bucket: "planned", label: copy.status.plannedShort, tone: "quiet" },
  { bucket: "paused", label: states.paused, tone: "quiet" },
  { bucket: "done", label: states.done, tone: "good" },
  { bucket: "stopped", label: states.stopped, tone: "quiet" },
];

/** Read the authoritative TaskStatus from backend projection (fallback only for unmigrated legacy records). */
export function statusOfTask(task: TaskRecord, units: readonly Unit[] = []): TaskStatus {
  if (task.task_status) return task.task_status;
  if (task.state === "cancelled") return "cancelled";
  if (task.state === "paused") return "paused";
  if (units.some((u) => u.status === "waiting_input" || Boolean(u.question))) return "needs_you";
  if (task.review_blocker) return "blocked";
  const kept = task.steps.filter((s) => s.status !== "dropped");
  if (units.some((u) => u.status === "running") || kept.some((s) => s.status === "running")) return "working";
  if (kept.length && kept.every((s) => finished(s.status))) return "awaiting_acceptance";
  if (kept.some((s) => s.status === "blocked" || s.status === "stale")) return "blocked";
  if (units.some((u) => ["failed", "blocked", "timed_out"].includes(u.status))) return "blocked";
  if (units.length > 0 && units.every((u) => u.status === "done")) return "awaiting_acceptance";
  if (kept.length > 0 && units.length === 0 && kept.every((s) => s.status === "pending")) return "planned";
  return "paused";
}

export function sortTasks<T extends { status: TaskStatus; updated?: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const diff = TASK_STATUS_META[a.status].order - TASK_STATUS_META[b.status].order;
    if (diff !== 0) return diff;
    return (b.updated ?? 0) - (a.updated ?? 0);
  });
}

/** Non-zero state counts for the Conversation header, strictly in §231.7 priority order. */
export function taskCountSummary(tasks: readonly TaskRecord[], units: readonly Unit[]): { bucket: TaskStatusVisual["bucket"]; label: string; tone: TaskStatusVisual["tone"]; count: number }[] {
  const counts = new Map<TaskStatusVisual["bucket"], number>();
  for (const task of tasks) {
    const status = statusOfTask(task, units.filter((u) => u.plan === task.id));
    const bucket = TASK_STATUS_META[status].bucket;
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return BUCKET_ORDER.flatMap((entry) => {
    const n = counts.get(entry.bucket) ?? 0;
    return n > 0 ? [{ ...entry, count: n }] : [];
  });
}

/** Map a step + its active/latest unit into the exact visual state for DAG nodes, stepper & segments. */
export type NodeTone = "working" | "needs_you" | "delivered" | "partial" | "blocked" | "stale" | "planned" | "paused" | "stopped";

export function nodeToneOf(
  step: TaskStep,
  stepUnits: readonly Unit[],
  taskStatus: TaskStatus,
  reviewBlocker?: PlanReviewBlocker,
): NodeTone {
  const latest = stepUnits.at(-1);
  if (taskStatus === "cancelled") {
    if (step.status === "delivered") return "delivered";
    if (step.status === "partial") return "partial";
    if (step.status === "running" || step.status === "blocked" || latest) return "stopped";
    return "planned";
  }
  if (stepUnits.some((u) => u.status === "waiting_input" || Boolean(u.question))) return "needs_you";
  if (taskStatus === "paused" && (step.status === "running" || latest?.status === "paused" || latest?.status === "running")) return "paused";
  if (step.status === "delivered") return "delivered";
  if (step.status === "partial") return "partial";
  if (step.status === "stale") return "stale";
  if (step.status === "blocked") return "blocked";
  if (step.status === "running" || latest?.status === "running") return "working";
  if (reviewBlocker?.scope === "step" && reviewBlocker.step === step.id) return "blocked";
  if (latest?.status === "paused") return "paused";
  if (latest && ["failed", "timed_out"].includes(latest.status)) return "blocked";
  if (latest && ["stopped", "discarded"].includes(latest.status)) return "stopped";
  return "planned";
}

export const NODE_TONE_LABEL: Record<NodeTone, string> = {
  working: states.working,
  needs_you: states.needsYou,
  delivered: states.delivered,
  partial: states.partlyDelivered,
  blocked: states.blocked,
  stale: copy.tones.toRedo,
  planned: copy.tones.planned,
  paused: states.paused,
  stopped: states.stopped,
};

/** Present-tense phrasing for the single currently running tool action (§231.4), past tense for settled ones. */
const PRESENT_LABELS: Record<ActionKind, string> = copy.present.kinds;

export function presentActionText(toolName: string, args?: unknown): string {
  const specific: Record<string, string> = copy.present.tools;
  const verb = specific[toolName] ?? PRESENT_LABELS[actionKind(toolName)];
  const about = stepAbout(args);
  return about ? `${verb} · ${about}` : verb;
}

export function pastActionText(toolName: string, args?: unknown): string {
  const verb = toolLabel(toolName);
  const about = stepAbout(args);
  return about ? `${verb} · ${about}` : verb;
}

/** Measurable in-step progress ONLY when real (§231.4): team stages k of K, or study experiments n of N. Never fake %. */
export type MeasurableProgress = { current: number; total: number; label: string };

export function measurableStepProgress(unit: Unit | undefined): MeasurableProgress | undefined {
  if (!unit) return undefined;
  if (unit.team?.stages.length) {
    const settled = unit.team.stages.filter((s) => s.settled).length;
    const total = unit.team.stages.length;
    const active = Math.min(total, settled + (unit.status === "running" ? 1 : 0));
    return { current: settled, total, label: copy.progress.stageOf(active, total) };
  }
  const subSteps = unit.plans.flatMap((p) => p.steps).filter((s) => s.status !== "dropped");
  if (subSteps.length > 1) {
    const done = subSteps.filter((s) => finished(s.status)).length;
    return { current: done, total: subSteps.length, label: copy.progress.subStepsOf(done, subSteps.length) };
  }
  return undefined;
}

/** Human-readable doer label for a step (never raw IDs). */
export function stepDoerLabel(step: TaskStep, stepUnits: readonly Unit[], rosterNames?: ReadonlyMap<string, string>): string {
  const latest = stepUnits.at(-1);
  if (latest) {
    if (latest.mode === "agent" && latest.agent) return localizeAgentName(latest.agent.id, latest.agent.name);
    if (latest.mode === "team") return `${teamPurpose(latest.team?.kind).label} · ${teamWorkflow(latest.team?.topology ?? "diverge").label}`;
    if (latest.mode === "research") return copy.doer.study;
    return generalWorkLabel(latest.mode);
  }
  const who = step.assignee;
  if (!who) return copy.doer.assistant;
  if (who.kind === "self") return copy.doer.assistant;
  if (who.kind === "agent") return localizeAgentName(who.agent, rosterNames?.get(who.agent) ?? copy.doer.specialist);
  if (who.kind === "team") return copy.doer.teamWith(teamWorkflow(who.topology).label);
  if (who.kind === "study") return copy.doer.study;
  return copy.doer.general;
}

/** Collect all unit names in a Task (including nested sub-units) to sum exact token usage from /api/conversations/:id/usage. */
function collectUnitPaths(items: readonly SubUnit[], prefix: string, out: string[]): void {
  for (const child of items) {
    const path = prefix ? `${prefix}/${child.name}` : child.name;
    out.push(path);
    if (child.children?.length) collectUnitPaths(child.children, path, out);
  }
}

export function unitTokenTotals(unit: Unit, usage: ConversationUsage | undefined): { tokens: number; cost: number } | undefined {
  if (!usage) return undefined;
  const paths = [unit.name];
  if (unit.children?.length) collectUnitPaths(unit.children, unit.name, paths);
  let tokens = 0;
  let cost = 0;
  let seen = false;
  for (const path of paths) {
    const bucket = usage.units[path];
    if (!bucket) continue;
    for (const model of Object.values(bucket.models)) {
      seen = true;
      tokens += model.totalTokens || (model.input + model.output);
      cost += model.cost?.total ?? 0;
    }
  }
  return seen ? { tokens, cost } : undefined;
}

export function taskTokenTotals(units: readonly Unit[], usage: ConversationUsage | undefined): { tokens: number; cost: number } | undefined {
  if (!usage || !units.length) return undefined;
  let tokens = 0;
  let cost = 0;
  let seen = false;
  for (const unit of units) {
    const part = unitTokenTotals(unit, usage);
    if (!part) continue;
    seen = true;
    tokens += part.tokens;
    cost += part.cost;
  }
  return seen ? { tokens, cost } : undefined;
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return copy.tokens.millions((tokens / 1_000_000).toFixed(1));
  if (tokens >= 1_000) return copy.tokens.thousands((tokens / 1_000).toFixed(1));
  return copy.tokens.plain(tokens);
}

export function formatDuration(ms: number): string {
  const time = copy.duration;
  const safe = Math.max(0, Math.floor(ms / 1000));
  if (safe < 60) return time.seconds(safe);
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  if (m < 60) return s > 0 ? time.minutesSeconds(m, s) : time.minutes(m);
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? time.hoursMinutes(h, rem) : time.hours(h);
}

/** Active worked-for time for a Task's units: uses server worked_ms first, then exact unit.ran (excluding waits/pauses),
 *  and falls back to running span only for legacy running units without `ran`. Never includes paused wall time. */
export function estimateWorkedMs(task: TaskRecord, units: readonly Unit[], now: number): { ms: number; ticking: boolean } {
  const ticking = task.state === "active" && units.some((u) => u.status === "running");
  if (typeof task.worked_ms === "number") return { ms: Math.max(0, task.worked_ms), ticking };
  let total = 0;
  for (const unit of units) {
    if (unit.ran && typeof unit.ran.ms === "number") {
      total += Math.max(0, unit.ran.ms);
      if (unit.status === "running" && typeof unit.ran.since === "number") {
        const sinceMs = unit.ran.since > 1e12 ? unit.ran.since : unit.ran.since * 1000;
        total += Math.max(0, now - sinceMs);
      }
      continue;
    }
    if (unit.status === "running" && unit.created) {
      const startMs = unit.created > 1e12 ? unit.created : unit.created * 1000;
      total += Math.max(0, now - startMs);
    }
  }
  return { ms: total, ticking };
}

/** Artifact entry projected for a Task (card files list, DAG node, checkpoint, and Task page artifacts strip). */
export type TaskArtifactItem = {
  key: string;
  title: string;
  preview: string;
  fullPreview?: string;
  role: "deliverable" | "process";
  kind: "output" | "study" | "file" | "record" | "answer" | "dataset" | "strategy" | "factor";
  /** Underlying exact reference (e.g., art-..., work:.../u1@12#file=0) for accurate presentation. */
  ref?: string;
  stepId?: string;
  stepNumber?: number;
  stepTitle?: string;
  revision: number;
  versionLabel: string;
  dropped?: boolean;
  /** Safe target to open: either a route href or a workspace file path for SideReader. */
  href?: string;
  filePath?: string;
  entryId?: number;
  simulated?: boolean;
};

const ENGINE_ARTIFACT_REF_RE = /^art-[0-9a-f]{24}$/;

/** Derive a concise real format badge from filename/path/title extension instead of hardcoding "MD" for every output. */
function formatBadgeFromName(name: string | undefined, fallback: string): string {
  if (!name) return fallback;
  const match = name.trim().match(/\.([a-zA-Z0-9]{1,5})(?:$|[?#\s)])/);
  if (!match) return fallback;
  const ext = match[1]!.toUpperCase();
  if (ext === "MARKDOWN") return "MD";
  if (ext === "JPEG") return "JPG";
  if (ext === "YAML") return "YML";
  if (ext === "XLSX" || ext === "XLS") return "XLS";
  if (ext === "DOCX") return "DOC";
  if (ext === "PPTX") return "PPT";
  return ext.slice(0, 4);
}

/** Single source of truth for displaying any Task artifact/handoff card across TaskCard, TaskPage, and Preview Modal. */
export function artifactPresentation(item: Pick<TaskArtifactItem, "kind" | "title" | "role" | "ref"> & { filePath?: string }): {
  kindLabel: string;
  badgeCls: "report" | "doc" | "out" | "rec";
  badgeText: string;
  roleTag: string;
} {
  const { kinds, roles, badges } = copy.artifact;
  if (item.kind === "study") {
    return { kindLabel: kinds.report, badgeCls: "report", badgeText: badges.report, roleTag: item.role === "deliverable" ? roles.deliverable : roles.report };
  }
  if (item.kind === "output") {
    const extBadge = formatBadgeFromName(item.filePath || item.title, badges.note);
    return { kindLabel: kinds.artifact, badgeCls: "out", badgeText: extBadge, roleTag: item.role === "deliverable" ? roles.deliverable : roles.process };
  }
  if (item.kind === "answer") {
    return { kindLabel: kinds.answer, badgeCls: "out", badgeText: badges.answer, roleTag: roles.deliverable };
  }
  if (item.kind === "file") {
    const extBadge = formatBadgeFromName(item.filePath || item.title, "DOC");
    return { kindLabel: kinds.document, badgeCls: "doc", badgeText: extBadge === "MD" ? "DOC" : extBadge, roleTag: item.role === "deliverable" ? roles.deliverable : roles.document };
  }
  if (item.kind === "record") {
    const isEngineRef = Boolean(item.ref && ENGINE_ARTIFACT_REF_RE.test(item.ref));
    if (isEngineRef && /draft/i.test(item.title)) {
      return { kindLabel: kinds.studyDraft, badgeCls: "rec", badgeText: badges.draft, roleTag: roles.handoff };
    }
    if (isEngineRef) {
      return { kindLabel: kinds.engineRecord, badgeCls: "rec", badgeText: badges.record, roleTag: roles.handoff };
    }
    return { kindLabel: kinds.stepRecord, badgeCls: "rec", badgeText: badges.note, roleTag: roles.handoff };
  }
  if (item.kind === "dataset") return { kindLabel: kinds.dataset, badgeCls: "rec", badgeText: badges.data, roleTag: roles.process };
  if (item.kind === "strategy") return { kindLabel: kinds.strategy, badgeCls: "rec", badgeText: badges.strategy, roleTag: roles.process };
  return { kindLabel: kinds.factor, badgeCls: "rec", badgeText: badges.factor, roleTag: roles.process };
}

/** When a research output is a pure single-study wrapper (§148) — rather than a separately authored synthesis document
 *  that merely cites/attaches a study — the output and its report are the same deliverable. */
export function singleStudyAttachment<T extends OutputAttachmentLike>(output: {
  title?: string;
  source?: Record<string, unknown>;
  attachments: readonly T[];
}): T | undefined {
  const studies = output.attachments.filter((att) => att.kind === "study");
  if (studies.length !== 1) return undefined;
  const study = studies[0]!;
  if (typeof output.source?.file === "string" && output.source.file.trim()) return undefined;
  if (
    output.source?.mode !== "research" &&
    output.title &&
    study.title &&
    output.title.trim().toLowerCase() !== study.title.trim().toLowerCase()
  ) {
    return undefined;
  }
  return study;
}

/** Build the unified, deduplicated artifact list for a Task (user-facing Deliverables first, then Intermediate/process items). Zero raw IDs.
 *  Boundary (aligned with outputs.ts & execution-chains.md §3):
 *  - Deliverables: accepted root delivery + explicitly output_submitted formal Outputs (+ top-level step Study reports when no higher-level accepted Output supersedes them).
 *  - Process / Intermediate: pure step-to-step contract handoffs (step.delivery.items: work_return files, study drafts, work receipts), supporting step/member Study reports absorbed into an accepted final Output, and non-study attachments. */
export function taskArtifacts(
  task: TaskRecord,
  units: readonly Unit[],
  outputs: readonly TaskOutputLike[],
  conversationId: string,
): TaskArtifactItem[] {
  const items: TaskArtifactItem[] = [];
  const seen = new Set<string>();
  const seenFiles = new Set<string>();
  const keptSteps = task.steps.filter((s) => s.status !== "dropped");
  const stepIndex = new Map(keptSteps.map((s, i) => [s.id, i + 1]));
  const stepMap = new Map(task.steps.map((s) => s.id ? [s.id, s] : ["", s]));
  const unitNames = new Set(units.map((u) => u.name));
  const hasAcceptedArtifact = task.acceptance?.delivery?.kind === "output";
  let rootDeliverableKey: string | undefined;

  // 1. Accepted root delivery comes first as primary Deliverable.
  if (task.acceptance?.delivery) {
    const del = task.acceptance.delivery;
    if (del.kind === "output") {
      const matched = outputs.find((o) => o.id === del.output);
      const key = `output:${del.output}:${del.publication}`;
      seen.add(key);
      seen.add(`output:${del.output}`);
      if (matched && typeof matched.source.file === "string" && matched.source.file.trim()) {
        seenFiles.add(matched.source.file);
      }
      const srcUnit = matched && typeof matched.source.unit === "string" ? units.find((u) => u.name === matched.source.unit) : undefined;
      const srcStepId = matched && typeof matched.source.step === "string" ? matched.source.step : srcUnit?.step;
      const step = srcStepId ? stepMap.get(srcStepId) : undefined;
      const leadingStudy = matched ? singleStudyAttachment(matched) : undefined;
      const rev = task.acceptance.revision ?? task.revision;
      if (leadingStudy && matched) {
        seen.add(`study:${leadingStudy.id}`);
        rootDeliverableKey = `study:${leadingStudy.id}`;
        items.push({
          key: rootDeliverableKey,
          title: leadingStudy.title || matched.title || task.goal,
          preview: formatReadablePreview(task.acceptance.conclusion ?? leadingStudy.line ?? matched.text, 140),
          role: "deliverable",
          kind: "study",
          ...(srcStepId ? { stepId: srcStepId } : {}),
          ...(srcStepId && stepIndex.has(srcStepId) ? { stepNumber: stepIndex.get(srcStepId)! } : {}),
          ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
          revision: rev,
          versionLabel: wave3.task.round(rev),
          href: `/studies/${encodeURIComponent(leadingStudy.id)}`,
          simulated: leadingStudy.simulated || matched.labels.includes("simulated"),
        });
      } else {
        rootDeliverableKey = key;
        items.push({
          key,
          title: matched?.title ?? task.goal,
          preview: formatReadablePreview(task.acceptance.conclusion ?? matched?.text, 140),
          role: "deliverable",
          kind: "output",
          ...(srcStepId ? { stepId: srcStepId } : {}),
          ...(srcStepId && stepIndex.has(srcStepId) ? { stepNumber: stepIndex.get(srcStepId)! } : {}),
          ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
          revision: rev,
          versionLabel: wave3.task.round(rev),
          href: `/artifacts/${encodeURIComponent(del.output)}?publication=${encodeURIComponent(del.publication)}`,
          simulated: matched?.labels.includes("simulated"),
        });
      }
    } else if (del.kind === "answer") {
      const key = `answer:${del.entry}`;
      seen.add(key);
      rootDeliverableKey = key;
      items.push({
        key,
        title: copy.artifact.kinds.answer,
        preview: formatReadablePreview(task.acceptance.conclusion, 140),
        role: "deliverable",
        kind: "answer",
        revision: task.acceptance.revision ?? task.revision,
        versionLabel: wave3.task.round(task.acceptance.revision ?? task.revision),
        href: `/c/${encodeURIComponent(conversationId)}?at=${del.entry}`,
        entryId: del.entry,
      });
    }
  }

  // 2. Outputs produced by this Task's units or plan steps (plus attachments on the accepted root output).
  const acceptedOutputId = task.acceptance?.delivery?.kind === "output" ? task.acceptance.delivery.output : undefined;
  const taskOutputs = outputs.filter((o) => {
    if (acceptedOutputId && o.id === acceptedOutputId) return true;
    const srcPlan = typeof o.source.plan === "string" ? o.source.plan : undefined;
    const srcUnit = typeof o.source.unit === "string" ? o.source.unit : undefined;
    return srcPlan === task.id || (srcUnit !== undefined && unitNames.has(srcUnit));
  });

  // 2a. Register primary Outputs produced by this Task's units or plan steps BEFORE attachments
  //     so step-level Studies retain their exact stepId / stepNumber provenance.
  for (const output of taskOutputs) {
    const srcUnit = typeof output.source.unit === "string" ? units.find((u) => u.name === output.source.unit) : undefined;
    const srcStepId = typeof output.source.step === "string" ? output.source.step : srcUnit?.step;
    const step = srcStepId ? stepMap.get(srcStepId) : undefined;
    const rev = step?.delivery?.revision ?? step?.revision ?? task.revision;
    const dropped = step?.status === "dropped";
    const explicitlySubmitted = typeof output.source.submitted === "number";

    // A research output carrying a single study attachment is the same report as its study (§148):
    // merge them into ONE Research report item instead of rendering duplicate same-title cards.
    const leadingStudy = singleStudyAttachment(output);

    if (!seen.has(`output:${output.id}`)) {
      seen.add(`output:${output.id}`);
      if (leadingStudy) {
        if (!seen.has(`study:${leadingStudy.id}`)) {
          seen.add(`study:${leadingStudy.id}`);
          // When a final synthesis Output is already accepted at the Task root, intermediate step Study reports
          // step down into Intermediate files (still 1-click links to /studies/:id) rather than competing with it.
          const role = !dropped && !hasAcceptedArtifact ? "deliverable" : "process";
          items.push({
            key: `study:${leadingStudy.id}`,
            title: leadingStudy.title || output.title,
            preview: formatReadablePreview(leadingStudy.line || output.text, 140),
            role,
            kind: "study",
            ...(srcStepId ? { stepId: srcStepId } : {}),
            ...(srcStepId && stepIndex.has(srcStepId) ? { stepNumber: stepIndex.get(srcStepId)! } : {}),
            ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
            revision: rev,
            versionLabel: dropped ? copy.artifact.earlierVersion : wave3.task.round(rev),
            dropped,
            href: `/studies/${encodeURIComponent(leadingStudy.id)}`,
            simulated: leadingStudy.simulated || output.labels.includes("simulated"),
          });
        }
      } else {
        const role = !dropped && (!hasAcceptedArtifact || explicitlySubmitted) ? "deliverable" : "process";
        if (role === "deliverable" && typeof output.source.file === "string" && output.source.file.trim()) {
          seenFiles.add(output.source.file);
        }
        items.push({
          key: `output:${output.id}`,
          title: output.title,
          preview: formatReadablePreview(output.text, 140),
          role,
          kind: "output",
          ...(srcStepId ? { stepId: srcStepId } : {}),
          ...(srcStepId && stepIndex.has(srcStepId) ? { stepNumber: stepIndex.get(srcStepId)! } : {}),
          ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
          revision: rev,
          versionLabel: dropped ? copy.artifact.earlierVersion : wave3.task.round(rev),
          dropped,
          href: `/artifacts/${encodeURIComponent(output.id)}`,
          simulated: output.labels.includes("simulated"),
        });
      }
    }
  }

  // 2b. Remaining attachments on those outputs (supporting member studies, files, strategies, factors, datasets).
  for (const output of taskOutputs) {
    const srcUnit = typeof output.source.unit === "string" ? units.find((u) => u.name === output.source.unit) : undefined;
    const srcStepId = typeof output.source.step === "string" ? output.source.step : srcUnit?.step;
    const step = srcStepId ? stepMap.get(srcStepId) : undefined;
    const rev = step?.delivery?.revision ?? step?.revision ?? task.revision;
    const dropped = step?.status === "dropped";
    for (const att of output.attachments) {
      const attKey = `${att.kind}:${att.id}`;
      if (seen.has(attKey)) continue;
      seen.add(attKey);
      const href =
        att.kind === "study" ? `/studies/${encodeURIComponent(att.id)}`
        : att.kind === "strategy" ? `/strategies/${encodeURIComponent(att.id)}`
        : att.kind === "factor" && att.id.startsWith("factor-") ? `/factors/${encodeURIComponent(att.id)}`
        : att.kind === "dataset" ? `/data/${encodeURIComponent(att.id)}`
        : att.kind === "file" ? `/notes?path=${encodeURIComponent(att.id)}`
        : undefined;
      if (att.kind === "file") seenFiles.add(att.id);
      items.push({
        key: `${output.id}/${attKey}`,
        title: att.title,
        preview: att.line ?? "",
        role: att.kind === "study" && !dropped && !hasAcceptedArtifact ? "deliverable" : "process",
        kind: att.kind === "study" ? "study" : att.kind === "file" ? "file" : att.kind === "strategy" ? "strategy" : att.kind === "factor" ? "factor" : att.kind === "dataset" ? "dataset" : "output",
        ...(srcStepId ? { stepId: srcStepId } : {}),
        ...(srcStepId && stepIndex.has(srcStepId) ? { stepNumber: stepIndex.get(srcStepId)! } : {}),
        ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
        revision: rev,
        versionLabel: wave3.task.round(rev),
        dropped,
        ...(href ? { href } : {}),
        ...(att.kind === "file" ? { filePath: att.id } : {}),
        simulated: att.simulated,
      });
    }
  }

  // 3. Adopted step handoffs (step.delivery.items): contract files (#file=N) for downstream steps,
  //    engine internal records (art-..., e.g. frozen study drafts), and work-result receipts.
  //    Per outputs.ts & execution-chains.md §3, plan step deliveries are process handoffs unless explicitly
  //    submitted via output_submit (in which case they already appear above as Outputs).
  for (const step of task.steps) {
    const rev = step.delivery?.revision ?? step.revision;
    const dropped = step.status === "dropped";
    for (const item of step.delivery?.items ?? []) {
      const key = `adopted:${step.id}:${item.id}:${item.ref}`;
      if (seen.has(key)) continue;
      const fileRef = parseWorkFileRef(item.ref);
      const isFile = Boolean(fileRef);
      const resolvedPath = isFile ? item.filePath : undefined;
      if (resolvedPath && seenFiles.has(resolvedPath)) continue;
      seen.add(key);
      if (resolvedPath) seenFiles.add(resolvedPath);
      const label = item.id.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
      const shortPreview = formatReadablePreview(item.summary, 140);
      items.push({
        key,
        title: label,
        preview: shortPreview,
        fullPreview: item.summary,
        role: "process",
        kind: isFile ? "file" : "record",
        ref: item.ref,
        stepId: step.id,
        ...(stepIndex.has(step.id) ? { stepNumber: stepIndex.get(step.id)! } : {}),
        stepTitle: localizePlanStepTitle(step),
        revision: item.stepRevision ?? rev,
        versionLabel: item.deliveryRevision && item.deliveryRevision > 1 ? wave3.task.round(item.deliveryRevision) : wave3.task.round(item.stepRevision ?? rev),
        dropped,
        ...(resolvedPath ? { filePath: resolvedPath, href: `/notes?path=${encodeURIComponent(resolvedPath)}` } : { href: `/c/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(task.id)}?step=${encodeURIComponent(step.id)}` }),
      });
    }
  }

  // 4. Units with studies that don't yet have an Output card attached.
  for (const unit of units) {
    if (!unit.studyId || unit.studyKind === "learning") continue;
    const key = `study:${unit.studyId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const step = unit.step ? stepMap.get(unit.step) : undefined;
    const rev = step?.revision ?? task.revision;
    items.push({
      key,
      title: copy.artifact.reportOf(unit.title),
      preview: formatReadablePreview(unit.summary, 140),
      role: unit.status === "done" && !hasAcceptedArtifact ? "deliverable" : "process",
      kind: "study",
      ...(unit.step ? { stepId: unit.step } : {}),
      ...(unit.step && stepIndex.has(unit.step) ? { stepNumber: stepIndex.get(unit.step)! } : {}),
      ...(step ? { stepTitle: localizePlanStepTitle(step) } : {}),
      revision: rev,
      versionLabel: wave3.task.round(rev),
      href: `/studies/${encodeURIComponent(unit.studyId)}`,
    });
  }

  // Sort deliverables first (accepted root delivery always #1), then non-dropped, then by step number.
  return items.sort((a, b) => {
    if (a.role !== b.role) return a.role === "deliverable" ? -1 : 1;
    if (rootDeliverableKey) {
      if (a.key === rootDeliverableKey) return -1;
      if (b.key === rootDeliverableKey) return 1;
    }
    if ((a.dropped ? 1 : 0) !== (b.dropped ? 1 : 0)) return a.dropped ? 1 : -1;
    return (a.stepNumber ?? 999) - (b.stepNumber ?? 999);
  });
}

/** Stepper + checkpoint order: exact topological layer order matching the DAG graph (§231.4). */
export function orderedSteps(steps: readonly TaskStep[]): TaskStep[] {
  return layers(steps).flat();
}

/** Custom event so clicking Reply on a TaskCard populates the main Conversation composer's reference chip. */
export const TASK_REPLY_EVENT = "raqs:task-reply";

export type TaskReplyDetail = {
  conversation: string;
  reference: TaskReference;
  taskTitle: string;
  stepTitle?: string;
};

export function emitTaskReply(detail: TaskReplyDetail): void {
  window.dispatchEvent(new CustomEvent<TaskReplyDetail>(TASK_REPLY_EVENT, { detail }));
}

export type ExplicitReplyTarget = {
  stepId: string;
  stepTitle: string;
  path: string[];
  unitName?: string;
  unitTitle?: string;
  questionId?: number;
};

export type ResolvedTaskReply =
  | {
      lane: "question";
      unitName: string;
      questionId: number;
      displayTarget: string;
    }
  | {
      lane: "conversation";
      reference?: TaskReference;
      displayTarget?: string;
    };

/** Single authoritative router for TaskPage's bottom reply composer (CX-RA-22-REPLY).
 *  Display, sending, and send receipt all read this exact resolution — never fall back to browsing
 *  focus (`selectedStep`) or `keptSteps[0]`, and never silently attach an open step `question_id`
 *  that was not explicitly bound on `replyTarget`. */
export function resolveTaskReply(
  taskId: string,
  replyTarget: ExplicitReplyTarget | undefined,
): ResolvedTaskReply {
  if (!replyTarget) {
    return { lane: "conversation" };
  }
  if (replyTarget.unitName && replyTarget.questionId !== undefined && replyTarget.path.length === 0) {
    return {
      lane: "question",
      unitName: replyTarget.unitName,
      questionId: replyTarget.questionId,
      displayTarget: replyTarget.unitTitle ?? replyTarget.stepTitle,
    };
  }
  return {
    lane: "conversation",
    reference: { task: taskId, step: replyTarget.stepId, path: replyTarget.path },
    displayTarget: replyTarget.unitTitle ?? replyTarget.stepTitle,
  };
}

export { humanUnitStatus } from "../ui/sharedText.ts";
