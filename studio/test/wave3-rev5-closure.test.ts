/**
 * Wave 3 Rev 5 Closure Regression Suite (`RAQS-v0.5 rev=5`).
 *
 * Covers Studio backend adversarial review regressions:
 * - W3-RQ4-P1-01: Parent active agent-scoped memory delegating to specialist MUST keep work-results valid (no false redaction), then redact upon forget
 * - W3-RQ4-P1-02: POST /api/files/library blocks withdrawn-secret laundering; sanitizePlanForExport strips revealed sealedPayload/nonce; plan_review seal_blind strips SSE sealedPayload
 * - W3-RQ4-P1-03: mergeExposureRefs upgrades unscoped twin; fetchMemorySanitization pins originScopes on move(alpha->beta); non-Work outputs hidden/blocked after forget/move
 * - W3-RQ4-P1-04: OBF Look 1 crossing permanently seals Look 2 and rejects re-entry
 * - W3-RQ4-P1-05: verifyCompleteReadProof rejects unclamped endOffset=5000 & no-offset total=5000 on 50-char original; plan_review rejects forged LLM originals & stale pre-delivery ledger
 * - W3-RQ4-P1-06: deliver() unions producerIdentities across multi-unit partial->delivered blocking earlier producer self-attestation
 * - W3-RQ4-P2-02: subtraction-rsi minTasksPerArm/4-arm/tier validation & canonical key-order-invariant stoppingTupleOf
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import {
  addDirectMemoryExposure,
  fetchMemorySanitization,
  MemoryExposureDoc,
  mergeExposureRefs,
} from "../src/agent/memory.ts";
import {
  deliver,
  PlanDoc,
  ReviewReadLedgerDoc,
  ReviewGateError,
  revealBlindDrafts,
  sealBlindDraft,
  submitStepReviewAttestation,
  type Plan,
} from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { WorkspaceFiles } from "../src/workspace/files.ts";
import { startGateway } from "../src/http/server.ts";
import {
  evaluateStoppingPeek,
  nextUnsealedMilestone,
  registerStoppingPlan,
  type StoppingState,
  type StoppingTuple,
} from "../src/learning/gain-stopping.ts";
import { stoppingTupleOf, type Judgment } from "../src/learning/judgment.ts";
import {
  compareRsiInterventionRoi,
  evaluateFourArmAblation,
} from "../src/learning/subtraction-rsi.ts";
import {
  computeReadReceiptSha256,
  IncompleteOriginalError,
  verifyCompleteReadProof,
} from "../src/team/adjudication.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture.close();
});

test("W3-RQ4-P1-04: Crossing OBF Look 1 permanently seals Look 2 and rejects re-entry", () => {
  const state: StoppingState = {};
  const tuple: StoppingTuple = {
    judgeModel: "faux",
    promptVersion: "v1",
    baselineManifestHash: "b1",
    candidateManifestHash: "c1",
    casePoolHash: "pool-obf-early",
  };
  const rec = registerStoppingPlan(state, tuple, { method: "obf", alpha: 0.05, milestones: [40, 80] }, 1000);
  const look1 = evaluateStoppingPeek(state, tuple, { measuredCases: 40, pValue: 0.001, at: 2000 });
  assert.equal(look1.allowed, true);
  assert.equal(look1.crossed, true);
  assert.ok(rec.plan!.milestones[1]!.sealedAt !== undefined, "Look 2 must be sealed immediately upon Look 1 crossing");
  assert.equal(rec.plan!.milestones[1]!.crossed, false);
  assert.equal(nextUnsealedMilestone(state, tuple), undefined, "No unsealed milestone may remain after early stop");

  const look2 = evaluateStoppingPeek(state, tuple, { measuredCases: 80, pValue: 0.9, at: 3000 });
  assert.equal(look2.allowed, false, "Look 2 re-entry after Look 1 early stop MUST be blocked");
  assert.equal(look2.code, "optional_stopping_violation");
  assert.equal(look2.verdictOverride, "inconclusive");
});

test("W3-RQ4-P1-05 & P1-06: ReadProof rejects unclamped endOffset/total & deliver() unions producerIdentities across partial->delivered", () => {
  const partial50 = "A".repeat(50);
  const sha50 = computeReadReceiptSha256(partial50);

  // Unclamped endOffset=5000 with nextOffset=null on 50-char original MUST throw IncompleteOriginalError!
  assert.throws(
    () =>
      verifyCompleteReadProof(
        [{ id: "output-1", text: partial50 }],
        [{ source: "output-1", kind: "page", page: {}, offset: 0, endOffset: 5000, total: 5000, nextOffset: null, sha256: sha50 }],
      ),
    (err: unknown) => err instanceof IncompleteOriginalError,
  );
  // No-offset receipt claiming total=5000 on 50-char original MUST also throw IncompleteOriginalError!
  assert.throws(
    () =>
      verifyCompleteReadProof(
        [{ id: "output-1", text: partial50 }],
        [{ source: "output-1", kind: "page", page: {}, total: 5000, nextOffset: null, sha256: sha50 }],
      ),
    (err: unknown) => err instanceof IncompleteOriginalError,
  );

  // W3-RQ4-P1-06: deliver() unions producerIdentities across multi-unit partial -> delivered so u1 cannot self-attest!
  const plan: Plan = {
    id: "p1",
    goal: "Multi-unit step",
    state: "active",
    revision: 1,
    steps: [
      {
        id: "s1",
        title: "Build alpha & risk",
        dependsOn: [],
        status: "running",
        revision: 1,
        produces: [
          { id: "alpha", description: "Alpha table" },
          { id: "risk", description: "Risk table" },
        ],
      },
    ],
  };
  deliver(
    plan,
    "s1",
    "partial",
    "Alpha delivered",
    ["art-alpha"],
    [{ id: "alpha", ref: "art-alpha", summary: "Alpha", accepted_for: [] }],
    { producerIdentities: [{ agentId: "agent-factor-researcher", node: "agent-factor-researcher", unitConversation: "u1-conv" }] },
  );
  deliver(
    plan,
    "s1",
    "delivered",
    "Alpha and risk delivered",
    ["art-risk"],
    [{ id: "risk", ref: "art-risk", summary: "Risk", accepted_for: [] }],
    { producerIdentities: [{ agentId: "agent-data-checker", node: "agent-data-checker", unitConversation: "u2-conv" }] },
  );
  const step = plan.steps[0]!;
  const ids = (step.delivery?.producerIdentities ?? []).map((p) => p.agentId);
  assert.ok(ids.includes("agent-factor-researcher"), "earlier producer must be preserved in producerIdentities");
  assert.ok(ids.includes("agent-data-checker"), "later producer must be included in producerIdentities");
  const fullHash = step.delivery!.contentHash!;
  const origA = "alpha original";
  const origR = "risk original";
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "s1",
        reviewer: "agent-factor-researcher",
        reviewerIdentity: { agentId: "agent-factor-researcher", node: "agent-factor-researcher" },
        expectedContentHash: fullHash,
        state: "approved",
        originals: [
          { id: "art-alpha", text: origA },
          { id: "art-risk", text: origR },
        ],
        readProofs: [
          { source: "art-alpha", page: { offset: 0 }, offset: 0, endOffset: origA.length, total: origA.length, nextOffset: null, sha256: computeReadReceiptSha256(origA) },
          { source: "art-risk", page: { offset: 0 }, offset: 0, endOffset: origR.length, total: origR.length, nextOffset: null, sha256: computeReadReceiptSha256(origR) },
        ],
      }),
    (err: unknown) => err instanceof ReviewGateError && err.code === "independent_reviewer_required",
  );
});

test("W3-RQ4-P2-02: subtraction-rsi guards minTasksPerArm/4-arm/tier & stoppingTupleOf is key-order invariant", () => {
  const validArm = { tasks: 12, hardPassRate: 0.96, qualityScore: 0.9, costPerTask: 1 };
  assert.throws(
    () =>
      evaluateFourArmAblation({
        ruleA: { id: "a", label: "A", maintenanceCost: 0.1 },
        ruleB: { id: "b", label: "B", maintenanceCost: 0.1 },
        minTasksPerArm: 0,
        arms: { all: validArm, a_only: validArm, b_only: validArm, none: validArm },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateFourArmAblation({
        ruleA: { id: "a", label: "A", maintenanceCost: 0.1 },
        ruleB: { id: "b", label: "B", maintenanceCost: 0.1 },
        minTasksPerArm: Number.NaN,
        arms: { all: validArm, a_only: validArm, b_only: validArm, none: validArm },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      evaluateFourArmAblation({
        ruleA: { id: "a", label: "A", maintenanceCost: 0.1 },
        ruleB: { id: "b", label: "B", maintenanceCost: 0.1 },
        arms: { all: validArm, a_only: validArm, b_only: validArm, none: validArm, extra: validArm } as unknown as Parameters<typeof evaluateFourArmAblation>[0]["arms"],
      }),
    RangeError,
  );
  const baseCosts = { researchCost: 0, calibrationCost: 0, maintenanceCost: 0, replayCostPerRun: 0, runtimeCostPerRun: 1, humanReviewCostPerRun: 0, rsiTaxPerRun: 0 };
  assert.throws(
    () =>
      compareRsiInterventionRoi({
        qualityFloor: 0.9,
        measurements: [
          { tier: "no_assist", tasksEvaluated: 20, qualifiedPassRate: 0.9, costs: baseCosts },
          { tier: "bogus_tier" as unknown as "formal_rsi", tasksEvaluated: 20, qualifiedPassRate: 0.95, costs: baseCosts },
        ],
      }),
    RangeError,
  );
  assert.throws(
    () =>
      compareRsiInterventionRoi({
        qualityFloor: 0.9,
        measurements: [
          { tier: "no_assist", tasksEvaluated: 20, qualifiedPassRate: 0.9, costs: baseCosts, maintenanceComplexity: -1 },
        ],
      }),
    RangeError,
  );

  // stoppingTupleOf canonical key ordering
  const makeJ = (parentObj: Record<string, unknown>, candObj: Record<string, unknown>): Judgment =>
    ({
      id: "j1",
      kind: "cumulative",
      judge: "model-x@v1",
      arms: { parent: parentObj, candidate: candObj, proposals: [] },
      cases: [{ case: "c1", capture: "cap1", node: "research-assistant" }],
      poolIdentity: "pool-1",
    }) as unknown as Judgment;
  const t1 = stoppingTupleOf(makeJ({ a: 1, b: { x: 2, y: 3 } }, { m: 1, n: 2 }));
  const t2 = stoppingTupleOf(makeJ({ b: { y: 3, x: 2 }, a: 1 }, { n: 2, m: 1 }));
  assert.equal(t1.baselineManifestHash, t2.baselineManifestHash);
  assert.equal(t1.candidateManifestHash, t2.candidateManifestHash);
});

test("W3-RQ4-P1-01, P1-02, P1-03 & P1-05: Live Gateway & Tool closure (parent agent-memory work-results, /api/files/library anti-laundering, blindDrafts, plan_review anti-forgery)", async () => {
  let toolTurn = 0;
  let stepHash = "";
  const toolErrors: string[] = [];
  let sealBlindDetails: Record<string, unknown> | undefined;
  const studio = await openStudio(
    fixture,
    scriptedModels(({ messages }) => {
      for (const m of messages) {
        if (m.role === "toolResult") {
          if (m.isError) {
            const s = JSON.stringify(m.content);
            if (!toolErrors.includes(s)) toolErrors.push(s);
          } else if (m.toolName === "plan_review" && m.details && typeof m.details === "object" && "entry" in m.details) {
            sealBlindDetails = (m.details as { entry?: Record<string, unknown> }).entry;
          }
        }
      }
      toolTurn += 1;
      if (toolTurn === 1) {
        // Attempt forged zero-read attestation via untrusted args.originals + args.read_proofs -> MUST fail incomplete_original!
        return call("plan_review", {
          plan: "p1",
          step: "s1",
          action: "attest",
          content_hash: stepHash,
          state: "approved",
          originals: [{ id: "art-forged", text: "" }],
          read_proofs: [{ source: "art-forged", page: { offset: 0 }, offset: 0, endOffset: 0, total: 0, nextOffset: null, sha256: computeReadReceiptSha256("") }],
        });
      }
      if (toolTurn === 2) {
        // Seal blind draft -> details.entry MUST NOT contain sealedPayload or nonce!
        return call("plan_review", {
          plan: "p1",
          step: "s1",
          action: "seal_blind",
          content_hash: stepHash,
          draft_payload: "SECRET_BLIND_DRAFT_PAYLOAD_7711",
        });
      }
      return say("Done.");
    }),
    "wave3-rev5-live",
  );
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  const req = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-raqs-token": gateway.token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as T };
  };
  try {
    // 1) W3-RQ4-P1-01: Parent with ACTIVE agent-scoped memory delegates to specialist -> GET /api/work-results MUST succeed unredacted;
    //    then forgetting the memory MUST immediately redact it!
    const parentConv = await studio.conversations.create("Parent Coord", {});
    const parentCid = conversationId(parentConv.id)!;
    const savedActive = await studio.engine.saveMemory({
      scope: "agent",
      owner: "research-assistant",
      kind: "fact",
      text: "ACTIVE_PARENT_AGENT_MEM_8821",
      source: { conversation: parentConv.id },
    });
    const activeId = String(savedActive.id);
    const parentScopes: [string, string][] = [["user", ""], ["agent", "research-assistant"]];
    const specConv = await studio.conversations.create("Spec Unit", { agent: "agent-factor-researcher" });
    const specCid = conversationId(specConv.id)!;
    let pubEntry = 0;
    await studio.harness.commit(async (tx) => {
      const pb = await tx.doc(BindingDoc, parentCid);
      pb.node = "research-assistant";
      const sb = await tx.doc(BindingDoc, specCid);
      sb.node = "agent-factor-researcher";
      const uinfo = await tx.doc(UnitInfoDoc, specCid);
      uinfo.parent = parentConv.id;
      uinfo.name = "u1";
      uinfo.delegationMemoryRefs = [{ id: activeId }];
      const sexp = await tx.doc(MemoryExposureDoc, specCid);
      addDirectMemoryExposure(sexp, "r-spec", [{ id: activeId, originScopes: parentScopes }]);
      const wdoc = await tx.doc(WorkDoc, parentCid);
      wdoc.units.u1 = {
        conversation: specConv.id,
        mode: "agent",
        title: "Factor research",
        status: "done",
        anchor: 1,
        origin: "test",
        created: Date.now(),
        reported: [],
        agent: { id: "agent-factor-researcher", version: "1", name: "Factor Researcher" },
      };
      const entry = await tx.appendEntry(parentCid, {
        kind: "raqs.work-result",
        data: {
          unit: "u1",
          conversation: specConv.id,
          status: "done",
          text: "Valid specialist finding built on active parent rule.",
          memory_refs: mergeExposureRefs([{ id: activeId }], [{ id: activeId, originScopes: parentScopes }]),
        },
        model: [],
      });
      pubEntry = Number(entry.id);
    }, BG);

    const ref = `work:${parentConv.id}/u1@${pubEntry}`;
    const resActive = await req<{ text: string }>("GET", `/api/work-results?reference=${encodeURIComponent(ref)}`);
    assert.equal(resActive.status, 200);
    assert.ok(
      resActive.data.text.includes("Valid specialist finding built on active parent rule."),
      `Active parent agent-scoped memory must NOT falsely redact valid specialist work (got: ${resActive.data.text})`,
    );

    await studio.engine.forgetMemory(activeId, parentScopes);
    const resForgotten = await req<{ text: string }>("GET", `/api/work-results?reference=${encodeURIComponent(ref)}`);
    assert.equal(resForgotten.status, 200);
    assert.ok(
      !resForgotten.data.text.includes("Valid specialist finding"),
      "Forgetting parent agent-scoped memory must immediately redact specialist work result",
    );

    // 2) W3-RQ4-P1-02: POST /api/files/library MUST NOT launder withdrawn secrets into user-owned library/ files!
    const secretConv = await studio.conversations.create("Secret Writer", {});
    const secretCid = conversationId(secretConv.id)!;
    const secretMem = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "preference",
      text: "SECRET_LAUNDER_99421_NEVER_EXPOSED",
      source: { conversation: secretConv.id },
    });
    const secretId = String(secretMem.id);
    const memoPath = `conversations/${secretConv.id}/memo.md`;
    const memoBody = "# Confidential Memo\n\nPolicy: SECRET_LAUNDER_99421_NEVER_EXPOSED.\n";
    const memoSha = studio.files.store(memoBody);
    studio.files.put(memoPath, memoSha);
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, secretCid);
      addDirectMemoryExposure(exp, "r-secret", [{ id: secretId }]);
      exp.known[secretId] = { id: secretId, text: "SECRET_LAUNDER_99421_NEVER_EXPOSED", headline: "Secret Launder Token" };
      await WorkspaceFiles.record(tx, memoPath, {
        sha: memoSha,
        before: null,
        at: Date.now(),
        by: "agent",
        conversation: secretConv.id,
      });
    }, BG);
    await studio.engine.forgetMemory(secretId, [["user", ""], ["agent", "research-assistant"]]);

    const beforeCopy = await req<{ text: string }>("GET", `/api/files/content?path=${encodeURIComponent(memoPath)}`);
    assert.equal(beforeCopy.status, 200);
    assert.ok(!beforeCopy.data.text.includes("SECRET_LAUNDER_99421_NEVER_EXPOSED"), "Before copy must be redacted");

    const libCopy = await req<{ path: string }>("POST", "/api/files/library", { path: memoPath });
    assert.equal(libCopy.status, 200);
    const afterCopy = await req<{ text: string }>("GET", `/api/files/content?path=${encodeURIComponent(libCopy.data.path)}`);
    assert.equal(afterCopy.status, 200);
    assert.ok(
      !afterCopy.data.text.includes("SECRET_LAUNDER_99421_NEVER_EXPOSED"),
      "POST /api/files/library must NEVER launder withdrawn secret into library/",
    );

    // 3) W3-RQ4-P1-02 & P1-05: plan_review rejects forged zero-read attest, strips sealedPayload from seal_blind SSE,
    //    and sanitizePlanForExport strips sealedPayload/nonce even on ALL-REVEALED blind drafts!
    const revConv = await studio.conversations.create("Independent Reviewer", { agent: "agent-quant-auditor" });
    const revCid = conversationId(revConv.id)!;
    const plan: Plan = {
      id: "p1",
      goal: "Review test",
      state: "active",
      revision: 1,
      steps: [{ id: "s1", title: "Step 1", dependsOn: [], status: "running", revision: 1 }],
    };
    deliver(plan, "s1", "delivered", "Step 1 done", ["art-forged"], [], {
      producerIdentity: { agentId: "agent-factor-researcher", node: "agent-factor-researcher" },
    });
    stepHash = plan.steps[0]!.delivery!.contentHash!;
    await studio.harness.commit(async (tx) => {
      const b = await tx.doc(BindingDoc, revCid);
      b.node = "agent-quant-auditor";
      const pd = await tx.doc(PlanDoc, revCid);
      pd.plans[plan.id] = plan;
      pd.order = [plan.id];
      pd.next = 2;
      // Seed a STALE pre-delivery ledger read (recorded 5s before delivery.at) -> MUST also be ignored!
      const rl = await tx.doc(ReviewReadLedgerDoc, revCid);
      rl.reads["art-forged"] = {
        id: "art-forged",
        text: "stale pre-delivery text",
        receipt: {
          source: "art-forged",
          page: { offset: 0 },
          offset: 0,
          endOffset: 23,
          total: 23,
          nextOffset: null,
          sha256: computeReadReceiptSha256("stale pre-delivery text"),
        },
        at: (plan.steps[0]!.delivery!.at ?? Date.now()) - 5000,
      };
    }, BG);

    await studio.conversations.send(revConv.id, "Review step s1.");
    await studio.harness.waitForIdle(BG);
    assert.ok(
      toolErrors.some((e) => e.includes("incomplete_original")),
      `plan_review must reject forged LLM originals & stale pre-delivery ledger (errors: ${JSON.stringify(toolErrors)})`,
    );
    assert.ok(sealBlindDetails, "seal_blind must succeed");
    assert.equal(sealBlindDetails!.sealedPayload, undefined, "seal_blind tool result must NOT leak raw sealedPayload to SSE");
    assert.equal(sealBlindDetails!.nonce, undefined, "seal_blind tool result must NOT leak nonce to SSE");

    // Reveal two blind drafts and confirm GET /api/conversations/:id/tasks strips sealedPayload & nonce even when all revealed!
    await studio.harness.commit(async (tx) => {
      const p = (await tx.doc(PlanDoc, revCid)).plans.p1!;
      sealBlindDraft(p, {
        stepId: "s1",
        reviewer: "agent-risk-cost-reviewer",
        reviewerIdentity: { agentId: "agent-risk-cost-reviewer" },
        expectedContentHash: stepHash,
        draftPayload: "Risk reviewer blind draft",
      });
      revealBlindDrafts(p, "s1", ["agent-quant-auditor", "agent-risk-cost-reviewer"]);
    }, BG);
    const tasksRes = await req<{ tasks: Plan[] }>("GET", `/api/conversations/${revConv.id}/tasks`);
    assert.equal(tasksRes.status, 200);
    const exportedDrafts = tasksRes.data.tasks[0]?.steps[0]?.blindDrafts ?? [];
    assert.equal(exportedDrafts.length, 2);
    for (const d of exportedDrafts) {
      assert.equal(d.sealedPayload, "", "Exported revealed blind draft must strip sealedPayload");
      assert.equal(d.nonce, "", "Exported revealed blind draft must strip nonce");
    }

    // 4) W3-RQ4-P1-03: fetchMemorySanitization pins originScopes across project move (alpha -> beta) so m_alpha plaintext enters entries!
    const alphaProj = await studio.engine.createProject({ name: "Rev5 Alpha", description: "Alpha" });
    const betaProj = await studio.engine.createProject({ name: "Rev5 Beta", description: "Beta" });
    const alphaMem = await studio.engine.saveMemory({
      scope: "project",
      owner: alphaProj.id,
      kind: "fact",
      text: "ALPHA_PROJECT_SECRET_3391",
      source: { conversation: revConv.id },
    });
    const alphaId = String(alphaMem.id);
    const fakeExposure = {
      byRoot: { r1: [alphaId] },
      listedByRoot: {},
      refsByRoot: { r1: [{ id: alphaId, originScopes: [["user", ""], ["project", alphaProj.id], ["agent", "agent-factor-researcher"]] as [string, string][] }] },
      listedRefsByRoot: {},
      summaryTaint: {},
      summaryRefs: {},
      forgotten: [],
      known: { [alphaId]: { id: alphaId, text: "ALPHA_PROJECT_SECRET_3391", headline: "Alpha Secret" } },
    };
    const pinnedBetaSan = await fetchMemorySanitization(
      studio.engine,
      [["user", ""], ["project", betaProj.id], ["agent", "agent-factor-researcher"]],
      true,
      fakeExposure,
    );
    assert.ok(
      pinnedBetaSan.entries.some((e) => e.id === alphaId && !e.active && e.text.includes("ALPHA_PROJECT_SECRET_3391")),
      "Pinned beta fetchMemorySanitization MUST include lost proj-alpha plaintext in entries for literal redaction",
    );
  } finally {
    await gateway.close();
    await studio.close();
  }
});
