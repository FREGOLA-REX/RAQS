// Folds the conversation event stream into a timeline: committed entries, the answer being streamed,
// and tool calls still running. Pure, so it is easy to reason about and test.

import { checkTarget, type PageTarget } from "../../../src/shared/pages.ts";
import type { TaskReference } from "../../../src/shared/task.ts";
import {
  isStillStoppedNoticeText,
  unrecoveredWebFailures,
  type UnrecoveredWebTarget,
  type WebCallReceipt,
} from "../../../src/shared/turn-verification.ts";
import { working } from "../../../src/agent/activity.ts";
import { conversation } from "../i18n/conversation.ts";

const copy = conversation.notices;

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "image"; data: string; mimeType: string };

/** `timestamp`: when the message was recorded, in milliseconds (an assistant message's is when it started). */
export type ModelMessage =
  | { role: "user"; content: string | Block[]; timestamp?: number }
  | { role: "assistant"; content: Block[]; stopReason?: string; errorMessage?: string; timestamp?: number }
  | { role: "toolResult"; toolCallId: string; toolName: string; content: Block[]; details?: any; isError?: boolean; timestamp?: number }
  | { role: "system"; content: string | Block[] };

export type Entry = { id: number; conversationId?: number; kind: string; model?: ModelMessage[]; data?: any; edits?: { target: number; action: "omit" | "replace" }[] };

export type Timeline = {
  entries: Entry[];
  streaming?: Block[];
  running: Record<string, { name: string; output: string }>;
  busy: boolean;
  inbox?: readonly unknown[];
  /** Canonical input identities distinguish a new run from unchanged polling snapshots. */
  runInputs?: readonly number[];
  /** A model request that failed for now and is tried again at `at` (epoch ms). */
  retry?: { attempt: number; at: number; error: string };
};

export const emptyTimeline: Timeline = { entries: [], running: {}, busy: false };

/** Reuse the host's queued/stalled distinction; being visible does not mean the agent is working. */
export const conversationWorking = (timeline: Timeline): boolean => working({ run: timeline.busy || undefined, inbox: timeline.inbox ?? [], entries: timeline.entries });

/** Ephemeral view state owned by the shell, shared when one conversation moves into the side panel. */
export type ConversationViewState = { draft: string; initialized: boolean; opened: Set<string>; fresh?: boolean; reading?: { top: number; following: boolean; anchor?: { key: string; block: number; fraction: number } }; disclosures?: Map<string, boolean>; replyWait?: { key: string; since: number } };
export const createConversationViewState = (): ConversationViewState => ({ draft: "", initialized: false, opened: new Set() });

/** Historical commands remain links, independent of how long the initial snapshot took to load. */
export function initializePageActions(state: ConversationViewState, events: readonly any[]): void {
  const snapshot = events.find((event) => event.type === "snapshot");
  if (!snapshot) return;
  if (state.fresh) { state.fresh = false; state.initialized = true; return; }
  if (state.initialized) return;
  for (const entry of snapshot.entries ?? []) {
    for (const message of entry.model ?? []) {
      if (message.role === "toolResult" && message.toolName === "ui_open") state.opened.add(message.toolCallId);
    }
  }
  state.initialized = true;
}

/** Consume all ready requests, following their intent order rather than parallel result-completion order. */
export function nextPageAction(state: ConversationViewState, shown: ReturnType<typeof items>): PageTarget | undefined {
  if (!state.initialized) return;
  const ready = shown.items.flatMap((item) => item.kind === "assistant" ? item.blocks.flatMap((block) => {
    if (block.type !== "toolCall" || block.name !== "ui_open") return [];
    const result = shown.results.get(block.id);
    const target = result?.details?.directive?.target;
    if (!target || result?.isError) return [];
    try { return [{ id: block.id, target: checkTarget(target.page, target.params) }]; }
    catch { return []; }
  }) : []);
  const latest = ready.at(-1);
  const target = latest && !state.opened.has(latest.id) ? latest.target : undefined;
  for (const item of ready) state.opened.add(item.id);
  return target;
}

function addEntry(entries: Entry[], entry: Entry): Entry[] {
  if (entries.some((item) => item.id === entry.id)) return entries;
  const next = [...entries, entry];
  next.sort((a, b) => a.id - b.id);
  return next;
}

