// Model access: one pi-ai catalog with the providers a local researcher signs in to, plus the local Codex CLI and, when
// one is named, a local OpenAI-compatible server.

import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { ModelRef } from "@earendil-works/pi-durable";
import { codexProvider, type CodexRenderOptions, type CodexStreamOptions, REPLY_LANGUAGE, type ReplyLanguagePolicy } from "./codex.ts";
export { type CodexRenderOptions, type CodexStreamOptions, REPLY_LANGUAGE, type ReplyLanguagePolicy };
import { FileCredentialStore } from "./credentials.ts";
import { localProvider, type LocalServer } from "./local.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelChoice = ModelRef & { thinking: ThinkingLevel };
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const isThinkingLevel = (text: string): text is ThinkingLevel => (THINKING_LEVELS as readonly string[]).includes(text);

/** A small platform call whose reply is one short record (a title, a turn-end reading, whether a message is feedback):
 * one silent for two minutes is hung, not thinking, and is tried again, as often as the SDKs retry by default. The longest
 * research replies take a few minutes, so research turns keep their provider's own bound. */
export const SHORT_CALL = { timeoutMs: 2 * 60_000, maxRetries: 2 } as const;

/** Providers offered in settings: ChatGPT and Claude subscriptions by sign-in, OpenRouter by key, Codex CLI as installed. */
export const PROVIDERS = ["openai", "anthropic", "openrouter", "codex"] as const;

/** `local`, when given, adds a local OpenAI-compatible server as the provider "local" (§233). */
export function createStudioModels(credentialsPath: string, local?: LocalServer): MutableModels {
  const models = createModels({ credentials: new FileCredentialStore(credentialsPath) });
  models.setProvider(openaiProvider());
  models.setProvider(anthropicProvider());
  models.setProvider(openrouterProvider());
  models.setProvider(codexProvider());
  if (local) models.setProvider(localProvider(local));
  return models;
}

/** `provider/model[:thinking]`, the one reading of a model named as text (`--model`, a model node's stored value). A
 * model id may hold a colon itself (a local server's `name:quantization`), so only a last part that is a thinking level
 * is read as one. */
export function parseModelChoice(text: string): ModelChoice {
  const colon = text.lastIndexOf(":");
  const tail = colon >= 0 ? text.slice(colon + 1) : "";
  const [ref, thinking]: [string, ThinkingLevel] = isThinkingLevel(tail) ? [text.slice(0, colon), tail] : [text, "high"];
  const [provider, ...rest] = ref.split("/");
  const modelId = rest.join("/");
  if (!provider || !modelId) throw new Error(`Model must look like provider/model[:thinking], got ${text}`);
  return { provider, modelId, thinking };
}

/** Fail-fast CLI / startup validation ensuring a configured ModelChoice exists in the loaded model catalog (RAQS-U02). */
export function assertRegisteredModel(models: Pick<MutableModels, "getModel" | "getModels" | "getProvider" | "getProviders">, choice: ModelChoice): void {
  if (models.getModel(choice.provider, choice.modelId)) return;
  const provider = models.getProvider(choice.provider);
  if (!provider) {
    const known = models.getProviders().map((p) => p.id).join(", ");
    throw new Error(`Unknown model provider "${choice.provider}" in "${choice.provider}/${choice.modelId}". Available providers: ${known || "(none)"}`);
  }
  const knownModels = models.getModels(choice.provider).map((m) => `${choice.provider}/${m.id}`).join(", ");
  throw new Error(`Unregistered model "${choice.provider}/${choice.modelId}". Registered models for ${choice.provider}: ${knownModels || "(none)"}`);
}
