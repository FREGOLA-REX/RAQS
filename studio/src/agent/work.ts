// Work units: the one dispatch primitive. A unit is a background conversation that owns its plan.
//
// A unit is owned by an anchor task of the conversation that started it, so it outlives that conversation's turns
// and stops with it when asked. Every message to a unit goes through a supervisor task: it delivers the message,
// waits within the unit's wall budget, nudges a unit that stopped with required plan steps open, and reports the
// outcome back to the parent as a follow-up input. Request ids make each delivery and report happen once, also
// across restarts. A report for a plan step that has since been revised is discarded instead of delivered.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseWorkFileRef, workFileRef, workResultRef, parseWorkResultRef } from "../shared/work-result.ts";
import type { WorkFile } from "../shared/file-version.ts";
import type { WorkspaceFiles } from "../workspace/files.ts";
import { FileError } from "@earendil-works/pi-durable/env";
import { declaredFiles, storedText } from "./work-files.ts";
import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, type Message, Type, validateToolArguments } from "@earendil-works/pi-ai";
import {
  type Agent,
  type ContextView,
  type Conversation,
  type ConversationHandle,
  type ConversationId,
  configure,
  type DocumentReader,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type Extension,
  type EntryId,
  GenerationTask,
  type Harness,
  hook,
  section,
  type TaskId,
  LiveDoc,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type Tx,
} from "@earendil-works/pi-durable";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { EngineError, type EngineClient, type JsonObject, type JsonValue, type StudyRecord } from "../engine/client.ts";
import { RequestError } from "../shared/errors.ts";
import { modelTrouble, TROUBLE } from "../shared/model-errors.ts";
import { ModelBudgetError } from "../models/budgets.ts";
import { BUILDER, dispatchableTargets, type Handoff, type MountCard, type NodeView, ROOT } from "../agents/organization.ts";
import { capped } from "../agents/roster.ts";
import type { RunningClock } from "../clock.ts";
import type { ModelChoice } from "../models/index.ts";
import { BindingDoc, conversationId, conversationKey, ConversationsDoc, initialRequestRoot, TurnDoc, type Binding, type ExecutionSnapshot } from "./documents.ts";
import type { FactSite, WorkFactsWriter } from "./facts.ts";
import { compactText, fitResult, readText, textReadFields } from "./budget.ts";
import { spillOversizedHandoff } from "./handoff.ts";
import { evidenceOf } from "./compaction.ts";
import { type Source, sourced, TURN_GUARD } from "../shared/speakers.ts";
import type { TurnEnd } from "./guard.ts";
import { logger } from "../log.ts";
import { type DecisionMode, decisionMode, PLAN_ANSWERS, USER_ONLY_CHOICES } from "../shared/decisions.ts";
import { movedForLimit } from "../models/fallback.ts";
import { recordResult } from "./keyfacts.ts";
import { acceptanceBasis, adoptedItems, approvePlanQuestion, bindInputs, boundOriginals, cancelledPrerequisite, cancelStepInPlan, changePlanState, delegationPlan, deliver, dependencyInputs, doerOf, holdPlanIssue, type Delivery, type InputBinding, type InputRef, type ItemAdoption, isOpenConversationQuestion, issueBlockingResume, issueHolding, type MandatoryReviewActor, normalizeUnitHandle, openPlans, outstandingIn, type Plan, type PlanAction, PlanDoc, planIssue, type PlanIssue, planMandatoryReviewBlocked, planNeedsApproval, planOf, type Plans, plain, recordMandatoryReviewDecision, recordReviewRead, registerUnitParentReader, RejectedCandidate, renderBinding, renderInputs, renderPlans, requireInputs, requireMandatoryReview, requirePlanAdmission, resolveSatisfiedIssues, selectInputs, type Step, type StepDispatch, stepInputsReady, stepMandatoryReviewBlocked, stepNeedsApproval } from "./plan.ts";
import { parseOutputPublicationRef, type RootDelivery, type TaskReference } from "../shared/task.ts";
import { dedupeMountRefs, resolveWorkMounts } from "./skills.ts";
import {
  addDirectMemoryExposure,
  computeTaintedDerivedArtifacts,
  type ConversationSanitization,
  exposureRefsForRoot,
  exposureRefsForSummary,
  fetchMemorySanitization,
  isExposureRefInvalid,
  isRootMemoryTainted,
  MemoryExposureDoc,
  type MemoryExposureRef,
  mergeExposureRefs,
  pinnedSpecialistScopes,
  pinScopesToProject,
  redactMemoryText,
  resolveOriginSanitizations,
  scopesOf,
  workMemoryRefs,
} from "./memory.ts";

const artifactRef = (ref: string): boolean => /^art-[0-9a-f]{24}$/.test(ref);
const engineOriginalPattern = String.raw`(art-[0-9a-f]{24}|data-[0-9a-f]{20})(?::([^\s\[\]\x60<>()，。；、]{1,270})(?:\[(\d{1,10}):(\d{1,10})\])?)?`;
const exactEngineOriginal = new RegExp(`^${engineOriginalPattern}$`);
const citedEngineOriginal = new RegExp(String.raw`\b${engineOriginalPattern}(?![0-9a-z:\[-])`, "g");

/** A locator grants only its selected field and, for row pages, only its recorded interval. */
export function engineOriginal(ref: string): { artifact: string; section?: string; rows?: { offset: number; limit: number } } | undefined {
  if (ref.length > 300) return undefined;
  const match = exactEngineOriginal.exec(ref);
  if (!match) return undefined;
  const [, artifact, section, start, end] = match;
  const rows = start === undefined ? undefined : { offset: Number(start), limit: Number(end) - Number(start) };
  if (rows && (rows.limit < 1 || rows.limit > 100)) return undefined;
  return { artifact: artifact!, ...(section ? { section } : {}), ...(rows ? { rows } : {}) };
}

function citedEngineOriginals(text: string, messages: readonly Message[]): string[] {
  const citations = new Set(text.match(citedEngineOriginal) ?? []);
  const evidence = messages.flatMap(message => {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "artifact_read") return [];
    const ref = (message.details as { original_evidence?: unknown } | undefined)?.original_evidence;
    return typeof ref === "string" && engineOriginal(ref) && citations.has(ref) ? [ref] : [];
  });
  return [...new Set(evidence)];
}

export type SkillReadReceipt = { ref: string; part: string; offset: number; sha256: string };

function skillReadReceipt(value: unknown): value is SkillReadReceipt {
  if (!value || typeof value !== "object") return false;
  const { ref, part, offset, sha256 } = value as Partial<SkillReadReceipt>;
  return typeof ref === "string" && /^[^@]+@[0-9a-f]{64}$/.test(ref) && typeof part === "string" && part.length > 0 &&
    typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 && typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256);
}

function readSkillReceipts(messages: readonly Message[]): SkillReadReceipt[] {
  const reads = new Map<string, SkillReadReceipt>();
  for (const message of messages) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "skill_read") continue;
    const read = (message.details as { skill_read?: unknown } | undefined)?.skill_read;
    if (skillReadReceipt(read)) reads.set(JSON.stringify([read.ref, read.part, read.offset]), read);
  }
  return [...reads.values()];
}

const unavailableOriginal = (error: unknown): boolean => error instanceof RequestError || error instanceof FileError ||
  Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");

const log = logger("work");

export const MAX_NUDGES = 2;

/** How any agent that starts units works with them: the Research Assistant and every roster agent that delegates. */
const WORK_RULES = `Working with work units:
- Prefer reading a mounted skill (skill_read) and doing a focused check yourself when no context isolation, parallelism or specialist permission boundary is needed; start a work unit when delegating to a direct report whose role owns the work, isolating heavy reading/sources from your context, running independent parts in parallel, or running an admitted study or team.
- Several units can run at once. Use a plan (plan_make or plan_set) when coordinating several dependent or parallel steps. Each goal the user sets going gets its own plan, and the user's request to pause, resume or cancel one of them goes to plan_control; the other plans go on.
- In a plan, record each step's contract: who does it (assignee: yourself, one of your reports, a general unit, a team of a topology, or a study), named outputs (produces), item-level input dependencies (inputs.deliveries), optional automatic dispatch brief (dispatch), and when you come back to the user (check). Work started on a step follows that contract; to do a step another way, revise the plan first.
- A unit reports back to you as a message when it settles, or the host settles schema-verified named outputs and dispatches ready successors automatically. Do not read a unit's result before it settles, and do not redo its work yourself: continue with independent parts or end your turn and let the reports arrive.
- Use work_send to follow up on a unit's own assignment, and work_stop to stop it. New work, such as another node of a plan, gets its own unit started on that node. For root Tasks, record final root acceptance with plan_deliver ({plan, revision, accept}) binding your visible answer or a readable Output publication.
- The user sees each unit's progress and result on its card, so summarize what matters rather than repeating it.`;
const DEFAULT_TOOL_CALLS = 120;
const DEFAULT_WALL_SECONDS = 3600;
/** Guards against runaway work, not limits of the organization's design (platform design §43): work handed to a named
 * agent goes to a direct report, so the organization bounds it; these catch what would run on past that. */
export const MAX_NESTING = 12;
export const MAX_REQUEST_UNITS = 60;
const MAX_ISSUE_REWORK = 2;
/** The user requests whose started units a conversation keeps counting. */
const COUNTED_REQUESTS = 20;

/** How a work unit is executed (conversation-plans.md): as a roster agent, as a general unit doing its starter's brief
 * with no more than its starter may do, as a study under the engine's research protocol, or as a team of members. */
export type UnitMode = "agent" | "general" | "research" | "team";

function delegationAssignee(mode: UnitMode, agent?: string, topology?: string): import("./plan.ts").Assignee {
  if (mode === "team") return { kind: "team", topology: topology ?? "diverge" };
  if (mode === "research") return { kind: "study" };
  return agent ? { kind: "agent", agent } : { kind: "general" };
}

function historicalDelivery(owner: ConversationId, name: string, unit: UnitRecord, info: UnitInfo): Delivery | undefined {
  const summary = (unit.summary ?? info.answer ?? "").trim();
  const evidence = unit.resultRef
    ? [`work:${conversationKey(owner)}/${name}@${unit.resultRef.entry}`]
    : unit.studyId
      ? [`study:${unit.studyId}`]
      : [];
  if (!summary && !evidence.length) return undefined;
  return { summary: summary || unit.title, evidence, revision: 1, at: unit.created };
}

function delegationStatus(unit: UnitRecord): Step["status"] {
  if (["stopped", "discarded", "failed", "timed_out", "blocked"].includes(unit.status) || unit.takenBack) return "blocked";
  if (unit.status === "done") return "delivered";
  if (["running", "waiting_input", "paused"].includes(unit.status)) return "running";
  return "pending";
}

async function linkDelegation(tx: Tx, owner: ConversationId, name: string, unit: UnitRecord, info: UnitInfo, status: Step["status"]): Promise<void> {
  const doc = await tx.doc(PlanDoc, owner);
  let plan = unit.plan ? doc.plans[unit.plan] : undefined;
  if (!plan || plan.made?.by !== "delegation" || plan.made.unit !== name) {
    plan = delegationPlan(doc, name, unit.title, delegationAssignee(unit.mode, unit.agent?.id, info.start?.request.topology), status, info.started ?? info.root);
    if (status === "delivered" && plan.steps[0] && !plan.steps[0].delivery) plan.steps[0].delivery = historicalDelivery(owner, name, unit, info);
    unit.plan = plan.id;
    unit.step = "delegate";
    unit.stepRevision = 1;
    unit.attempt = attemptOf(owner, plan, plan.steps[0]!, undefined, unit.replaces);
  } else {
    const step = plan.steps.find(item => item.id === "delegate") ?? plan.steps[0];
    if (!step) return;
    step.status = status;
    step.revision ||= 1;
    if (status === "delivered" && !step.delivery) step.delivery = historicalDelivery(owner, name, unit, info);
  }
  if (["stopped", "discarded", "failed", "timed_out"].includes(unit.status) || unit.takenBack) plan.state = "cancelled";
}

/** Optional legacy reader used after the Plan link is repaired to recover a readable root delivery. */
export type LegacyRootDeliveryResult = RootDelivery | { delivery: RootDelivery; at?: number; conclusion?: string };
export type LegacyRootDelivery = (owner: ConversationId, unit: string | null, record: UnitRecord | undefined, plan: Plan, context: Context) => Promise<LegacyRootDeliveryResult | undefined>;

function historicalPlanEnd(plan: Plan, serving: readonly Pick<UnitRecord, "created" | "ran">[]): number {
  const stepTimes = plan.steps.flatMap(step => step.delivery?.at ? [step.delivery.at] : []);
  const unitTimes = serving.map(unit => unit.created + (unit.ran?.ms ?? 0)).filter(at => Number.isFinite(at) && at > 0);
  return Math.max(...stepTimes, ...unitTimes, 0);
}

function unpackLegacyDelivery(found: LegacyRootDeliveryResult): { delivery: RootDelivery; at?: number; conclusion?: string } {
  return "delivery" in found ? found : { delivery: found };
}

/** V3 needs both documents to link pre-existing root Works. It runs before the Harness resumes any of them. */
export async function migrateDelegations(harness: Harness, context: Context, legacyDelivery?: LegacyRootDelivery): Promise<void> {
  const roots = await harness.snapshot(ConversationsDoc, context);
  for (const key of Object.keys(roots?.items ?? {})) {
    const owner = conversationId(key);
    if (!owner) continue;
    const [saved, existingPlans] = await Promise.all([
      harness.snapshot(WorkDoc, owner, context),
      harness.snapshot(PlanDoc, owner, context),
    ]);
    const savedUnits = Object.values(saved?.units ?? {});
    const needsUnitLink = savedUnits.some(unit => !unit.plan && !unit.step && !unit.silent && !unit.member && !unit.agent?.helper);
    const plansList = Object.values(existingPlans?.plans ?? {});
    const needsTimestampRepair = plansList.some(plan => {
      const legacy = plan.acceptances?.length === 1 && plan.acceptances[0]!.request.startsWith("legacy:") ? plan.acceptances[0] : undefined;
      if (!legacy) return false;
      const hist = historicalPlanEnd(plan, savedUnits.filter(u => u.plan === plan.id && !u.silent && !u.member && !u.takenBack));
      return hist > 0 && legacy.at > hist + 300_000;
    });
    const hasCompletedUnacceptedPlan = plansList.some(plan => {
      if (!plan.legacyAcceptancePending || plan.state !== "active" || plan.acceptances?.length) return false;
      const kept = plan.steps.filter(s => s.status !== "dropped");
      return kept.length > 0 && kept.every(s => s.status === "delivered" || s.status === "partial");
    });
    if (!needsUnitLink && !needsTimestampRepair && !hasCompletedUnacceptedPlan) continue;

    if (needsUnitLink) {
      await harness.commit(async tx => {
        const work = await tx.doc(WorkDoc, owner);
        for (const [name, unit] of Object.entries(work.units)) {
          if (unit.plan || unit.step || unit.silent || unit.member || unit.agent?.helper) continue;
          const child = conversationId(unit.conversation);
          if (!child || !await tx.conversation(child)) continue;
          const binding = await tx.doc(BindingDoc, child);
          if (binding.trial || binding.studyKind === "learning") continue;
          const info = await tx.doc(UnitInfoDoc, child);
          await linkDelegation(tx, owner, name, unit, info, delegationStatus(unit));
          if (unit.status === "done" && unit.plan) {
            const plan = (await tx.doc(PlanDoc, owner)).plans[unit.plan]!;
            plan.legacyAcceptancePending = true;
          }
        }
      }, context);
    }

    if (needsTimestampRepair || needsUnitLink) {
      await harness.commit(async tx => {
        const [planDoc, workDoc] = await Promise.all([tx.doc(PlanDoc, owner), tx.doc(WorkDoc, owner)]);
        const unitsNow = Object.values(workDoc.units);
        for (const plan of Object.values(planDoc.plans)) {
          const legacy = plan.acceptances?.length === 1 && plan.acceptances[0]!.request.startsWith("legacy:") ? plan.acceptances[0] : undefined;
          if (!legacy) continue;
          const hist = historicalPlanEnd(plan, unitsNow.filter(u => u.plan === plan.id && !u.silent && !u.member && !u.takenBack));
          if (hist > 0 && legacy.at > hist + 300_000) legacy.at = hist;
        }
      }, context);
    }

    if (!legacyDelivery) continue;
    const idle = await harness.commit(async tx => {
      const tasks = await tx.scanTasks({ conversationId: owner, background: true, order: "descending" }, 200);
      return tasks.items.every((task) => task.state.status === "terminal");
    }, context);
    if (!idle) continue;

    const latestPlans = await harness.snapshot(PlanDoc, owner, context);
    const latestWork = await harness.snapshot(WorkDoc, owner, context);
    for (const plan of Object.values(latestPlans?.plans ?? {})) {
      if (!plan.legacyAcceptancePending || plan.state !== "active" || plan.acceptances?.length || plan.made?.by !== "delegation") continue;
      const name = plan.made.unit;
      const unit = latestWork?.units[name];
      if (!unit || unit.plan !== plan.id || unit.step !== "delegate" || unit.status !== "done") continue;
      const found = await legacyDelivery(owner, name, unit, plan, context).catch(() => undefined);
      if (!found) continue;
      const { delivery, at, conclusion } = unpackLegacyDelivery(found);
      const hist = historicalPlanEnd(plan, [unit]);
      await harness.commit(async tx => {
        const current = (await tx.doc(PlanDoc, owner)).plans[plan.id];
        if (!current?.legacyAcceptancePending || current.acceptances?.length || current.state !== "active" || current.revision !== plan.revision || !isDeepStrictEqual(acceptanceBasis(current), acceptanceBasis(plan))) return;
        delete current.legacyAcceptancePending;
        current.acceptances = [{
          id: `accept-${createHash("sha256").update(JSON.stringify([String(owner), current.id, "legacy", name])).digest("hex").slice(0, 24)}`,
          request: `legacy:${name}`,
          revision: current.revision,
          conclusion: current.steps[0]?.delivery?.summary ?? conclusion ?? unit.summary ?? unit.title,
          limitations: [],
          basis: acceptanceBasis(current),
          delivery,
          at: (at && at > 0 ? at : undefined) ?? (hist > 0 ? hist : unit.created),
        }];
      }, context);
    }

    // Also recover root acceptance for pre-§231 completed multi-step plans in settled conversations.
    for (const plan of Object.values(latestPlans?.plans ?? {})) {
      if (!plan.legacyAcceptancePending || plan.state !== "active" || plan.acceptances?.length || plan.made?.by === "delegation") continue;
      const kept = plan.steps.filter(s => s.status !== "dropped");
      if (!kept.length || !kept.every(s => s.status === "delivered" || s.status === "partial")) continue;
      const serving = Object.values(latestWork?.units ?? {})
        .filter(u => u.plan === plan.id && !u.silent && !u.member && !u.takenBack)
        .sort((a, b) => (a.created + (a.ran?.ms ?? 0)) - (b.created + (b.ran?.ms ?? 0)));
      const lastUnit = serving.at(-1);
      const found = await legacyDelivery(owner, null, lastUnit ? plain(lastUnit) : undefined, plan, context).catch(() => undefined);
      if (!found) continue;
      const { delivery, at, conclusion } = unpackLegacyDelivery(found);
      const hist = historicalPlanEnd(plan, serving);
      await harness.commit(async tx => {
        const current = (await tx.doc(PlanDoc, owner)).plans[plan.id];
        if (!current?.legacyAcceptancePending || current.acceptances?.length || current.state !== "active" || current.revision !== plan.revision || !isDeepStrictEqual(acceptanceBasis(current), acceptanceBasis(plan))) return;
        delete current.legacyAcceptancePending;
        current.acceptances = [{
          id: `accept-${createHash("sha256").update(JSON.stringify([String(owner), current.id, "legacy-plan"])).digest("hex").slice(0, 24)}`,
          request: `legacy:plan:${current.id}`,
          revision: current.revision,
          conclusion: conclusion ?? [...kept].reverse().find(s => s.delivery?.summary)?.delivery?.summary ?? current.goal,
          limitations: kept.some(s => s.status === "partial") ? ["Some steps completed with partial scope."] : [],
          basis: acceptanceBasis(current),
          delivery,
          at: (at && at > 0 ? at : undefined) ?? (hist > 0 ? hist : Date.now()),
        }];
      }, context);
    }
  }
}
export type UnitStatus =
  | "running"
  | "waiting_input"
  | "paused"
  | "done"
  | "blocked"
  | "stopped"
  | "timed_out"
  | "failed"
  | "discarded";

export { workResultRef, parseWorkResultRef } from "../shared/work-result.ts";

function requireWorkDispatchScope(binding: { kind: string } | undefined): void {
  if (binding?.kind === "study") throw new RequestError("A frozen study cannot start other work units; coordinate additional work from its user conversation");
}

/** The parent's record of a unit it started. */
export type UnitRecord = {
  title: string;
  mode: UnitMode;
  conversation: string;
  anchor: number;
  status: UnitStatus;
  created: number;
  /** The starting tool call; a rerun of that call finds this unit instead of starting another. */
  origin: string;
  studyId?: string;
  /** The study this one revises: its report is the next version of that one's. */
  revises?: string;
  /** The plan node it serves: the plan, the step, and the step's revision when it started. */
  plan?: string;
  step?: string;
  stepRevision?: number;
  /** Stable identity of the admitted step, exact inputs and explicit replacement. */
  attempt?: string;
  summary?: string;
  /** Exact native answer entry; null denotes a status-only return. The overview is never the answer store. */
  answerRef?: { entry: number } | null;
  reported: number[];
  /** Immutable parent-log publications of the actually handed result, including host-written study reports. */
  publications?: number[];
  resultRef?: { entry: number };
  /** The latest `done` publication of this unit, retained across follow-up `work_send` runs so a settled output stays visible until replaced or taken back. */
  deliveredRef?: { entry: number };
  /** A requested pause or cancel, recorded before the abort so the abort settles as what was asked for. */
  control?: "pause" | "cancel";
  /** The user asked for `control` on the page, not the agent that started the unit: its starter is told without a turn,
   * as a plan the user controls is (C12 on B07b). */
  controlBy?: "user";
  /** The Supervisor of its newest delivery. An older one settling late without an answer does not describe it any more. */
  supervisor?: number;
  /** Its request was taken back: marked before it is stopped, so however its run settles it is discarded and reports
   * nothing (94 on C1 r50: a taken-back unit's report re-entered the conversation after the revert). */
  takenBack?: boolean;
  /** Which enclosing control paused it; absent means an independent pause that enclosing resume must preserve. */
  pausedBy?: "parent" | "plan" | "issue";
  /** The roster agent the unit runs as, or the plugin agent (`helper`, platform design §209) it runs, as its starter. */
  agent?: { id: string; version: string; name: string; helper?: true };
  /** A team member: its team settles its results, so its supervisor does not report each one. */
  member?: boolean;
  /** Background work the platform started (automatic learning): nobody reads a report, so none is sent. */
  silent?: boolean;
  /** A finished unit of the same conversation this one does again (the same question): its result reads as replaced
   * by this one's (§43.9). The agent that starts it says so; the platform does not guess from titles. */
  replaces?: string;
  /** The running time it used (running clock, milliseconds): what earlier stretches added up to, and when the stretch
   * it is in now began, while it runs. What an agent keeps a time budget the user set with. */
  ran?: { ms: number; since?: number };
};

/** A unit's running time so far. */
export const ranMs = (record: Pick<UnitRecord, "ran">, now: number): number => (record.ran?.ms ?? 0) + (record.ran?.since !== undefined ? Math.max(0, now - record.ran.since) : 0);
/** A unit at work again: its running time counts on from now. */
const counting = (record: UnitRecord, now: number) => void (record.ran = { ms: record.ran?.ms ?? 0, since: record.ran?.since ?? now });
/** A unit that stopped working (it answered, paused or was stopped): its running time is fixed. */
const settled = (record: UnitRecord, now: number) => void (record.ran = { ms: ranMs(record, now) });

type WorkUnits = {
  units: Record<string, UnitRecord>;
  next: number;
  /** Monotonic revision incremented inside the same commit whenever unit settlement/cancellation/take-back changes outputs derived from WorkDoc. */
  outputsRevision?: number;
  /** In a user's conversation: how many units its recent requests started, anywhere below it. */
  started?: { root: string; units: number }[];
};

export const WorkDoc = defineDoc<WorkUnits>({
  kind: "raqs.work",
  version: 3,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ units: {}, next: 1 }),
  // Version 1 knew one plan per conversation, which became the first plan (plan.ts): a unit on a step serves it.
  // Versions 1 and 2 kept a kind (study, task, team): a task ran as its agent when it named one, else as a general unit.
  migrate: (value, from): WorkUnits => {
    const old = value as unknown as { units?: Record<string, UnitRecord & { kind?: string }>; next: number };
    const units = Object.entries(old.units ?? {}).map(([name, stored]) => {
      const { kind, ...unit } = stored;
      const mode: UnitMode = unit.mode ?? (kind === "study" ? "research" : kind === "team" ? "team" : unit.agent ? "agent" : "general");
      return [name, { ...unit, mode, ...(from < 2 && unit.step !== undefined && unit.plan === undefined ? { plan: "p1" } : {}) }] as const;
    });
    return { next: old.next, units: Object.fromEntries(units) };
  },
});

/** A question a unit asked the user; answering it resumes the unit. `relayed`: the platform passed up this question of
 * the unit's own unit, which the unit did not relay itself (finding 111); its answer goes back down through the unit.
 * `recommended` and `why`: the option the asker recommends and its reason; `needsUser`: only the user can answer it, so
 * it is never decided for them (§72). `origin`: the asking unit's conversation and question id, kept on relayed copies,
 * so a decision taken where the question waits reaches the one that asked. `decided`: who answered, and why the platform
 * did when it did. */
/** Semantic intent of a user question so the UI renders Clarification, Approval Gate, and Runtime Unblock distinctly. */
export type QuestionKind = "clarify" | "approve" | "unblock";

export type Question = {
  id: number;
  text: string;
  options: string[];
  asked: number;
  answered: boolean;
  kind?: QuestionKind;
  relayed?: string;
  recommended?: string;
  why?: string;
  needsUser?: boolean;
  origin?: string;
  decided?: Decided;
  /** The plan this question puts to the user in Plan mode (§191.6); its options are `PLAN_ANSWERS`. */
  plan?: string;
  planRevision?: number;
  planStep?: string;
  issue?: string;
};

/** How a question was settled: by the user, with their words as sent (§139), or by the platform for the user (§72), by
 * the conversation's setting, after the time it set, or because nobody is there in background work. */
export type Decided = { by: "user"; choice: string; at: number; skipped?: true } | { by: "platform"; choice: string; at: number; because: Because };

/** What an agent is told when the user skips its question (X1): a question that was the agent's to settle goes on its
 * judgment, said in its answer; one only the user can answer stays the user's, and what depends on it waits. */
export function skippedAnswer(question: { text: string; needsUser?: boolean }): string {
  return question.needsUser
    ? `You asked "${question.text}", which only the user can answer, and they skipped it. It stays theirs: leave what depends on it undone, and say so in your answer.`
    : `You asked "${question.text}", and the user skipped it. Go on with your own judgment (your recommendation, if you gave one) and say in your answer what you chose.`;
}
export type Because = "setting" | "waited" | "background";

/** A unit's own frozen identity and budget, and its open question if any. */
export type UnitInfo = {
  /** Durable globally unique identity for cross-DB work_facts projections, preventing numeric unit_conversation/run collisions across Studio DBs. */
  uid?: string;
  name: string;
  parent: string;
  title: string;
  depth: number;
  toolCalls: number;
  maxToolCalls: number;
  wallSeconds: number;
  /** The user request that most recently granted calls; replaying that request cannot grant them again. */
  allowanceRoot?: string;
  identity: JsonObject;
  question?: Question;
  /** The root request it serves: its starter's, kept for the facts of everything it does; a later request that sent it
   * back with more allowance takes it over. */
  root?: string;
  /** Private trial only: charge this initiating request while root retains the frozen source policy. */
  budgetRoot?: string;
  /** Host-only captured child assemblies and allowance for a read-only replay's normal nested Work. */
  replay?: WorkReplay;
  /** The root request it was started for, which never changes: the turn its work belongs to when learning cuts the
   * work at a request (S1 on r76, finding 166: a unit sent back left the original's work). */
  started?: string;
  /** Its final answer, whole, as it handed it back; the starter's record keeps a short copy for lists. */
  answer?: string;
  /** What its starter handed it, as written, and the skills it handed along for this work. */
  brief?: { objective: string; deliverable?: string; returns?: "files"; skills?: { id: string; name: string }[]; inputs?: InputRef[] };
  inputBinding?: InputBinding;
  exception?: { id: string; supervisor: number; summary: string };
  repairItems?: string[];
  /** Exact host start inputs, before its generated unit identity; old units leave this unknown (§96). */
  start?: WorkStartInputs;
  /** The organization version it was held to. */
  organization?: string | null;
  /** The handoff on the line it was started along: what it was to be handed and what it hands back. */
  handoff?: Handoff;
  /** Exact versioned memory refs exposed to the parent when this unit's brief was authored (enables paraphrase-proof sanitization if withdrawn). */
  delegationMemoryRefs?: MemoryExposureRef[];
  /** Immutable spillover payload descriptor when the unit dispatch brief exceeded 4,096 Unicode code points (C4BV2-07). */
  handoffPayload?: JsonObject;
  execution?: ExecutionSnapshot;
};

/** A work unit's instructions: its agent's own, that it works for another agent, and what its line asks it to hand back.
 * A replay that gives recorded work to another member assembles it the same way. */
