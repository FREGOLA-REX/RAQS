// A strategy's portfolio read the way portfolio reports read one (platform design §168): a few broad sectors rather than
// dozens of industries, averaged over the record and by quarter, and a short summary of how it invests. Every share and
// count comes from the host (§187); this module only groups, averages and counts them.
import type { Exposure, Rebalance } from "../market/marketData.ts";
import { strategies as copy } from "../i18n/strategies.ts";

/** Broad sectors, in the order a reader expects them; the dataset's industries are the CSRC (2012) divisions, which this
 * groups by their code. A grouping for reading, not a classification of record. */
export const SECTORS = ["Financials", "Real estate", "Technology & telecom", "Consumer", "Health care", "Energy", "Materials", "Industrials", "Utilities", "Other"] as const;
export type Sector = (typeof SECTORS)[number];

const SECTOR_NAMES: Record<Sector | "Cash", string> = {
  Financials: copy.sectors.financials, "Real estate": copy.sectors.realEstate, "Technology & telecom": copy.sectors.technology, Consumer: copy.sectors.consumer,
  "Health care": copy.sectors.healthCare, Energy: copy.sectors.energy, Materials: copy.sectors.materials, Industrials: copy.sectors.industrials,
  Utilities: copy.sectors.utilities, Other: copy.sectors.other, Cash: copy.sectors.cash,
};
/** A sector, or cash, as the reader's language names it; the sector itself stays the code above. */
export const sectorName = (label: string) => SECTOR_NAMES[label as Sector | "Cash"] ?? label;

const RANGES: [string, number, number, Sector][] = [
  ["J", 66, 69, "Financials"], ["K", 70, 70, "Real estate"],
  ["C", 39, 40, "Technology & telecom"], ["I", 63, 65, "Technology & telecom"],
  ["A", 1, 5, "Consumer"], ["C", 13, 24, "Consumer"], ["C", 36, 36, "Consumer"], ["F", 51, 52, "Consumer"], ["H", 61, 62, "Consumer"], ["O", 80, 81, "Consumer"], ["P", 82, 82, "Consumer"], ["R", 85, 89, "Consumer"],
  ["C", 27, 27, "Health care"], ["Q", 83, 84, "Health care"], ["M", 73, 73, "Health care"],
  ["B", 6, 7, "Energy"], ["C", 25, 25, "Energy"],
  ["B", 8, 12, "Materials"], ["C", 26, 26, "Materials"], ["C", 28, 33, "Materials"],
  ["C", 34, 35, "Industrials"], ["C", 37, 38, "Industrials"], ["C", 41, 43, "Industrials"], ["E", 47, 50, "Industrials"], ["G", 53, 60, "Industrials"], ["L", 71, 72, "Industrials"], ["M", 74, 75, "Industrials"],
  ["D", 44, 46, "Utilities"], ["N", 76, 78, "Utilities"],
];

/** The broad sector of a CSRC division as the source names it ("J66货币金融服务" → Financials). */
export function sectorOf(industry: string): Sector {
  const code = /^([A-Z])(\d{2})/.exec(industry);
  if (!code) return "Other";
  const division = Number(code[2]);
  return RANGES.find(([letter, from, to]) => letter === code[1] && division >= from && division <= to)?.[3] ?? "Other";
}

/** Each session's share of the account by broad sector, the sectors in `SECTORS` order and only those ever held. */
export function sectorShares(exposure: Exposure): { sectors: Sector[]; shares: number[][]; members: Record<string, string[]> } {
  const of = exposure.industries.names.map(sectorOf);
  const members: Record<string, string[]> = {};
  exposure.industries.names.forEach((name, at) => (members[of[at]!] ??= []).push(name));
  const sectors = SECTORS.filter((sector) => members[sector]);
  const shares = sectors.map((sector) => exposure.industries.weights.map((day) => day.reduce((sum, weight, at) => (of[at] === sector ? sum + weight : sum), 0)));
  return { sectors, shares, members };
}

const mean = (values: readonly number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const median = (values: readonly number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** The sessions the portfolio was invested: from its first holding on, so the cash days before the first trade do not
 * dilute what it held. */
export function investedFrom(exposure: Exposure): number {
  const first = exposure.days.findIndex((day) => day.holdings > 0);
  return first < 0 ? exposure.days.length : first;
}

/** Average share by sector over the invested sessions, largest first, with cash last; a sector it never held is left out. */
export function averageShares(exposure: Exposure): { label: string; share: number }[] {
  const { sectors, shares } = sectorShares(exposure);
  const from = investedFrom(exposure);
  const rows = sectors.map((sector, at) => ({ label: sector as string, share: mean(shares[at]!.slice(from)) })).filter((row) => row.share > 0.0005).sort((a, b) => b.share - a.share);
  return [...rows, { label: "Cash", share: mean(exposure.days.slice(from).map((day) => day.cash_weight)) }];
}

/** Average share by sector in each calendar quarter the portfolio was invested ("2024 Q3"), with cash. */
export function quarterlyShares(exposure: Exposure): { quarters: string[]; sectors: Sector[]; shares: number[][]; cash: number[] } {
  const { sectors, shares } = sectorShares(exposure);
  const from = investedFrom(exposure);
  const quarterOf = (date: string) => `${date.slice(0, 4)} Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
  const groups = new Map<string, number[]>();
  exposure.days.forEach((day, at) => { if (at >= from) groups.set(quarterOf(day.date), [...(groups.get(quarterOf(day.date)) ?? []), at]); });
  const quarters = [...groups.keys()];
  const average = (series: readonly number[]) => quarters.map((quarter) => mean(groups.get(quarter)!.map((at) => series[at] ?? 0)));
  return { quarters, sectors, shares: shares.map(average), cash: average(exposure.days.map((day) => day.cash_weight)) };
}

/** How it invests, in four plain facts from the host's figures: medians over the invested sessions and the scheduled
 * rebalances, so one unusual day does not set them. */
export function howItInvests(exposure: Exposure, rebalances: readonly Rebalance[]) {
  const invested = exposure.days.slice(investedFrom(exposure));
  const scheduled = rebalances.filter((row) => !row.unscheduled.length);
  const at = new Map(exposure.days.map((day, index) => [day.date, index]));
  const gaps = scheduled.map((row) => at.get(row.date)).filter((index): index is number => index !== undefined).sort((a, b) => a - b).flatMap((index, i, all) => (i ? [index - all[i - 1]!] : []));
  return {
    holdings: median(invested.map((day) => day.holdings)),
    topWeight: median(invested.map((day) => day.top_weight)),
    rebalances: scheduled.length,
    every: median(gaps),
    entered: median(scheduled.map((row) => row.entered.length)),
    exited: median(scheduled.map((row) => row.exited.length)),
    turnover: median(scheduled.flatMap((row) => (row.turnover === null ? [] : [row.turnover]))),
    fees: rebalances.reduce((sum, row) => sum + (row.cost ?? 0), 0),
    feesEach: median(scheduled.flatMap((row) => (row.cost === null ? [] : [row.cost]))),
  };
}

/** A gap in trading sessions as a reader says it. */
export function cadence(sessions: number): string {
  if (!sessions) return "";
  if (sessions <= 6) return copy.cadence.weekly;
  if (sessions <= 12) return copy.cadence.biweekly;
  if (sessions <= 25) return copy.cadence.monthly;
  if (sessions <= 70) return copy.cadence.quarterly;
  return copy.cadence.sessions(Math.round(sessions));
}
