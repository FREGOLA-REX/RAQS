// How the product looks for this viewer: the theme preset and its accent, the material and the shape of surfaces, light
// or dark (following the system, or chosen), and which color means a rise. A per-browser convenience, kept in local
// storage; the product reads fine without it (platform design §235).

import { useSyncExternalStore } from "react";
import { looks } from "../i18n/appearance.ts";

export type Theme = "system" | "light" | "dark";
export type UpDown = "green-up" | "red-up";
export type Preset = "iris" | "ocean" | "plum" | "graphite";
export type Material = "soft" | "matte" | "glass" | "liquid" | "grain";
export type Shape = "cut" | "round" | "square";

/** The presets the stylesheet defines (`:root[data-preset]`); Iris is the default. */
export const PRESETS: readonly { value: Preset; label: string; accent: string }[] = [
  { value: "iris", label: looks.presets.iris, accent: "#5b5bd6" },
  { value: "ocean", label: looks.presets.ocean, accent: "#2563eb" },
  { value: "plum", label: looks.presets.plum, accent: "#8e4ec6" },
  { value: "graphite", label: looks.presets.graphite, accent: "#3f3f46" },
];
/** Accents a viewer may put over the preset's own; "" keeps the preset's. Only these values are ever applied. */
export const ACCENTS: readonly { value: string; label: string }[] = [
  { value: "#5b5bd6", label: looks.accents.iris },
  { value: "#2563eb", label: looks.accents.ocean },
  { value: "#8e4ec6", label: looks.accents.plum },
  { value: "#0e7c86", label: looks.accents.teal },
  { value: "#be2f86", label: looks.accents.pink },
  { value: "#3f3f46", label: looks.accents.graphite },
];
/** Materials the stylesheet defines (`:root[data-material]`); Soft is the shipped look and has no attribute rule. */
export const MATERIALS: readonly { value: Material; label: string; note: string }[] = [
  { value: "soft", label: looks.materials.soft, note: looks.materials.softNote },
  { value: "matte", label: looks.materials.matte, note: looks.materials.matteNote },
  { value: "glass", label: looks.materials.glass, note: looks.materials.glassNote },
  { value: "liquid", label: looks.materials.liquid, note: looks.materials.liquidNote },
  { value: "grain", label: looks.materials.grain, note: looks.materials.grainNote },
];
/** Shapes the stylesheet defines (`:root[data-shape]`); Cut is the default. */
export const SHAPES: readonly { value: Shape; label: string }[] = [
  { value: "cut", label: looks.shapes.cut },
  { value: "round", label: looks.shapes.round },
  { value: "square", label: looks.shapes.square },
];

export type Appearance = { theme: Theme; updown: UpDown; preset: Preset; accent: string; material: Material; shape: Shape };

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const oneOf = <T extends string>(options: readonly { value: T }[], value: string | null, fallback: T): T =>
  options.some((option) => option.value === value) ? (value as T) : fallback;

export function appearance(): Appearance {
  const theme = read("raqs.theme");
  const accent = read("raqs.accent") ?? "";
  return {
    theme: theme === "light" || theme === "dark" ? theme : "system",
    updown: read("raqs.updown") === "red-up" ? "red-up" : "green-up",
    preset: oneOf(PRESETS, read("raqs.preset"), "iris"),
    accent: ACCENTS.some((option) => option.value === accent) ? accent : "",
    material: oneOf(MATERIALS, read("raqs.material"), "soft"),
    shape: oneOf(SHAPES, read("raqs.shape"), "cut"),
  };
}

/** Put the viewer's choice on the page; with `change`, remember it first. */
export function applyAppearance(change?: Partial<Appearance>): void {
  try {
    if (change?.theme) window.localStorage.setItem("raqs.theme", change.theme);
    if (change?.updown) window.localStorage.setItem("raqs.updown", change.updown);
    if (change?.preset) window.localStorage.setItem("raqs.preset", change.preset);
    if (change?.accent !== undefined) window.localStorage.setItem("raqs.accent", change.accent);
    if (change?.material) window.localStorage.setItem("raqs.material", change.material);
    if (change?.shape) window.localStorage.setItem("raqs.shape", change.shape);
  } catch {
    // Storage may be unavailable (a private window); the choice then lasts for this page only.
  }
  const current = { ...appearance(), ...change };
  const root = document.documentElement;
  if (current.theme === "system") delete root.dataset.theme;
  else root.dataset.theme = current.theme;
  root.dataset.updown = current.updown;
  root.dataset.preset = current.preset;
  if (current.material === "soft") delete root.dataset.material;
  else root.dataset.material = current.material;
  if (current.shape === "cut") delete root.dataset.shape;
  else root.dataset.shape = current.shape;
  if (ACCENTS.some((option) => option.value === current.accent)) root.style.setProperty("--accent-fill", current.accent);
  else root.style.removeProperty("--accent-fill");
}

