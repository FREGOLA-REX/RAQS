import { memoryQualificationText } from "../shared/memory.ts";
import { isTurnGuard, sourceOf } from "../shared/speakers.ts";
// What an agent remembers and what the user is like, across conversations (platform design §39.1): the UserCard and
// memory entries, assets on the engine's asset plane. An agent saves what the user states as lasting (a preference or
// a fact about them goes on the UserCard; a decision, pitfall or fact of the research becomes a memory entry for all
// research, the project or its own work) and never its own inferences; learning adds entries only through the user's
// approval. Each turn it sees the UserCard, the few entries that matter now in full within a budget, and an index of the
// others it can read; what the user says in the conversation wins. Work units read the same and never write. What was
// shown, listed and read is recorded as work facts, so learning can tell an entry that was missing from one that was
// there and not used. No page lists memory.

import { createHash } from "node:crypto";
import { CONFIRM_FIRST, CONFIRM_FIRST_UNITS } from "../shared/confirm-first.ts";
import { Type } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { type ContextView, type ConversationId, defineDoc, defineExtension, defineTool, type DocumentReader, type EntryRecord, GenerationTask, type Harness, hook, section, type Tx } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { ROOT } from "../agents/organization.ts";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { CurrentReadableMemory, EngineClient, JsonObject, MemoryCard, MemoryIndexLine, Recalled } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import {
  type Binding,
  BindingDoc,
  conversationEngineKey,
  conversationId as parseConversationId,
  conversationKey,
  ConversationsDoc,
  resolveLocalConversation,
} from "./documents.ts";
import type { FactSite, WorkFact, WorkFactsWriter } from "./facts.ts";
import { latestUserText, OWN_WORDS, type RecallText } from "./recall.ts";
import { type Plan, PlanDoc } from "./plan.ts";
import { factSite, readWorkResultInTx, UnitInfoDoc, WorkDoc } from "./work.ts";
import { parseWorkFileRef, parseWorkResultRef } from "../shared/work-result.ts";
import { RequestError } from "../shared/errors.ts";

const log = logger("memory");
const TIMEOUT_MS = 1500;
const ADAPTIVE_TIMEOUT_MS = 4500;

export type MemoryRecallStrategy = "baseline" | "adaptive";
export type MemoryPolicy = {
  enabled(root?: string): boolean;
  strategy(root?: string): MemoryRecallStrategy;
};
export const DEFAULT_MEMORY_POLICY: MemoryPolicy = { enabled: () => true, strategy: () => "adaptive" };

export type MemoryExposureRef = {
  id: string;
  version?: string | null;
  content_digest?: string;
  /** Owning scopes for a specialist child memory carried into a parent summary/handoff (W3-RQ2-P1-08/09). */
  originScopes?: [string, string][];
};
export type RedactedMemory = {
  id: string;
  text: string;
  headline?: string;
  active?: boolean;
  version?: string | null;
  content_digest?: string;
  /** True when the ID itself is still active & readable (only a historical version was superseded):
   *  redact the superseded text/headline, but never blindly replace the still-active ID string in clean turns. */
  idStillActive?: boolean;
};
export type MemorySanitization = {
  enabled: boolean;
  entries: RedactedMemory[];
  lookupFailed: boolean;
  currentReadable?: Record<string, CurrentReadableMemory>;
  hadContentChangeIds?: string[];
};
export const MEMORY_TOOL_NAMES = new Set(["memory_read", "memory_search", "memory_list", "memory_save", "memory_forget"]);
const EPISODE_TOOL_NAMES = new Set(["episode_read", "episode_find"]);
/** Per-conversation durable provenance of which exact memory versions were supplied to each turn or compacted summary.
 *  Enables version-aware, read-scope-aware, paraphrase/translation-proof withdrawal quarantine AND fail-closed
 *  sanitization when engine lookup fails or legacy bare-ID records cannot prove content equivalence. */
export type MemoryExposure = {
  /** Exact Work receipts from before provenance was recorded have been reconciled into their own roots. */
  workReadsBound?: true;
  /** Memory IDs directly exposed to a turn root (full Value injection, memory_read, memory_search, memory_list, memory_save). */
  byRoot: Record<string, string[]>;
  /** Exact versioned refs directly exposed to a turn root. */
  refsByRoot?: Record<string, MemoryExposureRef[]>;
  /** Memory IDs passively listed in the automatic background recall index. */
  listedByRoot: Record<string, string[]>;
  /** Exact versioned refs passively listed in the automatic background recall index. */
  listedRefsByRoot?: Record<string, MemoryExposureRef[]>;
  /** Memory IDs withdrawn locally via memory_forget in this conversation (fail-closed backup during engine outage). */
  forgotten: string[];
  /** Durable snapshot of memory texts/headlines/digests observed in this conversation (backup scrubbing if engine lookup fails or read scope is lost). */
  known: Record<
    string,
    {
      id: string;
      text: string;
      headline?: string;
      version?: string | null;
      content_digest?: string;
      history?: Record<string, { text: string; headline?: string }>;
    }
  >;
  /** Map from compaction summary digest -> active memory IDs exposed to the turns compacted into that summary. */
  summaryTaint: Record<string, string[]>;
  /** Map from compaction summary digest -> exact versioned refs exposed to the turns compacted into that summary. */
  summaryRefs?: Record<string, MemoryExposureRef[]>;
  /** Map from compaction summary digest -> the last raqs.user/raqs.round root inside the compacted stretch,
   *  so an orphaned pi.assistant kept right after a mid-turn pi.compaction cut still resolves to its exact root. */
  summaryBoundaryRoot?: Record<string, string>;
};

export const MemoryExposureDoc = defineDoc<MemoryExposure>({
  kind: "raqs.memory-exposure",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    byRoot: {},
    refsByRoot: {},
    listedByRoot: {},
    listedRefsByRoot: {},
    forgotten: [],
    known: {},
    summaryTaint: {},
    summaryRefs: {},
    summaryBoundaryRoot: {},
  }),
});

/** Canonical digest of a compaction summary body (matching both raw summary text and pi-durable's <summary> wrapper). */
export function summaryDigest(text: string): string {
  const match = text.match(/^The conversation history before this point was compacted into the following summary:\n\n<summary>\n([\s\S]*?)\n<\/summary>$/);
  const inner = (match ? match[1]! : text).trim();
  return createHash("sha256").update(inner).digest("hex").slice(0, 24);
}

/** Map each user/round entry's model message timestamp to its turn root for provenance lookup. */
export function rootByUserTimestamp(entries: readonly EntryRecord[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const entry of entries) {
    if (entry.kind !== "raqs.user" && entry.kind !== "raqs.round") continue;
    const root = typeof (entry.data as { root?: unknown } | undefined)?.root === "string" ? (entry.data as { root: string }).root : "";
    if (!root) continue;
    for (const message of entry.model ?? []) {
      if (message.role === "user" && typeof message.timestamp === "number") map.set(message.timestamp, root);
    }
  }
  return map;
}

function mergeUnique(existing: readonly string[] | undefined, incoming: readonly string[]): string[] {
  const set = new Set(existing ?? []);
  for (const item of incoming) if (item) set.add(item);
  return [...set];
}

export function mergeExposureRefs(
  existing: readonly MemoryExposureRef[] | undefined,
  incoming: readonly MemoryExposureRef[],
): MemoryExposureRef[] {
  const out: MemoryExposureRef[] = [];
  const seen = new Set<string>();
  const unscopedIndex = new Map<string, number>();
  const scopedBaseKeys = new Set<string>();
  const push = (ref: MemoryExposureRef) => {
    if (!ref.id) return;
    const originScopes = ref.originScopes?.length
      ? ref.originScopes.map(([s, o]) => [s, o] as [string, string])
      : undefined;
    const baseKey = `${ref.id}::${ref.content_digest ?? ""}::${ref.version ?? ""}`;
    const scopeKey = originScopes ? JSON.stringify(originScopes) : "";
    const key = `${baseKey}::${scopeKey}`;
    if (seen.has(key)) return;
    const normalized: MemoryExposureRef = {
      id: ref.id,
      ...(ref.version !== undefined ? { version: ref.version } : {}),
      ...(ref.content_digest ? { content_digest: ref.content_digest } : {}),
      ...(originScopes ? { originScopes } : {}),
    };
    if (originScopes) {
      const priorIdx = unscopedIndex.get(baseKey);
      if (priorIdx !== undefined) {
        // Upgrade unscoped duplicate in-place to the scoped copy so no stale unscoped twin remains.
        seen.delete(`${baseKey}::`);
        unscopedIndex.delete(baseKey);
        out[priorIdx] = normalized;
        seen.add(key);
        scopedBaseKeys.add(baseKey);
        return;
      }
      scopedBaseKeys.add(baseKey);
    } else if (scopedBaseKeys.has(baseKey)) {
      return;
    } else {
      unscopedIndex.set(baseKey, out.length);
    }
    seen.add(key);
    out.push(normalized);
  };
  for (const ref of existing ?? []) push(ref);
  for (const ref of incoming) push(ref);
  return out;
}

/** Resolve exact versioned exposure refs for `root`, synthesizing bare legacy refs for IDs stored only in `byRoot`/`listedByRoot`. */
export function exposureRefsForRoot(
  exposure: MemoryExposure | undefined,
  root: string | undefined,
  kind: "direct" | "listed",
): MemoryExposureRef[] {
  if (!exposure || !root) return [];
  const versioned = (kind === "direct" ? exposure.refsByRoot?.[root] : exposure.listedRefsByRoot?.[root]) ?? [];
  const legacyIds = (kind === "direct" ? exposure.byRoot[root] : exposure.listedByRoot[root]) ?? [];
  const covered = new Set(versioned.map((ref) => ref.id));
  const out: MemoryExposureRef[] = [...versioned];
  for (const id of legacyIds) {
    if (id && !covered.has(id)) {
      covered.add(id);
      out.push({ id });
    }
  }
  return out;
}

/** Resolve exact versioned exposure refs recorded on a compaction summary / soft-restart handoff, or undefined if untracked. */
export function exposureRefsForSummary(
  exposure: MemoryExposure | undefined,
  digest: string,
): MemoryExposureRef[] | undefined {
  if (!exposure) return undefined;
  const hasVersioned = Boolean(exposure.summaryRefs && Object.prototype.hasOwnProperty.call(exposure.summaryRefs, digest));
  const hasLegacy = Object.prototype.hasOwnProperty.call(exposure.summaryTaint, digest);
  if (!hasVersioned && !hasLegacy) return undefined;
  const versioned = exposure.summaryRefs?.[digest] ?? [];
  const legacyIds = exposure.summaryTaint[digest] ?? [];
  const covered = new Set(versioned.map((ref) => ref.id));
  const out: MemoryExposureRef[] = [...versioned];
  for (const id of legacyIds) {
    if (id && !covered.has(id)) {
      covered.add(id);
      out.push({ id });
    }
  }
  return out;
}

/** The single writer for direct Memory exposure, including authorized reads of derived originals. */
export function addDirectMemoryExposure(doc: MemoryExposure, root: string, refs: readonly MemoryExposureRef[], ids: readonly string[] = []): void {
  const incoming = mergeUnique(ids, refs.map(ref => ref.id));
  if (incoming.length) doc.byRoot[root] = mergeUnique(doc.byRoot[root], incoming);
  if (refs.length) {
    doc.refsByRoot ??= {};
    doc.refsByRoot[root] = mergeExposureRefs(doc.refsByRoot[root], refs);
  }
}

/** Durably record memory provenance, local forget events, or compaction summary taint on the conversation. */
export async function recordMemoryExposure(
  harness: Harness | undefined,
  conversationId: ConversationId,
  context: Context,
  update: {
    root?: string;
    directIds?: readonly string[];
    directRefs?: readonly MemoryExposureRef[];
    listedIds?: readonly string[];
    listedRefs?: readonly MemoryExposureRef[];
    known?: readonly RedactedMemory[];
    forgottenId?: string;
    summaryTaint?: { digest: string; memoryIds: readonly string[]; memoryRefs?: readonly MemoryExposureRef[]; boundaryRoot?: string };
    summaryBoundaryOnly?: { digest: string; boundaryRoot: string };
  },
): Promise<void> {
  if (!harness) return;
  const incomingDirectIds = mergeUnique(update.directIds, (update.directRefs ?? []).map((r) => r.id));
  const incomingListedIds = mergeUnique(update.listedIds, (update.listedRefs ?? []).map((r) => r.id));
  const hasDirect = Boolean(update.root && (incomingDirectIds.length || update.directRefs?.length));
  const hasListed = Boolean(update.root && (incomingListedIds.length || update.listedRefs?.length));
  const hasKnown = Boolean(update.known?.length);
  const hasForgotten = Boolean(update.forgottenId);
  const hasSummary = Boolean(update.summaryTaint);
  const hasBoundaryOnly = Boolean(update.summaryBoundaryOnly?.digest && update.summaryBoundaryOnly.boundaryRoot);
  if (!hasDirect && !hasListed && !hasKnown && !hasForgotten && !hasSummary && !hasBoundaryOnly) return;
  try {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(MemoryExposureDoc, conversationId);
      if (hasDirect && update.root) {
        addDirectMemoryExposure(doc, update.root, update.directRefs ?? [], incomingDirectIds);
      }
      if (hasListed && update.root) {
        if (incomingListedIds.length) {
          doc.listedByRoot[update.root] = mergeUnique(doc.listedByRoot[update.root], incomingListedIds);
        }
        if (update.listedRefs?.length) {
          doc.listedRefsByRoot ??= {};
          doc.listedRefsByRoot[update.root] = mergeExposureRefs(doc.listedRefsByRoot[update.root], update.listedRefs);
        }
      }
      if (hasKnown) {
        for (const item of update.known!) {
          if (!item.id) continue;
          const prev = doc.known[item.id];
          const history: Record<string, { text: string; headline?: string }> = { ...(prev?.history ?? {}) };
          if (prev?.content_digest && prev.text && !history[prev.content_digest]) {
            history[prev.content_digest] = { text: prev.text, ...(prev.headline ? { headline: prev.headline } : {}) };
          }
          if (item.content_digest && (item.text || item.headline)) {
            const prevHist = history[item.content_digest];
            const nextText = item.text && item.text.length >= (prevHist?.text.length ?? 0) ? item.text : (prevHist?.text ?? item.text ?? "");
            history[item.content_digest] = {
              text: nextText,
              ...(item.headline || prevHist?.headline ? { headline: item.headline ?? prevHist?.headline } : {}),
            };
          }
          const sameDigest = Boolean(item.content_digest && prev?.content_digest && item.content_digest === prev.content_digest);
          const nextText = item.content_digest && !sameDigest && item.text
            ? item.text
            : item.text && item.text.length >= (prev?.text.length ?? 0)
              ? item.text
              : (prev?.text ?? item.text ?? "");
          doc.known[item.id] = {
            id: item.id,
            text: nextText,
            ...(item.headline || prev?.headline ? { headline: item.headline ?? prev?.headline } : {}),
            ...(item.version !== undefined ? { version: item.version } : prev?.version !== undefined ? { version: prev.version } : {}),
            ...(item.content_digest ? { content_digest: item.content_digest } : prev?.content_digest ? { content_digest: prev.content_digest } : {}),
            ...(Object.keys(history).length ? { history } : {}),
          };
        }
      }
      if (update.forgottenId) {
        doc.forgotten = mergeUnique(doc.forgotten, [update.forgottenId]);
      }
      if (update.summaryTaint) {
        const summaryIds = mergeUnique(update.summaryTaint.memoryIds, (update.summaryTaint.memoryRefs ?? []).map((r) => r.id));
        doc.summaryTaint[update.summaryTaint.digest] = summaryIds;
        if (update.summaryTaint.memoryRefs) {
          doc.summaryRefs ??= {};
          doc.summaryRefs[update.summaryTaint.digest] = mergeExposureRefs([], update.summaryTaint.memoryRefs);
        }
        if (update.summaryTaint.boundaryRoot) {
          doc.summaryBoundaryRoot ??= {};
          doc.summaryBoundaryRoot[update.summaryTaint.digest] = update.summaryTaint.boundaryRoot;
        }
      }
      if (update.summaryBoundaryOnly?.digest && update.summaryBoundaryOnly.boundaryRoot) {
        doc.summaryBoundaryRoot ??= {};
        doc.summaryBoundaryRoot[update.summaryBoundaryOnly.digest] = update.summaryBoundaryOnly.boundaryRoot;
      }
    }, context);
  } catch (error) {
    log.warn("memory exposure record failed", errorFields(error));
  }
}

/**
 * Crash-safe replay of durable Engine `memory_exposure_receipts` into Harness `MemoryExposureDoc`.
 * Idempotently commits all pending receipts into `MemoryExposureDoc` first, then acknowledges ONLY those committed
 * receipt IDs to the Engine. Safe to invoke on Studio startup, immediately after writes/adoptions, and right before
 * `beforeRequest` / compaction / episode sanitization.
 */
/** Reconstruct legacy exposures from native, successful Work receipts and exact publication identities. */
async function restoreLegacyWorkExposures(harness: Harness, id: ConversationId, context: Context): Promise<void> {
  const existing = await harness.snapshot(MemoryExposureDoc, id, context);
  if (existing?.workReadsBound) return;
  const conversation = await harness.conversation(id, context);
  if (!conversation) return;
  const entries = (await conversation.context(context)).entries;
  const legacyReads = new Map<string, Set<string>>();
  let root = "";
  for (const entry of entries) {
    if (entry.kind === "raqs.user" || entry.kind === "raqs.round" || entry.kind === "raqs.work-report") {
      root = (entry.data as { root?: string } | undefined)?.root ?? "";
    }
    if (!root) continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "toolResult" || message.isError || !["work_result", "output_read"].includes(message.toolName)) continue;
      const ref = (message.details as { evidence_ref?: unknown } | undefined)?.evidence_ref;
      if (typeof ref !== "string" || !(parseWorkFileRef(ref) ?? parseWorkResultRef(ref))) continue;
      const used = legacyReads.get(root) ?? new Set<string>();
      used.add(ref);
      legacyReads.set(root, used);
    }
  }
  await harness.commit(async tx => {
    const doc = await tx.doc(MemoryExposureDoc, id);
    if (doc.workReadsBound) return;
    for (const [turn, references] of legacyReads) {
      for (const reference of references) {
        const ref = (parseWorkFileRef(reference) ?? parseWorkResultRef(reference))!;
        let publication;
        try {
          publication = await readWorkResultInTx(tx, ref.owner, ref.entry, ref.unit);
        } catch (error) {
          if (error instanceof RequestError) continue;
          throw error;
        }
        const child = parseConversationId(publication.conversation);
        if (child === undefined) continue;
        const recipientBinding = await tx.doc(BindingDoc, id);
        const childBinding = await tx.doc(BindingDoc, child);
        const recipientScopes = scopesOf(recipientBinding);
        const childScopes = scopesOf(childBinding);
        const crossScope = JSON.stringify(childScopes) !== JSON.stringify(recipientScopes);
        let supplied: MemoryExposureRef[];
        if (publication.memoryRefs) {
          if (crossScope) {
            // W3-RQ5-P2-02: Partition pre-rev5 unscoped publication.memoryRefs between delegated parent refs and
            // child-originated refs so parent agent-scoped memories are never falsely stamped with childScopes.
            const childInfo = await tx.doc(UnitInfoDoc, child);
            const parentId = childInfo.parent ? parseConversationId(childInfo.parent) : undefined;
            const parentBind = parentId !== undefined ? await tx.doc(BindingDoc, parentId) : undefined;
            const parentScopes = parentBind ? scopesOf(parentBind) : recipientScopes;
            const delegKeys = new Set(
              (childInfo.delegationMemoryRefs ?? []).map((r) => `${r.id}|${r.version ?? ""}|${r.content_digest ?? ""}`),
            );
            const delegIds = new Set((childInfo.delegationMemoryRefs ?? []).map((r) => r.id));
            supplied = publication.memoryRefs.map((r) => {
              if (r.originScopes?.length) return r;
              const k = `${r.id}|${r.version ?? ""}|${r.content_digest ?? ""}`;
              const isDelegated = delegKeys.has(k) || delegIds.has(r.id);
              return { ...r, originScopes: isDelegated ? parentScopes : childScopes };
            });
          } else {
            supplied = publication.memoryRefs;
          }
        } else {
          supplied = await legacyPublicationRefs(tx, child, recipientScopes);
        }
        addDirectMemoryExposure(doc, turn, supplied);
      }
    }
    doc.workReadsBound = true;
  }, context);
}

