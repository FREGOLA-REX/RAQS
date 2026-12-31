// Single source of truth for per-target web verification recovery (RAQS-U06-R1),
// unfinished turn-guard save gating (RAQS-U12), and execution-only failure counting (RAQS-U13).
// Shared across Studio backend (conversations.ts:save) and Studio Web (model.ts, Conversation.tsx, cards.tsx).

export const STILL_STOPPED_TEXT =
  "The assistant's last message describes work it did not do in this turn. Ask again to continue.";

export type WebCallReceipt = {
  id: string;
  name: string;
  arguments?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
  resultUrl?: string | undefined;
};

export type UnrecoveredWebTarget = {
  kind: "read" | "search";
  key: string;
  label: string;
};

/** Canonicalize a URL for per-target web_read matching: lowercase scheme+host, strip fragment, normalize root slash. */
export function normalizeWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    const normalized = parsed.toString();
    if (parsed.pathname === "/" && !parsed.search && normalized.endsWith("/")) {
      return normalized.slice(0, -1);
    }
    return normalized;
  } catch {
    return trimmed.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

/** Canonicalize a web_search target by normalized query + optional sorted sites. */
export function normalizeWebSearchKey(args: Record<string, unknown> | undefined, callId: string): { key: string; label: string } {
  const rawQuery = typeof args?.query === "string" ? args.query.trim().replace(/\s+/g, " ") : "";
  const sites = Array.isArray(args?.sites)
    ? args!.sites
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim().toLowerCase())
        .sort()
    : [];
  if (!rawQuery && sites.length === 0) {
    return { key: `search:__call__:${callId}`, label: "web search" };
  }
  const suffix = sites.length > 0 ? `|sites=${sites.join(",")}` : "";
  return {
    key: `search:${rawQuery.toLowerCase()}${suffix}`,
    label: rawQuery || sites.join(", "),
  };
}

/**
 * Per-target web verification state machine (RAQS-U06-R1):
 * - A `web_read(urlA)` failure is ONLY cleared when a later `web_read` succeeds for the SAME canonical URL `urlA`
 *   (matching either request `arguments.url` or resolved `resultUrl`).
 * - Succeeding on an unrelated `web_read(urlB)` or any `web_search(...)` NEVER clears an unresolved `web_read(urlA)` failure.
 * - Order-independent for distinct targets: `(read A fail, read B ok)` and `(read B ok, read A fail)` both keep A unresolved.
 * - A `web_search` failure MAY be recovered by a later successful `web_search` (rephrased/alternative query recovery),
 *   without affecting any unresolved `web_read` failures.
 */
export function unrecoveredWebFailures(calls: readonly WebCallReceipt[]): UnrecoveredWebTarget[] {
  const unresolved = new Map<string, UnrecoveredWebTarget>();
  for (const call of calls) {
    if (call.name === "web_read") {
      const reqUrl = normalizeWebUrl(call.arguments?.url);
      const resUrl = normalizeWebUrl(call.resultUrl);
      const key = reqUrl ? `read:${reqUrl}` : `read:__call__:${call.id}`;
      const label = reqUrl ?? (typeof call.arguments?.url === "string" && call.arguments.url.trim() ? call.arguments.url.trim() : call.id);
      if (call.isError) {
        unresolved.set(key, { kind: "read", key, label });
      } else {
        if (reqUrl) unresolved.delete(`read:${reqUrl}`);
        if (resUrl) unresolved.delete(`read:${resUrl}`);
      }
      continue;
    }
    if (call.name === "web_search") {
      const target = normalizeWebSearchKey(call.arguments, call.id);
      if (call.isError) {
        unresolved.set(target.key, { kind: "search", key: target.key, label: target.label });
      } else {
        // Legitimate alternative-query search recovery clears failed search attempts, NEVER unread web_read failures.
        for (const [k, v] of [...unresolved.entries()]) {
          if (v.kind === "search") unresolved.delete(k);
        }
      }
    }
  }
  return [...unresolved.values()];
}

export function hasUnrecoveredWebFailure(calls: readonly WebCallReceipt[]): boolean {
  return unrecoveredWebFailures(calls).length > 0;
}

/** Whether a notice text represents the turn-end guard's unexecuted-work notice (`STILL_STOPPED`, RAQS-U12). */
export function isStillStoppedNoticeText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return text.trim() === STILL_STOPPED_TEXT;
}

/**
 * Internal coordination, clarification, discovery, and draft-bookkeeping tools whose platform-refused retries
 * MUST NOT be counted as failed research/execution steps (RAQS-U13).
 */
export const INTERNAL_COORDINATION_TOOLS = new Set<string>([
  "ask_user",
  "tool_search",
  "plan_make",
  "plan_set",
  "plan_deliver",
  "plan_resolve_issue",
  "study_draft",
  "team_draft",
  "improvement_draft",
  "learning_draft",
  "present",
  "ui_open",
]);

export type ProcessToolReceipt = {
  id: string;
  name: string;
  arguments?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
  settled: boolean;
};

/**
 * Count ONLY unrecovered failures from genuine execution/data/read tool calls (RAQS-U13).
 * - Internal coordination / clarification / planning retries (e.g. refused `ask_user` before the final confirmation)
 *   are excluded so an unstarted awaiting-confirmation plan never reports "N failed steps".
 * - For web tools, delegates to per-target `unrecoveredWebFailures` so unrelated successes never mask failures.
 * - For other execution tools, a subsequent success on the same tool name recovers an earlier retry error.
 */
export function countUnrecoveredToolFailures(receipts: readonly ProcessToolReceipt[]): number {
  const settled = receipts.filter((r) => r.settled);
  const webReceipts: WebCallReceipt[] = [];
  const failedOtherTools = new Set<string>();
  for (const r of settled) {
    if (INTERNAL_COORDINATION_TOOLS.has(r.name)) continue;
    if (r.name === "web_read" || r.name === "web_search") {
      webReceipts.push({
        id: r.id,
        name: r.name,
        arguments: r.arguments,
        isError: r.isError,
      });
      continue;
    }
    if (r.isError) failedOtherTools.add(r.name);
    else failedOtherTools.delete(r.name);
  }
  return unrecoveredWebFailures(webReceipts).length + failedOtherTools.size;
}
