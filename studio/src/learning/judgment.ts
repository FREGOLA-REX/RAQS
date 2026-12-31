// Judging two configurations on the regression cases (platform design §220, §302; RSI reader §7.1–§7.3, §7.5). A
// configuration is the version of every asset of both layers, and for a package the candidates in place of the assets
// they change. Each case's step runs in each arm, twice, read-only: the arm sets the step agent's instructions, the
// versions of the skills it mounts and the memory entries it reads (a trial configuration, §302) over the case's
// captured assembly. The host checks each run, counts its forbidden items and keeps its cost; the protection judge reads
// repeat i of one arm against repeat i of the other. The statistics (gate.ts) decide. A judgment does one pair of runs a
// round, keeps what it ran, and resumes where it stopped.
//
// Pure case selection, quota allocation, and single-source coverage projection live in `./protection-selection.ts`
// (re-exported here for callers); this module owns replay execution, judgment orchestration, and persistence.

import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { ExecutionSnapshot } from "../agent/documents.ts";
import { unitInstructions, type WorkStartInputs } from "../agent/work.ts";
import { mountedOn, type Organization, ROOT } from "../agents/organization.ts";
import { PLANNER } from "../agent/planner.ts";
import { playbookId } from "../agents/roster.ts";
import { SKILL_KIND_SET } from "../shared/asset-kinds.ts";
import { adoptionTimestampMs } from "../shared/learning.ts";
import type { EngineClient, ProposalItem } from "../engine/client.ts";
import { revisionStudy } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { ModelBudgetError, ModelScopeError } from "../models/budgets.ts";
import { conservativeJudgeNoiseUpperBound } from "./calibration.ts";
import {
  evaluateStoppingPeek,
  nextUnsealedMilestone,
  registerStoppingPlan,
  type StoppingEvaluation,
  type StoppingPlan,
  type StoppingRecord,
  type StoppingState,
  type StoppingTuple,
  stoppingTupleKey,
} from "./gain-stopping.ts";
import { consistentBreaks, type Cost, costNoise, GAIN_SPEC, judgeCost, judgeFamily, judgeImprovement, JUDGED, MIN_NOISE_READINGS, type Noise, type Run, SPEC, verdictOf, type Verdict } from "./gate.ts";
import { caseStep, effectiveMountDelta, expectedReplayRefusal, guard, judge, type PlanArm, planPair, replayable, type ReplayDependencies, type SandboxResult, type TreeBody, withHandoff, withOrganization } from "./replay.ts";
import { caseInForce, CuratorDoc, diffEnvironment, type EnvironmentFingerprint, familyOf, improvementCase, inForce, isEnvironmentComplete, markDriftRevalidation, type ProbeTemplateRecord, READS_DAYS, retireBeyond, type Sample } from "./curator.ts";
import {
  type InvariantPromotionRecord,
  playIndependentProbes,
  type ProbePlaybackInput,
  type ProbePlaybackSummary,
  promoteVerifiedRegressionsToInvariant,
} from "./probe-playback.ts";
import type { StudioVerifierRegistry } from "./verifiers.ts";
import {
  acceptable,
  type CaseRef,
  type CoverageReport,
  JUDGMENT_RUNS,
  mergeSelectionsWithCoverage,
  selectOrdinaryCases,
  selectPackageCases,
  selectPlanCases,
  selectStratifiedCases,
  type SelectionOutcome,
  summarizeCoverageFromSelection,
} from "./protection-selection.ts";
import { type Learned, readersOf } from "./sharing.ts";

export {
  acceptable,
  ACROSS,
  type BucketCountSummary,
  type CaseRef,
  type CaseSourceKind,
  casesOf,
  type CoverageBudgetAllocation,
  type CoverageReport,
  JUDGMENT_RUNS,
  mergeSelectionsWithCoverage,
  packageCases,
  planCases,
  PROTECTION_QUOTAS,
  type ProtectionBucket,
  READERS,
  SEARCH_CASES,
  type SelectedProtectionCase,
  type SelectionOutcome,
  selectOrdinaryCases,
  selectPackageCases,
  selectPlanCases,
  selectProtectionCases,
  selectStratifiedCases,
  stratifiedCases,
  type StratumCoverageSummary,
  summarizeCoverageFromSelection,
} from "./protection-selection.ts";

const log = logger("judgment");

/** The version of each asset in force, with its kind, by id. */
export type Manifest = Record<string, { kind: string; version: string }>;
/** An arm's organization by node: what the step reads of it (§304). */
type ArmTree = TreeBody & Record<string, { mounts?: string[]; excluded?: string[]; mount_all?: boolean }>;
/** The kinds a configuration holds: both layers' assets. */
const KINDS = ["playbook", "skill", "memory_entry", "usercard", "organization", "plugin"];
/** The organization's asset identity; an arm sets it as it sets the other assets (§304). */
const ORGANIZATION = "organization";
const SKILLS = SKILL_KIND_SET;

/** The gain measurement's runs (§300.6): 40 improvement and 40 protection cases, two repeats in two arms; and the
 * improvement cases no study read that make a check against the reference one. */
export const GAIN_RUNS = 320;
export const GAIN_CASES = GAIN_SPEC.minPooled;
export const JUDGMENTS_A_WEEK = 2;
export const CHECK_EVERY = { adoptions: 3, days: 30 };
/** Evaluation spec (§304): the share of a judgment's runs that whole planned requests may take when it changes how
 * members work together (the organization, the Planner's Playbook or a method entry). */
export const PLAN_SHARE = 0.5;
/** Evaluation spec (§304): the runs one whole planned request is expected to take in both arms before its own are
 * measured (two plannings, about three steps run again in each, two syntheses). */
export const PLAN_RUNS = 10;
/** Judgments kept on record, newest first. */
const KEPT = 6;

/** One run's result as kept: the host's checks (null: not checked), its forbidden items, its cost and its record; on an
 * improvement case, whether its defect is gone (1) or still there (0), unset when the judge could not tell. */
export type RunRecord = { hard: number; checks: { references: boolean | null }; forbidden: Record<string, number>; conversation?: string; answer: string; fixed?: number; cost?: Cost } | { failed: string };
/** One arm: a configuration, and for a package the candidates that stand in for the assets they change. */
type Arm = { manifest: Manifest; proposals?: readonly ProposalItem[] };
type ComparisonBase = { id: string; organization: Organization; memories: Record<string, string>; plugins: Record<string, string> };
export type Judgment = {
  id: string;
  kind: "aa" | "cumulative" | "package";
  /** The judge it was read by: model and the judges' version. */
  judge: string;
  started: number;
  settled?: number;
  arms: { parent: Manifest; candidate: Manifest; proposals?: string[] };
  /** A package's joint, its agent and the revision study that proposed it (§302). */
  package?: { joint: string; node: string; study: string; members: string[]; consolidation?: true; shadow?: true };
  cases: CaseRef[];
  /** Cases that cannot run as both arms, with why. */
  excluded: Record<string, string>;
  /** By `case|arm|repeat`. */
  runs: Record<string, RunRecord>;
  /** The candidate's reading by `case|repeat`: +1, 0 or -1. */
  readings: Record<string, number>;
  spent: number;
  /** Its runs at most; a gain measurement's are more (§300.6). */
  budget?: number;
  gain?: true;
  verdict?: Omit<Verdict, "families"> & { families: Verdict["families"] };
  /** For a package: the defects fixed on the cases its study read against those on the cases it did not, and whether
   * they point the same way (§7.2, HarnessDev measured 34 of 64). */
  agreement?: { search: number | null; accept: number | null; agree: boolean | null };
  noise?: Noise;
  /** RSI-HIST-01 coverage & drift transparency report. */
  coverageReport?: CoverageReport;
  /** Environment fingerprint captured when this judgment opened (RSI-HIST-01). */
  environment?: EnvironmentFingerprint;
  /** non-self-eval deterministic CuratorDoc.probes playback summary (monotone negative-guard only). */
  probePlayback?: ProbePlaybackSummary;
  /** verified hard regressions automatically promoted to protected tier="invariant". */
  promotedInvariants?: InvariantPromotionRecord[];
  /** Stable eligible-pool identity for stopping 5-tuple (invariant to mutable case-subset draws; C4BV2-01). */
  poolIdentity?: string;
};
export type Reference = { manifest: Manifest; at: number; by: string; reason: string };

export type JudgmentDependencies = {
  harness: Harness;
  engine: EngineClient;
  replays(): ReplayDependencies;
  /** Optional OS-sandboxed negative-guard verifier registry for CuratorDoc.probes deterministic playback. */
  probeVerifierRegistry?: StudioVerifierRegistry;
  /** Optional mapper from a frozen ProbeTemplateRecord + Judgment to deterministic per-case verifier payload(s). */
  probeTargetFor?: (probe: ProbeTemplateRecord, judgment: Judgment) => ProbePlaybackInput | ProbePlaybackInput[] | null;
  /** Put an agent's guidance text in place of what its instructions carry (studio's `withPlaybook`). */
  place(current: string, candidate: ProposalItem): string;
  /** The judge in force: model and the judges' version. */
  judge(): string;
  /** The loss readings in force (curator `rulerFor`): an improvement case's defect counts only when read under them. */
  ruler?(): ReadonlySet<string>;
  /** Switch cumulative_protection: off, the configuration in force is not checked against the reference; a package is
   * still judged (§302). On when unset. */
  cumulative?(): boolean;
  /** Current environment fingerprint for drift-triggered `needsRevalidation` (RSI-HIST-01). */
  environment?(): EnvironmentFingerprint | Promise<EnvironmentFingerprint | undefined> | undefined;
  now?(): number;
};

export async function manifestInForce(engine: EngineClient): Promise<Manifest> {
  const lists = await Promise.all(KINDS.map(async (kind) => (await engine.assets(kind).catch(() => [])).map((item) => [item.id, { kind, version: item.version }] as const)));
  return Object.fromEntries(lists.flat());
}

