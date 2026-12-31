// Pre-registered sequential stopping & anti-optional-stopping guard for RSI gain judgments (C4-TDD-RSI-04).
// Binds an immutable 5-tuple `(judgeModel, promptVersion, baselineManifestHash, candidateManifestHash, casePoolHash)`
// to a pre-registered O'Brien-Fleming (OBF) or Bonferroni milestone schedule.
// - Rejects explicit invalid stopping-plan inputs BEFORE registration (`InvalidStoppingPlanError`).
// - Blocks repeated unpreregistered sequential peeks (`optional_stopping_violation` -> verdict `"inconclusive"`).
// - Seals each consumed pre-registered milestone permanently so no milestone can be replayed or re-peeked.

import { createHash } from "node:crypto";

export type StoppingMethod = "obf" | "bonferroni";

/** Immutable 5-tuple identifying a single RSI gain comparison experiment. */
export type StoppingTuple = {
  judgeModel: string;
  promptVersion: string;
  baselineManifestHash: string;
  candidateManifestHash: string;
  casePoolHash: string;
};

/** Pre-registered sequential stopping plan validated before registration. */
export type StoppingPlan = {
  method: StoppingMethod;
  alpha: number;
  milestones: number[];
};

export type StoppingMilestoneRecord = {
  index: number;
  cases: number;
  nominalAlpha: number;
  sealedAt?: number;
  observedP?: number;
  crossed?: boolean;
};

export type StoppingRecord = {
  tupleKey: string;
  tuple: StoppingTuple;
  plan?: {
    method: StoppingMethod;
    alpha: number;
    milestones: StoppingMilestoneRecord[];
    registeredAt: number;
  };
  unpreregisteredPeeks: number;
  peekHistory: { at: number; measuredCases: number; pValue: number; allowed: boolean; reason?: string }[];
};

export type StoppingState = Record<string, StoppingRecord>;

export type StoppingEvaluation = {
  allowed: boolean;
  tupleKey: string;
  code?: "optional_stopping_violation" | "invalid_milestone";
  verdictOverride?: "inconclusive";
  reason: string;
  crossed?: boolean;
  milestoneIndex?: number;
  nominalAlpha?: number;
  peekCount: number;
};

export class InvalidStoppingPlanError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "InvalidStoppingPlanError";
    this.code = code;
  }
}

/** Canonical deterministic SHA-256 identity of the immutable 5-tuple. */
export function stoppingTupleKey(tuple: StoppingTuple): string {
  for (const field of [
    "judgeModel",
    "promptVersion",
    "baselineManifestHash",
    "candidateManifestHash",
    "casePoolHash",
  ] as const) {
    if (typeof tuple[field] !== "string" || !tuple[field].trim()) {
      throw new InvalidStoppingPlanError(
        "invalid_stopping_tuple",
        `Stopping tuple field ${field} must be a non-empty string`,
      );
    }
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        tuple.judgeModel.trim(),
        tuple.promptVersion.trim(),
        tuple.baselineManifestHash.trim(),
        tuple.candidateManifestHash.trim(),
        tuple.casePoolHash.trim(),
      ]),
      "utf8",
    )
    .digest("hex");
}

/** Standard normal survival function `1 - Phi(z)` using Abramowitz & Stegun 7.1.26 erf approximation. */
function normalUpperTail(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erfc = poly * Math.exp(-x * x);
  return z >= 0 ? 0.5 * erfc : 1 - 0.5 * erfc;
}

/** Inverse standard normal quantile `Phi^{-1}(p)` via Acklam's rational approximation (accurate < 1e-9). */
function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new RangeError("Probability must be in (0, 1)");
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p <= phigh) {
    const q = p - 0.5;
    const r = q * q;
    return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
    ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
}

