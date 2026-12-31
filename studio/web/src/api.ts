// The client's only door to the studio: JSON calls with the session token, and live event streams.

import type { PageDefinition } from "../../src/shared/pages.ts";
import { ui } from "./i18n/ui.ts";

export type ModelChoice = { provider: string; modelId: string; thinking: string };
export type Provider = {
  id: string;
  name: string;
  signedIn: boolean;
  method: string | null;
  source: string | null;
  oauth: boolean;
  /** Whether this provider can be signed in to from settings; Codex CLI brings its own sign-in. */
  login: boolean;
  diagnostic?: { binary: string | null; codexHome: string; authPath: string; authExists: boolean; reason: "ready" | "binary_missing" | "auth_missing" };
  models: { id: string; name: string; images: boolean }[];
};
export type Session = { token: string; model: ModelChoice; pages: Record<string, PageDefinition>; providers: Provider[]; speech?: { available: boolean }; transcription?: { available: boolean } };
export type ConversationSummary = {
  id: string;
  title: string;
  agent: string;
  agentName?: string;
  model?: ModelChoice;
  /** The project it belongs to; none for a conversation outside projects. */
  project?: string;
  /** The project folder it is placed in (§193.9 P3); none at the project's root or outside projects. */
  folder?: string;
  created: number;
  updated: number;
  archived: boolean;
  /** Kept at the top of the list. */
  pinned?: boolean;
  /** How the work proceeds (§191): on its own, asking only when it must, asking before key steps, or planning with the
   * user before anything is spent (§191.6). */
  decisions?: "auto" | "approve" | "plan";
  /** Something finished here since the user last opened it, such as a scheduled run (§73). */
  unread?: boolean;
};

export type PlanStep = {
  id: string;
  title: string;
  dependsOn: string[];
  status: "pending" | "running" | "delivered" | "partial" | "blocked" | "dropped" | "stale";
  revision: number;
  delivery?: { summary: string; evidence: string[]; revision?: number; at?: number };
  /** The step's decision (platform design §49): who does it and what it hands back. */
  assignee?: { kind: "self" } | { kind: "agent"; agent: string } | { kind: "general" } | { kind: "team"; topology: string } | { kind: "study" };
  deliverable?: string;
};
/** Work a unit handed on, in the fields a plan's graph shows. */
export type SubUnit = { name: string; title: string; mode: Unit["mode"]; status: Unit["status"]; conversation: string; studyId?: string; studyKind?: "research" | "learning"; agent?: Unit["agent"]; startedBy?: { id: string; name: string }; member?: boolean; children: SubUnit[] };

