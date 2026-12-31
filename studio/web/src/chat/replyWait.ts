// A browser observation of missing updates, never the duration of a model call or a research computation.
import type { ConversationViewState, Timeline } from "./model.ts";

export function replyActivity(timeline: Timeline): string | undefined {
  if (!timeline.busy) return undefined;
  return JSON.stringify([
    timeline.runInputs ?? [], timeline.entries.at(-1)?.id,
    timeline.streaming, timeline.running, timeline.retry,
  ]);
}

export function observeReplyWait(previous: ConversationViewState["replyWait"], key: string | undefined, now: number): ConversationViewState["replyWait"] {
  if (key === undefined) return undefined;
  return previous?.key === key ? previous : { key, since: now };
}

/** Only whole minutes, after two minutes; no extrapolated execution state or estimated time remaining. */
export function quietMinutes(wait: ConversationViewState["replyWait"], key: string | undefined, now: number): number | undefined {
  if (!wait || key === undefined || wait.key !== key) return undefined;
  const minutes = Math.floor((now - wait.since) / 60_000);
  return minutes >= 2 ? minutes : undefined;
}
