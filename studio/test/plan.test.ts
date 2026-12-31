// Plan semantics as pure functions: revisions, stale closure, deliveries and dependencies.

import assert from "node:assert/strict";
import { test } from "node:test";
import { adoptedItems, cancelStepInPlan, stepInputsReady, deliver, openPlans, unfoundHandles, unfoundReasons, outstanding, type Plan, type PlanBody, PlanDoc, planOf, type Plans, renderPlans, revise } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { TeamDoc } from "../src/team/team.ts";

const empty: PlanBody = { revision: 0, steps: [], goal: "" };

function planned(): PlanBody {
  return revise(empty, "Research", [
    { id: "data", title: "Inspect data" },
    { id: "factor", title: "Factor diagnostics", depends_on: ["data"] },
    { id: "trade", title: "Costed backtest", depends_on: ["factor"] },
    { id: "notes", title: "Read the broker note" },
  ]).plan;
}

test("a dependency is released only by a delivery with evidence", () => {
  const plan = planned();
  assert.throws(() => deliver(plan, "factor", "delivered", "too early", ["art-1"]), /Deliver data before factor/);
  assert.throws(() => deliver(plan, "data", "delivered", "no evidence", []), /cites the evidence/);
  deliver(plan, "data", "delivered", "Coverage checked", ["data-1"]);
  deliver(plan, "factor", "partial", "IC measured on part of the window", ["art-1"]);
  assert.equal(plan.steps.find((step) => step.id === "factor")!.status, "partial");
  deliver(plan, "trade", "blocked", "Costs unknown", []);
  assert.deepEqual(outstanding(plan).map((step) => step.id), ["notes"], "blocked steps are not outstanding");
});

test("step cancellation follows required inputs and reopening restores only the affected work", () => {
  const steps = [
    { id: "source", title: "Cost table", produces: [{ id: "fee", description: "Approved fees" }] },
    { id: "audit", title: "Costed audit", inputs: { deliveries: [{ step: "source", item: "fee", required: true, acceptance: "Approved fees" }] } },
    { id: "summary", title: "Summary", inputs: { deliveries: [{ step: "source", item: "fee", required: false, acceptance: "Approved fees" }] } },
    { id: "check", title: "Check the audit", depends_on: ["audit"] },
  ];
  const plan: Plan = { id: "p1", state: "active", ...revise(empty, "Check fees", steps).plan };
  assert.deepEqual(cancelStepInPlan(plan, "source"), ["source", "audit", "check"]);
  assert.deepEqual(plan.steps.map(step => step.status), ["blocked", "blocked", "pending", "blocked"]);
  assert.throws(() => deliver(plan, "source", "delivered", "Late source", ["res-441"]), /blocked by cancelled step source/);
  assert.deepEqual(cancelStepInPlan(plan, "source"), []);
  const reopened = revise(plan, plan.goal, steps, ["source"]);
  assert.deepEqual(reopened.plan.steps.map(step => [step.status, step.revision]), [["pending", 2], ["pending", 2], ["pending", 1], ["pending", 2]]);
  assert.deepEqual(reopened.invalidated, ["source", "audit", "check"]);
});

test("a revision keeps unchanged work, restarts changed steps and marks their dependants stale", () => {
  const plan = planned();
  deliver(plan, "data", "delivered", "Coverage checked", ["data-1"]);
  deliver(plan, "factor", "delivered", "IC measured", ["art-1"]);
  deliver(plan, "notes", "delivered", "Read", ["res-1"]);
  const { plan: next, invalidated } = revise(plan, "", [
    { id: "data", title: "Inspect data and industry attributes", deliverable: "Coverage and industry attributes" },
    { id: "factor", title: "Factor diagnostics", depends_on: ["data"] },
    { id: "trade", title: "Costed backtest", depends_on: ["factor"] },
    { id: "notes", title: "Read the broker note" },
  ]);
  const status = Object.fromEntries(next.steps.map((step) => [step.id, [step.status, step.revision]]));
  assert.deepEqual(status, {
    data: ["pending", 2],
    factor: ["stale", 2],
    trade: ["pending", 1],
    notes: ["delivered", 1],
  });
  assert.equal(next.goal, "Research", "an empty goal keeps the current goal");
  assert.deepEqual(invalidated.sort(), ["data", "factor", "trade"]);
});