/** The assets of two configurations whose versions differ, with their kinds. */
export function differing(a: Manifest, b: Manifest): { id: string; kind: string }[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((id) => a[id]?.version !== b[id]?.version).map((id) => ({ id, kind: (a[id] ?? b[id])!.kind }));
}

/** A run's host checks, forbidden items and cost, from structured sandbox fields (C4-TDD-RSI-07: zero process regex). */
export function scored(result: SandboxResult): Exclude<RunRecord, { failed: string }> {
  const references = result.unresolved === undefined ? null : result.unresolved === null;
  // Structured refused tool-call count computed directly from `toolResult.isError` messages in `sandboxRun`.
  const refused = typeof result.refusedCalls === "number" && result.refusedCalls > 0 ? result.refusedCalls : 0;
  const checks = { references };
  const checked = Object.values(checks).filter((value) => value !== null);
  return {
    hard: checked.length ? checked.filter(Boolean).length / checked.length : 1,
    checks,
    forbidden: { ...(refused ? { refused_call: refused } : {}), ...(result.reminders ? { reference_reminder: result.reminders } : {}) },
    ...(result.conversation ? { conversation: result.conversation } : {}),
    answer: result.answer.slice(0, 1500),
    ...(result.cost ? { cost: result.cost } : {}),
  };
}

function emptyPlanSelection(now: number): SelectionOutcome {
  return {
    cases: [],
    scopedProtectionPool: [],
    report: summarizeCoverageFromSelection({
      scope: { mode: "plan" },
      scopedProtectionPool: [],
      chosen: [],
      budgetAllocation: {
        totalCaseBudget: 0,
        improvementSelected: 0,
        searchSelected: 0,
        planSelected: 0,
        readerProtectionSelected: 0,
        protectionBudget: 0,
        protectionSelected: 0,
      },
      now,
    }),
  };
}

export class Judgments {
  private readonly deps: JudgmentDependencies;

  constructor(deps: JudgmentDependencies) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** One round: start what is due, or run one pair of an open judgment, or settle it; true when it did something. */
  async checkOnce(): Promise<boolean> {
    const doc = await this.deps.harness.snapshot(CuratorDoc, BG);
    const open = Object.values(doc?.judgments ?? {}).find((item) => item.settled === undefined);
    if (open) return await this.advance(open);
    return await this.startDue();
  }

