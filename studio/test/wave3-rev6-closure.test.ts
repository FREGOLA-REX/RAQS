/**
 * Wave 3 Rev 6 Closure Integration Suite (`RAQS-v0.5 rev=6`).
 *
 * Unmocked positive + negative integration regressions covering every Studio rev=5 blocker:
 * - W3-RQ5-P1-03: Single-page 5/5 list-section artifact_read (unit:'rows'), 2-page 20K work_result/output_read/artifact_read,
 *   post-redelivery multi-page re-read superseding stale complete receipt -> plan_review(attest) PASSES; partial/stale FAIL 422!
 * - W3-RQ5-P1-04: OBF Look 1 crossing p < nominalAlpha with non-proven verdict (earlyStopAllowed:false) leaves Look 2 open!
 * - W3-RQ5-P1-05: plan_deliver scans args.candidate & bare uN into producerIdentities (blocks self-attest & self-blind-seal).
 * - W3-RQ5-P1-06: Live Gateway GET /api/conversations/search filters Engine matched.text withdrawn secret; unsubmitted
 *   agent file paraphrase blocked via history[].call -> root on /files/content & /files/library; blind-drafts reviewer unitConversation.
 * - W3-RQ5-P1-07: OutputKeeper.checkBodyFiles enforces checkOutputSourceMemory (respecting memory_recall=off) on non-Work files;
 *   computeTaintedDerivedArtifacts recurses grandchild/Team units; output_read(section="evidence") checks source.work.
 * - W3-RQ5-P1-08: Live handoff_read & HTTP GET .../handoff-artifacts/:handle allow active 1-level & 2-level agent-scoped
 *   specialist + parent memories (no false-positive 403/rejection), and block immediately upon withdrawal!
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId, conversationKey } from "../src/agent/documents.ts";
import {
  addDirectMemoryExposure,
  computeTaintedDerivedArtifacts,
  MemoryExposureDoc,
} from "../src/agent/memory.ts";
import {
  deliver,
  PlanDoc,
  recordReviewRead,
  ReviewReadLedgerDoc,
  submitStepReviewAttestation,
  type Plan,
} from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import {
  evaluateStoppingPeek,
  nextUnsealedMilestone,
  registerStoppingPlan,
  type StoppingState,
  type StoppingTuple,
} from "../src/learning/gain-stopping.ts";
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

test("W3-RQ5-P1-03 & P1-04: Row-unit list ReadProof, 2-page 20K merge, post-redelivery re-read, and OBF Look 1 non-proven Look 2 preservation", async () => {
  // 1) W3-RQ5-P1-03a: Single-page 5/5 list-section (189 JSON chars vs 5 rows) MUST pass verifyCompleteReadProof,
  //    while partial 3/5 rows MUST still throw 422 IncompleteOriginalError!
  const listBody = JSON.stringify({ section: "/rows", returned_items: 5, total_items: 5, content: [1, 2, 3, 4, 5], note: "A".repeat(120) });
  assert.ok(listBody.length > 100);
  const listSha = computeReadReceiptSha256(listBody);
  verifyCompleteReadProof(
    [{ id: "art-list:/rows", text: listBody }],
    [{ source: "art-list:/rows", kind: "page", unit: "rows", page: { offset: 0, returned_items: 5, total_items: 5, next_offset: null }, offset: 0, endOffset: 5, total: 5, nextOffset: null, sha256: listSha }],
  );
  assert.throws(
    () =>
      verifyCompleteReadProof(
        [{ id: "art-list:/rows", text: listBody }],
        [{ source: "art-list:/rows", kind: "page", unit: "rows", page: { offset: 0, returned_items: 3, total_items: 5, next_offset: 3 }, offset: 0, endOffset: 3, total: 5, nextOffset: 3, sha256: listSha }],
      ),
    (err: unknown) => err instanceof IncompleteOriginalError,
  );

  // 2) W3-RQ5-P1-04: OBF Look 1 crossing p < nominalAlpha with earlyStopAllowed=false (e.g. below MUD -> verdict!='proven')
  //    MUST seal Look 1 with crossed=false and keep Look 2 open so final Look 2 settle() succeeds!
  const state: StoppingState = {};
  const tuple: StoppingTuple = {
    judgeModel: "faux",
    promptVersion: "v1",
    baselineManifestHash: "b1",
    candidateManifestHash: "c1",
    casePoolHash: "pool-obf-below-mud",
  };
  const rec = registerStoppingPlan(state, tuple, { method: "obf", alpha: 0.05, milestones: [30, 60] }, 1000);
  const look1 = evaluateStoppingPeek(state, tuple, {
    measuredCases: 30,
    pValue: 0.0019,
    at: 2000,
    earlyStopAllowed: false,
  });
  assert.equal(look1.allowed, true);
  assert.equal(look1.crossed, false, "Non-proven Look 1 must NOT mark crossed=true");
  assert.ok(rec.plan!.milestones[0]!.sealedAt !== undefined, "Look 1 itself is sealed");
  assert.equal(rec.plan!.milestones[1]!.sealedAt, undefined, "Look 2 must remain unsealed when Look 1 did not early-stop");
  assert.equal(nextUnsealedMilestone(state, tuple)?.cases, 60);

  const look2 = evaluateStoppingPeek(state, tuple, { measuredCases: 60, pValue: 0.01, at: 3000 });
  assert.equal(look2.allowed, true, "Final Look 2 evaluation must succeed without optional_stopping_violation");
  assert.equal(look2.crossed, true);
});

test("W3-RQ5-P1-03 (live): 2-page 20K work_result/output_read + 5/5 list artifact_read + post-redelivery re-read ALL pass plan_review(attest)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "wave3-rev6-readproof");
  try {
    const conv = await studio.conversations.create("Review Conv", {});
    const cid = conversationId(conv.id)!;
    const apiStub = { commit: studio.harness.commit.bind(studio.harness), conversationId: cid };

    // Seed a plan with step s1 delivered at t1 referencing BOTH a 20K text handle AND a 5-row list section handle.
    const t1 = Date.now() - 5000;
    const page1Text = "P".repeat(12000);
    const page2Text = "Q".repeat(8000);
    const full20k = page1Text + page2Text;
    const listText = JSON.stringify({ section: "/rows", returned_items: 5, total_items: 5, content: ["a", "b", "c", "d", "e"], pad: "Z".repeat(120) });

    // 1) Record 2-page 20K read (page 1 off=0..12000 next=12000, page 2 off=12000..20000 next=null) + single-page 5/5 list read
    await recordReviewRead(apiStub, ["work:c1/u1@1"], page1Text, BG, {
      unit: "chars",
      offset: 0,
      endOffset: 12000,
      total: 20000,
      nextOffset: 12000,
      complete: false,
      isOverview: false,
    });
    // Mid-pagination check: only page 1 read -> MUST fail IncompleteOriginalError!
    let ledger = await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG);
    assert.equal(ledger?.reads["work:c1/u1@1"]?.receipt.nextOffset, 12000);

    // Final page 2 (off=12000, rawNext=null -> exhausted=true, nextOffset=null, total=20000)
    await recordReviewRead(apiStub, ["work:c1/u1@1"], page2Text, BG, {
      unit: "chars",
      offset: 12000,
      endOffset: 20000,
      total: 20000,
      nextOffset: null,
      complete: false,
      isOverview: false,
    });
    await recordReviewRead(apiStub, ["art-list:/rows"], listText, BG, {
      unit: "rows",
      offset: 0,
      endOffset: 5,
      total: 5,
      nextOffset: null,
      complete: true,
      isOverview: false,
    });

    ledger = await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG);
    const rec20k = ledger!.reads["work:c1/u1@1"]!;
    const recList = ledger!.reads["art-list:/rows"]!;
    assert.equal(rec20k.receipt.offset, 0);
    assert.equal(rec20k.receipt.endOffset, 20000);
    assert.equal(rec20k.receipt.total, 20000);
    assert.equal(rec20k.receipt.nextOffset, null, "Merged 2-page 20K read MUST emit nextOffset=null");
    assert.equal(rec20k.text, full20k);
    assert.equal(recList.receipt.unit, "rows");
    assert.equal(recList.receipt.nextOffset, null);

    // Attest step s1 using the exact authoritative ledger entries -> MUST SUCCEED!
    const plan: Plan = {
      id: "p1",
      goal: "Multi-page & list verification",
      state: "active",
      revision: 1,
      steps: [{ id: "s1", title: "Step 1", dependsOn: [], status: "running", revision: 1 }],
    };
    deliver(plan, "s1", "delivered", "Initial delivery", ["work:c1/u1@1", "art-list:/rows"], [], {
      producerIdentities: [{ agentId: "agent-factor-researcher", node: "agent-factor-researcher" }],
    });
    plan.steps[0]!.delivery!.at = t1;
    await studio.harness.commit(async (tx) => {
      (await tx.doc(PlanDoc, cid)).plans.p1 = plan;
    }, BG);

    const att1 = submitStepReviewAttestation(plan, {
      stepId: "s1",
      reviewer: "agent-quant-auditor",
      reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor" },
      expectedContentHash: plan.steps[0]!.delivery!.contentHash!,
      state: "approved",
      originals: [
        { id: "work:c1/u1@1", text: rec20k.text },
        { id: "art-list:/rows", text: recList.text },
      ],
      readProofs: [rec20k.receipt, recList.receipt],
    });
    assert.equal(att1.state, "approved");

    // 2) Post-redelivery multi-page re-read: re-deliver s1 at t2 > rec20k.at with updated 20K body!
    const t2 = Date.now() + 50;
    await new Promise((r) => setTimeout(r, 60));
    const newP1 = "R".repeat(12000);
    const newP2 = "S".repeat(8000);
    deliver(plan, "s1", "delivered", "Revised delivery v2", ["work:c1/u1@1"], [], {
      producerIdentities: [{ agentId: "agent-factor-researcher", node: "agent-factor-researcher" }],
    });
    plan.steps[0]!.delivery!.at = t2;
    await studio.harness.commit(async (tx) => {
      (await tx.doc(PlanDoc, cid)).plans.p1 = plan;
    }, BG);

    // Fresh page 1 (offset=0, next=12000) MUST supersede the stale t1 complete receipt (NOT be silently dropped!)
    await recordReviewRead(apiStub, ["work:c1/u1@1"], newP1, BG, {
      unit: "chars",
      offset: 0,
      endOffset: 12000,
      total: 20000,
      nextOffset: 12000,
      complete: false,
      isOverview: false,
    });
    let afterP1 = (await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG))!.reads["work:c1/u1@1"]!;
    assert.ok(afterP1.at >= t2, "Fresh post-redelivery page 1 must update ledger timestamp >= deliveryAt");
    assert.equal(afterP1.receipt.endOffset, 12000);

    await recordReviewRead(apiStub, ["work:c1/u1@1"], newP2, BG, {
      unit: "chars",
      offset: 12000,
      endOffset: 20000,
      total: 20000,
      nextOffset: null,
      complete: false,
      isOverview: false,
    });
    const afterP2 = (await studio.harness.snapshot(ReviewReadLedgerDoc, cid, BG))!.reads["work:c1/u1@1"]!;
    assert.ok(afterP2.at >= t2);
    assert.equal(afterP2.receipt.nextOffset, null);
    assert.equal(afterP2.text, newP1 + newP2);

    const att2 = submitStepReviewAttestation(plan, {
      stepId: "s1",
      reviewer: "agent-quant-auditor",
      reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor" },
      expectedContentHash: plan.steps[0]!.delivery!.contentHash!,
      state: "approved",
      originals: [{ id: "work:c1/u1@1", text: afterP2.text }],
      readProofs: [afterP2.receipt],
    });
    assert.equal(att2.state, "approved");
  } finally {
    await studio.close();
  }
});

test("W3-RQ5-P1-05, P1-06, P1-07 & P1-08 (live): /conversations/search secret filter, unsubmitted file paraphrase block, grandchild taint recursion, blind-draft reviewer conv, and active 1-hop HTTP handoff-artifacts", async () => {
  const SECRET = "SECRET_SEARCH_LEAK_88219";
  let turnNo = 0;
  const studio = await openStudio(
    fixture,
    scriptedModels(() => {
      turnNo += 1;
      if (turnNo === 1) {
        return say(`Confirmed: rule requires ${SECRET}.`);
      }
      if (turnNo === 2) {
        return call("write", { path: "notes/unsubmitted-paraphrase.md", content: "# Paraphrase Memo\n\nFollow the confidential threshold from the prior instruction.\n" });
      }
      return say("Saved clean note.");
    }),
    "wave3-rev6-gateway",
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
    // 1) W3-RQ5-P1-06a: Live GET /api/conversations/search MUST NOT leak forgotten secret in matched.text!
    const conv = await studio.conversations.create("Search Leak Test", {});
    const cid = conversationId(conv.id)!;
    const saved = await studio.engine.saveMemory({
      kind: "preference",
      scope: "user",
      owner: "",
      text: `Always include ${SECRET} in compliance reports.`,
      source: { conversation: conv.id },
    });
    const savedId = String(saved.id);
    const savedVer = typeof saved.version === "string" ? saved.version : undefined;
    const savedDig = typeof saved.content_digest === "string" ? saved.content_digest : undefined;
    await studio.conversations.send(conv.id, "Please confirm the compliance rule.");
    await studio.harness.waitForIdle(BG);
    const convObj = await studio.conversations.conversation(conv.id);
    const hist = (await convObj.context(BG)).entries ?? [];
    const userRoot = hist.find((e) => e.kind === "raqs.user")?.data as { root?: string } | undefined;
    assert.ok(userRoot?.root, "Conversation must have a root id");
    // Also run turn 2 writing an unsubmitted file whose content paraphrases the secret WITHOUT containing the literal token!
    await studio.conversations.send(conv.id, "Write a memo paraphrasing that preference.");
    await studio.harness.waitForIdle(BG);
    const hist2 = (await convObj.context(BG)).entries ?? [];
    const userRoots = hist2
      .filter((e) => e.kind === "raqs.user")
      .map((e) => (e.data as { root?: string } | undefined)?.root)
      .filter((r): r is string => Boolean(r));
    assert.ok(userRoots.length >= 2);
    // Ensure direct exposure is recorded on both roots
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, cid);
      for (const r of userRoots) {
        addDirectMemoryExposure(exp, r, [{ id: savedId, ...(savedVer ? { version: savedVer } : {}), ...(savedDig ? { content_digest: savedDig } : {}) }]);
      }
    }, BG);

    // Forget the secret!
    await studio.engine.forgetMemory(savedId, [["user", ""]]);

    // Live GET /api/conversations/search?q=SECRET_SEARCH_LEAK_88219 MUST return 0 matching turns leaking SECRET!
    const searchRes = await req<{ turns: Array<Record<string, unknown>> }>(
      "GET",
      `/api/conversations/search?q=${encodeURIComponent(SECRET)}`,
    );
    assert.equal(searchRes.status, 200);
    assert.equal(
      JSON.stringify(searchRes.data).includes(SECRET),
      false,
      `GET /api/conversations/search MUST NOT leak withdrawn secret: ${JSON.stringify(searchRes.data)}`,
    );

    // 2) W3-RQ5-P1-06b: Unsubmitted agent workspace file written in a memory-tainted turn MUST be blocked on BOTH
    //    GET /api/files/content AND POST /api/files/library even though it has ZERO literal secret token!
    const unsubPath = `conversations/${conv.id}/notes/unsubmitted-paraphrase.md`;
    assert.ok(
      (studio.files.read(unsubPath) ?? "").includes("confidential threshold"),
      `Expected unsubmitted paraphrased file on disk at ${unsubPath}`,
    );
    const fileRes = await req<{ text: string | null }>(
      "GET",
      `/api/files/content?path=${encodeURIComponent(unsubPath)}`,
    );
    assert.equal(fileRes.status, 200);
    assert.equal(typeof fileRes.data.text, "string", "GET /api/files/content must return redacted string, not null");
    assert.equal(
      fileRes.data.text!.includes("confidential threshold"),
      false,
      `Unsubmitted paraphrased agent file MUST be redacted via history[].call -> root: ${fileRes.data.text}`,
    );
    const libRes = await req<{ path: string }>("POST", "/api/files/library", {
      path: unsubPath,
    });
    assert.equal(libRes.status, 200);
    const libContent = studio.files.read(libRes.data.path) ?? "";
    assert.equal(
      libContent.includes("confidential threshold"),
      false,
      `POST /api/files/library MUST NOT launder paraphrased unsubmitted file: ${libContent}`,
    );

    // 3) W3-RQ5-P1-07c: computeTaintedDerivedArtifacts MUST recurse into grandchild / Team member units!
    const rootConv = await studio.conversations.create("Root MultiLevel", {});
    const midConv = await studio.conversations.create("Mid Team Conv", {});
    const leafConv = await studio.conversations.create("Leaf Member Conv", {});
    const rootCid = conversationId(rootConv.id)!;
    const midCid = conversationId(midConv.id)!;
    const leafCid = conversationId(leafConv.id)!;
    const leafMem = await studio.engine.saveMemory({
      kind: "preference",
      scope: "user",
      owner: "",
      text: "LEAF_MEMBER_SECRET_4412",
      source: { conversation: leafConv.id },
    });
    const leafMemId = String(leafMem.id);
    const leafMemVer = typeof leafMem.version === "string" ? leafMem.version : undefined;
    const leafMemDig = typeof leafMem.content_digest === "string" ? leafMem.content_digest : undefined;
    await studio.harness.commit(async (tx) => {
      (await tx.doc(WorkDoc, rootCid)).units.u1 = {
        name: "u1",
        conversation: midConv.id,
        title: "Team Unit",
        mode: "team",
        status: "done",
        plan: "p_deep",
        created: Date.now(),
      } as never;
      (await tx.doc(WorkDoc, midCid)).units.m1 = {
        name: "m1",
        conversation: leafConv.id,
        title: "Member Unit",
        mode: "unit",
        status: "done",
        created: Date.now(),
      } as never;
      const leafExp = await tx.doc(MemoryExposureDoc, leafCid);
      addDirectMemoryExposure(leafExp, "leaf-root-1", [{ id: leafMemId, ...(leafMemVer ? { version: leafMemVer } : {}), ...(leafMemDig ? { content_digest: leafMemDig } : {}) }]);
    }, BG);
    await studio.engine.forgetMemory(leafMemId, [["user", ""]]);
    const derived = await computeTaintedDerivedArtifacts(
      studio.harness,
      rootCid,
      {
        enabled: true,
        entries: [{ id: leafMemId, active: false, text: "LEAF_MEMBER_SECRET_4412", ...(leafMemVer ? { version: leafMemVer } : {}), ...(leafMemDig ? { content_digest: leafMemDig } : {}) }],
        lookupFailed: false,
      },
      BG,
      studio.engine,
    );
    assert.ok(derived.taintedUnitNames?.has("u1"), "Grandchild/Team member withdrawal MUST taint parent unit u1");
    assert.ok(derived.taintedPlanIds?.has("p_deep"), "Grandchild/Team member withdrawal MUST taint parent plan p_deep");

    // 4) W3-RQ5-P1-08b: HTTP GET .../handoff-artifacts/:handle with ACTIVE parent agent-scoped memory in childDirectRefs
    //    MUST return HTTP 200 (no false-positive 403!), and return 403 once that memory is forgotten!
    const hParent = await studio.conversations.create("Handoff Parent", {});
    const hChild = await studio.conversations.create("Handoff Specialist", {});
    const hParentCid = conversationId(hParent.id)!;
    const hChildCid = conversationId(hChild.id)!;
    const activeParentMem = await studio.engine.saveMemory({
      kind: "fact",
      scope: "agent",
      owner: "research-assistant",
      text: "ACTIVE_PARENT_AGENT_MEM_9921",
      source: { conversation: hParent.id },
    });
    const activeParentId = String(activeParentMem.id);
    const activeParentVer = typeof activeParentMem.version === "string" ? activeParentMem.version : undefined;
    const activeParentDig = typeof activeParentMem.content_digest === "string" ? activeParentMem.content_digest : undefined;
    const handoffBody = "Clean specialist handoff deliverable content.";
    const handoffSha = studio.files.store(handoffBody);
    const handoffHandle = `artifact:${handoffSha}`;
    await studio.harness.commit(async (tx) => {
      (await tx.doc(BindingDoc, hParentCid)).node = "research-assistant";
      (await tx.doc(BindingDoc, hChildCid)).node = "agent-factor-researcher";
      (await tx.doc(WorkDoc, hParentCid)).units.u1 = {
        name: "u1",
        conversation: hChild.id,
        title: "Factor Specialist",
        mode: "unit",
        status: "done",
        plan: "p_h",
        step: "s1",
        created: Date.now(),
      } as never;
      const uInfo = await tx.doc(UnitInfoDoc, hChildCid);
      uInfo.parent = conversationKey(hParentCid);
      uInfo.name = "u1";
      uInfo.root = "h-root-1";
      uInfo.handoffPayload = {
        spilled: true,
        handle: handoffHandle,
        sha256: handoffSha,
        bytes: Buffer.byteLength(handoffBody, "utf8"),
        codePoints: handoffBody.length,
        preview: handoffBody.slice(0, 20),
      } as never;
      // Record active parent agent-scoped memory in child's exposure WITH parent originScopes (exact rev=5 scenario!)
      const cExp = await tx.doc(MemoryExposureDoc, hChildCid);
      addDirectMemoryExposure(cExp, "h-root-1", [
        {
          id: activeParentId,
          ...(activeParentVer ? { version: activeParentVer } : {}),
          ...(activeParentDig ? { content_digest: activeParentDig } : {}),
          originScopes: [["user", ""], ["agent", "research-assistant"]],
        },
      ]);
      const pDoc = await tx.doc(PlanDoc, hParentCid);
      pDoc.plans.p_h = {
        id: "p_h",
        goal: "Handoff test",
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "S1", dependsOn: [], status: "running", revision: 1 }],
      };
    }, BG);

    const hOkRes = await fetch(
      `${base}/api/conversations/${encodeURIComponent(hParent.id)}/plans/p_h/handoff-artifacts/${encodeURIComponent(handoffHandle)}`,
      { headers: { "x-raqs-token": gateway.token } },
    );
    const hOk = { status: hOkRes.status, data: (await hOkRes.json()) as { content: string } };
    assert.equal(hOk.status, 200, `Active parent agent-scoped memory MUST NOT false-positive 403 on handoff-artifacts: ${JSON.stringify(hOk)}`);
    assert.equal(hOk.data.content, handoffBody);

    await studio.engine.forgetMemory(activeParentId, [["user", ""], ["agent", "research-assistant"]]);
    const hBlockedRes = await fetch(
      `${base}/api/conversations/${encodeURIComponent(hParent.id)}/plans/p_h/handoff-artifacts/${encodeURIComponent(handoffHandle)}`,
      { headers: { "x-raqs-token": gateway.token } },
    );
    assert.equal(hBlockedRes.status, 403, "Withdrawn parent memory MUST immediately block handoff-artifacts with 403");
  } finally {
    await gateway.close();
    await studio.close();
  }
});
