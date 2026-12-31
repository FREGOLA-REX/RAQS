// The user's own conversations by what was said in them (platform design §171): a request found by a word of its answer,
// archived conversations included, opened at the user's entry; a conversation that changed is read again before the
// next search, a deleted one is gone, and nothing but the user's words and the answers is taken.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { startGateway } from "../src/http/server.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

type Found = { turns: { conversation: string; title: string; archived: boolean; entry: string; answer_entry: string | null; said: string; matched: { in: string; text: string } }[]; mode: string };

test("a request is found by what was said, archived or not, and the search follows the conversations as they change", async () => {
  const models = scriptedModels(({ text }) => {
    if (text.includes("momentum windows")) return say("The 60-day window beat the 20-day after costs, with turnover of 18% a month.");
    if (text.includes("小盘股")) return say("五日反转在小盘股上扣费后仍为正。");
    if (text.includes("crowding")) return say("Crowding rose in the last quarter of 2023.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "conversation-search");
  const gateway = await startGateway(studio, { port: 0 });
  const search = async (query: string, extra = "") => await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/search?q=${encodeURIComponent(query)}${extra}`, { headers: { "x-raqs-token": gateway.token } })).json() as Found;
  const settle = async (id: string) => {
    for (let tries = 0; await studio.conversations.busy(id); tries++) {
      if (tries > 1200) throw new Error("Timed out waiting for the answer");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    const english = await studio.conversations.create();
    await studio.conversations.send(english.id, "Compare momentum windows on the CSI 300");
    await settle(english.id);
    const chinese = await studio.conversations.create();
    await studio.conversations.send(chinese.id, "反转因子在小盘股上怎么样");
    await settle(chinese.id);
    await studio.conversations.update(chinese.id, { archived: true });

    const byAnswer = await search("turnover after costs");
    assert.equal(byAnswer.turns[0]?.conversation, english.id, "found by a word of the answer");
    assert.deepEqual([byAnswer.turns[0]!.said, byAnswer.turns[0]!.matched.in, byAnswer.turns[0]!.archived], ["Compare momentum windows on the CSI 300", "answer", false]);
    assert.ok(byAnswer.turns[0]!.entry && byAnswer.turns[0]!.answer_entry, "the result says where to open the conversation");
    const archived = await search("小盘股 反转");
    assert.deepEqual(archived.turns.map((turn) => [turn.conversation, turn.archived]), [[chinese.id, true]], "an archived conversation is searched");
    assert.deepEqual((await search("小盘股 反转", "&archived=0")).turns, [], "and can be left out");
    assert.ok(!(await search("Noted")).turns.some((turn) => turn.matched.text.includes("[Source")), "only the user's words and the answers are taken");

    await studio.conversations.send(english.id, "Now check crowding");
    await settle(english.id);
    const later = await search("crowding last quarter");
    assert.equal(later.turns[0]?.conversation, english.id, "a request made since the last search is found");
    assert.equal(later.turns[0]?.said, "Now check crowding");

    await studio.conversations.remove(english.id);
    assert.deepEqual((await search("turnover after costs")).turns, [], "a deleted conversation is gone");
    const empty = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/search?q=%20`, { headers: { "x-raqs-token": gateway.token } });
    assert.equal(empty.status, 400);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("shared history search isolates local conversation numbers and tracks late replies and takebacks", async () => {
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  const left = await openStudio(fixture, scriptedModels(async ({ last }) => {
    if (last.role === "user") {
      entered();
      await release;
    }
    return say("The liquidity finding was zirconium.");
  }), "history-left");
  const right = await openStudio(fixture, scriptedModels(() => say("The momentum finding was amethyst.")), "history-right");
  try {
    const a = await left.conversations.create();
    const b = await right.conversations.create();
    assert.equal(a.id, b.id, "local display identities can collide");
    assert.ok(a.uid && b.uid);
    assert.notEqual(a.uid, b.uid);
    await left.conversations.send(a.id, "liquidity");
    await started;
    assert.equal((await left.conversations.searchTurns("liquidity")).turns[0]?.answer_entry, null);
    finish();
    await left.harness.waitForIdle(BG);
    assert.equal((await left.conversations.searchTurns("zirconium")).turns[0]?.conversation, a.id);

    await right.conversations.send(b.id, "momentum");
    await right.harness.waitForIdle(BG);
    assert.equal((await right.conversations.searchTurns("amethyst")).turns[0]?.conversation, b.id);
    assert.equal((await right.conversations.searchTurns("zirconium")).turns.length, 0);
    assert.equal((await left.conversations.searchTurns("amethyst")).turns.length, 0);
    assert.deepEqual(Object.keys((await left.engine.turnsTaken()).taken).filter(uid => uid === a.uid || uid === b.uid).sort(), [a.uid, b.uid].sort());

    await left.conversations.revert(a.id);
    assert.equal((await left.conversations.searchTurns("zirconium")).turns.length, 0);
    await left.conversations.remove(a.id);
    assert.equal((await left.engine.turnsTaken()).taken[a.uid], undefined);
    assert.equal((await right.conversations.searchTurns("amethyst")).turns[0]?.conversation, b.id);
  } finally {
    finish();
    await Promise.all([left.close(), right.close()]);
  }
});
