import type { ConversationId } from "@earendil-works/pi-durable";
// The local HTTP gateway: the web client's only door to conversations, work units, capabilities and settings.
//
// It listens on loopback only, checks the Host header against rebinding, and requires a per-process token on
// every state-changing request; the token is readable only by same-origin pages.

import { ModelBudgetError, ModelScopeError } from "../models/budgets.ts";
import { invocationChoices } from "../agent/invocations.ts";
import { answerAside, currentFollowups, followupsComing, suggestFollowups } from "../agent/aside.ts";
import { createHash, randomBytes } from "node:crypto";
import { type ScheduleInput, toTiming, view as scheduleView } from "../schedules/schedules.ts";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type AgentEventStream, type Cursor, type EntryId, LiveDoc, type TaskId, watchEvents } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId, conversationKey, ConversationsDoc, TurnDoc } from "../agent/documents.ts";
import { readersOf } from "../agent/maintainer.ts";
import { type ConversationSanitization, fetchMemorySanitization, hasInvalidatedExposure, isExposureRefInvalid, isRootMemoryTainted, loadConversationSanitization, MemoryExposureDoc, type MemoryExposureRef, type MemoryRecallStrategy, pinnedSpecialistScopes, pinScopesToProject, recordMemoryExposure, redactMemoryText, replayPendingExposureReceipts, resolveOriginSanitizations, sanitizePlanView, scopesOf, scrubTextWithConversationSanitization, type WithdrawnLookupCache, workMemoryRefs } from "../agent/memory.ts";
import { verifyBackfillProposalSource } from "../agent/memory-backfill.ts";
import { buildAuditProjection } from "../agent/audit-export.ts";
import { buildHandoffBrief, codePointLength, sha256Text, spillOversizedHandoff } from "../agent/handoff.ts";
import { currentAcceptance, everyPlan, isOpenConversationQuestion, type MandatoryReviewActor, MandatoryReviewConflictError, openPlans, type Plan, PlanDoc, planReviewBlocker, planRevisions, ReviewGateError, revealBlindDrafts, sealBlindDraft, submitStepReviewAttestation, taskStatus, visibleBlindDrafts } from "../agent/plan.ts";
import { ensureQuantICCommittee, evaluateCohortGate, QUANT_IC_AGENTS, QuantICPolicyError, recordCohortGateDecision, requireCohortGateForOOS } from "../agents/quant-ic.ts";
import { MAX_NESTING, ranMs, readWorkResultPublication, type StartRequest, type UnitRecord, UnitInfoDoc, WorkDoc } from "../agent/work.ts";
import { readText } from "../agent/budget.ts";
import { storedText } from "../agent/work-files.ts";
import { isFileVersionPath, isWorkFilePath } from "../shared/file-version.ts";
import { isEngineOwnedHandle } from "../shared/references.ts";
import { parseWorkFileRef, parseWorkResultRef, workFileRef } from "../shared/work-result.ts";
import { ConversationBusy, ConversationNotFound, type ConversationSummary, SignInRequired } from "../conversations.ts";
import { projectFolder } from "../agent/project.ts";
import { evidenceLabel, shownVersions } from "../agent/outputs.ts";
import { needsYouOf, type NeedsYouScope } from "../shared/needs-you.ts";
import type { TaskReference, TaskStatus } from "../shared/task.ts";
import { findingOf, overviewOf } from "../shared/project-overview.ts";
import { EngineError, type EvidenceLabel, type FileHolder, type JsonObject, type OutputView, PLACED_KINDS, type PlacedKind, type ProjectSpec, type ProjectView } from "../engine/client.ts";
import { RevisionConflict } from "../runtime/store.ts";
import { planState } from "../shared/work-view.ts";
import { adoptionTimestampMs, LEARNED_KINDS, learnedParts, organizationChanges } from "../shared/learning.ts";
import { mountedOn, ROOT } from "../agents/organization.ts";
import { caseInForce, concerns, CuratorDoc, didNotHold, proposedByLearning, recurrences, rulerFor, studiedMechanism } from "../learning/curator.ts";
import { DATA_TOOLS, dataSecrets } from "../connectors/data-keys.ts";
import { projectTree, TREE_PAGE, treeMembers } from "../shared/project-tree.ts";
import { DECISION_MODES, type DecisionMode, decisionMode } from "../shared/decisions.ts";
import { errorFields, logger } from "../log.ts";
import { PROVIDERS, type ThinkingLevel } from "../models/index.ts";
import { codexDiagnostics } from "../models/codex.ts";
import { RequestError } from "../shared/errors.ts";
import { PAGES, type PageTarget } from "../shared/pages.ts";
import { type Studio, wholeRecord } from "../studio.ts";
import { MAX_AUDIO_BYTES, TRANSCRIPTION_LANGUAGES, type TranscriptionLanguage } from "../transcription.ts";
import { DistillDoc } from "../agents/distill.ts";
import { blank, ForgeDoc, PLUGIN_TITLE } from "../agents/forge.ts";
import { card } from "../agents/roster.ts";
import { TeamDoc } from "../team/team.ts";
import { judgeTrace } from "../agent/trace.ts";
import { MODEL_ROLES, type ModelRole } from "../settings.ts";
import { FileHistoryDoc, WorkspaceFiles } from "../workspace/files.ts";
import { formatOf } from "../shared/formats.ts";
import { bodyOf } from "../shared/file-version.ts";
import { FileError } from "@earendil-works/pi-durable/env";

const log = logger("gateway");
const JSON_LIMIT = 1_000_000;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

/**
 * Engine-level strict local-only Content-Security-Policy for RAQS Studio HTML responses (C4BV6-01 / UX-RA-C4B-07):
 * guarantees at the Chromium browser level that zero non-loopback network requests can ever leave Studio.
 */
export const STUDIO_HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const STUDIO_HTML_SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": STUDIO_HTML_CSP,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

