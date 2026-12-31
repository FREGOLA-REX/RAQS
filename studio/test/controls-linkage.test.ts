// Controls across levels at once (platform design §59): one plan whose steps are a team and a coordinator with a unit of
// its own, paused, resumed, revised and cancelled from the product, each read at every level it reaches.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { openPlans, PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, proposeBuild, retireTestAgents, say, scriptedModels, startEngine, transcript } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

async function until(check: () => Promise<boolean>, what: string, ms = 60_000, explain?: () => Promise<unknown>) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${explain ? `\n${JSON.stringify(await explain(), null, 1).slice(0, 6000)}` : ""}`);
    await delay(50);
  }
}

/** A conversation is told apart by its first input: the note of running work names the units a conversation started. */
const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
};

test("a plan with a team step and a coordinator step: pause, resume, revise and cancel reach every level they should", async () => {
  // Members and the reader hold their turns open, so they are running when the plan is controlled; an abort ends a held
  // turn, as a pause or a cancel does.
  const held: { who: string; release: () => void }[] = [];
  const hold = (who: string, signal?: AbortSignal) =>
    new Promise<AssistantMessage>((resolve) => {
      const answer = say(`${who}: working.`) as AssistantMessage;
      held.push({ who, release: () => resolve(answer) });
      signal?.addEventListener("abort", () => resolve(answer), { once: true });
    });
  // Work reports that open a turn of the conversation's own agent: a stop the user made on the page opens none (X2).
  const woken: string[] = [];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective === "Plan the two lines" && last.role === "user" && text.startsWith("[Work unit")) woken.push(text.split("\n")[0]!);
    // A member's first input carries the team question too, so members are recognized before the lead.
    if (objective.includes("idea A for the team")) return last.role === "user" ? hold("member A", signal) : say("member A: working.");
    if (objective.includes("idea B for the team")) return last.role === "user" ? hold("member B", signal) : say("member B: working.");
    if (objective.includes("Which idea holds better")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: [{ title: "Idea A", brief: "Work on idea A for the team." }, { title: "Idea B", brief: "Work on idea B for the team." }] });
      return say("Waiting for the members.");
    }
    if (objective.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Read the report in parts")) return call("work_start", { title: "Read part one", objective: "Read part one of the report." });
      return say("Waiting for the reader.");
    }
    if (objective.includes("Read part one of the report")) return last.role === "user" ? hold("reader", signal) : say("reader: working.");
    // The conversation's own agent.
    const steps = (reading: string, deliverable?: string) => [{ id: "team", title: "Compare two ideas with a team" }, { id: "coord", title: reading, ...(deliverable ? { deliverable } : {}) }];
    if (last.role === "user" && text === "Plan the two lines") return call("plan_set", { goal: "Two lines", steps: steps("Coordinate the reading") });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("team_start", { title: "Two ideas", question: "Which idea holds better, A or B, on this material?", topology: "diverge", kind: "work", plan: "p1", step: "team" });
    if (last.role === "toolResult" && last.toolName === "team_start") return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings.", plan: "p1", step: "coord" });
    if (last.role === "user" && text === "Change the reading step") return call("plan_set", { plan: "p1", why: "Read the appendix in place of the prior source.", goal: "Two lines", steps: steps("Coordinate the reading of the appendix instead", "Appendix findings only"), restart: ["coord"] });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-linkage");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const top = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    const below = async (name: string) => {
      const unit = (await top())[name];
      return unit ? ((await studio.harness.snapshot(WorkDoc, conversationId(unit.conversation)!, BG))?.units ?? {}) : {};
    };
    const view = async () => {
      const shape = (units: Record<string, { status: string; pausedBy?: string; title: string }>) => Object.fromEntries(Object.entries(units).map(([name, unit]) => [`${name} ${unit.title}`, `${unit.status}${unit.pausedBy ? ` (${unit.pausedBy})` : ""}`]));
      return { top: shape(await top()), team: shape(await below("u1")), coordinator: shape(await below("u2")) };
    };
    const explain = async () => ({ ...(await view()), held: held.map((item) => item.who), transcript: transcript((await parent.context(BG)).messages).slice(-3000) });

    const activityCount = async () => {
      await studio.extensions.facts.flush();
      const act = (await studio.engine.workActivity(14)) as unknown as { nodes: Record<string, { units: number; working: number; outcomes: { done: number; partial: number; ended: number } }> };
      return act.nodes["research-assistant"] ?? { units: 0, working: 0, outcomes: { done: 0, partial: 0, ended: 0 } };
    };

    await studio.conversations.send(id, "Plan the two lines");
    await until(async () => held.length === 3, "both members and the reader to be at work", 60_000, explain);
    assert.deepEqual(await view(), {
      top: { "u1 Two ideas": "running", "u2 Coordinate the reading": "running" },
      team: { "u1 Idea A": "running", "u2 Idea B": "running" },
      coordinator: { "u1 Read part one": "running" },
    });
    // CX-RA-X3-KEY: all 5 concurrent nested units (team + 2 members + coord + reader) MUST count as working=5!
    const act5 = await activityCount();
    assert.equal(act5.units, 5);
    assert.equal(act5.working, 5, `all 5 concurrent nested units must count as working: ${JSON.stringify(act5)}`);

    // Pausing the plan pauses its team and its coordinator, and what each of them started.
    await studio.extensions.work.plan(studio.harness, parent, "p1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(await view(), {
      top: { "u1 Two ideas": "paused (plan)", "u2 Coordinate the reading": "paused (plan)" },
      team: { "u1 Idea A": "paused (parent)", "u2 Idea B": "paused (parent)" },
      coordinator: { "u1 Read part one": "paused (parent)" },
    }, "the pause reached the members and the reader");
    assert.deepEqual(woken, [], "the conversation's agent is not woken by the units the user paused with the plan");
    const notices = (await parent.context(BG)).messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[On the page, the user paused it")).length;
    assert.equal(notices, 2, "it reads each paused unit's report with its next request");

    // Resuming it resumes all of it.
    await studio.extensions.work.plan(studio.harness, parent, "p1", "resume", BG);
    await until(async () => held.length === 6, "both members and the reader to continue", 60_000, explain);
    await until(async () => Object.values((await view()).team).every((status) => status === "running") && Object.values((await view()).coordinator).every((status) => status === "running"), "every resumed unit to read as running", 10_000, explain);
    assert.equal((await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!.state, "active");

    // Revising the reading step discards its coordinator, and the work that coordinator started ends with it.
    await studio.conversations.send(id, "Change the reading step");
    await until(async () => (await top()).u2?.status === "discarded", "the coordinator to be discarded", 30_000, explain);
    await studio.harness.waitForIdle(BG);
    assert.equal((await top()).u1?.status, "running", "the team, on a step the revision kept, goes on");
    assert.deepEqual((await view()).coordinator, { "u1 Read part one": "stopped" }, "the discarded coordinator's reader is stopped, not left running");
    // CX-RA-X3-KEY: only coord + reader ended (2); team + 2 members MUST stay working=3!
    const act3 = await activityCount();
    assert.equal(act3.units, 5);
    assert.equal(act3.working, 3, `team + 2 members must stay working=3 after coord revise: ${JSON.stringify(act3)}`);

    // Cancelling the plan ends the team and its members.
    await studio.extensions.work.plan(studio.harness, parent, "p1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    assert.deepEqual((await view()).team, { "u1 Idea A": "stopped", "u2 Idea B": "stopped" });
    assert.equal((await top()).u1?.status, "stopped");
    const act0 = await activityCount();
    assert.equal(act0.working, 0, `all 5 units ended after cancel: ${JSON.stringify(act0)}`);
    assert.equal(act0.outcomes.ended, 5);
    assert.deepEqual(woken, [], "nor by the team the user cancelled with the plan");
    // The page keeps the cancelled plan as what happened, its work under it (§228); agents read only open plans.
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/work`, { headers: { "x-raqs-token": gateway.token } });
      const work = (await response.json()) as { plans: { id: string; state: string; steps: unknown[] }[]; units: { name: string; plan?: string }[] };
      assert.deepEqual(work.plans.map((plan) => [plan.id, plan.state, plan.steps.length]), [["p1", "cancelled", 2]]);
      assert.ok(work.units.every((unit) => unit.plan === "p1"), JSON.stringify(work.units.map((unit) => [unit.name, unit.plan])));
    } finally {
      await gateway.close();
    }
    assert.deepEqual(openPlans(await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG)), [], "nothing open for the agent");
    for (const item of held) item.release();
  } finally {
    await studio.close();
  }
});

