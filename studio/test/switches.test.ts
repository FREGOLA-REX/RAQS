// Switches over the agent layer's mechanisms (platform design §61): the registry and where its values come from, and
// each experiment switch in its off state, beside the tests that already hold its on state.

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { type Message, Type } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { ROOT } from "../src/agents/organization.ts";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { ProposalChecks } from "../src/learning/checks.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { protocol, render } from "../src/models/codex.ts";
import { execFileSync } from "node:child_process";
import { CATALOG, type SwitchEntry } from "../src/runtime/catalog.ts";
import { parseSwitchArgs, RuntimeControl } from "../src/runtime/control.ts";
import { RevisionConflict, RuntimeStore } from "../src/runtime/store.ts";
import { startGateway } from "../src/http/server.ts";
import { recordLoss, call, type Fixture, openStudio, proposeBuild, retireTestAgents, say, scriptedModels, startEngine, waitForTurnEnd } from "./support.ts";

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

test("the store keeps revisions: a change names who and why on the revision it read, a stale one is refused, a rollback is a new revision", () => {
  const store = new RuntimeStore(join(fixture.root, "runtime-store"));
  assert.equal(store.read().revision, 0);
  store.write({ planner: "off", turn_end_reading: "off" }, { actor: "test", reason: "arm B", expected: 0 });
  assert.throws(() => store.write({ planner: "on" }, { actor: "test", reason: "late", expected: 0 }), RevisionConflict, "a writer that read revision 0 cannot overwrite revision 1 unseen");
  assert.throws(() => store.write({ planer: "off" }, { actor: "test", reason: "typo", expected: 1 }), /Unknown switch planer/);
  assert.throws(() => store.write({ planner: "no" }, { actor: "test", reason: "bad", expected: 1 }), /Switch planner takes on or off, not no/);
  assert.throws(() => store.write({ planner: "on" }, { actor: "test", reason: " ", expected: 1 }), /names who makes it and why/);
  store.write({ turn_end_reading: null }, { actor: "test", reason: "back to its default", expected: 1 });
  assert.deepEqual(store.read().values, { planner: "off" });
  const back = store.rollback(1, { actor: "test", reason: "undo", expected: 2 });
  assert.deepEqual([back.revision, back.values], [3, { planner: "off", turn_end_reading: "off" }], "rolling back to 1 is revision 3 with 1's values");
  assert.deepEqual(store.rollback(0, { actor: "test", reason: "all defaults", expected: 3 }).values, {});
  assert.deepEqual(store.history().map((change) => [change.revision, change.actor, change.rollback_of ?? null]), [[1, "test", null], [2, "test", null], [3, "test", 1], [4, "test", 0]]);
  assert.deepEqual(store.revision(1).values, { planner: "off", turn_end_reading: "off" }, "each revision is kept as it was written");
});

test("values resolve from the defaults, the workspace and the process, each with its source; what shapes an assembly waits for a restart", () => {
  const store = new RuntimeStore(join(fixture.root, "runtime-resolve"));
  store.write({ planner: "off", reply_language: "off" }, { actor: "test", reason: "arm", expected: 0 });
  const control = new RuntimeControl(store, { reply_language: "match_user" });
  const opened = control.resolve();
  for (const key of ["group_learning", "package_revision"] as const) {
    assert.deepEqual([opened.values[key], opened.sources[key]], ["off", "default"]);
  }
  assert.deepEqual([opened.values.planner, opened.sources.planner, opened.values.reply_language, opened.sources.reply_language, opened.sources.turn_end_reading], ["off", "workspace", "match_user", "process", "default"]);
  // A change after the open: a value read at call time follows it; the Planner's offer is assembled at open and waits.
  control.set({ planner: "on", turn_end_reading: "off" }, { actor: "test", reason: "later", expected: 1 });
  assert.equal(control.value("turn_end_reading"), "off", "read at call time: in force from the next request");
  const planner = control.state().entries.find((entry) => entry.name === "planner")!;
  assert.deepEqual([planner.value, planner.effective, planner.pending_restart], ["on", "off", true], "shapes the assembly: pending until Studio opens again");
  const stamp = control.stamp();
  assert.deepEqual(Object.keys(stamp.changed).sort(), ["planner", "turn_end_reading"], "the stamp names what differs from the defaults, as in force");
  assert.deepEqual(stamp.changed.planner, { value: "off", source: "workspace" });
  assert.equal(stamp.revision, 2);
  assert.throws(() => new RuntimeControl(store, { planner: "maybe" }), /Switch planner takes on or off, not maybe/);
  assert.deepEqual(parseSwitchArgs(["planner=off", " method_entries = off "]), { planner: "off", method_entries: "off" });
  assert.throws(() => parseSwitchArgs(["planner"]), /name=value/);
  for (const entry of Object.values(CATALOG) as SwitchEntry[]) assert.ok(entry.evidence && entry.purpose && entry.gates && entry.activation, "each entry says what it gates, why its default, what it is for and when a change takes effect");
});

