// The organization in an open conversation: a skill mounted on an agent is in its next turn's catalog (read on demand,
// not carried in full), and a data tool whose connector is not mounted on the agent is refused with a way forward.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { watchEvents } from "@earendil-works/pi-durable";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine, proposeBuild, retireTestAgents } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const followed = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("[Skills mounted")).map((message) => (message.content as string).slice((message.content as string).indexOf("[Skills mounted")));

test("a skill mounted on an agent is in its next turn's catalog, and connectors gate data tools", async () => {
  const seen: string[][] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(followed(messages));
    if (last.role === "user" && text.includes("example data")) return call("data_prepare_example", {});
    if (last.role === "toolResult") return say(last.isError ? "That connector is not mounted on me." : "Prepared.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "organization");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await proposeBuild(studio.engine, { build_id: "build-test", asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      const review = await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true });
      await studio.engine.decideProposal(proposal.proposal_id, review, true);
    };
    await adopt("agent-reader", {
      kind: "agent",
      name: "Report Reader",
      scope: "Reads broker reports",
      content: {
        role: { owns: ["Reading reports"], notOwns: ["Trading"] },
        instructions: "Read the broker report the user names and list the hypotheses it makes, each with the page it comes from.",
        capabilities: ["research"],
        card: { summary: "Reads broker reports", tags: [] },
        samples: ["Read a report", "List hypotheses"],
      },
    });
    await adopt("method-pages", { kind: "skill", name: "Page Citations", scope: "citing report pages", content: { instructions: "Cite the page of every claim as p. N." } });

    // Starting point: the reader can reach data (it had the research capability), and has no methods of its own.
    const start = await studio.engine.organization();
    const nodes = { ...start.tree.nodes, "agent-reader": { ...start.tree.nodes["agent-reader"]!, connectors: [] } };
    await studio.engine.editOrganization({ nodes }, start.version, "The reader works without data connectors");

    const chat = await studio.conversations.create("Reading", { agent: "agent-reader" });
    await studio.conversations.send(chat.id, "Prepare some example data");
    await studio.harness.waitForIdle(BG);
    const messages = (await (await studio.conversations.conversation(chat.id)).context(BG)).messages;
    const refused = messages.find((message) => message.role === "toolResult" && message.toolName === "data_prepare_example");
    assert.ok(refused?.role === "toolResult" && refused.isError, "the tool is refused");
    assert.match(JSON.stringify(refused?.content), /connector_not_mounted[\s\S]*Agents page/);
    assert.deepEqual(seen[0], [], "no skills are mounted yet");

    // Mounted while the conversation is open: the next turn's catalog lists it.
    const now = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...now.tree.nodes, "agent-reader": { ...now.tree.nodes["agent-reader"]!, mounts: ["method-pages"] } } }, now.version, "Mount page citations on the reader");
    await studio.conversations.send(chat.id, "Read the report on page five");
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.at(-1)!.length, 1);
    assert.match(seen.at(-1)![0]!, /- Page Citations — citing report pages \(method-pages\)/);
    assert.doesNotMatch(seen.at(-1)![0]!, /Cite the page of every claim/, "the catalog names the skill; its text is read on demand");
    assert.match(seen.at(-1)![0]!, /not available to you because their connector is not mounted: data_fetch, data_prepare_example/);
    const agent = await (await studio.conversations.conversation(chat.id)).agent(BG);
    assert.doesNotMatch(agent.instructions ?? "", /Page Citations/, "the conversation's own instructions do not carry mounted skills");

    // The change shows where the work is: one line before the turn that first runs with it, and none after.
    const updates = async () => {
      const stream = await watchEvents(studio.harness, conversationId(chat.id)!, BG);
      void stream.stop();
      return stream.snapshot.entries.filter((entry) => entry.kind === "raqs.agent-updated").map((entry) => entry.data as { version?: boolean });
    };
    assert.deepEqual(await updates(), [{ agent: "Report Reader", skills: { added: ["Page Citations"], removed: [] }, connectors: { added: [], removed: [] }, version: false, routing: false, handoffs: [] }]);
    // A new version of the agent takes over the open conversation's instructions at its next turn.
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-test-2",
      asset_id: "agent-reader",
      asset: { kind: "agent", name: "Report Reader", scope: "Reads broker reports", content: { role: { owns: ["Reading reports"], notOwns: ["Trading"] }, instructions: "Read the broker report the user names and list its hypotheses with their pages, most testable first.", capabilities: ["research"], card: { summary: "Reads broker reports", tags: [] }, samples: ["Read a report", "List hypotheses"] } },
      record: { note: "a revised version for the test" },
      rationale: "Orders hypotheses by how testable they are",
      parent_version: (await studio.engine.assetHistory("agent-reader")).active,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    await studio.conversations.send(chat.id, "And the next report");
    await studio.harness.waitForIdle(BG);
    assert.equal((await updates()).at(-1)?.version, true, "the line says the agent has a new version");
    assert.match((await (await studio.conversations.conversation(chat.id)).agent(BG)).instructions ?? "", /most testable first/, "the conversation runs the new version");
    await studio.conversations.send(chat.id, "Thanks");
    await studio.harness.waitForIdle(BG);
    assert.equal((await updates()).length, 2, "nothing changed, nothing to say");
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

