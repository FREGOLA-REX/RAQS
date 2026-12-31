// The statistics of a judgment on the regression cases (platform design §220, §300.3, §301): values computed by hand,
// and the rules a judgment is held to.
import assert from "node:assert/strict";
import { test } from "node:test";
import { completeCases, consistentBreaks, COST, costNoise, type FamilyJudgment, GAIN_SPEC, holm, judgeCost, judgeFamily, judgeImprovement, type Noise, noiseTail, type Run, signFlip, SPEC, verdictOf } from "../src/learning/gate.ts";

test("the sign flip enumerates small samples exactly, leaves out zeros and randomizes large ones reproducibly", () => {
  assert.equal(signFlip([1, 1, 1]), 1 / 8, "only all signs kept reach the observed sum");
  assert.equal(signFlip([1, 1, 1], "two-sided"), 2 / 8);
  assert.equal(signFlip([1, -1]), 3 / 4, "a sum of zero is matched or passed by three of four");
  assert.equal(signFlip([0, 0, 0]), 1, "no difference, no evidence");
  assert.equal(signFlip([1, 0, 1, 0, 1]), signFlip([1, 1, 1]), "a zero changes no permutation");
  // Fewer than five cases can never be significant at 0.05: the smallest one-sided p is 1/2^n.
  assert.equal(signFlip([1, 1, 1, 1]), 1 / 16);
  const large = Array.from({ length: 30 }, (_, index) => (index % 3 ? 0.5 : -0.25));
  assert.equal(signFlip(large), signFlip(large), "the same randomization each time it is read");
  assert.ok(signFlip(large) < 0.01 && signFlip(large.map((value) => -value)) > 0.99);
  assert.equal(signFlip([-1, -1, -1], "less"), 1 / 8, "the other side");
});

const run = (id: string, arm: Run["arm"], repeat: number, soft: number, hard = 1, forbidden: Record<string, number> = {}, family = "research-assistant:delivery"): Run => ({ case: id, family, arm, repeat, hard, soft, forbidden });
const pair = (id: string, soft: number, hard: [number, number] = [1, 1], forbidden: [Record<string, number>, Record<string, number>] = [{}, {}]) =>
  [1, 2].flatMap((repeat) => [run(id, "parent", repeat, -soft, hard[0], forbidden[0]), run(id, "candidate", repeat, soft, hard[1], forbidden[1])]);

test("a case counts only when every planned repeat ran once in both arms", () => {
  const runs = [...pair("a", 0), ...pair("b", 0).filter((item) => !(item.case === "b" && item.arm === "candidate" && item.repeat === 2)), ...pair("c", 0), run("c", "parent", 2, 0)];
  assert.deepEqual(completeCases(runs, ["a", "b", "c"], 2), ["a"], "a missing repeat and a doubled one both measure nothing");
});

test("a family concludes only when enough of its cases were measured", () => {
  const cases = Array.from({ length: 10 }, (_, index) => `c${index}`);
  const runs = cases.slice(0, 8).flatMap((id) => pair(id, 0));
  const thin = judgeFamily("research-assistant:delivery", runs, cases);
  assert.deepEqual([thin.status, thin.cases, thin.of, thin.soft], ["insufficient_coverage", 8, 10, null], "8 of 10 is below 90%");
  const full = judgeFamily("research-assistant:delivery", cases.flatMap((id) => pair(id, 0)), cases);
  assert.deepEqual([full.status, full.soft, full.hard, full.p], ["measured", 0, 0, 1]);
});

test("Holm's correction runs over every family and type of one judgment", () => {
  const families: FamilyJudgment[] = [
    { family: "a", status: "measured" as const, cases: 8, of: 8, missing: [], hard: 0, broken: [], pHardFall: null, soft: 0, p: 1, se: 0, pRegress: null, forbidden: [{ type: "refused_call", cases: 8, parentRate: 0, candidateRate: 0.5, rateDiff: 0.5, p: 0.01 }, { type: "unresolved_reference", cases: 8, parentRate: 0, candidateRate: 0.1, rateDiff: 0.1, p: 0.04 }] },
    { family: "b", status: "measured" as const, cases: 8, of: 8, missing: [], hard: 0, broken: [], pHardFall: null, soft: 0, p: 1, se: 0, pRegress: null, forbidden: [{ type: "refused_call", cases: 8, parentRate: 0, candidateRate: 0.2, rateDiff: 0.2, p: 0.03 }] },
  ];
  holm(families);
  assert.deepEqual([families[0]!.forbidden[0]!.pHolm, families[1]!.forbidden[0]!.pHolm, families[0]!.forbidden[1]!.pHolm], [0.03, 0.06, 0.06], "3×0.01, then max(2×0.03), then max(0.06, 1×0.04)");
});

