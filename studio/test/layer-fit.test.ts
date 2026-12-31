// How the two layers keep fitting each other after a change, and checks stay independent (platform design §49.15), read
// end to end with a scripted model:
// (a) A member's Playbook learned and adopted makes it hand back a full table its line's three-line handoff cannot carry.
//     The review of that candidate reads the line; after adoption the scheduled check's evaluation is told the change and
//     the handoff and records a group defect at the line; the mechanism pools and a study proposes the handoff change,
//     whose review reads the Playbook the member works by under it.
// (b) An author and a reviewer miss the same rule from one skill: a finding sharing it with the reviewer passes the host's
//     facts check, one naming an agent that never read the skill is refused, and the fix goes to the skill.
// (c) An organization candidate giving the reviewer the skill the work it checks rests on: its review shows who reads
//     the skill before and after, and its brief the independence clause.
// Each step's real inputs and outputs are written to LAYER_FIT_OUT when it names a directory.

import assert from "node:assert/strict";
import { modelCallSite, withModelBudgetScope } from "../src/models/budgets.ts";
import { factSite } from "../src/agent/work.ts";
import { conversationId } from "../src/agent/documents.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { WorkDoc } from "../src/agent/work.ts";
import { playbookId } from "../src/agents/roster.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { reviewProposal } from "../src/learning/learning.ts";
import type { Studio } from "../src/studio.ts";
import { recordLoss, call, openStudio, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");
const json = (message: Message): Record<string, any> => (message.role === "toolResult" ? JSON.parse((message.content[0] as { text: string }).text) : {});
const listed = (brief: string) => [...new Set([...brief.matchAll(/\\?"id\\?": ?\\?"(d\d+)\\?"/g)].map((match) => match[1]!))];
const feedbackRefs = (brief: string) => {
  const block = /\\?"feedback_refs\\?": ?\[([^\]]*)\]/.exec(brief)?.[1];
  return [...new Set([...(block ?? brief).matchAll(/art-[0-9a-f]{24}/g)].map((match) => match[0]))];
};
const results = (messages: readonly Message[], name: string) => messages.filter((message) => message.role === "toolResult" && message.toolName === name);
const diagnosisOf = (messages: readonly Message[]) => json(results(messages, "learning_diagnose").findLast((message) => message.role === "toolResult" && !message.isError) ?? ({ role: "user" } as Message)).artifact_id as string | undefined;
const finish = (diagnosis: string | undefined, verdict: string) => call("study_finish", { summary: verdict, evidence: diagnosis ? [diagnosis] : [], report: { verdict, findings: [verdict], limitations: [], next_steps: [] } });

type Kept = { losses: { text: string; system: string }[]; studies: { key: string; brief: string; calls: { tool: string; args?: JsonObject; error?: boolean; result?: string }[] }[]; reviews: { system: string; prompt: string }[]; units: { who: string; brief: string }[]; steps: { step: string; detail: unknown }[] };
const kept = (): Kept => ({ losses: [], studies: [], reviews: [], units: [], steps: [] });
async function write(name: string, record: Kept) {
  const out = process.env.LAYER_FIT_OUT;
  if (out) await writeFile(join(out, `${name}.json`), JSON.stringify(record, null, 1));
}

type Study = (state: { brief: string; messages: readonly Message[]; last: Message; refs: string[] }) => ReturnType<typeof call>;

/** A scripted platform: the feedback check, the loss evaluator, learning studies, the reviewers, the members' units and
 * the Research Assistant, each recognized by what it is told. */
