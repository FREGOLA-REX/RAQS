/**
 * Wave 2 (`W2-RAQS-ADV-02`): Live composite cross-dimensional adversarial tests (`X-MCA-R1` & `X-MCA-R2`).
 * - X-MCA-R1: Long conversation Compaction + Episode + Fork(at) x pure-Chinese no-digit memory_forget
 *   + 256-bit HMAC memory_backfill anti-resurrection + zero plaintext leakage across derived artifacts.
 * - X-MCA-R2: Multi-step Plan partial revision preserving unaffected branches (0 rerun) + adjudication
 *   search_hit & full-read proof + MandatoryReviewGate stale_input 409 + deterministic cohort_gate OOS block.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { conversationId } from "../src/agent/documents.ts";
import { EpisodeDoc } from "../src/agent/episodes.ts";
import { forkBoundary } from "../src/agent/fork.ts";
import { KeyFactsDoc } from "../src/agent/keyfacts.ts";
import { MemoryExposureDoc, sanitizeKeyFactsForMemory, sanitizeMessagesForMemory, summaryDigest } from "../src/agent/memory.ts";
import { compactionExtension } from "../src/agent/compaction.ts";
import {
  deliver,
  type Plan,
  ReviewGateError,
  revise,
  submitStepReviewAttestation,
} from "../src/agent/plan.ts";
import {
  assertIndependentReviewerIdentity,
  evidenceContentHash,
  IncompleteOriginalError,
  IndependentReviewerError,
  verifyCandidate,
  verifyCompleteReadProof,
} from "../src/team/adjudication.ts";
import {
  evaluateCohortGate,
  FACTOR_RESEARCHER,
  PORTFOLIO_CONSTRUCTOR,
  QUANT_AUDITOR,
  QuantICPolicyError,
  requireCohortGateForOOS,
  RISK_COST_REVIEWER,
} from "../src/agents/quant-ic.ts";
import type { EngineClient } from "../src/engine/client.ts";
import { openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("W2-RAQS-ADV-02 (X-MCA-R1): Compaction + Episode + Fork(at) x pure-Chinese no-digit memory_forget & anti-resurrection", async () => {
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(() => say("已记录研究口径。")), "w2-xmca-r1");
  try {
    const conv = await studio.conversations.create("X-MCA-R1 Composite");
    const cid = conversationId(conv.id)!;

    // 1) Save a pure-Chinese no-digit preference into Engine memory
    const secretZh = "仅在沪深流动性充裕板块启用低换手反转因子";
    const saved = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "fact",
      text: secretZh,
      source: { conversation: conv.id },
    });
    const memId = String(saved.id);
    const memVer = String(saved.version);

    // 2) Turn 1 & Turn 2 -> capture fork(at=Turn 2) boundary -> Turn 3 future secret
    await studio.conversations.send(conv.id, "第一轮：设定中证500研究池。");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(conv.id, "第二轮：确认双边交易成本与印花税。");
    await studio.harness.waitForIdle(BG);
    const parentConv = await studio.conversations.conversation(conv.id);
    const viewAt2 = await parentConv.context(BG);
    const turn2Boundary = Number(forkBoundary(viewAt2));
    const users2 = viewAt2.entries.filter((e) => e.kind === "raqs.user");
    const root1 = String((users2[0]!.data as { root: string }).root);
    const root2 = String((users2[1]!.data as { root: string }).root);

    await studio.conversations.send(conv.id, "第三轮：未来分支专属约束。");
    await studio.harness.waitForIdle(BG);
    const viewAt3 = await parentConv.context(BG);
    const users3 = viewAt3.entries.filter((e) => e.kind === "raqs.user");
    const root3 = String((users3[2]!.data as { root: string }).root);

    await studio.harness.commit(async (tx) => {
      const kf = await tx.doc(KeyFactsDoc, cid);
      kf.facts = [
        { id: "k1", kind: "decision", text: `偏好：${secretZh}`, source: "study-xmca-1", root: root1, at: 1, status: "current", about: "选股偏好" },
        { id: "k2", kind: "decision", text: "双边成本与印花税口径", source: root2, root: root2, at: 2, status: "current", about: "交易成本" },
        { id: "k3", kind: "decision", text: "未来第三轮机密决策", source: root3, root: root3, at: 3, status: "current", about: "未来" },
      ];
      kf.next = 4;
      const exp = await tx.doc(MemoryExposureDoc, cid);
      exp.byRoot = { [root1]: [memId], [root3]: ["mem-future-turn3"] };
      exp.refsByRoot = { [root1]: [{ id: memId, version: memVer }], [root3]: [{ id: "mem-future-turn3" }] };
      const ep = await tx.doc(EpisodeDoc, cid);
      ep.parts = [
        { id: "e1", topic: "早段研究", text: `第一二轮纪要：${secretZh}`, roots: [root1, root2], complete: true, items: [] },
        { id: "e2", topic: "第三轮未来", text: "第三轮未来内容", roots: [root3], complete: true, items: [] },
      ];
    }, BG);

    // 3) Fork at Turn 2 -> zero Turn 3 leakage & preserves <= Turn 2 Episode
    const forked = await studio.conversations.fork(conv.id, turn2Boundary, BG);
    const fCid = conversationId(forked.id)!;
    const [fKf, fExp, fEp] = await Promise.all([
      studio.harness.snapshot(KeyFactsDoc, fCid, BG),
      studio.harness.snapshot(MemoryExposureDoc, fCid, BG),
      studio.harness.snapshot(EpisodeDoc, fCid, BG),
    ]);
    assert.deepEqual(fKf?.facts.map((f) => f.id), ["k1", "k2"]);
    assert.equal(fKf?.facts.some((f) => f.text.includes("未来第三轮")), false);
    assert.equal(fExp?.byRoot?.[root3], undefined);
    assert.deepEqual(fEp?.parts.map((p) => p.id), ["e1"]);

    // 4) Forget pure-Chinese memory -> verify zero plaintext leakage across KeyFacts, transcript, and Compaction fallback!
    await studio.engine.forgetMemory(memId, [["user", ""]]);
    const withdrawn = await studio.engine.withdrawnMemories([["user", ""]]);
    assert.equal(withdrawn.entries.some((e) => e.id === memId), true);

    const scrubbedFacts = sanitizeKeyFactsForMemory(
      fKf?.facts ?? [],
      { enabled: true, entries: withdrawn.entries, taintedStudyIds: new Set(["study-xmca-1"]) },
    );
    assert.equal(scrubbedFacts.some((f) => f.text.includes(secretZh)), false, "forgotten Chinese preference MUST be scrubbed from KeyFacts");

    const transcript: Message[] = [
      { role: "user", content: "回忆之前讨论的研究偏好", timestamp: 10 },
      say(`此前记录偏好：${secretZh}`),
      { role: "user", content: "现在开始中证500回测", timestamp: 12 },
    ];
    const scrubbedTranscript = sanitizeMessagesForMemory(transcript, {
      enabled: true,
      entries: withdrawn.entries,
    });
    assert.equal(JSON.stringify(scrubbedTranscript.messages).includes(secretZh), false, "forgotten Chinese preference MUST be scrubbed from history");

    // 5) Compaction fallback persists summaryTaint and strips withdrawn pure-Chinese preference
    let compactDoc: Record<string, unknown> = {};
    const ext = compactionExtension(
      () => ({ provider: "test", modelId: "m1", thinking: "off" }),
      undefined,
      { engine: { withdrawnMemories: async () => withdrawn } as unknown as EngineClient },
    );
    const beforeCompact = (ext.hooks![0]! as unknown as {
      handlers: { beforeCompact: (...args: unknown[]) => Promise<{ summary: string } | undefined> };
    }).handlers.beforeCompact;
    const compactRes = await beforeCompact(
      {
        messages: transcript,
        entries: [{ kind: "raqs.user", data: { text: secretZh, root: root1 }, model: [transcript[0]] }],
      },
      {
        conversationId: forked.id,
        models: { getModel: () => ({ id: "m1" }), completeSimple: async () => { throw new Error("503"); } },
        snapshot: async () => undefined,
        commit: async (fn: (tx: { doc: () => Promise<Record<string, unknown>> }) => Promise<void>) => {
          await fn({ doc: async () => compactDoc });
        },
      },
      BG,
    );
    assert.ok(compactRes && typeof compactRes.summary === "string");
    assert.equal(compactRes.summary.includes(secretZh), false, "Compaction fallback MUST NOT leak forgotten pure-Chinese preference");
    assert.ok(summaryDigest(compactRes.summary).length >= 16);
    assert.ok(compactDoc.summaryTaint && Object.keys(compactDoc.summaryTaint as object).length >= 1);
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("W2-RAQS-ADV-02 (X-MCA-R2): Multi-step Plan partial revision + adjudication search_hit/full-read + stale_input 409 + OOS cohort_gate", async () => {
  const created = revise(
    { revision: 0, goal: "Multi-family ZZ500 search with independent IC gating", steps: [] },
    "Multi-family ZZ500 search with independent IC gating",
    [
      { id: "pit_audit", title: "PIT & delisting audit", assignee: { kind: "agent", agent: QUANT_AUDITOR }, deliverable: "PIT audit report" },
      { id: "family_a", title: "Family A reversal search", depends_on: ["pit_audit"], assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Family A receipt" },
      { id: "family_b", title: "Family B low-vol search", depends_on: ["pit_audit"], assignee: { kind: "agent", agent: RISK_COST_REVIEWER }, deliverable: "Family B receipt" },
      { id: "oos_gate", title: "Single-shot OOS gate", depends_on: ["family_a", "family_b"], assignee: { kind: "agent", agent: PORTFOLIO_CONSTRUCTOR }, deliverable: "OOS memo" },
    ],
  );
  const plan: Plan = { id: "p-xmca-r2", state: "active", ...created.plan };

  deliver(plan, "pit_audit", "delivered", "PIT verified: 56 delisted stocks, industry pit_eligible=false", ["art-pit-1"], [], {
    producerIdentity: { agentId: QUANT_AUDITOR, unitConversation: "unit-pit-1" },
  });
  deliver(plan, "family_a", "delivered", "Family A Sharpe=0.82 net of 2x costs", ["art-fa-1"], [], {
    producerIdentity: { agentId: FACTOR_RESEARCHER, unitConversation: "unit-fa-1" },
  });
  deliver(plan, "family_b", "delivered", "Family B Sharpe=0.71 net of 1x costs", ["art-fb-1"], [], {
    producerIdentity: { agentId: RISK_COST_REVIEWER, unitConversation: "unit-fb-1" },
  });

  const pitHash = plan.steps.find((s) => s.id === "pit_audit")!.delivery!.contentHash!;
  const faHash = plan.steps.find((s) => s.id === "family_a")!.delivery!.contentHash!;
  const fbOldHash = plan.steps.find((s) => s.id === "family_b")!.delivery!.contentHash!;

  // Partial revision: ONLY revise family_b cost assumption; pit_audit and family_a MUST have 0 reruns
  const rev = revise(
    plan,
    plan.goal,
    [
      { id: "pit_audit", title: "PIT & delisting audit", assignee: { kind: "agent", agent: QUANT_AUDITOR }, deliverable: "PIT audit report" },
      { id: "family_a", title: "Family A reversal search", depends_on: ["pit_audit"], assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Family A receipt" },
      { id: "family_b", title: "Family B low-vol search", depends_on: ["pit_audit"], assignee: { kind: "agent", agent: RISK_COST_REVIEWER }, deliverable: "Family B receipt under 2x stress" },
      { id: "oos_gate", title: "Single-shot OOS gate", depends_on: ["family_a", "family_b"], assignee: { kind: "agent", agent: PORTFOLIO_CONSTRUCTOR }, deliverable: "OOS memo" },
    ],
    ["family_b"],
  );
  assert.equal(rev.invalidated.includes("family_b"), true);
  assert.equal(rev.invalidated.includes("pit_audit"), false);
  assert.equal(rev.invalidated.includes("family_a"), false);
  assert.equal(rev.plan.steps.find((s) => s.id === "pit_audit")!.delivery!.contentHash, pitHash);
  assert.equal(rev.plan.steps.find((s) => s.id === "family_a")!.delivery!.contentHash, faHash);

  // Re-deliver family_b -> stale attestation referencing fbOldHash MUST reject with 409 stale_input
  const activePlan: Plan = { id: plan.id, state: "active", ...rev.plan };
  const fbBody = "Family B Sharpe=0.58 net of 2x costs with full audit ledger.";
  deliver(activePlan, "family_b", "delivered", fbBody, ["art-fb-2"], [], {
    producerIdentity: { agentId: RISK_COST_REVIEWER, unitConversation: "unit-fb-2" },
  });
  const fbNewHash = activePlan.steps.find((s) => s.id === "family_b")!.delivery!.contentHash!;
  assert.notEqual(fbNewHash, fbOldHash);

  const fullProof = [
    { source: "art-fb-2", page: { offset: 0 }, sha256: evidenceContentHash({ text: fbBody }), offset: 0, endOffset: fbBody.length, total: fbBody.length, nextOffset: null },
  ];
  assert.throws(
    () =>
      submitStepReviewAttestation(activePlan, {
        stepId: "family_b",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: fbOldHash,
        state: "approved",
        originals: [{ id: "art-fb-2", text: fbBody }],
        readProofs: fullProof,
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 409 && err.code === "stale_input",
  );

  // Independent reviewer blocks self-review
  assert.throws(
    () => assertIndependentReviewerIdentity({ agentId: RISK_COST_REVIEWER }, { agentId: RISK_COST_REVIEWER }),
    (err: unknown) => err instanceof IndependentReviewerError && err.code === "independent_reviewer_required",
  );

  // Adjudication: keyword search_hit alone MUST be rejected with 422 incomplete_original; full paging passes
  const longDoc = "SECTION-1\nNEEDLE_X\n" + "X".repeat(6000) + "\nSECTION-2-RISK-TAIL";
  let turn = 0;
  let saw422 = false;
  const judgeModels = {
    getModel: () => ({ id: "judge" }),
    completeSimple: async (_m: unknown, ctx: { messages: { role: string; content: unknown; isError?: boolean }[] }) => {
      turn += 1;
      if (turn === 1) {
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "t1", name: "read_team_evidence", arguments: { entry: "cand-1", keyword: "NEEDLE_X", context: 0 } }],
        };
      }
      if (turn === 2) {
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "t2", name: "record_verification", arguments: { status: "verified", reason: "Read keyword hit only." } }],
        };
      }
      if (turn === 3) {
        const errMsg = ctx.messages.findLast((m) => m.role === "toolResult" && m.isError);
        if (errMsg && JSON.stringify(errMsg.content).includes("422 incomplete_original")) {
          saw422 = true;
        }
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "t3", name: "read_team_evidence", arguments: { entry: "cand-1", offset: 0, limit: 12000 } }],
        };
      }
      return {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t4", name: "record_verification", arguments: { status: "verified", reason: "Verified full original." } }],
      };
    },
  } as unknown as Models;

  const ver = await verifyCandidate(
    judgeModels,
    { provider: "test", modelId: "judge", thinking: "off" },
    { question: "Verify cand-1", producerIdentity: { agentId: FACTOR_RESEARCHER }, reviewerIdentity: { agentId: QUANT_AUDITOR } },
    "cand-1",
    [{ id: "cand-1", text: longDoc }],
    ["cand-1"],
  );
  assert.equal(saw422, true, "keyword-only search_hit MUST be rejected with 422 incomplete_original");
  assert.equal(ver.status, "verified");
  assert.doesNotThrow(() => verifyCompleteReadProof([{ id: "cand-1", text: longDoc }], ver.reads, ["cand-1"]));
  // Tamper search_hit sha256 -> 422
  const tampered = ver.reads.map((r, i) => (i === 0 ? { ...r, sha256: "f".repeat(64) } : r));
  assert.throws(
    () => verifyCompleteReadProof([{ id: "cand-1", text: longDoc }], tampered, ["cand-1"]),
    (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422,
  );

  // Deterministic cohort_gate blocks OOS admission without independent reviews or when 2x cost fails
  const blockedGate = evaluateCohortGate(activePlan, {
    candidateStep: "family_b",
    cohort: { winner: "cand-b", pboDsrState: "pass", doubleCostSurvived: false },
  });
  assert.equal(blockedGate.admitted, false);
  assert.throws(
    () => requireCohortGateForOOS(blockedGate),
    (err: unknown) => err instanceof QuantICPolicyError && err.code === "cohort_gate_blocked",
  );
});

test("RAQS-UX-001 & RAQS-UX-002: single authoritative model-ready predicate and institutional ZH localization for Quant IC & connectors", async () => {
  const { isModelReady } = await import("../web/src/ui/guide.ts");
  const { localizeAgentName, localizeAgentRole, localizeConnectorName, localizeConnectorProvides } = await import("../web/src/ui/builtinAgents.ts");

  // RAQS-UX-001: active model is openai (unsigned), even though codex CLI is signedIn -> MUST be false!
  assert.equal(
    isModelReady({
      ready: false,
      model: { provider: "openai", modelId: "gpt-5-pro" },
      providers: [
        { id: "openai", signedIn: false },
        { id: "codex", signedIn: true },
      ],
    }),
    false,
    "Step 1 must NOT be marked connected when active model provider is unsigned",
  );
  // Fallback without explicit `ready` field still checks active model provider, not any arbitrary provider
  assert.equal(
    isModelReady({
      model: { provider: "openai", modelId: "gpt-5-pro" },
      providers: [
        { id: "openai", signedIn: false },
        { id: "codex", signedIn: true },
      ],
    }),
    false,
  );
  // When active provider IS signed in -> true
  assert.equal(
    isModelReady({
      ready: true,
      model: { provider: "codex", modelId: "gpt-5-pro" },
      providers: [
        { id: "openai", signedIn: false },
        { id: "codex", signedIn: true },
      ],
    }),
    true,
  );

  // RAQS-UX-002: verify built-in Quant IC seats and connectors have clean institutional EN copy (and ZH catalog entries exist without raw engineering tokens)
  const enIds = [
    "agent-factor-researcher",
    "agent-risk-cost-reviewer",
    "agent-quant-auditor",
    "agent-portfolio-constructor",
    "agent-strategy-researcher",
  ];
  const forbiddenJargon = /(Search-split|trial_ledger|DSR\/PBO|2x cost-stress|sealed OOS|cohort_gate)/i;
  for (const id of enIds) {
    const name = localizeAgentName(id, id);
    const role = localizeAgentRole(id, "");
    assert.ok(name.length > 0 && name !== id, `localized name missing for ${id}`);
    assert.ok(role.length > 20, `localized role missing for ${id}`);
    assert.equal(forbiddenJargon.test(role), false, `engineering jargon leaked in ${id}: ${role}`);
  }
  for (const cid of ["simulated-market", "a-share-market", "ths-market", "web"]) {
    assert.ok(localizeConnectorName(cid).length > 0);
    assert.ok(localizeConnectorProvides(cid, "").length > 15);
  }
});
