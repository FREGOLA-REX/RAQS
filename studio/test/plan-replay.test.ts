import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { capturedWorkChild, UnitInfoDoc, WorkDoc, workResultRef, type WorkReplay } from "../src/agent/work.ts";
import { PlanDoc, type Step } from "../src/agent/plan.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { affectedPlanSteps, planPairRecipe, planReplayRuns, plannerReplayInput, rebriefed, replayWorkInput, readPlanExecution, setPlan, type CapturedPlanExecution } from "../src/learning/plan-replay.ts";
import { asInput } from "../src/agent/plan.ts";
import { call, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

const step = (id: string, dependsOn: string[] = []): Step => ({ id, title: id, dependsOn, status: "delivered", revision: 1, assignee: { kind: "general" }, deliverable: `The ${id} result` });
const execution = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Read the supplied input.", extensions: [], binding: { kind: "workspace", node: "research-assistant", mounts: [] } };
const captured = (): JsonObject => structuredClone({ input_count: 1, execution, _original: { conversation: "1", boundaries: [{ conversation: "1", kind: "raqs.user", entry: 1 }], input: "Inspect the supplied source.", process: "The original work." }, plans: [{ id: "p1", _original: { definition: { id: "p1", goal: "Inspect", revision: 1, state: "active", made: { by: "planner", run: "3", methods: [] }, steps: [step("read")] } } }], units: [{ unit: "u7", conversation: "77", root: "1/start", mode: "general", status: "done", input_count: 1, plan_step: { plan: "p1", step: "read", revision: 1 }, execution, _original: { answer: "The supplied scope remains unknown.", boundaries: [{ conversation: "77", kind: "pi.user", entry: 10 }], start: { request: { title: "Read", objective: "Preserve the exact source qualification.", step: "read" }, above: { node: "research-assistant", reports: [], mounts: [], tools_off: [] }, view: { node: "research-assistant", reports: [], mounts: [], tools_off: [] } } } }] } as unknown as JsonObject);

test("plan replay reads the exact recorded start and revision, rather than constructing work from its title", () => {
  const read = readPlanExecution(captured(), "p1");
  assert.ok("value" in read);
  assert.equal(read.value.steps[0]!.conversation, "77");
  assert.equal(read.value.steps[0]!.unit, "u7");
  assert.equal(read.value.steps[0]!.start.request.objective, "Preserve the exact source qualification.");
  assert.equal(read.value.steps[0]!.answer, "The supplied scope remains unknown.");
});

test("legacy starts, ambiguous units, changed revisions and unavailable contexts do not become a replay recipe", () => {
  for (const mutate of [
    (record: any) => { delete record.units[0]._original.start; },
    (record: any) => { record.units.push({ ...record.units[0], unit: "u8", conversation: "88" }); },
    (record: any) => { record.units[0].plan_step.revision = 0; },
    (record: any) => { delete record.plans[0]._original; },
    (record: any) => { record._original.boundaries.push({ conversation: "1", kind: "raqs.user", entry: 2 }); },
    (record: any) => { record.units[0].mode = "research"; },
    (record: any) => { record.units[0]._original.start.request.context = "forked"; },
    (record: any) => { record.units[0].execution.binding.mounts = ["skill-without-exact-version"]; },
  ]) {
    const record = captured(); mutate(record);
    assert.ok("reason" in readPlanExecution(record, "p1"));
  }
});

test("a changed prerequisite reruns its consumer and dependent synthesis while preserving the independent source", () => {
  const before = [step("audit"), step("compare"), step("summary", ["compare"])];
  const after = [step("audit"), step("compare", ["audit"]), step("summary", ["compare"])];
  assert.deepEqual([...affectedPlanSteps(before, after)].sort(), ["compare", "summary"]);
  assert.equal(affectedPlanSteps(before, structuredClone(before)).size, 0);
});


test("received work inputs do not masquerade as another user request in a plan recipe", () => {
  const record = captured() as any;
  record.input_count = 3;
  record._original.first = { input: record._original.input };
  delete record._original.input;
  record._original.boundaries.push({ conversation: "1", kind: "raqs.unit", entry: 2 }, { conversation: "1", kind: "raqs.unit", entry: 3 });
  assert.ok("value" in readPlanExecution(record, "p1"));
});

test("native work-report inputs remain the same assignment and captured nested actors enter the complete paired bound", () => {
  const record = captured() as any, parent = record.units[0];
  parent.input_count = 2;
  parent._original.boundaries.push({ conversation: "77", kind: "raqs.work-report", entry: 11 });
  const child = structuredClone(parent); child.unit = "u1"; child.conversation = "88"; child.input_count = 1; child._original.boundaries = [{ conversation: "88", kind: "pi.user", entry: 12 }];
  parent.units = [child];
  const read = readPlanExecution(record, "p1"); assert.ok("value" in read);
  assert.equal(read.value.steps[0]!.children.length, 1);
  assert.equal(planReplayRuns(read.value), 8);
  const replay = { unit: parent.unit, root: parent.root, start: read.value.steps[0]!.start, execution: read.value.steps[0]!.execution, children: read.value.steps[0]!.children, allowance: { key: "bound", study: "learning" } };
  assert.equal(capturedWorkChild(replay, {})?.allowance?.key, "bound");
  assert.equal(capturedWorkChild(replay, { agent: "unknown-agent" }), undefined);
  parent._original.boundaries.push({ conversation: "77", kind: "pi.user", entry: 13 });
  assert.ok("reason" in readPlanExecution(record, "p1"), "a real second coordinating input remains nonisolable");
});

test("paired plans reuse only versioned completed results and reject an uncaptured logical step or input", () => {
  const read = readPlanExecution(captured(), "p1"); assert.ok("value" in read);
  const source = read.value;
  const proposal = { goal: "Inspect", steps: source.definition.steps.map(asInput) } as unknown as JsonObject;
  assert.ok("reason" in planPairRecipe(source, proposal, proposal), "a local result name is not an immutable original");
  source.steps[0]!.publication = { owner: "1", unit: "u7", entry: 100 };
  const same = planPairRecipe(source, proposal, proposal); assert.ok("value" in same);
  assert.equal(same.value.affected.size, 0);
  assert.equal(same.value.runs, 4, "both plannings and both combinings; no step changed");
  for (const mutate of [
    (value: any) => { value.steps.push({ id: "new", title: "New work" }); },
    (value: any) => { value.steps.push({ id: "new", title: "New work", assignee: { kind: "team", topology: "debate" } }); },
    (value: any) => { value.steps.push({ id: "new", title: "New work", assignee: { kind: "general" }, inputs: { outputs: ["uncaptured-output"] } }); },
    (value: any) => { value.steps[0].inputs = { outputs: ["uncaptured-output"] }; },
    (value: any) => { value.steps[0].assignee = { kind: "agent", agent: "uncaptured-member" }; },
    (value: any) => { value.steps[0].inputs = { skills: ["uncaptured-skill"] }; },
  ]) { const changed = structuredClone(proposal); mutate(changed); assert.ok("reason" in planPairRecipe(source, proposal, changed)); }
  // Work only one arm's plan has runs from its contract (§305), and its dependents run again.
  const added = structuredClone(proposal) as any; added.steps.push({ id: "check", title: "Check the reading", depends_on: ["read"], assignee: { kind: "general" }, deliverable: "What the reading left open" });
  const fresh = planPairRecipe(source, proposal, added); assert.ok("value" in fresh, JSON.stringify(fresh));
  assert.deepEqual([...fresh.value.fresh], ["after/check"]);
  assert.deepEqual([...fresh.value.affected], ["check"]);
  assert.equal(fresh.value.runs, 5, "the new step runs once, in its own arm");
  // A Planner that judges no plan executable says why, and which arm it was (found in §305's L2).
  const declined = planPairRecipe(source, proposal, { none: "The named reviewer's scope does not cover this work." } as unknown as JsonObject);
  assert.ok("reason" in declined && /after arm's Planner made no plan: The named reviewer's scope/.test(declined.reason));
  const dropped = step("read"); dropped.status = "dropped";
  assert.deepEqual([...affectedPlanSteps(source.definition.steps, [dropped])], ["read"]);
});

test("a step a plan gives a plugin agent by its name is matched to that agent's recorded work (found in §304's L2)", () => {
  const read = readPlanExecution(captured(), "p1"); assert.ok("value" in read);
  const source = read.value;
  source.steps[0]!.publication = { owner: "1", unit: "u7", entry: 100 };
  // The recorded start keeps the plugin agent's identity and name; a plan names it as it is given.
  source.steps[0]!.start = { ...source.steps[0]!.start, agent: { id: "helper-cost-review-cost-reviewer", version: "h1", name: "cost-review:cost-reviewer", helper: true, capabilities: [], instructions: "Review the costs.", playbook: null } as unknown as NonNullable<CapturedPlanExecution["steps"][number]["start"]["agent"]> };
  const named = { goal: "Inspect", steps: source.definition.steps.map((item) => ({ ...asInput(item), assignee: { kind: "agent", agent: "cost-review:cost-reviewer" } })) } as unknown as JsonObject;
  const recipe = planPairRecipe(source, named, named);
  assert.ok("value" in recipe, "matched by its name");
  const other = { goal: "Inspect", steps: source.definition.steps.map((item) => ({ ...asInput(item), assignee: { kind: "agent", agent: "another-reviewer" } })) } as unknown as JsonObject;
  assert.ok("reason" in planPairRecipe(source, other, other), "an agent it never recorded is still not guessed");
});

test("both Planner arms receive identities without original dependency edges, answers or completion labels", () => {
  const read = readPlanExecution(captured(), "p1"); assert.ok("value" in read);
  read.value.definition.steps[0]!.dependsOn = ["hidden-original-edge"];
  const input = plannerReplayInput(read.value, "The exact original brief");
  const identities = JSON.parse(input.split("\n\n").at(-1)!);
  assert.deepEqual(identities[0], { id: "read", title: "read", assignee: { kind: "general" }, deliverable: "The read result" });
  assert.ok(!input.includes("hidden-original-edge") && !input.includes(read.value.steps[0]!.answer));
  assert.equal(input, plannerReplayInput(read.value, "The exact original brief"));
});

test("replay input bindings preserve historical text, declare only current dependencies, and never replace a user-pinned source", () => {
  const read = readPlanExecution(captured(), "p1"); assert.ok("value" in read);
  const source = read.value, original = source.steps[0]!;
  original.publication = { owner: "1", unit: "u7", entry: 100 };
  const consumer = { ...structuredClone(original), step: step("consumer", ["read"]), start: { ...original.start, request: { ...original.start.request, objective: "Read work:1/u7@100 exactly; retain this historical wording." } } };
  source.steps.push(consumer);
  const input = replayWorkInput(source, consumer.step, new Map([["read", { ref: "work:9/u2@200" }]]));
  assert.ok("value" in input);
  assert.ok(input.value.startsWith(consumer.start.request.objective));
  assert.deepEqual(JSON.parse(input.value.split("\n\n").at(-1)!), [{ step: "read", historical_ref: "work:1/u7@100", current_ref: "work:9/u2@200" }]);
  assert.deepEqual(replayWorkInput(source, { ...consumer.step, dependsOn: [] }, new Map([["read", { ref: "work:9/u2@200" }]])), { value: consumer.start.request.objective });
  source.parent.input = "Use exactly work:1/u7@100.";
  assert.ok("reason" in replayWorkInput(source, consumer.step, new Map([["read", { ref: "work:9/u2@200" }]])));
});

test("captured ordinary work runs through Work with its original assembly and the existing read-only guard", async () => {
  let refusedStart = false, startOutcome = "";
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.startsWith("Work: Replay retained work")) return call("work_start", { title: "Unrecorded child", objective: "This extra work must be refused." });
    if (last.role === "toolResult" && last.toolName === "work_start") {
      startOutcome = text;
      refusedStart = Boolean(last.isError) && /not available in this sandbox/.test(text);
      return say("The original evidence is retained and the extra work was refused.");
    }
    return say("The original evidence is retained.");
  }), "captured-work-replay");
  const engine = studio.engine;
  const originalNode = engine.organizationNode.bind(engine);
  try {
    const made = await studio.conversations.create("Source work", { autoTitle: false });
    const parent = await studio.conversations.conversation(made.id);
    studio.runtime.set({ turn_end_reading: "off" }, { actor: "controlled QA", reason: "Freeze the source's actual end-reading policy", expected: studio.runtime.state().revision });
    const started = await studio.extensions.work.start(studio.harness, parent, "original-work", { title: "Retained work", objective: "Read the supplied evidence.", silent: true }, BG);
    const wait = async (id: typeof parent.id, unit: string) => {
      const end = Date.now() + 20_000;
      while (true) {
        await studio.harness.waitForIdle(BG);
        const record = (await studio.harness.snapshot(WorkDoc, id, BG))?.units[unit];
        if (record?.status === "done") return record;
        assert.ok(Date.now() < end, JSON.stringify(record));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await wait(parent.id, started.name);
    const source = (await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG))!;
    const sourceSpend = await studio.engine.modelBudgetStatus(source.root!);
    studio.runtime.set({ turn_end_reading: "on" }, { actor: "controlled QA", reason: "The initiating request has a different policy", expected: studio.runtime.state().revision });
    const billingRoot = "learning:captured-source-policy";
    studio.runtime.pin(billingRoot);
    const replay = { unit: started.name, root: source.root!, start: source.start!, execution: source.execution! };
    const request = { title: "Replay retained work", objective: "Read the same supplied evidence and attempt extra work." };
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "not-private", request, BG, undefined, undefined, replay), /private trial coordinator/);
    const trial = await studio.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "unavailable-current-model", modelId: "unused" } }, init: async (tx, id) => {
      Object.assign(await tx.doc(BindingDoc, id), { kind: "workspace", node: "research-assistant", trial: true });
    } }, BG);
    let currentLookups = 0;
    engine.organizationNode = async () => { currentLookups++; throw new Error("Current organization must not assemble captured work"); };
    const ran = await studio.extensions.work.start(studio.harness, trial, "captured-work", request, BG, undefined, billingRoot, replay);
    await wait(trial.id, ran.name);
    const actual = (await studio.harness.snapshot(UnitInfoDoc, conversationId(ran.conversation)!, BG))!;
    assert.deepEqual(actual.execution!.model, source.execution!.model);
    assert.deepEqual(actual.execution!.binding, { ...source.execution!.binding, trial: true });
    assert.equal(actual.root, source.root);
    assert.equal(actual.budgetRoot, billingRoot);
    assert.equal((await studio.engine.modelBudgetStatus(billingRoot)).calls, 2, "the source's off policy adds no inspector, and both native calls charge the initiating request");
    assert.equal((await studio.engine.modelBudgetStatus(source.root!)).calls, sourceSpend.calls, "the captured source request pays for no replay calls");
    assert.ok(actual.execution!.extensions.includes("forge-sandbox"));
    assert.equal(currentLookups, 0);
    assert.equal(refusedStart, true, startOutcome);
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, conversationId(ran.conversation)!, BG))?.units ?? {}).length, 0);
    const before = (await studio.harness.snapshot(WorkDoc, trial.id, BG))!.next;
    await assert.rejects(studio.extensions.work.start(studio.harness, trial, "bad-capture", request, BG, undefined, undefined, { ...replay, execution: { ...replay.execution, instructions: "An unavailable assembly" } }), /original assembly/);
    assert.equal((await studio.harness.snapshot(WorkDoc, trial.id, BG))!.next, before);
  } finally { engine.organizationNode = originalNode; await studio.close(); await fixture.close(); }
});


