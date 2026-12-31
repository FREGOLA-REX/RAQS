import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exposure, Rebalance } from "../web/src/market/marketData.ts";
import { averageChart, churnChart, type PortfolioPalette, quarterChart, SECTOR_COLOURS } from "../web/src/strategies/portfolioChart.ts";
import { averageShares, cadence, howItInvests, quarterlyShares, sectorOf } from "../web/src/strategies/sectors.ts";

// Shapes as platform §187 answers them: each session's portfolio, and the industries' shares of the account, one row
// per session aligned to the names (CSRC divisions as the source names them).
const exposure: Exposure = {
  run: "run-1", split: "track", dataset: "data-1", window: ["2024-03-29", "2024-04-02"], start_equity: 1_000_000,
  days: [
    { date: "2024-03-29", holdings: 0, cash_weight: 1, top_weight: 0, top5_weight: 0 },
    { date: "2024-04-01", holdings: 3, cash_weight: 0.1, top_weight: 0.4, top5_weight: 0.9 },
    { date: "2024-04-02", holdings: 2, cash_weight: 0.3, top_weight: 0.5, top5_weight: 0.7 },
  ],
  industries: { basis: "Each stock's industry (the current classification)", names: ["J66货币金融服务", "J68保险业", "C15酒、饮料和精制茶制造业", "Unknown"], weights: [[0, 0, 0, 0], [0.4, 0.3, 0.2, 0], [0.5, 0, 0.2, 0]] },
};
const name = (symbol: string) => ({ symbol, notional: 100, target_weight: 0.1, filled: "full" as const });
const rebalance = (date: string, entered: number, exited: number, cost: number): Rebalance => ({ date, entered: Array.from({ length: entered }, (_, i) => name(`IN${i}`)), exited: Array.from({ length: exited }, (_, i) => name(`OUT${i}`)), added: [], trimmed: [], unscheduled: [], turnover: (entered + exited) / 10, cost, holdings_after: 10 });
const palette: PortfolioPalette = { text: "#111", muted: "#555", grid: "#eee", surface: "#fff", rise: "#1a7f37", fall: "#c62828", cash: "#ddd", sectors: SECTOR_COLOURS.light, fontFamily: "system-ui" };

test("CSRC divisions group into broad sectors by their code", () => {
  assert.equal(sectorOf("J66货币金融服务"), "Financials");
  assert.equal(sectorOf("C39计算机、通信和其他电子设备制造业"), "Technology & telecom");
  assert.equal(sectorOf("C15酒、饮料和精制茶制造业"), "Consumer");
  assert.equal(sectorOf("M73研究和试验发展"), "Health care");
  assert.equal(sectorOf("B06煤炭开采和洗选业"), "Energy");
  assert.equal(sectorOf("Unknown"), "Other");
});

test("shares average over the invested sessions only, by sector and by quarter, with cash making the whole", () => {
  const average = averageShares(exposure);
  assert.deepEqual(average.map((row) => [row.label, Number(row.share.toFixed(3))]), [["Financials", 0.6], ["Consumer", 0.2], ["Cash", 0.2]], "the first session, all cash before any trade, is left out, and so is a sector never held");
  const quarterly = quarterlyShares(exposure);
  assert.deepEqual(quarterly.quarters, ["2024 Q2"]);
  assert.deepEqual(quarterly.sectors, ["Financials", "Consumer", "Other"]);
  assert.equal(Number((quarterly.shares.reduce((sum, series) => sum + series[0]!, 0) + quarterly.cash[0]!).toFixed(6)), 1);
});

test("how it invests reads typical values, and a gap in sessions reads as a cadence", () => {
  const days = Array.from({ length: 61 }, (_, i) => ({ date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10), holdings: 10, cash_weight: 0.02, top_weight: 0.1, top5_weight: 0.5 }));
  const long: Exposure = { ...exposure, days, industries: { ...exposure.industries, weights: days.map(() => [0.98, 0, 0, 0]) } };
  const facts = howItInvests(long, [rebalance(days[0]!.date, 10, 0, 500), rebalance(days[20]!.date, 7, 7, 2000), rebalance(days[40]!.date, 8, 8, 2200), rebalance(days[60]!.date, 6, 6, 1800)]);
  assert.deepEqual([facts.holdings, facts.rebalances, facts.every, facts.entered, facts.exited, facts.fees, facts.feesEach], [10, 4, 20, 7.5, 6.5, 6500, 1900]);
  assert.deepEqual([cadence(5), cadence(20), cadence(60), cadence(0)], ["about weekly", "about monthly", "about quarterly", ""]);
});

test("the charts: sector bars largest first with cash last, quarters stacked to the whole, names in above and out below", () => {
  const bars = averageChart(averageShares(exposure), palette) as { yAxis: { data: string[] }; series: { data: { itemStyle: { color: string } }[] }[] };
  assert.deepEqual(bars.yAxis.data, ["Financials", "Consumer", "Cash"]);
  assert.equal(bars.series[0]!.data[0]!.itemStyle.color, SECTOR_COLOURS.light.Financials);
  const quarters = quarterChart(quarterlyShares(exposure), palette) as { series: { name: string; stack: string }[] };
  assert.deepEqual(quarters.series.map((series) => series.name), ["Financials", "Consumer", "Other", "Cash"]);
  assert.ok(quarters.series.every((series) => series.stack === "account"));
  const churn = churnChart([rebalance("2024-05-01", 7, 6, 2000), rebalance("2024-04-01", 10, 0, 500)], palette) as { xAxis: { data: string[] }; series: { data: number[] }[] };
  assert.deepEqual(churn.xAxis.data, ["2024-04-01", "2024-05-01"], "oldest first");
  assert.deepEqual(churn.series.map((series) => series.data), [[10, 7], [-0, -6]]);
});
