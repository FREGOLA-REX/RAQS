// Files a work unit delivers (platform design §203.1, execution chains §6.15). The unit makes them in its own working
// folder, reads them back and names them with work_return; the tool's result is the declaration, kept in the unit's own
// log. Its Supervisor settles the latest declaration made after its own delivery into the work's existing result
// publication. No second store: bytes stay in the workspace's content-addressed history, the declaration in the
// native tool receipt, the settled list in `raqs.work-result`.

import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineExtension, defineTool, type EntryId, type ToolExecutionApi, type Tx } from "@earendil-works/pi-durable";
import { isAbsolute } from "node:path";
import { type FileProducer, WORK_FILES_DIRECTORY, type WorkFile, workFolder } from "../shared/file-version.ts";
import { RequestError } from "../shared/errors.ts";
import { asText, FileHistoryDoc, FileObservationsDoc, type WorkspaceFiles } from "../workspace/files.ts";

const MAX_FILES = 21;

/** The tool result details a declaration is kept as. */
export type WorkReturn = { work_return: { files: WorkFile[]; items?: { id: string; index: number }[] } };

/** The work a conversation is doing, when it is a work unit: its starter's conversation and its name there. */
export type UnitOf = (api: ToolExecutionApi, context: Context) => Promise<{ name: string; parent: string } | undefined>;
/** A file another work returned, read under this unit's own grants (work_result's rules); throws when not granted. */
export type ReturnedFile = (api: ToolExecutionApi, reference: string, context: Context) => Promise<WorkFile>;

/** A returned file's stored bytes as text, or undefined when they are not text. */
export function storedText(files: WorkspaceFiles, file: WorkFile): string | undefined {
  return asText(files.snapshotBytes(file));
}

/** work_return: name the files this work delivers, each read back since its last change. */
export function workReturnExtension(files: WorkspaceFiles, unitOf: UnitOf, returnedFile: ReturnedFile) {
  const tool = defineTool({
    name: "work_return",
    description: "Return exact files after reading them back. Use main and attachments for files you wrote, and forward for originals you read from other work. For named Plan outputs, supply items mapping each contract id to its returned file position, starting at zero. Calling again replaces the declaration.",
    parameters: Type.Object({
      main: Type.Optional(Type.String({ minLength: 1, description: "The deliverable file: its workspace_path, or a path in your working folder" })),
      attachments: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_FILES - 1, description: "Supporting files, such as a data table behind the main file" })),
      forward: Type.Optional(Type.Array(Type.String({ pattern: "^work:.+#file=(0|[1-9][0-9]*)$" }), { maxItems: MAX_FILES, description: "Files other work returned to you, by exact reference; the first is the main file when you name no main of your own" })),
      items: Type.Optional(Type.Array(Type.Object({ id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,40}$" }), index: Type.Integer({ minimum: 0, maximum: MAX_FILES - 1 }) }), { maxItems: MAX_FILES, description: "Use the named Plan output ids and index the files in main, attachments, forward order" })),
    }, { additionalProperties: false }),
    execute: async (args, api, context) => {
      const info = await unitOf(api, context);
      if (!info?.name) throw new RequestError("Only work handed to you returns files this way");
      const self = String(api.conversationId);
      const own = `${workFolder(self)}/`;
      const named = [...(args.main ? [{ path: args.main, role: "main" as const }] : []), ...(args.attachments ?? []).map((path) => ({ path, role: "attachment" as const }))];
      if (!named.length && !args.forward?.length) throw new RequestError("Name the main file, its attachments or files to forward");
      const observed = await api.snapshot(FileObservationsDoc, api.conversationId, context);
      const history = await api.snapshot(FileHistoryDoc, context);
      const returned: WorkFile[] = [];
      for (const item of named) {
        const given = isAbsolute(item.path) ? files.path(item.path) : item.path.startsWith(`${WORK_FILES_DIRECTORY}/`) ? item.path : `${own}${item.path}`;
        const at = files.readable(given, self);
        if (!at.startsWith(own)) throw new RequestError(`${at} is not in your working folder: return only files this work made`);
        if (returned.some((file) => file.path === at)) throw new RequestError(`${at} is named twice`);
        const sha = files.capture(at);
        if (sha === null) throw new RequestError(`${at} does not exist`);
        if (observed?.reads?.[at] !== sha) throw new RequestError(`Read ${at} back after its last change before returning it`);
        const version = history?.files[at]?.findLast((item) => item.sha === sha);
        if (!version || version.conversation !== self) throw new RequestError(`${at} has no recorded write by this work`);
        const producer: FileProducer = { by: "agent", conversation: self, ...(version.call ? { call: version.call } : {}), ...(version.tool ? { tool: version.tool } : {}), at: version.at, work: { parent: info.parent, unit: info.name } };
        returned.push({ ...files.snapshot(at, { ...version, producer }), role: item.role });
      }
      // A forwarded file keeps its producer and bytes; only its role here and where it came from are added.
      for (const reference of args.forward ?? []) {
        if (returned.some((file) => file.from === reference)) throw new RequestError(`${reference} is named twice`);
        const file = await returnedFile(api, reference, context);
        files.snapshotBytes(file);
        const role = returned.some((item) => item.role === "main") ? "attachment" as const : "main" as const;
        returned.push({ ...file, role, from: reference });
      }
      if (returned.length > MAX_FILES) throw new RequestError(`Return at most ${MAX_FILES} files`);
      if (args.items && (new Set(args.items.map(item => item.id)).size !== args.items.length || args.items.some(item => !returned[item.index]))) throw new RequestError("Map each distinct named output to a returned file position");
      const listed = returned.map((file) => `${file.name} (${file.role}, ${file.bytes} bytes${file.from ? ", forwarded" : ""})`).join("; ");
      return { output: [{ type: "text", text: `These exact versions go back with your answer: ${listed}. Later edits make new versions and need another work_return.` }], details: { work_return: { files: returned, ...(args.items ? { items: args.items } : {}) } } satisfies WorkReturn };
    },
  });
  return defineExtension({ name: "work-return", tools: [tool] });
}

/** The files a Supervisor's delivery settles: the latest successful declaration issued by an assistant message after
 * this Supervisor's own placed input, with every version's bytes still stored. `undefined` when none was made. */
export async function declaredFiles(tx: Tx, unit: ConversationId, supervisor: string, files: WorkspaceFiles): Promise<WorkReturn["work_return"] | undefined> {
  const placed = (await tx.submissionByRequest(unit, `work:${supervisor}:0`))?.entry;
  if (placed === undefined) return undefined;
  const issued = new Set<string>();
  let found: WorkReturn["work_return"] | undefined;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries({ conversationId: unit, minEntryId: placed as EntryId, order: "ascending" }, 200, cursor);
    for (const entry of page.items) {
      if (Number(entry.id) <= Number(placed)) continue;
      for (const message of entry.model ?? []) {
        if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall" && part.name === "work_return") issued.add(part.id);
        if (message.role === "toolResult" && message.toolName === "work_return" && !message.isError && issued.has(message.toolCallId)) found = (message.details as WorkReturn | undefined)?.work_return;
      }
    }
    cursor = page.next;
  } while (cursor);
  if (!found) return undefined;
  if (!found.items) for (const file of found.files) files.snapshotBytes(file);
  return found;
}

