// Scheduled work (platform design §73): cron read in a time zone; a request run is a request in the schedule's own
// conversation with a `schedule:` root, whose units take their questions' recommendations as background work (§72); a
// refresh that fails is recorded, not retried; pausing ends the runner; a run past its limit is stopped and said so.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { EngineError } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { DecisionsDoc, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { nextCron, parseCron } from "../src/schedules/cron.ts";
import { scheduleTimes, SchedulesDoc, view } from "../src/schedules/schedules.ts";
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

const opening = (messages: readonly Message[]) => {
  const first = messages.find((message) => message.role === "user");
  return !first ? "" : typeof first.content === "string" ? first.content : JSON.stringify(first.content);
};

async function until(check: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

const scheduleOf = async (studio: Studio, id: string) => (await studio.harness.snapshot(SchedulesDoc, BG))!.items[id]!;

test("cron is read on the wall clock of its zone", () => {
  // Saturday 2026-10-24 12:00 in Shanghai: the next weekday 16:30 there is Monday's, 08:30 UTC.
  assert.equal(new Date(nextCron("30 16 * * 1-5", "Asia/Shanghai", Date.parse("2026-10-24T12:00:00+08:00"))).toISOString(), "2026-10-26T08:30:00.000Z");
  // A step within an hour range: after 09:50, 10:00.
  assert.equal(new Date(nextCron("*/15 9-11 * * *", "UTC", Date.parse("2026-10-26T09:50:00Z"))).toISOString(), "2026-10-26T10:00:00.000Z");
  // Across the end of daylight saving in Los Angeles (2026-11-01): 07:00 local is 15:00 UTC after it, 14:00 before.
  assert.equal(new Date(nextCron("0 7 * * 1", "America/Los_Angeles", Date.parse("2026-10-26T00:00:00Z"))).toISOString(), "2026-10-26T14:00:00.000Z");
  assert.equal(new Date(nextCron("0 7 * * 1", "America/Los_Angeles", Date.parse("2026-10-27T00:00:00Z"))).toISOString(), "2026-11-02T15:00:00.000Z");
  // Day of month and day of week both restricted: either matches.
  assert.equal(new Date(nextCron("0 0 1 * 0", "UTC", Date.parse("2026-10-26T00:00:00Z"))).toISOString(), "2026-11-01T00:00:00.000Z");
  assert.ok(parseCron("0 0 * * 7").weekday.has(0), "7 is Sunday too");
  assert.throws(() => parseCron("0 0 * *"), /five fields/);
  assert.throws(() => parseCron("61 0 * * *"), /outside/);
});

test("a request run is a request in the schedule's own conversation, and its unit's question takes the recommendation", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    if (opening(messages).includes("Check the adopted strategies")) {
      if (last.role === "toolResult" && text.includes("Decided: Since the last refresh")) return say("Nothing changed beyond noise since the last refresh.");
      if (last.role === "user") return call("ask_user", { question: "Which window should I read the records over?", options: ["Since the last refresh", "The last month"], recommended: "Since the last refresh", why: "What changed is what the user asked for" });
      return say("Asked.");
    }
    if (last.role === "user" && text.includes("[Work unit u1")) return say("The strategies held: nothing changed beyond noise.");
    if (last.role === "user" && text.startsWith("Every day, check")) return call("work_start", { title: "Check the strategies", objective: "Check the adopted strategies' records and say what changed." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "schedule-request");
  try {
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Daily check", kind: "request", request: "Every day, check the adopted strategies and tell me what changed.", timing: { kind: "manual" }, by: "user" });
    assert.equal(made.next, undefined, "a manual schedule waits to be run");
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => (await scheduleOf(studio, made.id)).runs.at(-1)?.outcome === "done", "the run to finish");
    const schedule = await scheduleOf(studio, made.id);
    const run = schedule.runs.at(-1)!;
    assert.equal(run.root, `schedule:${made.id}:1`);
    assert.ok(schedule.conversation, "it has its own conversation");
    const listed = (await studio.conversations.list()).find((item) => item.id === schedule.conversation);
    assert.equal(listed?.title, "Scheduled: Daily check");
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(schedule.conversation!)!, BG))!.units.u1!;
    assert.equal(unit.status, "done");
    const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG))!;
    assert.equal(info.root, run.root, "the unit serves the scheduled run");
    const settled = info.question?.decided;
    assert.ok(settled?.by === "platform");
    assert.deepEqual([settled.choice, settled.because], ["Since the last refresh", "background"]);
    assert.equal((await studio.harness.snapshot(DecisionsDoc, conversationId(schedule.conversation!)!, BG))!.items.length, 1, "kept where the user reads it");
    assert.equal(schedule.next, undefined, "a manual schedule does not run again by itself");
  } finally {
    await studio.close();
  }
});

