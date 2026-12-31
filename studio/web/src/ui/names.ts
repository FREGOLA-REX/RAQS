// Names a reader understands for things the engine identifies by id.

import { type SlippageTier } from "../../../src/shared/costs.ts";
import { costFacts, indexName, sellTaxLabel, slippageText } from "./sharedText.ts";
import { type DatasetSource } from "../../../src/shared/names.ts";
import { datasetName, disambiguateDatasetNames } from "./sharedText.ts";
import { ui } from "../i18n/ui.ts";
import { localizeConnectorName } from "./builtinAgents.ts";

export { costFacts, disambiguateDatasetNames, indexName, type SlippageTier, sellTaxLabel, slippageText };

export type WorkspaceNameCatalog = {
  resources?: { id: string; title: string }[];
  studies?: { study_id: string; title: string | null; objective: string }[];
  assets?: { id: string; name: string }[];
  datasets?: { id: string; source: DatasetSource | undefined; end: string }[];
};

/** The same metadata names in work handoffs, source links and exported source indexes. */
export function workspaceNames(catalog: WorkspaceNameCatalog): Map<string, string> {
  const datasetLabels = disambiguateDatasetNames(catalog.datasets ?? []);
  return new Map([
    ...(catalog.resources ?? []).map((item) => [item.id, item.title] as const),
    ...(catalog.studies ?? []).map((item) => [item.study_id, item.title || item.objective] as const),
    ...(catalog.assets ?? []).map((item) => [item.id, item.name] as const),
    ...(catalog.datasets ?? []).map((item) => [item.id, datasetLabels.get(item.id) ?? datasetName(item.source, item.end)] as const),
  ]);
}

/** A recorded reference is not promoted to a named or eligible-universe benchmark by presentation. */
export function referenceReading(status: unknown) {
  const words = ui.names;
  if (status === "universe_benchmark") return { label: words.universe.label, aheadLabel: words.universe.ahead, name: words.universe.name, description: words.universe.description, qualification: "" };
  if (status === "explicit_benchmark") return { label: words.benchmark.label, aheadLabel: words.benchmark.ahead, name: words.benchmark.name, description: words.benchmark.description, qualification: "" };
  const qualification = status === "reference_only" ? words.referenceOnly
    : status === "unavailable" ? words.referenceUnavailable
    : words.referenceUnrecorded;
  return { label: words.recorded.label, aheadLabel: words.recorded.ahead, name: words.recorded.name, description: qualification, qualification };
}

/** What a study's runs are measured against: the engine states it for the study, whether or not a run was featured;
 * a report from before it did reads it from its featured run. */
export function comparisonReference(report: { reference?: { status: string } | null; runs?: { account?: unknown; performance?: { relative: { status?: unknown } } | null }[] }) {
  return referenceReading(report.reference?.status ?? report.runs?.find((run) => run.account)?.performance?.relative.status);
}

/** A curve label never establishes an absent reference basis. */
export function referenceCurveName(effective: string | null, status?: unknown): string {
  if (status === "universe_benchmark") return ui.names.curveUniverse;
  return `${status === "explicit_benchmark" ? ui.names.curveBenchmark : ui.names.curveRecorded}${effective ? ui.names.curveEffective(effective) : ""}`;
}

/** Round a count before formatting it; localized thousands separators must never be parsed back as a number. */
export function holdingPeriod(value: number | null | undefined, periods: (count: number) => string): string {
  return value != null && Number.isFinite(value) ? periods(Number(value.toFixed(1))) : "—";
}

/** A dataset boundary as a reader writes it: a day, or a day and minute for intraday data. */
export const stamp = (value: string) => value.replace("T", " ").replace(/:00$/, "");

export function sourceBadge(source: DatasetSource | undefined): { label: string; tone: "warn" | "good" } {
  return source?.kind === "simulated" ? { label: ui.names.simulated, tone: "warn" } : { label: ui.names.marketData, tone: "good" };
}

/** Where a version came from, by the engine's kind of origin (`Assets._origin`): the version history and the
 * organization's inspector read the same words. */
export const ORIGINS = ui.names.origins;

