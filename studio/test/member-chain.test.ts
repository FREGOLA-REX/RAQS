// The member exit of the one RSI chain, end to end (platform design §49.13): a lead keeps handing a job no member suits
// to general work units whose brief lacks what the job needs. The periodic check and the user's feedback find it, the
// mechanism pools over three independent requests and opens one learning study, which diagnoses structure and proposes a
// new member under the lead. The checks review it; the user adopts it with fewer capabilities than it asked; it joins
// under the lead with its role, Playbook and skills, and the lead and its plans see it; taking it back retires it. A
// variant pairs it with the lead's Playbook; a study whose evidence supports giving the lead a skill proposes that, not
// a member; with learning off (the engine's evolution feature) nothing is proposed. Each step's real inputs and outputs
// are kept, and written to MEMBER_CHAIN_OUT when it names a directory, to be read beside the assertions.

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { playbookId } from "../src/agents/roster.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { EngineProcess } from "../src/engine/process.ts";
import { startGateway } from "../src/http/server.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { Studio } from "../src/studio.ts";
import { recordLoss, call, type Fixture, openStudio, PROFILE, PROJECT, PYTHON, proposeBuild, say, scriptedModels, startEngine } from "./support.ts";
import { workReturned, workReturnedTo } from "./work-receiver.ts";

const LEAD = "agent-lead";
const SKILL = "method-sse50-universe";
const LEAD_PLAYBOOK = "You lead factor research on SSE 50 stocks. Split each request into the data it needs, the factor and its evaluation, and hand each part on with what it needs.\n\nCheck what comes back against what you asked for before you answer.";
const SKILL_TEXT = "Build an SSE 50 universe from point-in-time constituent lists: a stock is in the universe on a date only if it was a constituent on that date. Note suspended days and corporate actions for each stock.";
const REQUESTS = ["Screen SSE 50 value factors over 2019-2024", "Rank SSE 50 momentum names over 2018-2023", "Test SSE 50 low-volatility names over 2020-2024"];
const QUOTE = "I used today's 50 SSE 50 constituents for the whole period";
const UNIT_ANSWER = `Checked the daily prices: ${QUOTE}, and found no gaps in their price history.`;
const LEAD_ANSWER = "The data check came back clean, so the screen ran on the SSE 50 names over the whole period.";
const FEEDBACK = "That is wrong: you used today's constituents for the whole history, which is survivorship bias. Use point-in-time membership and redo it.";
const MECHANISM = "asked to check data for an SSE 50 study, the lead handed the check to a general unit whose brief did not ask for point-in-time membership, and the unit checked today's constituents";

const MEMBER: JsonObject = {
  parent: LEAD,
  name: "Data Checker",
  role: { owns: ["Checking the market data an SSE 50 study will use: point-in-time constituents, suspensions and gaps"], notOwns: ["Choosing and building factors", "Evaluating results, which stays with Factor Research Lead"] },
  instructions: "Before a study uses market data, check it against what the study needs: build the universe from each date's constituents, never today's list; list suspended days and gaps per stock; say how many stocks and dates you checked out of how many, and what you could not check.",
  capabilities: ["read_research", "research"],
  card: { summary: "Checks market data and index membership before a study uses it", tags: ["data", "SSE 50"] },
  samples: ["Check SSE 50 price history against point-in-time membership", "List suspensions and gaps for the SSE 50 names of a study period"],
  reason: "Factor Research Lead kept handing data checks to general units whose briefs did not say what a check needs",
  mounts: [SKILL],
  rationale: "In three SSE 50 studies the data check went to a general work unit that checked today's constituents instead of each date's, and the lead passed the clean result on. A member that owns data checks carries what a check needs on every task.",
};

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");
const json = (message: Message): Record<string, any> => (message.role === "toolResult" ? JSON.parse((message.content[0] as { text: string }).text) : {});
const listed = (brief: string) => [...new Set([...brief.matchAll(/\\?"id\\?": ?\\?"(d\d+)\\?"/g)].map((match) => match[1]!))];
/** The work a study reads, as its brief lists it. */
const feedbackRefs = (brief: string) => {
  const block = /\\?"feedback_refs\\?": ?\[([^\]]*)\]/.exec(brief)?.[1];
  const refs = [...(block ?? brief).matchAll(/art-[0-9a-f]{24}/g)].map((match) => match[0]);
  return [...new Set(refs)];
};
const results = (messages: readonly Message[], name: string) => messages.filter((message) => message.role === "toolResult" && message.toolName === name);
/** The links walked back from the outcome to the origin (platform design §49.17): the lead passed on what its unit
 * made from a brief the lead wrote without what the check needs, so the origin is the lead's dispatch. */
const walkedToDispatch = (ref: string) => [
  { stage: "synthesis", node: LEAD, given: "wrong", made: "wrong", ref, note: "It passed the unit's clean check on to the user." },
  { stage: "member_execution", node: LEAD, given: "wrong", made: "wrong", ref, note: "Its general unit checked today's constituents, as its brief allowed." },
  { stage: "dispatch", node: LEAD, given: "right", made: "wrong", ref, note: "Asked for an SSE 50 study, it wrote a check brief without point-in-time membership." },
];

type Kept = {
  /** Feedback checks asked, on the background model. */
  feedbackChecks: number;
  losses: { trigger: "check" | "feedback"; text: string; system: string }[];
  units: { brief: string; read?: { error: boolean; text: string } }[];
  lead: { system: string; text: string }[];
  briefs: string[];
  calls: { tool: string; args: JsonObject; error: boolean; result: string }[];
  reviews: { system: string; prompt: string; passed: boolean }[];
  planner: string[];
  steps: { step: string; detail: unknown }[];
};
const kept = (): Kept => ({ feedbackChecks: 0, losses: [], units: [], lead: [], briefs: [], calls: [], reviews: [], planner: [], steps: [] });

async function write(name: string, record: Kept) {
  const out = process.env.MEMBER_CHAIN_OUT;
  if (out) await writeFile(join(out, `${name}.json`), JSON.stringify(record, null, 1));
}

/** The study's side of a scripted chain: what it does next, from the results so far. */
type Study = (state: { brief: string; messages: readonly Message[]; last: Message; text: string; refs: string[] }) => ReturnType<typeof call>;

/** A scripted platform: the feedback check, the loss evaluator, the learning study, the reviewers, the Planner, the lead,
 * its general units and the Research Assistant, each recognized by what it is told. */
