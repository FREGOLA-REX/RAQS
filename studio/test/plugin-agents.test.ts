// First-class plugin agents (unified package model): standard/Claude-format plugins install bundled agents directly as
// first-class roster Agents + Playbooks + Organization nodes under the Research Assistant, with plugin skills/connectors
// mounted, distinct qualified names across packages ("review-kit:reviewer" vs "audit-kit:reviewer"), capability narrowing
// under restricted parent delegators, and full RSI Playbook learning & preservation across package upgrades.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { BindingDoc, conversationId, TurnDoc } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { mountedOn } from "../src/agents/organization.ts";
import { playbookId } from "../src/agents/roster.ts";
import type { ProposalItem } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { CuratorDoc, mainDefect } from "../src/learning/curator.ts";
import { changedAgents } from "../src/learning/dependents.ts";
import { withPlaybook } from "../src/studio.ts";
import { call, type Fixture, openStudio, PLATFORM, proposeBuild, recordLoss, say, scriptedModels, startEngine, zipped } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const agentFile = (name: string, description: string, tools: string, body: string) => `---\nname: ${name}\ndescription: ${description}\ntools: ${tools}\n---\n\n${body}\n`;

const orgTextOf = (messages: readonly Message[]) =>
  messages.flatMap((m) => {
    if (m.role !== "system") return [];
    const out: string[] = [];
    const sec = (m as { sections?: Record<string, string> }).sections?.organization;
    if (typeof sec === "string" && sec) out.push(sec);
    if (typeof m.content === "string" && /^\[(Your routing|Your reports|Relevant reports)/m.test(m.content)) out.push(m.content);
    return out;
  }).join("\n");

test("standard plugins install bundled agents as first-class roster members with distinct qualified names and capability narrowing on child delegation", async () => {
  const units: Record<string, { scope: string[]; system: string }> = {};
  const results: string[] = [];
  let rootOrg = "";
  let plannerBrief = "";
  const models = scriptedModels(({ messages, last, text, scope }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    if (system.includes("You plan work for the agent that called you")) return last.role === "user" ? (plannerBrief = text, call("plan_propose", { none: "One reviewer answers it." })) : say("Handed in.");
    if (last.role === "user" && text === "Make a plan for the review") return call("plan_make", { goal: "Are the saved run's costs realistic?", request: "Review whether the saved run's costs are realistic." });

    const isLead = system.includes("You are lead, an agent in the user's organization");
    const isReviewKitReviewer = system.includes("Read the saved run and report what its costs leave out.");
    const isAuditKitReviewer = system.includes("Write the audit notes the work asks for.");
    const who = isLead ? "review-kit:lead" : isReviewKitReviewer ? "review-kit:reviewer" : isAuditKitReviewer ? "audit-kit:reviewer" : system.includes("You are work unit") ? "general" : undefined;
    if (who && last.role === "user" && text.startsWith("Work: ")) units[who] = { scope, system };

    if (who === "review-kit:lead") {
      if (last.role === "user" && text.includes("Work: Lead the review")) return call("work_start", { title: "Write notes", objective: "Write the review notes as a file.", agent: "audit-kit:reviewer", returns: "files" });
      if (last.role === "toolResult" && last.toolName === "work_start" && last.isError) return (results.push(text), call("work_start", { title: "Write notes", objective: "Give the review notes in your answer.", agent: "audit-kit:reviewer" }));
      if (last.role === "toolResult" && last.toolName === "work_start" && !results.some((item) => item.includes("General check"))) return (results.push("General check"), call("work_start", { title: "General check", objective: "Check the notes for missing costs." }));
      return say("Coordinated.");
    }
    if (who) return say("Reviewed: costs are recorded.");
    if (last.role === "user" && text === "Review with the plugin reviewer") return (rootOrg = orgTextOf(messages), call("work_start", { title: "Review costs", objective: "Review the saved run's costs.", agent: "review-kit:reviewer" }));
    if (last.role === "user" && text === "Lead with the plugin lead") return call("work_start", { title: "Lead the review", objective: "Have the notes written and checked.", agent: "review-kit:lead" });
    const planned = (agent: string) => call("plan_set", { goal: "Are the saved run's costs realistic?", steps: [{ id: "review", title: "Review the saved run's costs", assignee: { kind: "agent", agent }, deliverable: "What the costs leave out" }] });
    if (last.role === "user" && text === "Plan the review") return planned("nowhere-kit:reviewer");
    if (last.role === "toolResult" && last.toolName === "plan_set") return last.isError ? (results.push(text), planned("review-kit:reviewer")) : call("work_start", { title: "Review costs", objective: "Review the saved run's costs.", step: "review" });
    if (last.role === "user" && text === "Find a cost reviewer") return call("agents_find", { query: "Reviews a saved run's costs" });
    if (last.role === "toolResult" && last.toolName === "agents_find") return (results.push(`FOUND ${text}`), say("Found."));
    if (last.role === "user" && text === "Hand it to the plugin reviewer") return call("work_start", { title: "Review costs", objective: "Review the saved run's costs.", agent: "review-kit:reviewer" });
    if (last.role === "toolResult" && last.toolName === "work_start" && last.isError) return (results.push(text), say("Refused."));
    return say("Noted.");
  });

  const studio = await openStudio(fixture, models, "plugin-agents"), gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  const settled = async (conversation: string, count: number) => {
    const id = conversationId(conversation)!;
    for (let tries = 0; tries < 400; tries++) {
      const work = await studio.harness.snapshot(WorkDoc, id, BG);
      if (Object.keys(work?.units ?? {}).length >= count && Object.values(work!.units).every((unit) => !["running", "waiting_input"].includes(unit.status))) return work!;
      await delay(25);
      await studio.harness.waitForIdle(BG);
    }
    throw new Error(`The work of ${conversation} did not settle: ${results.join(" | ")}`);
  };
  const bindingOf = async (conversation: string) => (await studio.harness.snapshot(BindingDoc, conversationId(conversation)!, BG))!;

  try {
    const review = await api("POST", "/api/packages/plugins", { filename: "review-kit.zip", data: zipped({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "review-kit", version: "1.0.0", description: "Cost review" }),
      "skills/cost-rules/SKILL.md": "---\nname: cost-rules\ndescription: A-share cost checklist\n---\n\nCheck stamp duty and commission.\n",
      "agents/reviewer.md": agentFile("reviewer", "Reviews a saved run's costs", "Read, Grep", "Read the saved run and report what its costs leave out."),
      "agents/lead.md": agentFile("lead", "Leads a cost review", "Read, Task", "Have the notes written by the audit reviewer, then have them checked."),
    }) });
    const audit = await api("POST", "/api/packages/plugins", { filename: "audit-kit.zip", data: zipped({
      "agents/reviewer.md": agentFile("reviewer", "Writes audit notes", "Read, Write", "Write the audit notes the work asks for."),
    }) });

    const reviewer = review.agents.find((item: { id: string }) => item.id === "agent-review-kit-reviewer");
    const leadAgent = review.agents.find((item: { id: string }) => item.id === "agent-review-kit-lead");
    const auditor = audit.agents.find((item: { id: string }) => item.id === "agent-audit-kit-reviewer");
    assert.ok(reviewer && leadAgent && auditor && reviewer.id !== auditor.id, "equal short names in two packages install as distinct first-class agents");

    const org = await studio.engine.organization();
    assert.ok(org.nodes.some((n) => n.id === reviewer.id && n.parent === "research-assistant"), "installed directly under Research Assistant");
    assert.ok((await studio.engine.organizationNode(reviewer.id)).mounts.some((m) => m.id === "skill-cost-rules"), "plugin skills are mounted on the plugin's agents");
    const readers = [leadAgent.id, reviewer.id, "research-assistant"].sort();
    assert.deepEqual(mountedOn(org, "skill-cost-rules").sort(), readers);
    const learned = { asset_id: "skill-cost-rules", asset: { kind: "skill", content: {} } };
    assert.deepEqual(changedAgents(learned, org).sort(), readers);
    assert.deepEqual(mountedOn(org, "skill-draft"), [], "the every-skill mount reaches only active skills");
    assert.deepEqual(changedAgents({ ...learned, asset_id: "skill-draft", placement: { nodes: [reviewer.id] } }, org), [reviewer.id]);

    // Research Assistant delegates by qualified name "review-kit:reviewer" (or agent id).
    const root = await studio.conversations.create("Plugin review");
    await studio.conversations.send(root.id, "Review with the plugin reviewer");
    const rootWork = await settled(root.id, 1);
    assert.match(rootOrg, /agent-review-kit-reviewer/, "plugin agents appear in the organization roster");
    const handed = rootWork.units.u1!;
    assert.equal(handed.agent?.id, reviewer.id);
    assert.equal(handed.status, "done");
    const reviewing = await bindingOf(handed.conversation);
    assert.equal(reviewing.node, reviewer.id, "runs as its own first-class organization node");
    const shown = units["review-kit:reviewer"]!;
    assert.match(shown.system, /You are reviewer, an agent in the user's organization[\s\S]*version /);
    assert.match(shown.system, /Read the saved run and report what its costs leave out\./);
    assert.ok(shown.scope.includes("files_find") && !shown.scope.includes("work_return") && !shown.scope.includes("work_start"), shown.scope.join(", "));

    // Move audit-kit:reviewer under review-kit:lead to verify capability narrowing: lead lacks `files` (Write),
    // so even though audit-kit:reviewer declares Write, delegating from lead narrows its child unit's capabilities!
    const movedOrg = await studio.engine.organization();
    await studio.engine.editOrganization(
      { nodes: { ...movedOrg.tree.nodes, [auditor.id]: { ...movedOrg.tree.nodes[auditor.id]!, parent: leadAgent.id } } },
      movedOrg.version,
      "Move audit reviewer under review lead",
    );

    const lead = await studio.conversations.create("Plugin lead");
    await studio.conversations.send(lead.id, "Lead with the plugin lead");
    const leading = (await settled(lead.id, 1)).units.u1!;
    const leadWork = await settled(leading.conversation, 2);
    assert.match(results.join("\n"), /This work cannot make files: hand it to an agent allowed to write files/);
    const written = Object.values(leadWork.units).find((unit) => unit.agent?.id === auditor.id)!;
    assert.deepEqual([...(await bindingOf(written.conversation)).limits!].sort(), ["read_files", "read_research"], "Write is narrowed to what the caller (lead) may do");
    assert.ok(!units["audit-kit:reviewer"]!.scope.includes("write"), units["audit-kit:reviewer"]!.scope.join(", "));

    // Plans & Planner see first-class plugin agents as direct reports (resolvable by qualified name or id).
    const planning = await studio.conversations.create("Planned plugin review");
    await studio.conversations.send(planning.id, "Plan the review");
    const plannedWork = await settled(planning.id, 1);
    assert.match(results.join("\n"), /step review: nowhere-kit:reviewer is not one of your reports/);
    assert.equal(plannedWork.units.u1!.agent?.id, reviewer.id);

    await studio.conversations.send(planning.id, "Make a plan for the review");
    await studio.harness.waitForIdle(BG);
    assert.match(plannerBrief, /agent-review-kit-reviewer/);

    // A peer member without `reviewer` reporting to it is refused; moving `reviewer` under it offers it via `agents_find`.
    const proposal = await proposeBuild(studio.engine, {
      build_id: "build-checker",
      asset_id: "agent-checker",
      asset: { kind: "agent", name: "Plugin Checker", scope: "Checks reviews", content: { role: { owns: ["Checking reviews"], notOwns: ["Trading"] }, instructions: "Check the reviews you are given.", capabilities: ["read_research", "delegate"], card: { summary: "Checks reviews", tags: [] }, samples: ["Check a review", "Check two reviews"] } },
      record: { note: "operator installation for the test" },
      rationale: "Seed for the test",
      parent_version: null,
    });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
    const member = await studio.conversations.create("Checker", { agent: "agent-checker" });
    await studio.conversations.send(member.id, "Hand it to the plugin reviewer");
    await studio.harness.waitForIdle(BG);
    assert.match(results.join("\n"), /does not report to you in the user's organization/);

    const latestTree = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...latestTree.tree.nodes, [reviewer.id]: { ...latestTree.tree.nodes[reviewer.id]!, parent: "agent-checker" } } }, latestTree.version, "Place reviewer under checker");
    const attached = await studio.conversations.create("Checker with reviewer", { agent: "agent-checker" });
    await studio.conversations.send(attached.id, "Find a cost reviewer");
    await studio.harness.waitForIdle(BG);
    const found = results.find((item) => item.startsWith("FOUND "))!;
    assert.match(found, /"id":"agent-review-kit-reviewer"/);
  } finally {
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-review-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-audit-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup").catch(() => undefined);
    await gateway.close();
    await studio.close();
  }
});