test("a step records who does it, what goes along, what it hands back and when to check back; a changed doer, input or deliverable restarts it", () => {
  // Platform design §49: the decision is recorded once, on the step, so its outcome can be attributed.
  const decided = revise(empty, "Momentum or reversal", [
    { id: "data", title: "Check the data", assignee: { kind: "agent", agent: "agent-data-checker" }, deliverable: "Coverage and survivorship notes" },
    { id: "compare", title: "Compare the two signals", depends_on: ["data"], assignee: { kind: "team", topology: "diverge" }, inputs: { memories: ["memory-cost"] }, check: "Before saving a strategy, ask the user" },
  ]).plan;
  deliver(decided, "data", "delivered", "Coverage checked", ["data-1"]);
  const same = revise(decided, "", [
    { id: "data", title: "Check the data", assignee: { kind: "agent", agent: "agent-data-checker" }, deliverable: "Coverage and survivorship notes" },
    { id: "compare", title: "Compare the two signals", depends_on: ["data"], assignee: { kind: "team", topology: "diverge" }, inputs: { memories: ["memory-cost"] }, check: "Before saving a strategy, ask the user" },
  ]);
  assert.deepEqual(same.invalidated, [], "the same decision keeps the work");
  const moved = revise(same.plan, "", [
    { id: "data", title: "Check the data", assignee: { kind: "general" }, deliverable: "Coverage and survivorship notes" },
    { id: "compare", title: "Compare the two signals", depends_on: ["data"], assignee: { kind: "team", topology: "diverge" }, inputs: { memories: ["memory-cost"] }, check: "Before saving a strategy, ask the user" },
  ]);
  assert.deepEqual(moved.invalidated.sort(), ["compare", "data"], "another doer is another step, and what depends on it is stale");
  // A re-worded check is the caller's note: recorded on the step in this revision, its work goes on (C1 on r44).
  const reworded = revise(same.plan, "", [
    { id: "data", title: "Check the data", assignee: { kind: "agent", agent: "agent-data-checker" }, deliverable: "Coverage and survivorship notes" },
    { id: "compare", title: "Compare the two signals", depends_on: ["data"], assignee: { kind: "team", topology: "diverge" }, inputs: { memories: ["memory-cost"] }, check: "Ask the user before saving a strategy" },
  ]);
  assert.deepEqual(reworded.invalidated, [], "a changed check restarts nothing");
  const compare = reworded.plan.steps.find((step) => step.id === "compare")!;
  assert.deepEqual([compare.check, compare.revision, compare.status], ["Ask the user before saving a strategy", same.plan.steps.find(step => step.id === "compare")!.revision, "pending"]);
  assert.ok(reworded.plan.revision > compare.revision, "the Plan records the wording change while execution keeps its identity");
  assert.match(renderPlans({ plans: { p1: { ...decided, id: "p1", state: "active" } }, order: ["p1"], next: 2 }), /- \[delivered\] data: Check the data \[by agent-data-checker; hands back: Coverage and survivorship notes\][\s\S]*- \[pending\] compare: Compare the two signals \[after data; by a diverge team; check: Before saving a strategy, ask the user\]/);
});

