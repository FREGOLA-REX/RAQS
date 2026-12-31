// Targeted regression checks for Wave 3 v14 (All-3-Tier :high + UX-POLISH-01..04).
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODEL_TIERS, Settings } from "../src/settings.ts";
import { datasetName, disambiguateDatasetNames } from "../src/shared/names.ts";
import { describeBetterMeans, describeRulesCosts } from "../web/src/strategies/rulesForm.ts";
import { number, percent, points, signed, signedAmount, signedNumber } from "../web/src/ui/numbers.ts";

const WEB_SRC = join(import.meta.dirname, "../web/src");

test("RAQS-MODEL-TIER-DRIFT-01: all 3 public model tiers default strictly to :high across OpenAI and Anthropic", () => {
  for (const [tierName, providers] of Object.entries(MODEL_TIERS)) {
    for (const [providerName, spec] of Object.entries(providers)) {
      assert.equal(spec.thinking, "high", `Expected thinking=high for ${tierName}.${providerName}`);
    }
  }
  assert.equal(MODEL_TIERS.tier1.openai.modelId, "gpt-5");
  assert.equal(MODEL_TIERS.tier1.anthropic.modelId, "claude-opus-4-6");
  assert.equal(MODEL_TIERS.tier2.openai.modelId, "gpt-5-mini");
  assert.equal(MODEL_TIERS.tier2.anthropic.modelId, "claude-sonnet-4-6");
  assert.equal(MODEL_TIERS.tier3.openai.modelId, "gpt-5-nano");
  assert.equal(MODEL_TIERS.tier3.anthropic.modelId, "claude-haiku-4-5");

  const root = mkdtempSync(join(tmpdir(), "raqs-tier-settings-"));
  try {
    const settings = new Settings(join(root, "openai.json"), {
      model: { provider: "openai", modelId: "gpt-5", thinking: "high" },
    });
    assert.equal(settings.documents.modelId, "gpt-5-nano");
    assert.equal(settings.documents.thinking, "high");
    assert.equal(settings.evaluator.modelId, "gpt-5");
    assert.equal(settings.evaluator.thinking, "high");
    const claude = new Settings(join(root, "anthropic.json"), {
      model: { provider: "anthropic", modelId: "claude-opus-4-6", thinking: "high" },
    });
    assert.equal(claude.documents.modelId, "claude-haiku-4-5");
    assert.equal(claude.documents.thinking, "high");
    assert.equal(claude.evaluator.modelId, "claude-opus-4-6");
    assert.equal(claude.evaluator.thinking, "high");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("UX-POLISH-03: numbers formatters snap negative sub-ULP zeros so -0.000 / -0.00% never renders", () => {
  assert.equal(number(-0, 3), "0.000");
  assert.equal(number(-0.0004, 3), "0.000");
  assert.equal(number(-0.001, 3), "−0.001");
  assert.equal(percent(-0.00001, 2), "0.00%");
  assert.equal(percent(-0.001, 2), "−0.10%");
  assert.equal(signed(-0.00001, 2), "0.00%");
  assert.equal(signed(-0.01, 2), "−1.00%");
  assert.equal(points(-0.00001, 2), "0.00 pp");
  assert.equal(signedNumber(-0.004, 2), "0.00");
  assert.equal(signedNumber(-0.01, 2), "−0.01");
  assert.equal(signedAmount(-0.004, 2), "0.00");
  assert.equal(signedAmount(-12.34, 2), "−12.34");
});

test("UX-POLISH-03: describeRulesCosts and describeBetterMeans produce structured summaries cleanly", () => {
  const costsText = describeRulesCosts({
    measurement: {
      fee_bps: 5,
      slippage_bps: 5,
      sell_tax: "a_share",
      execution: { price: "next_open" },
    },
    described: "raw fallback",
  });
  assert.ok(costsText.includes("5 bps"));
  assert.ok(costsText.includes("next open"));

  const betterFromStruct = describeBetterMeans({
    objective: "excess_return",
    drawdown_not_worse: true,
    max_turnover: 12,
  });
  assert.ok(betterFromStruct.includes("after-cost return against the benchmark"));
  assert.ok(betterFromStruct.includes("maximum drawdown no worse"));
  assert.ok(betterFromStruct.includes("12"));

  const betterFromRaw = describeBetterMeans(
    "higher Sharpe ratio than the version in use measured alike, with a maximum drawdown no worse",
  );
  assert.ok(betterFromRaw.includes("Sharpe ratio"));
  assert.ok(betterFromRaw.includes("maximum drawdown no worse"));
});

test("UX-POLISH-04: disambiguateDatasetNames keeps unique names clean and disambiguates identical snapshots", () => {
  const items = [
    { id: "data-111111", source: { kind: "public", index: "hs300", name: "hs300_full_pit_r2" }, end: "2026-12-30" },
    { id: "data-222222", source: { kind: "public", index: "hs300", name: "hs300_lite" }, end: "2026-12-30" },
    { id: "data-333333", source: { kind: "public", index: "hs300", name: "baostock" }, end: "2026-12-30" },
    { id: "data-444444", source: { kind: "public", index: "sz50", name: "baostock" }, end: "2026-12-30" },
  ];
  const labels = disambiguateDatasetNames(items);
  // Unique SSE 50 snapshot stays untouched.
  assert.equal(labels.get("data-444444"), datasetName(items[3]!.source, items[3]!.end));
  // All 3 colliding CSI 300 snapshots get strictly distinct titles.
  const hs300Labels = [labels.get("data-111111"), labels.get("data-222222"), labels.get("data-333333")];
  assert.equal(new Set(hs300Labels).size, 3);
  assert.ok(labels.get("data-111111")!.includes("hs300_full_pit_r2"));
  assert.ok(labels.get("data-222222")!.includes("hs300_lite"));
  assert.ok(labels.get("data-333333")!.includes("#333333"));
});

test("UX-POLISH-02: zero px font-size across all Studio web CSS and responsive wrap guards present", () => {
  const cssFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".css")) cssFiles.push(full);
    }
  };
  walk(WEB_SRC);
  assert.ok(cssFiles.length >= 10);
  const pxHits: string[] = [];
  for (const file of cssFiles) {
    const content = readFileSync(file, "utf8");
    for (const [idx, line] of content.split("\n").entries()) {
      if (/font-size\s*:[^;]*\bpx\b/i.test(line)) pxHits.push(`${file}:${idx + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(pxHits, []);

  const stylesCss = readFileSync(join(WEB_SRC, "styles.css"), "utf8");
  assert.ok(stylesCss.includes("minmax(min(100%, 9rem), 1fr)"));
  assert.ok(stylesCss.includes(".metric .value { white-space: nowrap;"));
  assert.ok(stylesCss.includes("width: clamp(26px, 1.625rem, 40px);"));
  assert.ok(stylesCss.includes("font-size: min(0.9375rem, 13cqi);"));
  assert.ok(stylesCss.includes("font-size: min(0.8125rem, 10cqi);"));
  assert.ok(stylesCss.includes(":where(.card-head, .card > .row.between, .data-source-head, .inline-card-head, .strategy-head) .badge { flex-shrink: 0; }"));
  assert.ok(stylesCss.includes("@container (max-width: 28rem)"));
  const libraryCss = readFileSync(join(WEB_SRC, "pages/library.css"), "utf8");
  assert.ok(libraryCss.includes(".data-source-head { display: flex; flex-wrap: wrap;"));
  assert.ok(!libraryCss.includes(".data-source-head .badge { white-space: nowrap;"));
  const reportDocCss = readFileSync(join(WEB_SRC, "pages/report-document.css"), "utf8");
  assert.ok(reportDocCss.includes(".report-key-period.absent .metric .value { font-size: 1.0625rem; line-height: 2.25rem; font-weight: 500; color: var(--text-2); white-space: normal; overflow-wrap: break-word; }"));
  assert.ok(reportDocCss.includes("@container (max-width: 48rem)"));
});
