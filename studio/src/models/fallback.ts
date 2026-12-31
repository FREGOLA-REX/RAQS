// A fallback model when the model service fails (platform design §78). A request that fails because its model's service
// is busy, unreachable or out of its usage moves its conversation to the user's fallback model: after three failures in a
// row for the retryable kinds, so pi-durable's own retry goes on there, and at once for a usage limit, which is not
// retried, so the request is continued on the fallback by a platform input (a unit's supervisor continues its own).
// Every request reads its conversation's model afresh, so a switch falls between requests and never splits a stream.
// The agent is told while it runs on the fallback; the user's next message goes back to the conversation's own model.

import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, defineExtension, defineTask, GenerationTask, hook, section } from "@earendil-works/pi-durable";
import { conversationKey, ConversationsDoc } from "../agent/documents.ts";
import { UnitInfoDoc } from "../agent/work.ts";
import { errorFields, logger } from "../log.ts";
import { type ModelTrouble, modelTrouble, isModelBudgetStop, isModelScopeStop } from "../shared/model-errors.ts";
import { sourced } from "../shared/speakers.ts";
import type { Studio } from "../studio.ts";
import type { ModelChoice } from "./index.ts";

const log = logger("fallback");

/** Failures in a row of a retryable kind before the conversation moves to the fallback model. */
const RETRYABLE_SWITCH = 3;

/** The service's absence, never the request's own fault: only these move work to the fallback model. */
const SWITCHES: ReadonlySet<ModelTrouble> = new Set(["busy", "unreachable", "limit"]);

const WHY: Record<string, string> = {
  busy: "was busy",
  unreachable: "could not be reached",
  limit: "reached its usage limit",
};

export type FallbackState = { from?: ModelChoice; to?: ModelChoice; trouble?: ModelTrouble; at?: number; failures: number };

export const FallbackDoc = defineDoc<FallbackState>({
  kind: "raqs.fallback",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ failures: 0 }),
});

const label = (model: { provider: string; modelId: string }) => `${model.provider}/${model.modelId}`;

/** The note a platform input and the agent's section give: which model now runs this request, and why. */
export function fallbackNote(state: FallbackState): string | undefined {
  if (!state.from || !state.to || !state.trouble) return undefined;
  return `This request runs on ${label(state.to)} because ${label(state.from)}'s service ${WHY[state.trouble] ?? "failed"}${state.at ? ` at ${new Date(state.at).toISOString().slice(11, 16)} UTC` : ""}; say so in your answer where it matters.`;
}

