// Zero-mock progressive on-demand disclosure & outbound payload byte-budget regression suite
// Covers RQ-SUPPLY-P0-1..4, RQ-SUPPLY-P1-5..9, P2 sweep, and TaskPage format badge accuracy.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { render as codexRender } from "../src/models/codex.ts";
import { microCompactOutboundMessages } from "../src/agent/compaction.ts";
import { renderBrief } from "../src/agent/study.ts";
import { CORE, tierExtension } from "../src/agent/tiers.ts";
import { WORKSPACE_READ_TOOLS } from "../src/agent/engine-tools.ts";
import { RESULT_BUDGET } from "../src/agent/budget.ts";
import { artifactPresentation } from "../web/src/chat/taskModel.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { Type } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";

let fixture: Fixture;

before(async () => {
  fixture = await startEngine();
});

after(async () => {
  await fixture?.close();
});

test("RQ-SUPPLY-P0-3/P1-5/P1-6/P1-7/P1-8: Real Studio assemblies enforce progressive disclosure, real byte budgets, zero phantom tool_search, and core non-deferred tools", async () => {
  for (const heavy of ["study_draft", "learning_draft", "improvement_draft"]) {
    assert.ok(!WORKSPACE_READ_TOOLS.has(heavy), `${heavy} must stay out of WORKSPACE_READ_TOOLS`);
  }

  let pluginTools: string[] = [];
  let pluginPromptChars = 0;
  let forgeTools: string[] = [];
  let forgePromptChars = 0;
  let helperTools: string[] = [];
  let helperSystemText = "";
  let helperCalled = false;

  const models = scriptedModels((req) => {
    const rendered = codexRender(req.messages, { argumentsNote: true, replyLanguage: "match_user", sharedShapes: true });
    if (req.tools.includes("forge_plugin_draft")) {
      pluginTools = [...req.tools];
      pluginPromptChars = rendered.prompt.length;
      return say("Plugin prompt measured.");
    }
    if (req.tools.includes("forge_draft")) {
      forgeTools = [...req.tools];
      forgePromptChars = rendered.prompt.length;
      return say("Agent forge prompt measured.");
    }
    if (rendered.prompt.includes("platform helper working for another agent")) {
      helperTools = [...req.tools];
      helperSystemText = rendered.prompt;
      return say("Helper checked workspace cleanly.");
    }
    if (req.text.includes("CALL_HELPER_AUDIT") && !helperCalled) {
      helperCalled = true;
      return call("subagent", { helper: "workspace_finder", task: "Check existing studies." });
    }
    return say("Done.");
  });

  const studio = await openStudio(fixture, models, "rq-supply-assemblies");
  try {
    assert.equal(studio.runtime.value("shared_shapes"), "on", "shared_shapes defaults to on");
    // 1) RQ-SUPPLY-P1-5: extensions.sandbox has tiers.agent_unit spliced in (no 57-tool / 104KB leak!)
    const sandboxNames = studio.extensions.sandbox.map((e) => e.name);
    assert.ok(sandboxNames.includes("tiers-agent_unit"), `extensions.sandbox MUST include tiers-agent_unit (got ${sandboxNames.join(",")})`);
    assert.ok(sandboxNames.includes("episodes"), "specialist/sandbox assembly includes episodes extension (RQ-SUPPLY-P1-8)");

    // 1b) Skill trial tier stays ultra-lean (<= 12 tools, skill_read resident, no 20-tool / 51KB agent_unit bloat)
    const skillTrialExts = studio.extensions.agent({ capabilities: ["read_research"] }, "unit", false);
    assert.ok(CORE.skill_trial.includes("skill_read"), "CORE.skill_trial keeps skill_read resident");
    assert.ok(CORE.skill_trial.length <= 10, `CORE.skill_trial must stay <= 10 tools (got ${CORE.skill_trial.length})`);
    assert.ok(skillTrialExts.length > 0);
    const skillTierExt = studio.extensions.find("tiers-skill_trial");
    assert.ok(skillTierExt, "tiers-skill_trial extension is registered in Studio");

    // 2) Forge & PluginForge mount tiers-forge and slim FORGE_READ_EXTENSION
    const forgeExtNames = studio.extensions.forge.map((e) => e.name);
    const pluginExtNames = studio.extensions.pluginForge.map((e) => e.name);
    assert.ok(forgeExtNames.includes("tiers-forge"), "forge mounts tiers-forge");
    assert.ok(pluginExtNames.includes("tiers-forge"), "pluginForge mounts tiers-forge");
    assert.ok(forgeExtNames.includes("engine-forge-read"), "forge mounts engine-forge-read");
    assert.ok(pluginExtNames.includes("engine-forge-read"), "pluginForge mounts engine-forge-read");

    // 3) Measure real outbound Turn-0 prompts for PluginForge and Agent Forge
    const pf = await studio.conversations.createForge("Supply Plugin Probe", BG, { kind: "plugin", mode: "new", auto: true });
    await studio.conversations.send(pf.id, "Could you clarify whether you want skills or agents?");
    await studio.harness.waitForIdle(BG);

    const af = await studio.conversations.createForge("Supply Agent Probe", BG, { kind: "agent", mode: "new", auto: true });
    await studio.conversations.send(af.id, "Could you clarify the target audience?");
    await studio.harness.waitForIdle(BG);

    assert.ok(pluginTools.length > 0 && pluginTools.length <= 10, `PluginForge Turn-0 resident tools MUST be <= 10 (got ${pluginTools.length}: ${pluginTools.join(",")})`);
    assert.ok(pluginPromptChars > 0 && pluginPromptChars <= 18_000, `PluginForge Turn-0 prompt MUST be <= 18,000 chars (5x smaller than 81.8K baseline; got ${pluginPromptChars})`);
    assert.ok(forgeTools.length > 0 && forgeTools.length <= 11, `Agent Forge Turn-0 resident tools MUST be <= 11 (got ${forgeTools.length}: ${forgeTools.join(",")})`);
    assert.ok(forgePromptChars > 0 && forgePromptChars <= 18_000, `Agent Forge Turn-0 prompt MUST be <= 18,000 chars (got ${forgePromptChars})`);
    for (const forbidden of ["study_draft", "learning_draft", "improvement_draft", "backtest_run", "strategy_save"]) {
      assert.ok(!pluginTools.includes(forbidden), `PluginForge must not carry ${forbidden}`);
      assert.ok(!forgeTools.includes(forbidden), `Forge must not carry ${forbidden}`);
    }

    // 4) RQ-SUPPLY-P1-7: Subagent gets strictly read-only tools and ZERO phantom <on_demand_tools> tool_search instructions
    const main = await studio.conversations.create("Subagent Audit");
    await studio.conversations.send(main.id, "CALL_HELPER_AUDIT");
    await studio.harness.waitForIdle(BG);
    assert.ok(helperTools.length > 0, "subagent ran");
    for (const mut of ["study_draft", "strategy_save", "data_fetch", "backtest_run", "tool_search"]) {
      assert.ok(!helperTools.includes(mut), `subagent must not receive ${mut}`);
    }
    assert.ok(!helperSystemText.includes("call tool_search"), `subagent without tool_search must never receive phantom <on_demand_tools> prompt`);

    // 5) RQ-SUPPLY-P1-6: tierExtension clears upstream deferred: true on tools listed in CORE[role]
    const pyDeferredTools: ToolRegistration[] = [
      { name: "backtest_analyze", description: "Analyze backtest", parameters: Type.Object({}), deferred: true as const, execute: async () => ({ output: [] }) },
      { name: "account_audit", description: "Audit account", parameters: Type.Object({}), deferred: true as const, execute: async () => ({ output: [] }) },
      { name: "factor_portfolios", description: "Extra factor portfolios", parameters: Type.Object({}), deferred: true as const, execute: async () => ({ output: [] }) },
    ];
    const studyTier = tierExtension("research_study", pyDeferredTools);
    const wrapFor = (name: string) => {
      const found = studyTier.wraps?.find((w) => "tool" in w && w.tool === name);
      assert.ok(found && "tool" in found, `wrap for ${name}`);
      return found;
    };
    assert.ok(CORE.research_study.includes("backtest_analyze") && CORE.research_study.includes("account_audit"));
    const unwrappedAnalyze = wrapFor("backtest_analyze").wrap(pyDeferredTools[0]!);
    const unwrappedAudit = wrapFor("account_audit").wrap(pyDeferredTools[1]!);
    const wrappedExtra = wrapFor("factor_portfolios").wrap(pyDeferredTools[2]!);
    assert.equal(unwrappedAnalyze.deferred, undefined, "CORE.research_study tool backtest_analyze must have deferred cleared");
    assert.equal(unwrappedAudit.deferred, undefined, "CORE.research_study tool account_audit must have deferred cleared");
    assert.equal(wrappedExtra.deferred, true, "Non-core tool factor_portfolios remains deferred");

    // 6) RQ-SUPPLY-P0-3: shared_shapes deduplicates 22K+ candidate schema shared across backtest_run & factor_analyze
    const sharedCandidate = Type.Object({ expression: Type.String({ description: "c".repeat(22_000) }), name: Type.String() });
    const studyTools = [
      { name: "backtest_run", description: "Run backtest.", parameters: Type.Object({ candidate: sharedCandidate }) },
      { name: "factor_analyze", description: "Analyze factor.", parameters: Type.Object({ candidate: sharedCandidate }) },
    ];
    const withShared = codexRender(
      [{ role: "system", content: "Study.", toolsAdded: studyTools, timestamp: 1 }, { role: "user", content: "Run", timestamp: 2 }],
      { argumentsNote: true, replyLanguage: "match_user", sharedShapes: true },
    );
    const withoutShared = codexRender(
      [{ role: "system", content: "Study.", toolsAdded: studyTools, timestamp: 1 }, { role: "user", content: "Run", timestamp: 2 }],
      { argumentsNote: true, replyLanguage: "match_user", sharedShapes: false },
    );
    assert.ok(withoutShared.prompt.length - withShared.prompt.length >= 20_000, `shared_shapes must cut >=20KB repeated candidate schema (saved=${withoutShared.prompt.length - withShared.prompt.length})`);
  } finally {
    await studio.close();
  }
});

