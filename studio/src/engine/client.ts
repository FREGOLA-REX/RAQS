import type { DatasetSource } from "../shared/names.ts";
import type { SummaryCoverage } from "../shared/source-coverage.ts";
import type { MemoryQualification } from "../shared/memory.ts";
// HTTP client for the quant engine over its private Unix socket.

import { randomUUID } from "node:crypto";
import { Agent, type IncomingHttpHeaders, type IncomingMessage, request } from "node:http";
import type { MountCard, NodeView, Organization, OrganizationNode, SkillPage } from "../agents/organization.ts";
import type { WorkFact } from "../agent/facts.ts";
import { errorFields, logger } from "../log.ts";

const log = logger("engine-client");

/** A fresh connection per call: the engine closes idle connections after a few seconds, and a reused one it is closing
 * fails the call ("socket hang up"). Connecting over the local socket costs next to nothing. */
const fresh = new Agent({ keepAlive: false });

/** How long a request waits for an engine its supervisor is restarting (EngineProcess: back after a couple of seconds,
 * longer on a loaded machine). */
const RECONNECT_MS = 90_000;
/** A request the engine never accepted carried nothing, so sending it again is safe whatever it does (R5 on B07b: the
 * engine restarting after a crash failed a model call's admission and its unit's supervisor, which left the unit
 * running for ever). */
const unreachable = (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && ["ECONNREFUSED", "ENOENT"].includes(String((error as { code: unknown }).code)));

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type ModelBudgetLimit = { tokens?: number | null; usd_micros?: number | null };
export type ModelBudgetLimits = { request?: ModelBudgetLimit; campaign?: ModelBudgetLimit; day?: ModelBudgetLimit };
export type ModelCallAdmission = { call_id: string; request_root: string; campaign?: string | null; conversation: string | null; node: string; purpose: string; provider: string; model: string; billing_mode?: "api" | "reported_only"; maximum_usd_micros?: number | null; billing_verified?: boolean; billing_basis?: string | null };
export type ModelCallSettlement = { call_id: string; reported_tokens?: number | null; charged_usd_micros?: number | null; receipt: string };
export type ModelBudgetRecord = { admission: ModelCallAdmission; status: "admitted" | "settled" | "unknown" | "bound_violated"; reported_tokens: number | null; charged_usd_micros: number | null; day: string; timezone: string };
export type ModelBudgetTotals = { calls: number; reported_tokens: number; unknown_token_calls: number; charged_usd_micros: number | null; unknown_charge_calls: number; reserved_usd_micros: number; bound_violations: number };

export type CapabilityMiss = { key: string; at: number; root: string; user_conversation: string; conversation: string; node: string; tool: string; query: string; kinds: string[] };
export type SimilarAsset = { id: string; name: string; scope: string; state: "adopted" | "waiting" | "declined"; score: number; reason?: string };

export type CatalogKind = "workspace" | "research" | "learning";
export type EngineTool = {
  name: string;
  description: string;
  parameters: JsonObject;
  kinds: string[];
  requires: string[];
  /** Offered on demand in the requested kind: listed by name, loaded through tool_search. */
  deferred: boolean;
  /** Reads frozen inputs/existing evidence without new experiments, definitions or asset changes. */
  inspection?: boolean;
};
/** A figure or table waiting for its note (§75): the image is base64 PNG. */
export type PendingNote = { note_key: string; document: string; kind: "figure" | "table"; title: string; page: number; image: string; mime: string };

export type PendingSummary = { text_sha: string; resource_id: string; section: string; document: string; title: string; pages: number[]; text: string; total_chars: number };

/** A workspace call carries the calling conversation's project, set by the host. */
export type EngineScope = { kind: "workspace"; project_id?: string } | { kind: "study"; study_id: string };

export type ProjectView = {
  id: string;
  name: string;
  description: string;
  dataset: string | null;
  defaults: JsonObject;
  preferences: string;
  state: "active" | "archived";
  created: number;
  updated: number;
  studies: { study_id: string; title: string | null; objective: string; kind: string; state: string; experiments: number; created: number; verdict: string | null }[];
  sources: { id: string; title: string }[];
  datasets: string[];
  /** Strategies its studies proposed, as they stand for the user. */
  strategies: { proposal_id: string; strategy: string; name: string; state: string }[];
  experiments: number;
} & ProjectFolders;
/** A project's folders and where its members sit (platform design §131); no placement means the project root. */
export type PlacedKind = "conversation" | "resource" | "study" | "output" | "file" | "strategy";
export const PLACED_KINDS: ReadonlySet<string> = new Set<PlacedKind>(["conversation", "resource", "study", "output", "file", "strategy"]);
export type ProjectFolders = { folders: string[]; placements: { kind: PlacedKind; ref: string; folder: string }[] };
export type FolderChange = { action: "create"; path: string } | { action: "rename"; path: string; to: string } | { action: "delete"; path: string };
/** A remembered entry shown in full: a UserCard line (its asset the UserCard) or a memory entry, at its version. */
/** `subtree` is a group: its owner and every agent under it (platform design §49.9). `conflict` is the Memory
 * Maintainer's mark on an entry another one disagrees with. */
export type MemoryCard = MemoryQualification & { id: string; scope: "user" | "organization" | "project" | "agent" | "subtree"; owner?: string; kind: string; text: string; applies?: string; asset_id: string; version: string | null; content_digest?: string; conflict?: { with: string; note: string } };
/** A memory entry as the Maintainer and the memory page read it: who reads it, where it was said, what it came from. */
export type MemoryEntryView = MemoryQualification & { id: string; version: string; content_digest?: string; created: number; headline: string; applies: string; text: string; kind: string; reader: { scope: string; owner: string }; said: JsonObject; sources: JsonObject[]; conflict: { with: string; note: string } | null };
export type CurrentReadableMemory = { version: string | null; content_digest: string; scope: string; owner: string };
export type WithdrawnMemoryState = {
  entries: { id: string; version?: string | null; content_digest?: string; text: string; headline: string; active: boolean }[];
  current_readable?: Record<string, CurrentReadableMemory>;
  had_content_change_ids?: string[];
};
export type ConversationFenceTransitionSpec = {
  seq: number;
  op_id?: string;
  decisions?: "auto" | "approve" | "plan";
  bump_source_epoch?: boolean;
  invalidations?: SourceInvalidationSpec[];
};
export type ConversationFence = {
  conversation: string;
  decisions: "auto" | "approve" | "plan";
  revision: number;
  source_epoch: number;
  control_seq: number;
  decisions_seq?: number;
  applied_seq?: number;
  engine_instance_id?: string;
  retracted?: string[];
  stale_control_seq?: boolean;
};
export type SourceInvalidationSpec = {
  entry_id?: number;
  root?: string;
  up_to_entry_id?: number;
  reason: string;
};
export type MemoryExposureReceipt = {
  id: number;
  conversation: string;
  root: string;
  memory_id: string;
  asset_id: string;
  version: string | null;
  content_digest: string;
  text: string;
  created: number;
};
export type MemoryEvent = { id: number; kind: "saved" | "fell_back" | "reach"; entry: string; detail: JsonObject; created: number; handled: number | null; outcome: string | null };
export type MemoryChange = { id: number; kind: "widen" | "narrow" | "merge" | "conflict" | "retire"; reason: string; evidence: string[]; entries: { id: string; before: string | null; after: string | null; headline: string | null }[]; created: number; taken_back: number | null };
/** A change the Maintainer made; on a dry run (the Maintainer in shadow, §61.7) every check ran and nothing was written,
 * so there is no change and no version after. */
export type MemoryChangeResult = { change: number | null; kind: string; entries: { id: string; before: string | null; after: string | null }[]; dry_run?: true };
/** An entry of the memory index: its headline, read in full on demand. */
export type MemoryIndexLine = MemoryQualification & { id: string; scope: "organization" | "project" | "agent" | "subtree"; owner?: string; kind: string; headline: string; version: string; content_digest?: string };
export type AuthorizedMemorySnapshot = {
  card: { version: string | null; lines: { id: string; type: string; text: string; content_digest?: string }[] };
  entries: (MemoryQualification & {
    id: string;
    scope: string;
    owner: string;
    kind: string;
    text: string;
    headline: string;
    applies: string;
    version: string;
    content_digest?: string;
    validity: string;
  })[];
  snapshot_version?: string;
  bucket_versions?: Record<string, string>;
};
/** A method entry (platform design §55): how a kind of work is split, handed along or checked back, in terms of roles. */
export type MethodCard = MemoryQualification & { id: string; scope: "organization" | "project"; owner?: string; text: string; version: string; content_digest?: string };
/** `lacks`: the roles the entry depends on that none of the caller's members has (§304); it is listed, never shown whole. */
export type MethodIndexLine = MemoryQualification & { id: string; scope: "organization" | "project"; owner?: string; headline: string; version: string; content_digest?: string; lacks?: string[] };
export type Recalled = { memories: MemoryCard[]; index: MemoryIndexLine[]; methods?: MethodCard[]; method_index?: MethodIndexLine[] };
export type DatasetFacts = { dataset: string; index: string | null; start: string; end: string; sessions: number; instruments: number; attributes: Record<string, string>; untradable?: { sessions: number; stocks: number; where: string; basis: string }; missing_instruments: number; limitations: string[] };
export type ProjectSpec = { name: string; description?: string; dataset?: string | null; defaults?: JsonObject; preferences?: string };

/** What one piece of work delivered, as the engine keeps it (platform design §46): no kinds; a body file the host writes,
 * what the work made attached by reference, where it came from and what it used. */
export type OutputAttachment = {
  ref: string;
  kind: "study" | "comparison" | "file" | "dataset" | "factor" | "strategy";
  id: string;
  title: string;
  line?: string;
  /** A study: its newest version's state, experiments, whether its data is simulated, how many versions. */
  state?: string;
  experiments?: number;
  simulated?: boolean;
  versions?: number;
  /** A ranking, when one output is read: the engine's record of it. */
  ranking?: JsonObject;
  /** A comparison: actual ranked rows exist under the canonical cohort writer. */
  measured?: boolean;
  reason?: string;
  /** Named, but no longer held or of the wrong record type. */
  missing?: boolean;
};
export type OutputView = {
  id: string;
  title: string;
  summary: string;
  state: string;
  /** Read as current, one that is not says so (§58.11). */
  not_current?: string;
  labels: string[];
  conversation: string | null;
  projects: string[];
  source: JsonObject;
  evidence: string[];
  attachments: OutputAttachment[];
  /** The body's workspace path, and the digest of the text the host last wrote there. */
  body: string | null;
  body_digest: string | null;
  versions: number;
  publication?: string | null;
  pinned: boolean;
  created: number;
  updated: number;
};
/** One output of a conversation as its records say now; times in seconds. `attachments` are typed references:
 * `study:<id>`, `comparison:<artifact>`, `file:<path>`, `dataset:<id>`, `factor:<field>@<dataset>`, `strategy:<asset>`. */
/** `content_key`: for a body the platform derives, the digest of the facts it renders; its version follows that key (§175). */
export type OutputSpec = { key: string; title: string; summary: string; body: string | null; body_digest: string | null; content_key?: string; attachments: string[]; file_versions?: Record<string, string | null>; source: JsonObject; evidence: string[]; at: number };
/** `quick`: a turn's recall, ranked without the reranker and without waiting on a model load (§69.3). */
/** An output that holds a workspace file: the file is its text, or one of its attachments (§132). */
export type FileHolder = { id: string; title: string; state: "current" | "taken_back" | "replaced"; as: "text" | "attached" };

export type OutputPublication = {
  id: string;
  publication: string;
  at: number;
  conversation: string | null;
  state: string;
  current: boolean;
  title: string;
  summary: string;
  body: { path: string; sha256: string };
  attachments: (OutputAttachment & { sha256?: string | null; report?: string; study_id?: string; narrative_version?: number })[];
  evidence: (JsonObject & { ref: string })[];
  source: JsonObject;
};
export type OutputPublicationIndex = { publication: string; at: number; body_sha256: string };

export type OutputFilter = { project?: string; label?: "backtested"; conversation?: string; pinned?: boolean; query?: string; limit?: number; offset?: number; kept?: boolean; quick?: boolean; unfiled?: boolean; ids?: string };
/** What a conversation's reverts took back, so outputs no longer derived from it read as taken back (§58.11). */
export type TakenBack = { units: string[]; entries: number[]; requests: string[] };

export type StudyRecord = {
  study_id: string;
  kind: "research" | "learning";
  objective: string;
  state: string;
  experiments: number;
  answer: JsonObject | null;
  created: number;
  /** The user's conversation it was started in, when known. */
  conversation: string | null;
  projects: string[];
  title: string | null;
};

