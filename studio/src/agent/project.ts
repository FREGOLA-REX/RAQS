// A conversation in a project works inside that research line. Each turn it sees the project's instructions from the
// user, the measurement its studies start from, and a short catalog of what the line has: the outputs its agents
// produced in any of its conversations (platform design §41), the user's notes and the sources, each a line read in
// full when a request needs it. Its notes live in the project's folder. The host sets the project when the
// conversation is created; the model never picks it.

import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { EngineClient, OutputView, PlacedKind, ProjectView, SourceCard } from "../engine/client.ts";
import { RequestError } from "../shared/errors.ts";
import { TREE_PAGE } from "../shared/project-tree.ts";
import { type PageName, pageLinksIn } from "../shared/pages.ts";
import { errorFields, logger } from "../log.ts";
import { FileHistoryDoc, type WorkspaceFiles } from "../workspace/files.ts";
import { BindingDoc, ConversationsDoc } from "./documents.ts";
import { attachmentsText, type OutputKeeper } from "./outputs.ts";
import { userConversation } from "./work.ts";

const log = logger("project");

/** Characters of project context per request; the catalog lists the latest items and counts the rest. */
const BUDGET = 3000;
const LISTED = 6;
const TIMEOUT_MS = 1500;

export const projectFolder = (id: string): string => `projects/${id}`;
export const conversationFolder = (key: string): string => `conversations/${key}`;

const LABELS: Record<string, string> = {
  fee_bps: "commission {} bps",
  slippage_bps: "slippage {} bps",
  sell_tax_bps: "stamp duty on sells {} bps",
  min_fee: "minimum commission {}",
  benchmark: "benchmark {}",
  accept_start: "holdout from {}",
  accept_end: "holdout to {}",
  search_start: "search from {}",
  search_end: "search to {}",
  train_end: "training to {}",
};

/** The project's measurement defaults as a reader states them. */
export function measurementText(project: Pick<ProjectView, "dataset" | "defaults">): string {
  const defaults = project.defaults;
  const parts = [
    ...(project.dataset ? [`dataset ${project.dataset}`] : []),
    ...Object.entries(defaults).flatMap(([key, value]) => {
      if (key === "price_limits") return [value === "a_share" ? "A-share price limits by board and ST status" : "a flat price limit"];
      if (key === "limit_threshold") return [value === null ? "no price limits" : `limit threshold ${String(value)}`];
      const label = LABELS[key];
      return [label ? label.replace("{}", String(value)) : `${key} ${JSON.stringify(value)}`];
    }),
  ];
  return parts.join(", ");
}

/** A member of one of the user's folders (platform design §131), as the agent reads it: what it is, its id and its reader. */
export type FolderMember = { folder: string; kind: PlacedKind; ref: string; title: string };
/** How the agent names an object a user points at, in a folder (§131) or a message (§134), and the tool that reads it. */
const MEMBER_LABEL: Record<PlacedKind, string> = { resource: "source", study: "research report", output: "output", file: "file", conversation: "conversation", strategy: "strategy" };
const MEMBER_READ: Record<PlacedKind, string> = { resource: "resource_read", study: "study_inspect", output: "output_read", file: "read", conversation: "", strategy: "strategy_records" };
const PAGE_KIND: Partial<Record<PageName, PlacedKind>> = { resource: "resource", study: "study", artifact: "output", note: "file", conversation: "conversation", strategy: "strategy" };
/** What a message may name beyond a project's members (X1): a factor or a dataset, with its reader; a strategy's records. */
const NAMED: Partial<Record<PageName, { label: string; read: string }>> = { factor: { label: "factor", read: "factor_read" }, dataset: { label: "dataset", read: "data_describe" } };

/** The objects a message links to by their page addresses (platform design §134), as the agent reads them: kind, the
 * title the link gives, id, a resource's revision or section, and reader. The links are the user's own words; this
 * only says what they name. Undefined when it links to none. */
