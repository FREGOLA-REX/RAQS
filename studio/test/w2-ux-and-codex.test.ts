// Wave 2 consolidated UX, Codex, and Web Search contract tests covering RAQS-U01..U11 & RAQS-WEB-01.

import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { Type } from "@earendil-works/pi-ai";
import { codexProvider, lastUserMessageText, render, replyHasLanguageDrift, stripEnglishMetaLeak, userWroteOtherLanguage } from "../src/models/codex.ts";
import { assertRegisteredModel, parseModelChoice } from "../src/models/index.ts";
import { CATALOG } from "../src/runtime/catalog.ts";
import { COPILOT, EVIDENCE } from "../src/agent/prompts.ts";
import { STILL_STOPPED } from "../src/agent/guard.ts";
import { sourced, TURN_GUARD } from "../src/shared/speakers.ts";
import { countUnrecoveredToolFailures } from "../src/shared/turn-verification.ts";
import { costFacts } from "../src/shared/costs.ts";
import { parseUrl, urlOf } from "../src/shared/pages.ts";
import { isModelReady, STEPS } from "../web/src/ui/guide.ts";
import { guide as guideI18n } from "../web/src/i18n/guide.ts";
import {
  BUILTIN_CATALOG,
  localizeAgentDisplayName,
  localizeAgentName,
  localizeAgentRole,
  localizeAgentScope,
  localizeConnectorName,
  localizeConnectorProvides,
} from "../web/src/ui/builtinAgents.ts";
import { group, items, turnHasUnrecoveredWebFailure, turnStoppedUnfinished, turnUnrecoveredWebFailures } from "../web/src/chat/model.ts";
import { extractPlanProtocolChecklist, formatPlanConcern, isPlanAwaitingConfirmation, type TaskRecord } from "../web/src/chat/taskModel.ts";
import { humanFactorTitle } from "../web/src/ui/factorTitle.ts";
import { probability } from "../web/src/ui/numbers.ts";
import { disciplineExportMarkdown } from "../web/src/ui/exportDiscipline.ts";
import {
  formatResourceSubtitle,
  localizeConstruction,
  localizeDataLimitation,
  localizeObjective,
  localizeUniverseFilter,
  savedStrategyTarget,
} from "../web/src/ui/reportLocale.ts";
import { report as reportI18n } from "../web/src/i18n/report.ts";
import { classifyReportLoadError } from "../web/src/pages/reportError.ts";

let tempDir: string;

