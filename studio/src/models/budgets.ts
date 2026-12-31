// One model-dispatch boundary; normal Studio activation waits for complete host scope wiring (§88).
import { createHash, randomUUID } from "node:crypto";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type { EngineClient, ModelBudgetLimits, ModelCallAdmission } from "../engine/client.ts";
import type { FactSite } from "../agent/facts.ts";

export type ModelCallSite = Pick<ModelCallAdmission, "request_root" | "campaign" | "conversation" | "node" | "purpose">;
/** The ledger's configured workspace day; this machine's admitted policy uses Asia/Shanghai. */
export function modelBudgetDay(now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
export function backgroundModelSite(purpose: string, key: string): ModelCallSite {
  return { request_root: `host:${purpose}:${createHash("sha256").update(key).digest("hex")}`, conversation: null, node: purpose, purpose };
}
export function modelCallSite(site: FactSite, purpose: string): ModelCallSite {
  return { request_root: site.budgetRoot ?? site.root, conversation: site.conversation, node: site.node, purpose };
}
/** Trusted host adapter, with a transport/pricing basis; catalogue cost is insufficient. */
export type VerifiedModelCharge = { maximumUsdMicros: number; basis: string; charge(message: AssistantMessage): number | null };
type Dependencies = {
  engine: EngineClient;
  limits(): ModelBudgetLimits;
  resolveScope?(site: ModelCallSite): Promise<ModelCallSite>;
  resolveSession?(session: string): ModelCallSite | undefined | Promise<ModelCallSite | undefined>;
  initializeSession?(conversation: string): Promise<string>;
  meter?(model: Model<Api>, context: TranscriptContext, options: StreamOptions): VerifiedModelCharge | undefined | Promise<VerifiedModelCharge | undefined>;
};
type Scope = ModelCallSite | (() => Promise<ModelCallSite>);
const SITE = Symbol("host-model-budget-site");
type Options = StreamOptions & { [SITE]?: Scope };
type Owner = { models: Models; dependencies: Dependencies; sessions: Map<string, ModelCallSite>; closed: boolean; restore: (() => void)[] };
const installed = new WeakMap<Models, Owner>();

/** Derived bindings to the SDK's existing persisted session identity, rebuilt by its request hook. */
export function modelBudgetBinding(models: Models) {
  const owner = installed.get(models);
  return owner ? { bind: (session: string, site: ModelCallSite) => owner.sessions.set(session, site), initialize: owner.dependencies.initializeSession } : undefined;
}

export class ModelBudgetError extends Error {
  readonly code: string;
  constructor(code: string, text: string) { super(`${code}: ${text}`); this.code = code; }
}

/** Host execution authority, distinct from a numerical usage allowance or a provider outage. */
export class ModelScopeError extends Error {
  readonly code = "model_scope_invalid";
  constructor(text: string) { super(text.startsWith("model_scope_invalid:") ? text : `model_scope_invalid: ${text}`); }
}

/** Only the host port's explicit marker identifies these failures; source prose cannot create a budget stop. */
export function modelBudgetFailure(message: AssistantMessage): ModelBudgetError | ModelScopeError | undefined {
  if (message.rawStopReason === "raqs_model_scope") return new ModelScopeError(message.errorMessage ?? "This work's execution scope cannot authorize a model call");
  if (message.rawStopReason !== "raqs_model_budget") return undefined;
  const detail = message.errorMessage ?? "The model-use allowance stopped this call";
  return new ModelBudgetError(/^budget_[a-z_]+/.exec(detail)?.[0] ?? "budget_refused", detail);
}

/** These four fields represent reported consumption; totalTokens also sizes native context. */
export function reportedTokens(message: AssistantMessage): number | null {
  const values = [message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite];
  if (values.some(value => !Number.isSafeInteger(value) || value < 0)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function failure(model: Model<Api>, error: unknown, partial?: AssistantMessage): AssistantMessage {
  const text = error instanceof Error ? error.message : String(error);
  const budget = error instanceof ModelBudgetError || Boolean(error && typeof error === "object" && "code" in error && String(error.code).startsWith("budget_"));
  return { role: "assistant", api: model.api, provider: model.provider, model: model.id, content: partial?.content ?? [], timestamp: partial?.timestamp ?? Date.now(),
    usage: partial?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error", errorMessage: text, ...(error instanceof ModelScopeError ? { rawStopReason: "raqs_model_scope" } : budget ? { rawStopReason: "raqs_model_budget" } : {}) };
}

async function ledger<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && String(error.code).startsWith("budget_")) throw error;
    throw new ModelBudgetError("budget_ledger_unavailable", "Model-use accounting could not be confirmed; this work is stopped with existing results preserved");
  }
}

function failedStream(model: Model<Api>, error: ModelBudgetError) {
  const output = createAssistantMessageEventStream();
  const message = failure(model, error);
  output.push({ type: "error", reason: "error", error: message });
  output.end(message);
  return output;
}

/** Called after the owning runtime's native producers stop; in-flight wrappers retain their settlement owner. */
export function releaseModelBudgets(models: Models): void {
  const owner = installed.get(models);
  if (!owner || owner.closed) return;
  owner.closed = true;
  owner.sessions.clear();
  // Keep the closed boundary installed: late background continuations cannot dispatch unmetered.
}

/** Best-effort remaining token headroom for pre-launch budget checks on optional background readings (SD-P1-OBS-05).
 * Returns `null` when no budget gate or token ceiling is configured on `models`. */
export async function modelBudgetHeadroom(
  models: Models,
  site: ModelCallSite,
): Promise<{ remainingTokens: number | null; remainingUsdMicros: number | null } | null> {
  const owner = installed.get(models);
  if (!owner || owner.closed) return null;
  const limits = owner.dependencies.limits();
  const reqLimit = limits.request?.tokens;
  const dayLimit = limits.day?.tokens;
  const reqUsd = limits.request?.usd_micros;
  const dayUsd = limits.day?.usd_micros;
  if (reqLimit == null && dayLimit == null && reqUsd == null && dayUsd == null) return null;
  let remainingTokens: number | null = null;
  let remainingUsdMicros: number | null = null;
  if (reqLimit != null || reqUsd != null) {
    const status = await owner.dependencies.engine.modelBudgetStatus(site.request_root);
    if (reqLimit != null) {
      const rem = Math.max(0, reqLimit - (status.reported_tokens ?? 0));
      remainingTokens = remainingTokens === null ? rem : Math.min(remainingTokens, rem);
    }
    if (reqUsd != null) {
      const usedUsd = (status.charged_usd_micros ?? 0) + (status.reserved_usd_micros ?? 0);
      const rem = Math.max(0, reqUsd - usedUsd);
      remainingUsdMicros = remainingUsdMicros === null ? rem : Math.min(remainingUsdMicros, rem);
    }
  }
  if (dayLimit != null || dayUsd != null) {
    const status = await owner.dependencies.engine.modelBudgetStatus();
    if (dayLimit != null) {
      const rem = Math.max(0, dayLimit - (status.reported_tokens ?? 0));
      remainingTokens = remainingTokens === null ? rem : Math.min(remainingTokens, rem);
    }
    if (dayUsd != null) {
      const usedUsd = (status.charged_usd_micros ?? 0) + (status.reserved_usd_micros ?? 0);
      const rem = Math.max(0, dayUsd - usedUsd);
      remainingUsdMicros = remainingUsdMicros === null ? rem : Math.min(remainingUsdMicros, rem);
    }
  }
  return { remainingTokens, remainingUsdMicros };
}

/** Scope remains private to this port and is removed before auth or provider serialization. */
export function withModelBudgetScope<T extends Models>(models: T, site: Scope): T {
  const owner = installed.get(models);
  if (!owner) return models;
  const methods = new Set(["stream", "streamSimple", "complete", "completeSimple"]);
  const proxy = new Proxy(owner.models, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== "function") return value;
    if (!methods.has(String(key))) return value.bind(target);
    return (model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
      if (owner.closed) {
        const failed = failedStream(model, new ModelBudgetError("budget_owner_closed", "The originating runtime is closed"));
        return String(key).startsWith("complete") ? failed.result() : failed;
      }
      return value.call(target, model, context, { ...options, [SITE]: site });
    };
  } }) as T;
  installed.set(proxy, owner);
  return proxy;
}

