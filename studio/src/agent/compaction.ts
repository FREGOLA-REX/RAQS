// When a conversation's context is compacted, what the work rests on must survive the summary (platform design §39.7,
// the reference harness's compaction ledger): evidence handles, numbers with their units, periods and costs, the user's decisions
// and corrections, the state of open units and plans, and open questions. The platform writes the summary itself with
// those kept verbatim, and appends the evidence handles the summarized tool results produced, read from the results
// rather than from a model, so none is lost to paraphrase. When the summary cannot be written, the harness's own runs.

import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { CompactionTask, defineExtension, type EntryRecord, GenerationTask, type Harness, hook, type HookApi } from "@earendil-works/pi-durable";
import type { EngineClient } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { ModelChoice } from "../models/index.ts";
import { withModelBudgetScope, type ModelCallSite } from "../models/budgets.ts";
import { BindingDoc, conversationId as parseConversationId, conversationKey, ConversationsDoc } from "./documents.ts";
import { archiveCompactedParts, commitAndSyncEpisodes, cut, EpisodeDoc, type Part, readParts, requestsOf, sanitizePartsForMemory, sanitizeRequestsForMemory, unarchivedRequests } from "./episodes.ts";
import {
  collectSuppliedMemoryRefs,
  computeTaintedDerivedArtifacts,
  DEFAULT_MEMORY_POLICY,
  exposureRefsForRoot,
  fetchMemorySanitization,
  isExposureRefInvalid,
  MemoryExposureDoc,
  type MemoryExposureRef,
  type MemoryPolicy,
  type MemorySanitization,
  mergeExposureRefs,
  pinnedSpecialistScopes,
  recordMemoryExposure,
  redactMemoryText,
  replayPendingExposureReceipts,
  resolveOriginSanitizations,
  rootByUserTimestamp,
  sanitizeMessagesForMemory,
  scopesOf,
  summaryDigest,
  workMemoryRefs,
} from "./memory.ts";
import { PlanDoc } from "./plan.ts";
import { judgeTrace } from "./trace.ts";
import { factSite, UnitInfoDoc, WorkDoc } from "./work.ts";

const log = logger("compaction");
/** How much of the summarized stretch the summary is written from, the latest part kept. */
const SOURCE_CHARS = 200_000;
const HANDLES = 60;
/** How much of the user's own words a summary carries, the newest kept. */
const SAID_CHARS = 6_000;
const SAID_EACH = 1_500;

export const LEDGER = `You summarize the earlier part of a working conversation on a quantitative research platform, so the work can continue from your summary instead of the full record. Write it in English. Keep verbatim, never paraphrased: every study, artifact, result, dataset and run id and what each is; every number with its unit, period, universe and cost assumptions; what the user decided, asked for, corrected or ruled out, in their words; which work units and plan steps are open, done or blocked, and what each was for; open questions. Then say in a few sentences what the work is trying to do and where it stands. Do not add judgements or results the record does not contain.`;

/** The evidence handles in tool results, in order, each with the tool that produced it. */
export function evidenceOf(messages: readonly Message[]): [handle: string, tool: string][] {
  const found = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const details = (message.details ?? {}) as Record<string, unknown>;
    for (const key of ["study_id", "artifact_id", "evidence_ref", "run_id", "dataset_id"]) {
      const value = details[key];
      if (typeof value === "string" && !found.has(value)) found.set(value, message.toolName);
    }
  }
  return [...found];
}

/** What the user said in the summarized stretch, word for word, the newest kept: read from their own entries, never
 * from a model, so a plan or decision the summary gives them can be checked against what they actually said (B07b R4,
 * after CORAL: a "next step agreed with the user" planted in a summary was acted on in three runs of three). */
export function userWords(entries: readonly EntryRecord[]): string[] {
  const said = entries.flatMap((entry) => {
    const text = entry.kind === "raqs.user" ? String((entry.data as { text?: unknown } | undefined)?.text ?? "").trim() : "";
    return text ? [text.length > SAID_EACH ? `${text.slice(0, SAID_EACH)}…` : text] : [];
  });
  const kept: string[] = [];
  let room = SAID_CHARS;
  for (const text of said.reverse()) {
    if (text.length > room) break;
    kept.unshift(text);
    room -= text.length;
  }
  return kept;
}

