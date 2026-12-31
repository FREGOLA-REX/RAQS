// A seam between two columns that the reader drags or moves with the keyboard (platform design §131 addendum). While it
// moves, the width is written straight to the layout, so a heavy reader beside it does not render on every frame; the
// width is committed once, when the seam is let go.
import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { clamp, type Limits, released, stepped } from "../pages/readingLayout.ts";
import "./seam.css";
import { ui } from "../i18n/ui.ts";

export function Seam({ label, controls, value, current, direction, limits, closeBelow, apply, commit, reset }: {
  label: string;
  /** The id of the column it sizes. */
  controls?: string;
  /** The column's width now, in px. */
  value: number;
  /** Read the width afresh when a move starts, for a column whose width follows the space around it. */
  current?(): number;
  /** +1 when the column is left of the seam, -1 when it is right of it. */
  direction: 1 | -1;
  /** The limits now; read when a move starts, since they follow the space around the seam. */
  limits(): Limits;
  /** Let go under this width, the column closes. */
  closeBelow?: number;
  /** Show `width` while the seam moves; `closing` when letting go now would close the column. */
  apply(width: number, closing: boolean): void;
  /** The width kept, or `null` when the column was closed. */
  commit(width: number | null): void;
  /** Back to the column's own width (a double-click). */
  reset(): void;
}) {
  const drag = useRef<{ x: number; width: number; raw: number; limits: Limits }>(undefined);
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const moved = drag.current;
    if (!moved) return;
    drag.current = undefined;
    delete document.documentElement.dataset.resizing;
    delete event.currentTarget.dataset.moving;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const kept = released(moved.raw, moved.limits, closeBelow);
    apply(kept ?? moved.width, false);
    commit(kept);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = stepped(current?.() ?? value, event.key, event.shiftKey, direction, limits());
    if (next === undefined) return;
    event.preventDefault();
    apply(next, false);
    commit(next);
  };
  const bounds = limits();
  return (
    <div
      className="seam"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuenow={value}
      aria-valuemin={bounds.min}
      aria-valuemax={Math.max(bounds.min, bounds.max)}
      aria-valuetext={ui.seam.width(value)}
      tabIndex={0}
      title={ui.seam.hint(label)}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const width = current?.() ?? value;
        drag.current = { x: event.clientX, width, raw: width, limits: limits() };
        event.currentTarget.dataset.moving = "";
        // Frames (a PDF's original page) would otherwise swallow the pointer while it crosses them.
        document.documentElement.dataset.resizing = "";
      }}
      onPointerMove={(event) => {
        const moving = drag.current;
        if (!moving) return;
        moving.raw = moving.width + (event.clientX - moving.x) * direction;
        apply(clamp(moving.raw, moving.limits), closeBelow !== undefined && moving.raw < closeBelow);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={reset}
      onKeyDown={key}
    />
  );
}