export function installModelBudgets(models: Models, dependencies: Dependencies): void {
  const existing = installed.get(models);
  if (existing && !existing.closed) {
    if (existing.dependencies !== dependencies) throw new ModelBudgetError("budget_owner", "A Models port already has its workspace ledger owner");
    return;
  }
  if (existing?.closed) for (const restore of existing.restore) restore();
  const owner: Owner = { models, dependencies, sessions: new Map(), closed: false, restore: [] };
  installed.set(models, owner);
  for (const name of ["stream", "streamSimple"] as const) {
    const previous = models[name];
    const original = previous.bind(models);
    const wrapped = (model: Model<Api>, context: TranscriptContext, options?: Options) => {
      const output = createAssistantMessageEventStream();
      void (async () => {
        const call = randomUUID();
        let admitted = false, settled = false;
        let partial: AssistantMessage | undefined;
        try {
          if (owner.closed) throw new ModelBudgetError("budget_owner_closed", "The originating runtime is closed");
          const { [SITE]: explicit, ...clean } = options ?? {};
          if ("deferred" in clean && clean.deferred) throw new ModelBudgetError("budget_unsupported_transport", "Deferred execution needs a validated admission and settlement path before dispatch");
          const captured = (typeof explicit === "function" ? await explicit() : explicit) ?? (clean.sessionId ? owner.sessions.get(clean.sessionId) ?? await dependencies.resolveSession?.(clean.sessionId) : undefined);
          if (!captured) throw new ModelBudgetError("budget_scope_missing", "The host must bind this model call to its originating work before dispatch");
          const site = dependencies.resolveScope ? await dependencies.resolveScope(captured) : captured;
          const meter = await dependencies.meter?.(model, context, clean);
          if (meter && (!meter.basis.trim() || !Number.isSafeInteger(meter.maximumUsdMicros) || meter.maximumUsdMicros < 0)) throw new ModelBudgetError("budget_meter_unavailable", "A certified meter needs a finite maximum and a transport/pricing basis");
          await ledger(() => dependencies.engine.admitModelCall({ ...site, call_id: call, provider: model.provider, model: model.id,
            billing_mode: model.provider === "codex" ? "reported_only" : "api",
            ...(meter ? { maximum_usd_micros: meter.maximumUsdMicros, billing_verified: true, billing_basis: meter.basis } : {}) }, dependencies.limits()));
          admitted = true;
          const input = original(model, context, clean);
          const settle = async (message: AssistantMessage) => {
            if (settled) return;
            const charge = meter?.charge(message) ?? null;
            if (charge !== null && (!Number.isSafeInteger(charge) || charge < 0)) throw new ModelBudgetError("budget_meter_unavailable", "The charge receipt is invalid; its reservation remains unknown");
            const receipt = createHash("sha256").update(JSON.stringify({ provider: model.provider, model: model.id, timestamp: message.timestamp, usage: message.usage, stop: message.stopReason, basis: meter?.basis })).digest("hex");
            await ledger(() => dependencies.engine.settleModelCall({ call_id: call, reported_tokens: reportedTokens(message), charged_usd_micros: charge, receipt }));
            settled = true;
          };
          for await (const event of input) {
            // The next serial call must observe settlement before receiving this terminal response.
            if (event.type === "done") { partial = event.message; await settle(event.message); }
            if (event.type === "error") { partial = event.error; await settle(event.error); }
            output.push(event);
          }
          const message = await input.result();
          await settle(message);
          output.end(message);
        } catch (error) {
          if (admitted && !settled) {
            // A missing receipt never refunds a possibly dispatched call.
            await dependencies.engine.settleModelCall({ call_id: call, receipt: `interrupted:${call}` }).catch(() => undefined);
          }
          const message = failure(model, error, partial);
          output.push({ type: "error", reason: "error", error: message });
          output.end(message);
        }
      })();
      return output;
    };
    if (name === "stream") models.stream = wrapped as typeof models.stream;
    else models.streamSimple = wrapped as typeof models.streamSimple;
    owner.restore.push(() => { if (name === "stream") models.stream = previous as typeof models.stream; else models.streamSimple = previous as typeof models.streamSimple; });
  }
  const deferred = models.streamDeferred;
  models.streamDeferred = (model) => failedStream(model, new ModelBudgetError("budget_unsupported_transport", "Deferred retrieval has no validated settlement path"));
  const images = models.generateImages;
  models.generateImages = async model => ({ api: model.api, provider: model.provider, model: model.id, output: [], timestamp: Date.now(), stopReason: "error", errorMessage: "budget_unsupported_transport: Image generation needs a validated accounting path before dispatch" });
  const classify = models.classify;
  models.classify = async model => ({ api: model.api, provider: model.provider, model: model.id, answers: {}, timestamp: Date.now(), stopReason: "error", errorMessage: "budget_unsupported_transport: Classification needs a validated accounting path before dispatch" });
  owner.restore.push(() => { models.streamDeferred = deferred; models.generateImages = images; models.classify = classify; });
}