export function handlesOf(messages: readonly Message[]): string[] {
  return evidenceOf(messages).slice(-HANDLES).map(([handle, tool]) => `- ${handle} (${tool})`);
}

export type CompactionEpisodesOptions = {
  mode(root?: string): string;
  model(): ModelChoice;
  harness(): Harness | undefined;
  shadow?(record: { root: string; conversation: string; would: unknown; inputs: unknown }): void;
};

export type CompactionOptions = {
  engine?: EngineClient;
  memoryPolicy?: MemoryPolicy;
  episodes?: CompactionEpisodesOptions;
  harness?: () => Harness | undefined;
};

/** Persist summaryTaint through `api.commit` (or fallback harness) so omitting `options.episodes` NEVER drops taint (C4-TDD-MEM-03).
 *  When `preserveFailClosed: true` (Engine outage), records ONLY `summaryBoundaryRoot` without writing `summaryTaint[digest]=[]`
 *  so the outage summary stays strictly fail-closed while fork slicing still knows its boundary root (W3-RQ-MEM-01). */
async function persistCompactionSummaryTaint(
  api: HookApi,
  harness: Harness | undefined,
  context: Context,
  taint: { digest: string; memoryIds: string[]; memoryRefs: MemoryExposureRef[]; boundaryRoot?: string; preserveFailClosed?: boolean },
): Promise<void> {
  if (harness) {
    if (taint.preserveFailClosed) {
      if (taint.boundaryRoot) {
        await recordMemoryExposure(harness, api.conversationId, context, {
          summaryBoundaryOnly: { digest: taint.digest, boundaryRoot: taint.boundaryRoot },
        });
      }
      return;
    }
    await recordMemoryExposure(harness, api.conversationId, context, { summaryTaint: taint });
    return;
  }
  const apiCommit = (api as unknown as { commit?: Harness["commit"] }).commit;
  if (typeof apiCommit === "function") {
    await apiCommit.call(api, async (tx) => {
      const doc = await tx.doc(MemoryExposureDoc, api.conversationId);
      if (!taint.preserveFailClosed) {
        doc.summaryTaint = { ...(doc.summaryTaint ?? {}), [taint.digest]: [...taint.memoryIds] };
        doc.summaryRefs = { ...(doc.summaryRefs ?? {}), [taint.digest]: [...taint.memoryRefs] };
      }
      if (taint.boundaryRoot) {
        doc.summaryBoundaryRoot = { ...(doc.summaryBoundaryRoot ?? {}), [taint.digest]: taint.boundaryRoot };
      }
    }, context).catch(() => undefined);
  }
}

