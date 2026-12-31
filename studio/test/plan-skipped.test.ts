// Plan `skipped` vs `replaced` semantic split (B2-3):
// - `plan_set` / `revise` marks explicitly skipped steps with `dropReason: "skipped"` and replanned omissions with `"replaced"`.
// - Validation refuses `skipped` ids still present in `steps` or unknown/already-dropped ids.
// - Skipped steps carry forward across subsequent revisions without re-invalidating.
// - `/api/conversations/:id/tasks` exposes `dropReason`, and `taskModel.ts` classifies legacy `dropped` steps without
//   `dropReason` strictly as `replaced`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { deliver, PlanDoc, renderPlan, revise, type Plan, type PlanBody } from "../src/agent/plan.ts";
import { startGateway } from "../src/http/server.ts";
import { replacedSteps, skippedSteps, type TaskStep } from "../web/src/chat/taskModel.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const empty: PlanBody = { revision: 0, steps: [], goal: "" };

test("revise distinguishes skipped vs replaced drops, validates skipped ids, and preserves skipped steps across later revisions", () => {
  const r1 = revise(empty, "Audit broker note", [
    { id: "read", title: "Read the broker report" },
    { id: "appendix", title: "Check optional appendix", depends_on: ["read"] },
    { id: "draft", title: "Draft long-form report", depends_on: ["read"] },
  ]).plan;
  deliver(r1, "read", "delivered", "Report read cleanly.", ["res-1"]);

  // Validation: skipped id still present in steps is refused.
  assert.throws(
    () =>
      revise(
        r1,
        r1.goal,
        [
          { id: "read", title: "Read the broker report" },
          { id: "appendix", title: "Check optional appendix", depends_on: ["read"] },
        ],
        undefined,
        ["appendix"],
      ),
    /must be omitted/,
  );

  // Validation: unknown skipped id is refused.
  assert.throws(
    () => revise(r1, r1.goal, [{ id: "read", title: "Read the broker report" }], undefined, ["ghost"]),
    /not a live step/,
  );

  // Skip `appendix` explicitly, replace `draft` with `summary`.
  const r2 = revise(
    r1,
    r1.goal,
    [
      { id: "read", title: "Read the broker report" },
      { id: "summary", title: "Write concise summary", depends_on: ["read"] },
    ],
    undefined,
    ["appendix"],
  );
  const byId2 = Object.fromEntries(r2.plan.steps.map((s) => [s.id, s]));
  assert.equal(byId2.appendix!.status, "dropped");
  assert.equal(byId2.appendix!.dropReason, "skipped");
  assert.equal(byId2.draft!.status, "dropped");
  assert.equal(byId2.draft!.dropReason, "replaced");
  assert.match(renderPlan({ ...r2.plan, id: "p1", state: "active" } as Plan), /- \[skipped\] appendix:/);
  assert.match(renderPlan({ ...r2.plan, id: "p1", state: "active" } as Plan), /- \[dropped\] draft:/);

  // Validation: already-skipped step cannot be skipped a second time.
  assert.throws(
    () =>
      revise(
        r2.plan,
        r2.plan.goal,
        [
          { id: "read", title: "Read the broker report" },
          { id: "summary", title: "Write concise summary", depends_on: ["read"] },
        ],
        undefined,
        ["appendix"],
      ),
    /not a live step/,
  );

  // Subsequent revision keeps prior skipped step without re-invalidating it.
  const r3 = revise(r2.plan, r2.plan.goal, [
    { id: "read", title: "Read the broker report" },
    { id: "summary", title: "Write executive summary", depends_on: ["read"] },
  ]);
  assert.deepEqual(r3.invalidated, []);
  const byId3 = Object.fromEntries(r3.plan.steps.map((s) => [s.id, s]));
  assert.equal(byId3.appendix?.status, "dropped");
  assert.equal(byId3.appendix?.dropReason, "skipped");
  assert.equal(byId3.appendix?.revision, 2, "prior skipped step retains its original skip revision");
  assert.equal(byId3.draft, undefined, "earlier replaced step is not carried forward as a skipped step");
});