/** Validate explicit stopping-plan parameters BEFORE registration (fail-closed). */
export function validateStoppingPlan(plan: StoppingPlan): StoppingMilestoneRecord[] {
  if (!plan || (plan.method !== "obf" && plan.method !== "bonferroni")) {
    throw new InvalidStoppingPlanError(
      "invalid_stopping_method",
      `Stopping plan method must be "obf" or "bonferroni"`,
    );
  }
  if (typeof plan.alpha !== "number" || !Number.isFinite(plan.alpha) || plan.alpha <= 0 || plan.alpha >= 1) {
    throw new InvalidStoppingPlanError(
      "invalid_stopping_alpha",
      `Stopping plan alpha must be strictly between 0 and 1 (got ${String(plan.alpha)})`,
    );
  }
  if (!Array.isArray(plan.milestones) || plan.milestones.length < 1 || plan.milestones.length > 10) {
    throw new InvalidStoppingPlanError(
      "invalid_stopping_milestones",
      "Stopping plan must pre-register between 1 and 10 positive integer milestones",
    );
  }
  let prev = 0;
  for (const m of plan.milestones) {
    if (typeof m !== "number" || !Number.isInteger(m) || m <= 0) {
      throw new InvalidStoppingPlanError(
        "invalid_stopping_milestones",
        `Each milestone must be a positive integer (got ${String(m)})`,
      );
    }
    if (m <= prev) {
      throw new InvalidStoppingPlanError(
        "invalid_stopping_milestones",
        `Stopping milestones must be strictly increasing (${m} <= ${prev})`,
      );
    }
    prev = m;
  }

  const maxCases = plan.milestones[plan.milestones.length - 1]!;
  const kTotal = plan.milestones.length;
  const zAlpha = normalQuantile(1 - plan.alpha / 2);

  let prevCumulativeSpend = 0;
  return plan.milestones.map((cases, index): StoppingMilestoneRecord => {
    if (plan.method === "bonferroni") {
      return { index, cases, nominalAlpha: plan.alpha / kTotal };
    }
    // O'Brien-Fleming incremental alpha spending: strictly conservative early, exact total spend <= alpha.
    const infoFraction = cases / maxCases;
    const cumulativeSpend = Math.min(plan.alpha, 2 * normalUpperTail(zAlpha / Math.sqrt(infoFraction)));
    const incremental = Math.max(1e-12, cumulativeSpend - prevCumulativeSpend);
    prevCumulativeSpend = cumulativeSpend;
    return { index, cases, nominalAlpha: incremental };
  });
}

/** Pre-register a validated OBF/Bonferroni stopping schedule on an immutable 5-tuple. */
export function registerStoppingPlan(
  state: StoppingState,
  tuple: StoppingTuple,
  plan: StoppingPlan,
  now = Date.now(),
): StoppingRecord {
  const tupleKey = stoppingTupleKey(tuple);
  const milestones = validateStoppingPlan(plan);
  const existing = state[tupleKey];
  if (existing?.plan) {
    const sameMethod = existing.plan.method === plan.method;
    const sameAlpha = Math.abs(existing.plan.alpha - plan.alpha) < 1e-12;
    const sameMilestones =
      existing.plan.milestones.length === plan.milestones.length &&
      existing.plan.milestones.every((m, idx) => m.cases === plan.milestones[idx]);
    if (sameMethod && sameAlpha && sameMilestones) {
      return existing;
    }
    // AQR-DEEP-R-R05 / W3-RQ3-P1-02/03: Allow monotonic pool-growth extension (N -> N+k, including bonferroni -> obf
    // when pool grows 20..29 -> 30+) ONLY when zero peeks have occurred yet and final milestone strictly grows.
    const existingMax = existing.plan.milestones[existing.plan.milestones.length - 1]?.cases ?? 0;
    const incomingMax = plan.milestones[plan.milestones.length - 1] ?? 0;
    const noPeeksYet = existing.peekHistory.length === 0 && existing.plan.milestones.every((m) => m.sealedAt === undefined);
    if (sameAlpha && noPeeksYet && incomingMax > existingMax) {
      existing.plan = { method: plan.method, alpha: plan.alpha, milestones, registeredAt: existing.plan.registeredAt };
      return existing;
    }
    throw new InvalidStoppingPlanError(
      "stopping_plan_immutable",
      `Immutable 5-tuple ${tupleKey.slice(0, 12)} already has a pre-registered stopping plan and cannot be altered`,
    );
  }
  // C4BV2-01: Forbid post-hoc back-registration after any unpreregistered peek or prior peek history on this 5-tuple.
  if (existing && (existing.unpreregisteredPeeks > 0 || existing.peekHistory.length > 0)) {
    throw new InvalidStoppingPlanError(
      "stopping_plan_back_registration",
      `Cannot pre-register a stopping plan on 5-tuple ${tupleKey.slice(0, 12)} after ${Math.max(existing.unpreregisteredPeeks, existing.peekHistory.length)} peek(s) have already occurred`,
    );
  }
  const record: StoppingRecord = {
    tupleKey,
    tuple: { ...tuple },
    plan: { method: plan.method, alpha: plan.alpha, milestones, registeredAt: now },
    unpreregisteredPeeks: 0,
    peekHistory: [],
  };
  state[tupleKey] = record;
  return record;
}

