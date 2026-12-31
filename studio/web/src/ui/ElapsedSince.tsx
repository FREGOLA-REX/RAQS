// Leaf elapsed-time components isolating 1s timer ticks from large TaskPage / TaskCard trees (DTS-R-UX-10).
import { type ReactNode, useEffect, useState } from "react";

export function LiveClock({ live, children }: { live: boolean; children(now: number): ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    tick();
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [live]);
  return <>{children(now)}</>;
}

export function ElapsedSince({
  since,
  live,
  format,
}: {
  since?: number;
  live: boolean;
  format: (elapsedMs: number) => string;
}) {
  if (since === undefined) return null;
  return <LiveClock live={live}>{(now) => format(Math.max(0, now - since))}</LiveClock>;
}
