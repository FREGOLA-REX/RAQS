// Platform helpers (subagents): an agent hands a focused reading or finding job to one of them, it works in its own
// context with read-only tools, and returns a bounded answer with evidence references. They are the platform's own
// code, not the user's assets: users never manage them, learning never changes them, and an agent's skills and the
// user's organization are untouched by them.
//
// A helper call is a function call, not delegated work. It runs inside one tool call and its answer is that call's
// result, so it cannot be left uncollected; several calls in one message run in parallel. Work the user should see or
// track (a study, a deliverable) is a work unit instead. Each run is recorded on the calling conversation, so learning
// reads it with the caller's work and can go down into it.

import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { type ConversationId, configure, defineDoc, defineExtension, defineTool, type Extension, hook, section, type ToolExecutionApi, ToolTask, type Tx } from "@earendil-works/pi-durable";
import { errorFields, logger } from "../log.ts";
import { pageText, readText, textOutline, textReadFields } from "./budget.ts";
import { BindingDoc, conversationId, conversationKey, TurnDoc } from "./documents.ts";
import { judgeTrace } from "./trace.ts";
import { factSite } from "./work.ts";
import { ModelBudgetScope } from "../models/budget-scope.ts";

const log = logger("subagents");

// What a trial runs under to refuse side effects: the sandbox replay's guard (agents/forge.ts) and a study replay's
// (studio.ts). A run for a trial carries its caller's.
const TRIAL_GUARDS = new Set(["forge-sandbox", "study-replay-guard"]);
/** A helper's whole run, and the characters of its answer one page holds; the rest is read with subagent_result. */
const RUN_WALL_MS = 8 * 60_000;
const ANSWER_PAGE = 6_000;
/** Helpers running at once across the studio; further calls wait for a slot. */
const PARALLEL = 4;
/** Reading calls one helper run may make before it must answer from what it has. */
const MAX_CALLS = 24;

export type HelperName = "evidence_reader" | "document_reader" | "workspace_finder";

type Helper = { when: string; tools: readonly string[]; brief: string };

const COMMON =
  "You are a platform helper working for another agent, not for the user: you never address the user. Use only the reading tools you have; never start work, change anything or compute new results. When you are done, answer in plain text: lead with what the task asks, then the support, and say plainly what you could not find. Cite every number or claim by the handle a tool returned for it (an artifact, study, run or dataset id, a section and page, or a workspace path); your own tool calls' ids are not handles. Write in English, the product's language, whatever language the material or the task is in.";

export const HELPERS: Record<HelperName, Helper> = {
  evidence_reader: {
    when: "read results and evidence (studies, runs, receipts, artifacts) to answer a specific question about them",
    tools: ["artifact_read", "result_view", "study_inspect", "study_list", "assets_read", "data_describe"],
    brief: `${COMMON} You read research evidence: study records, run results and receipts. Answer the question in at most about 400 words, each number with its id (art-…, run-…, study-…).`,
  },
  document_reader: {
    when: "read a long original (paper, broker report) and extract what a task needs, with section and page citations",
    tools: ["resource_search", "resource_outline", "resource_navigate", "resource_read"],
    brief: `${COMMON} You read originals in the user's library: start from resource_outline, read only the sections the task needs, and cite each point by section and page. Keep what a document claims apart from what it shows; note sample periods, universes and costs where it gives them. At most about 500 words.`,
  },
  workspace_finder: {
    when: "find what already exists in the workspace (studies and verdicts, datasets, sources, notes) for a question, before new work",
    tools: ["workspace_overview", "study_list", "study_inspect", "resource_search", "data_describe", "assets_read", "files_find", "read"],
    brief: `${COMMON} You find what already exists in the user's workspace for a question: studies and their verdicts, datasets, library sources, notes. Return a short list of pointers, most relevant first, each with its id and one line on what it holds and concludes, and say plainly when nothing relevant exists. At most about 300 words.`,
  },
};

