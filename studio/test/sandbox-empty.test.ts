// Real public sandbox collection on a real Engine; all model responses are controlled local Faux messages.
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";
import { EngineProcess } from "../src/engine/process.ts";
import { ModelBudgetError } from "../src/models/budgets.ts";
import { call, say, scriptedModels, openStudio, PROJECT, PROFILE, PYTHON, type Fixture } from "./support.ts";

let fixture: Fixture;
before(async () => {
  const root = await mkdtemp(join(process.env.RAQS_SANDBOX22_EVIDENCE ?? tmpdir(), "sandbox22-owned-"));
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
  await engine.start();
  fixture = { root, engine, close: () => engine.stop() }; // Retain data/logs on both red and green.
});
after(async () => { await fixture?.close(); });

const execution = (studio: Awaited<ReturnType<typeof openStudio>>): ExecutionSnapshot => ({ model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Read the controlled input and deliver the answer.", extensions: studio.extensions.agent({ capabilities: ["research"] }, "unit", false).map(item => item.name), binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } });

for (const mode of ["on", "off", "shadow"] as const) test(`empty terminal sandbox output is unavailable with ending mode ${mode}`, async () => {
  let actors = 0, readers = 0, lookups = 0;
  const models = scriptedModels(({ tools }) => {
    if (tools.includes("record_turn_end")) { readers++; return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled reader." }); }
    actors++;
    return fauxAssistantMessage(mode === "on" ? [] : mode === "off" ? [fauxText(" \n\t ")] : [fauxThinking("Controlled internal reasoning without an answer.")], { stopReason: "stop" });
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, `empty-${mode}`, { switches: { turn_end_reading: mode } });
  const lookup = studio.engine.evidenceIdentities.bind(studio.engine);
  studio.engine.evidenceIdentities = async (...args) => { lookups++; return lookup(...args); };
  try {
    const result = await studio.replays().sandbox(execution(studio), "Deliver the controlled answer.");
    await writeFile(join(fixture.root, `empty-${mode}.json`), JSON.stringify({ mode, result: result ?? null, actors, readers, lookups }, null, 2));
    assert.equal(result, undefined, "an empty execution cannot supply a display placeholder or earlier prose to a comparison");
    assert.equal(actors, 1); assert.equal(readers, 0); assert.equal(lookups, 0);
  } finally { studio.engine.evidenceIdentities = lookup; await studio.close(); }
});

test("earlier progress does not replace an empty final assistant message", async () => {
  let actors = 0;
  const models = scriptedModels(({ last }) => {
    actors++;
    return last.role === "user"
      ? fauxAssistantMessage([fauxText("A preliminary read is in progress; no result delivered yet."), fauxToolCall("workspace_overview", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage([], { stopReason: "stop" });
  });
  const studio = await openStudio(fixture, models, "progress-then-empty", { switches: { tool_loading: "full" } });
  try {
    const result = await studio.replays().sandbox(execution(studio), "Read once, then deliver the result.");
    await writeFile(join(fixture.root, "progress-then-empty.json"), JSON.stringify({ result: result ?? null, actors }, null, 2));
    assert.equal(result, undefined); assert.equal(actors, 2);
  } finally { await studio.close(); }
});

test("healthy sandbox output keeps its answer without another lookup or model reader", async () => {
  let actors = 0, readers = 0, lookups = 0;
  const models = scriptedModels(({ tools }) => {
    if (tools.includes("record_turn_end")) { readers++; return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled reader." }); }
    actors++; return say("A complete controlled answer, qualified to its source.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "healthy");
  const lookup = studio.engine.evidenceIdentities.bind(studio.engine);
  studio.engine.evidenceIdentities = async (...args) => { lookups++; return lookup(...args); };
  try {
    const result = await studio.replays().sandbox(execution(studio), "Deliver the controlled answer.");
    assert.equal(result?.answer, "A complete controlled answer, qualified to its source.");
    assert.equal(actors, 1); assert.equal(readers, 0); assert.equal(lookups, 0);
  } finally { studio.engine.evidenceIdentities = lookup; await studio.close(); }
});

test("an empty budget-stopped execution still throws the original typed budget error", async () => {
  let actors = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { actors++; return say("Must not be dispatched."); }), "budget-priority");
  studio.settings.setModelLimits({ request: { tokens: 0 } });
  try {
    await assert.rejects(studio.replays().sandbox(execution(studio), "Read under the controlled exhausted request allowance."), error => {
      assert.ok(error instanceof ModelBudgetError); assert.equal(error.code, "budget_exhausted"); return true;
    });
    assert.equal(actors, 0);
  } finally { await studio.close(); }
});

test("a replay settles questions under the captured work's decision setting, and one left to the user stops it (§213)", async () => {
  const QUESTION = "Which universe should the check use?";
  let answered = "";
  const models = scriptedModels(({ last, text, tools }) => {
    if (tools.includes("record_turn_end")) return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled reader." });
    if (last.role === "user") return call("ask_user", { question: QUESTION, options: ["SSE 50", "CSI 300"], recommended: "SSE 50", why: "The study's data covers it" });
    if (last.role === "toolResult" && last.toolName === "ask_user") return (answered = text, text.startsWith("Decided: SSE 50") ? say("Checked on SSE 50, as decided for the user.") : say("I asked the user which universe to use."));
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "replay-decisions");
  try {
    const base = execution(studio);
    // Captured in Auto, as before §213 (no setting): the recommendation is taken and the step runs to its end.
    for (const decisions of [undefined, "auto"] as const) {
      answered = "";
      const result = await studio.replays().sandbox({ ...base, ...(decisions ? { decisions } : {}) }, "Check the universe's coverage.");
      assert.ok(result && !result.limited && !result.waiting, JSON.stringify(result));
      assert.match(result.answer, /Checked on SSE 50/, answered);
      assert.match(answered, /^Decided: SSE 50/);
    }
    // Captured asking for approval: the same question waits for the user, and the replay says so instead of answering.
    answered = "";
    const asked = await studio.replays().sandbox({ ...base, decisions: "approve" }, "Check the universe's coverage.");
    assert.ok(asked?.limited, JSON.stringify(asked));
    assert.equal(asked.waiting, QUESTION);
    assert.doesNotMatch(answered, /^Decided/, "nobody decided it for the user");
  } finally { await studio.close(); }
});

test("every agent and both arms of a replay read where learned guidance stands (§215, RSI reader §7.7)", async () => {
  const { GUIDANCE, STANDING_RULES, COPILOT, GENERAL_UNIT, STUDY_WORKER } = await import("../src/agent/prompts.ts");
  for (const [name, text] of Object.entries({ STANDING_RULES, COPILOT, GENERAL_UNIT, STUDY_WORKER })) assert.ok(text.includes(GUIDANCE), `${name} keeps the rule`);
  const seen: string[] = [];
  const models = scriptedModels(({ messages, tools }) => {
    if (tools.includes("record_turn_end")) return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled reader." });
    seen.push(messages.filter((message) => message.role === "system").map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n")).join("\n"));
    return say("Answered from the controlled input.");
  });
  const studio = await openStudio(fixture, models, "guidance-rule");
  try {
    const { id } = await studio.conversations.create("Guidance");
    await studio.conversations.send(id, "Answer from the controlled input.");
    await studio.harness.waitForIdle(BG);
    const base = execution(studio);
    await studio.replays().sandbox(base, "Deliver the controlled answer.");
    assert.ok(seen.length >= 2, `${seen.length} turns`);
    for (const text of seen) assert.ok(text.includes("Learned guidance: your Playbook or working instructions"), "the conversation and the sandboxed unit both carry it");
  } finally { await studio.close(); }
});