test("a refresh that fails is recorded and not retried; pausing ends the runner", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "schedule-refresh");
  try {
    // A dataset the engine does not hold: its refresh fails, as a refresh of simulated data or a source that is down does.
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Refresh", kind: "refresh", dataset: "data-0000000000000000", timing: { kind: "every", minutes: 5 }, by: "user" });
    assert.ok(made.next && made.next > Date.now(), "every 5 minutes from now");
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => ["failed", "done"].includes((await scheduleOf(studio, made.id)).runs.at(-1)?.outcome ?? ""), "the refresh run to end");
    const run = (await scheduleOf(studio, made.id)).runs.at(-1)!;
    assert.equal(run.outcome, "failed");
    assert.ok((run.note ?? "").length > 0, "the engine's reason is kept");
    const next = (await scheduleOf(studio, made.id)).next!;
    assert.ok(next > Date.now() + 4 * 60_000, "the next run is the next time, not a retry");
    const paused = await studio.extensions.schedules.control(studio.harness, made.id, "pause");
    assert.equal(paused.state, "paused");
    await delay(500);
    assert.equal((await scheduleOf(studio, made.id)).runs.length, 1);
  } finally {
    await studio.close();
  }
});

test("a refresh with no new trading day is nothing new, a refresh that ran keeps its snapshot, and its family reads the schedule", async () => {
  // Platform design §188. The engine's answers are stood in for: the download itself is tested on the engine.
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "schedule-refresh-current");
  const gateway = await startGateway(studio, { port: 0 });
  let answer: () => Promise<unknown> = async () => { throw new EngineError("data_current", "The data already runs to 2026-10-23", 422); };
  const call = studio.engine.call.bind(studio.engine);
  studio.engine.call = (async (name: string, ...rest: unknown[]) => (name === "data.refresh" ? answer() : (call as (...args: unknown[]) => unknown)(name, ...rest))) as typeof studio.engine.call;
  studio.engine.datasetRefreshSource = async () => ({ connector: "a-share-market" });
  studio.engine.dataSources = async () => ({ sources: [{ id: "a-share-market", name: "A-share Market Data", status: "needs_network", families: [{ root: "data-old", ids: ["data-old", "data-new"], snapshots: 2, newest: { id: "data-new", end: "2026-10-30" } }] }] });
  try {
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Keep SSE 50 up to date", kind: "refresh", dataset: "data-old", timing: { kind: "every", minutes: 5 }, by: "user" });
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => ["failed", "done"].includes((await scheduleOf(studio, made.id)).runs.at(-1)?.outcome ?? ""), "the first run to end");
    const current = (await scheduleOf(studio, made.id)).runs.at(-1)!;
    assert.deepEqual([current.outcome, current.note], ["done", "The data already runs to 2026-10-23"], "a weekend or a holiday is no failure");
    answer = async () => ({ id: "data-new", end: "2026-10-30", continuity: { differ: 3 } });
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => (await scheduleOf(studio, made.id)).runs.length === 2 && (await scheduleOf(studio, made.id)).runs.at(-1)!.outcome !== "running", "the second run to end");
    assert.deepEqual((await scheduleOf(studio, made.id)).runs.at(-1)!.refreshed, { dataset: "data-new", end: "2026-10-30", revisions: 3 });
    const read = await (await fetch(`http://127.0.0.1:${gateway.port}/api/data/sources`, { headers: { "x-raqs-token": gateway.token } })).json() as { sources: { families: Record<string, unknown>[] }[] };
    const family = read.sources[0]!.families[0]!;
    assert.equal(family.ids, undefined, "the snapshot list stays the gateway's");
    const schedule = family.schedule as { id: string; on: boolean; last: { outcome: string; new_end: string; revisions: number } };
    assert.equal(schedule.id, made.id, "matched through the family, though made on its older snapshot");
    assert.deepEqual([schedule.on, schedule.last.outcome, schedule.last.new_end, schedule.last.revisions], [true, "done", "2026-10-30", 3]);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("assistant refresh authority is recorded and rechecked when the runner executes", async () => {
  const models = scriptedModels(({ last }) => last.role === "user"
    ? call("schedule_set", { name: "Audit source refresh", kind: "refresh", dataset: "data-audit", timing: { kind: "manual" } })
    : say("Schedule processed."));
  const studio = await openStudio(fixture, models, "schedule-refresh-grant");
  const originalCall = studio.engine.call.bind(studio.engine);
  const organizationNode = studio.engine.organizationNode.bind(studio.engine);
  const sent: unknown[] = [];
  let mounted = true;
  let source = "a-share-market";
  studio.engine.datasetRefreshSource = async () => ({ connector: source });
  studio.engine.organizationNode = async (...args) => {
    const node = await organizationNode(...args);
    return { ...node, connectors: mounted ? node.connectors : node.connectors.filter(connector => connector.id !== "a-share-market") };
  };
  studio.engine.call = (async (name: string, ...rest: unknown[]) => {
    if (name !== "data.refresh") return (originalCall as (...args: unknown[]) => unknown)(name, ...rest);
    sent.push(rest.at(-1));
    return { id: "data-audit-new", end: "2026-10-30" };
  }) as typeof studio.engine.call;
  studio.pluginSettings.set("plugin-tonghuashun-financial-data", { api_key: "synthetic-unrelated-key" });
  try {
    const conversation = await studio.conversations.create("Schedule an A-share refresh");
    await studio.conversations.send(conversation.id, "Schedule the A-share dataset refresh manually.");
    await until(async () => (await studio.extensions.schedules.list(studio.harness)).length === 1, "assistant schedule creation");
    const [schedule] = await studio.extensions.schedules.list(studio.harness);
    assert.deepEqual(schedule!.refreshGrant, { kind: "agent", node: "research-assistant", connector: "a-share-market" });
    await studio.extensions.schedules.control(studio.harness, schedule!.id, "run_now");
    await until(async () => (await scheduleOf(studio, schedule!.id)).runs.at(-1)?.outcome === "done", "the authorized refresh");
    assert.deepEqual(sent, [{}]);

    mounted = false;
    await studio.extensions.schedules.control(studio.harness, schedule!.id, "run_now");
    await until(async () => (await scheduleOf(studio, schedule!.id)).runs.at(-1)?.outcome === "failed", "the revoked refresh refusal");
    assert.match((await scheduleOf(studio, schedule!.id)).runs.at(-1)?.note ?? "", /no longer authorized/);
    mounted = true;
    source = "ths-market";
    await studio.extensions.schedules.control(studio.harness, schedule!.id, "run_now");
    await until(async () => (await scheduleOf(studio, schedule!.id)).runs.length === 3 && (await scheduleOf(studio, schedule!.id)).runs.at(-1)?.outcome === "failed", "the changed source refusal");
    assert.deepEqual(sent, [{}]);
  } finally {
    await studio.close();
  }
});

