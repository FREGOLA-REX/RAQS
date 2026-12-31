// A project's contents in the sidebar, the same as its page's Contents (maintainer 2026-10-30), over the tree read (§193.9 P1):
// folders with their counts, each folder's rows a page at a time. Pure, so its rules are tested without a page: what a
// folder holds in all, which folders lead to a member, where a row opens, and an order that does not jump on refresh.
import { MEMBER_PAGE, type Counts, type TreeItem, type TreeRead } from "../../../src/shared/project-tree.ts";
import { type PageTarget, urlOf } from "../../../src/shared/pages.ts";

export type { Counts, TreeItem, TreeRead };

/** Rows a folder shows before "Show more", as the tree read pages them. */
export const PAGE = 50;
/** How far a folder pages forward to reveal the item read, as LangAlpha's sidebar does (20 pages). */
export const REVEAL_PAGES = 20;

export const countOf = (counts: Counts | undefined) => Object.values(counts ?? {}).reduce((sum, value) => sum + (value ?? 0), 0);

/** The folders directly inside `path` ("" is the project root). */
export const childrenOf = (folders: readonly { path: string }[], path: string) =>
  folders.filter((folder) => path ? folder.path.startsWith(`${path}/`) && !folder.path.slice(path.length + 1).includes("/") : !folder.path.includes("/"));

/** Members in a folder and every folder inside it. */
export const totalIn = (folders: readonly { path: string; counts: Counts }[], path: string) =>
  folders.filter((folder) => folder.path === path || folder.path.startsWith(`${path}/`)).reduce((sum, folder) => sum + countOf(folder.counts), 0);

/** The folders that lead to `folder`, outermost first; none at the root. */
export const pathTo = (folder: string | null | undefined) => (folder ? folder.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")) : []);

/**
 * Rows as first seen this session, refreshed: rows still there keep their place and take the fresh data, rows gone are
 * dropped, rows not seen before come first in the server's order. Only the user's own send moves a row (`bump`).
 */
export function mergeFrozen(previous: readonly TreeItem[], fresh: readonly TreeItem[]): TreeItem[] {
  const now = new Map(fresh.map((item) => [item.objectKey, item]));
  const known = new Set(previous.map((item) => item.objectKey));
  return [...fresh.filter((item) => !known.has(item.objectKey)), ...previous.flatMap((item) => (now.has(item.objectKey) ? [now.get(item.objectKey)!] : []))];
}

/** The row `key` moved to the top; the user sent in that conversation. */
export const bump = (rows: readonly TreeItem[], key: string): TreeItem[] => {
  const row = rows.find((item) => item.objectKey === key);
  return row ? [row, ...rows.filter((item) => item !== row)] : [...rows];
};

/** An item's own page, as a link to it names it. */
export function ownTarget(item: Pick<TreeItem, "kind" | "ref">): PageTarget {
  const page = MEMBER_PAGE[item.kind];
  return { page, params: page === "note" ? { path: item.ref } : { id: item.ref } };
}

/** Where a row opens: in the project's reading canvas, beside its Contents, conversations included (maintainer 2026-10-30); a
 * strategy, which the canvas does not read, on its own page. */
export function targetOf(item: Pick<TreeItem, "kind" | "ref">, project: string): PageTarget {
  const own = ownTarget(item);
  return own.page === "strategy" ? own : { page: "project", params: { id: project, read: urlOf(own) } };
}
