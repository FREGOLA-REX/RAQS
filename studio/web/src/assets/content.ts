// What an asset version holds, as a reader sees it: a skill as the files of its package, a strategy as its rules, an
// agent as its definition, its Playbook as its instructions, a memory entry as what it says. The decision card and an
// asset's history read content the same way.

import { assets } from "../i18n/assets.ts";
import { SKILL } from "./kinds.ts";
export { SKILL };
const copy = assets.content;
const { list, clause } = assets.sep;
export type PackageFile = { path: string; text: string };

/** Normalize heading titles so case/punctuation/minor subtitle variations don't duplicate the page H1. */
function sameHeading(heading: string, pageTitle: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
  const a = norm(heading);
  const b = norm(pageTitle);
  if (!a || !b) return false;
  if (a === b) return true;
  // Also suppress near-identical leading H1 (e.g. "SSE 50 20-day low-volatility..." vs "SSE 50 low-volatility...")
  const wa = new Set(a.split(" ").filter((w) => w.length > 1));
  const wb = new Set(b.split(" ").filter((w) => w.length > 1));
  if (wa.size >= 4 && wb.size >= 4) {
    let overlap = 0;
    for (const w of wb) if (wa.has(w)) overlap += 1;
    if (overlap / Math.max(wa.size, wb.size) >= 0.82) return true;
  }
  return false;
}

/** The surrounding page/document owns an already-matching leading title; the saved original stays unchanged. */
export function documentBody(text: string, pageTitle?: string): string {
  const heading = /^\s*#{1,3}[ \t]+([^\r\n]+)\r?\n(?:\r?\n)*/.exec(text) ?? /^\s*([^\r\n]+)\r?\n(?:\r?\n)+/.exec(text);
  return heading && pageTitle && sameHeading(heading[1]!.trim(), pageTitle) ? text.slice(heading[0].length) : text;
}

/** A reading default, never a new active version: keep the version named by the latest retirement receipt. */
export function versionToRead<T extends { version: string; created: number }>(history: { active: string | null; versions: readonly T[]; events: readonly { kind: string; version: string | null; at: number }[] }): T | undefined {
  const active = history.versions.find((version) => version.version === history.active);
  if (active) return active;
  const retired = [...history.events].filter((event) => event.kind === "retire").sort((a, b) => b.at - a.at)[0];
  return history.versions.find((version) => version.version === retired?.version) ?? [...history.versions].sort((a, b) => b.created - a.created)[0];
}

/** What an agent may do, as the user names it. */
export const CAPABILITY: Record<string, string> = assets.capability;

const PROCESSING: Record<string, (step: Record<string, any>) => string> = {
  winsorize: (step) => copy.processing.winsorize(Math.round((step.quantile ?? 0.01) * 100)),
  zscore: () => copy.processing.zscore,
  robust_zscore: () => copy.processing.robustZscore,
  rank: () => copy.processing.rank,
  gaussian_rank: () => copy.processing.gaussianRank,
  industry_rank: () => copy.processing.industryRank,
  mad_clip: (step) => copy.processing.madClip(step.threshold ?? 3),
  neutralize: (step) => {
    const fieldsText = (step.fields ?? []).map((field: string) => field.replaceAll("_", " ")).join(list);
    const basis = typeof step.nonlinear_basis === "string" && step.nonlinear_basis !== "linear" ? step.nonlinear_basis : null;
    const base = basis ? copy.processing.nonlinearNeutralize(fieldsText) : copy.processing.neutralize(fieldsText);
    const extras: string[] = [];
    if (basis) {
      extras.push(basis.replaceAll("_", " "));
      if (basis === "cubic_spline" && typeof step.spline_knots === "number" && Number.isFinite(step.spline_knots)) extras.push(`${step.spline_knots} knots`);
      if (typeof step.pre_winsorize_sigma === "number" && Number.isFinite(step.pre_winsorize_sigma)) extras.push(`±${step.pre_winsorize_sigma}σ`);
    }
    const extraText = extras.length ? ` (${extras.join(list)})` : "";
    return `${base}${extraText}${(step.strength ?? 1) === 1 ? "" : copy.processing.atStrength(step.strength)}`;
  },
  nonlinear_neutralize: (step) => `${copy.processing.nonlinearNeutralize((step.fields ?? []).map((field: string) => field.replaceAll("_", " ")).join(list))}${(step.strength ?? 1) === 1 ? "" : copy.processing.atStrength(step.strength)}`,
  custom: (step) => copy.processing.custom(step.method),
};
const TRANSFORM: Record<string, (step: Record<string, any>) => string> = {
  pca: (step) => (step.components ? copy.transform.pcaComponents(step.components) : copy.transform.pca),
  orthogonal: () => copy.transform.orthogonal,
  whiten: () => copy.transform.whiten,
  zca: () => copy.transform.zca,
  custom: (step) => copy.transform.custom(step.method),
};