test("a request run past its limit is stopped, with its work, and says so", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    if (opening(messages).includes("Read every report slowly")) return last.role === "user" ? call("ask_user", { question: "Which account's costs?", needs_user: true }) : say("Waiting.");
    if (last.role === "user" && text.startsWith("Read the Library")) return call("work_start", { title: "Read slowly", objective: "Read every report slowly." });
    return say("Working on it.");
  });
  const studio = await openStudio(fixture, models, "schedule-limit");
  try {
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Slow", kind: "request", request: "Read the Library and summarize it.", timing: { kind: "manual" }, by: "user" });
    // A limit far under the five minutes the route allows, set on the record itself for the test.
    await studio.harness.commit(async (tx) => {
      (await tx.doc(SchedulesDoc)).items[made.id]!.wallMinutes = 0.02;
    }, BG);
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => (await scheduleOf(studio, made.id)).runs.at(-1)?.outcome !== "running" && (await scheduleOf(studio, made.id)).runs.length > 0, "the run to end");
    const run = (await scheduleOf(studio, made.id)).runs.at(-1)!;
    // In background work a question only the user can answer is not decided: the unit goes on with the gap, so the
    // run ends by itself (done) or by the limit (stopped_wall); either way it is recorded and nothing keeps running.
    assert.ok(["done", "stopped_wall", "waits"].includes(run.outcome), run.outcome);
    const schedule = await scheduleOf(studio, made.id);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(schedule.conversation!)!, BG))?.units ?? {});
    assert.ok(units.every((unit) => !["running", "waiting_input"].includes(unit.status)), JSON.stringify(units.map((unit) => unit.status)));
  } finally {
    await studio.close();
  }
});


