import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { taskArtifacts, type TaskOutputLike, type TaskRecord } from "../web/src/chat/taskModel.ts";
import { formatReadablePreview } from "../web/src/ui/readablePreview.ts";

test("formatReadablePreview extracts clean human summaries from JSON objects, nested containers, arrays, and truncated JSON", () => {
  const withSummary = JSON.stringify({
    status: "completed",
    sha256: "deadbeef1234567890",
    summary: "All 3 momentum candidates failed 2x execution cost stress; holdout remains sealed.",
  });
  assert.equal(
    formatReadablePreview(withSummary, 140),
    "All 3 momentum candidates failed 2x execution cost stress; holdout remains sealed.",
  );

  const nestedReport = JSON.stringify({
    run_id: "run-01",
    report: { verdict: "HRP lowered max drawdown from -14.2% to -8.5% under sqrt_adv impact." },
  });
  assert.equal(
    formatReadablePreview(nestedReport, 140),
    "HRP lowered max drawdown from -14.2% to -8.5% under sqrt_adv impact.",
  );

  const kvFallback = JSON.stringify({
    sha256: "abcdef0123456789",
    net_return: "-0.69%",
    sharpe_ratio: -0.05,
    holdout_uses: 0,
  });
  const kvOut = formatReadablePreview(kvFallback, 140);
  assert.ok(!kvOut.startsWith("{"), "must never dump raw JSON braces");
  assert.match(kvOut, /net return: -0\.69%/);
  assert.match(kvOut, /sharpe ratio: -0\.05/);
  assert.match(kvOut, /holdout uses: 0/);

  const fencedJson = "```json\n" + JSON.stringify({ conclusion: "Zero lookahead detected across 607 PIT stocks." }) + "\n```";
  assert.equal(formatReadablePreview(fencedJson, 140), "Zero lookahead detected across 607 PIT stocks.");

  const arrJson = JSON.stringify([{ headline: "Momentum 20D" }, { headline: "Low-Vol 20D" }]);
  assert.equal(formatReadablePreview(arrJson, 140), "Momentum 20D · Low-Vol 20D");

  const truncatedJson = '{"artifact_id":"art-1","summary":"Backtest passed dual-engine parity within 2.3e-8","raw":[1,2,3';
  assert.equal(formatReadablePreview(truncatedJson, 140), "Backtest passed dual-engine parity within 2.3e-8");
});

test("formatReadablePreview strips Markdown cleanly while preserving technical identifiers", () => {
  const md = [
    "### Research Conclusion",
    "",
    "> **Key result**: `holdout_uses` stays at `0` with _net_return_ verified in [Study Report](/studies/s1).",
    "",
    "| Model | Sharpe |",
    "| --- | ---: |",
    "| Ridge + HRP | 0.50 |",
  ].join("\n");
  const out = formatReadablePreview(md, 200);
  assert.ok(!out.includes("###"), "headings stripped");
  assert.ok(!out.includes("**"), "bold markers stripped");
  assert.ok(!out.includes("(/studies/s1)"), "link URL stripped");
  assert.ok(!out.includes("---"), "table separator stripped");
  assert.ok(out.includes("holdout_uses"), "snake_case identifier preserved");
  assert.ok(out.includes("Study Report"), "link label preserved");
  assert.ok(out.includes("Ridge + HRP · 0.50"), "table row linearized cleanly");
});

test("formatReadablePreview clips at sentence or word boundaries with ellipsis and never mid-word", () => {
  const prose =
    "Backtest execution completed with full A-share stamp duty and sqrt_adv market impact. Out-of-sample holdout remains strictly sealed across every experimental branch.";
  const clippedSentence = formatReadablePreview(prose, 110);
  assert.ok(clippedSentence.length <= 110, `length ${clippedSentence.length} exceeds 110`);
  assert.ok(clippedSentence.endsWith("…"), "truncated preview ends with ellipsis");
  assert.equal(
    clippedSentence,
    "Backtest execution completed with full A-share stamp duty and sqrt_adv market impact…",
  );

  const longSingleSentence =
    "Evaluating cross-sectional momentum volatility liquidity and quality composites under realistic institutional participation limits across historical equity panels";
  const clippedWord = formatReadablePreview(longSingleSentence, 72);
  assert.ok(clippedWord.length <= 72);
  assert.ok(clippedWord.endsWith("…"));
  // Must end on a full word, not cut inside "institutional" or "participation".
  const withoutEllipsis = clippedWord.slice(0, -1);
  assert.ok(longSingleSentence.startsWith(withoutEllipsis));
  const nextChar = longSingleSentence[withoutEllipsis.length];
  assert.ok(nextChar === " " || nextChar === undefined, `cut mid-word before '${nextChar}': ${clippedWord}`);

  // Decimal numbers like 0.50 must not be treated as sentence boundaries.
  const withDecimal = "C3_hrp delivered Sharpe 0.50 with drawdown -35.77% across the entire search window before any holdout evaluation";
  const clippedDec = formatReadablePreview(withDecimal, 48);
  assert.ok(clippedDec.includes("0.50"), `decimal split unexpectedly: ${clippedDec}`);
  assert.ok(clippedDec.endsWith("…"));

  // CJK text clips cleanly within budget.
  const cjk = "已完成双时态点时数据校验与两倍交易成本压力测试。留出期样本外数据保持严格封存状态，尚未消耗任何一次样本外检验额度。";
  const clippedCjk = formatReadablePreview(cjk, 32);
  assert.ok(clippedCjk.length <= 32);
  assert.ok(clippedCjk.endsWith("…"));
  assert.equal(clippedCjk, "已完成双时态点时数据校验与两倍交易成本压力测试…");

  // Short text returns unchanged with no ellipsis.
  assert.equal(formatReadablePreview("Short clean summary.", 140), "Short clean summary.");
  assert.equal(formatReadablePreview("   ", 140), "");
  assert.equal(formatReadablePreview(undefined, 140), "");
});

