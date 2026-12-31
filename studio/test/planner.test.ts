// The Planner (platform design §49): an agent asks it for a plan with plan_make; it reads the caller's position, which
// the platform assembles, and hands in a plan that keeps to it; the plan is set as the caller's, records who made it,
// and stays the caller's to revise. It is no one's report, and it never runs the work.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { PLANNER, PLANNER_MAX_TOOL_CALLS, PlannerDoc, PlannerRunsDoc } from "../src/agent/planner.ts";
import { CuratorDoc, plannerCandidates, protectionSamples } from "../src/learning/curator.ts";
import { departures } from "../src/agent/steps.ts";
import { methodNote } from "../src/agent/memory.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { ROOT } from "../src/agents/organization.ts";
import { playbookId } from "../src/agents/roster.ts";
import type { JsonObject } from "../src/engine/client.ts";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";
import type { Planning } from "../src/learning/replay.ts";
import { recordLoss, call, type Fixture, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

const GOAL = "Momentum or reversal on the SSE 50";
const STEPS: JsonObject[] = [
  { id: "check", title: "Check the data coverage", assignee: { kind: "agent", agent: "agent-checker" }, deliverable: "Coverage and survivorship notes" },
  { id: "compare", title: "Compare the two signals three ways", depends_on: ["check"], assignee: { kind: "team", topology: "diverge" }, deliverable: "A ranked comparison with paired leads" },
  { id: "summary", title: "Write the summary to share", depends_on: ["compare"], assignee: { kind: "self" }, deliverable: "A summary the user can share", check: "Before saving a strategy, ask the user" },
];

test("the Planner reads the caller's position and sets a plan that names who does each step", async () => {
  const seen: { brief?: string; tools?: string[]; system?: string; refused?: string; loss?: string; placementProbe?: boolean; afterAcceptance?: boolean } = {};
  const results: string[] = [];
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const system = systemText(messages);
    if (system.includes("You evaluate the loss of one request")) {
      seen.loss = text;
      if (seen.placementProbe) return recordLoss({ defects: [{ component: "proc", severity: "minor", node: PLANNER, layer: "member", what: "Controlled attribution to the planning actor's own decision.", quote: "Check the data coverage" }], evidence: "model", reasons: "Controlled placement transport, not a professional verdict.", focus: "", usage: [] });
      return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "The plan fit the request.", focus: "", usage: [] });
    }
    // The Planner's run.
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        Object.assign(seen, { brief: text, tools, system });
        if (text.includes("one quick look")) return call("plan_propose", { none: "One read of the data answers it." });
        // Its first plan gives a step to an agent that does not report to the caller.
        return call("plan_propose", { goal: GOAL, steps: [{ id: "check", title: "Check the data", assignee: { kind: "agent", agent: "agent-ghost" } }] });
      }
      if (last.role === "toolResult" && last.isError) {
        seen.refused = text;
        return call("plan_propose", { goal: GOAL, steps: STEPS, rationale: "The checker owns data checks; a team gives independent approaches; the summary is the caller's." });
      }
      if (last.role === "toolResult" && last.toolName === "plan_propose" && !seen.afterAcceptance) {
        seen.afterAcceptance = true;
        return call("plan_propose", { none: "Overwrite the already accepted result." });
      }
      return say("Plan handed in.");
    }
    // The Research Assistant.
    if (last.role === "user" && text.includes("Plan the comparison")) {
      return call("plan_make", { goal: GOAL, request: "Compare 12-1 momentum and 20-day reversal on the SSE 50 after costs: check the data first, then a team, then a summary I can share." });
    }
    if (last.role === "user" && text.includes("one quick look")) return call("plan_make", { goal: "Coverage of the SSE 50 data", request: "Take one quick look at the data coverage." });
    if (last.role === "user" && text.includes("Shorter summary")) {
      return call("plan_set", { plan: "p1", why: "Use a one-page format for the summary.", goal: GOAL, steps: STEPS.map((step) => (step.id === "summary" ? { ...step, deliverable: "A one-page summary" } : step)) });
    }
    if (last.role === "toolResult") {
      results.push(text);
      return say("Done.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "planner");
  try {
    const asset = { kind: "agent", name: "Data Checker", scope: "Check market data", content: { role: { owns: ["Check data coverage and survivorship"], notOwns: ["Comparing signals"] }, instructions: "Check coverage and survivorship of the data a study will use, and say what is missing.", capabilities: ["research"], card: { summary: "Checks data coverage", tags: ["data"] }, samples: ["Check SSE 50 coverage", "Find survivorship gaps"] } };
    const proposed = await proposeBuild(studio.engine, { build_id: "build-checker", asset_id: "agent-checker", asset, record: { fixture: true }, rationale: "A report to plan with", parent_version: null });
    await studio.engine.decideProposal(proposed.proposal_id, await studio.engine.reviewProposal(proposed.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);

    // Installed with the platform, outside the structure: no one hands it work, and the user does not talk to it.
    assert.ok(!(await studio.engine.organizationNode(ROOT)).reports.some((report) => report.id === PLANNER), "the Planner is no one's report");
    const shown = (await studio.engine.organization()).nodes.find((node) => node.id === PLANNER) as { serves?: boolean; in_structure: boolean } | undefined;
    assert.ok(shown?.serves && !shown.in_structure, "the organization shows it serving every agent");
    assert.match((await studio.engine.organizationNode(PLANNER)).role?.owns[0] ?? "", /Splitting work into steps/, "with the role the platform ships");
    await assert.rejects(studio.conversations.create("Plan with me", { agent: PLANNER }), /makes plans for agents that ask it/);

    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the comparison of momentum and reversal");
    await studio.harness.waitForIdle(BG);

    // What the platform gave it, and what it may use.
    assert.deepEqual([...seen.tools!].sort(), ["memory_read", "output_find", "output_read", "plan_propose", "skill_read", "study_inspect"], "it reads and hands in a plan, nothing else");
    assert.match(seen.brief!, /The caller: Research Assistant \(research-assistant\)/);
    assert.match(seen.brief!, /- agent-checker \(Data Checker\): owns Check data coverage and survivorship; not Comparing signals; reads no skills of its own/, "the caller's reports with their roles and what they read");
    assert.match(seen.brief!, /Team topologies: .*diverge \(.*; work or research members\)/);
    assert.match(seen.brief!, /the team then tests its winner once on the holdout itself/, "so a plan adds no second final test after a research team");
    assert.ok(!seen.brief!.includes("Allowance left"), "the runaway guards are not a plan's budget while most of them is left");
    assert.ok(!seen.brief!.includes(PLANNER) && !seen.brief!.includes("agent-builder (Agent Builder)"), "neither the Planner nor Agent Builder takes a step");
    assert.match(seen.system!, /Record the plan with plan_propose/, "its Playbook and the platform's rules");
    assert.match(seen.system!, /in English, the product's language, whatever language the request or its sources are in/);
    assert.match(seen.system!, /a coordinator the user asks for \(one who splits a piece of work among readers or members and combines what comes back\) is one step, assigned to a general unit, whose own plan makes the split/, "the user's organization is kept (C1 on r60, finding 152)");
    assert.ok(!seen.system!.includes("Skills mounted on you") && !seen.system!.includes("Your reports:"), "no notes written for a doer; the brief says what the caller has");
    assert.match(seen.refused!, /agent-ghost is not one of the caller's reports \(.*agent-checker.*agent-strategy-researcher.*\)/, "a plan that leaves the caller's position is refused");
    assert.equal(seen.afterAcceptance, undefined, "a successful hand-in ends the Planner run before it can overwrite its result");

    // The plan is the caller's, with each step's decision, and says who made it with which Playbook.
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => [step.id, step.assignee]), [["check", { kind: "agent", agent: "agent-checker" }], ["compare", { kind: "team", topology: "diverge" }], ["summary", { kind: "self" }]]);
    assert.equal(plan.steps.find((step) => step.id === "summary")?.check, "Before saving a strategy, ask the user");
    const playbook = (await studio.engine.assetHistory(playbookId(PLANNER))).versions.find((version) => version.active)!.version;
    assert.equal(plan.made?.by, "planner");
    assert.equal(plan.made?.by === "planner" ? plan.made.playbook : undefined, playbook);
    assert.match(results[0] ?? "", /The Planner's reasons: The checker owns data checks/);
    assert.match(results[0] ?? "", /This plan is yours now/);
    await studio.extensions.facts.flush();
    const plannerFacts = await studio.engine.workFactsOf(playbookId(PLANNER), playbook);
    assert.equal(plannerFacts.roots.loaded, 1, "learning can tell which Playbook made the plan");
    assert.deepEqual(plannerFacts.nodes, [PLANNER], "playbook-agent-planner work_facts is attributed to agent-planner, not the caller");

    // What learning captures of the request (§49.14): its plan, each step's decision and who made it, and the Planner's
    // run with the brief it read and the assembly it ran with, its Playbook as its instructions.
    const root = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const { record } = await studio.curator.judge(conversationId(id)!, id, root, "Plan the comparison", "check");
    const captured = record as unknown as { plans: { id: string; made_by: string; steps: { id: string; doer?: string; hands_back?: string; check_back?: string; after?: string[] }[] }[]; planner: { plan: string; playbook: string; input: string; process: string; execution: { instructions: string; extensions: string[] } }[] };
    assert.deepEqual(captured.plans.map((item) => [item.id, item.made_by]), [["p1", "the Planner"]]);
    assert.deepEqual(captured.plans[0]!.steps.map((step) => [step.id, step.doer, step.after ?? []]), [["check", "agent-checker", []], ["compare", "a diverge team", ["check"]], ["summary", "the agent itself", ["compare"]]]);
    assert.equal(captured.plans[0]!.steps[2]!.check_back, "Before saving a strategy, ask the user");
    assert.deepEqual([captured.planner.length, captured.planner[0]!.plan, captured.planner[0]!.playbook], [1, "p1", playbook]);
    assert.match(captured.planner[0]!.input, /The caller: Research Assistant/, "the brief the Planner read");
    assert.match(captured.planner[0]!.process, /TOOL CALL plan_propose/, "and what it proposed, its refused first try included");
    const installed = (await studio.engine.assetHistory(playbookId(PLANNER))).versions.find((version) => version.active)!.asset.content as { instructions: string };
    assert.equal(captured.planner[0]!.execution.instructions, installed.instructions, "the run's instructions are the Planner's Playbook, not its caller's");
    assert.deepEqual(captured.planner[0]!.execution.extensions, ["model-budget-scope", "planner-run"]);
    assert.match(seen.loss!, /made_by.*the Planner/, "the loss evaluation reads who made the plan");
    // A replay plans again from that brief in the sandbox, checked against the caller's position as it stood (finding 76).
    const run = captured.planner[0] as unknown as { input: string; execution: never; position: JsonObject; kept: JsonObject[] };
    assert.ok(run.position, "the capture keeps the position the plan was checked against");
    assert.ok(plannerCandidates(record).reports.includes("agent-checker"), "actual captured Planner exposure is available to protection, independent of dispatch");
    assert.ok(!plannerCandidates(record).reports.includes("agent-ghost"), "a refused model suggestion is not a permitted candidate exposure");
    for (let pass = 0; pass < 5 && !(await studio.harness.snapshot(CuratorDoc, BG))?.samples?.[root]; pass++) await studio.curator.checkOnce();
    const sample = (await studio.harness.snapshot(CuratorDoc, BG))?.samples?.[root];
    assert.ok(sample, "the normal successful planning-request check persists its protection sample");
    assert.ok(sample!.planner_candidates?.reports.includes("agent-checker"));
    assert.ok(!sample!.nodes.includes("agent-checker"), "the exposed report was not executed for this planning-only request");
    assert.deepEqual(protectionSamples([sample!], new Set(), "agent-checker", "member", undefined, ["agent-checker"]).map(item => item.root), [root], "persisted exposure reaches the normal extra protection family");
    // The same title appears in a plan assigned to a report. That substring is not authority to overwrite
    // the diagnostic model's explicit causal placement at the Planner that authored this decision.
    seen.placementProbe = true;
    const placed = await studio.curator.judge(conversationId(id)!, id, root, GOAL, "check");
    assert.ok(!("failed" in placed.asked));
    assert.deepEqual(placed.asked.defects.map(defect => [defect.node, defect.layer]), [[PLANNER, "member"]]);
    seen.placementProbe = false;
    seen.refused = undefined;
    const again = await studio.replays(undefined, false).sandbox(run.execution, run.input, undefined, undefined, { position: run.position, kept: run.kept });
    assert.deepEqual(((again?.plan as { steps?: { id: string }[] } | undefined)?.steps ?? []).map((step) => step.id), ["check", "compare", "summary"], "the sandboxed run hands in its plan");
    assert.match(seen.refused ?? "", /agent-ghost is not one of the caller's reports/, "and its first try was checked against the caller's position");

    // Revised by its caller, it stays the Planner's plan, marked as changed since.
    await studio.conversations.send(id, "Shorter summary, please");
    await studio.harness.waitForIdle(BG);
    const revised = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual([revised.revision, revised.made?.by, revised.made?.revised], [2, "planner", true]);

    // A request that needs no plan gets none, yet its Planner run is still recorded in PlannerRunsDoc for learning.
    await studio.conversations.send(id, "Take one quick look at the coverage");
    await studio.harness.waitForIdle(BG);
    assert.match(results.at(-1) ?? "", /The Planner made no plan: One read of the data answers it\./);
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.order, ["p1"]);
    const plannerRuns = (await studio.harness.snapshot(PlannerRunsDoc, conversationId(id)!, BG))?.runs ?? [];
    assert.equal(plannerRuns.length, 2, "both the p1 run and the proposal.none run are recorded");
    assert.equal(plannerRuns[0]!.plan, "p1");
    assert.equal(plannerRuns[1]!.plan, undefined);
    const noneRoot = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root;
    const { record: noneCapture } = await studio.curator.judge(conversationId(id)!, id, noneRoot, "Quick look", "check");
    const noneRuns = (noneCapture as unknown as { planner?: { plan: string | null; outcome?: string; _original?: { conversation?: string } }[] }).planner ?? [];
    assert.ok(noneRuns.some((item) => item.plan === null && item.outcome === "none" && item._original?.conversation === plannerRuns[1]!.conversation), "proposal.none Planner run is captured with plan: null");
  } finally {
    await studio.close();
  }
});

test("planning again keeps the delivered steps as they are, and what remains depends on them", async () => {
  const seen: { second?: string; refused?: string } = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role !== "user") return say("Plan handed in.");
      if (!text.includes("The plan as it stands")) return call("plan_propose", { goal: GOAL, steps: STEPS });
      seen.second = text;
      // The Planner proposes only what remains, building on the delivered check.
      return call("plan_propose", { goal: GOAL, steps: [{ id: "compare-history", title: "Compare the signals on history only", depends_on: ["check"], assignee: { kind: "team", topology: "diverge" }, deliverable: "A ranked comparison on history" }] });
    }
    if (last.role === "user" && text.includes("Plan the comparison")) return call("plan_make", { goal: GOAL, request: "Compare the two signals after costs." });
    // A handle nothing in the work gave is refused (gap scan #4); one the work was given is taken.
    if (last.role === "user" && text.includes("Deliver the check")) return call("plan_deliver", { plan: "p1", step: "check", status: "delivered", summary: "Coverage is complete", evidence: ["art-00000000000000000000fake"] });
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && last.isError) {
      // Cited again, a refused handle is still refused: a delivery's own citing is not what the work found.
      if (seen.refused) return say("I will cite what the work gave.");
      seen.refused = text;
      return call("plan_deliver", { plan: "p1", step: "check", status: "delivered", summary: "Coverage is complete", evidence: ["art-00000000000000000000fake"] });
    }
    if (last.role === "user" && text.includes("The data check is done")) return call("plan_deliver", { plan: "p1", step: "check", status: "delivered", summary: "Coverage is complete from 2023", evidence: ["data-1", "dataset:data-1"] });
    if (last.role === "user" && text.includes("Plan again")) return call("plan_make", { goal: GOAL, request: "Compare on history only.", plan: "p1", happened: "2026 was already examined." });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-again");
  try {
    const { id } = await studio.conversations.create();
    for (const message of ["Plan the comparison", "Deliver the check", "The data check is done: data-1 covers it", "Plan again on history only"]) {
      await studio.conversations.send(id, message);
      await studio.harness.waitForIdle(BG);
    }
    assert.match(seen.refused ?? "", /Nothing in this work gave art-00000000000000000000fake\. Cite the handles its tool results, reports and inputs gave/);
    assert.match(seen.second!, /\[delivered\] check: Check the data coverage/, "the Planner reads the plan as it stands");
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.filter((step) => step.status !== "dropped").map((step) => [step.id, step.status]), [["check", "delivered"], ["compare-history", "pending"]], "the delivered check stands; the remaining steps are the new ones");
    assert.deepEqual(plan.steps.find((step) => step.id === "check")!.assignee, { kind: "agent", agent: "agent-checker" });
  } finally {
    await studio.close();
  }
});

