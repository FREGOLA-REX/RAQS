// A long conversation in parts, and a restart that keeps the clean ones (platform design §70). A restart cuts the
// conversation into parts: a request that made a new plan starts one, and the documents model places the requests no
// plan marks, in one call, as continuing the current topic or starting another. The part that went off track keeps
// only the user's words; the earlier parts keep the user's words and the answers verbatim, without tool traffic, so
// their results stay usable and none of the wrong part's reasoning is carried on. Every part stays readable by id.

import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { type ConversationId, defineDoc, defineExtension, defineTool, type EntryRecord, type Extension, type Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { EngineClient } from "../engine/client.ts";
import { logger } from "../log.ts";
import { type ModelChoice, SHORT_CALL } from "../models/index.ts";
import { BindingDoc, ConversationsDoc, conversationId } from "./documents.ts";
import {
  DEFAULT_MEMORY_POLICY,
  exposureRefsForRoot,
  type ExposureValidityOptions,
  fetchMemorySanitization,
  isExposureRefInvalid,
  isRootMemoryTainted,
  type MemoryExposure,
  MemoryExposureDoc,
  type MemoryExposureRef,
  type MemoryPolicy,
  mergeExposureRefs,
  recordMemoryExposure,
  redactMemoryText,
  replayPendingExposureReceipts,
  resolveOriginSanitizations,
  scopesOf,
} from "./memory.ts";
import { factSite } from "./work.ts";
import { compactText, readText, textReadFields } from "./budget.ts";

const log = logger("episodes");

/** One archived user/answer exchange inside an Episode part, carrying exact versioned memory provenance for paraphrase-proof scrubbing. */
export type PartItem = { root: string; said: string; answer: string; memoryIds?: string[]; memoryRefs?: MemoryExposureRef[] };

/** One part's selected user/answer text. preview is derived prompt input; complete distinguishes new originals from legacy bounded text. wrong excludes rejected answers (soft restart only); origin distinguishes compaction archiving from off-track restart. */
export type Part = {
  id: string;
  topic: string;
  roots: string[];
  text: string;
  preview?: string;
  complete?: boolean;
  wrong?: boolean;
  origin?: "restart" | "compaction";
  items?: PartItem[];
};
/** Authoritative record of one soft-restart boundary and which clean earlier roots it preserved. */
export type SoftRestartRecord = {
  resetEntryId?: number;
  keptRoots: string[];
  wrongRoots: string[];
  at: number;
};

/** Stored conversation episode state, bound to a durable conversation `ownerUid` and Engine instance/digest receipt for cross-DB isolation and automatic DB-replacement rehydration. */
export type EpisodeState = {
  ownerUid?: string;
  parts: Part[];
  revision?: number;
  syncedRevision?: number;
  syncedEngineInstanceId?: string;
  syncedContentDigest?: string;
  restarts?: SoftRestartRecord[];
};

/** Every part of a conversation so far, oldest first: those of earlier restarts as they were cut then. */
export const EpisodeDoc = defineDoc<EpisodeState>({
  kind: "raqs.episodes",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ parts: [], revision: 0, syncedRevision: 0, restarts: [] }),
});

/** What the earlier parts may take of the new context; past it the oldest are named, to read again by id. */
export const EARLIER_BUDGET = 16_000;
const ANSWER_CHARS = 3_000;
const SAID_CHARS = 2_000;

/** One request of the conversation: what the user said, the answer that closed it, and whether it made a plan; the
 * entries they sit in and when the user said it, to open the conversation there (§171). */
export type Request = { root: string; said: string; answer: string; plan: boolean; entry: string; answerEntry?: string; at: number };

/** The requests of a context, in order, each with its final answer; `planned` are the roots that made a new plan. */
export function requestsOf(entries: readonly EntryRecord[], planned: ReadonlySet<string>): Request[] {
  const requests: Request[] = [];
  let inWorkReportTurn = false;
  for (const entry of entries) {
    if (entry.kind === "raqs.user") {
      const data = (entry.data ?? {}) as { text?: string; root?: string };
      const at = (entry.model ?? []).find((message) => message.role === "user")?.timestamp ?? 0;
      requests.push({ root: String(data.root ?? ""), said: String(data.text ?? ""), answer: "", plan: planned.has(String(data.root ?? "")), entry: String(entry.id), at });
      inWorkReportTurn = false;
      continue;
    }
    // AQR-DEEP-R-M02 / W3-RQ-MEM-01: Never attach assistant replies triggered by `raqs.work-report`,
    // `raqs.work-notice`, `raqs.plan-issue`, or `raqs.round` onto the preceding clean `raqs.user` root.
    if (
      entry.kind === "raqs.work-report" ||
      entry.kind === "raqs.work-notice" ||
      entry.kind === "raqs.plan-issue" ||
      entry.kind === "raqs.round"
    ) {
      inWorkReportTurn = true;
      continue;
    }
    if (inWorkReportTurn) continue;
    const current = requests.at(-1);
    if (!current) continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "assistant") continue;
      const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
      if (text.trim()) {
        current.answer = text;
        current.answerEntry = String(entry.id);
      }
    }
  }
  return requests;
}

export type PartsReading = {
  starts: ReadonlySet<number>;
  topics: ReadonlyMap<number, string>;
  /** In restart mode, the earliest request index of the continuous abandoned off-track tail. */
  offTrackFrom?: number;
};

/** Where the parts begin and what each is about: a new plan starts a part; `starts` and `topics` are the documents
 * model's reading of the others (indexes into `requests`), absent when it failed. When `reading.offTrackFrom` is set
 * (restart mode), all requests from `offTrackFrom` through the end stay grouped in the single final discarded part. */