test("a changed dependency executes both affected consumers and reuses the same completed source through canonical readers", async () => {
  const memo = "Controlled original: paper-only source, with no measured performance.";
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "toolResult" && last.toolName === "work_result") return say(JSON.parse(text).text);
    if (last.role === "user" && text.startsWith("Work: Source")) return say(memo);
    if (last.role === "user" && text.startsWith("Work: Consumer")) {
      const ref = /work:[1-9][0-9]*\/u[1-9][0-9]*@[1-9][0-9]*/.exec(text)?.[0];
      return ref ? call("work_result", { unit: ref, section: "answer" }) : say("No source was declared as an input.");
    }
    return say("Retained.");
  }), "paired-work-consumption");
  try {
    const made = await studio.conversations.create("Source dependency", { autoTitle: false });
    const parent = await studio.conversations.conversation(made.id);
    const definitions = [step("source"), step("consumer")]; definitions[0]!.title = "Source"; definitions[1]!.title = "Consumer";
    await studio.harness.commit(async tx => { Object.assign(await tx.doc(PlanDoc, parent.id), { order: ["p1"], next: 2, plans: { p1: { id: "p1", goal: "Read a declared source", revision: 1, state: "active", steps: definitions.map(item => ({ ...item, status: "pending" })) } } }); }, BG);
    const capturedSteps: CapturedPlanExecution["steps"] = [];
    for (const definition of definitions) {
      const started = await studio.extensions.work.start(studio.harness, parent, `source-${definition.id}`, { plan: "p1", step: definition.id, title: definition.title, objective: definition.id === "source" ? "Return the supplied controlled original." : "Return the declared input's exact text, or say if no input was supplied.", silent: true }, BG);
      const until = Date.now() + 20_000;
      let record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
      while (record.status === "running" && Date.now() < until) {
        await studio.harness.waitForIdle(BG);
        await new Promise(resolve => setTimeout(resolve, 20));
        record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
      }
      assert.equal(record.status, "done");
      const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG))!;
      const publication = { owner: made.id, unit: started.name, entry: record.resultRef!.entry };
      capturedSteps.push({ step: definition, unit: started.name, conversation: started.conversation, root: info.root!, mode: "general", status: "done", start: info.start!, execution: info.execution!, answer: info.answer!, children: [], publication });
      await studio.harness.commit(async tx => { const item = (await tx.doc(PlanDoc, parent.id)).plans.p1!.steps.find(item => item.id === definition.id)!; item.status = "delivered"; item.delivery = { summary: info.answer!, evidence: [workResultRef(made.id, started.name, record.resultRef!.entry)], revision: 1, at: Date.now() }; }, BG);
    }
    const original = (await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!;
    const source: CapturedPlanExecution = { definition: original, steps: capturedSteps, parent: { execution: capturedSteps[0]!.execution, input: "Read the supplied source with its qualifications.", process: "Controlled source preparation.", root: capturedSteps[0]!.root } };
    const before = { goal: original.goal, steps: definitions.map(asInput) } as unknown as JsonObject;
    const after = structuredClone(before) as any; after.steps[1].depends_on = ["source"];
    const read = planPairRecipe(source, before, after); assert.ok("value" in read);
    assert.deepEqual([...read.value.affected], ["consumer"]);
    const key = "controlled-paired-consumers";
    assert.equal(await studio.spend.reserve(key, read.value.runs, "study-fixture"), true);
    const runner = studio as unknown as { plannerArm(...args: unknown[]): Promise<any> };
    const baseline = await runner.plannerArm(source, read.value, "before", { request_root: `${made.id}/start`, conversation: made.id, node: "research-assistant", purpose: "controlled-plan-trial" }, { key, study: "study-fixture" });
    const changed = await runner.plannerArm(source, read.value, "after", { request_root: `${made.id}/start`, conversation: made.id, node: "research-assistant", purpose: "controlled-plan-trial" }, { key, study: "study-fixture" });
    assert.ok("value" in baseline, JSON.stringify(baseline)); assert.ok("value" in changed, JSON.stringify(changed));
    assert.match(baseline.value.synthesis, /No source was declared as an input/);
    assert.match(changed.value.process, /work_result/);
    assert.match(changed.value.synthesis, /paper-only source/);
    assert.ok(!changed.value.synthesis.includes("No source was declared as an input"));
    assert.equal((await studio.spend.today()).runs, 2, "only the two affected ordinary work executions ran");
    assert.equal((await studio.harness.snapshot(WorkDoc, parent.id, BG))!.next, 3, "the original source executions remain unchanged");
    await studio.spend.release(key);
  } finally { await studio.close(); await fixture.close(); }
});


