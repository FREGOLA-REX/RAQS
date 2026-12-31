// A rail of the conversation's questions beside a long transcript (platform design §125): where the reader is, which
// questions came back with a result, and a direct way to any of them. Going there reuses the transcript's own Locate.
import { type KeyboardEvent, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { conversation } from "../i18n/conversation.ts";
import "./turn-rail.css";

const copy = conversation.rail;

/** One question the user asked: the transcript element that leads its turn, its text, and whether its answer delivered a result. */
export type RailTurn = { key: string; text: string; result: boolean };

/** Fewer questions read fine by scrolling. */
const SHOWN_FROM = 3;
/** Room the rail needs beside the transcript body, so it never sits over the text. */
const GUTTER = 44;

const firstLine = (text: string) => {
  const line = text.trim().split("\n").find((part) => part.trim()) ?? "";
  return line.length > 140 ? `${line.slice(0, 139).trimEnd()}…` : line;
};

export function TurnRail({ turns, viewport, content, onGo }: { turns: readonly RailTurn[]; viewport: RefObject<HTMLDivElement | null>; content: RefObject<HTMLDivElement | null>; onGo(element: HTMLElement): void }) {
  const rail = useRef<HTMLElement>(null);
  const [place, setPlace] = useState<{ right: number; fits: boolean }>();
  const [active, setActive] = useState(0);
  const [focus, setFocus] = useState<number>();
  const [preview, setPreview] = useState<{ index: number; top: number }>();
  const keys = turns.map((turn) => turn.key).join(" ");
  const elementOf = (key: string) => content.current?.querySelector<HTMLElement>(`[data-reading-key="${CSS.escape(key)}"]`) ?? undefined;

  useLayoutEffect(() => {
    const scroller = viewport.current, body = content.current;
    if (!scroller || !body) return;
    const stage = scroller.parentElement;
    const keyList = keys ? keys.split(" ") : [];
    let nodes: (HTMLElement | undefined)[] = [];
    const resolve = () => { nodes = keyList.map((key) => body.querySelector<HTMLElement>(`[data-reading-key="${CSS.escape(key)}"]`) ?? undefined); };
    resolve();
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (nodes.some((node) => node && !node.isConnected)) resolve();
      const gutter = (scroller.clientWidth - body.offsetWidth) / 2;
      const overflowing = scroller.scrollHeight > scroller.clientHeight + 8;
      const right = stage ? stage.clientWidth - (scroller.offsetLeft + scroller.clientWidth) : 0;
      setPlace((previous) => {
        const fits = overflowing && gutter >= GUTTER;
        return previous && previous.right === right && previous.fits === fits ? previous : { right, fits };
      });
      // The question being read: the last whose start is above a line a third of the way down; at the very end, the last.
      const line = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
      let low = 0, high = nodes.length - 1, current = 0;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const node = nodes[middle];
        if (node && node.getBoundingClientRect().top <= line) { current = middle; low = middle + 1; } else high = middle - 1;
      }
      if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) current = Math.max(0, nodes.length - 1);
      setActive(current);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const size = new ResizeObserver(schedule);
    size.observe(scroller);
    size.observe(body);
    if (stage) size.observe(stage);
    scroller.addEventListener("scroll", schedule, { passive: true });
    schedule();
    return () => {
      scroller.removeEventListener("scroll", schedule);
      size.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [keys, viewport, content]);

  // Keep the question being read in view on a rail long enough to scroll.
  useLayoutEffect(() => {
    const bar = rail.current, tick = bar?.children[active] as HTMLElement | undefined;
    if (!bar || !tick || bar.scrollHeight <= bar.clientHeight) return;
    if (tick.offsetTop < bar.scrollTop) bar.scrollTop = tick.offsetTop;
    else if (tick.offsetTop + tick.offsetHeight > bar.scrollTop + bar.clientHeight) bar.scrollTop = tick.offsetTop + tick.offsetHeight - bar.clientHeight;
  }, [active, place]);

  if (turns.length < SHOWN_FROM || !place?.fits) return null;
  const tabbable = focus ?? active;
  const go = (index: number) => {
    const element = elementOf(turns[index]!.key);
    if (element) onGo(element);
  };
  // The card sits in the frame beside the rail, so the tick's place is measured from the frame, not from the rail.
  const show = (index: number, tick: HTMLElement) => { const bar = rail.current; setPreview({ index, top: (bar?.offsetTop ?? 0) + tick.offsetTop - (bar?.scrollTop ?? 0) + tick.offsetHeight / 2 }); };
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? turns.length - 1 : undefined;
    if (next === undefined) {
      if (event.key === "Escape") setPreview(undefined);
      return;
    }
    event.preventDefault();
    const target = Math.max(0, Math.min(turns.length - 1, next));
    setFocus(target);
    (rail.current?.children[target] as HTMLElement | undefined)?.focus();
  };
  const shown = preview ? turns[preview.index] : undefined;
  return (
    <div className="turn-rail-frame" style={{ right: place.right + 8 }}>
      <nav ref={rail} className="turn-rail" aria-label={copy.label} onMouseLeave={() => setPreview(undefined)}>
        {turns.map((turn, index) => (
          <button
            key={turn.key}
            type="button"
            className="turn-rail-tick"
            data-result={turn.result ? "" : undefined}
            aria-current={index === active ? "location" : undefined}
            aria-label={copy.tick(`${copy.question(index + 1, turns.length)}${turn.result ? copy.resultCameBack : ""}`, firstLine(turn.text) || copy.noText)}
            tabIndex={index === tabbable ? 0 : -1}
            onClick={() => go(index)}
            onMouseEnter={(event) => show(index, event.currentTarget)}
            onFocus={(event) => { setFocus(index); show(index, event.currentTarget); }}
            onBlur={() => { setFocus(undefined); setPreview(undefined); }}
            onKeyDown={(event) => move(event, index)}
          >
            <span aria-hidden="true" />
          </button>
        ))}
      </nav>
      {shown ? (
        <div className="turn-rail-card" aria-hidden="true" style={{ top: preview!.top }}>
          <span className="turn-rail-card-meta">{copy.question(preview!.index + 1, turns.length)}{shown.result ? copy.resultBack : ""}</span>
          <span className="turn-rail-card-text">{firstLine(shown.text) || copy.noText}</span>
        </div>
      ) : null}
    </div>
  );
}
