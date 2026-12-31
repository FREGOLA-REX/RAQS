// Targeted closure tests for RAQS rev=11 Studio & Web UI fixes:
// - SD-P1-OBS-03: kit.tsx/headline.ts preserves date ranges (`..`) and decimals (`1.5x`) & avoids dangling `（`.
// - SD-P1-OBS-04 & SD-P1-OBS-06: unpromoted featured spotlight badges & search-capped data end in Report/ReportSetup/Export.
// - SD-P1-OBS-05: guard.ts long-JSON compaction before record_turn_end + pre-launch token headroom skip.
// - RAQS-EXP-W1-FORGE-ABORT-SPINNER: ForgeCard gates repairing spinner on `effectiveWorking` with calm paused chip.
// - RAQS-EXP-W1-BRANCH-I18N: conversations.ts localizes Chinese branch title suffix (`· 分支`) & notice (0 EN leaks).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { compactRequestForReading, stoppedEarly } from "../src/agent/guard.ts";
import { branchLocalizedCopy } from "../src/conversations.ts";
import { installModelBudgets, modelBudgetHeadroom } from "../src/models/budgets.ts";
import { headline } from "../web/src/ui/headline.ts";
import { isUnpromotedSpotlight } from "../web/src/ui/reportSpotlight.ts";
import { computeStudioTrust, resolveDynamicOrderWithReason } from "../scripts/run-tests-warm.mjs";
import { cloneCleanTemplateSync, scriptedModels, startEngine } from "./support.ts";

const STUDIO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readWeb = (rel: string) => fs.readFileSync(path.join(STUDIO_DIR, "web", "src", rel), "utf8");

test("OBS-03: headline preserves date ranges (`..`), decimals (`1.5x`), and strips dangling unclosed brackets", () => {
  assert.equal(
    headline("Sealed OOS 2019-01-02..2023-11-24 at 1.5x cost", 120),
    "Sealed OOS 2019-01-02..2023-11-24 at 1.5x cost",
  );
  assert.equal(
    headline("Eval 1.5x cost on 2019-01-02..2023-11-24. Second sentence.", 120),
    "Eval 1.5x cost on 2019-01-02..2023-11-24.",
  );
  assert.equal(
    headline("中文总结第一句。第二句不应出现。", 48),
    "中文总结第一句。",
  );
  const clipped = headline("研究总结（包含 1.5x 成本压力测试与样本外留出期约束说明）", 12);
  assert.equal(clipped, "研究总结…");
  assert.ok(!clipped.includes("（"), "Must not leave unclosed trailing opening parenthesis");

  const trailingOpener = headline("策略收益评估（后续很长说明文本）", 7);
  assert.equal(trailingOpener, "策略收益评估…");
});

test("OBS-05: compactRequestForReading compresses bulky JSON while preserving instructions", () => {
  const bigJson = JSON.stringify({
    dataset: "zz500_pit",
    protocol: { search_start: "2019-01-02", search_end: "2023-11-24" },
    candidates: Array.from({ length: 200 }, (_, i) => ({ id: i, expr: `Rank($close / Ref($close, ${i + 1}))`, desc: "long".repeat(20) })),
  });
  const prompt = `请按严格 PIT 口径评审以下候选列表：\n\`\`\`json\n${bigJson}\n\`\`\`\n务必输出中文结论。`;
  assert.ok(prompt.length > 20_000);

  const compacted = compactRequestForReading(prompt, 2_400);
  assert.ok(compacted.text.length <= 2_400, `Expected <= 2400 chars, got ${compacted.text.length}`);
  assert.equal(compacted.truncated_from_chars, prompt.length);
  assert.ok(compacted.text.includes("请按严格 PIT 口径评审以下候选列表"), "Must preserve leading natural-language instruction");
  assert.ok(compacted.text.includes("务必输出中文结论"), "Must preserve trailing natural-language instruction");
  assert.ok(compacted.text.includes("JSON object omitted for turn-end reading"), "Must summarize omitted JSON");

  const rawJsonOnly = compactRequestForReading(bigJson, 2_400);
  assert.ok(rawJsonOnly.text.length < 300);
  assert.equal(rawJsonOnly.truncated_from_chars, bigJson.length);
});