function applyChange(blocks: Block[], change: any): Block[] {
  const next = [...blocks];
  switch (change.type) {
    case "text_start":
    case "thinking_start":
    case "toolcall_start":
    case "block":
      next[change.contentIndex] = change.block;
      return next;
    case "text_delta": {
      const block = next[change.contentIndex];
      next[change.contentIndex] = { type: "text", text: (block?.type === "text" ? block.text : "") + change.delta };
      return next;
    }
    case "thinking_delta": {
      const block = next[change.contentIndex];
      next[change.contentIndex] = { type: "thinking", thinking: (block?.type === "thinking" ? block.thinking : "") + change.delta };
      return next;
    }
    case "message":
      return [...change.message.content];
    default:
      return next;
  }
}

export function reduce(state: Timeline, event: any): Timeline {
  switch (event.type) {
    case "snapshot":
      return {
        entries: [...event.entries].sort((a: Entry, b: Entry) => a.id - b.id),
        streaming: event.generation?.message?.content,
        running: Object.fromEntries(
          (event.tools ?? []).filter((tool: any) => !tool.entry).map((tool: any) => [tool.callId ?? tool.id, { name: tool.name ?? "", output: "" }]),
        ),
        busy: Boolean(event.run),
        ...(Array.isArray(event.inbox) ? { inbox: event.inbox } : {}),
        ...(event.run ? { runInputs: event.run.inputs ?? [] } : {}),
        ...(event.generation?.retry ? { retry: { attempt: event.generation.attempt, at: event.generation.retry.at, error: event.generation.retry.error } } : {}),
      };
    case "run_start":
      return { ...state, busy: true, runInputs: event.inputs ?? [] };
    case "inbox_update":
      return { ...state, inbox: Array.isArray(event.items) ? event.items : [] };
    case "run_end": {
      const { retry: _settled, runInputs: _inputs, ...rest } = state;
      return { ...rest, busy: false, streaming: undefined };
    }
    case "auto_retry_start":
      return { ...state, retry: { attempt: event.attempt, at: event.at, error: event.errorMessage ?? "" } };
    case "auto_retry_end": {
      const { retry: _settled, ...rest } = state;
      return rest;
    }
    // The harness starts a message with its first committed partial, text included; later partials arrive as changes to
    // it. Starting from nothing would drop the reply's opening words until the final message replaced the stream (§185).
    case "message_start":
      return event.message?.role === "assistant" ? { ...state, streaming: Array.isArray(event.message.content) ? [...event.message.content] : [] } : state;
    case "message_update":
      return { ...state, streaming: (event.changes ?? []).reduce(applyChange, state.streaming ?? []) };
    case "message_end":
      return {
        ...state,
        entries: addEntry(state.entries, event.entry),
        streaming: event.entry?.kind === "pi.assistant" ? undefined : state.streaming,
      };
    case "entry_appended":
      return { ...state, entries: addEntry(state.entries, event.entry) };
    case "tool_execution_start":
      if (event.parentToolCallId) return state;
      return { ...state, running: { ...state.running, [event.toolCallId]: { name: event.toolName, output: "" } } };
    case "tool_execution_update": {
      const current = state.running[event.toolCallId];
      if (!current) return state;
      const output = "set" in (event.output ?? {}) ? event.output.set : current.output.slice(event.output?.trimStart ?? 0) + (event.output?.append ?? "");
      return { ...state, running: { ...state.running, [event.toolCallId]: { ...current, output } } };
    }
    case "tool_execution_end": {
      const { [event.toolCallId]: _done, ...running } = state.running;
      return { ...state, running, entries: event.entry ? addEntry(state.entries, event.entry) : state.entries };
    }
    default:
      return state;
  }
}

export type Item =
  | { kind: "user"; id: number; text: string; view?: PageTarget; origin?: { schedule: string; run: number }; at?: number; taskAnswer?: boolean; reference?: TaskReference }
  | { kind: "report"; id: number; data: { unit: string; title: string; status: string; study: string | null; revises?: string }; text: string; at?: number }
  | { kind: "assistant"; id: number; blocks: Block[]; error?: string; at?: number }
  | { kind: "notice"; id: number; text: string; detail?: string; unfinished?: boolean }
  | { kind: "round"; id: number; data: { round: string; number: number; text: string } }
  | { kind: "round-result"; id: number; data: { round: string; number: number; text: string; strategy?: string } };