export const WORK_ANSWER_RULES = "The user sees your final answer as this work's result too: write it for them, with exact values and material qualifications. Retain the exact source references and inspected locations required to verify its claims or satisfy its result contract, using readable source labels. Automatically retained records and your plan's evidence support traceability; they do not replace required citations in the final answer. Leave unrelated runtime identifiers and implementation detail out of ordinary prose.";
export function unitInstructions(agent: string | undefined, label: string, handoff?: Handoff | null): string {
  return [
    agent,
    `You are work unit ${label}, started by another agent that reads your final answer. ${WORK_ANSWER_RULES}`,
    handoff?.returns ? `What your final answer hands back, as the organization asks of this line: ${handoff.returns}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const UnitInfoDoc = defineDoc<UnitInfo>({
  kind: "raqs.unit",
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    name: "",
    parent: "",
    title: "",
    depth: 0,
    toolCalls: 0,
    maxToolCalls: DEFAULT_TOOL_CALLS,
    wallSeconds: DEFAULT_WALL_SECONDS,
    identity: {},
  }),
  // Version 1 kept the unit's kind here too; how a unit runs is its starter's record (`mode`), and its binding.
  migrate: (value): UnitInfo => {
    const { kind: _kind, ...info } = value as unknown as UnitInfo & { kind?: string };
    return info;
  },
});

registerUnitParentReader(async (tx, id) => (await tx.doc(UnitInfoDoc, id)).parent || undefined);

/** A decision the platform took for the user on a question of the conversation's work (§72), kept on the user's
 * conversation: its work section tells the assistant, and the unit's card shows it. Never the user's words. */
export type Decision = { at: number; unit: string; title: string; question: string; choice: string; why?: string; because: Because; root?: string };

export const DecisionsDoc = defineDoc<{ items: Decision[] }>({
  kind: "raqs.decisions",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ items: [] }),
});

/** Decisions kept per conversation; the work section shows those of the current request. */
const DECISIONS_KEPT = 50;

/** Work with nobody there to ask: an automatic research round, a scheduled run (§72, §73). */
export const backgroundRoot = (root: string | undefined): boolean => /^(round|schedule):/.test(root ?? "");
/** Work a loop started for itself and settles: an improvement round's, or the learning desk's (§222). */
const settledByItsLoop = (root: string | undefined): boolean => /^(round|learning):/.test(root ?? "");

/** How a question asked at `conversation` is settled: the user's conversation it serves, that conversation's setting,
 * and whether the work is background work. */
export async function decisionSetting(read: DocumentReader, conversation: ConversationId, context: Context) {
  const user = await userConversation(read, conversation, context);
  const entry = (await read.snapshot(ConversationsDoc, context))?.items[conversationKey(user)];
  const root = (await read.snapshot(UnitInfoDoc, conversation, context))?.root;
  const background = backgroundRoot(root);
  // A sandbox replay has no conversation entry of the user's: it keeps the setting the captured work ran under (§213).
  const mode = decisionMode(entry ? entry.decisions : (await read.snapshot(BindingDoc, user, context))?.decisions);
  return {
    user,
    root,
    background,
    mode,
    /** Decided at once: by the user's setting, or because nobody is there. */
    now: background || mode === "auto",
  };
}

/** Count one tool call against the unit budget; user conversations are not budgeted. */
export async function consumeToolCall(api: ToolExecutionApi, context: Context): Promise<void> {
  await api.commit(async (tx) => {
    const info = await tx.doc(UnitInfoDoc, api.conversationId);
    if (!info.name) return;
    if (info.toolCalls >= info.maxToolCalls) {
      throw new Error("Tool-call budget exhausted: answer from the evidence already collected and state what remains unfinished");
    }
    info.toolCalls += 1;
  }, context);
}

/** Old stored children remain contained before execution, without rewriting their historical bindings. */
export async function validateWorkUnitScope(read: DocumentReader, id: ConversationId, context: Context, planned?: (parent: ConversationId, record: UnitRecord, info: UnitInfo) => Promise<void>): Promise<void> {
  const seen = new Set<ConversationId>();
  let current = id;
  while (!seen.has(current)) {
    seen.add(current);
    const info = await read.snapshot(UnitInfoDoc, current, context);
    if (!info?.name) return;
    const parent = conversationId(info.parent);
    if (!parent) return;
    requireWorkDispatchScope(await read.snapshot(BindingDoc, parent, context));
    if (planned) {
      const record = (await read.snapshot(WorkDoc, parent, context))?.units[info.name];
      if (record?.step) await planned(parent, record, info);
    }
    current = parent;
  }
  throw new RequestError("The work ownership ancestry is cyclic; no workspace authority was inferred");
}

/** What starting a unit asks for, from the agent's tool or the product. */
export type StartRequest = {
  title: string;
  /** A study under the engine's research protocol (with study_request), or a team (team.ts); otherwise the unit runs as
   * the agent it names, or as a general unit when it names none. */
  mode?: "research" | "team";
  /** A team's topology, checked against the plan step it serves. */
  topology?: string;
  /** The host Team factory binds whether its members may run Studies. */
  teamResearch?: boolean;
  objective: string;
  context?: "fresh" | "forked";
  deliverable?: string;
  /** The deliverable is files the unit returns with work_return; settling without them is not done (§203.1). */
  returns?: "files";
  study_request?: JsonObject;
  /** The plan node it serves; the plan may be left out when the conversation has one open plan. */
  plan?: string;
  step?: string;
  budget?: { tool_calls?: number; wall_seconds?: number };
  /** An agent from the roster (id or name) to do the work with its own instructions, scope and model. */
  agent?: string;
  /** Skills the starter can read, handed along for this work only (platform design §34). */
  skills?: string[];
  /** A member of a research team: it reads the team board and does not ask the user. */
  member?: boolean;
  /** Started by the platform in the background, never by an agent's tool: it reports to no conversation. */
  silent?: boolean;
  /** A finished unit of the same conversation this work does again. */
  replaces?: string;
};

/** One exact agent version a unit runs as. */
export type AgentRef = {
  id: string;
  version: string;
  name: string;
  capabilities: string[];
  /** The exact version's instructions, its Playbook among them, frozen into every conversation that runs it. */
  instructions: string;
  /** The exact Playbook its instructions came from; none for an agent without one. */
  playbook: { id: string; version: string } | null;
  model?: { provider: string; modelId: string; thinking: string };
  /** Set for an installed package's helper (platform design §209): it runs as the node that hands it work, with the
   * capabilities above already within that node's. */
  helper?: true;
};

/** The actual normal start's immutable inputs; replay never resolves these against today's organization. */
export type WorkStartInputs = {
  request: StartRequest;
  instructions?: string;
  agent?: AgentRef;
  limits?: string[];
  above: NodeView;
  view: NodeView;
};

/** Host-only source assembly for an ordinary unit in a private read-only Planner trial. */
export type WorkReplay = { unit: string; root: string; start: WorkStartInputs; execution: ExecutionSnapshot; children?: WorkReplay[]; allowance?: { key: string; study?: string } };

/** Only a unique captured actor configuration may be used; titles do not establish correspondence. */
export function capturedWorkChild(parent: WorkReplay, args: Pick<StartRequest, "agent" | "mode">): WorkReplay | undefined {
  if (args.mode) return undefined;
  const matches = (parent.children ?? []).filter(child => (child.start.agent?.id ?? undefined) === args.agent);
  const configuration = (child: WorkReplay) => JSON.stringify([child.start.instructions, child.start.agent, child.start.limits, child.start.above, child.start.view, child.execution.model, child.execution.thinking, child.execution.extensions, child.execution.binding, child.execution.cwd]);
  if (!matches.length || new Set(matches.map(configuration)).size !== 1) return undefined;
  return { ...structuredClone(matches[0]!), ...(parent.allowance ? { allowance: { ...parent.allowance } } : {}) };
}

export type UnitSetup = {
  mode: UnitMode;
  studyKind: "research" | "learning";
  /** Depth of the new unit; the engine's organization policy bounds further delegation. */
  depth: number;
  agent?: AgentRef;
  /** For a general work unit started by a roster agent: that agent's capabilities, which the unit never exceeds. */
  limits?: readonly string[];
  member?: boolean;
};

type DecisionRecorder = (tx: Tx, mode: DecisionMode) => Promise<boolean>;

export type WorkDependencies = {
  engine: EngineClient;
  commitDecisionMode<T>(id: string, apply: (record: DecisionRecorder) => Promise<T>, context: Context): Promise<T>;
  /** The workspace whose stored versions a unit's work_return names; its Supervisor settles them (§203.1). */
  files?: WorkspaceFiles;
  memoryEnabled?(root?: string): boolean;
  /** Live memory-withdrawal sanitization projection for fail-closed handoff artifact reads (C4BV4-01). */
  loadSanitization?(
    conversation: ConversationId,
    root: string | undefined,
    context: Context,
    extraDelegationRefs?: readonly MemoryExposureRef[],
  ): Promise<ConversationSanitization | undefined>;
  /** Exact original of an Output published in this conversation, for a step the coordinator executes itself. */
  ownPublication?(id: ConversationId, reference: { output: string; publication: string }, context: Context): Promise<string>;
  /** The evidence a team member may follow from its board (team.ts boardRefs): a peer's returned file it was shown. */
  boardRefs?(read: DocumentReader, member: ConversationId, context: Context): Promise<readonly string[]>;
  /** Running time, which a unit's wall-clock allowance counts in: time the Studio was down is not spent. */
  clock: RunningClock;
  forkPoint?(id: ConversationId, context: Context): Promise<EntryId | undefined>;
  /** Extensions a new unit runs with. */
  unitExtensions(setup: UnitSetup): Extension[];
  replayExtensions?(execution: ExecutionSnapshot): Extension[] | undefined;
  replayPolicy?(root: string): boolean;
  replayStarted?(allowance: { key: string; study?: string }): Promise<void>;
  /** The roster agent a reference names, at its active version; undefined when there is none. */
  resolveAgent(ref: string, context: Context): Promise<AgentRef | undefined>;
  /** Agent-plane identity recorded with every study it admits; the caller's model is added per study. */
  identity: JsonObject;
  /** Where facts about dispatches and returns go. */
  facts: WorkFactsWriter;
  /** A conversation's messages: what a unit's tool results recorded, for the records its work produced. */
  messages?(id: ConversationId, context: Context, at?: EntryId): Promise<readonly Message[]>;
  /** Whether a unit's reminder names the tools it holds (switch unit_tools_line, platform design §61.7), as the
   * unit's request pinned it; on when unset. */
  unitToolsLine?: (root?: string) => boolean;
  /** The model a learning study runs on, whoever starts it: learning's evaluator, the strongest model (§39.3). */
  learningModel?(): ModelChoice;
  /** The model the runtime control sets apart for general units (node general_unit, §61.7); unset, their starter's. */
  generalModel?(): ModelChoice | undefined;
  /** The Playbook in force of the node that starts a team, which its lead runs with (platform design §43). */
  starterPlaybook?(node: string): Promise<StarterPlaybook | undefined>;
  /** The platform's record of a team unit's stages, members and selection, which its starter reads beside the lead's
   * own account (platform design §50). */
  teamRecord?(reader: { snapshot: ToolExecutionApi["snapshot"] }, conversation: ConversationId, context: Context): Promise<string | undefined>;
  /** Original team deadlines, read from their existing owner and inherited by nested members. No second clock. */
  teamDeadline?(reader: DocumentReader, conversation: ConversationId, context: Context): Promise<number | undefined>;
  /** A team unit resumed: its lead's work the pause ended is started again (team.ts `resumed`, finding 151). */
  teamMemberSettled?(tx: Tx, lead: ConversationId): Promise<void>;
  teamResumed?(scope: NestedScope, lead: ConversationId, context: Context): Promise<void>;
  /** Called after a durable WorkDoc commit changes a user conversation's derived outputs (so OutputKeeper projects without waiting for an owner turn). */
  onOutputsChanged?(conversation: ConversationId): void;
  plannedTeam?(plan: Plan, step: Step, dispatch: StepDispatch, origin: string): Promise<{ request: StartRequest; init: UnitInit }>;
  /** The turn-end reading of a unit's final answer against what it was asked (guard.ts), under switch turn_end_reading
   * as the unit's request pinned it; undefined when nothing was read (off, or shadow, which records it only). */
  readOriginalAnswer(conversation: string, entry: number, context: Context): Promise<string>;
  endReading?(
    answer: string,
    asked: string,
    root: string | undefined,
    view: ContextView,
    signal?: AbortSignal,
    site?: FactSite,
    delegationMemoryRefs?: readonly MemoryExposureRef[],
  ): Promise<TurnEnd | undefined>;
};

export type StarterPlaybook = { id: string; version: string; name: string; text: string; agentVersion?: string };

/** A team lead coordinates for the agent that started the team, so it works by that agent's Playbook. */
const leadPlaybook = (playbook: StarterPlaybook): string =>
  `[The Playbook of ${playbook.name}, who started this team and for whom you lead it: its standing instructions, including how it organizes teams. Follow what applies to leading the team.]\n${playbook.text}`;

const Anchor = defineTask<null, { phase: "done" }, null>({
  name: "raqs.work-anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type SupervisorInput = {
  unit: string;
  conversation: string;
  message: string;
  steer: boolean;
  from?: Source;
  linkDelegation?: boolean;
  delegationMemoryRefs?: MemoryExposureRef[];
};
/** Files the delivery settles, or why the ones it named could not be (§203.1). */
type Returned = { files?: WorkFile[]; files_error?: string; items?: { id: string; index: number }[]; engine_originals?: string[]; skill_reads?: SkillReadReceipt[] };
type SupervisorState =
  | { phase: "deliver"; nudges: number; deadline?: number; stalled?: string; resumed?: string }
  | ({ phase: "decide"; status: UnitStatus; summary: string; answer?: number; requested?: "pause" | "cancel" } & Returned)
  | ({ phase: "post"; status: UnitStatus; summary: string; answer?: number; result_entry?: number; title: string; study: string | null; revises?: string; member?: boolean; silent?: boolean; handoff?: true; byUser?: true } & Returned);

/** What a unit stopped on request says, to its starter and on its card. */
const REQUESTED_STOP = {
  pause: "Paused on request; resuming continues it from where it stopped.",
  cancel: "Cancelled on request.",
} as const;

const terminal = (status: "completed" | "aborted") =>
  ({ status: "terminal", outcome: status === "completed" ? { status, result: null } : { status } }) as const;

export function workExtension(deps: WorkDependencies) {
  const { engine, facts, clock } = deps;

  async function settlePlanAnswer(tx: Tx, owner: ConversationId, user: ConversationId, question: Question, text: string, skip: boolean, record: DecisionRecorder): Promise<void> {
    const approved = await approvePlanQuestion(tx, owner, user, question, text, skip, async mode => {
      await record(tx, mode);
    });
    if (approved) await wakePlan(tx, owner, approved);
  }

  async function dispatchLimits(binding: Binding | undefined, node: string, research: boolean, context: Context, internalLearning = false): Promise<readonly string[] | undefined> {
    requireWorkDispatchScope(binding);
    const current = node === ROOT ? undefined : await deps.resolveAgent(node, context);
    if (node !== ROOT && !current) throw new RequestError("The agent you run as is no longer on the roster");
    const limits = current && binding?.limits
      ? current.capabilities.filter(capability => binding.limits!.includes(capability))
      : current?.capabilities ?? binding?.limits;
    if (limits && !internalLearning) {
      if (!limits.includes("delegate")) throw new RequestError("The current organization does not authorize this agent to delegate work");
      if (research && !limits.includes("research")) throw new RequestError("The current organization does not authorize this agent to start a Study");
    }
    return limits;
  }

  async function requireOfferedActor(above: NodeView, agent: NonNullable<UnitRecord["agent"]>, replay: boolean) {
    if (dispatchableTargets(above).some((target) => target.id === agent.id)) return;
    if (replay) throw new RequestError("The captured caller did not authorize this member");
    const gated = above.gated?.find((target) => target.id === agent.id);
    if (gated) {
      throw new RequestError(`${agent.name} cannot be dispatched directly because ${gated.via_name} (${gated.via}) gates its reports; assign ${gated.via} instead`);
    }
    const out = (await engine.organizationNode(agent.id).catch(() => undefined))?.in_structure === false;
    throw new RequestError(out
      ? `${agent.name} is out of the organization's structure: it stays on the roster, but no one hands it work. Start a general work unit, or ask the user to bring it back on the Agents page`
      : `${agent.name} does not report to you in the user's organization; find your direct reports with agents_find, or ask the user to move it under you on the Agents page`);
  }

  async function admitContinuation(read: DocumentReader, owner: ConversationId, record: UnitRecord, info: UnitInfo | undefined, context: Context, checkOrganization = true) {
    if (!record.step) {
      if (checkOrganization && !info?.replay && record.agent && !record.member) {
        const binding = await read.snapshot(BindingDoc, owner, context);
        await requireOfferedActor(await engine.organizationNode(binding?.node ?? ROOT), record.agent, false);
      }
      return undefined;
    }
    const setting = await decisionSetting(read, owner, context);
    const plan = (await read.snapshot(PlanDoc, owner, context))?.plans[record.plan ?? ""];
    requireAssignmentAdmission(owner, plan, record, info, info?.replay?.execution.decisions ?? setting.mode);
    await assertPlanAncestors(read, owner, context);
    if (checkOrganization && !info?.replay) {
      const binding = await read.snapshot(BindingDoc, owner, context);
      const node = binding?.node ?? ROOT;
      await dispatchLimits(binding, node, record.mode === "research" || (record.mode === "team" && info?.start?.request.teamResearch === true), context);
      if (record.agent) await requireOfferedActor(await engine.organizationNode(node), record.agent, false);
    }
    return setting;
  }

  async function confirmContinuation(tx: Tx, owner: ConversationId, record: UnitRecord, info: UnitInfo, setting: Awaited<ReturnType<typeof admitContinuation>>) {
    if (!setting) return;
    const plan = (await tx.doc(PlanDoc, owner)).plans[record.plan ?? ""];
    const user = (await tx.doc(ConversationsDoc)).items[conversationKey(setting.user)];
    requireAssignmentAdmission(owner, plan, record, info, info.replay?.execution.decisions ?? (user ? decisionMode(user.decisions) : setting.mode));
    await assertPlanAncestorsIn(tx, owner);
  }

  /** Capture active versioned memory provenance from the delegating parent conversation so paraphrased Work briefs (`asked`, `view`, `answer`) stay tied to their source memories across withdrawals. */
  async function captureDelegationMemoryRefs(
    read: DocumentReader,
    parentId: ConversationId,
    parentRoot: string | undefined,
    context: Context,
  ): Promise<MemoryExposureRef[]> {
    const [parentExposure, parentUnitInfo, parentBinding] = await Promise.all([
      read.snapshot(MemoryExposureDoc, parentId, context),
      read.snapshot(UnitInfoDoc, parentId, context),
      read.snapshot(BindingDoc, parentId, context),
    ]);
    let inheritedAndCurrent: MemoryExposureRef[] = parentUnitInfo?.delegationMemoryRefs ? [...parentUnitInfo.delegationMemoryRefs] : [];
    let historical: MemoryExposureRef[] = [];
    if (parentExposure) {
      if (parentRoot) {
        // W3-RQ8-P1-04 / W3-RQ9-P1-02: Preserve ALL refs (both direct AND listed) exposed during the current
        // in-flight root `parentRoot` even if withdrawn mid-turn before `work_start` ran.
        inheritedAndCurrent = mergeExposureRefs(inheritedAndCurrent, [
          ...exposureRefsForRoot(parentExposure, parentRoot, "direct"),
          ...exposureRefsForRoot(parentExposure, parentRoot, "listed"),
        ]);
      }
      const allRoots = new Set([
        ...Object.keys(parentExposure.byRoot),
        ...Object.keys(parentExposure.refsByRoot ?? {}),
        ...Object.keys(parentExposure.listedByRoot),
        ...Object.keys(parentExposure.listedRefsByRoot ?? {}),
      ]);
      for (const root of allRoots) {
        if (parentRoot && root === parentRoot) continue;
        historical = mergeExposureRefs(historical, [
          ...exposureRefsForRoot(parentExposure, root, "direct"),
          ...exposureRefsForRoot(parentExposure, root, "listed"),
        ]);
      }
      const allDigests = new Set([...Object.keys(parentExposure.summaryTaint), ...Object.keys(parentExposure.summaryRefs ?? {})]);
      for (const digest of allDigests) {
        historical = mergeExposureRefs(historical, exposureRefsForSummary(parentExposure, digest) ?? []);
      }
    }
    if (!inheritedAndCurrent.length && !historical.length) return [];
    const parentScopes = scopesOf(parentBinding);
    let keptHistorical = historical;
    if (historical.length) {
      // Note: Turn-2's recall() already writes every still-valid Turn-1 ref that Turn-2's prompt saw into
      // `refsByRoot[parentRoot]`, which is preserved unconditionally in `inheritedAndCurrent` above even if
      // withdrawn mid-Turn-2 (W3-RQ9-P1-02). For earlier roots outside `parentRoot`, keep only still-valid refs
      // (plus fail-closed on originSanitization lookup failure) so already-scrubbed prior withdrawals never
      // falsely taint a clean subsequent turn.
      const sanitization = await fetchMemorySanitization(engine, parentScopes, true, parentExposure);
      const originSanitization = await resolveOriginSanitizations(engine, parentBinding, true, parentExposure, historical);
      if (!sanitization.lookupFailed) {
        const validity = {
          ...sanitization,
          exposure: parentExposure,
          ...(originSanitization.size ? { originSanitization } : {}),
        };
        keptHistorical = historical.filter((ref) => {
          if (ref.originScopes?.length) {
            const os = originSanitization.get(JSON.stringify(ref.originScopes));
            if (os?.lookupFailed) return true;
          }
          return !isExposureRefInvalid(ref, validity);
        });
      }
    }
    const collected = mergeExposureRefs(inheritedAndCurrent, keptHistorical);
    // Stamp parent scopes onto unscoped refs when parent is a specialist so multi-hop delegation preserves provenance.
    return parentBinding?.node
      ? collected.map((ref) => (ref.originScopes?.length ? ref : { ...ref, originScopes: parentScopes }))
      : collected;
  }

  async function studyOf(reader: DocumentReader, unit: ConversationId, context: Context): Promise<StudyRecord | undefined> {
    const binding = await reader.snapshot(BindingDoc, unit, context);
    return binding?.kind === "study" && binding.studyId ? await engine.study(binding.studyId) : undefined;
  }

  const toReport = (status: UnitStatus, summary: string, answer?: number, returned: Returned = {}, requested?: "pause" | "cancel") =>
    ({
      status: "running",
      checkpoint: { phase: "decide", status, summary, ...(answer !== undefined ? { answer } : {}), ...returned, ...(requested ? { requested } : {}) },
    }) as const;

  // Organization dispatch checks apply once per admitted live run. A resumed process starts with no admissions.
  // The Plan fence and the permissions of each actual tool remain current throughout that run.
  const admittedRuns = new Set<number>();

  async function admitRun(read: DocumentReader, owner: ConversationId, record: UnitRecord, info: UnitInfo | undefined, context: Context) {
    const run = record.supervisor;
    await admitContinuation(read, owner, record, info, context, run === undefined || !admittedRuns.has(run));
    if (run !== undefined) admittedRuns.add(run);
  }

  const Supervisor = defineTask<SupervisorInput, SupervisorState, null>({
    name: "raqs.work-supervisor",
    version: 1,
    initial: () => ({ phase: "deliver", nudges: 0 }),
    phases: {
      deliver: async (task, runtime, context) => {
        const unitId = conversationId(task.input.conversation)!;
        const unit = await runtime.conversation(unitId, context);
        if (!unit) {
          await runtime.commit(() => toReport("failed", "The unit conversation no longer exists"), context);
          return;
        }
        if (task.input.linkDelegation) {
          await runtime.commit(async tx => {
            const record = (await tx.doc(WorkDoc, runtime.conversationId)).units[task.input.unit];
            if (record && !record.plan) await linkDelegation(tx, runtime.conversationId, task.input.unit, record, await tx.doc(UnitInfoDoc, unitId), "running");
            return { status: "running", checkpoint: task.state.checkpoint } as const;
          }, context);
        }
        const info = await runtime.snapshot(UnitInfoDoc, unitId, context);
        const existing = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units[task.input.unit];
        if (existing?.control) {
          const requested = existing.control;
          await runtime.commit(() => toReport("stopped", REQUESTED_STOP[requested], undefined, {}, requested), context);
          return;
        }
        if (existing?.step) {
          try {
            await admitRun(runtime, runtime.conversationId, existing, info, context);
          } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            const plan = (await runtime.snapshot(PlanDoc, runtime.conversationId, context))?.plans[existing.plan ?? ""];
            if (plan && plan.state !== "active") {
              const requested = plan.state === "paused" ? "pause" : "cancel";
              await stopUnit(taskWorkScope(runtime), task.input.unit, requested, context, requested === "pause" ? "plan" : undefined);
              await runtime.commit(() => toReport("stopped", REQUESTED_STOP[requested], undefined, {}, requested), context);
              return;
            }
            await unit.abort(context, { background: true });
            await runtime.commit(() => toReport("blocked", error.message), context);
            return;
          }
        }
        const { nudges, stalled } = task.state.checkpoint;
        // The deadline is in running time, so a restart resumes the unit with the time it had left.
        let deadline = task.state.checkpoint.deadline ?? clock.now() + (info?.wallSeconds ?? DEFAULT_WALL_SECONDS) * 1000;
        const teamCap = await deps.teamDeadline?.(runtime, unitId, context);
        if (teamCap !== undefined) deadline = Math.min(deadline, teamCap);
        if (deadline !== task.state.checkpoint.deadline) {
          const fixed = deadline;
          await runtime.commit(() => ({ status: "running", checkpoint: { ...task.state.checkpoint, phase: "deliver", deadline: fixed } }), context);
        }
        // A unit that ends for good ends its study with it, so the study never reads as running with nobody on it. A
        // stop the user or coordinator asked for settles the study as that request instead (stopUnit): a pause keeps
        // it resumable.
        // The files this delivery's work named with work_return after this Supervisor's own input reached it.
        const returned = async (): Promise<Returned> => {
          if (!deps.files) return {};
          let found: Returned = {};
          try {
            await runtime.commit(async (tx) => {
              const declaration = await declaredFiles(tx, unitId, String(task.id), deps.files!);
              if (declaration) found = declaration;
              return undefined;
            }, context);
          } catch (error) {
            found = { files_error: error instanceof Error ? error.message : String(error) };
          }
          return found;
        };
        const ended = async (status: UnitStatus, why: string) => {
          const requested = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units[task.input.unit]?.control;
          const study = await studyOf(runtime, unitId, context);
          // Running out of time is the assignment's budget, not a failure of its research (§222): the study is paused, as one
          // a unit left unfinished is, so more time on the unit can finish, evaluate and save it. Work a loop started for
          // itself (an improvement round, the learning desk) is settled by that loop, which resumes nothing.
          const resumable = status === "timed_out" && !settledByItsLoop(info?.root);
          if (!requested && study && !["completed", "failed", "budget_exhausted", "cancelled"].includes(study.state)) {
            await engine.stop(study.study_id, status === "stopped" ? "cancelled" : resumable ? "paused" : "failed", why);
          }
          // Valid files it already returned stay with the work that ended short of its answer.
          const kept = await returned();
          await runtime.commit(() => toReport(status, requested ? REQUESTED_STOP[requested] : why, undefined, kept, requested), context);
        };
        const timedOut = async () => {
          await unit.abort(context, { background: true });
          await stopNested({ read: runtime, commit: (change, ctx) => runtime.commit(change, ctx) }, unitId, "cancel", context);
          await ended("timed_out", teamCap !== undefined && teamCap <= deadline ? "Stopped after exceeding the team's wall-clock budget" : "Stopped after exceeding the unit's wall-clock budget");
        };
        if (clock.now() >= deadline) {
          await timedOut();
          return;
        }
        // What it holds now, so a belief that its tools are missing meets the facts (finding 88).
        const toolsLine = async () => {
          if (deps.unitToolsLine?.(info?.root) === false) return "";
          const held = getCurrentTools((await runtime.context(unitId, context)).messages).map((tool) => tool.name);
          // With tiered tools (§63) the rest are named in its catalog: loaded with find, never missing.
          return ` Your tools now: ${held.join(", ")}.${held.includes("find") ? " The others named in your catalog are yours too: load one with find, by its name." : ""}`;
        };
        const resumed = task.state.checkpoint.resumed;
        const content =
          nudges === 0
            ? sourced(task.input.message, task.input.from ?? "parent")
            : resumed
              ? sourced(`Continue the work you were given from where it stopped. ${resumed}`, "platform")
              : stalled
              ? `${TURN_GUARD} this unit ended its turn saying what it would do next, or that it could not go on, without doing it: ${stalled}.] ` +
                "Do it now, and end with the answer the work you were given asks for. If you cannot, say why." +
                (await toolsLine())
              : `${TURN_GUARD} this unit ended its turn while required work is still open.] ` +
              "You stopped while required work is still open. Continue it, deliver plan steps with evidence, " +
              "revise the plan, or mark a step blocked with the reason." +
              ((await runtime.snapshot(BindingDoc, unitId, context))?.kind === "study" ? " Close a running study with study_finish; preserve a study's existing terminal outcome." : "") +
              waitingNote(await waitsBelow(runtime, unitId, context)) +
              (await toolsLine());
        const submission = await unit.submit(
          {
            type: "input",
            content,
            whenBusy: task.input.steer && nudges === 0 ? "steer" : "followUp",
            requestId: `work:${task.id}:${nudges}`,
          },
          context,
        );
        const outcome = await Promise.race([
          submission.wait(context),
          runtime.sleep(clock.wallAt(deadline), context).then(() => "timeout" as const),
        ]);
        if (outcome === "timeout") {
          await timedOut();
          return;
        }
        if (outcome.status === "unanswered") {
          // Its model's usage ran out and the platform moved it to the fallback model (§78): it goes on there.
          const moved = outcome.reason === "model_error" && nudges < MAX_NUDGES ? await movedForLimit(runtime, unitId, context) : undefined;
          if (moved) {
            const next = nudges + 1;
            const fixed = deadline;
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver", nudges: next, deadline: fixed, resumed: moved } }), context);
            return;
          }
          const why = outcome.reason === "model_error" ? `its model did not answer: ${TROUBLE[modelTrouble(String(outcome.detail ?? ""))].replace(/^The /, "the ")}` : outcome.reason;
          await ended(outcome.reason === "aborted" ? "stopped" : "failed", `The unit's work ended: ${why}`);
          return;
        }
        // A unit that delegated is not done while its own units work: their reports arrive as its next inputs.
        if ((await delegated(runtime, unit, clock.wallAt(deadline), context)) === "timeout") {
          await timedOut();
          return;
        }
        // A stop requested while it waited ends here as that request, never with a nudge into a stopped unit; nor is a unit
        // already stopped or discarded reminded of anything.
        const standing = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units[task.input.unit];
        if (standing?.control || standing?.status === "stopped" || standing?.status === "discarded") {
          await ended("stopped", "The unit's work ended: aborted");
          return;
        }
        const asked = (await runtime.snapshot(UnitInfoDoc, unitId, context))?.question;
        if (asked && !asked.answered) {
          await runtime.commit(() => toReport("waiting_input", questionReport(asked)), context);
          return;
        }
        const open = outstandingIn(await runtime.snapshot(PlanDoc, unitId, context));
        const study = await studyOf(runtime, unitId, context);
        const unfinished = study !== undefined && study.state !== "completed";
        const canFinish = study !== undefined && ["pending", "running", "paused"].includes(study.state);
        const currentInfo = await runtime.snapshot(UnitInfoDoc, unitId, context);
        if (currentInfo?.exception?.supervisor === Number(task.id)) {
          await runtime.commit(() => toReport("blocked", currentInfo.exception!.summary), context);
          return;
        }
        const exhausted = currentInfo !== undefined && currentInfo.toolCalls >= currentInfo.maxToolCalls;
        // Its own units that wait for the user or are paused: its work waits on them, and their questions reach the
        // user only through it (finding 111). It is told first, and may answer a question itself.
        const below = await waitsBelow(runtime, unitId, context);
        // A failed or exhausted study keeps its outcome. Inspecting it cannot finish it again.
        if ((open.length > 0 || canFinish || below.length > 0) && !exhausted && nudges < MAX_NUDGES) {
          const next = nudges + 1;
          const fixed = deadline;
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver", nudges: next, deadline: fixed } }), context);
          return;
        }
        // Told and still not relayed: the platform passes the question up as this unit's own, so the unit reads as
        // waiting for the user, never as done; a paused unit below leaves it blocked on it.
        const relay = below.find((child) => child.question);
        if (relay?.question) {
          const asked = relay.question;
          await runtime.commit(async (tx) => {
            const info = await tx.doc(UnitInfoDoc, unitId);
            // The relayed copy keeps the recommendation and where the question came from, so whoever answers it here, the
            // user or the platform by their setting (§72), answers the same question.
            info.question = {
              id: (info.question?.id ?? 0) + 1,
              text: asked.text,
              options: asked.options,
              asked: clock.now(),
              answered: false,
              relayed: relay.name,
              ...(asked.kind !== undefined ? { kind: asked.kind } : {}),
              ...(asked.recommended !== undefined ? { recommended: asked.recommended } : {}),
              ...(asked.why !== undefined ? { why: asked.why } : {}),
              ...(asked.needsUser ? { needsUser: true } : {}),
              ...(asked.origin ? { origin: asked.origin } : {}),
              ...(asked.plan ? { plan: asked.plan } : {}),
              ...(asked.planRevision !== undefined ? { planRevision: asked.planRevision } : {}),
              ...(asked.planStep ? { planStep: asked.planStep } : {}),
              ...(asked.issue ? { issue: asked.issue } : {}),
            };
            return undefined;
          }, context);
          await runtime.commit(() => toReport("waiting_input", questionReport(asked)), context);
          return;
        }
        if (below.length) {
          await runtime.commit(() => toReport("blocked", `This work waits on ${below.map((child) => `"${child.title}", which is paused`).join(" and ")}; resuming it lets this work finish.`), context);
          return;
        }
        // What is reported is the unit's latest answer, and it is known by that answer's entry: a message sent while the
        // unit ran starts a second supervisor, and both read the same latest answer (S1 r51, finding 121).
        const inspection = await runtime.context(unitId, context);
        const latest = outcome.type === "input" ? latestAnswer(inspection) : undefined;
        const answer = latest?.id ?? (outcome.type === "input" ? Number(outcome.answer) : undefined);
        const text = latest?.text ?? "";
        // A unit's final answer is its result, so one that says what it will do next and ends is reminded as a
        // conversation's turn is (C1 on r49: a reader's first report was "I'm checking the report's methods…", and its
        // starter sent three messages before the synthesis came). A study's own close is study_finish's.
        if (!study && !exhausted && nudges < MAX_NUDGES && deps.endReading) {
          const inspectionAbort = new AbortController();
          const inspectionSignal = context.abortSignal ? AbortSignal.any([context.abortSignal, inspectionAbort.signal]) : inspectionAbort.signal;
          const delegationMemoryRefs = mergeExposureRefs(currentInfo?.delegationMemoryRefs, task.input.delegationMemoryRefs ?? []);
          const verdict = await Promise.race([
            deps.endReading(
              text,
              task.input.message,
              currentInfo?.root,
              inspection,
              inspectionSignal,
              await factSite(runtime, unitId, context),
              delegationMemoryRefs.length ? delegationMemoryRefs : undefined,
            ).catch((): undefined => undefined),
            runtime.sleep(clock.wallAt(deadline), context).then(() => { inspectionAbort.abort(new Error("The work assignment deadline expired")); return "timeout" as const; }),
          ]);
          if (verdict === "timeout" || clock.now() >= deadline) {
            await timedOut();
            return;
          }
          // Observable as a conversation's reading is (94 on C1 r50: a unit's verdict was logged nowhere).
          if (verdict) {
            const logged = { ...verdict };
            delete logged.unbackedQuote;
            if (logged.invalidReference) logged.invalidReference = { ...logged.invalidReference, quote: "[authored claim retained in the native record]" };
            log.info("unit turn end", { unit: task.input.unit, conversation: String(unitId), nudges, ...logged });
          }
          if (verdict?.ended === "stopped_early" || verdict?.unbacked || verdict?.invalidReference) {
            const next = nudges + 1;
            const fixed = deadline;
            const why = (verdict.invalidReference ? `An authored evidence citation names an unknown record: ${verdict.invalidReference.reference}. Check its exact source receipts and correct or qualify the citation without guessing an identifier` : verdict.why).replace(/[.\s]+$/, "").slice(0, 300) || "it ended without the answer";
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver", nudges: next, deadline: fixed, stalled: why } }), context);
            return;
          }
        }
        if (study && unfinished && study.state === "running") {
          await engine.stop(study.study_id, "paused", exhausted ? "The work unit used its tool-call allowance before finishing the study" : "The study agent ended without a finished answer");
        }
        let status: UnitStatus = open.length > 0 || unfinished ? "blocked" : "done";
        const files = await returned();
        // Work handed out to return files is not done on an answer alone (§203.1 step 3).
        if (status === "done" && currentInfo?.brief?.returns === "files" && !files.files?.length) {
          status = "blocked";
          files.files_error ??= "This work was to return files and returned none with work_return";
        }
        const messages = !study && status === "done" ? inspection.entries.filter(entry => entry.conversationId === unitId).flatMap(entry => entry.model ?? []) : [];
        const originals = citedEngineOriginals(text, messages);
        const reads = readSkillReceipts(messages);
        await runtime.commit(() => toReport(status, text, answer, { ...files, ...(originals.length ? { engine_originals: originals } : {}), ...(reads.length ? { skill_reads: reads } : {}) }), context);
      },
      // One commit settles the parent's record and decides whether the result still counts.
      decide: async (task, runtime, context) => {
        admittedRuns.delete(Number(task.id));
        const { status, summary, answer, files, files_error, items, requested, engine_originals, skill_reads } = task.state.checkpoint;
        const handed: Returned = { ...(files?.length ? { files } : {}), ...(files_error ? { files_error } : {}), ...(items ? { items } : {}), ...(engine_originals?.length ? { engine_originals } : {}), ...(skill_reads?.length ? { skill_reads } : {}) };
        const name = task.input.unit;
        let returned: UnitStatus | undefined;
        let notifyOutputs = false;
        await runtime.commit(async (tx) => {
          const work = await tx.doc(WorkDoc, runtime.conversationId);
          const record = work.units[name];
          // An answer already reported, or one older than an answer reported since, is not reported again.
          if (!record || (answer !== undefined && record.reported.includes(answer))) return terminal("completed");
          const isUserOwner = !record.member && !record.silent && Boolean((await tx.doc(ConversationsDoc)).items[conversationKey(runtime.conversationId)]);
          const unitId = conversationId(task.input.conversation)!;
          const info = await tx.doc(UnitInfoDoc, unitId);
          const exposure = await tx.doc(MemoryExposureDoc, unitId);
          const [unitBindingForRefs, parentBindingForRefs] = await Promise.all([
            tx.doc(BindingDoc, unitId),
            tx.doc(BindingDoc, runtime.conversationId),
          ]);
          const unitScopesForRefs = scopesOf(unitBindingForRefs);
          const parentScopesForRefs = scopesOf(parentBindingForRefs);
          const crossScopeUnit = JSON.stringify(unitScopesForRefs) !== JSON.stringify(parentScopesForRefs);
          const rawDelegRefs = mergeExposureRefs(info.delegationMemoryRefs, task.input.delegationMemoryRefs ?? []);
          const rawDirectRefs = workMemoryRefs([], exposure);
          const stampedDelegRefs = crossScopeUnit
            ? rawDelegRefs.map((ref) => (ref.originScopes?.length ? ref : { ...ref, originScopes: parentScopesForRefs }))
            : rawDelegRefs;
          const stampedDirectRefs = crossScopeUnit
            ? rawDirectRefs.map((ref) => (ref.originScopes?.length ? ref : { ...ref, originScopes: unitScopesForRefs }))
            : rawDirectRefs;
          // Prefer scoped copies over unscoped duplicates for the same (id, version) so parent active agent-scoped
          // memories are never misvalidated under the specialist's scope (W3-RQ4-P1-01).
          const combinedRaw = mergeExposureRefs(stampedDirectRefs, stampedDelegRefs);
          const scopedKeys = new Set(
            combinedRaw.filter((r) => r.originScopes?.length).map((r) => `${r.id}@${r.version ?? ""}`),
          );
          const memory_refs = combinedRaw.filter(
            (r) => Boolean(r.originScopes?.length) || !scopedKeys.has(`${r.id}@${r.version ?? ""}`),
          );
          const plan = record.step !== undefined ? (await tx.doc(PlanDoc, runtime.conversationId)).plans[record.plan ?? ""] : undefined;
          const cancelledPlan = plan?.state === "cancelled";
          const cancelledUnit = (record.control === "cancel" || record.status === "stopped") && requested !== "cancel";
          const obsolete = record.status === "discarded" || record.takenBack || cancelledPlan ||
            (record.step !== undefined && !isCurrentAssignment(runtime.conversationId, plan, record, info));
          const older = (record.supervisor !== undefined && record.supervisor !== Number(task.id)) ||
            (requested !== undefined && record.control !== requested);
          if (obsolete || older || cancelledUnit) {
            if ((obsolete || cancelledUnit) && !older) {
              record.status = obsolete ? "discarded" : "stopped";
              settled(record, clock.now());
              await blockInterruptedStep(tx, runtime.conversationId, record, work.units);
              if (isUserOwner) {
                work.outputsRevision = (work.outputsRevision ?? 0) + 1;
                notifyOutputs = true;
              }
              returned = record.status;
            }
            const publication = await tx.appendEntry(runtime.conversationId, {
              kind: "raqs.work-result",
              data: { unit: name, conversation: task.input.conversation, status: requested === "pause" ? "paused" : requested === "cancel" ? "stopped" : status, text: summary, memory_refs, superseded: true, ...(answer === undefined ? {} : { answer_entry: answer }), ...handed },
              model: [],
            });
            record.publications = [...(record.publications ?? []), Number(publication.id)];
            return terminal("completed");
          }
          // A stop the user or copilot asked for settles as that request, whatever the run returned while it took
          // effect (an answer or a question can cross it): paused stays resumable, cancel is final.
          record.status = record.control ? (record.control === "pause" ? "paused" : "stopped") : status;
          settled(record, clock.now());
          record.summary = summary.slice(0, 2000);
          record.answerRef = answer === undefined ? null : { entry: answer };
          // The whole answer stays with the unit, where work_result pages it.
          info.answer = summary;
          if (record.member) await deps.teamMemberSettled?.(tx, runtime.conversationId);
          const publication = await tx.appendEntry(runtime.conversationId, {
            kind: "raqs.work-result",
            data: { unit: name, conversation: task.input.conversation, status: record.status, text: summary, memory_refs, ...(answer === undefined ? {} : { answer_entry: answer }), ...handed },
            model: [],
          });
          record.resultRef = { entry: Number(publication.id) };
          if (record.status === "done") record.deliveredRef = { entry: Number(publication.id) };
          record.publications = [...(record.publications ?? []), Number(publication.id)];
          if (isUserOwner) {
            work.outputsRevision = (work.outputsRevision ?? 0) + 1;
            notifyOutputs = true;
          }
          if (record.plan && record.step === "delegate" && record.status === "done") {
            const plan = (await tx.doc(PlanDoc, runtime.conversationId)).plans[record.plan];
            const step = plan?.steps.find(item => item.id === record.step);
            if (plan?.made?.by === "delegation" && !plan.made.revised && step && (step.status === "running" || record.replaces)) {
              const ownerBinding = await tx.doc(BindingDoc, runtime.conversationId);
              const ownerConvKey = conversationKey(runtime.conversationId);
              const ownerConv = (await tx.doc(ConversationsDoc)).items[ownerConvKey];
              const ownerAgent =
                ownerBinding?.node?.trim() ||
                (ownerConv?.agent && ownerConv.agent !== "copilot"
                  ? ownerConv.agent.trim()
                  : ownerConv
                    ? "research-assistant"
                    : "");
              const unitAgent = record.agent?.id?.trim() || ownerAgent;
              const autoProducer = {
                ...(unitAgent ? { agentId: unitAgent, node: unitAgent } : {}),
                unitConversation: record.conversation || ownerConvKey,
              };
              const autoProducers: { agentId?: string; node?: string; unitConversation?: string }[] = [autoProducer];
              if (!record.agent?.id && ownerAgent) {
                autoProducers.push({ agentId: ownerAgent, node: ownerAgent, unitConversation: ownerConvKey });
              }
              if (record.mode === "team" && record.conversation) {
                const teamWork = await tx.doc(WorkDoc, conversationId(record.conversation)!);
                for (const member of Object.values(teamWork?.units ?? {})) {
                  const ma = member.agent?.id?.trim() || "";
                  const mc = member.conversation?.trim() || "";
                  if (ma || mc) {
                    autoProducers.push({ ...(ma ? { agentId: ma, node: ma } : {}), ...(mc ? { unitConversation: mc } : {}) });
                  }
                }
              }
              deliver(plan, step.id, "delivered", summary || record.title, [workResultRef(String(runtime.conversationId), name, Number(publication.id))], [], {
                producerIdentity: autoProducer,
                producerIdentities: autoProducers,
              });
            }
          }
          await blockInterruptedStep(tx, runtime.conversationId, record, work.units);
          const settlement = record.plan && record.step && (record.status === "done" || record.status === "blocked") && (items || files_error)
            ? await settleNamedFiles(tx, runtime.conversationId, work, name, record, handed, summary, Number(publication.id), info.repairItems) : "report";
          returned = record.status;
          if (answer !== undefined) record.reported.push(answer);
          return {
            status: "running",
            checkpoint: { phase: "post", status: record.status, summary, ...(answer === undefined ? {} : { answer }), ...handed, result_entry: Number(publication.id), title: record.title, study: record.studyId ?? null, ...(record.revises ? { revises: record.revises } : {}), ...(record.member ? { member: true } : {}), ...(record.silent || settlement === "issue" || info.exception?.supervisor === Number(task.id) ? { silent: true } : {}), ...(settlement === "handoff" ? { handoff: true as const } : {}), ...(record.control && record.controlBy === "user" ? { byUser: true as const } : {}) },
          };
        }, context);
        if (notifyOutputs) deps.onOutputsChanged?.(runtime.conversationId);
        if (returned) await recordReturn(runtime, runtime.conversationId, name, task.input.conversation, returned, context, Number(task.id));
      },
      post: async (task, runtime, context) => {
        const { status, summary, answer, result_entry, title, study, revises, member, silent, handoff, byUser, files, files_error } = task.state.checkpoint;
        if (member || silent) {
          await runtime.commit(() => terminal("completed"), context);
          return;
        }
        const name = task.input.unit;
        const record = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units[name];
        if (record?.step && !byUser) {
          const plan = (await runtime.snapshot(PlanDoc, runtime.conversationId, context))?.plans[record.plan ?? ""];
          const info = await runtime.snapshot(UnitInfoDoc, conversationId(record.conversation)!, context);
          if (record.status === "discarded" || record.takenBack ||
              (!record.control && (plan?.state === "cancelled" || record.resultRef?.entry !== result_entry || !isCurrentAssignment(runtime.conversationId, plan, record, info)))) {
            await runtime.commit(() => terminal("completed"), context);
            return;
          }
        }
        const reported = { unit: name, title, status, study, ...(result_entry === undefined ? {} : { resultRef: { conversation: String(runtime.conversationId), entry: result_entry } }), ...(answer === undefined ? {} : { answerRef: { conversation: task.input.conversation, entry: answer } }), ...(revises ? { revises } : {}) };
        const nested = ((await runtime.snapshot(UnitInfoDoc, conversationId(task.input.conversation)!, context))?.depth ?? 1) > 1;
        // A finished study's conclusion, as the study recorded it, is a key fact of the user's conversation (§76).
        if (study && status === "done" && !nested && !(await runtime.snapshot(UnitInfoDoc, runtime.conversationId, context))?.name) {
          const record = await engine.study(study).catch(() => undefined);
          const answer = (record?.answer ?? {}) as { report?: { verdict?: string }; summary?: string };
          const conclusion = answer.report?.verdict ?? answer.summary;
          const childConvId = conversationId(task.input.conversation);
          const [childUnitInfo, childExp, childBind, ownerBind] = childConvId
            ? await Promise.all([
                runtime.snapshot(UnitInfoDoc, childConvId, context),
                runtime.snapshot(MemoryExposureDoc, childConvId, context),
                runtime.snapshot(BindingDoc, childConvId, context),
                runtime.snapshot(BindingDoc, runtime.conversationId, context),
              ])
            : [undefined, undefined, undefined, undefined];
          const root = childUnitInfo?.root;
          const childPinnedScopes = pinnedSpecialistScopes(childBind, ownerBind);
          const ownerScopeKey = JSON.stringify(scopesOf(ownerBind));
          const childDirectWithOrigin = workMemoryRefs(undefined, childExp).map((ref) =>
            !ref.originScopes?.length && JSON.stringify(childPinnedScopes) !== ownerScopeKey
              ? { ...ref, originScopes: childPinnedScopes }
              : ref,
          );
          const studyMemoryRefs = mergeExposureRefs(childUnitInfo?.delegationMemoryRefs, childDirectWithOrigin);
          if (conclusion) {
            await runtime.commit(async (tx) => {
              await recordResult(tx, runtime.conversationId, {
                title,
                study,
                conclusion,
                ...(root ? { root } : {}),
                ...(revises ? { revises } : {}),
                ...(studyMemoryRefs.length ? { memoryRefs: studyMemoryRefs } : {}),
              });
              return undefined;
            }, context);
          }
        }
        if (handoff) {
          await runtime.commit(() => terminal("completed"), context);
          return;
        }
        // A team's answer is its lead's account; the platform's own record of the team goes beside it.
        const parentWorkDoc = await runtime.snapshot(WorkDoc, runtime.conversationId, context);
        const team = parentWorkDoc?.units[name]?.mode === "team" ? await deps.teamRecord?.(runtime, conversationId(task.input.conversation)!, context) : undefined;
        // Scale per-unit preview budget inversely with concurrent/sibling unit count so parallel fan-outs never flood the parent context.
        const siblingCount = Math.max(1, Object.keys(parentWorkDoc?.units ?? {}).length);
        const previewBudget = Math.max(2_500, Math.floor(11_000 / Math.min(siblingCount, 4)));
        const content = [
          `[Work unit ${name} "${title}" ${status}]`,
          result_entry === undefined ? "" : `Published result: ${workResultRef(String(runtime.conversationId), name, result_entry)}.`,
          result_entry !== undefined && files?.length ? `Returned files (read with work_result; adopt with output_submit): ${files.map((file, index) => `${workFileRef(workResultRef(String(runtime.conversationId), name, result_entry), index)} ${file.name} (${file.role}, ${file.bytes} bytes)`).join("; ")}.` : "",
          files_error ? `Its files were not settled: ${files_error}.` : "",
          study ? `Study ${study}.` : "",
          compactText(summary || "(no answer text)", `work_result unit=${name} section=answer${answer === undefined ? "" : ` answer_entry=${answer}`}`, previewBudget),
          team ? compactText(team, `work_result unit=${name} section=team`, 4000) : "",
          status === "waiting_input" && !nested
            ? "The user already has this open question on the Work card. Leave that question for their answer, which resumes the original Work. If existing evidence settles it, send the answer to the Work with work_send."
            : nested ? "Read details with work_result." : "The user already sees this result; read details with work_result.",
        ]
          .filter(Boolean)
          .join("\n");
        if (byUser) {
          // The user stopped it on the page: its starter is told as it is of a plan the user controls, and reads the
          // report with its next request. No turn starts, so nothing does the stopped work again (C12 on B07b: a woken
          // coordinator could start it over).
          const after = status === "paused" ? "paused it; it waits where it stopped until the user resumes it" : "cancelled it; it does not run again, and more of that work waits for the user to ask";
          await runtime.commit(async (tx) => {
            // Its own kind: a work report opens a turn wherever turns are read (outputs, memory, learning's replays).
            await tx.appendEntry(runtime.conversationId, { kind: "raqs.work-notice", data: reported, model: [{ role: "system", content: `[On the page, the user ${after}: work unit ${name} "${title}".]\n${content}`, timestamp: Date.now() }] });
            return terminal("completed");
          }, context);
          return;
        }
        const parent = await runtime.conversation(runtime.conversationId, context);
        await parent?.submit(
          {
            type: "input",
            content,
            // A running coordinator needs the result now: it joins after the current tool round instead of waiting
            // for the run to end, so the parent does not redo the unit's work meanwhile.
            whenBusy: "steer",
            requestId: `work-report:${task.id}`,
            entry: { kind: "raqs.work-report", data: reported },
          },
          context,
        );
        await runtime.commit(() => terminal("completed"), context);
      },
    },
    abort: (task, runtime, context) => {
      admittedRuns.delete(Number(task.id));
      return runtime.commit(() => terminal("aborted"), context);
    },
  });

  const callAllowance = Type.Integer({ minimum: 5, maximum: 400 });
  const budget = Type.Object({
    tool_calls: Type.Optional(
      Type.Integer({
        minimum: 5,
        maximum: 400,
        description: `The unit's direct tool calls (default ${DEFAULT_TOOL_CALLS}). Every call counts, each read of a page or section and each of several made at once. A unit that uses them up answers from what it has and says what is unfinished, and the same request cannot add more: allow what its deliverable needs to read and check, and set less only to cap open-ended work.`,
      }),
    ),
    wall_seconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 14400, description: "Total wall-clock time for this work assignment while the platform runs, including model work, tools and waiting for its work; one hour when left out. For a study it is the whole study's time, all its experiments together: its draft's budget.wall_seconds is a different limit, on each numerical run alone, so never give that here." })),
  }, { additionalProperties: false });

  const start = defineTool({
    name: "work_start",
    // A crash may follow Engine admission or the native Work commit. The same call origin reuses its immutable
    // Study and committed Work/Anchor; the SDK replays its saved arguments instead of leaving an ownerless Study.
    replay: "safe",
    description:
      "Start a work unit: a background agent that works on its own and reports back here when done. For numerical " +
      "research (factor diagnostics, backtests, optimization), set research and study_draft to the draft_id study_draft " +
      "returned: the unit runs that draft as it stands, so a change is a new draft. Drafting is yours: study_draft returns what to check the draft against, and a unit would only read again what you read. Otherwise the unit reads or compares, for example one reader per long document: name " +
      "an agent from your reports (`agent`, from agents_find) and it brings its own instructions, scope and model, or a plugin agent your organization note offers you, which works with your skills; name " +
      "none and it is a general work unit that does the objective with your skills, never more than you may do. " +
      "Several units can run at once. By default the unit starts fresh. Choose context='forked' only when it needs the earlier discussion; its own capabilities still apply. Give a self-contained " +
      "objective and the expected deliverable. Link it to the plan node it serves with `plan` and `step` (the plan may be left out when you have one open plan); it then starts from what that node's dependencies delivered. " +
      "Hand along `skills` (ids from your own skill catalog) when this work needs one the agent does not have: it can read them for this work only, and nothing is mounted on it (not with `research`: a study reads the skills its request binds, so name them in study_draft instead). " +
      "A unit reads the workspace. One that may write files can make the files its work delivers in its own working folder and return them; its report then names each as an exact work:…#file=N reference, which you read with work_result and deliver with output_submit. For a short note, ask for the content in its answer, or submit the finished unit's answer with output_submit. " +
      "Study units read their frozen inputs and own results; putting an earlier study's artifact IDs in the objective does not grant access to them. " +
      "Verify prior receipts in the coordinating conversation or a read-only task, and hand the study the self-contained inputs it must execute. " +
      "When this work does a finished unit's work again (the same question, after that unit was blocked or went wrong), name that unit in `replaces`: its result then reads as replaced by this one's, and the user is not left with two answers.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 120, description: "What this unit does, short and in English, as its card shows it: a unit doing one part of the work names that part, so units started together read apart. A study's is the question in the user's words; its report is titled with it." }),
      research: Type.Optional(Type.Boolean({ description: "A study: give study_draft" })),
      objective: Type.String({ minLength: 1, maxLength: 12000 }),
      context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("forked")])),
      deliverable: Type.Optional(Type.String({ maxLength: 2000 })),
      returns: Type.Optional(Type.Literal("files", { description: "files: the deliverable is files the unit makes and returns (its agent must be allowed to write files); the work is not done until it returns them" })),
      study_draft: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "The draft_id study_draft or learning_draft returned" })),
      plan: Type.Optional(Type.String({ pattern: "^p[0-9]+$" })),
      step: Type.Optional(Type.String()),
      budget: Type.Optional(budget),
      agent: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      skills: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 6, description: "Skills from your own catalog for this work only; not for a study, whose request binds its skills (study_draft)." })),
      replaces: Type.Optional(Type.String({ pattern: "^u[0-9]+$", description: "A finished unit of this conversation this work does again" })),
    }),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      requireWorkDispatchScope(await api.snapshot(BindingDoc, api.conversationId, context));
      const { research, study_draft, ...request } = args;
      if (research && !study_draft) throw new RequestError("A study unit needs study_draft: the draft_id study_draft returned");
      // The study starts from the draft as it was checked, never from a copy the model wrote out (it added and lost fields).
      const drafted = study_draft ? await engine.studyDraft(study_draft) : undefined;
      let started: Awaited<ReturnType<typeof startUnit>>;
      try { started = await startUnit(toolScope(api), await api.agent(context), `${conversationKey(api.conversationId)}/${api.callId}`, { ...request, ...(drafted ? { mode: "research" as const, study_request: drafted.request } : {}) }, context); }
      catch (error) {
        if (!(error instanceof ModelBudgetError)) throw error;
        return { isError: true, output: [{ type: "text", text: error.message }], details: { modelBudgetStop: { code: error.code, message: error.message } } };
      }
      // Who does it is part of what started: a reading of the turn checks a claim about the doer against this outcome.
      const record = (await api.snapshot(WorkDoc, api.conversationId, context))?.units[started.name];
      const doer = record?.agent ? (record.agent.helper ? `the plugin agent ${record.agent.name}` : record.agent.name) : record?.mode === "general" ? "a general work unit" : record?.mode === "team" ? "a team" : undefined;
      return {
        output: [
          {
            type: "text",
            text: `Started ${started.name}${doer ? `, handed to ${doer}` : ""}${started.studyId ? ` running study ${started.studyId}` : ""}. It reports back when done.`,
          },
        ],
        details: {
          unit: started.name,
          conversation: started.conversation,
          ...(started.studyId ? { study_id: started.studyId } : {}),
        },
      };
    },
  });

  type Started = { name: string; conversation: string; studyId: string | null };
  const launches = new Map<string, Promise<Started>>();

  /** Serialize the Study side effects on the active Harness. WorkDoc remains the durable owner of an attempt. */
  async function startUnit(scope: WorkScope, caller: Agent, origin: string, args: StartRequest, context: Context, init?: UnitInit, memberInputs?: { keys?: string[] }): Promise<Started> {
    if (!args.step && args.replaces) {
      const old = (await scope.read.snapshot(WorkDoc, scope.self, context))?.units[args.replaces];
      const task = old?.plan ? (await scope.read.snapshot(PlanDoc, scope.self, context))?.plans[old.plan] : undefined;
      if (task?.made?.by === "delegation" && !task.made.revised && old?.step) args = { ...args, plan: task.id, step: old.step };
    }
    const key = args.step === undefined ? origin : `plan-step:${scope.self}/${args.step}`;
    const previous = launches.get(key);
    const admit = () => admitUnit(scope, caller, origin, args, context, init, memberInputs);
    const launched = previous ? previous.then(admit, admit) : admit();
    launches.set(key, launched);
    try {
      return await launched;
    } finally {
      if (launches.get(key) === launched) launches.delete(key);
    }
  }

  async function admitUnit(scope: WorkScope, caller: Agent, origin: string, args: StartRequest, context: Context, init?: UnitInit, memberInputs?: { keys?: string[] }): Promise<Started> {
    context.abortSignal?.throwIfAborted();
    let replay = scope.replay;
    const originalRequest = args;
    if (args.plan !== undefined && args.step === undefined) throw new RequestError("Name the step this work serves");
    const plans = args.step !== undefined ? plain((await scope.read.snapshot(PlanDoc, scope.self, context)) ?? { plans: {}, order: [], next: 1 }) : undefined;
    const served = plans ? servedStep(plans, args.plan, args.step!) : undefined;
    const plan = served ? plans!.plans[served.plan]! : undefined;
    const decided = plan?.steps.find(item => item.id === served!.step);
    if (plan && decided && scope.planRevision !== undefined && scope.planRevision !== plan.revision) throw new RequestError("The Plan changed before this dispatch");
    if (decided) args = followDecision(args, decided);
    if (plan && decided?.dispatch && !replay) {
      const { dispatch } = decided;
      if (decided.assignee?.kind === "team") {
        if (!deps.plannedTeam) throw new RequestError("This conversation cannot start the configured Team");
        const prepared = await deps.plannedTeam(plan, decided, dispatch, origin);
        args = followDecision(prepared.request, decided);
        init = prepared.init;
      } else {
        const drafted = dispatch.study_draft ? await engine.studyDraft(dispatch.study_draft) : undefined;
        args = followDecision({
          plan: plan.id, step: decided.id, title: decided.title.slice(0, 120), objective: dispatch.objective,
          ...(dispatch.returns ? { returns: dispatch.returns } : {}),
          ...(dispatch.budget ? { budget: dispatch.budget } : {}),
          ...(drafted ? { mode: "research", study_request: drafted.request } : {}),
        }, decided);
      }
      if (originalRequest.replaces) args.replaces = originalRequest.replaces;
    }
    // A study delivers its report, never files; refused before any study is admitted (§203.1).
    if (args.returns === "files" && (args.mode === "research" || args.mode === "team" || args.study_request !== undefined)) throw new RequestError("A study or a team returns its report and answer, not files; hand file work to a unit that may write files");
    // Host/API callers share the tool's budget contract, before any study or unit is created.
    if (args.budget !== undefined) {
      try {
        args = { ...args, budget: validateToolArguments({ name: "work_budget", description: "Work-unit limits", parameters: budget }, { type: "toolCall", id: origin, name: "work_budget", arguments: args.budget }) };
      } catch (error) {
        throw new RequestError(error instanceof Error ? error.message : "Invalid work-unit budget");
      }
    }
    const own = await scope.read.snapshot(UnitInfoDoc, scope.self, context);
    const depth = (own?.name ? own.depth : 0) + 1;
    if (depth > MAX_NESTING) throw new RequestError(`Work nests at most ${MAX_NESTING} units deep, a guard against runaway work; finish this part with what you have and say what is left`);
    if (args.mode === "research" && !args.study_request) throw new RequestError("A study unit needs study_request from study_draft");
    if (args.replaces) {
      const replaced = (await scope.read.snapshot(WorkDoc, scope.self, context))?.units[args.replaces];
      if (!replaced) throw new RequestError(`No unit ${args.replaces} in this conversation to replace`);
      if (["running", "waiting_input", "paused"].includes(replaced.status)) throw new RequestError(`${args.replaces} is still under way; stop it or let it finish before starting the work that replaces it`);
    }
    const identity: JsonObject = {
      ...deps.identity,
      model: caller.model ? `${caller.model.provider}/${caller.model.modelId}` : null,
      thinking: caller.thinkingLevel,
    };
    const callerBinding = await scope.read.snapshot(BindingDoc, scope.self, context);
    // How its questions will be settled, kept with what it runs with so a replay settles them the same way (§213).
    const setting = await decisionSetting(scope.read, scope.self, context);
    const decisions = replay ? replay.execution.decisions : setting.mode;
    requireWorkDispatchScope(callerBinding);
    if (plan && decided) {
      requirePlanAdmission(plan, decided, decisions ?? "auto");
      await assertPlanAncestors(scope.read, scope.self, context);
    }
    if ((replay || own?.replay) && !callerBinding?.trial) throw new RequestError("Captured work can run only under its private trial coordinator");
    const heldSite = await factSite(scope.read, scope.self, context);
    const root = scope.root ?? (own?.name ? own.root : plan?.root);
    const site = { ...heldSite, ...(root ? { root } : {}), ...(scope.budgetRoot ? { budgetRoot: scope.budgetRoot } : {}) };
    const user = conversationId(site.user_conversation)!;
    const tallyCheck = (tally: WorkUnits | undefined) => {
      const counted = tally?.started?.find(entry => entry.root === site.root)?.units ?? 0;
      if (counted >= MAX_REQUEST_UNITS) throw new RequestError(`This request has started ${MAX_REQUEST_UNITS} work units, a guard against runaway work; finish with what the work so far has found and say what is left`);
    };
    const nestedReplay = !replay && own?.replay;
    if (nestedReplay) {
      replay = capturedWorkChild(nestedReplay, args);
      if (!replay) throw new RequestError("This nested Work has no unique captured actor assembly");
    }
    const replayExtensions = replay ? deps.replayExtensions?.(replay.execution) : undefined;
    if (replay && (!replayExtensions || !deps.replayPolicy?.(replay.root) || replay.execution.binding.kind !== "workspace" || replay.execution.context || replay.execution.binding.mounts?.some(ref => !ref.includes("@")) || Boolean(args.agent) !== Boolean(replay.start.agent) || args.mode || args.member || args.replaces || args.context === "forked")) throw new RequestError("This captured work assembly cannot run as an ordinary read-only trial");
    if (replay) args = { ...args, silent: !nestedReplay };
    // Work on a step planned again is that step's next version: when one unit, now settled, did an earlier version of
    // it, this work replaces that unit's result unless the caller named another (C1 r52, finding 138: a rerun at other
    // costs, planned as a retitled step, left two answers).
    if (decided && served && !args.replaces) {
      const units = Object.entries((await scope.read.snapshot(WorkDoc, scope.self, context))?.units ?? {});
      const earlier = units.filter(
        ([, unit]) => unit.plan === served.plan && unit.step === served.step && (unit.stepRevision ?? decided.revision) < decided.revision && ["done", "blocked", "failed", "timed_out"].includes(unit.status) && !unit.takenBack,
      );
      if (earlier.length === 1) args = { ...args, replaces: earlier[0]![0] };
      if (!args.replaces && !decided.dispatch && !decided.inputs?.deliveries && !decided.produces?.length) {
        const prior = units.findLast(([, unit]) => unit.plan === served.plan && unit.step === served.step && unit.stepRevision === decided.revision);
        if (prior?.[1].status === "stopped" && prior[1].origin !== origin && !units.some(([, unit]) => unit.origin === origin)) {
          // A new explicit request on a historical step can replace its cancelled Work; replaying the old request cannot.
          args = { ...args, replaces: prior[0] };
        }
      }
    }
    // The unit acts as the agent it runs as, or as the node that started it; it keeps the mounts that node has now.
    const callerNode = replay?.start.above.node ?? callerBinding?.node ?? ROOT;
    let agent: AgentRef | undefined;
    if (args.agent) {
      if (args.mode && args.mode !== "research") throw new RequestError("Teams run as their own agents; name an agent only for work or research studies");
      agent = replay ? replay.start.agent : await deps.resolveAgent(args.agent, context);
      if (replay && agent?.id !== args.agent) throw new RequestError("The replay's doer has no matching captured assembly");
      if (!agent) throw new RequestError(`No agent ${args.agent} on the roster; find one with agents_find`);
      if (args.mode === "research" && !agent.capabilities.includes("research")) {
        throw new RequestError(`Agent ${agent.id} does not hold the research capability required to run a study`);
      }
    }
    // Work with no agent named is a general work unit: the platform's general worker does the brief for whoever started
    // it, with no more than that agent may do (platform design §38). The Research Assistant may do everything.
    const mode: UnitMode = args.mode ?? (agent ? "agent" : "general");
    if (plan && !replay) {
      if (!caller.extensions.some(extension => extension.name === "work")) throw new RequestError("This agent cannot delegate Plan work");
      if (mode === "team" && !caller.extensions.some(extension => extension.name === "team-start")) throw new RequestError("This agent cannot start a Team");
    }
    const internalLearning = Boolean(scope.root && args.silent && args.study_request?.kind === "learning");
    const limits = replay ? replay.start.limits
      : await dispatchLimits(callerBinding, callerNode, mode === "research" || (mode === "team" && args.teamResearch === true), context, internalLearning);
    if (agent && limits) {
      const narrowed = capped(agent.capabilities as import("../agents/roster.ts").Capability[], limits);
      agent = { ...agent, capabilities: narrowed };
    }
    const above: NodeView = replay?.start.above ?? await engine.organizationNode(callerNode).catch(() => ({ node: callerNode, version: null, hands_work: false, in_structure: true, role: null, routing: "", reports: [], mounts: [], connectors: [], tools_off: [] }));
    if (agent) await requireOfferedActor(above, agent, Boolean(replay));
    const node = agent ? agent.id : callerNode;
    let view: NodeView = replay?.start.view ?? (node !== callerNode ? await engine.organizationNode(node).catch(() => ({ ...above, node, hands_work: false, role: null, routing: "", reports: [], mounts: [], connectors: [], tools_off: [] })) : above);
    if (!replay && node === callerNode && own?.parent) {
      const admitted = new Set(own.start?.view.connectors?.map(connector => connector.id));
      view = { ...view, connectors: view.connectors.filter(connector => admitted.has(connector.id)), tools_off: [...new Set([...view.tools_off, ...(callerBinding?.toolsOff ?? [])])] };
    }
    // The line it is started along, for a roster agent: what it hands back is part of its instructions.
    const handoff = agent ? (dispatchableTargets(above).find((target) => target.id === agent.id)?.handoff ?? undefined) : undefined;
    const pinned = view.mounts.map((item) => item.ref);
    // Skills handed along for this work: only ones the starter can read itself, at the versions it reads; for a roster
    // agent, the exact version it already mounts is not handed again (whereas a different handed version overrides it);
    // for a general unit, explicit skills stay marked as handed so they lead its compressed first-screen catalog and
    // take version precedence without duplicating mounts.
    let handed: MountCard[] = [];
    if (!replay && args.skills?.length) {
      if (args.mode) throw new RequestError("Skills are handed along with work that is not a study; a study reads what its request binds");
      if (node === BUILDER) throw new RequestError("Agent Builder builds agents and reads no skills");
      const readable = callerBinding?.mounts ? await engine.skillCards(dedupeMountRefs(callerBinding.mounts, callerBinding.handed?.refs), undefined, callerBinding.preview) : above.mounts;
      const unknown = args.skills.filter((id) => !readable.some((card) => card.id === id || card.name.toLowerCase() === id.trim().toLowerCase()));
      if (unknown.length) throw new RequestError(`${unknown.join(", ")} ${unknown.length === 1 ? "is not a skill" : "are not skills"} you can read; hand along only skills from your own catalog (${readable.map((card) => card.id).join(", ") || "none"})`);
      const pinnedRefs = new Set(pinned);
      handed = readable.filter((card) => args.skills!.some((id) => card.id === id || card.name.toLowerCase() === id.trim().toLowerCase()) && (mode === "general" || !pinnedRefs.has(card.ref)));
    }
    const resolvedMounts = resolveWorkMounts(view.mounts, handed);
    const studyKind = args.study_request?.kind === "learning" ? "learning" : "research";
    const extensions = replayExtensions ?? deps.unitExtensions({ mode, studyKind, depth, ...(agent ? { agent } : {}), ...(limits ? { limits } : {}), ...(args.member ? { member: true } : {}) });
    const names = new Set(extensions.map(extension => extension.name));
    const draftReports = new Set(Array.isArray(args.study_request?.report_ids) ? args.study_request.report_ids : []);
    let refusedStudyRefs = new Set<string>();
    let checkedOriginals: ReadonlyMap<string, readonly MemoryExposureRef[]> | undefined;
    const canRead = (ref: string) => mode === "research"
      ? studyKind === "research" && artifactRef(ref) && draftReports.has(ref) && !refusedStudyRefs.has(ref)
      : (checkedOriginals === undefined || checkedOriginals.has(ref)) &&
        (artifactRef(ref) ? names.has("engine-workspace") || names.has("engine-workspace-read") : names.has("work") || names.has("work-reader"));
    const resolveInputs = (current: Plan, step: Step) => bindInputs(conversationKey(scope.self), current, step, canRead);
    let inputBinding = plan && decided ? resolveInputs(plan, decided) : memberInputs ? selectInputs(own?.inputBinding, memberInputs.keys, canRead) : undefined;
    requireInputs(inputBinding);
    if (inputBinding && mode !== "research") {
      checkedOriginals = await readablePlanOriginals(scope, inputBinding, context);
      inputBinding = plan && decided ? resolveInputs(plan, decided) : selectInputs(own?.inputBinding, memberInputs?.keys, canRead);
      requireInputs(inputBinding);
    }
    const legacyInputs = plan && decided && !inputBinding ? dependencyInputs(plan, decided.id) : undefined;
    if (decided?.dispatch && legacyInputs?.waiting.length) throw new RequestError(`Step ${decided.id} is waiting for required inputs: ${legacyInputs.waiting.join(", ")}`);
    const makeAttempt = (binding: InputBinding | undefined) => plan && decided ? attemptOf(scope.self, plan, decided, binding, args.replaces) : undefined;
    const originalAttempt = makeAttempt(inputBinding);
    let attempt = originalAttempt;
    function lookup(work: WorkUnits | undefined) {
      const existing = Object.entries(work?.units ?? {}).findLast(([, unit]) => {
        if (!attempt) return unit.origin === origin;
        if (unit.takenBack || unit.status === "discarded" || unit.status === "stopped") return false;
        if (unit.origin === origin) return unit.attempt === attempt || (!unit.attempt && unit.stepRevision === decided?.revision);
        return unit.attempt === attempt && ["running", "waiting_input", "paused"].includes(unit.status);
      });
      return existing && { name: existing[0], conversation: existing[1].conversation, studyId: existing[1].studyId ?? null };
    }
    const prior = await scope.read.snapshot(WorkDoc, scope.self, context);
    const known = lookup(prior);
    if (known) return known;
    if (plan && decided) requireNewPlanAttempt(decided, plain(prior?.units ?? {}), plan.id, args.replaces);
    tallyCheck(user === scope.self ? prior : await scope.read.snapshot(WorkDoc, user, context));
    if (inputBinding && args.context === "forked") throw new RequestError("A step with named inputs uses a fresh context so its read scope is the assignment's binding");
    let study: { id: string; kind: "research" | "learning"; admitted: boolean } | undefined;
    if (mode === "research") {
      const id = `study-${createHash("sha256").update(attempt ? JSON.stringify([attempt, origin]) : origin).digest("hex").slice(0, 20)}`;
      const record = await engine.createStudy(args.study_request as JsonObject, identity, id, args.title, callerBinding?.project, conversationKey(await userConversation(scope.read, scope.self, context)));
      study = { id, kind: record.kind, admitted: record.state === "pending" };
      try {
        const refs = [...new Set(inputBinding?.items.flatMap(item => item.adopted?.evidence ?? []) ?? [])];
        if (refs.length) {
          const checks = await engine.evidenceIdentities(refs, { kind: "study", study_id: id }, context.abortSignal);
          const readable = new Set(checks.filter(item => item.status === "known").map(item => item.reference));
          refusedStudyRefs = new Set(refs.filter(ref => !readable.has(ref)));
          inputBinding = plan && decided ? resolveInputs(plan, decided) : selectInputs(own?.inputBinding, memberInputs?.keys, canRead);
          requireInputs(inputBinding);
          attempt = makeAttempt(inputBinding);
          if (attempt !== originalAttempt) {
            throw new RequestError("The frozen Study could not confirm the exact planned read scope; correct the draft before starting");
          }
        }
        if (record.state === "pending" || record.state === "paused") await engine.begin(id, identity);
      } catch (error) {
        if (study.admitted) await engine.stop(id, "cancelled", "The frozen Study cannot read its required Plan inputs").catch(() => undefined);
        throw error;
      }
    }
    const hands = extensions.some((extension) => extension.name === "work");
    if (args.returns === "files" && !extensions.some((extension) => extension.name === "work-return")) {
      throw new RequestError("This work cannot make files: hand it to an agent allowed to write files, or ask for the content in its answer");
    }
    // A general work unit keeps the model its starter is running on; an agent handed the work brings its own; a learning
    // study runs on learning's evaluator, since the diagnosis is where a stronger model pays off.
    const learning = study?.kind === "learning" ? deps.learningModel?.() : undefined;
    const chosen = learning ?? agent?.model ?? (agent ? undefined : deps.generalModel?.());
    const model = replay?.execution.model ?? (chosen ? { provider: chosen.provider, modelId: chosen.modelId } : caller.model);
    const thinking = replay ? replay.execution.thinking as typeof caller.thinkingLevel : chosen ? (chosen.thinking as typeof caller.thinkingLevel) : caller.thinkingLevel;
    const leading = mode === "team" ? await deps.starterPlaybook?.(callerNode) : undefined;
    const roleInstructions = replay ? replay.start.instructions : agent?.instructions ?? (leading ? leadPlaybook(leading) : undefined);
    if (replay && replay.execution.instructions !== unitInstructions(roleInstructions, `${replay.unit} "${replay.start.request.title}"`, handoff)) throw new RequestError("The captured role instructions do not reproduce the original assembly");
    const cwd = replay ? replay.execution.cwd : caller.cwd;
    const outputs = decided?.produces?.flatMap(item => [
      `- ${item.id}: ${item.description}`,
      ...(item.schema ? [`  JSON Schema: ${JSON.stringify(item.schema)}`] : []),
    ]).join("\n");
    const objective = [`Work: ${args.title}`, args.objective, args.deliverable ? `Deliverable: ${args.deliverable}` : "", outputs ? `Named outputs to hand back as exact originals:\n${outputs}` : "", scope.repair?.brief ?? ""]
      .filter(Boolean)
      .join("\n\n");
    const inheritedAt = args.context === "forked" ? await deps.forkPoint?.(scope.self, context) : undefined;
    if (args.context === "forked" && inheritedAt === undefined) throw new RequestError("There is no complete conversation context to inherit; pass a self-contained objective instead");
    if (replay?.allowance) {
      if (!deps.replayStarted) throw new RequestError("The replay's paired allowance owner is unavailable");
      const existing = Object.entries((await scope.read.snapshot(WorkDoc, scope.self, context))?.units ?? {}).find(([, unit]) => unit.origin === origin);
      if (existing) return { name: existing[0], conversation: existing[1].conversation, studyId: existing[1].studyId ?? null };
      await deps.replayStarted(replay.allowance);
    }
    const originalMemoryRefs = inputBinding?.items.flatMap(item =>
      item.adopted?.evidence.flatMap(ref => checkedOriginals?.get(ref) ?? []) ?? []) ?? [];
    const delegationMemoryRefs = replay ? [] : mergeExposureRefs(
      await captureDelegationMemoryRefs(scope.read, scope.self, site.root, context),
      originalMemoryRefs,
    );
    // The plan step a forked unit takes up, marked running in the next commit: a fork copies its starter's plans, and
    // the commit that forks may not change what it copies. Until that commit lands, the step reads as it was.
    let forkedStep: { name: string; plan: string; step: string; revision: number } | undefined;
    let forkedDelegation = false;
    let added = false;
    const committed = scope.commit(async (tx) => {
      forkedStep = undefined;
      forkedDelegation = false;
      added = false;
      const work = await tx.doc(WorkDoc, scope.self);
      let stepRevision: number | undefined;
      // A unit on a plan node starts from what the node's dependencies delivered, as references (conversation-plans.md).
      let given: ReturnType<typeof dependencyInputs> | undefined;
      if (served) {
        const doc = await tx.doc(PlanDoc, scope.self);
        servedStep(plain(doc), served.plan, served.step);
        const step = doc.plans[served.plan]!.steps.find((item) => item.id === served.step)!;
        const currentPlan = plain(doc.plans[served.plan]!);
        if (currentPlan.revision !== plan!.revision || step.revision !== decided!.revision) throw new RequestError("The Plan changed before the work could start; read its current assignment");
        const currentMode = (await tx.doc(ConversationsDoc)).items[conversationKey(setting.user)]?.decisions;
        requirePlanAdmission(currentPlan, step, replay ? decisions ?? "auto" : currentMode === undefined ? decisions ?? "auto" : decisionMode(currentMode));
        await assertPlanAncestorsIn(tx, scope.self);
        if (attempt !== attemptOf(scope.self, currentPlan, step, resolveInputs(currentPlan, plain(step)), args.replaces)) throw new RequestError("The adopted inputs changed before the work could start; retry with the current Plan");
        const existing = lookup(plain(work));
        if (existing) return existing;
        requireNewPlanAttempt(step, work.units, currentPlan.id, args.replaces);
        if (!inputBinding) given = dependencyInputs(currentPlan, served.step);
        if (inheritedAt === undefined && step.status !== "delivered" && step.status !== "partial") step.status = "running";
        else forkedStep = { name: `u${work.next}`, ...served, revision: step.revision };
        stepRevision = step.revision;
      } else {
        const existing = lookup(plain(work));
        if (existing) return existing;
      }
      const tally = user === scope.self ? work : await tx.doc(WorkDoc, user);
      tallyCheck(tally);
      const entry = (tally.started ??= []).find(item => item.root === site.root);
      if (entry) entry.units += 1;
      else tally.started = [...tally.started, { root: site.root, units: 1 }].slice(-COUNTED_REQUESTS);
      const references = inputBinding ? renderBinding(inputBinding)
        : given ? renderInputs(given, mode !== "research")
        : memberInputs && own?.brief?.inputs?.length ? renderInputs({ inputs: own.brief.inputs, waiting: [] }, mode !== "research") : "";
      const rawMessage = references ? `${objective}\n\n${references}` : objective;
      const handoffPayload = await spillOversizedHandoff(rawMessage, (content, meta) => {
        const sha = deps.files ? deps.files.store(content) : meta.sha256;
        return `artifact:${sha}`;
      });
      const message = handoffPayload.spilled
        ? `[Handoff spilled to immutable artifact: handle=${handoffPayload.handle} sha256=${handoffPayload.sha256} codePoints=${handoffPayload.codePoints} bytes=${handoffPayload.bytes}. Call handoff_read with handle="${handoffPayload.handle}" to read the full original verbatim; never assume truncation.]`
        : rawMessage;
      const name = `u${work.next}`;
      work.next += 1;
      const background = { ownership: { kind: "conversation" }, background: true } as const;
      const anchor = await tx.createTask(Anchor, null, background);
      const ownership = { kind: "task", taskId: anchor } as const;
      const child = inheritedAt === undefined ? await tx.createConversation({ ownership }) : await tx.forkConversation(scope.self, inheritedAt, { ownership });
      // A forked context brings its starter's documents; the unit's own plans start empty.
      Object.assign(await tx.doc(PlanDoc, child.id), { plans: {}, order: [], next: 1 });
      const turn = await tx.doc(TurnDoc, child.id); turn.root = ""; delete turn.execution;
      const instructions = unitInstructions(roleInstructions, `${name} "${args.title}"`, handoff);
      await configure(tx, child.id, {
        ...(model ? { model } : {}),
        thinkingLevel: thinking,
        extensions,
        // A new unit's agent is copied from its starter's (pi-durable createAgent); the tools its starter enabled or
        // loaded are the starter's, so the unit starts from its own role's tiers and loads what it needs (§63.3).
        tools: null,
        modelTools: null,
        instructions,
        // Relative paths mean what they mean to the agent that started it.
        ...(cwd ? { cwd } : {}),
      });
      const binding = await tx.doc(BindingDoc, child.id);
      for (const key of Object.keys(binding)) delete (binding as unknown as Record<string, unknown>)[key];
      binding.kind = study ? "study" : "workspace";
      binding.node = node;
      if (mode === "general") binding.general = true;
      binding.mounts = resolvedMounts.mounts;
      if (resolvedMounts.handedRefs.length) binding.handed = { by: callerNode, refs: resolvedMounts.handedRefs };
      if (Object.keys(resolvedMounts.sources).length) binding.mountSources = resolvedMounts.sources;
      binding.toolsOff = view.tools_off;
      // Whom to hand work to is told only to a unit that can hand work on (a study or a reading-only agent cannot).
      if (hands) {
        if (view.routing) binding.routing = view.routing;
        if (view.reports.length) binding.reports = view.reports;
        if (view.dispatchable?.length) binding.dispatchable = view.dispatchable;
        if (view.gated?.length) binding.gated = view.gated;
      }
      const bound = agent ? agent.capabilities : limits;
      if (bound) binding.limits = [...bound];
      if (callerBinding?.project) binding.project = callerBinding.project;
      if (replay) {
        for (const key of Object.keys(binding)) delete (binding as unknown as Record<string, unknown>)[key];
        Object.assign(binding, structuredClone(replay.execution.binding), { trial: true });
      }
      if (study) {
        binding.studyId = study.id;
        binding.studyKind = study.kind;
      }
      const unitUid = randomUUID();
      const unitInfo = await tx.doc(UnitInfoDoc, child.id);
      for (const key of Object.keys(unitInfo)) delete (unitInfo as unknown as Record<string, unknown>)[key];
      Object.assign(unitInfo, {
        uid: unitUid,
        name,
        parent: conversationKey(scope.self),
        title: args.title,
        depth,
        toolCalls: 0,
        maxToolCalls: args.budget?.tool_calls ?? DEFAULT_TOOL_CALLS,
        wallSeconds: args.budget?.wall_seconds ?? DEFAULT_WALL_SECONDS,
        allowanceRoot: site.root,
        identity,
        ...(model ? { execution: { model, thinking, instructions, extensions: extensions.map((entry) => entry.name), binding: JSON.parse(JSON.stringify(binding)), ...(cwd ? { cwd } : {}), ...(inheritedAt !== undefined ? { context: { conversation: conversationKey(scope.self), at: Number(inheritedAt) } } : {}), ...(decisions ? { decisions } : {}) } } : {}),
        root: site.root,
        ...(site.budgetRoot ? { budgetRoot: site.budgetRoot } : {}),
        ...(replay ? { replay: structuredClone(replay) } : {}),
        started: site.root,
        start: { request: structuredClone(args), ...(roleInstructions !== undefined ? { instructions: roleInstructions } : {}), ...(agent ? { agent: structuredClone(agent) } : {}), ...(limits ? { limits: [...limits] } : {}), above: structuredClone(above), view: structuredClone(view) },
        brief: { objective: args.objective, ...(args.deliverable ? { deliverable: args.deliverable } : {}), ...(args.returns ? { returns: args.returns } : {}), ...(handed.length ? { skills: handed.map((card) => ({ id: card.id, name: card.name })) } : {}), ...(given?.inputs.length ? { inputs: given.inputs } : {}) },
        ...(inputBinding ? { inputBinding } : {}),
        ...(scope.repair?.items.length ? { repairItems: scope.repair.items } : {}),
        organization: view.version,
        ...(handoff ? { handoff } : {}),
        ...(delegationMemoryRefs.length ? { delegationMemoryRefs } : {}),
        ...(handoffPayload.spilled ? { handoffPayload: JSON.parse(JSON.stringify(handoffPayload)) as JsonObject } : {}),
      } satisfies UnitInfo);
      const wrap = !served && user === scope.self && !replay && !args.silent && !args.member && !agent?.helper && studyKind !== "learning" &&
        Boolean((await tx.doc(ConversationsDoc)).items[conversationKey(scope.self)]);
      // Pi Durable forbids changing the source Plan document in a context-fork transaction. The durable Supervisor
      // repairs this link before its first model call, including a restart between the two commits.
      forkedDelegation = wrap && inheritedAt !== undefined;
      const record: UnitRecord = {
        title: args.title,
        mode,
        conversation: conversationKey(child.id),
        anchor: Number(anchor),
        status: "running",
        created: Date.now(),
        ran: { ms: 0, since: clock.now() },
        origin,
        reported: [],
        ...(study ? { studyId: study.id } : {}),
        ...(study && typeof args.study_request?.revises === "string" ? { revises: args.study_request.revises } : {}),
        ...(served ? { plan: served.plan, step: served.step, stepRevision } : {}),
        ...(attempt ? { attempt } : {}),
        ...(agent ? { agent: { id: agent.id, version: agent.version, name: agent.name, ...(agent.helper ? { helper: true as const } : {}) } } : {}),
        ...(args.member ? { member: true } : {}),
        ...(args.silent ? { silent: true } : {}),
        ...(args.replaces ? { replaces: args.replaces } : {}),
      };
      work.units[name] = record;
      if (wrap && !forkedDelegation) await linkDelegation(tx, scope.self, name, work.units[name]!, unitInfo, "running");
      added = true;
      await init?.(tx, child.id, name);
      const supervisor = Number(await tx.createTask(Supervisor, { unit: name, conversation: record.conversation, message, steer: false, ...(forkedDelegation ? { linkDelegation: true } : {}), ...(delegationMemoryRefs.length ? { delegationMemoryRefs } : {}) }, background));
      work.units[name]!.supervisor = supervisor;
      return { name, conversation: record.conversation, studyId: study?.id ?? null, supervisor, unitUid };
    }, context).then(async (started) => {
      const marked = forkedStep;
      if (marked || forkedDelegation) {
        await scope.commit(async (tx) => {
          if (forkedDelegation) {
            const unit = (await tx.doc(WorkDoc, scope.self)).units[started.name]!;
            await linkDelegation(tx, scope.self, started.name, unit, await tx.doc(UnitInfoDoc, conversationId(started.conversation)!), "running");
          }
          if (!marked) return;
          const step = (await tx.doc(PlanDoc, scope.self)).plans[marked.plan]?.steps.find((item) => item.id === marked.step);
          const unit = (await tx.doc(WorkDoc, scope.self)).units[marked.name];
          if (step && step.revision === marked.revision && !["dropped", "delivered", "partial"].includes(step.status) && unit?.status === "running") step.status = "running";
        }, context);
      }
      // Who handed what to whom, under the organization version the unit was held to; and, for a roster agent, its
      // definition and Playbook loaded. Recorded as the commit lands, before the unit can report back. Background work
      // the platform started (automatic learning) is not the organization's work and leaves no facts.
      const publicReceipt = { name: started.name, conversation: started.conversation, studyId: started.studyId };
      if (!added || args.silent || replay) return publicReceipt;
      facts.mounts({ ...site, conversation: started.conversation, node }, resolvedMounts.mounts, resolvedMounts.sources, agent?.version);
      facts.record({ ...site, kind: "dispatched", asset_id: "organization", version: view.version, detail: { unit: started.name, unit_conversation: started.conversation, ...("unitUid" in started && started.unitUid ? { unit_uid: started.unitUid } : {}), ...("supervisor" in started && started.supervisor !== undefined ? { run: started.supervisor } : {}), to: node, mode, ...(agent?.helper ? { helper: { id: agent.id, version: agent.version } } : agent ? { agent_version: agent.version } : {}), ...(started.studyId ? { study: started.studyId } : {}), ...(handed.length ? { handed: handed.map((card) => card.ref) } : {}) } });
      if (leading) facts.record({ ...site, conversation: started.conversation, node: callerNode, kind: "loaded", ...(leading.agentVersion ? { agent_version: leading.agentVersion } : {}), asset_id: leading.id, version: leading.version });
      // A package helper is loaded into the node it runs as, not an agent version of its own.
      if (agent?.helper) facts.record({ ...site, conversation: started.conversation, node, kind: "loaded", asset_id: agent.id, version: agent.version });
      else if (agent) {
        facts.record({ ...site, conversation: started.conversation, node: agent.id, kind: "loaded", agent_version: agent.version, asset_id: agent.id, version: agent.version });
        if (agent.playbook) facts.record({ ...site, conversation: started.conversation, node: agent.id, kind: "loaded", agent_version: agent.version, asset_id: agent.playbook.id, version: agent.playbook.version });
      }
      return publicReceipt;
    });
    // A study admitted for this start that no unit came to drive is cancelled, not left running.
    return await committed.catch(async (error: unknown) => {
      if (study?.admitted && !lookup(await scope.read.snapshot(WorkDoc, scope.self, context).catch(() => undefined))) {
        await engine.stop(study.id, "cancelled", "The work unit that was to run it did not start").catch(() => undefined);
      }
      throw error;
    });
  }

  async function unitOf(scope: WorkScope, name: string, context: Context) {
    const record = (await scope.read.snapshot(WorkDoc, scope.self, context))?.units[name];
    if (!record) throw new RequestError(`No work unit ${name} here; see work_status`);
    return { record, id: conversationId(record.conversation)! };
  }

  async function readablePlanOriginals(scope: WorkScope, binding: InputBinding, context: Context): Promise<ReadonlyMap<string, readonly MemoryExposureRef[]>> {
    const refs = [...new Set(binding.items.flatMap(item => item.adopted?.evidence ?? []))];
    const artifacts = refs.filter(artifactRef);
    const verified = artifacts.length ? await engine.evidenceIdentities(artifacts, { kind: "workspace" }, context.abortSignal) : [];
    const readable = new Map<string, readonly MemoryExposureRef[]>(
      verified.filter(item => item.status === "known").map(item => [item.reference, []]),
    );
    for (const ref of refs.filter(value => !artifactRef(value))) {
      try {
        const result = await publishedResult(scope, ref, context);
        if (result.file) {
          if (!deps.files) continue;
          deps.files.snapshotBytes(result.file);
        }
        readable.set(ref, result.memoryRefs);
      } catch (error) {
        if (!unavailableOriginal(error)) throw error;
      }
    }
    return readable;
  }

  /** Work grants and current Memory rights both apply to model/plan readers of an original.
   * W3-RQ2-P1-08: Partition parent delegationMemoryRefs vs child unit direct memoryRefs and validate each
   * strictly against its own originating conversation's scopes so a specialist's active agent-scoped memory
   * is NEVER falsely rejected against parent's currentReadable (and vice versa). */
  /** Validate every memory reference carried by a unit's publication against its owning scope pinned strictly
   * to the recipient's active `BindingDoc.project`, stamping `originScopes` on cross-scope specialist refs so
   * persisting them into recipient `MemoryExposureDoc` never causes false-positive parent wipes (W3-RQ3-P1-07/08). */
  function workMemoryCheck(read: DocumentReader, recipient: ConversationId, context: Context) {
    const cache = new Map<string, ReturnType<typeof fetchMemorySanitization>>();
    const readValidity = (binding: Binding | undefined, enabled: boolean, scopesOverride?: [string, string][]) => {
      const scopes = scopesOverride ?? scopesOf(binding);
      const key = `${enabled ? "1" : "0"}:${JSON.stringify(scopes)}`;
      let pending = cache.get(key);
      if (!pending) {
        pending = fetchMemorySanitization(engine, scopes, enabled);
        cache.set(key, pending);
      }
      return pending;
    };
    return async (unitId: ConversationId, publicationRefs?: readonly MemoryExposureRef[]): Promise<readonly MemoryExposureRef[]> => {
      if (publicationRefs?.length === 0) return [];
      const [source, info, recipientBinding, unitBinding, site] = await Promise.all([
        read.snapshot(MemoryExposureDoc, unitId, context),
        read.snapshot(UnitInfoDoc, unitId, context),
        read.snapshot(BindingDoc, recipient, context),
        read.snapshot(BindingDoc, unitId, context),
        factSite(read, recipient, context),
      ]);
      const enabled = deps.memoryEnabled?.(site.root) ?? true;
      const directRefs = workMemoryRefs(undefined, source);
      const delegationRefs = info?.delegationMemoryRefs ?? [];
      const refs = publicationRefs ?? mergeExposureRefs(delegationRefs, directRefs);
      if (!refs.length) return [];
      const infoParentConvId = info?.parent ? conversationId(info.parent) : undefined;
      const parentBinding =
        infoParentConvId !== undefined && infoParentConvId !== recipient
          ? await read.snapshot(BindingDoc, infoParentConvId, context)
          : recipientBinding;
      const recipientScopeKey = JSON.stringify(scopesOf(recipientBinding));
      const parentPinnedScopes = pinnedSpecialistScopes(parentBinding, recipientBinding);
      const unitPinnedScopes = pinnedSpecialistScopes(unitBinding, recipientBinding);
      const parentScopeKey = JSON.stringify(parentPinnedScopes);
      const unitScopeKey = JSON.stringify(unitPinnedScopes);
      const [parentSan, unitSan] = await Promise.all([
        readValidity(parentBinding, enabled, parentPinnedScopes),
        readValidity(unitBinding, enabled, unitPinnedScopes),
      ]);
      if (parentSan.lookupFailed || unitSan.lookupFailed || !enabled) {
        throw new RequestError("This work result is unavailable because a memory source it relied on is no longer valid. Request fresh work using current requirements.");
      }
      const originMap = new Map<string, Awaited<ReturnType<typeof fetchMemorySanitization>>>();
      originMap.set(parentScopeKey, parentSan);
      originMap.set(unitScopeKey, unitSan);
      for (const ref of refs) {
        if (!ref.originScopes?.length) continue;
        const rk = JSON.stringify(ref.originScopes);
        if (originMap.has(rk)) continue;
        const pinned = pinScopesToProject(ref.originScopes, recipientBinding?.project);
        originMap.set(rk, await readValidity(undefined, enabled, pinned));
      }
      const parentOpts = { ...parentSan, exposure: source, originSanitization: originMap };
      const unitOpts = { ...unitSan, exposure: source, originSanitization: originMap };
      // W3-RQ4-P1-01: Deduplicate scoped vs unscoped copies of the same (id, version) so parent active agent-scoped
      // memory stored with originScopes in specialist MemoryExposureDoc is never falsely rejected via unitOpts.
      const scopedByKey = new Set(
        refs.filter((r) => r.originScopes?.length).map((r) => `${r.id}@${r.version ?? ""}`),
      );
      const dedupedRefs = refs.filter(
        (r) => Boolean(r.originScopes?.length) || !scopedByKey.has(`${r.id}@${r.version ?? ""}`),
      );
      const unscopedDirectIds = new Set(directRefs.filter((r) => !r.originScopes?.length).map((r) => r.id));
      const unscopedDelegIds = new Set(delegationRefs.filter((r) => !r.originScopes?.length).map((r) => r.id));
      const knownInactive = (san: typeof parentSan, id: string) =>
        san.entries.some((e) => e.id === id && !e.active);
      const anyInvalid = dedupedRefs.some((ref) => {
        if (ref.originScopes?.length) {
          const rk = JSON.stringify(ref.originScopes);
          const originSan = originMap.get(rk);
          if (!originSan || originSan.lookupFailed) return true;
          return isExposureRefInvalid(ref, { ...originSan, exposure: source, originSanitization: originMap });
        }
        const isDirect = unscopedDirectIds.has(ref.id);
        const isDeleg = unscopedDelegIds.has(ref.id);
        if (isDirect && !isDeleg) return isExposureRefInvalid(ref, unitOpts);
        if (isDeleg && !isDirect) return isExposureRefInvalid(ref, parentOpts);
        if (isDirect && isDeleg) {
          if (knownInactive(parentSan, ref.id) || knownInactive(unitSan, ref.id)) return true;
          return isExposureRefInvalid(ref, parentOpts) && isExposureRefInvalid(ref, unitOpts);
        }
        // Legacy flat publication without breakdown: valid only if valid in recipient/parent or unit pinned scope.
        if (knownInactive(parentSan, ref.id) || knownInactive(unitSan, ref.id)) return true;
        return isExposureRefInvalid(ref, unitOpts) && isExposureRefInvalid(ref, parentOpts);
      });
      if (anyInvalid) {
        throw new RequestError("This work result is unavailable because a memory source it relied on is no longer valid. Request fresh work using current requirements.");
      }
      // Stamp pinned `originScopes` on specialist/foreign-agent refs (including isDirect&&isDeleg and legacy flat refs)
      // so recipient and sibling specialist `MemoryExposureDoc` validate them cleanly.
      return dedupedRefs.map((ref) => {
        if (ref.originScopes?.length) return ref;
        const isDirect = unscopedDirectIds.has(ref.id);
        const isDeleg = unscopedDelegIds.has(ref.id);
        if (isDirect && !isDeleg) {
          return unitScopeKey !== recipientScopeKey ? { ...ref, originScopes: unitPinnedScopes } : ref;
        }
        if (isDeleg && !isDirect) {
          return parentScopeKey !== recipientScopeKey ? { ...ref, originScopes: parentPinnedScopes } : ref;
        }
        // Ambiguous or legacy flat ref: stamp the owning scope where it validated cleanly.
        if (!isExposureRefInvalid(ref, parentOpts)) {
          return parentScopeKey !== recipientScopeKey ? { ...ref, originScopes: parentPinnedScopes } : ref;
        }
        if (!isExposureRefInvalid(ref, unitOpts)) {
          return unitScopeKey !== recipientScopeKey ? { ...ref, originScopes: unitPinnedScopes } : ref;
        }
        return ref;
      });
    };
  }

  function publicationMemoryCheck(read: DocumentReader, recipient: ConversationId, context: Context) {
    const check = workMemoryCheck(read, recipient, context);
    return (publication: Awaited<ReturnType<typeof readWorkResultPublication>>) =>
      check(conversationId(publication.conversation)!, publication.memoryRefs);
  }

  function validatePublicationMemory(
    read: DocumentReader,
    recipient: ConversationId,
    publication: Awaited<ReturnType<typeof readWorkResultPublication>>,
    context: Context,
  ): Promise<readonly MemoryExposureRef[]> {
    return publicationMemoryCheck(read, recipient, context)(publication);
  }

  async function publishedResult(scope: WorkScope, reference: string, context: Context) {
    // A returned file's reference names its publication and one file in it (§203.1 step 4).
    const fileRef = parseWorkFileRef(reference);
    const ref = fileRef ?? parseWorkResultRef(reference);
    if (!ref) throw new RequestError("Use an exact published work reference");
    const binding = await scope.read.snapshot(BindingDoc, scope.self, context);
    if (binding?.kind === "study") throw new RequestError("Read study evidence through its frozen source grants; a native work reference does not widen that scope");
    const info = await scope.read.snapshot(UnitInfoDoc, scope.self, context);
    // A grant of the publication covers its returned files; a grant of one file covers only that file.
    const named = (item: string) => item === reference || (fileRef !== undefined && item === fileRef.publication);
    const granted = (info?.inputBinding ? info.inputBinding.items.some(input => input.adopted?.evidence.some(named)) : info?.brief?.inputs?.some(input => input.evidence.some(named)))
      // A team member follows what its board shows it: a peer's returned file under the stage's grant.
      || (ref.owner !== String(scope.self) && deps.boardRefs !== undefined && (await deps.boardRefs(scope.read, scope.self, context)).some(named));
    if (ref.owner !== String(scope.self) && !granted && !(await inherited(scope, ref, context))) {
      // Registered user conversations can inspect workspace publications. A missing UnitInfo alone must not
      // make a raw/task-owned conversation a user, nor widen a delegated Work's declared input scope.
      const sourceUser = await userConversation(scope.read, conversationId(ref.owner)!, context);
      const user = binding?.kind === "workspace" && !info?.parent && await scope.commit(async tx => {
        const owner = await tx.conversation(scope.self);
        const conversations = await tx.doc(ConversationsDoc);
        return Boolean(owner && !owner.owner && conversations.items[String(scope.self)] && conversations.items[String(sourceUser)]);
      }, context);
      if (!user) throw new RequestError("That published result was not declared as an input to this work: a unit reads what its plan step's dependencies delivered, and a reference named in its brief or a message is not one of them; ask its starter to send what you need of it");
    }
    const publication = await readWorkResultPublication({ commit: scope.commit }, ref.owner, ref.entry, ref.unit, context);
    const memoryRefs = await validatePublicationMemory(scope.read, scope.self, publication, context);
    const file = fileRef ? publication.files[fileRef.file] : undefined;
    if (fileRef && !file) throw new RequestError("That published work result has no such returned file");
    return { ...ref, text: publication.text, status: publication.status, files: publication.files, memoryRefs, ...(file ? { file } : {}) };
  }

  /** Whether a publication is in the history this conversation was forked from: a fork holds that history, so what it
   * published reads as it did before the fork (§217: a replay from where reports arrived reads its members' results). */
  async function inherited(scope: WorkScope, ref: { owner: string; entry: number }, context: Context): Promise<boolean> {
    let id: ConversationId | undefined = scope.self;
    for (let depth = 0; id && depth <= MAX_NESTING; depth++) {
      const at: ConversationId = id;
      const parent = await scope.commit(async (tx) => (await tx.conversation(at))?.parent, context);
      if (!parent) return false;
      if (String(parent.conversationId) === ref.owner) return Number(parent.at) >= ref.entry;
      id = parent.conversationId;
    }
    return false;
  }

  async function pinWorkEvidence(scope: WorkScope, evidence: readonly string[], context: Context): Promise<string[]> {
    const refs: string[] = [];
    for (const rawValue of evidence) {
      const value = rawValue.trim();
      if (!value) continue;
      // W3-RQ9-P0-06: Always normalize via the single canonical normalizeUnitHandle() BEFORE splitting/matching
      // so `file://work:1/u1@5`, `file:work:1/u1@5`, `output:work:1/u1@5`, `./u1`, `file:u1`, and malformed
      // `file:work:1/u1`, `u1@5`, `1/u1@5`, or bare scheme tokens (`file`, `file://`) are handled uniformly & fail closed!
      const norm = normalizeUnitHandle(value);
      if (norm.invalidHandle || norm.malformedWorkRef) {
        throw new RequestError("The published work reference is malformed");
      }
      if (parseWorkResultRef(value) || parseWorkFileRef(value)) { await publishedResult(scope, value, context); refs.push(value); continue; }
      if (parseWorkResultRef(norm.stripped) || parseWorkFileRef(norm.stripped)) {
        await publishedResult(scope, norm.stripped, context);
        refs.push(norm.stripped);
        continue;
      }
      if (norm.workRef) {
        throw new RequestError("The published work reference is malformed");
      }
      if (!norm.localUnit) { refs.push(value); continue; }
      const local = norm.localUnit;
      if (!norm.explicitUnit) {
        const units = (await scope.read.snapshot(WorkDoc, scope.self, context))?.units ?? {};
        if (!units[local]) { refs.push(value); continue; }
      }
      const { record } = await unitOf(scope, local, context);
      const published = record.publications ?? [];
      if (published.length !== 1) throw new RequestError(`${value} has ${published.length} published results. Cite the exact work reference from its receipt or work_result; a mutable name cannot choose a version.`);
      const ref = workResultRef(String(scope.self), local, published[0]!);
      await publishedResult(scope, ref, context);
      refs.push(ref);
    }
    return refs;
  }

  function validateCandidateSchema(step: Step, id: string, contents: string, key: string): void {
    const schema = step.produces?.find(output => output.id === id)?.schema;
    if (!schema) return;
    try {
      const candidate = { value: JSON.parse(contents) };
      const validated = validateToolArguments({ name: "validate_plan_output", description: "Check a named JSON candidate", parameters: { type: "object", properties: { value: schema }, required: ["value"] } }, {
        type: "toolCall", id: key, name: "validate_plan_output", arguments: candidate,
      });
      if (!isDeepStrictEqual(validated, candidate)) throw new Error("The original required type coercion");
    } catch {
      throw new RejectedCandidate("invalid_schema", `The exact candidate for ${step.id}/${id} does not satisfy its JSON Schema`);
    }
  }

  async function checkAdoption(api: ToolExecutionApi, plan: Plan, step: Step, item: ItemAdoption, context: Context): Promise<string | undefined> {
    const scope = toolScope(api);
    const ref = item.ref;
    const units = (await api.snapshot(WorkDoc, api.conversationId, context))?.units ?? {};
    const serves = (unit: UnitRecord) => unit.plan === plan.id && unit.step === step.id && unit.stepRevision === step.revision;
    const delegated = step.assignee ? step.assignee.kind !== "self" : Object.values(units).some(serves);
    const alreadyAdopted = adoptedItems(step).find(previous => previous.id === item.id && previous.ref === ref);
    const schema = step.produces?.find(output => output.id === item.id)?.schema;
    const invalid = (message: string) => new RejectedCandidate("invalid_original", message);
    const current = Object.entries(units).findLast(([, unit]) => serves(unit) && !unit.takenBack && unit.status !== "discarded" && unit.status !== "stopped");
    const checkActor = async (unit: UnitRecord | undefined) => {
      if (!delegated || alreadyAdopted) return;
      if (!unit || (unit.status !== "done" && unit.status !== "blocked")) throw invalid(`Use a settled candidate from the current execution of ${plan.id}/${step.id}`);
      const info = await api.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, context);
      await admitContinuation(api, api.conversationId, unit, info, context);
      if (unit.studyId && (await engine.study(unit.studyId)).state !== "completed") throw invalid("The engine has not completed this Study's protocol");
    };
    if (artifactRef(ref)) {
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      const readScope = binding?.kind === "study" && binding.studyId ? { kind: "study" as const, study_id: binding.studyId } : { kind: "workspace" as const };
      const [identity] = await engine.evidenceIdentities([ref], readScope, context.abortSignal);
      if (identity?.status !== "known") throw invalid("Use an exact readable engine original");
      if (delegated && !alreadyAdopted) {
        const unit = current?.[1];
        await checkActor(unit);
        if (unit?.studyId) {
          const { labels } = await engine.evidenceLabels([ref]);
          if (unit.studyId !== labels[ref]?.study) throw invalid("Use an artifact from the Study that served this step");
        } else if (current && unit?.resultRef && unit.answerRef && deps.messages) {
          const original = await readWorkResultPublication(api, String(api.conversationId), unit.resultRef.entry, current[0], context);
          const seen = await deps.messages(conversationId(original.conversation)!, context, unit.answerRef.entry as EntryId);
          const evidence = evidenceOf(seen.filter(message => message.role === "toolResult" && !message.isError));
          if (!original.text.includes(ref) || !evidence.some(([handle]) => handle === ref)) throw invalid("Use an engine original read and returned by the current Work");
        } else {
          throw invalid("Use an engine original read and returned by the current Work");
        }
      }
      if (schema) throw new RejectedCandidate("invalid_schema", "Use a returned Work file or answer to satisfy a JSON Schema contract");
      return alreadyAdopted?.sourceUnit ?? (delegated ? current?.[0] : undefined);
    }
    try {
      if (ref.startsWith("output-")) {
        const exact = parseOutputPublicationRef(ref);
        if (delegated) throw invalid("A delegated step adopts an original returned by its own current Work");
        if (!exact || !deps.ownPublication) throw invalid("Read the published Output with output_read and use its exact output-id@publication-id reference");
        const messages = await deps.messages?.(api.conversationId, context) ?? [];
        if (!messages.some(message => message.role === "toolResult" && message.toolName === "output_read" && !message.isError && (message.details as { evidence_ref?: string } | undefined)?.evidence_ref === ref)) {
          throw invalid("Read the body of this exact Output publication with output_read before adopting it");
        }
        validateCandidateSchema(step, item.id, await deps.ownPublication(api.conversationId, exact, context), api.callId);
        return undefined;
      }
      const original = await publishedResult(scope, ref, context);
      if (original.status !== "done" && original.status !== "blocked") throw invalid("An adopted Work output needs a settled usable handback");
      if (delegated && !alreadyAdopted) {
        if (original.owner !== String(api.conversationId) || current?.[0] !== original.unit || current[1].resultRef?.entry !== original.entry) {
          throw invalid(`The original does not come from the current execution of ${plan.id}/${step.id}`);
        }
        await checkActor(current[1]);
      }
      const contents = original.file ? deps.files?.snapshotBytes(original.file).toString("utf8") : original.text;
      if (contents === undefined) throw invalid("The exact returned file is not readable in this workspace");
      validateCandidateSchema(step, item.id, contents, api.callId);
      return alreadyAdopted?.sourceUnit ?? (delegated ? original.unit : undefined);
    } catch (error) {
      if (error instanceof RejectedCandidate) throw error;
      if (error instanceof EngineError && ["output_missing", "publication_missing"].includes(error.code)) throw invalid(error.detail);
      if (unavailableOriginal(error)) throw invalid(error instanceof Error ? error.message : "The exact original is unreadable");
      throw error;
    }
  }

  /** A team member reports to the team's board, which takes its answers only while its stage runs: once the stage has
   * settled, more instructions from the lead or the user would reach nobody. More work is a new round. The team's own
   * stage assignments (reviews, revisions) are not refused. */
  async function refuseSettledMember(scope: WorkScope, name: string, context: Context) {
    const { record } = await unitOf(scope, name, context);
    if (record.member && ["done", "blocked", "failed", "timed_out"].includes(record.status)) {
      throw new RequestError(`${name} is a team member whose stage has settled: what it does now would reach nobody. For more work, start a new round with team_stage${record.studyId ? "; a finished study cannot be resumed" : ""}.`);
    }
  }

  /** Deliver more instructions or the answer to an open question; a paused study resumes first. */
  async function sendToUnit(scope: WorkScope, name: string, text: string, steer: boolean, context: Context, mark?: (tx: Tx) => Promise<void>, expectedQuestion?: number, from: Source = "parent", additional?: { tool_calls: number; wall_seconds?: number }, skip = false) {
    requireWorkDispatchScope(await scope.read.snapshot(BindingDoc, scope.self, context));
    const { record, id } = await unitOf(scope, name, context);
    const checkClosed = (current: UnitRecord) => {
      if (current.status !== "stopped" && current.status !== "discarded") return;
      // What the user is told rests on this: a unit already gone has nothing to pause or stop (C1 on r44: told this,
      // the assistant reported the team paused).
      throw new RequestError(`${name} was ${current.status === "stopped" ? "cancelled" : "discarded"} earlier: nothing of it is running, so there is nothing to pause or stop, and the user is told so as it is. For more of that work, start a new unit.`);
    };
    checkClosed(record);
    const info = await scope.read.snapshot(UnitInfoDoc, id, context);
    const setting = await admitContinuation(scope.read, scope.self, record, info, context);
    const grant = additional ? (await factSite(scope.read, scope.self, context)).root : undefined;
    const checkGrant = (unit: UnitRecord, current: UnitInfo | undefined) => {
      if (!grant) return;
      if (!["done", "blocked", "failed", "timed_out"].includes(unit.status)) throw new RequestError("Additional work needs a settled unit; its current assignment keeps its budget");
      if (grant === (current?.allowanceRoot ?? current?.root)) throw new RequestError("A call allowance can be added only once for a new user request, not for retries of the same request");
    };
    checkGrant(record, info);
    if (expectedQuestion !== undefined && (!info?.question || info.question.answered || info.question.id !== expectedQuestion)) throw new RequestError("This question changed or was already answered. Read the current question before answering again.");
    if (record.studyId) {
      const study = await engine.study(record.studyId);
      // Terminal Studies retain their existing evidence and report-inspection tools without reopening measurement.
      if (study.state === "paused" || study.state === "pending") await engine.begin(record.studyId, info?.identity ?? {});
    }
    const question = info?.question && !info.question.answered ? info.question : undefined;
    const decidingUser = from === "user" && question ? await userConversation(scope.read, scope.self, context) : undefined;
    if (skip && !question) throw new RequestError("There is no open question to skip");
    const message = question
      ? question.relayed
        ? skip
          ? `The user skipped the question your unit ${question.relayed} asked ("${question.text}"). Pass that on to ${question.relayed} with work_send.`
          : `Answer to the question your unit ${question.relayed} asked ("${question.text}"): ${text}. Pass it on to ${question.relayed} with work_send.`
        : skip ? skippedAnswer(question) : `Answer to your question "${question.text}": ${text}`
      : text;
    const sendDelegationRefs = from === "parent" ? await captureDelegationMemoryRefs(scope.read, scope.self, grant ?? info?.root, context) : [];
    const apply = (recordMode?: DecisionRecorder) => scope.commit(async (tx) => {
      const unit = (await tx.doc(WorkDoc, scope.self)).units[name]!;
      const currentInfo = await tx.doc(UnitInfoDoc, id);
      checkClosed(unit);
      await confirmContinuation(tx, scope.self, unit, currentInfo, setting);
      if (unit.step) {
        const plan = (await tx.doc(PlanDoc, scope.self)).plans[unit.plan ?? ""];
        const step = plan?.steps.find(item => item.id === unit.step);
        if (step?.status === "blocked") step.status = "running";
      }
      // A message landing while a requested stop is still taking effect would queue behind the run being aborted and
      // never be taken up (B01); it waits until the stop has settled.
      if (unit.control && unit.status !== "paused") throw new RequestError(`${name}'s ${unit.control === "pause" ? "pause" : "cancellation"} is still taking effect; ${unit.control === "pause" ? "resume or message it once it shows paused" : "it cannot be given more work"}.`);
      const previous_status = unit.status;
      checkGrant(unit, currentInfo);
      if (additional && grant) {
        currentInfo.maxToolCalls += additional.tool_calls;
        if (additional.wall_seconds !== undefined) currentInfo.wallSeconds = additional.wall_seconds;
        currentInfo.allowanceRoot = grant;
        currentInfo.root = grant;
      }
      if (question) {
        const current = currentInfo.question;
        if (!current || current.answered || current.id !== question.id) throw new RequestError("This question changed or was already answered. Read the current question before answering again.");
        current.answered = true;
        // The user's own answer is kept where it was given and on the asker's copy of a relayed question (§139), as a
        // platform decision is; a coordinator passing it down writes nothing new.
        if (from === "user") {
          const decided: Decided = { by: "user", choice: skip ? "Skipped" : text, at: Date.now(), ...(skip ? { skipped: true as const } : {}) };
          current.decided = decided;
          const [askerKey, askedId] = current.relayed && current.origin ? current.origin.split("#") : [];
          const asker = askerKey ? conversationId(askerKey) : undefined;
          if (decidingUser !== undefined && current.plan && recordMode) {
            await settlePlanAnswer(tx, id, decidingUser, current, text, skip, recordMode);
          }
          if (asker && asker !== id) {
            const first = await tx.doc(UnitInfoDoc, asker);
            if (first.question && String(first.question.id) === askedId && !first.question.answered) {
              first.question.decided = decided;
              if (decidingUser !== undefined && first.question.plan && recordMode) {
                await settlePlanAnswer(tx, asker, decidingUser, first.question, text, skip, recordMode);
              }
            }
          }
        }
      }
      unit.status = "running";
      counting(unit, clock.now());
      delete unit.control;
      delete unit.controlBy;
      delete unit.pausedBy;
      await mark?.(tx);
      if (sendDelegationRefs.length) {
        currentInfo.delegationMemoryRefs = mergeExposureRefs(currentInfo.delegationMemoryRefs, sendDelegationRefs);
      }
      const effectiveDelegationRefs = mergeExposureRefs(currentInfo.delegationMemoryRefs, sendDelegationRefs);
      const supervisor = Number(await tx.createTask(
        Supervisor,
        { unit: name, conversation: record.conversation, message, steer, from, ...(effectiveDelegationRefs.length ? { delegationMemoryRefs: effectiveDelegationRefs } : {}) },
        { ownership: { kind: "conversation" }, background: true },
      ));
      unit.supervisor = supervisor;
      return { previous_status, resumed: previous_status === "paused", unit_conversation: record.conversation, title: unit.title, mode: unit.mode, supervisor };
    }, context);
    const effect = decidingUser === undefined ? await apply() : await deps.commitDecisionMode(conversationKey(decidingUser), apply, context);
    await recordContinuationDispatch(scope.read, scope.self, name, effect.unit_conversation, effect.mode, effect.supervisor, context);
    // A pause reached everything below the unit; its resume reaches the same (§59), a team's stage settle included.
    if (effect.resumed) {
      await resumeNested(scope, id, context);
      if (record.mode === "team") await deps.teamResumed?.(scope, id, context);
    }
    const { supervisor: _supervisor, ...publicEffect } = effect;
    return publicEffect;
  }

  /** Record a follow-up/resumed execution of an existing unit so `work_facts.activity()` transitions `working`
   * accurately without inflating unit count or letting stale older-run returns overwrite the newer run (CX-RA-X3-RESUME). */
  async function recordContinuationDispatch(read: DocumentReader, parent: ConversationId, name: string, unit: string, mode: UnitRecord["mode"], run: number, context: Context) {
    const unitRecord = (await read.snapshot(WorkDoc, parent, context))?.units[name];
    const binding = await read.snapshot(BindingDoc, conversationId(unit)!, context);
    if (unitRecord?.silent || binding?.trial) return;
    const site = await factSite(read, parent, context);
    const info = await read.snapshot(UnitInfoDoc, conversationId(unit)!, context);
    const root = info?.root ?? site.root;
    const to = binding?.node ?? unitRecord?.agent?.id ?? site.node;
    facts.record({
      ...site,
      root,
      kind: "dispatched",
      asset_id: "organization",
      detail: {
        unit: name,
        unit_conversation: unit,
        ...(info?.uid ? { unit_uid: info.uid } : {}),
        run,
        continued: true,
        to,
        mode,
        ...(unitRecord?.agent?.helper ? { helper: { id: unitRecord.agent.id, version: unitRecord.agent.version } } : unitRecord?.agent ? { agent_version: unitRecord.agent.version } : {}),
        ...(unitRecord?.studyId ? { study: unitRecord.studyId } : {}),
      },
    });
  }

  /** Stop a unit with everything it started; its computation is interrupted by the abort. */
  /** A unit's word back to its starter as a fact, which the agents' record counts. Background work the platform started
   * (automatic learning) and a trial's are not the organization's work: no facts of them. */
  async function recordReturn(read: DocumentReader, parent: ConversationId, name: string, unit: string, status: UnitStatus, context: Context, run?: number) {
    const unitRecord = (await read.snapshot(WorkDoc, parent, context))?.units[name];
    if (unitRecord?.silent || (await read.snapshot(BindingDoc, conversationId(unit)!, context))?.trial) return;
    const site = await factSite(read, parent, context);
    const info = await read.snapshot(UnitInfoDoc, conversationId(unit)!, context);
    const root = info?.root ?? site.root;
    const effectiveRun = run ?? unitRecord?.supervisor;
    facts.record({ ...site, root, kind: "returned", detail: { unit: name, unit_conversation: unit, ...(info?.uid ? { unit_uid: info.uid } : {}), status, ...(effectiveRun !== undefined ? { run: effectiveRun } : {}) } });
  }

  async function stopUnit(scope: WorkScope, name: string, mode: "pause" | "cancel", context: Context, pausedBy?: UnitRecord["pausedBy"], by?: "user") {
    const { record, id } = await unitOf(scope, name, context);
    // Request and ownership land together before abort. A later explicit pause can take ownership without a late
    // Plan-pause settlement taking it back; cancellation cannot be weakened to a pause.
    const terminalState = await scope.commit(async (tx) => {
      const unit = (await tx.doc(WorkDoc, scope.self)).units[name]!;
      if (unit.status === "stopped" || unit.status === "discarded") return unit.status;
      if (unit.control === "cancel" && mode === "pause") throw new RequestError(`${name} already has a cancellation request; it cannot be changed to a pause. Retry cancellation if it has not stopped.`);
      if (["done", "blocked", "failed", "timed_out"].includes(unit.status)) {
        throw new RequestError(`${name} already finished (${unit.status.replace("_", " ")}): nothing of it is running, so there is nothing to pause or cancel, and the user is told so as it is. Its result stands; work_result reads it.`);
      }
      unit.control = mode;
      if (by) unit.controlBy = by;
      else delete unit.controlBy;
      if (mode === "pause" && pausedBy) unit.pausedBy = pausedBy;
      else delete unit.pausedBy;
      return null;
    }, context);
    if (terminalState) return terminalState;
    await (await scope.conversation(id, context))?.abort(context, { background: true });
    if (record.studyId) await engine.stop(record.studyId, mode === "pause" ? "paused" : "cancelled", "Stopped by request");
    await stopNested(scope, id, mode, context);
    let notifyOutputs = false;
    const settledStop = await scope.commit(async (tx) => {
      const work = await tx.doc(WorkDoc, scope.self);
      const unit = work.units[name]!;
      if (unit.control !== mode) throw new RequestError(`${name}'s ${mode} request was superseded; its current control is ${unit.control ?? "none"} and its state is ${unit.status}.`);
      unit.status = mode === "pause" ? "paused" : "stopped";
      if (!unit.member && !unit.silent && Boolean((await tx.doc(ConversationsDoc)).items[conversationKey(scope.self)])) {
        work.outputsRevision = (work.outputsRevision ?? 0) + 1;
        notifyOutputs = true;
      }
      await blockInterruptedStep(tx, scope.self, unit, work.units);
      return { status: unit.status, supervisor: unit.supervisor };
    }, context);
    const status = settledStop.status;
    if (notifyOutputs) deps.onOutputsChanged?.(scope.self);
    // A paused or waiting_input unit has no active supervisor run to settle, and a cancelled running unit's supervisor
    // may abort before `decide`, so record the return here with its supervisor run ID (idempotent via work_facts dedup).
    if (record.status === "paused" || record.status === "waiting_input" || status === "stopped") await recordReturn(scope.read, scope.self, name, record.conversation, status, context, settledStop.supervisor);
    return status;
  }

  /** A step cannot still be executing after all its assigned work has ended unsuccessfully. Completion remains the
   * coordinating agent's decision after reading the result; a stale revision never changes the newer plan. */
  async function blockInterruptedStep(tx: Tx, parent: ConversationId, unit: UnitRecord, units: Record<string, UnitRecord>) {
    if (!unit.step || !["stopped", "failed", "timed_out", "blocked"].includes(unit.status)) return;
    if (Object.values(units).some((other) => other !== unit && other.plan === unit.plan && other.step === unit.step && other.stepRevision === unit.stepRevision && ["running", "waiting_input", "paused"].includes(other.status))) return;
    const step = (await tx.doc(PlanDoc, parent)).plans[unit.plan ?? ""]?.steps.find((item) => item.id === unit.step);
    if (step?.status === "running" && step.revision === unit.stepRevision) step.status = "blocked";
  }

  /**
   * The abort reaches a unit's own units' conversations, but not their studies or their records: their supervisors end
   * aborted without settling. Settle both here, as the same request. A pause leaves a unit already paused on its own as
   * it is, and marks the ones it pauses, so that resuming the work above resumes exactly those.
   */
  async function stopNested(scope: NestedScope, unit: ConversationId, mode: "pause" | "cancel", context: Context): Promise<void> {
    const units = Object.entries((await scope.read.snapshot(WorkDoc, unit, context))?.units ?? {});
    for (const [name, child] of units) {
      if (!["running", "waiting_input", "paused"].includes(child.status)) continue;
      if (mode === "pause" && child.status === "paused") continue;
      if (child.studyId) {
        await engine.stop(child.studyId, mode === "pause" ? "paused" : "cancelled", "Its parent unit was stopped").catch((error: unknown) => {
          if (!(error instanceof EngineError)) throw error;
        });
      }
      await stopNested(scope, conversationId(child.conversation)!, mode, context);
      await scope.commit(async (tx) => {
        const work = await tx.doc(WorkDoc, unit);
        const record = work.units[name]!;
        record.control = mode;
        record.status = mode === "pause" ? "paused" : "stopped";
        if (mode === "pause") record.pausedBy = "parent";
        else delete record.pausedBy;
        settled(record, clock.now());
        await blockInterruptedStep(tx, unit, record, work.units);
        return undefined;
      }, context);
      // Settled here rather than by its own supervisor, so its word back is recorded here too.
      await recordReturn(scope.read, unit, name, child.conversation, mode === "pause" ? "paused" : "stopped", context, child.supervisor);
    }
  }

  /** Resume a paused unit where the pause found it, for the platform (a plan's resume, or the work above it resumed):
   * its study begins again; one that was waiting for an answer waits again with its question open, since the platform's
   * resume is no answer; any other is handed `message` by a supervisor in the conversation that started it. What the
   * pause reached below it resumes too (§59). */
  async function resumeUnit(scope: NestedScope, parent: ConversationId, name: string, message: string, context: Context): Promise<void> {
    const record = (await scope.read.snapshot(WorkDoc, parent, context))?.units[name];
    if (record?.status !== "paused") return;
    const id = conversationId(record.conversation)!;
    const info = await scope.read.snapshot(UnitInfoDoc, id, context);
    const setting = await admitContinuation(scope.read, parent, record, info, context);
    if (record.studyId) {
      const study = await engine.study(record.studyId);
      if (study.state === "paused" || study.state === "pending") await engine.begin(record.studyId, info?.identity ?? {});
    }
    const waiting = info?.question !== undefined && !info.question.answered;
    let resumed: { waiting: true; supervisor: number | undefined } | { waiting: false; supervisor: number } | undefined;
    await scope.commit(async (tx) => {
      const unit = (await tx.doc(WorkDoc, parent)).units[name]!;
      if (unit.status !== "paused") return undefined;
      await confirmContinuation(tx, parent, unit, await tx.doc(UnitInfoDoc, id), setting);
      delete unit.control;
      delete unit.controlBy;
      delete unit.pausedBy;
      if (waiting) {
        unit.status = "waiting_input";
        resumed = { waiting: true, supervisor: unit.supervisor };
        return undefined;
      }
      unit.status = "running";
      counting(unit, clock.now());
      const supervisor = Number(await tx.createTask(
        Supervisor,
        { unit: name, conversation: record.conversation, message, steer: false, from: "platform" },
        { ownership: { kind: "conversation" }, conversationId: parent, background: true },
      ));
      unit.supervisor = supervisor;
      resumed = { waiting: false, supervisor };
      return undefined;
    }, context);
    if (resumed) {
      if (resumed.waiting) await recordReturn(scope.read, parent, name, record.conversation, "waiting_input", context, resumed.supervisor);
      else await recordContinuationDispatch(scope.read, parent, name, record.conversation, record.mode, resumed.supervisor, context);
    }
    await resumeNested(scope, id, context);
    if (record.mode === "team" && !waiting) await deps.teamResumed?.(scope, id, context);
  }

  /** Resume what a pause of the work above paused, down the tree. A unit paused on its own stays paused. */
  async function resumeNested(scope: NestedScope, unit: ConversationId, context: Context): Promise<void> {
    const units = Object.entries((await scope.read.snapshot(WorkDoc, unit, context))?.units ?? {});
    for (const [name, child] of units) {
      if (child.status === "paused" && child.pausedBy === "parent") await resumeUnit(scope, unit, name, "The work above you was resumed: continue from where you stopped.", context);
    }
  }

  const send = defineTool({
    name: "work_send",
    description:
      "Send this conversation's unit more instructions or an answer; a paused unit resumes. A message never " +
      "pauses, stops or cancels a unit, whatever it says: that is work_stop, and a unit is paused only once work_stop " +
      "paused it. steer joins its " +
      "current work at the next step (use it to correct direction); otherwise it waits until the current answer. New " +
      "work, such as another node of a plan, is a new unit started on that node with work_start: it starts from what the " +
      "node's dependencies delivered, and the plan shows who did it. A completed study can inspect its own existing evidence, run deterministic account audits and revise " +
      "its report; it cannot run new experiments or change the frozen setup. The unit's tool allowance stays cumulative. " +
      "For a new user request, budget can explicitly add a finite call allowance to a settled unit once; it cannot extend " +
      "running work or retries of the same request. Without budget nothing is added. A work reference written in the message is not " +
      "the unit's to read: it reads only what its plan step's dependencies delivered, so put what it needs from other work in the message itself. " +
      "The unit reports back again.",
    parameters: Type.Object({
      unit: Type.String(),
      message: Type.String({ minLength: 1, maxLength: 12000 }),
      steer: Type.Optional(Type.Boolean()),
      question_id: Type.Optional(Type.Integer({ minimum: 1, description: "When answering a question, its current id from work_status" })),
      budget: Type.Optional(Type.Object({ tool_calls: callAllowance, wall_seconds: budget.properties.wall_seconds }, { additionalProperties: false, description: "Additional direct tool calls for this new user request; wall_seconds bounds this new assignment. Previously used calls remain recorded." })),
    }),
    execute: async (args, api, context) => {
      await refuseSettledMember(toolScope(api), args.unit, context);
      // W3-Q-P2-01: Spill oversized work_send messages (>4,096 code points or >12 KiB UTF-8) to immutable handoff artifacts.
      let outgoing = args.message;
      let spilledRef: { handle: string; sha256: string; codePoints: number; bytes: number } | undefined;
      if (deps.files) {
        const spilled = await spillOversizedHandoff(args.message, (content) => `artifact:${deps.files!.store(content)}`);
        if (spilled.spilled) {
          spilledRef = { handle: spilled.handle, sha256: spilled.sha256, codePoints: spilled.codePoints, bytes: spilled.bytes };
          outgoing = `[Follow-up instructions spilled to immutable artifact: handle=${spilled.handle} sha256=${spilled.sha256} codePoints=${spilled.codePoints} bytes=${spilled.bytes}. Call handoff_read with handle="${spilled.handle}" to read the full instructions verbatim; never assume truncation.]`;
        }
      }
      const effect = await sendToUnit(toolScope(api), args.unit, outgoing, args.steer === true, context, undefined, args.question_id, "parent", args.budget);
      const target = `${args.unit} (${effect.mode}, ${JSON.stringify(effect.title)})`;
      const action = effect.resumed ? `Resumed ${target} from pause and queued the instructions.` : `Queued instructions for ${target}.`;
      return { output: [{ type: "text", text: `${action}${args.budget ? ` Added ${args.budget.tool_calls} calls for this new request; prior use is retained.` : ""}` }], details: { unit: args.unit, ...effect, ...(spilledRef ? { handoff_spilled: spilledRef } : {}), ...(args.budget ? { additional_budget: args.budget } : {}) } };
    },
  });

  const stop = defineTool({
    name: "work_stop",
    description:
      "Stop a unit now, with everything it started. pause keeps it resumable: work_send continues it from where " +
      "it stopped; cancel ends it and its study for good.",
    parameters: Type.Object({
      unit: Type.String(),
      mode: Type.Union([Type.Literal("pause"), Type.Literal("cancel")]),
    }),
    execute: async (args, api, context) => {
      const status = await stopUnit(toolScope(api), args.unit, args.mode, context);
      const notice = status === "discarded" || status === "stopped" && args.mode === "pause"
        ? `${args.unit} is already ${status}; no running work was changed.`
        : `Stopped ${args.unit} (${args.mode}).`;
      return { output: [{ type: "text", text: notice }], details: { unit: args.unit, status } };
    },
  });

  const status = defineTool({
    name: "work_status",
    description: "List this conversation's work units, state, plan, study, call allowance and running intervals. Summed unit intervals include parallel overlaps. The team view carries its shared wall-clock allowance.",
    parameters: Type.Object({}),
    execute: async (_args, api, context) => {
      const { root } = await factSite(api, api.conversationId, context);
      const used = { root, now: clock.now(), experiments: async (study: string) => (await engine.study(study)).experiments };
      const [binding, exposure] = await Promise.all([
        api.snapshot(BindingDoc, api.conversationId, context),
        api.snapshot(MemoryExposureDoc, api.conversationId, context),
      ]);
      const enabled = deps.memoryEnabled?.(root) ?? true;
      const [validity, originSanitization] = await Promise.all([
        fetchMemorySanitization(engine, scopesOf(binding), enabled, exposure),
        resolveOriginSanitizations(engine, binding, enabled, exposure),
      ]);
      const { taintedUnitNames } = await computeTaintedDerivedArtifacts(
        api,
        api.conversationId,
        { ...validity, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
        context,
        engine,
      );
      return { output: [{ type: "text", text: await activeWork(api, api.conversationId, context, true, used, taintedUnitNames) }] };
    },
  });

  // A reader, not a dump: the overview says what there is; each section is read on its own, in pages.
  const result = defineTool({
    name: "work_result",
    description:
      "Read a unit's result. Without section: an overview (status, plan steps, what each section holds). Sections: answer (the full text published with its outcome status), plan (steps with their deliveries), team (host status, recorded selection reasons and current-round originals with their stages: selected proposal, peer reviews and other results), deliveries (the study's delivered steps with evidence, paged by offset/limit), study (the current study record). Text sections support exact offset pages, one-based from_line/to_line, and literal keyword with context. A work:owner/unit@entry reference reads its immutable published handback directly; a work:owner/unit@entry#file=N reference reads one file it returned, at the exact version handed back. Another unit may read only exact references in its declared dependency inputs, or published in the conversation history it was started with: a declared result covers its returned files, a declared file only that file. Local names remain local. Native answer_entry selects a separate original native message.",
    parameters: Type.Object({
      unit: Type.String({ description: "A local unit name, or the complete work:owner/uN@entry reference, or one of its work:owner/uN@entry#file=N returned files, supplied in declared inputs; retain the work: prefix." }),
      section: Type.Optional(Type.Union([Type.Literal("answer"), Type.Literal("plan"), Type.Literal("team"), Type.Literal("deliveries"), Type.Literal("study")])),
      answer_entry: Type.Optional(Type.Integer({ minimum: 1, description: "With section answer, read this unit's exact previously published native answer entry. A receipt names it; later work does not replace that original." })),
      ...textReadFields,
    }),
    execute: async (args, api, context) => {
      let memoryRefs: readonly MemoryExposureRef[] = [];
      const reply = async (body: JsonObject) => {
        const supplied = typeof body.text === "string" && body.text.length > 0 || Array.isArray(body.hits) && body.hits.length > 0;
        if (memoryRefs.length) {
          const { root } = await factSite(api, api.conversationId, context);
          await api.commit(async tx => {
            addDirectMemoryExposure(await tx.doc(MemoryExposureDoc, api.conversationId), root, memoryRefs);
          }, context);
        }
        // W3-Q-P0-05 / W3-RQ2-P1-06 / W3-RQ4-P1-05: Record cryptographic ReadReceipts for NON-OVERVIEW work_result reads
        // preserving exact offset/endOffset/total/nextOffset pagination so partial/overview reads never forge complete coverage.
        // Never credit bare `args.unit` on non-answer sections such as `section="plan"` (use `${args.unit}:${section}`).
        const serialized = JSON.stringify(body);
        const sectionArg = args.section as string | undefined;
        const unitHandle =
          sectionArg && sectionArg !== "answer" ? `${args.unit}:${sectionArg}` : args.unit;
        const readHandles = [
          typeof body.evidence_ref === "string" && (!sectionArg || sectionArg === "answer")
            ? body.evidence_ref
            : "",
          unitHandle,
        ].filter(Boolean);
        const isOverviewCall = sectionArg === "overview" || (!supplied && typeof body.text !== "string");
        if (readHandles.length > 0 && !isOverviewCall && typeof body.text === "string" && body.text.length > 0) {
          const off = typeof body.offset === "number" ? body.offset : 0;
          const total =
            typeof body.total === "number"
              ? body.total
              : typeof body.total_chars === "number"
                ? body.total_chars
                : typeof body.length === "number"
                  ? body.length
                  : off + body.text.length;
          const rawNext = typeof body.next_offset === "number" ? body.next_offset : null;
          const endOffset = off + body.text.length;
          const exhausted = rawNext === null && endOffset >= total;
          const complete = off === 0 && exhausted;
          const nextOff = exhausted ? null : (rawNext ?? endOffset);
          await recordReviewRead(api, readHandles, body.text, context, {
            offset: off,
            endOffset,
            total,
            nextOffset: nextOff,
            complete,
            isOverview: false,
          }).catch(() => undefined);
        }
        return { output: [{ type: "text" as const, text: serialized }], details: { unit: typeof body.unit === "string" ? body.unit : args.unit, ...(supplied && typeof body.evidence_ref === "string" ? { evidence_ref: body.evidence_ref } : {}) } };
      };
      const listed = (publication: string, files: readonly WorkFile[]) => files.map((file, index) => ({ reference: workFileRef(publication, index), name: file.name, role: file.role, bytes: file.bytes }));
      if (parseWorkFileRef(args.unit)) {
        if (args.answer_entry !== undefined || args.section !== undefined) throw new RequestError("A returned file reference reads that file only");
        if (!deps.files) throw new RequestError("Returned files are not readable in this workspace");
        const source = await publishedResult(toolScope(api), args.unit, context);
        memoryRefs = source.memoryRefs;
        const file = source.file!;
        const text = storedText(deps.files, file);
        const meta = { unit: source.unit, evidence_ref: args.unit, file: { name: file.name, role: file.role, bytes: file.bytes, sha256: file.sha256, producer: file.producer } };
        return reply(text === undefined ? { ...meta, note: "Binary content is not shown as text; deliver it with output_submit" } : readText(text, args, meta));
      }
      const exact = parseWorkResultRef(args.unit);
      if (exact) {
        if (args.answer_entry !== undefined || args.section !== undefined && args.section !== "answer") throw new RequestError("A published work reference reads its handed answer only; native answer_entry is a different original");
        const source = await publishedResult(toolScope(api), args.unit, context);
        memoryRefs = source.memoryRefs;
        return reply(readText(source.text, args, { unit: source.unit, section: "answer", evidence_ref: args.unit, status: source.status, ...(source.files.length ? { files: listed(args.unit, source.files) } : {}) }));
      }
      const scope = toolScope(api);
      const { record, id } = await unitOf(scope, args.unit, context);
      if (args.answer_entry !== undefined || args.section !== "answer" || !record.resultRef) {
        memoryRefs = await workMemoryCheck(scope.read, scope.self, context)(id);
      }
      const [plan, info] = await Promise.all([api.snapshot(PlanDoc, id, context), api.snapshot(UnitInfoDoc, id, context)]);
      const planText = renderPlans(plan);
      const study = record.studyId ? await engine.study(record.studyId) : undefined;
      const deliveries = ((study?.answer as JsonObject | null | undefined)?.deliveries ?? []) as JsonObject[];
      if (args.answer_entry !== undefined && args.section !== "answer") throw new RequestError("An answer entry reads only the answer section");
      const entry = args.answer_entry ?? record.answerRef?.entry;
      if (entry !== undefined && !record.reported.includes(entry)) throw new RequestError("That entry is not a published answer from this work unit");
      const reference = record.resultRef ? workResultRef(String(api.conversationId), args.unit, record.resultRef.entry) : undefined;
      const publication = reference && args.answer_entry === undefined ? await publishedResult(toolScope(api), reference, context) : undefined;
      if (publication) memoryRefs = publication.memoryRefs;
      const answer = publication?.text ?? (entry === undefined ? info?.answer ?? record.summary ?? "" : await deps.readOriginalAnswer(String(id), entry, context));
      // A unit at work has no answer yet: say so, rather than an empty page the agent would keep reading.
      if (args.section === "answer" && !answer && ["running", "waiting_input", "paused"].includes(record.status)) {
        return reply({ unit: args.unit, section: "answer", status: record.status, note: `${args.unit} has not answered yet (${record.status.replace("_", " ")}). Its report arrives here as a message when it is done: continue with other work or end your turn.` });
      }
      if (args.section === "answer" || args.section === "plan" || args.section === "team") {
        const text = args.section === "answer" ? answer : args.section === "plan" ? planText : await deps.teamRecord?.(api, id, context) ?? "";
        return reply(readText(text, args, { unit: args.unit, section: args.section, ...(args.section === "answer" && publication ? { evidence_ref: reference!, status: publication.status, ...(publication.status !== record.status ? { current_status: record.status } : {}) } : args.section === "answer" && entry !== undefined ? { answer_entry: entry } : {}) }));
      }
      if (args.keyword !== undefined || args.from_line !== undefined || args.to_line !== undefined) throw new RequestError("Keyword and line selection read the answer, plan or team section");
      if (args.section === "deliveries") {
        const from = args.offset ?? 0;
        const to = from + (args.limit ?? 10);
        return reply({ unit: args.unit, section: "deliveries", total: deliveries.length, next_offset: to < deliveries.length ? to : null, items: JSON.parse(fitResult(deliveries.slice(from, to) as JsonValue).text) });
      }
      if (args.section === "study") return { ...await reply({}), output: [{ type: "text" as const, text: fitResult((study ?? null) as JsonValue).text }] };
      return reply({
        unit: args.unit,
        title: record.title,
        status: record.status,
        ...(reference ? { evidence_ref: reference } : {}),
        ...(reference && publication?.files.length ? { files: listed(reference, publication.files) } : {}),
        ...(info ? { budget: { used_calls: info.toolCalls, allowed_calls: info.maxToolCalls, seconds_per_assignment: info.wallSeconds } } : {}),
        ...(record.studyId ? { study_id: record.studyId, study_state: study?.state ?? null } : {}),
        steps: openPlans(plan).flatMap((own) => own.steps.filter((step) => step.status !== "dropped").map((step) => ({ plan: own.id, id: step.id, title: step.title, status: step.status }))),
        sections: { answer: `${answer.length} characters (the full original, including any preview omissions)`, plan: `${planText.length} characters`, ...(record.mode === "team" ? { team: "host status and measurement, recorded selection reasons, and current-round proposal/review originals with their stages" } : {}), deliveries: `${deliveries.length} delivered steps`, ...(study ? { study: "the study record: request, state, budget used and answer" } : {}) },
        // The records its work produced, kept by the platform rather than copied into its answer (round 9, item 7).
        records: deps.messages ? evidenceOf(await deps.messages(id, context).catch(() => [] as readonly Message[])).slice(0, 40).map(([handle, tool]) => `${handle} (${tool})`) : [],
      });
    },
  });

  const askUser = defineTool({
    name: "ask_user",
    description:
      "Ask the user a question when a decision or missing fact blocks the work and cannot be settled from the " +
      "data or sources. Offer concise, scannable options (ideally 2–7 words each) when the choice is between known " +
      "alternatives, and name the one you recommend in `recommended`, with `why` in one brief sentence explaining why " +
      "(without repeating the option text): on Auto it is taken for the user at once and shown to them with your reason; " +
      `asking before key steps, it waits for them. Set \`needs_user\` when only the user can answer: ${USER_ONLY_CHOICES}; it is never decided for them, and a recommendation with it is advice they see. Format \`question\` for effortless human reading: ` +
      "lead with one clear decision question sentence, then place concrete settings, numbers, costs, budgets, or limits " +
      "on separate lines as a short grouped Markdown bullet list (e.g. `- **Costs:** ...`, `- **Budget:** ...`, `- **Scope:** ...`) — " +
      "never dump many parameters into one long unbroken paragraph. Set `kind` to match what you are asking: " +
      "`clarify` for preference or requirement clarification (universe, horizon, scope, method choices), " +
      "`approve` for pre-execution sign-off on concrete settings, cost exceptions, budgets, or a plan, and " +
      "`unblock` when running work is paused on a blocker or missing user material. Call `ask_user` at most once per turn " +
      "(never issue parallel `ask_user` calls in one message; combine related choices into one crisp question or ask the " +
      "primary decision first). Unless the reply says " +
      "it was decided, your work pauses until the answer arrives as your next input. In Ask first mode, request execution " +
      "approval for a plan step with both `plan` and `step`. The answer authorizes that step in the current revision. " +
      "In Plan mode, put the complete plan to the user with `plan` alone. The platform supplies the choices for these questions.",
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 2000 }),
      kind: Type.Optional(Type.Union([Type.Literal("clarify"), Type.Literal("approve"), Type.Literal("unblock")], { description: "clarify = scope/preference choice; approve = confirm settings/budget/plan before starting; unblock = running work is paused on missing input or conflict" })),
      options: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 6 })),
      recommended: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "The option you recommend, as written in options" })),
      why: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "Why you recommend it, in a line the user reads" })),
      needs_user: Type.Optional(Type.Boolean({ description: "Only the user can answer this; it is never decided for them" })),
      plan: Type.Optional(Type.String({ minLength: 1, maxLength: 20, description: "The exact Plan this question puts to the user. Its options are the platform's." })),
      step: Type.Optional(Type.String({ minLength: 1, maxLength: 41, description: "In Ask first, the step of that Plan whose execution you are asking the user to approve." })),
      issue: Type.Optional(Type.String({ pattern: "^issue-[a-f0-9]{24}$", description: "The Plan issue whose affected branch needs an answer only the user can provide. Supply plan and needs_user." })),
    }),
    execute: async (args, api, context) => {
      const setting = await decisionSetting(api, api.conversationId, context);
      // A plan put in Plan mode (§191.6): the user always chooses, between the platform's options, never the model's.
      const scoped = args.issue !== undefined;
      if (scoped && (!args.plan || !args.needs_user || args.step)) throw new RequestError("A scoped question needs a Plan, an issue and needs_user");
      const planned = args.plan !== undefined && !scoped;
      if (args.step && !planned) throw new RequestError("Name the Plan that holds the step");
      let planRevision: number | undefined;
      if (planned || scoped) {
        const target = (await api.snapshot(PlanDoc, api.conversationId, context))?.plans[args.plan!];
        if (!target || target.state === "cancelled") throw new RequestError(`There is no plan ${args.plan} to put in this conversation: write it with plan_set first`);
        if (planned && !args.step && !planNeedsApproval(target, setting.mode)) {
          throw new RequestError(setting.mode === "approve"
            ? `Ask first approves a specific step. Use plan "${target.id}" and the step ID to ask for execution approval.`
            : `Plan ${target.id} does not need approval for its current revision.`);
        }
        if (args.step && setting.mode !== "approve") throw new RequestError("Ask for approval of a specific Plan step in Ask first mode");
        if (args.step && !target.steps.some(step => step.id === args.step && step.status !== "dropped")) throw new RequestError(`Plan ${target.id} has no live step ${args.step}`);
        planRevision = target.revision;
      }
      const options: string[] = args.step ? ["Go ahead", "Change the settings"] : planned ? PLAN_ANSWERS.map((item) => item.option) : args.options ?? [];
      const needsUser = !planned && args.needs_user === true;
      const recommendation = planned ? undefined : args.recommended;
      const why = planned ? undefined : args.why;
      if (recommendation !== undefined && options.length && !options.includes(recommendation)) throw new RequestError("recommended must be one of the options, as written there");
      if (options.length && recommendation === undefined && !needsUser && !planned) throw new RequestError("Name the option you recommend in recommended, with why in a line; or set needs_user when only the user can answer this");
      // Decided at once by the user's setting or, with nobody there, by the recommendation; background work never waits
      // on a question only the user can answer: it goes on with the gap (§72.1). Such a question may still carry advice,
      // shown to the user and never taken for them (§223).
      const decide = setting.now && recommendation !== undefined && !needsUser;
      const gap = setting.background && !decide;
      const asked = Date.now();
      const question = await api.commit(async (tx) => {
        // A unit's question goes to whoever handed it the work; the user's own conversation keeps its question too, and
        // the user's next message answers it (§191).
        const info = await tx.doc(UnitInfoDoc, api.conversationId);
        const id = (info.question?.id ?? 0) + 1;
        if (isOpenConversationQuestion(await tx.doc(PlanDoc, api.conversationId), info.question)) {
          throw new RequestError("This conversation already has a pending question waiting for the user; combine choices into one ask_user call or wait for their answer");
        }
        if (planned || scoped) {
          const target = (await tx.doc(PlanDoc, api.conversationId)).plans[args.plan!];
          if (!target || target.revision !== planRevision || target.state === "cancelled") throw new RequestError("The Plan changed before the question was recorded");
          if (planned && !args.step) target.approval ??= {};
          if (args.issue && !gap) {
            holdPlanIssue(target, args.issue, id);
            await tx.createTask(PauseIssueScope, { plan: target.id, issue: args.issue, question: id }, { ownership: { kind: "conversation" }, background: true });
          }
        }
        const because: Because = setting.background ? "background" : "setting";
        const decided: Decided | undefined = decide ? { by: "platform", choice: recommendation!, at: asked, because } : gap ? { by: "platform", choice: "", at: asked, because } : undefined;
        const resolvedKind: QuestionKind | undefined = scoped
          ? "unblock"
          : planned
            ? "approve"
            : args.kind ?? (info.name && (needsUser || options.length === 0) ? "unblock" : undefined);
        info.question = {
          id,
          text: args.question,
          options,
          asked,
          answered: decided !== undefined,
          origin: `${conversationKey(api.conversationId)}#${id}`,
          ...(resolvedKind !== undefined ? { kind: resolvedKind } : {}),
          ...(recommendation !== undefined ? { recommended: recommendation } : {}),
          ...(why !== undefined ? { why } : {}),
          ...(needsUser ? { needsUser } : {}),
          ...(decided ? { decided } : {}),
          ...(planned || scoped ? { plan: args.plan!, planRevision: planRevision!, ...(args.step ? { planStep: args.step } : {}), ...(args.issue ? { issue: args.issue } : {}) } : {}),
        };
        if (decided && decide) {
          const kept = await tx.doc(DecisionsDoc, setting.user);
          kept.items = [...kept.items, { at: asked, unit: info.name, title: info.title || "This conversation", question: args.question, choice: recommendation!, ...(why ? { why } : {}), because, ...(setting.root ? { root: setting.root } : {}) }].slice(-DECISIONS_KEPT);
        }
        // Plain data out of the transaction: its documents are not readable once it has committed.
        return plain(info.question);
      }, context);
      if (decide) {
        const by = setting.background ? "Nobody is there to answer in this background work, so the platform took your recommendation" : "The user's setting for this conversation takes the recommended option";
        return { output: [{ type: "text", text: `Decided: ${question.recommended}. ${by}; the user sees this decision with your reason. Go on with it, and say in your answer that it was decided for the user.` }] };
      }
      if (gap) {
        return { output: [{ type: "text", text: "Nobody is there to answer in this background work, and only the user can answer this. Go on with what you can without it, and say in your answer what stays open because of it." }] };
      }
      return { output: [{ type: "text", text: "Question sent. Stop here; the answer arrives as your next input." }], control: { terminate: true } };
    },
  });

  const reportException = defineTool({
    name: "work_exception",
    description: "Report a material blocker from your assigned Work to the owner of the affected Plan contract. For a defective or conflicting input, cite the exact original from your bound inputs and the concrete evidence for the objection. For a local method blocker, explain what failed and what could unblock it. Use needs_user only for material, a choice or authority only the user can provide.",
    parameters: Type.Object({
      reason: Type.Union([Type.Literal("method_blocked"), Type.Literal("input_defect"), Type.Literal("scope_conflict"), Type.Literal("needs_user")]),
      summary: Type.String({ minLength: 1, maxLength: 1600 }),
      original: Type.Optional(Type.String({ minLength: 1, maxLength: 250 })),
      evidence: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 250 }), { maxItems: 12 })),
    }),
    execute: async (args, api, context) => {
      const inputIssue = args.reason === "input_defect" || args.reason === "scope_conflict";
      if (inputIssue && (!args.original || !args.evidence?.length)) throw new RequestError("An input issue needs the exact bound original and supporting evidence");
      const refs = args.evidence?.length ? await pinWorkEvidence(toolScope(api), args.evidence, context) : [];
      if (refs.length && deps.messages) {
        const reads = (await deps.messages(api.conversationId, context)).filter(message => message.role === "toolResult" && !message.isError);
        const received = JSON.stringify(reads);
        if (refs.some(ref => !received.includes(ref))) throw new RequestError("Cite evidence from successful tool receipts in this Work");
      }
      const issued = await api.commit(async tx => {
        const info = await tx.doc(UnitInfoDoc, api.conversationId);
        const parent = conversationId(info.parent);
        const record = parent && (await tx.doc(WorkDoc, parent)).units[info.name];
        if (!parent || !record?.plan || !record.step || !record.supervisor || record.control || record.status !== "running") throw new RequestError("Only the running Work on a current Plan step can report this exception");
        let owner = parent;
        let planId = record.plan;
        let stepId = record.step;
        let itemId: string | undefined;
        let original: PlanIssue["original"];
        if (inputIssue) {
          let from = info;
          for (let depth = 0; depth < MAX_NESTING; depth++) {
            const bound = from.inputBinding;
            const item = bound?.items.find(item => item.adopted?.evidence.includes(args.original!));
            if (bound && item?.adopted) {
              owner = conversationId(bound.owner)!;
              planId = bound.plan;
              stepId = item.step;
              itemId = item.item;
              original = { ref: args.original!, stepRevision: item.adopted.stepRevision };
              break;
            }
            const enclosing = conversationId(from.parent);
            if (!enclosing) break;
            from = await tx.doc(UnitInfoDoc, enclosing);
          }
          if (!original) throw new RequestError("This Work's execution ancestry has no binding to that original");
        }
        const plan = (await tx.doc(PlanDoc, owner)).plans[planId];
        const step = plan?.steps.find(step => step.id === stepId && step.status !== "dropped" && step.status !== "stale");
        if (!plan || !step || plan.state === "cancelled" || (original && !step.delivery?.items?.some(item => item.id === itemId && item.ref === original!.ref && (item.stepRevision ?? step.revision) === original!.stepRevision))) {
          throw new RequestError("The affected Plan contract or adopted original is no longer current");
        }
        const summary = [args.summary.trim(), ...(original ? [`Bound original: ${original.ref}.`] : []), ...(refs.length ? [`Evidence: ${refs.join(", ")}.`] : [])].join(" ");
        const issue = planIssue(plan, owner, step.id, args.reason, summary, itemId);
        const key = `${issue.id}:${original?.ref ?? step.revision}`;
        if (!issue.decisions.some(decision => decision.key === key)) {
          issue.summary = summary;
          if (original) issue.original = original;
          delete issue.resolution;
          issue.decisions.push({ key, action: "coordinate", revision: plan.revision, ...(record.attempt ? { attempt: record.attempt } : {}) });
          await tx.createTask(ReactToIssue, { plan: plan.id, step: step.id, stepRevision: step.revision, key, issues: [issue.id] }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
        }
        info.exception = { id: issue.id, supervisor: record.supervisor, summary };
        return { id: issue.id, owner: String(owner), plan: plan.id, step: step.id };
      }, context);
      return { output: [{ type: "text", text: `Recorded ${issued.id} for the affected Plan owner. End this assignment at the blocker.` }], details: issued, control: { terminate: true } };
    },
  });

  /** Stop the units that serve plan steps a revision replaced, with everything they started (finding 105); their late
   * results are discarded on report. */
  /** A unit as a restart affects it, in a line: what it is and what stops. */
  const unitLine = (name: string, unit: UnitRecord) => `${unit.mode === "team" ? "team" : "unit"} ${name} "${unit.title}" ${unit.status.replace("_", " ")}${unit.studyId ? ", with its study" : ""}`;
  const stopStepUnits = async (tx: Tx, owner: ConversationId, plan: Plan, steps: readonly string[]): Promise<string[]> => {
    const work = await tx.doc(WorkDoc, owner);
    const affected = Object.entries(work.units).filter(
      ([, unit]) => unit.plan === plan.id && unit.step !== undefined && steps.includes(unit.step) &&
        unit.stepRevision !== plan.steps.find(step => step.id === unit.step)?.revision &&
        ["running", "waiting_input", "paused"].includes(unit.status),
    );
    const stopped = affected.map(([name, unit]) => unitLine(name, unit));
    for (const [name, unit] of affected) await discardAssignment(tx, owner, name, unit, "Its plan step was revised");
    return stopped;
  };

  /** The work a restart of `steps` would stop (a live unit) or replace (a settled one whose result stands). */
  const servingSteps = async (read: DocumentReader, conversation: ConversationId, plan: string, steps: readonly string[], context: Context): Promise<Record<string, string>> => {
    const units = Object.entries((await read.snapshot(WorkDoc, conversation, context))?.units ?? {});
    const out: Record<string, string> = {};
    for (const step of steps) {
      const on = units.filter(([, unit]) => unit.plan === plan && unit.step === step && !["stopped", "discarded"].includes(unit.status) && !unit.takenBack);
      if (on.length) out[step] = on.map(([name, unit]) => `${unitLine(name, unit)}${["running", "waiting_input", "paused"].includes(unit.status) ? ", which would stop" : ", whose result would be replaced"}`).join("; ");
    }
    return out;
  };

  /** Pause, resume or cancel the units serving one plan; the plan's own state is changed by its caller (plan.ts). */
  /** `by` is "user" for the page's buttons: the units it stops then report passively, as a unit's own stop does (X2). */
  const controlPlan = async (scope: WorkScope, plan: string, action: PlanAction, context: Context, by?: "user") => {
    const units = Object.entries((await scope.read.snapshot(WorkDoc, scope.self, context))?.units ?? {}).filter(([, unit]) => unit.plan === plan);
    for (const [name, unit] of units) {
      if (action === "resume" && unit.status === "paused" && unit.pausedBy === "plan") await resumeUnit(scope, scope.self, name, "The plan you work for was resumed: continue the work from where you stopped.", context);
      else if (action !== "resume" && ["running", "waiting_input"].includes(unit.status)) await stopUnit(scope, name, action, context, action === "pause" ? "plan" : undefined, by);
      else if (action === "cancel" && unit.status === "paused") await stopUnit(scope, name, "cancel", context, undefined, by);
    }
  };

  type Reaction = { plan: string; step: string; stepRevision: number; key: string; issues: string[]; unit?: string };
  const ReactToIssue = defineTask<Reaction, { phase: "act" }, null>({
    name: "raqs.plan-issue", version: 1, initial: () => ({ phase: "act" }),
    phases: {
      act: async (task, runtime, context) => {
        const { plan: id, step: stepId, stepRevision, key, unit } = task.input;
        const owner = runtime.conversationId;
        const plan = (await runtime.snapshot(PlanDoc, owner, context))?.plans[id];
        const step = plan?.steps.find(candidate => candidate.id === stepId && candidate.status !== "dropped");
        if (!plan || plan.state === "cancelled" || step?.revision !== stepRevision || cancelledPrerequisite(plan, step)) {
          await runtime.commit(() => terminal("completed"), context);
          return;
        }
        const issues = task.input.issues.flatMap(id => plan.issues?.[id] ?? []);
        const reasons = issues.map(issue => `- ${issue.id} (${issue.item ?? issue.step}): ${issue.summary}`).join("\n");
        if (unit) {
          const prior = (await runtime.snapshot(WorkDoc, owner, context))?.units[unit];
          const info = prior && await runtime.snapshot(UnitInfoDoc, conversationId(prior.conversation)!, context);
          if (info?.start?.request) {
            try {
              const repair = { brief: `Complete the missing or rejected parts of the same assignment:\n${reasons}`, items: issues.flatMap(issue => issue.item ? [issue.item] : []) };
              const scope = { ...taskWorkScope(runtime), planRevision: plan.revision, repair };
              await startUnit(scope, await runtime.agent(context), `plan-rework:${key}`, { ...plain(info.start.request), plan: id, step: stepId, replaces: unit }, context);
              await runtime.commit(() => terminal("completed"), context);
              return;
            } catch (error) {
              if (!(error instanceof RequestError || error instanceof ModelBudgetError || error instanceof EngineError) || context.abortSignal?.aborted) throw error;
              log.info("Plan repair admission refused", { plan: id, step: stepId, key, reason: error.message });
            }
          }
        }
        const receiver = await runtime.conversation(owner, context);
        await receiver?.submit({
          type: "input",
          requestId: `plan-issue:${key}`,
          whenBusy: "followUp",
          content: sourced(
            `Plan ${id}/${stepId} needs your decision.\n${reasons}\nReview the recorded evidence. Provide a supported limited conclusion or keep the affected work blocked. Use a repair revision only if a relevant contract must change. Ask the user only for material, a scope choice or authorization that would unblock the work.`, "platform",
          ),
          entry: { kind: "raqs.plan-issue", data: { plan: id, step: stepId, summary: reasons } },
        }, context);
        await runtime.commit(() => terminal("completed"), context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => terminal("aborted"), context),
  });

  const StopInvalidated = defineTask<{ conversation: string; unit?: string; run?: number; study?: string; reason?: string }, { phase: "stop" }, null>({
    name: "raqs.stop-invalidated-work", version: 1, initial: () => ({ phase: "stop" }),
    phases: {
      stop: async (task, runtime, context) => {
        const id = conversationId(task.input.conversation)!;
        await (await runtime.conversation(id, context))?.abort(context, { background: true });
        if (task.input.study) {
          const state = (await engine.study(task.input.study)).state;
          if (["pending", "running", "paused"].includes(state)) await engine.stop(task.input.study, "cancelled", task.input.reason ?? "An adopted Plan input was superseded");
        }
        await stopNested(taskWorkScope(runtime), id, "cancel", context);
        // Record terminal return for the discarded unit itself (covers paused/waiting_input/obsolete units whose
        // supervisor will not emit a return fact; work_facts deduplicates idempotently via INSERT OR IGNORE).
        if (task.input.unit) await recordReturn(runtime, runtime.conversationId, task.input.unit, task.input.conversation, "discarded", context, task.input.run);
        await runtime.commit(() => terminal("completed"), context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => terminal("aborted"), context),
  });

  const PauseIssueScope = defineTask<{ plan: string; issue: string; question: number }, { phase: "pause" }, null>({
    name: "raqs.pause-issue-scope", version: 1, initial: () => ({ phase: "pause" }),
    phases: {
      pause: async (task, runtime, context) => {
        const owner = runtime.conversationId;
        const scope = taskWorkScope(runtime);
        const units = (await runtime.snapshot(WorkDoc, owner, context))?.units ?? {};
        for (const [name, unit] of Object.entries(units)) {
          const plan = (await runtime.snapshot(PlanDoc, owner, context))?.plans[task.input.plan];
          if (!plan || plan.issues?.[task.input.issue]?.hold?.question !== task.input.question) break;
          if (unit.plan === plan.id && unit.step && issueHolding(plan, unit.step) && ["running", "waiting_input"].includes(unit.status)) {
            try { await stopUnit(scope, name, "pause", context, "issue"); }
            catch (error) { if (!(error instanceof RequestError)) throw error; }
          }
        }
        // An answer may land while a running Work is settling its pause.
        await runtime.commit(async tx => {
          const plan = (await tx.doc(PlanDoc, owner)).plans[task.input.plan];
          if (plan && !plan.issues?.[task.input.issue]?.hold) await wakePlan(tx, owner, plan);
          return terminal("completed");
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => terminal("aborted"), context),
  });

  async function discardAssignment(tx: Tx, owner: ConversationId, name: string, record: UnitRecord, reason?: string) {
    const live = ["running", "waiting_input", "paused"].includes(record.status);
    record.status = "discarded";
    if (!live) return;
    record.control = "cancel";
    settled(record, clock.now());
    await tx.createTask(StopInvalidated, {
      conversation: record.conversation,
      unit: name,
      ...(record.supervisor !== undefined ? { run: record.supervisor } : {}),
      ...(record.studyId ? { study: record.studyId } : {}),
      ...(reason ? { reason } : {}),
    }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
  }

  async function cancelStep(tx: Tx, owner: ConversationId, id: string, step: string) {
    const plan = (await tx.doc(PlanDoc, owner)).plans[id];
    if (!plan) throw new RequestError(`No Plan ${id} in this conversation`);
    const affected = cancelStepInPlan(plan, step);
    if (affected.length) {
      const work = await tx.doc(WorkDoc, owner);
      for (const [name, record] of Object.entries(work.units)) {
        if (record.plan !== id || !record.step || !affected.includes(record.step) ||
            !["running", "waiting_input", "paused"].includes(record.status)) continue;
        await discardAssignment(tx, owner, name, record, `Plan step ${id}/${step} was cancelled`);
      }
      await tx.appendEntry(owner, { kind: "raqs.plan-control", data: { plan: id, step, action: "cancel", affected }, model: [
        { role: "system", content: `[Step ${id}/${step} was cancelled. Affected steps: ${affected.join(", ")}. Its late results remain in history.]`, timestamp: Date.now() },
      ] });
    }
    return { plan: plain(plan), affected };
  }

  async function invalidateAdoptedInputs(tx: Tx, owner: ConversationId, previous: Plan, next: Plan): Promise<string[]> {
    type Original = { step: string; item: string; ref: string; version: number };
    const withdrawn: Original[] = [];
    for (const before of previous.steps) {
      const after = next.steps.find(step => step.id === before.id);
      for (const item of adoptedItems(before)) {
        const version = item.stepRevision ?? before.revision;
        if (!after || !adoptedItems(after).some(kept => kept.id === item.id && kept.ref === item.ref && (kept.stepRevision ?? after.revision) === version)) {
          withdrawn.push({ step: before.id, item: item.id, ref: item.ref, version });
        }
      }
    }
    if (!withdrawn.length) return [];
    const work = await tx.doc(WorkDoc, owner);
    const eligible = Object.entries(work.units).filter(([, record]) => record.plan === next.id && record.step && !record.takenBack && !["stopped", "discarded"].includes(record.status));
    const consumers = await Promise.all(eligible.map(async ([name, record]) => ({ name, record, binding: (await tx.doc(UnitInfoDoc, conversationId(record.conversation)!)).inputBinding })));
    const affected = new Set<string>();
    for (const original of withdrawn) {
      for (const { name, record, binding } of consumers) {
        if (record.status === "discarded" || binding?.owner !== String(owner) || binding.plan !== next.id || !binding.items.some(item => item.step === original.step && item.item === original.item && item.adopted?.stepRevision === original.version && item.adopted.evidence.includes(original.ref))) continue;
        await discardAssignment(tx, owner, name, record);
        await tx.appendEntry(owner, { kind: "raqs.plan-input-invalidated", data: { plan: next.id, step: record.step!, unit: name, original }, model: [] });
        const step = next.steps.find(step => step.id === record.step && step.status !== "dropped");
        if (!step) continue;
        affected.add(step.id);
        if (!step.delivery) { if (step.revision === record.stepRevision) step.status = "stale"; continue; }
        const items = step.delivery.items ?? [];
        const invalid = items.filter(item => {
          const publisher = item.sourceUnit ?? (parseWorkFileRef(item.ref) ?? parseWorkResultRef(item.ref))?.unit;
          return publisher === undefined || publisher === name;
        });
        if (items.length && !invalid.length) continue;
        for (const item of invalid) withdrawn.push({ step: step.id, item: item.id, ref: item.ref, version: item.stepRevision ?? step.revision });
        const kept = items.filter(item => !invalid.includes(item));
        if (!kept.length) { step.status = "stale"; delete step.delivery; continue; }
        step.status = "stale";
        step.delivery.items = kept.map(item => ({ ...item, stepRevision: item.stepRevision ?? step.revision }));
        step.delivery.evidence = kept.map(item => item.ref);
      }
      for (const step of next.steps) {
        if (step.assignee?.kind !== "self" || step.status === "dropped" || !step.delivery?.evidence.includes(original.ref) ||
            !step.inputs?.deliveries?.some(input => input.step === original.step && input.item === original.item)) continue;
        for (const item of adoptedItems(step)) withdrawn.push({ step: step.id, item: item.id, ref: item.ref, version: item.stepRevision ?? step.revision });
        delete step.delivery;
        step.status = "stale";
        affected.add(step.id);
        await tx.appendEntry(owner, { kind: "raqs.plan-input-invalidated", data: { plan: next.id, step: step.id, original }, model: [] });
      }
    }
    return [...affected];
  }

  async function rejectCandidates(tx: Tx, owner: ConversationId, plan: Plan, step: Step, issues: PlanIssue[], publication?: string): Promise<boolean> {
    if (!issues.length || !publication) return false;
    const ref = parseWorkFileRef(publication) ?? parseWorkResultRef(publication);
    if (!ref || ref.owner !== String(owner)) return false;
    const work = await tx.doc(WorkDoc, owner);
    const unit = work.units[ref.unit];
    if (!unit || unit.plan !== plan.id || unit.step !== step.id || unit.stepRevision !== step.revision || unit.takenBack ||
        (unit.status !== "done" && unit.status !== "blocked") || unit.resultRef?.entry !== ref.entry) return false;
    const key = workResultRef(String(owner), ref.unit, ref.entry);
    const fresh = issues.filter(issue => !issue.decisions.some(decision => decision.key === key));
    if (!fresh.length) return true;
    const latest = Object.entries(work.units).findLast(([, unit]) => unit.plan === plan.id && unit.step === step.id && unit.stepRevision === step.revision && !unit.takenBack && !["discarded", "stopped"].includes(unit.status));
    if (latest?.[0] !== ref.unit) return false;
    const previouslyScheduled = Object.values(plan.issues ?? {}).some(issue => issue.decisions.some(decision => decision.key === key));
    const rework = fresh.every(issue => issue.decisions.filter(decision => decision.action === "rework").length < MAX_ISSUE_REWORK)
      && (unit.mode !== "team" || step.dispatch !== undefined);
    for (const issue of fresh) issue.decisions.push({ key, revision: plan.revision, action: rework ? "rework" : "coordinate", ...(unit.attempt ? { attempt: unit.attempt } : {}) });
    if (!previouslyScheduled) await tx.createTask(ReactToIssue, {
      plan: plan.id, step: step.id, stepRevision: step.revision, key, issues: fresh.map(issue => issue.id), ...(rework ? { unit: ref.unit } : {}),
    }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
    return true;
  }

  async function settleNamedFiles(tx: Tx, owner: ConversationId, work: WorkUnits, name: string, record: UnitRecord, returned: Returned, summary: string, entry: number, repairItems?: string[]): Promise<"report" | "issue" | "handoff"> {
    const plan = (await tx.doc(PlanDoc, owner)).plans[record.plan ?? ""];
    const step = plan?.steps.find(step => step.id === record.step);
    if (plan?.state !== "active" || !step?.produces?.length || (!returned.items && returned.files?.length)) return "report";
    const before = plain(plan);
    const publication = workResultRef(String(owner), name, entry);
    const issues: PlanIssue[] = [];
    const qualified: (ItemAdoption & { sourceUnit: string })[] = [];
    const predecessors = new Set<string>();
    for (let replaced = record.replaces; replaced && !predecessors.has(replaced); replaced = work.units[replaced]?.replaces) predecessors.add(replaced);
    for (const output of step.produces) {
      if (repairItems && !repairItems.includes(output.id)) continue;
      const named = returned.items?.find(item => item.id === output.id);
      const file = named && returned.files?.[named.index];
      if (!file) {
        issues.push(planIssue(plan, owner, step.id, "missing_output", `Work omitted required output ${output.id}`, output.id));
        continue;
      }
      try {
        const contents = deps.files?.snapshotBytes(file).toString("utf8");
        if (contents === undefined) throw new RejectedCandidate("invalid_original", "The exact returned file is unavailable");
        validateCandidateSchema(step, output.id, contents, publication);
        const prior = adoptedItems(step).find(item => item.id === output.id);
        const priorUnit = prior?.sourceUnit ?? (prior ? (parseWorkFileRef(prior.ref) ?? parseWorkResultRef(prior.ref))?.unit : undefined);
        if (prior && (prior.stepRevision ?? step.revision) === step.revision && (!priorUnit || !predecessors.has(priorUnit))) continue;
        const accepted_for = plan.steps.filter(consumer => consumer.status !== "dropped" && consumer.inputs?.deliveries?.some(input =>
          input.verify === "schema" && input.step === step.id && input.item === output.id)).map(consumer => consumer.id);
        qualified.push({ id: output.id, ref: workFileRef(publication, named.index), summary: output.description, accepted_for, sourceUnit: name, ...(prior ? { replaces: prior.ref } : {}) });
      } catch (error) {
        if (!unavailableOriginal(error)) throw error;
        const reason = error instanceof RejectedCandidate ? error.reason : "invalid_original";
        issues.push(planIssue(plan, owner, step.id, reason, error instanceof Error ? error.message : "The exact returned file is unavailable", output.id));
      }
    }
    if (qualified.length) {
      const total = new Set([...(step.delivery?.items?.map(item => item.id) ?? []), ...qualified.map(item => item.id)]).size;
      const status = total === step.produces.length ? "delivered" : "partial";
      const ownerBinding = await tx.doc(BindingDoc, owner);
      const ownerConvKey = conversationKey(owner);
      const ownerConv = (await tx.doc(ConversationsDoc)).items[ownerConvKey];
      const ownerAgent =
        ownerBinding?.node?.trim() ||
        (ownerConv?.agent && ownerConv.agent !== "copilot"
          ? ownerConv.agent.trim()
          : ownerConv
            ? "research-assistant"
            : "");
      const unitAgent = record.agent?.id?.trim() || ownerAgent;
      const autoProducer = {
        ...(unitAgent ? { agentId: unitAgent, node: unitAgent } : {}),
        unitConversation: record.conversation || ownerConvKey,
      };
      const autoProducers: { agentId?: string; node?: string; unitConversation?: string }[] = [autoProducer];
      if (!record.agent?.id && ownerAgent) {
        autoProducers.push({ agentId: ownerAgent, node: ownerAgent, unitConversation: ownerConvKey });
      }
      if (record.mode === "team" && record.conversation) {
        const teamWork = await tx.doc(WorkDoc, conversationId(record.conversation)!);
        for (const member of Object.values(teamWork?.units ?? {})) {
          const ma = member.agent?.id?.trim() || "";
          const mc = member.conversation?.trim() || "";
          if (ma || mc) {
            autoProducers.push({ ...(ma ? { agentId: ma, node: ma } : {}), ...(mc ? { unitConversation: mc } : {}) });
          }
        }
      }
      deliver(plan, step.id, status, summary || step.title, [], qualified, {
        producerIdentity: autoProducer,
        producerIdentities: autoProducers,
      });
      resolveSatisfiedIssues(plan, step.id, status, qualified, issues);
      await invalidateAdoptedInputs(tx, owner, before, plan);
      await wakePlan(tx, owner, plain(plan));
    }
    if (await rejectCandidates(tx, owner, plan, step, issues, publication)) return "issue";
    if (!qualified.length || issues.length || step.status !== "delivered" || record.status !== "done" || (await tx.doc(BindingDoc, owner)).trial) return "report";
    // A complete handoff may omit the report only if each pending consumer can continue through Dispatch.
    const consumers = plan.steps.filter(consumer => consumer.dependsOn.includes(step.id) &&
      (consumer.status === "pending" || consumer.status === "stale") && !cancelledPrerequisite(plan, consumer));
    const ready = new Set(readyDispatches(plan).map(consumer => consumer.id));
    return consumers.length && consumers.every(consumer => {
      const requirements = consumer.inputs?.deliveries?.filter(item => item.step === step.id);
      return ready.has(consumer.id) && requirements?.length && requirements.every(item => item.verify === "schema") &&
        qualified.some(item => item.accepted_for.includes(consumer.id));
    }) ? "handoff" : "report";
  }

  /** The wake-up is a native durable task, created in the same commit as its Plan transition. */
  const Dispatch = defineTask<{ plan: string; revision: number }, { phase: "start" }, { refused: { step: string; reason: string }[] }>({
    name: "raqs.plan-dispatch",
    version: 1,
    initial: () => ({ phase: "start" }),
    phases: {
      start: async (task, runtime, context) => {
        const owner = runtime.conversationId;
        const current = (await runtime.snapshot(PlanDoc, owner, context))?.plans[task.input.plan];
        const setting = current?.revision === task.input.revision && current.state === "active" ? await decisionSetting(runtime, owner, context) : undefined;
        const refused: { step: string; reason: string }[] = [];
        const failed: { step: string; unit?: string; reason: string }[] = [];
        const awaitingApproval: string[] = [];
        if (current && setting && !planNeedsApproval(current, setting.mode) && !planMandatoryReviewBlocked(current)) {
          const scope = { ...taskWorkScope(runtime), planRevision: current.revision };
          const caller = await runtime.agent(context);
          const paused = (await runtime.snapshot(WorkDoc, scope.self, context))?.units ?? {};
          for (const [name, unit] of Object.entries(paused)) {
            if (!unit.step || unit.plan !== current.id || unit.status !== "paused" || unit.pausedBy !== "issue" || issueBlockingResume(current, unit.step)) continue;
            const pausedStep = current.steps.find(candidate => candidate.id === unit.step && candidate.status !== "dropped");
            if (pausedStep && stepMandatoryReviewBlocked(current, pausedStep)) continue;
            try { await resumeUnit(scope, scope.self, name, "The user supplied the clarification for this Plan branch. Continue with the current bindings.", context); }
            catch (error) {
              if (!(error instanceof RequestError || error instanceof ModelBudgetError || error instanceof EngineError) || context.abortSignal?.aborted) throw error;
              refused.push({ step: unit.step, reason: error.message });
              failed.push({ step: unit.step, unit: name, reason: error.message });
            }
          }
          for (const step of readyDispatches(current)) {
            if (stepMandatoryReviewBlocked(current, step)) continue;
            if (stepNeedsApproval(current, step, setting.mode)) {
              awaitingApproval.push(step.id);
              continue;
            }
            const kind = step.assignee?.kind;
            try {
              const work = (await runtime.snapshot(WorkDoc, owner, context))?.units ?? {};
              const previous = Object.entries(work).findLast(([, unit]) => unit.plan === current.id && unit.step === step.id);
              const generation = previous?.[0] ?? "first";
              await startUnit(scope, caller, `plan-dispatch:${scope.self}/${current.id}/${step.id}/${step.revision}/${generation}`, {
                plan: current.id, step: step.id, title: step.title.slice(0, 120), objective: step.dispatch!.objective,
                ...(kind === "team" ? { mode: "team" as const } : kind === "study" ? { mode: "research" as const } : {}),
              }, context);
            } catch (error) {
              if (!(error instanceof RequestError || error instanceof ModelBudgetError || error instanceof EngineError) || context.abortSignal?.aborted) throw error;
              refused.push({ step: step.id, reason: error.message });
              failed.push({ step: step.id, reason: error.message });
            }
          }
        }
        if (awaitingApproval.length) {
          const info = await runtime.snapshot(UnitInfoDoc, owner, context);
          if (!info?.question || info.question.answered) {
            const receiver = await runtime.conversation(owner, context);
            await receiver?.submit({
              type: "input",
              requestId: `plan-approve:${task.input.plan}:${awaitingApproval.join(",")}:${task.input.revision}`,
              whenBusy: "followUp",
              content: sourced(`Plan ${task.input.plan} has ready step(s) (${awaitingApproval.join(", ")}) that require the user's approval in Ask first mode. Ask the user with ask_user ({plan: "${task.input.plan}", step}) before starting them.`, "platform"),
            }, context);
          }
        }
        await runtime.commit(async (tx) => {
          if (failed.length && setting) {
            const plan = (await tx.doc(PlanDoc, owner)).plans[task.input.plan];
            const entry = (await tx.doc(ConversationsDoc)).items[conversationKey(setting.user)];
            const mode = decisionMode(entry ? entry.decisions : (await tx.doc(BindingDoc, setting.user)).decisions);
            let ancestorsActive = true;
            try { await assertPlanAncestorsIn(tx, owner); } catch { ancestorsActive = false; }
            if (plan && plan.state === "active" && plan.revision === task.input.revision && ancestorsActive && !planNeedsApproval(plan, mode) && !planMandatoryReviewBlocked(plan)) {
              const work = await tx.doc(WorkDoc, owner);
              for (const item of failed) {
                const step = plan.steps.find(candidate => candidate.id === item.step && candidate.status !== "dropped");
                if (!step || issueHolding(plan, step.id) || stepNeedsApproval(plan, step, mode) || stepMandatoryReviewBlocked(plan, step)) continue;
                let attempt: string | undefined;
                if (item.unit) {
                  const unit = work.units[item.unit];
                  if (unit?.status !== "paused" || unit.pausedBy !== "issue") continue;
                  delete unit.pausedBy;
                  attempt = unit.attempt ?? `${item.unit}@${step.revision}`;
                } else {
                  if ((step.status !== "pending" && step.status !== "stale") || !stepInputsReady(plan, step)) continue;
                  const active = Object.values(work.units).some(unit => unit.plan === plan.id && unit.step === step.id && unit.stepRevision === step.revision && !unit.takenBack && !["discarded", "stopped"].includes(unit.status));
                  if (active) continue;
                  attempt = attemptOf(owner, plan, step, bindInputs(conversationKey(owner), plan, step, () => true));
                }
                if (!adoptedItems(step).length && step.status !== "delivered" && step.status !== "partial") step.status = "blocked";
                const issue = planIssue(plan, owner, step.id, "method_blocked", item.reason);
                const key = `dispatch:${issue.id}:${attempt}`;
                if (!issue.decisions.some(decision => decision.key === key)) {
                  issue.summary = item.reason;
                  delete issue.resolution;
                  issue.decisions.push({ key, action: "coordinate", revision: plan.revision, attempt });
                  await tx.createTask(ReactToIssue, { plan: plan.id, step: step.id, stepRevision: step.revision, key, issues: [issue.id] }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
                }
              }
            }
          }
          return { status: "terminal", outcome: { status: "completed", result: { refused } } } as const;
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  function readyDispatches(plan: Plan): Step[] {
    if (planMandatoryReviewBlocked(plan)) return [];
    return plan.steps.filter(step => step.dispatch && step.assignee?.kind !== "self" &&
      (step.status === "pending" || step.status === "stale") && !issueHolding(plan, step.id) &&
      !stepMandatoryReviewBlocked(plan, step) && stepInputsReady(plan, step));
  }

  async function scheduleDispatch(tx: Tx, owner: ConversationId, plan: Plan): Promise<TaskId | undefined> {
    if (plan.state !== "active" || (await tx.doc(BindingDoc, owner)).trial) return undefined;
    if (!readyDispatches(plan).length && !Object.values((await tx.doc(WorkDoc, owner)).units).some(unit =>
      unit.step && unit.plan === plan.id && unit.status === "paused" && unit.pausedBy === "issue" && !issueBlockingResume(plan, unit.step))) return undefined;
    return await tx.createTask(Dispatch, { plan: plan.id, revision: plan.revision }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
  }

  async function wakePlan(tx: Tx, owner: ConversationId, plan: Plan): Promise<void> {
    await scheduleDispatch(tx, owner, plan);
  }

  const extension = defineExtension({
    name: "work",
    sections: [section("work", async (input, context) => WORK_RULES + (await decisionsNote(input.read, input.conversationId, context)), { tag: false })],
    tools: [start, send, stop, status, result],
    tasks: [Anchor, Supervisor, Dispatch, ReactToIssue, StopInvalidated, PauseIssueScope],
    hooks: [
      hook(GenerationTask, {
        // What is running matters for every turn, but it changes often: keep it out of the cached prompt.
        beforeRequest: async (request, api, context) => {
          const note = await activeWork(api, api.conversationId, context, false);
          if (!note) return undefined;
          return { messages: [...request.messages, { role: "system", content: note, timestamp: Date.now() }] };
        },
      }),
    ],
  });
  const handoffRead = defineTool({
    name: "handoff_read",
    description:
      "Read the exact original content of an oversized handoff spilled to an immutable artifact handle (artifact:<sha256>) assigned to this Work or one of its direct child units. Uses bounded offset pages, literal keyword search, or line ranges within the result budget.",
    parameters: Type.Object({
      handle: Type.String({ pattern: "^artifact:[0-9a-f]{64}$" }),
      ...textReadFields,
    }),
    replay: "safe",
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const ownInfo = await api.snapshot(UnitInfoDoc, api.conversationId, context);
      let targetUnitId: ConversationId | undefined;
      let targetInfo: UnitInfo | undefined;
      let parentId: ConversationId | undefined;
      let targetPlanId: string | undefined;
      if (ownInfo?.handoffPayload?.spilled === true && ownInfo.handoffPayload.handle === args.handle) {
        targetUnitId = api.conversationId;
        targetInfo = ownInfo;
        parentId = ownInfo.parent ? conversationId(ownInfo.parent) : undefined;
        if (parentId !== undefined) {
          const parentWork = await api.snapshot(WorkDoc, parentId, context);
          targetPlanId = parentWork?.units[ownInfo.name]?.plan;
        }
      } else {
        const ownWork = await api.snapshot(WorkDoc, api.conversationId, context);
        for (const record of Object.values(ownWork?.units ?? {})) {
          const childId = conversationId(record.conversation);
          if (!childId) continue;
          const childInfo = await api.snapshot(UnitInfoDoc, childId, context);
          if (childInfo?.handoffPayload?.spilled === true && childInfo.handoffPayload.handle === args.handle) {
            targetUnitId = childId;
            targetInfo = childInfo;
            parentId = api.conversationId;
            targetPlanId = record.plan;
            break;
          }
        }
      }
      if (!targetUnitId || !targetInfo) {
        throw new RequestError(`permission_denied: Handoff handle ${args.handle} is not authorized for this Work`);
      }
      if (!deps.files) {
        throw new RequestError("handoff_unavailable: Immutable handoff storage is unavailable");
      }
      const sha = args.handle.slice("artifact:".length);
      const content = deps.files.stored(sha);
      if (content === null) {
        throw new RequestError(`not_found: Spilled handoff artifact ${args.handle} is missing from immutable storage`);
      }
      const actualSha = createHash("sha256").update(content, "utf8").digest("hex");
      if (actualSha !== sha) {
        throw new RequestError(`integrity_error: Spilled handoff artifact ${args.handle} failed SHA-256 verification`);
      }

      // C4BV4-01 / W3-RQ2-P1-08: Fail-closed memory-withdrawal & recall-off sanitization across BOTH unit & parent
      // conversations, validating parent `delegationRefs` ONLY against parent's owning scope (never against specialist
      // child's `currentReadable`, which would falsely reject active parent agent-scoped memories).
      const delegationRefs = targetInfo.delegationMemoryRefs ?? [];
      const root = targetInfo.root;
      const conversationsToCheck = [
        ...new Set([api.conversationId, targetUnitId, ...(parentId !== undefined ? [parentId] : [])]),
      ];
      for (const convId of conversationsToCheck) {
        const isDelegationOwner = parentId !== undefined ? convId === parentId : convId === api.conversationId;
        const refsForThisConv = isDelegationOwner ? delegationRefs : [];
        const loaded = deps.loadSanitization
          ? await deps.loadSanitization(convId, root, context, refsForThisConv)
          : await (async (): Promise<ConversationSanitization> => {
              const [binding, exposure] = await Promise.all([
                api.snapshot(BindingDoc, convId, context),
                api.snapshot(MemoryExposureDoc, convId, context),
              ]);
              const enabled = deps.memoryEnabled ? deps.memoryEnabled(root) : true;
              const sanitization = await fetchMemorySanitization(deps.engine, scopesOf(binding), enabled, exposure);
              const originSanitization = await resolveOriginSanitizations(
                deps.engine,
                binding,
                enabled,
                exposure,
                refsForThisConv,
              );
              const derived = await computeTaintedDerivedArtifacts(
                api,
                convId,
                { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
                context,
                engine,
              );
              return {
                enabled,
                sanitization,
                exposure,
                delegationMemoryRefs: [...refsForThisConv],
                ...(originSanitization.size ? { originSanitization } : {}),
                taintedUnitNames: derived.taintedUnitNames ?? new Set<string>(),
                taintedPlanIds: derived.taintedPlanIds ?? new Set<string>(),
              };
            })();
        if (!loaded) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact is blocked because memory sanitization is unavailable");
        }
        if (loaded.sanitization.lookupFailed) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact is blocked because memory withdrawal status could not be verified");
        }
        if (targetPlanId && loaded.taintedPlanIds?.has(targetPlanId)) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact is blocked because its plan is tainted by withdrawn memory");
        }
        // W3-RQ5-P1-08 / W3-RQ6-P1-04: Snapshot BindingDoc & UnitInfoDoc for THIS checked `convId` (never
        // `api.conversationId`), populate `originMap` with `convId`'s own scope AND `convId`'s parent scope,
        // and validate `convId`'s own refs against `loaded.sanitization` while routing delegated/origin-scoped refs
        // to their exact owning scope so 2-level active delegations (`Root -> Spec1 -> Spec2`) never false-positive reject!
        const [convBinding, convUnitInfo] = await Promise.all([
          api.snapshot(BindingDoc, convId, context),
          api.snapshot(UnitInfoDoc, convId, context),
        ]);
        const convScopeKey = JSON.stringify(scopesOf(convBinding));
        const originMap = new Map<string, Awaited<ReturnType<typeof fetchMemorySanitization>>>(loaded.originSanitization ?? []);
        if (!originMap.has(convScopeKey)) originMap.set(convScopeKey, loaded.sanitization);
        if (loaded.delegationSanitization) {
          const pCid = convUnitInfo?.parent ? conversationId(convUnitInfo.parent) : undefined;
          const pBind = pCid !== undefined ? await api.snapshot(BindingDoc, pCid, context) : undefined;
          if (pBind) {
            const pKey = JSON.stringify(scopesOf(pBind));
            if (!originMap.has(pKey)) originMap.set(pKey, loaded.delegationSanitization);
            const pPinnedKey = JSON.stringify(pinnedSpecialistScopes(pBind, convBinding));
            if (!originMap.has(pPinnedKey)) originMap.set(pPinnedKey, loaded.delegationSanitization);
          }
        }
        const selfValidity = {
          ...loaded.sanitization,
          exposure: loaded.exposure,
          ...(originMap.size ? { originSanitization: originMap } : {}),
        };
        const parentDelegationValidity = {
          ...(loaded.delegationSanitization ?? loaded.sanitization),
          exposure: loaded.exposure,
          ...(originMap.size ? { originSanitization: originMap } : {}),
        };
        const convParentDelegIds = new Set((convUnitInfo?.delegationMemoryRefs ?? []).map((r) => r.id));
        if (
          refsForThisConv.some((ref) => {
            if (ref.originScopes?.length) return isExposureRefInvalid(ref, selfValidity);
            if (convParentDelegIds.has(ref.id)) return isExposureRefInvalid(ref, parentDelegationValidity);
            return isExposureRefInvalid(ref, selfValidity);
          })
        ) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact relied on a withdrawn or disabled memory");
        }
        if (isRootMemoryTainted(root, content, selfValidity)) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact is tainted by a withdrawn or disabled memory");
        }
        const mergedEntries = [
          ...loaded.sanitization.entries,
          ...(loaded.delegationSanitization?.entries ?? []),
          ...[...originMap.values()].flatMap((s) => s.entries),
        ];
        const seenEntryKeys = new Set<string>();
        const dedupEntries = mergedEntries.filter((entry) => {
          const key = `${entry.id}|${entry.version ?? ""}|${entry.content_digest ?? ""}|${entry.active ? 1 : 0}`;
          if (seenEntryKeys.has(key)) return false;
          seenEntryKeys.add(key);
          return true;
        });
        const targets = loaded.enabled
          ? dedupEntries.filter((entry) => !entry.active)
          : dedupEntries;
        if (targets.length && redactMemoryText(content, targets, "[withdrawn memory omitted]") !== content) {
          throw new RequestError("memory_withdrawn: Spilled handoff artifact contains withdrawn or disabled memory and cannot be served");
        }
      }

      const page = readText(content, args, {
        handle: args.handle,
        sha256: sha,
        bytes: Buffer.byteLength(content, "utf8"),
      });
      return {
        output: [{ type: "text", text: JSON.stringify(page) }],
        details: {
          handle: args.handle,
          sha256: sha,
          bytes: Buffer.byteLength(content, "utf8"),
          offset: typeof page.offset === "number" ? page.offset : 0,
          total: content.length,
          next_offset: (page.next_offset as number | null | undefined) ?? null,
        },
      };
    },
  });

  const unitControls = defineExtension({ name: "unit-controls", tools: [askUser, reportException] });
  const handoffReader = defineExtension({ name: "handoff-reader", tools: [handoffRead] });
  // The same canonical reader is available to a member without granting delegation or control tools.
  const reader = defineExtension({ name: "work-reader", tools: [result] });
  /** The same controls for the host: buttons in the product act without asking a model. */
  const controls = {
    cancelStep: async (harness: Harness, parent: Conversation, plan: string, step: string, context: Context) =>
      (await harness.commit(tx => cancelStep(tx, parent.id, plan, step), context)).plan,
    /** Start a unit from the product, for example a study draft the user approved; `requestId` makes it once. */
    start: async (harness: Harness, parent: Conversation, requestId: string, args: StartRequest, context: Context, init?: UnitInit, root?: string, replay?: WorkReplay) =>
      await startUnit({ ...hostScope(harness, parent), ...(root ? { root } : {}), ...(replay ? { replay, root: replay.root, ...(root ? { budgetRoot: root } : {}) } : {}) }, await parent.agent(context), uiOrigin(parent.id, requestId), args, context, init),
    send: async (harness: Harness, parent: Conversation, name: string, text: string, steer: boolean, context: Context, question?: number, skip = false) => {
      await refuseSettledMember(hostScope(harness, parent), name, context);
      return await sendToUnit(hostScope(harness, parent), name, text, steer, context, undefined, question, "user", undefined, skip);
    },
    /** Resolve a reference under the authenticated conversation and take only an unambiguous open question. */
    replyToStep: async (harness: Harness, root: Conversation, ref: TaskReference, text: string, question: number | undefined, skip: boolean,
      mark: (tx: Tx, question: number) => Promise<void>, context: Context) => {
      let owner = root;
      for (const name of ref.path) {
        const { record, id } = await unitOf(hostScope(harness, owner), name, context);
        const child = !record.silent && !record.takenBack ? await harness.conversation(id, context) : undefined;
        if (!child) throw new RequestError("The referenced Work path is unavailable in this conversation");
        owner = child;
      }
      const plan = (await harness.snapshot(PlanDoc, owner.id, context))?.plans[ref.task];
      const step = plan?.steps.find(item => item.id === ref.step);
      if (!plan || !step) throw new RequestError("The referenced Task step is unavailable in this conversation");
      const scope = hostScope(harness, owner);
      const waiting = Object.entries((await harness.snapshot(WorkDoc, owner.id, context))?.units ?? {}).filter(([, unit]) =>
        !unit.silent && !unit.takenBack && unit.plan === ref.task && unit.step === ref.step && unit.status === "waiting_input");
      const found: { name: string; id: number }[] = [];
      // Only route to a waiting work unit's open question when the caller explicitly bound `question_id`
      // (CX-RA-22-REPLY: prevents ordinary step comments and late-arriving questions from waking a unit).
      if (question !== undefined) {
        for (const [name, unit] of waiting) {
          const info = await harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, context);
          const asked = info?.question;
          if (plan.state === "active" && isCurrentAssignment(owner.id, plan, unit, info) && asked && !asked.answered && asked.id === question) {
            found.push({ name, id: asked.id });
          }
        }
      }
      if (found.length > 1) throw new RequestError("This step has several open questions. Answer the intended question on its Work card.");
      const target = found[0];
      if (!target) {
        // Require explicit `question_id` on root-level plan questions too (MCA-RB2-03): an ordinary step comment
        // without `question_id` must never silently settle a root plan question or be swallowed from main chat.
        if (question !== undefined && ref.path.length === 0) {
          const answered = await deps.commitDecisionMode(conversationKey(root.id), recordMode => harness.commit(async tx => {
            const info = await tx.doc(UnitInfoDoc, owner.id);
            const open = info.name || info.question?.answered ? undefined : info.question;
            if (!open || open.plan !== ref.task || open.id !== question) return false;
            const current = (await tx.doc(PlanDoc, owner.id)).plans[ref.task];
            const currentStep = current?.steps.find(item => item.id === ref.step);
            if (!current || current.state === "cancelled" || !currentStep || currentStep.status === "dropped" || currentStep.cancelledAt !== undefined) return false;
            if (open.issue) {
              const issue = current.issues?.[open.issue];
              if (issue?.step !== ref.step || issue.hold?.question !== open.id || issue.hold.revision !== open.planRevision) return false;
            } else if (current.revision !== open.planRevision || (open.planStep && open.planStep !== ref.step)) {
              return false;
            }
            open.answered = true;
            open.decided = { by: "user", choice: skip ? "Skipped" : text, at: Date.now(), ...(skip ? { skipped: true } : {}) };
            await settlePlanAnswer(tx, owner.id, root.id, open, text, skip, recordMode);
            await mark(tx, open.id);
            return true;
          }, context), context);
          if (answered) return;
        }
        if (question !== undefined || skip) throw new RequestError("This question changed or was already answered. Read the current question before answering again.");
        return;
      }
      await refuseSettledMember(scope, target.name, context);
      await sendToUnit(scope, target.name, text, false, context, tx => mark(tx, target.id), target.id, "user", undefined, skip);
    },
    resume: async (harness: Harness, parent: Conversation, name: string, context: Context) => {
      const scope = hostScope(harness, parent);
      await refuseSettledMember(scope, name, context);
      const { record } = await unitOf(scope, name, context);
      if (record.status !== "paused" && record.status !== "running") throw new RequestError("Only paused work can be resumed");
      await resumeUnit(scope, parent.id, name, "The user resumed this Work. Continue from where you stopped.", context);
    },
    /** Pause or cancel one unit from the product. `by` "user" is the user's own request on the page, which the unit's
     * starter is told of without a turn; the platform's stops (a take-back, a round's cutoff) report as they did. */
    stop: (harness: Harness, parent: Conversation, name: string, mode: "pause" | "cancel", context: Context, by?: "user") =>
      stopUnit(hostScope(harness, parent), name, mode, context, undefined, by),
    /** Pause, resume or cancel one plan from the product, with the units serving it. The agent did not do it, so the
     * conversation says so, without starting a turn: the agent reads it with its next request. */
    plan: async (harness: Harness, parent: Conversation, plan: string, action: PlanAction, context: Context) => {
      const changed = await harness.commit(async (tx) => {
        const now = await changePlanState(tx, parent.id, plan, action);
        if (action === "resume") await wakePlan(tx, parent.id, now);
        const what = { pause: "paused", resume: "resumed", cancel: "cancelled" }[action];
        const after = { pause: "its work units wait where they are", resume: "work paused with it continues", cancel: "its work units were stopped" }[action];
        await tx.appendEntry(parent.id, {
          kind: "raqs.plan-control",
          data: { plan, action },
          model: [{ role: "system", content: `[On the page, the user ${what} plan ${plan} (${now.goal}); ${after}.]`, timestamp: Date.now() }],
        });
        return now;
      }, context);
      await controlPlan(hostScope(harness, parent), plan, action, context, "user");
      return changed;
    },
    requireMandatoryReview: async (
      harness: Harness,
      parent: Conversation,
      plan: string,
      options: { reviewer: string; step?: string; reason?: string; recordedBy?: MandatoryReviewActor },
      context: Context,
    ) =>
      await harness.commit((tx) => requireMandatoryReview(tx, parent.id, plan, options), context),
    recordMandatoryReviewDecision: async (
      harness: Harness,
      parent: Conversation,
      plan: string,
      options: {
        reviewer: string;
        decision: "approved" | "rejected" | "unavailable_blocked";
        expectedRevision: number;
        requestId?: string;
        step?: string;
        reason?: string;
        recordedBy?: MandatoryReviewActor;
      },
      context: Context,
    ) => {
      const { updated, dispatchTask } = await harness.commit(async (tx) => {
        const { plan: updated, changed } = await recordMandatoryReviewDecision(tx, parent.id, plan, options);
        const dispatchTask = changed && options.decision === "approved" ? await scheduleDispatch(tx, parent.id, updated) : undefined;
        return { updated, dispatchTask };
      }, context);
      if (dispatchTask !== undefined) {
        // Wait for Dispatch admission (launches the non-background unit task without waiting for unit completion)
        // so the HTTP response and any subsequent `waitForIdle()` deterministically observe the launched unit.
        await harness.waitForTask(dispatchTask, context).catch(() => undefined);
      }
      return updated;
    },
    wakePlan,
  };
  /** The same operations for another extension's tools, such as a team lead's stages. */
  const fromTool = {
    publicationMemoryCheck,
    validatePublicationMemory,
    started: async (api: ToolExecutionApi, origin: string, context: Context): Promise<Started | undefined> => {
      const record = Object.entries((await api.snapshot(WorkDoc, api.conversationId, context))?.units ?? {}).find(([, unit]) => unit.origin === origin);
      return record && { name: record[0], conversation: record[1].conversation, studyId: record[1].studyId ?? null };
    },
    /** Reconcile a Team member whose current Supervisor terminated without settling it. */
    failTeamMember: async (tx: Tx, owner: ConversationId, name: string, supervisor: number): Promise<void> => {
      const unit = (await tx.doc(WorkDoc, owner)).units[name];
      if (!unit?.member || unit.status !== "running" || unit.supervisor !== supervisor) return;
      unit.status = "failed";
      unit.summary = "This member's execution ended before returning a result.";
      settled(unit, clock.now());
    },
    /** `origin` names the request: repeating it finds the unit it started. */
    start: async (api: ToolExecutionApi, origin: string, args: StartRequest, context: Context, init?: UnitInit) =>
      await startUnit(toolScope(api), await api.agent(context), origin, args, context, init),
    startMember: async (api: ToolExecutionApi, origin: string, args: StartRequest, keys: string[] | undefined, context: Context, init: UnitInit) =>
      await startUnit(toolScope(api), await api.agent(context), origin, { ...args, member: true }, context, init, { keys }),
    /** `mark` commits with the delivery, so whoever records it never sends twice. */
    send: (api: ToolExecutionApi, name: string, text: string, context: Context, mark?: (tx: Tx) => Promise<void>) =>
      sendToUnit(toolScope(api), name, text, false, context, mark),
  };
  /** What a plan's revisions and controls do to the units serving it, for the plan tools (plan.ts). */
  const planWork = {
    cancelStep,
    pinEvidence: (api: ToolExecutionApi, evidence: readonly string[], context: Context) => pinWorkEvidence(toolScope(api), evidence, context),
    checkAdoption,
    rejectCandidates,
    invalidateAdoptedInputs,
    wake: wakePlan,
    invalidated: stopStepUnits,
    serving: servingSteps,
    control: (api: ToolExecutionApi, plan: string, action: PlanAction, context: Context) => controlPlan(toolScope(api), plan, action, context),
  };
  /** Whether a turn that ends now rightly waits (the turn-end guard, guard.ts): a unit's supervisor reminds it (above);
   * a conversation whose units still work, wait or are paused hears from them. */
  const awaits = async (reader: DocumentReader, conversation: ConversationId, context: Context): Promise<false | "waits" | "unread"> => {
    const info = await reader.snapshot(UnitInfoDoc, conversation, context);
    if (info?.name) return "unread";
    // The conversation's own question waits for the user's reply (§191).
    if (info?.question && !info.question.answered) return "waits";
    // A replay of a candidate is a trial run whose result is taken as it stands (finding 94).
    if ((await reader.snapshot(BindingDoc, conversation, context))?.trial) return "unread";
    return Object.values((await reader.snapshot(WorkDoc, conversation, context))?.units ?? {}).some((unit) => ["running", "waiting_input", "paused"].includes(unit.status)) ? "waits" : false;
  };
  /** A returned file another work handed back, read under the caller's grants as work_result reads it (§203.1). */
  const returnedFile = async (api: ToolExecutionApi, reference: string, context: Context): Promise<WorkFile> => {
    if (!parseWorkFileRef(reference)) throw new RequestError("Name a returned file by its exact work:…#file=N reference");
    const source = await publishedResult(toolScope(api), reference, context);
    return source.file!;
  };
  /** The team's private evidence inspection uses the same grants as work_result, including from Settle. */
  const originalText = async (scope: Parameters<typeof taskWorkScope>[0], reference: string, context: Context): Promise<{ file?: WorkFile; text?: string }> => {
    const source = await publishedResult(taskWorkScope(scope), reference, context);
    if (!source.file) return { text: source.text };
    if (!deps.files) throw new RequestError("Returned files are not readable in this workspace");
    const text = storedText(deps.files, source.file);
    return { file: source.file, ...(text === undefined ? {} : { text }) };
  };
  // Native Generation tasks can be recovered independently of the Supervisor. Fence them before a provider call.
  const validateExecution = (read: DocumentReader, id: ConversationId, context: Context) =>
    validateWorkUnitScope(read, id, context, async (owner, record, info) => {
      if (record.control || record.takenBack || ["paused", "stopped", "discarded"].includes(record.status)) {
        throw new RequestError("The Plan assignment is paused, stopped or superseded");
      }
      await admitRun(read, owner, record, info, context);
    });
  return { extension, reader, unitControls, handoffReader, planWork, controls, fromTool, awaits, returnedFile, originalText, validateExecution };
}

/** A start on a step, as the step decided it: its doer must match, and its deliverable and skills fill what the start
 * left out. Memory entries and outputs it hands along are named in the objective, to be read. */
function followDecision(args: StartRequest, step: Step): StartRequest {
  const who = step.assignee;
  const revise = "revise the plan with plan_set to change who does it";
  if (who?.kind === "self") throw new RequestError(`Step ${step.id} is yours to do: do it, then deliver it with plan_deliver; or ${revise}`);
  if (who?.kind === "team" && args.mode !== "team") throw new RequestError(`Step ${step.id} is a ${who.topology} team's: start it with team_start; or ${revise}`);
  if (who?.kind === "team" && args.topology && args.topology !== who.topology) throw new RequestError(`Step ${step.id} is a ${who.topology} team's, not a ${args.topology} team's; ${revise}`);
  if (who && who.kind !== "team" && args.mode === "team") throw new RequestError(`Step ${step.id} is ${doerOf(who)}'s, not a team's; ${revise}`);
  if (who?.kind === "study" && args.mode !== "research") throw new RequestError(`Step ${step.id} is a study: start it with research and study_draft (the draft_id study_draft returned); or ${revise}`);
  if (who && who.kind !== "study" && args.mode === "research") throw new RequestError(`Step ${step.id} is not a study; ${revise}`);
  if (who?.kind === "agent" && args.agent && args.agent !== who.agent) throw new RequestError(`Step ${step.id} is ${who.agent}'s; ${revise}`);
  // A general unit coordinating the part itself gives each piece its own step instead of starting another coordinator
  // below it (C1 r52, finding 131).
  if (who?.kind === "general" && args.agent) throw new RequestError(`Step ${step.id} is a general unit's: start a general unit for it; or, to hand its pieces to their doers yourself, revise the plan with plan_set so each piece is its own step with its doer`);
  const handed = [
    step.inputs?.memories?.length ? `Memory entries handed along for this step (read each with memory_read): ${step.inputs.memories.join(", ")}.` : "",
    step.inputs?.outputs?.length ? `Outputs handed along for this step (read each with output_read): ${step.inputs.outputs.join(", ")}.` : "",
  ].filter(Boolean);
  return {
    ...args,
    ...(who?.kind === "agent" && !args.agent ? { agent: who.agent } : {}),
    ...(args.deliverable === undefined && step.deliverable ? { deliverable: step.deliverable } : {}),
    // A step's skills go with work that is neither a study nor a team: those read what their request binds (finding 115).
    ...(args.skills === undefined && step.inputs?.skills?.length && !args.mode ? { skills: step.inputs.skills } : {}),
    ...(handed.length ? { objective: [args.objective, ...handed].join("\n\n") } : {}),
  };
}

/** The plan node a unit is started on: the plan named, or the conversation's one open plan, running, with the step
 * live in it. */
function servedStep(doc: Plans, plan: string | undefined, step: string): { plan: string; step: string } {
  const found = planOf(doc, plan);
  if (found.state !== "active") throw new RequestError(`Plan ${found.id} is ${found.state}; ${found.state === "paused" ? "resume it with plan_control before starting work on it" : "make a new plan for this work"}`);
  const live = found.steps.find((item) => item.id === step);
  if (!live || live.status === "dropped") throw new RequestError(`No live step ${step} in plan ${found.id}`);
  return { plan: found.id, step };
}

function attemptOf(owner: ConversationId, plan: Plan, step: Step, binding: InputBinding | undefined, replaces?: string): string {
  const inputs = boundOriginals(binding) ?? (step.dispatch ? dependencyInputs(plan, step.id).inputs.map(item => [item.step, item.evidence]) : []);
  return createHash("sha256").update(JSON.stringify([owner, plan.id, step.id, step.revision, inputs, replaces ?? null])).digest("hex");
}

function isCurrentAssignment(owner: ConversationId, plan: Plan | undefined, unit: UnitRecord, info: UnitInfo | undefined): boolean {
  const step = plan?.steps.find(candidate => candidate.id === unit.step);
  if (!plan || !step || step.status === "dropped" || unit.stepRevision !== step.revision || cancelledPrerequisite(plan, step)) return false;
  if (!unit.attempt) return true;
  const frozen = info?.inputBinding;
  if (frozen) {
    const current = bindInputs(conversationKey(owner), plan, step, () => true);
    return frozen.items.every(used => {
      if (!used.adopted) return !used.required;
      const now = current?.items.find(item => item.step === used.step && item.item === used.item)?.adopted;
      return now?.stepRevision === used.adopted.stepRevision && !!now && JSON.stringify(now.evidence) === JSON.stringify(used.adopted.evidence);
    });
  }
  return unit.attempt === attemptOf(owner, plan, step, undefined, unit.replaces);
}

function requireAssignmentAdmission(owner: ConversationId, plan: Plan | undefined, unit: UnitRecord, info: UnitInfo | undefined, mode: DecisionMode): void {
  const step = plan?.steps.find(candidate => candidate.id === unit.step);
  if (!plan || !step || !isCurrentAssignment(owner, plan, unit, info)) {
    throw new RequestError("The Plan assignment or its bound inputs changed; use the current Plan to start a new attempt");
  }
  requirePlanAdmission(plan, step, mode);
}

function requireNewPlanAttempt(step: Step, units: Record<string, UnitRecord>, plan: string, replaces?: string): void {
  if (replaces && (units[replaces]?.plan !== plan || units[replaces]?.step !== step.id)) throw new RequestError(`${replaces} does not serve this Plan step`);
  const current = Object.entries(units).reverse().find(([, unit]) => unit.plan === plan && unit.step === step.id && unit.stepRevision === step.revision &&
    !unit.takenBack && !["discarded", "stopped"].includes(unit.status));
  if (current && current[0] !== replaces && !(step.status === "stale" && !["running", "waiting_input", "paused"].includes(current[1].status))) throw new RequestError(`Step ${step.id} has a different active assignment; continue its Work, or explicitly replace the settled assignment`);
  if (!current && ["running", "delivered", "partial"].includes(step.status) && !replaces) throw new RequestError(`Step ${step.id} already started or adopted outputs; revise its contract before starting new work`);
}

async function checkPlanAncestors(owner: ConversationId, infoOf: (id: ConversationId) => Promise<UnitInfo | undefined>, workOf: (id: ConversationId) => Promise<WorkUnits | undefined>, plansOf: (id: ConversationId) => Promise<Plans | undefined>): Promise<void> {
  let child = owner;
  for (let depth = 0; depth <= MAX_NESTING; depth++) {
    const info = await infoOf(child);
    if (!info?.name) return;
    const parent = conversationId(info.parent);
    const record = parent === undefined ? undefined : (await workOf(parent))?.units[info.name];
    if (!record || parent === undefined || record.control || record.takenBack || ["paused", "stopped", "discarded"].includes(record.status)) {
      throw new RequestError("The enclosing Work is paused, stopped or no longer current");
    }
    if (record.plan) {
      const plan = (await plansOf(parent))?.plans[record.plan];
      if (plan?.state !== "active" || !isCurrentAssignment(parent, plan, record, info)) throw new RequestError("The enclosing Plan is paused, stopped or superseded");
    }
    child = parent;
  }
  throw new RequestError("The Work's execution ancestry is invalid");
}

const assertPlanAncestors = (read: DocumentReader, owner: ConversationId, context: Context) =>
  checkPlanAncestors(owner, id => read.snapshot(UnitInfoDoc, id, context), id => read.snapshot(WorkDoc, id, context), id => read.snapshot(PlanDoc, id, context));

const assertPlanAncestorsIn = (tx: Tx, owner: ConversationId) =>
  checkPlanAncestors(owner, id => tx.doc(UnitInfoDoc, id), id => tx.doc(WorkDoc, id), id => tx.doc(PlanDoc, id));

/** The origin of work the user started from a card: repeating the request finds the unit it started. */
export const uiOrigin = (parent: ConversationId, requestId: string) => `${conversationKey(parent)}/ui:${requestId}`;

/** Writes a new unit's own documents in the commit that creates it. */
export type UnitInit = (tx: Tx, unit: ConversationId, name: string) => Promise<void>;

/** Where facts about work in a conversation belong: its root request (a unit keeps its starter's), the user's
 * conversation it belongs to, that conversation, and the node acting there. */
export async function factSite(read: DocumentReader, id: ConversationId, context: Context): Promise<FactSite> {
  const [info, binding, turn, user] = await Promise.all([read.snapshot(UnitInfoDoc, id, context), read.snapshot(BindingDoc, id, context), read.snapshot(TurnDoc, id, context), userConversation(read, id, context)]);
  return { root: info?.root || turn?.root || initialRequestRoot(user), ...(info?.budgetRoot ? { budgetRoot: info.budgetRoot } : {}), ...(binding?.trial ? { trial: true as const } : {}), user_conversation: conversationKey(user), conversation: conversationKey(id), node: binding?.node ?? ROOT };
}

/** The conversation the user sees that some work belongs to: up from a unit through the units that started it. */
export async function userConversation(read: DocumentReader, id: ConversationId, context: Context): Promise<ConversationId> {
  let current = id;
  const seen = new Set<ConversationId>();
  while (!seen.has(current)) {
    seen.add(current);
    const info = await read.snapshot(UnitInfoDoc, current, context);
    const parent = info?.name ? conversationId(info.parent) : undefined;
    if (!parent) break;
    current = parent;
  }
  return current;
}

/** Where work operations read and commit: a tool call, or the host acting on a conversation. */
/** What reaching the units below one needs: reading and committing; a commit may write another conversation's records. */
type NestedScope = { read: DocumentReader; commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> };

type WorkScope = {
  /** An explicit host background operation. Tool callers cannot supply it. */
  root?: string;
  budgetRoot?: string;
  replay?: WorkReplay;
  planRevision?: number;
  repair?: { brief: string; items: string[] };
  self: ConversationId;
  read: DocumentReader;
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
};

function toolScope(api: ToolExecutionApi): WorkScope {
  return {
    self: api.conversationId,
    read: api,
    commit: (change, context) => api.commit(change, context),
    conversation: (id, context) => api.conversation(id, context),
  };
}

function hostScope(harness: Harness, conversation: Conversation): WorkScope {
  return {
    self: conversation.id,
    read: harness,
    commit: (change, context) => conversation.commit(change, context),
    conversation: (id, context) => harness.conversation(id, context),
  };
}

function taskWorkScope(runtime: DocumentReader & {
  conversationId: ConversationId;
  conversation: WorkScope["conversation"];
  commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<void>;
}): WorkScope {
  return {
    self: runtime.conversationId,
    read: runtime,
    conversation: (id, context) => runtime.conversation(id, context),
    commit: async <T>(change: (tx: Tx) => T | Promise<T>, context: Context) => {
      let result!: T;
      await runtime.commit(async tx => { result = await change(tx); return undefined; }, context);
      return result;
    },
  };
}

/** Running time in words, to the minute. */
const minutes = (ms: number) => (ms < 60_000 ? "under a minute" : `${Math.round(ms / 60_000)} min`);

/** The conversation's work units, each in a line; with `used`, each unit's running time and, for the units of the
 * current request, their running time and experiments in all. */
async function activeWork(reader: DocumentReader, conversation: ConversationId, context: Context, all: boolean, used?: { root: string; now: number; experiments(study: string): Promise<number> }, omitted?: ReadonlySet<string>) {
  const units = Object.entries((await reader.snapshot(WorkDoc, conversation, context))?.units ?? {});
  const shown = all ? units : units.filter(([, unit]) => ["running", "waiting_input", "paused"].includes(unit.status));
  if (shown.length === 0) return all ? "No work units yet." : "";
  const request: { name: string; ms: number; experiments: number; created: number }[] = [];
  const lines = await Promise.all(
    shown.map(async ([name, unit]) => {
      if (omitted?.has(name)) return `- ${name} [${unit.status}] [details omitted because its Memory source is no longer valid]`;
      const id = conversationId(unit.conversation)!;
      const [plan, info] = await Promise.all([reader.snapshot(PlanDoc, id, context), reader.snapshot(UnitInfoDoc, id, context)]);
      const busy = (await reader.snapshot(LiveDoc, id, context))?.run !== undefined;
      const steps = openPlans(plan).flatMap((own) => own.steps.filter((step) => step.status !== "dropped"));
      const done = steps.filter((step) => step.status === "delivered" || step.status === "partial").length;
      const progress = steps.length ? `, its plan ${done}/${steps.length}` : "";
      const study = unit.studyId ? `, study ${unit.studyId}` : "";
      const serves = unit.step !== undefined ? `, for ${unit.plan} ${unit.step}` : "";
      // Units from before running time was recorded say nothing rather than a guess.
      const ran = used && unit.ran ? `, ran ${minutes(ranMs(unit, used.now))}` : "";
      if (used && unit.ran && info?.root === used.root) request.push({ name, ms: ranMs(unit, used.now), experiments: unit.studyId ? await used.experiments(unit.studyId).catch(() => 0) : 0, created: unit.created });
      return `- ${name} "${unit.title}" [${unit.status}${busy ? ", working" : ""}${serves}${progress}${study}${info ? `, calls ${info.toolCalls}/${info.maxToolCalls}` : ""}${ran}]`;
    }),
  );
  const total = request.length
    ? `\n[This request's work so far (${request.map((item) => item.name).join(", ")}): it began ${minutes(Date.now() - Math.min(...request.map((item) => item.created)))} ago; summed unit running intervals: ${minutes(request.reduce((sum, item) => sum + item.ms, 0))} (parallel overlaps included); its studies used ${request.reduce((sum, item) => sum + item.experiments, 0)} experiments.]`
    : "";
  return `[Work units of this conversation]\n${lines.join("\n")}${total}`;
}

/**
 * Wait until the background work a unit started is over, and the turns its reports started. That work is its own
 * units' supervisors, which covers a report still on its way, and any background task its extensions run, such as a
 * team's stage settlement. Reports may start more work, so the check repeats until both are quiet, within the unit's
 * deadline.
 */
/** A unit's own units that wait for the user (with the question they asked) or are paused (finding 111). */
async function waitsBelow(reader: DocumentReader, unit: ConversationId, context: Context): Promise<{ name: string; title: string; question?: Question }[]> {
  const waiting = Object.entries((await reader.snapshot(WorkDoc, unit, context))?.units ?? {}).filter(([, child]) => child.status === "waiting_input" || child.status === "paused");
  return Promise.all(
    waiting.map(async ([name, child]) => {
      const question = child.status === "waiting_input" ? (await reader.snapshot(UnitInfoDoc, conversationId(child.conversation)!, context))?.question : undefined;
      return { name, title: child.title, ...(question && !question.answered ? { question } : {}) };
    }),
  );
}

/** What a nudge says of the units it waits on. */
/** What the user's conversation is told of its decision setting and of the decisions the platform took for the user in
 * the current request (§72). Units learn theirs from ask_user's reply. */
async function decisionsNote(read: DocumentReader, conversation: ConversationId, context: Context): Promise<string> {
  if ((await read.snapshot(UnitInfoDoc, conversation, context))?.name) return "";
  const entry = (await read.snapshot(ConversationsDoc, context))?.items[conversationKey(conversation)];
  const lines: string[] = [];
  const mode = decisionMode(entry?.decisions);
  if (mode === "plan") {
    // Plan (§191.6), with Codex's conduct for its Plan mode taken over: explore first, ask only what changes the plan,
    // one complete plan, and a request to run planned rather than performed.
    lines.push(
      "This conversation is in Plan mode: work out a research plan with the user and spend nothing until they choose how it runs. " +
        'Read what the plan rests on first (data, materials, earlier results, memory, the desk\'s cost rules); ask with ask_user (kind "clarify") only what changes the plan and cannot be found by reading, with short scannable options and the one you recommend. ' +
        "When it is complete, write it with plan_set (or plan_make): the question, the data and period, the costs, the method and its steps, and the research budget each study would use; draft each numerical study with study_draft. " +
        "Then put it to the user with ask_user, `plan` set to its id; open with one concise question sentence and list the key execution settings as short Markdown bullets (explicitly naming stock universe, trading costs, rebalance cadence, and benchmark — marking any undecided item as to be determined / 待确定, never silently inventing an unrequested index); the platform gives that question its options. A change the user asks for revises the same plan with plan_set. " +
        "A request to run made while in Plan mode is a request to plan the run. A tool that would start work or change something lasting is not run in this mode; put that step in the plan.",
    );
  } else if (mode === "auto") {
    lines.push(
      "This conversation runs on Auto: carry the user's request through without asking them to confirm it. " +
        'What the request itself says comes first: when it asks to see the plan or to be asked before work starts, put the plan and its settings to the user with ask_user (kind "approve") — lead with one short question sentence, then list stock universe, trading costs, rebalance cadence, benchmark and budget as crisp grouped Markdown bullets (explicitly marking any undecided item as to be determined / 待确定, never silently inventing an unrequested index), with short options to go ahead or change them — and start on their answer. ' +
        "Choose reasonable settings yourself (costs, windows, budgets within the workspace's limits, the plan the request implies) and start the studies, teams and work the request calls for. " +
        "The answer that reports what you started names the settings you chose in a line or two (costs, period, budget), so the user can say otherwise. " +
        "A question your work units ask with a recommended option is answered with it at once. " +
        `Ask the user with ask_user (needs_user set, kind "unblock" for blockers or "approve" for exceptions/authority, "clarify" for open choices) only for what they alone decide, ${USER_ONLY_CHOICES}, or when the work is stuck on something only they can supply; always format the question as one clear headline sentence plus short Markdown bullets (never a single dense paragraph).`,
    );
  } else {
    lines.push(
      'This conversation asks for approval: before you start work that spends the research budget (a study, a team or a work unit) or changes something lasting, ask with ask_user (kind "approve"). ' +
        'Open the question with one clear sentence, then carry the plan and its settings as a short grouped Markdown list (explicitly naming stock universe, trading costs, rebalance cadence, and benchmark — marking any undecided item as to be determined / 待确定) so the user can scan and approve at a glance, with concise options ["Go ahead", "Change the settings"], recommended "Go ahead" and why in a line; an approval is not needs_user, which stays for what only the user decides. ' +
        "Questions your work units ask wait for the user.",
    );
  }
  const root = (await read.snapshot(TurnDoc, conversation, context))?.root;
  const taken = ((await read.snapshot(DecisionsDoc, conversation, context))?.items ?? []).filter((item) => root && item.root === root);
  if (taken.length) {
    lines.push(
      "Decided for the user in this request, by their setting (tell them what was chosen and why; they may say otherwise):",
      ...taken.map((item) => `- ${item.unit} "${item.title}": ${item.question} → ${item.choice}${item.why ? ` (${item.why})` : ""}${item.because === "waited" ? ", after the question waited" : ""}`),
    );
  }
  return lines.length ? `\n\nDecisions:\n${lines.join("\n")}` : "";
}

/** A question as it goes up to the starter: its options, the asker's recommendation and reason, or that only the user
 * can answer it (§72), so whoever puts it to the user puts it with the recommendation. */
function questionReport(asked: Question): string {
  const options = asked.options.length ? `\nOptions: ${asked.options.join(" / ")}` : "";
  const advice = [
    ...(asked.recommended !== undefined ? [`\nRecommended: ${asked.recommended}${asked.why ? ` (${asked.why})` : ""}`] : []),
    ...(asked.needsUser ? ["\nOnly the user can answer this."] : []),
  ].join("");
  return `Question for the user: ${asked.text}${options}${advice}`;
}

function waitingNote(below: readonly { name: string; title: string; question?: Question }[]): string {
  if (!below.length) return "";
  const each = below.map((child) => (child.question ? `${child.name} "${child.title}" asks the user: "${child.question.text}"` : `${child.name} "${child.title}" is paused`));
  return ` Your own units wait: ${each.join("; ")}. A question of theirs reaches the user only if you ask it with ask_user; answer it yourself with work_send when the work you were given already settles it.`;
}

async function delegated(runtime: Waiter, unit: ConversationHandle, deadline: number, context: Context): Promise<"settled" | "timeout"> {
  const timeout = runtime.sleep(deadline, context).then(() => "timeout" as const);
  const live = async () => {
    let ids: TaskId[] = [];
    await runtime.commit(async (tx) => {
      const page = await tx.scanTasks({ conversationId: unit.id, background: true, order: "descending" }, 200);
      ids = page.items.filter((task) => task.state.status !== "terminal").map((task) => task.id);
      return undefined;
    }, context);
    return ids;
  };
  for (;;) {
    const reporting = await live();
    if (reporting.length > 0) {
      if ((await Promise.race([Promise.all(reporting.map((id) => runtime.waitForTask(id, context))), timeout])) === "timeout") return "timeout";
      continue;
    }
    if ((await Promise.race([unit.waitForIdle(context), timeout])) === "timeout") return "timeout";
    if ((await live()).length === 0) return "settled";
  }
}

/** What waiting for a unit's own units needs of the supervisor's task runtime. */
type Waiter = {
  commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<void>;
  waitForTask(id: TaskId, context: Context): Promise<unknown>;
  sleep(until: number, context: Context): Promise<void>;
};

/** Read one already-authorized native answer, never the unit's later mutable result cache. */
export async function originalUnitAnswer(reader: Pick<Harness, "conversation">, conversation: string, entry: number, context: Context): Promise<string> {
  const id = conversationId(conversation);
  if (!id || !Number.isSafeInteger(entry) || entry < 1) throw new RequestError("The published work result reference is invalid");
  const source = await reader.conversation(id, context);
  const view = await source?.context(context, { at: entry as EntryId });
  const answer = view ? latestAnswer(view) : undefined;
  if (!answer || answer.id !== entry) throw new RequestError("That published work result is no longer available");
  return answer.text;
}

/** One native-log reader for accepted handbacks, shared by result tools and private turn inspection. */
export async function readWorkResultPublication(reader: Pick<Harness, "commit">, owner: string, entry: number, unit: string, context: Context): Promise<{ unit: string; conversation: string; status: string; text: string; files: WorkFile[]; files_error?: string; engine_originals?: string[]; skill_reads?: SkillReadReceipt[]; memoryRefs?: MemoryExposureRef[] }> {
  return reader.commit(tx => readWorkResultInTx(tx, owner, entry, unit), context);
}

export async function readWorkResultInTx(tx: Tx, owner: string, entry: number, unit: string): Promise<{ unit: string; conversation: string; status: string; text: string; files: WorkFile[]; files_error?: string; engine_originals?: string[]; skill_reads?: SkillReadReceipt[]; memoryRefs?: MemoryExposureRef[] }> {
  if (!conversationId(owner) || !Number.isSafeInteger(entry) || entry < 1) throw new RequestError("The published work result reference is invalid");
  const record = await tx.entry(entry as EntryId);
  const body = record?.data as { unit?: unknown; conversation?: unknown; status?: unknown; text?: unknown } | undefined;
  if (!record || String(record.conversationId) !== owner || record.kind !== "raqs.work-result" || body?.unit !== unit || typeof body.conversation !== "string" || typeof body.text !== "string" || typeof body.status !== "string") throw new RequestError("That exact published work result is unavailable; no current answer was substituted");
  const returned = record.data as { files?: unknown; files_error?: unknown; engine_originals?: unknown; skill_reads?: unknown; memory_refs?: MemoryExposureRef[] };
  const files = Array.isArray(returned.files) ? (returned.files as WorkFile[]).filter((file) => typeof file?.path === "string" && typeof file.sha256 === "string" && Number.isSafeInteger(file.bytes)) : [];
  const engine_originals = Array.isArray(returned.engine_originals) ? returned.engine_originals.filter((ref): ref is string => typeof ref === "string" && Boolean(engineOriginal(ref))) : [];
  const skill_reads = Array.isArray(returned.skill_reads) ? returned.skill_reads.filter(skillReadReceipt) : [];
  return { unit, conversation: body.conversation, status: body.status, text: body.text, files, ...(typeof returned.files_error === "string" ? { files_error: returned.files_error } : {}), ...(engine_originals.length ? { engine_originals } : {}), ...(skill_reads.length ? { skill_reads } : {}), ...(Array.isArray(returned.memory_refs) ? { memoryRefs: returned.memory_refs } : {}) };
}

/** The unit's final answer: the text of its newest assistant message. */
/** A unit's latest answer: its text and its entry. */
function latestAnswer(view: ContextView): { id: number; text: string } | undefined {
  const entry = view.entries.findLast((item) => item.kind === "pi.assistant");
  const message = entry?.model?.findLast((item): item is AssistantMessage => item.role === "assistant");
  return entry && message ? { id: Number(entry.id), text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") } : undefined;
}
