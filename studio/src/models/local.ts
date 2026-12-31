// A local OpenAI-compatible server (llama.cpp's llama-server, and servers like it) as a model provider (platform §233).
// Its models and slots are read once when Studio starts; requests beyond the server's slots queue here, so a request's
// timeout counts from when it is sent. Nothing leaves the machine and there is nothing to sign in to.

import type { AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { Limiter } from "./limiter.ts";

export const LOCAL_PROVIDER = "local";
const API = "openai-completions";
/** A reply may take up to this share of the context window; the rest is the transcript. */
const OUTPUT_SHARE = 4;
/** A server that does not report its slots is taken to serve one request at a time. */
const DEFAULT_SLOTS = 1;
/** llama-server turns every tool's schema into a grammar and unrolls each length bound into that many repetitions;
 * data_describe's `maxItems: 5000` made a grammar it refused ("failed to parse grammar", T3 probe, 11-16). Bounds above
 * this are left out of what the server constrains; the harness still checks each call against the full schema. */
const GRAMMAR_BOUND = 100;
const LENGTH_BOUNDS = ["maxItems", "minItems", "maxLength", "minLength"];

export type LocalModel = { id: string; contextWindow: number };
export type LocalServer = { baseUrl: string; models: readonly LocalModel[]; slots: number };

type ModelsReply = { data?: { id?: unknown; meta?: { n_ctx?: unknown } }[] };
type PropsReply = { total_slots?: unknown; default_generation_settings?: { n_ctx?: unknown } };

const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined);

/** Reads the server's models from `<baseUrl>/models` and, where it is llama-server, its slots and per-slot context from
 * `/props`. A model whose context window the server does not report is refused rather than guessed. */
export async function readLocalServer(baseUrl: string, fetcher: typeof fetch = fetch): Promise<LocalServer> {
  const base = baseUrl.replace(/\/+$/, "");
  const listed = await fetcher(`${base}/models`).catch((error: unknown) => {
    throw new Error(`The local server at ${base} could not be reached: ${error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error)}`);
  });
  if (!listed.ok) throw new Error(`The local server at ${base} answered ${listed.status} for its models`);
  const models = ((await listed.json()) as ModelsReply).data ?? [];
  // llama-server's /props sits at the server root, beside the OpenAI-compatible /v1.
  const props = await fetcher(`${base.replace(/\/v1$/, "")}/props`).then(async (reply) => (reply.ok ? ((await reply.json()) as PropsReply) : undefined), () => undefined);
  const slotContext = positive(props?.default_generation_settings?.n_ctx);
  const found = models.flatMap((model): LocalModel[] => {
    if (typeof model.id !== "string" || !model.id) return [];
    const contextWindow = slotContext ?? positive(model.meta?.n_ctx);
    if (!contextWindow) throw new Error(`The local server at ${base} does not report the context window of ${model.id}`);
    return [{ id: model.id, contextWindow }];
  });
  if (!found.length) throw new Error(`The local server at ${base} lists no models`);
  return { baseUrl: base, models: found, slots: positive(props?.total_slots) ?? DEFAULT_SLOTS };
}

/** A copy of a JSON schema without length bounds above GRAMMAR_BOUND. */
export function grammarSafe(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(grammarSafe);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).flatMap(([key, value]) =>
    LENGTH_BOUNDS.includes(key) && typeof value === "number" && value > GRAMMAR_BOUND ? [] : [[key, grammarSafe(value)]]));
}

type ToolsPayload = { tools?: { function?: { parameters?: unknown } }[] };

/** The request with each tool's parameters made grammar-safe. */
function safeTools(payload: unknown): unknown {
  const tools = (payload as ToolsPayload | undefined)?.tools;
  if (!Array.isArray(tools)) return payload;
  return { ...(payload as object), tools: tools.map((tool) => (tool.function ? { ...tool, function: { ...tool.function, parameters: grammarSafe(tool.function.parameters) } } : tool)) };
}

export function localProvider(server: LocalServer): Provider {
  const api = openAICompletionsApi();
  const limiter = new Limiter(server.slots);
  // The stream is returned at once and fed when a slot is free; the forwarded final message keeps the server's timing.
  const queued = <O extends StreamOptions>(inner: (model: Model<string>, context: TranscriptContext, options?: O) => AssistantMessageEventStream) =>
    (model: Model<string>, context: TranscriptContext, options?: O): AssistantMessageEventStream => {
      const output = createAssistantMessageEventStream();
      const stopped = () => {
        const message: AssistantMessage = {
          role: "assistant", api: API, provider: LOCAL_PROVIDER, model: model.id, timestamp: Date.now(), content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "aborted", errorMessage: "Aborted",
        };
        output.push({ type: "error", reason: "aborted", error: message });
        output.end(message);
      };
      void limiter.run(async () => {
        // pi-ai's lazy API ends every failure, its setup's included, as an error event, so this never throws.
        const onPayload = async (payload: unknown, requested: Model<string>) => safeTools((await options?.onPayload?.(payload, requested)) ?? payload);
        const source = inner(model, context, { ...options, onPayload } as O);
        for await (const event of source) output.push(event);
        output.end(await source.result());
      }, options?.signal).then((ran) => {
        // Stopped while it waited for a slot: nothing is sent.
        if (!ran) stopped();
      });
      return output;
    };
  return createProvider({
    id: LOCAL_PROVIDER,
    name: "Local server",
    baseUrl: server.baseUrl,
    auth: {
      apiKey: {
        name: "Local server",
        check: async () => ({ type: "api_key", source: server.baseUrl }),
        // llama-server takes any key; the OpenAI client needs one to be set.
        resolve: async () => ({ auth: { apiKey: LOCAL_PROVIDER }, source: server.baseUrl }),
      },
    },
    models: server.models.map((model) => ({
      id: model.id,
      name: `${model.id} (local)`,
      api: API,
      provider: LOCAL_PROVIDER,
      baseUrl: server.baseUrl,
      reasoning: true,
      input: ["text"] as "text"[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: Math.floor(model.contextWindow / OUTPUT_SHARE),
      // llama-server passes chat_template_kwargs to the model's template; Qwen's reads enable_thinking from it.
      compat: { thinkingFormat: "qwen-chat-template" as const },
    })),
    api: { stream: queued<StreamOptions>(api.stream), streamSimple: queued<SimpleStreamOptions>(api.streamSimple) },
  });
}