/** Where a version came from, as a reader says it; a study source is a link and handled by the caller. */
export function origin(source: string, plugins: { id: string; name: string }[] = []): string {
  if (source === "user") return ui.names.writtenByYou;
  if (source === "import") return ORIGINS.import;
  if (source === "migration") return ORIGINS.migration;
  if (source === "platform") return ORIGINS.platform;
  if (source === "maintainer") return ui.names.updatedAutomatically;
  if (source.startsWith("backfill-")) return ORIGINS.backfill;
  if (source.startsWith("plugin-")) return ui.names.fromPlugin(plugins.find((plugin) => plugin.id === source)?.name ?? source.slice(7));
  if (source.startsWith("build-")) return ORIGINS.build;
  return source;
}

const CHANNELS: Record<string, string> = { codex: "Codex CLI", openai: "ChatGPT", anthropic: "Claude", openrouter: "OpenRouter" };
const EFFORTS: Record<string, string> = ui.names.efforts;
/** A reasoning effort as words ("High", "No thinking"), never its code; a code it does not know stays as it is. */
export const effortName = (code: string) => (Object.hasOwn(EFFORTS, code) ? EFFORTS[code]! : code);

/** A model as the product names it (§10): display name · channel · thinking, never its raw id. */
export function modelLabel(model: { provider?: string; modelId: string; thinking?: string }): string {
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)/.exec(model.modelId);
  const name = claude
    ? `Claude ${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}.${claude[3]}`
    : model.modelId
        .split("-")
        .map((part, index) => (index === 0 && /^gpt$/i.test(part) ? "GPT" : /^\d/.test(part) ? part : `${part[0]!.toUpperCase()}${part.slice(1)}`))
        .join(" ")
        .replace(/^GPT (\d)/, "GPT-$1");
  return [name, model.provider ? CHANNELS[model.provider] ?? model.provider : null, model.thinking ? effortName(model.thinking) : null].filter(Boolean).join(" · ");
}

/** One earlier look at some days: a search, a holdout check or a strategy's record ("tracking"), by the study it ran in. */
export type Look = { kind: string; study_id: string };

/** Earlier looks at some days in words, each source once however many runs it took: "another study's search and a
 * strategy's record". `named` puts the reader's own words on the looks of particular studies. */
export function lookedBy(looks: readonly Look[], named: Record<string, string> = {}): string {
  const others = (kind: string) => new Set(looks.filter((look) => look.kind === kind && !(look.study_id in named)).map((look) => look.study_id)).size;
  const count = (n: number, one: string, many: (n: number) => string) => (n === 0 ? "" : n === 1 ? one : many(n));
  const said = ui.names.looks;
  const parts = [
    ...Object.entries(named).filter(([study]) => looks.some((look) => look.study_id === study)).map(([, words]) => words),
    count(others("tracking"), said.tracking, said.trackingMany),
    count(others("measurement"), said.measurement, said.measurementMany),
    count(others("factor_tracking"), said.factorTracking, said.factorTrackingMany),
    count(others("search"), said.search, said.searchMany),
    count(others("holdout"), said.holdout, said.holdoutMany),
  ].filter(Boolean);
  return parts.length > 1 ? said.and(parts.slice(0, -1).join(said.separator), parts.at(-1)!) : (parts[0] ?? said.earlierWork);
}

/** Connectors as a reader lists them: a plugin's several services ("meta (Tonghuashun Financial Data)", …) as one entry,
 * "Tonghuashun Financial Data · 5 services", the rest by name. */
export function connectorList(connectors: readonly { id?: string; name: string }[]): string[] {
  const out: string[] = [];
  const plugins = new Map<string, number>();
  for (const connector of connectors) {
    const name = localizeConnectorName(connector.id ?? connector.name, connector.name);
    const of = /^.+ \((.+)\)$/.exec(name)?.[1];
    if (!of) out.push(name);
    else if (!plugins.has(of)) { plugins.set(of, 1); out.push(of); }
    else plugins.set(of, plugins.get(of)! + 1);
  }
  return out.map((name) => (plugins.has(name) ? `${name} · ${ui.names.services(plugins.get(name)!)}` : name));
}
