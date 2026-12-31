// A strategy's record drawn small on its card in the list (platform design §153): the account and the benchmark on one
// scale, the days after its evidence cutoff drawn strong and the days its choice saw drawn faint. Geometry only, in a
// fixed box the card stretches; the strategy's page keeps the full chart.
import { strategies as copy } from "../i18n/strategies.ts";

/** One charted day of the record, as `RecordPoint` in Period.tsx (kept structural so this stays free of JSX). */
type RecordPoint = { date: string; strategy: number; benchmark: number };

export type Spark = {
  width: number;
  height: number;
  /** The days the version's choice saw; empty when the record has no cutoff inside it. */
  seen: string;
  /** The days after the cutoff, or the whole record when there is no cutoff inside it. */
  after: string;
  /** The area under `after`, down to the box's floor. */
  area: string;
  benchmark: string;
  /** Where the cutoff falls, as a fraction of the width; null when it is not inside the record. */
  cut: number | null;
  /** The record's last day, as fractions of the box, for a marker drawn over it. */
  end: { x: number; y: number };
};

const finite = (value: number) => Number.isFinite(value);

export function recordSpark(points: readonly RecordPoint[], cutoff?: string, width = 300, height = 72): Spark | undefined {
  const drawn = points.filter((point) => finite(point.strategy) && finite(point.benchmark));
  if (drawn.length < 2) return undefined;
  const values = drawn.flatMap((point) => [point.strategy, point.benchmark]);
  let low = Math.min(...values), high = Math.max(...values);
  if (high - low < 1e-9) { low -= 0.01; high += 0.01; }
  const margin = (high - low) * 0.1;
  low -= margin;
  high += margin;
  const last = drawn.length - 1;
  const x = (index: number) => (index / last) * width;
  const y = (value: number) => height - ((value - low) / (high - low)) * height;
  const at = (index: number, value: number) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`;
  const path = (from: number, to: number, key: "strategy" | "benchmark") =>
    drawn.slice(from, to + 1).map((point, offset) => `${offset ? "L" : "M"}${at(from + offset, point[key])}`).join("");
  // The first day after the cutoff opens the out-of-sample stretch; the line joins at the cutoff's last day.
  const first = cutoff ? drawn.findIndex((point) => point.date.slice(0, 10) > cutoff.slice(0, 10)) : -1;
  const cutAt = first > 0 ? first - 1 : null;
  const from = cutAt ?? 0;
  const after = path(from, last, "strategy");
  return {
    width,
    height,
    seen: cutAt === null ? "" : path(0, cutAt, "strategy"),
    after,
    area: `${after}L${x(last).toFixed(1)},${height}L${x(from).toFixed(1)},${height}Z`,
    benchmark: path(0, last, "benchmark"),
    cut: cutAt === null ? null : x(cutAt) / width,
    end: { x: 1, y: y(drawn[last]!.strategy) / height },
  };
}

const times = (value: number) => `${value.toFixed(2)}×`;

/** The record in words, for readers who do not see the line: where the account and the benchmark ended. */
export function sparkLabel(points: readonly RecordPoint[]): string | undefined {
  const last = points.at(-1), first = points[0];
  if (!last || !first || !finite(last.strategy) || !finite(last.benchmark) || !first.strategy || !first.benchmark) return undefined;
  return copy.spark.label(times(last.strategy / first.strategy), times(last.benchmark / first.benchmark));
}
