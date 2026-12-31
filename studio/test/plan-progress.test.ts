import assert from "node:assert/strict";
import { test } from "node:test";
import { planProgress, planStepState } from "../web/src/chat/progress.ts";

test("pausing a plan stops the running display without starting a pending step or losing delivered work", () => {
  const current = { id: "read", state: "running" as const };
  assert.equal(planStepState({ id: "read", status: "pending" }, current, true), "waiting");
  assert.equal(planStepState({ id: "read", status: "running" }, current, true), "paused");
  assert.equal(planStepState({ id: "read", status: "delivered" }, current, true), "done");
  assert.equal(planStepState({ id: "read", status: "partial" }, current, true), "partial");
  assert.equal(planStepState({ id: "read", status: "blocked" }, current, true), "needs_you");
  assert.equal(planStepState({ id: "read", status: "pending" }, current, false), "running");
  assert.equal(planStepState({ id: "later", status: "pending" }, current, false), "waiting");
});

test("partial delivery never appears in the completed count and removed work is excluded", () => {
  const progress = planProgress([
    { id: "fees", title: "Check costs", dependsOn: [], status: "partial", revision: 1 },
    { id: "returns", title: "Check returns", dependsOn: [], status: "delivered", revision: 1 },
    { id: "removed", title: "Old calculation", dependsOn: [], status: "dropped", revision: 1 },
  ]);
  assert.equal(progress.delivered, 1);
  assert.equal(progress.partial, 1);
  assert.equal(progress.steps.length, 2);
  assert.equal(progress.summary, "1 of 2 delivered · 1 partly delivered");
  assert.equal(progress.current?.id, "fees", "the unfinished part remains discoverable");
});

test("running work leads the overview, with blocked and superseded work still named", () => {
  const progress = planProgress([
    { id: "later", title: "Write conclusion", dependsOn: ["current"], status: "pending", revision: 1 },
    { id: "blocked", title: "Missing evidence", dependsOn: [], status: "blocked", revision: 1 },
    { id: "current", title: "Read source", dependsOn: [], status: "running", revision: 1 },
    { id: "stale", title: "Old comparison", dependsOn: [], status: "stale", revision: 1 },
  ]);
  assert.equal(progress.current?.id, "current");
  assert.equal(progress.summary, "0 of 4 delivered · 1 blocked · 1 needs redoing");
  assert.equal(planProgress([{ id: "done", title: "Checked", dependsOn: [], status: "delivered", revision: 1 }]).current, undefined);
});

test("a cancelled plan's step under way or waiting on the user reads as ended; one never started, or delivered, keeps its state (§228)", () => {
  assert.equal(planStepState({ id: "read", status: "running" }, undefined, false, true), "ended");
  assert.equal(planStepState({ id: "read", status: "blocked" }, undefined, false, true), "ended");
  assert.equal(planStepState({ id: "read", status: "pending" }, undefined, false, true), "waiting");
  assert.equal(planStepState({ id: "read", status: "delivered" }, undefined, false, true), "done");
});

test("a cancelled plan's summary reports what it delivered, not what it stopped on as blocked (§228)", () => {
  const steps = [
    { id: "a", title: "A", dependsOn: [], status: "delivered" as const, revision: 1 },
    { id: "b", title: "B", dependsOn: [], status: "blocked" as const, revision: 1 },
  ];
  assert.equal(planProgress(steps).summary, "1 of 2 delivered · 1 blocked");
  assert.equal(planProgress(steps, true).summary, "1 of 2 delivered");
});
