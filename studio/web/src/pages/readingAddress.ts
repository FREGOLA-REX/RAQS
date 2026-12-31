// What a project page's address says it reads (platform design §131). Plain rules, kept apart from the reading canvas so
// the shell and the sidebar can read an address without loading the canvas and its styles.
import { parseUrl, type PageName, type PageTarget } from "../../../src/shared/pages.ts";

/** A conversation not made yet (§194.7): it opens blank in the canvas and is made when its first message is sent, in
 * the project and in the folder the address names. */
export const NEW_CONVERSATION = "/c/new";

/** Pages a project reads in its canvas; any other link keeps its own address. */
export const READABLE = new Set<PageName>(["study", "artifact", "resource", "note", "conversation"]);

/** The member a project page's `read` names, when it is one the canvas reads. */
export function readTarget(read: string | undefined): PageTarget | undefined {
  if (!read?.startsWith("/")) return undefined;
  const [path = "", search = ""] = read.split("?", 2);
  const target = parseUrl(path, search);
  return READABLE.has(target.page) ? target : undefined;
}

/** One tab per object: a report's run or a source's section is where its tab is, not another tab. */
export const objectOf = (target: PageTarget) => `${target.page}:${target.params.id ?? target.params.path}`;