test("a step re-sent without some of its fields keeps them; one given changes, and an empty one clears", () => {
  const decided = revise(empty, "Momentum or reversal", [
    { id: "data", title: "Check the data", assignee: { kind: "agent", agent: "agent-data-checker" }, deliverable: "Coverage notes", inputs: { skills: ["skill-desk-cost-convention"] } },
    { id: "compare", title: "Compare the two signals", depends_on: ["data"], assignee: { kind: "team", topology: "diverge" }, check: "Before saving a strategy, ask the user" },
  ]).plan;
  deliver(decided, "data", "delivered", "Coverage checked", ["data-1"]);
  // An agent re-sending its plan without the delivered step's inputs, or the next step's dependencies, changes nothing.
  const resent = revise(decided, "", [
    { id: "data", title: "Check the data", assignee: { kind: "agent", agent: "agent-data-checker" } },
    { id: "compare", title: "Compare the two signals" },
  ]);
  assert.deepEqual(resent.invalidated, [], "leaving fields out does not take them away");
  assert.deepEqual(resent.plan.steps.find((step) => step.id === "data")!.inputs, { skills: ["skill-desk-cost-convention"] });
  assert.deepEqual(resent.plan.steps.find((step) => step.id === "compare")!.dependsOn, ["data"]);
  // Re-sent with empty lists beside the one it had, or with its doer's fields in another order: the same step (C1 r52,
  // finding 135: a delivered read-report re-sent with `memories: [], outputs: []` went back to pending).
  const padded = revise(resent.plan, "", [
    { id: "data", title: "Check the data", assignee: { agent: "agent-data-checker", kind: "agent" } as never, inputs: { skills: ["skill-desk-cost-convention"], memories: [], outputs: [] } },
    { id: "compare", title: "Compare the two signals" },
  ]);
  assert.deepEqual(padded.invalidated, [], "empty lists and field order are no change");
  assert.deepEqual(padded.plan.steps.find((step) => step.id === "data")!.status, "delivered");
  const cleared = revise(resent.plan, "", [
    { id: "data", title: "Check the data" },
    { id: "compare", title: "Compare the two signals", check: "" },
  ]);
  assert.deepEqual(cleared.invalidated, [], "an empty check clears it, and the step goes on");
  assert.equal(cleared.plan.steps.find((step) => step.id === "compare")!.check, undefined);
  assert.throws(() => revise(cleared.plan, "", [{ id: "compare", title: "Compare the two signals" }]), /depends on unknown step data/, "a kept dependency is checked as it will be");
});

test("a plan re-sent as it was rendered, titles and all, changes nothing (S1 on r56, finding 145)", () => {
  const plan = planned();
  deliver(plan, "data", "delivered", "Coverage checked", ["data-1"]);
  // The rendered plan reads each step's title as written; its dependencies sit in the bracket with the decision.
  const rendered = renderPlans({ plans: { p1: { ...plan, id: "p1", state: "active" } }, order: ["p1"], next: 2 });
  assert.match(rendered, /- \[pending\] factor: Factor diagnostics \[after data\]$/m);
  // A title copied back from an older rendering, once or twice, is the same title: the step's work stands.
  const { invalidated, plan: next } = revise(plan, "", [
    { id: "data", title: "Inspect data" },
    { id: "factor", title: "Factor diagnostics (after data) (after data)", depends_on: ["data"] },
    { id: "trade", title: "Costed backtest (after factor)", depends_on: ["factor"] },
    { id: "notes", title: "Read the broker note" },
  ]);
  assert.deepEqual(invalidated, [], "nothing restarts");
  assert.deepEqual(next.steps.map((step) => step.title), ["Inspect data", "Factor diagnostics", "Costed backtest", "Read the broker note"]);
});

test("relaxing a step's wording elsewhere keeps completed outputs; omitted steps are dropped", () => {
  const plan = planned();
  deliver(plan, "data", "delivered", "Coverage checked", ["data-1"]);
  const { plan: next, invalidated } = revise(plan, "Narrower", [
    { id: "data", title: "Inspect data" },
    { id: "factor", title: "Factor diagnostics only", depends_on: ["data"] },
  ]);
  const byId = Object.fromEntries(next.steps.map((step) => [step.id, step]));
  assert.equal(byId.data!.status, "delivered");
  assert.equal(byId.factor!.status, "pending");
  assert.equal(byId.trade!.status, "dropped");
  assert.equal(byId.notes!.status, "dropped");
  assert.deepEqual(invalidated.sort(), ["notes", "trade"]);
  assert.equal(byId.factor!.revision, 1);
  assert.throws(() => deliver(next, "trade", "delivered", "late", ["x"]), /dropped/);
});

