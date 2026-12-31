// Shadow (platform design §61.7): a switch in shadow computes its decision, acts as off, and records what it would have
// done, listed by the runtime control and its route. Each of the first four keys is checked for both: no effect on the
// work, and the record written and listed.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { ROOT } from "../src/agents/organization.ts";
import { startGateway } from "../src/http/server.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { recordLoss, call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const system = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

test("turn_end_reading shadow: the answer is read and the reminder it would send is recorded, not sent", async () => {
  const judged: string[] = [];
  const models = scriptedModels(
    ({ messages, text }) => {
      if (system(messages).includes("ended its turn in a research conversation")) {
        judged.push(text);
        return call("record_turn_end", { ended: "stopped_early", why: "said what it would do and stopped" });
      }
      return say("I'll check the adopted strategy next.");
    },
    { readsTurnEnds: true },
  );
  const studio = await openStudio(fixture, models, "shadow-turn-end", { switches: { turn_end_reading: "shadow" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check my adopted strategy");
    await until(() => studio.runtime.shadows({ key: "turn_end_reading" }).length > 0, "the shadow record");
    await studio.harness.waitForIdle(BG);
    const entries = (await (await studio.conversations.conversation(id)).context(BG)).entries;
    assert.ok(judged.length > 0, "the answer was read");
    assert.ok(!entries.some((entry) => entry.kind === "raqs.turn-guard"), "no reminder reached the conversation");
    const [record] = studio.runtime.shadows({ key: "turn_end_reading" });
    const would = record!.would as { verdict: { ended: string }; reminder: string | null };
    assert.equal(would.verdict.ended, "stopped_early");
    assert.match(would.reminder ?? "", /this request still has unfinished work: said what it would do and stopped/);
    assert.equal(record!.conversation, id);
    assert.ok(record!.root && record!.digest.length === 16);
    // The route lists it by key and by request.
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const listed = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/runtime/shadow?key=turn_end_reading&root=${encodeURIComponent(record!.root!)}`, { headers: { "x-raqs-token": gateway.token } })).json()) as { shadows: { key: string }[] };
      assert.deepEqual(listed.shadows.map((item) => item.key), ["turn_end_reading"]);
      const none = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/runtime/shadow?key=method_entries`, { headers: { "x-raqs-token": gateway.token } })).json()) as { shadows: unknown[] };
      assert.deepEqual(none.shadows, []);
    } finally {
      await gateway.close();
    }
  } finally {
    await studio.close();
  }
});

test("method_entries shadow: neither the turn that hands work on nor the Planner is shown the entries; both are recorded", async () => {
  const METHOD = "When a comparison uses index members: check point-in-time membership before any study.";
  const seen: { caller?: string; brief?: string } = {};
  const models = scriptedModels(({ messages, last, text }) => {
    if (system(messages).includes("You plan work for the agent that called you")) {
      if (last.role === "user") seen.brief = text;
      return last.role === "user" ? call("plan_propose", { goal: "Compare", steps: [{ id: "compare", title: "Compare the two signals", assignee: { kind: "self" } }] }) : say("Plan handed in.");
    }
    if (last.role === "user" && text.includes("index members")) {
      seen.caller = system(messages);
      return call("plan_make", { goal: "Compare", request: "Compare momentum and reversal on index members." });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "shadow-methods", { switches: { method_entries: "shadow" } });
  try {
    const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "test" } });
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare momentum and reversal on index members");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(seen.caller!, /Methods for handing work on/, "the caller is not shown them");
    assert.doesNotMatch(seen.brief!, /Methods for this kind of work/, "the Planner is not shown them");
    const records = studio.runtime.shadows({ key: "method_entries" });
    assert.ok(records.length >= 2, `the caller's turn and the Planner's brief are both recorded (${records.length})`);
    for (const record of records) {
      const would = record.would as { shown: string[]; listed: string[] };
      assert.ok([...would.shown, ...would.listed].includes(String(saved.id)), "each names the entry it would have shown");
    }
  } finally {
    await studio.close();
  }
});

