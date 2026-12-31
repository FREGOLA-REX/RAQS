// Subtraction RSI (4-arm co-occurring rule ablation) & Unified Full-Cost ROI Control
//.
//
// Invariants:
// 1. Co-occurring Playbook/Skill rules (A, B) MUST be evaluated across all 4 arms (`all`, `a_only`,
//    `b_only`, `none`) under identical tasks & quality bars. NEVER bundle-delete both {A, B} from
//    single-removal tests when `a_only` and `b_only` individually pass while `none` degrades
//    (redundant-twin substitute trap -> delete ONLY the higher-cost twin!).
// 2. Unified full-cost ROI compares `no_assist`, `bounded_short_note`, `restricted_executable_verifier`,
//    and `formal_rsi` on the exact same task stream, separately accounting research, calibration, replay,
//    runtime, maintenance, human review, and RSI tax costs, computing breakeven F/s and explicitly
//    reporting "no_positive_breakeven" + preferring the lowest-maintenance qualifying fallback when s <= 0.

export type AblationArmMetrics = {
  tasks: number;
  hardPassRate: number; // [0, 1]
  qualityScore: number; // [0, 1]
  costPerTask: number; // unified currency / token-equivalent units
};

export type FourArmAblationInput = {
  ruleA: { id: string; label: string; maintenanceCost: number };
  ruleB: { id: string; label: string; maintenanceCost: number };
  arms: {
    all: AblationArmMetrics;
    a_only: AblationArmMetrics;
    b_only: AblationArmMetrics;
    none: AblationArmMetrics;
  };
  /** Minimum acceptable hard pass rate & quality tolerance before flagging degradation. */
  hardFloor?: number;
  qualityDropTol?: number;
  minTasksPerArm?: number;
};

export type FourArmVerdict =
  | "synergistic_keep_both"
  | "redundant_drop_a"
  | "redundant_drop_b"
  | "both_inert_safe_drop_both"
  | "a_harmful_drop_a"
  | "a_inert_drop_a"
  | "b_harmful_drop_b"
  | "b_inert_drop_b"
  | "inconclusive_keep";

function assertFiniteRange(name: string, value: number, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a finite number in [${min}, ${max}], got ${String(value)}`);
  }
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${String(value)}`);
  }
}

export type FourArmAblationResult = {
  pair: [string, string];
  verdict: FourArmVerdict;
  recommendedAction: "keep_both" | "drop_a_only" | "drop_b_only" | "drop_both";
  bundleDeletionBlocked: boolean;
  interactionType: "synergy" | "redundant_substitutes" | "inert" | "interference" | "inconclusive";
  singleRemovalDeceptionDetected: boolean;
  costDeltaVsAll: number;
  explanation: string;
};

/** Evaluate 4-arm ablation (`all / a_only / b_only / none`) on two co-occurring Playbook/Skill rules.
 *  Blocks unsafe bundle-deletion whenever `a_only` & `b_only` appear lossless individually yet `none` drops! */