const together = (messages: readonly Message[]) =>
  messages.flatMap((message) => {
    if (message.role !== "system") return [];
    const out: string[] = [];
    const orgSection = (message as { sections?: Record<string, string> }).sections?.organization;
    if (typeof orgSection === "string" && orgSection) out.push(orgSection);
    if (typeof message.content === "string" && /^\[(Your routing in the user's organization|Your reports|Relevant reports|Direct reports)/m.test(message.content)) out.push(message.content);
    return out;
  });

test("how agents work together reaches each turn and each unit it starts, and a unit keeps what it started with", async () => {
  const notes: { who: string; notes: string[]; system: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages
      .flatMap((message) => (message.role !== "system" ? [] : [typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""), ...Object.values(message.sections ?? {}).filter((value): value is string => typeof value === "string")]))
      .join("\n");
    const unit = /You are work unit (u\d)/.exec(system)?.[1];
    if (last.role === "user") notes.push({ who: unit ?? "copilot", notes: together(messages), system });
    if (unit === "u1") return say("Checked 7 of 10 claims; the main one is on p. 3.");
    if (unit) return say("Noted one thing.");
    if (last.role === "user" && text.includes("with the reader")) return call("work_start", { title: "Read r1", objective: "Read report r1, pages 1-3.", agent: "agent-reader" });
    if (last.role === "user" && text.includes("yourself")) return call("work_start", { title: "Small", objective: "Note one thing." });
    if (last.role === "toolResult" && text.startsWith("Started")) return say("Started.");
    return say("Got it.");
  });
  const studio = await openStudio(fixture, models, "together");
  try {
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-test",
      asset_id: "agent-reader",
      asset: {
        kind: "agent",
        name: "Report Reader",
        scope: "Reads broker reports",
        content: { role: { owns: ["Reading reports"], notOwns: ["Trading"] }, instructions: "Read the broker report you are given and list the claims it makes, each with the page it comes from.", capabilities: ["research"], card: { summary: "Reads broker reports", tags: [] }, samples: ["Read a report", "List claims"] },
      },
      record: { note: "operator installation for the test" },
      rationale: "Seed for the test",
      parent_version: null,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const start = await studio.engine.organization();
    const handoff = { brief: "The report id and the pages to read.", returns: "Each claim with its page, and how many claims you checked out of how many." };
    const set = await studio.engine.editOrganization(
      { nodes: { ...start.tree.nodes, "research-assistant": { ...start.tree.nodes["research-assistant"]!, routing: "Hand report reading to Report Reader; ask it what it covered." }, "agent-reader": { ...start.tree.nodes["agent-reader"]!, handoff } } },
      start.version,
      "Say how reading is handed and reported",
    );

    const { id } = await studio.conversations.create();
    const copilot = await studio.conversations.conversation(id);
    const done = async (name: string) => {
      for (let tries = 0; tries < 400 && !["done", "blocked"].includes((await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units[name]?.status ?? ""); tries++) await delay(25);
      await studio.harness.waitForIdle(BG);
      return (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units[name]!;
    };
    await studio.conversations.send(id, "Read the report with the reader");
    const u1 = await done("u1");

    // The Research Assistant's turn carried its routing, and the reader with its role and handoff; the reader's unit was
    // told what to hand back.
    const asked = notes.find((item) => item.who === "copilot")!;
    assert.match(asked.notes.join("\n"), /Your routing in the user's organization[\s\S]*Hand report reading to Report Reader/);
    assert.match(asked.notes.join("\n"), /- Report Reader \(agent-reader\)\n  Owns: [^\n]+\n  Leaves to others: [^\n]+\n  Hand it: The report id and the pages to read\.\n  It hands back: Each claim with its page/, "the dispatcher sees what its report owns and leaves to others");
    const reader = notes.find((item) => item.who === "u1")!;
    assert.match(reader.system, /What your final answer hands back, as the organization asks of this line: Each claim with its page, and how many claims you checked out of how many\./);
    assert.deepEqual(reader.notes, [], "the reader hands no work, so it is shown no routing");
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(u1.conversation)!, BG);
    assert.deepEqual([info?.organization, info?.handoff], [set.version, handoff], "the unit records the version and the handoff it was held to");

    // A unit acting as the Research Assistant keeps the routing it started with; the next turn of the conversation follows the edit.
    await studio.conversations.send(id, "Do a small task yourself");
    const u2 = await done("u2");
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(u2.conversation)!, BG))?.routing, "Hand report reading to Report Reader; ask it what it covered.");
    assert.match(notes.find((item) => item.who === "u2")!.notes.join("\n"), /ask it what it covered/);
    const now = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...now.tree.nodes, "research-assistant": { ...now.tree.nodes["research-assistant"]!, routing: "Ask the user before handing work to Report Reader." } } }, now.version, "Ask first");
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(u2.conversation)!, BG))?.routing, "Hand report reading to Report Reader; ask it what it covered.", "the unit's copy is its own");
    await studio.conversations.send(id, "Anything else?");
    await studio.harness.waitForIdle(BG);
    assert.match(notes.filter((item) => item.who === "copilot").at(-1)!.notes.join("\n"), /Ask the user before handing work to Report Reader\./);
    // The change shows where the work is, as a change of mounts does: one line before the turn that runs with it.
    const stream = await watchEvents(studio.harness, copilot.id, BG);
    void stream.stop();
    const lines = stream.snapshot.entries.filter((entry) => entry.kind === "raqs.agent-updated").map((entry) => entry.data as { agent: string; routing: boolean; handoffs: string[] });
    assert.deepEqual(lines.map((line) => [line.agent, line.routing, line.handoffs]), [["Research Assistant", true, []]], "the first turns ran with the routing set before them; the edit is announced once");

    // The host's facts: the organization's routing was loaded on the turns that carried it, at the version in force.
    await studio.extensions.facts.flush();
    assert.ok((await studio.engine.workFactsOf("organization", set.version!)).roots.loaded >= 1);
  } finally {
    await studio.close();
  }
});