class HttpError extends RequestError {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Request = { method: string; path: string; query: URLSearchParams; raw: IncomingMessage };
type Handler = (request: Request, params: Record<string, string>, response: ServerResponse) => Promise<unknown>;
type Route = { method: string; pattern: RegExp; keys: string[]; handler: Handler };

export type GatewayOptions = { port: number; webRoot?: string };
export type Gateway = { port: number; token: string; close(): Promise<void> };

export async function startGateway(studio: Studio, options: GatewayOptions): Promise<Gateway> {
  const token = randomBytes(24).toString("hex");
  const routes: Route[] = [];
  const streams = new Set<AgentEventStream>();
  const on = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:([a-z]+)/g, (_, key: string) => (keys.push(key), "([^/]+)"))}$`);
    routes.push({ method, pattern, keys, handler });
  };

  on("GET", "/api/session", async () => ({
    token,
    model: studio.settings.model,
    pages: PAGES,
    providers: await providers(studio),
    speech: { available: studio.speech.available },
    transcription: { available: studio.transcriber.available },
  }));

  // Voice input (§240): one WAV recording in, its text out. The composer sends the text like typed words.
  on("POST", "/api/transcription", async (request, _params, response) => {
    const language = request.query.get("language") ?? "";
    if (!(TRANSCRIPTION_LANGUAGES as readonly string[]).includes(language)) throw new HttpError(400, "transcription", "Choose English or Chinese for voice input");
    const audio = await readBytes(request.raw, MAX_AUDIO_BYTES);
    const abort = new AbortController();
    const closed = () => { if (!response.writableEnded) abort.abort(); };
    response.once("close", closed);
    try { return { text: await studio.transcriber.transcribe(audio, language as TranscriptionLanguage, abort.signal) }; }
    finally { response.off("close", closed); }
  });

  on("POST", "/api/speech", async (request, _params, response) => {
    const body = await readJson(request.raw);
    if (typeof body.text !== "string" || !["en", "zh"].includes(String(body.language))) throw new HttpError(400, "speech", "Choose readable text and its language");
    const abort = new AbortController();
    const closed = () => { if (!response.writableEnded) abort.abort(); };
    response.once("close", closed);
    try { return await studio.speech.render(body.text, body.language as "en" | "zh", abort.signal); }
    finally { response.off("close", closed); }
  });
  on("GET", "/api/speech/:id", async (request, { id }, response) => {
    const file = studio.speech.file(id!);
    const info = await stat(file).catch(() => undefined);
    if (!info) throw new HttpError(404, "speech", "This audio expired; read it aloud again");
    const range = request.raw.headers.range?.match(/^bytes=(\d+)-(\d*)$/u);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start > end || start >= info.size) { response.writeHead(416, { "content-range": `bytes */${info.size}` }); response.end(); return; }
    response.writeHead(range ? 206 : 200, { "content-type": "audio/wav", "content-length": end - start + 1, "accept-ranges": "bytes", "cache-control": "private, max-age=600", ...(range ? { "content-range": `bytes ${start}-${end}/${info.size}` } : {}) });
    createReadStream(file, { start, end }).on("error", () => response.destroy()).pipe(response);
  });

  on("GET", "/api/conversations", async (request) => ({ conversations: await withFolders(await studio.conversations.list(BG, request.query.get("archived") === "1")) }));
  on("POST", "/api/conversations", async (request) => {
    const body = await readJson(request.raw);
    // A conversation the user starts is named from its first message once it is sent.
    return await studio.conversations.create(typeof body.title === "string" ? body.title : undefined, {
      ...(typeof body.agent === "string" ? { agent: body.agent } : {}),
      ...(typeof body.project === "string" ? { project: body.project } : {}),
      autoTitle: true,
    });
  });
  on("PATCH", "/api/conversations/:id", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.project === "string" || body.project === null) await studio.conversations.move(id!, body.project as string | null);
    return await studio.conversations.update(id!, {
      ...(typeof body.title === "string" && body.title.trim() ? { title: body.title.trim() } : {}),
      ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
      ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      ...(typeof body.unread === "boolean" ? { unread: body.unread } : {}),
      ...decisionChange(body),
    });
  });
  on("DELETE", "/api/conversations/:id", async (_request, { id }) => await studio.conversations.remove(id!));
  // The user's own conversations by what was said in them (platform design §171); no agent tool reaches this search.
  on("GET", "/api/conversations/search", async (request) => {
    const query = (request.query.get("q") ?? "").trim();
    if (!query) throw new HttpError(400, "q", "Say what to look for");
    const archived = request.query.get("archived");
    const raw = await studio.conversations.searchTurns(query.slice(0, 500), { ...(request.query.get("project") ? { project: request.query.get("project")! } : {}), ...(archived === "1" ? { archived: true } : archived === "0" ? { archived: false } : {}) });
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const sanByConv = new Map<string, Promise<ConversationSanitization>>();
    const getSan = (convStr: string) => {
      let pending = sanByConv.get(convStr);
      if (!pending) {
        const cid = conversationId(convStr);
        pending = cid !== undefined ? loadFailClosedSanitization(cid, undefined, withdrawnCache) : Promise.resolve(undefined as unknown as ConversationSanitization);
        sanByConv.set(convStr, pending);
      }
      return pending;
    };
    const entryRootCache = new Map<string, Promise<{ map: Map<number, string>; failed: boolean }>>();
    const getEntryRoots = (convStr: string): Promise<{ map: Map<number, string>; failed: boolean }> => {
      let pending = entryRootCache.get(convStr);
      if (!pending) {
        pending = (async () => {
          const map = new Map<number, string>();
          try {
            const cid = conversationId(convStr);
            if (cid === undefined) return { map, failed: true };
            // W3-RQ6-P1-06: Scan full durable record (`wholeRecord`) so pre-compaction turns retain exact root attribution.
            const history = await wholeRecord(studio.harness, cid, BG);
            let currentRoot: string | undefined;
            for (const item of history) {
              const r = (item.data as { root?: unknown } | undefined)?.root;
              if (typeof r === "string" && r) currentRoot = r;
              if (currentRoot) map.set(Number(item.id), currentRoot);
            }
            return { map, failed: false };
          } catch {
            return { map, failed: true };
          }
        })();
        entryRootCache.set(convStr, pending);
      }
      return pending;
    };
    const filteredTurns = (
      await Promise.all(
        raw.turns.map(async (turn) => {
          const san = await getSan(turn.conversation);
          if (!san) return turn;
          const { scrub, targets, marker } = outputSanitizerFor(san);
          const validity = {
            ...san.sanitization,
            exposure: san.exposure,
            ...(san.originSanitization?.size ? { originSanitization: san.originSanitization } : {}),
          };
          const turnRec = turn as unknown as Record<string, unknown>;
          const matchedObj =
            turnRec.matched && typeof turnRec.matched === "object" && !Array.isArray(turnRec.matched)
              ? (turnRec.matched as Record<string, unknown>)
              : undefined;
          let turnRoot = typeof turnRec.root === "string" ? turnRec.root : undefined;
          let rootLookupFailed = false;
          if (!turnRoot) {
            const { map: roots, failed } = await getEntryRoots(turn.conversation);
            rootLookupFailed = failed;
            const entryNum = typeof turnRec.entry === "number" ? turnRec.entry : Number(turnRec.entry);
            const ansNum = typeof turnRec.answer_entry === "number" ? turnRec.answer_entry : Number(turnRec.answer_entry);
            turnRoot =
              (Number.isFinite(ansNum) ? roots.get(ansNum) : undefined) ??
              (Number.isFinite(entryNum) ? roots.get(entryNum) : undefined);
          }
          const rawText = [
            typeof turnRec.title === "string" ? turnRec.title : "",
            typeof turnRec.snippet === "string" ? turnRec.snippet : "",
            typeof turnRec.said === "string" ? turnRec.said : "",
            typeof turnRec.answer === "string" ? turnRec.answer : "",
            typeof matchedObj?.text === "string" ? matchedObj.text : "",
          ]
            .filter(Boolean)
            .join("\n");
          const tainted =
            san.sanitization.lookupFailed ||
            Boolean(turnRoot && isRootMemoryTainted(turnRoot, rawText, validity)) ||
            ((rootLookupFailed || !turnRoot) && hasInvalidatedExposure(san));
          if (tainted) return null;
          if (targets.length && rawText && redactMemoryText(rawText, targets, marker) !== rawText) {
            return null;
          }
          return {
            ...turn,
            ...(typeof turnRec.title === "string" ? { title: scrub(turnRec.title) } : {}),
            ...(typeof turnRec.snippet === "string" ? { snippet: scrub(turnRec.snippet) } : {}),
            ...(typeof turnRec.said === "string" ? { said: scrub(turnRec.said) } : {}),
            ...(matchedObj
              ? {
                  matched: {
                    ...matchedObj,
                    ...(typeof matchedObj.text === "string" ? { text: scrub(matchedObj.text) } : {}),
                  },
                }
              : {}),
          };
        }),
      )
    ).filter((t): t is NonNullable<typeof t> => t !== null);
    return { ...raw, turns: filteredTurns };
  });
  // The Market view's reads (§186), read only: a dataset, symbol, run or holding that is not there is 404.
  const MARKET_MISSING = new Set(["market_symbol", "market_run", "market_not_held", "dataset_id", "dataset_missing", "unknown_artifact", "sealed_evidence"]);
  const marketRead = async (read: () => Promise<JsonObject>) => {
    try {
      return await read();
    } catch (error) {
      if (error instanceof EngineError && MARKET_MISSING.has(error.code)) throw new HttpError(404, error.code, error.detail);
      throw error;
    }
  };
  on("GET", "/api/market/:dataset/:symbol", async (request, { dataset, symbol }) => marketRead(() => studio.engine.marketBars(dataset!, symbol!, { start: request.query.get("start") ?? undefined, end: request.query.get("end") ?? undefined })));
  on("GET", "/api/runs/:run/holdings", async (_request, { run }) => marketRead(() => studio.engine.runHoldings(run!)));
  on("GET", "/api/runs/:run/holdings/:symbol", async (_request, { run, symbol }) => marketRead(() => studio.engine.runHolding(run!, symbol!)));
  on("GET", "/api/runs/:run/rebalances", async (_request, { run }) => marketRead(() => studio.engine.runRebalances(run!)));
  on("GET", "/api/runs/:run/exposure", async (_request, { run }) => marketRead(() => studio.engine.runExposure(run!)));
  // Downloads under way, from a page, an agent or a schedule, for pages to show while they run (§229).
  on("GET", "/api/data/operations", async () => await studio.engine.dataOperations());
  on("GET", "/api/web/status", async () => await studio.engine.webStatus());
  // Where the data comes from (§188): the engine's data connectors and snapshot families, each family with the refresh
  // schedule made on one of its snapshots, if the user turned keeping it up to date on. Nothing new is stored.
  on("GET", "/api/data/sources", async () => {
    const [{ sources }, schedules, packages] = await Promise.all([studio.engine.dataSources(), studio.extensions.schedules.list(studio.harness), studio.engine.packages("GET", "plugins")]);
    const refreshes = schedules.filter((schedule) => schedule.kind === "refresh" && schedule.dataset);
    const installed = new Set((((packages as { plugins?: { id: string }[] }).plugins) ?? []).map((plugin) => plugin.id));
    const keys = dataSecrets(studio.pluginSettings);
    return {
      sources: sources.map((source) => ({
        ...source,
        // A keyed source (§190): its plugin installed and its key set, which only Studio knows. No agent using it stays off.
        ...(source.plugin && source.status !== "off" ? { status: !installed.has(source.plugin) ? "needs_plugin" : keys[source.id] ? "available" : "needs_key" } : {}),
        families: source.families.map(({ ids, ...family }) => {
          const schedule = refreshes.find((item) => ids.includes(item.dataset!));
          const last = schedule?.runs.filter((run) => run.outcome !== "running").at(-1);
          return {
            ...family,
            schedule: schedule
              ? {
                  id: schedule.id, on: schedule.state === "active", timing: schedule.timing,
                  next_at: schedule.next === undefined ? null : new Date(schedule.next).toISOString(),
                  last: last ? { at: new Date(last.ended ?? last.due).toISOString(), outcome: last.outcome, ...(last.refreshed?.end ? { new_end: last.refreshed.end } : {}), ...(last.refreshed?.revisions !== undefined ? { revisions: last.refreshed.revisions } : {}), ...(last.note ? { note: last.note } : {}) } : null,
                }
              : null,
          };
        }),
      })),
    };
  });
  // Scheduled work (§73): the user's schedules, made here or by the assistant, paused, resumed, run now or deleted here.
  on("GET", "/api/schedules", async () => {
    const listed = (await studio.extensions.schedules.list(studio.harness)).map(scheduleView);
    const failed_count = listed.filter((item) => {
      const last = item.runs.filter((run) => run.outcome !== "running" && run.outcome !== "skipped").at(-1);
      return Boolean(last && ["failed", "stopped_wall", "stopped_tokens"].includes(last.outcome));
    }).length;
    return { schedules: listed, failed_count };
  });
  on("POST", "/api/schedules", async (request) => scheduleView(await studio.extensions.schedules.set(studio.harness, { ...scheduleInput(await readJson(request.raw)), by: "user" })));
  on("PATCH", "/api/schedules/:id", async (request, { id }) => scheduleView(await studio.extensions.schedules.set(studio.harness, { ...scheduleInput(await readJson(request.raw)), id: id!, by: "user" })));
  on("POST", "/api/schedules/:id/:action", async (_request, { id, action }) => {
    if (action !== "pause" && action !== "resume" && action !== "run") throw new HttpError(404, "action", "pause, resume or run");
    return scheduleView(await studio.extensions.schedules.control(studio.harness, id!, action === "run" ? "run_now" : action));
  });
  on("DELETE", "/api/schedules/:id", async (_request, { id }) => await studio.extensions.schedules.remove(studio.harness, id!));
  on("GET", "/api/conversations/:id/invocations", async (_request, { id }) => await invocationChoices(studio, id!));
  on("POST", "/api/conversations/:id/aside", async (request, { id }, response) => {
    const body = await readJson(request.raw);
    const abort = new AbortController();
    const closed = () => { if (!response.writableEnded) abort.abort(); };
    response.once("close", closed);
    try { return await answerAside(studio, id!, body.question as string, abort.signal); }
    finally { response.off("close", closed); }
  });
  // The kept suggestions while still current (§192): made by themselves after a settled reply, or by the user's request.
  on("GET", "/api/conversations/:id/followups", async (_request, { id }) => ({ followups: await currentFollowups(studio, id!), generating: await followupsComing(studio, id!) }));
  on("POST", "/api/conversations/:id/followups", async (request, { id }, response) => {
    const body = await readJson(request.raw);
    if (body.at !== null && (typeof body.at !== "number" || !Number.isSafeInteger(body.at) || body.at < 1)) throw new HttpError(400, "snapshot", "Read the latest conversation before requesting next questions");
    const abort = new AbortController();
    const closed = () => { if (!response.writableEnded) abort.abort(); };
    response.once("close", closed);
    try { return await suggestFollowups(studio, id!, body.at as number | null, abort.signal); }
    finally { response.off("close", closed); }
  });
  on("POST", "/api/conversations/:id/messages", async (request, { id }) => {
    const body = await readJson(request.raw);
    let reference: TaskReference | undefined;
    if (body.reference !== undefined) {
      const ref = body.reference;
      if (!ref || typeof ref !== "object" || Array.isArray(ref) ||
          typeof ref.task !== "string" || !/^p[1-9]\d*$/.test(ref.task) ||
          typeof ref.step !== "string" || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(ref.step) ||
          !Array.isArray(ref.path) || ref.path.length > MAX_NESTING || !ref.path.every(name => typeof name === "string" && /^u[1-9]\d*$/.test(name))) {
        throw new HttpError(400, "task_reference", "Reference a Task step with task, step, and a Work path relative to this conversation");
      }
      reference = { task: ref.task, step: ref.step, path: ref.path as string[] };
    }
    // Skipping a question (X1) sends no words of the user's; it names the question it skips.
    const skip = body.skip === true;
    if (skip && body.question_id === undefined) throw new HttpError(400, "question", "Skip the current question by its id");
    if (!skip && (typeof body.text !== "string" || !body.text.trim() || body.text.length > 20_000)) {
      throw new HttpError(400, "message", "A message has 1 to 20000 characters");
    }
    const view = body.view && typeof body.view === "object" && !Array.isArray(body.view) ? (body.view as JsonObject) : undefined;
    if (body.question_id !== undefined && (typeof body.question_id !== "number" || !Number.isInteger(body.question_id) || body.question_id < 1)) throw new HttpError(400, "question", "An answer needs the current question");
    return await studio.conversations.send(id!, skip ? "" : String(body.text), {
      ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}),
      ...(body.question_id !== undefined ? { question: body.question_id as number } : {}),
      ...(skip ? { skip: true } : {}),
      ...(reference ? { reference } : {}),
      ...(typeof body.steer === "boolean" ? { steer: body.steer } : {}),
      ...(view && typeof view.page === "string"
        ? {
            view: {
              page: view.page,
              params: (view.params ?? {}) as Record<string, string>,
              ...(typeof view.selection === "string" ? { selection: view.selection } : {}),
            },
          }
        : {}),
    });
  });
  on("GET", "/api/conversations/:id/queue", async (_request, { id }) => studio.conversations.queue(id!));
  on("POST", "/api/conversations/:id/queue/:input/steer", async (request, { id, input }) => {
    const body = await readJson(request.raw);
    const queued = Number(input);
    if (!Number.isSafeInteger(queued) || queued < 1 || !Number.isSafeInteger(body.activeInput) || Number(body.activeInput) < 1) throw new HttpError(400, "queue", "Choose a queued message and the current reply.");
    return studio.conversations.steerQueued(id!, queued as Parameters<typeof studio.conversations.steerQueued>[1], body.activeInput as Parameters<typeof studio.conversations.steerQueued>[2]);
  });
  on("POST", "/api/conversations/:id/abort", async (_request, { id }) => {
    await studio.conversations.abort(id!);
    return { aborted: true };
  });
  on("POST", "/api/conversations/:id/edit", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 20000) {
      throw new HttpError(400, "message", "A message has 1 to 20000 characters");
    }
    return studio.conversations.edit(id!, body.text, {
      ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}),
      ...(body.view && typeof body.view === "object" ? { view: body.view as { page: string; params?: Record<string, string> } } : {}),
    });
  });
  on("POST", "/api/conversations/:id/restart", async (_request, { id }) => studio.conversations.restart(id!));
  on("POST", "/api/conversations/:id/fork", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.at !== "number" || !Number.isSafeInteger(body.at) || body.at < 1) throw new HttpError(400, "fork", "Choose a completed message to branch from");
    return await studio.conversations.fork(id!, body.at);
  });
  on("PUT", "/api/conversations/:id/model", async (request, { id }) => {
    const body = await readJson(request.raw);
    return studio.conversations.setModel(id!, {
      provider: String(body.provider ?? ""),
      modelId: String(body.modelId ?? ""),
      thinking: String(body.thinking ?? "high") as ThinkingLevel,
    });
  });
  on("GET", "/api/conversations/:id/usage", async (_request, { id }) => {
    const base = await studio.conversations.usage(id!);
    const conv = await studio.conversations.conversation(id!);
    const root = (await studio.harness.snapshot(TurnDoc, conv.id, BG))?.root;
    const [budget, workspaceBudget] = await Promise.all([
      root ? studio.engine.modelBudgetStatus(root).catch(() => null) : Promise.resolve(null),
      studio.engine.modelBudgetStatus().catch(() => null),
    ]);
    return { ...base, budget, workspaceBudget };
  });
  // Unified workspace model-budget & compute telemetry ledger (GAP-R-06): covers GenerationTask + completeSimple + work/backtest telemetry.
  on("GET", "/api/usage", async (request) => {
    const root = request.query.get("request_root") ?? undefined;
    const [budget, workspaceBudget, activity, learningRuns] = await Promise.all([
      studio.engine.modelBudgetStatus(root).catch(() => null),
      root ? studio.engine.modelBudgetStatus().catch(() => null) : Promise.resolve(null),
      studio.engine.workActivity(14).catch(() => null),
      studio.spend.today().catch(() => null),
    ]);
    let limits = null;
    try { limits = studio.settings.modelLimits; } catch { limits = null; }
    return {
      budget,
      workspaceBudget: workspaceBudget ?? budget,
      limits,
      learningRuns,
      work: activity,
    };
  });
  // Direct quantitative verification, cache governance, and custom-method control routes (GAP-Q-02 / GAP-R-09).
  on("POST", "/api/backtests/stress", async (request) => {
    const body = await readJson(request.raw);
    const artifactId = typeof body.artifact_id === "string" && body.artifact_id.trim() ? body.artifact_id.trim() : undefined;
    const runId = typeof body.run_id === "string" && body.run_id.trim() ? body.run_id.trim() : undefined;
    if (!artifactId && !runId) throw new HttpError(400, "stress", "Name the backtest artifact_id or run_id to stress test");
    return await studio.engine.stressBacktest({
      ...(artifactId ? { artifact_id: artifactId } : {}),
      ...(runId ? { run_id: runId } : {}),
      ...(typeof body.study_id === "string" && body.study_id.trim() ? { study_id: body.study_id.trim() } : {}),
      ...(Array.isArray(body.multipliers) ? { multipliers: body.multipliers as number[] } : {}),
      ...(Array.isArray(body.cost_multipliers) ? { cost_multipliers: body.cost_multipliers as number[] } : {}),
      ...(Array.isArray(body.delay_bars) ? { delay_bars: body.delay_bars as number[] } : {}),
      ...(Array.isArray(body.capacity_scales) ? { capacity_scales: body.capacity_scales as number[] } : {}),
    });
  });
  on("POST", "/api/cache/revoke", async (request) => {
    const body = await readJson(request.raw);
    const datasetId =
      typeof body.dataset_id === "string" && body.dataset_id.trim()
        ? body.dataset_id.trim()
        : typeof body.dataset === "string" && body.dataset.trim()
          ? body.dataset.trim()
          : undefined;
    return await studio.engine.revokeCache({
      ...(datasetId ? { dataset_id: datasetId } : {}),
      ...(typeof body.purge_entries === "boolean" ? { purge_entries: body.purge_entries } : {}),
      ...(typeof body.scope === "string" ? { scope: body.scope as "all" | "provider" | "feature" | "dataset" } : {}),
    });
  });
  on("GET", "/api/datasets/:id/audit-non-pit-industry", async (_request, { id }) =>
    await studio.engine.auditDatasetNonPitIndustry(id!));
  on("POST", "/api/datasets/:id/audit-non-pit-industry", async (_request, { id }) =>
    await studio.engine.auditDatasetNonPitIndustry(id!));
  on("GET", "/api/audit/non-pit-industry", async () =>
    await studio.engine.auditNonPitIndustry());
  on("GET", "/api/methods", async () => ({
    methods: await studio.engine.assets("custom_method").catch(() => []),
  }));
  // Live durable tasks of the whole session, for diagnosing what is running or blocked.
  on("GET", "/api/tasks", async () => {
    const graph = await studio.harness.taskGraph(BG);
    try {
      return graph.value;
    } finally {
      graph.dispose();
    }
  });
  /** Product Task rows across user conversations. `/api/tasks` above remains the live harness graph diagnostic. */
  on("GET", "/api/tasks/overview", async (request) => {
    const archived = request.query.get("archived") === "1";
    const requested = request.query.get("conversation");
    const pool = requested && !request.query.has("archived")
      ? (await Promise.all([studio.conversations.list(BG, false), studio.conversations.list(BG, true)])).flat()
      : await studio.conversations.list(BG, archived);
    const conversations = pool.filter((entry) => !requested || entry.id === requested);
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const rows = (await Promise.all(conversations.map(async (entry) => {
      const owner = conversationId(entry.id);
      if (!owner) return [];
      // W3-RQ2-P1-07: Load per-conversation memory sanitization (with shared per-request WithdrawnLookupCache)
      // and pass `san` into BOTH `units()` and `taskView()` so `/api/tasks/overview` never leaks withdrawn memories.
      const san = await loadConversationSanitization(
        {
          engine: studio.engine,
          harness: studio.harness,
          memoryPolicy: {
            enabled: (root?: string) => studio.runtime.on("memory_recall", root),
            strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
          },
        },
        owner,
        undefined,
        BG,
        undefined,
        withdrawnCache,
      );
      const [plans, work, projected] = await Promise.all([
        studio.harness.snapshot(PlanDoc, owner, BG),
        studio.harness.snapshot(WorkDoc, owner, BG),
        units(studio, owner, san),
      ]);
      const records = Object.values(work?.units ?? {}) as UnitRecord[];
      const mode = decisionMode(entry.decisions);
      const info = await studio.harness.snapshot(UnitInfoDoc, owner, BG);
      const question = info && !info.name && isOpenConversationQuestion(plans, info.question) ? info.question : undefined;
      return await Promise.all(everyPlan(plans).map(async (plan) => {
        const own = records.filter((unit) => unit.plan === plan.id && !unit.takenBack);
        const sanitizedPlan = await sanitizePlanForExport(owner, plan, san);
        const task = await taskView(owner, sanitizedPlan, records, Boolean(question && (!question.plan || question.plan === plan.id)), mode, { alreadySanitized: true });
        const taskUnits = projected.filter((unit) => unit.plan === plan.id);
        const rowMarker = san.sanitization.lookupFailed
          ? "[memory omitted: withdrawal status unavailable]"
          : san.enabled
            ? "[withdrawn memory omitted]"
            : "[memory omitted while recall is off]";
        const rowEntries = [
          ...san.sanitization.entries,
          ...(san.delegationSanitization?.entries ?? []),
          ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
        ];
        const rowTargets = san.enabled
          ? rowEntries.filter((e) => !e.active)
          : rowEntries;
        const safeConvTitle = san.sanitization.lookupFailed
          ? rowMarker
          : rowTargets.length
            ? redactMemoryText(entry.title, rowTargets, rowMarker)
            : entry.title;
        return {
          conversation: entry.id,
          conversationTitle: safeConvTitle,
          archived: entry.archived,
          updated: entry.updated,
          task,
          // `plan` is retained as a flat compatibility alias for clients that predate `task`.
          plan: task,
          task_status: task.task_status,
          worked_ms: task.worked_ms,
          started_at: task.started_at,
          ended_at: task.ended_at,
          units: taskUnits,
          faces: own.map((unit) => ({ mode: unit.mode, status: unit.status, ...(unit.agent ? { agent: unit.agent } : {}) })),
        };
      }));
    }))).flat();
    return { tasks: rows };
  });
  on("GET", "/api/conversations/:id/events", async (request, { id }, response) => {
    const conversation = await studio.conversations.conversation(id!);
    await streamEvents(request, response, () => watchEvents(studio.harness, conversation.id, BG), streams);
  });
  const conversationTitles = async () => new Map((await studio.conversations.list()).concat(await studio.conversations.list(BG, true)).map((item) => [item.id, item.title]));
  /** Where a learned candidate came from, by the titles the user knows the conversations by; one the user no longer has
   * keeps the title it was captured with, and no link. */
  const sourcesTitled = (sources: readonly { conversation: string; title: string }[], titles: Map<string, string>) =>
    sources.map((source) => ({ ...source, title: titles.get(source.conversation) ?? source.title, user: titles.has(source.conversation) }));
  // What learning has done (platform design §33.3): what it looked at, what it proposed by kind of thing, what the user
  // adopted and how adopted versions did in later work; automatic research per strategy; platform problems it found and
  // jobs it suggests giving an agent of their own. Observations and judgements, never claims of proven improvement.
  // The regression cases (§216): work that went well or the user praised, which learned changes are checked against
  // before they reach the user; and improvement cases (§301), work with a defect a change should fix. The user can
  // remove any.
  on("GET", "/api/learning/cases", async () => {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    const titles = await conversationTitles();
    const organization = await studio.engine.organization().catch(() => undefined);
    const agentName = (id: string) => organization?.nodes.find((node) => node.id === id)?.name ?? id;
    const ruler = rulerFor(studio.modelFor("learning_evaluator"));
    const cases = Object.values(curator?.samples ?? {}).sort((a, b) => b.at - a.at).map((item) => ({
      root: item.root,
      conversation: item.conversation,
      title: titles.get(item.conversation) ?? "A conversation",
      agent: agentName(item.agent ?? ROOT),
      work_kind: item.work_kind ?? "other",
      source: item.source ?? "went_well",
      ...(item.defect ? { defect: item.defect.what, seen: Boolean(item.seen), stands: caseInForce(item, curator?.judged ?? {}, ruler) } : {}),
      at: item.at,
      // Kept before §216, a case is checked for what can run again the first time it is drawn.
      runs: item.replayable ? item.replayable.map(agentName) : null,
      ...(item.retired ? { retired: item.retired } : {}),
    }));
    return { cases };
  });
  on("DELETE", "/api/learning/cases/:root", async (_request, { root }) => {
    if (!(await studio.curator.retireCase(root!, "Removed by the user"))) throw new HttpError(404, "case", `No regression case ${root}`);
    return { retired: root };
  });
  // The cumulative protection (§220): the reference the configuration in force is held to, the judge's measured noise,
  // and the latest judgment of configurations on the regression cases.
  on("GET", "/api/learning/protection", async () => {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    // A package's judgment is on the packages card (§302).
    const latest = Object.values(curator?.judgments ?? {}).filter((item) => item.kind !== "package").sort((a, b) => b.started - a.started)[0];
    const noise = Object.values(curator?.noise ?? {}).sort((a, b) => b.readings - a.readings)[0];
    return {
      reference: curator?.reference ? { at: curator.reference.at, by: curator.reference.by, reason: curator.reference.reason, assets: Object.keys(curator.reference.manifest).length } : null,
      noise: noise ? { readings: noise.readings, differ: noise.worse + noise.better } : null,
      lastEnv: curator?.lastEnv ?? null,
      latest: latest ? {
        kind: latest.kind,
        started: latest.started,
        settled: latest.settled ?? null,
        cases: latest.cases.length,
        excluded: Object.keys(latest.excluded).length,
        spent: latest.spent,
        gain: Boolean(latest.gain),
        environment: latest.environment ?? null,
        coverageReport: latest.coverageReport ?? null,
        verdict: latest.verdict ? { verdict: latest.verdict.verdict, reasons: latest.verdict.reasons, calibrated: latest.verdict.calibrated, families: latest.verdict.families.map((family) => ({ family: family.family, cases: family.cases, of: family.of, soft: family.soft, hard: family.hard })), improvement: latest.verdict.improvement ? { cases: latest.verdict.improvement.cases, of: latest.verdict.improvement.of, fixed: latest.verdict.improvement.fixed, soft: latest.verdict.improvement.soft } : null } : null,
      } : null,
    };
  });
  // Package revisions (§302): each with its member, its mechanisms, its candidates and its task-set judgment.
  on("GET", "/api/learning/packages", async () => {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    const all = (await Promise.all((["draft", "adopted", "rejected", "superseded"] as const).map((state) => studio.engine.proposals(state).catch(() => [])))).flat();
    const judgments = Object.values(curator?.judgments ?? {});
    const packages = Object.entries(curator?.legs ?? {}).filter(([, leg]) => leg.package).sort(([, a], [, b]) => b.started - a.started).slice(0, 20).map(([study, leg]) => {
      const judgment = judgments.find((item) => item.package?.study === study);
      const counted = judgment?.cases.filter((item) => !item.search) ?? [];
      return {
        study,
        node: leg.package!.node,
        consolidation: leg.package!.kind === "consolidation",
        revision: leg.package!.revision,
        shadow: Boolean(leg.package!.shadow),
        started: leg.started,
        settled: leg.settled ?? null,
        outcome: leg.outcome ?? null,
        mechanisms: (leg.mechanisms ?? []).map((id) => curator?.mechanisms?.[id]?.statement ?? id),
        // Its candidates by its joint: one revised after its review comes from the study that revised it.
        candidates: all.filter((item) => item.joint?.id === `revision:${study}`).map((item) => ({ id: item.id, asset_id: item.asset_id, kind: item.asset.kind, name: item.asset.name, state: item.state, standing: item.standing, rationale: item.rationale })),
        verdict: leg.package!.verdict ?? null,
        judgment: judgment ? {
          started: judgment.started,
          settled: judgment.settled ?? null,
          cases: counted.length,
          environment: judgment.environment ?? null,
          coverageReport: judgment.coverageReport ?? null,
          improvement: counted.filter((item) => item.defect).length,
          search: judgment.cases.length - counted.length,
          spent: judgment.spent,
          fixed: judgment.verdict?.improvement?.fixed ?? null,
          cost: judgment.verdict?.cost ?? null,
          agreement: judgment.agreement ?? null,
        } : null,
      };
    });
    return { packages };
  });
  // Problems in the platform itself that loss readings and learning studies named, for the owner to fix (§219).
  on("GET", "/api/learning/platform-issues", async () => {
    const titles = await conversationTitles();
    const issues = (await studio.curator.platformIssues()).map((issue) => ({ ...issue, ...(issue.conversation ? { title: titles.get(issue.conversation) ?? "A conversation" } : {}) }));
    return { issues };
  });
  on("POST", "/api/learning/platform-issues/:key/close", async (request, { key }) => {
    const body = (await readJson(request.raw)) as { note?: unknown };
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!note) throw new HttpError(400, "note", "Say what fixed it");
    if (!(await studio.curator.platformIssues()).some((issue) => issue.key === key)) throw new HttpError(404, "issue", `No platform issue ${key}`);
    await studio.curator.closeIssue(key!, note);
    return { closed: key };
  });
  on("GET", "/api/learning/overview", async () => {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    const judged = Object.values(curator?.judged ?? {});
    const lists = await Promise.all((["draft", "adopted", "rejected", "superseded"] as const).map((state) => studio.engine.proposals(state).catch(() => [])));
    // What learning proposed, counted once: not the platform's own writes that follow an adoption (a member's placement,
    // its first Playbook), which are adopted without a review receipt, nor a candidate a narrower grant or a revision
    // replaced, which is the same change (test session, r22, finding 77).
    const learned = lists.flat().filter((item) => (item.learned_from ?? []).length > 0 && LEARNED_KINDS.has(item.asset.kind) && !(item.state === "adopted" && !item.review) && item.standing !== "replaced");
    const titles = await conversationTitles();
    const later = await Promise.all(
      learned.filter((item) => item.standing === "adopted").map(async (item) => {
        const [usage, lineage] = await Promise.all([studio.engine.workFactsOf(item.asset_id, item.candidate_version).catch(() => undefined), studio.engine.assetLineage(item.asset_id).catch(() => undefined)]);
        const version = lineage?.versions.find((entry) => entry.version === item.candidate_version);
        const adoptedMs = adoptionTimestampMs(item);
        // AQR-DEEP-R-R03 / W3-RQ-RSI-01 / W3-RQ2-P2-02: Derive `rolledBack` from ordered `lineage.activations`
        // (supporting 1-hop v2->v1, multi-hop v3->v1, AND restored-then-rolled-back v1->v2->v3->v2->v1)
        // while never mislabeling a normal forward iteration (v2->v3).
        const versionById = new Map((lineage?.versions ?? []).map((v) => [v.version, v] as const));
        const toMs = (t: number | null | undefined): number | null =>
          typeof t === "number" ? (t < 1e12 ? t * 1000 : t) : null;
        const activations = (lineage?.activations ?? [])
          .map((a) => ({ ...a, atMs: toMs(a.at) ?? 0 }))
          .sort((a, b) => a.atMs - b.atMs);
        const lastCandidateActivation = [...activations]
          .reverse()
          .find((a) => a.version === item.candidate_version);
        const effectiveActiveStartMs = lastCandidateActivation?.atMs ?? adoptedMs;
        const wasRolledBackOrRetired = Boolean(
          lineage &&
          version &&
          !version.active &&
          lineage.events.some((event) => {
            if (event.kind !== "rollback" && event.kind !== "retire") return false;
            const evMs = toMs(event.at);
            if (effectiveActiveStartMs !== null && evMs !== null && evMs < effectiveActiveStartMs) return false;
            const evBody = event as { version?: string | null };
            const laterForward = activations.length
              ? activations.some(
                  (a) =>
                    a.version &&
                    a.version !== item.candidate_version &&
                    a.kind !== "rollback" &&
                    (effectiveActiveStartMs === null || a.atMs > effectiveActiveStartMs) &&
                    (evMs === null || a.atMs < evMs),
                )
              : lineage.versions.some(
                  (v) =>
                    v.version !== item.candidate_version &&
                    v.created > version.created &&
                    (evMs === null || (toMs(v.created) ?? 0) < evMs),
                );
            if (laterForward) return false;
            if (event.kind === "retire") {
              return !evBody.version || evBody.version === item.candidate_version;
            }
            if (evBody.version && evBody.version !== item.candidate_version) {
              if (evBody.version === item.parent_version) return true;
              const targetVer = versionById.get(evBody.version);
              return Boolean(targetVer && targetVer.created < version.created);
            }
            return false;
          }),
        );
        const rolledBack = Boolean(item.taken_back || wasRolledBackOrRetired);
        // Requests since it came into use that showed the mechanism it was learned for again (platform design §44.4).
        const mechanism = studiedMechanism(curator, item.source);
        const back = mechanism && version && !item.taken_back && !rolledBack && adoptedMs !== null
          ? recurrences(Object.values(curator?.signals ?? {}), mechanism, adoptedMs)
          : [];
        return [item.id, { judged: usage?.judged ?? {}, rolledBack, back }] as const;
      }),
    );
    const after = new Map(later);
    // What became of each adopted change, looked back on once after enough use.
    const reflections = await studio.engine.learningOutcomes(learned.filter((item) => item.standing === "adopted").map((item) => item.id)).catch(() => ({}) as Record<string, never>);
    // Agents and skills by the names the user knows them by; one no longer in the organization keeps its id.
    const organization = await studio.engine.organization().catch(() => undefined);
    const agentName = (id: string) => organization?.nodes.find((node) => node.id === id)?.name ?? id;
    const skillName = (id: string) => organization?.skills.find((skill) => skill.id === id)?.name ?? learned.find((item) => item.asset_id === id)?.asset.name ?? id;
    const readers = (skill: string) => (organization ? mountedOn(organization, skill).map(agentName) : []);
    const items = learned.map((item) => {
      const record = after.get(item.id);
      const judgedCounts = record?.judged ?? {};
      const skill = item.asset.kind === "skill";
      const reads = item.asset.kind === "organization" ? organizationChanges(item.asset.content, item.parent?.content).reads : [];
      // Whose instructions or memory it is: the agent the Playbook or the entry belongs to.
      const owner = item.asset.kind === "playbook" ? item.asset_id.replace(/^playbook-/, "") : item.asset.kind === "memory_entry" ? String((item.asset.content as { reader?: { owner?: string } }).reader?.owner ?? "") : "";
      return {
        id: item.id,
        parts: learnedParts(item.asset.kind, item.asset.content, item.parent?.content),
        asset: item.asset_id,
        kind: skill ? "skill" : item.asset.kind,
        ...(owner ? { agent: agentName(owner) } : {}),
        // Who reads a skill now, or where a new one is suggested to go; what a change of who reads skills gives and takes.
        ...(skill ? (item.standing === "adopted" ? { usedBy: readers(item.asset_id) } : { suggestedFor: (item.placement?.nodes ?? []).map(agentName) }) : {}),
        ...(reads.length ? { reads: reads.map((change) => ({ agent: agentName(change.node), given: change.given.map(skillName), taken: change.taken.map(skillName) })) } : {}),
        name: item.asset.name,
        standing: item.standing,
        from: sourcesTitled(item.learned_from ?? [], titles)[0] ?? null,
        rationale: firstSentenceExcerpt(item.rationale, 240),
        effective: judgedCounts.effective ?? 0,
        concerns: (judgedCounts.used_poorly ?? 0) + (judgedCounts.used_ineffective ?? 0),
        rolledBack: record?.rolledBack ?? false,
        ...(item.taken_back ? { takenBack: item.taken_back } : {}),
        ...(record && (record.back.length || concerns(judgedCounts)) && !item.taken_back && !record.rolledBack ? { recurred: { count: record.back.length, titles: record.back.slice(0, 3).map((signal) => signal.title), against: concerns(judgedCounts), suggest: didNotHold(record.back.length, concerns(judgedCounts)) } } : {}),
        ...(reflections[item.id] ? { reflection: { verdict: reflections[item.id]!.verdict, reasons: reflections[item.id]!.reasons } } : {}),
        created: item.created,
      };
    });
    const count = (filter: (item: (typeof items)[number]) => boolean) => items.filter(filter).length;
    // A change to the organization counts under each part it changes.
    const parts = (["agent", "skill", "routing", "structure", "preference"] as const).map((part) => ({
      part,
      proposed: count((item) => item.parts.includes(part)),
      adopted: count((item) => item.parts.includes(part) && item.standing === "adopted"),
      waiting: count((item) => item.parts.includes(part) && item.standing === "waiting"),
    }));
    const outcomes = await studio.engine.improvementOutcomes().catch(() => []);
    const recent = [...judged].sort((a, b) => b.at - a.at);
    return {
      funnel: {
        observed: judged.length,
        worth: judged.filter((item) => item.learn).length,
        proposed: items.length,
        offered: count((item) => ["waiting", "adopted", "declined", "replaced"].includes(item.standing)),
        adopted: count((item) => item.standing === "adopted"),
        effective: count((item) => item.effective > 0 && item.concerns === 0 && !item.rolledBack),
        concerns: count((item) => item.concerns > 0 && !item.rolledBack),
        rolledBack: count((item) => item.rolledBack),
      },
      parts,
      strategies: {
        campaigns: outcomes.reduce((total, item) => total + Object.values(item.campaigns).reduce((sum, value) => sum + value, 0), 0),
        proposed: outcomes.reduce((total, item) => total + (item.campaigns.proposed ?? 0), 0),
        notConfirmed: outcomes.reduce((total, item) => total + (item.campaigns.not_confirmed ?? 0) + (item.campaigns.nothing_qualified ?? 0), 0),
        adopted: outcomes.reduce((total, item) => total + item.produced.filter((entry) => entry.decision === "adopted").length, 0),
      },
      items: [...items].sort((a, b) => b.created - a.created),
      // Learning's extra runs today (replays, probes, reruns) against the day's cap (§44.3 item 6).
      runs: await studio.spend.today(),
      platform: recent.flatMap((item) => (item.platform ?? []).map((text) => ({ at: item.at, conversation: item.conversation, text }))).slice(0, 10),
    };
  });
  // What each agent of the organization has been doing: its tasks, day by day, and how its work came back.
  on("GET", "/api/agents/activity", async () => {
    // Facts go to the engine in small batches; what is waiting is sent first, so the page shows the work as it is now.
    await studio.extensions.facts.flush().catch(() => undefined);
    return await studio.engine.workActivity(14);
  });
  // A project's work at a glance: each plan of its conversations, and the work units on no plan, where each stands and
  // who works on it.
  // What agents produced (platform design §46): one kind, each opening at its own page, by the names the user knows: who
  // did it, the conversation it came from, and where in it it was delivered.
  /** Completed studies an overview reads in full, newest first. */
  const OVERVIEW_FINDINGS = 6;
  const conversationsById = async () => new Map((await studio.conversations.list()).concat(await studio.conversations.list(BG, true)).map((item) => [item.id, item]));
  const outputTitled = (output: OutputView, conversations: Map<string, ConversationSummary>) => {
    const from = output.conversation ? conversations.get(output.conversation) : undefined;
    return {
      ...output,
      // Its main file's kind: platform-written bodies are Markdown, a submitted file is what it is (§58.6).
      format: formatOf(output.body),
      from: output.conversation ? { conversation: output.conversation, title: from?.title ?? null } : null,
      agent: ((output.source.agent as JsonObject | undefined)?.name as string | undefined) ?? from?.agentName ?? (from ? "Research Assistant" : null),
    };
  };
  const loadFailClosedSanitization = async (
    convId: ConversationId,
    root?: string,
    withdrawnCache?: WithdrawnLookupCache,
  ): Promise<ConversationSanitization> => {
    try {
      return await loadConversationSanitization(
        {
          engine: studio.engine,
          harness: studio.harness,
          memoryPolicy: {
            enabled: (r?: string) => studio.runtime.on("memory_recall", r),
            strategy: (r?: string) => studio.runtime.value("memory_recall_strategy", r) as MemoryRecallStrategy,
          },
        },
        convId,
        root,
        BG,
        undefined,
        withdrawnCache,
      );
    } catch {
      return {
        enabled: true,
        sanitization: { enabled: true, entries: [], lookupFailed: true },
        exposure: undefined,
        delegationMemoryRefs: [],
        taintedUnitNames: undefined,
        taintedPlanIds: undefined,
      };
    }
  };
  const outputSanitizerFor = (san: ConversationSanitization | undefined, output?: OutputView) => {
    const marker = san?.sanitization.lookupFailed
      ? "[memory omitted: withdrawal status unavailable]"
      : san?.enabled === false
        ? "[memory omitted while recall is off]"
        : "[withdrawn memory omitted]";
    const allEntries = san
      ? [
          ...san.sanitization.entries,
          ...(san.delegationSanitization?.entries ?? []),
          ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
        ]
      : [];
    const targets = san ? (san.enabled ? allEntries.filter((e) => !e.active) : allEntries) : [];
    const src = (output?.source ?? {}) as Record<string, unknown>;
    const srcUnit = typeof src.unit === "string" ? src.unit : undefined;
    const srcWorkRef = typeof src.work === "string" ? (parseWorkFileRef(src.work) ?? parseWorkResultRef(src.work)) : undefined;
    const srcPlan = typeof src.plan === "string" ? src.plan : undefined;
    const srcRequest = typeof src.request === "string" ? src.request : undefined;
    const derivedTainted = Boolean(
      san?.sanitization.lookupFailed ||
        (srcUnit && san?.taintedUnitNames?.has(srcUnit)) ||
        (srcWorkRef?.unit && san?.taintedUnitNames?.has(srcWorkRef.unit)) ||
        (srcPlan && san?.taintedPlanIds?.has(srcPlan)),
    );
    const validity = san
      ? {
          ...san.sanitization,
          exposure: san.exposure,
          ...(san.originSanitization?.size ? { originSanitization: san.originSanitization } : {}),
        }
      : undefined;
    const isTainted = (text = ""): boolean =>
      derivedTainted || Boolean(srcRequest && validity && isRootMemoryTainted(srcRequest, text, validity));
    const scrub = (value: string, forceTaint = false): string => {
      if (forceTaint || isTainted(value)) return marker;
      return targets.length ? redactMemoryText(value, targets, marker) : value;
    };
    const scrubProcess = (proc: Awaited<ReturnType<typeof processOf>>): Awaited<ReturnType<typeof processOf>> => {
      if (!proc || (!derivedTainted && !targets.length)) return proc;
      const clone = structuredClone(proc) as Record<string, unknown>;
      if (Array.isArray(clone.handed)) {
        clone.handed = clone.handed.map((item) => {
          const rec = item as Record<string, unknown>;
          return {
            ...rec,
            ...(typeof rec.by === "string" ? { by: scrub(rec.by, derivedTainted) } : {}),
            ...(typeof rec.text === "string" ? { text: scrub(rec.text, derivedTainted) } : {}),
          };
        });
      }
      if (clone.team && typeof clone.team === "object") {
        const team = clone.team as Record<string, unknown>;
        if (typeof team.question === "string") team.question = scrub(team.question, derivedTainted);
        if (Array.isArray(team.stages)) {
          team.stages = team.stages.map((st) => {
            const stage = st as Record<string, unknown>;
            return {
              ...stage,
              ...(Array.isArray(stage.entries)
                ? {
                    entries: stage.entries.map((en) => {
                      const entry = en as Record<string, unknown>;
                      return {
                        ...entry,
                        ...(typeof entry.by === "string" ? { by: scrub(entry.by, derivedTainted) } : {}),
                        ...(typeof entry.text === "string" ? { text: scrub(entry.text, derivedTainted) } : {}),
                      };
                    }),
                  }
                : {}),
            };
          });
        }
        if (team.selection && typeof team.selection === "object") {
          const sel = team.selection as Record<string, unknown>;
          if (typeof sel.reasons === "string") sel.reasons = scrub(sel.reasons, derivedTainted);
          if (typeof sel.winner === "string") sel.winner = scrub(sel.winner, derivedTainted);
        }
      }
      return clone as Awaited<ReturnType<typeof processOf>>;
    };
    return { marker, targets, derivedTainted, isTainted, scrub, scrubProcess };
  };
  const scrubReportPayload = (
    report: unknown,
    scrub: (value: string, forceTaint?: boolean) => string,
    derivedTainted: boolean,
    targets: readonly unknown[],
  ) => {
    if (!report || typeof report !== "object" || (!derivedTainted && !targets.length)) return report;
    const scrubbedReport = structuredClone(report) as Record<string, unknown>;
    for (const field of ["title", "summary", "verdict", "objective", "headline", "conclusion"] as const) {
      if (typeof scrubbedReport[field] === "string") {
        scrubbedReport[field] = scrub(scrubbedReport[field] as string, derivedTainted);
      }
    }
    const scrubEconomicThesis = (value: unknown): unknown => {
      if (typeof value === "string") return scrub(value, derivedTainted);
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const out = { ...(value as Record<string, unknown>) };
      for (const [k, v] of Object.entries(out)) {
        if (typeof v === "string") {
          out[k] = scrub(v, derivedTainted);
        } else if (Array.isArray(v)) {
          out[k] = v.map((item) => {
            if (typeof item === "string") return scrub(item, derivedTainted);
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const obj = { ...(item as Record<string, unknown>) };
              for (const [ik, iv] of Object.entries(obj)) {
                if (typeof iv === "string") obj[ik] = scrub(iv, derivedTainted);
              }
              return obj;
            }
            return item;
          });
        }
      }
      return out;
    };
    if (scrubbedReport.economic_thesis !== undefined) {
      scrubbedReport.economic_thesis = scrubEconomicThesis(scrubbedReport.economic_thesis);
    }
    if (scrubbedReport.setup && typeof scrubbedReport.setup === "object" && !Array.isArray(scrubbedReport.setup)) {
      const setup = { ...(scrubbedReport.setup as Record<string, unknown>) };
      if (setup.economic_thesis !== undefined) setup.economic_thesis = scrubEconomicThesis(setup.economic_thesis);
      scrubbedReport.setup = setup;
    }
    if (scrubbedReport.narrative && typeof scrubbedReport.narrative === "object" && !Array.isArray(scrubbedReport.narrative)) {
      const narr = scrubbedReport.narrative as Record<string, unknown>;
      for (const nf of ["title", "verdict", "summary", "headline", "conclusion", "thesis", "economic_explanation"] as const) {
        if (typeof narr[nf] === "string") narr[nf] = scrub(narr[nf] as string, derivedTainted);
      }
      for (const af of ["findings", "limitations", "next_steps", "risks", "caveats"] as const) {
        if (Array.isArray(narr[af])) {
          narr[af] = (narr[af] as unknown[]).map((item) => {
            if (typeof item === "string") return scrub(item, derivedTainted);
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const obj = { ...(item as Record<string, unknown>) };
              for (const [k, v] of Object.entries(obj)) {
                if (typeof v === "string") obj[k] = scrub(v, derivedTainted);
              }
              return obj;
            }
            return item;
          });
        }
      }
    }
    // W3-RQ5-P1-06: Also scrub report.thread.versions[], report.audit, and report.deliveries.
    if (scrubbedReport.thread && typeof scrubbedReport.thread === "object" && !Array.isArray(scrubbedReport.thread)) {
      const thread = scrubbedReport.thread as Record<string, unknown>;
      if (Array.isArray(thread.versions)) {
        thread.versions = (thread.versions as unknown[]).map((v) => {
          if (!v || typeof v !== "object" || Array.isArray(v)) return v;
          const vo = { ...(v as Record<string, unknown>) };
          for (const vf of ["title", "verdict", "summary", "objective"] as const) {
            if (typeof vo[vf] === "string") vo[vf] = scrub(vo[vf] as string, derivedTainted);
          }
          return vo;
        });
      }
    }
    if (scrubbedReport.audit && typeof scrubbedReport.audit === "object" && !Array.isArray(scrubbedReport.audit)) {
      const audit = scrubbedReport.audit as Record<string, unknown>;
      for (const af of ["summary", "objective", "verdict", "title"] as const) {
        if (typeof audit[af] === "string") audit[af] = scrub(audit[af] as string, derivedTainted);
      }
      if (audit.request && typeof audit.request === "object" && !Array.isArray(audit.request)) {
        const req = audit.request as Record<string, unknown>;
        for (const rf of ["objective", "title", "summary"] as const) {
          if (typeof req[rf] === "string") req[rf] = scrub(req[rf] as string, derivedTainted);
        }
        if (req.economic_thesis !== undefined) req.economic_thesis = scrubEconomicThesis(req.economic_thesis);
      }
    }
    if (Array.isArray(scrubbedReport.deliveries)) {
      scrubbedReport.deliveries = (scrubbedReport.deliveries as unknown[]).map((d) => {
        if (typeof d === "string") return scrub(d, derivedTainted);
        if (d && typeof d === "object" && !Array.isArray(d)) {
          const dobj = { ...(d as Record<string, unknown>) };
          for (const df of ["title", "summary", "verdict", "text", "objective"] as const) {
            if (typeof dobj[df] === "string") dobj[df] = scrub(dobj[df] as string, derivedTainted);
          }
          return dobj;
        }
        return d;
      });
    }
    return scrubbedReport;
  };
  const studyOwnerSanitization = async (
    studyId: string,
    withdrawnCache?: WithdrawnLookupCache,
  ): Promise<{ san: ConversationSanitization; studyTainted: boolean } | undefined> => {
    const convItems = (await studio.harness.snapshot(ConversationsDoc, BG))?.items ?? {};
    const queue = Object.keys(convItems)
      .map((id) => conversationId(id))
      .filter((cid): cid is ConversationId => cid !== undefined);
    const visited = new Set<string>();
    while (queue.length > 0) {
      const cid = queue.shift()!;
      const ck = String(cid);
      if (visited.has(ck)) continue;
      visited.add(ck);
      const workDoc = await studio.harness.snapshot(WorkDoc, cid, BG).catch(() => undefined);
      for (const [uname, unit] of Object.entries(workDoc?.units ?? {})) {
        if (unit.studyId === studyId) {
          const san = await loadFailClosedSanitization(cid, undefined, withdrawnCache);
          const studyTainted = Boolean(
            san.sanitization.lookupFailed ||
              san.taintedUnitNames?.has(uname) ||
              (unit.plan && san.taintedPlanIds?.has(unit.plan)),
          );
          return { san, studyTainted };
        }
        const subCid = conversationId(unit.conversation);
        if (subCid !== undefined && !visited.has(String(subCid))) queue.push(subCid);
      }
    }
    return undefined;
  };
  const scrubOutputAttachments = <T extends { title?: unknown; line?: unknown }>(
    attachments: readonly T[] | undefined,
    scrub: (value: string, forceTaint?: boolean) => string,
    derivedTainted: boolean,
  ): T[] | undefined =>
    attachments?.map((att) => ({
      ...att,
      ...(typeof att.title === "string" ? { title: scrub(att.title, derivedTainted) } : {}),
      ...(typeof att.line === "string" ? { line: scrub(att.line, derivedTainted) } : {}),
    }));
  const scrubFileHoldersFor = async (
    heldList: readonly FileHolder[],
    withdrawnCache?: WithdrawnLookupCache,
  ): Promise<FileHolder[]> => {
    if (!heldList.length) return [];
    const outputIds = [...new Set(heldList.map((h) => h.id).filter((id) => typeof id === "string" && id.startsWith("output-")))];
    const outputById = new Map<string, OutputView>();
    if (outputIds.length) {
      for (let i = 0; i < outputIds.length; i += 100) {
        const page = await studio.engine.outputs({ ids: outputIds.slice(i, i + 100).join(","), kept: true, limit: 100 }).catch(() => ({ outputs: [] as OutputView[] }));
        for (const out of page.outputs) outputById.set(out.id, out);
      }
    }
    const sanCache = new Map<string, Promise<ConversationSanitization>>();
    const getHolderSan = (convStr: string) => {
      let pending = sanCache.get(convStr);
      if (!pending) {
        const cid = conversationId(convStr);
        pending = cid !== undefined ? loadFailClosedSanitization(cid, undefined, withdrawnCache) : Promise.resolve(undefined as unknown as ConversationSanitization);
        sanCache.set(convStr, pending);
      }
      return pending;
    };
    return await Promise.all(
      heldList.map(async (holder) => {
        const out = outputById.get(holder.id);
        if (!out?.conversation) return holder;
        const san = await getHolderSan(out.conversation);
        if (!san) return holder;
        const { scrub, derivedTainted } = outputSanitizerFor(san, out);
        return {
          ...holder,
          title: scrub(holder.title, derivedTainted),
        };
      }),
    );
  };
  const sanitizeWorkspaceFile = async (
    path: string,
    rawText: string,
    history: readonly { by?: string; conversation?: string; call?: string }[],
    heldList?: readonly FileHolder[],
    withdrawnCache?: WithdrawnLookupCache,
  ): Promise<{ safeText: string; tainted: boolean; carrier?: OutputView; marker: string }> => {
    let text = rawText;
    let tainted = false;
    let marker = "[withdrawn memory omitted]";
    const cache = withdrawnCache ?? new Map();
    // 1. Resolve output carrier via `.raqs-outputs/` bodyOf(path), fileHolders, or producer conversation outputs.
    const bodyOutputId = bodyOf(path);
    const holderOutputIds = (heldList ?? []).map((h) => h.id).filter((id) => id.startsWith("output-"));
    const candidateOutputIds = [...new Set([...(bodyOutputId ? [bodyOutputId] : []), ...holderOutputIds])];
    let carrier: OutputView | undefined;
    if (candidateOutputIds.length) {
      const page = await studio.engine.outputs({ ids: candidateOutputIds.join(","), kept: true, limit: 50 }).catch(() => ({ outputs: [] as OutputView[] }));
      carrier = page.outputs.find((o) => o.body === path || o.attachments.some((a) => a.ref === `file:${path}` || a.id === path)) ?? page.outputs[0];
    }
    const producerConvs = [
      ...new Set(
        history
          .filter((v) => v.by === "agent" && typeof v.conversation === "string")
          .map((v) => v.conversation!),
      ),
    ];
    if (!carrier && producerConvs.length) {
      for (const convStr of producerConvs) {
        const page = await studio.engine.outputs({ conversation: convStr, limit: 200 }).catch(() => ({ outputs: [] as OutputView[] }));
        const found = page.outputs.find((o) => o.body === path || o.attachments.some((a) => a.ref === `file:${path}` || a.id === path));
        if (found) {
          carrier = found;
          break;
        }
      }
    }
    const allConvs = new Set<string>(producerConvs);
    if (carrier?.conversation) allConvs.add(carrier.conversation);
    const callsByConv = new Map<string, Set<string>>();
    for (const v of history) {
      if (v.by === "agent" && typeof v.conversation === "string" && typeof v.call === "string" && v.call) {
        let s = callsByConv.get(v.conversation);
        if (!s) {
          s = new Set<string>();
          callsByConv.set(v.conversation, s);
        }
        s.add(v.call);
      }
    }
    for (const convStr of allConvs) {
      const cid = conversationId(convStr);
      if (cid === undefined) continue;
      const san = await loadFailClosedSanitization(cid, undefined, cache);
      const matchedOutput = carrier && carrier.conversation === convStr ? carrier : undefined;
      const { scrub, derivedTainted, isTainted, marker: convMarker } = outputSanitizerFor(san, matchedOutput);
      marker = convMarker;
      // Also detect unit/parent taint if `cid` is a child unit conversation whose parent or own exposure is tainted.
      const unitInfo = await studio.harness.snapshot(UnitInfoDoc, cid, BG).catch(() => undefined);
      let unitParentTainted = false;
      if (unitInfo?.parent && unitInfo.name) {
        const parentCid = conversationId(unitInfo.parent);
        if (parentCid !== undefined) {
          const parentSan = await loadFailClosedSanitization(parentCid, undefined, cache);
          if (parentSan.sanitization.lookupFailed || parentSan.taintedUnitNames?.has(unitInfo.name)) {
            unitParentTainted = true;
            marker = parentSan.sanitization.lookupFailed ? "[memory omitted: withdrawal status unavailable]" : convMarker;
          }
        }
      }
      // W3-RQ5-P1-06 / W3-RQ6-P1-06: Trace `history[].call` over the full durable record (`wholeRecord`) —
      // including pre-compaction turns and non-top-level Work-unit conversations (`.raqs-work/*`) — so unsubmitted
      // agent files written in a memory-tainted turn cannot bypass `/files/content` or launder paraphrases via `/files/library`.
      let writeTurnTainted = false;
      const calls = callsByConv.get(convStr);
      if (unitInfo?.name && hasInvalidatedExposure(san)) {
        writeTurnTainted = true;
      }
      if (!writeTurnTainted && calls?.size && !san.sanitization.lookupFailed) {
        try {
          const convHist = await wholeRecord(studio.harness, cid, BG);
          const validity = {
            ...san.sanitization,
            exposure: san.exposure,
            ...(san.originSanitization?.size ? { originSanitization: san.originSanitization } : {}),
          };
          let currentRoot: string | undefined = unitInfo?.root;
          let matchedAnyCall = false;
          for (const item of convHist) {
            const itemRoot = (item.data as { root?: unknown } | undefined)?.root;
            if (typeof itemRoot === "string" && itemRoot) currentRoot = itemRoot;
            const matchedCall = (item.model ?? []).some(
              (msg) =>
                (msg.role === "assistant" &&
                  msg.content.some((b) => b.type === "toolCall" && calls.has(b.id))) ||
                (msg.role === "toolResult" && calls.has(msg.toolCallId)),
            );
            if (matchedCall) {
              matchedAnyCall = true;
              if (currentRoot && isRootMemoryTainted(currentRoot, text, validity)) {
                writeTurnTainted = true;
                break;
              }
            }
          }
          if (!writeTurnTainted && !matchedAnyCall && hasInvalidatedExposure(san)) {
            writeTurnTainted = true;
          }
        } catch {
          // Fail closed whenever conversation has ANY invalidated, recall-disabled, or unverified exposure.
          if (hasInvalidatedExposure(san)) writeTurnTainted = true;
        }
      }
      if (san.sanitization.lookupFailed || derivedTainted || unitParentTainted || writeTurnTainted || isTainted(text)) {
        tainted = true;
        text = marker;
      } else {
        const nextText = scrub(text, false);
        if (nextText !== text) {
          tainted = true;
          text = nextText;
        }
      }
    }
    return { safeText: text, tainted, carrier, marker };
  };
  on("GET", "/api/outputs", async (request) => {
    const query = request.query;
    const conversationParam = query.get("conversation");
    if (conversationParam) {
      const target = await studio.conversations.conversation(conversationParam).catch(() => undefined);
      if (target) await studio.extensions.outputs.flush(target.id);
    }
    const number = (name: string) => (query.get(name) ? Number(query.get(name)) : undefined);
    const pinned = query.get("pinned");
    const listed = await studio.engine.outputs({
      ...(query.get("project") ? { project: query.get("project")! } : {}),
      ...(query.get("label") === "backtested" ? { label: "backtested" as const } : {}),
      ...(query.get("conversation") ? { conversation: query.get("conversation")! } : {}),
      ...(pinned === "true" || pinned === "false" ? { pinned: pinned === "true" } : {}),
      ...(query.get("query") ? { query: query.get("query")! } : {}),
      ...(query.get("kept") === "true" ? { kept: true } : {}),
      ...(query.get("unfiled") === "true" ? { unfiled: true } : {}),
      ...(number("limit") ? { limit: number("limit")! } : {}),
      ...(number("offset") ? { offset: number("offset")! } : {}),
    });
    // A folder never drops a member: `placed` adds the project's placed outputs older than this page.
    if (query.get("placed") === "true" && query.get("project")) {
      const known = new Set(listed.outputs.map((output) => output.id));
      const older = (await studio.engine.project(query.get("project")!)).placements.filter((item) => item.kind === "output" && !known.has(item.ref)).map((item) => item.ref);
      for (let at = 0; at < older.length; at += 100) listed.outputs.push(...(await studio.engine.outputs({ ids: older.slice(at, at + 100).join(","), kept: true, limit: 100 })).outputs);
    }
    const conversations = await conversationsById();
    // W3-RQ3-P1-10: Fail-closed withdrawn-memory sanitization across GET /api/outputs titles, summaries & origin titles.
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const sanByConv = new Map<string, Promise<ConversationSanitization>>();
    const getSan = (convStr: string | null | undefined) => {
      if (!convStr) return Promise.resolve(undefined);
      const cid = conversationId(convStr);
      if (cid === undefined) return Promise.resolve(undefined);
      let pending = sanByConv.get(convStr);
      if (!pending) {
        pending = loadFailClosedSanitization(cid, undefined, withdrawnCache);
        sanByConv.set(convStr, pending);
      }
      return pending;
    };
    const safeOutputs = await Promise.all(
      listed.outputs.map(async (output) => {
        const titled = outputTitled(output, conversations);
        const san = await getSan(output.conversation);
        const { scrub, derivedTainted } = outputSanitizerFor(san, output);
        return {
          ...titled,
          title: scrub(titled.title, derivedTainted),
          ...(typeof titled.summary === "string" ? { summary: scrub(titled.summary, derivedTainted) } : {}),
          ...(titled.from ? { from: { ...titled.from, title: titled.from.title ? scrub(titled.from.title) : null } } : {}),
          ...(Array.isArray(titled.attachments) ? { attachments: scrubOutputAttachments(titled.attachments, scrub, derivedTainted) } : {}),
        };
      }),
    );
    return { ...listed, outputs: safeOutputs };
  });
  on("POST", "/api/outputs/:id/pin", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.pinned !== "boolean") throw new HttpError(400, "pin", "Say whether to pin it");
    return await studio.engine.pinOutput(id!, body.pinned);
  });
  /** What an output rests on, by names the user knows (a source and its section, another output, a report, a run, a dataset,
   * or a published Work original/file) and where each opens; sliced references stay in the Evidence reader. */
  const evidenceView = async (refs: readonly string[], outputId?: string) => {
    const cited = outputId ? refs.filter((handle) => !handle.startsWith(outputId)) : [...refs];
    // Runs, artifacts, datasets, factors and strategies are named by their owner in one read (§175).
    const owned = cited.filter((handle) => isEngineOwnedHandle(handle));
    const { labels } = owned.length ? await studio.engine.evidenceLabels(owned).catch(() => ({ labels: {} as Record<string, EvidenceLabel> })) : { labels: {} };
    const workPubCache = new Map<string, Promise<Awaited<ReturnType<typeof readWorkResultPublication>> | undefined>>();
    const readWork = (owner: string, unit: string, entry: number) => {
      const key = `${owner}/${unit}@${entry}`;
      let loading = workPubCache.get(key);
      if (!loading) {
        loading = readWorkResultPublication(studio.harness, owner, entry, unit, BG).catch(() => undefined);
        workPubCache.set(key, loading);
      }
      return loading;
    };
    return Promise.all(
      cited
        .map(async (handle): Promise<{ handle: string; label: string; target: PageTarget | null }> => {
          const workFile = parseWorkFileRef(handle);
          if (workFile) {
            const pub = await readWork(workFile.owner, workFile.unit, workFile.entry);
            const name = pub?.files[workFile.file]?.path.split("/").at(-1);
            return { handle, label: name ? `Work file · ${name}` : `Published Work file ${workFile.file + 1}`, target: null };
          }
          const workRef = parseWorkResultRef(handle);
          if (workRef) {
            const ownerId = conversationId(workRef.owner);
            const unitTitle = ownerId ? (await studio.harness.snapshot(WorkDoc, ownerId, BG))?.units[workRef.unit]?.title : undefined;
            return { handle, label: unitTitle ? `Work result · ${unitTitle}` : `Published Work original (${workRef.unit})`, target: null };
          }
          const hasSection = handle.includes(":");
          const head = handle.split(":", 1)[0]!;
          const named = labels[handle];
          if (named) {
            if (head.startsWith("run-")) {
              return { handle, label: evidenceLabel(named), target: !hasSection && named.study ? { page: "study", params: { id: named.study, run: head } } : null };
            }
            if (head.startsWith("art-")) {
              // Engine evidence records (and their :section slices) open in the Evidence modal, which also links to the Study report.
              return { handle, label: evidenceLabel(named), target: null };
            }
            if (named.factor) return { handle, label: evidenceLabel(named), target: { page: "factor", params: { id: named.factor } } };
            if (named.strategy) return { handle, label: evidenceLabel(named), target: { page: "strategy", params: { id: named.strategy } } };
            if (named.dataset) return { handle, label: evidenceLabel(named), target: !hasSection ? { page: "dataset", params: { id: named.dataset } } : null };
            return { handle, label: evidenceLabel(named), target: !hasSection && named.study ? { page: "study", params: { id: named.study } } : null };
          }
          const prefixed = /^(res|study|data|output|factor|strategy|project)-[0-9A-Za-z_-]+/.exec(handle)?.[0];
          const section = /:([A-Za-z0-9_.-]+)(\[|$)/.exec(handle)?.[1];
          try {
            if (prefixed?.startsWith("res-")) {
              const outline = (await studio.engine.call("resource.outline", { resource_id: prefixed, limit: 1 }, { kind: "workspace" }, `ui/${randomBytes(9).toString("hex")}`, { ui: true })) as { resource?: { title?: string } };
              return { handle, label: `${outline.resource?.title ?? prefixed}${section ? ` · ${section}` : ""}`, target: { page: "resource", params: { id: prefixed, ...(section ? { section } : {}) } } };
            }
            if (prefixed?.startsWith("output-")) {
              const other = await studio.engine.output(prefixed);
              return { handle, label: other.title, target: { page: "artifact", params: { id: other.id } } };
            }
            if (prefixed?.startsWith("study-")) {
              const study = await studio.engine.study(prefixed);
              return { handle, label: (study as { title?: string | null }).title ?? study.objective.slice(0, 120), target: hasSection ? null : { page: "study", params: { id: prefixed } } };
            }
            if (prefixed?.startsWith("project-")) {
              const project = await studio.engine.project(prefixed);
              return { handle, label: project.name, target: { page: "project", params: { id: project.id } } };
            }
            if (prefixed?.startsWith("data-")) return { handle, label: `Dataset ${prefixed}`, target: hasSection ? null : { page: "dataset", params: { id: prefixed } } };
          } catch {
            // A handle whose object is gone is still worth showing as it was cited.
          }
          return { handle, label: handle, target: null };
        }),
    );
  };
  /** Where in its conversation each output was delivered: a unit's card (where the work was started, else where it came
   * back), a step's delivery, a reply, a campaign's closing note. */
  const locations = async (key: string, outputs: readonly OutputView[]): Promise<Map<string, number | null>> => {
    const id = conversationId(key);
    const conversation = id ? await studio.harness.conversation(id, BG) : undefined;
    const entries = conversation ? ((await conversation.context(BG)).entries ?? []) : [];
    const started = new Map<string, number>();
    const reported = new Map<string, number>();
    const delivered = new Map<string, number>();
    const concluded = new Map<string, number>();
    const ranked = new Map<string, number>();
    for (const entry of entries) {
      if (entry.conversationId !== id) continue;
      const at = Number(entry.id);
      for (const message of entry.model ?? []) {
        if (message.role === "toolResult" && !message.isError) {
          const unit = (message.details as { unit?: unknown } | undefined)?.unit;
          if (typeof unit === "string" && !started.has(unit)) started.set(unit, at);
          // Where a ranking was recorded: its output opens there (§58.2).
          const recorded = message.toolName === "study_compare" ? /"artifact_id":"(art-[0-9a-f]+)"/.exec(message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""))?.[1] : undefined;
          if (recorded) ranked.set(recorded, at);
        }
        if (message.role === "assistant") for (const block of message.content) if (block.type === "toolCall" && block.name === "plan_deliver") delivered.set(`${String(block.arguments.plan ?? "p1")}/${String(block.arguments.step)}`, at);
      }
      const data = (entry.data ?? {}) as JsonObject;
      if ((entry.kind === "raqs.work-report" || entry.kind === "raqs.work-notice") && typeof data.unit === "string") reported.set(data.unit, at);
      if (entry.kind === "raqs.round-result" && typeof data.strategy === "string") concluded.set(String(data.round), at);
    }
    return new Map(
      outputs.map((output) => {
        const source = output.source;
        const unit = typeof source.unit === "string" ? source.unit : undefined;
        // A submitted receipt opens at its unit's card, which it turns into; a submitted file at the reply that submitted it.
        const at = typeof source.entry === "number" ? source.entry : unit ? (started.get(unit) ?? reported.get(unit)) : typeof source.submitted === "number" ? source.submitted : typeof source.ranking === "string" ? ranked.get(source.ranking) : typeof source.step === "string" ? delivered.get(`${String(source.plan)}/${source.step}`) : typeof source.campaign === "string" ? concluded.get(source.campaign) : undefined;
        return [output.id, at ?? null];
      }),
    );
  };
  /** How an output was reached (platform design §43, §46.2): for a team, each stage's entries in order (members'
   * results, reviews, revisions), the selection and the holdout check; for other work, the answers of the work it
   * handed on; for automatic research, its rounds. An entry carries its text, so it previews where it is listed. */
  const processOf = async (output: OutputView) => {
    if (typeof output.source.campaign === "string" && typeof output.source.strategy === "string") {
      const campaign = await studio.engine.improvementCampaign(output.source.strategy, output.source.campaign);
      return { rounds: campaign.rounds.map((round) => ({ number: round.index ?? round.number, direction: round.direction, result: round.outcome?.result ?? round.state, ...(round.study_id ? { study: round.study_id } : {}) })) };
    }
    const unit = typeof output.source.unit_conversation === "string" ? conversationId(output.source.unit_conversation) : undefined;
    if (!unit) return null;
    const [team, work] = await Promise.all([studio.harness.snapshot(TeamDoc, unit, BG), studio.harness.snapshot(WorkDoc, unit, BG)]);
    const units = work?.units ?? {};
    if (!team?.question) {
      const below = await Promise.all(
        Object.values(units)
          .filter((item) => !item.silent)
          .map(async (item) => {
            const conversation = conversationId(item.conversation);
            const answer = conversation ? (await studio.harness.snapshot(UnitInfoDoc, conversation, BG))?.answer : undefined;
            return { by: item.title, ...(item.agent ? { agent: item.agent.name } : {}), status: item.status, text: (answer ?? item.summary ?? "").slice(0, 20_000), ...(item.studyId ? { study: item.studyId } : {}) };
          }),
      );
      return below.length ? { handed: below } : null;
    }
    const who = (by: string) => (units[by] ? { by: units[by]!.title, ...(units[by]!.agent ? { agent: units[by]!.agent!.name } : {}) } : { by: by === "judge" ? "Independent judge" : by === "verifier" ? "Independent verifier" : "Platform" });
    const stages = team.stages.flatMap((stage, index) => stage.skipped ? [] : [{
      name: stage.name,
      ...(stage.ranking ? { ranking: stage.ranking.map((member) => who(member).by), ...(stage.comparison ? { comparison: stage.comparison } : {}) } : {}),
      entries: team.board
        .filter((entry) => entry.stage === index && entry.kind !== "selection")
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          ...who(entry.by),
          status: entry.status ?? null,
          // What a review or revision answers: the results it was shown.
          ...(entry.kind !== "result" && entry.informed_by.length ? { about: entry.informed_by.map((shown) => who(team.board.find((other) => other.id === shown)?.by ?? "").by) } : {}),
          text: entry.text.slice(0, 20_000),
          ...(entry.study ? { study: entry.study } : {}),
          ...(entry.version ? { version: entry.version } : {}),
          ...(entry.revises ? { revises: entry.revises } : {}),
          ...(entry.verification ? { verification: entry.verification } : {}),
        })),
    }]);
    const chosen = team.selection;
    const won = chosen?.winner ? team.board.find((entry) => entry.id === chosen.entry) : undefined;
    return {
      team: {
        topology: team.topology,
        kind: team.kind,
        question: team.question,
        rounds: team.round,
        stages,
        selection: chosen
          ? {
              method: chosen.method,
              ...(chosen.outcome ? { outcome: chosen.outcome } : {}),
              ...(chosen.excluded ? { excluded: chosen.excluded } : {}),
              ...(chosen.disagreements ? { disagreements: chosen.disagreements } : {}),
              ...(chosen.sealed ? { sealed: chosen.sealed } : {}),
              ...(chosen.winner ? { winner: who(chosen.winner).by } : {}),
              ...(won?.study ? { study: won.study } : {}),
              // A judge's reasons are its own words; a ranking is described by its own record.
              ...(chosen.method !== "cohort" ? { reasons: chosen.reasons } : {}),
              ...(chosen.comparison ? { comparison: chosen.comparison } : {}),
              ...(chosen.acceptance ? { holdout: (chosen.acceptance.metrics as JsonObject | null) ?? null } : {}),
            }
          : null,
      },
    };
  };
  on("GET", "/api/outputs/:id/publications", async (_request, { id }) => await studio.engine.outputPublications(id!));
  on("GET", "/api/outputs/:id/publications/:publication", async (_request, { id, publication }) => {
    const [output, published] = await Promise.all([
      studio.engine.output(id!),
      studio.extensions.outputs.publication(id!, publication!),
    ]);
    const ownerConv = output.conversation ? conversationId(output.conversation) : undefined;
    const san = ownerConv !== undefined ? await loadFailClosedSanitization(ownerConv) : undefined;
    const { scrub, derivedTainted } = outputSanitizerFor(san, output);
    return {
      ...published,
      title: scrub(published.title, derivedTainted),
      ...(typeof published.summary === "string" ? { summary: scrub(published.summary, derivedTainted) } : {}),
      text: typeof published.text === "string" ? scrub(published.text, derivedTainted) : published.text,
      attachments: published.attachments.map((att) => ({
        ...att,
        ...(typeof att.title === "string" ? { title: scrub(att.title, derivedTainted) } : {}),
        ...(typeof att.line === "string" ? { line: scrub(att.line, derivedTainted) } : {}),
      })),
    };
  });
  on("GET", "/api/outputs/:id/publications/:publication/attachments/:index", async (_request, { id, publication, index }, response) => {
    const at = Number(index);
    if (!Number.isSafeInteger(at) || at < 0) throw new HttpError(404, "publication_attachment", "No such publication attachment");
    const [output, published] = await Promise.all([
      studio.engine.output(id!),
      studio.extensions.outputs.publication(id!, publication!),
    ]);
    const item = published.attachments[at];
    if (!item || item.missing) throw new HttpError(404, "publication_attachment", "That attachment version is unavailable");
    const ownerConv = output.conversation ? conversationId(output.conversation) : undefined;
    const san = ownerConv !== undefined ? await loadFailClosedSanitization(ownerConv) : undefined;
    const { scrub, derivedTainted, targets, marker } = outputSanitizerFor(san, output);
    if (item.kind === "study") {
      const report = await studio.engine.publishedReport(id!, publication!, at);
      return scrubReportPayload(report, scrub, derivedTainted, targets);
    }
    if (item.kind !== "file") return item;
    const rawContent = item.sha256 ? studio.extensions.outputs.publishedFile(item.sha256) : null;
    if (!rawContent) throw new HttpError(404, "publication_attachment", "That attachment version is unavailable");
    let content: Buffer = rawContent;
    if (derivedTainted || targets.length) {
      const decoded = rawContent.toString("utf8");
      const safe = derivedTainted ? marker : redactMemoryText(decoded, targets, marker);
      content = Buffer.from(safe, "utf8");
    }
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": content.length, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(item.id.split("/").at(-1) ?? "attachment")}`, "cache-control": "private, no-store" });
    response.end(content);
  });
  /** Enriches a published Work original or returned file with human-UI metadata (unit title, file info, sibling files). */
  const workEvidenceMetadata = async (reference: string): Promise<{ original: Awaited<ReturnType<typeof readWorkResultPublication>>; text: string | null; meta: JsonObject } | undefined> => {
    const file = parseWorkFileRef(reference);
    const ref = file ?? parseWorkResultRef(reference);
    if (!ref) return undefined;
    const original = await readWorkResultPublication(studio.harness, ref.owner, ref.entry, ref.unit, BG);
    const ownerId = conversationId(ref.owner);
    const unitTitle = ownerId ? (await studio.harness.snapshot(WorkDoc, ownerId, BG))?.units[ref.unit]?.title ?? null : null;
    if (file) {
      const entry = original.files[file.file];
      const text = entry ? storedText(studio.files, entry) ?? null : null;
      return {
        original,
        text,
        meta: entry ? {
          unit_title: unitTitle,
          file_path: entry.path,
          file_name: entry.path.split("/").at(-1) ?? entry.path,
          sha256: entry.sha256,
          current_path_exists: studio.files.read(entry.path) !== null,
        } : { unit_title: unitTitle },
      };
    }
    return {
      original,
      text: original.text,
      meta: {
        unit_title: unitTitle,
        files: original.files.map((item, index) => ({
          index,
          path: item.path,
          name: item.path.split("/").at(-1) ?? item.path,
          ref: workFileRef(reference, index),
        })),
      },
    };
  };
  /** Single-source fail-closed memory sanitization for published `work:` originals (shared by `/api/work-results`
   * and `/api/outputs/:id/evidence`, with strict parent vs specialist scope partitioning) (W3-RQ2-P1-07 / P1-08). */
  const sanitizeWorkOriginal = async (
    reference: string,
    original: Awaited<ReturnType<typeof readWorkResultPublication>>,
    rawText: string,
    meta: Record<string, unknown>,
  ): Promise<{ safeText: string; safeMeta: Record<string, unknown> }> => {
    let safeText = rawText;
    const safeMeta: Record<string, unknown> = { ...meta };
    const parsedWork = parseWorkFileRef(reference) ?? parseWorkResultRef(reference);
    const ownerConvId = parsedWork ? conversationId(parsedWork.owner) : undefined;
    if (ownerConvId === undefined) return { safeText, safeMeta };
    const san = await loadConversationSanitization(
      {
        engine: studio.engine,
        harness: studio.harness,
        memoryPolicy: {
          enabled: (root?: string) => studio.runtime.on("memory_recall", root),
          strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
        },
      },
      ownerConvId,
      undefined,
      BG,
    );
    const marker = san.sanitization.lookupFailed
      ? "[memory omitted: withdrawal status unavailable]"
      : san.enabled
        ? "[withdrawn memory omitted]"
        : "[memory omitted while recall is off]";
    const pubRefs = original.memoryRefs ?? [];
    const unitConvId = conversationId(original.conversation);
    const [unitBinding, parentBinding, unitInfo, childExp] = await Promise.all([
      unitConvId !== undefined ? studio.harness.snapshot(BindingDoc, unitConvId, BG) : Promise.resolve(undefined),
      studio.harness.snapshot(BindingDoc, ownerConvId, BG),
      unitConvId !== undefined ? studio.harness.snapshot(UnitInfoDoc, unitConvId, BG) : Promise.resolve(undefined),
      unitConvId !== undefined ? studio.harness.snapshot(MemoryExposureDoc, unitConvId, BG) : Promise.resolve(undefined),
    ]);
    // Partition parent delegationMemoryRefs vs child direct memoryRefs, pinning project scope strictly to
    // `parentBinding.project` (allowing only specialist agent-node elevation, NEVER stale project elevation, W3-RQ3-P1-08).
    let refTainted = false;
    const collectedOriginEntries: ConversationSanitization["sanitization"]["entries"] = [
      ...san.sanitization.entries,
      ...(san.delegationSanitization?.entries ?? []),
      ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
    ];
    if (pubRefs.length > 0) {
      if (san.sanitization.lookupFailed || !san.enabled) {
        refTainted = true;
      } else {
        const pinnedUnitScopes = pinnedSpecialistScopes(unitBinding, parentBinding);
        const sameScope = !unitBinding || JSON.stringify(pinnedUnitScopes) === JSON.stringify(scopesOf(parentBinding));
        const unitSan = sameScope
          ? san.sanitization
          : await fetchMemorySanitization(studio.engine, pinnedUnitScopes, san.enabled, childExp);
        if (!sameScope) collectedOriginEntries.push(...unitSan.entries);
        const originMap = new Map(san.originSanitization ?? []);
        originMap.set(JSON.stringify(pinnedUnitScopes), unitSan);
        for (const r of pubRefs) {
          if (!r.originScopes?.length) continue;
          const rk = JSON.stringify(r.originScopes);
          if (originMap.has(rk)) continue;
          const pinned = pinScopesToProject(r.originScopes, parentBinding?.project);
          const fetched = await fetchMemorySanitization(studio.engine, pinned, san.enabled, childExp ?? san.exposure);
          originMap.set(rk, fetched);
          collectedOriginEntries.push(...fetched.entries);
        }
        const parentValidity = { ...san.sanitization, exposure: san.exposure, originSanitization: originMap };
        const unitValidity = { ...unitSan, exposure: childExp ?? san.exposure, originSanitization: originMap };
        // W3-RQ4-P1-01: Deduplicate scoped vs unscoped copies of the same (id, version) so parent active agent-scoped
        // memory stored with originScopes in specialist MemoryExposureDoc is never falsely rejected under unitValidity.
        const scopedKeys = new Set(
          pubRefs.filter((r) => r.originScopes?.length).map((r) => `${r.id}@${r.version ?? ""}`),
        );
        const dedupedPubRefs = pubRefs.filter(
          (r) => Boolean(r.originScopes?.length) || !scopedKeys.has(`${r.id}@${r.version ?? ""}`),
        );
        const delegIds = new Set((unitInfo?.delegationMemoryRefs ?? []).filter((r) => !r.originScopes?.length).map((r) => r.id));
        const directIds = new Set(workMemoryRefs(undefined, childExp).filter((r) => !r.originScopes?.length).map((r) => r.id));
        const knownInactive = (s: typeof unitSan, id: string) => s.entries.some((e) => e.id === id && !e.active);
        refTainted =
          unitSan.lookupFailed ||
          dedupedPubRefs.some((r) => {
            if (r.originScopes?.length) {
              const oSan = originMap.get(JSON.stringify(r.originScopes));
              if (!oSan || oSan.lookupFailed) return true;
              return isExposureRefInvalid(r, { ...oSan, exposure: childExp ?? san.exposure, originSanitization: originMap });
            }
            const isDirect = directIds.has(r.id);
            const isDeleg = delegIds.has(r.id);
            if (isDirect && !isDeleg) return isExposureRefInvalid(r, unitValidity);
            if (isDeleg && !isDirect) return isExposureRefInvalid(r, parentValidity);
            if (knownInactive(san.sanitization, r.id) || knownInactive(unitSan, r.id)) return true;
            return isExposureRefInvalid(r, unitValidity) && isExposureRefInvalid(r, parentValidity);
          });
      }
    }
    const tainted = Boolean(san.sanitization.lookupFailed || san.taintedUnitNames?.has(original.unit) || refTainted);
    const targets = san.enabled ? collectedOriginEntries.filter((e) => !e.active) : collectedOriginEntries;
    if (tainted) {
      safeText = marker;
      if (typeof safeMeta.unit_title === "string") safeMeta.unit_title = marker;
    } else if (targets.length) {
      safeText = redactMemoryText(safeText, targets, marker);
      if (typeof safeMeta.unit_title === "string") safeMeta.unit_title = redactMemoryText(safeMeta.unit_title, targets, marker);
    }
    return { safeText, safeMeta };
  };
  const readOutputEvidence = async (id: string, reference: string, offset: number, limit: number, publication?: string) => {
    // Enforce strict publication manifest authorization first, then apply unified withdrawn-memory sanitization!
    const page = await studio.extensions.outputs.readEvidence(id, reference, { offset, limit }, BG, publication);
    if (parseWorkFileRef(reference) || parseWorkResultRef(reference)) {
      let extra: Awaited<ReturnType<typeof workEvidenceMetadata>>;
      try {
        extra = await workEvidenceMetadata(reference);
      } catch {
        // W3-RQ4-P1-02: Fail CLOSED if Work evidence metadata cannot be loaded — NEVER serve raw unsanitized page!
        return readText("[memory omitted: withdrawal status unavailable]", { offset, limit }, { ...page } as JsonObject);
      }
      if (!extra) {
        return readText("[memory omitted: withdrawal status unavailable]", { offset, limit }, { ...page } as JsonObject);
      }
      const fullRaw = typeof extra.text === "string" ? extra.text : (typeof page.text === "string" ? page.text : "");
      const { safeText, safeMeta } = await sanitizeWorkOriginal(reference, extra.original, fullRaw, extra.meta);
      if (safeText === fullRaw) {
        // Clean unredacted original: preserve exact `readEvidence` pagination slice verbatim (never double-slice).
        return { ...page, ...safeMeta } as JsonObject;
      }
      return readText(safeText, { offset, limit }, {
        ...page,
        ...safeMeta,
      } as JsonObject);
    }
    // W3-RQ4-P2-03 / W3-RQ5-P2-02: Sanitize non-Work publication evidence against owner conversation's withdrawn/tainted
    // memory, failing CLOSED if `engine.output(id)` fails rather than returning unsanitized evidence.
    let output: OutputView | undefined;
    let outputLookupFailed = false;
    try {
      output = await studio.engine.output(id);
    } catch {
      outputLookupFailed = true;
    }
    if (outputLookupFailed) {
      if (typeof page.text === "string") {
        return { ...page, text: "[memory omitted: withdrawal status unavailable]" } as JsonObject;
      }
      return page;
    }
    const ownerConv = output?.conversation ? conversationId(output.conversation) : undefined;
    if (ownerConv !== undefined) {
      const san = await loadFailClosedSanitization(ownerConv);
      const { scrub, derivedTainted } = outputSanitizerFor(san, output);
      if (typeof page.text === "string") {
        const nextText = scrub(page.text, derivedTainted);
        if (nextText !== page.text) {
          return { ...page, text: nextText } as JsonObject;
        }
      }
    }
    return page;
  };
  on("GET", "/api/outputs/:id/publications/:publication/evidence", async (request, { id, publication }) => {
    const offset = Number(request.query.get("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError("Evidence offset must be a nonnegative integer");
    const reference = request.query.get("reference") ?? "";
    if (parseWorkFileRef(reference) || parseWorkResultRef(reference)) return await readOutputEvidence(id!, reference, offset, 12000, publication!);
    const rawEv = await studio.engine.publishedEvidence(id!, publication!, reference, offset);
    let output: OutputView | undefined;
    let outputLookupFailed = false;
    try {
      output = await studio.engine.output(id!);
    } catch {
      outputLookupFailed = true;
    }
    if (outputLookupFailed && rawEv && typeof rawEv === "object") {
      const rec = structuredClone(rawEv) as Record<string, unknown>;
      const failMarker = "[memory omitted: withdrawal status unavailable]";
      if (typeof rec.content === "string") rec.content = failMarker;
      if (typeof rec.text === "string") rec.text = failMarker;
      return scrubReportPayload(rec, () => failMarker, true, []);
    }
    const ownerConv = output?.conversation ? conversationId(output.conversation) : undefined;
    if (ownerConv !== undefined && rawEv && typeof rawEv === "object") {
      const san = await loadFailClosedSanitization(ownerConv);
      const { scrub, derivedTainted, targets } = outputSanitizerFor(san, output);
      if (derivedTainted || targets.length) {
        const rec = structuredClone(rawEv) as Record<string, unknown>;
        if (typeof rec.content === "string") rec.content = scrub(rec.content, derivedTainted);
        if (typeof rec.text === "string") rec.text = scrub(rec.text, derivedTainted);
        return scrubReportPayload(rec, scrub, derivedTainted, targets);
      }
    }
    return rawEv;
  });
  on("GET", "/api/outputs/:id/evidence", async (request, { id }) => {
    const reference = request.query.get("reference") ?? "";
    const offset = Number(request.query.get("offset") ?? 0), limit = Number(request.query.get("limit") ?? 12000);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 20000) throw new RequestError("Text offset must be nonnegative and limit must be between 1 and 20000");
    return await readOutputEvidence(id!, reference, offset, limit, request.query.get("publication") ?? undefined);
  });
  // Human-UI read-only resolver for cited handles (run-..., art-..., data-..., factor-..., strategy-...): maps a run/artifact
  // to its owning Study report and run without mutating state or widening agent evidence grants.
  on("GET", "/api/evidence/origin", async (request) => {
    const reference = request.query.get("reference") ?? "";
    const head = reference.split(":", 1)[0] ?? "";
    if (!isEngineOwnedHandle(head)) {
      return { reference, head, label: null, study: null, run: null, purpose: null, has_artifact: false, dataset: null, factor: null, strategy: null };
    }
    const { labels } = await studio.engine.evidenceLabels([head]).catch(() => ({ labels: {} as Record<string, EvidenceLabel> }));
    const named = labels[head];
    return {
      reference,
      head,
      label: named ? evidenceLabel(named) : null,
      study: named?.study ?? null,
      run: named?.run ?? (head.startsWith("run-") ? head : null),
      purpose: named?.purpose ?? null,
      has_artifact: named ? (named.has_artifact ?? true) : false,
      dataset: named?.dataset ?? null,
      factor: named?.factor ?? null,
      strategy: named?.strategy ?? null,
    };
  });
  // Human-UI read-only reader for any immutable published Work original or returned file (work:<owner>/<unit>@<entry>[#file=N]).
  // Kept separate from /api/outputs/:id/evidence so agent cross-conversation publication manifest isolation stays strict.
  on("GET", "/api/work-results", async (request) => {
    const reference = request.query.get("reference") ?? "";
    const offset = Number(request.query.get("offset") ?? 0);
    const limit = Number(request.query.get("limit") ?? 12000);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 20000) {
      throw new RequestError("Text offset must be nonnegative and limit must be between 1 and 20000");
    }
    const loaded = await workEvidenceMetadata(reference);
    if (!loaded) throw new RequestError("Invalid published Work reference");
    if (loaded.text === null) throw new RequestError("That exact returned file is unavailable or binary");
    // W3-RQ-M03 / W3-RQ2-P1-07 / P1-08: Shared fail-closed sanitization (partitioned parent vs child scopes + meta.unit_title).
    const { safeText, safeMeta } = await sanitizeWorkOriginal(reference, loaded.original, loaded.text, loaded.meta);
    return readText(safeText, { offset, limit }, {
      section: "evidence",
      evidence_ref: reference,
      unit: loaded.original.unit,
      status: loaded.original.status,
      ...safeMeta,
    });
  });
  on("GET", "/api/outputs/:id", async (request, { id }) => {
    const publication = request.query.get("publication");
    const output = await studio.engine.output(id!);
    const published = publication ? await studio.extensions.outputs.publication(id!, publication) : undefined;
    const evidenceRefs = published ? published.evidence.map((item) => item.ref) : output.evidence;
    const ownerConv = output.conversation ? conversationId(output.conversation) : undefined;
    const [conversations, evidence, process, located, history, publications, outputSan] = await Promise.all([
      conversationsById(),
      evidenceView(evidenceRefs, output.id),
      processOf(output).catch(() => null),
      output.conversation ? locations(output.conversation, [output]) : Promise.resolve(new Map<string, number | null>()),
      studio.harness.snapshot(FileHistoryDoc, BG),
      studio.engine.outputPublications(output.id),
      ownerConv !== undefined ? loadFailClosedSanitization(ownerConv) : Promise.resolve(undefined),
    ]);
    // W3-RQ2-P1-07 / W3-RQ3-P1-10: Fail-closed withdrawn-memory & derived-taint sanitization across GET /api/outputs/:id
    // text, title, summary, from.title, process, and evidence_items[].label.
    const { scrub: scrubOut, scrubProcess, derivedTainted } = outputSanitizerFor(outputSan, output);
    const safeProcess = scrubProcess(process);
    const safeEvidence = evidence.map((entry) => ({ ...entry, label: scrubOut(entry.label) }));
    const versions = shownVersions(output.body ? history?.files[output.body] ?? [] : []);
    const rawBase = outputTitled(output, conversations);
    const base = {
      ...rawBase,
      title: scrubOut(rawBase.title, derivedTainted),
      ...(typeof rawBase.summary === "string" ? { summary: scrubOut(rawBase.summary, derivedTainted) } : {}),
      ...(rawBase.from ? { from: { ...rawBase.from, title: rawBase.from.title ? scrubOut(rawBase.from.title) : null } } : {}),
      ...(Array.isArray(rawBase.attachments) ? { attachments: scrubOutputAttachments(rawBase.attachments, scrubOut, derivedTainted) } : {}),
    };
    if (published) {
      const missingRefs = new Set(published.evidence.filter((item) => item.missing).map((item) => item.ref));
      const attachments = published.attachments.map((item, index) => ({
        ...item,
        ...(typeof item.title === "string" ? { title: scrubOut(item.title, derivedTainted) } : {}),
        ...(typeof item.line === "string" ? { line: scrubOut(item.line, derivedTainted) } : {}),
        published_index: index,
        ...(item.kind === "file" ? { matches_current: !item.missing && Boolean(item.sha256) && studio.files.capture(item.id) === item.sha256 } : {}),
      }));
      return {
        ...base,
        title: scrubOut(published.title, derivedTainted),
        body: published.body.path,
        format: formatOf(published.body.path),
        text: scrubOut(published.text ?? "", derivedTainted),
        attachments,
        evidence: evidenceRefs,
        body_versions: versions,
        publications: publications.items,
        evidence_items: safeEvidence.map((entry) => (missingRefs.has(entry.handle) ? { ...entry, missing: true } : entry)),
        process: safeProcess,
        locate: located.get(output.id) ?? null,
        snapshot: {
          publication: published.publication,
          at: published.at,
          current: published.current,
          body_sha256: published.body.sha256,
          body_available: published.body_available,
          matches_current_body: Boolean(published.current && output.state === "current" && published.body.sha256 === output.body_digest),
        },
      };
    }
    return {
      ...base,
      text: scrubOut(studio.extensions.outputs.body(output), derivedTainted),
      body_versions: versions,
      publications: publications.items,
      evidence_items: safeEvidence,
      process: safeProcess,
      locate: located.get(output.id) ?? null,
    };
  });
  // The factor library (platform design §47): the Factors page and each factor's page. Measuring one since its
  // evaluation, and comparing it with related ones, run on the user's request from its page.
  on("GET", "/api/factors", async (request) => {
    const query = request.query;
    const flag = (name: string) => (query.get(name) === "true" ? true : query.get(name) === "false" ? false : undefined);
    const number = (name: string) => (query.get(name) ? Number(query.get(name)) : undefined);
    return await studio.engine.factors({
      ...(query.get("query") ? { query: query.get("query")! } : {}),
      ...(query.get("dataset") ? { dataset: query.get("dataset")! } : {}),
      ...(query.get("strategy") ? { strategy: query.get("strategy")! } : {}),
      ...(flag("measured") !== undefined ? { measured: flag("measured")! } : {}),
      ...(flag("pinned") !== undefined ? { pinned: flag("pinned")! } : {}),
      ...(number("limit") ? { limit: number("limit")! } : {}),
      ...(number("offset") ? { offset: number("offset")! } : {}),
    });
  });
  on("GET", "/api/factors/:id", async (_request, { id }) => await studio.engine.factor(id!));
  on("POST", "/api/factors/:id/pin", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.pinned !== "boolean") throw new HttpError(400, "pin", "Say whether to pin it");
    return await studio.engine.pinFactor(id!, body.pinned);
  });
  on("POST", "/api/factors/:id/track", async (_request, { id }) => await studio.engine.trackFactor(id!));
  on("POST", "/api/factors/:id/related", async (_request, { id }) => await studio.engine.relatedFactors(id!));
  // An earlier version of an output's body, read on its page; only versions of that body are served (sanitized, W3-RQ3-P1-10).
  on("GET", "/api/outputs/:id/versions/:sha", async (_request, { id, sha }) => {
    const output = await studio.engine.output(id!);
    const kept = output.body ? (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[output.body]?.some((version) => version.sha === sha) : false;
    const rawText = kept ? studio.files.stored(sha!) : null;
    if (rawText === null) throw new HttpError(404, "version", "That version of this output is not kept");
    const ownerConv = output.conversation ? conversationId(output.conversation) : undefined;
    const san = ownerConv !== undefined ? await loadFailClosedSanitization(ownerConv) : undefined;
    const { scrub, derivedTainted } = outputSanitizerFor(san, output);
    return { text: scrub(rawText, derivedTainted) };
  });
  // A conversation's outputs with their text and where each was delivered (sanitized, W3-RQ3-P1-10).
  on("GET", "/api/conversations/:id/outputs", async (_request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await studio.extensions.outputs.flush(conversation.id);
    const [listed, conversations, san] = await Promise.all([
      studio.engine.outputs({ conversation: id!, limit: 200 }),
      conversationsById(),
      loadFailClosedSanitization(conversation.id),
    ]);
    const located = await locations(id!, listed.outputs);
    return {
      outputs: listed.outputs.map((output) => {
        const titled = outputTitled(output, conversations);
        const { scrub, derivedTainted } = outputSanitizerFor(san, output);
        return {
          ...titled,
          title: scrub(titled.title, derivedTainted),
          ...(typeof titled.summary === "string" ? { summary: scrub(titled.summary, derivedTainted) } : {}),
          ...(titled.from ? { from: { ...titled.from, title: titled.from.title ? scrub(titled.from.title) : null } } : {}),
          ...(Array.isArray(titled.attachments) ? { attachments: scrubOutputAttachments(titled.attachments, scrub, derivedTainted) } : {}),
          text: scrub(studio.extensions.outputs.body(output), derivedTainted),
          locate: located.get(output.id) ?? null,
        };
      }),
    };
  });
  // The files a conversation's agent wrote, and whether an output delivers each (its main file or an attachment): the
  // Files panel marks the others "Not submitted" (platform design §58.5). The platform's own bodies are not listed.
  on("GET", "/api/conversations/:id/files", async (_request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await studio.extensions.outputs.flush(conversation.id);
    const [history, listed, work] = await Promise.all([
      studio.harness.snapshot(FileHistoryDoc, BG),
      studio.engine.outputs({ conversation: id!, limit: 200 }),
      studio.harness.snapshot(WorkDoc, conversation.id, BG),
    ]);
    const delivered = new Set(listed.outputs.flatMap((output) => [...(output.body ? [output.body] : []), ...output.attachments.filter((item) => item.kind === "file").map((item) => item.id)]));
    const unitsByConversation = new Map(Object.entries(work?.units ?? {}).flatMap(([name, unit]) => {
      if (unit.silent || unit.member || unit.agent?.helper || unit.takenBack) return [];
      return [[unit.conversation, { unit: name, plan: unit.plan, step: unit.step }] as const];
    }));
    const written = Object.entries(history?.files ?? {}).flatMap(([path, versions]) => {
      const latest = versions.at(-1);
      if (!latest || latest.sha === null || versions[0]?.by !== "agent" || versions[0]?.tool === "output") return [];
      const producers = [...versions].reverse().map((version) => version.conversation).filter((owner): owner is string => typeof owner === "string");
      const unitOwner = producers.map((owner) => unitsByConversation.get(owner)).find(Boolean);
      const direct = producers.includes(id!);
      if (!direct && !unitOwner) return [];
      return [{
        path,
        format: formatOf(path),
        modified: latest.at,
        submitted: delivered.has(path),
        ...(unitOwner ? unitOwner : {}),
      }];
    });
    return { files: written.sort((a, b) => b.modified - a.modified) };
  });
  on("POST", "/api/conversations/:id/saved", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.entry !== "number" || !Number.isSafeInteger(body.entry)) throw new HttpError(400, "entry", "Name the reply to save");
    return await studio.conversations.save(id!, body.entry, body.keep !== false);
  });
  const planHasActiveExecution = async (owner: ConversationId, plan: Plan, serving: readonly { status: string }[]): Promise<boolean> => {
    if (await studio.conversations.busy(String(owner)).catch(() => false)) return true;
    if (serving.some(unit => unit.status === "running")) return true;
    const tasks = await studio.harness.commit((tx) => tx.scanTasks({ conversationId: owner, background: true, order: "descending" }, 200), BG);
    return tasks.items.some(task => ["raqs.plan-dispatch", "raqs.plan-issue"].includes(task.kind) && task.state.status !== "terminal" &&
      typeof task.input === "object" && task.input !== null && !Array.isArray(task.input) && (task.input as { plan?: unknown }).plan === plan.id);
  };

  const sanitizePlanForExport = async (
    convId: ConversationId,
    planObj: Plan,
    preloaded?: Awaited<ReturnType<typeof loadConversationSanitization>>,
  ): Promise<Plan> => {
    const loaded = preloaded ?? (await loadFailClosedSanitization(convId));
    return await sanitizePlanView(
      planObj,
      loaded,
      async (revConvStr) => {
        const revCid = conversationId(revConvStr);
        return revCid !== undefined ? await loadFailClosedSanitization(revCid) : undefined;
      },
      { stripSealed: true },
    );
  };

  const taskView = async (
    owner: ConversationId,
    rawPlan: Plan,
    work: readonly (Pick<UnitRecord, "plan" | "status" | "takenBack" | "created" | "ran">)[],
    asked: boolean,
    mode = decisionMode(undefined),
    sanitizeOpts?: { alreadySanitized?: boolean; loaded?: Awaited<ReturnType<typeof loadConversationSanitization>> },
  ) => {
    const plan = sanitizeOpts?.alreadySanitized ? rawPlan : await sanitizePlanForExport(owner, rawPlan, sanitizeOpts?.loaded);
    const acceptance = currentAcceptance(plan);
    const readable = acceptance ? await studio.extensions.outputs.rootDeliveryReadable(owner, acceptance.delivery, BG) : false;
    const serving = work.filter(unit => unit.plan === plan.id && !unit.takenBack);
    const active = await planHasActiveExecution(owner, plan, serving);
    const status = taskStatus(plan, readable, asked || serving.some(unit => unit.status === "waiting_input"), serving.some(unit => unit.status === "running"), mode, active);
    const now = studio.clock.now();
    const started = serving.map(unit => unit.created).filter((at): at is number => Number.isFinite(at) && at > 0);
    const worked = serving.reduce((total, unit) => total + ranMs(unit, now), 0);
    const stepTimes = plan.steps.flatMap((step) => step.delivery?.at ? [step.delivery.at] : []);
    const acceptanceAt = acceptance?.at;
    const ended = status === "completed" || status === "completed_with_limits" || status === "cancelled"
      ? Math.max(...[...stepTimes, acceptanceAt ?? 0, ...serving.map(unit => unit.created + (unit.ran?.ms ?? 0))].filter((at) => Number.isFinite(at)), 0)
      : undefined;
    // Resolve exact workspace filePath for adopted work:...#file=N items from their authoritative raqs.work-result entry
    // so TaskCard, TaskPage, and Checkpoints open the exact file directly without fuzzy client-side matching.
    const pubCache = new Map<string, Promise<Awaited<ReturnType<typeof readWorkResultPublication>> | undefined>>();
    const resolveFileRef = (ref: string): Promise<string | undefined> => {
      const parsed = parseWorkFileRef(ref);
      if (!parsed) return Promise.resolve(undefined);
      const key = `${parsed.owner}/${parsed.unit}@${parsed.entry}`;
      let loading = pubCache.get(key);
      if (!loading) {
        loading = readWorkResultPublication(studio.harness, parsed.owner, parsed.entry, parsed.unit, BG).catch(() => undefined);
        pubCache.set(key, loading);
      }
      return loading.then((pub) => pub?.files[parsed.file]?.path);
    };
    const steps = await Promise.all(plan.steps.map(async (step) => {
      if (!step.delivery?.items?.length) return step;
      const items = await Promise.all(step.delivery.items.map(async (item) => {
        const filePath = await resolveFileRef(item.ref);
        return filePath ? { ...item, filePath } : item;
      }));
      return { ...step, delivery: { ...step.delivery, items } };
    }));
    const reviewBlocker = planReviewBlocker(plan);
    return {
      ...plan,
      steps,
      revisions: planRevisions(plan),
      task_status: status,
      ...(reviewBlocker ? { review_blocker: reviewBlocker } : {}),
      acceptance: readable ? acceptance ?? null : null,
      worked_ms: worked,
      ...(started.length ? { started_at: Math.min(...started) } : {}),
      ...(ended ? { ended_at: ended } : {}),
    };
  };

  on("GET", "/api/conversations/:id/tasks", async (_request, { id }) => {
    const owner = (await studio.conversations.conversation(id!)).id;
    const [plan, work, info, convDoc] = await Promise.all([
      studio.harness.snapshot(PlanDoc, owner, BG),
      studio.harness.snapshot(WorkDoc, owner, BG),
      studio.harness.snapshot(UnitInfoDoc, owner, BG),
      studio.harness.snapshot(ConversationsDoc, BG),
    ]);
    const mode = decisionMode(convDoc?.items[conversationKey(owner)]?.decisions);
    const question = info?.question && isOpenConversationQuestion(plan, info.question) ? info.question : undefined;
    return { tasks: await Promise.all(everyPlan(plan).map(item => taskView(owner, item, Object.values(work?.units ?? {}), Boolean(question && (!question.plan || question.plan === item.id)), mode))) };
  });
  on("GET", "/api/conversations/:id/tasks/:task/answers/:entry", async (_request, { id, task, entry }) => {
    const owner = (await studio.conversations.conversation(id!)).id;
    const plan = (await studio.harness.snapshot(PlanDoc, owner, BG))?.plans[task!];
    const accepted = plan?.acceptances?.find(item => item.delivery.kind === "answer" && item.delivery.entry === Number(entry));
    if (!accepted || !await studio.extensions.outputs.rootDeliveryReadable(owner, accepted.delivery, BG)) throw new HttpError(404, "task_delivery", "This exact Task answer is unavailable");
    const rawText = await studio.extensions.outputs.reply(owner, Number(entry), BG);
    // W3-RQ-M03: Apply withdrawn-memory redaction & plan taint quarantine to task answers.
    const san = await loadConversationSanitization(
      {
        engine: studio.engine,
        harness: studio.harness,
        memoryPolicy: {
          enabled: (root?: string) => studio.runtime.on("memory_recall", root),
          strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
        },
      },
      owner,
      plan?.root,
      BG,
    );
    const marker = san.sanitization.lookupFailed
      ? "[memory omitted: withdrawal status unavailable]"
      : san.enabled
        ? "[withdrawn memory omitted]"
        : "[memory omitted while recall is off]";
    let text = rawText;
    if (text !== null) {
      const rootTainted = Boolean(
        plan?.root &&
          isRootMemoryTainted(plan.root, text, {
            ...san.sanitization,
            exposure: san.exposure,
            ...(san.originSanitization?.size ? { originSanitization: san.originSanitization } : {}),
          }),
      );
      if (san.sanitization.lookupFailed || san.taintedPlanIds?.has(task!) || rootTainted) {
        text = marker;
      } else {
        const allTaskEntries = [
          ...san.sanitization.entries,
          ...(san.delegationSanitization?.entries ?? []),
          ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
        ];
        const targets = san.enabled ? allTaskEntries.filter((e) => !e.active) : allTaskEntries;
        if (targets.length) text = redactMemoryText(text, targets, marker);
      }
    }
    return { text, acceptance: accepted.id };
  });

  /** A conversation's requests as work rows (one per open plan, one for units under none) and its units' open questions:
   * the one reading of where work stands that the project's work, its overview and what needs the user share. */
  const requestsOf = async (entry: ConversationSummary, withdrawnCache?: WithdrawnLookupCache) => {
    const conversation = conversationId(entry.id)!;
    const [plans, work, san] = await Promise.all([
      studio.harness.snapshot(PlanDoc, conversation, BG),
      studio.harness.snapshot(WorkDoc, conversation, BG),
      loadConversationSanitization(
        {
          engine: studio.engine,
          harness: studio.harness,
          memoryPolicy: {
            enabled: (root?: string) => studio.runtime.on("memory_recall", root),
            strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
          },
        },
        conversation,
        undefined,
        BG,
        undefined,
        withdrawnCache,
      ),
    ]);
    const sanMarker = san.sanitization.lookupFailed
      ? "[memory omitted: withdrawal status unavailable]"
      : san.enabled
        ? "[withdrawn memory omitted]"
        : "[memory omitted while recall is off]";
    const reqAllEntries = [
      ...san.sanitization.entries,
      ...(san.delegationSanitization?.entries ?? []),
      ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
    ];
    const sanTargets = san.enabled ? reqAllEntries.filter((e) => !e.active) : reqAllEntries;
    const scrubText = (value: string, forceTaint = false): string =>
      forceTaint || san.sanitization.lookupFailed ? sanMarker : sanTargets.length ? redactMemoryText(value, sanTargets, sanMarker) : value;
    const named = Object.entries(work?.units ?? {}).filter(([, unit]) => !unit.silent && !unit.member);
    const units = named.map(([, unit]) => unit);
    const busy = await studio.conversations.busy(entry.id).catch(() => false);
    // The conversation's own open question (§191) is the user's move, whichever plan it is about.
    const info = await studio.harness.snapshot(UnitInfoDoc, conversation, BG);
    const openQuestion = info && !info.name && isOpenConversationQuestion(plans, info.question) ? info.question : undefined;
    const asked = Boolean(openQuestion);
    const row = async (plan: Plan | null) => {
      const sanitizedPlan = plan ? await sanitizePlanForExport(conversation, plan, san) : null;
      const planTainted = Boolean(sanitizedPlan && san.taintedPlanIds?.has(sanitizedPlan.id));
      const steps = (sanitizedPlan?.steps ?? []).filter((step) => step.status !== "dropped").map((step) => ({ id: step.id, title: scrubText(step.title, planTainted), status: step.status as never }));
      const own = units.filter((unit) => (unit.plan ?? null) === (sanitizedPlan?.id ?? null));
      const task = sanitizedPlan ? await taskView(conversation, sanitizedPlan, own, Boolean(openQuestion && (!openQuestion.plan || openQuestion.plan === sanitizedPlan.id)), decisionMode(entry.decisions), { alreadySanitized: true }) : undefined;
      // Plan rows expose the canonical task_status (including neutral "planned"). `state` is a legacy display field derived only here.
      const compatibilityState = (status: TaskStatus): "done" | "partial" | "waiting" | "paused" | "needs_you" | "running" | "idle" | "ended" =>
        status === "completed" ? "done" : status === "completed_with_limits" ? "partial" : status === "planned" ? "idle" : status === "awaiting_acceptance" || status === "blocked" ? "waiting" :
          status === "paused" ? "paused" : status === "needs_you" ? "needs_you" : status === "cancelled" ? "ended" : "running";
      return {
        conversation: entry.id,
        plan: sanitizedPlan?.id ?? null,
        title: scrubText(entry.title),
        goal: scrubText(sanitizedPlan?.goal || entry.title, planTainted),
        state: task ? compatibilityState(task.task_status) : planState(steps, own, busy || !sanitizedPlan ? "working" : "idle", asked),
        ...(task ? { task_status: task.task_status, acceptance: task.acceptance } : {}),
        steps,
        faces: own.map((unit) => ({ mode: unit.mode, ...(unit.agent ? { agent: { id: unit.agent.id, name: unit.agent.name } } : {}) })),
        reports: own.filter((unit) => unit.studyId && unit.status === "done").length,
        updated: entry.updated,
      };
    };
    const open = openPlans(plans);
    const standalone = units.some((unit) => unit.plan === undefined);
    // A question is open only while its unit waits for the answer (as the conversation's work shows it).
    const questions = await Promise.all(named.filter(([, unit]) => unit.status === "waiting_input").map(async ([name, unit]) => {
      const question = (await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG))?.question;
      if (!question || question.answered) return [];
      const unitTainted = Boolean(san.taintedUnitNames?.has(name));
      const { id, text, options, asked, kind, recommended, why, needsUser, plan, planStep, issue } = question;
      return [{ conversation: entry.id, plan: unit.plan ?? null, unit: name, title: scrubText(unit.title, unitTainted), question: { id, text: scrubText(text, unitTainted), options: options?.map((o) => scrubText(o, unitTainted)), asked, ...(kind !== undefined ? { kind } : {}), ...(recommended !== undefined ? { recommended: scrubText(recommended, unitTainted) } : {}), ...(why !== undefined ? { why: scrubText(why, unitTainted) } : {}), ...(needsUser ? { needsUser } : {}), ...(plan ? { plan } : {}), ...(planStep ? { planStep } : {}), ...(issue ? { issue } : {}) } }];
    }));
    return { rows: await Promise.all([...open.map(row), ...(standalone || !open.length ? [row(null)] : [])]), questions: questions.flat() };
  };
  const projectWork = async (id: string) => {
    const listed = (await studio.conversations.list(BG)).filter((entry) => entry.project === id);
    const withdrawnCache: WithdrawnLookupCache = new Map();
    return (await Promise.all(listed.map((entry) => requestsOf(entry, withdrawnCache)))).flatMap((item) => item.rows).sort((a, b) => b.updated - a.updated);
  };
  /** What needs the user at a scope (platform design §170), from the records each state lives in. */
  const needsYou = async (scope: NeedsYouScope) => {
    const [active, archived, proposals, schedules, tracking] = await Promise.all([
      studio.conversations.list(BG),
      "conversation" in scope ? studio.conversations.list(BG, true) : Promise.resolve([]),
      studio.engine.proposals("draft").then((items) => items.filter((item) => !item.joint?.shadow)),
      studio.extensions.schedules.list(studio.harness),
      "conversation" in scope ? Promise.resolve([]) : studio.engine.strategiesTracking().catch(() => []),
    ]);
    const conversations = [...active, ...archived];
    const read = conversations.filter((entry) => ("conversation" in scope ? entry.id === scope.conversation : !entry.archived && (!("project" in scope) || entry.project === scope.project)));
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const requests = await Promise.all(read.map((entry) => requestsOf(entry, withdrawnCache)));
    // Which projects a waiting proposal's study is in (§193 P7): read only when a proposal waits on a study.
    const sources = new Set(proposals.filter((item) => item.standing === "waiting").map((item) => item.source));
    const studyProjects: Record<string, string[]> = {};
    if (sources.size) for (const project of await studio.engine.projects()) for (const study of project.studies) if (sources.has(study.study_id)) (studyProjects[study.study_id] ??= []).push(project.id);
    // W3-Q-P0-06: Match real Python `engine.strategiesTracking()` payload (`item.record?.decay`, `item.record?.at`, `item.projects`).
    const decayingStrategies = tracking
      .map((item) => {
        const raw = item as unknown as {
          strategy?: string;
          name?: string;
          project?: string | null;
          projects?: string[];
          updated?: number;
          decay?: { position?: string; recommended_action?: string; summary?: string; cusum?: { triggered?: boolean } };
          record?: {
            at?: number;
            decay?: { position?: string; recommended_action?: string; summary?: string; cusum?: { triggered?: boolean } };
          } | null;
        };
        const decay = raw.record?.decay ?? raw.decay;
        const triggered = decay?.position === "below" || decay?.cusum?.triggered === true;
        if (!triggered || !raw.strategy) return null;
        const rawAt = raw.record?.at ?? raw.updated;
        const allProjects = Array.isArray(raw.projects) && raw.projects.length > 0
          ? raw.projects.filter((p): p is string => typeof p === "string" && p.length > 0)
          : raw.project
            ? [raw.project]
            : [];
        const projectId = raw.project ?? allProjects[0] ?? null;
        return {
          strategy: raw.strategy,
          name: raw.name ?? raw.strategy,
          position: decay?.position ?? "below",
          recommended_action: decay?.recommended_action ?? "deweight_or_retire",
          summary: decay?.summary ?? `${raw.name ?? raw.strategy}: forward tracking fell below historical range`,
          at: typeof rawAt === "number" ? (rawAt < 1e12 ? rawAt * 1000 : rawAt) : Date.now(),
          project: projectId,
          ...(allProjects.length ? { projects: allProjects } : {}),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
    return needsYouOf({ conversations, proposals, questions: requests.flatMap((item) => item.questions), work: requests.flatMap((item) => item.rows), schedules, decayingStrategies, studyProjects }, scope);
  };
  on("GET", "/api/needs-you", async (request) => {
    const project = request.query.get("project"), conversation = request.query.get("conversation");
    if (project && conversation) throw new HttpError(400, "scope", "Read one project or one conversation, not both");
    if (conversation) await studio.conversations.conversation(conversation);
    return await needsYou(conversation ? { conversation } : project ? { project, studies: (await studio.engine.project(project)).studies.map((study) => study.study_id) } : {});
  });
  on("GET", "/api/projects/:id/work", async (_request, { id }) => ({ work: await projectWork(id!) }));
  // Where a project's research stands (platform design §131), from records only: each completed study's conclusion with
  // the conditions it holds under, conflicts left side by side; what waits for the user; what runs; recorded next steps.
  // No text here is written by a model for the overview.
  on("GET", "/api/projects/:id/overview", async (_request, { id }) => {
    const project = await studio.engine.project(id!);
    const completed = project.studies.filter((study) => study.state === "completed").sort((a, b) => b.created - a.created).slice(0, OVERVIEW_FINDINGS);
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const reports = await Promise.all(
      completed.map(async (study) => {
        const rawReport = await studio.engine.report(study.study_id).catch(() => undefined) as JsonObject | undefined;
        const ownerInfo = await studyOwnerSanitization(study.study_id, withdrawnCache);
        const safeStudy = ownerInfo
          ? (() => {
              const { scrub } = outputSanitizerFor(ownerInfo.san);
              const sRec = study as unknown as Record<string, unknown>;
              return {
                ...study,
                title: typeof study.title === "string" ? scrub(study.title, ownerInfo.studyTainted) : study.title,
                ...(typeof sRec.objective === "string" ? { objective: scrub(sRec.objective, ownerInfo.studyTainted) } : {}),
                ...(typeof sRec.verdict === "string" ? { verdict: scrub(sRec.verdict, ownerInfo.studyTainted) } : {}),
              };
            })()
          : study;
        const safeReport =
          ownerInfo && rawReport
            ? (() => {
                const { scrub, targets } = outputSanitizerFor(ownerInfo.san);
                return scrubReportPayload(rawReport, scrub, ownerInfo.studyTainted, targets) as JsonObject;
              })()
            : rawReport;
        return findingOf(safeStudy, safeReport);
      }),
    );
    const [work, schedules, loops, waiting] = await Promise.all([projectWork(id!), studio.extensions.schedules.list(studio.harness), studio.engine.improvementLoops(), needsYou({ project: id!, studies: project.studies.map((study) => study.study_id) })]);
    return overviewOf({
      project: id!,
      description: project.description,
      findings: reports,
      waiting,
      work,
      schedules: schedules.filter((item) => item.project === id).map(scheduleView),
      loops,
    });
  });
  on("GET", "/api/conversations/:id/work", async (_request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    // The conversation's plans, when the agent coordinates pieces of work under them; each unit names the one it serves.
    // Its own question (§191), in the unit's shape: open until the user's next message answers it, then what they chose.
    const [info, work, convDoc, plans, san] = await Promise.all([
      studio.harness.snapshot(UnitInfoDoc, conversation.id, BG),
      studio.harness.snapshot(WorkDoc, conversation.id, BG),
      studio.harness.snapshot(ConversationsDoc, BG),
      studio.harness.snapshot(PlanDoc, conversation.id, BG),
      loadConversationSanitization(
        {
          engine: studio.engine,
          harness: studio.harness,
          memoryPolicy: {
            enabled: (root?: string) => studio.runtime.on("memory_recall", root),
            strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
          },
        },
        conversation.id,
        undefined,
        BG,
      ),
    ]);
    const mode = decisionMode(convDoc?.items[conversationKey(conversation.id)]?.decisions);
    const own = info && !info.name ? info.question : undefined;
    const openOwn = isOpenConversationQuestion(plans, own) ? own : undefined;
    const convModel = convDoc?.items[conversationKey(conversation.id)]?.model ?? studio.settings.model;
    const modelRegistered = Boolean(studio.models.getModel(convModel.provider, convModel.modelId));
    const modelError = !modelRegistered
      ? {
          code: "no_model" as const,
          provider: convModel.provider,
          modelId: convModel.modelId,
          message: `Model ${convModel.provider}/${convModel.modelId} is not available`,
        }
      : null;
    const sanMarker = san.sanitization.lookupFailed
      ? "[memory omitted: withdrawal status unavailable]"
      : san.enabled
        ? "[withdrawn memory omitted]"
        : "[memory omitted while recall is off]";
    const reqAllEntries = [
      ...san.sanitization.entries,
      ...(san.delegationSanitization?.entries ?? []),
      ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
    ];
    const sanTargets = san.enabled ? reqAllEntries.filter((e) => !e.active) : reqAllEntries;
    const scrub = (value: string): string =>
      san.sanitization.lookupFailed ? sanMarker : sanTargets.length ? redactMemoryText(value, sanTargets, sanMarker) : value;
    const sanitizedPlans = await Promise.all(everyPlan(plans).map((plan) => sanitizePlanForExport(conversation.id, plan, san)));
    return {
      units: await units(studio, conversation.id, san),
      // A cancelled plan stays, marked so, as what happened (§228); agents read only the open ones.
      plans: await Promise.all(sanitizedPlans.map(plan =>
        taskView(conversation.id, plan, Object.values((work?.units ?? {})), Boolean(openOwn && (!openOwn.plan || openOwn.plan === plan.id)), mode, { alreadySanitized: true }))),
      question: openOwn
        ? {
            ...openOwn,
            text: scrub(openOwn.text),
            ...(openOwn.why ? { why: scrub(openOwn.why) } : {}),
            ...(Array.isArray(openOwn.options) ? { options: openOwn.options.map((opt) => scrub(opt)) } : {}),
            ...(typeof openOwn.recommended === "string" ? { recommended: scrub(openOwn.recommended) } : {}),
          }
        : null,
      modelError,
      decided: own?.decided ? { question: scrub(own.text), choice: scrub(own.decided.choice), by: own.decided.by, at: own.decided.at, ...(own.decided.by === "platform" ? { because: own.decided.because, ...(own.why ? { why: scrub(own.why) } : {}) } : own.decided.skipped ? { skipped: true, ...(own.needsUser ? { needsUser: true } : {}) } : {}) } : null,
    };
  });
  on("POST", "/api/conversations/:id/work", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.requestId !== "string" || typeof body.title !== "string" || typeof body.objective !== "string") {
      throw new HttpError(400, "work", "A unit needs requestId, title and objective");
    }
    const conversation = await studio.conversations.conversation(id!);
    return await studio.extensions.work.start(studio.harness, conversation, body.requestId, {
      title: body.title,
      ...(body.research === true ? { mode: "research" as const } : {}),
      objective: body.objective,
      ...(typeof body.plan === "string" ? { plan: body.plan } : {}),
      ...(typeof body.step === "string" ? { step: body.step } : {}),
      ...(typeof body.agent === "string" ? { agent: body.agent } : {}),
      ...(typeof body.replaces === "string" ? { replaces: body.replaces } : {}),
      ...(body.budget !== undefined ? { budget: body.budget as StartRequest["budget"] } : {}),
      ...(body.study_request && typeof body.study_request === "object" ? { study_request: body.study_request as JsonObject } : {}),
    }, BG);
  });
  // A team draft started from its card: the team it names, on the measurement it drafted.
  on("POST", "/api/conversations/:id/teams", async (request, { id }) => {
    const body = await readJson(request.raw);
    const team = body.team as JsonObject | undefined;
    if (typeof body.requestId !== "string" || !team || typeof team.title !== "string" || typeof team.question !== "string" || typeof team.topology !== "string" || !body.request || typeof body.request !== "object") {
      throw new HttpError(400, "team", "A team draft needs requestId, its team (title, question, topology) and its request");
    }
    const conversation = await studio.conversations.conversation(id!);
    return await studio.extensions.teams.start(studio.harness, conversation, body.requestId, {
      team: { title: team.title, question: team.question, topology: team.topology, ...(typeof team.plan === "string" ? { plan: team.plan } : {}), ...(typeof team.step === "string" ? { step: team.step } : {}), ...(Array.isArray(team.rules) ? { rules: team.rules as JsonObject[] } : {}) },
      request: body.request as JsonObject,
    }, BG);
  });
  on("POST", "/api/conversations/:id/work/:unit/send", async (request, { id, unit }) => {
    const body = await readJson(request.raw);
    const skip = body.skip === true;
    if (typeof body.question_id !== "number" || !Number.isSafeInteger(body.question_id) || body.question_id < 1) {
      throw new HttpError(400, "question", "Name the open question by its id to answer or skip it. Send guidance in the main conversation.");
    }
    if (!skip && (typeof body.text !== "string" || !body.text.trim() || body.text.length > 20_000)) {
      throw new HttpError(400, "message", "An answer has 1 to 20000 characters");
    }
    const conversation = await studio.conversations.conversation(id!);
    await studio.extensions.work.send(studio.harness, conversation, unit!, skip ? "" : String(body.text), false, BG, body.question_id, skip);
    return { sent: true };
  });
  on("POST", "/api/conversations/:id/work/:unit/resume", async (_request, { id, unit }) => {
    const conversation = await studio.conversations.conversation(id!);
    await studio.extensions.work.resume(studio.harness, conversation, unit!, BG);
    return { resumed: true };
  });
  // Pause, resume or cancel one plan of the conversation, with the work units serving it; the others go on.
  on("POST", "/api/conversations/:id/plans/:plan", async (request, { id, plan }) => {
    const body = await readJson(request.raw);
    if (!["pause", "resume", "cancel"].includes(String(body.action))) throw new HttpError(400, "action", "Pause, resume or cancel a plan");
    if (body.step !== undefined && (body.action !== "cancel" || typeof body.step !== "string" || !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(body.step))) {
      throw new HttpError(400, "step", "Use action cancel and name the step to cancel");
    }
    const conversation = await studio.conversations.conversation(id!);
    const changed = typeof body.step === "string"
      ? await studio.extensions.work.cancelStep(studio.harness, conversation, plan!, body.step, BG)
      : await studio.extensions.work.plan(studio.harness, conversation, plan!, body.action as "pause" | "resume" | "cancel", BG);
    const [work, info, convDoc, plans] = await Promise.all([
      studio.harness.snapshot(WorkDoc, conversation.id, BG),
      studio.harness.snapshot(UnitInfoDoc, conversation.id, BG),
      studio.harness.snapshot(ConversationsDoc, BG),
      studio.harness.snapshot(PlanDoc, conversation.id, BG),
    ]);
    const own = info && !info.name && isOpenConversationQuestion(plans, info.question) ? info.question : undefined;
    return await taskView(conversation.id, changed, Object.values(work?.units ?? {}), Boolean(own && (!own.plan || own.plan === changed.id)), decisionMode(convDoc?.items[conversationKey(conversation.id)]?.decisions));
  });
  // Fail-closed mandatory independent review gate transitions on a plan or step (P1-RAQS-01 / RA-V3-07).
  on("POST", "/api/conversations/:id/plans/:plan/mandatory-review", async (request, { id, plan }) => {
    const body = await readJson(request.raw);
    const action = String(body.action ?? "");
    const reviewer = typeof body.reviewer === "string" ? body.reviewer.trim() : "";
    const step = body.step == null ? undefined : String(body.step);
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const hasRequestId = Object.prototype.hasOwnProperty.call(body, "request_id") && body.request_id !== undefined && body.request_id !== null;
    if (hasRequestId && typeof body.request_id !== "string") {
      throw new HttpError(400, "request_id", "Give a string request_id");
    }
    const requestId: string | undefined = hasRequestId ? String(body.request_id) : undefined;
    const rawActor = typeof body.recorded_by === "string" && body.recorded_by.trim() ? body.recorded_by.trim() : undefined;
    const rawMode = body.actor_mode === "operator_proxy" || body.actor_mode === "reviewer" ? body.actor_mode : undefined;
    const recordedBy: MandatoryReviewActor | undefined =
      rawActor || rawMode
        ? { actor: rawActor ?? reviewer, mode: rawMode ?? (rawActor && rawActor !== reviewer ? "operator_proxy" : "reviewer") }
        : undefined;
    if (!reviewer) throw new HttpError(400, "reviewer", "Name the independent reviewer");
    if (step !== undefined && !/^[a-z0-9][a-z0-9_-]{0,40}$/.test(step)) throw new HttpError(400, "step", "Give a valid step id");
    const conversation = await studio.conversations.conversation(id!);
    let changed: Plan;
    try {
      if (action === "require") {
        changed = await studio.extensions.work.requireMandatoryReview(
          studio.harness,
          conversation,
          plan!,
          { reviewer, ...(step ? { step } : {}), ...(reason ? { reason } : {}), ...(recordedBy ? { recordedBy } : {}) },
          BG,
        );
      } else if (action === "decide") {
        const decision = String(body.decision ?? "");
        if (!["approved", "rejected", "unavailable_blocked"].includes(decision)) {
          throw new HttpError(400, "decision", "Choose approved, rejected, or unavailable_blocked");
        }
        if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 1) {
          throw new HttpError(400, "revision", "Give the exact plan or step revision being reviewed");
        }
        changed = await studio.extensions.work.recordMandatoryReviewDecision(
          studio.harness,
          conversation,
          plan!,
          {
            reviewer,
            decision: decision as "approved" | "rejected" | "unavailable_blocked",
            expectedRevision: body.revision,
            ...(requestId !== undefined ? { requestId } : {}),
            ...(step ? { step } : {}),
            ...(reason ? { reason } : {}),
            ...(recordedBy ? { recordedBy } : {}),
          },
          BG,
        );
      } else {
        throw new HttpError(400, "action", "Use action require or decide for mandatory review");
      }
    } catch (error) {
      if (error instanceof MandatoryReviewConflictError) {
        throw new HttpError(409, error.code, error.message);
      }
      throw error;
    }
    const [work, info, convDoc, plans] = await Promise.all([
      studio.harness.snapshot(WorkDoc, conversation.id, BG),
      studio.harness.snapshot(UnitInfoDoc, conversation.id, BG),
      studio.harness.snapshot(ConversationsDoc, BG),
      studio.harness.snapshot(PlanDoc, conversation.id, BG),
    ]);
    const own = info && !info.name && isOpenConversationQuestion(plans, info.question) ? info.question : undefined;
    return await taskView(conversation.id, changed, Object.values(work?.units ?? {}), Boolean(own && (!own.plan || own.plan === changed.id)), decisionMode(convDoc?.items[conversationKey(conversation.id)]?.decisions));
  });
  // Read-only derived HandoffBrief projection with >4,096 Unicode codepoint immutable Artifact spillover (TDD-R4-ARCH-03, C4BV2-05).
  on("GET", "/api/conversations/:id/plans/:plan/handoff-brief", async (_request, { id, plan }) => {
    const conversation = await studio.conversations.conversation(id!);
    const target = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))?.plans[plan!];
    if (!target) throw new HttpError(404, "plan", `No plan ${plan}`);
    const sanitizedTarget = await sanitizePlanForExport(conversation.id, target);
    const brief = buildHandoffBrief(sanitizedTarget);
    const rendered = JSON.stringify(brief);
    const payload = await spillOversizedHandoff(rendered, (content) => {
      const sha = studio.files.store(content);
      return `artifact:${sha}`;
    });
    if (payload.spilled) {
      return {
        spilled: true,
        planId: brief.planId,
        revision: brief.revision,
        payload,
        readUrl: `/api/conversations/${conversation.id}/plans/${encodeURIComponent(plan!)}/handoff-artifacts/${encodeURIComponent(payload.handle)}`,
      };
    }
    return { spilled: false, brief, payload };
  });
  // Authenticated, permission- & redaction-checked HTTP readback for spilled immutable handoff artifacts (C4BV3-02).
  on("GET", "/api/conversations/:id/plans/:plan/handoff-artifacts/:handle", async (request, { id, plan, handle }) => {
    if (request.raw.headers["x-raqs-token"] !== token) {
      throw new HttpError(403, "token", "Missing session token");
    }
    const rawHandle = handle ?? "";
    if (!/^artifact:[0-9a-f]{64}$/.test(rawHandle)) {
      throw new HttpError(400, "invalid_handle", "Expected immutable handle in artifact:<64-hex-sha256> format");
    }
    const sha = rawHandle.slice("artifact:".length);
    const conversation = await studio.conversations.conversation(id!);
    const target = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))?.plans[plan!];
    if (!target) throw new HttpError(404, "plan", `No plan ${plan}`);
    const sanitizedTarget = await sanitizePlanForExport(conversation.id, target);
    const liveBriefRendered = JSON.stringify(buildHandoffBrief(sanitizedTarget));
    const liveBriefSha = sha256Text(liveBriefRendered);
    let authorized = sha === liveBriefSha;
    let isChildUnitHandoff = false;
    let matchedUnitName: string | undefined;
    let matchedUnitId: ReturnType<typeof conversationId> | undefined;
    let matchedUnitInfo: { root?: string; delegationMemoryRefs?: readonly MemoryExposureRef[] } | undefined;
    if (!authorized) {
      const workDoc = await studio.harness.snapshot(WorkDoc, conversation.id, BG);
      for (const [unitName, unit] of Object.entries(workDoc?.units ?? {})) {
        // AQR-DEEP-R-M04: Strictly bind to `:plan` (standalone units with `unit.plan === undefined` MUST NOT match arbitrary plans).
        if (unit.plan !== plan) continue;
        const unitId = conversationId(unit.conversation);
        if (!unitId) continue;
        const unitInfo = await studio.harness.snapshot(UnitInfoDoc, unitId, BG);
        if (unitInfo?.handoffPayload?.spilled === true && unitInfo.handoffPayload.handle === rawHandle) {
          authorized = true;
          isChildUnitHandoff = true;
          matchedUnitName = unitName;
          matchedUnitId = unitId;
          matchedUnitInfo = unitInfo;
          break;
        }
      }
    }
    if (!authorized) {
      throw new HttpError(403, "forbidden", `Handoff artifact ${rawHandle} is not authorized for ${id}/${plan}`);
    }
    const content = studio.files.stored(sha);
    if (content === null) {
      throw new HttpError(404, "not_found", `Spilled handoff artifact ${rawHandle} is missing from storage`);
    }
    if (isChildUnitHandoff) {
      const loaded = await loadConversationSanitization(
        {
          engine: studio.engine,
          harness: studio.harness,
          memoryPolicy: {
            enabled: (root?: string) => studio.runtime.on("memory_recall", root),
            strategy: (root?: string) => studio.runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
          },
        },
        conversation.id,
        undefined,
        BG,
      );
      if (loaded) {
        const [parentBind, childBind, childExp] = await Promise.all([
          studio.harness.snapshot(BindingDoc, conversation.id, BG),
          matchedUnitId ? studio.harness.snapshot(BindingDoc, matchedUnitId, BG) : Promise.resolve(undefined),
          matchedUnitId ? studio.harness.snapshot(MemoryExposureDoc, matchedUnitId, BG) : Promise.resolve(undefined),
        ]);
        const delegatedRefs = [...(matchedUnitInfo?.delegationMemoryRefs ?? [])];
        const childDirectRefs = workMemoryRefs(undefined, childExp);
        const validity = {
          ...loaded.sanitization,
          exposure: loaded.exposure,
          ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
        };
        const handoffEntries = [
          ...loaded.sanitization.entries,
          ...(loaded.delegationSanitization?.entries ?? []),
          ...[...(loaded.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
        ];
        // W3-RQ7-P1-06: Resolve foreign originScopes on delegatedRefs so active cross-origin delegated memories
        // validate cleanly instead of triggering false-positive HTTP 403 on handoff-artifacts.
        const delegatedOriginMap = new Map(loaded.originSanitization ?? []);
        const parentScopeKey = JSON.stringify(scopesOf(parentBind));
        if (!delegatedOriginMap.has(parentScopeKey)) {
          delegatedOriginMap.set(parentScopeKey, loaded.sanitization);
        }
        if (delegatedRefs.length > 0 && !loaded.sanitization.lookupFailed && loaded.enabled) {
          const resolvedDelegatedOrigins = await resolveOriginSanitizations(
            studio.engine,
            parentBind,
            loaded.enabled,
            childExp ?? loaded.exposure,
            delegatedRefs,
          );
          for (const [k, v] of resolvedDelegatedOrigins) {
            delegatedOriginMap.set(k, v);
            handoffEntries.push(...v.entries);
          }
        }
        const delegatedValidity = {
          ...validity,
          exposure: childExp ?? loaded.exposure,
          ...(delegatedOriginMap.size ? { originSanitization: delegatedOriginMap } : {}),
        };
        const delegatedTainted =
          delegatedRefs.length > 0 &&
          (loaded.sanitization.lookupFailed || !loaded.enabled || delegatedRefs.some((ref) => isExposureRefInvalid(ref, delegatedValidity)));
        // W3-RQ-M03 / W3-RQ3-P1-08 / W3-RQ4-P2-03: Pin project scope strictly to parentBind.project & include originSanitization!
        let childDirectTainted = false;
        if (childDirectRefs.length > 0) {
          if (loaded.sanitization.lookupFailed || !loaded.enabled) {
            childDirectTainted = true;
          } else {
            const pinnedChildScopes = pinnedSpecialistScopes(childBind, parentBind);
            const sameScope = !childBind || JSON.stringify(pinnedChildScopes) === JSON.stringify(scopesOf(parentBind));
            const childSan = sameScope
              ? loaded.sanitization
              : await fetchMemorySanitization(studio.engine, pinnedChildScopes, loaded.enabled, childExp);
            if (!sameScope) handoffEntries.push(...childSan.entries);
            const childOriginMap = new Map(delegatedOriginMap);
            const resolvedChildOrigins = await resolveOriginSanitizations(
              studio.engine,
              parentBind,
              loaded.enabled,
              childExp,
              childDirectRefs,
            );
            for (const [k, v] of resolvedChildOrigins) {
              childOriginMap.set(k, v);
              handoffEntries.push(...v.entries);
            }
            childDirectTainted =
              childSan.lookupFailed ||
              childDirectRefs.some((ref) =>
                isExposureRefInvalid(ref, {
                  ...childSan,
                  exposure: childExp,
                  ...(childOriginMap.size ? { originSanitization: childOriginMap } : {}),
                }),
              );
          }
        }
        const refTainted = delegatedTainted || childDirectTainted;
        const unitTainted = Boolean(matchedUnitName && loaded.taintedUnitNames?.has(matchedUnitName));
        const rootTainted = Boolean(matchedUnitInfo?.root && isRootMemoryTainted(matchedUnitInfo.root, content, validity));
        if (loaded.sanitization.lookupFailed || loaded.taintedPlanIds?.has(plan!) || unitTainted || refTainted || rootTainted) {
          throw new HttpError(403, "memory_withdrawn", "Spilled handoff artifact is blocked because its memory sanitization state is tainted or unavailable");
        }
        const targets = loaded.enabled
          ? handoffEntries.filter((entry) => !entry.active)
          : handoffEntries;
        if (targets.length && redactMemoryText(content, targets, "[withdrawn memory omitted]") !== content) {
          throw new HttpError(403, "memory_withdrawn", "Spilled handoff artifact contains withdrawn memory and cannot be served");
        }
      }
    }
    if (sha256Text(content) !== sha) {
      throw new HttpError(500, "integrity_error", `Spilled handoff artifact ${rawHandle} failed SHA-256 verification`);
    }
    return {
      handle: rawHandle,
      sha256: sha,
      bytes: Buffer.byteLength(content, "utf8"),
      codePoints: codePointLength(content),
      content,
    };
  });
  // Bounded RFC 7617-redacted AuditProjection export (<= 220 lines, <= 18 KiB UTF-8; TDD-R4-ARCH-03, C4BV2-05).
  on("GET", "/api/conversations/:id/plans/:plan/audit-export", async (_request, { id, plan }) => {
    const conversation = await studio.conversations.conversation(id!);
    const target = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))?.plans[plan!];
    if (!target) throw new HttpError(404, "plan", `No plan ${plan}`);
    const sanitizedTarget = await sanitizePlanForExport(conversation.id, target);
    return buildAuditProjection(sanitizedTarget);
  });
  // Portage T1 #1-#5 step review attestation & blind draft routes + deterministic Quant IC cohort_gate (TDD-R4-ARCH-02).
  on("POST", "/api/conversations/:id/plans/:plan/attestations", async (request, { id, plan }) => {
    const body = await readJson(request.raw);
    const conversation = await studio.conversations.conversation(id!);
    try {
      const attestation = await studio.harness.commit(async (tx) => {
        const doc = await tx.doc(PlanDoc, conversation.id);
        const draft = doc.plans[plan!];
        if (!draft) throw new HttpError(404, "plan", `No plan ${plan}`);
        return submitStepReviewAttestation(draft, {
          stepId: String(body.step ?? ""),
          reviewer: String(body.reviewer ?? ""),
          reviewerIdentity: body.reviewer_identity as { agentId?: string; unitConversation?: string; node?: string } | undefined,
          expectedContentHash: String(body.content_hash ?? ""),
          state: body.state as "approved" | "needs_changes" | "gap",
          originals: Array.isArray(body.originals) ? (body.originals as { id: string; text: string }[]) : [],
          readProofs: Array.isArray(body.read_proofs) ? (body.read_proofs as never[]) : [],
          requiredOriginalIds: Array.isArray(body.required_originals) ? (body.required_originals as string[]) : undefined,
          reviewMode: body.review_mode as "standard" | "blind" | "quoted" | undefined,
          quotedCitations: Array.isArray(body.quoted_citations) ? (body.quoted_citations as { sourceId: string; quote: string }[]) : undefined,
          changeRequests: Array.isArray(body.change_requests) ? (body.change_requests as { summary: string; severity?: "blocking" | "advisory" }[]) : undefined,
          reviewGap: body.review_gap as { reason: string; kind: "input" | "perspective" | "evidence" } | undefined,
        });
      }, BG);
      return { attestation };
    } catch (error) {
      if (error instanceof ReviewGateError) throw new HttpError(error.status, error.code, error.message);
      throw error;
    }
  });
  on("POST", "/api/conversations/:id/plans/:plan/blind-drafts", async (request, { id, plan }) => {
    const body = await readJson(request.raw);
    const conversation = await studio.conversations.conversation(id!);
    const action = String(body.action ?? "seal");
    try {
      const scrubBlindPayload = async (
        payload: string,
        ownerSan: ConversationSanitization,
        planId: string,
        reviewerConv?: string,
        cache?: WithdrawnLookupCache,
      ): Promise<string> => {
        const { scrub } = outputSanitizerFor(ownerSan);
        const taintedPlan = ownerSan.sanitization.lookupFailed || Boolean(ownerSan.taintedPlanIds?.has(planId));
        let out = scrub(payload, taintedPlan);
        // W3-RQ7-P1-06: Always scrub against reviewerConv (including when reviewerConv === ownerKey) so
        // same-conversation paraphrases sealed on a tainted later turn of a clean-created plan cannot leak.
        if (reviewerConv) {
          const revCid = conversationId(reviewerConv);
          if (revCid !== undefined) {
            const revSan = await loadFailClosedSanitization(revCid, undefined, cache);
            out = scrubTextWithConversationSanitization(out, revSan);
          }
        }
        return out;
      };
      if (action === "list") {
        const target = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))?.plans[plan!];
        if (!target) throw new HttpError(404, "plan", `No plan ${plan}`);
        const cache: WithdrawnLookupCache = new Map();
        const san = await loadFailClosedSanitization(conversation.id, undefined, cache);
        const stepObj = target.steps.find((s) => s.id === String(body.step ?? ""));
        // W3-RQ7-P1-06: Key reviewer unitConversation per draft (`bd.id` & `${reviewer}:${commitHash}`) so a clean
        // Round 2 draft by the same reviewer never overwrites a tainted Round 1 draft's unitConversation.
        const reviewerConvByKey = new Map<string, string>();
        for (const bd of stepObj?.blindDrafts ?? []) {
          const revConv = bd.reviewerIdentity?.unitConversation;
          if (!revConv) continue;
          if (bd.id) reviewerConvByKey.set(`id:${bd.id}`, revConv);
          if (bd.commitHash) reviewerConvByKey.set(`rc:${bd.reviewer}:${bd.commitHash}`, revConv);
        }
        const rawDrafts = visibleBlindDrafts(target, String(body.step ?? ""), String(body.viewer ?? ""));
        return {
          drafts: await Promise.all(
            rawDrafts.map(async (d) => ({
              ...d,
              ...(typeof d.payload === "string"
                ? {
                    payload: await scrubBlindPayload(
                      d.payload,
                      san,
                      target.id,
                      reviewerConvByKey.get(`id:${d.id}`) ?? reviewerConvByKey.get(`rc:${d.reviewer}:${d.commitHash}`),
                      cache,
                    ),
                  }
                : {}),
            })),
          ),
        };
      }
      const committed = await studio.harness.commit(async (tx) => {
        const doc = await tx.doc(PlanDoc, conversation.id);
        const draft = doc.plans[plan!];
        if (!draft) throw new HttpError(404, "plan", `No plan ${plan}`);
        if (action === "reveal") {
          const binding = await studio.harness.snapshot(BindingDoc, conversation.id, BG);
          if (binding?.node && QUANT_IC_AGENTS.has(binding.node)) {
            throw new HttpError(403, "quant_ic_blind_reveal_forbidden", `Quant IC seat ${binding.node} cannot invoke blind-draft reveal`);
          }
          const stepObj = draft.steps.find((s) => s.id === String(body.step ?? ""));
          const reviewerConvByCommit: Record<string, string> = {};
          for (const bd of stepObj?.blindDrafts ?? []) {
            const revConv = bd.reviewerIdentity?.unitConversation;
            if (!revConv) continue;
            reviewerConvByCommit[`${bd.reviewer}:${bd.commitHash}`] = revConv;
          }
          const revealed = revealBlindDrafts(draft, String(body.step ?? ""), Array.isArray(body.required_reviewers) ? (body.required_reviewers as string[]) : []);
          return { revealed, reviewerConvByCommit };
        }
        const rawIdObj =
          body.reviewer_identity && typeof body.reviewer_identity === "object" && !Array.isArray(body.reviewer_identity)
            ? (body.reviewer_identity as { agentId?: string; unitConversation?: string; node?: string })
            : { agentId: String(body.reviewer ?? "") };
        const reviewerIdentity = {
          ...rawIdObj,
          ...(rawIdObj.unitConversation ? {} : { unitConversation: conversationKey(conversation.id) }),
        };
        const entry = sealBlindDraft(draft, {
          stepId: String(body.step ?? ""),
          reviewer: String(body.reviewer ?? ""),
          reviewerIdentity,
          expectedContentHash: String(body.content_hash ?? ""),
          draftPayload: String(body.draft_payload ?? ""),
        });
        return { entry: { ...entry, sealedPayload: "", nonce: "" } };
      }, BG);
      if ("revealed" in committed && Array.isArray(committed.revealed)) {
        const cache: WithdrawnLookupCache = new Map();
        const san = await loadFailClosedSanitization(conversation.id, undefined, cache);
        const revMap = (committed as { reviewerConvByCommit?: Record<string, string> }).reviewerConvByCommit ?? {};
        return {
          revealed: await Promise.all(
            committed.revealed.map(async (item) => ({
              ...item,
              payload: await scrubBlindPayload(item.payload, san, plan!, revMap[`${item.reviewer}:${item.commitHash}`], cache),
            })),
          ),
        };
      }
      return committed;
    } catch (error) {
      if (error instanceof ReviewGateError) throw new HttpError(error.status, error.code, error.message);
      throw error;
    }
  });
  on("POST", "/api/conversations/:id/plans/:plan/cohort-gate", async (request, { id, plan }) => {
    const body = await readJson(request.raw);
    const conversation = await studio.conversations.conversation(id!);
    const binding = await studio.harness.snapshot(BindingDoc, conversation.id, BG);
    if (binding?.node && QUANT_IC_AGENTS.has(binding.node)) {
      throw new HttpError(403, "quant_ic_cohort_gate_forbidden", `Quant IC seat ${binding.node} cannot self-declare cohort_gate`);
    }
    const studyId = typeof body.study_id === "string" && body.study_id.trim() ? body.study_id.trim() : undefined;
    const decision = await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, conversation.id);
      const draft = doc.plans[plan!];
      if (!draft) throw new HttpError(404, "plan", `No plan ${plan}`);
      const evaluated = evaluateCohortGate(draft, {
        candidateStep: String(body.candidate_step ?? ""),
        ...(studyId ? { studyId } : {}),
        cohort: {
          winner: typeof body.winner === "string" ? body.winner : null,
          pboDsrState: (body.pbo_dsr_state ?? "inconclusive") as "pass" | "inconclusive" | "overfit",
          doubleCostSurvived: Boolean(body.double_cost_survived),
          ...(typeof body.m_holdout === "number" ? { mHoldout: body.m_holdout } : {}),
          ...(typeof body.m_max === "number" ? { mMax: body.m_max } : {}),
          ...(typeof body.n_eff_active === "number" ? { nEffActive: body.n_eff_active } : {}),
          ...(typeof body.dsr_active === "number" ? { dsrActive: body.dsr_active } : {}),
          ...(typeof body.search_contaminated === "boolean" ? { searchContaminated: body.search_contaminated } : {}),
        },
      });
      recordCohortGateDecision(draft, evaluated);
      return evaluated;
    }, BG);
    if (body.enforce) {
      try {
        requireCohortGateForOOS(decision);
      } catch (error) {
        if (error instanceof QuantICPolicyError) throw new HttpError(error.status, error.code, error.message);
        throw error;
      }
    }
    return decision;
  });
  on("POST", "/api/organization/quant-ic", async () => {
    const installed = await ensureQuantICCommittee(studio.engine);
    return { installed };
  });
  on("POST", "/api/conversations/:id/work/:unit/stop", async (request, { id, unit }) => {
    const body = await readJson(request.raw);
    const mode = body.mode === "cancel" ? "cancel" : "pause";
    const conversation = await studio.conversations.conversation(id!);
    await studio.extensions.work.stop(studio.harness, conversation, unit!, mode, BG, "user");
    return { stopped: mode };
  });
  on("GET", "/api/units/:key/events", async (request, { key }, response) => {
    const unitId = conversationId(key!);
    const info = unitId === undefined ? undefined : await studio.harness.snapshot(UnitInfoDoc, unitId, BG);
    if (unitId === undefined || !info?.name) throw new HttpError(404, "unit", "Unknown work unit");
    await streamEvents(request, response, () => watchEvents(studio.harness, unitId, BG), streams);
  });

  on("POST", "/api/strategies/:id/subledger-reconcile", async (request, { id }) => {
    const body = await readJson(request.raw);
    const rawKind = typeof body.kind === "string" ? body.kind.trim() : "index_enhanced";
    const kind = (rawKind === "futures_overlay" ? "index_futures_overlay" : rawKind) as
      | "index_enhanced"
      | "borrowable_long_short"
      | "index_futures_overlay";
    if (!["index_enhanced", "borrowable_long_short", "index_futures_overlay"].includes(kind)) {
      throw new HttpError(400, "subledger_kind", `Unsupported subledger kind: ${rawKind}`);
    }
    const runId = typeof body.run_id === "string" && body.run_id.trim() ? body.run_id.trim() : undefined;
    const artifactId = typeof body.artifact_id === "string" && body.artifact_id.trim() ? body.artifact_id.trim() : undefined;
    const studyId = typeof body.study_id === "string" && body.study_id.trim() ? body.study_id.trim() : undefined;
    const explicitReceipt =
      body.receipt && typeof body.receipt === "object" && !Array.isArray(body.receipt)
        ? (body.receipt as JsonObject)
        : undefined;
    if (!explicitReceipt && !artifactId && !runId && !studyId) {
      throw new HttpError(
        400,
        "subledger_receipt_missing",
        `No measured backtest receipt available for strategy ${id}; run a backtest or forward tracking update first.`,
      );
    }
    return await studio.engine.reconcileSubledger({
      kind,
      ...(explicitReceipt ? { receipt: explicitReceipt } : {}),
      ...(artifactId ? { artifact_id: artifactId } : {}),
      ...(runId ? { run_id: runId } : {}),
      ...(studyId ? { study_id: studyId } : {}),
      ...(body.pit_benchmark_weights && typeof body.pit_benchmark_weights === "object" && !Array.isArray(body.pit_benchmark_weights)
        ? { pit_benchmark_weights: body.pit_benchmark_weights as Record<string, Record<string, number>> }
        : {}),
      ...(body.pit_borrow_by_date && typeof body.pit_borrow_by_date === "object" && !Array.isArray(body.pit_borrow_by_date)
        ? { pit_borrow_by_date: body.pit_borrow_by_date as Record<string, Record<string, JsonObject>> }
        : {}),
      ...(typeof body.max_active_industry === "number" ? { max_active_industry: body.max_active_industry } : {}),
      ...(typeof body.max_active_size === "number" ? { max_active_size: body.max_active_size } : {}),
      ...(typeof body.max_tracking_error === "number" ? { max_tracking_error: body.max_tracking_error } : {}),
      ...(typeof body.tracking_error_slack === "number" ? { tracking_error_slack: body.tracking_error_slack } : {}),
      ...(body.industries_by_date && typeof body.industries_by_date === "object" && !Array.isArray(body.industries_by_date)
        ? { industries_by_date: body.industries_by_date as Record<string, Record<string, string>> }
        : {}),
      ...(body.size_z_by_date && typeof body.size_z_by_date === "object" && !Array.isArray(body.size_z_by_date)
        ? { size_z_by_date: body.size_z_by_date as Record<string, Record<string, number>> }
        : {}),
      ...(typeof body.tol === "number" ? { tol: body.tol } : {}),
    });
  });
  on("GET", "/api/catalog", async () => ({ tools: await studio.engine.catalog("workspace") }));
  on("GET", "/api/studies/:id/report", async (request, { id }) => {
    const report = await studio.engine.report(id!, request.query.get("run") ?? undefined);
    const ownerInfo = await studyOwnerSanitization(id!);
    if (!ownerInfo) return report;
    const { scrub, targets } = outputSanitizerFor(ownerInfo.san);
    return scrubReportPayload(report, scrub, ownerInfo.studyTainted, targets);
  });
  /** Workspace files with who created each (platform design §41): an agent's an agent edits, the user's the user does.
   * Which Artifacts hold a file is said apart (`holders`, §132). */
  const filesBy = async (folder?: string) => {
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files ?? {};
    return studio.files.list(folder).map((item) => ({ ...item, by: history[item.path]?.[0]?.by === "agent" ? ("agent" as const) : ("user" as const) }));
  };
  /** Project notes are user-owned files. Agent working files remain available through the Files and Task views. */
  const notesBy = async (folder: string) => {
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files ?? {};
    return studio.files.list(folder).filter((item) => history[item.path]?.[0]?.by === "user");
  };
  /** What holds a file (§132): the Artifact it is the platform-written body of, and the Artifacts whose text it is or
   * that carry it, in any kept state. */
  const holders = (path: string, held: Record<string, FileHolder[]>) => {
    const body = bodyOf(path);
    return { ...(body ? { artifact: body } : {}), held: held[path] ?? [] };
  };
  on("GET", "/api/files", async (request) => {
    const by = request.query.get("by");
    const files = (await filesBy(request.query.get("folder") ?? undefined)).filter((item) => !by || item.by === by);
    const held = await studio.engine.fileHolders();
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const rows = await Promise.all(
      files.sort((a, b) => b.modified - a.modified).map(async (item) => {
        const h = holders(item.path, held);
        const safeHeld = await scrubFileHoldersFor(h.held, withdrawnCache);
        return { ...item, ...h, held: safeHeld };
      }),
    );
    return { files: rows };
  });
  // A conversation's folder in its project (§193 P3): derived from the project's placements, never stored on the
  // conversation; one project read per project the list names.
  const placedConversations = (project: ProjectView) => new Map(project.placements.filter((item) => item.kind === "conversation").map((item) => [item.ref, item.folder] as const));
  async function withFolders<T extends { id: string; project?: string }>(items: T[]): Promise<(T & { folder?: string })[]> {
    const projects = [...new Set(items.flatMap((item) => (item.project ? [item.project] : [])))];
    const read = await Promise.all(projects.map(async (id) => [id, await studio.engine.project(id).then(placedConversations, () => new Map<string, string>())] as const));
    const placed = new Map(read);
    return items.map((item) => {
      const folder = item.project ? placed.get(item.project)?.get(item.id) : undefined;
      return folder ? { ...item, folder } : item;
    });
  }
  // A project's tree (§193 P1): its members counted by folder from their owners and the placements, and one folder's
  // page, or a query's matches, with titles read only for what the page shows.
  on("GET", "/api/projects/:id/tree", async (request, { id }) => {
    const project = await studio.engine.project(id!);
    const query = request.query.get("query")?.trim() || undefined;
    const folderParam = request.query.get("folder");
    const folder = folderParam ? folderParam : null;
    if (folder !== null && !project.folders.includes(folder)) throw new HttpError(404, "folder", `No folder ${folder} in this project`);
    const limit = Number(request.query.get("limit") ?? TREE_PAGE) || TREE_PAGE;
    const [index, conversations, notes] = await Promise.all([
      studio.engine.outputsIndex(project.id),
      Promise.all([studio.conversations.list(), studio.conversations.list(BG, true)]).then(([open, archived]) => [...open, ...archived].filter((item) => item.project === project.id)),
      filesBy(projectFolder(project.id)),
    ]);
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const convSanCache = new Map<string, Promise<ConversationSanitization>>();
    const getTreeSan = (convStr: string) => {
      let pending = convSanCache.get(convStr);
      if (!pending) {
        const cid = conversationId(convStr);
        pending = cid !== undefined ? loadFailClosedSanitization(cid, undefined, withdrawnCache) : Promise.resolve(undefined as unknown as ConversationSanitization);
        convSanCache.set(convStr, pending);
      }
      return pending;
    };
    const safeConversations = await Promise.all(
      conversations.map(async (conv) => {
        const san = await getTreeSan(conv.id);
        if (!san) return conv;
        const { scrub } = outputSanitizerFor(san);
        return { ...conv, title: scrub(conv.title, san.sanitization.lookupFailed) };
      }),
    );
    const safeStudies = await Promise.all(
      project.studies.map(async (study) => {
        const ownerInfo = await studyOwnerSanitization(study.study_id, withdrawnCache);
        if (!ownerInfo) return study;
        const { scrub } = outputSanitizerFor(ownerInfo.san);
        const sRec = study as unknown as Record<string, unknown>;
        return {
          ...study,
          title: typeof study.title === "string" ? scrub(study.title, ownerInfo.studyTainted) : study.title,
          ...(typeof sRec.objective === "string" ? { objective: scrub(sRec.objective, ownerInfo.studyTainted) } : {}),
          ...(typeof sRec.verdict === "string" ? { verdict: scrub(sRec.verdict, ownerInfo.studyTainted) } : {}),
        };
      }),
    );
    const outputTitles = new Map<string, string>();
    const readOutputs = async (ids: readonly string[]) => {
      for (let at = 0; at < ids.length; at += 100) {
        const page = await studio.engine.outputs({ ids: ids.slice(at, at + 100).join(","), kept: true, limit: 100 });
        for (const item of page.outputs) {
          const san = item.conversation ? await getTreeSan(item.conversation) : undefined;
          const { scrub, derivedTainted } = outputSanitizerFor(san, item);
          outputTitles.set(item.id, scrub(item.title, derivedTainted));
        }
      }
    };
    // A query reads every title it searches; a folder's page reads only its own outputs' titles below.
    if (query) await readOutputs(index.items.map((item) => item.id));
    const members = treeMembers({ folder: projectFolder(project.id), conversations: safeConversations, sources: project.sources, studies: safeStudies, outputs: index.items.map((item) => (outputTitles.has(item.id) ? { ...item, title: outputTitles.get(item.id)! } : item)), files: notes, strategies: project.strategies });
    const read = projectTree(members, project.placements, project.folders, { folder, ...(query ? { query } : {}), cursor: request.query.get("cursor"), limit });
    await readOutputs(read.items.filter((item) => item.kind === "output" && item.title === undefined).map((item) => item.ref));
    return { ...read, items: read.items.map((item) => (item.kind !== "output" || item.title !== undefined ? item : { ...item, title: outputTitles.get(item.ref) ?? "(cannot be read now)" })) };
  });
  // Projects: the engine keeps them; the studio adds their conversations and the notes in their folders.
  const withWork = async (project: ProjectView) => {
    const conversations = [...(await studio.conversations.list()), ...(await studio.conversations.list(BG, true))].filter((item) => item.project === project.id);
    const folder = projectFolder(project.id);
    const placed = placedConversations(project);
    return { ...project, folder, conversations: conversations.sort((a, b) => b.updated - a.updated).map((item) => placed.has(item.id) ? { ...item, folder: placed.get(item.id)! } : item), notes: (await notesBy(folder)).sort((a, b) => b.modified - a.modified) };
  };
  // The list carries counts, not every project's conversations and notes (§193 P6): the sidebar reads one project's
  // tree, and a project's own read (below) still has them.
  on("GET", "/api/projects", async (request) => {
    const [projects, open, archived] = await Promise.all([studio.engine.projects(request.query.get("archived") === "1"), studio.conversations.list(), studio.conversations.list(BG, true)]);
    const conversations = [...open, ...archived];
    const noteCounts = await Promise.all(projects.map(async (project) => [project.id, (await notesBy(projectFolder(project.id))).length] as const));
    const notes = new Map(noteCounts);
    return { projects: projects.map((project) => ({ ...project, folder: projectFolder(project.id), counts: { conversations: conversations.filter((item) => item.project === project.id).length, notes: notes.get(project.id) ?? 0 } })) };
  });
  on("POST", "/api/projects", async (request) => withWork(await studio.engine.createProject(projectSpec(await readJson(request.raw)))));
  on("GET", "/api/projects/:id", async (_request, { id }) => withWork(await studio.engine.project(id!)));
  on("PUT", "/api/projects/:id", async (request, { id }) => withWork(await studio.engine.updateProject(id!, projectSpec(await readJson(request.raw)))));
  // A project's folders arrange its members for the user (platform design §131); they never move or rename an object.
  on("POST", "/api/projects/:id/folders", async (request, { id }) => {
    const body = await readJson(request.raw);
    const action = body.action, path = body.path, to = body.to;
    if (typeof path !== "string" || !["create", "rename", "delete"].includes(action as string)) throw new HttpError(400, "folder", "Say create, rename or delete, and the folder's path");
    if (action === "rename" && typeof to !== "string") throw new HttpError(400, "folder", "Say what the folder becomes");
    return await studio.engine.projectFolder(id!, action === "rename" ? { action, path, to: to as string } : { action: action as "create" | "delete", path });
  });
  on("POST", "/api/projects/:id/placements", async (request, { id }) => {
    const body = await readJson(request.raw);
    const kind = body.kind as PlacedKind, ref = body.ref, folder = body.folder;
    if (!PLACED_KINDS.has(kind) || typeof ref !== "string" || !(folder === null || typeof folder === "string")) throw new HttpError(400, "placement", "Name the member's kind and id, and a folder or null for the project root");
    // Placing arranges a member; it never makes something a member. Membership is each owner's.
    const project = await studio.engine.project(id!);
    const member = kind === "conversation" ? (await conversationsById()).get(ref)?.project === project.id
      : kind === "resource" ? project.sources.some((source) => source.id === ref)
      : kind === "study" ? project.studies.some((study) => study.study_id === ref)
      : kind === "strategy" ? project.strategies.some((strategy) => strategy.strategy === ref)
      : kind === "file" ? ref.startsWith(`${projectFolder(project.id)}/`)
      : (await studio.engine.output(ref).catch(() => undefined))?.projects.includes(project.id) === true;
    if (!member) throw new HttpError(409, "placement", "This is not in the project; add it to the project first");
    return await studio.engine.placeInProject(project.id, kind, ref, folder as string | null);
  });
  on("POST", "/api/projects/:id/archive", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.archived !== "boolean") throw new HttpError(400, "archive", "Say whether the project is archived");
    return withWork(await studio.engine.archiveProject(id!, body.archived));
  });
  on("GET", "/api/forge/active", async () => ({ builds: await studio.conversations.activeForgeBuilds(BG) }));
  on("POST", "/api/forge", async (request) => {
    const body = await readJson(request.raw);
    if (body.target !== undefined && (typeof body.target !== "string" || !body.target.trim())) throw new HttpError(400, "forge_target", "Name the existing Agent identity to modify");
    if (body.register !== undefined) throw new HttpError(400, "forge_register", "Plugin agents are already installed as roster agents; modify one directly instead");
    // A plugin build (§210.4): its own kind of draft and trials, under the same build lifecycle.
    if (body.kind !== undefined && body.kind !== "agent" && body.kind !== "plugin") throw new HttpError(400, "forge_kind", "A build makes an agent or a plugin");
    const auto = body.gated === true ? false : true;
    if (body.kind === "plugin") {
      // A target is the installed plugin the build changes (Modify, §210.4).
      if (body.target !== undefined) {
        if (typeof body.target !== "string" || !body.target.trim()) throw new HttpError(400, "forge_target", "Name the installed plugin to change");
        const changing = await studio.forge.preparePluginTarget(body.target);
        return studio.conversations.createForge(typeof body.title === "string" ? body.title : `Change ${changing.pluginBase.original.name}`, BG, { ...changing, auto });
      }
      return studio.conversations.createForge(typeof body.title === "string" ? body.title : PLUGIN_TITLE, BG, { kind: "plugin", mode: "new", auto });
    }
    const target = typeof body.target === "string" ? await studio.forge.prepareTarget(body.target) : undefined;
    const title = typeof body.title === "string" ? body.title : target?.mode === "improve" ? `Modify ${target.original.name}` : undefined;
    return studio.conversations.createForge(title, BG, target ? { ...target, auto } : { mode: "new", auto });
  });
  on("GET", "/api/conversations/:id/distill", async (_request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    const doc = await studio.harness.snapshot(DistillDoc, conversation.id, BG);
    const items = Object.entries(doc?.items ?? {});
    const lineages = new Map([...new Set(items.map(([, item]) => item.assetId))].map(asset => [asset, studio.engine.assetLineage(asset).catch(() => undefined)]));
    return { items: Object.fromEntries(await Promise.all(items.map(async ([key, item]) => {
      const lineage = await lineages.get(item.assetId);
      let candidate = lineage?.candidates.find(entry => entry.id === item.proposalId);
      const seen = new Set<string>();
      while (candidate?.superseded_by && !seen.has(candidate.id)) {
        seen.add(candidate.id);
        const next = lineage?.candidates.find(entry => entry.id === candidate?.superseded_by);
        if (!next) break;
        candidate = next;
      }
      return [key, candidate ? { ...item, proposalId: candidate.id, decision: candidate.state } : item];
    }))) };
  });
  const forgeEntry = async (id: string) => (await studio.harness.snapshot(ConversationsDoc, BG))?.items[id];
  const requireForge = async (id: string) => {
    const entry = await forgeEntry(id);
    if (!entry || entry.agent !== "forge") throw new HttpError(404, "forge", "This conversation is not an agent build");
    return entry;
  };
  on("GET", "/api/conversations/:id/forge", async (_request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    const entry = await forgeEntry(id!);
    if (entry?.agent !== "forge") return null;
    const [state, live] = await Promise.all([
      studio.harness.snapshot(ForgeDoc, conversation.id, BG),
      studio.harness.snapshot(LiveDoc, conversation.id, BG),
    ]);
    if (!state) return { ...blank(), working: false };
    const liveTask = live?.run
      ? await studio.harness.getTask(live.run.taskId, BG).catch(() => undefined)
      : undefined;
    const turnRunning = Boolean(
      live?.run && (!liveTask || (!liveTask.abortRequested && liveTask.state.status !== "terminal")),
    );
    const smokeTask = state.currentSmoke !== undefined
      ? await studio.harness.getTask(state.currentSmoke as TaskId, BG).catch(() => undefined)
      : undefined;
    const smokeRunning = Boolean(
      smokeTask && !smokeTask.abortRequested && smokeTask.state.status !== "terminal",
    );
    // W3-RQ2-P2-03: Share CAS-safe orphan smoke-phase healing with direct GET /api/conversations/:id/forge
    if (state.phase === "smoke" && !turnRunning && !smokeRunning) {
      const healReason = state.reason || "Sandbox verification was interrupted; open the builder to retry or discard.";
      const expectedSmoke = state.currentSmoke;
      await studio.harness.commit(async (tx) => {
        const doc = await tx.doc(ForgeDoc, conversation.id);
        if (doc.phase !== "smoke" || doc.currentSmoke !== expectedSmoke) return;
        doc.phase = "review";
        delete doc.currentSmoke;
        if (!doc.reason) doc.reason = healReason;
      }, BG).catch(() => undefined);
      const healed = (await studio.harness.snapshot(ForgeDoc, conversation.id, BG)) ?? state;
      return { ...healed, working: false };
    }
    return { ...state, working: turnRunning || smokeRunning };
  });
  on("GET", "/api/conversations/:id/forge/attempts", async (request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await requireForge(id!);
    let cursor: Cursor | undefined;
    if (request.query.has("cursor")) {
      try {
        const value = JSON.parse(request.query.get("cursor")!);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("cursor");
        cursor = value as Cursor;
      } catch { throw new HttpError(400, "forge_cursor", "Use the cursor returned by the attempt reader"); }
    }
    const page = await studio.harness.commit((tx) => tx.scanTasks({ conversationId: conversation.id, kind: "raqs.forge-smoke", order: "descending" }, 50, cursor), BG);
    return { attempts: page.items.filter((task) => task.conversationId === conversation.id && task.kind === "raqs.forge-smoke").map((task) => ({ id: Number(task.id), input: task.input, state: task.state, started: task.startedAt ?? null, ended: task.endedAt ?? null })), next: page.next ?? null };
  });
  on("GET", "/api/conversations/:id/forge/revisions", async (request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await requireForge(id!);
    if (!request.query.has("entry")) return { revisions: (await studio.harness.snapshot(ForgeDoc, conversation.id, BG))?.revisions ?? [] };
    const identity = Number(request.query.get("entry"));
    if (!Number.isSafeInteger(identity) || identity <= 0) throw new HttpError(400, "forge_revision", "Select a saved revision entry");
    const entry = await studio.harness.commit((tx) => tx.entry(identity as EntryId), BG);
    if (!entry || entry.conversationId !== conversation.id || entry.kind !== "raqs.forge-revision") throw new HttpError(404, "forge_revision", "That revision is not in this build");
    return { entry: identity, revision: entry.data };
  });
  on("GET", "/api/conversations/:id/forge/edits", async (request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await requireForge(id!);
    const operation = request.query.get("operation");
    if (!operation) return { operations: (await studio.harness.snapshot(ForgeDoc, conversation.id, BG))?.editOperations ?? [] };
    return studio.forge.editOperation(conversation, operation, BG);
  });
  on("GET", "/api/conversations/:id/forge/trials", async (request, { id }) => {
    const conversation = await studio.conversations.conversation(id!);
    await requireForge(id!);
    const state = await studio.harness.snapshot(ForgeDoc, conversation.id, BG);
    // Trial conversations already belong to the durable smoke task. Read that ownership edge instead of keeping
    // a second transcript/result store, including builds made before the product exposed their trial work.
    const run = await studio.harness.commit(async (tx) => {
      const selected = request.query.get("attempt");
      if (selected !== null && (!Number.isSafeInteger(Number(selected)) || Number(selected) <= 0)) throw new HttpError(400, "forge_attempt", "Select a trial attempt id");
      const task = selected === null ? (await tx.scanTasks({ conversationId: conversation.id, kind: "raqs.forge-smoke", order: "descending" }, 1)).items[0] : await tx.task(Number(selected) as TaskId);
      if (!task) return undefined;
      if (task.conversationId !== conversation.id || task.kind !== "raqs.forge-smoke") throw new HttpError(404, "forge_attempt", "That attempt is not in this build");
      return { task, children: (await tx.scanConversations({ ownerTaskId: task.id }, 10)).items };
    }, BG);
    if (!run) return { trials: [] };
    const input = run.task.input as { version?: string; revision?: number; inputHash?: string } | null;
    const version = input?.version;
    const saved = run.task.state.status === "terminal" ? run.task.state.outcome.status === "completed" ? run.task.state.outcome.result : null : (run.task.state.checkpoint as { receipt?: unknown } | null)?.receipt;
    const result = saved as { results?: { passed: boolean; reasons: string }[] } | null;
    const reviewed = result?.results ?? (!input?.inputHash && state?.smoke && state.smoke.version === version ? state.smoke.results : undefined);
    const trials = await Promise.all(run.children.map(async (record, index) => {
      const child = await studio.harness.conversation(record.id, BG);
      const messages = child ? (await child.context(BG)).messages : [];
      const input = messages.find((message) => message.role === "user");
      const task = typeof input?.content === "string" ? input.content : (input?.content ?? []).flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      return { number: index + 1, task, ...judgeTrace(messages), ...(reviewed?.[index] ? { verdict: reviewed[index] } : {}) };
    }));
    return { current: version === state?.draftVersion && (input?.revision === undefined || input.revision === state?.draftRevision), attempt: Number(run.task.id), input: run.task.input, trials };
  });
  on("POST", "/api/conversations/:id/forge/:gate", async (request, { id, gate }) => {
    const body = await readJson(request.raw);
    if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) throw new HttpError(400, "forge_revision", "Read the build and send the revision this action applies to");
    const conversation = await studio.conversations.conversation(id!);
    await requireForge(id!);
    await studio.conversations.refreshAgent(id!, BG);
    const forge = studio.forge;
    switch (gate) {
      case "edit":
        return forge.edit(conversation, body, BG);
      case "confirm":
        return forge.confirmBrief(conversation, body.anyway === true, BG, body.revision);
      case "choose":
        return forge.choose(conversation, String(body.choice ?? ""), BG, body.revision);
      case "approve":
        return forge.approve(conversation, BG, body.revision, body.trial_grants);
      case "changes":
        return forge.requestChanges(conversation, String(body.feedback ?? ""), BG, body.revision);
      case "rebase":
        return forge.rebase(conversation, BG, body.revision);
      case "publish":
        return forge.publish(conversation, BG, body.revision);
      case "cancel":
        await forge.cancel(conversation, BG, body.revision);
        return { cancelled: true };
      default:
        throw new HttpError(404, "gate", `No build step ${gate}`);
    }
  });
  // The page shows the card (what each agent owns and leaves to others, from its node) and its working instructions.
  on("GET", "/api/agents", async () => ({ agents: (await studio.roster.list()).map((entry) => ({ ...card(entry), instructions: entry.definition.instructions })) }));
  // The agent organization: the user's drags apply at once; the version guards against a stale page.
  on("GET", "/api/organization", async () => await studio.engine.organization());
  // What the organization knows, by who reads it, what the Memory Maintainer changed, and confirmed memory proposals (platform design §49.9).
  on("GET", "/api/memory", async () => {
    const [{ entries, card }, { changes }, adoptedProposals, organization, projects] = await Promise.all([
      studio.engine.memoryEntries(),
      studio.engine.memoryChanges(50),
      studio.engine.proposals("adopted").catch(() => []),
      studio.engine.organization(),
      studio.engine.projects(),
    ]);
    const names = new Map<string, string>([...organization.nodes.map((node) => [node.id, node.name] as const), ...projects.map((project) => [project.id, project.name] as const)]);
    const activeVersion = new Map<string, string | null>([["usercard", card.version], ...entries.map((entry) => [entry.id, entry.version] as const)]);
    const proposalHeadline = (item: (typeof adoptedProposals)[number]): string => {
      if (item.asset.kind !== "usercard") return item.asset.name;
      const lines = (content: unknown) => ((content as { lines?: { id: string; text: string }[] } | undefined)?.lines ?? []);
      const before = new Map(lines(item.parent?.content).map((line) => [line.id, line.text]));
      const changed = lines(item.asset.content).filter((line) => before.get(line.id) !== line.text);
      return changed.length === 1 ? changed[0]!.text : item.asset.name;
    };
    const adopted = adoptedProposals
      .filter((item) => item.review !== null && (item.asset.kind === "memory_entry" || item.asset.kind === "usercard"))
      .sort((a, b) => (adoptionTimestampMs(b) ?? b.created * 1000) - (adoptionTimestampMs(a) ?? a.created * 1000))
      .slice(0, 50)
      .map((item) => ({
        id: item.id,
        asset_id: item.asset_id,
        kind: item.asset.kind as "memory_entry" | "usercard",
        headline: proposalHeadline(item),
        rationale: item.rationale,
        created: item.created,
        adopted_at: item.adopted_at ?? null,
        activated_at: item.activated_at ?? null,
        timing_basis: item.timing_basis ?? "legacy_unknown",
        taken_back: item.taken_back?.at ?? null,
        can_take_back: !item.taken_back && activeVersion.get(item.asset_id) === item.candidate_version,
      }));
    return {
      card: card.lines,
      entries: entries.map((entry) => ({ ...entry, readers: readersOf(entry.reader.scope, entry.reader.owner, names).replace(/ \([^)]*\)$/, "") })),
      changes,
      adopted,
    };
  });
  on("POST", "/api/memory/changes/:id/take-back", async (request, { id }) => {
    const body = await readJson(request.raw);
    return await studio.engine.memoryTakeBack(Number(id), typeof body.reason === "string" && body.reason.trim() ? body.reason : "Taken back by the user");
  });
  on("PUT", "/api/agents/:id/model", async (request, { id }) => {
    const body = await readJson(request.raw);
    const chosen = typeof body.provider === "string" && typeof body.modelId === "string" ? { provider: body.provider, modelId: body.modelId, thinking: typeof body.thinking === "string" ? body.thinking : "high" } : null;
    if (!chosen && body.default !== true) throw new HttpError(400, "model", "Name a provider and model, or ask for the default");
    if (chosen) knownProvider(chosen.provider);
    await studio.engine.setAgentModel(id!, chosen);
    const entry = await studio.roster.resolve(id!);
    return entry ? card(entry) : null;
  });
  // Skill files and plugins the user imports or exports by hand.
  const upload = async (request: Request) => {
    const body = await readJson(request.raw);
    if (typeof body.filename !== "string" || typeof body.data !== "string") throw new HttpError(400, "package", "Send the file name and its base64 content");
    return { filename: body.filename, data: body.data, ...(typeof body.mount_on === "string" ? { mount_on: body.mount_on } : {}) };
  };
  on("POST", "/api/packages/skills", async (request) => {
    const installed = await studio.engine.packages("POST", "skills", await upload(request));
    studio.skillHints.nudge();
    return installed;
  });
  on("GET", "/api/packages/skills/:id", async (_request, { id }) => await studio.engine.packages("GET", `skills/${encodeURIComponent(id!)}`));
  // The user's edit of a skill in use: its name, when to use it and its SKILL.md, from the version they read.
  on("PUT", "/api/packages/skills/:id", async (request, { id }) => {
    const body = await readJson(request.raw);
    const fields = ["name", "description", "instructions", "version"] as const;
    if (fields.some((field) => typeof body[field] !== "string")) throw new HttpError(400, "skill", "Send the name, when to use it, the SKILL.md and the version it was edited from");
    const updated = await studio.engine.packages("PUT", `skills/${encodeURIComponent(id!)}`, Object.fromEntries(fields.map((field) => [field, body[field]])) as JsonObject);
    studio.skillHints.nudge();
    return updated;
  });
  // The browser alone receives the authorization link; tokens and PKCE state stay in Studio's private settings.
  on("GET", "/api/connectors/:id/authorization", async (_request, { id }, response) => {
    response.setHeader("Cache-Control", "no-store");
    return await studio.mcp.authStatus(id!);
  });
  on("POST", "/api/connectors/:id/authorize", async (_request, { id }, response) => {
    response.setHeader("Cache-Control", "no-store");
    return await studio.mcp.authorize(id!);
  });
  on("POST", "/api/connectors/:id/sign-out", async (_request, { id }) => await studio.mcp.signOut(id!));
  on("GET", "/api/connectors/oauth/callback", async (request, _params, response) => {
    let success = false;
    try { await studio.mcp.finishAuthorization(request.query); success = true; } catch { /* Never render callback parameters or authorization-server errors. */ }
    response.writeHead(success ? 200 : 400, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": STUDIO_HTML_CSP,
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    }).end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connector sign-in</title><body><main><h1>${success ? "Sign-in saved" : "Sign-in was not completed"}</h1><p>${success ? "Return to Plugins to continue your work. You can close this tab." : "Start again from Plugins. This sign-in may have expired or already been used."}</p><a href="/agents?tab=plugins">Return to Plugins</a></main></body></html>`);
  });
  on("GET", "/api/packages/plugins", async () => await studio.engine.packages("GET", "plugins"));
  on("GET", "/api/packages/plugins/:id/versions", async (_request, { id }) =>
    await studio.engine.assetHistory(id!));
  on("GET", "/api/packages/plugins/:ref/download", async (_request, { ref }) =>
    await studio.engine.packages("GET", `plugins/${encodeURIComponent(ref!)}/download`));
  on("GET", "/api/packages/plugins/:id/current-export", async (_request, { id }) =>
    await studio.engine.packages("GET", `plugins/${encodeURIComponent(id!)}/current-export`));
  on("GET", "/api/packages/plugins/:id/rollback/:version", async (request, { id, version }) =>
    await studio.engine.packages("GET", `plugins/${encodeURIComponent(id!)}/rollback/${encodeURIComponent(version!)}${new URL(request.raw.url!, "http://localhost").search}`));
  on("POST", "/api/packages/plugins/:id/rollback", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.version !== "string" || !body.version.trim()) throw new HttpError(400, "rollback", "Name the plugin version to roll back to");
    const extra = {
      ...(body.plugin_use_upstream !== undefined ? { plugin_use_upstream: body.plugin_use_upstream } : {}),
      ...(body.plugin_resolution !== undefined ? { plugin_resolution: body.plugin_resolution } : {}),
    } as JsonObject;
    const result = await studio.engine.rollbackAsset(
      id!,
      body.version.trim(),
      typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Rolled back by the user",
      extra,
    );
    const plugins = ((await studio.engine.packages("GET", "plugins")) as { plugins?: { id: string; mcp?: { id: string }[] }[] }).plugins ?? [];
    const matched = plugins.find((item) => item.id === id);
    if (matched?.mcp?.length) await studio.mcp.stop(matched.mcp.map((s) => s.id));
    studio.skillHints.nudge();
    return result;
  });
  on("POST", "/api/packages/plugins/:id/publish", async (request, { id }) => {
    const result = await studio.engine.packages("POST", `plugins/${encodeURIComponent(id!)}/publish`, (await readJson(request.raw)) as JsonObject);
    studio.skillHints.nudge();
    return result;
  });
  on("POST", "/api/packages/plugins/preview", async (request) => await studio.engine.packages("POST", "plugins/preview", await upload(request)));
  // A plugin's settings (credentials among them) come with the install, are checked against what it asks for before
  // anything changes, and are kept by Studio for its MCP servers, never by the engine (platform design §56).
  on("POST", "/api/packages/plugins", async (request) => {
    const body = await readJson(request.raw);
    if (typeof body.filename !== "string" || typeof body.data !== "string") throw new HttpError(400, "package", "Send the file name and its base64 content");
    const file = { filename: body.filename, data: body.data };
    const given = (body.config && typeof body.config === "object" ? body.config : {}) as Record<string, unknown>;
    const asked = ((await studio.engine.packages("POST", "plugins/preview", file)) as { user_config?: Record<string, { required?: boolean }> }).user_config ?? {};
    const missing = Object.entries(asked).filter(([key, spec]) => spec.required !== false && (typeof given[key] !== "string" || !String(given[key]).trim())).map(([key]) => key);
    if (missing.length) throw new HttpError(400, "plugin_settings", `The plugin needs these settings: ${missing.join(", ")}`);
    const installed = (await studio.engine.packages("POST", "plugins", { ...file, ...(body.resolution !== undefined ? { resolution: body.resolution } : {}) } as JsonObject)) as JsonObject & { id: string; mcp?: { id: string }[] };
    studio.pluginSettings.set(installed.id, Object.fromEntries(Object.keys(asked).filter((key) => typeof given[key] === "string").map((key) => [key, String(given[key])])));
    // A reinstall's servers start again with what it brings now.
    await studio.mcp.stop((installed.mcp ?? []).map((server) => server.id));
    studio.skillHints.nudge();
    return installed;
  });
  // A plugin's settings changed after its install, such as Tonghuashun's key entered on the Data page (§190): only
  // settings the plugin asks for, each a non-empty text or null to remove it, kept by Studio and never echoed. Its MCP
  // servers start again with them.
  on("PUT", "/api/packages/plugins/:id/settings", async (request, { id }) => {
    const body = await readJson(request.raw);
    const given = body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? (body.settings as Record<string, unknown>) : undefined;
    if (!given || !Object.keys(given).length) throw new HttpError(400, "plugin_settings", "Send the settings to change");
    const plugins = ((await studio.engine.packages("GET", "plugins")) as { plugins?: { id: string; user_config?: Record<string, unknown>; mcp?: { id: string }[] }[] }).plugins ?? [];
    const plugin = plugins.find((item) => item.id === id);
    if (!plugin) throw new HttpError(404, "plugin_missing", "No installed plugin has this id; install it on the Plugins page first");
    const unknown = Object.keys(given).filter((key) => !Object.hasOwn(plugin.user_config ?? {}, key));
    if (unknown.length) throw new HttpError(400, "plugin_settings", `The plugin does not ask for: ${unknown.join(", ")}`);
    if (Object.values(given).some((value) => value !== null && (typeof value !== "string" || !value.trim()))) throw new HttpError(400, "plugin_settings", "Each setting is a non-empty text, or null to remove it");
    const values = { ...studio.pluginSettings.of(plugin.id) };
    for (const [key, value] of Object.entries(given)) {
      if (value === null) delete values[key];
      else values[key] = (value as string).trim();
    }
    studio.pluginSettings.set(plugin.id, values);
    await studio.mcp.stop((plugin.mcp ?? []).map((server) => server.id));
    return { saved: Object.keys(given).filter((key) => given[key] !== null).sort(), removed: Object.keys(given).filter((key) => given[key] === null).sort() };
  });
  on("POST", "/api/packages/plugins/export", async (request) => await studio.engine.packages("POST", "plugins/export", (await readJson(request.raw)) as JsonObject));
  on("DELETE", "/api/packages/plugins/:id", async (_request, { id }) => {
    const result = (await studio.engine.packages("DELETE", `plugins/${encodeURIComponent(id!)}`)) as JsonObject & { connectors?: string[] };
    await studio.mcp.stop(result.connectors ?? []);
    for (const connector of result.connectors ?? []) studio.mcp.authorization.clear(connector);
    studio.pluginSettings.remove(id!);
    return result;
  });
  on("PUT", "/api/organization", async (request) => {
    const body = await readJson(request.raw);
    if (!body.tree || typeof body.tree !== "object") throw new HttpError(400, "organization", "Send the whole tree");
    const version = typeof body.parent_version === "string" ? body.parent_version : null;
    return await studio.engine.editOrganization(body.tree as never, version, typeof body.reason === "string" && body.reason.trim() ? body.reason : "Changed by the user");
  });
  // The user asks for a coordinator's routing to be restated in its homes (platform design §55.2): a learning study
  // whose candidates wait on the Agents page, decided together.
  on("POST", "/api/organization/nodes/:node/restate", async (_request, { node }) => {
    const study = await studio.curator.restate(node!);
    if (!study) throw new HttpError(409, "restate", "This agent has no routing to restate");
    return { study_id: study };
  });
  // Versions, rollback and retirement of any adopted asset; work already running keeps its version.
  on("GET", "/api/assets/:id", async (_request, { id }) => await studio.engine.assetHistory(id!));
  on("POST", "/api/assets/:id/rollback", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.version !== "string") throw new HttpError(400, "rollback", "Name the version to return to");
    const plugin = { ...(body.plugin_use_upstream !== undefined ? { plugin_use_upstream: body.plugin_use_upstream } : {}),
      ...(body.plugin_resolution !== undefined ? { plugin_resolution: body.plugin_resolution } : {}) } as JsonObject;
    return await studio.engine.rollbackAsset(id!, body.version, typeof body.reason === "string" && body.reason.trim() ? body.reason : "Rolled back by the user", plugin);
  });
  on("POST", "/api/proposals/:id/take-back", async (request, { id }) => {
    const body = await readJson(request.raw);
    return await studio.engine.takeBack(id!, typeof body.reason === "string" && body.reason.trim() ? body.reason : "Taken back by the user");
  });
  on("POST", "/api/assets/:id/retire", async (request, { id }) => {
    const body = await readJson(request.raw);
    return await studio.engine.retireAsset(id!, typeof body.reason === "string" && body.reason.trim() ? body.reason : "Retired by the user");
  });
  /** The user's conversations, archived ones included, by id: the titles they know them by. */
  // A comparison that does not line up yet is being measured, waits its turn, or failed with a reason.
  const comparing = (proposal: string) => {
    const failed = studio.tracking.comparisonFailure(proposal);
    return failed ? { failed } : { measuring: studio.tracking.comparing === proposal };
  };
  // Where each version came from, the conversations among its sources by the titles the user knows them by; one the
  // user no longer has keeps the title it was captured with and no link.
  // What one version did in work since: shown, read or loaded, on which agents, and how it was judged.
  on("GET", "/api/assets/:id/usage", async (request, { id }) => await studio.engine.workFactsOf(id!, request.query.get("version") ?? undefined));
  on("GET", "/api/assets/:id/lineage", async (_request, { id }) => {
    const lineage = await studio.engine.assetLineage(id!);
    const titles = await conversationTitles();
    return { ...lineage, sources: lineage.sources.map((source) => (source.kind === "conversation" ? { ...source, title: titles.get(source.ref) ?? source.title, user: titles.has(source.ref) } : source)) };
  });
  // Learned candidates: an independent review, then the user's decision.
  /** For a candidate a learning study made: what the user already took back or declined for the same problem, so a
   * near-twin of it reads with its history (94, after G2 on r45: a new data-check member followed the one taken back). */
  const followed = async (): Promise<(source: string) => { name: string; how: "taken back" | "declined"; reason: string }[]> => {
    const curator = await studio.harness.snapshot(CuratorDoc, BG);
    const [adopted, rejected] = await Promise.all([studio.engine.proposals("adopted").catch(() => []), studio.engine.proposals("rejected").catch(() => [])]);
    const earlier = [
      ...adopted.filter((item) => item.taken_back && proposedByLearning(item)).map((item) => ({ source: item.source, name: item.asset.name, how: "taken back" as const, reason: item.taken_back!.reason })),
      ...rejected.filter((item) => item.source.startsWith("study-")).map((item) => ({ source: item.source, name: item.asset.name, how: "declined" as const, reason: item.declined_reason ?? "" })),
    ];
    return (source) => {
      const mechanism = studiedMechanism(curator, source);
      const studies = new Set((curator?.mechanisms?.[mechanism ?? ""]?.attempts ?? []).map((attempt) => attempt.study).filter((study) => study !== source));
      return earlier.filter((item) => studies.has(item.source)).map(({ name, how, reason }) => ({ name, how, reason }));
    };
  };
  on("GET", "/api/proposals", async (request) => {
    const state = new URL(request.raw.url ?? "/", "http://local").searchParams.get("state") ?? "draft";
    if (!["draft", "adopted", "rejected", "superseded"].includes(state)) throw new HttpError(400, "state", "draft, adopted, rejected or superseded");
    if (state === "draft") studio.checks.nudge();
    // Where each candidate was learned from, by the title the user knows the conversation by.
    const titles = await conversationTitles();
    const follows = state === "draft" ? await followed() : () => [];
    // A package revised in shadow is measured, never offered (§302).
    const proposals = (await studio.engine.proposals(state as "draft")).filter((item) => !item.joint?.shadow).map((item) => ({
      ...item,
      learned_from: sourcesTitled(item.learned_from ?? [], titles),
      ...(item.comparison && !item.comparison.current ? { comparison: { ...item.comparison, ...comparing(item.id) } } : {}),
      ...(follows(item.source).length ? { follows: follows(item.source) } : {}),
    }));
    return { proposals };
  });
  on("POST", "/api/proposals/:id/review", async (_request, { id }) => {
    const proposal = (await studio.engine.proposals("draft")).find((item) => item.id === id);
    if (!proposal) throw new HttpError(404, "proposal", `No draft proposal ${id}`);
    return await studio.checks.review(proposal);
  });
  // A waiting next version measured again under the strategy's rules in force (rules changed, or measured before
  // next versions were measured on the test).
  // Comparisons are measured in the background; asking again after a failure gives fresh attempts.
  on("POST", "/api/proposals/:id/compare", async (_request, { id }) => {
    studio.tracking.compare(id!);
    return { queued: true };
  });
  // Kept as a strategy of its own, adopted at once, beside the strategy it would have improved.
  on("POST", "/api/proposals/:id/separate", async (request, { id }) => {
    const body = await readJson(request.raw);
    const proposal = (await studio.engine.proposals("draft")).find((item) => item.id === id);
    if (!proposal) throw new HttpError(404, "proposal", `No draft proposal ${id}`);
    const review = proposal.reviews.at(-1);
    if (!review) throw new HttpError(409, "review", "The platform is still checking this candidate");
    const receipt = review.passed
      ? review.artifact_id
      : await studio.engine.reviewProposal(id!, { reviewer: "the user", findings: [{ aspect: "decision", verdict: "kept separately", reasons: "Kept as a strategy of its own by the user after reading the platform's notes" }], passed: true });
    return await studio.engine.keepSeparately(id!, receipt, typeof body.name === "string" ? body.name : undefined);
  });
  // Part of a package (§303): what the user keeps is judged again before it is offered; the rest is declined.
  on("POST", "/api/proposals/:id/split", async (request, { id }) => {
    const body = await readJson(request.raw);
    const keep = Array.isArray(body.keep) ? body.keep.filter((item: unknown): item is string => typeof item === "string") : [];
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!keep.length || !reason) throw new HttpError(400, "split", "Name the candidates to keep and why the rest are left out");
    return { joint: await studio.engine.splitPackage(id!, keep, reason) };
  });
  const assertValidBackfillSource = async (proposal: Awaited<ReturnType<typeof studio.engine.proposals>>[number]) => {
    const check = await verifyBackfillProposalSource(studio.harness, proposal, BG);
    if (!check.valid) {
      throw new HttpError(
        409,
        "stale_source",
        `Cannot adopt this memory candidate because its originating turn is no longer valid (${check.reason}). Decline it and state the rule anew if you still want it.`,
      );
    }
    if (!check.isBackfill) return { exposures: [], expectedSourceEpochs: undefined as Record<string, number> | undefined };
    const seenPairs = new Map<string, string>();
    for (const exp of check.exposures) {
      if (!seenPairs.has(exp.conversation)) seenPairs.set(exp.conversation, exp.localKey);
    }
    const expectedSourceEpochs: Record<string, number> = {};
    for (const [engineConvKey, localKey] of seenPairs) {
      // Flush any post-crash unapplied Harness invalidation before reading the authoritative Engine source_epoch.
      await studio.conversations.reconcileConversationFence(localKey, BG);
      const fence = await studio.engine.getConversationFence(engineConvKey);
      expectedSourceEpochs[engineConvKey] = fence.source_epoch;
    }
    // Re-verify Harness state after fence read so no revert slipped in between verify and getConversationFence.
    const recheck = await verifyBackfillProposalSource(studio.harness, proposal, BG);
    if (!recheck.valid) {
      throw new HttpError(
        409,
        "stale_source",
        `Cannot adopt this memory candidate because its originating turn is no longer valid (${recheck.reason}). Decline it and state the rule anew if you still want it.`,
      );
    }
    return { exposures: recheck.isBackfill ? recheck.exposures : [], expectedSourceEpochs };
  };
  const linkAdoptedBackfillExposures = async (
    exposures: { convId: ConversationId; localKey: string; conversation: string; root: string; memoryId: string; text: string }[],
  ) => {
    if (!exposures.length) return;
    // Replay durable Engine exposure receipts first (crash-safe & carries exact version + content_digest).
    const localKeys = [...new Set(exposures.map((e) => e.localKey))];
    let replayed = 0;
    for (const localKey of localKeys) {
      replayed += await replayPendingExposureReceipts(studio.engine, studio.harness, BG, localKey);
    }
    if (replayed === 0) {
      for (const exposure of exposures) {
        await recordMemoryExposure(studio.harness, exposure.convId, BG, {
          root: exposure.root,
          directIds: [exposure.memoryId],
          known: [{ id: exposure.memoryId, text: exposure.text }],
        });
      }
    }
  };
  const mapAdoptFenceError = (error: unknown): never => {
    if (
      error instanceof EngineError &&
      (error.code === "stale_source" ||
        error.code === "memory_source_epoch_changed" ||
        error.code === "fence_pending_transitions")
    ) {
      throw new HttpError(409, "stale_source", error.detail);
    }
    throw error;
  };
  on("POST", "/api/proposals/decide-together", async (request) => {
    const body = await readJson(request.raw);
    if (!Array.isArray(body.decisions) || !body.decisions.length || body.decisions.length > 20) throw new HttpError(400, "decision_group", "Choose between 1 and 20 candidates");
    const drafts = await studio.engine.proposals("draft");
    const selected: {
      proposal: (typeof drafts)[number];
      item: Record<string, unknown>;
      exposures: { convId: ConversationId; localKey: string; conversation: string; root: string; memoryId: string; text: string }[];
      expectedSourceEpochs?: Record<string, number>;
    }[] = [];
    for (const item of body.decisions) {
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.proposal_id !== "string") throw new HttpError(400, "decision_group", "Each selected candidate needs its identity");
      const proposal = drafts.find((entry) => entry.id === item.proposal_id);
      if (!proposal) throw new HttpError(409, "proposal", "A selected candidate is no longer waiting; refresh before deciding");
      const review = proposal.reviews.at(-1);
      if (!review) throw new HttpError(409, "review", "The platform is still checking a selected candidate");
      const { exposures, expectedSourceEpochs } = await assertValidBackfillSource(proposal);
      selected.push({ proposal, item: item as Record<string, unknown>, exposures, expectedSourceEpochs });
    }
    const decisions: { proposal_id: string; review_ref: string; mount_on: string[]; grant?: string[]; expected_source_epochs?: Record<string, number> }[] = [];
    for (const { proposal, item, expectedSourceEpochs } of selected) {
      const review = proposal.reviews.at(-1)!;
      const receipt = review.passed ? review.artifact_id : await studio.engine.reviewProposal(proposal.id, { reviewer: "the user", findings: [{ aspect: "decision", verdict: "adopted", reasons: "Included by the user in a grouped adoption after reading the platform's notes" }], passed: true });
      decisions.push({
        proposal_id: proposal.id,
        review_ref: receipt,
        mount_on: Array.isArray(item.mount_on) ? item.mount_on.filter((node: unknown): node is string => typeof node === "string") : [],
        // The capabilities the user ticked for a member adopted with its pair.
        ...(Array.isArray(item.grant) ? { grant: item.grant.filter((capability: unknown): capability is string => typeof capability === "string") } : {}),
        ...(expectedSourceEpochs ? { expected_source_epochs: expectedSourceEpochs } : {}),
      });
    }
    const decided = await studio.engine.decideTogether(decisions).catch(mapAdoptFenceError);
    await linkAdoptedBackfillExposures(selected.flatMap((entry) => entry.exposures));
    studio.skillHints.nudge();
    return decided;
  });
  on("POST", "/api/proposals/:id/edit", async (request, { id }) => {
    const body = await readJson(request.raw);
    const proposal = (await studio.engine.proposals("draft")).find((item) => item.id === id);
    if (!proposal) throw new HttpError(404, "proposal", `No draft proposal ${id}`);
    const kind = proposal.asset.kind;
    if (!["skill", "playbook", "agent"].includes(kind)) {
      throw new HttpError(400, "proposal_edit", `Inline editing is supported for skill, playbook and agent proposals (not ${kind})`);
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : proposal.asset.name;
    const scope = typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : proposal.asset.scope;
    const instructions = typeof body.instructions === "string" ? body.instructions.trim() : undefined;
    if (instructions !== undefined && (instructions.length < 10 || instructions.length > 12_000)) {
      throw new HttpError(400, "proposal_edit", "Instructions must be between 10 and 12000 characters");
    }
    if (proposal.standing === "preparing") throw new HttpError(409, "review", "Wait for the current candidate's checks before editing");
    const role = body.role && typeof body.role === "object" && !Array.isArray(body.role) ? body.role as { owns: string[]; notOwns: string[] } : undefined;
    return await studio.extensions.editProposal(proposal, { name, scope, instructions, role });
  });
  on("POST", "/api/proposals/:id/decide", async (request, { id }) => {
    const body = await readJson(request.raw);
    const proposal = (await studio.engine.proposals("draft")).find((item) => item.id === id);
    if (!proposal) throw new HttpError(404, "proposal", `No draft proposal ${id}`);
    if (body.approve === true) {
      const { exposures, expectedSourceEpochs } = await assertValidBackfillSource(proposal);
      // A new skill can be placed on chosen agents as it is adopted.
      const mountOn = Array.isArray(body.mount_on) ? body.mount_on.filter((item: unknown): item is string => typeof item === "string") : [];
      // The capabilities the user ticked for an agent; all it asks for when none are sent.
      const grant = Array.isArray(body.grant) ? body.grant.filter((item: unknown): item is string => typeof item === "string") : undefined;
      const review = proposal.reviews.at(-1);
      if (!review) throw new HttpError(409, "review", "The platform is still checking this candidate");
      if (review.passed) {
        const adopted = await studio.engine.decideProposal(id!, review.artifact_id, true, mountOn, "", grant, expectedSourceEpochs).catch(mapAdoptFenceError);
        await linkAdoptedBackfillExposures(exposures);
        studio.skillHints.nudge();
        return adopted;
      }
      // Not offered by the platform's checks, adopted anyway: the user's own call, on record as theirs.
      const receipt = await studio.engine.reviewProposal(id!, { reviewer: "the user", findings: [{ aspect: "decision", verdict: "adopted", reasons: "Adopted by the user after reading the platform's notes" }], passed: true });
      const adopted = await studio.engine.decideProposal(id!, receipt, true, mountOn, "", grant, expectedSourceEpochs).catch(mapAdoptFenceError);
      await linkAdoptedBackfillExposures(exposures);
      studio.skillHints.nudge();
      return adopted;
    }
    // Declining needs no review of its own: the user's decision is recorded as one, with their reason, which the next
    // learning study for the asset reads.
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 600) : "";
    const receipt = await studio.engine.reviewProposal(id!, { reviewer: "the user", findings: [{ aspect: "decision", verdict: "declined", reasons: reason || "Declined by the user" }], passed: false });
    return await studio.engine.decideProposal(id!, receipt, false, [], reason);
  });
  on("GET", "/api/files/content", async (request) => {
    const path = studio.files.path(request.query.get("path") ?? "");
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[path] ?? [];
    const rawText = studio.files.read(path);
    const heldMap = await studio.engine.fileHolders();
    const h = holders(path, heldMap);
    const withdrawnCache: WithdrawnLookupCache = new Map();
    const safeHeld = await scrubFileHoldersFor(h.held, withdrawnCache);
    // W3-RQ3-P1-10 / W3-RQ4-P1-02: Sanitize agent-written & `.raqs-outputs/` files against both literal
    // withdrawn entries AND carrier-output/unit derived taint (blocking paraphrased withdrawn secrets).
    let text = rawText;
    if (text !== null) {
      const sanitized = await sanitizeWorkspaceFile(path, text, history, h.held, withdrawnCache);
      text = sanitized.safeText;
    }
    return { path, text, versions: [...history].reverse(), ...h, held: safeHeld };
  });
  /** A file an agent created is its output; frozen .raqs-versions snapshots and private .raqs-work folders are never user-editable. */
  const yours = async (path: string) => {
    if (isFileVersionPath(path)) throw new HttpError(409, "frozen_file", "This is an immutable file snapshot; add a copy to your Library to edit your own copy");
    if (isWorkFilePath(path)) throw new HttpError(409, "agent_document", "This file belongs to a Work's working folder; add a copy to your Library to edit your own copy");
    const created = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[path]?.[0];
    if (created?.by === "agent") throw new HttpError(409, "agent_document", "An agent wrote this document: ask the agent to change it, or add it to your Library to edit your own copy");
  };
  on("POST", "/api/files/restore", async (request) => {
    const body = await readJson(request.raw);
    if (typeof body.path !== "string" || !(typeof body.sha === "string" || body.sha === null)) throw new HttpError(400, "restore", "Name a path and a stored version");
    const path = studio.files.path(body.path);
    await yours(path);
    const sha = body.sha as string | null;
    const before = studio.files.put(path, sha);
    await studio.harness.commit((tx) => WorkspaceFiles.record(tx, path, { sha, before, at: Date.now(), by: "user" }), BG);
    return { path, restored: sha };
  });
  // The user's own notes: written and edited here; each save is a version to restore.
  on("POST", "/api/files/save", async (request) => {
    const body = await readJson(request.raw);
    if (typeof body.path !== "string" || typeof body.text !== "string" || body.text.length > 500_000) throw new HttpError(400, "save", "Name a note and its text");
    const path = studio.files.path(body.path);
    await yours(path);
    const before = studio.files.capture(path);
    const sha = studio.files.store(body.text);
    studio.files.put(path, sha);
    if (sha !== before) await studio.harness.commit((tx) => WorkspaceFiles.record(tx, path, { sha, before, at: Date.now(), by: "user" }), BG);
    return { path };
  });
  /** A copy of an output in the user's Library: in its project's folder, or the Library's own; it names where it came
   * from, so a copy is never taken for the user's independent material. */
  const addToLibrary = async (title: string, text: string, project: string | null, from: string, label: string) => {
    const folder = project ? `${projectFolder(project)}/notes` : "library";
    const slug = title.replace(/[\\/:*?"<>|#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Artifact";
    let path = studio.files.path(`${folder}/${slug}.md`);
    for (let n = 2; studio.files.read(path) !== null; n++) path = studio.files.path(`${folder}/${slug} (${n}).md`);
    const content = `# ${title}\n\n> Copied from the ${label} on ${new Date().toISOString().slice(0, 10)}; your copy to edit. The original stays in Artifacts.\n\n${text.trim()}\n`;
    const sha = studio.files.store(content);
    studio.files.put(path, sha);
    await studio.harness.commit((tx) => WorkspaceFiles.record(tx, path, { sha, before: null, at: Date.now(), by: "user", from }), BG);
    return { path };
  };
  // An agent's document, from its note page, as a copy of the user's own.
  on("POST", "/api/files/library", async (request) => {
    const body = await readJson(request.raw);
    if (typeof body.path !== "string") throw new HttpError(400, "library", "Name the document to copy");
    const path = studio.files.path(body.path);
    const rawText = studio.files.read(path);
    if (rawText === null) throw new HttpError(404, "missing", "There is no document at that path");
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[path] ?? [];
    const heldMap = await studio.engine.fileHolders();
    const h = holders(path, heldMap);
    // W3-RQ4-P1-02: Sanitize/block withdrawn or tainted agent/output files BEFORE copying to user-owned library/
    // so POST /api/files/library can NEVER launder withdrawn secrets into unsanitized user files.
    const { safeText, carrier, tainted } = await sanitizeWorkspaceFile(path, rawText, history, h.held);
    const rawTitle = /^#{1,3}\s+(.+)$/m.exec(rawText)?.[1]?.trim() || path.split("/").at(-1)!.replace(/\.md$/i, "");
    const safeTitle =
      /^#{1,3}\s+(.+)$/m.exec(safeText)?.[1]?.trim() ||
      (tainted ? path.split("/").at(-1)!.replace(/\.md$/i, "") : rawTitle);
    const project = /^projects\/([^/]+)\//.exec(path)?.[1] ?? null;
    const bodyForLib = safeText.replace(/^#{1,3}\s+.+\n+/, "");
    return await addToLibrary(safeTitle, bodyForLib, project, carrier?.id ?? path, `document “${safeTitle}”`);
  });
  on("POST", "/api/outputs/:id/library", async (_request, { id }) => {
    const output = await studio.engine.output(id!);
    const ownerConv = output.conversation ? conversationId(output.conversation) : undefined;
    const san = ownerConv !== undefined ? await loadFailClosedSanitization(ownerConv) : undefined;
    const { scrub, derivedTainted } = outputSanitizerFor(san, output);
    const safeTitle = scrub(output.title, derivedTainted);
    const safeBody = scrub(studio.extensions.outputs.body(output), derivedTainted);
    // A table, data or code is copied as it is, its source in the copy's history; Markdown gets the copied-from line (§58.6).
    if (output.body && formatOf(output.body) !== "markdown") {
      const folder = output.projects[0] ? `${projectFolder(output.projects[0])}/notes` : "library";
      const name = output.body.split("/").at(-1)!;
      const dot = name.lastIndexOf(".");
      let path = studio.files.path(`${folder}/${name}`);
      for (let n = 2; studio.files.read(path) !== null; n++) path = studio.files.path(`${folder}/${name.slice(0, dot)} (${n})${name.slice(dot)}`);
      const sha = studio.files.store(safeBody);
      studio.files.put(path, sha);
      await studio.harness.commit((tx) => WorkspaceFiles.record(tx, path, { sha, before: null, at: Date.now(), by: "user", from: output.id }), BG);
      return { path };
    }
    return await addToLibrary(safeTitle, safeBody, output.projects[0] ?? null, output.id, `artifact “${safeTitle}”`);
  });
  on("POST", "/api/call/:name", async (request, { name }) => {
    const body = await readJson(request.raw);
    const args = (body.arguments ?? {}) as JsonObject;
    const callId = `ui/${randomBytes(9).toString("hex")}`;
    // The user's own download from a page goes with the keys they set (§190).
    const result = await studio.engine.call(name!, args, { kind: "workspace" }, callId, { ui: true }, undefined, DATA_TOOLS.has(name!) ? dataSecrets(studio.pluginSettings) : undefined);
    return { result };
  });
  // Every strategy's automatic research at a glance: what the strategies list and its conversation say about it.
  on("GET", "/api/improvement", async () => ({ loops: await studio.engine.improvementLoops() }));
  // A strategy's automatic research: the user starts it with a goal and budget, adjusts it, pauses, finishes or stops it,
  // and alone changes the strategy's rules.
  on("GET", "/api/strategies/:id/improvement", async (_request, { id }) => ({ loop: await studio.engine.improvementStatus(id!) }));
  on("GET", "/api/strategies/:id/improvement/draft", async (_request, { id }) => ({ draft: await studio.engine.improvementDraft(id!) }));
  on("GET", "/api/strategies/:id/improvement/campaigns/:campaign", async (_request, { id, campaign }) => ({ campaign: await studio.engine.improvementCampaign(id!, campaign!) }));
  on("POST", "/api/strategies/:id/improvement", async (request, { id }) => {
    const body = await readJson(request.raw);
    const loop = await studio.engine.startImprovement(id!, { settings: body.settings as JsonObject | undefined, changes: body.changes as JsonObject | undefined, reason: typeof body.reason === "string" ? body.reason : undefined });
    studio.improvement.nudge();
    return { loop };
  });
  // Automatic research on a question (§43.9), started from its draft card; its progress reads like a strategy's, by
  // the line's id.
  on("POST", "/api/improvement/lines", async (request) => {
    const body = await readJson(request.raw);
    if (!body.request || typeof body.request !== "object") throw new HttpError(400, "improvement", "Send the draft's request");
    const loop = await studio.engine.startQuestion({ ...(body.request as JsonObject), ...(body.settings && typeof body.settings === "object" ? { settings: body.settings as JsonObject } : {}) });
    studio.improvement.nudge();
    return { loop };
  });
  on("POST", "/api/strategies/:id/improvement/finish", async (_request, { id }) => {
    const loop = await studio.engine.finishImprovement(id!);
    studio.improvement.nudge();
    return { loop };
  });
  on("PUT", "/api/strategies/:id/improvement/settings", async (request, { id }) => {
    const body = await readJson(request.raw);
    const loop = await studio.engine.configureImprovement(id!, body as JsonObject);
    studio.improvement.nudge();
    return { loop };
  });
  // How a strategy is measured: only the user changes it, and every figure of it is measured again under the change.
  on("GET", "/api/strategies/:id/rules", async (_request, { id }) => ({ rules: await studio.engine.strategyRules(id!) }));
  on("PUT", "/api/strategies/:id/rules", async (request, { id }) => {
    const body = await readJson(request.raw);
    if (typeof body.reason !== "string" || typeof body.changes !== "object" || body.changes === null) throw new HttpError(400, "rules", "Name the changes and why");
    const rules = await studio.engine.changeStrategyRules(id!, { changes: body.changes as JsonObject, reason: body.reason });
    studio.tracking.retry(id!);
    return { rules };
  });
  // Adopted strategies and how each has done since its research; measuring on demand when newer data exists.
  // Each strategy with how it has done since its research, and why newer days could not be measured when that kept failing.
  on("GET", "/api/strategies/tracking", async () => ({
    strategies: (await studio.engine.strategiesTracking()).map((item) => {
      const failed = studio.tracking.failure(item.strategy);
      return failed ? { ...item, failed } : item;
    }),
  }));
  on("POST", "/api/strategies/:id/track", async (_request, { id }) => {
    studio.tracking.retry(id!);
    return await studio.engine.trackStrategy(id!);
  });
  on("POST", "/api/resources", async (request, _params, response) => {
    const upstream = await studio.engine.forward("POST", "/v1/resources", pick(request.raw.headers), request.raw);
    const status = upstream.statusCode ?? 502;
    if (status === 200) {
      response.writeHead(status, { "content-type": upstream.headers["content-type"] ?? "application/json" });
      upstream.on("end", () => (studio.summaries.nudge(), studio.figureNotes.nudge()));
      upstream.pipe(response);
      return;
    }
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      upstream.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      upstream.on("end", () => resolve());
      upstream.on("error", reject);
    });
    let detail: unknown;
    try { detail = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { detail = undefined; }
    const body = detail && typeof detail === "object" ? detail as { code?: unknown; message?: unknown; detail?: unknown } : {};
    const message = typeof body.message === "string" ? body.message : typeof body.detail === "string" ? body.detail : `Resource request failed (${status})`;
    const code = typeof body.code === "string" ? body.code : `resource_${status}`;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ code, message }));
  });
  // A source's kept original as it was uploaded (§161): its own type, shown inline; the engine's refusal when none was kept.
  on("GET", "/api/resources/:id/original", async (request, { id }, response) => {
    const revision = request.query.get("revision");
    const upstream = await studio.engine.forward("GET", `/v1/resources/${encodeURIComponent(id!)}/original${revision ? `?revision=${encodeURIComponent(revision)}` : ""}`, {});
    response.writeHead(upstream.statusCode === 200 ? 200 : upstream.statusCode === 422 || upstream.statusCode === 409 ? 404 : upstream.statusCode ?? 502, {
      "content-type": upstream.headers["content-type"] ?? "application/octet-stream",
      ...(upstream.headers["content-disposition"] ? { "content-disposition": upstream.headers["content-disposition"] } : {}),
    });
    upstream.pipe(response);
  });
  on("GET", "/api/charts/:artifact", async (_request, { artifact }, response) => {
    const upstream = await studio.engine.forward("GET", `/v1/charts/${encodeURIComponent(artifact!)}`, {});
    response.writeHead(upstream.statusCode ?? 502, { "content-type": upstream.headers["content-type"] ?? "image/png" });
    upstream.pipe(response);
  });

  on("GET", "/api/auth", async () => {
    const list = await providers(studio);
    const activeProvider = studio.settings.model.provider;
    const ready =
      activeProvider === "local"
        ? Boolean(studio.models.getProvider("local"))
        : Boolean(await studio.models.checkAuth(activeProvider).catch(() => undefined));
    return {
      providers: list,
      model: studio.settings.model,
      ready,
      documents: studio.settings.documents,
      evaluator: studio.settings.evaluator,
      fallback: studio.settings.fallback ?? null,
    };
  });
  on("POST", "/api/auth/:provider/login", async (request, { provider }) => {
    knownProvider(provider!);
    const body = await readJson(request.raw);
    return studio.logins.start(provider!, body.type === "api_key" ? "api_key" : "oauth");
  });
  on("GET", "/api/auth/:provider", async (_request, { provider }) => studio.logins.state(knownProvider(provider!)));
  on("POST", "/api/auth/:provider/answer", async (request, { provider }) => {
    const body = await readJson(request.raw);
    if (typeof body.prompt !== "number" || typeof body.value !== "string") throw new HttpError(400, "answer", "Answer one prompt");
    return studio.logins.answer(knownProvider(provider!), body.prompt, body.value);
  });
  on("POST", "/api/auth/:provider/cancel", async (_request, { provider }) => {
    studio.logins.cancel(knownProvider(provider!));
    return { cancelled: true };
  });
  on("POST", "/api/auth/:provider/logout", async (_request, { provider }) => {
    await studio.models.logout(knownProvider(provider!));
    return { providers: await providers(studio) };
  });
  // The runtime control (platform design §61.7): every switch with its value, where it came from, the value in force and
  // whether a restart is pending; a change names why and the revision it was made on, so two writers never overwrite
  // each other unseen. A rollback is a new revision.
  const runtimeError = (error: unknown): never => {
    if (error instanceof RevisionConflict) throw new HttpError(409, "runtime_revision", error.message);
    throw new HttpError(400, "runtime", error instanceof Error ? error.message : String(error));
  };
  const runtimeAuthor = (body: Record<string, unknown>) => {
    if (typeof body.reason !== "string" || !body.reason.trim()) throw new HttpError(400, "runtime", "Say why the runtime control changes");
    if (typeof body.expected_revision !== "number") throw new HttpError(400, "runtime", "Name the revision the change is made on (expected_revision)");
    return { actor: typeof body.actor === "string" && body.actor.trim() ? body.actor.trim().slice(0, 80) : "user", reason: body.reason, expected: body.expected_revision };
  };
  on("GET", "/api/runtime", async () => ({ ...studio.runtime.state(), in_force: studio.runtime.stamp() }));
  on("PUT", "/api/runtime", async (request) => {
    const body = await readJson(request.raw);
    if (!body.changes || typeof body.changes !== "object") throw new HttpError(400, "runtime", "Name the changes: { switch: value, or null for its default }");
    const author = runtimeAuthor(body);
    try {
      studio.runtime.set(body.changes as Record<string, string | null>, author);
    } catch (error) {
      runtimeError(error);
    }
    return { ...studio.runtime.state(), in_force: studio.runtime.stamp() };
  });
  on("POST", "/api/runtime/rollback", async (request) => {
    const body = await readJson(request.raw);
    if (typeof body.to !== "number") throw new HttpError(400, "runtime", "Name the revision to return to");
    const author = runtimeAuthor(body);
    try {
      studio.runtime.rollback(body.to, author);
    } catch (error) {
      runtimeError(error);
    }
    return { ...studio.runtime.state(), in_force: studio.runtime.stamp() };
  });
  on("GET", "/api/runtime/history", async () => ({ history: studio.runtime.history() }));
  // What switches in shadow would have done (§61.7), by key and request, newest last.
  on("GET", "/api/runtime/shadow", async (request) => {
    const limit = Number(request.query.get("limit") ?? 200);
    if (!Number.isInteger(limit) || limit < 1 || limit > 5_000) throw new HttpError(400, "limit", "limit is a whole number from 1 to 5000");
    return { shadows: studio.runtime.shadows({ ...(request.query.get("key") ? { key: request.query.get("key")! } : {}), ...(request.query.get("root") ? { root: request.query.get("root")! } : {}), limit }) };
  });
  on("PUT", "/api/settings/model", async (request) => {
    const body = await readJson(request.raw);
    const role = body.role === undefined ? "main" : body.role;
    if (!MODEL_ROLES.includes(role as ModelRole)) throw new HttpError(400, "role", `Role must be one of ${MODEL_ROLES.join(", ")}`);
    const model = { provider: String(body.provider ?? ""), modelId: String(body.modelId ?? ""), thinking: String(body.thinking ?? "high") as ThinkingLevel };
    if (!studio.models.getModel(model.provider, model.modelId)) throw new HttpError(400, "model", `Unknown model ${model.provider}/${model.modelId}`);
    const saved = studio.settings.setModel(model, role as ModelRole);
    if (role === "documents") (studio.summaries.nudge(), studio.figureNotes.nudge(), studio.skillHints.nudge());
    return { role, model: saved };
  });
  // User-owned configuration, not an agent tool or an experiment switch.
  on("GET", "/api/settings/model-limits", async () => {
    try { return { limits: studio.settings.modelLimits }; }
    catch (error) { throw new HttpError(409, "model_limits", error instanceof Error ? error.message : String(error)); }
  });
  on("PUT", "/api/settings/model-limits", async (request) => {
    const body = await readJson(request.raw);
    return { limits: studio.settings.setModelLimits(body.limits) };
  });
  // No fallback model (§78): a failing model service ends a request as before.
  on("DELETE", "/api/settings/model/fallback", async () => {
    studio.settings.clearFallback();
    return { role: "fallback", model: null };
  });

  const server = createServer((raw, response) => {
    void handle(raw, response).catch((error: unknown) => fail(response, error));
  });

  async function handle(raw: IncomingMessage, response: ServerResponse) {
    const url = new URL(raw.url ?? "/", "http://localhost");
    const host = raw.headers.host ?? "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) throw new HttpError(421, "host", "Unexpected host");
    const method = raw.method ?? "GET";
    if (method !== "GET" && raw.headers["x-raqs-token"] !== token) throw new HttpError(403, "token", "Missing session token");
    if (!url.pathname.startsWith("/api/")) {
      await serveStatic(options.webRoot, url.pathname, response);
      return;
    }
    for (const route of routes) {
      const match = route.method === method ? route.pattern.exec(url.pathname) : null;
      if (!match) continue;
      const params = Object.fromEntries(route.keys.map((key, index) => [key, decodeURIComponent(match[index + 1]!)]));
      const result = await route.handler({ method, path: url.pathname, query: url.searchParams, raw }, params, response);
      if (!response.headersSent && result !== undefined) send(response, 200, result);
      return;
    }
    throw new HttpError(404, "route", `No route ${method} ${url.pathname}`);
  }

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  studio.mcp.setGatewayOrigin(`http://127.0.0.1:${port}`);
  log.info("gateway listening", { url: `http://127.0.0.1:${port}` });
  return {
    port,
    token,
    async close() {
      await Promise.all([...streams].map((stream) => stream.stop()));
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function streamEvents(
  request: Request,
  response: ServerResponse,
  open: () => Promise<AgentEventStream>,
  streams: Set<AgentEventStream>,
): Promise<void> {
  const stream = await open();
  // The page may have gone while the watch opened: nothing to write to, so the watch ends at once.
  if (request.raw.destroyed || response.writableEnded) {
    void stream.stop();
    return;
  }
  // Finite JSON one-shot snapshot read (used by TasksOverview `?snapshot=1`): never opens an infinite SSE stream (C4BV2-09).
  if (request.query.get("snapshot") !== null) {
    void stream.stop();
    const entries = (stream.snapshot.entries ?? []).map((entry) => {
      const rec = entry as unknown as Record<string, unknown>;
      const data = rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;
      const view = rec.view ?? data?.view;
      const created = rec.created ?? data?.at;
      return {
        ...rec,
        ...(view !== undefined ? { view } : {}),
        ...(created !== undefined ? { created } : {}),
      };
    });
    response
      .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify({ entries }));
    return;
  }
  // A page behind a proxy that holds a streamed response until it ends (a Cloudflare quick tunnel) asks instead: the
  // current snapshot, or 204 when it equals the one the page has.
  const known = request.query.get("poll");
  if (known !== null) {
    void stream.stop();
    const body = JSON.stringify([stream.snapshot]);
    const tag = createHash("sha256").update(body).digest("hex").slice(0, 20);
    if (tag === known) response.writeHead(204, { "cache-control": "no-store" }).end();
    else response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(`{"tag":"${tag}","events":${body}}`);
    return;
  }
  streams.add(stream);
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const write = (events: readonly unknown[]) => response.write(`data: ${JSON.stringify(events)}\n\n`);
  write([stream.snapshot]);
  stream.start(async (events) => {
    write(events);
  });
  // Emit a named keepalive event every 3s so browser EventSource can reset its silent-blackhole
  // watchdog without firing unnamed `onmessage` handlers (W1-DEFECT-04).
  const heartbeat = setInterval(() => {
    if (!response.writableEnded) response.write("event: keepalive\ndata: {}\n\n");
  }, 3_000);
  const finish = () => {
    clearInterval(heartbeat);
    streams.delete(stream);
    void stream.stop();
  };
  request.raw.on("close", finish);
  void stream.closed.then(() => {
    finish();
    if (!response.writableEnded) response.end();
  });
}

/** The agent an organization node stands for, by name: a unit with no roster agent of its own is work its starter
 * started, under that agent's node. */
async function nodeAgent(studio: Studio, node: string | undefined, names: Map<string, string>): Promise<{ id: string; name: string } | undefined> {
  if (!node) return undefined;
  if (!names.has(node)) {
    const agent = node === ROOT ? undefined : await studio.extensions.resolveAgent(node).catch(() => undefined);
    names.set(node, node === ROOT ? "Research Assistant" : (agent?.name ?? node));
  }
  return { id: node, name: names.get(node)! };
}

/** Work a unit handed on: its own units, as deep as the work went, in the fields a task's graph shows. */
async function children(
  studio: Studio,
  conversation: string,
  depth: number,
  names: Map<string, string> = new Map(),
  starter?: string,
  scrubTitle?: (value: string, unitName: string, childTainted?: boolean) => string,
  parentSan?: Awaited<ReturnType<typeof loadConversationSanitization>>,
): Promise<JsonObject[]> {
  if (depth > MAX_NESTING) return [];
  const convId = conversationId(conversation)!;
  const work = await studio.harness.snapshot(WorkDoc, convId, BG);
  // Units recorded before they kept their node ran under the node of the conversation that started them.
  const parentNode = starter ?? (await studio.harness.snapshot(BindingDoc, convId, BG))?.node ?? ROOT;
  // W3-RQ4-P2-03: Evaluate each child level's own taintedUnitNames so multi-level grandchildren are scrubbed too.
  let levelSan = parentSan;
  if (Object.keys(work?.units ?? {}).length > 0 && !levelSan) {
    levelSan = await loadConversationSanitization(
      {
        engine: studio.engine,
        harness: studio.harness,
        memoryPolicy: {
          enabled: (r?: string) => studio.runtime.on("memory_recall", r),
          strategy: (r?: string) => studio.runtime.value("memory_recall_strategy", r) as MemoryRecallStrategy,
        },
      },
      convId,
      undefined,
      BG,
    ).catch(() => ({
      enabled: true,
      sanitization: { enabled: true, entries: [], lookupFailed: true },
      exposure: undefined,
      delegationMemoryRefs: [],
      taintedUnitNames: undefined,
      taintedPlanIds: undefined,
    }));
  }
  const levelMarker = levelSan?.sanitization.lookupFailed
    ? "[memory omitted: withdrawal status unavailable]"
    : levelSan?.enabled === false
      ? "[memory omitted while recall is off]"
      : "[withdrawn memory omitted]";
  const levelEntries = levelSan
    ? [
        ...levelSan.sanitization.entries,
        ...(levelSan.delegationSanitization?.entries ?? []),
        ...[...(levelSan.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
      ]
    : [];
  const levelTargets = levelSan ? (levelSan.enabled ? levelEntries.filter((e) => !e.active) : levelEntries) : [];
  return await Promise.all(
    Object.entries(work?.units ?? {}).map(async ([name, unit]) => {
      const binding = await studio.harness.snapshot(BindingDoc, conversationId(unit.conversation)!, BG);
      const node = binding?.node ?? unit.agent?.id ?? parentNode;
      const startedBy = unit.agent ? undefined : await nodeAgent(studio, node, names);
      const childOwnTainted = Boolean(levelSan?.sanitization.lookupFailed || levelSan?.taintedUnitNames?.has(name));
      let safeTitle = scrubTitle ? scrubTitle(unit.title, name, childOwnTainted) : unit.title;
      if (childOwnTainted) {
        safeTitle = levelMarker;
      } else if (levelTargets.length) {
        safeTitle = redactMemoryText(safeTitle, levelTargets, levelMarker);
      }
      return {
        name,
        title: safeTitle,
        ...(startedBy ? { startedBy } : {}),
        mode: unit.mode,
        status: unit.status,
        conversation: unit.conversation,
        ...(unit.studyId ? { studyId: unit.studyId } : {}),
        ...(binding?.studyKind ? { studyKind: binding.studyKind } : {}),
        ...(unit.agent ? { agent: unit.agent } : {}),
        ...(unit.member ? { member: true } : {}),
        children: await children(
          studio,
          unit.conversation,
          depth + 1,
          names,
          node,
          (grandTitle, gName, gTainted) =>
            childOwnTainted ? levelMarker : scrubTitle ? scrubTitle(grandTitle, gName, gTainted) : grandTitle,
          undefined,
        ),
      } as JsonObject;
    }),
  );
}

async function units(
  studio: Studio,
  parent: ReturnType<typeof conversationId> & {},
  san?: Awaited<ReturnType<typeof loadConversationSanitization>>,
) {
  const work = await studio.harness.snapshot(WorkDoc, parent, BG);
  // What replaced each unit that was done again (§43.9): the later unit, as it is called.
  const replacedBy = new Map(Object.entries(work?.units ?? {}).flatMap(([name, unit]) => (unit.replaces ? [[unit.replaces, { name, title: unit.title }] as const] : [])));
  const names = new Map<string, string>();
  const parentNode = (await studio.harness.snapshot(BindingDoc, parent, BG))?.node ?? ROOT;
  const sanMarker = san?.sanitization.lookupFailed
    ? "[memory omitted: withdrawal status unavailable]"
    : san?.enabled === false
      ? "[memory omitted while recall is off]"
      : "[withdrawn memory omitted]";
  const sanEntries = san
    ? [
        ...san.sanitization.entries,
        ...(san.delegationSanitization?.entries ?? []),
        ...[...(san.originSanitization?.values() ?? [])].flatMap((s) => s.entries),
      ]
    : [];
  const sanTargets = san
    ? san.enabled
      ? sanEntries.filter((e) => !e.active)
      : sanEntries
    : [];
  const scrub = (value: string, forceTaint: boolean): string =>
    forceTaint || san?.sanitization.lookupFailed
      ? sanMarker
      : sanTargets.length
        ? redactMemoryText(value, sanTargets, sanMarker)
        : value;
  const scrubMaybe = (value: string | null | undefined, forceTaint: boolean): string | null =>
    typeof value === "string" ? scrub(value, forceTaint) : (value ?? null);
  return await Promise.all(
    Object.entries(work?.units ?? {}).map(async ([name, unit]) => {
      const unitTainted = Boolean(san?.sanitization.lookupFailed || san?.taintedUnitNames?.has(name));
      const own = await studio.harness.snapshot(PlanDoc, conversationId(unit.conversation)!, BG);
      const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG);
      const binding = await studio.harness.snapshot(BindingDoc, conversationId(unit.conversation)!, BG);
      const node = binding?.node ?? unit.agent?.id ?? parentNode;
      const startedBy = unit.agent ? undefined : await nodeAgent(studio, node, names);
      const team = unit.mode === "team" ? await studio.harness.snapshot(TeamDoc, conversationId(unit.conversation)!, BG) : undefined;
      const members = team ? (await studio.harness.snapshot(WorkDoc, conversationId(unit.conversation)!, BG))?.units ?? {} : {};
      const winner = team?.selection?.winner;
      const scrubbedUnit = {
        ...unit,
        title: scrub(unit.title, unitTainted),
        ...(typeof unit.summary === "string" ? { summary: scrub(unit.summary, unitTainted) } : {}),
      };
      const scrubbedBrief = info?.brief
        ? {
            ...info.brief,
            objective: scrub(info.brief.objective, unitTainted),
            ...(info.brief.deliverable ? { deliverable: scrub(info.brief.deliverable, unitTainted) } : {}),
            ...(info.inputBinding
              ? {
                  inputs: info.inputBinding.items.flatMap((item) =>
                    item.adopted
                      ? [
                          {
                            ...item.adopted,
                            title: scrub(item.adopted.title, unitTainted),
                            summary: scrub(item.adopted.summary, unitTainted),
                          },
                        ]
                      : [],
                  ),
                }
              : info.brief.inputs
                ? {
                    inputs: info.brief.inputs.map((inp) => ({
                      ...inp,
                      ...(typeof inp.title === "string" ? { title: scrub(inp.title, unitTainted) } : {}),
                      summary: scrub(inp.summary, unitTainted),
                    })),
                  }
                : {}),
          }
        : null;
      const scrubbedHandoff = info?.handoff
        ? {
            ...info.handoff,
            brief: scrub(info.handoff.brief, unitTainted),
            returns: scrub(info.handoff.returns, unitTainted),
          }
        : null;
      const replacedEntry = replacedBy.get(name);
      return {
        name,
        ...scrubbedUnit,
        ...(binding?.studyKind ? { studyKind: binding.studyKind } : {}),
        // With no roster agent of its own, the agent whose work it is: the one that started it.
        ...(startedBy ? { startedBy } : {}),
        ...(replacedEntry
          ? {
              replacedBy: {
                ...replacedEntry,
                title: scrub(
                  replacedEntry.title,
                  unitTainted || Boolean(san?.taintedUnitNames?.has(replacedEntry.name)),
                ),
              },
            }
          : {}),
        // Its own plans, when it coordinates its work under them; `plan` and `step` say which node of its starter's it serves.
        // Route child unit plans through the single authoritative `sanitizePlanView` (covering ALL 10+ Plan/Step/Issue/
        // Revision/Observation fields, cross-session reviewer scrubbing, and `att.reviewGap.reason`: W3-RQ9-P1-02).
        plans: await Promise.all(
          everyPlan(own).map(async (plan) => {
            const failClosedSan = (): ConversationSanitization => ({
              enabled: true,
              sanitization: { enabled: true, entries: [], lookupFailed: true },
              exposure: undefined,
              delegationMemoryRefs: [],
              taintedUnitNames: new Set<string>(),
              taintedPlanIds: new Set<string>(),
            });
            const loadConvSan = async (convStr: string): Promise<ConversationSanitization | undefined> => {
              const cid = conversationId(convStr);
              if (cid === undefined) return failClosedSan();
              return await loadConversationSanitization(
                {
                  engine: studio.engine,
                  harness: studio.harness,
                  memoryPolicy: {
                    enabled: (r?: string) => studio.runtime.on("memory_recall", r),
                    strategy: (r?: string) => studio.runtime.value("memory_recall_strategy", r) as MemoryRecallStrategy,
                  },
                },
                cid,
                undefined,
                BG,
              ).catch(failClosedSan);
            };
            const unitConvId = conversationId(unit.conversation);
            const ownSan = unitConvId !== undefined ? await loadConvSan(unit.conversation) : undefined;
            const mergedEntries = [
              ...(san?.sanitization.entries ?? []),
              ...(ownSan?.sanitization.entries ?? []),
            ];
            const mergedOrigins = new Map<string, typeof mergedEntries extends never ? never : ConversationSanitization["sanitization"]>();
            for (const [k, v] of san?.originSanitization?.entries() ?? []) mergedOrigins.set(k, v);
            for (const [k, v] of ownSan?.originSanitization?.entries() ?? []) if (!mergedOrigins.has(k)) mergedOrigins.set(k, v);
            const mergedTaintedPlans = new Set<string>([
              ...(san?.taintedPlanIds ?? []),
              ...(ownSan?.taintedPlanIds ?? []),
              ...(unitTainted ? [plan.id] : []),
            ]);
            const mergedTaintedUnits = new Set<string>([
              ...(san?.taintedUnitNames ?? []),
              ...(ownSan?.taintedUnitNames ?? []),
            ]);
            const mergedTaintedRoots = new Set<string>([
              ...(san?.taintedRoots ?? []),
              ...(ownSan?.taintedRoots ?? []),
            ]);
            const childOwnerLoaded: ConversationSanitization = {
              enabled: (san?.enabled ?? true) && (ownSan?.enabled ?? true),
              sanitization: {
                enabled: (san?.enabled ?? true) && (ownSan?.enabled ?? true),
                entries: mergedEntries,
                lookupFailed: Boolean(san?.sanitization.lookupFailed || ownSan?.sanitization.lookupFailed),
              },
              exposure: ownSan?.exposure ?? san?.exposure,
              delegationMemoryRefs: ownSan?.delegationMemoryRefs ?? san?.delegationMemoryRefs ?? [],
              ...(ownSan?.delegationSanitization
                ? { delegationSanitization: ownSan.delegationSanitization }
                : san?.delegationSanitization
                  ? { delegationSanitization: san.delegationSanitization }
                  : {}),
              ...(mergedOrigins.size ? { originSanitization: mergedOrigins } : {}),
              taintedUnitNames: mergedTaintedUnits.size ? mergedTaintedUnits : undefined,
              taintedPlanIds: mergedTaintedPlans.size ? mergedTaintedPlans : undefined,
              ...(mergedTaintedRoots.size ? { taintedRoots: mergedTaintedRoots } : {}),
            };
            const sanitizedPlan = await sanitizePlanView(plan, childOwnerLoaded, loadConvSan, { stripSealed: true });
            return {
              ...sanitizedPlan,
              revisions: planRevisions(sanitizedPlan),
            };
          }),
        ),
        // What a team card shows: its shape, how far it got, and whom the selection chose.
        ...(team?.question
          ? {
              team: {
                topology: team.topology,
                kind: team.kind,
                stages: team.stages.filter(stage => !stage.skipped).map((stage) => ({ name: stage.name, settled: stage.settled, members: stage.members.map((member) => ({ name: member, title: scrub(members[member]?.title ?? member, unitTainted), status: members[member]?.status ?? "running", studyId: members[member]?.studyId ?? null, ...(members[member]?.conversation ? { conversation: members[member]!.conversation } : {}) })) })),
                selection: team.selection ? { method: team.selection.method, outcome: team.selection.outcome, winner: winner ? { name: winner, title: scrub(members[winner]?.title ?? winner, unitTainted), studyId: members[winner]?.studyId ?? null } : null, evaluated: Boolean(team.selection.acceptance || team.selection.outcome === "compared") } : null,
                summary: scrubMaybe(team.finished?.summary ?? null, unitTainted),
              },
            }
          : {}),
        // What it was handed, and on a line to a roster agent what the organization asked it to hand back (W3-RQ2-P1-07: scrub inputBinding).
        brief: scrubbedBrief,
        inputBinding: info?.inputBinding
          ? {
              ...info.inputBinding,
              items: info.inputBinding.items.map((item) => ({
                ...item,
                acceptance: scrub(item.acceptance, unitTainted),
                ...(item.adopted
                  ? {
                      adopted: {
                        ...item.adopted,
                        title: scrub(item.adopted.title, unitTainted),
                        summary: scrub(item.adopted.summary, unitTainted),
                      },
                    }
                  : {}),
              })),
            }
          : null,
        handoff: scrubbedHandoff,
        // A question is open only while its unit waits for the answer; a stopped unit's question lapses.
        question:
          unit.status === "waiting_input" && info?.question && !info.question.answered
            ? {
                ...info.question,
                text: scrub(info.question.text, unitTainted),
                ...(info.question.why ? { why: scrub(info.question.why, unitTainted) } : {}),
                ...(Array.isArray(info.question.options) ? { options: info.question.options.map((opt) => scrub(opt, unitTainted)) } : {}),
                ...(typeof info.question.recommended === "string" ? { recommended: scrub(info.question.recommended, unitTainted) } : {}),
              }
            : null,
        // A settled question: the user's answer (§139), or what the platform chose for them by their setting and why (§72).
        decided: info?.question?.decided
          ? { question: scrub(info.question.text, unitTainted), choice: scrub(info.question.decided.choice, unitTainted), by: info.question.decided.by, at: info.question.decided.at, ...(info.question.decided.by === "platform" ? { because: info.question.decided.because, ...(info.question.why ? { why: scrub(info.question.why, unitTainted) } : {}) } : info.question.decided.skipped ? { skipped: true, ...(info.question.needsUser ? { needsUser: true } : {}) } : {}) }
          : null,
        // What it handed on in turn (a team's members are shown by the team itself; avoid colliding child local
        // unit names u1/u2 against parent's `taintedUnitNames`, W3-RQ3-P1-10).
        children:
          unit.mode === "team"
            ? []
            : await children(
                studio,
                unit.conversation,
                2,
                names,
                node,
                (childTitle) => scrub(childTitle, unitTainted),
              ),
      };
    }),
  );
}

async function providers(studio: Studio) {
  return await Promise.all(
    PROVIDERS.map(async (id) => {
      const provider = studio.models.getProvider(id);
      const check = await studio.models.checkAuth(id).catch(() => undefined);
      return {
        id,
        name: provider?.name ?? id,
        signedIn: check !== undefined,
        method: check?.type ?? null,
        source: check?.source ?? null,
        oauth: Boolean(provider?.auth?.oauth),
        // Codex CLI keeps its own sign-in: nothing to log in to from here.
        login: Boolean(provider?.auth?.oauth || provider?.auth?.apiKey?.login),
        ...(id === "codex" ? { diagnostic: codexDiagnostics() } : {}),
        models: studio.models.getModels(id).map((model) => ({ id: model.id, name: model.name, images: model.input.includes("image") })),
      };
    }),
  );
}

/** A project as the user writes it; the engine checks its measurement defaults. */
function projectSpec(body: JsonObject): ProjectSpec {
  if (typeof body.name !== "string" || !body.name.trim()) throw new HttpError(400, "project", "Name the project");
  return {
    name: body.name.trim(),
    ...(typeof body.description === "string" ? { description: body.description } : {}),
    ...(typeof body.dataset === "string" || body.dataset === null ? { dataset: body.dataset as string | null } : {}),
    ...(body.defaults && typeof body.defaults === "object" && !Array.isArray(body.defaults) ? { defaults: body.defaults as JsonObject } : {}),
    ...(typeof body.preferences === "string" ? { preferences: body.preferences } : {}),
  };
}

function knownProvider(provider: string): string {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw new HttpError(404, "provider", `Unknown provider ${provider}`);
  return provider;
}

function pick(headers: IncomingMessage["headers"]) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => ["content-type", "content-length"].includes(name)),
  ) as IncomingMessage["headers"];
}