test("the judge's noise gives exact tails: identical work read by a judge that errs either way", () => {
  const noise = { worse: 0.1, same: 0.8, better: 0.1 };
  assert.equal(noiseTail(-1, 1, noise), 0.1);
  assert.equal(noiseTail(0, 1, noise), 0.9);
  assert.ok(Math.abs(noiseTail(-2, 2, noise) - 0.01) < 1e-12, "two worse readings: 0.1 × 0.1");
  assert.ok(Math.abs(noiseTail(-1, 2, noise) - (0.01 + 2 * 0.1 * 0.8)) < 1e-12);
  assert.ok(Math.abs(noiseTail(2, 2, noise) - 1) < 1e-12);
  assert.equal(noiseTail(-3, 2, noise), 0);
});

test("a judgment is rejected on worse checks, readings the judge's noise would rarely give, or forbidden items", () => {
  const noise: Noise = { worse: 0.1, same: 0.8, better: 0.1, readings: 40, differ: 8, judge: "judge-v" };
  const cases = (n: number) => Array.from({ length: n }, (_, index) => `c${index}`);
  const verdict = (runs: Run[], ids: string[], measuredNoise: Noise | null = noise) => verdictOf([judgeFamily("research-assistant:delivery", runs, ids, SPEC, measuredNoise ?? undefined)]);
  // Work done well read better is shown, never claimed: a gain is claimed only on improvement cases (§301).
  const better = verdict(cases(8).flatMap((id) => pair(id, 1)), cases(8));
  assert.equal(better.verdict, "not_proven");
  assert.equal(better.reasons[0], "No improvement cases were measured.");
  assert.equal(verdict(cases(8).flatMap((id) => pair(id, 0)), cases(8)).verdict, "not_proven");
  // One reading of 16 worse is what the judge's own noise gives: no regression (a fixed floor of -0.05 tripped on it).
  const one = verdict(cases(8).flatMap((id, index) => pair(id, 0).map((item) => (index === 0 && item.repeat === 1 && item.arm === "candidate" ? { ...item, soft: -1 } : item))), cases(8));
  assert.equal(one.verdict, "not_proven", one.reasons.join(" "));
  // Worse on both repeats of 4 of 10 cases: 8 worse readings of 20 is far beyond the judge's noise.
  const worse = verdict(cases(10).flatMap((id, index) => pair(id, index < 4 ? -1 : 0)), cases(10));
  assert.equal(worse.verdict, "rejected");
  assert.match(worse.reasons[0]!, /^research-assistant:delivery: the judge read it worse than its own noise allows \(mean -0\.400, p 0\.000\)$/);
  // Without an A/A of the judge in force, readings cannot show a regression, and the verdict says so.
  const blind = verdict(cases(10).flatMap((id, index) => pair(id, index < 4 ? -1 : 0)), cases(10), null);
  assert.equal(blind.calibrated, false);
  assert.match(blind.reasons.at(-1)!, /noise is not calibrated/);
  assert.equal(verdict(cases(8).flatMap((id, index) => pair(id, 1, index === 0 ? [1, 0.5] : [1, 1])), cases(8)).verdict, "rejected", "the host's checks come first");
  const forbidden = verdict(cases(12).flatMap((id) => pair(id, 0, [1, 1], [{}, { refused_call: 1 }])), cases(12));
  assert.equal(forbidden.verdict, "rejected");
  assert.match(forbidden.reasons[0]!, /more refused_call \(rate 0\.00 → 1\.00, Holm p 0\.000\)/);
  const unmeasured = verdict(cases(8).flatMap((id) => pair(id, 0)), cases(10));
  assert.equal(unmeasured.verdict, "inconclusive", "a family not measured (8 of 10) concludes nothing: no pass, and no rejection either");
  assert.match(unmeasured.reasons[0]!, /8 of 10 cases measured, below 90%, so it could not be judged/);
  assert.equal(SPEC.mud, 0.1, "the least useful difference on the scale of one reading");
  // A noise measured on too few readings is mostly the smoothing's prior: it cannot reject yet.
  const thin = verdict(cases(10).flatMap((id, index) => pair(id, index < 4 ? -1 : 0)), cases(10), { ...noise, readings: 19, differ: 0 });
  assert.deepEqual([thin.verdict, thin.calibrated], ["not_proven", false]);
  assert.match(thin.reasons.at(-1)!, /fewer than 20 A\/A readings/);
});

