// One shared scale for a list of measured intervals (platform design §149): IC with its confidence interval, drawn from
// the engine's own numbers so rows compare at a glance. Zero sits in the middle; the scale covers the widest interval.

export type Interval = { value: number; lower: number; upper: number };

/** The half-width of a scale centred on zero that holds every interval, rounded up to a readable step. */
export function intervalScale(rows: readonly Interval[], least = 0.05): number {
  const widest = Math.max(least, ...rows.flatMap((row) => [row.value, row.lower, row.upper].map(Math.abs)).filter(Number.isFinite));
  const step = widest <= 0.1 ? 0.025 : widest <= 0.3 ? 0.05 : 0.1;
  return Number((Math.ceil(widest / step - 1e-9) * step).toFixed(3));
}

/** Where a value sits along a track of the given width, zero in the middle. */
export const along = (value: number, half: number, width: number) => Math.max(0, Math.min(width, width / 2 + (value / half) * (width / 2)));
