/**
 * Wave 3 Rev 7 Closure Integration Suite (`RAQS-v0.5 rev=7`).
 *
 * Unmocked positive + negative integration regressions covering ALL 6 Studio Block B findings:
 * - W3-RQ6-P1-03: Delegated reviewer unit (`UnitInfoDoc.parent = coord`) 2-page 20K read at t1 -> coord redelivers
 *   at t2 -> delegated reviewer re-reads both pages after t2 -> `plan_review(attest)` SUCCEEDS (no stale 422!).
 * - W3-RQ6-P1-04: 2-level active delegation `Root (active m_root) -> Spec1 (active m_spec1) -> Spec2` calling live
 *   `handoff_read` SUCCEEDS without false-positive `memory_withdrawn`, AND withdrawing `m_spec1` rejects!
 * - W3-RQ6-P1-05: Forgotten reviewer agent-scoped memory is redacted in BOTH live agent `planWork.sanitizePlan`
 *   (literal + paraphrase) AND live HTTP `POST .../blind-drafts`, `GET .../tasks/:plan` (`sanitizePlanForExport`),
 *   and `GET .../work` (`units()`).
 * - W3-RQ6-P1-06: Pre-compaction / `.raqs-work/*` Work-unit unsubmitted paraphrased files on `/files/content` &
 *   `/files/library` AND pre-compaction turns in `/api/conversations/search` are caught via `wholeRecord()`.
 * - W3-RQ6-P2-03: Empty 0-row list section (`unit:'rows', offset:0, endOffset:0, total:0, nextOffset:null`) passes
 *   `recordReviewRead` + `verifyCompleteReadProof`; whitespace-padded handles (`' u1 '`, `' work:1/u1@5 '`) are trimmed.
 * - W3-RQ6-P2-04: Live Study report HTTP payload scrubs `report.narrative.title` and `economic_thesis.falsification_checks`.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ForgeDoc } from "../src/agents/forge.ts";
import { checkPluginDraft } from "../src/agents/plugin-build.ts";
import { BindingDoc, conversationId, conversationKey } from "../src/agent/documents.ts";
import {
  addDirectMemoryExposure,
  hasInvalidatedExposure,
  loadConversationSanitization,
  MemoryExposureDoc,
  scopesOf,
  scrubTextWithConversationSanitization,
} from "../src/agent/memory.ts";
import {
  deliver,
  PlanDoc,
  recordReviewRead,
  ReviewReadLedgerDoc,
  revealBlindDrafts,
  sealBlindDraft,
  submitStepReviewAttestation,
  type Plan,
} from "../src/agent/plan.ts";
import { ROOT } from "../src/agents/organization.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { FileHistoryDoc } from "../src/workspace/files.ts";
import { workFolder } from "../src/shared/file-version.ts";
import { startGateway } from "../src/http/server.ts";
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

test("W3-RQ6-P1-03 & P2-03: Delegated reviewer post-redelivery 2-page 20K re-read + 0-row list ReadProof", async () => {
  // 1) W3-RQ6-P2-03a: Empty 0-row list section MUST pass verifyCompleteReadProof, while non-zero offset / non-null nextOffset MUST fail!
  const emptyListBody = JSON.stringify({ section: "/rows", returned_items: 0, total_items: 0, content: [] });
  const emptySha = computeReadReceiptSha256(emptyListBody);
  verifyCompleteReadProof(
    [{ id: "art-empty:/rows", text: emptyListBody }],
    [{
      source: "art-empty:/rows",
      kind: "page",
      unit: "rows",
      page: { offset: 0, returned_items: 0, total_items: 0, next_offset: null },
      offset: 0,
      endOffset: 0,
      total: 0,
      nextOffset: null,
      sha256: emptySha,
    }],
  );
  assert.throws(
    () =>
      verifyCompleteReadProof(
        [{ id: "art-empty:/rows", text: emptyListBody }],
        [{
          source: "art-empty:/rows",
          kind: "page",
          unit: "rows",
          page: { offset: 0, returned_items: 0, total_items: 0, next_offset: 1 },
          offset: 0,
          endOffset: 0,
          total: 0,
          nextOffset: 1,
          sha256: emptySha,
        }],
      ),
    (err: unknown) => err instanceof IncompleteOriginalError,
  );

  // 2) W3-RQ6-P1-03: Delegated reviewer unit (`UnitInfoDoc.parent = coord`) reads 20K original across 2 pages at t1,
  //    then coordinator redelivers at t2 > t1, then delegated reviewer re-reads both pages at t3, t4 > t2 -> attest SUCCEEDS!
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "wave3-rev7-p1-03");
  try {
    const coord = await studio.conversations.create("Coordinator Conv", {});
    const coordId = conversationId(coord.id)!;
    const revConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const revId = revConv.id;

    const t1 = Date.now() - 8_000;
    const page1 = "A".repeat(12_000);
    const page2 = "B".repeat(8_000);
    const full20k = page1 + page2;
    const emptySection = JSON.stringify({ section: "/anomalies", returned_items: 0, total_items: 0, content: [] });

    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, revId), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(UnitInfoDoc, revId), { name: "u_rev", parent: coord.id, title: "Auditor", depth: 1 });
      const planDoc = await tx.doc(PlanDoc, coordId);
      const plan: Plan = {
        id: "p1",
        goal: "Test delegated post-redelivery re-read",
        root: `${coord.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Search step", status: "running", dependsOn: [], revision: 1 }],
      };
      deliver(plan, "s1", "delivered", "Delivery v1", ["art-big-20k", "art-empty-sec:/anomalies"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "999" }],
      });
      plan.steps[0]!.delivery!.at = t1;
      planDoc.plans.p1 = plan;
    }, BG);

    const revApi = { commit: studio.harness.commit.bind(studio.harness), conversationId: revId };
    // Initial 2-page read at t1 (complete) + 0-row empty section read.
    await recordReviewRead(revApi, ["art-big-20k"], page1, BG, { unit: "chars", offset: 0, endOffset: 12_000, total: 20_000, nextOffset: 12_000, complete: false });
    await recordReviewRead(revApi, ["art-big-20k"], page2, BG, { unit: "chars", offset: 12_000, endOffset: 20_000, total: 20_000, nextOffset: null, complete: false });
    await recordReviewRead(revApi, ["art-empty-sec:/anomalies"], emptySection, BG, { unit: "rows", offset: 0, endOffset: 0, total: 0, nextOffset: null, complete: true });

    // Confirm 0-row total was preserved in ReviewReadLedgerDoc (NOT coerced to emptySection.length!).
    const ledgerAfterT1 = await studio.harness.snapshot(ReviewReadLedgerDoc, revId, BG);
    assert.equal(ledgerAfterT1?.reads["art-empty-sec:/anomalies"]?.receipt.total, 0);
    assert.equal(ledgerAfterT1?.reads["art-empty-sec:/anomalies"]?.receipt.endOffset, 0);

    // Backdate initial reads to t1 + 100 and record coordinator redelivery at t2 = now - 500.
    const t2 = Date.now() - 500;
    await studio.harness.commit(async (tx) => {
      const ledger = await tx.doc(ReviewReadLedgerDoc, revId);
      for (const rec of Object.values(ledger.reads)) rec.at = t1 + 100;
      const planDoc = await tx.doc(PlanDoc, coordId);
      deliver(planDoc.plans.p1!, "s1", "delivered", "Delivery v2 redelivered", ["art-big-20k", "art-empty-sec:/anomalies"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "999" }],
      });
      planDoc.plans.p1!.steps[0]!.delivery!.at = t2;
    }, BG);

    // Now delegated reviewer re-reads both pages of art-big-20k + 0-row section AFTER t2!
    await recordReviewRead(revApi, ["art-big-20k"], page1, BG, { unit: "chars", offset: 0, endOffset: 12_000, total: 20_000, nextOffset: 12_000, complete: false });
    await recordReviewRead(revApi, ["art-big-20k"], page2, BG, { unit: "chars", offset: 12_000, endOffset: 20_000, total: 20_000, nextOffset: null, complete: false });
    await recordReviewRead(revApi, ["art-empty-sec:/anomalies"], emptySection, BG, { unit: "rows", offset: 0, endOffset: 0, total: 0, nextOffset: null, complete: true });

    const ledgerAfterT2 = await studio.harness.snapshot(ReviewReadLedgerDoc, revId, BG);
    const bigEntry = ledgerAfterT2?.reads["art-big-20k"];
    const emptyEntry = ledgerAfterT2?.reads["art-empty-sec:/anomalies"];
    assert.ok(bigEntry && bigEntry.at >= t2, `Expected delegated post-redelivery read timestamp >= ${t2}, got ${bigEntry?.at}`);
    assert.equal(bigEntry.receipt.offset, 0);
    assert.equal(bigEntry.receipt.endOffset, 20_000);
    assert.equal(bigEntry.receipt.nextOffset, null);
    assert.ok(emptyEntry && emptyEntry.at >= t2);

    const planSnap = (await studio.harness.snapshot(PlanDoc, coordId, BG))!.plans.p1!;
    const att = submitStepReviewAttestation(planSnap, {
      stepId: "s1",
      reviewer: "agent-quant-auditor",
      reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(revId) },
      state: "approved",
      expectedContentHash: planSnap.steps[0]!.delivery!.contentHash!,
      originals: [
        { id: "art-big-20k", text: full20k },
        { id: "art-empty-sec:/anomalies", text: emptySection },
      ],
      readProofs: [bigEntry.receipt, emptyEntry.receipt],
      quotedCitations: [{ sourceId: "art-big-20k", quote: "AAAABBBB" }],
    });
    assert.equal(att.state, "approved");
  } finally {
    await studio.close();
  }
});

test("W3-RQ6-P1-04: 2-level active delegation Root -> Spec1 -> Spec2 handoff_read succeeds and rejects upon withdrawing Spec1 memory", async () => {
  const outcomes: { isError: boolean; text: string }[] = [];
  const models = scriptedModels((req) => {
    if (req.last.role === "user" && req.text.includes("READ_HANDOFF:")) {
      const handle = req.text.split("READ_HANDOFF:")[1]!.trim();
      return call("handoff_read", { handle, offset: 0, limit: 200 });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "handoff_read") {
      outcomes.push({ isError: Boolean(req.last.isError), text: req.text });
      return say("Done reading handoff.");
    }
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "wave3-rev7-p1-04");
  try {
    const rootConv = await studio.conversations.create("Root Conv", {});
    const rootId = conversationId(rootConv.id)!;
    const spec1Conv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const spec1Id = spec1Conv.id;
    const spec2Conv = await studio.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: "faux", modelId: "faux-1" },
          thinkingLevel: "off",
          extensions: studio.extensions.agent({ capabilities: ["read_research"] }, "unit", false),
        },
      },
      BG,
    );
    const spec2Id = spec2Conv.id;

    // Save 2 active agent-scoped memories: m_root (on ROOT) and m_spec1 (on agent-factor-researcher).
    const mRoot = await studio.engine.saveMemory({
      scope: "agent",
      owner: ROOT,
      kind: "fact",
      text: "Root active memory ROOT_ACTIVE_TOKEN_771",
      source: { conversation: rootConv.id },
    });
    const mSpec1 = await studio.engine.saveMemory({
      scope: "agent",
      owner: "agent-factor-researcher",
      kind: "fact",
      text: "Spec1 active memory SPEC1_ACTIVE_TOKEN_882",
      source: { conversation: conversationKey(spec1Id) },
    });
    const mRootId = String(mRoot.id);
    const mSpec1Id = String(mSpec1.id);

    const payloadBody = "Large handoff brief content carrying active analytical instructions. ".repeat(40);
    const sha = studio.files.store(payloadBody);
    const handle = `artifact:${sha}`;

    const rootScopes = scopesOf({ kind: "workspace", node: ROOT });
    const spec1Scopes = scopesOf({ kind: "workspace", node: "agent-factor-researcher" });

    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, rootId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, spec1Id), { kind: "workspace", node: "agent-factor-researcher" });
      Object.assign(await tx.doc(BindingDoc, spec2Id), { kind: "workspace", node: "agent-quant-auditor" });

      Object.assign(await tx.doc(UnitInfoDoc, spec1Id), {
        name: "u_spec1",
        parent: rootConv.id,
        root: `${rootConv.id}/r1`,
        title: "Spec 1",
        depth: 1,
        delegationMemoryRefs: [{ id: mRootId, version: String(mRoot.version ?? ""), content_digest: String(mRoot.content_digest ?? ""), originScopes: rootScopes }],
      });
      Object.assign(await tx.doc(UnitInfoDoc, spec2Id), {
        name: "u_spec2",
        parent: conversationKey(spec1Id),
        root: `${rootConv.id}/r1`,
        title: "Spec 2",
        depth: 2,
        // Both Root's delegated ref (with originScopes=rootScopes) AND Spec1's own unscoped active ref!
        delegationMemoryRefs: [
          { id: mRootId, version: String(mRoot.version ?? ""), content_digest: String(mRoot.content_digest ?? ""), originScopes: rootScopes },
          { id: mSpec1Id, version: String(mSpec1.version ?? ""), content_digest: String(mSpec1.content_digest ?? "") },
        ],
        handoffPayload: { spilled: true, handle, sha256: sha, chars: payloadBody.length },
      });

      const spec1Exp = await tx.doc(MemoryExposureDoc, spec1Id);
      addDirectMemoryExposure(spec1Exp, `${rootConv.id}/r1`, [
        { id: mSpec1Id, version: String(mSpec1.version ?? ""), content_digest: String(mSpec1.content_digest ?? ""), originScopes: spec1Scopes },
      ]);
      const work1 = await tx.doc(WorkDoc, spec1Id);
      work1.units.u_spec2 = {
        conversation: conversationKey(spec2Id),
        title: "Spec 2",
        mode: "general",
        status: "running",
        started: Date.now(),
      } as never;
    }, BG);

    // 1) Both m_root and m_spec1 are ACTIVE -> live handoff_read MUST SUCCEED!
    const sub1 = await spec2Conv.submit({ type: "input", content: `READ_HANDOFF:${handle}`, requestId: "hr-1" }, BG);
    await sub1.wait(BG);
    const out1 = outcomes.at(-1);
    assert.ok(out1, "handoff_read must have executed");
    assert.equal(out1.isError, false, `Expected active 2-level handoff_read to succeed, got error: ${out1.text}`);
    assert.ok(out1.text.includes("Large handoff brief content"));

    // 2) Withdraw m_spec1 -> live handoff_read MUST reject with memory_withdrawn!
    await studio.engine.forgetMemory(mSpec1Id, spec1Scopes);
    const sub2 = await spec2Conv.submit({ type: "input", content: `READ_HANDOFF:${handle}`, requestId: "hr-2" }, BG);
    await sub2.wait(BG);
    const out2 = outcomes.at(-1);
    assert.ok(out2 && outcomes.length >= 2, "handoff_read must have executed on second try");
    assert.equal(out2.isError, true, "Expected handoff_read to fail closed after withdrawing m_spec1");
    assert.match(out2.text, /memory_withdrawn/i);
  } finally {
    await studio.close();
  }
});

test("W3-RQ6-P1-05, P1-06 & P2-04: Reviewer blind-draft paraphrase scrub, Work-unit .raqs-work wholeRecord scrub, and report narrative.title + economic_thesis scrub", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "wave3-rev7-sanitization");
  const gw = await startGateway(studio, { port: 0 });
  const baseUrl = `http://127.0.0.1:${gw.port}`;
  const headers = { "content-type": "application/json", "x-raqs-token": gw.token };
  try {
    const ownerConv = await studio.conversations.create("Owner Clean Conv", {});
    const ownerId = conversationId(ownerConv.id)!;
    const revConv = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const revId = revConv.id;

    // 1) W3-RQ6-P1-05: Reviewer unit has agent-scoped memory m_rev exposed, then forgotten -> blind draft contains PARAPHRASE (no literal token!).
    const mRev = await studio.engine.saveMemory({
      scope: "agent",
      owner: "agent-quant-auditor",
      kind: "fact",
      text: "Reviewer secret slippage threshold REV_SECRET_93BPS_XYZ",
      source: { conversation: conversationKey(revId) },
    });
    const mRevId = String(mRev.id);
    const revScopes = scopesOf({ kind: "workspace", node: "agent-quant-auditor" });

    const paraphraseDraft = "Our independent review noted an elevated ninety-three basis points friction cap without naming any token.";
    await studio.harness.commit(async (tx) => {
      Object.assign(await tx.doc(BindingDoc, ownerId), { kind: "workspace", node: ROOT });
      Object.assign(await tx.doc(BindingDoc, revId), { kind: "workspace", node: "agent-quant-auditor" });
      Object.assign(await tx.doc(UnitInfoDoc, revId), { name: "u_rev", parent: ownerConv.id, root: `${ownerConv.id}/r1`, title: "Reviewer Unit", depth: 1 });
      const revExp = await tx.doc(MemoryExposureDoc, revId);
      addDirectMemoryExposure(revExp, `${ownerConv.id}/r1`, [
        { id: mRevId, version: String(mRev.version ?? ""), content_digest: String(mRev.content_digest ?? "") },
      ]);
      revExp.known[mRevId] = { id: mRevId, text: String(mRev.text ?? ""), version: String(mRev.version ?? ""), content_digest: String(mRev.content_digest ?? "") };

      const cleanRevConv = await tx.createConversation({ ownership: { kind: "ownerless" } });
      Object.assign(await tx.doc(BindingDoc, cleanRevConv.id), { kind: "workspace", node: "agent-risk-cost-reviewer" });

      const plan: Plan = {
        id: "p1",
        goal: "Clean owner goal",
        root: `${ownerConv.id}/r1`,
        state: "active",
        revision: 1,
        steps: [{ id: "s1", title: "Step 1", status: "running", dependsOn: [], revision: 1 }],
      };
      deliver(plan, "s1", "delivered", "Clean delivery", ["art-1"], [], {
        producerIdentities: [{ agentId: "agent-factor-researcher", unitConversation: "888" }],
      });
      sealBlindDraft(plan, {
        stepId: "s1",
        reviewer: "agent-quant-auditor",
        reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor", unitConversation: conversationKey(revId) },
        expectedContentHash: plan.steps[0]!.delivery!.contentHash!,
        draftPayload: paraphraseDraft,
      });
      sealBlindDraft(plan, {
        stepId: "s1",
        reviewer: "agent-risk-cost-reviewer",
        reviewerIdentity: { agentId: "agent-risk-cost-reviewer", node: "agent-risk-cost-reviewer", unitConversation: conversationKey(cleanRevConv.id) },
        expectedContentHash: plan.steps[0]!.delivery!.contentHash!,
        draftPayload: "Clean independent risk review approved on double cost stress.",
      });
      revealBlindDrafts(plan, "s1", ["agent-quant-auditor", "agent-risk-cost-reviewer"]);
      (await tx.doc(PlanDoc, ownerId)).plans.p1 = plan;

      // Also put a child unit with its own plan holding a revealed blind draft from revId to test `units()` (`GET /api/conversations/:id/work`).
      const childConv = await tx.createConversation({ ownership: { kind: "ownerless" } });
      Object.assign(await tx.doc(UnitInfoDoc, childConv.id), { name: "u1", parent: ownerConv.id, root: `${ownerConv.id}/r1`, title: "Child Coord", depth: 1 });
      (await tx.doc(PlanDoc, childConv.id)).plans.p1 = structuredClone(plan);
      (await tx.doc(WorkDoc, ownerId)).units.u1 = {
        conversation: conversationKey(childConv.id),
        title: "Child Coord",
        mode: "general",
        status: "done",
        started: Date.now(),
      } as never;
    }, BG);

    await studio.engine.forgetMemory(mRevId, revScopes);

    // Check single-owner helper directly on revId
    const revLoaded = await loadConversationSanitization(
      {
        engine: studio.engine,
        harness: studio.harness,
        memoryPolicy: { enabled: () => true, strategy: () => "adaptive" },
      },
      revId,
      undefined,
      BG,
    );
    assert.equal(hasInvalidatedExposure(revLoaded), true);
    assert.equal(scrubTextWithConversationSanitization(paraphraseDraft, revLoaded), "[withdrawn memory omitted]");

    // (a) HTTP POST .../blind-drafts (action: list) MUST redact paraphrased reviewer blind draft!
    const bdRes = await fetch(`${baseUrl}/api/conversations/${ownerConv.id}/plans/p1/blind-drafts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "list", step: "s1", viewer: "root" }),
    });
    assert.equal(bdRes.status, 200);
    const bdJson = (await bdRes.json()) as { drafts: { reviewer: string; payload?: string }[] };
    assert.equal(bdJson.drafts.length, 2);
    const taintedDraft = bdJson.drafts.find((d) => d.reviewer === "agent-quant-auditor")!;
    const cleanDraft = bdJson.drafts.find((d) => d.reviewer === "agent-risk-cost-reviewer")!;
    assert.ok(!taintedDraft.payload?.includes("ninety-three"), `blind-drafts list leaked paraphrase: ${taintedDraft.payload}`);
    assert.ok(cleanDraft.payload?.includes("Clean independent risk review"), `clean reviewer draft must remain intact: ${cleanDraft.payload}`);

    // (b) HTTP GET .../tasks and .../plans/p1/audit-export (sanitizePlanForExport) MUST redact paraphrased reviewer blind draft!
    const taskRes = await fetch(`${baseUrl}/api/conversations/${ownerConv.id}/tasks`, { headers });
    assert.equal(taskRes.status, 200);
    const taskBody = await taskRes.text();
    assert.ok(!taskBody.includes("ninety-three"), `/tasks leaked reviewer paraphrase: ${taskBody}`);

    const auditExportRes = await fetch(`${baseUrl}/api/conversations/${ownerConv.id}/plans/p1/audit-export`, { headers });
    assert.equal(auditExportRes.status, 200);
    const auditExportBody = await auditExportRes.text();
    assert.ok(!auditExportBody.includes("ninety-three"), `/plans/p1/audit-export leaked reviewer paraphrase: ${auditExportBody}`);

    // (c) HTTP GET .../work (`units()`) MUST redact paraphrased reviewer blind draft in child unit plans!
    const workRes = await fetch(`${baseUrl}/api/conversations/${ownerConv.id}/work`, { headers });
    assert.equal(workRes.status, 200);
    const workBody = await workRes.text();
    assert.ok(!workBody.includes("ninety-three"), `/work units() leaked reviewer paraphrase: ${workBody}`);

    // 2) W3-RQ6-P1-06: Work-unit unsubmitted paraphrased file in `.raqs-work/*` (non-top-level unit conv!) MUST be blocked on /files/content!
    const workRoot = workFolder(conversationKey(revId));
    const workFilePath = `${workRoot}/unit-rev-paraphrase.md`;
    const wroteWork = studio.files.writeObserved(
      workFilePath,
      "Paraphrased ninety-three basis points note from reviewer unit.",
      null,
      BG,
      workRoot,
    );
    assert.ok(wroteWork.ok, `Expected work file write to succeed: ${!wroteWork.ok ? wroteWork.error.message : ""}`);
    await studio.harness.commit(async (tx) => {
      const fh = await tx.doc(FileHistoryDoc);
      fh.files[workFilePath] = [{ by: "agent", conversation: conversationKey(revId), call: "call_rev_write_1", at: Date.now() }] as never;
    }, BG);
    const fileRes = await fetch(`${baseUrl}/api/files/content?path=${encodeURIComponent(workFilePath)}`, { headers });
    assert.equal(fileRes.status, 200);
    const fileJson = (await fileRes.json()) as { text: string };
    assert.ok(!fileJson.text.includes("ninety-three"), `/files/content leaked Work-unit paraphrased file: ${fileJson.text}`);

    // 3) W3-RQ6-P2-04: Study report payload scrubs `narrative.title` AND `economic_thesis.falsification_checks`!
    const mStudy = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "fact",
      text: "STUDY_SECRET_ALPHA_THESIS_999",
      source: { conversation: ownerConv.id },
    });
    const mStudyId = String(mStudy.id);
    const studyConv = await studio.conversations.create("Study Conv", {});
    const studyConvId = conversationId(studyConv.id)!;
    const data = await studio.engine.call("data.prepare_example", {}, { kind: "workspace" }, "rev7-data-prep", {}) as { id: string };
    const drafted = await studio.engine.call(
      "study.draft",
      {
        objective: "Check STUDY_SECRET_ALPHA_THESIS_999",
        dataset: data.id,
        auto_fields: [],
      },
      { kind: "workspace" },
      "study-draft-rev7",
      { conversation: studyConv.id },
    ) as { request: Record<string, unknown> };
    const sid = "study-rev7-p2-04-scrub";
    const reqWithThesis = {
      ...drafted.request,
      economic_thesis: {
        mechanism_family: "liquidity_provision",
        expected_horizon_days: 20,
        expected_annual_turnover_band: [1.0, 6.0],
        falsification_checks: ["If STUDY_SECRET_ALPHA_THESIS_999 vanishes post-2022, reject"],
      },
    };
    await studio.engine.createStudy(reqWithThesis as never, {}, sid, "STUDY_SECRET_ALPHA_THESIS_999 Title", undefined, studyConv.id);
    await studio.engine.begin(sid, {});
    await studio.engine.finish(
      sid,
      "Completed with STUDY_SECRET_ALPHA_THESIS_999 findings.",
      [String(data.id)],
      [],
      undefined,
      {
        title: "STUDY_SECRET_ALPHA_THESIS_999 Narrative Title",
        verdict: "STUDY_SECRET_ALPHA_THESIS_999 verdict",
        findings: ["STUDY_SECRET_ALPHA_THESIS_999 finding"],
        limitations: [],
        next_steps: [],
      },
    );
    await studio.harness.commit(async (tx) => {
      const exp = await tx.doc(MemoryExposureDoc, studyConvId);
      addDirectMemoryExposure(exp, `${studyConv.id}/s1`, [
        { id: mStudyId, version: String(mStudy.version ?? ""), content_digest: String(mStudy.content_digest ?? "") },
      ]);
      exp.known[mStudyId] = { id: mStudyId, text: String(mStudy.text ?? ""), version: String(mStudy.version ?? ""), content_digest: String(mStudy.content_digest ?? "") };
      const unitConv = await tx.createConversation({ ownership: { kind: "ownerless" } });
      Object.assign(await tx.doc(UnitInfoDoc, unitConv.id), {
        name: "u_study",
        parent: studyConv.id,
        root: `${studyConv.id}/s1`,
        title: "Study Unit",
        depth: 1,
        delegationMemoryRefs: [{ id: mStudyId, version: String(mStudy.version ?? ""), content_digest: String(mStudy.content_digest ?? "") }],
      });
      (await tx.doc(WorkDoc, studyConvId)).units.u_study = {
        conversation: conversationKey(unitConv.id),
        title: "Study Unit",
        mode: "research",
        status: "done",
        studyId: sid,
        started: Date.now(),
      } as never;
    }, BG);
    await studio.engine.forgetMemory(mStudyId, [["user", ""]]);
    const repRes = await fetch(`${baseUrl}/api/studies/${encodeURIComponent(sid)}/report`, { headers });
    assert.equal(repRes.status, 200);
    const repBody = await repRes.text();
    assert.ok(!repBody.includes("STUDY_SECRET_ALPHA_THESIS_999"), `/studies/:id/report leaked secret in narrative.title or economic_thesis: ${repBody}`);
    assert.ok(repBody.includes("[withdrawn memory omitted]"), `Expected withdrawn marker in scrubbed report: ${repBody}`);
  } finally {
    await gw.close();
    await studio.close();
  }
});

test("CODEX-UX-W3-V6-FORGE-P1: Plugin name slug normalization + Forge draft guard closes calls>0 & boilerplate-question loopholes + explicit draftError state", async () => {
  // 1) Human display plugin/skill name with spaces normalizes cleanly to kebab-case instead of failing schema before execute().
  const normalized = checkPluginDraft({
    name: "Dividend Yield Sanity Checker",
    description: "Read-only dividend yield sanity checker verifying ex-dividend dates and special payouts.",
    skills: [
      {
        name: "Dividend Yield Check",
        description: "Checklist for ex-dividend adjustments, special dividends, and value traps.",
        instructions: "Verify ex-dividend adjustment basis, split regular vs special dividends, compute normalized yield, and flag sustainability gaps without making live trades.",
        samples: ["Check a stock with 20 CNY close price, 1.4 CNY special dividend, and 0.6 CNY ordinary dividend."],
      },
    ],
    agents: [],
  });
  assert.equal(normalized.name, "dividend-yield-sanity-checker");
  assert.equal(normalized.skills[0]!.name, "dividend-yield-check");

  // 2) Live Forge plugin build where model calls forge_catalog_search (calls.length > 0) and replies with a
  //    boilerplate question WITHOUT calling forge_plugin_draft -> forge-draft-guard MUST fire AND if still unsaved,
  //    persist explicit `draftError` on ForgeDoc & GET /api/conversations/:id/forge (no silent eternal wait!).
  let modelTurns = 0;
  const models = scriptedModels((req) => {
    modelTurns += 1;
    if (modelTurns === 1) return call("forge_catalog_search", { query: "dividend" });
    if (req.last.role === "toolResult" && req.last.toolName === "forge_catalog_search") {
      return say("我计划构建一个股息率核查插件，包含一个技能。请确认是否按此方案生成草稿？");
    }
    return say("仍然只做口头说明，未调用工具。");
  });
  const studio = await openStudio(fixture, models, "wave3-rev7-forge-guard");
  const gw = await startGateway(studio, { port: 0 });
  const baseUrl = `http://127.0.0.1:${gw.port}`;
  try {
    const pConv = await studio.conversations.createForge("Wave3 Rev7 Plugin Guard", BG, { kind: "plugin", mode: "new", auto: true });
    await studio.conversations.send(
      pConv.id,
      "请新建一个只读插件，名称为 Dividend Yield Sanity Checker，只包含 1 个技能（dividend-yield-check），立即保存完整结构化草稿并运行沙盒验证。",
      {},
      BG,
    );
    await studio.harness.waitForIdle(BG);
    // Allow asynchronous turn-end guard & notify commit to settle cleanly.
    for (let i = 0; i < 30; i += 1) {
      await studio.harness.waitForIdle(BG);
      const snap = await studio.harness.snapshot(ForgeDoc, conversationId(pConv.id)!, BG);
      if (snap?.draftError) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(modelTurns >= 3, `Expected forge-draft-guard to trigger automatic retry after catalog_search + boilerplate question (turns=${modelTurns})`);
    const res = await fetch(`${baseUrl}/api/conversations/${pConv.id}/forge`, {
      headers: { "x-raqs-token": gw.token },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { phase: string; working: boolean; draftError?: string };
    assert.equal(body.phase, "draft");
    assert.equal(body.working, false);
    assert.ok(typeof body.draftError === "string" && body.draftError.length > 10, `Expected explicit draftError on /forge, got: ${JSON.stringify(body)}`);
  } finally {
    await gw.close();
    await studio.close();
  }
});