/** A refusal or failure reported by the engine: an expected, model-visible outcome, not a crash. */
export class EngineError extends Error {
  readonly code: string;
  readonly detail: string;
  readonly status: number;
  constructor(code: string, detail: string, status: number) {
    super(`${code}: ${detail}`);
    this.name = "EngineError";
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

export class EngineClient {
  readonly socketPath: string;
  /** Capability calls in flight (by per-attempt request token), so shutdown can interrupt them instead of waiting. */
  private readonly inflight = new Map<string, string>();
  /** Waiters sleeping in retry backoff that must wake immediately when `stopped` flips true (W3-RQ9-P1-05). */
  private readonly stopWakeers = new Set<() => void>();
  /** Told the name of each capability call that succeeded, from a page or an agent alike: background work that a
   * call makes due (newer data, a round asked for) starts now instead of at its next look. */
  onCall?: (name: string) => void;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  private _stopped = false;

  /** Set while the engine is stopped on purpose (EngineProcess.stop): nothing waits for it to come back. */
  get stopped(): boolean {
    return this._stopped;
  }

  set stopped(value: boolean) {
    this._stopped = value;
    if (value) {
      for (const wake of [...this.stopWakeers]) wake();
      this.stopWakeers.clear();
    }
  }

  private sleepRetry(ms: number, signal?: AbortSignal, retrySignal?: AbortSignal): Promise<void> {
    if (this._stopped || signal?.aborted || retrySignal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stopWakeers.delete(finish);
        signal?.removeEventListener("abort", finish);
        retrySignal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.stopWakeers.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
      retrySignal?.addEventListener("abort", finish, { once: true });
    });
  }

  async send<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal, retrySignal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + RECONNECT_MS;
    for (let wait = 250; ; wait = Math.min(wait * 2, 2000)) {
      if (retrySignal?.aborted) {
        const aborted = retrySignal.reason instanceof Error ? retrySignal.reason : new Error("The operation was aborted");
        aborted.name = "AbortError";
        throw aborted;
      }
      try {
        return await this.sendOnce<T>(method, path, body, signal);
      } catch (error) {
        if (!unreachable(error) || this._stopped || signal?.aborted || retrySignal?.aborted || Date.now() + wait > deadline) throw error;
        await this.sleepRetry(wait, signal, retrySignal);
        if (this._stopped || signal?.aborted || retrySignal?.aborted) throw error;
      }
    }
  }