export function referencesIn(text: string): string | undefined {
  const named = new Map<string, string>();
  for (const { title, target } of pageLinksIn(text)) {
    const kind = PAGE_KIND[target.page];
    const id = target.params.id ?? target.params.path;
    const other = NAMED[target.page];
    if (!kind && other && id && !named.has(`${target.page}:${id}`)) named.set(`${target.page}:${id}`, `${other.label} “${title}” (${id}, ${other.read})`);
    if (!kind || !id || named.has(`${kind}:${id}`)) continue;
    const where = [target.params.revision ? `revision ${target.params.revision}` : "", target.params.section ? `section ${target.params.section}` : ""].filter(Boolean);
    named.set(`${kind}:${id}`, `${MEMBER_LABEL[kind]} “${title}” (${[id, ...where, MEMBER_READ[kind]].filter(Boolean).join(", ")})`);
  }
  return named.size ? [...named.values()].join("; ") : undefined;
}
const FOLDER_BUDGET = 1100;
const FOLDER_LISTED = 8;

/** The user's folders and their current members: a placement counts only while its object is in the project, and a
 * title comes from the object's own owner. `outputs`, `conversations` and `notes` name the members their owners know of:
 * a deleted note keeps its placement, which Undo restores it to, and is not a member. */
export function folderMembers(project: ProjectView, outputs: ReadonlyMap<string, string>, conversations: ReadonlyMap<string, string>, notes: ReadonlySet<string>): FolderMember[] {
  const titles: Record<PlacedKind, (ref: string) => string | undefined> = {
    resource: (ref) => project.sources.find((source) => source.id === ref)?.title,
    study: (ref) => { const found = project.studies.find((study) => study.study_id === ref); return found ? found.title ?? found.objective : undefined; },
    strategy: (ref) => project.strategies.find((strategy) => strategy.strategy === ref)?.name,
    file: (ref) => (notes.has(ref) ? ref.slice(projectFolder(project.id).length + 1) : undefined),
    output: (ref) => outputs.get(ref),
    conversation: (ref) => conversations.get(ref),
  };
  return project.placements.flatMap((item) => {
    const title = titles[item.kind]?.(item.ref);
    return title === undefined ? [] : [{ folder: item.folder, kind: item.kind, ref: item.ref, title }];
  });
}

/** The folders section of the project context: each folder's members with the tool that reads them, so a request that
 * names a folder ("compare the materials in Round 1") reads those originals. A long folder points to project_folder. */
export function foldersText(folders: readonly string[], members: readonly FolderMember[]): string {
  if (!folders.length) return "";
  const lines = folders.map((folder) => {
    const inside = members.filter((member) => member.folder === folder);
    const shown = inside.slice(0, FOLDER_LISTED).map((member) => `${MEMBER_LABEL[member.kind]} “${member.title}” (${member.ref}${MEMBER_READ[member.kind] ? `, ${MEMBER_READ[member.kind]}` : ""})`);
    const more = inside.length > shown.length ? `; ${inside.length - shown.length} more: project_folder` : "";
    return `- ${folder}: ${shown.length ? shown.join("; ") : "empty"}${more}`;
  });
  const text = ["The user's folders in this project (what is not in one is at the project root):", ...lines].join("\n");
  return text.length > FOLDER_BUDGET ? `${text.slice(0, FOLDER_BUDGET - 40)}… (project_folder lists every folder)` : text;
}

/** What a turn in this project knows of it, within the budget. `outputs` are the latest of the line's outputs and their
 * total; `notes` the user's own notes, newest first. */
