// Plan changes are checked at the durable Work consumer, not only in the Plan projection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const opening = (messages: readonly Message[]) => {
  const first = messages.find(message => message.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
};

async function until(check: () => Promise<boolean>, what: string) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`);
    await delay(20);
  }
}

test("a check-only Plan revision retains a running producer and its exact downstream delivery", { timeout: 45_000 }, async () => {
  const fixture = await startEngine();
  const original = "The source measured 7 bps of costs. This sample is not an independent holdout. Original tail retained.";
  let finish: (() => void) | undefined;
  let consumed = "";
  const steps = (check: string) => [{ id: "source", title: "Read the source", assignee: { kind: "general" }, deliverable: "The complete source and its qualification", check }];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    if (opening(messages).includes("Hold the original source until released")) {
      return new Promise<AssistantMessage>(resolve => {
        finish = () => resolve(say(original));
        signal?.addEventListener("abort", () => resolve(say("Producer interrupted.")), { once: true });
      });
    }
    if (last.role === "user" && text === "Define the source plan") return call("plan_set", { goal: "Keep the source qualification", steps: steps("Check back before presenting it") });
    if (last.role === "user" && text === "Reword only the check") return call("plan_set", { plan: "p1", why: "Clarify when to present the source.", goal: "Keep the source qualification", steps: steps("Check back before presenting the source") });
    if (last.role === "user" && text === "Read the returned source and deliver") return call("work_result", { unit: "u1", section: "answer" });
    if (last.role === "toolResult" && last.toolName === "work_result") {
      consumed = String(JSON.parse(text).text ?? "");
      return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: consumed, evidence: ["u1"] });
    }
    return say(consumed || "Plan recorded.");
  });
  const studio = await openStudio(fixture, models, "plan-check-return");
  try {
    const made = await studio.conversations.create();
    const id = conversationId(made.id)!;
    const parent = await studio.conversations.conversation(made.id);
    await studio.conversations.send(made.id, "Define the source plan");
    await studio.harness.waitForIdle(BG);
    const unit = await studio.extensions.work.start(studio.harness, parent, "held-source", { plan: "p1", step: "source", title: "Source producer", objective: "Hold the original source until released.", budget: { tool_calls: 5, wall_seconds: 60 } }, BG);
    await until(async () => finish !== undefined, "the producer's model call");
    const before = (await studio.harness.snapshot(WorkDoc, id, BG))!.units[unit.name]!;
    await studio.conversations.send(made.id, "Reword only the check");
    await until(async () => (await studio.harness.snapshot(PlanDoc, id, BG))?.plans.p1?.revision === 2, "the new check-back wording");
    finish!();
    await until(async () => ["done", "discarded"].includes((await studio.harness.snapshot(WorkDoc, id, BG))?.units[unit.name]?.status ?? ""), "the producer's returned result");
    const after = (await studio.harness.snapshot(WorkDoc, id, BG))!.units[unit.name]!;
    assert.equal(after.status, "done", "wording must not discard a valid running producer's result");
    assert.equal(after.conversation, before.conversation, "no replacement execution was started");
    assert.equal(after.stepRevision, before.stepRevision);
    assert.ok(after.resultRef?.entry, "the handback has an immutable parent publication");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(made.id, "Read the returned source and deliver");
    await studio.harness.waitForIdle(BG);
    assert.equal(consumed, original, "the downstream reader gets the complete original and qualification");
    const plan = (await studio.harness.snapshot(PlanDoc, id, BG))!.plans.p1!;
    assert.equal(plan.steps[0]!.revision, before.stepRevision, "the execution contract keeps its identity");
    assert.equal(plan.steps[0]!.status, "delivered");
    assert.equal(plan.steps[0]!.delivery?.summary, original);
    assert.match(plan.steps[0]!.delivery?.evidence[0] ?? "", /^work:\d+\/u1@\d+$/);
  } finally {
    finish?.();
    await studio.close();
    await fixture.close();
  }
});

test("Plan resume after restart respects independent pauses and later explicit ownership", { timeout: 45_000 }, async () => {
  const fixture = await startEngine();
  const calls = new Map<string, number>();
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const first = opening(messages);
    const worker = ["Hold independent work", "Hold inherited work"].find(label => first.includes(label));
    if (worker) {
      calls.set(worker, (calls.get(worker) ?? 0) + 1);
      return new Promise<AssistantMessage>(resolve => signal?.addEventListener("abort", () => resolve(say("Paused controlled work.")), { once: true }));
    }
    if (last.role === "user" && text === "Define two independent steps") return call("plan_set", { goal: "Preserve control ownership", steps: [{ id: "independent", title: "Independent work" }, { id: "inherited", title: "Inherited work" }] });
    return say("Recorded.");
  });
  let studio = await openStudio(fixture, models, "plan-pause-owner");
  try {
    const made = await studio.conversations.create();
    const id = conversationId(made.id)!;
    await studio.conversations.send(made.id, "Define two independent steps");
    await studio.harness.waitForIdle(BG);
    let parent = await studio.conversations.conversation(made.id);
    const independent = await studio.extensions.work.start(studio.harness, parent, "independent", { plan: "p1", step: "independent", title: "Independent work", objective: "Hold independent work.", budget: { tool_calls: 8, wall_seconds: 60 } }, BG);
    const inherited = await studio.extensions.work.start(studio.harness, parent, "inherited", { plan: "p1", step: "inherited", title: "Inherited work", objective: "Hold inherited work.", budget: { tool_calls: 8, wall_seconds: 60 } }, BG);
    await until(async () => calls.size === 2, "both controlled model calls");
    await studio.extensions.work.stop(studio.harness, parent, independent.name, "pause", BG);
    await studio.extensions.work.plan(studio.harness, parent, "p1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    const before = Object.fromEntries(calls);
    await studio.close();
    studio = await openStudio(fixture, models, "plan-pause-owner");
    parent = await studio.conversations.conversation(made.id);
    const units = async () => (await studio.harness.snapshot(WorkDoc, id, BG))!.units;
    assert.equal((await units())[independent.name]!.status, "paused");
    await studio.extensions.work.plan(studio.harness, parent, "p1", "resume", BG);
    await until(async () => (calls.get("Hold inherited work") ?? 0) > before["Hold inherited work"]!, "the Plan-owned work to resume");
    assert.equal((await units())[independent.name]!.status, "paused", "Plan resume cannot resume an independently paused unit");
    assert.equal(calls.get("Hold independent work"), before["Hold independent work"], "its model was not called again");
    assert.equal((await units())[inherited.name]!.conversation, inherited.conversation, "resume uses the original execution");
    // An explicit unit pause also owns a unit that the Plan already paused.
    await studio.extensions.work.plan(studio.harness, parent, "p1", "pause", BG);
    await studio.extensions.work.stop(studio.harness, parent, inherited.name, "pause", BG);
    await studio.harness.waitForIdle(BG);
    const already = Object.fromEntries(calls);
    await studio.extensions.work.plan(studio.harness, parent, "p1", "resume", BG);
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(Object.fromEntries(calls), already, "explicitly paused work stays idle");
    assert.ok(Object.values(await units()).every(unit => unit.status === "paused"));
    await studio.extensions.work.plan(studio.harness, parent, "p1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    assert.ok(Object.values(await units()).every(unit => unit.status === "stopped"), "cancel closes both kinds of pause");
  } finally {
    await studio.close();
    await fixture.close();
  }
});

test("a stale step dispatches a new Work even when the old attempt used the same contract and inputs", { timeout: 45_000 }, async () => {
  const fixture = await startEngine();
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Make the repair fixture") {
      return call("plan_set", { goal: "Schedule the affected step", steps: [
        { id: "source", title: "Source", assignee: { kind: "general" }, dispatch: { objective: "Read the frozen source." } },
      ] });
    }
    return say("I completed the assigned reading.");
  });
  const studio = await openStudio(fixture, models, "stale-step-attempt");
  try {
    const conversation = await studio.conversations.create();
    const owner = conversationId(conversation.id)!;
    const works = async () => (await studio.harness.snapshot(WorkDoc, owner, BG))?.units ?? {};
    await studio.conversations.send(conversation.id, "Make the repair fixture");
    await until(async () => (await works()).u1?.status === "done", "initial dispatch");
    const old = (await works()).u1!;
    await studio.harness.commit(async tx => {
      const plan = (await tx.doc(PlanDoc, owner)).plans.p1!;
      plan.steps[0]!.status = "stale";
      await studio.extensions.work.wakePlan(tx, owner, plan);
    }, BG);
    await until(async () => (await works()).u2?.status === "done", "new dispatch for the stale contract");
    const next = await works();
    assert.deepEqual(Object.keys(next), ["u1", "u2"]);
    assert.equal(old.attempt, next.u2!.attempt, "the execution contract and input fingerprint are unchanged");
    assert.notEqual(old.origin, next.u2!.origin, "the dispatch owns a new attempt identity");
    assert.notEqual(old.conversation, next.u2!.conversation);
  } finally {
    await studio.close();
    await fixture.close();
  }
});