  private async sendOnce<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      const aborted = signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted");
      aborted.name = "AbortError";
      throw aborted;
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    return await new Promise<T>((resolve, reject) => {
      const call = request(
        {
          socketPath: this.socketPath,
          agent: fresh,
          path,
          method,
          headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
          signal,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: unknown;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              reject(new EngineError("engine_response", text.slice(0, 500), response.statusCode ?? 0));
              return;
            }
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
              return;
            }
            const failure = (parsed ?? {}) as { code?: string; detail?: unknown };
            if (Array.isArray(failure.detail)) {
              reject(new EngineError("invalid_request", validationMessage(failure.detail), status));
              return;
            }
            reject(new EngineError(failure.code ?? "engine_error", typeof failure.detail === "string" ? failure.detail : text.slice(0, 500), status));
          });
          response.on("error", reject);
        },
      );
      call.on("error", reject);
      if (payload) call.write(payload);
      call.end();
    });
  }

  /** Forward a raw request, for uploads and binary results; the caller consumes the response stream. */
  forward(
    method: "GET" | "POST",
    path: string,
    headers: IncomingHttpHeaders,
    body?: NodeJS.ReadableStream,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const call = request({ socketPath: this.socketPath, agent: fresh, path, method, headers }, resolve);
      call.on("error", reject);
      if (body) body.pipe(call);
      else call.end();
    });
  }

  health(signal?: AbortSignal): Promise<{ ok: boolean; source_version: string; features: string[] }> {
    return this.send("GET", "/v1/health", undefined, signal);
  }

  /** The retrieval core's ranking (§69), as switch `retrieval` sets it when the Studio opens. */
  setRetrieval(mode: string): Promise<{ mode: string; dense: string }> {
    return this.send("POST", "/v1/retrieval", { mode });
  }

  /** The Library to browse: its newest sources, each with its first section's summary, and how many there are. */
  /** A conversation's parts as compaction archiving or a restart cut them, for lookup (platform design §70, roadmap §3.4). */
  syncEpisodes(
    conversation: string,
    parts: readonly { id: string; topic: string; text: string; complete?: boolean; wrong?: boolean; origin?: "restart" | "compaction" }[],
    revision?: number,
    ownerUid?: string,
  ): Promise<{ parts: number; revision?: number; content_digest?: string; engine_instance_id?: string; stale?: boolean; reason?: string }> {
    return this.send(
      "POST",
      `/v1/episodes/${encodeURIComponent(conversation)}`,
      {
        parts: parts.map(({ id, topic, text, complete, wrong, origin }) => ({ id, topic, text, complete: Boolean(complete), wrong: Boolean(wrong), ...(origin ? { origin } : {}) })),
        ...(revision !== undefined ? { revision } : {}),
        ...(ownerUid ? { owner_uid: ownerUid } : {}),
      } as unknown as JsonObject,
    );
  }

  episodeState(
    conversation: string,
    ownerUid?: string,
  ): Promise<{ conversation: string; owner_uid?: string; revision: number; content_digest?: string; parts?: number; engine_instance_id?: string }> {
    const query = ownerUid ? `?owner_uid=${encodeURIComponent(ownerUid)}` : "";
    return this.send("GET", `/v1/episodes/${encodeURIComponent(conversation)}/state${query}`);
  }

  searchEpisodes(
    conversation: string,
    query: string,
    minRevision?: number,
    ownerUid?: string,
    expectedDigest?: string,
  ): Promise<{ parts: { id: string; topic: string; wrong?: boolean; origin?: "restart" | "compaction" }[]; revision?: number; content_digest?: string; engine_instance_id?: string; stale?: boolean }> {
    const params = new URLSearchParams({ query });
    if (minRevision !== undefined) params.set("min_revision", String(minRevision));
    if (ownerUid) params.set("owner_uid", ownerUid);
    if (expectedDigest) params.set("expected_digest", expectedDigest);
    return this.send("GET", `/v1/episodes/${encodeURIComponent(conversation)}/search?${params.toString()}`);
  }

  readEpisode(
    conversation: string,
    part: string,
    minRevision?: number,
    ownerUid?: string,
    expectedDigest?: string,
  ): Promise<{ id: string; topic: string; wrong: boolean; text: string; complete: boolean; origin?: "restart" | "compaction"; revision?: number; content_digest?: string; engine_instance_id?: string }> {
    const params = new URLSearchParams();
    if (minRevision !== undefined) params.set("min_revision", String(minRevision));
    if (ownerUid) params.set("owner_uid", ownerUid);
    if (expectedDigest) params.set("expected_digest", expectedDigest);
    const qs = params.toString();
    return this.send("GET", `/v1/episodes/${encodeURIComponent(conversation)}/${encodeURIComponent(part)}${qs ? `?${qs}` : ""}`);
  }

  /** What cited handles are, in their owners' words: runs and artifacts by what they measured, datasets by name and
   * dates, with the study or dataset each belongs to (platform design §175). */
  evidenceLabels(handles: readonly string[]): Promise<{ labels: Record<string, EvidenceLabel> }> {
    return this.send("POST", "/v1/outputs/evidence-labels", { handles: [...handles] } as unknown as JsonObject);
  }

  /** Host ending checks observe exact identity only; failures and permissions are not nonexistence. */
  async evidenceIdentities(references: readonly string[], scope: EngineScope, signal?: AbortSignal): Promise<{ reference: string; status: "known" | "unknown" | "unverifiable" }[]> {
    return (await this.send<{ identities: { reference: string; status: "known" | "unknown" | "unverifiable" }[] }>("POST", "/v1/evidence/identities", { references: [...references], scope } as unknown as JsonObject, signal)).identities;
  }

  /** The user's conversations held for history search, by the `updated` time each was read at (platform design §171). */
  turnsTaken(): Promise<{ taken: Record<string, number> }> {
    return this.send("GET", "/v1/conversation-turns/taken");
  }

  syncTurns(conversation: string, updated: number, turns: readonly ConversationTurn[]): Promise<{ turns: number }> {
    return this.send("POST", `/v1/conversation-turns/${encodeURIComponent(conversation)}`, { updated, turns } as unknown as JsonObject);
  }

  removeTurns(conversation: string): Promise<{ removed: string }> {
    return this.send("DELETE", `/v1/conversation-turns/${encodeURIComponent(conversation)}`);
  }

  /** One symbol's bars in both price bases, with its membership, tradability and ST each session (§186). */
  marketBars(dataset: string, symbol: string, window: { start?: string; end?: string } = {}): Promise<JsonObject> {
    const query = new URLSearchParams(Object.entries(window).filter((entry): entry is [string, string] => Boolean(entry[1])));
    return this.send("GET", `/v1/market/${encodeURIComponent(dataset)}/${encodeURIComponent(symbol)}${query.size ? `?${query}` : ""}`);
  }

  /** What a run held, symbol by symbol, from its receipt (§186). */
  runHoldings(run: string): Promise<JsonObject> {
    return this.send("GET", `/v1/runs/${encodeURIComponent(run)}/holdings`);
  }

  /** A run's fills, weights and holding periods in one symbol, from its receipt (§186). */
  runHolding(run: string, symbol: string): Promise<JsonObject> {
    return this.send("GET", `/v1/runs/${encodeURIComponent(run)}/holdings/${encodeURIComponent(symbol)}`);
  }

  /** Each session a run traded: its rebalance's intent and fills (§187). */
  runRebalances(run: string): Promise<JsonObject> {
    return this.send("GET", `/v1/runs/${encodeURIComponent(run)}/rebalances`);
  }

  /** How a run held its money by day: names, the largest, cash and industries (§187). */
  runExposure(run: string): Promise<JsonObject> {
    return this.send("GET", `/v1/runs/${encodeURIComponent(run)}/exposure`);
  }

  /** Downloads under way, with what each is and the stage it has reached (§229). */
  dataOperations(): Promise<{ operations: DataOperation[] }> {
    return this.send("GET", "/v1/data/operations");
  }

  /** The data connectors with the snapshot families they made (§188). */
  dataSources(): Promise<{ sources: (JsonObject & { id: string; status: string; plugin?: string; families: (JsonObject & { ids: string[] })[] })[] }> {
    return this.send("GET", "/v1/data/sources");
  }

  /** Non-blocking web search health & fallback status (RAQS-WEB-01). */
  webStatus(): Promise<{
    ok: boolean;
    mode: "primary" | "fallback" | "unavailable";
    active_provider: string | null;
    primary: { provider: string; url: string; reachable: boolean; error: string | null };
    fallback: { enabled: boolean; provider: string; keyed: boolean; scope: string };
    reader: { provider: string; api_key_set: boolean };
    setup_hint: string;
  }> {
    return this.send("GET", "/v1/web/status");
  }

  /** The requests `query` is about among `conversations`, best first, with the passage that matched. */
  searchTurns(query: string, conversations: readonly string[], limit = 20): Promise<TurnSearch> {
    return this.send("POST", "/v1/conversation-turns/search", { query, conversations: [...conversations], limit } as unknown as JsonObject);
  }

  /** The offered tools `query` is about, as the retrieval core ranks them (platform design §69 step 4). */
  rankTools(query: string, documents: readonly { name: string; text: string }[]): Promise<{ tools: { name: string; score: number }[]; reranked: boolean; score_kind?: string; degraded?: boolean }> {
    return this.send("POST", "/v1/retrieval/tools", { query, tools: Object.fromEntries(documents.map((doc) => [doc.name, doc.text.slice(0, 2000)])) });
  }

  /** Workspace files whose text is about `query`, best first (platform design §69 step 4). */
  searchFiles(query: string, limit = 12): Promise<{ matches: { path: string; sha256: string | null; line: number; matched: string; excerpt: string }[]; index: string }> {
    return this.send("GET", `/v1/files/search?${new URLSearchParams({ query, limit: String(limit) })}`);
  }

  /** What a snapshot holds, as the platform knows it (platform design §71.1). */
  datasetFacts(dataset: string): Promise<DatasetFacts> {
    return this.send("GET", `/v1/datasets/${encodeURIComponent(dataset)}/facts`);
  }

  datasetRefreshSource(dataset: string): Promise<{ connector: string }> {
    return this.send("GET", `/v1/datasets/${encodeURIComponent(dataset)}/refresh-source`);
  }

  resourceCatalog(limit: number, signal?: AbortSignal): Promise<{ items: SourceCard[]; total: number }> {
    return this.send("GET", `/v1/resources?limit=${limit}`, undefined, signal);
  }

  /** Strictly authorized L1 hierarchical tree projection for PageIndex-style tree navigation (§3.2 L1). */
  resourceTree(
    options: { resourceIds?: readonly string[]; studyId?: string; maxNodesPerDoc?: number } = {},
    signal?: AbortSignal,
  ): Promise<NavigationTreeResult> {
    return this.send(
      "POST",
      "/v1/resources/tree",
      {
        resource_ids: options.resourceIds ? [...options.resourceIds] : [],
        ...(options.studyId ? { study_id: options.studyId } : {}),
        ...(options.maxNodesPerDoc ? { max_nodes_per_doc: options.maxNodesPerDoc } : {}),
      },
      signal,
    );
  }

  /** L0 read-only in-process DuckDB analytical SQL over pre-filtered authorized RAQS views (roadmap §3.6). */
  analyticalQuery(
    options: {
      sql?: string;
      datasetId?: string;
      artifactId?: string;
      studyId?: string;
      includeDataset?: boolean;
      adjusted?: boolean;
      limit?: number;
      timeoutS?: number;
    },
    signal?: AbortSignal,
  ): Promise<AnalyticalQueryResult> {
    return this.send(
      "POST",
      "/v1/analytical/query",
      {
        ...(options.sql !== undefined ? { sql: options.sql } : {}),
        ...(options.datasetId !== undefined ? { dataset_id: options.datasetId } : {}),
        ...(options.artifactId !== undefined ? { artifact_id: options.artifactId } : {}),
        ...(options.studyId !== undefined ? { study_id: options.studyId } : {}),
        ...(options.includeDataset !== undefined ? { include_dataset: options.includeDataset } : {}),
        ...(options.adjusted !== undefined ? { adjusted: options.adjusted } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.timeoutS !== undefined ? { timeout_s: options.timeoutS } : {}),
      },
      signal,
    );
  }

  /** Sections whose current text has no summary yet, with the text to summarize. */
  async pendingSummaries(limit: number, exclude: readonly string[] = []): Promise<PendingSummary[]> {
    return (await this.send<{ items: PendingSummary[] }>("POST", "/v1/resources/summaries/pending", { limit, exclude })).items;
  }

  storeSummaries(model: string, summaries: { text_sha: string; summary: string; coverage?: SummaryCoverage }[]): Promise<{ stored: number }> {
    return this.send("POST", "/v1/resources/summaries", { model, summaries });
  }

  /** Figures and tables with no note yet (§75), each with the image the documents model reads. */
  async pendingNotes(limit: number, exclude: readonly string[] = []): Promise<PendingNote[]> {
    return (await this.send<{ items: PendingNote[] }>("POST", "/v1/resources/notes/pending", { limit, exclude })).items;
  }

  storeNotes(model: string, notes: { note_key: string; note: string }[]): Promise<{ stored: number }> {
    return this.send("POST", "/v1/resources/notes", { model, notes });
  }

  async catalog(kind: CatalogKind): Promise<EngineTool[]> {
    return (await this.send<{ tools: EngineTool[] }>("GET", `/v1/catalog?kind=${kind}`)).tools;
  }

  /** One capability call. Aborting the signal asks the engine to stop the computation, then rejects. `secrets` are a
   * data connector's keys for this call alone (§190): sent apart from the arguments, which are recorded, and never kept. */
  async call(
    name: string,
    args: JsonObject,
    scope: EngineScope,
    callId: string,
    origin: JsonObject,
    signal?: AbortSignal,
    secrets?: Record<string, string>,
  ): Promise<JsonValue> {
    if (signal?.aborted) {
      throw new EngineError("cancelled", "The call was cancelled before dispatch", 499);
    }
    const requestToken = randomUUID();
    const reqAbort = new AbortController();
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      void this.cancel(callId, requestToken);
      // Give the Python engine a brief grace window to close sockets and reply with structured 409 cancelled;
      // if an upstream C extension still holds the thread, abort the local request cleanly so Studio never hangs.
      if (!graceTimer) {
        graceTimer = setTimeout(() => reqAbort.abort(new Error("Call cancelled")), 2_500);
        graceTimer.unref?.();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.inflight.set(requestToken, callId);
    try {
      const body = { name, arguments: args, scope, call_id: callId, request_token: requestToken, origin, ...(secrets && Object.keys(secrets).length ? { secrets } : {}) };
      const { result } = await this.send<{ result: JsonValue }>("POST", "/v1/call", body, reqAbort.signal, signal);
      if (signal?.aborted) {
        throw new EngineError("cancelled", "The call was cancelled", 499);
      }
      this.onCall?.(name);
      return result;
    } catch (error) {
      if (signal?.aborted && !(error instanceof EngineError)) {
        throw new EngineError("cancelled", "The call was cancelled", 499);
      }
      throw error;
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
      this.inflight.delete(requestToken);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Ask the engine to stop one computation. An interrupted study call is replayed, not recorded as its outcome. */
  async cancel(callId: string, requestToken?: string): Promise<void> {
    try {
      await this.send("POST", "/v1/calls/cancel", { call_id: callId, ...(requestToken ? { request_token: requestToken } : {}) }, AbortSignal.timeout(3_000));
    } catch (error) {
      log.warn("cancel request failed", { callId, ...errorFields(error) });
    }
  }

  /** Interrupt every call in flight, for a prompt shutdown that resumes the same calls on the next start. */
  async interruptAll(): Promise<void> {
    await Promise.all([...this.inflight.entries()].map(([requestToken, callId]) => this.cancel(callId, requestToken)));
  }

  /** `title` is the question in the user's own words: what reports and lists show. */
  /** Admit a study; started from a project's conversation, it joins that project. */
  /** `conversation` is where the study was started, for its report to lead back to; it is not part of its identity. */
  /** A backtest's records as CSV, every row the result page holds under `query` (platform design §62). */
  resultExport(result: string, query: JsonObject, origin?: JsonObject): Promise<{ artifact_id: string; section: string; rows: number; columns: string[]; csv: string }> {
    return this.send("POST", `/v1/results/${encodeURIComponent(result)}/export`, { ...query, ...(origin ? { origin } : {}) });
  }

  /** A draft study.draft or learning.draft kept as it was checked. */
  studyDraft(draftId: string): Promise<{ request: JsonObject; title?: string }> {
    return this.send("GET", `/v1/study-drafts/${encodeURIComponent(draftId)}`);
  }

  createStudy(requestBody: JsonObject, runtime: JsonObject, studyId: string, title?: string, project?: string, conversation?: string): Promise<StudyRecord> {
    return this.send("POST", "/v1/studies", { request: requestBody, runtime, study_id: studyId, ...(title ? { title } : {}), ...(project ? { project } : {}), ...(conversation ? { conversation } : {}) });
  }

  async projects(archived = false): Promise<ProjectView[]> {
    return (await this.send<{ projects: ProjectView[] }>("GET", `/v1/projects${archived ? "?archived=true" : ""}`)).projects;
  }

  project(id: string, signal?: AbortSignal): Promise<ProjectView> {
    return this.send("GET", `/v1/projects/${encodeURIComponent(id)}`, undefined, signal);
  }

  createProject(spec: ProjectSpec): Promise<ProjectView> {
    return this.send("POST", "/v1/projects", spec);
  }

  updateProject(id: string, spec: ProjectSpec): Promise<ProjectView> {
    return this.send("PUT", `/v1/projects/${encodeURIComponent(id)}`, spec);
  }

  linkProject(id: string, kind: "study" | "resource" | "dataset", ref: string): Promise<ProjectView> {
    return this.send("POST", `/v1/projects/${encodeURIComponent(id)}/links`, { kind, ref });
  }

  unlinkProject(id: string, kind: "study" | "resource" | "dataset", ref: string): Promise<ProjectView> {
    return this.send("DELETE", `/v1/projects/${encodeURIComponent(id)}/links?kind=${kind}&ref=${encodeURIComponent(ref)}`);
  }

  /** Create, rename or delete one of a project's folders (§131); members keep their ids and paths. */
  projectFolder(id: string, change: FolderChange): Promise<ProjectFolders> {
    return this.send("POST", `/v1/projects/${encodeURIComponent(id)}/folders`, change);
  }

  /** Put a member in a folder, or at the project root with `folder` null. */
  placeInProject(id: string, kind: PlacedKind, ref: string, folder: string | null): Promise<ProjectFolders> {
    return this.send("POST", `/v1/projects/${encodeURIComponent(id)}/placements`, { kind, ref, folder });
  }

  /** The object left this project through its own owner: drop this project's placement only. */
  unplaceFromProject(id: string, kind: PlacedKind, ref: string): Promise<ProjectFolders> {
    return this.send("POST", `/v1/projects/${encodeURIComponent(id)}/unplace`, { kind, ref });
  }

  archiveProject(id: string, archived: boolean): Promise<ProjectView> {
    return this.send("POST", `/v1/projects/${encodeURIComponent(id)}/archive`, { archived });
  }

  /** The study as a research report: its narrative, and numbers and curves from the engine's receipts. `run` names
   * the strategy shown in full; by default the selected or only one. */
  report(studyId: string, run?: string): Promise<JsonObject> {
    return this.send("GET", `/v1/studies/${studyId}/report${run ? `?run=${encodeURIComponent(run)}` : ""}`);
  }

  study(studyId: string): Promise<StudyRecord> {
    return this.send("GET", `/v1/studies/${studyId}`);
  }

  /** A conversation's outputs as its records say now; those no longer derived become `taken_back` or `replaced`.
   * `released`: the conversation is being removed, and what it still names stays, marked as from a removed conversation. */
  syncOutputs(conversation: string, project: string | null, outputs: readonly OutputSpec[], released = false, takenBack?: TakenBack): Promise<{ outputs: string[]; changed: number }> {
    return this.send("POST", "/v1/outputs/sync", { conversation, project, outputs, ...(released ? { released } : {}), ...(takenBack ? { taken_back: takenBack } : {}) });
  }

  publishOutput(conversation: string, project: string | null, request: string, output: OutputSpec): Promise<OutputPublication> {
    return this.send("POST", "/v1/outputs/publish", { conversation, project, request, output });
  }

  outputPublication(id: string, publication: string): Promise<OutputPublication> {
    return this.send("GET", `/v1/outputs/${encodeURIComponent(id)}/publications/${encodeURIComponent(publication)}`);
  }

  outputPublications(id: string): Promise<{ items: OutputPublicationIndex[] }> {
    return this.send("GET", `/v1/outputs/${encodeURIComponent(id)}/publications`);
  }

  publishedEvidence(id: string, publication: string, reference: string, offset = 0): Promise<JsonObject> {
    return this.send("GET", `/v1/outputs/${encodeURIComponent(id)}/publications/${encodeURIComponent(publication)}/evidence?${new URLSearchParams({ reference, offset: String(offset) })}`);
  }

  publishedReport(id: string, publication: string, index: number): Promise<JsonObject> {
    return this.send("GET", `/v1/outputs/${encodeURIComponent(id)}/publications/${encodeURIComponent(publication)}/reports/${index}`);
  }

  /** The user keeps an output at hand, or lets it go. */
  pinOutput(id: string, pinned: boolean): Promise<{ id: string; pinned: boolean }> {
    return this.send("POST", `/v1/outputs/${encodeURIComponent(id)}/pin`, { pinned });
  }

  /** The factor library (platform design §47): every signal measured, with its evaluations. */
  factors(filter: { query?: string; dataset?: string; measured?: boolean; pinned?: boolean; strategy?: string; limit?: number; offset?: number } = {}): Promise<{ factors: JsonObject[]; total: number; next_offset: number | null }> {
    const query = new URLSearchParams(Object.entries(filter).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])));
    return this.send("GET", `/v1/factors${query.size ? `?${query}` : ""}`);
  }

  factor(id: string): Promise<JsonObject> {
    return this.send("GET", `/v1/factors/${encodeURIComponent(id)}`);
  }

  pinFactor(id: string, pinned: boolean): Promise<{ id: string; pinned: boolean }> {
    return this.send("POST", `/v1/factors/${encodeURIComponent(id)}/pin`, { pinned });
  }

  /** Measure a factor on the days after its evaluation; kept until the data moves. */
  trackFactor(id: string): Promise<{ since: JsonObject[] }> {
    return this.send("POST", `/v1/factors/${encodeURIComponent(id)}/track`, {});
  }

  relatedFactors(id: string): Promise<{ related: JsonObject[] }> {
    return this.send("POST", `/v1/factors/${encodeURIComponent(id)}/related`, {});
  }

  /** What a data update leaves to do: custom factors to compute on newer data, factors to follow since evaluation. */
  factorsPending(): Promise<{ recompute: string[]; track: string[] }> {
    return this.send("GET", "/v1/factors/pending");
  }

  recomputeFactor(id: string): Promise<JsonObject> {
    return this.send("POST", `/v1/factors/${encodeURIComponent(id)}/recompute`, {});
  }

  /** Record every search run and custom factor from before the library existed; idempotent. */
  backfillFactors(): Promise<{ recorded: number }> {
    return this.send("POST", "/v1/factors/backfill", {});
  }

  /** The same canonical bounded attachment projection used by output list/detail; no source body is read. */
  outputAttachment(ref: string): Promise<OutputAttachment> {
    return this.send("POST", "/v1/outputs/attachment", { ref });
  }

  outputs(filter: OutputFilter = {}, signal?: AbortSignal): Promise<{ outputs: OutputView[]; total: number; next_offset: number | null }> {
    const query = new URLSearchParams(Object.entries(filter).flatMap(([key, value]) => (value === undefined || value === "" ? [] : [[key, String(value)]])));
    return this.send("GET", `/v1/outputs${query.size ? `?${query}` : ""}`, undefined, signal);
  }

  /** A project's outputs without their bodies, newest first, kept ones included: what a tree counts and orders (§193 P1). */
  outputsIndex(project: string, signal?: AbortSignal): Promise<{ items: { id: string; updated: number; state: string }[] }> {
    return this.send("GET", `/v1/outputs/index?project=${encodeURIComponent(project)}`, undefined, signal);
  }

  /** The outputs that hold each workspace file, by path: as their text or attached, in every state they are kept in (§132). */
  fileHolders(): Promise<Record<string, FileHolder[]>> {
    return this.send("GET", "/v1/outputs/file-holders");
  }

  outputBodyWorkReferences(versions: readonly { path: string; sha256: string }[], signal?: AbortSignal): Promise<{ references: string[][] }> {
    return this.send("POST", "/v1/outputs/body-work-references", { versions }, signal);
  }

  /** One output; with `current`, refused once it no longer holds (its request taken back, its work replaced). */
  output(id: string, options: { current?: boolean } = {}): Promise<OutputView> {
    return this.send("GET", `/v1/outputs/${encodeURIComponent(id)}${options.current ? "?current=true" : ""}`);
  }

  /** Tell the engine the user's conversation each study was started in; it records those it had otherwise. */
  recordStarts(starts: Record<string, string>): Promise<{ changed: string[] }> {
    return this.send("POST", "/v1/studies/started", { starts });
  }

  /** The diagnosis a finished learning study cited last; null before it finished. */
  async studyDiagnosis(studyId: string): Promise<(JsonObject & { artifact_id: string }) | null> {
    return (await this.send<{ diagnosis: (JsonObject & { artifact_id: string }) | null }>("GET", `/v1/studies/${studyId}/diagnosis`)).diagnosis;
  }

  brief(studyId: string): Promise<JsonObject> {
    return this.send("GET", `/v1/studies/${studyId}/brief`);
  }

  /** Start or resume a study; the engine refuses a runtime identity other than the admitted one. */
  /** A finished research study run again under its own request, for learning's acceptance (platform design §43): it
   * counts as no trial, never reads the holdout, keeps no output and is listed nowhere. Begun with the runtime returned. */
  replayStudy(studyId: string, runtime: JsonObject, replayId?: string): Promise<StudyRecord & { runtime: JsonObject }> {
    return this.send("POST", `/v1/studies/${studyId}/replay`, { runtime, ...(replayId ? { replay_id: replayId } : {}) });
  }

  begin(studyId: string, runtime: JsonObject): Promise<StudyRecord> {
    return this.send("POST", `/v1/studies/${studyId}/begin`, { runtime });
  }

  /** New words for a finished study's report on its existing evidence; the earlier version stays in the record. */
  reviseReport(studyId: string, report: StudyReport, reason: string, evidenceRefs: string[] = []): Promise<{ study_id: string; report_version: number }> {
    return this.send("POST", `/v1/studies/${studyId}/revise`, { report, reason, evidence_refs: evidenceRefs });
  }

  finish(studyId: string, summary: string, evidenceRefs: string[], deliveries: JsonObject[], candidateRun?: string, report?: StudyReport): Promise<StudyRecord> {
    return this.send("POST", `/v1/studies/${studyId}/finish`, {
      summary,
      evidence_refs: evidenceRefs,
      deliveries,
      ...(candidateRun ? { candidate_run: candidateRun } : {}),
      ...(report ? { report } : {}),
    });
  }

  stop(studyId: string, state: "paused" | "cancelled" | "failed" | "budget_exhausted", reason: string) {
    return this.send<StudyRecord>("POST", `/v1/studies/${studyId}/stop`, { state, reason });
  }

  /** Rank completed studies' nominations under their shared measurement, with every experiment counted as a trial.
   * The team's output carries the ranking (platform design §46). */
  compareCohort(members: { study_id: string; run_id: string }[], searched: string[] = [], options?: { allowSingle: boolean }): Promise<CohortComparison> {
    return this.send("POST", "/v1/cohorts", { members, searched, ...(options?.allowSingle ? { allow_single: true } : {}) });
  }

  /** Fixed rules each evaluated once on the sealed window, compared there in the order given (the search ranking's). */
  compareSealed(studies: string[]): Promise<SealedComparison> {
    return this.send("POST", "/v1/cohorts/sealed", { studies });
  }

  /** Host model port only: admission never exposes a tool that can raise its own allowance. */
  admitModelCall(call: ModelCallAdmission, limits: ModelBudgetLimits): Promise<ModelBudgetRecord> {
    return this.send("POST", "/v1/model-budget/admit", { call, limits } as unknown as JsonObject);
  }

  settleModelCall(receipt: ModelCallSettlement): Promise<ModelBudgetRecord> {
    return this.send("POST", "/v1/model-budget/settle", receipt as unknown as JsonObject);
  }

  modelBudgetStatus(requestRoot?: string): Promise<ModelBudgetTotals> {
    return this.send("GET", `/v1/model-budget${requestRoot ? `?request_root=${encodeURIComponent(requestRoot)}` : ""}`);
  }

  /** Run 1.5x / 2x cost-stress, +1 bar delay, and capacity-curve stress suite on an existing backtest run (GAP-Q-02). */
  stressBacktest(body: { artifact_id?: string; run_id?: string; study_id?: string; multipliers?: number[]; cost_multipliers?: number[]; delay_bars?: number[]; capacity_scales?: number[] }): Promise<JsonObject> {
    return this.send("POST", "/v1/backtests/stress", body as unknown as JsonObject);
  }

  /** Run institutional subledger conservation reconciliation against a real recorded receipt or run (W3-Q-P0-06). */
  reconcileSubledger(body: {
    kind: "index_enhanced" | "borrowable_long_short" | "index_futures_overlay";
    receipt?: JsonObject;
    artifact_id?: string;
    run_id?: string;
    study_id?: string;
    pit_benchmark_weights?: Record<string, Record<string, number>>;
    pit_borrow_by_date?: Record<string, Record<string, JsonObject>>;
    max_active_industry?: number;
    max_active_size?: number;
    max_tracking_error?: number;
    tracking_error_slack?: number;
    industries_by_date?: Record<string, Record<string, string>>;
    size_z_by_date?: Record<string, Record<string, number>>;
    tol?: number;
  }): Promise<JsonObject> {
    return this.send("POST", "/v1/subledgers/reconcile", body as unknown as JsonObject);
  }

  /** Revoke provider/feature/derived dataset compute caches (AQR-DEEP-R-Q11 / GAP-R-09). */
  revokeCache(body: { dataset_id?: string; dataset?: string; purge_entries?: boolean; scope?: "all" | "provider" | "feature" | "dataset" } = {}): Promise<JsonObject> {
    const payload = {
      ...(body.dataset_id || body.dataset ? { dataset_id: body.dataset_id ?? body.dataset } : {}),
      ...(body.purge_entries !== undefined ? { purge_entries: body.purge_entries } : {}),
      ...(body.scope ? { scope: body.scope } : {}),
    };
    return this.send("POST", "/v1/cache/revoke", payload as unknown as JsonObject);
  }

  /** Run strict non-PIT industry contamination audit on a single dataset (P0-RAQS-02 / GAP-R-09). */
  auditDatasetNonPitIndustry(dataset: string): Promise<JsonObject> {
    return this.send("GET", `/v1/datasets/${encodeURIComponent(dataset)}/audit-non-pit-industry`);
  }

  // The asset plane: one lifecycle for skills, memory, strategies and agents.

  async assets(kind: string, preview?: string): Promise<AssetItem[]> {
    const params = new URLSearchParams({ kind, ...(preview ? { proposal_id: preview } : {}) });
    return (await this.send<{ items: AssetItem[] }>("GET", `/v1/assets?${params}`)).items;
  }

  /** The agent organization: each node, its parent and children, what it has mounted, and the skills it could mount. A
   * trial (`preview`) reads its own organization (§305), as a node's view does. */
  organization(preview?: string): Promise<Organization> {
    return this.send("GET", `/v1/organization${preview ? `?proposal_id=${encodeURIComponent(preview)}` : ""}`);
  }

  /** Keep what the user stated as lasting: a line of the UserCard, or a memory entry in force at once. */
  saveMemory(entry: MemoryQualification & { scope: string; owner: string; kind: string; text: string; applies?: string; source: JsonObject; replaces?: string }, signal?: AbortSignal): Promise<JsonObject> {
    return this.send("POST", "/v1/memory", entry as unknown as JsonObject, signal);
  }

  /** Submit a confirmation-gated backfill candidate (organization rule, rule update, or user-narrowed scope) into the engine proposal queue without activating it. */
  proposeMemory(entry: MemoryQualification & { scope: string; owner: string; kind: string; text: string; applies?: string; source: JsonObject; replaces?: string; reason: string }, signal?: AbortSignal): Promise<JsonObject> {
    return this.send("POST", "/v1/memory/propose", entry as unknown as JsonObject, signal);
  }

  /** Synchronize a conversation's authoritative decision mode (`auto` | `approve` | `plan`) into the engine's transactional backfill fence. */
  setConversationMode(conversation: string, decisions: "auto" | "approve" | "plan"): Promise<ConversationFence> {
    return this.send("POST", "/v1/memory/conversation-mode", { conversation, decisions });
  }

  /** Read a conversation's authoritative decision mode & monotonic revision from the engine's transactional backfill fence. */
  getConversationMode(conversation: string): Promise<ConversationFence> {
    return this.send("GET", `/v1/memory/conversation-mode?conversation=${encodeURIComponent(conversation)}`);
  }

  /** Exclusive `Conversations`-owned control-plane fence update (decision mode, source_epoch pre-arm, or committed source invalidations with Ordering-B retraction). */
  setConversationFence(
    conversation: string,
    update: {
      decisions?: "auto" | "approve" | "plan";
      control_seq?: number;
      op_id?: string;
      bump_source_epoch?: boolean;
      invalidations?: SourceInvalidationSpec[];
      transitions?: ConversationFenceTransitionSpec[];
      expected_engine_instance_id?: string;
    },
  ): Promise<ConversationFence> {
    return this.send("POST", "/v1/memory/conversation-fence", {
      conversation,
      ...(update.decisions !== undefined ? { decisions: update.decisions } : {}),
      ...(update.control_seq !== undefined ? { control_seq: update.control_seq } : {}),
      ...(update.op_id ? { op_id: update.op_id } : {}),
      ...(update.bump_source_epoch ? { bump_source_epoch: true } : {}),
      ...(update.invalidations?.length ? { invalidations: update.invalidations } : {}),
      ...(update.transitions?.length ? { transitions: update.transitions } : {}),
      ...(update.expected_engine_instance_id ? { expected_engine_instance_id: update.expected_engine_instance_id } : {}),
    } as unknown as JsonObject);
  }

  /** Read-only conversation fence snapshot (`decisions`, `revision`, `source_epoch`, `control_seq`). */
  getConversationFence(conversation: string): Promise<ConversationFence> {
    return this.send("GET", `/v1/memory/conversation-fence?conversation=${encodeURIComponent(conversation)}`);
  }

  /** Fetch durable unacknowledged Engine memory exposure receipts for crash-safe `MemoryExposureDoc` replay. */
  pendingExposureReceipts(
    conversation?: string,
    limit = 200,
    signal?: AbortSignal,
  ): Promise<{ receipts: MemoryExposureReceipt[]; engine_instance_id?: string }> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (conversation) params.set("conversation", conversation);
    return this.send("GET", `/v1/memory/exposure-receipts?${params.toString()}`, undefined, signal);
  }

  /** Acknowledge Engine memory exposure receipts after they have durably committed into Harness `MemoryExposureDoc`. */
  ackExposureReceipts(ids: number[], engineInstanceId?: string): Promise<{ acknowledged: number; engine_instance_id?: string }> {
    return this.send(
      "POST",
      "/v1/memory/exposure-receipts/ack",
      { ids, ...(engineInstanceId ? { engine_instance_id: engineInstanceId } : {}) } as unknown as JsonObject,
    );
  }

  /** What a turn reads: the UserCard and the entries that matter now in full, and the index of the others. */
  /** `proposalId` is a replay's learned entry, read as if adopted. */
  /** What a turn reads of memory; with `methods`, a turn that hands work on also reads the method entries. */
  recallMemory(text: string, scopes: [string, string][], signal?: AbortSignal, proposalId?: string, methods = false, strategy: "baseline" | "adaptive" = "baseline"): Promise<Recalled> {
    return this.send(
      "POST",
      "/v1/memory/recall",
      { text, scopes, ...(proposalId ? { proposal_id: proposalId } : {}), ...(methods ? { methods } : {}), ...(strategy !== "baseline" ? { strategy } : {}) } as unknown as JsonObject,
      signal,
    );
  }

  /** Browse authorized memories in scope order, optionally filtered by scope/kind or including expired entries. */
  listMemory(
    scopes: [string, string][],
    options?: { scope?: string; kind?: string; includeExpired?: boolean; limit?: number; proposalId?: string; methods?: boolean },
  ): Promise<{ entries: MemoryIndexLine[] }> {
    return this.send("POST", "/v1/memory/list", {
      scopes,
      ...(options?.scope ? { scope: options.scope } : {}),
      ...(options?.kind ? { kind: options.kind } : {}),
      ...(options?.includeExpired ? { include_expired: true } : {}),
      ...(options?.limit ? { limit: options.limit } : {}),
      ...(options?.proposalId ? { proposal_id: options.proposalId } : {}),
      ...(options?.methods ? { methods: true } : {}),
    } as unknown as JsonObject);
  }

  /** Atomic single-RPC authorized snapshot of the caller's readable UserCard and memory entries (zero unauthorized leakage). */
  authorizedMemorySnapshot(
    scopes: [string, string][],
    options?: { includeExpired?: boolean; limit?: number; proposalId?: string; methods?: boolean },
    signal?: AbortSignal,
  ): Promise<AuthorizedMemorySnapshot> {
    return this.send(
      "POST",
      "/v1/memory/authorized-snapshot",
      {
        scopes,
        ...(options?.includeExpired ? { include_expired: true } : {}),
        ...(options?.limit ? { limit: options.limit } : {}),
        ...(options?.proposalId ? { proposal_id: options.proposalId } : {}),
        ...(options?.methods ? { methods: true } : {}),
      } as unknown as JsonObject,
      signal,
    );
  }

  /** Withdrawn memories, superseded content versions, and current readable state for version- and scope-aware hard-penetration scrubbing. */
  withdrawnMemories(
    scopes: [string, string][],
    includeActive = false,
    signal?: AbortSignal,
  ): Promise<WithdrawnMemoryState> {
    return this.send("POST", "/v1/memory/withdrawn", { scopes, ...(includeActive ? { include_active: true } : {}) } as unknown as JsonObject, signal);
  }

  /** The entries a conversation reads that a text is about, best first, as index lines (platform design §63.2). */
  searchMemory(text: string, scopes: [string, string][], limit?: number, proposalId?: string, methods = false): Promise<{ entries: MemoryIndexLine[] }> {
    return this.send("POST", "/v1/memory/search", { text, scopes, ...(limit ? { limit } : {}), ...(proposalId ? { proposal_id: proposalId } : {}), ...(methods ? { methods } : {}) } as unknown as JsonObject);
  }

  readMemory(id: string, scopes: [string, string][], proposalId?: string): Promise<MemoryQualification & { id: string; version: string; content_digest?: string; headline: string; applies: string; text: string; kind: string; scope: string }> {
    return this.send("POST", `/v1/memory/${encodeURIComponent(id)}/read`, { scopes, ...(proposalId ? { proposal_id: proposalId } : {}) } as unknown as JsonObject);
  }

  // The Memory Maintainer's reading and changes, and the memory page (platform design §49.9).
  memoryEntries(): Promise<{ entries: MemoryEntryView[]; card: { version: string | null; lines: { id: string; type: string; text: string }[] } }> {
    return this.send("GET", "/v1/memory/entries");
  }

  memoryChanges(limit = 100): Promise<{ changes: MemoryChange[] }> {
    return this.send("GET", `/v1/memory/changes?limit=${limit}`);
  }

  memoryEvents(pending = true, limit = 50): Promise<{ events: MemoryEvent[] }> {
    return this.send("GET", `/v1/memory/events?pending=${pending}&limit=${limit}`);
  }

  memoryHandled(events: number[], outcome: string): Promise<JsonObject> {
    return this.send("POST", "/v1/memory/events/handled", { events, outcome });
  }

  memorySimilar(id: string, limit = 5): Promise<{ entries: (MemoryEntryView & { shared_terms: number })[] }> {
    return this.send("GET", `/v1/memory/${encodeURIComponent(id)}/similar?limit=${limit}`);
  }

  memoryUses(id: string): Promise<{ uses: { node: string; kind: string; requests: number; last: number }[] }> {
    return this.send("GET", `/v1/memory/${encodeURIComponent(id)}/uses`);
  }

  memoryRescope(id: string, scope: string, owner: string, reason: string, evidence: string[], dryRun = false): Promise<MemoryChangeResult> {
    return this.send("POST", `/v1/memory/${encodeURIComponent(id)}/rescope`, { scope, owner, reason, evidence, ...(dryRun ? { dry_run: true } : {}) });
  }

  memoryMerge(
    entries: string[],
    scope: string,
    owner: string,
    text: string | undefined,
    reason: string,
    dryRun = false,
    expectedVersions?: Record<string, string>,
  ): Promise<MemoryChangeResult> {
    return this.send("POST", "/v1/memory/merge", {
      entries,
      scope,
      owner,
      ...(text !== undefined ? { text } : {}),
      reason,
      ...(dryRun ? { dry_run: true } : {}),
      ...(expectedVersions && Object.keys(expectedVersions).length ? { expected_versions: expectedVersions } : {}),
    });
  }

  memoryConflict(first: string, second: string, note: string, dryRun = false): Promise<MemoryChangeResult> {
    return this.send("POST", "/v1/memory/conflict", { first, second, note, ...(dryRun ? { dry_run: true } : {}) });
  }

  memoryRetire(id: string, reason: string, evidence: string[], dryRun = false): Promise<MemoryChangeResult> {
    return this.send("POST", `/v1/memory/${encodeURIComponent(id)}/retire`, { reason, evidence, ...(dryRun ? { dry_run: true } : {}) });
  }

  memoryTakeBack(change: number, reason: string): Promise<JsonObject> {
    return this.send("POST", `/v1/memory/changes/${change}/take-back`, { reason });
  }

  /** Entries that bear on `text` but that `node`, working in `project`, cannot read: what learning looks through for an
   * entry that did not reach an agent that needed it. */
  memoryUnreadable(text: string, node: string, project?: string, limit = 5): Promise<{ entries: MemoryEntryView[] }> {
    return this.send("POST", "/v1/memory/unreadable", { text: text.slice(0, 8000), node, ...(project ? { project } : {}), limit });
  }

  /** An entry that did not reach an agent that needed it (learning's diagnosis, stage 5), for the Maintainer. */
  memoryReach(entry: string, node: string, root: string, note: string): Promise<JsonObject> {
    return this.send("POST", "/v1/memory/reach", { entry, node, root, note });
  }

  forgetMemory(id: string, scopes: [string, string][]): Promise<JsonObject> {
    return this.send("POST", `/v1/memory/${encodeURIComponent(id)}/forget`, { scopes });
  }

  /** The model an agent's new conversations and work start on; null returns it to the default. */
  setAgentModel(id: string, model: { provider: string; modelId: string; thinking: string } | null): Promise<JsonObject> {
    return this.send("PUT", `/v1/agents/${encodeURIComponent(id)}/model`, { model });
  }

  editOrganization(tree: { nodes: Record<string, OrganizationNode> }, parentVersion: string | null, reason: string): Promise<Organization> {
    return this.send("PUT", "/v1/organization", { tree, parent_version: parentVersion, reason } as unknown as JsonObject);
  }

  /** An adopted agent's role in the organization, set by the user or, for an agent the platform ships, the platform. */
  setRole(node: string, role: { owns: string[]; notOwns: string[] }, reason: string, source: "user" | "platform" = "user"): Promise<Organization> {
    return this.send("PUT", `/v1/organization/${encodeURIComponent(node)}/role`, { role, reason, source });
  }

  /** Local packages: a skill file or a plugin, uploaded by the user, in force at once; a skill the user edits; and
   * their exports. */
  packages(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: JsonObject): Promise<JsonObject> {
    return this.send(method, `/v1/packages/${path}`, body);
  }

  /** An installed plugin as a plugin build starts from it (platform design §210.4): its editable skills and plugin
   * agents with their paths, its own manifest, and the files a change keeps byte for byte, at its exact version. */
  pluginDraft(plugin: string): Promise<{ plugin: string; version: string; component_basis: string; manifest: JsonObject; skills: { name: string; description: string; instructions: string; path: string }[]; agents: { name: string; description: string; tools: string[]; instructions: string; path: string }[]; kept: string[]; references?: Record<string, string> }> {
    return this.send("GET", `/v1/packages/plugins/${encodeURIComponent(plugin)}/draft`);
  }

  inspectPlugin(ref: string): Promise<JsonObject> {
    return this.send("GET", `/v1/packages/plugins/${encodeURIComponent(ref)}/inspect`);
  }

  /** A plugin build's files held as its trialled candidate (platform design §210.6): planned, checked and staged by the
   * importer, nothing installed. A Modify names the plugin, the version it started from and the base files it keeps. */
  stagePluginCandidate(body: { build_id: string; files: Record<string, string>; base?: string; parent_version?: string | null; component_basis?: string; keep?: string[]; references?: Record<string, string> }): Promise<PluginCandidate> {
    return this.send("POST", "/v1/packages/plugins/candidates", body as JsonObject);
  }

  /** Install a plugin build's trialled candidate exactly, over the base it started from; again returns its receipt. */
  publishPluginCandidate(proposal: string, body: { reviewer: string; findings: JsonObject[] }): Promise<{ plugin: string; version: string; proposal_id: string; review_ref: string; components: Record<string, string> }> {
    return this.send("POST", `/v1/packages/plugins/candidates/${encodeURIComponent(proposal)}/publish`, body as JsonObject);
  }

  /** Cards for exact skill identities, such as the ones a unit pinned at its start. */
  /** Register what a host-owned trial reads in place of the assets in force (platform design §302): candidates, and
   * assets at a version or absent (null). Its id is read wherever one candidate's proposal is (`preview`). */
  async trial(proposals: readonly string[], versions: Readonly<Record<string, string | null>>, baseline?: string): Promise<string> {
    return (await this.send<{ trial_id: string }>("POST", "/v1/assets/trials", { proposals: [...proposals], versions, ...(baseline ? { baseline } : {}) })).trial_id;
  }

  /** Adopt part of a package (§303): the chosen candidates are judged again as a package of their own; the rest are
   * declined with the user's reason. */
  async splitPackage(proposalId: string, keep: readonly string[], reason: string): Promise<string> {
    return ((await this.send("POST", `/v1/assets/proposals/${encodeURIComponent(proposalId)}/split`, { keep: [...keep], reason } as unknown as JsonObject)) as { joint: string }).joint;
  }

  /** A package of a revision study leaves the user's queue unadopted, with the reason (§302): judged in shadow, or
   * replaced by its member's next revision. */
  async withdrawJoint(joint: string, reason: string): Promise<string[]> {
    return ((await this.send("POST", `/v1/assets/joints/${encodeURIComponent(joint)}/withdraw`, { reason } as unknown as JsonObject)) as { withdrawn: string[] }).withdrawn;
  }

  async skillCards(ids: readonly string[], signal?: AbortSignal, proposalId?: string, hints = false): Promise<MountCard[]> {
    const query = new URLSearchParams({ ids: ids.join(",") });
    if (proposalId) query.set("proposal_id", proposalId);
    if (hints) query.set("hints", "true");
    return (await this.send<{ skills: MountCard[] }>("GET", `/v1/skills?${query}`, undefined, signal)).skills;
  }

  /** Read version-keyed derived routing hints for an exact Skill `(asset_id, version)`. */
  async getSkillHints(assetId: string, version: string): Promise<SkillRoutingHints | null> {
    const query = new URLSearchParams({ asset_id: assetId, version });
    return (await this.send<{ hints: SkillRoutingHints | null }>("GET", `/v1/skills/hints?${query}`)).hints;
  }

  /** Active skill versions lacking derived routing hints, plus sibling catalog overview for boundary contrast. */
  pendingSkillHints(limit = 20, exclude: readonly string[] = []): Promise<{ items: PendingSkillHint[]; catalog: { id: string; name: string; scope: string }[] }> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (exclude.length) query.set("exclude", exclude.join(","));
    return this.send("GET", `/v1/skills/hints/pending?${query}`);
  }

  /** Persist version-keyed derived routing hints for an exact immutable Skill `(asset_id, version)`. */
  putSkillHints(body: { asset_id: string; version: string; triggers: string[]; boundaries: string[]; generator?: string }): Promise<SkillRoutingHints> {
    return this.send("PUT", "/v1/skills/hints", body as unknown as JsonObject);
  }

  /** Read-only audit inventory of historical runs for non-PIT industry usage, with explicit denominators and unverifiable blind spots (R2-I). */
  auditNonPitIndustry(): Promise<{
    total_runs: number;
    verified_runs: number;
    clean_runs: number;
    completed_affected: { run_id: string; task_id: string; dataset: string; split: string; purpose: string; status: string; classification: "completed_affected"; industry_pit_grade: string | null; usages: string[] }[];
    completed_affected_count: number;
    incomplete_configured: { run_id: string; task_id: string; dataset: string; split: string; purpose: string; status: string; classification: "incomplete_configured"; industry_pit_grade: string | null; usages: string[] }[];
    incomplete_configured_count: number;
    unverifiable_runs: { run_id: string; task_id: string; dataset: string | null; split: string; purpose: string; status: string; reason: string; detail: string }[];
    unverifiable_count: number;
    complete_coverage: boolean;
    affected_runs: { run_id: string; task_id: string; dataset: string; split: string; purpose: string; status: string; classification: "completed_affected" | "incomplete_configured"; industry_pit_grade: string | null; usages: string[] }[];
    count: number;
  }> {
    return this.send("GET", "/v1/audit/non-pit-industry");
  }

  /** One part of a skill package: its SKILL.md by default, or a reference or script by path. */
  readSkill(ref: string, part: string | undefined, offset: number, proposalId?: string): Promise<SkillPage> {
    const query = new URLSearchParams({ offset: String(offset), ...(part ? { part } : {}) });
    if (proposalId) query.set("proposal_id", proposalId);
    return this.send("GET", `/v1/skills/${encodeURIComponent(ref)}?${query}`);
  }

  /** Run one of a skill's scripts in the sandbox; helper output, not research evidence. */
  runSkill(run: { skill: string; script: string; arguments: string[]; input: string; proposal_id?: string }): Promise<JsonObject> {
    return this.send("POST", "/v1/skills/run", run as unknown as JsonObject);
  }

  /** What one node has mounted now (skills, connectors) and who it may hand work to. */
  /** One agent's view of the organization; a trial (`preview`) reads its own organization (§304). */
  organizationNode(node: string, preview?: string, hints = false): Promise<NodeView> {
    const query = new URLSearchParams();
    if (preview) query.set("proposal_id", preview);
    if (hints) query.set("hints", "true");
    const suffix = query.toString();
    return this.send("GET", `/v1/organization/${encodeURIComponent(node)}${suffix ? `?${suffix}` : ""}`);
  }

  assetHistory(assetId: string): Promise<AssetHistory> {
    return this.send("GET", `/v1/assets/${encodeURIComponent(assetId)}`);
  }

  /** Every adopted strategy with how it has done since its research, or why it cannot be followed. */
  async strategiesTracking(): Promise<StrategyTracking[]> {
    return ((await this.send("GET", "/v1/strategies/tracking")) as { strategies: StrategyTracking[] }).strategies;
  }

  /** Measure a strategy on the newer trading days it has not been measured on. */
  trackStrategy(strategyId: string): Promise<StrategyTracking> {
    return this.send("POST", `/v1/strategies/${encodeURIComponent(strategyId)}/tracking`, {});
  }

  /** Adopted, waiting and declined overlap, including the user's reason: the engine's canonical duplicate gate. */
  async similarAssets(kind: string, name: string, scope: string): Promise<SimilarAsset[]> {
    return (await this.send<{ similar: SimilarAsset[] }>("POST", "/v1/assets/similar", { kind, name, scope })).similar;
  }

  /** Install or update something the platform owns, such as its built-in Strategy Researcher. */
  installAsset(assetId: string, asset: JsonObject, parentVersion: string | null, reason: string): Promise<JsonObject> {
    return this.send("POST", `/v1/assets/${encodeURIComponent(assetId)}/install`, { asset, parent_version: parentVersion, reason });
  }

  /** How automatic research went per strategy, as learning may read it: campaign results and versions' later record. */
  async improvementOutcomes(): Promise<{ strategy: string; campaigns: Record<string, number>; rounds: number; rules_kept: boolean; produced: { decision: string; after_research: JsonObject | null }[] }[]> {
    return ((await this.send("GET", "/v1/improvement/outcomes")) as { loops: never[] }).loops;
  }

  /** Each organization node's work over recent days: its requests and work units, per day, how its work came back,
   * what it is in now. */
  workActivity(days = 14): Promise<WorkActivity> {
    return this.send("GET", `/v1/work-facts/activity?days=${days}`);
  }

  /** Every strategy with automatic research: the campaign under way and its open round, and whether one is due. */
  async improvementLoops(): Promise<ImprovementLoop[]> {
    return ((await this.send("GET", "/v1/improvement")) as { loops: ImprovementLoop[] }).loops;
  }

  improvementStatus(strategyId: string): Promise<ImprovementStatus> {
    return this.send("GET", `/v1/improvement/${encodeURIComponent(strategyId)}`);
  }

  /** What starting automatic research would set, for the user to confirm or change before it starts. */
  improvementDraft(strategyId: string): Promise<JsonObject> {
    return this.send("GET", `/v1/improvement/${encodeURIComponent(strategyId)}/draft`);
  }

  /** Start a campaign: the user's act, or the next one once newer data gives a fresh test. */
  /** Automatic research on a question, from the draft the assistant made of it (§43.9). */
  startQuestion(draft: JsonObject): Promise<ImprovementStatus> {
    return this.send("POST", "/v1/improvement/lines", draft);
  }

  startImprovement(strategyId: string, body: { settings?: JsonObject; changes?: JsonObject; reason?: string }): Promise<ImprovementStatus> {
    return this.send("POST", `/v1/improvement/${encodeURIComponent(strategyId)}`, body as JsonObject);
  }

  configureImprovement(strategyId: string, body: JsonObject): Promise<ImprovementStatus> {
    return this.send("PUT", `/v1/improvement/${encodeURIComponent(strategyId)}/settings`, body);
  }

  /** The user asks the campaign under way to finish: its best configuration is tested now. */
  finishImprovement(strategyId: string): Promise<ImprovementStatus> {
    return this.send("POST", `/v1/improvement/${encodeURIComponent(strategyId)}/finish`, {});
  }

  /** Read a retained campaign and its own measurement goal; no research or validation is started. */
  improvementCampaign(strategyId: string, campaignId: string): Promise<ImprovementCampaign> {
    return this.send("GET", `/v1/improvement/${encodeURIComponent(strategyId)}/campaigns/${encodeURIComponent(campaignId)}`);
  }

  /** Conclude a finishing campaign, once: its best and the version in use on the test, and a proposal if better. */
  concludeCampaign(campaignId: string): Promise<ImprovementCampaign> {
    return this.send("POST", `/v1/improvement/campaigns/${encodeURIComponent(campaignId)}/conclude`, {});
  }

  /** How a strategy is measured: its rules in force and every change with its reason. */
  strategyRules(strategyId: string): Promise<JsonObject> {
    return this.send("GET", `/v1/strategies/${encodeURIComponent(strategyId)}/rules`);
  }

  /** The user's own change to how a strategy is measured: new rules, never an edit of the old ones. */
  changeStrategyRules(strategyId: string, body: { changes: JsonObject; reason: string }): Promise<JsonObject> {
    return this.send("PUT", `/v1/strategies/${encodeURIComponent(strategyId)}/rules`, body);
  }

  /** Measure a waiting next version beside the version in use again, under the strategy's rules in force. */
  compareProposal(proposalId: string): Promise<JsonObject> {
    return this.send("POST", `/v1/assets/proposals/${encodeURIComponent(proposalId)}/compare`, {});
  }

  /** Keep a waiting next version as a strategy of its own. */
  keepSeparately(proposalId: string, reviewRef: string, name?: string): Promise<{ asset_id: string; proposal_id: string; state: string }> {
    return this.send("POST", `/v1/assets/proposals/${encodeURIComponent(proposalId)}/separate`, { review_ref: reviewRef, ...(name ? { name } : {}) });
  }

  attachImprovement(strategyId: string, conversation: string): Promise<ImprovementStatus> {
    return this.send("POST", `/v1/improvement/${encodeURIComponent(strategyId)}/conversation`, { conversation });
  }

  /** The campaign's next round, its parent and direction drawn by the engine; the open one if there is one. */
  claimRound(strategyId: string): Promise<ImprovementRound> {
    return this.send("POST", `/v1/improvement/${encodeURIComponent(strategyId)}/claim`, {});
  }

  roundBrief(roundId: string): Promise<{ round: string; index: number; campaign: number; campaign_id: string; strategy: { id: string; name: string }; direction: { name: string; meaning: string }; summary: string; handoff: string }> {
    return this.send("GET", `/v1/improvement/rounds/${encodeURIComponent(roundId)}/brief`);
  }

  roundDispatched(roundId: string): Promise<ImprovementRound> {
    return this.send("POST", `/v1/improvement/rounds/${encodeURIComponent(roundId)}/dispatched`, {});
  }

  settleRound(roundId: string): Promise<ImprovementRound> {
    return this.send("POST", `/v1/improvement/rounds/${encodeURIComponent(roundId)}/settle`, {});
  }

  failRound(roundId: string, reason: string): Promise<ImprovementRound> {
    return this.send("POST", `/v1/improvement/rounds/${encodeURIComponent(roundId)}/fail`, { reason });
  }

  /** Where each version of an asset came from and what became of each candidate for it. */
  assetLineage(assetId: string): Promise<AssetLineage> {
    return this.send("GET", `/v1/assets/${encodeURIComponent(assetId)}/lineage`);
  }

  /** `within` limits recall to an organization node's mounts now, or to the identities a unit pinned at its start;
   * `quick` is a turn's recommendation, ranked without the reranker or a model load (§69.3). */
  async recallAssets(text: string, kinds: readonly string[], limit: number, signal?: AbortSignal, within?: { node?: string; ids?: readonly string[]; preview?: string; hints?: boolean }, quick = false): Promise<AssetCard[]> {
    return (await this.recallAssetResult(text, kinds, limit, signal, within, quick)).items;
  }

  /** Public lookups consume health as well as cards; recommendations use the cards-only projection above. */
  async recallAssetResult(text: string, kinds: readonly string[], limit: number, signal?: AbortSignal, within?: { node?: string; ids?: readonly string[]; preview?: string; hints?: boolean }, quick = false): Promise<{ items: AssetCard[]; retrieval: { degraded: boolean } }> {
    const query = new URLSearchParams({ text, kinds: kinds.join(","), limit: String(limit), ...(quick ? { quick: "true" } : {}) });
    if (within?.node) query.set("node", within.node);
    if (within?.ids) query.set("ids", within.ids.join(","));
    if (within?.preview) query.set("proposal_id", within.preview);
    if (within?.hints) query.set("hints", "true");
    return this.send("GET", `/v1/assets/recall?${query}`, undefined, signal);
  }

  async proposals(state: "draft" | "adopted" | "rejected" | "superseded"): Promise<ProposalItem[]> {
    return (await this.send<{ items: ProposalItem[] }>("GET", `/v1/assets/proposals?state=${state}`)).items;
  }

  async assetActivations(sinceSec?: number, assetId?: string): Promise<AssetActivationEvent[]> {
    const query = new URLSearchParams();
    if (assetId) query.set("asset_id", assetId);
    if (sinceSec !== undefined) query.set("since", String(sinceSec));
    const qs = query.toString();
    return (await this.send<{ items: AssetActivationEvent[] }>("GET", `/v1/assets/activations${qs ? `?${qs}` : ""}`)).items;
  }

  /** `source_kind`: for evidence the proposal keeps as a projection, the kind of what it projects (a diagnosis, a capture). */
  async proposalEvidence(proposalId: string): Promise<{ ref: string; kind: string; source_kind?: string; content: string; shortened: boolean }[]> {
    return (await this.send<{ items: { ref: string; kind: string; source_kind?: string; content: string; shortened: boolean }[] }>("GET", `/v1/assets/proposals/${proposalId}/evidence`)).items;
  }

  /** Store a captured stretch of agent work as learning input; returns its artifact id. */
  /** `conversations`: the work and its units the capture covers; their work facts travel with it. */
  async captureExperience(source: JsonObject, transcript: JsonObject, conversations: string[] = []): Promise<string> {
    // Snapshot once: a retry cannot save a later caller mutation as the same attempted observation.
    const body = structuredClone({ source, transcript, conversations });
    const save = async () => (await this.send<{ artifact_id: string }>("POST", "/v1/experience", body)).artifact_id;
    try { return await save(); }
    catch (error) {
      // This endpoint writes immutable, content-addressed evidence. Other mutations never inherit this retry.
      if (error instanceof EngineError || !error || typeof error !== "object" || !("code" in error) || !["EPIPE", "ECONNRESET"].includes(String(error.code))) throw error;
      log.warn("retrying exact capture after transport loss", { code: String(error.code) });
      return await save();
    }
  }

  /** The host's facts about some conversations' work: per node, assets loaded, shown and read; the handoffs. With
   * `root`, only the facts of that root request: one turn of the conversation and the units it started. */
  workFactsMatrix(conversations: readonly string[], root?: string): Promise<JsonObject> {
    return this.send("POST", "/v1/work-facts/matrix", { conversations, ...(root ? { root } : {}) });
  }

  /** Healthy public capability lookups that served nothing, for the existing daily learning check (§77). */
  workMisses(days = 14): Promise<{ misses: CapabilityMiss[] }> {
    return this.send("GET", `/v1/work-facts/misses?days=${days}`);
  }

  /** How each asset version did in one piece of work, as judged; the engine checks each against its facts. */
  recordUsageJudgements(root: string, conversations: readonly string[], items: readonly { asset_id: string; version: string | null; verdict: string; reasons: string }[]): Promise<{ kept: number; refused: JsonObject[] }> {
    return this.send("POST", "/v1/usage-judgements", { root, conversations, items });
  }

  /** A captured stretch of work, for the host's own reading: what a replay starts from. */
  experience(artifactId: string): Promise<{ source: JsonObject; transcript: JsonObject; work_facts?: JsonObject }> {
    return this.send("GET", `/v1/experience/${encodeURIComponent(artifactId)}`);
  }

  /** Keep what replaying a learned candidate showed. */
  recordReplay(proposalId: string, replay: Omit<ReplayRecord, "artifact_id">): Promise<ReplayRecord> {
    return this.send("POST", `/v1/assets/proposals/${encodeURIComponent(proposalId)}/replay`, replay as unknown as JsonObject);
  }

  recordWorkFacts(facts: readonly WorkFact[]): Promise<{ added: number }> {
    return this.send("POST", "/v1/work-facts", { facts });
  }

  /** The shared change requests package revisions filed, newest first (§303). */
  async sharedRequests(): Promise<SharedRequest[]> {
    return ((await this.send("GET", "/v1/learning/shared-requests")) as { requests: SharedRequest[] }).requests;
  }

  /** Which agents read or were shown in full each asset over the last `days` days, by root requests (§303). */
  async workFactReaders(assets: readonly string[], days = 30): Promise<Record<string, Record<string, number>>> {
    if (!assets.length) return {};
    return ((await this.send("GET", `/v1/work-facts/readers?assets=${encodeURIComponent(assets.join(","))}&days=${days}`)) as { readers: Record<string, Record<string, number>> }).readers;
  }

  /** In how many root requests an asset (or one version of it) was loaded, listed and read. */
  workFactsOf(assetId: string, version?: string): Promise<{ asset_id: string; version: string | null; roots: { loaded: number; listed: number; read: number }; recent_roots: string[]; carriers: Carrier[]; nodes: string[]; judged: Record<string, number>; latest_negative: JsonObject | null; observations: { roots: number; judged: number; unjudged: number; unknown: number; meaning: string }; may_try_elsewhere: boolean }> {
    return this.send("GET", `/v1/work-facts/assets/${encodeURIComponent(assetId)}${version ? `?version=${encodeURIComponent(version)}` : ""}`);
  }

  /** The reflections kept on adopted learned changes, by proposal. */
  async learningOutcomes(proposals: string[]): Promise<Record<string, LearningOutcome>> {
    return (await this.send<{ outcomes: Record<string, LearningOutcome> }>("GET", `/v1/learning/outcomes?proposals=${encodeURIComponent(proposals.join(","))}`)).outcomes;
  }

  /** Keep the one reflection on an adopted learned change. */
  recordOutcome(outcome: LearningOutcome): Promise<LearningOutcome> {
    return this.send("POST", "/v1/learning/outcomes", outcome as unknown as JsonObject);
  }

  /** Keep the reruns of a corrected step as evidence a learning study reads. */
  async keepReruns(body: { capture: string; node: string; shortfall: string; scope: string; runs: { answer: string; has: string; process?: string }[]; reading: string; divergence?: string }): Promise<string> {
    return (await this.send<{ artifact_id: string }>("POST", "/v1/learning/reruns", body as unknown as JsonObject)).artifact_id;
  }

  /** Keep a learning study's probe as that study's own evidence, which its findings may cite and quote. */
  async keepProbe(body: { study: string; capture: string; node: string; trial: JsonObject; scope: string; before: string; after: string }): Promise<string> {
    return (await this.send<{ artifact_id: string }>("POST", "/v1/learning/probes", body as unknown as JsonObject)).artifact_id;
  }

  /** An agent build's candidate definition, with the working instructions adopting it sets as the agent's Playbook. */
  buildBasis(assetId: string): Promise<BuildBasis> {
    return this.send("GET", `/v1/assets/${encodeURIComponent(assetId)}/build-basis`);
  }

  buildCatalog(text: string, kinds: readonly string[], limit: number): Promise<JsonObject> {
    const query = new URLSearchParams({ text, kinds: kinds.join(","), limit: String(limit) });
    return this.send("GET", `/v1/assets/builds/catalog?${query}`);
  }

  checkBuild(assetId: string, basis: BuildBasis, mounts: string[], trial?: string, mountsRemove?: string[]): Promise<JsonObject> {
    return this.send("POST", "/v1/assets/builds/configuration", { asset_id: assetId, basis, mounts, ...(mountsRemove?.length ? { mounts_remove: mountsRemove } : {}), ...(trial ? { trial_id: trial } : {}) });
  }

  freezeBuild(assetId: string, basis: BuildBasis, mounts: string[], proposalId?: string, mountsRemove?: string[]): Promise<{ trial_id: string; mounts: string[] }> {
    return this.send("POST", "/v1/assets/builds/configuration", { asset_id: assetId, basis, mounts, ...(mountsRemove?.length ? { mounts_remove: mountsRemove } : {}), freeze: true, ...(proposalId ? { proposal_id: proposalId } : {}) });
  }

  publishBuild(body: { build_id: string; asset_id: string; asset: JsonObject; record: JsonObject; rationale: string; parent_version: string | null; basis: BuildBasis; mounts: string[]; mounts_remove?: string[]; playbook?: string; role?: { owns: string[]; notOwns: string[] }; reviewer: string; findings: JsonObject[] }): Promise<BuildPublication> {
    return this.send("POST", "/v1/assets/builds/publish", body);
  }

  proposeBuild(body: { build_id: string; asset_id: string; asset: JsonObject; record: JsonObject; rationale: string; parent_version: string | null; playbook?: string; role?: { owns: string[]; notOwns: string[] }; basis?: BuildBasis; mounts?: string[]; mounts_remove?: string[]; placement?: JsonObject; supersedes?: string }): Promise<Proposal> {
    return this.send("POST", "/v1/assets/proposals", body);
  }

  async reviewProposal(proposalId: string, body: { reviewer: string; findings: JsonObject[]; passed: boolean; trial_id?: string }): Promise<string> {
    return (await this.send<{ review_ref: string }>("POST", `/v1/assets/proposals/${proposalId}/review`, body)).review_ref;
  }

  /** `mountOn` places a new skill on these agents as it is adopted; `reason` is why the user declined it; `grant` is the
   * capabilities the user gives an agent as it is adopted, all it asks for when not given. */
  decideProposal(
    proposalId: string,
    reviewRef: string,
    approve: boolean,
    mountOn: string[] = [],
    reason = "",
    grant?: string[],
    expectedSourceEpochs?: Record<string, number>,
  ): Promise<{ proposal_id: string; state: string; version: string; receipt_id?: number }> {
    return this.send("POST", `/v1/assets/proposals/${proposalId}/decide`, {
      review_ref: reviewRef,
      approve,
      ...(mountOn.length ? { mount_on: mountOn } : {}),
      ...(reason ? { reason } : {}),
      ...(grant ? { grant } : {}),
      ...(expectedSourceEpochs ? { expected_source_epochs: expectedSourceEpochs } : {}),
    });
  }

  decideTogether(
    decisions: { proposal_id: string; review_ref: string; mount_on: string[]; grant?: string[]; expected_source_epochs?: Record<string, number> }[],
  ): Promise<JsonObject> {
    return this.send("POST", "/v1/assets/proposals/decide-together", { decisions });
  }

  rollbackAsset(assetId: string, version: string, reason: string, plugin?: JsonObject): Promise<AssetHistory> {
    return this.send("POST", `/v1/assets/${encodeURIComponent(assetId)}/rollback`, { ...plugin, version, reason });
  }

  /** One adopted change taken back on the version in use, later changes kept; its joint pair goes with it. */
  takeBack(proposalId: string, reason: string): Promise<{ taken_back: string[] }> {
    return this.send("POST", `/v1/assets/proposals/${encodeURIComponent(proposalId)}/take-back`, { reason });
  }

  retireAsset(assetId: string, reason: string): Promise<AssetHistory> {
    return this.send("POST", `/v1/assets/${encodeURIComponent(assetId)}/retire`, { reason });
  }
}

