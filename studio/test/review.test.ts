// A review of the Planner's plan before it is set (platform design §74): the review reads the user's words, the brief
// and each step's doer and dependencies; its first issues send the plan back and the Planner corrects it in the same run;
// what a second review still finds goes with the plan to the caller, and there is no third; no verdict sets the plan;
// with the switch off nothing is reviewed.

import assert from "node:assert/strict";
import { factSite } from "../src/agent/work.ts";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc, renderPlan, requirePlanAdmission, taskStatus } from "../src/agent/plan.ts";
import { PlannerDoc } from "../src/agent/planner.ts";
import { FINAL_VERIFY, PLAN_REVIEW, verifyFinalDelivery } from "../src/agent/review.ts";
import { startGateway } from "../src/http/server.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

const ASKED = "Compare 12-1 momentum and 20-day reversal on the SSE 50 after costs, and give me a one-page summary I can share with my desk.";
const GOAL = "Momentum or reversal on the SSE 50";
const COMPARE: JsonObject[] = [
  { id: "data", title: "Check the SSE 50 data coverage", assignee: { kind: "self" }, deliverable: "Coverage and survivorship notes" },
  { id: "compare", title: "Compare the two signals after costs", depends_on: ["data"], assignee: { kind: "study" }, deliverable: "Net Sharpe, turnover and drawdown of each signal, with the study's evidence handles" },
];
const SUMMARY: JsonObject = { id: "summary", title: "Write the one-page summary", depends_on: ["compare"], assignee: { kind: "self" }, deliverable: "A one-page summary the user can share" };
const MISSING = "Missing work: the request asks for a one-page summary to share with the desk, and no step hands one back.";

/** The Research Assistant asks for a plan; the Planner hands in `first`, then `second` once sent back; the review
 * answers with `verdict`. */
function scenario(verdict: (input: string, count: number) => Message | ReturnType<typeof say>, first: JsonObject[], second: JsonObject[]) {
  const seen = { reviews: [] as string[], refused: undefined as string | undefined, results: [] as string[] };
  const models = scriptedModels(
    ({ messages, last, text }) => {
      const system = systemText(messages);
      if (system.includes(PLAN_REVIEW.slice(0, 60))) {
        seen.reviews.push(text);
        return verdict(text, seen.reviews.length) as ReturnType<typeof say>;
      }
      if (system.includes("You plan work for the agent that called you")) {
        if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: first, rationale: "A data check, then one study." });
        if (last.role === "toolResult" && last.isError) {
          seen.refused = text;
          return call("plan_propose", { goal: GOAL, steps: second, rationale: "Added the summary the user asked for." });
        }
        return say("Plan handed in.");
      }
      if (last.role === "user" && text.includes("Compare 12-1 momentum")) return call("plan_make", { goal: GOAL, request: "Compare momentum and reversal on the SSE 50 after costs." });
      if (last.role === "toolResult") {
        seen.results.push(text);
        return say("Done.");
      }
      return say("Hello.");
    },
    { reviewsPlans: true },
  );
  return { models, seen };
}

test("a plan that leaves out a requested part is sent back with the review's issue, and the corrected plan is set", async () => {
  const { models, seen } = scenario((input) => (input.includes("- summary:") ? call("record_review", { ok: true, issues: [] }) : call("record_review", { ok: false, issues: [MISSING] })), COMPARE, [...COMPARE, SUMMARY]);
  const studio = await openStudio(fixture, models, "review-corrected");
  try {
    studio.settings.setModelLimits({});
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);

    // What the review read: the user's own words, not the caller's shorter request; the brief; each step's doer and
    // dependencies.
    assert.equal(seen.reviews.length, 2);
    assert.match(seen.reviews[0]!, /The words the plan answers:\nCompare 12-1 momentum .* one-page summary I can share with my desk\./);
    assert.match(seen.reviews[0]!, /The caller: Research Assistant/);
    assert.match(seen.reviews[0]!, /- compare: Compare the two signals after costs\n {2}after: data\n {2}doer: a study\n {2}hands back: Net Sharpe/);
    assert.match(seen.reviews[0]!, /The Planner's reasons: A data check, then one study\./);

    // The first issues sent the plan back; the Planner corrected it in the same run.
    assert.match(seen.refused ?? "", /A review of the plan before it is set found load-bearing problems: \(1\) Missing work: the request asks for a one-page summary/);
    assert.match(seen.refused ?? "", /Where you judge a point mistaken, keep that part and say why in rationale/);
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => step.id), ["data", "compare", "summary"]);
    const run = conversationId(plan.made?.by === "planner" ? plan.made.run : "")!;
    assert.deepEqual((await studio.harness.snapshot(PlannerDoc, run, BG))?.reviews, [[MISSING], []]);
    assert.ok(!seen.results[0]!.includes("still finds"), "a plan the second review passes carries no concerns");
    const site = await factSite(studio.harness, conversationId(id)!, BG);
    const charged = await studio.engine.modelBudgetStatus(site.root);
    assert.ok(charged.calls >= 4, "generation and direct model readers share the admitted request ledger");
  } finally {
    await studio.close();
  }
});

test("what a second review still finds goes with the plan to the caller, and there is no third review", async () => {
  const STILL = "Wrong doer: the data check needs survivorship-bias numbers, which only a study produces.";
  const { models, seen } = scenario(() => call("record_review", { ok: false, issues: [STILL] }), COMPARE, [...COMPARE, SUMMARY]);
  const studio = await openStudio(fixture, models, "review-advised");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.reviews.length, 2, "two reviews, no third");
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!.steps.map((step) => step.id), ["data", "compare", "summary"]);
    assert.match(seen.results[0] ?? "", /A review of the plan still finds: \(1\) Wrong doer: the data check needs survivorship-bias numbers.* Revise the plan with plan_set where they hold, or raise them with the user\./);
  } finally {
    await studio.close();
  }
});

test("no verdict sets the plan as handed in without fabricating reviewConcerns (P1-RAQS-01)", async () => {
  const { models, seen } = scenario(() => say("I cannot review this."), COMPARE, COMPARE);
  const studio = await openStudio(fixture, models, "review-unavailable");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.reviews.length, 1);
    assert.equal(seen.refused, undefined, "nothing was sent back");
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => step.id), ["data", "compare"]);
    assert.equal(plan.reviewConcerns, undefined, "unavailable review must NEVER fabricate a reviewConcern");
    assert.equal(plan.reviewStatus?.state, "unavailable");
    assert.equal(plan.reviewStatus.state === "unavailable" ? plan.reviewStatus.reason : undefined, "no_verdict");
    // Step 1 admission must succeed cleanly (fail-open for advisory review unavailability)
    assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"));
    assert.match(renderPlan(plan), /Plan review unavailable \(no_verdict\); proceeding unreviewed\./);
    const plannerRun = await studio.harness.snapshot(PlannerDoc, conversationId(plan.made?.by === "planner" ? plan.made.run : "")!, BG);
    assert.equal(plannerRun?.reviews, undefined);
    assert.equal(plannerRun?.reviewStatus?.state, "unavailable");
  } finally {
    await studio.close();
  }
});