const STAND_IN_COUNTING = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
if (args[0] === "debug" && args[1] === "models") {
  console.log(JSON.stringify({ models: [{ slug: "gpt-5", context_window: 500000 }, { slug: "gpt-5-mini", context_window: 258400 }] }));
  process.exit(0);
}
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  const prev = fs.existsSync(process.env.CODEX_CALLS) ? Number(fs.readFileSync(process.env.CODEX_CALLS, "utf8")) : 0;
  fs.writeFileSync(process.env.CODEX_CALLS, String(prev + 1));
  fs.writeFileSync(process.env.CODEX_LAST_PROMPT, prompt);
  fs.writeFileSync(value("-o"), JSON.stringify({ message: process.env.CODEX_REPLY_TEXT || "这是中文回复，包含数据源状态说明。", tool_calls: [] }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }));
});
`;

before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "raqs-w2-ux-test-"));
  await writeFile(join(tempDir, "codex"), STAND_IN_COUNTING);
  await chmod(join(tempDir, "codex"), 0o755);
  await writeFile(join(tempDir, "auth.json"), "{}");
  process.env.CODEX_HOME = tempDir;
  process.env.CODEX_CALLS = join(tempDir, "calls.txt");
  process.env.CODEX_LAST_PROMPT = join(tempDir, "prompt.txt");
});

after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

test("RAQS-U01: model readiness requires active model provider to be signed in (never another provider)", () => {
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
  assert.equal(
    isModelReady({
      ready: false,
      model: { provider: "openai", modelId: "gpt-5-pro" },
      providers: [{ id: "codex", signedIn: true }],
    }),
    false,
  );
  assert.equal(
    isModelReady({
      ready: true,
      model: { provider: "codex", modelId: "gpt-5" },
      providers: [{ id: "codex", signedIn: true }],
    }),
    true,
  );
});

test("RAQS-U02: Codex catalog registers gpt-5 & gpt-5-mini, and assertRegisteredModel fails fast on unknown models", () => {
  const models = createModels();
  models.setProvider(codexProvider(join(tempDir, "codex")));
  assert.ok(models.getModel("codex", "gpt-5"), "gpt-5 registered in Codex catalog");
  assert.ok(models.getModel("codex", "gpt-5-mini"), "gpt-5-mini registered in Codex catalog");
  assert.doesNotThrow(() => assertRegisteredModel(models, parseModelChoice("codex/gpt-5:high")));
  assert.throws(
    () => assertRegisteredModel(models, parseModelChoice("codex/gpt-9.9-nonexistent:high")),
    /Unregistered model "codex\/gpt-9\.9-nonexistent".*codex\/gpt-5/,
  );
  assert.throws(
    () => assertRegisteredModel(models, parseModelChoice("ghost-provider/some-model:high")),
    /Unknown model provider "ghost-provider"/,
  );
});

test("RAQS-U03: Chinese user prompts match user language in 1 call (zero LANGUAGE_AGAIN 2x rewrite) and prompt distinguishes 3 data states", async () => {
  assert.equal(CATALOG.reply_language.default, "match_user");
  assert.equal(userWroteOtherLanguage("请查看当前有哪些可用的行情数据源"), true);
  assert.equal(userWroteOtherLanguage("Which datasets are currently available?"), false);

  // Prompt guidance explicitly separates 3 workspace data source states and matches user language
  assert.match(COPILOT, /connectable sources.*requiring configuration.*already ingested/is);
  assert.match(EVIDENCE, /Match the language the user wrote in/i);

  // Render under default match_user with Chinese user message does NOT append English-only override
  const renderedZh = render([{ role: "user", content: "请告诉我当前有哪些可用的数据源和行情数据。", timestamp: 1 }]);
  assert.match(renderedZh.prompt, /Reply in the language the user wrote in/);
  assert.doesNotMatch(renderedZh.prompt, /Any text you put in message is in English/);

  // End-to-end call through codexProvider on a Chinese user prompt with Chinese reply runs ONCE (no LANGUAGE_AGAIN retry!)
  await writeFile(process.env.CODEX_CALLS!, "0");
  process.env.CODEX_REPLY_TEXT = "目前工作区已接入的本地数据集和可拉取的数据源分属三类，我已为你整理如下。";
  const models = createModels();
  models.setProvider(codexProvider(join(tempDir, "codex")));
  const model = models.getModel("codex", "gpt-5")!;
  const reply = await models.completeSimple(
    model,
    {
      systemPrompt: "Research copilot.",
      messages: [{ role: "user", content: "请查看当前有哪些可用的数据源，并按状态分类说明。", timestamp: Date.now() }],
      tools: [{ name: "workspace_overview", description: "Inspect workspace.", parameters: Type.Object({}) }],
    },
    { reasoning: "high", sessionId: "conv-zh-u03" },
  );
  const callCount = Number(await readFile(process.env.CODEX_CALLS!, "utf8"));
  const lastPrompt = await readFile(process.env.CODEX_LAST_PROMPT!, "utf8");
  assert.equal(callCount, 1, "Chinese prompt with Chinese reply MUST NOT trigger second LANGUAGE_AGAIN call");
  assert.doesNotMatch(lastPrompt, /# Language, again/);
  const text = reply.content.find((b) => b.type === "text");
  assert.ok(text && text.type === "text" && text.text.includes("目前工作区"));
});

test("RAQS-U04: Chinese institutional localization covers Data sources, Quant IC seats, and eliminates raw cohort_gate/trial_ledger leaks", () => {
  const zhAgents = BUILTIN_CATALOG.zh.agents;
  const zhConn = BUILTIN_CATALOG.zh.connectors;
  assert.equal(localizeAgentName("agent-factor-researcher", "Factor Researcher", zhAgents), "因子研究员");
  assert.equal(localizeAgentDisplayName("Risk & Cost Reviewer", zhAgents), "风控与成本审核员");
  assert.equal(localizeAgentDisplayName("agent-risk-cost-reviewer", zhAgents), "风控与成本审核员");
  assert.equal(localizeConnectorName("a-share-market", "A-share Market Data", zhConn), "A 股行情数据");
  assert.match(localizeConnectorProvides("ths-market", "", zhConn), /同花顺/);
  const zhPortfolioScope = localizeAgentScope("agent-portfolio-constructor", { owns: ["raw cohort_gate"], notOwns: ["Bypassing cohort_gate"] }, zhAgents);
  assert.ok(zhPortfolioScope && zhPortfolioScope.owns.join(" ").includes("同批策略通过复核后才可评估"));
  assert.ok(zhPortfolioScope && !zhPortfolioScope.owns.join(" ").includes("cohort_gate"));
  assert.ok(zhPortfolioScope && !zhPortfolioScope.notOwns.join(" ").includes("cohort_gate"));
  const zhAuditorScope = localizeAgentScope("agent-quant-auditor", { owns: ["trial_ledger, DSR/PBO"], notOwns: ["Authoring"] }, zhAgents);
  assert.ok(zhAuditorScope && zhAuditorScope.owns.join(" ").includes("核对全部试验记录"));
  assert.ok(zhAuditorScope && !zhAuditorScope.owns.join(" ").includes("trial_ledger"));
  assert.ok(localizeAgentRole("agent-quant-auditor", "", zhAgents).includes("盲审"));
});

test("RAQS-U05: api.ts upload() dispatches scoped CHANGED event on data domain", async () => {
  const src = await readFile(join(import.meta.dirname, "..", "web", "src", "api.ts"), "utf8");
  const uploadBlock = src.slice(src.indexOf("export async function upload("), src.indexOf("const HELD_MS"));
  assert.match(uploadBlock, /dispatchEvent\(new CustomEvent\(CHANGED,\s*\{\s*detail:\s*\{\s*path:\s*"\/api\/resources",\s*domain:\s*"data"\s*\}\s*\}\)\)/);
});

test("RAQS-U06: STILL_STOPPED notice is localized and unrecovered web failures suppress Save-to-Artifacts", () => {
  const tl = items({
    entries: [
      { id: 1, kind: "raqs.notice", data: { text: STILL_STOPPED } },
      {
        id: 2,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "web_search", arguments: { query: "test" } },
              { type: "text", text: "Unable to verify online." },
            ],
          },
        ],
      },
      {
        id: 3,
        kind: "pi.toolResult",
        model: [
          {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "web_search",
            content: [{ type: "text", text: "web_unavailable" }],
            isError: true,
          },
        ],
      },
    ],
    running: {},
    busy: false,
  });
  const notice = tl.items.find((i) => i.kind === "notice");
  assert.ok(notice && notice.kind === "notice" && notice.text !== STILL_STOPPED, "STILL_STOPPED mapped through viewer i18n");
  const assistants = tl.items.filter((i): i is Extract<(typeof tl.items)[number], { kind: "assistant" }> => i.kind === "assistant");
  assert.equal(turnHasUnrecoveredWebFailure(assistants, tl.results), true);

  // If a later web_search succeeds in the same turn, recovered -> false
  const tlRecovered = items({
    entries: [
      {
        id: 2,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "toolCall", id: "c1", name: "web_search", arguments: { query: "test" } },
              { type: "toolCall", id: "c2", name: "web_search", arguments: { query: "test 2" } },
            ],
          },
        ],
      },
      { id: 3, kind: "pi.toolResult", model: [{ role: "toolResult", toolCallId: "c1", toolName: "web_search", content: [], isError: true }] },
      { id: 4, kind: "pi.toolResult", model: [{ role: "toolResult", toolCallId: "c2", toolName: "web_search", content: [], isError: false }] },
    ],
    running: {},
    busy: false,
  });
  const recAssistants = tlRecovered.items.filter((i): i is Extract<(typeof tlRecovered.items)[number], { kind: "assistant" }> => i.kind === "assistant");
  assert.equal(turnHasUnrecoveredWebFailure(recAssistants, tlRecovered.results), false);
});

test("RAQS-U07: Plan review separates auto-revisions from user decisions, strips raw IDs, and avoids labeling unstarted plans as Blocked", () => {
  const draftedPlan: TaskRecord = {
    id: "p1",
    state: "active",
    revision: 1,
    goal: "测试中证500动量反转策略",
    task_status: "blocked",
    steps: [
      { id: "research_run", title: "研究样本回测", dependsOn: [], status: "pending", revision: 1 },
      { id: "risk_review", title: "风控与成本复核", dependsOn: ["research_run"], status: "pending", revision: 1 },
    ],
  };
  assert.equal(isPlanAwaitingConfirmation(draftedPlan, [], "blocked"), true, "Unstarted plan with 0 units/issues is awaiting confirmation, NOT blocked");
  assert.equal(isPlanAwaitingConfirmation(draftedPlan, [], "needs_you"), true);

  const zhAuto = formatPlanConcern(
    { text: "[risk_review] Wrong doer: agent-risk-cost-reviewer is read-only and cannot run backtest computations; assign computation to research team.", steps: ["risk_review"] },
    draftedPlan.steps,
    "zh",
  );
  assert.equal(zhAuto.bucket, "auto_revised");
  assert.ok(!zhAuto.summary.includes("[risk_review]"), "No raw [risk_review] token in main Chinese copy");
  assert.ok(!zhAuto.summary.includes("agent-risk-cost-reviewer"), "No raw agent-* ID in main Chinese copy");
  assert.match(zhAuto.summary, /研究团队.*风控与成本审核员/);
  assert.match(zhAuto.rawTechnical, /agent-risk-cost-reviewer/, "Raw technical record preserved for collapsed Technical details");

  const zhUser = formatPlanConcern(
    { text: "Please confirm the universe scope and transaction fee budget with the user before starting.", steps: [] },
    draftedPlan.steps,
    "zh",
  );
  assert.equal(zhUser.bucket, "user_decision");
  assert.ok(!zhUser.summary.includes("[risk_review]"));
});

test("RAQS-U08 & RAQS-U09: 2x cost label clarifies fixed-fill first-order estimate & Factor titles convert raw Qlib formulas", () => {
  assert.match(reportI18n.page.atDoubleCosts("-18.52%"), /1st-order 2× cost est\., fixed fills/);
  assert.match(reportI18n.page.guide.double, /re-simulated 2× cost backtest/);
  assert.equal(humanFactorTitle("$close / Ref($close, 20) - 1", undefined, "zh"), "20 日收盘动量");
  assert.equal(humanFactorTitle("-($close / Ref($close, 5) - 1)", undefined, "zh"), "5 日收盘反转");
  assert.equal(humanFactorTitle("-Std($close / Ref($close, 1) - 1, 20)", undefined, "en"), "20-day low volatility");
  assert.equal(humanFactorTitle("Custom Alpha Name", undefined, "zh"), "Custom Alpha Name");
});

test("RAQS-U06-R1: Per-target web verification is order-independent and unrelated read/search successes never clear a failed web_read target", () => {
  const mkTimeline = (calls: { id: string; name: "web_read" | "web_search"; args: Record<string, unknown>; isError: boolean }[]) => {
    const tl = items({
      entries: [
        {
          id: 1,
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.args })),
            },
          ],
        },
        ...calls.map((c, idx) => ({
          id: 2 + idx,
          kind: "pi.toolResult",
          model: [{ role: "toolResult" as const, toolCallId: c.id, toolName: c.name, content: [], isError: c.isError }],
        })),
      ],
      running: {},
      busy: false,
    });
    const assistants = tl.items.filter((i): i is Extract<(typeof tl.items)[number], { kind: "assistant" }> => i.kind === "assistant");
    return { assistants, results: tl.results };
  };

  // 1. Single web_read(A) failure -> true
  const s1 = mkTimeline([{ id: "c1", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: true }]);
  assert.equal(turnHasUnrecoveredWebFailure(s1.assistants, s1.results), true);

  // 2. Same URL web_read(A) retry succeeds (even with fragment/trailing case diff) -> false
  const s2 = mkTimeline([
    { id: "c1", name: "web_read", args: { url: "https://EXAMPLE.com/filing-A#sec1" }, isError: true },
    { id: "c2", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: false },
  ]);
  assert.equal(turnHasUnrecoveredWebFailure(s2.assistants, s2.results), false);

  // 3. web_read(A) fails, then unrelated web_read(B) succeeds -> STILL true (A remains unrecovered!)
  const s3 = mkTimeline([
    { id: "c1", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: true },
    { id: "c2", name: "web_read", args: { url: "https://example.com/filing-B" }, isError: false },
  ]);
  assert.equal(turnHasUnrecoveredWebFailure(s3.assistants, s3.results), true);
  assert.deepEqual(
    turnUnrecoveredWebFailures(s3.assistants, s3.results).map((u) => u.label),
    ["https://example.com/filing-A"],
  );

  // 4. Reverse order: web_read(B) succeeds, then web_read(A) fails -> ALSO true (order-independent!)
  const s4 = mkTimeline([
    { id: "c1", name: "web_read", args: { url: "https://example.com/filing-B" }, isError: false },
    { id: "c2", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: true },
  ]);
  assert.equal(turnHasUnrecoveredWebFailure(s4.assistants, s4.results), true);

  // 5. Cross-tool: web_read(A) fails, then web_search(B) succeeds -> STILL true (search never clears unread doc A!)
  const s5 = mkTimeline([
    { id: "c1", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: true },
    { id: "c2", name: "web_search", args: { query: "filing B summary" }, isError: false },
  ]);
  assert.equal(turnHasUnrecoveredWebFailure(s5.assistants, s5.results), true);

  // 6. Both web_read(A) and web_read(B) succeed -> false
  const s6 = mkTimeline([
    { id: "c1", name: "web_read", args: { url: "https://example.com/filing-A" }, isError: false },
    { id: "c2", name: "web_read", args: { url: "https://example.com/filing-B" }, isError: false },
  ]);
  assert.equal(turnHasUnrecoveredWebFailure(s6.assistants, s6.results), false);
});

test("RAQS-U12: match_user ignores synthetic English turn-guard reminders, catches English drift for Chinese users, and flags STILL_STOPPED turns as unsaveable", async () => {
  const messages = [
    { role: "user" as const, content: "请核对当前工作区可连接、待配置和已入库的数据源清单，不要跑回测。", timestamp: 1 },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "我先核对工作区数据源。" }], api: "codex-cli", provider: "codex", model: "gpt-5", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp: 2 },
    { role: "user" as const, content: `${TURN_GUARD} this request still has unfinished work: promised to inspect workspace without calling tools.] Continue in the same language.`, timestamp: 3 },
    { role: "user" as const, content: sourced("Platform reminder about work scope", "platform"), timestamp: 4 },
  ];
  const detectedUserPrompt = lastUserMessageText(messages);
  assert.equal(detectedUserPrompt, "请核对当前工作区可连接、待配置和已入库的数据源清单，不要跑回测。");
  assert.equal(userWroteOtherLanguage(detectedUserPrompt), true);

  // Render on the turn-guard retry MUST still inject match_user language instruction, NEVER English-only override!
  const rendered = render(messages, { argumentsNote: true, replyLanguage: "match_user", sharedShapes: false });
  assert.match(rendered.prompt, /Reply in the language the user wrote in/);
  assert.doesNotMatch(rendered.prompt, /Any text you put in message is in English/);

  // Timeline turn followed by STILL_STOPPED notice is detected as stoppedUnfinished -> suppresses Save-to-Artifacts
  const tl = items({
    entries: [
      { id: 1, kind: "raqs.user", data: { text: "请列出数据源三态" } },
      { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "我先检查一下。" }] }] },
      { id: 3, kind: "raqs.notice", data: { text: STILL_STOPPED } },
    ],
    running: {},
    busy: false,
  });
  const turns = group(tl.items);
  assert.equal(turnStoppedUnfinished(turns, 0), true, "Assistant turn followed by STILL_STOPPED notice must be flagged unfinished");
  assert.equal(turnStoppedUnfinished(turns, 1), false);
});

test("RAQS-U13: Internal refused ask_user/planning retries never count as failed steps & plan confirmation exposes 4 protocol conditions", () => {
  // 4 refused ask_user calls followed by a 5th successful ask_user -> 0 execution failures!
  const failures = countUnrecoveredToolFailures([
    { id: "c1", name: "ask_user", isError: true, settled: true },
    { id: "c2", name: "ask_user", isError: true, settled: true },
    { id: "c3", name: "ask_user", isError: true, settled: true },
    { id: "c4", name: "ask_user", isError: true, settled: true },
    { id: "c5", name: "ask_user", isError: false, settled: true },
    { id: "c6", name: "plan_set", isError: true, settled: true },
    { id: "c7", name: "plan_set", isError: false, settled: true },
  ]);
  assert.equal(failures, 0, "Refused internal ask_user / plan_set retries must NOT show up as '4 failed steps'");

  // Genuine unrecovered execution tool failure DOES still count
  const realFailures = countUnrecoveredToolFailures([
    { id: "c1", name: "ask_user", isError: true, settled: true },
    { id: "c2", name: "backtest_run", isError: true, settled: true },
  ]);
  assert.equal(realFailures, 1);

  // Protocol checklist exposes universe/costs/rebalance/benchmark and marks omitted ones undecided
  const barePlan: TaskRecord = {
    id: "p2",
    state: "active",
    revision: 1,
    goal: "评估短期反转策略",
    steps: [{ id: "s1", title: "准备数据与因子", dependsOn: [], status: "pending", revision: 1 }],
  };
  const checklistMissing = extractPlanProtocolChecklist(barePlan, "是否按此计划继续？");
  assert.equal(checklistMissing.length, 4);
  assert.equal(checklistMissing.every((f) => f.undecided), true, "All 4 unspecified protocol items explicitly flagged undecided");

  const checklistSpecified = extractPlanProtocolChecklist(
    barePlan,
    "股票池：中证500；交易费用：双边 7.5 bps + 卖出印花税；调仓频率：每 5 个交易日；对比基准：等权股票池",
  );
  assert.equal(checklistSpecified.every((f) => !f.undecided), true, "Specified universe/costs/rebalance/benchmark parsed cleanly");
  assert.match(checklistSpecified.find((f) => f.key === "universe")!.value, /中证500/);
  assert.match(checklistSpecified.find((f) => f.key === "costs")!.value, /7\.5 bps/);
  assert.match(checklistSpecified.find((f) => f.key === "rebalance")!.value, /5 个交易日/);
  assert.match(checklistSpecified.find((f) => f.key === "benchmark")!.value, /等权股票池/);
});

test("RQA-REPORT-01: classifyReportLoadError cleanly separates dataset_missing, forbidden, and generic errors", () => {
  const missingErr = Object.assign(new Error("Dataset manifest missing: data-abc123"), { code: "dataset_missing", status: 422 });
  const cMissing = classifyReportLoadError(missingErr);
  assert.equal(cMissing.kind, "dataset_missing");
  assert.equal(cMissing.code, "dataset_missing");
  assert.match(cMissing.rawMessage, /data-abc123/);

  const forbiddenErr = Object.assign(new Error("Access denied to sealed evidence"), { code: "sealed_evidence", status: 403 });
  assert.equal(classifyReportLoadError(forbiddenErr).kind, "forbidden");

  const missingTaskErr = Object.assign(new Error("Unknown task: task-missing-dataset"), { code: "unknown_task", status: 404 });
  assert.equal(classifyReportLoadError(missingTaskErr).kind, "study_not_found");

  const netErr = new Error("Network timeout");
  assert.equal(classifyReportLoadError(netErr).kind, "other");
});

test("RAQS-U15: costFacts accurately consumes both component breakdown + A-share tax and flat-charge + 0 bps sell_tax without drift", () => {
  // Case 1: Commission 3 bps + Cash slippage 5 bps + A-share stamp duty (flat_execution_charge_bps = 8)
  const compFacts = costFacts(
    { fee_bps: 3, slippage_bps: 5, flat_execution_charge_bps: 8, cost_basis: "component_breakdown", price_slippage_bps: 0, min_fee: 5, sell_tax_model: "a_share", sell_tax_bps: 0, impact_cost: 0 },
  ).filter(([label]) => Boolean(label));
  const compMap = new Map(compFacts);
  assert.equal(compMap.get("Commission per side"), "3 bps");
  assert.equal(compMap.get("Cash slippage per side"), "5 bps");
  assert.match(compMap.get("Sell tax") ?? "", /A-share stamp duty/i);

  // Case 2: Flat execution charge 8 bps + 0 bps flat sell tax (overrides stale protocol taxModel="a_share")
  const flatFacts = costFacts(
    { fee_bps: null, slippage_bps: null, flat_execution_charge_bps: 8, cost_basis: "flat_execution_charge", price_slippage_bps: 0, min_fee: 0, sell_tax_model: "flat", sell_tax_bps: 0, impact_cost: 0 },
    "a_share",
  ).filter(([label]) => Boolean(label));
  const flatMap = new Map(flatFacts);
  assert.equal(flatMap.get("Flat execution charge per side"), "8 bps");
  assert.equal(flatMap.has("Commission per side"), false, "Must not fabricate commission split for flat-only execution");
  assert.equal(flatMap.has("Cash slippage per side"), false, "Must not fabricate cash slippage split for flat-only execution");
  assert.equal(flatMap.get("Sell tax"), "No sell tax", "costs.sell_tax_model='flat' with 0 bps must override stale protocol taxModel");
});

test("RAQS-U14: Waiting new strategy proposals deep-link to Strategies proposal card with report back-link; adopted strategies link to strategy page", () => {
  const waitingNew = savedStrategyTarget("study-abc123", {
    proposal_id: "prop-999",
    strategy: "strategy-0290db05dd68",
    state: "waiting",
    is_update: false,
  });
  assert.deepEqual(waitingNew.target, { page: "strategies", params: { from: "study-abc123" } });
  assert.equal(waitingNew.fragment, "proposal:prop-999");
  const href = `${urlOf(waitingNew.target)}#${encodeURIComponent(waitingNew.fragment!)}`;
  assert.equal(href, "/strategies?from=study-abc123#proposal%3Aprop-999");
  assert.deepEqual(parseUrl("/strategies", "?from=study-abc123"), { page: "strategies", params: { from: "study-abc123" } });

  const waitingUpdate = savedStrategyTarget("study-abc123", {
    proposal_id: "prop-888",
    strategy: "strategy-existing",
    state: "waiting",
    is_update: true,
  });
  assert.deepEqual(waitingUpdate.target, { page: "strategy", params: { id: "strategy-existing" } });
  assert.equal(waitingUpdate.fragment, "proposal:prop-888");

  const adopted = savedStrategyTarget("study-abc123", {
    proposal_id: "prop-777",
    strategy: "strategy-adopted",
    state: "adopted",
    is_update: false,
  });
  assert.deepEqual(adopted.target, { page: "strategy", params: { id: "strategy-adopted" } });
  assert.equal(adopted.fragment, undefined);
});

