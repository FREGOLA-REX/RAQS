// The Memory Maintainer (platform design §49.9): one built-in agent for the organization that decides who reads each
// memory entry, from the platform's evidence. It runs in the background when memory events wait (an entry saved for
// fewer readers than all research, a group's entries fallen back when its agent left, an entry that did not reach an
// agent that needed it), each time in a conversation of its own that no one hands work to and the user does not talk
// in. Its changes go through the engine's guarded operations; each is a version the user sees and can take back.

import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { type ConversationId, defineDoc, defineExtension, defineTool, type Extension, type Harness, section, type SubmissionRecord, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { ensureBuiltin } from "../agents/builtin.ts";
import { type AgentDefinition } from "../agents/roster.ts";
import { type EngineClient, EngineError, type MemoryChangeResult, type MemoryEntryView, type MemoryEvent } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { ModelChoice } from "../models/index.ts";
import { decisionMode, type DecisionMode } from "../shared/decisions.ts";
import { type Binding, BindingDoc, conversationEngineKey, ConversationFencesDoc, ConversationsDoc, conversationId, conversationKey } from "./documents.ts";
import { fetchMemorySanitization, MemoryExposureDoc, recordMemoryExposure, replayPendingExposureReceipts, resolveOriginSanitizations, scopesOf } from "./memory.ts";
import {
  allowedScopesFor,
  applyContiguousWatermark,
  type BackfillAdmissionOutcome,
  type BackfillBatchEvidence,
  type BackfillCandidate,
  type BackfillConfirmationReason,
  BackfillCursorDoc,
  type BackfillMode,
  BackfillShadowDoc,
  type BackfillShadowRecord,
  type BackfillTriggerReason,
  type BackfillTurnEvidence,
  type BackfillTurnOutcome,
  backfillSourceKey,
  buildTurnEvidence,
  classifyBackfillConfirmation,
  DEFAULT_BACKFILL_BURST_TURNS,
  DEFAULT_BACKFILL_IDLE_MS,
  DEFAULT_BACKFILL_MAX_BATCH_TURNS,
  DEFAULT_BACKFILL_MAX_RETRIES,
  DEFAULT_BACKFILL_RETRY_BASE_MS,
  evaluateBackfillBatch,
  type ExistingMemoryBrief,
  fetchAuthorizedMemoriesForBackfill,
  type InvalidSourceReason,
  loadConversationAuthoritativeState,
  type PersistedBackfillShadow,
  readMemorySourceEvidence,
  reconcileCompletedBackfillTurns,
  registerCommittedBackfillTurn,
  splitHomogeneousChunks,
  stampedBackfillMode,
  validateBackfillBatchCandidates,
  verifyBackfillSourceAgainstState,
} from "./memory-backfill.ts";

const log = logger("maintainer");

export const MAINTAINER = "agent-memory-maintainer";
/** Events read in one run; how long a run may take; how often it looks when nothing woke it. */
const BATCH = 20;
const RUN_WALL_MS = 10 * 60_000;
const IDLE_MS = 5 * 60_000;
/** Runs an event may go through undecided before it is set aside as decided to leave as it is. */
const ATTEMPTS = 3;

const INSTRUCTIONS = `You keep the organization's memory read by the right agents. You never change what an entry says, except to merge entries that say the same thing, and you never talk to the user.

For each event:
- An entry saved for one agent, a group or a project: look at the entries the brief lists as possibly saying the same thing. When agents in different places hold the same point, merge them into one entry for the smallest group that covers them all, keeping every source. When folding narrower duplicate(s) into an existing broader entry, omit text (or preserve the broader entry's exact text)—folding keeps the broader entry's wording, kind, and applies and only merges sources and retires duplicates; never use merge to rewrite a broader entry's meaning. When two entries disagree where their readers overlap, mark the conflict. Otherwise leave it where it was saved.
- A group's entries fallen back because its agent left: keep them at the wider place when its new readers need them, narrow them when only some do, retire them when they only concerned the agent that left.
- An entry that did not reach an agent that needed it: widen it to the smallest group covering its readers and that agent, and no further.

Widen only as far as the evidence reaches: two agents of a group for that group; agents of two top-level groups, or two projects, for all research. Most entries stay where they were saved; leaving one is a decision too.

Decide directly from the brief when entries clearly concern unrelated topics or agree. Whenever a narrower-scope entry (such as a project, group, or agent rule) appears to override, supersede, or disagree with a broader rule (such as an organization default), do not rely on the saved summary wording alone—it can paraphrase away a broader contradiction. Call memory_source(entry) to verify the user's original words and eliciting question so you can distinguish an explicit local exception from a genuine contradiction with the broader rule. Also call memory_source(entry) when equivalence or scope intent is otherwise ambiguous.`;

export const MAINTAINER_DEFINITION: AgentDefinition = {
  name: "Memory Maintainer",
  role: {
    owns: ["Deciding which agents read each memory entry, from evidence", "Merging the same point held in several places", "Marking entries that disagree"],
    notOwns: ["What an entry says", "The user's preferences, which only the user changes", "Doing research"],
  },
  instructions: INSTRUCTIONS,
  capabilities: [],
  card: { summary: "Keeps what the organization remembers read by the agents that need it: widens, merges, narrows or retires memory entries on evidence, and you can take back any change.", tags: ["memory"] },
  samples: ["Two readers saved the same membership caveat: merge it for their group.", "A lead left the structure: review what its group knew."],
};

/** Install the Memory Maintainer, and keep the platform's own versions of it current (agents/builtin.ts). */
export const ensureMaintainer = (engine: EngineClient): Promise<void> => ensureBuiltin(engine, MAINTAINER, MAINTAINER_DEFINITION);

/** The platform's part of every run, never learned. */
const RULES = `Decide every event in the brief. Call memory_source(entry) whenever a narrower entry appears to override, supersede, or disagree with a broader entry (never rely on the saved summary wording alone to assume an intentional local exception), or when scope, conflict, or equivalence is ambiguous; skip memory_source when entries clearly concern unrelated rules. Change readers with memory_rescope, merge with memory_merge, mark a disagreement with memory_conflict and retire with memory_retire; give the evidence as the ids of entries and events (event-<n>) the brief or memory_entries shows, never as prose. If an operation is refused, the evidence does not reach that far: decide again within it. Then call memory_done for the events with what you decided in one sentence each, including those you left as they are. Write in English.`;

// A run's record: the Playbook it was started with, the events it was given, and the observed entry versions for CAS.
const MaintainerDoc = defineDoc<{ playbook?: string; events?: number[]; versions?: Record<string, string> }>({ kind: "raqs.maintainer", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({}) });

/** Tokenize `memory_entries(about=...)` supporting CJK runs (2-grams + full runs) and 2-3 char quant terms like ST/bps/IC/PE/T+1 (C4-TDD-MEM-06). */
export function tokenizeAboutQuery(about: string): string[] {
  const lower = about.toLowerCase().trim();
  if (!lower) return [];
  const tokens = new Set<string>();
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9_+.-]*/g)) {
    const tok = match[0];
    if (tok.length >= 2) tokens.add(tok);
  }
  for (const match of lower.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const run = match[0];
    if (run.length >= 2) {
      tokens.add(run);
      for (let i = 0; i + 2 <= run.length; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    } else if (run.length === 1) {
      tokens.add(run);
    }
  }
  return [...tokens];
}

/** Readers in words, with the id an operation names them by. */
export function readersOf(scope: string, owner: string, names: ReadonlyMap<string, string>): string {
  const name = names.get(owner) ?? owner;
  return scope === "organization" ? "all research" : scope === "subtree" ? `the group of ${name} (${owner})` : scope === "project" ? `the project ${name} (${owner})` : `${name}'s own work (${owner})`;
}

const readersSchema = Type.Object({
  scope: Type.Union([Type.Literal("agent"), Type.Literal("group"), Type.Literal("project"), Type.Literal("all")], { description: "agent: one agent's own work; group: an agent and every agent under it; project: one project; all: all research" }),
  id: Type.Optional(Type.String({ description: "The agent or project id; none for all research" })),
});
const engineScope = (readers: { scope: string; id?: string }): [string, string] => (readers.scope === "all" ? ["organization", ""] : [readers.scope === "group" ? "subtree" : readers.scope, readers.id ?? ""]);
const evidence = Type.Array(Type.String(), { maxItems: 20, description: "Ids of entries and events (event-<n>) that show the point is held or needed there" });
const said = (value: unknown): ToolExecutionResult => ({ output: [{ type: "text", text: JSON.stringify(value) }] });

export type MaintainerDependencies = {
  engine: EngineClient;
  harness: () => Harness | undefined;
  /** The Maintainer in force: its Playbook's text, and the model the user chose for it, if any. */
  agent(): Promise<{ text: string; model?: ModelChoice } | undefined>;
  /** The model for a run when the user chose none for it. */
  model(): ModelChoice;
  /** What each run's conversation selects beside the Maintainer's own extension. */
  guard: Extension;
  /** The switch memory_maintainer as this process opened with it (§61.7): shadow runs decide as on, every change is
   * checked by the engine and not written, events stay waiting, and what it would have done is recorded. */
  mode?(): string;
  shadow?(record: { conversation: string; would: unknown; inputs: unknown }): void;
  /** Batched background backfill discovery and admission for missed lasting requirements on completed formal user turns (§3.5). */
  backfill?: {
    mode(root?: string): string;
    memoryRecallEnabled?(root?: string): boolean;
    models(batchKey: string): Models;
    model(): ModelChoice;
    shadow(record: { root: string; conversation: string; would: BackfillShadowRecord; inputs: unknown }): boolean | void;
    processedKeys?(): Iterable<string>;
    exportedShadowIds?(): Iterable<string>;
    scanSubmissions?: (conversationId: ConversationId, context: Context) => Promise<readonly SubmissionRecord[]>;
    idleMs?: number;
    burstTurns?: number;
    maxBatchTurns?: number;
    retryBaseMs?: number;
    maxRetries?: number;
    reconcileFence?: (conversation: string) => Promise<void>;
  };
};

export type BackfillTimingOptions = {
  idleMs?: number;
  burstTurns?: number;
  maxBatchTurns?: number;
  retryBaseMs?: number;
  maxRetries?: number;
};