test("a general unit that asks for a plan gets one for its own position: no teams, and what it owes its starter", async () => {
  const seen: { brief?: string; refused?: string; planned?: string } = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        seen.brief = text;
        return call("plan_propose", { goal: "What the notes say about momentum", steps: [{ id: "both", title: "Read both notes three ways", assignee: { kind: "team", topology: "diverge" } }] });
      }
      if (last.role === "toolResult" && last.isError) {
        seen.refused = text;
        return call("plan_propose", {
          goal: "What the notes say about momentum",
          steps: [
            { id: "first", title: "Read the first note", assignee: { kind: "general" }, deliverable: "Its claims with pages" },
            { id: "second", title: "Read the second note", assignee: { kind: "general" }, deliverable: "Its claims with pages" },
            { id: "join", title: "Put the claims side by side", depends_on: ["first", "second"], assignee: { kind: "self" }, deliverable: "Where the notes agree and differ" },
          ],
        });
      }
      return say("Plan handed in.");
    }
    // The general unit.
    if (system.includes("You complete one piece of work handed to you by another agent")) {
      if (last.role === "user" && text.includes("Work: Read the momentum notes")) return call("plan_make", { goal: "What the notes say about momentum", request: "Read the two momentum notes and put their claims side by side." });
      if (last.role === "toolResult" && last.toolName === "plan_make") {
        seen.planned = text;
        return say("Planned; nothing read yet.");
      }
      return say("Done.");
    }
    // The Research Assistant.
    if (last.role === "user" && text.includes("Hand the reading")) return call("work_start", { title: "Read the momentum notes", objective: "Read the two momentum notes and put their claims side by side.", deliverable: "A table of claims with pages" });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-unit");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Hand the reading of the momentum notes to a unit");
    // The unit works after the assistant's turn ends. It plans and does nothing more, so it settles as blocked.
    for (const deadline = Date.now() + 60_000; (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "blocked"; await delay(100)) {
      assert.ok(Date.now() < deadline, "the unit should settle");
    }
    assert.match(seen.brief!, /The caller: a general work unit working for Research Assistant \(research-assistant\) on "Read the momentum notes"\./);
    assert.match(seen.brief!, /What the caller must hand back to whoever started it: A table of claims with pages/);
    assert.match(seen.brief!, /It starts no teams\./);
    assert.match(seen.refused!, /step both: the caller does not start teams/);
    assert.match(seen.planned!, /\[Plan p1, revision 1\] Goal: What the notes say about momentum/, "the plan is the unit's own");
  } finally {
    await studio.close();
  }
});