test("a skill handed along with a task reaches that unit only, marked, and its use is recorded as handed", async () => {
  const catalogs: Record<string, string[]> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages
      .flatMap((message) => (message.role !== "system" ? [] : [typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""), ...Object.values(message.sections ?? {}).filter((value): value is string => typeof value === "string")]))
      .join("\n");
    const unit = /You are work unit (u\d)/.exec(system)?.[1];
    if (unit && last.role === "user") catalogs[unit] = followed(messages);
    if (unit === "u1" && last.role === "user") return call("skill_read", { skill: "method-costs" });
    if (unit === "u2" && last.role === "user") return call("assets_read", { asset_ref: "method-costs" });
    if (unit) return say("Priced net of costs.");
    if (last.role === "user" && text.includes("ghost")) return call("work_start", { title: "Price", objective: "Price the trades.", agent: "agent-pricer", skills: ["method-ghost"] });
    if (last.role === "user" && text.includes("with the costs")) return call("work_start", { title: "Price", objective: "Price the trades.", agent: "agent-pricer", skills: ["method-costs"] });
    if (last.role === "user" && text.includes("without")) return call("work_start", { title: "Price again", objective: "Price the trades.", agent: "agent-pricer" });
    if (last.role === "toolResult") return say(last.isError ? `Refused: ${text}` : "Started.");
    return say("Got it.");
  });
  const studio = await openStudio(fixture, models, "handed");
  try {
    const adopt = async (assetId: string, asset: JsonObject) => {
      const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
      await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    };
    await adopt("agent-pricer", { kind: "agent", name: "Trade Pricer", scope: "Prices trades", content: { role: { owns: ["Pricing trades"], notOwns: ["Choosing trades"] }, instructions: "Price the trades you are given, net of every cost that applies, and say which costs you charged.", capabilities: ["research"], card: { summary: "Prices trades", tags: [] }, samples: ["Price these trades", "Net of costs"] } });
    await adopt("method-costs", { kind: "skill", name: "A-share Costs", scope: "pricing A-share trades", content: { instructions: "Charge stamp duty on sells and commission on both sides." } });
    const { id } = await studio.conversations.create();
    const copilot = await studio.conversations.conversation(id);
    const units = async () => (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units ?? {};
    const done = async (name: string) => {
      for (let tries = 0; tries < 400 && !["done", "blocked"].includes((await units())[name]?.status ?? ""); tries++) await delay(25);
      await studio.harness.waitForIdle(BG);
      return (await units())[name]!;
    };

    // Only what the Research Assistant can read itself can be handed along.
    await studio.conversations.send(id, "Have the pricer price it with the ghost rules");
    await studio.harness.waitForIdle(BG);
    const refused = (await (await studio.conversations.conversation(id)).context(BG)).messages.findLast((message) => message.role === "toolResult" && message.toolName === "work_start");
    assert.ok(refused?.role === "toolResult" && refused.isError);
    assert.match(JSON.stringify(refused.content), /method-ghost is not a skill you can read/);
    assert.deepEqual(await units(), {}, "nothing started");

    await studio.conversations.send(id, "Have the pricer price it with the costs");
    const u1 = await done("u1");
    const child = conversationId(u1.conversation)!;
    const binding = await studio.harness.snapshot(BindingDoc, child, BG);
    const version = (await studio.engine.assetHistory("method-costs")).active;
    assert.deepEqual(binding?.handed, { by: "research-assistant", refs: [`method-costs@${version}`] });
    assert.ok(binding?.mounts?.includes(`method-costs@${version}`), "readable through the unit's own readers");
    assert.deepEqual((await studio.harness.snapshot(UnitInfoDoc, child, BG))?.brief?.skills, [{ id: "method-costs", name: "A-share Costs" }]);
    assert.match(catalogs.u1![0]!, /- A-share Costs — pricing A-share trades \(method-costs\) · handed to you for this work/);
    assert.deepEqual((await studio.engine.organization()).tree.nodes["agent-pricer"]?.mounts, [], "nothing is mounted on the pricer");

    // The next task without it does not have it: a hand-along leaves nothing behind.
    await studio.conversations.send(id, "Have the pricer price it again without them");
    const u2 = await done("u2");
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(u2.conversation)!, BG))?.handed, undefined);
    assert.deepEqual(catalogs.u2 ?? [], [], "no catalog: the pricer has no skills of its own");
    const general = (await (await studio.harness.conversation(conversationId(u2.conversation)!, BG))!.context(BG)).messages.find((message) => message.role === "toolResult" && message.toolName === "assets_read");
    assert.ok(general?.role === "toolResult" && general.isError, "a general read of an asset does not reach a skill that is not its own");
    assert.match(JSON.stringify(general.content), /skill_not_mounted: method-costs is a skill\. Read skills with skill_read/);

    // Learning reads that the pricer got the skill by hand-along: listed and read there, each marked.
    await studio.extensions.facts.flush();
    const matrix = (await studio.engine.workFactsMatrix([id, u1.conversation])) as { assets: { node: string; asset: string; configured: number; listed: number; read: number; handed: number; mount_sources?: Record<string, string[]> }[] };
    const at = matrix.assets.find((item) => item.node === "agent-pricer" && item.asset === "method-costs")!;
    assert.deepEqual([at.configured, at.listed, at.read, at.handed], [1, 1, 1, 2]);
    assert.deepEqual(at.mount_sources, { configured: ["handed"], listed: ["handed"], read: ["handed"] });
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("a unit's whole answer can be read back however long it is", async () => {
  const long = Array.from({ length: 120 }, (_, index) => `Claim ${index + 1} is on page ${index + 2} and was checked against the text.`).join(" ");
  let read: Record<string, unknown> | undefined;
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.flatMap((message) => (message.role === "system" && typeof message.content === "string" ? [message.content] : [])).join("\n") + JSON.stringify(messages.filter((message) => message.role === "system"));
    if (/You are work unit u1/.test(system)) return say(long);
    if (last.role === "user" && text.includes("[Work unit u1")) return call("work_result", { unit: "u1", section: "answer", limit: 20000 });
    if (last.role === "toolResult" && last.toolName === "work_result") {
      read = JSON.parse(text);
      return say("Read it.");
    }
    if (last.role === "user") return call("work_start", { title: "Read", objective: "Read the report and list every claim with its page." });
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "long-answer");
  try {
    const { id } = await studio.conversations.create();
    const copilot = await studio.conversations.conversation(id);
    await studio.conversations.send(id, "List every claim in the report");
    for (let tries = 0; tries < 400 && !read; tries++) {
      await delay(25);
      await studio.harness.waitForIdle(BG);
    }
    assert.ok(long.length > 2000);
    assert.equal(read?.total, long.length, "the whole answer, not the short copy kept for lists");
    assert.equal(read?.text, long);
    assert.equal((await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!.summary!.length, 2000, "lists keep a short copy");
  } finally {
    await studio.close();
  }
});


