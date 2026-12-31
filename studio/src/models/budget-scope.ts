// Scope is read from host documents, never inferred from a model's words or a parallel session (§88).
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, GenerationTask, hook, ProviderDoc, type HookApi } from "@earendil-works/pi-durable";
import { factSite } from "../agent/work.ts";
import { modelBudgetBinding, modelCallSite } from "./budgets.ts";

export async function captureModelBudgetScope(api: HookApi, context: Context): Promise<void> {
  const owner = modelBudgetBinding(api.models);
  if (!owner) return;
  const provider = await api.snapshot(ProviderDoc, api.conversationId, context);
  const session = provider?.sessionId ?? await owner.initialize?.(String(api.conversationId));
  if (!session) return; // Dispatch itself refuses an unbound call; never create a different identity.
  const site = await factSite(api, api.conversationId, context);
  owner.bind(session, modelCallSite(site, "generation"));
}

/** Helpers without the ordinary TurnGuard still carry the same host admission scope. */
export const ModelBudgetScope = defineExtension({ name: "model-budget-scope", hooks: [hook(GenerationTask, {
  beforeRequest: async (_request, api, context) => { await captureModelBudgetScope(api, context); return undefined; },
})] });
