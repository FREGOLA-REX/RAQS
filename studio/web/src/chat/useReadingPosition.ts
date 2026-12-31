// Arrivals follow a reader at the end; opening details and reading earlier work keep the reader's place.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ConversationViewState } from "./model.ts";

type Reading = NonNullable<ConversationViewState["reading"]>;
const readingBlocks = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(":scope > .prose > *, :scope > .bubble, :scope > .deliverable, :scope > .inline-card, :scope > .process")].filter(node => node.checkVisibility?.() !== false && node.getBoundingClientRect().height > 0);

/** Save the visible message and paragraph/card, so wrapping to a different width does not select another message. */
function readAnchor(body: HTMLElement, viewport: HTMLElement, hint?: Element): Reading["anchor"] {
  const frame = viewport.getBoundingClientRect(), line = frame.top + 12;
  const chosen = hint?.closest<HTMLElement>("[data-reading-key]");
  if (chosen && body.contains(chosen)) {
    const blocks = readingBlocks(chosen);
    const block = blocks.findIndex(node => node.contains(hint!));
    const box = chosen.getBoundingClientRect();
    return { key: chosen.dataset.readingKey!, block, fraction: block >= 0 ? 0 : Math.max(0, Math.min(1, (hint!.getBoundingClientRect().top - box.top) / Math.max(1, box.height))) };
  }
  const bodyBox = body.getBoundingClientRect();
  const style = getComputedStyle(body);
  const left = bodyBox.left + (Number.parseFloat(style.paddingLeft) || 0);
  const right = bodyBox.right - (Number.parseFloat(style.paddingRight) || 0);
  let root: HTMLElement | undefined;
  // Hit testing avoids scanning an entire long transcript on every scroll.
  for (const x of [(frame.left + frame.right) / 2, Math.max(frame.left, left) + 8, Math.min(frame.right, right) - 8]) {
    const candidate = document.elementFromPoint(x, line)?.closest<HTMLElement>("[data-reading-key]");
    if (candidate && body.contains(candidate) && (!root || root.contains(candidate))) root = candidate;
  }
  if (!root) {
    const roots = [...body.querySelectorAll<HTMLElement>("[data-reading-key]")];
    root = roots.filter(node => { const box = node.getBoundingClientRect(); return box.top <= line && box.bottom > line; }).at(-1)
      ?? roots.find(node => node.getBoundingClientRect().bottom > line);
  }
  if (!root) return undefined;
  const blocks = readingBlocks(root);
  const block = blocks.findIndex(node => node.getBoundingClientRect().bottom > line);
  const box = (blocks[block] ?? root).getBoundingClientRect();
  return { key: root.dataset.readingKey!, block, fraction: Math.max(0, Math.min(1, (line - box.top) / Math.max(1, box.height))) };
}

function anchorTop(body: HTMLElement, viewport: HTMLElement, anchor: Reading["anchor"]): number | undefined {
  if (!anchor) return undefined;
  const root = [...body.querySelectorAll<HTMLElement>("[data-reading-key]")].find(node => node.dataset.readingKey === anchor.key);
  if (!root) return undefined;
  const block = readingBlocks(root)[anchor.block] ?? root;
  const box = block.getBoundingClientRect();
  return viewport.scrollTop + box.top - viewport.getBoundingClientRect().top + box.height * anchor.fraction - 12;
}

export function useReadingPosition(view: ConversationViewState, ready: boolean, active: boolean, activity: unknown) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // A place being restored once the content can hold it; going to a message (Locate) replaces it.
  const restoring = useRef<Reading | undefined>(undefined);
  const [away, setAway] = useState(false);
  const [arrived, setArrived] = useState(false);
  const previous = useRef(activity);

  const latest = () => {
    const element = viewport.current;
    if (!element) return;
    following.current = true;
    element.scrollTop = element.scrollHeight;
    view.reading = { top: element.scrollTop, following: true };
    setAway(false);
    setArrived(false);
  };

  useLayoutEffect(() => {
    const element = viewport.current, body = content.current;
    if (!ready || !active || !element || !body) return;
    following.current = view.reading?.following ?? true;
    // Work cards can arrive after the transcript. Keep the requested place until that content can hold it.
    restoring.current = following.current ? undefined : view.reading;
    const position = () => {
      if (following.current) { restoring.current = undefined; element.scrollTop = element.scrollHeight; }
      else if (restoring.current !== undefined) {
        const anchored = anchorTop(body, element, restoring.current.anchor);
        const target = Math.max(0, anchored === undefined ? restoring.current.top : Math.min(anchored, element.scrollHeight - element.clientHeight));
        element.scrollTop = target;
        if (Math.abs(element.scrollTop - target) < 1) restoring.current = undefined;
      }
    };
    position();
    previous.current = activity;
    const save = (hint?: Element) => { view.reading = restoring.current ?? { top: element.scrollTop, following: following.current, anchor: readAnchor(body, element, hint) }; };
    const onScroll = () => {
      if (following.current) restoring.current = undefined;
      if (restoring.current !== undefined) return;
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
      setAway(!following.current);
      if (following.current) setArrived(false);
      save();
    };
    const onIntent = (event?: Event) => {
      if (event?.target instanceof Element && event.target.closest("dialog")) return;
      restoring.current = undefined;
      const hint = event?.type !== "wheel" && event?.target instanceof Element ? event.target.closest("a, button, summary, select, input, textarea") ?? undefined : undefined;
      save(hint);
    };
    const onKey = (event: KeyboardEvent) => { if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", "Enter", " "].includes(event.key)) onIntent(event); };
    // Expanding something is a reading action, not an instruction to follow later content to the bottom.
    const onDisclosure = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("dialog")) return;
      if (target instanceof Element && target.closest("summary, button[aria-expanded]")) {
        restoring.current = undefined;
        following.current = false;
        save(target);
      }
    };
    const resize = new ResizeObserver(() => {
      position();
      setAway(restoring.current !== undefined || element.scrollHeight - element.scrollTop - element.clientHeight >= 64);
      save();
    });
    resize.observe(element);
    resize.observe(body);
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onIntent, { passive: true });
    element.addEventListener("pointerdown", onIntent, true);
    element.addEventListener("keydown", onKey);
    element.addEventListener("click", onDisclosure, true);
    setAway(!following.current);
    return () => {
      // The DOM may already be shrinking during unmount; the last observed reading position is authoritative.
      resize.disconnect();
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onIntent);
      element.removeEventListener("pointerdown", onIntent, true);
      element.removeEventListener("keydown", onKey);
      element.removeEventListener("click", onDisclosure, true);
    };
  }, [view, ready, active]);

  useLayoutEffect(() => {
    if (ready && active && previous.current !== activity) {
      previous.current = activity;
      if (!following.current) setArrived(true);
    }
  }, [ready, active, activity]);

  /** Go to a part of the conversation and stay there, whatever arrives later: Locate in conversation. */
  const show = useCallback((target: HTMLElement) => {
    const element = viewport.current, body = content.current;
    if (!element || !body) return;
    following.current = false;
    // Held like a restored place, so cards still loading above it do not move it out of view.
    const anchor = readAnchor(body, element, target);
    const top = anchorTop(body, element, anchor) ?? element.scrollTop + target.getBoundingClientRect().top - element.getBoundingClientRect().top - 12;
    restoring.current = { top, following: false, anchor };
    element.scrollTop = Math.max(0, top);
    view.reading = restoring.current;
    setAway(true);
  }, [view]);

  return { viewport, content, away, arrived, latest, show };
}
