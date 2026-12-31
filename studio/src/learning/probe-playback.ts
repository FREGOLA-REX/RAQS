// Deterministic CuratorDoc.probes playback with non-self-eval isolation, per-case execution,
// explicit skipped-probe tracking, and automated `tier="invariant"` promotion for verified regressions
//.

import type { ProbeTemplateRecord, Sample } from "./curator.ts";
import {
  applyNegativeGuardrail,
  buildProbeInvariantVerifierManifest,
  type NegativeGuardrailDecision,
  StudioVerifierRegistry,
  type UpstreamVerdict,
  type VerifierRunResult,
} from "./verifiers.ts";

export type ProbePlaybackInput = {
  probeId: string;
  /** Optional regression case identifier so multi-case judgments evaluate each case independently (never concatenated). */
  caseId?: string;
  candidateOutput: string;
  /** Optional explicit forbidden patterns (e.g. leaked withdrawn memory tokens or negative-case signatures). */
  forbiddenPatterns?: string[];
  /** Optional explicit required deterministic invariants that must hold in candidate output. */
  requiredInvariants?: string[];
};

export type ProbePlaybackEntry = {
  probeId: string;
  caseId?: string;
  sourceStudy: string;
  triggerCondition: string;
  expectedInvariant: string;
  verdict: VerifierRunResult["verdict"];
  violations: string[];
  errorCode?: string;
  detail?: string;
  sandbox?: string;
  elapsedMs: number;
};

export type SkippedProbeRecord = {
  probeId: string;
  reason: string;
};

export type ProbePlaybackSummary = {
  excludedSelfStudyKey: string | null;
  excludedSelfProbes: string[];
  skippedNonExecutableProbes: SkippedProbeRecord[];
  playedProbes: ProbePlaybackEntry[];
  vetoedProbeIds: string[];
  vetoedCaseIds: string[];
  errorBlockedProbeIds: string[];
  guardrail: "negative_only";
  fallbackToModelApproval: false;
};

export type InvariantPromotionRecord = {
  caseId: string;
  previousTier: "invariant" | "high_risk" | "standard";
  newTier: "invariant";
  promotedAt: number;
  promotionReason: string;
  verifiedBy: string;
};

/** Select strictly independent frozen probes from `CuratorDoc.probes`, excluding every probe harvested
 *  by `excludeStudyKey` (strict non-self-eval isolation: a study NEVER grades its own candidates using
 *  probes it wrote itself!). */
export function selectIndependentPlayableProbes(
  probes: Readonly<Record<string, ProbeTemplateRecord>> | undefined,
  options: { excludeStudyKey?: string | null; maxProbes?: number } = {},
): { playable: ProbeTemplateRecord[]; excludedSelfProbes: string[] } {
  const excludeStudyKey = options.excludeStudyKey ?? null;
  const maxProbes = options.maxProbes ?? 12;
  const all = Object.values(probes ?? {}).sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id));
  const excludedSelfProbes: string[] = [];
  const playable: ProbeTemplateRecord[] = [];
  for (const probe of all) {
    if (probe.guardrail !== "negative_only") continue;
    if (excludeStudyKey && probe.study === excludeStudyKey) {
      excludedSelfProbes.push(probe.id);
      continue;
    }
    playable.push(probe);
  }
  return { playable: playable.slice(0, maxProbes), excludedSelfProbes };
}

/** Play back independent frozen `CuratorDoc.probes` per candidate case through the OS-sandboxed
 *  negative-guard verifier and combine deterministically with `upstreamVerdict` (strictly monotone
 *  veto / fail-closed). Uncompiled prose probes are tracked explicitly in `skippedNonExecutableProbes`
 *  and are NEVER counted as `pass_no_veto`. */