export function projectNote(project: ProjectView, outputs: { items: readonly OutputView[]; total: number }, notes: readonly string[], library = 0, folders = ""): string {
  const folder = projectFolder(project.id);
  const head = [
    `[Project "${project.name}"${project.description ? `: ${project.description}` : ""}. This conversation belongs to it.]`,
    ...(project.preferences ? [`The user's instructions for work in this project:\n${project.preferences}`] : []),
  ];
  const measured = measurementText(project);
  if (measured) {
    head.push(`Studies here start from: ${measured}. study_draft fills these in when you leave them out; what the user says in this conversation wins.`);
  }
  head.push(`Your working folder is ${folder}/: notes you keep for the user go there, and relative paths resolve there.`);
  if (folders) head.push(folders);
  const section = (title: string, lines: string[], total: number) =>
    total ? [`${title} (${total}${total > lines.length ? `, latest ${lines.length}` : ""}):`, ...lines] : [];
  const catalog = [
    ...section(
      "Outputs, what this project's agents produced in any of its conversations",
      outputs.items.slice(0, LISTED).map((item) => `- ${item.title}${item.summary ? ` — ${item.summary.slice(0, 160)}` : ""} (${item.id}${item.labels.includes("backtested") ? ", measured by the platform" : ""}${item.attachments.length ? `; carries ${attachmentsText(item.attachments)}` : ""})`),
      outputs.total,
    ),
    ...section("The user's notes", notes.slice(0, LISTED).map((path) => `- ${path.slice(folder.length + 1)}`), notes.length),
    ...section("Sources", project.sources.slice(0, LISTED).map((source) => `- ${source.title} (${source.id})`), project.sources.length),
  ];
  if (project.experiments) catalog.push(`The project's studies ran ${project.experiments} experiments; they count as trials when one result is chosen.`);
  if (catalog.length) catalog.push("Read only what the request needs: an output with output_read (a report's sections with study_inspect), a note with read, a source with resource_read. Build on an output instead of redoing its work, and say which one.");
  // The project's sources are not the Library: every source in it is readable here (R1 on r56, finding 146: asked which
  // report in the Library says it, the assistant answered from the project's three).
  const elsewhere = library - project.sources.length;
  if (elsewhere > 0) catalog.push(`The Library holds ${library} sources in all, ${elsewhere} beyond the project's, readable here too: search with lookup for what is not listed here.`);
  else if (catalog.length) catalog.push("Search with lookup for what is not listed here.");
  const text = [...head, ...catalog].join("\n");
  return text.length > BUDGET ? `${text.slice(0, BUDGET - 1)}…` : text;
}

/** What a workspace conversation outside a project can browse before it searches (platform design §69): the Library's
 * newest sources and the newest outputs from anywhere, with their totals, within the budget. Search is for what the
 * catalog does not list (C1 had a project; AB1a d1-3 had none, so a one-source Library never reached the turn). */
export function workspaceNote(sources: { items: readonly SourceCard[]; total: number }, outputs: { items: readonly OutputView[]; total: number }): string {
  const section = (title: string, lines: string[], total: number) =>
    total ? [`${title} (${total}${total > lines.length ? `, latest ${lines.length}` : ""}):`, ...lines] : [];
  const catalog = [
    ...section(
      "Library sources (broker reports, papers)",
      sources.items.slice(0, LISTED).map((item) => `- ${item.title}${item.simulated ? " (simulated)" : ""}${item.summary ? ` — navigation preview${item.summary_coverage?.truncated ? " of opening excerpt" : ""}: ${item.summary.slice(0, 160)}` : ""} (${item.id}, ${item.sections} sections)`),
      sources.total,
    ),
    ...section(
      "Outputs, what agents produced in any conversation",
      outputs.items.slice(0, LISTED).map((item) => `- ${item.title}${item.summary ? ` — ${item.summary.slice(0, 160)}` : ""} (${item.id}${item.labels.includes("backtested") ? ", measured by the platform" : ""})`),
      outputs.total,
    ),
  ];
  if (!catalog.length) return "";
  const text = [
    "[What this workspace holds to read]",
    ...catalog,
    "Read only what the request needs: a source with resource_outline and resource_read, an output with output_read. Search with lookup for what is not listed here.",
  ].join("\n");
  return text.length > BUDGET ? `${text.slice(0, BUDGET - 1)}…` : text;
}

/** The project's conversations by id and title, from the user's own conversation list. */
function conversationTitles(items: Record<string, { project?: string; title: string }> | undefined, project: string): Map<string, string> {
  return new Map(Object.entries(items ?? {}).flatMap(([id, item]) => (item.project === project ? [[id, item.title] as const] : [])));
}