/** Each helper run on a conversation: what was asked, of which helper, which request root started it, and where the run is kept. */
export type HelperRun = { helper: HelperName; task: string; conversation: string; call: string; root?: string; at: number };
export const HelpersDoc = defineDoc<{ runs: HelperRun[] }>({
  kind: "raqs.helpers",
  version: 1,
  scope: "conversation",
  // Like work units: the record of what ran, kept through a taken-back turn; a fork starts without it.
  history: "latest",
  fork: "initial",
  initial: () => ({ runs: [] }),
});

let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= PARALLEL) await new Promise<void>((resume) => waiting.push(resume));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** What a helper answered last; a run that ended without an answer says so, so its caller reads directly instead. */
const finalText = (messages: readonly Message[]) => {
  const answered = messages.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "text" && part.text.trim()));
  return answered ? judgeTrace(messages).answer : "The helper ended without an answer (it ran out of time or reading calls). Read what you need directly, or ask it a narrower question.";
};

/**
 * One run of a conversation the platform starts to work for a caller inside one tool call (a helper; the Planner): made
 * once per call, and found again after a restart; bound to the node, project, mounts and refused tools given, and to
 * the caller's request, so what it reads is recorded there; configured with
 * its extensions and offered only the tools named; given the task once; and waited for within its wall-clock allowance.
 * Stopping the caller stops it. `setup` writes what the caller keeps of the run in the same commit.
 */