test("RAQS-U01 (N40): GettingStarted Step 1 doneHint never contradicts completed checkmark state", () => {
  const modelStep = STEPS.find((s) => s.id === "model");
  assert.ok(modelStep);
  assert.notEqual(modelStep.doneHint, modelStep.hint);
  assert.doesNotMatch(modelStep.doneHint, /needs a model account/i);
  assert.ok(guideI18n.steps.model.doneHint.length > 0);
  assert.doesNotMatch(guideI18n.steps.model.doneHint, /需要一个模型账号/);
});

test("RAQS-U18: Chinese report & export formatters produce zero English leaks for universe, objective, construction, and limitations", () => {
  assert.equal(
    ["Index members at the time", "Tradable that day", "Excluding ST"].map((item) => localizeUniverseFilter(item, "zh")).join(" · "),
    "当时指数成分股 · 当日可交易 · 剔除 ST",
  );
  assert.equal(
    localizeConstruction("the top 20 at equal weight; rebalanced every 5 trading days", "zh"),
    "等权持有排名前 20 只股票；每 5 个交易日调仓",
  );
  assert.equal(
    localizeConstruction("winsorized at the 2% tails, then neutralized to log market cap across stocks each day; the top 30 weighted for equal risk contribution; rebalanced every month on its last trading day", "zh"),
    "每日在股票池横截面上依次做双尾 2% 缩尾、对对数市值中性化；排名前 30 只股票按等风险贡献加权；每月最后一个交易日调仓",
  );
  const zhObj = localizeObjective(
    { metric: "net_return", direction: "maximize" },
    {
      metric: { net_return: "扣除成本后的净收益率" },
      higherBetter: "越高越好",
      lowerBetter: "越低越好",
      portfolioObjective: "组合目标",
      objective: (m, d) => `${m}，${d}`,
    },
  );
  assert.equal(zhObj, "扣除成本后的净收益率，越高越好");
  assert.doesNotMatch(localizeDataLimitation("Synthetic price/attribute contracts, not empirical industry rotation or market evidence", "zh"), /Synthetic|empirical/);
});