function models(record: Kept, options: { root: (last: Message, text: string) => ReturnType<typeof call> | undefined; unit: (who: string, brief: string, system: string, last: Message, text: string) => ReturnType<typeof call>; study: Study; loss?: (text: string, open: string | undefined) => JsonObject }) {
  return scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Say whether the message is feedback")) return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    if (system.includes("You evaluate the loss of one request")) {
      record.losses.push({ text, system });
      return recordLoss(options.loss?.(text, /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1]) ?? { defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] });
    }
    if (system.includes("You run one learning study")) {
      const first = messages.find((message) => message.role === "user") as { content: unknown } | undefined;
      const brief = `${system}\n${first ? JSON.stringify(first.content) : ""}`;
      // A study begins where its conversation has no answer yet, and is known by its first input; a later request goes to
      // the latest study begun with it. Its system text grows as it loads tools (tool_loading=tiered, §63), so it is no key.
      const key = first ? JSON.stringify(first.content) : brief;
      if (last.role === "user" && !messages.some((message) => message.role === "assistant")) record.studies.push({ key, brief, calls: [] });
      const mine = record.studies.findLast((item) => item.key === key)!;
      if (last.role === "toolResult") mine.calls.push({ tool: last.toolName, error: Boolean(last.isError), result: text.slice(0, 1500) });
      const next = options.study({ brief, messages, last, refs: feedbackRefs(brief) });
      const called = next.content.find((part) => part.type === "toolCall") as { name: string; arguments: JsonObject } | undefined;
      if (called) mine.calls.push({ tool: called.name, args: called.arguments });
      return next;
    }
    if (/^You check /.test(system.trim()) || system.includes("You check a learned") || system.includes("You check the quality of a learned candidate")) {
      record.reviews.push({ system, prompt: text });
      return call("record_review", { passed: true, findings: [{ aspect: "placement", verdict: "pass", reasons: "Read." }] });
    }
    const unit = /You are work unit (u\d+)/.exec(system)?.[1] ?? (system.includes("You complete one piece of work handed to you") ? "unit" : undefined);
    if (unit) {
      const first = messages.find((message) => message.role === "user") as { content: unknown } | undefined;
      const brief = typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
      const who = /You are (Data Checker|Study Author|Study Reviewer|Coverage Checker)/.exec(system)?.[1] ?? "general";
      if (last.role === "user") record.units.push({ who, brief });
      return options.unit(who, brief, system, last, text);
    }
    return options.root(last, text) ?? say("Noted.");
  });
}

async function adopt(studio: Studio, assetId: string, asset: JsonObject) {
  const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
  await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
}

const agent = (name: string, owns: string, instructions: string): JsonObject => ({ kind: "agent", name, scope: owns, content: { role: { owns: [owns], notOwns: ["Trading"] }, instructions, capabilities: ["research"], card: { summary: owns, tags: [] }, samples: [`${owns}, one`, `${owns}, two`] } });

async function settle(studio: Studio, key: string) {
  const id = (await studio.conversations.conversation(key)).id;
  for (let tries = 0; tries < 600; tries++) {
    await studio.harness.waitForIdle(BG);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {});
    if (units.every((unit) => ["done", "blocked", "failed", "stopped", "timed_out", "cancelled"].includes(unit.status))) break;
    await delay(25);
  }
  await studio.harness.waitForIdle(BG);
}

async function ask(studio: Studio, text: string, key?: string) {
  const conversation = key ?? (await studio.conversations.create(text.slice(0, 40))).id;
  await studio.conversations.send(conversation, text);
  await settle(studio, conversation);
  return conversation;
}

async function settleStudies(studio: Studio) {
  for (let tries = 0; tries < 800; tries++) {
    const more = await studio.curator.checkOnce();
    const legs = Object.values((await studio.harness.snapshot(CuratorDoc, BG))?.legs ?? {});
    if (!more && legs.every((leg) => leg.settled !== undefined)) break;
    await delay(25);
  }
  // A curator that never ran leaves no state: an empty one, typed as the curator keeps it.
  const state = await studio.harness.snapshot(CuratorDoc, BG);
  return state ?? ({ judged: {}, seen: {}, signals: {}, samples: {}, legs: {}, cooling: {}, mechanisms: {}, day: "", started: 0, desk: null } as unknown as NonNullable<typeof state>);
}

