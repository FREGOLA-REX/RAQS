import { useEffect, useState } from "react";
import type { ConversationViewState, Timeline } from "./model.ts";
import { observeReplyWait, quietMinutes, replyActivity } from "./replyWait.ts";

export function useReplyClock(timeline: Timeline, view: ConversationViewState, ready: boolean, active: boolean) {
  const key = replyActivity(timeline);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ready || !active) return;
    const observed = Date.now();
    view.replyWait = observeReplyWait(view.replyWait, key, observed);
    setNow(observed);
    if (key === undefined) return;
    // One presentation clock, paused while hidden, with a finer cadence only for an existing retry countdown.
    const tick = () => { if (document.visibilityState === "visible") setNow(Date.now()); };
    const timer = setInterval(tick, timeline.retry ? 1000 : 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [view, key, ready, active, Boolean(timeline.retry)]);
  return { now, minutes: ready && active ? quietMinutes(view.replyWait, key, now) : undefined };
}