/** Outputs a folder listing can name at most; a project with more lists its newest. */
const MEMBERS_READ = 100;

/** The newest outputs and the titles used by folders share one visibility check. Older placed outputs are
 * fetched by ID, and an unreadable member retains its placement and an unavailable label. */
export async function projectOutputCatalog(
  engine: EngineClient,
  project: ProjectView,
  listed: readonly OutputView[],
  projectForReader: (outputs: readonly OutputView[]) => Promise<readonly OutputView[]> = async outputs => outputs,
): Promise<{ items: OutputView[]; titles: Map<string, string> }> {
  const candidates = [...listed];
  const listedIds = new Set(listed.map(item => item.id));
  const placedIds = new Set(project.placements.filter(item => item.kind === "output").map(item => item.ref));
  const missing = [...placedIds].filter(id => !listedIds.has(id));
  // Read by their ids, a hundred at a time (§193 P2), in every kept state; one not found is named, never left out.
  for (let at = 0; at < missing.length; at += 100) {
    const chunk = missing.slice(at, at + 100);
    const found = await engine.outputs({ ids: chunk.join(","), kept: true, limit: 100 }).then((page) => page.outputs, () => []);
    candidates.push(...found);
  }
  const titles = new Map((await projectForReader(candidates)).map(item => [item.id, item.title]));
  const items = listed.filter(item => titles.has(item.id));
  for (const id of placedIds) if (!titles.has(id)) titles.set(id, "(cannot be read now)");
  return { items, titles };
}

