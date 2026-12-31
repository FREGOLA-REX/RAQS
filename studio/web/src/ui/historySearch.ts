// The history panel's search of what was said (platform design §141, host §171): the read's address, a result's link to
// the user's words in its conversation, and the matched words marked for reading. Ranking and scope are the host's.
import type { PageTarget } from "../../../src/shared/pages.ts";
import { ui } from "../i18n/ui.ts";

export type SearchedTurn = { conversation: string; title: string; project: string | null; archived: boolean; entry: string; answer_entry: string | null; said: string; matched: { in: "said" | "answer"; text: string }; at: number };
export type TurnSearchResult = { turns: SearchedTurn[]; mode: string; degraded: boolean; weak?: boolean };

/** Typed words worth a search: two characters at least, so a single letter does not query every conversation. */
export const searchable = (query: string) => query.trim().length >= 2;

/** The read for the panel's current scope: its tab (active or archived) and, when one is chosen, its project or "none"
 * for the conversations in no project. */
export function turnSearchPath(query: string, scope: { archived: boolean; project?: string }): string {
  const params = new URLSearchParams({ q: query.trim().slice(0, 500), archived: scope.archived ? "1" : "0" });
  if (scope.project) params.set("project", scope.project);
  return `/api/conversations/search?${params}`;
}

/** A result opens at the user's words that asked, wherever in the conversation they are. */
export const turnTarget = (turn: SearchedTurn): PageTarget => ({ page: "conversation", params: { id: turn.conversation, at: turn.entry } });

/** A matched excerpt as reading text: Markdown's emphasis and code marks and heading hashes go, the words stay. */
export const plain = (text: string) => text.replace(/\*\*|__|`/g, "").replace(/(^|\n)#{1,6}\s+/g, "$1").replace(/\s+/g, " ").trim();

/** The text cut into plain and marked parts at each typed word, without changing a character of it. */
export function marked(text: string, query: string): { text: string; mark: boolean }[] {
  const words = [...new Set(query.trim().toLocaleLowerCase().split(/\s+/).filter((word) => word.length >= 2))];
  if (!words.length) return [{ text, mark: false }];
  const lower = text.toLocaleLowerCase();
  const parts: { text: string; mark: boolean }[] = [];
  let at = 0;
  while (at < text.length) {
    let next = -1, length = 0;
    for (const word of words) {
      const found = lower.indexOf(word, at);
      if (found !== -1 && (next === -1 || found < next || (found === next && word.length > length))) { next = found; length = word.length; }
    }
    if (next === -1) { parts.push({ text: text.slice(at), mark: false }); break; }
    if (next > at) parts.push({ text: text.slice(at, next), mark: false });
    parts.push({ text: text.slice(next, next + length), mark: true });
    at = next + length;
  }
  return parts;
}

/** What to say about the search itself: only that its matches are loose. A result still waiting for background
 * embedding (degraded) is ranked as usual, so it says nothing. */
export function searchNote(result: Pick<TurnSearchResult, "weak">): string | undefined {
  return result.weak ? ui.history.looseMatches : undefined;
}

/** When the user said it; an entry recorded without a time (0) shows no date rather than 1970. */
export const saidAt = (at: number) => (at > 0 ? at : undefined);
