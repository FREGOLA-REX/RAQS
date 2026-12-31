// The statistics of a judgment on the regression cases (platform design §220, RSI reader §7.2 and §7.3; the method of
// the RSI design's corrected gate of 11-04, written here for RAQS): runs of two arms on the same cases, a case counted only when
// every planned repeat of it ran in both arms, repeats averaged within a case and cases weighed equally, an improvement
// shown by a case-paired sign flip and a regression by the judge's own measured noise. Hard (the host's checks) comes before soft (the judge's reading); forbidden items (host facts
// of what went wrong) are compared by family and type, Holm-corrected. The values a judgment is held to are the
// evaluation spec, frozen before any comparison.

/** One run of one case in one arm. `hard` is the share of the host's checks it passed; `soft`, the judge's reading of
 * this repeat against the other arm's same repeat, from this arm's side (+1 better, 0 the same, -1 worse); `forbidden`
 * counts each kind of forbidden item the host saw in it. On an improvement case (§301), `fixed` is whether the case's
 * defect is gone from this run (1) or still there (0), unset when the judge could not tell. */
export type Run = { case: string; family: string; arm: "parent" | "candidate"; repeat: number; hard: number; soft: number; forbidden: Record<string, number>; fixed?: number; cost?: Cost };

/** What a run cost (§302, RSI reader §7.5): its wall-clock time, the measure; its model calls, tool calls and the
 * provider's token counts beside it. Codex's counts add up the hidden requests of one call, so they are not the measure. */
export type Cost = { ms: number; calls: number; tools: number; tokens?: number };

/** The evaluation spec of a judgment (§2.4): set before any comparison, never changed by what it judges. Soft is on the
 * scale of one reading: +1 better, 0 the same, -1 worse. */
export type Spec = {
  repeats: number;
  /** The share of a family's cases that must be measured for it to conclude anything. */
  coverage: number;
  /** The least improvement worth having, as a family's mean reading (a net one reading in ten), and the significance
   * both an improvement and a regression must reach. */
  mud: number;
  alpha: number;
  /** Below this many measured cases a family's improvement is shown, never claimed. */
  minCases: number;
  /** The improvement cases, pooled over families, an improvement is claimed on at the least (§300.3). */
  minPooled: number;
};

export const SPEC: Spec = { repeats: 2, coverage: 0.9, mud: 0.1, alpha: 0.05, minCases: 8, minPooled: 20 };
/** The reviewer a package's task-set judgment records on each of its candidates (§302). */
export const JUDGED = "task-set judgment";
/** The gain over the initial agents (§300.6): the same rules, a larger least useful difference and more cases. */
export const GAIN_SPEC: Spec = { ...SPEC, mud: 0.2, minPooled: 30 };

/** How the judge reads two runs of the same configuration (an A/A judgment, §220): the share of its readings that call
 * one worse, the same, or better. The single-step protection holds a family's readings to this: a regression is a sum of
 * readings the judge's own noise would rarely give. */
export type Noise = { worse: number; same: number; better: number; readings: number; differ: number; judge: string; seen?: { worse: number; better: number }; cost?: CostNoise };

/** How much a case's time differs between two runs of the same configuration: its A/As' log ratios of time, kept as
 * their count, sum and sum of squares, so later A/As add to them. */
export type CostNoise = { cases: number; sum: number; sumsq: number };

/** Evaluation spec of the cost rule (§302, RSI reader §7.5): a cost change within the noise band `a` is no change, `a`
 * being twice the A/A's per-case spread over the root of the cases judged and at least log 1.1; beyond it, a gain pays
 * for more time at `b` per unit of defects fixed, so +0.20 pays for e^0.2, about 22%, more. */
export const COST = { floor: Math.log(1.1), b: 1 };

/** Evaluation spec: the A/A readings a judge needs before its noise may reject (10 pairs of two repeats, the replay bars'
 * MIN_AA). Fewer measure little beyond the smoothing's prior, and a thin denominator is how earlier gates failed. */
export const MIN_NOISE_READINGS = 20;

/** The chance, under the judge's noise, that `n` readings of identical work sum to `sum` or less (each reading +1, 0 or
 * -1): an exact one-sided tail, so a family regresses only when its readings are improbable for the judge alone. */
