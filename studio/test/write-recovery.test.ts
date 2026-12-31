import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TaskId, ToolExecutionApi } from "@earendil-works/pi-durable";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { WorkDoc, UnitInfoDoc } from "../src/agent/work.ts";
import { EngineClient, type JsonObject, type OutputPublication } from "../src/engine/client.ts";
import { Studio } from "../src/studio.ts";
import { call, say, scriptedModels, startEngine, PROFILE, PROJECT, PYTHON, QUIET_SWITCHES } from "./support.ts";

const cases = ["plan_set", "revision", "plan_make", "planner-child", "plan_deliver", "root-acceptance", "team_start", "output_submit", "waiting-join", "ready-join"] as const;
type Case = typeof cases[number];
type Config = { root: string; socket: string; scenario: Case };
const schema = { type: "object", properties: { value: { type: "number" } }, required: ["value"] };
const plan = { goal: "Review the two frozen sources", steps: [{ id: "review", title: "Review", assignee: { kind: "self" } }] };
const bare = { goal: "Review the frozen source", request: "Review the fixture record independently and report what it supports." };

function joinPlan(): JsonObject {
  const ids = ["fees", "calendar"];
  const assignee = { kind: "general" };
  return { goal: "Join both exact originals", steps: [
    ...ids.map(id => ({ id, title: `Produce ${id}`, assignee, produces: [{ id, description: `Original ${id}`, schema }], dispatch: { objective: `Write the ${id} number as JSON.`, returns: "files" } })),
    { id: "independent", title: "Independent note", assignee, dispatch: { objective: "Give the independent note." } },
    { id: "join", title: "Join exact originals", assignee, dispatch: { objective: "Read both bound work originals and report the two exact values." },
      inputs: { deliveries: ids.map(id => ({ step: id, item: id, required: true, verify: "schema", acceptance: "Passes the frozen numeric schema" })) } },
  ] };
}
const joining = (scenario: Case) => scenario === "waiting-join" || scenario === "ready-join";
function pathOf(text: string): string {
  const path = /"workspace_path":"([^"]+)"/.exec(text)?.[1];
  assert.ok(path, text);
  return path;
}
const file = "receipt.md";
const original = "# Signed fee note\n\nThe original price is 12 bps.\n";

