// The shell owns its vertical scroll; inner readers, chats, tables and organization panning keep their own owners.
import { type RefObject, useLayoutEffect, useRef } from "react";

/** `store` keeps positions beyond this component's life, as a reading canvas does for its tabs. */
export function usePageReadingPosition(container: RefObject<HTMLElement | null>, identity: string, initialTop?: number, store?: Map<string, number>) {
  const positions = useRef(store ?? new Map<string, number>());
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const wanted = initialTop ?? positions.current.get(identity) ?? 0;
    let restoring = wanted > 0;
    let resize: ResizeObserver | undefined, mutations: MutationObserver | undefined, frame: number | undefined;
    const finish = () => { restoring = false; resize?.disconnect(); mutations?.disconnect(); };
    const remember = () => { if (!restoring) positions.current.set(identity, element.scrollTop); };
    const restore = () => {
      if (!restoring) return;
      element.scrollTop = wanted;
      if (Math.abs(element.scrollTop - wanted) < 1) { finish(); remember(); }
    };
    // Capture before navigation can replace or shorten the DOM. An incomplete restore is not a new reading at 0.
    const interact = (event: Event) => {
      if (restoring) {
        if (!(event.target instanceof Node) || !element.contains(event.target)) return;
        finish();
      }
      remember();
    };
    element.addEventListener("scroll", remember, { passive: true });
    element.addEventListener("wheel", interact, { passive: true, capture: true });
    window.addEventListener("pointerdown", interact, true);
    window.addEventListener("keydown", interact, true);
    if (restoring) {
      const watch = () => {
        if (!restoring) return;
        resize!.disconnect();
        for (const child of element.children) resize!.observe(child);
        restore();
      };
      resize = new ResizeObserver(restore);
      mutations = new MutationObserver(watch);
      mutations.observe(element, { childList: true });
      watch();
      frame = requestAnimationFrame(restore);
    } else {
      element.scrollTop = 0;
      remember();
    }
    return () => {
      finish();
      if (frame !== undefined) cancelAnimationFrame(frame);
      element.removeEventListener("scroll", remember);
      element.removeEventListener("wheel", interact, true);
      window.removeEventListener("pointerdown", interact, true);
      window.removeEventListener("keydown", interact, true);
    };
  }, [container, identity]);
}
