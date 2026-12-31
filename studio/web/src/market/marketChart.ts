// A symbol's daily chart (platform design §168): candles and volume on the chosen price basis, 20- and 60-day averages, the
// sessions outside the index, suspended or under ST shaded, and, with a run, its holding periods (each labelled with its
// P&L after fees), each fill as a marker and its weight in the portfolio. Built from the host's figures only; colours
// come from the page so the user's up/down choice holds. Kept free of JSX so it can be tested on its own.
import type { EChartsOption } from "echarts";
import { longDay } from "../ui/dates.ts";
import { number, percent, signed, signedAmount, signedCompact } from "../ui/numbers.ts";
import { type Bar, type Basis, type Fill, type Holding, movingAverage, stretches } from "./marketData.ts";
import { report as catalog } from "../i18n/report.ts";

const copy = catalog.chart;

/** Canvas colours: plain hex or rgba, since the canvas does not resolve CSS functions such as color-mix. `held` tints a
 * holding period. */
export type Palette = { rise: string; fall: string; text: string; muted: string; grid: string; surface: string; accent: string; held: string; quiet: string; fontFamily: string };

/** The run's window on these bars: its own, or the bars' span when the receipt states none. */
const windowOf = (dates: readonly string[], holding: Holding): [string, string] => holding.window ?? [dates[0]!, dates.at(-1)!];

/** The dates the chart opens on: with a run, the stretch the symbol was held with a month either side (the run's
 * window when it never was); otherwise the last year of bars. The slider below reaches the rest. */
export function openingWindow(dates: readonly string[], holding?: Holding): [string, string] {
  if (!dates.length) return ["", ""];
  if (holding) {
    const [start, end] = windowOf(dates, holding);
    const from = holding.periods[0]?.entry ?? start, to = holding.periods.length ? holding.periods.at(-1)!.exit ?? end : end;
    const firstAt = Math.max(0, dates.findIndex((date) => date >= from) - 20);
    const lastAt = dates.findLastIndex((date) => date <= to);
    return [dates[firstAt]!, dates[Math.min(dates.length - 1, lastAt >= 0 ? lastAt + 20 : dates.length - 1)]!];
  }
  return [dates[Math.max(0, dates.length - 250)]!, dates.at(-1)!];
}

/** A fill as its marker says it: side, shares and price as quoted, or adjusted units without that day's factor. */
export const fillLine = (fill: Fill) => copy.fill(fill.side === "buy" ? copy.bought : copy.sold, fill.traded ? copy.sharesAt(number(fill.traded.quantity, 0), number(fill.traded.price, 2)) : copy.unitsAt(number(fill.adjusted.quantity, 2), number(fill.adjusted.price, 2)), fill.date);

/** A session's states as words, only those that hold. */
export const stateWords = (bar: Bar) => [bar.member === false ? copy.notInIndex : "", bar.tradable === false ? copy.suspended : "", bar.st ? "ST" : ""].filter(Boolean);

type AxisParam = { dataIndex: number };

