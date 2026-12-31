// Native SDK identities and inherited work roots must not become fresh budget allowances (§88).
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { watchEvents } from "@earendil-works/pi-durable";
import { modelFailure } from "../src/agent/activity.ts";
import { conversationId, type ExecutionSnapshot } from "../src/agent/documents.ts";
import { factSite, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { stoppedEarly } from "../src/agent/guard.ts";
import { backgroundModelSite, installModelBudgets, modelBudgetDay, modelCallSite } from "../src/models/budgets.ts";
import { openStudio, startEngine, scriptedModels, say, type Fixture } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("a delayed direct inspector retains its captured request allowance", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("Unused controlled response."); }, { readsTurnEnds: true });
  installModelBudgets(models, { engine: fixture.engine.client, limits: () => ({ request: { tokens: 0 } }) });
  const site = modelCallSite({ root: "captured-before-followup", conversation: "10", user_conversation: "10", node: "research-assistant" }, "turn_end_reading");
  const inspect = stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }));
  const verdict = await inspect({ budgetSite: site, answer: "A controlled answer.", asked: {}, open: [], goals: "", unsubmitted: [] });
  assert.equal(verdict.ended, "no_verdict");
  assert.match(verdict.why, /budget_exhausted/);
  assert.equal(invoked, 0);
  assert.equal((await fixture.engine.client.modelBudgetStatus(site.request_root)).calls, 0);
});

test("native turn inspection shares the generation's settled request consumption", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("A controlled complete answer."); }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "budget-inspector-binding");
  try {
    const made = await studio.conversations.create("Inspector binding", { autoTitle: false });
    studio.settings.setModelLimits({ request: { tokens: 1 } });
    await studio.conversations.send(made.id, "Confirm this controlled input.");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(made.id)!;
    const deadline = Date.now() + 10000;
    while (studio.extensions.turnEnd.reading(id)) {
      if (Date.now() >= deadline) assert.fail("The request inspector did not settle");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const site = await factSite(studio.harness, id, BG);
    const total = await studio.engine.modelBudgetStatus(site.root);
    assert.equal(invoked, 1, "an incorrectly fresh inspector root would have dispatched another call");
    assert.equal(total.calls, 1);
    assert.ok((total.reported_tokens ?? 0) >= 1);
  } finally { await studio.close(); }
});

test("the ordinary request hook binds its existing SDK session without a custom resolver", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("Controlled reply."); });
  const studio = await openStudio(fixture, models, "budget-native-binding");
  try {
    const made = await studio.conversations.create("Binding", { autoTitle: false });
    studio.settings.setModelLimits({ request: { tokens: 0 } });
    await studio.conversations.send(made.id, "Confirm this controlled input.");
    await studio.harness.waitForIdle(BG);
    const state = await studio.conversations.state(made.id);
    assert.match(state.failed ?? state.stalled ?? "", /budget_exhausted/);
    assert.equal(invoked, 0);
  } finally { await studio.close(); }
});

