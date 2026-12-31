// Whether a conversation's agent is at work, read from its event snapshot (platform design §35). A run under way is
// work, and so are inputs queued for the run that takes them up next. When the last run ended because the model did
// not answer, the conversation is not at work: inputs queued behind that run wait for whatever starts the next one
// (stalled), and work that agent was to start was never started.

type Snapshot = { run?: unknown; inbox: readonly unknown[]; entries: readonly { kind: string; model?: unknown }[] };

/** Why the last run ended without an answer from the model, when it did and no run is under way now. */
export function modelFailure(snapshot: Snapshot): string | undefined {
  if (snapshot.run) return undefined;
  const last = snapshot.entries.findLast((entry) => entry.kind === "pi.assistant");
  const message = (last?.model as { stopReason?: string; errorMessage?: string }[] | undefined)?.[0];
  return message?.stopReason === "error" ? message.errorMessage || "The model did not answer" : undefined;
}

/** Why the last run ended without an answer from the model, when it did and left inputs queued. */
export const stalledBy = (snapshot: Snapshot): string | undefined => (snapshot.inbox.length ? modelFailure(snapshot) : undefined);

/** Whether the conversation's agent is at work now, or about to take up what is queued for it. */
export const working = (snapshot: Snapshot): boolean => Boolean(snapshot.run) || (snapshot.inbox.length > 0 && !stalledBy(snapshot));
