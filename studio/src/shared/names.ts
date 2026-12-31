// Names a reader understands for things the engine identifies by id, shared by the pages and the gateway so one dataset
// has one name everywhere (platform design §175 follow-up). The words are English by default; the web passes its
// viewer's language (§239).
import { indexName, INDEXES } from "./costs.ts";

/** The source fields a dataset is named from. */
export type DatasetSource = { kind?: string; name?: string; index?: string | null; clock?: { timeframe?: string; compression?: number }; derived?: { field?: string } };

/** The words of a dataset's name, in English. */
export const DATASET_WORDS = {
  indexes: INDEXES,
  simulated: "Simulated market",
  aShare: "A-share market",
  imported: "Imported data",
  daily: "daily",
  minutes: (compression: number) => `${compression}-minute`,
  name: (what: string, clock: string) => `${what} · ${clock}`,
  until: (date: string) => ` · to ${date}`,
  withFactor: (base: string, field: string) => `${base} + factor ${field}`,
};
export type DatasetWords = Readonly<typeof DATASET_WORDS>;

/** A dataset as a reader names it, never its snapshot id: what it holds (the index, else the market), its bars, and,
 * given its last day, how far it runs, so two snapshots of the same data read apart. */
export function datasetName(source: DatasetSource | undefined, end?: string, words: DatasetWords = DATASET_WORDS): string {
  const field = source?.derived?.field;
  const clock = source?.clock?.timeframe === "minute" ? words.minutes(source.clock.compression ?? 1) : words.daily;
  const what =
    source?.kind === "simulated" ? words.simulated : source?.kind === "public" ? (source.index ? indexName(source.index, words.indexes) : words.aShare) : words.imported;
  const base = `${words.name(what, clock)}${end ? words.until(end.slice(0, 10)) : ""}`;
  return field ? words.withFactor(base, field) : base;
}

const GENERIC_SOURCE_NAMES = new Set([
  "baostock",
  "akshare",
  "tonghuashun",
  "ths",
  "a-share-market",
  "ths-market",
  "simulated",
  "simulated-market",
  "synthetic-pit-research-market",
  "public",
  "imported",
]);

/** Disambiguate colliding dataset display names on list pages (UX-POLISH-04) without changing unique names:
 *  when 2+ distinct datasets share the exact same `datasetName`, append a distinctive `source.name` tag if it
 *  separates them, falling back to a concise snapshot ID suffix (`#<last6>`) so two distinct snapshots never
 *  render identical titles. */
export function disambiguateDatasetNames(
  items: readonly { id: string; source?: DatasetSource; end?: string }[],
  words: DatasetWords = DATASET_WORDS,
): Map<string, string> {
  const bases = new Map<string, string>();
  const groups = new Map<string, { id: string; source?: DatasetSource; end?: string }[]>();
  for (const item of items) {
    const base = datasetName(item.source, item.end, words);
    bases.set(item.id, base);
    const list = groups.get(base);
    if (list) list.push(item);
    else groups.set(base, [item]);
  }
  const result = new Map<string, string>();
  for (const [base, group] of groups) {
    if (group.length === 1) {
      result.set(group[0]!.id, base);
      continue;
    }
    const candidateLabels = group.map((item) => {
      const rawName = item.source?.name?.trim() ?? "";
      const tag = rawName && !GENERIC_SOURCE_NAMES.has(rawName.toLowerCase()) ? rawName : "";
      return { item, label: tag ? `${base} · ${tag}` : base };
    });
    const labelCounts = new Map<string, number>();
    for (const entry of candidateLabels) {
      labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
    }
    for (const entry of candidateLabels) {
      if (labelCounts.get(entry.label) === 1 && entry.label !== base) {
        result.set(entry.item.id, entry.label);
      } else {
        const shortId = entry.item.id.replace(/^data-/, "").slice(-6) || entry.item.id.slice(-6);
        result.set(entry.item.id, `${entry.label} · #${shortId}`);
      }
    }
  }
  return result;
}