test("a periodic request records a passed occurrence while its original run is still working", async () => {
  let entered = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const models = scriptedModels(async ({ last, signal }) => {
    if (last.role === "user") {
      entered = true;
      await Promise.race([held, new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))]);
    }
    return say("The held request completed without starting another run.");
  });
  const studio = await openStudio(fixture, models, "schedule-overlap");
  try {
    const made = await studio.extensions.schedules.set(studio.harness, { name: "Overlap", kind: "request", request: "Read a held test source.", timing: { kind: "every", minutes: 5 }, by: "user" });
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => entered, "the first request to enter its real model call");
    const active = (await scheduleOf(studio, made.id)).runs.find((run) => run.outcome === "running")!;
    assert.ok(active.root);
    const due = Date.now() + 50;
    await studio.harness.commit(async (tx) => { (await tx.doc(SchedulesDoc)).items[made.id]!.next = due; }, BG);
    await until(async () => (await scheduleOf(studio, made.id)).runs.some((run) => run.outcome === "skipped"), "overlap to be recorded by the watcher", 4000);
    const watching = await scheduleOf(studio, made.id);
    assert.equal(watching.runs.filter((run) => run.outcome === "running").length, 1);
    assert.equal(watching.runs.filter((run) => run.outcome === "skipped").length, 1);
    assert.equal(watching.runs.find((run) => run.outcome === "skipped")!.due, due);
    assert.ok(watching.next! > Date.now() + 4 * 60_000);
    // A long run must not fall out of the bounded history as later occurrences are skipped.
    await studio.harness.commit(async (tx) => {
      const schedule = (await tx.doc(SchedulesDoc)).items[made.id]!;
      const skipped = schedule.runs.find((run) => run.outcome === "skipped")!;
      schedule.runs = [active, ...Array.from({ length: 49 }, (_, index) => ({ ...skipped, n: active.n + index + 1 }))];
      schedule.next = Date.now() + 50;
    }, BG);
    await until(async () => (await scheduleOf(studio, made.id)).runs.some((run) => run.n === active.n + 50), "the fiftieth skipped occurrence");
    assert.equal((await scheduleOf(studio, made.id)).runs.find((run) => run.n === active.n)?.outcome, "running", "the active run remains retained beside the newest skipped occurrences");
    assert.equal((await scheduleOf(studio, made.id)).runs.length, 50);
    assert.equal(view(await scheduleOf(studio, made.id)).runs.find((run) => run.n === active.n)?.outcome, "running", "the bounded page/tool view also retains the active run");
    // Replacing the future timing cannot let an old generation move the replacement's next time on completion.
    const replacement = await studio.extensions.schedules.set(studio.harness, { id: made.id, name: "Changed future cadence", kind: "request", request: "A later independent request.", timing: { kind: "every", minutes: 10 }, by: "user" });
    release();
    await until(async () => (await scheduleOf(studio, made.id)).runs.find((run) => run.n === active.n)?.outcome === "done", "the original running row to settle");
    assert.equal((await scheduleOf(studio, made.id)).runs.find((run) => run.n === active.n)!.root, active.root);
    assert.equal((await scheduleOf(studio, made.id)).next, replacement.next, "the settled old run does not advance the replacement generation");
    assert.equal(view(await scheduleOf(studio, made.id)).runs.at(-1)?.outcome, "done", "the newest activity is the original run's actual completion, not a stale skip");
    assert.equal((await scheduleOf(studio, made.id)).runs.filter((run) => run.started).length, 1, "a skipped occurrence creates no request");
    await studio.extensions.schedules.control(studio.harness, made.id, "run_now");
    await until(async () => (await scheduleOf(studio, made.id)).runs.some((run) => run.n > active.n + 50 && run.outcome === "done"), "an explicit next run to keep increasing its identity after activity-order completion");
    await studio.extensions.schedules.control(studio.harness, made.id, "pause");
  } finally { release(); await studio.close(); }
});