export function evaluateFourArmAblation(input: FourArmAblationInput): FourArmAblationResult {
  const hardFloor = input.hardFloor ?? 0.95;
  const tol = input.qualityDropTol ?? 0.02;
  const minTasks = input.minTasksPerArm ?? 10;
  assertFiniteRange("hardFloor", hardFloor, 0, 1);
  assertFiniteRange("qualityDropTol", tol, 0, 1);
  if (typeof minTasks !== "number" || !Number.isFinite(minTasks) || minTasks < 1) {
    throw new RangeError(`minTasksPerArm must be a finite number >= 1, got ${String(minTasks)}`);
  }
  assertNonNegativeFinite("ruleA.maintenanceCost", input.ruleA.maintenanceCost);
  assertNonNegativeFinite("ruleB.maintenanceCost", input.ruleB.maintenanceCost);
  if (!input.arms || typeof input.arms !== "object" || Array.isArray(input.arms)) {
    throw new RangeError("arms must be an object containing exactly all, a_only, b_only, none");
  }
  const EXPECTED_ARMS = ["all", "a_only", "b_only", "none"] as const;
  const armKeys = Object.keys(input.arms);
  if (armKeys.length !== EXPECTED_ARMS.length || !EXPECTED_ARMS.every((k) => Object.prototype.hasOwnProperty.call(input.arms, k))) {
    throw new RangeError(`arms must contain exactly all, a_only, b_only, none; got [${armKeys.join(", ")}]`);
  }
  const { all, a_only, b_only, none } = input.arms;
  for (const armName of EXPECTED_ARMS) {
    const arm = input.arms[armName];
    if (!arm || typeof arm !== "object") {
      throw new RangeError(`arms.${armName} must be an object`);
    }
    assertNonNegativeFinite(`${armName}.tasks`, arm.tasks);
    assertFiniteRange(`${armName}.hardPassRate`, arm.hardPassRate, 0, 1);
    assertFiniteRange(`${armName}.qualityScore`, arm.qualityScore, 0, 1);
    assertNonNegativeFinite(`${armName}.costPerTask`, arm.costPerTask);
  }
  const pair: [string, string] = [input.ruleA.id, input.ruleB.id];

  if (Math.min(all.tasks, a_only.tasks, b_only.tasks, none.tasks) < minTasks) {
    return {
      pair,
      verdict: "inconclusive_keep",
      recommendedAction: "keep_both",
      bundleDeletionBlocked: true,
      interactionType: "inconclusive",
      singleRemovalDeceptionDetected: false,
      costDeltaVsAll: 0,
      explanation: `Insufficient tasks per arm (min=${Math.min(all.tasks, a_only.tasks, b_only.tasks, none.tasks)} < ${minTasks}); fail-safe keep both.`,
    };
  }

  const meetsBar = (arm: AblationArmMetrics) =>
    arm.hardPassRate >= Math.min(hardFloor, all.hardPassRate - 1e-6) &&
    arm.qualityScore >= all.qualityScore - tol;

  const aOnlyOk = meetsBar(a_only);
  const bOnlyOk = meetsBar(b_only);
  const noneOk = meetsBar(none);

  // Detect the classic redundant-twin bundle-deletion trap:
  // Removing B alone (`a_only`) passes, removing A alone (`b_only`) passes, YET removing both (`none`) FAILS!
  if (aOnlyOk && bOnlyOk && !noneOk) {
    const dropA =
      b_only.costPerTask + input.ruleB.maintenanceCost < a_only.costPerTask + input.ruleA.maintenanceCost ||
      (b_only.costPerTask + input.ruleB.maintenanceCost === a_only.costPerTask + input.ruleA.maintenanceCost &&
        b_only.qualityScore > a_only.qualityScore);
    return {
      pair,
      verdict: dropA ? "redundant_drop_a" : "redundant_drop_b",
      recommendedAction: dropA ? "drop_a_only" : "drop_b_only",
      bundleDeletionBlocked: true,
      interactionType: "redundant_substitutes",
      singleRemovalDeceptionDetected: true,
      costDeltaVsAll: (dropA ? b_only.costPerTask : a_only.costPerTask) - all.costPerTask,
      explanation: `Redundant substitute pair detected: removing either ${input.ruleA.id} or ${input.ruleB.id} alone preserves quality, but removing both ('none') drops hard=${none.hardPassRate.toFixed(3)} / quality=${none.qualityScore.toFixed(3)}. Blocked unsafe bundle deletion; drop only ${dropA ? input.ruleA.id : input.ruleB.id}.`,
    };
  }

  // Both rules inert: `none` meets the quality/hard bar AND does not increase cost -> safe subtraction of both!
  if (noneOk && none.costPerTask <= all.costPerTask + 1e-9) {
    return {
      pair,
      verdict: "both_inert_safe_drop_both",
      recommendedAction: "drop_both",
      bundleDeletionBlocked: false,
      interactionType: "inert",
      singleRemovalDeceptionDetected: false,
      costDeltaVsAll: none.costPerTask - all.costPerTask,
      explanation: `Removing both ${input.ruleA.id} and ${input.ruleB.id} ('none') preserves hard=${none.hardPassRate.toFixed(3)} and quality=${none.qualityScore.toFixed(3)} while saving ${(all.costPerTask - none.costPerTask).toFixed(4)}/task; safe to subtract both.`,
    };
  }
  // W3-RQ2-P2-02: If `none` preserves quality but costs MORE than `all`, do NOT mislabel as quality-degrading synergy:
  // choose the cheapest quality-preserving single-rule drop if one beats `all`, else retain both explicitly for cost savings.
  if (noneOk && none.costPerTask > all.costPerTask + 1e-9) {
    if (bOnlyOk && b_only.costPerTask <= all.costPerTask + 1e-9 && (!aOnlyOk || b_only.costPerTask <= a_only.costPerTask)) {
      return {
        pair,
        verdict: "a_inert_drop_a",
        recommendedAction: "drop_a_only",
        bundleDeletionBlocked: true,
        interactionType: "inert",
        singleRemovalDeceptionDetected: false,
        costDeltaVsAll: b_only.costPerTask - all.costPerTask,
        explanation: `Removing both increases cost (${none.costPerTask.toFixed(4)} > ${all.costPerTask.toFixed(4)}), but dropping ${input.ruleA.id} alone preserves quality and cost; drop ${input.ruleA.id} only.`,
      };
    }
    if (aOnlyOk && a_only.costPerTask <= all.costPerTask + 1e-9) {
      return {
        pair,
        verdict: "b_inert_drop_b",
        recommendedAction: "drop_b_only",
        bundleDeletionBlocked: true,
        interactionType: "inert",
        singleRemovalDeceptionDetected: false,
        costDeltaVsAll: a_only.costPerTask - all.costPerTask,
        explanation: `Removing both increases cost (${none.costPerTask.toFixed(4)} > ${all.costPerTask.toFixed(4)}), but dropping ${input.ruleB.id} alone preserves quality and cost; drop ${input.ruleB.id} only.`,
      };
    }
    return {
      pair,
      verdict: "synergistic_keep_both",
      recommendedAction: "keep_both",
      bundleDeletionBlocked: true,
      interactionType: "synergy",
      singleRemovalDeceptionDetected: false,
      costDeltaVsAll: 0,
      explanation: `Removing both ${input.ruleA.id} and ${input.ruleB.id} preserves quality but increases task cost (${none.costPerTask.toFixed(4)} > ${all.costPerTask.toFixed(4)}); retain both for cost efficiency.`,
    };
  }

  // Only one removal preserves/improves quality (distinguish active interference vs an inert rule paired with an essential rule!)
  if (bOnlyOk && !aOnlyOk) {
    const aHarmful = b_only.qualityScore > all.qualityScore + tol || b_only.hardPassRate > all.hardPassRate + 1e-6;
    return {
      pair,
      verdict: aHarmful ? "a_harmful_drop_a" : "a_inert_drop_a",
      recommendedAction: "drop_a_only",
      bundleDeletionBlocked: true,
      interactionType: aHarmful ? "interference" : "inert",
      singleRemovalDeceptionDetected: false,
      costDeltaVsAll: b_only.costPerTask - all.costPerTask,
      explanation: aHarmful
        ? `Keeping ${input.ruleB.id} alone ('b_only') improves over 'all' while 'a_only' fails; ${input.ruleA.id} causes interference — drop ${input.ruleA.id} and retain ${input.ruleB.id}.`
        : `Keeping ${input.ruleB.id} alone ('b_only') matches 'all' while 'a_only' fails; ${input.ruleB.id} is essential and ${input.ruleA.id} is inert — drop ${input.ruleA.id} and retain ${input.ruleB.id}.`,
    };
  }
  if (aOnlyOk && !bOnlyOk) {
    const bHarmful = a_only.qualityScore > all.qualityScore + tol || a_only.hardPassRate > all.hardPassRate + 1e-6;
    return {
      pair,
      verdict: bHarmful ? "b_harmful_drop_b" : "b_inert_drop_b",
      recommendedAction: "drop_b_only",
      bundleDeletionBlocked: true,
      interactionType: bHarmful ? "interference" : "inert",
      singleRemovalDeceptionDetected: false,
      costDeltaVsAll: a_only.costPerTask - all.costPerTask,
      explanation: bHarmful
        ? `Keeping ${input.ruleA.id} alone ('a_only') improves over 'all' while 'b_only' fails; ${input.ruleB.id} causes interference — drop ${input.ruleB.id} and retain ${input.ruleA.id}.`
        : `Keeping ${input.ruleA.id} alone ('a_only') matches 'all' while 'b_only' fails; ${input.ruleA.id} is essential and ${input.ruleB.id} is inert — drop ${input.ruleB.id} and retain ${input.ruleA.id}.`,
    };
  }

  // Synergistic pair: removing EITHER rule degrades quality!
  return {
    pair,
    verdict: "synergistic_keep_both",
    recommendedAction: "keep_both",
    bundleDeletionBlocked: true,
    interactionType: "synergy",
    singleRemovalDeceptionDetected: false,
    costDeltaVsAll: 0,
    explanation: `Synergistic pair: removing either ${input.ruleA.id} or ${input.ruleB.id} degrades performance; keep both rules.`,
  };
}