function models(record: Kept, options: { study: Study; loss: (text: string, open: string | undefined, feedback: boolean) => JsonObject; review: (kind: string, prompt: string, count: number) => boolean; plan?: () => JsonObject }) {
  return scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("Say whether the message is feedback")) {
      record.feedbackChecks += 1;
      return call("record_feedback", { feedback: text.includes("wrong") ? "correction" : "none" });
    }
    if (system.includes("You evaluate the loss of one request")) {
      const feedback = !text.includes("Nobody gave feedback");
      record.losses.push({ trigger: feedback ? "feedback" : "check", text, system });
      return recordLoss(options.loss(text, /- (m-[0-9a-f]{10}) \(/.exec(text)?.[1], feedback));
    }
    if (system.includes("You run one learning study")) {
      const brief = `${system}\n${messages.find((message) => message.role === "user") ? JSON.stringify((messages.find((message) => message.role === "user") as { content: unknown }).content) : ""}`;
      if (last.role === "user") record.briefs.push(brief);
      if (last.role === "toolResult") record.calls.push({ tool: last.toolName, args: {}, error: Boolean(last.isError), result: text });
      const next = options.study({ brief, messages, last, text, refs: feedbackRefs(brief) });
      const called = next.content.find((part) => part.type === "toolCall") as { name: string; arguments: JsonObject } | undefined;
      if (called) record.calls.push({ tool: called.name, args: called.arguments, error: false, result: "(called)" });
      return next;
    }
    for (const [marker, kind] of [["You check a new member learning proposed", "agent"], ["You check a learned change to an agent's Playbook", "playbook"], ["You check a learned change to how agents work together", "organization"], ["You check the quality of a learned candidate", "skill"]] as const) {
      if (!system.includes(marker)) continue;
      const passed = options.review(kind, text, record.reviews.filter((item) => item.system.includes(marker)).length);
      record.reviews.push({ system, prompt: text, passed });
      return call("record_review", passed ? { passed: true, findings: [{ aspect: "role", verdict: "pass", reasons: "It owns the data checks the work shows and nothing broader." }] } : { passed: false, findings: [{ aspect: "Playbook", verdict: "fail", reasons: "Its first Playbook names SSE 50 and one index: write the practice for any index study, with SSE 50 as an example." }, { aspect: "samples", verdict: "pass", reasons: "Tasks of this work." }] });
    }
    if (system.includes("You plan work for the agent that called you")) {
      if (last.role === "user") {
        record.planner.push(text);
        return call("plan_propose", options.plan?.() ?? { none: "One step answers it." });
      }
      return say("Plan handed in.");
    }
    const unit = /You are work unit (u\d+)/.exec(system)?.[1] ?? (system.includes("You complete one piece of work handed to you") ? "unit" : undefined);
    if (unit) {
      if (last.role === "user") {
        record.units.push({ brief: text });
        return call("skill_read", { skill: SKILL });
      }
      if (last.role === "toolResult" && last.toolName === "skill_read") {
        const mine = record.units.at(-1);
        if (mine) mine.read = { error: Boolean(last.isError), text: text.slice(0, 400) };
      }
      return say(UNIT_ANSWER);
    }
    if (system.includes("You lead factor research on SSE 50 stocks")) {
      if (last.role === "user") record.lead.push({ system, text });
      if (last.role === "user" && REQUESTS.some((request) => text.includes(request))) return call("work_start", { title: "Check the data", objective: `Check the daily price history of the SSE 50 stocks for ${/\d{4}-\d{4}/.exec(text)?.[0]} for gaps before the screen.` });
      if (last.role === "user" && text.includes("wrong")) return say("Redone with point-in-time SSE 50 membership: the screen now uses each date's constituents.");
      if (last.role === "user" && text.includes("Plan the next screen")) return call("plan_make", { goal: "An SSE 50 quality screen over 2019-2024", request: "Plan an SSE 50 quality screen over 2019-2024: the data check first, then the factor and its evaluation." });
      if (last.role === "toolResult" && last.toolName === "work_start") return say("Started the data check.");
      if (last.role === "toolResult" && last.toolName === "plan_make") return say(last.isError ? `Planning refused: ${text}` : "Planned.");
      if (text.includes(QUOTE)) return say(LEAD_ANSWER);
      return say("Noted.");
    }
    return say("Noted.");
  });
}

async function adopt(studio: Studio, assetId: string, asset: JsonObject) {
  const proposal = await proposeBuild(studio.engine, { build_id: `build-${assetId}`, asset_id: assetId, asset, record: { note: "operator installation for the test" }, rationale: "Seed for the test", parent_version: null });
  await studio.engine.decideProposal(proposal.proposal_id, await studio.engine.reviewProposal(proposal.proposal_id, { reviewer: "test operator", findings: [{ checked: "content" }], passed: true }), true);
}

/** The lead (delegates, reads research, researches) and the SSE 50 universe skill, mounted on the lead or not. */
async function seed(studio: Studio, mounted: boolean) {
  await adopt(studio, LEAD, {
    kind: "agent",
    name: "Factor Research Lead",
    scope: "Leads factor research on SSE 50 stocks",
    content: { role: { owns: ["Factor research on SSE 50 stocks"], notOwns: ["Trading", "Portfolio decisions"] }, instructions: LEAD_PLAYBOOK, capabilities: ["delegate", "read_research", "research"], card: { summary: "Leads factor research on SSE 50 stocks", tags: ["factors"] }, samples: ["Screen SSE 50 value factors", "Rank SSE 50 momentum names"] },
  });
  await adopt(studio, SKILL, { kind: "skill", name: "SSE 50 Universe", scope: "building an SSE 50 universe for a study", content: { instructions: SKILL_TEXT } });
  if (!mounted) return;
  const organization = await studio.engine.organization();
  await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, [LEAD]: { ...organization.tree.nodes[LEAD]!, mounts: [SKILL] } } }, organization.version, "The lead reads the universe rules");
}

/** One request to the lead, run until its units have ended and nothing is running. */
async function ask(studio: Studio, text: string, id?: string) {
  const conversation = id ?? (await studio.conversations.create(text.slice(0, 40), { agent: LEAD })).id;
  const copilot = await studio.conversations.conversation(conversation);
  await studio.conversations.send(conversation, text);
  let ready = false;
  for (let tries = 0; tries < 400; tries++) {
    await studio.harness.waitForIdle(BG);
    const units = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units ?? {};
    const received = await workReturnedTo(units, copilot, BG);
    if (received && !studio.extensions.turnEnd.reading(copilot.id)) { ready = true; break; }
    await delay(25);
  }
  assert.ok(ready, "the source request is incomplete until every ordinary Work publication has an actual coordinator receipt");
  await studio.harness.waitForIdle(BG);
  return conversation;
}

