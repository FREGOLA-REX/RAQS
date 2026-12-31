import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { call, openStudio, say, scriptedModels, startEngine, proposeBuild } from "./support.ts";

test("a read-only specialist reads actual workspace material in production and trials without receiving mutation tools", async () => {
  const fixture = await startEngine();
  const offered: string[][] = [];
  // What each request may use: offered in full or named in its catalog (§63), so a role's scope is read, not its tier.
  const studio = await openStudio(fixture, scriptedModels(({ last, text, scope }) => {
    offered.push(scope);
    if (last.role === "user" && text.includes("Read")) return call("read", { path: "notes/context.md" });
    if (last.role === "user") return call("write", { path: "notes/context.md", content: "changed" });
    return say(text);
  }), "reader-roles");
  try {
    const asset = { kind: "agent", name: "Evidence Reader", scope: "Read existing evidence", content: { role: { owns: ["Read existing research and notes"], notOwns: ["Change files or run evaluations"] }, instructions: "Read the supplied existing research and workspace notes. Keep the evidence limits in the answer. Never change a file or start a numerical evaluation.", capabilities: ["read_research", "read_files"], card: { summary: "Read existing evidence", tags: ["review"] }, samples: ["Read the supplied note", "Explain the missing evidence"] } };
    const p = await proposeBuild(studio.engine, { build_id: "build-reader-roles", asset_id: "agent-evidence-reader", asset, record: { fixture: true }, rationale: "Exercise declared read-only capability assembly", parent_version: null });
    const reviewed = await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] });
    await studio.engine.decideProposal(p.proposal_id, reviewed, true);
    const created = await studio.conversations.create("Read-only review", { agent: "agent-evidence-reader" });
    const file = `conversations/${created.id}/notes/context.md`;
    studio.files.put(file, studio.files.store("The comparison used different cost settings; its ranking is not yet comparable."));
    await studio.conversations.send(created.id, "Read notes/context.md and preserve its qualification.");
    await studio.harness.waitForIdle(BG);
    const conversation = await studio.conversations.conversation(created.id);
    assert.match(JSON.stringify((await conversation.context(BG)).messages), /different cost settings/);
    assert.ok(offered.every((tools) => ["read", "files_find", "study_inspect", "artifact_read"].every((tool) => tools.includes(tool))));
    assert.ok(offered.every((tools) => ["write", "edit", "study_evaluate", "strategy_save", "data_fetch", "work_start"].every((tool) => !tools.includes(tool))));
    await studio.conversations.send(created.id, "Attempt the forbidden write.");
    await studio.harness.waitForIdle(BG);
    assert.equal(studio.files.read(file), "The comparison used different cost settings; its ranking is not yet comparable.");
    const results = (await conversation.context(BG)).messages.filter((m) => m.role === "toolResult");
    assert.ok(results.some((m) => m.toolName === "write" && m.isError));
    const agent = (await studio.extensions.resolveAgent("agent-evidence-reader"))!;
    const production = studio.extensions.agent(agent, "conversation").map((entry) => entry.name);
    const trial = studio.extensions.agent(agent, "unit", false).map((entry) => entry.name);
    assert.ok(production.includes("engine-workspace-read") && trial.includes("engine-workspace-read"));
    assert.ok(!production.includes("workspace-write") && !trial.includes("workspace-write"));
  } finally { await studio.close(); await fixture.close(); }
});

