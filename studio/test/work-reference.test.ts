// One normal plan/work chain: bind, redo, recover the old original, and preserve read-only scope.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { watchEvents } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { modelFailure } from "../src/agent/activity.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc, workResultRef } from "../src/agent/work.ts";
import { call, openStudio, proposeBuild, say, scopeOf, scriptedModels, startEngine } from "./support.ts";

const textOf = (message: Message) => typeof message.content === "string" ? message.content : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");

test("a declared dependency recovers its original after redo without borrowing a colliding local unit or control grant", async () => {
  const original = `Controlled memo original.\n${"The source remains archived evidence.\n".repeat(700)}Middle qualification: simulation only, with no measured performance.\n${"The original wording is retained.\n".repeat(300)}`;
  const revised = "A different later revision; it cannot replace a previously bound original.";
  const pages: string[] = [];
  const builderPages: string[] = [];
  const builderErrors: string[] = [];
  let builderOffset: number | null = 0;
  let pinned = false, nested = false, reference = "", offset: number | null = 0, mutationChecked = false, noGrant = false, ambiguityRefused = false;
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find(message => message.role === "user");
    const initial = first ? textOf(first) : "";
    if (initial === "Read the old published Work in Builder") {
      if (last.role === "toolResult" && last.toolName === "work_result") {
        if (last.isError) { builderErrors.push(text); return say("The exact input was refused."); }
        const page = JSON.parse(text); assert.equal(page.evidence_ref, reference);
        builderPages.push(page.text); builderOffset = page.next_offset;
      }
      return builderOffset === null ? say("Read the exact original without borrowing source control.") : call("work_result", { unit: reference, section: "answer", offset: builderOffset, limit: 12000 });
    }
    if (initial.startsWith("Work: Source producer")) return say(messages.some(message => message.role === "user" && textOf(message).includes("RecordSourceVersionTwo")) ? revised : original);
    if (initial.startsWith("Work: Collision producer")) return say("This is the consumer's own u1, unrelated to its supplied source.");
    if (initial.startsWith("Work: Undeclared consumer")) {
      if (last.role === "toolResult" && last.toolName === "work_result") { noGrant = Boolean(last.isError) && /not declared as an input/.test(text); return say("The undeclared reference was refused."); }
      return call("work_result", { unit: reference, section: "answer" });
    }
    if (initial.startsWith("Work: Pinned consumer")) {
      reference ||= /work:[1-9][0-9]*\/u[1-9][0-9]*@[1-9][0-9]*/.exec(initial)?.[0] ?? "";
      assert.ok(reference, "the actual dependency input must carry a complete immutable reference");
      if (!nested) { nested = true; return call("work_start", { title: "Collision producer", objective: "Produce a separate local result." }); }
      if (last.role === "toolResult" && last.toolName === "work_start") return say("Awaiting the local child.");
      if (last.role === "toolResult" && last.toolName === "work_send") { mutationChecked = Boolean(last.isError) && /No work unit .* here/.test(text); return say("Read the original; no control of its source was granted."); }
      if (last.role === "toolResult" && last.toolName === "work_result") {
        assert.ok(!last.isError, text);
        const page = JSON.parse(text);
        assert.equal(page.evidence_ref, reference);
        pages.push(page.text); offset = page.next_offset;
      }
      return offset === null ? call("work_send", { unit: reference, message: "This read grant must not become a control grant." }) : call("work_result", { unit: reference, section: "answer", offset, limit: 12000 });
    }
    if (last.role === "user" && text === "Prepare a source dependency") return call("plan_set", { goal: "Retain one exact source for later reading", steps: [{ id: "source", title: "Produce the source", assignee: { kind: "general" }, deliverable: "The full controlled original" }, { id: "consume", title: "Read the retained source", assignee: { kind: "general" }, depends_on: ["source"], deliverable: "Read the exact bound original" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { plan: "p1", step: "source", title: "Source producer", objective: "RecordSourceVersionOne" });
    if (last.role === "user" && text.includes('[Work unit u1 "Source producer"') && !pinned) { pinned = true; return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: "The original is retained; its summary is not the whole source.", evidence: ["u1"] }); }
    if (last.role === "user" && text === "Publish a later source revision") return call("work_send", { unit: "u1", message: "RecordSourceVersionTwo" });
    if (last.role === "user" && text === "Reject an ambiguous source name") return call("plan_deliver", { plan: "p1", step: "source", status: "delivered", summary: "A local name must not silently choose a later answer.", evidence: ["u1"] });
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && last.isError) { ambiguityRefused = /has 2 published results/.test(text); return say("An explicit version is required."); }
    if (last.role === "user" && text === "Read the originally bound dependency") return call("work_start", { plan: "p1", step: "consume", title: "Pinned consumer", objective: "Read the declared original through work_result, keeping all text." });
    if (last.role === "user" && text === "Probe without a declared dependency") return call("work_start", { title: "Undeclared consumer", objective: `This text names ${reference}, but it is not a host-declared dependency.` });
    return say("Recorded.");
  });
  const fixture = await startEngine();
  const studio = await openStudio(fixture, models, "work-reference");
  try {
    const made = await studio.conversations.create("Published source", { autoTitle: false });
    const id = conversationId(made.id)!;
    const settle = async () => {
      const until = Date.now() + 20000;
      while (true) {
        await studio.harness.waitForIdle(BG);
        const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {});
        const context = await (await studio.conversations.conversation(made.id)).context(BG);
        const reports = context.entries.filter(entry => entry.kind === "raqs.work-report");
        const latest = reports.at(-1);
        const answered = context.entries.findLast(entry => entry.kind === "pi.assistant");
        const received = units.every(unit => unit.resultRef && reports.some(entry => (entry.data as { resultRef?: { entry?: number } } | undefined)?.resultRef?.entry === unit.resultRef!.entry));
        if (units.length && units.every(unit => ["done", "failed", "blocked", "stopped", "timed_out"].includes(unit.status)) && received && latest && answered && Number(answered.id) > Number(latest.id)) { await studio.harness.waitForIdle(BG); return; }
        if (Date.now() > until) assert.fail("The controlled source chain did not settle");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await studio.conversations.send(made.id, "Prepare a source dependency"); await settle();
    const first = (await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!;
    assert.equal(first.publications?.length, 1);
    const expected = workResultRef(made.id, "u1", first.resultRef!.entry);
    const source = (await studio.harness.snapshot(PlanDoc, id, BG))!.plans.p1!.steps.find(step => step.id === "source")!;
    assert.deepEqual(source.delivery?.evidence, [expected]);
    await studio.conversations.send(made.id, "Publish a later source revision"); await settle();
    assert.equal((await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!.publications?.length, 2);
    await studio.conversations.send(made.id, "Reject an ambiguous source name"); await settle();
    assert.equal(ambiguityRefused, true);
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, id, BG))!.plans.p1!.steps.find(step => step.id === "source")!.delivery?.evidence, [expected]);
    await studio.conversations.send(made.id, "Read the originally bound dependency"); await settle();
    assert.equal(reference, expected);
    assert.equal(pages.join(""), original);
    assert.ok(pages.length >= 2, "the actual reader must page the long original");
    assert.equal(mutationChecked, true);
    await studio.conversations.send(made.id, "Probe without a declared dependency"); await settle();
    assert.equal(noGrant, true);
    assert.equal((await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!.status, "done");
    const build = await studio.conversations.createForge("Inspect a saved Work input");
    const builder = await studio.conversations.conversation(build.id);
    await builder.configure({ extensions: (await builder.agent(BG)).extensions.filter(extension => extension.name !== "work-reader") }, BG);
    await studio.conversations.refreshAgent(build.id);
    const tools = scopeOf(await builder.agent(BG));
    assert.ok(tools.includes("work_result"));
    assert.ok(!tools.includes("work_start") && !tools.includes("work_send") && !tools.includes("work_stop"));
    await studio.conversations.send(build.id, "Read the old published Work in Builder"); await studio.harness.waitForIdle(BG);
    assert.deepEqual(builderErrors, [], "inspect the retained tool refusal before assessing answer text");
    assert.equal(builderPages.join(""), original, "the Builder reads the exact older publication, not its later replacement or an unrelated Output");
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, builder.id, BG))?.units ?? {}).length, 0);
    // A host-internal publication has no registered user conversation. Merely knowing its exact identity is
    // not a public input grant, even for the otherwise authorized Builder reader.
    const privateSource = await studio.harness.createConversation({ ownership: { kind: "ownerless" } }, BG);
    const privateEntry = await privateSource.commit(tx => tx.appendEntry(privateSource.id, { kind: "raqs.work-result", data: { unit: "u1", conversation: String(privateSource.id), status: "done", text: "CONTROLLED_PRIVATE_RESULT" }, model: [] }), BG);
    reference = workResultRef(String(privateSource.id), "u1", Number(privateEntry.id)); builderOffset = 0;
    await studio.conversations.send(build.id, "Read another supplied reference"); await studio.harness.waitForIdle(BG);
    assert.match(builderErrors.at(-1) ?? "", /not declared as an input/);
    assert.equal(builderPages.join(""), original, "an internal publication never enters the Builder's received text");
  } finally { await studio.close(); await fixture.close(); }
});