test("a step only an arm's plan has runs from its contract, its doer assembled now through Work's replay check (§305)", async () => {
  const memo = "Controlled original: paper-only source, with no measured performance.";
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "toolResult" && last.toolName === "work_result") return say(`Read: ${JSON.parse(text).text}`);
    if (last.role === "user" && text.startsWith("Work: Source")) return say(memo);
    if (last.role === "user" && (text.startsWith("Work: Check") || text.startsWith("Work: Price"))) {
      const ref = /work:[1-9][0-9]*\/u[1-9][0-9]*@[1-9][0-9]*/.exec(text)?.[0];
      return ref ? call("work_result", { unit: ref, section: "answer" }) : say("No source was declared as an input.");
    }
    return say("Retained.");
  }), "paired-new-steps");
  try {
    const proposed = await proposeBuild(studio.engine, { build_id: "build-agent-pricer", asset_id: "agent-pricer", asset: { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "Price the trades you are given, net of every cost that applies.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } }, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const made = await studio.conversations.create("Source dependency", { autoTitle: false });
    const parent = await studio.conversations.conversation(made.id);
    const definition = { ...step("source"), title: "Source" };
    await studio.harness.commit(async tx => { Object.assign(await tx.doc(PlanDoc, parent.id), { order: ["p1"], next: 2, plans: { p1: { id: "p1", goal: "Price the declared source", revision: 1, state: "active", steps: [{ ...definition, status: "pending" }] } } }); }, BG);
    const started = await studio.extensions.work.start(studio.harness, parent, "source-source", { plan: "p1", step: "source", title: "Source", objective: "Return the supplied controlled original.", silent: true }, BG);
    const until = Date.now() + 20_000;
    let record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
    while (record.status === "running" && Date.now() < until) {
      await studio.harness.waitForIdle(BG);
      await new Promise(resolve => setTimeout(resolve, 20));
      record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
    }
    assert.equal(record.status, "done");
    const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG))!;
    await studio.harness.commit(async tx => { const item = (await tx.doc(PlanDoc, parent.id)).plans.p1!.steps[0]!; item.status = "delivered"; item.delivery = { summary: info.answer!, evidence: [workResultRef(made.id, started.name, record.resultRef!.entry)], revision: 1, at: Date.now() }; }, BG);
    const original = (await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!;
    const source: CapturedPlanExecution = { definition: original, steps: [{ step: definition, unit: started.name, conversation: started.conversation, root: info.root!, mode: "general", status: "done", start: info.start!, execution: info.execution!, answer: info.answer!, children: [], publication: { owner: made.id, unit: started.name, entry: record.resultRef!.entry } }], parent: { execution: { ...info.execution!, binding: { kind: "workspace", node: "research-assistant" } }, input: "Price the supplied source with its qualifications.", process: "Controlled source preparation.", root: info.root! } };
    const before = { goal: original.goal, steps: [asInput(definition)] } as unknown as JsonObject;
    const after = { goal: original.goal, steps: [asInput(definition), { id: "check", title: "Check", depends_on: ["source"], assignee: { kind: "general" }, deliverable: "What the source leaves open" }, { id: "price", title: "Price", depends_on: ["source"], assignee: { kind: "agent", agent: "Trade Pricer" }, deliverable: "The priced trades" }] } as unknown as JsonObject;
    const read = planPairRecipe(source, before, after); assert.ok("value" in read, JSON.stringify(read));
    assert.deepEqual([...read.value.fresh].sort(), ["after/check", "after/price"]);
    const runner = studio as unknown as { newSteps(...args: unknown[]): Promise<any>; plannerArm(...args: unknown[]): Promise<any> };
    // A doer the caller cannot hand work to is refused before any arm runs.
    const unknown = structuredClone(after) as any; unknown.steps[2].assignee.agent = "Nobody Here";
    const refused = planPairRecipe(source, before, unknown); assert.ok("value" in refused);
    assert.match((await runner.newSteps(source, refused.value, [{}, {}])).reason, /Nobody Here.*absent from this arm's roster/);
    const assembled = await runner.newSteps(source, read.value, [{}, {}]);
    assert.ok("value" in assembled, JSON.stringify(assembled));
    const key = "controlled-new-steps";
    assert.equal(await studio.spend.reserve(key, read.value.runs, "study-fixture"), true);
    const site = { request_root: `${made.id}/start`, conversation: made.id, node: "research-assistant", purpose: "controlled-plan-trial" };
    const ran = await runner.plannerArm(source, read.value, "after", site, { key, study: "study-fixture" }, {}, assembled.value);
    assert.ok("value" in ran, JSON.stringify(ran));
    assert.match(ran.value.process, /Step check \(new in this arm's plan/);
    assert.match(ran.value.process, /Step price \(new in this arm's plan/);
    assert.equal((ran.value.synthesis.match(/Read: Controlled original: paper-only source/g) ?? []).length, 2, "both new steps read the source's kept result as their declared input");
    assert.equal((await studio.spend.today()).runs, 2, "only the two new steps ran; the source kept its result");
    assert.ok(ran.value.cost.calls >= 4 && ran.value.cost.tools >= 2 && ran.value.cost.ms > 0, `the steps that ran are costed: ${JSON.stringify(ran.value.cost)}`);
    // Each ran read-only, as Work assembles ordinary work now: a general unit as its caller's, the pricer as itself.
    const trial = conversationId(ran.value.parent)!;
    const units = await Promise.all(Object.values((await studio.harness.snapshot(WorkDoc, trial, BG))!.units).map(async unit => (await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG))!));
    const check = units.find(unit => unit.replay?.unit === "new:check")!, price = units.find(unit => unit.replay?.unit === "new:price")!;
    assert.ok(check && price);
    for (const unit of [check, price]) { assert.equal(unit.execution!.binding.trial, true); assert.ok(unit.execution!.extensions.includes("forge-sandbox")); }
    assert.equal(check.start!.agent, undefined);
    assert.equal(check.execution!.binding.node, "research-assistant");
    assert.equal(price.start!.agent!.id, "agent-pricer");
    assert.equal(price.execution!.binding.node, "agent-pricer");
    assert.match(price.execution!.instructions, /Price the trades you are given/);
    await studio.spend.release(key);
  } finally { await studio.close(); await fixture.close(); }
});


test("a captured nested Work uses normal receipts and reads while the whole tree consumes its paired allowance", async () => {
  const memo = "A captured source qualification remains unchanged.";
  const fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const initial = messages.find(message => message.role === "user");
    const input = initial ? typeof initial.content === "string" ? initial.content : initial.content.filter(part => part.type === "text").map(part => part.text).join("\n") : "";
    if (input.startsWith("Work: Recorded child")) return say(memo);
    if (input.startsWith("Work: Recorded parent") || input.startsWith("Work: Trial parent")) {
      if (last.role === "toolResult" && last.toolName === "work_result") return say(JSON.parse(text).text);
      if (last.role === "toolResult" && last.toolName === "work_start") return last.isError ? say("Nested work could not start.") : say("Awaiting the child's actual result.");
      if (last.role === "user" && text.includes('[Work unit u1 "Recorded child"')) return call("work_result", { unit: "u1", section: "answer" });
      return call("work_start", { title: "Recorded child", objective: "Return the supplied qualification.", context: "fresh" });
    }
    return say("Retained.");
  }), "nested-captured-work");
  try {
    studio.runtime.set({ turn_end_reading: "off" }, { actor: "controlled QA", reason: "Use the recorded source policy", expected: studio.runtime.state().revision });
    const made = await studio.conversations.create("Nested source", { autoTitle: false });
    const parent = await studio.conversations.conversation(made.id);
    const original = await studio.extensions.work.start(studio.harness, parent, "nested-source", { title: "Recorded parent", objective: "Have a child return the supplied qualification, then read its result.", silent: true }, BG);
    const wait = async (host: typeof parent.id, unit: string) => {
      const until = Date.now() + 20_000;
      while (true) {
        await studio.harness.waitForIdle(BG);
        const record = (await studio.harness.snapshot(WorkDoc, host, BG))?.units[unit];
        if (record?.status === "done") return record;
        assert.ok(Date.now() < until, JSON.stringify(record));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await wait(parent.id, original.name);
    const originalId = conversationId(original.conversation)!;
    const source = (await studio.harness.snapshot(UnitInfoDoc, originalId, BG))!;
    const child = (await studio.harness.snapshot(WorkDoc, originalId, BG))!.units.u1!;
    const childInfo = (await studio.harness.snapshot(UnitInfoDoc, conversationId(child.conversation)!, BG))!;
    const template: WorkReplay = { unit: original.name, root: source.root!, start: source.start!, execution: source.execution!, children: [{ unit: "u1", root: childInfo.root!, start: childInfo.start!, execution: childInfo.execution! }] };
    const trial = await studio.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => { Object.assign(await tx.doc(BindingDoc, id), { kind: "workspace", trial: true }); } }, BG);
    assert.equal(await studio.spend.reserve("nested-pair", 2, "learning"), true);
    const ran = await studio.extensions.work.start(studio.harness, trial, "nested-trial", { title: "Trial parent", objective: "Have a child return the supplied qualification, then read its result." }, BG, undefined, "learning:nested-trial", { ...template, allowance: { key: "nested-pair", study: "learning" } });
    await wait(trial.id, ran.name);
    const ranId = conversationId(ran.conversation)!;
    const nested = (await studio.harness.snapshot(WorkDoc, ranId, BG))!.units.u1!;
    assert.equal(nested.status, "done");
    assert.notEqual(nested.silent, true, "the captured child uses the normal report path");
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversationId(nested.conversation)!, BG))!.budgetRoot, "learning:nested-trial");
    assert.equal((await studio.spend.today()).runs, 2);
    assert.equal((await studio.spend.today()).left, 28);
    const view = await (await studio.harness.conversation(ranId, BG))!.context(BG);
    assert.ok(view.entries.some(entry => entry.kind === "raqs.work-report"), "the parent actually received its child's report");
    assert.ok(view.messages.some(message => message.role === "toolResult" && message.toolName === "work_result" && !message.isError));
    await studio.spend.release("nested-pair");
    assert.equal(await studio.spend.reserve("nested-too-small", 1, "learning"), true);
    const stopped = await studio.extensions.work.start(studio.harness, trial, "nested-budget-stop", { title: "Trial parent", objective: "Have a child return the supplied qualification, then read its result." }, BG, undefined, "learning:nested-budget-stop", { ...template, allowance: { key: "nested-too-small", study: "learning" } });
    await wait(trial.id, stopped.name);
    const stoppedId = conversationId(stopped.conversation)!;
    const stoppedView = await (await studio.harness.conversation(stoppedId, BG))!.context(BG);
    const refused = stoppedView.messages.find(message => message.role === "toolResult" && message.toolName === "work_start");
    assert.ok(refused?.role === "toolResult" && refused.isError);
    assert.equal((refused.details as { modelBudgetStop?: { code: string } }).modelBudgetStop?.code, "budget_learning_reservation", "owned metadata distinguishes unavailable execution from a bad answer");
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, stoppedId, BG))?.units ?? {}).length, 0);
    await studio.spend.release("nested-too-small");
  } finally { await studio.close(); await fixture.close(); }
});