test("taskArtifacts routes all preview surfaces through single-exit formatReadablePreview with zero raw JSON or mid-word clips", () => {
  const jsonConclusion = JSON.stringify({
    conclusion:
      "All 6 PIT factors and 3 constrained optimizers completed with full execution friction. Sealed holdout remains strictly untouched across the entire workflow.",
  });
  const longMarkdownOutput =
    "## **Multi-Factor** Portfolio Summary\n\n`Ridge + HRP` completed on the [PIT dataset](/data/d1) with realistic commission, slippage, market impact, and turnover constraints verified end to end.";

  const output: TaskOutputLike = {
    id: "output-json",
    title: "Multi-Factor Synthesis",
    text: longMarkdownOutput,
    labels: [],
    source: { plan: "p1", step: "s1", unit: "u1" },
    attachments: [],
  };
  const task: TaskRecord = {
    id: "p1",
    state: "active",
    goal: "Evaluate multi-factor strategies",
    revision: 1,
    steps: [
      {
        id: "s1",
        title: "Run study",
        status: "delivered",
        revision: 1,
        dependsOn: [],
        delivery: {
          revision: 1,
          summary: "Done",
          evidence: [],
          items: [
            {
              id: "risk_audit",
              ref: "art-1",
              summary: JSON.stringify({ summary: "Structural covariance cache matched cold run bit-for-bit." }),
            },
          ],
        },
      },
    ],
    acceptance: {
      revision: 1,
      conclusion: jsonConclusion,
      delivery: { kind: "output", output: "output-json", publication: "pub-1", sha256: "abc" },
    },
  };
  const units = [
    {
      name: "u2",
      title: "Independent Verification",
      status: "done",
      step: "s1",
      studyId: "study-verify",
      summary: JSON.stringify({ verdict: "Cerebro matched Qlib terminal NAV within 2.3e-8." }),
    },
  ] as never;

  const items = taskArtifacts(task, units, [output], "1");
  const root = items.find((i) => i.role === "deliverable");
  assert.ok(root);
  assert.ok(!root.preview.startsWith("{"), "root deliverable preview must not expose raw JSON");
  assert.ok(root.preview.length <= 140);
  assert.ok(root.preview.endsWith("…"));

  const stepItem = items.find((i) => i.key.startsWith("adopted:s1:risk_audit"));
  assert.equal(stepItem?.preview, "Structural covariance cache matched cold run bit-for-bit.");

  const unitItem = items.find((i) => i.key === "study:study-verify");
  assert.equal(unitItem?.preview, "Cerebro matched Qlib terminal NAV within 2.3e-8.");

  // Homologous single-exit guard: neither taskModel.ts nor process.tsx may retain blind .slice(0, 140|160).
  const taskModelSrc = readFileSync(resolve(import.meta.dirname, "../web/src/chat/taskModel.ts"), "utf8");
  const processSrc = readFileSync(resolve(import.meta.dirname, "../web/src/ui/process.tsx"), "utf8");
  assert.equal(/\.slice\(\s*0\s*,\s*140\s*\)/.test(taskModelSrc), false, "taskModel.ts must route all previews through formatReadablePreview");
  assert.equal(/\.slice\(\s*0\s*,\s*160\s*\)/.test(processSrc), false, "process.tsx must route preview through formatReadablePreview");
  assert.ok(taskModelSrc.includes("formatReadablePreview("));
  assert.ok(processSrc.includes("formatReadablePreview("));
});