/** An asset as stored: kind, name, scope and kind-specific content. */
export type AssetBody = { kind: string; name: string; scope: string; content: JsonObject };
export type AssetItem = { id: string; version: string; parent: string | null; created: number; asset: AssetBody };
/** A plugin build's staged candidate: the proposal its trials preview, each component's exact reference, and what the
 * importer read, including the capabilities and instructions of the agents it would install. */
export type PluginCandidate = { proposal_id: string; plugin: string; parent_version: string | null; bundle: string; components: Record<string, string>; shown: JsonObject; references?: Record<string, { asset: AssetBody; mounts: string[]; playbook?: string; role?: { owns: string[]; notOwns: string[] }; assembly?: Pick<NodeView, "connectors" | "tools_off"> & { connector_versions?: Record<string, string> } }>; impact?: PluginImpact };
/** What a change of an installed plugin does: its components added, changed and removed, and the members attached to it. */
export type PluginImpact = { added: { id: string; name: string }[]; changed: { id: string; name: string }[]; removed: { id: string; name: string }[]; attached: { id: string; name: string }[] };
export type AssetHistory = { id: string; active: string | null; versions: { version: string; parent: string | null; created: number; active: boolean; asset: AssetBody }[] };
/** A download under way (raqs/market_data.py `operation`): a refresh names the snapshot it brings up to date, a fetch
 * what it downloads. `stage` is calendar, membership, prices or cross_check; `done` of `total` counts that stage. */
