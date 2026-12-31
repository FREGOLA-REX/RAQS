import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { TeamDoc, teamDeadline } from "../src/team/team.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";
import { TURN_END } from "../src/agent/guard.ts";

async function until(check: () => Promise<boolean>, message: string, milliseconds = 5000) {
  const end = Date.now() + milliseconds;
  while (!await check()) {
    assert.ok(Date.now() < end, message);
    await delay(20);
  }
}

test("a team clock follows original parent/root ownership and never governs a later grant or read-only replay", async () => {
  const child = conversationId("12")!, lead = conversationId("11")!;
  const infos: Record<number, { name: string; parent: string; root?: string; started?: string }> = {
    [child]: { name: "u2", parent: "11", root: "original", started: "original" },
    [lead]: { name: "u1", parent: "1", root: "original", started: "original" },
  };
  let trial: number | undefined;
  const reader = { snapshot: async (doc: unknown, id: number) => {
    if (doc === BindingDoc) return { trial: trial === id };
    if (doc === UnitInfoDoc) return infos[id] ?? { name: "" };
    if (doc === TeamDoc) return { question: "Synthetic ownership boundary", pool: { toolCalls: 100, deadline: id === child ? 900 : 700 } };
    return undefined;
  } } as unknown as DocumentReader;
  assert.equal(await teamDeadline(reader, child, BG), 700, "the tighter ancestor team cap also governs nested work");
  infos[child]!.root = "new-explicit-grant";
  assert.equal(await teamDeadline(reader, child, BG), undefined, "an unrelated old team does not capture a later bounded request");
  infos[child]!.root = "original";
  trial = child;
  assert.equal(await teamDeadline(reader, child, BG), undefined, "a trial uses its sandbox clock, never an original production timestamp");
  trial = lead;
  assert.equal(await teamDeadline(reader, child, BG), undefined, "a helper cannot cross a trial's scope boundary");
  trial = undefined;
  delete infos[child]!.started;
  assert.equal(await teamDeadline(reader, child, BG), 700, "unknown historical start metadata cannot grant additional time");
});

test("an expired team deadline prevents model work and returns one truthful retained timeout receipt", async () => {
  const fixture = await startEngine();
  let teamRequests = 0, acknowledged = 0;
  const studio = await openStudio(fixture, scriptedModels(({ messages, text }) => {
    if (JSON.stringify(messages.filter(message => message.role === "system")).includes("You lead a research team")) {
      teamRequests++;
      return say("The fixture answer is ready.");
    }
    if (text.includes('[Work unit ')) acknowledged++;
    return say("The fixture receipt was read.");
  }), "expired-team-cap");
  try {
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "expired-team-fixture", {
      title: "Expired team fixture", objective: "Exercise the host's retained deadline.", mode: "team", topology: "diverge", budget: { tool_calls: 20, wall_seconds: 60 },
    }, BG, async (tx, id) => {
      const team = await tx.doc(TeamDoc, id);
      team.question = "Retain the synthetic existing board when time is exhausted";
      team.pool = { toolCalls: 200, deadline: Date.now() - 5000 };
      team.board = [{ id: "e-kept", by: "fixture", stage: 0, kind: "result", text: "Existing synthetic source record.", refs: [], informed_by: [] }];
    });
    const parentId = conversationId(parent.id)!;
    await until(async () => (await studio.harness.snapshot(WorkDoc, parentId, BG))?.units[started.name]?.status !== "running", "the expired team must settle");
    const record = (await studio.harness.snapshot(WorkDoc, parentId, BG))!.units[started.name]!;
    assert.equal(record.status, "timed_out");
    assert.equal(teamRequests, 0, "the expired assignment is checked before submitting any model input");
    assert.match(record.summary ?? "", /team.*wall-clock budget/);
    const team = (await studio.harness.snapshot(TeamDoc, conversationId(started.conversation)!, BG))!;
    assert.equal(team.board[0]!.text, "Existing synthetic source record.");
    assert.equal(team.selection, undefined);
    const conversation = await studio.conversations.conversation(parent.id);
    await until(async () => (await conversation.entries({ order: "ascending" }, 200, undefined, BG)).items.filter(entry => entry.kind === "raqs.work-report").length === 1 && acknowledged === 1, "the parent must consume one actual timeout receipt");
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG))?.toolCalls, 0);
  } finally { await studio.close(); await fixture.close(); }
});