export async function playIndependentProbes<V extends UpstreamVerdict>(params: {
  probes: Readonly<Record<string, ProbeTemplateRecord>> | undefined;
  excludeStudyKey?: string | null;
  evaluateTarget: (probe: ProbeTemplateRecord) => ProbePlaybackInput | ProbePlaybackInput[] | null;
  upstreamVerdict: V;
  registry?: StudioVerifierRegistry;
  verifierId?: string;
}): Promise<{ summary: ProbePlaybackSummary; decision: NegativeGuardrailDecision<V> }> {
  const { playable, excludedSelfProbes } = selectIndependentPlayableProbes(params.probes, {
    excludeStudyKey: params.excludeStudyKey,
  });

  let registry = params.registry;
  let verifierId = params.verifierId ?? "verifier-probe-invariant";
  if (!registry) {
    registry = new StudioVerifierRegistry();
    const manifest = buildProbeInvariantVerifierManifest();
    const reg = registry.register(manifest);
    registry.authorize(manifest.id, "raqs-learning-probe-playback", reg.manifestSha256);
    verifierId = manifest.id;
  }

  const playedProbes: ProbePlaybackEntry[] = [];
  const skippedNonExecutableProbes: SkippedProbeRecord[] = [];
  const rawResults: VerifierRunResult[] = [];

  for (const probe of playable) {
    const evaluated = params.evaluateTarget(probe);
    const targets = evaluated === null ? [] : Array.isArray(evaluated) ? evaluated : [evaluated];
    if (!targets.length) {
      skippedNonExecutableProbes.push({
        probeId: probe.id,
        reason: probe.verifier_kind === "judge" ? "judge_only_probe" : "no_executable_deterministic_rules_or_target",
      });
      continue;
    }
    for (const input of targets) {
      const hasRules = (input.forbiddenPatterns?.length ?? 0) > 0 || (input.requiredInvariants?.length ?? 0) > 0;
      if (!hasRules) {
        skippedNonExecutableProbes.push({
          probeId: probe.id,
          reason: "no_executable_deterministic_rules",
        });
        continue;
      }
      const run = await registry.run(verifierId, {
        probe_id: probe.id,
        ...(input.caseId ? { case_id: input.caseId } : {}),
        candidate_output: input.candidateOutput,
        forbidden_patterns: input.forbiddenPatterns ?? [],
        required_invariants: input.requiredInvariants ?? [],
      });
      rawResults.push(run);
      playedProbes.push({
        probeId: probe.id,
        ...(input.caseId ? { caseId: input.caseId } : {}),
        sourceStudy: probe.study,
        triggerCondition: probe.trigger_condition,
        expectedInvariant: probe.expected_invariant,
        verdict: run.verdict,
        violations: run.violations,
        ...(run.errorCode ? { errorCode: run.errorCode } : {}),
        ...(run.detail ? { detail: run.detail } : {}),
        ...(run.sandbox ? { sandbox: run.sandbox } : {}),
        elapsedMs: run.elapsedMs,
      });
    }
  }

  const decision = applyNegativeGuardrail(params.upstreamVerdict, rawResults);
  const vetoedEntries = playedProbes.filter((p) => p.verdict === "veto_reject");
  return {
    summary: {
      excludedSelfStudyKey: params.excludeStudyKey ?? null,
      excludedSelfProbes,
      skippedNonExecutableProbes,
      playedProbes,
      vetoedProbeIds: [...new Set(vetoedEntries.map((p) => p.probeId))],
      vetoedCaseIds: [...new Set(vetoedEntries.map((p) => p.caseId).filter((c): c is string => Boolean(c)))],
      errorBlockedProbeIds: [...new Set(playedProbes.filter((p) => p.verdict === "error_blocked").map((p) => p.probeId))],
      guardrail: "negative_only",
      fallbackToModelApproval: false,
    },
    decision,
  };
}

/** Automatically promote verified hard/consistent regressions in `CuratorDoc.samples` to protected
 *  `tier: "invariant"` (permanently immune to `CASES_PER_FAMILY` capacity eviction & guaranteed into
 *  Bucket 1 zero-tolerance invariant veto in `judgment.ts`). */
export function promoteVerifiedRegressionsToInvariant(
  samples: Record<string, Sample> | undefined,
  evidence: {
    consistentBrokenIds?: readonly string[];
    verifierVetoedCaseIds?: readonly string[];
    confirmedHardDefectIds?: readonly string[];
    verifiedBy: string;
    at: number;
  },
): InvariantPromotionRecord[] {
  if (!samples) return [];
  const reasonsByCase = new Map<string, string[]>();
  for (const id of evidence.consistentBrokenIds ?? []) {
    reasonsByCase.set(id, [...(reasonsByCase.get(id) ?? []), "consistent_hard_regression_across_repeats"]);
  }
  for (const id of evidence.verifierVetoedCaseIds ?? []) {
    reasonsByCase.set(id, [...(reasonsByCase.get(id) ?? []), "deterministic_verifier_veto"]);
  }
  for (const id of evidence.confirmedHardDefectIds ?? []) {
    reasonsByCase.set(id, [...(reasonsByCase.get(id) ?? []), "verified_hard_defect_regression"]);
  }

  const promoted: InvariantPromotionRecord[] = [];
  for (const [caseId, reasons] of [...reasonsByCase.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sample = samples[caseId];
    if (!sample || sample.retired || sample.tier === "invariant") continue;
    const previousTier = sample.tier ?? "standard";
    sample.tier = "invariant";
    (sample as Sample & { invariantPromotion?: InvariantPromotionRecord }).invariantPromotion = {
      caseId,
      previousTier,
      newTier: "invariant",
      promotedAt: evidence.at,
      promotionReason: [...new Set(reasons)].join("; "),
      verifiedBy: evidence.verifiedBy,
    };
    promoted.push({
      caseId,
      previousTier,
      newTier: "invariant",
      promotedAt: evidence.at,
      promotionReason: [...new Set(reasons)].join("; "),
      verifiedBy: evidence.verifiedBy,
    });
  }
  return promoted;
}
