// ECharts with the product's chart roles: one axis per chart, thin marks, recessive grid, crosshair tooltips.
// Series colors keep their roles; text, grid and floating surfaces follow the workspace theme.

import { cssColor, isDark, useAppearance } from "./appearance.ts";
import type * as echarts from "echarts/core";
import type { EChartsOption } from "echarts";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { canAsk } from "./askAbout.ts";
import { Icon } from "./icons.tsx";
import { ErrorNote } from "./kit.tsx";
import { moduleAddress } from "./modules.ts";
import "./figure.css";
import "./ask-about.css";
import { ui } from "../i18n/ui.ts";

type RuntimeState = { engine?: typeof echarts; error?: unknown; loading: boolean };
let runtime: RuntimeState = { loading: false };
let pendingRuntime: Promise<typeof echarts> | undefined;
const runtimeListeners = new Set<() => void>();
const runtimeSnapshot = () => runtime;
const subscribeRuntime = (listener: () => void) => { runtimeListeners.add(listener); return () => { runtimeListeners.delete(listener); }; };
const updateRuntime = (value: RuntimeState) => { runtime = value; for (const listener of runtimeListeners) listener(); };
let recovery = 0;

/** The document names this page's exact chunk. A fresh URL retries a failed browser module-map entry
 * without reloading the page/drafts or mixing in a newer build's engine. */
async function recoverRuntime(): Promise<typeof import("./chartRuntime.ts")> {
  const chunk = moduleAddress("chartRuntime");
  chunk.searchParams.set("chart-retry", String(++recovery));
  return import(/* @vite-ignore */ chunk.href) as Promise<typeof import("./chartRuntime.ts")>;
}

/** Pre-warm the ECharts chunk as soon as a chart-bearing page mounts so the chart never stalls on a blank box. */
export function preloadChartRuntime(): void {
  if (!runtime.engine && !runtime.loading && !runtime.error) {
    void loadChartRuntime().catch(() => undefined);
  }
}

/** One module request/recovery for all charts and exports, rather than one Retry per graph. */
export function loadChartRuntime(): Promise<typeof echarts> {
  if (runtime.engine) return Promise.resolve(runtime.engine);
  if (pendingRuntime) return pendingRuntime;
  const started = (runtime.error ? recoverRuntime() : import("./chartRuntime.ts")).then((loaded) => {
    if (!Object.hasOwn(loaded, "echarts") || typeof loaded.echarts?.init !== "function") throw new Error(ui.chart.noRenderer);
    return loaded.echarts;
  }).then(
    (engine) => { pendingRuntime = undefined; updateRuntime({ engine, loading: false }); return engine; },
    (error: unknown) => { pendingRuntime = undefined; updateRuntime({ error, loading: false }); throw error; },
  );
  pendingRuntime = started;
  updateRuntime({ ...runtime, loading: true });
  return started;
}

// Every chart color comes from the stylesheet (§235): the main series takes the theme's accent, a compared series the
// secondary text color, and drawdowns and losses the fall color the viewer chose (red by default, green for red-up readers).
export const roles = () => {
  const dark = isDark();
  const accent = cssColor("--accent", dark ? "#a5a5ef" : "#4f4fc4");
  return {
    series1: accent, series2: cssColor("--text-2", dark ? "#abacb6" : "#54555e"), positive: accent,
    negative: cssColor("--fall", dark ? "#ff6b6b" : "#c62828"),
    text: cssColor("--text", dark ? "#edf2fb" : "#161b25"), muted: cssColor("--text-2", dark ? "#b7c1d2" : "#526074"),
    grid: cssColor("--line-subtle", dark ? "rgba(255,255,255,0.065)" : "rgba(30,47,80,0.07)"), surface: cssColor("--surface", dark ? "#1b212c" : "#ffffff"),
  };
};

/** A soft fill under a chart's main line, fading to nothing at the axis: the line's own color, never a new one. */
export const areaFill = (color: string) => {
  const rgb = color.startsWith("#") && color.length === 7 ? [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)).join(", ") : undefined;
  const at = (alpha: number) => (rgb ? `rgba(${rgb}, ${alpha})` : color);
  return { color: { type: "linear" as const, x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: at(0.18) }, { offset: 1, color: at(0) }] }, opacity: rgb ? 1 : 0.12 };
};