export async function runChild(
  api: ToolExecutionApi,
  context: Context,
  spec: {
    extensions: Extension[];
    offered: ReadonlySet<string>;
    binding: { node?: string; project?: string; toolsOff?: string[]; mounts?: string[] };
    /** The model it runs on, when not its caller's. */
    model?: { provider: string; modelId: string; thinking: string };
    /** Its own instructions, such as a built-in agent's Playbook; without them it keeps its caller's. */
    instructions?: string;
    task: string;
    requestId: string;
    wallMs: number;
    what: string;
    messages(id: ConversationId, context: Context): Promise<readonly Message[]>;
    setup?(tx: Tx, child: ConversationId): Promise<void>;
    /** What it is told once when its run ended without what it was for, such as a plan handed in; undefined when it
     * ended with it. */
    again?(child: ConversationId, messages: readonly Message[], context: Context): Promise<string | undefined>;
  },
): Promise<{ key: string; id: ConversationId; messages: readonly Message[] }> {
  const owned = (tx: Tx) => tx.scanConversations({ ownerTaskId: api.taskId }, 1).then(page => page.items[0]);
  const saved = await api.commit(owned, context);
  let key = saved && conversationKey(saved.id);
  if (!key) {
    const caller = await api.agent(context);
    const { root } = await factSite(api, api.conversationId, context);
    // A run for a trial is part of that trial: it holds the same candidate and decisions, is refused what its caller is
    // refused, writes in its caller's file overlay, and records no usage facts (cf on protect10: a trial unit's helper
    // ran as real work, reading the live organization).
    const own = await api.snapshot(BindingDoc, api.conversationId, context);
    const trial = own?.trial ? { trial: true, overlay: own.overlay ?? conversationKey(api.conversationId), ...(own.preview ? { preview: own.preview } : {}), ...(own.decisions ? { decisions: own.decisions } : {}) } : {};
    const guards = own?.trial ? caller.extensions.filter((extension) => TRIAL_GUARDS.has(extension.name)) : [];
    key = await api.commit(async (tx) => {
      const existing = await owned(tx);
      if (existing) return conversationKey(existing.id);
      const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
      const binding = { kind: "workspace" as const, ...spec.binding, mounts: spec.binding.mounts ?? [], toolsOff: spec.binding.toolsOff ?? [], ...trial };
      Object.assign(await tx.doc(BindingDoc, child.id), binding);
      const model = spec.model ? { provider: spec.model.provider, modelId: spec.model.modelId } : caller.model;
      const thinking = (spec.model?.thinking as typeof caller.thinkingLevel | undefined) ?? caller.thinkingLevel;
      const turn = await tx.doc(TurnDoc, child.id);
      turn.root = root;
      // What it ran with, so learning can run it again with a candidate in place (platform design §49.14).
      if (model) turn.execution = { model, thinking, instructions: spec.instructions ?? caller.instructions ?? "", extensions: [ModelBudgetScope, ...spec.extensions, ...guards].map((extension) => extension.name), binding: structuredClone(binding), ...(caller.cwd ? { cwd: caller.cwd } : {}) };
      await configure(tx, child.id, {
        ...(model ? { model } : {}),
        thinkingLevel: thinking,
        extensions: [ModelBudgetScope, ...spec.extensions, ...guards],
        modelTools: spec.extensions.flatMap((extension) => extension.tools ?? []).filter((item) => spec.offered.has(item.name)),
        ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
        ...(caller.cwd ? { cwd: caller.cwd } : {}),
      });
      await spec.setup?.(tx, child.id);
      return conversationKey(child.id);
    }, context);
  }
  const child = await api.conversation(conversationId(key)!, context);
  if (!child) throw new Error(`The ${spec.what}'s conversation is gone`);
  const stop = () => void child.abort(BG).catch((error) => log.warn("child abort failed", { what: spec.what, ...errorFields(error) }));
  const ends = Date.now() + spec.wallMs;
  // The request id makes each input arrive once: a rerun after a restart waits for the same run.
  const run = async (content: string, requestId: string): Promise<boolean> => {
    const submitted = await child.submit({ type: "input", content, requestId }, context);
    context.abortSignal?.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), Math.max(0, ends - Date.now()))));
    const outcome = await Promise.race([submitted.wait(context), deadline]).finally(() => {
      clearTimeout(timer);
      context.abortSignal?.removeEventListener("abort", stop);
    });
    if (outcome !== "timeout") return true;
    log.warn("child timed out", { what: spec.what, call: api.callId });
    await child.abort(context).catch((error) => log.warn("child abort failed", { what: spec.what, ...errorFields(error) }));
    return false;
  };
  let messages: readonly Message[] = [];
  if (await run(spec.task, spec.requestId)) {
    messages = await spec.messages(child.id, context);
    // One reminder, as a unit's turn guard gives one (C1 r52, finding 125: a refused plan_propose, then an empty answer).
    const again = await spec.again?.(child.id, messages, context);
    if (again && (await run(again, `${spec.requestId}:again`))) messages = await spec.messages(child.id, context);
  }
  return { key, id: child.id, messages: messages.length ? messages : await spec.messages(child.id, context) };
}

/**
 * The tool agents call. `extensions` are what a helper's conversation selects (its prompt, the engine's workspace tools
 * and reading files); `tools` lists every registration they bring, from which each helper is offered only its own.
 */