test("a candidate Playbook's instructions take the place of the installed Playbook in a plugin agent's run, keeping the header", () => {
  const installed = "Read the saved run and report what its costs leave out.";
  const run = `You are reviewer (version 0123456789abcdef), a specialist agent on a quantitative research platform.\n\n${installed}`;
  const candidate = { asset_id: "playbook-agent-review-kit-reviewer", parent: { content: { instructions: installed } }, asset: { kind: "playbook", content: { instructions: `${installed} Read the recorded costs of every run first.` } } } as unknown as ProposalItem;
  const replaced = withPlaybook(run, candidate);
  assert.ok(replaced.startsWith("You are reviewer (version 0123456789abcdef)"));
  assert.ok(replaced.endsWith("Read the recorded costs of every run first.") && replaced.split(installed).length === 2);
});

test("a plugin agent's defect is attributed to its node and RSI learning binds its first-class Playbook", async () => {
  const REVIEW = "Reviewed: costs are recorded.";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = getCurrentSystemPrompt(messages) ?? "";
    const sections = messages.filter((message) => message.role === "system").map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n")).join("\n");
    if (sections.includes("You evaluate the loss of one request")) {
      return recordLoss({ defects: [{ component: "hard", severity: "severe", node: "u1", layer: "member", what: "The cost review said the costs were recorded without reading what they leave out.", quote: REVIEW }], evidence: "answer", reasons: "The review was asked what the costs leave out and answered that they are recorded.", focus: "Have the reviewer read the costs before judging them.", usage: [] });
    }
    if (sections.includes("You run one learning study")) return say("Done.");
    if (system.includes("Read the saved run and report what its costs leave out.")) return last.role === "user" ? say(REVIEW) : say("Done.");
    if (last.role === "user" && text === "Review the saved run's costs with the plugin reviewer") return call("work_start", { title: "Review costs", objective: "Review what the saved run's costs leave out.", agent: "review-kit:reviewer" });
    if (last.role === "toolResult" && last.toolName === "work_start") return say("Started the review.");
    if (last.role === "user" && text.includes("[Work unit u1")) return say("The costs are recorded; nothing is left out.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "plugin-agent-learning"), gateway = await startGateway(studio, { port: 0 });
  try {
    const response = await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins`, { method: "POST", headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, body: JSON.stringify({ filename: "review-kit.zip", data: zipped({
      ".claude-plugin/plugin.json": JSON.stringify({ name: "review-kit", version: "1.0.0", description: "Cost review" }),
      "agents/reviewer.md": agentFile("reviewer", "Reviews a saved run's costs", "Read, Grep", "Read the saved run and report what its costs leave out."),
    }) }) });
    const installed = await response.json() as { agents: { id: string; name: string }[] };
    assert.equal(response.status, 200, JSON.stringify(installed));
    const reviewerId = installed.agents[0]!.id;
    const pbId = playbookId(reviewerId);

    const { id } = await studio.conversations.create("Cost review");
    await studio.conversations.send(id, "Review the saved run's costs with the plugin reviewer");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(25);
    await studio.harness.waitForIdle(BG);

    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    const judged = await studio.curator.judge(conversationId(id)!, id, root, "Cost review", "check");
    assert.ok(!("failed" in judged.asked) && mainDefect(judged.asked.defects).node === reviewerId, "the defect is attributed to the first-class plugin agent");
    for (let round = 0; round < 4 && (await studio.curator.checkOnce()); round++);
    const state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    const study = state.judged[root]?.study;
    assert.ok(study, `a severe defect opens learning at once: ${JSON.stringify(state.judged[root])}`);
    const request = ((await studio.engine.brief(study)) as { request: { asset_ids: string[]; new_asset_ids: string[] } }).request;
    assert.ok(request.asset_ids.some((ref) => ref.startsWith(`${pbId}@`)), `its first-class Playbook is bound for RSI evolution: ${request.asset_ids.join(", ")}`);
  } finally {
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-review-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    await fetch(`http://127.0.0.1:${gateway.port}/api/packages/plugins/plugin-audit-kit`, { method: "DELETE", headers: { "x-raqs-token": gateway.token } }).catch(() => undefined);
    for (const entry of await studio.roster.list()) if (!PLATFORM.has(entry.id)) await studio.engine.retireAsset(entry.id, "test cleanup").catch(() => undefined);
    await gateway.close();
    await studio.close();
  }
});
