// What can be done to a project's contents, from its page's Contents or from the sidebar (platform design §194): each
// change says what it did and records its reverse, so the toast's Undo and ⌘Z take it back. Folders only arrange;
// taking something out of the project leaves it where it lives, and only the project's own things are deleted.
import { type ConversationSummary, request } from "../api.ts";
import { announce } from "../ui/changes.ts";
import { setViewState } from "../ui/viewState.ts";
import type { MemberKind } from "../../../src/shared/project-tree.ts";
import { projects } from "../i18n/projects.ts";

const copy = projects.ops;

type Placement = { kind: MemberKind; ref: string; folder: string };
/** A project's folders and where its members sit (§131), as its read returns them. */
export type Arrangement = { folders: string[]; placements: Placement[] };
export type Placed = { kind: MemberKind; ref: string; title: string };

/** A folder as a sentence names it: its last part, or the project root. */
export const where = (folder: string | null) => (folder ? copy.folder(folder.split("/").at(-1)!) : copy.root);
const inside = (folder: string, path: string) => folder === path || folder.startsWith(`${path}/`);

/** What an undo puts back: the placements `before` had that are gone now (one moved since stays where it was moved),
 * and the folders they need, parents first. `within` limits both to one folder's subtree. */
export function missing(before: Arrangement, now: Arrangement, within?: string) {
  const placed = new Set(now.placements.map((item) => `${item.kind}:${item.ref}`));
  const folders = before.folders.filter((path) => !now.folders.includes(path) && (within === undefined || inside(path, within))).sort((a, b) => a.split("/").length - b.split("/").length);
  const placements = before.placements.filter((item) => !placed.has(`${item.kind}:${item.ref}`) && (within === undefined || inside(item.folder, within)));
  return { folders, placements };
}

/** A note's path in the project's notes that no other note has. */
export function freeNotePath(projectFolder: string, name: string, taken: readonly string[]) {
  const base = name.replace(/[\\/:*?"<>|#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Note";
  let path = `${projectFolder}/notes/${base}.md`;
  for (let n = 2; taken.includes(path); n++) path = `${projectFolder}/notes/${base} (${n}).md`;
  return path;
}

const arrangement = (project: string) => request<Arrangement>("GET", `/api/projects/${project}`).then(({ folders, placements }) => ({ folders, placements }));
const folders = (project: string, body: Record<string, unknown>) => request<Arrangement>("POST", `/api/projects/${project}/folders`, body);
const place = (project: string, kind: MemberKind, ref: string, folder: string | null) => request<Arrangement>("POST", `/api/projects/${project}/placements`, { kind, ref, folder });

/** Put back what `before` held that is gone now. A member that has left the project since is skipped: its place
 * returns only with it (an Artifact's after its conversation's output sync, §194.8 P9). */
async function putBack(project: string, before: Arrangement, within?: string) {
  const { folders: gone, placements } = missing(before, await arrangement(project), within);
  for (const path of gone) await folders(project, { action: "create", path });
  await Promise.all(placements.map((item) => place(project, item.kind, item.ref, item.folder).catch(() => undefined)));
}

export async function moveTo(project: string, member: Placed, from: string | null, to: string | null) {
  const changed = await place(project, member.kind, member.ref, to);
  announce(copy.moved(member.title, where(to)),() => place(project, member.kind, member.ref, from));
  return changed;
}

export async function createFolder(project: string, path: string) {
  const changed = await folders(project, { action: "create", path });
  announce(copy.createdFolder(where(path)),() => folders(project, { action: "delete", path }));
  return changed;
}

export async function renameFolder(project: string, path: string, to: string) {
  const changed = await folders(project, { action: "rename", path, to });
  announce(copy.renamedFolder(where(path), where(to)),() => folders(project, { action: "rename", path: to, to: path }));
  return changed;
}

/** Deleting a folder returns what it held, its subfolders' too, to the project root; Undo rebuilds it as it was. */
export async function deleteFolder(project: string, path: string, before: Arrangement) {
  const changed = await folders(project, { action: "delete", path });
  announce(copy.deletedFolder(where(path)),() => putBack(project, before, path));
  return changed;
}

/** A conversation into another project or out of its own. Its reports go with it and its Artifacts follow (§194.3);
 * Undo moves it back and returns them to their folders. */
export async function moveConversation(conversation: ConversationSummary, to: { id: string; name: string } | null, fromName: string | undefined) {
  const from = conversation.project ?? null;
  const before = from ? await arrangement(from) : undefined;
  await request("PATCH", `/api/conversations/${conversation.id}`, { project: to?.id ?? null });
  announce(to ? copy.movedConversation(conversation.title, to.name) : copy.removedConversation(conversation.title, fromName),async () => {
    await request("PATCH", `/api/conversations/${conversation.id}`, { project: from });
    if (from && before) await putBack(from, before);
  });
}

export async function renameConversation(conversation: ConversationSummary, title: string) {
  await request("PATCH", `/api/conversations/${conversation.id}`, { title });
  announce(copy.renamed(conversation.title, title),() => request("PATCH", `/api/conversations/${conversation.id}`, { title: conversation.title }));
}

/** A note of the user's own in the project, in a folder or at its root, opened to write in; Undo deletes it again. */
export async function createNote(project: { id: string; folder: string; notes: readonly { path: string }[] }, name: string, folder: string | null) {
  const path = freeNotePath(project.folder, name, project.notes.map((note) => note.path));
  const text = `# ${name.trim()}\n\n`;
  await request("POST", "/api/files/save", { path, text });
  // A deleted note's place stays for its Undo, so a new note at that path says where it goes, the root included.
  await place(project.id, "file", path, folder);
  setViewState(`note:${path}`, { older: false, draft: { text, base: text } });
  announce(copy.createdNote(name.trim()),() => request("POST", "/api/files/restore", { path, sha: null }));
  return path;
}

/** Deleting one of the user's notes; every version is kept by content, so Undo restores the last one. */
export async function deleteNote(path: string, title: string) {
  const read = await request<{ versions: { sha: string | null }[] }>("GET", `/api/files/content?path=${encodeURIComponent(path)}`);
  const last = read.versions.find((version) => version.sha)?.sha;
  await request("POST", "/api/files/restore", { path, sha: null });
  announce(copy.deleted(title),last ? () => request("POST", "/api/files/restore", { path, sha: last }) : undefined);
}

export async function archiveConversation(conversation: ConversationSummary, archived = true) {
  await request("PATCH", `/api/conversations/${conversation.id}`, { archived });
  announce(archived ? copy.archived(conversation.title) : copy.restored(conversation.title),() => request("PATCH", `/api/conversations/${conversation.id}`, { archived: !archived }));
}
