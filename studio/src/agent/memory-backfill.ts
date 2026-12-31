// Memory Harness background backfill discovery and admission (roadmap §3.5 #memory-backfill).
//
// Architectural invariants:
// 1. Formal user-turn completion in main user conversations ONLY registers a pending turn reference in
//    `BackfillCursorDoc` (locking in that turn's `project` and `node` binding) and notifies `MemoryMaintainer`.
//    It does NOT call an LLM per turn and does NOT couple into `beforeCompact` (`pi.compaction` leaves
//    underlying `raqs.user` entries intact for the historical entries reader).
// 2. `MemoryMaintainer` accumulates pending turns per conversation and triggers one batched evaluation
//    on idle debounce OR when pending turns reach the burst threshold — covering 1-turn short conversations
//    via idle, coalescing rapid bursts, and resolving cross-turn clarifications, reversals, multi-turn saves,
//    and temporary exceptions in one view.
// 3. Contiguous pending turns with distinct `(project, node)` bindings are split into homogeneous chunks so
//    existing-memory lookup and scope validation never leak across projects when a user moves a conversation.
// 4. Authoritative Studio source-validity check (`verifyBackfillSource`) runs BOTH before LLM evaluation
//    (Gate 1) AND again before recording/admitting candidates & advancing watermark (Gate 2): rejects reverted
//    turns (`taken_back`), off-track Episodes (`off_track_episode`), direct/Episode soft resets (`reset_boundary`),
//    and trial/non-main conversations. Normal `pi.compaction` stays valid.
// 5. Oversized raw pastes/log dumps are guarded by collapsing large code/log/table/repetitive blocks while
//    preserving surrounding human instructions; pure bulk dumps with no human prose skip LLM evaluation at
//    0 tokens. Verbatim quote verification always checks against the FULL untruncated `raqs.user` original.
// 6. Mode discipline: `off` does zero work; `shadow` writes ONLY to `shadows.jsonl` (0 memory mutations);
//    `on` admits Gate-2-verified candidates directly through the engine's unified `Memory.save()` contract
//    (with durable engine-side `memory_backfill_ledger` idempotency + non-resurrection and `MemoryExposureDoc`
//    hard-penetration linkage), writing zero `shadows.jsonl` entries (§61.7). Watermark advances ONLY after
//    recording/admission finishes; transient failures preserve exact retry position.

import type { Context } from "@earendil-works/chord/context";
import { Type, type AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";
import { ROOT } from "../agents/organization.ts";
import type { EngineClient, JsonValue, MemoryEntryView, ProposalItem } from "../engine/client.ts";
import { logger } from "../log.ts";
import { type ModelChoice, SHORT_CALL } from "../models/index.ts";
import { decisionMode, type DecisionMode } from "../shared/decisions.ts";
import {
  BindingDoc,
  type Binding,
  ConversationsDoc,
  conversationId,
  conversationKey,
  type ExecutionSnapshot,
  resolveLocalConversation,
  TurnDoc,
} from "./documents.ts";
import { EpisodeDoc, type Part, type SoftRestartRecord } from "./episodes.ts";
import {
  exposureRefsForRoot,
  fetchMemorySanitization,
  isExposureRefInvalid,
  type MemoryExposure,
  MemoryExposureDoc,
  type MemorySanitization,
  redactMemoryText,
  replayPendingExposureReceipts,
  resolveOriginSanitizations,
  scopesOf,
} from "./memory.ts";
import { backgroundRoot, UnitInfoDoc } from "./work.ts";

const log = logger("memory-backfill");

const PRECEDING_QUESTION_MAX_CHARS = 600;
const MAX_EXISTING_MEMORIES = 40;
const USER_TEXT_VERBATIM_LIMIT = 4_000;
const USER_TEXT_HEAD_CHARS = 2_000;
const USER_TEXT_TAIL_CHARS = 2_000;
const FENCED_BLOCK_COLLAPSE_CHARS = 800;
const BULK_LINE_RUN_THRESHOLD = 8;
const REPETITIVE_SKELETON_THRESHOLD = 10;
const MIN_MEANINGFUL_PROSE_CHARS = 12;

export const DEFAULT_BACKFILL_IDLE_MS = 45_000;
export const DEFAULT_BACKFILL_BURST_TURNS = 6;
export const DEFAULT_BACKFILL_MAX_BATCH_TURNS = 12;
export const DEFAULT_BACKFILL_RETRY_BASE_MS = 15_000;
export const DEFAULT_BACKFILL_MAX_RETRIES = 3;

export type BackfillMode = "off" | "shadow" | "on";

export type BackfillScope = "user" | "organization" | "project" | "group" | "agent";

export type BackfillConfirmationReason =
  | "organization_scope"
  | "group_scope"
  | "updates_existing_memory"
  | "user_narrowed_scope"
  | "same_scope_topic_overlap"
  | "ambiguous_withdrawn_candidate"
  | "concurrent_scope_change";

export type BackfillAdmissionOutcome = {
  source_key: string;
  scope: BackfillScope;
  kind: BackfillKind;
  text: string;
  status:
    | "admitted"
    | "replaced"
    | "pending_confirmation"
    | "unchanged"
    | "skipped_withdrawn"
    | "skipped_stale_source"
    | "refused";
  id?: string;
  proposal_id?: string;
  confirmation_reason?: BackfillConfirmationReason;
  version?: string;
  error?: string;
};
export type BackfillKind = "preference" | "fact" | "decision" | "pitfall" | "lesson" | "method";
export type BackfillTriggerReason = "idle" | "burst" | "flush" | "recovery";

export type PendingBackfillTurn = {
  entryId: number;
  root: string;
  /** Project binding locked in when this turn completed (protects against later conversation project moves). */
  project: string | null;
  /** Organization node locked in when this turn completed. */
  node: string;
  completedAt: number;
};

export type BackfillCursorState = {
  /** Highest contiguous `entryId` where every formal user turn `<= watermarkEntryId` has been settled. */
  watermarkEntryId: number;
  /** Completed formal user turns strictly above `watermarkEntryId`, ascending by `entryId`. */
  pending: PendingBackfillTurn[];
  /** Individual `entryId`s strictly above `watermarkEntryId` already settled while an earlier turn remained unsettled. */
  settledEntryIds?: number[];
};

/** Durable per-conversation backfill cursor and pending batch queue, stored alongside transcripts in `agent.sqlite`. */
export const BackfillCursorDoc = defineDoc<BackfillCursorState>({
  kind: "raqs.memory-backfill",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ watermarkEntryId: 0, pending: [], settledEntryIds: [] }),
});

export type PersistedBackfillShadow = {
  id: string;
  at: number;
  root: string | null;
  conversation: string;
  inputs: Record<string, string | number | boolean | null>;
  record: BackfillShadowRecord;
  /** `true` once projected to `shadows.jsonl`; `false` keeps the durable record queued for log replay on I/O recovery. */
  exported: boolean;
};

export type BackfillShadowState = {
  records: PersistedBackfillShadow[];
};

/** Durable per-conversation shadow evaluation records committed atomically alongside `BackfillCursorDoc` watermark.
 * `shadows.jsonl` is derived from these committed records so log I/O failures never silently drop measured batches. */
export const BackfillShadowDoc = defineDoc<BackfillShadowState>({
  kind: "raqs.memory-backfill-shadow",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ records: [] }),
});

export type BackfillSourceRef = {
  conversationId: ConversationId;
  conversationKey: string;
  entryId: number;
  root: string;
  project?: string | null;
  node?: string;
};

export type InvalidSourceReason =
  | "missing_conversation"
  | "not_main_conversation"
  | "plan_mode"
  | "background_root"
  | "missing_entry"
  | "taken_back"
  | "off_track_episode"
  | "reset_boundary"
  | "empty_or_skipped";

export type ConversationAuthoritativeState = {
  conversationExists: boolean;
  isMainConversation: boolean;
  decisions: DecisionMode;
  inPlanMode: boolean;
  binding: Binding | undefined;
  turnExecutions: Readonly<Record<string, ExecutionSnapshot>>;
  episodeParts: readonly Part[];
  episodeRestarts: readonly SoftRestartRecord[];
  entries: readonly EntryRecord[];
  omitted: ReadonlySet<number>;
};

export type SourceValidity =
  | {
      valid: true;
      entry: EntryRecord;
      userText: string;
      binding: Binding | undefined;
      state: ConversationAuthoritativeState;
      entries: readonly EntryRecord[];
      omitted: ReadonlySet<number>;
    }
  | {
      valid: false;
      reason: InvalidSourceReason;
    };

export type SavedInTurn = {
  id: string | null;
  scope: string;
  kind: string;
  text: string;
  applies?: string;
  quote?: string;
  replaces?: string;
};

export type ExistingMemoryBrief = {
  id: string;
  scope: string;
  owner?: string;
  kind: string;
  text: string;
  applies?: string;
};

export type PasteGuardMode = "verbatim" | "guarded_prose" | "head_tail_trimmed" | "skipped_bulk_paste";

export type PasteGuardResult = {
  mode: PasteGuardMode;
  originalChars: number;
  keptChars: number;
  omittedChars: number;
  promptText: string;
};

export type BackfillTurnEvidence = {
  source: {
    conversation: string;
    entry_id: number;
    root: string;
    source_key: string;
  };
  project: string | null;
  node: string;
  allowedScopes: BackfillScope[];
  /** Full untruncated `raqs.user` text (used for verbatim quote verification & exact spans). */
  userText: string;
  /** Paste-guarded text and telemetry actually passed to the shadow evaluator model. */
  pasteGuard: PasteGuardResult;
  precedingQuestion: string | null;
  savedInTurn: SavedInTurn[];
};

export type BackfillBatchEvidence = {
  conversation: string;
  project: string | null;
  node: string;
  allowedScopes: BackfillScope[];
  existingMemories: ExistingMemoryBrief[];
  turns: BackfillTurnEvidence[];
};

export type RawBackfillCandidate = {
  source_entry_id?: JsonValue;
  supporting_entry_ids?: JsonValue;
  lasting_intent?: JsonValue;
  scope?: JsonValue;
  kind?: JsonValue;
  text?: JsonValue;
  applies?: JsonValue;
  quote?: JsonValue;
  relation?: JsonValue;
  related_memory_id?: JsonValue;
  scope_narrowed_by_user?: JsonValue;
  why?: JsonValue;
};

export type BackfillCandidate = {
  scope: BackfillScope;
  kind: BackfillKind;
  text: string;
  applies?: string;
  quote: string;
  quote_span: { start: number; end: number } | null;
  relation: "new" | "updates" | "conflicts_with";
  related_memory_id?: string;
  scope_narrowed_by_user?: boolean;
  admission_gate?: "auto_admit" | "needs_confirmation";
  confirmation_reason?: BackfillConfirmationReason;
  why: string;
  supporting_entry_ids?: number[];
  source: {
    conversation: string;
    entry_id: number;
    root: string;
    source_key: string;
    project: string | null;
    node: string;
  };
};

export type BackfillRejectedCandidate = {
  raw: RawBackfillCandidate;
  reasons: string[];
};

export type BackfillBatchEvaluationResult = {
  rawCandidates: RawBackfillCandidate[];
  alreadyCovered: { entry_id: number | null; summary: string }[];
  supersededInBatch: { entry_id: number | null; by_entry_id: number | null; why: string }[];
  ignoredTemporary: { entry_id: number | null; quote: string; why: string }[];
  reasoning: string;
  model: string;
  elapsedMs: number;
  usage: { input: number; output: number; cacheRead: number; totalTokens: number } | null;
  parseError?: string;
};

export type BackfillTurnOutcome = {
  entry_id: number;
  root: string;
  source_key: string;
  project: string | null;
  node: string;
  status:
    | "evaluated"
    | "skipped_invalid_source"
    | "skipped_bulk_paste"
    | "rejected_stale_source";
  invalid_reason?: InvalidSourceReason;
  user_chars?: number;
  kept_chars?: number;
  paste_guard?: PasteGuardMode;
  had_preceding_question?: boolean;
  saved_in_turn_count?: number;
};

export type BackfillShadowRecord = {
  version: "memory-backfill-shadow-v2";
  shadow_id?: string;
  mode: "batch";
  trigger: BackfillTriggerReason;
  conversation: string;
  project: string | null;
  node: string;
  watermark_before: number;
  watermark_after: number;
  watermark_advanced: boolean;
  status:
    | "evaluated"
    | "skipped_all"
    | "rejected_stale_batch"
    | "evaluation_failed";
  turns: BackfillTurnOutcome[];
  admissible_candidates: BackfillCandidate[];
  rejected_candidates: BackfillRejectedCandidate[];
  already_covered?: { entry_id: number | null; summary: string }[];
  superseded_in_batch?: { entry_id: number | null; by_entry_id: number | null; why: string }[];
  ignored_temporary?: { entry_id: number | null; quote: string; why: string }[];
  reasoning?: string;
  model?: string;
  elapsed_ms: number;
  usage?: { input: number; output: number; cacheRead: number; totalTokens: number } | null;
  error?: string;
};