export function subagentExtension(deps: {
  extensions(helper: HelperName): Extension[];
  /** A conversation's messages, read through the harness: what the helper did and answered. */
  messages(id: ConversationId, context: Context): Promise<readonly Message[]>;
}) {
  const catalog = (Object.entries(HELPERS) as [HelperName, Helper][]).map(([name, helper]) => `${name}: ${helper.when}`).join("; ");
  // A guard, not a ledger: counted in this process, so a restart only gives a run a fresh allowance.
  const calls = new Map<string, number>();
  const prompt = (helper: HelperName) =>
    defineExtension({
      name: `helper-${helper}`,
      sections: [section("role", () => HELPERS[helper].brief, { tag: false })],
      hooks: [
        hook(ToolTask, {
          beforeTool: (_call, api) => {
            const key = String(api.conversationId);
            const used = (calls.get(key) ?? 0) + 1;
            calls.set(key, used);
            return used > MAX_CALLS ? { block: "You have read enough for this task; answer now from what you have and say what is left unread." } : undefined;
          },
        }),
      ],
    });
  const prompts = Object.fromEntries((Object.keys(HELPERS) as HelperName[]).map((name) => [name, prompt(name)])) as Record<HelperName, Extension>;

  const tool = defineTool({
    name: "subagent",
    description:
      `Hand a focused reading or finding job to a platform helper that works in its own context and returns a bounded answer with references, so long material stays out of yours. Helpers: ${catalog}. ` +
      "Give the task as a complete instruction with the ids it needs. Several calls in one message run in parallel. For work the user should see or track, such as a study or a deliverable, start a work unit instead. Tell the user what was found, not that a helper found it.",
    parameters: Type.Object({
      helper: Type.Union([Type.Literal("evidence_reader"), Type.Literal("document_reader"), Type.Literal("workspace_finder")]),
      task: Type.String({ minLength: 1, maxLength: 4000 }),
    }),
    // Helpers only read, so a call a restart interrupted runs again; its conversation is found again, not duplicated.
    replay: "safe",
    execute: async (args, api, context) => {
      const helper = args.helper as HelperName;
      const [binding, { root }] = await Promise.all([
        api.snapshot(BindingDoc, api.conversationId, context),
        factSite(api, api.conversationId, context),
      ]);
      const { key, messages } = await slot(() =>
        runChild(api, context, {
          extensions: [prompts[helper], ...deps.extensions(helper)],
          offered: new Set(HELPERS[helper].tools),
          // The helper acts for its caller: the same node, project and refused data tools, and none of its own skills.
          binding: { ...(binding?.node ? { node: binding.node } : {}), ...(binding?.project ? { project: binding.project } : {}), toolsOff: binding?.toolsOff ?? [] },
          task: args.task,
          // Its own brief and nothing of its caller's identity or Playbook, which speak to an agent that answers the user
          // and may start work (test session, r21): a helper does neither.
          instructions: "",
          requestId: `helper:${api.callId}`,
          wallMs: RUN_WALL_MS,
          what: helper,
          messages: deps.messages,
          setup: async (tx, child) => void (await tx.doc(HelpersDoc, api.conversationId)).runs.push({ helper, task: args.task.slice(0, 600), conversation: conversationKey(child), call: api.callId, root, at: Date.now() }),
        }),
      );
      const answer = finalText(messages);
      // Like a work unit's result: a long answer comes as its first page, the whole of it stays with the run.
      const page = pageText(answer, 0, ANSWER_PAGE);
      const shown = page.next_offset === null ? answer : `${page.text}\n…[${page.total - page.text.length} more characters: subagent_result run=${key} offset=${page.next_offset}; keyword with context and from_line/to_line also read the original]\nOriginal headings: ${JSON.stringify(textOutline(answer))}`;
      return { output: [{ type: "text", text: shown }], details: { helper, conversation: key } };
    },
  });

  const result = defineTool({
    name: "subagent_result",
    description: "Read the exact original of your own helper's answer, from the run its preview names. Use offset pages, literal keyword with context, or one-based from_line/to_line.",
    parameters: Type.Object({ run: Type.String(), ...textReadFields }),
    execute: async (args, api, context) => {
      // Only the caller's own helper runs are readable.
      const known = (await api.snapshot(HelpersDoc, api.conversationId, context))?.runs.some((item) => item.conversation === args.run);
      const id = conversationId(args.run);
      if (!known || id === undefined) throw new Error(`No helper run ${args.run} in this conversation`);
      const page = readText(finalText(await deps.messages(id, context)), { ...args, limit: args.limit ?? ANSWER_PAGE }, { run: args.run });
      return { output: [{ type: "text", text: JSON.stringify(page) }], details: { run: args.run } };
    },
  });

  return { extension: defineExtension({ name: "subagents", tools: [tool, result] }), prompts: Object.values(prompts) };
}