test("OBS-05: stoppedEarly skips best-effort reading before dispatch when token budget headroom is insufficient", async () => {
  let called = 0;
  const models = scriptedModels(() => {
    called++;
    return {
      role: "assistant",
      api: "faux",
      provider: "faux",
      model: "faux-1",
      content: [{ type: "text", text: "should not be invoked" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
  });
  const fakeEngine = {
    async modelBudgetStatus() {
      return {
        calls: 4,
        reported_tokens: 9_800,
        unknown_token_calls: 0,
        charged_usd_micros: 0,
        unknown_charge_calls: 0,
        reserved_usd_micros: 0,
        bound_violations: 0,
      };
    },
    async admitModelCall() {
      throw new Error("should not reach admitModelCall");
    },
    async settleModelCall() {
      return {};
    },
  };
  installModelBudgets(models, {
    engine: fakeEngine as never,
    limits: () => ({ request: { tokens: 10_000 } }),
  });

  const site = { request_root: "req-tight", conversation: "conv-1", node: "copilot", purpose: "turn_end_reading" };
  const headroom = await modelBudgetHeadroom(models, site);
  assert.deepEqual(headroom, { remainingTokens: 200, remainingUsdMicros: null });

  const read = stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }));
  const verdict = await read({
    answer: "Here is a full structured conclusion after checking all runs.",
    asked: { asked: "Run a quick verification and summarize." },
    open: [],
    goals: "",
    unsubmitted: [],
    budgetSite: site,
  });
  assert.equal(called, 0, "Best-effort turn-end reading must be skipped before model dispatch when headroom < estimate");
  assert.equal(verdict.ended, "no_verdict");
  assert.match(verdict.why, /headroom/i);
  assert.match(verdict.why, /budget_exhausted/);

  // Also verify zero USD budget headroom returns budget_exhausted with 0 dispatches (RAQS-V11-R3).
  const usdModels = scriptedModels(() => {
    called++;
    return {
      role: "assistant",
      api: "faux",
      provider: "faux",
      model: "faux-1",
      content: [{ type: "text", text: "should not be invoked" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    };
  });
  installModelBudgets(usdModels, {
    engine: {
      ...fakeEngine,
      async modelBudgetStatus() {
        return {
          calls: 4,
          reported_tokens: 100,
          unknown_token_calls: 0,
          charged_usd_micros: 500_000,
          unknown_charge_calls: 0,
          reserved_usd_micros: 0,
          bound_violations: 0,
        };
      },
    } as never,
    limits: () => ({ request: { usd_micros: 500_000 } }),
  });
  const usdRead = stoppedEarly(() => usdModels, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }));
  const usdVerdict = await usdRead({
    answer: "Completed structured review.",
    asked: { asked: "Summarize." },
    open: [],
    goals: "",
    unsubmitted: [],
    budgetSite: site,
  });
  assert.equal(called, 0, "Zero USD budget headroom must also skip before dispatch");
  assert.equal(usdVerdict.ended, "no_verdict");
  assert.match(usdVerdict.why, /budget_exhausted/);
});

test("RAQS-EXP-W1-BRANCH-I18N: branchLocalizedCopy produces clean Chinese title/notice for Chinese conversations and English for English", () => {
  const zh = branchLocalizedCopy("conv-42", "中证500多因子研究", null, "请帮我评估动量反转因子");
  assert.equal(zh.locale, "zh");
  assert.equal(zh.title, "中证500多因子研究 · 分支");
  assert.ok(!/Branch|Branched from|Earlier work|New work/i.test(zh.title + zh.notice), "Chinese branch must have zero English leakage");
  assert.ok(zh.notice.includes("当前笔记已复制至此分支"));

  const zhProject = branchLocalizedCopy("conv-43", "Project A", "proj-1", "这是一条中文用户消息");
  assert.equal(zhProject.locale, "zh");
  assert.equal(zhProject.title, "Project A · 分支");
  assert.ok(zhProject.notice.includes("项目笔记保持共享"));

  const en = branchLocalizedCopy("conv-44", "Momentum study", null, "Please evaluate 5-day reversal.");
  assert.equal(en.locale, "en");
  assert.equal(en.title, "Momentum study · Branch");
  assert.ok(en.notice.includes("Branched from conversation conv-44"));
});

test("RAQS-EXP-W1-FORGE-ABORT-SPINNER: ForgeCard gates repairing spinner on effectiveWorking and shows calm paused state when aborted", () => {
  const forgeCardSrc = readWeb("agents/ForgeCard.tsx");
  assert.match(
    forgeCardSrc,
    /const repairing = state\.auto !== false && state\.phase === "draft" && state\.rounds\.smoke > 0 && !state\.editor && effectiveWorking;/,
    "repairing spinner must require effectiveWorking",
  );
  assert.match(
    forgeCardSrc,
    /const repairInterrupted = state\.auto !== false && state\.phase === "draft" && state\.rounds\.smoke > 0 && !state\.editor && !effectiveWorking;/,
    "repairInterrupted must handle non-working paused repair state",
  );
  assert.match(forgeCardSrc, /data-repair-interrupted="true"/);
  assert.match(forgeCardSrc, /text\.autoRepairInterrupted\(state\.rounds\.smoke\)/);

  const agentsI18n = readWeb("i18n/agents.ts");
  assert.match(agentsI18n, /autoRepairInterrupted:/);
  assert.match(agentsI18n, /自动修复已中断/);
});