export type Unit = {
  name: string;
  title: string;
  /** How it runs: as a roster agent, as a general unit for its starter, as a study, or as a team. */
  mode: "agent" | "general" | "research" | "team";
  conversation: string;
  status: "running" | "waiting_input" | "paused" | "done" | "blocked" | "stopped" | "timed_out" | "failed" | "discarded";
  created: number;
  /** Active wall time spent running (excludes waits & pauses); `since` is set while currently running. */
  ran?: { ms: number; since?: number };
  /** The request that started it, `<conversation>/ui:<id>` when started from the product. */
  origin: string;
  studyId?: string;
  /** The study this one revises: its report is the next version of that one's. */
  revises?: string;
  /** A learning study learns from finished work; a research study answers a research question. */
  studyKind?: "research" | "learning";
  /** The node of its starter's plan it serves: the plan and the step. */
  plan?: string;
  step?: string;
  summary?: string;
  /** The roster agent it runs as. */
  /** `helper`: an installed package's helper, which has no agent page (platform design §209). */
  agent?: { id: string; version: string; name: string; helper?: true };
  /** What its starter handed it, as written. */
  /** `inputs`: what the plan steps it depends on delivered, as it started from them. */
  brief: { objective: string; deliverable?: string; skills?: { id: string; name: string }[]; inputs?: { plan?: string; step: string; title: string; status: "delivered" | "partial"; summary: string; evidence: string[] }[] } | null;
  /** On a line to a roster agent: what the organization asked to be handed and handed back. */
  handoff: { brief: string; returns: string } | null;
  /** Its own plans, when it coordinates its work under them. */
  plans: {
    id: string;
    state: "active" | "paused" | "cancelled";
    revision: number;
    goal: string;
    steps: PlanStep[];
    root?: string;
    revisions?: { revision: number; why: string; request?: string }[];
    issues?: Record<string, { id: string; step: string; reason: string; summary: string; resolution?: { state: string; why: string; revision: number } }>;
  }[];
  question: { id: number; text: string; options: string[]; kind?: "clarify" | "approve" | "unblock"; recommended?: string; why?: string; needsUser?: boolean; plan?: string; planStep?: string; issue?: string } | null;
  /** A settled question of its work: answered by the user in their words (§139), or by the platform for them by their
   * setting, after the wait or in background work (§72), with the asker's reason when it gave one. */
  decided?: { question: string; choice: string; by: "user" | "platform"; at: number; because?: "setting" | "waited" | "background"; why?: string; skipped?: boolean; needsUser?: boolean } | null;
  /** What it handed on in turn, as deep as it went. */
  children?: SubUnit[];
  /** With no roster agent of its own: the agent whose work it is, the one that started it. */
  startedBy?: { id: string; name: string };
  /** The finished unit this one does again, and the unit that did this one again (§43.9). */
  replaces?: string;
  replacedBy?: { name: string; title: string };
  team?: {
    topology: string;
    kind: "work" | "research";
    stages: { name: string; settled: boolean; members: { name: string; title: string; status: string; studyId: string | null; /** Original work record, supplied by the host; never a public user-conversation link. */ conversation?: string }[] }[];
    selection: { method: string; outcome?: "selected" | "no_winner" | "inconclusive" | "compared"; winner: { name: string; title: string; studyId: string | null } | null; evaluated: boolean } | null;
    /** The lead's summary for the user. */
    summary: string | null;
  };
};

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let session: Promise<Session> | undefined;

/** Cross-tab auth/session revocation channel (X-WAVE2-06 / C4BV2-08). */
export const AUTH_REVOKED = "raqs:auth-revoked";
export type AuthSyncKind = "logout" | "revoked" | "login" | "provider_auth";
const AUTH_SYNC_CHANNEL = "raqs-auth-session";
const AUTH_SYNC_STORAGE_KEY = "raqs.auth.sync";
const activeFollowStoppers = new Set<() => void>();
let authChannel: BroadcastChannel | undefined;
let sessionRevoked = false;

export function isSessionRevoked(): boolean {
  return sessionRevoked;
}

export function resetSessionRevoked(): void {
  sessionRevoked = false;
  session = undefined;
}

function clearPersistedDrafts(): void {
  if (typeof window === "undefined") return;
  try {
    const draftKeys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith("raqs.draft.")) draftKeys.push(k);
    }
    for (const k of draftKeys) window.localStorage.removeItem(k);
  } catch {
    // Storage unavailable in private mode.
  }
}

function applyLocalAuthSync(kind: AuthSyncKind, broadcast = false): void {
  if (kind === "provider_auth") {
    // Single model-provider sign-out/disconnect refreshes provider status WITHOUT revoking Studio session or killing live SSE streams.
    session = undefined;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(CHANGED, { detail: { domain: "auth" } }));
      if (broadcast) {
        try { authChannel?.postMessage({ kind, at: Date.now() }); } catch { /* channel closed */ }
        try { window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify({ kind, at: Date.now() })); } catch { /* private mode */ }
      }
    }
    return;
  }
  const alreadyRevoked = sessionRevoked && (kind === "logout" || kind === "revoked");
  session = undefined;
  kept.clear();
  inFlight.clear();
  if (kind === "logout" || kind === "revoked") {
    sessionRevoked = true;
    for (const stop of [...activeFollowStoppers]) stop();
    activeFollowStoppers.clear();
    clearPersistedDrafts();
  } else if (kind === "login") {
    sessionRevoked = false;
  }
  if (typeof window !== "undefined") {
    if (!alreadyRevoked) {
      // NEVER dispatch CHANGED on revoked/logout: prevents 401 refetch storm while locking every open tab via AUTH_REVOKED (C4BV2-08).
      window.dispatchEvent(new CustomEvent(AUTH_REVOKED, { detail: { kind } }));
      if (kind === "login") {
        window.dispatchEvent(new CustomEvent(CHANGED, { detail: { domain: "auth" } }));
      }
    }
    if (broadcast && !alreadyRevoked) {
      try { authChannel?.postMessage({ kind, at: Date.now() }); } catch { /* channel closed */ }
      try { window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify({ kind, at: Date.now() })); } catch { /* private mode */ }
    }
  }
}

