// A strategy's figures as researchers read them. `FiguresTable` lines periods or versions up in one table (after-cost
// return, the same against its benchmark and what the benchmark did, Sharpe, maximum drawdown, the days
// covered), so numbers that belong together are read across a row and compared down a column. `Timeline` places the
// periods behind those figures on one time axis, so a reader sees at once which days each set of figures covers and
// which of them the strategy was searched on.

import type { DefaultLabelFormatterCallbackParams, EChartsOption } from "echarts";
import { areaFill, base, roles } from "../ui/Chart.tsx";
import { cssColor } from "../ui/appearance.ts";
import { day } from "../ui/dates.ts";
import { TableViewport } from "../ui/kit.tsx";
import { number, percent, signed } from "../ui/numbers.ts";
import { Term } from "../ui/Term.tsx";
import { TERMS } from "../ui/terms.ts";
import { localeTag } from "../i18n/locale.ts";
import { strategies as copy } from "../i18n/strategies.ts";

export type Figures = { net_return: number | null; sharpe: number | null; max_drawdown: number | null; trading_days: number | null; benchmark_return: number | null; excess_return: number | null };

export const span = (window: [string, string]) => `${day(window[0])} – ${day(window[1])}`;
export const tone = (value: number | null | undefined) => (value == null || !Number.isFinite(value) || value === 0 ? "" : value > 0 ? "rise" : "fall");

export type FigureRow = {
  label: string;
  /** The days the figures cover, under the label; left out when the table's caption already says it. */
  window?: [string, string];
  figures?: Figures | null;
  /** What stands in for figures not there yet, such as a holdout never checked. */
  note?: string;
};