export type DataOperation = { id: string; kind: "fetch" | "refresh"; stage: string; done: number; total: number; started: number; dataset?: string; index?: string | null; symbols?: string[]; symbol_count?: number; start?: string; end?: string };

/** A run's headline figures (raqs/tracking.py summary), with the benchmark over the same days and the run against it. */
type RunFigures = { net_return: number | null; gross_return: number | null; sharpe: number | null; max_drawdown: number | null; turnover: number | null; trading_days: number | null; total_execution_cost: number | null; benchmark_return?: number | null; excess_return?: number | null };
/** One stretch of a strategy's record: its return, the benchmark's over the same days and the strategy against it. */
export type RecordFigures = { start: string; end: string; trading_days: number; net_return: number | null; benchmark_return: number | null; excess_return: number | null; sharpe: number | null; max_drawdown: number | null; total_execution_cost: number | null };
/** Whether the out-of-sample stretch is doing worse than the in-sample one implies (platform design §42.3). */
export type RecordDecay =
  | { status: "measured"; days: number; observed: number; range: [number, number]; position: "below" | "within" | "above" }
  | { status: "too_few_days"; days: number; needed: number }
  | { status: "too_little_history"; days: number; in_sample_days: number };
/** An adopted strategy's record (platform design §42): one simulated account of its version in use over all the data,
 * split at the version's evidence cutoff; `unavailable` says why it is not followed. */
