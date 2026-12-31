// A strategy's portfolio charts (platform design §168, host §187), each answering one question on the portfolio's own
// axis, never on a price chart: where the money usually sits (average share by sector), how that moved (sector shares by
// quarter, stacked to the whole account), and how much each rebalance changed (names in above the line, names out
// below). Kept free of JSX so they can be tested on their own.
import type { EChartsOption } from "echarts";
import { number, percent } from "../ui/numbers.ts";
import type { Rebalance } from "../market/marketData.ts";
import { type quarterlyShares, type Sector, sectorName } from "./sectors.ts";
import { longDay } from "../ui/dates.ts";
import { strategies as copy } from "../i18n/strategies.ts";

/** Canvas colours (hex or rgba): text, grid, surface, rise and fall, cash, and one colour per sector. */
export type PortfolioPalette = { text: string; muted: string; grid: string; surface: string; rise: string; fall: string; cash: string; sectors: Record<Sector, string>; fontFamily: string };

export const SECTOR_COLOURS: Record<"light" | "dark", Record<Sector, string>> = {
  light: { Financials: "#2b5ce6", "Real estate": "#8a6be0", "Technology & telecom": "#1a9ec4", Consumer: "#eb6834", "Health care": "#1a9e77", Energy: "#5b4a3a", Materials: "#c99a06", Industrials: "#7d8c32", Utilities: "#c2409a", Other: "#a3adbf" },
  dark: { Financials: "#7fa6ff", "Real estate": "#b49cff", "Technology & telecom": "#5fc7e6", Consumer: "#ff9363", "Health care": "#4cc9a0", Energy: "#b39a82", Materials: "#f0c445", Industrials: "#b3c460", Utilities: "#e77cc6", Other: "#6b778c" },
};

const base = (palette: PortfolioPalette) => ({
  animation: false,
  textStyle: { fontFamily: palette.fontFamily, color: palette.muted },
  tooltip: { backgroundColor: palette.surface, borderColor: palette.grid, textStyle: { color: palette.text, fontSize: 12 }, confine: true },
});
const swatch = (colour: string) => `<i style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${colour}"></i>`;
const pair = (palette: PortfolioPalette, label: string, text: string, colour?: string) => `<span style="color:${palette.muted}">${colour ? swatch(colour) : ""}${label}</span><span style="text-align:right;font-variant-numeric:tabular-nums">${text}</span>`;
const grid = (rows: string[]) => `<div style="display:grid;grid-template-columns:auto auto;gap:2px 16px;margin-top:6px">${rows.join("")}</div>`;
const colourOf = (palette: PortfolioPalette, label: string) => (label === "Cash" ? palette.cash : palette.sectors[label as Sector] ?? palette.sectors.Other);

/** Where the money usually sits: each sector's average share of the account while invested, largest first, cash last. */
export function averageChart(rows: { label: string; share: number }[], palette: PortfolioPalette): EChartsOption {
  return {
    ...base(palette),
    grid: { top: 4, bottom: 4, left: 148, right: 64 },
    tooltip: { ...base(palette).tooltip, trigger: "item", formatter: ((item: { name: string; value: number }) => `<strong>${sectorName(item.name)}</strong><br/>${copy.chart.averageDay(percent(item.value))}`) as never },
    xAxis: { type: "value", max: Math.max(...rows.map((row) => row.share), 0.01), show: false },
    yAxis: { type: "category", inverse: true, data: rows.map((row) => sectorName(row.label)), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: palette.text, fontSize: 12 } },
    series: [{
      type: "bar", barWidth: 14, data: rows.map((row) => ({ value: row.share, name: row.label, itemStyle: { color: colourOf(palette, row.label), borderRadius: [0, 4, 4, 0] } })),
      label: { show: true, position: "right", color: palette.muted, fontSize: 11, formatter: ((item: { value: number }) => percent(item.value, 1)) as never },
    }],
  };
}