export function notifyAuthChanged(kind: AuthSyncKind): void {
  applyLocalAuthSync(kind, true);
}

if (typeof window !== "undefined") {
  if (typeof BroadcastChannel !== "undefined") {
    try {
      authChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      authChannel.onmessage = (event) => {
        const kind = (event.data as { kind?: string } | null)?.kind;
        if (kind === "logout" || kind === "revoked" || kind === "login" || kind === "provider_auth") applyLocalAuthSync(kind, false);
      };
    } catch { /* ignore unsupported */ }
  }
  window.addEventListener("storage", (event) => {
    if (event.key !== AUTH_SYNC_STORAGE_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue) as { kind?: string };
      if (parsed.kind === "logout" || parsed.kind === "revoked" || parsed.kind === "login" || parsed.kind === "provider_auth") applyLocalAuthSync(parsed.kind, false);
    } catch { /* ignore malformed */ }
  });
}

/** Coarse domain derived from a Studio API path for scoped CHANGED invalidation (DTS-R-UX-10 / C4BV2-13). */
export function apiDomain(pathOrKey: string): string | undefined {
  const cleaned = pathOrKey.split("?", 1)[0] ?? "";
  if (cleaned.startsWith("/api/")) {
    const seg = cleaned.slice(5).split("/", 1)[0];
    if (!seg) return undefined;
    if (seg === "conversations" || seg === "tasks" || seg === "outputs" || seg === "needs-you") return "conversations";
    if (seg === "projects") return "projects";
    if (seg === "strategies" || seg === "improvement") return "strategies";
    if (seg === "assets" || seg === "proposals" || seg === "agents" || seg === "organization" || seg === "packages" || seg === "forge") return "organization";
    if (seg === "memory") return "memory";
    if (seg === "learning") return "learning";
    if (seg === "schedules") return "schedules";
    if (seg === "settings") return "settings";
    if (seg === "auth" || seg === "session") return "auth";
    if (seg === "studies" || seg === "evidence") return "studies";
    if (seg === "resources" || seg === "files" || seg === "data") return "data";
    return seg;
  }
  if (cleaned.startsWith("call:")) return "data";
  return undefined;
}

/** Domains that may be affected when `mutatedDomain` changes (prevents unrelated cross-page refetch storms). */
export function domainAffectedBy(queryKey: string | undefined, mutatedDomain: string | undefined): boolean {
  if (!mutatedDomain || !queryKey) return true;
  const target = apiDomain(queryKey);
  if (!target) return true;
  if (target === mutatedDomain) return true;
  // Cross-domain coupling graph (minimal & exact; settings/auth never trigger unrelated sidebar/conversation storms)
  if (mutatedDomain === "settings" && target === "auth") return true;
  if (mutatedDomain === "auth" && target === "settings") return true;
  if (mutatedDomain === "conversations" && (target === "projects" || target === "studies")) return true;
  if (mutatedDomain === "projects" && target === "conversations") return true;
  if (mutatedDomain === "organization" && (target === "memory" || target === "learning" || target === "strategies" || target === "data")) return true;
  if (mutatedDomain === "strategies" && (target === "studies" || target === "organization")) return true;
  if (mutatedDomain === "memory" && target === "learning") return true;
  if (mutatedDomain === "learning" && (target === "memory" || target === "organization")) return true;
  return false;
}

export function loadSession(refresh = false): Promise<Session> {
  if (!session || refresh) {
    const started = request<Session>("GET", "/api/session");
    session = started;
    void started.catch(() => { if (session === started) session = undefined; });
  }
  return session;
}