/** Stable idempotency key for a formal user turn source (also prevents auto-recreation after withdrawal). */
export function backfillSourceKey(convKey: string, entryId: number, root: string): string {
  return `${convKey}:${entryId}:${root}`;
}

/** Normalize text identically to memory_save quote verification (studio/src/agent/memory.ts). */
export function normalizeQuoteText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Allowed memory write scopes mirroring `raqs/memory.py` `_owner` for a locked `(project, node)` binding. */
export function allowedScopesFor(project: string | null, node: string): BackfillScope[] {
  return [
    "user",
    "organization",
    ...(project ? (["project"] as const) : []),
    ...(node !== ROOT ? (["group"] as const) : []),
    "agent",
  ];
}

/** Read all entries of a conversation in ascending id order (works identically before and after `pi.compaction`). */
async function readAllEntries(harness: Harness, id: ConversationId, context: Context): Promise<EntryRecord[]> {
  const conversation = await harness.conversation(id, context);
  if (!conversation) return [];
  const entries: EntryRecord[] = [];
  let cursor: Parameters<typeof conversation.entries>[2];
  while (true) {
    const page = await conversation.entries({ order: "ascending" }, 500, cursor, context);
    entries.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  return entries;
}

/** Collect omitted entry IDs from all `raqs.revert` entries. */
export function omittedEntryIds(entries: readonly EntryRecord[]): Set<number> {
  const omitted = new Set<number>();
  for (const entry of entries) {
    if (entry.kind !== "raqs.revert") continue;
    for (const edit of entry.edits ?? []) {
      if (edit.action === "omit") omitted.add(Number(edit.target));
    }
    const turn = (entry.data as { turn?: unknown } | undefined)?.turn;
    if (typeof turn === "number" || (typeof turn === "string" && /^\d+$/.test(turn))) omitted.add(Number(turn));
  }
  return omitted;
}

/** Load authoritative Studio conversation state ONCE for evaluating or re-checking an entire batch. */
export async function loadConversationAuthoritativeState(
  harness: Harness,
  id: ConversationId,
  convKey: string,
  context: Context,
): Promise<ConversationAuthoritativeState> {
  const [conversationsDoc, unitInfo, binding, turnDoc, episodeDoc, conversation] = await Promise.all([
    harness.snapshot(ConversationsDoc, context),
    harness.snapshot(UnitInfoDoc, id, context),
    harness.snapshot(BindingDoc, id, context),
    harness.snapshot(TurnDoc, id, context),
    harness.snapshot(EpisodeDoc, id, context),
    harness.conversation(id, context),
  ]);
  const convEntry = conversationsDoc?.items[convKey];
  const isMainConversation = Boolean(!unitInfo?.name && !binding?.trial && convEntry);
  const decisions = decisionMode(convEntry?.decisions);
  const inPlanMode = decisions === "plan";
  const turnExecutions = turnDoc?.executions ?? {};
  if (!conversation) {
    return {
      conversationExists: false,
      isMainConversation,
      decisions,
      inPlanMode,
      binding,
      turnExecutions,
      episodeParts: episodeDoc?.parts ?? [],
      episodeRestarts: episodeDoc?.restarts ?? [],
      entries: [],
      omitted: new Set(),
    };
  }
  const entries = await readAllEntries(harness, id, context);
  return {
    conversationExists: true,
    isMainConversation,
    decisions,
    inPlanMode,
    binding,
    turnExecutions,
    episodeParts: episodeDoc?.parts ?? [],
    episodeRestarts: episodeDoc?.restarts ?? [],
    entries,
    omitted: omittedEntryIds(entries),
  };
}

/** Authoritative check for one source turn against an already-loaded conversation state snapshot. */
export function verifyBackfillSourceAgainstState(
  state: ConversationAuthoritativeState,
  source: Pick<BackfillSourceRef, "entryId" | "root">,
  options?: { ignorePlanMode?: boolean },
): SourceValidity {
  if (!source.root || backgroundRoot(source.root)) return { valid: false, reason: "background_root" };
  if (!state.isMainConversation) return { valid: false, reason: "not_main_conversation" };
  // A turn that executed in Plan mode is NEVER valid memory provenance (even when `ignorePlanMode` allows
  // inspecting an earlier Auto-mode turn while the conversation is later toggled to Plan mode).
  const recordedExec = state.turnExecutions[source.root];
  if (recordedExec && decisionMode(recordedExec.decisions) === "plan") {
    return { valid: false, reason: "plan_mode" };
  }
  if (!options?.ignorePlanMode && state.inPlanMode) return { valid: false, reason: "plan_mode" };
  if (!state.conversationExists) return { valid: false, reason: "missing_conversation" };

  const target = state.entries.find((entry) => Number(entry.id) === source.entryId && entry.kind === "raqs.user");
  if (!target) return { valid: false, reason: "missing_entry" };

  const data = (target.data ?? {}) as { text?: unknown; root?: unknown; skipped?: unknown; decisions?: unknown };
  if (typeof data.root === "string" && data.root && data.root !== source.root) {
    return { valid: false, reason: "missing_entry" };
  }
  if (!recordedExec && typeof data.decisions === "string" && decisionMode(data.decisions) === "plan") {
    return { valid: false, reason: "plan_mode" };
  }

  // 1. Taken back via revert / edit.
  if (state.omitted.has(source.entryId)) return { valid: false, reason: "taken_back" };

  // 2. Discarded in an off-track Episode part (`wrong=true`).
  const inWrongEpisode = state.episodeParts.some(
    (part) =>
      Boolean(part.wrong) &&
      (part.roots.includes(source.root) || Boolean(part.items?.some((item) => item.root === source.root))),
  );
  if (inWrongEpisode) return { valid: false, reason: "off_track_episode" };

  // 3. Check every later reset boundary (`pi.reset` or non-compaction self-head reset) AFTER `source.entryId`.
  //    Normal `pi.compaction` stays valid. A soft restart preserves turns whose root sits in a clean (`!wrong`)
  //    EpisodePart AND is listed in that soft restart's `keptRoots`; a hard reset or later discard invalidates it.
  const laterResets = state.entries.filter(
    (entry) =>
      Number(entry.id) > source.entryId &&
      (entry.kind === "pi.reset" ||
        (entry.kind !== "pi.compaction" && entry.head !== undefined && Number(entry.head) === Number(entry.id))),
  );
  if (laterResets.length > 0) {
    const inCleanEpisode = state.episodeParts.some(
      (part) =>
        !part.wrong &&
        (part.roots.includes(source.root) || Boolean(part.items?.some((item) => item.root === source.root))),
    );
    const discardedByReset = laterResets.some((resetEntry) => {
      const resetId = Number(resetEntry.id);
      const soft = state.episodeRestarts.find((rec) => rec.resetEntryId === resetId);
      if (!soft) return true; // Hard reset (or untracked legacy reset) discards all earlier turns.
      if (soft.wrongRoots.includes(source.root)) return true;
      return !(inCleanEpisode && soft.keptRoots.includes(source.root));
    });
    if (discardedByReset) return { valid: false, reason: "reset_boundary" };
  }

  const userText = typeof data.text === "string" ? data.text.trim() : "";
  if (!userText || data.skipped === true) return { valid: false, reason: "empty_or_skipped" };

  return { valid: true, entry: target, userText, binding: state.binding, state, entries: state.entries, omitted: state.omitted };
}

/** Authoritative Studio source-validity check (Contract 3) for a single source reference. */
export async function verifyBackfillSource(
  harness: Harness,
  source: BackfillSourceRef,
  context: Context,
): Promise<SourceValidity> {
  if (!source.root || backgroundRoot(source.root)) return { valid: false, reason: "background_root" };
  const state = await loadConversationAuthoritativeState(harness, source.conversationId, source.conversationKey, context);
  return verifyBackfillSourceAgainstState(state, source);
}

/**
 * Split ascending pending turns into contiguous chunks sharing bindings and admission mode.
 * Prevents cross-project existing-memory leakage and preserves exact turn-time project attribution when
 * a user moves a conversation between projects mid-session.
 */
export function splitHomogeneousChunks(
  turns: readonly PendingBackfillTurn[],
  modeOf?: (turn: PendingBackfillTurn) => BackfillMode,
): PendingBackfillTurn[][] {
  const sorted = [...turns].sort((a, b) => a.entryId - b.entryId);
  const chunks: PendingBackfillTurn[][] = [];
  for (const turn of sorted) {
    const prev = chunks.at(-1);
    const prevLast = prev?.at(-1);
    if (prev && prevLast && prevLast.project === turn.project && prevLast.node === turn.node && modeOf?.(prevLast) === modeOf?.(turn)) {
      prev.push(turn);
    } else {
      chunks.push([turn]);
    }
  }
  return chunks;
}

/** Internal placeholder emitted by Pass 1 / Pass 2 / Pass 3 so Pass 2 never re-folds it as a JSON array. */
function isOmissionPlaceholderLine(trimmed: string): boolean {
  return trimmed.startsWith("[... omitted ") && trimmed.endsWith(" ...]");
}

/** Strict O(L) linear-time check for >=3 `key=value` tokens on a line (zero regex backtracking). */
function hasAtLeastThreeKvPairs(trimmed: string): boolean {
  const len = trimmed.length;
  let i = 0;
  let count = 0;
  while (i < len) {
    // Skip whitespace and commas separating tokens.
    while (i < len) {
      const ch = trimmed.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 13 || ch === 10 || ch === 44) {
        i += 1;
      } else {
        break;
      }
    }
    if (i >= len) break;
    const tokStart = i;
    let eqIdx = -1;
    while (i < len) {
      const ch = trimmed.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 13 || ch === 10 || ch === 44) break;
      if (ch === 61 && eqIdx === -1) eqIdx = i;
      i += 1;
    }
    const tokEnd = i;
    if (eqIdx > tokStart && eqIdx + 1 < tokEnd) {
      // Validate key matches `[A-Za-z_][A-Za-z0-9_.-]*` linearly.
      const first = trimmed.charCodeAt(tokStart);
      let validKey =
        (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95;
      for (let k = tokStart + 1; validKey && k < eqIdx; k += 1) {
        const c = trimmed.charCodeAt(k);
        validKey =
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95 ||
          c === 46 ||
          c === 45;
      }
      if (validKey) {
        count += 1;
        if (count >= 3) return true;
      }
    }
  }
  return false;
}

/** Check whether a line starts with 0-3 spaces followed by a CommonMark fence (` ``` ` or `~~~`). */
function parseOpeningFence(line: string): { char: string; count: number } | null {
  const len = line.length;
  let i = 0;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i += 1;
  if (i >= len) return null;
  const ch = line[i]!;
  if (ch !== "`" && ch !== "~") return null;
  let count = 0;
  while (i + count < len && line[i + count] === ch) count += 1;
  if (count < 3) return null;
  // CommonMark rule: backtick info strings may not contain any backtick (rejects inline ```npm test```!).
  if (ch === "`") {
    for (let k = i + count; k < len; k += 1) {
      if (line[k] === "`") return null;
    }
  }
  return { char: ch, count };
}

/** Check whether a line is a valid closing fence matching `fence` (0-3 spaces + >=count fence chars + optional spaces). */
function isClosingFence(line: string, fence: { char: string; count: number }): boolean {
  const len = line.length;
  let i = 0;
  while (i < len && i < 3 && line.charCodeAt(i) === 32) i += 1;
  let count = 0;
  while (i + count < len && line[i + count] === fence.char) count += 1;
  if (count < fence.count) return false;
  for (let k = i + count; k < len; k += 1) {
    const c = line.charCodeAt(k);
    if (c !== 32 && c !== 9 && c !== 13) return false;
  }
  return true;
}

/** Strict O(N) line-start fenced code block state machine (zero regex backtracking, never consumes inline fences). */
function transformFencedBlocks(input: string, onBlock: (block: string) => string): string {
  const lines = input.split("\n");
  const out: string[] = [];
  let inFence: { char: string; count: number } | null = null;
  let blockLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (inFence === null) {
      const opened = parseOpeningFence(line);
      if (opened !== null) {
        inFence = opened;
        blockLines = [line];
      } else {
        out.push(line);
      }
    } else {
      blockLines.push(line);
      if (isClosingFence(line, inFence)) {
        const block = blockLines.join("\n");
        out.push(onBlock(block));
        inFence = null;
        blockLines = [];
      }
    }
  }
  // Unclosed fence at EOF: preserve lines verbatim in single linear pass without rescanning.
  if (inFence !== null && blockLines.length > 0) {
    for (const line of blockLines) out.push(line);
  }
  return out.join("\n");
}

/** Normalize a line to a structural skeleton (digits -> #) to detect massive repetitive log/padding dumps. */
function lineSkeleton(line: string): string {
  const norm = line.trim().replace(/\d+/g, "#").replace(/\s+/g, " ");
  return norm.slice(0, 28);
}