test("a proposal is checked as the caller's plan_set checks it, and a run that hands in nothing after a refusal is told once (findings 125, 126)", async () => {
  let skill = "";
  const briefs: string[] = [];
  const told: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You evaluate the loss of one request")) return recordLoss({ defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user" && text.includes("this planning run ended without a plan handed in")) {
        told.push(text);
        return call("plan_propose", { goal: GOAL, steps: [{ id: "check", title: "Check the data coverage", assignee: { kind: "self" }, inputs: { skills: [skill] } }] });
      }
      if (last.role === "user") {
        briefs.push(text);
        // A user preference handed along as memories, and a skill named as a method entry (C1 r52).
        return call("plan_propose", { goal: GOAL, steps: [{ id: "check", title: "Check the data coverage", assignee: { kind: "self" }, inputs: { memories: ["u-2b50f4e7"] } }], methods: [skill] });
      }
      // It ends with nothing, as the Planner did on C1 r52 after the refusal.
      if (last.role === "toolResult" && last.isError) return say("");
      return say("Plan handed in.");
    }
    if (last.role === "user" && text.includes("Plan the check")) return call("plan_make", { goal: GOAL, request: "Check the SSE 50 data coverage before anything else." });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-checked");
  try {
    // A skill the Research Assistant reads, as quant-rule-comparison-protocol was on C1 r52.
    skill = "method-rule-comparison";
    const proposal = await proposeBuild(studio.engine, { build_id: `build-${skill}`, asset_id: skill, asset: { kind: "skill", name: "Rule Comparison Protocol", scope: "comparing fixed rules", content: { instructions: "Compare fixed rules under one measurement." } }, record: { fixture: true }, rationale: "A skill to plan with", parent_version: null });
    await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] }), true);
    const organization = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [ROOT]: { ...organization.tree.nodes[ROOT]!, mounts: [skill] } } }, organization.version, "The assistant reads the protocol");
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the check");
    await studio.harness.waitForIdle(BG);
    assert.equal(told.length, 1, "told once");
    assert.match(told[0]!, /plan_propose refused it: The plan cannot be set for the caller: step check: u-2b50f4e7 is one of the user's preferences, which every agent reads already: leave it out of memories/);
    assert.match(told[0]!, new RegExp(`${skill} is a skill, not a method entry: a skill goes along with a step in its inputs.skills`));
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => [step.id, step.inputs]), [["check", { skills: [skill] }]], "the corrected plan is set for the caller");
  } finally {
    await studio.close();
  }
});