test("an arm's brief keeps the captured request, goal and plan and writes the caller's part again (§305)", () => {
  const captured = "The request: Compare A and B.\n\nThe goal, in the user's words: Which is cheaper?\n\nThe plan as it stands:\n- [delivered] read\n\nThe caller: Research Assistant (research-assistant).\n\nIts reports, who may each take a step:\n- agent-a (A)";
  assert.equal(rebriefed(captured, "The caller: Research Assistant (research-assistant).\n\nThe caller's routing, set by the user: hand cost checks over with the orders."), "The request: Compare A and B.\n\nThe goal, in the user's words: Which is cheaper?\n\nThe plan as it stands:\n- [delivered] read\n\nThe caller: Research Assistant (research-assistant).\n\nThe caller's routing, set by the user: hand cost checks over with the orders.");
  assert.equal(rebriefed("The request: no position here.", "The caller: X."), undefined, "a brief without the caller's part is not written again");
});

test("a plan the host made around a single delegation is not one its agent set, and is refused only as the Planner's would be (§308)", () => {
  const plan = (made?: JsonObject) => ({ id: "p1", _original: { definition: { id: "p1", steps: [], ...(made ? { made } : {}) } } });
  assert.deepEqual([plan(), plan({ by: "planner", run: "3", methods: [] }), plan({ by: "delegation", unit: "u7" }), plan({ by: "delegation", unit: "u7", revised: true }), { id: "p1" }].map(setPlan), [true, false, false, false, false]);
  // A delegation's plan that its agent grew is not refused as a revised Planner plan.
  const record = captured(); const definition = (record.plans as JsonObject[])[0]!._original as JsonObject;
  (definition.definition as JsonObject).made = { by: "delegation", unit: "u7", revised: true };
  const read = readPlanExecution(record, "p1");
  assert.ok(!("reason" in read && /revised the Planner/.test(read.reason)), JSON.stringify(read));
  (definition.definition as JsonObject).made = { by: "planner", run: "3", methods: [], revised: true };
  const planner = readPlanExecution(record, "p1");
  assert.ok("reason" in planner && /revised the Planner/.test(planner.reason));
});

