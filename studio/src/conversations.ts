// User conversations: create, list, rename, archive, send, read and follow. Many may run at once.

import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { randomUUID } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { type AgentEventStream, configure, type Conversation, type ConversationId, defineDoc, type EntryId, type EntryRecord, InboxDoc, LiveDoc, type SubmissionId, type TaskId, type Tx, UsageDoc, type UsageState, watchEvents } from "@earendil-works/pi-durable";
import { forkBoundary } from "./agent/fork.ts";
import { conversationFolder, projectFolder, referencesIn } from "./agent/project.ts";
import { dedupeMountRefs } from "./agent/skills.ts";
import { BindingDoc, type CommittedSourceInvalidation, conversationEngineKey, type ConversationEntry, type ConversationFenceRecord, ConversationFencesDoc, type ConversationFenceTransition, ConversationsDoc, conversationId, conversationKey, TurnDoc, visibleHistory } from "./agent/documents.ts";
import { EngineError } from "./engine/client.ts";
import { switchBack } from "./models/fallback.ts";
import { modelCallSite, withModelBudgetScope } from "./models/budgets.ts";
import type { FactSite } from "./agent/facts.ts";
import { KeyFactsDoc, retractRequest } from "./agent/keyfacts.ts";
import { MAINTAINER } from "./agent/maintainer.ts";
import { PLANNER } from "./agent/planner.ts";
import { BUILDER, ROOT } from "./agents/organization.ts";
import { playbookId } from "./agents/roster.ts";
import { DEFAULT_TITLE, ForgeDoc, type ForgeState } from "./agents/forge.ts";
import { commitAndSyncEpisodes, cut, EpisodeDoc, handoff as episodeHandoff, partsAfter, readParts, requestsOf, sanitizePartsForMemory, sanitizeRequestsForMemory, scrubStoredEpisodes, unarchivedRequests } from "./agent/episodes.ts";
import {
  computeTaintedDerivedArtifacts,
  exposureRefsForRoot,
  fetchMemorySanitization,
  isExposureRefInvalid,
  MemoryExposureDoc,
  type MemoryExposureRef,
  mergeExposureRefs,
  pinnedSpecialistScopes,
  recordMemoryExposure,
  redactMemoryText,
  replayPendingExposureReceipts,
  resolveOriginSanitizations,
  scopesOf,
  summaryDigest,
  workMemoryRefs,
} from "./agent/memory.ts";
import { approvePlanQuestion, openPlans, PlanDoc, plain, planQuestionStale } from "./agent/plan.ts";
import { factSite, MAX_NESTING, skippedAnswer, UnitInfoDoc, type UnitRecord, type UnitStatus, WorkDoc } from "./agent/work.ts";
import { isStillStoppedNoticeText, unrecoveredWebFailures, type WebCallReceipt } from "./shared/turn-verification.ts";

/** What the conversation keeps as the user's message when they skip a question (X1). */
export const SKIPPED = "Skipped the question";

/** Localized branch title suffix & system notice matching the parent conversation language (RAQS-EXP-W1-BRANCH-I18N). */
export function branchLocalizedCopy(
  parentId: string,
  parentTitle: string,
  project: string | null | undefined,
  sampleText: string,
): { title: string; notice: string; locale: "zh" | "en" } {
  const isZh = /[\u4e00-\u9fff]/u.test(`${parentTitle}\n${sampleText}`);
  if (isZh) {
    return {
      locale: "zh",
      title: `${parentTitle.slice(0, 180)} · 分支`,
      notice: `已从对话 ${parentId} 的此处创建分支。此前的记录保留在原对话中。${project ? "项目笔记保持共享。" : "当前笔记已复制至此分支。"}后续工作将使用当前智能体配置。`,
    };
  }
  return {
    locale: "en",
    title: `${parentTitle.slice(0, 180)} · Branch`,
    notice: `Branched from conversation ${parentId}, through this message. Earlier work remains in the original conversation. ${project ? "Project notes are shared." : "Notes were copied as they are now."} New work uses the current agent setup.`,
  };
}

function sampleEntriesText(entries: readonly { kind?: string; data?: unknown }[]): string {
  const chunks: string[] = [];
  for (let i = entries.length - 1; i >= 0 && chunks.length < 8; i--) {
    const item = entries[i];
    if (!item || !item.data || typeof item.data !== "object") continue;
    const data = item.data as Record<string, unknown>;
    if (typeof data.text === "string" && data.text.trim()) {
      chunks.push(data.text.slice(0, 200));
    } else if (typeof data.content === "string" && data.content.trim()) {
      chunks.push(data.content.slice(0, 200));
    } else if (Array.isArray(data.content)) {
      for (const block of data.content) {
        if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
          chunks.push(String((block as Record<string, unknown>).text).slice(0, 200));
          break;
        }
      }
    }
  }
  return chunks.join("\n");
}
import { outputIdOf, replyText, SavedDoc } from "./agent/outputs.ts";
import { RequestError } from "./shared/errors.ts";
import { type MessageQueue, queuedMessages } from "./shared/queued-messages.ts";
import type { TaskReference } from "./shared/task.ts";
import { modelFailure, stalledBy, working } from "./agent/activity.ts";
import { FileHistoryDoc, WorkspaceFiles } from "./workspace/files.ts";
import { checkTarget, describeView } from "./shared/pages.ts";
import { decisionMode, type DecisionMode } from "./shared/decisions.ts";
import { isThinkingLevel, type ModelChoice, SHORT_CALL, THINKING_LEVELS } from "./models/index.ts";
import { type Studio, wholeRecord } from "./studio.ts";
import { errorFields, logger } from "./log.ts";

const log = logger("conversations");

/** How a conversation is named from its first message: in the product's language, as a researcher would file it. */
const TITLE_PROMPT =
  "Name this research conversation from the user's first message: 2 to 7 words in English, Title Case, naming the subject and what the user asks to do with it (for example \"SSE 50 Momentum: 15-Day Rebalance Test\", \"Save and Track SSE 50 Momentum\" or \"Broker Report Hypotheses\"). Use index and market names as researchers write them (SSE 50, CSI 300). When titles already in use are listed, make this one read apart from them by what this conversation asks. Reply with the title alone, no quotes or final period.";

/** A short name by a model, for a title: one line without quotes or a final period, at most 80 characters; undefined
 * when the model gives none. */
export async function shortName(models: Studio["models"], choice: ModelChoice, systemPrompt: string, content: string, signal?: AbortSignal): Promise<string | undefined> {
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model) return undefined;
  const reply = await models.completeSimple(model, { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] }, { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as "high" }), ...SHORT_CALL, ...(signal ? { signal } : {}) });
  if (signal?.aborted || reply.stopReason === "aborted" || reply.stopReason === "error") return undefined;
  const name = reply.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’.。]+$/gu, "")
    .slice(0, 80);
  return name && !name.includes("\n") ? name : undefined;
}

/** A conversation whose agent is at work; what would interrupt it waits. */
export class ConversationBusy extends Error {
  constructor(id: string) {
    super(`Conversation ${id} is busy`);
    this.name = "ConversationBusy";
  }
}

export class ConversationNotFound extends Error {
  constructor(id: string) {
    super(`Unknown conversation ${id}`);
    this.name = "ConversationNotFound";
  }
}

/** The model a conversation would run on has no credentials on this machine; nothing was written. */
export class SignInRequired extends Error {
  readonly provider: string;

  constructor(provider: string) {
    super(`Sign in to ${provider} in settings first`);
    this.name = "SignInRequired";
    this.provider = provider;
  }
}

export type ConversationSummary = ConversationEntry & { id: string };

/** What a conversation's agent had when the user last spoke: its skills and connectors by name, and its version. */
type AgentSeen = {
  seen: boolean;
  skills: Record<string, string>;
  connectors: Record<string, string>;
  version?: string;
  /** Its routing, and the handoff on each line to a report, by report: absent before they were followed. */
  routing?: string;
  handoffs?: Record<string, string>;
};

export const AgentSeenDoc = defineDoc<AgentSeen>({
  kind: "raqs.agent-seen",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ seen: false, skills: {}, connectors: {} }),
});

/** The line a conversation shows when its agent changed between two of the user's turns. */
export type AgentUpdate = {
  agent: string;
  skills: { added: string[]; removed: string[] };
  connectors: { added: string[]; removed: string[] };
  version: boolean;
  /** Its routing changed; the reports whose handoff changed. */
  routing: boolean;
  handoffs: string[];
};

const changes = (before: Record<string, string>, after: Record<string, string>) => ({
  added: Object.keys(after).filter((key) => !(key in before)).map((key) => after[key]!),
  removed: Object.keys(before).filter((key) => !(key in after)).map((key) => before[key]!),
});

/** How many recent turns keep the model and assembly they ran with, for learning's replays. */
const EXECUTIONS = 20;

/** Instructions without the version they name, to tell a new wording from a new label. */
const withoutVersion = (text: string) => text.replace(/ \(version [0-9a-f]+\)/, "");

export type SendOptions = {
  requestId?: string;
  steer?: boolean;
  /** The page the user is on when sending; validated against the page registry. */
  view?: { page: string; params?: Record<string, string>; selection?: string };
  /** The root of a request the platform makes on the user's schedule (§73): `schedule:<id>:<run>`, so its work reads as
   * background work (§72) and its facts as that run's. */
  root?: string;
  /** The question of this conversation the message answers (§191): it must be the open one. */
  question?: number;
  /** A Task step in this conversation or in its Work tree. */
  reference?: TaskReference;
  /** The user skips that question instead of answering it (X1): `text` is not sent. */
  skip?: boolean;
};

export class Conversations {
  private readonly studio: Studio;
  private readonly titleAbort = new AbortController();
  private readonly titles = new Map<string, Promise<boolean>>();
  private earlier?: Promise<number>;
  private stopped = false;
  private readonly modeCommits = new Map<string, Promise<void>>();
  private readonly armingPlan = new Set<string>();