test("a plan keeps to what its caller may start", () => {
  const position = { caller: "agent-lead", reports: ["agent-reader"], skills: ["skill-ic"], topologies: [], studies: false };
  const problems = departures(
    [
      { id: "a", title: "Read", assignee: { kind: "agent", agent: "agent-reader" }, inputs: { skills: ["skill-ic"] } },
      { id: "b", title: "Compare", assignee: { kind: "team", topology: "diverge" } },
      { id: "c", title: "Backtest", assignee: { kind: "study" } },
      { id: "d", title: "Note", assignee: { kind: "agent", agent: "agent-other" } },
    ],
    position,
  );
  assert.deepEqual(problems, ["step b: the caller does not start teams", "step c: the caller does not run studies", "step d: agent-other is not one of the caller's reports (agent-reader)"]);
  // A topology written as a description is no topology (C1 r52, finding 127), said to the plan's owner as plan_set's reader.
  assert.deepEqual(departures([{ id: "e", title: "Compare", assignee: { kind: "team", topology: "Independent attempts with cross-review" } }], { ...position, topologies: ["diverge", "debate"] }, "you"), ["step e: Independent attempts with cross-review is no team topology; the topologies are diverge, debate"]);
});

test("with the Planner off, coordinators are not offered plan_make and plan by themselves", async () => {
  let offered: string[] = [];
  const models = scriptedModels(({ tools }) => {
    offered = tools;
    return say("Planned it myself.");
  });
  const studio = await openStudio(fixture, models, "planner-off", { switches: { planner: "off" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the comparison");
    await studio.harness.waitForIdle(BG);
    assert.ok(offered.includes("plan_set") && !offered.includes("plan_make"), `the baseline arm plans with plan_set only: ${offered.join(", ")}`);
  } finally {
    await studio.close();
  }
});

test("method entries reach the Planner and every turn that hands work on, and a plan records the ones it applied (§55)", async () => {
  const METHOD = "When a comparison uses index members: check point-in-time membership with the member that owns data checks before any study, and hand the coverage note along with the study.";
  const seen: { brief?: string; caller?: string } = {};
  let method = "";
  const steps: JsonObject[] = [{ id: "check", title: "Check membership coverage", assignee: { kind: "general" }, deliverable: "A coverage note" }, { id: "compare", title: "Compare the two signals", depends_on: ["check"], assignee: { kind: "self" } }];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        seen.brief = text;
        return call("plan_propose", { goal: GOAL, steps, methods: ["memory-nowhere"] });
      }
      if (last.role === "toolResult" && last.isError) return call("plan_propose", { goal: GOAL, steps, methods: [method] });
      return say("Plan handed in.");
    }
    if (last.role === "user" && text.includes("index members")) {
      seen.caller = system;
      return call("plan_make", { goal: GOAL, request: "Compare momentum and reversal on index members after costs." });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-methods");
  try {
    const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "test" } });
    method = String(saved.id);
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare momentum and reversal on index members");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.caller!, new RegExp(`\\[Methods for handing work on[^\\]]*\\]\\n- \\(${method}\\) When a comparison uses index members`), "the turn that hands work on reads it");
    assert.match(seen.brief!, new RegExp(`Methods for this kind of work \\(apply those that fit; name the ones you apply in methods\\):\\n- \\(${method}\\) When a comparison`), "and so does the Planner");
    const results = (await (await studio.conversations.conversation(id)).context(BG)).messages.filter((message) => message.role === "toolResult").map((message) => JSON.stringify(message.content).slice(0, 400));
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans.p1;
    assert.ok(plan, results.join("\n"));
    assert.deepEqual(plan.made?.by === "planner" ? plan.made.methods : undefined, [`${method}@${saved.version}`], "the plan records what it applied, at the version it read; a method it was not shown was refused");
  } finally {
    await studio.close();
  }
});

