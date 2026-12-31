import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { TurnDoc } from "../src/agent/documents.ts";
import { startGateway } from "../src/http/server.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });
const latch = () => Promise.withResolvers<void>();

test("HTTP Steer promotes one native queued input at a held tool boundary without copying it or changing the other queue", async () => {
  const entered = latch(), release = latch();
  const roots: string[] = [], seen: string[][] = [];
  let first = true;
  const studio = await openStudio(fixture, scriptedModels(async ({ messages }) => {
    const users = messages.filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : "");
    seen.push(users);
    if (first) { first = false; return call("workspace_overview", {}); }
    roots.push((await studio.harness.snapshot(TurnDoc, conversation.id, BG))!.root);
    return say(users.at(-1) ?? "Read the workspace");
  }), "queue-steer");
  const gateway = await startGateway(studio, { port: 0 });
  const { id } = await studio.conversations.create();
  const conversation = await studio.conversations.conversation(id);
  const original = studio.engine.call.bind(studio.engine);
  studio.engine.call = async (...args) => {
    if (args[0] === "workspace.overview") { entered.resolve(); await release.promise; }
    return original(...args);
  };
  const post = (path: string, body: unknown, token = gateway.token) => fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/${path}`, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": token }, body: JSON.stringify(body) });
  try {
    const active = await studio.conversations.send(id, "Read the workspace", { requestId: "start" });
    await entered.promise;
    const laterResponse = await post("messages", { text: "Then explain the available sources", requestId: "later" });
    const later = await laterResponse.json() as { submissionId: number };
    const nowResponse = await post("messages", { text: "Keep this answer to source names only", requestId: "now" });
    const now = await nowResponse.json() as { submissionId: number };
    assert.equal(laterResponse.status, 200); assert.equal(nowResponse.status, 200);
    const before = await studio.harness.snapshot(InboxDoc, conversation.id, BG);
    assert.deepEqual(before?.items.map(i => [i.id, i.mode]), [[later.submissionId, "followUp"], [now.submissionId, "followUp"]]);
    assert.equal((await studio.harness.snapshot(TurnDoc, conversation.id, BG))?.root, `${id}/start`);
    assert.equal((await post(`queue/${now.submissionId}/steer`, { activeInput: active.submissionId }, "wrong")).status, 403);
    assert.equal((await post(`queue/${now.submissionId}/steer`, {})).status, 400);
    const responses = await Promise.all([post(`queue/${now.submissionId}/steer`, { activeInput: active.submissionId }), post(`queue/${now.submissionId}/steer`, { activeInput: active.submissionId })]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    const pending = await studio.harness.snapshot(InboxDoc, conversation.id, BG);
    assert.deepEqual(pending?.items.map(i => [i.id, i.mode]), [[later.submissionId, "followUp"], [now.submissionId, "steer"]]);
    const event = await studio.conversations.follow(id);
    try { assert.deepEqual(event.snapshot.inbox, pending?.items.map(({ id, mode }) => ({ id, mode })), "native events identify queue changes without duplicating message bodies"); } finally { await event.stop(); }
    const queueResponse = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${id}/queue`, { headers: { "x-raqs-token": gateway.token } });
    assert.equal(queueResponse.status, 200);
    assert.deepEqual(await queueResponse.json(), { activeInput: active.submissionId, messages: [{ id: later.submissionId, text: "Then explain the available sources", steering: false }, { id: now.submissionId, text: "Keep this answer to source names only", steering: true }] });
    release.resolve();
    await studio.harness.waitForIdle(BG);
    assert.ok(seen[1]?.includes("Keep this answer to source names only"));
    assert.ok(!seen[1]?.includes("Then explain the available sources"));
    assert.deepEqual(roots, [`${id}/start`, `${id}/later`]);
    const entries = (await conversation.context(BG)).entries.filter(e => e.kind === "raqs.user");
    assert.deepEqual(entries.map(e => (e.data as { text: string }).text), ["Read the workspace", "Keep this answer to source names only", "Then explain the available sources"]);
    for (const input of [active.submissionId, later.submissionId, now.submissionId]) {
      const record = await (await studio.harness.submission(input as typeof active.submissionId, BG))!.status(BG);
      assert.equal(record.status, "done");
      assert.ok(entries.some(e => e.id === record.entry), "each original submission owns exactly one placed input");
    }
    assert.equal((await post(`queue/${now.submissionId}/steer`, { activeInput: active.submissionId })).status, 400);
    assert.deepEqual((await studio.harness.snapshot(InboxDoc, conversation.id, BG))?.items, []);
  } finally { release.resolve(); studio.engine.call = original; await gateway.close(); await studio.close(); }
});

test("ordinary busy messages retain FIFO and new roots, and a stale run cannot steer the next request", async () => {
  const entered = [latch(), latch()], release = [latch(), latch()];
  let calls = 0;
  const studio = await openStudio(fixture, scriptedModels(async ({ text }) => {
    const at = calls++;
    if (at < 2) { entered[at]!.resolve(); await release[at]!.promise; }
    return say(`Received: ${text}`);
  }), "queue-order");
  try {
    const { id } = await studio.conversations.create();
    const conversation = await studio.conversations.conversation(id);
    const first = await studio.conversations.send(id, "First", { requestId: "first" });
    await entered[0]!.promise;
    const second = await studio.conversations.send(id, "Second", { requestId: "second" });
    const third = await studio.conversations.send(id, "Third", { requestId: "third" });
    assert.deepEqual((await studio.harness.snapshot(InboxDoc, conversation.id, BG))?.items.map(i => i.id), [second.submissionId, third.submissionId]);
    release[0]!.resolve(); await entered[1]!.promise;
    assert.equal((await studio.harness.snapshot(LiveDoc, conversation.id, BG))?.run?.inputs[0], second.submissionId);
    await assert.rejects(studio.conversations.steerQueued(id, third.submissionId, first.submissionId), /current reply changed/);
    const { id: other } = await studio.conversations.create();
    await assert.rejects(studio.conversations.steerQueued(other, third.submissionId, second.submissionId), /current reply changed/);
    assert.equal((await studio.harness.snapshot(InboxDoc, conversation.id, BG))?.items[0]?.mode, "followUp");
    release[1]!.resolve(); await studio.harness.waitForIdle(BG);
    const entries = (await conversation.context(BG)).entries.filter(e => e.kind === "raqs.user");
    assert.deepEqual(entries.map(e => (e.data as { text: string }).text), ["First", "Second", "Third"]);
    assert.equal(calls, 3);
  } finally { release.forEach(item => item.resolve()); await studio.close(); }
});