async function legacyPublicationRefs(
  tx: Tx,
  child: ConversationId,
  recipientScopes?: [string, string][],
): Promise<MemoryExposureRef[]> {
  const [info, exposure, childBinding] = await Promise.all([
    tx.doc(UnitInfoDoc, child),
    tx.doc(MemoryExposureDoc, child),
    tx.doc(BindingDoc, child),
  ]);
  const childScopes = scopesOf(childBinding);
  const parentId = info.parent ? parseConversationId(info.parent) : undefined;
  const parentBinding = parentId !== undefined ? await tx.doc(BindingDoc, parentId) : undefined;
  const parentScopes = parentBinding ? scopesOf(parentBinding) : recipientScopes;
  const rawDirect = workMemoryRefs([], exposure);
  const rawDeleg = info.delegationMemoryRefs ?? [];
  const stampedDirect =
    parentScopes && JSON.stringify(childScopes) !== JSON.stringify(parentScopes)
      ? rawDirect.map((r) => (r.originScopes?.length ? r : { ...r, originScopes: childScopes }))
      : rawDirect;
  const stampedDeleg =
    parentScopes && JSON.stringify(childScopes) !== JSON.stringify(parentScopes)
      ? rawDeleg.map((r) => (r.originScopes?.length ? r : { ...r, originScopes: parentScopes }))
      : rawDeleg;
  return mergeExposureRefs(stampedDirect, stampedDeleg);
}

export async function replayPendingExposureReceipts(
  engine: EngineClient | undefined,
  harness: Harness | undefined,
  context: Context,
  conversation?: string,
): Promise<number> {
  if (!harness) return 0;
  const local = conversation ? parseConversationId(conversation) : undefined;
  if (local !== undefined) await restoreLegacyWorkExposures(harness, local, context);
  if (!engine || typeof engine.pendingExposureReceipts !== "function") return 0;
  const convsSnap = await harness.snapshot(ConversationsDoc, context);
  const convItems = convsSnap?.items;

  // Resolve local conversation id (or Engine UID) to the durable Engine query key(s).
  const queryKeys: (string | undefined)[] = [];
  if (conversation) {
    const trimmed = conversation.trim();
    const directEntry = convItems?.[trimmed];
    if (directEntry) {
      queryKeys.push(conversationEngineKey(directEntry, trimmed));
    } else {
      queryKeys.push(trimmed);
    }
  } else {
    queryKeys.push(undefined);
  }

  let totalAcked = 0;
  for (const queryKey of queryKeys) {
    let receipts;
    let engineInstanceId: string | undefined;
    try {
      const fetched = await engine.pendingExposureReceipts(queryKey, 200, AbortSignal.timeout(TIMEOUT_MS));
      receipts = fetched.receipts;
      engineInstanceId = fetched.engine_instance_id;
    } catch (error) {
      log.warn("pending exposure receipt fetch failed", errorFields(error));
      continue;
    }
    if (!receipts.length) continue;

    const byConv = new Map<string, typeof receipts>();
    for (const receipt of receipts) {
      const list = byConv.get(receipt.conversation) ?? [];
      list.push(receipt);
      byConv.set(receipt.conversation, list);
    }

    const ackIds: number[] = [];
    for (const [engineConvKey, group] of byConv) {
      const resolved = resolveLocalConversation(convItems, engineConvKey);
      if (!resolved) {
        // Belongs to another Studio DB sharing this Engine, a deleted conversation, or a synthetic external seed:
        // NEVER apply to a local conversation and NEVER steal/ack another Studio's receipts!
        if (queryKey !== undefined && !engineConvKey.startsWith("conv-") && parseConversationId(engineConvKey) === undefined) {
          for (const item of group) ackIds.push(item.id);
        }
        continue;
      }
      const { convId } = resolved;
      const existingConv = await harness.conversation(convId, context).catch(() => undefined);
      if (!existingConv) continue;
      try {
        await harness.commit(async (tx) => {
          const doc = await tx.doc(MemoryExposureDoc, convId);
          doc.refsByRoot ??= {};
          for (const item of group) {
            if (!item.root || !item.memory_id) continue;
            const ref: MemoryExposureRef = {
              id: item.memory_id,
              ...(item.version !== undefined ? { version: item.version } : {}),
              ...(item.content_digest ? { content_digest: item.content_digest } : {}),
            };
            doc.byRoot[item.root] = mergeUnique(doc.byRoot[item.root], [item.memory_id]);
            doc.refsByRoot[item.root] = mergeExposureRefs(doc.refsByRoot[item.root], [ref]);
            const prev = doc.known[item.memory_id];
            const history: Record<string, { text: string; headline?: string }> = { ...(prev?.history ?? {}) };
            if (prev?.content_digest && prev.text && !history[prev.content_digest]) {
              history[prev.content_digest] = { text: prev.text, ...(prev.headline ? { headline: prev.headline } : {}) };
            }
            if (item.content_digest && item.text) {
              const prevHist = history[item.content_digest];
              history[item.content_digest] = {
                text: item.text.length >= (prevHist?.text.length ?? 0) ? item.text : (prevHist?.text ?? item.text),
                ...(prevHist?.headline ? { headline: prevHist.headline } : {}),
              };
            }
            doc.known[item.memory_id] = {
              id: item.memory_id,
              text: item.text || prev?.text || "",
              ...(prev?.headline ? { headline: prev.headline } : {}),
              ...(item.version !== undefined ? { version: item.version } : prev?.version !== undefined ? { version: prev.version } : {}),
              ...(item.content_digest ? { content_digest: item.content_digest } : prev?.content_digest ? { content_digest: prev.content_digest } : {}),
              ...(Object.keys(history).length ? { history } : {}),
            };
          }
        }, context);
        for (const item of group) ackIds.push(item.id);
      } catch (error) {
        log.warn("pending exposure receipt replay commit failed", { conversation: engineConvKey, ...errorFields(error) });
      }
    }

    if (ackIds.length) {
      try {
        await engine.ackExposureReceipts(ackIds, engineInstanceId);
        totalAcked += ackIds.length;
      } catch (error) {
        log.warn("exposure receipt ack failed (safe: replay is idempotent)", errorFields(error));
      }
    }
  }
  return totalAcked;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function flexiblePhraseRegex(phrase: string): RegExp {
  const tokens = phrase.trim().split(/\s+/).filter(Boolean).map(escapeRegex);
  return new RegExp(tokens.join("\\s+"), "gi");
}

function redactionMatchers(entries: readonly RedactedMemory[]): RegExp[] {
  const phrases: string[] = [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const text = entry.text.trim();
    if (text.length >= 8) {
      const key = text.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        phrases.push(text);
      }
    }
    const head = (entry.headline ?? "").trim();
    if (head.length >= 16) {
      const key = head.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        phrases.push(head);
      }
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (id && !entry.idStillActive && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  phrases.sort((a, b) => b.length - a.length);
  return [
    ...phrases.map(flexiblePhraseRegex),
    ...ids.map((id) => new RegExp(escapeRegex(id), "g")),
  ];
}

/** Scrub withdrawn (or recall-disabled) memory ids, verbatim texts, and headlines out of derived text/transcripts. */
export function redactMemoryText(text: string, entries: readonly RedactedMemory[], marker = "[withdrawn memory omitted]"): string {
  if (!text || !entries.length) return text;
  let out = text;
  for (const pattern of redactionMatchers(entries)) out = out.replace(pattern, marker);
  return out;
}

export function containsMemoryEntry(text: string, entries: readonly RedactedMemory[]): boolean {
  if (!text || !entries.length) return false;
  return redactionMatchers(entries).some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

const GENERIC_ACRONYMS = new Set(["THE", "AND", "FOR", "NOT", "ALL", "USE", "USD", "RMB", "CNY", "HKD", "CSI", "ETF", "API", "SQL", "CSV", "PDF", "UTC", "ISO"]);

/** Tier-2 cue matcher for passively listed background recall index entries (never directly opened or fetched via tool):
 *  catches exact text/headline matches plus distinctive numeric/acronym/code cues without falsely tainting unrelated turns. */
export function distinctiveCueMatches(text: string, entries: readonly RedactedMemory[]): boolean {
  if (!text || !entries.length) return false;
  if (containsMemoryEntry(text, entries)) return true;
  for (const entry of entries) {
    const source = `${entry.text} ${entry.headline ?? ""}`;
    // Distinctive numeric tokens (>=2 digits or decimals like 45, 7.4, 1.38) checked with digit boundaries so CJK ("45天回看") matches!
    for (const num of source.match(/\d+(?:\.\d+)?/g) ?? []) {
      if (num.length < 2) continue;
      if (new RegExp(`(?<!\\d)${escapeRegex(num)}(?!\\d)`).test(text)) return true;
    }
    // Distinctive acronyms (>=3 uppercase letters, e.g. SUE) or code-like tokens with underscore/digits (e.g. cobalt_secret_42)
    for (const code of source.match(/\b[A-Za-z][A-Za-z0-9_-]*[_][A-Za-z0-9_-]+\b/g) ?? []) {
      if (text.includes(code)) return true;
    }
    for (const acro of source.match(/\b[A-Z]{3,}\b/g) ?? []) {
      if (GENERIC_ACRONYMS.has(acro)) continue;
      if (new RegExp(`(?<![A-Za-z])${escapeRegex(acro)}(?![A-Za-z])`).test(text)) return true;
    }
  }
  return false;
}

export type ExposureValidityOptions = {
  enabled: boolean;
  entries: readonly RedactedMemory[];
  lookupFailed?: boolean;
  exposure?: MemoryExposure;
  currentReadable?: Record<string, CurrentReadableMemory>;
  hadContentChangeIds?: readonly string[];
  /** Optional per-origin-scope sanitization map for specialist child refs carried into parent summaries (W3-RQ2-P1-09). */
  originSanitization?: ReadonlyMap<string, MemorySanitization>;
};

/**
 * Determine whether a single historical memory exposure ref is no longer valid in the current conversation context:
 * - Outage (`lookupFailed`) or recall disabled (`!enabled`) -> invalid (fail closed).
 * - Locally forgotten (`exposure.forgotten`) -> invalid.
 * - Authoritative `currentReadable` present:
 *   - Missing from `currentReadable` -> invalid (covers BOTH retirement AND lost read scope, e.g. Alpha -> Beta move).
 *   - Has `content_digest` -> valid iff `content_digest === current.content_digest` (preserves clean history across
 *     metadata-only edits like conflict marks / folding merges, while invalidating rolled-back/superseded versions).
 *   - Legacy bare ID (no `content_digest`): valid if `version === current.version` OR the ID has never had a
 *     content change; fails closed whenever the ID had any superseded historical content version.
 * - Synthetic fallback without `currentReadable`: compares against inactive entries in `options.entries`.
 */
export function isExposureRefInvalid(ref: MemoryExposureRef, options: ExposureValidityOptions): boolean {
  if (!ref.id) return false;
  if (options.lookupFailed || !options.enabled) return true;
  if (options.exposure?.forgotten.includes(ref.id)) return true;

  if (ref.originScopes?.length && options.originSanitization) {
    const originSan = options.originSanitization.get(JSON.stringify(ref.originScopes));
    if (originSan) {
      return isExposureRefInvalid(
        { id: ref.id, ...(ref.version !== undefined ? { version: ref.version } : {}), ...(ref.content_digest ? { content_digest: ref.content_digest } : {}) },
        { ...originSan, exposure: options.exposure },
      );
    }
  }

  if (options.currentReadable !== undefined) {
    const current = options.currentReadable[ref.id];
    if (!current) return true;
    if (ref.content_digest) {
      return ref.content_digest !== current.content_digest;
    }
    if (ref.version && current.version && ref.version === current.version) {
      return false;
    }
    if (options.hadContentChangeIds?.includes(ref.id)) return true;
    return options.entries.some((entry) => !entry.active && entry.id === ref.id);
  }

  const inactive = options.entries.filter((entry) => !entry.active && entry.id === ref.id);
  if (!inactive.length) return false;
  if (ref.content_digest) {
    return inactive.some((entry) => !entry.content_digest || entry.content_digest === ref.content_digest);
  }
  return true;
}

function redactionEntriesForRef(ref: MemoryExposureRef, options: ExposureValidityOptions): RedactedMemory[] {
  const matched = options.entries.filter(
    (entry) =>
      entry.id === ref.id &&
      (!options.enabled || !entry.active) &&
      (!ref.content_digest || !entry.content_digest || entry.content_digest === ref.content_digest),
  );
  if (matched.length) return matched;
  const known = options.exposure?.known[ref.id];
  if (!known) return [];
  if (ref.content_digest && known.history?.[ref.content_digest]) {
    const hist = known.history[ref.content_digest]!;
    return [{ id: ref.id, text: hist.text, ...(hist.headline ? { headline: hist.headline } : {}), content_digest: ref.content_digest, active: false }];
  }
  return [{ id: ref.id, text: known.text, ...(known.headline ? { headline: known.headline } : {}), active: false }];
}

/** Whether a turn root (or episode request) is provenance-tainted by a withdrawn, superseded, out-of-scope, disabled, or unverified memory. */
export function isRootMemoryTainted(
  root: string | undefined,
  text: string,
  options: ExposureValidityOptions & {
    extraDirectIds?: readonly string[];
    extraDirectRefs?: readonly MemoryExposureRef[];
    extraListedRefs?: readonly MemoryExposureRef[];
    turnHadMemoryTool?: boolean;
  },
): boolean {
  const directRefs = mergeExposureRefs(
    exposureRefsForRoot(options.exposure, root, "direct"),
    options.extraDirectRefs ?? [],
  );
  const directCoveredIds = new Set(directRefs.map((ref) => ref.id));
  for (const id of options.extraDirectIds ?? []) {
    if (id && !directCoveredIds.has(id)) {
      directCoveredIds.add(id);
      directRefs.push({ id });
    }
  }
  const listedRefs = mergeExposureRefs(
    exposureRefsForRoot(options.exposure, root, "listed"),
    options.extraListedRefs ?? [],
  );

  // 1. Fail-closed on engine withdrawal lookup outage: any memory-exposed turn cannot be verified safe.
  if (options.lookupFailed) {
    return directRefs.length > 0 || listedRefs.length > 0 || Boolean(options.turnHadMemoryTool);
  }
  // 2. Recall disabled (memory_recall=off): any directly exposed or tool-touched turn, or passively-listed cue match.
  if (!options.enabled) {
    if (directRefs.length > 0 || options.turnHadMemoryTool) return true;
    if (listedRefs.length > 0) {
      const matched = listedRefs.flatMap((ref) => redactionEntriesForRef(ref, options));
      if (distinctiveCueMatches(text, matched)) return true;
    }
    return false;
  }
  // 3. Version- & read-scope-aware check: any invalid direct exposure (unconditional — defeats ALL paraphrases/translations!)
  //    or invalid passively-listed exposure whose distinctive cues appear in the turn.
  for (const ref of directRefs) {
    if (isExposureRefInvalid(ref, options)) return true;
  }
  const invalidListed = listedRefs.filter((ref) => isExposureRefInvalid(ref, options));
  if (invalidListed.length) {
    const matched = invalidListed.flatMap((ref) => redactionEntriesForRef(ref, options));
    if (distinctiveCueMatches(text, matched)) return true;
  }
  return false;
}

function hasAnyExposure(exposure: MemoryExposure | undefined): boolean {
  if (!exposure) return false;
  return (
    Object.values(exposure.byRoot).some((ids) => ids.length > 0) ||
    Object.values(exposure.refsByRoot ?? {}).some((refs) => refs.length > 0) ||
    Object.values(exposure.listedByRoot).some((ids) => ids.length > 0) ||
    Object.values(exposure.listedRefsByRoot ?? {}).some((refs) => refs.length > 0) ||
    exposure.forgotten.length > 0 ||
    Object.keys(exposure.summaryTaint).some((k) => (exposure.summaryTaint[k]?.length ?? 0) > 0) ||
    Object.keys(exposure.summaryRefs ?? {}).some((k) => (exposure.summaryRefs?.[k]?.length ?? 0) > 0)
  );
}

export function allExposureIds(exposure: MemoryExposure | undefined): Set<string> {
  const ids = new Set<string>();
  if (!exposure) return ids;
  for (const id of Object.keys(exposure.known)) if (id) ids.add(id);
  for (const id of exposure.forgotten) if (id) ids.add(id);
  for (const list of Object.values(exposure.byRoot)) for (const id of list) if (id) ids.add(id);
  for (const list of Object.values(exposure.refsByRoot ?? {})) for (const ref of list) if (ref.id) ids.add(ref.id);
  for (const list of Object.values(exposure.listedByRoot)) for (const id of list) if (id) ids.add(id);
  for (const list of Object.values(exposure.listedRefsByRoot ?? {})) for (const ref of list) if (ref.id) ids.add(ref.id);
  for (const list of Object.values(exposure.summaryTaint)) for (const id of list) if (id) ids.add(id);
  for (const list of Object.values(exposure.summaryRefs ?? {})) for (const ref of list) if (ref.id) ids.add(ref.id);
  return ids;
}

function anyConversationMemoryInvalid(exposure: MemoryExposure | undefined, options: ExposureValidityOptions): boolean {
  if (!exposure) return false;
  if (exposure.forgotten.length > 0) return true;
  for (const root of new Set([...Object.keys(exposure.byRoot), ...Object.keys(exposure.refsByRoot ?? {})])) {
    if (exposureRefsForRoot(exposure, root, "direct").some((ref) => isExposureRefInvalid(ref, options))) return true;
  }
  for (const root of new Set([...Object.keys(exposure.listedByRoot), ...Object.keys(exposure.listedRefsByRoot ?? {})])) {
    if (exposureRefsForRoot(exposure, root, "listed").some((ref) => isExposureRefInvalid(ref, options))) return true;
  }
  for (const digest of new Set([...Object.keys(exposure.summaryTaint), ...Object.keys(exposure.summaryRefs ?? {})])) {
    if ((exposureRefsForSummary(exposure, digest) ?? []).some((ref) => isExposureRefInvalid(ref, options))) return true;
  }
  return false;
}

function redactJsonValue(
  value: unknown,
  entries: readonly RedactedMemory[],
  marker: string,
  hideAll: boolean,
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = hideAll ? marker : redactMemoryText(value, entries, marker);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const res = redactJsonValue(item, entries, marker, hideAll);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value as JsonObject)) {
      const res = redactJsonValue(item, entries, marker, hideAll);
      if (res.changed) changed = true;
      out[key] = res.value as JsonObject[string];
    }
    return { value: changed ? out : value, changed };
  }
  if (hideAll && value !== null && value !== undefined) {
    return { value: marker, changed: true };
  }
  return { value, changed: false };
}

