import assert from "node:assert/strict";
import test from "node:test";
import { classifyDecision, splitApprovalActions, structureDecisionText } from "../web/src/chat/decisionText.ts";
import { documentBody } from "../web/src/assets/content.ts";
import { jsonRecords, kindBadgeOf, viewerKindOf } from "../web/src/viewer/kind.ts";

test("structureDecisionText breaks dense single-paragraph clarification dumps into headline + labeled bullets", () => {
  const dense =
    "Before drafting, do you approve this task-specific exception to the saved 5/2/10-bps standard and this concrete budget? " +
    "Desk costs: 2.5 bps commission per side, CNY5 minimum per filled order; sell tax 10 bps before 2023-08-28 and 5 bps thereafter. " +
    "Capital: CNY1,000,000. " +
    "Budget: two numerical measurements only—one signal diagnostic and one fixed-rule backtest; no variants. " +
    "Rule: lowest 20-day daily-return volatility, 10 equally weighted stocks, rebalance every 20 observed trading sessions.";
  const parsed = structureDecisionText(dense);
  assert.equal(
    parsed.headline,
    "Before drafting, do you approve this task-specific exception to the saved 5/2/10-bps standard and this concrete budget?",
  );
  assert.ok(parsed.bullets && parsed.bullets.length === 4);
  assert.equal(parsed.bullets[0]?.label, "Desk costs");
  assert.equal(parsed.bullets[1]?.label, "Capital");
  assert.equal(parsed.bullets[2]?.label, "Budget");
  assert.equal(parsed.bullets[3]?.label, "Rule");
});

test("structureDecisionText preserves author-structured Markdown questions cleanly", () => {
  const structured = "Approve these execution settings?\n\n- **Costs:** 2.5 bps commission\n- **Budget:** 2 runs max";
  const parsed = structureDecisionText(structured);
  assert.equal(parsed.headline, "Approve these execution settings?");
  assert.ok(parsed.bodyMarkdown?.includes("**Costs:**"));
});

test("viewer kind classification, JSON records detection, and duplicate H1 suppression work cleanly", () => {
  assert.equal(viewerKindOf("reports/summary.md"), "markdown");
  assert.equal(viewerKindOf("data/returns.csv"), "csv");
  assert.equal(viewerKindOf("data/metrics.tsv"), "tsv");
  assert.equal(viewerKindOf("runs/receipt.json"), "json");
  assert.equal(viewerKindOf("charts/flow.mmd"), "mermaid");
  assert.equal(viewerKindOf("scripts/factor.py"), "code");
  assert.deepEqual(kindBadgeOf("scripts/factor.py"), { kind: "code", label: "PY" });
  assert.deepEqual(kindBadgeOf("charts/flow.mmd"), { kind: "mermaid", label: "DIAG" });
  assert.equal(jsonRecords({ items: [{ a: 1 }, { a: 2 }] })?.length, 2);
  assert.equal(jsonRecords({ scalar: 1 }), null);

  const md = "# SSE 50 20-day low-volatility backtest: verified results and reporting gaps\n\n## Conclusion\nAll verified.";
  const stripped = documentBody(md, "SSE 50 low-volatility backtest: verified results and reporting gaps");
  assert.ok(stripped.startsWith("## Conclusion"), "near-duplicate leading H1 is stripped once page header owns it");
});

test("classifyDecision and splitApprovalActions cleanly separate Clarification, Approval Gate, and Runtime Unblock", () => {
  // 1. Pre-execution approval gate (even on legacy questions without explicit kind)
  assert.equal(
    classifyDecision({
      text: "Do you approve this quick 10-day momentum backtest before I draft anything?",
      options: ["Approve and start", "Change settings"],
      recommended: "Approve and start",
      needsUser: true,
    }),
    "approve",
  );
  assert.deepEqual(
    splitApprovalActions(["Approve and start", "Change settings"], "Approve and start"),
    { primary: "Approve and start", secondary: "Change settings" },
  );

  // 2. Plan mode multi-option approval stays approve without collapsing into binary action bar
  assert.equal(
    classifyDecision({
      text: "Ready to run this 3-step plan?",
      options: ["Run as planned", "Ask before key steps", "Change the plan"],
      plan: "p1",
    }),
    "approve",
  );
  assert.equal(splitApprovalActions(["Run as planned", "Ask before key steps", "Change the plan"]), null);

  // 3. Requirement clarification stays calm clarify (even when needsUser is true for user-only preference)
  assert.equal(
    classifyDecision({
      text: "Which stock universe and rebalance cadence should I test?",
      options: ["SSE 50 · Monthly", "CSI 300 · Bi-weekly", "CSI 500 · Weekly"],
      recommended: "SSE 50 · Monthly",
      kind: "clarify",
    }),
    "clarify",
  );
  assert.equal(
    classifyDecision({
      text: "Which benchmark index would you like for relative performance?",
      options: ["SSE 50 Total Return", "CSI 300"],
      recommended: "SSE 50 Total Return",
    }),
    "clarify",
  );

  // 4. Scoped hold issue & paused running unit missing input always classify as unblock
  assert.equal(
    classifyDecision({
      text: "Step 3 cannot continue because local 2023 fee schedule is missing.",
      options: [],
      needsUser: true,
      plan: "p1",
      issue: "issue-0123456789abcdef01234567",
    }),
    "unblock",
  );
  assert.equal(
    classifyDecision(
      {
        text: "Please upload or paste the custom stamp-tax exemption table so this step can continue.",
        options: [],
        needsUser: true,
      },
      { fromRunningUnit: true },
    ),
    "unblock",
  );
});