/** How it moved: each quarter's average share by sector, with cash, stacked to the whole account. */
export function quarterChart(quarterly: ReturnType<typeof quarterlyShares>, palette: PortfolioPalette): EChartsOption {
  // `key` is the sector's code, for its colour; `name` is what the reader sees.
  const series = [...quarterly.sectors.map((sector, at) => ({ key: sector as string, name: sectorName(sector), data: quarterly.shares[at]! })), { key: "Cash", name: sectorName("Cash"), data: quarterly.cash }];
  return {
    ...base(palette),
    legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: palette.muted, fontSize: 11 }, data: series.map((row) => row.name) },
    grid: { top: 44, bottom: 28, left: 44, right: 8 },
    tooltip: {
      ...base(palette).tooltip, trigger: "axis", axisPointer: { type: "shadow" },
      formatter: ((items: { dataIndex: number }[]) => {
        const at = items[0]?.dataIndex ?? 0;
        const rows = series.map((row) => ({ key: row.key, name: row.name, share: row.data[at] ?? 0 })).filter((row) => row.share > 0.0005).sort((a, b) => b.share - a.share);
        return `<strong>${quarterly.quarters[at]}</strong>${grid(rows.map((row) => pair(palette, row.name, percent(row.share, 1), colourOf(palette, row.key))))}`;
      }) as never,
    },
    xAxis: { type: "category", data: quarterly.quarters, axisLine: { lineStyle: { color: palette.grid } }, axisTick: { show: false }, axisLabel: { color: palette.muted, fontSize: 11, hideOverlap: true } },
    yAxis: { type: "value", min: 0, max: 1, splitNumber: 4, splitLine: { lineStyle: { color: palette.grid, type: [3, 4] } }, axisLabel: { color: palette.muted, fontSize: 11, formatter: (v: number) => `${Math.round(v * 100)}%` } },
    series: series.map((row) => ({ name: row.name, type: "bar" as const, stack: "account", barWidth: "62%", data: row.data, itemStyle: { color: colourOf(palette, row.key) } })),
  };
}

/** How much each rebalance changed: names that came in above the line, names that went out below, oldest first. */
export function churnChart(rebalances: readonly Rebalance[], palette: PortfolioPalette): EChartsOption {
  const rows = [...rebalances].sort((a, b) => a.date.localeCompare(b.date));
  const words = copy.chart;
  return {
    ...base(palette),
    legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: palette.muted, fontSize: 11 }, data: [words.namesIn, words.namesOut] },
    grid: { top: 36, bottom: 28, left: 36, right: 8 },
    tooltip: {
      ...base(palette).tooltip, trigger: "axis", axisPointer: { type: "shadow" },
      formatter: ((items: { dataIndex: number }[]) => {
        const row = rows[items[0]?.dataIndex ?? 0];
        if (!row) return "";
        return `<strong>${longDay(row.date)}</strong>`
          + grid([pair(palette, words.namesIn, number(row.entered.length, 0), palette.rise), pair(palette, words.namesOut, number(row.exited.length, 0), palette.fall), pair(palette, words.heldAfter, number(row.holdings_after, 0)), pair(palette, words.traded, words.ofAccount(percent(row.turnover, 0))), pair(palette, words.fees, number(row.cost, 0))]);
      }) as never,
    },
    xAxis: { type: "category", data: rows.map((row) => row.date), axisLine: { lineStyle: { color: palette.grid } }, axisTick: { show: false }, axisLabel: { color: palette.muted, fontSize: 11, hideOverlap: true } },
    yAxis: { type: "value", splitNumber: 4, splitLine: { lineStyle: { color: palette.grid, type: [3, 4] } }, axisLabel: { color: palette.muted, fontSize: 11, formatter: (v: number) => String(Math.abs(v)) } },
    series: [
      { name: words.namesIn, type: "bar", stack: "churn", data: rows.map((row) => row.entered.length), itemStyle: { color: palette.rise, borderRadius: [3, 3, 0, 0] } },
      { name: words.namesOut, type: "bar", stack: "churn", data: rows.map((row) => -row.exited.length), itemStyle: { color: palette.fall, borderRadius: [0, 0, 3, 3] } },
    ],
  };
}
