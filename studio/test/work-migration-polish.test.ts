import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc, delegationPlan } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { humanUnitStatus } from "../src/shared/task.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("humanUnitStatus formats all unit and step statuses into clear English without snake_case", () => {
  assert.equal(humanUnitStatus("running"), "Working");
  assert.equal(humanUnitStatus("waiting_input"), "Needs your answer");
  assert.equal(humanUnitStatus("done"), "Delivered");
  assert.equal(humanUnitStatus("timed_out"), "Timed out");
  assert.equal(humanUnitStatus("discarded"), "Taken back");
});

test("migrateDelegations recovers parent visible reply acceptance and repairs historical legacy timestamps across restart", { timeout: 60_000 }, async () => {
  const fixture = await startEngine();
  const models = scriptedModels(({ messages, last, text }) => {
    const initial = messages.find((m) => m.role === "user")?.content;
    if (typeof initial === "string" && initial.startsWith("Work: Read broker fee assumptions")) {
      return say("Desk fee schedule specifies 10 bps per side.");
    }
    if (last.role === "user") {
      if (text.includes("Delegate fee reading")) {
        return call("work_start", { title: "Read broker fee assumptions", objective: "Summarize the broker fee schedule." });
      }
      if (text.includes("[Work unit u1")) {
        return say("Summary for you: the broker fee schedule specifies 10 basis points per side.");
      }
    }
    return say("Done.");
  });

  const historicalCreated = 1_760_700_000_000; // Oct 17, 2025
  const historicalRanMs = 42_000;
  let convId = "";

  try {
    // 1. Run a pre-§231 style delegation that settles with a parent visible reply, without calling plan_deliver.
    const studio1 = await openStudio(fixture, models, "legacy-migration");
    try {
      const created = await studio1.conversations.create("Fee check");
      convId = created.id;
      const owner = conversationId(convId)!;
      await studio1.conversations.send(convId, "Delegate fee reading");
      const deadline = Date.now() + 15_000;
      while (true) {
        await studio1.harness.waitForIdle(BG);
        const snap = await studio1.harness.snapshot(WorkDoc, owner, BG);
        if (snap?.units.u1?.status === "done" && (snap.units.u1.reported?.length ?? 0) > 0) break;
        if (Date.now() > deadline) assert.fail("u1 did not finish and report");
        await delay(25);
      }
      await studio1.harness.waitForIdle(BG);

      // Simulate pre-§231 historical timestamps and unaccepted delegation state.
      await studio1.harness.commit(async (tx) => {
        const work = await tx.doc(WorkDoc, owner);
        work.units.u1!.created = historicalCreated;
        work.units.u1!.ran = { ms: historicalRanMs };
        const plans = await tx.doc(PlanDoc, owner);
        delete work.units.u1!.plan;
        delete work.units.u1!.step;
        delete work.units.u1!.stepRevision;
        delete work.units.u1!.attempt;
        delete plans.plans.p1;
        plans.order = [];
      }, BG);
    } finally {
      await studio1.close();
    }

    // 2. Re-open Studio: migrateDelegations must recover RootAcceptance from parent's visible reply AND preserve historical ended_at.
    const studio2 = await openStudio(fixture, models, "legacy-migration");
    const gateway = await startGateway(studio2, { port: 0 });
    try {
      const owner = conversationId(convId)!;
      const res = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${convId}/tasks`);
      assert.equal(res.status, 200);
      const { tasks } = (await res.json()) as { tasks: any[] };
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].task_status, "completed");
      assert.equal(tasks[0].acceptance.delivery.kind, "answer");
      assert.ok(tasks[0].ended_at > 0);

      // Simulate an artificially late startup stamp on a legacy acceptance and verify restart repairs it to historical unit/step completion.
      await studio2.harness.commit(async (tx) => {
        const plans = await tx.doc(PlanDoc, owner);
        Object.values(plans.plans)[0]!.acceptances![0]!.at = Date.now() + 86_400_000;
      }, BG);
    } finally {
      await gateway.close();
      await studio2.close();
    }

    // 3. Re-open Studio a third time: timestamp repair bounds legacy acceptance.at back to historical completion.
    const studio3 = await openStudio(fixture, models, "legacy-migration");
    try {
      const owner = conversationId(convId)!;
      const plans = await studio3.harness.snapshot(PlanDoc, owner, BG);
      assert.equal(Object.values(plans?.plans ?? {})[0]?.acceptances?.[0]?.at, historicalCreated + historicalRanMs);
    } finally {
      await studio3.close();
    }
  } finally {
    await fixture.close();
  }
});

test("a completed standalone Work cannot relink an unrelated multi-step Plan on a mixed restart", { timeout: 30_000 }, async () => {
  const fixture = await startEngine();
  const models = scriptedModels(() => say("Fixture reply."));
  let studio: Awaited<ReturnType<typeof openStudio>> | undefined;
  try {
    studio = await openStudio(fixture, models, "mixed-plans");
    const owner = conversationId((await studio.conversations.create("Mixed Plans")).id)!;
    const delegated = (await studio.conversations.create("One Work")).id;
    const planned = (await studio.conversations.create("Planned Work")).id;
    const multi = await studio.harness.commit(async tx => {
      const plans = await tx.doc(PlanDoc, owner);
      const single = delegationPlan(plans, "u1", "Single delegation", { kind: "general" }, "delivered");
      const id = `p${plans.next++}`;
      plans.order.push(id);
      plans.plans[id] = {
        id, goal: "Two-step research", revision: 2, state: "active",
        steps: [
          { id: "source", title: "Source", revision: 2, dependsOn: [], status: "running" },
          { id: "read", title: "Read", revision: 2, dependsOn: ["source"], status: "pending" },
        ],
      };
      const work = await tx.doc(WorkDoc, owner);
      const unit = { title: "Fixture", mode: "general", anchor: 0, created: Date.now(), reported: [] } as const;
      work.units.u1 = { ...unit, reported: [], status: "done", origin: "one", conversation: delegated, plan: single.id, step: "delegate", stepRevision: 1 };
      work.units.u2 = { ...unit, reported: [], status: "running", origin: "two", conversation: planned, plan: id, step: "source", stepRevision: 2 };
      return id;
    }, BG);
    await studio.close();
    studio = await openStudio(fixture, models, "mixed-plans");
    const plans = await studio.harness.snapshot(PlanDoc, owner, BG);
    const work = await studio.harness.snapshot(WorkDoc, owner, BG);
    assert.equal(plans?.order.length, 2);
    assert.deepEqual([work?.units.u2?.plan, work?.units.u2?.step, work?.units.u2?.stepRevision], [multi, "source", 2]);
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