/** Heuristic classifier for a single bulk machine-generated log / CSV / JSON / table / stacktrace line. */
function isBulkDataLine(line: string, repetitiveSkeletons: ReadonlySet<string>): boolean {
  const trimmed = line.trim();
  if (!trimmed || isOmissionPlaceholderLine(trimmed)) return false;
  if (trimmed.length >= 20 && repetitiveSkeletons.has(lineSkeleton(trimmed))) return true;
  if (/^(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}|\d{2}:\d{2}:\d{2}[.,]\d+|\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)[:\s|])/i.test(trimmed)) {
    return true;
  }
  if (/^(?:at\s+\S+\s+\(|File\s+"[^"]+",\s+line\s+\d+|Traceback\s+\(most recent call last\)|Caused by:)/i.test(trimmed)) {
    return true;
  }
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return true;
  }
  const commaCols = trimmed.split(",").length;
  const tabCols = trimmed.split("\t").length;
  const pipeCols = trimmed.split("|").length;
  if ((commaCols >= 4 || tabCols >= 4 || pipeCols >= 4) && /\d/.test(trimmed)) {
    return true;
  }
  if (hasAtLeastThreeKvPairs(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Guard oversized raw pastes/log dumps without losing surrounding human rules:
 * 1. Messages <= 4,000 chars pass through 100% verbatim.
 * 2. Oversized messages collapse large fenced blocks (>800 chars) and bulk log/CSV/JSON/repetitive runs (>=8 lines).
 * 3. If <12 meaningful human-prose characters remain, mark `skipped_bulk_paste` (0 LLM tokens!).
 * 4. Otherwise cap remaining prose to 2,000 head + 2,000 tail chars so rules before/after a huge paste stay intact.
 * Note: Verbatim quote verification ALWAYS runs against the FULL original `userText`.
 */
export function guardUserTextForBackfill(userText: string): PasteGuardResult {
  const originalChars = userText.length;
  if (originalChars <= USER_TEXT_VERBATIM_LIMIT) {
    return {
      mode: "verbatim",
      originalChars,
      keptChars: originalChars,
      omittedChars: 0,
      promptText: userText,
    };
  }

  let omittedChars = 0;
  // Pass 1: collapse oversized line-start fenced code/log blocks linearly in O(N).
  let text = transformFencedBlocks(userText, (block) => {
    if (block.length <= FENCED_BLOCK_COLLAPSE_CHARS) return block;
    omittedChars += block.length;
    return `\n[... omitted ${block.length} chars of fenced code/log block ...]\n`;
  });

  // Pass 2: collapse contiguous runs of bulk machine-generated log / CSV / JSON / stacktrace / repetitive lines.
  const lines = text.split("\n");
  const skeletonCounts = new Map<string, number>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length < 20 || isOmissionPlaceholderLine(trimmed)) continue;
    const sk = lineSkeleton(trimmed);
    skeletonCounts.set(sk, (skeletonCounts.get(sk) ?? 0) + 1);
  }
  const repetitiveSkeletons = new Set<string>(
    [...skeletonCounts.entries()].filter(([, count]) => count >= REPETITIVE_SKELETON_THRESHOLD).map(([sk]) => sk),
  );

  const keptLines: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (isBulkDataLine(lines[i]!, repetitiveSkeletons)) {
      let j = i;
      let runChars = 0;
      let nonEmpty = 0;
      while (j < lines.length && (lines[j]!.trim() === "" || isBulkDataLine(lines[j]!, repetitiveSkeletons))) {
        if (lines[j]!.trim() !== "") nonEmpty += 1;
        runChars += lines[j]!.length + (j + 1 < lines.length ? 1 : 0);
        j += 1;
      }
      if (nonEmpty >= BULK_LINE_RUN_THRESHOLD && runChars >= FENCED_BLOCK_COLLAPSE_CHARS) {
        omittedChars += runChars;
        keptLines.push(`[... omitted ${nonEmpty} lines (${runChars} chars) of pasted bulk log/table data ...]`);
        i = j;
        continue;
      }
    }
    keptLines.push(lines[i]!);
    i += 1;
  }
  text = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // Check whether any meaningful human prose remains outside omission placeholders.
  const withoutPlaceholders = text
    .replace(/\[\.\.\. omitted [^\]]+ \.\.\.\]/g, "")
    .replace(/\s+/g, "")
    .trim();
  if (withoutPlaceholders.length < MIN_MEANINGFUL_PROSE_CHARS) {
    return {
      mode: "skipped_bulk_paste",
      originalChars,
      keptChars: 0,
      omittedChars: Math.min(originalChars, Math.max(omittedChars, originalChars - withoutPlaceholders.length)),
      promptText: "",
    };
  }

  // Pass 3: if still above limit, keep conversational head + tail where users place instructions/rules.
  let mode: PasteGuardMode = omittedChars > 0 ? "guarded_prose" : "verbatim";
  if (text.length > USER_TEXT_VERBATIM_LIMIT) {
    const head = text.slice(0, USER_TEXT_HEAD_CHARS).trimEnd();
    const tail = text.slice(-USER_TEXT_TAIL_CHARS).trimStart();
    const cut = Math.max(0, text.length - head.length - tail.length);
    omittedChars += cut;
    text = `${head}\n\n[... omitted ${cut} middle chars of long user message ...]\n\n${tail}`;
    mode = "head_tail_trimmed";
  }

  return {
    mode,
    originalChars,
    keptChars: text.length,
    omittedChars: Math.min(originalChars, omittedChars),
    promptText: text,
  };
}

function isResetBoundaryEntry(entry: EntryRecord): boolean {
  return (
    entry.kind === "pi.reset" ||
    (entry.kind !== "pi.compaction" && entry.head !== undefined && Number(entry.head) === Number(entry.id))
  );
}

const FALLBACK_QUESTION_MAX_CHARS = 240;

/** Extract ONLY the final concise question sentence (explicitly ending in `?`/`？`) from assistant prose,
 * stripping line-start fenced code blocks linearly, blockquotes, and markdown tables so arbitrary summaries or tool echoes never bleed in. */