async function readBytes(raw: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of raw) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "body", "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(raw: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of raw) {
    size += (chunk as Buffer).length;
    if (size > JSON_LIMIT) throw new HttpError(413, "body", "Request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as JsonObject;
  } catch {
    throw new HttpError(400, "json", "The body must be a JSON object");
  }
}

async function serveStatic(webRoot: string | undefined, path: string, response: ServerResponse) {
  if (!webRoot) throw new HttpError(404, "web", "The web client is not built");
  const root = resolve(webRoot);
  const target = resolve(join(root, normalize(decodeURIComponent(path))));
  const found = target.startsWith(`${root}/`) && (await stat(target).catch(() => undefined))?.isFile();
  // Client-side SPA document routes like /notes/conversations%2F3%2Freport.md legitimately end with a file extension;
  // let them fall back to index.html while still returning 404 for missing bundled /assets/* or root static files.
  const spaContentRoute = /^\/(?:notes|resources|artifacts)\//.test(path);
  if (!found && (path.startsWith("/assets/") || (extname(path) && !spaContentRoute))) throw new HttpError(404, "web_asset", "This client file is unavailable; reload the page");
  const file = found ? target : join(root, "index.html");
  // Open before sending success. A client update may replace a file between stat and read; that must never crash
  // the gateway or its durable research. An opened file remains readable while the path is atomically replaced.
  const handle = await open(file, "r").catch(() => { throw new HttpError(503, "web_unavailable", "The web client is being updated; reload shortly"); });
  if (response.destroyed) { await handle.close(); return; }
  const type = TYPES[extname(file)] ?? "application/octet-stream";
  const isHtml = file.endsWith(".html");
  response.writeHead(200, {
    "content-type": type,
    "cache-control": file.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    ...(isHtml ? STUDIO_HTML_SECURITY_HEADERS : {}),
  });
  const stream = handle.createReadStream();
  stream.on("error", () => response.destroy());
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}

