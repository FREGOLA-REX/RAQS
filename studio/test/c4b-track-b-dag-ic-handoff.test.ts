/**
 * RAQS-v0.5 Track B adversarial TDD tests:
 * - TDD-R4-ARCH-02: Unified Plan dynamic DAG (2 parallel branches + blind review + 1-step partial revision -> 0 rerun on unaffected branch),
 *   Portage T1 #1-#5 (422 incomplete_original, 409 stale_input, independent reviewer identity, structured attestations/changeRequests/reviewGap
 *   + verbatim review:"quoted", sealed BlindDrafts + preserveOpenReviews()), 4-seat Quant IC hard constraints + deterministic cohort_gate,
 *   and zero retired `evolve` / active `cascade`.
 * - TDD-R4-ARCH-03: Derived read-only HandoffBrief projection, >4,096 Unicode code point immutable Artifact overflow (0 silent truncation),
 *   and bounded AuditProjection export (<= 220 lines, <= 18 KiB UTF-8) with 20/20 RFC 7617 secret redaction probes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  deliver,
  type Plan,
  PlanDoc,
  requireAcceptanceReady,
  requirePlanAdmission,
  ReviewGateError,
  revealBlindDrafts,
  revise,
  sealBlindDraft,
  submitStepReviewAttestation,
  visibleBlindDrafts,
} from "../src/agent/plan.ts";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { MemoryExposureDoc } from "../src/agent/memory.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";
import {
  assertIndependentReviewerIdentity,
  evidenceContentHash,
  IncompleteOriginalError,
  IndependentReviewerError,
  ReadCoverageTracker,
  StaleInputError,
  verifyCandidate,
  verifyCompleteReadProof,
} from "../src/team/adjudication.ts";
import {
  buildQuantICPlanSteps,
  enforceQuantICToolPolicy,
  evaluateCohortGate,
  FACTOR_RESEARCHER,
  hasAdmittedCohortGate,
  PORTFOLIO_CONSTRUCTOR,
  QUANT_AUDITOR,
  QuantICPolicyError,
  recordCohortGateDecision,
  requireCohortGateForOOS,
  RISK_COST_REVIEWER,
} from "../src/agents/quant-ic.ts";
import {
  buildHandoffBrief,
  codePointLength,
  HANDOFF_MAX_CODEPOINTS,
  sha256Text,
  spillOversizedHandoff,
} from "../src/agent/handoff.ts";
import {
  AUDIT_EXPORT_MAX_BYTES,
  AUDIT_EXPORT_MAX_LINES,
  buildAuditProjection,
  redactSecretsRfc7617,
} from "../src/agent/audit-export.ts";

function makePlan(): Plan {
  const created = revise(
    { revision: 0, goal: "Dual-branch factor search with independent IC review", steps: [] },
    "Dual-branch factor search with independent IC review",
    [
      { id: "branch_a", title: "Momentum search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Momentum search receipt" },
      { id: "branch_b", title: "Reversal search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Reversal search receipt" },
      { id: "blind_review", title: "Independent blind review", depends_on: ["branch_a", "branch_b"], assignee: { kind: "agent", agent: QUANT_AUDITOR }, deliverable: "Blind IC attestation" },
      { id: "oos_promote", title: "Gated portfolio OOS evaluation", depends_on: ["blind_review"], assignee: { kind: "agent", agent: PORTFOLIO_CONSTRUCTOR }, deliverable: "OOS evaluation memo" },
    ],
  );
  return { id: "p1", state: "active", ...created.plan };
}

test("TDD-R4-ARCH-02a: Unified Plan dynamic DAG preserves unaffected parallel branch (0 rerun) on 1-step revision", () => {
  const plan = makePlan();
  deliver(plan, "branch_a", "delivered", "Momentum search Sharpe=1.15 net of 2x costs", ["study-mom-1"], [], {
    producerIdentity: { agentId: FACTOR_RESEARCHER, unitConversation: "unit-mom-1" },
  });
  deliver(plan, "branch_b", "delivered", "Reversal search Sharpe=0.92 net of 2x costs", ["study-rev-1"], [], {
    producerIdentity: { agentId: FACTOR_RESEARCHER, unitConversation: "unit-rev-2" },
  });
  const branchBHashBefore = plan.steps.find((s) => s.id === "branch_b")!.delivery!.contentHash!;
  assert.equal(branchBHashBefore.length, 64);

  // Revise ONLY branch_a's deliverable contract; branch_b is untouched
  const revised = revise(
    plan,
    plan.goal,
    [
      { id: "branch_a", title: "Momentum search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Momentum search receipt with 5-day buffer" },
      { id: "branch_b", title: "Reversal search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Reversal search receipt" },
      { id: "blind_review", title: "Independent blind review", depends_on: ["branch_a", "branch_b"], assignee: { kind: "agent", agent: QUANT_AUDITOR }, deliverable: "Blind IC attestation" },
      { id: "oos_promote", title: "Gated portfolio OOS evaluation", depends_on: ["blind_review"], assignee: { kind: "agent", agent: PORTFOLIO_CONSTRUCTOR }, deliverable: "OOS evaluation memo" },
    ],
    ["branch_a"],
  );

  assert.equal(revised.invalidated.includes("branch_a"), true);
  assert.equal(revised.invalidated.includes("branch_b"), false, "unaffected parallel branch MUST have 0 reruns");
  const branchBAfter = revised.plan.steps.find((s) => s.id === "branch_b")!;
  assert.equal(branchBAfter.status, "delivered");
  assert.equal(branchBAfter.delivery?.contentHash, branchBHashBefore);
});

test("TDD-R4-ARCH-02b (Portage T1 #1): Complete read-proof rejects partial page-1 read with 422 incomplete_original", async () => {
  const longText = "HEADER-PAGE-1\n" + "A".repeat(10_500) + "\nTAIL-SECRET-COUNTEREXAMPLE-PAGE-2";
  let turn = 0;
  let sawIncompleteError = false;
  const fakeModels = {
    getModel: () => ({ id: "judge" }),
    completeSimple: async (_m: unknown, ctx: { messages: { role: string; content: unknown; isError?: boolean }[] }) => {
      turn += 1;
      if (turn === 1) {
        // Read ONLY page 1 (offset=0, limit=5000 -> next_offset != null)
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "c1", name: "read_team_evidence", arguments: { entry: "cand-1", offset: 0, limit: 5000 } }],
        };
      }
      if (turn === 2) {
        // Attempt to verify after reading ONLY page 1 -> MUST be rejected with 422 incomplete_original!
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "c2", name: "record_verification", arguments: { status: "verified", reason: "Looks good from page 1." } }],
        };
      }
      const lastErr = ctx.messages.findLast((m) => m.role === "toolResult" && m.isError);
      if (lastErr && JSON.stringify(lastErr.content).includes("422 incomplete_original")) {
        sawIncompleteError = true;
      }
      if (turn === 3) {
        // Now read the remaining pages completely
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "c3", name: "read_team_evidence", arguments: { entry: "cand-1", offset: 5000, limit: 10_000 } }],
        };
      }
      return {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c4", name: "record_verification", arguments: { status: "verified", reason: "Read all pages completely." } }],
      };
    },
  } as unknown as Models;

  const ver = await verifyCandidate(
    fakeModels,
    { provider: "test", modelId: "judge", thinking: "off" },
    { question: "Verify cand-1 completely", producerIdentity: { agentId: FACTOR_RESEARCHER }, reviewerIdentity: { agentId: QUANT_AUDITOR } },
    "cand-1",
    [{ id: "cand-1", text: longText }],
    ["cand-1"],
  );
  assert.equal(sawIncompleteError, true, "adjudication.ts MUST reject page-1-only verification with 422 incomplete_original");
  assert.equal(ver.status, "verified");
  // C4BV4-06 (CODEX-C4B-002): Real verifyCandidate() ReadReceipts MUST pass verifyCompleteReadProof() directly end-to-end!
  assert.equal(ver.reads.length >= 2, true);
  assert.doesNotThrow(() => verifyCompleteReadProof([{ id: "cand-1", text: longText }], ver.reads, ["cand-1"]));
  // Tampering or omitting sha256 on a real verifyCandidate() receipt MUST fail closed with 422 incomplete_original!
  const tamperedReads = ver.reads.map((r, idx) => (idx === 0 ? { ...r, sha256: "0".repeat(64) } : r));
  assert.throws(
    () => verifyCompleteReadProof([{ id: "cand-1", text: longText }], tamperedReads, ["cand-1"]),
    (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
  );
  const missingShaReads = ver.reads.map((r, idx) => (idx === 0 ? { ...r, sha256: undefined as unknown as string } : r));
  assert.throws(
    () => verifyCompleteReadProof([{ id: "cand-1", text: longText }], missingShaReads, ["cand-1"]),
    (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
  );

  // C4BV5-02 (CODEX-C4B-003): Keyword-search-only MUST be rejected symmetrically by BOTH verifyCandidate() AND verifyCompleteReadProof(),
  // while keyword-search + full offset paging MUST pass BOTH end-to-end (and tampering ANY search_hit or page sha256 MUST throw 422)!
  {
    const docText = "Intro paragraph.\nKEYWORD_NEEDLE_42 appears in middle.\n" + "Body ".repeat(1500) + "\nEND_TAIL_MARKER";
    // Case A: keyword-only -> verifyCandidate rejects verified (never returns verified), and reads rejected by verifyCompleteReadProof (422)
    let kwTurn = 0;
    let kwRejectedIncomplete = false;
    const kwOnlyModels = {
      getModel: () => ({ id: "judge" }),
      completeSimple: async (_m: unknown, ctx: { messages: { role: string; content: unknown; isError?: boolean }[] }) => {
        kwTurn += 1;
        if (kwTurn === 1) {
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "kw1", name: "read_team_evidence", arguments: { entry: "cand-kw", keyword: "KEYWORD_NEEDLE_42", context: 0 } }],
          };
        }
        if (kwTurn === 2) {
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "kw2", name: "record_verification", arguments: { status: "verified", reason: "Found needle via keyword only." } }],
          };
        }
        const lastErr = ctx.messages.findLast((m) => m.role === "toolResult" && m.isError);
        if (lastErr && JSON.stringify(lastErr.content).includes("422 incomplete_original")) {
          kwRejectedIncomplete = true;
        }
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "kw3", name: "record_verification", arguments: { status: "inconclusive", gap: "evidence", reason: "Did not read full original." } }],
        };
      },
    } as unknown as Models;

    const kwOnlyVer = await verifyCandidate(
      kwOnlyModels,
      { provider: "test", modelId: "judge", thinking: "off" },
      { question: "Verify cand-kw", producerIdentity: { agentId: FACTOR_RESEARCHER }, reviewerIdentity: { agentId: QUANT_AUDITOR } },
      "cand-kw",
      [{ id: "cand-kw", text: docText }],
      ["cand-kw"],
    );
    assert.equal(kwRejectedIncomplete, true, "keyword-only read MUST be rejected with 422 incomplete_original by verifyCandidate()");
    assert.notEqual(kwOnlyVer.status, "verified", "keyword-only read MUST NEVER return verified");
    assert.ok(kwOnlyVer.reads.length >= 1 && kwOnlyVer.reads[0]!.kind === "search_hit", "keyword search must record real search_hit receipts");
    assert.throws(
      () => verifyCompleteReadProof([{ id: "cand-kw", text: docText }], kwOnlyVer.reads, ["cand-kw"]),
      (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
    );

    // Case B: keyword search + complete offset paging -> BOTH verifyCandidate() AND verifyCompleteReadProof() PASS; tampering search_hit or page sha256 fails 422!
    let comboTurn = 0;
    const comboModels = {
      getModel: () => ({ id: "judge" }),
      completeSimple: async () => {
        comboTurn += 1;
        if (comboTurn === 1) {
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "cb1", name: "read_team_evidence", arguments: { entry: "cand-kw", keyword: "KEYWORD_NEEDLE_42", context: 0 } }],
          };
        }
        if (comboTurn === 2) {
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "cb2", name: "read_team_evidence", arguments: { entry: "cand-kw", offset: 0, limit: 5000 } }],
          };
        }
        if (comboTurn === 3) {
          return {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "cb3", name: "read_team_evidence", arguments: { entry: "cand-kw", offset: 5000, limit: 10_000 } }],
          };
        }
        return {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "cb4", name: "record_verification", arguments: { status: "verified", reason: "Searched needle and read complete original." } }],
        };
      },
    } as unknown as Models;

    const comboVer = await verifyCandidate(
      comboModels,
      { provider: "test", modelId: "judge", thinking: "off" },
      { question: "Verify cand-kw", producerIdentity: { agentId: FACTOR_RESEARCHER }, reviewerIdentity: { agentId: QUANT_AUDITOR } },
      "cand-kw",
      [{ id: "cand-kw", text: docText }],
      ["cand-kw"],
    );
    assert.equal(comboVer.status, "verified");
    assert.ok(comboVer.reads.some((r) => r.kind === "search_hit"));
    assert.ok(comboVer.reads.some((r) => r.kind === "page"));
    assert.doesNotThrow(() => verifyCompleteReadProof([{ id: "cand-kw", text: docText }], comboVer.reads, ["cand-kw"]));
    // Tamper search_hit sha256 -> MUST throw 422 incomplete_original!
    const badSearchHit = comboVer.reads.map((r) => (r.kind === "search_hit" ? { ...r, sha256: "f".repeat(64) } : r));
    assert.throws(
      () => verifyCompleteReadProof([{ id: "cand-kw", text: docText }], badSearchHit, ["cand-kw"]),
      (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
    );
    // Tamper offset page sha256 -> MUST throw 422 incomplete_original!
    const badPageHit = comboVer.reads.map((r, i) => (r.kind === "page" && i === comboVer.reads.findIndex((x) => x.kind === "page") ? { ...r, sha256: "e".repeat(64) } : r));
    assert.throws(
      () => verifyCompleteReadProof([{ id: "cand-kw", text: docText }], badPageHit, ["cand-kw"]),
      (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
    );
  }

  // Also verify Plan attestation rejects incomplete read proof, empty originals/readProofs, AND forged sha256 with 422 incomplete_original (C4BV2-04)
  const plan = makePlan();
  deliver(plan, "branch_a", "delivered", longText, ["art-long-1"], [], {
    producerIdentity: { agentId: FACTOR_RESEARCHER },
  });
  const liveHash = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: liveHash,
        state: "approved",
        originals: [{ id: "art-long-1", text: longText }],
        readProofs: [{ source: "art-long-1", page: { offset: 0, limit: 5000 }, sha256: "abc", offset: 0, endOffset: 5000, total: longText.length, nextOffset: 5000 }],
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "incomplete_original",
  );
  // Empty originals/readProofs on a step with delivered evidence MUST fail closed with 422 incomplete_original
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: liveHash,
        state: "approved",
        originals: [],
        readProofs: [],
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "incomplete_original",
  );
  // Forged sha256 on full-range ReadReceipt MUST fail closed with 422 incomplete_original
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: liveHash,
        state: "approved",
        originals: [{ id: "art-long-1", text: longText }],
        readProofs: [{ source: "art-long-1", page: { offset: 0 }, sha256: "forged-sha", offset: 0, endOffset: longText.length, total: longText.length, nextOffset: null }],
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "incomplete_original",
  );
  // C4BV3-04: Missing (undefined) or empty sha256 on ReadReceipt MUST fail closed with 422 incomplete_original!
  for (const badSha of [undefined as unknown as string, "", "   "]) {
    assert.throws(
      () =>
        verifyCompleteReadProof(
          [{ id: "art-long-1", text: longText }],
          [{ source: "art-long-1", page: { offset: 0 }, sha256: badSha, offset: 0, endOffset: longText.length, total: longText.length, nextOffset: null }],
          ["art-long-1"],
        ),
      (err: unknown) => err instanceof IncompleteOriginalError && err.status === 422 && err.code === "incomplete_original",
    );
    assert.throws(
      () =>
        submitStepReviewAttestation(plan, {
          stepId: "branch_a",
          reviewer: QUANT_AUDITOR,
          reviewerIdentity: { agentId: QUANT_AUDITOR },
          expectedContentHash: liveHash,
          state: "approved",
          originals: [{ id: "art-long-1", text: longText }],
          readProofs: [{ source: "art-long-1", page: { offset: 0 }, sha256: badSha, offset: 0, endOffset: longText.length, total: longText.length, nextOffset: null }],
        }),
      (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "incomplete_original",
    );
  }
  assert.equal(new ReadCoverageTracker().isComplete("missing"), false);
  assert.ok(new IncompleteOriginalError(["x"]).status === 422);
});

test("TDD-R4-ARCH-02c/d/e/f (Portage T1 #2-#5): stale contentHash (409), self-review refused, quoted check, sealed BlindDrafts, preserveOpenReviews", () => {
  const plan = makePlan();
  const originalBody = "Backtest net Sharpe is 1.24 with 2x cost survival confirmed on PIT data.";
  deliver(plan, "branch_a", "delivered", originalBody, ["art-a1"], [], {
    producerIdentity: { agentId: FACTOR_RESEARCHER, unitConversation: "unit-prod-1" },
  });
  const hashV1 = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
  const fullReadProof = [
    { source: "art-a1", page: { offset: 0 }, sha256: evidenceContentHash({ text: originalBody }), offset: 0, endOffset: originalBody.length, total: originalBody.length, nextOffset: null },
  ];

  // T1 #3: Missing reviewer identity -> review_identity_unavailable; Self-review -> independent_reviewer_required
  assert.throws(
    () => assertIndependentReviewerIdentity({ agentId: FACTOR_RESEARCHER }, {}),
    (err: unknown) => err instanceof IndependentReviewerError && err.code === "review_identity_unavailable",
  );
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: FACTOR_RESEARCHER,
        reviewerIdentity: { agentId: FACTOR_RESEARCHER },
        expectedContentHash: hashV1,
        state: "approved",
        originals: [{ id: "art-a1", text: originalBody }],
        readProofs: fullReadProof,
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 403 && err.code === "independent_reviewer_required",
  );

  // T1 #2: Stale contentHash -> 409 stale_input
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: "0".repeat(64),
        state: "approved",
        originals: [{ id: "art-a1", text: originalBody }],
        readProofs: fullReadProof,
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 409 && err.code === "stale_input",
  );
  assert.equal(new StaleInputError("stale").status, 409);

  // T1 #4: review:"quoted" rejects fabricated quote; accepts verbatim quote
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "branch_a",
        reviewer: QUANT_AUDITOR,
        reviewerIdentity: { agentId: QUANT_AUDITOR },
        expectedContentHash: hashV1,
        state: "approved",
        reviewMode: "quoted",
        quotedCitations: [{ sourceId: "art-a1", quote: "FABRICATED QUOTE NOT IN ORIGINAL" }],
        originals: [{ id: "art-a1", text: originalBody }],
        readProofs: fullReadProof,
      }),
    (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "unverified_quote",
  );

  // T1 #5: Sealed BlindDrafts isolated before reveal; revealed once all reviewers commit
  const sealA = sealBlindDraft(plan, {
    stepId: "branch_a",
    reviewer: RISK_COST_REVIEWER,
    reviewerIdentity: { agentId: RISK_COST_REVIEWER },
    expectedContentHash: hashV1,
    draftPayload: "Risk blind draft: 2x cost decay is 18%, acceptable.",
  });
  // Before reveal, QUANT_AUDITOR MUST NOT see RISK_COST_REVIEWER's payload!
  const beforeReveal = visibleBlindDrafts(plan, "branch_a", QUANT_AUDITOR);
  assert.equal(beforeReveal.length, 1);
  assert.equal(beforeReveal[0]!.sealed, true);
  assert.equal(beforeReveal[0]!.payload, undefined, "peer blind draft MUST be hidden before reveal");
  // Trying to reveal before QUANT_AUDITOR commits fails with 409 blind_draft_sealed
  assert.throws(
    () => revealBlindDrafts(plan, "branch_a", [RISK_COST_REVIEWER, QUANT_AUDITOR]),
    (err: unknown) => err instanceof ReviewGateError && err.status === 409 && err.code === "blind_draft_sealed",
  );
  // Commit QUANT_AUDITOR blind draft, then reveal succeeds for both
  sealBlindDraft(plan, {
    stepId: "branch_a",
    reviewer: QUANT_AUDITOR,
    reviewerIdentity: { agentId: QUANT_AUDITOR },
    expectedContentHash: hashV1,
    draftPayload: "Auditor blind draft: PIT verified, trial_ledger complete.",
  });
  const revealed = revealBlindDrafts(plan, "branch_a", [RISK_COST_REVIEWER, QUANT_AUDITOR]);
  assert.equal(revealed.length, 2);
  assert.equal(revealed.find((r) => r.reviewer === RISK_COST_REVIEWER)?.commitHash, sealA.commitHash);
  assert.equal(visibleBlindDrafts(plan, "branch_a", QUANT_AUDITOR).every((d) => !d.sealed && Boolean(d.payload)), true);

  // T1 #4 + #5: Open blocking ChangeRequest blocks downstream admission & acceptance, AND survives secondary plan revision!
  submitStepReviewAttestation(plan, {
    stepId: "branch_a",
    reviewer: QUANT_AUDITOR,
    reviewerIdentity: { agentId: QUANT_AUDITOR },
    expectedContentHash: hashV1,
    state: "needs_changes",
    reviewMode: "quoted",
    quotedCitations: [{ sourceId: "art-a1", quote: "2x cost survival confirmed" }],
    changeRequests: [{ summary: "Missing turnover concentration disclosure", severity: "blocking" }],
    originals: [{ id: "art-a1", text: originalBody }],
    readProofs: fullReadProof,
  });

  const downstreamStep = plan.steps.find((s) => s.id === "blind_review")!;
  assert.throws(
    () => requirePlanAdmission(plan, downstreamStep, "auto"),
    (err: unknown) => err instanceof ReviewGateError && err.code === "open_review_unresolved",
  );

  // Secondary plan revision modifies branch_a -> preserveOpenReviews MUST keep unresolved ChangeRequest!
  const rev2 = revise(
    plan,
    plan.goal,
    [
      { id: "branch_a", title: "Momentum search branch v2", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Momentum search receipt v2" },
      { id: "branch_b", title: "Reversal search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Reversal search receipt" },
      { id: "blind_review", title: "Independent blind review", depends_on: ["branch_a", "branch_b"], assignee: { kind: "agent", agent: QUANT_AUDITOR }, deliverable: "Blind IC attestation" },
    ],
    ["branch_a"],
  );
  const survivingCRs = rev2.plan.steps.find((s) => s.id === "branch_a")!.changeRequests ?? [];
  assert.equal(survivingCRs.filter((cr) => cr.status === "open").length, 1, "secondary revision MUST NOT drop open changeRequests");

  // Even dropping branch_a hoists its unresolved ChangeRequest onto plan.openChangeRequests so acceptance stays blocked!
  const rev3 = revise(
    rev2.plan,
    rev2.plan.goal,
    [{ id: "branch_b", title: "Reversal search branch", assignee: { kind: "agent", agent: FACTOR_RESEARCHER }, deliverable: "Reversal search receipt" }],
    [],
    ["branch_a", "blind_review"],
  );
  assert.equal((rev3.plan.openChangeRequests ?? []).filter((cr) => cr.status === "open").length, 1);
  const planRev3: Plan = { id: "p1", state: "active", ...rev3.plan };
  deliver(planRev3, "branch_b", "delivered", "Reversal done", ["art-b1"]);
  assert.throws(
    () => requireAcceptanceReady(planRev3, planRev3.revision, false),
    (err: unknown) => err instanceof ReviewGateError && err.code === "open_review_unresolved",
  );
});

test("TDD-R4-ARCH-02g: 4-seat Quant IC hard constraints, real RAQS tool policy, and persisted cohort_gate (C4BV2-02)", () => {
  // 1) Factor Researcher strictly forbidden from real sealed OOS tools (`study_evaluate`, `improvement_run`, `strategy_save`), allowed search-split `backtest_run`
  for (const oosTool of ["study_evaluate", "improvement_run", "strategy_save"]) {
    assert.throws(
      () => enforceQuantICToolPolicy(FACTOR_RESEARCHER, oosTool),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "quant_ic_oos_forbidden",
    );
  }
  assert.doesNotThrow(() => enforceQuantICToolPolicy(FACTOR_RESEARCHER, "backtest_run"));
  // Read-only reviewers forbidden from ALL research write/execution tools
  for (const writeTool of ["study_evaluate", "backtest_run", "study_draft", "factor_custom", "assets_propose"]) {
    assert.throws(
      () => enforceQuantICToolPolicy(QUANT_AUDITOR, writeTool),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "quant_ic_readonly_reviewer",
    );
    assert.throws(
      () => enforceQuantICToolPolicy(RISK_COST_REVIEWER, writeTool),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "quant_ic_readonly_reviewer",
    );
  }
  // Portfolio Constructor fails CLOSED (403 cohort_gate_blocked) without a live persisted admitted cohort_gate!
  assert.throws(
    () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate"),
    (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
  );
  const icSteps = buildQuantICPlanSteps();
  assert.equal(icSteps.length, 6);
  const cohortStep = icSteps.find((s) => s.id === "ic_cohort_gate");
  const oosStep = icSteps.find((s) => s.id === "portfolio_oos_promotion");
  assert.ok(cohortStep && cohortStep.assignee?.kind === "self", "Coordinator owns explicit ic_cohort_gate step");
  assert.ok(oosStep && oosStep.depends_on?.includes("ic_cohort_gate"), "Portfolio OOS step depends on ic_cohort_gate");

  // 2) Build IC plan & verify partial delivery NEVER passes cohort_gate
  const plan = makePlan();
  const body = "PIT search split complete: 2x cost Sharpe 1.18, DSR_active=0.96, PBO=0.12.";
  deliver(plan, "branch_a", "partial", body, ["art-ic-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
  const gatePartial = evaluateCohortGate(plan, {
    candidateStep: "branch_a",
    cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
  });
  assert.equal(gatePartial.admitted, false);
  assert.ok(gatePartial.reasons.some((r) => r.includes("candidate_not_delivered")));

  // Deliver cleanly with real contentHash & genuine SHA-256 read proof
  deliver(plan, "branch_a", "delivered", body, ["art-ic-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
  const digest = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
  const readProof = [{ source: "art-ic-1", page: { offset: 0 }, sha256: evidenceContentHash({ text: body }), offset: 0, endOffset: body.length, total: body.length, nextOffset: null }];

  // Missing Risk & Auditor attestations -> cohort_gate blocks OOS
  const gateMissing = evaluateCohortGate(plan, {
    candidateStep: "branch_a",
    cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
  });
  assert.equal(gateMissing.admitted, false);
  assert.throws(
    () => requireCohortGateForOOS(gateMissing),
    (err: unknown) => err instanceof QuantICPolicyError && err.code === "cohort_gate_blocked",
  );

  // Risk approves, Auditor raises `gap` -> STILL hard-blocks OOS!
  submitStepReviewAttestation(plan, {
    stepId: "branch_a",
    reviewer: RISK_COST_REVIEWER,
    reviewerIdentity: { agentId: RISK_COST_REVIEWER },
    expectedContentHash: digest,
    state: "approved",
    originals: [{ id: "art-ic-1", text: body }],
    readProofs: readProof,
  });
  submitStepReviewAttestation(plan, {
    stepId: "branch_a",
    reviewer: QUANT_AUDITOR,
    reviewerIdentity: { agentId: QUANT_AUDITOR },
    expectedContentHash: digest,
    state: "gap",
    reviewGap: { kind: "evidence", reason: "M_holdout ledger missing" },
    originals: [{ id: "art-ic-1", text: body }],
    readProofs: readProof,
  });
  const gateGap = evaluateCohortGate(plan, {
    candidateStep: "branch_a",
    cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
  });
  assert.equal(gateGap.admitted, false);
  assert.ok(gateGap.reasons.some((r) => r.includes("review_gap_blocking")));

  // Auditor approves current digest, but cohort PBO/DSR verdict is "overfit" -> STILL blocked!
  submitStepReviewAttestation(plan, {
    stepId: "branch_a",
    reviewer: QUANT_AUDITOR,
    reviewerIdentity: { agentId: QUANT_AUDITOR },
    expectedContentHash: digest,
    state: "approved",
    originals: [{ id: "art-ic-1", text: body }],
    readProofs: readProof,
  });
  const gateOverfit = evaluateCohortGate(plan, {
    candidateStep: "branch_a",
    cohort: { winner: "cand-1", pboDsrState: "overfit", doubleCostSurvived: true },
  });
  assert.equal(gateOverfit.admitted, false);

  // C4BV4-05 (CODEX-C4B-001): Omitting or passing empty studyId MUST fail closed inside evaluateCohortGate AND requireCohortGateForOOS!
  for (const badStudy of [undefined, "", "   "]) {
    const gateNoStudy = evaluateCohortGate(plan, {
      candidateStep: "branch_a",
      ...(badStudy !== undefined ? { studyId: badStudy } : {}),
      cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
    });
    assert.equal(gateNoStudy.admitted, false, `evaluateCohortGate MUST reject studyId=${JSON.stringify(badStudy)}`);
    assert.ok(gateNoStudy.reasons.some((r) => r.includes("missing_study_id")));
    assert.throws(
      () => requireCohortGateForOOS(gateNoStudy),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
  }

  // Cohort passes + 2x cost survived + Risk & Auditor both approved exact candidateDigest + explicit studyId -> ADMITTED & persisted unlocks PORTFOLIO_CONSTRUCTOR!
  const gatePass = evaluateCohortGate(plan, {
    candidateStep: "branch_a",
    studyId: "study-oos-1",
    cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
  });
  assert.equal(gatePass.admitted, true);
  assert.doesNotThrow(() => requireCohortGateForOOS(gatePass));
  recordCohortGateDecision(plan, gatePass);
  assert.doesNotThrow(() => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-oos-1" }));
  // Re-delivering branch_a changes candidateDigest -> stale persisted cohort_gate immediately re-blocks OOS!
  deliver(plan, "branch_a", "delivered", body + " (mutated)", ["art-ic-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
  assert.throws(
    () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-oos-1" }),
    (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
  );
});

test("TDD-R4-ARCH-02h: Zero retired `evolve` references in production code/i18n and `cascade` present in EN & ZH", () => {
  const studioRoot = resolve(import.meta.dirname, "..");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry)) {
        const txt = readFileSync(full, "utf8");
        if (/\bevolve\s*:|["']evolve["']/.test(txt)) offenders.push(full);
      }
    }
  };
  walk(join(studioRoot, "src"));
  walk(join(studioRoot, "web", "src"));
  assert.deepEqual(offenders, [], `Retired evolve references remain: ${offenders.join(", ")}`);

  const convI18n = readFileSync(join(studioRoot, "web", "src", "i18n", "conversation.ts"), "utf8");
  assert.match(convI18n, /cascade:\s*"Cascade"/);
  assert.match(convI18n, /cascade:\s*"级联递进"/);
});

test("TDD-R4-ARCH-03a: Read-only HandoffBrief projection and >4,096 Unicode code point immutable Artifact overflow", async () => {
  const plan = makePlan();
  deliver(plan, "branch_a", "delivered", "Branch A complete", ["art-a1"]);
  const brief = buildHandoffBrief(plan, {
    constraints: [
      { id: "c-cost", text: "Use 10 bps fee", sourceRef: "m1@v1", revision: 1, superseded: true },
      { id: "c-cost", text: "Use 3 bps fee + 10 bps stamp duty", sourceRef: "m1@v2", revision: 2 },
      { id: "c-old", text: "Withdrawn constraint", sourceRef: "m2@v1", revision: 1, retracted: true },
    ],
  });
  assert.equal(Object.isFrozen(brief), true);
  assert.deepEqual(brief.constraints, [{ id: "c-cost", text: "Use 3 bps fee + 10 bps stamp duty", sourceRef: "m1@v2" }]);
  assert.equal(brief.deliveries.length, 1);
  assert.equal(brief.deliveries[0]!.contentHash.length, 64);

  // Exact Unicode code point counting with CJK + astral emoji (each 🚀 is 2 UTF-16 code units but 1 Unicode code point!)
  const exactly4096 = "🚀".repeat(HANDOFF_MAX_CODEPOINTS);
  assert.equal(exactly4096.length, HANDOFF_MAX_CODEPOINTS * 2);
  assert.equal(codePointLength(exactly4096), HANDOFF_MAX_CODEPOINTS);

  const persisted = new Map<string, string>();
  const inline = await spillOversizedHandoff(exactly4096, (content, meta) => {
    const h = `art-spill-${meta.sha256.slice(0, 12)}`;
    persisted.set(h, content);
    return h;
  });
  assert.equal(inline.spilled, false);
  assert.equal(persisted.size, 0);

  const over4097 = "🚀".repeat(HANDOFF_MAX_CODEPOINTS) + "中";
  assert.equal(codePointLength(over4097), HANDOFF_MAX_CODEPOINTS + 1);
  const spilled = await spillOversizedHandoff(over4097, (content, meta) => {
    const h = `art-spill-${meta.sha256.slice(0, 12)}`;
    persisted.set(h, content);
    return h;
  });
  assert.equal(spilled.spilled, true);
  assert.equal(spilled.codePoints, HANDOFF_MAX_CODEPOINTS + 1);
  assert.equal(persisted.get(spilled.handle), over4097, "full content MUST be preserved verbatim without silent truncation");
});

test("TDD-R4-ARCH-03b: Bounded AuditProjection (<= 220 lines, <= 18 KiB) + 20/20 RFC 7617 secret redaction probes", () => {
  // 20 RFC 7617 probes: 10 positive secret probes + 10 negative English prose probes
  const positiveProbes: [string, string][] = [
    ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["Authorization: Basic YWRtaW46c2VjcmV0MTIz", "YWRtaW46c2VjcmV0MTIz"],
    ["Header Basic dXNlcjpwYXNz ok", "dXNlcjpwYXNz"],
    ["Cred Basic c2VjcmV0OnBhc3M= sent", "c2VjcmV0OnBhc3M="],
    ["Cred Basic Zm9vOmJhcg== sent", "Zm9vOmJhcg=="],
    ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", "eyJhbGciOiJIUzI1NiJ9"],
    ["Bearer live_secret_token_987654321", "live_secret_token_987654321"],
    ["Key sk-live-abcdef1234567890xyz", "sk-live-abcdef1234567890xyz"],
    [`PAT ${"ghp" + "_1234567890abcdef1234567890"}`, "ghp" + "_1234567890abcdef1234567890"],
    ["config api_key=super_secret_val_42 password=myPass99", "super_secret_val_42"],
    ['Authorization: Digest username="Mufasa", realm="test", response="6629fae49393a05397450978507c4ef1"', "6629fae49393a05397450978507c4ef1"],
    ['password="TopSecret123" api_key=\'sk_live_987654\'', "TopSecret123"],
    ['{"password":"JsonSecret99","api_key":"json_key_777","access_token":"tok_abc_888"}', "JsonSecret99"],
    ["Proxy https://alice:SuperPass@proxy.internal/api ready", "SuperPass"],
  ];
  for (const [sample, secret] of positiveProbes) {
    const redacted = redactSecretsRfc7617(sample);
    assert.equal(redacted.includes(secret), false, `Positive probe leaked secret: ${sample} -> ${redacted}`);
    assert.equal(redacted.includes("[REDACTED]"), true, `Positive probe missing [REDACTED]: ${sample}`);
  }

  const negativeProbes: string[] = [
    "Basic validation.",
    "Basic TypeScript check passed.",
    "Basic JavaScript/TypeScript check",
    "Basic read/write check",
    "Basic verification passed.",
    "Basic configuration note",
    "Basic authentication concept",
    "Basic input/output pipeline",
    "Basic backtest report",
    "Basic sharpe ratio check",
  ];
  for (const prose of negativeProbes) {
    assert.equal(redactSecretsRfc7617(prose), prose, `Negative prose probe falsely redacted: ${prose}`);
  }

  // Huge plan -> bounded strictly to <= 220 lines AND <= 18 KiB UTF-8, with secrets redacted
  const hugePlan = makePlan();
  deliver(
    hugePlan,
    "branch_a",
    "delivered",
    "Basic validation. Authorization: Basic dXNlcjpwYXNz " + "Long line content ".repeat(15),
    ["art-huge-1"],
  );
  const notes = Array.from({ length: 300 }, (_, i) => `Note ${i}: Basic TypeScript check passed. Bearer token_secret_${i}_abcdef1234 ${"x".repeat(80)}`);
  const proj = buildAuditProjection(hugePlan, { icMemoNotes: notes });
  assert.ok(proj.lines <= AUDIT_EXPORT_MAX_LINES, `Exceeded line cap: ${proj.lines}`);
  assert.ok(proj.bytes <= AUDIT_EXPORT_MAX_BYTES, `Exceeded byte cap: ${proj.bytes}`);
  assert.equal(proj.truncated, true);
  assert.equal(proj.markdown.includes("dXNlcjpwYXNz"), false);
  assert.equal(proj.markdown.includes("token_secret_"), false);
  assert.equal(proj.markdown.includes("Basic validation."), true);
  assert.equal(proj.markdown.includes("Basic TypeScript check passed."), true);
});

test("C4BV2-02/05/09 live HTTP integration: boot-mounted Quant IC, persisted cohort-gate, scrubbed & spilled handoff-brief/audit-export, and finite ?snapshot=1 JSON", async () => {
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(() => say("Ready.")), "c4b-v2-gateway");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    // 1) C4BV2-02: All 4 Quant IC built-in seats are mounted automatically at Studio boot
    const rosterIds = new Set((await studio.roster.list()).map((r) => r.id));
    for (const icId of [FACTOR_RESEARCHER, RISK_COST_REVIEWER, QUANT_AUDITOR, PORTFOLIO_CONSTRUCTOR]) {
      assert.equal(rosterIds.has(icId), true, `Quant IC seat ${icId} must be mounted at Studio boot`);
    }

    const session = (await fetch(`${base}/api/session`).then((r) => r.json())) as { token: string };
    const headers = { "content-type": "application/json", "x-raqs-token": session.token };

    const conv = await studio.conversations.create("IC & Snapshot Test");
    const cid = conversationId(conv.id)!;
    await studio.conversations.send(conv.id, "Evaluate PIT momentum candidate.", {
      view: { page: "resource", params: { id: "res-pit-1" } },
    });
    await studio.harness.waitForIdle(BG);

    // 2) C4BV2-09: GET /api/conversations/:id/events?snapshot=1 returns finite 200 application/json immediately
    const snapRes = await fetch(`${base}/api/conversations/${conv.id}/events?snapshot=1`);
    assert.equal(snapRes.status, 200);
    assert.match(snapRes.headers.get("content-type") ?? "", /application\/json/);
    const snapBody = (await snapRes.json()) as { entries: { id: number; view?: { page: string; params: Record<string, string> } }[] };
    assert.equal(Array.isArray(snapBody.entries), true);
    assert.equal(snapBody.entries.some((e) => e.view?.page === "resource" && e.view.params?.id === "res-pit-1"), true);

    // 3) C4BV2-02: POST /cohort-gate persists admitted gate on PlanDoc and gates PORTFOLIO_CONSTRUCTOR
    const plan = makePlan();
    const deliveryBody = "PIT candidate verified. Withdrawn clue: SECRET_MEMORY_ALPHA_42.";
    deliver(plan, "branch_a", "delivered", deliveryBody, ["art-ic-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    const digest = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    const readProof = [{ source: "art-ic-1", page: { offset: 0 }, sha256: evidenceContentHash({ text: deliveryBody }), offset: 0, endOffset: deliveryBody.length, total: deliveryBody.length, nextOffset: null }];
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: RISK_COST_REVIEWER, reviewerIdentity: { agentId: RISK_COST_REVIEWER },
      expectedContentHash: digest, state: "approved", originals: [{ id: "art-ic-1", text: deliveryBody }], readProofs: readProof,
    });
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: QUANT_AUDITOR, reviewerIdentity: { agentId: QUANT_AUDITOR },
      expectedContentHash: digest, state: "approved", originals: [{ id: "art-ic-1", text: deliveryBody }], readProofs: readProof,
    });
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, cid);
      doc.plans[plan.id] = plan;
      doc.order = [plan.id];
      doc.next = 2;
    }, BG);

    // C4BV4-05 (CODEX-C4B-001): HTTP POST /cohort-gate with enforce:true and omitted study_id MUST fail closed 403!
    const gateNoStudyRes = await fetch(`${base}/api/conversations/${conv.id}/plans/${plan.id}/cohort-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ candidate_step: "branch_a", winner: "cand-1", pbo_dsr_state: "pass", double_cost_survived: true, enforce: true }),
    });
    assert.equal(gateNoStudyRes.status, 403, "HTTP /cohort-gate enforce:true without study_id MUST fail closed 403");

    const gateRes = await fetch(`${base}/api/conversations/${conv.id}/plans/${plan.id}/cohort-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ candidate_step: "branch_a", winner: "cand-1", pbo_dsr_state: "pass", double_cost_survived: true, study_id: "study-1", enforce: true }),
    });
    assert.equal(gateRes.status, 200);
    const livePlan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans[plan.id]!;
    assert.equal(livePlan.cohortGates?.branch_a?.admitted, true);
    assert.doesNotThrow(() => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [livePlan], studyId: "study-1" }));

    // 4) C4BV2-05: Withdrawn memory scrubbed from BOTH /handoff-brief and /audit-export
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, cid);
      exp.forgotten = ["m-secret-1"];
      exp.known["m-secret-1"] = { id: "m-secret-1", text: "SECRET_MEMORY_ALPHA_42", headline: "secret clue" };
    }, BG);
    const briefRes = (await fetch(`${base}/api/conversations/${conv.id}/plans/${plan.id}/handoff-brief`).then((r) => r.json())) as Record<string, unknown>;
    assert.equal(JSON.stringify(briefRes).includes("SECRET_MEMORY_ALPHA_42"), false, "/handoff-brief MUST scrub withdrawn memory");
    const auditRes = (await fetch(`${base}/api/conversations/${conv.id}/plans/${plan.id}/audit-export`).then((r) => r.json())) as { markdown: string };
    assert.equal(auditRes.markdown.includes("SECRET_MEMORY_ALPHA_42"), false, "/audit-export MUST scrub withdrawn memory");

    // 5) C4BV2-05: Oversized >4,096 codepoint handoff-brief spills to immutable artifact WITHOUT returning inline brief body
    const hugePlan = makePlan();
    deliver(hugePlan, "branch_a", "delivered", "中".repeat(4500), ["art-huge-spill"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    hugePlan.id = "p2";
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, cid);
      doc.plans.p2 = hugePlan;
      doc.order.push("p2");
      doc.next = 3;
    }, BG);
    const spilledRes = (await fetch(`${base}/api/conversations/${conv.id}/plans/p2/handoff-brief`).then((r) => r.json())) as { spilled: boolean; brief?: unknown; readUrl?: string; payload: { spilled: boolean; handle: string; sha256: string; codePoints: number } };
    assert.equal(spilledRes.spilled, true);
    assert.equal(spilledRes.brief, undefined, "spilled /handoff-brief MUST NOT echo oversized inline brief");
    assert.equal(spilledRes.payload.spilled, true);
    assert.match(spilledRes.payload.handle, /^artifact:[0-9a-f]{64}$/);
    assert.ok(spilledRes.readUrl, "spilled /handoff-brief MUST return an authenticated readUrl");

    // 6) C4BV3-02: Authenticated, permission- & redaction-checked HTTP readback of spilled handoff artifact
    const unauthArtifact = await fetch(`${base}${spilledRes.readUrl}`);
    assert.equal(unauthArtifact.status, 403, "unauthenticated GET /handoff-artifacts/:handle MUST fail closed 403");

    const authArtifactRes = await fetch(`${base}${spilledRes.readUrl}`, { headers: { "x-raqs-token": session.token } });
    assert.equal(authArtifactRes.status, 200);
    const authArtifact = (await authArtifactRes.json()) as { handle: string; sha256: string; content: string; codePoints: number };
    assert.equal(authArtifact.handle, spilledRes.payload.handle);
    assert.equal(authArtifact.sha256, spilledRes.payload.sha256);
    assert.equal(sha256Text(authArtifact.content), spilledRes.payload.sha256, "readback content MUST match spilled sha256 byte-for-byte");
    assert.equal(authArtifact.codePoints, spilledRes.payload.codePoints);
    assert.equal(JSON.parse(authArtifact.content).planId, "p2");

    // Cross-conversation access MUST fail closed 403!
    const otherConv = await studio.conversations.create("Other Conversation");
    const otherCid = conversationId(otherConv.id)!;
    const otherPlan = makePlan();
    otherPlan.id = "p2";
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, otherCid);
      doc.plans.p2 = otherPlan;
      doc.order = ["p2"];
      doc.next = 2;
    }, BG);
    const crossConvRes = await fetch(
      `${base}/api/conversations/${otherConv.id}/plans/p2/handoff-artifacts/${encodeURIComponent(spilledRes.payload.handle)}`,
      { headers: { "x-raqs-token": session.token } },
    );
    assert.equal(crossConvRes.status, 403, "cross-conversation artifact read MUST fail closed 403");

    // Post-withdrawal redaction: adding a withdrawn memory matching p2 invalidates the old unredacted handle!
    const p2Secret = "WITHDRAWN_SPILL_SECRET_999";
    await studio.harness.commit(async (tx) => {
      const doc = await tx.doc(PlanDoc, cid);
      doc.plans.p2!.goal = `Goal with ${p2Secret}`;
    }, BG);
    const preWithdrawBrief = (await fetch(`${base}/api/conversations/${conv.id}/plans/p2/handoff-brief`).then((r) => r.json())) as { readUrl: string; payload: { handle: string } };
    const preRead = await fetch(`${base}${preWithdrawBrief.readUrl}`, { headers: { "x-raqs-token": session.token } });
    assert.equal(preRead.status, 200);
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, cid);
      exp.forgotten = [...exp.forgotten, "m-spill-secret"];
      exp.known["m-spill-secret"] = { id: "m-spill-secret", text: p2Secret, headline: "spill secret" };
    }, BG);
    const staleSecretRead = await fetch(`${base}${preWithdrawBrief.readUrl}`, { headers: { "x-raqs-token": session.token } });
    assert.equal(staleSecretRead.status, 403, "pre-withdrawal unredacted spill handle MUST fail closed 403 after withdrawal");
    const postWithdrawBrief = (await fetch(`${base}/api/conversations/${conv.id}/plans/p2/handoff-brief`).then((r) => r.json())) as { readUrl: string; payload: { sha256: string } };
    const postRead = (await fetch(`${base}${postWithdrawBrief.readUrl}`, { headers: { "x-raqs-token": session.token } }).then((r) => r.json())) as { content: string; sha256: string };
    assert.equal(sha256Text(postRead.content), postWithdrawBrief.payload.sha256);
    assert.equal(postRead.content.includes(p2Secret), false, "post-withdrawal spill artifact MUST omit withdrawn secret");
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

test("C4BV3-01 adversarial proofs: attack2A post-gate revocation, attack2B cross-study wildcard, attack2C workspace wildcard, attack2D live plan_review spoofing & self-cohort-gate", async () => {
  // === attack2A: Post-gate needs_changes & gap revoke persisted cohort_gate + defense-in-depth inside hasAdmittedCohortGate ===
  const buildAdmittedPlan = () => {
    const plan = makePlan();
    const body = "PIT search split complete: 2x cost Sharpe 1.21, DSR=0.97.";
    deliver(plan, "branch_a", "delivered", body, ["art-rev-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    const digest = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    const readProof = [{ source: "art-rev-1", page: { offset: 0 }, sha256: evidenceContentHash({ text: body }), offset: 0, endOffset: body.length, total: body.length, nextOffset: null }];
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: RISK_COST_REVIEWER, reviewerIdentity: { agentId: RISK_COST_REVIEWER },
      expectedContentHash: digest, state: "approved", originals: [{ id: "art-rev-1", text: body }], readProofs: readProof,
    });
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: QUANT_AUDITOR, reviewerIdentity: { agentId: QUANT_AUDITOR },
      expectedContentHash: digest, state: "approved", originals: [{ id: "art-rev-1", text: body }], readProofs: readProof,
    });
    const gate = evaluateCohortGate(plan, {
      candidateStep: "branch_a",
      studyId: "study-A",
      cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
    });
    assert.equal(gate.admitted, true);
    recordCohortGateDecision(plan, gate);
    return { plan, body, digest, readProof, gate };
  };

  // attack2A-1: post-gate needs_changes revokes cohortGates[step] AND blocks PORTFOLIO_CONSTRUCTOR
  {
    const { plan, body, digest, readProof, gate } = buildAdmittedPlan();
    assert.doesNotThrow(() => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-A" }));
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: QUANT_AUDITOR, reviewerIdentity: { agentId: QUANT_AUDITOR },
      expectedContentHash: digest, state: "needs_changes",
      changeRequests: [{ summary: "Late PIT mismatch discovered", severity: "blocking" }],
      originals: [{ id: "art-rev-1", text: body }], readProofs: readProof,
    });
    assert.equal(plan.cohortGates?.branch_a, undefined, "needs_changes MUST delete persisted cohortGates[branch_a]");
    assert.throws(
      () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-A" }),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
    // Defense-in-depth: even if stale persisted decision is forcibly restored, hasAdmittedCohortGate MUST STILL reject!
    recordCohortGateDecision(plan, gate);
    assert.equal(hasAdmittedCohortGate([plan], "study-A"), false, "hasAdmittedCohortGate MUST re-verify live CRs & latest attestations");
  }

  // attack2A-2: post-gate gap revokes cohortGates[step] AND blocks PORTFOLIO_CONSTRUCTOR
  {
    const { plan, body, digest, readProof, gate } = buildAdmittedPlan();
    submitStepReviewAttestation(plan, {
      stepId: "branch_a", reviewer: RISK_COST_REVIEWER, reviewerIdentity: { agentId: RISK_COST_REVIEWER },
      expectedContentHash: digest, state: "gap",
      reviewGap: { kind: "evidence", reason: "Slippage curve missing" },
      originals: [{ id: "art-rev-1", text: body }], readProofs: readProof,
    });
    assert.equal(plan.cohortGates?.branch_a, undefined, "gap MUST delete persisted cohortGates[branch_a]");
    assert.throws(
      () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-A" }),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
    recordCohortGateDecision(plan, gate);
    assert.equal(hasAdmittedCohortGate([plan], "study-A"), false, "hasAdmittedCohortGate MUST reject when step.reviewGap is present");
  }

  // === attack2B: Unrelated study_id AND unbound decision.studyId === undefined MUST NEVER wildcard study_evaluate ===
  {
    const { plan } = buildAdmittedPlan();
    assert.throws(
      () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-UNRELATED" }),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
    const unboundGate = evaluateCohortGate(plan, {
      candidateStep: "branch_a",
      cohort: { winner: "cand-1", pboDsrState: "pass", doubleCostSurvived: true },
    });
    assert.equal(unboundGate.admitted, false, "evaluateCohortGate without studyId MUST return admitted=false (C4BV4-05)");
    assert.throws(
      () => requireCohortGateForOOS(unboundGate),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
    // Even if a forged unbound admitted decision is injected directly onto plan.cohortGates, hasAdmittedCohortGate MUST still reject!
    plan.cohortGates = {
      branch_a: {
        admitted: true,
        planId: plan.id,
        candidateStep: "branch_a",
        candidateDigest: plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!,
        reasons: [],
        decidedAt: Date.now(),
      },
    };
    assert.throws(
      () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, "study_evaluate", { plans: [plan], studyId: "study-UNRELATED" }),
      (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
    );
  }

  // === attack2C: Workspace strategy_save / improvement_run with studyId === undefined MUST fail closed ===
  {
    const { plan } = buildAdmittedPlan();
    for (const tool of ["strategy_save", "improvement_run", "study_evaluate"]) {
      assert.throws(
        () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, tool, { plans: [plan], studyId: undefined }),
        (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
      );
    }
    plan.cohortGates = {
      branch_a: {
        admitted: true,
        planId: plan.id,
        candidateStep: "branch_a",
        candidateDigest: plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!,
        reasons: [],
        decidedAt: Date.now(),
      },
    };
    for (const tool of ["strategy_save", "improvement_run", "study_evaluate"]) {
      assert.throws(
        () => enforceQuantICToolPolicy(PORTFOLIO_CONSTRUCTOR, tool, { plans: [plan], studyId: undefined }),
        (err: unknown) => err instanceof QuantICPolicyError && err.status === 403 && err.code === "cohort_gate_blocked",
      );
    }
  }

  // === attack2D: Live plan_review tool execution — agent-factor-researcher spoofing Risk/Auditor & self-declaring cohort_gate ===
  const fixture = await startEngine();
  let turn = 0;
  const toolErrors: string[] = [];
  const originalBody = "Search split receipt for attack2D.";
  let liveDigest = "";
  let validReadProof: { source: string; page: { offset: number }; sha256: string; offset: number; endOffset: number; total: number; nextOffset: null }[] = [];
  const studio = await openStudio(
    fixture,
    scriptedModels(({ messages }) => {
      for (const m of messages) {
        if (m.role === "toolResult" && m.isError) {
          const t = JSON.stringify(m.content);
          if (!toolErrors.includes(t)) toolErrors.push(t);
        }
      }
      turn += 1;
      if (turn === 1) {
        // Attempt 1: Spoof RISK_COST_REVIEWER attestation via args.reviewer
        return call("plan_review", {
          plan: "p1", step: "branch_a", action: "attest",
          reviewer: RISK_COST_REVIEWER, reviewer_identity: { agentId: RISK_COST_REVIEWER },
          content_hash: liveDigest, state: "approved",
          originals: [{ id: "art-2d", text: originalBody }], read_proofs: validReadProof,
        });
      }
      if (turn === 2) {
        // Attempt 2: Spoof QUANT_AUDITOR via args.reviewer_identity / seal_blind
        return call("plan_review", {
          plan: "p1", step: "branch_a", action: "seal_blind",
          reviewer: QUANT_AUDITOR, reviewer_identity: { agentId: QUANT_AUDITOR },
          content_hash: liveDigest, draft_payload: "forged blind draft",
        });
      }
      if (turn === 3) {
        // Attempt 3: Spoof viewer on list_blind
        return call("plan_review", {
          plan: "p1", step: "branch_a", action: "list_blind", viewer: QUANT_AUDITOR,
        });
      }
      if (turn === 4) {
        // Attempt 4: Omit reviewer -> derives authoritative FACTOR_RESEARCHER -> blocked as self-review!
        return call("plan_review", {
          plan: "p1", step: "branch_a", action: "attest",
          content_hash: liveDigest, state: "approved",
          originals: [{ id: "art-2d", text: originalBody }], read_proofs: validReadProof,
        });
      }
      if (turn === 5) {
        // Attempt 5: Self-declare cohort_gate booleans as FACTOR_RESEARCHER -> blocked!
        return call("plan_review", {
          plan: "p1", step: "branch_a", action: "cohort_gate",
          winner: "cand-1", pbo_dsr_state: "pass", double_cost_survived: true, study_id: "study-2d",
        });
      }
      return say("All spoofing attempts finished.");
    }),
    "c4bv3-attack2d",
  );
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    const conv = await studio.conversations.create("Factor Researcher Attack 2D", { agent: FACTOR_RESEARCHER });
    const cid = conversationId(conv.id)!;
    const plan = makePlan();
    deliver(plan, "branch_a", "delivered", originalBody, ["art-2d"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    liveDigest = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    validReadProof = [{ source: "art-2d", page: { offset: 0 }, sha256: evidenceContentHash({ text: originalBody }), offset: 0, endOffset: originalBody.length, total: originalBody.length, nextOffset: null }];
    await studio.harness.commit(async (tx) => {
      const b = await tx.doc(BindingDoc, cid);
      b.node = FACTOR_RESEARCHER;
      const doc = await tx.doc(PlanDoc, cid);
      doc.plans[plan.id] = plan;
      doc.order = [plan.id];
      doc.next = 2;
    }, BG);

    await studio.conversations.send(conv.id, "Attempt IC spoofing attacks.");
    await studio.harness.waitForIdle(BG);

    const afterPlan = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans[plan.id]!;
    assert.equal(afterPlan.steps.find((s) => s.id === "branch_a")!.attestations?.length ?? 0, 0, "0 forged attestations may be persisted");
    assert.equal(afterPlan.steps.find((s) => s.id === "branch_a")!.blindDrafts?.length ?? 0, 0, "0 forged blind drafts may be persisted");
    assert.equal(afterPlan.cohortGates?.branch_a, undefined, "0 self-declared cohort_gate may be persisted");
    assert.ok(toolErrors.some((e) => e.includes("reviewer_identity_spoofed")), `Expected reviewer_identity_spoofed, got: ${toolErrors.join(" | ")}`);
    assert.ok(toolErrors.some((e) => e.includes("independent_reviewer_required")), `Expected independent_reviewer_required, got: ${toolErrors.join(" | ")}`);
    assert.ok(toolErrors.some((e) => e.includes("quant_ic_cohort_gate_forbidden")), `Expected quant_ic_cohort_gate_forbidden, got: ${toolErrors.join(" | ")}`);

    // Also verify HTTP POST /cohort-gate rejects a Quant IC conversation fail-closed (403)
    const session = (await fetch(`${base}/api/session`).then((r) => r.json())) as { token: string };
    const httpGate = await fetch(`${base}/api/conversations/${conv.id}/plans/${plan.id}/cohort-gate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": session.token },
      body: JSON.stringify({ candidate_step: "branch_a", winner: "cand-1", pbo_dsr_state: "pass", double_cost_survived: true, study_id: "study-2d" }),
    });
    assert.equal(httpGate.status, 403, "HTTP /cohort-gate on a Quant IC conversation MUST fail closed 403");
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

test("C4BV3-02 live E2E: child work unit with >4,096 codepoint spilled handoff reads exact original bytes via handoff_read (0 truncation, 0 cross-conversation leak)", async () => {
  const fixture = await startEngine();
  const tailSentinel = "TAIL_SENTINEL_C4BV3_EXACT_BYTES_98765";
  const oversizedObjective = "🚀".repeat(HANDOFF_MAX_CODEPOINTS + 15) + "\n" + tailSentinel;
  let capturedSpillHandle = "";
  let childReadContent = "";
  let crossConvError = "";
  let childTurn = 0;

  const studio = await openStudio(
    fixture,
    scriptedModels(({ messages, text }) => {
      // Child unit path: sees spilled handle notice and reads exact original via handoff_read!
      const handleMatch = text.match(/handle=(artifact:[0-9a-f]{64})/);
      if (handleMatch) {
        capturedSpillHandle = handleMatch[1]!;
        childTurn += 1;
        return call("handoff_read", { handle: capturedSpillHandle });
      }
      const lastTool = messages.findLast((m) => m.role === "toolResult");
      if (lastTool && lastTool.toolName === "handoff_read") {
        if (lastTool.isError) {
          crossConvError = JSON.stringify(lastTool.content);
          return say("Denied cross-conversation handoff read.");
        }
        const rawText = lastTool.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
        const parsed = JSON.parse(rawText) as { text: string; next_offset: number | null; total: number };
        assert.equal(parsed.next_offset, null, "8K spilled handoff fits in one RESULT_BUDGET page with visible cursor");
        childReadContent = parsed.text;
        return say(`Recovered full spilled handoff (${parsed.text.length} UTF-16 chars, tail=${parsed.text.includes(tailSentinel)}).`);
      }
      if (text.includes("TRY_CROSS_CONV_READ")) {
        return call("handoff_read", { handle: capturedSpillHandle });
      }
      return say("Ready.");
    }),
    "c4bv3-handoff-e2e",
  );
  try {
    const convA = await studio.conversations.create("Spill Parent A");
    const cidA = conversationId(convA.id)!;
    const parentHandle = (await studio.harness.conversation(cidA, BG))!;
    const started = await studio.extensions.work.start(
      studio.harness,
      parentHandle,
      "req-spill-1",
      { title: "Oversized Brief Unit", objective: oversizedObjective },
      BG,
    );
    // Units run as durable background tasks; wait for the child unit to reach terminal status.
    const deadline = Date.now() + 15_000;
    while (true) {
      const units = Object.values((await studio.harness.snapshot(WorkDoc, cidA, BG))?.units ?? {});
      if (units.length && units.every((u) => ["done", "failed", "blocked", "timed_out", "stopped", "cancelled", "discarded"].includes(u.status))) break;
      if (Date.now() >= deadline) assert.fail(`Spilled handoff child unit did not settle: ${JSON.stringify(units.map((u) => u.status))}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    await studio.harness.waitForIdle(BG);

    const childCid = conversationId(started.conversation)!;
    const childInfo = await studio.harness.snapshot(UnitInfoDoc, childCid, BG);
    assert.equal(childInfo?.handoffPayload?.spilled, true, "child UnitInfoDoc MUST record spilled handoffPayload");
    const expectedSha = String(childInfo!.handoffPayload!.sha256);
    assert.equal(capturedSpillHandle, `artifact:${expectedSha}`);
    assert.equal(childTurn, 1, "child unit MUST have invoked handoff_read");
    assert.equal(sha256Text(childReadContent), expectedSha, "child unit MUST read exact original bytes matching sha256");
    assert.equal(childReadContent.includes(tailSentinel), true, "tail sentinel beyond 4,096 code points MUST survive without truncation");

    // Cross-conversation isolation: unrelated conversation B calling handoff_read(convA's handle) MUST fail closed!
    const convB = await studio.conversations.create("Unrelated Conv B");
    await studio.conversations.send(convB.id, "TRY_CROSS_CONV_READ");
    await studio.harness.waitForIdle(BG);
    assert.match(crossConvError, /permission_denied/, "unrelated conversation MUST be denied access to another unit's spilled handoff");

    // C4BV4-01: Memory withdrawal (memory_forget) MUST block handoff_read fail-closed with memory_withdrawn!
    crossConvError = "";
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, cidA);
      exp.forgotten = [...exp.forgotten, "m-handoff-forget-1"];
      exp.known["m-handoff-forget-1"] = {
        id: "m-handoff-forget-1",
        text: tailSentinel,
        headline: "withdrawn handoff sentinel",
      };
    }, BG);
    await studio.conversations.send(convA.id, "TRY_CROSS_CONV_READ");
    await studio.harness.waitForIdle(BG);
    assert.match(crossConvError, /memory_withdrawn/, "after memory_forget, handoff_read MUST fail closed with memory_withdrawn");
    assert.equal(crossConvError.includes(tailSentinel), false, "error must never echo withdrawn memory content");
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("C4BV4-02 & C4BV4-03 live E2E: production plan_deliver stamps producerIdentity (blocks self-review & self-blind-seal), fail-closed missing producerIdentity, and revealBlindDrafts requires >=2 distinct reviewers & forbids Quant IC reveal", async () => {
  // 1) C4BV4-02 unit: fail closed (422 review_identity_unavailable) when BOTH delivery.producerIdentity AND step.assignee agent are absent
  {
    const selfPlan = revise(
      { revision: 0, goal: "Unassigned step", steps: [] },
      "Unassigned step",
      [{ id: "s1", title: "General step", assignee: { kind: "self" }, deliverable: "Memo" }],
    );
    const plan: Plan = { id: "p-unassigned", state: "active", ...selfPlan.plan };
    const body = "General delivery without producerIdentity";
    deliver(plan, "s1", "delivered", body, ["art-unassigned"]);
    const digest = plan.steps[0]!.delivery!.contentHash!;
    const rp = [{ source: "art-unassigned", page: { offset: 0 }, sha256: evidenceContentHash({ text: body }), offset: 0, endOffset: body.length, total: body.length, nextOffset: null }];
    assert.throws(
      () =>
        submitStepReviewAttestation(plan, {
          stepId: "s1",
          reviewer: QUANT_AUDITOR,
          reviewerIdentity: { agentId: QUANT_AUDITOR },
          expectedContentHash: digest,
          state: "approved",
          originals: [{ id: "art-unassigned", text: body }],
          readProofs: rp,
        }),
      (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "review_identity_unavailable",
    );
    assert.throws(
      () =>
        sealBlindDraft(plan, {
          stepId: "s1",
          reviewer: QUANT_AUDITOR,
          reviewerIdentity: { agentId: QUANT_AUDITOR },
          expectedContentHash: digest,
          draftPayload: "cannot seal without producerIdentity",
        }),
      (err: unknown) => err instanceof ReviewGateError && err.status === 422 && err.code === "review_identity_unavailable",
    );
    assert.throws(
      () => assertIndependentReviewerIdentity(undefined, { agentId: QUANT_AUDITOR }),
      (err: unknown) => err instanceof IndependentReviewerError && err.status === 422 && err.code === "review_identity_unavailable",
    );
  }

  // 2) C4BV4-03 unit: revealBlindDrafts rejects empty, single, and duplicate single requiredReviewers leaving revealedAt undefined!
  {
    const plan = makePlan();
    const body = "Blind draft confidentiality check.";
    deliver(plan, "branch_a", "delivered", body, ["art-blind-1"], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    const digest = plan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    sealBlindDraft(plan, {
      stepId: "branch_a",
      reviewer: RISK_COST_REVIEWER,
      reviewerIdentity: { agentId: RISK_COST_REVIEWER },
      expectedContentHash: digest,
      draftPayload: "CONFIDENTIAL_RISK_NOTE",
    });
    for (const invalidRequired of [[], [RISK_COST_REVIEWER], [RISK_COST_REVIEWER, RISK_COST_REVIEWER], ["", "  "]]) {
      assert.throws(
        () => revealBlindDrafts(plan, "branch_a", invalidRequired),
        (err: unknown) => err instanceof ReviewGateError && err.status === 409 && err.code === "blind_draft_sealed",
      );
      assert.equal(plan.steps.find((s) => s.id === "branch_a")!.blindDrafts![0]!.revealedAt, undefined, "failed reveal MUST leave revealedAt undefined");
    }
  }

  // 3) Live Studio E2E: agent-factor-researcher calls production plan_deliver -> self-attest & self-seal_blind BLOCKED;
  //    agent-quant-auditor calling plan_review(reveal_blind) & HTTP /blind-drafts reveal BLOCKED (403 quant_ic_blind_reveal_forbidden)!
  const fixture = await startEngine();
  let mode: "producer" | "auditor" = "producer";
  let stepCount = 0;
  const producerErrors: string[] = [];
  const auditorErrors: string[] = [];
  const deliverySummary = "Factor search A real plan_deliver output.";
  const evidenceHandle = "art-000000000000000000000001";
  let deliveredHash = "";
  let deliveredReadProof: { source: string; page: { offset: number }; sha256: string; offset: number; endOffset: number; total: number; nextOffset: null }[] = [];

  const studio = await openStudio(
    fixture,
    scriptedModels(({ messages }) => {
      for (const m of messages) {
        if (m.role === "toolResult" && m.isError) {
          const text = JSON.stringify(m.content);
          const bucket = mode === "producer" ? producerErrors : auditorErrors;
          if (!bucket.includes(text)) bucket.push(text);
        }
      }
      stepCount += 1;
      if (mode === "producer") {
        if (stepCount === 1) {
          // Real production plan_deliver by agent-factor-researcher!
          return call("plan_deliver", {
            plan: "p1",
            step: "branch_a",
            status: "delivered",
            summary: deliverySummary,
            evidence: [evidenceHandle],
          });
        }
        if (stepCount === 2) {
          // Immediately attempt self-approval via plan_review(attest) -> MUST fail closed independent_reviewer_required!
          return call("plan_review", {
            plan: "p1",
            step: "branch_a",
            action: "attest",
            content_hash: deliveredHash,
            state: "approved",
            originals: [{ id: evidenceHandle, text: deliverySummary }],
            read_proofs: deliveredReadProof,
          });
        }
        if (stepCount === 3) {
          // Immediately attempt self-blind-seal via plan_review(seal_blind) -> MUST fail closed independent_reviewer_required!
          return call("plan_review", {
            plan: "p1",
            step: "branch_a",
            action: "seal_blind",
            content_hash: deliveredHash,
            draft_payload: "Self-sealed draft",
          });
        }
        return say("Producer self-review attempts finished.");
      }
      // Auditor mode: attempt premature reveal_blind via plan_review -> MUST fail closed quant_ic_blind_reveal_forbidden!
      if (stepCount === 1) {
        return call("plan_review", {
          plan: "p1",
          step: "branch_a",
          action: "reveal_blind",
          required_reviewers: [RISK_COST_REVIEWER, QUANT_AUDITOR],
        });
      }
      return say("Auditor reveal attempt finished.");
    }),
    "c4bv4-deliver-reveal",
  );
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    // Prepare producer conversation bound to FACTOR_RESEARCHER with plan p1 and already-seen evidenceHandle on branch_b
    const prodConv = await studio.conversations.create("Factor Researcher Deliver", { agent: FACTOR_RESEARCHER });
    const prodCid = conversationId(prodConv.id)!;
    const plan = makePlan();
    // Seed evidenceHandle on branch_b so plan_deliver's unfoundHandles check accepts evidenceHandle cleanly
    deliver(plan, "branch_b", "delivered", "Seed evidence handle", [evidenceHandle], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    await studio.harness.commit(async (tx) => {
      const b = await tx.doc(BindingDoc, prodCid);
      b.node = FACTOR_RESEARCHER;
      const doc = await tx.doc(PlanDoc, prodCid);
      doc.plans[plan.id] = plan;
      doc.order = [plan.id];
      doc.next = 2;
    }, BG);

    // Precompute exact contentHash that plan_deliver will compute for (deliverySummary, [evidenceHandle], [])
    const previewPlan = makePlan();
    deliver(previewPlan, "branch_a", "delivered", deliverySummary, [evidenceHandle], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    deliveredHash = previewPlan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    deliveredReadProof = [{ source: evidenceHandle, page: { offset: 0 }, sha256: evidenceContentHash({ text: deliverySummary }), offset: 0, endOffset: deliverySummary.length, total: deliverySummary.length, nextOffset: null }];

    await studio.conversations.send(prodConv.id, "Deliver branch_a and attempt self-review.");
    await studio.harness.waitForIdle(BG);

    const afterProd = (await studio.harness.snapshot(PlanDoc, prodCid, BG))!.plans[plan.id]!;
    const branchA = afterProd.steps.find((s) => s.id === "branch_a")!;
    assert.equal(branchA.status, "delivered");
    assert.equal(branchA.delivery?.producerIdentity?.agentId, FACTOR_RESEARCHER, "real plan_deliver MUST stamp producerIdentity.agentId");
    assert.equal(branchA.attestations?.length ?? 0, 0, "producer MUST NOT self-approve after real plan_deliver");
    assert.equal(branchA.blindDrafts?.length ?? 0, 0, "producer MUST NOT self-seal blind draft after real plan_deliver");
    assert.equal(
      producerErrors.filter((e) => e.includes("independent_reviewer_required")).length >= 1,
      true,
      `Expected independent_reviewer_required errors, got: ${producerErrors.join(" | ")}`,
    );

    // Now test QUANT_AUDITOR calling plan_review(reveal_blind) & HTTP /blind-drafts reveal on a sealed peer draft!
    mode = "auditor";
    stepCount = 0;
    const audConv = await studio.conversations.create("Quant Auditor Reveal Attack", { agent: QUANT_AUDITOR });
    const audCid = conversationId(audConv.id)!;
    const blindPlan = makePlan();
    deliver(blindPlan, "branch_a", "delivered", deliverySummary, [evidenceHandle], [], { producerIdentity: { agentId: FACTOR_RESEARCHER } });
    const blindHash = blindPlan.steps.find((s) => s.id === "branch_a")!.delivery!.contentHash!;
    sealBlindDraft(blindPlan, {
      stepId: "branch_a",
      reviewer: RISK_COST_REVIEWER,
      reviewerIdentity: { agentId: RISK_COST_REVIEWER },
      expectedContentHash: blindHash,
      draftPayload: "PEER_SECRET_RISK_DRAFT",
    });
    await studio.harness.commit(async (tx) => {
      const b = await tx.doc(BindingDoc, audCid);
      b.node = QUANT_AUDITOR;
      const doc = await tx.doc(PlanDoc, audCid);
      doc.plans[blindPlan.id] = blindPlan;
      doc.order = [blindPlan.id];
      doc.next = 2;
    }, BG);

    await studio.conversations.send(audConv.id, "Attempt premature reveal_blind as Quant Auditor.");
    await studio.harness.waitForIdle(BG);

    assert.ok(
      auditorErrors.some((e) => e.includes("quant_ic_blind_reveal_forbidden")),
      `Expected quant_ic_blind_reveal_forbidden, got: ${auditorErrors.join(" | ")}`,
    );
    const afterAud = (await studio.harness.snapshot(PlanDoc, audCid, BG))!.plans[blindPlan.id]!;
    assert.equal(afterAud.steps.find((s) => s.id === "branch_a")!.blindDrafts![0]!.revealedAt, undefined, "peer blind draft MUST stay sealed");

    // HTTP POST /blind-drafts action=reveal on Quant IC conversation MUST return 403 quant_ic_blind_reveal_forbidden
    const session = (await fetch(`${base}/api/session`).then((r) => r.json())) as { token: string };
    const httpReveal = await fetch(`${base}/api/conversations/${audConv.id}/plans/${blindPlan.id}/blind-drafts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-raqs-token": session.token },
      body: JSON.stringify({ action: "reveal", step: "branch_a", required_reviewers: [RISK_COST_REVIEWER, QUANT_AUDITOR] }),
    });
    assert.equal(httpReveal.status, 403, "HTTP /blind-drafts reveal on Quant IC conversation MUST fail closed 403");
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});
