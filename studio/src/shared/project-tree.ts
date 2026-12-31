// A project's tree (platform design §193 P1): every member by its folder, counted without reading titles, and one
// folder's members a page at a time, in an order that stays put. Nothing is stored: members come from their owners and
// folders from the project's placements. Shared by the gateway, the page and the agent's catalog.

export type MemberKind = "conversation" | "resource" | "study" | "output" | "file" | "strategy";

/** The page each kind opens on, so a tree item, the reading canvas and a source's reveal name one object alike. */
export const MEMBER_PAGE: Record<MemberKind, "conversation" | "resource" | "study" | "artifact" | "note" | "strategy"> = {
  conversation: "conversation", resource: "resource", study: "study", output: "artifact", file: "note", strategy: "strategy",
};

/** An object's identity across the product: its page and its id (a file's path), as the reading canvas's `objectOf`. */
export const objectKey = (kind: MemberKind, ref: string) => `${MEMBER_PAGE[kind]}:${ref}`;

/** A note's name from its path inside the project's folder. */
export function noteName(path: string, folder?: string): string {
  const inside = folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
  const words = (inside.split("/").at(-1) ?? inside).replace(/\.(md|markdown|txt)$/i, "").replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : inside;
}

/** What the tree is built from: a member's title may be left out (an output's, read only for the page shown), and
 * `updated` is in milliseconds. */
export type TreeMember = { kind: MemberKind; ref: string; title?: string; updated: number; facts?: Record<string, unknown> };
export type TreeItem = TreeMember & { folder: string | null; objectKey: string };
export type Counts = Partial<Record<MemberKind, number>>;
export type TreeRead = {
  /** Every folder with its own members counted by kind (subfolders' members are theirs). */
  folders: { path: string; counts: Counts }[];
  /** The members at the project root, counted by kind. */
  root: Counts;
  /** The folder read, or, with a query, every match wherever it sits. */
  items: TreeItem[];
  total: number;
  next: string | null;
};

export const TREE_PAGE = 50;

/** A project's members from their owners, as the tree and the agent's catalog both read them: its conversations, the
 * Library materials, studies and strategies it links, its outputs (title only where known) and the files in its folder.
 * The engine's times are in seconds and the studio's in milliseconds; the tree sorts on one unit. */
export function treeMembers(inputs: {
  folder: string;
  conversations: readonly { id: string; title: string; updated: number; archived?: boolean }[];
  sources: readonly { id: string; title: string }[];
  studies: readonly { study_id: string; title?: string | null; objective: string; created: number; state: string; experiments: number }[];
  outputs: readonly { id: string; updated: number; state: string; title?: string }[];
  files: readonly { path: string; modified: number; by?: string }[];
  strategies: readonly { strategy: string; name: string; state: string }[];
}): TreeMember[] {
  return [
    ...inputs.conversations.map((item): TreeMember => ({ kind: "conversation", ref: item.id, title: item.title || "Untitled conversation", updated: item.updated, facts: { archived: Boolean(item.archived) } })),
    ...inputs.sources.map((item): TreeMember => ({ kind: "resource", ref: item.id, title: item.title, updated: 0 })),
    ...inputs.studies.map((item): TreeMember => ({ kind: "study", ref: item.study_id, title: item.title || item.objective, updated: item.created * 1000, facts: { state: item.state, experiments: item.experiments } })),
    ...inputs.outputs.map((item): TreeMember => ({ kind: "output", ref: item.id, ...(item.title !== undefined ? { title: item.title } : {}), updated: item.updated * 1000, facts: { state: item.state } })),
    ...inputs.files.map((item): TreeMember => ({ kind: "file", ref: item.path, title: noteName(item.path, inputs.folder), updated: item.modified, ...(item.by ? { facts: { by: item.by } } : {}) })),
    ...inputs.strategies.map((item): TreeMember => ({ kind: "strategy", ref: item.strategy, title: item.name, updated: 0, facts: { state: item.state } })),
  ];
}

type Place = Pick<TreeMember, "updated" | "kind" | "ref">;
const order = (a: Place, b: Place) => b.updated - a.updated || a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref);
const placeOf = (cursor: string | null | undefined): Place | undefined => {
  try {
    const [updated, kind, ref] = JSON.parse(cursor ?? "null") as [number, MemberKind, string];
    return { updated, kind, ref };
  } catch {
    return undefined;
  }
};

/** The tree, or one folder of it (`folder` null is the project root), newest first, then by kind and id. A cursor is the
 * place a page reached, not a count, so a member that changes between two reads moves alone: nothing repeats and nothing
 * else is skipped. A query matches titles across the project and pages the same way. */
export function projectTree(
  members: readonly TreeMember[],
  placements: readonly { kind: string; ref: string; folder: string }[],
  folders: readonly string[],
  { folder = null, query, cursor, limit = TREE_PAGE }: { folder?: string | null; query?: string; cursor?: string | null; limit?: number } = {},
): TreeRead {
  const placed = new Map(placements.map((item) => [`${item.kind}\u0000${item.ref}`, item.folder]));
  const located: TreeItem[] = members.map((member) => ({ ...member, folder: placed.get(`${member.kind}\u0000${member.ref}`) ?? null, objectKey: objectKey(member.kind, member.ref) }));
  const count = (inside: readonly TreeItem[]) => inside.reduce<Counts>((counts, item) => ({ ...counts, [item.kind]: (counts[item.kind] ?? 0) + 1 }), {});
  const words = query?.trim().toLocaleLowerCase();
  const chosen = words ? located.filter((item) => item.title?.toLocaleLowerCase().includes(words)) : located.filter((item) => item.folder === folder);
  chosen.sort(order);
  const place = placeOf(cursor);
  const found = place ? chosen.findIndex((item) => order(item, place) > 0) : 0;
  const offset = found < 0 ? chosen.length : found;
  const size = Math.max(1, Math.min(limit, 200));
  const items = chosen.slice(offset, offset + size);
  const last = items.at(-1);
  return {
    folders: folders.map((path) => ({ path, counts: count(located.filter((item) => item.folder === path)) })),
    root: count(located.filter((item) => item.folder === null)),
    items,
    total: chosen.length,
    next: last && offset + items.length < chosen.length ? JSON.stringify([last.updated, last.kind, last.ref]) : null,
  };
}
