// A dataset's lead figures (platform design §164): its stocks, records, how long it runs and whether its quality checks
// found anything. Only the dataset's own fields are read; the span is the calendar distance between its first and last day.

import { projects as copy } from "../i18n/projects.ts";

const day = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00Z`).getTime();

/** How long a dataset runs, in the unit a reader thinks in: days, months, then years with one decimal. */
export function runsFor(start: string, end: string): string {
  const days = Math.round((day(end) - day(start)) / 86_400_000) + 1;
  if (!Number.isFinite(days) || days <= 0) return "—";
  if (days < 62) return copy.runs.days(days);
  const months = days / 30.44;
  return months < 24 ? copy.runs.months(Math.round(months)) : copy.runs.years((days / 365.25).toFixed(1));
}

/** Whether the quality checks found anything: clean when every recorded count is zero; unknown when none was recorded. */
export function qualityOf(quality: Record<string, number> | undefined, keys: readonly string[]): "clean" | "found" | "unknown" {
  const counts = keys.map((key) => quality?.[key]).filter((value): value is number => typeof value === "number");
  if (!counts.length) return "unknown";
  return counts.every((value) => value === 0) ? "clean" : "found";
}