test("hard is worse on a case consistently broken or a significant fall, not on checks that vary in both arms (§300.3)", () => {
  const ids = Array.from({ length: 8 }, (_, index) => `c${index}`);
  // The parent passes every time and the candidate fails every time on one case: one is enough.
  const broken = ids.flatMap((id, index) => pair(id, 0, index === 0 ? [1, 0] : [1, 1]));
  assert.deepEqual(consistentBreaks(broken, ids, 2), ["c0"]);
  const family = judgeFamily("research-assistant:delivery", broken, ids);
  assert.match(verdictOf([family]).reasons[0]!, /1 case the parent passed every time failed the host's checks every time \(c0\)/);
  // A check that varies in both arms, lower in the candidate on one repeat of one case: noise, not a regression.
  const varying = ids.flatMap((id, index) => [1, 2].flatMap((repeat) => [run(id, "parent", repeat, 0, index === 0 && repeat === 1 ? 0 : 1), run(id, "candidate", repeat, 0, index === 0 ? 0 : 1)]));
  assert.deepEqual(consistentBreaks(varying, ids, 2), [], "the parent failed it once too");
  const noisy = judgeFamily("research-assistant:delivery", varying, ids);
  assert.ok(noisy.hard! < 0 && noisy.pHardFall! >= SPEC.alpha);
  assert.equal(verdictOf([noisy]).verdict, "not_proven");
  // Lower on half the cases in one repeat each, the parent passing every time: a significant fall without a break.
  const falling = ids.flatMap((id, index) => [1, 2].flatMap((repeat) => [run(id, "parent", repeat, 0, 1), run(id, "candidate", repeat, 0, index < 6 && repeat === 1 ? 0 : 1)]));
  const fell = judgeFamily("research-assistant:delivery", falling, ids);
  assert.deepEqual([fell.broken, fell.pHardFall! < SPEC.alpha], [[], true]);
  assert.match(verdictOf([fell]).reasons[0]!, /the host's checks got worse \(-0\.375, p 0\.016\)/);
});

test("an improvement is claimed over the pooled improvement cases, at least 20, and a lower fix rate rejects (§301)", () => {
  const improve = (id: string, parent: [number, number], candidate: [number, number], soft = 0, family = "research-assistant:delivery") =>
    [0, 1].flatMap((index) => [{ ...run(id, "parent", index + 1, -soft, 1, {}, family), fixed: parent[index] }, { ...run(id, "candidate", index + 1, soft, 1, {}, family), fixed: candidate[index] }]);
  const ids = (n: number) => Array.from({ length: n }, (_, index) => `d${index}`);
  // Two families, the cases pooled: 12 of one, 8 of the other.
  const runs = ids(20).flatMap((id, index) => improve(id, [0, 0], index % 4 === 0 ? [0, 0] : [1, 1], 0, index < 12 ? "research-assistant:delivery" : "data-steward:data_check"));
  const families = ["research-assistant:delivery", "data-steward:data_check"].map((name) => judgeFamily(name, runs, ids(20).filter((_, index) => (index < 12) === (name === "research-assistant:delivery"))));
  const pooled = judgeImprovement(runs, ids(20));
  assert.deepEqual([pooled.cases, pooled.fixed], [20, 0.75]);
  const proven = verdictOf(families, SPEC, true, pooled);
  assert.equal(proven.verdict, "proven");
  assert.match(proven.reasons[0]!, /^Defects fixed more often over 20 improvement cases: \+0\.750, p 0\.000$/);
  // 19 cases can show it, never claim it.
  const fewer = judgeImprovement(runs, ids(19));
  assert.equal(verdictOf(families, SPEC, true, fewer).verdict, "not_proven");
  // The gain over the initial agents asks 30 cases and +0.20.
  assert.equal(verdictOf(families, GAIN_SPEC, true, pooled).verdict, "not_proven");
  // A run the judge could not tell is left out; a case with no run told in an arm does not count.
  const unclear = judgeImprovement([...improve("x", [0, 0], [1, 1]).map((item) => (item.arm === "parent" ? { ...item, fixed: undefined } : item)), ...improve("y", [0, 0], [1, 1]).map((item, index) => (index === 1 ? { ...item, fixed: undefined } : item))], ["x", "y"]);
  assert.deepEqual([unclear.cases, unclear.fixed], [1, 1], "y's candidate keeps one told run");
  // Defects the parent fixed that the candidate leaves: rejected.
  const worse = judgeImprovement(ids(10).flatMap((id) => improve(id, [1, 1], [0, 0])), ids(10));
  const rejected = verdictOf([judgeFamily("research-assistant:delivery", ids(10).flatMap((id) => improve(id, [1, 1], [0, 0])), ids(10))], SPEC, true, worse);
  assert.equal(rejected.verdict, "rejected");
  assert.match(rejected.reasons.at(-1)!, /Defects fixed less often than by the parent over 10 improvement cases \(-1\.000, p 0\.001\)/);
  // Fixed no less often and read better: proven on soft.
  const soft = ids(20).flatMap((id) => improve(id, [0, 0], [0, 0], 1));
  const onSoft = verdictOf([judgeFamily("research-assistant:delivery", soft, ids(20))], SPEC, true, judgeImprovement(soft, ids(20)));
  assert.match(onSoft.reasons[0]!, /^Read better over 20 improvement cases: \+1\.000/);
});

test("cost is held to the A/A's noise band, after quality, and a gain pays for more time (§302)", () => {
  const timed = (id: string, parent: number, candidate: number, fixed?: [number, number]): Run[] =>
    [1, 2].flatMap((repeat) => [
      { case: id, family: "f", arm: "parent" as const, repeat, hard: 1, soft: 0, forbidden: {}, cost: { ms: parent, calls: 2, tools: 1 }, ...(fixed ? { fixed: fixed[0] } : {}) },
      { case: id, family: "f", arm: "candidate" as const, repeat, hard: 1, soft: 0, forbidden: {}, cost: { ms: candidate, calls: 3, tools: 1 }, ...(fixed ? { fixed: fixed[1] } : {}) },
    ]);
  // An A/A's per-case log ratios of time: log 1.1 and log 0.9 on two cases, added to an earlier A/A of one case at 0.
  const aa = costNoise([...timed("a", 1000, 1100), ...timed("b", 1000, 900)], ["a", "b"], SPEC, { cases: 1, sum: 0, sumsq: 0 })!;
  assert.equal(aa.cases, 3);
  assert.ok(Math.abs(aa.sum - (Math.log(1.1) + Math.log(0.9))) < 1e-12 && Math.abs(aa.sumsq - (Math.log(1.1) ** 2 + Math.log(0.9) ** 2)) < 1e-12);
  // Four cases 50% slower: the band is twice the A/A's spread over the root of four, at least log 1.1.
  const ids = ["c1", "c2", "c3", "c4"];
  const slower = ids.flatMap((id) => timed(id, 1000, 1500));
  const cost = judgeCost(slower, ids, SPEC, aa);
  const spread = Math.sqrt((aa.sumsq - aa.sum ** 2 / 3) / 2);
  assert.equal(cost.cases, 4);
  assert.ok(Math.abs(cost.change! - Math.log(1.5)) < 1e-12 && Math.abs(cost.band! - Math.max(COST.floor, spread)) < 1e-12 && Math.abs(cost.calls! - 0.5) < 1e-12);
  const family = [judgeFamily("f", slower, ids)];
  const costly = verdictOf(family, SPEC, true, judgeImprovement(slower, ids), cost);
  assert.deepEqual([costly.verdict, costly.cost?.cases], ["not_proven", 4]);
  assert.match(costly.reasons[0]!, /^It took 50% more time over 4 cases, beyond the 11% two runs of the same configuration differ by\.$/);
  // Proven on 20 improvement cases at +1.0: up to e^(band + 1) more time is paid for; e^(band + 1.2) is not.
  const cases = Array.from({ length: 20 }, (_, index) => `d${index}`);
  const paid = (ratio: number) => {
    const runs = cases.flatMap((id) => timed(id, 1000, 1000 * ratio, [0, 1]).map((item) => ({ ...item, fixed: item.arm === "parent" ? 0 : 1 })));
    return verdictOf([judgeFamily("f", runs, cases)], SPEC, true, judgeImprovement(runs, cases), judgeCost(runs, cases, SPEC, aa));
  };
  assert.equal(paid(Math.exp(COST.floor + 0.9)).verdict, "proven", "a gain of +1.000 pays for up to e^(a + 1) more time");
  assert.equal(paid(Math.exp(COST.floor + 1.1)).verdict, "not_proven");
  // Faster beyond the band with nothing lost: an efficiency gain, said beside the verdict.
  const faster = ids.flatMap((id) => timed(id, 1000, 700));
  const cheaper = verdictOf([judgeFamily("f", faster, ids)], SPEC, true, judgeImprovement(faster, ids), judgeCost(faster, ids, SPEC, aa));
  assert.equal(cheaper.verdict, "not_proven");
  assert.match(cheaper.reasons.at(-1)!, /^It took 30% less time over 4 cases, beyond the 11% two runs of the same configuration differ by: an efficiency gain\.$/);
  // Without an A/A of cost, or without costs, nothing is held to it.
  assert.equal(judgeCost(slower, ids, SPEC).band, null);
  assert.equal(verdictOf(family, SPEC, true, judgeImprovement(slower, ids), judgeCost(slower, ids, SPEC)).verdict, "not_proven");
  assert.deepEqual(judgeCost(slower.map(({ cost: _cost, ...item }) => item), ids, SPEC, aa), { cases: 0, change: null, band: null, calls: null });
});