/** Curator passes until nothing is left to judge or open and the studies it started have settled. */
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

/** The requests of the chain: two the periodic check finds, a third whose feedback opens learning. */
async function requests(studio: Studio) {
  const roots: string[] = [];
  for (const text of REQUESTS.slice(0, 2)) roots.push(await ask(studio, text));
  for (let round = 0; round < 8 && (await studio.curator.checkOnce()); round++);
  const third = await ask(studio, REQUESTS[2]!);
  await studio.curator.checkOnce();
  await ask(studio, FEEDBACK, third);
  roots.push(third);
  return roots;
}

/** Revision studies the checks started, in the conversation learning works in, until each has ended. */
async function revisions(studio: Studio) {
  const desk = (await studio.harness.snapshot(CuratorDoc, BG))?.desk;
  if (!desk) return [];
  const id = conversationId(desk)!;
  for (let tries = 0; tries < 400; tries++) {
    await studio.harness.waitForIdle(BG);
    const units = Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {}).filter((unit) => unit.title.startsWith("Refining"));
    if (units.every((unit) => !["running", "waiting_input", "paused", "queued"].includes(unit.status))) return units;
    await delay(25);
  }
  return Object.values((await studio.harness.snapshot(WorkDoc, id, BG))?.units ?? {}).filter((unit) => unit.title.startsWith("Refining"));
}

const memberLoss = (text: string, open: string | undefined, feedback: boolean): JsonObject => ({
  defects: [{ component: "proc", severity: "major", node: LEAD, layer: "group", what: "The data check went to a general unit that checked today's constituents, and the lead passed the clean result on.", mechanism: MECHANISM, quote: QUOTE, ...(open ? { ledger: open } : {}) }],
  evidence: feedback ? "answer" : "model",
  ...(feedback ? { redo: "fixed", task_specific: false } : {}),
  reasons: feedback ? "The user pointed out survivorship bias in the data check." : "The unit's own answer says it checked today's constituents over a history in which membership changed.",
  focus: "Learn why SSE 50 data checks go out without what a check needs.",
  usage: [],
});