  /** The reference is set once, from the configuration in force; then an A/A when the judge in force has no noise on
   * record, otherwise a waiting package, or a cumulative check when one is due; within the judgments a week. */
  private async startDue(): Promise<boolean> {
    const { harness, engine } = this.deps;
    const doc = await harness.snapshot(CuratorDoc, BG);
    const waiting = await this.waitingPackage(doc?.judgments ?? {});
    if (!waiting && this.deps.cumulative && !this.deps.cumulative()) return false;
    const now = this.now();
    const current = await manifestInForce(engine);
    if (!doc?.reference) {
      await harness.commit(async (tx) => { (await tx.doc(CuratorDoc)).reference = { manifest: current, at: now, by: "platform", reason: "The configuration in force when the cumulative protection began (§220)." }; }, BG);
      return true;
    }
    const recent = Object.values(doc.judgments ?? {}).filter((item) => item.started > now - 7 * 86_400_000);
    if (recent.length >= JUDGMENTS_A_WEEK) return false;
    // Cases kept before §216 learn which of their steps run again by themselves, as protection's draw teaches them.
    const legacy = Object.values(doc.samples ?? {}).filter((item) => !item.replayable && !item.retired);
    if (legacy.length) {
      const found = new Map(await Promise.all(legacy.map(async (item) => [item.root, (await Promise.all(item.nodes.map(async (node) => ((await replayable(engine, item.capture, node).catch(() => "unreadable")) === true ? node : undefined)))).filter((node): node is string => Boolean(node))] as const)));
      await harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        for (const [root, runnable] of found) {
          const item = curator.samples?.[root];
          if (!item || item.replayable) continue;
          item.replayable = runnable;
          if (!runnable.length) item.retired = { at: now, reason: "No step of it runs again by itself from its capture." };
        }
      }, BG);
      return true;
    }
    // Defects read before §301 become improvement cases where their step runs again by itself, as a new reading keeps
    // them; what a study read is search material (D_search).
    const keys = new Set(Object.keys(doc.samples ?? {}));
    const ruler = this.deps.ruler?.();
    // A defect read under rules since changed waits for its request's reading under the rules in force (§218).
    const missing = Object.values(doc.signals ?? {}).filter((item) => !item.also && !keys.has(item.root) && (item.mechanism || item.quote) && !doc.backfilled?.includes(item.root) && (!ruler || inForce(item, doc.judged ?? {}, ruler)));
    if (missing.length) {
      const found = await Promise.all(missing.map(async (item) => [item, (await replayable(engine, item.capture, item.node).catch(() => "unreadable")) === true] as const));
      await harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        curator.backfilled = [...(curator.backfilled ?? []), ...missing.map((item) => item.root)];
        for (const [item, runs] of found) {
          const made = runs ? improvementCase(item, curator.judged[item.root]?.trigger, [item.node], [item.node], item.at) : undefined;
          if (!made || curator.samples?.[item.root]) continue;
          const study = item.leg ?? Object.entries(curator.legs ?? {}).find(([, leg]) => leg.roots.includes(item.root) || leg.held === item.root)?.[0];
          curator.samples = { ...(curator.samples ?? {}), [item.root]: { ...made, ...(study ? { seen: { by: study, at: now } } : {}) } };
          retireBeyond(curator.samples, familyOf(made), now, true);
        }
      }, BG);
      return true;
    }
    const currentEnv = this.deps.environment ? await this.deps.environment() : undefined;
    const envComplete = isEnvironmentComplete(currentEnv);
    if (doc.samples && Object.keys(doc.samples).length > 0) {
      let drifted = 0;
      await harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        if (curator.samples) drifted = markDriftRevalidation(curator.samples, currentEnv, now);
        if (currentEnv) curator.lastEnv = currentEnv;
      }, BG);
      if (drifted > 0) log.info("drift marked samples for revalidation", { drifted, env: currentEnv ?? null });
    } else if (currentEnv) {
      await harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        curator.lastEnv = currentEnv;
      }, BG);
    }
    const freshDoc = (await harness.snapshot(CuratorDoc, BG)) ?? doc;
    const samples = Object.values(freshDoc.samples ?? {});
    const stands = ruler ? (sample: Sample) => caseInForce(sample, freshDoc.judged ?? {}, ruler) : undefined;
    const judge = this.deps.judge();
    let judgment: Judgment;
    const selOpts = { seed: `${judge}|${now}`, now, includeBucketMeta: true };
    // Until the judge in force has read enough identical work, each judgment is another A/A, adding to its noise.
    const calibrationSel = (freshDoc.noise?.[judge]?.readings ?? 0) < MIN_NOISE_READINGS ? selectOrdinaryCases(samples, JUDGMENT_RUNS, stands, selOpts) : undefined;
    if (calibrationSel?.cases.length) {
      judgment = this.opened("aa", judge, now, { parent: current, candidate: current }, calibrationSel.cases);
      judgment.coverageReport = { ...calibrationSel.report, environmentComplete: envComplete };
    } else {
      if (waiting) {
        const leg = freshDoc.legs?.[waiting.study];
        const read = new Set([...(leg?.roots ?? []), ...(leg?.held ? [leg.held] : []), ...(leg?.protect ?? [])]);
        let selection: SelectionOutcome;
        if (waiting.consolidation) {
          // A consolidation is judged on every agent that reads what it changes, in strata weighed by their reads (§303).
          const organization = await engine.organization();
          const reads = await engine.workFactReaders(waiting.assets.map((item) => item.id), READS_DAYS).catch(() => ({} as Record<string, Record<string, number>>));
          const weights = new Map<string, number>();
          for (const asset of waiting.assets) {
            const readers = readersOf(asset, organization, reads[asset.id]);
            for (const node of readers === "many" ? Object.keys(reads[asset.id] ?? {}) : readers) weights.set(node, (weights.get(node) ?? 0) + (reads[asset.id]?.[node] ?? 0));
          }
          // The agents whose line, routing, role or mounts an organization candidate changes, and the ones above them,
          // are strata too, whatever their recent reads (§304).
          if (waiting.together) {
            const tree = (await engine.proposals("draft").catch(() => [] as ProposalItem[])).find((item) => waiting.members.includes(item.id) && item.asset.kind === "organization");
            const after = ((tree?.asset.content as { nodes?: TreeBody } | undefined)?.nodes ?? {}) as TreeBody, before = ((tree?.parent?.content as { nodes?: TreeBody } | undefined)?.nodes ?? {}) as TreeBody;
            for (const [id, entry] of Object.entries(after)) {
              if (JSON.stringify(entry) === JSON.stringify(before[id])) continue;
              for (const node of [id, entry.parent ?? undefined]) if (node && !weights.has(node)) weights.set(node, 0);
            }
          }
          // A change to how members work together is judged on whole planned requests run again too (§304).
          const planSel = waiting.together
            ? selectPlanCases(samples, read, Math.floor((JUDGMENT_RUNS * PLAN_SHARE) / (SPEC.repeats * PLAN_RUNS)), stands, selOpts)
            : emptyPlanSelection(now);
          // A request run whole is not also run as one of its steps: a case is drawn once.
          const stratSel = selectStratifiedCases(
            samples,
            [...weights].map(([node, weight]) => ({ node, weight })),
            new Set([...read, ...planSel.cases.map((item) => item.case)]),
            JUDGMENT_RUNS - planSel.cases.length * SPEC.repeats * PLAN_RUNS,
            stands,
            selOpts,
          );
          selection = mergeSelectionsWithCoverage(planSel, stratSel, now);
        } else {
          // The other agents that read a skill the package changes are checked too.
          const organization = waiting.skills.length ? await engine.organization().catch(() => undefined) : undefined;
          const readers = organization ? [...new Set(waiting.skills.flatMap((skill) => mountedOn(organization, skill)))] : [];
          selection = selectPackageCases(samples, waiting.node, waiting.study, read, JUDGMENT_RUNS, stands, readers, selOpts);
        }
        judgment = this.opened("package", judge, now, { parent: current, candidate: current, proposals: waiting.members }, selection.cases);
        judgment.coverageReport = { ...selection.report, environmentComplete: envComplete };
        judgment.poolIdentity = stablePoolIdentity({
          kind: "package",
          gain: false,
          node: waiting.node,
          consolidation: Boolean(waiting.consolidation),
        });
        // A package with nothing to run on is still judged: its verdict says nothing was measured, and the user is told.
        judgment.package = { joint: waiting.joint, node: waiting.node, study: waiting.study, members: waiting.members, ...(waiting.consolidation ? { consolidation: true as const } : {}), ...(waiting.shadow ? { shadow: true as const } : {}) };
      } else {
        if (this.deps.cumulative && !this.deps.cumulative()) return false;
        const last = Object.values(freshDoc.judgments ?? {}).filter((item) => item.kind === "cumulative").sort((a, b) => b.started - a.started)[0];
        const since = last?.started ?? freshDoc.reference!.at;
        const adoptedProposals = await engine.proposals("adopted").catch(() => []);
        const activations = typeof engine.assetActivations === "function"
          ? await engine.assetActivations(since / 1000).catch(() => [])
          : [];
        // Deduplicate by (asset_id, version, at) so proposals + manual rollbacks never double-count or miss reactivations.
        const uniqueChanges = new Set<string>();
        for (const item of adoptedProposals) {
          const atMs = adoptionTimestampMs(item);
          if (atMs !== null && atMs > since) {
            uniqueChanges.add(`${item.asset_id}|${item.candidate_version}|${Math.round(atMs)}`);
          }
        }
        for (const event of activations) {
          const atMs = event.at * 1000;
          if (event.asset_id && event.version && atMs > since) {
            uniqueChanges.add(`${event.asset_id}|${event.version}|${Math.round(atMs)}`);
          }
        }
        const adopted = uniqueChanges.size;
        if (adopted < CHECK_EVERY.adoptions && now - since < CHECK_EVERY.days * 86_400_000) return false;
        // With enough improvement cases no study read, the check against the reference is the gain measurement (§300.6).
        const gain = acceptable(samples, stands).length >= GAIN_CASES;
        const runs = gain ? GAIN_RUNS : JUDGMENT_RUNS;
        // When how members work together differs from the reference (the organization or the Planner's Playbook), the
        // check covers work across members too, run whole (§304; the base algorithm's protection of multi-member work).
        const together = differing(freshDoc.reference!.manifest, current).some((item) => item.id === ORGANIZATION || item.id === playbookId(PLANNER));
        const planSel = together
          ? selectPlanCases(samples, new Set(), Math.floor((runs * PLAN_SHARE) / (SPEC.repeats * PLAN_RUNS)), stands, selOpts)
          : emptyPlanSelection(now);
        const mainSel = selectOrdinaryCases(samples, runs - planSel.cases.length * SPEC.repeats * PLAN_RUNS, stands, {
          ...selOpts,
          exclude: new Set(planSel.cases.map((item) => item.case)),
        });
        const selection = mergeSelectionsWithCoverage(planSel, mainSel, now);
        if (!selection.cases.length) return false;
        judgment = this.opened("cumulative", judge, now, { parent: freshDoc.reference!.manifest, candidate: current }, selection.cases);
        judgment.coverageReport = { ...selection.report, environmentComplete: envComplete };
        judgment.poolIdentity = stablePoolIdentity({
          kind: "cumulative",
          gain: Boolean(gain),
          node: "",
          consolidation: false,
        });
        if (gain) Object.assign(judgment, { budget: GAIN_RUNS, gain: true as const });
      }
    }
    if (currentEnv) judgment.environment = currentEnv;
    // W3-RQ-R02 / W3-RQ2-P1-05 / W3-RQ3-P1-02: Pre-register sequential OBF/Bonferroni stopping schedule on immutable 5-tuple
    // for ALL non-AA cumulative (including non-gain 20..29) and package judgments.
    // Stratify Look 1 proportionally across every family while ensuring >= GAIN_SPEC.minPooled defect cases in the
    // Look 1 prefix so Look 1 is reachable (<= 85% of counted cases) and evaluates every family on its Look 1 subset.
    const searchCases = judgment.cases.filter((item) => item.search);
    const countedCases = judgment.cases.filter((item) => !item.search);
    const countedCasesCount = countedCases.length;
    const stoppingTuple = judgment.kind !== "aa" ? stoppingTupleOf(judgment) : undefined;
    const stratified =
      judgment.kind === "cumulative" && judgment.gain
        ? stratifyLook1Prefix(countedCases, GAIN_SPEC.minPooled)
        : undefined;
    if (stratified) {
      judgment.cases = [...searchCases, ...stratified.ordered];
    }
    const canPlaceInterimLook1 = Boolean(stratified);
    const look1Candidate = stratified?.look1Count ?? countedCasesCount;
    const defaultPlan: StoppingPlan | undefined =
      judgment.kind === "cumulative" && countedCasesCount >= 1
        ? {
            method: judgment.gain && canPlaceInterimLook1 ? "obf" : "bonferroni",
            alpha: judgment.gain ? GAIN_SPEC.alpha : SPEC.alpha,
            milestones: canPlaceInterimLook1 ? [look1Candidate, countedCasesCount] : [countedCasesCount],
          }
        : judgment.kind === "package" && countedCasesCount >= 1
          ? {
              method: "bonferroni",
              alpha: SPEC.alpha,
              milestones: [countedCasesCount],
            }
          : undefined;
    // Pre-flight check: if this tuple already exhausted all pre-registered stopping milestones, skip wasting 160-320 runs (W3-RQ2-P2-02).
    if (stoppingTuple && defaultPlan) {
      const existingRec = freshDoc?.stopping?.[stoppingTupleKey(stoppingTuple)];
      if (
        existingRec?.plan &&
        existingRec.plan.milestones.length > 0 &&
        (existingRec.plan.milestones.some((m) => m.crossed === true) ||
          existingRec.plan.milestones.every((m) => m.sealedAt !== undefined))
      ) {
        log.info("skipping judgment start because stopping tuple is already stopped or milestones are sealed", { judgment: judgment.id, tupleKey: stoppingTupleKey(stoppingTuple) });
        return false;
      }
    }
    await harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      const kept = Object.values(curator.judgments ?? {}).sort((a, b) => b.started - a.started).slice(0, KEPT - 1);
      curator.judgments = Object.fromEntries([...kept, judgment].map((item) => [item.id, item]));
      if (stoppingTuple && defaultPlan) {
        curator.stopping ??= {};
        const key = stoppingTupleKey(stoppingTuple);
        try {
          // Always delegate to registerStoppingPlan so monotonic pool-growth extension (N -> N+k before first peek)
          // works cleanly while keeping sealed schedules immutable (W3-RQ2-P2-02).
          registerStoppingPlan(curator.stopping, stoppingTuple, defaultPlan, now);
        } catch (err) {
          if (curator.stopping[key]) {
            log.info("stopping plan already active for tuple; keeping immutable schedule", { judgment: judgment.id, tupleKey: key });
          } else {
            throw err;
          }
        }
      }
    }, BG);
    log.info("judgment started", { judgment: judgment.id, kind: judgment.kind, cases: judgment.cases.length, excluded: Object.keys(judgment.excluded).length });
    return true;
  }

  /** A judgment of `kind` between two arms. Every asset of both layers is put in place in each arm, the organization
   * too (§304); a case that cannot run as both is left out when it runs, with why, and counts against its family's
   * coverage. */
  private opened(kind: Judgment["kind"], judge: string, now: number, arms: Judgment["arms"], cases: CaseRef[]): Judgment {
    const judgment: Judgment = { id: `judgment-${kind}-${now}`, kind, judge, started: now, arms, cases, excluded: {}, runs: {}, readings: {}, spent: 0 };
    return judgment;
  }

  /** The oldest package a revision study proposed whose candidates all passed their reviews and that no judgment has read
   * yet (§302). */
  private async waitingPackage(judgments: Record<string, Judgment>): Promise<{ joint: string; node: string; study: string; consolidation: boolean; members: string[]; assets: Learned[]; skills: string[]; together: boolean; shadow?: true } | undefined> {
    const drafts = await this.deps.engine.proposals("draft").catch(() => [] as ProposalItem[]);
    const judged = new Set(Object.values(judgments).filter((item) => item.settled === undefined).flatMap((item) => (item.package ? [item.package.joint] : [])));
    const packages = new Map<string, ProposalItem[]>();
    for (const item of drafts) if (item.joint?.kind === "revision" && !judged.has(item.joint.id)) packages.set(item.joint.id, [...(packages.get(item.joint.id) ?? []), item]);
    for (const [joint, items] of [...packages].sort(([, a], [, b]) => Math.min(...a.map((item) => item.created)) - Math.min(...b.map((item) => item.created)))) {
      // Every candidate of it is waiting, reviewed and passed, and none is being revised or was judged already.
      if (items.length !== items[0]!.joint!.members.length + 1) continue;
      // The engine holds a package as being prepared until the task set judged it as it stands; one split from a judged
      // package is judged again (§303). Each candidate's own review passed, and none is being revised.
      if (items.some((item) => item.standing !== "preparing" || item.revision?.running || !item.reviews.filter((review) => review.reviewer !== JUDGED).at(-1)?.passed)) continue;
      // The revision study is the joint's: a candidate revised after its review comes from the study that revised it
      // (found on synth302).
      const study = revisionStudy(items[0]!.joint);
      if (!study) continue;
      const declared = ((await this.deps.engine.brief(study).catch(() => undefined)) as { request?: { package?: { kind?: string; node?: string } } } | undefined)?.request?.package;
      const consolidation = declared?.kind === "consolidation";
      if (!declared || (!consolidation && !declared.node)) continue;
      return { joint, node: consolidation ? "" : declared.node!, study, consolidation, members: items.map((item) => item.id).sort(), assets: items.map((item) => ({ id: item.asset_id, kind: item.asset.kind, reader: (item.asset.content as { reader?: { scope: string; owner: string } }).reader })), skills: items.filter((item) => SKILLS.has(item.asset.kind)).map((item) => item.asset_id), ...(items[0]!.joint!.shadow ? { shadow: true as const } : {}), together: items.some((item) => item.asset.kind === "organization" || item.asset_id === playbookId(PLANNER) || (item.asset.content as { type?: unknown }).type === "method") };
    }
    return undefined;
  }

  /** Run the next pair of an open judgment, or settle it when nothing is left or its runs are spent. */
  private async advance(judgment: Judgment): Promise<boolean> {
    const next = judgment.cases.flatMap((item) => Array.from({ length: SPEC.repeats }, (_, index) => ({ item, repeat: index + 1 }))).find(({ item, repeat }) => !judgment.excluded[item.case] && judgment.readings[`${item.case}|${repeat}`] === undefined);
    // A case the candidate consistently broke rejects whatever the rest show: settle at once (§301).
    const counted = judgment.cases.filter((item) => !item.search).map((item) => item.case);
    const budgetExhausted = Boolean(next) && judgment.spent + 2 > (judgment.budget ?? JUDGMENT_RUNS);
    if (!next || budgetExhausted || consistentBreaks(runsOf(judgment), counted, SPEC.repeats).length) {
      return await this.settle(
        judgment,
        budgetExhausted ? "Judgment stopped early after reaching its run budget before completing all cases." : undefined,
      );
    }
    const { item, repeat } = next;
    if (item.plan) return await this.advancePlan(judgment, item, repeat);
    const step = await caseStep(this.deps.engine, item.capture, item.node);
    if ("reason" in step) {
      const excluded = await this.record(judgment, (draft) => { draft.excluded[item.case] = step.reason; });
      await this.maybeEvaluateInterimMilestone(judgment.id);
      return excluded;
    }
    const deps = this.deps.replays();
    const proposals = judgment.arms.proposals?.length ? (await this.deps.engine.proposals("draft").catch(() => [] as ProposalItem[])).filter((proposal) => judgment.arms.proposals!.includes(proposal.id)) : [];
    if (judgment.arms.proposals?.length && proposals.length !== judgment.arms.proposals.length) return await this.settle(judgment, "A candidate of the package was decided or replaced while it was being judged.");
    const organized = this.organized(judgment, proposals);
    const base = await this.comparisonBase();
    const prepare = (arm: Arm) => this.armed(step.execution, item.node, arm, organized, base);
    let pair;
    try {
      pair = [await prepare({ manifest: judgment.arms.parent }), await prepare({ manifest: judgment.arms.candidate, proposals })] as const;
    } catch (error) {
      if (!expectedReplayRefusal(error)) throw error;
      const excluded = await this.record(judgment, (draft) => { draft.excluded[item.case] = `The captured case could not be assembled: ${error.detail}`; });
      await this.maybeEvaluateInterimMilestone(judgment.id);
      return excluded;
    }
    let budgetPaused = false;
    const run = (execution: ExecutionSnapshot) =>
      deps.sandbox(execution, step.task).catch((error: unknown) => {
        // W3-RQ-RSI-01: Budget exhaustion pauses the judgment cleanly instead of permanently excluding valid cases!
        if (error instanceof ModelBudgetError || error instanceof ModelScopeError) {
          budgetPaused = true;
          log.info("judgment paused for model budget", { judgment: judgment.id, case: item.case, ...errorFields(error) });
          return undefined;
        }
        log.warn("judgment run failed", { judgment: judgment.id, case: item.case, ...errorFields(error) });
        return undefined;
      });
    // The pair runs and is read together; a pair cut short runs again, so what is kept is always a read pair.
    const parent = await run(pair[0]);
    if (budgetPaused) return false;
    const candidate = await run(pair[1]);
    if (budgetPaused) return false;
    if (!parent || !candidate || parent.limited || candidate.limited) {
      const why = !parent || !candidate ? "A run could not complete with the captured configuration." : "The step needs operations a read-only run cannot do.";
      const excluded = await this.record(judgment, (draft) => { draft.spent += 2; draft.runs[`${item.case}|parent|${repeat}`] = { failed: why }; draft.excluded[item.case] = why; });
      await this.maybeEvaluateInterimMilestone(judgment.id);
      return excluded;
    }
    const asked = step.asked ?? parent.asked ?? candidate.asked;
    const scope = "The case's step ran once in each configuration, read-only, with its captured model.";
    const evidence = { before: parent.process, after: candidate.process, preview: base.id };
    // An improvement case is read against its defect: whether each arm still has it, and which is worse as a whole.
    let read;
    try {
      read = item.defect
        ? await judge(deps, { hypothesis: item.defect.what, owner: "", status: "", intervention: "", asset_ids: [], node: item.defect.node, component: item.defect.component, ...(item.defect.quote ? { quotes: [{ ref: item.capture, text: item.defect.quote }] } : {}) }, scope, parent.answer, candidate.answer, asked, evidence)
        : await guard(deps, scope, parent.answer, candidate.answer, asked, evidence);
    } catch (error) {
      if (error instanceof ModelBudgetError || error instanceof ModelScopeError) {
        log.info("judgment judge paused for model budget", { judgment: judgment.id, case: item.case, ...errorFields(error) });
        return false;
      }
      throw error;
    }
    if (read.status === "unavailable") return false;
    const shortfalls = "shortfalls" in read ? read.shortfalls : undefined;
    const fixed = (has?: "yes" | "no") => (has === "no" ? { fixed: 1 } : has === "yes" ? { fixed: 0 } : {});
    const recorded = await this.record(judgment, (draft) => {
      draft.spent += 2;
      draft.runs[`${item.case}|parent|${repeat}`] = { ...scored(parent), ...(item.defect ? fixed(shortfalls?.baseline) : {}) };
      draft.runs[`${item.case}|candidate|${repeat}`] = { ...scored(candidate), ...(item.defect ? fixed(shortfalls?.candidate) : {}) };
      draft.readings[`${item.case}|${repeat}`] = shortfalls?.reading ?? ("reading" in read ? read.reading : undefined) ?? 0;
    });
    await this.maybeEvaluateInterimMilestone(judgment.id);
    return recorded;
  }

  /** Whether the two arms hold different organizations: a candidate of the package, or two versions (§304). */
  private organized(judgment: Judgment, proposals: readonly ProposalItem[]): boolean {
    return proposals.some((item) => item.asset.kind === "organization") || judgment.arms.parent[ORGANIZATION]?.version !== judgment.arms.candidate[ORGANIZATION]?.version;
  }

  /** Run a planned request whole in both arms (§304): the Planner plans again under each, the steps each plan changes
   * run again with every agent dressed as its arm holds it, and the agent above combines. Read as a step's pair is. */
  private async advancePlan(judgment: Judgment, item: CaseRef, repeat: number): Promise<boolean> {
    if (judgment.spent + PLAN_RUNS > (judgment.budget ?? JUDGMENT_RUNS)) {
      const excluded = await this.record(judgment, (draft) => { draft.excluded[item.case] = "Too few of the judgment's runs were left to run the whole request in both arms."; });
      await this.maybeEvaluateInterimMilestone(judgment.id);
      return excluded;
    }
    const deps = this.deps.replays();
    const proposals = judgment.arms.proposals?.length ? (await this.deps.engine.proposals("draft").catch(() => [] as ProposalItem[])).filter((proposal) => judgment.arms.proposals!.includes(proposal.id)) : [];
    if (judgment.arms.proposals?.length && proposals.length !== judgment.arms.proposals.length) return await this.settle(judgment, "A candidate of the package was decided or replaced while it was being judged.");
    const organized = this.organized(judgment, proposals);
    const base = await this.comparisonBase();
    const parentArm: Arm = { manifest: judgment.arms.parent };
    const candidateArm: Arm = { manifest: judgment.arms.candidate, proposals };
    const configured = (arm: Arm, label: string): PlanArm => ({
      dress: async (execution, node) => await this.armed(execution, node, arm, organized, base),
      step: async (assembly) => await this.armedStep(assembly, arm, organized, base),
      label: `${judgment.id}/${label}/${repeat}`,
    });
    let planBudgetPaused = false;
    const paired = await planPair(deps, item.capture, [configured(parentArm, "parent"), configured(candidateArm, "candidate")]).catch((error: unknown) => {
      if (error instanceof ModelBudgetError || error instanceof ModelScopeError) {
        planBudgetPaused = true;
        log.info("judgment plan paused for model budget", { judgment: judgment.id, case: item.case, ...errorFields(error) });
        return { reason: "__budget_paused__" };
      }
      log.warn("judgment plan run failed", { judgment: judgment.id, case: item.case, ...errorFields(error) });
      return { reason: "The whole request could not run again in both configurations." };
    });
    if (planBudgetPaused) return false;
    if ("reason" in paired) {
      const excluded = await this.record(judgment, (draft) => { draft.excluded[item.case] = paired.reason; });
      await this.maybeEvaluateInterimMilestone(judgment.id);
      return excluded;
    }
    const { before, after, runs } = paired.value;
    const scope = "The whole request ran again in each configuration, read-only: the Planner planned under each, the steps each plan changed ran again, the others kept their results, and the agent above combined.";
    const evidence = { before: before.process, after: after.process, preview: base.id };
    let read;
    try {
      read = item.defect
        ? await judge(deps, { hypothesis: item.defect.what, owner: "", status: "", intervention: "", asset_ids: [], node: item.defect.node, component: item.defect.component, ...(item.defect.quote ? { quotes: [{ ref: item.capture, text: item.defect.quote }] } : {}) }, scope, before.answer, after.answer, undefined, evidence)
        : await guard(deps, scope, before.answer, after.answer, undefined, evidence);
    } catch (error) {
      if (error instanceof ModelBudgetError || error instanceof ModelScopeError) {
        log.info("judgment plan judge paused for model budget", { judgment: judgment.id, case: item.case, ...errorFields(error) });
        return false;
      }
      throw error;
    }
    if (read.status === "unavailable") return false;
    const shortfalls = "shortfalls" in read ? read.shortfalls : undefined;
    const fixed = (has?: "yes" | "no") => (has === "no" ? { fixed: 1 } : has === "yes" ? { fixed: 0 } : {});
    const run = (result: { answer: string; process: string }) => scored({ ...result, reads: [], limited: false });
    const recorded = await this.record(judgment, (draft) => {
      draft.spent += runs;
      draft.runs[`${item.case}|parent|${repeat}`] = { ...run(before), ...(item.defect ? fixed(shortfalls?.baseline) : {}) };
      draft.runs[`${item.case}|candidate|${repeat}`] = { ...run(after), ...(item.defect ? fixed(shortfalls?.candidate) : {}) };
      draft.readings[`${item.case}|${repeat}`] = shortfalls?.reading ?? ("reading" in read ? read.reading : undefined) ?? 0;
    });
    await this.maybeEvaluateInterimMilestone(judgment.id);
    return recorded;
  }

  /** Evaluate & seal a strictly interim pre-registered OBF/Bonferroni milestone when Look 1's stratified subset
   * finishes with >= minPooled non-excluded defect completions (C4BV2-01 / W3-RQ3-P1-02). */
  private async maybeEvaluateInterimMilestone(judgmentId: string): Promise<void> {
    const doc = await this.deps.harness.snapshot(CuratorDoc, BG);
    const draft = doc?.judgments?.[judgmentId];
    if (!draft || draft.settled !== undefined || draft.kind === "aa") return;
    const tuple = stoppingTupleOf(draft);
    const nextMilestone = nextUnsealedMilestone(doc.stopping, tuple);
    if (!nextMilestone) return;
    const record = doc.stopping?.[stoppingTupleKey(tuple)];
    const totalMilestones = record?.plan?.milestones.length ?? 0;
    if (totalMilestones < 2 || nextMilestone.index >= totalMilestones - 1) return;
    const attempted = attemptedCountedCases(draft);
    if (attempted !== nextMilestone.cases) return;
    const runs = runsOf(draft);
    const spec = draft.gain ? GAIN_SPEC : SPEC;
    const counted = draft.cases.filter((item) => !item.search);
    // Look 1 evaluates strictly on its pre-registered scheduled subset (cases attempted so far, up to milestone size)
    // so family coverage is checked against Look 1's subset rather than unrun Look 2 cases (W3-RQ3-P1-02).
    const look1Subset = counted.slice(0, nextMilestone.cases);
    const improvement = judgeImprovement(
      runs,
      look1Subset.filter((item) => item.defect && !draft.excluded[item.case]).map((item) => item.case),
      spec,
    );
    // Never burn Look 1 alpha on a gain-scale schedule (>= minPooled) when exclusions or non-defect plan_protection
    // cases leave < minPooled completed non-excluded defect cases (W3-RQ3-P1-02).
    if (nextMilestone.cases >= spec.minPooled && improvement.cases < spec.minPooled) return;
    const pForStopping = adjustedStoppingPValue(improvement.pFixed, improvement.pSoft);
    const nowAt = this.now();
    // W3-RQ5-P1-04: Dry-run Look 1 first to verify whether early-stop settlement (`preliminary.verdict === "proven"`)
    // actually fires (MUD + measuredNoise + family coverage gates). Only seal Look 2+ on true early-stop settlement;
    // otherwise commit Look 1 sealed with `earlyStopAllowed: false` so Look 2 remains open for final `settle()`.
    const dryCopy: StoppingState = structuredClone(doc.stopping ?? {});
    const dryEval = evaluateStoppingPeek(dryCopy, tuple, {
      measuredCases: attempted,
      pValue: pForStopping,
      at: nowAt,
    });
    let earlyStopProven = false;
    if (dryEval.allowed && dryEval.crossed) {
      const earlier = doc.noise?.[draft.judge];
      const measuredNoise = (earlier?.readings ?? 0) >= MIN_NOISE_READINGS ? earlier : undefined;
      const families = [...new Set(look1Subset.map((item) => item.family))].map((family) =>
        judgeFamily(family, runs, look1Subset.filter((item) => item.family === family).map((item) => item.case), spec, measuredNoise),
      );
      const cost = draft.kind === "package" ? judgeCost(runs, look1Subset.map((item) => item.case), spec, measuredNoise?.cost) : undefined;
      const preliminary = verdictOf(families, spec, Boolean(measuredNoise), improvement, cost, { stopping: dryEval });
      earlyStopProven = preliminary.verdict === "proven";
    }
    const stoppingCopy: StoppingState = earlyStopProven ? dryCopy : structuredClone(doc.stopping ?? {});
    const stoppingEval = earlyStopProven
      ? dryEval
      : evaluateStoppingPeek(stoppingCopy, tuple, {
          measuredCases: attempted,
          pValue: pForStopping,
          at: nowAt,
          earlyStopAllowed: false,
        });
    const updatedRecord = stoppingCopy[stoppingEval.tupleKey];
    if (updatedRecord) {
      await this.deps.harness.commit(async (tx) => {
        const curator = await tx.doc(CuratorDoc);
        curator.stopping = { ...(curator.stopping ?? {}), [stoppingEval.tupleKey]: updatedRecord };
      }, BG);
    }
    if (earlyStopProven) {
      await this.settle(draft, undefined, stoppingEval, look1Subset);
    }
  }

  /** Freeze the common read catalog once for both arms and every step they replay. */
  private async comparisonBase(): Promise<ComparisonBase> {
    const { engine } = this.deps;
    const id = await engine.trial([], {});
    const [organization, memories, plugins] = await Promise.all([engine.organization(id), engine.assets("memory_entry", id), engine.assets("plugin", id)]);
    return { id, organization, memories: Object.fromEntries(memories.map(item => [item.id, item.version])), plugins: Object.fromEntries(plugins.map(item => [item.id, item.version])) };
  }

  /** The execution an arm runs a case's step with: the step agent's instructions at the arm's version of its Playbook
   * (or a plugin agent's own instructions), its mounted skills at the arm's versions, and the memory entries the arm
   * holds; a package's candidates stand in for the assets they change (a trial configuration, §302). */
  private async armed(execution: ExecutionSnapshot, node: string, arm: Arm, organized: boolean, base: ComparisonBase): Promise<ExecutionSnapshot> {
    const { engine } = this.deps;
    const { manifest, proposals = [] } = arm;
    // When the arms hold different organizations (§304), each runs the step under its own: the package's candidate, or
    // its version; the step's routing and reports, its hand-back line and its mounts follow it.
    // Only an execution of the node's own work reads the node's place in it: the Planner planning for its caller reads
    // the arm's organization through the trial, as its brief is made (§304).
    const own = organized && (execution.binding.node ?? node) === node;
    const organization = base.organization;
    const tree = own ? await this.treeOf(manifest, proposals, organization) : undefined;
    const instructions = await this.guided(execution.instructions, node, manifest, proposals);
    // Mounted skills at the arm's versions; a package's skill in place of the version it revises, or added when new.
    const skills = proposals.filter((item) => SKILLS.has(item.asset.kind));
    const handed = new Set(execution.binding.handed?.refs ?? []);
    const mounted = execution.binding.mounts?.map((ref) => {
      const id = ref.split("@")[0]!;
      const candidate = skills.find((item) => item.asset_id === id);
      return candidate ? `${id}@${candidate.candidate_version}` : manifest[id] && !handed.has(ref) ? `${id}@${manifest[id]!.version}` : ref;
    });
    const added = skills.filter((item) => !item.parent_version && (item.placement?.nodes ?? [ROOT]).includes(node) && !execution.binding.mounts?.some((ref) => ref.split("@")[0] === item.asset_id)).map((item) => `${item.asset_id}@${item.candidate_version}`);
    let mounts = mounted || added.length ? [...(mounted ?? []), ...added] : undefined;
    // Memory entries as the arm holds them where they differ from what is in force, and the package's candidates.
    const memories = base.memories;
    const entries = Object.entries(manifest).filter(([, item]) => item.kind === "memory_entry");
    const supplied = Object.entries(manifest).filter(([, item]) => SKILLS.has(item.kind) || item.kind === "plugin");
    const versions: Record<string, string | null> = Object.fromEntries([
      ...supplied.map(([id, item]) => [id, item.version] as const),
      ...(mounts ?? []).map(ref => ref.split("@") as [string, string]),
      ...entries.filter(([id, item]) => memories[id] !== item.version).map(([id, item]) => [id, item.version] as const),
      ...Object.keys(memories).filter((id) => !manifest[id]).map((id) => [id, null] as const),
      // Recall's readers and method entries' roles read the arm's organization too.
      ...(organized && manifest[ORGANIZATION] && manifest[ORGANIZATION]!.version !== organization.version ? [[ORGANIZATION, manifest[ORGANIZATION]!.version] as const] : []),
    ]);
    // Candidate versions come from the proposals, while the baseline can only name already adopted versions.
    for (const candidate of skills) delete versions[candidate.asset_id];
    const preview = proposals.length || Object.keys(versions).length ? await engine.trial(proposals.map((item) => item.id).sort(), versions, base.id) : base.id;
    const beforeNode = organization.tree.nodes[node];
    const afterNode = tree?.[node] ?? beforeNode;
    const declarations = (entry: typeof afterNode | undefined) => [entry?.mounts ?? [], entry?.excluded ?? [], Boolean(entry?.mount_all)];
    const changedPlugins = supplied.some(([id, item]) => item.kind === "plugin" && base.plugins[id] !== item.version && afterNode?.mounts?.includes(id));
    if (mounts && (changedPlugins || (tree && JSON.stringify(declarations(beforeNode)) !== JSON.stringify(declarations(afterNode))))) {
      const [before, after] = await Promise.all([engine.organizationNode(node, base.id), engine.organizationNode(node, preview)]);
      const { given, taken } = effectiveMountDelta(before.mounts, after.mounts);
      const removed = new Set(taken.map(card => card.id));
      mounts = mounts.filter(ref => handed.has(ref) || !removed.has(ref.split("@")[0]!));
      const held = new Set(mounts.map(ref => ref.split("@")[0]!));
      mounts.push(...given.filter(card => !held.has(card.id)).map(card => card.ref));
    }
    let armed: ExecutionSnapshot = { ...execution, instructions, binding: { ...execution.binding, ...(mounts ? { mounts } : {}), preview } };
    if (tree) {
      const names = (id: string) => organization?.nodes.find((item) => item.id === id)?.name ?? id;
      // Only a step that could hand work on reads routing and reports; a member reads what its line hands back.
      if (execution.binding.routing !== undefined || execution.binding.reports) armed = withOrganization(armed, tree, node, names);
      armed = withHandoff(armed, tree[node]?.handoff);
    }
    return armed;
  }

  /** `text` with the arm's version of `node`'s guidance (its Playbook, or a plugin agent's own instructions) in place of
   * whichever version it carries: a package's candidate, else the arm's version. Unchanged when it carries the arm's
   * already: what does not change stays as captured (§304's L2). */
  private async guided(text: string, node: string, manifest: Manifest, proposals: readonly ProposalItem[]): Promise<string> {
    const guidance = playbookId(node);
    const proposed = proposals.find((item) => item.asset_id === guidance);
    const version = manifest[guidance]?.version;
    if (!version && !proposed) return text;
    const history = await this.deps.engine.assetHistory(guidance).catch(() => undefined);
    const textOf = (at: string) => String((history?.versions.find((item) => item.version === at)?.asset.content as { instructions?: unknown } | undefined)?.instructions ?? "");
    // What the case ran with is whichever version's text it carries.
    const before = history?.versions.map((item) => String((item.asset.content as { instructions?: unknown }).instructions ?? "")).find((value) => value && text.includes(value));
    if (!proposed && textOf(version!) === before) return text;
    const content = proposed ? (proposed.asset.content as { instructions?: unknown }) : { instructions: textOf(version!) };
    const kind =
      proposed?.asset.kind ??
      manifest[guidance]?.kind ??
      history?.versions.find((item) => item.version === version)?.asset.kind ??
      history?.versions[0]?.asset.kind ??
      "playbook";
    return this.deps.place(text, { asset_id: guidance, candidate_version: proposed?.candidate_version ?? version, asset: { kind, content: { instructions: String(content.instructions ?? "") } }, parent: before ? { content: { instructions: before } } : null } as unknown as ProposalItem);
  }

  /** A replayed Work step as an arm holds it (§305): its agent's own instructions with the arm's guidance, the line's
   * hand-back as the arm's organization has it in the caller's view, and the unit's instructions rebuilt from both as
   * Work rebuilds them, so Work's replay check reads the same; mounts and the trial as any step's. What the arm does not
   * change stays as captured. */
  async armedStep(assembly: { unit: string; start: WorkStartInputs; execution: ExecutionSnapshot }, arm: Arm, organized: boolean, base?: ComparisonBase): Promise<{ start: WorkStartInputs; execution: ExecutionSnapshot }> {
    base ??= await this.comparisonBase();
    const node = assembly.start.agent?.id;
    const dressed = await this.armed(assembly.execution, node ?? assembly.execution.binding.node ?? ROOT, arm, organized, base);
    if (!node) return { start: assembly.start, execution: { ...assembly.execution, binding: dressed.binding } };
    const proposals = arm.proposals ?? [];
    const role = assembly.start.instructions === undefined ? undefined : await this.guided(assembly.start.instructions, node, arm.manifest, proposals);
    const tree = organized ? await this.treeOf(arm.manifest, proposals, base.organization) : undefined;
    const line = tree?.[node];
    const reports = line ? assembly.start.above.reports.map((report) => (report.id === node ? { ...report, handoff: line.handoff ?? null } : report)) : assembly.start.above.reports;
    const changed = role !== assembly.start.instructions || JSON.stringify(reports) !== JSON.stringify(assembly.start.above.reports);
    if (!changed) return { start: assembly.start, execution: { ...assembly.execution, binding: dressed.binding } };
    const start = { ...assembly.start, ...(role === undefined ? {} : { instructions: role }), above: { ...assembly.start.above, reports } };
    const handoff = reports.find((report) => report.id === node)?.handoff ?? undefined;
    return { start, execution: { ...assembly.execution, instructions: unitInstructions(role, `${assembly.unit} "${assembly.start.request.title}"`, handoff), binding: dressed.binding } };
  }

  /** The organization an arm holds, by node: the package's candidate, else its version, else the one in force. */
  private async treeOf(manifest: Manifest, proposals: readonly ProposalItem[], organization: Organization | undefined): Promise<ArmTree | undefined> {
    const proposed = proposals.find((item) => item.asset.kind === "organization");
    if (proposed) return (proposed.asset.content as { nodes?: ArmTree }).nodes;
    const version = manifest[ORGANIZATION]?.version;
    if (!version || version === organization?.version) return organization?.tree.nodes as unknown as ArmTree | undefined;
    const history = await this.deps.engine.assetHistory(ORGANIZATION).catch(() => undefined);
    return (history?.versions.find((item) => item.version === version)?.asset.content as { nodes?: ArmTree } | undefined)?.nodes;
  }

  private async record(judgment: Judgment, change: (draft: Judgment) => void): Promise<boolean> {
    await this.deps.harness.commit(async (tx) => {
      const draft = (await tx.doc(CuratorDoc)).judgments?.[judgment.id];
      if (draft && draft.settled === undefined) change(draft);
    }, BG);
    return true;
  }

  /** Settle a judgment: its families, its improvement cases and its cost judged; for an A/A the judge's noise and the
   * cost's kept for every judgment after it; for a package, its verdict recorded on each candidate and the improvement
   * cases it read made search material. `stopped` says why a package's judgment could not finish. */
  private async settle(
    judgment: Judgment,
    stopped?: string,
    preEvaluatedStopping?: StoppingEvaluation,
    scopedCounted?: readonly JudgmentCase[],
  ): Promise<boolean> {
    const doc = await this.deps.harness.snapshot(CuratorDoc, BG);
    const runs = runsOf(judgment);
    const spec = judgment.gain ? GAIN_SPEC : SPEC;
    const counted = scopedCounted ? [...scopedCounted] : judgment.cases.filter((item) => !item.search);
    const aa = judgment.kind === "aa";
    const earlier = doc?.noise?.[judgment.judge];
    const noise = aa ? { ...noiseOf(Object.entries(judgment.readings).filter(([key]) => counted.some((item) => key.startsWith(`${item.case}|`))).map(([, value]) => value), judgment.judge, earlier), ...withCost(costNoise(runs, counted.map((item) => item.case), spec, earlier?.cost)) } : undefined;
    const measuredNoise = (earlier?.readings ?? 0) >= MIN_NOISE_READINGS ? earlier : undefined;
    const families = [...new Set(counted.map((item) => item.family))].map((family) => judgeFamily(family, runs, counted.filter((item) => item.family === family).map((item) => item.case), spec, aa ? undefined : measuredNoise));
    const improvement = judgeImprovement(runs, counted.filter((item) => item.defect).map((item) => item.case), spec);
    // A package's cost is held to the rule; any other judgment's is reported (§302).
    const cost = judgeCost(runs, counted.map((item) => item.case), spec, measuredNoise?.cost);
    // W3-RQ-R02 / W3-RQ2-P1-05: Run sequential stopping across ALL non-AA cumulative (including non-gain 20..29)
    // and package judgments EVEN WHEN `stopped` is set (never bypass sequential stopping on budget truncation!).
    let stoppingEval: StoppingEvaluation | undefined = preEvaluatedStopping;
    let updatedStoppingRecord: StoppingRecord | undefined;
    const stoppingTuple = !aa ? stoppingTupleOf(judgment) : undefined;
    const hasPreregisteredPlan = Boolean(stoppingTuple && doc?.stopping?.[stoppingTupleKey(stoppingTuple)]?.plan);
    const attemptedCount = attemptedCountedCases(judgment);
    if (!stoppingEval && stoppingTuple && attemptedCount > 0 && (improvement.cases > 0 || hasPreregisteredPlan)) {
      const stoppingStateCopy: StoppingState = structuredClone(doc?.stopping ?? {});
      const pForStopping = adjustedStoppingPValue(improvement.pFixed, improvement.pSoft);
      stoppingEval = evaluateStoppingPeek(stoppingStateCopy, stoppingTuple, {
        measuredCases: attemptedCount,
        pValue: pForStopping,
        at: this.now(),
      });
      updatedStoppingRecord = stoppingStateCopy[stoppingEval.tupleKey];
    }
    const judged = verdictOf(
      families,
      spec,
      aa ? false : Boolean(measuredNoise),
      improvement,
      judgment.kind === "package" ? cost : undefined,
      stoppingEval ? { stopping: stoppingEval } : undefined,
    );
    // RSI-HIST-01 Bucket 1 zero-tolerance invariant veto: any consistent hard break on an invariant sample rejects
    // immediately regardless of family minCases pooling.
    const invariantIds = counted
      .filter((item) => item.bucket === "invariant" || item.tier === "invariant" || doc?.samples?.[item.case]?.tier === "invariant")
      .map((item) => item.case);
    const invariantBroken = invariantIds.length ? consistentBreaks(runs, invariantIds, spec.repeats) : [];
    let finalJudged = judged;
    if (invariantBroken.length) {
      finalJudged = {
        ...judged,
        verdict: "rejected",
        reasons: [`Invariant guardrail regression on ${invariantBroken.join(", ")}.`, ...judged.reasons],
      };
    } else if (judgment.coverageReport?.coverageDeficit && judged.verdict !== "rejected") {
      finalJudged = {
        ...judged,
        verdict: "inconclusive",
        reasons: ["Invariant coverage deficit: active invariants exceed judgment budget.", ...judged.reasons],
      };
    }
    // Play back independent frozen CuratorDoc.probes per candidate case through OS-sandboxed
    // negative-guard verifier with strict non-self-eval isolation (`excludeStudyKey = judgment.package?.study`).
    // Never concatenates candidate answers across cases; tracks uncompiled prose probes in skippedNonExecutableProbes.
    let probePlayback: ProbePlaybackSummary | undefined;
    if ((judgment.kind === "package" || judgment.kind === "cumulative") && Object.keys(doc?.probes ?? {}).length > 0) {
      const candidateRuns = Object.entries(judgment.runs)
        .filter(([key, rec]) => key.includes("|candidate|") && !("failed" in rec) && Boolean("answer" in rec && rec.answer))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, rec]) => ({
          caseId: key.split("|")[0] ?? key,
          answer: "answer" in rec ? rec.answer : "",
        }));
      const defaultTarget = (probe: ProbeTemplateRecord): ProbePlaybackInput[] | null => {
        if (probe.verifier_kind === "judge" || !candidateRuns.length) return null;
        const neg = probe.negative_case.trim();
        const forbiddenPatterns = probe.forbidden_patterns?.length
          ? probe.forbidden_patterns
          : neg.startsWith("forbidden:")
            ? [neg.slice("forbidden:".length).trim()].filter(Boolean)
            : [];
        const req = probe.expected_invariant.trim();
        const requiredInvariants = probe.required_invariants?.length
          ? probe.required_invariants
          : req.startsWith("require:")
            ? [req.slice("require:".length).trim()].filter(Boolean)
            : [];
        if (!forbiddenPatterns.length && !requiredInvariants.length) return null;
        return candidateRuns.map((run) => ({
          probeId: probe.id,
          caseId: run.caseId,
          candidateOutput: run.answer,
          forbiddenPatterns,
          requiredInvariants,
        }));
      };
      const played = await playIndependentProbes({
        probes: doc?.probes,
        excludeStudyKey: judgment.package?.study ?? null,
        evaluateTarget: (probe) => (this.deps.probeTargetFor ? this.deps.probeTargetFor(probe, judgment) : defaultTarget(probe)),
        upstreamVerdict: finalJudged.verdict,
        registry: this.deps.probeVerifierRegistry,
      });
      probePlayback = played.summary;
      if (played.decision.guardrailTriggered) {
        finalJudged = {
          ...finalJudged,
          verdict: played.decision.finalVerdict as Verdict["verdict"],
          reasons: [...played.decision.reasons, ...finalJudged.reasons],
        };
      }
    }
    // W3-RQ-R02: Truncated/stopped judgments NEVER settle "proven" for ANY kind (cumulative, gain, OR package);
    // keep "rejected" if a real break or negative-guardrail veto rejected it.
    const downgraded =
      stopped && finalJudged.verdict !== "rejected"
        ? { ...finalJudged, verdict: "inconclusive" as const, reasons: [stopped, ...finalJudged.reasons] }
        : finalJudged;
    const verdict = judgment.kind === "package" ? downgraded : { ...downgraded, cost };
    // Separate targeted (Buckets 1-3) vs unbiased random_holdout pass rates & IPW failure estimate (RSI-HIST-01).
    const completeSet = new Set(
      counted
        .filter((item) => {
          const own = runs.filter((r) => r.case === item.case);
          return own.filter((r) => r.arm === "parent").length === spec.repeats && own.filter((r) => r.arm === "candidate").length === spec.repeats;
        })
        .map((item) => item.case),
    );
    const brokenSet = new Set(consistentBreaks(runs, [...completeSet], spec.repeats));
    const targetedMeasured = counted.filter((item) => !item.defect && item.bucket !== "random_holdout" && completeSet.has(item.case));
    const randomMeasured = counted.filter((item) => !item.defect && item.bucket === "random_holdout" && completeSet.has(item.case));
    const passedCase = (caseId: string) => {
      if (brokenSet.has(caseId)) return false;
      const candRuns = runs.filter((r) => r.case === caseId && r.arm === "candidate");
      return candRuns.length > 0 && candRuns.every((r) => r.hard === 1 && r.soft >= 0);
    };
    // Decouple report display (`passedCase`, candidate arm) from live-system drift revalidation (`liveArmPassed`):
    // for `package` judgments, `parent` is the deployed live baseline while `candidate` is an unadopted proposal
    // (which may be rejected or shadow-withdrawn), so ONLY `parent` passing all repeats clears `needsRevalidation`
    // and updates `lastVerifiedEnv` (MCA-RB2-02 / AQR-RB2-02). For `aa`/`cumulative`, `candidate` IS the live manifest.
    const liveArmPassed = (caseId: string) => {
      if (judgment.kind === "package") {
        const parentRuns = runs.filter((r) => r.case === caseId && r.arm === "parent");
        return parentRuns.length === spec.repeats && parentRuns.every((r) => r.hard === 1 && r.soft >= 0);
      }
      return !brokenSet.has(caseId) && passedCase(caseId);
    };
    const targetedPassRate = targetedMeasured.length
      ? targetedMeasured.filter((item) => passedCase(item.case)).length / targetedMeasured.length
      : null;
    const randomPassRate = randomMeasured.length
      ? randomMeasured.filter((item) => passedCase(item.case)).length / randomMeasured.length
      : null;
    let ipwFailureRate: number | null = null;
    if (randomMeasured.length) {
      let weightSum = 0;
      let failWeightSum = 0;
      for (const item of randomMeasured) {
        const w = item.inclusionProb && item.inclusionProb > 0 ? 1 / item.inclusionProb : 1;
        weightSum += w;
        if (!passedCase(item.case)) failWeightSum += w;
      }
      ipwFailureRate = weightSum > 0 ? failWeightSum / weightSum : null;
    }
    const updatedCoverageReport: CoverageReport | undefined = judgment.coverageReport
      ? {
          ...judgment.coverageReport,
          targeted_vs_random_pass_rate: {
            targeted: { cases: targetedMeasured.length, passRate: targetedPassRate },
            randomHoldout: { cases: randomMeasured.length, passRate: randomPassRate, ipwFailureRate },
          },
        }
      : undefined;
    const search = judgment.kind === "package" ? judgeImprovement(runs, judgment.cases.filter((item) => item.search).map((item) => item.case), spec) : undefined;
    const agreement = search ? { search: search.fixed, accept: improvement.fixed, agree: search.fixed === null || improvement.fixed === null ? null : Math.sign(search.fixed) === Math.sign(improvement.fixed) } : undefined;
    // The package's verdict goes on each of its candidates, which then go to the user unless rejected or blocked by
    // deterministic negative-guardrail probes (including error_blocked — NEVER standing="waiting" on verifier error!).
    const probeBlocked = Boolean(
      probePlayback && (probePlayback.vetoedProbeIds.length > 0 || probePlayback.errorBlockedProbeIds.length > 0),
    );
    if (judgment.package && !doc?.judgments?.[judgment.id]?.settled) {
      const reasons = `${{ proven: "Shown better", not_proven: "Not shown better", rejected: "Made work worse", inconclusive: "Not all of it could be checked" }[verdict.verdict]} on the task set: ${verdict.reasons.join(" ")}`.slice(0, 1200);
      // C4-TDD-RSI-02: Fail closed — `inconclusive` and `not_proven` MUST record `passed: false` (never standing="waiting").
      for (const member of judgment.package.members) await this.deps.engine.reviewProposal(member, { reviewer: JUDGED, findings: [{ aspect: "task set", verdict: verdict.verdict, reasons }], passed: verdict.verdict === "proven" && !probeBlocked }).catch((error: unknown) => log.warn("package verdict not recorded", { judgment: judgment.id, proposal: member, ...errorFields(error) }));
      // Revised in shadow, it was measured to measure package revision: it leaves the queue unoffered.
      if (judgment.package.shadow) await this.deps.engine.withdrawJoint(judgment.package.joint, "Judged in shadow: package revision runs in shadow, so this package was measured and not offered.").catch((error: unknown) => log.warn("shadow package not withdrawn", { judgment: judgment.id, ...errorFields(error) }));
    }
    // CX-RA-B2-ENV: settle strictly against the persisted environment the judgment actually ran under AND verify
    // it against a complete live runtime environment. Only when BOTH `judgment.environment` AND `currentEnv` exist,
    // pass `isEnvironmentComplete(...)`, and match with 0 drift differences may we stamp `lastVerifiedEnv` and clear
    // `needsRevalidation`. If either is omitted, undefined, incomplete, or drifted, keep `needsRevalidation` and
    // prior `lastVerifiedEnv` intact (fail-closed, never backfilling or guessing equivalence).
    const envForSettle = judgment.environment;
    const currentEnv = this.deps.environment ? await this.deps.environment() : undefined;
    const canVerifyCurrentEnv =
      envForSettle !== undefined &&
      currentEnv !== undefined &&
      isEnvironmentComplete(envForSettle) &&
      isEnvironmentComplete(currentEnv) &&
      diffEnvironment(envForSettle, currentEnv).length === 0;
    await this.deps.harness.commit(async (tx) => {
      const curator = await tx.doc(CuratorDoc);
      const draft = curator.judgments?.[judgment.id];
      if (!draft || draft.settled !== undefined) return;
      const at = this.now();
      Object.assign(draft, {
        settled: at,
        verdict,
        ...(noise ? { noise } : {}),
        ...(agreement ? { agreement } : {}),
        ...(updatedCoverageReport ? { coverageReport: updatedCoverageReport } : {}),
        ...(probePlayback ? { probePlayback } : {}),
      });
      if (noise && noise.readings > 0) curator.noise = { ...(curator.noise ?? {}), [judgment.judge]: noise };
      if (stoppingEval && updatedStoppingRecord) {
        curator.stopping = { ...(curator.stopping ?? {}), [stoppingEval.tupleKey]: updatedStoppingRecord };
      }
      // Automatically promote verified consistent hard regressions or deterministic probe vetoes to `tier="invariant"`.
      const vetoedCases = probePlayback?.vetoedCaseIds ?? [];
      if (judgment.kind !== "aa" && (brokenSet.size > 0 || vetoedCases.length > 0)) {
        const promoted = promoteVerifiedRegressionsToInvariant(curator.samples, {
          consistentBrokenIds: [...brokenSet],
          verifierVetoedCaseIds: vetoedCases,
          verifiedBy: judgment.id,
          at,
        });
        if (promoted.length) draft.promotedInvariants = promoted;
      }
      // RSI-HIST-01: persist lastCheckedAt, checkCount, and environment verification for every completely measured case.
      // Only clear needsRevalidation when both persisted & live environments are complete, match, and live arm passed.
      for (const item of counted) {
        if (!completeSet.has(item.case)) continue;
        const sampleRecord = curator.samples?.[item.case];
        if (!sampleRecord) continue;
        sampleRecord.lastCheckedAt = at;
        sampleRecord.checkCount = (sampleRecord.checkCount ?? 0) + 1;
        if (canVerifyCurrentEnv && liveArmPassed(item.case)) {
          sampleRecord.lastVerifiedEnv = envForSettle;
          delete sampleRecord.needsRevalidation;
        }
      }
      // An ordinary package spends its acceptance cases (§301). A shadow verdict is recorded without spending them.
      if (judgment.package) {
        if (!judgment.package.shadow) {
          for (const item of counted) if (item.defect && curator.samples?.[item.case] && !curator.samples[item.case]!.seen) curator.samples[item.case]!.seen = { by: judgment.id, at };
        }
        const leg = curator.legs?.[judgment.package.study];
        if (leg?.package) leg.package.verdict = { verdict: verdict.verdict, reasons: verdict.reasons.join(" ").slice(0, 600), at, judgment: judgment.id };
      }
    }, BG);
    log.info("judgment settled", { judgment: judgment.id, kind: judgment.kind, verdict: verdict.verdict, spent: judgment.spent });
    return true;
  }
}