test("plans reject unknown dependencies, duplicates and cycles", () => {
  assert.throws(() => revise(empty, "g", [{ id: "a", title: "A", depends_on: ["b"] }]), /unknown step b/);
  assert.throws(() => revise(empty, "g", [{ id: "a", title: "A" }, { id: "a", title: "B" }]), /Duplicate/);
  assert.throws(
    () =>
      revise(empty, "g", [
        { id: "a", title: "A", depends_on: ["b"] },
        { id: "b", title: "B", depends_on: ["a"] },
      ]),
    /cycle/,
  );
});

test("a conversation's one stored plan becomes its first plan, and a unit on one of its steps serves that plan", () => {
  const steps = planned().steps;
  const migrate = PlanDoc.definition.migrate!;
  assert.deepEqual(migrate({ revision: 1, goal: "Research", steps } as never, 1), { plans: { p1: { id: "p1", goal: "Research", revision: 1, steps, state: "active" } }, order: ["p1"], next: 2 });
  assert.deepEqual(migrate({ revision: 3, goal: "", steps: [] } as never, 1), { plans: {}, order: [], next: 1 }, "a plan with no steps was no plan");
  const units = WorkDoc.definition.migrate!({ units: { u1: { title: "A", kind: "task", step: "data", stepRevision: 1 }, u2: { title: "B", kind: "task", agent: { id: "agent-reader", version: "v", name: "Reader" } }, u3: { title: "C", kind: "study" }, u4: { title: "D", kind: "team" } }, next: 5 } as never, 1);
  assert.deepEqual([units.units.u1!.plan, units.units.u2!.plan], ["p1", undefined]);
  // How each runs: a task as its agent when it named one, else as a general unit; a study as research; a team as one.
  assert.deepEqual(Object.values(units.units).map((unit) => unit.mode), ["general", "agent", "research", "team"]);
  assert.ok(Object.values(units.units).every((unit) => !("kind" in unit)));
  const later = WorkDoc.definition.migrate!({ units: { u1: { title: "A", kind: "task", plan: "p2", step: "x", stepRevision: 1 } }, next: 2 } as never, 2);
  assert.deepEqual([later.units.u1!.plan, later.units.u1!.mode], ["p2", "general"], "a version 2 unit already names its plan");
  assert.ok(!("kind" in UnitInfoDoc.definition.migrate!({ name: "u1", kind: "task", title: "A" } as never, 1)));
  assert.deepEqual(["task", "study"].map((kind) => TeamDoc.definition.migrate!({ kind } as never, 1).kind), ["work", "research"]);
});

test("with one plan open it need not be named; with several it must be, and older finished plans take one line", () => {
  const plan = (id: string, goal: string, body: PlanBody): Plan => ({ ...body, id, goal, state: "active" });
  const momentum = planned();
  const doc: Plans = { plans: { p1: plan("p1", "Momentum", momentum) }, order: ["p1"], next: 2 };
  assert.equal(planOf(doc).id, "p1");
  doc.plans.p2 = plan("p2", "Reversal", planned());
  doc.order.push("p2");
  assert.throws(() => planOf(doc), /Name the plan: p1 \(Momentum\); p2 \(Reversal\)/);
  assert.equal(planOf(doc, "p2").goal, "Reversal");
  assert.throws(() => planOf(doc, "p9"), /No plan p9 here; the plans are p1, p2/);
  // Both delivered: the earlier finished one shrinks to a line, the latest keeps its deliveries.
  for (const id of ["p1", "p2"]) for (const step of ["data", "factor", "trade", "notes"]) deliver(doc.plans[id]!, step, "delivered", `${id} ${step} done`, ["art-1"]);
  const note = renderPlans(doc);
  assert.match(note, /^\[Plan p1, done\] Goal: Momentum\n\n\[Plan p2, revision 1, steps settled\] Goal: Reversal\n- \[delivered\] data: Inspect data — p2 data done/);
  doc.plans.p1!.state = "cancelled";
  assert.equal(openPlans(doc).length, 1, "a cancelled plan is kept only for the record");
});