/** Shared axis, grid and tooltip styling; charts add their series. */
export function base(): EChartsOption {
  const color = roles();
  const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font").trim();
  return {
    // Short, and none for a reader who asked for less motion.
    animation: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    animationDuration: 200,
    grid: { left: 56, right: 24, top: 24, bottom: 36, outerBoundsMode: "same", outerBoundsContain: "axisLabel" },
    textStyle: { fontFamily, color: color.muted },
    tooltip: {
      trigger: "axis",
      confine: true,
      className: "chart-tooltip",
      axisPointer: { type: "line", lineStyle: { color: color.muted, width: 1 } },
      backgroundColor: color.surface,
      borderColor: color.grid,
      padding: [8, 12],
      extraCssText: "border-radius: 10px; box-shadow: 0 10px 30px -10px rgba(0, 0, 0, 0.25);",
      textStyle: { fontFamily, color: color.text, fontSize: 12 },
    },
    xAxis: {
      type: "category",
      boundaryGap: false,
      axisLine: { lineStyle: { color: color.grid } },
      axisTick: { show: false },
      axisLabel: { color: color.muted, fontSize: 11, hideOverlap: true, showMinLabel: true, showMaxLabel: true },
    },
    yAxis: {
      type: "value",
      scale: true,
      splitLine: { lineStyle: { color: color.grid } },
      axisLabel: { color: color.muted, fontSize: 11 },
    },
  };
}

/** The option without its zoom window, so a redraw leaves the window where the reader put it. */
function keepWindow(option: EChartsOption): EChartsOption {
  if (!option.dataZoom) return option;
  const zooms = (Array.isArray(option.dataZoom) ? option.dataZoom : [option.dataZoom]) as Record<string, unknown>[];
  return { ...option, dataZoom: zooms.map(({ start: _start, end: _end, startValue: _from, endValue: _to, ...rest }) => rest) as never };
}

/** One chart, drawn when it comes near the viewport and drawn once: a page that renders again redraws it only when
 * what it shows changed. */
/** `askStretch`: the chart lets the reader drag across a stretch of its x axis and ask the page's assistant about it
 * (platform design §158, a stretch of a curve); it is given the first and last data index of the stretch. */
/** `onPick`: a click on a marker or a data point, with its name and index, for charts whose marks open something. */
/** A chart the reader can zoom keeps the reader's window when the page redraws it (a marker picked, a basis switched);
 * `reveal` moves the window on purpose, to the first and last data index given, each time its `at` changes. */