/** What is done to the features across stocks each day, one line per step, in the engine's words (raqs.strategies);
 * a step's scope is named only when it leaves a feature out. */
function processing(content: Record<string, any>): string[] {
  const count = 1 + (content.extra_features?.length ?? 0);
  const scope = (features: number[] = []) => (features.length && new Set(features).size < count ? copy.scope([...features].sort((a, b) => a - b).map((index) => index + 1).join(list)) : "");
  return [
    ...(content.processing ?? []).map((step: Record<string, any>) => `${copy.processingLine((PROCESSING[step.kind] ?? (() => step.kind))(step))}${scope(step.features)}`),
    ...(content.transforms ?? []).map((step: Record<string, any>) => copy.transformLine((TRANSFORM[step.kind] ?? (() => step.kind))(step))),
  ];
}

/** How a strategy's features become one signal, one line per setting so versions compare line by line. */
function combination(content: Record<string, any>): string[] {
  const spec = content.composition ?? {};
  if (!content.extra_features?.length || (spec.kind ?? "first") === "first") return [];
  const words = copy.combination;
  const method = { equal: words.equal, fixed: words.fixed((spec.weights ?? []).join(list)), ic: words.ic, icir_ratio: words.icirRatio, icir: words.icir, icir_net_cost: words.icirNetCost, custom: words.custom(spec.method) }[spec.kind as string] ?? spec.kind;
  const estimated = words.estimatedOn(spec.lookback ?? 63, spec.refit_every ?? 5);
  if (spec.kind === "custom") return [words.combinedBy(method), estimated];
  if (!["ic", "icir_ratio", "icir", "icir_net_cost"].includes(spec.kind)) return [words.combinedBy(method)];
  const fallback = { equal: words.equal, hold: words.hold, raise: words.raise }[(spec.no_direction_policy ?? "equal") as string];
  return [words.combinedBy(`${method}${spec.nonnegative === false ? "" : words.noNegative}`), estimated, words.noDirection(`${fallback}`)];
}

/** How the selected names are weighted, in the engine's words (raqs.strategies); nothing for equal weights. */
function holdings(content: Record<string, any>): string {
  const spec = content.portfolio ?? {};
  const words = copy.weighting;
  const method = {
    min_variance: words.minVariance,
    mean_variance: words.meanVariance,
    erc: words.erc,
    hrp: words.hrp,
    herc: words.herc,
    black_litterman: words.blackLitterman,
    dynamic_mpo: words.dynamicMpo,
    robust_mvo: words.robustMvo,
    custom: words.custom(spec.method),
  }[spec.kind as string];
  return method ? words.then(method) : "";
}

/** Each unit a rebalance counts in, as a span of one or more of it. */
const SPANS: Record<string, (n: number) => string> = { minute: copy.cadence.minutes, hour: copy.cadence.hours, week: copy.cadence.weeks, month: copy.cadence.months, quarter: copy.cadence.quarters, year: copy.cadence.years };

