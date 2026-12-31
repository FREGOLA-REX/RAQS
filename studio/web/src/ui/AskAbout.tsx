// The "Ask about this" button over a selection in a reading body (platform design §158).
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { askAbout, canAsk } from "./askAbout.ts";
import { Icon } from "./icons.tsx";
import "./ask-about.css";
import { ui } from "../i18n/ui.ts";

const MIN = 3;

export function AskAbout({ title, target, children }: { title: string; target: PageTarget; children: ReactNode }) {
  const region = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; quote: string }>();
  useEffect(() => {
    const read = () => {
      const selection = document.getSelection(), box = region.current;
      if (!selection || selection.isCollapsed || !box || !selection.rangeCount || !canAsk()) return setAt(undefined);
      const range = selection.getRangeAt(0);
      if (!box.contains(range.commonAncestorContainer)) return setAt(undefined);
      const quote = selection.toString().trim();
      if (quote.length < MIN) return setAt(undefined);
      const rects = range.getClientRects(), last = rects[rects.length - 1] ?? range.getBoundingClientRect();
      setAt({ x: Math.min(last.right, window.innerWidth - 150), y: last.bottom + 6, quote });
    };
    const hide = () => setAt(undefined);
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") hide(); };
    document.addEventListener("selectionchange", read);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("keydown", key);
    return () => { document.removeEventListener("selectionchange", read); window.removeEventListener("scroll", hide, true); window.removeEventListener("keydown", key); };
  }, []);
  return <div ref={region} className="ask-about-region">
    {children}
    {at ? <button type="button" className="ask-about" style={{ left: at.x, top: at.y }} onMouseDown={(event) => event.preventDefault()} onClick={() => { askAbout({ quote: at.quote, title, target }); setAt(undefined); }}>
      <Icon name="chat" size={13} /> {ui.askAbout.button}
    </button> : null}
  </div>;
}