/** The cost part of a noise record, kept only when an A/A measured it. */
const withCost = (cost: Noise["cost"]) => (cost ? { cost } : {});

/** A judgment's runs as the statistics read them: a repeat counts once both arms ran and the pair was read. */
function runsOf(judgment: Judgment): Run[] {
  return judgment.cases.flatMap((item) => Array.from({ length: SPEC.repeats }, (_, index) => index + 1).flatMap((repeat) => {
    const reading = judgment.readings[`${item.case}|${repeat}`];
    return (["parent", "candidate"] as const).flatMap((arm) => {
      const found = judgment.runs[`${item.case}|${arm}|${repeat}`];
      if (reading === undefined || !found || "failed" in found) return [];
      return [{ case: item.case, family: item.family, arm, repeat, hard: found.hard, soft: arm === "candidate" ? reading : -reading, forbidden: found.forbidden, ...(found.fixed !== undefined ? { fixed: found.fixed } : {}), ...(found.cost ? { cost: found.cost } : {}) }];
    });
  }));
}

/** Bonferroni-adjusted p-value across dual improvement endpoints (fixed & soft) to prevent Type I error inflation (C4BV2-01). */
export function adjustedStoppingPValue(pFixed: number | null, pSoft: number | null): number {
  if (pFixed !== null && pSoft !== null) return Math.min(1, 2 * Math.min(pFixed, pSoft));
  if (pFixed !== null) return pFixed;
  if (pSoft !== null) return pSoft;
  return 1;
}