export class MemoryMaintainer {
  readonly run: Extension;
  private readonly deps: MaintainerDependencies;
  private readonly attempts = new Map<number, number>();
  /** Events a shadow run already decided in this process: they stay waiting, and are not run again. */
  private readonly shadowed = new Set<number>();
  /** Source keys (`conversation:entryId:root`) already durably recorded for backfill shadow (defense-in-depth idempotency). */
  private readonly processedBackfill = new Set<string>();
  /** Active per-conversation idle/retry timers for batched backfill. */
  private readonly backfillTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Monotonic per-conversation schedule generation to prevent stale async `scheduleConversationBackfill` TOCTOU races. */
  private readonly backfillScheduleGen = new Map<string, number>();
  /** Serialized in-flight backfill drain promise per conversation. */
  private readonly backfillInFlight = new Map<string, Promise<void>>();
  /** Conversations that received new turn notifications while a drain was already in flight. */
  private readonly backfillRecheck = new Map<string, ConversationId>();
  /** Consecutive transient failure count per conversation (resets on success). */
  private readonly backfillFailures = new Map<string, number>();
  private readonly backfillControllers = new Set<AbortController>();
  /** Per-conversation abort controllers for active backfill engine writes; aborted synchronously upon Plan-mode entry. */
  private readonly inFlightBackfillWrites = new Map<string, Set<AbortController>>();
  /** Last observed conversation decision mode per conversation (read-only mirror; `Conversations` owns Engine fence writes). */
  private readonly knownConversationModes = new Map<string, DecisionMode>();
  private readonly backfillRegistrations = new Set<Promise<void>>();
  private readonly backfillBackground = new Set<Promise<void>>();
  private backfillUnsubscribe: (() => void) | undefined;
  private backfillIdleMs: number;
  private backfillBurstTurns: number;
  private backfillMaxBatchTurns: number;
  private backfillRetryBaseMs: number;
  private backfillMaxRetries: number;
  private running = false;
  private stopped = false;
  private loopDone: Promise<void> | undefined;
  private runDone: Promise<boolean> | undefined;
  private wake: (() => void) | undefined;