/** A visible update actually committed to this conversation, distinct from a child's answer entry. */
export type WorkReceipt = { conversation: string; unit: string; entry: number; status: string };
export function localWorkReceipts(conversation: string, entries: readonly Entry[], visible: readonly Item[]): WorkReceipt[] {
  const local = new Set(entries.filter(entry => String(entry.conversationId) === conversation).map(entry => entry.id));
  const latest = new Map<string, WorkReceipt>();
  for (const item of visible) {
    if (item.kind !== "report" || !local.has(item.id) || !Number.isSafeInteger(item.id) || typeof item.data?.unit !== "string" || !item.data.unit || typeof item.data.status !== "string") continue;
    if ((latest.get(item.data.unit)?.entry ?? -1) < item.id) latest.set(item.data.unit, { conversation, unit: item.data.unit, entry: item.id, status: item.data.status });
  }
  return [...latest.values()].sort((a, b) => a.entry - b.entry);
}

type AgentUpdate = { agent: string; skills: { added: string[]; removed: string[] }; connectors: { added: string[]; removed: string[] }; version: boolean; routing?: boolean; handoffs?: string[] };

/** What changed on a conversation's agent, as one line: "Report Reader updated: + Page Citations · new version". */
function updated(update: AgentUpdate): string {
  const parts = [
    ...update.skills.added.map((name) => `+ ${name}`),
    ...update.skills.removed.map((name) => `− ${name}`),
    ...update.connectors.added.map((name) => `+ ${name}`),
    ...update.connectors.removed.map((name) => `− ${name}`),
    ...(update.version ? [copy.newVersion] : []),
    ...(update.routing ? [copy.routingChanged] : []),
    ...(update.handoffs ?? []).map((name) => copy.newHandoff(name)),
  ];
  return copy.agentUpdated(update.agent, parts.join(" · "));
}

/** A stored page view; entries are durable, so an older shape or a retired page reads as no view. */
/** A schedule's request run is posted with the root `schedule:<id>:<run>`: the message came from the schedule, not the keyboard. */
export function scheduledOrigin(root: unknown): { schedule: string; run: number } | undefined {
  const match = typeof root === "string" ? /^schedule:([^:]+):(\d+)$/.exec(root) : null;
  return match ? { schedule: match[1]!, run: Number(match[2]) } : undefined;
}