/** Count non-search cases that have either completed all planned repeats in both arms or been explicitly excluded. */
function attemptedCountedCases(judgment: Judgment): number {
  const runs = runsOf(judgment);
  const spec = judgment.gain ? GAIN_SPEC : SPEC;
  return judgment.cases
    .filter((item) => !item.search)
    .filter((item) => {
      if (judgment.excluded[item.case]) return true;
      const own = runs.filter((r) => r.case === item.case);
      return (
        own.filter((r) => r.arm === "parent").length === spec.repeats &&
        own.filter((r) => r.arm === "candidate").length === spec.repeats
      );
    }).length;
}

/**
 * Build a proportionally stratified Look 1 prefix across all families with >= `minDefects` defect cases
 * and size strictly <= floor(0.85 * N) (W3-RQ3-P1-02). Returns undefined when no feasible interim Look 1 exists.
 */
type JudgmentCase = Judgment["cases"][number];

export function stratifyLook1Prefix(
  counted: readonly JudgmentCase[],
  minDefects: number,
): { ordered: JudgmentCase[]; look1Count: number } | undefined {
  const n = counted.length;
  if (n < 4) return undefined;
  const maxLook1 = Math.floor(n * 0.85);
  const allDefects = counted.filter((c) => c.defect);
  if (allDefects.length < minDefects) return undefined;
  const targetSize = Math.max(Math.floor(n / 2), minDefects);
  if (targetSize >= n || targetSize > maxLook1) return undefined;

  const families = [...new Set(counted.map((c) => c.family))];
  if (families.length > maxLook1) return undefined;
  const defectsByFam = new Map<string, JudgmentCase[]>();
  const nonDefectsByFam = new Map<string, JudgmentCase[]>();
  for (const fam of families) {
    defectsByFam.set(fam, []);
    nonDefectsByFam.set(fam, []);
  }
  for (const item of counted) {
    (item.defect ? defectsByFam : nonDefectsByFam).get(item.family)!.push(item);
  }

  const picked = new Set<string>();
  const look1: JudgmentCase[] = [];
  const take = (item: JudgmentCase) => {
    if (picked.has(item.case)) return false;
    picked.add(item.case);
    look1.push(item);
    return true;
  };

  // 1. Guarantee every family is represented in Look 1 (preferring a defect when available).
  for (const fam of families) {
    const dList = defectsByFam.get(fam)!;
    const ndList = nonDefectsByFam.get(fam)!;
    if (dList.length > 0) take(dList.shift()!);
    else if (ndList.length > 0) take(ndList.shift()!);
  }

  // 2. Proportionally allocate defect cases across families until Look 1 holds >= minDefects defects.
  const desiredDefects = Math.min(
    allDefects.length,
    Math.max(minDefects, Math.round((allDefects.length / n) * targetSize)),
  );
  const pickProportional = (buckets: Map<string, JudgmentCase[]>, limit: number) => {
    while (look1.length < maxLook1 && limit > 0) {
      const eligible = families.filter((f) => (buckets.get(f)?.length ?? 0) > 0);
      if (!eligible.length) break;
      // Pick from the family with the largest remaining backlog share so stratification stays proportional.
      eligible.sort((a, b) => {
        const remA = buckets.get(a)!.length;
        const remB = buckets.get(b)!.length;
        return remB - remA || a.localeCompare(b);
      });
      take(buckets.get(eligible[0]!)!.shift()!);
      limit -= 1;
    }
  };
  const currentDefects = () => look1.filter((c) => c.defect).length;
  if (currentDefects() < desiredDefects) {
    pickProportional(defectsByFam, desiredDefects - currentDefects());
  }
  // 3. Fill remaining Look 1 slots up to targetSize proportionally from non-defect cases (then defects if needed).
  if (look1.length < targetSize) {
    pickProportional(nonDefectsByFam, targetSize - look1.length);
  }
  if (look1.length < targetSize) {
    pickProportional(defectsByFam, targetSize - look1.length);
  }

  const look1Defects = currentDefects();
  const allFamsCovered = families.every((fam) => look1.some((item) => item.family === fam));
  if (look1Defects < minDefects || !allFamsCovered || look1.length >= n || look1.length > maxLook1) {
    return undefined;
  }
  const rest = counted.filter((c) => !picked.has(c.case));
  return { ordered: [...look1, ...rest], look1Count: look1.length };
}

