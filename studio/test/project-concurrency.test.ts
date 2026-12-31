// C12 (B07b): one project, two conversations working at once, a refresh schedule that runs while they work, one unit
// the user pauses and one the user cancels on the page, then the Studio closed and opened again on the same root. Each
// change reaches its own owner once: the refresh makes a new snapshot and leaves the running study on the one it was
// admitted on; the agents that started the units are told of the user's stops without a turn, so neither starts the
// stopped work again; nothing stopped runs after the restart; the schedule's run is recorded once; and neither
// conversation keeps an output it did not make.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { scheduleTimes, SchedulesDoc } from "../src/schedules/schedules.ts";
import type { Studio } from "../src/studio.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
  scheduleTimes.watchMs = 300;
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

const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
};
const json = (message: Message | undefined): Record<string, any> => {
  if (!message || message.role !== "toolResult") return {};
  const text = (message.content[0] as { text: string }).text;
  return text.startsWith("{") ? JSON.parse(text) : {};
};

test("two conversations of a project work at once through a refresh, a pause, a cancel and a restart; each change reaches its owner once (C12)", async () => {
  // Both units are held mid-turn, so they are running when the refresh comes and when the user stops them. A stopped
  // turn ends as a provider's does: aborted, with nothing said.
  const held: { release: () => void }[] = [];
  const hold = (answer: AssistantMessage, signal?: AbortSignal) =>
    new Promise<AssistantMessage>((resolve) => {
      held.push({ release: () => resolve(answer) });
      signal?.addEventListener("abort", () => resolve(fauxAssistantMessage([fauxText("")], { stopReason: "aborted", errorMessage: "Request was aborted" })), { once: true });
    });
  // Every model call each conversation made: a coordinator woken by a stop, or a stopped unit running again, shows here.
  const calls = { study: 0, reader: 0, momentum: 0, notes: 0 };
  let dataset = "";
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective.startsWith("Work: Momentum")) {
      calls.study += 1;
      return last.role === "user" ? hold(say("Measuring."), signal) : say("Measuring.");
    }
    if (objective.startsWith("Work: Read the notes")) {
      calls.reader += 1;
      return last.role === "user" ? hold(say("Reading."), signal) : say("Reading.");
    }
    if (objective === "Study momentum") {
      calls.momentum += 1;
      if (last.role === "user") return call("data_prepare_example", { professional: true });
      if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes('"request"')) {
        dataset = json(last).id;
        return call("study_draft", { objective: "Momentum IC.", dataset, auto_fields: [], budget: { experiments: 2 } });
      }
      if (last.role === "toolResult" && text.includes('"prepared_by_agent"')) return call("work_start", { title: "Momentum", research: true, objective: "Measure momentum IC.", study_draft: json(last).draft_id });
      return say("The study is running.");
    }
    if (objective === "Read the notes") {
      calls.notes += 1;
      return last.role === "user" ? call("work_start", { title: "Read the notes", objective: "Read the broker notes." }) : say("A reader is on it.");
    }
    return say("Noted.");
  });

  let studio: Studio = await openStudio(fixture, models, "project-concurrency");
  try {
    const project = await studio.engine.createProject({ name: "Low volatility" });
    const a = (await studio.conversations.create("Momentum", { project: project.id })).id;
    const b = (await studio.conversations.create("Notes", { project: project.id })).id;
    await studio.conversations.send(a, "Study momentum");
    await studio.conversations.send(b, "Read the notes");
    const units = async (id: string) => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {};
    const seen = async () => ({ a: await units(a), b: await units(b), held: held.length, calls });
    await until(async () => held.length === 2 && (await units(a)).u1?.status === "running" && (await units(b)).u1?.status === "running", "both units mid-turn", 60_000, seen);
    const studyId = (await units(a)).u1!.studyId!;
    // What the study was admitted on, as study_inspect reads it.
    const request = async () => JSON.stringify(((await studio.engine.call("study.inspect", { study_id: studyId }, { kind: "workspace" }, `c12-inspect-${Math.random()}`, { fixture: true })) as { request?: unknown }).request ?? null);
    const admitted = await request();
    assert.ok(admitted.includes(dataset), "the study is admitted on the snapshot its draft named");

    // The schedule runs while both work: a new snapshot, made once. The download itself is the engine's (tested there).
    const engineCall = studio.engine.call.bind(studio.engine);
    const refreshSource = studio.engine.datasetRefreshSource.bind(studio.engine);
    // The running Study uses simulated bars. Give only this fixture dataset the controlled refresh source.
    studio.engine.datasetRefreshSource = async (id) => id === dataset ? { connector: "a-share-market" } : refreshSource(id);
    let refreshes = 0;
    studio.engine.call = (async (name: string, ...rest: unknown[]) => {
      if (name !== "data.refresh") return (engineCall as (...args: unknown[]) => unknown)(name, ...rest);
      refreshes += 1;
      return { id: "data-newer", end: "2026-10-30", continuity: { differ: 0 } };
    }) as typeof studio.engine.call;
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Keep the data up to date", kind: "refresh", dataset, timing: { kind: "every", minutes: 60 }, by: "user" });
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    const runs = async () => (await studio.harness.snapshot(SchedulesDoc, BG))!.items[made.id]!.runs;
    await until(async () => ["done", "failed"].includes((await runs()).at(-1)?.outcome ?? ""), "the refresh to end");
    assert.deepEqual((await runs()).at(-1)?.refreshed, { dataset: "data-newer", end: "2026-10-30", revisions: 0 }, JSON.stringify(await runs()));
    assert.equal(refreshes, 1);
    assert.equal(await request(), admitted, "the running study keeps the snapshot it was admitted on");

    // The user pauses the study's unit in one conversation and cancels the reader in the other, on the page.
    const before = { ...calls };
    const gateway = await startGateway(studio, { port: 0 });
    const stop = async (id: string, mode: "pause" | "cancel") => {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/work/u1/stop`, { method: "POST", headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, body: JSON.stringify({ mode }) });
      assert.equal(response.status, 200, await response.text());
    };
    await stop(a, "pause");
    await stop(b, "cancel");
    await gateway.close();
    await studio.harness.waitForIdle(BG);
    await delay(500);
    await studio.harness.waitForIdle(BG);
    const stopped = { a: (await units(a)).u1!.status, b: (await units(b)).u1!.status };
    assert.deepEqual(stopped, { a: "paused", b: "stopped" });
    assert.equal((await studio.engine.study(studyId)).state, "paused");
    assert.deepEqual(calls, before, "neither coordinator is woken, and neither stopped unit runs");
    const told = async (id: string) =>
      (await (await studio.conversations.conversation(id)).context(BG)).messages
        .filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[On the page, the user"))
        .map((message) => message.content as string);
    const [pausedNote] = await told(a), [cancelledNote] = await told(b);
    assert.match(pausedNote ?? "", /^\[On the page, the user paused it; it waits where it stopped until the user resumes it: work unit u1 "Momentum"\.\]\n\[Work unit u1 "Momentum" paused\][\s\S]*Paused on request/, "its starter reads the user's pause, and the report, with its next request");
    assert.match(cancelledNote ?? "", /^\[On the page, the user cancelled it; it does not run again, and more of that work waits for the user to ask: work unit u1 "Read the notes"\.\]\n\[Work unit u1 "Read the notes" stopped\]/);
    assert.equal((await told(a)).length + (await told(b)).length, 2, "each is told once");

    // The restart: the same root, a new Studio; the held turns end with the old one.
    await studio.close();
    for (const turn of held.splice(0)) turn.release();
    studio = await openStudio(fixture, models, "project-concurrency");
    const reopenedCall = studio.engine.call.bind(studio.engine);
    studio.engine.call = (async (name: string, ...rest: unknown[]) => {
      if (name === "data.refresh") refreshes += 1;
      return (reopenedCall as (...args: unknown[]) => unknown)(name, ...rest);
    }) as typeof studio.engine.call;
    await studio.harness.waitForIdle(BG);
    await delay(1500);
    await studio.harness.waitForIdle(BG);
    assert.deepEqual({ a: (await units(a)).u1!.status, b: (await units(b)).u1!.status }, stopped, "the pause and the cancel survive the restart as they were made");
    assert.deepEqual(calls, before, "after the restart nothing stopped runs and no coordinator starts the work again");
    assert.deepEqual([Object.keys(await units(a)), Object.keys(await units(b))], [["u1"], ["u1"]], "no unit is started again");
    assert.equal((await studio.engine.study(studyId)).state, "paused", "the study waits for the user");
    assert.equal((await runs()).length, 1, "the schedule's run is recorded once, and the restart does not run it again before it is due");
    assert.equal(refreshes, 1);
    for (const id of [a, b]) assert.deepEqual((await studio.engine.outputs({ conversation: id })).outputs, [], "nothing was delivered, so nothing is kept");
  } finally {
    for (const turn of held.splice(0)) turn.release();
    await studio.close();
  }
});