test("memory_maintainer shadow: a run decides as it would, the engine checks each change and writes none, and the events stay waiting", async () => {
  const outcomes: { tool: string; error: boolean; text: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (!system(messages).includes("You keep the organization's memory read by the right agents")) return say("Noted.");
    if (last.role === "toolResult") outcomes.push({ tool: last.toolName, error: Boolean(last.isError), text });
    const entry = /(memory-[0-9a-f]+)/.exec(messages.find((message) => message.role === "user") ? JSON.stringify(messages.find((message) => message.role === "user")!.content) : "")?.[1];
    const events = [...JSON.stringify(messages.find((message) => message.role === "user")?.content ?? "").matchAll(/event-[0-9]+/g)].map((match) => match[0]);
    // A widening the evidence does not reach is refused as it would be on; a retirement is checked and not written.
    if (last.role === "user") return call("memory_rescope", { entry: entry!, readers: { scope: "all" }, reason: "Everyone should read it", evidence: [] });
    if (last.role === "toolResult" && last.toolName === "memory_rescope") return call("memory_retire", { entry: entry!, reason: "Only this agent's work, now finished", evidence: [entry!] });
    if (last.role === "toolResult" && last.toolName === "memory_retire") return call("memory_done", { events: [...new Set(events)], outcome: "Retired: it concerned finished work" });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "shadow-maintainer", { switches: { memory_maintainer: "shadow" } });
  try {
    // Exercise the live background owner. A stopped maintainer cannot accept another run.
    const saved = await studio.engine.saveMemory({ scope: "agent", owner: "research-assistant", kind: "lesson", text: "Broker reports put their tables at the end", source: { conversation: "test" } });
    const waiting = (await studio.engine.memoryEvents(true)).events.map((event) => event.id);
    assert.ok(waiting.length > 0, "saving for one agent leaves an event");
    studio.extensions.maintainer.nudge();
    await until(() => studio.runtime.shadows({ key: "memory_maintainer" }).some((record) => (record.would as { op?: string }).op === "done"), "the automatic shadow decision");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(outcomes.map((item) => [item.tool, item.error]), [["memory_rescope", true], ["memory_retire", false], ["memory_done", false]]);
    assert.match(outcomes[0]!.text, /memory_evidence|Widening/, "the engine refused the widening, as it would on");
    assert.ok((await studio.engine.memoryEntries()).entries.some((entry) => entry.id === saved.id), "the entry is not retired");
    assert.deepEqual((await studio.engine.memoryChanges()).changes, [], "no change is recorded");
    assert.deepEqual((await studio.engine.memoryEvents(true)).events.map((event) => event.id), waiting, "the events stay waiting");
    const records = studio.runtime.shadows({ key: "memory_maintainer" }).map((record) => record.would as { op: string; entries?: { id: string }[] });
    assert.deepEqual(records.map((record) => record.op), ["retire", "done"], "the change and the decision are recorded");
    assert.equal(records[0]!.entries?.[0]?.id, saved.id);
    await until(async () => !(await studio.extensions.maintainer.once()), "the completed run to leave already shadowed events alone");
    assert.deepEqual(studio.runtime.shadows({ key: "memory_maintainer" }).map((record) => (record.would as { op: string }).op), ["retire", "done"], "waiting events are not processed twice");
  } finally {
    await studio.close();
  }
});

test("group_learning shadow: a defect at the group layer is judged and not learned, and what would have been pooled is recorded", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const prompt = system(messages);
    if (prompt.includes("Say whether the message is feedback")) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (prompt.includes("You evaluate the loss of one request")) {
      return recordLoss({
        defects: [{ component: "proc", severity: "major", node: ROOT, layer: "group", what: "The data check went out without the membership rule it needed." }],
        evidence: "answer",
        redo: "fixed",
        task_specific: false,
        reasons: "The user pointed out the check missed point-in-time membership.",
        focus: "How data checks are handed on.",
        usage: [],
      });
    }
    return say(last.role === "user" && text.includes("wrong") ? "You are right; I will check membership." : "Momentum held up on the SSE 50.");
  });
  const studio = await openStudio(fixture, models, "shadow-group", { switches: { group_learning: "shadow" } });
  try {
    assert.ok(!(studio.extensions.engine.learning.tools ?? []).some((tool) => tool.name === "organization_propose"), "a learning study is offered what it is offered with the switch off");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Does momentum hold on the SSE 50?");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "That's wrong: the check never looked at point-in-time membership.");
    await studio.harness.waitForIdle(BG);
    for (let round = 0; round < 6 && (await studio.curator.checkOnce()); round++);
    const doc = await studio.harness.snapshot(CuratorDoc, BG);
    const judged = Object.values(doc?.judged ?? {}).find((item) => item.trigger === "feedback");
    assert.deepEqual([judged?.learn, Object.keys(doc?.signals ?? {}).length], [false, 0], "judged, not learned, as with the switch off");
    const [record] = studio.runtime.shadows({ key: "group_learning" });
    const would = record!.would as { pooled: { layer: string; node: string }; set_aside: { layer: string }[] };
    assert.deepEqual([would.pooled.layer, would.pooled.node], ["group", ROOT], "the group defect it would have pooled under");
    assert.deepEqual(would.set_aside.map((defect) => defect.layer), ["group"]);
    assert.equal(record!.conversation, id);
  } finally {
    await studio.close();
  }
});

test("tool_ranking shadow: find loads what BM25 chose, and what the retrieval core would have chosen is recorded beside it; bm25 records nothing", async () => {
  for (const state of ["shadow", "bm25"] as const) {
    const found: string[] = [];
    const models = scriptedModels(({ last, text }) => {
      if (last.role === "user" && text === "Find the backtest tool") return call("find", { query: "backtest a trading strategy after costs", kinds: ["tool"] });
      if (last.role === "toolResult" && last.toolName === "find") return (found.push(text), say("Found it."));
      return say("Done.");
    });
    const studio = await openStudio(fixture, models, `shadow-tools-${state}`, { switches: { tool_loading: "tiered", retrieval: "hybrid", tool_ranking: state } });
    try {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Find the backtest tool");
      await studio.harness.waitForIdle(BG);
      const first = /Tools loaded, yours from now on in this conversation:\n- ([a-z_]+):/.exec(found[0] ?? "")?.[1];
      assert.ok(first, "find loaded tools");
      if (state === "bm25") {
        await delay(500);
        assert.deepEqual(studio.runtime.shadows({ key: "tool_ranking" }), [], "nothing is ranked twice");
        continue;
      }
      await until(() => studio.runtime.shadows({ key: "tool_ranking" }).length > 0, "the shadow record");
      const [record] = studio.runtime.shadows({ key: "tool_ranking" });
      const would = record!.would as { query: string; bm25: { loaded: string[] }; core: { loaded: string[] } };
      assert.equal(would.query, "backtest a trading strategy after costs");
      assert.equal(would.bm25.loaded[0], first, "what find loaded is BM25's choice, recorded beside the core's");
      assert.ok(Array.isArray(would.core.loaded), "what the core would have loaded");
    } finally {
      await studio.close();
    }
  }
});
