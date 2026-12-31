import assert from "node:assert/strict";
import { test } from "node:test";
import { type Bar, byContribution, type Holding, movingAverage, periodOf, placed, stretches } from "../web/src/market/marketData.ts";
import { around, fillLine, marketChart, openingWindow, type Palette, stateWords, stretchQuote } from "../web/src/market/marketChart.ts";

// Shapes as §186 answers them: traded = adjusted ÷ factor (2 here), states null before anything was recorded.
const bar = (date: string, close: number, flags: Partial<Bar> = {}): Bar => ({ date, adjusted: { open: close - 1, high: close + 1, low: close - 2, close, volume: 100 }, traded: { open: (close - 1) / 2, high: (close + 1) / 2, low: (close - 2) / 2, close: close / 2, volume: 200 }, factor: 2, member: true, tradable: true, st: false, ...flags });
const bars = [bar("2024-01-02", 10, { member: null, tradable: null, st: null }), bar("2024-01-03", 11, { member: false }), bar("2024-01-04", 12, { member: false, tradable: false }), bar("2024-01-05", 13), bar("2024-01-08", 14)];
const palette: Palette = { rise: "#1a7f37", fall: "#c62828", text: "#111", muted: "#555", grid: "#eee", surface: "#fff", accent: "#2b5ce6", held: "rgba(43,92,230,0.12)", quiet: "rgba(0,0,0,0.04)", fontFamily: "system-ui" };
const holding: Holding = {
  run: "run-1", split: "track", dataset: "data-1", window: ["2024-01-03", "2024-01-08"], start_equity: 1_000_000, symbol: "SH600000", basis: "Adjusted: …",
  fills: [
    { date: "2024-01-03", side: "buy", notional: 1100, fee: 1.1, adjusted: { price: 11, quantity: 100 }, traded: { price: 5.5, quantity: 200 } },
    { date: "2024-01-05", side: "sell", notional: 1300, fee: 1.3, adjusted: { price: 13, quantity: 100 }, traded: null },
  ],
  weights: [{ date: "2024-01-03", weight: 0.1 }, { date: "2024-01-04", weight: 0.11 }],
  periods: [{ entry: "2024-01-03", exit: "2024-01-05", gross: 200, fees: 2.4, pnl: 197.6, fills: ["2024-01-03", "2024-01-05"] }],
};

test("stretches and averages read the bars as given; an unknown state is not drawn as one", () => {
  assert.deepEqual(stretches(bars, (item) => item.member === false), [["2024-01-03", "2024-01-04"]]);
  assert.deepEqual(stretches(bars, (item) => item.tradable === false), [["2024-01-04", "2024-01-04"]]);
  assert.deepEqual(movingAverage(bars, "adjusted", 2), [null, 10.5, 11.5, 12.5, 13.5]);
  const gap = [bar("2024-01-02", 10), { ...bar("2024-01-03", 11), adjusted: { open: null, high: null, low: null, close: null, volume: null } }, bar("2024-01-04", 12), bar("2024-01-05", 14)];
  assert.deepEqual(movingAverage(gap, "adjusted", 2), [null, null, null, 13], "a missing close restarts the average");
  assert.deepEqual(stateWords(bars[0]!), []);
  assert.deepEqual(stateWords(bars[2]!), ["Not in the index", "Suspended"]);
});

