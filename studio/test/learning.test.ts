// Learning end to end: finished work is captured as experience, a learning study reads it, diagnoses and proposes a
// scoped candidate, an independent review passes it, the user adopts it, and a later related question recalls it.

import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { factSite, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { ROOT } from "../src/agents/organization.ts";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { reviewProposal } from "../src/learning/learning.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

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
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})].join("\n"))
    .join("\n");
const json = (message: Message): Record<string, any> => (message.role === "toolResult" ? JSON.parse((message.content[0] as { text: string }).text) : {});

test("finished work becomes a reviewed, adopted lesson that a later question recalls", async () => {
  const notes: string[] = [];
  let captured = "";
  let transcript = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You check the quality of a learned candidate")) {
      assert.match(text, /Actual package paths from the runtime reader: \["SKILL.md"\]/);
      return call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "supported", reasons: "The transcript shows the corrections." }, { aspect: "scope", verdict: "fits", reasons: "Custom-factor drafts only." }] });
    }
    if (system.includes("You run one learning study")) {
      const feedback = /art-[0-9a-f]{24}/.exec(system)?.[0];
      if (last.role === "user") return call("artifact_read", { artifact_id: feedback! });
      // The overview first, then the unit's transcript on its own, as a long capture is read.
      if (last.role === "toolResult" && last.toolName === "artifact_read" && !captured) {
        captured = text;
        return call("artifact_read", { artifact_id: feedback!, section: "transcript" });
      }
      if (last.role === "toolResult" && last.toolName === "artifact_read") {
        transcript = text;
        return call("learning_diagnose", {
          findings: [{ hypothesis: "Custom-factor study drafts need their budget and costs confirmed before starting.", owner: "asset", asset_ids: ["custom-factor-draft-checks"], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "method", support_refs: [feedback!], quotes: [{ ref: feedback!, text: "the draft defaulted to 12 experiments and default costs" }], next_check: "The next custom-factor draft states budget and costs." }],
          walked: [{ stage: "member_execution", given: "right", made: "wrong", ref: feedback!, note: "Asked for a custom-factor draft, it kept the default budget and costs." }],
        });
      }
      if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
        return call("assets_propose", {
          asset_id: "custom-factor-draft-checks",
          asset: { kind: "skill", name: "Custom factor study draft checks", scope: "drafting a study on a custom factor dataset", content: { instructions: "Before starting a study on a custom factor dataset, confirm the experiment budget and the cost model in the draft." } },
          evidence_refs: [feedback!],
          rationale: "The captured work had to correct a default budget and default costs.",
          diagnosis_ref: json(last).artifact_id,
          placement: { nodes: ["research-assistant"], reason: "The Research Assistant drafts every study, where the defaults went uncorrected." },
        });
      }
      if (last.role === "toolResult" && last.toolName === "assets_propose") {
        const diagnosis = messages.map((message) => (message.role === "toolResult" && message.toolName === "learning_diagnose" ? json(message).artifact_id : undefined)).find(Boolean);
        return call("study_finish", { summary: "Proposed one scoped skill candidate; no platform defect found.", evidence: [diagnosis], report: { verdict: "One lesson proposed for review.", findings: ["Drafts needed budget and cost corrections."], limitations: [], next_steps: [] } });
      }
      if (last.role === "toolResult" && last.toolName === "study_finish") return say("Proposed one candidate for review.");
      return say("learning: unexpected");
    }
    if (system.includes("You complete one piece of work handed to you")) return say("Done. Lesson: the draft defaulted to 12 experiments and default costs; both had to be corrected.");
    // The copilot.
    if (last.role === "user") {
      notes.push(...messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.includes("[Skills mounted")).map((message) => (message.content as string).slice((message.content as string).indexOf("[Skills mounted"))));
      if (text.startsWith("Prepare a custom factor study")) return call("work_start", { title: "Custom factor prep", objective: "Prepare a custom factor study draft." });
      if (text.startsWith("Learn from u1")) return call("experience_capture", { unit: "u1" });
      if (text.startsWith("How should I draft")) return say("Following the adopted checks.");
    }
    if (last.role === "toolResult" && last.toolName === "experience_capture") {
      const captured = json(last);
      return call("learning_draft", { objective: "Learn what to confirm before custom-factor studies.", feedback_refs: [captured.artifact_id], source_tasks: captured.source_tasks, new_asset_ids: ["custom-factor-draft-checks"] });
    }
    if (last.role === "toolResult" && last.toolName === "learning_draft") return call("work_start", { title: "Learn from prep", research: true, objective: "Learn from the captured work.", study_draft: json(last).draft_id });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "learning");
  try {
    const { id } = await studio.conversations.create();
    const copilot = await studio.conversations.conversation(id);
    const done = async (name: string) => {
      for (let tries = 0; tries < 2400 && (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units[name]?.status !== "done"; tries++) await delay(50);
      assert.equal((await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units[name]?.status, "done", `${name} finished`);
    };
    await studio.conversations.send(id, "Prepare a custom factor study draft");
    await done("u1");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Learn from u1 and keep the lesson");
    await done("u2");
    await studio.harness.waitForIdle(BG);

    // The learner reads the captured unit with the host's facts about it: it was handed over under the organization
    // version in use and came back done, both under the user's first turn.
    const read = JSON.parse(captured) as { available_sections: string[]; content: { transcript?: Record<string, unknown>; work_facts?: { handoffs: { kind: string; root: string; detail: Record<string, string> }[] } } };
    assert.ok(read.available_sections.includes("work_facts"));
    const section = JSON.parse(transcript) as { content?: Record<string, unknown> } & Record<string, unknown>;
    const unit = (read.content.transcript ?? section.content ?? section) as Record<string, unknown>;
    assert.deepEqual([unit.node, unit.brief], [ROOT, { objective: "Prepare a custom factor study draft." }], "the Research Assistant did it, handed this as written");
    assert.match(String(unit.answer), /Lesson: the draft defaulted to 12 experiments/);
    assert.equal(unit.returned, undefined, "the agent above received the answer whole, so no shortened copy of it stands beside it");
    const facts = read.content.work_facts!;
    assert.equal((facts.handoffs[0] as { version?: string | null }).version, (await studio.engine.organization()).version);
    assert.deepEqual(facts.handoffs.map((item) => [item.kind, item.detail.unit, item.detail.status ?? item.detail.mode]), [["dispatched", "u1", "general"], ["returned", "u1", "done"]]);
    assert.equal(new Set(facts.handoffs.map((item) => item.root)).size, 1);
    assert.ok(facts.handoffs[0]!.root.startsWith(`${id}/`), facts.handoffs[0]!.root);

    const [proposal] = await studio.engine.proposals("draft");
    assert.equal(proposal?.asset_id, "custom-factor-draft-checks");
    assert.equal(proposal?.parent, null);
    const adopted = async () => (await studio.engine.assets("skill")).map((item) => item.id);
    assert.ok(!(await adopted()).includes("custom-factor-draft-checks"), "nothing is used before adoption");
    const learning = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u2!;
    const brief = (await studio.engine.brief(learning.studyId!)) as Record<string, any>;
    assert.equal(brief.request.kind, "learning");
    // Learning reads the experience it is bound to; the user's memory is not an input to it (platform design §38).
    const learned = (await studio.harness.snapshot(UnitInfoDoc, conversationId(learning.conversation)!, BG))!.execution!.extensions;
    assert.ok(!learned.includes("memory-recall") && !learned.includes("memory"), learned.join(", "));
    const evidence = await studio.engine.proposalEvidence(proposal!.id);
    assert.equal(evidence[0]?.source_kind, "diagnosis", "the diagnosis comes first, saying what it is, for the review and the replay");

    const gateway = await startGateway(studio, { port: 0 });
    const budgetLedger = new DatabaseSync(join(fixture.root, "research.sqlite"), { readOnly: true });
    try {
      // The actual manual route must consume the initiating study's existing request, not a fresh host allowance.
      const site = await factSite(studio.harness, conversationId(learning.conversation)!, BG);
      const budgetRoot = site.budgetRoot ?? site.root;
      // The coordinating turn can still settle its own model calls while this review is read.
      const reviews = budgetLedger.prepare(`SELECT COUNT(*) AS calls FROM model_call_budget
        WHERE json_extract(body, '$.admission.request_root') = ? AND json_extract(body, '$.admission.purpose') = 'proposal_review'`);
      const reviewCalls = () => Number(reviews.get(budgetRoot)!.calls);
      const before = reviewCalls();
      const manual = () => fetch(`http://127.0.0.1:${gateway.port}/api/proposals/${proposal!.id}/review`, { method: "POST", headers: { "x-raqs-token": gateway.token } });
      const response = await manual(); assert.equal(response.status, 200, JSON.stringify(await response.json()));
      assert.equal(reviewCalls(), before + 1);
      studio.settings.setModelLimits({ request: { tokens: 1 } });
      const refused = await manual(); assert.equal(refused.status, 409);
      assert.match((await refused.json()).code, /budget_exhausted/);
      assert.equal(reviewCalls(), before + 1);
      studio.settings.setModelLimits({});
      // Fault injection removes/duplicates an actual public Work relationship; it never invents a positive one.
      const originalUnit = structuredClone((await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u2!);
      try {
        await studio.harness.commit(async tx => { delete (await tx.doc(WorkDoc, copilot.id)).units.u2; }, BG);
        const missing = await manual(); assert.equal(missing.status, 409);
        assert.match((await missing.json()).code, /budget_scope_missing/);
        await studio.harness.commit(async tx => { const doc = await tx.doc(WorkDoc, copilot.id); doc.units.u2 = originalUnit; doc.units["controlled-duplicate"] = structuredClone(originalUnit); }, BG);
        const ambiguous = await manual(); assert.equal(ambiguous.status, 409);
        assert.match((await ambiguous.json()).code, /budget_scope_missing/);
        assert.equal(reviewCalls(), before + 1);
      } finally {
        await studio.harness.commit(async tx => { const doc = await tx.doc(WorkDoc, copilot.id); doc.units.u2 = originalUnit; delete doc.units["controlled-duplicate"]; }, BG);
      }
    } finally { budgetLedger.close(); await gateway.close(); }
    const listed = (await studio.engine.proposals("draft")).find(item => item.id === proposal!.id)!;
    const verdict = listed.reviews.at(-1)!;
    assert.ok(verdict.passed && verdict.findings.length === 2);
    await studio.engine.decideProposal(proposal!.id, verdict.artifact_id, true);
    assert.ok((await adopted()).includes("custom-factor-draft-checks"), "the lesson is adopted as a skill");

    const later = await studio.conversations.create();
    await studio.conversations.send(later.id, "How should I draft a study on my custom factor dataset?");
    await studio.harness.waitForIdle(BG);
    assert.ok(notes.some((note) => note.includes("Custom factor study draft checks") && note.includes("(custom-factor-draft-checks)")), "the adopted lesson is in the catalog");
  } finally {
    await studio.close();
  }
});

test("a strategy the user keeps is reviewed as a research result against its run, then adopted", async () => {
  let reviewed = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You review a strategy")) {
      reviewed = JSON.stringify(messages);
      return call("record_review", { passed: true, findings: [{ aspect: "evidence", verdict: "matches", reasons: "The run measured this candidate; the numbers agree." }] });
    }
    if (system.includes("You run one admitted quantitative study")) {
      if (last.role === "user") return call("backtest_run", { candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } });
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        const result = json(last);
        return call("study_finish", { summary: "Measured five-day momentum, costed.", evidence: [result.artifact_id], candidate_run: result.run_id, report: { verdict: "Five-day momentum measured after costs.", findings: ["Search net return recorded."], limitations: ["Simulated data."], next_steps: [] } });
      }
      return say("Momentum measured.");
    }
    if (last.role === "user" && text.includes("keep it")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return call("study_draft", { objective: "Five-day momentum after costs.", dataset: json(last).id, auto_fields: [], budget: { experiments: 2 } });
    if (last.role === "toolResult" && last.toolName === "study_draft") return call("work_start", { title: "Five-day momentum", research: true, objective: "Measure five-day momentum after costs.", study_draft: json(last).draft_id });
    if (last.role === "user" && text.includes("[Work unit u1")) return call("strategy_save", { study_id: /study-[0-9a-f]{20}/.exec(text)![0] });
    if (last.role === "toolResult" && last.toolName === "strategy_save") return say("Saved; it waits for review and your adoption.");
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "strategy-keep");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Test five-day momentum and keep it");
    for (let tries = 0; tries < 2400 && (await studio.engine.proposals("draft")).length === 0; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    const [proposal] = await studio.engine.proposals("draft");
    assert.equal(proposal?.asset.kind, "strategy");
    assert.equal((proposal!.asset.content as Record<string, unknown>).expression, "$close/Ref($close,5)-1");
    assert.equal(await studio.checks.checkOnce(), true);
    const verdict = (await studio.engine.proposals("draft")).find(item => item.id === proposal!.id)!.reviews.at(-1)!;
    assert.ok(verdict.passed);
    assert.match(reviewed, /net_return/, "the reviewer reads the run's metrics, not its order detail");
    await studio.engine.decideProposal(proposal!.id, verdict.artifact_id, true);
    assert.deepEqual((await studio.engine.assets("strategy")).map((item) => item.id), [proposal!.asset_id]);
  } finally {
    await studio.close();
  }
});