test("taskModel skippedSteps and replacedSteps classify explicit skips, replacements, and legacy dropped steps", () => {
  const steps: TaskStep[] = [
    { id: "keep", title: "Keep running", dependsOn: [], status: "delivered", revision: 1 },
    { id: "skip1", title: "User skipped sensitivity", dependsOn: [], status: "dropped", dropReason: "skipped", revision: 2 },
    { id: "rep1", title: "Old draft step", dependsOn: [], status: "dropped", dropReason: "replaced", revision: 2 },
    { id: "legacy", title: "Legacy dropped without reason", dependsOn: [], status: "dropped", revision: 1 },
  ];
  assert.deepEqual(skippedSteps(steps).map((s) => s.id), ["skip1"]);
  assert.deepEqual(replacedSteps(steps).map((s) => s.id), ["rep1", "legacy"]);
});

test("plan_set tool enforces skipped validation and /api/conversations/:id/tasks projects dropReason cleanly", async () => {
  const toolErrors: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult" && last.isError) {
      toolErrors.push(text);
      return say("Noted error.");
    }
    if (last.role === "toolResult") return say("Updated.");
    if (last.role === "user" && text === "Make plan") {
      return call("plan_set", {
        goal: "Check fee conventions",
        steps: [
          { id: "fetch", title: "Inspect fee note", assignee: { kind: "self" } },
          { id: "optional", title: "Run optional peer check", depends_on: ["fetch"], assignee: { kind: "self" } },
          { id: "draft", title: "Draft detailed memo", depends_on: ["fetch"], assignee: { kind: "self" } },
        ],
      });
    }
    if (last.role === "user" && text === "Invalid skip included") {
      return call("plan_set", {
        plan: "p1",
        why: "Attempt invalid skip",
        goal: "Check fee conventions",
        steps: [
          { id: "fetch", title: "Inspect fee note", assignee: { kind: "self" } },
          { id: "optional", title: "Run optional peer check", depends_on: ["fetch"], assignee: { kind: "self" } },
        ],
        skipped: ["optional"],
      });
    }
    if (last.role === "user" && text === "Invalid skip unknown") {
      return call("plan_set", {
        plan: "p1",
        why: "Attempt unknown skip",
        goal: "Check fee conventions",
        steps: [{ id: "fetch", title: "Inspect fee note", assignee: { kind: "self" } }],
        skipped: ["no-such-step"],
      });
    }
    if (last.role === "user" && text === "Skip optional and replace draft") {
      return call("plan_set", {
        plan: "p1",
        why: "User asked to skip optional peer check and produce a short brief instead",
        goal: "Check fee conventions",
        steps: [
          { id: "fetch", title: "Inspect fee note", assignee: { kind: "self" } },
          { id: "brief", title: "Write concise brief", depends_on: ["fetch"], assignee: { kind: "self" } },
        ],
        skipped: ["optional"],
      });
    }
    return say("Ready.");
  });

  const studio = await openStudio(fixture, models, "plan-skipped-http");
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  try {
    const { id } = await studio.conversations.create("Fee check");
    const send = async (msg: string) => {
      await studio.conversations.send(id, msg);
      await studio.harness.waitForIdle(BG);
    };

    await send("Make plan");
    await send("Invalid skip included");
    assert.match(toolErrors.at(-1) ?? "", /must be omitted/);
    await send("Invalid skip unknown");
    assert.match(toolErrors.at(-1) ?? "", /not a live step/);

    await send("Skip optional and replace draft");
    const doc = await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG);
    const plan = doc?.plans.p1;
    assert.ok(plan);
    assert.equal(plan.revision, 2);

    const response = await fetch(`${base}/api/conversations/${id}/tasks`);
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { tasks: { id: string; steps: TaskStep[] }[] };
    const task = payload.tasks.find((item) => item.id === "p1");
    assert.ok(task, "task p1 returned from /api/conversations/:id/tasks");

    const skipped = skippedSteps(task.steps);
    const replaced = replacedSteps(task.steps);
    assert.deepEqual(skipped.map((s) => [s.id, s.dropReason]), [["optional", "skipped"]]);
    assert.deepEqual(replaced.map((s) => [s.id, s.dropReason]), [["draft", "replaced"]]);
    assert.deepEqual(
      task.steps.filter((s) => s.status !== "dropped").map((s) => s.id),
      ["fetch", "brief"],
    );
  } finally {
    await gateway.close();
    await studio.close();
  }
});
