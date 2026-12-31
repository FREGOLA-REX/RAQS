// Pure deterministic case selection, budget allocation, and single-source-of-truth coverage projection
// for RSI-HIST-01. Zero I/O, zero Harness/Engine/SQLite dependencies:
// every selection returns its exact persisted CaseRef list alongside the CoverageReport projected directly
// from those chosen cases and the candidate's true scoped protection pool.

import { PLANNER, ROOT } from "../agents/organization.ts";
import { familyOf, improving } from "../shared/learning.ts";
import { SPEC } from "./gate.ts";
import type { CaseDefect, Sample, SampleTier } from "./curator.ts";

/** Evaluation spec (§2.4): the runs a judgment may use. */
export const JUDGMENT_RUNS = 160;
/** Evaluation spec (§302): the cases a package's study read that run beside its judgment as checks, at most; and, for a
 * skill it changes that other agents read, how many of those readers and how many of each one's cases it runs on. */
export const SEARCH_CASES = 5;
export const READERS = { agents: 3, cases: 2 } as const;
/** Evaluation spec (§304): the family whole planned requests are judged as. */
export const ACROSS = "work across members";

/** RSI-HIST-01 deterministic 4-bucket protection selector quotas. */
export type ProtectionBucket = "invariant" | "high_risk" | "lru_rotation" | "random_holdout";
export const PROTECTION_QUOTAS = {
  invariantFloor: 0.25,
  highRiskShare: 0.3,
  lruRotationShare: 0.25,
  randomHoldoutShare: 0.2,
} as const;

export type BucketCountSummary = Record<ProtectionBucket, { quota: number; selected: number; eligible: number }>;

export type CaseSourceKind =
  | "improvement"
  | "search"
  | "protection"
  | "reader_protection"
  | "plan_improvement"
  | "plan_protection";

export type CoverageBudgetAllocation = {
  totalCaseBudget: number;
  improvementSelected: number;
  searchSelected: number;
  planSelected: number;
  readerProtectionSelected: number;
  unusedReaderReservation?: number;
  protectionBudget: number;
  protectionSelected: number;
};

export type StratumCoverageSummary = {
  node: string;
  weight: number;
  caseBudget: number;
  improvementSelected: number;
  protectionBudget: number;
  protectionEligible: number;
  protectionSelected: number;
  invariantsEligible: number;
  invariantsSelected: number;
  randomHoldoutSelected: number;
  tested: boolean;
};

export type CoverageReport = {
  scope: {
    mode: "all" | "package" | "stratified" | "plan" | "mixed";
    nodes?: string[];
    excludedReadCount?: number;
  };
  budgetAllocation: CoverageBudgetAllocation;
  activeFamilies: string[];
  coveredFamilies: string[];
  uncovered_scope: string[];
  uncoveredInvariants: string[];
  oldestUncheckedAt: number | null;
  max_stale_age: number | null;
  needs_revalidation: { total: number; byReason: Record<string, number> };
  bucketCounts: BucketCountSummary;
  coverageDeficit: boolean;
  strata?: StratumCoverageSummary[];
  untestedStrata?: string[];
  environmentComplete?: boolean;
  targeted_vs_random_pass_rate?: {
    targeted: { cases: number; passRate: number | null };
    randomHoldout: { cases: number; passRate: number | null; ipwFailureRate: number | null };
  };
};

export type SelectedProtectionCase = {
  sample: Sample;
  bucket: ProtectionBucket;
  inclusionProb?: number;
};

export type SelectionOutcome = {
  cases: CaseRef[];
  scopedProtectionPool: Sample[];
  report: CoverageReport;
};

/** A case of a judgment. `search`: a case its package's study read, run as a check only (§302). */
export type CaseRef = {
  case: string;
  family: string;
  capture: string;
  node: string;
  defect?: CaseDefect;
  search?: true;
  plan?: true;
  sourceKind?: CaseSourceKind;
  bucket?: ProtectionBucket;
  inclusionProb?: number;
  tier?: SampleTier;
};

/** The improvement cases a change may be accepted on: kept, their defect's step runnable, read by no study, and their
 * defect standing under the rules in force (`stands`; every one when no ruler is given). */
export const acceptable = (samples: readonly Sample[], stands: (sample: Sample) => boolean = () => true): Sample[] =>
  samples.filter((sample) => improving(sample) && !sample.retired && !sample.seen && sample.defect && sample.replayable?.includes(sample.defect.node) && stands(sample));

const newest = (a: Sample, b: Sample) => b.at - a.at || a.root.localeCompare(b.root);

const improvementRef = (sample: Sample, search?: true, sourceKind?: CaseSourceKind): CaseRef => ({
  case: sample.root,
  family: familyOf(sample),
  capture: sample.capture,
  node: sample.defect!.node,
  defect: sample.defect!,
  ...(search ? { search } : {}),
  ...(sourceKind ? { sourceKind } : {}),
});

