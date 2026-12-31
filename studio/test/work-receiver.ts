// Acceptance waits for the existing receiver's native receipt, never a timer or child status alone.
import type { UnitRecord } from "../src/agent/work.ts";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";

type Entry = { kind: string; data?: unknown };
const ENDED = new Set(["done", "blocked", "failed", "stopped", "timed_out", "cancelled", "discarded"]);

export function workReturned(units: Readonly<Record<string, UnitRecord>>, entries: readonly Entry[]): boolean {
  return Object.entries(units).every(([name, unit]) => {
    if (!ENDED.has(unit.status)) return false;
    if (unit.silent || unit.member || unit.takenBack || unit.status === "discarded") return true;
    const publication = unit.resultRef?.entry ?? unit.publications?.at(-1);
    return publication !== undefined && entries.some(entry => {
      const data = entry.data as { unit?: string; resultRef?: { entry?: number } } | null | undefined;
      return entry.kind === "raqs.work-report" && data?.unit === name && data.resultRef?.entry === publication;
    });
  });
}

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

/** Context compaction changes the active frame; it cannot undo a physically placed parent receipt. */
export async function workReturnedTo(units: Readonly<Record<string, UnitRecord>>, conversation: Pick<Conversation, "entries">, context: Context): Promise<boolean> {
  if (Object.values(units).some(unit => !ENDED.has(unit.status))) return false;
  const receipts: Entry[] = [];
  if (workReturned(units, receipts)) return true;
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conversation.entries({ order: "descending" }, 500, cursor, context);
    receipts.push(...page.items.filter(entry => entry.kind === "raqs.work-report").map(entry => ({ kind: entry.kind, data: entry.data })));
    if (workReturned(units, receipts)) return true;
    cursor = page.next;
  } while (cursor);
  return false;
}