export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  if (sessionRevoked) {
    throw new ApiError(401, "session_revoked", ui.api.sessionRevoked);
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (method !== "GET") headers["x-raqs-token"] = (await loadSession()).token;
  const fetchOnce = () => fetch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
  let response = await fetchOnce();
  let text = await response.text();
  const parseSafe = (raw: string): unknown => {
    if (!raw) return null;
    try { return JSON.parse(raw) as unknown; }
    catch { return { code: "http_error", message: raw.slice(0, 240).trim() || response.statusText }; }
  };
  let value = parseSafe(text);
  // The gateway rejects an old token before executing anything. Refresh only this specific rejection after a
  // local service restart; other errors are never replayed as writes.
  if (method !== "GET" && response.status === 403 && (value as { code?: string } | null)?.code === "token") {
    headers["x-raqs-token"] = (await loadSession(true)).token;
    response = await fetchOnce();
    text = await response.text();
    value = parseSafe(text);
  }
  if (!response.ok) {
    const failure = (value ?? {}) as { code?: string; message?: string };
    if (response.status === 401 || (response.status === 403 && failure.code === "token")) {
      notifyAuthChanged("revoked");
    }
    throw new ApiError(response.status, failure.code ?? "error", failure.message ?? response.statusText);
  }
  if (method !== "GET" && (path.startsWith("/api/auth/") && (path.includes("logout") || path.includes("disconnect") || method === "DELETE"))) {
    notifyAuthChanged("provider_auth");
    return value as T;
  }
  // A change the user made (a decision, a move, an archive): emit scoped CHANGED event so unrelated views do not refetch storm.
  if (method !== "GET" && !path.startsWith("/api/call/") && path !== "/api/speech") {
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: { path, domain: apiDomain(path) } }));
  }
  return value as T;
}

/** Fired after a write through the studio, for views that summarize what may have changed. */
export const CHANGED = "raqs:changed";

/** A new conversation's title from its first message: the first line, cut near 60 characters at a word (or at a
 * character, for text written without spaces), with an ellipsis when cut. */