test("a revision that discards a working coordinator ends its work: no reminder wakes it and nothing it would do next happens", async () => {
  // C1 on integrated-16 (10-30): a coordinator with steps of its own still open was discarded by a plan revision; its
  // supervisor saw no stop request (the revision set none), found those steps open and reminded it, and it went on,
  // started a new reader and delivered. Here the coordinator plans, starts a reader and holds; reminded, it would start
  // a second reader.
  const aborted = new Set<string>();
  const held: { who: string; release: () => void }[] = [];
  const reminded: string[] = [];
  const hold = (who: string, signal: AbortSignal | undefined) =>
    new Promise<AssistantMessage>((resolve) => {
      held.push({ who, release: () => resolve(say(`${who}: working.`) as AssistantMessage) });
      signal?.addEventListener("abort", () => { aborted.add(who); resolve(say(`${who}: stopped.`) as AssistantMessage); }, { once: true });
    });
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("required work is still open")) {
        reminded.push(text);
        return call("work_start", { title: "Read part two", objective: "Read part two of the report." });
      }
      if (last.role === "user" && text.includes("Read the report in parts")) return call("plan_set", { goal: "Read the report", steps: [{ id: "parts", title: "Read both parts" }] });
      if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Read part one", objective: "Read part one of the report." });
      // Its reader's report wakes it, and it works on that turn when the revision comes: the supervisor is then waiting
      // for its delegated work, not for its own submission.
      if (last.role === "user" && text.includes('Work unit u1 "Read part one"')) return hold("coordinator", signal);
      return say("Waiting for the readers.");
    }
    if (objective.includes("Read part one of the report")) return say("reader: part one read.");
    if (objective.includes("Read part two of the report")) return say("reader two: part two read.");
    if (last.role === "user" && text === "Plan the reading") return call("plan_set", { goal: "Reading", steps: [{ id: "coord", title: "Coordinate the reading" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings.", plan: "p1", step: "coord" });
    if (last.role === "user" && text === "Change the reading step") return call("plan_set", { plan: "p1", why: "Limit the reading to appendix findings.", goal: "Reading", steps: [{ id: "coord", title: "Coordinate the reading of the appendix instead", deliverable: "Appendix findings only" }], restart: ["coord"] });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-discard-working");
  try {
    const { id } = await studio.conversations.create();
    const top = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    const below = async () => {
      const unit = (await top()).u1;
      return unit ? ((await studio.harness.snapshot(WorkDoc, conversationId(unit.conversation)!, BG))?.units ?? {}) : {};
    };
    await studio.conversations.send(id, "Plan the reading");
    await until(async () => held.length === 1, "the coordinator to be at work on its reader's report", 60_000, async () => ({ held: held.map((item) => item.who) }));
    await studio.conversations.send(id, "Change the reading step");
    await until(async () => (await top()).u1?.status === "discarded", "the coordinator to be discarded", 30_000);
    await studio.harness.waitForIdle(BG);
    for (const item of held) item.release();
    await studio.harness.waitForIdle(BG);
    assert.deepEqual([...aborted], ["coordinator"], "the discard reached the coordinator's model call");
    assert.deepEqual(reminded, [], "no reminder wakes a discarded coordinator");
    const readers = Object.fromEntries(Object.entries(await below()).map(([name, unit]) => [`${name} ${unit.title}`, unit.status]));
    assert.deepEqual(readers, { "u1 Read part one": "done" }, "nothing the discarded coordinator would have done next happened");
    assert.equal((await top()).u1?.status, "discarded");
  } finally {
    await studio.close();
  }
});

test("an organization change while an agent's work goes on: its unit keeps the skills it started with, even for later work, and the agent's next unit reads the change", async () => {
  const catalog = (messages: readonly Message[]) =>
    messages
      .filter((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("[Skills mounted"))
      .map((message) => message.content as string)
      .join("\n");
  const seen: { work: string; turn: number; citations: boolean }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const objective = opening(messages);
    if (objective.includes("Read the report and cite pages")) {
      if (last.role === "user") seen.push({ work: objective.includes("second reading") ? "second unit" : "first unit", turn: messages.filter((message) => message.role === "user").length, citations: catalog(messages).includes("(method-pages)") });
      return say("Read: momentum persists (p. 4).");
    }
    if (last.role === "user" && text === "Have the reader read it") return call("work_start", { title: "Reading", objective: "Read the report and cite pages.", agent: "agent-reader" });
    if (last.role === "user" && text === "Have the reader read it again") return call("work_start", { title: "Second reading", objective: "Read the report and cite pages, a second reading.", agent: "agent-reader" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-organization");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await proposeBuild(studio.engine, { build_id: "build-test", asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
    };
    await adopt("agent-reader", {
      kind: "agent",
      name: "Report Reader",
      scope: "Reads broker reports",
      content: {
        role: { owns: ["Reading reports"], notOwns: ["Trading"] },
        instructions: "Read the broker report you are handed and list its hypotheses, each with its page.",
        capabilities: ["research"],
        card: { summary: "Reads broker reports", tags: [] },
        samples: ["Read a report", "List hypotheses"],
      },
    });
    await adopt("method-pages", { kind: "skill", name: "Page Citations", scope: "citing report pages", content: { instructions: "Cite the page of every claim as p. N." } });
    const mount = async (mounts: string[], why: string) => {
      const now = await studio.engine.organization();
      await studio.engine.editOrganization({ nodes: { ...now.tree.nodes, "agent-reader": { ...now.tree.nodes["agent-reader"]!, mounts } } }, now.version, why);
    };
    await mount(["method-pages"], "Mount page citations on the reader");

    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const units = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    await studio.conversations.send(id, "Have the reader read it");
    await until(async () => (await units()).u1?.status === "done", "the reader's unit to finish", 30_000, async () => ({ units: await units(), transcript: transcript((await parent.context(BG)).messages).slice(-2000) }));
    await studio.harness.waitForIdle(BG);

    // The user takes the skill off the reader while the conversation goes on.
    await mount([], "Take page citations off the reader");
    // More work for the finished unit continues it with what it started with.
    await studio.extensions.work.send(studio.harness, parent, "u1", "Also read page five.", false, BG);
    await until(async () => seen.length === 2 && (await units()).u1?.status === "done", "the follow-up to finish", 30_000, async () => ({ seen, units: await units() }));
    await studio.harness.waitForIdle(BG);
    // New work for the agent reads the organization as it is now.
    await studio.conversations.send(id, "Have the reader read it again");
    await until(async () => seen.length === 3 && (await units()).u2?.status === "done", "the second unit to finish", 30_000, async () => ({ seen, units: await units() }));
    await studio.harness.waitForIdle(BG);
    await studio.extensions.facts.flush();
    const orgAct = (await studio.engine.workActivity(14)) as unknown as { nodes: Record<string, { working: number }> };
    assert.equal(orgAct.nodes["agent-reader"]?.working ?? 0, 0, "second agent-reader unit finished and flushed cleanly");

    assert.deepEqual(
      seen.map(({ work, citations }) => [work, citations]),
      [["first unit", true], ["first unit", true], ["second unit", false]],
      "the started unit keeps its pinned skills through later work; the next unit reads the change",
    );
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("taking back the turn that set a plan going with a team and a coordinator cancels all of it, down to the members and the reader", async () => {
  const held: { release: () => void }[] = [];
  const hold = (who: string, signal?: AbortSignal) =>
    new Promise<AssistantMessage>((resolve) => {
      const answer = say(`${who}: working.`) as AssistantMessage;
      held.push({ release: () => resolve(answer) });
      signal?.addEventListener("abort", () => resolve(answer), { once: true });
    });
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective.includes("idea A for the team")) return last.role === "user" ? hold("member A", signal) : say("member A: working.");
    if (objective.includes("idea B for the team")) return last.role === "user" ? hold("member B", signal) : say("member B: working.");
    if (objective.includes("Which idea holds better")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: [{ title: "Idea A", brief: "Work on idea A for the team." }, { title: "Idea B", brief: "Work on idea B for the team." }] });
      return say("Waiting for the members.");
    }
    if (objective.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Read the report in parts")) return call("work_start", { title: "Read part one", objective: "Read part one of the report." });
      return say("Waiting for the reader.");
    }
    if (objective.includes("Read part one of the report")) return last.role === "user" ? hold("reader", signal) : say("reader: working.");
    if (last.role === "user" && text === "Plan the two lines") return call("plan_set", { goal: "Two lines", steps: [{ id: "team", title: "Compare two ideas with a team" }, { id: "coord", title: "Coordinate the reading" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("team_start", { title: "Two ideas", question: "Which idea holds better, A or B, on this material?", topology: "diverge", kind: "work", plan: "p1", step: "team" });
    if (last.role === "toolResult" && last.toolName === "team_start") return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings.", plan: "p1", step: "coord" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-revert");
  try {
    const { id } = await studio.conversations.create();
    const top = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    const below = async (name: string) => {
      const unit = (await top())[name];
      return unit ? ((await studio.harness.snapshot(WorkDoc, conversationId(unit.conversation)!, BG))?.units ?? {}) : {};
    };
    const statuses = async () => ({
      top: Object.values(await top()).map((unit) => unit.status),
      team: Object.values(await below("u1")).map((unit) => unit.status),
      coordinator: Object.values(await below("u2")).map((unit) => unit.status),
    });
    await studio.conversations.send(id, "Plan the two lines");
    await until(async () => held.length === 3, "both members and the reader to be at work", 60_000, statuses);
    await studio.harness.waitForIdle(BG);

    const taken = await studio.conversations.revert(id);
    assert.deepEqual(new Set(taken.units), new Set(["u1", "u2"]));
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(await statuses(), { top: ["discarded", "discarded"], team: ["stopped", "stopped"], coordinator: ["stopped"] }, "the turn's own units are discarded with it, and nothing they set going is left running");
    assert.equal(Object.keys((await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans ?? {}).length, 0, "the plan the turn made is gone");
    for (const item of held) item.release();
  } finally {
    await studio.close();
  }
});

test("a plan paused and then cancelled on the page leaves no work under way in the agents' record (X3)", async () => {
  const held: (() => void)[] = [];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    if (opening(messages).includes("Read the long report")) {
      if (last.role !== "user") return say("reader: working.");
      return new Promise<AssistantMessage>((resolve) => {
        const answer = say("reader: working.") as AssistantMessage;
        held.push(() => resolve(answer));
        signal?.addEventListener("abort", () => resolve(answer), { once: true });
      });
    }
    if (last.role === "user" && text === "Plan the reading") return call("plan_set", { goal: "Reading", steps: [{ id: "read", title: "Read the report" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Read the report", objective: "Read the long report.", plan: "p1", step: "read" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-linkage-record");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const workingSnapshot = async () => {
      await studio.extensions.facts.flush();
      const activity = (await studio.engine.workActivity(14)) as unknown as { nodes: Record<string, { working: number; outcomes: Record<string, number> }> };
      const total = Object.values(activity.nodes).reduce((sum, node) => sum + node.working, 0);
      return { total, nodes: activity.nodes };
    };
    const before = await workingSnapshot();
    assert.equal(before.total, 0, `no residual working units before X3 starts: ${JSON.stringify(before.nodes)}`);
    await studio.conversations.send(id, "Plan the reading");
    await until(async () => held.length === 1, "the reader to be at work");
    const during = await workingSnapshot();
    assert.equal(during.total, 1, `handed work with nothing back is under way: ${JSON.stringify(during.nodes)}`);
    await studio.extensions.work.plan(studio.harness, parent, "p1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    await studio.extensions.work.plan(studio.harness, parent, "p1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.status, "stopped");
    const after = await workingSnapshot();
    assert.equal(after.total, 0, `the cancelled unit's end is recorded, so nothing is left under way: ${JSON.stringify(after.nodes)}`);
    for (const release of held) release();
  } finally {
    await studio.close();
  }
});

test("discarded, reverted, and cancelled waiting_input units all record terminal return facts (no leaked working count)", async () => {
  const held: (() => void)[] = [];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const obj = opening(messages);
    if (obj.includes("Hold leaf unit")) {
      if (last.role !== "user") return say("leaf: done.");
      return new Promise<AssistantMessage>((resolve) => {
        const answer = say("leaf: done.") as AssistantMessage;
        held.push(() => resolve(answer));
        signal?.addEventListener("abort", () => resolve(answer), { once: true });
      });
    }
    if (obj.includes("Ask leaf question")) {
      return last.role === "user" ? call("ask_user", { question: "Which convention?", options: ["A", "B"], needs_user: true }) : say("waiting");
    }
    if (last.role === "user" && text === "Start discard leaf") return call("plan_set", { goal: "Leaf discard", steps: [{ id: "leaf", title: "Leaf" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]") && opening(messages) === "Start discard leaf") {
      return call("work_start", { title: "Leaf work", objective: "Hold leaf unit.", plan: "p1", step: "leaf" });
    }
    if (last.role === "user" && text === "Revise discard leaf") {
      return call("plan_set", { plan: "p1", why: "Replace leaf.", goal: "Leaf discard", steps: [{ id: "leaf", title: "Leaf v2" }], restart: ["leaf"] });
    }
    if (last.role === "user" && text === "Start revert leaf") return call("work_start", { title: "Revert leaf", objective: "Hold leaf unit." });
    if (last.role === "user" && text === "Start waiting leaf") return call("work_start", { title: "Waiting leaf", objective: "Ask leaf question." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-linkage-return-facts");
  try {
    const workingCount = async () => {
      await studio.extensions.facts.flush();
      const activity = (await studio.engine.workActivity(14)) as unknown as { nodes: Record<string, { working: number }> };
      return Object.values(activity.nodes).reduce((sum, node) => sum + node.working, 0);
    };
    assert.equal(await workingCount(), 0);

    // 1. Discarded leaf unit (no child unit to mask missing returned fact)
    const c1 = await studio.conversations.create();
    await studio.conversations.send(c1.id, "Start discard leaf");
    await until(async () => held.length === 1, "discard leaf running");
    assert.equal(await workingCount(), 1);
    await studio.conversations.send(c1.id, "Revise discard leaf");
    await studio.harness.waitForIdle(BG);
    assert.equal(await workingCount(), 0, "discarded leaf unit MUST record returned=discarded");

    // 2. Reverted leaf unit (`takenBack = true`)
    const c2 = await studio.conversations.create();
    await studio.conversations.send(c2.id, "Start revert leaf");
    await until(async () => held.length === 2, "revert leaf running");
    assert.equal(await workingCount(), 1);
    await studio.conversations.revert(c2.id);
    await studio.harness.waitForIdle(BG);
    assert.equal(await workingCount(), 0, "reverted leaf unit MUST record returned=discarded");

    // 3. Cancelled waiting_input unit (idle unit with no running supervisor)
    const c3 = await studio.conversations.create();
    const p3 = await studio.conversations.conversation(c3.id);
    await studio.conversations.send(c3.id, "Start waiting leaf");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(c3.id)!, BG))?.units.u1?.status === "waiting_input", "waiting_input unit");
    assert.equal(await workingCount(), 1);
    await studio.extensions.work.stop(studio.harness, p3, "u1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await workingCount(), 0, "cancelled waiting_input unit MUST record returned=stopped");

    for (const release of held) release();
  } finally {
    await studio.close();
  }
});

test("CX-RA-X3-RESUME: continuing a finished unit via work.send shows working=1 while running without inflating unit count", async () => {
  let releaseFollowup: (() => void) | undefined;
  let turnNum = 0;
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const obj = opening(messages);
    if (obj.includes("Read page one")) {
      if (last.role === "user" && text.includes("Also read page five")) {
        turnNum++;
        return new Promise<AssistantMessage>((resolve) => {
          const answer = say("Read page five too.") as AssistantMessage;
          releaseFollowup = () => resolve(answer);
          signal?.addEventListener("abort", () => resolve(answer), { once: true });
        });
      }
      return say("Read page one.");
    }
    if (last.role === "user" && text === "Start reader") return call("work_start", { title: "Read pages", objective: "Read page one." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "controls-linkage-resume-activity");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const units = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    const raAct = async () => {
      await studio.extensions.facts.flush();
      const act = (await studio.engine.workActivity(14)) as unknown as { nodes: Record<string, { units: number; working: number; outcomes: { done: number; partial: number; ended: number } }> };
      return act.nodes["research-assistant"] ?? { units: 0, working: 0, outcomes: { done: 0, partial: 0, ended: 0 } };
    };
    const before = await raAct();
    assert.equal(before.working, 0);

    await studio.conversations.send(id, "Start reader");
    await until(async () => (await units()).u1?.status === "done", "initial unit done");
    await studio.harness.waitForIdle(BG);
    const afterFirst = await raAct();
    assert.equal(afterFirst.units, before.units + 1);
    assert.equal(afterFirst.working, 0);
    assert.equal(afterFirst.outcomes.done, before.outcomes.done + 1);

    // Continue the completed unit via work.send and hold it in flight: MUST report working=1 and NOT increment units!
    await studio.extensions.work.send(studio.harness, parent, "u1", "Also read page five.", false, BG);
    await until(async () => turnNum === 1 && Boolean(releaseFollowup), "follow-up turn in flight");
    const duringFollowup = await raAct();
    assert.equal(duringFollowup.units, afterFirst.units, "continuing same unit MUST NOT inflate total unit count");
    assert.equal(duringFollowup.working, 1, "active continuation via work.send MUST report working=1");
    assert.equal(duringFollowup.outcomes.done, before.outcomes.done, "in-flight continuation is not counted as done yet");

    releaseFollowup!();
    await until(async () => (await units()).u1?.status === "done", "follow-up done");
    await studio.harness.waitForIdle(BG);
    const afterSecond = await raAct();
    assert.equal(afterSecond.units, afterFirst.units);
    assert.equal(afterSecond.working, 0);
    assert.equal(afterSecond.outcomes.done, before.outcomes.done + 1);
  } finally {
    await studio.close();
  }
});