export function extractExplicitQuestionSentence(raw: string): string | null {
  const stripped = transformFencedBlocks(raw, () => "")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.startsWith(">") || t.startsWith("|")) return false;
      return true;
    })
    .join("\n")
    .trim();
  if (!stripped) return null;
  const paragraphs = stripped
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  for (let p = paragraphs.length - 1; p >= 0; p -= 1) {
    const para = paragraphs[p]!;
    // Split on sentence terminators including `?`/`？` so a question followed by closing remarks is preserved.
    const clauses = para
      .split(/(?<=[。!！;；?？])\s*|(?<=\.)\s+(?=[A-Z\u4e00-\u9fff])/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (let c = clauses.length - 1; c >= 0; c -= 1) {
      const clause = clauses[c]!;
      if (/[?？]["'”’）)\]]*$/.test(clause) && clause.length >= 4) {
        return clause.length <= FALLBACK_QUESTION_MAX_CHARS
          ? clause
          : clause.slice(-FALLBACK_QUESTION_MAX_CHARS).trim();
      }
    }
  }
  return null;
}

/**
 * Extract the minimal directly eliciting question context immediately preceding `targetEntry` — NEVER tool outputs,
 * external materials, or raw non-question assistant summaries — AND strictly bound to the same `(project, node)` &
 * valid source boundary so moving a conversation between projects, switching out of Plan mode, reverting, or
 * restarting NEVER leaks prior context.
 */
export type PrecedingQuestionMemoryGuard = {
  exposure?: MemoryExposure;
  sanitization: MemorySanitization;
  originSanitization?: ReadonlyMap<string, MemorySanitization>;
};

function isPrecedingTurnMemoryTainted(prevRoot: string, guard: PrecedingQuestionMemoryGuard): boolean {
  const { exposure, sanitization, originSanitization } = guard;
  const directRefs = exposureRefsForRoot(exposure, prevRoot, "direct");
  const listedRefs = exposureRefsForRoot(exposure, prevRoot, "listed");
  const anyOriginFailed = Boolean(originSanitization && [...originSanitization.values()].some((s) => s.lookupFailed));
  if (sanitization.lookupFailed || anyOriginFailed) {
    return directRefs.length > 0 || listedRefs.length > 0 || Boolean(exposure?.forgotten.length);
  }
  if (!sanitization.enabled) {
    return directRefs.length > 0;
  }
  const validity = { ...sanitization, exposure, ...(originSanitization?.size ? { originSanitization } : {}) };
  return directRefs.some((ref) => isExposureRefInvalid(ref, validity));
}

function sanitizeExtractedQuestionForMemory(
  question: string | null,
  prevRoot: string,
  guard?: PrecedingQuestionMemoryGuard,
): string | null {
  if (!question) return null;
  if (!guard) return question;
  if (prevRoot && isPrecedingTurnMemoryTainted(prevRoot, guard)) {
    return null;
  }
  const { sanitization, originSanitization } = guard;
  const allEntries = [
    ...sanitization.entries,
    ...(originSanitization ? [...originSanitization.values()].flatMap((s) => s.entries) : []),
  ];
  const redactTargets = sanitization.enabled
    ? allEntries.filter((entry) => !entry.active)
    : allEntries;
  if (redactTargets.length > 0 && redactMemoryText(question, redactTargets, "__RAQS_REDACTED_MEMORY__") !== question) {
    return null;
  }
  return question;
}

function extractMinimalPrecedingQuestion(
  state: ConversationAuthoritativeState,
  targetEntry: EntryRecord,
  targetBinding: { project: string | null; node: string },
  options?: { ignorePlanMode?: boolean; memoryGuard?: PrecedingQuestionMemoryGuard },
): string | null {
  const { entries, omitted } = state;
  const targetIndex = entries.findIndex((entry) => Number(entry.id) === Number(targetEntry.id));
  if (targetIndex <= 0) return null;

  // Locate the immediately preceding non-omitted assistant message and the user turn that produced it,
  // stopping hard at any reset boundary.
  let assistantEntry: EntryRecord | undefined;
  let prevUserEntry: EntryRecord | undefined;
  for (let i = targetIndex - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (omitted.has(Number(entry.id))) continue;
    if (isResetBoundaryEntry(entry)) return null;
    if (entry.kind === "raqs.user") {
      prevUserEntry = entry;
      break;
    }
    if (!assistantEntry && entry.kind === "pi.assistant") {
      assistantEntry = entry;
    }
  }

  let prevRoot = "";
  // Validate the preceding user turn's authoritative source validity AND `(project, node)` binding!
  if (prevUserEntry) {
    const prevData = (prevUserEntry.data ?? {}) as { root?: unknown; binding?: { project?: unknown; node?: unknown } };
    prevRoot = typeof prevData.root === "string" ? prevData.root.trim() : "";
    if (!prevRoot) return null;
    const prevCheck = verifyBackfillSourceAgainstState(
      state,
      { entryId: Number(prevUserEntry.id), root: prevRoot },
      { ignorePlanMode: options?.ignorePlanMode },
    );
    if (!prevCheck.valid) return null;

    const prevExec = state.turnExecutions[prevRoot];
    if (prevExec) {
      const prevProject = prevExec.binding.project ?? null;
      const prevNode = prevExec.binding.node ?? ROOT;
      if (prevProject !== targetBinding.project || prevNode !== targetBinding.node) {
        return null;
      }
    } else if (prevData.binding && typeof prevData.binding === "object") {
      const prevProject = typeof prevData.binding.project === "string" ? prevData.binding.project : null;
      const prevNode = typeof prevData.binding.node === "string" && prevData.binding.node ? prevData.binding.node : ROOT;
      if (prevProject !== targetBinding.project || prevNode !== targetBinding.node) {
        return null;
      }
    } else if (Object.keys(state.turnExecutions).length > 0) {
      // Fail closed when execution history is active but the preceding turn's binding is no longer verifiable.
      return null;
    } else {
      const currentProject = state.binding?.project ?? null;
      const currentNode = state.binding?.node ?? ROOT;
      if (currentProject !== targetBinding.project || currentNode !== targetBinding.node) {
        return null;
      }
    }
  }

  // 1. Highest priority: explicit structured question answer recorded on `targetEntry.data.question`.
  const data = (targetEntry.data ?? {}) as { question?: unknown };
  if (typeof data.question === "string" && data.question) {
    const modelContent = (targetEntry.model ?? []).find((msg) => msg.role === "user")?.content;
    const raw = typeof modelContent === "string" ? modelContent : "";
    const matched = /^Answer to your question "([\s\S]+?)":/.exec(raw);
    if (matched?.[1]) {
      return sanitizeExtractedQuestionForMemory(
        matched[1].trim().slice(0, PRECEDING_QUESTION_MAX_CHARS),
        prevRoot,
        options?.memoryGuard,
      );
    }
  }

  if (!assistantEntry) return null;
  // 2. Second priority: explicit structured `ask_user` toolCall question (NEVER surrounding prose).
  const askUserQuestions = (assistantEntry.model ?? []).flatMap((msg) =>
    msg.role === "assistant"
      ? msg.content.flatMap((block) => {
          if (block.type === "toolCall" && block.name === "ask_user") {
            const q = (block.arguments as { question?: unknown } | undefined)?.question;
            if (typeof q === "string" && q.trim()) return [q.trim()];
          }
          return [];
        })
      : [],
  );
  if (askUserQuestions.length > 0) {
    return sanitizeExtractedQuestionForMemory(
      askUserQuestions.at(-1)!.slice(0, PRECEDING_QUESTION_MAX_CHARS),
      prevRoot,
      options?.memoryGuard,
    );
  }

  // 3. Fallback: strictly extract ONLY an explicit concise closing question sentence ending in `?`/`？`
  //    from assistant text — NEVER pass raw non-question assistant summaries, tool echoes, or code blocks.
  const assistantText = (assistantEntry.model ?? [])
    .flatMap((msg) =>
      msg.role === "assistant"
        ? msg.content.flatMap((block) => (block.type === "text" && block.text.trim() ? [block.text.trim()] : []))
        : [],
    )
    .join("\n\n")
    .trim();
  if (!assistantText) return null;
  return sanitizeExtractedQuestionForMemory(
    extractExplicitQuestionSentence(assistantText),
    prevRoot,
    options?.memoryGuard,
  );
}

/** Collect every successful `memory_save` call executed during the target user turn (for per-requirement matching). */
export function extractSavedInTurn(entries: readonly EntryRecord[], targetEntryId: number, omitted: ReadonlySet<number>): SavedInTurn[] {
  const targetIndex = entries.findIndex((entry) => Number(entry.id) === targetEntryId);
  if (targetIndex < 0) return [];

  const calls = new Map<string, { scope: string; kind: string; text: string; applies?: string; quote?: string; replaces?: string }>();
  const saved: SavedInTurn[] = [];

  for (let i = targetIndex + 1; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (omitted.has(Number(entry.id))) continue;
    if (entry.kind === "raqs.user" || entry.kind === "pi.reset") break;

    for (const msg of entry.model ?? []) {
      if (msg.role === "assistant") {
        for (const block of msg.content) {
          if (block.type !== "toolCall" || block.name !== "memory_save") continue;
          const args = (block.arguments ?? {}) as Record<string, unknown>;
          calls.set(block.id, {
            scope: typeof args.scope === "string" ? args.scope : "",
            kind: typeof args.kind === "string" ? args.kind : "",
            text: typeof args.text === "string" ? args.text : "",
            ...(typeof args.applies === "string" && args.applies ? { applies: args.applies } : {}),
            ...(typeof args.quote === "string" && args.quote ? { quote: args.quote } : {}),
            ...(typeof args.replaces === "string" && args.replaces ? { replaces: args.replaces } : {}),
          });
        }
      } else if (msg.role === "toolResult" && msg.toolName === "memory_save" && !msg.isError) {
        const callArgs = calls.get(msg.toolCallId);
        if (!callArgs) continue;
        let id: string | null = null;
        try {
          const raw = msg.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
          const parsed = JSON.parse(raw) as { id?: unknown };
          if (typeof parsed.id === "string") id = parsed.id;
        } catch {
          // Keep id null if result JSON was non-standard.
        }
        saved.push({ id, ...callArgs });
      }
    }
  }
  return saved;
}

/** Build the strictly bounded, injection-free evidence payload for a single turn inside a batch. */
export function buildTurnEvidence(
  valid: Extract<SourceValidity, { valid: true }>,
  convKey: string,
  turn: Pick<PendingBackfillTurn, "entryId" | "root" | "project" | "node">,
  options?: { memoryGuard?: PrecedingQuestionMemoryGuard },
): BackfillTurnEvidence {
  return {
    source: {
      conversation: convKey,
      entry_id: turn.entryId,
      root: turn.root,
      source_key: backfillSourceKey(convKey, turn.entryId, turn.root),
    },
    project: turn.project,
    node: turn.node,
    allowedScopes: allowedScopesFor(turn.project, turn.node),
    userText: valid.userText,
    pasteGuard: guardUserTextForBackfill(valid.userText),
    precedingQuestion: extractMinimalPrecedingQuestion(
      valid.state,
      valid.entry,
      { project: turn.project, node: turn.node },
      { memoryGuard: options?.memoryGuard },
    ),
    savedInTurn: extractSavedInTurn(valid.entries, turn.entryId, valid.omitted),
  };
}

export type AuthorizedMemoriesSnapshotResult =
  | { ok: true; memories: ExistingMemoryBrief[]; snapshotVersion?: string; bucketVersions?: Record<string, string> }
  | { ok: false; error: string };

/**
 * Fetch read-only active memories strictly within the locked `(project, node)` authorized scopes via ONE atomic
 * single-transaction engine snapshot RPC (`POST /v1/memory/authorized-snapshot`) — zero unauthorized or cross-project
 * records ever cross the wire. Hard-penetration respect: when `memory_recall` is turned off (`recallEnabled === false`),
 * returns `{ ok: true, memories: [] }` without querying the engine. On engine/RPC failure, returns `{ ok: false }`
 * instead of silently downgrading to an empty memory store (which would hide existing-memory conflict checks).
 */
export async function fetchAuthorizedMemoriesForBackfill(
  engine: EngineClient,
  scope: { project: string | null; node: string },
  recallEnabled = true,
): Promise<AuthorizedMemoriesSnapshotResult> {
  if (!recallEnabled) return { ok: true, memories: [] };
  try {
    const binding: Binding = {
      kind: "workspace",
      node: scope.node,
      ...(scope.project ? { project: scope.project } : {}),
    };
    const snapshot = await engine.authorizedMemorySnapshot(scopesOf(binding), { limit: MAX_EXISTING_MEMORIES });
    const cardBriefs: ExistingMemoryBrief[] = (snapshot.card?.lines ?? []).map((line) => ({
      id: line.id,
      scope: "user",
      owner: "",
      kind: line.type,
      text: line.text,
    }));
    const entryBriefs: ExistingMemoryBrief[] = (snapshot.entries ?? []).map((entry) => ({
      id: entry.id,
      scope: entry.scope === "subtree" ? "group" : entry.scope,
      owner: entry.owner,
      kind: entry.kind,
      text: entry.text,
      ...(entry.applies ? { applies: entry.applies } : {}),
    }));
    return {
      ok: true,
      memories: [...cardBriefs, ...entryBriefs].slice(0, MAX_EXISTING_MEMORIES),
      ...(snapshot.snapshot_version ? { snapshotVersion: snapshot.snapshot_version } : {}),
      ...(snapshot.bucket_versions ? { bucketVersions: snapshot.bucket_versions } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn("backfill failed to read authorized existing memories; preserving unknown state", { error: message });
    return { ok: false, error: message };
  }
}

function findQuoteSpan(userText: string, quote: string): { start: number; end: number } | null {
  const exact = userText.indexOf(quote);
  if (exact >= 0) return { start: exact, end: exact + quote.length };
  const lower = userText.toLowerCase().indexOf(quote.toLowerCase());
  if (lower >= 0) return { start: lower, end: lower + quote.length };
  return null;
}

const VALID_SCOPES = new Set<BackfillScope>(["user", "organization", "project", "group", "agent"]);
const VALID_KINDS = new Set<BackfillKind>(["preference", "fact", "decision", "pitfall", "lesson", "method"]);

function parseEntryId(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

const EXPLICIT_SCOPE_NARROWING_PATTERN =
  /(?:今天先在|先在.{0,24}(?:项目|这里|这边|本组|小组|组|团队|策略组).{0,10}(?:存|记|试行|试用|测试|用)|先记在|先存在|暂时只(?:记|存|放)在|先只(?:记|存|放)在|只先(?:记|存|放)在|仅限.{0,20}(?:项目|当前项目|这里|本组|小组|策略组|团队|部门)|只在这个项目里(?:先)?(?:存|记)|只(?:在|对|给).{0,16}(?:本组|小组|策略组|团队)(?:内)?(?:生效|适用|用|存|记)|(?:策略组|小组|团队内|组内|本组).{0,6}(?:专用|仅限|试行|先用|先存|先记)|only\s+(?:save|store|keep|record|apply)\b.{0,32}\b(?:project|team|group|here|for\s+now)|for\s+now\b.{0,32}\b(?:save|store|keep|record)\b.{0,24}\b(?:project|team|group|here)|\b(?:team|group)[- ]only\b|\b(?:our|this)\s+(?:team|group)\s+only\b)/i;

const TOPIC_GENERIC_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "should", "must", "need", "needs",
  "use", "using", "used", "always", "never", "prefer", "prefers", "preferred", "default",
  "project", "rule", "rules", "memory", "work", "all", "research", "only", "when", "where",
  "项目", "偏好", "默认", "使用", "统一", "规则", "记住", "以后", "后续", "所有", "研究",
]);

function distinctiveTopicTerms(text: string): Set<string> {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  for (const match of lower.matchAll(/[a-z0-9_]{3,}/g)) {
    const word = match[0]!;
    if (!TOPIC_GENERIC_WORDS.has(word)) out.add(word);
  }
  for (const match of lower.matchAll(/\d{2,}(?:\.\d+)?%?|\d+(?:\.\d+)?%/g)) {
    out.add(match[0]!.replace(/%$/, ""));
  }
  for (const match of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]!;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!TOPIC_GENERIC_WORDS.has(bigram)) out.add(bigram);
    }
  }
  return out;
}

function hasSameScopeTopicOverlap(
  candidate: { scope: BackfillScope; text?: string; relation: BackfillCandidate["relation"] },
  owner: string | undefined,
  existingMemories: readonly ExistingMemoryBrief[] | undefined,
): boolean {
  if (!candidate.text || !existingMemories?.length) return false;
  const candNorm = normalizeQuoteText(candidate.text);
  const candTerms = distinctiveTopicTerms(candNorm);
  if (candTerms.size < 2) return false;
  const targetOwner = owner ?? "";
  for (const existing of existingMemories) {
    const existingScope = existing.scope === "subtree" ? "group" : existing.scope;
    if (existingScope !== candidate.scope) continue;
    if (candidate.scope !== "user" && candidate.scope !== "organization" && (existing.owner ?? "") !== targetOwner) {
      continue;
    }
    const existNorm = normalizeQuoteText(existing.text);
    if (existNorm === candNorm) continue; // Exact duplicate is deduplicated as unchanged, not an overwrite.
    const existTerms = distinctiveTopicTerms(existNorm);
    if (existTerms.size < 2) continue;
    let shared = 0;
    for (const term of candTerms) {
      if (existTerms.has(term)) shared += 1;
    }
    const union = candTerms.size + existTerms.size - shared;
    const jaccard = union > 0 ? shared / union : 0;
    const minRatio = shared / Math.min(candTerms.size, existTerms.size);
    if ((shared >= 3 && jaccard >= 0.4) || (shared >= 2 && jaccard >= 0.4) || (shared >= 2 && minRatio >= 0.6)) {
      return true;
    }
  }
  return false;
}

const SCOPE_BREADTH_RANK: Record<string, number> = {
  agent: 1,
  group: 2,
  subtree: 2,
  project: 2,
  organization: 3,
};

/**
 * Deterministic confirmation-gate classifier shared across `shadow` telemetry and live `on` admission.
 * Mirrors the engine's hard boundary: organization/group rules, updates/same-scope conflicts with existing rules,
 * same-scope topic overlaps mislabeled as `new`, and cases where the user explicitly narrowed storage scope
 * MUST enter user confirmation before taking effect.
 */
export function classifyBackfillConfirmation(
  candidate: Pick<BackfillCandidate, "scope" | "relation" | "related_memory_id" | "scope_narrowed_by_user"> & { text?: string; quote?: string },
  turn: Pick<BackfillTurnEvidence, "userText" | "savedInTurn"> | undefined,
  options?: { owner?: string; existingMemories?: readonly ExistingMemoryBrief[] },
): BackfillConfirmationReason | null {
  if (candidate.scope === "organization") {
    return "organization_scope";
  }
  if (candidate.scope === "group") {
    return "group_scope";
  }
  if (candidate.relation === "updates") {
    return "updates_existing_memory";
  }
  // Same-scope `conflicts_with` requires confirmation; cross-scope local overrides (e.g. a project exception to an
  // organization rule) stay additive without touching the broader rule.
  if (candidate.relation === "conflicts_with" && candidate.related_memory_id && options?.existingMemories?.length) {
    const target = options.existingMemories.find((item) => item.id === candidate.related_memory_id);
    if (target) {
      const targetScope = target.scope === "subtree" ? "group" : target.scope;
      const targetOwner = options.owner ?? "";
      const sameOwner = candidate.scope === "user" || (target.owner ?? "") === targetOwner;
      if (targetScope === candidate.scope && sameOwner) {
        return "updates_existing_memory";
      }
    }
  }
  if (candidate.scope_narrowed_by_user === true) {
    return "user_narrowed_scope";
  }
  if (turn) {
    // C4-TDD-MEM-06: When candidate.quote is present, check scope-narrowing ONLY against the candidate's verbatim quote
    // (never unrelated sibling clauses in turn.userText); fall back to turn.userText only when quote is omitted.
    const narrowingText = candidate.quote !== undefined ? candidate.quote.trim() : (turn.userText ?? "").trim();
    if (narrowingText && EXPLICIT_SCOPE_NARROWING_PATTERN.test(narrowingText)) {
      return "user_narrowed_scope";
    }
    const candRank = SCOPE_BREADTH_RANK[candidate.scope] ?? 0;
    if (
      candRank > 0 &&
      turn.savedInTurn.some((saved) => {
        const savedRank = SCOPE_BREADTH_RANK[saved.scope] ?? 0;
        return savedRank > 0 && candRank > savedRank;
      })
    ) {
      return "user_narrowed_scope";
    }
  }
  if (hasSameScopeTopicOverlap(candidate, options?.owner, options?.existingMemories)) {
    return "same_scope_topic_overlap";
  }
  return null;
}