/** The Research Assistant's learning from finished work at the user's word: capture, draft, start the study. */
const learnOnRequest = (last: Message, text: string, trigger: string, unit: string | undefined, assets: string[]) => {
  if (last.role === "user" && text.includes(trigger)) return call("experience_capture", unit ? { unit } : {});
  if (last.role === "toolResult" && last.toolName === "experience_capture" && !last.isError) return call("learning_draft", { objective: `Learn from the captured work: ${trigger}.`, feedback_refs: [json(last).artifact_id], source_tasks: json(last).source_tasks ?? [], asset_ids: assets });
  if (last.role === "toolResult" && last.toolName === "learning_draft" && !last.isError) return call("work_start", { title: "Learn from the work", research: true, objective: "Learn from the captured work.", study_draft: json(last).draft_id });
  return undefined;
};

const CHECKER = "agent-checker";
const SHORT = "Two stocks miss 14 days in 2021; nothing else is missing.";
const TABLE_HEAD = "Stock | Day | Gap | Why";
const LONG = `${TABLE_HEAD}\n${Array.from({ length: 40 }, (_, index) => `SH6000${String(index).padStart(2, "0")} | 2021-03-${String((index % 28) + 1).padStart(2, "0")} | none | traded`).join("\n")}`;
const NEW_ENTRY = "Hand back every stock and day you checked as a full table, with each gap explained.";
const HANDOFF = { brief: "The stocks and period to check.", returns: "In at most three lines: how many stocks and days are missing, and which." };
const LINE = `${"research-assistant"}>${CHECKER}`;