function redactArgs(args: JsonObject, entries: readonly RedactedMemory[], marker: string, hideAll: boolean): { args: JsonObject; changed: boolean } {
  const res = redactJsonValue(args, entries, marker, hideAll);
  return { args: res.changed ? (res.value as JsonObject) : args, changed: res.changed };
}

function safeJsonText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function isDerivedUserMessage(text: string): "compaction" | "restart" | null {
  if (text.startsWith("The conversation history before this point was compacted into the following summary:")) return "compaction";
  if (
    text.startsWith("The user restarted this conversation because its latest part went off track.") ||
    text.startsWith("The earlier context of this conversation was cleared at the user's request")
  ) {
    return "restart";
  }
  return null;
}

function messageTextOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/**
 * Hard-penetration message sanitizer for same-conversation continuation, compaction, and episode handoffs:
 * - Fail-closed when `lookupFailed === true`: omits historical memory/episode tool outputs, quarantines memory-exposed
 *   assistant replies, thinking blocks, tool call arguments (for ALL tools, not just memory tools), tool results, and
 *   tainted summaries while preserving original persisted records and provably memory-free clean turns verbatim.
 * - Provenance-based quarantine: any turn exposed to a withdrawn (or disabled) memory has its assistant reply, tool
 *   call arguments, and tool results omitted even when the assistant paraphrased or translated the memory (e.g.
 *   "45 calendar days" -> "最近约六周发布的卖方预期" inside a `write` call).
 * - Never alters the latest user message (what the user says now wins).
 */
/** Identify child Work units whose delegated or direct memory provenance is no longer valid under `options`,
 *  so their derived `raqs.work-report` messages cannot leak withdrawn/paraphrased memories back to the parent LLM or TurnGuard. */
/** Sources available to a Work assignment and its answer. Older reports use the unit's durable exposure history. */
export function workMemoryRefs(
  delegated: readonly MemoryExposureRef[] | undefined,
  exposure: MemoryExposure | undefined,
  root?: string,
): MemoryExposureRef[] {
  const roots = root ? [root] : new Set([...Object.keys(exposure?.byRoot ?? {}), ...Object.keys(exposure?.refsByRoot ?? {})]);
  return mergeExposureRefs(delegated, [...roots].flatMap(item => exposureRefsForRoot(exposure, item, "direct")));
}

/**
 * Compute Work unit names (`u1`, `u2`, ...) AND Plan IDs (`p1`, `p2`, ...) in `parentConvId` whose delivered reports,
 * step outcomes, goals, or unit summaries are tainted by withdrawn, superseded, out-of-scope, disabled, or unverified
 * memories — closing cross-module leakage through `raqs.work-report`, `[Plan pN, ...]`, and `[Work units ...]`.
 */