test("a revision is reviewed against the diagnosis the draft it revises answered, so answering a review cannot drop what the work taught (finding 92)", async () => {
  let seen = { system: "", prompt: "" };
  const models = scriptedModels(({ messages, text }) => {
    seen = { system: systemText(messages), prompt: text };
    return call("record_review", { passed: false, findings: [{ aspect: "still addresses", verdict: "fail", reasons: "The rule to fetch missing data through a unit is gone." }] });
  });
  const briefs: string[] = [];
  const engine = {
    proposalEvidence: async () => [],
    reviewProposal: async () => "review-2",
    organization: async () => { throw new Error("not read here"); },
    brief: async (id: string) => {
      briefs.push(id);
      return {
        revising: [{
          proposal_id: "proposal-1",
          asset_id: "playbook-research-assistant",
          diagnosis: { artifact_id: "art-diag-1", supported: [{ hypothesis: "The assistant answered without the data it could fetch; it should hand fetching to a unit.", owner: "asset", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", node: "research-assistant" }] },
          reviews: [{ passed: false, findings: [{ aspect: "length", verdict: "fail", reasons: "Fold the evidence sentence into the existing entry." }] }],
        }, {
          // A draft of another asset the study listed and left alone keeps waiting with what it holds (G2-direct).
          proposal_id: "proposal-9",
          asset_id: "organization",
          diagnosis: { artifact_id: "art-diag-9", supported: [{ hypothesis: "Report Reader could not apply the desk's cost convention.", owner: "asset", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "access", node: "agent-reader" }] },
          reviews: [],
        }],
      };
    },
  } as unknown as EngineClient;
  const proposal = {
    id: "proposal-2",
    asset_id: "playbook-research-assistant",
    source: "study-2",
    rationale: "Shorter, with the evidence sentence folded in.",
    revision: { round: 1, running: false },
    asset: { kind: "playbook", name: "Research Assistant", scope: "", content: { instructions: "Cite the evidence for each claim." } },
    parent: { kind: "playbook", name: "Research Assistant", scope: "", content: { instructions: "Answer from what you have." } },
  } as unknown as ProposalItem;
  const verdict = await reviewProposal(engine, models, { provider: "faux", modelId: "faux-1", thinking: "off" }, proposal, BG);
  assert.equal(verdict.passed, false);
  assert.deepEqual(briefs, ["study-2"]);
  assert.match(seen.prompt, /This candidate revises draft proposal-1 of playbook-research-assistant after its review\.\nThe diagnosis that draft answered \(art-diag-1\), its supported findings:\n- The assistant answered without the data it could fetch; it should hand fetching to a unit\. \(owner asset, intervention edit, content practice, at research-assistant\)\nThe reviews of that draft:\n- length: fail\. Fold the evidence sentence/);
  assert.match(seen.system, /Add one finding for the aspect still addresses/);
  assert.ok(!seen.prompt.includes("proposal-9") && !seen.prompt.includes("cost convention"), "only the drafts of its own asset, which it replaces");

  // A candidate of an asset no listed draft is of answers for none of them.
  await reviewProposal(engine, models, { provider: "faux", modelId: "faux-1", thinking: "off" }, { ...proposal, asset_id: "skill-data-checks" } as ProposalItem, BG);
  assert.ok(!seen.system.includes("still addresses") && !seen.prompt.includes("revises draft"));

  // A first draft is reviewed without it, and its study's brief is not read.
  await reviewProposal(engine, models, { provider: "faux", modelId: "faux-1", thinking: "off" }, { ...proposal, revision: { round: 0, running: false } } as ProposalItem, BG);
  assert.deepEqual(briefs, ["study-2", "study-2"]);
  assert.ok(!seen.system.includes("still addresses") && !seen.prompt.includes("revises draft"));
});

test("a change to how agents work together is reviewed beside the Playbook in force of each coordinator it changes, where that coordinator's own practice lives", async () => {
  let seen = { system: "", prompt: "" };
  const models = scriptedModels(({ messages, text }) => {
    seen = { system: systemText(messages), prompt: text };
    return call("record_review", { passed: false, findings: [{ aspect: "placement of the cause", verdict: "fail", reasons: "Checking what comes back is the coordinator's Playbook, which says it already." }] });
  });
  const nodes = (routing: string) => ({ [ROOT]: { parent: null, routing, mounts: [] }, "agent-reader": { parent: ROOT, routing: "", handoff: null, mounts: [] } });
  const engine = {
    proposalEvidence: async () => [],
    assetHistory: async (id: string) => {
      if (id !== `playbook-${ROOT}`) throw new Error(`no ${id}`);
      return { id, active: "v2", versions: [{ version: "v2", parent: null, created: 0, active: true, asset: { kind: "playbook", name: "Research Assistant", scope: "", content: { instructions: "Before combining what comes back, check how much of the report each reader says it covered." } } }] };
    },
    reviewProposal: async () => "review-1",
    trial: async (proposals: string[]) => proposals.length ? "trial-candidate" : "trial-base",
    organization: async () => ({ skills: [], nodes: [{ id: ROOT, name: "Research Assistant", parent: null, role: null }, { id: "agent-reader", name: "Report Reader", parent: ROOT, role: null }], tree: { nodes: nodes("Hand broker report reading to Report Reader.") } }),
  } as unknown as EngineClient;
  const proposal = {
    id: "proposal-1",
    asset_id: "organization",
    parent_version: "org-v1",
    source: "study-1",
    rationale: "Restore the coverage check.",
    asset: { kind: "organization", name: "Agent organization", scope: "", content: { nodes: nodes("Hand broker report reading to Report Reader. Before synthesis, check each reader's coverage.") } },
    parent: { kind: "organization", name: "Agent organization", scope: "", content: { nodes: nodes("Hand broker report reading to Report Reader.") } },
  } as unknown as ProposalItem;
  const verdict = await reviewProposal(engine, models, { provider: "faux", modelId: "faux-1", thinking: "off" }, proposal, BG);
  assert.equal(verdict.passed, false);
  assert.match(seen.prompt, /Playbook in force of research-assistant, its own practice:\nBefore combining what comes back/);
  assert.ok(!seen.prompt.includes("agent-reader has no Playbook"), "only a coordinator whose routing or reports' handoffs change is shown");
  assert.match(seen.system, /a handoff carries a coordinator's own practice/);
  assert.match(seen.system, /it deletes a routing entry whose meaning no role, handoff or method entry in force or in the same work says/, "routing only loses entries that have their home (§55.2)");
});