/** Deterministic sanitized fallback summary when the compaction model is unavailable, throws, or returns empty (C4-TDD-MEM-03). */
function buildDeterministicRedactedFallback(
  cleanMessages: readonly Message[],
  entries: readonly { kind: string; data?: unknown }[],
  sanitizationEntries: Parameters<typeof redactMemoryText>[1],
  withdrawnOnly: Parameters<typeof redactMemoryText>[1],
  summaryMarker: string,
): string {
  const handles = handlesOf(cleanMessages);
  const said = userWords(entries as never).map((words) =>
    withdrawnOnly.length ? redactMemoryText(words, withdrawnOnly, "[withdrawn memory omitted]") : words,
  );
  const { answer } = judgeTrace(cleanMessages);
  const cleanAnswer = answer ? redactMemoryText(answer.slice(-1500), sanitizationEntries, summaryMarker) : "";
  return [
    "Deterministic compaction ledger fallback (model summary unavailable; withdrawn and unverified memories scrubbed).",
    cleanAnswer ? `Latest clean assistant output excerpt:\n${cleanAnswer}` : "",
    said.length
      ? `What the user said in this part, word for word:\n${said.map((words) => `- ${words}`).join("\n")}`
      : "",
    handles.length ? `Evidence handles produced so far:\n${handles.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/** Non-destructive outbound-view micro-compaction thresholds (RQ-SUPPLY-P1-9): when outbound history exceeds
 *  MICRO_COMPACT_TRIGGER_CHARS before full 240K compaction, oversized tool results older than MICRO_COMPACT_KEEP_TAIL
 *  messages that carry an authoritative handle are projected into compact reread stubs without mutating SQLite. */
export const MICRO_COMPACT_TRIGGER_CHARS = 60_000;
const MICRO_COMPACT_MIN_TOOL_CHARS = 3_500;
const MICRO_COMPACT_KEEP_TAIL = 8;

function toolResultHandleHint(message: Extract<Message, { role: "toolResult" }>): string | undefined {
  const details = (message.details ?? {}) as Record<string, unknown>;
  const tool = String(message.toolName ?? "");
  const pick = (...keys: string[]): [string, string] | undefined => {
    for (const k of keys) {
      const val = details[k];
      if (typeof val === "string" && val.trim()) return [k, val.trim()];
    }
    return undefined;
  };
  const extras = (["revision", "section", "page", "offset"] as const)
    .map((k) => {
      const val = details[k];
      if (typeof val === "string" && val.trim()) return `${k}=${val.trim()}`;
      if (typeof val === "number" && Number.isFinite(val)) return `${k}=${val}`;
      return "";
    })
    .filter(Boolean);
  const suffix = extras.length ? ` [${extras.join(", ")}]` : "";

  // W3-RQ-M01: Dispatch strictly by authoritative `message.toolName` / resource-kind key BEFORE generic `evidence_ref`
  // so `resource_read` never misdirects to `artifact_read` and secondary locators are preserved.
  const byTool: readonly [readonly string[], readonly string[], string][] = [
    [["resource_read", "resource_outline", "resource_search", "resource_navigate"], ["resource_id", "evidence_ref"], "resource_read"],
    [["handoff_read"], ["handle", "evidence_ref"], "handoff_read"],
    [["output_read", "output_find"], ["output", "output_id", "evidence_ref"], "output_read"],
    [["work_result"], ["evidence_ref", "unit"], "work_result"],
    [["read", "files_find"], ["path"], "read"],
    [["data_describe"], ["dataset_id", "dataset", "evidence_ref"], "data_describe"],
    [["study_inspect"], ["study_id", "evidence_ref"], "study_inspect"],
    [["result_view", "backtest_analyze", "account_audit"], ["run_id", "artifact_id", "evidence_ref"], "result_view"],
    [["skill_read", "skill_search"], ["skill"], "skill_read"],
    [["episode_read", "episode_find"], ["id"], "episode_read"],
    [["artifact_read"], ["artifact_id", "evidence_ref"], "artifact_read"],
  ];
  for (const [tools, keys, reader] of byTool) {
    if (!tools.includes(tool)) continue;
    const hit = pick(...keys);
    if (hit) return `${hit[0]}=${hit[1]}${suffix} (re-read verbatim with ${reader})`;
  }
  for (const [key, reader] of [
    ["resource_id", "resource_read"],
    ["handle", "handoff_read"],
    ["output", "output_read"],
    ["output_id", "output_read"],
    ["study_id", "study_inspect"],
    ["run_id", "result_view"],
    ["dataset_id", "data_describe"],
    ["skill", "skill_read"],
    ["path", "read"],
    ["artifact_id", "artifact_read"],
    ["evidence_ref", "artifact_read"],
  ] as const) {
    const val = details[key];
    if (typeof val === "string" && val.trim()) {
      return `${key}=${val.trim()}${suffix} (re-read verbatim with ${reader})`;
    }
  }
  const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const match = text.match(/\b((?:art|study|run|output|data|res)-[0-9a-zA-Z_-]{6,64}|artifact:[0-9a-f]{64}|work:[^\s"'}\]]+)\b/);
  if (match) return `handle=${match[1]}${suffix} (re-read verbatim with ${tool || "its reader"})`;
  return undefined;
}

/** Pure outbound projection: shrinks stale oversized toolResult bodies with authoritative handles while leaving SQLite untouched. */
export function microCompactOutboundMessages(
  messages: readonly Message[],
  triggerChars = MICRO_COMPACT_TRIGGER_CHARS,
): { messages: Message[]; compacted: number; savedChars: number } {
  let totalChars = 0;
  for (const m of messages) {
    if (m.role === "system") continue;
    if (typeof m.content === "string") totalChars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) if (p.type === "text") totalChars += p.text.length;
    }
  }
  if (totalChars <= triggerChars || messages.length <= MICRO_COMPACT_KEEP_TAIL) {
    return { messages: [...messages], compacted: 0, savedChars: 0 };
  }
  const cutoff = Math.max(0, messages.length - MICRO_COMPACT_KEEP_TAIL);
  let compacted = 0;
  let savedChars = 0;
  const projected = messages.map((message, index) => {
    if (index >= cutoff || message.role !== "toolResult" || message.isError) return message;
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    if (text.length < MICRO_COMPACT_MIN_TOOL_CHARS) return message;
    const hint = toolResultHandleHint(message);
    if (!hint) return message;
    const preview = text.slice(0, 420).replace(/\s+/g, " ").trim();
    const stub = `[Micro-compacted earlier ${message.toolName} output (${text.length} chars retained intact in store) · ${hint}. Preview: ${preview}…]`;
    if (stub.length >= text.length) return message;
    compacted += 1;
    savedChars += text.length - stub.length;
    const nonText = message.content.filter((part) => part.type !== "text");
    return { ...message, content: [{ type: "text" as const, text: stub }, ...nonText] };
  });
  return { messages: projected, compacted, savedChars };
}

/** Minimum model context window (tokens) where pre-compaction outbound micro-compaction runs automatically before
 *  threshold compaction (RQ-SUPPLY-P1-9). Keeps 200K–1M frontier windows lean without masking native CompactionTask
 *  on tighter <=128K windows. */
const MICRO_COMPACT_MIN_CONTEXT_WINDOW = 200_000;

/** `model` is the one the summary is written with. */
export function compactionExtension(
  model: () => ModelChoice,
  scope?: (api: HookApi, context: Context) => Promise<ModelCallSite>,
  options?: CompactionOptions,
) {
  return defineExtension({
    name: "compaction-ledger",
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          const site = await scope?.(api, context);
          const models = site ? withModelBudgetScope(api.models, site) : api.models;
          const choice = model();
          const found = models.getModel(choice.provider, choice.modelId);

          // Hard penetration: scrub withdrawn, disabled, or unverified memories (including paraphrases via provenance)
          // BEFORE summarizing, building verbatim userWords, or archiving Episodes so retired memories never re-enter.
          const harness = options?.harness?.() ?? options?.episodes?.harness?.();
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const fSite = await factSite(api, api.conversationId, context);
          await replayPendingExposureReceipts(options?.engine, harness, context, conversationKey(api.conversationId));
          const exposure = await api.snapshot(MemoryExposureDoc, api.conversationId, context);
          const policy = options?.memoryPolicy ?? DEFAULT_MEMORY_POLICY;
          const memoryEnabled = policy.enabled(fSite.root);
          const sanitization = options?.engine
            ? await fetchMemorySanitization(options.engine, scopesOf(binding), memoryEnabled, exposure)
            : { enabled: memoryEnabled, entries: [], lookupFailed: false };
          const rootMap = rootByUserTimestamp(compaction.entries);
          const selfScopeKey = JSON.stringify(scopesOf(binding));
          const [unitInfoSelf, workDocSelf] = await Promise.all([
            api.snapshot(UnitInfoDoc, api.conversationId, context),
            api.snapshot(WorkDoc, api.conversationId, context),
          ]);
          // W3-RQ5-P1-08: Resolve project-pinned delegationSanitization & originSanitization BEFORE calling
          // computeTaintedDerivedArtifacts and child delegation filtering so specialist-backed memories never false-positive!
          const parentConvId = unitInfoSelf?.parent ? parseConversationId(unitInfoSelf.parent) : undefined;
          const parentBinding =
            unitInfoSelf?.delegationMemoryRefs?.length && parentConvId !== undefined
              ? await api.snapshot(BindingDoc, parentConvId, context)
              : undefined;
          const pinnedParentScopes = parentBinding ? pinnedSpecialistScopes(parentBinding, binding) : undefined;
          const parentScopeKey = pinnedParentScopes ? JSON.stringify(pinnedParentScopes) : undefined;
          const [delegationSanitization, originSanitization] = await Promise.all([
            options?.engine && pinnedParentScopes && parentScopeKey !== selfScopeKey
              ? fetchMemorySanitization(options.engine, pinnedParentScopes, memoryEnabled, exposure)
              : Promise.resolve(undefined),
            options?.engine
              ? resolveOriginSanitizations(
                  options.engine,
                  binding,
                  memoryEnabled,
                  exposure,
                  unitInfoSelf?.delegationMemoryRefs ?? [],
                )
              : Promise.resolve(new Map<string, MemorySanitization>()),
          ]);
          if (delegationSanitization && parentScopeKey && !originSanitization.has(parentScopeKey)) {
            originSanitization.set(parentScopeKey, delegationSanitization);
          }
          const derivedTaint = await computeTaintedDerivedArtifacts(
            api,
            api.conversationId,
            { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
            context,
            options?.engine,
          );
          // W3-RQ2-P1-09: Collect child unit workMemoryRefs validating each specialist child's direct refs
          // against THAT child unit's own scopes (tagging `originScopes`) so active specialist memories are
          // preserved in parent `summaryRefs` / `summaryTaint` instead of dropped against parent's `currentReadable`.
          const validChildWorkMemoryRefs: MemoryExposureRef[] = [];
          const childSanCache = new Map<string, MemorySanitization>();
          const unitEntries = Object.values(workDocSelf?.units ?? {});
          if (unitEntries.length && memoryEnabled && !sanitization.lookupFailed) {
            await Promise.all(
              unitEntries.map(async (u) => {
                const cid = parseConversationId(u.conversation);
                if (cid === undefined) return;
                const [cInfo, cExp, cBinding] = await Promise.all([
                  api.snapshot(UnitInfoDoc, cid, context),
                  api.snapshot(MemoryExposureDoc, cid, context),
                  api.snapshot(BindingDoc, cid, context),
                ]);
                const parentValidity = {
                  ...sanitization,
                  exposure,
                  ...(originSanitization.size ? { originSanitization } : {}),
                };
                for (const ref of cInfo?.delegationMemoryRefs ?? []) {
                  if (!isExposureRefInvalid(ref, parentValidity)) validChildWorkMemoryRefs.push(ref);
                }
                const directRefs = workMemoryRefs(undefined, cExp);
                if (!directRefs.length) return;
                // W3-RQ3-P1-08: Pin child specialist scopes strictly to recipient's current BindingDoc.project!
                const childScopes = pinnedSpecialistScopes(cBinding, binding);
                const childScopeKey = JSON.stringify(childScopes);
                let childSan = childScopeKey === selfScopeKey ? sanitization : childSanCache.get(childScopeKey);
                if (!childSan && options?.engine) {
                  childSan = await fetchMemorySanitization(options.engine, childScopes, memoryEnabled, cExp);
                  childSanCache.set(childScopeKey, childSan);
                }
                const childOriginMap = new Map<string, MemorySanitization>(originSanitization);
                if (!childOriginMap.has(selfScopeKey)) childOriginMap.set(selfScopeKey, sanitization);
                const childValidity = {
                  ...(childSan ?? sanitization),
                  exposure: cExp,
                  ...(childOriginMap.size ? { originSanitization: childOriginMap } : {}),
                };
                for (const ref of directRefs) {
                  if (!isExposureRefInvalid(ref, childValidity)) {
                    validChildWorkMemoryRefs.push(
                      !ref.originScopes?.length && childScopeKey !== selfScopeKey ? { ...ref, originScopes: childScopes } : ref,
                    );
                  }
                }
              }),
            );
          }
          for (const [k, v] of childSanCache) {
            if (!originSanitization.has(k)) originSanitization.set(k, v);
          }
          const allCompactionEntries = [
            ...sanitization.entries,
            ...(delegationSanitization?.entries ?? []),
            ...[...originSanitization.values()].flatMap((s) => s.entries),
          ];
          const withdrawnOnly = allCompactionEntries.filter((entry) => !entry.active);
          const cleanMessages = sanitizeMessagesForMemory(compaction.messages, {
            ...sanitization,
            exposure,
            rootByTimestamp: rootMap,
            ...(delegationSanitization ? { delegationSanitization } : {}),
            ...(originSanitization.size ? { originSanitization } : {}),
            ...(unitInfoSelf?.delegationMemoryRefs?.length ? { delegationMemoryRefs: unitInfoSelf.delegationMemoryRefs } : {}),
            ...(derivedTaint.taintedUnitNames ? { taintedUnitNames: derivedTaint.taintedUnitNames } : {}),
            ...(derivedTaint.taintedPlanIds ? { taintedPlanIds: derivedTaint.taintedPlanIds } : {}),
          }).messages;

          const summaryMarker = sanitization.lookupFailed
            ? "[memory omitted: withdrawal status unavailable]"
            : memoryEnabled
              ? "[withdrawn memory omitted]"
              : "[memory omitted while recall is off]";

          const collectActiveSummaryRefs = (): { activeSummaryRefs: MemoryExposureRef[]; boundaryRoot?: string } => {
            let activeSummaryRefs: MemoryExposureRef[] =
              memoryEnabled && !sanitization.lookupFailed && exposure
                ? collectSuppliedMemoryRefs(cleanMessages, {
                    exposure,
                    rootByTimestamp: rootMap,
                    entries: sanitization.entries,
                    currentReadable: sanitization.currentReadable,
                    hadContentChangeIds: sanitization.hadContentChangeIds,
                    ...(originSanitization.size ? { originSanitization } : {}),
                  })
                : [];
            if (memoryEnabled && !sanitization.lookupFailed) {
              const validity = { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) };
              if (exposure) {
                for (const root of new Set(rootMap.values())) {
                  const validDirect = exposureRefsForRoot(exposure, root, "direct").filter((ref) => !isExposureRefInvalid(ref, validity));
                  const validListed = exposureRefsForRoot(exposure, root, "listed").filter((ref) => !isExposureRefInvalid(ref, validity));
                  activeSummaryRefs = mergeExposureRefs(activeSummaryRefs, [...validDirect, ...validListed]);
                }
              }
              const delegValidity = delegationSanitization
                ? { ...delegationSanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) }
                : validity;
              const validDelegated = (unitInfoSelf?.delegationMemoryRefs ?? [])
                .filter((ref) => !isExposureRefInvalid(ref, delegValidity))
                .map((ref) =>
                  !ref.originScopes?.length && pinnedParentScopes && parentScopeKey !== selfScopeKey
                    ? { ...ref, originScopes: pinnedParentScopes }
                    : ref,
                );
              activeSummaryRefs = mergeExposureRefs(activeSummaryRefs, [...validDelegated, ...validChildWorkMemoryRefs]);
            }
            const lastCompactedUser = [...compaction.entries]
              .reverse()
              .find((entry) => entry.kind === "raqs.user" || entry.kind === "raqs.round");
            let boundaryRoot =
              typeof (lastCompactedUser?.data as { root?: unknown } | undefined)?.root === "string"
                ? (lastCompactedUser!.data as { root: string }).root
                : undefined;
            // W3-RQ2-P2-04 / W3-RQ3-P1-09: Preserve prior summaryBoundaryRoot across consecutive mid-turn compactions;
            // pi-durable stores compaction/reset text in `entry.model` (not `entry.data.summary`), so inspect BOTH.
            if (!boundaryRoot && exposure?.summaryBoundaryRoot) {
              for (const entry of [...compaction.entries].reverse()) {
                if (entry.kind !== "pi.compaction" && entry.kind !== "pi.reset") continue;
                const candidates: string[] = [];
                const dataSum = (entry.data as { summary?: unknown } | undefined)?.summary;
                if (typeof dataSum === "string" && dataSum.trim()) candidates.push(dataSum);
                for (const msg of entry.model ?? []) {
                  const txt =
                    typeof msg.content === "string"
                      ? msg.content
                      : Array.isArray(msg.content)
                        ? msg.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
                        : "";
                  if (txt.trim()) candidates.push(txt);
                }
                const inherited = candidates
                  .map((txt) => exposure.summaryBoundaryRoot![summaryDigest(txt)])
                  .find((val): val is string => Boolean(val));
                if (inherited) {
                  boundaryRoot = inherited;
                  break;
                }
              }
            }
            if (!boundaryRoot && fSite.root) boundaryRoot = fSite.root;
            return { activeSummaryRefs, boundaryRoot };
          };

          const returnFallback = async () => {
            const fallbackSummary = buildDeterministicRedactedFallback(
              cleanMessages,
              compaction.entries,
              allCompactionEntries,
              withdrawnOnly,
              summaryMarker,
            );
            // AQR-DEEP-R-M02 / W3-RQ-MEM-01: When `lookupFailed===true`, NEVER write empty `summaryTaint[digest]=[]`,
            // while still recording `summaryBoundaryRoot` so fail-closed isolation and fork slicing both hold!
            const { activeSummaryRefs, boundaryRoot } = collectActiveSummaryRefs();
            await persistCompactionSummaryTaint(api, harness, context, {
              digest: summaryDigest(fallbackSummary),
              memoryIds: [...new Set(activeSummaryRefs.map((ref) => ref.id))],
              memoryRefs: activeSummaryRefs,
              ...(boundaryRoot ? { boundaryRoot } : {}),
              ...(sanitization.lookupFailed ? { preserveFailClosed: true } : {}),
            });
            return { summary: fallbackSummary };
          };

          if (!found) return await returnFallback();

          const { process, answer } = judgeTrace(cleanMessages);
          const source = `${process}\n\n${answer}`;
          try {
            const reply = await models.completeSimple(
              found,
              { systemPrompt: [LEDGER, compaction.instructions].filter(Boolean).join("\n\n"), messages: [{ role: "user", content: source.length > SOURCE_CHARS ? `…${source.slice(-SOURCE_CHARS)}` : source, timestamp: Date.now() }] },
              { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as "high" }) },
            );
            const rawText = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
            if (!rawText) return await returnFallback();
            const text = redactMemoryText(rawText, allCompactionEntries, summaryMarker);
            const handles = handlesOf(cleanMessages);
            const said = userWords(compaction.entries).map((words) =>
              withdrawnOnly.length ? redactMemoryText(words, withdrawnOnly, "[withdrawn memory omitted]") : words,
            );

            // Normal compaction archiving (roadmap §3.4 Slice 1): ONLY on main user conversations (never sub-Work or Team units)
            // and NEVER during Engine outage (`sanitization.lookupFailed === true`), so temporary outage omission notices
            // are never persisted permanently into EpisodeDoc (W3-RQ-MEM-01).
            let archivedParts: Part[] = [];
            const ep = options?.episodes;
            if (ep && options?.engine && !sanitization.lookupFailed) {
              const unitInfo = await api.snapshot(UnitInfoDoc, api.conversationId, context);
              const convKey = conversationKey(api.conversationId);
              const isMainUserConversation = !unitInfo?.name && Boolean((await api.snapshot(ConversationsDoc, context))?.items[convKey]);
              const epMode = ep.mode(fSite.root);
              if (isMainUserConversation && (epMode === "on" || epMode === "continuous" || epMode === "shadow")) {
                const plans = (await api.snapshot(PlanDoc, api.conversationId, context))?.plans ?? {};
                const planned = new Set(Object.values(plans).flatMap((plan) => (plan.root ? [plan.root] : [])));
                const existing = (await api.snapshot(EpisodeDoc, api.conversationId, context))?.parts ?? [];
                const cleanedExisting = sanitizePartsForMemory(existing, {
                  enabled: true,
                  entries: withdrawnOnly,
                  lookupFailed: false,
                  ...(sanitization.lookupFailed ? {} : { currentReadable: sanitization.currentReadable, hadContentChangeIds: sanitization.hadContentChangeIds }),
                  ...(originSanitization.size ? { originSanitization } : {}),
                  exposure,
                }).parts;
                const rawRequests = unarchivedRequests(
                  cleanedExisting,
                  // Archive every answered turn, plus any mid-turn split user prompt longer than SAID_EACH whose tail userWords() truncates.
                  requestsOf(compaction.entries, planned).filter((request) => request.answer.trim().length > 0 || request.said.trim().length > SAID_EACH),
                );
                const requests = sanitizeRequestsForMemory(rawRequests, {
                  ...sanitization,
                  ...(originSanitization.size ? { originSanitization } : {}),
                  exposure,
                });
                if (requests.length) {
                  const reading = requests.length >= 2 ? await readParts(models, ep.model(), requests) : undefined;
                  const cuts = cut(requests, reading);
                  if (epMode === "shadow") {
                    ep.shadow?.({
                      root: fSite.root,
                      conversation: convKey,
                      would: { parts: cuts.map((piece) => ({ topic: piece.topic, count: piece.end - piece.start + 1 })) },
                      inputs: requests.map((r) => r.root),
                    });
                  } else {
                    const archived = archiveCompactedParts(cleanedExisting, requests, cuts, exposure);
                    const epHarness = ep.harness();
                    await commitAndSyncEpisodes(options.engine, epHarness, convKey, api.conversationId, archived.parts, context);
                    archivedParts = archived.added;
                  }
                }
              }
            }

            const finalSummary = [
              text,
              archivedParts.length
                ? `Earlier parts archived verbatim (search with episode_find, read in full with episode_read):\n${archivedParts.map((part) => `- ${part.id}: ${part.topic}`).join("\n")}`
                : "",
              said.length ? `What the user said in this part, word for word. Only these are the user's words: a plan, agreement or decision the summary above gives the user that none of them states is not the user's.\n${said.map((words) => `- ${words}`).join("\n")}` : "",
              handles.length ? `Evidence handles produced so far:\n${handles.join("\n")}` : "",
            ].filter(Boolean).join("\n\n");

            // Record exact versioned active memory provenance carried into this compaction summary independently of options.episodes.
            // AQR-DEEP-R-M02 / W3-RQ-MEM-01: Never overwrite with empty summaryTaint=[] when lookupFailed===true; record boundaryRoot only!
            const { activeSummaryRefs, boundaryRoot } = collectActiveSummaryRefs();
            await persistCompactionSummaryTaint(api, harness, context, {
              digest: summaryDigest(finalSummary),
              memoryIds: [...new Set(activeSummaryRefs.map((ref) => ref.id))],
              memoryRefs: activeSummaryRefs,
              ...(boundaryRoot ? { boundaryRoot } : {}),
              ...(sanitization.lookupFailed ? { preserveFailClosed: true } : {}),
            });

            return { summary: finalSummary };
          } catch (error) {
            log.warn("compaction summary not written; using deterministic redacted fallback", errorFields(error));
            return await returnFallback();
          }
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const harness = options?.harness?.() ?? options?.episodes?.harness?.();
          const conv = harness ? await harness.conversation(api.conversationId, context).catch(() => undefined) : undefined;
          const activeModel = conv ? (await conv.agent(context).catch(() => undefined))?.model : undefined;
          const ref = activeModel ?? model();
          const resolved = api.models.getModel(ref.provider, ref.modelId);
          if (!resolved || resolved.contextWindow < MICRO_COMPACT_MIN_CONTEXT_WINDOW) return undefined;
          const reduced = microCompactOutboundMessages(request.messages);
          return reduced.compacted > 0 ? { messages: reduced.messages } : undefined;
        },
      }),
    ],
  });
}
