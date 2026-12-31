// Native transcript boundaries: a branch must never inherit an unanswered tool call.
import type { Context } from "@earendil-works/chord/context";
import type { ContextEdit, ContextView, Conversation, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { Message, UserMessage } from "@earendil-works/pi-ai";

export function forkBoundary(view: Pick<ContextView, "entries" | "contributions">): EntryId | undefined {
  const pending = new Set<string>();
  let boundary: EntryId | undefined;
  for (const [index, entry] of view.entries.entries()) {
    // Native contributions already account for edits, reverts and excluded stop reasons.
    for (const message of view.contributions[index] ?? []) {
      if (message.role === "assistant") for (const block of message.content) if (block.type === "toolCall") pending.add(block.id);
      if (message.role === "toolResult") pending.delete(message.toolCallId);
    }
    if (!pending.size) boundary = entry.id;
  }
  return boundary;
}

const textOf = (message: UserMessage | undefined): string => (typeof message?.content === "string" ? message.content : (message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));

/** The input a forked replay submits again (platform design §217), as it arrived right after the fork point, with what
 * the user or the starter last said before it. Undefined when the fork point leaves a tool call open, or what follows it
 * is not that input. */
export type Arrival = { view: ContextView; content: UserMessage["content"]; kind: string; data: EntryRecord["data"]; text: string; asked: string };

export async function arrivalAt(source: Conversation | undefined, fork: { at: number } | undefined, again: number, context: Context): Promise<Arrival | undefined> {
  if (!source || !fork) return undefined;
  const [view, through] = await Promise.all([source.context(context, { at: fork.at as EntryId }), source.context(context, { at: again as EntryId })]);
  const entry = through.entries.at(-1);
  const message = entry?.model?.find((item): item is UserMessage => item.role === "user");
  if (!entry || !message || Number(forkBoundary(view)) !== fork.at || Number(entry.id) !== again || Number(through.entries.at(-2)?.id) !== fork.at) return undefined;
  const said = view.entries.findLast((item) => item.kind === "raqs.user" || item.kind === "pi.user");
  const asked = said?.kind === "raqs.user" ? String((said.data as { text?: unknown } | undefined)?.text ?? "") : textOf(said?.model?.find((item): item is UserMessage => item.role === "user"));
  return { view, content: message.content, kind: entry.kind, data: entry.data, text: textOf(message), asked };
}

/** Edits that put `instructions` where a conversation's instructions stand in the history a fork inherits (§217): in
 * every system message that set them, or in the first when none did, so the fork reads them from the conversation's
 * start, as the asset is read, and not as an update just before the input it answers. The harness renders a
 * conversation's instructions as its last section, tagged. */
export function instructionEdits(view: Pick<ContextView, "entries" | "contributions">, instructions: string | undefined): ContextEdit[] {
  const rendered = instructions === undefined ? null : `<instructions>\n${instructions}\n</instructions>`;
  const sets = (message: Message) => message.role === "system" && message.sections !== undefined && "instructions" in message.sections;
  const systems = view.entries.map((entry, index) => ({ entry, messages: view.contributions[index] ?? [] })).filter(({ entry }) => entry.kind === "pi.system");
  const setting = systems.filter(({ messages }) => messages.some(sets));
  // What the history already holds needs no edit: the last value it set, or none.
  const held = setting.flatMap(({ messages }) => messages.filter(sets).map((message) => (message as { sections: Record<string, string | null> }).sections.instructions ?? null)).at(-1) ?? null;
  if (held === rendered) return [];
  return (setting.length ? setting : systems.slice(0, 1)).map(({ entry, messages }) => ({
    target: entry.id,
    action: "replace" as const,
    messages: messages.map((message) => (message.role === "system" && (sets(message) || !setting.length) ? { ...message, sections: { ...message.sections, instructions: rendered } } : message)),
  }));
}
