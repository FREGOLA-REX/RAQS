// The test session's check of §59 across a restart (platform design §59, §59.3), beside the owner's lifecycle tests: a
// plan paused with its coordinator's study unit mid-turn, a unit its coordinator paused, and a unit waiting on the user,
// then the Studio closed and opened again on the same root. The pause must survive the restart as it was made (who
// paused what, the study paused, the question open); resuming on the new Studio must reach what the pause reached and
// nothing else; and the waiting unit, answered afterwards, must finish on its first question with one answer.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import type { Studio } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

async function until(check: () => Promise<boolean>, what: string, ms = 60_000, state?: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${state ? `; seen: ${JSON.stringify(await state())}` : ""}`);
    await delay(50);
  }
}

const json = (message: Message | undefined): Record<string, any> => {
  if (!message || message.role !== "toolResult") return {};
  const text = (message.content[0] as { text: string }).text;
  return text.startsWith("{") ? JSON.parse(text) : {};
};

// Each conversation is told apart by its first input, its objective.
const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
};

test("a paused plan survives a restart as it was paused, resumes what the pause reached, and its waiting unit finishes on its first question (§59)", async () => {
  // The study agent's turns are held open: its unit is mid-turn when the plan pauses and again after the resume.
  const held: { release: () => void }[] = [];
  const hold = (answer: AssistantMessage, signal?: AbortSignal) =>
    new Promise<AssistantMessage>((resolve) => {
      held.push({ release: () => resolve(answer) });
      signal?.addEventListener("abort", () => resolve(answer), { once: true });
    });
  const studyInputs: string[] = [];
  const appendixInputs: string[] = [];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Read the report in parts")) return call("data_prepare_example", { professional: true });
      if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes('"request"'))
        return call("study_draft", { objective: "Momentum IC.", dataset: json(last).id, auto_fields: [], budget: { experiments: 2 } });
      if (last.role === "toolResult" && text.includes('"prepared_by_agent"'))
        return call("work_start", { title: "Momentum", research: true, objective: "Measure momentum IC.", study_draft: json(last).draft_id });
      if (last.role === "toolResult" && text.includes("Started u1")) return call("work_start", { title: "Read part two", objective: "Read part two of the report." });
      if (last.role === "toolResult" && text.includes("Started u2")) return call("work_stop", { unit: "u2", mode: "pause" });
      const results = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      if (results.includes("Stopped u2") && !results.includes("Started u3")) return call("work_start", { title: "Read the appendix", objective: "Read the appendix of the report." });
      return say("Waiting for the readers.");
    }
    if (objective.includes("Work: Momentum")) {
      if (last.role === "user") studyInputs.push(text);
      return last.role === "user" ? hold(say("Measuring."), signal) : say("Measuring.");
    }
    if (objective.includes("Read part two")) return last.role === "user" ? call("ask_user", { question: "Which part?" }) : say("Waiting.");
    if (objective.includes("Read the appendix")) {
      if (last.role !== "user") return say("Waiting.");
      appendixInputs.push(text);
      return text.includes('Answer to your question "Which edition?"') ? say("Read the 2024 edition's appendix.") : call("ask_user", { question: "Which edition?" });
    }
    if (last.role === "user" && text === "Plan the reading") return call("plan_set", { goal: "Reading", steps: [{ id: "read", title: "Read the report" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings.", plan: "p1", step: "read" });
    return say("Noted.");
  });

  let studio: Studio = await openStudio(fixture, models, "pause-restart");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the reading");
    const top = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    await until(async () => (await top()).u1 !== undefined, "the coordinator to start");
    const coordinator = conversationId((await top()).u1!.conversation)!;
    const below = async () => (await studio.harness.snapshot(WorkDoc, coordinator, BG))?.units ?? {};
    const question = async (name: string) => (await studio.harness.snapshot(UnitInfoDoc, conversationId((await below())[name]!.conversation)!, BG))?.question;
    const studyState = async () => (await studio.engine.study((await below()).u1!.studyId!)).state;
    const statuses = async () => Object.fromEntries(Object.entries(await below()).map(([name, unit]) => [name, [unit.status, unit.pausedBy ?? null]]));
    const seen = async () => ({ top: await top(), below: await below(), held: held.length, studyInputs, appendixInputs });
    await until(
      async () => held.length === 1 && (await below()).u2?.status === "paused" && (await below()).u3?.status === "waiting_input" && (await top()).u1?.status === "running",
      "the study mid-turn, part two paused by its coordinator, the appendix waiting on the user",
      60_000,
      seen,
    );
    const asked = (await question("u3"))!;
    assert.equal(asked.answered, false);

    await studio.extensions.work.plan(studio.harness, await studio.conversations.conversation(id), "p1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    const paused = { u1: ["paused", "parent"], u2: ["paused", null], u3: ["paused", "parent"] };
    assert.deepEqual(await statuses(), paused, "the pause reached the study and the appendix; part two stays paused on its own");
    assert.equal(await studyState(), "paused");

    // The restart: the same root, a new Studio.
    await studio.close();
    for (const turn of held.splice(0)) turn.release();
    studio = await openStudio(fixture, models, "pause-restart");
    assert.equal((await top()).u1?.status, "paused", "the coordinator is still paused after the restart");
    assert.deepEqual(await statuses(), paused, "who paused what survives the restart");
    assert.equal(await studyState(), "paused", "and the study is still paused, not cancelled");
    assert.deepEqual(await question("u3"), asked, "the appendix's question is still open, unchanged");

    await studio.extensions.work.plan(studio.harness, await studio.conversations.conversation(id), "p1", "resume", BG);
    await until(async () => held.length === 1, "the study to continue after the restart", 60_000, seen);
    assert.equal(await studyState(), "running", "the study begins again with its unit");
    assert.deepEqual(await statuses(), { u1: ["running", null], u2: ["paused", null], u3: ["waiting_input", null] }, "the resume reaches what the pause reached, not part two");
    assert.match(studyInputs.at(-1)!, /The work above you was resumed[\s\S]*\[Source: the platform/);
    assert.deepEqual(await question("u3"), asked, "the resume answered nothing");
    assert.equal(appendixInputs.length, 1, "and handed the appendix nothing");

    // The user's answer, given after the resume, reaches the first question and finishes the appendix.
    await studio.extensions.work.send(studio.harness, (await studio.harness.conversation(coordinator, BG))!, "u3", "2024", false, BG, asked.id);
    await until(async () => (await below()).u3?.status === "done", "the appendix to finish on its answer", 60_000, seen);
    assert.equal(appendixInputs.length, 2, "one question, one answer");
    assert.match(appendixInputs[1]!, /Answer to your question "Which edition\?"[\s\S]*2024/);
    assert.equal((await question("u3"))?.answered, true);
    assert.equal((await below()).u2?.status, "paused", "part two still waits on its coordinator");
  } finally {
    for (const turn of held) turn.release();
    await studio.close();
  }
});
