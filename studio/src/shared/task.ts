// User-visible Task states and exact delivery identities.
export type RootDelivery =
  | { kind: "answer"; entry: number; sha256: string }
  | { kind: "output"; output: string; publication: string; sha256: string };

export function parseOutputPublicationRef(ref: string): { output: string; publication: string } | undefined {
  const match = /^(output-[0-9a-f]{16})@(pub-[0-9a-f]{24})$/.exec(ref);
  return match ? { output: match[1]!, publication: match[2]! } : undefined;
}

export type TaskStatus = "planned" | "working" | "needs_you" | "blocked" | "awaiting_acceptance" | "completed" | "completed_with_limits" | "paused" | "cancelled";

/** Work names from the main conversation down to the conversation that owns the Task. */
export type TaskReference = { task: string; step: string; path: string[] };

/** The words for each unit status, in English; the web passes its viewer's language (§239). */
export const UNIT_STATUS_WORDS = {
  running: "Working",
  waiting_input: "Needs your answer",
  paused: "Paused",
  delivered: "Delivered",
  partial: "Partial",
  pending: "Planned",
  blocked: "Blocked",
  stale: "To redo",
  stopped: "Stopped",
  discarded: "Taken back",
  timed_out: "Timed out",
  failed: "Failed",
};
export type UnitStatusWords = Readonly<Record<keyof typeof UNIT_STATUS_WORDS, string>>;

/** Human-readable unit or sub-step status label — never expose raw snake_case identifiers in UI. */
export function humanUnitStatus(status: string, words: UnitStatusWords = UNIT_STATUS_WORDS): string {
  const key = status === "done" ? "delivered" : status;
  return Object.hasOwn(words, key) ? words[key as keyof UnitStatusWords] : status.replace(/_/g, " ");
}
