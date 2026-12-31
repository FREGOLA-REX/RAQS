// Interactive sortable/filterable table (with Portage-style numeric data bars) + ECharts quick-charting for CSV/TSV/JSON.
import type { EChartsOption } from "echarts";
import { useMemo, useState } from "react";
import { base, Chart, roles } from "../ui/Chart.tsx";
import { useAppearance } from "../ui/appearance.ts";
import { signed } from "../ui/numbers.ts";
import { csvRows } from "../assets/csv.ts";
import { jsonRecords } from "./kind.ts";
import { assets } from "../i18n/assets.ts";
import { localeTag } from "../i18n/locale.ts";

const copy = assets.viewer;

export type Cell = string | number | boolean | Date | null;
export type ColumnType = "number" | "date" | "text";
export type DataTable = { columns: string[]; types: ColumnType[]; rows: Cell[][] };
type ChartType = "line" | "area" | "bar" | "scatter";

const MAX_TABLE_ROWS = 1000;
const MAX_BAR_CATEGORIES = 30;
const NUMBER_RE = /^[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?(e[-+]?\d+)?%?$/i;
const DATE_RE = /^\d{4}-\d{2}(-\d{2})?([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const numberFmt = new Intl.NumberFormat(localeTag, { maximumFractionDigits: 4 });
const compactFmt = new Intl.NumberFormat(localeTag, { notation: "compact", maximumFractionDigits: 2 });

/** Parse TSV rows cleanly (tab-separated, RFC-quoted). */
function tsvRows(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split("\t").map((cell) => cell.replace(/^"(.*)"$/, "$1").replace(/""/g, '"')));
}

/** Infer column types (>= 90% numeric/date cells) and convert cells cleanly. */
export function typedTable(columns: string[], raw: Cell[][]): DataTable {
  const width = Math.max(columns.length, ...raw.slice(0, 200).map((r) => r.length));
  const names = Array.from({ length: width }, (_, i) => String(columns[i] ?? "").trim() || copy.column(i + 1));
  const types: ColumnType[] = names.map((_, c) => {
    let filled = 0;
    let nums = 0;
    let dates = 0;
    for (const row of raw.slice(0, 2000)) {
      const v = row[c];
      if (v === null || v === undefined || v === "") continue;
      filled += 1;
      if (typeof v === "number" || (typeof v === "string" && v.trim() !== "" && NUMBER_RE.test(v.trim()))) nums += 1;
      else if (v instanceof Date || (typeof v === "string" && DATE_RE.test(v.trim()) && !Number.isNaN(Date.parse(v)))) dates += 1;
    }
    if (!filled) return "text";
    return nums / filled >= 0.9 ? "number" : dates / filled >= 0.9 ? "date" : "text";
  });
  const rows = raw.map((row) =>
    names.map((_, c) => {
      const v = row[c];
      if (v === undefined || v === "") return null;
      if (types[c] === "number" && typeof v === "string") {
        const n = Number(v.trim().replace(/,/g, "").replace(/%$/, ""));
        return Number.isFinite(n) ? n : null;
      }
      if (types[c] === "date" && typeof v === "string") {
        const d = new Date(v.trim());
        return Number.isNaN(d.getTime()) ? null : d;
      }
      return v;
    }),
  );
  return { columns: names, types, rows };
}

export function tableFromCsv(text: string, delimiter: "csv" | "tsv" = "csv"): DataTable {
  const parsed = delimiter === "tsv" ? tsvRows(text) : csvRows(text);
  const [head = [], ...rows] = parsed;
  return typedTable(head, rows);
}

export function tableFromJson(value: unknown): DataTable | null {
  const list = jsonRecords(value);
  if (!list) return null;
  const columns = [...new Set(list.slice(0, 100).flatMap((r) => Object.keys(r)))];
  const raw = list.map((r) =>
    columns.map((k) => {
      const v = r[k];
      return v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : (v as Cell);
    }),
  );
  return typedTable(columns, raw);
}

export const isChartable = (table: DataTable | null | undefined): boolean => Boolean(table?.types.includes("number"));

function formatCell(v: Cell, type: ColumnType): string {
  if (v === null) return "";
  if (type === "number" && typeof v === "number") return numberFmt.format(v);
  if (v instanceof Date) {
    return v.getUTCHours() || v.getUTCMinutes() ? v.toISOString().slice(0, 16).replace("T", " ") : v.toISOString().slice(0, 10);
  }
  return String(v);
}

function compareCells(a: Cell, b: Cell): number {
  if (a === null) return 1;
  if (b === null) return -1;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

const TYPE_GLYPH: Record<ColumnType, string> = { number: "#", date: "◷", text: "Aa" };

/** Sortable, filterable data table with inline positive/negative numeric data bars. */
export function InteractiveDataTable({ table, label, maxRows = MAX_TABLE_ROWS }: { table: DataTable; label: string; maxRows?: number }) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [filter, setFilter] = useState("");

  const ranges = useMemo(
    () =>
      table.columns.map((_, c) => {
        if (table.types[c] !== "number") return null;
        const values = table.rows.map((r) => r[c]).filter((v): v is number => typeof v === "number");
        return values.length ? { min: Math.min(0, ...values), max: Math.max(0, ...values) } : null;
      }),
    [table],
  );

  const visibleRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let rows = q ? table.rows.filter((r) => r.some((v, c) => formatCell(v, table.types[c]!).toLowerCase().includes(q))) : table.rows;
    if (sort) {
      const { col, dir } = sort;
      rows = [...rows].sort((a, b) => (a[col] === null ? 1 : b[col] === null ? -1 : compareCells(a[col]!, b[col]!) * dir));
    }
    return rows;
  }, [table, filter, sort]);

  const shown = visibleRows.slice(0, maxRows);
  const toggleSort = (col: number) => {
    setSort((prev) =>
      prev?.col !== col ? { col, dir: table.types[col] === "text" ? 1 : -1 } : prev.dir === -1 ? { col, dir: 1 } : null,
    );
  };

  return (
    <div className="viewer-data-view">
      <div className="viewer-data-toolbar">
        <label className="viewer-data-filter">
          <span aria-hidden="true">⌕</span>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={copy.filter} aria-label={copy.filterAria} />
        </label>
        <span className="viewer-data-count">
          {copy.count(visibleRows.length.toLocaleString(localeTag), table.rows.length.toLocaleString(localeTag), table.columns.length)}
          {visibleRows.length > maxRows ? copy.first(maxRows.toLocaleString(localeTag)) : ""}
        </span>
      </div>
      <div className="viewer-data-scroll" role="region" aria-label={label} tabIndex={0}>
        <table className="viewer-data-table">
          <thead>
            <tr>
              <th className="row-no" scope="col">#</th>
              {table.columns.map((name, c) => (
                <th key={c} scope="col" className={`${table.types[c]}${sort?.col === c ? " sorted" : ""}`}>
                  <button type="button" onClick={() => toggleSort(c)} title={copy.sortBy(name)}>
                    <i>{TYPE_GLYPH[table.types[c]!]}</i>
                    <span>{name}</span>
                    <em>{sort?.col === c ? (sort.dir === 1 ? "↑" : "↓") : ""}</em>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, rowIdx) => (
              <tr key={rowIdx}>
                <td className="row-no">{rowIdx + 1}</td>
                {row.map((v, c) => {
                  const type = table.types[c]!;
                  const range = ranges[c];
                  let barStyle: Record<string, string> | undefined;
                  if (range && typeof v === "number" && range.max !== range.min) {
                    const span = range.max - range.min;
                    const zero = ((0 - range.min) / span) * 100;
                    const at = ((v - range.min) / span) * 100;
                    const [from, to] = v >= 0 ? [zero, at] : [at, zero];
                    barStyle = { "--bar-from": `${from.toFixed(1)}%`, "--bar-to": `${to.toFixed(1)}%` };
                  }
                  const neg = typeof v === "number" && v < 0;
                  const formatted = formatCell(v, type);
                  return (
                    <td
                      key={c}
                      className={`${type}${neg ? " negative" : ""}${barStyle ? " bar" : ""}`}
                      style={barStyle as React.CSSProperties | undefined}
                      title={formatted}
                    >
                      {formatted}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const CHART_PALETTE = ["#3b82f6", "#10b981", "#f59e0b", "#a855f7", "#ef4444", "#06b6d4", "#ec4899", "#84cc16"];

/** Interactive ECharts quick-plotter reusing RAQS's native chart runtime & theme tokens. */
export function InteractiveDataChart({ table }: { table: DataTable }) {
  const appearance = useAppearance();
  const numericCols = useMemo(() => table.columns.map((_, i) => i).filter((i) => table.types[i] === "number"), [table]);
  const defaultX = useMemo(() => {
    const firstDate = table.types.indexOf("date");
    if (firstDate >= 0) return firstDate;
    const firstText = table.types.indexOf("text");
    if (firstText >= 0) return firstText;
    return numericCols.length > 1 ? numericCols[0]! : -1;
  }, [table, numericCols]);

  const [xCol, setXCol] = useState<number>(defaultX);
  const [yCols, setYCols] = useState<number[]>(() => numericCols.filter((i) => i !== defaultX).slice(0, 3));
  const autoType = (x: number): ChartType => (x < 0 ? "line" : table.types[x] === "date" ? "line" : table.types[x] === "text" ? "bar" : "scatter");
  const [chartType, setChartType] = useState<ChartType>(() => autoType(defaultX));

  const prepared = useMemo(() => {
    const categorical = xCol >= 0 && table.types[xCol] === "text";
    let rows = table.rows.map((r, i) => ({ r, i })).filter(({ r }) => xCol < 0 || r[xCol] !== null);
    if (xCol >= 0 && !categorical) rows.sort((a, b) => compareCells(a.r[xCol]!, b.r[xCol]!));
    if (chartType === "bar" && categorical && yCols.length) {
      rows.sort((a, b) => compareCells(b.r[yCols[0]!] ?? null, a.r[yCols[0]!] ?? null));
    }
    if (chartType === "bar" && rows.length > MAX_BAR_CATEGORIES) rows = rows.slice(0, MAX_BAR_CATEGORIES);
    return { rows, categorical };
  }, [table, xCol, yCols, chartType]);

  const option = useMemo<EChartsOption | null>(() => {
    if (!yCols.length || !prepared.rows.length) return null;
    const r = roles();
    const isScatter = chartType === "scatter" && xCol >= 0 && table.types[xCol] === "number";
    const categories = prepared.rows.map(({ r: row, i }) => (xCol < 0 ? String(i + 1) : formatCell(row[xCol]!, table.types[xCol]!)));
    const series = yCols.map((y, idx) => {
      const color = CHART_PALETTE[idx % CHART_PALETTE.length]!;
      if (isScatter) {
        return {
          name: table.columns[y]!,
          type: "scatter" as const,
          symbolSize: 7,
          itemStyle: { color, opacity: 0.85 },
          data: prepared.rows
            .filter(({ r: row }) => typeof row[xCol] === "number" && typeof row[y] === "number")
            .map(({ r: row }) => [row[xCol] as number, row[y] as number]),
        };
      }
      if (chartType === "bar") {
        return {
          name: table.columns[y]!,
          type: "bar" as const,
          barMaxWidth: 28,
          itemStyle: { color, borderRadius: [4, 4, 0, 0] },
          data: prepared.rows.map(({ r: row }) => (typeof row[y] === "number" ? (row[y] as number) : null)),
        };
      }
      return {
        name: table.columns[y]!,
        type: "line" as const,
        smooth: false,
        showSymbol: prepared.rows.length <= 24,
        symbolSize: 5,
        lineStyle: { color, width: 2 },
        itemStyle: { color },
        ...(chartType === "area" ? { areaStyle: { color, opacity: 0.14 } } : {}),
        data: prepared.rows.map(({ r: row }) => (typeof row[y] === "number" ? (row[y] as number) : null)),
      };
    });

    const baseOpt = base();
    return {
      ...baseOpt,
      color: CHART_PALETTE,
      tooltip: {
        ...baseOpt.tooltip,
        trigger: isScatter ? "item" : "axis",
      },
      grid: { left: 56, right: 20, top: 20, bottom: prepared.categorical && prepared.rows.length > 6 ? 64 : 36 },
      xAxis: isScatter
        ? {
            type: "value",
            name: table.columns[xCol],
            axisLine: { lineStyle: { color: r.grid } },
            axisLabel: { color: r.muted, formatter: (v: number) => compactFmt.format(v) },
            splitLine: { lineStyle: { color: r.grid } },
          }
        : {
            type: "category",
            data: categories,
            axisLine: { lineStyle: { color: r.grid } },
            axisLabel: { color: r.muted, rotate: prepared.categorical && prepared.rows.length > 6 ? 28 : 0 },
          },
      yAxis: {
        type: "value",
        scale: chartType !== "bar",
        axisLabel: { color: r.muted, formatter: (v: number) => compactFmt.format(v) },
        splitLine: { lineStyle: { color: r.grid } },
      },
      series,
    };
  }, [table, xCol, yCols, chartType, prepared, appearance]);

  const stats = useMemo(
    () =>
      yCols.map((y, idx) => {
        const values = prepared.rows.map(({ r }) => r[y]).filter((v): v is number => typeof v === "number");
        if (!values.length) return null;
        const first = values[0]!;
        const last = values.at(-1)!;
        const mean = values.reduce((acc, v) => acc + v, 0) / values.length;
        const change = first !== 0 && xCol >= 0 && table.types[xCol] === "date" ? (last - first) / Math.abs(first) : null;
        return {
          name: table.columns[y]!,
          color: CHART_PALETTE[idx % CHART_PALETTE.length]!,
          latest: last,
          min: Math.min(...values),
          max: Math.max(...values),
          mean,
          change,
        };
      }).filter((s): s is NonNullable<typeof s> => Boolean(s)),
    [table, xCol, yCols, prepared],
  );

  return (
    <div className="viewer-chart-view">
      <div className="viewer-chart-controls">
        <div className="viewer-seg" role="group" aria-label={copy.chartType}>
          {(["line", "area", "bar", "scatter"] as const).map((t) => (
            <button key={t} type="button" className={chartType === t ? "selected" : undefined} onClick={() => setChartType(t)}>
              {copy.chartTypes[t]}
            </button>
          ))}
        </div>
        <label className="viewer-chart-axis">
          <span>X</span>
          <select
            value={xCol}
            onChange={(e) => {
              const next = Number(e.target.value);
              setXCol(next);
              setYCols((prev) => prev.filter((y) => y !== next));
              setChartType(autoType(next));
            }}
          >
            <option value={-1}>{copy.rowNumber}</option>
            {table.columns.map((col, idx) => (
              <option key={idx} value={idx}>
                {col}
              </option>
            ))}
          </select>
        </label>
        <div className="viewer-chart-series" aria-label={copy.series}>
          {numericCols.map((colIdx) => {
            const pos = yCols.indexOf(colIdx);
            const selected = pos >= 0;
            return (
              <button
                key={colIdx}
                type="button"
                className={selected ? "selected" : undefined}
                style={{ "--series": selected ? CHART_PALETTE[pos % CHART_PALETTE.length] : "transparent" } as React.CSSProperties}
                onClick={() => setYCols((prev) => (prev.includes(colIdx) ? prev.filter((v) => v !== colIdx) : [...prev, colIdx]))}
              >
                <i />
                <span>{table.columns[colIdx]}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="viewer-chart-canvas">
        {option ? (
          <Chart option={option} height={320} label={copy.chart} />
        ) : (
          <p className="viewer-note">{copy.pickColumn}</p>
        )}
      </div>

      {stats.length > 0 ? (
        <div className="viewer-chart-stats">
          {stats.map((s) => (
            <div key={s.name} className="viewer-stat-card" style={{ "--series": s.color } as React.CSSProperties}>
              <b>{s.name}</b>
              <span><small>{copy.latest}</small>{compactFmt.format(s.latest)}</span>
              <span><small>{copy.min}</small>{compactFmt.format(s.min)}</span>
              <span><small>{copy.max}</small>{compactFmt.format(s.max)}</span>
              <span><small>{copy.mean}</small>{compactFmt.format(s.mean)}</span>
              {s.change !== null ? (
                <span className={s.change >= 0 ? "up" : "down"}>
                  <small>{copy.change}</small>
                  {signed(s.change, 1)}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