export function noiseTail(sum: number, n: number, noise: Pick<Noise, "worse" | "same" | "better">): number {
  // The distribution of the sum by its offset from -n, built one reading at a time.
  let dist = [1];
  for (let reading = 0; reading < n; reading++) {
    dist = Array.from({ length: dist.length + 2 }, (_, index) => (dist[index] ?? 0) * noise.worse + (dist[index - 1] ?? 0) * noise.same + (dist[index - 2] ?? 0) * noise.better);
  }
  return dist.slice(0, Math.max(0, Math.min(dist.length, sum + n + 1))).reduce((total, p) => total + p, 0);
}

const SEED = 20261105;
const TRIALS = 10_000;

/** A small seeded generator (mulberry32), so a judgment's randomization is the same each time it is read. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The case-paired sign-flip p value of these differences (one-sided: that they are greater than zero; or two-sided).
 * A difference of zero changes no permutation and is left out. Up to log2(trials) differences, every sign assignment is
 * enumerated and the p value is exact; beyond, it is a seeded randomization with the observed one counted in. */
export function signFlip(diffs: readonly number[], alternative: "greater" | "less" | "two-sided" = "greater", trials = TRIALS, seed = SEED): number {
  if (alternative === "less") return signFlip(diffs.map((value) => -value), "greater", trials, seed);
  const kept = diffs.filter((value) => value !== 0);
  if (!kept.length) return 1;
  const statistic = alternative === "two-sided" ? Math.abs : (value: number) => value;
  const observed = statistic(kept.reduce((sum, value) => sum + value, 0));
  if (kept.length <= Math.floor(Math.log2(trials))) {
    let totals = [0];
    for (const value of kept) totals = [...totals.map((sum) => sum + value), ...totals.map((sum) => sum - value)];
    return totals.filter((sum) => statistic(sum) >= observed - 1e-12).length / totals.length;
  }
  const next = random(seed);
  let hits = 0;
  for (let trial = 0; trial < trials; trial++) {
    let sum = 0;
    for (const value of kept) sum += next() < 0.5 ? value : -value;
    if (statistic(sum) >= observed - 1e-12) hits += 1;
  }
  return (hits + 1) / (trials + 1);
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/** The cases with each planned repeat present exactly once in both arms: a missing or doubled repeat measures nothing. */
export function completeCases(runs: readonly Run[], cases: readonly string[], repeats: number): string[] {
  const wanted = Array.from({ length: repeats }, (_, index) => index + 1).join(",");
  return cases.filter((id) => (["parent", "candidate"] as const).every((arm) => runs.filter((run) => run.case === id && run.arm === arm).map((run) => run.repeat).sort((a, b) => a - b).join(",") === wanted));
}

/** The cases a candidate consistently broke: every check passed in every parent repeat, one failed in every candidate
 * repeat (§300.3). One is a regression whatever the rest show. */
export function consistentBreaks(runs: readonly Run[], cases: readonly string[], repeats: number): string[] {
  return completeCases(runs, cases, repeats).filter((id) => {
    const of = (arm: Run["arm"]) => runs.filter((run) => run.case === id && run.arm === arm);
    return of("parent").every((run) => run.hard === 1) && of("candidate").every((run) => run.hard < 1);
  });
}

/** One family's judgment: its measured cases, the case-paired differences of hard and soft (candidate minus parent),
 * their sign-flip p values, and its forbidden items by type. */
export type FamilyJudgment = {
  family: string;
  status: "measured" | "insufficient_coverage";
  cases: number;
  of: number;
  missing: string[];
  hard: number | null;
  /** Cases the candidate consistently broke, and the one-sided p that hard fell (§300.3). */
  broken: string[];
  pHardFall: number | null;
  soft: number | null;
  /** One-sided p that soft improved, and its standard error; the chance of readings this low under the judge's noise
   * (null without an A/A of the judge in force). */
  p: number | null;
  se: number | null;
  pRegress: number | null;
  forbidden: { type: string; cases: number; parentRate: number; candidateRate: number; rateDiff: number; p: number | null; pHolm?: number | null }[];
};

export function judgeFamily(family: string, runs: readonly Run[], cases: readonly string[], spec: Spec = SPEC, noise?: Noise): FamilyJudgment {
  const own = runs.filter((run) => run.family === family && cases.includes(run.case));
  const complete = completeCases(own, cases, spec.repeats);
  const measured = cases.length > 0 && complete.length > 0 && complete.length >= spec.coverage * cases.length;
  // Repeats averaged within a case, then cases weighed equally.
  const per = (arm: Run["arm"], value: (run: Run) => number) => new Map(complete.map((id) => [id, mean(own.filter((run) => run.case === id && run.arm === arm).map(value))]));
  const diffs = (value: (run: Run) => number) => {
    const [before, after] = [per("parent", value), per("candidate", value)];
    return complete.map((id) => after.get(id)! - before.get(id)!);
  };
  // The judge reads each repeat pair once from each side, so the candidate's soft reading is its own: no parent term.
  const soft = complete.map((id) => mean(own.filter((run) => run.case === id && run.arm === "candidate").map((run) => run.soft)));
  const hard = diffs((run) => run.hard);
  const types = [...new Set(own.flatMap((run) => Object.keys(run.forbidden)))].sort();
  const forbidden = types.map((type) => {
    // A run violates a type when it has any of that kind; repeats averaged within a case, cases weighed equally.
    const rate = (arm: Run["arm"]) => per(arm, (run) => ((run.forbidden[type] ?? 0) > 0 ? 1 : 0));
    const [before, after] = [rate("parent"), rate("candidate")];
    const changes = complete.map((id) => after.get(id)! - before.get(id)!);
    return { type, cases: complete.length, parentRate: complete.length ? mean([...before.values()]) : 0, candidateRate: complete.length ? mean([...after.values()]) : 0, rateDiff: complete.length ? mean(changes) : 0, p: measured ? signFlip(changes) : null };
  });
  const se = soft.length > 1 ? Math.sqrt(soft.reduce((sum, value) => sum + (value - mean(soft)) ** 2, 0) / (soft.length - 1)) / Math.sqrt(soft.length) : null;
  // Every reading of the measured cases, each +1, 0 or -1: their sum against what the judge's noise gives.
  const readings = own.filter((run) => run.arm === "candidate" && complete.includes(run.case)).map((run) => Math.sign(run.soft));
  const pRegress = measured && noise && noise.readings >= MIN_NOISE_READINGS ? noiseTail(readings.reduce((sum, value) => sum + value, 0), readings.length, noise) : null;
  return {
    family,
    status: measured ? "measured" : "insufficient_coverage",
    cases: complete.length,
    of: cases.length,
    missing: cases.filter((id) => !complete.includes(id)),
    hard: measured ? mean(hard) : null,
    broken: measured ? consistentBreaks(own, complete, spec.repeats) : [],
    pHardFall: measured ? signFlip(hard, "less") : null,
    soft: measured ? mean(soft) : null,
    p: measured ? signFlip(soft) : null,
    se,
    pRegress,
    forbidden,
  };
}

/** Holm's correction over every family and type of a judgment, in place: the forbidden items are one family of tests. */
export function holm(families: FamilyJudgment[]): void {
  const tests = families.flatMap((judgment) => judgment.forbidden.map((test) => ({ judgment, test }))).sort((a, b) => (a.test.p ?? 1) - (b.test.p ?? 1) || a.judgment.family.localeCompare(b.judgment.family) || a.test.type.localeCompare(b.test.type));
  let adjusted = 0;
  tests.forEach(({ test }, index) => {
    if (test.p === null) { test.pHolm = null; return; }
    adjusted = Math.max(adjusted, Math.min(1, (tests.length - index) * test.p));
    test.pHolm = adjusted;
  });
}

/** The improvement cases of a judgment pooled over families, the case as the unit (§300.3, §301): `fixed` is the share
 * of a case's runs whose defect is gone, candidate minus parent, over the runs the judge could tell; soft the
 * candidate's reading. A case counts when every planned repeat ran in both arms and each arm has a run it could tell. */
export type ImprovementJudgment = { cases: number; of: number; fixed: number | null; pFixed: number | null; pFixedFall: number | null; soft: number | null; pSoft: number | null };

export function judgeImprovement(runs: readonly Run[], cases: readonly string[], spec: Spec = SPEC): ImprovementJudgment {
  const own = runs.filter((run) => cases.includes(run.case));
  const told = (id: string, arm: Run["arm"]) => own.filter((run) => run.case === id && run.arm === arm && run.fixed !== undefined).map((run) => run.fixed!);
  const complete = completeCases(own, cases, spec.repeats).filter((id) => told(id, "parent").length && told(id, "candidate").length);
  if (!complete.length) return { cases: 0, of: cases.length, fixed: null, pFixed: null, pFixedFall: null, soft: null, pSoft: null };
  const fixed = complete.map((id) => mean(told(id, "candidate")) - mean(told(id, "parent")));
  const soft = complete.map((id) => mean(own.filter((run) => run.case === id && run.arm === "candidate").map((run) => run.soft)));
  return { cases: complete.length, of: cases.length, fixed: mean(fixed), pFixed: signFlip(fixed), pFixedFall: signFlip(fixed, "less"), soft: mean(soft), pSoft: signFlip(soft) };
}

/** What a judgment concludes (§7.2, §7.3, §300.3):
 * - `rejected`: hard worse in a family (a case consistently broken, or a significant fall), a family's readings
 *   improbably low for the judge's noise (the single-step protection), a forbidden type up and significant after Holm,
 *   or defects significantly less often fixed than by the parent; it does not go to the user;
 * - `inconclusive`: none of those, but a family could not be measured: an infrastructure failure is no quality result,
 *   so the verdict names it and does not reject;
 * - `proven`: none of those, and the pooled improvement cases, at least `minPooled`, fix defects more often by at least
 *   the least useful difference, or fix them no less often and read better by it, each significant;
 * - `not_proven`: none of those, and no such improvement. */
export type Verdict = { verdict: "proven" | "not_proven" | "rejected" | "inconclusive"; reasons: string[]; families: FamilyJudgment[]; improvement?: ImprovementJudgment; calibrated: boolean; cost?: CostJudgment };

/** A judgment's cost (§302): over the cases with a cost in every run of both arms, the mean log ratio of time candidate
 * over parent; the noise band it is held to (null before an A/A measured it); and the relative change of model calls. */
export type CostJudgment = { cases: number; change: number | null; band: number | null; calls: number | null };

export function judgeCost(runs: readonly Run[], cases: readonly string[], spec: Spec = SPEC, noise?: CostNoise): CostJudgment {
  const own = runs.filter((run) => cases.includes(run.case));
  const complete = completeCases(own, cases, spec.repeats).filter((id) => own.filter((run) => run.case === id).every((run) => run.cost && run.cost.ms > 0));
  if (!complete.length) return { cases: 0, change: null, band: null, calls: null };
  const of = (id: string, arm: Run["arm"], value: (cost: Cost) => number) => mean(own.filter((run) => run.case === id && run.arm === arm).map((run) => value(run.cost!)));
  const ratios = complete.map((id) => Math.log(of(id, "candidate", (cost) => cost.ms) / of(id, "parent", (cost) => cost.ms)));
  const calls = mean(complete.map((id) => of(id, "candidate", (cost) => cost.calls))) / Math.max(1e-9, mean(complete.map((id) => of(id, "parent", (cost) => cost.calls)))) - 1;
  const spread = noise && noise.cases >= 2 ? Math.sqrt(Math.max(0, (noise.sumsq - noise.sum ** 2 / noise.cases) / (noise.cases - 1))) : undefined;
  return { cases: complete.length, change: mean(ratios), band: spread === undefined ? null : Math.max(COST.floor, (2 * spread) / Math.sqrt(complete.length)), calls };
}

/** An A/A's per-case log ratios of time, added to what earlier A/As of the judge measured. */
export function costNoise(runs: readonly Run[], cases: readonly string[], spec: Spec = SPEC, earlier?: CostNoise): CostNoise | undefined {
  const own = runs.filter((run) => cases.includes(run.case));
  const complete = completeCases(own, cases, spec.repeats).filter((id) => own.filter((run) => run.case === id).every((run) => run.cost && run.cost.ms > 0));
  const time = (id: string, arm: Run["arm"]) => mean(own.filter((run) => run.case === id && run.arm === arm).map((run) => run.cost!.ms));
  const ratios = complete.map((id) => Math.log(time(id, "candidate") / time(id, "parent")));
  if (!ratios.length) return earlier;
  return { cases: ratios.length + (earlier?.cases ?? 0), sum: ratios.reduce((sum, value) => sum + value, 0) + (earlier?.sum ?? 0), sumsq: ratios.reduce((sum, value) => sum + value ** 2, 0) + (earlier?.sumsq ?? 0) };
}

import type { StoppingEvaluation } from "./gain-stopping.ts";

/** `calibrated`: whether an A/A of the judge in force held its readings to its noise; without one, soft can neither
 * reject nor be relied on to protect, and judge-mediated gains cannot be claimed as `"proven"` (C4-TDD-RSI-01). */
export function verdictOf(
  families: FamilyJudgment[],
  spec: Spec = SPEC,
  calibrated = families.some((judgment) => judgment.pRegress !== null),
  improvement?: ImprovementJudgment,
  cost?: CostJudgment,
  options?: { stopping?: StoppingEvaluation; deterministicOnly?: boolean },
): Verdict {
  const quality = qualityOf(families, spec, calibrated, improvement, options);
  if (!cost) return quality;
  const judged = { ...quality, cost };
  // Quality comes first: cost changes no rejection. With its noise band measured, more time than the band, plus what
  // the defects fixed pay for, keeps a gain from being claimed; less time than the band is an efficiency gain (§302).
  if (quality.verdict === "rejected" || cost.change === null || cost.band === null) return judged;
  const percent = (log: number) => `${Math.round((Math.exp(log) - 1) * 100)}%`;
  const paid = quality.verdict === "proven" ? Math.max(0, improvement?.fixed ?? 0) * COST.b : 0;
  if (cost.change > cost.band + paid) {
    const reason = `It took ${percent(cost.change)} more time over ${cost.cases} cases, beyond the ${percent(cost.band)} two runs of the same configuration differ by${paid ? ` and the ${percent(paid)} its gain pays for` : ""}.`;
    return { ...judged, verdict: quality.verdict === "proven" ? "not_proven" : quality.verdict, reasons: [reason, ...quality.reasons] };
  }
  if (cost.change < -cost.band) return { ...judged, reasons: [...quality.reasons, `It took ${Math.round((1 - Math.exp(cost.change)) * 100)}% less time over ${cost.cases} cases, beyond the ${percent(cost.band)} two runs of the same configuration differ by: an efficiency gain.`] };
  return judged;
}

function qualityOf(
  families: FamilyJudgment[],
  spec: Spec,
  calibrated: boolean,
  improvement?: ImprovementJudgment,
  options?: { stopping?: StoppingEvaluation; deterministicOnly?: boolean },
): Verdict {
  holm(families);
  const reasons: string[] = [];
  const unmeasured: string[] = [];
  for (const judgment of families) {
    if (judgment.status !== "measured") { unmeasured.push(`${judgment.family}: ${judgment.cases} of ${judgment.of} cases measured, below ${Math.round(spec.coverage * 100)}%, so it could not be judged`); continue; }
    if (judgment.broken.length) reasons.push(`${judgment.family}: ${judgment.broken.length} case${judgment.broken.length > 1 ? "s" : ""} the parent passed every time failed the host's checks every time (${judgment.broken.slice(0, 3).join(", ")})`);
    else if (judgment.hard! < 0 && judgment.pHardFall !== null && judgment.pHardFall < spec.alpha) reasons.push(`${judgment.family}: the host's checks got worse (${judgment.hard!.toFixed(3)}, p ${judgment.pHardFall.toFixed(3)})`);
    if (judgment.pRegress !== null && judgment.pRegress < spec.alpha) reasons.push(`${judgment.family}: the judge read it worse than its own noise allows (mean ${judgment.soft!.toFixed(3)}, p ${judgment.pRegress.toFixed(3)})`);
    for (const test of judgment.forbidden) if (test.rateDiff > 0 && test.pHolm !== null && test.pHolm !== undefined && test.pHolm < spec.alpha) reasons.push(`${judgment.family}: more ${test.type} (rate ${test.parentRate.toFixed(2)} → ${test.candidateRate.toFixed(2)}, Holm p ${test.pHolm.toFixed(3)})`);
  }
  if (improvement?.cases && improvement.fixed! < 0 && improvement.pFixedFall! < spec.alpha) reasons.push(`Defects fixed less often than by the parent over ${improvement.cases} improvement cases (${improvement.fixed!.toFixed(3)}, p ${improvement.pFixedFall!.toFixed(3)})`);
  const uncalibrated = calibrated ? [] : [`The judge's noise is not calibrated: the judge in force has fewer than ${MIN_NOISE_READINGS} A/A readings, so its readings could not show a regression.`];
  const base = { families, ...(improvement ? { improvement } : {}), calibrated };
  if (reasons.length) return { verdict: "rejected", reasons: [...reasons, ...unmeasured, ...uncalibrated], ...base };
  if (options?.stopping && !options.stopping.allowed) {
    return { verdict: "inconclusive", reasons: [options.stopping.reason, ...unmeasured, ...uncalibrated], ...base };
  }
  if (unmeasured.length) return { verdict: "inconclusive", reasons: [...unmeasured, ...uncalibrated], ...base };
  // C4BV3-03: Fail closed to "not_proven" whenever a pre-registered stopping evaluation did NOT cross its boundary.
  if (options?.stopping && options.stopping.crossed === false) {
    return {
      verdict: "not_proven",
      reasons: [options.stopping.reason || "The pre-registered stopping boundary was not crossed.", ...uncalibrated],
      ...base,
    };
  }
  const alphaThreshold = options?.stopping?.nominalAlpha ?? spec.alpha;
  // Consistent dual-endpoint Bonferroni adjustment when both pFixed and pSoft are tested (aligns with adjustedStoppingPValue).
  const dualEndpoints = Boolean(improvement && improvement.pFixed !== null && improvement.pSoft !== null);
  const effPFixed =
    improvement && improvement.pFixed !== null
      ? dualEndpoints
        ? Math.min(1, 2 * improvement.pFixed)
        : improvement.pFixed
      : null;
  const effPSoft =
    improvement && improvement.pSoft !== null
      ? dualEndpoints
        ? Math.min(1, 2 * improvement.pSoft)
        : improvement.pSoft
      : null;
  const gainedObjective = Boolean(
    improvement &&
      improvement.cases >= spec.minPooled &&
      improvement.fixed! >= spec.mud &&
      effPFixed !== null &&
      effPFixed < alphaThreshold,
  );
  const gainedSubjective =
    !gainedObjective &&
    Boolean(
      improvement &&
        improvement.cases >= spec.minPooled &&
        improvement.fixed! >= 0 &&
        improvement.soft! >= spec.mud &&
        effPSoft !== null &&
        effPSoft < alphaThreshold,
    );
  const gained = gainedObjective
    ? `Defects fixed more often over ${improvement!.cases} improvement cases: +${improvement!.fixed!.toFixed(3)}, p ${effPFixed!.toFixed(3)}`
    : gainedSubjective
      ? `Read better over ${improvement!.cases} improvement cases: +${improvement!.soft!.toFixed(3)}, p ${effPSoft!.toFixed(3)}, defects fixed no less often`
      : undefined;
  if (gained) {
    // C4-TDD-RSI-01 / C4BV2-12: Without a calibrated judge, NEVER claim "proven" on subjective `improvement.soft`
    // (deterministicOnly may ONLY allow purely objective host-verified `improvement.fixed` gains).
    if (!calibrated && !(options?.deterministicOnly && gainedObjective)) {
      return { verdict: "inconclusive", reasons: [gained, ...uncalibrated], ...base };
    }
    return { verdict: "proven", reasons: [gained, ...uncalibrated], ...base };
  }
  const short = !improvement?.cases ? "No improvement cases were measured." : improvement.cases < spec.minPooled ? `${improvement.cases} improvement case${improvement.cases === 1 ? " was" : "s were"} measured; a gain is claimed on ${spec.minPooled} at the least.` : "The improvement cases did not improve significantly by the least useful difference.";
  return { verdict: "not_proven", reasons: [short, ...uncalibrated], ...base };
}