type Transitioning = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };

/** Change the look as the viewer watches: the new one spreads from `from` (where they chose it) as a soft-edged circle
 *  (styles.css, `data-restyling`). Without view transitions, or with reduced motion, it switches at once. */
export function restyle(change: Partial<Appearance>, from?: { x: number; y: number }): void {
  const view = document as Transitioning;
  if (!view.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.documentElement.dataset.moving !== undefined) {
    applyAppearance(change);
    return;
  }
  const root = document.documentElement;
  root.style.setProperty("--look-x", `${Math.round(from?.x ?? window.innerWidth / 2)}px`);
  root.style.setProperty("--look-y", `${Math.round(from?.y ?? window.innerHeight / 2)}px`);
  root.dataset.restyling = "";
  view.startViewTransition(() => applyAppearance(change)).finished.finally(() => delete root.dataset.restyling);
}

let exportLightMode = false;

/** Execute `fn` using paper-light palette tokens without mutating `document.documentElement.dataset.theme` (0 dark-mode white flash; DTS-R-UX-12). */
export function withExportLightPalette<T>(fn: () => T): T {
  const prev = exportLightMode;
  exportLightMode = true;
  try {
    return fn();
  } finally {
    exportLightMode = prev;
  }
}

const PAPER_LIGHT_TOKENS: Record<string, string> = {
  "--accent": "#4f4fc4",
  "--accent-fill": "#5b5bd6",
  "--text": "#17171c",
  "--text-2": "#54555e",
  "--text-3": "#6c6e78",
  "--surface": "#ffffff",
  "--surface-2": "#f6f6f9",
  "--bg": "#fbfbfd",
  "--line": "rgba(24, 24, 48, 0.1)",
  "--line-subtle": "rgba(24, 24, 48, 0.065)",
  "--line-strong": "rgba(24, 24, 48, 0.16)",
  "--good": "#08744f",
  "--warn": "#9a5800",
  "--bad": "#c9303f",
  "--green": "#08744f",
  "--red": "#c9303f",
};

/** Whether the page is dark now: the viewer's choice, else the system's. */
export const isDark = (): boolean => {
  if (exportLightMode) return false;
  const theme = document.documentElement.dataset.theme;
  return theme ? theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
};

const listeners = new Set<() => void>();
let stopWatching: (() => void) | undefined;

/** One shared subscription: existing settings, system appearance, and DOM theme changes use the same read. */
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!stopWatching) {
    const changed = () => { for (const notify of listeners) notify(); };
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const attributes = new MutationObserver(changed);
    attributes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-updown", "data-preset", "data-material", "style"] });
    system.addEventListener("change", changed);
    stopWatching = () => { attributes.disconnect(); system.removeEventListener("change", changed); };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { stopWatching?.(); stopWatching = undefined; }
  };
}

/** A presentation dependency; it never changes research data or the user's selected run. */
export function useAppearance(): string {
  return useSyncExternalStore(subscribe, () => {
    const root = document.documentElement;
    return `${isDark() ? "dark" : "light"}:${root.dataset.updown ?? "green-up"}:${root.dataset.preset ?? "iris"}:${root.dataset.material ?? "soft"}:${root.style.getPropertyValue("--accent-fill")}`;
  });
}

let paint: CanvasRenderingContext2D | null | undefined;

/** A color the stylesheet defines, such as the rise or fall color, as `#rrggbb` or `rgba()`. Tokens may be written with
 *  `color-mix()`, which charts cannot read, so the value goes through the canvas, which serializes any CSS color. */
export const cssColor = (name: string, fallback: string): string => {
  if (exportLightMode) {
    if (name === "--rise") return document.documentElement.dataset.updown === "red-up" ? "#c9303f" : "#08744f";
    if (name === "--fall") return document.documentElement.dataset.updown === "red-up" ? "#08744f" : "#c9303f";
    if (PAPER_LIGHT_TOKENS[name]) return PAPER_LIGHT_TOKENS[name]!;
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return fallback;
  if (/^#[0-9a-f]{3,8}$/i.test(raw) || /^rgba?\(/i.test(raw)) return raw;
  if (paint === undefined) paint = document.createElement("canvas").getContext("2d");
  if (!paint) return fallback;
  paint.fillStyle = "#010203";
  paint.fillStyle = raw;
  const out = String(paint.fillStyle);
  return out === "#010203" ? fallback : out;
};