export function cut(requests: readonly Request[], reading?: PartsReading): { start: number; end: number; topic: string }[] {
  const offTrackFrom =
    reading?.offTrackFrom !== undefined &&
    Number.isInteger(reading.offTrackFrom) &&
    reading.offTrackFrom >= 0 &&
    reading.offTrackFrom < requests.length
      ? reading.offTrackFrom
      : undefined;
  const parts: { start: number; end: number; topic: string }[] = [];
  requests.forEach((request, index) => {
    const insideOffTrackTail = offTrackFrom !== undefined && index > offTrackFrom;
    const startsOffTrackTail = offTrackFrom !== undefined && index === offTrackFrom;
    if (index === 0 || startsOffTrackTail || (!insideOffTrackTail && (request.plan || reading?.starts.has(index)))) {
      parts.push({ start: index, end: index, topic: reading?.topics.get(index) ?? request.said.replace(/\s+/g, " ").slice(0, 80) });
    } else {
      parts.at(-1)!.end = index;
    }
  });
  return parts;
}

const READING = `You read the requests of one conversation, oldest first, and say where its topics change. A request marked [new plan] starts a new part already. For each other request say whether it continues the topic before it or starts a new one: a new question, a different strategy or data, a different deliverable. A follow-up, a correction, a rerun with other settings or a request about the same work continues. Give each part a topic line in English, under 12 words, naming what it is about. Reply with one JSON object only: {"starts": [indexes of the requests that start a new part, the [new plan] ones included], "topics": {"<index of the part's first request>": "<topic>"}}.`;

const RESTART_READING_ADDENDUM = `

This conversation is being restarted because its latest stretch went off track and is being abandoned. Any follow-up, parameter tweak, control removal, critique, rejection, stop/abort message, or "start fresh" / restart announcement about that off-track draft or attempt CONTINUES the same off-track part — NEVER split a rejection, critique, or restart announcement into a separate new part. Also include "off_track_from": <integer index in 0..N-1> naming the earliest request where the abandoned off-track stretch began (use 0 if the entire conversation went off track), so every request from off_track_from through the end stays in the single final discarded part.`;

/** The documents model's reading of where the topics change; undefined when it fails or answers out of form. */
export async function readParts(
  models: Models,
  choice: ModelChoice,
  requests: readonly Request[],
  options?: { mode?: "compaction" | "restart" },
): Promise<{ starts: Set<number>; topics: Map<number, string>; offTrackFrom?: number } | undefined> {
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model || requests.length < 2) return undefined;
  const listed = requests.map((request, index) => `${index}${request.plan ? " [new plan]" : ""}: ${request.said.replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
  const systemPrompt = options?.mode === "restart" ? `${READING}${RESTART_READING_ADDENDUM}` : READING;
  try {
    const reply = await models.completeSimple(model, { systemPrompt, messages: [{ role: "user", content: listed, timestamp: Date.now() }] }, { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as "high" }), ...SHORT_CALL });
    if (reply.errorMessage) throw new Error(reply.errorMessage);
    const text = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { starts?: unknown; topics?: unknown; off_track_from?: unknown };
    const starts = new Set((Array.isArray(parsed.starts) ? parsed.starts : []).map(Number).filter((index) => Number.isInteger(index) && index > 0 && index < requests.length));
    const topics = new Map(Object.entries(parsed.topics && typeof parsed.topics === "object" ? (parsed.topics as Record<string, unknown>) : {}).flatMap(([key, value]) => (typeof value === "string" && value.trim() ? [[Number(key), value.trim().slice(0, 120)] as const] : [])));
    const rawOffTrack = typeof parsed.off_track_from === "number" ? parsed.off_track_from : Number.NaN;
    const offTrackFrom =
      options?.mode === "restart" && Number.isInteger(rawOffTrack) && rawOffTrack >= 0 && rawOffTrack < requests.length
        ? rawOffTrack
        : undefined;
    return { starts, topics, ...(offTrackFrom !== undefined ? { offTrackFrom } : {}) };
  } catch (error) {
    // A failure leaves the requests in the parts the plans mark.
    log.warn("parts not read", { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return undefined;
  }
}

/** The complete selected user/answer text; tool traffic and rejected-part answers stay outside this representation. */
export function transcript(requests: readonly Request[], withAnswers = true): string {
  return requests.map((request) => [`User: ${request.said}`, ...(withAnswers && request.answer ? [`Answer: ${request.answer}`] : [])].join("\n")).join("\n\n");
}

/** The new context after a restart: bounded quotes/previews of earlier parts, newest kept first and shown oldest
 * first, the rest named; the part that went off track as the user's words only; what still runs; and the closing line. */
export function handoff(parts: readonly Part[], units: readonly string[]): string {
  const earlier = parts.filter((part) => !part.wrong);
  const wrong = parts.at(-1)!;
  let room = EARLIER_BUDGET;
  const shown = (part: Part) => part.preview ?? part.text;
  const quoted = (part: Part) => `${shown(part)}${part.complete ? "" : `\n[Legacy bounded text; omitted original tails are not available through this stored part.]`}`;
  const kept = new Set<string>();
  for (const part of [...earlier].reverse()) {
    if (shown(part).length > room) break;
    kept.add(part.id);
    room -= shown(part).length;
  }
  const lines = [
    "The user restarted this conversation because its latest part went off track. Earlier stored user text and answers are quoted below. Marked previews of complete parts expand with episode_read; legacy stored text may remain bounded. The part that went off track keeps only what the user said: do not repeat its approach, and ask when it is unclear what to keep.",
    ...earlier.filter((part) => !kept.has(part.id)).map((part) => `Earlier part ${part.id}, "${part.topic}": read it with episode_read when it bears on the work.`),
    ...earlier.filter((part) => kept.has(part.id)).map((part) => `## Earlier part ${part.id}: ${part.topic}\n${quoted(part)}`),
    `## The part that went off track (${wrong.id}): ${wrong.topic}\n${compactText(quoted(wrong), `episode_read id ${wrong.id}`, EARLIER_BUDGET)}`,
    ...(units.length ? ["Work units of this conversation (read results with work_result):", ...units] : []),
    "The restart does not let a plan go on by itself: check what is running and what was delivered first.",
  ];
  return lines.join("\n\n");
}