export function Chart({ option, height = 300, label, askStretch, onPick, reveal }: { option: EChartsOption; height?: number; label: string; askStretch?: (from: number, to: number) => void; onPick?: (picked: { componentType: string; name: string; dataIndex: number }) => void; reveal?: { from: number; to: number; at: number } }) {
  const themeKey = useAppearance();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | undefined>(undefined);
  const painted = useRef(false);
  const [near, setNear] = useState(false);
  const [stretch, setStretch] = useState<{ left: number; right: number; from: number; to: number; dragging: boolean }>();
  const asking = useRef(askStretch);
  asking.current = askStretch;
  const picking = useRef(onPick);
  picking.current = onPick;
  const { engine, error, loading } = useSyncExternalStore(subscribeRuntime, runtimeSnapshot);
  const shown = JSON.stringify(option);
  useEffect(() => {
    if (!element.current) return;
    const watch = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setNear(true);
        watch.disconnect();
      }
    }, { rootMargin: "300px" });
    watch.observe(element.current);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (near && !engine && !error) void loadChartRuntime().catch(() => undefined);
  }, [near, engine, error]);
  useEffect(() => {
    if (!near || !engine || !element.current) return;
    const drawn = engine.init(element.current, undefined, { renderer: "canvas" });
    chart.current = drawn;
    painted.current = false;
    const resize = new ResizeObserver(() => drawn.resize());
    resize.observe(element.current);
    // A drag across the plot marks a stretch; ECharts' own pointer events keep its tooltip working (§158).
    let start: { x: number; index: number } | undefined;
    const indexAt = (x: number, y: number) => {
      const value = drawn.convertFromPixel({ gridIndex: 0 }, [x, y]) as number[] | number;
      return Math.round(Array.isArray(value) ? Number(value[0]) : Number(value));
    };
    const zr = drawn.getZr();
    const down = (event: { offsetX: number; offsetY: number }) => {
      if (!asking.current || !canAsk() || !drawn.containPixel({ gridIndex: 0 }, [event.offsetX, event.offsetY])) return;
      start = { x: event.offsetX, index: indexAt(event.offsetX, event.offsetY) };
      setStretch(undefined);
    };
    const move = (event: { offsetX: number; offsetY: number }) => {
      if (!start || Math.abs(event.offsetX - start.x) < 8) return;
      const index = indexAt(event.offsetX, event.offsetY);
      setStretch({ left: Math.min(start.x, event.offsetX), right: Math.max(start.x, event.offsetX), from: Math.min(start.index, index), to: Math.max(start.index, index), dragging: true });
    };
    const up = () => {
      start = undefined;
      setStretch((previous) => (previous && previous.to > previous.from ? { ...previous, dragging: false } : undefined));
    };
    const picked = (event: { componentType?: string; name?: string; dataIndex?: number }) => picking.current?.({ componentType: event.componentType ?? "", name: event.name ?? "", dataIndex: event.dataIndex ?? -1 });
    drawn.on("click", picked as never);
    zr.on("mousedown", down);
    zr.on("mousemove", move);
    zr.on("mouseup", up);
    zr.on("globalout", up);
    return () => {
      drawn.off("click", picked as never);
      zr.off("mousedown", down);
      zr.off("mousemove", move);
      zr.off("mouseup", up);
      zr.off("globalout", up);
      resize.disconnect();
      drawn.dispose();
      chart.current = undefined;
    };
  }, [near, engine]);
  useEffect(() => {
    if (!chart.current) return;
    // A refresh or an appearance change updates in place, without replaying the original data's entrance.
    // Re-apply theme-reactive text/grid/tooltip colors so Light/Dark switch never leaves stale canvas colors.
    const color = roles();
    const themed: EChartsOption = {
      ...option,
      textStyle: { ...(typeof option.textStyle === "object" ? option.textStyle : {}), color: color.muted },
      tooltip: Array.isArray(option.tooltip)
        ? option.tooltip
        : option.tooltip
          ? { ...option.tooltip, backgroundColor: color.surface, borderColor: color.grid, textStyle: { ...(option.tooltip.textStyle ?? {}), color: color.text } }
          : undefined,
    };
    chart.current.setOption(painted.current ? { ...keepWindow(themed), animation: false } : themed, { replaceMerge: ["series"] });
    painted.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [near, engine, shown, themeKey]);
  const revealed = JSON.stringify(reveal ?? null);
  useEffect(() => {
    if (!chart.current || !reveal || !painted.current) return;
    chart.current.dispatchAction({ type: "dataZoom", dataZoomIndex: 0, startValue: reveal.from, endValue: reveal.to });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [near, engine, revealed]);
  useEffect(() => {
    if (!stretch || stretch.dragging) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setStretch(undefined); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [stretch]);
  return <div className="chart-frame" style={{ height }}>
    <div ref={element} className="chart" style={{ height: "100%" }} role="img" aria-label={label} aria-busy={near && !engine && loading} />
    {stretch ? <div className="chart-stretch" style={{ left: stretch.left, width: stretch.right - stretch.left }} aria-hidden="true" /> : null}
    {stretch && !stretch.dragging && askStretch ? <button type="button" className="ask-about chart-stretch-ask" style={{ left: (stretch.left + stretch.right) / 2 }} onClick={() => { askStretch(stretch.from, stretch.to); setStretch(undefined); }}>
      <Icon name="chat" size={13} /> {ui.chart.askStretch}
    </button> : null}
    {near && !engine ? <div className="chart-load-feedback" role="status">
      {error ? <><span>{ui.chart.couldNotLoad}</span><button className="button secondary small" disabled={loading} onClick={() => void loadChartRuntime().catch(() => undefined)}>{loading ? ui.chart.retrying : ui.chart.retry}</button><details className="more"><summary>{ui.chart.errorDetails}</summary><ErrorNote error={error} /></details></> : (
        <div className="chart-skeleton" aria-label={ui.chart.loading}>
          <div className="chart-skeleton-grid"><span /><span /><span /><span /></div>
          <svg className="chart-skeleton-wave" viewBox="0 0 400 120" preserveAspectRatio="none" aria-hidden="true">
            <path d="M0 92 C 55 86, 85 58, 140 66 C 195 74, 240 36, 295 44 C 340 50, 370 24, 400 28" />
          </svg>
        </div>
      )}
    </div> : null}
  </div>;
}

/** A chart read as a figure: what it plots, then its basis and the span of dates it shows. */
export function Figure({ title, note, children }: { title: string; note?: string | undefined; children: ReactNode }) {
  return <figure className="figure">
    <figcaption><span className="figure-title">{title}</span>{note ? <span className="figure-note">{note}</span> : null}</figcaption>
    {children}
  </figure>;
}

/** A second panel of the same figure, sharing its dates (a drawdown under its growth curve). */
export function FigurePanel({ label }: { label: string }) {
  return <div className="figure-panel">{label}</div>;
}