test("only a turn that can hand work on, and is no study, reads method entries", async () => {
  const { handsWorkOn } = await import("../src/agent/memory.ts");
  const offered = (...names: string[]): Message[] => [{ role: "system", content: "", toolsAdded: names.map((name) => ({ name, description: "", parameters: {} })), timestamp: 1 } as unknown as Message];
  assert.equal(handsWorkOn(offered("work_start", "memory_read")), true);
  assert.equal(handsWorkOn(offered("plan_make")), true);
  assert.equal(handsWorkOn(offered("backtest_run", "memory_read")), false);
  // A study unit may hand reading on, but it measures: how work is split is its starter's.
  assert.equal(handsWorkOn(offered("work_start", "backtest_run"), { kind: "study" }), false);
  assert.equal(handsWorkOn(offered("work_start"), { kind: "workspace" }), true);
});

test("a coordinator's turn reads the method entries for its work, a study unit's never does", async () => {
  const METHOD = "When a comparison uses index members: check point-in-time membership with the member that owns data checks before any study, and hand the coverage note along.";
  const seen: { study?: string; coordinator?: string } = {};
  const opening = (messages: readonly Message[]) => {
    const first = messages.find((message) => message.role === "user");
    return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
  };
  const everything = (messages: readonly Message[]) => JSON.stringify(messages);
  const models = scriptedModels(({ messages, last }) => {
    const first = opening(messages);
    if (first.includes("Measure momentum on index members") && last.role === "user") seen.study ??= everything(messages);
    if (first.includes("Coordinate a comparison on index members") && last.role === "user") seen.coordinator ??= everything(messages);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "methods-study");
  try {
    await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "test" } });
    const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "methods-data", {}) as JsonObject;
    const draft = await fixture.engine.client.call("study.draft", { objective: "Measure momentum on index members after costs.", dataset: data.id!, auto_fields: [], budget: { experiments: 1 } }, { kind: "workspace" }, "methods-draft", {}) as JsonObject;
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    await studio.extensions.work.start(studio.harness, parent, "study", { title: "Momentum", mode: "research", objective: "Measure momentum on index members after costs.", study_request: draft.request as JsonObject }, BG);
    await studio.extensions.work.start(studio.harness, parent, "coordinator", { title: "Comparison", objective: "Coordinate a comparison on index members of momentum and reversal." }, BG);
    for (let tries = 0; tries < 400 && !(seen.study && seen.coordinator); tries++) await delay(25);
    assert.ok(seen.study && seen.coordinator, "both units took their first turn");
    assert.match(seen.coordinator!, /Methods for handing work on/, "a unit that may hand work on reads the method for its kind of work");
    assert.match(seen.coordinator!, /\[Your reports(?::| \([^)]+;) hand one work it owns with work_start/, "a unit that hands work on is told whom to");
    assert.doesNotMatch(seen.study!, /\[Your reports/, "a study cannot hand work on, so it is not told whom to hand it to");
    assert.doesNotMatch(seen.study!, /Methods for handing work on/, "but it measures: the method is its starter's to apply");
  } finally {
    await studio.close();
  }
});

