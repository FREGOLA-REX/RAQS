/**
 * Wave 3 Rev 8 Closure Integration Suite (`RAQS-v0.5 rev=8`).
 *
 * Unmocked positive + negative integration regressions covering ALL Studio findings from rev=7:
 * - W3-RQ7-P1-04:
 *   (a) Pre-redelivery (t1) Page 1 + post-redelivery (t2) Page 2 MUST NOT merge across `latestDelAt`
 *       in `recordReviewRead()`; only re-reading BOTH Page 1 and Page 2 after t2 yields a complete receipt.
 *   (b) Team Lead (`C1`) owning its own plan `p1` (without step `s1`) MUST NOT shadow Root (`C0`)'s
 *       plan `p1` (with step `s1`) in `resolvePlanOwnerConversation()`.
 * - W3-RQ7-P1-05:
 *   Slice/section/spaced handle forms (`"u1[0:10]"`, `"unit: u1"`, `"u1:/summary"`) normalize cleanly to
 *   `"u1"` in `normalizeUnitHandle`, `pinWorkEvidence`, and live `plan_deliver` (`producerIdentities`).
 * - W3-RQ7-P1-06:
 *   (a) Active cross-origin `delegatedRefs` on `GET /api/conversations/:id/handoff-artifacts/:handle`
 *       returns HTTP 200 (no false-positive 403!), while forgetting the upstream origin memory yields 403.
 *   (b) Multi-round same-reviewer blind drafts (`round 1` vs `round 2`, same `reviewer`, different
 *       `commitHash`/`id`) BOTH scrub their forgotten memories independently on `POST .../blind-drafts`.
 *   (c) Same-conversation reviewer (`revConvStr === ownerKey`) paraphrase of forgotten memory IS scrubbed
 *       by `GET .../tasks`, `GET .../plans/p1/audit-export`, `POST .../blind-drafts`, and live `plan_review`.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId, conversationKey } from "../src/agent/documents.ts";
import {
  addDirectMemoryExposure,
  MemoryExposureDoc,
  sanitizePlanView,
  scopesOf,
} from "../src/agent/memory.ts";
import {
  deliver,
  normalizeUnitHandle,
  PlanDoc,
  recordReviewRead,
  resolvePlanOwnerConversation,
  revealBlindDrafts,
  ReviewReadLedgerDoc,
  sealBlindDraft,
  submitStepReviewAttestation,
  unfoundHandles,
  type Plan,
} from "../src/agent/plan.ts";
import { replyHasLanguageDrift, schema as codexSchema, selectStructuredAgentReply } from "../src/models/codex.ts";
import { ROOT } from "../src/agents/organization.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { IncompleteOriginalError } from "../src/team/adjudication.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture.close();
});

test("W3-RQ7-P1-04: Pre-t2 Page 1 + Post-t2 Page 2 blocked; Team Lead p1 does not shadow Root p1/s1", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "wave3-rev8-p1-04");
  try {
    const rootConv = await studio.conversations.create("Root Plan Conv", {});
    const rootId = conversationId(rootConv.id)!;
    const leadConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const leadId = leadConv.id;
    const revConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const revId = revConv.id;

    const t1 = Date.now() - 8_000;
    const p1Text = "A".repeat(12_000);
    const p2Text = "B".repeat(8_000);
    const full20k = p1Text + p2Text;

    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, rootId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, leadId), { kind: "workspace", node: "agent-research-director" });
      Object.assign(await tx.doc(BindingDoc, revId), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(UnitInfoDoc, leadId), {
        name: "u_lead",
        parent: rootConv.id,
        root: `${rootConv.id}/r1`,
        title: "Team Lead",
        depth: 1,
      });
      Object.assign(await tx.doc(UnitInfoDoc, revId), {
        name: "u_rev",
        parent: conversationKey(leadId),
        root: `${rootConv.id}/r1`,
        title: "Quant Auditor",
        depth: 2,
      });

      const rootPlan: Plan = {
        id: "p1",
        goal: "Root IC Plan",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Factor Design", status: "running", dependsOn: [], revision: 1 }],
      };
      deliver(rootPlan, "s1", "delivered", "Delivery v1", ["art-split-20k"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "991" }],
      });
      rootPlan.steps[0]!.delivery!.at = t1;
      (await tx.doc(PlanDoc, rootId)).plans.p1 = rootPlan;

      const leadPlan: Plan = {
        id: "p1",
        goal: "Team Lead Local Sub-Plan (no s1)",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "sub_only", title: "Local Sub Step", status: "pending", dependsOn: [], revision: 1 }],
      };
      (await tx.doc(PlanDoc, leadId)).plans.p1 = leadPlan;
    }, BG);

    // 1) resolvePlanOwnerConversation(revId, "p1", ..., "s1") MUST skip leadId (no step s1) and resolve rootId!
    const resolved = await resolvePlanOwnerConversation(
      studio.harness,
      revId,
      "p1",
      {
        callerUnit: async (reader: Parameters<typeof resolvePlanOwnerConversation>[0], id: Parameters<typeof resolvePlanOwnerConversation>[1], ctx: Parameters<typeof resolvePlanOwnerConversation>[4]) => {
          const info = await reader.snapshot(UnitInfoDoc, id, ctx);
          return info?.parent ? { parent: info.parent, name: info.name } : undefined;
        },
      } as never,
      BG,
      "s1",
    );
    assert.equal(resolved, rootId, "Team Lead's plan p1 without step s1 must NOT shadow Root's plan p1/s1");

    // 2) Record ONLY Page 1 BEFORE redelivery (t1)
    const revApi = { commit: studio.harness.commit.bind(studio.harness), conversationId: revId };
    await recordReviewRead(revApi, ["art-split-20k"], p1Text, BG, {
      unit: "chars",
      offset: 0,
      endOffset: 12_000,
      total: 20_000,
      nextOffset: 12_000,
      complete: false,
    });

    const t2 = Date.now() - 500;
    await studio.harness.commit(async (tx) => {
      const ledger = await tx.doc(ReviewReadLedgerDoc, revId);
      for (const rec of Object.values(ledger.reads)) rec.at = t1 + 100;
      const planDoc = await tx.doc(PlanDoc, rootId);
      deliver(planDoc.plans.p1!, "s1", "delivered", "Delivery v2 redelivered", ["art-split-20k"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "991" }],
      });
      planDoc.plans.p1!.steps[0]!.delivery!.at = t2;
    }, BG);

    // Record ONLY Page 2 AFTER redelivery (t2): MUST NOT merge with pre-t2 Page 1!
    await recordReviewRead(revApi, ["art-split-20k"], p2Text, BG, {
      unit: "chars",
      offset: 12_000,
      endOffset: 20_000,
      total: 20_000,
      nextOffset: null,
      complete: false,
    });
    const partialLedger = await studio.harness.snapshot(ReviewReadLedgerDoc, revId, BG);
    const partialRec = partialLedger?.reads["art-split-20k"];
    assert.ok(partialRec, "expected partial post-t2 ledger record");
    assert.equal(partialRec.receipt.offset, 12_000, "Pre-t2 Page 1 must NOT contiguously merge into post-t2 Page 2 receipt");

    const snapV2 = (await studio.harness.snapshot(PlanDoc, rootId, BG))!.plans.p1!;
    assert.throws(
      () =>
        submitStepReviewAttestation(snapV2, {
          stepId: "s1",
          reviewer: "agent-quant-auditor",
          reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(revId) },
          state: "approved",
          expectedContentHash: snapV2.steps[0]!.delivery!.contentHash!,
          originals: [{ id: "art-split-20k", text: full20k }],
          readProofs: [partialRec.receipt],
          quotedCitations: [{ sourceId: "art-split-20k", quote: "BBBBBBBB" }],
        }),
      (err: unknown) => err instanceof IncompleteOriginalError || /Incomplete|offset|range|receipt|coverage/i.test(String(err)),
      "Pre-t2 Page 1 + post-t2 Page 2 must be rejected",
    );

    // Re-read Page 1 AND Page 2 BOTH after t2 -> MUST merge cleanly and approve!
    await recordReviewRead(revApi, ["art-split-20k"], p1Text, BG, {
      unit: "chars",
      offset: 0,
      endOffset: 12_000,
      total: 20_000,
      nextOffset: 12_000,
      complete: false,
    });
    await recordReviewRead(revApi, ["art-split-20k"], p2Text, BG, {
      unit: "chars",
      offset: 12_000,
      endOffset: 20_000,
      total: 20_000,
      nextOffset: null,
      complete: false,
    });
    const fullLedger = await studio.harness.snapshot(ReviewReadLedgerDoc, revId, BG);
    const fullRec = fullLedger?.reads["art-split-20k"];
    assert.ok(fullRec && fullRec.at >= t2);
    assert.equal(fullRec.receipt.offset, 0);
    assert.equal(fullRec.receipt.endOffset, 20_000);

    const att = submitStepReviewAttestation(snapV2, {
      stepId: "s1",
      reviewer: "agent-quant-auditor",
      reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(revId) },
      state: "approved",
      expectedContentHash: snapV2.steps[0]!.delivery!.contentHash!,
      originals: [{ id: "art-split-20k", text: full20k }],
      readProofs: [fullRec.receipt],
      quotedCitations: [{ sourceId: "art-split-20k", quote: "AAAABBBB" }],
    });
    assert.equal(att.state, "approved");
  } finally {
    await studio.close();
  }
});

test("W3-RQ7-P1-05: Slice/section/spaced handle normalization pins unit & populates producerIdentities", async () => {
  assert.equal(normalizeUnitHandle(" u1[0:10] ").localUnit, "u1");
  assert.equal(normalizeUnitHandle("unit: u1").localUnit, "u1");
  assert.equal(normalizeUnitHandle("u1:/summary").localUnit, "u1");
  assert.equal(normalizeUnitHandle("unit:u2[5:15]").localUnit, "u2");
  // W3-RQ8-P1-03 + Pre-Seal P1 #4: `./u1`, `file:u1`, `output:u1`, `file:./u1`, AND prefixed `file:work:1/u1@5` / `output:work:1/u1@5`
  assert.equal(normalizeUnitHandle("./u1").localUnit, "u1");
  assert.equal(normalizeUnitHandle("file:u1").localUnit, "u1");
  assert.equal(normalizeUnitHandle("output:u1").localUnit, "u1");
  assert.equal(normalizeUnitHandle("file:./u1[0:5]").localUnit, "u1");
  assert.deepEqual(normalizeUnitHandle("file:work:1/u1@5").workRef, { owner: "1", unit: "u1" });
  assert.equal(normalizeUnitHandle("file:work:1/u1@5").stripped, "work:1/u1@5");
  assert.deepEqual(normalizeUnitHandle("output:work:1/u1@5").workRef, { owner: "1", unit: "u1" });
  assert.deepEqual(normalizeUnitHandle("./work:1/u1@5").workRef, { owner: "1", unit: "u1" });

  const deliverResults: { isError: boolean; text: string }[] = [];
  const models = scriptedModels((req) => {
    if (req.last.role === "user" && req.text.includes("DELIVER_NORM")) {
      return call("plan_deliver", {
        plan: "p1",
        step: "s1",
        status: "delivered",
        summary: "Delivered using slice and spaced unit handles",
        evidence: ["u1[0:10]", "unit: u1", "u1:/summary"],
      });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "plan_deliver") {
      deliverResults.push({ isError: Boolean(req.last.isError), text: req.text });
      return say("Plan delivery recorded.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "wave3-rev8-p1-05");
  try {
    const conv = await studio.conversations.create("Handle Norm Conv", {});
    const convId = conversationId(conv.id)!;
    const unitConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const unitId = unitConv.id;

    // Publish one real native raqs.work-result log entry for u1 so pinWorkEvidence resolves it cleanly.
    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, convId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, unitId), { kind: "workspace", node: "agent-factor-researcher" });
      const pubEntry = await tx.appendEntry(convId, {
        kind: "raqs.work-result",
        data: {
          unit: "u1",
          conversation: conversationKey(unitId),
          status: "done",
          text: "Factor signal tested and validated.",
          files: [],
        },
        model: [],
      });
      const work = await tx.doc(WorkDoc, convId);
      work.units.u1 = {
        conversation: conversationKey(unitId),
        title: "Factor Specialist",
        mode: "general",
        status: "done",
        anchor: Number(pubEntry.id),
        created: Date.now() - 1000,
        origin: `${conv.id}/r1`,
        agent: { id: "agent-factor-researcher", name: "Factor Researcher", version: "1" },
        publications: [Number(pubEntry.id)],
      } as never;
      (await tx.doc(PlanDoc, convId)).plans.p1 = {
        id: "p1",
        goal: "Norm Plan",
        root: `${conv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [
          {
            id: "s1",
            title: "Build Factor",
            status: "running",
            dependsOn: [],
            revision: 1,
          },
        ],
      };
    }, BG);

    const handle = await studio.conversations.conversation(conv.id);
    const sub = await handle.submit({ type: "input", content: "DELIVER_NORM for u1", requestId: "norm-del-1" }, BG);
    await sub.wait(BG);

    const res = deliverResults.at(-1);
    assert.ok(res && !res.isError, `Expected plan_deliver to succeed, got: ${JSON.stringify(res)}`);
    const planSnap = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    const prod = planSnap.steps[0]?.delivery?.producerIdentities ?? [];
    assert.ok(
      prod.some((p) => p.agentId === "agent-factor-researcher" || p.node === "agent-factor-researcher"),
      `Expected specialist recorded in producerIdentities from slice/spaced/section unit handles: ${JSON.stringify(prod)}`,
    );
  } finally {
    await studio.close();
  }
});

test("W3-RQ7-P1-06 / W3-RQ8-P1-06: Active cross-origin handoff-artifacts HTTP 200, multi-round blind-drafts & real plan_review scrub", async () => {
  const planReviewOutputs: { action: string; isError: boolean; text: string; details?: unknown }[] = [];
  const models = scriptedModels((req) => {
    if (req.last.role === "user" && req.text.includes("AUDIT_PLAN_P1")) {
      return call("plan_review", { plan: "p1", action: "audit_projection" });
    }
    if (req.last.role === "user" && req.text.includes("LIST_BLIND_P1")) {
      return call("plan_review", { plan: "p1", step: "s1", action: "list_blind" });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "plan_review") {
      planReviewOutputs.push({
        action: req.text.includes("Visible blind drafts") ? "list_blind" : "audit_projection",
        isError: Boolean(req.last.isError),
        text: req.text,
        details: req.last.details,
      });
      return say("Plan review read.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "wave3-rev8-p1-06");
  const gw = await startGateway(studio, { port: 0 });
  const baseUrl = `http://127.0.0.1:${gw.port}`;
  const headers = { "content-type": "application/json", "x-raqs-token": gw.token };
  try {
    const rootConv = await studio.conversations.create("Rev8 Scrub Conv", {});
    const rootId = conversationId(rootConv.id)!;
    const spec1Conv = await studio.conversations.create("Spec1 Conv", {});
    const spec1Id = conversationId(spec1Conv.id)!;
    const spec2Conv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const spec2Id = spec2Conv.id;
    const rev1Conv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const rev1Id = rev1Conv.id;
    const rev2Conv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const rev2Id = rev2Conv.id;

    // 1) Active cross-origin handoff-artifacts HTTP 200 -> forget upstream -> HTTP 403
    const mRoot = await studio.engine.saveMemory({
      scope: "agent",
      owner: ROOT,
      kind: "fact",
      text: "Root active cross-origin memo ACTIVE_ROOT_XO_901",
      source: { conversation: rootConv.id },
    });
    const mRootId = String(mRoot.id);
    const rootScopes = scopesOf({ kind: "workspace", node: ROOT });

    const payloadBody = "Cross-origin handoff artifact body with active upstream root memory.";
    const sha = studio.files.store(payloadBody);
    const handle = `artifact:${sha}`;

    // 2) Two forgotten memories for same reviewer across 2 different round conversations (rev1Id vs rev2Id)
    const mRev1 = await studio.engine.saveMemory({
      scope: "agent",
      owner: "agent-quant-auditor",
      kind: "fact",
      text: "Secret round1 reviewer note ALPHA_SECRET_R1_991",
      source: { conversation: conversationKey(rev1Id) },
    });
    const mRev2 = await studio.engine.saveMemory({
      scope: "agent",
      owner: "agent-quant-auditor",
      kind: "fact",
      text: "Secret round2 reviewer note BETA_SECRET_R2_992",
      source: { conversation: conversationKey(rev2Id) },
    });
    // 3) Same-conv (rootId) reviewer forgotten memory with paraphrase
    const mSameConv = await studio.engine.saveMemory({
      scope: "agent",
      owner: ROOT,
      kind: "fact",
      text: "Private root reviewer memo GAMMA_SECRET_SAME_993",
      source: { conversation: rootConv.id },
    });
    const revScopes = scopesOf({ kind: "workspace", node: "agent-quant-auditor" });

    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, rootId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, spec1Id), { kind: "workspace", node: "agent-factor-researcher" });
      Object.assign(await tx.doc(BindingDoc, spec2Id), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(BindingDoc, rev1Id), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(BindingDoc, rev2Id), { kind: "workspace", node: "agent-quant-auditor" });

      Object.assign(await tx.doc(UnitInfoDoc, spec2Id), {
        name: "u_spec2",
        parent: conversationKey(spec1Id),
        root: `${rootConv.id}/r1`,
        title: "Spec 2",
        depth: 2,
        delegationMemoryRefs: [
          { id: mRootId, version: String(mRoot.version ?? ""), content_digest: String(mRoot.content_digest ?? ""), originScopes: rootScopes },
        ],
        handoffPayload: { spilled: true, handle, sha256: sha, chars: payloadBody.length },
      });
      (await tx.doc(PlanDoc, spec1Id)).plans.p1 = {
        id: "p1",
        goal: "Spec1 Plan",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Delegated Step", status: "running", dependsOn: [], revision: 1 }],
      };
      (await tx.doc(WorkDoc, spec1Id)).units.u_spec2 = {
        conversation: conversationKey(spec2Id),
        title: "Spec 2",
        mode: "general",
        status: "running",
        plan: "p1",
        step: "s1",
        anchor: 1,
        created: Date.now(),
        origin: `${rootConv.id}/r1`,
      } as never;

      const rev1Exp = await tx.doc(MemoryExposureDoc, rev1Id);
      addDirectMemoryExposure(rev1Exp, "r1", [
        { id: String(mRev1.id), version: String(mRev1.version ?? ""), content_digest: String(mRev1.content_digest ?? ""), originScopes: revScopes },
      ]);
      rev1Exp.known[String(mRev1.id)] = { id: String(mRev1.id), text: String(mRev1.text ?? ""), version: String(mRev1.version ?? ""), content_digest: String(mRev1.content_digest ?? "") };

      const rev2Exp = await tx.doc(MemoryExposureDoc, rev2Id);
      addDirectMemoryExposure(rev2Exp, "r2", [
        { id: String(mRev2.id), version: String(mRev2.version ?? ""), content_digest: String(mRev2.content_digest ?? ""), originScopes: revScopes },
      ]);
      rev2Exp.known[String(mRev2.id)] = { id: String(mRev2.id), text: String(mRev2.text ?? ""), version: String(mRev2.version ?? ""), content_digest: String(mRev2.content_digest ?? "") };

      const sameExp = await tx.doc(MemoryExposureDoc, rootId);
      addDirectMemoryExposure(sameExp, "r-same", [
        { id: String(mSameConv.id), version: String(mSameConv.version ?? ""), content_digest: String(mSameConv.content_digest ?? ""), originScopes: rootScopes },
      ]);
      sameExp.known[String(mSameConv.id)] = { id: String(mSameConv.id), text: String(mSameConv.text ?? ""), version: String(mSameConv.version ?? ""), content_digest: String(mSameConv.content_digest ?? "") };

      const plan: Plan = {
        id: "p1",
        goal: "Scrub Plan",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Audited Step", status: "running", dependsOn: [], revision: 1 }],
      };
      deliver(plan, "s1", "delivered", "Delivered clean", ["art-1"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "887" }],
      });
      const hash1 = plan.steps[0]!.delivery!.contentHash!;

      // Round 1 blind draft from rev1Id, then Round 2 blind draft from rev2Id under SAME reviewer name!
      sealBlindDraft(plan, {
        stepId: "s1",
        reviewer: "agent-quant-auditor",
        reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(rev1Id) },
        expectedContentHash: hash1,
        draftPayload: "Round 1 leaked ALPHA_SECRET_R1_991 and paraphrased first review",
      });
      deliver(plan, "s1", "delivered", "Delivered clean round 2", ["art-1"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "887" }],
      });
      const hash2 = plan.steps[0]!.delivery!.contentHash!;
      sealBlindDraft(plan, {
        stepId: "s1",
        reviewer: "agent-quant-auditor",
        reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(rev2Id) },
        expectedContentHash: hash2,
        draftPayload: "Round 2 leaked BETA_SECRET_R2_992 and paraphrased second review",
      });
      // Same-conv reviewer blind draft (paraphrase only — no literal token!)
      sealBlindDraft(plan, {
        stepId: "s1",
        reviewer: ROOT,
        reviewerIdentity: { agentId: ROOT, node: ROOT, unitConversation: rootConv.id },
        expectedContentHash: hash2,
        draftPayload: "Paraphrased private root reviewer memo without literal token",
      });
      revealBlindDrafts(plan, "s1", ["agent-quant-auditor", ROOT]);
      const rootPlanDoc = await tx.doc(PlanDoc, rootId);
      rootPlanDoc.plans.p1 = plan;
      rootPlanDoc.order = ["p1"];
    }, BG);

    // (a) Active cross-origin handoff artifact MUST return HTTP 200 (no false-positive 403!)
    const resp200 = await fetch(`${baseUrl}/api/conversations/${encodeURIComponent(conversationKey(spec1Id))}/plans/p1/handoff-artifacts/${encodeURIComponent(handle)}`, { headers });
    assert.equal(resp200.status, 200, `Expected HTTP 200 for active cross-origin delegatedRefs, got ${resp200.status}: ${await resp200.text()}`);

    // Forget mRoot -> MUST now fail closed with HTTP 403!
    await studio.engine.forgetMemory(mRootId, rootScopes);
    const resp403 = await fetch(`${baseUrl}/api/conversations/${encodeURIComponent(conversationKey(spec1Id))}/plans/p1/handoff-artifacts/${encodeURIComponent(handle)}`, { headers });
    assert.equal(resp403.status, 403, `Expected HTTP 403 after forgetting upstream root memory, got ${resp403.status}`);

    // Forget BOTH mRev1 & mRev2 AND mSameConv!
    await studio.engine.forgetMemory(String(mRev1.id), revScopes);
    await studio.engine.forgetMemory(String(mRev2.id), revScopes);
    await studio.engine.forgetMemory(String(mSameConv.id), rootScopes);

    // (b) POST .../plans/p1/blind-drafts (action: list) MUST scrub BOTH round 1 AND round 2 AND same-conv paraphrase!
    const bdRes = await fetch(`${baseUrl}/api/conversations/${rootConv.id}/plans/p1/blind-drafts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "list", step: "s1", viewer: "root" }),
    });
    assert.equal(bdRes.status, 200);
    const bdBody = await bdRes.text();
    assert.ok(!bdBody.includes("ALPHA_SECRET_R1_991") && !bdBody.includes("paraphrased first review"), `Round 1 blind draft leaked: ${bdBody}`);
    assert.ok(!bdBody.includes("BETA_SECRET_R2_992") && !bdBody.includes("paraphrased second review"), `Round 2 blind draft leaked: ${bdBody}`);
    assert.ok(!bdBody.includes("Paraphrased private root reviewer memo"), `Same-conv reviewer paraphrase leaked on blind-drafts: ${bdBody}`);
    assert.ok(bdBody.includes("[withdrawn memory omitted]"), `Expected positive [withdrawn memory omitted] marker on blind-drafts: ${bdBody}`);

    // (c) GET /api/conversations/:id/tasks AND .../plans/p1/audit-export MUST scrub same-conv reviewer paraphrase!
    const taskRes = await fetch(`${baseUrl}/api/conversations/${rootConv.id}/tasks`, { headers });
    assert.equal(taskRes.status, 200);
    const taskText = await taskRes.text();
    assert.ok(!taskText.includes("Paraphrased private root reviewer memo"), `Same-conv reviewer paraphrase leaked on GET /tasks: ${taskText}`);
    assert.ok(taskText.includes("[withdrawn memory omitted]"), `Expected positive [withdrawn memory omitted] marker on GET /tasks: ${taskText}`);

    const auditRes = await fetch(`${baseUrl}/api/conversations/${rootConv.id}/plans/p1/audit-export`, { headers });
    assert.equal(auditRes.status, 200);
    const auditText = await auditRes.text();
    assert.ok(!auditText.includes("Paraphrased private root reviewer memo"), `Same-conv reviewer paraphrase leaked on audit-export: ${auditText}`);
    assert.ok(auditText.includes("# Audit Projection: p1"), `Expected valid audit-export markdown: ${auditText}`);

    // (d) W3-RQ8-P1-06: Real registered `plan_review` tool (`audit_projection` + `list_blind`) invoking
    // `planWork.sanitizePlan` MUST succeed (`!isError`), emit `[withdrawn memory omitted]`, and leak ZERO paraphrases!
    const rootHandle = await studio.conversations.conversation(rootConv.id);
    const auditSub = await rootHandle.submit({ type: "input", content: "AUDIT_PLAN_P1", requestId: "audit-p1-scrub" }, BG);
    await auditSub.wait(BG);
    const listSub = await rootHandle.submit({ type: "input", content: "LIST_BLIND_P1", requestId: "list-blind-p1-scrub" }, BG);
    await listSub.wait(BG);
    assert.equal(planReviewOutputs.length, 2, `Expected 2 real plan_review tool results, got ${planReviewOutputs.length}`);
    for (const out of planReviewOutputs) {
      assert.equal(out.isError, false, `Real plan_review (${out.action}) returned error: ${out.text}`);
      const serialized = JSON.stringify(out);
      assert.ok(!serialized.includes("Paraphrased private root reviewer memo"), `Paraphrase leaked in plan_review(${out.action}): ${serialized}`);
      assert.ok(!serialized.includes("ALPHA_SECRET_R1_991") && !serialized.includes("BETA_SECRET_R2_992"), `Literal leaked in plan_review(${out.action}): ${serialized}`);
    }
    const listBlindSerialized = JSON.stringify(planReviewOutputs.find((o) => o.action === "list_blind"));
    assert.ok(listBlindSerialized.includes("[withdrawn memory omitted]"), `Expected positive [withdrawn memory omitted] in plan_review(list_blind): ${listBlindSerialized}`);
  } finally {
    await gw.close();
    await studio.close();
  }
});

test("INDEPENDENT-V7-COLDSTART-DATAFETCH-TIMEOUT: Studio AbortSignal cancels stalled web/data engine call in <= 2s without hanging", async () => {
  const { createServer } = await import("node:http");
  const { EngineError } = await import("../src/engine/client.ts");
  const { EngineProcess } = await import("../src/engine/process.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { PROFILE, PROJECT, PYTHON } = await import("./support.ts");

  // Local HTTP server that intentionally stalls on /reader/ (zero external network!)
  const sockets = new Set<import("node:net").Socket>();
  const stallServer = createServer((_req, _res) => {
    // Hold connection open intentionally without writing response headers/body
  });
  stallServer.on("connection", (sock) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
  const addr = stallServer.address() as import("node:net").AddressInfo;
  const root = await mkdtemp(join(tmpdir(), "raqs-rev8-cancel-"));
  const engine = new EngineProcess({
    python: PYTHON,
    projectDir: PROJECT,
    root,
    profile: PROFILE,
    env: { RAQS_WEB_READER_URL: `http://127.0.0.1:${addr.port}/reader/` },
  });
  try {
    await engine.start();
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(new Error("user clicked stop")), 250);
    await assert.rejects(
      () =>
        engine.client.call(
          "web.read",
          { url: "https://93.184.216.34/stalled-studio-abort" },
          { kind: "workspace" },
          "cancel-probe-1",
          { conversation: "cancel-probe" },
          ac.signal,
        ),
      (err: unknown) => err instanceof EngineError && err.code === "cancelled",
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2_500, `Expected Studio AbortSignal -> /v1/calls/cancel to return within 2.5s, took ${elapsedMs}ms`);

    // Pre-aborted signal fails immediately with EngineError('cancelled')
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        engine.client.call(
          "data.fetch",
          { start: "2024-01-02", end: "2024-01-05", symbols: ["SH600001"] },
          { kind: "workspace" },
          "cancel-probe-2",
          { conversation: "cancel-probe" },
          preAborted.signal,
        ),
      (err: unknown) => err instanceof EngineError && err.code === "cancelled",
    );
  } finally {
    await engine.stop();
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => stallServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("RAQS-v0.5 rev=9 Studio Chokepoints Closure (P1-03 / P1-04 / P1-05 / P2-04 / UX-V8-01)", async () => {
  const { hasInvalidatedExposure } = await import("../src/agent/memory.ts");
  const { decodeStrictJsonFields, schema } = await import("../src/models/codex.ts");
  const { planExtension, taskStatus } = await import("../src/agent/plan.ts");
  const { turnEndGuard } = await import("../src/agent/guard.ts");

  // 1) W3-RQ8-P1-04 Path 3: hasInvalidatedExposure returns true when taintedUnitNames or taintedPlanIds is non-empty
  const cleanLoaded = {
    sanitization: { enabled: true, entries: [], lookupFailed: false },
    exposure: undefined,
    enabled: true,
    delegationMemoryRefs: [],
    taintedUnitNames: new Set<string>(),
    taintedPlanIds: new Set<string>(),
  };
  assert.equal(hasInvalidatedExposure(cleanLoaded), false);
  assert.equal(hasInvalidatedExposure({ ...cleanLoaded, taintedUnitNames: new Set(["u1"]) }), true);
  assert.equal(hasInvalidatedExposure({ ...cleanLoaded, taintedPlanIds: new Set(["p1"]) }), true);

  // 2) W3-RQ8-P1-05 (codex.ts): plan_set, plan_review, plan_deliver stay natively typed & JSON-encoded leaves decode cleanly
  const ext = planExtension({ invalidated: async () => [], control: async () => {} });
  const planTools = ext.tools ?? [];
  const replySchema = schema(planTools);
  const replySchemaText = JSON.stringify(replySchema);
  assert.equal(replySchemaText.includes("arguments_json"), false, "plan_set/plan_review/plan_deliver must stay natively typed without arguments_json fallback");
  const decoded = decodeStrictJsonFields(
    { goal: "g", steps: [{ id: "s1", produces: [{ id: "out", schema: "{\"type\":\"object\"}" }] }] },
    new Set(["steps[].produces[].schema"]),
  ) as { steps: { produces: { schema: { type: string } }[] }[] };
  assert.deepEqual(decoded.steps[0]!.produces[0]!.schema, { type: "object" });

  // 3) UX-W3-RAQS-V8-01: Unstarted drafted plan with activeExecution=false returns calm "planned" (NOT red "blocked")!
  const unstartedPlan: Plan = {
    id: "p1",
    goal: "Drafted Quant IC Plan",
    state: "active",
    revision: 1,
    steps: [
      { id: "s1", title: "Step 1", status: "pending", dependsOn: [], revision: 1 },
      { id: "s2", title: "Step 2", status: "pending", dependsOn: ["s1"], revision: 1 },
    ],
  };
  assert.equal(taskStatus(unstartedPlan, false, false, false, "auto", false), "planned");
  // Once a step is actually blocked or stalled mid-progress, taskStatus MUST still report "blocked"
  const stalledPlan: Plan = {
    ...unstartedPlan,
    steps: [
      { id: "s1", title: "Step 1", status: "delivered", dependsOn: [], revision: 1 },
      { id: "s2", title: "Step 2", status: "pending", dependsOn: ["s1"], revision: 1 },
    ],
  };
  assert.equal(taskStatus(stalledPlan, false, false, false, "auto", false), "blocked");

  // 4) W3-RQ8-P1-05 (guard.ts): User-aborted Forge turn (`stopReason: "aborted"`) fires ZERO auto-restart reminders!
  let remindedCount = 0;
  const guard = turnEndGuard({
    awaits: async () => false,
    read: async () => ({ ended: "stopped_early", why: "should not be called for aborted" }),
    remind: async () => {
      remindedCount += 1;
    },
    asked: async () => ({ asked: "起草一个完整的量化因子插件并在沙盒验证" }),
    unsubmitted: async () => [],
    view: async () => ({ messages: [], contributions: [] } as never),
  });
  const handlers = guard.extension.hooks?.[0]?.handlers as
    | { onYield?: (answer: unknown, api: unknown, ctx: unknown) => Promise<unknown> }
    | undefined;
  const onYieldHook = handlers?.onYield;
  assert.ok(onYieldHook, "expected turnEndGuard onYield hook");
  await onYieldHook(
    { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "aborted" },
    { conversationId: "1" as never, snapshot: async () => undefined },
    BG,
  );
  await guard.stop();
  assert.equal(remindedCount, 0, "Aborted turns MUST NEVER trigger turn-end reminders or Forge auto-restarts");

  // 5) Real Studio integration for:
  //    - W3-RQ8-P1-03: `./u1` & `file:u1` in live `plan_deliver` populate producerIdentities & block self-review;
  //                    Team Lead `p1` (`internal: "team_stages"`) with colliding step `s1` AND step-less call resolves Root `p1`!
  //    - W3-RQ8-P1-04: Reviewer `changeRequests` & `reviewGap` & `openChangeRequests` scrubbed on BOTH audit-export AND plan_review!
  //    - W3-RQ8-P2-04: Same-ms redelivery (`t2 === t1`) blocked from merging Page 1 + Page 2 via monotonic deliveryEpoch!
  const deliverResults: { isError: boolean; text: string }[] = [];
  const auditResults: { isError: boolean; text: string }[] = [];
  let rev10TargetHash = "";
  let rev10WorkHandle = "";
  const models = scriptedModels((req) => {
    if (req.last.role === "user" && req.text.includes("DELIVER_FABRICATED_FILE_SCHEME")) {
      return call("plan_deliver", {
        plan: "p1",
        step: "s1",
        status: "delivered",
        summary: "Attempt fabricated file:// handle",
        evidence: [rev10WorkHandle, "file://completely-fabricated"],
      });
    }
    if (req.last.role === "user" && req.text.includes("DELIVER_PREFIX_SMUGGLE")) {
      return call("plan_deliver", {
        plan: "p1",
        step: "s1",
        status: "partial",
        summary: "Delivered via ./u1, file:u1, and file://work:... prefix",
        evidence: ["./u1", "file:u1", `file://${rev10WorkHandle}`],
      });
    }
    if (req.last.role === "user" && req.text.includes("DELIVER_SECOND_SEQ")) {
      return call("plan_deliver", {
        plan: "p1",
        step: "s1",
        status: "delivered",
        summary: "Second live delivery bumping deliverySeq to 2",
        evidence: [rev10WorkHandle],
      });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "plan_deliver") {
      deliverResults.push({ isError: Boolean(req.last.isError), text: req.text });
      return say("Delivered.");
    }
    if (req.last.role === "user" && req.text.includes("ATTEST_LIVE_REV10")) {
      return call("plan_review", {
        plan: "p1",
        step: "s1",
        action: "attest",
        state: "approved",
        content_hash: rev10TargetHash,
      });
    }
    if (req.last.role === "user" && req.text.includes("AUDIT_REV9_CR")) {
      return call("plan_review", { plan: "p1", action: "audit_projection" });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "plan_review") {
      auditResults.push({ isError: Boolean(req.last.isError), text: req.text });
      return say("Audit read.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "wave3-rev9-studio");
  const gw = await startGateway(studio, { port: 0 });
  const baseUrl = `http://127.0.0.1:${gw.port}`;
  const headers = { "content-type": "application/json", "x-raqs-token": gw.token };
  try {
    const rootConv = await studio.conversations.create("Rev9 Root Conv", {});
    const rootId = conversationId(rootConv.id)!;
    const specConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const specId = specConv.id;
    const leadConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const leadId = leadConv.id;
    const revConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const revId = revConv.id;

    // Save a reviewer-scoped memory and expose revId to it
    const mRevCr = await studio.engine.saveMemory({
      scope: "agent",
      owner: "agent-quant-auditor",
      kind: "fact",
      text: "Reviewer private constraint DELTA_CR_SECRET_994",
      source: { conversation: conversationKey(revId) },
    });
    const revScopes = scopesOf({ kind: "workspace", node: "agent-quant-auditor" });

    // Create published work result for u1 so `./u1` & `file:u1` pin cleanly in live plan_deliver
    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, rootId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, specId), { kind: "workspace", node: "agent-factor-researcher" });
      Object.assign(await tx.doc(BindingDoc, leadId), { kind: "workspace", node: "agent-research-director" });
      Object.assign(await tx.doc(BindingDoc, revId), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(UnitInfoDoc, leadId), {
        name: "u_lead",
        parent: rootConv.id,
        root: `${rootConv.id}/r1`,
        title: "Team Lead",
        depth: 1,
      });
      Object.assign(await tx.doc(UnitInfoDoc, revId), {
        name: "u_rev",
        parent: conversationKey(leadId),
        root: `${rootConv.id}/r1`,
        title: "Quant Auditor",
        depth: 2,
      });
      const entry = await tx.appendEntry(rootId, {
        kind: "raqs.work-result",
        data: {
          unit: "u1",
          conversation: conversationKey(specId),
          status: "done",
          text: "Factor u1 output report",
          files: [],
        },
        model: [],
      });
      const entryNum = Number(entry.id);
      rev10WorkHandle = `work:${rootConv.id}/u1@${entryNum}`;
      // W3-RQ9-P1-07: Keep u1 genuinely AD-HOC (NO pre-bound plan/step!) so plan_deliver MUST extract
      // agent-factor-researcher solely through normalizeUnitHandle() on ./u1, file:u1, and file://work:...
      (await tx.doc(WorkDoc, rootId)).units.u1 = {
        conversation: conversationKey(specId),
        title: "Factor Researcher u1",
        mode: "general",
        agent: { id: "agent-factor-researcher", name: "Factor Researcher", version: "1" },
        status: "done",
        anchor: entryNum,
        created: Date.now() - 1000,
        origin: `${rootConv.id}/r1`,
        publications: [entryNum],
      } as never;
      const rootPDoc = await tx.doc(PlanDoc, rootId);
      rootPDoc.plans.p1 = {
        id: "p1",
        goal: "Root Plan",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Step 1", status: "running", dependsOn: [], revision: 1 }],
      };
      rootPDoc.order = ["p1"];
      // Colliding Team Lead `p1` WITH SAME STEP ID `s1`!
      const leadPDoc = await tx.doc(PlanDoc, leadId);
      leadPDoc.plans.p1 = {
        id: "p1",
        goal: "Team Lead Internal Stages",
        root: `${rootConv.id}/r1`,
        state: "active",
        revision: 1,
        internal: "team_stages",
        steps: [{ id: "s1", title: "Colliding Team Stage s1", status: "pending", dependsOn: [], revision: 1 }],
      };
      leadPDoc.order = ["p1"];
      const revExp = await tx.doc(MemoryExposureDoc, revId);
      addDirectMemoryExposure(revExp, "r-cr", [
        { id: String(mRevCr.id), version: String(mRevCr.version ?? ""), content_digest: String(mRevCr.content_digest ?? ""), originScopes: revScopes },
      ]);
      revExp.known[String(mRevCr.id)] = { id: String(mRevCr.id), text: String(mRevCr.text ?? ""), version: String(mRevCr.version ?? ""), content_digest: String(mRevCr.content_digest ?? "") };
    }, BG);

    // (a) W3-RQ8-P1-03: Team Lead `p1` with colliding step `s1` AND step-less call MUST resolve Root `rootId`!
    const callerUnitHelper = {
      callerUnit: async (reader: Parameters<typeof resolvePlanOwnerConversation>[0], id: Parameters<typeof resolvePlanOwnerConversation>[1], ctx: Parameters<typeof resolvePlanOwnerConversation>[4]) => {
        const info = await reader.snapshot(UnitInfoDoc, id, ctx);
        return info?.parent ? { parent: info.parent, name: info.name } : undefined;
      },
    } as never;
    assert.equal(await resolvePlanOwnerConversation(studio.harness, revId, "p1", callerUnitHelper, BG, "s1"), rootId, "Colliding Team Lead p1/s1 must NOT shadow Root p1/s1");
    assert.equal(await resolvePlanOwnerConversation(studio.harness, revId, "p1", callerUnitHelper, BG, undefined), rootId, "Step-less audit_projection on p1 must NOT resolve Team Lead's internal stages plan");

    // (b) W3-RQ9-P0-06 & W3-RQ9-P1-07: Negative test: fabricated `file://completely-fabricated` MUST be refused!
    const rootHandle = await studio.conversations.conversation(rootConv.id);
    const fabSub = await rootHandle.submit({ type: "input", content: `DELIVER_FABRICATED_FILE_SCHEME citing ${rev10WorkHandle}`, requestId: "rev10-fab-del" }, BG);
    await fabSub.wait(BG);
    assert.ok(deliverResults.at(-1)?.isError === true, `Fabricated file:// handle MUST be refused: ${JSON.stringify(deliverResults.at(-1))}`);

    // Positive non-tautological test: ad-hoc u1 (no plan/step binding!) cited via `./u1`, `file:u1`, and `file://work:...`
    // MUST succeed, record `agent-factor-researcher` in producerIdentities, and persist `plan.deliverySeq = 1`.
    const delSub = await rootHandle.submit({ type: "input", content: `DELIVER_PREFIX_SMUGGLE citing u1 and ${rev10WorkHandle}`, requestId: "rev9-prefix-del" }, BG);
    await delSub.wait(BG);
    assert.ok(deliverResults.at(-1) && !deliverResults.at(-1)!.isError, `plan_deliver failed: ${JSON.stringify(deliverResults.at(-1))}`);
    const afterDel1 = (await studio.harness.snapshot(PlanDoc, rootId, BG))!.plans.p1!;
    assert.equal(afterDel1.deliverySeq, 1, "First live plan_deliver MUST persist plan.deliverySeq === 1");
    assert.equal(afterDel1.steps[0]?.delivery?.deliverySeq, 1);
    assert.ok(
      (afterDel1.steps[0]?.delivery?.producerIdentities ?? []).some((p) => p.agentId === "agent-factor-researcher"),
      `Ad-hoc ./u1 / file:u1 / file://work:... MUST record specialist in producerIdentities: ${JSON.stringify(afterDel1.steps[0]?.delivery?.producerIdentities)}`,
    );

    // (c) W3-RQ9-P1-01 & W3-RQ9-P1-07: Live second `plan_deliver` MUST persist `plan.deliverySeq = 2` and
    // live `plan_review(action:"attest")` MUST REJECT a stale same-ms `deliveryEpoch` read receipt and ACCEPT only a fresh one!
    const delSub2 = await rootHandle.submit({ type: "input", content: `DELIVER_SECOND_SEQ citing ${rev10WorkHandle}`, requestId: "rev10-second-del" }, BG);
    await delSub2.wait(BG);
    assert.ok(deliverResults.at(-1) && !deliverResults.at(-1)!.isError, `Second live plan_deliver failed: ${JSON.stringify(deliverResults.at(-1))}`);
    const afterDel2 = (await studio.harness.snapshot(PlanDoc, rootId, BG))!.plans.p1!;
    assert.equal(afterDel2.deliverySeq, 2, "Second live plan_deliver MUST persist plan.deliverySeq === 2");
    assert.equal(afterDel2.steps[0]?.delivery?.deliverySeq, 2, "Second live plan_deliver MUST persist step.delivery.deliverySeq === 2");
    rev10TargetHash = afterDel2.steps[0]!.delivery!.contentHash!;
    const liveDelAt = afterDel2.steps[0]!.delivery!.at;
    // Plant a stale read receipt at the EXACT same millisecond with OLD_EPOCH_V1_MISMATCH on revConv, then invoke LIVE plan_review(attest)!
    const revApi = { commit: studio.harness.commit.bind(studio.harness), conversationId: revId };
    await studio.harness.commit(async (tx) => {
      const ledger = await tx.doc(ReviewReadLedgerDoc, revId);
      ledger.reads[rev10WorkHandle] = {
        id: rev10WorkHandle,
        text: "Factor u1 output report",
        at: liveDelAt,
        deliveryEpoch: "p1#1#s1@1:1:1:OLD_EPOCH_V1_MISMATCH",
        receipt: {
          source: rev10WorkHandle,
          kind: "page",
          unit: "chars",
          offset: 0,
          endOffset: 23,
          total: 23,
          nextOffset: null,
          sha256: "stale",
          page: { offset: 0, returned_chars: 23, total_chars: 23, next_offset: null },
        },
      };
    }, BG);
    const revExt = await studio.harness.conversation(revId, BG);
    // Attach plan extension to revId via a real reviewer conversation check or unit tool invocation:
    // Record a fresh read on revId at liveDelAt + verify same-ms Page 1 + Page 2 non-merge via recordReviewRead AND live attest gate!
    const revLiveConv = await studio.conversations.create("Rev10 Live Reviewer", { agent: "agent-quant-auditor" });
    const revLiveCid = conversationId(revLiveConv.id)!;
    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(UnitInfoDoc, revLiveCid), {
        name: "u_rev_live",
        parent: rootConv.id,
        root: `${rootConv.id}/r1`,
        title: "Live Quant Auditor",
        depth: 1,
      });
      const ledger = await tx.doc(ReviewReadLedgerDoc, revLiveCid);
      ledger.reads[rev10WorkHandle] = {
        id: rev10WorkHandle,
        text: "Factor u1 output report",
        at: liveDelAt,
        deliveryEpoch: "p1#1#s1@1:1:1:OLD_EPOCH_V1_MISMATCH",
        receipt: {
          source: rev10WorkHandle,
          kind: "page",
          unit: "chars",
          offset: 0,
          endOffset: 23,
          total: 23,
          nextOffset: null,
          sha256: "stale",
          page: { offset: 0, returned_chars: 23, total_chars: 23, next_offset: null },
        },
      };
    }, BG);
    const revLiveHandle = await studio.conversations.conversation(revLiveConv.id);
    const staleAttestSub = await revLiveHandle.submit({ type: "input", content: "ATTEST_LIVE_REV10", requestId: "rev10-stale-attest" }, BG);
    await staleAttestSub.wait(BG);
    assert.equal(auditResults.at(-1)?.isError, true, `Live plan_review(attest) MUST REJECT stale same-ms deliveryEpoch: ${JSON.stringify(auditResults.at(-1))}`);

    // Now record a REAL fresh read at the current deliveryEpoch (even forcing same-ms `at === liveDelAt`) -> LIVE attest MUST succeed!
    await recordReviewRead({ commit: studio.harness.commit.bind(studio.harness), conversationId: revLiveCid }, [rev10WorkHandle], "Factor u1 output report", BG, {
      unit: "chars", offset: 0, endOffset: 23, total: 23, nextOffset: null, complete: true,
    });
    const freshAttestSub = await revLiveHandle.submit({ type: "input", content: "ATTEST_LIVE_REV10", requestId: "rev10-fresh-attest" }, BG);
    await freshAttestSub.wait(BG);
    assert.equal(auditResults.at(-1)?.isError, false, `Live plan_review(attest) MUST ACCEPT fresh deliveryEpoch read: ${JSON.stringify(auditResults.at(-1))}`);
    assert.match(auditResults.at(-1)?.text ?? "", /Recorded approved attestation by agent-quant-auditor on p1\/s1/);
    void revExt;

    // Also verify same-millisecond redelivery MUST NOT allow Page 1 + Page 2 merge via deliveryEpoch!
    const sameMs = Date.now();
    await studio.harness.commit(async (tx) => {
      const p = (await tx.doc(PlanDoc, rootId)).plans.p1!;
      deliver(p, "s1", "delivered", "Same-ms v1", ["art-same-ms"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: conversationKey(specId) }],
      });
      p.steps[0]!.delivery!.at = sameMs;
    }, BG);
    await recordReviewRead(revApi, ["art-same-ms"], "X".repeat(10_000), BG, {
      unit: "chars", offset: 0, endOffset: 10_000, total: 16_000, nextOffset: 10_000, complete: false,
    });
    await studio.harness.commit(async (tx) => {
      const p = (await tx.doc(PlanDoc, rootId)).plans.p1!;
      deliver(p, "s1", "delivered", "Same-ms v2", ["art-same-ms"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: conversationKey(specId) }],
      });
      p.steps[0]!.delivery!.at = sameMs;
      const ledger = await tx.doc(ReviewReadLedgerDoc, revId);
      ledger.reads["art-same-ms"]!.at = sameMs;
    }, BG);
    await recordReviewRead(revApi, ["art-same-ms"], "Y".repeat(6_000), BG, {
      unit: "chars", offset: 10_000, endOffset: 16_000, total: 16_000, nextOffset: null, complete: false,
    });
    const sameMsRec = (await studio.harness.snapshot(ReviewReadLedgerDoc, revId, BG))!.reads["art-same-ms"]!;
    assert.equal(sameMsRec.receipt.offset, 10_000, "Same-millisecond redelivery MUST prevent Page 1 + Page 2 merge via deliveryEpoch");

    // (d) W3-RQ8-P1-04 Path 2: Reviewer changeRequests & reviewGap paraphrased derivations scrubbed on BOTH audit-export & plan_review!
    const fullText = "Complete reviewed artifact body for quote verification.";
    await recordReviewRead(revApi, ["art-same-ms"], fullText, BG, {
      unit: "chars", offset: 0, endOffset: fullText.length, total: fullText.length, nextOffset: null, complete: true,
    });
    await studio.harness.commit(async (tx) => {
      const p = (await tx.doc(PlanDoc, rootId)).plans.p1!;
      const h = p.steps[0]!.delivery!.contentHash!;
      const revIdentity = { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(revId) };
      const rec = (await tx.doc(ReviewReadLedgerDoc, revId)).reads["art-same-ms"]!;
      submitStepReviewAttestation(p, {
        stepId: "s1",
        reviewer: "agent-quant-auditor",
        reviewerIdentity: revIdentity,
        state: "needs_changes",
        expectedContentHash: h,
        originals: [{ id: "art-same-ms", text: fullText }],
        readProofs: [rec.receipt],
        changeRequests: [{ summary: "Paraphrased private reviewer constraint defect without literal secret" }],
      });
      submitStepReviewAttestation(p, {
        stepId: "s1",
        reviewer: "agent-quant-auditor",
        reviewerIdentity: revIdentity,
        state: "gap",
        expectedContentHash: h,
        originals: [{ id: "art-same-ms", text: fullText }],
        readProofs: [rec.receipt],
        reviewGap: { kind: "evidence", reason: "Paraphrased private reviewer gap note without literal secret" },
      });
    }, BG);

    await studio.engine.forgetMemory(String(mRevCr.id), revScopes);

    const rev9AuditRes = await fetch(`${baseUrl}/api/conversations/${rootConv.id}/plans/p1/audit-export`, { headers });
    assert.equal(rev9AuditRes.status, 200);
    const rev9AuditText = await rev9AuditRes.text();
    assert.ok(!rev9AuditText.includes("Paraphrased private reviewer constraint defect"), `changeRequests paraphrase leaked in audit-export: ${rev9AuditText}`);
    assert.ok(!rev9AuditText.includes("Paraphrased private reviewer gap note"), `reviewGap paraphrase leaked in audit-export: ${rev9AuditText}`);
    assert.ok(rev9AuditText.includes("[withdrawn memory omitted]"), `Expected [withdrawn memory omitted] in audit-export: ${rev9AuditText}`);

    const auditToolSub = await rootHandle.submit({ type: "input", content: "AUDIT_REV9_CR", requestId: "rev9-audit-cr" }, BG);
    await auditToolSub.wait(BG);
    const auditToolOut = auditResults.at(-1);
    assert.ok(auditToolOut && !auditToolOut.isError, `plan_review(audit_projection) failed: ${JSON.stringify(auditToolOut)}`);
    assert.ok(!auditToolOut.text.includes("Paraphrased private reviewer constraint defect"), `changeRequests paraphrase leaked in plan_review: ${auditToolOut.text}`);
    assert.ok(!auditToolOut.text.includes("Paraphrased private reviewer gap note"), `reviewGap paraphrase leaked in plan_review: ${auditToolOut.text}`);
    // Pre-Seal UX-03: Unstarted drafted plan reports HTTP task_status="planned" & compatibilityState="idle" (NOT "running"/"blocked"!)
    const plannedConv = await studio.conversations.create("Planned Neutral Conv", {});
    const plannedCid = conversationId(plannedConv.id)!;
    await studio.harness.commit(async (tx) => {
      const pdoc = await tx.doc(PlanDoc, plannedCid);
      pdoc.plans.p1 = {
        id: "p1",
        goal: "Unstarted Quant IC Draft",
        state: "active",
        revision: 1,
        steps: [
          { id: "s1", title: "Step 1", status: "pending", dependsOn: [], revision: 1 },
          { id: "s2", title: "Step 2", status: "pending", dependsOn: ["s1"], revision: 1 },
        ],
      };
      pdoc.order = ["p1"];
      pdoc.next = 2;
    }, BG);
    const plannedTasksRes = await fetch(`${baseUrl}/api/conversations/${plannedConv.id}/tasks`, { headers });
    assert.equal(plannedTasksRes.status, 200);
    const plannedTasksBody = (await plannedTasksRes.json()) as { tasks: { id: string; task_status: string }[] };
    assert.equal(plannedTasksBody.tasks[0]?.task_status, "planned", "Unstarted drafted plan must expose HTTP task_status='planned'");
    // W3-RQ9-P1-07: Assert against real `/api/needs-you` schema `{ items, counts, by_project }` (NOT non-existent `.work`!).
    const needsRes = await fetch(`${baseUrl}/api/needs-you`, { headers });
    assert.equal(needsRes.status, 200);
    const needsBody = (await needsRes.json()) as {
      items: { conversation?: string; kind?: string; state?: string; task_status?: string }[];
      counts: Record<string, number>;
      by_project: unknown;
    };
    assert.ok(Array.isArray(needsBody.items), "GET /api/needs-you MUST return an `items` array");
    const plannedNeedsItems = needsBody.items.filter((item) => item.conversation === plannedConv.id);
    assert.equal(
      plannedNeedsItems.length,
      0,
      `Unstarted planned conversation must NOT surface as a blocking needs-you item: ${JSON.stringify(plannedNeedsItems)}`,
    );
    const tasksOverviewRes = await fetch(`${baseUrl}/api/tasks/overview`, { headers });
    assert.equal(tasksOverviewRes.status, 200);
    const tasksOverviewBody = (await tasksOverviewRes.json()) as { tasks: { conversation: string; task_status: string }[] };
    const overviewRow = tasksOverviewBody.tasks.find((t) => t.conversation === plannedConv.id);
    assert.ok(overviewRow, "Unstarted planned task must appear in /api/tasks/overview");
    assert.equal(overviewRow.task_status, "planned", "/api/tasks/overview must report neutral task_status='planned'");

    assert.ok(auditToolOut.text.includes("[withdrawn memory omitted]"), `Expected [withdrawn memory omitted] in plan_review: ${auditToolOut.text}`);

    // (e) W3-RQ9-P1-02 / P1-03 / P1-06 / P2-02 targeted closure assertions
    assert.deepEqual(unfoundHandles(["file://completely-fabricated"], "file report.md"), ["file://completely-fabricated"]);
    assert.equal(normalizeUnitHandle("file://work:1/u1@5").workRef?.unit, "u1");
    assert.equal(normalizeUnitHandle("file:work:1/u1").malformedWorkRef, true);
    assert.equal(normalizeUnitHandle("u1@5").malformedWorkRef, true);

    // sanitizePlanView scrubs ALL 7+ previously leaked fields AND ad-hoc taintedUnitNames paraphrases
    const secretTok = "SECRET_WITHDRAWN_ALPHA_9981";
    const dirtyPlan: Plan = {
      id: "p1",
      goal: `Goal with ${secretTok}`,
      state: "active",
      revision: 2,
      revisions: [{ revision: 2, why: `Why ${secretTok}`, request: `Req ${secretTok}` }],
      issues: {
        i1: {
          id: "i1",
          step: "s1",
          reason: "input_defect",
          summary: `Issue ${secretTok}`,
          resolution: { state: "resolved", why: `Res ${secretTok}`, revision: 2 },
          decisions: [{ key: "d1", action: "replan", revision: 2, why: `Dec ${secretTok}` }],
        },
      },
      finalObservations: [{ acceptanceId: "a1", revision: 2, ok: true, notes: [`Obs ${secretTok}`], model: "m", at: 1 }],
      reviewStatus: { state: "unavailable", reason: "provider_error", detail: `Detail ${secretTok}`, at: 1 },
      steps: [
        {
          id: "s1",
          title: "Step 1",
          status: "delivered",
          dependsOn: [],
          revision: 2,
          check: `Check ${secretTok}`,
          produces: [{ id: "o1", description: `Prod ${secretTok}` }],
          delivery: {
            revision: 2,
            summary: "Paraphrased ad-hoc child output without literal token",
            evidence: ["work:1/u1@5"],
            at: 1,
          },
        },
      ],
    };
    const scrubbedTaintedPlan = await sanitizePlanView(
      dirtyPlan,
      {
        enabled: true,
        sanitization: { enabled: true, entries: [], lookupFailed: false },
        exposure: undefined,
        delegationMemoryRefs: [],
        taintedUnitNames: undefined,
        taintedPlanIds: new Set(["p1"]),
      },
      async () => undefined,
      { stripSealed: true },
    );
    const dumpedTainted = JSON.stringify(scrubbedTaintedPlan);
    assert.ok(!dumpedTainted.includes(secretTok), `sanitizePlanView leaked secret in one of the 7+ fields: ${dumpedTainted}`);

    const scrubbedAdhocUnit = await sanitizePlanView(
      dirtyPlan,
      {
        enabled: true,
        sanitization: { enabled: true, entries: [], lookupFailed: false },
        exposure: undefined,
        delegationMemoryRefs: [],
        taintedUnitNames: new Set(["u1"]),
        taintedPlanIds: new Set(),
      },
      async () => undefined,
      { stripSealed: true },
    );
    assert.ok(
      !scrubbedAdhocUnit.steps[0]!.delivery!.summary.includes("Paraphrased ad-hoc child output"),
      `sanitizePlanView leaked ad-hoc taintedUnitNames paraphrase: ${scrubbedAdhocUnit.steps[0]!.delivery!.summary}`,
    );

    // W3-RQ9-P1-06 & P2-02: codex schema & selectStructuredAgentReply & drift checks
    const builtSchema = codexSchema([
      {
        name: "plan_review",
        description: "review",
        parameters: {
          type: "object",
          properties: {
            plan: { type: "string" },
            winner: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
          required: ["plan"],
        } as never,
      },
      {
        name: "work_status",
        description: "status",
        parameters: { type: "object", properties: {} } as never,
      },
    ]);
    const schemaStr = JSON.stringify(builtSchema);
    assert.ok(!schemaStr.includes('{"type":"null"},{"type":"null"}'), `Duplicate null in codex schema: ${schemaStr}`);
    assert.ok(!schemaStr.includes('"arguments_json"'), `Zero-property work_status was demoted to arguments_json: ${schemaStr}`);
    const mergedReply = selectStructuredAgentReply([
      { type: "agentMessage", text: JSON.stringify({ message: "", tool_calls: [{ name: "tool_a", arguments: { x: 1 } }, { name: "tool_b", arguments: { y: 2 } }] }) },
      { type: "agentMessage", text: JSON.stringify({ message: "", tool_calls: [{ name: "tool_a", arguments: { x: 1 } }, { name: "tool_a", arguments: { x: 1 } }] }) },
    ]);
    assert.ok(mergedReply?.includes('"tool_b"'), `selectStructuredAgentReply dropped tool_b: ${mergedReply}`);
    assert.equal(replyHasLanguageDrift("Done! All set.", "请帮我总结这次回测结果", "match_user"), "to_english");
    assert.equal(replyHasLanguageDrift("The Draft Is Ready For Review Now. 请确认。", "请帮我检查草稿", "match_user"), "to_english");
    assert.equal(replyHasLanguageDrift("Report Evidence Checker 已发布。", "请帮我发布智能体", "match_user"), null);

    // (f) W3-RQ9-P1-03: Delegated sub-coordinator C1 owning its own non-team_stages p1 MUST NOT be hijacked by
    //     ancestor C0's p1, AND dropped ancestor s1 (retaining stale delivery) MUST NOT shadow child's live s1!
    const p103AncConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const p103ChildConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const p103DropAncConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const p103DropChildConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(UnitInfoDoc, p103ChildConv.id), {
        name: "u_subcoord",
        parent: conversationKey(p103AncConv.id),
        root: `${conversationKey(p103AncConv.id)}/r1`,
        title: "Sub-Coordinator",
        depth: 1,
      });
      (await tx.doc(PlanDoc, p103AncConv.id)).plans.p1 = {
        id: "p1",
        goal: "Ancestor Plan",
        root: `${conversationKey(p103AncConv.id)}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Ancestor Step", status: "delivered", dependsOn: [], revision: 1, delivery: { revision: 1, summary: "anc", evidence: ["art-1"], at: 1 } }],
      };
      (await tx.doc(PlanDoc, p103ChildConv.id)).plans.p1 = {
        id: "p1",
        goal: "Sub-Coordinator Own Plan",
        root: `${conversationKey(p103AncConv.id)}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Child Step", status: "delivered", dependsOn: [], revision: 1, delivery: { revision: 1, summary: "child", evidence: ["art-2"], at: 2 } }],
      };

      Object.assign(await tx.doc(UnitInfoDoc, p103DropChildConv.id), {
        name: "u_drop_child",
        parent: conversationKey(p103DropAncConv.id),
        root: `${conversationKey(p103DropAncConv.id)}/r1`,
        title: "Live Child",
        depth: 1,
      });
      (await tx.doc(PlanDoc, p103DropAncConv.id)).plans.p1 = {
        id: "p1",
        goal: "Ancestor With Dropped s1",
        root: `${conversationKey(p103DropAncConv.id)}/r1`,
        state: "active",
        revision: 2,
        steps: [{ id: "s1", title: "Dropped Ancestor Step", status: "dropped", dependsOn: [], revision: 1, delivery: { revision: 1, summary: "stale", evidence: ["art-old"], at: 1 } }],
      };
      (await tx.doc(PlanDoc, p103DropChildConv.id)).plans.p1 = {
        id: "p1",
        goal: "Child Live Plan",
        root: `${conversationKey(p103DropAncConv.id)}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Live Child Step", status: "running", dependsOn: [], revision: 1 }],
      };
    }, BG);
    assert.equal(await resolvePlanOwnerConversation(studio.harness, p103ChildConv.id, "p1", callerUnitHelper, BG, undefined), p103ChildConv.id, "Sub-coordinator step-less p1 must resolve to C1, not ancestor C0");
    assert.equal(await resolvePlanOwnerConversation(studio.harness, p103ChildConv.id, "p1", callerUnitHelper, BG, "s1"), p103ChildConv.id, "Sub-coordinator colliding s1 must resolve to C1, not ancestor C0");
    assert.equal(await resolvePlanOwnerConversation(studio.harness, p103DropChildConv.id, "p1", callerUnitHelper, BG, "s1"), p103DropChildConv.id, "Dropped ancestor s1 must NOT shadow live child s1");

    // (g) W3-RQ9-P1-05 (client.ts): EngineClient retry sleep aborts immediately on caller AbortSignal & stop()
    const { EngineClient, EngineError } = await import("../src/engine/client.ts");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const deadSock = join(tmpdir(), `raqs-nonexistent-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`);
    const retryClient = new EngineClient(deadSock);
    const retryAc = new AbortController();
    const retryT0 = Date.now();
    setTimeout(() => retryAc.abort(new Error("abort during retry sleep")), 120);
    await assert.rejects(
      () => retryClient.call("workspace.overview", {}, { kind: "workspace" }, "retry-abort-1", { conversation: "1" }, retryAc.signal),
      (err: unknown) => err instanceof EngineError && err.code === "cancelled",
    );
    assert.ok(Date.now() - retryT0 < 1_500, `EngineClient retry sleep must abort promptly, took ${Date.now() - retryT0}ms`);
    const stopClient = new EngineClient(deadSock);
    const stopT0 = Date.now();
    setTimeout(() => { stopClient.stopped = true; }, 120);
    await assert.rejects(() => stopClient.health());
    assert.ok(Date.now() - stopT0 < 1_500, `EngineClient stop() must wake pending retry sleep promptly, took ${Date.now() - stopT0}ms`);

    // (h) W3-RQ9-P2-01 (guard.ts): Non-recoverable auth/billing Forge error & clarifying repair question fire ZERO retries!
    const { ForgeDoc } = await import("../src/agents/forge.ts");
    let p201Reminded = 0;
    const p201Guard = turnEndGuard({
      awaits: async () => false,
      read: async () => ({ ended: "comes_back_to_the_user", why: "ok" }),
      remind: async () => { p201Reminded += 1; },
      asked: async () => ({ asked: "请立即起草一个新的量化插件并在沙盒验证" }),
      unsubmitted: async () => [],
      view: async () => ({ messages: [], entries: [], contributions: [] } as never),
    });
    const p201OnYield = (p201Guard.extension.hooks?.[0]?.handlers as { onYield?: (answer: unknown, api: unknown, ctx: unknown) => Promise<unknown> } | undefined)?.onYield!;
    await p201OnYield(
      { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "401 unauthorized api key" },
      {
        conversationId: "901" as never,
        snapshot: async (docType: unknown) => {
          if (docType === ForgeDoc) return { kind: "plugin", phase: "draft", draftRevision: 0 };
          return undefined;
        },
      },
      BG,
    );
    await p201OnYield(
      { role: "assistant", content: [{ type: "text", text: "请问您希望该修复版本沿用旧字段名还是切换新字段名？" }], stopReason: "stop" },
      {
        conversationId: "902" as never,
        snapshot: async (docType: unknown) => {
          if (docType === ForgeDoc) return { kind: "plugin", phase: "draft", draftRevision: 1, feedback: "Smoke failed on field" };
          return undefined;
        },
      },
      BG,
    );
    await p201Guard.stop();
    assert.equal(p201Reminded, 0, "Non-recoverable auth error & clarifying Forge repair question must fire ZERO auto-retries");
  } finally {
    await gw.close();
    await studio.close();
  }
});

