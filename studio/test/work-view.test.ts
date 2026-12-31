// How a request's work reads at a glance: a plan in layers by its dependencies, what each unit is and where it stands, and the
// kind of each action an agent took.

import assert from "node:assert/strict";
import { test } from "node:test";
import { actionKind, actionRuns, layers, ordered, stepState, planState, waitsFor, workKind, workState } from "../src/shared/work-view.ts";

const step = (id: string, status: string, dependsOn: string[] = []) => ({ id, title: id, status, dependsOn });

test("a plan reads in layers: what can run together side by side, each step after what it waits for", () => {
  const plan = [step("data", "delivered"), step("base", "running", ["data"]), step("variant", "running", ["data"]), step("review", "pending", ["base", "variant"]), step("write", "pending", ["review"])];
  assert.deepEqual(layers(plan).map((layer) => layer.map((item) => item.id)), [["data"], ["base", "variant"], ["review"], ["write"]]);
  assert.deepEqual(waitsFor(plan[3]!, plan), [2, 3], "the review waits for steps 2 and 3");
  assert.deepEqual(waitsFor(plan[1]!, plan), [], "nothing left to wait for once data is in");
  assert.deepEqual(layers([step("a", "pending"), step("b", "pending")]).map((layer) => layer.length), [2], "no dependencies: one layer");
});

test("dropped steps, unknown dependencies and cycles never hide a step", () => {
  const plan = [step("a", "dropped"), step("b", "pending", ["a", "ghost"]), step("c", "pending", ["d"]), step("d", "pending", ["c"])];
  const shown = layers(plan).map((layer) => layer.map((item) => item.id));
  assert.deepEqual(shown, [["b"], ["c", "d"]], "a dropped or unknown dependency is ignored; a cycle lands in one last layer");
  assert.deepEqual(waitsFor(plan[1]!, plan), [], "a dropped step is not waited for");
});

test("what a unit is and where it stands come from its record alone", () => {
  assert.equal(workKind({ mode: "research" }), "research");
  assert.equal(workKind({ mode: "research", studyKind: "learning" }), "learning");
  assert.equal(workKind({ mode: "team" }), "team");
  assert.equal(workKind({ mode: "agent" }), "agent");
  assert.equal(workKind({ mode: "general" }), "general", "work with no agent named is a general work unit");
  assert.equal(workState({ status: "waiting_input" }), "needs_you");
  assert.equal(workState({ status: "paused", question: { id: 1 } }), "needs_you", "a paused unit with an open question waits for the user");
  assert.equal(workState({ status: "blocked" }), "partial");
  for (const status of ["stopped", "timed_out", "failed", "discarded"]) assert.equal(workState({ status }), "ended");
  assert.equal(stepState("pending"), "waiting");
  assert.equal(stepState("delivered"), "done");
});

test("an agent's actions read as a short line of kinds, repeats folded", () => {
  assert.equal(actionKind("backtest_run"), "compute");
  assert.equal(actionKind("work_start"), "delegate");
  assert.equal(actionKind("output_submit"), "deliver", "a formal artifact delivery is distinct from writing a file or doing unknown work");
  assert.equal(actionKind("something_new"), "other");
  assert.deepEqual(actionRuns(["data_describe", "study_draft", "backtest_run", "backtest_run", "artifact_read", "work_start"]), [
    { kind: "data", count: 1 },
    { kind: "write", count: 1 },
    { kind: "compute", count: 2 },
    { kind: "read", count: 1 },
    { kind: "delegate", count: 1 },
  ]);
});

test("a request stands where its most pressing work stands: needs you, at work, then done or ended", () => {
  const plan = [step("a", "delivered"), step("b", "running", ["a"])];
  assert.equal(planState(plan, [{ status: "running" }, { status: "waiting_input" }]), "needs_you", "any question for the user comes first");
  assert.equal(planState(plan, [{ status: "done" }]), "running", "a step at work keeps the request at work");
  assert.equal(planState([step("a", "delivered"), step("b", "delivered")], [{ status: "done" }]), "done");
  assert.equal(planState([step("a", "delivered"), step("b", "partial")], []), "partial");
  assert.equal(planState([], [{ status: "done" }, { status: "failed" }]), "partial", "without a plan, work that partly finished");
  assert.equal(planState([], [{ status: "failed" }]), "ended");
  assert.equal(planState([], []), "idle", "a conversation with nothing handed out");
  const waiting = [step("setup", "pending"), step("studies", "pending", ["setup"])];
  // Since §191 questions are explicit: an idle agent with its plan unfinished and nothing asked waits for results, and an
  // open question of the conversation is the user's move.
  assert.equal(planState(waiting, [], "idle"), "waiting", "the agent stopped with its plan unfinished, nothing at work here and nothing asked");
  assert.equal(planState(waiting, [], "idle", true), "needs_you", "the conversation asks the user");
  assert.equal(planState([step("a", "delivered")], [], "working", true), "needs_you", "a question comes first, whatever the plan");
  assert.equal(planState(waiting, [], "working"), "running", "while the agent works, it is at work");
  assert.equal(planState(waiting, [{ status: "running" }], "idle"), "running", "work under way is not waiting for the user");
});

