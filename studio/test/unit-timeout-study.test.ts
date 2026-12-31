// A study whose work unit runs out of time is paused, not failed (platform design §222): its completed runs stand, and
// more work on the unit resumes the study so it can finish. Work a loop started for itself stays failed, as its loop settles it. In C05 (B03) a study that had run all fifteen experiments
// ended `failed` this way and could never be finished, evaluated or saved.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { EngineError, type JsonObject } from "../src/engine/client.ts";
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

test("a study whose unit runs out of time is paused, and more work on the unit finishes it", { timeout: 120_000 }, async () => {
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "timeout-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "timeout-draft", {}) as JsonObject;
  const report = { verdict: "Baseline measured.", findings: ["Baseline measured."], limitations: ["Simulated control test only."], next_steps: [] };
  // Each unit's own experiment, read from its own conversation: the two studies run side by side.
  const measured = (messages: readonly { role: string; toolName?: string; content?: unknown }[]) => {
    const result = messages.findLast((message) => message.role === "toolResult" && message.toolName === "backtest_run");
    const body = Array.isArray(result?.content) ? (result!.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("") : String(result?.content ?? "");
    return (JSON.parse(body) as { artifact_id: string }).artifact_id;
  };
  let artifact = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    if (last.role === "user" && text.includes("Finish the study")) return call("study_finish", { summary: "One baseline measured.", evidence: [measured(messages)], report });
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") {
      artifact = JSON.parse(text).artifact_id;
      return call("data_describe", {});
    }
    return say("Finished.");
  });
  // Accelerated deterministic RunningClock scale exercises the exact same real 60s wall_seconds deadline in 10s real time
  // (leaving ample headroom for both studies' initial backtest_run before entering the held data_describe wait).
  const studio = await openStudio(fixture, models, "unit-timeout-study", { clock: { scale: 6 } });
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  let held = false;
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (scope.kind !== "study" || name !== "data.describe" || !artifact) return original(name, args, scope, id, origin, signal);
    // After its one experiment, the study reads on until the unit's real deadline stops it.
    held = true;
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new EngineError("cancelled", "Held read interrupted", 409));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  try {
    const parent = await studio.conversations.create();
    const handle = await studio.conversations.conversation(parent.id);
    const request = { title: "Baseline study", mode: "research" as const, objective: "Measure the baseline.", study_request: draft.request as JsonObject, budget: { wall_seconds: 60 } };
    const started = await studio.extensions.work.start(studio.harness, handle, "timed-study", request, BG);
    // The same, started by a loop for itself (the learning desk): nobody resumes it, so its loop settles it as failed.
    const desk = await studio.conversations.create();
    const deskHandle = await studio.conversations.conversation(desk.id);
    const looped = await studio.extensions.work.start(studio.harness, deskHandle, "timed-desk-study", request, BG, undefined, "learning:timed-desk");
    await until(async () => held, 30_000);
    const unit = () => studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG).then((doc) => doc!.units[started.name]!);
    const deskUnit = () => studio.harness.snapshot(WorkDoc, conversationId(desk.id)!, BG).then((doc) => doc!.units[looped.name]!);
    await until(async () => (await unit()).status === "timed_out" && (await deskUnit()).status === "timed_out", 75_000);
    const study = await studio.engine.study((await unit()).studyId!);
    assert.equal(study.state, "paused", "running out of time is not a failure of the research");
    assert.equal(study.experiments, 1, "its completed experiment stands");
    assert.equal((await studio.engine.study((await deskUnit()).studyId!)).state, "failed", "the learning desk settles its own work; a pause would be resumed by nobody");

    fixture.engine.client.call = original;
    await studio.extensions.work.send(studio.harness, handle, started.name, "Finish the study from the experiment it ran.", false, BG);
    await until(async () => (await studio.engine.study((await unit()).studyId!)).state === "completed", 30_000);
    await until(async () => (await unit()).status === "done", 30_000);
  } finally {
    fixture.engine.client.call = original;
    await studio.close();
  }
});

test("a study whose unit the user paused is held for them, which an automatic-research round then waits on (§223)", { timeout: 120_000 }, async () => {
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "held-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "held-draft", {}) as JsonObject;
  const report = { verdict: "Baseline measured.", findings: ["Baseline measured."], limitations: ["Simulated control test only."], next_steps: [] };
  let artifact = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    if (last.role === "user" && artifact && /resumed|continue/i.test(text)) return call("study_finish", { summary: "One baseline measured.", evidence: [artifact], report });
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") {
      artifact = JSON.parse(text).artifact_id;
      return call("data_describe", {});
    }
    return say("Finished.");
  });
  const studio = await openStudio(fixture, models, "unit-held-study");
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  let reading = false;
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (scope.kind !== "study" || name !== "data.describe" || !artifact) return original(name, args, scope, id, origin, signal);
    reading = true;
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new EngineError("cancelled", "Held read interrupted", 409));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  try {
    const parent = await studio.conversations.create();
    const handle = await studio.conversations.conversation(parent.id);
    const started = await studio.extensions.work.start(studio.harness, handle, "held-study", { title: "Baseline study", mode: "research", objective: "Measure the baseline.", study_request: draft.request as JsonObject }, BG);
    await until(async () => reading, 30_000);
    const unit = () => studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG).then((doc) => doc!.units[started.name]!);
    const studyId = (await unit()).studyId!;
    assert.equal(await studio.conversations.studyHeld(parent.id, studyId), false, "a running study is not held");
    await studio.extensions.work.stop(studio.harness, handle, started.name, "pause", BG);
    await until(async () => (await unit()).status === "paused");
    assert.equal((await studio.engine.study(studyId)).state, "paused");
    assert.equal(await studio.conversations.studyHeld(parent.id, studyId), true, "the user's pause holds it");
    fixture.engine.client.call = original;
    await studio.extensions.work.send(studio.harness, handle, started.name, "Continue the study from the experiment it ran.", false, BG);
    await until(async () => (await studio.engine.study(studyId)).state === "completed", 30_000);
    assert.equal(await studio.conversations.studyHeld(parent.id, studyId), false);
  } finally {
    fixture.engine.client.call = original;
    await studio.close();
  }
});