test("RAQS-U16: Chinese memory-forget turn rejects appended/inline English meta-acknowledgment, strips residual leaks, and ignores synthetic user messages", () => {
  const zhForgetPrompt = "请忘记刚才保存的模拟研究报告偏好，以后不要引用它。只做遗忘，不做研究。";
  assert.equal(
    replyHasLanguageDrift("已忘记该报告偏好，之后不会再引用。\n\nUnderstood. I will respond in English.", zhForgetPrompt, "match_user"),
    "to_english",
    "Mixed reply ending with 'Understood. I will respond in English.' MUST trigger match_user retry",
  );
  assert.equal(
    replyHasLanguageDrift("已忘记该报告偏好。 Understood. I will respond in English.", zhForgetPrompt, "match_user"),
    "to_english",
    "Same-line inline English meta-acknowledgment MUST also trigger match_user retry",
  );
  assert.equal(
    stripEnglishMetaLeak("已忘记该报告偏好，之后不会再引用。\n\nUnderstood. I will respond in English.", zhForgetPrompt, "match_user"),
    "已忘记该报告偏好，之后不会再引用。",
    "Deterministic post-retry safety net strips English meta-acknowledgment while keeping Chinese reply intact",
  );
  assert.equal(userWroteOtherLanguage("忘掉它"), true, "Short 3-char Chinese forget prompt stays in match_user Chinese");
  assert.equal(
    replyHasLanguageDrift("已忘记该报告偏好（CSI 500 模拟观察），之后不会再引用。", zhForgetPrompt, "match_user"),
    null,
    "Pure Chinese reply keeping standard index name CSI 500 must NOT trigger false positive",
  );
  const lastReal = lastUserMessageText([
    { role: "user", content: zhForgetPrompt, timestamp: 1 },
    { role: "user", content: "The conversation history before this point was compacted into the following summary:\n\n<summary>summary</summary>", timestamp: 2 },
    { role: "user", content: "[Memory withdrawn notice]", timestamp: 3 },
  ]);
  assert.equal(lastReal, zhForgetPrompt);
  const rendered = render([{ role: "user", content: zhForgetPrompt, timestamp: 1 }], { argumentsNote: true, replyLanguage: "match_user", sharedShapes: false });
  assert.match(rendered.prompt, /zero English meta-acknowledgments/i);
  assert.doesNotMatch(rendered.prompt, /Understood\. I will respond in English/i, "No pink-elephant English phrase injected into Chinese prompt");
});