/** When a strategy trades, in the engine's words (raqs.strategies). */
function cadence(content: Record<string, any>): string {
  const words = copy.cadence;
  const spec = content.rebalance;
  if (!spec) return words.every(words.tradingDays(content.rebalance_every));
  if (spec.unit === "dates") return words.onDates(spec.dates?.length ?? 0);
  const every = spec.every ?? 1;
  const offset = spec.session_offset ?? 0;
  if (["bar", "session", "minute", "hour"].includes(spec.unit ?? "bar")) {
    const intraday = spec.unit === "minute" || spec.unit === "hour";
    const start = offset && !intraday ? words.cycleStart(offset) : "";
    return `${words.every((intraday ? SPANS[spec.unit]! : words.tradingDays)(every))}${start}`;
  }
  const day = spec.anchor === "last" ? (offset < 0 ? words.fromEnd(1 - offset) : words.lastDay) : words.nthDay(offset + 1);
  const span = SPANS[spec.unit] ?? ((n: number) => (n === 1 ? spec.unit : `${n} ${spec.unit}s`));
  return words.anchored(span(every), day);
}

/** What a version puts in use: a strategy's rules, an agent's definition, or other content. */
export function textOf(kind: string, content: Record<string, any>): string {
  if (kind === "strategy") {
    const words = copy.strategy;
    return [
      words.signal(content.expression),
      ...(content.extra_features ?? []).map((feature: string, index: number) => words.feature(index + 2, feature)),
      ...(content.universe ? [words.universe(content.universe.method, content.universe.lookback ?? 20)] : []),
      ...processing(content),
      ...combination(content),
      words.holdings(content.top_k, holdings(content), cadence(content)),
      ...(content.min_signal != null ? [words.threshold(content.min_signal)] : []),
      ...(content.model && content.model !== "factor" ? [words.model(content.regression?.algorithm === "custom" ? words.customModel(content.regression.method) : content.model)] : []),
    ].join("\n");
  }
  if (kind === "agent") {
    const words = copy.agent;
    // Everything a change can touch that changes how the agent works or how it is listed.
    return [
      ...(content.card?.summary ? [words.summary(content.card.summary)] : []),
      // Definitions from before roles moved to the organization (2026-10-21) carried the role themselves.
      ...(content.role ? [words.owns((content.role.owns ?? []).join(clause)), words.doesNotDo((content.role.notOwns ?? []).join(clause))] : []),
      words.canUse((content.capabilities ?? []).map((name: string) => CAPABILITY[name] ?? name).join(clause) || words.conversationOnly),
      ...(content.assets?.length ? [words.skills(content.assets.map((ref: string) => ref.split("@")[0]).join(clause))] : []),
      copy.strategy.model(content.model ? words.reasoning(content.model.modelId, content.model.thinking) : words.platformDefault),
      // Definitions from before Playbooks carried the instructions themselves.
      ...(content.instructions ? ["", String(content.instructions)] : []),
    ].join("\n");
  }
  if (kind === "playbook") return String(content.instructions ?? "");
  // A custom method any study can name (platform design §53): what it is for, its layer, and its code as it runs.
  if (kind === "custom_method") return [copy.method.layer(content.layer), copy.method.does(content.description), ...(content.parameters && Object.keys(content.parameters).length ? [copy.method.parameters(JSON.stringify(content.parameters))] : []), "", String(content.code ?? "")].join("\n");
  if (kind === "memory_entry") return String(content.text ?? "");
  if (kind === "usercard") return (content.lines ?? []).map((line: { text?: string }) => String(line.text ?? "")).join("\n");
  return JSON.stringify(content, null, 1);
}

/** A skill as the files of its package: SKILL.md, then its references and scripts. */
export function filesOf(content: Record<string, any>): PackageFile[] {
  return [
    { path: "SKILL.md", text: String(content.instructions ?? "") },
    ...(content.references ?? []).map((item: PackageFile) => ({ path: `references/${item.path}`, text: item.text })),
    ...(content.scripts ?? []).map((item: PackageFile) => ({ path: `scripts/${item.path}`, text: item.text })),
  ];
}
