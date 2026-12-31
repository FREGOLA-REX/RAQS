/**
 * Wave 3 Rev 4 Closure Regression Suite (`RAQS-v0.5 rev=4`).
 *
 * Covers every Studio Backend & Web UX finding from rev=3 audit:
 * - W3-RQ3-P1-02: Stratified OBF Look 1 prefix (feasible <= 0.85*N, >= 30 defects, all families) & skipped-interim advancing
 * - W3-RQ3-P1-03: stablePoolIdentity invariance across open_defect 20..29 -> 30+ growth (gain omitted from hash)
 * - W3-RQ3-P1-04: 50-char page-1 partial read rejected by verifyCompleteReadProof (even when originalsMap shrunk)
 * - W3-RQ3-P1-05: deliver() producerIdentities blocks delegated specialist self-attestation when step.assignee omitted
 * - W3-RQ3-P1-06/07/08: mergeExposureRefs preserves originScopes; pinnedSpecialistScopes + move() child cascade prevent Project Alpha -> Beta leak
 * - W3-RQ3-P1-10: Blind drafts strip unrevealed sealedPayload/nonce & sanitize list/reveal; HTTP output/file routes fail closed
 * - W3-RQ3-P2-02: content.ts spline_knots gated strictly on cubic_spline
 * - UX-W3-RAQS-V3-01/02 (EXP-RQ-05/06): Organization gate_reports copy + full ZH built-in agent name localization
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import {
  mergeExposureRefs,
  pinnedSpecialistScopes,
  pinScopesToProject,
} from "../src/agent/memory.ts";
import {
  deliver,
  PlanDoc,
  sealBlindDraft,
  submitStepReviewAttestation,
  type Plan,
} from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import {
  evaluateStoppingPeek,
  registerStoppingPlan,
  type StoppingState,
  type StoppingTuple,
} from "../src/learning/gain-stopping.ts";
import { stablePoolIdentity, stratifyLook1Prefix } from "../src/learning/judgment.ts";
import {
  computeReadReceiptSha256,
  IncompleteOriginalError,
  verifyCompleteReadProof,
} from "../src/team/adjudication.ts";
import { textOf } from "../web/src/assets/content.ts";
import { wave3 } from "../web/src/i18n/wave3.ts";
import { BUILTIN_CATALOG, localizeAgentDisplayName, localizeAgentName } from "../web/src/ui/builtinAgents.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture.close();
});

test("W3-RQ3-P1-02 & P1-03: OBF Look 1 stratification is feasible across N={40,60,80,100} and stablePoolIdentity is invariant to gain flag", () => {
  // P1-03: open_defect pool growing 25 (gain=false) -> 35 (gain=true) keeps the exact same poolIdentity!
  const k25 = stablePoolIdentity({ kind: "cumulative", gain: false, node: "", consolidation: false });
  const k35 = stablePoolIdentity({ kind: "cumulative", gain: true, node: "", consolidation: false });
  assert.equal(k25, k35, "stablePoolIdentity must NOT hash gain:boolean");

  // P1-02: Stratification produces valid Look 1 <= floor(0.85*N) with >= 30 defects and 100% family coverage.
  for (const n of [40, 60, 80, 100]) {
    const families = ["fA", "fB", "fC", "fD"];
    const cases = Array.from({ length: n }, (_, i) => ({
      case: `c-${i}`,
      capture: `cap-${i}`,
      node: "research-assistant",
      family: families[i % families.length]!,
      ...(i < Math.max(32, Math.floor(n * 0.6))
        ? { defect: { what: "missed constraint", node: "research-assistant", component: "hard" as const, quote: "step" } }
        : {}),
    }));
    const strat = stratifyLook1Prefix(cases, 30);
    assert.ok(strat, `N=${n} must yield a feasible Look 1`);
    assert.ok(strat.look1Count <= Math.floor(n * 0.85), `look1Count ${strat.look1Count} > 0.85*${n}`);
    assert.ok(strat.look1Count < n);
    const look1 = strat.ordered.slice(0, strat.look1Count);
    assert.ok(look1.filter((c) => c.defect).length >= 30, "Look 1 must hold >= 30 defects");
    for (const fam of families) {
      assert.ok(look1.some((c) => c.family === fam), `Look 1 must cover family ${fam}`);
    }
  }

  // P1-02: Skipping an un-peeked interim Look 1 (e.g. exclusions dropped Look 1 defects < 30) advances cleanly to final Look 2,
  // while an out-of-schedule peek (e.g. 55) is still blocked as optional_stopping_violation.
  const state: StoppingState = {};
  const tuple: StoppingTuple = {
    judgeModel: "faux",
    promptVersion: "v1",
    baselineManifestHash: "b1",
    candidateManifestHash: "c1",
    casePoolHash: k35,
  };
  registerStoppingPlan(state, tuple, { method: "obf", alpha: 0.05, milestones: [40, 80] }, 1000);
  const bad = evaluateStoppingPeek(state, tuple, { measuredCases: 55, pValue: 0.001, at: 2000 });
  assert.equal(bad.allowed, false);
  assert.equal(bad.code, "optional_stopping_violation");
  const fin = evaluateStoppingPeek(state, tuple, { measuredCases: 80, pValue: 0.01, at: 3000 });
  assert.equal(fin.allowed, true);
  assert.equal(fin.crossed, true);
  assert.equal(fin.milestoneIndex, 1);
});

test("W3-RQ3-P1-04 & P1-05: 50-char page-1 partial read fails verifyCompleteReadProof & producerIdentities blocks delegated specialist self-attestation", () => {
  // P1-04: Even if caller passes a truncated 50-char original alongside receipt claiming total=5000 & nextOffset=50, MUST throw IncompleteOriginalError!
  const partial50 = "A".repeat(50);
  assert.throws(
    () =>
      verifyCompleteReadProof(
        [{ id: "output-1", text: partial50 }],
        [
          {
            source: "output-1",
            kind: "page",
            page: { offset: 0, limit: 50 },
            offset: 0,
            endOffset: 50,
            total: 5000,
            nextOffset: 50,
            sha256: computeReadReceiptSha256(partial50),
          },
        ],
      ),
    IncompleteOriginalError,
  );

  // P1-05: Step with omitted `assignee` but delivered via delegated specialist `agent-factor-researcher` in `producerIdentities`
  // MUST block `agent-factor-researcher` from self-attesting or self-blind-sealing!
  const plan: Plan = {
    id: "p-rev4",
    goal: "Factor research",
    state: "active",
    revision: 1,
    steps: [{ id: "s1", title: "Search factors", dependsOn: [], status: "running", revision: 1 }],
  };
  deliver(plan, "s1", "delivered", "Delivered by coordinator", ["art-1"], [], {
    producerIdentity: { agentId: "research-assistant", node: "research-assistant", unitConversation: "conv-u1" },
    producerIdentities: [
      { agentId: "research-assistant", node: "research-assistant", unitConversation: "conv-u1" },
      { agentId: "agent-factor-researcher", node: "agent-factor-researcher", unitConversation: "conv-u1" },
    ],
  });
  const liveHash = plan.steps[0]!.delivery!.contentHash!;
  const fullText = "Complete original evidence";
  assert.throws(
    () =>
      submitStepReviewAttestation(plan, {
        stepId: "s1",
        reviewer: "agent-factor-researcher",
        reviewerIdentity: { agentId: "agent-factor-researcher", node: "agent-factor-researcher" },
        expectedContentHash: liveHash,
        state: "approved",
        originals: [{ id: "art-1", text: fullText }],
        readProofs: [
          {
            source: "art-1",
            kind: "page",
            page: { offset: 0 },
            offset: 0,
            endOffset: fullText.length,
            total: fullText.length,
            nextOffset: null,
            sha256: computeReadReceiptSha256(fullText),
          },
        ],
      }),
    /independent_reviewer_required|cannot review/i,
  );
  // Independent reviewer succeeds cleanly
  const okAtt = submitStepReviewAttestation(plan, {
    stepId: "s1",
    reviewer: "agent-quant-auditor",
    reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor" },
    expectedContentHash: liveHash,
    state: "approved",
    originals: [{ id: "art-1", text: fullText }],
    readProofs: [
      {
        source: "art-1",
        kind: "page",
        page: { offset: 0 },
        offset: 0,
        endOffset: fullText.length,
        total: fullText.length,
        nextOffset: null,
        sha256: computeReadReceiptSha256(fullText),
      },
    ],
  });
  assert.equal(okAtt.state, "approved");
});

test("W3-RQ3-P1-06/07/08: mergeExposureRefs preserves originScopes, project pinning blocks stale Alpha scope, and move() cascades BindingDoc.project to child units", async () => {
  // P1-06: mergeExposureRefs preserves originScopes
  const merged = mergeExposureRefs([], [
    {
      id: "mem-spec-1",
      version: "v1",
      content_digest: "abc123",
      originScopes: [
        ["user", ""],
        ["agent", "quant-alpha"],
      ],
    },
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.originScopes, [
    ["user", ""],
    ["agent", "quant-alpha"],
  ]);

  // P1-08: pinnedSpecialistScopes & pinScopesToProject strictly pin project to recipient's current project!
  const pinned = pinnedSpecialistScopes(
    { kind: "workspace", node: "agent-factor-researcher", project: "proj-alpha" },
    { kind: "workspace", node: "research-assistant", project: "proj-beta" },
  );
  assert.deepEqual(pinned, [
    ["user", ""],
    ["project", "proj-beta"],
    ["agent", "agent-factor-researcher"],
  ]);
  assert.deepEqual(
    pinScopesToProject(
      [
        ["user", ""],
        ["project", "proj-alpha"],
        ["agent", "agent-factor-researcher"],
      ],
      "proj-beta",
    ),
    [
      ["user", ""],
      ["project", "proj-beta"],
      ["agent", "agent-factor-researcher"],
    ],
  );

  // P1-08 live: studio.conversations.move(alpha -> beta) updates descendant child unit BindingDoc.project atomically!
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "w3-rev4-move-cascade");
  try {
    const alpha = await studio.engine.createProject({ name: "Alpha Proj" });
    const beta = await studio.engine.createProject({ name: "Beta Proj" });
    const parent = await studio.conversations.create("Move Cascade Conv", { project: alpha.id }, BG);
    const parentCid = conversationId(parent.id)!;
    const child = await studio.conversations.create("Child Unit Conv", { project: alpha.id }, BG);
    const childCid = conversationId(child.id)!;
    await studio.harness.commit(async (tx) => {
      const work = await tx.doc(WorkDoc, parentCid);
      work.units.u1 = {
        conversation: child.id,
        title: "Specialist unit",
        mode: "agent",
        anchor: 1,
        origin: "parent",
        status: "done",
        created: Date.now(),
        reported: [],
        agent: { id: "agent-factor-researcher", version: "v1", name: "Factor Researcher" },
      };
      const info = await tx.doc(UnitInfoDoc, childCid);
      info.name = "u1";
      info.parent = parent.id;
    }, BG);
    assert.equal((await studio.harness.snapshot(BindingDoc, childCid, BG))?.project, alpha.id);
    await studio.conversations.move(parent.id, beta.id, BG);
    assert.equal((await studio.harness.snapshot(BindingDoc, parentCid, BG))?.project, beta.id);
    assert.equal((await studio.harness.snapshot(BindingDoc, childCid, BG))?.project, beta.id);
  } finally {
    await studio.close();
  }
});

test("W3-RQ3-P1-10: HTTP blind-drafts & plan exports strip sealedPayload/nonce and redact withdrawn secrets on list/reveal", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "w3-rev4-http-blind");
  const server = await startGateway(studio, { port: 0 });
  try {
    const conv = await studio.conversations.create("Blind Secret Conv");
    const cid = conversationId(conv.id)!;
    const secretText = "WITHDRAWN_SECRET_ALPHA_9981_NEVER_LEAK";
    const savedMem = await studio.engine.saveMemory({
      scope: "user",
      owner: "",
      kind: "fact",
      text: secretText,
      source: { conversation: conv.id },
    });
    const plan: Plan = {
      id: "p1",
      goal: "Audit strategy",
      state: "active",
      revision: 1,
      steps: [{ id: "s1", title: "Step 1", dependsOn: [], status: "running", revision: 1 }],
    };
    deliver(plan, "s1", "delivered", "Summary", ["art-1"], [], {
      producerIdentity: { agentId: "agent-factor-researcher", node: "agent-factor-researcher" },
    });
    const hash = plan.steps[0]!.delivery!.contentHash!;
    sealBlindDraft(plan, {
      stepId: "s1",
      reviewer: "agent-risk-cost-reviewer",
      reviewerIdentity: { agentId: "agent-risk-cost-reviewer", node: "agent-risk-cost-reviewer" },
      expectedContentHash: hash,
      draftPayload: `Blind finding citing ${secretText}`,
    });
    sealBlindDraft(plan, {
      stepId: "s1",
      reviewer: "agent-quant-auditor",
      reviewerIdentity: { agentId: "agent-quant-auditor", node: "agent-quant-auditor" },
      expectedContentHash: hash,
      draftPayload: "Independent auditor finding clean",
    });
    await studio.harness.commit(async (tx) => {
      (await tx.doc(PlanDoc, cid)).plans.p1 = plan;
    }, BG);

    // Withdraw memory before HTTP inspection
    await studio.engine.forgetMemory(String(savedMem.id), [["user", ""]]);

    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "content-type": "application/json", "x-raqs-token": server.token };

    // 1) GET /api/conversations/:id/work must strip raw base64 sealedPayload & nonce!
    const workRes = await fetch(`${base}/api/conversations/${conv.id}/work`, { headers });
    assert.equal(workRes.status, 200);
    const workRaw = await workRes.text();
    const b64Secret = Buffer.from(secretText, "utf8").toString("base64");
    assert.ok(!workRaw.includes(secretText), "GET /work must never leak plaintext withdrawn secret");
    assert.ok(!workRaw.includes(b64Secret), "GET /work must never leak base64 sealedPayload");

    // 2) POST blind-drafts action='list' must scrub withdrawn secret even for own viewer!
    const listRes = await fetch(`${base}/api/conversations/${conv.id}/plans/p1/blind-drafts`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "list", step: "s1", viewer: "agent-risk-cost-reviewer" }),
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.text();
    assert.ok(!listBody.includes(secretText), "blind-drafts list must scrub withdrawn secret");

    // 3) POST blind-drafts action='reveal' must scrub withdrawn secret before returning!
    const revRes = await fetch(`${base}/api/conversations/${conv.id}/plans/p1/blind-drafts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "reveal",
        step: "s1",
        required_reviewers: ["agent-risk-cost-reviewer", "agent-quant-auditor"],
      }),
    });
    assert.equal(revRes.status, 200);
    const revBody = await revRes.text();
    assert.ok(!revBody.includes(secretText), "blind-drafts reveal must scrub withdrawn secret");
  } finally {
    await server.close();
    await studio.close();
  }
});

test("W3-RQ3-P2-02 & UX-W3-RAQS-V3-01/02 (EXP-RQ-05/06): spline_knots gating, gate_reports localization, and full ZH built-in agent localization", () => {
  // P2-02: quadratic neutralize must NOT display spline_knots; cubic_spline DOES display spline_knots
  const quadLines = textOf("strategy", {
    expression: "$close",
    processing: [{ kind: "neutralize", fields: ["market_cap"], nonlinear_basis: "quadratic", spline_knots: 5 }],
  });
  assert.ok(!quadLines.includes("5 knots"), `quadratic basis must not show spline_knots: ${quadLines}`);
  const splineLines = textOf("strategy", {
    expression: "$close",
    processing: [{ kind: "neutralize", fields: ["market_cap"], nonlinear_basis: "cubic_spline", spline_knots: 5 }],
  });
  assert.ok(splineLines.includes("5 knots"), `cubic_spline must show spline_knots: ${splineLines}`);

  // EXP-RQ-05 (UX-W3-RAQS-V3-01): gate_reports notices contain ZERO raw 'gate_reports' token
  const enOn = wave3.organization.gateReportsEnabled("Strategy Researcher");
  const enOff = wave3.organization.gateReportsDisabled("Strategy Researcher");
  assert.ok(!enOn.includes("gate_reports") && !enOff.includes("gate_reports"));

  // EXP-RQ-06 (UX-W3-RAQS-V3-02): ZH built-in catalog covers research-assistant, copilot, planner, memory-maintainer, Quant IC, and preserves custom names
  const zhAgents = BUILTIN_CATALOG.zh.agents;
  assert.equal(localizeAgentName("research-assistant", "Research Assistant", zhAgents), "研究助理");
  assert.equal(localizeAgentName("copilot", "Research Assistant", zhAgents), "研究助理");
  assert.equal(localizeAgentName("agent-planner", "Planner", zhAgents), "规划器");
  assert.equal(localizeAgentName("agent-memory-maintainer", "Memory Maintainer", zhAgents), "记忆维护员");
  assert.equal(localizeAgentName("agent-factor-researcher", "Factor Researcher", zhAgents), "因子研究员");
  assert.equal(localizeAgentName("agent-risk-cost-reviewer", "Risk & Cost Reviewer", zhAgents), "风控与成本审核员");
  assert.equal(localizeAgentName("agent-quant-auditor", "Quant Auditor", zhAgents), "量化审计员");
  assert.equal(localizeAgentName("agent-portfolio-constructor", "Portfolio Constructor", zhAgents), "组合构建师");
  assert.equal(localizeAgentName("unknown-id", "Research Assistant", zhAgents), "研究助理");
  assert.equal(localizeAgentName("custom-alpha-1", "My Custom Alpha Bot", zhAgents), "My Custom Alpha Bot");
  assert.equal(localizeAgentDisplayName("Planner", zhAgents), "规划器");
  assert.equal(localizeAgentDisplayName("Memory Maintainer", zhAgents), "记忆维护员");
  // Strategy enum value formatter works cleanly
  assert.ok(typeof wave3.strategy.formatSummaryValue("kind", "index_enhanced") === "string");
  assert.ok(typeof wave3.strategy.formatSummaryValue("status", "ok") === "string");
});