  /** Background names settle while their original store and model ledger remain open. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.titleAbort.abort();
    await Promise.allSettled([this.earlier, ...this.titles.values()]);
  }

  constructor(studio: Studio) {
    this.studio = studio;
  }

  /**
   * A new conversation with the copilot, or with an agent from the roster at its current version; in a project, it
   * works in that project's folder with its context, otherwise in a folder of its own.
   */
  async create(title = "New conversation", options: { agent?: string; project?: string; autoTitle?: boolean } = {}, context: Context = BG): Promise<ConversationSummary> {
    const { harness, extensions, settings } = this.studio;
    const agent = options.agent ? await extensions.resolveAgent(options.agent) : undefined;
    if (options.agent && !agent) throw new RequestError(`No agent ${options.agent} on the roster`);
    // The platform's services work for agents, never in a conversation of the user's.
    if (agent?.id === PLANNER) throw new RequestError("The Planner makes plans for agents that ask it through a tool; talk to the agent whose work it is");
    if (agent?.id === MAINTAINER) throw new RequestError("The Memory Maintainer keeps memory in the background; its changes are on the Memory tab of the Agents page");
    const assistant = agent ? undefined : await extensions.assistant();
    const playbook = agent ? agent.playbook : (assistant?.playbook ?? null);
    if (options.project && (await this.studio.engine.project(options.project).catch(() => undefined))?.state !== "active") {
      throw new RequestError(`No active project ${options.project}`);
    }
    const model = (agent?.model as ModelChoice | undefined) ?? settings.model;
    await this.requireSignIn(model.provider);
    const now = Date.now();
    const entry: ConversationEntry = {
      uid: `conv-${randomUUID()}`,
      title: title.slice(0, 200),
      agent: agent?.id ?? "copilot",
      ...(agent ? { agentName: agent.name, agentVersion: agent.version } : {}),
      ...(playbook ? { playbookVersion: playbook.version } : {}),
      model: { ...model },
      ...(options.project ? { project: options.project } : {}),
      created: now,
      updated: now,
      archived: false,
      titled: !options.autoTitle,
    };
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: model.provider, modelId: model.modelId },
          thinkingLevel: model.thinking,
          extensions: agent ? extensions.agent(agent, "conversation") : extensions.copilot,
          ...(agent ? { instructions: agent.instructions } : assistant ? { instructions: assistant.instructions } : {}),
        },
        init: async (tx, id) => {
          Object.assign(await tx.doc(BindingDoc, id), { kind: "workspace", node: agent?.id ?? ROOT, ...(options.project ? { project: options.project } : {}) });
          await configure(tx, id, { cwd: options.project ? projectFolder(options.project) : conversationFolder(conversationKey(id)) });
          (await tx.doc(ConversationsDoc)).items[conversationKey(id)] = entry;
        },
      },
      context,
    );
    const key = conversationKey(conversation.id);
    await this.initializeFence(key, decisionMode(entry.decisions), context);
    return { id: key, ...entry };
  }

  /** Deduplicate committed source invalidations while preserving insertion order. */
  private static mergeInvalidations(
    ...lists: (readonly CommittedSourceInvalidation[] | undefined)[]
  ): CommittedSourceInvalidation[] {
    const out: CommittedSourceInvalidation[] = [];
    const seen = new Set<string>();
    for (const list of lists) {
      if (!list) continue;
      for (const item of list) {
        const key = JSON.stringify({
          entry_id: item.entry_id ?? null,
          root: item.root ?? "",
          up_to_entry_id: item.up_to_entry_id ?? null,
          reason: item.reason,
        });
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }

  private async engineFenceKey(id: string, context: Context = BG): Promise<string> {
    const [convs, fences] = await Promise.all([
      this.studio.harness.snapshot(ConversationsDoc, context),
      this.studio.harness.snapshot(ConversationFencesDoc, context),
    ]);
    return fences?.items[id]?.conversationUid || conversationEngineKey(convs?.items[id], id);
  }

  /** Single authoritative Harness-transaction mint for ordered, immutable control-plane fence transitions. */
  private async enqueueFenceTransitionInTx(
    tx: Tx,
    id: string,
    spec: {
      decisions?: DecisionMode;
      bumpSourceEpoch?: boolean;
      invalidations?: CommittedSourceInvalidation[];
      deleted?: boolean;
      resetControlSeqTo?: number;
      engineInstanceId?: string;
    },
  ): Promise<ConversationFenceTransition> {
    const convEntry = (await tx.doc(ConversationsDoc)).items[id];
    const fences = await tx.doc(ConversationFencesDoc);
    const prev = fences.items[id];
    const conversationUid = prev?.conversationUid || conversationEngineKey(convEntry, id);
    const nextSeq = spec.resetControlSeqTo ?? (prev?.controlSeq ?? 0) + 1;
    const opId = `fop-${randomUUID()}`;
    const decisions: DecisionMode = spec.deleted ? "plan" : (spec.decisions ?? decisionMode(convEntry?.decisions));
    const transition: ConversationFenceTransition = {
      seq: nextSeq,
      opId,
      ...(spec.decisions !== undefined || spec.deleted ? { decisions } : {}),
      ...(spec.bumpSourceEpoch ? { bumpSourceEpoch: true } : {}),
      ...(spec.invalidations?.length ? { invalidations: spec.invalidations } : {}),
      ...(spec.deleted ? { deleted: true } : {}),
    };
    const prevPending = spec.resetControlSeqTo !== undefined ? [] : (prev?.pending ? [...prev.pending] : []);
    const mergedInvalidations = Conversations.mergeInvalidations(prev?.invalidations, spec.invalidations);
    fences.items[id] = {
      conversationUid,
      controlSeq: nextSeq,
      appliedSeq: spec.resetControlSeqTo !== undefined ? 0 : (prev?.appliedSeq ?? 0),
      decisions,
      ...(prev?.deleted || spec.deleted ? { deleted: true } : {}),
      ...(spec.engineInstanceId
        ? { engineInstanceId: spec.engineInstanceId }
        : prev?.engineInstanceId
          ? { engineInstanceId: prev.engineInstanceId }
          : {}),
      invalidations: mergedInvalidations,
      pending: [...prevPending, transition],
    };
    return transition;
  }

  /** Atomically initialize ConversationFencesDoc inside a Harness transaction and flush the initial transition. */
  private async initializeFence(id: string, mode: DecisionMode, context: Context = BG): Promise<void> {
    const engineKey = await this.engineFenceKey(id, context);
    const existing = await this.studio.engine.getConversationFence(engineKey).catch(() => undefined);
    const created = await this.studio.harness.commit(async (tx) => {
      const fences = await tx.doc(ConversationFencesDoc);
      if (fences.items[id]) return false;
      const convEntry = (await tx.doc(ConversationsDoc)).items[id];
      const liveMode = convEntry ? decisionMode(convEntry.decisions) : mode;
      const resolvedUid = conversationEngineKey(convEntry, engineKey);
      const nextSeq = Math.max(1, (existing?.control_seq ?? 0) + 1);
      const baseApplied = existing?.applied_seq ?? 0;
      const transition: ConversationFenceTransition = {
        seq: nextSeq,
        opId: `fop-${randomUUID()}`,
        decisions: liveMode,
      };
      fences.items[id] = {
        conversationUid: resolvedUid,
        controlSeq: nextSeq,
        appliedSeq: baseApplied,
        decisions: liveMode,
        ...(existing?.engine_instance_id ? { engineInstanceId: existing.engine_instance_id } : {}),
        invalidations: [],
        pending: [transition],
      };
      return true;
    }, context);
    if (created) {
      await this.flushConversationFence(id, context).catch(() => undefined);
    }
  }

  private async rehydrateFenceInTx(
    tx: Tx,
    id: string,
    observed: ConversationFenceRecord,
    engineInstanceId: string | undefined,
  ): Promise<boolean> {
    const ledger = await tx.doc(ConversationFencesDoc);
    const cur = ledger.items[id];
    if (!cur || cur.engineInstanceId !== observed.engineInstanceId) return false;
    // A concurrent reset on the same store can already have installed the new seq=1. Its immutable operation wins.
    if (cur.controlSeq < observed.controlSeq || (
      cur.controlSeq === 1 && cur.pending?.[0]?.opId !== observed.pending?.[0]?.opId
    )) return false;
    const entry = (await tx.doc(ConversationsDoc)).items[id];
    const invalidations = cur.invalidations;
    await this.enqueueFenceTransitionInTx(tx, id, {
      decisions: entry ? decisionMode(entry.decisions) : "plan",
      ...(invalidations.length ? { invalidations, bumpSourceEpoch: true } : {}),
      ...(cur.deleted || !entry ? { deleted: true } : {}),
      resetControlSeqTo: 1,
      engineInstanceId,
    });
    return true;
  }

  /**
   * Flush all pending ordered transitions (`seq > appliedSeq`) for conversation `id` to the Engine under its durable
   * `conversationUid` in sequence order.
   * - Generation-aware: checks Engine `engine_instance_id` BEFORE flushing pending transitions (and sends
   *   `expected_engine_instance_id` on the write). If the Engine DB was replaced with a fresh generation while local
   *   `pending` holds `seq > 1`, atomically rebuilds ONE authoritative `seq = 1` rehydration transition (live mode +
   *   all committed invalidations) before flushing so recovery never deadlocks on `applied_seq = 0`.
   * - Advances `appliedSeq` ONLY up to the contiguous `applied_seq` acknowledged for the matching Engine generation.
   */
  private async flushConversationFence(id: string, context: Context = BG, depth = 0): Promise<void> {
    const [convs, fences] = await Promise.all([
      this.studio.harness.snapshot(ConversationsDoc, context),
      this.studio.harness.snapshot(ConversationFencesDoc, context),
    ]);
    const entry = convs?.items[id];
    const rec = fences?.items[id];
    if (!rec) return;
    const engineKey = rec.conversationUid || conversationEngineKey(entry, id);
    const authDecisions: DecisionMode = entry ? decisionMode(entry.decisions) : "plan";
    const pendingList: ConversationFenceTransition[] = (rec.pending ?? [])
      .filter((op) => op.seq > rec.appliedSeq)
      .sort((a, b) => a.seq - b.seq);
    if (!pendingList.length && rec.appliedSeq < rec.controlSeq) {
      // Legacy fence record written before `pending` queue existed: replay authoritative mode + invalidations at controlSeq.
      pendingList.push({
        seq: rec.controlSeq,
        opId: `fop-legacy-${engineKey}-${rec.controlSeq}`,
        decisions: authDecisions,
        ...(rec.invalidations.length ? { invalidations: rec.invalidations } : {}),
      });
    }
    if (!pendingList.length) return;

    // Pre-check Engine generation BEFORE flushing pending transitions so replacing the Engine DB while `pending=[3]`
    // never writes an orphaned higher seq into a fresh Engine (`control_seq=3, applied_seq=0` deadlock).
    const remote = await this.studio.engine.getConversationFence(engineKey);
    const engineReplaced = Boolean(
      (rec.engineInstanceId && remote.engine_instance_id && remote.engine_instance_id !== rec.engineInstanceId) ||
        (remote.control_seq === 0 && remote.applied_seq === 0 && (rec.appliedSeq > 0 || pendingList[0]!.seq > 1)),
    );
    if (engineReplaced && depth < 2) {
      await this.studio.harness.commit(
        tx => this.rehydrateFenceInTx(tx, id, rec, remote.engine_instance_id),
        context,
      );
      return await this.flushConversationFence(id, context, depth + 1);
    }

    const expectedEngineInstanceId = remote.engine_instance_id || rec.engineInstanceId;
    let ack;
    try {
      ack = await this.studio.engine.setConversationFence(engineKey, {
        transitions: pendingList.map((op) => ({
          seq: op.seq,
          ...(op.opId ? { op_id: op.opId } : {}),
          ...(op.decisions !== undefined ? { decisions: op.decisions } : {}),
          ...(op.bumpSourceEpoch ? { bump_source_epoch: true } : {}),
          ...(op.invalidations?.length ? { invalidations: op.invalidations } : {}),
        })),
        ...(expectedEngineInstanceId ? { expected_engine_instance_id: expectedEngineInstanceId } : {}),
      });
    } catch (error) {
      if (error instanceof EngineError && error.code === "engine_instance_mismatch" && depth < 2) {
        return await this.flushConversationFence(id, context, depth + 1);
      }
      throw error;
    }

    const engineApplied = ack.applied_seq ?? 0;
    const ackInstance = ack.engine_instance_id;
    await this.studio.harness.commit(async (tx) => {
      const cur = (await tx.doc(ConversationFencesDoc)).items[id];
      if (!cur) return;
      // Generation-checked ack: never let a response from a superseded Engine instance overwrite a newer generation.
      if (cur.engineInstanceId && ackInstance && cur.engineInstanceId !== ackInstance) return;
      const lastSent = pendingList.at(-1)!;
      const liveOperation = cur.pending?.find(op => op.seq === lastSent.seq);
      if (liveOperation && liveOperation.opId !== lastSent.opId) return;
      const nextApplied = Math.max(cur.appliedSeq, Math.min(cur.controlSeq, engineApplied, lastSent.seq));
      cur.appliedSeq = nextApplied;
      if (ackInstance) cur.engineInstanceId = ackInstance;
      if (!cur.conversationUid) cur.conversationUid = engineKey;
      if (cur.pending) {
        cur.pending = cur.pending.filter((op) => op.seq > nextApplied);
      }
    }, context);

  }

  /**
   * Reconcile one conversation's authoritative Harness control-plane fence (Plan/Auto/Approve mode, deletion, and any
   * post-crash unapplied ordered transitions) into the Engine under its durable `conversationUid`.
   *
   * Invariant: Reconciler checks Engine generation before flushing `pending`, ONLY replays already-committed pending
   * transitions when generation matches, and mints any rehydration/repair transition STRICTLY INSIDE the authoritative
   * Harness transaction (zero TOCTOU / zero seq reuse / zero Engine-swap deadlock).
   */
  async reconcileConversationFence(id: string, context: Context = BG): Promise<void> {
    await this.flushConversationFence(id, context);
    const observed = (await this.studio.harness.snapshot(ConversationFencesDoc, context))?.items[id];
    const engineKey = await this.engineFenceKey(id, context);
    const engineFence = await this.studio.engine.getConversationFence(engineKey).catch(() => undefined);
    if (!engineFence) return;

    const needsFlush = await this.studio.harness.commit(async (tx) => {
      const entry = (await tx.doc(ConversationsDoc)).items[id];
      const fences = await tx.doc(ConversationFencesDoc);
      const cur = fences.items[id];
      if (!entry && !cur) return false;
      const liveAuthDecisions: DecisionMode = entry ? decisionMode(entry.decisions) : "plan";

      // 1. Engine DB replacement / reset detected (even if pending is non-empty or empty):
      //    re-seed authoritative state cleanly at seq=1 on the fresh Engine generation.
      const engineReplaced = Boolean(
        observed &&
          ((engineFence.engine_instance_id &&
            observed.engineInstanceId &&
            engineFence.engine_instance_id !== observed.engineInstanceId) ||
            (engineFence.control_seq === 0 && engineFence.applied_seq === 0 && observed.controlSeq > 0)),
      );
      if (engineReplaced && observed &&
          await this.rehydrateFenceInTx(tx, id, observed, engineFence.engine_instance_id)) return true;

      // 2. If committed transitions are already pending in Harness for the SAME Engine generation, NEVER mint a
      //    competing transition — replay them as-is!
      const hasCommittedPending = Boolean(
        cur &&
          (cur.appliedSeq < cur.controlSeq ||
            (cur.pending?.some((op) => op.seq > cur.appliedSeq) ?? false)),
      );
      if (hasCommittedPending) return true;

      // 3. No pending transitions in Harness, yet Engine diverges from live Harness mode (e.g. crashed Plan pre-arm):
      //    mint ONE fresh monotonic transition strictly from the live in-transaction Harness state.
      if (cur?.engineInstanceId !== observed?.engineInstanceId ||
          cur?.controlSeq !== observed?.controlSeq ||
          (cur && engineFence.control_seq < cur.appliedSeq)) return false;
      if (engineFence.decisions !== liveAuthDecisions && !this.armingPlan.has(id)) {
        const nextSeq = Math.max(cur?.controlSeq ?? 0, engineFence.control_seq) + 1;
        await this.enqueueFenceTransitionInTx(tx, id, {
          decisions: liveAuthDecisions,
          ...(!entry && cur?.invalidations.length ? { invalidations: [...cur.invalidations] } : {}),
          ...(!entry || cur?.deleted ? { deleted: true } : {}),
          resetControlSeqTo: undefined,
          ...(engineFence.engine_instance_id ? { engineInstanceId: engineFence.engine_instance_id } : {}),
        });
        // Ensure seq stays strictly above Engine's control_seq even if Engine had higher external seq.
        const updated = fences.items[id]!;
        if (updated.controlSeq < nextSeq) {
          updated.controlSeq = nextSeq;
          const tail = updated.pending?.at(-1);
          if (tail) tail.seq = nextSeq;
        }
        return true;
      }
      return false;
    }, context);

    if (needsFlush) {
      await this.flushConversationFence(id, context);
    }
  }

  /** Migrate original turn identities once, then reconcile all durable fences before recovery. */
  async reconcileFences(context: Context = BG): Promise<void> {
    const [initialFences, initialConversations] = await Promise.all([
      this.studio.harness.snapshot(ConversationFencesDoc, context),
      this.studio.harness.snapshot(ConversationsDoc, context),
    ]);
    if (!Object.keys(initialFences?.items ?? {}).length && !Object.keys(initialConversations?.items ?? {}).length) return;
    if (!initialFences?.legacyIdentityMigrated) {
      await this.studio.harness.commit(async (tx) => {
        const convs = await tx.doc(ConversationsDoc);
        const fences = await tx.doc(ConversationFencesDoc);
        if (initialFences && fences.legacyIdentityMigrated) return;
        for (const id of new Set([...Object.keys(convs.items), ...Object.keys(fences.items)])) {
          const cid = conversationId(id);
          if (cid === undefined) continue;
          const entry = convs.items[id];
          const oldFence = fences.items[id];
          const existingUid = entry?.uid ?? oldFence?.conversationUid;
          const uid = existingUid?.startsWith("conv-") ? existingUid : `conv-${randomUUID()}`;
          if (entry) {
            entry.uid = uid;
            delete (entry as ConversationEntry & { legacyMemoryKey?: string }).legacyMemoryKey;
          }
          if (!oldFence || oldFence.conversationUid !== uid) {
            const decisions = entry ? decisionMode(entry.decisions) : "plan";
            if (oldFence) oldFence.conversationUid = uid;
            await this.enqueueFenceTransitionInTx(tx, id, {
              decisions, ...(!entry ? { deleted: true } : {}),
              ...(oldFence?.invalidations.length ? { invalidations: oldFence.invalidations, bumpSourceEpoch: true } : {}),
              resetControlSeqTo: 1,
            });
          }
          const fence = fences.items[id]!;
          delete (fence as ConversationFenceRecord & { legacyMemoryKey?: string }).legacyMemoryKey;
        }
        fences.legacyIdentityMigrated = true;
      }, context);
    }
    const fences = await this.studio.harness.snapshot(ConversationFencesDoc, context);
    for (const id of Object.keys(fences?.items ?? {})) {
      await this.reconcileConversationFence(id, context);
    }
  }

  async fork(id: string, at: number, context: Context = BG): Promise<ConversationSummary> {
    const { harness, files } = this.studio;
    const source = await this.conversation(id, context);
    const original = (await harness.snapshot(ConversationsDoc, context))?.items[id];
    if (!original) throw new ConversationNotFound(id);
    if (original.agent === "forge") throw new RequestError("Finish this Agent Builder session before starting another build");
    const view = await source.context(context, { at: at as EntryId });
    if (!view.entries.some((entry) => Number(entry.id) === at) || Number(forkBoundary(view)) !== at) throw new RequestError("Branch from a completed message, after its tool results have arrived");
    // C4-TDD-MEM-01 / AQR-DEEP-R-M03 / W3-RQ-M02: Walk full `forkedFrom` ancestor lineage (conv3 <- conv2 <- conv1)
    // alongside `wholeRecord(source.id)` <= at so chained forks preserve ancestor compaction taint/refs/boundaryRoot,
    // EpisodeDoc.parts, and KeyFacts while still strictly excluding every future turn (> at)!
    const convIndex = (await harness.snapshot(ConversationsDoc, context))?.items ?? {};
    const allHistorical = await wholeRecord(harness, source.id, context).catch(() => view.entries);
    const entriesUpToAt = allHistorical.filter((entry) => Number(entry.id) <= at);
    const futureEntries = allHistorical.filter((entry) => Number(entry.id) > at);
    const keptRoots = new Set<string>();
    const droppedFutureRoots = new Set<string>();
    let maxKeptTs = 0;
    const collectEntriesInto = (items: readonly EntryRecord[], targetRoots: Set<string>, trackMaxTs: boolean) => {
      for (const item of items) {
        const root = typeof (item.data as { root?: unknown } | undefined)?.root === "string"
          ? (item.data as { root: string }).root
          : undefined;
        if (root) targetRoots.add(root);
        if (trackMaxTs) {
          for (const msg of item.model ?? []) {
            if (typeof msg.timestamp === "number" && msg.timestamp > maxKeptTs) maxKeptTs = msg.timestamp;
          }
        }
      }
    };
    collectEntriesInto(entriesUpToAt, keptRoots, true);
    collectEntriesInto(view.entries, keptRoots, true);
    collectEntriesInto(futureEntries, droppedFutureRoots, false);
    for (const r of keptRoots) droppedFutureRoots.delete(r);

    // Walk `forkedFrom` ancestor chain up to 16 hops with a MONOTONIC `bound = Math.min(bound, ancMeta.at)`
    // so 3-hop forks at an inherited ancestor entry (`at < conv2.forkedFrom.at`) NEVER leak future ancestor turns (W3-RQ2-P1-10).
    const ancestorEntries: EntryRecord[] = [];
    const droppedFutureSummaryDigests = new Set<string>();
    const collectSummaryDigestsOf = (items: readonly EntryRecord[], target: Set<string>) => {
      for (const item of items) {
        if (item.kind !== "pi.compaction" && item.kind !== "pi.reset") continue;
        const dataSummary = typeof (item.data as { summary?: unknown } | undefined)?.summary === "string"
          ? (item.data as { summary: string }).summary
          : undefined;
        if (dataSummary) target.add(summaryDigest(dataSummary));
        for (const msg of item.model ?? []) {
          const text = typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
              : "";
          if (text) target.add(summaryDigest(text));
        }
      }
    };
    collectSummaryDigestsOf(futureEntries, droppedFutureSummaryDigests);
    let ancMeta = original.forkedFrom;
    let bound = at;
    const seenAnc = new Set<string>([id]);
    for (let hop = 0; hop < 16 && ancMeta && !seenAnc.has(ancMeta.conversation); hop += 1) {
      seenAnc.add(ancMeta.conversation);
      bound = Math.min(bound, ancMeta.at);
      const ancConvId = conversationId(ancMeta.conversation);
      let nextAncMeta = convIndex[ancMeta.conversation]?.forkedFrom;
      if (ancConvId !== undefined) {
        const ancHist = await wholeRecord(harness, ancConvId, context).catch(() => [] as EntryRecord[]);
        const ancKept = ancHist.filter((entry) => Number(entry.id) <= bound);
        const ancDropped = ancHist.filter((entry) => Number(entry.id) > bound);
        collectEntriesInto(ancKept, keptRoots, true);
        collectEntriesInto(ancDropped, droppedFutureRoots, false);
        collectSummaryDigestsOf(ancDropped, droppedFutureSummaryDigests);
        ancestorEntries.push(...ancKept);
        // W3-RQ3-P2-04: If an intermediate ancestor conversation was deleted from ConversationsDoc.items,
        // fall back to pi-durable's native `tx.conversation(ancConvId).parent` so N-hop fork slicing never truncates early.
        if (!nextAncMeta) {
          const nativeParent = await harness
            .commit(async (tx) => (await tx.conversation(ancConvId))?.parent, context)
            .catch(() => undefined);
          if (nativeParent) {
            nextAncMeta = {
              conversation: String(nativeParent.conversationId),
              at: Number(nativeParent.at),
            };
          }
        }
      }
      ancMeta = nextAncMeta;
    }
    for (const r of keptRoots) droppedFutureRoots.delete(r);
    // Also preserve roots from parent's already-inherited episodes/facts/exposures that do NOT belong to future (> at) turns.
    const [parentKeyFacts, parentExposure, parentEpisodes, parentWork] = await Promise.all([
      harness.snapshot(KeyFactsDoc, source.id, context),
      harness.snapshot(MemoryExposureDoc, source.id, context),
      harness.snapshot(EpisodeDoc, source.id, context),
      harness.snapshot(WorkDoc, source.id, context),
    ]);
    if (original.forkedFrom) {
      for (const part of parentEpisodes?.parts ?? []) {
        if (part.roots.length > 0 && part.roots.every((r) => !droppedFutureRoots.has(r))) {
          for (const r of part.roots) keptRoots.add(r);
        }
      }
      for (const fact of parentKeyFacts?.facts ?? []) {
        if (fact.root && !droppedFutureRoots.has(fact.root) && (maxKeptTs <= 0 || fact.at <= maxKeptTs)) {
          keptRoots.add(fact.root);
        }
      }
      for (const [, bRoot] of Object.entries(parentExposure?.summaryBoundaryRoot ?? {})) {
        if (bRoot && !droppedFutureRoots.has(bRoot)) keptRoots.add(bRoot);
      }
    }
    // Hydrate child Study memoryRefs from parent WorkDoc units onto inherited KeyFacts (since WorkDoc forks initial={}),
    // preserving pinned specialist `originScopes` so active specialist memories never falsely wipe forked KeyFacts (W3-RQ3-P1-06).
    const studyMemoryRefsByStudy = new Map<string, MemoryExposureRef[]>();
    const parentUnits = Object.values(parentWork?.units ?? {});
    if (parentUnits.length) {
      const parentBind = await harness.snapshot(BindingDoc, source.id, context);
      const parentScopeKey = JSON.stringify(scopesOf(parentBind));
      await Promise.all(
        parentUnits.map(async (u) => {
          if (!u.studyId) return;
          const uCid = conversationId(u.conversation);
          if (!uCid) return;
          const [uInfo, uExp, uBind] = await Promise.all([
            harness.snapshot(UnitInfoDoc, uCid, context),
            harness.snapshot(MemoryExposureDoc, uCid, context),
            harness.snapshot(BindingDoc, uCid, context),
          ]);
          const uPinned = pinnedSpecialistScopes(uBind, parentBind);
          const uDirect = workMemoryRefs(undefined, uExp).map((ref) =>
            !ref.originScopes?.length && JSON.stringify(uPinned) !== parentScopeKey
              ? { ...ref, originScopes: uPinned }
              : ref,
          );
          const refs = mergeExposureRefs(uInfo?.delegationMemoryRefs, uDirect);
          if (refs.length) {
            const prev = studyMemoryRefsByStudy.get(u.studyId) ?? [];
            studyMemoryRefsByStudy.set(u.studyId, mergeExposureRefs(prev, refs));
          }
        }),
      );
    }
    const slicedFacts = (parentKeyFacts?.facts ?? []).filter((fact) =>
      fact.root ? keptRoots.has(fact.root) : maxKeptTs > 0 ? fact.at <= maxKeptTs : true,
    );
    const slicedFactIds = new Set(slicedFacts.map((f) => f.id));
    const recomputedFacts = slicedFacts.map((fact) => {
      const hydrated = fact.kind === "result" ? studyMemoryRefsByStudy.get(fact.source) : undefined;
      const mergedRefs = hydrated?.length ? mergeExposureRefs(fact.memoryRefs, hydrated) : fact.memoryRefs;
      return { ...fact, ...(mergedRefs?.length ? { memoryRefs: mergedRefs } : {}) };
    });
    const supersededInSlice = new Set<string>();
    for (const fact of recomputedFacts) {
      if (fact.status === "reverted") continue;
      for (const prev of fact.supersedes ?? []) {
        if (slicedFactIds.has(prev)) supersededInSlice.add(prev);
      }
    }
    for (const fact of recomputedFacts) {
      if (fact.status !== "reverted") fact.status = supersededInSlice.has(fact.id) ? "superseded" : "current";
    }
    const slicedSummaryDigests = new Set(
      Object.entries(parentExposure?.summaryBoundaryRoot ?? {})
        .filter(([digest, bRoot]) => keptRoots.has(bRoot) && !droppedFutureSummaryDigests.has(digest))
        .map(([digest]) => digest),
    );
    // C4BV2-06 / W3-RQ-M02 / W3-RQ2-P2-04: Preserve summaryTaint ONLY for pi.compaction / pi.reset entries <= at
    // (or inherited ancestor entries <= bound), excluding any post-restart future summaries (> at) even if their
    // softBoundaryRoot happened to be <= at.
    collectSummaryDigestsOf([...ancestorEntries, ...entriesUpToAt], slicedSummaryDigests);
    if (original.forkedFrom) {
      for (const [digest] of Object.entries(parentExposure?.summaryTaint ?? {})) {
        if (droppedFutureSummaryDigests.has(digest)) continue;
        const bRoot = parentExposure?.summaryBoundaryRoot?.[digest];
        if (!bRoot || !droppedFutureRoots.has(bRoot)) slicedSummaryDigests.add(digest);
      }
    }
    // AQR-DEEP-R-M03 #2: Preserve boundary roots referenced by any kept compaction summary in `byRoot`/`refsByRoot`.
    const keptExposureRoots = new Set(keptRoots);
    for (const [digest, bRoot] of Object.entries(parentExposure?.summaryBoundaryRoot ?? {})) {
      if (slicedSummaryDigests.has(digest) && bRoot) keptExposureRoots.add(bRoot);
    }
    const filterRootMap = <T>(record: Record<string, T> | undefined): Record<string, T> => {
      if (!record) return {};
      return Object.fromEntries(Object.entries(record).filter(([root]) => keptExposureRoots.has(root)));
    };
    const slicedByRoot = filterRootMap(parentExposure?.byRoot);
    const slicedRefsByRoot = filterRootMap(parentExposure?.refsByRoot);
    const slicedListedByRoot = filterRootMap(parentExposure?.listedByRoot);
    const slicedListedRefsByRoot = filterRootMap(parentExposure?.listedRefsByRoot);
    const slicedSummaryTaint = Object.fromEntries(
      Object.entries(parentExposure?.summaryTaint ?? {}).filter(([d]) => slicedSummaryDigests.has(d)),
    );
    const slicedSummaryRefs = Object.fromEntries(
      Object.entries(parentExposure?.summaryRefs ?? {}).filter(([d]) => slicedSummaryDigests.has(d)),
    );
    const slicedSummaryBoundaryRoot = Object.fromEntries(
      Object.entries(parentExposure?.summaryBoundaryRoot ?? {}).filter(([d]) => slicedSummaryDigests.has(d)),
    );
    // AQR-DEEP-R-M03 #3: Slice `forgotten` and `known` strictly to memory IDs observed in <= at turns/summaries/facts
    // so historical Turn-1 forks NEVER leak future Turn-3 forgotten plaintext or invalidation flags.
    const observedMemoryIds = new Set<string>();
    for (const ids of Object.values(slicedByRoot)) for (const mid of ids) observedMemoryIds.add(mid);
    for (const refs of Object.values(slicedRefsByRoot)) for (const ref of refs) observedMemoryIds.add(ref.id);
    for (const ids of Object.values(slicedListedByRoot)) for (const mid of ids) observedMemoryIds.add(mid);
    for (const refs of Object.values(slicedListedRefsByRoot)) for (const ref of refs) observedMemoryIds.add(ref.id);
    for (const ids of Object.values(slicedSummaryTaint)) for (const mid of ids) observedMemoryIds.add(mid);
    for (const refs of Object.values(slicedSummaryRefs)) for (const ref of refs) observedMemoryIds.add(ref.id);
    for (const fact of recomputedFacts) for (const ref of fact.memoryRefs ?? []) observedMemoryIds.add(ref.id);
    const slicedKnown = Object.fromEntries(
      Object.entries(parentExposure?.known ?? {}).filter(([mid]) => observedMemoryIds.has(mid)),
    );
    const slicedForgotten = (parentExposure?.forgotten ?? []).filter((mid) => observedMemoryIds.has(mid));

    const slicedEpisodeParts = (parentEpisodes?.parts ?? []).filter(
      (part) => part.roots.length > 0 && part.roots.every((r) => keptRoots.has(r)),
    );
    const folder = conversationFolder(id);
    const copies = original.project ? [] : files.list(folder).map((item) => ({ relative: item.path.slice(folder.length + 1), sha: files.capture(item.path)! }));
    const now = Date.now();
    const branchCopy = branchLocalizedCopy(id, original.title, original.project, sampleEntriesText(entriesUpToAt));
    const entry: ConversationEntry = { ...original, uid: `conv-${randomUUID()}`, title: branchCopy.title, created: now, updated: now, archived: false, titled: true, forkedFrom: { conversation: id, at } };
    const written: string[] = [];
    let created = false;
    try {
      const branch = await source.fork(at as EntryId, {
        ownership: { kind: "ownerless" },
        init: async (tx, child) => {
          const key = conversationKey(child);
          Object.assign(await tx.doc(PlanDoc, child), { plans: {}, order: [], next: 1 });
          const turn = await tx.doc(TurnDoc, child); turn.root = ""; delete turn.execution;
          // Slice KeyFactsDoc to <= at (0 future turn leakage).
          const kfDoc = await tx.doc(KeyFactsDoc, child);
          kfDoc.facts = plain(recomputedFacts);
          kfDoc.next = parentKeyFacts?.next ?? kfDoc.next;
          // Slice MemoryExposureDoc to <= at (0 future turn exposure/taint/forgotten/known leakage).
          const expDoc = await tx.doc(MemoryExposureDoc, child);
          expDoc.byRoot = plain(slicedByRoot);
          expDoc.refsByRoot = plain(slicedRefsByRoot);
          expDoc.listedByRoot = plain(slicedListedByRoot);
          expDoc.listedRefsByRoot = plain(slicedListedRefsByRoot);
          expDoc.summaryTaint = plain(slicedSummaryTaint);
          expDoc.summaryRefs = plain(slicedSummaryRefs);
          expDoc.summaryBoundaryRoot = plain(slicedSummaryBoundaryRoot);
          expDoc.known = plain(slicedKnown);
          expDoc.forgotten = plain(slicedForgotten);
          // Preserve <= at EpisodeDoc.parts on the forked branch (so episode_read("e1") works!).
          const epDoc = await tx.doc(EpisodeDoc, child);
          epDoc.parts = plain(slicedEpisodeParts);
          await configure(tx, child, { cwd: original.project ? projectFolder(original.project) : conversationFolder(key) });
          for (const file of copies) {
            const target = `${conversationFolder(key)}/${file.relative}`;
            files.put(target, file.sha); written.push(target);
            await WorkspaceFiles.record(tx, target, { sha: file.sha, before: null, at: now, by: "user", conversation: key });
          }
          (await tx.doc(ConversationsDoc)).items[key] = entry;
        },
      }, context);
      created = true;
      await branch.submit({ type: "write", entry: { kind: "raqs.notice", data: { text: branchCopy.notice } } }, context);
      const branchKey = conversationKey(branch.id);
      await this.initializeFence(branchKey, decisionMode(entry.decisions), context);
      if (slicedEpisodeParts.length) {
        await commitAndSyncEpisodes(this.studio.engine, harness, branchKey, branch.id, slicedEpisodeParts, context).catch(() => undefined);
      }
      return { id: branchKey, ...entry };
    } catch (error) {
      if (!created) for (const path of written) files.put(path, null);
      throw error;
    }
  }

  /** The user's conversations, newest first; `archived` lists the archived ones instead. Archiving only hides. */
  async list(context: Context = BG, archived = false): Promise<ConversationSummary[]> {
    const index = await this.studio.harness.snapshot(ConversationsDoc, context);
    return Object.entries(index?.items ?? {})
      .map(([id, entry]) => ({ id, ...entry }))
      .filter((item) => Boolean(item.archived) === archived)
      .sort((a, b) => b.updated - a.updated);
  }

  /** Restored work may drain after the corresponding committed mode is visible to the Engine. */
  private async syncDecisionMode(id: string, context: Context): Promise<void> {
    await this.flushConversationFence(id, context);
    const cid = conversationId(id);
    const entry = (await this.studio.harness.snapshot(ConversationsDoc, context))?.items[id];
    if (cid !== undefined && entry && decisionMode(entry.decisions) !== "plan") {
      this.studio.extensions.maintainer.notifyBackfill(cid, id);
    }
  }

  /** Commit the user's decision and its outbox operation together. If the transaction validates a transition
   * into Plan, abort that attempt, pre-arm the Engine, and revalidate the same action in a fresh transaction. */
  async commitDecisionMode<T>(
    id: string,
    apply: (record: (tx: Tx, mode: DecisionMode, refreshPlan?: boolean) => Promise<boolean>) => Promise<T>,
    context: Context,
    answer = false,
  ): Promise<T> {
    const previous = this.modeCommits.get(id);
    const done = Promise.withResolvers<void>();
    this.modeCommits.set(id, done.promise);
    await previous;
    try {
      const needsPlanFence = new Error("Plan mode requires an armed Engine fence");
      let changed = false;
      const attempt = (armed: boolean) => apply(async (tx, mode, refreshPlan = false) => {
        const entry = (await tx.doc(ConversationsDoc)).items[id];
        if (!entry) return false;
        const modeChanged = entry.decisions !== mode;
        if (!modeChanged && !(mode === "plan" && refreshPlan)) return false;
        if (mode === "plan" && !armed) throw needsPlanFence;
        entry.decisions = mode;
        await this.enqueueFenceTransitionInTx(tx, id, { decisions: mode });
        changed = true;
        return modeChanged;
      });
      let result: T;
      try {
        result = await attempt(false);
      } catch (error) {
        if (error !== needsPlanFence) throw error;
        changed = false;
        await this.flushConversationFence(id, context);
        this.armingPlan.add(id);
        let committed = false;
        try {
          this.studio.extensions.maintainer.abortInFlightBackfill(id);
          await this.studio.engine.setConversationFence(await this.engineFenceKey(id, context), { decisions: "plan" });
          result = await attempt(true);
          committed = true;
        } finally {
          this.armingPlan.delete(id);
          if (!committed || !changed) {
            await this.reconcileConversationFence(id, BG).catch((failure: unknown) => {
              log.warn("Plan fence recovery deferred", { conversation: id, ...errorFields(failure) });
            });
          }
        }
      }
      if (changed) {
        await this.syncDecisionMode(id, context).catch((error: unknown) => {
          if (!answer) throw error;
          log.warn("Plan answer committed with a pending conversation fence", { conversation: id, ...errorFields(error) });
        });
      }
      return result;
    } finally {
      done.resolve();
      if (this.modeCommits.get(id) === done.promise) this.modeCommits.delete(id);
    }
  }

  async update(id: string, change: { title?: string; archived?: boolean; pinned?: boolean; decisions?: DecisionMode; unread?: boolean }, context: Context = BG) {
    const updateEntry = (record?: (tx: Tx, mode: DecisionMode, refreshPlan: boolean) => Promise<boolean>) => this.studio.harness.commit(async (tx) => {
      const entry = (await tx.doc(ConversationsDoc)).items[id];
      if (!entry) throw new ConversationNotFound(id);
      if (change.title !== undefined) {
        entry.title = change.title.slice(0, 200);
        entry.titled = true;
      }
      if (change.archived !== undefined) {
        // A restored conversation comes back at the top of the recent list.
        if (entry.archived && !change.archived) entry.updated = Date.now();
        entry.archived = change.archived;
      }
      if (change.pinned !== undefined) {
        if (change.pinned) entry.pinned = true;
        else delete entry.pinned;
      }
      if (change.unread !== undefined) {
        if (change.unread) entry.unread = true;
        else delete entry.unread;
      }
      // How questions of its work are settled (§72); the next question reads it.
      if (change.decisions !== undefined && await record?.(tx, change.decisions, true)) {
        const owner = conversationId(id)!;
        for (const plan of openPlans(await tx.doc(PlanDoc, owner))) await this.studio.extensions.work.wakePlan(tx, owner, plain(plan));
      }
      return { id, ...plain(entry) } as ConversationSummary;
    }, context);
    return change.decisions === undefined ? await updateEntry() : await this.commitDecisionMode(id, updateEntry, context);
  }

  /**
   * Move a conversation into a project, to another one, or out of projects. Its studies move with it, since a report
   * belongs to one project. Notes it kept in its own folder follow it into a project; notes already in a project stay
   * there for the project's other conversations.
   */
  async move(id: string, project: string | null, context: Context = BG): Promise<ConversationSummary> {
    const { harness, engine, files } = this.studio;
    const conversation = await this.conversation(id, context);
    const entry = (await harness.snapshot(ConversationsDoc, context))?.items[id];
    if (!entry) throw new ConversationNotFound(id);
    if (entry.agent === "forge") throw new RequestError("Agent Builder conversations stay outside projects");
    const from = entry.project ?? null;
    if (from === project) return { id, ...entry };
    if (project && (await engine.project(project).catch(() => undefined))?.state !== "active") throw new RequestError(`No active project ${project}`);
    const { studies, running } = await this.workOf(conversation.id, context);
    if (running || (await this.busy(id, context))) throw new RequestError("Its work is still running; move it once that work finishes or is stopped");
    for (const study of studies) {
      if (from) await engine.unlinkProject(from, "study", study);
      if (project) await engine.linkProject(project, "study", study);
    }
    // Its place in the old project's folders goes; its outputs leave theirs when they sync under the new project (§131).
    if (from) await engine.unplaceFromProject(from, "conversation", id);
    const moved = !from && project ? files.moveFolder(conversationFolder(id), projectFolder(project)) : [];
    // W3-RQ3-P1-08: Collect every descendant child unit conversation so moving a conversation between projects
    // cascades `BindingDoc.project` atomically and never leaves stale `project:alpha` bindings on child units.
    const childUnitConvIds: ConversationId[] = [];
    const seenMovedConv = new Set<string>([String(conversation.id)]);
    const collectChildren = async (cid: ConversationId) => {
      const wDoc = await harness.snapshot(WorkDoc, cid, context).catch(() => undefined);
      for (const unit of Object.values(wDoc?.units ?? {})) {
        const sub = conversationId(unit.conversation);
        if (sub === undefined || seenMovedConv.has(String(sub))) continue;
        seenMovedConv.add(String(sub));
        childUnitConvIds.push(sub);
        await collectChildren(sub);
      }
    };
    await collectChildren(conversation.id);
    const summary = await harness.commit(async (tx) => {
      const item = (await tx.doc(ConversationsDoc)).items[id]!;
      const binding = await tx.doc(BindingDoc, conversation.id);
      if (project) {
        item.project = project;
        binding.project = project;
      } else {
        delete item.project;
        delete binding.project;
      }
      const nextCwd = project ? projectFolder(project) : conversationFolder(id);
      for (const childCid of childUnitConvIds) {
        if (!(await tx.conversation(childCid))) continue;
        const childBinding = await tx.doc(BindingDoc, childCid);
        if (project) childBinding.project = project;
        else delete childBinding.project;
        await configure(tx, childCid, { cwd: nextCwd });
      }
      await configure(tx, conversation.id, { cwd: nextCwd });
      const history = (await tx.doc(FileHistoryDoc)).files;
      for (const file of moved) {
        // A moved file keeps who created it and the call that did, and its old path says where it went: an output that
        // names it follows it (platform §58).
        const created = history[file.from]?.[0];
        await WorkspaceFiles.record(tx, file.from, { sha: null, before: file.sha, at: Date.now(), by: "user", conversation: id, moved: file.to });
        await WorkspaceFiles.record(tx, file.to, { sha: file.sha, before: null, at: created?.at ?? Date.now(), by: created?.by === "agent" ? "agent" : "user", conversation: created?.conversation ?? id, ...(created?.call ? { call: created.call } : {}), ...(created?.tool ? { tool: created.tool } : {}) });
      }
      return { id, ...plain(item) } as ConversationSummary;
    }, context);
    // Immediately scrub any stored episodes relying on the old project's memories so moving Alpha -> Beta never leaks.
    const nextBinding = await harness.snapshot(BindingDoc, conversation.id, context);
    await scrubStoredEpisodes(engine, harness, id, conversation.id, scopesOf(nextBinding), context);
    // Its outputs belong to the project it is in now.
    this.studio.extensions.outputs.schedule(conversation.id);
    return summary;
  }

  /**
   * Admit a user message. While the agent works it queues as a follow-up; `steer` joins the running work. The page
   * the user was looking at travels with the message, so "this result" and "this section" resolve.
   */
  async send(id: string, text: string, options: SendOptions = {}, context: Context = BG) {
    const conversation = await this.conversation(id, context);
    const { harness } = this.studio;
    const view = options.view ? checkTarget(options.view.page, options.view.params) : undefined;
    const viewing = view ? describeView(view, options.view?.selection) : undefined;
    // What the user's own links point at, named with their readers (§134); the text itself is unchanged.
    const referenced = referencesIn(text);
    const ref = options.reference;
    const requestId = options.requestId;
    const steer = Boolean(ref) || options.steer === true;
    if (ref) {
      const previous = () => requestId === undefined ? undefined : harness.commit(tx => tx.submissionByRequest(conversation.id, requestId), context);
      const already = await previous();
      if (already) return { submissionId: already.id, status: already.status };
      const label = [...ref.path, ref.task, ref.step].join(" / ");
      let receipt: { submissionId: SubmissionId; status: "done" } | undefined;
      try {
        await this.studio.extensions.work.replyToStep(harness, conversation, ref, text, options.question, Boolean(options.skip), async (tx, question) => {
          if (requestId !== undefined && await tx.submissionByRequest(conversation.id, requestId)) {
            throw new RequestError("This request has already been placed in the conversation");
          }
          const at = Date.now();
          const entry = await tx.appendEntry(conversation.id, {
            kind: "raqs.task-answer",
            data: { text: options.skip ? SKIPPED : text, reference: ref, question, at, view: view ?? null, ...(options.skip ? { skipped: true } : {}) },
            model: [{ role: "system", content: `[Question ${question} on ${label}. User decision: ${options.skip ? SKIPPED : text}]`, timestamp: at }],
          });
          const submission = await tx.createSubmission({ conversationId: conversation.id, type: "write", status: "done", entry: entry.id, ...(requestId === undefined ? {} : { requestId }) });
          const summary = (await tx.doc(ConversationsDoc)).items[id];
          if (summary) summary.updated = at;
          receipt = { submissionId: submission.id, status: "done" };
        }, context);
      } catch (error) {
        const concurrent = await previous();
        if (!concurrent) throw error;
        return { submissionId: concurrent.id, status: concurrent.status };
      }
      if (receipt) return receipt;
    }
    const existing = await conversation.agent(context);
    const convMeta = (await this.studio.harness.snapshot(ConversationsDoc, context))?.items[id];
    const isForgeConv = convMeta?.agent === "forge";
    // A conversation made before an extension every conversation carries gets it on its next message (finding 167: the date).
    // CODEX-UX-W3-V6-FORGE-P1: Never auto-inject askUser into Forge conversations (keeps automatic drafting clean).
    const baselineExts = [
      this.studio.extensions.requestContext,
      this.studio.extensions.today,
      this.studio.extensions.modelFallback,
      this.studio.extensions.keyFacts,
      ...(isForgeConv ? [] : [this.studio.extensions.askUser]),
    ];
    const missing = baselineExts.filter((extension) => !existing.extensions.some((entry) => entry.name === extension.name));
    if (missing.length) await conversation.configure({ extensions: [...missing, ...existing.extensions] }, context);
    if (isForgeConv) {
      await this.studio.harness.commit(async (tx) => {
        const doc = await tx.doc(ForgeDoc, conversation.id);
        if (doc.draftError) delete doc.draftError;
      }, context).catch(() => undefined);
    }
    await this.followAgent(conversation, id, context);
    const agent = await conversation.agent(context);
    const { model } = agent;
    if (model) await this.requireSignIn(model.provider);
    // A steer joins the current request. A queued follow-up has a new identity, activated only when the native
    // inbox places that input; it must not relabel facts while the earlier request is still executing.
    const previous = (await this.studio.harness.snapshot(TurnDoc, conversation.id, context))?.root;
    const root = steer && await this.busy(id, context) && previous ? previous : (options.root ?? `${id}/${options.requestId ?? randomUUID()}`);
    // A new request goes back to the conversation's own model after a fallback (§78), so its first model is tried again.
    if (root !== previous) await switchBack(this.studio, conversation.id, context);
    // The request's runtime control values are pinned as it begins (§61.7): a change meanwhile reaches the next request.
    this.studio.runtime.pin(root);
    if (!ref && options.skip && options.question === undefined) {
      throw new RequestError("Skip the current question by its id");
    }
    // The conversation's own open question (§191): settled only by its explicit question_id so a plain follow-up
    // message without question_id runs as an independent turn and leaves any pending question card open.
    const answered = ref || options.question === undefined ? undefined : await this.commitDecisionMode(id, record => harness.commit(async (tx) => {
      const info = await tx.doc(UnitInfoDoc, conversation.id);
      const open = info.name || info.question?.answered ? undefined : info.question;
      if (!open || open.id !== options.question) throw new RequestError("This question changed or was already answered. Read the current question before answering again.");
      if (open.plan && planQuestionStale(await tx.doc(PlanDoc, conversation.id), open)) {
        throw new RequestError("This plan changed since the question was asked. Read the current plan before answering.");
      }
      open.answered = true;
      open.decided = options.skip ? { by: "user", choice: "Skipped", at: Date.now(), skipped: true } : { by: "user", choice: text, at: Date.now() };
      // A plan put in Plan mode (§191.6): the option chosen sets the mode it runs in, in this same commit, so the request
      // the answer starts is built under it; the user's own words keep Plan. Skipping a scoped issue question clears its hold.
      if (open.plan) {
        const plan = await approvePlanQuestion(tx, conversation.id, conversation.id, open, text, Boolean(options.skip), async mode => {
          await record(tx, mode);
        });
        if (plan) await this.studio.extensions.work.wakePlan(tx, conversation.id, plan);
      }
      return { id: open.id, text: open.text, needsUser: open.needsUser };
    }, context), context, true);
    // A skipped question tells the agent so; the conversation keeps that the user skipped it.
    if (options.skip) text = SKIPPED;
    // Stamp immutable turn-time control state (`decisions`, `backfillMode`, `binding`) onto `raqs.user.data` so crash
    // recovery from formal completion records (`scanSubmissions`) always preserves the exact mode, binding, and switch
    // state under which the turn ran even after `TurnDoc.executions` rotates or the user later toggles Plan/Auto.
    const [turnConvEntry, turnBinding] = await Promise.all([
      this.studio.harness.snapshot(ConversationsDoc, context).then((doc) => doc?.items[id]),
      this.studio.harness.snapshot(BindingDoc, conversation.id, context),
    ]);
    const turnDecisions = decisionMode(turnConvEntry?.decisions);
    const turnBackfillMode = this.studio.runtime.recordedValue("memory_backfill", root);
    const submission = await conversation.submit(
      {
        type: "input",
        content: [
          answered ? (options.skip ? skippedAnswer(answered) : `Answer to your question "${answered.text}": ${text}`) : text,
          ...(ref ? [`[Task step reference: ${[...ref.path, ref.task, ref.step].join(" / ")}. Interpret the user's intent and use the appropriate coordination tools.]`] : []),
          ...(referenced ? [`[Referenced: ${referenced}]`] : []),
          ...(viewing ? [`[Viewing: ${viewing}]`] : []),
        ].join("\n\n"),
        whenBusy: steer ? "steer" : "followUp",
        entry: {
          kind: "raqs.user",
          data: {
            text,
            view: view ?? null,
            root,
            decisions: turnDecisions,
            backfillMode: turnBackfillMode,
            binding: { project: turnBinding?.project ?? null, node: turnBinding?.node ?? ROOT },
            ...(ref ? { reference: ref } : {}),
            ...(answered ? { question: answered.id } : {}),
            ...(options.skip ? { skipped: true } : {}),
          },
        },
        ...(options.requestId ? { requestId: options.requestId } : {}),
      },
      context,
    );
    const untitled = await this.studio.harness.commit(async (tx) => {
      const entry = (await tx.doc(ConversationsDoc)).items[id];
      if (!entry) return undefined;
      entry.updated = Date.now();
      // The first message names the conversation: claimed now, so a second message does not title it again.
      if (entry.titled !== false) return undefined;
      delete entry.titled;
      return entry.title;
    }, context);
    if (untitled !== undefined && !this.stopped && this.studio.runtime.on("background_summaries")) void this.title(id, text, untitled, { root, conversation: id, user_conversation: id, node: (await this.studio.harness.snapshot(BindingDoc, conversation.id, context))?.node ?? ROOT });
    return { submissionId: submission.id, status: (await submission.status(context)).status };
  }

  /** Read queued user text from its native owner; the event stream carries only identity and mode. */
  async queue(id: string, context: Context = BG): Promise<MessageQueue> {
    const conversation = await this.conversation(id, context);
    return this.studio.harness.commit(async tx => {
      const inbox = await tx.doc(InboxDoc, conversation.id);
      const live = await tx.doc(LiveDoc, conversation.id);
      return { messages: queuedMessages(inbox.items), activeInput: live.run?.inputs[0] ?? null };
    }, context);
  }

  /** Move the same pending user input to the current run's next boundary; never abort and resubmit it. */
  async steerQueued(id: string, input: SubmissionId, activeInput: SubmissionId, context: Context = BG) {
    const conversation = await this.conversation(id, context);
    const { harness } = this.studio;
    // A generation task changes at every tool boundary. The first input identifies the whole run instead.
    const active = await harness.submission(activeInput, context);
    const record = await active?.status(context);
    if (!record || record.conversationId !== conversation.id || !record.entry) throw new RequestError("The current reply changed. Check the queue before steering again.");
    return harness.commit(async tx => {
      const live = await tx.doc(LiveDoc, conversation.id);
      const inbox = await tx.doc(InboxDoc, conversation.id);
      const turn = await tx.doc(TurnDoc, conversation.id);
      if (!live.run || live.run.inputs[0] !== activeInput) throw new RequestError("The current reply changed. Your queued message has not been sent again.");
      const task = await tx.task(live.run.taskId);
      if (!task || task.abortRequested || task.state.status === "terminal") throw new RequestError("The current reply is stopping. Your message remains queued.");
      const item = inbox.items.find(item => item.id === input);
      if (!item || item.mode === "write" || item.entry?.kind !== "raqs.user") throw new RequestError("This message is no longer waiting in this conversation's queue.");
      const source = await tx.entry(record.entry!);
      const data = source?.data;
      // The placed original input is authoritative even before the first model call activates TurnDoc.
      const root = data && typeof data === "object" && !Array.isArray(data) && typeof data.root === "string" ? data.root : turn.root;
      if (!root) throw new RequestError("The current request is still starting. Try Steer again shortly.");
      const entry = item.entry.data;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new RequestError("This queued message cannot be steered.");
      item.mode = "steer";
      item.entry.data = { ...entry, root };
      return { submissionId: input, status: "steering" as const };
    }, context);
  }

  /** The generation boundary owns active-request attribution; queued input is not active work yet. */
  async beginRequest(id: ConversationId, messages: readonly Message[], context: Context): Promise<void> {
    const { harness, engine } = this.studio;
    const binding = (await harness.snapshot(BindingDoc, id, context))!;
    if (binding.trial || (await harness.snapshot(UnitInfoDoc, id, context))?.name) return;
    const conversation = await harness.conversation(id, context);
    if (!conversation) return;
    const visible = new Set(messages.filter((message) => message.role === "user").map((message) => message.timestamp));
    const entries = (await conversation.context(context)).entries;
    const source = entries.findLast((entry) => ["raqs.user", "raqs.round"].includes(entry.kind) && entry.model?.some((message) => message.role === "user" && visible.has(message.timestamp)));
    const data = source?.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.root !== "string") return;
    const old = await harness.snapshot(TurnDoc, id, context);
    if (old?.root === data.root && old.execution) return;
    const agent = await conversation.agent(context);
    const node = await engine.organizationNode(binding.node ?? ROOT);
    const mounts = binding.mounts ? dedupeMountRefs(binding.mounts, binding.handed?.refs) : node.mounts.map(item => item.ref);
    const liveSources = Object.fromEntries(node.mounts.flatMap(item => item.sources?.length ? [[item.ref, item.sources]] : []));
    const sources = binding.mounts ? binding.mountSources ?? {} : liveSources;
    const handed = new Set(binding.handed?.refs ?? []);
    const mountSources = Object.fromEntries(mounts.flatMap(ref => {
      const effective = [...new Set([...(sources[ref] ?? []), ...(handed.has(ref) ? ["handed"] : [])])];
      return effective.length ? [[ref, effective]] : [];
    }));
    // How its questions are settled, kept with what it runs with so a replay settles them the same way (§213).
    const decisions = decisionMode((await harness.snapshot(ConversationsDoc, context))?.items[conversationKey(id)]?.decisions);
    await harness.commit(async (tx) => {
      const turn = await tx.doc(TurnDoc, id);
      delete turn.endNotice;
      delete turn.endTold;
      turn.root = data.root as string;
      if (agent.model) {
        turn.execution = { model: agent.model, thinking: agent.thinkingLevel, instructions: agent.instructions ?? "", extensions: agent.extensions.map((entry) => entry.name), binding: { ...binding, mounts, mountSources, toolsOff: node.tools_off, routing: node.routing, reports: node.reports }, ...(agent.cwd ? { cwd: agent.cwd } : {}), decisions };
        turn.executions = { ...Object.fromEntries(Object.entries(plain(turn.executions ?? {})).slice(-(EXECUTIONS - 1))), [data.root as string]: plain(turn.execution) };
      }
    }, context);
    const listed = (await harness.snapshot(ConversationsDoc, context))?.items[conversationKey(id)];
    const site = { root: data.root, user_conversation: conversationKey(id), conversation: conversationKey(id), node: binding.node ?? ROOT };
    if (listed?.agent !== "forge") this.studio.extensions.facts.mounts(site, mounts, mountSources, listed?.agentVersion);
    if (listed?.agentVersion && !["copilot", "forge"].includes(listed.agent)) this.studio.extensions.facts.record({ ...site, kind: "loaded", asset_id: listed.agent, agent_version: listed.agentVersion, version: listed.agentVersion });
    // Its Playbook, at the version the conversation runs with.
    if (listed?.playbookVersion && listed.agent !== "forge") this.studio.extensions.facts.record({ ...site, kind: "loaded", asset_id: playbookId(listed.agent === "copilot" ? ROOT : listed.agent), agent_version: listed.agentVersion ?? null, version: listed.playbookVersion });
  }

  /** Conversations started before they were named from their first message: those whose title is still that message's
   * opening are named the same way, once; a title the user gave stays. */
  titleEarlier(limit = 60): Promise<number> {
    if (this.stopped || !this.studio.runtime.on("background_summaries")) return Promise.resolve(0);
    if (this.earlier) return this.earlier;
    const current = this.nameEarlier(limit).finally(() => { if (this.earlier === current) this.earlier = undefined; });
    this.earlier = current;
    return current;
  }

  private async nameEarlier(limit: number): Promise<number> {
    const { harness } = this.studio;
    const items = Object.entries((await harness.snapshot(ConversationsDoc, BG))?.items ?? {}).filter(([, entry]) => entry.titled === undefined && ["copilot", "forge"].includes(entry.agent));
    let named = 0;
    for (const [id, entry] of items.slice(0, limit)) {
      if (this.stopped) break;
      const conversation = await harness.conversation(conversationId(id)!, BG).catch(() => undefined);
      const view = await conversation?.context(BG);
      const first = view?.messages.find((message) => message.role === "user");
      const text = typeof first?.content === "string" ? first.content : (first?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("");
      const opening = entry.title.replace(/…$/u, "").trim();
      const derived = Boolean(text) && opening.length > 0 && text.trim().startsWith(opening);
      if (this.stopped) break;
      if (!derived) {
        await harness.commit(async (tx) => {
          const current = (await tx.doc(ConversationsDoc)).items[id];
          if (current && current.titled === undefined) current.titled = true;
        }, BG);
        continue;
      }
      const site = await factSite(harness, conversationId(id)!, BG);
      const firstRoot = (view?.entries.find(item => item.kind === "raqs.user")?.data as { root?: unknown } | undefined)?.root;
      if (await this.title(id, text, entry.title, { ...site, ...(typeof firstRoot === "string" ? { root: firstRoot } : {}) })) named += 1;
    }
    return named;
  }

  /** A short title for a conversation from its first message, by the documents model, in the background. The title
   * shown meanwhile is the message's opening; a rename by the user before this finishes wins. */
  private title(id: string, text: string, shown: string, site: FactSite): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    const existing = this.titles.get(id);
    if (existing) return existing;
    const current = this.writeTitle(id, text, shown, site).finally(() => { if (this.titles.get(id) === current) this.titles.delete(id); });
    this.titles.set(id, current);
    return current;
  }

  private async writeTitle(id: string, text: string, shown: string, site: FactSite): Promise<boolean> {
    const { models, harness } = this.studio;
    try {
      // Titles already in use, so conversations about the same subject read apart by what each asks.
      const items = (await harness.snapshot(ConversationsDoc, BG))?.items ?? {};
      const current = items[id];
      if (!current || current.titled === true || current.title !== shown) return false;
      const others = Object.entries(items)
        .filter(([key, entry]) => key !== id && !entry.archived)
        .sort(([, a], [, b]) => b.updated - a.updated)
        .slice(0, 30)
        .map(([, entry]) => entry.title);
      if (this.stopped) return false;
      const title = await shortName(withModelBudgetScope(models, modelCallSite(site, "titles")), this.studio.modelFor("titles"), TITLE_PROMPT, `${others.length ? `Titles already in use:\n${others.map((title) => `- ${title}`).join("\n")}\n\n` : ""}The first message:\n${text.slice(0, 3000)}`, this.titleAbort.signal);
      if (this.stopped || !title) return false;
      return await harness.commit(async (tx) => {
        const entry = (await tx.doc(ConversationsDoc)).items[id];
        if (!entry || entry.title !== shown || entry.titled === true || this.stopped) return false;
        entry.title = title;
        entry.titled = true;
        return true;
      }, BG);
    } catch (error) {
      if (!this.stopped) log.warn("conversation title failed", { conversation: id, ...errorFields(error) });
      return false;
    }
  }

  /**
   * Bring a conversation up to its agent before the user's next turn (product design §4.2). A newer version of a roster
   * agent takes over the conversation's instructions (its model stays the conversation's own choice), and what changed
   * since the user last spoke, skills and connectors mounted or taken off and a new version, is written as one line.
   * Mounts already apply from each turn; this makes the change visible where the work is.
   */
  async refreshAgent(id: string, context: Context = BG): Promise<void> {
    await this.followAgent(await this.conversation(id, context), id, context);
  }

  private async followAgent(conversation: Conversation, id: string, context: Context): Promise<void> {
    const { harness, engine, extensions } = this.studio;
    const entry = (await harness.snapshot(ConversationsDoc, context))?.items[id];
    const node = (await harness.snapshot(BindingDoc, conversation.id, context))?.node;
    if (!entry || !node) return;
    const view = await engine.organizationNode(node).catch(() => undefined);
    if (!view) return;
    const agent = entry.agent === "copilot" ? undefined : await extensions.resolveAgent(entry.agent);
    const assistant = entry.agent === "copilot" ? await extensions.assistant() : undefined;
    const playbook = agent ? agent.playbook : (assistant?.playbook ?? null);
    const now: AgentSeen = {
      seen: true,
      skills: Object.fromEntries(view.mounts.map((item) => [item.id, item.name])),
      connectors: Object.fromEntries(view.connectors.map((item) => [item.id, item.name])),
      ...(agent ? { version: agent.version } : {}),
      routing: view.routing,
      handoffs: Object.fromEntries(view.reports.filter((report) => report.handoff).map((report) => [report.id, JSON.stringify(report.handoff)])),
    };
    const seen = await harness.snapshot(AgentSeenDoc, conversation.id, context);
    // A new version of the agent's definition or of its Playbook (the Research Assistant's too) takes over its instructions.
    const newer = Boolean(agent && entry.agentVersion && agent.version !== entry.agentVersion);
    const playbookNewer = (agent || entry.agent === "copilot") && (playbook?.version ?? null) !== (entry.playbookVersion ?? null);
    const forgeKind = entry.agent === "forge" ? (await harness.snapshot(ForgeDoc, conversation.id, context))?.kind : undefined;
    const desired = entry.agent === "copilot" ? extensions.copilot : entry.agent === "forge" ? (forgeKind === "plugin" ? extensions.pluginForge : extensions.forge) : agent ? extensions.agent(agent, "conversation") : undefined;
    const current = await conversation.agent(context);
    const changedTools = desired && desired.map((item) => item.name).join("\n") !== current.extensions.map((item) => item.name).join("\n");
    const instructions = agent ? agent.instructions : (assistant?.instructions ?? "");
    // An agent's role is its node's (platform design §40.7): a new role changes its instructions under the same
    // definition and Playbook versions.
    const roleChanged = Boolean(agent) && withoutVersion(instructions) !== withoutVersion(current.instructions ?? "");
    const takesOver = newer || playbookNewer || roleChanged;
    // What the user is told is a change of what the agent reads, not of a version label: a migration that only moved
    // the same text into a Playbook changes nothing the agent does.
    const reworded = takesOver && withoutVersion(instructions) !== withoutVersion(current.instructions ?? "");
    if (desired && (takesOver || changedTools)) {
      await conversation.configure({ extensions: desired, ...(takesOver ? { instructions } : {}) }, context);
    }
    await harness.commit(async (tx) => {
      Object.assign(await tx.doc(AgentSeenDoc, conversation.id), now);
      const listed = (await tx.doc(ConversationsDoc)).items[id];
      if (listed && agent && newer) listed.agentVersion = agent.version;
      if (listed && playbookNewer) {
        if (playbook) listed.playbookVersion = playbook.version;
        else delete listed.playbookVersion;
      }
    }, context);
    // What it was told about working with others last time; a conversation seen before this was followed has nothing.
    const followed = seen?.routing !== undefined;
    const names = Object.fromEntries(view.reports.map((report) => [report.id, report.name]));
    const handoffs = followed ? [...new Set([...Object.keys(seen!.handoffs ?? {}), ...Object.keys(now.handoffs ?? {})])].filter((key) => seen!.handoffs?.[key] !== now.handoffs?.[key]).map((key) => names[key] ?? key) : [];
    const update: AgentUpdate = {
      agent: agent?.name ?? entry.agentName ?? "Research Assistant",
      skills: changes(seen?.skills ?? {}, now.skills),
      connectors: changes(seen?.connectors ?? {}, now.connectors),
      version: Boolean(reworded),
      routing: followed && seen!.routing !== now.routing,
      handoffs,
    };
    const changed = update.version || update.routing || update.handoffs.length > 0 || [update.skills, update.connectors].some((part) => part.added.length || part.removed.length);
    if (seen?.seen && changed) await conversation.submit({ type: "write", entry: { kind: "raqs.agent-updated", data: update } }, context);
  }

  /**
   * Start an improvement round in its loop's conversation, once: the executing agent's version in use now, a cleared
   * plan and a fresh context whose first input is the round's brief, shown as the round rather than as something the
   * user said. Earlier rounds stay in the transcript. A brief already delivered is not delivered again.
   */
  async startRound(id: string, round: { round: string; number: number; text: string; handoff: string; agent: string }, context: Context = BG): Promise<void> {
    const conversation = await this.conversation(id, context);
    const stream = await watchEvents(this.studio.harness, conversation.id, context);
    void stream.stop();
    if (stream.snapshot.entries.some((entry) => entry.kind === "raqs.round" && (entry.data as { round?: string } | undefined)?.round === round.round)) return;
    if (working(stream.snapshot)) throw new ConversationBusy(id);
    const agent = await this.studio.extensions.resolveAgent(round.agent);
    if (!agent) throw new RequestError(`The executing agent ${round.agent} is not on the roster`);
    const model = agent.model as ModelChoice | undefined;
    if (model) await this.requireSignIn(model.provider);
    else {
      const current = (await conversation.agent(context)).model;
      if (current) await this.requireSignIn(current.provider);
    }
    await conversation.configure(
      {
        instructions: agent.instructions,
        extensions: this.studio.extensions.agent(agent, "conversation"),
        ...(model ? { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinking } : {}),
      },
      context,
    );
    await this.studio.harness.commit(async (tx) => {
      // The round is the root request of the work it sets off.
      (await tx.doc(TurnDoc, conversation.id)).root = `round:${round.round}`;
      this.studio.runtime.pin(`round:${round.round}`);
      Object.assign(await tx.doc(PlanDoc, conversation.id), { plans: {}, order: [], next: 1 });
      const entry = (await tx.doc(ConversationsDoc)).items[id];
      if (entry) {
        Object.assign(entry, { agent: agent.id, agentName: agent.name, agentVersion: agent.version, updated: Date.now() });
        if (agent.playbook) entry.playbookVersion = agent.playbook.version;
        else delete entry.playbookVersion;
      }
    }, context);
    await conversation.reset(undefined, context);
    await conversation.submit(
      {
        type: "input",
        content: round.handoff,
        whenBusy: "followUp",
        requestId: `round:${round.round}`,
        entry: { kind: "raqs.round", data: { round: round.round, number: round.number, text: round.text, root: `round:${round.round}` } },
      },
      context,
    );
  }

  /** The platform's word on a round or a finished campaign (with its strategy), written into the conversation the
   * rounds run in, for the user and the agent to read. */
  async noteRound(id: string, note: { round: string; number: number; text: string; strategy?: string }, context: Context = BG): Promise<void> {
    const conversation = await this.conversation(id, context);
    await conversation.submit({ type: "write", requestId: `round-result:${note.round}`, entry: { kind: "raqs.round-result", data: note } }, context);
    // A finished campaign is the conversation's output, whether or not the agent answers the note.
    if (note.strategy) this.studio.extensions.outputs.schedule(conversation.id);
  }

  /** Stream descending entries in O(1) memory to locate the latest pi.assistant outcome within the current context,
   *  stopping immediately at the first pi.assistant or head-reset boundary (pi.reset). Never hard-caps at 64 entries. */
  private async tailAssistantEntries(conversation: Conversation, context: Context): Promise<EntryRecord[]> {
    let cursor: Parameters<Conversation["entries"]>[2];
    while (true) {
      const page = await conversation.entries({ order: "descending" }, 16, cursor, context);
      for (const entry of page.items) {
        if (entry.kind === "pi.assistant") return [entry];
        if (entry.kind === "pi.reset") return [];
      }
      if (!page.next) return [];
      cursor = page.next;
    }
  }

  /** Whether the conversation's agent is working now (O(1) via LiveDoc + InboxDoc; zero full-history replay). */
  async busy(id: string, context: Context = BG): Promise<boolean> {
    const conversation = await this.conversation(id, context);
    const [live, inbox] = await Promise.all([
      this.studio.harness.snapshot(LiveDoc, conversation.id, context),
      this.studio.harness.snapshot(InboxDoc, conversation.id, context),
    ]);
    if (live?.run) return true;
    const queued = inbox?.items ?? [];
    if (!queued.length) return false;
    const entries = await this.tailAssistantEntries(conversation, context);
    return working({ run: undefined, inbox: queued, entries });
  }

  /** Whether the conversation's agent is working now, and, when its last run ended because the model did not answer,
   * why (`failed`); `stalled` when inputs queued behind that run are left waiting for the next one. */
  async state(id: string, context: Context = BG): Promise<{ working: boolean; stalled?: string; failed?: string }> {
    const conversation = await this.conversation(id, context);
    const [live, inbox] = await Promise.all([
      this.studio.harness.snapshot(LiveDoc, conversation.id, context),
      this.studio.harness.snapshot(InboxDoc, conversation.id, context),
    ]);
    if (live?.run) return { working: true };
    const queued = inbox?.items ?? [];
    const entries = await this.tailAssistantEntries(conversation, context);
    const snap = { run: undefined, inbox: queued, entries };
    const stalled = stalledBy(snap);
    const failed = modelFailure(snap);
    return { working: working(snap), ...(stalled ? { stalled } : {}), ...(failed ? { failed } : {}) };
  }

  /** Whether a study's report has reached the conversation, and the conversation's agent is not working now. */
  async reportIn(id: string, study: string, context: Context = BG): Promise<{ delivered: boolean; busy: boolean }> {
    const conversation = await this.conversation(id, context);
    const stream = await watchEvents(this.studio.harness, conversation.id, context);
    void stream.stop();
    const delivered = stream.snapshot.entries.some((entry) => entry.kind === "raqs.work-report" && (entry.data as { study?: string } | undefined)?.study === study);
    return { delivered, busy: working(stream.snapshot) };
  }

  /** Whether a unit of the conversation that runs this study is paused (by the user, its plan or the agent above it),
   * so the study waits for it to be resumed or stopped rather than ending (§223). */
  async studyHeld(id: string, study: string, context: Context = BG): Promise<boolean> {
    const conversation = await this.conversation(id, context);
    const work = await this.studio.harness.snapshot(WorkDoc, conversation.id, context);
    return Object.values(work?.units ?? {}).some((unit) => unit.studyId === study && unit.status === "paused");
  }

  async abort(id: string, context: Context = BG): Promise<void> {
    await (await this.conversation(id, context)).abort(context);
  }

  /** End only the expired automatic-research request, preserving a later user turn and its unrelated work. */
  async stopRound(id: string, round: string, context: Context = BG): Promise<void> {
    const conversation = await this.conversation(id, context);
    const root = `round:${round}`;
    const harness = this.studio.harness;
    const unitBelongs = async (unit: string) => (await harness.snapshot(UnitInfoDoc, conversationId(unit)!, context))?.root === root;
    // The run's immutable input identities are stronger than the current TurnDoc: a later input can already be
    // queued/placed before its first model request updates that document. Never withdraw the user's queue.
    const belongs = async (input: SubmissionId) => {
      const submission = await harness.submission(input, context);
      const record = await submission?.status(context);
      if (record?.entry !== undefined) {
        let entry: EntryRecord | undefined;
        await harness.commit(async (tx) => { entry = await tx.entry(record.entry!); }, context);
        const data = entry?.data as { round?: string; unit?: string } | undefined;
        if (entry?.kind === "raqs.round") return data?.round === round;
        if (entry?.kind !== "raqs.work-report" || !data?.unit) return false;
        const unit = (await harness.snapshot(WorkDoc, conversation.id, context))?.units[data.unit];
        return unit ? unitBelongs(unit.conversation) : false;
      }
      const match = /^work-report:([1-9]\d*)$/.exec(record?.requestId ?? "");
      if (!match) return false;
      const task = await harness.getTask(Number(match[1]) as TaskId, context);
      const unit = (task?.input as { conversation?: string } | undefined)?.conversation;
      return task?.kind === "raqs.work-supervisor" && unit ? unitBelongs(unit) : false;
    };
    const stopRun = async () => {
      for (;;) {
        const run = (await harness.snapshot(LiveDoc, conversation.id, context))?.run;
        if (!run || !(await Promise.all(run.inputs.map(belongs))).every(Boolean)) return;
        await harness.abortTask(run.taskId, context);
        await harness.waitForTask(run.taskId, context);
      }
    };
    await stopRun();
    const work = await this.studio.harness.snapshot(WorkDoc, conversation.id, context);
    const owned = new Set<string>();
    for (const [name, unit] of Object.entries(work?.units ?? {})) {
      if (!(await unitBelongs(unit.conversation))) continue;
      owned.add(unit.conversation);
      if (["running", "waiting_input", "paused"].includes(unit.status)) await this.studio.extensions.work.stop(harness, conversation, name, "cancel", context);
    }
    // Let the existing supervisors record their returns before removing only their queued automatic replies.
    const reporting = (await harness.inspect(context)).tasks.map((task) => task.record).filter((task) =>
      task.conversationId === conversation.id && task.kind === "raqs.work-supervisor" && owned.has(String((task.input as { conversation?: string }).conversation)),
    );
    await Promise.all(reporting.map((task) => harness.waitForTask(task.id, context)));
    for (const submission of (await harness.inspect(context)).submissions) {
      if (submission.conversationId === conversation.id && submission.status === "queued" && await belongs(submission.id)) await harness.abortSubmission(submission.id, context, conversation.id);
    }
    await stopRun();
  }

  /** The studies a conversation's work started, a team's member studies included, and whether any of it still runs. */
  private async workOf(id: ConversationId, context: Context): Promise<{ studies: string[]; running: boolean }> {
    const studies: string[] = [];
    let running = false;
    const collect = async (key: ConversationId) => {
      const work = (await this.studio.harness.snapshot(WorkDoc, key, context)) ?? { units: {} };
      for (const unit of Object.values(work.units)) {
        if (unit.status === "running" || unit.status === "waiting_input") running = true;
        if (unit.studyId) studies.push(unit.studyId);
        const child = conversationId(unit.conversation);
        if (child !== undefined) await collect(child);
      }
    };
    await collect(id);
    return { studies, running };
  }

  /**
   * Delete a conversation: it leaves every list, and with it what only it holds (its units' answers and the replies
   * kept from it leave Artifacts). What it produced that has a home of its own stays: reports, comparisons,
   * strategies, data, and the files it wrote. Its work must have finished or been stopped first.
   */
  async remove(id: string, context: Context = BG): Promise<{ deleted: string }> {
    const conversation = await this.conversation(id, context);
    if ((await this.busy(id, context)) || (await this.workOf(conversation.id, context)).running) {
      throw new RequestError("Its work is still running; delete it once that work finishes or is stopped");
    }
    const invalidations: CommittedSourceInvalidation[] = [{ reason: "missing_conversation" }];
    // Phase 1: abort in-flight backfill and pre-arm Engine source_epoch fence under durable UID before deleting.
    this.studio.extensions.maintainer.abortInFlightBackfill(id, "plan_mode");
    const fenceKey = await this.engineFenceKey(id, context);
    await this.studio.engine.setConversationFence(fenceKey, { bump_source_epoch: true });

    await this.studio.extensions.outputs.release(conversation.id, context);
    // Phase 2: atomically capture durable fence identity + delete conversation + persist ordered invalidation in Harness.
    await this.studio.harness.commit(async (tx) => {
      await this.enqueueFenceTransitionInTx(tx, id, { decisions: "plan", deleted: true, invalidations });
      delete (await tx.doc(ConversationsDoc)).items[id];
    }, context);

    // Phase 3: flush ordered transitions to Engine (retracting any Ordering-B single-source backfill assets) and advance appliedSeq contiguously.
    await this.flushConversationFence(id, context);
    if (fenceKey.startsWith("conv-")) {
      await this.studio.engine.removeTurns(fenceKey).catch((error: unknown) => log.warn("history projection cleanup failed", errorFields(error)));
    }
    return { deleted: id };
  }

  /**
   * User history search (platform design §171). The native transcript tail versions each local conversation's
   * projection, including replies that complete after a search and edits that take earlier turns back.
   */
  async searchTurns(query: string, scope: { project?: string; archived?: boolean } = {}, context: Context = BG) {
    const { harness, engine } = this.studio;
    const inScope = (item: ConversationEntry) =>
      (scope.project === undefined || (scope.project === "none" ? !item.project : item.project === scope.project)) &&
      (scope.archived === undefined || item.archived === scope.archived);
    const before = (await harness.snapshot(ConversationsDoc, context))?.items ?? {};
    const reach = Object.entries(before).flatMap(([id, item]) => item.uid && inScope(item) ? [{ id, uid: item.uid }] : []);
    const { taken } = await engine.turnsTaken();
    for (let index = 0; index < reach.length; index += 8) {
      await Promise.all(reach.slice(index, index + 8).map(async ({ id, uid }) => {
        const conversation = await harness.conversation(conversationId(id)!, context);
        if (!conversation) return;
        const tail = (await conversation.entries({ order: "descending" }, 1, undefined, context)).items[0];
        if (taken[uid] === Number(tail?.id ?? 0)) return;
        const stream = await watchEvents(harness, conversation.id, context);
        void stream.stop();
        // Its own entries: a fork's view begins with its source's, which that conversation holds.
        const own = stream.snapshot.entries.filter((entry) => entry.conversationId === conversation.id);
        const turns = requestsOf([...visibleHistory(own).values()], new Set()).filter((request) => request.said.trim()).map((request) => ({ root: request.root, entry: request.entry, answer_entry: request.answerEntry ?? null, said: request.said, answer: request.answer, at: request.at }));
        await engine.syncTurns(uid, Number(own.at(-1)?.id ?? tail?.id ?? 0), turns);
      }));
    }
    const found = await engine.searchTurns(query, reach.map(item => item.uid));
    const current = (await harness.snapshot(ConversationsDoc, context))?.items ?? {};
    const local = new Map(reach.map(item => [item.uid, item.id]));
    return {
      ...found,
      turns: found.turns.flatMap((turn) => {
        const id = local.get(turn.conversation);
        if (id === undefined) return [];
        const item = current[id];
        return item?.uid === turn.conversation && inScope(item) ? [{ ...turn, conversation: id, title: item.title, project: item.project ?? null, archived: item.archived }] : [];
      }),
    };
  }

  /** Keep one of the agent's replies as an output (Artifacts, platform design §41), or stop keeping it. */
  async save(id: string, entry: number, keep: boolean, context: Context = BG): Promise<{ entry: number; output: string | null }> {
    const conversation = await this.conversation(id, context);
    if (keep) {
      const allEntries = (await conversation.context(context)).entries.filter((item) => item.conversationId === conversation.id);
      const targetIndex = allEntries.findIndex((item) => Number(item.id) === entry);
      const found = targetIndex >= 0 ? allEntries[targetIndex] : undefined;
      if (!replyText(found)) throw new RequestError("Only a reply of the agent can be saved");
      // RAQS-U06-R1 & RAQS-U12: Enforce the exact same verification gate on the backend save endpoint as in Studio Web:
      // refuse saving a reply from a turn that ended with unrecovered web verification failures or a turn-guard STILL_STOPPED notice.
      let turnStart = 0;
      for (let i = targetIndex; i >= 0; i -= 1) {
        if (allEntries[i]?.kind === "raqs.user" || allEntries[i]?.kind === "raqs.task-answer") {
          turnStart = i;
          break;
        }
      }
      let turnEnd = allEntries.length;
      for (let i = targetIndex + 1; i < allEntries.length; i += 1) {
        const k = allEntries[i]?.kind;
        if (k === "raqs.user" || k === "raqs.task-answer") {
          turnEnd = i;
          break;
        }
      }
      const turnSlice = allEntries.slice(turnStart, turnEnd);
      const resultMap = new Map<string, { isError?: boolean; details?: Record<string, unknown> }>();
      for (const e of turnSlice) {
        const msg = (e as { model?: readonly Message[] }).model?.[0];
        if (msg?.role === "toolResult") {
          const tr = msg as Extract<Message, { role: "toolResult" }> & { details?: Record<string, unknown> };
          resultMap.set(tr.toolCallId, { isError: tr.isError, details: tr.details });
        }
      }
      const webCalls: WebCallReceipt[] = [];
      let hasStillStopped = false;
      for (let i = 0; i < turnSlice.length; i += 1) {
        const e = turnSlice[i]!;
        if (e.kind === "raqs.notice" && isStillStoppedNoticeText((e.data as { text?: unknown } | undefined)?.text)) {
          hasStillStopped = true;
        }
        const msg = (e as { model?: readonly Message[] }).model?.[0];
        if (msg?.role === "assistant") {
          for (const block of msg.content) {
            if (block.type !== "toolCall") continue;
            if (block.name !== "web_read" && block.name !== "web_search") continue;
            const res = resultMap.get(block.id);
            if (!res) continue;
            const resUrl =
              typeof res.details?.source_url === "string"
                ? res.details.source_url
                : typeof res.details?.url === "string"
                  ? res.details.url
                  : undefined;
            webCalls.push({
              id: block.id,
              name: block.name,
              arguments: block.arguments as Record<string, unknown> | undefined,
              isError: res.isError,
              resultUrl: resUrl,
            });
          }
        }
      }
      if (hasStillStopped) {
        throw new RequestError("Cannot save this reply as an Artifact because the work it described was not executed in this turn.");
      }
      const unresolved = unrecoveredWebFailures(webCalls);
      if (unresolved.length > 0) {
        throw new RequestError(
          `Cannot save this reply as an Artifact because web verification failed for: ${unresolved.map((u) => u.label).join(", ")}.`,
        );
      }
    }
    await this.studio.harness.commit(async (tx) => {
      const doc = await tx.doc(SavedDoc, conversation.id);
      if (keep) doc.entries[String(entry)] = { at: Date.now() };
      else delete doc.entries[String(entry)];
    }, context);
    await this.studio.extensions.outputs.sync(conversation.id, context);
    return { entry, output: keep ? outputIdOf(id, `reply:${entry}`) : null };
  }

  /**
   * Take back the last user turn. Its running answer stops, units it started are cancelled and discarded, the plan
   * returns to what it was before the turn, and the turn leaves the model's context through one revert entry that
   * omits it. Nothing is deleted, and results recorded outside the conversation (datasets, runs) remain.
   */
  async revert(id: string, context: Context = BG): Promise<{ reverted: string; units: string[]; files: string[]; conflicts: string[]; stays: { unit: string; title: string; status: UnitStatus }[] }> {
    const conversation = await this.conversation(id, context);
    await conversation.abort(context);
    const entries = (await conversation.context(context)).entries;
    const start = entries.findLastIndex((entry) => entry.kind === "raqs.user" && entry.conversationId === conversation.id);
    if (start < 0) throw new RequestError("There is no turn to take back");
    const turn = entries.slice(start);
    const calls = new Set(
      turn.flatMap((entry) => (entry.model ?? []).flatMap((message) => (message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])) : []))),
    );
    const work = (await this.studio.harness.snapshot(WorkDoc, conversation.id, context)) ?? { units: {} };
    const units = Object.entries(work.units).filter(([, unit]) => calls.has(unit.origin.split("/").slice(1).join("/")));
    // Marked first, so however each run settles while it stops, it is discarded and reports nothing.
    if (units.length) {
      await this.studio.harness.commit(async (tx) => {
        const doc = await tx.doc(WorkDoc, conversation.id);
        for (const [name] of units) doc.units[name]!.takenBack = true;
        doc.outputsRevision = (doc.outputsRevision ?? 0) + 1;
      }, context);
      this.studio.extensions.outputs.schedule(conversation.id);
    }
    for (const [name, unit] of units) if (["running", "waiting_input", "paused"].includes(unit.status)) await this.studio.extensions.work.stop(this.studio.harness, conversation, name, "cancel", context);
    const before = start > 0 ? entries[start - 1]!.id : undefined;
    const plan = before !== undefined ? await this.studio.harness.snapshotAsOf(PlanDoc, conversation.id, before, context) : undefined;
    const started = new Set(units.map(([name]) => name));
    // Earlier work the turn stopped, paused or discarded (work_stop, a plan revision's restarted steps, a cancelled
    // plan): a stop is not undone (§59), so the revert says so, to the page and to the model, which no longer sees the
    // turn (C1 on r50: after take-back the assistant called a team the turn had discarded "paused").
    const hit = new Set<string>();
    for (const entry of turn) {
      for (const message of entry.model ?? []) {
        if (message.role === "assistant") {
          for (const block of message.content) {
            if (block.type !== "toolCall") continue;
            const args = block.arguments as { unit?: unknown; plan?: unknown; step?: unknown; action?: unknown };
            if (block.name === "work_stop" && typeof args.unit === "string") hit.add(args.unit);
            if (block.name === "plan_control" && args.action !== "resume" && args.step === undefined) for (const [name, unit] of Object.entries(work.units)) if (unit.plan === args.plan) hit.add(name);
          }
        }
        const details = message.role === "toolResult" && !message.isError && message.toolName === "plan_set" ? (message as { details?: { plan?: string; invalidated?: string[] } }).details : undefined;
        if (details?.invalidated?.length) for (const [name, unit] of Object.entries(work.units)) if (unit.plan === details.plan && unit.step && details.invalidated.includes(unit.step)) hit.add(name);
        const control = message.role === "toolResult" && !message.isError && message.toolName === "plan_control" ? (message as { details?: { plan?: string; affected?: string[] } }).details : undefined;
        if (control?.affected?.length) for (const [name, unit] of Object.entries(work.units)) if (unit.plan === control.plan && unit.step && control.affected.includes(unit.step)) hit.add(name);
      }
    }
    const records: Record<string, UnitRecord> = work.units;
    const stays = [...hit]
      .filter((name) => !started.has(name) && ["stopped", "discarded", "paused"].includes(records[name]?.status ?? ""))
      .map((name) => ({ unit: name, title: records[name]!.title, status: records[name]!.status }));
    // Files the turn changed, itself or through the units it started, go back to their content before the turn; a file
    // changed again since is left alone and reported.
    const unitConversations = new Set(units.map(([, unit]) => unit.conversation));
    const history = (await this.studio.harness.snapshot(FileHistoryDoc, context))?.files ?? {};
    const undo: { path: string; to: string | null; from: string | null }[] = [];
    const conflicts: string[] = [];
    for (const [path, versions] of Object.entries(history)) {
      const changed = versions.filter(
        (version) => (version.conversation === String(conversation.id) && version.call !== undefined && calls.has(version.call)) || unitConversations.has(version.conversation ?? ""),
      );
      if (!changed.length) continue;
      const now = this.studio.files.capture(path);
      // Already as it was before the turn: a take-back cut short is taken back again without a conflict.
      if (now === changed[0]!.before) continue;
      if (now !== changed.at(-1)!.sha) conflicts.push(path);
      else undo.push({ path, to: changed[0]!.before, from: changed.at(-1)!.sha });
    }
    for (const item of undo) this.studio.files.put(item.path, item.to);
    // Reports of units the turn did not start stay visible: their results are still the conversation's.
    const omitted = turn.filter((entry) => !(entry.kind === "raqs.work-report" && !started.has(String((entry.data as { unit?: string } | undefined)?.unit))));
    // Phase 1 (Pre-Arm Engine source_epoch fence BEFORE committing raqs.revert):
    // Blocks any concurrent in-flight backfill save/propose or HTTP proposal adoption holding the prior source_epoch
    // without destructively retracting anything if a crash occurs before Harness commits.
    const takenEntryId = Number(turn[0]!.id);
    const takenRootForFence = typeof (turn[0]!.data as { root?: unknown } | undefined)?.root === "string"
      ? String((turn[0]!.data as { root: string }).root).trim()
      : "";
    const revertInvalidation: CommittedSourceInvalidation = {
      entry_id: takenEntryId,
      ...(takenRootForFence ? { root: takenRootForFence } : {}),
      reason: "taken_back",
    };
    this.studio.extensions.maintainer.abortInFlightBackfill(id, "source_invalidated");
    const fenceKey = await this.engineFenceKey(id, context);
    await this.studio.engine.setConversationFence(fenceKey, { bump_source_epoch: true });

    // Phase 2 (Authoritative Harness Commit): append raqs.revert AND durable ConversationFencesDoc invalidation atomically.
    await conversation.commit(async (tx) => {
      // The plans go back to how they stood before the turn: a plan it made is gone, one it changed is restored at a
      // newer revision, and the others are left as they are. Plan ids are never reused.
      const current = await tx.doc(PlanDoc, conversation.id);
      const restored = plain(plan ?? { plans: {}, order: [], next: 1 });
      for (const id of Object.keys(current.plans)) if (!restored.plans[id]) delete current.plans[id];
      for (const [id, earlier] of Object.entries(restored.plans)) {
        const now = current.plans[id];
        if (now && JSON.stringify(plain(now)) === JSON.stringify(earlier)) continue;
        current.plans[id] = { ...earlier, revision: Math.max(now?.revision ?? 0, earlier.revision) + 1 };
      }
      current.order = restored.order;
      current.next = Math.max(current.next, restored.next);
      const doc = await tx.doc(WorkDoc, conversation.id);
      for (const name of started) doc.units[name]!.status = "discarded";
      if (started.size) doc.outputsRevision = (doc.outputsRevision ?? 0) + 1;
      // Facts the taken-back request made leave with it (§76).
      const takenRoot = (turn[0]!.data as { root?: string } | undefined)?.root;
      if (takenRoot) await retractRequest(tx, conversation.id, takenRoot);
      for (const item of undo) await WorkspaceFiles.record(tx, item.path, { sha: item.to, before: item.from, at: Date.now(), by: "revert", conversation: String(conversation.id) });
      await this.enqueueFenceTransitionInTx(tx, id, { invalidations: [revertInvalidation] });
      await tx.appendEntry(conversation.id, {
        kind: "raqs.revert",
        data: { turn: turn[0]!.id, units: [...started], ...(stays.length ? { stays } : {}) },
        edits: omitted.map((entry) => ({ target: entry.id, action: "omit" as const })),
        // Said as past and apart from what follows (C1 r52, finding 139: read beside the next request, a cancellation
        // just made was reported as undone).
        ...(stays.length
          ? { model: [{ role: "system" as const, content: `[Earlier, the user took back a request, and the platform undid what that request did, except this: ${stays.map((item) => `${item.unit} "${item.title}" was ${item.status === "paused" ? "paused by it and stays paused (work_send resumes it)" : `${item.status === "discarded" ? "discarded" : "stopped"} by it and stays so, with its studies`}`).join("; ")}. Start new work where it is needed. This note is about that earlier request only: what the user asks next, and what you do for it, is new.]`, timestamp: Date.now() }] }
          : {}),
      });
    }, context);

    // Phase 3 (Ordered Engine Invalidation Commit & Ordering-B Retraction): flush pending transitions in exact order
    // and advance `appliedSeq` only to the contiguous seq acknowledged by the Engine.
    await this.flushConversationFence(id, context);

    // What the turn produced is no longer the conversation's: its units are discarded, its plans and files restored.
    this.studio.extensions.outputs.schedule(conversation.id);
    return { reverted: String(turn[0]!.id), units: [...started], files: undo.map((item) => item.path), conflicts, stays };
  }

  /**
   * Move a conversation to another model, for example when its provider is down; the next request uses it and units
   * started afterwards begin with it. Refused before anything changes when that model has no sign-in.
   */
  async setModel(id: string, model: ModelChoice, context: Context = BG): Promise<ConversationSummary> {
    const conversation = await this.conversation(id, context);
    if (!this.studio.models.getModel(model.provider, model.modelId)) throw new RequestError(`Unknown model ${model.provider}/${model.modelId}`);
    if (!isThinkingLevel(model.thinking)) throw new RequestError(`Thinking must be one of ${THINKING_LEVELS.join(", ")}`);
    await this.requireSignIn(model.provider);
    await conversation.configure({ model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinking }, context);
    return await this.studio.harness.commit(async (tx) => {
      const entry = (await tx.doc(ConversationsDoc)).items[id]!;
      entry.model = { provider: model.provider, modelId: model.modelId, thinking: model.thinking };
      return { id, ...plain(entry) } as ConversationSummary;
    }, context);
  }

  /** A Forge conversation: building an agent or plugin with automatic sandbox verification. */
  async createForge(title = DEFAULT_TITLE, context: Context = BG, initial?: Pick<ForgeState, "kind" | "mode" | "target" | "targetBasis" | "original" | "mounts" | "pluginBase" | "auto">): Promise<ConversationSummary> {
    const { harness, extensions, settings } = this.studio;
    const model = settings.model;
    await this.requireSignIn(model.provider);
    const now = Date.now();
    const entry: ConversationEntry = { uid: `conv-${randomUUID()}`, title: title.slice(0, 200), agent: "forge", agentName: "Agent Builder", model: { ...model }, created: now, updated: now, archived: false, titled: false };
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinking, extensions: initial?.kind === "plugin" ? extensions.pluginForge : extensions.forge },
        init: async (tx, id) => {
          Object.assign(await tx.doc(BindingDoc, id), { kind: "workspace", node: BUILDER });
          Object.assign(await tx.doc(ForgeDoc, id), initial ?? {});
          await configure(tx, id, { cwd: conversationFolder(conversationKey(id)) });
          (await tx.doc(ConversationsDoc)).items[conversationKey(id)] = entry;
        },
      },
      context,
    );
    const key = conversationKey(conversation.id);
    await this.initializeFence(key, decisionMode(entry.decisions), context);
    return { id: key, ...entry };
  }

  /** Active non-archived Forge builds that have started work, for unified live status in `/agents` Proposed changes. */
  async activeForgeBuilds(context: Context = BG) {
    const listed = (await this.list(context, false)).filter((item) => item.agent === "forge");
    const active = await Promise.all(
      listed.map(async (entry) => {
        const key = conversationId(entry.id);
        if (!key) return undefined;
        const [state, live] = await Promise.all([
          this.studio.harness.snapshot(ForgeDoc, key, context),
          this.studio.harness.snapshot(LiveDoc, key, context),
        ]);
        if (!state || state.phase === "published" || state.phase === "cancelled") return undefined;
        const liveTask = live?.run
          ? await this.studio.harness.getTask(live.run.taskId, context).catch(() => undefined)
          : undefined;
        const turnRunning = Boolean(
          live?.run && (!liveTask || (!liveTask.abortRequested && liveTask.state.status !== "terminal")),
        );
        const smokeTask =
          state.phase === "smoke" && state.currentSmoke !== undefined
            ? await this.studio.harness.getTask(state.currentSmoke as TaskId, context).catch(() => undefined)
            : undefined;
        const smokeRunning = Boolean(
          smokeTask && !smokeTask.abortRequested && smokeTask.state.status !== "terminal",
        );
        const busy = turnRunning || smokeRunning;
        // W3-RQ-SUP-01: Persist orphaned smoke-phase recovery directly to ForgeDoc (CAS-safe) rather than returning a read-only DTO.
        let effectivePhase = state.phase;
        let effectiveReason: string | null = state.reason ?? null;
        if (state.phase === "smoke" && !busy) {
          const healReason = state.reason || "Sandbox verification was interrupted; open the builder to retry or discard.";
          const expectedSmoke = state.currentSmoke;
          const healed = await this.studio.harness.commit(async (tx) => {
            const doc = await tx.doc(ForgeDoc, key);
            if (doc.phase !== "smoke" || doc.currentSmoke !== expectedSmoke) return false;
            doc.phase = "review";
            delete doc.currentSmoke;
            if (!doc.reason) doc.reason = healReason;
            return true;
          }, context).catch(() => false);
          if (healed) {
            effectivePhase = "review";
            effectiveReason = state.reason ?? healReason;
          }
        }
        const hasDraft = Boolean(state.draft || state.plugin || state.attempt);
        if (!busy && !hasDraft && state.revision === 0) return undefined;
        const draftName = state.draft?.name ?? state.plugin?.name ?? entry.title;
        const summary = state.draft?.card.summary ?? state.plugin?.description ?? state.original?.card.summary ?? "";
        const results = state.smoke?.results ?? [];
        return {
          id: entry.id,
          title: entry.title,
          kind: state.kind ?? "agent",
          mode: state.mode,
          phase: effectivePhase,
          busy,
          revision: state.revision ?? 0,
          round: state.rounds.smoke,
          draftName,
          summary,
          passedCount: results.filter((r) => r.passed).length,
          trialCount: results.length || (state.draft?.samples.length ?? (state.plugin ? state.plugin.skills.reduce((n, s) => n + s.samples.length, 0) + state.plugin.agents.reduce((n, a) => n + a.samples.length, 0) : 0)),
          reason: effectiveReason,
          updated: entry.updated,
        };
      }),
    );
    return active.filter((item): item is NonNullable<typeof item> => Boolean(item));
  }

  /** Token and cost totals of the conversation and of every unit below it, at any depth (a team's members, the units a
   * unit started), per model. Units are keyed by their path of names: u3, u3/u1. */
  async usage(id: string, context: Context = BG) {
    const conversation = await this.conversation(id, context);
    const own = (await this.studio.harness.snapshot(UsageDoc, conversation.id, context)) ?? { models: {}, tools: {} };
    const units: Record<string, UsageState> = {};
    const below = async (parent: ConversationId, path: string, depth: number): Promise<void> => {
      if (depth > MAX_NESTING) return;
      const work = (await this.studio.harness.snapshot(WorkDoc, parent, context)) ?? { units: {} };
      for (const [name, unit] of Object.entries(work.units)) {
        const key = conversationId(unit.conversation);
        if (key === undefined) continue;
        const at = path ? `${path}/${name}` : name;
        units[at] = (await this.studio.harness.snapshot(UsageDoc, key, context)) ?? { models: {}, tools: {} };
        await below(key, at, depth + 1);
      }
    };
    await below(conversation.id, "", 1);
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
    for (const state of [own, ...Object.values(units)]) {
      for (const usage of Object.values(state.models)) {
        total.input += usage.input;
        total.output += usage.output;
        total.cacheRead += usage.cacheRead;
        total.cacheWrite += usage.cacheWrite;
        total.totalTokens += usage.totalTokens;
        total.cost += usage.cost.total;
      }
    }
    return { conversation: own, units, total };
  }

  /** Replace the last message: take its turn back, then send the new text. */
  async edit(id: string, text: string, options: SendOptions = {}, context: Context = BG) {
    await this.revert(id, context);
    return await this.send(id, text, options, context);
  }

  /**
   * Start the model's context over at the user's request, keeping the goal. The handoff is built from facts only
   * (the user's own words, the work and evidence the conversation has) and never summarizes the abandoned context,
   * so a wrong turn cannot carry over into the new one.
   */
  async restart(id: string, context: Context = BG): Promise<{ handoff: string }> {
    const site = modelCallSite(await factSite(this.studio.harness, conversationId(id)!, context), "episodes");
    const models = withModelBudgetScope(this.studio.models, site);
    const conversation = await this.conversation(id, context);
    await conversation.abort(context);
    const entries = (await conversation.context(context)).entries;
    const said = entries.filter((entry) => entry.kind === "raqs.user").map((entry) => String((entry.data as { text?: string } | undefined)?.text ?? ""));
    if (!said.length) throw new RequestError("There is nothing to start over from");
    const work = (await this.studio.harness.snapshot(WorkDoc, conversation.id, context)) ?? { units: {} };
    const binding = await this.studio.harness.snapshot(BindingDoc, conversation.id, context);
    await replayPendingExposureReceipts(this.studio.engine, this.studio.harness, context, id);
    const exposure = await this.studio.harness.snapshot(MemoryExposureDoc, conversation.id, context);
    const memoryEnabled = this.studio.runtime.on("memory_recall");
    const sanitization = await fetchMemorySanitization(this.studio.engine, scopesOf(binding), memoryEnabled, exposure);
    const restartOriginSan = await resolveOriginSanitizations(this.studio.engine, binding, memoryEnabled, exposure);
    const withdrawnOnly = [
      ...sanitization.entries,
      ...[...restartOriginSan.values()].flatMap((s) => s.entries),
    ].filter((entry) => !entry.active);
    // C4-TDD-MEM-05: Compute tainted child Work units/studies so soft & hard restart handoffs scrub tainted unit titles/handles.
    const taintedDerived = await computeTaintedDerivedArtifacts(
      this.studio.harness,
      conversation.id,
      { ...sanitization, exposure, ...(restartOriginSan.size ? { originSanitization: restartOriginSan } : {}) },
      context,
      this.studio.engine,
    );
    // W3-RQ-M02 / W3-RQ2-P1-09 / W3-RQ3-P1-08: Collect child unit workMemoryRefs validating each specialist child's
    // direct refs against THAT child's agent-node scope pinned strictly to recipient's current `BindingDoc.project`.
    const restartWorkDoc = await this.studio.harness.snapshot(WorkDoc, conversation.id, context);
    const validRestartChildRefs: MemoryExposureRef[] = [];
    const selfRestartScopeKey = JSON.stringify(scopesOf(binding));
    const restartChildSanCache = new Map<string, Awaited<ReturnType<typeof fetchMemorySanitization>>>(restartOriginSan);
    if (memoryEnabled && !sanitization.lookupFailed) {
      const parentValidity = {
        ...sanitization,
        exposure,
        ...(restartOriginSan.size ? { originSanitization: restartOriginSan } : {}),
      };
      for (const u of Object.values(restartWorkDoc?.units ?? {})) {
        const uCid = conversationId(u.conversation);
        if (uCid === undefined) continue;
        const [uInfo, uExp, uBinding] = await Promise.all([
          this.studio.harness.snapshot(UnitInfoDoc, uCid, context),
          this.studio.harness.snapshot(MemoryExposureDoc, uCid, context),
          this.studio.harness.snapshot(BindingDoc, uCid, context),
        ]);
        for (const ref of uInfo?.delegationMemoryRefs ?? []) {
          if (!isExposureRefInvalid(ref, parentValidity)) validRestartChildRefs.push(ref);
        }
        const directRefs = workMemoryRefs(undefined, uExp);
        if (!directRefs.length) continue;
        const childScopes = pinnedSpecialistScopes(uBinding, binding);
        const childScopeKey = JSON.stringify(childScopes);
        let childSan = childScopeKey === selfRestartScopeKey ? sanitization : restartChildSanCache.get(childScopeKey);
        if (!childSan) {
          childSan = await fetchMemorySanitization(this.studio.engine, childScopes, memoryEnabled, uExp);
          restartChildSanCache.set(childScopeKey, childSan);
        }
        const childValidity = {
          ...childSan,
          exposure: uExp,
          ...(restartChildSanCache.size ? { originSanitization: restartChildSanCache } : {}),
        };
        for (const ref of directRefs) {
          if (!isExposureRefInvalid(ref, childValidity)) {
            validRestartChildRefs.push(
              !ref.originScopes?.length && childScopeKey !== selfRestartScopeKey ? { ...ref, originScopes: childScopes } : ref,
            );
          }
        }
      }
    }
    const unitLines = Object.entries(work.units).map(([name, unit]) => {
      if (taintedDerived.taintedUnitNames?.has(name)) {
        return `- ${name} "[withdrawn memory omitted from work unit]" [${unit.status}]`;
      }
      const cleanTitle = withdrawnOnly.length ? redactMemoryText(unit.title, withdrawnOnly, "[withdrawn memory omitted]") : unit.title;
      return `- ${name} "${cleanTitle}" [${unit.status}]${unit.studyId && !taintedDerived.taintedStudyIds?.has(unit.studyId) ? ` study ${unit.studyId}` : ""}`;
    });
    const commitRestartInvalidations = async (
      invalidations: CommittedSourceInvalidation[],
      afterCommit?: () => Promise<void>,
    ) => {
      this.studio.extensions.maintainer.abortInFlightBackfill(id, "source_invalidated");
      const fenceKey = await this.engineFenceKey(id, context);
      await this.studio.engine.setConversationFence(fenceKey, { bump_source_epoch: true });
      await this.studio.harness.commit(async (tx) => {
        await this.enqueueFenceTransitionInTx(tx, id, { ...(invalidations.length ? { invalidations } : {}) });
      }, context);
      if (afterCommit) await afterCommit();
      await this.flushConversationFence(id, context);
    };
    // §70 & roadmap §3.4: off-track soft restart keeps earlier clean parts verbatim and only the user's words of the
    // off-track tail (discarding abandoned assistant reasoning), while enforcing memory withdrawal/off/fail-closed hard penetration.
    if (this.studio.runtime.value("episodes") !== "off") {
      const plans = (await this.studio.harness.snapshot(PlanDoc, conversation.id, context))?.plans ?? {};
      const existing = (await this.studio.harness.snapshot(EpisodeDoc, conversation.id, context))?.parts ?? [];
      const episodeOriginOpt = restartChildSanCache.size ? { originSanitization: restartChildSanCache } : {};
      const cleanedExisting = sanitizePartsForMemory(existing, {
        enabled: true,
        entries: withdrawnOnly,
        lookupFailed: false,
        ...(sanitization.lookupFailed ? {} : { currentReadable: sanitization.currentReadable, hadContentChangeIds: sanitization.hadContentChangeIds }),
        ...episodeOriginOpt,
        exposure,
      }).parts;
      const rawRequests = unarchivedRequests(
        cleanedExisting,
        requestsOf(entries, new Set(Object.values(plans).flatMap((plan) => (plan.root ? [plan.root] : [])))),
      );
      const requests = sanitizeRequestsForMemory(rawRequests, { ...sanitization, ...episodeOriginOpt, exposure });
      const cuts = requests.length ? cut(requests, await readParts(models, this.studio.modelFor("episodes"), requests, { mode: "restart" })) : [];
      const parts = cuts.length ? partsAfter(cleanedExisting, requests, cuts, exposure) : cleanedExisting;
      const handoffParts = sanitizePartsForMemory(parts, { ...sanitization, ...episodeOriginOpt, exposure }).parts;
      const handoff = parts.length > 1 || cuts.length > 1 ? episodeHandoff(handoffParts, unitLines) : undefined;
      if (handoff) {
        const wrongCut = cuts.at(-1);
        const wrongRoots = wrongCut
          ? requests.slice(wrongCut.start, wrongCut.end + 1).map((req) => req.root).filter(Boolean)
          : [];
        const keptRoots = parts
          .filter((part) => !part.wrong)
          .flatMap((part) => part.roots)
          .filter(Boolean);
        const wrongInvalidations: CommittedSourceInvalidation[] = wrongCut
          ? requests.slice(wrongCut.start, wrongCut.end + 1).map((req) => ({
              entry_id: Number(req.entry),
              ...(req.root ? { root: req.root } : {}),
              reason: "off_track_episode",
            }))
          : [];
        // W3-RQ-MEM-01: Never persist temporary Engine outage omission notices into EpisodeDoc!
        if (!sanitization.lookupFailed) {
          await commitAndSyncEpisodes(this.studio.engine, this.studio.harness, id, conversation.id, parts, context);
        }
        let activeHandoffRefs: MemoryExposureRef[] = [];
        if (memoryEnabled && !sanitization.lookupFailed) {
          const validity = {
            ...sanitization,
            exposure,
            ...(restartChildSanCache.size ? { originSanitization: restartChildSanCache } : {}),
          };
          for (const part of handoffParts) {
            if (part.wrong) continue;
            for (const item of part.items ?? []) {
              if (item.answer.startsWith("[Assistant answer omitted")) continue;
              const refs = mergeExposureRefs(item.memoryRefs, exposureRefsForRoot(exposure, item.root, "direct"));
              const covered = new Set(refs.map((ref) => ref.id));
              for (const mid of item.memoryIds ?? []) if (mid && !covered.has(mid)) refs.push({ id: mid });
              activeHandoffRefs = mergeExposureRefs(
                activeHandoffRefs,
                refs.filter((ref) => !isExposureRefInvalid(ref, validity)),
              );
            }
          }
          // Merge origin-scope-validated child unit workMemoryRefs into handoff taint provenance (W3-RQ2-P1-09).
          if (validRestartChildRefs.length) {
            activeHandoffRefs = mergeExposureRefs(activeHandoffRefs, validRestartChildRefs);
          }
        }
        const softBoundaryRoot =
          keptRoots.at(-1) ??
          entries
            .filter((item) => item.kind === "raqs.user")
            .map((item) => (typeof (item.data as { root?: unknown } | undefined)?.root === "string" ? String((item.data as { root: string }).root).trim() : ""))
            .filter(Boolean)
            .at(-1);
        // W3-RQ-M02: On Engine outage (`sanitization.lookupFailed === true`), NEVER write `summaryTaint[digest]=[]`!
        // Leave `summaryTaint` unset (fail-closed quarantine) and record ONLY `summaryBoundaryRoot`.
        if (sanitization.lookupFailed) {
          if (softBoundaryRoot) {
            await recordMemoryExposure(this.studio.harness, conversation.id, context, {
              summaryBoundaryOnly: { digest: summaryDigest(handoff), boundaryRoot: softBoundaryRoot },
            });
          }
        } else {
          await recordMemoryExposure(this.studio.harness, conversation.id, context, {
            summaryTaint: {
              digest: summaryDigest(handoff),
              memoryIds: [...new Set(activeHandoffRefs.map((ref) => ref.id))],
              memoryRefs: activeHandoffRefs,
              ...(softBoundaryRoot ? { boundaryRoot: softBoundaryRoot } : {}),
            },
          });
        }
        await commitRestartInvalidations(wrongInvalidations, async () => {
          await conversation.reset(handoff, context);
          const recent = await conversation.entries({ order: "descending" }, 10, undefined, context);
          const resetEntry = recent.items.find((entry) => entry.kind === "pi.reset");
          await this.studio.harness.commit(async (tx) => {
            for (const wrongRoot of wrongRoots) {
              await retractRequest(tx, conversation.id, wrongRoot);
            }
            const doc = await tx.doc(EpisodeDoc, conversation.id);
            doc.restarts = [
              ...(doc.restarts ?? []),
              {
                ...(resetEntry ? { resetEntryId: Number(resetEntry.id) } : {}),
                keptRoots: [...new Set(keptRoots)],
                wrongRoots: [...new Set(wrongRoots)],
                at: Date.now(),
              },
            ];
          }, context);
        });
        return { handoff };
      }
      // One part, all of it gone wrong: nothing clean to keep, so the note below, as before.
    }
    const cleanSaid = withdrawnOnly.length ? said.map((text) => redactMemoryText(text, withdrawnOnly, "[withdrawn memory omitted]")) : said;
    const handles = new Map<string, string>();
    for (const entry of entries) {
      for (const message of entry.model ?? []) {
        if (message.role !== "toolResult") continue;
        const details = (message.details ?? {}) as Record<string, unknown>;
        const handle = [details.study_id, details.artifact_id, details.evidence_ref].find((value): value is string => typeof value === "string");
        if (handle && !taintedDerived.taintedStudyIds?.has(handle) && !handles.has(handle)) handles.set(handle, message.toolName);
      }
    }
    const lines = [
      "The earlier context of this conversation was cleared at the user's request because the work went off track. Continue from this note; do not repeat an approach the user rejected, and ask when it is unclear what to keep.",
      `The user's goal, in their words: "${cleanSaid[0]!.slice(0, 2000)}"`,
      ...(cleanSaid.length > 1 ? ["Their later instructions, oldest first:", ...cleanSaid.slice(1).slice(-3).map((text) => `- "${text.slice(0, 1000)}"`)] : []),
      ...(unitLines.length ? ["Work units of this conversation (read results with work_result):", ...unitLines] : []),
      ...(handles.size ? ["Evidence handles produced so far:", ...[...handles].slice(-20).map(([handle, tool]) => `- ${handle} (${tool})`)] : []),
    ];
    const handoff = lines.join("\n");
    const hardInvalidations: CommittedSourceInvalidation[] = entries
      .filter((item) => item.kind === "raqs.user")
      .map((item) => {
        const root = typeof (item.data as { root?: unknown } | undefined)?.root === "string" ? String((item.data as { root: string }).root).trim() : "";
        return { entry_id: Number(item.id), ...(root ? { root } : {}), reason: "reset_boundary" };
      });
    // C4-TDD-MEM-05 / W3-RQ-M02: Record summaryTaint (merging child workMemoryRefs) for hard-restart handoff,
    // and NEVER write empty `summaryTaint[digest]=[]` on Engine outage (`sanitization.lookupFailed === true`)!
    let activeHardRefs: MemoryExposureRef[] = [];
    if (memoryEnabled && !sanitization.lookupFailed) {
      const validity = {
        ...sanitization,
        exposure,
        ...(restartChildSanCache.size ? { originSanitization: restartChildSanCache } : {}),
      };
      if (exposure) {
        for (const inv of hardInvalidations) {
          if (!inv.root) continue;
          activeHardRefs = mergeExposureRefs(
            activeHardRefs,
            exposureRefsForRoot(exposure, inv.root, "direct").filter((ref) => !isExposureRefInvalid(ref, validity)),
          );
        }
      }
      if (validRestartChildRefs.length) {
        activeHardRefs = mergeExposureRefs(activeHardRefs, validRestartChildRefs);
      }
    }
    const hardBoundaryRoot = hardInvalidations
      .map((inv) => inv.root)
      .filter((r): r is string => Boolean(r))
      .at(-1);
    if (sanitization.lookupFailed) {
      if (hardBoundaryRoot) {
        await recordMemoryExposure(this.studio.harness, conversation.id, context, {
          summaryBoundaryOnly: { digest: summaryDigest(handoff), boundaryRoot: hardBoundaryRoot },
        });
      }
    } else {
      await recordMemoryExposure(this.studio.harness, conversation.id, context, {
        summaryTaint: {
          digest: summaryDigest(handoff),
          memoryIds: [...new Set(activeHardRefs.map((ref) => ref.id))],
          memoryRefs: activeHardRefs,
          ...(hardBoundaryRoot ? { boundaryRoot: hardBoundaryRoot } : {}),
        },
      });
    }
    await commitRestartInvalidations(hardInvalidations, async () => {
      await conversation.reset(handoff, context);
      await this.studio.harness.commit(async (tx) => {
        for (const inv of hardInvalidations) {
          if (inv.root) await retractRequest(tx, conversation.id, inv.root);
        }
      }, context);
    });
    return { handoff };
  }

  /** Coding-agent style events from the current snapshot onward, for live views. */
  async follow(id: string, context: Context = BG): Promise<AgentEventStream> {
    const conversation = await this.conversation(id, context);
    return await watchEvents(this.studio.harness, conversation.id, context);
  }

  private async requireSignIn(provider: string): Promise<void> {
    const signedIn = await this.studio.models.checkAuth(provider).catch(() => undefined);
    if (!signedIn) throw new SignInRequired(provider);
  }

  async conversation(id: string, context: Context = BG) {
    const index = await this.studio.harness.snapshot(ConversationsDoc, context);
    const key = conversationId(id);
    const conversation = key !== undefined && index?.items[id] ? await this.studio.harness.conversation(key, context) : undefined;
    if (!conversation) throw new ConversationNotFound(id);
    return conversation;
  }
}