test("a plan draws as its graph: splits and merges as edges, each step under the steps it waits for", () => {
  // a splits into b and c; d waits for c only; e merges b and d. Plan order puts d before c, and the drawing still
  // places d under c, so the lines run straight down instead of crossing.
  const graph = ordered([
    { id: "a", title: "A", status: "delivered", dependsOn: [] },
    { id: "d", title: "D", status: "pending", dependsOn: ["c"] },
    { id: "b", title: "B", status: "running", dependsOn: ["a"] },
    { id: "x", title: "X", status: "pending", dependsOn: [] },
    { id: "c", title: "C", status: "running", dependsOn: ["a"] },
    { id: "e", title: "E", status: "pending", dependsOn: ["b", "d"] },
    { id: "gone", title: "Gone", status: "dropped", dependsOn: ["a"] },
  ]);
  assert.deepEqual(graph.layers.map((layer) => layer.map((step) => step.id)), [["a", "x"], ["b", "c"], ["d"], ["e"]]);
  assert.deepEqual(graph.edges, [{ from: "a", to: "b" }, { from: "a", to: "c" }, { from: "c", to: "d" }, { from: "b", to: "e" }, { from: "d", to: "e" }], "one edge per live dependency; the dropped step draws none");
  const merge = ordered([
    { id: "p", title: "P", status: "pending", dependsOn: [] },
    { id: "q", title: "Q", status: "pending", dependsOn: [] },
    { id: "late", title: "Late", status: "pending", dependsOn: ["q"] },
    { id: "early", title: "Early", status: "pending", dependsOn: ["p"] },
  ]);
  assert.deepEqual(merge.layers[1]!.map((step) => step.id), ["early", "late"], "children follow their parents' order, not plan order");
});

