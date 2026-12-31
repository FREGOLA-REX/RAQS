// A campaign cutoff uses the existing conversation/unit controls and stays fenced to its own request identity.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { TurnDoc, conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { RESEARCHER } from "../src/strategies/researcher.ts";
import { EngineError } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
  // This control-only fixture has no numerical campaign. Supply its explicit host identity projection.
  const actual = fixture.engine.client.roundBrief.bind(fixture.engine.client);
  fixture.engine.client.roundBrief = async id => ["round-expired", "old-round"].includes(id)
    ? { round: id, index: 1, campaign: 1, campaign_id: "controlled-cutoff-campaign", strategy: { id: "controlled-strategy", name: "Controlled cutoff" }, direction: { name: "Read", meaning: "Controlled lifecycle only" }, summary: "Controlled lifecycle fixture", handoff: "Read existing evidence." }
    : actual(id);
});
after(async () => { await fixture.close(); });

async function until(check: () => Promise<boolean>) {
  const end = Date.now() + 10_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, "campaign control did not settle");
    await delay(10);
  }
}

function holdReads() {
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  const pending = new Map<string, boolean>();
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (name !== "workspace.overview") return original(name, args, scope, id, origin, signal);
    pending.set(id, false);
    return new Promise((_resolve, reject) => {
      const abort = () => { pending.set(id, true); reject(new EngineError("cancelled", "Held read interrupted", 409)); };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  return { pending, restore: () => { fixture.engine.client.call = original; } };
}

for (const queued of [false, true]) test(`an expired round stops its coordinator and units${queued ? " while preserving a later queued user question" : ""}`, async () => {
  const studio = await openStudio(fixture, scriptedModels(({ messages, last }) => {
    // A work report may be delivered alongside the user's queued input; both are part of the actual model context.
    if (messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Explain what was completed"))) return say("The later user question was preserved.");
    const coordinator = JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run the rounds of automatic research");
    if (coordinator && last.role === "user") return call("work_start", { title: "Read evidence", objective: "Read existing evidence." });
    if (last.role === "user" || (last.role === "toolResult" && last.toolName === "work_start")) return call("workspace_overview", {});
    return say("Partial evidence retained.");
  }), "round-cutoff");
  const held = holdReads();
  try {
    const created = await studio.conversations.create();
    await studio.conversations.startRound(created.id, { round: "round-expired", number: 1, text: "Read before research.", handoff: "Read existing evidence, then prepare the study.", agent: RESEARCHER });
    await until(async () => held.pending.size === 2);
    if (queued) await studio.conversations.send(created.id, "Explain what was completed, without new research.", { requestId: "later-question", steer: false });
    await studio.conversations.stopRound(created.id, "round-expired");
    await until(async () => [...held.pending.values()].every(Boolean) && !(await studio.conversations.busy(created.id)));
    const work = await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG);
    assert.equal(work?.units.u1?.status, "stopped");
    const messages = (await (await studio.conversations.conversation(created.id)).context(BG)).messages;
    if (queued) assert.match(JSON.stringify(messages), /The later user question was preserved/);
  } finally { await studio.close(); held.restore(); }
});

test("a stale round cutoff leaves a later user request and its unit running", async () => {
  const studio = await openStudio(fixture, scriptedModels(({ last }) => last.role === "user" ? call("workspace_overview", {}) : say("Read.")), "stale-round-cutoff");
  const held = holdReads();
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    await studio.harness.commit(async (tx) => { (await tx.doc(TurnDoc, parent.id)).root = "round:old-round"; }, BG);
    const old = await studio.extensions.work.start(studio.harness, parent, "old", { title: "Old round", objective: "Read." }, BG);
    await studio.harness.commit(async (tx) => { (await tx.doc(TurnDoc, parent.id)).root = "later-user-request"; }, BG);
    const later = await studio.extensions.work.start(studio.harness, parent, "later", { title: "User's later work", objective: "Read." }, BG);
    await until(async () => held.pending.size === 2);
    await studio.conversations.stopRound(created.id, "old-round");
    const work = await studio.harness.snapshot(WorkDoc, parent.id, BG);
    assert.equal(work?.units[old.name]?.status, "stopped");
    assert.equal(work?.units[later.name]?.status, "running");
    assert.equal((await studio.harness.snapshot(TurnDoc, parent.id, BG))?.root, "later-user-request");
    assert.equal([...held.pending.values()].filter(Boolean).length, 1);
    await studio.extensions.work.stop(studio.harness, parent, later.name, "cancel", BG);
  } finally { await studio.close(); held.restore(); }
});