test("a method entry whose roles none of the caller's members has is listed with what it lacks, never shown whole (§304)", () => {
  const note = methodNote({ memories: [], index: [], methods: [{ id: "memory-plain", scope: "organization", text: "Before a comparison: state the period.", version: "v1" }], method_index: [{ id: "memory-checks", scope: "organization", headline: "Data checked before a comparison", version: "v1", lacks: ["a member that owns data checks"] }] });
  assert.match(note, /- \(memory-plain\) Before a comparison: state the period\./);
  assert.match(note, /- \(memory-checks\) Data checked before a comparison \(not compatible here: it needs a member that owns data checks, and none of those you hand work to has that role\)/);
});

test("a sandboxed planning run that hands in its plan and stops without a last word has completed (found in §304's L2)", async () => {
  const models = scriptedModels(({ messages, last }) => {
    if (systemText(messages).includes("You plan work for the agent that called you")) {
      if (last.role === "user") return call("plan_propose", { goal: GOAL, steps: [{ id: "check", title: "Check the data coverage", assignee: { kind: "self" } }] });
      // As the Planner did on synth304 in both arms: the plan recorded, nothing more said.
      return say("");
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-sandbox-silent");
  try {
    studio.runtime.set({ turn_end_reading: "off" }, { actor: "test", reason: "The planning run is read for its plan only", expected: studio.runtime.state().revision });
    const execution = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "You plan work for the agent that called you. You never do the work.", extensions: ["planner-run"], binding: { kind: "workspace", node: ROOT, toolsOff: [] } } as unknown as ExecutionSnapshot;
    // The caller's position, as a captured planning run keeps it: its conversation included.
    const caller = await studio.conversations.create("Caller", { autoTitle: false });
    const planning = { position: { caller: ROOT, conversation: String(caller.id), reports: [], helpers: [], skills: [], topologies: [], studies: true } } as unknown as Planning;
    const result = await studio.replays(undefined, false).sandbox(execution, "The request: check the SSE 50 data coverage before anything else.", undefined, undefined, planning);
    assert.ok(result, "the run completed");
    assert.equal((result!.plan as { goal?: string } | undefined)?.goal, GOAL, "with the plan it handed in");
  } finally { await studio.close(); }
});

test("a coordinator's planning turn run alone ends at its first hand-on with the plan it had set (§305)", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.startsWith("Compare the two setups")) return call("plan_set", { goal: GOAL, steps: [{ id: "review", title: "Review the costs", assignee: { kind: "general" } }, { id: "answer", title: "Answer", depends_on: ["review"], assignee: { kind: "self" } }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { title: "Review the costs", objective: "Review them.", plan: "p1", step: "review" });
    // Told it was stopped there, it says nothing more.
    return say("");
  });
  const studio = await openStudio(fixture, models, "planner-plan-only");
  try {
    studio.runtime.set({ turn_end_reading: "off" }, { actor: "test", reason: "The planning turn is read for its plan only", expected: studio.runtime.state().revision });
    const execution = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "You coordinate research work.", extensions: ["plan", "work"], binding: { kind: "workspace", node: ROOT, toolsOff: [] } } as unknown as ExecutionSnapshot;
    const sandboxRun = (studio as unknown as { sandboxRun(...args: unknown[]): Promise<{ plan?: { goal?: string; steps?: { id: string }[] }; limited: boolean } | undefined> }).sandboxRun.bind(studio);
    const result = await sandboxRun(execution, "Compare the two setups and tell me which is cheaper.", undefined, undefined, undefined, undefined, undefined, undefined, true);
    assert.ok(result && !result.limited, "it completed where it was meant to stop");
    assert.deepEqual([result!.plan?.goal, result!.plan?.steps?.map((step) => step.id)], [GOAL, ["review", "answer"]], "with the plan it had set");
  } finally { await studio.close(); }
});