function viewOf(value: unknown): PageTarget | undefined {
  const target = value as { page?: unknown; params?: unknown } | null;
  if (!target || typeof target.page !== "string") return undefined;
  try {
    return checkTarget(target.page, (target.params ?? {}) as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

/** The visible items of a timeline, with each tool call paired to its result. */
export function items(timeline: Timeline): { items: Item[]; results: Map<string, Extract<ModelMessage, { role: "toolResult" }>> } {
  const results = new Map<string, Extract<ModelMessage, { role: "toolResult" }>>();
  const shown: Item[] = [];
  // A taken-back turn stays stored but leaves the timeline, as it left the model's context.
  const omitted = new Set(timeline.entries.flatMap((entry) => (entry.edits ?? []).filter((edit) => edit.action === "omit").map((edit) => edit.target)));
  timeline.entries.forEach((entry, index) => {
    if (omitted.has(entry.id)) return;
    // A taken-back turn only happens inside an edit, whose new message stands in for the old one.
    if (entry.kind === "raqs.revert") return;
    // An improvement round starts a fresh context on purpose; the round itself says so.
    if (entry.kind === "pi.reset" && timeline.entries[index + 1]?.kind === "raqs.round") return;
    if (entry.kind === "raqs.round") {
      shown.push({ kind: "round", id: entry.id, data: entry.data });
      return;
    }
    if (entry.kind === "raqs.round-result") {
      shown.push({ kind: "round-result", id: entry.id, data: entry.data });
      return;
    }
    // The agent changed between two of the user's turns: one line before the turn that first runs with it.
    if (entry.kind === "raqs.notice" && typeof entry.data?.text === "string") {
      // RAQS-U06 / RAQS-U12: Localize backend turn-end guard notice into the viewer's language and tag it as unfinished
      // so the preceding unexecuted turn suppresses Save-to-Artifacts and displays an explicit unverified notice.
      const raw = entry.data.text;
      const unfinished = isStillStoppedNoticeText(raw);
      const localized = unfinished ? copy.stillStopped : raw;
      shown.push({ kind: "notice", id: entry.id, text: localized, ...(unfinished ? { unfinished: true } : {}) });
      return;
    }
    if (entry.kind === "raqs.agent-updated") {
      shown.push({ kind: "notice", id: entry.id, text: updated(entry.data as AgentUpdate) });
      return;
    }
    // The harness keeps a compaction's summary as a model message; the user reads it as a line, the summary inside (§136).
    if (entry.kind === "pi.compaction") {
      const summary = textOf(entry.model?.[0]).replace(/^[\s\S]*?<summary>\n?/, "").replace(/\n?<\/summary>\s*$/, "").trim();
      shown.push({ kind: "notice", id: entry.id, text: copy.summarized,...(summary ? { detail: summary } : {}) });
      return;
    }
    if (entry.kind === "pi.reset") {
      shown.push({ kind: "notice", id: entry.id, text: copy.startedFresh });
      return;
    }
    if (entry.kind === "raqs.forge-event") {
      const labels: Record<string, string> = copy.forgeEvents;
      const evName = String(entry.data?.event ?? "");
      const detailText = textOf(entry.model?.[0]);
      const isPlugin = entry.data?.kind === "plugin" || /^Installed the plugin /i.test(detailText.trim());
      const label = (evName === "publish" && isPlugin
        ? labels.publishPlugin ?? labels.publish
        : labels[evName]) ?? copy.buildUpdated;
      const formatted = isPlugin && copy.forgePlugin ? copy.forgePlugin(label) : copy.forge(label);
      shown.push({ kind: "notice", id: entry.id, text: formatted, detail: detailText });
      return;
    }
    const message = entry.model?.[0];
    // When the message was recorded, for a turn's duration (§157).
    const at = message && "timestamp" in message && typeof message.timestamp === "number" ? { at: message.timestamp } : {};
    if (message?.role === "toolResult") {
      results.set(message.toolCallId, message);
      return;
    }
    if (entry.kind === "raqs.user" || entry.kind === "raqs.task-answer") {
      const view = viewOf(entry.data?.view);
      const origin = scheduledOrigin(entry.data?.root);
      const rawRef = entry.data?.reference;
      const reference: TaskReference | undefined =
        rawRef && typeof rawRef === "object" && typeof rawRef.task === "string" && typeof rawRef.step === "string"
          ? { task: rawRef.task, step: rawRef.step, path: Array.isArray(rawRef.path) ? rawRef.path.filter((p: unknown): p is string => typeof p === "string") : [] }
          : undefined;
      shown.push({ kind: "user", id: entry.id, text: entry.data?.text ?? "", ...(view ? { view } : {}), ...(origin ? { origin } : {}), ...(reference ? { reference } : {}), ...(entry.kind === "raqs.task-answer" ? { taskAnswer: true } : {}), ...at });
    }
    else if (entry.kind === "raqs.work-report") shown.push({ kind: "report", id: entry.id, data: entry.data, text: textOf(message), ...at });
    // Execution diagnostics stay in the original record, not the user's conversation or instructions.
    else if (entry.kind === "raqs.turn-guard") return;
    else if (entry.kind === "raqs.plan-issue") {
      const planLabel = typeof entry.data?.plan === "string" ? entry.data.plan : copy.plan;
      const stepLabel = typeof entry.data?.step === "string" ? ` / ${entry.data.step}` : "";
      const detail = typeof entry.data?.summary === "string" ? entry.data.summary : textOf(message);
      shown.push({ kind: "notice", id: entry.id, text: copy.escalated(planLabel, stepLabel), ...(detail ? { detail } : {}) });
    }
    else if (message?.role === "user") {
      const text = textOf(message);
      if (text.includes("[Source: the platform, about the work this unit serves;")) {
        const first = text.split("\n")[0]?.trim() || copy.platformNotice;
        shown.push({ kind: "notice", id: entry.id, text: first, detail: text });
      } else {
        shown.push({ kind: "user", id: entry.id, text, ...at });
      }
    }
    else if (message?.role === "assistant") {
      shown.push({ kind: "assistant", id: entry.id, blocks: message.content, ...(message.errorMessage ? { error: message.errorMessage } : {}), ...at });
    }
  });
  return { items: shown, results };
}

export function textOf(message: ModelMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/** A user message, work report or notice, and the agent messages that follow it. */
export type Turn = { lead?: Item; assistants: Extract<Item, { kind: "assistant" }>[] };

/** A work report and an explicit presentation in its own reply refer to one result, not two cards. */
export function reportPresentedInReply(turn: Turn, results: ReadonlyMap<string, Extract<ModelMessage, { role: "toolResult" }>>): boolean {
  const study = turn.lead?.kind === "report" ? turn.lead.data.study : undefined;
  if (!study) return false;
  return turn.assistants.some(item => item.blocks.some(block => {
    if (block.type !== "toolCall" || block.name !== "present") return false;
    const result = results.get(block.id);
    return !result?.isError && result?.details?.deliverable?.kind === "study" && result.details.deliverable.id === study;
  }));
}

/** Replies written while work ran, which read as stale once that work reports back: before the user's next message, a
 * later turn led by a work report has a reply of its own. Their text folds; their cards stay. A reply the user
 * answered stays in view, since the dialogue moved on from it. */
export function supersededTurns(turns: Turn[]): Set<number> {
  const folded = new Set<number>();
  let answeredLater = false;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (answeredLater && turn.assistants.length) folded.add(index);
    if (turn.lead?.kind === "user") answeredLater = false;
    else if (turn.lead?.kind === "report" && turn.assistants.some((item) => item.blocks.some((block) => block.type === "text" && block.text.trim()))) answeredLater = true;
  }
  return folded;
}

/** Turns: each user message, work report or notice leads the agent messages that follow it. */
export function group(shown: Item[]): Turn[] {
  const turns: Turn[] = [];
  for (const item of shown) {
    if (item.kind === "assistant") {
      if (!turns.length) turns.push({ assistants: [] });
      turns.at(-1)!.assistants.push(item);
    } else turns.push({ lead: item, assistants: [] });
  }
  return turns;
}

/** Return the list of per-target unrecovered web failures (`web_read` by URL, `web_search` by query) in a turn (RAQS-U06-R1). */
export function turnUnrecoveredWebFailures(
  assistants: readonly Extract<Item, { kind: "assistant" }>[],
  results: ReadonlyMap<string, Extract<ModelMessage, { role: "toolResult" }>>,
): UnrecoveredWebTarget[] {
  const calls: WebCallReceipt[] = [];
  for (const assistant of assistants) {
    for (const block of assistant.blocks) {
      if (block.type !== "toolCall") continue;
      if (block.name !== "web_search" && block.name !== "web_read") continue;
      const result = results.get(block.id);
      if (!result) continue;
      const resultUrl =
        typeof result.details?.source_url === "string"
          ? result.details.source_url
          : typeof result.details?.url === "string"
            ? result.details.url
            : undefined;
      calls.push({
        id: block.id,
        name: block.name,
        arguments: block.arguments,
        isError: result.isError,
        resultUrl,
      });
    }
  }
  return unrecoveredWebFailures(calls);
}

/** Whether a turn attempted web lookup (`web_search` / `web_read`) and ended with any per-target unrecovered error (RAQS-U06-R1). */
export function turnHasUnrecoveredWebFailure(
  assistants: readonly Extract<Item, { kind: "assistant" }>[],
  results: ReadonlyMap<string, Extract<ModelMessage, { role: "toolResult" }>>,
): boolean {
  return turnUnrecoveredWebFailures(assistants, results).length > 0;
}

/** Whether a turn in `turns` was flagged by turn-end guard as describing unexecuted work (`STILL_STOPPED`, RAQS-U12). */
export function turnStoppedUnfinished(turns: readonly Turn[], index: number): boolean {
  const next = turns[index + 1];
  return Boolean(next && next.assistants.length === 0 && next.lead?.kind === "notice" && next.lead.unfinished === true);
}

/** Original entry ids owned by each visible turn, including active receipts of its tool calls. A late parallel
 * receipt belongs to its caller, even when its id is later than another user's message. Records are not rewritten. */
export function turnEntryIds(turns: readonly Turn[], entries: readonly Entry[], results: ReadonlyMap<string, Extract<ModelMessage, { role: "toolResult" }>>): number[][] {
  const receipts = new Map<string, number[]>();
  for (const entry of entries) for (const message of entry.model ?? []) {
    if (message.role !== "toolResult" || results.get(message.toolCallId) !== message) continue;
    receipts.set(message.toolCallId, [...(receipts.get(message.toolCallId) ?? []), entry.id]);
  }
  return turns.map((turn) => [...new Set([
    ...(turn.lead ? [turn.lead.id] : []),
    ...turn.assistants.flatMap((assistant) => [assistant.id, ...assistant.blocks.flatMap((block) => block.type === "toolCall" ? receipts.get(block.id) ?? [] : [])]),
  ])].sort((a, b) => a - b));
}