export function titleFrom(message: string): string {
  const line = message.trim().split("\n")[0]!.trim();
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,.;:!?，。；：！？、]+$/u, "")}…`;
}

/** A read a page can show again at once: what it last returned is kept for the session, shown while it is read again,
 * and the same read in flight is made once. `maxAge` skips reading again when the kept value is that recent. */
export type Query<T> = { key: string; run(): Promise<T>; maxAge?: number };
const kept = new Map<string, { value: unknown; at: number }>();
const inFlight = new Map<string, Promise<unknown>>();
type CacheUpdate = (value: unknown) => unknown;
const pendingUpdates = new Map<string, CacheUpdate[]>();

export function get<T>(path: string, maxAge?: number): Query<T> {
  return { key: path, run: () => request<T>("GET", path), maxAge };
}

/** A read-only engine capability as a query. */
export function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Query<T> {
  return { key: `call:${name}:${JSON.stringify(args)}`, run: () => capability<T>(name, args) };
}

export function peek<T>(query: Query<T>): T | undefined {
  return kept.get(query.key)?.value as T | undefined;
}

export function fetchQuery<T>(query: Query<T>): Promise<T> {
  const hit = kept.get(query.key);
  if (hit && query.maxAge && Date.now() - hit.at < query.maxAge) return Promise.resolve(hit.value as T);
  const running = inFlight.get(query.key);
  if (running) return running as Promise<T>;
  const before = kept.get(query.key);
  const updates: CacheUpdate[] = [];
  pendingUpdates.set(query.key, updates);
  const settled = () => { inFlight.delete(query.key); pendingUpdates.delete(query.key); };
  let response: Promise<T>;
  try { response = query.run(); }
  catch (error) { settled(); return Promise.reject(error); }
  const started = response.then(
    (value) => {
      try {
        const current = kept.get(query.key);
        // Full replacements and field patches retain their order. A partial list write must also retain rows
        // newly returned by this read, rather than replacing its whole result with the older cached list.
        const result = (updates.length ? updates.reduce((next, update) => update(next), value as unknown) : current !== before && current ? current.value : value) as T;
        kept.set(query.key, { value: result, at: Date.now() });
        return result;
      } finally { settled(); }
    },
    (error: unknown) => {
      settled();
      throw error;
    },
  );
  inFlight.set(query.key, started);
  return started;
}

/** A value a write returned replaces what was kept, so the next visit shows it. */
export function keep<T>(query: Query<T>, value: T): void {
  kept.set(query.key, { value, at: Date.now() });
  pendingUpdates.get(query.key)?.push(() => value);
}

/** A pure field/list update also applies to a read already in flight, preserving unrelated server data. */
export function patchQuery<T>(query: Query<T>, update: (value: T) => T): void {
  const current = kept.get(query.key);
  if (current) kept.set(query.key, { value: update(current.value as T), at: Date.now() });
  pendingUpdates.get(query.key)?.push((value) => update(value as T));
}

/** Call an engine capability in the workspace scope, as the page's own action. */
export async function capability<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  return (await request<{ result: T }>("POST", `/api/call/${name}`, { arguments: args })).result;
}

/** Upload an original to the Library; uploaded in a project, the project links to it. */
export async function upload(file: File, simulated = false, project?: string): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append("file", file);
  form.append("simulated", String(simulated));
  if (project) form.append("project", project);
  const response = await fetch("/api/resources", {
    method: "POST",
    headers: { "x-raqs-token": (await loadSession()).token },
    body: form,
  });
  const rawText = await response.text();
  let value: Record<string, unknown> = {};
  if (rawText) {
    try { value = JSON.parse(rawText) as Record<string, unknown>; }
    catch { value = { code: "upload", message: rawText.slice(0, 240).trim() || response.statusText }; }
  }
  if (!response.ok) {
    if (response.status === 401) notifyAuthChanged("revoked");
    throw new ApiError(response.status, String(value.code ?? "upload"), String(value.detail ?? value.message ?? ui.api.uploadFailed));
  }
  // RAQS-U05: Notify scoped `data` subscribers (e.g. Documents tab counts & overview) immediately upon upload.
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: { path: "/api/resources", domain: "data" } }));
  }
  return value;
}

/** The words in one voice recording (a 16 kHz mono WAV file), written down on this computer (§240). Nothing is kept,
 * so this is not a write: it changes nothing the sidebar shows, and a stale token is simply refreshed and sent again. */
export async function transcribe(wav: Uint8Array<ArrayBuffer>, language: "en" | "zh", signal?: AbortSignal): Promise<string> {
  const post = async (refresh: boolean) => {
    const response = await fetch(`/api/transcription?language=${language}`, {
      method: "POST",
      headers: { "x-raqs-token": (await loadSession(refresh)).token, "content-type": "audio/wav" },
      body: new Blob([wav], { type: "audio/wav" }),
      ...(signal ? { signal } : {}),
    });
    const raw = await response.text();
    let value: { code?: string; message?: string; text?: unknown } = {};
    if (raw) {
      try { value = JSON.parse(raw) as typeof value; }
      catch { value = { code: "transcription", message: raw.slice(0, 240).trim() || response.statusText }; }
    }
    return { response, value };
  };
  let { response, value } = await post(false);
  if (response.status === 403 && value.code === "token") ({ response, value } = await post(true));
  if (!response.ok) throw new ApiError(response.status, value.code ?? "transcription", value.message ?? response.statusText);
  return typeof value.text === "string" ? value.text : "";
}

/** The stream sends its snapshot at once; silence this long means a proxy holds it back until it ends. */
const HELD_MS = 4000;
const POLL_MS = 1500;
/** Server emits `event: keepalive` every 3s; missing heartbeats for 7.5s detects a silent blackhole (W1-DEFECT-04). */
const HEARTBEAT_TIMEOUT_MS = 7500;
let held = false;

export type FollowRead = { baseline: boolean };

/** Follow the existing reader while visible. The first healthy read after opening or recovery is a baseline,
 * not a new execution event. Work history can read once or poll; conversations retain the native event stream. */
export function follow(path: string, onEvents: (events: any[], read?: FollowRead) => void, onError?: () => void, mode: "stream" | "poll" | "snapshot" = "stream"): () => void {
  if (sessionRevoked) return () => undefined;
  const page = typeof document === "undefined" ? undefined : document;
  const net = typeof window === "undefined" ? undefined : window;
  let stopped = false, generation = 0, tag = "";
  let baseline = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let source: EventSource | undefined;
  let controller: AbortController | undefined;
  const current = (owner: number) => !stopped && generation === owner;
  const deliver = (events: any[]) => { const first = baseline; baseline = false; onEvents(events, { baseline: first }); };
  const release = () => {
    baseline = true;
    generation++;
    clearTimeout(timer);
    clearTimeout(silence);
    clearTimeout(heartbeat);
    source?.close();
    source = undefined;
    controller?.abort();
    controller = undefined;
  };
  const armHeartbeat = (owner: number, listening: EventSource) => {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => {
      if (!current(owner) || source !== listening) return;
      listening.close();
      source = undefined;
      baseline = true;
      onError?.();
      timer = setTimeout(() => {
        if (current(owner)) start();
      }, POLL_MS);
    }, HEARTBEAT_TIMEOUT_MS);
  };
  const poll = async (owner: number) => {
    if (!current(owner)) return;
    const reading = new AbortController();
    controller = reading;
    try {
      const response = await fetch(`${path}${path.includes("?") ? "&" : "?"}poll=${tag}`, { cache: "no-store", signal: reading.signal });
      if (response.status === 200) {
        const body = (await response.json()) as { tag: string; events: any[] };
        if (!current(owner)) return;
        tag = body.tag;
        deliver(body.events);
      } else if (response.status === 204) {
        // An unchanged snapshot still proves the connection recovered; it does not replace the timeline.
        if (current(owner)) deliver([]);
      } else if (response.status === 401 || response.status === 403) {
        // Session revoked or logged out: terminate polling immediately without spinning (X-WAVE2-06).
        stopped = true;
        release();
        notifyAuthChanged("revoked");
        onError?.();
        return;
      } else if (current(owner)) { baseline = true; onError?.(); }
    } catch {
      if (current(owner)) { baseline = true; onError?.(); }
    } finally {
      if (controller === reading) controller = undefined;
    }
    if (current(owner) && mode !== "snapshot") timer = setTimeout(() => void poll(owner), POLL_MS);
  };
  const start = () => {
    if (stopped || page?.hidden) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      baseline = true;
      onError?.();
      return;
    }
    const owner = ++generation;
    if (mode !== "stream" || held) { void poll(owner); return; }
    const listening = new EventSource(path);
    source = listening;
    let heard = false;
    silence = setTimeout(() => {
      if (heard || !current(owner)) return;
      held = true;
      clearTimeout(heartbeat);
      listening.close();
      if (source === listening) source = undefined;
      void poll(owner);
    }, HELD_MS);
    listening.onopen = () => {
      if (!current(owner)) return;
      armHeartbeat(owner, listening);
    };
    listening.addEventListener?.("keepalive", () => {
      if (!current(owner)) return;
      heard = true;
      clearTimeout(silence);
      armHeartbeat(owner, listening);
    });
    listening.onmessage = (message) => {
      if (!current(owner)) return;
      heard = true;
      clearTimeout(silence);
      armHeartbeat(owner, listening);
      deliver(JSON.parse(message.data) as any[]);
    };
    listening.onerror = () => {
      if (!current(owner)) return;
      clearTimeout(heartbeat);
      baseline = true;
      onError?.();
    };
  };
  const visible = () => { release(); start(); };
  const onOffline = () => {
    if (stopped) return;
    release();
    onError?.();
  };
  const onOnline = () => {
    if (stopped) return;
    release();
    start();
  };
  const stopAll = () => {
    stopped = true;
    page?.removeEventListener("visibilitychange", visible);
    net?.removeEventListener("offline", onOffline);
    net?.removeEventListener("online", onOnline);
    activeFollowStoppers.delete(stopAll);
    release();
  };
  activeFollowStoppers.add(stopAll);
  page?.addEventListener("visibilitychange", visible);
  net?.addEventListener("offline", onOffline);
  net?.addEventListener("online", onOnline);
  start();
  return stopAll;
}