test("an agent out of the structure is handed no work, and the refusal says so", async () => {
  const results: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult") return (results.push(text), say("Noted."));
    if (last.role === "user" && text.includes("with the reader")) return call("work_start", { title: "Read r1", objective: "Read report r1.", agent: "agent-reader" });
    return say("Got it.");
  });
  const studio = await openStudio(fixture, models, "out-of-structure");
  try {
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-out",
      asset_id: "agent-reader",
      asset: { kind: "agent", name: "Report Reader", scope: "Reads broker reports", content: { role: { owns: ["Reading reports"], notOwns: ["Trading"] }, instructions: "Read the broker report you are given and list the claims it makes, each with the page it comes from.", capabilities: ["research"], card: { summary: "Reads broker reports", tags: [] }, samples: ["Read a report", "List claims"] } },
      record: { note: "operator installation for the test" },
      rationale: "Seed for the test",
      parent_version: null,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const start = await studio.engine.organization();
    assert.deepEqual(start.nodes.find((node) => node.id === "agent-reader")?.role, { owns: ["Reading reports"], notOwns: ["Trading"] }, "the build's role is on its node");
    await studio.engine.editOrganization({ nodes: { ...start.tree.nodes, "agent-reader": { ...start.tree.nodes["agent-reader"]!, parent: null, handoff: null } } }, start.version, "Take the reader out of the structure");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Read the report with the reader");
    await studio.harness.waitForIdle(BG);
    assert.match(results.join("\n"), /Report Reader is out of the organization's structure: it stays on the roster, but no one hands it work/);
    // The user can still talk to it directly, and it knows its role.
    const direct = await studio.conversations.create("Reader", { agent: "agent-reader" });
    assert.ok((await studio.roster.resolve("agent-reader"))!.definition.role.owns.includes("Reading reports"));
    assert.ok(direct.id);
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});