/** Filter out requests whose root was already archived into an earlier Episode part (prevents duplication across compactions & restarts). */
export function unarchivedRequests(previous: readonly Part[], requests: readonly Request[]): Request[] {
  const seen = new Set(previous.flatMap((part) => part.roots).filter(Boolean));
  return requests.filter((request) => !request.root || !seen.has(request.root));
}

function renderPartText(items: readonly PartItem[], withAnswers: boolean): string {
  return items
    .map((item) => [`User: ${item.said}`, ...(withAnswers && item.answer ? [`Answer: ${item.answer}`] : [])].join("\n"))
    .join("\n\n");
}

function renderPartPreview(id: string, items: readonly PartItem[], withAnswers: boolean): string {
  const reader = `episode_read id ${id}`;
  return items
    .map((item) => [
      `User: ${compactText(item.said, reader, SAID_CHARS)}`,
      ...(withAnswers && item.answer ? [`Answer: ${compactText(item.answer, reader, ANSWER_CHARS)}`] : []),
    ].join("\n"))
    .join("\n\n");
}

function partItemsOf(requests: readonly Request[], withAnswers: boolean, exposure?: MemoryExposure): PartItem[] {
  return requests.map((request) => {
    const memoryRefs = exposureRefsForRoot(exposure, request.root, "direct");
    const memoryIds = [...new Set(memoryRefs.map((ref) => ref.id))];
    return {
      root: request.root,
      said: request.said,
      answer: withAnswers ? request.answer : "",
      ...(memoryIds.length ? { memoryIds } : {}),
      ...(memoryRefs.length ? { memoryRefs } : {}),
    };
  });
}

function omissionNotice(options: { enabled: boolean; lookupFailed?: boolean }): string {
  if (options.lookupFailed) return "[Assistant answer omitted because memory withdrawal status could not be verified.]";
  if (!options.enabled) return "[Assistant answer omitted because cross-conversation memory recall is turned off.]";
  return "[Assistant answer omitted because it relied on a memory that has since been withdrawn.]";
}

/** Scrub withdrawn, superseded, out-of-scope, disabled, or unverified memories out of extracted requests before archiving or soft-restart handoff. */
export function sanitizeRequestsForMemory(
  requests: readonly Request[],
  options: ExposureValidityOptions,
): Request[] {
  const failClosed = Boolean(options.lookupFailed);
  const withdrawnOnly = options.entries.filter((entry) => !entry.active);
  const answerMarker = failClosed
    ? "[memory omitted: withdrawal status unavailable]"
    : options.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  const omitted = omissionNotice(options);
  return requests.map((request) => {
    const said = withdrawnOnly.length ? redactMemoryText(request.said, withdrawnOnly, "[withdrawn memory omitted]") : request.said;
    const tainted = isRootMemoryTainted(request.root, request.answer, options);
    const answer = tainted && request.answer.trim()
      ? omitted
      : options.entries.length
        ? redactMemoryText(request.answer, options.entries, answerMarker)
        : request.answer;
    return { ...request, said, answer };
  });
}

function omittedTopicNotice(options: { enabled: boolean; lookupFailed?: boolean }): string {
  if (options.lookupFailed) return "[Earlier part: memory withdrawal status unavailable]";
  if (!options.enabled) return "[Earlier part: memory recall turned off]";
  return "[Earlier part with omitted memory-dependent reply]";
}

/** Scrub withdrawn, superseded, out-of-scope, disabled, or unverified memories out of stored Episode parts (per-item versioned provenance + fail-closed + tainted topic downgrade). */
export function sanitizePartsForMemory(
  parts: readonly Part[],
  options: ExposureValidityOptions,
): { parts: Part[]; changed: boolean } {
  const failClosed = Boolean(options.lookupFailed);
  const hasWithdrawnIds = options.entries.some((e) => !e.active) || Boolean(options.exposure?.forgotten.length);
  if (
    !parts.length ||
    (options.enabled &&
      !failClosed &&
      !options.entries.length &&
      !hasWithdrawnIds &&
      options.currentReadable === undefined &&
      !options.hadContentChangeIds?.length)
  ) {
    return { parts: [...parts], changed: false };
  }
  const withdrawnOnly = options.entries.filter((entry) => !entry.active);
  const marker = failClosed
    ? "[memory omitted: withdrawal status unavailable]"
    : options.enabled
      ? "[withdrawn memory omitted]"
      : "[memory omitted while recall is off]";
  const omitted = omissionNotice(options);
  const omittedTopic = omittedTopicNotice(options);
  let changed = false;

  const next = parts.map((part) => {
    const withAnswers = !part.wrong;
    if (part.items?.length) {
      let itemsChanged = false;
      let anyTainted = false;
      const cleanSaidSnippets: string[] = [];
      const nextItems = part.items.map((item) => {
        const said = withdrawnOnly.length ? redactMemoryText(item.said, withdrawnOnly, "[withdrawn memory omitted]") : item.said;
        const tainted =
          withAnswers &&
          isRootMemoryTainted(item.root, item.answer, {
            ...options,
            extraDirectRefs: item.memoryRefs,
            extraDirectIds: item.memoryIds,
          });
        if (tainted) anyTainted = true;
        else if (said.trim()) cleanSaidSnippets.push(said.replace(/\s+/g, " ").trim());
        const answer = tainted && item.answer.trim()
          ? omitted
          : options.entries.length
            ? redactMemoryText(item.answer, options.entries, marker)
            : item.answer;
        if (said !== item.said || answer !== item.answer) itemsChanged = true;
        return {
          root: item.root,
          said,
          answer,
          ...(item.memoryIds?.length ? { memoryIds: [...item.memoryIds] } : {}),
          ...(item.memoryRefs?.length ? { memoryRefs: item.memoryRefs.map((ref) => ({ ...ref })) } : {}),
        };
      });
      // LLM-generated part topics may paraphrase withdrawn memories from tainted turns; downgrade whenever any turn in the part is tainted.
      const topic = anyTainted
        ? cleanSaidSnippets.length > 0
          ? cleanSaidSnippets[0]!.slice(0, 80)
          : omittedTopic
        : redactMemoryText(part.topic, options.entries, marker);
      const text = itemsChanged ? renderPartText(nextItems, withAnswers) : redactMemoryText(part.text, options.entries, marker);
      const preview = itemsChanged
        ? renderPartPreview(part.id, nextItems, withAnswers)
        : part.preview !== undefined
          ? redactMemoryText(part.preview, options.entries, marker)
          : undefined;
      if (itemsChanged || anyTainted || topic !== part.topic || text !== part.text || preview !== part.preview) {
        if (itemsChanged || topic !== part.topic || text !== part.text || preview !== part.preview) changed = true;
        return { ...part, topic, text, ...(preview !== undefined ? { preview } : {}), items: nextItems };
      }
      return part;
    }

    // Legacy stored part without per-item breakdown: check part.roots against provenance (and fail closed if unverified!).
    const legacyTainted =
      part.roots.some((root) => isRootMemoryTainted(root, part.text, options)) ||
      (failClosed && !part.roots.length);
    const topic = legacyTainted ? omittedTopic : redactMemoryText(part.topic, options.entries, marker);
    const text = legacyTainted ? omitted : redactMemoryText(part.text, options.entries, marker);
    const preview = legacyTainted
      ? omitted
      : part.preview !== undefined
        ? redactMemoryText(part.preview, options.entries, marker)
        : undefined;
    if (topic !== part.topic || text !== part.text || preview !== part.preview) {
      changed = true;
      return { ...part, topic, text, ...(preview !== undefined ? { preview } : {}) };
    }
    return part;
  });

  return { parts: changed ? next : [...parts], changed };
}

