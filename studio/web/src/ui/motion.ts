// Presentation only: the domain commits first; motion explains where the resulting elements went.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const timing = () => {
  const style = getComputedStyle(document.documentElement);
  const time = style.getPropertyValue("--dur-panel").trim();
  const duration = Number.parseFloat(time) * (time.endsWith("ms") ? 1 : 1000);
  return { duration: Number.isFinite(duration) ? duration : 200, easing: style.getPropertyValue("--ease").trim() || "ease-out" };
};

/** Retain a closing surface only for its exit transition; it is inert as soon as the user closes it. */
export function usePresence(open: boolean) {
  const [retained, setRetained] = useState(open);
  useEffect(() => {
    if (open) { setRetained(true); return; }
    const timer = setTimeout(() => setRetained(false), reduced() ? 0 : timing().duration);
    return () => clearTimeout(timer);
  }, [open]);
  return { present: open || retained, exiting: !open };
}

/** Fade a newly selected object's details once; streams and incidental renders keep their place. */
export function useArrival<T extends HTMLElement>(identity: unknown) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    if (!ref.current || reduced()) return;
    const animation = ref.current.animate([{ opacity: 0.35 }, { opacity: 1 }], timing());
    return () => animation.cancel();
  }, [identity]);
  return ref;
}

/** Keep logical identity across a tree move, including when React reparents its DOM node. */
export function useLayoutMotion<T extends HTMLElement>(version: unknown, enabled = true) {
  const ref = useRef<T>(null);
  const previous = useRef(new Map<string, { x: number; y: number }>());
  useLayoutEffect(() => {
    const elements = [...(ref.current?.querySelectorAll<HTMLElement>("[data-motion-key]") ?? [])];
    const next = new Map<string, { x: number; y: number }>();
    const container = ref.current?.getBoundingClientRect();
    const animations: Animation[] = [];
    for (const element of elements) {
      const key = element.dataset.motionKey!;
      const box = element.getBoundingClientRect();
      const rect = { x: box.x - (container?.x ?? 0) + (ref.current?.scrollLeft ?? 0), y: box.y - (container?.y ?? 0) + (ref.current?.scrollTop ?? 0) };
      next.set(key, rect);
      const before = previous.current.get(key);
      if (!enabled || reduced() || !previous.current.size) continue;
      if (!before) animations.push(element.animate([{ opacity: 0 }, { opacity: 1 }], timing()));
      else {
        const x = before.x - rect.x, y = before.y - rect.y;
        if (Math.abs(x) + Math.abs(y) > 1) animations.push(element.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }], timing()));
      }
    }
    previous.current = next;
    return () => animations.forEach((animation) => animation.cancel());
  }, [version, enabled]);
  return ref;
}

/** Keep what is being read in place when this block, above it, changes height (§144): a live process head settling
 * from its character to its one-line summary would otherwise pull the answer under it up by the difference. Only while
 * the reader is away from the end (following keeps the end in view anyway), and only for a block wholly in view above
 * the middle with something on screen above it, where the browser's own scroll anchor sits above it and does not
 * already hold the reading. */
export function useHoldReading<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const block = ref.current;
    if (!block || typeof ResizeObserver === "undefined") return;
    let height = block.getBoundingClientRect().height;
    const observer = new ResizeObserver(() => {
      const next = block.getBoundingClientRect().height, delta = next - height;
      height = next;
      const scroller = block.closest<HTMLElement>(".chat-scroll");
      if (!delta || !scroller) return;
      const view = scroller.getBoundingClientRect(), box = block.getBoundingClientRect();
      const away = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= 64;
      if (!away || box.top < view.top + 8 || box.bottom > view.top + view.height / 2) return;
      scroller.scrollTop += delta;
    });
    observer.observe(block);
    return () => observer.disconnect();
  }, []);
  return ref;
}