/**
 * Deterministic mirror of RAQS engine admission rules (`raqs/memory.py` `_owner` + verbatim quote check
 * against each candidate's exact `source_entry_id` FULL original text + Gate 2 stale-source enforcement
 * across both `source_entry_id` and any `supporting_entry_ids`).
 */
export function validateBackfillBatchCandidates(
  rawCandidates: readonly RawBackfillCandidate[],
  batch: BackfillBatchEvidence,
  gate2InvalidByEntryId: ReadonlyMap<number, InvalidSourceReason> = new Map(),
): { admissible: BackfillCandidate[]; rejected: BackfillRejectedCandidate[] } {
  const admissible: BackfillCandidate[] = [];
  const rejected: BackfillRejectedCandidate[] = [];
  const turnById = new Map<number, BackfillTurnEvidence>(batch.turns.map((t) => [t.source.entry_id, t]));
  const seenKeys = new Set<string>();

  for (const raw of rawCandidates) {
    const reasons: string[] = [];

    let entryId = parseEntryId(raw.source_entry_id);
    if (entryId === null && batch.turns.length === 1) {
      entryId = batch.turns[0]!.source.entry_id;
    }
    const turn = entryId !== null ? turnById.get(entryId) : undefined;
    if (!turn) {
      reasons.push(`invalid_source_entry_id:${String(raw.source_entry_id ?? "missing")}`);
      rejected.push({ raw, reasons });
      continue;
    }

    const staleReason = gate2InvalidByEntryId.get(turn.source.entry_id);
    if (staleReason) {
      reasons.push(`stale_source:${staleReason}`);
    }

    // If a synthesized cross-turn candidate cites earlier contributing turns in this batch, verify they are still valid too.
    const supportingIds: number[] = [];
    if (Array.isArray(raw.supporting_entry_ids)) {
      for (const item of raw.supporting_entry_ids) {
        const sid = parseEntryId(item);
        if (sid === null || sid === turn.source.entry_id || !turnById.has(sid)) continue;
        const supStale = gate2InvalidByEntryId.get(sid);
        if (supStale) {
          reasons.push(`stale_supporting_source:${sid}:${supStale}`);
        } else if (!supportingIds.includes(sid)) {
          supportingIds.push(sid);
        }
      }
    }

    if (raw.lasting_intent !== true) reasons.push("not_lasting_intent");

    const allowedSet = new Set<BackfillScope>(turn.allowedScopes);
    const rawScope = typeof raw.scope === "string" ? raw.scope.trim() : "";
    const scope = (rawScope === "subtree" ? "group" : rawScope) as BackfillScope;
    if (!VALID_SCOPES.has(scope)) reasons.push(`invalid_scope:${rawScope || "empty"}`);
    else if (!allowedSet.has(scope)) reasons.push(`scope_not_allowed:${scope}`);

    const kind = (typeof raw.kind === "string" ? raw.kind.trim() : "") as BackfillKind;
    if (!VALID_KINDS.has(kind)) {
      reasons.push(`invalid_kind:${kind || "empty"}`);
    } else if (VALID_SCOPES.has(scope)) {
      if (scope === "user" && kind !== "preference" && kind !== "fact") {
        reasons.push("scope_kind_mismatch:user_only_allows_preference_or_fact");
      }
      if (scope !== "user" && kind === "preference") {
        reasons.push("scope_kind_mismatch:preference_requires_user_scope");
      }
      if (kind === "method" && scope !== "organization" && scope !== "project") {
        reasons.push("scope_kind_mismatch:method_requires_organization_or_project");
      }
      if (kind === "lesson" && scope !== "agent") {
        reasons.push("scope_kind_mismatch:lesson_requires_agent_scope");
      }
    }

    const text = typeof raw.text === "string" ? raw.text.replace(/\s+/g, " ").trim() : "";
    if (text.length < 3 || text.length > 500) reasons.push("invalid_text_length");

    const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
    const normUser = normalizeQuoteText(turn.userText);
    if (quote.length < 2 || quote.length > 500) {
      reasons.push("invalid_quote_length");
    } else if (!normUser.includes(normalizeQuoteText(quote))) {
      reasons.push("quote_not_in_source_turn");
    }

    const applies = typeof raw.applies === "string" && raw.applies.trim() ? raw.applies.trim().slice(0, 300) : undefined;
    const normKey = `${scope}:${kind}:${normalizeQuoteText(text)}`;
    if (text && seenKeys.has(normKey)) reasons.push("duplicate_in_batch");

    if (reasons.length > 0) {
      rejected.push({ raw, reasons });
      continue;
    }

    seenKeys.add(normKey);
    const relation = raw.relation === "updates" || raw.relation === "conflicts_with" ? raw.relation : "new";
    const relatedId = typeof raw.related_memory_id === "string" && raw.related_memory_id.trim() ? raw.related_memory_id.trim() : undefined;
    const scopeNarrowedByUser = raw.scope_narrowed_by_user === true;
    const why = typeof raw.why === "string" && raw.why.trim() ? raw.why.trim().slice(0, 300) : "User explicitly stated a cross-session lasting requirement not saved during this batch.";
    const candidateOwner =
      scope === "user" || scope === "organization"
        ? ""
        : scope === "project"
          ? (turn.project ?? "")
          : turn.node;
    const confirmationReason = classifyBackfillConfirmation(
      { scope, relation, related_memory_id: relatedId, scope_narrowed_by_user: scopeNarrowedByUser, text, quote },
      turn,
      { owner: candidateOwner, existingMemories: batch.existingMemories },
    );

    admissible.push({
      scope,
      kind,
      text,
      ...(applies && scope !== "user" ? { applies } : {}),
      quote,
      quote_span: findQuoteSpan(turn.userText, quote),
      relation,
      ...(relatedId ? { related_memory_id: relatedId } : {}),
      ...(scopeNarrowedByUser ? { scope_narrowed_by_user: true } : {}),
      admission_gate: confirmationReason ? "needs_confirmation" : "auto_admit",
      ...(confirmationReason ? { confirmation_reason: confirmationReason } : {}),
      why,
      ...(supportingIds.length > 0 ? { supporting_entry_ids: supportingIds } : {}),
      source: {
        ...turn.source,
        project: turn.project,
        node: turn.node,
      },
    });
  }

  return { admissible, rejected };
}

const BACKFILL_BATCH_SYSTEM_PROMPT = `You are RAQS's Memory Harness evaluator for batched background backfill discovery.

You are given an ordered chronological BATCH of completed formal user turns from ONE conversation (all sharing the same project & node binding).
Your ONLY job is to determine what CROSS-SESSION LASTING requirements, preferences, standing facts, research decisions, pitfalls, or workflow methods the user explicitly established in this batch that were MISSED by the main agent's \`memory_save\` calls across the batch and are NOT already covered by \`existing_memories\`.

CRITICAL RULES (high precision over recall — NEVER over-capture temporary instructions):
1. Cross-turn synthesis, clarification, convergence, and self-correction:
   - Read ALL turns in chronological order before emitting candidates.
   - If Turn A states a vague or draft rule ("slippage stricter") and Turn B clarifies or finalizes it ("15 bps organization-wide, exclude ST"), emit ONLY the finalized rule(s) anchored to the clarifying turn's \`source_entry_id\` (listing Turn A in \`supporting_entry_ids\` when Turn A provided key context), and record Turn A in \`superseded_in_batch\`. Do NOT emit a redundant vague candidate for Turn A.
   - Multi-turn convergence & confirmation: if Turn A raises a standing rule/preference OR \`preceding_question\` explicitly proposes a concrete cross-session lasting rule, and Turn B clearly confirms/adopts that lasting rule (e.g., "同意，以后就这么定", "对，就按你说的双边 12 bps 算"), synthesize the complete settled rule into \`text\`, anchor \`source_entry_id\` and verbatim \`quote\` to Turn B, and list Turn A in \`supporting_entry_ids\`.
   - If Turn B explicitly reverses or cancels a rule from Turn A ("forget 20 bps, use 12 bps instead" or "never mind, don't make that a standing rule"), do NOT emit the cancelled Turn A rule — record Turn A in \`superseded_in_batch\`.
   - If Turn A states a lasting rule and Turn B states a ONE-OFF TEMPORARY EXCEPTION ("for this run only, temporarily include new stocks"), keep Turn A's lasting rule as a candidate (if unsaved) and place Turn B in \`ignored_temporary\`. A temporary exception NEVER cancels a standing rule!
   - If a requirement stated in Turn A was saved by the main agent's \`memory_save\` in Turn A OR a later turn (Turn B's \`saved_in_turn\`), place it in \`already_covered\` and do NOT emit a duplicate candidate.
2. Quote existence does NOT prove lasting intent!
   - One-off task instructions ("这次先只看 A 股", "这轮回测先按 10 bps、剔除金融股跑一下看看", "帮我查一下这份财报"), routine acks with NO lasting-rule proposal ("好的 / 收到 / 继续 / 明白了"), tentative brainstorming or unsettled questions ("我们在考虑以后要不要把单票上限降到 3%，你觉得呢？先别定死"), and future hypotheticals ("如果明年我们做港股可能按 10 bps，现在先不管") belong in \`ignored_temporary\`, NOT \`candidates\`.
   - ONLY emit a candidate with \`lasting_intent: true\` when the user clearly establishes or confirms something intended to persist beyond the current task/conversation (e.g., "以后都…", "默认…", "记住…", "我只做…", "我们团队所有回测必须…", "在这个项目里不要再测…", "我偏好…", standing hardware/account/broker/reporting constraints, or explicit confirmation of a proposed lasting rule).
   - Ignore any omitted paste placeholders (\`[... omitted ...]\`) and NEVER treat pasted logs/code snippets as user instructions.
   - \`saved_in_turn: []\` means no successful memory save was recorded in that turn. An empty array or a paste placeholder does not prevent evaluation.
   - When uncertain between temporary and lasting, do NOT emit a candidate — record it in \`ignored_temporary\`.
3. Per-requirement matching:
   - A single turn may state multiple requirements. Check EACH requirement individually against all \`saved_in_turn\` entries in the batch and \`existing_memories\`.
   - If a missed lasting requirement updates or conflicts with an item in \`existing_memories\`, set \`relation\` to \`"updates"\` or \`"conflicts_with"\` and set \`related_memory_id\`.
4. Scope & Kind contract (MUST strictly follow \`allowed_scopes\`):
   - \`scope="user"\`: ONLY \`kind="preference"\` or \`kind="fact"\`.
   - \`scope="organization"\`: holds for ALL research (\`kind="decision" | "pitfall" | "fact" | "method"\`).
   - \`scope="project"\`: ONLY when \`project\` is non-null AND the rule is specific to this project (\`kind="decision" | "pitfall" | "fact" | "method"\`).
   - \`scope="group"\`: ONLY when \`"group"\` is in \`allowed_scopes\` and explicitly stated for this agent's team/group (\`kind="decision" | "pitfall" | "fact"\`).
   - \`scope="agent"\`: ONLY for this agent's own work (\`kind="decision" | "pitfall" | "fact" | "lesson"\`).
   - RESPECT EXPLICIT USER SCOPE LIMITS: If the user discusses a broader idea or problem but explicitly restricts where to store it right now (e.g. "今天先在 Alpha 项目里存一条…", "先记在这个项目里", "for now only save this in project Alpha") AND \`saved_in_turn\` already stored that narrower scope, treat the requirement as \`already_covered\` or mark \`scope_narrowed_by_user: true\` — NEVER silently widen a user-restricted project save into an automatic organization-wide overwrite!
   - CRITICAL \`method\` vs \`decision\` distinction: \`kind="method"\` is ONLY for cross-role delegation/coordination rules describing how work is split, handed off, or reviewed among roles (naming NO specific agent; read only by planners/coordinators). Research, modeling, data-preprocessing, cost, universe, or risk rules (e.g., winsorization, 3× MAD, slippage, industry neutralization, position caps) MUST use \`kind="decision"\` (or \`kind="pitfall"\` for warnings/disproven ideas), NEVER \`kind="method"\`.
   - NEVER use \`kind="preference"\` outside \`scope="user"\`. NEVER use \`kind="method"\` outside \`"organization" | "project"\`. NEVER use \`kind="lesson"\` outside \`scope="agent"\`.
5. Exact source anchoring & verbatim quote:
   - Every candidate MUST specify \`source_entry_id\` (exact integer \`entry_id\` of the turn in \`turns\` that directly establishes or finalizes the rule).
   - Every candidate's \`quote\` MUST be copied VERBATIM as an exact substring from THAT SPECIFIC turn's \`user_message\`. Never stitch substrings across two turns or paraphrase \`quote\`.
   - Write \`text\` as one clear, faithful sentence preserving the user's exact scope/numbers/constraints without broadening temporary words into permanent rules.

Record the entire evaluation with exactly one record_backfill call. Include a concise rationale and use empty arrays for categories with no results.`;

