import { type RefObject, useEffect, useState } from "react";

/** One view's presentation lifecycle; it does not start, pause or identify any work. */
export function useVisible(ref: RefObject<HTMLElement | null>, identity: string) {
  const [reading, setReading] = useState({ identity, visible: false });
  useEffect(() => {
    const element = ref.current;
    if (!element) { setReading({ identity, visible: false }); return; }
    let near = false;
    const update = () => setReading({ identity, visible: near && !document.hidden });
    const observer = new IntersectionObserver(([entry]) => { near = Boolean(entry?.isIntersecting); update(); });
    observer.observe(element);
    document.addEventListener("visibilitychange", update);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", update); };
  }, [ref, identity]);
  return reading.identity === identity && typeof document !== "undefined" && !document.hidden && reading.visible;
}
