// How the app's sidebar and a project's reading space are laid out (platform design §131 addendum): the sidebar's width,
// the width of the contents beside the canvas, the share of two readers side by side, the reader's side column, and the
// trail that says where a read item sits.
// Widths are a per-viewer convenience kept in local storage; the page lays out fine without them.
import { useSyncExternalStore } from "react";

export type Limits = { min: number; max: number };

/** The project's contents beside the canvas: navigation, so it gives way. Let go under `closeBelow`, it hides. */
export const CONTENTS = { min: 200, max: 440, initial: 280, closeBelow: 160 } as const;
/** The app's sidebar, dragged wider so long conversation titles show (maintainer 2026-10-30). Codex's desktop sidebar is 275
 * (240–520), Claude's 288 (200–420), LangAlpha's 260 (220–400); ours opens at 248, as it always has. */
export const SIDEBAR = { min: 200, max: 420, initial: 248 } as const;
/** The reader's side column (an Artifact's sources, a material's contents, a note's versions) in the canvas. */
export const ASIDE = { min: 240, max: 420, initial: 300, closeBelow: 200 } as const;
/** The narrowest the canvas may become beside the contents, and either reader of a pair. */
export const CANVAS_MIN = 480;
export const PANE_MIN = 320;
/** From this canvas width the side column sits beside the text and the reader keeps 640 px; below it, the column lies
 * over the text, opened only when asked for, so it never narrows a reader that has no room to give. */
export const ASIDE_BESIDE_FROM = 940;

export const clamp = (value: number, limits: Limits) => Math.round(Math.min(Math.max(limits.min, limits.max), Math.max(limits.min, value)));

/** Where a seam let go: the width it keeps, or `null` when a column that can close was let go under its threshold. */
export const released = (raw: number, limits: Limits, closeBelow?: number): number | null =>
  closeBelow !== undefined && raw < closeBelow ? null : clamp(raw, limits);

/** A keyboard step on a seam: arrows by 16 px (64 with Shift), Home and End to the limits. `direction` is +1 when the
 * column is left of its seam (moving the seam right widens it) and -1 when it is right of it. */
export function stepped(value: number, key: string, shift: boolean, direction: 1 | -1, limits: Limits): number | undefined {
  const step = shift ? 64 : 16;
  if (key === "ArrowRight") return clamp(value + step * direction, limits);
  if (key === "ArrowLeft") return clamp(value - step * direction, limits);
  if (key === "Home") return limits.min;
  if (key === "End") return Math.max(limits.min, limits.max);
  return undefined;
}

/** The second reader's share of a pair `total` px wide, keeping each reader at least `PANE_MIN`. */
export function besideShare(share: number, total: number): number {
  if (!Number.isFinite(share) || total < PANE_MIN * 2) return 0.5;
  const least = PANE_MIN / total;
  return Math.min(1 - least, Math.max(least, share));
}

export type ReadingLayout = {
  sidebar: number;
  contents: number;
  contentsHidden: boolean;
  share: number;
  aside: number;
  /** Each side column's open state by what it holds ("Sources", "Contents"); absent means its reader's default. */
  asides: Record<string, boolean>;
};

const KEY = "raqs.reading";
const DEFAULTS: ReadingLayout = { sidebar: SIDEBAR.initial, contents: CONTENTS.initial, contentsHidden: false, share: 0.5, aside: ASIDE.initial, asides: {} };

/** A stored layout outlives the build that wrote it: anything out of range or of the wrong kind falls back. */
export function sanitize(value: unknown): ReadingLayout {
  if (!value || typeof value !== "object") return DEFAULTS;
  const stored = value as Partial<Record<keyof ReadingLayout, unknown>>;
  const width = (raw: unknown, limits: Limits, fallback: number) => (typeof raw === "number" && Number.isFinite(raw) ? clamp(raw, limits) : fallback);
  const asides = stored.asides && typeof stored.asides === "object" && !Array.isArray(stored.asides)
    ? Object.fromEntries(Object.entries(stored.asides as Record<string, unknown>).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"))
    : {};
  return {
    sidebar: width(stored.sidebar, SIDEBAR, DEFAULTS.sidebar),
    contents: width(stored.contents, CONTENTS, DEFAULTS.contents),
    contentsHidden: stored.contentsHidden === true,
    share: typeof stored.share === "number" && stored.share > 0 && stored.share < 1 ? stored.share : DEFAULTS.share,
    aside: width(stored.aside, ASIDE, DEFAULTS.aside),
    asides,
  };
}

let current: ReadingLayout | undefined;
const listeners = new Set<() => void>();

export function readingLayout(): ReadingLayout {
  if (current) return current;
  try {
    current = sanitize(JSON.parse(window.localStorage.getItem(KEY) ?? "null"));
  } catch {
    current = DEFAULTS;
  }
  return current;
}

export function setReadingLayout(change: (layout: ReadingLayout) => Partial<ReadingLayout>): void {
  const previous = readingLayout();
  current = { ...previous, ...change(previous) };
  try {
    window.localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Storage may be unavailable (a private window); the layout then lasts for this page only.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useReadingLayout = () => useSyncExternalStore(subscribe, readingLayout);

/** The folders a member placed at `folder` sits in, outermost first ("Round 1", "Round 1/References"); none at the
 * project root. */
export const foldersOf = (folder: string): string[] => folder ? folder.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/")) : [];