export function projectExtension(engine: EngineClient, files: WorkspaceFiles, keeper?: OutputKeeper) {
  const notesIn = (project: ProjectView) => new Set(files.list(projectFolder(project.id)).map((item) => item.path));
  const folder = defineTool({
    name: "project_folder",
    description:
      "List the user's folders in this conversation's project, or the members of one folder a page at a time, when the " +
      "project context cuts a folder short. A folder arranges what the project holds; it never changes an object, so read " +
      "each member with its own reader (resource_read, study_inspect, output_read, read) and cite it by its id.",
    parameters: Type.Object({
      folder: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "A folder's path as the context names it, such as Round 1 or Round 1/References; omit to list the folders" })),
      cursor: Type.Optional(Type.String({ maxLength: 600, description: "The next value the previous page returned" })),
    }),
    execute: async (args, api, context) => {
      const user = await userConversation(api, api.conversationId, context);
      const projectId = (await api.snapshot(BindingDoc, user, context))?.project;
      if (!projectId) throw new RequestError("This conversation is not in a project, so it has no folders");
      const [project, listed] = await Promise.all([engine.project(projectId), engine.outputs({ project: projectId, limit: MEMBERS_READ })]);
      const { titles } = await projectOutputCatalog(engine, project, listed.outputs, keeper && (outputs => keeper.visibleOutputs(api, api.conversationId, outputs, context)));
      const members = folderMembers(project, titles, conversationTitles((await api.snapshot(ConversationsDoc, context))?.items, projectId), notesIn(project));
      if (args.folder === undefined) {
        const folders = project.folders.map((path) => ({ folder: path, members: members.filter((member) => member.folder === path).length }));
        const details: Record<string, string> = { project: projectId };
        return { output: [{ type: "text" as const, text: JSON.stringify({ project: project.name, folders, root: "Members not in a folder are at the project root; the project context lists them." }) }], details };
      }
      const path = args.folder.split("/").map((part) => part.trim()).join("/");
      if (!project.folders.includes(path)) throw new RequestError(`No folder ${path} in this project; its folders are: ${project.folders.join(", ") || "none"}`);
      const place = (member: FolderMember) => `${member.kind}:${member.ref}`;
      const all = members.filter((member) => member.folder === path).sort((a, b) => place(a).localeCompare(place(b)));
      // Pages as the user's tree pages (§193 P5): the same size, with the total, so a long folder is never read short. The
      // cursor is the place a page reached, so a member leaving the folder between two reads shifts nothing.
      const found = args.cursor ? all.findIndex((member) => place(member).localeCompare(args.cursor!) > 0) : 0;
      const offset = found < 0 ? all.length : found;
      const page = all.slice(offset, offset + TREE_PAGE);
      const inside = page.map((member) => ({ kind: MEMBER_LABEL[member.kind], id: member.ref, title: member.title, ...(MEMBER_READ[member.kind] ? { read_with: MEMBER_READ[member.kind] } : {}) }));
      const next = offset + page.length < all.length ? place(page.at(-1)!) : null;
      const subfolders = project.folders.filter((other) => other.startsWith(`${path}/`));
      const details: Record<string, string> = { project: projectId, folder: path };
      return { output: [{ type: "text" as const, text: JSON.stringify({ folder: path, total: all.length, members: inside, ...(next ? { next, more: `${all.length - offset - inside.length} more: call project_folder again with cursor ${next}` } : {}), subfolders }) }], details };
    },
  });
  return defineExtension({
    name: "project",
    tools: [folder],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          // Outside a project, a workspace conversation browses the workspace; a study reads only what it was granted.
          if (!binding?.project) {
            if ((binding?.kind ?? "workspace") !== "workspace") return undefined;
            try {
              const [sources, listed] = await Promise.all([engine.resourceCatalog(LISTED, AbortSignal.timeout(TIMEOUT_MS)), engine.outputs({ limit: LISTED }, AbortSignal.timeout(TIMEOUT_MS))]);
              const current = keeper ? await keeper.visibleOutputs(api, api.conversationId, listed.outputs, context) : listed.outputs;
              const note = workspaceNote(sources, { items: current, total: Math.max(0, listed.total - (listed.outputs.length - current.length)) });
              return note ? { messages: [...request.messages, { role: "system", content: note, timestamp: Date.now() }] } : undefined;
            } catch (error) {
              log.warn("workspace catalog skipped", errorFields(error));
              return undefined;
            }
          }
          // This conversation's own latest outputs are in the catalog it reads.
          await keeper?.flush(await userConversation(api, api.conversationId, context)).catch((error: unknown) => log.warn("outputs not sent", errorFields(error)));
          let project: ProjectView;
          let outputs: { items: OutputView[]; total: number };
          let outputTitles: Map<string, string>;
          let library = 0;
          try {
            const [found, listed, sources] = await Promise.all([engine.project(binding.project, AbortSignal.timeout(TIMEOUT_MS)), engine.outputs({ project: binding.project, limit: MEMBERS_READ }, AbortSignal.timeout(TIMEOUT_MS)), engine.resourceCatalog(1, AbortSignal.timeout(TIMEOUT_MS)).catch(() => ({ items: [], total: 0 }))]);
            project = found;
            const catalog = await projectOutputCatalog(engine, project, listed.outputs, keeper && (items => keeper.visibleOutputs(api, api.conversationId, items, context)));
            outputs = { items: catalog.items, total: Math.max(0, listed.total - (listed.outputs.length - catalog.items.length)) };
            outputTitles = catalog.titles;
            library = sources.total;
          } catch (error) {
            log.warn("project context skipped", errorFields(error));
            return undefined;
          }
          // A file an agent created is its output, listed above; the user's own notes are listed as theirs.
          const history = (await api.snapshot(FileHistoryDoc, context))?.files ?? {};
          const notes = files
            .list(projectFolder(project.id))
            .filter((item) => history[item.path]?.[0]?.by !== "agent")
            .sort((a, b) => b.modified - a.modified)
            .map((item) => item.path);
          const folders = project.folders.length ? foldersText(project.folders, folderMembers(project, outputTitles, conversationTitles((await api.snapshot(ConversationsDoc, context))?.items, project.id), notesIn(project))) : "";
          return { messages: [...request.messages, { role: "system", content: projectNote(project, outputs, notes, library, folders), timestamp: Date.now() }] };
        },
      }),
    ],
  });
}