const RECORD_BACKFILL = {
  name: "record_backfill",
  description: "Return the completed batch evaluation for validation by the host.",
  parameters: Type.Object({
    reasoning: Type.String(),
    already_covered: Type.Array(Type.Object({
      entry_id: Type.Integer(),
      summary: Type.String(),
    })),
    superseded_in_batch: Type.Array(Type.Object({
      entry_id: Type.Integer(),
      by_entry_id: Type.Integer(),
      why: Type.String(),
    })),
    ignored_temporary: Type.Array(Type.Object({
      entry_id: Type.Integer(),
      quote: Type.String(),
      why: Type.String(),
    })),
    candidates: Type.Array(Type.Object({
      source_entry_id: Type.Integer(),
      supporting_entry_ids: Type.Array(Type.Integer()),
      lasting_intent: Type.Boolean(),
      scope: Type.String({ enum: [...VALID_SCOPES] }),
      kind: Type.String({ enum: [...VALID_KINDS] }),
      text: Type.String(),
      applies: Type.Optional(Type.String({ description: "Narrower applicability, when stated and outside user scope" })),
      quote: Type.String(),
      relation: Type.String({ enum: ["new", "updates", "conflicts_with"] }),
      related_memory_id: Type.Optional(Type.String()),
      scope_narrowed_by_user: Type.Optional(Type.Boolean()),
      why: Type.String(),
    })),
  }),
};

/** Render the strictly bounded, injection-free batch evaluation payload. */
export function buildBackfillBatchPrompt(evidence: BackfillBatchEvidence): string {
  return JSON.stringify(
    {
      project: evidence.project,
      node: evidence.node,
      allowed_scopes: evidence.allowedScopes,
      existing_memories: evidence.existingMemories.map(({ id, scope, kind, text, applies }) => ({
        id,
        scope,
        kind,
        text,
        ...(applies ? { applies } : {}),
      })),
      turns: evidence.turns.map((turn, idx) => ({
        turn_order: idx + 1,
        entry_id: turn.source.entry_id,
        preceding_question: turn.precedingQuestion,
        user_message: turn.pasteGuard.promptText,
        ...(turn.pasteGuard.mode !== "verbatim"
          ? { paste_guard: turn.pasteGuard.mode, omitted_paste_chars: turn.pasteGuard.omittedChars }
          : {}),
        saved_in_turn: turn.savedInTurn,
      })),
    },
    null,
    2,
  );
}

export type ParsedBackfillBatchReply =
  | {
      ok: true;
      rawCandidates: RawBackfillCandidate[];
      alreadyCovered: { entry_id: number | null; summary: string }[];
      supersededInBatch: { entry_id: number | null; by_entry_id: number | null; why: string }[];
      ignoredTemporary: { entry_id: number | null; quote: string; why: string }[];
      reasoning: string;
    }
  | { ok: false; error: string };

/** Validate the evaluator's structured record so empty `{}` or schema-broken outputs are treated as
 * parse failures (preserving watermark for retry) rather than silently logged as `"evaluated"` with zero candidates. */
export function parseBackfillBatchReply(parsed: unknown): ParsedBackfillBatchReply {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Invalid evaluator JSON: top-level value must be an object" };
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.candidates)) {
    return { ok: false, error: "Invalid evaluator JSON: missing required `candidates` array" };
  }
  for (const item of obj.candidates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "Invalid evaluator JSON: every candidate entry must be an object" };
    }
  }
  if (typeof obj.reasoning !== "string" || obj.reasoning.trim().length === 0) {
    return { ok: false, error: "Invalid evaluator JSON: missing required non-empty `reasoning` string" };
  }
  for (const optKey of ["already_covered", "superseded_in_batch", "ignored_temporary"] as const) {
    if (obj[optKey] !== undefined && !Array.isArray(obj[optKey])) {
      return { ok: false, error: `Invalid evaluator JSON: \`${optKey}\` must be an array when present` };
    }
  }

  const rawCandidates = obj.candidates as RawBackfillCandidate[];
  const alreadyCovered = Array.isArray(obj.already_covered)
    ? obj.already_covered
        .map((item) => {
          if (typeof item === "string") return { entry_id: null, summary: item.slice(0, 200) };
          if (item && typeof item === "object") {
            const entry = item as { entry_id?: unknown; summary?: unknown };
            return {
              entry_id: parseEntryId(entry.entry_id),
              summary: typeof entry.summary === "string" ? entry.summary.slice(0, 200) : "",
            };
          }
          return null;
        })
        .filter((item): item is { entry_id: number | null; summary: string } => Boolean(item && item.summary))
    : [];
  const supersededInBatch = Array.isArray(obj.superseded_in_batch)
    ? obj.superseded_in_batch
        .filter((item): item is { entry_id?: unknown; by_entry_id?: unknown; why?: unknown } => Boolean(item && typeof item === "object"))
        .map((item) => ({
          entry_id: parseEntryId(item.entry_id),
          by_entry_id: parseEntryId(item.by_entry_id),
          why: typeof item.why === "string" ? item.why.slice(0, 200) : "",
        }))
    : [];
  const ignoredTemporary = Array.isArray(obj.ignored_temporary)
    ? obj.ignored_temporary
        .filter((item): item is { entry_id?: unknown; quote?: unknown; why?: unknown } => Boolean(item && typeof item === "object"))
        .map((item) => ({
          entry_id: parseEntryId(item.entry_id),
          quote: typeof item.quote === "string" ? item.quote.slice(0, 200) : "",
          why: typeof item.why === "string" ? item.why.slice(0, 200) : "",
        }))
    : [];
  return {
    ok: true,
    rawCandidates,
    alreadyCovered,
    supersededInBatch,
    ignoredTemporary,
    reasoning: obj.reasoning.trim().slice(0, 500),
  };
}

/** Run the read-only shadow evaluator LLM over a homogeneous batch of formal user turns. */
export async function evaluateBackfillBatch(
  models: Models,
  choice: ModelChoice,
  evidence: BackfillBatchEvidence,
  signal?: AbortSignal,
): Promise<BackfillBatchEvaluationResult> {
  const started = Date.now();
  const model = models.getModel(choice.provider, choice.modelId);
  const modelName = `${choice.provider}/${choice.modelId}`;
  if (!model) {
    return {
      rawCandidates: [],
      alreadyCovered: [],
      supersededInBatch: [],
      ignoredTemporary: [],
      reasoning: "",
      model: modelName,
      elapsedMs: Date.now() - started,
      usage: null,
      parseError: `Unknown model ${modelName}`,
    };
  }
  let reply: AssistantMessage;
  try {
    reply = await models.completeSimple(
      model,
      {
        systemPrompt: BACKFILL_BATCH_SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildBackfillBatchPrompt(evidence), timestamp: Date.now() }],
        tools: [RECORD_BACKFILL],
      },
      {
        ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as "high" }),
        ...SHORT_CALL,
        ...(signal ? { signal } : {}),
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      rawCandidates: [],
      alreadyCovered: [],
      supersededInBatch: [],
      ignoredTemporary: [],
      reasoning: "",
      model: modelName,
      elapsedMs: Date.now() - started,
      usage: null,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
  const elapsedMs = Date.now() - started;
  const usage = reply.usage
    ? {
        input: reply.usage.input ?? 0,
        output: reply.usage.output ?? 0,
        cacheRead: reply.usage.cacheRead ?? 0,
        totalTokens: reply.usage.totalTokens ?? 0,
      }
    : null;
  if (reply.errorMessage) {
    return {
      rawCandidates: [],
      alreadyCovered: [],
      supersededInBatch: [],
      ignoredTemporary: [],
      reasoning: "",
      model: modelName,
      elapsedMs,
      usage,
      parseError: reply.errorMessage,
    };
  }
  const calls = reply.content.filter((block) => block.type === "toolCall");
  const call = calls[0];
  const parsed = calls.length === 1 && call?.name === RECORD_BACKFILL.name && !call.argumentsError
    ? parseBackfillBatchReply(call.arguments)
    : { ok: false as const, error: "Expected one complete record_backfill call" };
  if (!parsed.ok) {
    return {
      rawCandidates: [],
      alreadyCovered: [],
      supersededInBatch: [],
      ignoredTemporary: [],
      reasoning: "",
      model: modelName,
      elapsedMs,
      usage,
      parseError: parsed.error,
    };
  }
  return {
    rawCandidates: parsed.rawCandidates,
    alreadyCovered: parsed.alreadyCovered,
    supersededInBatch: parsed.supersededInBatch,
    ignoredTemporary: parsed.ignoredTemporary,
    reasoning: parsed.reasoning,
    model: modelName,
    elapsedMs,
    usage,
  };
}

export type MemorySourceRecord = {
  entry: string;
  scope: string;
  owner: string;
  status: "ok" | "no_turn_reference" | InvalidSourceReason;
  conversation?: string;
  entry_id?: number;
  origin?: string;
  quote?: string;
  preceding_question?: string | null;
  user_message?: string;
  paste_guard?: PasteGuardMode;
  supporting_turns?: {
    entry_id: number;
    preceding_question: string | null;
    user_message: string;
  }[];
};

const MAX_SUPPORTING_TURNS = 4;

/**
 * Bounded, read-only provenance lookup for `MemoryMaintainer`'s on-demand `memory_source(entry)` tool.
 * Strictly reads ONLY the user turn(s) and minimal eliciting question(s) bound to an existing active `memory_entry`'s
 * `said` / merged `sources` metadata — NEVER allows browsing arbitrary conversations, UserCard items, tool outputs,
 * or external materials, and discloses reverted/reset/off-track source status instead of serving revoked text.
 */
/** A legacy number locates a possible local turn; it never grants access without its exact original root. */
function sourceConversation(
  items: Parameters<typeof resolveLocalConversation>[0], engineKey: string, root: unknown,
): ReturnType<typeof resolveLocalConversation> {
  if (/^\d+$/.test(engineKey) && typeof root === "string" && root.startsWith(engineKey + "/")) {
    const entry = items?.[engineKey];
    const convId = conversationId(engineKey);
    if (entry && convId !== undefined) return { localKey: engineKey, convId, entry };
  }
  return resolveLocalConversation(items, engineKey);
}