export type StrategyTracking = {
  strategy: string;
  name: string;
  unavailable?: string;
  version?: string;
  study?: string;
  simulated?: boolean;
  data?: { studied: string; studied_end: string; newest: string; newest_end: string };
  /** The last data date whose numbers informed choosing or adopting the version, and what set it. */
  cutoff?: { date: string; from: { kind: "search" | "holdout" | "comparison"; date: string }[] };
  out_of_sample_days?: number;
  record?: {
    run: string;
    artifact_id: string;
    dataset: string;
    window: [string, string];
    engine: string | null;
    at: number;
    parts: { in_sample: RecordFigures | null; out_of_sample: RecordFigures | null; whole: RecordFigures | null };
    decay: RecordDecay;
    series: { date: string; strategy: number; benchmark: number }[];
  } | null;
  stale?: boolean;
};
/** An organization node's recent work, as the organization's page shows it. */
export type WorkActivity = {
  days: string[];
  /** `requests`: the requests it took part in (the Research Assistant's work); `units`: the work units handed to it (an
   * agent's work); each with its per-day counts. */
  nodes: Record<string, { requests: number; units: number; daily: number[]; daily_units: number[]; outcomes: { done: number; partial: number; ended: number }; working: number; last: number | null; versions: Record<string, number> }>;
};
/** A configuration's cross-validated score against the version in use: block by block over the search period. */
export type BlockScore = {
  blocks: { start: string; end: string; candidate: number | null; in_use: number | null; difference: number | null }[];
  mean: number | null;
  wins: number;
  lower: number | null;
};
/** A configuration a campaign measured, as the page and the researcher read it. */
export type CampaignEntry = {
  round: number | null;
  summary: JsonObject;
  direction: string;
  parent: JsonObject | null;
  figures: JsonObject;
  cv: BlockScore | null;
  constraints: string[];
  qualified: boolean;
};
/** One round of automatic research: one study from a parent the engine drew, in a direction it allotted. */
export type ImprovementRound = {
  id: string;
  strategy: string;
  campaign: string | null;
  /** Its place in its campaign; null for rounds from before campaigns. */
  index: number | null;
  number: number;
  direction: string;
  parent: { kind: "in_use" | "archive"; summary: JsonObject; direction: string | null; round: number | null; cv: BlockScore | null } | null;
  trigger: string;
  dataset: string;
  parent_version: string;
  state: "open" | "dispatched" | "running" | "settled";
  study_id: string | null;
  study_state: string | null;
  outcome: ({ result: "improved" | "no_gain" | "rejected" | "failed"; reasons?: string[]; tried?: (CampaignEntry & { scores: Record<string, { cv: BlockScore | null; constraints: string[]; qualified: boolean }> })[] } & JsonObject) | null;
  windows: JsonObject | null;
  rules: string;
  created: number;
  settled: number | null;
  existing?: boolean;
};
export type MultipleTestingStatus = "measured_ok" | "adverse" | "uncomputable";
export type TrialLedgerSummary = {
  family_id: string | null;
  total_raw: number;
  unique_candidates: number;
  by_status: { completed: number; below_threshold: number; failed: number; cancelled: number; abandoned: number; running: number };
};
export type CampaignDiagnostics = {
  trials: number;
  trials_raw?: number;
  assumed_independent_trials?: number | null;
  trials_effective?: number | null;
  effective_trials_used?: number | null;
  n_eff_status?: string;
  pbo: number | null;
  pbo_status?: string;
  deflated_sharpe: number | null;
  dsr_status?: string;
  configurations: number;
  purge_bars?: number;
  embargo_bars?: number;
  status?: MultipleTestingStatus;
  claims_robustness?: boolean;
  proof_required?: boolean;
  gate_action?: "allow" | "block" | "require_proof";
  reasons?: string[];
  ledger_summary?: TrialLedgerSummary | null;
};
export type CampaignOutcome = {
  /** `found`: a question's search found a configuration better on its test (§43.9); it proposes nothing. */
  result: "proposed" | "found" | "not_confirmed" | "nothing_qualified" | "stopped" | "failed" | "time_limit";
  /** For `found`: the study and run of the configuration, which the user may keep with strategy_save. */
  study?: string;
  run?: string;
  note?: string;
  /** For a question: what its configurations were measured against, in words (the baseline, or each control). */
  against?: string;
  reasons?: string[];
  why?: string | null;
  tried?: number;
  best?: CampaignEntry;
  /** For a question, `baseline` names what `in_use` measured, and `controls` are its other controls on the test. */
  test?: { window: [string, string]; in_use: RunFigures; candidate: RunFigures; confidence?: number | null; baseline?: string; controls?: { name: string; figures: RunFigures; confidence: number | null }[] };
  proposal_id?: string;
  diagnostics?: CampaignDiagnostics;
};
/** One campaign of automatic research: a budgeted, continuous piece of work with one look at its test. */
export type ImprovementCampaign = {
  id: string;
  strategy: string;
  number: number;
  state: "running" | "paused" | "finishing" | "done" | "stopped";
  reason: string | null;
  windows: JsonObject;
  settings: JsonObject;
  used: { experiments: number; seconds: number; rounds: number };
  deadline?: number | null;
  baseline: { figures: JsonObject } | null;
  /** Looks at its test's days by other work before it started: its one test is then not a fresh look. */
  earlier_looks?: number;
  best: CampaignEntry | null;
  leaders: CampaignEntry[];
  tried: number;
  directions: { direction: string; rounds: number; improved: number; allowed: boolean }[];
  rounds: ImprovementRound[];
  rules: string;
  started: number;
  ended: number | null;
  outcome: CampaignOutcome | null;
};
/** A cited handle in its owner's words; a dataset with the fields pages name it from. */
export type EvidenceLabel = { label: string; study?: string; run?: string; purpose?: string; has_artifact?: boolean; factor?: string; strategy?: string; dataset?: string; source?: DatasetSource; first?: string; last?: string };
/** One request of a user's conversation as history search keeps it: the user's words, the answer that closed them and
 * the entries they sit in (platform design §171). */