// ---------------------------------------------------------------------------
// Unified Full-Cost ROI Comparison (no_assist / bounded_short_note /
// restricted_executable_verifier / formal_rsi)
// ---------------------------------------------------------------------------

export type RsiInterventionTier =
  | "no_assist"
  | "bounded_short_note"
  | "restricted_executable_verifier"
  | "formal_rsi";

export type FullCostBreakdown = {
  /** One-time / amortized fixed costs F (unified cost units). */
  researchCost: number;
  calibrationCost: number;
  maintenanceCost: number;
  /** Per-attempt variable costs v (unified cost units). */
  replayCostPerRun: number;
  runtimeCostPerRun: number;
  humanReviewCostPerRun: number;
  /** Note generation, prompt token overhead, drift revalidation overhead. */
  rsiTaxPerRun: number;
};

export type RsiTierMeasurement = {
  tier: RsiInterventionTier;
  tasksEvaluated: number;
  /** Share of tasks achieving equivalent qualified delivery [0, 1]. */
  qualifiedPassRate: number;
  costs: FullCostBreakdown;
  /** Maintenance complexity rank (lower = simpler to maintain). */
  maintenanceComplexity?: number;
};

export type RsiTierRoiRow = {
  tier: RsiInterventionTier;
  qualifiedPassRate: number;
  meetsQualityFloor: boolean;
  fixedCostF: number;
  variableCostPerRun: number;
  effectiveCostPerQualifiedDelivery: number | null;
  netSavingsPerQualifiedDeliveryS: number | null;
  breakevenDeliveries: number | null;
  breakevenStatus: "baseline" | "positive_breakeven" | "no_positive_breakeven" | "fails_quality_floor";
  costBreakdown: FullCostBreakdown;
};

