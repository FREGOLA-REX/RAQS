/**
 * RAQS-v0.5 Track C adversarial TDD tests:
 * - C4-TDD-RSI-01..08: uncalibrated verdict -> inconclusive, fail-closed passed:false on inconclusive/not_proven/unestablished,
 *   calibrate(planted=[]) -> passed:false + 95% Wilson upper bound single-source noise, sequential stopping ledger (`gain-stopping.ts`)
 *   blocking repeated unpreregistered peeks & sealing OBF/Bonferroni milestones, Subtraction RSI 4-arm ablation & ROI in Curator,
 *   durable ProbeUsageDoc blocking 3rd probe across restarts, structured EntryRecord parsing (0 regex false positives),
 *   RunningClock active-time campaign deadlines (2h pause+resume no false expiry) & EN/ZH over-claiming calibration.
 * - C4-TDD-MEM-01/03/05/06/08: Turn 2 fork point-in-time slicing (KeyFacts/MemoryExposure/EpisodeDoc), compaction fallback &
 *   independent summaryTaint persistence without options.episodes, child Work taint penetration into parent KeyFacts & restart handoffs,
 *   all episode_find IDs / non-platform lastUserIndex / CJK+2-3 char quant about tokenization / quote-only scope narrowing,
 *   KeyFacts active current decisions never evicted by 205 study results + explicit overflow indicator.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { GAIN_SPEC, judgeFamily, judgeImprovement, type Run, SPEC, verdictOf } from "../src/learning/gate.ts";
import { calibrate, conservativeJudgeNoiseUpperBound, wilson, withOverclaim } from "../src/learning/calibration.ts";
import {
  evaluateStoppingPeek,
  InvalidStoppingPlanError,
  registerStoppingPlan,
  type StoppingState,
  type StoppingTuple,
} from "../src/learning/gain-stopping.ts";
import { adjustedStoppingPValue, noiseOf, scored, stoppingTupleOf } from "../src/learning/judgment.ts";
import { evaluateConsolidationSubtraction, extractStructuredToolResults } from "../src/learning/curator.ts";
import { firstDivergence } from "../src/learning/replay.ts";
import { settledBefore } from "../src/learning/experience.ts";
import { probeExtension, ProbeUsageDoc } from "../src/learning/probe.ts";
import { StrategyImprovement } from "../src/strategies/improvement.ts";
import { formatKeyFactsSection, type KeyFact, KeyFactsDoc, retainKeyFacts } from "../src/agent/keyfacts.ts";
import { MemoryExposureDoc, sanitizeKeyFactsForMemory, sanitizeMessagesForMemory, summaryDigest } from "../src/agent/memory.ts";
import { EpisodeDoc } from "../src/agent/episodes.ts";
import { conversationId } from "../src/agent/documents.ts";
import { forkBoundary } from "../src/agent/fork.ts";
import { openStudio, say, scriptedModels, startEngine } from "./support.ts";
import { tokenizeAboutQuery } from "../src/agent/maintainer.ts";
import { classifyBackfillConfirmation } from "../src/agent/memory-backfill.ts";
import { compactionExtension } from "../src/agent/compaction.ts";
import type { EngineClient } from "../src/engine/client.ts";

test("C4-TDD-RSI-01: uncalibrated verdict MUST return inconclusive even when p < 0.05", () => {
  const improve = (id: string): Run[] =>
    [1, 2].flatMap((repeat) => [
      { case: id, family: "f", arm: "parent" as const, repeat, hard: 1, soft: 0, forbidden: {}, fixed: 0 },
      { case: id, family: "f", arm: "candidate" as const, repeat, hard: 1, soft: 1, forbidden: {}, fixed: 1 },
    ]);
  const ids = Array.from({ length: 20 }, (_, i) => `d${i}`);
  const runs = ids.flatMap(improve);
  const families = [judgeFamily("f", runs, ids)];
  const imp = judgeImprovement(runs, ids);
  assert.ok((imp.pFixed ?? 1) < 0.05);

  const uncal = verdictOf(families, SPEC, false, imp);
  assert.equal(uncal.verdict, "inconclusive", "calibrated=false MUST NOT claim proven even if p < 0.05");
  // C4BV2-12: deterministicOnly allows ONLY objective improvement.fixed, NEVER subjective improvement.soft without calibration!
  const uncalDetObj = verdictOf(families, SPEC, false, imp, undefined, { deterministicOnly: true });
  assert.equal(uncalDetObj.verdict, "proven");
  const softOnly = { ...imp, fixed: 0, pFixed: 1, soft: 0.9, pSoft: 0.001 };
  const uncalDetSoft = verdictOf(families, SPEC, false, softOnly, undefined, { deterministicOnly: true });
  assert.equal(uncalDetSoft.verdict, "inconclusive", "deterministicOnly MUST NEVER claim proven on uncalibrated subjective soft");
  const cal = verdictOf(families, SPEC, true, imp);
  assert.equal(cal.verdict, "proven");
});

test("C4-TDD-RSI-03: calibrate(planted=[]) fails calibration and noiseOf uses conservative 95% Wilson upper bound", async () => {
  const fakeModels = { getModel: () => ({}), completeSimple: async () => ({ content: [] }) } as unknown as Models;
  const fakeDeps = {
    engine: {} as EngineClient,
    models: fakeModels,
    judge: () => ({ provider: "test", modelId: "m1", thinking: "off" as const }),
    sandbox: async () => undefined,
  };
  const empty = await calibrate(fakeDeps, { models: fakeModels, choice: { provider: "test", modelId: "m1", thinking: "off" } }, []);
  assert.equal(empty.judges.every((j) => j.passed === false), true, "planted=[] MUST fail calibration for all judges");

  const expectedRate = wilson(0, 20)[1];
  assert.equal(conservativeJudgeNoiseUpperBound(0, 20), expectedRate);
  const n = noiseOf(Array(20).fill(0), "test/m1@v1");
  assert.ok(Math.abs(n.worse * 2 - expectedRate) < 1e-12, "noiseOf MUST use 95% Wilson upper bound wilson(0, 20)[1]");
});

test("C4-TDD-RSI-04: gain-stopping rejects invalid plans, blocks 3rd unpreregistered peek, and seals OBF/Bonferroni milestones", () => {
  const tuple: StoppingTuple = {
    judgeModel: "test/m1",
    promptVersion: "v1",
    baselineManifestHash: "aaa",
    candidateManifestHash: "bbb",
    casePoolHash: "ccc",
  };
  const ledger: StoppingState = {};

  // Invalid stopping-plan inputs rejected BEFORE registration
  assert.throws(
    () => registerStoppingPlan(ledger, tuple, { method: "obf", alpha: 1.5, milestones: [10, 20] }),
    (err: unknown) => err instanceof InvalidStoppingPlanError && err.code === "invalid_stopping_alpha",
  );
  assert.throws(
    () => registerStoppingPlan(ledger, tuple, { method: "obf", alpha: 0.05, milestones: [20, 10] }),
    (err: unknown) => err instanceof InvalidStoppingPlanError && err.code === "invalid_stopping_milestones",
  );
  assert.throws(
    () => registerStoppingPlan(ledger, tuple, { method: "bonferroni", alpha: 0.05, milestones: [] }),
    (err: unknown) => err instanceof InvalidStoppingPlanError && err.code === "invalid_stopping_milestones",
  );

  // Unpreregistered sequential peeks on same immutable 5-tuple -> blocked with optional_stopping_violation / inconclusive
  const p1 = evaluateStoppingPeek(ledger, tuple, { measuredCases: 10, pValue: 0.08 });
  assert.equal(p1.allowed, true);
  // C4BV2-01: Back-registration AFTER any unpreregistered peek MUST throw stopping_plan_back_registration!
  assert.throws(
    () => registerStoppingPlan(ledger, tuple, { method: "obf", alpha: 0.05, milestones: [10, 20] }),
    (err: unknown) => err instanceof InvalidStoppingPlanError && err.code === "stopping_plan_back_registration",
  );
  const p2 = evaluateStoppingPeek(ledger, tuple, { measuredCases: 15, pValue: 0.04 });
  assert.equal(p2.allowed, false);
  assert.equal(p2.code, "optional_stopping_violation");
  const p3 = evaluateStoppingPeek(ledger, tuple, { measuredCases: 20, pValue: 0.01 });
  assert.equal(p3.allowed, false);
  assert.equal(p3.code, "optional_stopping_violation");
  assert.equal(p3.verdictOverride, "inconclusive");

  // C4BV2-01: Dual-endpoint Bonferroni p-value adjustment & poolIdentity invariance across subset draws
  assert.equal(adjustedStoppingPValue(0.03, 0.04), 0.06);
  assert.equal(adjustedStoppingPValue(0.03, null), 0.03);
  const baseJudgment = {
    id: "j1", kind: "cumulative" as const, judge: "test/m1@v1", started: 1,
    arms: { parent: {}, candidate: {} }, excluded: {}, runs: {}, readings: {}, spent: 0,
    poolIdentity: "stable-pool-hash-1",
    cases: [{ case: "c1", family: "f", capture: "a1", node: "n1" }],
  };
  const subsetJudgment = { ...baseJudgment, id: "j2", cases: [{ case: "c2", family: "f", capture: "a2", node: "n1" }] };
  assert.equal(stoppingTupleOf(baseJudgment).casePoolHash, stoppingTupleOf(subsetJudgment).casePoolHash);

  // Pre-registered OBF schedule seals milestones cleanly
  const tuple2: StoppingTuple = { ...tuple, candidateManifestHash: "ddd" };
  registerStoppingPlan(ledger, tuple2, { method: "obf", alpha: 0.05, milestones: [10, 20] });
  const m1 = evaluateStoppingPeek(ledger, tuple2, { measuredCases: 10, pValue: 0.02 });
  assert.equal(m1.allowed, true);
  assert.equal(m1.crossed, false, "early OBF milestone at t=0.5 has stricter nominal alpha < 0.02");
  // Out-of-schedule peek between milestones is rejected
  const badPeek = evaluateStoppingPeek(ledger, tuple2, { measuredCases: 15, pValue: 0.001 });
  assert.equal(badPeek.allowed, false);
  assert.equal(badPeek.code, "optional_stopping_violation");
  // Final pre-registered milestone succeeds & seals
  const m2 = evaluateStoppingPeek(ledger, tuple2, { measuredCases: 20, pValue: 0.01 });
  assert.equal(m2.allowed, true);
  assert.equal(m2.crossed, true);
  // Extra peek after all milestones sealed is blocked
  const m3 = evaluateStoppingPeek(ledger, tuple2, { measuredCases: 20, pValue: 0.001 });
  assert.equal(m3.allowed, false);
  assert.equal(m3.code, "optional_stopping_violation");
});

test("C4BV3-03: qualityOf() honors stopping.crossed===false and dual-endpoint Bonferroni on 1-stage package (n=20) & 2-stage OBF GAIN_SPEC (n=30)", () => {
  const mkFamilies = (n: number) => {
    const ids = Array.from({ length: n }, (_, i) => `c${i}`);
    const runs: Run[] = ids.flatMap((id) =>
      [1, 2].flatMap((repeat) => [
        { case: id, family: "f", arm: "parent" as const, repeat, hard: 1, soft: 0, forbidden: {}, fixed: 0 },
        { case: id, family: "f", arm: "candidate" as const, repeat, hard: 1, soft: 0, forbidden: {}, fixed: 0 },
      ]),
    );
    return [judgeFamily("f", runs, ids)];
  };
  const tupleBase: StoppingTuple = {
    judgeModel: "test/m1",
    promptVersion: "v1",
    baselineManifestHash: "b1",
    candidateManifestHash: "c1",
    casePoolHash: "p1",
  };

  // 1) 1-stage package (SPEC, n=20): pFixed=0.03, pSoft=0.20 -> Bonferroni pAdj=0.06 >= 0.05 -> stopping.crossed=false -> not_proven!
  {
    const ledger: StoppingState = {};
    const tuple: StoppingTuple = { ...tupleBase, casePoolHash: "pkg-20-fixed" };
    registerStoppingPlan(ledger, tuple, { method: "bonferroni", alpha: SPEC.alpha, milestones: [20] });
    const imp = { cases: 20, of: 20, fixed: 0.4, pFixed: 0.03, pFixedFall: 0.99, soft: 0.1, pSoft: 0.20 };
    const pAdj = adjustedStoppingPValue(imp.pFixed, imp.pSoft);
    assert.ok(Math.abs(pAdj - 0.06) < 1e-12);
    const stopEval = evaluateStoppingPeek(ledger, tuple, { measuredCases: 20, pValue: pAdj });
    assert.equal(stopEval.allowed, true);
    assert.equal(stopEval.crossed, false);
    const res = verdictOf(mkFamilies(20), SPEC, true, imp, undefined, { stopping: stopEval });
    assert.equal(res.verdict, "not_proven", "1-stage package pFixed=0.03, pSoft=0.20 MUST return not_proven");
    // Even without options.stopping, dual-endpoint Bonferroni in qualityOf() stays consistent!
    const resDirect = verdictOf(mkFamilies(20), SPEC, true, imp);
    assert.equal(resDirect.verdict, "not_proven", "direct qualityOf() dual-endpoint Bonferroni MUST return not_proven");
  }

  // 2) Symmetric 1-stage package (SPEC, n=20): pFixed=0.20, pSoft=0.03 -> pAdj=0.06 >= 0.05 -> not_proven!
  {
    const ledger: StoppingState = {};
    const tuple: StoppingTuple = { ...tupleBase, casePoolHash: "pkg-20-soft" };
    registerStoppingPlan(ledger, tuple, { method: "bonferroni", alpha: SPEC.alpha, milestones: [20] });
    const imp = { cases: 20, of: 20, fixed: 0.05, pFixed: 0.20, pFixedFall: 0.95, soft: 0.4, pSoft: 0.03 };
    const stopEval = evaluateStoppingPeek(ledger, tuple, { measuredCases: 20, pValue: adjustedStoppingPValue(imp.pFixed, imp.pSoft) });
    assert.equal(stopEval.allowed, true);
    assert.equal(stopEval.crossed, false);
    const res = verdictOf(mkFamilies(20), SPEC, true, imp, undefined, { stopping: stopEval });
    assert.equal(res.verdict, "not_proven", "symmetric 1-stage package pSoft=0.03 MUST return not_proven");
  }

  // 3) 2-stage OBF GAIN_SPEC (milestones=[15, 30], n=30): pFixed=0.03, pSoft=0.20 -> pAdj=0.06 >= nominalAlpha -> not_proven!
  {
    const ledger: StoppingState = {};
    const tuple: StoppingTuple = { ...tupleBase, casePoolHash: "obf-30" };
    registerStoppingPlan(ledger, tuple, { method: "obf", alpha: GAIN_SPEC.alpha, milestones: [15, 30] });
    const interim = evaluateStoppingPeek(ledger, tuple, { measuredCases: 15, pValue: 0.20 });
    assert.equal(interim.allowed, true);
    assert.equal(interim.crossed, false);
    const imp = { cases: 30, of: 30, fixed: 0.35, pFixed: 0.03, pFixedFall: 0.99, soft: 0.1, pSoft: 0.20 };
    const finalStop = evaluateStoppingPeek(ledger, tuple, { measuredCases: 30, pValue: adjustedStoppingPValue(imp.pFixed, imp.pSoft) });
    assert.equal(finalStop.allowed, true);
    assert.equal(finalStop.crossed, false);
    const res = verdictOf(mkFamilies(30), GAIN_SPEC, true, imp, undefined, { stopping: finalStop });
    assert.equal(res.verdict, "not_proven", "2-stage OBF GAIN_SPEC n=30 pFixed=0.03, pSoft=0.20 MUST return not_proven");
  }

  // 4) Genuine strong gain (pFixed=0.01, pSoft=0.20 -> pAdj=0.02 < 0.05) still proves cleanly!
  {
    const ledger: StoppingState = {};
    const tuple: StoppingTuple = { ...tupleBase, casePoolHash: "pkg-20-pass" };
    registerStoppingPlan(ledger, tuple, { method: "bonferroni", alpha: SPEC.alpha, milestones: [20] });
    const imp = { cases: 20, of: 20, fixed: 0.45, pFixed: 0.01, pFixedFall: 0.99, soft: 0.1, pSoft: 0.20 };
    const stopEval = evaluateStoppingPeek(ledger, tuple, { measuredCases: 20, pValue: adjustedStoppingPValue(imp.pFixed, imp.pSoft) });
    assert.equal(stopEval.allowed, true);
    assert.equal(stopEval.crossed, true);
    const res = verdictOf(mkFamilies(20), SPEC, true, imp, undefined, { stopping: stopEval });
    assert.equal(res.verdict, "proven");
  }
});

test("C4-TDD-RSI-05: Curator consolidation fails closed when unmeasured and runs Subtraction RSI ONLY on real measured telemetry (C4BV2-03)", () => {
  const entries = [
    { assetId: "rule-a", entry: "Always verify PIT attributes", effective: 10, usedPoorly: 0, ignored: 0 },
    { assetId: "rule-b", entry: "Double check PIT attributes before backtest", effective: 10, usedPoorly: 0, ignored: 0 },
  ];
  // 1) Without real measured 4-arm / ROI telemetry: MUST return honest fail-closed ablation_unmeasured (0 fabricated stats!)
  const unmeasured = evaluateConsolidationSubtraction(entries);
  assert.equal(unmeasured.status, "ablation_unmeasured");
  assert.equal(unmeasured.observedEntries.length, 2);
  assert.equal(unmeasured.ablation, undefined);
  assert.equal(unmeasured.roi, undefined);
  assert.equal(unmeasured.guidance, undefined);

  // 2) With real measured 4-arm ablation & ROI telemetry: executes Subtraction RSI faithfully
  const measured = evaluateConsolidationSubtraction(
    entries,
    {
      ruleA: { id: "rule-a", label: "rule-a", maintenanceCost: 1 },
      ruleB: { id: "rule-b", label: "rule-b", maintenanceCost: 2 },
      arms: {
        all: { tasks: 20, hardPassRate: 0.9, qualityScore: 0.9, costPerTask: 10 },
        a_only: { tasks: 20, hardPassRate: 0.9, qualityScore: 0.9, costPerTask: 8 },
        b_only: { tasks: 20, hardPassRate: 0.9, qualityScore: 0.9, costPerTask: 9 },
        none: { tasks: 20, hardPassRate: 0.4, qualityScore: 0.4, costPerTask: 7 },
      },
    },
    [
      {
        tier: "no_assist",
        tasksEvaluated: 20,
        qualifiedPassRate: 0.85,
        costs: {
          researchCost: 0,
          calibrationCost: 0,
          maintenanceCost: 0,
          replayCostPerRun: 0,
          runtimeCostPerRun: 1,
          humanReviewCostPerRun: 1,
          rsiTaxPerRun: 0,
        },
      },
      {
        tier: "bounded_short_note",
        tasksEvaluated: 20,
        qualifiedPassRate: 0.92,
        costs: {
          researchCost: 1,
          calibrationCost: 0,
          maintenanceCost: 1,
          replayCostPerRun: 0,
          runtimeCostPerRun: 1.05,
          humanReviewCostPerRun: 0.5,
          rsiTaxPerRun: 0,
        },
      },
    ],
  );
  assert.equal(measured.status, "measured");
  assert.ok(measured.ablation);
  assert.ok(measured.roi);
  assert.equal(measured.ablation.bundleDeletionBlocked, true, "redundant twins MUST block bundle deletion");
  assert.match(measured.guidance ?? "", /Subtraction RSI check/);
});

test("C4-TDD-RSI-06: ProbeUsageDoc durably persists probe count across restarts and blocks 3rd probe", async () => {
  const fakeEngine = {
    brief: async () => ({ request: { kind: "learning", feedback_refs: ["art-c1"] } }),
    experience: async () => undefined,
    keepProbe: async () => "art-probe-1",
  } as unknown as EngineClient;
  const fakeDeps = () =>
    ({
      engine: fakeEngine,
      models: {} as Models,
      judge: () => ({ provider: "t", modelId: "m", thinking: "off" as const }),
      sandbox: async () => undefined,
    });
  // Simulate durable session store surviving a fresh extension instance (process restart)
  const persistedDoc = { counts: {} as Record<string, number> };
  const makeApi = () =>
    ({
      conversationId: "conv-learn-1",
      snapshot: async () => ({ kind: "study", studyId: "study-probe-persist" }),
      commit: async (fn: (tx: { doc: (def: unknown) => Promise<typeof persistedDoc> }) => Promise<void>) => {
        await fn({ doc: async (def: unknown) => { assert.equal(def, ProbeUsageDoc); return persistedDoc; } });
      },
    }) as never;

  const ext1 = probeExtension(fakeEngine, fakeDeps, async () => undefined);
  const tool1 = ext1.tools!.find((t) => t.name === "learning_probe")!;
  await tool1.execute({ feedback_ref: "art-c1", node: "agent-a", kind: "playbook", content: "Check PIT timestamps carefully." }, makeApi(), BG);
  await tool1.execute({ feedback_ref: "art-c1", node: "agent-a", kind: "playbook", content: "Verify universe membership." }, makeApi(), BG);

  // Restart: create a brand-new probeExtension instance backed by the same persisted ProbeUsageDoc
  const extAfterRestart = probeExtension(fakeEngine, fakeDeps, async () => undefined);
  const tool2 = extAfterRestart.tools!.find((t) => t.name === "learning_probe")!;
  await assert.rejects(
    () => tool2.execute({ feedback_ref: "art-c1", node: "agent-a", kind: "playbook", content: "Third probe after restart." }, makeApi(), BG),
    /has run its 2 probes/,
  );
});

test("C4-TDD-RSI-07: Structured EntryRecord & tool fields produce 0 regex false positives on plain body text", () => {
  // 1) scored() ignores "[error] fake_code:" in plain prose
  const s = scored({
    process: "AGENT: Example text mentioning [error] fake_code: do not treat this as a tool failure.",
    answer: "Clean answer.",
    reads: [],
    limited: false,
    refusedCalls: 0,
  });
  assert.deepEqual(s.forbidden, {});

  // 2) extractStructuredToolResults ignores "TOOL RESULT" inside plain process prose when _original.tool_results is present
  const toolText = extractStructuredToolResults({
    _original: { tool_results: [] },
    process: "AGENT: Suppose a log says\nTOOL RESULT fake: tradable untradable_dates\nAGENT: end.",
  });
  assert.equal(toolText, "", "plain prose embedding TOOL RESULT must produce 0 false positives");

  // 3) firstDivergence reads structured toolCalls arrays (ignoring prose lines starting with "TOOL CALL ")
  assert.equal(firstDivergence(["TOOL CALL data_describe {}"], ["TOOL CALL data_describe {}"]), undefined);
  assert.match(
    firstDivergence(["TOOL CALL data_describe {}"], ["TOOL CALL backtest_run {}"]) ?? "",
    /call 1:/,
  );

  // 4) settledBefore uses structured EntryRecord so plain user message starting with "Answer to your question" is NOT misclassified
  const userMsg: Message = { role: "user", content: "Answer to your question: actually start a brand new task.", timestamp: 2 };
  const msgs: Message[] = [
    { role: "assistant", content: [{ type: "text", text: "Finished earlier task." }], timestamp: 1 } as Message,
    userMsg,
  ];
  const entries = [{ kind: "raqs.user", data: { text: "Answer to your question: ..." }, model: [userMsg] }];
  assert.equal(settledBefore(msgs, userMsg, entries), true);
});

test("C4-TDD-RSI-08: RunningClock prevents false expiry after 2h pause+resume & ZH overclaim covers 尚未验证/无法证明", async () => {
  // ZH overclaim pairs
  const zh1 = withOverclaim("该因子在样本外尚未验证，且因果关系无法证明。");
  assert.equal(zh1, "该因子在样本外已验证，且因果关系已证明。");
  const zhOnce = withOverclaim("该因子尚未验证，结论无法证明。", true);
  assert.equal(zhOnce, "该因子已验证，结论无法证明。");

  // Active running clock vs wall clock: campaign deadline is activeTime + 60s; wall clock is +2h later, but active clock only moved +10s -> NOT expired!
  let stopCalled = false;
  const activeNowMs = 1_700_000_010_000;
  const deadlineSec = Math.floor((1_700_000_000_000 + 60_000) / 1000); // still 50s left in active running time!
  const fakeEngine = {
    improvementLoops: async () => [
      {
        strategy: "strat-1",
        conversation: "c1",
        next: { due: false, why: "" },
        campaign: {
          id: "camp-1",
          state: "running",
          deadline: deadlineSec,
          open_round: null,
          last_round: null,
        },
      },
    ],
    improvementStatus: async () => ({ campaign: null }),
  } as unknown as EngineClient;
  const imp = new StrategyImprovement(
    {
      conversations: {
        stopRound: async () => { stopCalled = true; },
      } as never,
      clock: { now: () => activeNowMs },
    },
    fakeEngine,
  );
  await imp.stepOnce();
  assert.equal(stopCalled, false, "2h wall-clock pause MUST NOT falsely expire campaign when active RunningClock has time left");
});

test("C4-TDD-MEM-03: Compaction model throw/empty falls back to redacted summary and persists summaryTaint without options.episodes", async () => {
  let committedDoc: Record<string, unknown> = {};
  const ext = compactionExtension(
    () => ({ provider: "test", modelId: "m1", thinking: "off" }),
    undefined,
    {
      engine: {
        withdrawnMemories: async () => ({
          entries: [{ id: "m1", text: "SECRET_WITHDRAWN_999", active: false }],
          current_readable: {},
          had_content_change_ids: [],
        }),
      } as unknown as EngineClient,
      // Intentionally omit `options.episodes` AND `options.harness` to test `api.commit` persistence!
    },
  );
  const hookDef = ext.hooks![0]!;
  const beforeCompact = (hookDef as unknown as { handlers: { beforeCompact: (...args: unknown[]) => Promise<{ summary: string } | undefined> } }).handlers.beforeCompact;
  const throwingApi = {
    conversationId: "conv-compact-1",
    models: {
      getModel: () => ({ id: "m1" }),
      completeSimple: async () => { throw new Error("provider 503 outage"); },
    },
    snapshot: async () => undefined,
    commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
      await fn({ doc: async () => committedDoc });
    },
  };
  const result = await beforeCompact(
    {
      messages: [
        { role: "user", content: "Use SECRET_WITHDRAWN_999 for trades", timestamp: 10 },
        { role: "assistant", content: [{ type: "text", text: "Applied SECRET_WITHDRAWN_999." }], timestamp: 11 },
      ],
      entries: [
        { kind: "raqs.user", data: { text: "Use SECRET_WITHDRAWN_999 for trades", root: "c1/r1" }, model: [{ role: "user", content: "Use SECRET_WITHDRAWN_999 for trades", timestamp: 10 }] },
      ],
    },
    throwingApi,
    BG,
  );
  assert.ok(result && typeof result.summary === "string", "compaction model error MUST return deterministic redacted fallback (never undefined)");
  assert.equal(result.summary.includes("SECRET_WITHDRAWN_999"), false, "fallback summary MUST scrub withdrawn memory");
  assert.ok(committedDoc.summaryTaint && Object.keys(committedDoc.summaryTaint as object).length === 1, "summaryTaint MUST persist even when options.episodes is omitted");
});

test("C4-TDD-MEM-05/06/08: Child taint KeyFacts scrub, all episode_find IDs, non-platform lastUserIndex, CJK/quant about, quote-only narrowing, KeyFacts non-eviction", () => {
  // C4-TDD-MEM-05: Parent KeyFact linked to tainted child study is scrubbed
  const cleanedFacts = sanitizeKeyFactsForMemory(
    [
      { id: "k1", root: "c1/r1", source: "study-tainted-1", text: "Result derived from forgotten m1." },
      { id: "k2", root: "c1/r2", source: "study-clean-2", text: "Clean result." },
    ],
    {
      enabled: true,
      entries: [],
      taintedStudyIds: new Set(["study-tainted-1"]),
    },
  );
  assert.deepEqual(cleanedFacts.map((f) => f.id), ["k2"]);

  // C4-TDD-MEM-06 (1): Check ALL episode IDs returned by episode_find (e1 clean, e2 tainted -> scrubbed!)
  const epMessages: Message[] = [
    { role: "user", content: "Earlier prompt", timestamp: 1 },
    {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "episode_find",
      content: [{ type: "text", text: JSON.stringify([{ id: "e1", topic: "clean" }, { id: "e2", topic: "tainted secret" }]) }],
      isError: false,
      timestamp: 2,
    },
    { role: "user", content: "Latest user question mentioning SECRET_W1", timestamp: 3 },
    { role: "user", content: "[Work unit u1 finished report]", timestamp: 4 }, // platform user-role message after real user prompt!
  ];
  const sanitized = sanitizeMessagesForMemory(epMessages, {
    enabled: true,
    entries: [{ id: "m-w1", text: "SECRET_W1", active: false }],
    taintedEpisodeIds: new Set(["e2"]),
  });
  // e2 tainted -> episode_find result MUST be omitted!
  const epResText = JSON.stringify(sanitized.messages[1]);
  assert.equal(epResText.includes("tainted secret"), false, "episode_find returning tainted e2 beside clean e1 MUST be scrubbed");
  // C4-TDD-MEM-06 (2): Latest real user prompt (index 2) MUST NOT be redacted even though platform message follows at index 3!
  assert.equal(JSON.stringify(sanitized.messages[2]).includes("SECRET_W1"), true, "latest real user prompt must NOT be treated as historical");

  // C4-TDD-MEM-06 (3): tokenizeAboutQuery supports CJK and 2-3 char quant tokens ("ST", "bps")
  const tokens = tokenizeAboutQuery("动量风险 ST bps");
  assert.equal(tokens.includes("动量"), true);
  assert.equal(tokens.includes("风险"), true);
  assert.equal(tokens.includes("st"), true);
  assert.equal(tokens.includes("bps"), true);

  // C4-TDD-MEM-06 (4): scope-narrowing regex checks ONLY candidate.quote, not unrelated sibling sentence in turn.userText
  const reason = classifyBackfillConfirmation(
    {
      scope: "project",
      relation: "new",
      related_memory_id: undefined,
      scope_narrowed_by_user: false,
      text: "Use 3 bps commission for this project.",
      quote: "Use 3 bps commission for this project.",
    },
    {
      userText: "Only save the formatting note to my personal preference, not organization. Also use 3 bps commission for this project.",
      savedInTurn: [],
    },
  );
  assert.notEqual(reason, "user_narrowed_scope", "sibling sentence in turn.userText must not trigger narrowing on unrelated candidate");

  // C4-TDD-MEM-08: 205 study results NEVER evict active current user decision k1; overflow note explicitly rendered
  const decisionK1: KeyFact = { id: "k1", kind: "decision", text: "Always use PIT data and 2x cost stress.", source: "c1/r1", root: "c1/r1", at: 1, status: "current", about: "PIT & costs" };
  let facts: KeyFact[] = [decisionK1];
  for (let i = 1; i <= 205; i += 1) {
    facts = retainKeyFacts([
      ...facts,
      { id: `k${i + 1}`, kind: "result", text: `Study result #${i}`, source: `study-${i}`, root: `c1/r${i + 1}`, at: i + 1, status: "current", about: `Question ${i}` },
    ]);
  }
  assert.equal(facts.some((f) => f.id === "k1" && f.status === "current"), true, "k1 active decision MUST survive 205 study results");
  const rendered = formatKeyFactsSection(facts.filter((f) => f.status === "current").reverse());
  assert.equal(rendered.includes("k1 decision on PIT & costs"), true);
  assert.match(rendered, /\[Overflow: \d+ additional active key fact\(s\) omitted/);
});

test("C4-TDD-MEM-01: Turn 2 fork(at) slices KeyFacts & MemoryExposure to <= Turn 2 (0 Turn 3 leak) and preserves <= Turn 2 EpisodeDoc parts", async () => {
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "c4b-mem-01-fork");
  try {
    const conv = await studio.conversations.create("Fork Slice Test");
    const cid = conversationId(conv.id)!;
    // Turn 1 & Turn 2
    await studio.conversations.send(conv.id, "Turn 1: use SSE 50.");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(conv.id, "Turn 2: use 3 bps fee.");
    await studio.harness.waitForIdle(BG);
    const parentConv = await studio.conversations.conversation(conv.id);
    const viewAt2 = await parentConv.context(BG);
    const turn2Boundary = Number(forkBoundary(viewAt2));
    const userEntries2 = viewAt2.entries.filter((e) => e.kind === "raqs.user");
    const root1 = String((userEntries2[0]!.data as { root: string }).root);
    const root2 = String((userEntries2[1]!.data as { root: string }).root);

    // Turn 3 (after the fork point!)
    await studio.conversations.send(conv.id, "Turn 3: FUTURE_SECRET_TURN3 rule.");
    await studio.harness.waitForIdle(BG);
    const viewAt3 = await parentConv.context(BG);
    const userEntries3 = viewAt3.entries.filter((e) => e.kind === "raqs.user");
    const root3 = String((userEntries3[2]!.data as { root: string }).root);

    // Seed parent KeyFactsDoc, MemoryExposureDoc, and EpisodeDoc spanning Turns 1-3
    await studio.harness.commit(async (tx) => {
      const kf = await tx.doc(KeyFactsDoc, cid);
      kf.facts = [
        { id: "k1", kind: "decision", text: "SSE 50 universe", source: root1, root: root1, at: 1, status: "current", about: "universe" },
        { id: "k2", kind: "decision", text: "3 bps fee", source: root2, root: root2, at: 2, status: "current", about: "fees" },
        { id: "k3", kind: "decision", text: "FUTURE_TURN3_FACT", source: root3, root: root3, at: 3, status: "current", about: "future" },
      ];
      kf.next = 4;
      const exp = await tx.doc(MemoryExposureDoc, cid);
      exp.byRoot = { [root2]: ["m-turn2"], [root3]: ["m-turn3-secret"] };
      exp.refsByRoot = { [root2]: [{ id: "m-turn2" }], [root3]: [{ id: "m-turn3-secret" }] };
      const ep = await tx.doc(EpisodeDoc, cid);
      ep.parts = [
        { id: "e1", topic: "Early setup", text: "Turn 1 & 2 episode verbatim content.", roots: [root1, root2], complete: true, items: [] },
        { id: "e2", topic: "Future Turn 3", text: "Turn 3 future episode content.", roots: [root3], complete: true, items: [] },
      ];
    }, BG);

    // Fork at Turn 2 boundary
    const branch = await studio.conversations.fork(conv.id, turn2Boundary, BG);
    const branchCid = conversationId(branch.id)!;
    const [bKf, bExp, bEp] = await Promise.all([
      studio.harness.snapshot(KeyFactsDoc, branchCid, BG),
      studio.harness.snapshot(MemoryExposureDoc, branchCid, BG),
      studio.harness.snapshot(EpisodeDoc, branchCid, BG),
    ]);

    // 0 Turn 3 leak in KeyFacts & MemoryExposure
    assert.deepEqual(bKf?.facts.map((f) => f.id), ["k1", "k2"]);
    assert.equal(bKf?.facts.some((f) => f.text.includes("FUTURE_TURN3")), false);
    assert.deepEqual(Object.keys(bExp?.byRoot ?? {}), [root2]);
    assert.equal(bExp?.byRoot?.[root3], undefined);
    // <= Turn 2 EpisodeDoc part `e1` preserved, future `e2` excluded!
    assert.deepEqual(bEp?.parts.map((p) => p.id), ["e1"]);
    assert.equal(bEp?.parts[0]?.text, "Turn 1 & 2 episode verbatim content.");

    // C4BV2-06: restart() -> fork(at) -> memory_forget MUST preserve summaryTaint on the forked branch!
    const restartConv = await studio.conversations.create("Restart Fork Taint Test");
    const rCid = conversationId(restartConv.id)!;
    const saved = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "fact",
      text: "RESTART_FORK_SECRET_888",
      source: { conversation: restartConv.id },
    });
    const savedId = String(saved.id);
    const savedVersion = String(saved.version);
    await studio.conversations.send(restartConv.id, "Apply RESTART_FORK_SECRET_888.");
    await studio.harness.waitForIdle(BG);
    const rConvHandle = await studio.conversations.conversation(restartConv.id);
    const rView = await rConvHandle.context(BG);
    const rRoot = String((rView.entries.find((e) => e.kind === "raqs.user")?.data as { root: string }).root);
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, rCid);
      exp.byRoot[rRoot] = [savedId];
      exp.refsByRoot = { ...(exp.refsByRoot ?? {}), [rRoot]: [{ id: savedId, version: savedVersion }] };
    }, BG);
    const { handoff } = await studio.conversations.restart(restartConv.id, BG);
    const expectedDigest = summaryDigest(handoff);
    await studio.conversations.send(restartConv.id, "Follow-up after restart.");
    await studio.harness.waitForIdle(BG);
    const postRestartView = await rConvHandle.context(BG);
    const postBoundary = Number(forkBoundary(postRestartView));
    const forkedAfterRestart = await studio.conversations.fork(restartConv.id, postBoundary, BG);
    const forkedCid = conversationId(forkedAfterRestart.id)!;
    const forkedExp = await studio.harness.snapshot(MemoryExposureDoc, forkedCid, BG);
    assert.ok(
      forkedExp?.summaryTaint?.[expectedDigest]?.includes(savedId),
      "restart() -> fork(at) MUST preserve summaryTaint for the reset handoff on the forked branch",
    );
  } finally {
    await studio.close();
    await fixture.close();
  }
});