test("a real unit inherits the original request's already-consumed allowance", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("Controlled reply."); });
  const studio = await openStudio(fixture, models, "budget-child-binding");
  try {
    const made = await studio.conversations.create("Parent", { autoTitle: false });
    await studio.conversations.send(made.id, "Prepare this controlled parent request.");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(made.id)!;
    // Generation idle does not settle its asynchronous inspector. Freeze the parent ledger before
    // measuring the child's refusal; otherwise a late parent inspection looks like a child call.
    const parentDeadline = Date.now() + 10000;
    while (studio.extensions.turnEnd.reading(id)) {
      if (Date.now() >= parentDeadline) assert.fail("The parent request inspector did not settle");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const site = await factSite(studio.harness, id, BG);
    await studio.engine.admitModelCall({ call_id: "binding-preexisting-usage", request_root: site.root, conversation: made.id, node: site.node, purpose: "controlled-seeded-meter", provider: "controlled", model: "controlled", billing_mode: "reported_only" }, {});
    await studio.engine.settleModelCall({ call_id: "binding-preexisting-usage", reported_tokens: 100, receipt: "controlled-prior-consumption" });
    const beforeCalls = (await studio.engine.modelBudgetStatus(site.root)).calls;
    invoked = 0;
    studio.settings.setModelLimits({ request: { tokens: 100 } });
    const parent = await studio.conversations.conversation(made.id);
    await studio.extensions.work.start(studio.harness, parent, "controlled-owned-child", { title: "Controlled child", objective: "Reply to the controlled task without research." }, BG);
    // Units are background tasks; global generation idle alone is not their completion barrier.
    const deadline = Date.now() + 15000;
    while (true) {
      const current = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))!.units);
      if (current.length && current.every(unit => ["done", "failed", "blocked", "timed_out", "stopped", "cancelled", "discarded"].includes(unit.status))) break;
      if (Date.now() >= deadline) assert.fail(`The controlled unit did not settle: ${JSON.stringify(current.map(unit => ({ status: unit.status, summary: unit.summary })))}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))!.units);
    assert.equal(units.length, 1);
    const child = units[0]!;
    // Units have native records; the public user-conversation catalogue deliberately excludes them.
    const observed = await watchEvents(studio.harness, conversationId(String(child.conversation))!, BG);
    try { assert.match(modelFailure(observed.snapshot) ?? child.summary ?? "", /budget_exhausted/); }
    finally { await observed.stop(); }
    assert.equal(invoked, 0, "a wrong fresh root would have admitted a provider call");
    assert.equal((await studio.engine.modelBudgetStatus(site.root)).calls, beforeCalls, "the stopped child adds no call to the already-recorded parent and controlled receipt");
  } finally { await studio.close(); }
});


test("new sandbox conversations share their initiating host replay allowance", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("A controlled replay answer."); });
  const studio = await openStudio(fixture, models, "budget-replay-binding");
  try {
    studio.settings.setModelLimits({ request: { tokens: 1 } });
    const replay = studio.replays();
    const execution: ExecutionSnapshot = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Read this controlled input.", extensions: studio.extensions.agent({ capabilities: [] }, "unit", false).map(item => item.name), binding: { kind: "workspace", node: "research-assistant", mounts: [], toolsOff: [] } };
    const first = await replay.sandbox(execution, "Read the controlled original.");
    assert.match(first?.answer ?? "", /controlled replay answer/);
    await assert.rejects(replay.sandbox(execution, "Read the controlled original again."), /budget_exhausted/);
    assert.equal(invoked, 1, "a fresh sandbox identity cannot create a fresh allowance");
    const owner = backgroundModelSite("learning_replay", modelBudgetDay());
    assert.equal((await studio.engine.modelBudgetStatus(owner.request_root)).calls, 1);
  } finally { await studio.close(); }
});


test("budget-blocked feedback stays pending across repeated background checks", async () => {
  let invoked = 0;
  const models = scriptedModels(() => { invoked++; return say("A controlled answer."); });
  const studio = await openStudio(fixture, models, "budget-feedback-pending");
  try {
    const made = await studio.conversations.create("Feedback source", { autoTitle: false });
    await studio.conversations.send(made.id, "Read this controlled source.");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(made.id, "The previous answer omitted its source scope.");
    await studio.harness.waitForIdle(BG);
    const site = await factSite(studio.harness, conversationId(made.id)!, BG);
    invoked = 0;
    studio.settings.setModelLimits({ request: { tokens: 0 } });
    for (let attempt = 0; attempt < 4; attempt++) await assert.rejects(studio.curator.checkOnce(), /budget_exhausted/);
    const state = await studio.harness.snapshot(CuratorDoc, BG);
    assert.equal(state?.seen?.[site.root], undefined, "missing classification is never converted into no feedback");
    assert.equal(state?.judged?.[site.root], undefined);
    assert.equal(invoked, 0);
  } finally { await studio.close(); }
});

test("a host background launch freezes its explicit origin without changing its parent's user root", async () => {
  const models = scriptedModels(() => say("A controlled background result."));
  const studio = await openStudio(fixture, models, "budget-host-origin");
  try {
    const made = await studio.conversations.create("Host origin", { autoTitle: false });
    await studio.conversations.send(made.id, "A controlled user request.");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(made.id)!;
    const original = await factSite(studio.harness, id, BG);
    const parent = await studio.conversations.conversation(made.id);
    const root = "learning:controlled-operation-identity";
    await studio.extensions.work.start(studio.harness, parent, "controlled-host-origin", { title: "Controlled host operation", objective: "Read the controlled input.", silent: true }, BG, undefined, root);
    const child = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))!.units)[0]!;
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(child.conversation)!, BG);
    assert.equal(info?.root, root);
    assert.equal((await factSite(studio.harness, id, BG)).root, original.root, "parallel host operations never rewrite the parent's active user request");
  } finally { await studio.close(); }
});