test("a workspace's switches from before the store become its first revision; a process overrides them; a wrong one keeps Studio from opening", async () => {
  const models = scriptedModels(() => say("ok"));
  const root = join(fixture.root, "switch-workspace");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ model: { provider: "faux", modelId: "faux-1", thinking: "off" }, switches: { planner: "off", unit_tools_line: "off" } }));
  const studio = await openStudio(fixture, models, "switch-workspace", { switches: { unit_tools_line: "on" } });
  try {
    const first = studio.runtime.store.history()[0]!;
    assert.deepEqual([first.revision, first.actor, first.changes], [1, "migration", { planner: "off", unit_tools_line: "off" }]);
    assert.deepEqual([studio.runtime.value("planner"), studio.runtime.value("unit_tools_line"), studio.runtime.value("background_learning")], ["off", "on", "off"], "the workspace's planner, the process's tools line, the harness's quiet loops");
  } finally {
    await studio.close();
  }
  await assert.rejects(openStudio(fixture, models, "switch-wrong", { switches: { planner: "maybe" } }), /Switch planner takes on or off, not maybe/);
});

test("the API and the CLI change the same store: a reason and the revision read are required, a stale change is refused, history and rollback", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "runtime-api");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as any };
  };
  try {
    const read = await api("GET", "/api/runtime");
    assert.equal(read.body.revision, 0);
    assert.equal(read.body.entries.length, Object.keys(CATALOG).length);
    assert.equal((await api("PUT", "/api/runtime", { changes: { reply_language: "off" }, expected_revision: 0 })).status, 400, "no reason");
    const changed = await api("PUT", "/api/runtime", { changes: { reply_language: "off" }, reason: "language arm B", expected_revision: 0 });
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.body.in_force.changed.reply_language, { value: "off", source: "workspace" });
    assert.equal((await api("PUT", "/api/runtime", { changes: { reply_language: "on" }, reason: "late", expected_revision: 0 })).status, 409);
    // The CLI writes the same store, with or without the Studio.
    execFileSync(process.execPath, ["src/control.ts", "--root", join(fixture.root, "runtime-api"), "set", "unit_tools_line=off", "--reason", "from the CLI", "--actor", "test"]);
    assert.equal(studio.runtime.value("unit_tools_line"), "off", "a running Studio follows it from its next read");
    const history = await api("GET", "/api/runtime/history");
    assert.deepEqual(history.body.history.map((item: { actor: string; reason: string }) => [item.actor, item.reason]), [["user", "language arm B"], ["test", "from the CLI"]]);
    const back = await api("POST", "/api/runtime/rollback", { to: 0, reason: "all defaults", expected_revision: 2 });
    const fromWorkspace = (changed: Record<string, { source: string }>) => Object.keys(changed).filter((name) => changed[name]!.source === "workspace");
    assert.deepEqual([back.body.revision, fromWorkspace(back.body.in_force.changed)], [3, []], "back to the defaults; only the harness's own process values remain");
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("the Codex switches change exactly their own text: the arguments_json sentences and the Language section", () => {
  const on = protocol({ argumentsNote: true, replyLanguage: true, sharedShapes: false });
  const off = protocol({ argumentsNote: false, replyLanguage: true, sharedShapes: false });
  assert.match(on, /called through the item with arguments_json/);
  // The catalog's sentence (§63.3) follows the note in both arms; only the note's two sentences go.
  assert.equal(off, on.replace(/ A tool the schema does not spell out field by field[^]*?available this way\./, ""), "off is the protocol without those two sentences, nothing else");
  const messages: Message[] = [{ role: "user", content: "请用 SSE 50 做个回测", timestamp: 1 }];
  const withLanguage = render(messages, { argumentsNote: true, replyLanguage: true, sharedShapes: false }).prompt;
  const without = render(messages, { argumentsNote: true, replyLanguage: false, sharedShapes: false }).prompt;
  assert.match(withLanguage, /\n\n# Language\nAny text you put in message is in English/);
  assert.equal(without, withLanguage.replace(/\n\n# Language\n[^]*$/, ""), "off ends the prompt where it ended before the section");
});

test("shared_shapes prints a parameter schema several tools share once, and off is the prompt from before", () => {
  // A large shape such as the candidate of backtest_run and factor_analyze; a small one stays with each tool.
  const candidate = Type.Object({ name: Type.String({ description: "x".repeat(2100) }), expression: Type.String() });
  const small = Type.Object({ id: Type.String() });
  const tools = [
    { name: "backtest_run", description: "Run.", parameters: Type.Object({ candidate, note: small }) },
    { name: "factor_analyze", description: "Analyze.", parameters: Type.Object({ candidate, note: small }) },
    { name: "artifact_read", description: "Read.", parameters: Type.Object({ artifact_id: Type.String() }) },
  ];
  const messages: Message[] = [{ role: "system", content: "Base.", toolsAdded: tools, timestamp: 1 }, { role: "user", content: "Run it", timestamp: 2 }];
  const on = render(messages, { argumentsNote: true, replyLanguage: true, sharedShapes: true });
  const off = render(messages, { argumentsNote: true, replyLanguage: true, sharedShapes: false });
  const body = JSON.stringify(candidate);
  assert.equal(on.prompt.split(body).length - 1, 1, "the shape once");
  assert.equal(off.prompt.split(body).length - 1, 2, "off: in each tool, as before");
  assert.match(on.prompt, /### Shape candidate\n/);
  assert.equal(on.prompt.split('"candidate":{"$ref":"#/shapes/candidate"}').length - 1, 2, "each tool names it");
  assert.equal(on.prompt.split(JSON.stringify(small)).length - 1, 2, "a small shape stays with each tool");
  assert.deepEqual(on.tools, off.tools, "the tools keep their whole schemas: the reply schema and every check are unchanged");
  assert.equal(
    off.prompt,
    on.prompt
      .replace(/Parameters several tools below share[^]*?(?=\n\n### backtest_run)\n\n/, "")
      .replaceAll('{"$ref":"#/shapes/candidate"}', body),
    "on differs from off only in the shape printed once and named",
  );
  const alone = render([{ role: "system", content: "Base.", toolsAdded: tools.slice(1), timestamp: 1 }], { argumentsNote: true, replyLanguage: true, sharedShapes: true });
  assert.doesNotMatch(alone.prompt, /Shape|\$ref/, "a schema one tool takes is not a shared shape");
});

test("turn_end_reading off: an answer that says what it will do and stops is not read and not reminded", async () => {
  const judged: string[] = [];
  const inputs: string[] = [];
  const models = scriptedModels(
    ({ messages, last, text }) => {
      if (system(messages).includes("ended its turn in a research conversation")) {
        judged.push(text);
        return call("record_turn_end", { ended: "stopped_early", why: "read" });
      }
      if (last.role === "user") inputs.push(text);
      return say("I'll check the adopted strategy next.");
    },
    { readsTurnEnds: true },
  );
  for (const state of ["on", "off"] as const) {
    judged.length = 0;
    inputs.length = 0;
    const studio = await openStudio(fixture, models, `turn-end-${state}`, { switches: { turn_end_reading: state } });
    try {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Check my adopted strategy");
      if (state === "on") await until(() => inputs.length === 2, "the reminder");
      await delay(500);
      await studio.harness.waitForIdle(BG);
      const reminded = (await (await studio.conversations.conversation(id)).context(BG)).entries.some((entry) => entry.kind === "raqs.turn-guard");
      assert.deepEqual([judged.length > 0, reminded], state === "on" ? [true, true] : [false, false], `turn_end_reading=${state}`);
    } finally {
      await studio.close();
    }
  }
});

test("unit_tools_line off: a unit reminded with work open is not told its tools; the reminder is otherwise the same", async () => {
  const reminders: Record<"on" | "off", string[]> = { on: [], off: [] };
  for (const state of ["on", "off"] as const) {
    const models = scriptedModels(({ messages, last, text }) => {
      const unit = system(messages).includes("You complete one piece of work handed to you");
      if (!unit) return last.role === "user" && text.startsWith("Check") ? call("work_start", { title: "Check", objective: "Check the data." }) : say("ok");
      if (last.role === "user" && text.includes("[Source:")) return call("plan_set", { goal: "Check", steps: [{ id: "data", title: "Check the data" }] });
      if (last.role === "user") reminders[state]!.push(text);
      return say("Stopping here.");
    });
    const studio = await openStudio(fixture, models, `tools-line-${state}`, { switches: { unit_tools_line: state } });
    try {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Check the data");
      await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "blocked", "the unit to end blocked");
    } finally {
      await studio.close();
    }
  }
  assert.match(reminders.on[0]!, /Your tools now: [a-z_, ]*\bplan_deliver\b/);
  assert.doesNotMatch(reminders.off[0]!, /Your tools now/);
  assert.equal(reminders.off[0], reminders.on[0]!.replace(/ Your tools now: [^]*$/, ""), "nothing else in the reminder changes");
});

test("method_entries off: neither the turn that hands work on nor the Planner is shown method entries", async () => {
  const METHOD = "When a comparison uses index members: check point-in-time membership before any study.";
  const seen: Record<"on" | "off", { caller?: string; brief?: string }> = { on: {}, off: {} };
  for (const state of ["on", "off"] as const) {
    const models = scriptedModels(({ messages, last, text }) => {
      if (system(messages).includes("You plan work for the agent that called you")) {
        if (last.role === "user") seen[state]!.brief = text;
        return last.role === "user" ? call("plan_propose", { goal: "Compare", steps: [{ id: "compare", title: "Compare the two signals", assignee: { kind: "self" } }] }) : say("Plan handed in.");
      }
      if (last.role === "user" && text.includes("index members")) {
        seen[state]!.caller = system(messages);
        return call("plan_make", { goal: "Compare", request: "Compare momentum and reversal on index members." });
      }
      return say("Done.");
    });
    const studio = await openStudio(fixture, models, `methods-${state}`, { switches: { method_entries: state } });
    try {
      await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "test" } });
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Compare momentum and reversal on index members");
      await studio.harness.waitForIdle(BG);
    } finally {
      await studio.close();
    }
  }
  assert.match(seen.on.caller!, /\[Methods for handing work on/);
  assert.match(seen.on.brief!, /Methods for this kind of work/);
  assert.doesNotMatch(seen.off.caller!, /Methods for handing work on/);
  assert.doesNotMatch(seen.off.brief!, /Methods for this kind of work/);
});

test("group_learning off: a learning study is not offered organization or member proposals", async () => {
  const names: Record<"on" | "off", string[]> = { on: [], off: [] };
  for (const state of ["on", "off"] as const) {
    const studio = await openStudio(fixture, scriptedModels(() => say("ok")), `group-catalog-${state}`, { switches: { group_learning: state } });
    try {
      names[state] = (studio.extensions.engine.learning.tools ?? []).map((tool) => tool.name);
    } finally {
      await studio.close();
    }
  }
  assert.ok(names.on.includes("organization_propose") && names.on.includes("member_propose"), names.on.join(", "));
  assert.deepEqual(names.on.filter((name) => !names.off.includes(name)).sort(), ["member_propose", "organization_propose"], "off takes exactly those two away");
});

test("group_learning off: a defect at the group layer is judged and kept, but opens no learning", async () => {
  const outcome: Record<"on" | "off", { signals: number; learn?: boolean; runtime?: { changed: Record<string, { value: string; source: string }>; pinned: boolean }; reasons?: string }> = { on: { signals: 0 }, off: { signals: 0 } };
  for (const state of ["on", "off"] as const) {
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
    const studio = await openStudio(fixture, models, `group-loss-${state}`, { switches: { group_learning: state } });
    try {
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "Does momentum hold on the SSE 50?");
      await studio.harness.waitForIdle(BG);
      await waitForTurnEnd(studio, id);
      await studio.conversations.send(id, "That's wrong: the check never looked at point-in-time membership.");
      await studio.harness.waitForIdle(BG);
      await waitForTurnEnd(studio, id);
      for (let round = 0; round < 6 && (await studio.curator.checkOnce()); round++);
      const doc = await studio.harness.snapshot(CuratorDoc, BG);
      const judged = Object.values(doc?.judged ?? {}).find((item) => item.trigger === "feedback");
      outcome[state] = { signals: Object.keys(doc?.signals ?? {}).length, ...(judged ? { learn: judged.learn, ...(judged.runtime ? { runtime: judged.runtime } : {}), reasons: judged.reasons } : {}) };
    } finally {
      await studio.close();
    }
  }
  assert.deepEqual([outcome.on.learn, outcome.on.signals], [true, 1], `on: the group defect is learned (${JSON.stringify(outcome.on)})`);
  assert.deepEqual([outcome.off.learn, outcome.off.signals], [false, 0], `off: judged, not learned (${JSON.stringify(outcome.off)})`);
  assert.equal(outcome.off.runtime?.changed.group_learning, undefined, "off agrees with the pinned catalog default");
  assert.deepEqual(outcome.on.runtime?.changed.group_learning, { value: "on", source: "process" }, "the opt-in is visible in the request stamp");
  assert.equal(outcome.off.runtime?.pinned, true, "with the values its request was pinned with");
  assert.equal(outcome.off.reasons, outcome.on.reasons, "the evaluation itself is the same in both arms");
});

test("cross_layer_reevaluation off: a waiting candidate is not learned again when its line changes", async () => {
  const revisedBy: Record<"on" | "off", string[]> = { on: [], off: [] };
  for (const state of ["on", "off"] as const) {
    const playbook = { revision: { round: 0, running: false }, id: "p-pb", source: "study-learn8", asset_id: "playbook-agent-reader", parent_version: "b1", candidate_version: "v", asset: { kind: "playbook", name: "Reader Playbook", scope: "reading", content: {} }, parent: null, rationale: "r", refs: [], state: "draft", review: null, reviews: [{ artifact_id: "r0", reviewer: "x", passed: true, findings: [] }], distinct_from: [], created: 0, replays: [{}] } as unknown as ProposalItem;
    let active = "o1";
    const versions = {
      o1: { "research-assistant": { parent: null, routing: "" }, "agent-reader": { parent: "research-assistant", handoff: null } },
      o3: { "research-assistant": { parent: null, routing: "" }, "agent-reader": { parent: "research-assistant", handoff: { brief: "", returns: "Coverage." } } },
    } as Record<string, unknown>;
    const engine = {
      proposals: async () => [playbook],
      organization: async () => ({ version: active }),
      brief: async () => ({ request: { asset_ids: ["organization@o1", "playbook-agent-reader@b1"] } }),
      assetHistory: async (id: string) => (id === "organization" ? { active, versions: Object.entries(versions).map(([version, nodes]) => ({ version, active: version === active, asset: { content: { nodes } } })) } : { active: "b1", versions: [] }),
      recordReplay: async () => ({}),
      reviewProposal: async () => "review",
    } as unknown as EngineClient;
    const models = scriptedModels(() => call("record_review", { passed: true, findings: [] }));
    const checks = new ProposalChecks(
      engine,
      models,
      () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }),
      async (_proposal, objective) => (revisedBy[state].push(objective ?? ""), true),
      async (_proposal, capture, role) => ({ role, capture, status: "not_replayed", scope: "x", reasons: "x" }),
      async () => ({ sources: [], held: null, protect: [], grounded: true }),
      undefined,
      undefined,
      () => state === "on",
    );
    active = "o3";
    await checks.checkOnce();
    await checks.checkOnce();
  }
  assert.equal(revisedBy.on.length, 1);
  assert.match(revisedBy.on[0]!, /the organization around agent-reader/);
  assert.deepEqual(revisedBy.off, [], "off: it waits as it was learned");
});