test("a general work unit does its brief as the platform's task worker and never gets more than the agent that started it", async () => {
  const fixture = await startEngine();
  // What each unit was offered and told, by the title its brief starts with.
  const seen: Record<string, { tools: string[]; system: string }> = {};
  const leadSystem: string[] = [];
  const early: string[] = [];
  const systemOf = (messages: readonly { role: string }[]) => messages.filter((message) => message.role === "system").map((message) => JSON.stringify(message)).join("\n");
  const studio = await openStudio(fixture, scriptedModels(async ({ messages, last, text, scope: tools }) => {
    if (last.role === "user" && text.includes("[Source: the coordinating agent")) {
      const title = /Work: ([^\n]+)/.exec(text)?.[1] ?? "";
      seen[title] = { tools, system: systemOf(messages) };
      // The lead's unit splits off one more check, and that unit may split again: only the host's guards bound it.
      if (title === "Check the note") return call("work_start", { title: "Deeper check", objective: "Check one cost figure in the note." });
      if (title === "Deeper check") await delay(300);
      return say("Checked: the ranking is not comparable until costs match.");
    }
    // Reading a unit's answer before it reports says it is still at work, rather than an empty page.
    if (last.role === "toolResult" && last.toolName === "work_start" && text.includes("Started u1")) return call("work_result", { unit: "u1", section: "answer" });
    if (last.role === "toolResult" && last.toolName === "work_result") {
      early.push(text);
      return say("Waiting for the report.");
    }
    if (last.role === "user" && text.includes("Delegate the note check")) leadSystem.push(systemOf(messages));
    if (last.role === "user" && text.includes('[Work unit u1 "Deeper check"')) return say("Checked: the ranking is not comparable until costs match.");
    const delegate = /Delegate the (\w+) check/.exec(last.role === "user" ? text : "");
    if (delegate) return call("work_start", { title: delegate[1] === "note" ? "Check the note" : `${delegate[1]} check`, objective: "Check whether the comparison's costs match." });
    return say("Noted.");
  }), "unit-roles");
  const settled = async (conversation: string) => {
    const id = conversationId(conversation)!;
    for (let tries = 0; tries < 400; tries++) {
      await studio.harness.waitForIdle(BG);
      const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {});
      if (units.length && units.every((unit) => unit.status !== "running")) return units;
      await delay(50);
    }
    throw new Error("the unit did not finish");
  };
  const adopt = async (id: string, name: string, capabilities: string[], marker: string) => {
    const asset = { kind: "agent", name, scope: "Coordinate reading of existing evidence", content: { role: { owns: ["Coordinate reading of existing research"], notOwns: ["Trading"] }, instructions: `${marker}: Coordinate reading of existing research. Hand focused checks to work units and keep the evidence limits in the answer.`, capabilities, card: { summary: "Coordinate reading of existing evidence", tags: ["review"] }, samples: ["Check one claim in the notes", "Split a review into checks"] } };
    const p = await proposeBuild(studio.engine, { build_id: `build-${id}`, asset_id: id, asset, record: { fixture: true }, rationale: "Exercise general work units started by an agent", parent_version: null });
    const reviewed = await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] });
    await studio.engine.decideProposal(p.proposal_id, reviewed, true);
  };
  const extensionsOf = async (conversation: string) => (await studio.harness.snapshot(UnitInfoDoc, conversationId(conversation)!, BG))!.execution!.extensions;
  try {
    await adopt("agent-evidence-lead", "Evidence Lead", ["read_research", "delegate"], "LEAD-ROLE");
    await adopt("agent-research-lead", "Research Lead", ["research", "delegate"], "RESEARCH-ROLE");

    // A unit the read-only lead starts: the task worker's role, the lead's read-only reach, nothing that evaluates,
    // saves or fetches; its work counts under the lead.
    const lead = await studio.conversations.create("Lead review", { agent: "agent-evidence-lead" });
    await studio.conversations.send(lead.id, "Delegate the note check of the comparison's costs.");
    const [unit] = await settled(lead.id);
    assert.equal(unit!.status, "done");
    assert.equal(unit!.agent, undefined, "no agent was named, so none is recorded");
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(unit!.conversation)!, BG))?.node, "agent-evidence-lead");
    const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(unit!.conversation)!, BG))!;
    assert.match(info.execution!.instructions, /^You are work unit u1 "Check the note"/);
    assert.doesNotMatch(info.execution!.instructions, /LEAD-ROLE/, "the starter's role is not the unit's");
    const extensions = info.execution!.extensions;
    assert.ok(["general-unit-prompt", "engine-workspace-read", "memory-recall"].every((name) => extensions.includes(name)), extensions.join(", "));
    assert.ok(!extensions.includes("engine-workspace") && !extensions.includes("memory") && !extensions.includes("workspace-read"), extensions.join(", "));
    const offered = seen["Check the note"]!.tools;
    assert.ok(["study_inspect", "artifact_read", "work_start"].every((tool) => offered.includes(tool)), offered.join(", "));
    assert.ok(["study_evaluate", "strategy_save", "data_fetch", "write", "read", "memory_save"].every((tool) => !offered.includes(tool)), offered.join(", "));
    assert.doesNotMatch(seen["Check the note"]!.system, /LEAD-ROLE/);
    // Every agent that can start units reads how to work with them, and so does every general unit below it: work nests
    // until the host's guards, not to a fixed depth (platform design §43).
    assert.match(leadSystem[0]!, /Working with work units:[\s\S]*Do not read a unit's result before it settles/);
    assert.match(seen["Check the note"]!.system, /Working with work units:/);
    assert.match(seen["Deeper check"]!.system, /Working with work units:/);
    assert.ok(early.some((item) => item.includes("has not answered yet (running)")), early.join("\n"));
    // The unit's own unit: the same reach as the lead, never more.
    const deeper = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(unit!.conversation)!, BG))!.units)[0]!;
    assert.equal(deeper.status, "done");
    assert.ok(seen["Deeper check"]!.tools.includes("work_start") && !seen["Deeper check"]!.tools.includes("study_evaluate") && !seen["Deeper check"]!.tools.includes("team_start"), seen["Deeper check"]!.tools.join(", "));
    // The lead's definition was not loaded there, so the facts do not say it was.
    await studio.extensions.facts.flush();
    const matrix = (await studio.engine.workFactsMatrix([unit!.conversation])) as { assets: { asset: string; loaded: number }[] };
    assert.ok(!matrix.assets.some((row) => row.asset === "agent-evidence-lead" && row.loaded > 0), JSON.stringify(matrix.assets));

    // A unit an agent that may research starts gets the whole workspace, as that agent has.
    const researcher = await studio.conversations.create("Research review", { agent: "agent-research-lead" });
    await studio.conversations.send(researcher.id, "Delegate the research check of the comparison's costs.");
    const [researchUnit] = await settled(researcher.id);
    assert.ok((await extensionsOf(researchUnit!.conversation)).includes("engine-workspace"));
    assert.ok(seen["research check"]!.tools.includes("study_evaluate") && !seen["research check"]!.system.includes("RESEARCH-ROLE"));

    // The Research Assistant's units have its whole workspace.
    const assistant = await studio.conversations.create("Assistant review");
    await studio.conversations.send(assistant.id, "Delegate the assistant check of the comparison's costs.");
    const [worker] = await settled(assistant.id);
    const workerExtensions = await extensionsOf(worker!.conversation);
    assert.ok(["general-unit-prompt", "engine-workspace", "memory-recall"].every((name) => workerExtensions.includes(name)), workerExtensions.join(", "));
    assert.ok(seen["assistant check"]!.tools.includes("study_evaluate"), "the assistant itself may run sealed evaluations, so its units may too");

    // An agent that left the roster starts no work units: what it may do can no longer be read.
    await studio.engine.retireAsset("agent-evidence-lead", "fixture");
    await studio.conversations.send(lead.id, "Delegate the note check again.");
    await studio.harness.waitForIdle(BG);
    const conversation = await studio.conversations.conversation(lead.id);
    const refusals = (await conversation.context(BG)).messages.filter((message) => message.role === "toolResult" && message.toolName === "work_start" && message.isError);
    assert.ok(refusals.some((message) => JSON.stringify(message.content).includes("no longer on the roster")), "a retired agent starts no work units");
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, conversationId(lead.id)!, BG))!.units).length, 1, "no second unit started");
  } finally { await studio.close(); await fixture.close(); }
});

