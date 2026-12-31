// Explicit unit budgets cross both entry points, and an expired coordinator leaves no live descendant study.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { readWorkResultPublication, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { EngineError, type JsonObject } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

async function until(check: () => Promise<boolean>, milliseconds = 15_000) {
  const end = Date.now() + milliseconds;
  while (!(await check())) {
    assert.ok(Date.now() < end, "The expected lifecycle transition did not settle");
    await delay(25);
  }
}

test("the product preserves an explicit unit budget and rejects an invalid one before starting work", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Read complete.")), "http-budget");
  const gateway = await startGateway(studio, { port: 0 });
  const parent = await studio.conversations.create();
  const send = (requestId: string, budget: unknown) => fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${parent.id}/work`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-raqs-token": gateway.token },
    body: JSON.stringify({ requestId, title: "Read", objective: "Read.", budget }),
  });
  try {
    const response = await send("bounded-read", { tool_calls: 7, wall_seconds: 60 });
    assert.equal(response.status, 200);
    const started = await response.json() as { conversation: string };
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG);
    assert.equal(info?.maxToolCalls, 7);
    assert.equal(info?.wallSeconds, 60);
    assert.equal((await send("invalid-budget", { wall_seconds: 0 })).status, 400);
    const units = (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units;
    assert.equal(Object.keys(units).length, 1, "invalid limits must not create an unbounded unit");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("a coordinator deadline cancels its child study and settles its linked plan", { timeout: 85_000 }, async () => {
  const dataset = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "deadline-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Read the admitted dataset.", dataset: dataset.id!, budget: { experiments: 0 } }, { kind: "workspace" }, "deadline-draft", {}) as JsonObject;
  const models = scriptedModels(({ messages, last }) => {
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    if (system.includes("You run one admitted quantitative study")) return call("data_describe", {});
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user") return call("plan_set", { goal: "Read", steps: [{ id: "read", title: "Read the data" }] });
      if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { title: "Child study", research: true, objective: "Read the data.", study_draft: draft.draft_id as string, step: "read" });
      return say("Waiting for the child.");
    }
    return say("The coordinator reported its status.");
  });
  const studio = await openStudio(fixture, models, "deadline-tree", { clock: { scale: 12 } });
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  let held = false;
  let interrupted = false;
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (scope.kind !== "study" || name !== "data.describe") return original(name, args, scope, id, origin, signal);
    // Hold one engine-bound call until the real supervisor deadline aborts it; no performance result is invented.
    held = true;
    return new Promise((_resolve, reject) => {
      const abort = () => { interrupted = true; reject(new EngineError("cancelled", "Held read interrupted", 409)); };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  try {
    const parent = await studio.conversations.create();
    const handle = await studio.conversations.conversation(parent.id);
    const started = await studio.extensions.work.start(studio.harness, handle, "bounded-coordinator", {
      title: "Coordinator", objective: "Delegate one data reading study and report its result.", budget: { wall_seconds: 60 },
    }, BG);
    await until(async () => held);
    const lead = conversationId(started.conversation)!;
    const child = (await studio.harness.snapshot(WorkDoc, lead, BG))!.units.u1!;
    assert.equal((await studio.engine.study(child.studyId!)).state, "running");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))?.units[started.name]?.status === "timed_out", 65_000);
    const ended = (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units[started.name]!;
    const published = await readWorkResultPublication(studio.harness, parent.id, ended.resultRef!.entry, started.name, BG);
    assert.equal(published.status, "timed_out");
    assert.match(published.text, /wall-clock budget/);
    assert.ok(interrupted, "deadline must interrupt the in-flight engine call");
    assert.equal((await studio.engine.study(child.studyId!)).state, "cancelled", "no ownerless running study after timeout");
    assert.equal((await studio.harness.snapshot(WorkDoc, lead, BG))?.units.u1?.status, "stopped");
    assert.equal((await studio.harness.snapshot(PlanDoc, lead, BG))?.plans.p1?.steps[0]?.status, "blocked");
  } finally {
    fixture.engine.client.call = original;
    await studio.close();
  }
});

test("a unit's wall-clock allowance does not count the time the Studio was down", { timeout: 130_000 }, async () => {
  const dataset = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "downtime-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Read the admitted dataset.", dataset: dataset.id!, budget: { experiments: 0 } }, { kind: "workspace" }, "downtime-draft", {}) as JsonObject;
  const models = scriptedModels(({ messages, last }) => {
    const system = JSON.stringify(messages.filter((message) => message.role === "system"));
    if (system.includes("You run one admitted quantitative study")) return call("data_describe", {});
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user") return call("work_start", { title: "Child study", research: true, objective: "Read the data.", study_draft: draft.draft_id as string });
      return say("Waiting for the child.");
    }
    return say("The coordinator reported its status.");
  });
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  let held = 0;
  // The child's read never answers, so the coordinator is still within its allowance whenever the Studio stops.
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (scope.kind !== "study" || name !== "data.describe") return original(name, args, scope, id, origin, signal);
    held += 1;
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new EngineError("cancelled", "Held read interrupted", 409));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  const status = async (studio: Awaited<ReturnType<typeof openStudio>>, parent: string, name: string) =>
    (await studio.harness.snapshot(WorkDoc, conversationId(parent)!, BG))?.units[name]?.status;
  let virtualDowntimeMs = 0;
  const clockOpts = { now: () => Date.now() + virtualDowntimeMs, scale: 12 };
  let studio = await openStudio(fixture, models, "downtime", { clock: clockOpts });
  try {
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "downtime-coordinator", {
      title: "Coordinator", objective: "Delegate one data reading study and report its result.", budget: { wall_seconds: 60 },
    }, BG);
    await until(async () => held > 0);
    await studio.close();
    // Down past the whole allowance: counted in wall-clock time, the unit would time out the moment it resumes.
    virtualDowntimeMs += 65_000;
    held = 0;
    studio = await openStudio(fixture, models, "downtime", { clock: clockOpts });
    await until(async () => held > 0, 30_000);
    const resumed = Date.now();
    // 1.2s at scale=20 equals 24s of running time (still well under the remaining ~55s running allowance).
    while (Date.now() - resumed < 1_200) {
      assert.notEqual(await status(studio, parent.id, started.name), "timed_out", "the time the Studio was down must not spend the allowance");
      await delay(100);
    }
    assert.equal(await status(studio, parent.id, started.name), "running");
  } finally {
    fixture.engine.client.call = original;
    await studio.close();
  }
});