test("a delivery's handle is found in what its work was given, with or without its section, range or kind (gap scan #4)", () => {
  const seen = 'Started u2.\n{"artifact_id":"art-1234","study_id":"study-77"}\nWrote notes/summary.md';
  assert.deepEqual(unfoundHandles(["art-1234", "art-1234:/rows[0:5]", "art-1234:/summary", "study:study-77", "u2", "file:notes/summary.md"], seen), []);
  assert.deepEqual(unfoundHandles(["art-9999", "the backtest above"], seen), ["art-9999", "the backtest above"], "an invented id or a description is not a handle the work gave");
  assert.deepEqual(unfoundHandles(["art-5555"], seen, ["art-5555"]), [], "an earlier step's delivered evidence counts");
});

test("a refused delivery says what each entry is, so the next one cites it right (§221)", () => {
  const seen = 'Read res-cd2455c4a0cf98f7@b0afc25f:p5[5:3416] and res-cd2455c4a0cf98f7@b0afc25f:p18[0:2184]\n{"artifact_id":"art-1234"}';
  const entries = [
    "Section 3, pp.5–7: res-cd2455c4a0cf98f7@b0afc25f:p5[5:3416]+p6[0:3642]",
    "Empirical observations: Jan 4, 2010–Dec 31, 2013; 1,006 daily observations",
    "art-9999",
  ];
  const unfound = unfoundHandles(entries, seen);
  assert.deepEqual(unfound, entries, "the strict check is unchanged: a label, a joined range or a sentence is no handle");
  const reasons = unfoundReasons(unfound, seen);
  assert.match(reasons[0]!, /holds res-cd2455c4a0cf98f7@b0afc25f:p5\[5:3416\] with other text around it: cite each handle alone/);
  assert.match(reasons[1]!, /is a sentence, not a handle: say it in the summary/);
  assert.equal(reasons[2], "nothing in this work gave art-9999");
});

test("exact adoption survives a pure output addition, but a changed schema or restart fences it", () => {
  const source = { id: "source", title: "Source", produces: [{ id: "costs", description: "The cost table", schema: { type: "object" } }] };
  const reader = { id: "read", title: "Read", inputs: { deliveries: [{ step: "source", item: "costs", required: true, acceptance: "Matches the cost contract", verify: "schema" as const }] } };
  const initial = revise(empty, "Read the cost table", [source, reader]).plan;
  const ref = "work:1/u1@10#file=0";
  deliver(initial, "source", "delivered", "Original costs", [], [{ id: "costs", ref, summary: "Costs", accepted_for: ["read"] }]);
  const added = revise(initial, initial.goal, [{ ...source, produces: [...source.produces, { id: "notes", description: "Optional notes" }] }, reader]).plan;
  assert.equal(adoptedItems(added.steps[0]!)[0]?.ref, ref);
  const changed = revise(initial, initial.goal, [{ ...source, produces: [{ ...source.produces[0]!, schema: { type: "object", required: ["fees"] } }] }, reader]).plan;
  const restarted = revise(initial, initial.goal, [source, reader], ["source"]).plan;
  for (const next of [changed, restarted]) {
    assert.deepEqual(adoptedItems(next.steps[0]!), []);
    assert.equal(stepInputsReady({ ...next, id: "p1", state: "active" }, next.steps[1]!), false);
  }
});
