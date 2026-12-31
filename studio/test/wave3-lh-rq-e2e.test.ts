/**
 * Wave 3 Pre-Release Real-Engine Zero-Mock E2E Verification Suite (`RAQS-v0.5` / `LH-RQ-01..12`).
 *
 * Strictly zero mocks for EngineClient or cohort_gate: boots a real Python EngineProcess, real Studio Harness,
 * and real HTTP Gateway against isolated temporary directories and exercises every cross-layer contract.
 */

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { conversationId } from "../src/agent/documents.ts";
import { EpisodeDoc } from "../src/agent/episodes.ts";
import { BUILD_READING } from "../src/agents/forge.ts";
import { PlanDoc, requireMandatoryReview } from "../src/agent/plan.ts";
import { CORE } from "../src/agent/tiers.ts";
import { createMcpTrialConnectorAdapters } from "../src/connectors/grants.ts";
import { startGateway } from "../src/http/server.ts";
import { codexProvider, schema as codexSchema } from "../src/models/codex.ts";
import { costFacts } from "../src/shared/costs.ts";
import { needsYouOf } from "../src/shared/needs-you.ts";
import { textOf } from "../web/src/assets/content.ts";
import { localizeAgentName } from "../web/src/ui/builtinAgents.ts";
import { humanFactorTitle } from "../web/src/ui/factorTitle.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture.close();
});