async function open(config: Config, beforeCrash = false) {
  const { scenario } = config;
  const oldStarted = Promise.withResolvers<void>();
  const models = scriptedModels(async ({ messages, last, text, tools, signal }) => {
    const first = messages.find(message => message.role === "user")?.content;
    const opening = typeof first === "string" ? first : first?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "";
    const source = /Work: Produce (fees|calendar)/.exec(opening)?.[1];
    if (source) {
      const contract = opening.split("\n").find(line => line.startsWith("  JSON Schema: "));
      assert.ok(contract, `Work ${source} did not receive its output schema`);
      assert.deepEqual(JSON.parse(contract.slice("  JSON Schema: ".length)), schema);
      if (last.role === "user") {
        if (beforeCrash && scenario === "waiting-join" && source === "calendar") await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return call("write", { path: `${source}.json`, content: JSON.stringify({ value: source === "fees" ? 12 : 244 }) });
      }
      if (last.role === "toolResult" && last.toolName === "write") return call("read", { path: pathOf(text) });
      if (last.role === "toolResult" && last.toolName === "read") {
        const write = messages.findLast(message => message.role === "toolResult" && message.toolName === "write");
        const content = typeof write?.content === "string" ? write.content : write?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
        return call("work_return", { main: pathOf(content ?? ""), items: [{ id: source, index: 0 }] });
      }
      return say("The original JSON is returned.");
    }
    if (opening.includes("Work: Join exact originals")) {
      const refs = [...new Set(opening.match(/work:\d+\/u\d+@\d+#file=0/g) ?? [])];
      assert.equal(refs.length, 2, opening);
      const reads = messages.filter(message => message.role === "toolResult" && message.toolName === "work_result" && !message.isError).length;
      if (refs[reads]) return call("work_result", { unit: refs[reads] });
      return say("Both exact originals were read: 12 basis points and 244 days.");
    }
    if (opening.includes("Work: Old read")) {
      oldStarted.resolve();
      await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return say("Old work stopped.");
    }
    if (tools.includes("plan_propose") && last.role === "user") return call("plan_propose", { ...plan, rationale: "Keep the approved original available to the reviewer." });
    if (last.role === "user" && text.startsWith("Begin the recovery fixture")) {
      if (joining(scenario)) return call("plan_set", joinPlan());
      if (scenario === "plan_make" || scenario === "planner-child") return call("plan_make", bare);
      if (scenario === "team_start") return call("team_start", { title: "Recovery Team", question: "Read the frozen fee note from two independent perspectives.", topology: "diverge", kind: "work" });
      if (scenario === "output_submit") return call("write", { path: file, content: original });
      if (scenario === "revision") return call("plan_set", { ...plan, steps: [{ id: "review", title: "Old read", assignee: { kind: "general" }, dispatch: { objective: "Wait for the old contract to be revised." } }] });
      return call("plan_set", plan);
    }
    if (last.role === "toolResult") {
      if (last.toolName === "plan_set" && text.includes("revision 1")) {
        if (scenario === "revision") {
          await oldStarted.promise;
          return call("plan_set", { goal: plan.goal, plan: "p1", steps: [{ id: "revised", title: "Revised review", assignee: { kind: "self" } }], why: "The desk revised the checks.", restart: ["review"] });
        }
        if (scenario === "plan_deliver") return call("plan_deliver", { plan: "p1", step: "review", status: "blocked", summary: "The signed fee file is missing.", evidence: [] });
        if (scenario === "root-acceptance") return call("write", { path: file, content: original });
      }
      if (last.toolName === "write" && scenario === "root-acceptance") return call("plan_deliver", { plan: "p1", step: "review", status: "delivered", summary: "Recorded the exact fee file.", evidence: [`file:${pathOf(text)}`] });
      if (last.toolName === "write" || (last.toolName === "plan_deliver" && scenario === "root-acceptance" && !text.includes('"acceptance"'))) return call("output_submit", { file, title: "Signed fee note" });
      if (last.toolName === "output_submit" && scenario === "root-acceptance") {
        const result = JSON.parse(text);
        return call("plan_deliver", { plan: "p1", revision: 1, accept: { conclusion: "The signed fee is 12 bps.", limitations: [], delivery: { kind: "output", output: result.output, publication: result.publication } } });
      }
    }
    return say("The recorded evidence remains available.");
  });
  return Studio.open({ root: join(config.root, "studio"), engine: new EngineClient(config.socket), profile: PROFILE, projectDir: PROJECT, python: PYTHON,
    credentials: join(config.root, "credentials.json"), models, model: { provider: "faux", modelId: "faux-1", thinking: "off" }, switches: { ...QUIET_SWITCHES, tool_loading: "full" } });
}

async function crash(path: string) {
  const config = JSON.parse(readFileSync(path, "utf8")) as Config;
  assert.equal(resolve(path), join(config.root, "crash.json"));
  const { scenario } = config;
  const studio = await open(config, true);
  const parent = await studio.conversations.create("Write recovery", { autoTitle: false });
  const stop = (boundary: object) => {
    writeFileSync(join(config.root, "boundary.json"), JSON.stringify({ scenario, parent: parent.id, ...boundary }));
    process.kill(process.pid, "SIGKILL");
  };
  let assigned: Record<string, string> = {};
  if (scenario === "output_submit") {
    const publish = studio.engine.publishOutput.bind(studio.engine);
    studio.engine.publishOutput = async (...args) => {
      const result = await publish(...args);
      stop({ publication: result, request: args[2] });
      return result;
    };
  } else if (scenario === "planner-child" || joining(scenario)) {
    studio.harness.subscribeCommits(({ seq, changes }) => {
      if (scenario === "planner-child") {
        const child = changes.find(change => change.type === "conversation" && String(change.value.owner?.conversationId) === parent.id);
        if (child?.type === "conversation") stop({ seq, child: child.value });
        return;
      }
      const work = changes.find(change => change.type === "document" && change.record.kind === "raqs.work" && String(change.conversationId) === parent.id);
      if (work?.type === "document") {
        const units = (work.value as { units: Record<string, { step?: string; conversation: string }> }).units;
        assigned = Object.fromEntries(Object.values(units).filter(unit => unit.step !== undefined).map(unit => [unit.step!, unit.conversation]));
      }
      const changed = changes.find(change => change.type === "document" && change.record.kind === "raqs.plan" && String(change.conversationId) === parent.id);
      if (changed?.type !== "document") return;
      const graph = (changed.value as { plans: Record<string, { steps: { id: string; status: string }[] }> }).plans.p1;
      if (!graph) return;
      const delivered = graph.steps.filter(step => step.status === "delivered").map(step => step.id);
      if (!delivered.includes("fees") || (scenario === "ready-join") !== delivered.includes("calendar")) return;
      const wake = changes.some(change => change.type === "task" && change.value.kind === "raqs.plan-dispatch");
      assert.equal(wake, scenario === "ready-join");
      stop({ seq, delivered, wake, assigned });
    });
  } else {
    const name = scenario === "revision" ? "plan_set" : scenario === "root-acceptance" ? "plan_deliver" : scenario;
    const extension = name === "team_start" ? "team-start" : name === "plan_make" ? "planner" : "plan";
    const tool = studio.extensions.find(extension)!.tools!.find(tool => tool.name === name)!;
    const execute = tool.execute.bind(tool);
    Object.assign(tool, { execute: async (args: never, api: ToolExecutionApi, context: typeof BG) => {
      const result = await execute(args, api, context);
      if (scenario === "revision" && !Object.hasOwn(args, "plan")) return result;
      if (scenario === "root-acceptance" && !Object.hasOwn(args, "accept")) return result;
      stop({ tool: name, task: api.taskId, call: api.callId, details: result.details });
      return result;
    } });
  }
  await studio.conversations.send(parent.id, "Begin the recovery fixture.", { requestId: `recovery:${scenario}` });
}

if (process.argv[2] && resolve(process.argv[1]!) === resolve(import.meta.filename)) await crash(process.argv[2]);
else for (const scenario of cases) test(`native hard crash recovery: ${scenario}`, { timeout: 95_000 }, async () => {
  const fixture = await startEngine();
  const config = { root: fixture.root, socket: fixture.engine.client.socketPath, scenario };
  const path = join(config.root, "crash.json");
  writeFileSync(path, JSON.stringify(config));
  const child = spawn(process.execPath, [import.meta.filename, path], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", chunk => { log += String(chunk); });
  child.stderr.on("data", chunk => { log += String(chunk); });
  const exit = new Promise<NodeJS.Signals | null>(resolve => child.once("exit", (_, signal) => resolve(signal)));
  let studio: Studio | undefined;
  try {
    const signal = await Promise.race([exit, delay(34_000, "timeout", { ref: false })]);
    assert.equal(signal, "SIGKILL", log);
    const marker = JSON.parse(readFileSync(join(config.root, "boundary.json"), "utf8")) as { parent: string; tool?: string; task?: number; call?: string; publication?: OutputPublication; details?: Record<string, unknown>; child?: { id: number; owner: { taskId: number } }; assigned?: Record<string, string> };
    const receipt = (result: object) => {
      const directory = process.env.RAQS_WRITE_RECOVERY_EVIDENCE;
      if (directory) writeFileSync(join(directory, `${scenario}.json`), JSON.stringify({ scenario, marker, ...result }, null, 2));
    };
    if (marker.publication) writeFileSync(join(config.root, "studio", "workspace", marker.publication.body.path), "# Later working copy\n");
    studio = await open(config);
    const parent = await studio.conversations.conversation(marker.parent);
    await parent.waitForIdle(BG);
    if (joining(scenario)) {
      const current = (await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!;
      await studio.harness.commit(async tx => {
        await studio!.extensions.work.wakePlan(tx, parent.id, current);
        await studio!.extensions.work.wakePlan(tx, parent.id, current);
      }, BG);
      for (let retries = 0;; retries++) {
        const work = Object.values((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units ?? {});
        if (work.some(unit => unit.step === "join" && unit.resultRef) && work.some(unit => unit.step === "independent" && unit.resultRef)) {
          assert.deepEqual(work.map(unit => unit.step).sort(), ["calendar", "fees", "independent", "join"]);
          for (const [step, key] of Object.entries(marker.assigned ?? {})) assert.equal(work.find(unit => unit.step === step)?.conversation, key);
          const reader = work.find(unit => unit.step === "join")!;
          assert.equal(reader.status, "done");
          const settled = (await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!;
          const binding = (await studio.harness.snapshot(UnitInfoDoc, conversationId(reader.conversation)!, BG))!.inputBinding!;
          const exact = settled.steps.flatMap(step => step.delivery?.items?.map(item => item.ref) ?? []);
          assert.deepEqual(binding.items.flatMap(item => item.adopted?.evidence ?? []).sort(), exact.sort());
          const transcript = await (await studio.harness.conversation(conversationId(reader.conversation)!, BG))!.context(BG);
          const reads = transcript.messages.filter(message => message.role === "toolResult" && message.toolName === "work_result" && !message.isError);
          assert.equal(reads.length, 2);
          assert.match(JSON.stringify(reads), /12/);
          assert.match(JSON.stringify(reads), /244/);
          receipt({ recovered: true, assignments: work.map(unit => ({ step: unit.step, conversation: unit.conversation, result: unit.resultRef })), binding, successfulReads: reads.length });
          break;
        }
        assert.ok(retries < 600, JSON.stringify(work));
        await delay(40);
      }
      return;
    }
    const name = marker.tool ?? (marker.child ? "plan_make" : "output_submit");
    const entries = (await parent.context(BG)).messages.filter(message => message.role === "toolResult" && message.toolName === name && (!marker.call || message.toolCallId === marker.call));
    assert.equal(entries.length, 1, JSON.stringify(entries));
    const result = entries[0];
    assert.ok(result?.role === "toolResult" && !result.isError, JSON.stringify(entries));
    const actual = await studio.harness.snapshot(PlanDoc, parent.id, BG);
    if (["plan_set", "plan_make", "planner-child", "revision", "plan_deliver", "root-acceptance"].includes(scenario)) {
      assert.deepEqual(actual?.order, ["p1"]);
      assert.equal(actual?.plans.p1?.revision, scenario === "revision" ? 2 : 1);
    }
    if (scenario === "plan_deliver") assert.equal(actual!.plans.p1!.steps[0]!.status, "blocked");
    if (scenario === "root-acceptance") assert.equal(actual!.plans.p1!.acceptances?.length, 1);
    if (scenario === "revision" || scenario === "team_start") {
      const units = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units;
      assert.deepEqual(Object.keys(units), ["u1"]);
      if (scenario === "revision") {
        assert.equal(units.u1?.status, "discarded");
        assert.equal(actual!.plans.p1!.steps.find(step => step.id === "review")?.status, "dropped");
        const stops = await studio.harness.commit(tx => tx.scanTasks({ conversationId: parent.id, kind: "raqs.stop-invalidated-work" }, 10), BG);
        assert.equal(stops.items.length, 1);
      }
      else assert.equal(units.u1?.conversation, marker.details!.conversation);
    }
    if (marker.child || scenario === "plan_make") {
      const taskId = marker.child?.owner.taskId ?? marker.task!;
      const children = await studio.harness.commit(tx => tx.scanConversations({ ownerTaskId: taskId as TaskId }, 10), BG);
      assert.equal(children.items.length, 1);
      assert.equal(actual!.plans.p1!.made?.by, "planner");
      const made = actual!.plans.p1!.made!;
      assert.equal(made.by === "planner" && made.run, String(children.items[0]!.id));
    }
    if (marker.publication) {
      const pub = marker.publication;
      assert.equal((await studio.engine.outputPublications(pub.id)).items.length, 1);
      const originalPublication = await studio.extensions.outputs.publication(pub.id, pub.publication);
      assert.equal(originalPublication.text, original);
      assert.match(JSON.stringify(entries[0]), new RegExp(pub.publication));
    }
    receipt({ recovered: true, result, plan: actual });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await studio?.close();
    await fixture.close();
  }
});