test("delegation alone cannot start a standalone numerical Work or Team", async () => {
  const fixture = await startEngine();
  let draftId = "";
  const refusals: string[] = [];
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Check Work authorization") {
      return call("work_start", { title: "Single Study", objective: "Measure the drafted study.", mode: "research", study_draft: draftId });
    }
    if (last.role === "user" && text === "Check Team authorization") {
      return call("team_start", { title: "Numerical Team", question: "Compare the results using the frozen protocol.", kind: "research", topology: "diverge", study_draft: draftId });
    }
    if (last.role === "toolResult" && last.isError) refusals.push(text);
    return say("I kept this request within the role's permissions.");
  }), "standalone-dispatch-permissions");
  try {
    const data = await studio.engine.call("data.prepare_example", {}, { kind: "workspace" }, "dispatch-fixture-data", {}) as { id: string };
    const draft = await studio.engine.call("study.draft", { objective: "Test delegated authorization.", dataset: data.id, auto_fields: [] }, { kind: "workspace" }, "dispatch-fixture-draft", {}) as { draft_id: string };
    draftId = draft.draft_id;
    const id = "agent-dispatch-only";
    const proposed = await proposeBuild(studio.engine, {
      build_id: "build-dispatch-only", asset_id: id, parent_version: null, rationale: "Exercise permission bounds.",
      asset: { kind: "agent", name: "Dispatch Only", scope: "Coordinate work without numerical studies", content: {
        capabilities: ["delegate"], card: { summary: "Coordinate without Studies", tags: [] }, samples: ["Delegate a reading", "Delegate a second reading"],
      } },
      record: { fixture: true },
    });
    const review = await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: true }] });
    await studio.engine.decideProposal(proposed.proposal_id, review, true);
    const root = await studio.conversations.create("Delegation without research", { agent: id });
    for (const message of ["Check Work authorization", "Check Team authorization"]) {
      await studio.conversations.send(root.id, message);
      await studio.harness.waitForIdle(BG);
    }
    assert.equal(refusals.filter(message => message.includes("does not authorize this agent to start a Study")).length, 2, JSON.stringify(refusals));
    assert.deepEqual((await studio.harness.snapshot(WorkDoc, conversationId(root.id)!, BG))?.units ?? {}, {});
  } finally {
    await studio.close();
    await fixture.close();
  }
});