test("agent_models roles: a roster agent's own model is set aside for the workspace's roles, from the next work on", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "agent-models");
  try {
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-test",
      asset_id: "agent-strong-reader",
      asset: { kind: "agent", name: "Strong Reader", scope: "Reads reports", content: { role: { owns: ["Reading reports"], notOwns: ["Trading"] }, instructions: "Read the report you are handed.", capabilities: ["research"], model: { provider: "faux", modelId: "faux-strong", thinking: "high" }, card: { summary: "Reads reports", tags: [] }, samples: ["Read a report", "List hypotheses"] } },
      record: { note: "operator installation for the test" },
      rationale: "Seed for the test",
      parent_version: null,
    });
    const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true });
    await studio.engine.decideProposal(proposal.proposal_id, review, true);
    assert.equal((await studio.extensions.resolveAgent("agent-strong-reader"))?.model?.modelId, "faux-strong", "definition: the agent's own model");
    studio.runtime.set({ agent_models: "roles" }, { actor: "test", reason: "a lightweight-model-only root", expected: studio.runtime.store.read().revision });
    assert.equal((await studio.extensions.resolveAgent("agent-strong-reader"))?.model, undefined, "roles: no model of its own, so the roles decide");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("a request reads the values pinned when it began: a change meanwhile reaches the next request, and pins outlive a restart", async () => {
  const dir = join(fixture.root, "runtime-pins");
  const control = new RuntimeControl(new RuntimeStore(dir));
  assert.equal(control.value("turn_end_reading", "c1/r1"), "on", "the first read pins request r1");
  control.set({ turn_end_reading: "off", reply_language: "off" }, { actor: "test", reason: "arm B from now", expected: 0 });
  assert.deepEqual([control.value("turn_end_reading", "c1/r1"), control.value("turn_end_reading", "c1/r2")], ["on", "off"], "r1 keeps its pin; r2 begins with the change");
  assert.equal(control.value("reply_language", "c1/r1"), "off", "a next_turn value is read where no request is known, so it is not pinned");
  assert.deepEqual([control.stamp("c1/r1").revision, control.stamp("c1/r2").revision], [0, 1], "each request's stamp names the revision it ran on");
  const reopened = new RuntimeControl(new RuntimeStore(dir));
  assert.equal(reopened.value("turn_end_reading", "c1/r1"), "on", "a pin outlives the process");
  // A record of earlier work reads its pin without making one: work from before pins is never given today's values.
  assert.deepEqual([reopened.recorded("c1/r1").pinned, reopened.recorded("c1/r1").revision], [true, 0]);
  const old = reopened.recorded("c0/before-pins");
  assert.deepEqual([old.pinned, old.revision], [false, 1], "no pin: what is in force, said so");
  assert.equal(reopened.recorded("c0/before-pins").pinned, false, "and reading it made none");
  // A request pinned before a switch existed has no value for it: its stamp names only what the pin knew, so a record
  // that carries it stays strict JSON (a re-read of such a request failed to keep its reading, §218 on synth220).
  const pins = join(new RuntimeStore(dir).dir, "pins.jsonl");
  const older = JSON.parse(readFileSync(pins, "utf8").split("\n")[0]!) as { values: Record<string, string>; sources: Record<string, string> };
  delete older.values.cumulative_protection; delete older.sources.cumulative_protection;
  appendFileSync(pins, `${JSON.stringify({ ...older, root: "c0/older" })}\n`);
  const stamp = new RuntimeControl(new RuntimeStore(dir)).recorded("c0/older");
  assert.equal(stamp.pinned, true);
  assert.ok(!("cumulative_protection" in stamp.changed));
  assert.doesNotThrow(() => { const check = (value: unknown): void => { if (value === undefined) throw new Error("undefined in a stamp"); if (value && typeof value === "object") Object.values(value).forEach(check); }; check(stamp); });

  // Sending a message pins its request as it begins.
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "runtime-send");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Hello");
    await studio.harness.waitForIdle(BG);
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    studio.runtime.set({ turn_end_reading: "off" }, { actor: "test", reason: "after the request began", expected: studio.runtime.store.read().revision });
    assert.equal(studio.runtime.value("turn_end_reading", root), "on", "the request that began before the change keeps its values");
  } finally {
    await studio.close();
  }
});

