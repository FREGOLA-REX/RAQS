// Page operations: the agent opens registered pages for the user. The web client applies the directive it
// finds in the tool result details; when the user follows the agent it navigates, otherwise it offers a link.

import type { Context } from "@earendil-works/chord/context";
import { type AssistantMessage, type Message, Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { checkTarget, PAGES } from "../shared/pages.ts";
import type { WorkspaceFiles } from "../workspace/files.ts";
import { RequestError } from "../shared/errors.ts";

const catalog = Object.entries(PAGES)
  .map(([name, page]) => {
    const params = page.params.map((item) => `${item.name}${item.required ? "" : "?"}`).join(", ");
    return `${name}(${params}): ${page.description}`;
  })
  .join("\n");

const openTool = (files: WorkspaceFiles) => defineTool({
  name: "ui_open",
  description:
    "Open a page of the platform for the user, for example a result you just produced or a document section " +
    `you cite. This can move the user's browser: use it to show what they should inspect, not to test links or verify evidence. Read source records or file receipts for verification; keep other references as links in the deliverable. Pages:\n${catalog}`,
  parameters: Type.Object({
    page: Type.String(),
    params: Type.Optional(Type.Record(Type.String(), Type.String())),
    reason: Type.Optional(Type.String({ maxLength: 200, description: "Shown to the user next to the link" })),
  }),
  replay: "safe",
  execute: async (args) => {
    const target = checkTarget(args.page, args.params ?? {});
    if (target.page === "note") {
      target.params.path = files.path(target.params.path!);
      if (files.read(target.params.path) === null) throw new RequestError("No saved note at that workspace path. Use the workspace_path returned by the file tool; files_find can locate an earlier note.");
    }
    return {
      output: [{ type: "text", text: `Prepared the ${PAGES[target.page].title} page link; the browser will open it when following this conversation.` }],
      details: { directive: { kind: "open", target, reason: args.reason ?? "" } },
    };
  },
});

/** The conversation's messages, for a tool to see the message that called it. */
export type MessageReader = (id: ConversationId, context: Context) => Promise<readonly Message[]>;

/** The calls that failed beside `callId` in the message that made it: a claim of completion made with them then leaves
 * what they were for undone (G2-direct on r43: a Playbook proposal refused with study_finish in the same message;
 * §132: a plan step delivered beside a refused output_submit). */
export function failedBeside(messages: readonly Message[], callId: string): string[] {
  const at = messages.findLastIndex((message) => message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.id === callId));
  if (at < 0) return [];
  const message = messages[at]!;
  const siblings = new Set(message.role === "assistant" ? message.content.flatMap((block) => (block.type === "toolCall" && block.id !== callId ? [block.id] : [])) : []);
  // A call of the round that has not returned yet stands in the transcript as a missing result: it has not failed.
  const failed = (item: Message) => item.role === "toolResult" && item.isError && siblings.has(item.toolCallId) && (item.details as { reason?: unknown } | undefined)?.reason !== "missing_result";
  return messages.slice(at + 1).flatMap((item) => (failed(item) && item.role === "toolResult" ? [item.toolName] : []));
}

/** Whether an assistant message is the answer itself: it says something and calls only `present`. Then showing its
 * cards ends the turn, and the model is not asked to speak again after them; the turn-end guard reads it as the answer. */
export function closesWith(message: AssistantMessage): boolean {
  const said = message.content.some((part) => part.type === "text" && part.text.trim().length > 0);
  return said && message.content.every((part) => part.type !== "toolCall" || part.name === "present");
}

/** Whether the assistant message that made this call is the answer itself. */
async function closesAnswer(messages: MessageReader, id: ConversationId, context: Context): Promise<boolean> {
  const last = (await messages(id, context)).findLast((message) => message.role === "assistant");
  return last?.role === "assistant" && closesWith(last);
}

/** A deliverable the answer rests on, shown in the conversation as its card; nothing navigates away. */
const presentTool = (messages: MessageReader) =>
  defineTool({
    name: "present",
    description:
      "Show the user a deliverable in the conversation as a card they can open: a study's research report (study), a dataset such as one carrying a custom factor (dataset), a source from the Library (resource), or an output: what an earlier piece of work delivered, with what it made (output, id output-…). Use it for what your answer rests on or produced, instead of writing ids in your message. A message whose only calls are present is taken as your whole answer and ends your turn: write all of the answer in that message, or call present beside the calls of a step you still have to take.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("study"), Type.Literal("dataset"), Type.Literal("resource"), Type.Literal("output")]),
      id: Type.String({ minLength: 1, maxLength: 120 }),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const page = ({ study: "study", dataset: "dataset", resource: "resource", output: "artifact" } as const)[args.kind];
      checkTarget(page, { id: args.id });
      const closing = await closesAnswer(messages, api.conversationId, context);
      return {
        output: [{ type: "text", text: `Shown to the user as a ${args.kind} card under your message.` }],
        details: { deliverable: { kind: args.kind, id: args.id } },
        ...(closing ? { control: { terminate: true } as const } : {}),
      };
    },
  });

export function uiExtension(messages: MessageReader, files: WorkspaceFiles) {
  return defineExtension({ name: "ui", tools: [openTool(files), presentTool(messages)] });
}