/**
 * Stable case-pool identity derived strictly from pool scope/criteria (NEVER mutable sample-ID lists or gain flag,
 * C4BV3-05 / W3-RQ3-P1-03). Ensures natural open_defect pool growth (20..29 -> 30+) keeps the same 5-tuple ledger.
 */
export function stablePoolIdentity(scope: {
  kind: "package" | "cumulative";
  gain?: boolean;
  node: string;
  consolidation: boolean;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: scope.kind,
        node: scope.node,
        consolidation: Boolean(scope.consolidation),
      }),
      "utf8",
    )
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(",")}}`;
}

export function stoppingTupleOf(judgment: Judgment): StoppingTuple {
  const [judgeModel, promptVersion = "v1"] = judgment.judge.split("@");
  const hashOf = (value: unknown) => createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
  return {
    judgeModel: judgeModel || judgment.judge,
    promptVersion,
    baselineManifestHash: hashOf(judgment.arms.parent),
    candidateManifestHash: hashOf({ manifest: judgment.arms.candidate, proposals: judgment.arms.proposals ?? [] }),
    casePoolHash: judgment.poolIdentity ?? hashOf(judgment.cases.map((c) => c.case).sort()),
  };
}

/** The judge's noise from an A/A's readings of identical work using the single-source conservative 95% Wilson upper
 * bound `wilson(differ, total)[1]` (C4-TDD-RSI-03), shared uniformly with `ProposalChecks.agreement()`. */
export function noiseOf(readings: readonly number[], judge: string, earlier?: Pick<Noise, "readings" | "differ" | "seen">): Noise {
  // An A/A adds to what earlier A/As of the same judge read.
  const total = readings.length + (earlier?.readings ?? 0);
  const differ = readings.filter((reading) => reading !== 0).length + (earlier?.differ ?? 0);
  const seen = { worse: readings.filter((reading) => reading < 0).length + (earlier?.seen?.worse ?? 0), better: readings.filter((reading) => reading > 0).length + (earlier?.seen?.better ?? 0) };
  const rate = conservativeJudgeNoiseUpperBound(differ, total);
  return { worse: rate / 2, same: 1 - rate, better: rate / 2, readings: total, differ, judge, seen };
}