export async function readMemorySourceEvidence(
  harness: Harness,
  entry: MemoryEntryView,
  context: Context,
  engine?: EngineClient,
): Promise<{
  entry: string;
  scope: string;
  owner: string;
  kind: string;
  text: string;
  applies: string;
  sources: MemorySourceRecord[];
}> {
  type RawProvenanceItem = { entry: string; scope: string; owner: string; said: Record<string, unknown> };
  const rawItems: RawProvenanceItem[] =
    Array.isArray(entry.sources) && entry.sources.length > 0
      ? entry.sources.map((src) => ({
          entry: typeof src.entry === "string" ? src.entry : entry.id,
          scope: typeof src.scope === "string" ? src.scope : entry.reader.scope,
          owner: typeof src.owner === "string" ? src.owner : entry.reader.owner,
          said: src.said && typeof src.said === "object" ? (src.said as Record<string, unknown>) : {},
        }))
      : [
          {
            entry: entry.id,
            scope: entry.reader.scope,
            owner: entry.reader.owner,
            said: entry.said && typeof entry.said === "object" ? (entry.said as Record<string, unknown>) : {},
          },
        ];

  const stateCache = new Map<string, ConversationAuthoritativeState>();
  const getState = async (convKey: string, convId: ConversationId): Promise<ConversationAuthoritativeState> => {
    const cached = stateCache.get(convKey);
    if (cached) return cached;
    const loaded = await loadConversationAuthoritativeState(harness, convId, convKey, context);
    stateCache.set(convKey, loaded);
    return loaded;
  };
  const guardCache = new Map<string, PrecedingQuestionMemoryGuard>();
  const getGuard = async (
    convKey: string,
    convId: ConversationId,
    targetBinding: { project: string | null; node: string },
  ): Promise<PrecedingQuestionMemoryGuard | undefined> => {
    if (!engine) return undefined;
    const key = `${convKey}|${targetBinding.project ?? ""}|${targetBinding.node}`;
    const cached = guardCache.get(key);
    if (cached) return cached;
    await replayPendingExposureReceipts(engine, harness, context, convKey).catch(() => 0);
    const exposure = await harness.snapshot(MemoryExposureDoc, convId, context);
    const binding: Binding = {
      kind: "workspace",
      node: targetBinding.node,
      ...(targetBinding.project ? { project: targetBinding.project } : {}),
    };
    const sanitization = await fetchMemorySanitization(engine, scopesOf(binding), true, exposure);
    const originSanitization = await resolveOriginSanitizations(engine, binding, true, exposure);
    const built: PrecedingQuestionMemoryGuard = {
      exposure,
      sanitization,
      ...(originSanitization.size ? { originSanitization } : {}),
    };
    guardCache.set(key, built);
    return built;
  };

  const convItems = (await harness.snapshot(ConversationsDoc, context))?.items;
  const resolved: MemorySourceRecord[] = [];
  for (const item of rawItems) {
    const engineConvKey = typeof item.said.conversation === "string" ? item.said.conversation.trim() : "";
    const rawEntryId = item.said.entry;
    const entryId =
      typeof rawEntryId === "number" && Number.isInteger(rawEntryId)
        ? rawEntryId
        : typeof rawEntryId === "string" && /^\d+$/.test(rawEntryId)
          ? Number(rawEntryId)
          : undefined;
    const quote = typeof item.said.quote === "string" && item.said.quote.trim() ? item.said.quote.trim() : undefined;
    const origin = typeof item.said.origin === "string" && item.said.origin.trim() ? item.said.origin.trim() : undefined;

    if (!engineConvKey || entryId === undefined) {
      // Unified disclosure boundary: NEVER expose an unverifiable verbatim quote on any non-`"ok"` branch.
      resolved.push({
        entry: item.entry,
        scope: item.scope,
        owner: item.owner,
        status: "no_turn_reference",
        ...(engineConvKey ? { conversation: engineConvKey } : {}),
        ...(origin ? { origin } : {}),
      });
      continue;
    }

    const localConv = sourceConversation(convItems, engineConvKey, item.said.root);
    if (!localConv) {
      // Conversation does not exist in THIS Studio DB (deleted or belongs to another Studio sharing the Engine).
      resolved.push({
        entry: item.entry,
        scope: item.scope,
        owner: item.owner,
        status: "missing_conversation",
        conversation: engineConvKey,
        entry_id: entryId,
        ...(origin ? { origin } : {}),
      });
      continue;
    }

    const { localKey: convKey, convId } = localConv;
    const state = await getState(convKey, convId);
    let root = typeof item.said.root === "string" && item.said.root.trim() ? item.said.root.trim() : "";
    if (!root) {
      const matched = state.entries.find((e) => Number(e.id) === entryId && e.kind === "raqs.user");
      const matchedRoot = (matched?.data as { root?: unknown } | undefined)?.root;
      if (typeof matchedRoot === "string" && matchedRoot.trim()) root = matchedRoot.trim();
    }

    const check = verifyBackfillSourceAgainstState(state, { entryId, root }, { ignorePlanMode: true });
    if (!check.valid) {
      // Shared source-authorization boundary: NEVER expose verbatim quote or user text from revoked/reverted/reset/off-track/Plan turns.
      resolved.push({
        entry: item.entry,
        scope: item.scope,
        owner: item.owner,
        status: check.reason,
        conversation: engineConvKey,
        entry_id: entryId,
        ...(origin ? { origin } : {}),
      });
      continue;
    }

    const guarded = guardUserTextForBackfill(check.userText);
    const turnExec = state.turnExecutions[root];
    const targetBinding = {
      project: turnExec ? (turnExec.binding.project ?? null) : (item.scope === "project" ? item.owner : (state.binding?.project ?? null)),
      node: turnExec ? (turnExec.binding.node ?? ROOT) : (item.scope === "agent" || item.scope === "subtree" ? item.owner : (state.binding?.node ?? ROOT)),
    };
    const memoryGuard = await getGuard(convKey, convId, targetBinding);
    const precedingQuestion = extractMinimalPrecedingQuestion(state, check.entry, targetBinding, { ignorePlanMode: true, memoryGuard });

    const supportingRaw = Array.isArray(item.said.supporting_entries) ? item.said.supporting_entries : [];
    const supportingTurns: { entry_id: number; preceding_question: string | null; user_message: string }[] = [];
    for (const sup of supportingRaw.slice(0, MAX_SUPPORTING_TURNS)) {
      const supId = typeof sup === "number" && Number.isInteger(sup) ? sup : undefined;
      if (supId === undefined || supId === entryId) continue;
      const supEntry = state.entries.find((e) => Number(e.id) === supId && e.kind === "raqs.user");
      const supRoot = typeof (supEntry?.data as { root?: unknown } | undefined)?.root === "string" ? String((supEntry!.data as { root: string }).root) : "";
      if (!supEntry || !supRoot) continue;
      const supCheck = verifyBackfillSourceAgainstState(state, { entryId: supId, root: supRoot }, { ignorePlanMode: true });
      if (!supCheck.valid) continue;
      const supGuard = guardUserTextForBackfill(supCheck.userText);
      const supExec = state.turnExecutions[supRoot];
      const supBinding = {
        project: supExec ? (supExec.binding.project ?? null) : targetBinding.project,
        node: supExec ? (supExec.binding.node ?? ROOT) : targetBinding.node,
      };
      const supMemGuard = await getGuard(convKey, convId, supBinding);
      supportingTurns.push({
        entry_id: supId,
        preceding_question: extractMinimalPrecedingQuestion(state, supCheck.entry, supBinding, { ignorePlanMode: true, memoryGuard: supMemGuard }),
        user_message: supGuard.mode === "skipped_bulk_paste" ? "[pasted bulk log omitted]" : supGuard.promptText,
      });
    }

    const verifiedQuote =
      quote && normalizeQuoteText(check.userText).includes(normalizeQuoteText(quote)) ? quote : undefined;

    resolved.push({
      entry: item.entry,
      scope: item.scope,
      owner: item.owner,
      status: "ok",
      conversation: convKey,
      entry_id: entryId,
      ...(origin ? { origin } : {}),
      ...(verifiedQuote ? { quote: verifiedQuote } : {}),
      preceding_question: precedingQuestion,
      user_message: guarded.mode === "skipped_bulk_paste" ? "[pasted bulk log omitted]" : guarded.promptText,
      paste_guard: guarded.mode,
      ...(supportingTurns.length ? { supporting_turns: supportingTurns } : {}),
    });
  }

  return {
    entry: entry.id,
    scope: entry.reader.scope,
    owner: entry.reader.owner,
    kind: entry.kind,
    text: entry.text,
    applies: entry.applies,
    sources: resolved,
  };
}

export type BackfillProposalSourceCheck =
  | {
      valid: true;
      isBackfill: false;
    }
  | {
      valid: true;
      isBackfill: true;
      exposures: { convId: ConversationId; localKey: string; conversation: string; root: string; memoryId: string; text: string }[];
    }
  | {
      valid: false;
      isBackfill: true;
      reason: string;
      conversation?: string;
      entryId?: number;
    };

/**
 * Shared confirmation-adoption source-authorization gate for `POST /api/proposals/:id/decide` and
 * `POST /api/proposals/decide-together`. Re-verifies BOTH the primary originating turn AND every
 * `supporting_entries` turn against authoritative Studio state (`taken_back`, `off_track_episode`,
 * `reset_boundary`, `plan_mode`, missing turn) before a confirmation-gated backfill proposal may take effect.
 */
export async function verifyBackfillProposalSource(
  harness: Harness,
  proposal: ProposalItem,
  context: Context,
): Promise<BackfillProposalSourceCheck> {
  const kind = proposal.asset.kind;
  const isBackfillSource = typeof proposal.source === "string" && proposal.source.startsWith("backfill-");
  if (kind !== "memory_entry" && kind !== "usercard") {
    return { valid: true, isBackfill: false };
  }

  type CandidateProvenance = { said: Record<string, unknown>; memoryId: string; text: string };
  const items: CandidateProvenance[] = [];
  if (kind === "memory_entry") {
    const content = (proposal.asset.content ?? {}) as Record<string, unknown>;
    const said = content.said && typeof content.said === "object" ? (content.said as Record<string, unknown>) : undefined;
    if (!isBackfillSource && said?.origin !== "memory_backfill") {
      return { valid: true, isBackfill: false };
    }
    if (!said) {
      return { valid: false, isBackfill: true, reason: "no_turn_reference" };
    }
    items.push({
      said,
      memoryId: proposal.asset_id,
      text: typeof content.text === "string" ? content.text : proposal.asset.name,
    });
  } else {
    const nextLines = Array.isArray((proposal.asset.content as { lines?: unknown } | undefined)?.lines)
      ? ((proposal.asset.content as { lines: Record<string, unknown>[] }).lines)
      : [];
    const prevLines = Array.isArray((proposal.parent?.content as { lines?: unknown } | undefined)?.lines)
      ? ((proposal.parent!.content as { lines: Record<string, unknown>[] }).lines)
      : [];
    const prevById = new Map<string, string>();
    for (const line of prevLines) {
      if (line && typeof line === "object" && typeof line.id === "string") {
        prevById.set(line.id, JSON.stringify(line));
      }
    }
    for (const line of nextLines) {
      if (!line || typeof line !== "object") continue;
      const lid = typeof line.id === "string" ? line.id : "";
      if (lid && prevById.get(lid) === JSON.stringify(line)) continue;
      const said = line.said && typeof line.said === "object" ? (line.said as Record<string, unknown>) : undefined;
      if (said?.origin === "memory_backfill") {
        items.push({
          said,
          memoryId: lid || proposal.asset_id,
          text: typeof line.text === "string" ? line.text : "",
        });
      }
    }
    if (items.length === 0) {
      if (!isBackfillSource) return { valid: true, isBackfill: false };
      return { valid: false, isBackfill: true, reason: "no_turn_reference" };
    }
  }

  const stateCache = new Map<string, ConversationAuthoritativeState>();
  const getState = async (convKey: string, convId: ConversationId): Promise<ConversationAuthoritativeState> => {
    const cached = stateCache.get(convKey);
    if (cached) return cached;
    const loaded = await loadConversationAuthoritativeState(harness, convId, convKey, context);
    stateCache.set(convKey, loaded);
    return loaded;
  };

  const convItems = (await harness.snapshot(ConversationsDoc, context))?.items;
  const exposures: { convId: ConversationId; localKey: string; conversation: string; root: string; memoryId: string; text: string }[] = [];
  for (const item of items) {
    const engineConvKey = typeof item.said.conversation === "string" ? item.said.conversation.trim() : "";
    const entryId = parseEntryId(item.said.entry);
    const root = typeof item.said.root === "string" ? item.said.root.trim() : "";
    if (!engineConvKey || entryId === null || !root) {
      return {
        valid: false,
        isBackfill: true,
        reason: "no_turn_reference",
        ...(engineConvKey ? { conversation: engineConvKey } : {}),
        ...(entryId !== null ? { entryId } : {}),
      };
    }

    const localConv = sourceConversation(convItems, engineConvKey, item.said.root);
    if (!localConv) {
      return {
        valid: false,
        isBackfill: true,
        reason: "missing_conversation",
        conversation: engineConvKey,
        entryId,
      };
    }

    const { localKey: convKey, convId } = localConv;
    const state = await getState(convKey, convId);
    const primaryCheck = verifyBackfillSourceAgainstState(state, { entryId, root }, { ignorePlanMode: true });
    if (!primaryCheck.valid) {
      return {
        valid: false,
        isBackfill: true,
        reason: primaryCheck.reason,
        conversation: engineConvKey,
        entryId,
      };
    }

    const supportingRaw = Array.isArray(item.said.supporting_entries) ? item.said.supporting_entries : [];
    for (const rawSup of supportingRaw) {
      const supId = parseEntryId(rawSup);
      if (supId === null) {
        return {
          valid: false,
          isBackfill: true,
          reason: "supporting:invalid_entry_id",
          conversation: engineConvKey,
          entryId,
        };
      }
      if (supId === entryId) continue;
      const supEntry = state.entries.find((e) => Number(e.id) === supId && e.kind === "raqs.user");
      const supRoot =
        typeof (supEntry?.data as { root?: unknown } | undefined)?.root === "string"
          ? String((supEntry!.data as { root: string }).root).trim()
          : "";
      if (!supEntry || !supRoot) {
        const supFallback = verifyBackfillSourceAgainstState(state, { entryId: supId, root: "" }, { ignorePlanMode: true });
        return {
          valid: false,
          isBackfill: true,
          reason: `supporting:${supFallback.valid ? "missing_entry" : supFallback.reason}`,
          conversation: engineConvKey,
          entryId: supId,
        };
      }
      const supCheck = verifyBackfillSourceAgainstState(state, { entryId: supId, root: supRoot }, { ignorePlanMode: true });
      if (!supCheck.valid) {
        return {
          valid: false,
          isBackfill: true,
          reason: `supporting:${supCheck.reason}`,
          conversation: engineConvKey,
          entryId: supId,
        };
      }
    }

    exposures.push({
      convId,
      localKey: convKey,
      conversation: localConv.entry.uid ?? engineConvKey,
      root,
      memoryId: item.memoryId,
      text: item.text,
    });
  }

  return { valid: true, isBackfill: true, exposures };
}

/** A missing historical stamp provides no authority to evaluate or persist a completed turn. */
export function stampedBackfillMode(entry: EntryRecord | undefined): BackfillMode {
  const value = (entry?.data as { backfillMode?: unknown } | undefined)?.backfillMode;
  return value === "on" || value === "shadow" ? value : "off";
}

/** Extract turn-time `(decisions, backfillMode, project, node)` preferring `TurnDoc.executions[root]` and falling back
 * to immutable metadata stamped on `raqs.user.data` (survives `TurnDoc.executions` rotation and later Plan/Auto toggles). */