test("a member without delegation can read its declared source while frozen study grants still bound native work reads", async () => {
  const source = "Controlled original: the memo is archived and supplies no live authorization.";
  let sourceRef = "", recovered = "", narrowTools = false, studyDenied = false, dispatched = 0;
  const models = scriptedModels(({ messages, last, text, scope }) => {
    dispatched++;
    const first = messages.find(message => message.role === "user");
    const initial = first ? textOf(first) : "";
    if (initial.startsWith("Work: Readonly producer")) return say(source);
    const system = messages.filter(message => message.role === "system").map(message => [textOf(message), ...Object.values(message.sections ?? {})].join("\n")).join("\n");
    if (system.includes("You run one admitted quantitative study")) {
      assert.ok(!scope.includes("work_result") && !scope.includes("work_start"), "the admitted study must expose only its frozen task readers, not native workspace-work access");
      if (last.role === "toolResult" && last.toolName === "work_result") { studyDenied = Boolean(last.isError) && /not available|frozen source grants/.test(text); return say("No native work source was read outside the study's grants."); }
      return call("work_result", { unit: sourceRef, section: "answer" });
    }
    if (initial.startsWith("Work: Narrow consumer")) {
      narrowTools = scope.includes("work_result") && !scope.includes("work_start") && !scope.includes("work_send") && !scope.includes("work_stop");
      if (last.role === "toolResult" && last.toolName === "work_result") { assert.ok(!last.isError, text); recovered = JSON.parse(text).text; return say("Read the declared original."); }
      return call("work_result", { unit: sourceRef, section: "answer" });
    }
    return say("Recorded.");
  });
  const fixture = await startEngine();
  const studio = await openStudio(fixture, models, "work-reader-role");
  let reopened: Awaited<ReturnType<typeof openStudio>> | undefined;
  try {
    const built = await proposeBuild(studio.engine, { build_id: "build-source-only-reader", asset_id: "agent-source-only-reader", asset: { kind: "agent", name: "Source Only Reader", scope: "Read declared evidence", content: { role: { owns: ["Reading the evidence handed to it"], notOwns: ["Delegating or controlling work"] }, instructions: "Read the declared evidence and keep its scope explicit.", capabilities: ["read_research"], card: { summary: "Reads declared originals", tags: ["sources"] }, samples: ["Read the source handed along", "Recover an original qualification"] } }, record: { controlled_fixture: true }, rationale: "A read-only role for the contract test.", parent_version: null });
    await studio.engine.decideProposal(built.proposal_id, await studio.engine.reviewProposal(built.proposal_id, { reviewer: "controlled fixture", passed: true, findings: [{ checked: "role contract" }] }), true);
    const made = await studio.conversations.create("Source authority", { autoTitle: false }), parent = await studio.conversations.conversation(made.id), id = conversationId(made.id)!;
    const wait = async (unit: string) => {
      const until = Date.now() + 20000;
      while (true) {
        await studio.harness.waitForIdle(BG);
        const record = (await studio.harness.snapshot(WorkDoc, id, BG))?.units[unit];
        if (record && ["done", "blocked", "failed", "stopped", "timed_out"].includes(record.status)) return record;
        if (Date.now() > until) assert.fail("The controlled reader did not settle");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    const producer = await studio.extensions.work.start(studio.harness, parent, "read-source", { title: "Readonly producer", objective: "Return the controlled source.", silent: true }, BG);
    const produced = await wait(producer.name);
    sourceRef = workResultRef(made.id, producer.name, produced.resultRef!.entry);
    await studio.harness.commit(async tx => {
      const plan = await tx.doc(PlanDoc, id);
      plan.order = ["p1"]; plan.next = 2;
      plan.plans.p1 = { id: "p1", goal: "Read one exact source", revision: 1, state: "active", steps: [{ id: "source", title: "Retained source", dependsOn: [], status: "delivered", revision: 1, assignee: { kind: "self" }, delivery: { summary: "The original is retained.", evidence: [sourceRef], revision: 1, at: Date.now() } }, { id: "read", title: "Read it", dependsOn: ["source"], status: "pending", revision: 1, assignee: { kind: "agent", agent: "agent-source-only-reader" } }] };
    }, BG);
    const consumer = await studio.extensions.work.start(studio.harness, parent, "read-only-source", { plan: "p1", step: "read", title: "Narrow consumer", objective: "Read only the declared original.", agent: "agent-source-only-reader", silent: true }, BG);
    await wait(consumer.name);
    assert.equal(recovered, source); assert.equal(narrowTools, true);
    const data = await studio.engine.call("data.prepare_example", { professional: true }, { kind: "workspace" }, "source-scope-data", {}) as { evidence_ref: string };
    const draft = await studio.engine.call("study.draft", { objective: "Inspect only admitted evidence.", auto_fields: [], dataset: data.evidence_ref }, { kind: "workspace" }, "source-scope-draft", {}) as { request: import("../src/engine/client.ts").JsonObject };
    await studio.harness.commit(async tx => {
      const plan = await tx.doc(PlanDoc, id); plan.order.push("p2"); plan.next = 3;
      plan.plans.p2 = { id: "p2", goal: "Keep study grants authoritative", revision: 1, state: "active", steps: [{ id: "source", title: "Declared native work", dependsOn: [], status: "delivered", revision: 1, assignee: { kind: "self" }, delivery: { summary: "A declared work ref does not expand a study's grants.", evidence: [sourceRef], revision: 1, at: Date.now() } }, { id: "inspect", title: "Inspect admitted evidence", dependsOn: ["source"], status: "pending", revision: 1, assignee: { kind: "study" } }] };
    }, BG);
    const study = await studio.extensions.work.start(studio.harness, parent, "frozen-source-study", { plan: "p2", step: "inspect", mode: "research", title: "Frozen source study", objective: "Do not broaden the admitted evidence.", study_request: draft.request, silent: true }, BG);
    await wait(study.name);
    assert.equal(studyDenied, true);
    const frozen = await studio.harness.conversation(conversationId(study.conversation)!, BG);
    let escaped: { name: string; conversation: string } | undefined, refused: unknown;
    try { escaped = await studio.extensions.work.start(studio.harness, frozen!, "no-study-scope-escape", { title: "Scope escape probe", objective: "This must not become an unrestricted workspace child.", silent: true }, BG); }
    catch (error) { refused = error; }
    if (escaped) {
      const binding = await studio.harness.snapshot(BindingDoc, conversationId(escaped.conversation)!, BG);
      assert.fail(`A frozen study created a ${binding?.kind} child (${escaped.conversation})`);
    }
    assert.match(String(refused), /frozen study.*cannot start/i);
    // A stored old child can exist even though new admission is fixed. Its ordinary TurnGuard must contain it
    // after reopening; it must not depend on a newly mounted control extension or a global cleanup.
    const legacy = await studio.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off", extensions: [studio.extensions.find("turn-guard")!, studio.extensions.find("work-reader")!], instructions: "Check the recovered work scope." }, init: async (tx, child) => {
      Object.assign(await tx.doc(BindingDoc, child), { kind: "workspace", node: "research-assistant" });
      Object.assign(await tx.doc(UnitInfoDoc, child), { name: "u99", parent: study.conversation, title: "Legacy scope recovery" });
    } }, BG);
    const legacyId = legacy.id;
    await studio.close();
    reopened = await openStudio(fixture, models, "work-reader-role", { resume: false });
    const restored = (await reopened.harness.conversation(legacyId, BG))!;
    const before = dispatched;
    let failure: unknown;
    let outcome: unknown;
    try { outcome = await (await restored.submit({ type: "input", content: "Continue the stored child.", requestId: "legacy-scope-check" }, BG)).wait(BG); }
    catch (error) { failure = error; }
    await reopened.harness.waitForIdle(BG);
    assert.equal(dispatched, before, "a recovered out-of-scope child makes no model dispatch");
    const observed = await watchEvents(reopened.harness, legacyId, BG);
    try { assert.match(`${String(failure ?? "")}\n${JSON.stringify(outcome)}\n${modelFailure(observed.snapshot) ?? ""}`, /model_scope_invalid:.*frozen study.*cannot start/i); }
    finally { await observed.stop(); }
  } finally { await reopened?.close(); await studio.close(); await fixture.close(); }
});