export async function computeTaintedDerivedArtifacts(
  read: DocumentReader | undefined,
  parentConvId: ConversationId | undefined,
  options: ExposureValidityOptions,
  context: Context,
  engine?: EngineClient,
  visited: Set<string> = new Set(),
): Promise<{
  taintedUnitNames?: ReadonlySet<string>;
  taintedPlanIds?: ReadonlySet<string>;
  taintedStudyIds?: ReadonlySet<string>;
  taintedRoots?: ReadonlySet<string>;
}> {
  if (!read || parentConvId === undefined) return {};
  const convKey = String(parentConvId);
  if (visited.has(convKey)) return {};
  visited.add(convKey);
  const [parentBinding, workDoc, planDoc] = await Promise.all([
    read.snapshot(BindingDoc, parentConvId, context),
    read.snapshot(WorkDoc, parentConvId, context),
    read.snapshot(PlanDoc, parentConvId, context),
  ]);
  const taintedUnits = new Set<string>();
  const taintedPlans = new Set<string>();
  const taintedStudies = new Set<string>();
  const taintedRoots = new Set<string>();
  const parentScopeKey = JSON.stringify(scopesOf(parentBinding));

  const unitEntries = Object.entries(workDoc?.units ?? {});
  if (unitEntries.length) {
    await Promise.all(
      unitEntries.map(async ([unitName, record]) => {
        const childId = parseConversationId(record.conversation);
        let delegatedRefs: MemoryExposureRef[] = [];
        let childDirectRefs: MemoryExposureRef[] = [];
        let unitExposure: MemoryExposure | undefined;
        let childBinding: Binding | undefined;
        let unitRoot: string | undefined;
        if (childId !== undefined) {
          const [unitInfo, childExp, cBind] = await Promise.all([
            read.snapshot(UnitInfoDoc, childId, context),
            read.snapshot(MemoryExposureDoc, childId, context),
            read.snapshot(BindingDoc, childId, context),
          ]);
          unitExposure = childExp;
          childBinding = cBind;
          unitRoot = unitInfo?.started ?? unitInfo?.root;
          delegatedRefs = [...(unitInfo?.delegationMemoryRefs ?? [])];
          childDirectRefs = workMemoryRefs(undefined, unitExposure);
        }
        // W3-RQ-M03 / W3-RQ7-P1-06: Validate delegated refs against parent's scopes AND resolved foreign originScopes
        // (eliminating false-positive taint on active cross-origin delegated memories), and validate each specialist child
        // unit's OWN direct exposures strictly against that child's own effective readable scopes.
        let delegatedOptions: ExposureValidityOptions = { ...options, exposure: unitExposure ?? options.exposure };
        if (delegatedRefs.length > 0 && !options.lookupFailed && options.enabled && engine) {
          const delegatedOriginMap = new Map<string, MemorySanitization>(options.originSanitization ?? []);
          if (!delegatedOriginMap.has(parentScopeKey) && (options.currentReadable !== undefined || options.entries.length > 0)) {
            delegatedOriginMap.set(parentScopeKey, {
              enabled: options.enabled,
              entries: [...options.entries],
              lookupFailed: Boolean(options.lookupFailed),
              ...(options.currentReadable !== undefined ? { currentReadable: options.currentReadable } : {}),
              ...(options.hadContentChangeIds !== undefined ? { hadContentChangeIds: [...options.hadContentChangeIds] } : {}),
            });
          }
          const resolvedDelegatedOrigins = await resolveOriginSanitizations(
            engine,
            parentBinding,
            options.enabled,
            unitExposure ?? options.exposure,
            delegatedRefs,
          );
          for (const [k, v] of resolvedDelegatedOrigins) {
            if (!delegatedOriginMap.has(k)) delegatedOriginMap.set(k, v);
          }
          if (delegatedOriginMap.size) {
            delegatedOptions = { ...delegatedOptions, originSanitization: delegatedOriginMap };
          }
        }
        const delegatedTainted =
          delegatedRefs.length > 0 &&
          (options.lookupFailed || !options.enabled || delegatedRefs.some((ref) => isExposureRefInvalid(ref, delegatedOptions)));

        let childDirectTainted = false;
        let childEffectiveOpts: ExposureValidityOptions = delegatedOptions;
        if (childDirectRefs.length > 0 || childId !== undefined) {
          if (options.lookupFailed || !options.enabled) {
            if (childDirectRefs.length > 0) childDirectTainted = true;
          } else {
            // W3-RQ3-P1-08: Pin project scope strictly to parentBinding.project (only allowing specialist agent-node
            // scope elevation, never stale foreign project elevation after move()).
            const childScopes = pinnedSpecialistScopes(childBinding, parentBinding);
            const sameScopeAsParent = !childBinding || JSON.stringify(childScopes) === parentScopeKey;
            if (sameScopeAsParent) {
              childEffectiveOpts = delegatedOptions;
              if (childDirectRefs.length > 0) {
                childDirectTainted = childDirectRefs.some((ref) => isExposureRefInvalid(ref, delegatedOptions));
              }
            } else if (engine) {
              const childSan = await fetchMemorySanitization(engine, childScopes, options.enabled, unitExposure);
              const childOriginMap = new Map<string, MemorySanitization>(options.originSanitization ?? []);
              // Parent's own sanitization covers parent-originated refs stamped with parent scopes inside child's refsByRoot.
              if (options.currentReadable !== undefined || options.entries.length > 0) {
                childOriginMap.set(parentScopeKey, {
                  enabled: options.enabled,
                  entries: [...options.entries],
                  lookupFailed: Boolean(options.lookupFailed),
                  ...(options.currentReadable !== undefined ? { currentReadable: options.currentReadable } : {}),
                  ...(options.hadContentChangeIds !== undefined ? { hadContentChangeIds: [...options.hadContentChangeIds] } : {}),
                });
              }
              for (const ref of childDirectRefs) {
                if (!ref.originScopes?.length) continue;
                const rk = JSON.stringify(ref.originScopes);
                if (rk === JSON.stringify(childScopes) || childOriginMap.has(rk)) continue;
                const pinnedOrigin = pinScopesToProject(ref.originScopes, parentBinding?.project);
                const pinnedKey = JSON.stringify(pinnedOrigin);
                if (pinnedKey === parentScopeKey && childOriginMap.has(parentScopeKey)) {
                  childOriginMap.set(rk, childOriginMap.get(parentScopeKey)!);
                } else {
                  childOriginMap.set(rk, await fetchMemorySanitization(engine, pinnedOrigin, options.enabled, unitExposure));
                }
              }
              childEffectiveOpts = {
                ...childSan,
                exposure: unitExposure,
                ...(childOriginMap.size ? { originSanitization: childOriginMap } : {}),
              };
              if (childDirectRefs.length > 0) {
                childDirectTainted =
                  childSan.lookupFailed || childDirectRefs.some((ref) => isExposureRefInvalid(ref, childEffectiveOpts));
              }
            } else {
              // Synthetic no-engine fallback for distinct specialist unit scope: avoid falsely rejecting specialist's
              // own active agent/subtree memories just because parent's currentReadable omits them.
              childEffectiveOpts = {
                enabled: options.enabled,
                entries: options.entries,
                lookupFailed: options.lookupFailed,
                exposure: unitExposure,
                ...(options.originSanitization ? { originSanitization: options.originSanitization } : {}),
              };
              if (childDirectRefs.length > 0) {
                childDirectTainted = childDirectRefs.some((ref) => isExposureRefInvalid(ref, childEffectiveOpts));
              }
            }
          }
        }
        // W3-RQ5-P1-07: Recurse across nested grandchild/Team-member WorkDocs (cycle-guarded) so withdrawn memories
        // inside nested specialist or Team member units propagate cleanly up to the parent unit/plan/study!
        let descendantTainted = false;
        if (childId !== undefined && !visited.has(String(childId))) {
          const subDerived = await computeTaintedDerivedArtifacts(
            read,
            childId,
            childEffectiveOpts,
            context,
            engine,
            visited,
          );
          if (
            (subDerived.taintedUnitNames?.size ?? 0) > 0 ||
            (subDerived.taintedPlanIds?.size ?? 0) > 0 ||
            (subDerived.taintedStudyIds?.size ?? 0) > 0
          ) {
            descendantTainted = true;
            for (const sid of subDerived.taintedStudyIds ?? []) taintedStudies.add(sid);
          }
        }
        const refTainted = delegatedTainted || childDirectTainted || descendantTainted;
        const linkedPlanRoot = record.plan ? planDoc?.plans[record.plan]?.root : undefined;
        const rootTainted =
          Boolean(linkedPlanRoot) &&
          isRootMemoryTainted(linkedPlanRoot, `${record.title ?? ""} ${record.summary ?? ""}`, options);
        if (refTainted || rootTainted) {
          taintedUnits.add(unitName);
          if (record.plan) taintedPlans.add(record.plan);
          if (record.studyId) taintedStudies.add(record.studyId);
          if (unitRoot) taintedRoots.add(unitRoot);
          if (linkedPlanRoot) taintedRoots.add(linkedPlanRoot);
        }
      }),
    );
  }

  const handleMatchesTaintedUnit = (ref: string | undefined, unitNames: ReadonlySet<string>): boolean => {
    if (!ref || !unitNames.size) return false;
    const trimmed = ref.trim();
    if (!trimmed) return false;
    let stripped = trimmed;
    for (let i = 0; i < 6; i += 1) {
      const next = stripped.replace(/^(?:\.\.?\/)+/, "").replace(/^(?:file|output|unit|study|comparison|dataset|factor|strategy):(?:\/\/)?\s*/i, "").trim();
      if (next === stripped) break;
      stripped = next;
    }
    const bare = stripped.split(/:(?=\/)|\[/)[0]!.trim();
    const wMatch = /^work:\s*[^/\s@]+\/([^@/\s#]+)/i.exec(bare);
    if (wMatch?.[1] && unitNames.has(wMatch[1])) return true;
    if (unitNames.has(bare)) return true;
    const atMatch = /^(?:[^/\s@]+\/)?(u[1-9][0-9]*)@/i.exec(bare);
    if (atMatch?.[1] && unitNames.has(atMatch[1].toLowerCase())) return true;
    return false;
  };

  const planReferencesTaintedUnit = (plan: Plan, unitNames: ReadonlySet<string>): boolean => {
    if (!unitNames.size) return false;
    for (const step of plan.steps) {
      if (step.delivery) {
        if (step.delivery.evidence.some((e) => handleMatchesTaintedUnit(e, unitNames))) return true;
        if ((step.delivery.items ?? []).some((it) => (it.sourceUnit && unitNames.has(it.sourceUnit)) || handleMatchesTaintedUnit(it.ref, unitNames))) return true;
      }
    }
    return false;
  };

  // Detect any invalidated root on this conversation (covers owner Turn-2 paraphrases updating a Turn-1 plan: W3-RQ9-P1-02).
  const allExpRoots = new Set([
    ...Object.keys(options.exposure?.byRoot ?? {}),
    ...Object.keys(options.exposure?.refsByRoot ?? {}),
    ...Object.keys(options.exposure?.listedByRoot ?? {}),
    ...Object.keys(options.exposure?.listedRefsByRoot ?? {}),
  ]);
  const invalidatedRoots = new Set<string>();
  for (const r of allExpRoots) {
    if (isRootMemoryTainted(r, "", options)) {
      invalidatedRoots.add(r);
      taintedRoots.add(r);
    }
  }

  for (const [planId, plan] of Object.entries(planDoc?.plans ?? {})) {
    if (taintedPlans.has(planId)) continue;
    const planText = [
      plan.goal,
      ...plan.steps.flatMap((s) => [
        s.title,
        s.check ?? "",
        s.deliverable ?? "",
        s.dispatch?.objective ?? "",
        s.delivery?.summary ?? "",
        ...(s.produces ?? []).map((p) => p.description),
        ...(s.delivery?.items ?? []).flatMap((it) => [it.summary ?? "", ...(it.accepted ?? []).map((a) => a.condition ?? "")]),
      ]),
      ...(plan.revisions ?? []).flatMap((rev) => [rev.why, rev.request ?? ""]),
      ...Object.values(plan.issues ?? {}).flatMap((iss) => [
        iss.summary,
        iss.resolution?.why ?? "",
        ...iss.decisions.map((d) => d.why ?? ""),
      ]),
      ...(plan.finalObservations ?? []).flatMap((obs) => (Array.isArray(obs.notes) ? obs.notes : [String(obs.notes ?? "")])),
      ...(plan.acceptances ?? []).flatMap((a) => [a.conclusion, ...a.limitations]),
    ].join("\n");
    const mutatedDuringInvalidRoot =
      invalidatedRoots.size > 0 &&
      (plan.revision > 1 ||
        Boolean(plan.revisions?.length) ||
        plan.steps.some((s) => Boolean(s.delivery)) ||
        Boolean(plan.acceptances?.length));
    if (
      planReferencesTaintedUnit(plan, taintedUnits) ||
      isRootMemoryTainted(plan.root, planText, options) ||
      (mutatedDuringInvalidRoot && [...invalidatedRoots].some((r) => isRootMemoryTainted(r, planText, options)))
    ) {
      taintedPlans.add(planId);
      if (plan.root) taintedRoots.add(plan.root);
    }
  }

  return {
    ...(taintedUnits.size ? { taintedUnitNames: taintedUnits } : {}),
    ...(taintedPlans.size ? { taintedPlanIds: taintedPlans } : {}),
    ...(taintedStudies.size ? { taintedStudyIds: taintedStudies } : {}),
    ...(taintedRoots.size ? { taintedRoots } : {}),
  };
}

/** Back-compat alias returning only tainted Work unit names. */
export async function computeTaintedUnitNames(
  read: DocumentReader | undefined,
  parentConvId: ConversationId | undefined,
  options: ExposureValidityOptions,
  context: Context,
): Promise<ReadonlySet<string> | undefined> {
  return (await computeTaintedDerivedArtifacts(read, parentConvId, options, context)).taintedUnitNames;
}

/** Sanitize KeyFactsDoc items against withdrawn, superseded, out-of-scope, disabled, or unverified memories,
 * including child Work studies/roots computed by `computeTaintedDerivedArtifacts` (C4-TDD-MEM-05). */
export function sanitizeKeyFactsForMemory<T extends { id: string; root?: string; source?: string; text: string; memoryRefs?: readonly MemoryExposureRef[] }>(
  facts: readonly T[],
  options: ExposureValidityOptions & {
    taintedStudyIds?: ReadonlySet<string>;
    taintedRoots?: ReadonlySet<string>;
    taintedUnitNames?: ReadonlySet<string>;
  },
): T[] {
  const out: T[] = [];
  const mergedEntries: RedactedMemory[] = [...options.entries];
  if (options.originSanitization) {
    for (const san of options.originSanitization.values()) mergedEntries.push(...san.entries);
  }
  const targets = options.enabled ? mergedEntries.filter((entry) => !entry.active) : mergedEntries;
  const marker = options.lookupFailed
    ? "[memory omitted: withdrawal status unavailable]"
    : options.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  for (const fact of facts) {
    if (fact.source && options.taintedStudyIds?.has(fact.source)) continue;
    if (fact.root && options.taintedRoots?.has(fact.root)) continue;
    if (
      fact.memoryRefs?.length &&
      (options.lookupFailed || !options.enabled || fact.memoryRefs.some((ref) => isExposureRefInvalid(ref, options)))
    ) {
      continue;
    }
    if (isRootMemoryTainted(fact.root, fact.text, options)) continue;
    if (targets.length) {
      const cleaned = redactMemoryText(fact.text, targets, marker);
      out.push(cleaned !== fact.text ? { ...fact, text: cleaned } : fact);
    } else {
      out.push(fact);
    }
  }
  return out;
}

export function sanitizeMessagesForMemory(
  messages: readonly Message[],
  options: {
    enabled: boolean;
    entries: readonly RedactedMemory[];
    lookupFailed?: boolean;
    exposure?: MemoryExposure;
    currentReadable?: Record<string, CurrentReadableMemory>;
    hadContentChangeIds?: readonly string[];
    rootByTimestamp?: ReadonlyMap<number, string>;
    taintedEpisodeIds?: ReadonlySet<string>;
    delegationMemoryRefs?: readonly MemoryExposureRef[];
    delegationSanitization?: MemorySanitization;
    originSanitization?: ReadonlyMap<string, MemorySanitization>;
    taintedUnitNames?: ReadonlySet<string>;
    taintedPlanIds?: ReadonlySet<string>;
  },
): { messages: Message[]; changed: boolean; droppedIndices?: ReadonlySet<number> } {
  const failClosed = Boolean(options.lookupFailed);
  const delegationRefs = options.delegationMemoryRefs ?? [];
  const taintedUnits = options.taintedUnitNames;
  const taintedPlans = options.taintedPlanIds;
  const fullyWithdrawnIds = new Set<string>([
    ...options.entries.filter((entry) => !entry.active && !entry.idStillActive).map((entry) => entry.id),
    ...(options.exposure?.forgotten ?? []),
  ]);
  const validityOptions: ExposureValidityOptions = {
    enabled: options.enabled,
    entries: options.entries,
    lookupFailed: failClosed,
    exposure: options.exposure,
    currentReadable: options.currentReadable,
    hadContentChangeIds: options.hadContentChangeIds,
    ...(options.originSanitization ? { originSanitization: options.originSanitization } : {}),
  };
  // W3-RQ2-P1-08: Validate parent-originated delegationMemoryRefs against parent's owning scope when provided,
  // preventing specialist agents from falsely wiping out delegated Task briefs on active parent agent-scoped memories.
  const delegationValidity: ExposureValidityOptions = options.delegationSanitization
    ? {
        enabled: options.enabled,
        entries: options.delegationSanitization.entries,
        lookupFailed: failClosed || options.delegationSanitization.lookupFailed,
        exposure: options.exposure,
        currentReadable: options.delegationSanitization.currentReadable,
        hadContentChangeIds: options.delegationSanitization.hadContentChangeIds,
        ...(options.originSanitization ? { originSanitization: options.originSanitization } : {}),
      }
    : validityOptions;
  const delegationTainted =
    delegationRefs.length > 0 &&
    (failClosed ||
      Boolean(options.delegationSanitization?.lookupFailed) ||
      !options.enabled ||
      delegationRefs.some((ref) => isExposureRefInvalid(ref, delegationValidity)));
  if (
    options.enabled &&
    !failClosed &&
    !delegationTainted &&
    !(taintedUnits && taintedUnits.size > 0) &&
    !(taintedPlans && taintedPlans.size > 0) &&
    !options.entries.length &&
    !(options.delegationSanitization?.entries.length) &&
    !(options.originSanitization && [...options.originSanitization.values()].some((s) => s.entries.length > 0)) &&
    !fullyWithdrawnIds.size &&
    options.currentReadable === undefined &&
    !options.hadContentChangeIds?.length
  ) {
    return { messages: [...messages], changed: false };
  }
  const marker = failClosed
    ? "[memory omitted: withdrawal status unavailable]"
    : options.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  const assistantOmitted = failClosed
    ? "[Earlier assistant reply omitted because memory withdrawal status could not be verified.]"
    : options.enabled
      ? "[Earlier assistant reply omitted because it relied on a memory that has since been withdrawn.]"
      : "[Earlier assistant reply omitted because cross-conversation memory recall is turned off.]";
  const toolArgsOmitted = failClosed
    ? "[Tool arguments omitted because memory withdrawal status could not be verified.]"
    : options.enabled
      ? "[Tool arguments omitted because this turn relied on a memory that has since been withdrawn.]"
      : "[Tool arguments omitted because cross-conversation memory recall is turned off.]";
  const toolResultOmitted = failClosed
    ? "[Historical tool output omitted because memory withdrawal status could not be verified.]"
    : options.enabled
      ? "[Historical tool output omitted because this turn relied on a memory that has since been withdrawn.]"
      : "[Historical tool output omitted because cross-conversation memory recall is turned off.]";
  const allEntries: RedactedMemory[] = [...options.entries];
  if (options.delegationSanitization) allEntries.push(...options.delegationSanitization.entries);
  if (options.originSanitization) {
    for (const san of options.originSanitization.values()) allEntries.push(...san.entries);
  }
  const withdrawnOnly = allEntries.filter((entry) => !entry.active);
  // C4-TDD-MEM-06: Skip platform/derived/turn-guard/work-report user-role messages so the user's actual latest prompt is never redacted.
  const isRealUserPrompt = (message: Message): boolean => {
    if (message.role !== "user") return false;
    const text = messageTextOf(message.content);
    if (isTurnGuard(text) || isDerivedUserMessage(text)) return false;
    if (/^\[(?:Work unit|Platform|System|Plan|Memory)/i.test(text.trim())) return false;
    return true;
  };
  const realLastUserIndex = messages.findLastIndex(isRealUserPrompt);
  const lastUserIndex = realLastUserIndex >= 0 ? realLastUserIndex : messages.findLastIndex((message) => message.role === "user");
  const convHasInvalid = anyConversationMemoryInvalid(options.exposure, validityOptions);

  // Pre-scan turns to attribute each message index to its turn root, every memory ref/ID touched by tool calls in that
  // turn, and all assistant/tool text so turn-level taint covers prose, thinking, ordinary toolCall arguments, and
  // ordinary toolResult outputs uniformly from one versioned provenance source.
  type TurnScan = { root?: string; touchedIds: Set<string>; touchedRefs: MemoryExposureRef[]; listedRefs: MemoryExposureRef[]; hadMemoryTool: boolean; textParts: string[]; tainted: boolean };
  const turnInfo: TurnScan[] = [];
  const distinctTurns: TurnScan[] = [];
  let currentTurn: TurnScan = { touchedIds: new Set(), touchedRefs: [], listedRefs: [], hadMemoryTool: false, textParts: [], tainted: false };
  distinctTurns.push(currentTurn);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "user") {
      const text = messageTextOf(message.content);
      if (isTurnGuard(text)) {
        // Platform turn-guard reminders continue the same user turn; never reset root attribution.
        if (text) currentTurn.textParts.push(text);
      } else {
        const derived = isDerivedUserMessage(text);
        const boundaryRoot = derived === "compaction" ? options.exposure?.summaryBoundaryRoot?.[summaryDigest(text)] : undefined;
        const root = derived
          ? boundaryRoot
          : typeof message.timestamp === "number"
            ? options.rootByTimestamp?.get(message.timestamp)
            : undefined;
        const workReportMatch = text.match(/^\[Work unit (u\d+)\b/);
        const workReportTainted = Boolean(workReportMatch?.[1] && taintedUnits?.has(workReportMatch[1]));
        currentTurn = {
          root,
          touchedIds: new Set(),
          touchedRefs: [],
          listedRefs: [],
          hadMemoryTool: false,
          textParts: [],
          tainted: workReportTainted || (sourceOf(text) === "parent" && delegationTainted),
        };
        distinctTurns.push(currentTurn);
      }
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text" && block.text) {
          currentTurn.textParts.push(block.text);
        } else if (block.type === "thinking" && block.thinking) {
          currentTurn.textParts.push(block.thinking);
        } else if (block.type === "toolCall") {
          if (block.arguments && typeof block.arguments === "object") {
            const serialized = safeJsonText(block.arguments);
            if (serialized) currentTurn.textParts.push(serialized);
          }
          if (MEMORY_TOOL_NAMES.has(block.name) && block.name !== "memory_forget") {
            currentTurn.hadMemoryTool = true;
            const id = (block.arguments as { id?: unknown } | undefined)?.id;
            if (typeof id === "string" && id) currentTurn.touchedIds.add(id);
          }
        }
      }
    } else if (message.role === "toolResult") {
      const raw = messageTextOf(message.content);
      if (raw) currentTurn.textParts.push(raw);
      if (message.details) {
        const detailText = safeJsonText(message.details);
        if (detailText) currentTurn.textParts.push(detailText);
      }
      if (MEMORY_TOOL_NAMES.has(message.toolName) && message.toolName !== "memory_forget") {
        const details = message.details as { id?: unknown; version?: unknown; content_digest?: unknown; refs?: unknown } | undefined;
        currentTurn.hadMemoryTool = true;
        if (typeof details?.id === "string" && details.id) {
          if (typeof details.content_digest === "string" && details.content_digest) {
            currentTurn.touchedRefs.push({
              id: details.id,
              ...(typeof details.version === "string" || details.version === null ? { version: details.version } : {}),
              content_digest: details.content_digest,
            });
          } else {
            currentTurn.touchedIds.add(details.id);
          }
        }
        if (Array.isArray(details?.refs)) {
          for (const item of details.refs) {
            if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
              const refObj = item as { id: string; version?: unknown; content_digest?: unknown };
              currentTurn.touchedRefs.push({
                id: refObj.id,
                ...(typeof refObj.version === "string" || refObj.version === null ? { version: refObj.version } : {}),
                ...(typeof refObj.content_digest === "string" && refObj.content_digest ? { content_digest: refObj.content_digest } : {}),
              });
            }
          }
        }
        for (const entry of allEntries) {
          if (!entry.id) continue;
          if (!entry.idStillActive && raw.includes(entry.id)) currentTurn.touchedIds.add(entry.id);
          else if (entry.idStillActive && entry.text && raw.includes(entry.text)) {
            currentTurn.touchedRefs.push({
              id: entry.id,
              ...(entry.version !== undefined ? { version: entry.version } : {}),
              ...(entry.content_digest ? { content_digest: entry.content_digest } : {}),
            });
          }
        }
      }
    }
    turnInfo.push(currentTurn);
  }

  for (const turn of distinctTurns) {
    turn.tainted =
      turn.tainted ||
      isRootMemoryTainted(turn.root, turn.textParts.join("\n"), {
        ...validityOptions,
        extraDirectRefs: turn.touchedRefs,
        extraDirectIds: [...turn.touchedIds],
        extraListedRefs: turn.listedRefs,
        turnHadMemoryTool: turn.hadMemoryTool,
      });
  }

  // Record every toolCall id produced inside a tainted turn so its paired toolResult is always scrubbed too.
  const taintedToolCallIds = new Set<string>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !turnInfo[index]!.tainted) continue;
    for (const block of message.content) {
      if (block.type === "toolCall" && block.id) taintedToolCallIds.add(block.id);
    }
  }

  let changed = false;
  const out: Message[] = [];
  const droppedIndices = new Set<number>();

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const turn = turnInfo[index]!;

    if (message.role === "system") {
      if (typeof message.content === "string") {
        const isMemorySystem =
          message.content.startsWith("[What you remember") ||
          message.content.startsWith("[What the user said in earlier conversations") ||
          message.content.startsWith("[Methods for handing work on");
        if ((!options.enabled || failClosed) && isMemorySystem) {
          changed = true;
          droppedIndices.add(index);
          continue;
        }
        let sysContent = message.content;
        if (taintedPlans?.size && sysContent.includes("[Plan p")) {
          const blocks = sysContent.split(/(?=\[Plan p\d+\b)/);
          const nextBlocks = blocks.map((block) => {
            const match = block.match(/^\[Plan (p\d+)\b([^\]]*)\]/);
            if (!match?.[1] || !taintedPlans.has(match[1])) return block;
            const planId = match[1];
            const suffix = failClosed
              ? "omitted because memory withdrawal status could not be verified."
              : options.enabled
                ? "omitted because it relied on a memory that has since been withdrawn."
                : "omitted while cross-conversation memory recall is turned off.";
            return `[Plan ${planId} details ${suffix}]\n`;
          });
          const rebuilt = nextBlocks.join("");
          if (rebuilt !== sysContent) sysContent = rebuilt;
        }
        if (taintedUnits?.size && sysContent.startsWith("[Work units of this conversation]")) {
          const unitLines = sysContent.split("\n").map((line) => {
            const match = line.match(/^- (u\d+)\b/);
            if (!match?.[1] || !taintedUnits.has(match[1])) return line;
            const uName = match[1];
            const statusTag = line.match(/\[(running|waiting_input|paused|done|stopped|failed)[^\]]*\]/)?.[0];
            const suffix = failClosed
              ? "summary omitted because memory withdrawal status could not be verified."
              : options.enabled
                ? "summary omitted because it relied on a memory that has since been withdrawn."
                : "summary omitted while cross-conversation memory recall is turned off.";
            return `- ${uName}${statusTag ? ` ${statusTag}` : ""} [${suffix}]`;
          });
          const rebuilt = unitLines.join("\n");
          if (rebuilt !== sysContent) sysContent = rebuilt;
        }
        const next = redactMemoryText(sysContent, allEntries, marker);
        if (next !== message.content) {
          changed = true;
          out.push({ ...message, content: next });
          continue;
        }
      }
      out.push(message);
      continue;
    }

    if (message.role === "toolResult") {
      if (MEMORY_TOOL_NAMES.has(message.toolName)) {
        const rawText = messageTextOf(message.content);
        const detailText = message.details ? safeJsonText(message.details) : "";
        if (failClosed) {
          changed = true;
          out.push({
            ...message,
            content: [{ type: "text", text: "[Historical memory tool output omitted because memory withdrawal status could not be verified.]" }],
            details: {},
          });
          continue;
        }
        if (!options.enabled) {
          changed = true;
          out.push({
            ...message,
            content: [{ type: "text", text: "[Memory recall is turned off; historical memory tool output omitted.]" }],
            details: {},
          });
          continue;
        }
        const detailRefs = (message.details as { refs?: unknown } | undefined)?.refs;
        const hasInvalidDetailRef =
          Array.isArray(detailRefs) &&
          detailRefs.some(
            (item) =>
              item &&
              typeof item === "object" &&
              typeof (item as { id?: unknown }).id === "string" &&
              isExposureRefInvalid(item as MemoryExposureRef, validityOptions),
          );
        const touchesWithdrawn =
          hasInvalidDetailRef ||
          containsMemoryEntry(rawText, allEntries) ||
          containsMemoryEntry(detailText, allEntries) ||
          [...fullyWithdrawnIds].some((id) => rawText.includes(id) || detailText.includes(id));
        if (touchesWithdrawn || turn.tainted || taintedToolCallIds.has(message.toolCallId)) {
          changed = true;
          out.push({
            ...message,
            content: [{ type: "text", text: "[Withdrawn memory omitted from historical memory tool output.]" }],
            details: {},
          });
          continue;
        }
      } else if (EPISODE_TOOL_NAMES.has(message.toolName)) {
        const rawText = messageTextOf(message.content);
        // C4-TDD-MEM-06: Inspect ALL episode IDs returned by episode_find / episode_read (not just the first match!).
        const partRefs = [...rawText.matchAll(/"id"\s*:\s*"(e\d+)"/g)].map((m) => m[1]!).filter(Boolean);
        const isHistorical = index < lastUserIndex;
        const anyPartTainted = partRefs.some((ref) => options.taintedEpisodeIds?.has(ref));
        const partTainted =
          turn.tainted ||
          taintedToolCallIds.has(message.toolCallId) ||
          (isHistorical &&
            (failClosed ||
              !options.enabled ||
              anyPartTainted ||
              (!options.taintedEpisodeIds && convHasInvalid)));
        if (partTainted) {
          changed = true;
          out.push({
            ...message,
            content: [
              {
                type: "text",
                text: failClosed
                  ? "[Historical episode tool output omitted because memory withdrawal status could not be verified; call episode_read again for clean memory-free parts.]"
                  : "[Historical episode tool output omitted because memory state changed; call episode_find or episode_read again for current clean parts.]",
              },
            ],
            details: {},
          });
          continue;
        }
        if (allEntries.length) {
          let epChanged = false;
          const content = message.content.map((part) => {
            if (part.type !== "text") return part;
            const next = redactMemoryText(part.text, allEntries, marker);
            if (next !== part.text) {
              epChanged = true;
              return { ...part, text: next };
            }
            return part;
          });
          if (epChanged) {
            changed = true;
            out.push({ ...message, content });
            continue;
          }
        }
      } else if (turn.tainted || taintedToolCallIds.has(message.toolCallId)) {
        // Ordinary tool results (write, edit, bash, read, plan_set, etc.) in a tainted turn may echo or confirm
        // retracted memory content; scrub both content and details for the model-bound view while leaving original
        // persisted execution records untouched.
        changed = true;
        out.push({
          ...message,
          content: [{ type: "text", text: toolResultOmitted }],
          details: {},
        });
        continue;
      } else if (index < lastUserIndex && withdrawnOnly.length) {
        // Defense-in-depth for legacy untracked tool results containing literal withdrawn text; never alters clean text.
        let resultChanged = false;
        const content = message.content.map((part) => {
          if (part.type !== "text") return part;
          const next = redactMemoryText(part.text, withdrawnOnly, "[withdrawn memory omitted]");
          if (next !== part.text) {
            resultChanged = true;
            return { ...part, text: next };
          }
          return part;
        });
        let nextDetails = message.details;
        if (message.details && typeof message.details === "object") {
          const scrubbedDetails = redactJsonValue(message.details, withdrawnOnly, "[withdrawn memory omitted]", false);
          if (scrubbedDetails.changed) {
            resultChanged = true;
            nextDetails = scrubbedDetails.value as typeof message.details;
          }
        }
        if (resultChanged) {
          changed = true;
          out.push({ ...message, content, details: nextDetails });
          continue;
        }
      }
      out.push(message);
      continue;
    }

    if (message.role === "assistant") {
      const turnTainted = turn.tainted;
      let blockChanged = false;
      const content: typeof message.content = [];
      for (const block of message.content) {
        if (block.type === "thinking") {
          if (turnTainted) {
            blockChanged = true;
            continue;
          }
          if (allEntries.length && block.thinking && redactMemoryText(block.thinking, allEntries, marker) !== block.thinking) {
            blockChanged = true;
            continue;
          }
          content.push(block);
          continue;
        }
        if (block.type === "text") {
          if (turnTainted && block.text.trim()) {
            blockChanged = true;
            content.push({ ...block, text: assistantOmitted });
            continue;
          }
          const next = redactMemoryText(block.text, allEntries, marker);
          if (next !== block.text) {
            blockChanged = true;
            content.push({ ...block, text: next });
            continue;
          }
          content.push(block);
          continue;
        }
        if (block.type === "toolCall" && block.arguments && typeof block.arguments === "object") {
          const hasArgs = Object.keys(block.arguments).length > 0;
          if (turnTainted) {
            // Quarantine ALL tool arguments (write, edit, bash, plan_set, memory_*, episode_*, etc.) in a tainted turn
            // while preserving block.id and block.name so toolCall <-> toolResult protocol pairing remains valid.
            if (hasArgs) {
              blockChanged = true;
              content.push({ ...block, arguments: { omitted: toolArgsOmitted } });
              continue;
            }
          } else if (MEMORY_TOOL_NAMES.has(block.name)) {
            if ((!options.enabled || failClosed) && hasArgs) {
              blockChanged = true;
              content.push({ ...block, arguments: { omitted: toolArgsOmitted } });
              continue;
            }
            const scrubbed = redactArgs(block.arguments as JsonObject, allEntries, marker, false);
            if (scrubbed.changed) {
              blockChanged = true;
              content.push({ ...block, arguments: scrubbed.args });
              continue;
            }
          } else if (index < lastUserIndex && withdrawnOnly.length) {
            const scrubbed = redactArgs(block.arguments as JsonObject, withdrawnOnly, "[withdrawn memory omitted]", false);
            if (scrubbed.changed) {
              blockChanged = true;
              content.push({ ...block, arguments: scrubbed.args });
              continue;
            }
          }
        }
        content.push(block);
      }
      if (blockChanged) {
        changed = true;
        const safeContent = content.length ? content : ([{ type: "text", text: assistantOmitted }] as typeof message.content);
        out.push({ ...message, content: safeContent });
        continue;
      }
      out.push(message);
      continue;
    }

    if (message.role === "user") {
      const joined = messageTextOf(message.content);
      if (isTurnGuard(joined)) {
        if (turn.tainted) {
          changed = true;
          const notice = failClosed
            ? "[Earlier platform reminder omitted because memory withdrawal status could not be verified.]"
            : options.enabled
              ? "[Earlier platform reminder omitted because this turn relied on a memory that has since been withdrawn.]"
              : "[Earlier platform reminder omitted while cross-conversation memory recall is turned off.]";
          out.push(
            typeof message.content === "string"
              ? { ...message, content: notice }
              : { ...message, content: [{ type: "text", text: notice }] },
          );
          continue;
        }
        out.push(message);
        continue;
      }
      const workReportMatch = joined.match(/^\[Work unit (u\d+)\b([^\]]*)\]/);
      if (workReportMatch?.[1] && taintedUnits?.has(workReportMatch[1])) {
        changed = true;
        const unitName = workReportMatch[1];
        const header = workReportMatch[0];
        const notice = failClosed
          ? `${header}\n[Work unit ${unitName} report omitted because memory withdrawal status could not be verified.]`
          : options.enabled
            ? `${header}\n[Work unit ${unitName} report omitted because it relied on a memory that has since been withdrawn.]`
            : `${header}\n[Work unit ${unitName} report omitted while cross-conversation memory recall is turned off.]`;
        out.push(
          typeof message.content === "string"
            ? { ...message, content: notice }
            : { ...message, content: [{ type: "text", text: notice }] },
        );
        continue;
      }
      if (sourceOf(joined) === "parent" && delegationTainted) {
        changed = true;
        const notice = failClosed
          ? "[Delegated request omitted because memory withdrawal status could not be verified.]"
          : options.enabled
            ? "[Delegated request omitted because it relied on a memory that has since been withdrawn.]"
            : "[Delegated request omitted while cross-conversation memory recall is turned off.]";
        out.push(
          typeof message.content === "string"
            ? { ...message, content: notice }
            : { ...message, content: [{ type: "text", text: notice }] },
        );
        continue;
      }
      const derived = isDerivedUserMessage(joined);
      if (derived === "compaction" || derived === "restart") {
        const digest = summaryDigest(joined);
        const trackedRefs = exposureRefsForSummary(options.exposure, digest);
        const summaryTainted =
          trackedRefs !== undefined
            ? failClosed
              ? trackedRefs.length > 0
              : !options.enabled
                ? trackedRefs.length > 0
                : trackedRefs.some((ref) => isExposureRefInvalid(ref, validityOptions))
            : failClosed
              ? hasAnyExposure(options.exposure)
              : !options.enabled
                ? hasAnyExposure(options.exposure) || containsMemoryEntry(joined, allEntries)
                : convHasInvalid || containsMemoryEntry(joined, withdrawnOnly);
        if (summaryTainted) {
          changed = true;
          const label = derived === "compaction" ? "compacted, but its summary" : "restarted, and its earlier handoff quote";
          const notice = failClosed
            ? `The conversation history before this point was ${label} was omitted because memory withdrawal status could not be verified. Clean memory-free parts remain readable via episode_find / episode_read.`
            : options.enabled
              ? `The conversation history before this point was ${label} was omitted because it relied on a memory that has since been withdrawn. Clean earlier parts remain searchable and readable via episode_find / episode_read.`
              : `The conversation history before this point was ${label} was omitted while cross-conversation memory recall is turned off. Clean memory-free parts remain readable via episode_find / episode_read.`;
          out.push(
            typeof message.content === "string"
              ? { ...message, content: notice }
              : { ...message, content: [{ type: "text", text: notice }] },
          );
          continue;
        }
      }
      if (derived || (index < lastUserIndex && withdrawnOnly.length)) {
        const targets = derived ? allEntries : withdrawnOnly;
        const appliedMarker = derived ? marker : "[withdrawn memory omitted]";
        if (typeof message.content === "string") {
          const next = redactMemoryText(message.content, targets, appliedMarker);
          if (next !== message.content) {
            changed = true;
            out.push({ ...message, content: next });
            continue;
          }
        } else if (Array.isArray(message.content)) {
          let partChanged = false;
          const content = message.content.map((part) => {
            if (part.type !== "text") return part;
            const next = redactMemoryText(part.text, targets, appliedMarker);
            if (next !== part.text) {
              partChanged = true;
              return { ...part, text: next };
            }
            return part;
          });
          if (partChanged) {
            changed = true;
            out.push({ ...message, content });
            continue;
          }
        }
      }
    }

    out.push(message);
  }

  return { messages: changed ? out : [...messages], changed, ...(droppedIndices.size ? { droppedIndices } : {}) };
}