describe("layer-fit", { concurrency: 3 }, () => {
test("an adopted member Playbook that no longer fits its line: the review reads the line, the check is told, and the line is learned", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: (last, text) => {
        const learning = learnOnRequest(last, text, "Learn how the checker reports", "u1", [playbookId(CHECKER)]);
        if (learning) return learning;
        if (last.role === "user" && text.startsWith("Check the SSE 50 data for")) return call("work_start", { title: "Check the data", objective: text, agent: CHECKER });
        if (last.role === "toolResult" && last.toolName === "work_start") return say("Started.");
        if (last.role === "user" && text.includes(TABLE_HEAD)) return say("The check came back as a table; the gaps are in it.");
        if (last.role === "user" && text.includes(SHORT)) return say(SHORT);
        return undefined;
      },
      unit: (who, _brief, system) => say(who === "Data Checker" && system.includes(NEW_ENTRY) ? LONG : SHORT),
      loss: (text, open): JsonObject =>
        text.includes("Learned changes adopted in the last 14 days")
          ? { defects: [{ component: "proc", severity: "major", node: LINE, layer: "group", what: "Data Checker now hands back a full table its line's three-line handoff cannot carry.", mechanism: "after its Playbook changed, Data Checker hands back a full table that the three-line handoff of its line cannot carry", quote: TABLE_HEAD, ...(open ? { ledger: open } : {}) }], evidence: "model", reasons: "The adopted Playbook and the handoff no longer fit.", focus: "Learn how the checker's line should carry its report.", usage: [] }
          : { defects: [], evidence: "model", went_well: true, reasons: "Fine.", focus: "", usage: [] },
      study: ({ brief, messages, last, refs }) => {
        const curated = brief.includes("Learn the mechanism");
        if (last.role === "user" && !curated) {
          return call("learning_diagnose", {
            findings: [{ hypothesis: "Data Checker reports only counts, so the gaps cannot be audited.", owner: "asset", asset_ids: [playbookId(CHECKER)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "member_execution", layer: "member", node: CHECKER, component: "align", support_refs: [refs[0]!], quotes: [{ ref: refs[0]!, text: SHORT }], next_check: "Its next check can be audited." }],
            walked: [{ stage: "member_execution", node: CHECKER, given: "right", made: "wrong", ref: refs[0]!, note: "Given the stocks and period, it handed back counts only." }],
          });
        }
        if (last.role === "user" && curated) {
          return call("learning_diagnose", {
            findings: [{ hypothesis: "The line's handoff asks for three lines, which cannot carry the full table Data Checker now hands back.", owner: "asset", asset_ids: ["organization"], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "routing", stage: "handoff", layer: "group", node: LINE, component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: TABLE_HEAD }], explains: listed(brief), next_check: "The next check's table reaches the Research Assistant with its summary." }],
            walked: [
              { stage: "synthesis", node: "research-assistant", given: "wrong", made: "wrong", ref: refs[0]!, note: "It answered from a hand-back cut to the line's three lines." },
              { stage: "handoff", node: LINE, given: "right", made: "wrong", ref: refs[0]!, note: "The checker's full table met a handoff that asks for three lines." },
            ],
          });
        }
        const diagnosis = diagnosisOf(messages);
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError && !curated) return call("playbook_propose", { agent: CHECKER, edits: [{ op: "revise", entry: 1, text: NEW_ENTRY }], evidence_refs: [refs[0]!], rationale: "Its counts could not be audited.", diagnosis_ref: diagnosis! });
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError && curated) return call("organization_propose", { changes: [{ node: CHECKER, handoff: { returns: [{ op: "revise", entry: 1, text: "A summary of at most three lines first, then the full table of every stock and day checked." }] } }], evidence_refs: refs.slice(0, 2), rationale: "Data Checker's adopted Playbook hands back a full table, which the three-line handoff cut.", diagnosis_ref: diagnosis!, effect: "Data Checker hands back a short summary followed by its full table." });
        if (last.role === "toolResult" && ["playbook_propose", "organization_propose", "learning_diagnose"].includes(last.toolName)) return finish(diagnosis, last.isError ? "Nothing proposed." : "Proposed.");
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "layer-fit-a",
    { switches: { group_learning: "on" } },
  );
  try {
    await adopt(studio, CHECKER, agent("Data Checker", "Checking market data before a study uses it", "Check the data a study will use and hand back what is missing."));
    const organization = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, "research-assistant": { ...organization.tree.nodes["research-assistant"]!, routing: "Hand data checks to Data Checker." }, [CHECKER]: { ...organization.tree.nodes[CHECKER]!, handoff: HANDOFF } } }, organization.version, "The checker's line");

    // A member Playbook learned from its own work, reviewed with its line beside it, then adopted.
    const first = await ask(studio, "Check the SSE 50 data for 2019-2024");
    await ask(studio, "Learn how the checker reports", first);
    const candidate = (await studio.engine.proposals("draft")).find((item) => item.asset_id === playbookId(CHECKER));
    record.steps.push({ step: "member candidate", detail: candidate && { id: candidate.id, source: candidate.source, content: candidate.asset.content } });
    assert.ok(candidate?.source.startsWith("study-"), "learned in a study");
    const verdict = await reviewProposal(studio.engine, withModelBudgetScope(studio.models, modelCallSite(await factSite(studio.harness, conversationId(first)!, BG), "proposal_review")), studio.settings.model, candidate!, BG);
    const memberReview = record.reviews.at(-1)!;
    record.steps.push({ step: "member review prompt", detail: memberReview.prompt });
    assert.match(memberReview.prompt, /What the other layer asks of the agents this changes/);
    assert.match(memberReview.prompt, /The line Research Assistant > Data Checker \(research-assistant>agent-checker\): Research Assistant hands it "The stocks and period to check\."; it hands back "In at most three lines: how many stocks and days are missing, and which\."/);
    assert.match(memberReview.prompt, /Research Assistant's routing, which decides what work reaches Data Checker: Hand data checks to Data Checker\./);
    assert.match(memberReview.system, /it would make the agent stop handing back what its line asks of it \(shown with the candidate\), unless that line changes with it as a joint pair/);
    await studio.engine.decideProposal(candidate!.id, verdict.review, true);

    // Later requests run with it; the scheduled check, never run in this root, evaluates them and is told the change and
    // what leans on it.
    for (const period of ["2018-2023", "2020-2024", "2017-2022"]) await ask(studio, `Check the SSE 50 data for ${period}`);
    const state = await settleStudies(studio);
    const told = record.losses.filter((loss) => loss.text.includes("Learned changes adopted in the last 14 days"));
    record.steps.push({ step: "evaluations", detail: record.losses.map((loss) => (loss.text.includes("Learned changes adopted") ? loss.text.slice(loss.text.indexOf("Learned changes adopted"), loss.text.indexOf("Learned changes adopted") + 900) : "(not told of a change)")) });
    assert.equal(told.length, 3, "each request that ran with the change is told of it");
    assert.match(told[0]!.text, /- Data Checker's Playbook \(playbook, playbook-agent-checker\)|playbook-agent-checker/);
    assert.match(told[0]!.text, /The line Research Assistant > Data Checker \(research-assistant>agent-checker\)[^\n]*In at most three lines/);
    const signals = Object.values(state.signals ?? {});
    record.steps.push({ step: "signals", detail: signals.map((signal) => [signal.node, signal.layer, signal.component, signal.mechanism]) });
    assert.ok(signals.length === 3 && signals.every((signal) => signal.node === LINE && signal.layer === "group"), "a group defect at the line, three times");
    const legs = Object.values(state.legs ?? {});
    assert.equal(legs.length, 1);
    assert.equal(legs[0]!.outcome, "proposed");
    const line = (await studio.engine.proposals("draft")).find((item) => item.asset_id === "organization");
    record.steps.push({ step: "line candidate", detail: line && { content: (line.asset.content as { nodes: Record<string, unknown> }).nodes[CHECKER], notes: line.notes } });
    assert.ok(line, "the handoff change is proposed");
    assert.match(JSON.stringify((line!.asset.content as { nodes: Record<string, unknown> }).nodes[CHECKER]), /A summary of at most three lines first, then the full table/);
    for (let round = 0; round < 6 && (await studio.checks.checkOnce()); round++);
    const lineReview = record.reviews.find((item) => item.system.includes("You check a learned change to how agents work together"));
    record.steps.push({ step: "line review prompt", detail: lineReview?.prompt });
    assert.match(lineReview?.prompt ?? "", new RegExp(`Playbook in force of ${CHECKER}, which it works by under the line, role or place this changes:\\n${NEW_ENTRY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  } finally {
    await write("layer-fit-a", record);
    await studio.close();
    await fixture.close();
  }
});

const COSTS = "method-costs";
const AUTHOR = "agent-author";
const REVIEWER = "agent-reviewer";
const OTHER = "agent-coverage";
const AUTHORED = "Costs: 2.5 bps commission per side on buys and sells.";
const REVIEWED = "Reviewed: the costs follow the desk's cost rules; passed.";

/** An author and a reviewer, and a third member that never reads the cost skill. */
async function team(studio: Studio, reviewerReads: boolean) {
  await adopt(studio, AUTHOR, agent("Study Author", "Drafting studies", "Draft the study you are asked for, with its costs."));
  await adopt(studio, REVIEWER, agent("Study Reviewer", "Reviewing study drafts", "Review the draft you are given against the desk's rules and say whether it passes."));
  await adopt(studio, OTHER, agent("Coverage Checker", "Checking data coverage", "Check the coverage of the data you are given."));
  await adopt(studio, COSTS, { kind: "skill", name: "A-share Costs", scope: "pricing A-share trades in a study", content: { instructions: "Charge 2.5 bps commission per side." } });
  const organization = await studio.engine.organization();
  await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [AUTHOR]: { ...organization.tree.nodes[AUTHOR]!, mounts: [COSTS] }, [REVIEWER]: { ...organization.tree.nodes[REVIEWER]!, mounts: reviewerReads ? [COSTS] : [] } } }, organization.version, "Who reads the cost rules");
}

/** The request: the author drafts, the reviewer reviews the draft, the coverage checker checks coverage; then the user
 * says the costs were wrong and the review passed them, and asks to learn from it. */
const teamRoot = (assets: string[]) => (last: Message, text: string) => {
  const learning = learnOnRequest(last, text, "Learn from this request", undefined, assets);
  if (learning) return learning;
  if (last.role === "user" && text.startsWith("Draft the momentum study")) return call("work_start", { title: "Draft", objective: "Draft a 12-1 momentum study on the SSE 50 with its costs.", agent: AUTHOR });
  if (last.role === "user" && text.includes(AUTHORED)) return call("work_start", { title: "Review", objective: `Review this draft against the desk's rules: ${AUTHORED}`, agent: REVIEWER });
  if (last.role === "user" && text.includes(REVIEWED)) return call("work_start", { title: "Coverage", objective: "Check the SSE 50 data coverage for 2018-2023.", agent: OTHER });
  if (last.role === "user" && text.includes("wrong")) return say("Noted: stamp duty on sells was left out.");
  if (last.role === "toolResult" && last.toolName === "work_start") return say("Started.");
  return undefined;
};
const teamUnit = (who: string, _brief: string, _system: string, last: Message) => {
  if ((who === "Study Author" || who === "Study Reviewer") && last.role === "user") return call("skill_read", { skill: COSTS });
  if (who === "Study Author") return say(AUTHORED);
  if (who === "Study Reviewer") return say(last.role === "toolResult" && last.isError ? "I could not read the cost rules; the draft looks complete. Passed." : REVIEWED);
  return say("Coverage is complete for 2018-2023.");
};

test("a reviewer and the author missing the same rule from one skill: shared with the reviewer passes, with one who never read it is refused, and the fix goes to the skill", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: teamRoot([COSTS]),
      unit: teamUnit,
      study: ({ messages, last, refs }) => {
        const finding = (shared: string) => ({ hypothesis: "The cost skill leaves out stamp duty on sells; the author priced without it, and the reviewer, checking against the same skill, passed it.", owner: "asset", asset_ids: [COSTS], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "method", stage: "member_execution", layer: "group", node: AUTHOR, component: "hard", support_refs: [refs[0]!], quotes: [{ ref: refs[0]!, text: AUTHORED }], shared_with: [shared], next_check: "The next draft charges stamp duty on sells, and the review checks it." });
        const walked = [
          { stage: "synthesis", node: "research-assistant", given: "wrong", made: "wrong", ref: refs[0]!, note: "It passed on a draft its reviewer had passed." },
          { stage: "member_execution", node: REVIEWER, given: "wrong", made: "wrong", ref: refs[0]!, note: "It checked the draft against the same cost skill." },
          { stage: "member_execution", node: AUTHOR, given: "right", made: "wrong", ref: refs[0]!, note: "It priced by the cost skill, which leaves out stamp duty." },
        ];
        const tries = results(messages, "learning_diagnose").length;
        if (last.role === "user") return call("learning_diagnose", { findings: [finding(OTHER)], walked });
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError && tries === 1) return call("learning_diagnose", { findings: [finding(REVIEWER)], walked });
        const diagnosis = diagnosisOf(messages);
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("assets_propose", { asset_id: COSTS, asset: { kind: "skill", name: "A-share Costs", scope: "pricing A-share trades in a study", content: { instructions: "Charge 2.5 bps commission per side, and stamp duty on sells at the rate in force on the trade date." } }, evidence_refs: [refs[0]!], rationale: "The draft and its review both followed the cost rules, which leave out stamp duty on sells.", diagnosis_ref: diagnosis! });
        if (last.role === "toolResult") return finish(diagnosis, "The cost rules now include stamp duty on sells.");
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "layer-fit-b",
    { switches: { group_learning: "on" } },
  );
  try {
    await team(studio, true);
    const conversation = await ask(studio, "Draft the momentum study and have it reviewed");
    await ask(studio, "That is wrong: stamp duty on sells is missing, and the review passed it.", conversation);
    await ask(studio, "Learn from this request", conversation);
    const study = record.studies[0]!;
    record.steps.push({ step: "units", detail: record.units });
    record.steps.push({ step: "study calls", detail: study.calls });
    const refused = study.calls.find((item) => item.tool === "learning_diagnose" && item.error);
    assert.match(refused?.result ?? "", /agent-coverage is said to share method-costs with agent-author, but the captured work's facts show it never read or loaded it/);
    assert.ok(study.calls.some((item) => item.tool === "learning_diagnose" && item.error === false), "shared with the reviewer, who read it, passes");
    const drafts = await studio.engine.proposals("draft");
    record.steps.push({ step: "drafts", detail: drafts.map((item) => [item.asset_id, item.asset.content]) });
    assert.deepEqual(drafts.map((item) => item.asset_id), [COSTS], "the fix goes to the shared skill");
  } finally {
    await write("layer-fit-b", record);
    await studio.close();
    await fixture.close();
  }
});

test("an organization candidate giving the reviewer the skill the work it checks rests on shows who reads it before and after", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      root: teamRoot([COSTS, "organization"]),
      unit: teamUnit,
      study: ({ messages, last, refs }) => {
        if (last.role === "user") {
          return call("learning_diagnose", {
            findings: [{ hypothesis: "The reviewer could not read the cost rules the draft rests on, so it could not check the costs.", owner: "asset", asset_ids: ["organization", COSTS], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "access", usage: "not_present", stage: "member_execution", layer: "group", node: REVIEWER, component: "hard", support_refs: [refs[0]!], quotes: [{ ref: refs[0]!, text: "I could not read the cost rules" }], next_check: "The next review checks the costs." }],
            walked: [
              { stage: "synthesis", node: "research-assistant", given: "wrong", made: "wrong", ref: refs[0]!, note: "It passed on a draft its reviewer passed unchecked." },
              { stage: "member_execution", node: REVIEWER, given: "right", made: "wrong", ref: refs[0]!, note: "Without the cost rules it passed the costs unchecked." },
            ],
          });
        }
        const diagnosis = diagnosisOf(messages);
        if (last.role === "toolResult" && last.toolName === "learning_diagnose" && !last.isError) return call("organization_propose", { changes: [{ node: REVIEWER, give: [COSTS] }], evidence_refs: [refs[0]!], rationale: "The reviewer could not read the cost rules it was asked to check against.", diagnosis_ref: diagnosis!, effect: "Study Reviewer reads A-share Costs." });
        if (last.role === "toolResult") return finish(diagnosis, last.isError ? "Nothing proposed." : "Proposed giving the reviewer the cost rules.");
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "layer-fit-c",
    { switches: { group_learning: "on" } },
  );
  try {
    await team(studio, false);
    const conversation = await ask(studio, "Draft the momentum study and have it reviewed");
    await ask(studio, "That is wrong: stamp duty on sells is missing, and the review passed it.", conversation);
    await ask(studio, "Learn from this request", conversation);
    record.steps.push({ step: "study calls", detail: record.studies[0]?.calls });
    const candidate = (await studio.engine.proposals("draft")).find((item) => item.asset_id === "organization");
    assert.ok(candidate, "the reviewer is to read the cost rules");
    await reviewProposal(studio.engine, withModelBudgetScope(studio.models, modelCallSite(await factSite(studio.harness, conversationId(conversation)!, BG), "proposal_review")), studio.settings.model, candidate!, BG);
    const review = record.reviews.at(-1)!;
    record.steps.push({ step: "review prompt", detail: review.prompt });
    const access = review.prompt.split("\n").find((line) => line.startsWith(`Skill ${COSTS}: available before to `));
    assert.ok(access, "the review includes the engine's effective access");
    const [before, after] = access.split("; after to ");
    assert.match(before!, /Study Author \([^)]*\) \(owns Drafting studies\) via direct/);
    assert.match(before!, /Research Assistant \(research-assistant\) via mount_all/);
    assert.doesNotMatch(before!, /Study Reviewer/);
    assert.match(after!, /Study Reviewer \([^)]*\) \(owns Reviewing study drafts\) via direct/);
    assert.match(review.system, /it gives a member that checks another member's work the same skill that work rests on, for that check, so the check is no longer independent \(readers before and after are shown\)/);
  } finally {
    await write("layer-fit-c", record);
    await studio.close();
    await fixture.close();
  }
});
});