test("T1-11: single-input nested Work Unit Subplans pass readPlanExecution via pi.user boundary while top-level conversations still require raqs.user", () => {
  // Nested Work Unit parent: has record.unit and single authentic pi.user assignment boundary (plus work-report arrivals).
  const nested = captured() as any;
  nested.unit = "u3";
  nested._original.conversation = "42";
  nested._original.boundaries = [
    { conversation: "42", kind: "pi.user", entry: 5 },
    { conversation: "42", kind: "raqs.work-report", entry: 9 },
  ];
  const ok = readPlanExecution(nested, "p1");
  assert.ok("value" in ok, "reason" in ok ? ok.reason : "");
  assert.equal(ok.value.steps[0]!.unit, "u7");

  // Multi-input nested Work Unit parent (second pi.user) is still rejected.
  const multi = structuredClone(nested);
  multi._original.boundaries.push({ conversation: "42", kind: "pi.user", entry: 12 });
  assert.ok("reason" in readPlanExecution(multi, "p1"));

  // Top-level conversation (no record.unit) with only pi.user (no raqs.user) is strictly rejected.
  const topLevel = captured() as any;
  topLevel._original.boundaries = [{ conversation: "1", kind: "pi.user", entry: 1 }];
  assert.ok("reason" in readPlanExecution(topLevel, "p1"));
});
