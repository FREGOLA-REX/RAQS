import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { FOLLOWUPS_PROMPT, answerAside, suggestFollowups } from "../src/agent/aside.ts";
import { ConversationsDoc, TurnDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });
const followup = (messages: readonly Message[]) => messages.some(message => message.role === "system" && typeof message.content === "string" && message.content.includes(FOLLOWUPS_PROMPT));

test("requested follow-ups use the caller's visible cut without tools or parent writes and charge their own request", async () => {
  let calls = 0;
  const studio = await openStudio(fixture, scriptedModels(({ messages, tools, text }) => {
    if (!followup(messages)) return say("Only the supplied limit is known; no result was measured.");
    calls++; assert.deepEqual(tools, ["record_next_questions"], "only the typed record, never an action");
    const packet = JSON.parse(text); assert.ok(packet.snapshot.frames.some((frame: { kind: string; text: string }) => frame.kind === "raqs.user" && frame.text.includes("23 units")));
    return call("record_next_questions", { questions: ["Which original establishes the limit?", "What remains unmeasured?"] });
  }), "followups-owned", { switches: { turn_end_reading: "off" } });
  try {
    const { id } = await studio.conversations.create("Source limits"); await studio.conversations.send(id, "The supplied source limit is 23 units."); await studio.harness.waitForIdle(BG);
    const conversation = await studio.conversations.conversation(id), cut = Number((await conversation.context(BG)).entries.at(-1)!.id);
    const state = async () => JSON.stringify({ entries: (await conversation.context(BG)).entries, turn: await studio.harness.snapshot(TurnDoc, conversation.id, BG), plan: await studio.harness.snapshot(PlanDoc, conversation.id, BG), work: await studio.harness.snapshot(WorkDoc, conversation.id, BG), index: await studio.harness.snapshot(ConversationsDoc, BG) });
    const before = await state(), root = (await studio.harness.snapshot(TurnDoc, conversation.id, BG))!.root, usage = await studio.engine.modelBudgetStatus(root);
    const reply = await suggestFollowups(studio, id, cut);
    assert.equal(reply.questions.length, 2); assert.equal(reply.snapshot.through_entry, cut); assert.match(reply.request, /^followups:/);
    assert.equal((await studio.engine.modelBudgetStatus(reply.request)).calls, 1); assert.deepEqual(await studio.engine.modelBudgetStatus(root), usage);
    assert.equal(await state(), before); assert.equal(calls, 1);
  } finally { await studio.close(); }
});

test("zero questions is valid; malformed or duplicate data and returned actions fail without executing or retrying", async () => {
  let reply: Record<string, unknown> | string = { questions: [] }, tool = false, calls = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { calls++; return tool ? call("write", { path: "notes/not-run.md", content: "No action" }) : typeof reply === "string" ? say(reply) : call("record_next_questions", reply as never); }), "followups-shape");
  try {
    const { id } = await studio.conversations.create(); assert.deepEqual((await suggestFollowups(studio, id, null)).questions, []);
    // Text instead of the record, and records the reader refuses: too many, repeated, not text, too long, an extra key.
    for (const value of ['{"questions":["Asked in the message instead"]}', { questions: ["a", "b", "c", "d"] }, { questions: ["Same question", "same   question"] }, { questions: [23] }, { questions: ["x".repeat(321)] }, { questions: [], authority: "new permissions" }]) {
      reply = value; const before = calls; await assert.rejects(suggestFollowups(studio, id, null), /questions/); assert.equal(calls, before + 1);
    }
    tool = true; await assert.rejects(suggestFollowups(studio, id, null), /unavailable tool/);
    assert.equal(studio.files.read(`conversations/${id}/notes/not-run.md`), null);
    assert.equal((await (await studio.conversations.conversation(id)).context(BG)).entries.length, 0);
  } finally { await studio.close(); }
});

test("a stale cut and numerical admission stop dispatch nothing; the public route retains authentication and exact errors", async () => {
  let called = 0;
  const studio = await openStudio(fixture, scriptedModels(() => { called++; return call("record_next_questions", { questions: [] }); }), "followups-admission");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const { id } = await studio.conversations.create(); await assert.rejects(suggestFollowups(studio, id, 1), /conversation changed/); assert.equal(called, 0);
    const url = `http://127.0.0.1:${gateway.port}/api/conversations/${id}/followups`;
    const post = (body: unknown, token = gateway.token) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": token }, body: JSON.stringify(body) });
    assert.equal((await post({ at: null }, "wrong")).status, 403); assert.equal((await post({})).status, 400);
    studio.settings.setModelLimits({ request: { tokens: 0 } }); const refused = await post({ at: null }); assert.equal(refused.status, 409); assert.equal((await refused.json()).code, "budget_exhausted"); assert.equal(called, 0);
    studio.settings.setModelLimits({}); const response = await post({ at: null }); assert.equal(response.status, 200); assert.deepEqual((await response.json()).questions, []); assert.equal(called, 1);
  } finally { await gateway.close(); await studio.close(); }
});

test("follow-ups and side answers share the same bounded in-flight owner, and cancellation releases only its call", async () => {
  let calls = 0, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  const studio = await openStudio(fixture, scriptedModels(async ({ signal, messages }) => { calls++; await Promise.race([held, new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))]); return followup(messages) ? call("record_next_questions", { questions: [] }) : say("The visible context names one limit."); }), "followups-concurrent");
  try {
    const { id } = await studio.conversations.create(), abort = new AbortController();
    const first = suggestFollowups(studio, id, null, abort.signal), second = answerAside(studio, id, "Explain the visible context.");
    for (let i = 0; i < 200 && calls < 2; i++) await delay(10); assert.equal(calls, 2);
    await assert.rejects(suggestFollowups(studio, id, null), /already running/); abort.abort(); await assert.rejects(first, /abort/i);
    release(); await second; assert.deepEqual((await suggestFollowups(studio, id, null)).questions, []);
    assert.equal((await (await studio.conversations.conversation(id)).context(BG)).entries.length, 0);
  } finally { release(); await studio.close(); }
});
