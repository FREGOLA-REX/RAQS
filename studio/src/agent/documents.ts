// Durable application state stored next to transcripts and changed in the same commits.

import { type ConversationId, defineDoc, type EntryRecord } from "@earendil-works/pi-durable";
import type { DispatchTarget, GatedTarget, Report } from "../agents/organization.ts";
import type { DecisionMode } from "../shared/decisions.ts";

/** External form of a conversation id (URLs, indexes): its decimal string. */
export const conversationKey = (id: ConversationId): string => String(id);

/** Work started from the product before the first conversational request. */
export const initialRequestRoot = (id: ConversationId): string => `${conversationKey(id)}/start`;

export function conversationId(key: string): ConversationId | undefined {
  return /^[1-9][0-9]{0,15}$/.test(key) ? (Number(key) as ConversationId) : undefined;
}

/** The entries a conversation shows now, after applying its takebacks. */
export function visibleHistory(entries: readonly EntryRecord[]): Map<number, EntryRecord> {
  const omitted = new Set(entries.flatMap(entry => (entry.edits ?? []).filter(edit => edit.action === "omit").map(edit => Number(edit.target))));
  return new Map(entries.filter(entry => !omitted.has(Number(entry.id))).map(entry => [Number(entry.id), entry]));
}

/** Which engine scope a conversation acts in. Set at creation by the host, never by the model. */
export type Binding = {
  kind: "workspace" | "study";
  /** Set when kind is `study`. */
  studyId?: string;
  studyKind?: "research" | "learning";
  /** The organization node the conversation acts as: the Research Assistant, Agent Builder or a roster agent. */
  node?: string;
  /** For a work unit: exact id@version references frozen at startup (at most one effective version per asset ID);
   * recall and reads retain those versions. */
  mounts?: string[];
  /** For a work unit: the ones among `mounts` its starter handed along for this work only, and who handed them. They
   * override any conflicting organization version of the same skill ID and leave nothing behind. */
  handed?: { by: string; refs: string[] };
  /** For a work unit: exact provenance (`mount_sources`) per resolved `id@version` ref in `mounts`. */
  mountSources?: Record<string, string[]>;
  /** For a work unit: the engine tools whose connector its node did not have mounted when it started. */
  toolsOff?: string[];
  /** For a work unit: its node's routing and its reports (roles and handoffs) when it started. */
  routing?: string;
  reports?: Report[];
  /** For a work unit that hands work: authorized dispatch targets (including ROOT cross-layer specialists) and gated subtrees frozen at start. */
  dispatchable?: DispatchTarget[];
  gated?: GatedTarget[];
  /** True for a general work unit (`mode === "general"`): keeps full frozen mounts while compressing its first-screen skill catalog. */
  general?: boolean;
  /** For a general work unit: its starter's capabilities, which whatever it starts may not exceed. */
  limits?: string[];
  /** The project the conversation works in; a unit keeps its starter's. */
  project?: string;
  /** Host-owned read-only trial. It never writes operational usage facts; the trial transcript records its reads. */
  trial?: boolean;
  /** Frozen asset catalog for a trial, or the proposal reference of a historical trial. */
  preview?: string;
  /** In a trial, the conversation whose file overlay (§226) it reads and writes through, when not its own: a helper's or
   * the Planner's run works in its caller's, so it sees what the trial wrote. */
  overlay?: string;
  /** For a sandbox replay only: the decision setting the captured work's questions were settled under, which a replay
   * keeps (§213); a conversation of the user's has its own setting instead. */
  decisions?: DecisionMode;
};

/** The actual model, instructions, extensions and exact mounts a task started with, for a matched local replay. */
export type ExecutionSnapshot = {
  model: { provider: string; modelId: string };
  thinking: string;
  instructions: string;
  extensions: string[];
  binding: Binding;
  cwd?: string;
  /** Immutable parent transcript boundary when this work inherited conversation context. */
  context?: { conversation: string; at: number };
  /** How its questions were settled when it started: the decision setting of the user's conversation it served
   * (§191). Captured before §213, none, which reads as auto. */
  decisions?: DecisionMode;
};

export const BindingDoc = defineDoc<Binding>({
  kind: "raqs.binding",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ kind: "workspace" }),
});