function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function seededPrng(seed: string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isHighRiskSample(sample: Sample): boolean {
  return Boolean(
    sample.needsRevalidation ||
      sample.tier === "high_risk" ||
      sample.source === "praised" ||
      sample.origin === "mechanism_probe",
  );
}

const compareLru = (a: Sample, b: Sample) =>
  (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0) ||
  (a.checkCount ?? 0) - (b.checkCount ?? 0) ||
  b.at - a.at ||
  a.root.localeCompare(b.root);

const compareHighRisk = (a: Sample, b: Sample) =>
  Number(Boolean(b.needsRevalidation)) - Number(Boolean(a.needsRevalidation)) ||
  Number(b.tier === "high_risk") - Number(a.tier === "high_risk") ||
  Number(b.origin === "mechanism_probe") - Number(a.origin === "mechanism_probe") ||
  compareLru(a, b);

function drawRoundRobinByFamily(
  candidates: readonly Sample[],
  limit: number,
  comparator: (a: Sample, b: Sample) => number,
  coveredFamilies: Set<string>,
  uncoveredFirst: boolean,
): Sample[] {
  if (limit <= 0 || !candidates.length) return [];
  const byFamily = new Map<string, Sample[]>();
  for (const item of candidates) {
    const fam = familyOf(item);
    const list = byFamily.get(fam);
    if (list) list.push(item);
    else byFamily.set(fam, [item]);
  }
  for (const list of byFamily.values()) list.sort(comparator);
  const families = [...byFamily.keys()].sort((a, b) => {
    const headA = byFamily.get(a)![0]!;
    const headB = byFamily.get(b)![0]!;
    if (uncoveredFirst) {
      const uncDiff = Number(coveredFamilies.has(a)) - Number(coveredFamilies.has(b));
      if (uncDiff !== 0) return uncDiff;
    }
    return comparator(headA, headB) || a.localeCompare(b);
  });
  const chosen: Sample[] = [];
  const cursors = new Map<string, number>(families.map((f) => [f, 0]));
  while (chosen.length < limit) {
    let progressed = false;
    for (const fam of families) {
      if (chosen.length >= limit) break;
      const list = byFamily.get(fam)!;
      const idx = cursors.get(fam)!;
      if (idx < list.length) {
        chosen.push(list[idx]!);
        cursors.set(fam, idx + 1);
        coveredFamilies.add(fam);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return chosen;
}

/** Deterministic 4-bucket protection selector (RSI-HIST-01, ).
 *  Bucket 1 (invariant): 25% floor & never dropped; deficit flagged if invariants > budget.
 *  Bucket 2 (high_risk): 30% round-robin across families (drift-flagged, high_risk, praised, mechanism probes).
 *  Bucket 3 (lru_rotation): covers uncovered active families first, then rotates oldest/least-checked cases.
 *  Bucket 4 (random_holdout): 20% (min 1 when remaining pool non-empty) uniform without replacement with exact inclusionProb. */
export function selectProtectionCases(
  pool: readonly Sample[],
  budget: number,
  options: { seed?: string; now?: number } = {},
): { selected: SelectedProtectionCase[]; report: CoverageReport } {
  const cap = Math.max(0, Math.floor(budget));
  const seed = options.seed ?? "default";
  const now = options.now ?? Date.now();
  const active = pool.filter((item) => !item.retired);
  const activeFamilies = [...new Set(active.map((item) => familyOf(item)))].sort();
  const taken = new Set<string>();
  const coveredFamilies = new Set<string>();
  const selected: SelectedProtectionCase[] = [];

  const invariants = active.filter((item) => item.tier === "invariant").sort(compareLru);
  const invQuota = Math.min(cap, Math.max(Math.ceil(cap * PROTECTION_QUOTAS.invariantFloor), invariants.length));
  for (const item of invariants.slice(0, cap)) {
    taken.add(item.root);
    coveredFamilies.add(familyOf(item));
    selected.push({ sample: item, bucket: "invariant" });
  }

  const highRiskEligible = active.filter((item) => !taken.has(item.root) && isHighRiskSample(item));
  const highRiskQuota = Math.min(Math.max(0, cap - selected.length), Math.ceil(cap * PROTECTION_QUOTAS.highRiskShare));
  const highRiskChosen = drawRoundRobinByFamily(highRiskEligible, highRiskQuota, compareHighRisk, coveredFamilies, false);
  for (const item of highRiskChosen) {
    taken.add(item.root);
    selected.push({ sample: item, bucket: "high_risk" });
  }

  const remainingForLruAndRandom = active.filter((item) => !taken.has(item.root));
  const slotsLeft = Math.max(0, cap - selected.length);
  const randReserve =
    slotsLeft > 0 && remainingForLruAndRandom.length > slotsLeft
      ? Math.min(slotsLeft, Math.max(1, Math.floor(cap * PROTECTION_QUOTAS.randomHoldoutShare)))
      : Math.min(slotsLeft, Math.floor(cap * PROTECTION_QUOTAS.randomHoldoutShare));
  const lruQuota = Math.max(0, slotsLeft - randReserve);
  const lruChosen = drawRoundRobinByFamily(remainingForLruAndRandom, lruQuota, compareLru, coveredFamilies, true);
  for (const item of lruChosen) {
    taken.add(item.root);
    selected.push({ sample: item, bucket: "lru_rotation" });
  }

  const remainingForRandom = active
    .filter((item) => !taken.has(item.root))
    .sort((a, b) => a.root.localeCompare(b.root));
  const randSlots = Math.min(Math.max(0, cap - selected.length), remainingForRandom.length);
  if (randSlots > 0) {
    const rng = seededPrng(seed);
    const shuffled = [...remainingForRandom];
    for (let i = 0; i < randSlots; i++) {
      const j = i + Math.floor(rng() * (shuffled.length - i));
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }
    const inclusionProb = randSlots / remainingForRandom.length;
    for (const item of shuffled.slice(0, randSlots)) {
      taken.add(item.root);
      coveredFamilies.add(familyOf(item));
      selected.push({ sample: item, bucket: "random_holdout", inclusionProb });
    }
  }

  const revalByReason: Record<string, number> = {};
  let revalTotal = 0;
  let oldestUncheckedAt: number | null = null;
  for (const item of active) {
    if (item.needsRevalidation) {
      revalTotal += 1;
      for (const reason of item.needsRevalidation.reasons) {
        revalByReason[reason] = (revalByReason[reason] ?? 0) + 1;
      }
    }
    const stamp = item.lastCheckedAt ?? item.at;
    if (oldestUncheckedAt === null || stamp < oldestUncheckedAt) oldestUncheckedAt = stamp;
  }

  const coveredList = [...coveredFamilies].sort();
  const uncovered = activeFamilies.filter((fam) => !coveredFamilies.has(fam));
  const bucketCounts: BucketCountSummary = {
    invariant: {
      quota: invQuota,
      selected: selected.filter((s) => s.bucket === "invariant").length,
      eligible: invariants.length,
    },
    high_risk: {
      quota: highRiskQuota,
      selected: selected.filter((s) => s.bucket === "high_risk").length,
      eligible: highRiskEligible.length,
    },
    lru_rotation: {
      quota: lruQuota,
      selected: selected.filter((s) => s.bucket === "lru_rotation").length,
      eligible: remainingForLruAndRandom.length,
    },
    random_holdout: {
      quota: randReserve,
      selected: selected.filter((s) => s.bucket === "random_holdout").length,
      eligible: remainingForRandom.length,
    },
  };

  const uncoveredInvariants = invariants
    .filter((item) => !taken.has(item.root))
    .map((item) => item.root)
    .sort();

  return {
    selected,
    report: {
      scope: { mode: "all" },
      budgetAllocation: {
        totalCaseBudget: cap,
        improvementSelected: 0,
        searchSelected: 0,
        planSelected: 0,
        readerProtectionSelected: 0,
        protectionBudget: cap,
        protectionSelected: selected.length,
      },
      activeFamilies,
      coveredFamilies: coveredList,
      uncovered_scope: uncovered,
      uncoveredInvariants,
      oldestUncheckedAt,
      max_stale_age: oldestUncheckedAt === null ? null : Math.max(0, now - oldestUncheckedAt),
      needs_revalidation: { total: revalTotal, byReason: revalByReason },
      bucketCounts,
      coverageDeficit: uncoveredInvariants.length > 0,
    },
  };
}

function toProtectRef(
  item: SelectedProtectionCase,
  node: string,
  includeBucketMeta: boolean,
  sourceKind?: CaseSourceKind,
): CaseRef {
  const base: CaseRef = {
    case: item.sample.root,
    family: familyOf(item.sample),
    capture: item.sample.capture,
    node,
  };
  if (includeBucketMeta) {
    if (sourceKind) base.sourceKind = sourceKind;
    base.bucket = item.bucket;
    if (item.inclusionProb !== undefined) base.inclusionProb = item.inclusionProb;
    if (item.sample.tier) base.tier = item.sample.tier;
  }
  return base;
}

function dedupeSamples(samples: readonly Sample[]): Sample[] {
  const byRoot = new Map<string, Sample>();
  for (const item of samples) {
    if (!item.retired && !byRoot.has(item.root)) byRoot.set(item.root, item);
  }
  return [...byRoot.values()];
}

function sumBucketQuotas(reports: readonly CoverageReport[]): Record<ProtectionBucket, number> {
  return {
    invariant: reports.reduce((acc, r) => acc + r.bucketCounts.invariant.quota, 0),
    high_risk: reports.reduce((acc, r) => acc + r.bucketCounts.high_risk.quota, 0),
    lru_rotation: reports.reduce((acc, r) => acc + r.bucketCounts.lru_rotation.quota, 0),
    random_holdout: reports.reduce((acc, r) => acc + r.bucketCounts.random_holdout.quota, 0),
  };
}

function sumBucketEligible(
  scopedActive: readonly Sample[],
  subReports?: readonly CoverageReport[],
): Record<ProtectionBucket, number> {
  if (subReports && subReports.length === 1) {
    const only = subReports[0]!.bucketCounts;
    return {
      invariant: only.invariant.eligible,
      high_risk: only.high_risk.eligible,
      lru_rotation: only.lru_rotation.eligible,
      random_holdout: only.random_holdout.eligible,
    };
  }
  const invariants = scopedActive.filter((s) => s.tier === "invariant");
  const invSet = new Set(invariants.map((s) => s.root));
  const highRisk = scopedActive.filter((s) => !invSet.has(s.root) && isHighRiskSample(s));
  const hrSet = new Set(highRisk.map((s) => s.root));
  const remaining = scopedActive.filter((s) => !invSet.has(s.root) && !hrSet.has(s.root));
  return {
    invariant: invariants.length,
    high_risk: highRisk.length,
    lru_rotation: remaining.length,
    random_holdout: remaining.length,
  };
}

/** Single-source-of-truth coverage summary projected DIRECTLY from the persisted `chosen` CaseRef list
 *  and the exact scoped protection pool — never re-runs selection or fabricates counts (CX-RSI-HIST-01A). */
export function summarizeCoverageFromSelection(args: {
  scope: CoverageReport["scope"];
  scopedProtectionPool: readonly Sample[];
  chosen: readonly CaseRef[];
  budgetAllocation: CoverageBudgetAllocation;
  now: number;
  subReports?: readonly CoverageReport[];
  strata?: StratumCoverageSummary[];
  environmentComplete?: boolean;
}): CoverageReport {
  const { scope, chosen, budgetAllocation, now, subReports, strata, environmentComplete } = args;
  const scopedActive = dedupeSamples(args.scopedProtectionPool);
  const sampleByRoot = new Map(scopedActive.map((item) => [item.root, item]));
  const activeFamilies = [...new Set(scopedActive.map((item) => familyOf(item)))].sort();

  const counted = chosen.filter((c) => !c.search);
  const coveredSet = new Set(counted.map((c) => c.family));
  const coveredFamilies = [...coveredSet].sort();
  const uncovered_scope = activeFamilies.filter((fam) => !coveredSet.has(fam));

  const actualProtection = counted.filter((c) => !c.defect);
  const selectedCounts: Record<ProtectionBucket, number> = {
    invariant: 0,
    high_risk: 0,
    lru_rotation: 0,
    random_holdout: 0,
  };
  for (const item of actualProtection) {
    const bucket: ProtectionBucket =
      item.bucket ?? (sampleByRoot.get(item.case)?.tier === "invariant" ? "invariant" : "lru_rotation");
    selectedCounts[bucket] += 1;
  }

  const eligibleCounts = sumBucketEligible(scopedActive, subReports);
  let quotas: Record<ProtectionBucket, number>;
  if (subReports && subReports.length > 0) {
    quotas = sumBucketQuotas(subReports);
  } else {
    const cap = Math.max(0, Math.floor(budgetAllocation.protectionBudget));
    const invQuota = Math.min(cap, Math.max(Math.ceil(cap * PROTECTION_QUOTAS.invariantFloor), eligibleCounts.invariant));
    const hrQuota = Math.min(Math.max(0, cap - selectedCounts.invariant), Math.ceil(cap * PROTECTION_QUOTAS.highRiskShare));
    const slotsLeft = Math.max(0, cap - selectedCounts.invariant - selectedCounts.high_risk);
    const randReserve =
      slotsLeft > 0 && eligibleCounts.lru_rotation > slotsLeft
        ? Math.min(slotsLeft, Math.max(1, Math.floor(cap * PROTECTION_QUOTAS.randomHoldoutShare)))
        : Math.min(slotsLeft, Math.floor(cap * PROTECTION_QUOTAS.randomHoldoutShare));
    quotas = {
      invariant: invQuota,
      high_risk: hrQuota,
      lru_rotation: Math.max(0, slotsLeft - randReserve),
      random_holdout: randReserve,
    };
  }

  const bucketCounts: BucketCountSummary = {
    invariant: { quota: quotas.invariant, selected: selectedCounts.invariant, eligible: eligibleCounts.invariant },
    high_risk: { quota: quotas.high_risk, selected: selectedCounts.high_risk, eligible: eligibleCounts.high_risk },
    lru_rotation: { quota: quotas.lru_rotation, selected: selectedCounts.lru_rotation, eligible: eligibleCounts.lru_rotation },
    random_holdout: { quota: quotas.random_holdout, selected: selectedCounts.random_holdout, eligible: eligibleCounts.random_holdout },
  };

  const selectedIds = new Set(counted.map((c) => c.case));
  const uncoveredInvariants = scopedActive
    .filter((item) => item.tier === "invariant" && !selectedIds.has(item.root))
    .map((item) => item.root)
    .sort();

  const revalByReason: Record<string, number> = {};
  let revalTotal = 0;
  let oldestUncheckedAt: number | null = null;
  for (const item of scopedActive) {
    if (item.needsRevalidation) {
      revalTotal += 1;
      for (const reason of item.needsRevalidation.reasons) {
        revalByReason[reason] = (revalByReason[reason] ?? 0) + 1;
      }
    }
    const stamp = item.lastCheckedAt ?? item.at;
    if (oldestUncheckedAt === null || stamp < oldestUncheckedAt) oldestUncheckedAt = stamp;
  }

  const untestedStrata = strata ? strata.filter((s) => !s.tested).map((s) => s.node) : undefined;
  return {
    scope,
    budgetAllocation,
    activeFamilies,
    coveredFamilies,
    uncovered_scope,
    uncoveredInvariants,
    oldestUncheckedAt,
    max_stale_age: oldestUncheckedAt === null ? null : Math.max(0, now - oldestUncheckedAt),
    needs_revalidation: { total: revalTotal, byReason: revalByReason },
    bucketCounts,
    coverageDeficit: uncoveredInvariants.length > 0,
    ...(strata ? { strata, untestedStrata } : {}),
    ...(environmentComplete !== undefined ? { environmentComplete } : {}),
  };
}

/** Ordinary judgment selection carrying its exact scoped coverage report in one shot (RSI-HIST-01). */
export function selectOrdinaryCases(
  samples: readonly Sample[],
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean; exclude?: ReadonlySet<string> },
): SelectionOutcome {
  const now = options?.now ?? Date.now();
  const excluded = options?.exclude;
  const most = Math.floor(runs / (2 * SPEC.repeats));
  const improve = acceptable(samples, stands)
    .filter((sample) => !excluded?.has(sample.root))
    .sort(newest)
    .slice(0, Math.floor(most / 2));
  const protectPool = samples.filter(
    (sample) => !improving(sample) && !sample.retired && sample.replayable?.length && !excluded?.has(sample.root),
  );
  const protectBudget = Math.max(0, most - improve.length);
  const { selected, report: subReport } = selectProtectionCases(protectPool, protectBudget, options);
  const meta = Boolean(options?.includeBucketMeta);
  const cases: CaseRef[] = [
    ...improve.map((sample) => improvementRef(sample, undefined, meta ? "improvement" : undefined)),
    ...selected.map((entry) =>
      toProtectRef(
        entry,
        entry.sample.replayable!.includes(entry.sample.agent ?? ROOT)
          ? (entry.sample.agent ?? ROOT)
          : entry.sample.replayable![0]!,
        meta,
        "protection",
      ),
    ),
  ];
  const report = summarizeCoverageFromSelection({
    scope: { mode: "all", ...(excluded?.size ? { excludedReadCount: excluded.size } : {}) },
    scopedProtectionPool: protectPool,
    chosen: cases,
    budgetAllocation: {
      totalCaseBudget: most,
      improvementSelected: improve.length,
      searchSelected: 0,
      planSelected: 0,
      readerProtectionSelected: 0,
      protectionBudget: protectBudget,
      protectionSelected: selected.length,
    },
    now,
    subReports: [subReport],
  });
  return { cases, scopedProtectionPool: protectPool, report };
}

/** The cases a judgment runs, using the deterministic 4-bucket protection selector (RSI-HIST-01). */
export function casesOf(
  samples: readonly Sample[],
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): CaseRef[] {
  return selectOrdinaryCases(samples, runs, stands, options).cases;
}

/** Package selection carrying exact candidate-scoped pool, non-double-counted budget allocation, and coverage report. */
export function selectPackageCases(
  samples: readonly Sample[],
  node: string,
  study: string,
  read: ReadonlySet<string>,
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  readers: readonly string[] = [],
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): SelectionOutcome {
  const now = options?.now ?? Date.now();
  const most = Math.max(0, Math.floor(runs / (2 * SPEC.repeats)));
  const search = samples
    .filter(
      (sample) =>
        improving(sample) &&
        !sample.retired &&
        sample.seen?.by === study &&
        sample.defect?.node === node &&
        sample.replayable?.includes(node) &&
        (!stands || stands(sample)),
    )
    .sort(newest)
    .slice(0, SEARCH_CASES);
  const done = (sample: Sample) => !improving(sample) && !sample.retired && !read.has(sample.root);
  const meta = Boolean(options?.includeBucketMeta);
  const others: CaseRef[] = [];
  const subReports: CoverageReport[] = [];
  const scopedPool: Sample[] = [];
  const scopedNodes: string[] = [node];
  let unusedReaderReservation = 0;

  for (const reader of readers.filter((item) => item !== node).slice(0, READERS.agents)) {
    const readerPool = samples.filter((item) => done(item) && item.replayable?.includes(reader) && !others.some((held) => held.case === item.root));
    scopedNodes.push(reader);
    scopedPool.push(...readerPool);
    const maxReaderSlot = Math.min(READERS.cases, Math.max(0, most - search.length - others.length));
    const effectiveReaderCap = Math.min(maxReaderSlot, readerPool.length);
    unusedReaderReservation += Math.max(0, maxReaderSlot - effectiveReaderCap);
    if (effectiveReaderCap > 0) {
      const { selected, report: rRep } = selectProtectionCases(readerPool, effectiveReaderCap, {
        ...options,
        seed: `${options?.seed ?? "pkg"}:${reader}`,
      });
      subReports.push(rRep);
      for (const entry of selected) others.push(toProtectRef(entry, reader, meta, "reader_protection"));
    }
  }
  const room = Math.max(0, most - search.length - others.length);
  const improve = acceptable(samples, stands)
    .filter((sample) => sample.defect!.node === node && !read.has(sample.root))
    .sort(newest)
    .slice(0, Math.floor(room / 2));
  const protectPool = samples.filter((sample) => done(sample) && sample.replayable?.includes(node) && !others.some((held) => held.case === sample.root));
  scopedPool.push(...protectPool);
  const nodeProtectBudget = Math.max(0, room - improve.length);
  const { selected: protectSelected, report: mainRep } = selectProtectionCases(protectPool, nodeProtectBudget, options);
  subReports.push(mainRep);
  const cases: CaseRef[] = [
    ...improve.map((sample) => improvementRef(sample, undefined, meta ? "improvement" : undefined)),
    ...protectSelected.map((entry) => toProtectRef(entry, node, meta, "protection")),
    ...others,
    ...search.map((sample) => improvementRef(sample, true, meta ? "search" : undefined)),
  ];
  const dedupedScope = dedupeSamples(scopedPool);
  // True available protection budget equals `nodeProtectBudget + others.length` (= `most - search - improve`),
  // never double-counting unused reader reservations that flowed back to `room`.
  const report = summarizeCoverageFromSelection({
    scope: { mode: "package", nodes: scopedNodes, excludedReadCount: read.size },
    scopedProtectionPool: dedupedScope,
    chosen: cases,
    budgetAllocation: {
      totalCaseBudget: most,
      improvementSelected: improve.length,
      searchSelected: search.length,
      planSelected: 0,
      readerProtectionSelected: others.length,
      ...(unusedReaderReservation > 0 ? { unusedReaderReservation } : {}),
      protectionBudget: nodeProtectBudget + others.length,
      protectionSelected: protectSelected.length + others.length,
    },
    now,
    subReports,
  });
  return { cases, scopedProtectionPool: dedupedScope, report };
}

/** The cases a package of `node`'s assets is judged on (§302), using the deterministic 4-bucket selector for protection. */
export function packageCases(
  samples: readonly Sample[],
  node: string,
  study: string,
  read: ReadonlySet<string>,
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  readers: readonly string[] = [],
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): CaseRef[] {
  return selectPackageCases(samples, node, study, read, runs, stands, readers, options).cases;
}

/** Iterative water-filling proportional allocation across ONLY active strata with remaining capacity,
 *  using Hamilton largest-remainder rounding so empty or capped strata never dilute valid weight ratios. */
function allocateStrataQuotas(
  strata: readonly { node: string; weight: number; order: number }[],
  caps: ReadonlyMap<string, number>,
  budget: number,
): Map<string, number> {
  const quota = new Map<string, number>(strata.map((s) => [s.node, 0]));
  let remaining = Math.max(0, Math.floor(budget));

  // Pass 1: 1-case fairness minimum per non-empty stratum in original order while budget lasts.
  for (const s of strata) {
    if (remaining <= 0) break;
    if ((caps.get(s.node) ?? 0) > 0) {
      quota.set(s.node, 1);
      remaining -= 1;
    }
  }

  // Pass 2 & 3: iterative water-filling over ONLY strata with remaining capacity.
  while (remaining > 0) {
    const active = strata.filter((s) => (quota.get(s.node) ?? 0) < (caps.get(s.node) ?? 0));
    if (!active.length) break;
    const totalWeight = active.reduce((sum, s) => sum + s.weight, 0);
    if (totalWeight <= 0) {
      let progressed = false;
      for (const s of active) {
        if (remaining <= 0) break;
        quota.set(s.node, (quota.get(s.node) ?? 0) + 1);
        remaining -= 1;
        progressed = true;
      }
      if (!progressed) break;
      continue;
    }
    const shares = active.map((s) => {
      const capLeft = (caps.get(s.node) ?? 0) - (quota.get(s.node) ?? 0);
      const exact = (remaining * s.weight) / totalWeight;
      const floored = Math.min(capLeft, Math.floor(exact));
      return { s, capLeft, exact, floored, remainder: exact - Math.floor(exact) };
    });
    let added = 0;
    for (const item of shares) {
      if (item.floored > 0) {
        quota.set(item.s.node, (quota.get(item.s.node) ?? 0) + item.floored);
        remaining -= item.floored;
        added += item.floored;
      }
    }
    if (remaining <= 0) break;
    // If any stratum saturated its cap during this round, redistribute the surplus proportionally in the next round.
    if (shares.some((item) => item.floored === item.capLeft && item.exact > item.capLeft) && added > 0) {
      continue;
    }
    // Pure rounding remainder (< active.length): Hamilton largest remainder (tie-break weight desc, original order asc).
    const ranked = shares
      .filter((item) => (quota.get(item.s.node) ?? 0) < (caps.get(item.s.node) ?? 0))
      .sort((a, b) => b.remainder - a.remainder || b.s.weight - a.s.weight || a.s.order - b.s.order);
    if (!ranked.length) break;
    let remAdded = 0;
    for (const item of ranked) {
      if (remaining <= 0) break;
      quota.set(item.s.node, (quota.get(item.s.node) ?? 0) + 1);
      remaining -= 1;
      remAdded += 1;
    }
    if (remAdded === 0) break;
  }

  return quota;
}

/** Stratified selection for consolidations (§303):
 *  - Water-fills FINAL per-stratum budgets across active strata (empty strata never distort ratios and are explicitly marked untested).
 *  - Draws tightest-slack strata first and iteratively converges effective post-dedup capacities when strata share cases,
 *    so remaining budget flows to strata with untaken capacity and EVERY stratum calls `selectProtectionCases` ONCE at its
 *    final budget (zero post-truncation, exact final `inclusionProb`). */
export function selectStratifiedCases(
  samples: readonly Sample[],
  strata: readonly { node: string; weight: number }[],
  read: ReadonlySet<string>,
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): SelectionOutcome {
  const now = options?.now ?? Date.now();
  const most = Math.max(0, Math.floor(runs / (2 * SPEC.repeats)));
  const meta = Boolean(options?.includeBucketMeta);

  // Deduplicate strata by node (summing weights if duplicated, keeping first appearance order).
  const orderedStrata: { node: string; weight: number; order: number }[] = [];
  const seenNode = new Map<string, number>();
  for (const s of strata) {
    const idx = seenNode.get(s.node);
    if (idx === undefined) {
      seenNode.set(s.node, orderedStrata.length);
      orderedStrata.push({ node: s.node, weight: s.weight, order: orderedStrata.length });
    } else {
      orderedStrata[idx]!.weight += s.weight;
    }
  }

  const stratumRaw = orderedStrata.map((s) => {
    const improveAvail = acceptable(samples, stands)
      .filter((sample) => sample.defect!.node === s.node && !read.has(sample.root))
      .sort(newest);
    const protectAvail = samples.filter(
      (sample) => !improving(sample) && !sample.retired && sample.replayable?.includes(s.node) && !read.has(sample.root),
    );
    return { ...s, improveAvail, protectAvail, capacity: improveAvail.length + protectAvail.length };
  });

  const scopedPool = dedupeSamples(stratumRaw.flatMap((s) => s.protectAvail));
  const effectiveCap = new Map<string, number>(stratumRaw.map((s) => [s.node, s.capacity]));

  let finalChosenByNode = new Map<string, CaseRef[]>();
  let finalSubReports: CoverageReport[] = [];
  let finalSummariesByNode = new Map<string, StratumCoverageSummary>();
  let finalImpSelected = 0;
  let finalProtBudget = 0;
  let finalProtSelected = 0;

  for (let iter = 0; iter <= orderedStrata.length; iter++) {
    const quotaByNode = allocateStrataQuotas(orderedStrata, effectiveCap, most);
    // Draw constrained (lowest-slack / smallest-capacity) strata first so abundant strata do not starve shared-only strata.
    const drawOrder = [...stratumRaw].sort((a, b) => {
      const slackA = (effectiveCap.get(a.node) ?? 0) - (quotaByNode.get(a.node) ?? 0);
      const slackB = (effectiveCap.get(b.node) ?? 0) - (quotaByNode.get(b.node) ?? 0);
      return slackA - slackB || (effectiveCap.get(a.node) ?? 0) - (effectiveCap.get(b.node) ?? 0) || b.weight - a.weight || a.order - b.order;
    });

    const taken = new Set<string>();
    const chosenByNode = new Map<string, CaseRef[]>();
    const subReports: CoverageReport[] = [];
    const summariesByNode = new Map<string, StratumCoverageSummary>();
    let totalImp = 0;
    let totalProtBudget = 0;
    let totalProtSel = 0;
    let tightened = false;

    for (const s of drawOrder) {
      const slotBudget = quotaByNode.get(s.node) ?? 0;
      const availImprove = s.improveAvail.filter((item) => !taken.has(item.root));
      const availProtect = s.protectAvail.filter((item) => !taken.has(item.root));
      const availTotal = availImprove.length + availProtect.length;

      const impCap =
        slotBudget <= 0
          ? 0
          : slotBudget === 1
            ? Math.min(1, availImprove.length)
            : Math.min(availImprove.length, Math.max(Math.floor(slotBudget / 2), slotBudget - availProtect.length));
      const impChosen = availImprove.slice(0, impCap);
      const stratumCases: CaseRef[] = [];
      for (const item of impChosen) {
        taken.add(item.root);
        stratumCases.push(improvementRef(item, undefined, meta ? "improvement" : undefined));
      }
      const protectBudget = Math.max(0, slotBudget - impChosen.length);
      const { selected: protSelected, report: sRep } = selectProtectionCases(availProtect, protectBudget, {
        ...options,
        seed: `${options?.seed ?? "strata"}:${s.node}`,
      });
      for (const entry of protSelected) {
        taken.add(entry.sample.root);
        stratumCases.push(toProtectRef(entry, s.node, meta, "protection"));
      }
      chosenByNode.set(s.node, stratumCases);
      subReports.push(sRep);
      const actualUsed = impChosen.length + protSelected.length;
      if (actualUsed < slotBudget && availTotal < (effectiveCap.get(s.node) ?? 0)) {
        effectiveCap.set(s.node, availTotal);
        tightened = true;
      }
      totalImp += impChosen.length;
      totalProtBudget += protectBudget;
      totalProtSel += protSelected.length;

      summariesByNode.set(s.node, {
        node: s.node,
        weight: s.weight,
        caseBudget: slotBudget,
        improvementSelected: impChosen.length,
        protectionBudget: protectBudget,
        protectionEligible: availProtect.length,
        protectionSelected: protSelected.length,
        invariantsEligible: availProtect.filter((item) => item.tier === "invariant").length,
        invariantsSelected: protSelected.filter((entry) => entry.bucket === "invariant").length,
        randomHoldoutSelected: protSelected.filter((entry) => entry.bucket === "random_holdout").length,
        tested: actualUsed > 0,
      });
    }

    finalChosenByNode = chosenByNode;
    finalSubReports = subReports;
    finalSummariesByNode = summariesByNode;
    finalImpSelected = totalImp;
    finalProtBudget = totalProtBudget;
    finalProtSelected = totalProtSel;

    const totalChosen = totalImp + totalProtSel;
    const anyUntakenLeft = stratumRaw.some(
      (s) => s.improveAvail.some((item) => !taken.has(item.root)) || s.protectAvail.some((item) => !taken.has(item.root)),
    );
    if (!tightened || totalChosen >= most || !anyUntakenLeft) break;
  }

  const chosen = [...orderedStrata]
    .sort((a, b) => b.weight - a.weight || a.order - b.order)
    .flatMap((s) => finalChosenByNode.get(s.node) ?? []);
  const strataSummaries = orderedStrata.map((s) => finalSummariesByNode.get(s.node)!);
  const report = summarizeCoverageFromSelection({
    scope: { mode: "stratified", nodes: orderedStrata.map((s) => s.node), excludedReadCount: read.size },
    scopedProtectionPool: scopedPool,
    chosen,
    budgetAllocation: {
      totalCaseBudget: most,
      improvementSelected: finalImpSelected,
      searchSelected: 0,
      planSelected: 0,
      readerProtectionSelected: 0,
      protectionBudget: finalProtBudget,
      protectionSelected: finalProtSelected,
    },
    now,
    subReports: finalSubReports,
    strata: strataSummaries,
  });
  return { cases: chosen, scopedProtectionPool: scopedPool, report };
}

/** The cases a consolidation is judged on (§303), using 4-bucket priority within each stratum. */
export function stratifiedCases(
  samples: readonly Sample[],
  strata: readonly { node: string; weight: number }[],
  read: ReadonlySet<string>,
  runs = JUDGMENT_RUNS,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): CaseRef[] {
  return selectStratifiedCases(samples, strata, read, runs, stands, options).cases;
}

/** Whole-plan selection carrying exact 4-bucket protection metadata and scoped coverage report (CX-RSI-HIST-01A). */
export function selectPlanCases(
  samples: readonly Sample[],
  read: ReadonlySet<string>,
  count: number,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): SelectionOutcome {
  const now = options?.now ?? Date.now();
  const cap = Math.max(0, Math.floor(count));
  const meta = Boolean(options?.includeBucketMeta);
  const planned = samples
    .filter((sample) => (sample.planned ?? (sample.nodes.includes(PLANNER) ? "planner" : undefined)) && !sample.retired && !read.has(sample.root))
    .sort(newest);
  const improve = planned
    .filter((sample) => improving(sample) && sample.defect && !sample.seen && (!stands || stands(sample)))
    .slice(0, cap);
  const protectPool = planned.filter((sample) => !improving(sample));
  const protectBudget = Math.max(0, cap - improve.length);
  const { selected: protectSelected, report: subReport } = selectProtectionCases(protectPool, protectBudget, {
    ...options,
    seed: `${options?.seed ?? "plan"}:plan`,
  });
  const cases: CaseRef[] = [
    ...improve.map((sample) => ({
      case: sample.root,
      family: ACROSS,
      capture: sample.capture,
      node: sample.agent ?? ROOT,
      plan: true as const,
      defect: sample.defect!,
      ...(meta ? { sourceKind: "plan_improvement" as const } : {}),
    })),
    ...protectSelected.map((entry) => ({
      case: entry.sample.root,
      family: ACROSS,
      capture: entry.sample.capture,
      node: entry.sample.agent ?? ROOT,
      plan: true as const,
      ...(meta
        ? {
            sourceKind: "plan_protection" as const,
            bucket: entry.bucket,
            ...(entry.inclusionProb !== undefined ? { inclusionProb: entry.inclusionProb } : {}),
            ...(entry.sample.tier ? { tier: entry.sample.tier } : {}),
          }
        : {}),
    })),
  ];
  const report = summarizeCoverageFromSelection({
    scope: { mode: "plan", excludedReadCount: read.size },
    scopedProtectionPool: protectPool,
    chosen: cases,
    budgetAllocation: {
      totalCaseBudget: cap,
      improvementSelected: improve.length,
      searchSelected: 0,
      planSelected: cases.length,
      readerProtectionSelected: 0,
      protectionBudget: protectBudget,
      protectionSelected: protectSelected.length,
    },
    now,
    subReports: [subReport],
  });
  return { cases, scopedProtectionPool: protectPool, report };
}

/** The planned requests a change to how members work together is judged on (§304). */
export function planCases(
  samples: readonly Sample[],
  read: ReadonlySet<string>,
  count: number,
  stands?: (sample: Sample) => boolean,
  options?: { seed?: string; now?: number; includeBucketMeta?: boolean },
): CaseRef[] {
  return selectPlanCases(samples, read, count, stands, options).cases;
}

/** Merge a whole-plan selection with an ordinary/stratified selection without re-selecting (CX-RSI-HIST-01A). */
export function mergeSelectionsWithCoverage(
  planSelection: SelectionOutcome,
  mainSelection: SelectionOutcome,
  now: number,
): SelectionOutcome {
  if (!planSelection.cases.length) return mainSelection;
  const cases = [...planSelection.cases, ...mainSelection.cases];
  const scopedPool = dedupeSamples([...planSelection.scopedProtectionPool, ...mainSelection.scopedProtectionPool]);
  const pBud = planSelection.report.budgetAllocation;
  const mBud = mainSelection.report.budgetAllocation;
  const nodes = [
    ...new Set([...(planSelection.report.scope.nodes ?? []), ...(mainSelection.report.scope.nodes ?? [])]),
  ];
  const report = summarizeCoverageFromSelection({
    scope: {
      mode: "mixed",
      ...(nodes.length ? { nodes } : {}),
      excludedReadCount: (planSelection.report.scope.excludedReadCount ?? 0) + (mainSelection.report.scope.excludedReadCount ?? 0),
    },
    scopedProtectionPool: scopedPool,
    chosen: cases,
    budgetAllocation: {
      totalCaseBudget: pBud.totalCaseBudget + mBud.totalCaseBudget,
      improvementSelected: pBud.improvementSelected + mBud.improvementSelected,
      searchSelected: pBud.searchSelected + mBud.searchSelected,
      planSelected: planSelection.cases.length,
      readerProtectionSelected: pBud.readerProtectionSelected + mBud.readerProtectionSelected,
      protectionBudget: pBud.protectionBudget + mBud.protectionBudget,
      protectionSelected: pBud.protectionSelected + mBud.protectionSelected,
    },
    now,
    subReports: [planSelection.report, mainSelection.report],
    strata: mainSelection.report.strata,
  });
  return { cases, scopedProtectionPool: scopedPool, report };
}