/** Inspect the next unsealed pre-registered milestone on a 5-tuple without recording a peek. */
export function nextUnsealedMilestone(
  state: StoppingState | undefined,
  tuple: StoppingTuple,
): StoppingMilestoneRecord | undefined {
  if (!state) return undefined;
  const record = state[stoppingTupleKey(tuple)];
  if (!record?.plan) return undefined;
  // W3-RQ4-P1-04: Once any milestone has crossed (early stop), no later milestone may be entered.
  if (record.plan.milestones.some((m) => m.crossed === true)) return undefined;
  return record.plan.milestones.find((m) => m.sealedAt === undefined);
}

/**
 * Evaluate a sequential peek against the immutable 5-tuple's stopping ledger.
 * - Pre-registered OBF/Bonferroni plan: requires matching the next unsealed milestone; seals that milestone permanently
 *   and tests `pValue < nominalAlpha`. Any out-of-schedule or post-completion peek returns `optional_stopping_violation`
 *   with `verdictOverride: "inconclusive"`.
 * - Unpreregistered 5-tuple: allows at most 1 final evaluation; repeated unpreregistered peeks (2nd / 3rd+ peek)
 *   are hard-blocked as `optional_stopping_violation` (`verdictOverride: "inconclusive"`).
 */
export function evaluateStoppingPeek(
  state: StoppingState,
  tuple: StoppingTuple,
  input: { measuredCases: number; pValue: number; at?: number; earlyStopAllowed?: boolean },
): StoppingEvaluation {
  const tupleKey = stoppingTupleKey(tuple);
  const at = input.at ?? Date.now();
  let record = state[tupleKey];
  if (!record) {
    record = { tupleKey, tuple: { ...tuple }, unpreregisteredPeeks: 0, peekHistory: [] };
    state[tupleKey] = record;
  }

  // Branch A: Pre-registered OBF / Bonferroni schedule
  if (record.plan) {
    if (record.plan.milestones.some((m) => m.crossed === true)) {
      const reason = `optional_stopping_violation: early-stop boundary already crossed on 5-tuple ${tupleKey.slice(0, 12)}; further peeks are forbidden`;
      record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: false, reason });
      return {
        allowed: false,
        tupleKey,
        code: "optional_stopping_violation",
        verdictOverride: "inconclusive",
        reason,
        peekCount: record.peekHistory.length,
      };
    }
    const nextMilestone = record.plan.milestones.find((m) => m.sealedAt === undefined);
    if (!nextMilestone) {
      const reason = `optional_stopping_violation: all ${record.plan.milestones.length} pre-registered milestones on 5-tuple ${tupleKey.slice(0, 12)} are already sealed`;
      record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: false, reason });
      return {
        allowed: false,
        tupleKey,
        code: "optional_stopping_violation",
        verdictOverride: "inconclusive",
        reason,
        peekCount: record.peekHistory.length,
      };
    }
    let matchedMilestone = nextMilestone;
    if (input.measuredCases !== nextMilestone.cases) {
      // W3-RQ3-P1-02: If an earlier interim look was legitimately skipped without peeking (e.g. exclusions dropped
      // completed defect cases below minPooled), allow advancing to an exact later unsealed milestone while sealing
      // skipped earlier milestones as non-crossed (0 alpha spent, strictly conservative FWER <= alpha).
      const laterExact = record.plan.milestones.find(
        (m) => m.sealedAt === undefined && m.cases === input.measuredCases && m.index > nextMilestone.index,
      );
      if (!laterExact) {
        const reason = `optional_stopping_violation: peek at ${input.measuredCases} cases does not match next pre-registered milestone ${nextMilestone.cases} (index ${nextMilestone.index})`;
        record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: false, reason });
        return {
          allowed: false,
          tupleKey,
          code: "optional_stopping_violation",
          verdictOverride: "inconclusive",
          reason,
          milestoneIndex: nextMilestone.index,
          nominalAlpha: nextMilestone.nominalAlpha,
          peekCount: record.peekHistory.length,
        };
      }
      for (const skipped of record.plan.milestones) {
        if (skipped.sealedAt === undefined && skipped.index < laterExact.index) {
          skipped.sealedAt = at;
          skipped.crossed = false;
        }
      }
      matchedMilestone = laterExact;
    }
    const pCrossed = input.pValue < matchedMilestone.nominalAlpha;
    // W3-RQ5-P1-04: Only seal remaining milestones when early-stop settlement is actually permitted
    // (i.e. caller's MUD/noise/family gates passed); otherwise Look 1 is sealed with crossed=false so Look 2 stays open.
    const crossed = pCrossed && input.earlyStopAllowed !== false;
    matchedMilestone.sealedAt = at;
    matchedMilestone.observedP = input.pValue;
    matchedMilestone.crossed = crossed;
    if (crossed) {
      for (const rem of record.plan.milestones) {
        if (rem.sealedAt === undefined) {
          rem.sealedAt = at;
          rem.crossed = false;
        }
      }
    }
    const reason = crossed
      ? `Pre-registered ${record.plan.method.toUpperCase()} milestone ${matchedMilestone.index + 1}/${record.plan.milestones.length} (n=${matchedMilestone.cases}) crossed boundary (p=${input.pValue.toFixed(4)} < alpha=${matchedMilestone.nominalAlpha.toFixed(4)}) and is now sealed.`
      : pCrossed
        ? `Pre-registered ${record.plan.method.toUpperCase()} milestone ${matchedMilestone.index + 1}/${record.plan.milestones.length} (n=${matchedMilestone.cases}) crossed p-value boundary (p=${input.pValue.toFixed(4)} < alpha=${matchedMilestone.nominalAlpha.toFixed(4)}) but did not satisfy early-stop gates; milestone is sealed without early stop.`
        : `Pre-registered ${record.plan.method.toUpperCase()} milestone ${matchedMilestone.index + 1}/${record.plan.milestones.length} (n=${matchedMilestone.cases}) did not cross boundary (p=${input.pValue.toFixed(4)} >= alpha=${matchedMilestone.nominalAlpha.toFixed(4)}) and is now sealed.`;
    record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: true, reason });
    return {
      allowed: true,
      tupleKey,
      reason,
      crossed,
      milestoneIndex: matchedMilestone.index,
      nominalAlpha: matchedMilestone.nominalAlpha,
      peekCount: record.peekHistory.length,
    };
  }

  // Branch B: Unpreregistered sequential peeking on the same immutable 5-tuple
  record.unpreregisteredPeeks += 1;
  const peekCount = record.unpreregisteredPeeks;
  if (peekCount >= 2) {
    const reason = `optional_stopping_violation: unpreregistered sequential peek #${peekCount} on immutable 5-tuple ${tupleKey.slice(0, 12)} is forbidden without a pre-registered OBF/Bonferroni plan`;
    record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: false, reason });
    return {
      allowed: false,
      tupleKey,
      code: "optional_stopping_violation",
      verdictOverride: "inconclusive",
      reason,
      peekCount,
    };
  }
  const reason = `Single unpreregistered evaluation recorded on 5-tuple ${tupleKey.slice(0, 12)}; further sequential peeks require a pre-registered OBF/Bonferroni plan.`;
  record.peekHistory.push({ at, measuredCases: input.measuredCases, pValue: input.pValue, allowed: true, reason });
  return {
    allowed: true,
    tupleKey,
    reason,
    peekCount,
  };
}