test("Planner brief uses tiered report summaries when caller has > 3 direct reports, keeping all reports in the index and expanding Top-3 BM25 matches", async () => {
  let brief = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        brief = text;
        return call("plan_propose", { none: "Single cost check suffices." });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.includes("Plan cost check")) {
      return call("plan_make", { goal: "Audit A-share stamp duty", request: "Audit A-share stamp duty and slippage assumptions across studies." });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-tiered-reports");
  try {
    for (const [id, name, owns] of [
      ["agent-r1", "Filing Reader", "Reading annual filings and footnotes"],
      ["agent-r2", "Cost Specialist", "Auditing A-share stamp duty and slippage assumptions"],
      ["agent-r3", "Macro Calendar", "Tracking central bank liquidity releases"],
      ["agent-r4", "Universe Auditor", "Verifying point-in-time index constituents"],
    ] as const) {
      const p = await proposeBuild(studio.engine, {
        build_id: `build-${id}`,
        asset_id: id,
        asset: { kind: "agent", name, scope: owns, content: { role: { owns: [owns], notOwns: ["Trading"] }, instructions: `You own ${owns}. Follow platform rules.`, capabilities: ["read_research"], card: { summary: owns, tags: [] }, samples: ["a", "b"] } },
        record: { fixture: true },
        rationale: "Tiered planner test",
        parent_version: null,
      });
      await studio.engine.decideProposal(p.proposal_id, await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test", findings: [{ ok: true }], passed: true }), true);
    }
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan cost check");
    await studio.harness.waitForIdle(BG);

    for (const expected of ["agent-r1", "agent-r2", "agent-r3", "agent-r4", "agent-strategy-researcher"]) {
      assert.match(brief, new RegExp(expected), `Planner compact index retains ${expected}`);
    }
    assert.match(brief, /- agent-r2 \(Cost Specialist\): owns Auditing A-share stamp duty and slippage assumptions; not Trading/, "BM25 match gets full owns/not details");
    assert.match(brief, /- agent-r1 \(Filing Reader\): Reading annual filings and footnotes; reads no skills/, "non-matching report stays compact 1-line");
  } finally {
    for (const entry of await studio.roster.list()) if (!["agent-strategy-researcher", "agent-planner"].includes(entry.id)) await studio.engine.retireAsset(entry.id, "cleanup");
    await studio.close();
  }
});

test("Planner enforces durable read-tool budget + TurnGuard while keeping plan_propose available to converge", async () => {
  let plannerReads = 0;
  let sawRepeatNote = false;
  let toolsAfterCap: string[] | undefined;
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const system = systemText(messages);
    if (system.includes("You plan work for the agent that called you")) {
      if (system.includes("identical arguments")) sawRepeatNote = true;
      if (system.includes(`used its ${PLANNER_MAX_TOOL_CALLS} read tool calls`)) {
        toolsAfterCap = [...tools].sort();
        return call("plan_propose", {
          goal: GOAL,
          steps: [{ id: "check", title: "Check coverage", assignee: { kind: "self" }, deliverable: "Coverage report" }],
          rationale: "Converged cleanly after hitting read budget.",
        });
      }
      if (plannerReads < PLANNER_MAX_TOOL_CALLS + 2) {
        plannerReads += 1;
        // First 3 calls identical to trigger TurnGuard repeat detection, then distinct queries until cap.
        const query = plannerReads <= 3 ? "same-query" : `query-${plannerReads}`;
        return call("output_find", { query });
      }
      return call("plan_propose", { none: "Fallback" });
    }
    if (last.role === "user" && text.includes("Plan bounded search")) {
      return call("plan_make", { goal: GOAL, request: "Inspect existing outputs then make a concise plan." });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-tool-cap");
  try {
    studio.settings.setModelLimits({});
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    await studio.conversations.send(id, "Plan bounded search");
    await studio.harness.waitForIdle(BG);

    assert.equal(plannerReads, PLANNER_MAX_TOOL_CALLS, "Planner stops issuing reads right at PLANNER_MAX_TOOL_CALLS");
    assert.ok(sawRepeatNote, "TurnGuard repeat-call warning fired inside Planner run");
    assert.deepEqual(toolsAfterCap, ["plan_propose"], "READS are stripped once budget is exhausted while plan_propose remains available");
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((s) => s.id), ["check"]);
    const run = await studio.harness.snapshot(PlannerDoc, conversationId(plan.made?.by === "planner" ? plan.made.run : "")!, BG);
    assert.equal(run?.toolCalls, PLANNER_MAX_TOOL_CALLS);
    assert.equal(run?.maxToolCalls, PLANNER_MAX_TOOL_CALLS);
  } finally {
    await studio.close();
  }
});

test("RA-V2-07(a): replanning with plan_review='off' clears stale reviewStatus from earlier unavailable review", async () => {
  let stepId = "check_v1";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You plan work for the agent that called you")) {
      return call("plan_propose", {
        goal: GOAL,
        steps: [{ id: stepId, title: `Step ${stepId}`, assignee: { kind: "self" }, deliverable: "Summary" }],
        rationale: "Updated plan",
      });
    }
    if (last.role === "user" && text === "Make initial plan") {
      return call("plan_make", { goal: GOAL, request: "Initial plan" });
    }
    if (last.role === "user" && text === "Replan with review off") {
      return call("plan_make", { plan: "p1", goal: GOAL, request: "Replan now", happened: "Switched review off" });
    }
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "planner-review-off-clears");
  try {
    studio.settings.setModelLimits({});
    studio.runtime.set({ plan_review: "on" }, { actor: "test", reason: "enable review", expected: studio.runtime.store.read().revision });
    const { id } = await studio.conversations.create(undefined, { autoTitle: false });
    const cid = conversationId(id)!;
    // Turn 1: plan_review=on, review model fails -> reviewStatus === "unavailable"
    const origComplete = studio.models.completeSimple.bind(studio.models);
    studio.models.completeSimple = async (model, ctx, opts) => {
      if (ctx.systemPrompt?.includes("You review a plan before it is set")) throw new Error("timeout waiting for reviewer");
      return await origComplete(model, ctx, opts);
    };
    await studio.conversations.send(id, "Make initial plan");
    await studio.harness.waitForIdle(BG);
    studio.models.completeSimple = origComplete;

    const first = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(first.reviewStatus?.state, "unavailable");
    assert.equal(first.reviewConcerns, undefined, "unavailable review must never fabricate reviewConcerns");

    // Turn 2: switch plan_review to "off" and replan -> stale reviewStatus MUST be cleared!
    studio.runtime.set({ plan_review: "off" }, { actor: "test", reason: "turn off review", expected: studio.runtime.store.read().revision });
    stepId = "check_v2";
    await studio.conversations.send(id, "Replan with review off");
    await studio.harness.waitForIdle(BG);

    const second = (await studio.harness.snapshot(PlanDoc, cid, BG))!.plans.p1!;
    assert.equal(second.revision, 2);
    assert.equal(second.reviewStatus, undefined, "replanning with plan_review='off' must clear stale reviewStatus");
  } finally {
    await studio.close();
  }
});