function send(response: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(payload);
}

const ENGINE_CONFLICT_CODES = new Set([
  "publication_conflict",
  "stale_source",
  "memory_source_epoch_changed",
  "memory_version_conflict",
  "fence_pending_transitions",
  "engine_instance_mismatch",
  "asset_stale",
  "asset_unchanged",
  "strategy_stale",
  "plugin_conflict",
  "proposal_state",
  "take_back_done",
  "accept_already_used",
  "holdout_budget_exhausted",
  "holdout_contaminated_by_search",
  "revision_conflict",
  "stale_episode_cursor",
]);

function fail(response: ServerResponse, error: unknown) {
  if (response.headersSent) {
    response.end();
    return;
  }
  if (error instanceof HttpError) return send(response, error.status, { code: error.code, message: error.message });
  if (error instanceof ConversationNotFound) return send(response, 404, { code: "conversation", message: error.message });
  if (error instanceof ConversationBusy) return send(response, 409, { code: "conversation_busy", message: error.message });
  if (error instanceof RevisionConflict) return send(response, 409, { code: "revision_conflict", message: error.message });
  if (error instanceof MandatoryReviewConflictError) return send(response, 409, { code: error.code, message: error.message });
  if (error instanceof ReviewGateError || error instanceof QuantICPolicyError) return send(response, error.status, { code: error.code, message: error.message });
  if (error instanceof SignInRequired) return send(response, 409, { code: "sign_in", message: error.message, provider: error.provider });
  if (error instanceof ModelBudgetError || error instanceof ModelScopeError) return send(response, 409, { code: error.code, message: error.message });
  if (error instanceof EngineError) {
    const status =
      error.code === "publication_missing"
        ? 404
        : error.status === 409 || ENGINE_CONFLICT_CODES.has(error.code)
          ? 409
          : 422;
    return send(response, status, { code: error.code, message: error.detail });
  }
  if (error instanceof RequestError) return send(response, 400, { code: "request", message: error.message });
  if (error instanceof FileError) return send(response, error.code === "not_found" ? 404 : 400, { code: error.code, message: error.message });
  log.error("request failed", errorFields(error));
  send(response, 500, { code: "internal", message: "The platform failed on this request; see the studio log" });
}

