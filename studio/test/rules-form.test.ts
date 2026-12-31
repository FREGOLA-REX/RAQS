import assert from "node:assert/strict";
import { test } from "node:test";
import { readRulesDraft, rulesDraftOf, type StrategyRules } from "../web/src/strategies/rulesForm.ts";
import { costFacts } from "../web/src/ui/names.ts";

const rules: StrategyRules = { digest: "original", measurement: { fee_bps: 5, slippage_bps: 2, sell_tax: "flat", sell_tax_bps: 0, execution: { price: "next_open" } }, objective: "net_return", drawdown_not_worse: true, max_features: 8, max_turnover: null, described: "Recorded measurement", better_means: "Higher net return", history: [] };
const draft = () => ({ ...rulesDraftOf(rules), reason: "Changed cost assumption" });

test("an empty monetary input is never serialized as a free trade; explicit zero and fractional fees are kept", () => {
  for (const fee of ["", " ", "NaN", "Infinity", "-1", "1000.1"]) assert.equal(readRulesDraft({ ...draft(), fee }).field, "fee");
  const zero = readRulesDraft({ ...draft(), fee: "0", slippage: "0.25" });
  assert.equal(zero.value?.changes.measurement.fee_bps, 0);
  assert.equal(zero.value?.changes.measurement.slippage_bps, 0.25);
  assert.equal(readRulesDraft({ ...draft(), fee: "1000" }).value?.changes.measurement.fee_bps, 1000);
});

test("feature and turnover limits keep their original meaning, including the optional no-limit value", () => {
  for (const features of ["", "0", "1.5", "65"]) assert.equal(readRulesDraft({ ...draft(), features }).field, "features");
  for (const turnover of ["0", "-1", "NaN", "501"]) assert.equal(readRulesDraft({ ...draft(), turnover }).field, "turnover");
  assert.equal(readRulesDraft({ ...draft(), turnover: "" }).value?.changes.max_turnover, null);
  assert.equal(readRulesDraft({ ...draft(), turnover: "0.5" }).value?.changes.max_turnover, 0.5);
});

test("date-based tax is distinct from an additional flat charge, and missing saved inputs stay unrecorded", () => {
  assert.equal(readRulesDraft({ ...draft(), tax: "flat", taxBps: "" }).field, "taxBps");
  const dated = readRulesDraft({ ...draft(), tax: "a_share", taxBps: "10" });
  assert.equal(dated.value?.changes.measurement.sell_tax, "a_share");
  assert.equal(dated.value?.changes.measurement.sell_tax_bps, 0);
  const missing = rulesDraftOf({ ...rules, measurement: {} });
  assert.deepEqual([missing.fee, missing.slippage, missing.fill, missing.tax], ["", "", "", "unknown"]);
  assert.equal(readRulesDraft({ ...draft(), fill: "" }).field, "fill");
  assert.equal(readRulesDraft({ ...draft(), tax: "unknown" }).field, "tax");
});

test("cost reading preserves cash and price slippage, minimum fees, impact and the recorded tax model", () => {
  const rows = new Map(costFacts({ fee_bps: 5, slippage_bps: 2, price_slippage_bps: 3, min_fee: 7, impact_cost: 0.1, sell_tax_bps: 0 }, "a_share"));
  assert.equal(rows.get("Cash slippage per side"), "2 bps");
  assert.equal(rows.get("Price slippage"), "3 bps");
  assert.equal(rows.get("Minimum commission"), "7 in account currency");
  assert.match(rows.get("Market impact")!, /^0.1 ×/);
  assert.match(rows.get("Sell tax")!, /trade date/);
  assert(costFacts({}).every(([, value]) => /not specified/i.test(value)));
  // Cash slippage by tier (platform design §68), in the engine's words.
  const tiered = new Map(costFacts({ fee_bps: 2.5, slippage_bps: 8, slippage_tiers: [{ member_of: "hs300", bps: 4 }, { min_adv_yuan: 5e8, adv_days: 20, bps: 6 }] }));
  assert.equal(tiered.get("Cash slippage per side"), "4 bps for CSI 300 members, 6 bps for names trading at least ¥500,000,000 a day over the 20 sessions before, 8 bps otherwise");
});