test("CX-RA-09 Web taskModel consumes authoritative review_blocker across all states without conflating with needs_you or not-started", async () => {
  const { humanAdvisoryUnavailableReason, nodeToneOf, reviewBlockerPresentation, statusOfTask, taskHasReviewHold } = await import(
    "../web/src/chat/taskModel.ts"
  );
  const { tasks: taskCopy } = await import("../web/src/i18n/tasks.ts");
  const steps = [
    { id: "collect", title: "Collect inputs", dependsOn: [], status: "delivered" as const, revision: 1 },
    { id: "evaluate", title: "Evaluate strategy", dependsOn: ["collect"], status: "pending" as const, revision: 2 },
  ];

  for (const state of ["pending", "rejected", "unavailable_blocked"] as const) {
    const blocker = {
      scope: "step" as const,
      step: "evaluate",
      state,
      reviewer: "risk-committee",
      revision: 2,
      reason: `Review state: ${state}`,
      actionable_by: state === "pending" ? "reviewer" as const : state === "rejected" ? "requester_or_coordinator" as const : "operator_or_coordinator" as const,
      user_action_required: false,
      next_action: "Server fallback guidance",
    };
    const task = {
      id: "p1",
      state: "active" as const,
      revision: 2,
      goal: "Run holdout study",
      task_status: "blocked" as const,
      review_blocker: blocker,
      steps,
    };
    assert.equal(statusOfTask(task, []), "blocked");
    assert.equal(statusOfTask({ ...task, task_status: undefined }, []), "blocked", "legacy fallback respects review_blocker");
    assert.equal(taskHasReviewHold(task), true);
    assert.equal(nodeToneOf(steps[0]!, [], "blocked", blocker), "delivered");
    assert.equal(nodeToneOf(steps[1]!, [], "blocked", blocker), "blocked", "step-scoped review_blocker marks only the blocked step");

    const pres = reviewBlockerPresentation(blocker, steps);
    assert.equal(pres.state, state);
    assert.equal(pres.scope, "step");
    assert.equal(pres.stepId, "evaluate");
    assert.equal(pres.userActionRequired, false);
    assert.equal(pres.noUserActionLabel, taskCopy.reviewBlocker.noUserAction);
    assert.match(pres.reviewerLabel, /risk-committee/);
    assert.match(pres.scopeLabel, /Evaluate strategy/);
    assert.equal(pres.reason, `Review state: ${state}`);
    assert.equal(pres.title, taskCopy.reviewBlocker.states[state]);
    assert.equal(pres.nextAction, taskCopy.reviewBlocker.nextActions[state]);
  }

  // Advisor concerns are distinct from mandatory review and still prevent "not started" fallback.
  const concernTask = {
    id: "p2",
    state: "active" as const,
    revision: 1,
    goal: "Check costs",
    task_status: "blocked" as const,
    reviewConcerns: [{ text: "Missing slippage sensitivity", steps: ["evaluate"], missingTargets: ["risk_audit"] }],
    steps,
  };
  assert.equal(taskHasReviewHold(concernTask), true);
  assert.equal(taskHasReviewHold({ ...concernTask, reviewConcerns: [] }), false);

  // MCA-RB1-04: PlanReviewStatus aligns with backend discriminated union and localizes all 5 unavailable enum codes
  // without ever leaking snake_case internal codes to the UI.
  for (const code of ["no_model", "timeout", "provider_error", "no_verdict", "invalid_verdict"] as const) {
    const label = humanAdvisoryUnavailableReason(code);
    assert.ok(label && label.length > 0, code);
    assert.equal(label, taskCopy.reviewBlocker.unavailableReasons[code]);
    assert.ok(!label.includes("_"), `must not leak snake_case code: ${label}`);
  }
  assert.equal(humanAdvisoryUnavailableReason("unexpected_internal_code"), taskCopy.reviewBlocker.unavailableReasons.fallback);
  assert.equal(humanAdvisoryUnavailableReason(undefined), undefined);
  assert.equal(humanAdvisoryUnavailableReason("   "), undefined);

  // Active working / awaiting_acceptance tasks with step-level blocker or unresolved concerns still report taskHasReviewHold=true.
  const workingWithStepBlocker = {
    id: "p3",
    state: "active" as const,
    revision: 2,
    goal: "Parallel work with step gate",
    task_status: "working" as const,
    review_blocker: {
      scope: "step" as const,
      step: "evaluate",
      state: "pending" as const,
      reviewer: "risk-committee",
      revision: 2,
      actionable_by: "reviewer" as const,
      user_action_required: false,
      next_action: "Waiting for reviewer.",
    },
    steps,
  };
  assert.equal(taskHasReviewHold(workingWithStepBlocker), true);
  assert.equal(nodeToneOf(steps[1]!, [], "working", workingWithStepBlocker.review_blocker), "blocked");
  assert.equal(taskHasReviewHold({ ...concernTask, id: "p4", task_status: "awaiting_acceptance" as const }), true);
});

test("CX-RA-22-REPLY: resolveTaskReply uses explicit replyTarget exclusively (no browsing fallback, no silent question hijack)", async () => {
  const { resolveTaskReply } = await import("../web/src/chat/taskModel.ts");

  // 1. Default whole task / explicit clear (replyTarget === undefined) -> conversation with NO reference and NO question_id
  assert.deepEqual(resolveTaskReply("p1", undefined), { lane: "conversation" });

  // 2. Explicit step comment (clicked Reply on step, NO questionId bound) -> conversation with TaskReference (never hijacks late-arriving question)
  assert.deepEqual(resolveTaskReply("p1", { stepId: "s1", stepTitle: "Check desk fee", path: [] }), {
    lane: "conversation",
    reference: { task: "p1", step: "s1", path: [] },
    displayTarget: "Check desk fee",
  });

  // 3. Explicit sub-unit / nested path comment -> preserves path
  assert.deepEqual(resolveTaskReply("p1", { stepId: "s1", stepTitle: "Check desk fee", path: ["u2"], unitTitle: "Check desk fee › Sub" }), {
    lane: "conversation",
    reference: { task: "p1", step: "s1", path: ["u2"] },
    displayTarget: "Check desk fee › Sub",
  });

  // 4. Explicit question target (bound unitName + questionId) -> Lane 1 deterministic question answer
  assert.deepEqual(resolveTaskReply("p1", { stepId: "s1", stepTitle: "Check desk fee", path: [], unitName: "u1", questionId: 7 }), {
    lane: "question",
    unitName: "u1",
    questionId: 7,
    displayTarget: "Check desk fee",
  });
});
