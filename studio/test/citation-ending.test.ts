// Actual Studio/Engine ending edges; controlled replies establish mechanics, not professional or native quality.
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { TURN_GUARD } from "../src/shared/speakers.ts";
import { call, say, scriptedModels, startEngine, openStudio } from "./support.ts";

const bad = "art-1234567890abcdef1234567890";
const answer = `The recorded result remains qualified. [${bad}]`;
const execution = (studio: Awaited<ReturnType<typeof openStudio>>): ExecutionSnapshot => ({ model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Deliver the recorded result with its evidence reference.", extensions: studio.extensions.agent({ capabilities: ["research"] }, "unit", false).map(item => item.name), binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } });

test("both public sandbox arms complete identity correction through the same ending owner, and healthy arms add no model check", async () => {
  const fixture = await startEngine();
  let good = "", readings = 0, corrections = 0;
  const models = scriptedModels(({ text, tools }) => {
    if (tools.includes("record_turn_end")) { readings++; return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }); }
    if (text.includes(TURN_GUARD)) { corrections++; return say(`The recorded result remains qualified. [${good}]`); }
    return say(text.includes("healthy") ? `Qualified. [${good}]` : answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "citation-sandbox");
  try {
    good = await studio.engine.captureExperience({ by: "controlled-test" }, { answer: "Qualified original." });
    const before = await studio.spend.today();
    const deps = studio.replays();
    const first = await deps.sandbox(execution(studio), "controlled baseline arm"), second = await deps.sandbox(execution(studio), "controlled changed arm");
    assert.equal(first?.answer, `The recorded result remains qualified. [${good}]`);
    assert.equal(second?.answer, first?.answer);
    assert.equal(readings, 2); assert.equal(corrections, 2);
    assert.equal((await studio.spend.today()).runs - before.runs, 2, "continuations remain inside their original two sandbox runs");
    const healthy = await deps.sandbox(execution(studio), "healthy arm");
    assert.equal(healthy?.answer, `Qualified. [${good}]`); assert.equal(readings, 2);
  } finally { await studio.close(); await fixture.close(); }
});

for (const mode of ["off", "shadow"] as const) test(`the public sandbox citation barrier respects turn_end_reading=${mode}`, async () => {
  const fixture = await startEngine(); let lookups = 0, readings = 0, actors = 0, corrections = 0;
  const models = scriptedModels(({ text, tools }) => {
    if (tools.includes("record_turn_end")) {
      readings++;
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 });
    }
    actors++; if (text.includes(TURN_GUARD)) corrections++;
    return say(answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, `citation-mode-${mode}`, { switches: { turn_end_reading: mode } });
  const lookup = studio.engine.evidenceIdentities.bind(studio.engine);
  studio.engine.evidenceIdentities = async (...args) => { lookups++; return lookup(...args); };
  try {
    const spent = (await studio.spend.today()).runs;
    const result = await studio.replays().sandbox(execution(studio), "Deliver the qualified recorded result.");
    assert.equal(result?.answer, answer, "the same original answer is preserved in both modes");
    assert.equal(actors, 1); assert.equal(corrections, 0, "neither mode submits an identity correction");
    assert.equal((await studio.spend.today()).runs - spent, 1);
    const records = studio.runtime.shadows({ key: "turn_end_reading" });
    if (mode === "off") {
      assert.equal(lookups, 0); assert.equal(readings, 0); assert.deepEqual(records, []);
    } else {
      assert.equal(lookups, 1); assert.equal(readings, 1); assert.equal(records.length, 1);
      assert.deepEqual(records[0]!.would, { reference: bad, sandbox: true });
    }
  } finally { studio.engine.evidenceIdentities = lookup; await studio.close(); await fixture.close(); }
});

test("ordinary turns and actual Work endings use the same reference finding without new study or numeric work", async () => {
  const fixture = await startEngine(); let good = "", readings = 0;
  const models = scriptedModels(({ text, tools }) => {
    if (tools.includes("record_turn_end")) {
      readings++;
      return call("record_turn_end", text.includes('"status":"unknown"') ? { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 } : { ended: "comes_back_to_the_user", why: "Delivered with an existing reference." });
    }
    return say(text.includes(TURN_GUARD) || text.includes("unknown record") ? `Qualified. [${good}]` : answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "citation-turn-work");
  try {
    good = await studio.engine.captureExperience({ by: "controlled-test" }, { answer: "Qualified original." });
    const created = await studio.conversations.create("Citation ending", { autoTitle: false });
    await studio.conversations.send(created.id, "Deliver a qualified recorded result.");
    for (let i = 0; i < 50; i++) {
      await studio.harness.waitForIdle(BG);
      const parent = await studio.conversations.conversation(created.id);
      const texts = (await parent.context(BG)).messages.flatMap(message => message.role === "assistant" ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []);
      if (texts.at(-1) === `Qualified. [${good}]` && !studio.extensions.turnEnd.reading(parent.id)) break;
      await delay(10);
    }
    const parent = await studio.conversations.conversation(created.id);
    const texts = (await parent.context(BG)).messages.flatMap(message => message.role === "assistant" ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []);
    assert.equal(texts.at(-1), `Qualified. [${good}]`);
    const started = await studio.extensions.work.start(studio.harness, parent, "citation-work", { title: "Qualified original", objective: "Deliver the recorded result." }, BG);
    for (let i = 0; i < 300; i++) {
      if ((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units[started.name]?.status === "done") break;
      await delay(10);
    }
    const unit = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
    assert.equal(unit.status, "done"); assert.equal(unit.summary, `Qualified. [${good}]`);
    assert.ok(readings >= 3);
  } finally { await studio.close(); await fixture.close(); }
});

test("a discussion is not a proof citation and repeated unknown citations stop at the existing reminder allowance", async () => {
  const fixture = await startEngine(); let readings = 0, actors = 0;
  const models = scriptedModels(({ text, tools }) => {
    if (tools.includes("record_turn_end")) { readings++; return call("record_turn_end", text.includes("Discussion only") ? { ended: "comes_back_to_the_user", why: "This identifier is discussed, not used as evidence." } : { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }); }
    actors++; return say(text.includes("discussion") ? `Discussion only: this unknown identifier is not proof. [${bad}]` : answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "citation-bounded");
  try {
    const deps = studio.replays();
    const discussed = await deps.sandbox(execution(studio), "discussion");
    assert.match(discussed!.answer, /Discussion only/); assert.equal(readings, 1); assert.equal(actors, 1);
    const repeated = await deps.sandbox(execution(studio), "repeat an identity fault");
    assert.equal(repeated?.answer, answer); assert.equal(actors, 4, "two continuations, not a new allowance on each answer");
    // The final answer is read once more, without another continuation: whether its reference still does not resolve (§220).
    assert.equal(readings, 4); assert.equal(repeated?.reminders, 2); assert.equal(typeof repeated?.unresolved, "string");
    assert.equal(discussed?.unresolved, null, "a discussed identifier is no unresolved citation");
  } finally { await studio.close(); await fixture.close(); }
});

test("citation continuations cannot restart the original absolute sandbox deadline", async () => {
  const fixture = await startEngine(); let elapsed = 0, readings = 0, actors = 0;
  const initial = Date.now();
  const models = scriptedModels(({ tools }) => {
    if (tools.includes("record_turn_end")) { readings++; elapsed = readings * 4 * 60_000; return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }); }
    actors++; return say(answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "citation-deadline");
  const clock = mock.method(Date, "now", () => initial + elapsed);
  try {
    assert.equal(await studio.replays().sandbox(execution(studio), "bounded source arm"), undefined);
    assert.equal(readings, 2); assert.equal(actors, 2, "the second reading reaches the original eight-minute deadline before another continuation");
  } finally { clock.mock.restore(); await studio.close(); await fixture.close(); }
});

test("closing the existing ending owner aborts its sandbox reading and prevents later replay dispatch", async () => {
  const fixture = await startEngine(), began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof call>>();
  let aborted = false, actors = 0;
  const models = scriptedModels(({ tools, signal }) => {
    if (tools.includes("record_turn_end")) { signal?.addEventListener("abort", () => { aborted = true; held.resolve(call("record_turn_end", { ended: "no_verdict", why: "Cancelled." })); }, { once: true }); began.resolve(); return held.promise; }
    actors++; return say(answer);
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "citation-close");
  const deps = studio.replays(), running = deps.sandbox(execution(studio), "held source arm").catch(error => error);
  try {
    await Promise.race([began.promise, delay(5000, undefined, { ref: false }).then(() => { throw new Error("The controlled identity reading was not reached"); })]); await studio.close(); await running;
    assert.equal(aborted, true); assert.equal(actors, 1);
    assert.equal(await deps.sandbox(execution(studio), "late changed arm"), undefined); assert.equal(actors, 1);
  } finally { held.resolve(call("record_turn_end", { ended: "no_verdict", why: "Cancelled." })); await running; await studio.close(); await fixture.close(); }
});
