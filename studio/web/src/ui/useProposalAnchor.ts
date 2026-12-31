// Exact review links share one reading behavior; they never decide or change a proposal.
import { type RefObject, useEffect, useRef } from "react";
import { useRoute } from "../router.ts";

export function proposalAnchorId(hash: string): string | undefined {
  try {
    const value = decodeURIComponent(hash.slice(1));
    return value.startsWith("proposal:") && value.length > 9 ? value.slice(9) : undefined;
  } catch { return undefined; }
}

export function useProposalAnchor(container: RefObject<HTMLElement | null>, contents: unknown): string | undefined {
  useRoute();
  const fragment = location.hash;
  const id = proposalAnchorId(fragment);
  const located = useRef<string | undefined>(undefined);
  useEffect(() => {
    const box = container.current;
    if (!id) { located.current = undefined; return; }
    if (!box || located.current === fragment) return;
    const target = Array.from(box.querySelectorAll<HTMLElement>("[data-proposal-id]")).find((element) => element.dataset.proposalId === id);
    // A missing link still opens the collection's explicit not-found/retry feedback.
    if (box instanceof HTMLDetailsElement) box.open = true;
    if (!target) return;
    const ancestors: HTMLDetailsElement[] = [];
    for (let parent: HTMLElement | null = target; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) { parent.open = true; ancestors.push(parent); }
      if (parent === box) break;
    }
    const focus = target.querySelector<HTMLElement>(":scope > summary, .list-title") ?? target;
    if (focus.tagName !== "SUMMARY") focus.tabIndex = -1;
    let cancelled = false;
    const interacted = () => { cancelled = true; located.current = fragment; };
    window.addEventListener("pointerdown", interacted, { once: true, capture: true });
    window.addEventListener("keydown", interacted, { once: true, capture: true });
    const started = performance.now();
    let frame: number;
    const reveal = () => {
      if (cancelled || !target.isConnected || location.hash !== fragment) return;
      if (ancestors.some((element) => !element.open || getComputedStyle(element, "::details-content").contentVisibility === "hidden")) {
        if (performance.now() - started < 2000) frame = requestAnimationFrame(reveal);
        return;
      }
      located.current = fragment;
      focus.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    };
    frame = requestAnimationFrame(reveal);
    return () => { cancelled = true; cancelAnimationFrame(frame); window.removeEventListener("pointerdown", interacted, true); window.removeEventListener("keydown", interacted, true); };
  }, [container, fragment, id, contents]);
  return id;
}