test("P1-RAQS-01: round-2 review unavailability preserves real round-1 concerns, and mandatoryReview gates fail-closed across admission & acceptance", async () => {
  // 1. Round 1 flags a real concern; round 2 review fails to return a verdict -> real round-1 concern MUST persist alongside reviewStatus=unavailable.
  const { models, seen } = scenario(
    (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: ["[compare] Missing transaction cost assumption."] }) : say("reviewer timed out")),
    COMPARE,
    COMPARE,
  );
  const studio = await openStudio(fixture, models, "review-round2-unavailable");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.reviews.length, 2);
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.equal(plan.reviewStatus?.state, "unavailable");
    assert.deepEqual(plan.reviewConcerns?.map((c) => c.text), ["[compare] Missing transaction cost assumption."]);
    assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), "unflagged step 'data' remains admissible");
    assert.throws(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), /unresolved Planner review concerns/);

    // 2. Mandatory independent review gate fails CLOSED (pending / rejected / unavailable_blocked) and CANNOT be bypassed.
    const gatedPlan = structuredClone(plan);
    delete gatedPlan.reviewConcerns;
    for (const badState of ["pending", "rejected", "unavailable_blocked"] as const) {
      gatedPlan.mandatoryReview = { required: true, reviewer: "independent-auditor", state: badState, revision: gatedPlan.revision, reason: `gate ${badState}`, at: Date.now() };
      assert.throws(() => requirePlanAdmission(gatedPlan, gatedPlan.steps[0]!, "auto"), /blocked by mandatory review gate/);
      assert.match(renderPlan(gatedPlan), /Mandatory review gate \(independent-auditor\):/);
    }
    // Stale approval on an older revision also fails closed
    gatedPlan.mandatoryReview = { required: true, reviewer: "independent-auditor", state: "approved", revision: gatedPlan.revision - 1, at: Date.now() };
    assert.throws(() => requirePlanAdmission(gatedPlan, gatedPlan.steps[0]!, "auto"), /blocked by mandatory review gate/);
    // Current-revision approval passes admission, unless a step-level mandatoryReview is still unapproved
    gatedPlan.mandatoryReview = { required: true, reviewer: "independent-auditor", state: "approved", revision: gatedPlan.revision, at: Date.now() };
    assert.doesNotThrow(() => requirePlanAdmission(gatedPlan, gatedPlan.steps[0]!, "auto"));
    gatedPlan.steps[0]!.mandatoryReview = { required: true, reviewer: "step-auditor", state: "unavailable_blocked", revision: gatedPlan.steps[0]!.revision, at: Date.now() };
    assert.throws(() => requirePlanAdmission(gatedPlan, gatedPlan.steps[0]!, "auto"), /blocked by mandatory review gate/);
  } finally {
    await studio.close();
  }
});

test("with the switch off nothing is reviewed", async () => {
  const { models, seen } = scenario(() => call("record_review", { ok: false, issues: [MISSING] }), COMPARE, COMPARE);
  const studio = await openStudio(fixture, models, "review-off", { switches: { plan_review: "off" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.reviews.length, 0);
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => step.id), ["data", "compare"]);
    assert.equal((await studio.harness.snapshot(PlannerDoc, conversationId(plan.made?.by === "planner" ? plan.made.run : "")!, BG))?.position?.review, undefined);
  } finally {
    await studio.close();
  }
});

test("the Planner review receives the actual schema, binding mode and host dispatch contract", async () => {
  const schema = { type: "object", properties: { rows: { type: "integer" } }, required: ["rows"] };
  const steps: JsonObject[] = [
    { id: "source", title: "Read dataset metadata", assignee: { kind: "general" },
      produces: [{ id: "coverage", description: "The number of frozen rows", schema }],
      dispatch: { objective: "Read and return the dataset metadata.", returns: "files", budget: { tool_calls: 9 } } },
    { id: "review", title: "Check required original", assignee: { kind: "team", topology: "diverge" },
      inputs: { deliveries: [{ step: "source", item: "coverage", required: true, verify: "schema", acceptance: "Matches the declared JSON Schema" }] },
      dispatch: { objective: "Read the same bound coverage independently." } },
  ];
  const { models, seen } = scenario(() => call("record_review", { ok: true, issues: [] }), steps, steps);
  const studio = await openStudio(fixture, models, "review-actual-contract");
  try {
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);
    const input = seen.reviews[0] ?? "";
    assert.ok(input.includes(`JSON Schema: ${JSON.stringify(schema)}`), input);
    assert.match(input, /reads source\/coverage \(required, verified by JSON Schema\)/);
    assert.match(input, /auto-dispatch: \{"objective":"Read and return the dataset metadata\.","returns":"files","budget":\{"tool_calls":9\}\}/);
    assert.match(input, /auto-dispatch: \{"objective":"Read the same bound coverage independently\."\}/);
  } finally {
    await studio.close();
  }
});

test("a unit's plan is reviewed against what its starter handed it, not the user's whole request", async () => {
  const reviews: string[] = [];
  const models = scriptedModels(
    ({ messages, last, text }) => {
      const system = systemText(messages);
      if (system.includes(PLAN_REVIEW.slice(0, 60))) {
        reviews.push(text);
        return call("record_review", { ok: true, issues: [] });
      }
      if (system.includes("You plan work for the agent that called you")) {
        if (last.role === "user") {
          return call("plan_propose", {
            goal: "What the notes say about momentum",
            steps: [
              { id: "first", title: "Read the first note", assignee: { kind: "general" }, deliverable: "Its claims with pages" },
              { id: "second", title: "Read the second note", assignee: { kind: "general" }, deliverable: "Its claims with pages" },
              { id: "join", title: "Put the claims side by side", depends_on: ["first", "second"], assignee: { kind: "self" }, deliverable: "Where the notes agree and differ" },
            ],
          });
        }
        return say("Plan handed in.");
      }
      if (system.includes("You complete one piece of work handed to you by another agent")) {
        if (last.role === "user" && text.includes("Work: Read the momentum notes")) return call("plan_make", { goal: "What the notes say about momentum", request: "Read the two notes." });
        return say("Planned; nothing read yet.");
      }
      if (last.role === "user" && text.includes("Hand the reading")) return call("work_start", { title: "Read the momentum notes", objective: "Read the two momentum notes and put their claims side by side.", deliverable: "A table of claims with pages" });
      return say("Done.");
    },
    { reviewsPlans: true },
  );
  const studio = await openStudio(fixture, models, "review-unit");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Hand the reading of the momentum notes to a unit, then backtest whatever they claim.");
    for (const deadline = Date.now() + 60_000; !reviews.length; await delay(100)) assert.ok(Date.now() < deadline, "the unit's plan should be reviewed");
    assert.match(reviews[0]!, /The words the plan answers:\nRead the two momentum notes and put their claims side by side\.\nTo hand back: A table of claims with pages\n/);
    assert.ok(!reviews[0]!.includes("backtest whatever they claim"), "the user's whole request is the starter's to answer, not the unit's");
  } finally {
    await studio.close();
  }
});

test("T1-06: plan_review shadow runs the review once, records what it would have flagged, and never refuses or attaches reviewConcerns", async () => {
  const { models, seen } = scenario(() => call("record_review", { ok: false, issues: [MISSING] }), COMPARE, [...COMPARE, SUMMARY]);
  const studio = await openStudio(fixture, models, "review-shadow", { switches: { plan_review: "shadow" } });
  try {
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    await studio.conversations.send(id, ASKED);
    await studio.harness.waitForIdle(BG);

    assert.equal(seen.reviews.length, 1, "shadow runs the review once");
    assert.equal(seen.refused, undefined, "shadow never rejects plan_propose");
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => step.id), ["data", "compare"], "original proposal is set immediately without retry");
    assert.equal(plan.reviewConcerns, undefined, "shadow never writes reviewConcerns onto the Plan");
    const run = conversationId(plan.made?.by === "planner" ? plan.made.run : "")!;
    const doc = await studio.harness.snapshot(PlannerDoc, run, BG);
    assert.equal(doc?.proposal && "concerns" in doc.proposal ? doc.proposal.concerns : undefined, undefined, "proposal carries no concerns in shadow");
    const shadows = studio.runtime.shadows({ key: "plan_review" });
    assert.equal(shadows.length, 1);
    const would = shadows[0]!.would as { ok: boolean; issues: string[]; model: string; goal: string };
    assert.deepEqual([would.ok, would.issues, would.goal], [false, [MISSING], GOAL]);
    assert.equal(shadows[0]!.conversation, id);
    assert.ok(shadows[0]!.root);
  } finally {
    await studio.close();
  }
});