test("RQ-SUPPLY-P0-1/P0-4/P1-9 & TaskPage badge: handoff_read pagination cap, <study_brief> 10K asset cap, non-destructive micro-compaction, and non-MD artifact badges", async () => {
  // 1) RQ-SUPPLY-P0-4: <study_brief> with 15 x 10K bound assets (150KB raw) stays cleanly bounded with directory handles
  const hugeAssets = Array.from({ length: 15 }, (_, idx) => ({
    id: `asset-learn-${idx}`,
    version: `v${idx}`,
    kind: "skill",
    name: `Skill ${idx}`,
    scope: `Scope ${idx}`,
    content: { instructions: "X".repeat(10_000) },
  }));
  const briefXml = renderBrief({
    study_id: "study-learn-cap",
    kind: "learning",
    bound_assets: hugeAssets,
    budget: { experiments: 3 },
  });
  assert.ok(briefXml.length <= 16_000, `<study_brief> must cap 150KB bound_assets cleanly (got ${briefXml.length})`);
  assert.match(briefXml, /"representation":"directory_handle"/);
  assert.match(briefXml, /"read_with":"assets_read"/);

  // 2) RQ-SUPPLY-P1-9: Outbound micro-compaction shrinks stale oversized toolResult payloads while leaving input array immutable
  const bigBody = JSON.stringify({ artifact_id: "art-1234567890abcdef12345678", rows: "R".repeat(32_000) });
  const history = [
    { role: "system" as const, content: "Sys", timestamp: 1 },
    { role: "user" as const, content: "Step 1", timestamp: 2 },
    { role: "toolResult" as const, toolCallId: "c1", toolName: "artifact_read", content: [{ type: "text" as const, text: bigBody }], details: { artifact_id: "art-1234567890abcdef12345678" }, isError: false, timestamp: 3 },
    { role: "toolResult" as const, toolCallId: "c2", toolName: "artifact_read", content: [{ type: "text" as const, text: bigBody }], details: { artifact_id: "art-abcdef1234567890abcdef12" }, isError: false, timestamp: 4 },
    ...Array.from({ length: 10 }, (_, idx) => ({ role: "user" as const, content: `Follow-up ${idx}`, timestamp: 10 + idx })),
  ];
  const reduced = microCompactOutboundMessages(history, 40_000);
  assert.equal(reduced.compacted, 2, "both stale 32K toolResults micro-compacted");
  assert.ok(reduced.savedChars > 55_000, `savedChars must exceed 55K (got ${reduced.savedChars})`);
  const compactedText = (reduced.messages[2] as { content: { text: string }[] }).content[0]!.text;
  assert.match(compactedText, /art-1234567890abcdef12345678/);
  assert.match(compactedText, /artifact_read/);
  // Source message in original array remains 100% untouched (non-destructive)
  assert.equal((history[2]!.content[0] as { text: string }).text.length, bigBody.length);

  // 3) RQ-SUPPLY-P0-1: Oversized 45K spilled handoff read via handoff_read respects RESULT_BUDGET and returns visible next_offset cursor
  const huge45k = "A".repeat(25_000) + "\nMIDDLE_MARKER\n" + "B".repeat(20_000);
  let firstPageJson = "";
  let secondPageJson = "";
  let handleSeen = "";
  const studio = await openStudio(
    fixture,
    scriptedModels(({ messages, text }) => {
      const m = text.match(/handle=(artifact:[0-9a-f]{64})/);
      if (m) {
        handleSeen = m[1]!;
        return call("handoff_read", { handle: handleSeen });
      }
      const last = messages.findLast((msg) => msg.role === "toolResult" && msg.toolName === "handoff_read");
      if (last && last.role === "toolResult") {
        const payload = last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
        if (!firstPageJson) {
          firstPageJson = payload;
          const parsed = JSON.parse(payload) as { next_offset: number | null };
          if (parsed.next_offset !== null) {
            return call("handoff_read", { handle: handleSeen, offset: parsed.next_offset });
          }
        } else {
          secondPageJson = payload;
        }
      }
      return say("Paged handoff complete.");
    }),
    "rq-supply-handoff-page",
  );
  try {
    const conv = await studio.conversations.create("45K Spill Parent");
    const cid = conversationId(conv.id)!;
    const handle = (await studio.harness.conversation(cid, BG))!;
    await studio.extensions.work.start(studio.harness, handle, "req-45k", { title: "45K Brief", objective: huge45k }, BG);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const units = Object.values((await studio.harness.snapshot(WorkDoc, cid, BG))?.units ?? {});
      if (units.length && units.every((u) => ["done", "failed", "blocked", "timed_out", "stopped", "cancelled", "discarded"].includes(u.status))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await studio.harness.waitForIdle(BG);
    assert.ok(firstPageJson.length > 0 && firstPageJson.length <= RESULT_BUDGET, `handoff_read first page must be <= RESULT_BUDGET (got ${firstPageJson.length})`);
    const p1 = JSON.parse(firstPageJson) as { offset: number; total: number; next_offset: number | null; text: string };
    assert.ok(p1.total >= huge45k.length, `handoff_read total must cover full 45K brief (got ${p1.total} vs ${huge45k.length})`);
    assert.ok(typeof p1.next_offset === "number" && p1.next_offset > 0, "visible next_offset cursor returned to model");
    assert.ok(secondPageJson.length > 0 && secondPageJson.length <= RESULT_BUDGET, `handoff_read second page must be <= RESULT_BUDGET (got ${secondPageJson.length})`);
  } finally {
    await studio.close();
  }

  // 4) TaskPage artifactPresentation derives real format badges instead of hardcoding "MD"
  assert.equal(artifactPresentation({ kind: "output", title: "factor_ic_summary.csv", role: "deliverable" }).badgeText, "CSV");
  assert.equal(artifactPresentation({ kind: "output", title: "audit_memo.json", role: "deliverable" }).badgeText, "JSON");
  assert.equal(artifactPresentation({ kind: "output", title: "IC Memo", filePath: "reports/ic-memo.pdf", role: "deliverable" }).badgeText, "PDF");
  assert.equal(artifactPresentation({ kind: "file", title: "equity_curve.png", role: "process" }).badgeText, "PNG");
  assert.equal(artifactPresentation({ kind: "output", title: "memo.md", role: "deliverable" }).badgeText, "MD");
});
