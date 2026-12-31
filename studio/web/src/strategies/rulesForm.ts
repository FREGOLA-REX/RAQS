// The measurement editor's input contract. The host owns validation, versioning and all computation.
import { strategies as copy } from "../i18n/strategies.ts";
import { costFacts } from "../ui/names.ts";

export type Objective = "excess_return" | "net_return" | "sharpe";
export type StrategyRules = {
  digest: string;
  measurement: { fee_bps?: number; slippage_bps?: number; sell_tax?: "flat" | "a_share"; sell_tax_bps?: number; min_fee?: number; execution?: { price?: string; price_slippage_bps?: number; impact_cost?: number }; custom_costs?: { method: string } };
  objective: Objective;
  drawdown_not_worse: boolean;
  max_features: number;
  /** Annual turnover, buys plus sells, in multiples of equity; null means no limit. */
  max_turnover: number | null;
  described: string;
  better_means: string;
  history: { digest: string; reason: string; source: string; created: number; in_force: boolean }[];
};
export type RulesDraft = { fee: string; slippage: string; tax: "unknown" | "none" | "a_share" | "flat"; taxBps: string; fill: string; objective: Objective; drawdown: boolean; features: string; turnover: string; reason: string; base: string };

const OBJECTIVE_KEYS: Record<Objective, keyof typeof copy.rules.objectives> = {
  excess_return: "excessReturn",
  net_return: "netReturn",
  sharpe: "sharpe",
};

/** Render strategy measurement rules in the viewer's language instead of raw English engine prose (UX-POLISH-03). */
export function describeRulesCosts(rules: {
  measurement?: StrategyRules["measurement"] | Record<string, unknown> | null;
  described?: string;
}): string {
  const words = copy.rules;
  const measurement = rules.measurement as StrategyRules["measurement"] | undefined | null;
  if (!measurement || typeof measurement !== "object") return rules.described ?? "";
  const facts = costFacts(
    {
      ...measurement,
      price_slippage_bps: measurement.execution?.price_slippage_bps,
      impact_cost: measurement.execution?.impact_cost,
    } as Parameters<typeof costFacts>[0],
    measurement.sell_tax,
  ).map(([label, value]) => `${label}${words.factJoin}${value}`);
  const fillPrice = measurement.execution?.price;
  if (fillPrice === "next_open") facts.push(words.fillFact(words.nextOpen));
  else if (fillPrice === "next_close") facts.push(words.fillFact(words.nextClose));
  if (measurement.custom_costs?.method) facts.push(words.customMethod(measurement.custom_costs.method));
  return facts.length ? facts.join(words.costsSeparator) : (rules.described ?? "");
}

const BETTER_MEANS_RE =
  /^higher (after-cost return against the benchmark|after-cost return|Sharpe ratio) than (.+?) measured alike(, with a maximum drawdown no worse)?(?:, trading at most ([0-9.eE+-]+) times its equity a year, buys plus sells)?$/i;

/** Render "better means" criteria in the viewer's language from structured rules or canonical engine strings (UX-POLISH-03). */
export function describeBetterMeans(
  input:
    | { objective?: Objective; drawdown_not_worse?: boolean; max_turnover?: number | null; better_means?: string }
    | string,
  against?: string,
): string {
  const words = copy.rules;
  if (typeof input === "string") {
    const matched = BETTER_MEANS_RE.exec(input.trim());
    if (!matched) return input;
    const rawObj = matched[1]!.toLowerCase();
    const objectiveText =
      rawObj === "sharpe ratio"
        ? words.objectives.sharpe
        : rawObj === "after-cost return"
          ? words.objectives.netReturn
          : words.objectives.excessReturn;
    const rawAgainst = matched[2]!.trim();
    const againstText = against ?? (rawAgainst.toLowerCase() === "the version in use" ? words.againstInUse : rawAgainst);
    const hasDrawdown = Boolean(matched[3]);
    const turnover = matched[4] ?? null;
    return (
      words.betterHigherThan(objectiveText, againstText) +
      (hasDrawdown ? words.betterWithDrawdown : "") +
      (turnover ? words.betterWithTurnover(turnover) : "")
    );
  }
  if (input.objective && input.objective in OBJECTIVE_KEYS) {
    const objectiveText = words.objectives[OBJECTIVE_KEYS[input.objective]];
    // Extract custom "against" from engine's `better_means` if this is a question line against controls/baseline.
    let target = against ?? words.againstInUse;
    if (!against && input.better_means) {
      const matched = BETTER_MEANS_RE.exec(input.better_means.trim());
      if (matched && matched[2]!.trim().toLowerCase() !== "the version in use") {
        target = matched[2]!.trim();
      }
    }
    return (
      words.betterHigherThan(objectiveText, target) +
      (input.drawdown_not_worse ? words.betterWithDrawdown : "") +
      (input.max_turnover != null ? words.betterWithTurnover(String(input.max_turnover)) : "")
    );
  }
  return input.better_means ? describeBetterMeans(input.better_means, against) : "";
}

export const rulesDraftOf = (rules: StrategyRules): RulesDraft => ({
  fee: String(rules.measurement.fee_bps ?? ""), slippage: String(rules.measurement.slippage_bps ?? ""),
  tax: rules.measurement.sell_tax === "a_share" ? "a_share" : rules.measurement.sell_tax_bps == null ? "unknown" : rules.measurement.sell_tax_bps === 0 ? "none" : "flat",
  taxBps: String(rules.measurement.sell_tax_bps ?? ""), fill: rules.measurement.execution?.price ?? "",
  objective: rules.objective, drawdown: rules.drawdown_not_worse, features: String(rules.max_features),
  turnover: rules.max_turnover == null ? "" : String(rules.max_turnover), reason: "", base: rules.digest,
});

export function readRulesDraft(draft: RulesDraft) {
  const words = copy.rulesForm;
  const numeric = (value: string) => value.trim() ? Number(value) : NaN;
  const costs = [["fee", words.fee], ["slippage", words.slippage], ...(draft.tax === "flat" ? [["taxBps", words.sellTax]] : [])] as ["fee" | "slippage" | "taxBps", string][];
  for (const [field, label] of costs) {
    const value = numeric(draft[field]);
    if (!Number.isFinite(value) || value < 0 || value > 1000) return { field, problem: words.costRange(label) };
  }
  if (draft.tax === "unknown") return { field: "tax" as const, problem: words.taxModel };
  if (!["next_open", "next_close"].includes(draft.fill)) return { field: "fill" as const, problem: words.fillPrice };
  if (!["excess_return", "net_return", "sharpe"].includes(draft.objective)) return { field: "objective" as const, problem: words.objective };
  const features = numeric(draft.features), turnover = draft.turnover.trim() ? numeric(draft.turnover) : null;
  if (!Number.isInteger(features) || features < 1 || features > 64) return { field: "features" as const, problem: words.features };
  if (turnover !== null && (!Number.isFinite(turnover) || turnover <= 0 || turnover > 500)) return { field: "turnover" as const, problem: words.turnover };
  if (!draft.reason.trim()) return { field: "reason" as const, problem: words.reason };
  return { value: { reason: draft.reason.trim(), changes: {
    measurement: { fee_bps: numeric(draft.fee), slippage_bps: numeric(draft.slippage), sell_tax: draft.tax === "a_share" ? "a_share" as const : "flat" as const, sell_tax_bps: draft.tax === "flat" ? numeric(draft.taxBps) : 0, execution: { price: draft.fill } },
    objective: draft.objective, drawdown_not_worse: draft.drawdown, max_features: features, max_turnover: turnover,
  } } };
}