export type ConversationEntry = {
  /** Durable globally unique identity for cross-DB projections (Episodes/Memory fences/provenance/receipts), preventing numeric ID collisions across Studio DBs. */
  uid?: string;
  title: string;
  /** "copilot", or the id of the roster agent it runs as. */
  agent: string;
  agentName?: string;
  agentVersion?: string;
  /** The version of the Playbook it runs with: its agent's, or the Research Assistant's; none while there is none. */
  playbookVersion?: string;
  /** The model the conversation runs on now; units it starts begin with the same. */
  model?: { provider: string; modelId: string; thinking: string };
  /** The project it belongs to; none for a conversation outside projects. */
  project?: string;
  created: number;
  updated: number;
  archived: boolean;
  /** False while a conversation the user started still waits for its title from its first message; true once titled,
   * by the platform or by the user's own rename. Conversations the platform starts carry their name and no flag. */
  titled?: boolean;
  forkedFrom?: { conversation: string; at: number };
  /** Kept at the top of the user's list. */
  pinned?: boolean;
  /** How its work goes on (§191, read through `decisionMode`): "auto" (the default) carries the request through and takes a
   * question's recommendation at once; "approve" asks before work that spends the research budget or changes something
   * lasting, and its questions wait for the user; "plan" (§191.6) spends nothing until the user chooses how its plan runs.
   * Questions only the user can answer always wait. Stored before §191: "recommended" (read as auto) and "ask" (read as
   * approve). */
  decisions?: DecisionMode | "ask" | "recommended";
  /** Something finished here that the user has not opened since, such as a scheduled run (§73); opening clears it. */
  unread?: boolean;
};

/** The user's conversation list; work-unit and subagent conversations are not in it. */
export const ConversationsDoc = defineDoc<{ items: Record<string, ConversationEntry> }>({
  kind: "raqs.conversations",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
});

export type CommittedSourceInvalidation = {
  entry_id?: number;
  root?: string;
  up_to_entry_id?: number;
  reason: string;
};

export type ConversationFenceTransition = {
  seq: number;
  /** Immutable unique transition identity verified by Engine `memory_conversation_fence_ops`. */
  opId?: string;
  decisions?: DecisionMode;
  bumpSourceEpoch?: boolean;
  invalidations?: CommittedSourceInvalidation[];
  deleted?: boolean;
};

export type ConversationFenceRecord = {
  /** Durable Engine-side conversation identity bound to this fence (persists even after deletion from `ConversationsDoc`). */
  conversationUid?: string;
  controlSeq: number;
  appliedSeq: number;
  decisions: DecisionMode;
  deleted?: boolean;
  /** Last Engine SQLite instance_id acknowledged for this fence (detects Engine DB replacement for rehydration). */
  engineInstanceId?: string;
  invalidations: CommittedSourceInvalidation[];
  /** Authoritative ordered queue of transitions committed to Harness (`seq > appliedSeq`) awaiting contiguous Engine ack. */
  pending?: ConversationFenceTransition[];
};

/** Canonical Engine-side conversation identity for cross-DB Memory fences, provenance, candidate keys, and exposure receipts. */
export function conversationEngineKey(
  entry: Pick<ConversationEntry, "uid"> | undefined,
  fallbackId: string,
): string {
  const uid = entry?.uid?.trim();
  return uid || fallbackId;
}

/** Resolve an Engine identity without mapping a numeric key to a modern conversation. */
export function resolveLocalConversation(
  items: Record<string, ConversationEntry> | undefined,
  engineKey: string,
): { localKey: string; convId: ConversationId; entry: ConversationEntry } | undefined {
  for (const [localKey, entry] of Object.entries(items ?? {})) {
    if (entry.uid === engineKey) {
      const cid = conversationId(localKey);
      if (cid !== undefined) return { localKey, convId: cid, entry };
    }
  }
  return undefined;
}

/** Exclusive `Conversations`-owned control-plane intent & crash-recovery ledger for Engine memory fences. */
export const ConversationFencesDoc = defineDoc<{ items: Record<string, ConversationFenceRecord>; legacyIdentityMigrated?: boolean }>({
  kind: "raqs.conversation-fences",
  version: 1,
  scope: "session",
  initial: () => ({ items: {}, legacyIdentityMigrated: true }),
});

/** The root request a conversation's work serves now: the user's latest turn, or the improvement round it runs. Work
 * units keep their starter's root, so the facts of one piece of work count as one. `executions` keeps the model and
 * assembly each of the last turns ran with, so learning can replay a turn after later ones (platform design §39.4). */
export const TurnDoc = defineDoc<{ root: string; execution?: ExecutionSnapshot; executions?: Record<string, ExecutionSnapshot>; endNotice?: { root: string; completed: number }; endTold?: { root: string; completed: number } }>({
  kind: "raqs.turn",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ root: "" }),
});