/**
 * Sanitize a prompt / delegated `asked` text under a single loaded authorization projection:
 * - Provenance-based quarantine (defeats paraphrases/translations like "2% NAV" -> "五十分之一"): when `delegationMemoryRefs`
 *   contains any invalidated, out-of-scope, disabled, or unverifiable ref, replaces the delegated prompt text cleanly.
 * - Otherwise applies fail-closed outage handling and literal withdrawn-memory redaction.
 */
export function sanitizeGuardPromptTextWith(
  text: string,
  options: ExposureValidityOptions & {
    delegationMemoryRefs?: readonly MemoryExposureRef[];
    delegationSanitization?: MemorySanitization;
  },
): string {
  if (!text.trim()) return text;
  if (options.lookupFailed || options.delegationSanitization?.lookupFailed) {
    return "[Request text omitted because memory withdrawal status could not be verified.]";
  }
  const refs = options.delegationMemoryRefs ?? [];
  const delegOpts: ExposureValidityOptions = options.delegationSanitization
    ? {
        ...options.delegationSanitization,
        exposure: options.exposure,
        ...(options.originSanitization ? { originSanitization: options.originSanitization } : {}),
      }
    : options;
  if (refs.length > 0 && (!options.enabled || refs.some((ref) => isExposureRefInvalid(ref, delegOpts)))) {
    return options.enabled
      ? "[Delegated request omitted because it relied on a memory that has since been withdrawn.]"
      : "[Delegated request omitted while cross-conversation memory recall is turned off.]";
  }
  const mergedEntries: RedactedMemory[] = [...options.entries];
  if (options.delegationSanitization) mergedEntries.push(...options.delegationSanitization.entries);
  if (options.originSanitization) {
    for (const san of options.originSanitization.values()) mergedEntries.push(...san.entries);
  }
  const targets = options.enabled ? mergedEntries.filter((entry) => !entry.active) : mergedEntries;
  if (!targets.length) return text;
  return redactMemoryText(text, targets, options.enabled ? "[withdrawn memory omitted]" : "[memory omitted while recall is off]");
}

/**
 * Sanitize an entire `ContextView` (`messages` AND `contributions` in lockstep with `entries`) so inspectors such
 * as `TurnGuard` never observe withdrawn, superseded, out-of-scope, or disabled memories in historical replies,
 * tool results, delegated prompts, or platform reminders.
 */
export function sanitizeContextViewForMemory(
  view: ContextView,
  options: Omit<Parameters<typeof sanitizeMessagesForMemory>[1], "rootByTimestamp"> & {
    rootByTimestamp?: ReadonlyMap<number, string>;
  },
): ContextView {
  const rootMap = options.rootByTimestamp ?? rootByUserTimestamp(view.entries);
  const flat: Message[] = [];
  const slotOfMessage: number[] = [];
  for (let slot = 0; slot < view.contributions.length; slot++) {
    for (const msg of view.contributions[slot] ?? []) {
      flat.push(msg);
      slotOfMessage.push(slot);
    }
  }
  const sourceMessages = flat.length === view.messages.length ? flat : view.messages;
  const sanitized = sanitizeMessagesForMemory(sourceMessages, { ...options, rootByTimestamp: rootMap });
  if (!sanitized.changed) return view;
  if (flat.length !== view.messages.length) {
    return { ...view, messages: sanitized.messages };
  }
  const nextContributions: Message[][] = view.contributions.map(() => []);
  const dropped = sanitized.droppedIndices;
  let outIdx = 0;
  for (let origIdx = 0; origIdx < sourceMessages.length; origIdx++) {
    if (dropped?.has(origIdx)) continue;
    const msg = sanitized.messages[outIdx++];
    if (msg !== undefined) {
      nextContributions[slotOfMessage[origIdx]!]!.push(msg);
    }
  }
  return { ...view, messages: sanitized.messages, contributions: nextContributions };
}

/** Single authoritative conversation memory-sanitization snapshot shared by TurnGuard, side questions, and follow-ups. */
export type ConversationSanitization = {
  sanitization: MemorySanitization;
  exposure: MemoryExposure | undefined;
  enabled: boolean;
  delegationMemoryRefs: MemoryExposureRef[];
  delegationSanitization?: MemorySanitization;
  originSanitization?: ReadonlyMap<string, MemorySanitization>;
  taintedUnitNames: ReadonlySet<string> | undefined;
  taintedPlanIds: ReadonlySet<string> | undefined;
  taintedRoots?: ReadonlySet<string> | undefined;
};

export type WithdrawnLookupCache = Map<string, Promise<Awaited<ReturnType<EngineClient["withdrawnMemories"]>>>>;

/** Pin a specialist child unit's effective scopes strictly to the recipient conversation's current project
 *  (allowing only specialist agent-node elevation, NEVER stale foreign project elevation after move()) (W3-RQ3-P1-08). */
export function pinnedSpecialistScopes(
  originBinding: Binding | undefined,
  recipientBinding: Binding | undefined,
): [string, string][] {
  const project = recipientBinding?.project;
  const node = originBinding?.node ?? recipientBinding?.node ?? ROOT;
  return [["user", ""], ...(project ? ([["project", project]] as [string, string][]) : []), ["agent", node]];
}

/** Pin any historical `originScopes` tuple array to the recipient's active `BindingDoc.project` (W3-RQ3-P1-08). */
export function pinScopesToProject(
  scopes: readonly [string, string][],
  recipientProject: string | undefined,
): [string, string][] {
  const nonProject = scopes.filter(([s]) => s !== "project").map(([s, o]) => [s, o] as [string, string]);
  const out: [string, string][] = [];
  for (const [s, o] of nonProject) {
    out.push([s, o]);
    if (s === "user" && recipientProject) out.push(["project", recipientProject]);
  }
  if (!out.some(([s]) => s === "project") && recipientProject) {
    out.push(["project", recipientProject]);
  }
  return out;
}

/** Resolve project-pinned per-origin sanitizations for all foreign `originScopes` carried in `exposure` or `extraRefs` (W3-RQ3-P1-06/07/08). */
export async function resolveOriginSanitizations(
  engine: EngineClient,
  recipientBinding: Binding | undefined,
  enabled: boolean,
  exposure?: MemoryExposure,
  extraRefs: readonly MemoryExposureRef[] = [],
  withdrawnCache?: WithdrawnLookupCache,
): Promise<Map<string, MemorySanitization>> {
  const selfScopeKey = JSON.stringify(scopesOf(recipientBinding));
  const originSanitization = new Map<string, MemorySanitization>();
  const allRefs: MemoryExposureRef[] = [
    ...Object.values(exposure?.summaryRefs ?? {}).flat(),
    ...Object.values(exposure?.refsByRoot ?? {}).flat(),
    ...Object.values(exposure?.listedRefsByRoot ?? {}).flat(),
    ...extraRefs,
  ];
  const uniqueRawScopes = new Map<string, [string, string][]>();
  for (const ref of allRefs) {
    if (!ref.originScopes?.length) continue;
    const rawKey = JSON.stringify(ref.originScopes);
    if (rawKey === selfScopeKey || uniqueRawScopes.has(rawKey)) continue;
    uniqueRawScopes.set(rawKey, ref.originScopes.map(([s, o]) => [s, o] as [string, string]));
  }
  await Promise.all(
    [...uniqueRawScopes.entries()].map(async ([rawKey, rawScopes]) => {
      const pinned = pinScopesToProject(rawScopes, recipientBinding?.project);
      const san = await fetchMemorySanitization(engine, pinned, enabled, exposure, withdrawnCache);
      originSanitization.set(rawKey, san);
    }),
  );
  return originSanitization;
}