export function marketChart(bars: readonly Bar[], basis: Basis, palette: Palette, holding?: Holding, focus?: string): EChartsOption {
  const dates = bars.map((bar) => bar.date);
  const left = 64, right = 72;
  const grids = holding
    ? [{ top: 40, left, right, height: "50%" }, { left, right, top: "63%", height: "9%" }, { left, right, top: "76%", height: "10%" }]
    : [{ top: 40, left, right, height: "60%" }, { left, right, top: "75%", height: "12%" }];
  const indexes = grids.map((_, index) => index);
  const axis = (gridIndex: number, labels: boolean) => ({ type: "category" as const, data: dates, gridIndex, boundaryGap: true, axisLine: { lineStyle: { color: palette.grid } }, axisTick: { show: false }, axisLabel: { show: labels, color: palette.muted, fontSize: 11, hideOverlap: true } });
  const value = (gridIndex: number, extra: object = {}) => ({ type: "value" as const, gridIndex, scale: true, splitLine: { lineStyle: { color: palette.grid, type: [3, 4] as number[] } }, axisLabel: { color: palette.muted, fontSize: 11 }, ...extra });
  const byDate = new Map(bars.map((bar, index) => [bar.date, index]));
  const priceOf = (date: string, side: Fill["side"]) => {
    const bar = bars[byDate.get(date) ?? -1];
    const at = bar ? (side === "buy" ? bar[basis].low : bar[basis].high) : null;
    return at === null || at === undefined ? undefined : side === "buy" ? at * 0.985 : at * 1.015;
  };
  const outside = stretches(bars, (bar) => bar.member === false);
  const suspended = stretches(bars, (bar) => bar.tradable === false);
  const st = stretches(bars, (bar) => bar.st === true);
  const [startValue, endValue] = openingWindow(dates, holding);
  const window = holding ? windowOf(dates, holding) : undefined;
  const lastWindowDay = window ? dates.findLast((date) => date <= window[1]) ?? dates.at(-1)! : undefined;
  const band = (from: string, to: string, name: string, color: string, labelColor: string, pill = false) => [{
    xAxis: from,
    name,
    itemStyle: { color },
    label: {
      show: Boolean(name),
      position: "insideTop" as const,
      color: labelColor,
      fontSize: 10,
      fontWeight: 600,
      distance: 4,
      ...(pill ? {
        backgroundColor: palette.surface,
        borderColor: palette.grid,
        borderWidth: 1,
        borderRadius: 4,
        padding: [2, 5],
      } : {}),
    },
  }, { xAxis: to }];
  const weights = holding ? new Map(holding.weights.map((row) => [row.date, row.weight])) : undefined;
  const periodAt = (date: string) => holding?.periods.find((period) => period.entry <= date && date < (period.exit ?? "9999"));
  const tooltip = (params: AxisParam | AxisParam[]) => {
    const index = (Array.isArray(params) ? params[0] : params)?.dataIndex ?? -1;
    const bar = bars[index];
    if (!bar) return "";
    const day = bar[basis], previous = bars[index - 1]?.[basis].close;
    const change = day.close !== null && previous ? day.close / previous - 1 : null;
    const cell = (label: string, text: string, tone = "") => `<span style="color:${palette.muted}">${label}</span><span style="text-align:right;font-variant-numeric:tabular-nums${tone ? `;color:${tone}` : ""}">${text}</span>`;
    const period = periodAt(bar.date), weight = weights?.get(bar.date);
    const rows = [
      cell(copy.open, number(day.open, 2)), cell(copy.high, number(day.high, 2)), cell(copy.low, number(day.low, 2)), cell(copy.close, number(day.close, 2)),
      cell(copy.change, signed(change), change === null ? "" : change >= 0 ? palette.rise : palette.fall),
      cell(copy.volume, number(day.volume, 0)),
      ...(holding ? [cell(copy.weight, weight ? percent(weight) : copy.notHeld)] : []),
      ...(period ? [cell(copy.itsPeriod, signedAmount(period.pnl), period.pnl >= 0 ? palette.rise : palette.fall)] : []),
    ];
    const states = stateWords(bar);
    return `<div style="min-width:180px"><strong>${longDay(bar.date)}</strong>`
      + `<div style="display:grid;grid-template-columns:auto auto;gap:2px 16px;margin-top:6px">${rows.join("")}</div>`
      + (states.length ? `<div style="margin-top:6px;color:${palette.muted}">${states.join(" · ")}</div>` : "") + "</div>";
  };
  return {
    animation: false,
    textStyle: { fontFamily: palette.fontFamily, color: palette.muted },
    legend: { top: 0, icon: "roundRect", itemWidth: 14, itemHeight: 3, textStyle: { color: palette.muted }, data: [copy.price, copy.average20, copy.average60, ...(holding ? [copy.weightSeries] : [])] },
    grid: grids,
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    tooltip: { trigger: "axis", axisPointer: { type: "cross", lineStyle: { color: palette.muted, type: "dashed" } }, backgroundColor: palette.surface, borderColor: palette.grid, textStyle: { color: palette.text, fontSize: 12 }, confine: true, formatter: tooltip as never },
    dataZoom: [
      { type: "inside", xAxisIndex: indexes, startValue, endValue },
      { type: "slider", xAxisIndex: indexes, startValue, endValue, bottom: 6, height: 20, borderColor: palette.grid, textStyle: { color: palette.muted, fontSize: 10 } },
    ],
    xAxis: grids.map((_, index) => axis(index, index === grids.length - 1)),
    yAxis: [
      value(0, {
        max: (bounds: { max: number; min: number }) => {
          const span = Math.max(bounds.max - bounds.min, Math.abs(bounds.max) * 0.05, 0.5);
          return Number((bounds.max + span * 0.18).toFixed(4));
        },
      }),
      value(1, { splitNumber: 2, axisLabel: { show: false } }),
      ...(holding ? [value(2, { scale: false, min: 0, splitNumber: 2, axisLabel: { color: palette.muted, fontSize: 10, formatter: (v: number) => `${Math.round(v * 100)}%` } })] : []),
    ],
    series: [
      {
        name: copy.price,
        type: "candlestick",
        data: bars.map((bar) => [bar[basis].open, bar[basis].close, bar[basis].low, bar[basis].high].map((price) => price ?? "-")),
        itemStyle: { color: palette.rise, color0: palette.fall, borderColor: palette.rise, borderColor0: palette.fall },
        markArea: {
          silent: true,
          data: [
            ...outside.map(([from, to]) => band(from, to, copy.notInIndex, palette.quiet, palette.muted)),
            ...suspended.map(([from, to]) => band(from, to, "", palette.quiet, palette.muted)),
            ...st.map(([from, to]) => band(from, to, "ST", palette.quiet, palette.muted)),
            // Each holding period carries its P&L after fees on a high-contrast surface pill in the top headroom strip.
            ...(holding?.periods ?? []).map((period) => band(period.entry, period.exit ?? lastWindowDay!, signedCompact(period.pnl), palette.held, period.pnl >= 0 ? palette.rise : palette.fall, true)),
          ] as never,
        },
        markPoint: holding ? {
          data: holding.fills.flatMap((fill, index) => {
            const at = priceOf(fill.date, fill.side);
            return at === undefined ? [] : [{ name: String(index), coord: [fill.date, at], value: fill.side, symbol: "triangle", symbolSize: 13, symbolRotate: fill.side === "buy" ? 0 : 180, itemStyle: { color: fill.side === "buy" ? palette.rise : palette.fall, borderColor: palette.surface, borderWidth: 1 }, label: { show: false }, tooltip: { formatter: fillLine(fill) } }];
          }),
        } : undefined,
        markLine: {
          symbol: "none",
          silent: true,
          lineStyle: { color: palette.muted, type: "dashed", width: 1 },
          label: { color: palette.muted, fontSize: 11, formatter: "{b}" },
          data: [
            ...(window ? [{ name: holding?.split === "track" ? copy.recordStarts : copy.runStarts, xAxis: dates.find((date) => date >= window[0]) }] : []),
            ...(focus ? [{ name: "", xAxis: focus, lineStyle: { color: palette.accent, type: "solid" as const, width: 1.5 } }] : []),
          ].filter((mark) => mark.xAxis) as never,
        },
      },
      { name: copy.average20, type: "line", data: movingAverage(bars, basis, 20), symbol: "none", lineStyle: { width: 1.25, color: palette.accent, opacity: 0.8 }, itemStyle: { color: palette.accent } },
      { name: copy.average60, type: "line", data: movingAverage(bars, basis, 60), symbol: "none", lineStyle: { width: 1.25, color: palette.muted, opacity: 0.7 }, itemStyle: { color: palette.muted } },
      { name: copy.volume, type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: bars.map((bar) => ({ value: bar[basis].volume ?? "-", itemStyle: { color: (bar[basis].close ?? 0) >= (bar[basis].open ?? 0) ? palette.rise : palette.fall, opacity: 0.45 } })) },
      ...(holding && window ? [{
        name: copy.weightSeries,
        type: "line" as const,
        xAxisIndex: 2,
        yAxisIndex: 2,
        step: "end" as const,
        data: dates.map((date) => weights!.get(date) ?? (date >= window[0] && date <= window[1] ? 0 : null)),
        symbol: "none",
        lineStyle: { width: 1.25, color: palette.accent },
        itemStyle: { color: palette.accent },
        areaStyle: { color: palette.accent, opacity: 0.18 },
      }] : []),
    ],
  };
}