test("the chart draws the chosen basis, and a run's fills sit on that basis's candles", () => {
  const plain = marketChart(bars, "adjusted", palette) as { series: { name: string; data: unknown[]; markPoint?: unknown }[] };
  assert.deepEqual(plain.series.map((series) => series.name), ["Price", "20-day average", "60-day average", "Volume"]);
  assert.deepEqual(plain.series[0]!.data[0], [9, 10, 8, 11]);
  const traded = marketChart(bars, "traded", palette, holding) as { series: { name: string; data: unknown[]; markPoint?: { data: { coord: [string, number]; symbolRotate: number }[] }; markArea?: { data: [{ name: string; label: { color: string } }, unknown][] } }[] };
  assert.deepEqual(traded.series.map((series) => series.name), ["Price", "20-day average", "60-day average", "Volume", "Weight in the portfolio"]);
  const marks = traded.series[0]!.markPoint!.data;
  assert.equal(marks.length, 2);
  assert.equal(marks[0]!.coord[1], 4.5 * 0.985, "a buy sits under that day's traded low");
  assert.equal(marks[1]!.symbolRotate, 180);
  assert.deepEqual(traded.series[4]!.data, [null, 0.1, 0.11, 0, 0], "inside the run a day without a weight holds none; outside it, nothing is drawn");
  const held = traded.series[0]!.markArea!.data.at(-1)![0];
  assert.equal(held.name, "+198", "a holding period is labelled with its P&L after fees, compact");
  assert.equal(held.label.color, palette.rise);
});

test("the chart opens on the run with a little before it; fills say what was traded and find their period", () => {
  const dates = bars.map((item) => item.date);
  assert.deepEqual(openingWindow(dates, holding), ["2024-01-02", "2024-01-08"], "the held stretch with room either side, within the bars");
  const long = Array.from({ length: 120 }, (_, index) => new Date(Date.UTC(2024, 0, 1 + index)).toISOString().slice(0, 10));
  const later = { ...holding, window: [long[0]!, long.at(-1)!] as [string, string], periods: [{ ...holding.periods[0]!, entry: long[60]!, exit: long[70]! }] };
  assert.deepEqual(openingWindow(long, later), [long[40], long[90]], "it opens on where the symbol was held, a month either side");
  assert.deepEqual(openingWindow(dates), ["2024-01-02", "2024-01-08"]);
  assert.equal(fillLine(holding.fills[0]!), "Bought 200 shares at 5.50 · 2024-01-03");
  assert.equal(fillLine(holding.fills[1]!), "Sold 100.00 adjusted units at 13.00 · 2024-01-05", "without that day's factor, the adjusted units");
  assert.equal(periodOf(holding.periods, holding.fills[1]!), holding.periods[0]);
});

test("holdings read biggest contribution first and sit on the run's window", () => {
  const row = (symbol: string, pnl: number) => ({ symbol, first_held: "2024-01-03", last_held: "2024-01-05", days_held: 3, periods: 1, pnl, share_of_start: pnl / 1e6 });
  assert.deepEqual(byContribution([row("A", 10), row("B", -30), row("C", 30)]).map((item) => item.symbol), ["C", "B", "A"]);
  const at = placed(["2024-01-01", "2024-01-11"], "2024-01-06", null);
  assert.deepEqual([at.left, at.width], [0.5, 0.5], "an open stretch runs to the window's end");
});

test("a stretch reads its sessions, closes and the run's trades inside it; a row reveals room around it", () => {
  const quote = stretchQuote(bars, "adjusted", 4, 1, "SH600000", holding);
  assert.equal(quote, "SH600000, 2024-01-03 to 2024-01-08 (4 sessions), adjusted prices: closed 11.00 then 14.00 (+27.27%); high 15.00, low 9.00. The run's fills here: Bought 200 shares at 5.50 · 2024-01-03; Sold 100.00 adjusted units at 13.00 · 2024-01-05. Holding periods touching it: 2024-01-03 to 2024-01-05, +197.60 after fees.");
  assert.equal(stretchQuote(bars, "traded", 0, 0, "SH600000"), "SH600000, 2024-01-02 to 2024-01-02 (1 session), traded prices: closed 5.00 then 5.00 (0.00%); high 5.50, low 4.00.");
  assert.deepEqual(around(bars.map((item) => item.date), "2024-01-04", "2024-01-04", 1), { from: 1, to: 3 });
  assert.deepEqual(around(bars.map((item) => item.date), "2024-01-03", null, 60), { from: 0, to: 4 }, "an open period runs to the last bar");
});