function clonePlainPart(part: Part): Part {
  return {
    ...part,
    roots: [...part.roots],
    ...(part.items
      ? {
          items: part.items.map((item) => ({
            root: item.root,
            said: item.said,
            answer: item.answer,
            ...(item.memoryIds?.length ? { memoryIds: [...item.memoryIds] } : {}),
            ...(item.memoryRefs?.length ? { memoryRefs: item.memoryRefs.map((ref) => ({ ...ref })) } : {}),
          })),
        }
      : {}),
  };
}

/** Resolve (or atomically allocate for legacy conversations) the durable cross-DB `ownerUid` of a conversation's Episode projection. */
export async function resolveEpisodeOwnerUid(
  harness: Harness | undefined,
  ownerKey: string,
  ownerId: ConversationId | undefined,
  context: Context,
): Promise<string | undefined> {
  if (!harness || ownerId === undefined) return undefined;
  const [epDoc, convs] = await Promise.all([
    harness.snapshot(EpisodeDoc, ownerId, context),
    harness.snapshot(ConversationsDoc, context),
  ]);
  const existing = epDoc?.ownerUid || convs?.items[ownerKey]?.uid;
  if (existing) {
    if (epDoc && !epDoc.ownerUid) {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(EpisodeDoc, ownerId);
        if (!doc.ownerUid) doc.ownerUid = existing;
      }, context);
    }
    return existing;
  }
  const generated = `conv-${randomUUID()}`;
  return await harness.commit(async (tx) => {
    const doc = await tx.doc(EpisodeDoc, ownerId);
    const conv = (await tx.doc(ConversationsDoc)).items[ownerKey];
    const chosen = doc.ownerUid || conv?.uid || generated;
    doc.ownerUid = chosen;
    if (conv && !conv.uid) conv.uid = chosen;
    return chosen;
  }, context);
}