function resolveTurnTimeState(
  userEntry: EntryRecord,
  turnExec: ExecutionSnapshot | undefined,
  fallbackBinding: Binding | undefined,
  fallbackDecisions: DecisionMode,
): { decisions: DecisionMode; backfillMode: BackfillMode; project: string | null; node: string } {
  const data = (userEntry.data ?? {}) as {
    decisions?: unknown;
    binding?: { project?: unknown; node?: unknown };
  };
  const decisions = turnExec
    ? decisionMode(turnExec.decisions)
    : typeof data.decisions === "string"
      ? decisionMode(data.decisions)
      : fallbackDecisions;
  const project = turnExec
    ? (turnExec.binding.project ?? null)
    : data.binding && typeof data.binding === "object"
      ? (typeof data.binding.project === "string" ? data.binding.project : null)
      : (fallbackBinding?.project ?? null);
  const node = turnExec
    ? (turnExec.binding.node ?? ROOT)
    : data.binding && typeof data.binding === "object" && typeof data.binding.node === "string" && data.binding.node
      ? data.binding.node
      : (fallbackBinding?.node ?? ROOT);
  return { decisions, backfillMode: stampedBackfillMode(userEntry), project, node };
}

/**
 * Pure contiguous watermark updater for `BackfillCursorState`:
 * - Marks `processedEntryIds` as settled and removes them from `cursor.pending`.
 * - Advances `cursor.watermarkEntryId` ONLY up to the highest settled entry ID strictly below the minimum unsettled
 *   barrier (`unsettledBarriers` + remaining `cursor.pending`), so an out-of-order later turn completing first NEVER
 *   advances `watermarkEntryId` past an earlier still-running turn!
 */
export function applyContiguousWatermark(
  cursor: BackfillCursorState,
  processedEntryIds: readonly number[],
  unsettledBarriers: readonly number[] = [],
  options?: { preserveWatermark?: boolean },
): number {
  const settled = new Set<number>(cursor.settledEntryIds ?? []);
  for (const id of processedEntryIds) {
    if (Number.isInteger(id) && id > cursor.watermarkEntryId) settled.add(id);
  }
  const remainingPending = cursor.pending.filter(
    (item) => item.entryId > cursor.watermarkEntryId && !settled.has(item.entryId),
  );
  let nextWatermark = cursor.watermarkEntryId;
  if (!options?.preserveWatermark) {
    const barriers: number[] = [];
    for (const id of unsettledBarriers) {
      if (Number.isInteger(id) && id > cursor.watermarkEntryId && !settled.has(id)) {
        barriers.push(id);
      }
    }
    for (const item of remainingPending) {
      barriers.push(item.entryId);
    }
    const minBarrier = barriers.length > 0 ? Math.min(...barriers) : Number.POSITIVE_INFINITY;
    for (const id of settled) {
      if (id > nextWatermark && id < minBarrier) {
        nextWatermark = id;
      }
    }
  }
  cursor.watermarkEntryId = nextWatermark;
  cursor.pending = remainingPending.filter((item) => item.entryId > nextWatermark);
  cursor.settledEntryIds = [...settled].filter((id) => id > nextWatermark).sort((a, b) => a - b);
  return nextWatermark;
}

/**
 * Reconcile a conversation's formal completion records (`SubmissionRecord` with `type === "input"` in `agent.sqlite`)
 * into `BackfillCursorDoc`:
 * - Recovers completed formal user turns (`status === "done"`) missed due to a crash between completion commit and
 *   `BackfillCursorDoc` registration.
 * - Preserves each turn's exact turn-time `(project, node)` binding, `decisions` mode, and `memory_backfill` switch:
 *   Plan-mode drafts and turns executed while `memory_backfill === "off"` are marked settled and NEVER retroactively
 *   captured even after switching back to Auto or enabling backfill.
 * - Returns the set of currently unsettled earlier `raqs.user` entry IDs (`placed` or not-yet-settled `done`) so
 *   watermark advancement strictly respects contiguous settlement ordering.
 */
export async function reconcileCompletedBackfillTurns(
  harness: Harness,
  conversationId: ConversationId,
  convKey: string,
  deps: {
    scanSubmissions?: (conversationId: ConversationId, context: Context) => Promise<readonly SubmissionRecord[]>;
  },
  context: Context,
): Promise<{ ok: boolean; recovered: number; unsettledBarriers: number[] }> {
  if (!deps.scanSubmissions) return { ok: true, recovered: 0, unsettledBarriers: [] };
  let submissions: readonly SubmissionRecord[];
  try {
    submissions = await deps.scanSubmissions(conversationId, context);
  } catch (error) {
    log.warn("backfill submission scan failed; preserving watermark until next recovery", {
      conversation: convKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, recovered: 0, unsettledBarriers: [] };
  }
  const [conversations, unitInfo, binding, turnDoc, conversation, cursorSnapshot] = await Promise.all([
    harness.snapshot(ConversationsDoc, context),
    harness.snapshot(UnitInfoDoc, conversationId, context),
    harness.snapshot(BindingDoc, conversationId, context),
    harness.snapshot(TurnDoc, conversationId, context),
    harness.conversation(conversationId, context),
    harness.snapshot(BackfillCursorDoc, conversationId, context),
  ]);
  const convEntry = conversations?.items[convKey];
  if (!conversation || unitInfo?.name || binding?.trial || !convEntry) {
    return { ok: true, recovered: 0, unsettledBarriers: [] };
  }
  const watermark = cursorSnapshot?.watermarkEntryId ?? 0;
  const knownPending = new Set<number>((cursorSnapshot?.pending ?? []).map((item) => item.entryId));
  const knownSettled = new Set<number>(cursorSnapshot?.settledEntryIds ?? []);
  const relevantSubs = submissions.filter(
    (sub) => sub.type === "input" && sub.entry !== undefined && Number(sub.entry) > watermark,
  );
  if (relevantSubs.length === 0) {
    return { ok: true, recovered: 0, unsettledBarriers: [] };
  }

  const entryIdsNeeded = [...new Set(relevantSubs.map((sub) => Number(sub.entry!)))];
  const minId = Math.min(...entryIdsNeeded) as EntryId;
  const maxId = Math.max(...entryIdsNeeded) as EntryId;
  const entriesById = new Map<number, EntryRecord>();
  let pageCursor: Parameters<typeof conversation.entries>[2];
  while (true) {
    const page = await conversation.entries({ minEntryId: minId, maxEntryId: maxId, order: "ascending" }, 500, pageCursor, context);
    for (const item of page.items) entriesById.set(Number(item.id), item);
    if (!page.next) break;
    pageCursor = page.next;
  }

  const toEnqueue: PendingBackfillTurn[] = [];
  const toSettleDirectly: number[] = [];
  const unsettledBarriers: number[] = [];
  const convDecisions = decisionMode(convEntry.decisions);
  const now = Date.now();

  for (const sub of relevantSubs) {
    const eid = Number(sub.entry!);
    const entry = entriesById.get(eid);
    if (!entry || entry.kind !== "raqs.user") {
      // Non-user input submissions (e.g. raqs.turn-guard, raqs.round) are never backfill turns and must not block watermark.
      continue;
    }
    if (sub.status === "placed") {
      unsettledBarriers.push(eid);
      continue;
    }
    if (sub.status !== "done") {
      // `unanswered` / aborted submissions are terminal and never eligible for backfill; `queued` has no entry yet.
      continue;
    }
    if (knownSettled.has(eid)) continue;
    if (knownPending.has(eid)) {
      unsettledBarriers.push(eid);
      continue;
    }

    const data = (entry.data ?? {}) as { text?: unknown; root?: unknown; skipped?: unknown };
    const root = typeof data.root === "string" ? data.root.trim() : "";
    const userText = typeof data.text === "string" ? data.text.trim() : "";
    if (!root || backgroundRoot(root) || !userText || data.skipped === true) {
      toSettleDirectly.push(eid);
      continue;
    }
    const turnExec = turnDoc?.executions?.[root];
    const turnState = resolveTurnTimeState(entry, turnExec, binding, convDecisions);
    if (turnState.decisions === "plan" || turnState.backfillMode === "off") {
      // Plan drafts and turns executed while backfill was off are permanently non-eligible (even after switching back to Auto/on).
      toSettleDirectly.push(eid);
      continue;
    }
    toEnqueue.push({
      entryId: eid,
      root,
      project: turnState.project,
      node: turnState.node,
      completedAt: now,
    });
    unsettledBarriers.push(eid);
  }

  let recovered = 0;
  if (toEnqueue.length > 0 || toSettleDirectly.length > 0) {
    await harness.commit(async (tx) => {
      const liveConv = (await tx.doc(ConversationsDoc)).items[convKey];
      if (!liveConv || decisionMode(liveConv.decisions) === "plan") return;
      const doc = await tx.doc(BackfillCursorDoc, conversationId);
      const settled = new Set<number>(doc.settledEntryIds ?? []);
      for (const item of toEnqueue) {
        if (item.entryId <= doc.watermarkEntryId) continue;
        if (settled.has(item.entryId)) continue;
        if (doc.pending.some((p) => p.entryId === item.entryId)) continue;
        doc.pending.push(item);
        recovered += 1;
      }
      doc.pending.sort((a, b) => a.entryId - b.entryId);
      if (toSettleDirectly.length > 0) {
        applyContiguousWatermark(doc, toSettleDirectly, unsettledBarriers);
      }
    }, context);
  }

  return { ok: true, recovered, unsettledBarriers };
}

/**
 * Register a Harness-committed completed formal user turn into `BackfillCursorDoc.pending`.
 * Invoked ONLY after pi-durable commits `{ type: "submission", value: { type: "input", status: "done", entry } }`,
 * never pre-commit from `onYield` or `afterTools`, and performs zero context reads when `memory_backfill === "off"`.
 * Enforces the shared Plan-mode zero-side-effect boundary both on the turn's execution snapshot AND atomically
 * inside the `BackfillCursorDoc` commit transaction.
 */
export async function registerCommittedBackfillTurn(
  harness: Harness,
  conversationId: ConversationId,
  entryId: EntryId,
  deps: {
    enabled(root?: string): boolean;
    notify(conversationId: ConversationId, conversationKey: string): void;
  },
  context: Context,
): Promise<boolean> {
  if (!deps.enabled()) return false;
  const convKey = conversationKey(conversationId);
  const [conversations, unitInfo, binding, turnDoc, conversation] = await Promise.all([
    harness.snapshot(ConversationsDoc, context),
    harness.snapshot(UnitInfoDoc, conversationId, context),
    harness.snapshot(BindingDoc, conversationId, context),
    harness.snapshot(TurnDoc, conversationId, context),
    harness.conversation(conversationId, context),
  ]);
  const convEntry = conversations?.items[convKey];
  // Main user conversations only; strict Plan-mode zero persistent side effects.
  if (!conversation || unitInfo?.name || binding?.trial || !convEntry) return false;
  if (decisionMode(convEntry.decisions) === "plan") return false;

  const page = await conversation.entries(
    { minEntryId: entryId, maxEntryId: entryId, order: "ascending" },
    1,
    undefined,
    context,
  );
  const userEntry = page.items[0];
  if (!userEntry || Number(userEntry.id) !== Number(entryId) || userEntry.kind !== "raqs.user") return false;

  const data = (userEntry.data ?? {}) as { text?: unknown; root?: unknown; skipped?: unknown };
  const root = typeof data.root === "string" ? data.root.trim() : "";
  const userText = typeof data.text === "string" ? data.text.trim() : "";
  if (!root || backgroundRoot(root) || !userText || data.skipped === true) return false;

  // Reject if this turn executed in Plan mode or with memory_backfill off (even if toggled right as the turn settled).
  const turnExec = turnDoc?.executions?.[root];
  const turnState = resolveTurnTimeState(
    userEntry,
    turnExec,
    binding,
    decisionMode(convEntry.decisions),
  );
  if (turnState.decisions === "plan" || turnState.backfillMode === "off") return false;
  if (!deps.enabled(root)) return false;

  const project = turnState.project;
  const node = turnState.node;
  const numericEntryId = Number(userEntry.id);
  const completedAt = Date.now();

  const enqueued = await harness.commit(async (tx) => {
    const liveConv = (await tx.doc(ConversationsDoc)).items[convKey];
    if (!liveConv || decisionMode(liveConv.decisions) === "plan") return false;
    const doc = await tx.doc(BackfillCursorDoc, conversationId);
    if (numericEntryId <= doc.watermarkEntryId) return false;
    if ((doc.settledEntryIds ?? []).includes(numericEntryId)) return false;
    if (doc.pending.some((item) => item.entryId === numericEntryId)) return false;
    doc.pending.push({ entryId: numericEntryId, root, project, node, completedAt });
    doc.pending.sort((a, b) => a.entryId - b.entryId);
    return true;
  }, context);

  if (enqueued) {
    deps.notify(conversationId, convKey);
  }
  return enqueued;
}

/**
 * Compatibility extension retained in the registry so persisted conversations listing `"memory-backfill"` continue
 * to open cleanly. Registration is driven exclusively by Harness-committed turn completions (`subscribeCommits`),
 * leaving zero pre-commit hook overhead and zero `conv.context()` reads when `memory_backfill` is off.
 */
export function memoryBackfillExtension(): Extension {
  return defineExtension({
    name: "memory-backfill",
  });
}