test("OBS-04 & OBS-06: Report, ReportSetup, Export, and i18n implement unpromoted spotlight badge and search-only data capping", () => {
  const reportSrc = readWeb("pages/Report.tsx");
  const setupSrc = readWeb("pages/ReportSetup.tsx");
  const exportSrc = readWeb("ui/Export.tsx");
  const reportI18n = readWeb("i18n/report.ts");

  assert.match(reportSrc, /isUnpromotedSpotlight/);
  assert.match(reportSrc, /data-unpromoted-spotlight="true"/);
  assert.match(reportSrc, /data-report-data-through=/);
  assert.match(reportSrc, /copy\.searchDataThrough\(/);

  assert.match(setupSrc, /data-search-capped="true"/);
  assert.match(setupSrc, /copy\.searchDataThrough\(effectiveEnd\)/);
  assert.match(setupSrc, /copy\.catalogCoverage/);

  assert.match(exportSrc, /isUnpromotedSpotlight/);
  assert.match(exportSrc, /bestSearchUnpromoted/);
  assert.match(exportSrc, /searchDataThrough/);

  assert.match(reportI18n, /最优搜索变体（未晋级）/);
  assert.match(reportI18n, /搜索数据截至 \$\{date\}（样本外留出期已封存）/);
  assert.match(reportI18n, /Best search variant \(not nominated\)/);
  assert.match(reportI18n, /Search data through \$\{date\} \(holdout sealed\)/);
});

test("PRE-SEAL-RAQS-V11-01/02: isUnpromotedSpotlight never mis-badges ?run=B0 (featured_reason='requested') as best search variant", () => {
  const r0 = { run_id: "B0", purpose: "backtest", nominated: false, featured: true, metrics: { sharpe: -1.2 }, account: { equity: [] } };
  const r1 = { run_id: "V1", purpose: "backtest", nominated: false, featured: false, metrics: { sharpe: -0.2 } };

  // Explicit `?run=B0` (`featured_reason === "requested"`) MUST return false even on an abstain_no_edge study!
  assert.equal(
    isUnpromotedSpotlight({ featured_run: "B0", featured_reason: "requested", runs: [r0, r1] }, r0),
    false,
    "Explicit ?run=B0 request must NEVER be mis-badged as best search variant",
  );

  // Genuine unpromoted top search variant (`featured_reason === "best_search_unpromoted"`): true ONLY for featured run.
  const bestRun = { ...r1, featured: true, account: { equity: [] } };
  const otherRun = { ...r0, featured: false, account: undefined };
  const reportBest = { featured_run: "V1", featured_reason: "best_search_unpromoted", runs: [otherRun, bestRun] };
  assert.equal(isUnpromotedSpotlight(reportBest, bestRun), true);
  assert.equal(isUnpromotedSpotlight(reportBest, otherRun), false);

  // Formally nominated run is never unpromoted spotlight.
  const nomRun = { ...bestRun, nominated: true };
  assert.equal(isUnpromotedSpotlight({ featured_run: "V1", featured_reason: "nominated", runs: [otherRun, nomRun] }, nomRun), false);

  // Legacy report lacking featured_reason retains safe fallback.
  assert.equal(isUnpromotedSpotlight({ runs: [otherRun, bestRun] }, bestRun), true);
});

test("RAQS-V11-Q-P2-01: run-tests-warm resolveDynamicOrderWithReason enforces host_profile, recorded_at TTL, and monotonic version_seq", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts"];
  const trust = computeStudioTrust(files);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "raqs-studio-tm-"));
  const curPath = path.join(tmpDir, "timings-manifest.current.json");
  const hwmPath = path.join(tmpDir, ".timings.hwm.json");
  const baseManifest = {
    schema_version: "2.0",
    version_seq: 2,
    recorded_at: new Date().toISOString(),
    suite_id: "raqs.studio-full",
    candidate_fp: trust.candidate_fp,
    git_head: trust.git_head,
    diff_sha256: trust.diff_sha256,
    lockfile_sha256: trust.lockfile_sha256,
    config_sha256: trust.config_sha256,
    collection_ids_sha256: trust.collection_ids_sha256,
    host_profile: trust.host_profile,
    items: [
      { id: "a.test.ts", duration_s: 1.0 },
      { id: "b.test.ts", duration_s: 25.0 },
      { id: "c.test.ts", duration_s: 8.0 },
    ],
  };
  try {
    // 1) Valid manifest passes all 6 checks and sorts descending by duration_s.
    fs.writeFileSync(curPath, JSON.stringify(baseManifest));
    fs.writeFileSync(hwmPath, JSON.stringify({ version_seq: 2 }));
    const ok = resolveDynamicOrderWithReason(files, { manifestDir: tmpDir, expectedTrust: trust });
    assert.equal(ok.fallbackReason, null);
    assert.deepEqual(ok.files, ["b.test.ts", "c.test.ts", "a.test.ts"]);

    // 2) Host profile drift (different arch) -> fail-closed LOCKFILE_OR_CONFIG_DRIFT.
    fs.writeFileSync(curPath, JSON.stringify({ ...baseManifest, host_profile: { ...trust.host_profile, arch: "x64-other" } }));
    const badHost = resolveDynamicOrderWithReason(files, { manifestDir: tmpDir, expectedTrust: trust });
    assert.equal(badHost.fallbackReason, "LOCKFILE_OR_CONFIG_DRIFT");

    // 3) Expired recorded_at (> 7d) or future clock skew (> 300s) -> fail-closed LOCKFILE_OR_CONFIG_DRIFT.
    const oldIso = new Date(Date.now() - 9 * 86400 * 1000).toISOString();
    fs.writeFileSync(curPath, JSON.stringify({ ...baseManifest, recorded_at: oldIso }));
    const expired = resolveDynamicOrderWithReason(files, { manifestDir: tmpDir, expectedTrust: trust });
    assert.equal(expired.fallbackReason, "LOCKFILE_OR_CONFIG_DRIFT");

    const futureIso = new Date(Date.now() + 600 * 1000).toISOString();
    fs.writeFileSync(curPath, JSON.stringify({ ...baseManifest, recorded_at: futureIso }));
    const futureSkew = resolveDynamicOrderWithReason(files, { manifestDir: tmpDir, expectedTrust: trust });
    assert.equal(futureSkew.fallbackReason, "LOCKFILE_OR_CONFIG_DRIFT");

    // 4) Stale version_seq rollback (1 < hwm 2) -> fail-closed NON_MONOTONIC_VERSION.
    fs.writeFileSync(curPath, JSON.stringify({ ...baseManifest, version_seq: 1 }));
    const rollback = resolveDynamicOrderWithReason(files, { manifestDir: tmpDir, expectedTrust: trust });
    assert.equal(rollback.fallbackReason, "NON_MONOTONIC_VERSION");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.2 §2.3: cloneCleanTemplateSync enforces fail-closed whitelist and inode zero-overlap", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "raqs-tpl-test-"));
  const src = path.join(tmpRoot, "src");
  const dst = path.join(tmpRoot, "dst");
  try {
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "research.sqlite"), "sqlite-bytes");
    fs.chmodSync(path.join(src, "research.sqlite"), 0o444);

    const res = cloneCleanTemplateSync(src, dst);
    assert.equal(res.filesCopied, 1);
    assert.equal(res.inodeOverlap, 0);
    assert.equal(fs.readFileSync(path.join(dst, "research.sqlite"), "utf8"), "sqlite-bytes");

    for (const forbidden of ["research.sqlite-wal", "research.sqlite-shm", "engine.sock", "run.lock", "part.tmp"]) {
      const bad = path.join(src, forbidden);
      fs.writeFileSync(bad, "bad");
      try {
        assert.throws(() => cloneCleanTemplateSync(src, path.join(tmpRoot, `dst-${forbidden}`)), /Fail-closed template clone refused/);
      } finally {
        fs.unlinkSync(bad);
      }
    }
  } finally {
    try { fs.chmodSync(path.join(src, "research.sqlite"), 0o600); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("RAQS-V11-R3: two startEngine() clones from frozen SQLite template receive distinct engine_instance_id", async () => {
  const e1 = await startEngine();
  try {
    const e2 = await startEngine();
    try {
      const f1 = await e1.engine.client.getConversationFence("r3-instance-id-probe");
      const f2 = await e2.engine.client.getConversationFence("r3-instance-id-probe");
      assert.ok(f1.engine_instance_id && f2.engine_instance_id, "Both engines must expose non-empty engine_instance_id");
      assert.notEqual(
        f1.engine_instance_id,
        f2.engine_instance_id,
        "Cloned engines from frozen template must never collide on engine_instance_id",
      );
    } finally {
      await e2.close();
    }
  } finally {
    await e1.close();
  }
});
