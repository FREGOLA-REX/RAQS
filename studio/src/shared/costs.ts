// Declared costs and index names in the words researchers use: one wording for the web's cards and reports and for
// the platform's own records agents read (the team record, C1 r52 finding 137). The words are English by default; the
// web passes its viewer's language (§239), so the records agents read stay as they were.

/** Index codes as researchers name them. */
export const INDEXES: Record<string, string> = { sz50: "SSE 50", hs300: "CSI 300", zz500: "CSI 500", zz1000: "CSI 1000" };

/** The words of declared costs, in English. */
export const COST_WORDS = {
  indexes: INDEXES,
  aShareSellTax: "A-share stamp duty on sells by trade date",
  sellTaxNotSpecified: "Sell tax not specified",
  noSellTax: "No sell tax",
  sellTax: (rate: number) => `${rate} bps tax on sells`,
  bps: (value: number) => `${value} bps`,
  notSpecified: "Not specified",
  memberTier: (bps: number, index: string) => `${bps} bps for ${index} members`,
  liquidityTier: (bps: number, yuan: string, sessions: number) => `${bps} bps for names trading at least ¥${yuan} a day over the ${sessions} sessions before`,
  tiers: (parts: string, otherwise: string) => `${parts}, ${otherwise} otherwise`,
  list: ", ",
  commission: "Commission per side",
  cashSlippage: "Cash slippage per side",
  flatExecutionCharge: "Flat execution charge per side",
  sellTaxLabel: "Sell tax",
  priceSlippage: "Price slippage",
  minimumCommission: "Minimum commission",
  noMinimum: "No minimum",
  minimumFee: (fee: number) => `${fee} in account currency`,
  marketImpact: "Market impact",
  notModeled: "Not modeled",
  impact: (coefficient: number) => `${coefficient} × (fill value / bar value)²`,
  impactSqrtAdv: (coefficient: number) => `${coefficient} × √(fill value / ADV)`,
  impactLinear: (coefficient: number) => `${coefficient} × (fill value / bar value)`,
  impactCalibration: "Impact calibration",
  executionDelay: "Execution delay",
  delayBars: (bars: number) => `${bars} bar${bars === 1 ? "" : "s"}`,
};
export type CostWords = Readonly<typeof COST_WORDS>;

/** An index as researchers name it ("SSE 50", not the data source's code "sz50"). */
export const indexName = (code: string, indexes: Readonly<Record<string, string>> = INDEXES) => (Object.hasOwn(indexes, code) ? indexes[code]! : code.toUpperCase());

/** A zero fixed rate does not make a date-based tax model tax-free. Missing input stays unknown. */
export function sellTaxLabel(model: unknown, rate: unknown, words: CostWords = COST_WORDS): string {
  if (model === "a_share") return words.aShareSellTax;
  if (model !== undefined && model !== "flat") return words.sellTaxNotSpecified;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return words.sellTaxNotSpecified;
  return rate === 0 ? words.noSellTax : words.sellTax(rate);
}

const costBps = (value: number | undefined, words: CostWords) => typeof value === "number" && Number.isFinite(value) ? words.bps(value) : words.notSpecified;
export type SlippageTier = { bps: number; member_of?: string | null; min_adv_yuan?: number | null; adv_days?: number };
/** Cash slippage per side, by tier where the measurement declares tiers (platform design §68): each tier's rate and
 * who pays it, then everyone else's, as the engine describes it. */
export function slippageText(flat: number | undefined, tiers?: readonly SlippageTier[] | null, words: CostWords = COST_WORDS): string {
  if (!tiers?.length) return costBps(flat, words);
  const parts = tiers.map((tier) =>
    tier.member_of
      ? words.memberTier(tier.bps, Object.hasOwn(words.indexes, tier.member_of) ? words.indexes[tier.member_of]! : tier.member_of)
      : words.liquidityTier(tier.bps, Math.round(tier.min_adv_yuan ?? 0).toLocaleString("en-US"), tier.adv_days ?? 20),
  );
  return words.tiers(parts.join(words.list), costBps(flat, words));
}
type Fact = [string, string];
/** The same declared costs in a report, its export and the strategy's measurement reader. */
export function costFacts(
  costs: {
    fee_bps?: number | null;
    slippage_bps?: number | null;
    flat_execution_charge_bps?: number | null;
    cost_basis?: string;
    slippage_tiers?: readonly SlippageTier[];
    sell_tax_model?: unknown;
    sell_tax_bps?: number | null;
    price_slippage_bps?: number | null;
    min_fee?: number | null;
    impact_cost?: number | null;
    impact_model?: string | null;
    impact_calibration?: string | null;
    execution_delay_bars?: number | null;
  },
  taxModel?: unknown,
  words: CostWords = COST_WORDS,
): [Fact, Fact, Fact, Fact, Fact, Fact, ...Fact[]] {
  const effectiveTaxModel = costs.sell_tax_model ?? taxModel;
  const flatOnly =
    costs.fee_bps == null &&
    costs.slippage_bps == null &&
    typeof costs.flat_execution_charge_bps === "number" &&
    Number.isFinite(costs.flat_execution_charge_bps);
  const first: Fact = flatOnly
    ? [words.flatExecutionCharge, costBps(costs.flat_execution_charge_bps ?? undefined, words)]
    : [words.commission, costBps(costs.fee_bps ?? undefined, words)];
  const second: Fact = flatOnly
    ? ["", ""]
    : [words.cashSlippage, slippageText(costs.slippage_bps ?? undefined, costs.slippage_tiers, words)];
  const impactLabel = (() => {
    const model = typeof costs.impact_model === "string" ? costs.impact_model.trim().toLowerCase() : "";
    if (model === "none") return words.notModeled;
    if (costs.impact_cost == null) return words.notSpecified;
    if (costs.impact_cost === 0) return words.notModeled;
    if (model === "sqrt_adv" || model === "square_root") return words.impactSqrtAdv(costs.impact_cost);
    if (model === "linear") return words.impactLinear(costs.impact_cost);
    return words.impact(costs.impact_cost);
  })();
  return [
    first,
    second,
    [words.sellTaxLabel, sellTaxLabel(effectiveTaxModel, costs.sell_tax_bps, words)],
    [words.priceSlippage, costBps(costs.price_slippage_bps ?? undefined, words)],
    [words.minimumCommission, typeof costs.min_fee !== "number" ? words.notSpecified : costs.min_fee === 0 ? words.noMinimum : words.minimumFee(costs.min_fee)],
    [words.marketImpact, impactLabel],
    ...(typeof costs.impact_calibration === "string" && costs.impact_calibration.trim()
      ? [[words.impactCalibration, costs.impact_calibration.trim()] as Fact]
      : []),
    ...(typeof costs.execution_delay_bars === "number" && costs.execution_delay_bars > 0
      ? [[words.executionDelay, words.delayBars(costs.execution_delay_bars)] as Fact]
      : []),
  ];
}