/** The data indexes to show around a fill or a holding period, `room` sessions either side, within the bars. */
export function around(dates: readonly string[], from: string, to: string | null, room: number): { from: number; to: number } {
  const first = dates.findIndex((date) => date >= from), last = to ? dates.findLastIndex((date) => date <= to) : dates.length - 1;
  return { from: Math.max(0, (first < 0 ? 0 : first) - room), to: Math.min(dates.length - 1, (last < 0 ? dates.length - 1 : last) + room) };
}

/** A stretch of the chart the reader dragged across, as words for the page's assistant (§158): its sessions, first and
 * last close on the basis shown and the change between them (the only arithmetic), its high and low, and, with a run,
 * the fills and holding periods inside it as the host recorded them. */
export function stretchQuote(bars: readonly Bar[], basis: Basis, from: number, to: number, symbol: string, holding?: Holding): string {
  const last = bars.length - 1;
  const lo = Math.max(0, Math.min(from, to, last)), hi = Math.min(last, Math.max(from, to, 0));
  const inside = bars.slice(lo, hi + 1), a = inside[0]!, b = inside.at(-1)!;
  const closes = inside.flatMap((bar) => (bar[basis].close === null ? [] : [bar[basis].close!]));
  const highs = inside.flatMap((bar) => (bar[basis].high === null ? [] : [bar[basis].high!])), lows = inside.flatMap((bar) => (bar[basis].low === null ? [] : [bar[basis].low!]));
  const first = closes[0], final = closes.at(-1);
  const words = [copy.quote(copy.quoteHead(symbol, a.date, b.date, inside.length), copy.quoteBasis[basis], number(first, 2), number(final, 2), first && final ? copy.quoteChange(signed(final / first - 1)) : "", number(highs.length ? Math.max(...highs) : null, 2), number(lows.length ? Math.min(...lows) : null, 2))];
  if (holding) {
    const fills = holding.fills.filter((fill) => fill.date >= a.date && fill.date <= b.date);
    const periods = holding.periods.filter((period) => period.entry <= b.date && (period.exit ?? "9999") >= a.date);
    words.push(fills.length ? copy.quoteFills(fills.map(fillLine).join(catalog.joins.list)) : copy.quoteNoTrade);
    if (periods.length) words.push(copy.quotePeriods(periods.map((period) => copy.quotePeriod(period.entry, period.exit ?? copy.stillHeld, signedAmount(period.pnl))).join(catalog.joins.list)));
  }
  return words.join(" ");
}