test("model nodes follow their roles until one is set apart, from the next call on; a wrong node or model is refused", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "model-nodes");
  try {
    const main = studio.settings.model;
    assert.deepEqual([studio.modelFor("titles"), studio.modelFor("review"), studio.modelFor("team_judge")], [studio.settings.documents, studio.evaluator(), main], "each node follows its role");
    const revision = () => studio.runtime.store.read().revision;
    assert.throws(() => studio.runtime.set({ "model.revieww": "codex/gpt-5-nano:high" }, { actor: "test", reason: "typo", expected: revision() }), /Unknown model node revieww/);
    assert.throws(() => studio.runtime.set({ "model.review": "gpt-5-nano" }, { actor: "test", reason: "no provider", expected: revision() }), /provider\/model\[:thinking\]/);
    // A node's model is read as --model is (§233): an id holding a colon keeps it, and only a thinking level ends it.
    studio.runtime.set({ "model.review": "local/unsloth/Qwen3.8-27B-GGUF:Q4_K_M:low" }, { actor: "test", reason: "reviews on the local server", expected: revision() });
    assert.deepEqual(studio.modelFor("review"), { provider: "local", modelId: "unsloth/Qwen3.8-27B-GGUF:Q4_K_M", thinking: "low" });
    studio.runtime.set({ "model.review": "codex/gpt-5-nano:high" }, { actor: "test", reason: "reviews on gpt-5-nano for a cheap arm", expected: revision() });
    assert.deepEqual(studio.modelFor("review"), { provider: "codex", modelId: "gpt-5-nano", thinking: "high" }, "set apart from the next call on, no restart");
    assert.deepEqual(studio.modelFor("replay_judge"), studio.evaluator(), "other nodes keep their role");
    assert.deepEqual(studio.runtime.stamp().changed["model.review"], { value: "codex/gpt-5-nano:high", source: "workspace" }, "the stamp names the node's model");
    const node = studio.runtime.state().models.find((item) => item.name === "review")!;
    assert.deepEqual([node.role, node.model, node.source], ["evaluator", "codex/gpt-5-nano:high", "workspace"]);
    studio.runtime.set({ "model.review": null }, { actor: "test", reason: "back to its role", expected: revision() });
    assert.deepEqual(studio.modelFor("review"), studio.evaluator());
  } finally {
    await studio.close();
  }
});
