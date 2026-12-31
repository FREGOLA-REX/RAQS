import { ui } from "../i18n/ui.ts";
// The deepest drawdown of a recorded account, read from the engine's own drawdown series (platform design §145): where it
// began (the last peak before it) and where it bottomed. Nothing is recomputed from prices; the chart only shades it.

export type DeepestDrawdown = { from: string; to: string; depth: number };

export function deepestDrawdown(series: readonly { date: string; drawdown: number }[]): DeepestDrawdown | undefined {
  let trough = -1;
  series.forEach((row, index) => { if (Number.isFinite(row.drawdown) && row.drawdown < 0 && (trough < 0 || row.drawdown < series[trough]!.drawdown)) trough = index; });
  if (trough < 0) return undefined;
  let peak = trough;
  while (peak > 0 && series[peak]!.drawdown < 0) peak -= 1;
  return { from: series[peak]!.date, to: series[trough]!.date, depth: series[trough]!.drawdown };
}

/** The words a figure carries for its shading, the same on the page and in the export. */
export const drawdownNote = (deepest: DeepestDrawdown | undefined) => (deepest ? ui.names.deepestDrawdown(deepest.from, deepest.to) : undefined);