export function FiguresTable({ rows, caption, showNote = false }: { rows: FigureRow[]; caption?: string; showNote?: boolean }) {
  // With no figures yet, what stands in for them is all there is to read: no columns, no note on how they compare.
  if (!rows.some((row) => row.figures)) {
    return (
      <div className="figures">
        {caption ? <div className="figures-caption">{caption}</div> : null}
        {rows.map((row) => <div key={row.label} className="faint">{rows.length > 1 ? `${row.label}: ` : ""}{row.note}</div>)}
      </div>
    );
  }
  return (
    <div className="figures">
      {caption ? <div className="figures-caption">{caption}</div> : null}
      <TableViewport label={caption ?? copy.figures.tableLabel}>
        <table className="figures-table">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{copy.figures.period}</span>
              </th>
              <th scope="col">{copy.shared.return}</th>
              <th scope="col"><Term name="relative_return">{copy.shared.againstBenchmark}</Term></th>
              <th scope="col">{copy.shared.benchmark}</th>
              <th scope="col"><Term name="sharpe">{copy.shared.sharpe}</Term></th>
              <th scope="col"><Term name="max_drawdown">{copy.shared.maxDrawdown}</Term></th>
              <th scope="col">{copy.shared.days}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">
                  <span className="figures-label">{row.label}</span>
                  {row.window ? <span className="figures-window">{span(row.window)}</span> : null}
                </th>
                {row.figures ? (
                  <>
                    <td className={`figures-lead ${tone(row.figures.net_return)}`}>{signed(row.figures.net_return)}</td>
                    <td className={tone(row.figures.excess_return)}>{signed(row.figures.excess_return)}</td>
                    <td>{signed(row.figures.benchmark_return)}</td>
                    <td>{number(row.figures.sharpe, 2)}</td>
                    <td>{signed(row.figures.max_drawdown)}</td>
                    <td>{row.figures.trading_days ?? "—"}</td>
                  </>
                ) : (
                  <td colSpan={6} className="figures-note">
                    {row.note ?? ""}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </TableViewport>
      {showNote ? <div className="faint">{TERMS.relative_return}</div> : null}
    </div>
  );
}

export type Lane = {
  /** The heading the lane sits under, such as the version its figures belong to. */
  group?: string;
  label: string;
  window: [string, string];
  /** Search, later evaluation, or reserved without a result for this version. Independence needs separate evidence. */
  kind: "searched" | "evaluation" | "held";
};

const LEGEND: Record<Lane["kind"], string> = copy.figures.legend;
const time = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00`).getTime();
const named = (value: number) => new Date(value).toLocaleDateString(localeTag, { month: "short", day: "numeric", year: "numeric" });

export function Timeline({ lanes }: { lanes: Lane[] }) {
  if (!lanes.length) return null;
  const start = Math.min(...lanes.map((lane) => time(lane.window[0])));
  const end = Math.max(...lanes.map((lane) => time(lane.window[1])));
  const width = Math.max(end - start, 86_400_000);
  const at = (value: number) => ((value - start) / width) * 100;
  // A tick at each new year inside the span; a span within one year is named by its ends alone.
  const years: number[] = [];
  for (let year = new Date(start).getFullYear() + 1; year <= new Date(end).getFullYear(); year++) years.push(year);
  const kinds = [...new Set(lanes.map((lane) => lane.kind))];
  return (
    <div className="timeline" role="img" aria-label={lanes.map((lane) => `${lane.group ? `${lane.group}, ` : ""}${lane.label}: ${span(lane.window)}, ${LEGEND[lane.kind].toLowerCase()}`).join("; ")}>
      {lanes.map((lane, index) => (
        <div key={`${lane.group}/${lane.label}`} className="timeline-lane">
          {lane.group && lane.group !== lanes[index - 1]?.group ? <span className="timeline-group">{lane.group}</span> : null}
          <span className="timeline-label">{lane.label}</span>
          <span className="timeline-track">
            {years.map((year) => (
              <span key={year} className="timeline-grid" style={{ left: `${at(new Date(year, 0, 1).getTime())}%` }} />
            ))}
            <span
              className={`timeline-bar ${lane.kind}`}
              title={`${span(lane.window)} · ${LEGEND[lane.kind]}`}
              style={{ left: `${at(time(lane.window[0]))}%`, width: `max(4px, ${at(time(lane.window[1])) - at(time(lane.window[0]))}%)` }}
            />
          </span>
        </div>
      ))}
      <div className="timeline-lane timeline-axis">
        <span className="timeline-label" />
        <span className="timeline-track">
          {years.length ? (
            years.map((year) => (
              <span key={year} className="timeline-tick" style={{ left: `${at(new Date(year, 0, 1).getTime())}%` }}>
                {year}
              </span>
            ))
          ) : (
            <>
              <span className="timeline-tick" style={{ left: 0, transform: "none" }}>{named(start)}</span>
              <span className="timeline-tick" style={{ right: 0, left: "auto", transform: "none" }}>{named(end)}</span>
            </>
          )}
        </span>
      </div>
      <div className="timeline-keys">
        {kinds.map((kind) => (
          <span key={kind} className="timeline-key">
            <span className={`timeline-swatch ${kind}`} />
            {LEGEND[kind]}
          </span>
        ))}
      </div>
    </div>
  );
}

export type RecordPoint = { date: string; strategy: number; benchmark: number };
export type RecordMark = { date: string; label: string };

/** A strategy's record as a chart (platform design §167): its account and the benchmark as multiples of where they
 * started. The days its choice saw sit on a quiet band and the days after on the strategy's own, its line strong there;
 * each line is labelled with where it ended; and a panel under it shares the dates and shows how far ahead of the
 * benchmark it stood, (1 + strategy) ÷ (1 + benchmark) − 1, the page's own definition. Marks such as where selection
 * stopped seeing data fall on the first charted day on or after their date, since a long record is charted on evenly
 * spaced days. */
export function recordChart(points: RecordPoint[], marks: RecordMark[], cutoff?: string, outOfSampleDays?: number): EChartsOption {
  const color = roles();
  const option = base();
  const dates = points.map((point) => point.date);
  const placed = marks
    .map((mark) => ({ ...mark, at: dates.find((value) => value >= mark.date) }))
    .filter((mark): mark is RecordMark & { at: string } => !!mark.at);
  const first = cutoff ? dates.findIndex((value) => value.slice(0, 10) > cutoff.slice(0, 10)) : -1;
  const split = first > 0 ? first - 1 : -1;
  const rise = cssColor("--rise", color.positive), fall = color.negative;
  const relative = points.map((point) => (point.benchmark ? point.strategy / point.benchmark - 1 : null));
  const lastRelative = relative.at(-1) ?? null;
  const earlySlice = relative.slice(0, Math.max(1, Math.ceil(relative.length * 0.25))).filter((v): v is number => v != null);
  const earlyAboveZero = earlySlice.length > 0 && earlySlice.reduce((sum, v) => sum + v, 0) >= 0;
  const levelLabelBg = cssColor("--surface-solid", cssColor("--surface", "#ffffff"));
  const band = (from: string, to: string, name: string, fill: string, labelColor: string) => [{ xAxis: from, name, itemStyle: { color: fill }, label: { show: true, position: "insideTopLeft" as const, color: labelColor, fontSize: 11, fontWeight: 600, distance: 8, formatter: "{b}" } }, { xAxis: to }];
  const axis = option.xAxis as object, value = option.yAxis as object;
  // Each line labelled at its end with where it finished, as a multiple of its start.
  const ended = (labelColor: string, weight: number) => ({ show: true, color: labelColor, fontWeight: weight, formatter: (p: DefaultLabelFormatterCallbackParams) => `${Number(p.value).toFixed(2)}×` });
  const words = copy.record;
  return {
    ...option,
    legend: { top: 0, icon: "roundRect", itemWidth: 14, itemHeight: 3, textStyle: { color: color.muted }, data: [words.strategy, copy.shared.benchmark, words.aheadOf, words.behindOf] },
    grid: [{ ...(option.grid as object), top: 40, bottom: 176, right: 96 }, { ...(option.grid as object), top: undefined, height: 104, bottom: 32, right: 96 }],
    axisPointer: { link: [{ xAxisIndex: "all" }] },
    xAxis: [{ ...axis, data: dates, gridIndex: 0, axisLabel: { show: false } }, { ...axis, data: dates, gridIndex: 1 }],
    yAxis: [
      { ...value, gridIndex: 0, axisLabel: { color: color.muted, formatter: (v: number) => v.toFixed(2) } },
      { ...value, gridIndex: 1, scale: false, splitNumber: 3, name: words.versus, nameLocation: "end", nameGap: 8, nameTextStyle: { color: color.muted, fontSize: 11, fontWeight: 600, align: "left", padding: [0, 0, 0, -40] }, axisLabel: { color: color.muted, fontSize: 11, formatter: (v: number) => percent(v, 0) } },
    ],
    tooltip: { ...(option.tooltip as object), valueFormatter: (v) => (v == null ? "—" : (v as number).toFixed(3)) },
    series: [
      {
        name: words.strategy,
        type: "line",
        data: points.map((point, index) => (split < 0 || index <= split ? point.strategy : null)),
        symbol: "none",
        lineStyle: { width: split >= 0 ? 1.5 : 2, color: color.series1, opacity: split >= 0 ? 0.55 : 1 },
        itemStyle: { color: color.series1 },
        ...(split < 0 ? { areaStyle: areaFill(color.series1), endLabel: ended(color.series1, 600) } : {}),
        markArea: split >= 0 ? { silent: true, data: [band(dates[0]!, dates[split]!, copy.shared.inSample, cssColor("--fill-hover", "rgba(30,47,80,0.04)"), color.muted), band(dates[split]!, dates.at(-1)!, outOfSampleDays ? words.outOfSampleDays(outOfSampleDays) : copy.shared.outOfSample,cssColor("--accent-soft", "rgba(43,92,230,0.07)"), color.series1)] as never } : undefined,
        markLine: {
          symbol: "none",
          silent: true,
          lineStyle: { color: color.muted, type: "solid", width: 1 },
          // The band's edge already marks where the choice stopped seeing data; other marks label their foot, clear of the band's label.
          label: { color: color.muted, formatter: "{b}", position: split >= 0 ? "start" : "insideEndTop", fontSize: 11 },
          data: placed.filter((mark) => split < 0 || mark.at !== dates[split + 1] && mark.at !== dates[split]).map((mark) => ({ name: mark.label, xAxis: mark.at })),
        },
      },
      ...(split >= 0 ? [{
        name: words.strategy,
        type: "line" as const,
        data: points.map((point, index) => (index >= split ? point.strategy : null)),
        symbol: "none",
        lineStyle: { width: 2.25, color: color.series1 },
        itemStyle: { color: color.series1 },
        areaStyle: areaFill(color.series1),
        endLabel: ended(color.series1, 600),
      }] : []),
      { name: copy.shared.benchmark, type: "line", data: points.map((point) => point.benchmark), symbol: "none", lineStyle: { width: 1.5, color: color.muted, type: "dashed" }, itemStyle: { color: color.muted }, endLabel: ended(color.muted, 400) },
      // Ahead in the rise colour, behind in the fall colour, around a line at level; the end says where it finished, which
      // is the whole record's "Against benchmark".
      { name: words.aheadOf, type: "line", xAxisIndex: 1, yAxisIndex: 1, data: relative.map((v) => (v == null ? null : Math.max(v, 0))), symbol: "none", lineStyle: { width: 1, color: rise }, itemStyle: { color: rise }, areaStyle: { color: rise, opacity: 0.5 }, tooltip: { valueFormatter: (v) => percent(v as number) },
        markLine: { symbol: "none", silent: true, lineStyle: { color: color.muted, type: "dashed", width: 1 }, label: { color: color.muted, fontSize: 10, position: earlyAboveZero ? "insideStartBottom" : "insideStartTop", distance: 6, padding: [2, 5], borderRadius: 3, backgroundColor: levelLabelBg, formatter: words.level }, data: [{ yAxis: 0 }] },
        ...(lastRelative != null && lastRelative >= 0 ? { endLabel: { show: true, color: rise, fontWeight: 600, formatter: () => words.ahead(signed(lastRelative)) } } : {}) },
      { name: words.behindOf, type: "line", xAxisIndex: 1, yAxisIndex: 1, data: relative.map((v) => (v == null ? null : Math.min(v, 0))), symbol: "none", lineStyle: { width: 1, color: fall }, itemStyle: { color: fall }, areaStyle: { color: fall, opacity: 0.5 }, tooltip: { valueFormatter: (v) => percent(v as number) },
        ...(lastRelative != null && lastRelative < 0 ? { endLabel: { show: true, color: fall, fontWeight: 600, formatter: () => words.behind(signed(lastRelative)) } } : {}) },
    ],
  };
}