/** Commit updated Episode parts (bumping `revision`) and sync to Engine under durable `ownerUid`; ONLY marks sync receipt once Engine confirms `(revision, content_digest, engine_instance_id)`. */
export async function commitAndSyncEpisodes(
  engine: EngineClient,
  harness: Harness | undefined,
  ownerKey: string,
  ownerId: ConversationId | undefined,
  parts: readonly Part[],
  context: Context,
  options?: { appendRestart?: SoftRestartRecord },
): Promise<boolean> {
  const plainParts = parts.map(clonePlainPart);
  let targetRevision = 0;
  let ownerUid: string | undefined;
  if (harness && ownerId !== undefined) {
    ownerUid = await resolveEpisodeOwnerUid(harness, ownerKey, ownerId, context);
    targetRevision = await harness.commit(async (tx) => {
      const doc = await tx.doc(EpisodeDoc, ownerId);
      if (ownerUid && !doc.ownerUid) doc.ownerUid = ownerUid;
      const nextRev = (doc.revision ?? 0) + 1;
      doc.parts = plainParts;
      doc.revision = nextRev;
      delete doc.syncedContentDigest;
      if (options?.appendRestart) {
        doc.restarts = [
          ...(doc.restarts ?? []),
          {
            ...(options.appendRestart.resetEntryId !== undefined ? { resetEntryId: options.appendRestart.resetEntryId } : {}),
            keptRoots: [...options.appendRestart.keptRoots],
            wrongRoots: [...options.appendRestart.wrongRoots],
            at: options.appendRestart.at,
          },
        ];
      }
      return nextRev;
    }, context);
  }
  try {
    const res = await engine.syncEpisodes(ownerKey, plainParts, targetRevision > 0 ? targetRevision : undefined, ownerUid);
    const engineRev = res.revision;
    const confirmed = !res.stale && (engineRev === undefined || engineRev >= targetRevision);
    if (confirmed && harness && ownerId !== undefined && targetRevision > 0) {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(EpisodeDoc, ownerId);
        if ((doc.revision ?? 0) === targetRevision) {
          doc.syncedRevision = Math.max(doc.syncedRevision ?? 0, targetRevision);
          if (res.engine_instance_id) doc.syncedEngineInstanceId = res.engine_instance_id;
          if (res.content_digest) doc.syncedContentDigest = res.content_digest;
        }
      }, context);
    }
    return confirmed;
  } catch (error) {
    log.warn("episodes not synced to engine", { conversation: ownerKey, ownerUid, revision: targetRevision, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return false;
  }
}

/** Verify Engine's episode projection matches local `EpisodeDoc` (`ownerUid`, `revision`, `engine_instance_id`, `content_digest`); automatically rebuilds projection if Engine DB was replaced or lagged, and returns `false` on failure so readers fail closed. */
export async function ensureEpisodesSynced(
  engine: EngineClient,
  harness: Harness | undefined,
  ownerKey: string,
  ownerId: ConversationId | undefined,
  context: Context,
): Promise<boolean> {
  if (!harness || ownerId === undefined) return true;
  const doc = await harness.snapshot(EpisodeDoc, ownerId, context);
  if (!doc || !doc.parts.length) return true;
  const rev = doc.revision ?? 0;
  const synced = doc.syncedRevision ?? 0;
  const ownerUid = await resolveEpisodeOwnerUid(harness, ownerKey, ownerId, context);

  // Verify live Engine projection state (catches replaced/emptied Engine DBs even when local syncedRevision >= rev).
  let needsSync = synced < rev;
  if (!needsSync) {
    try {
      const liveState = await engine.episodeState(ownerKey, ownerUid);
      const instanceChanged = Boolean(
        liveState.engine_instance_id &&
          doc.syncedEngineInstanceId &&
          liveState.engine_instance_id !== doc.syncedEngineInstanceId,
      );
      const digestMismatch = Boolean(doc.syncedContentDigest && liveState.content_digest !== doc.syncedContentDigest);
      const behind = liveState.revision < rev || (liveState.parts !== undefined && liveState.parts === 0 && doc.parts.length > 0);
      needsSync = instanceChanged || digestMismatch || behind;
    } catch (error) {
      log.warn("episode state verification failed; failing closed against unverified engine index", {
        conversation: ownerKey,
        ownerUid,
        revision: rev,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error),
      });
      return false;
    }
  }
  if (!needsSync) return true;

  const plainParts = doc.parts.map(clonePlainPart);
  try {
    const res = await engine.syncEpisodes(ownerKey, plainParts, rev > 0 ? rev : undefined, ownerUid);
    const engineRev = res.revision;
    const confirmed = !res.stale && (engineRev === undefined || engineRev >= rev);
    if (confirmed) {
      await harness.commit(async (tx) => {
        const live = await tx.doc(EpisodeDoc, ownerId);
        if ((live.revision ?? 0) === rev) {
          live.syncedRevision = Math.max(live.syncedRevision ?? 0, rev);
          if (res.engine_instance_id) live.syncedEngineInstanceId = res.engine_instance_id;
          if (res.content_digest) live.syncedContentDigest = res.content_digest;
        }
      }, context);
    }
    return confirmed;
  } catch (error) {
    log.warn("pending episode resync failed; failing closed against stale engine index", { conversation: ownerKey, ownerUid, revision: rev, syncedRevision: synced, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return false;
  }
}

/** Immediately scrub permanently withdrawn, superseded, or out-of-scope memories out of a conversation's persisted EpisodeDoc and engine episodes table. */
function collectEpisodeOriginRefs(
  parts: readonly Part[],
  exposure: MemoryExposure | undefined,
): MemoryExposureRef[] {
  const out: MemoryExposureRef[] = [];
  for (const part of parts) {
    for (const item of part.items ?? []) {
      if (item.memoryRefs?.length) out.push(...item.memoryRefs);
    }
  }
  if (exposure) {
    for (const refs of Object.values(exposure.refsByRoot ?? {})) out.push(...refs);
    for (const refs of Object.values(exposure.listedRefsByRoot ?? {})) out.push(...refs);
    for (const refs of Object.values(exposure.summaryRefs ?? {})) out.push(...refs);
  }
  return out;
}

export async function scrubStoredEpisodes(
  engine: EngineClient,
  harness: Harness | undefined,
  ownerKey: string,
  ownerId: ConversationId | undefined,
  scopes: [string, string][],
  context: Context,
): Promise<void> {
  if (!harness || ownerId === undefined) return;
  const doc = await harness.snapshot(EpisodeDoc, ownerId, context);
  if (!doc?.parts.length) return;
  await replayPendingExposureReceipts(engine, harness, context, ownerKey);
  const exposure = await harness.snapshot(MemoryExposureDoc, ownerId, context);
  const sanitization = await fetchMemorySanitization(engine, scopes, true, exposure);
  const project = scopes.find(([kind]) => kind === "project")?.[1];
  const node = scopes.find(([kind]) => kind === "agent")?.[1];
  const syntheticBinding = { kind: "workspace" as const, ...(project ? { project } : {}), ...(node ? { node } : {}) };
  const originSanitization = await resolveOriginSanitizations(
    engine,
    syntheticBinding,
    true,
    exposure,
    collectEpisodeOriginRefs(doc.parts, undefined),
  );
  // Only permanently scrub confirmed invalidations (not transient outages — outages fail closed at read/search time).
  const anyOriginFailed = [...originSanitization.values()].some((s) => s.lookupFailed);
  if ((sanitization.lookupFailed || anyOriginFailed) && !exposure?.forgotten.length) return;
  const permanentEntries = [
    ...sanitization.entries.filter((entry) => !entry.active),
    ...[...originSanitization.values()].flatMap((s) => s.entries.filter((entry) => !entry.active)),
  ];
  const scrubbed = sanitizePartsForMemory(doc.parts, {
    enabled: true,
    entries: permanentEntries,
    lookupFailed: false,
    ...(sanitization.lookupFailed ? {} : { currentReadable: sanitization.currentReadable, hadContentChangeIds: sanitization.hadContentChangeIds }),
    ...(originSanitization.size ? { originSanitization } : {}),
    exposure,
  });
  if (!scrubbed.changed) return;
  await commitAndSyncEpisodes(engine, harness, ownerKey, ownerId, scrubbed.parts, context);
}

/** Reading the earlier parts of the conversation one is in: by what they are about, and whole by id. */
export function episodesExtension(
  engine: EngineClient,
  options?: { harness?: () => Harness | undefined; memoryPolicy?: MemoryPolicy },
): Extension {
  // The parts belong to the user's conversation; a unit inside it reads them as its starter would.
  const policy = options?.memoryPolicy ?? DEFAULT_MEMORY_POLICY;
  const owner = async (api: ToolExecutionApi, context: Context) => (await factSite(api, api.conversationId, context)).user_conversation;
  return defineExtension({
    name: "episodes",
    tools: [
      defineTool({
        name: "episode_find",
        description: "Find earlier parts of this conversation by what they were about: clean archived parts from compaction or earlier parts a restart kept, each with its topic, and any part that went off track marked as such. Read one whole with episode_read.",
        parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 300 }) }),
        structuredOutputSchema: Type.Object({
          parts: Type.Array(
            Type.Object(
              {
                id: Type.String(),
                topic: Type.String(),
                complete: Type.Optional(Type.Boolean()),
                origin: Type.Optional(Type.String()),
                wrong: Type.Optional(Type.Boolean()),
              },
              { additionalProperties: true },
            ),
          ),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const site = await factSite(api, api.conversationId, context);
          const ownerKey = site.user_conversation;
          const ownerConvId = conversationId(ownerKey);
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const scopes = scopesOf(binding);
          const ownerBinding = ownerConvId !== undefined ? await api.snapshot(BindingDoc, ownerConvId, context) : binding;
          const ownerScopes = scopesOf(ownerBinding);
          const enabled = policy.enabled(site.root);
          const harness = options?.harness?.();
          // Hard penetration: scrub confirmed withdrawals/invalidations under the owner's binding BEFORE searching;
          // narrower sub-units never mutate the owner's EpisodeDoc, but still filter returned results under their own scopes.
          await scrubStoredEpisodes(engine, harness, ownerKey, ownerConvId, ownerScopes, context);
          const synced = await ensureEpisodesSynced(engine, harness, ownerKey, ownerConvId, context);
          const exposure = ownerConvId !== undefined ? await api.snapshot(MemoryExposureDoc, ownerConvId, context) : undefined;
          const sanitization = await fetchMemorySanitization(engine, scopes, enabled, exposure);
          const episodeSnap = ownerConvId !== undefined ? await api.snapshot(EpisodeDoc, ownerConvId, context) : undefined;
          const storedParts = episodeSnap?.parts ?? [];
          const originSanitization = await resolveOriginSanitizations(
            engine,
            binding,
            enabled,
            exposure,
            collectEpisodeOriginRefs(storedParts, undefined),
          );
          const allEntries = [
            ...sanitization.entries,
            ...[...originSanitization.values()].flatMap((s) => s.entries),
          ];
          const ownerUid = episodeSnap?.ownerUid ?? (ownerConvId !== undefined ? (await api.snapshot(ConversationsDoc, context))?.items[ownerKey]?.uid : undefined);
          const requiredRev = (episodeSnap?.revision ?? 0) > 0 ? episodeSnap!.revision! : undefined;
          const expectedDigest = episodeSnap?.syncedContentDigest;
          // Single-source-of-truth guard: when Harness owns this conversation and EpisodeDoc has NO archived parts,
          // NEVER fall back to querying shared Engine rows (prevents cross-Studio numeric ID leakage).
          if (harness && ownerConvId !== undefined && storedParts.length === 0) {
            return {
              output: [{ type: "text", text: JSON.stringify({ parts: [] }) }],
              structuredOutput: { parts: [] },
              details: { matches: 0 },
            };
          }
          const sanitizedStored = sanitizePartsForMemory(storedParts, {
            ...sanitization,
            ...(originSanitization.size ? { originSanitization } : {}),
            exposure,
          }).parts;
          const queryTerms = args.query
            .toLowerCase()
            .split(/[\s,.;:!?()[\]{}"'`]+/)
            .filter((t) => t.length >= 2);
          const buildLocalMatches = () =>
            sanitizedStored
              .filter((clean) => {
                const hasRealContent = clean.items
                  ? clean.items.some((item) => item.said.trim() && !item.answer.startsWith("[Assistant answer omitted"))
                  : !clean.text.startsWith("[Assistant answer omitted");
                if (sanitization.lookupFailed && !hasRealContent) return false;
                if (!hasRealContent) return false;
                const hay = `${clean.topic}\n${clean.text}`.toLowerCase();
                if (!queryTerms.length) return hay.includes(args.query.trim().toLowerCase());
                return queryTerms.some((t) => hay.includes(t));
              })
              .map((clean) => ({
                id: clean.id,
                topic: clean.topic,
                ...(clean.complete !== undefined ? { complete: clean.complete } : {}),
                ...(clean.origin !== undefined ? { origin: clean.origin } : {}),
                ...(clean.wrong !== undefined ? { wrong: clean.wrong } : {}),
              }));
          let payload: { parts: { id: string; topic: string; complete?: boolean; origin?: string; wrong?: boolean }[] };
          if (!synced) {
            // Fail closed: Engine's episode index is stale relative to scrubbed EpisodeDoc. NEVER query stale Engine FTS/vectors!
            payload = { parts: buildLocalMatches() };
          } else {
            const found = await engine.searchEpisodes(ownerKey, args.query, requiredRev, ownerUid, expectedDigest);
            if (
              found.stale ||
              (requiredRev !== undefined && found.revision !== undefined && found.revision < requiredRev) ||
              (expectedDigest && found.content_digest !== expectedDigest)
            ) {
              // Engine projection lagged or diverged from local EpisodeDoc: fail closed onto scrubbed local EpisodeDoc.
              payload = { parts: buildLocalMatches() };
            } else {
              const localIds = new Set(storedParts.map((part) => part.id));
              const ownedHits = harness && ownerConvId !== undefined ? found.parts.filter((hit) => localIds.has(hit.id)) : found.parts;
              const needsFilter =
                !enabled ||
                sanitization.lookupFailed ||
                allEntries.length > 0 ||
                originSanitization.size > 0 ||
                Boolean(exposure?.forgotten.length) ||
                sanitization.currentReadable !== undefined ||
                Boolean(sanitization.hadContentChangeIds?.length);
              payload = { parts: ownedHits };
              if (needsFilter) {
                const rawById = new Map(storedParts.map((part) => [part.id, part]));
                const cleanById = new Map(sanitizedStored.map((part) => [part.id, part]));
                const topicMarker = sanitization.lookupFailed
                  ? "[memory omitted: withdrawal status unavailable]"
                  : enabled
                    ? "[withdrawn memory omitted]"
                    : "[memory omitted while recall is off]";
                const filtered = ownedHits
                  .map((hit) => ({
                    ...hit,
                    topic: cleanById.get(hit.id)?.topic ?? redactMemoryText(hit.topic, allEntries, topicMarker),
                  }))
                  .filter((hit) => {
                    const raw = rawById.get(hit.id);
                    const clean = cleanById.get(hit.id);
                    if (!raw || !clean) return false;
                    const cleanHay = `${clean.topic}\n${clean.text}`.toLowerCase();
                    const rawHay = `${raw.topic}\n${raw.text}`.toLowerCase();
                    // If clean text has nothing left except omission notices, hide the hit.
                    const hasRealContent = clean.items
                      ? clean.items.some((item) => item.said.trim() && !item.answer.startsWith("[Assistant answer omitted"))
                      : !clean.text.startsWith("[Assistant answer omitted");
                    if (sanitization.lookupFailed && !hasRealContent) return false;
                    if (!queryTerms.length) return hasRealContent;
                    const matchedRaw = queryTerms.filter((t) => rawHay.includes(t));
                    if (!matchedRaw.length) return hasRealContent;
                    // Drop hit whenever every matching query term only existed inside quarantined/redacted text!
                    return matchedRaw.some((t) => cleanHay.includes(t));
                  });
                payload = { parts: filtered };
              }
            }
          }
          // Co-load companion reader `episode_read` on non-empty hits (same pattern as web_search -> web_read),
          // avoiding an extra full-context `find("episode_read")` round-trip when recovering compacted episodes.
          const shouldLoadReader =
            payload.parts.length > 0 &&
            (await api.agent(context)).deferred.some((tool) => tool.name === "episode_read");
          return {
            output: [{ type: "text", text: JSON.stringify(payload) }],
            structuredOutput: payload,
            details: { matches: payload.parts.length },
            ...(shouldLoadReader ? { control: { addTools: ["episode_read"] } } : {}),
          };
        },
      }),
      defineTool({
        name: "episode_read",
        description: "Read an earlier part by id (e1, e2 …), with exact offset pages, lines or literal keyword context. Complete parts retain selected user text and answers, without tool traffic. A part left behind on soft restart has only the user's words. Legacy bounded parts explicitly lack unretained tails; a page is not a claim that the whole part was read.",
        parameters: Type.Object({ id: Type.String({ pattern: "^e[0-9]{1,4}$" }), expected_digest: Type.Optional(Type.String({ maxLength: 64 })), ...textReadFields }),
        replay: "safe",
        execute: async (args, api, context) => {
          const site = await factSite(api, api.conversationId, context);
          const ownerKey = await owner(api, context);
          const ownerConvId = conversationId(ownerKey);
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const ownerBinding = ownerConvId !== undefined ? await api.snapshot(BindingDoc, ownerConvId, context) : binding;
          const enabled = policy.enabled(site.root);
          const harness = options?.harness?.();
          await scrubStoredEpisodes(engine, harness, ownerKey, ownerConvId, scopesOf(ownerBinding), context);
          const synced = await ensureEpisodesSynced(engine, harness, ownerKey, ownerConvId, context);
          await replayPendingExposureReceipts(engine, harness, context, ownerKey);
          const exposure = ownerConvId !== undefined ? await api.snapshot(MemoryExposureDoc, ownerConvId, context) : undefined;
          const episodeSnap = ownerConvId !== undefined ? await api.snapshot(EpisodeDoc, ownerConvId, context) : undefined;
          const storedPart = episodeSnap?.parts.find((item) => item.id === args.id);
          const ownerUid = episodeSnap?.ownerUid ?? (ownerConvId !== undefined ? (await api.snapshot(ConversationsDoc, context))?.items[ownerKey]?.uid : undefined);
          const requiredRev = (episodeSnap?.revision ?? 0) > 0 ? episodeSnap!.revision! : undefined;
          const expectedDigest = episodeSnap?.syncedContentDigest;
          // Single-source-of-truth guard: when Harness owns this conversation and local EpisodeDoc has NO matching part,
          // NEVER fall back to reading unknown Engine rows (eliminates shared-Engine cross-Studio episode leakage).
          if (harness && ownerConvId !== undefined && !storedPart) {
            throw new Error(`No earlier part ${args.id} in this conversation`);
          }
          const sanitization = await fetchMemorySanitization(engine, scopesOf(binding), enabled, exposure);
          const originSanitization = await resolveOriginSanitizations(
            engine,
            binding,
            enabled,
            exposure,
            collectEpisodeOriginRefs(storedPart ? [storedPart] : [], undefined),
          );
          let candidate: Part;
          if (!synced) {
            // Fail closed against stale unsynced Engine episode text: read strictly from local scrubbed EpisodeDoc.
            if (!storedPart) {
              throw new Error(`Episode part ${args.id} is unavailable while episode sync is pending`);
            }
            candidate = storedPart;
          } else if (storedPart) {
            // Local EpisodeDoc holds the authoritative scrubbed text; verify Engine projection stays aligned or serve local verbatim.
            let enginePart: Awaited<ReturnType<EngineClient["readEpisode"]>> | undefined;
            try {
              enginePart = await engine.readEpisode(ownerKey, args.id, requiredRev, ownerUid, expectedDigest);
            } catch {
              enginePart = undefined;
            }
            const engineValid = Boolean(
              enginePart &&
                (requiredRev === undefined || enginePart.revision === undefined || enginePart.revision >= requiredRev) &&
                (!expectedDigest || enginePart.content_digest === expectedDigest),
            );
            candidate = engineValid && enginePart
              ? { ...storedPart, topic: storedPart.topic || enginePart.topic, text: storedPart.text || enginePart.text, complete: storedPart.complete ?? enginePart.complete, wrong: storedPart.wrong ?? enginePart.wrong, origin: (storedPart.origin ?? enginePart.origin ?? "restart") as "restart" | "compaction" }
              : storedPart;
          } else {
            const enginePart = await engine.readEpisode(ownerKey, args.id, requiredRev, ownerUid, expectedDigest);
            candidate = {
              id: enginePart.id,
              topic: enginePart.topic,
              roots: [],
              text: enginePart.text,
              complete: enginePart.complete,
              wrong: enginePart.wrong,
              origin: (enginePart.origin ?? "restart") as "restart" | "compaction",
            };
          }
          const cleaned = sanitizePartsForMemory([candidate], {
            ...sanitization,
            ...(originSanitization.size ? { originSanitization } : {}),
            exposure,
          }).parts[0]!;
          // W3-RQ-MEM-01: Verify `expected_digest` STRICTLY BEFORE committing memory exposure receipts so a stale
          // cursor failure never pollutes MemoryExposureDoc!
          const contentDigest = createHash("sha256").update(cleaned.text, "utf8").digest("hex").slice(0, 24);
          const requestedDigest = typeof (args as { expected_digest?: unknown }).expected_digest === "string"
            ? (args as { expected_digest: string }).expected_digest.trim()
            : "";
          if (requestedDigest && requestedDigest !== contentDigest) {
            throw new Error(`stale_episode_cursor: Part ${cleaned.id} changed after memory sanitization; re-read from offset 0`);
          }
          // Propagate exact versioned provenance from any non-omitted memory-dependent episode items actually returned to this turn.
          if (enabled && !sanitization.lookupFailed && !cleaned.wrong) {
            const validityOptions: ExposureValidityOptions = {
              ...sanitization,
              ...(originSanitization.size ? { originSanitization } : {}),
              exposure,
            };
            let suppliedRefs: MemoryExposureRef[] = [];
            const collect = (refs: readonly MemoryExposureRef[]) => {
              const valid = refs.filter((ref) => !isExposureRefInvalid(ref, validityOptions));
              if (valid.length) suppliedRefs = mergeExposureRefs(suppliedRefs, valid);
            };
            if (cleaned.items?.length) {
              for (const item of cleaned.items) {
                if (!item.answer.trim() || item.answer.startsWith("[Assistant answer omitted")) continue;
                const itemRefs = mergeExposureRefs(
                  item.memoryRefs,
                  exposureRefsForRoot(exposure, item.root, "direct"),
                );
                const covered = new Set(itemRefs.map((ref) => ref.id));
                for (const id of item.memoryIds ?? []) {
                  if (id && !covered.has(id)) itemRefs.push({ id });
                }
                collect(itemRefs);
              }
            } else {
              for (const root of cleaned.roots) {
                collect(exposureRefsForRoot(exposure, root, "direct"));
              }
            }
            if (suppliedRefs.length) {
              await recordMemoryExposure(options?.harness?.(), api.conversationId, context, {
                root: site.root,
                directRefs: suppliedRefs,
              });
            }
          }
          const page = readText(cleaned.text, args, {
            title: `Part ${cleaned.id}: ${cleaned.topic}`,
            id: cleaned.id,
            topic: cleaned.topic,
            content_digest: contentDigest,
            complete: Boolean(cleaned.complete),
            origin: cleaned.origin ?? "restart",
            representation: cleaned.complete ? "complete_user_answer_text" : "legacy_bounded_user_answer_text",
            includes_tools: false,
            wrong: Boolean(cleaned.wrong),
            ...(cleaned.wrong ? { note: "Only the user's words are retained; rejected assistant answers are excluded." } : {}),
            ...(!cleaned.complete ? { limitation: "This legacy stored part is bounded; its omitted native-history text is not recovered by this reader." } : {}),
          });
          return {
            output: [{ type: "text", text: JSON.stringify(page) }],
            details: { id: cleaned.id, topic: cleaned.topic, ...(typeof page.offset === "number" ? { offset: page.offset } : {}) },
          };
        },
      }),
    ],
  });
}

/**
 * Normal compaction archiving (strictly separate from soft-restart discard rules!):
 * Every cut in the compacted stretch is clean (`wrong: false`, `origin: "compaction"`) and keeps BOTH user words and
 * final answers verbatim, without tool traffic, so clean earlier conclusions remain searchable and readable verbatim.
 */
export function archiveCompactedParts(
  previous: readonly Part[],
  requests: readonly Request[],
  cuts: readonly { start: number; end: number; topic: string }[],
  exposure?: MemoryExposure,
): { parts: Part[]; added: Part[] } {
  const nextId = (index: number) => `e${previous.length + index + 1}`;
  const added: Part[] = cuts.map((piece, index) => {
    const held = requests.slice(piece.start, piece.end + 1);
    const id = nextId(index);
    const items = partItemsOf(held, true, exposure);
    return {
      id,
      topic: piece.topic,
      roots: held.map((request) => request.root),
      text: renderPartText(items, true),
      preview: renderPartPreview(id, items, true),
      complete: true,
      origin: "compaction",
      items,
    };
  });
  return { parts: [...previous, ...added], added };
}

/** The parts an off-track soft restart writes: those of earlier restarts/compactions as they were, then this context's, the last gone wrong (user words only). */
export function partsAfter(
  previous: readonly Part[],
  requests: readonly Request[],
  cuts: readonly { start: number; end: number; topic: string }[],
  exposure?: MemoryExposure,
): Part[] {
  const next = (index: number) => `e${previous.length + index + 1}`;
  return [
    ...previous,
    ...cuts.map((piece, index) => {
      const held = requests.slice(piece.start, piece.end + 1);
      const wrong = index === cuts.length - 1;
      const id = next(index);
      const items = partItemsOf(held, !wrong, exposure);
      return {
        id,
        topic: piece.topic,
        roots: held.map((request) => request.root),
        text: renderPartText(items, !wrong),
        preview: renderPartPreview(id, items, !wrong),
        complete: true,
        origin: "restart" as const,
        ...(wrong ? { wrong: true } : {}),
        items,
      };
    }),
  ];
}