test("LH-RQ-01/02/03: Quant IC plan_set(template='quant_ic'), TaskCard cancel route, MandatoryReviewGate 409, and AuditProjection export", async () => {
  let planned = false;
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("Quant IC") && !planned) {
      planned = true;
      return call("plan_set", {
        goal: "Run institutional Quant IC workflow on ZZ500",
        template: "quant_ic",
      });
    }
    return say("Quant IC plan created.");
  });
  const studio = await openStudio(fixture, models, "w3-quant-ic-plan");
  const gateway = await startGateway(studio, { port: 0 });
  const headers = { "x-raqs-token": gateway.token, "content-type": "application/json" };
  try {
    const conv = await studio.conversations.create("Wave3 Quant IC Plan");
    await studio.conversations.send(conv.id, "Create a Quant IC research plan.");
    await studio.harness.waitForIdle(BG);

    const cid = conversationId(conv.id)!;
    const planDoc = await studio.harness.snapshot(PlanDoc, cid, BG);
    const planIds = Object.keys(planDoc?.plans ?? {});
    assert.ok(planIds.length >= 1, "plan_set created a persisted Plan");
    const planId = planIds[0]!;
    const plan = planDoc!.plans[planId]!;
    assert.ok(
      plan.steps.some((step) => step.assignee?.kind === "agent" && step.assignee.agent === "agent-factor-researcher") &&
      plan.steps.some((step) => step.assignee?.kind === "agent" && step.assignee.agent === "agent-quant-auditor"),
      "template='quant_ic' populated 4-seat Quant IC plan steps",
    );

    // Bounded AuditProjection export via live HTTP route
    const auditRes = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${conv.id}/plans/${planId}/audit-export`, { headers });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as { lines?: number; markdown?: string; summary?: unknown };
    assert.ok(auditBody.markdown || auditBody.summary, "audit-export returned bounded IC projection");

    // MandatoryReviewGate: require -> stale request_id 409 -> valid decision 200 (GAP-R-04)
    const updatedPlan = await studio.harness.commit(async (tx) => {
      return await requireMandatoryReview(tx, cid, planId, {
        reviewer: "human-ic-chair",
        step: plan.steps[0]!.id,
        reason: "Confirm PIT compliance before OOS",
      });
    }, BG);
    const gate = updatedPlan.steps[0]!.mandatoryReview;
    assert.ok(gate?.requestId, "requireMandatoryReview issued a requestId");

    const staleDecision = await fetch(
      `http://127.0.0.1:${gateway.port}/api/conversations/${conv.id}/plans/${planId}/mandatory-review`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "decide",
          step: plan.steps[0]!.id,
          revision: plan.steps[0]!.revision,
          decision: "approved",
          request_id: "mrev-stale-mismatch",
          reviewer: "human-ic-chair",
        }),
      },
    );
    assert.equal(staleDecision.status, 409, "MandatoryReviewGate stale request_id returns HTTP 409");

    const okDecision = await fetch(
      `http://127.0.0.1:${gateway.port}/api/conversations/${conv.id}/plans/${planId}/mandatory-review`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "decide",
          step: plan.steps[0]!.id,
          revision: plan.steps[0]!.revision,
          decision: "approved",
          request_id: gate!.requestId,
          reviewer: "human-ic-chair",
        }),
      },
    );
    assert.equal(okDecision.status, 200, "Valid MandatoryReviewGate decision succeeds");

    // TaskCard cancel route uses POST /api/conversations/:id/plans/:plan { action: "cancel" } (GAP-R-01)
    const cancelRes = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${conv.id}/plans/${planId}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "cancel" }),
    });
    assert.equal(cancelRes.status, 200, "TaskCard cancel route returns HTTP 200 (not 404)");
    const afterCancel = (await studio.harness.snapshot(PlanDoc, cid, BG))?.plans[planId];
    assert.equal(afterCancel?.state, "cancelled");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("LH-RQ-04/05/06/07: Unified /api/usage, /api/methods, /api/cache/revoke, /api/audit/non-pit-industry, schedules token_cap + failed_count, and needs-you decay", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Ready.")), "w3-control-plane");
  const gateway = await startGateway(studio, { port: 0 });
  const headers = { "x-raqs-token": gateway.token, "content-type": "application/json" };
  try {
    // 1) GET /api/usage returns unified workspaceBudget + budget + work (GAP-R-06)
    const usageRes = await fetch(`http://127.0.0.1:${gateway.port}/api/usage`, { headers });
    assert.equal(usageRes.status, 200);
    const usage = (await usageRes.json()) as Record<string, unknown>;
    assert.ok("budget" in usage && "workspaceBudget" in usage && "work" in usage);

    // 2) GET /api/methods & GET /api/audit/non-pit-industry & POST /api/cache/revoke (GAP-R-09)
    const methodsRes = await fetch(`http://127.0.0.1:${gateway.port}/api/methods`, { headers });
    assert.equal(methodsRes.status, 200);
    assert.ok(Array.isArray(((await methodsRes.json()) as { methods: unknown[] }).methods));

    const auditRes = await fetch(`http://127.0.0.1:${gateway.port}/api/audit/non-pit-industry`, { headers });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as Record<string, unknown>;
    assert.ok("total_runs" in auditBody);

    const revokeRes = await fetch(`http://127.0.0.1:${gateway.port}/api/cache/revoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({ purge_entries: true }),
    });
    assert.equal(revokeRes.status, 200);

    // 3) POST /api/schedules preserves token_cap and GET /api/schedules exposes failed_count (GAP-R-08)
    const schedCreate = await fetch(`http://127.0.0.1:${gateway.port}/api/schedules`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Daily ZZ500 Check",
        kind: "request",
        request: "Check strategy tracking status",
        timing: { kind: "every", minutes: 60 },
        timezone: "Asia/Shanghai",
        token_cap: 15000,
      }),
    });
    assert.equal(schedCreate.status, 200, await schedCreate.text().catch(() => ""));
    const schedListRes = await fetch(`http://127.0.0.1:${gateway.port}/api/schedules`, { headers });
    assert.equal(schedListRes.status, 200);
    const schedList = (await schedListRes.json()) as { schedules: { name: string; tokenCap?: number }[]; failed_count?: number };
    assert.equal(typeof schedList.failed_count, "number");
    const createdSched = schedList.schedules.find((item) => item.name === "Daily ZZ500 Check");
    assert.equal(createdSched?.tokenCap, 15000);

    // 4) Needs-you projects decayingStrategies cleanly without breaking baseline counts when absent (GAP-Q-06)
    const emptyNeeds = needsYouOf({ conversations: [], proposals: [], questions: [], work: [], schedules: [] });
    assert.deepEqual(emptyNeeds.counts, { decide: 0, answer: 0, reply: 0, failed: 0, new: 0 });
    const decayNeeds = needsYouOf({
      conversations: [],
      proposals: [],
      questions: [],
      work: [],
      schedules: [],
      decayingStrategies: [
        { strategy: "strat-decay-1", name: "ZZ500 Residual Momentum", position: "below", recommended_action: "retire", project: "proj-1" },
      ],
    });
    assert.equal(decayNeeds.counts.decay, 1);
    assert.equal(decayNeeds.by_project["proj-1"], 1);
    assert.equal(decayNeeds.items[0]?.kind, "decay");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("LH-RQ-08/09/10: Forge lean tool surface, CORE.agent_unit output_read/study_inspect, codex typed schema priority, and MCP trial adapter", async () => {
  // 1) CORE.agent_unit has output_read & study_inspect and BUILD_READING mentions lookup (RAQS-FORGE-AGENT-01)
  assert.ok(CORE.agent_unit.includes("output_read"), "CORE.agent_unit includes output_read");
  assert.ok(CORE.agent_unit.includes("study_inspect"), "CORE.agent_unit includes study_inspect");
  assert.ok(CORE.conversation.includes("plan_review"), "CORE.conversation includes plan_review");
  assert.match(BUILD_READING, /output_find/i);

  // 2) Forge plugin builder turnEnd deterministic draft-guard & lean tool surface (RAQS-FORGE-PLUGIN-BUILDER-01)
  let forgeTurn = 0;
  const models = scriptedModels(({ tools, last }) => {
    if (tools.includes("forge_plugin_draft")) {
      forgeTurn += 1;
      assert.ok(tools.length <= 22, `Forge plugin tool surface should be ultra-lean (got ${tools.length}: ${tools.join(", ")})`);
      for (const heavy of ["study_draft", "learning_draft", "improvement_draft", "factor_find", "data_describe", "account_audit"]) {
        assert.ok(!tools.includes(heavy), `Heavy research tool ${heavy} must not bloat Forge prompt`);
      }
      if (forgeTurn === 1) {
        return say("I have drafted the plugin package for you.");
      }
      if (last.role === "user" && typeof last.content === "string" && last.content.includes("forge_plugin_draft")) {
        return say("Acknowledged Forge draft reminder.");
      }
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "w3-forge-guard");
  try {
    const conv = await studio.conversations.createForge("New Plugin Test", BG, { kind: "plugin", mode: "new", auto: true });
    await studio.conversations.send(conv.id, "Build a plugin with one skill for dividend screening.");
    for (let i = 0; i < 80 && forgeTurn < 2; i++) {
      await studio.harness.waitForIdle(BG);
      if (forgeTurn >= 2) break;
      await delay(50);
    }
    await studio.harness.waitForIdle(BG);
    assert.ok(forgeTurn >= 2, `Deterministic ForgeDoc guard must re-prompt when draft not saved (turns=${forgeTurn})`);
  } finally {
    await studio.close();
  }

  // 3) Codex typed schema prioritizes forge_plugin_draft even with large schema (> 4000 chars) & registers gpt-5
  const tempDir = await mkdtemp(join(tmpdir(), "raqs-w3-codex-"));
  try {
    const schemaTool = {
      name: "forge_plugin_draft",
      description: "Save structured plugin draft",
      parameters: Type.Object({
        name: Type.String({ description: "x".repeat(4200) }),
        description: Type.String(),
        skills: Type.Array(Type.Object({ name: Type.String(), instructions: Type.String() })),
      }),
    };
    const otherTool = {
      name: "lookup",
      description: "Lookup",
      parameters: Type.Object({ query: Type.String() }),
    };
    const built = codexSchema([schemaTool as never, otherTool as never]) as Record<string, any>;
    const callItem = built.properties.tool_calls.items;
    const variants = (callItem.anyOf ?? [callItem]) as { properties?: { name?: { const?: string; enum?: string[] }; arguments?: unknown } }[];
    const forgeEntry = variants.find((item) => item.properties?.name?.const === "forge_plugin_draft" || item.properties?.name?.enum?.includes("forge_plugin_draft"));
    assert.ok(forgeEntry?.properties?.arguments, "forge_plugin_draft stays natively typed above 4000 chars");

    const standIn = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "debug" && args[1] === "models") {
  console.log(JSON.stringify({ models: [{ slug: "gpt-5", context_window: 500000 }] }));
  process.exit(0);
}
process.exit(0);
`;
    const bin = join(tempDir, "codex");
    await writeFile(bin, standIn);
    await chmod(bin, 0o755);
    await writeFile(join(tempDir, "auth.json"), "{}");
    const m = createModels();
    m.setProvider(codexProvider(bin));
    assert.ok(m.getModel("codex", "gpt-5"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  // 4) Verified MCP trial connector adapter handles read-only call and unknown_outcome cleanly (GAP-R-07)
  const serverDef = { id: "sec-edgar", name: "SEC EDGAR", plugin: "plug-sec", command: "node", args: ["sec.js"], env: {} } as never;
  const fakeClient = {
    alive: true,
    server: serverDef,
    async tools() {
      return [
        { name: "lookup_filing", description: "Read filing metadata", inputSchema: { type: "object" } },
        { name: "get_flaky", description: "Flaky read", inputSchema: { type: "object" } },
      ];
    },
    async call(name: string) {
      if (name === "get_flaky") throw new Error("ECONNRESET transport dropped");
      return { text: "ok-filing", isError: false };
    },
  };
  const fakeMcp = {
    async server() {
      return serverDef;
    },
    async client() {
      return fakeClient as never;
    },
    authorization: {
      view() {
        return { state: "ready", account: "local" };
      },
    },
  };
  const adapters = createMcpTrialConnectorAdapters(fakeMcp as never);
  const session = await adapters("sec-edgar");
  assert.ok(session, "MCP trial adapter creates live session for connected connector");
  const okCall = await session!.send("lookup_filing", {});
  assert.equal(okCall.status, "verified_succeeded");
  const failedCall = await session!.send("get_flaky", {});
  assert.equal(failedCall.status, "unknown_outcome", "Transport error surfaces status='unknown_outcome'");
});

test("LH-RQ-11/12: Costs sqrt_adv formula, all 6 C3 optimizer labels, humanFactorTitle, localizeAgentName, and EpisodeDoc", async () => {
  // 1) costs.ts sqrt_adv market impact & execution_delay_bars (GAP-Q-02)
  const facts = costFacts({
    fee_bps: 1.5,
    slippage_bps: 2,
    impact_model: "sqrt_adv",
    impact_cost: 0.1,
    execution_delay_bars: 1,
    sell_tax_bps: 5,
  });
  const joined = facts.map(([label, value]) => `${label}:${value}`).join(" | ");
  assert.match(joined, /sqrt|√|ADV/i);
  assert.match(joined, /1 bar/i);

  // 2) assets/content.ts renders all 6 C3 institutional optimizers accurately (GAP-Q-03)
  for (const method of ["erc", "hrp", "herc", "black_litterman", "dynamic_mpo", "robust_mvo"]) {
    const rendered = textOf("strategy", {
      expression: "$close/Ref($close,5)-1",
      top_k: 10,
      rebalance_every: 5,
      allocation: { method },
      neutralize: { method: "nonlinear_neutralize" },
      combine: { method: "icir_net_cost" },
    });
    assert.ok(rendered.length > 20, `C3 optimizer ${method} renders readable strategy description`);
    assert.ok(!rendered.includes("undefined"), `C3 optimizer ${method} contains no undefined interpolation: ${rendered}`);
  }

  // 3) humanFactorTitle & localizeAgentName produce clean human titles without raw IDs (UX-W3-RAQS-02)
  const title = humanFactorTitle("Mean($close, 20) / Std($close, 20)", "zh");
  assert.ok(title && !title.includes("$close"), `humanFactorTitle hides raw $close formula: ${title}`);
  const agentZh = localizeAgentName("agent-quant-auditor", "zh");
  assert.ok(agentZh && agentZh !== "agent-quant-auditor", `localizeAgentName localizes Quant IC auditor: ${agentZh}`);

  // 4) EpisodeDoc is defined cleanly
  assert.ok(EpisodeDoc);
});


test("W3-REV2-IC-RSI-MEM-UX: Cohort-gate 5 sealed OOS fields, ReviewReadLedger fail-closed attest, memory-before-compaction order, resource_read hint, and Web payload contracts", async () => {
  const { WORKSPACE_READ_TOOLS } = await import("../src/agent/engine-tools.ts");
  const { PLAN_MODE_TOOLS } = await import("../src/agent/modes.ts");
  const { renderBrief } = await import("../src/agent/study.ts");
  const { microCompactOutboundMessages } = await import("../src/agent/compaction.ts");
  const { delistingSettlementCount, disciplineExportMarkdown } = await import("../web/src/ui/exportDiscipline.ts");

  // 1) Read-only research reviewers & Plan mode tools (W3-Q-P0-05 / W3-RQ-P2-02)
  assert.ok(WORKSPACE_READ_TOOLS.has("selection_audit"), "WORKSPACE_READ_TOOLS includes selection_audit");
  assert.ok(WORKSPACE_READ_TOOLS.has("backtest_analyze"), "WORKSPACE_READ_TOOLS includes backtest_analyze");
  assert.ok(PLAN_MODE_TOOLS.has("handoff_read"), "PLAN_MODE_TOOLS includes handoff_read");
  assert.ok(PLAN_MODE_TOOLS.has("team_draft"), "PLAN_MODE_TOOLS includes team_draft");
  assert.ok(!CORE.team_lead.includes("plan_review"), "CORE.team_lead no longer mounts plan_review");
  assert.ok(Array.isArray(CORE.readonly_reviewer), "CORE.readonly_reviewer tier defined");
  assert.ok(!BUILD_READING.includes("`lookup`"), "BUILD_READING replaced unmounted lookup with output_find");
  assert.ok(BUILD_READING.includes("output_find"), "BUILD_READING references output_find");

  // 2) study.ts renderBrief bounds bound_assets <= 10K chars (W3-RQ-P2-02)
  const giantAssets = Array.from({ length: 18 }, (_, i) => ({
    id: `asset-${i}`,
    version: "v1",
    kind: "skill",
    name: `Skill ${i}`,
    body: "x".repeat(4000),
  }));
  const briefXml = renderBrief({ objective: "Learn", bound_assets: giantAssets });
  assert.ok(briefXml.length <= 12_500, `study_brief with 18 large bound_assets must be tightly bounded (got ${briefXml.length})`);

  // 3) compaction.ts toolResultHandleHint dispatches resource_read cleanly (W3-RQ-M01)
  const hugeRes = JSON.stringify({ resource_id: "res-abc12345", section: 3, evidence_ref: "ev-1", text: "Z".repeat(25_000) });
  const compacted = microCompactOutboundMessages(
    [
      { role: "user", content: "Read resource", timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "resource_read",
        details: { resource_id: "res-abc12345", section: 3, evidence_ref: "ev-1" },
        content: [{ type: "text", text: hugeRes }],
        isError: false,
        timestamp: 2,
      },
      { role: "user", content: "Followup 1", timestamp: 3 },
      { role: "user", content: "Followup 2", timestamp: 4 },
      { role: "user", content: "Followup 3", timestamp: 5 },
      { role: "user", content: "Followup 4", timestamp: 6 },
      { role: "user", content: "Followup 5", timestamp: 7 },
      { role: "user", content: "Followup 6", timestamp: 8 },
      { role: "user", content: "Followup 7", timestamp: 9 },
      { role: "user", content: "Followup 8", timestamp: 10 },
    ],
    4_000,
  );
  const tr = compacted.messages.find((m) => m.role === "toolResult");
  const trText = tr && "content" in tr && Array.isArray(tr.content) ? String((tr.content[0] as { text?: string })?.text ?? "") : "";
  assert.ok(trText.includes("resource_read"), `Compacted resource_read handle hint must point to resource_read (got: ${trText.slice(0, 220)})`);
  assert.ok(trText.includes("section=3"), `Compacted resource_read handle hint must preserve section=3 locator (got: ${trText.slice(0, 220)})`);

  // 4) Real Studio assembly: memory precedes compaction & POST /cohort-gate forwards all 5 sealed OOS fields (W3-Q-P0-05 / W3-RQ-M01)
  let planned = false;
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("STAGE_D_COHORT") && !planned) {
      planned = true;
      return call("plan_set", { goal: "Quant IC sealed OOS cohort test", template: "quant_ic" });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "w3-rev2-e2e");
  const gateway = await startGateway(studio, { port: 0 });
  const headers = { "x-raqs-token": gateway.token, "content-type": "application/json" };
  try {
    // Check memory hook precedes compaction-ledger in copilot assembly (W3-RQ-M01)
    const copNames = studio.extensions.copilot.map((e) => e.name);
    assert.ok(copNames.indexOf("memory") >= 0 && copNames.indexOf("compaction-ledger") >= 0, `Expected memory & compaction-ledger in ${copNames.join(",")}`);
    assert.ok(copNames.indexOf("memory") < copNames.indexOf("compaction-ledger"), `memory must precede compaction-ledger in copilot (${copNames.join(",")})`);

    const conv = await studio.conversations.create("Rev2 Cohort Gate");
    await studio.conversations.send(conv.id, "STAGE_D_COHORT");
    await studio.harness.waitForIdle(BG);
    const cid = conversationId(conv.id)!;
    const planDoc = await studio.harness.snapshot(PlanDoc, cid, BG);
    const planId = Object.keys(planDoc?.plans ?? {})[0]!;

    // Call POST /cohort-gate with m_holdout=5 (exhausted) & search_contaminated=true -> MUST reject!
    const gateRes = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${conv.id}/plans/${planId}/cohort-gate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        candidate_step: "factor_search_backtest",
        winner: "cand-1",
        pbo_dsr_state: "pass",
        double_cost_survived: true,
        m_holdout: 5,
        m_max: 5,
        n_eff_active: 1.5,
        dsr_active: 0.42,
        search_contaminated: true,
      }),
    });
    assert.equal(gateRes.status, 200);
    const gate = (await gateRes.json()) as { admitted: boolean; reasons: string[] };
    assert.equal(gate.admitted, false, "Exhausted holdout budget & low DSR_active must block cohort_gate");
    assert.ok(gate.reasons.some((r) => /holdout|contaminated|dsr_active/i.test(r)), `Reasons must include sealed OOS blocks: ${gate.reasons.join(",")}`);

    // Verify /api/auth includes codex diagnostic
    const authRes = await fetch(`http://127.0.0.1:${gateway.port}/api/auth`, { headers });
    assert.equal(authRes.status, 200);
    const authBody = (await authRes.json()) as { providers: { id: string; diagnostic?: { reason?: string } }[] };
    const codexProv = authBody.providers.find((p) => p.id === "codex");
    assert.ok(codexProv?.diagnostic?.reason, "Codex provider exposes structured diagnostic reason");
  } finally {
    await gateway.close();
    await studio.close();
  }

  // 5) Web payload contracts: delisting array normalization, nonlinear_basis on kind='neutralize', impact_calibration, exportDiscipline
  assert.equal(delistingSettlementCount([{ instrument: "SH600001", date: "2024-01-03" }, { instrument: "SZ000002", date: "2024-02-01" }]), 2);
  assert.equal(delistingSettlementCount({ count: 3 }), 3);
  assert.equal(delistingSettlementCount([]), 0);

  const stratText = textOf("strategy", {
    expression: "$close/Ref($close,5)-1",
    top_k: 10,
    rebalance_every: 5,
    processing: [{ kind: "neutralize", fields: ["market_cap"], nonlinear_basis: "cubic_spline", spline_knots: 4, pre_winsorize_sigma: 3.5 }],
  });
  assert.match(stratText, /cubic spline/i);
  assert.match(stratText, /4 knots/i);
  assert.match(stratText, /3\.5σ/);

  const calFacts = costFacts({ fee_bps: 1.5, slippage_bps: 2, impact_model: "sqrt_adv", impact_cost: 0.1, impact_calibration: "cn-calibrated-v2" });
  assert.ok(calFacts.some(([, v]) => v.includes("cn-calibrated-v2")), "costFacts surfaces impact_calibration");

  const md = disciplineExportMarkdown(
    {
      experiments: 4,
      holdout_budget: { m_holdout: 1, m_max: 5, search_contaminated: false },
      selection: {
        pbo: 0.12,
        dsr: { probability: 0.92, n_eff_active: 3.4, dsr_active: 0.91 },
        n_eff_active: 3.4,
        dsr_active: 0.91,
        cohort_size: 4,
      },
    },
    4,
  );
  assert.match(md, /3\.4/);
  assert.match(md, /1\/5/);

  // needsYouOf surfaces decayingStrategies
  const ny = needsYouOf({
    proposals: [],
    questions: [],
    schedules: [],
    work: [],
    conversations: [],
    decayingStrategies: [{ strategy: "strat-1", name: "Mom5", position: "below", at: 1000, project: null }],
  });
  assert.ok(ny.items.some((item) => item.kind === "decay" && item.strategy === "strat-1"));
});