export function fallbackExtension(deps: { studio: () => Studio; fallback: () => ModelChoice | undefined }) {
  /** Moves the conversation to the fallback model and records why; a user's conversation shows the new model. */
  async function moveTo(conversation: ConversationId, from: { provider: string; modelId: string }, to: ModelChoice, trouble: ModelTrouble, context: Context): Promise<{ user: boolean }> {
    const studio = deps.studio();
    const handle = await studio.harness.conversation(conversation, context);
    if (!handle) return { user: false };
    await handle.configure({ model: { provider: to.provider, modelId: to.modelId }, thinkingLevel: to.thinking }, context);
    const key = conversationKey(conversation);
    return await studio.harness.commit(async (tx) => {
      const entry = (await tx.doc(ConversationsDoc)).items[key];
      const state = await tx.doc(FallbackDoc, conversation);
      // What it ran on before: a user's conversation knows its thinking too; a unit's runs as the fallback's.
      state.from ??= entry?.model ? { ...entry.model, thinking: entry.model.thinking as ModelChoice["thinking"] } : { provider: from.provider, modelId: from.modelId, thinking: to.thinking };
      state.to = to;
      state.trouble = trouble;
      state.at = Date.now();
      state.failures = 0;
      if (entry) entry.model = { provider: to.provider, modelId: to.modelId, thinking: to.thinking };
      return { user: Boolean(entry) };
    }, context);
  }

  const afterResponse = async (message: AssistantMessage, api: { conversationId: ConversationId; snapshot: Studio["harness"]["snapshot"] }, context: Context) => {
    if (isModelBudgetStop(message) || isModelScopeStop(message)) return;
    const fallback = deps.fallback();
    const conversation = api.conversationId;
    const studio = deps.studio();
    if (message.stopReason !== "error") {
      // An answer clears the count of failures in a row.
      if (((await studio.harness.snapshot(FallbackDoc, conversation, context))?.failures ?? 0) > 0) {
        await studio.harness.commit(async (tx) => {
          (await tx.doc(FallbackDoc, conversation)).failures = 0;
        }, context);
      }
      return;
    }
    const trouble = modelTrouble(message.errorMessage ?? "");
    if (!fallback || !SWITCHES.has(trouble) || (message.provider === fallback.provider && message.model === fallback.modelId)) return;
    const failures = await studio.harness.commit(async (tx) => {
      const state = await tx.doc(FallbackDoc, conversation);
      state.failures += 1;
      return state.failures;
    }, context);
    if (trouble !== "limit" && failures < RETRYABLE_SWITCH) return;
    const { user } = await moveTo(conversation, { provider: message.provider, modelId: message.model }, fallback, trouble, context);
    log.info("moved to the fallback model", { conversation: conversationKey(conversation), from: `${message.provider}/${message.model}`, to: label(fallback), trouble });
    // The user's conversation says so where it happened (§136); the write waits for the run's next boundary.
    if (user) {
      const text = `This request goes on with ${label(fallback)}: ${label({ provider: message.provider, modelId: message.model })}'s service ${WHY[trouble] ?? "failed"}.`;
      await (await studio.harness.conversation(conversation, context))?.submit({ type: "write", entry: { kind: "raqs.notice", data: { text } } }, context)
        .catch((error: unknown) => log.warn("the move to the fallback model was not noted in the conversation", errorFields(error)));
    }
    // A usage limit is not retried: once the failed run has ended (an input queued behind a failed run waits for the next
    // one), the request is continued on the fallback model by a platform input. A unit's supervisor continues its own
    // unit instead, which keeps the unit's record whole.
    if (trouble === "limit" && user) {
      await studio.harness.commit(async (tx) => {
        await tx.createTask(Continue, { at: Date.now() }, { ownership: { kind: "conversation" }, conversationId: conversation, background: true });
      }, context);
    }
  };

  /** Continues a request on the fallback model once its failed run has ended: durable, so a restart still continues it. */
  const Continue = defineTask<{ at: number }, { phase: "wait"; looks: number }, null>({
    name: "raqs.fallback-continue",
    version: 1,
    initial: () => ({ phase: "wait", looks: 0 }),
    phases: {
      wait: async (task, runtime, context) => {
        const done = () => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
        const { looks } = task.state.checkpoint;
        await runtime.sleep(Date.now() + (looks ? 500 : 50), context);
        const studio = deps.studio();
        const key = conversationKey(runtime.conversationId);
        if ((await studio.conversations.state(key, context)).working) {
          // Still ending its failed run: look again shortly, for a bounded while.
          if (looks >= 240) return void (await done());
          return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait", looks: looks + 1 } }), context));
        }
        const note = fallbackNote((await runtime.snapshot(FallbackDoc, runtime.conversationId, context)) ?? { failures: 0 });
        const handle = await runtime.conversation(runtime.conversationId, context);
        await handle
          ?.submit({ type: "input", content: sourced(`Continue the request you were working on. ${note ?? ""}`.trim(), "platform"), whenBusy: "followUp", requestId: `fallback:${key}:${task.input.at}` }, context)
          .catch((error: unknown) => log.warn("the request was not continued on the fallback model", errorFields(error)));
        await done();
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  return defineExtension({
    name: "model-fallback",
    tasks: [Continue],
    sections: [
      section("model_fallback", async (input, context) => {
        const state = await input.read.snapshot(FallbackDoc, input.conversationId, context);
        return state ? fallbackNote(state) : undefined;
      }, { tag: false }),
    ],
    hooks: [
      hook(GenerationTask, {
        afterResponse: (message, api, context) =>
          afterResponse(message, api as unknown as { conversationId: ConversationId; snapshot: Studio["harness"]["snapshot"] }, context).catch((error: unknown) => log.warn("fallback check failed", errorFields(error))),
      }),
    ],
  });
}

/** The user's next message goes back to the conversation's own model, so its first model is tried again (§78). */
export async function switchBack(studio: Studio, conversation: ConversationId, context: Context): Promise<void> {
  const state = await studio.harness.snapshot(FallbackDoc, conversation, context);
  if (!state?.from) return;
  const from = state.from;
  const handle = await studio.harness.conversation(conversation, context);
  await handle?.configure({ model: { provider: from.provider, modelId: from.modelId }, thinkingLevel: from.thinking }, context);
  const key = conversationKey(conversation);
  await studio.harness.commit(async (tx) => {
    const entry = (await tx.doc(ConversationsDoc)).items[key];
    if (entry) entry.model = { provider: from.provider, modelId: from.modelId, thinking: from.thinking };
    const doc = await tx.doc(FallbackDoc, conversation);
    delete doc.from;
    delete doc.to;
    delete doc.trouble;
    delete doc.at;
    doc.failures = 0;
  }, context);
}

/** Whether a unit was just moved to the fallback for a usage limit, so its supervisor continues it instead of failing it. */
export async function movedForLimit(read: { snapshot: Studio["harness"]["snapshot"] }, unit: ConversationId, context: Context): Promise<string | undefined> {
  const state = await read.snapshot(FallbackDoc, unit, context);
  const info = await read.snapshot(UnitInfoDoc, unit, context);
  if (!info?.name || state?.trouble !== "limit" || !state.at || Date.now() - state.at > 10 * 60_000) return undefined;
  return fallbackNote(state);
}