export type RsiRoiComparisonReport = {
  qualityFloor: number;
  plannedDeliveriesHorizon: number;
  baselineTier: "no_assist";
  rows: RsiTierRoiRow[];
  recommendedTier: RsiInterventionTier;
  fallbackTriggered: boolean;
  recommendationReason: string;
};

const DEFAULT_COMPLEXITY: Record<RsiInterventionTier, number> = {
  no_assist: 0,
  bounded_short_note: 1,
  restricted_executable_verifier: 2,
  formal_rsi: 3,
};

/** Compare `no_assist`, `bounded_short_note`, `restricted_executable_verifier`, and `formal_rsi`
 *  under unified full-cost accounting and equivalent qualified-delivery quality floor.
 *  Computes breakeven `F / s`; when `s <= 0`, explicitly records `no_positive_breakeven` and
 *  prefers the lowest-maintenance qualifying fallback (never assuming formal RSI wins). */
export function compareRsiInterventionRoi(params: {
  measurements: readonly RsiTierMeasurement[];
  qualityFloor: number;
  plannedDeliveriesHorizon?: number;
}): RsiRoiComparisonReport {
  const horizon = params.plannedDeliveriesHorizon ?? 100;
  assertFiniteRange("qualityFloor", params.qualityFloor, 0, 1);
  if (typeof horizon !== "number" || !Number.isFinite(horizon) || horizon <= 0) {
    throw new RangeError(`plannedDeliveriesHorizon must be finite and > 0, got ${String(horizon)}`);
  }
  const baseline = params.measurements.find((m) => m.tier === "no_assist");
  if (!baseline) throw new Error("compareRsiInterventionRoi requires a 'no_assist' baseline measurement");
  const VALID_TIERS = new Set<RsiInterventionTier>([
    "no_assist",
    "bounded_short_note",
    "restricted_executable_verifier",
    "formal_rsi",
  ]);
  for (const m of params.measurements) {
    if (!VALID_TIERS.has(m.tier)) {
      throw new RangeError(`invalid RSI intervention tier: ${String(m.tier)}`);
    }
    if (m.maintenanceComplexity !== undefined) {
      assertNonNegativeFinite(`${m.tier}.maintenanceComplexity`, m.maintenanceComplexity);
    }
    assertNonNegativeFinite(`${m.tier}.tasksEvaluated`, m.tasksEvaluated);
    assertFiniteRange(`${m.tier}.qualifiedPassRate`, m.qualifiedPassRate, 0, 1);
    assertNonNegativeFinite(`${m.tier}.costs.researchCost`, m.costs.researchCost);
    assertNonNegativeFinite(`${m.tier}.costs.calibrationCost`, m.costs.calibrationCost);
    assertNonNegativeFinite(`${m.tier}.costs.maintenanceCost`, m.costs.maintenanceCost);
    assertNonNegativeFinite(`${m.tier}.costs.replayCostPerRun`, m.costs.replayCostPerRun);
    assertNonNegativeFinite(`${m.tier}.costs.runtimeCostPerRun`, m.costs.runtimeCostPerRun);
    assertNonNegativeFinite(`${m.tier}.costs.humanReviewCostPerRun`, m.costs.humanReviewCostPerRun);
    assertNonNegativeFinite(`${m.tier}.costs.rsiTaxPerRun`, m.costs.rsiTaxPerRun);
  }

  const fixedOf = (c: FullCostBreakdown) => c.researchCost + c.calibrationCost + c.maintenanceCost;
  const varOf = (c: FullCostBreakdown) =>
    c.replayCostPerRun + c.runtimeCostPerRun + c.humanReviewCostPerRun + c.rsiTaxPerRun;
  const effOf = (m: RsiTierMeasurement) => (m.qualifiedPassRate > 0 ? varOf(m.costs) / m.qualifiedPassRate : null);

  const baseEff = effOf(baseline);
  const rows: RsiTierRoiRow[] = params.measurements.map((m) => {
    const F = fixedOf(m.costs);
    const v = varOf(m.costs);
    const eff = effOf(m);
    const meetsFloor = m.qualifiedPassRate >= params.qualityFloor - 1e-9;

    if (m.tier === "no_assist") {
      return {
        tier: m.tier,
        qualifiedPassRate: m.qualifiedPassRate,
        meetsQualityFloor: meetsFloor,
        fixedCostF: Number(F.toFixed(6)),
        variableCostPerRun: Number(v.toFixed(6)),
        effectiveCostPerQualifiedDelivery: eff === null ? null : Number(eff.toFixed(6)),
        netSavingsPerQualifiedDeliveryS: 0,
        breakevenDeliveries: 0,
        breakevenStatus: meetsFloor ? "baseline" : "fails_quality_floor",
        costBreakdown: m.costs,
      };
    }

    const s = baseEff !== null && eff !== null ? baseEff - eff : null;
    if (!meetsFloor) {
      return {
        tier: m.tier,
        qualifiedPassRate: m.qualifiedPassRate,
        meetsQualityFloor: false,
        fixedCostF: Number(F.toFixed(6)),
        variableCostPerRun: Number(v.toFixed(6)),
        effectiveCostPerQualifiedDelivery: eff === null ? null : Number(eff.toFixed(6)),
        netSavingsPerQualifiedDeliveryS: s === null ? null : Number(s.toFixed(6)),
        breakevenDeliveries: null,
        breakevenStatus: "fails_quality_floor",
        costBreakdown: m.costs,
      };
    }

    // When `no_assist` has `qualifiedPassRate === 0` (`baseEff === null`, effectively infinite cost per qualified delivery),
    // any qualifying intervention with finite `eff` strictly improves over impossible baseline (breakeven <= 1 delivery).
    if (baseEff === null && eff !== null) {
      return {
        tier: m.tier,
        qualifiedPassRate: m.qualifiedPassRate,
        meetsQualityFloor: true,
        fixedCostF: Number(F.toFixed(6)),
        variableCostPerRun: Number(v.toFixed(6)),
        effectiveCostPerQualifiedDelivery: Number(eff.toFixed(6)),
        netSavingsPerQualifiedDeliveryS: null,
        breakevenDeliveries: F <= 0 ? 0 : 1,
        breakevenStatus: "positive_breakeven",
        costBreakdown: m.costs,
      };
    }

    if (s === null || s <= 0) {
      return {
        tier: m.tier,
        qualifiedPassRate: m.qualifiedPassRate,
        meetsQualityFloor: true,
        fixedCostF: Number(F.toFixed(6)),
        variableCostPerRun: Number(v.toFixed(6)),
        effectiveCostPerQualifiedDelivery: eff === null ? null : Number(eff.toFixed(6)),
        netSavingsPerQualifiedDeliveryS: s === null ? null : Number(s.toFixed(6)),
        breakevenDeliveries: null,
        breakevenStatus: "no_positive_breakeven",
        costBreakdown: m.costs,
      };
    }

    const breakeven = F <= 0 ? 0 : F / s;
    return {
      tier: m.tier,
      qualifiedPassRate: m.qualifiedPassRate,
      meetsQualityFloor: true,
      fixedCostF: Number(F.toFixed(6)),
      variableCostPerRun: Number(v.toFixed(6)),
      effectiveCostPerQualifiedDelivery: eff === null ? null : Number(eff.toFixed(6)),
      netSavingsPerQualifiedDeliveryS: Number(s.toFixed(6)),
      breakevenDeliveries: Number(breakeven.toFixed(4)),
      breakevenStatus: "positive_breakeven",
      costBreakdown: m.costs,
    };
  });

  // Select optimal tier over the planned horizon:
  // Among tiers meeting `qualityFloor`, minimize total full cost `F + horizon * effCost`,
  // breaking ties (and falling back when NO intervention has positive breakeven within horizon)
  // strictly toward lowest maintenance complexity!
  const qualifying = rows.filter((r) => r.meetsQualityFloor && r.effectiveCostPerQualifiedDelivery !== null);
  const complexityOf = (tier: RsiInterventionTier) =>
    params.measurements.find((m) => m.tier === tier)?.maintenanceComplexity ?? DEFAULT_COMPLEXITY[tier];

  if (!qualifying.length) {
    return {
      qualityFloor: params.qualityFloor,
      plannedDeliveriesHorizon: horizon,
      baselineTier: "no_assist",
      rows,
      recommendedTier: "no_assist",
      fallbackTriggered: true,
      recommendationReason: "No intervention met the required quality floor; falling back to lowest-maintenance no_assist baseline.",
    };
  }

  const positiveInterventions = qualifying.filter(
    (r) =>
      r.tier !== "no_assist" &&
      r.breakevenStatus === "positive_breakeven" &&
      r.breakevenDeliveries !== null &&
      r.breakevenDeliveries <= horizon,
  );
  const totalCost = (r: RsiTierRoiRow) => r.fixedCostF + horizon * (r.effectiveCostPerQualifiedDelivery ?? Infinity);

  // If no non-baseline intervention reaches positive breakeven within the horizon, prefer the lowest-maintenance qualifying tier!
  const pool = positiveInterventions.length
    ? qualifying.filter((r) => r.tier === "no_assist" || positiveInterventions.includes(r))
    : qualifying;
  const fallbackTriggered = positiveInterventions.length === 0;

  const chosen = [...pool].sort((a, b) => {
    if (fallbackTriggered) {
      return complexityOf(a.tier) - complexityOf(b.tier) || totalCost(a) - totalCost(b);
    }
    const diff = totalCost(a) - totalCost(b);
    if (Math.abs(diff) > 1e-6) return diff;
    return complexityOf(a.tier) - complexityOf(b.tier);
  })[0]!;

  const reason = fallbackTriggered
    ? `No higher-maintenance intervention achieves positive breakeven (s <= 0 or F/s > ${horizon}); preferring lowest-maintenance qualifying option '${chosen.tier}'.`
    : `Selected '${chosen.tier}' with lowest full horizon cost (${totalCost(chosen).toFixed(2)} over ${horizon} deliveries, breakeven=${chosen.breakevenDeliveries ?? 0}).`;

  return {
    qualityFloor: params.qualityFloor,
    plannedDeliveriesHorizon: horizon,
    baselineTier: "no_assist",
    rows,
    recommendedTier: chosen.tier,
    fallbackTriggered,
    recommendationReason: reason,
  };
}
