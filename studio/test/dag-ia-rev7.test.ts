/**
 * Block C Web/UX Rev=7 Closure Suite:
 * - CODEX-W3-V6-P1-LIVE-I18N-LEAK: Built-in Quant IC template step titles & deliverables localize cleanly in ZH without touching user-authored prose.
 * - UX-RQ-DAG-IA-01: Stage Barrier Rail eliminates diagonal X-crossings on 2x2 parallel DAGs; port spreading separates fan-in/fan-out ports; connectedSubgraph isolates exact upstream/downstream path.
 * - CODEX-UX-W3-V6-TASK-REV-P1: Primary revision copy emits zero raw `r2` / `Plan revision 2` / `Revised (r2)` / `Sub-plan r2` labels.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { buildQuantICPlanSteps } from "../src/agents/quant-ic.ts";
import { ordered } from "../src/shared/work-view.ts";
import { computeDagGeometry, connectedSubgraph, countEdgeCrossings, isLayerStackedVertically, type DagBox } from "../web/src/chat/dagGeometry.ts";
import { BUILTIN_PLAN_STEPS, localizePlanStepDeliverable, localizePlanStepTitle } from "../web/src/ui/builtinAgents.ts";
import { tasks } from "../web/src/i18n/tasks.ts";

test("CODEX-W3-V6-P1-LIVE-I18N-LEAK: All built-in Quant IC steps localize cleanly in ZH while preserving custom user titles", () => {
  const steps = buildQuantICPlanSteps();
  assert.equal(steps.length, 6);

  const forbiddenEnTokens = [
    "Search-split",
    "Independent Risk",
    "Quant Auditor",
    "Coordinator blind",
    "Portfolio construction",
    "trial_ledger",
    "cohort_gate",
    "study_evaluate",
    "AuditProjection",
    "pbo_dsr_state",
  ];

  for (const step of steps) {
    assert.ok(step.id && Object.hasOwn(BUILTIN_PLAN_STEPS.zh, step.id), `Missing ZH entry for ${step.id}`);
    const zhTitle = localizePlanStepTitle({ id: step.id, title: step.title }, "zh");
    const zhDeliv = localizePlanStepDeliverable({ id: step.id, deliverable: step.deliverable }, "zh");
    assert.ok(zhTitle.length > 0 && zhTitle !== step.title, `Expected localized ZH title for ${step.id}`);
    assert.ok(zhDeliv && zhDeliv !== step.deliverable, `Expected localized ZH deliverable for ${step.id}`);
    for (const token of forbiddenEnTokens) {
      assert.ok(!zhTitle.includes(token), `ZH title leaked "${token}": ${zhTitle}`);
      assert.ok(!zhDeliv.includes(token), `ZH deliverable leaked "${token}": ${zhDeliv}`);
    }
    // English locale preserves exact canonical English titles
    assert.equal(localizePlanStepTitle({ id: step.id, title: step.title }, "en"), step.title);
  }

  // Custom user-authored titles & deliverables MUST remain untouched even when reusing an ID.
  assert.equal(
    localizePlanStepTitle({ id: "factor_search_a", title: "Custom CSI 500 Reversal Factor Test" }, "zh"),
    "Custom CSI 500 Reversal Factor Test",
  );
  assert.equal(
    localizePlanStepDeliverable({ id: "factor_search_a", deliverable: "Custom backtest report" }, "zh"),
    "Custom backtest report",
  );
});

test("UX-RQ-DAG-IA-01: Stage Barrier Rail eliminates diagonal X-crossings on Quant IC 2x2 DAG, spreads fan-in ports, and isolates active path", () => {
  const steps = buildQuantICPlanSteps().map((s) => ({
    id: s.id!,
    title: s.title,
    status: "pending" as const,
    revision: 1,
    dependsOn: s.depends_on ?? [],
  }));
  const graph = ordered(steps);
  assert.deepEqual(
    graph.layers.map((l) => l.map((s) => s.id)),
    [
      ["factor_search_a", "factor_search_b"],
      ["ic_risk_cost_review", "ic_quant_audit"],
      ["ic_cohort_gate"],
      ["portfolio_oos_promotion"],
    ],
  );

  // Desktop 2-column parallel layout geometry (204px wide cards, 18px gap, 28px vertical spacing)
  const boxes = new Map<string, DagBox>([
    ["factor_search_a", { left: 100, top: 20, width: 204, height: 110, right: 304, bottom: 130 }],
    ["factor_search_b", { left: 322, top: 20, width: 204, height: 110, right: 526, bottom: 130 }],
    ["ic_risk_cost_review", { left: 100, top: 180, width: 204, height: 110, right: 304, bottom: 290 }],
    ["ic_quant_audit", { left: 322, top: 180, width: 204, height: 110, right: 526, bottom: 290 }],
    ["ic_cohort_gate", { left: 211, top: 340, width: 204, height: 110, right: 415, bottom: 450 }],
    ["portfolio_oos_promotion", { left: 211, top: 500, width: 204, height: 110, right: 415, bottom: 610 }],
  ]);

  const geom = computeDagGeometry(
    graph.layers.map((l) => l.map((s) => s.id)),
    graph.edges.map((e) => ({ from: e.from, to: e.to, cls: "planned" })),
    boxes,
    { left: 0, top: 0 },
  );

  // 1) Graceful rounded collector -> centered vertical trunk -> rounded distributor replaces 4 crossing diagonals (UX-RQ-DAG-IA-02).
  assert.equal(geom.rails.length, 1, "Expected exactly 1 centered merge trunk for the 2x2 parallel stage transition");
  assert.deepEqual(geom.rails[0]!.fromIds, ["factor_search_a", "factor_search_b"]);
  assert.deepEqual(geom.rails[0]!.toIds, ["ic_risk_cost_review", "ic_quant_audit"]);
  assert.equal(geom.rails[0]!.junctions.length, 0, "UX-RQ-DAG-IA-02: zero bulky junction dots on merge rail");
  assert.ok(geom.rails[0]!.yCollect < geom.rails[0]!.yDistribute, "Expected collector rail above distributor rail");
  assert.equal(countEdgeCrossings(geom.edges), 0, "Expected ZERO diagonal X-crossings across the entire Quant IC DAG");

  // Every non-vertical edge uses unified soft rounded-corner orthogonal polyline language (Q quadratic arcs, no S-bezier C curves).
  for (const edge of geom.edges) {
    assert.ok(!edge.d.includes(" C "), `UX-RQ-DAG-IA-02: expected unified rounded-corner polyline (no S-bezier C): ${edge.d}`);
  }
  const barrierIn = geom.edges.filter((e) => e.kind === "barrier-in");
  const barrierOut = geom.edges.filter((e) => e.kind === "barrier-out");
  assert.equal(barrierIn.length, 2);
  assert.equal(barrierOut.length, 2);
  assert.ok(barrierIn.every((e) => e.d.includes(" Q ")), "Expected rounded collector corners on 2->2 inputs");
  assert.ok(barrierOut.every((e) => e.d.includes(" Q ")), "Expected rounded distributor corners on 2->2 outputs");

  // 2) Fan-in into ic_cohort_gate uses the EXACT SAME rounded-corner polyline language and spreads incoming ports.
  const fanInEdges = geom.edges.filter((e) => e.to === "ic_cohort_gate");
  assert.equal(fanInEdges.length, 2);
  assert.ok(fanInEdges.every((e) => e.kind === "orthogonal" && e.d.includes(" Q ")), "Expected unified rounded corners on 2->1 fan-in");
  assert.ok(fanInEdges[0]!.x2 < fanInEdges[1]!.x2, `Expected port spreading on fan-in: ${fanInEdges.map((e) => e.x2).join(", ")}`);

  // 3) Path highlight isolates exact upstream + downstream chains and excludes non-path parallel siblings.
  const subA = connectedSubgraph("factor_search_a", graph.edges);
  assert.equal(subA.activeNodes.has("factor_search_a"), true);
  assert.equal(subA.activeNodes.has("factor_search_b"), false, "Parallel sibling branch B must be dimmed when branch A is focused");
  assert.equal(subA.activeNodes.has("ic_risk_cost_review"), true);
  assert.equal(subA.activeNodes.has("ic_quant_audit"), true);
  assert.equal(subA.activeNodes.has("ic_cohort_gate"), true);
  assert.equal(subA.activeNodes.has("portfolio_oos_promotion"), true);

  const subRisk = connectedSubgraph("ic_risk_cost_review", graph.edges);
  assert.equal(subRisk.activeNodes.has("factor_search_a"), true);
  assert.equal(subRisk.activeNodes.has("factor_search_b"), true);
  assert.equal(subRisk.activeNodes.has("ic_risk_cost_review"), true);
  assert.equal(subRisk.activeNodes.has("ic_quant_audit"), false, "Parallel sibling Quant Auditor must be dimmed when Risk Reviewer is focused");
  assert.equal(subRisk.activeNodes.has("ic_cohort_gate"), true);
});

test("CODEX-UX-W3-V6-TASK-REV-P1: Primary Task revision helpers omit raw r2 and Plan revision 2 strings", () => {
  const rendered = [
    tasks.card.planRevision(2),
    tasks.reviewBlocker.scopePlan(2),
    tasks.reviewBlocker.scopeStep("Step 1", 2),
    tasks.page.revised(2),
    tasks.page.subPlanRevision(2),
    tasks.page.planRevision(2),
    tasks.page.revisionsHeading(2),
    tasks.page.revisionLine(2, "assistant"),
  ];
  for (const text of rendered) {
    assert.ok(!/\br2\b/i.test(text), `Unexpected bare r2 token in "${text}"`);
    assert.ok(!/\bPlan revision 2\b/i.test(text), `Unexpected "Plan revision 2" in "${text}"`);
    assert.ok(!/\bRevised \(r2\)/i.test(text), `Unexpected "Revised (r2)" in "${text}"`);
  }
});

test("EXP-RQ-V7-01 (UX-W3-RAQS-V7-01): Vertically stacked mobile parallel layers emit 0 rails and 0 cross-card SVG edges", () => {
  const steps = buildQuantICPlanSteps().map((s) => ({
    id: s.id!,
    title: s.title,
    status: "pending" as const,
    revision: 1,
    dependsOn: s.depends_on ?? [],
  }));
  const graph = ordered(steps);

  // Mobile 320px/390px single-column layout where same-layer parallel nodes stack vertically
  const stackedBoxes = new Map<string, DagBox>([
    ["factor_search_a", { left: 10, top: 34, width: 300, height: 117, right: 310, bottom: 151 }],
    ["factor_search_b", { left: 10, top: 169, width: 300, height: 117, right: 310, bottom: 286 }],
    ["ic_risk_cost_review", { left: 10, top: 348, width: 300, height: 117, right: 310, bottom: 465 }],
    ["ic_quant_audit", { left: 10, top: 483, width: 300, height: 117, right: 310, bottom: 600 }],
    ["ic_cohort_gate", { left: 10, top: 660, width: 300, height: 117, right: 310, bottom: 777 }],
    ["portfolio_oos_promotion", { left: 10, top: 830, width: 300, height: 117, right: 310, bottom: 947 }],
  ]);

  assert.equal(isLayerStackedVertically(["factor_search_a", "factor_search_b"], stackedBoxes), true);
  const geom = computeDagGeometry(
    graph.layers.map((l) => l.map((s) => s.id)),
    graph.edges.map((e) => ({ from: e.from, to: e.to, cls: "planned" })),
    stackedBoxes,
    { left: 0, top: 0 },
  );
  assert.equal(geom.rails.length, 0, "Mobile stacked parallel layer must emit 0 SVG barrier rails");
  assert.equal(geom.edges.length, 0, "Mobile stacked parallel layer must emit 0 cross-card SVG edges");
});