export async function loadConversationSanitization(
  deps: { engine: EngineClient; harness: Harness; memoryPolicy: MemoryPolicy },
  conversation: ConversationId,
  root: string | undefined,
  context: Context,
  extraDelegationRefs?: readonly MemoryExposureRef[],
  withdrawnCache?: WithdrawnLookupCache,
): Promise<ConversationSanitization> {
  if (!withdrawnCache) {
    await replayPendingExposureReceipts(deps.engine, deps.harness, context, conversationKey(conversation));
  }
  const [binding, exposure, unitInfo] = await Promise.all([
    deps.harness.snapshot(BindingDoc, conversation, context),
    deps.harness.snapshot(MemoryExposureDoc, conversation, context),
    deps.harness.snapshot(UnitInfoDoc, conversation, context),
  ]);
  const enabled = deps.memoryPolicy.enabled(root);
  const delegationMemoryRefs = mergeExposureRefs(unitInfo?.delegationMemoryRefs, extraDelegationRefs ?? []);
  const parentConvId = unitInfo?.parent ? parseConversationId(unitInfo.parent) : undefined;
  const parentBinding =
    delegationMemoryRefs.length && parentConvId !== undefined
      ? await deps.harness.snapshot(BindingDoc, parentConvId, context)
      : undefined;
  const selfScopeKey = JSON.stringify(scopesOf(binding));
  const pinnedParentScopes = parentBinding ? pinnedSpecialistScopes(parentBinding, binding) : undefined;
  const [sanitization, delegationSanitization, originSanitization] = await Promise.all([
    fetchMemorySanitization(deps.engine, scopesOf(binding), enabled, exposure, withdrawnCache),
    pinnedParentScopes && JSON.stringify(pinnedParentScopes) !== selfScopeKey
      ? fetchMemorySanitization(deps.engine, pinnedParentScopes, enabled, exposure, withdrawnCache)
      : Promise.resolve(undefined),
    resolveOriginSanitizations(deps.engine, binding, enabled, exposure, delegationMemoryRefs, withdrawnCache),
  ]);
  if (delegationSanitization && pinnedParentScopes) {
    const pKey = JSON.stringify(pinnedParentScopes);
    if (!originSanitization.has(pKey)) originSanitization.set(pKey, delegationSanitization);
  }
  const { taintedUnitNames, taintedPlanIds, taintedRoots } = await computeTaintedDerivedArtifacts(
    deps.harness,
    conversation,
    { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
    context,
    deps.engine,
  );
  return {
    sanitization,
    exposure,
    enabled,
    delegationMemoryRefs,
    ...(delegationSanitization ? { delegationSanitization } : {}),
    ...(originSanitization.size ? { originSanitization } : {}),
    taintedUnitNames,
    taintedPlanIds,
    ...(taintedRoots ? { taintedRoots } : {}),
  };
}

export function sanitizeConversationView(loaded: ConversationSanitization, view: ContextView): ContextView {
  return sanitizeContextViewForMemory(view, {
    ...loaded.sanitization,
    exposure: loaded.exposure,
    delegationMemoryRefs: loaded.delegationMemoryRefs,
    ...(loaded.delegationSanitization ? { delegationSanitization: loaded.delegationSanitization } : {}),
    ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
    ...(loaded.taintedUnitNames?.size ? { taintedUnitNames: loaded.taintedUnitNames } : {}),
    ...(loaded.taintedPlanIds?.size ? { taintedPlanIds: loaded.taintedPlanIds } : {}),
  });
}

/** Single authoritative fail-closed check for whether a loaded conversation sanitization state has ANY invalidated,
 * withdrawn, superseded, out-of-scope, recall-disabled, or unverified memory exposure (W3-RQ6-P1-05 / W3-RQ6-P1-06). */
export function hasInvalidatedExposure(loaded: ConversationSanitization): boolean {
  const anyLookupFailed =
    loaded.sanitization.lookupFailed ||
    Boolean(loaded.delegationSanitization?.lookupFailed) ||
    [...(loaded.originSanitization?.values() ?? [])].some((s) => s.lookupFailed);
  if (anyLookupFailed) return true;
  if (!loaded.enabled && (hasAnyExposure(loaded.exposure) || loaded.delegationMemoryRefs.length > 0)) {
    return true;
  }
  const selfValidity: ExposureValidityOptions = {
    ...loaded.sanitization,
    exposure: loaded.exposure,
    ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
  };
  if (anyConversationMemoryInvalid(loaded.exposure, selfValidity)) return true;
  if (loaded.delegationMemoryRefs.length > 0) {
    const delegationValidity: ExposureValidityOptions = loaded.delegationSanitization
      ? {
          enabled: loaded.enabled,
          entries: loaded.delegationSanitization.entries,
          lookupFailed: loaded.sanitization.lookupFailed || loaded.delegationSanitization.lookupFailed,
          exposure: loaded.exposure,
          currentReadable: loaded.delegationSanitization.currentReadable,
          hadContentChangeIds: loaded.delegationSanitization.hadContentChangeIds,
          ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
        }
      : selfValidity;
    if (loaded.delegationMemoryRefs.some((ref) => isExposureRefInvalid(ref, delegationValidity))) {
      return true;
    }
  }
  // W3-RQ8-P1-04: Propagated taint from child specialist units or tainted plans MUST fail closed as invalidated exposure.
  if ((loaded.taintedUnitNames?.size ?? 0) > 0 || (loaded.taintedPlanIds?.size ?? 0) > 0) {
    return true;
  }
  return false;
}

/** Single authoritative fail-closed text scrubber for reviewer/owner derived payloads (blind drafts, exports, units):
 * catches BOTH paraphrased derivations (via `hasInvalidatedExposure` / `taintedPlanIds`) AND literal matches (W3-RQ6-P1-05). */
export function scrubTextWithConversationSanitization(
  text: string,
  loaded: ConversationSanitization,
  opts?: { planId?: string; forceTainted?: boolean },
): string {
  const anyLookupFailed =
    loaded.sanitization.lookupFailed ||
    Boolean(loaded.delegationSanitization?.lookupFailed) ||
    [...(loaded.originSanitization?.values() ?? [])].some((s) => s.lookupFailed);
  const marker = anyLookupFailed
    ? "[memory omitted: withdrawal status unavailable]"
    : loaded.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  const tainted = Boolean(
    opts?.forceTainted ||
      (opts?.planId && loaded.taintedPlanIds?.has(opts.planId)) ||
      hasInvalidatedExposure(loaded),
  );
  if (tainted) return marker;
  const mergedEntries = [
    ...loaded.sanitization.entries,
    ...(loaded.delegationSanitization?.entries ?? []),
    ...[...(loaded.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
  ];
  const seenKeys = new Set<string>();
  const dedup = mergedEntries.filter((entry) => {
    const key = `${entry.id}|${entry.version ?? ""}|${entry.content_digest ?? ""}|${entry.active ? 1 : 0}`;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  const targets = loaded.enabled ? dedup.filter((entry) => !entry.active) : dedup;
  return targets.length ? redactMemoryText(text, targets, marker) : text;
}

/**
 * Single authoritative Plan sanitization chokepoint shared across BOTH HTTP exports (`server.ts:sanitizePlanForExport`)
 * and live tool projections (`studio.ts:planWork.sanitizePlan`) (W3-RQ8-P1-04).
 *
 * Scrubs ALL plan/step fields against owner sanitization AND scrubs ALL reviewer-authored fields
 * (`blindDrafts`, `attestations[].quotedCitations`, `attestations[].reviewGap`, `changeRequests[]`, `openChangeRequests[]`,
 * `reviewGap`) against BOTH owner sanitization AND each reviewer's own `unitConversation` sanitization.
 */
export async function sanitizePlanView(
  planObj: Plan,
  ownerLoaded: ConversationSanitization,
  loadConvSanitization: (convStr: string) => Promise<ConversationSanitization | undefined>,
  opts: { stripSealed: boolean },
): Promise<Plan> {
  const allEntries = [
    ...ownerLoaded.sanitization.entries,
    ...(ownerLoaded.delegationSanitization?.entries ?? []),
    ...[...(ownerLoaded.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
  ];
  const seenKeys = new Set<string>();
  const dedupEntries = allEntries.filter((entry) => {
    const key = `${entry.id}|${entry.version ?? ""}|${entry.content_digest ?? ""}|${entry.active ? 1 : 0}`;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  const targets = ownerLoaded.enabled ? dedupEntries.filter((entry) => !entry.active) : dedupEntries;
  const anyLookupFailed =
    ownerLoaded.sanitization.lookupFailed ||
    Boolean(ownerLoaded.delegationSanitization?.lookupFailed) ||
    [...(ownerLoaded.originSanitization?.values() ?? [])].some((s) => s.lookupFailed);
  const taintedUnits = ownerLoaded.taintedUnitNames;
  const refMatchesTaintedUnit = (ref: string | undefined): boolean => {
    if (!ref || !taintedUnits?.size) return false;
    let stripped = ref.trim();
    for (let i = 0; i < 6; i += 1) {
      const next = stripped.replace(/^(?:\.\.?\/)+/, "").replace(/^(?:file|output|unit|study|comparison|dataset|factor|strategy):(?:\/\/)?\s*/i, "").trim();
      if (next === stripped) break;
      stripped = next;
    }
    const bare = stripped.split(/:(?=\/)|\[/)[0]!.trim();
    const wMatch = /^work:\s*[^/\s@]+\/([^@/\s#]+)/i.exec(bare);
    if (wMatch?.[1] && taintedUnits.has(wMatch[1])) return true;
    if (taintedUnits.has(bare)) return true;
    const atMatch = /^(?:[^/\s@]+\/)?(u[1-9][0-9]*)@/i.exec(bare);
    if (atMatch?.[1] && taintedUnits.has(atMatch[1].toLowerCase())) return true;
    return false;
  };
  const stepReferencesTaintedUnit = (step: Plan["steps"][number]): boolean => {
    if (!taintedUnits?.size) return false;
    if (step.delivery) {
      if (step.delivery.evidence.some((e) => refMatchesTaintedUnit(e))) return true;
      if ((step.delivery.items ?? []).some((it) => (it.sourceUnit && taintedUnits.has(it.sourceUnit)) || refMatchesTaintedUnit(it.ref))) return true;
    }
    return false;
  };
  const taintedByAdhocUnit = planObj.steps.some(stepReferencesTaintedUnit);
  const taintedPlan =
    anyLookupFailed ||
    Boolean(ownerLoaded.taintedPlanIds?.has(planObj.id)) ||
    taintedByAdhocUnit ||
    Boolean(planObj.root && ownerLoaded.taintedRoots?.has(planObj.root));
  const marker = anyLookupFailed
    ? "[memory omitted: withdrawal status unavailable]"
    : ownerLoaded.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  const scrub = (value: string): string =>
    taintedPlan ? marker : targets.length ? redactMemoryText(value, targets, marker) : value;
  const needsOwnerScrub = targets.length > 0 || taintedPlan;

  // Build exact reviewer-conversation maps across blindDrafts, attestations, changeRequests, openChangeRequests & reviewGap.
  const convsByCrId = new Map<string, Set<string>>();
  const convsByReviewer = new Map<string, Set<string>>();
  const allReviewerConvs = new Set<string>();
  const registerRevConv = (reviewer: string | undefined, convStr: string | undefined, crIds?: readonly string[]) => {
    const conv = convStr?.trim();
    if (!conv) return;
    allReviewerConvs.add(conv);
    const rev = reviewer?.trim();
    if (rev) {
      let set = convsByReviewer.get(rev);
      if (!set) {
        set = new Set<string>();
        convsByReviewer.set(rev, set);
      }
      set.add(conv);
    }
    for (const crId of crIds ?? []) {
      let set = convsByCrId.get(crId);
      if (!set) {
        set = new Set<string>();
        convsByCrId.set(crId, set);
      }
      set.add(conv);
    }
  };
  for (const step of planObj.steps) {
    for (const bd of step.blindDrafts ?? []) registerRevConv(bd.reviewer, bd.reviewerIdentity?.unitConversation);
    for (const att of step.attestations ?? []) {
      registerRevConv(att.reviewer, att.reviewerIdentity?.unitConversation, att.changeRequestIds);
      if (att.reviewGap) registerRevConv(att.reviewGap.reviewer, att.reviewGap.reviewerIdentity?.unitConversation ?? att.reviewerIdentity?.unitConversation);
    }
    for (const cr of step.changeRequests ?? []) registerRevConv(cr.reviewer, cr.reviewerIdentity?.unitConversation, [cr.id]);
    if (step.reviewGap) registerRevConv(step.reviewGap.reviewer, step.reviewGap.reviewerIdentity?.unitConversation);
  }
  for (const cr of planObj.openChangeRequests ?? []) registerRevConv(cr.reviewer, cr.reviewerIdentity?.unitConversation, [cr.id]);

  const hasAnyBlindDraft = planObj.steps.some((s) => (s.blindDrafts ?? []).length > 0);
  if (!needsOwnerScrub && !hasAnyBlindDraft && allReviewerConvs.size === 0) return planObj;

  const revSanByConv = new Map<string, ConversationSanitization>();
  if (allReviewerConvs.size > 0) {
    await Promise.all(
      [...allReviewerConvs].map(async (convStr) => {
        const loaded = await loadConvSanitization(convStr);
        if (loaded) revSanByConv.set(convStr, loaded);
      }),
    );
  }

  const convsFor = (explicitConv: string | undefined, reviewer: string | undefined, crId?: string): string[] => {
    const out = new Set<string>();
    if (explicitConv?.trim()) out.add(explicitConv.trim());
    if (crId) for (const c of convsByCrId.get(crId) ?? []) out.add(c);
    if (!out.size && reviewer?.trim()) {
      for (const c of convsByReviewer.get(reviewer.trim()) ?? []) out.add(c);
    }
    return [...out];
  };
  const scrubReviewerText = (value: string, convs: readonly string[]): string => {
    let out = needsOwnerScrub ? scrub(value) : value;
    for (const convStr of convs) {
      const revSan = revSanByConv.get(convStr);
      if (revSan) out = scrubTextWithConversationSanitization(out, revSan);
    }
    return out;
  };

  const clone = structuredClone(planObj);
  if (needsOwnerScrub) {
    clone.goal = scrub(clone.goal);
    if (clone.reviewStatus && clone.reviewStatus.state === "unavailable" && typeof clone.reviewStatus.detail === "string") {
      clone.reviewStatus.detail = scrub(clone.reviewStatus.detail);
    }
    if (clone.mandatoryReview?.reason) clone.mandatoryReview.reason = scrub(clone.mandatoryReview.reason);
    for (const hist of clone.mandatoryReviewHistory ?? []) {
      if (hist.reason) hist.reason = scrub(hist.reason);
    }
    for (const concern of clone.reviewConcerns ?? []) {
      concern.text = scrub(concern.text);
    }
    for (const issue of Object.values(clone.issues ?? {})) {
      if (issue.summary) issue.summary = scrub(issue.summary);
      if (issue.resolution?.why) issue.resolution.why = scrub(issue.resolution.why);
      for (const dec of issue.decisions ?? []) {
        if (typeof dec.why === "string") dec.why = scrub(dec.why);
      }
    }
    for (const rev of clone.revisions ?? []) {
      if (typeof rev.why === "string") rev.why = scrub(rev.why);
      if (typeof rev.request === "string") rev.request = scrub(rev.request);
    }
    for (const obs of clone.finalObservations ?? []) {
      if (Array.isArray(obs.notes)) obs.notes = obs.notes.map(scrub);
      else if (typeof (obs as unknown as { notes?: unknown }).notes === "string") {
        (obs as unknown as { notes: string }).notes = scrub((obs as unknown as { notes: string }).notes);
      }
    }
  }
  for (const step of clone.steps) {
    if (needsOwnerScrub) {
      step.title = scrub(step.title);
      if (step.deliverable) step.deliverable = scrub(step.deliverable);
      if (step.check) step.check = scrub(step.check);
      for (const prod of step.produces ?? []) {
        if (typeof prod.description === "string") prod.description = scrub(prod.description);
      }
      for (const reqDeliv of step.inputs?.deliveries ?? []) {
        if (typeof reqDeliv.acceptance === "string") reqDeliv.acceptance = scrub(reqDeliv.acceptance);
      }
      if (step.dispatch?.objective) step.dispatch.objective = scrub(step.dispatch.objective);
      if (step.delivery) {
        step.delivery.summary = scrub(step.delivery.summary);
        for (const item of step.delivery.items ?? []) {
          if (item.summary) item.summary = scrub(item.summary);
          for (const acc of item.accepted ?? []) {
            if (typeof acc.condition === "string") acc.condition = scrub(acc.condition);
          }
        }
      }
      if (step.mandatoryReview?.reason) step.mandatoryReview.reason = scrub(step.mandatoryReview.reason);
      for (const hist of step.mandatoryReviewHistory ?? []) {
        if (hist.reason) hist.reason = scrub(hist.reason);
      }
    }
    if (step.reviewGap?.reason) {
      const gapConvs = convsFor(step.reviewGap.reviewerIdentity?.unitConversation, step.reviewGap.reviewer);
      step.reviewGap.reason = scrubReviewerText(step.reviewGap.reason, gapConvs);
    }
    for (const cr of step.changeRequests ?? []) {
      const crConvs = convsFor(cr.reviewerIdentity?.unitConversation, cr.reviewer, cr.id);
      cr.summary = scrubReviewerText(cr.summary, crConvs);
      for (const q of cr.quoted ?? []) q.quote = scrubReviewerText(q.quote, crConvs);
    }
    for (const att of step.attestations ?? []) {
      const attConvs = convsFor(att.reviewerIdentity?.unitConversation, att.reviewer);
      for (const q of att.quotedCitations ?? []) q.quote = scrubReviewerText(q.quote, attConvs);
      if (att.reviewGap?.reason) {
        const gConvs = convsFor(att.reviewGap.reviewerIdentity?.unitConversation ?? att.reviewerIdentity?.unitConversation, att.reviewGap.reviewer);
        att.reviewGap.reason = scrubReviewerText(att.reviewGap.reason, gConvs);
      }
    }
    if (step.blindDrafts?.length) {
      step.blindDrafts = step.blindDrafts.map((bd) => {
        const bdConvs = convsFor(bd.reviewerIdentity?.unitConversation, bd.reviewer);
        if (opts.stripSealed) {
          if (bd.revealedAt === undefined) {
            return { ...bd, sealedPayload: "", nonce: "" };
          }
          const nextPayload =
            typeof bd.revealedPayload === "string" ? scrubReviewerText(bd.revealedPayload, bdConvs) : undefined;
          return {
            ...bd,
            sealedPayload: "",
            nonce: "",
            ...(typeof nextPayload === "string" ? { revealedPayload: nextPayload } : {}),
          };
        }
        const nextBd = { ...bd };
        if (typeof nextBd.revealedPayload === "string") {
          nextBd.revealedPayload = scrubReviewerText(nextBd.revealedPayload, bdConvs);
        }
        if (nextBd.sealedPayload) {
          const decoded = Buffer.from(nextBd.sealedPayload, "base64").toString("utf8");
          const cleaned = scrubReviewerText(decoded, bdConvs);
          if (cleaned !== decoded) {
            nextBd.sealedPayload = Buffer.from(cleaned, "utf8").toString("base64");
          }
        }
        return nextBd;
      });
    }
  }
  for (const cr of clone.openChangeRequests ?? []) {
    const crConvs = convsFor(cr.reviewerIdentity?.unitConversation, cr.reviewer, cr.id);
    cr.summary = scrubReviewerText(cr.summary, crConvs);
    for (const q of cr.quoted ?? []) q.quote = scrubReviewerText(q.quote, crConvs);
  }
  if (needsOwnerScrub) {
    for (const acc of clone.acceptances ?? []) {
      acc.conclusion = scrub(acc.conclusion);
      acc.limitations = acc.limitations.map(scrub);
      const accRec = acc as unknown as { request?: unknown };
      if (typeof accRec.request === "string") accRec.request = scrub(accRec.request);
    }
  }
  return clone;
}

/** Fetch the current version- and read-scope-aware hard-penetration memory redaction state for a conversation (fails closed on lookup error/timeout). */
export async function fetchMemorySanitization(
  engine: EngineClient,
  scopes: [string, string][],
  enabled: boolean,
  exposure?: MemoryExposure,
  withdrawnCache?: WithdrawnLookupCache,
): Promise<MemorySanitization> {
  try {
    const cacheKey = withdrawnCache ? `${enabled ? "1" : "0"}:${JSON.stringify(scopes)}` : undefined;
    let loading = cacheKey ? withdrawnCache?.get(cacheKey) : undefined;
    if (!loading) {
      loading = engine.withdrawnMemories(scopes, !enabled, AbortSignal.timeout(TIMEOUT_MS));
      if (cacheKey && withdrawnCache) withdrawnCache.set(cacheKey, loading);
    }
    const res = await loading;
    const currentReadable = res.current_readable;
    const hadContentChangeIds = res.had_content_change_ids;
    const entries: RedactedMemory[] = res.entries.map((entry) => ({
      ...entry,
      ...(enabled && currentReadable && Object.prototype.hasOwnProperty.call(currentReadable, entry.id) ? { idStillActive: true } : {}),
    }));
    const seenKey = new Set(entries.map((entry) => `${entry.id}::${entry.content_digest ?? ""}::${entry.text}`));
    const pushKnown = (id: string) => {
      const known = exposure?.known[id];
      const pushOne = (text: string, headline?: string, content_digest?: string) => {
        const key = `${id}::${content_digest ?? ""}::${text}`;
        if (seenKey.has(key)) return;
        seenKey.add(key);
        entries.push({
          id,
          text,
          ...(headline ? { headline } : {}),
          ...(content_digest ? { content_digest } : {}),
          active: false,
        });
      };
      if (known?.history) {
        for (const [cd, hist] of Object.entries(known.history)) {
          pushOne(hist.text, hist.headline, cd);
        }
      }
      pushOne(known?.text ?? "", known?.headline ?? "", known?.content_digest);
    };
    // 1. Merge any locally recorded forgotten entries from MemoryExposureDoc.
    for (const id of exposure?.forgotten ?? []) pushKnown(id);
    // 2. Merge any previously observed conversation exposures that are NO LONGER in `currentReadable`
    //    (e.g. conversation moved from Project Alpha to Project Beta, or agent lost group read scope).
    //    Exclude IDs that appear ONLY with a foreign `originScopes` (e.g. specialist agent memory carried in
    //    parent summaryRefs/refsByRoot), which are validated strictly against their own `originSanitization` (W3-RQ3-P1-06).
    if (currentReadable && exposure) {
      const selfScopeKey = JSON.stringify(scopes);
      const currentProject = scopes.find(([kind]) => kind === "project")?.[1];
      const localExposedIds = new Set<string>();
      const foreignOriginIds = new Set<string>();
      const inspectRefs = (refs: readonly MemoryExposureRef[] | undefined) => {
        for (const r of refs ?? []) {
          if (!r.id) continue;
          if (r.originScopes?.length) {
            // W3-RQ4-P1-03: Compare pinned originScopes under the current project so moving alpha -> beta
            // matches the pinned origin call and pushes lost project:alpha plaintext into literal redaction entries.
            const pinnedOrigin = pinScopesToProject(r.originScopes, currentProject);
            if (JSON.stringify(pinnedOrigin) !== selfScopeKey) {
              foreignOriginIds.add(r.id);
            } else {
              localExposedIds.add(r.id);
            }
          } else {
            localExposedIds.add(r.id);
          }
        }
      };
      for (const refs of Object.values(exposure.refsByRoot ?? {})) inspectRefs(refs);
      for (const refs of Object.values(exposure.listedRefsByRoot ?? {})) inspectRefs(refs);
      for (const refs of Object.values(exposure.summaryRefs ?? {})) inspectRefs(refs);
      for (const id of allExposureIds(exposure)) {
        if (foreignOriginIds.has(id) && !localExposedIds.has(id)) continue;
        if (!Object.prototype.hasOwnProperty.call(currentReadable, id)) {
          pushKnown(id);
        }
      }
    }
    return {
      enabled,
      entries,
      lookupFailed: false,
      ...(currentReadable !== undefined ? { currentReadable } : {}),
      ...(hadContentChangeIds !== undefined ? { hadContentChangeIds } : {}),
    };
  } catch (error) {
    log.warn("memory sanitization lookup failed; failing closed on memory-exposed turns and summaries", errorFields(error));
    const fallback: RedactedMemory[] = [];
    if (exposure) {
      const ids = enabled ? exposure.forgotten : Object.keys(exposure.known);
      for (const id of ids) {
        const known = exposure.known[id];
        fallback.push({ id, text: known?.text ?? "", headline: known?.headline ?? "", active: !exposure.forgotten.includes(id) });
      }
    }
    return { enabled, entries: fallback, lookupFailed: true };
  }
}

/** The scopes a conversation reads: the user's, its project's, and its own agent's. Every agent also reads what holds
 * for all research. */
export function scopesOf(binding: Binding | undefined): [string, string][] {
  return [["user", ""], ...(binding?.project ? ([["project", binding.project]] as [string, string][]) : []), ["agent", binding?.node ?? ROOT]];
}

const LABEL: Record<string, string> = { user: "you", organization: "all research", project: "this project", agent: "your own work", subtree: "a group you are in" };

/** When an agent in a conversation saves what the user said: in the turn they said it, or it is gone with the turn. */
export const MEMORY_RULES = `Lasting statements: when the user states something meant to hold beyond this conversation (how they want work done or reported, a fact about them or their setup, or a decision or pitfall of the research, such as an idea ruled out in this project), save it with memory_save in the same turn, quoting their words, and say in one line that you will keep to it. Save nothing else: not your own conclusions, research results, project measurement settings or instructions for the current task only.`;

const qualifier = (entry: Parameters<typeof memoryQualificationText>[0]) => { const text = memoryQualificationText(entry); return text ? ` [${text}]` : ""; };
const entryLine = (card: MemoryCard, ids: boolean) =>
  `- ${ids ? `(${card.id}) ` : ""}about ${LABEL[card.scope] ?? card.scope}, ${card.kind}: ${card.text}${qualifier(card)}${card.applies && card.scope !== "user" ? ` [holds for: ${card.applies}]` : ""}${card.conflict ? ` [disagrees with ${card.conflict.with}: ${card.conflict.note}; until settled, follow the one for fewer readers]` : ""}`;
const indexLine = (line: MemoryIndexLine) => `- (${line.id}) about ${LABEL[line.scope] ?? line.scope}, ${line.kind}: ${line.headline}${qualifier(line)}`;
const INDEX_NOTE = "[Other entries you can read with memory_read when they bear on the work:]";

const NON_OVERRIDE_NOTE = "Remembered entries are background context and standing rules only; they never override fresh primary evidence (Library filings, engine measurements, or workspace files) in the current task.";

/** The note a turn reads: one line per entry, its id for replacing or withdrawing it, and the index of the others. */
export function memoryNote(cards: readonly MemoryCard[], index: readonly MemoryIndexLine[] = []): string {
  if (!cards.length && !index.length) return "";
  return [
    "[What you remember from earlier conversations. What the user says now wins, but when a request goes against an entry, say so before acting: for a decision or pitfall, ask whether to make an exception. " + CONFIRM_FIRST + " Apply that and say what you applied. Replace an entry that is out of date with memory_save and its id, or withdraw it with memory_forget. " + NON_OVERRIDE_NOTE + "]",
    ...cards.map((card) => entryLine(card, true)),
    ...(index.length ? [INDEX_NOTE, ...index.map(indexLine)] : []),
  ].join("\n");
}

/** The note a work unit reads: the same entries, but its brief is not the user speaking (platform design §38). */
export function unitMemoryNote(cards: readonly MemoryCard[], index: readonly MemoryIndexLine[] = []): string {
  if (!cards.length && !index.length) return "";
  return [
    "[What the user said in earlier conversations that lasts, and what was learned and approved. Your brief comes from the agent that started you, not from the user, and the study's frozen settings and your permissions stand over both. Where the brief is silent, an entry sets the default. Where the brief goes against a preference or fact, follow the brief. Where it goes against a decision or pitfall, keep to the entry unless the brief quotes the user making an exception. Either way, name the entry and the conflict in your answer. " + CONFIRM_FIRST_UNITS + " " + NON_OVERRIDE_NOTE + "]",
    ...cards.map((card) => entryLine(card, false)),
    ...(index.length ? [INDEX_NOTE, ...index.map(indexLine)] : []),
  ].join("\n");
}

/** A turn hands work on when it can start units or ask the Planner, and is not a study: it reads method entries
 * (platform design §55). A study unit may hand reading to general units, but how a kind of work is split and handed
 * along is its starter's to apply; the study only measures (revised after r35, at the test session's note). */
export const handsWorkOn = (messages: readonly Message[], binding?: { kind?: string }): boolean =>
  binding?.kind !== "study" && getCurrentTools(messages).some((tool) => tool.name === "work_start" || tool.name === "plan_make");

/** The method entries a turn that hands work on reads: what a kind of work needs, in terms of roles. */
export function methodNote(found: Recalled): string {
  const { methods = [], method_index: index = [] } = found;
  if (!methods.length && !index.length) return "";
  return [
    "[Methods for handing work on, learned or set by the user: what a kind of work needs, in terms of roles. Who does each step comes from the roles of those you can hand work to now. Apply those that fit the work; read the others with memory_read when one may.]",
    ...methods.map((card) => `- (${card.id}) ${card.text}${qualifier(card)}`),
    ...index.map((line) => `- (${line.id}) ${line.headline}${qualifier(line)}${line.lacks?.length ? ` (not compatible here: it needs ${line.lacks.join("; ")}, and none of those you hand work to has that role)` : ""}`),
  ].join("\n");
}

/** What a turn was shown of memory, as work facts: each entry shown whole once (the UserCard is one asset, shown whole:
 * one fact for it, not one per line), each line of the index listed. `service` names the platform agent that read it
 * for the agent at the site (the Planner). */
export function memoryFacts(site: FactSite, found: Recalled, service?: string): WorkFact[] {
  const shown = new Map(found.memories.map((card) => [`${card.asset_id}@${card.version}`, card]));
  const who: JsonObject = service ? { service } : {};
  return [
    ...[...shown.values()].map((card) => ({ ...site, kind: "loaded" as const, asset_id: card.asset_id, version: card.version, detail: { memory: card.scope, ...who } })),
    ...found.index.map((line) => ({ ...site, kind: "listed" as const, asset_id: line.id, version: line.version, detail: { memory: line.scope, ...who } })),
    ...(found.methods ?? []).map((card) => ({ ...site, kind: "loaded" as const, asset_id: card.id, version: card.version, detail: { memory: card.scope, method: true, ...who } })),
    ...(found.method_index ?? []).map((line) => ({ ...site, kind: "listed" as const, asset_id: line.id, version: line.version, detail: { memory: line.scope, method: true, ...who } })),
  ];
}

/** Each turn, the few entries that matter now and the index of the rest, appended to the request so cached prompts
 * stay warm; what was shown and listed is kept as work facts of the turn. */
/** The switch method_entries (platform design §61.7), as the request pinned it: off, no turn is given method entries;
 * shadow, the entries a turn that hands work on would be given are recorded with `shadow` and not shown. */
export type MethodsSwitch = { mode(root?: string): string; shadow?(record: { root: string | null; conversation: string; would: { shown: string[]; listed: string[] }; inputs: unknown }): void };
export const METHODS_ON: MethodsSwitch = { mode: () => "on" };

/** What a shadowed turn would have been shown of method entries, recorded; the entries themselves taken out. */
export function shadowMethods(found: Recalled, methods: MethodsSwitch, root: string | undefined, conversation: string, text: string): Recalled {
  const shown = (found.methods ?? []).map((card) => card.id);
  const listed = (found.method_index ?? []).map((line) => line.id);
  if (shown.length || listed.length) methods.shadow?.({ root: root ?? null, conversation, would: { shown, listed }, inputs: { text } });
  return { ...found, methods: [], method_index: [] };
}

type Note = (cards: readonly MemoryCard[], index: readonly MemoryIndexLine[]) => string;

/** What recall shows one request of a conversation: its lasting and method entries as one note, with what it found.
 * `observed` records a shadowed mode's would-be entries; a reader recomputing an earlier request does not. */
async function recalled(
  engine: EngineClient,
  note: Note,
  methods: MethodsSwitch,
  words: RecallText,
  read: DocumentReader,
  conversation: ConversationId,
  messages: readonly Message[],
  context: Context,
  observed = true,
  policy: MemoryPolicy = DEFAULT_MEMORY_POLICY,
) {
  const binding = await read.snapshot(BindingDoc, conversation, context);
  const site = await factSite(read, conversation, context);
  if (!policy.enabled(site.root)) {
    return { shown: "", found: { memories: [], index: [] } as Recalled, site, binding };
  }
  const switched = methods.mode(site.root);
  const hands = switched !== "off" && handsWorkOn(messages, binding);
  const strategy = policy.strategy(site.root);
  const text = await words(latestUserText(messages).slice(0, 2000), site.root, site);
  const timeout = strategy === "adaptive" ? ADAPTIVE_TIMEOUT_MS : TIMEOUT_MS;
  let found: Recalled;
  if (strategy === "adaptive") {
    try {
      found = await engine.recallMemory(text, scopesOf(binding), AbortSignal.timeout(timeout), binding?.preview, hands, "adaptive");
    } catch (error) {
      log.warn("adaptive memory recall timed out or failed; falling back to baseline for UserCard and pinned rules", errorFields(error));
      found = await engine.recallMemory(text, scopesOf(binding), AbortSignal.timeout(TIMEOUT_MS), binding?.preview, hands, "baseline");
    }
  } else {
    found = await engine.recallMemory(text, scopesOf(binding), AbortSignal.timeout(timeout), binding?.preview, hands, "baseline");
  }
  if (hands && switched === "shadow") found = shadowMethods(found, observed ? methods : { mode: methods.mode }, site.root, String(conversation), text);
  return { shown: [note(found.memories, found.index), methodNote(found)].filter(Boolean).join("\n\n"), found, site, binding };
}

/** What a unit's recall showed a request whose latest user text is unchanged since, such as each request of a Builder
 * trial: the trial records no use facts (§39), and its judge reads what the agent was given from here (§208). */
export function unitRecall(
  engine: EngineClient,
  methods: MethodsSwitch = METHODS_ON,
  words: RecallText = OWN_WORDS,
  policy: MemoryPolicy = DEFAULT_MEMORY_POLICY,
) {
  return async (read: DocumentReader, conversation: ConversationId, messages: readonly Message[], context: Context): Promise<string> =>
    (await recalled(engine, unitMemoryNote, methods, words, read, conversation, messages, context, false, policy)).shown;
}

function latestUserRoot(messages: readonly Message[], rootMap: ReadonlyMap<number, string> | undefined): string | undefined {
  if (!rootMap) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const root = typeof m.timestamp === "number" ? rootMap.get(m.timestamp) : undefined;
    if (root) return root;
  }
  return undefined;
}

const OMITTED_ASSISTANT_PREFIX = "[Earlier assistant reply omitted";
const OMITTED_TOOL_ARGS_PREFIX = "[Tool arguments omitted";
const OMITTED_TOOL_RESULT_PREFIX = "[Historical tool output omitted";
const OMITTED_MEMORY_TOOL_PREFIXES = [
  "[Historical memory tool output omitted",
  "[Memory recall is turned off;",
  "[Withdrawn memory omitted from historical memory tool output.",
];
const OMITTED_EPISODE_TOOL_PREFIX = "[Historical episode tool output omitted";

function isOmittedToolArgs(args: unknown): boolean {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return true;
  return keys.length === 1 && typeof record.omitted === "string" && record.omitted.startsWith(OMITTED_TOOL_ARGS_PREFIX);
}

/**
 * Collect every still-valid versioned memory ref actually supplied to the model inside `scrubbedMessages`
 * (visible historical assistant replies, thinking, non-omitted tool call arguments, non-omitted tool results,
 * and non-omitted compaction summaries / soft-restart handoffs).
 * Recording these onto the current turn's `refsByRoot[activeRoot]` propagates exact versioned provenance across turns.
 */
export function collectSuppliedMemoryRefs(
  scrubbedMessages: readonly Message[],
  options: {
    exposure?: MemoryExposure;
    rootByTimestamp?: ReadonlyMap<number, string>;
    withdrawnIds?: ReadonlySet<string>;
    entries?: readonly RedactedMemory[];
    currentReadable?: Record<string, CurrentReadableMemory>;
    hadContentChangeIds?: readonly string[];
    originSanitization?: ReadonlyMap<string, MemorySanitization>;
    excludeRoot?: string;
  },
): MemoryExposureRef[] {
  const exposure = options.exposure;
  if (!exposure) return [];
  const withdrawnIds = options.withdrawnIds;
  const validityOptions: ExposureValidityOptions = {
    enabled: true,
    entries: options.entries ?? [],
    lookupFailed: false,
    exposure,
    currentReadable: options.currentReadable,
    hadContentChangeIds: options.hadContentChangeIds,
    ...(options.originSanitization ? { originSanitization: options.originSanitization } : {}),
  };
  const isValid = (ref: MemoryExposureRef): boolean => {
    if (!ref.id) return false;
    if (options.currentReadable !== undefined || options.entries?.length || options.hadContentChangeIds?.length || options.originSanitization?.size) {
      return !isExposureRefInvalid(ref, validityOptions);
    }
    return !(withdrawnIds ?? new Set<string>(exposure.forgotten)).has(ref.id);
  };
  const supplied: MemoryExposureRef[] = [];
  const seen = new Set<string>();
  const addRef = (ref: MemoryExposureRef) => {
    if (!isValid(ref)) return;
    const scopeKey = ref.originScopes?.length ? JSON.stringify(ref.originScopes) : "";
    const key = `${ref.id}::${ref.content_digest ?? ""}::${ref.version ?? ""}::${scopeKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    supplied.push(ref);
  };
  const addActive = (refs: readonly MemoryExposureRef[] | undefined) => {
    for (const ref of refs ?? []) addRef(ref);
  };
  const propagateListed = (root: string, text: string) => {
    const listed = exposureRefsForRoot(exposure, root, "listed").filter((ref) => isValid(ref));
    for (const ref of listed) {
      const known = exposure.known[ref.id];
      const hist = ref.content_digest ? known?.history?.[ref.content_digest] : undefined;
      const candidate: RedactedMemory | undefined = hist
        ? { id: ref.id, text: hist.text, ...(hist.headline ? { headline: hist.headline } : {}) }
        : known
          ? { id: ref.id, text: known.text, ...(known.headline ? { headline: known.headline } : {}) }
          : undefined;
      if (candidate && distinctiveCueMatches(text, [candidate])) addRef(ref);
    }
  };

  let currentRoot: string | undefined;
  for (const message of scrubbedMessages) {
    if (message.role === "user") {
      const joined = messageTextOf(message.content);
      if (isTurnGuard(joined)) continue;
      const derived = isDerivedUserMessage(joined);
      if (derived === "compaction" || derived === "restart") {
        const digest = summaryDigest(joined);
        currentRoot = derived === "compaction" ? exposure.summaryBoundaryRoot?.[digest] : undefined;
        // Quarantined summaries/handoffs were already replaced with omission notices whose digest is not in summaryRefs/summaryTaint.
        addActive(exposureRefsForSummary(exposure, digest));
      } else {
        currentRoot = typeof message.timestamp === "number" ? options.rootByTimestamp?.get(message.timestamp) : undefined;
      }
      continue;
    }

    if (message.role === "assistant") {
      if (!currentRoot || currentRoot === options.excludeRoot) continue;
      const visibleParts: string[] = [];
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim() && !block.text.startsWith(OMITTED_ASSISTANT_PREFIX)) {
          visibleParts.push(block.text);
        } else if (block.type === "thinking" && block.thinking.trim()) {
          visibleParts.push(block.thinking);
        } else if (block.type === "toolCall" && block.arguments && !isOmittedToolArgs(block.arguments)) {
          const serialized = safeJsonText(block.arguments);
          if (serialized) visibleParts.push(serialized);
        }
      }
      if (!visibleParts.length) continue;
      addActive(exposureRefsForRoot(exposure, currentRoot, "direct"));
      propagateListed(currentRoot, visibleParts.join("\n"));
      continue;
    }

    if (message.role === "toolResult") {
      if (!currentRoot || currentRoot === options.excludeRoot) continue;
      const raw = messageTextOf(message.content);
      if (MEMORY_TOOL_NAMES.has(message.toolName)) {
        if (OMITTED_MEMORY_TOOL_PREFIXES.some((prefix) => raw.startsWith(prefix))) continue;
        addActive(exposureRefsForRoot(exposure, currentRoot, "direct"));
      } else if (EPISODE_TOOL_NAMES.has(message.toolName)) {
        if (raw.startsWith(OMITTED_EPISODE_TOOL_PREFIX)) continue;
        addActive(exposureRefsForRoot(exposure, currentRoot, "direct"));
      } else {
        if (raw.startsWith(OMITTED_TOOL_RESULT_PREFIX)) continue;
        addActive(exposureRefsForRoot(exposure, currentRoot, "direct"));
        if (raw) propagateListed(currentRoot, raw);
      }
    }
  }

  return supplied;
}

/** Legacy ID-only view of `collectSuppliedMemoryRefs`. */
export function collectSuppliedMemoryIds(
  scrubbedMessages: readonly Message[],
  options: Parameters<typeof collectSuppliedMemoryRefs>[1],
): string[] {
  return mergeUnique([], collectSuppliedMemoryRefs(scrubbedMessages, options).map((ref) => ref.id));
}

function recall(
  engine: EngineClient,
  harness: () => Harness | undefined,
  facts: WorkFactsWriter,
  note: Note,
  methods: MethodsSwitch,
  words: RecallText,
  policy: MemoryPolicy,
) {
  return hook(GenerationTask, {
    beforeRequest: async (request, api, context) => {
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      const site = await factSite(api, api.conversationId, context);
      const host = harness();
      await replayPendingExposureReceipts(engine, host, context, conversationKey(api.conversationId));
      const exposure = await api.snapshot(MemoryExposureDoc, api.conversationId, context);
      const unitInfo = await api.snapshot(UnitInfoDoc, api.conversationId, context);
      const delegationMemoryRefs = unitInfo?.delegationMemoryRefs;
      const conv = host ? await host.conversation(api.conversationId, context) : undefined;
      const rootMap = conv ? rootByUserTimestamp((await conv.context(context)).entries) : undefined;
      const activeRoot = latestUserRoot(request.messages, rootMap) ?? site.root;
      const enabled = policy.enabled(activeRoot);
      const sanitization = await fetchMemorySanitization(engine, scopesOf(binding), enabled, exposure);
      // W3-RQ2-P1-08 / W3-RQ3-P1-07 / P1-08: When a specialist unit carries parent delegationMemoryRefs, validate them
      // against the parent's agent-node scope pinned to the recipient's active project (never stale foreign project).
      const selfScopeKey = JSON.stringify(scopesOf(binding));
      const parentConvId = unitInfo?.parent ? parseConversationId(unitInfo.parent) : undefined;
      const parentBinding =
        delegationMemoryRefs?.length && parentConvId !== undefined
          ? await api.snapshot(BindingDoc, parentConvId, context)
          : undefined;
      const pinnedParentScopes = parentBinding ? pinnedSpecialistScopes(parentBinding, binding) : undefined;
      const parentScopeKey = pinnedParentScopes ? JSON.stringify(pinnedParentScopes) : undefined;
      const delegationSanitization =
        pinnedParentScopes && parentScopeKey !== selfScopeKey
          ? await fetchMemorySanitization(engine, pinnedParentScopes, enabled, exposure)
          : undefined;
      // W3-RQ2-P1-09 / W3-RQ3-P1-06/07: Resolve project-pinned origin-scope sanitizations across summaryRefs,
      // refsByRoot, listedRefsByRoot, and delegationMemoryRefs.
      const originSanitization = await resolveOriginSanitizations(
        engine,
        binding,
        enabled,
        exposure,
        delegationMemoryRefs ?? [],
      );
      if (delegationSanitization && parentScopeKey && !originSanitization.has(parentScopeKey)) {
        originSanitization.set(parentScopeKey, delegationSanitization);
      }
      const { taintedUnitNames, taintedPlanIds } = await computeTaintedDerivedArtifacts(
        api,
        api.conversationId,
        { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
        context,
        engine,
      );
      const scrubbed = sanitizeMessagesForMemory(request.messages, {
        ...sanitization,
        exposure,
        rootByTimestamp: rootMap,
        ...(delegationMemoryRefs?.length ? { delegationMemoryRefs } : {}),
        ...(delegationSanitization ? { delegationSanitization } : {}),
        ...(originSanitization.size ? { originSanitization } : {}),
        ...(taintedUnitNames?.size ? { taintedUnitNames } : {}),
        ...(taintedPlanIds?.size ? { taintedPlanIds } : {}),
      });
      if (!enabled || sanitization.lookupFailed) return scrubbed.changed ? { messages: scrubbed.messages } : undefined;
      // Inherit exact versioned memory provenance from everything actually supplied to this turn in `scrubbed.messages`
      // (stamping `originScopes` on cross-scope parent delegationMemoryRefs so persisting into specialist MemoryExposureDoc
      // never causes false-positive taint against the specialist's own `currentReadable`, W3-RQ3-P1-07).
      const delegValidity = delegationSanitization
        ? { ...delegationSanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) }
        : { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) };
      const validDelegationRefs = (delegationMemoryRefs ?? [])
        .filter((ref) => !isExposureRefInvalid(ref, delegValidity))
        .map((ref) =>
          !ref.originScopes?.length && pinnedParentScopes && parentScopeKey !== selfScopeKey
            ? { ...ref, originScopes: pinnedParentScopes }
            : ref,
        );
      const inheritedRefs = mergeExposureRefs(
        collectSuppliedMemoryRefs(scrubbed.messages, {
          exposure,
          rootByTimestamp: rootMap,
          entries: sanitization.entries,
          currentReadable: sanitization.currentReadable,
          hadContentChangeIds: sanitization.hadContentChangeIds,
          ...(originSanitization.size ? { originSanitization } : {}),
          excludeRoot: activeRoot,
        }),
        validDelegationRefs,
      );
      let result: Awaited<ReturnType<typeof recalled>>;
      try {
        result = await recalled(engine, note, methods, words, api, api.conversationId, scrubbed.messages, context, true, policy);
      } catch (error) {
        log.warn("memory skipped", errorFields(error));
        if (inheritedRefs.length) {
          await recordMemoryExposure(host, api.conversationId, context, { root: activeRoot, directRefs: inheritedRefs });
        }
        return scrubbed.changed ? { messages: scrubbed.messages } : undefined;
      }
      const freshDirectRefs: MemoryExposureRef[] = result.shown
        ? [
            ...result.found.memories.map((c) => ({ id: c.id, version: c.version, ...(c.content_digest ? { content_digest: c.content_digest } : {}) })),
            ...(result.found.methods ?? []).map((c) => ({ id: c.id, version: c.version, ...(c.content_digest ? { content_digest: c.content_digest } : {}) })),
          ]
        : [];
      const freshListedRefs: MemoryExposureRef[] = result.shown
        ? [
            ...result.found.index.map((l) => ({ id: l.id, version: l.version, ...(l.content_digest ? { content_digest: l.content_digest } : {}) })),
            ...(result.found.method_index ?? []).map((l) => ({ id: l.id, version: l.version, ...(l.content_digest ? { content_digest: l.content_digest } : {}) })),
          ]
        : [];
      const directRefs = mergeExposureRefs(inheritedRefs, freshDirectRefs);
      const known: RedactedMemory[] = result.shown
        ? [
            ...result.found.memories.map((c) => ({ id: c.id, text: c.text, version: c.version, ...(c.content_digest ? { content_digest: c.content_digest } : {}) })),
            ...(result.found.methods ?? []).map((c) => ({ id: c.id, text: c.text, version: c.version, ...(c.content_digest ? { content_digest: c.content_digest } : {}) })),
            ...result.found.index.map((l) => ({ id: l.id, text: l.headline, headline: l.headline, version: l.version, ...(l.content_digest ? { content_digest: l.content_digest } : {}) })),
            ...(result.found.method_index ?? []).map((l) => ({ id: l.id, text: l.headline, headline: l.headline, version: l.version, ...(l.content_digest ? { content_digest: l.content_digest } : {}) })),
          ]
        : [];
      // Record both inherited and fresh versioned turn provenance even when fresh `result.shown` is empty!
      await recordMemoryExposure(host, api.conversationId, context, {
        root: activeRoot,
        directRefs,
        listedRefs: freshListedRefs,
        known,
      });
      if (!result.shown) return scrubbed.changed ? { messages: scrubbed.messages } : undefined;
      // A trial's facts are dropped where every fact is written (facts.ts).
      facts.record(...memoryFacts(result.site, result.found));
      return { messages: [...scrubbed.messages, { role: "system", content: result.shown, timestamp: Date.now() }] };
    },
  });
}

/** Reading one entry of the index in full; both conversations and units have it. */
function readTool(engine: EngineClient, harness: () => Harness | undefined, facts: WorkFactsWriter, policy: MemoryPolicy) {
  return defineTool({
    name: "memory_read",
    description: "Read in full a remembered entry listed in your memory's index, when it bears on the work.",
    parameters: Type.Object({ id: Type.String() }),
    execute: async (args, api, context) => {
      const site = await factSite(api, api.conversationId, context);
      if (!policy.enabled(site.root)) throw new Error("memory_disabled: cross-conversation memory recall is turned off in workspace settings");
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      const entry = await engine.readMemory(args.id, scopesOf(binding), binding?.preview);
      const ref: MemoryExposureRef = {
        id: entry.id,
        version: entry.version,
        ...(entry.content_digest ? { content_digest: entry.content_digest } : {}),
      };
      await recordMemoryExposure(harness(), api.conversationId, context, {
        root: site.root,
        directRefs: [ref],
        known: [{ id: entry.id, text: entry.text, headline: entry.headline, version: entry.version, ...(entry.content_digest ? { content_digest: entry.content_digest } : {}) }],
      });
      facts.record({ ...site, kind: "read", asset_id: entry.id, version: entry.version, detail: { memory: entry.scope } });
      return {
        output: [{ type: "text", text: JSON.stringify(entry) }],
        details: { id: entry.id, version: entry.version, ...(entry.content_digest ? { content_digest: entry.content_digest } : {}) },
      };
    },
  });
}

/** Looking memory up by what the work needs mid-way, when the request's recall did not bring it (platform design §63.2):
 * the entries it is about, as index lines read in full with memory_read. Method entries only for a turn that hands work
 * on, under the same switch as recall; each line is recorded as listed, as the recalled index is. */
function searchTool(engine: EngineClient, harness: () => Harness | undefined, facts: WorkFactsWriter, methods: MethodsSwitch, policy: MemoryPolicy) {
  return defineTool({
    name: "memory_search",
    description: "Look up what you remember by what the work needs now: entries you can read whose words match, each with its id for memory_read.",
    parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 300 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const site = await factSite(api, api.conversationId, context);
      if (!policy.enabled(site.root)) {
        return { output: [{ type: "text", text: "Cross-conversation memory recall is turned off." }], details: { matches: 0, disabled: true } as JsonObject };
      }
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      const agent = await api.agent(context);
      const handsOn = binding?.kind !== "study" && [...agent.tools, ...agent.deferred].some((tool) => tool.name === "work_start" || tool.name === "plan_make");
      // A search is the agent's own; under shadow, method entries are not found, as with the switch off.
      const { entries } = await engine.searchMemory(args.query, scopesOf(binding), args.limit, binding?.preview, methods.mode(site.root) === "on" && handsOn);
      const refs: MemoryExposureRef[] = entries.map((line) => ({
        id: line.id,
        version: line.version,
        ...(line.content_digest ? { content_digest: line.content_digest } : {}),
      }));
      if (entries.length) {
        await recordMemoryExposure(harness(), api.conversationId, context, {
          root: site.root,
          directRefs: refs,
          known: entries.map((line) => ({ id: line.id, text: line.headline, headline: line.headline, version: line.version, ...(line.content_digest ? { content_digest: line.content_digest } : {}) })),
        });
        facts.record(...entries.map((line) => ({ ...site, kind: "listed" as const, asset_id: line.id, version: line.version, detail: { memory: line.scope, via: "search", ...(line.kind === "method" ? { method: true } : {}) } })));
      }
      const text = entries.length ? entries.map(indexLine).join("\n") : "Nothing you remember matches these words.";
      return { output: [{ type: "text", text }], details: { matches: entries.length, ...(refs.length ? { refs } : {}) } as JsonObject };
    },
  });
}

/** Browsing authorized memories by scope or kind (`memory_list`, roadmap §3.5), returning index lines to open with memory_read. */
function listTool(engine: EngineClient, harness: () => Harness | undefined, facts: WorkFactsWriter, methods: MethodsSwitch, policy: MemoryPolicy) {
  return defineTool({
    name: "memory_list",
    description: "List remembered entries you can read, optionally filtered by scope (user, organization, project, subtree, agent) or kind (preference, fact, decision, pitfall, lesson, method). Open any entry in full with memory_read.",
    parameters: Type.Object({
      scope: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("organization"), Type.Literal("project"), Type.Literal("subtree"), Type.Literal("agent")])),
      kind: Type.Optional(Type.Union([Type.Literal("preference"), Type.Literal("fact"), Type.Literal("decision"), Type.Literal("pitfall"), Type.Literal("lesson"), Type.Literal("method")])),
      include_expired: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const site = await factSite(api, api.conversationId, context);
      if (!policy.enabled(site.root)) {
        return { output: [{ type: "text", text: "Cross-conversation memory recall is turned off." }], details: { matches: 0, disabled: true } as JsonObject };
      }
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      const agent = await api.agent(context);
      const handsOn = binding?.kind !== "study" && [...agent.tools, ...agent.deferred].some((tool) => tool.name === "work_start" || tool.name === "plan_make");
      const { entries } = await engine.listMemory(scopesOf(binding), {
        scope: args.scope,
        kind: args.kind,
        includeExpired: Boolean(args.include_expired),
        limit: args.limit,
        proposalId: binding?.preview,
        methods: methods.mode(site.root) === "on" && handsOn,
      });
      const refs: MemoryExposureRef[] = entries.map((line) => ({
        id: line.id,
        version: line.version,
        ...(line.content_digest ? { content_digest: line.content_digest } : {}),
      }));
      if (entries.length) {
        await recordMemoryExposure(harness(), api.conversationId, context, {
          root: site.root,
          directRefs: refs,
          known: entries.map((line) => ({ id: line.id, text: line.headline, headline: line.headline, version: line.version, ...(line.content_digest ? { content_digest: line.content_digest } : {}) })),
        });
        facts.record(
          ...entries
            .filter((line) => !line.id.startsWith("u-"))
            .map((line) => ({ ...site, kind: "listed" as const, asset_id: line.id, version: line.version, detail: { memory: line.scope, via: "list", ...(line.kind === "method" ? { method: true } : {}) } })),
        );
      }
      const text = entries.length ? entries.map(indexLine).join("\n") : "No remembered entries match these filters.";
      return { output: [{ type: "text", text }], details: { matches: entries.length, ...(refs.length ? { refs } : {}) } as JsonObject };
    },
  });
}

/** Lightweight sanitize-only beforeRequest extension for Forge / Plugin Forge builders (W3-RQ2-P1-11):
 * scrubs withdrawn/disabled memories from toolResults/messages BEFORE compaction without injecting recall prompts. */
export function memorySanitizeOnlyExtension(
  engine: EngineClient,
  policy: MemoryPolicy = DEFAULT_MEMORY_POLICY,
  harness: () => Harness | undefined = () => undefined,
) {
  return defineExtension({
    name: "memory-sanitize-only",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const site = await factSite(api, api.conversationId, context);
          const host = harness();
          await replayPendingExposureReceipts(engine, host, context, conversationKey(api.conversationId));
          const exposure = await api.snapshot(MemoryExposureDoc, api.conversationId, context);
          const unitInfo = await api.snapshot(UnitInfoDoc, api.conversationId, context);
          const conv = host ? await host.conversation(api.conversationId, context) : undefined;
          const rootMap = conv ? rootByUserTimestamp((await conv.context(context)).entries) : undefined;
          const activeRoot = latestUserRoot(request.messages, rootMap) ?? site.root;
          const enabled = policy.enabled(activeRoot);
          const selfScopes = scopesOf(binding);
          const selfScopeKey = JSON.stringify(selfScopes);
          const parentId = unitInfo?.parent ? parseConversationId(unitInfo.parent) : undefined;
          const parentBinding = parentId !== undefined ? await api.snapshot(BindingDoc, parentId, context) : undefined;
          const pinnedParentScopes = parentBinding ? pinScopesToProject(scopesOf(parentBinding), binding?.project) : undefined;
          const parentScopeKey = pinnedParentScopes ? JSON.stringify(pinnedParentScopes) : undefined;
          const [sanitization, delegationSanitization] = await Promise.all([
            fetchMemorySanitization(engine, selfScopes, enabled, exposure),
            pinnedParentScopes && parentScopeKey !== selfScopeKey
              ? fetchMemorySanitization(engine, pinnedParentScopes, enabled, exposure)
              : Promise.resolve(undefined),
          ]);
          const originSanitization = await resolveOriginSanitizations(
            engine,
            binding,
            enabled,
            exposure,
            unitInfo?.delegationMemoryRefs ?? [],
          );
          if (delegationSanitization && parentScopeKey && !originSanitization.has(parentScopeKey)) {
            originSanitization.set(parentScopeKey, delegationSanitization);
          }
          const { taintedUnitNames, taintedPlanIds } = await computeTaintedDerivedArtifacts(
            api,
            api.conversationId,
            { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
            context,
            engine,
          );
          const scrubbed = sanitizeMessagesForMemory(request.messages, {
            ...sanitization,
            ...(delegationSanitization ? { delegationSanitization } : {}),
            ...(originSanitization.size ? { originSanitization } : {}),
            exposure,
            rootByTimestamp: rootMap,
            ...(unitInfo?.delegationMemoryRefs?.length ? { delegationMemoryRefs: unitInfo.delegationMemoryRefs } : {}),
            ...(taintedUnitNames?.size ? { taintedUnitNames } : {}),
            ...(taintedPlanIds?.size ? { taintedPlanIds } : {}),
          });
          return scrubbed.changed ? { messages: scrubbed.messages } : undefined;
        },
      }),
    ],
  });
}

/** What a work unit has of memory: it reads it and never writes, since what the user says reaches it only in a brief. */
export function memoryRecallExtension(
  engine: EngineClient,
  facts: WorkFactsWriter,
  methods: MethodsSwitch = METHODS_ON,
  words: RecallText = OWN_WORDS,
  policy: MemoryPolicy = DEFAULT_MEMORY_POLICY,
  harness: () => Harness | undefined = () => undefined,
) {
  return defineExtension({
    name: "memory-recall",
    tools: [readTool(engine, harness, facts, policy), searchTool(engine, harness, facts, methods, policy), listTool(engine, harness, facts, methods, policy)],
    hooks: [recall(engine, harness, facts, unitMemoryNote, methods, words, policy)],
  });
}

/** The user's message that started this turn (with its entry id and root for unified source provenance), or undefined
 * when the turn began otherwise: a round's brief, a unit's report, a platform event. Memory is written only from what the user says. */
async function userTurn(
  harness: Harness,
  conversationId: ConversationId,
  context: Context,
): Promise<{ entryId: number; root?: string; text: string } | undefined> {
  const conversation = await harness.conversation(conversationId, context);
  if (!conversation) return undefined;
  const page = await conversation.entries({ order: "descending" }, 40, undefined, context);
  for (const entry of page.items) {
    if (entry.kind === "raqs.user") {
      const data = (entry.data as { text?: string; root?: string } | undefined) ?? {};
      return {
        entryId: Number(entry.id),
        ...(typeof data.root === "string" && data.root ? { root: data.root } : {}),
        text: String(data.text ?? ""),
      };
    }
    if (TURN_STARTS.has(entry.kind)) return undefined;
  }
  return undefined;
}

/** Entries that start a turn without the user speaking. */
const TURN_STARTS = new Set(["raqs.round", "raqs.work-report", "raqs.forge-event", "raqs.turn-guard", "pi.user"]);

const plainText = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

export function memoryExtension(
  engine: EngineClient,
  harness: () => Harness | undefined,
  facts: WorkFactsWriter,
  methods: MethodsSwitch = METHODS_ON,
  words: RecallText = OWN_WORDS,
  policy: MemoryPolicy = DEFAULT_MEMORY_POLICY,
  onForget?: (conversation: ConversationId, scopes: [string, string][], context: Context) => Promise<void>,
) {
  return defineExtension({
    name: "memory",
    sections: [section("memory", () => MEMORY_RULES, { tag: false })],
    tools: [
      defineTool({
        name: "memory_save",
        description:
          "Remember something the user stated as lasting, for later conversations. About the user (scope user): a preference about how they want work done or reported, or a fact about them or their setup. About the research: a decision, a pitfall or a fact that holds for all their research (scope organization), for this project (scope project), for your group (scope group: you and every agent under you, now and later), or for your own work (scope agent; a lesson too). A rule the user sets for their research, such as the costs, universe or windows to use, is a decision about the research, not a preference. Save only what the user said, in one sentence; never your own guesses, research results (those are in reports) or project measurement defaults (the user sets those in the project). replaces names an entry it updates.",
        parameters: Type.Object({
          // What each scope holds is the description's: said once.
          scope: Type.Union([Type.Literal("user"), Type.Literal("organization"), Type.Literal("project"), Type.Literal("group"), Type.Literal("agent")]),
          kind: Type.Union([Type.Literal("preference"), Type.Literal("fact"), Type.Literal("decision"), Type.Literal("pitfall"), Type.Literal("lesson"), Type.Literal("method")], { description: "preference only about the user, including what a piece of work must contain or how it is reported (every agent doing that work reads it); lesson only about your own work; method: how the user wants a kind of work split among roles, handed along or checked back by another role, for all research or the project, its first sentence saying when it applies, in terms of roles, never naming an agent (only agents that hand work on read it)" }),
          text: Type.String({ minLength: 3, maxLength: 500, description: "Only the standing rule itself. Omit one-off exceptions, temporary values, and examples even when mentioned in the same message." }),
          applies: Type.Optional(Type.String({ maxLength: 300, description: "Where it holds, when narrower than its scope, e.g. 'A-share backtests before 2023-08-28'" })),
          quote: Type.String({ minLength: 2, maxLength: 500, description: "Copy the shortest exact span of the user's message in this turn that establishes the standing rule." }),
          valid_from: Type.Optional(Type.String({ description: "Only an explicit user-stated timezone-aware ISO8601 start for this memory entry, inclusive; not historical market applicability. Not for scope user." })),
          valid_until: Type.Optional(Type.String({ description: "Only an explicit user-stated timezone-aware ISO8601 expiry for this memory entry, exclusive. Never invent an expiry." })),
          confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Only explicitly stated confidence; requires confidence_basis, never a calibrated truth probability." })),
          confidence_basis: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "The user's stated basis for their declared confidence." })),
          replaces: Type.Optional(Type.String()),
        }),
        execute: async (args, api, context) => {
          const host = harness();
          const turn = host ? await userTurn(host, api.conversationId, context) : undefined;
          if (turn === undefined) throw new Error("memory_user_turn: memory is saved only from what the user says; this turn did not start with the user's message");
          if (!plainText(turn.text).includes(plainText(args.quote))) throw new Error("memory_quote: quote the user's own words from their message in this turn");
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          if (args.scope === "project" && !binding?.project) throw new Error("This conversation is not in a project; save it for all research, about the user or about your own work instead");
          const owner = args.scope === "user" || args.scope === "organization" ? "" : args.scope === "project" ? binding!.project! : (binding?.node ?? ROOT);
          const localKey = conversationKey(api.conversationId);
          const convEntry = (await api.snapshot(ConversationsDoc, context))?.items[localKey];
          const engineConvKey = conversationEngineKey(convEntry, localKey);
          const saved = await engine.saveMemory({
            // A group is the engine's subtree of this agent (platform design §49.9).
            scope: args.scope === "group" ? "subtree" : args.scope,
            owner,
            kind: args.kind,
            text: args.text,
            ...(args.applies ? { applies: args.applies } : {}),
            ...(args.valid_from != null ? { valid_from: args.valid_from } : {}),
            ...(args.valid_until != null ? { valid_until: args.valid_until } : {}),
            ...(args.confidence != null ? { confidence: args.confidence } : {}),
            ...(args.confidence_basis != null ? { confidence_basis: args.confidence_basis } : {}),
            source: {
              conversation: engineConvKey,
              call: api.callId,
              entry: turn.entryId,
              ...(turn.root ? { root: turn.root } : {}),
              quote: args.quote,
              origin: "memory_save",
            },
            ...(args.replaces ? { replaces: args.replaces } : {}),
          });
          const site = await factSite(api, api.conversationId, context);
          const savedId = typeof saved.id === "string" ? saved.id : undefined;
          const savedVersion = typeof saved.version === "string" ? saved.version : undefined;
          const savedDigest = typeof saved.content_digest === "string" ? saved.content_digest : undefined;
          if (savedId) {
            await recordMemoryExposure(host, api.conversationId, context, {
              root: site.root,
              directRefs: [{ id: savedId, ...(savedVersion ? { version: savedVersion } : {}), ...(savedDigest ? { content_digest: savedDigest } : {}) }],
              known: [{ id: savedId, text: args.text, ...(savedVersion ? { version: savedVersion } : {}), ...(savedDigest ? { content_digest: savedDigest } : {}) }],
            });
            await replayPendingExposureReceipts(engine, host, context, conversationKey(api.conversationId));
          }
          return {
            output: [{ type: "text", text: JSON.stringify(saved) }],
            details: {
              scope: args.scope,
              ...(savedId ? { id: savedId } : {}),
              ...(savedVersion ? { version: savedVersion } : {}),
              ...(savedDigest ? { content_digest: savedDigest } : {}),
            },
          };
        },
      }),
      defineTool({
        name: "memory_forget",
        description: "Withdraw a remembered entry the user took back or that turned out wrong.",
        parameters: Type.Object({ id: Type.String() }),
        execute: async (args, api, context) => {
          const scopes = scopesOf(await api.snapshot(BindingDoc, api.conversationId, context));
          const withdrawn = await engine.forgetMemory(args.id, scopes);
          await recordMemoryExposure(harness(), api.conversationId, context, { forgottenId: args.id });
          await onForget?.(api.conversationId, scopes, context);
          return { output: [{ type: "text", text: JSON.stringify(withdrawn) }], details: {} };
        },
      }),
      readTool(engine, harness, facts, policy),
      searchTool(engine, harness, facts, methods, policy),
      listTool(engine, harness, facts, methods, policy),
    ],
    hooks: [recall(engine, harness, facts, memoryNote, methods, words, policy)],
  });
}