test("tiered organization roster: > 3 direct reports keeps a compact index of all reports in the cached section and expands Top-3 BM25 matches dynamically", async () => {
  const captures: { section: string; notes: string[] }[] = [];
  const models = scriptedModels(({ messages, last }) => {
    if (last.role === "user") {
      const section = messages.flatMap((m) => (m.role === "system" && typeof (m as { sections?: Record<string, string> }).sections?.organization === "string" ? [(m as { sections: Record<string, string> }).sections.organization!] : [])).join("\n");
      const notes = messages.flatMap((m) => (m.role === "system" && typeof m.content === "string" && m.content.includes("[Direct reports most relevant") ? [m.content] : []));
      captures.push({ section, notes });
    }
    return say("Routed.");
  });
  const studio = await openStudio(fixture, models, "tiered-roster");
  try {
    const specs = [
      { id: "agent-broker-reader", name: "Broker Reader", owns: ["Reading broker research PDFs and extracting page-cited hypotheses"], notOwns: ["Order execution"] },
      { id: "agent-cost-auditor", name: "Cost Auditor", owns: ["Auditing A-share stamp duty, slippage, and minimum commission assumptions"], notOwns: ["Factor mining"] },
      { id: "agent-universe-guard", name: "Universe Guard", owns: ["Checking point-in-time index constituents and survivorship bias"], notOwns: ["Report writing"] },
      { id: "agent-macro-watcher", name: "Macro Watcher", owns: ["Summarizing macro rate and liquidity calendars"], notOwns: ["Backtesting"] },
    ];
    for (const spec of specs) {
      const proposal = await proposeBuild(studio.engine, {
        build_id: `build-${spec.id}`,
        asset_id: spec.id,
        asset: { kind: "agent", name: spec.name, scope: spec.owns[0]!, content: { role: { owns: spec.owns, notOwns: spec.notOwns }, instructions: `You own: ${spec.owns[0]}. Follow platform rules strictly.`, capabilities: ["read_research"], card: { summary: spec.owns[0]!, tags: [] }, samples: ["Task 1", "Task 2"] } },
        record: { fixture: true },
        rationale: "Tiered roster test",
        parent_version: null,
      });
      await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test", findings: [{ ok: true }], passed: true }), true);
    }
    // Together with Strategy Researcher, Research Assistant now has 5 direct reports (> 3).
    const { id } = await studio.conversations.create("Tiered check");
    await studio.conversations.send(id, "Audit our A-share stamp duty and minimum commission assumptions on the index constituents");
    await studio.harness.waitForIdle(BG);

    const turn = captures.at(-1)!;
    // Cached section lists ALL 5 reports in compact 1-line index without silent truncation.
    for (const expected of ["agent-broker-reader", "agent-cost-auditor", "agent-universe-guard", "agent-macro-watcher", "agent-strategy-researcher"]) {
      assert.match(turn.section, new RegExp(expected), `compact index keeps ${expected}`);
    }
    assert.doesNotMatch(turn.section, /\n  Leaves to others:/, "compact index omits verbose multi-line blocks when > 3 reports");
    // Dynamic beforeRequest expands full details for relevant matches.
    assert.equal(turn.notes.length, 1);
    assert.match(turn.notes[0]!, /Cost Auditor \(agent-cost-auditor\)\n  Owns: Auditing A-share stamp duty/);
    assert.match(turn.notes[0]!, /Universe Guard \(agent-universe-guard\)\n  Owns: Checking point-in-time index constituents/);
  } finally {
    await retireTestAgents(studio);
    await studio.close();
  }
});
