// Health of find's tool routing over a workspace's own receipts (platform design §181, from the reference harness's router metrics):
// each find that searched tools writes its decision in its result's `routing` detail (§101); this reads those results
// from the workspace's agent store, read only, and counts how the routing went. Nothing is stored or sent; the flags
// use starting thresholds, to be set again once a workspace has enough finds.
//
//   node scripts/routing-health.ts --root <workspace> [--days 7] [--out <json>]

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

type Message = { role?: string; toolName?: string; toolCallId?: string; timestamp?: number; details?: unknown; content?: unknown };
type Receipt = { basis?: string; fallback?: string; loaded?: string[]; held?: string[]; user_step?: string; healthy?: boolean; candidate_count?: number };
type Entry = { kind?: string; model?: Message[] };

/** Starting thresholds, as the reference harness set its own: to be set again from a workspace's real finds. */
export const THRESHOLDS = { unhealthy: 0.05, fallback: 0.05, empty: 0.2, unused: 0.5 };

const rate = (part: number, whole: number) => (whole ? Number((part / whole).toFixed(3)) : null);

/** Count one conversation's tool finds at a time, in order: what each offered, and whether the agent then called what it
 * was offered before the next user message. */
export function routingHealth(conversations: Iterable<readonly Entry[]>, since = 0) {
  const basis: Record<string, number> = {};
  const fallback: Record<string, number> = {};
  let finds = 0, receipts = 0, unhealthy = 0, empty = 0, offered = 0, used = 0, usedFirst = 0, userSteps = 0, candidates = 0;
  for (const entries of conversations) {
    const open: { names: string[]; first?: string; used: boolean }[] = [];
    const settle = () => { for (const find of open.splice(0)) if (find.used) used++; };
    for (const entry of entries) {
      if (entry.kind === "raqs.user") settle();
      for (const message of entry.model ?? []) {
        if (message.role === "assistant" && Array.isArray(message.content)) {
          for (const part of message.content as { type?: string; name?: string }[]) {
            if (part.type !== "toolCall" || !part.name) continue;
            for (const find of open) {
              if (!find.used && find.names.includes(part.name)) { find.used = true; if (part.name === find.first) usedFirst++; }
            }
          }
        }
        if (message.role !== "toolResult" || message.toolName !== "find" || (message.timestamp ?? 0) < since) continue;
        finds++;
        const routing = (message.details as { routing?: Receipt } | undefined)?.routing;
        if (!routing) continue;
        receipts++;
        basis[routing.basis ?? "unknown"] = (basis[routing.basis ?? "unknown"] ?? 0) + 1;
        if (routing.fallback) fallback[routing.fallback] = (fallback[routing.fallback] ?? 0) + 1;
        if (routing.healthy === false) unhealthy++;
        if (routing.user_step) userSteps++;
        candidates += routing.candidate_count ?? 0;
        const names = [...(routing.loaded ?? []), ...(routing.held ?? [])];
        if (!names.length) { if (!routing.user_step) empty++; continue; }
        offered++;
        open.push({ names, first: names[0], used: false });
      }
    }
    settle();
  }
  const scored = receipts - (basis.exact ?? 0);
  const fell = Object.values(fallback).reduce((sum, count) => sum + count, 0);
  const rates = { unhealthy: rate(unhealthy, receipts), fallback: rate(fell, scored), empty: rate(empty, receipts), used: rate(used, offered), used_first: rate(usedFirst, offered) };
  const flags = [
    ...(rates.unhealthy !== null && rates.unhealthy > THRESHOLDS.unhealthy ? [`capability search incomplete in ${unhealthy} of ${receipts} finds`] : []),
    ...(rates.fallback !== null && rates.fallback > THRESHOLDS.fallback ? [`ranking fell back to BM25 in ${fell} of ${scored} scored finds`] : []),
    ...(rates.empty !== null && rates.empty > THRESHOLDS.empty ? [`nothing offered in ${empty} of ${receipts} finds`] : []),
    ...(rates.used !== null && 1 - rates.used > THRESHOLDS.unused ? [`an offered tool was called in only ${used} of ${offered} finds`] : []),
  ];
  return {
    finds, receipts, without_receipt: finds - receipts, basis, fallback, unhealthy, empty, user_steps: userSteps, offered, used, used_first: usedFirst,
    mean_candidates: receipts ? Math.round(candidates / receipts) : null, rates, flags, thresholds: THRESHOLDS,
  };
}

/** A workspace's conversations, each in record order, read from its agent store without writing. */
export function readConversations(root: string): Entry[][] {
  const db = new DatabaseSync(join(root, "agent.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT conversation_id AS conversation, record FROM entries ORDER BY conversation_id, id").all() as { conversation: number; record: string }[];
    const grouped = new Map<number, Entry[]>();
    for (const row of rows) {
      const entries = grouped.get(row.conversation) ?? [];
      entries.push(JSON.parse(row.record) as Entry);
      grouped.set(row.conversation, entries);
    }
    return [...grouped.values()];
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { root: { type: "string" }, days: { type: "string" }, out: { type: "string" } } });
  if (!values.root) throw new Error("Pass --root <workspace>");
  const since = values.days ? Date.now() - Number(values.days) * 86_400_000 : 0;
  const health = { root: resolve(values.root), days: values.days ? Number(values.days) : null, ...routingHealth(readConversations(resolve(values.root)), since) };
  if (values.out) writeFileSync(values.out, JSON.stringify(health, null, 1));
  console.log(JSON.stringify(health, null, 1));
}