export type ConversationTurn = { root: string; entry: string; answer_entry: string | null; said: string; answer: string; at: number };
export type TurnSearch = {
  turns: { conversation: string; entry: string; answer_entry: string | null; said: string; matched: { in: "said" | "answer"; text: string }; at: number }[];
  mode: string;
  paths: Record<string, string>;
  degraded: boolean;
  weak?: boolean;
};
export type ImprovementLoop = {
  strategy: string;
  /** What it improves: an adopted strategy, or a question searched on its own (§43.9), asked for in `origin`. */
  kind?: "strategy" | "question";
  origin?: string | null;
  name: string;
  state: "on" | "paused" | "stopped";
  conversation: string | null;
  agent: string;
  project: string | null;
  campaign: { id: string; number: number; state: "running" | "paused" | "finishing"; open_round: ImprovementRound | null; agent: string; deadline?: number | null; last_round?: string | null } | null;
  next: { due: boolean; why: string };
};
export type ImprovementStatus = {
  strategy: string;
  kind?: "strategy" | "question";
  question?: { text: string; baseline: string; controls?: string[]; against?: string; ideas: string[]; origin: string | null };
  name: string;
  project: string | null;
  state: "off" | "on" | "paused" | "stopped";
  reason: string | null;
  conversation: string | null;
  rules: JsonObject;
  settings: JsonObject;
  windows: JsonObject;
  test_looks: JsonObject[];
  campaign: ImprovementCampaign | null;
  campaigns: { id: string; number: number; state: string; reason: string | null; started: number; ended: number | null; result: string | null; rounds: number }[];
  earlier_rounds: ImprovementRound[];
  next: { due: boolean; why: string };
};
/** Where a candidate stands for the user: being prepared, waiting for them, not offered, or settled. */
export type Standing = "preparing" | "waiting" | "not_offered" | "adopted" | "declined" | "replaced";
export type LineageSource = { id: string; kind: "conversation" | "study"; ref: string; title: string; at: number };
export type AssetActivationEvent = {
  asset_id: string | null;
  proposal_id: string | null;
  version: string | null;
  parent?: string | null;
  at: number;
  source?: string | null;
  reviewed: boolean;
  kind?: string;
};
export type AssetLineage = {
  id: string;
  name: string;
  kind: string;
  active: string | null;
  versions: { version: string; parent: string | null; created: number; active: boolean; origin: { kind: string; ref: string | null; title?: string }; asset: AssetBody }[];
  candidates: { id: string; state: Standing; created: number; decided_at?: number | null; adopted_at?: number | null; activated_at?: number | null; timing_basis?: "recorded" | "legacy_unknown" | "pending"; parent_version: string | null; version: string; round: number; superseded_by: string | null; sources: string[]; rationale: string; asset: AssetBody }[];
  sources: LineageSource[];
  activations?: AssetActivationEvent[];
  events: { kind: "rollback" | "retire"; version: string | null; at: number }[];
};
/** What recall offers for one asset: enough to decide whether to read it. */
export type AssetCard = { ref: string; name: string; kind: string; scope: string; summary: string; score: number; sources?: string[]; boundaries?: string[] };
/** Derived, version-keyed routing hints for an immutable Skill `(asset_id, version)`. */
export type SkillRoutingHints = { ref: string; asset_id: string; version: string; triggers: string[]; boundaries: string[]; generator: string; digest: string; created: number };
/** An active Skill version lacking derived routing hints. */
export type PendingSkillHint = { ref: string; asset_id: string; version: string; name: string; scope: string; instructions: string };
/** One run's lead over another on the sessions both recorded, by the objective (raqs/cohorts.py `paired`). */
export type PairedLead = { objective: string; sessions: number; first: string; last: string; lead: number | null; interval_90: [number, number] | null; ahead: number | null };
/** A Library source as a catalog lists it (raqs/resources.py `catalog`). */
export type SourceCard = { id: string; revision: string; title: string; sections: number; simulated?: boolean; summary?: string; summary_coverage?: SummaryCoverage | null };
export type NavigationTreeNode = {
  id: string;
  title: string;
  level: number;
  parent: string | null;
  pages: [number, number];
  chars: number;
  children_count?: number;
  refs?: string[];
  kind?: string;
  summary: string | null;
  summary_coverage: SummaryCoverage | null;
};
export type NavigationTreeDocument = {
  resource_id: string;
  revision: string;
  ref: string;
  title: string;
  doc_label: string;
  source_kind?: string | null;
  total_chars: number;
  restricted: boolean;
  total_nodes: number;
  truncated_nodes: boolean;
  nodes: NavigationTreeNode[];
  figures: { id: string; title: string; page: number; note?: string }[];
  tables?: { id: string; title: string; page: number; rows: number; note?: string }[];
};
export type NavigationTreeResult = { documents: NavigationTreeDocument[]; total_documents: number };
export type AnalyticalColumnSchema = { name: string; type: string };
export type AnalyticalTableSchema = { name: string; rows: number; columns: AnalyticalColumnSchema[] };
export type AnalyticalQueryResult = {
  scope: "workspace" | "study_search";
  study_id?: string;
  through?: string;
  artifact_id?: string;
  artifact_kind?: string;
  artifact_scope?: string;
  artifact_sha256?: string;
  dataset_id?: string;
  dataset_sha256?: string;
  result_dataset_id?: string | null;
  adjusted?: boolean;
  evidence_ref: string;
  sql?: string;
  tables: AnalyticalTableSchema[];
  columns?: AnalyticalColumnSchema[];
  rows?: JsonObject[];
  returned_rows?: number;
  truncated?: boolean;
  row_limit?: number;
  readonly_enforced: boolean;
  external_access_disabled: boolean;
  elapsed_ms: number;
  note?: string;
};
export type CohortComparison = {
  artifact_id: string;
  trials: number;
  ranking: { study_id: string; run_id: string; artifact_id: string; candidate: string; rank: number; objective: { value: number | null; feasible: boolean }; metrics: JsonObject; leader_confidence?: number | null; paired?: PairedLead | null }[];
  winner: { study_id: string; run_id: string } | null;
  diagnostics: JsonObject;
};
export type SealedComparison = { artifact_id: string; pairs: { first: string; second: string; paired: PairedLead | null }[]; members: { study_id: string; artifact_id: string; candidate: string; metrics: JsonObject; paired?: PairedLead | null }[] };
/** A study's report in its reader's words. */
export type StudyReport = { title?: string; verdict: string; findings: string[]; limitations?: string[]; next_steps?: string[] };
/** What a member's package revision found an asset other agents read needs, kept for the next consolidation (§303). */
export type SharedRequest = { id: string; study: string; created: number; asset_id: string; version: string; kind: string; node: string; mechanism: string; suggestion: string; applies: string; quotes: { ref: string; text: string }[]; evidence_refs: string[] };
/** Candidates that go together (platform design §302): a cross-layer pair, or one revision study's package. */
export type Joint = { id: string; kind: "pair" | "revision"; members: string[]; shadow?: true };
/** A split gets a new package identity while the revision Study stays the same. */
export function revisionStudy(joint: Joint | undefined): string | undefined {
  if (joint?.kind !== "revision") return undefined;
  return /^revision:([^#]+)(?:#\d+)?$/.exec(joint.id)?.[1];
}

export type ProposalItem = {
  id: string;
  source: string;
  asset_id: string;
  parent_version: string | null;
  candidate_version: string;
  asset: AssetBody;
  parent: AssetBody | null;
  rationale: string;
  distinct_from: { id: string; name: string }[];
  learned_from?: { conversation: string; title: string }[];
  /** Replacement round, current execution, and any prior revision admission, derived from canonical studies. */
  revision?: { round: number; running: boolean; attempted: boolean };
  refs: string[];
  state: string;
  standing: Standing;
  review: string | null;
  reviews: { artifact_id: string; reviewer: string; passed: boolean; findings: JsonObject[] }[];
  /** For a new learned skill: the agents it belongs on and why. */
  /** Where a new skill is placed; for a member learning proposes, the agent it goes under and the skills it reads. */
  placement?: { nodes: string[]; reason: string; mounts?: string[] } | null;
  /** For an organization candidate: the one sentence the user reads in place of the routing, and where rerouted work
   * goes (platform design §40.7). */
  notes?: { effect: string; reroute?: { from: string; to: string }; retire?: string };
  /** For an agent build: the role set on its node when it is adopted, and its working instructions. */
  role?: { owns: string[]; notOwns: string[] };
  playbook?: string;
  build_basis?: BuildBasis;
  build_mounts?: string[];
  build_mounts_remove?: string[];
  /** The candidates it goes with (platform design §40.4, §302): a pair, one on each layer, or the package one revision
   * study proposed for a member's assets; adopted, declined and rolled back together. One revised in shadow is never
   * offered. */
  joint?: Joint;
  /** Why the user declined it. */
  declined_reason?: string;
  /** An adopted change the user took back since (platform design §44.4). */
  /** `gates`: which checks let it through, kept when it was taken back (platform design §49.19). */
  taken_back?: { at: number; reason: string; gates?: { reviews: { reviewer: string; passed: boolean }[]; replays: { role?: string; status: string }[]; against_review: boolean } };
  /** What replaying it showed: on the work it was learned from, a held-out case and work that went well. */
  replays?: ReplayRecord[];
  /** A strategy's next version beside the version in use: whether it was measured under the rules in force. */
  comparison?: (JsonObject & { current: boolean; missing?: boolean }) | null;
  created: number;
  decided_at?: number | null;
  adopted_at?: number | null;
  activated_at?: number | null;
  timing_basis?: "recorded" | "legacy_unknown" | "pending";
};
/** What became of an adopted learned change, looked back on once (raqs/outcomes.py). */
/** What else the user stated reached an agent where an asset served (raqs/work_facts.py carriers, §214.2). */
export type Carrier = { asset_id: string; version: string; loaded: number; read: number; handed: number; roots: number };
export type LearningOutcome = { proposal: string; asset_id: string; kind: string; change: "content" | "placement" | "access" | "routing" | "structure"; problem: string; verdict: "effective" | "harmful" | "no_effect" | "mixed" | "shared"; reasons: string; observed: JsonObject };

/** One replay of a candidate (raqs/replays.py): its role, the captured work it ran on, and what it showed. */
export type ReplayRole = "source" | "held_out" | "protection";
export type ReplayRecord = { role?: ReplayRole; capture?: string | null; status: "corrected" | "not_corrected" | "undetermined" | "not_replayed" | "kept" | "regressed" | "unavailable"; method?: "paired-assembly-v2" | "organization-text-v1" | null; scope: string; reasons: string; before?: string | null; after?: string | null; artifact_id?: string };
export type Proposal = { proposal_id: string; asset_id: string; parent_version: string | null; candidate_version: string; state: string };
export type BuildBasis = { agent: string | null; playbook: string | null; node: JsonObject | null; plugins?: string[]; skills?: MountCard[] };
export type BuildPublication = { asset_id: string; version: string; playbook: string | null; organization: string | null; mounts: string[]; mounts_remove?: string[]; proposal_id: string; review_ref: string };

/** Request validation failures, one line per field, so a model can correct its arguments. */
function validationMessage(issues: unknown[]): string {
  return issues
    .map((issue) => {
      const { loc, msg } = issue as { loc?: unknown[]; msg?: string };
      const field = (loc ?? []).filter((part) => part !== "body").join(".");
      return field ? `${field}: ${msg ?? "invalid"}` : (msg ?? "invalid");
    })
    .join("; ");
}