test("RAQS-U17: Document reader subtitle omits '0 sections' when a single-page document has no section outline", () => {
  const zhZero = formatResourceSubtitle(
    { sections: 0, figures: 0, pages: 1 },
    { sections: (n) => `${n} 个章节`, figureEntries: (n) => `${n} 个图表`, pages: (n) => `${n} 页`, extractedText: "提取的文本" },
  );
  assert.equal(zhZero, "1 页 · 提取的文本");
  assert.doesNotMatch(zhZero, /0 个章节/);

  const zhMulti = formatResourceSubtitle(
    { sections: 3, figures: 2, pages: 12 },
    { sections: (n) => `${n} 个章节`, figureEntries: (n) => `${n} 个图表`, pages: (n) => `${n} 页`, extractedText: "提取的文本" },
  );
  assert.equal(zhMulti, "3 个章节 · 2 个图表 · 12 页 · 提取的文本");
});

test("RAQS-U18-DSR: Small non-zero DSR/PBO probabilities preserve precision (0.37% instead of collapsing to 0%)", () => {
  assert.equal(probability(0.0036676), "0.37%");
  assert.equal(probability(0.00004), "<0.01%");
  assert.equal(probability(0.042), "4.20%");
  assert.equal(probability(0.42), "42%");
  assert.equal(probability(0.9963), "99.63%");
  assert.equal(probability(0), "0%");
  assert.equal(probability(1), "100%");
  assert.equal(probability(null), "—");

  const md = disciplineExportMarkdown(
    {
      experiments: 12,
      selection: {
        pbo: 0.54,
        pbo_status: "measured",
        purge_bars: 5,
        embargo_bars: 5,
        dsr: { probability: 0.0036676, trials_raw: 12, trials_effective: 9.4 },
        effective_trials: { n_raw: 12, n_eff: 9.4 },
        verdict: { status: "adverse" },
        cohort_size: 4,
      },
    },
    4,
  );
  assert.match(md, /0\.37%/, "Exported selection discipline table must show 0.37% for DSR=0.0036676, not 0%");
  assert.doesNotMatch(md, /\|\s*Deflated Sharpe probability\s*\|\s*0%\s*\|/);
});