test("a live team cap expires across its nested member and cancels both without a late answer", async () => {
  const fixture = await startEngine();
  let aborted = 0;
  const studio = await openStudio(fixture, scriptedModels(({ messages, signal }) => {
    const system = JSON.stringify(messages.filter(message => message.role === "system"));
    if (system.includes("You lead a research team") || system.includes("You complete one piece of work handed to you")) {
      return new Promise(resolve => {
        const end = () => { aborted++; resolve(say("Late fixture answer after cancellation.")); };
        if (signal?.aborted) end(); else signal?.addEventListener("abort", end, { once: true });
      });
    }
    return say("The bounded fixture receipt was read.");
  }), "nested-team-cap");
  try {
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "live-team-fixture", {
      title: "Live team fixture", objective: "Exercise the team cap and descendant cancellation.", mode: "team", topology: "diverge", budget: { tool_calls: 20, wall_seconds: 60 },
    }, BG, async (tx, id) => {
      const team = await tx.doc(TeamDoc, id);
      team.question = "Retain the bounded synthetic work";
      team.pool = { toolCalls: 200, deadline: Date.now() + 1500 };
    });
    const lead = (await studio.harness.conversation(conversationId(started.conversation)!, BG))!;
    const member = await studio.extensions.work.start(studio.harness, lead, "nested-cap-member", { title: "Waiting member", objective: "Wait for the host boundary.", budget: { tool_calls: 5, wall_seconds: 60 } }, BG);
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))?.units[started.name]?.status === "timed_out", "the team's own deadline must cap the lead");
    await until(async () => ["stopped", "timed_out", "failed"].includes((await studio.harness.snapshot(WorkDoc, lead.id, BG))?.units[member.name]?.status ?? ""), "the same cap must settle the nested member");
    assert.ok(aborted > 0, "active generation is cancelled through its actual model signal");
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(member.conversation)!, BG);
    assert.ok(!info?.answer?.includes("Late fixture answer"));
    const parentView = await studio.conversations.conversation(parent.id);
    const text = JSON.stringify((await parentView.context(BG)).messages);
    assert.ok(!text.includes("Late fixture answer"));
  } finally { await studio.close(); await fixture.close(); }
});

test("the post-answer semantic check is cancelled at the same team deadline", async () => {
  const fixture = await startEngine();
  let inspecting = 0, inspectionAborted = false;
  const studio = await openStudio(fixture, scriptedModels(({ messages, text, signal }) => {
    const system = JSON.stringify(messages.filter(message => message.role === "system"));
    if (system.includes(TURN_END.slice(0, 60))) {
      if (!text.includes("post-answer-budget-marker")) return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Unrelated fixture receipt." });
      inspecting++;
      return new Promise(resolve => {
        const fallback = setTimeout(() => resolve(call("record_turn_end", { ended: "no_verdict", why: "The slow fixture read ended without cancellation." })), 3000);
        const stop = () => { clearTimeout(fallback); inspectionAborted = true; resolve(call("record_turn_end", { ended: "no_verdict", why: "The owned fixture inspection was cancelled." })); };
        if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
      });
    }
    return say("The original fixture source was read.");
  }, { readsTurnEnds: true }), "post-answer-cap");
  try {
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "post-answer-fixture", {
      title: "Bounded source check", objective: "Exercise post-answer-budget-marker.", mode: "team", topology: "diverge", budget: { tool_calls: 20, wall_seconds: 60 },
    }, BG, async (tx, id) => {
      const team = await tx.doc(TeamDoc, id);
      team.question = "Bound the fixture's complete assignment";
      team.pool = { toolCalls: 200, deadline: Date.now() + 1200 };
    });
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))?.units[started.name]?.status === "timed_out", "the post-answer model read must remain inside the original clock");
    assert.equal(inspecting, 1);
    assert.ok(inspectionAborted, "the actual documents-model signal is cancelled rather than abandoned");
  } finally { await studio.close(); await fixture.close(); }
});
