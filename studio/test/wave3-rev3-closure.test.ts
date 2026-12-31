/**
 * Wave 3 Rev 3 Closure Regression Suite (`RAQS-v0.5 rev=3`).
 *
 * Covers Studio backend & Web UX rework fixes:
 * - W3-RQ2-P1-06: ReviewReadLedgerDoc honest pagination/overview receipts + dual producerIdentity self-attestation block
 * - W3-RQ2-P1-07/08/09/11: Memory sanitization across `/api/tasks/overview`, specialist delegation/originScopes isolation, and micro-compaction handles
 * - W3-RQ2-P2-02/03: Cohort gate winner/budget finiteness, cost-dominant subtraction RSI, linear neutralize formatting, multi-project decay
 * - UX-W3-RAQS-V2-01..04: Settings runtime history/revision i18n, Study Report + Export Markdown warning parity, Quant IC & Library & Strategy localization
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { microCompactOutboundMessages } from "../src/agent/compaction.ts";
import { sanitizeMessagesForMemory } from "../src/agent/memory.ts";
import {
  ReviewReadLedgerDoc,
  recordReviewRead,
  submitStepReviewAttestation,
  sealBlindDraft,
  type Plan,
} from "../src/agent/plan.ts";
import { evaluateCohortGate } from "../src/agents/quant-ic.ts";
import { startGateway } from "../src/http/server.ts";
import { evaluateFourArmAblation } from "../src/learning/subtraction-rsi.ts";
import { needsYouOf } from "../src/shared/needs-you.ts";
import { sourced } from "../src/shared/speakers.ts";
import { textOf } from "../web/src/assets/content.ts";
import { wave3 } from "../web/src/i18n/wave3.ts";
import { localizeAgentDisplayName } from "../web/src/ui/builtinAgents.ts";
import { disciplineExportMarkdown } from "../web/src/ui/exportDiscipline.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture.close();
});

test("W3-RQ2-P1-06: ReviewReadLedgerDoc blocks overview/partial forgery, merges sequential pages, and blocks assignee self-attestation/blind-draft", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "w3-rev3-ic-reads");
  try {
    const conv = await studio.conversations.create("Rev3 IC Read Ledger");
    const cid = conversationId(conv.id)!;

    // 1) Overview read MUST NOT record a receipt
    await recordReviewRead(
      { commit: (fn, ctx) => studio.harness.commit(fn, ctx), conversationId: cid },
      ["work:u1"],
      "Overview summary",
      BG,
      { isOverview: true, complete: false },
    );
    let ledger = await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG);
    assert.equal(ledger?.reads["work:u1"], undefined, "overview read must not mint a ReviewReadLedger receipt");

    // 2) Partial read MUST preserve nextOffset & NOT forge complete coverage
    await recordReviewRead(
      { commit: (fn, ctx) => studio.harness.commit(fn, ctx), conversationId: cid },
      ["work:u1"],
      "A".repeat(100),
      BG,
      { offset: 0, endOffset: 100, total: 200, nextOffset: 100, complete: false, isOverview: false },
    );
    ledger = await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG);
    assert.equal(ledger?.reads["work:u1"]?.receipt.offset, 0);
    assert.equal(ledger?.reads["work:u1"]?.receipt.nextOffset, 100);
    assert.equal(ledger?.reads["work:u1"]?.receipt.endOffset, 100);

    // 3) Contiguous sequential second page merges cleanly into complete coverage
    await recordReviewRead(
      { commit: (fn, ctx) => studio.harness.commit(fn, ctx), conversationId: cid },
      ["work:u1"],
      "B".repeat(100),
      BG,
      { offset: 100, endOffset: 200, total: 200, nextOffset: null, complete: false, isOverview: false },
    );
    ledger = await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG);
    assert.equal(ledger?.reads["work:u1"]?.receipt.offset, 0);
    assert.equal(ledger?.reads["work:u1"]?.receipt.nextOffset, null);
    assert.equal(ledger?.reads["work:u1"]?.receipt.endOffset, 200);
    assert.equal(ledger?.reads["work:u1"]?.text.length, 200);

    // 4) Dual producerIdentity: coordinator delivers step assigned to agent-factor-researcher ->
    //    BOTH coordinator AND agent-factor-researcher are blocked from attesting or sealing a blind draft!
    const digest = "a".repeat(64);
    const planBody = {
      revision: 1,
      goal: "Test dual producerIdentity self-review block",
      steps: [
        {
          id: "s1",
          title: "Factor research",
          dependsOn: [],
          status: "delivered" as const,
          revision: 1,
          assignee: { kind: "agent" as const, agent: "agent-factor-researcher" },
          delivery: {
            revision: 1,
            summary: "Delivered factor candidate",
            evidence: ["work:u1"],
            contentHash: digest,
            producerIdentity: { agentId: "agent-research-assistant" },
            at: Date.now(),
          },
        },
      ],
    };

    for (const selfAgent of ["agent-research-assistant", "agent-factor-researcher"]) {
      assert.throws(
        () =>
          submitStepReviewAttestation(planBody, {
            stepId: "s1",
            reviewer: selfAgent,
            reviewerIdentity: { agentId: selfAgent },
            expectedContentHash: digest,
            state: "approved",
            originals: [{ id: "work:u1", text: ledger!.reads["work:u1"]!.text }],
            readProofs: [ledger!.reads["work:u1"]!.receipt],
          }),
        /independent|producer|self/i,
        `${selfAgent} must be blocked from self-attesting`,
      );
      assert.throws(
        () =>
          sealBlindDraft(planBody, {
            stepId: "s1",
            reviewer: selfAgent,
            reviewerIdentity: { agentId: selfAgent },
            expectedContentHash: digest,
            draftPayload: "Trying self blind draft",
          }),
        /independent|producer|self/i,
        `${selfAgent} must be blocked from sealing blind draft on own/assigned step`,
      );
    }
  } finally {
    await studio.close();
  }
});

test("W3-RQ2-P2-02: evaluateCohortGate rejects whitespace winner & non-finite/negative budgets; subtraction RSI handles cost-dominant none", () => {
  const digest = "b".repeat(64);
  const plan = {
    id: "plan-gate",
    root: "r1",
    revision: 1,
    goal: "Gate finiteness",
    state: "active",
    steps: [
      {
        id: "cand",
        title: "Candidate",
        dependsOn: [],
        status: "delivered",
        revision: 1,
        delivery: { summary: "ok", originals: ["work:u1"], contentHash: digest, at: 1 },
        attestations: [
          { reviewer: "agent-risk-cost-reviewer", contentHash: digest, state: "approved", readProofs: [], at: 2 },
          { reviewer: "agent-quant-auditor", contentHash: digest, state: "approved", readProofs: [], at: 3 },
        ],
      },
    ],
    revisions: [],
    createdAt: 1,
    updatedAt: 3,
  } as unknown as Plan;

  const wsWinner = evaluateCohortGate(plan, {
    candidateStep: "cand",
    studyId: "study-1",
    cohort: { winner: "   ", pboDsrState: "pass", doubleCostSurvived: true },
  });
  assert.equal(wsWinner.admitted, false);
  assert.ok(wsWinner.reasons.some((r) => r.startsWith("cohort_no_winner")));

  const nanBudget = evaluateCohortGate(plan, {
    candidateStep: "cand",
    studyId: "study-1",
    cohort: { winner: "Mom20", pboDsrState: "pass", doubleCostSurvived: true, mHoldout: Number.NaN, mMax: 5 },
  });
  assert.equal(nanBudget.admitted, false);
  assert.ok(nanBudget.reasons.some((r) => r.startsWith("holdout_budget_invalid")));

  const negBudget = evaluateCohortGate(plan, {
    candidateStep: "cand",
    studyId: "study-1",
    cohort: { winner: "Mom20", pboDsrState: "pass", doubleCostSurvived: true, mHoldout: -1, mMax: 5 },
  });
  assert.equal(negBudget.admitted, false);
  assert.ok(negBudget.reasons.some((r) => r.startsWith("holdout_budget_invalid")));

  // Cost-dominant none: none preserves quality but costs MORE than all; b_only preserves quality & cost -> drop_a_only!
  const costDom = evaluateFourArmAblation({
    ruleA: { id: "rule-a", label: "Rule A", maintenanceCost: 1 },
    ruleB: { id: "rule-b", label: "Rule B", maintenanceCost: 1 },
    arms: {
      all: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.92, costPerTask: 1.0 },
      a_only: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.92, costPerTask: 1.5 },
      b_only: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.92, costPerTask: 0.9 },
      none: { tasks: 20, hardPassRate: 1.0, qualityScore: 0.92, costPerTask: 2.0 },
    },
  });
  assert.equal(costDom.recommendedAction, "drop_a_only");
  assert.equal(costDom.verdict, "a_inert_drop_a");
});

test("W3-RQ2-P1-08/09/11: Specialist delegationSanitization, originScopes preservation, and micro-compaction output handle", () => {
  const activeRef = { id: "mem-parent-agent", version: "v1", content_digest: "d1" };
  const briefMsg = { role: "user" as const, content: sourced("Delegated task brief using active parent memory.", "parent"), timestamp: 100 };
  const assistantMsg = { role: "assistant" as const, content: [{ type: "text" as const, text: "Working on delegated task." }], timestamp: 101 };
  const followUpUser = { role: "user" as const, content: "Continue.", timestamp: 102 };

  // Specialist's own currentReadable does NOT contain parent's agent-scoped memory,
  // but delegationSanitization DOES -> brief & reply MUST remain unredacted!
  const preserved = sanitizeMessagesForMemory([briefMsg, assistantMsg, followUpUser] as unknown as Parameters<typeof sanitizeMessagesForMemory>[0], {
    enabled: true,
    entries: [],
    currentReadable: {},
    delegationMemoryRefs: [activeRef],
    delegationSanitization: {
      enabled: true,
      entries: [],
      lookupFailed: false,
      currentReadable: { "mem-parent-agent": { version: "v1", content_digest: "d1", scope: "agent", owner: "agent-research-assistant" } },
    },
  });
  assert.equal(preserved.changed, false, "Active parent agent-scoped memory must NOT wipe out specialist task brief");

  // Once parent withdraws that memory -> specialist brief & reply MUST be redacted!
  const redacted = sanitizeMessagesForMemory([briefMsg, assistantMsg, followUpUser] as unknown as Parameters<typeof sanitizeMessagesForMemory>[0], {
    enabled: true,
    entries: [],
    currentReadable: {},
    delegationMemoryRefs: [activeRef],
    delegationSanitization: {
      enabled: true,
      entries: [{ id: "mem-parent-agent", text: "secret", active: false }],
      lookupFailed: false,
      currentReadable: {},
    },
  });
  assert.equal(redacted.changed, true, "Withdrawn parent memory must redact specialist brief");

  // microCompactOutboundMessages preserves `details.output` handle
  const huge = "X".repeat(4000);
  const messages: Message[] = [
    { role: "user" as const, content: "Check output", timestamp: 1 },
    { role: "toolResult" as const, toolCallId: "tc1", toolName: "output_read", content: [{ type: "text" as const, text: huge }], details: { output: "out-ic-memo" }, isError: false, timestamp: 2 },
    { role: "toolResult" as const, toolCallId: "tc2", toolName: "episode_read", content: [{ type: "text" as const, text: huge }], details: { id: "ep-9" }, isError: false, timestamp: 3 },
    { role: "toolResult" as const, toolCallId: "tc3", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-1" }, isError: false, timestamp: 4 },
    { role: "toolResult" as const, toolCallId: "tc4", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-2" }, isError: false, timestamp: 5 },
    { role: "toolResult" as const, toolCallId: "tc5", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-3" }, isError: false, timestamp: 6 },
    { role: "toolResult" as const, toolCallId: "tc6", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-4" }, isError: false, timestamp: 7 },
    { role: "toolResult" as const, toolCallId: "tc7", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-5" }, isError: false, timestamp: 8 },
    { role: "toolResult" as const, toolCallId: "tc8", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-6" }, isError: false, timestamp: 9 },
    { role: "toolResult" as const, toolCallId: "tc9", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-7" }, isError: false, timestamp: 10 },
    { role: "toolResult" as const, toolCallId: "tc10", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-8" }, isError: false, timestamp: 11 },
    { role: "toolResult" as const, toolCallId: "tc11", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-9" }, isError: false, timestamp: 12 },
    { role: "toolResult" as const, toolCallId: "tc12", toolName: "study_read", content: [{ type: "text" as const, text: "small" }], details: { id: "st-10" }, isError: false, timestamp: 13 },
  ];
  const compacted = microCompactOutboundMessages(messages, 100);
  const firstCompacted = compacted.messages[1]!;
  const firstText = firstCompacted.role === "toolResult" && Array.isArray(firstCompacted.content)
    ? firstCompacted.content.map((p) => (p.type === "text" ? p.text : "")).join("")
    : "";
  assert.ok(firstText.includes("output=out-ic-memo"), `Expected output=out-ic-memo handle in micro-compacted toolResult, got: ${firstText}`);
});

test("W3-RQ2-P1-07/P2-03 & UX-W3-RAQS-V2-01..04: /api/tasks/overview sanitization, multi-project decay, linear neutralize, and bilingual i18n/export parity", async () => {
  // 1) Multi-project decay routing in needsYouOf
  const decayResult = needsYouOf({
    conversations: [],
    proposals: [],
    questions: [],
    work: [],
    schedules: [],
    decayingStrategies: [
      { strategy: "strat-1", name: "Mom20", position: "cusum_alarm", projects: ["p1", "p2"] },
    ],
  });
  const decayItem = decayResult.items.find((item) => item.kind === "decay");
  assert.ok(decayItem, "needsYouOf emits decay alert");
  assert.equal(decayResult.by_project.p1, 1, "Multi-project decay counts in project p1");
  assert.equal(decayResult.by_project.p2, 1, "Multi-project decay counts in project p2");

  // 2) Linear neutralize suppresses spline/winsorize extras; nonlinear includes them
  const linearText = textOf("strategy", {
    feature: { kind: "expression", value: "$close/Ref($close,5)-1" },
    processing: [{ kind: "neutralize", fields: ["industry"], nonlinear_basis: "linear", spline_knots: 5, pre_winsorize_sigma: 3 }],
  });
  assert.ok(!linearText.includes("5 knots") && !linearText.includes("±3σ"), `Linear neutralize must omit spline extras, got: ${linearText}`);

  const splineText = textOf("strategy", {
    feature: { kind: "expression", value: "$close/Ref($close,5)-1" },
    processing: [{ kind: "neutralize", fields: ["industry"], nonlinear_basis: "cubic_spline", spline_knots: 5, pre_winsorize_sigma: 3 }],
  });
  assert.ok(splineText.includes("5 knots") && splineText.includes("±3σ"), `Spline neutralize must show extras, got: ${splineText}`);

  // 3) Study Report & Export Markdown warning parity with zero D-1/sealed OOS/T_search= jargon
  const structuredWarnings = [
    { code: "short_search_window", sessions: 64, minimum_sessions: 756 },
    { code: "short_holdout_window", sessions: 40, minimum_sessions: 252 },
  ];
  const md = disciplineExportMarkdown(
    {
      experiments: 2,
      stage_d_warning_items: structuredWarnings,
    } as Parameters<typeof disciplineExportMarkdown>[0],
    1,
  );
  assert.ok(!/D-[125]\b|Stage D\+|T_search=|T_oos=|M_holdout=/.test(md), `Export Markdown leaked internal jargon: ${md}`);
  assert.ok(md.includes("64") && md.includes("756"), "Export Markdown includes structured warning session counts");

  // 4) Bilingual helpers cleanly format Quant IC, Library, Settings, Strategy tokens
  assert.ok(!wave3.settings.formatHistoryReason("Settings UI switched memory_recall to off").includes("memory_recall"));
  assert.ok(!wave3.task.formatGateReason("cohort_double_cost_failed: failed 2x").includes("cohort_double_cost_failed"));
  assert.ok(!wave3.library.survivorshipStatus("pit_membership_no_delisting_events").includes("_"));
  assert.ok(!wave3.library.pitGrade("pit_verified").includes("_"));
  assert.ok(Boolean(wave3.strategy.summaryLabels.benchmark_weights_basis));
  assert.notEqual(localizeAgentDisplayName("agent-risk-cost-reviewer"), "agent-risk-cost-reviewer");

  // 5) Live /api/tasks/overview sanitizes withdrawn memory text from Plan goals
  const SECRET = "TOP_SECRET_REV3_OVERVIEW_TOKEN_9941";
  const MEM_TEXT = `Always follow ${SECRET} in factor screens.`;
  let saved = false;
  let planned = false;
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("Remember") && !saved) {
      saved = true;
      return call("memory_save", { scope: "organization", kind: "fact", text: MEM_TEXT, quote: MEM_TEXT });
    }
    if (last.role === "user" && text.includes("Plan") && !planned) {
      planned = true;
      return call("plan_set", { goal: `Research using: ${MEM_TEXT}`, steps: [{ id: "s1", title: `Check: ${MEM_TEXT}` }] });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "w3-rev3-overview-san");
  const gateway = await startGateway(studio, { port: 0 });
  const headers = { "x-raqs-token": gateway.token, "content-type": "application/json" };
  try {
    const conv = await studio.conversations.create("Rev3 Overview Sanitization");
    await studio.conversations.send(conv.id, `Remember: ${MEM_TEXT}`);
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(conv.id, "Plan the study.");
    await studio.harness.waitForIdle(BG);

    // Withdraw the saved memory via Engine API
    const recalled = await studio.engine.memoryEntries();
    assert.ok((recalled.entries ?? []).length >= 1, "memory_save must persist the organization memory before withdrawal");
    for (const entry of recalled.entries ?? []) {
      await studio.engine.forgetMemory(entry.id, [["organization", ""]]);
    }

    const overviewRes = await fetch(`http://127.0.0.1:${gateway.port}/api/tasks/overview`, { headers });
    assert.equal(overviewRes.status, 200);
    const rawOverview = await overviewRes.text();
    assert.ok(!rawOverview.includes(SECRET), `/api/tasks/overview leaked withdrawn memory: ${rawOverview.slice(0, 400)}`);
  } finally {
    await gateway.close();
    await studio.close();
  }
});