/** The conversation's mode (§191, §191.6) from a PATCH body: "auto", "approve" or "plan". */
function decisionChange(body: Record<string, unknown>): { decisions?: DecisionMode } {
  const change: { decisions?: DecisionMode } = {};
  if (body.decisions !== undefined) {
    if (!DECISION_MODES.includes(body.decisions as DecisionMode)) throw new HttpError(400, "decisions", 'decisions is "auto", "approve" or "plan"');
    change.decisions = body.decisions as DecisionMode;
  }
  return change;
}

/** A schedule from a request body (§73): its name, kind, what it runs and its timing; the engine and the runner check the rest. */
function scheduleInput(body: Record<string, unknown>): ScheduleInput {
  if (typeof body.name !== "string" || (body.kind !== "refresh" && body.kind !== "request")) throw new HttpError(400, "schedule", "A schedule has a name and a kind, refresh or request");
  const timing = body.timing && typeof body.timing === "object" && !Array.isArray(body.timing) ? (body.timing as { kind: string; at?: string | number; minutes?: number; expr?: string; zone?: string }) : undefined;
  if (!timing) throw new HttpError(400, "timing", "A schedule has a timing: once, every, cron or manual");
  return {
    name: body.name,
    kind: body.kind,
    ...(typeof body.dataset === "string" ? { dataset: body.dataset } : {}),
    ...(typeof body.request === "string" ? { request: body.request } : {}),
    ...(typeof body.agent === "string" ? { agent: body.agent } : {}),
    ...(typeof body.project === "string" ? { project: body.project } : {}),
    timing: toTiming(timing),
    ...(typeof body.wall_minutes === "number" ? { wallMinutes: body.wall_minutes } : {}),
    ...(typeof (body.token_cap ?? body.tokenCap) === "number" && Number.isSafeInteger(body.token_cap ?? body.tokenCap) && Number(body.token_cap ?? body.tokenCap) >= 1_000 ? { tokenCap: Number(body.token_cap ?? body.tokenCap) } : {}),
  };
}

/** First sentence excerpt for compact list rows: splits cleanly on English or CJK sentence endings,
 *  and trims long sentences at a word boundary with an ellipsis instead of chopping mid-word. */
export function firstSentenceExcerpt(text: string, max = 240): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const sentence = clean.match(/^.+?(?:[.!?](?=\s|$)|[。！？])/)?.[0] ?? clean;
  if (sentence.length <= max) return sentence;
  const budget = Math.max(1, max - 1);
  const cut = sentence.slice(0, budget);
  const lastSpace = cut.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(budget * 0.6) ? cut.slice(0, lastSpace) : cut;
  return `${boundary.replace(/[\s,;:，；：、-]+$/, "")}…`;
}