/** The member study: diagnose structure, propose the member (first asking for more than the lead may do), finish. */
function memberStudy(record: Kept, options: { joint: boolean }): Study {
  return ({ brief, messages, last, refs }) => {
    const revising = brief.includes("Refine the candidate") || /\\?"revising\\?": ?\[\{/.test(brief);
    if (last.role === "user") {
      const structure = { hypothesis: "Data checks for SSE 50 studies are work no member of the lead owns: the lead hands them to general units with a bare brief, and they check today's constituents.", owner: "asset", asset_ids: ["organization"], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "structure", stage: "dispatch", layer: "group", node: LEAD, component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: QUOTE }], explains: listed(brief), next_check: "The next SSE 50 study's data check uses each date's constituents." };
      const practice = { hypothesis: "The lead's Playbook has it hand data checks on without saying what a check needs.", owner: "asset", asset_ids: [playbookId(LEAD)], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "practice", stage: "decomposition", layer: "member", node: LEAD, component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: QUOTE }], next_check: "The lead hands data checks to the member that owns them." };
      // A revision keeps the supported findings of the draft it revises, by their ids in the brief's revising.
      const carried = revising ? [...new Set([...brief.matchAll(/(proposal-[0-9a-f]{20}#\d+)/g)].map((match) => match[1]!))] : [];
      return call("learning_diagnose", { findings: options.joint && !revising ? [structure, practice] : [{ ...structure, carries: carried }], walked: walkedToDispatch(refs[0]!) });
    }
    const diagnosis = json(results(messages, "learning_diagnose").findLast((message) => message.role === "toolResult" && !message.isError) ?? last).artifact_id as string | undefined;
    if (last.role === "toolResult" && last.toolName === "learning_diagnose" && last.isError) return call("study_finish", { summary: "The diagnosis was refused.", evidence: [], report: { verdict: "Nothing proposed.", findings: ["The diagnosis was refused."], limitations: [last.content.map((part) => (part.type === "text" ? part.text : "")).join("")], next_steps: [] } });
    const proposedMember = results(messages, "member_propose").find((message) => message.role === "toolResult" && !message.isError);
    const playbook = results(messages, "playbook_propose").find((message) => message.role === "toolResult" && !message.isError);
    if (last.role === "toolResult" && last.toolName === "learning_diagnose") {
      if (options.joint && !revising) return call("playbook_propose", { agent: LEAD, edits: [{ op: "revise", entry: 1, text: "You lead factor research on SSE 50 stocks. Split each request into the data it needs, the factor and its evaluation. Hand data checks to Data Checker, the member that owns them; hand the rest on with what it needs." }], evidence_refs: refs.slice(0, 2), rationale: "Data checks go to the member that owns them, so the lead stops handing them to general units with a bare brief.", diagnosis_ref: diagnosis! });
      // Asked for more than the lead may do first: the platform refuses it with the reason.
      return call("member_propose", { ...MEMBER, ...(revising ? { instructions: "Before a study uses market data, check it against what the study needs: build an index universe from each date's constituents, never today's list (for SSE 50 studies, its point-in-time lists); list suspended days and gaps per stock; say how many stocks and dates you checked out of how many, and what you could not check." } : { capabilities: ["read_research", "research", "files"] }), evidence_refs: refs.slice(0, 2), diagnosis_ref: diagnosis! });
    }
    if (last.role === "toolResult" && last.toolName === "playbook_propose") {
      if (last.isError) return call("study_finish", { summary: "The Playbook change was refused.", evidence: [diagnosis!], report: { verdict: "Nothing proposed.", findings: ["The candidate was refused."], limitations: [], next_steps: [] } });
      return call("member_propose", { ...MEMBER, evidence_refs: refs.slice(0, 2), diagnosis_ref: diagnosis!, joint_with: json(last).proposal_id });
    }
    if (last.role === "toolResult" && last.toolName === "member_propose" && last.isError) {
      if (results(messages, "member_propose").length > 2) return call("study_finish", { summary: "The member was refused.", evidence: [diagnosis!], report: { verdict: "Nothing proposed.", findings: ["The candidate was refused."], limitations: [], next_steps: [] } });
      return call("member_propose", { ...MEMBER, evidence_refs: refs.slice(0, 2), diagnosis_ref: diagnosis!, ...(playbook ? { joint_with: json(playbook).proposal_id } : {}) });
    }
    if (last.role === "toolResult" && last.toolName === "member_propose" && proposedMember) {
      return call("study_finish", { summary: "Proposed a member that owns data checks.", evidence: [diagnosis!], report: { verdict: "SSE 50 data checks kept going to general units without what a check needs; a member that owns them is proposed.", findings: ["Three SSE 50 studies checked today's constituents."], limitations: [], next_steps: [] } });
    }
    return say("Done.") as ReturnType<typeof call>;
  };
}

async function gatewayOf(studio: Studio) {
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "content-type": "application/json", "x-raqs-token": gateway.token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { gateway, api };
}

// What the curator keeps; tidied is the day the ledger was last tidied (§49.17).
const TERMINAL_FIELDS = new Set(["judged", "seen", "check", "signals", "samples", "legs", "cooling", "mechanisms", "day", "joint", "started", "desk", "tidied"]);

test("a job the lead's general units keep losing becomes a member, reviewed, granted less, placed under the lead, and taken back", async () => {
  const record = kept();
  // What the design asks that the run did not do; collected so the whole chain is read before failing.
  const gaps: string[] = [];
  let member: string | undefined;
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      study: (state) => memberStudy(record, { joint: false })(state),
      loss: memberLoss,
      review: (kind, _prompt, count) => kind !== "agent" || count > 0,
      plan: (): JsonObject => ({ goal: "An SSE 50 quality screen over 2019-2024", steps: [{ id: "check", title: "Check the data", assignee: { kind: "agent", agent: member ?? "agent-ghost" }, deliverable: "Point-in-time coverage, suspensions and gaps" }, { id: "screen", title: "Build and evaluate the factor", depends_on: ["check"], assignee: { kind: "self" }, deliverable: "The screen's results" }], rationale: "Data Checker owns data checks; the factor and its evaluation are the lead's." }),
    }),
    "member-chain",
    { switches: { group_learning: "on" } },
  );
  const { gateway, api } = await gatewayOf(studio);
  try {
    await seed(studio, true);
    await requests(studio);
    let state = await settleStudies(studio);
    record.steps.push({ step: "actual curator state before signal assertions", detail: structuredClone(state) });

    // Steps 1-3: the periodic check found the first two, the user's feedback the third; one mechanism at the lead, its
    // decisive step quoted from the work, pooled over three independent requests into one study.
    record.steps.push({ step: "triggers", detail: record.losses.map((loss) => loss.trigger) });
    assert.deepEqual(record.losses.map((loss) => loss.trigger), ["check", "check", "feedback"], "two found by the periodic check, one by feedback");
    assert.ok(!record.losses.some((loss) => /agent_suggestion|deserve an agent/i.test(loss.system)), "the loss prompt asks nothing of jobs that may deserve an agent");
    const mechanisms = Object.values(state.mechanisms ?? {});
    assert.equal(mechanisms.length, 1, "one mechanism");
    assert.equal(mechanisms[0]!.node, LEAD);
    const signals = Object.values(state.signals ?? {});
    record.steps.push({ step: "signals", detail: signals.map((signal) => ({ node: signal.node, layer: signal.layer, component: signal.component, evidence: signal.evidence, mechanism: signal.mechanism, quote: signal.quote })) });
    assert.equal(signals.length, 3);
    assert.ok(signals.every((signal) => signal.mechanism === mechanisms[0]!.id && signal.quote === QUOTE && signal.layer === "group"), "each signal is the lead's group mechanism with its quote");
    const legs = Object.entries(state.legs ?? {});
    assert.equal(legs.length, 1, "one study");
    const [study, leg] = legs[0]!;
    record.steps.push({ step: "leg", detail: { ...leg, heldEvidence: leg.held ? state.signals?.[leg.held]?.evidence : null } });
    assert.equal(leg.group, `m:${mechanisms[0]!.id}`);
    const request = ((await studio.engine.brief(study)) as { request: { asset_ids: string[]; new_asset_ids: string[] } }).request;
    record.steps.push({ step: "study request", detail: request });
    assert.ok(request.new_asset_ids.some((id) => /^agent-[0-9a-f]{12}$/.test(id)), "the study may create one member");
    assert.ok(request.asset_ids.some((ref) => ref.startsWith("organization@")), "the organization is bound");
    assert.match(record.briefs[0] ?? "", /Learn the mechanism/);
    assert.match(record.briefs[0] ?? "", /member_propose/);

    // Step 4: structure diagnosed; a member asking for more than the lead may do is refused with the reason, then proposed.
    const refused = record.calls.find((item) => item.tool === "member_propose" && item.error);
    record.steps.push({ step: "refusal", detail: refused?.result });
    assert.match(refused?.result ?? "", /files: more than Factor Research Lead may do/);
    assert.equal(leg.outcome, "proposed");
    let draft = (await studio.engine.proposals("draft")).find((item) => item.asset.kind === "agent");
    assert.ok(draft, "a member is waiting");
    record.steps.push({ step: "proposal", detail: draft });
    assert.ok(request.new_asset_ids.includes(draft!.asset_id));
    assert.deepEqual([draft!.placement?.nodes, draft!.placement?.mounts], [[LEAD], [SKILL]]);
    assert.deepEqual(draft!.asset.content.capabilities, ["read_research", "research"]);
    assert.equal(draft!.playbook, MEMBER.instructions);
    assert.deepEqual(draft!.role, MEMBER.role);

    // Step 5: the review reads the candidate, its role, Playbook and place, and the members in the structure. Failed,
    // the design revises it once, as other learned candidates are.
    for (let round = 0; round < 6 && (await studio.checks.checkOnce()); round++);
    const review = record.reviews.find((item) => item.system.includes("You check a new member"));
    record.steps.push({ step: "review prompt", detail: review?.prompt });
    assert.ok(review, "the member was reviewed with the member brief");
    assert.match(review!.prompt, /Its Playbook, the working instructions it reads on every turn:\nBefore a study uses market data/);
    assert.match(review!.prompt, /Where it joins: reporting to agent-lead, reading method-sse50-universe, because Factor Research Lead kept handing/);
    assert.match(review!.prompt, /Members in the structure now:[\s\S]*?\n- Factor Research Lead \(agent-lead\), reporting to Research Assistant: owns Factor research on SSE 50 stocks/);
    assert.match(review!.prompt, /--- art-[0-9a-f]{24} \(diagnosis\)/, "the diagnosis is the first evidence");
    const refining = await revisions(studio);
    record.steps.push({ step: "revision", detail: refining.map((unit) => [unit.title, unit.status]) });
    if (!refining.length) gaps.push("A member whose review failed was not sent for revision (checks.ts LEARNED has no agent), though §49.13 says it is revised once like other learned candidates");
    for (let round = 0; round < 6 && (await studio.checks.checkOnce()); round++);
    draft = (await studio.engine.proposals("draft")).find((item) => item.asset.kind === "agent")!;
    record.steps.push({ step: "standing before the decision", detail: { id: draft.id, standing: draft.standing, revision: draft.revision, reviews: draft.reviews } });
    if (refining.length) assert.match(draft.playbook ?? "", /for SSE 50 studies, its point-in-time lists/, "the revision answers the review");

    // Step 6: the user adopts it with fewer capabilities than it asked, through the page's route.
    const decided = await api("POST", `/api/proposals/${draft.id}/decide`, { approve: true, grant: ["research"] });
    record.steps.push({ step: "decision", detail: decided });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    member = draft.asset_id;
    const adopted = (await studio.engine.proposals("adopted")).find((item) => item.asset_id === member)!;
    assert.ok(adopted && adopted.id !== draft.id, "a narrower candidate of its own was adopted");
    assert.deepEqual(adopted.asset.content.capabilities, ["research"]);
    const receipt = adopted.reviews.find((item) => item.reviewer === "the user");
    record.steps.push({ step: "grant receipt", detail: receipt });
    if (!draft.reviews.at(-1)?.passed && /the platform's review of the candidate as asked passed it/.test(JSON.stringify(receipt?.findings ?? []))) {
      gaps.push("The grant receipt says the platform's review of the candidate as asked passed it, but that review failed; it was the user's adopt-anyway receipt that passed");
    }
    assert.equal((await studio.engine.proposals("superseded")).find((item) => item.id === draft!.id)?.state, "superseded");

    // After adoption: under the lead with its role, Playbook and skills; the lead's reports and its next turn list it;
    // a plan the lead asks for can give it a step.
    const organization = await studio.engine.organization();
    record.steps.push({ step: "organization after adoption", detail: { version: organization.version, node: organization.tree.nodes[member] } });
    assert.equal(organization.tree.nodes[member]?.parent, LEAD);
    assert.deepEqual(organization.tree.nodes[member]?.role, MEMBER.role);
    assert.deepEqual(organization.tree.nodes[member]?.mounts, [SKILL]);
    const playbook = await studio.engine.assetHistory(playbookId(member));
    assert.equal(String((playbook.versions.find((version) => version.active)?.asset.content as { instructions?: string } | undefined)?.instructions ?? ""), draft.playbook);
    const lead = await studio.engine.organizationNode(LEAD);
    assert.deepEqual(lead.reports.map((report) => [report.id, report.name]), [[member, "Data Checker"]]);
    const conversation = await studio.conversations.create("Next screen", { agent: LEAD });
    await ask(studio, "Plan the next screen of SSE 50 quality names", conversation.id);
    const turn = record.lead.at(-1)!;
    record.steps.push({ step: "lead's turn after adoption", detail: turn.system.slice(turn.system.indexOf("[Your reports"), turn.system.indexOf("[Your reports") + 600) });
    assert.match(turn.system, new RegExp(`\\[Your reports:[^\\]]*\\]\\n- Data Checker \\(${member}\\)\\n  Owns: Checking the market data`));
    const planned = record.planner.at(-1) ?? "";
    record.steps.push({ step: "planner brief", detail: planned });
    assert.match(planned, /The caller: Factor Research Lead \(agent-lead\)/);
    assert.match(planned, new RegExp(`- ${member} \\(Data Checker\\): owns Checking the market data[^\\n]*; reads the skills ${SKILL}`));
    const planResult = record.lead.length ? (await (await studio.conversations.conversation(conversation.id)).context(BG)).messages.findLast((message) => message.role === "toolResult" && message.toolName === "plan_make") : undefined;
    record.steps.push({ step: "plan result", detail: planResult && planResult.role === "toolResult" ? planResult.content : null });
    assert.ok(planResult?.role === "toolResult" && !planResult.isError, "the plan that gives the member a step is set");

    // Take-back retires it: no longer a report of the lead.
    const taken = await api("POST", `/api/proposals/${adopted.id}/take-back`, { reason: "The checks it ran were slower than the lead's own." });
    record.steps.push({ step: "take-back", detail: taken });
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.ok(!(await studio.engine.assets("agent")).some((item) => item.id === member), "retired");
    assert.deepEqual((await studio.engine.organizationNode(LEAD)).reports, [], "no longer a report of the lead");
    const orphan = (await studio.engine.assets("playbook")).some((item) => item.id === playbookId(member!));
    record.steps.push({ step: "member's own Playbook after take-back", detail: { stillActive: orphan } });
    if (orphan) gaps.push(`The member's own Playbook ${playbookId(member)} stays active after the member was retired`);

    // No trace of the side path: the curator's state, the overview and the Learning page.
    state = (await studio.harness.snapshot(CuratorDoc, BG))!;
    assert.deepEqual(Object.keys(state).filter((key) => !TERMINAL_FIELDS.has(key)), [], "the curator keeps no job counts or member drafts");
    const overview = await api("GET", "/api/learning/overview");
    record.steps.push({ step: "overview", detail: overview.body });
    assert.ok(!/agent_suggestion|deserve an agent|"jobs"/i.test(JSON.stringify(overview.body)), "the overview has no jobs card");
    const web = join(PROJECT, "studio", "web", "src");
    const files = (await readdir(web, { recursive: true })).filter((file) => /\.(tsx?|css)$/.test(String(file)));
    const traces = [];
    for (const file of files) if (/Jobs that may deserve|agent_suggestion/.test(await readFile(join(web, String(file)), "utf8"))) traces.push(file);
    assert.deepEqual(traces, [], "the Learning page has no jobs card");
    assert.deepEqual(gaps, [], gaps.join("\n"));
  } finally {
    record.steps.push({ step: "gaps", detail: gaps });
    await write("member-chain", record);
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

test("paired with the lead's Playbook, the member is reviewed beside it, adopted with it and taken back with it", async () => {
  const record = kept();
  const gaps: string[] = [];
  const fixture = await startEngine();
  const studio = await openStudio(fixture, models(record, { study: (state) => memberStudy(record, { joint: true })(state), loss: memberLoss, review: () => true }), "member-joint", { switches: { group_learning: "on" } });
  const { gateway, api } = await gatewayOf(studio);
  try {
    await seed(studio, true);
    const before = (await studio.engine.assetHistory(playbookId(LEAD))).active;
    await requests(studio);
    const settled = await settleStudies(studio);
    const leg = Object.values(settled.legs ?? {})[0];
    record.steps.push({ step: "leg", detail: leg && { ...leg, heldEvidence: leg.held ? settled.signals?.[leg.held]?.evidence : null } });
    const drafts = await studio.engine.proposals("draft");
    const member = drafts.find((item) => item.asset.kind === "agent");
    const playbook = drafts.find((item) => item.asset_id === playbookId(LEAD));
    record.steps.push({ step: "pair", detail: { member: member && { id: member.id, joint: member.joint }, playbook: playbook && { id: playbook.id, joint: playbook.joint, asset: playbook.asset } } });
    assert.ok(member && playbook, "a member and the lead's Playbook are proposed");
    assert.deepEqual([member!.joint?.members, playbook!.joint?.members], [[playbook!.id], [member!.id]], "paired");

    for (let round = 0; round < 10 && (await studio.checks.checkOnce()); round++);
    const after = await studio.engine.proposals("draft");
    const reviewed = Object.fromEntries(after.filter((item) => [member!.id, playbook!.id].includes(item.id)).map((item) => [item.asset.kind, { standing: item.standing, reviews: item.reviews.map((review) => [review.reviewer, review.passed, JSON.stringify(review.findings).slice(0, 400)]), replays: item.replays }]));
    record.steps.push({ step: "checks", detail: reviewed });
    assert.ok(record.reviews.some((item) => item.system.includes("You check a new member")) && record.reviews.some((item) => item.system.includes("You check a learned change to an agent's Playbook")), "each reviewed with its own brief");
    if (Object.values(reviewed).some((item) => item.standing !== "waiting")) gaps.push(`After its checks the pair is not offered: ${JSON.stringify(Object.fromEntries(Object.entries(reviewed).map(([kind, item]) => [kind, [item.standing, item.reviews.at(-1)]])))}`);

    // One of a pair is adopted only with the other: deciding the member alone with a grant is refused.
    const alone = await api("POST", `/api/proposals/${member!.id}/decide`, { approve: true, grant: ["research"] });
    record.steps.push({ step: "decide alone", detail: alone });
    assert.notEqual(alone.status, 200);
    assert.match(JSON.stringify(alone.body), /adopt both together/);
    // The page adopts a pair together, sending the ticks it shows; the member then holds only what was granted.
    const together = await api("POST", "/api/proposals/decide-together", { decisions: [member!, playbook!].map((item) => ({ proposal_id: item.id, mount_on: [], ...(item.asset.kind === "agent" ? { grant: ["research"] } : {}) })) });
    record.steps.push({ step: "decide together", detail: together });
    assert.equal(together.status, 200, JSON.stringify(together.body));
    const history = await studio.engine.assetHistory(member!.asset_id);
    const granted = (history.versions.find((version) => version.active)?.asset.content as { capabilities?: string[] } | undefined)?.capabilities;
    record.steps.push({ step: "granted", detail: granted });
    if (JSON.stringify(granted) !== JSON.stringify(["research"])) {
      gaps.push("A member adopted with its pair keeps every capability it asked for: decide-together carries no grant, though the Agents card shows the ticks for it");
    }
    assert.equal((await studio.engine.organization()).tree.nodes[member!.asset_id]?.parent, LEAD);
    const adoptedPlaybook = (await studio.engine.assetHistory(playbookId(LEAD))).active;
    assert.notEqual(adoptedPlaybook, before, "the lead's Playbook changed with it");

    // Taking the member back takes the lead's Playbook back with it.
    const adopted = (await studio.engine.proposals("adopted")).find((item) => item.asset_id === member!.asset_id)!;
    const taken = await api("POST", `/api/proposals/${adopted.id}/take-back`, { reason: "The lead does its own data checks again." });
    record.steps.push({ step: "take-back", detail: taken });
    assert.equal(taken.status, 200, JSON.stringify(taken.body));
    assert.deepEqual([...taken.body.taken_back].sort(), [member!.asset_id, playbookId(LEAD)].sort());
    assert.equal((await studio.engine.assetHistory(playbookId(LEAD))).active, before, "the lead's Playbook is back as it was");
    assert.deepEqual((await studio.engine.organizationNode(LEAD)).reports, []);
    assert.deepEqual(gaps, [], gaps.join("\n"));
  } finally {
    record.steps.push({ step: "gaps", detail: gaps });
    await write("member-joint", record);
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

test("evidence that supports giving the lead a skill proposes that, and a member is refused", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(
    fixture,
    models(record, {
      loss: (_text, open) => ({
        defects: [{ component: "proc", severity: "major", node: LEAD, layer: "group", what: "The unit was refused the SSE 50 universe rules the data check needed.", mechanism: "asked to check SSE 50 data, the lead's general unit could not read the universe rules because the lead does not read them", quote: QUOTE, ...(open ? { ledger: open } : {}) }],
        // The refusal is a platform fact, so a study opens at once on this one request.
        evidence: "answer",
        reasons: "The skill exists and was refused for want of a mount.",
        focus: "Give the lead the universe rules.",
        usage: [],
        needed_skills: [SKILL],
      }),
      review: () => true,
      study: ({ brief, messages, last, refs }) => {
        if (last.role === "user") {
          return call("learning_diagnose", {
            findings: [{ hypothesis: "The SSE 50 universe rules exist but were not present for the lead's data checks: its general units could not read them.", owner: "asset", asset_ids: ["organization", SKILL], status: "supported", intervention: "edit", predicts: { change: "The next work of this kind does what the change asks.", not_when: "Work of another kind." }, content: "access", usage: "not_present", stage: "member_execution", layer: "group", node: LEAD, component: "proc", support_refs: refs.slice(0, 2), quotes: [{ ref: refs[0]!, text: QUOTE }], explains: listed(brief), next_check: "The lead's next data check reads the universe rules." }],
            walked: walkedToDispatch(refs[0]!),
          });
        }
        const diagnosis = json(results(messages, "learning_diagnose").find((message) => message.role === "toolResult" && !message.isError) ?? last).artifact_id as string;
        if (last.role === "toolResult" && last.toolName === "learning_diagnose") return call("member_propose", { ...MEMBER, evidence_refs: refs.slice(0, 2), diagnosis_ref: diagnosis });
        if (last.role === "toolResult" && last.toolName === "member_propose") return call("organization_propose", { changes: [{ node: LEAD, give: [SKILL] }], evidence_refs: refs.slice(0, 2), rationale: "The lead's data checks need the SSE 50 universe rules, which exist but were not given to it.", diagnosis_ref: diagnosis, effect: "Factor Research Lead and the work it hands on read the SSE 50 universe rules." });
        if (last.role === "toolResult" && last.toolName === "organization_propose") return call("study_finish", { summary: "Gave the lead the universe rules.", evidence: [diagnosis], report: { verdict: "The lead's data checks lacked the SSE 50 universe rules; giving them to the lead is proposed.", findings: ["The lead's general unit was refused the universe rules."], limitations: [], next_steps: [] } });
        return say("Done.") as ReturnType<typeof call>;
      },
    }),
    "member-negative",
    { switches: { group_learning: "on" } },
  );
  try {
    await seed(studio, false);
    await ask(studio, REQUESTS[0]!);
    await settleStudies(studio);
    record.steps.push({ step: "units' reads", detail: record.units.map((unit) => unit.read) });
    assert.ok(record.units.some((unit) => unit.read?.error), "the unit was refused the skill");
    const refusal = record.calls.find((item) => item.tool === "member_propose" && item.error);
    const proposedOrganization = record.calls.find((item) => item.tool === "organization_propose" && !item.error && item.result !== "(called)");
    record.steps.push({ step: "member refusal", detail: refusal?.result });
    record.steps.push({ step: "organization result", detail: proposedOrganization?.result });
    assert.match(refusal?.result ?? "", /placement_kind: The diagnosis says the content to change is access, which belongs in memory_entry or organization/, "an access finding places the change in the organization, not in a member");
    const drafts = await studio.engine.proposals("draft");
    record.steps.push({ step: "drafts", detail: drafts.map((item) => [item.asset.kind, item.asset_id, item.asset.kind === "organization" ? item.asset.content : null]) });
    assert.deepEqual(drafts.map((item) => item.asset.kind), ["organization"]);
    assert.deepEqual((drafts[0]!.asset.content as { nodes: Record<string, { mounts: string[] }> }).nodes[LEAD]?.mounts, [SKILL]);
  } finally {
    await write("member-negative", record);
    await studio.close();
    await fixture.close();
  }
});

test("with learning off, the same work proposes nothing", async () => {
  const record = kept();
  // The engine with every feature of the local profile but evolution, which admits learning.
  const root = await mkdtemp(join(tmpdir(), "raqs-member-off-"));
  const profile = join(root, "profile.json");
  const enabled = (JSON.parse(await readFile(join(PROJECT, "profiles", "local.json"), "utf8")) as { enabled: string[] }).enabled.filter((feature) => feature !== "evolution");
  await writeFile(profile, JSON.stringify({ enabled }));
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root: join(root, "engine"), profile });
  await engine.start();
  const fixture: Fixture = { root, engine, close: async () => { await engine.stop(); await rm(root, { recursive: true, force: true }); } };
  const studio = await openStudio(fixture, models(record, { study: (state) => memberStudy(record, { joint: false })(state), loss: memberLoss, review: () => true }), "member-off", { switches: { group_learning: "on" } });
  try {
    await seed(studio, true);
    await requests(studio);
    const state = await settleStudies(studio);
    record.steps.push({ step: "curator", detail: { feedbackChecks: record.feedbackChecks, losses: record.losses.map((loss) => loss.trigger), signals: Object.values(state.signals ?? {}).length, legs: state.legs } });
    assert.deepEqual(Object.keys(state.legs ?? {}), [], "no study started");
    // Learning off spends nothing on learning's models: no feedback check, no loss evaluation (finding 74).
    assert.deepEqual([record.feedbackChecks, record.losses.length], [0, 0], "no evaluator calls");
    assert.deepEqual(record.briefs, [], "no learning study ran");
    assert.deepEqual((await studio.engine.proposals("draft")).map((item) => item.asset_id), [], "nothing proposed");
  } finally {
    await write("member-off", record);
    await studio.close();
    await fixture.close();
  }
});

// A waiting member for the Agents page, on a root the product opens afterwards (node src/main.ts --root <root>): the
// chain runs to a passed review and stops before the user's decision; with MEMBER_CARD_JOINT=1 the member is paired with
// the lead's Playbook. Skipped unless MEMBER_CARD_ROOT names the root.
test("a member waiting for the user, left on a root for the Agents page", { skip: !process.env.MEMBER_CARD_ROOT }, async () => {
  const record = kept();
  const root = process.env.MEMBER_CARD_ROOT!;
  const studio = await Studio.open({ projectDir: PROJECT, root, python: PYTHON, profile: PROFILE, credentials: join(root, "credentials.json"), model: { provider: "faux", modelId: "faux-1", thinking: "off" }, models: models(record, { study: (state) => memberStudy(record, { joint: process.env.MEMBER_CARD_JOINT === "1" })(state), loss: memberLoss, review: () => true }) });
  try {
    await seed(studio, true);
    await requests(studio);
    await settleStudies(studio);
    for (let round = 0; round < 8 && (await studio.checks.checkOnce()); round++);
    const waiting = (await studio.engine.proposals("draft")).find((item) => item.asset.kind === "agent");
    record.steps.push({ step: "waiting member", detail: waiting });
    assert.equal(waiting?.standing, "waiting");
  } finally {
    await write("member-card", record);
    await studio.close();
  }
});

test("the host's background learning option: off, finished work is left alone; on, the curator takes up feedback by itself", async () => {
  const record = kept();
  for (const background of [false, true]) {
    const fixture = await startEngine();
    const studio = await openStudio(fixture, models(record, { study: (state) => memberStudy(record, { joint: false })(state), loss: memberLoss, review: () => true }), `member-background-${background}`, { switches: { background_learning: background ? "on" : "off" }, curatorIdleMs: 500 });
    try {
      await seed(studio, true);
      const [losses, checks] = [record.losses.length, record.feedbackChecks];
      const key = await ask(studio, REQUESTS[0]!);
      await ask(studio, FEEDBACK, key);
      // Nothing here drives the curator: only its own loop can, when the host started it, on its idle schedule.
      for (let tries = 0; tries < (background ? 120 : 15) && record.losses.length === losses; tries++) await delay(100);
      const state = await studio.harness.snapshot(CuratorDoc, BG);
      record.steps.push({ step: `background learning ${background ? "on" : "off"}`, detail: { feedbackChecks: record.feedbackChecks - checks, losses: record.losses.slice(losses).map((loss) => loss.trigger), judged: Object.values(state?.judged ?? {}).map((item) => item.trigger), check: state?.check } });
      if (background) assert.deepEqual(record.losses.slice(losses).map((loss) => loss.trigger), ["feedback"], "its loop judged the feedback by itself");
      else assert.deepEqual([record.feedbackChecks - checks, record.losses.length - losses, state], [0, 0, undefined], "no loop: no feedback check, no judgement, no state");
    } finally {
      await studio.close();
      await fixture.close();
    }
  }
  await write("member-background", record);
});

test("a member the checks never pass, adopted anyway with a smaller grant, says so in its receipt", async () => {
  const record = kept();
  const fixture = await startEngine();
  const studio = await openStudio(fixture, models(record, { study: (state) => memberStudy(record, { joint: false })(state), loss: memberLoss, review: (kind) => kind !== "agent" }), "member-never-passed", { switches: { group_learning: "on" } });
  const { gateway, api } = await gatewayOf(studio);
  try {
    await seed(studio, true);
    await requests(studio);
    await settleStudies(studio);
    // Reviewed, revised, reviewed again, up to the revisions a learned candidate gets; then left for the user.
    for (let round = 0; round < 8; round++) {
      await revisions(studio);
      if (!(await studio.checks.checkOnce())) break;
    }
    const draft = (await studio.engine.proposals("draft")).find((item) => item.asset.kind === "agent")!;
    record.steps.push({ step: "not offered", detail: { standing: draft.standing, revision: draft.revision, reviews: draft.reviews.map((item) => [item.reviewer, item.passed]) } });
    assert.equal(draft.standing, "not_offered");
    const decided = await api("POST", `/api/proposals/${draft.id}/decide`, { approve: true, grant: ["research"] });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const receipt = (await studio.engine.proposals("adopted")).find((item) => item.asset_id === draft.asset_id)!.reviews.find((item) => item.reviewer === "the user");
    record.steps.push({ step: "receipt", detail: receipt });
    assert.match(JSON.stringify(receipt?.findings ?? []), /the platform's review of the candidate as asked did not pass it, and the user adopted it anyway/);
    assert.match(JSON.stringify(receipt?.findings ?? []), /Its first Playbook names SSE 50 and one index/, "it carries that review's findings");
  } finally {
    await write("member-never-passed", record);
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});


test("the member-chain request barrier waits for the accepted handback, not only a done unit", async () => {
  const record = kept(), fixture = await startEngine();
  const studio = await openStudio(fixture, models(record, { study: memberStudy(record, { joint: false }), loss: memberLoss, review: () => true }), "member-handoff-barrier");
  const supervisor = studio.extensions.copilot.flatMap(extension => extension.tasks ?? []).find(task => task.definition.name === "raqs.work-supervisor")!;
  const phases = supervisor.definition.phases as Record<string, (...args: any[]) => Promise<void>>;
  const post = phases.post!;
  let release!: () => void, entered = false, finished = false, failure: unknown;
  let observed: { status?: string; reported?: number[] } | undefined;
  let receiver: ReturnType<typeof conversationId>;
  let parentHasReceipt = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  phases.post = async (...args) => {
    const [task, runtime, context] = args;
    if (!entered && !task.state.checkpoint.member && !task.state.checkpoint.silent) {
      observed = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units[task.input.unit];
      receiver = runtime.conversationId;
      const parent = await studio.harness.conversation(runtime.conversationId, BG);
      parentHasReceipt = (await parent!.context(BG)).entries.some((entry: { kind: string }) => entry.kind === "raqs.work-report");
      entered = true;
      await held;
    }
    await post(...args);
  };
  let pending: Promise<void> | undefined;
  try {
    await seed(studio, true);
    pending = ask(studio, REQUESTS[0]!).then(() => { finished = true; }, error => { failure = error; finished = true; });
    const deadline = Date.now() + 10000;
    while (!entered && Date.now() < deadline) await delay(10);
    assert.ok(entered, "the actual normal supervisor reaches its held post phase");
    assert.equal(observed?.status, "done"); assert.ok(observed?.reported?.length, "reported tracks accepted child answers before posting to the parent"); assert.equal(parentHasReceipt, false);
    await delay(100);
    assert.equal(finished, false, "a done unit with no parent receipt is not a completed source request");
    release(); await pending; if (failure) throw failure;
    assert.equal(finished, true);
    const units = (await studio.harness.snapshot(WorkDoc, receiver!, BG))!.units;
    const entries = (await (await studio.harness.conversation(receiver!, BG))!.context(BG)).entries;
    assert.equal(workReturned(units, entries), true);
    const report = entries.find(entry => entry.kind === "raqs.work-report")!;
    const data = report.data as { unit: string; resultRef: { entry: number } };
    assert.equal(workReturned(units, entries.map(entry => entry === report ? { ...entry, data: { ...data, unit: "another-unit" } } : entry)), false);
    assert.equal(workReturned(units, entries.map(entry => entry === report ? { ...entry, data: { ...data, resultRef: { entry: data.resultRef.entry - 1 } } } : entry)), false);
    const unit = units[data.unit]!;
    for (const exception of [{ silent: true }, { member: true }, { takenBack: true }, { status: "discarded" as const }]) {
      assert.equal(workReturned({ [data.unit]: { ...unit, ...exception } }, []), true);
    }
    assert.equal(workReturned({ [data.unit]: { ...unit, status: "running", silent: true } }, []), false);
    const parent = (await studio.harness.conversation(receiver!, BG))!;
    await parent.commit(async tx => {
      // Force the durable receiver read onto a later page, beyond the new active head.
      for (let index = 0; index < 601; index++) await tx.appendEntry(parent.id, { kind: "control.history-marker", data: { index }, model: [] });
      await tx.appendEntry(parent.id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "Controlled compaction summary; original entries remain in the native history.", timestamp: Date.now() }] });
    }, BG);
    const compacted = (await parent.context(BG)).entries;
    assert.equal(compacted.some(entry => entry.kind === "raqs.work-report"), false);
    assert.equal(workReturned(units, compacted), false, "the active frame does not contain the old receipt");
    assert.equal(await workReturnedTo(units, parent, BG), true, "the fork-aware durable history retains the actual accepted parent receipt across compaction and paging");
    record.steps.push({ step: "receiver-compaction", detail: { parent: String(parent.id), publication: data.resultRef.entry, actual_receipt: Number(report.id), active_receipts_after_head: 0, history_markers: 601, durable_barrier: "returned" } });
    await write("receiver-compaction", record);
  } finally {
    release(); await pending;
    phases.post = post;
    await studio.close(); await fixture.close();
  }
});