test("T1-07: plan_final_verify supports off, shadow, observe, and fail-open without ever touching reviewConcerns or task_status", async () => {
  const NOTE = "[costs] [backtest] Cost step reported 12 bp while backtest summary assumed 5 bp.";
  for (const mode of ["off", "shadow", "observe", "observe-fail", "observe-empty-objection"] as const) {
    const verifyInputs: string[] = [];
    const switchValue = mode === "off" || mode === "shadow" ? mode : "observe";
    let costsPath = "";
    let backtestPath = "";
    const models = scriptedModels(({ messages, last, text }) => {
      const system = systemText(messages);
      if (system.includes(FINAL_VERIFY.slice(0, 60))) {
        verifyInputs.push(text);
        if (mode === "observe-fail") throw new Error("Simulated verifier transport outage");
        if (mode === "observe-empty-objection") return call("record_final_verify", { ok: false, notes: [] });
        return call("record_final_verify", { ok: false, notes: [NOTE] });
      }
      if (last.role === "user" && text === "Run two-branch costed study") {
        return call("plan_set", {
          goal: "Compare momentum after verified costs",
          steps: [
            { id: "costs", title: "Confirm fee schedule", assignee: { kind: "self" } },
            { id: "backtest", title: "Run momentum backtest", assignee: { kind: "self" } },
          ],
        });
      }
      if (last.role === "toolResult" && last.toolName === "plan_set") {
        return call("write", { path: "costs.md", content: "Confirmed 12 bp round-trip costs." });
      }
      if (last.role === "toolResult" && last.toolName === "write" && !last.isError && text.includes("costs.md")) {
        costsPath = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "costs.md";
        return call("plan_deliver", { plan: "p1", step: "costs", status: "delivered", summary: "Confirmed 12 bp round-trip costs.", evidence: [costsPath] });
      }
      if (last.role === "toolResult" && last.toolName === "plan_deliver" && text.includes("[delivered] costs") && !text.includes("[delivered] backtest")) {
        return call("write", { path: "backtest.md", content: "Momentum earned 6.4% assuming 5 bp costs." });
      }
      if (last.role === "toolResult" && last.toolName === "write" && !last.isError && text.includes("backtest.md")) {
        backtestPath = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "backtest.md";
        return call("plan_deliver", { plan: "p1", step: "backtest", status: "delivered", summary: "Momentum earned 6.4% assuming 5 bp costs.", evidence: [backtestPath] });
      }
      if (last.role === "toolResult" && last.toolName === "plan_deliver" && text.includes("[delivered] backtest") && !text.includes('"acceptance"')) {
        return fauxAssistantMessage([
          fauxText("Momentum earned 6.4% after costs across both verified steps."),
          fauxToolCall("plan_deliver", {
            plan: "p1",
            revision: 1,
            accept: { conclusion: "Momentum earned 6.4% after costs.", limitations: [], delivery: { kind: "answer" } },
          }),
        ], { stopReason: "toolUse" });
      }
      return say("Done.");
    });
    const studio = await openStudio(fixture, models, `final-verify-${mode}`, { switches: { plan_final_verify: switchValue } });
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, "Run two-branch costed study");
      await studio.harness.waitForIdle(BG);
      // Background durable task `raqs.plan-final-verify` runs outside foreground waitForIdle; drain it deterministically.
      for (const deadline = Date.now() + 15_000; ; await delay(25)) {
        const live = (await studio.harness.inspect(BG)).tasks.some((task) => task.record.kind === "raqs.plan-final-verify");
        if (!live) break;
        assert.ok(Date.now() < deadline, `${mode}: background raqs.plan-final-verify task should finish`);
      }

      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      const acceptance = plan.acceptances?.at(-1);
      assert.ok(acceptance, `${mode}: root acceptance must commit cleanly`);
      assert.equal(plan.reviewConcerns, undefined, `${mode}: final verification never writes reviewConcerns`);
      assert.deepEqual(acceptance.limitations, [], `${mode}: final verification never mutates accepted limitations`);
      assert.equal(taskStatus(plan, true, false, false), "completed", `${mode}: false positive or note never downgrades completed to completed_with_limits`);

      const tasksRes = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/tasks`, { headers: { "x-raqs-token": gateway.token } });
      const tasksBody = (await tasksRes.json()) as { tasks: { id: string; task_status: string; finalObservations?: { acceptanceId: string; revision: number; ok: boolean; notes: string[]; model: string }[] }[] };
      const view = tasksBody.tasks.find((item) => item.id === "p1")!;
      assert.equal(view.task_status, "completed", `${mode}: HTTP task_status stays completed`);

      if (mode === "off") {
        assert.equal(verifyInputs.length, 0);
        assert.equal(plan.finalObservations, undefined);
        assert.deepEqual(studio.runtime.shadows({ key: "plan_final_verify" }), []);
      } else if (mode === "shadow") {
        assert.equal(verifyInputs.length, 1);
        assert.match(verifyInputs[0]!, /Confirmed 12 bp/);
        assert.match(verifyInputs[0]!, /assuming 5 bp/);
        assert.equal(plan.finalObservations, undefined, "shadow never mutates PlanDoc");
        const shadows = studio.runtime.shadows({ key: "plan_final_verify" });
        assert.equal(shadows.length, 1);
        const would = shadows[0]!.would as { acceptanceId: string; revision: number; ok: boolean; notes: string[]; model: string };
        assert.deepEqual([would.acceptanceId, would.revision, would.ok, would.notes], [acceptance.id, 1, false, [NOTE]]);
        assert.equal(shadows[0]!.conversation, id);
      } else if (mode === "observe") {
        assert.equal(verifyInputs.length, 1);
        assert.equal(plan.finalObservations?.length, 1);
        assert.deepEqual(
          [plan.finalObservations![0]!.acceptanceId, plan.finalObservations![0]!.revision, plan.finalObservations![0]!.ok, plan.finalObservations![0]!.notes],
          [acceptance.id, 1, false, [NOTE]],
        );
        assert.equal(view.finalObservations?.length, 1, "finalObservations flows through /api/conversations/:id/tasks to TaskPage");
        assert.deepEqual(view.finalObservations![0]!.notes, [NOTE]);
        assert.deepEqual(studio.runtime.shadows({ key: "plan_final_verify" }), []);
      } else {
        // Missing and malformed verdicts leave acceptance in force and produce no observation.
        assert.equal(verifyInputs.length, 1);
        assert.equal(plan.finalObservations, undefined);
      }
    } finally {
      await gateway.close();
      await studio.close();
    }
  }

  // Direct unit check: verifyFinalDelivery fails open when model is unavailable.
  const emptyModels = { getModel: () => undefined } as unknown as Parameters<typeof verifyFinalDelivery>[0];
  assert.equal(
    await verifyFinalDelivery(emptyModels, { provider: "missing", modelId: "none", thinking: "off" }, {
      goal: "Goal", revision: 1, conclusion: "Conclusion", deliveryText: "Exact accepted reply.", limitations: [], steps: [],
    }),
    undefined,
  );
});

test("T1-07b: plan_final_verify runs asynchronously in a durable background task without blocking the conversation or follow-up turns", async () => {
  const NOTE = "[costs] [backtest] Async verifier caught cost mismatch.";
  let verifyStarted = false;
  let verifyReleased = false;
  let verifyCalls = 0;
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((resolve) => {
    releaseVerify = () => {
      verifyReleased = true;
      resolve();
    };
  });

  const base = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes(FINAL_VERIFY.slice(0, 60))) {
      return call("record_final_verify", { ok: false, notes: [NOTE] });
    }
    if (last.role === "user" && text === "Run async verify check") {
      return call("plan_set", {
        goal: "Verify async post-acceptance check",
        steps: [{ id: "costs", title: "Confirm fee schedule", assignee: { kind: "self" } }],
      });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") {
      return call("write", { path: "costs.md", content: "Confirmed 12 bp round-trip costs." });
    }
    if (last.role === "toolResult" && last.toolName === "write" && !last.isError) {
      const path = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "costs.md";
      return call("plan_deliver", { plan: "p1", step: "costs", status: "delivered", summary: "Confirmed 12 bp.", evidence: [path] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && text.includes("[delivered] costs") && !text.includes('"acceptance"')) {
      return fauxAssistantMessage([
        fauxText("Verified 12 bp costs and accepted the task."),
        fauxToolCall("plan_deliver", {
          plan: "p1",
          revision: 1,
          accept: { conclusion: "Verified 12 bp costs.", limitations: [], delivery: { kind: "answer" } },
        }),
      ], { stopReason: "toolUse" });
    }
    if (last.role === "user" && text === "Follow-up while verifier hangs") {
      return say("Answered follow-up immediately while background verification is still pending.");
    }
    return say("Done.");
  });

  // Wrap completeSimple so ONLY the background FINAL_VERIFY call suspends on verifyGate.
  const origComplete = base.completeSimple.bind(base);
  base.completeSimple = (async (model, context, options) => {
    if (context.systemPrompt?.includes(FINAL_VERIFY.slice(0, 60))) {
      verifyStarted = true;
      verifyCalls += 1;
      await verifyGate;
    }
    return await origComplete(model, context, options);
  }) as typeof base.completeSimple;

  const studio = await openStudio(fixture, base, "final-verify-async", { switches: { plan_final_verify: "observe" } });
  try {
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    const convId = conversationId(id)!;
    const conv = await studio.conversations.conversation(id);

    await studio.conversations.send(id, "Run async verify check");

    // Foreground turn AND harness.waitForIdle MUST finish and Plan MUST be completed BEFORE verifyGate is released!
    await studio.harness.waitForIdle(BG);
    for (const deadline = Date.now() + 15_000; ; await delay(25)) {
      const busy = await studio.conversations.busy(id, BG);
      const entries = (await conv.context(BG)).entries;
      const done = entries.some((entry) => entry.kind === "pi.assistant" && JSON.stringify(entry).includes("Done."));
      if (!busy && done && verifyStarted) break;
      assert.ok(Date.now() < deadline, `Foreground conversation must finish while verifier is still suspended (busy=${busy}, done=${done}, verifyStarted=${verifyStarted})`);
    }
    assert.equal(verifyReleased, false, "foreground conversation completed before the slow verifier returned");
    const liveDuringHang = (await studio.harness.inspect(BG)).tasks.filter((task) => task.record.kind === "raqs.plan-final-verify");
    assert.equal(liveDuringHang.length, 1, "background durable task raqs.plan-final-verify is running independently");
    assert.equal(liveDuringHang[0]!.record.background, true, "raqs.plan-final-verify must be a background durable task");
    const planDuringHang = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    const acceptance = planDuringHang.acceptances?.at(-1);
    assert.ok(acceptance, "root acceptance already committed");
    assert.equal(taskStatus(planDuringHang, true, false, false), "completed");
    assert.equal(planDuringHang.finalObservations, undefined, "background verifier has not resolved yet");

    // A follow-up user turn MUST also complete immediately while the background verifier is still hung!
    await studio.conversations.send(id, "Follow-up while verifier hangs");
    await studio.harness.waitForIdle(BG);
    for (const deadline = Date.now() + 15_000; ; await delay(25)) {
      const busy = await studio.conversations.busy(id, BG);
      const entries = (await conv.context(BG)).entries;
      const replied = entries.some((entry) => entry.kind === "pi.assistant" && JSON.stringify(entry).includes("Answered follow-up immediately"));
      if (!busy && replied) break;
      assert.ok(Date.now() < deadline, "Follow-up turn must complete without waiting on background final verification");
    }
    assert.equal(verifyReleased, false, "follow-up turn finished while verifier was still suspended");

    // Release the background verifier and wait for `raqs.plan-final-verify` to settle cleanly once, deduplicated by acceptanceId.
    releaseVerify();
    for (const deadline = Date.now() + 15_000; ; await delay(25)) {
      const live = (await studio.harness.inspect(BG)).tasks.some((task) => task.record.kind === "raqs.plan-final-verify");
      if (!live) break;
      assert.ok(Date.now() < deadline, "background raqs.plan-final-verify task should finish after release");
    }

    const planAfter = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    assert.equal(verifyCalls, 1, "verifier ran exactly once for the acceptanceId");
    assert.equal(planAfter.finalObservations?.length, 1);
    assert.equal(planAfter.finalObservations![0]!.acceptanceId, acceptance.id);
    assert.deepEqual(planAfter.finalObservations![0]!.notes, [NOTE]);
    assert.equal(planAfter.reviewConcerns, undefined);
    assert.equal(taskStatus(planAfter, true, false, false), "completed");
  } finally {
    releaseVerify();
    await studio.close();
  }
});

test("T1-07c: delayed plan_final_verify evaluates the frozen acceptance snapshot and bills the original request root even after a new turn and Plan revision", async () => {
  const NOTE = "[r1_costs] Checked strictly against frozen r1 snapshot.";
  let capturedPrompt = "";
  let releaseVerify!: () => void;
  let verifyEntered!: () => void;
  const entered = new Promise<void>((resolve) => { verifyEntered = resolve; });
  const gate = new Promise<void>((resolve) => { releaseVerify = resolve; });

  const base = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes(FINAL_VERIFY.slice(0, 60))) {
      capturedPrompt = text;
      return call("record_final_verify", { ok: false, notes: [NOTE] });
    }
    if (last.role === "user" && text === "Run r1 study") {
      return call("plan_set", {
        goal: "FROZEN_R1_GOAL_ONLY",
        steps: [{ id: "r1_costs", title: "Confirm r1 12bp fee schedule", assignee: { kind: "self" } }],
      });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set" && text.includes("FROZEN_R1_GOAL_ONLY")) {
      return call("write", { path: "r1-costs.md", content: "R1_LEDGER_12BP" });
    }
    if (last.role === "toolResult" && last.toolName === "write" && !last.isError) {
      const path = /"workspace_path":"([^"]+)"/.exec(text)?.[1] ?? "r1-costs.md";
      return call("plan_deliver", { plan: "p1", step: "r1_costs", status: "delivered", summary: "R1_STEP_SUMMARY_12BP", evidence: [path] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && text.includes("[delivered] r1_costs") && !text.includes('"acceptance"')) {
      return fauxAssistantMessage([
        fauxText("R1_ANSWER_ACCEPTED_12BP"),
        fauxToolCall("plan_deliver", {
          plan: "p1",
          revision: 1,
          accept: { conclusion: "R1_CONCLUSION_12BP", limitations: [], delivery: { kind: "answer" } },
        }),
      ], { stopReason: "toolUse" });
    }
    if (last.role === "user" && text === "Revise plan to r2 on a new turn") {
      return call("plan_set", {
        plan: "p1",
        goal: "MUTATED_R2_GOAL_MUST_NOT_LEAK",
        why: "User asked to expand to a different r2 scope after r1 acceptance",
        restart: ["r1_costs"],
        steps: [
          { id: "r1_costs", title: "MUTATED_R2_COSTS_MUST_NOT_LEAK", assignee: { kind: "self" } },
          { id: "r2_macro", title: "MUTATED_R2_STEP_MUST_NOT_LEAK", assignee: { kind: "self" } },
        ],
      });
    }
    return say("Done.");
  });

  const origComplete = base.completeSimple.bind(base);
  base.completeSimple = (async (model, context, options) => {
    if (context.systemPrompt?.includes(FINAL_VERIFY.slice(0, 60))) {
      verifyEntered();
      await gate;
    }
    return await origComplete(model, context, options);
  }) as typeof base.completeSimple;

  const studio = await openStudio(fixture, base, "final-verify-delayed-snapshot", { switches: { plan_final_verify: "shadow" } });
  const admittedCalls: { request_root: string; purpose: string }[] = [];
  const origAdmit = studio.engine.admitModelCall.bind(studio.engine);
  studio.engine.admitModelCall = (async (admission, limits) => {
    admittedCalls.push({ request_root: admission.request_root, purpose: admission.purpose });
    return await origAdmit(admission, limits);
  }) as typeof studio.engine.admitModelCall;
  try {
    studio.settings.setModelLimits({});
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    const convId = conversationId(id)!;

    // 1. Turn 1 commits r1 acceptance and enqueues background raqs.plan-final-verify with frozen snapshot.
    await studio.conversations.send(id, "Run r1 study");
    await studio.harness.waitForIdle(BG);
    await entered;
    const r1Root = (await factSite(studio.harness, convId, BG)).root;
    const r1Plan = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    const r1Acceptance = r1Plan.acceptances!.at(-1)!;
    assert.equal(r1Acceptance.revision, 1);

    // 2. Verify the queued Pi Durable task input already froze r1's snapshot, then mutate TurnDoc.root + Plan r2 + switch!
    const liveTask = (await studio.harness.inspect(BG)).tasks.find((task) => task.record.kind === "raqs.plan-final-verify");
    assert.ok(liveTask, "raqs.plan-final-verify task must be live while delayed");
    const frozenJob = liveTask.record.input as { mode: string; site: { root: string }; input: { goal: string; revision: number } };
    assert.deepEqual([frozenJob.mode, frozenJob.site.root, frozenJob.input.goal, frozenJob.input.revision], ["shadow", r1Root, "FROZEN_R1_GOAL_ONLY", 1]);

    studio.runtime.set({ plan_final_verify: "off" }, { actor: "test", reason: "flip switch while delayed verifier is pending", expected: 0 });
    await studio.conversations.send(id, "Revise plan to r2 on a new turn");
    await studio.harness.waitForIdle(BG);
    // Allow any asynchronous turn-end guard follow-up on Turn 2 to finish before snapshotting Turn 2's budget.
    await delay(100);
    await studio.harness.waitForIdle(BG);
    const r2Root = (await factSite(studio.harness, convId, BG)).root;
    assert.notEqual(r2Root, r1Root, "new user turn must have a distinct request root");
    const r2Plan = (await studio.harness.snapshot(PlanDoc, convId, BG))!.plans.p1!;
    assert.equal(r2Plan.revision, 2, "plan was revised to r2 while r1 verifier was still delayed");
    assert.equal(r2Plan.goal, "MUTATED_R2_GOAL_MUST_NOT_LEAK");

    const r1BudgetBefore = (await studio.engine.modelBudgetStatus(r1Root)).calls;
    const r2BudgetBefore = (await studio.engine.modelBudgetStatus(r2Root)).calls;

    // 3. Release delayed FinalVerify and drain it.
    releaseVerify();
    for (const deadline = Date.now() + 15_000; ; await delay(25)) {
      const live = (await studio.harness.inspect(BG)).tasks.some((task) => task.record.kind === "raqs.plan-final-verify");
      if (!live) break;
      assert.ok(Date.now() < deadline, "delayed raqs.plan-final-verify should finish");
    }

    // 4. Verify ZERO bleed from r2 or Turn 2: prompt has ONLY r1 snapshot, shadow root === r1Root, verifier billed ONLY r1Root!
    assert.match(capturedPrompt, /FROZEN_R1_GOAL_ONLY/);
    assert.match(capturedPrompt, /R1_STEP_SUMMARY_12BP/);
    assert.match(capturedPrompt, /R1_CONCLUSION_12BP/);
    assert.doesNotMatch(capturedPrompt, /MUTATED_R2_GOAL_MUST_NOT_LEAK/);
    assert.doesNotMatch(capturedPrompt, /MUTATED_R2_STEP_MUST_NOT_LEAK/);

    const shadows = studio.runtime.shadows({ key: "plan_final_verify" });
    assert.equal(shadows.length, 1);
    assert.equal(shadows[0]!.root, r1Root, "shadow record must stay attributed to original r1 request root");
    assert.notEqual(shadows[0]!.root, r2Root);
    assert.equal((shadows[0]!.would as { acceptanceId: string; revision: number }).acceptanceId, r1Acceptance.id);
    assert.equal((shadows[0]!.would as { acceptanceId: string; revision: number }).revision, 1);

    const verifyAdmissions = admittedCalls.filter((item) => item.purpose === "plan_final_verify");
    assert.deepEqual(verifyAdmissions, [{ request_root: r1Root, purpose: "plan_final_verify" }], "plan_final_verify admission must strictly bill r1Root");
    const r1BudgetAfter = (await studio.engine.modelBudgetStatus(r1Root)).calls;
    const r2BudgetAfter = (await studio.engine.modelBudgetStatus(r2Root)).calls;
    assert.equal(r2BudgetAfter, r2BudgetBefore, "delayed r1 verifier must never charge Turn 2's request budget");
    assert.ok(r1BudgetAfter >= r1BudgetBefore, "r1 budget holds the verifier charge");
  } finally {
    studio.engine.admitModelCall = origAdmit;
    releaseVerify();
    await studio.close();
  }
});

test("CX-RA-14: malformed/conflicting review verdicts resolve as invalid_verdict (never passed), and step-scoped concerns preserve scope across renames, replacements, deletions, partial edits, and explicit resolve_review", async () => {
  const flaw = "[compare] Missing transaction cost assumption.";
  const revisedCompare = COMPARE.map((step) =>
    step.id === "compare" ? { ...step, deliverable: "Net Sharpe after 20 bps per transaction including full cost attribution." } : step,
  );
  const pureRename = COMPARE.map((step) => (step.id === "compare" ? { ...step, id: "net" } : step));
  const revisedRename = revisedCompare.map((step) => (step.id === "compare" ? { ...step, id: "net" } : step));

  // 1. Round-1 invalid verdict must fail-open as unavailable (invalid_verdict) and NEVER fabricate a blocker.
  {
    const { models } = scenario(() => call("record_review", { ok: false, issues: [] }), COMPARE, COMPARE);
    const studio = await openStudio(fixture, models, "cx14-r1-invalid");
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewStatus?.state, "unavailable");
      assert.equal(plan.reviewStatus.state === "unavailable" ? plan.reviewStatus.reason : undefined, "invalid_verdict");
      assert.equal(plan.reviewConcerns, undefined);
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"));
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"));
    } finally {
      await studio.close();
    }
  }

  // 2. Round-2 contradictory / empty / blank / multi-call verdicts must NEVER clear round-1 concerns into `passed`.
  const badRound2Cases = [
    ["reject-empty", () => call("record_review", { ok: false, issues: [] })],
    ["reject-blank", () => call("record_review", { ok: false, issues: ["   "] })],
    ["pass-concern", () => call("record_review", { ok: true, issues: [flaw] })],
    [
      "multi-call",
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("record_review", { ok: true, issues: [] }),
            fauxToolCall("record_review", { ok: false, issues: [flaw] }),
          ],
          { stopReason: "toolUse" },
        ),
    ],
  ] as const;
  for (const [label, round2Verdict] of badRound2Cases) {
    const { models, seen } = scenario(
      (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: [flaw] }) : round2Verdict()),
      COMPARE,
      COMPARE,
    );
    const studio = await openStudio(fixture, models, `cx14-${label}`);
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      assert.equal(seen.reviews.length, 2, label);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewStatus?.state, "unavailable", label);
      assert.equal(plan.reviewStatus.state === "unavailable" ? plan.reviewStatus.reason : undefined, "invalid_verdict", label);
      assert.equal(plan.reviewConcerns?.[0]?.scope, "step", label);
      assert.deepEqual(plan.reviewConcerns?.[0]?.steps, ["compare"], label);
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), `${label}: unrelated data stays allowed`);
      assert.throws(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), /unresolved Planner review concerns/, `${label}: compare stays blocked`);
      assert.match(renderPlan(plan), /Plan review unavailable \(invalid_verdict/, label);
    } finally {
      await studio.close();
    }
  }

  // 3. Same-ID content edit, pure rename (same executionContract), and edited rename without contract match:
  //    unrelated `data` MUST stay allowed; same-ID and exact pure-rename remain step-gated; edited+renamed without
  //    explicit successor identity does NOT guess, retaining originalSteps/missingTargets on the plan for resolution.
  for (const [label, secondProposal, expectedSteps, expectSecondBlocked] of [
    ["revised-same-id", revisedCompare, ["compare"], true],
    ["pure-rename", pureRename, ["net"], true],
    ["revised-rename-unmapped", revisedRename, [], false],
  ] as const) {
    const { models } = scenario(
      (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: [flaw] }) : say("review unavailable")),
      COMPARE,
      [...secondProposal],
    );
    const studio = await openStudio(fixture, models, `cx14-${label}`);
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewStatus?.state, "unavailable", label);
      assert.equal(plan.reviewConcerns?.[0]?.scope, "step", label);
      assert.deepEqual(plan.reviewConcerns?.[0]?.steps, [...expectedSteps], label);
      assert.deepEqual(plan.reviewConcerns?.[0]?.originalSteps, ["compare"], label);
      if (label !== "revised-same-id") {
        assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["compare"], label);
      }
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), `${label}: data must NOT be globally blocked`);
      if (expectSecondBlocked) {
        assert.throws(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), /unresolved Planner review concerns/, `${label}: target/pure-rename remains blocked`);
      } else {
        assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), `${label}: unmapped edited rename does not guess`);
        assert.match(renderPlan(plan), /original target compare no longer in plan/, label);
      }
    } finally {
      await studio.close();
    }
  }

  // 4. Multi-step partial change: surviving flagged step stays blocked, pure-renamed flagged step rebinds, unrelated data stays allowed.
  {
    const three: JsonObject[] = [
      ...COMPARE,
      { id: "extra", title: "Extra check", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
    ];
    const partialRenamed: JsonObject[] = [
      COMPARE[0]!,
      COMPARE[1]!,
      { id: "extra_v2", title: "Extra check v2", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
    ];
    const { models } = scenario(
      (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: ["[compare] [extra] Need net-of-cost consistency."] }) : say("timeout")),
      three,
      partialRenamed,
    );
    const studio = await openStudio(fixture, models, "cx14-partial-multi");
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewConcerns?.[0]?.scope, "step");
      assert.deepEqual(plan.reviewConcerns?.[0]?.steps, ["compare", "extra_v2"]);
      assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["extra"]);
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), "unrelated data stays allowed");
      assert.throws(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), /unresolved Planner review concerns/);
      assert.throws(() => requirePlanAdmission(plan, plan.steps[2]!, "auto"), /unresolved Planner review concerns/);
    } finally {
      await studio.close();
    }
  }

  // 5. Pure deletion of flagged step (no replacement step added): surviving unrelated steps remain allowed, concern stays recorded (NOT widened to global).
  {
    const three: JsonObject[] = [
      ...COMPARE,
      { id: "extra", title: "Extra check", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
    ];
    const { models } = scenario(
      (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: ["[extra] Unnecessary branch."] }) : say("timeout")),
      three,
      COMPARE,
    );
    const studio = await openStudio(fixture, models, "cx14-deleted-target");
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewConcerns?.[0]?.scope, "step");
      assert.deepEqual(plan.reviewConcerns?.[0]?.steps, []);
      assert.deepEqual(plan.reviewConcerns?.[0]?.originalSteps, ["extra"]);
      assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["extra"]);
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"), "data stays allowed when deleted target had no replacement");
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"), "compare stays allowed when deleted target had no replacement");
    } finally {
      await studio.close();
    }
  }

  // 6. Truly global concern blocks ALL steps; explicit plan_set(resolve_review) clears it without touching mandatoryReview.
  {
    const models = scriptedModels(
      ({ messages, last, text }) => {
        const system = systemText(messages);
        if (system.includes(PLAN_REVIEW.slice(0, 60))) {
          return messages.some((m) => typeof m.content === "string" && m.content.includes("20 bps"))
            ? say("unavailable")
            : call("record_review", { ok: false, issues: ["Missing transaction cost assumption."] });
        }
        if (system.includes("You plan work for the agent that called you")) {
          if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: COMPARE, rationale: "Initial." });
          if (last.role === "toolResult" && last.isError) return call("plan_propose", { goal: GOAL, steps: revisedCompare, rationale: "Added 20 bps." });
          return say("Done.");
        }
        if (last.role === "user" && text === "Make global concern plan") return call("plan_make", { goal: GOAL, request: ASKED });
        if (last.role === "user" && text === "Resolve concern") {
          return call("plan_set", {
            plan: "p1",
            why: "Transaction cost is pinned at 20 bps in compare.",
            goal: GOAL,
            steps: revisedCompare,
            resolve_review: [{ concern: 1, why: "Confirmed 20 bps net-of-cost protocol." }],
          });
        }
        return say("Recorded.");
      },
      { reviewsPlans: true },
    );
    const studio = await openStudio(fixture, models, "cx14-global-resolve");
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      const owner = conversationId(id)!;
      await studio.conversations.send(id, "Make global concern plan");
      await studio.harness.waitForIdle(BG);
      const before = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
      assert.equal(before.reviewConcerns?.[0]?.scope, "plan");
      assert.deepEqual(before.reviewConcerns?.[0]?.steps, []);
      assert.throws(() => requirePlanAdmission(before, before.steps[0]!, "auto"), /unresolved Planner review concerns/);
      assert.throws(() => requirePlanAdmission(before, before.steps[1]!, "auto"), /unresolved Planner review concerns/);
      await studio.conversations.send(id, "Resolve concern");
      await studio.harness.waitForIdle(BG);
      const after = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
      assert.equal(after.reviewConcerns, undefined);
      assert.doesNotThrow(() => requirePlanAdmission(after, after.steps[0]!, "auto"));
      assert.doesNotThrow(() => requirePlanAdmission(after, after.steps[1]!, "auto"));
      // Mandatory review gate remains strictly fail-closed even after advisory concern is resolved.
      after.mandatoryReview = { required: true, reviewer: "independent-auditor", state: "pending", revision: after.revision, at: Date.now() };
      assert.throws(() => requirePlanAdmission(after, after.steps[0]!, "auto"), /blocked by mandatory review gate/);
    } finally {
      await studio.close();
    }
  }

  // 7. CX-RA-14b: pure rename + unrelated newly added sibling (both orders), ambiguous edited rename + sibling,
  //    two distinct local concerns, delete-then-restore, and restart/serialization durability.
  {
    const glossary: JsonObject = {
      id: "glossary",
      title: "List the public ticker abbreviations",
      assignee: { kind: "self" },
      deliverable: "A glossary of abbreviations. No study or measurements.",
    };
    const renamedNet = COMPARE.map((step) => (step.id === "compare" ? { ...step, id: "net" } : step));
    for (const [label, secondProposal] of [
      ["rename-extra", [...renamedNet, glossary]],
      ["rename-extra-reverse", [glossary, ...renamedNet]],
    ] as const) {
      const { models } = scenario(
        (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: [flaw] }) : say("unavailable")),
        COMPARE,
        [...secondProposal],
      );
      const studio = await openStudio(fixture, models, `cx14b-${label}`);
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        await studio.conversations.send(id, ASKED);
        await studio.harness.waitForIdle(BG);
        const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
        assert.equal(plan.reviewConcerns?.[0]?.scope, "step", label);
        assert.deepEqual(plan.reviewConcerns?.[0]?.steps, ["net"], `${label}: only exact pure-rename net is gated, never glossary`);
        assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["compare"], label);
        for (const step of plan.steps) {
          if (step.id === "net") {
            assert.throws(() => requirePlanAdmission(plan, step, "auto"), /unresolved Planner review concerns/, `${label}: net blocked`);
          } else {
            assert.doesNotThrow(() => requirePlanAdmission(plan, step, "auto"), `${label}: ${step.id} must stay allowed`);
          }
        }
      } finally {
        await studio.close();
      }
    }

    // Removing flagged `compare` and adding 1 OR 2 unrelated steps (`removed-extra` / `removed-two`) must NOT guess
    // that the unrelated step is a replacement; both stay admissible while original concern + missingTargets stay recorded.
    const listing: JsonObject = { ...glossary, id: "listing", title: "Print public exchange abbreviations" };
    for (const [label, secondProposal] of [
      ["removed-extra", [COMPARE[0]!, glossary]],
      ["removed-two", [COMPARE[0]!, glossary, listing]],
    ] as const) {
      const { models } = scenario(
        (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: [flaw] }) : say("unavailable")),
        COMPARE,
        [...secondProposal],
      );
      const studio = await openStudio(fixture, models, `cx14b-${label}`);
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        await studio.conversations.send(id, ASKED);
        await studio.harness.waitForIdle(BG);
        const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
        assert.equal(plan.reviewConcerns?.[0]?.scope, "step", label);
        assert.deepEqual(plan.reviewConcerns?.[0]?.steps, [], `${label}: must not guess unrelated new step as successor`);
        assert.deepEqual(plan.reviewConcerns?.[0]?.originalSteps, ["compare"], label);
        assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["compare"], label);
        for (const step of plan.steps) {
          assert.doesNotThrow(() => requirePlanAdmission(plan, step, "auto"), `${label}: ${step.id} stays allowed`);
        }
      } finally {
        await studio.close();
      }
    }

    // Ambiguous edited rename + unrelated sibling: neither glossary nor unconfirmed mapping broadcasts to all added steps,
    // while original concern + missingTargets remain on plan.reviewConcerns for explicit coordinator resolution.
    const editedNet = revisedCompare.map((step) => (step.id === "compare" ? { ...step, id: "net" } : step));
    {
      const { models } = scenario(
        (_input, count) => (count === 1 ? call("record_review", { ok: false, issues: [flaw] }) : say("unavailable")),
        COMPARE,
        [...editedNet, glossary],
      );
      const studio = await openStudio(fixture, models, "cx14b-ambiguous-multi-add");
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        await studio.conversations.send(id, ASKED);
        await studio.harness.waitForIdle(BG);
        const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
        assert.equal(plan.reviewConcerns?.[0]?.scope, "step");
        assert.deepEqual(plan.reviewConcerns?.[0]?.steps, [], "ambiguous multi-add must not blindly blame unrelated glossary");
        assert.deepEqual(plan.reviewConcerns?.[0]?.originalSteps, ["compare"]);
        assert.deepEqual(plan.reviewConcerns?.[0]?.missingTargets, ["compare"]);
        for (const step of plan.steps) {
          assert.doesNotThrow(() => requirePlanAdmission(plan, step, "auto"), `ambiguous multi-add leaves ${step.id} unblocked while preserving concern`);
        }
        assert.match(renderPlan(plan), /original target compare no longer in plan/);
      } finally {
        await studio.close();
      }
    }

    // Two independent local concerns + delete-then-restore via plan_set re-attaches original concern cleanly.
    {
      const three: JsonObject[] = [
        ...COMPARE,
        { id: "extra", title: "Extra check", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
      ];
      const models = scriptedModels(
        ({ messages, last, text }) => {
          const system = systemText(messages);
          if (system.includes(PLAN_REVIEW.slice(0, 60))) {
            return messages.some((m) => typeof m.content === "string" && m.content.includes("net:"))
              ? say("unavailable")
              : call("record_review", { ok: false, issues: ["[compare] Missing cost.", "[extra] Missing horizon."] });
          }
          if (system.includes("You plan work for the agent that called you")) {
            if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: three, rationale: "Initial 3 steps." });
            if (last.role === "toolResult" && last.isError) {
              return call("plan_propose", {
                goal: GOAL,
                steps: [COMPARE[0]!, { ...COMPARE[1]!, id: "net" }, three[2]!, glossary],
                rationale: "Renamed compare to net and added glossary.",
              });
            }
            return say("Done.");
          }
          if (last.role === "user" && text === "Make two-concern plan") return call("plan_make", { goal: GOAL, request: ASKED });
          if (last.role === "user" && text === "Delete extra") {
            return call("plan_set", { plan: "p1", why: "Drop extra temporarily", goal: GOAL, steps: [COMPARE[0]!, { ...COMPARE[1]!, id: "net" }, glossary] });
          }
          if (last.role === "user" && text === "Restore extra") {
            return call("plan_set", { plan: "p1", why: "Restore extra branch", goal: GOAL, steps: [COMPARE[0]!, { ...COMPARE[1]!, id: "net" }, three[2]!, glossary] });
          }
          return say("Recorded.");
        },
        { reviewsPlans: true },
      );
      const studio = await openStudio(fixture, models, "cx14b-two-concerns-restore");
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        const owner = conversationId(id)!;
        await studio.conversations.send(id, "Make two-concern plan");
        await studio.harness.waitForIdle(BG);
        const p1 = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.deepEqual(p1.reviewConcerns?.map((c) => c.steps), [["net"], ["extra"]]);
        assert.doesNotThrow(() => requirePlanAdmission(p1, p1.steps.find((s) => s.id === "data")!, "auto"));
        assert.doesNotThrow(() => requirePlanAdmission(p1, p1.steps.find((s) => s.id === "glossary")!, "auto"));
        assert.throws(() => requirePlanAdmission(p1, p1.steps.find((s) => s.id === "net")!, "auto"), /Missing cost/);
        assert.throws(() => requirePlanAdmission(p1, p1.steps.find((s) => s.id === "extra")!, "auto"), /Missing horizon/);

        // Delete extra -> extra concern keeps missingTargets=['extra'], steps=[], does not block data/glossary.
        await studio.conversations.send(id, "Delete extra");
        await studio.harness.waitForIdle(BG);
        const p2 = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.deepEqual(p2.reviewConcerns?.find((c) => c.text.includes("[extra]"))?.steps, []);
        assert.deepEqual(p2.reviewConcerns?.find((c) => c.text.includes("[extra]"))?.missingTargets, ["extra"]);
        assert.doesNotThrow(() => requirePlanAdmission(p2, p2.steps.find((s) => s.id === "glossary")!, "auto"));

        // Restore extra -> original [extra] concern re-attaches automatically!
        await studio.conversations.send(id, "Restore extra");
        await studio.harness.waitForIdle(BG);
        const p3 = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.deepEqual(p3.reviewConcerns?.find((c) => c.text.includes("[extra]"))?.steps, ["extra"]);
        assert.equal(p3.reviewConcerns?.find((c) => c.text.includes("[extra]"))?.missingTargets, undefined);
        assert.throws(() => requirePlanAdmission(p3, p3.steps.find((s) => s.id === "extra")!, "auto"), /Missing horizon/);

        // Round-trip JSON persistence (restart durability) preserves scope/steps/originalSteps/missingTargets verbatim.
        const persisted = JSON.parse(JSON.stringify(p3)) as typeof p3;
        assert.deepEqual(persisted.reviewConcerns, p3.reviewConcerns);
      } finally {
        await studio.close();
      }
    }

    // 8. MCA-RA-P1-1: orphaned step concern (scope="step", steps=[], missingTargets=["extra"]) MUST be cleared when a
    //    subsequent full-plan plan_make passes independent review, keeping reviewStatus="passed" consistent with reviewConcerns=undefined.
    {
      const three: JsonObject[] = [
        ...COMPARE,
        { id: "extra", title: "Extra check", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
      ];
      let reviewCall = 0;
      const models = scriptedModels(
        ({ messages, last, text }) => {
          const system = systemText(messages);
          if (system.includes(PLAN_REVIEW.slice(0, 60))) {
            reviewCall += 1;
            if (reviewCall === 1) return call("record_review", { ok: false, issues: ["[extra] Unnecessary branch."] });
            if (reviewCall === 2) return say("timeout");
            return call("record_review", { ok: true, issues: [] });
          }
          if (system.includes("You plan work for the agent that called you")) {
            if (last.role === "user" && text.includes("Replan cleanly")) {
              return call("plan_propose", { goal: GOAL, steps: COMPARE, rationale: "Clean two-step plan." });
            }
            if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: three, rationale: "Initial 3 steps." });
            if (last.role === "toolResult" && last.isError) {
              return call("plan_propose", { goal: GOAL, steps: COMPARE, rationale: "Removed extra branch." });
            }
            return say("Done.");
          }
          if (last.role === "user" && text === "Make orphaned plan") return call("plan_make", { goal: GOAL, request: ASKED });
          if (last.role === "user" && text === "Replan and pass review") {
            return call("plan_make", { plan: "p1", goal: GOAL, request: "Replan cleanly with data and compare.", happened: "Re-review clean plan." });
          }
          return say("Recorded.");
        },
        { reviewsPlans: true },
      );
      const studio = await openStudio(fixture, models, "mca-ra-p1-1-orphan-replan-pass");
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        const owner = conversationId(id)!;
        await studio.conversations.send(id, "Make orphaned plan");
        await studio.harness.waitForIdle(BG);
        const before = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.equal(before.reviewConcerns?.length, 1);
        assert.deepEqual(before.reviewConcerns?.[0]?.steps, []);
        assert.deepEqual(before.reviewConcerns?.[0]?.missingTargets, ["extra"]);

        await studio.conversations.send(id, "Replan and pass review");
        await studio.harness.waitForIdle(BG);
        const after = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.equal(after.reviewStatus?.state, "passed");
        assert.equal(after.reviewConcerns, undefined, "passing full-plan re-review must clear orphaned step concern");
      } finally {
        await studio.close();
      }
    }
  }
});

test("CX-RA-15: shadow plan_review stays strictly observe-only and NEVER clears active/orphaned concerns or mutates official reviewStatus", async () => {
  const three: JsonObject[] = [
    ...COMPARE,
    { id: "extra", title: "Extra check", depends_on: ["data"], assignee: { kind: "self" }, deliverable: "Extra note" },
  ];
  const modes = [
    ["on-pass", "on", () => call("record_review", { ok: true, issues: [] })],
    ["off", "off", () => call("record_review", { ok: true, issues: [] })],
    ["shadow-pass", "shadow", () => call("record_review", { ok: true, issues: [] })],
    ["shadow-concerns", "shadow", () => call("record_review", { ok: false, issues: ["[compare] Shadow-only objection."] })],
    ["shadow-unavailable", "shadow", () => say("shadow reviewer unavailable")],
  ] as const;

  for (const kind of ["active", "orphaned"] as const) {
    const firstSteps = kind === "active" ? COMPARE : three;
    const firstIssue = kind === "active" ? "[compare] Missing transaction cost assumption." : "[extra] Unnecessary branch.";
    // Each mode uses its own isolated Studio root directory and scriptedModels instance; run the 5 modes concurrently.
    await Promise.all(modes.map(async ([label, nextMode, secondVerdict]) => {
      let reviewCall = 0;
      const models = scriptedModels(
        ({ messages, last, text }) => {
          const system = systemText(messages);
          if (system.includes(PLAN_REVIEW.slice(0, 60))) {
            reviewCall += 1;
            if (reviewCall === 1) return call("record_review", { ok: false, issues: [firstIssue] });
            if (reviewCall === 2) return say("round-2 timeout");
            return secondVerdict();
          }
          if (system.includes("You plan work for the agent that called you")) {
            if (last.role === "user" && text.includes("Replan cleanly")) {
              return call("plan_propose", { goal: GOAL, steps: COMPARE, rationale: "Second plan pass." });
            }
            if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: firstSteps, rationale: "Initial plan." });
            if (last.role === "toolResult" && last.isError) {
              return call("plan_propose", { goal: GOAL, steps: COMPARE, rationale: "Revised after round-1 concern." });
            }
            return say("Done.");
          }
          if (last.role === "user" && text === "Make plan") return call("plan_make", { goal: GOAL, request: ASKED });
          if (last.role === "user" && text === "Replan now") {
            return call("plan_make", { plan: "p1", goal: GOAL, request: "Replan cleanly with data and compare.", happened: "Follow-up replan." });
          }
          return say("Recorded.");
        },
        { reviewsPlans: true },
      );
      const studio = await openStudio(fixture, models, `cx15-${kind}-${label}`);
      try {
        const { id } = await studio.conversations.create(undefined, { autoTitle: false });
        const owner = conversationId(id)!;
        await studio.conversations.send(id, "Make plan");
        await studio.harness.waitForIdle(BG);
        const before = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        assert.equal(before.reviewConcerns?.length, 1, `${kind}/${label}: seeded 1 official concern`);
        assert.equal(before.reviewStatus?.state, "unavailable", `${kind}/${label}: seeded official unavailable`);

        studio.runtime.set(
          { plan_review: nextMode },
          { actor: "test", reason: `switch plan_review to ${nextMode}`, expected: studio.runtime.state().revision },
        );
        await studio.conversations.send(id, "Replan now");
        await studio.harness.waitForIdle(BG);
        const after = (await studio.harness.snapshot(PlanDoc, owner, BG))!.plans.p1!;
        const compareStep = after.steps.find((s) => s.id === "compare")!;

        if (label === "on-pass") {
          assert.equal(after.reviewConcerns, undefined, `${kind}/${label}: official on-pass clears concern`);
          assert.equal(after.reviewStatus?.state, "passed", `${kind}/${label}: official on-pass sets passed`);
          assert.doesNotThrow(() => requirePlanAdmission(after, compareStep, "auto"));
        } else {
          assert.equal(after.reviewConcerns?.length, 1, `${kind}/${label}: official concern MUST persist`);
          assert.equal(after.reviewConcerns?.[0]?.text, firstIssue, `${kind}/${label}: exact official concern text preserved`);
          if (kind === "active") {
            assert.throws(() => requirePlanAdmission(after, compareStep, "auto"), /unresolved Planner review concerns/, `${kind}/${label}: compare MUST remain blocked`);
          }
          if (nextMode === "shadow") {
            // Shadow MUST NEVER overwrite official reviewStatus with passed/concerns/new unavailable detail!
            assert.deepEqual(after.reviewStatus, before.reviewStatus, `${kind}/${label}: shadow must not pollute official reviewStatus`);
            const shadows = studio.runtime.shadows({ key: "plan_review" });
            assert.equal(shadows.length, label === "shadow-unavailable" ? 0 : 1, `${kind}/${label}: shadow audit channel recorded`);
          } else {
            assert.equal(after.reviewStatus, undefined, `${kind}/${label}: off clears stale reviewStatus`);
          }
          // Round-trip persistence check
          const persisted = JSON.parse(JSON.stringify(after)) as typeof after;
          assert.deepEqual(persisted.reviewConcerns, after.reviewConcerns);
          assert.deepEqual(persisted.reviewStatus, after.reviewStatus);
        }
      } finally {
        await studio.close();
      }
    }));
  }

  // Negative control: clean plan with NO prior concerns created under shadow has 0 official concerns and undefined reviewStatus.
  {
    const { models } = scenario(() => call("record_review", { ok: false, issues: ["[compare] Shadow-only warning."] }), COMPARE, COMPARE);
    const studio = await openStudio(fixture, models, "cx15-clean-shadow", { switches: { plan_review: "shadow" } });
    try {
      const { id } = await studio.conversations.create(undefined, { autoTitle: false });
      await studio.conversations.send(id, ASKED);
      await studio.harness.waitForIdle(BG);
      const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
      assert.equal(plan.reviewConcerns, undefined);
      assert.equal(plan.reviewStatus, undefined, "shadow must not stamp official reviewStatus onto a clean plan");
      assert.equal(studio.runtime.shadows({ key: "plan_review" }).length, 1);
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[0]!, "auto"));
      assert.doesNotThrow(() => requirePlanAdmission(plan, plan.steps[1]!, "auto"));
    } finally {
      await studio.close();
    }
  }
});