  constructor(deps: MaintainerDependencies) {
    this.deps = deps;
    this.backfillIdleMs = deps.backfill?.idleMs ?? DEFAULT_BACKFILL_IDLE_MS;
    this.backfillBurstTurns = deps.backfill?.burstTurns ?? DEFAULT_BACKFILL_BURST_TURNS;
    this.backfillMaxBatchTurns = deps.backfill?.maxBatchTurns ?? DEFAULT_BACKFILL_MAX_BATCH_TURNS;
    this.backfillRetryBaseMs = deps.backfill?.retryBaseMs ?? DEFAULT_BACKFILL_RETRY_BASE_MS;
    this.backfillMaxRetries = deps.backfill?.maxRetries ?? DEFAULT_BACKFILL_MAX_RETRIES;
    for (const key of deps.backfill?.processedKeys?.() ?? []) this.processedBackfill.add(key);
    const { engine } = deps;
    const shadow = () => deps.mode?.() === "shadow";
    // A change in shadow: the engine runs every check, refusals included, and writes nothing; the record keeps it.
    const changed = async (conversation: string, op: string, args: unknown, result: Promise<MemoryChangeResult>) => {
      const value = await result;
      if (value.dry_run) deps.shadow?.({ conversation, would: { op, args, entries: value.entries, kind: value.kind }, inputs: args });
      return said(value.dry_run ? { ...value, note: "Shadow run: checked and not written." } : value);
    };
    const names = async () => new Map((await engine.organization()).nodes.map((node) => [node.id, node.name] as const));
    this.run = defineExtension({
      name: "maintainer-run",
      sections: [section("role", async (input, context) => `${(await input.read.snapshot(MaintainerDoc, input.conversationId, context))?.playbook ?? INSTRUCTIONS}\n\n${RULES}`, { tag: false })],
      tools: [
        defineTool({
          name: "memory_entries",
          description: "Read saved memory entries with their validity, declared confidence and readers, newest first; give words to read those about them.",
          parameters: Type.Object({ about: Type.Optional(Type.String({ maxLength: 300 })) }),
          execute: async (args, api, context) => {
            const [{ entries }, named] = await Promise.all([engine.memoryEntries(), names()]);
            const words = tokenizeAboutQuery(args.about ?? "");
            const chosen = words.length ? entries.filter((entry) => words.some((word) => `${entry.text} ${entry.applies}`.toLowerCase().includes(word))) : entries;
            const visible = chosen.slice(0, 40);
            const harness = deps.harness();
            if (harness && visible.length) {
              await harness.commit(async (tx) => {
                const mdoc = await tx.doc(MaintainerDoc, api.conversationId);
                mdoc.versions ??= {};
                for (const entry of visible) mdoc.versions[entry.id] = entry.version;
              }, context).catch(() => undefined);
            }
            return said(visible.map((entry) => ({ id: entry.id, readers: readersOf(entry.reader.scope, entry.reader.owner, named), kind: entry.kind, text: entry.text, validity: entry.validity, valid_from: entry.valid_from, valid_until: entry.valid_until, confidence: entry.confidence, confidence_basis: entry.confidence_basis, ...(entry.conflict ? { conflict: entry.conflict } : {}) })));
          },
        }),
        defineTool({
          name: "memory_uses",
          description: "Where an entry was shown and read: by which agent, in how many requests, and when last.",
          parameters: Type.Object({ entry: Type.String() }),
          execute: async (args) => said((await engine.memoryUses(args.entry)).uses),
        }),
        defineTool({
          name: "memory_source",
          description:
            "On-demand read-only provenance check for one active memory_entry id: returns ONLY the originating user message(s), supporting turns, quote, and minimal eliciting question bound to that entry (never arbitrary conversations, UserCard, or tool outputs). Call ONLY when the brief alone is ambiguous about conflict, cross-scope override, equivalence, or rescoping.",
          parameters: Type.Object({ entry: Type.String({ description: "Active memory entry id (memory-...)" }) }),
          execute: async (args, api, context) => {
            if (args.entry.startsWith("u-")) {
              throw new Error("memory_source reads only memory entries, never UserCard items");
            }
            const { entries } = await engine.memoryEntries();
            const found = entries.find((item) => item.id === args.entry);
            if (!found) throw new Error(`${args.entry} is not a current memory entry`);
            const host = deps.harness();
            if (!host) throw new Error("Conversation history is unavailable");
            await host.commit(async (tx) => {
              const mdoc = await tx.doc(MaintainerDoc, api.conversationId);
              mdoc.versions ??= {};
              mdoc.versions[found.id] = found.version;
            }, context).catch(() => undefined);
            return said(await readMemorySourceEvidence(host, found, context, engine));
          },
        }),
        defineTool({
          name: "memory_rescope",
          description: "Widen an entry to a group or all research on the evidence, or narrow it to fewer readers.",
          parameters: Type.Object({ entry: Type.String(), readers: readersSchema, reason: Type.String({ minLength: 1, maxLength: 600 }), evidence }),
          execute: async (args, api) => {
            const [scope, owner] = engineScope(args.readers);
            return changed(conversationKey(api.conversationId), "rescope", args, engine.memoryRescope(args.entry, scope, owner, args.reason, args.evidence, shadow()));
          },
        }),
        defineTool({
          name: "memory_merge",
          description: "Merge entries that say the same thing into one, for readers covering all of theirs; every source is kept and the others retire into it. Whenever any input already covers the target scope (folding narrower duplicate(s) OR deduplicating within the same scope, including organization entries), omit text (or match one covering entry's exact text): the engine preserves that covering entry's wording, kind, and applies—never rewrite into novel wording.",
          parameters: Type.Object({ entries: Type.Array(Type.String(), { minItems: 2, maxItems: 10 }), readers: readersSchema, text: Type.Optional(Type.String({ minLength: 3, maxLength: 500, description: "What the merged entry says when widening new scope; omit (or match one covering entry's exact wording) when any input already covers target scope" })), reason: Type.String({ minLength: 1, maxLength: 600 }) }),
          execute: async (args, api, context) => {
            const [scope, owner] = engineScope(args.readers);
            const doc = await api.snapshot(MaintainerDoc, api.conversationId, context);
            const uniqueIds = [...new Set(args.entries)];
            const expectedVersions: Record<string, string> = {};
            const missing: string[] = [];
            for (const id of uniqueIds) {
              const ver = doc?.versions?.[id];
              if (ver) expectedVersions[id] = ver;
              else missing.push(id);
            }
            if (!shadow() && missing.length) {
              throw new Error(`Cannot merge without observed versions for ${missing.join(", ")}; read them with memory_entries first.`);
            }
            const call = engine.memoryMerge(args.entries, scope, owner, args.text, args.reason, shadow(), expectedVersions);
            const result = await changed(conversationKey(api.conversationId), "merge", args, call);
            if (!shadow()) {
              const parsed = await call.catch(() => undefined);
              if (parsed?.entries?.length) {
                const harness = deps.harness();
                if (harness) {
                  await harness.commit(async (tx) => {
                    const mdoc = await tx.doc(MaintainerDoc, api.conversationId);
                    mdoc.versions ??= {};
                    for (const item of parsed.entries) {
                      if (item.after) mdoc.versions[item.id] = item.after;
                      else delete mdoc.versions[item.id];
                    }
                  }, context).catch(() => undefined);
                }
              }
            }
            return result;
          },
        }),
        defineTool({
          name: "memory_conflict",
          description: "Mark two entries that disagree where their readers overlap; each then says so where it is read.",
          parameters: Type.Object({ first: Type.String(), second: Type.String(), note: Type.String({ minLength: 1, maxLength: 300, description: "Where they disagree" }) }),
          execute: async (args, api) => changed(conversationKey(api.conversationId), "conflict", args, engine.memoryConflict(args.first, args.second, args.note, shadow())),
        }),
        defineTool({
          name: "memory_retire",
          description: "Retire an entry that only concerned an agent that left, or that the evidence shows is wrong or unused.",
          parameters: Type.Object({ entry: Type.String(), reason: Type.String({ minLength: 1, maxLength: 600 }), evidence }),
          execute: async (args, api) => changed(conversationKey(api.conversationId), "retire", args, engine.memoryRetire(args.entry, args.reason, args.evidence, shadow())),
        }),
        defineTool({
          name: "memory_done",
          description: "Record what was decided for events of the brief, including those left as they are.",
          parameters: Type.Object({ events: Type.Array(Type.String({ pattern: "^event-[0-9]+$" }), { minItems: 1, maxItems: BATCH }), outcome: Type.String({ minLength: 1, maxLength: 600 }) }),
          execute: async (args, api, context) => {
            const given = new Set((await api.snapshot(MaintainerDoc, api.conversationId, context))?.events ?? []);
            const ids = args.events.map((event) => Number(event.slice("event-".length)));
            const foreign = ids.filter((id) => !given.has(id));
            if (foreign.length) throw new Error(`Only this run's events can be recorded; not ${foreign.map((id) => `event-${id}`).join(", ")}`);
            if (shadow()) {
              deps.shadow?.({ conversation: conversationKey(api.conversationId), would: { op: "done", events: ids, outcome: args.outcome }, inputs: ids });
              return said({ events: ids, note: "Shadow run: the decision is recorded; the events stay waiting." });
            }
            return said(await engine.memoryHandled(ids, args.outcome));
          },
        }),
      ],
    });
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Memory may have changed: look now instead of at the next idle round. */
  nudge(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.backfillUnsubscribe?.();
    this.backfillUnsubscribe = undefined;
    this.wake?.();
    for (const timer of this.backfillTimers.values()) clearTimeout(timer);
    this.backfillTimers.clear();
    this.backfillScheduleGen.clear();
    this.backfillRecheck.clear();
    for (const controller of this.backfillControllers) controller.abort();
    for (const controllers of this.inFlightBackfillWrites.values()) {
      for (const controller of controllers) controller.abort();
    }
    this.inFlightBackfillWrites.clear();
    await Promise.allSettled([this.loopDone, this.runDone, ...this.backfillRegistrations, ...this.backfillBackground, ...this.backfillInFlight.values()]);
  }

  private trackBackfillTask(task: Promise<void>): void {
    const tracked = task.finally(() => {
      this.backfillBackground.delete(tracked);
    });
    this.backfillBackground.add(tracked);
  }

  /** Synchronously abort any in-flight backfill engine writes for `convKey` (invoked on Plan-mode entry or source invalidation). */
  abortInFlightBackfill(convKey: string, reason: "plan_mode" | "source_invalidated" = "plan_mode"): void {
    const controllers = this.inFlightBackfillWrites.get(convKey);
    if (!controllers) return;
    this.inFlightBackfillWrites.delete(convKey);
    for (const controller of controllers) {
      controller.abort(reason);
    }
  }

  /**
   * Observe Harness-committed formal turn completions (`submission.status === "done"`) and conversation Plan-mode
   * transitions (`ConversationsDoc`) instead of pre-commit `onYield`/`afterTools` hooks. Performs zero DB or context
   * reads on user turns when `memory_backfill === "off"`. Never writes conversation modes to Engine (`Conversations`
   * holds exclusive write ownership of the Engine fence).
   */
  attachBackfillObserver(harness: Harness): void {
    if (this.backfillUnsubscribe || this.stopped) return;
    this.trackBackfillTask(
      harness
        .snapshot(ConversationsDoc, BG)
        .then((conversations) => {
          if (this.stopped || !conversations) return;
          for (const [convKey, entry] of Object.entries(conversations.items ?? {})) {
            this.knownConversationModes.set(convKey, decisionMode(entry?.decisions));
          }
        })
        .catch(() => undefined),
    );

    this.backfillUnsubscribe = harness.subscribeCommits((publication) => {
      if (this.stopped) return;
      let settled: { conversationId: ConversationId; entryId: import("@earendil-works/pi-durable").EntryId }[] | undefined;
      for (const change of publication.changes) {
        if (change.type === "document" && change.record.kind === ConversationsDoc.definition.kind && change.value) {
          const items = (change.value as { items?: Record<string, { decisions?: string }> }).items ?? {};
          for (const [convKey, entry] of Object.entries(items)) {
            const nextMode = decisionMode(entry?.decisions);
            const prevMode = this.knownConversationModes.get(convKey);
            if (nextMode !== prevMode) {
              this.knownConversationModes.set(convKey, nextMode);
              if (nextMode === "plan") {
                this.abortInFlightBackfill(convKey);
              }
            }
          }
          continue;
        }
        if (
          change.type === "submission" &&
          change.value.type === "input" &&
          change.value.status === "done" &&
          change.value.entry !== undefined
        ) {
          settled ??= [];
          settled.push({ conversationId: change.value.conversationId, entryId: change.value.entry });
        }
      }
      if (!settled || !this.isBackfillActive()) return;
      for (const item of settled) {
        const job = registerCommittedBackfillTurn(
          harness,
          item.conversationId,
          item.entryId,
          {
            enabled: (root?: string) => this.isBackfillActive(root),
            notify: (convId, convKey) => this.notifyBackfill(convId, convKey),
          },
          BG,
        )
          .then(() => undefined)
          .catch((error: unknown) => {
            if (!this.stopped) {
              log.warn("memory backfill committed-turn registration failed", {
                conversation: conversationKey(item.conversationId),
                entry: Number(item.entryId),
                ...errorFields(error),
              });
            }
          })
          .finally(() => {
            this.backfillRegistrations.delete(job);
          });
        this.backfillRegistrations.add(job);
      }
    });
  }

  /** Wait for any in-flight post-commit backfill registrations triggered by `subscribeCommits`. */
  async settleBackfillRegistrations(): Promise<void> {
    while (this.backfillRegistrations.size > 0) {
      await Promise.allSettled([...this.backfillRegistrations]);
    }
  }

  /** Read authoritative durable shadow backfill records committed in `BackfillShadowDoc` (in `agent.sqlite`). */
  async shadowRecords(targetConvKey?: string): Promise<PersistedBackfillShadow[]> {
    const harness = this.deps.harness();
    if (!harness) return [];
    const keys: string[] = [];
    if (targetConvKey) {
      keys.push(targetConvKey);
    } else {
      const conversations = await harness.snapshot(ConversationsDoc, BG);
      keys.push(...Object.keys(conversations?.items ?? {}));
    }
    const all: PersistedBackfillShadow[] = [];
    for (const convKey of keys) {
      const convId = conversationId(convKey);
      if (convId === undefined) continue;
      const doc = await harness.snapshot(BackfillShadowDoc, convId, BG);
      if (doc?.records.length) all.push(...doc.records);
    }
    return all.sort((a, b) => a.at - b.at);
  }

  private bumpBackfillGen(convKey: string): number {
    const next = (this.backfillScheduleGen.get(convKey) ?? 0) + 1;
    this.backfillScheduleGen.set(convKey, next);
    return next;
  }

  private clearBackfillTimer(convKey: string): void {
    const timer = this.backfillTimers.get(convKey);
    if (timer) {
      clearTimeout(timer);
      this.backfillTimers.delete(convKey);
    }
  }

  /** Override batched backfill debounce/threshold timings (primarily for deterministic tests and evaluations). */
  configureBackfillTiming(opts: BackfillTimingOptions): void {
    if (opts.idleMs !== undefined) this.backfillIdleMs = Math.max(10, opts.idleMs);
    if (opts.burstTurns !== undefined) this.backfillBurstTurns = Math.max(1, opts.burstTurns);
    if (opts.maxBatchTurns !== undefined) this.backfillMaxBatchTurns = Math.max(1, opts.maxBatchTurns);
    if (opts.retryBaseMs !== undefined) this.backfillRetryBaseMs = Math.max(10, opts.retryBaseMs);
    if (opts.maxRetries !== undefined) this.backfillMaxRetries = Math.max(0, opts.maxRetries);
  }

  private backfillMode(root?: string): BackfillMode {
    const raw = this.deps.backfill?.mode(root);
    return raw === "on" || raw === "shadow" ? raw : "off";
  }

  private isBackfillActive(root?: string): boolean {
    return this.backfillMode(root) !== "off";
  }

  /** Notify Maintainer that a formal user turn was registered in `BackfillCursorDoc` for `convKey`. */
  notifyBackfill(convId: ConversationId, convKey: string): void {
    if (this.stopped) return;
    if (!this.isBackfillActive()) return;
    if (this.backfillInFlight.has(convKey)) {
      this.backfillRecheck.set(convKey, convId);
      return;
    }
    const gen = this.bumpBackfillGen(convKey);
    this.trackBackfillTask(
      this.scheduleConversationBackfill(convId, convKey, gen).catch((error: unknown) => {
        if (!this.stopped) log.warn("memory backfill schedule failed", { conversation: convKey, ...errorFields(error) });
      }),
    );
  }

  /** Scan formal completion records (`scanSubmissions`), persisted `BackfillCursorDoc` queues, and unexported `BackfillShadowDoc` records on startup. */
  recoverPendingBackfill(): void {
    if (this.stopped) return;
    const harness = this.deps.harness();
    if (!this.isBackfillActive() || !harness) return;
    this.trackBackfillTask(
      (async () => {
        const conversations = await harness.snapshot(ConversationsDoc, BG);
        for (const [convKey, entry] of Object.entries(conversations?.items ?? {})) {
          if (this.stopped) return;
          const mode = decisionMode(entry?.decisions);
          this.knownConversationModes.set(convKey, mode);
          const convId = conversationId(convKey);
          if (convId === undefined) continue;
          // Reconcile formal completion records in `agent.sqlite` (recovers crash-between-commit-and-registration
          // AND preserves exact turn-time Plan/Auto/binding/switch state without capturing Plan drafts).
          const scan = await reconcileCompletedBackfillTurns(
            harness,
            convId,
            convKey,
            {
              scanSubmissions: this.deps.backfill?.scanSubmissions,
            },
            BG,
          );
          if (this.stopped) return;
          if (!scan.ok) {
            // Startup submission scan failed: preserve watermark AND schedule bounded backoff recovery even when pending is empty!
            log.warn("memory backfill startup scan failed; scheduling automatic backoff recovery", { conversation: convKey });
            this.scheduleBackfillRetry(convId, convKey, "recovery");
            continue;
          }
          const shadowDoc = await harness.snapshot(BackfillShadowDoc, convId, BG);
          if (this.stopped) return;
          if (shadowDoc?.records.length) {
            for (const rec of shadowDoc.records) {
              for (const turn of rec.record.turns) this.processedBackfill.add(turn.source_key);
            }
            if (shadowDoc.records.some((rec) => !rec.exported)) {
              await this.projectShadowRecords(harness, convId, convKey);
              if (this.stopped) return;
            }
          }
          const cursor = await harness.snapshot(BackfillCursorDoc, convId, BG);
          if (this.stopped) return;
          const settledSet = new Set<number>(cursor?.settledEntryIds ?? []);
          if (cursor?.pending.some((item) => item.entryId > cursor.watermarkEntryId && !settledSet.has(item.entryId))) {
            this.notifyBackfill(convId, convKey);
          }
        }
      })().catch((error: unknown) => {
        if (!this.stopped) log.warn("memory backfill startup recovery failed", errorFields(error));
      }),
    );
  }

  /** Deterministically drain pending batched backfill evaluations (reconciles formal completion records, cancels idle waits, replays unexported shadow logs). */
  async flushBackfill(targetConvKey?: string): Promise<void> {
    if (this.stopped) return;
    await this.settleBackfillRegistrations();
    const harness = this.deps.harness();
    if (!harness || !this.isBackfillActive()) return;

    const candidateKeys = new Set<string>();
    if (targetConvKey) {
      candidateKeys.add(targetConvKey);
    } else {
      for (const key of this.backfillTimers.keys()) candidateKeys.add(key);
      for (const key of this.backfillInFlight.keys()) candidateKeys.add(key);
      const conversations = await harness.snapshot(ConversationsDoc, BG);
      for (const convKey of Object.keys(conversations?.items ?? {})) {
        candidateKeys.add(convKey);
      }
    }

    const keys = new Set<string>();
    for (const convKey of candidateKeys) {
      const convId = conversationId(convKey);
      if (convId === undefined) continue;
      if (this.deps.backfill?.scanSubmissions) {
        await reconcileCompletedBackfillTurns(
          harness,
          convId,
          convKey,
          {
            scanSubmissions: this.deps.backfill.scanSubmissions,
          },
          BG,
        );
      }
      if (targetConvKey) {
        keys.add(convKey);
        continue;
      }
      const [cursor, shadowDoc] = await Promise.all([
        harness.snapshot(BackfillCursorDoc, convId, BG),
        harness.snapshot(BackfillShadowDoc, convId, BG),
      ]);
      const settledSet = new Set<number>(cursor?.settledEntryIds ?? []);
      if (
        cursor?.pending.some((item) => item.entryId > cursor.watermarkEntryId && !settledSet.has(item.entryId)) ||
        shadowDoc?.records.some((item) => !item.exported)
      ) {
        keys.add(convKey);
      }
    }

    for (const convKey of keys) {
      this.bumpBackfillGen(convKey);
      this.clearBackfillTimer(convKey);
      const existing = this.backfillInFlight.get(convKey);
      if (existing) await existing;
      const convId = conversationId(convKey);
      if (convId === undefined) continue;
      // Replay any previously committed shadow evaluations whose `shadows.jsonl` projection failed earlier (0 LLM calls).
      await this.projectShadowRecords(harness, convId, convKey);
      const cursor = await harness.snapshot(BackfillCursorDoc, convId, BG);
      const settledSet = new Set<number>(cursor?.settledEntryIds ?? []);
      if (!cursor?.pending.some((item) => item.entryId > cursor.watermarkEntryId && !settledSet.has(item.entryId))) continue;
      await this.launchConversationDrain(convId, convKey, "flush");
    }
  }

  private async scheduleConversationBackfill(convId: ConversationId, convKey: string, expectedGen: number): Promise<void> {
    if (this.stopped || this.backfillInFlight.has(convKey) || this.backfillScheduleGen.get(convKey) !== expectedGen) return;
    const harness = this.deps.harness();
    if (!harness || !this.isBackfillActive()) return;

    const cursor = await harness.snapshot(BackfillCursorDoc, convId, BG);
    // Re-check after async snapshot so a stale schedule call can never arm a timer over a newer notify, flush, or active drain.
    if (this.stopped || this.backfillInFlight.has(convKey) || this.backfillScheduleGen.get(convKey) !== expectedGen) return;

    const pending = (cursor?.pending ?? []).filter((item) => item.entryId > (cursor?.watermarkEntryId ?? 0));
    if (pending.length === 0) {
      this.clearBackfillTimer(convKey);
      return;
    }

    if (pending.length >= this.backfillBurstTurns) {
      this.clearBackfillTimer(convKey);
      void this.launchConversationDrain(convId, convKey, "burst");
      return;
    }

    // Reset per-conversation idle debounce timer (coalesces consecutive turns into one batch).
    this.clearBackfillTimer(convKey);
    const timer = setTimeout(() => {
      this.backfillTimers.delete(convKey);
      if (this.backfillScheduleGen.get(convKey) !== expectedGen) return;
      void this.launchConversationDrain(convId, convKey, "idle");
    }, this.backfillIdleMs);
    timer.unref?.();
    this.backfillTimers.set(convKey, timer);
  }

  private launchConversationDrain(convId: ConversationId, convKey: string, trigger: BackfillTriggerReason): Promise<void> {
    const existing = this.backfillInFlight.get(convKey);
    if (existing) {
      this.backfillRecheck.set(convKey, convId);
      return existing;
    }
    this.bumpBackfillGen(convKey);
    this.clearBackfillTimer(convKey);
    const controller = new AbortController();
    this.backfillControllers.add(controller);
    const job = Promise.resolve()
      .then(() => this.drainConversationBackfill(convId, convKey, trigger, controller.signal))
      .catch((error: unknown) => {
        if (!this.stopped && !controller.signal.aborted) {
          log.warn("memory backfill batch drain failed", { conversation: convKey, trigger, ...errorFields(error) });
        }
      })
      .finally(() => {
        this.backfillControllers.delete(controller);
        this.backfillInFlight.delete(convKey);
        const recheckId = this.backfillRecheck.get(convKey);
        this.backfillRecheck.delete(convKey);
        if (recheckId !== undefined && !this.stopped && !this.backfillTimers.has(convKey)) {
          const gen = this.bumpBackfillGen(convKey);
          void this.scheduleConversationBackfill(recheckId, convKey, gen);
        }
      });
    this.backfillInFlight.set(convKey, job);
    return job;
  }

  private async drainConversationBackfill(
    convId: ConversationId,
    convKey: string,
    trigger: BackfillTriggerReason,
    signal: AbortSignal,
  ): Promise<void> {
    const backfill = this.deps.backfill;
    const harness = this.deps.harness();
    if (this.stopped || signal.aborted || !backfill || !harness) return;

    if (backfill.scanSubmissions) {
      const scan = await reconcileCompletedBackfillTurns(
        harness,
        convId,
        convKey,
        {
          scanSubmissions: backfill.scanSubmissions,
        },
        BG,
      );
      if (this.stopped || signal.aborted) return;
      if (!scan.ok) {
        log.warn("memory backfill submission scan failed during drain; preserving watermark and scheduling retry", {
          conversation: convKey,
          trigger,
        });
        this.scheduleBackfillRetry(convId, convKey, trigger);
        return;
      }
    }

    const initialCursor = await harness.snapshot(BackfillCursorDoc, convId, BG);
    const initialSettled = new Set<number>(initialCursor?.settledEntryIds ?? []);
    const initialPending = (initialCursor?.pending ?? [])
      .filter((item) => item.entryId > (initialCursor?.watermarkEntryId ?? 0) && !initialSettled.has(item.entryId))
      .sort((a, b) => a.entryId - b.entryId);
    if (initialPending.length === 0) return;

    // Non-flush drains process only turns already queued when the trigger fired; turns arriving mid-flight wait for their own idle/burst window.
    const drainCeiling = trigger === "flush" ? Number.MAX_SAFE_INTEGER : initialPending.at(-1)!.entryId;

    while (!this.stopped && !signal.aborted) {
      const cursor = await harness.snapshot(BackfillCursorDoc, convId, BG);
      const watermarkBefore = cursor?.watermarkEntryId ?? 0;
      const settledSet = new Set<number>(cursor?.settledEntryIds ?? []);
      const eligible = (cursor?.pending ?? [])
        .filter((item) => item.entryId > watermarkBefore && item.entryId <= drainCeiling && !settledSet.has(item.entryId))
        .sort((a, b) => a.entryId - b.entryId);
      if (eligible.length === 0) break;

      const requestedMode = this.backfillMode();
      if (requestedMode === "off") break;
      const preState = await loadConversationAuthoritativeState(harness, convId, convKey, BG);
      if (this.stopped || signal.aborted) return;
      if (preState.inPlanMode) break;
      const entries = new Map(preState.entries.filter(entry => entry.kind === "raqs.user").map(entry => [Number(entry.id), entry]));
      const modeOf = (turn: typeof eligible[number]) => stampedBackfillMode(entries.get(turn.entryId));
      const chunk = splitHomogeneousChunks(eligible.slice(0, this.backfillMaxBatchTurns), modeOf)[0]!;
      const chunkEntryIds = chunk.map((item) => item.entryId);
      const originalMode = modeOf(chunk[0]!);
      if (originalMode === "off") {
        if (!await this.advanceBackfillWatermark(harness, convId, convKey, chunkEntryIds)) break;
        continue;
      }
      const activeMode = originalMode === "shadow" || requestedMode === "shadow" ? "shadow" : "on";
      const chunkMaxEntryId = chunk.at(-1)!.entryId;
      const chunkProject = chunk[0]!.project;
      const chunkNode = chunk[0]!.node;
      const chunkLastRoot = chunk.at(-1)!.root;
      const started = Date.now();
      const batchKey = `${convKey}:${chunk[0]!.entryId}-${chunkMaxEntryId}`;
      const convEntry = (await harness.snapshot(ConversationsDoc, BG))?.items[convKey];
      const engineConvKey = conversationEngineKey(convEntry, convKey);

      const recallEnabled = backfill.memoryRecallEnabled ? backfill.memoryRecallEnabled(chunkLastRoot) : true;
      await replayPendingExposureReceipts(this.deps.engine, harness, BG, convKey).catch(() => 0);
      const chunkExposure = await harness.snapshot(MemoryExposureDoc, convId, BG);
      const chunkBinding: Binding = {
        kind: "workspace",
        node: chunkNode,
        ...(chunkProject ? { project: chunkProject } : {}),
      };
      const [chunkSanitization, chunkOriginSan] = await Promise.all([
        fetchMemorySanitization(
          this.deps.engine,
          scopesOf(chunkBinding),
          recallEnabled,
          chunkExposure,
        ),
        resolveOriginSanitizations(
          this.deps.engine,
          chunkBinding,
          recallEnabled,
          chunkExposure,
        ),
      ]);
      const memoryGuard = {
        exposure: chunkExposure,
        sanitization: chunkSanitization,
        ...(chunkOriginSan.size ? { originSanitization: chunkOriginSan } : {}),
      };

      const evaluableTurns: BackfillTurnEvidence[] = [];
      const outcomesByEntryId = new Map<number, BackfillTurnOutcome>();

      for (const turn of chunk) {
        const sourceKey = backfillSourceKey(engineConvKey, turn.entryId, turn.root);
        const preCheck = verifyBackfillSourceAgainstState(preState, turn);
        if (!preCheck.valid) {
          outcomesByEntryId.set(turn.entryId, {
            entry_id: turn.entryId,
            root: turn.root,
            source_key: sourceKey,
            project: turn.project,
            node: turn.node,
            status: "skipped_invalid_source",
            invalid_reason: preCheck.reason,
          });
          continue;
        }
        const evidence = buildTurnEvidence(preCheck, engineConvKey, turn, { memoryGuard });
        if (evidence.pasteGuard.mode === "skipped_bulk_paste") {
          outcomesByEntryId.set(turn.entryId, {
            entry_id: turn.entryId,
            root: turn.root,
            source_key: sourceKey,
            project: turn.project,
            node: turn.node,
            status: "skipped_bulk_paste",
            user_chars: evidence.pasteGuard.originalChars,
            kept_chars: 0,
            paste_guard: "skipped_bulk_paste",
            had_preceding_question: Boolean(evidence.precedingQuestion),
            saved_in_turn_count: evidence.savedInTurn.length,
          });
          continue;
        }
        evaluableTurns.push(evidence);
      }

      // Fast-path: every turn in the chunk was invalid or a pure bulk paste -> 0 LLM tokens, commit durable shadow & advance watermark!
      if (evaluableTurns.length === 0) {
        const orderedOutcomes = chunk.map((t) => outcomesByEntryId.get(t.entryId)!);
        if (activeMode === "shadow") {
          const record: BackfillShadowRecord = {
            version: "memory-backfill-shadow-v2",
            mode: "batch",
            trigger,
            conversation: convKey,
            project: chunkProject,
            node: chunkNode,
            status: "skipped_all",
            watermark_before: watermarkBefore,
            watermark_after: chunkMaxEntryId,
            watermark_advanced: true,
            turns: orderedOutcomes,
            admissible_candidates: [],
            rejected_candidates: [],
            elapsed_ms: Date.now() - started,
          };
          const persisted: PersistedBackfillShadow = {
            id: `${batchKey}:skipped:${chunkMaxEntryId}`,
            at: Date.now(),
            root: chunkLastRoot,
            conversation: convKey,
            inputs: { batch: batchKey, turns: orderedOutcomes.length, evaluable: 0 },
            record,
            exported: false,
          };
          const committed = await this.commitShadowAndWatermark(harness, convId, convKey, chunkEntryIds, persisted);
          if (!committed) break;
          for (const outcome of orderedOutcomes) this.processedBackfill.add(outcome.source_key);
          await this.projectShadowRecords(harness, convId, convKey);
          this.backfillFailures.delete(convKey);
          continue;
        }
        const advanced = await this.advanceBackfillWatermark(harness, convId, convKey, chunkEntryIds);
        if (!advanced) break;
        this.backfillFailures.delete(convKey);
        continue;
      }

      // Fetch authorized existing memories scoped strictly to the chunk's locked `(project, node)` binding,
      // respecting `memory_recall` hard-penetration (empty list when recall is turned off).
      // Fail closed on snapshot read failure: preserve unknown state & retry instead of downgrading to empty `[]`!
      const existingSnap = await fetchAuthorizedMemoriesForBackfill(
        this.deps.engine,
        {
          project: chunkProject,
          node: chunkNode,
        },
        recallEnabled,
      );
      if (this.stopped || signal.aborted) return;
      if (!existingSnap.ok) {
        log.warn("deferring memory backfill batch because authorized memory snapshot failed", {
          conversation: convKey,
          batch: batchKey,
          error: existingSnap.error,
        });
        this.scheduleBackfillRetry(convId, convKey, trigger);
        return;
      }
      let liveExistingMemories = existingSnap.memories;
      let liveBucketVersions = existingSnap.bucketVersions;
      const existingMemories = existingSnap.memories;

      const batchEvidence: BackfillBatchEvidence = {
        conversation: engineConvKey,
        project: chunkProject,
        node: chunkNode,
        allowedScopes: allowedScopesFor(chunkProject, chunkNode),
        turns: evaluableTurns,
        existingMemories,
      };

      const evaluated = await evaluateBackfillBatch(
        backfill.models(batchKey),
        backfill.model(),
        batchEvidence,
        signal,
      );
      if (this.stopped || signal.aborted) return;

      // Evaluation failure: DO NOT advance watermark, preserve retry position!
      if (evaluated.parseError) {
        for (const turn of evaluableTurns) {
          outcomesByEntryId.set(turn.source.entry_id, {
            entry_id: turn.source.entry_id,
            root: turn.source.root,
            source_key: turn.source.source_key,
            project: turn.project,
            node: turn.node,
            status: "evaluated",
            user_chars: turn.pasteGuard.originalChars,
            kept_chars: turn.pasteGuard.keptChars,
            paste_guard: turn.pasteGuard.mode,
            had_preceding_question: Boolean(turn.precedingQuestion),
            saved_in_turn_count: turn.savedInTurn.length,
          });
        }
        const orderedOutcomes = chunk.map((t) => outcomesByEntryId.get(t.entryId)!);
        if (activeMode === "shadow") {
          const failRecord: BackfillShadowRecord = {
            version: "memory-backfill-shadow-v2",
            mode: "batch",
            trigger,
            conversation: convKey,
            project: chunkProject,
            node: chunkNode,
            status: "evaluation_failed",
            watermark_before: watermarkBefore,
            watermark_after: watermarkBefore,
            watermark_advanced: false,
            turns: orderedOutcomes,
            admissible_candidates: [],
            rejected_candidates: [],
            model: evaluated.model,
            elapsed_ms: Date.now() - started,
            usage: evaluated.usage,
            error: evaluated.parseError,
          };
          backfill.shadow({
            root: chunkLastRoot,
            conversation: convKey,
            would: failRecord,
            inputs: { batch: batchKey, turns: orderedOutcomes.length, evaluable: evaluableTurns.length },
          });
        } else {
          log.warn("memory backfill evaluation failed; preserving watermark for retry", {
            conversation: convKey,
            batch: batchKey,
            model: evaluated.model,
            error: evaluated.parseError,
          });
        }
        this.scheduleBackfillRetry(convId, convKey, trigger);
        break;
      }

      // Gate 2 (post-LLM / admission boundary): re-verify authoritative Studio state for every evaluable turn.
      const postState = await loadConversationAuthoritativeState(harness, convId, convKey, BG);
      if (this.stopped || signal.aborted) return;
      if (postState.inPlanMode) break;

      const staleReasonsByEntryId = new Map<number, InvalidSourceReason>();
      for (const turn of evaluableTurns) {
        const postCheck = verifyBackfillSourceAgainstState(postState, {
          entryId: turn.source.entry_id,
          root: turn.source.root,
        });
        if (!postCheck.valid) {
          staleReasonsByEntryId.set(turn.source.entry_id, postCheck.reason);
          outcomesByEntryId.set(turn.source.entry_id, {
            entry_id: turn.source.entry_id,
            root: turn.source.root,
            source_key: turn.source.source_key,
            project: turn.project,
            node: turn.node,
            status: "rejected_stale_source",
            invalid_reason: postCheck.reason,
            user_chars: turn.pasteGuard.originalChars,
            kept_chars: turn.pasteGuard.keptChars,
            paste_guard: turn.pasteGuard.mode,
            had_preceding_question: Boolean(turn.precedingQuestion),
            saved_in_turn_count: turn.savedInTurn.length,
          });
        } else {
          outcomesByEntryId.set(turn.source.entry_id, {
            entry_id: turn.source.entry_id,
            root: turn.source.root,
            source_key: turn.source.source_key,
            project: turn.project,
            node: turn.node,
            status: "evaluated",
            user_chars: turn.pasteGuard.originalChars,
            kept_chars: turn.pasteGuard.keptChars,
            paste_guard: turn.pasteGuard.mode,
            had_preceding_question: Boolean(turn.precedingQuestion),
            saved_in_turn_count: turn.savedInTurn.length,
          });
        }
      }

      const { admissible: rawAdmissible, rejected } = validateBackfillBatchCandidates(
        evaluated.rawCandidates,
        batchEvidence,
        staleReasonsByEntryId,
      );
      // In `shadow`, `processedBackfill` deduplicates against shadows.jsonl; in `on`, `BackfillCursorDoc` + engine `memory_backfill_ledger` enforce durable idempotency & non-resurrection.
      const admissible =
        activeMode === "shadow"
          ? rawAdmissible.filter((candidate) => !this.processedBackfill.has(candidate.source.source_key))
          : rawAdmissible;
      const allStale = staleReasonsByEntryId.size === evaluableTurns.length;
      const orderedOutcomes = chunk.map((t) => outcomesByEntryId.get(t.entryId)!);

      if (activeMode === "shadow") {
        const record: BackfillShadowRecord = {
          version: "memory-backfill-shadow-v2",
          mode: "batch",
          trigger,
          conversation: convKey,
          project: chunkProject,
          node: chunkNode,
          status: allStale ? "rejected_stale_batch" : "evaluated",
          watermark_before: watermarkBefore,
          watermark_after: chunkMaxEntryId,
          watermark_advanced: true,
          turns: orderedOutcomes,
          admissible_candidates: admissible,
          rejected_candidates: rejected,
          already_covered: evaluated.alreadyCovered,
          superseded_in_batch: evaluated.supersededInBatch,
          ignored_temporary: evaluated.ignoredTemporary,
          reasoning: evaluated.reasoning,
          model: evaluated.model,
          elapsed_ms: Date.now() - started,
          usage: evaluated.usage,
        };
        // Shadow only: NEVER writes active memory assets, proposals, retrieval index, or recall injection.
        // Atomically persist shadow evaluation result + watermark in ONE Harness transaction (`BackfillShadowDoc` +
        // `BackfillCursorDoc`), then derive `shadows.jsonl` from the committed durable record so log I/O failures
        // never silently lose evaluated batches.
        const persisted: PersistedBackfillShadow = {
          id: `${batchKey}:${record.status}:${chunkMaxEntryId}`,
          at: Date.now(),
          root: chunkLastRoot,
          conversation: convKey,
          inputs: {
            batch: batchKey,
            turns: orderedOutcomes.length,
            evaluable: evaluableTurns.length,
            existing_memories: existingMemories.length,
          },
          record,
          exported: false,
        };
        const committed = await this.commitShadowAndWatermark(harness, convId, convKey, chunkEntryIds, persisted);
        if (!committed) break;
        for (const outcome of orderedOutcomes) this.processedBackfill.add(outcome.source_key);
        await this.projectShadowRecords(harness, convId, convKey);
        this.backfillFailures.delete(convKey);
        continue;
      }

      // Live `"on"` mode: `Conversations` exclusively owns Engine fence writes; Maintainer ONLY reads the current
      // `(revision, source_epoch)` fence and attaches both to every write/proposal. If `source_epoch` changes due to an
      // unrelated turn revert, re-verify ONLY this candidate's specific source(s) and retry without dropping valid siblings.
      const turnByEntryId = new Map<number, BackfillTurnEvidence>(evaluableTurns.map((t) => [t.source.entry_id, t]));
      const admissions: BackfillAdmissionOutcome[] = [];
      let shouldNudge = false;
      let interruptedByConstraint = false;
      try {
        for (let candIdx = 0; candIdx < admissible.length; candIdx++) {
          const candidate = admissible[candIdx]!;
          let handledCandidate = false;
          let forcedConfirmationReason: BackfillConfirmationReason | undefined;
          for (let epochAttempt = 0; epochAttempt < 4; epochAttempt++) {
            if (this.stopped || signal.aborted) return;
            if (this.backfillMode() !== "on") {
              interruptedByConstraint = true;
              break;
            }
            const fenceRec = (await harness.snapshot(ConversationFencesDoc, BG))?.items[convKey];
            if (epochAttempt > 0 || (fenceRec && fenceRec.appliedSeq < fenceRec.controlSeq)) {
              await this.deps.backfill?.reconcileFence?.(convKey);
            }
            const liveState = await loadConversationAuthoritativeState(harness, convId, convKey, BG);
            if (this.stopped || signal.aborted) return;
            if (liveState.inPlanMode) {
              interruptedByConstraint = true;
              break;
            }
            const livePrimary = verifyBackfillSourceAgainstState(liveState, {
              entryId: candidate.source.entry_id,
              root: candidate.source.root,
            });
            if (!livePrimary.valid) {
              admissions.push({
                source_key: candidate.source.source_key,
                scope: candidate.scope,
                kind: candidate.kind,
                text: candidate.text,
                status: "skipped_stale_source",
                error: livePrimary.reason,
              });
              handledCandidate = true;
              break;
            }
            let staleSupporting: InvalidSourceReason | undefined;
            const supportingRoots: Record<string, string> = {};
            for (const supId of candidate.supporting_entry_ids ?? []) {
              const supTurn = turnByEntryId.get(supId);
              if (!supTurn) continue;
              supportingRoots[String(supId)] = supTurn.source.root;
              const supCheck = verifyBackfillSourceAgainstState(liveState, {
                entryId: supTurn.source.entry_id,
                root: supTurn.source.root,
              });
              if (!supCheck.valid) {
                staleSupporting = supCheck.reason;
                break;
              }
            }
            if (staleSupporting) {
              admissions.push({
                source_key: candidate.source.source_key,
                scope: candidate.scope,
                kind: candidate.kind,
                text: candidate.text,
                status: "skipped_stale_source",
                error: `supporting:${staleSupporting}`,
              });
              handledCandidate = true;
              break;
            }
            // READ-ONLY fence fetch: Maintainer NEVER writes conversation mode to Engine.
            const fence = await this.deps.engine.getConversationFence(engineConvKey);
            if (this.stopped || signal.aborted) return;
            if (fence.decisions === "plan" || this.knownConversationModes.get(convKey) === "plan") {
              interruptedByConstraint = true;
              break;
            }
            const writeController = new AbortController();
            const onDrainAbort = () => writeController.abort();
            signal.addEventListener("abort", onDrainAbort, { once: true });
            let convWrites = this.inFlightBackfillWrites.get(convKey);
            if (!convWrites) {
              convWrites = new Set();
              this.inFlightBackfillWrites.set(convKey, convWrites);
            }
            convWrites.add(writeController);
            try {
              // Re-check Harness mode after registering abort controller so a concurrent Plan switch cannot slip through.
              const recheckConv = (await harness.snapshot(ConversationsDoc, BG))?.items[convKey];
              if (decisionMode(recheckConv?.decisions) === "plan") {
                interruptedByConstraint = true;
                break;
              }
              const result = await this.admitBackfillCandidate(
                harness,
                convId,
                candidate,
                turnByEntryId.get(candidate.source.entry_id),
                liveExistingMemories,
                fence.revision,
                fence.source_epoch,
                supportingRoots,
                writeController.signal,
                {
                  bucketVersions: liveBucketVersions,
                  forcedConfirmationReason,
                },
              );
              if (result.retrySourceEpoch) {
                // `source_epoch` or pending fence changed mid-flight: loop to reconcile & re-verify ONLY this candidate!
                continue;
              }
              if (result.retrySnapshotStale) {
                // Target scope bucket changed concurrently between snapshot and Engine commit: refresh live snapshot!
                const freshSnap = await fetchAuthorizedMemoriesForBackfill(
                  this.deps.engine,
                  { project: chunkProject, node: chunkNode },
                  recallEnabled,
                );
                if (!freshSnap.ok) {
                  throw new Error(`live snapshot refresh failed after memory_snapshot_stale: ${freshSnap.error}`);
                }
                const prevBucketKeys = new Set(
                  liveExistingMemories
                    .filter((m) => m.scope === candidate.scope && m.kind === candidate.kind)
                    .map((m) => `${m.id}:${m.text}`),
                );
                liveExistingMemories = freshSnap.memories;
                liveBucketVersions = freshSnap.bucketVersions;
                const candOwner =
                  candidate.scope === "user" || candidate.scope === "organization"
                    ? ""
                    : candidate.scope === "project"
                      ? (candidate.source.project ?? "")
                      : candidate.source.node;
                const freshReason = classifyBackfillConfirmation(
                  candidate,
                  turnByEntryId.get(candidate.source.entry_id),
                  { owner: candOwner, existingMemories: liveExistingMemories },
                );
                if (freshReason) {
                  forcedConfirmationReason = freshReason;
                } else {
                  const hasNewSameBucketEntry = liveExistingMemories.some(
                    (m) =>
                      m.scope === candidate.scope &&
                      (candidate.scope === "user" || candidate.scope === "organization" || (m.owner ?? "") === candOwner) &&
                      m.kind === candidate.kind &&
                      !prevBucketKeys.has(`${m.id}:${m.text}`),
                  );
                  if (hasNewSameBucketEntry) {
                    forcedConfirmationReason = "concurrent_scope_change";
                  }
                }
                continue;
              }
              if (result.interrupted) {
                interruptedByConstraint = true;
                break;
              }
              if (result.outcome) admissions.push(result.outcome);
              if (result.nudgeMaintainer) shouldNudge = true;
              // If this batch mutated active memories and more candidates remain, refresh bucket versions cleanly.
              if (
                candIdx + 1 < admissible.length &&
                (result.outcome?.status === "admitted" || result.outcome?.status === "replaced")
              ) {
                const refreshed = await fetchAuthorizedMemoriesForBackfill(
                  this.deps.engine,
                  { project: chunkProject, node: chunkNode },
                  recallEnabled,
                );
                if (refreshed.ok) {
                  liveExistingMemories = refreshed.memories;
                  liveBucketVersions = refreshed.bucketVersions;
                }
              }
              handledCandidate = true;
              break;
            } finally {
              signal.removeEventListener("abort", onDrainAbort);
              convWrites.delete(writeController);
              if (convWrites.size === 0) this.inFlightBackfillWrites.delete(convKey);
            }
          }
          if (interruptedByConstraint) break;
          if (!handledCandidate) {
            throw new Error("Backfill admission could not settle a changing source or bucket version");
          }
        }
      } catch (error) {
        if (this.stopped || signal.aborted) return;
        log.warn("memory backfill admission failed transiently; preserving watermark for retry", {
          conversation: convKey,
          batch: batchKey,
          admitted_before_failure: admissions.filter((a) => a.status === "admitted" || a.status === "replaced").length,
          ...errorFields(error),
        });
        this.scheduleBackfillRetry(convId, convKey, trigger);
        break;
      }

      if (interruptedByConstraint) {
        log.info("memory backfill batch paused mid-admission by mode or Plan boundary; preserving watermark", {
          conversation: convKey,
          batch: batchKey,
          processed_before_pause: admissions.length,
          total_candidates: admissible.length,
        });
        break;
      }

      if (shouldNudge && this.running) this.nudge();
      const advanced = await this.advanceBackfillWatermark(harness, convId, convKey, chunkEntryIds);
      if (!advanced) {
        log.info("memory backfill watermark advance deferred by Plan mode", { conversation: convKey, batch: batchKey });
        break;
      }
      this.backfillFailures.delete(convKey);
      log.info("memory backfill batch processed", {
        conversation: convKey,
        batch: batchKey,
        trigger,
        turns: orderedOutcomes.length,
        evaluable: evaluableTurns.length,
        admitted: admissions.filter((a) => a.status === "admitted").length,
        replaced: admissions.filter((a) => a.status === "replaced").length,
        pending_confirmation: admissions.filter((a) => a.status === "pending_confirmation").length,
        unchanged: admissions.filter((a) => a.status === "unchanged").length,
        skipped_withdrawn: admissions.filter((a) => a.status === "skipped_withdrawn").length,
        skipped_stale_source: admissions.filter((a) => a.status === "skipped_stale_source").length,
        refused: admissions.filter((a) => a.status === "refused").length,
        rejected_candidates: rejected.length,
        model: evaluated.model,
        elapsed_ms: Date.now() - started,
      });
    }
  }

  private scheduleBackfillRetry(convId: ConversationId, convKey: string, trigger: BackfillTriggerReason): void {
    const attempt = (this.backfillFailures.get(convKey) ?? 0) + 1;
    this.backfillFailures.set(convKey, attempt);
    if (trigger !== "flush" && attempt <= this.backfillMaxRetries && !this.stopped) {
      const delay = this.backfillRetryBaseMs * 2 ** (attempt - 1);
      const retryGen = this.bumpBackfillGen(convKey);
      this.clearBackfillTimer(convKey);
      const timer = setTimeout(() => {
        this.backfillTimers.delete(convKey);
        if (this.backfillScheduleGen.get(convKey) !== retryGen) return;
        void this.launchConversationDrain(convId, convKey, "recovery");
      }, delay);
      timer.unref?.();
      this.backfillTimers.set(convKey, timer);
    }
  }

  private async admitBackfillCandidate(
    harness: Harness,
    convId: ConversationId,
    candidate: BackfillCandidate,
    sourceTurn: BackfillTurnEvidence | undefined,
    existingMemories: readonly ExistingMemoryBrief[],
    modeRevision: number,
    sourceEpoch: number,
    supportingRoots: Record<string, string>,
    writeSignal: AbortSignal,
    options?: {
      bucketVersions?: Record<string, string>;
      forcedConfirmationReason?: BackfillConfirmationReason;
    },
  ): Promise<{
    outcome?: BackfillAdmissionOutcome;
    nudgeMaintainer: boolean;
    interrupted?: boolean;
    retrySourceEpoch?: boolean;
    retrySnapshotStale?: boolean;
  }> {
    const engineScope = candidate.scope === "group" ? "subtree" : candidate.scope;
    const owner =
      candidate.scope === "user" || candidate.scope === "organization"
        ? ""
        : candidate.scope === "project"
          ? (candidate.source.project ?? "")
          : candidate.source.node;

    if (candidate.scope === "project" && !owner) {
      return {
        outcome: {
          source_key: candidate.source.source_key,
          scope: candidate.scope,
          kind: candidate.kind,
          text: candidate.text,
          status: "refused",
          error: "missing_project_owner",
        },
        nudgeMaintainer: false,
      };
    }

    // Safe `replaces` target for confirmation proposals: ONLY when `relation === "updates"` AND target matches exact (scope, owner).
    let safeReplaces: string | undefined;
    if (candidate.relation === "updates" && candidate.related_memory_id) {
      const target = existingMemories.find((item) => item.id === candidate.related_memory_id);
      if (
        target &&
        target.scope === candidate.scope &&
        (target.owner ?? "") === owner &&
        (candidate.scope !== "user" || target.id.startsWith("u-"))
      ) {
        safeReplaces = target.id;
      }
    }

    // Confirmation boundary: organization/group rules, rule updates/conflicts, same-scope topic overlaps,
    // user-narrowed scope candidates, and Engine-enforced live bucket conflicts enter the engine proposal queue.
    const confirmationReason =
      options?.forcedConfirmationReason ??
      candidate.confirmation_reason ??
      classifyBackfillConfirmation(candidate, sourceTurn, { owner, existingMemories });
    const bucketKey = `${engineScope}:${owner}`;
    const bucketVersion = options?.bucketVersions?.[bucketKey];
    const baseSourcePayload = {
      conversation: candidate.source.conversation,
      entry: candidate.source.entry_id,
      root: candidate.source.root,
      source_key: candidate.source.source_key,
      quote: candidate.quote,
      ...(candidate.quote_span ? { quote_span: candidate.quote_span } : {}),
      origin: "memory_backfill",
      mode_revision: modeRevision,
      source_epoch: sourceEpoch,
      ...(bucketVersion ? { bucket_version: bucketVersion } : {}),
      ...(candidate.supporting_entry_ids?.length ? { supporting_entries: candidate.supporting_entry_ids } : {}),
      ...(Object.keys(supportingRoots).length ? { supporting_roots: supportingRoots } : {}),
      ...(candidate.related_memory_id ? { related_memory_id: candidate.related_memory_id } : {}),
    };
    const submitProposal = async (reasonTag: BackfillConfirmationReason) => {
      const proposed = await this.deps.engine.proposeMemory(
        {
          scope: engineScope,
          owner,
          kind: candidate.kind,
          text: candidate.text,
          ...(candidate.applies && candidate.scope !== "user" ? { applies: candidate.applies } : {}),
          source: {
            ...baseSourcePayload,
            requires_confirmation: true,
            confirmation_reason: reasonTag,
          },
          ...(safeReplaces ? { replaces: safeReplaces } : {}),
          reason: `[${reasonTag}] ${candidate.why}`.slice(0, 600),
        },
        writeSignal,
      );
      const savedId = typeof proposed.id === "string" ? proposed.id : typeof proposed.asset_id === "string" ? proposed.asset_id : undefined;
      const proposalId = typeof proposed.proposal_id === "string" ? proposed.proposal_id : undefined;
      if (proposed.skipped === "source_withdrawn") {
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "skipped_withdrawn" as const,
            ...(savedId ? { id: savedId } : {}),
          },
          nudgeMaintainer: false,
        };
      }
      if (proposed.unchanged === true) {
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "unchanged" as const,
            ...(savedId ? { id: savedId } : {}),
          },
          nudgeMaintainer: false,
        };
      }
      return {
        outcome: {
          source_key: candidate.source.source_key,
          scope: candidate.scope,
          kind: candidate.kind,
          text: candidate.text,
          status: "pending_confirmation" as const,
          confirmation_reason: reasonTag,
          ...(savedId ? { id: savedId } : {}),
          ...(proposalId ? { proposal_id: proposalId } : {}),
        },
        nudgeMaintainer: false,
      };
    };

    try {
      if (confirmationReason) {
        return await submitProposal(confirmationReason);
      }

      const saved = await this.deps.engine.saveMemory(
        {
          scope: engineScope,
          owner,
          kind: candidate.kind,
          text: candidate.text,
          ...(candidate.applies && candidate.scope !== "user" ? { applies: candidate.applies } : {}),
          source: baseSourcePayload,
        },
        writeSignal,
      );

      const savedId = typeof saved.id === "string" ? saved.id : undefined;
      const version = typeof saved.version === "string" ? saved.version : undefined;

      if (saved.skipped === "source_withdrawn") {
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "skipped_withdrawn",
            ...(savedId ? { id: savedId } : {}),
          },
          nudgeMaintainer: false,
        };
      }

      if (saved.unchanged === true) {
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "unchanged",
            ...(savedId ? { id: savedId } : {}),
          },
          nudgeMaintainer: false,
        };
      }

      if (savedId) {
        // Replay durable Engine exposure receipt into Harness `MemoryExposureDoc` (crash-safe & idempotent);
        // fallback direct record only if receipt replay did not observe a receipt.
        const replayed = await replayPendingExposureReceipts(this.deps.engine, harness, BG, conversationKey(convId));
        if (replayed === 0) {
          const contentDigest = typeof saved.content_digest === "string" ? saved.content_digest : undefined;
          await recordMemoryExposure(harness, convId, BG, {
            root: candidate.source.root,
            directRefs: [{ id: savedId, ...(version ? { version } : {}), ...(contentDigest ? { content_digest: contentDigest } : {}) }],
            known: [{ id: savedId, text: candidate.text, ...(version ? { version } : {}), ...(contentDigest ? { content_digest: contentDigest } : {}) }],
          });
        }
      }

      const replaced = Boolean(saved.replaced);
      return {
        outcome: {
          source_key: candidate.source.source_key,
          scope: candidate.scope,
          kind: candidate.kind,
          text: candidate.text,
          status: replaced ? "replaced" : "admitted",
          ...(savedId ? { id: savedId } : {}),
          ...(version ? { version } : {}),
        },
        nudgeMaintainer: !replaced && engineScope !== "organization" && engineScope !== "user",
      };
    } catch (error) {
      // Engine transactional admission escalated this direct save to confirmation (structured reason/code check, C4-TDD-MEM-06).
      if (error instanceof EngineError && error.code === "memory_confirmation_required") {
        const structuredReason = (error as EngineError & { reason?: string; details?: { reason?: string } }).reason
          ?? (error as EngineError & { details?: { reason?: string } }).details?.reason;
        const engineReason: BackfillConfirmationReason =
          structuredReason === "ambiguous_withdrawn_candidate" ||
          (!structuredReason && /\bambiguous_withdrawn_candidate\b/.test(error.detail))
            ? "ambiguous_withdrawn_candidate"
            : "same_scope_topic_overlap";
        return await submitProposal(engineReason);
      }
      // Target scope bucket mutated concurrently between snapshot and commit: re-fetch live snapshot & re-classify!
      if (error instanceof EngineError && error.code === "memory_snapshot_stale") {
        return { retrySnapshotStale: true, nudgeMaintainer: false };
      }
      // Source epoch or pending control fence changed while in flight: reconcile & re-verify ONLY this candidate.
      if (
        (error instanceof EngineError && (error.code === "memory_source_epoch_changed" || error.code === "fence_pending_transitions")) ||
        (writeSignal.aborted && writeSignal.reason === "source_invalidated")
      ) {
        return { retrySourceEpoch: true, nudgeMaintainer: false };
      }
      // Specific source turn was invalidated in Engine fence: skip ONLY this candidate without aborting valid siblings!
      if (error instanceof EngineError && error.code === "stale_source") {
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "skipped_stale_source",
            error: error.detail,
          },
          nudgeMaintainer: false,
        };
      }
      // Shared Plan-mode / mode-revision fence hit: pause cleanly without advancing watermark or recording failure.
      if (
        writeSignal.aborted ||
        (error instanceof EngineError && (error.code === "memory_plan_mode" || error.code === "memory_mode_changed"))
      ) {
        return { interrupted: true, nudgeMaintainer: false };
      }
      // Deterministic domain refusals (4xx: e.g. UserCard full, method names agent, scope/missing target) do not wedge watermark.
      if (error instanceof EngineError && error.status >= 400 && error.status < 500) {
        log.warn("memory backfill candidate refused by engine", {
          conversation: candidate.source.conversation,
          source_key: candidate.source.source_key,
          scope: candidate.scope,
          kind: candidate.kind,
          code: error.code,
          detail: error.detail,
        });
        return {
          outcome: {
            source_key: candidate.source.source_key,
            scope: candidate.scope,
            kind: candidate.kind,
            text: candidate.text,
            status: "refused",
            error: `${error.code}: ${error.detail}`,
          },
          nudgeMaintainer: false,
        };
      }
      // Transient 5xx or network error: propagate to preserve watermark and schedule bounded retry.
      throw error;
    }
  }

  private async unsettledBackfillBarriers(harness: Harness, convId: ConversationId, convKey: string): Promise<{ ok: boolean; barriers: number[] }> {
    if (!this.deps.backfill?.scanSubmissions) return { ok: true, barriers: [] };
    const res = await reconcileCompletedBackfillTurns(
      harness,
      convId,
      convKey,
      {
        scanSubmissions: this.deps.backfill.scanSubmissions,
      },
      BG,
    );
    return { ok: res.ok, barriers: res.unsettledBarriers };
  }

  private async commitShadowAndWatermark(
    harness: Harness,
    convId: ConversationId,
    convKey: string,
    processedEntryIds: readonly number[],
    shadowEntry: PersistedBackfillShadow,
  ): Promise<boolean> {
    const scan = await this.unsettledBackfillBarriers(harness, convId, convKey);
    return await harness.commit(async (tx) => {
      const conv = (await tx.doc(ConversationsDoc)).items[convKey];
      if (decisionMode(conv?.decisions) === "plan") return false;
      const cursor = await tx.doc(BackfillCursorDoc, convId);
      const before = cursor.watermarkEntryId;
      // If submission scan failed, earlier unregistered barriers are unknown: NEVER advance `watermarkEntryId`!
      const nextWatermark = applyContiguousWatermark(cursor, processedEntryIds, scan.barriers, {
        preserveWatermark: !scan.ok,
      });
      const shadowDoc = await tx.doc(BackfillShadowDoc, convId);
      if (!shadowDoc.records.some((item) => item.id === shadowEntry.id)) {
        shadowDoc.records.push({
          ...shadowEntry,
          record: {
            ...shadowEntry.record,
            watermark_before: before,
            watermark_after: nextWatermark,
            watermark_advanced: nextWatermark > before,
          },
        });
        // Bounded retention ONLY prunes oldest records already exported to shadows.jsonl — NEVER drops unexported durable records!
        while (shadowDoc.records.length > 100) {
          const dropIdx = shadowDoc.records.findIndex((item) => item.exported);
          if (dropIdx < 0) break;
          shadowDoc.records.splice(dropIdx, 1);
        }
      }
      return true;
    }, BG);
  }

  /** Derive `shadows.jsonl` lines idempotently from committed `BackfillShadowDoc` records. Deduplicates by `shadow_id`
   * so crashes between log write and `exported = true` commit never produce duplicate lines, while log I/O failures keep
   * `exported: false` in `agent.sqlite` for lossless replay on the next flush/recovery. */
  private async projectShadowRecords(harness: Harness, convId: ConversationId, convKey: string): Promise<boolean> {
    const backfill = this.deps.backfill;
    if (!backfill) return true;
    const shadowDoc = await harness.snapshot(BackfillShadowDoc, convId, BG);
    const pending = shadowDoc?.records.filter((item) => !item.exported) ?? [];
    if (pending.length === 0) return true;
    const alreadyExported = new Set<string>(backfill.exportedShadowIds?.() ?? []);
    const exportedIds = new Set<string>();
    for (const item of pending) {
      if (alreadyExported.has(item.id)) {
        exportedIds.add(item.id);
        continue;
      }
      const written = backfill.shadow({
        root: item.root ?? "",
        conversation: item.conversation,
        would: { ...item.record, shadow_id: item.id },
        inputs: { ...item.inputs, shadow_id: item.id },
      });
      if (written === false) {
        log.warn("memory backfill shadow log projection failed; durable record preserved for replay", {
          conversation: convKey,
          shadow_id: item.id,
        });
        break;
      }
      alreadyExported.add(item.id);
      exportedIds.add(item.id);
    }
    if (exportedIds.size > 0) {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(BackfillShadowDoc, convId);
        for (const item of doc.records) {
          if (exportedIds.has(item.id)) item.exported = true;
        }
      }, BG);
    }
    return exportedIds.size === pending.length;
  }

  private async advanceBackfillWatermark(
    harness: Harness,
    convId: ConversationId,
    convKey: string,
    processedEntryIds: readonly number[],
  ): Promise<boolean> {
    const scan = await this.unsettledBackfillBarriers(harness, convId, convKey);
    return await harness.commit(async (tx) => {
      const conv = (await tx.doc(ConversationsDoc)).items[convKey];
      if (decisionMode(conv?.decisions) === "plan") return false;
      const doc = await tx.doc(BackfillCursorDoc, convId);
      // If submission scan failed, earlier unregistered barriers are unknown: preserve watermarkEntryId for retry!
      applyContiguousWatermark(doc, processedEntryIds, scan.barriers, { preserveWatermark: !scan.ok });
      return true;
    }, BG);
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped) {
        try {
          if (await this.once()) continue;
        } catch (error) {
          if (!this.stopped) log.warn("memory maintenance failed", errorFields(error));
        }
        if (this.stopped) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, IDLE_MS);
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        this.wake = undefined;
      }
    } finally {
      this.running = false;
      this.wake = undefined;
    }
  }

  /** One run over the events waiting; false when none wait or the run could not start. */
  once(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.runDone) return this.runDone;
    const current = this.runOnce().finally(() => { if (this.runDone === current) this.runDone = undefined; });
    this.runDone = current;
    return current;
  }

  private async runOnce(): Promise<boolean> {
    const { engine } = this.deps;
    const harness = this.deps.harness();
    const agent = await this.deps.agent();
    if (this.stopped || !harness || !agent) return false;
    const shadow = this.deps.mode?.() === "shadow";
    // In shadow, the events stay waiting for the user's choice of the switch; each is decided once per process.
    const events = (await engine.memoryEvents(true, BATCH)).events.filter((event) => !(shadow && this.shadowed.has(event.id)));
    if (this.stopped || !events.length) return false;
    // An event no run could decide in its attempts is left as it is, and said so.
    const spent = events.filter((event) => (this.attempts.get(event.id) ?? 0) >= ATTEMPTS);
    if (spent.length && !shadow) await engine.memoryHandled(spent.map((event) => event.id), `Left as it is: no decision after ${ATTEMPTS} runs`);
    if (shadow) for (const event of events) this.shadowed.add(event.id);
    const batch = events.filter((event) => !spent.includes(event));
    if (!batch.length) return true;
    for (const event of batch) this.attempts.set(event.id, (this.attempts.get(event.id) ?? 0) + 1);
    const { text: brief, versions } = await this.brief(batch);
    if (this.stopped) return false;
    const model = agent.model ?? this.deps.model();
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinking, extensions: [this.run, this.deps.guard] },
        init: async (tx, id: ConversationId) => {
          Object.assign(await tx.doc(BindingDoc, id), { kind: "workspace", node: MAINTAINER });
          Object.assign(await tx.doc(MaintainerDoc, id), { playbook: agent.text, events: batch.map((event) => event.id), versions });
        },
      },
      BG,
    );
    if (this.stopped) { await conversation.abort(BG).catch(() => undefined); return false; }
    const submitted = await conversation.submit({ type: "input", content: brief, requestId: `maintain:${batch.map((event) => event.id).join("-")}` }, BG);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([submitted.wait(BG).then(() => "done" as const), new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), RUN_WALL_MS)))]).finally(() => clearTimeout(timer));
    if (outcome === "timeout") {
      log.warn("memory maintenance run timed out", { conversation: conversationKey(conversation.id) });
      await conversation.abort(BG).catch((error: unknown) => log.warn("maintenance abort failed", errorFields(error)));
    }
    return true;
  }

  /** What a run reads: each event with its entry, the entries that may say the same thing, and the organization. */
  private async brief(events: readonly MemoryEvent[]): Promise<{ text: string; versions: Record<string, string> }> {
    const { engine } = this.deps;
    const [{ entries }, organization] = await Promise.all([engine.memoryEntries(), engine.organization()]);
    const names = new Map(organization.nodes.map((node) => [node.id, node.name] as const));
    const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
    const versions: Record<string, string> = {};
    for (const entry of entries) versions[entry.id] = entry.version;
    const line = (entry: MemoryEntryView) => `${entry.id}, for ${readersOf(entry.reader.scope, entry.reader.owner, names)}, ${entry.kind}: ${entry.text}`;
    const parts: string[] = [];
    for (const event of events) {
      const entry = byId.get(event.entry);
      const head = `event-${event.id}`;
      if (!entry) {
        parts.push(`${head}: ${event.entry} is no longer in force; record it as done.`);
        continue;
      }
      if (event.kind === "saved") {
        const similar = (await engine.memorySimilar(entry.id).catch(() => ({ entries: [] }))).entries;
        parts.push([`${head}, saved: ${line(entry)}`, ...(similar.length ? ["  Entries that may say the same thing:", ...similar.map((other) => `  - ${line(other)}`)] : ["  No other entry shares its terms."])].join("\n"));
      } else if (event.kind === "fell_back") {
        parts.push(`${head}, fallen back from the group of ${names.get(String(event.detail.from)) ?? event.detail.from}, which left the structure: ${line(entry)}`);
      } else {
        parts.push(`${head}, did not reach ${names.get(String(event.detail.node)) ?? event.detail.node} (${event.detail.node}), which needed it${event.detail.note ? `: ${event.detail.note}` : ""}. ${line(entry)}`);
      }
    }
    // The structure, as groups read it: each agent under the one that hands it work.
    const shown = organization.nodes.filter((node) => node.in_structure);
    const children = (parent: string | null, depth: number): string[] =>
      shown.filter((node) => node.parent === parent).flatMap((node) => [`${"  ".repeat(depth)}- ${node.name} (${node.id})`, ...children(node.id, depth + 1)]);
    return { text: [`Events to decide:\n\n${parts.join("\n\n")}`, `The organization:\n${children(null, 0).join("\n")}`].join("\n\n"), versions };
  }
}
